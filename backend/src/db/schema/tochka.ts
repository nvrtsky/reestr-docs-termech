import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import type { NormalizedTochkaIncomingPayment } from '../../tochka/payload.js';

export const TOCHKA_PAYMENT_STATUSES = [
  'received',
  'item_created',
  'workflow_started',
  'needs_review',
] as const;

export type TochkaPaymentStatus = (typeof TOCHKA_PAYMENT_STATUSES)[number];

export const tochkaIncomingPayments = pgTable(
  'tochka_incoming_payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerCode: text('customer_code').notNull(),
    paymentId: text('payment_id').notNull(),
    recipientAccount: text('recipient_account').notNull(),
    rawJwt: text('raw_jwt'),
    sourcePayload: jsonb('source_payload').$type<Record<string, unknown>>(),
    rawJwtSha256: text('raw_jwt_sha256').notNull(),
    payloadSha256: text('payload_sha256').notNull(),
    normalizedPayload: jsonb('normalized_payload')
      .$type<NormalizedTochkaIncomingPayment>()
      .notNull(),
    status: text('status')
      .$type<TochkaPaymentStatus>()
      .notNull()
      .default('received'),
    bitrixItemId: text('bitrix_item_id'),
    bitrixWorkflowId: text('bitrix_workflow_id'),
    itemAttempts: integer('item_attempts').notNull().default(0),
    workflowAttempts: integer('workflow_attempts').notNull().default(0),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    leaseOwner: text('lease_owner'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    lastErrorSummary: text('last_error_summary'),
    alertPending: boolean('alert_pending').notNull().default(false),
    alertSentAt: timestamp('alert_sent_at', { withTimezone: true }),
    recoveryAlertPending: boolean('recovery_alert_pending').notNull().default(false),
    conflictDetectedAt: timestamp('conflict_detected_at', { withTimezone: true }),
    conflictPayloadSha256: text('conflict_payload_sha256'),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    rawDataPurgedAt: timestamp('raw_data_purged_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('tochka_incoming_payments_customer_payment_uidx').on(
      table.customerCode,
      table.paymentId,
    ),
    index('tochka_incoming_payments_dispatch_idx').on(
      table.status,
      table.nextAttemptAt,
      table.leaseUntil,
    ),
    index('tochka_incoming_payments_retention_idx').on(
      table.createdAt,
      table.rawDataPurgedAt,
    ),
    check(
      'tochka_incoming_payments_status_check',
      sql`${table.status} in ('received', 'item_created', 'workflow_started', 'needs_review')`,
    ),
  ],
);

export type TochkaIncomingPayment = typeof tochkaIncomingPayments.$inferSelect;
export type NewTochkaIncomingPayment = typeof tochkaIncomingPayments.$inferInsert;
