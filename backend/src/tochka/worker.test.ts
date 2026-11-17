import assert from 'node:assert/strict';
import test from 'node:test';

import type { TochkaIncomingPayment } from '../db/schema/tochka.js';
import type { TochkaBitrixItemResult } from './bitrix-item.service.js';
import type { NormalizedTochkaIncomingPayment } from './payload.js';
import type { TochkaFailureStage } from './tochka-payment.repository.js';
import type { TochkaWorkflowStartResult } from './workflow.service.js';
import {
  TochkaWorker,
  TochkaWorkerNotReadyError,
  type TochkaWorkerOptions,
} from './worker.js';

const NOW = new Date('2026-08-26T09:00:00.000Z');

const normalizedPayment: NormalizedTochkaIncomingPayment = {
  webhookType: 'incomingPayment',
  customerCode: 'customer-001',
  paymentId: 'payment-001',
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

function paymentRecord(
  overrides: Partial<TochkaIncomingPayment> = {},
): TochkaIncomingPayment {
  return {
    id: '02c9eb9e-ce58-43a5-a5c4-2f14f2b0be62',
    customerCode: normalizedPayment.customerCode,
    paymentId: normalizedPayment.paymentId,
    recipientAccount: normalizedPayment.sideRecipient.account,
    rawJwt: 'secret-jwt',
    sourcePayload: { secret: 'source-payload' },
    rawJwtSha256: 'raw-hash',
    payloadSha256: 'payload-hash',
    normalizedPayload: normalizedPayment,
    status: 'received',
    bitrixItemId: null,
    bitrixWorkflowId: null,
    itemAttempts: 0,
    workflowAttempts: 0,
    consecutiveFailures: 0,
    nextAttemptAt: NOW,
    leaseOwner: 'worker-test',
    leaseUntil: new Date(NOW.getTime() + 120_000),
    lastErrorCode: null,
    lastErrorSummary: null,
    alertPending: false,
    alertSentAt: null,
    recoveryAlertPending: false,
    conflictDetectedAt: null,
    conflictPayloadSha256: null,
    processedAt: null,
    rawDataPurgedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

interface RepositoryCall {
  args: unknown[];
  name: string;
}

class FakeRepository {
  readonly calls: RepositoryCall[] = [];
  claimResult: TochkaIncomingPayment[] = [];
  leaseCurrent = true;
  renewLeaseResult = true;

  async claimDue(leaseOwner: string, now: Date, batchSize: number, leaseMs: number) {
    this.calls.push({ name: 'claimDue', args: [leaseOwner, now, batchSize, leaseMs] });
    return this.claimResult;
  }

  async releaseLease(id: string, leaseOwner: string, nextAttemptAt?: Date) {
    this.calls.push({ name: 'releaseLease', args: [id, leaseOwner, nextAttemptAt] });
  }

  async renewLease(id: string, leaseOwner: string, now: Date, leaseMs: number) {
    this.calls.push({ name: 'renewLease', args: [id, leaseOwner, now, leaseMs] });
    return this.renewLeaseResult;
  }

  async isLeaseCurrent(
    id: string,
    leaseOwner: string,
    expectedStatus: string,
    now: Date,
  ) {
    this.calls.push({
      name: 'isLeaseCurrent',
      args: [id, leaseOwner, expectedStatus, now],
    });
    return this.leaseCurrent;
  }

  async markItemCreated(id: string, leaseOwner: string, itemId: string) {
    this.calls.push({ name: 'markItemCreated', args: [id, leaseOwner, itemId] });
    return true;
  }

  async markWorkflowStarted(id: string, leaseOwner: string, workflowId: string) {
    this.calls.push({ name: 'markWorkflowStarted', args: [id, leaseOwner, workflowId] });
    return true;
  }

  async markNeedsReview(
    id: string,
    leaseOwner: string,
    errorCode: string,
    errorSummary: string,
  ) {
    this.calls.push({
      name: 'markNeedsReview',
      args: [id, leaseOwner, errorCode, errorSummary],
    });
  }

  async recordFailure(
    record: TochkaIncomingPayment,
    leaseOwner: string,
    stage: TochkaFailureStage,
    errorCode: string,
    errorSummary: string,
    nextAttemptAt: Date,
  ) {
    this.calls.push({
      name: 'recordFailure',
      args: [record, leaseOwner, stage, errorCode, errorSummary, nextAttemptAt],
    });
  }

  async markAlertSent(id: string, leaseOwner: string) {
    this.calls.push({ name: 'markAlertSent', args: [id, leaseOwner] });
    return true;
  }

  async markRecoveryAlertSent(id: string, leaseOwner: string) {
    this.calls.push({ name: 'markRecoveryAlertSent', args: [id, leaseOwner] });
    return true;
  }

}

class FakeItemService {
  readonly payments: NormalizedTochkaIncomingPayment[] = [];

  constructor(private readonly result: TochkaBitrixItemResult | Error | Promise<TochkaBitrixItemResult> = {
    itemId: 42,
    outcome: 'created',
    xmlId: 'TOCHKA:customer-001:payment-001',
  }) {}

  async createOrRecover(payment: NormalizedTochkaIncomingPayment) {
    this.payments.push(payment);
    const result = await this.result;
    if (result instanceof Error) throw result;
    return result;
  }
}

class FakeWorkflowService {
  readonly itemIds: number[] = [];

  constructor(private readonly result: TochkaWorkflowStartResult | Error = {
    status: 'started',
    workflowId: 'workflow-001',
    documentId: [
      'crm',
      'Bitrix\\Crm\\Integration\\BizProc\\Document\\Dynamic',
      'DYNAMIC_1042_42',
    ],
  }) {}

  async startWithRecovery(itemId: number) {
    this.itemIds.push(itemId);
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

class FakeNotificationService {
  readonly notifications: string[] = [];

  constructor(private readonly error?: Error) {}

  async notify(message: string) {
    this.notifications.push(message);
    if (this.error) throw this.error;
    return 1;
  }
}

class FakeLogger {
  readonly entries: Array<{ bindings: Record<string, unknown>; message: string }> = [];

  info(bindings: Record<string, unknown>, message: string) {
    this.entries.push({ bindings, message });
  }

  warn(bindings: Record<string, unknown>, message: string) {
    this.entries.push({ bindings, message });
  }

  error(bindings: Record<string, unknown>, message: string) {
    this.entries.push({ bindings, message });
  }
}

function createWorker(
  repository: FakeRepository,
  overrides: {
    itemService?: FakeItemService;
    notificationService?: FakeNotificationService;
    preflight?: () => Promise<unknown>;
    workflowService?: FakeWorkflowService;
    workerLogger?: FakeLogger;
    workerOptions?: TochkaWorkerOptions;
  } = {},
) {
  return new TochkaWorker(
    {
      repository,
      itemService: overrides.itemService ?? new FakeItemService(),
      workflowService: overrides.workflowService ?? new FakeWorkflowService(),
      notificationService:
        overrides.notificationService ?? new FakeNotificationService(),
      preflight: overrides.preflight ?? (async () => undefined),
      workerLogger: overrides.workerLogger ?? new FakeLogger(),
    },
    {
      leaseOwner: 'worker-test',
      now: () => NOW,
      runImmediately: false,
      ...overrides.workerOptions,
    },
  );
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate: () => boolean, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for test condition.');
    await delay(5);
  }
}

test('worker blocks polling and readiness when Bitrix preflight fails', async () => {
  const repository = new FakeRepository();
  const error = Object.assign(new Error('Preflight failed.'), {
    code: 'bitrix_preflight_invalid',
    retryable: false,
  });
  const worker = createWorker(repository, {
    preflight: async () => {
      throw error;
    },
  });

  assert.equal(await worker.start(), false);
  assert.throws(() => worker.assertReady(), TochkaWorkerNotReadyError);
  assert.equal(repository.calls.length, 0);
  await worker.stop();
});

test('worker does not begin polling when shutdown wins a preflight race', async () => {
  const repository = new FakeRepository();
  let finishPreflight: (() => void) | undefined;
  const worker = createWorker(repository, {
    preflight: () => new Promise<void>((resolve) => {
      finishPreflight = resolve;
    }),
  });

  const startup = worker.start();
  await Promise.resolve();
  const stopping = worker.stop();
  finishPreflight?.();
  await stopping;

  assert.equal(await startup, false);
  assert.throws(() => worker.assertReady(), TochkaWorkerNotReadyError);
  assert.equal(repository.calls.length, 0);
});

test('worker retries a transient preflight failure and becomes ready', async () => {
  const repository = new FakeRepository();
  let attempts = 0;
  const worker = createWorker(repository, {
    preflight: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('Bitrix24 is temporarily unavailable.'), {
          code: 'bitrix_unavailable',
          retryable: true,
        });
      }
    },
    workerOptions: { preflightRetryIntervalMs: 10 },
  });

  assert.equal(await worker.start(), false);
  assert.throws(() => worker.assertReady(), TochkaWorkerNotReadyError);
  await waitFor(() => attempts === 2);

  assert.doesNotThrow(() => worker.assertReady());
  assert.equal(repository.calls.some(({ name }) => name === 'claimDue'), false);
  await worker.stop();
});

test('worker does not retry a deterministic preflight rejection', async () => {
  const repository = new FakeRepository();
  let attempts = 0;
  const worker = createWorker(repository, {
    preflight: async () => {
      attempts += 1;
      throw Object.assign(new Error('Configuration is incompatible.'), {
        code: 'tochka_bitrix_setup_invalid',
        retryable: false,
      });
    },
    workerOptions: { preflightRetryIntervalMs: 10 },
  });

  assert.equal(await worker.start(), false);
  await delay(30);

  assert.equal(attempts, 1);
  assert.throws(() => worker.assertReady(), TochkaWorkerNotReadyError);
  await worker.stop();
});

test('worker stop cancels a scheduled preflight retry', async () => {
  const repository = new FakeRepository();
  let attempts = 0;
  const worker = createWorker(repository, {
    preflight: async () => {
      attempts += 1;
      throw Object.assign(new Error('Temporary failure.'), {
        code: 'bitrix_unavailable',
        retryable: true,
      });
    },
    workerOptions: { preflightRetryIntervalMs: 15 },
  });

  assert.equal(await worker.start(), false);
  await worker.stop();
  await delay(35);

  assert.equal(attempts, 1);
  assert.equal(repository.calls.length, 0);
});

test('worker stop waits for an in-flight preflight retry without starting polling', async () => {
  const repository = new FakeRepository();
  let attempts = 0;
  let finishRetry: (() => void) | undefined;
  const worker = createWorker(repository, {
    preflight: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('Temporary failure.'), {
          code: 'bitrix_unavailable',
          retryable: true,
        });
      }
      await new Promise<void>((resolve) => {
        finishRetry = resolve;
      });
    },
    workerOptions: { preflightRetryIntervalMs: 10 },
  });

  assert.equal(await worker.start(), false);
  await waitFor(() => attempts === 2);
  const stopping = worker.stop();
  finishRetry?.();
  await stopping;
  await delay(20);

  assert.equal(attempts, 2);
  assert.throws(() => worker.assertReady(), TochkaWorkerNotReadyError);
  assert.equal(repository.calls.length, 0);
});

test('worker claims ten records with a two minute lease and persists item before workflow', async () => {
  const repository = new FakeRepository();
  const record = paymentRecord();
  repository.claimResult = [record];
  const itemService = new FakeItemService();
  const workflowService = new FakeWorkflowService();
  const worker = createWorker(repository, { itemService, workflowService });

  await worker.start();
  await worker.runOnce();

  assert.deepEqual(repository.calls[0], {
    name: 'claimDue',
    args: ['worker-test', NOW, 10, 120_000],
  });
  assert.deepEqual(itemService.payments, [normalizedPayment]);
  assert.deepEqual(workflowService.itemIds, []);
  assert.deepEqual(
    repository.calls.find(({ name }) => name === 'markItemCreated')?.args,
    [record.id, 'worker-test', '42'],
  );
  assert.equal(repository.calls.at(-1)?.name, 'releaseLease');
  await worker.stop();
});

test('worker skips external effects when a conflict changed the claimed status', async () => {
  const repository = new FakeRepository();
  repository.claimResult = [paymentRecord()];
  repository.leaseCurrent = false;
  const itemService = new FakeItemService();
  const workflowService = new FakeWorkflowService();
  const notificationService = new FakeNotificationService();
  const worker = createWorker(repository, {
    itemService,
    workflowService,
    notificationService,
  });

  await worker.start();
  await worker.runOnce();

  assert.deepEqual(itemService.payments, []);
  assert.deepEqual(workflowService.itemIds, []);
  assert.deepEqual(notificationService.notifications, []);
  assert.equal(
    repository.calls.some(({ name }) => name === 'markItemCreated'),
    false,
  );
  assert.equal(repository.calls.at(-1)?.name, 'releaseLease');
  await worker.stop();
});

test('worker renews the lease while a Bitrix item request is still running', async () => {
  const repository = new FakeRepository();
  const record = paymentRecord();
  repository.claimResult = [record];
  let finishItem: ((result: TochkaBitrixItemResult) => void) | undefined;
  const itemResult = new Promise<TochkaBitrixItemResult>((resolve) => {
    finishItem = resolve;
  });
  const worker = createWorker(repository, {
    itemService: new FakeItemService(itemResult),
    workerOptions: {
      leaseMs: 90,
      leaseHeartbeatIntervalMs: 20,
    },
  });

  await worker.start();
  const processing = worker.runOnce();
  await waitFor(() => repository.calls.some(({ name }) => name === 'renewLease'));

  assert.equal(repository.calls.some(({ name }) => name === 'releaseLease'), false);
  assert.deepEqual(
    repository.calls.find(({ name }) => name === 'renewLease')?.args,
    [record.id, 'worker-test', NOW, 90],
  );

  finishItem?.({
    itemId: 42,
    outcome: 'created',
    xmlId: 'TOCHKA:customer-001:payment-001',
  });
  await processing;
  const renewalCount = repository.calls.filter(({ name }) => name === 'renewLease').length;

  assert.equal(repository.calls.at(-1)?.name, 'releaseLease');
  await delay(30);
  assert.equal(
    repository.calls.filter(({ name }) => name === 'renewLease').length,
    renewalCount,
  );
  await worker.stop();
});

test('worker starts workflow only for a persisted Bitrix item ID', async () => {
  const repository = new FakeRepository();
  const record = paymentRecord({ status: 'item_created', bitrixItemId: '42' });
  repository.claimResult = [record];
  const itemService = new FakeItemService();
  const workflowService = new FakeWorkflowService();
  const worker = createWorker(repository, { itemService, workflowService });

  await worker.start();
  await worker.runOnce();

  assert.deepEqual(itemService.payments, []);
  assert.deepEqual(workflowService.itemIds, [42]);
  assert.deepEqual(
    repository.calls.find(({ name }) => name === 'markWorkflowStarted')?.args,
    [record.id, 'worker-test', 'workflow-001'],
  );
  await worker.stop();
});

test('worker moves an unresolved workflow start to needs_review without retrying it', async () => {
  const repository = new FakeRepository();
  const record = paymentRecord({ status: 'item_created', bitrixItemId: '42' });
  repository.claimResult = [record];
  const workflowService = new FakeWorkflowService({
    status: 'needs_review',
    reason: 'no_active_instance',
    activeWorkflowIds: [],
    documentId: [
      'crm',
      'Bitrix\\Crm\\Integration\\BizProc\\Document\\Dynamic',
      'DYNAMIC_1042_42',
    ],
  });
  const worker = createWorker(repository, { workflowService });

  await worker.start();
  await worker.runOnce();

  assert.deepEqual(
    repository.calls.find(({ name }) => name === 'markNeedsReview')?.args.slice(0, 3),
    [record.id, 'worker-test', 'workflow_no_active_instance'],
  );
  assert.equal(repository.calls.some(({ name }) => name === 'recordFailure'), false);
  await worker.stop();
});

test('worker applies safe retry schedule without persisting sensitive error text', async () => {
  const repository = new FakeRepository();
  const record = paymentRecord();
  repository.claimResult = [record];
  const error = Object.assign(new Error('secret payload and account'), {
    code: 'bitrix_unavailable',
    retryable: true,
  });
  const itemService = new FakeItemService(error);
  const workerLogger = new FakeLogger();
  const worker = createWorker(repository, { itemService, workerLogger });

  await worker.start();
  await worker.runOnce();

  const failure = repository.calls.find(({ name }) => name === 'recordFailure');
  assert.equal(failure?.args[2], 'item');
  assert.equal(failure?.args[3], 'bitrix_unavailable');
  assert.equal(failure?.args[4], 'Bitrix24 item processing failed.');
  assert.equal((failure?.args[5] as Date).toISOString(), '2026-08-26T09:01:00.000Z');
  assert.doesNotMatch(JSON.stringify(workerLogger.entries), /secret payload|account/i);
  await worker.stop();
});

test('worker sends the single failure notification on the sixth safe error', async () => {
  const repository = new FakeRepository();
  const record = paymentRecord({ consecutiveFailures: 5 });
  repository.claimResult = [record];
  const itemService = new FakeItemService(Object.assign(new Error('temporary'), {
    code: 'bitrix_unavailable',
    retryable: true,
  }));
  const notificationService = new FakeNotificationService();
  const worker = createWorker(repository, { itemService, notificationService });

  await worker.start();
  await worker.runOnce();

  assert.equal(notificationService.notifications.length, 1);
  assert.match(notificationService.notifications[0], /bitrix_unavailable/);
  assert.equal(repository.calls.some(({ name }) => name === 'markAlertSent'), true);
  const failure = repository.calls.find(({ name }) => name === 'recordFailure');
  assert.equal((failure?.args[5] as Date).toISOString(), '2026-08-27T09:00:00.000Z');
  await worker.stop();
});

test('worker sends a single actionable conflict or review notification', async () => {
  const repository = new FakeRepository();
  const record = paymentRecord({
    status: 'needs_review',
    alertPending: true,
    lastErrorCode: 'payload_conflict',
  });
  repository.claimResult = [record];
  const notificationService = new FakeNotificationService();
  const itemService = new FakeItemService();
  const worker = createWorker(repository, { notificationService, itemService });

  await worker.start();
  await worker.runOnce();

  assert.equal(notificationService.notifications.length, 1);
  assert.match(notificationService.notifications[0], /payload_conflict/);
  assert.doesNotMatch(
    notificationService.notifications[0],
    /00000000000000000003|secret-jwt|source-payload/,
  );
  assert.equal(repository.calls.some(({ name }) => name === 'markAlertSent'), true);
  assert.deepEqual(itemService.payments, []);
  await worker.stop();
});

test('worker defers recovery notification until workflow_started', async () => {
  const repository = new FakeRepository();
  const notificationService = new FakeNotificationService();
  const worker = createWorker(repository, { notificationService });
  await worker.start();

  repository.claimResult = [paymentRecord({
    status: 'item_created',
    bitrixItemId: '42',
    recoveryAlertPending: true,
    alertSentAt: NOW,
  })];
  await worker.runOnce();
  assert.equal(notificationService.notifications.length, 0);

  repository.calls.length = 0;
  repository.claimResult = [paymentRecord({
    status: 'workflow_started',
    bitrixItemId: '42',
    bitrixWorkflowId: 'workflow-001',
    recoveryAlertPending: true,
    alertSentAt: NOW,
  })];
  await worker.runOnce();

  assert.equal(notificationService.notifications.length, 1);
  assert.match(notificationService.notifications[0], /восстановлена/);
  assert.equal(
    repository.calls.some(({ name }) => name === 'markRecoveryAlertSent'),
    true,
  );
  await worker.stop();
});
