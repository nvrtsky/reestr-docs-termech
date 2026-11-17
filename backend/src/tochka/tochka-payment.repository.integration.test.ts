import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';

import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';

import { loadConfig } from '../config.js';
import { createDatabase } from '../db/database.js';
import { tochkaIncomingPayments } from '../db/schema/tochka.js';
import type { NormalizedTochkaIncomingPayment } from './payload.js';
import {
  type AcceptedTochkaPayment,
  TochkaPaymentRepository,
} from './tochka-payment.repository.js';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const integrationTest = testDatabaseUrl ? test : test.skip;
const normalizedPayload: NormalizedTochkaIncomingPayment = {
  webhookType: 'incomingPayment',
  customerCode: '000-customer',
  paymentId: '000-payment',
  date: '2026-08-26',
  documentNumber: '0001',
  purpose: 'Оплата по счету №A-1',
  sidePayer: {
    account: '00000000000000000001',
    amount: '100.00',
    bankCode: '000000001',
    bankCorrespondentAccount: '00000000000000000002',
    bankName: 'Банк плательщика',
    currency: 'RUB',
    inn: '0012345678',
    kpp: '001234567',
    name: 'ООО Плательщик',
  },
  sideRecipient: {
    account: '00000000000000000003',
    amount: '100.00',
    bankCode: '000000004',
    bankCorrespondentAccount: '00000000000000000005',
    bankName: 'Банк получателя',
    currency: 'RUB',
    inn: '0098765432',
    kpp: '009876543',
    name: 'ООО Получатель',
  },
};

const acceptedPayment: AcceptedTochkaPayment = {
  rawJwt: 'signed.jwt.original',
  sourcePayload: { ...normalizedPayload, futureClaim: { preserved: true } },
  rawJwtSha256: 'raw-hash-original',
  payloadSha256: 'payload-hash-original',
  normalizedPayload,
};
const conflictingPayment: AcceptedTochkaPayment = {
  ...acceptedPayment,
  rawJwt: 'signed.jwt.conflict',
  rawJwtSha256: 'raw-hash-conflict',
  payloadSha256: 'payload-hash-conflict',
  sourcePayload: { conflict: true },
  normalizedPayload: { ...normalizedPayload, purpose: 'Изменённые данные' },
};

const database = testDatabaseUrl
  ? createDatabase(loadConfig({
      ...process.env,
      DATABASE_URL: testDatabaseUrl,
      NODE_ENV: 'test',
    }))
  : undefined;
const repository = database ? new TochkaPaymentRepository(database.db) : undefined;

before(async () => {
  if (!database) return;
  await migrate(database.db, { migrationsFolder: './drizzle' });
});

beforeEach(async () => {
  if (!database) return;
  await database.db.delete(tochkaIncomingPayments);
});

after(async () => {
  await database?.close();
});

integrationTest('inbox atomically accepts one concurrent payment and deduplicates the rest', async () => {
  const results = await Promise.all(
    Array.from({ length: 12 }, () => repository!.ingest(acceptedPayment)),
  );
  const rows = await database!.db.select().from(tochkaIncomingPayments);

  assert.equal(results.filter(({ status }) => status === 'accepted').length, 1);
  assert.equal(results.filter(({ status }) => status === 'duplicate').length, 11);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customerCode, '000-customer');
  assert.equal(rows[0].recipientAccount, '00000000000000000003');
});

integrationTest('a conflicting payload stops processing without replacing original data', async () => {
  await repository!.ingest(acceptedPayment);
  const result = await repository!.ingest(conflictingPayment);
  const [row] = await database!.db
    .select()
    .from(tochkaIncomingPayments)
    .where(eq(tochkaIncomingPayments.paymentId, normalizedPayload.paymentId));

  assert.equal(result.status, 'conflict');
  assert.equal(row.rawJwt, acceptedPayment.rawJwt);
  assert.deepEqual(row.sourcePayload, acceptedPayment.sourcePayload);
  assert.deepEqual(row.normalizedPayload, acceptedPayment.normalizedPayload);
  assert.equal(row.status, 'needs_review');
  assert.equal(row.alertPending, true);
  assert.equal(row.conflictPayloadSha256, 'payload-hash-conflict');
});

integrationTest('a conflict wins over an in-flight item transition', async () => {
  await repository!.ingest(acceptedPayment);
  const now = new Date(Date.now() + 5_000);
  const [claimed] = await repository!.claimDue('worker-a', now, 10, 120_000);

  await repository!.ingest(conflictingPayment);
  assert.equal(
    await repository!.isLeaseCurrent(claimed.id, 'worker-a', 'received', now),
    false,
  );
  await repository!.markItemCreated(claimed.id, 'worker-a', '42');
  const row = await repository!.findByPaymentKey(
    normalizedPayload.customerCode,
    normalizedPayload.paymentId,
  );

  assert.equal(row?.status, 'needs_review');
  assert.equal(row?.bitrixItemId, '42');
  assert.equal(row?.lastErrorCode, 'payload_conflict');
  assert.equal(row?.alertPending, true);
});

integrationTest('a workflow ID is retained when a conflict arrives during its start', async () => {
  await repository!.ingest(acceptedPayment);
  const firstNow = new Date(Date.now() + 5_000);
  const [itemRecord] = await repository!.claimDue('worker-a', firstNow, 10, 120_000);
  await repository!.markItemCreated(itemRecord.id, 'worker-a', '42');
  await repository!.releaseLease(itemRecord.id, 'worker-a');

  const secondNow = new Date(Date.now() + 10_000);
  const [workflowRecord] = await repository!.claimDue(
    'worker-b',
    secondNow,
    10,
    120_000,
  );
  await repository!.ingest(conflictingPayment);
  await repository!.markWorkflowStarted(
    workflowRecord.id,
    'worker-b',
    'workflow-42',
  );
  const row = await repository!.findByPaymentKey(
    normalizedPayload.customerCode,
    normalizedPayload.paymentId,
  );

  assert.equal(row?.status, 'needs_review');
  assert.equal(row?.bitrixItemId, '42');
  assert.equal(row?.bitrixWorkflowId, 'workflow-42');
  assert.equal(row?.lastErrorCode, 'payload_conflict');
});

integrationTest('concurrent workers cannot acquire the same active lease', async () => {
  await repository!.ingest(acceptedPayment);
  const now = new Date(Date.now() + 5_000);
  const [first, second] = await Promise.all([
    repository!.claimDue('worker-a', now, 10, 120_000),
    repository!.claimDue('worker-b', now, 10, 120_000),
  ]);

  assert.equal(first.length + second.length, 1);
  assert.notEqual(first[0]?.leaseOwner, second[0]?.leaseOwner);
});

integrationTest('lease renewal prevents another worker from reclaiming a long-running payment', async () => {
  await repository!.ingest(acceptedPayment);
  const claimedAt = new Date(Date.now() + 5_000);
  const [record] = await repository!.claimDue('worker-a', claimedAt, 10, 120_000);
  const renewedAt = new Date(claimedAt.getTime() + 80_000);

  assert.equal(
    await repository!.renewLease(record.id, 'worker-a', renewedAt, 120_000),
    true,
  );
  assert.deepEqual(
    await repository!.claimDue(
      'worker-b',
      new Date(claimedAt.getTime() + 121_000),
      10,
      120_000,
    ),
    [],
  );
  assert.equal(
    (
      await repository!.claimDue(
        'worker-b',
        new Date(renewedAt.getTime() + 120_001),
        10,
        120_000,
      )
    ).length,
    1,
  );
});

integrationTest('lease renewal is fenced by its current owner', async () => {
  await repository!.ingest(acceptedPayment);
  const claimedAt = new Date(Date.now() + 5_000);
  const [record] = await repository!.claimDue('worker-a', claimedAt, 10, 120_000);

  assert.equal(
    await repository!.renewLease(
      record.id,
      'worker-b',
      new Date(claimedAt.getTime() + 80_000),
      120_000,
    ),
    false,
  );
});

integrationTest('manual workflow confirmation requires an item and an inactive lease', async () => {
  await repository!.ingest(acceptedPayment);
  await repository!.ingest(conflictingPayment);

  assert.equal(
    await repository!.confirmWorkflow('000-customer', '000-payment', 'workflow-42'),
    undefined,
  );

  const now = new Date();
  await database!.db
    .update(tochkaIncomingPayments)
    .set({
      bitrixItemId: '42',
      leaseOwner: 'worker-a',
      leaseUntil: new Date(now.getTime() + 60_000),
    })
    .where(eq(tochkaIncomingPayments.paymentId, normalizedPayload.paymentId));

  assert.equal(
    await repository!.confirmWorkflow('000-customer', '000-payment', 'workflow-42'),
    undefined,
  );

  await database!.db
    .update(tochkaIncomingPayments)
    .set({ leaseUntil: new Date(now.getTime() - 1) })
    .where(eq(tochkaIncomingPayments.paymentId, normalizedPayload.paymentId));
  const resolved = await repository!.confirmWorkflow(
    '000-customer',
    '000-payment',
    'workflow-42',
  );

  assert.equal(resolved?.status, 'workflow_started');
  assert.equal(resolved?.bitrixItemId, '42');
  assert.equal(resolved?.bitrixWorkflowId, 'workflow-42');
  assert.equal(resolved?.leaseOwner, null);
});

integrationTest('manual retry only requeues a reviewed item after its lease expires', async () => {
  await repository!.ingest(acceptedPayment);
  await repository!.ingest(conflictingPayment);
  const now = new Date();
  await database!.db
    .update(tochkaIncomingPayments)
    .set({
      bitrixItemId: '42',
      leaseOwner: 'worker-a',
      leaseUntil: new Date(now.getTime() + 60_000),
    })
    .where(eq(tochkaIncomingPayments.paymentId, normalizedPayload.paymentId));

  assert.equal(
    await repository!.retryWorkflow('000-customer', '000-payment'),
    undefined,
  );

  await database!.db
    .update(tochkaIncomingPayments)
    .set({ leaseUntil: new Date(now.getTime() - 1) })
    .where(eq(tochkaIncomingPayments.paymentId, normalizedPayload.paymentId));
  const requeued = await repository!.retryWorkflow('000-customer', '000-payment');

  assert.equal(requeued?.status, 'item_created');
  assert.equal(requeued?.bitrixItemId, '42');
  assert.equal(requeued?.bitrixWorkflowId, null);
  assert.equal(requeued?.leaseOwner, null);
});

integrationTest('retention purges only raw source data at the exact 90 day boundary', async () => {
  await repository!.ingest(acceptedPayment);
  const cutoff = new Date('2026-05-28T09:00:00.000Z');
  await database!.db
    .update(tochkaIncomingPayments)
    .set({ createdAt: cutoff })
    .where(eq(tochkaIncomingPayments.paymentId, normalizedPayload.paymentId));

  const purged = await repository!.purgeRawData(cutoff);
  const row = await repository!.findByPaymentKey('000-customer', '000-payment');

  assert.equal(purged.length, 1);
  assert.equal(row?.rawJwt, null);
  assert.equal(row?.sourcePayload, null);
  assert.equal(row?.rawJwtSha256, acceptedPayment.rawJwtSha256);
  assert.equal(row?.payloadSha256, acceptedPayment.payloadSha256);
  assert.deepEqual(row?.normalizedPayload, acceptedPayment.normalizedPayload);
  assert.equal(row?.status, 'received');
});

integrationTest('notification retry respects nextAttemptAt instead of hot-looping', async () => {
  await repository!.ingest(acceptedPayment);
  await database!.db
    .update(tochkaIncomingPayments)
    .set({ consecutiveFailures: 5 })
    .where(eq(tochkaIncomingPayments.paymentId, normalizedPayload.paymentId));
  const now = new Date(Date.now() + 5_000);
  const [record] = await repository!.claimDue('worker-a', now, 10, 120_000);
  const nextAttemptAt = new Date(now.getTime() + 60_000);
  await repository!.recordFailure(
    record,
    'worker-a',
    'item',
    'bitrix_unavailable',
    'Bitrix24 item processing failed.',
    nextAttemptAt,
  );

  assert.deepEqual(await repository!.claimDue('worker-b', now, 10, 120_000), []);
  assert.equal(
    (await repository!.claimDue('worker-b', nextAttemptAt, 10, 120_000)).length,
    1,
  );
});
