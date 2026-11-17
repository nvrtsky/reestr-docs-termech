import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';

import type { Database } from '../db/database.js';
import {
  tochkaIncomingPayments,
  type TochkaIncomingPayment,
  type TochkaPaymentStatus,
} from '../db/schema/tochka.js';
import type { NormalizedTochkaIncomingPayment } from './payload.js';

export interface AcceptedTochkaPayment {
  rawJwt: string | null;
  sourcePayload: Record<string, unknown>;
  rawJwtSha256: string;
  payloadSha256: string;
  normalizedPayload: NormalizedTochkaIncomingPayment;
}

export type TochkaIngestResult =
  | { status: 'accepted'; id: string }
  | { status: 'duplicate'; id: string }
  | { status: 'conflict'; id: string };

export type TochkaFailureStage = 'item' | 'workflow' | 'notification';

const DISPATCHABLE_STATUSES = ['received', 'item_created'] as const;

export class TochkaPaymentRepository {
  constructor(private readonly database: Database) {}

  async ingest(payment: AcceptedTochkaPayment): Promise<TochkaIngestResult> {
    const normalized = payment.normalizedPayload;
    const [inserted] = await this.database
      .insert(tochkaIncomingPayments)
      .values({
        customerCode: normalized.customerCode,
        paymentId: normalized.paymentId,
        recipientAccount: normalized.sideRecipient.account,
        rawJwt: payment.rawJwt,
        sourcePayload: payment.sourcePayload,
        rawJwtSha256: payment.rawJwtSha256,
        payloadSha256: payment.payloadSha256,
        normalizedPayload: normalized,
      })
      .onConflictDoNothing({
        target: [
          tochkaIncomingPayments.customerCode,
          tochkaIncomingPayments.paymentId,
        ],
      })
      .returning({ id: tochkaIncomingPayments.id });

    if (inserted) {
      return { status: 'accepted', id: inserted.id };
    }

    const [existing] = await this.database
      .select({
        id: tochkaIncomingPayments.id,
        payloadSha256: tochkaIncomingPayments.payloadSha256,
      })
      .from(tochkaIncomingPayments)
      .where(
        and(
          eq(tochkaIncomingPayments.customerCode, normalized.customerCode),
          eq(tochkaIncomingPayments.paymentId, normalized.paymentId),
        ),
      )
      .limit(1);

    if (!existing) {
      throw new Error('The payment uniqueness conflict could not be resolved.');
    }
    if (existing.payloadSha256 === payment.payloadSha256) {
      return { status: 'duplicate', id: existing.id };
    }

    const now = new Date();
    await this.database
      .update(tochkaIncomingPayments)
      .set({
        status: 'needs_review',
        conflictDetectedAt: now,
        conflictPayloadSha256: payment.payloadSha256,
        alertPending: true,
        nextAttemptAt: now,
        lastErrorCode: 'payload_conflict',
        lastErrorSummary: 'A signed webhook reused a payment key with different data.',
        updatedAt: now,
      })
      .where(
        and(
          eq(tochkaIncomingPayments.id, existing.id),
          ne(tochkaIncomingPayments.payloadSha256, payment.payloadSha256),
        ),
      );

    return { status: 'conflict', id: existing.id };
  }

  async claimDue(
    leaseOwner: string,
    now = new Date(),
    batchSize = 10,
    leaseMs = 120_000,
  ): Promise<TochkaIncomingPayment[]> {
    return this.database.transaction(async (transaction) => {
      const candidates = await transaction
        .select({ id: tochkaIncomingPayments.id })
        .from(tochkaIncomingPayments)
        .where(
          and(
            or(
              inArray(tochkaIncomingPayments.status, [...DISPATCHABLE_STATUSES]),
              eq(tochkaIncomingPayments.alertPending, true),
              eq(tochkaIncomingPayments.recoveryAlertPending, true),
            ),
            lte(tochkaIncomingPayments.nextAttemptAt, now),
            or(
              isNull(tochkaIncomingPayments.leaseUntil),
              lt(tochkaIncomingPayments.leaseUntil, now),
            ),
          ),
        )
        .orderBy(asc(tochkaIncomingPayments.nextAttemptAt), asc(tochkaIncomingPayments.createdAt))
        .limit(batchSize)
        .for('update', { skipLocked: true });

      if (candidates.length === 0) {
        return [];
      }

      return transaction
        .update(tochkaIncomingPayments)
        .set({
          leaseOwner,
          leaseUntil: new Date(now.getTime() + leaseMs),
          updatedAt: now,
        })
        .where(inArray(tochkaIncomingPayments.id, candidates.map(({ id }) => id)))
        .returning();
    });
  }

  async releaseLease(id: string, leaseOwner: string, nextAttemptAt?: Date) {
    await this.database
      .update(tochkaIncomingPayments)
      .set({
        leaseOwner: null,
        leaseUntil: null,
        nextAttemptAt,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(tochkaIncomingPayments.id, id),
          eq(tochkaIncomingPayments.leaseOwner, leaseOwner),
        ),
      );
  }

  async renewLease(
    id: string,
    leaseOwner: string,
    now = new Date(),
    leaseMs = 120_000,
  ) {
    const renewed = await this.database
      .update(tochkaIncomingPayments)
      .set({
        leaseUntil: new Date(now.getTime() + leaseMs),
        updatedAt: now,
      })
      .where(this.leasedRecord(id, leaseOwner))
      .returning({ id: tochkaIncomingPayments.id });
    return renewed.length === 1;
  }

  async isLeaseCurrent(
    id: string,
    leaseOwner: string,
    expectedStatus: TochkaPaymentStatus,
    now = new Date(),
  ) {
    const [record] = await this.database
      .select({ id: tochkaIncomingPayments.id })
      .from(tochkaIncomingPayments)
      .where(
        and(
          this.leasedRecord(id, leaseOwner, expectedStatus),
          gt(tochkaIncomingPayments.leaseUntil, now),
        ),
      )
      .limit(1);
    return record !== undefined;
  }

  async markItemCreated(id: string, leaseOwner: string, bitrixItemId: string) {
    const now = new Date();
    const transitioned = await this.database
      .update(tochkaIncomingPayments)
      .set({
        status: 'item_created',
        bitrixItemId,
        itemAttempts: sql`${tochkaIncomingPayments.itemAttempts} + 1`,
        consecutiveFailures: 0,
        nextAttemptAt: now,
        lastErrorCode: null,
        lastErrorSummary: null,
        alertPending: false,
        recoveryAlertPending: sql`${tochkaIncomingPayments.alertSentAt} is not null`,
        updatedAt: now,
      })
      .where(this.leasedRecord(id, leaseOwner, 'received'))
      .returning({ id: tochkaIncomingPayments.id });
    if (transitioned.length === 1) return true;

    const reviewed = await this.database
      .update(tochkaIncomingPayments)
      .set({
        bitrixItemId,
        itemAttempts: sql`${tochkaIncomingPayments.itemAttempts} + 1`,
        updatedAt: now,
      })
      .where(this.leasedRecord(id, leaseOwner, 'needs_review'))
      .returning({ id: tochkaIncomingPayments.id });
    return reviewed.length === 1;
  }

  async markWorkflowStarted(id: string, leaseOwner: string, bitrixWorkflowId: string) {
    const now = new Date();
    const transitioned = await this.database
      .update(tochkaIncomingPayments)
      .set({
        status: 'workflow_started',
        bitrixWorkflowId,
        workflowAttempts: sql`${tochkaIncomingPayments.workflowAttempts} + 1`,
        consecutiveFailures: 0,
        processedAt: now,
        nextAttemptAt: now,
        lastErrorCode: null,
        lastErrorSummary: null,
        alertPending: false,
        recoveryAlertPending: sql`${tochkaIncomingPayments.alertSentAt} is not null`,
        updatedAt: now,
      })
      .where(this.leasedRecord(id, leaseOwner, 'item_created'))
      .returning({ id: tochkaIncomingPayments.id });
    if (transitioned.length === 1) return true;

    const reviewed = await this.database
      .update(tochkaIncomingPayments)
      .set({
        bitrixWorkflowId,
        workflowAttempts: sql`${tochkaIncomingPayments.workflowAttempts} + 1`,
        processedAt: now,
        updatedAt: now,
      })
      .where(this.leasedRecord(id, leaseOwner, 'needs_review'))
      .returning({ id: tochkaIncomingPayments.id });
    return reviewed.length === 1;
  }

  async markNeedsReview(
    id: string,
    leaseOwner: string,
    errorCode: string,
    errorSummary: string,
    expectedStatus?: TochkaPaymentStatus,
  ) {
    const now = new Date();
    await this.database
      .update(tochkaIncomingPayments)
      .set({
        status: 'needs_review',
        alertPending: true,
        nextAttemptAt: now,
        lastErrorCode: errorCode,
        lastErrorSummary: errorSummary,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: now,
      })
      .where(this.leasedRecord(id, leaseOwner, expectedStatus));
  }

  async recordFailure(
    record: TochkaIncomingPayment,
    leaseOwner: string,
    stage: TochkaFailureStage,
    errorCode: string,
    errorSummary: string,
    nextAttemptAt: Date,
  ) {
    const attemptField = stage === 'item'
      ? { itemAttempts: sql`${tochkaIncomingPayments.itemAttempts} + 1` }
      : stage === 'workflow'
        ? { workflowAttempts: sql`${tochkaIncomingPayments.workflowAttempts} + 1` }
        : {};
    const failures = record.consecutiveFailures + 1;
    await this.database
      .update(tochkaIncomingPayments)
      .set({
        ...attemptField,
        consecutiveFailures: failures,
        nextAttemptAt,
        lastErrorCode: errorCode,
        lastErrorSummary: errorSummary,
        alertPending:
          record.alertPending || (failures >= 6 && record.alertSentAt === null),
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: new Date(),
      })
      .where(this.leasedRecord(record.id, leaseOwner, record.status));
  }

  async markAlertSent(
    id: string,
    leaseOwner: string,
    expectedStatus?: TochkaPaymentStatus,
  ) {
    const now = new Date();
    const updated = await this.database
      .update(tochkaIncomingPayments)
      .set({
        alertPending: false,
        alertSentAt: now,
        updatedAt: now,
      })
      .where(this.leasedRecord(id, leaseOwner, expectedStatus))
      .returning({ id: tochkaIncomingPayments.id });
    return updated.length === 1;
  }

  async markRecoveryAlertSent(
    id: string,
    leaseOwner: string,
    expectedStatus?: TochkaPaymentStatus,
  ) {
    const updated = await this.database
      .update(tochkaIncomingPayments)
      .set({
        recoveryAlertPending: false,
        alertSentAt: null,
        updatedAt: new Date(),
      })
      .where(this.leasedRecord(id, leaseOwner, expectedStatus))
      .returning({ id: tochkaIncomingPayments.id });
    return updated.length === 1;
  }

  async purgeRawData(cutoff: Date) {
    return this.database
      .update(tochkaIncomingPayments)
      .set({
        rawJwt: null,
        sourcePayload: null,
        rawDataPurgedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          lte(tochkaIncomingPayments.createdAt, cutoff),
          isNull(tochkaIncomingPayments.rawDataPurgedAt),
        ),
      )
      .returning({ id: tochkaIncomingPayments.id });
  }

  async findByPaymentKey(customerCode: string, paymentId: string) {
    const [record] = await this.database
      .select()
      .from(tochkaIncomingPayments)
      .where(
        and(
          eq(tochkaIncomingPayments.customerCode, customerCode),
          eq(tochkaIncomingPayments.paymentId, paymentId),
        ),
      )
      .limit(1);
    return record;
  }

  async confirmWorkflow(customerCode: string, paymentId: string, workflowId: string) {
    const now = new Date();
    const [record] = await this.database
      .update(tochkaIncomingPayments)
      .set({
        status: 'workflow_started',
        bitrixWorkflowId: workflowId,
        consecutiveFailures: 0,
        processedAt: now,
        recoveryAlertPending: sql`${tochkaIncomingPayments.alertSentAt} is not null`,
        alertPending: false,
        lastErrorCode: null,
        lastErrorSummary: null,
        nextAttemptAt: now,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(tochkaIncomingPayments.customerCode, customerCode),
          eq(tochkaIncomingPayments.paymentId, paymentId),
          eq(tochkaIncomingPayments.status, 'needs_review'),
          sql`${tochkaIncomingPayments.bitrixItemId} is not null`,
          or(
            isNull(tochkaIncomingPayments.leaseUntil),
            lte(tochkaIncomingPayments.leaseUntil, now),
          ),
        ),
      )
      .returning();
    return record;
  }

  async retryWorkflow(customerCode: string, paymentId: string) {
    const now = new Date();
    const [record] = await this.database
      .update(tochkaIncomingPayments)
      .set({
        status: 'item_created',
        consecutiveFailures: 0,
        alertPending: false,
        lastErrorCode: null,
        lastErrorSummary: null,
        nextAttemptAt: now,
        leaseOwner: null,
        leaseUntil: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(tochkaIncomingPayments.customerCode, customerCode),
          eq(tochkaIncomingPayments.paymentId, paymentId),
          eq(tochkaIncomingPayments.status, 'needs_review'),
          sql`${tochkaIncomingPayments.bitrixItemId} is not null`,
          or(
            isNull(tochkaIncomingPayments.leaseUntil),
            lte(tochkaIncomingPayments.leaseUntil, now),
          ),
        ),
      )
      .returning();
    return record;
  }

  private leasedRecord(
    id: string,
    leaseOwner: string,
    expectedStatus?: TochkaPaymentStatus,
  ) {
    return and(
      eq(tochkaIncomingPayments.id, id),
      eq(tochkaIncomingPayments.leaseOwner, leaseOwner),
      expectedStatus === undefined
        ? undefined
        : eq(tochkaIncomingPayments.status, expectedStatus),
    );
  }
}
