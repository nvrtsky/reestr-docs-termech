import assert from 'node:assert/strict';
import test from 'node:test';

import { BitrixWebhookError, type BitrixWebhookApi } from './bitrix-webhook-client.js';
import {
  TochkaWorkflowService,
  tochkaWorkflowDocumentId,
} from './workflow.service.js';

class FakeBitrix implements BitrixWebhookApi {
  readonly portalHost = 'thermech.bitrix24.ru';
  readonly userId = 17;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(private readonly results: Array<unknown | Error>) {}

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    const result = this.results.shift();
    if (result instanceof Error) throw result;
    return result as T;
  }
}

test('TochkaWorkflowService starts template 394 for the dynamic item', async () => {
  const bitrix = new FakeBitrix(['workflow-1']);
  const service = new TochkaWorkflowService(bitrix);

  assert.deepEqual(await service.startWithRecovery(81), {
    status: 'started',
    workflowId: 'workflow-1',
    documentId: [
      'crm',
      'Bitrix\\Crm\\Integration\\BizProc\\Document\\Dynamic',
      'DYNAMIC_1042_81',
    ],
  });
  assert.deepEqual(bitrix.calls[0], {
    method: 'bizproc.workflow.start',
    params: {
      TEMPLATE_ID: 394,
      DOCUMENT_ID: tochkaWorkflowDocumentId(81),
    },
  });
});

test('TochkaWorkflowService recovers a delayed active instance without real sleep', async () => {
  const bitrix = new FakeBitrix([
    new BitrixWebhookError('bitrix_unavailable', 'Unavailable.', true),
    [],
    [{ ID: 'workflow-delayed' }],
  ]);
  const sleeps: number[] = [];
  const service = new TochkaWorkflowService(bitrix, {
    recoveryDelayMs: 30_000,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
  });

  const result = await service.startWithRecovery(82);
  assert.equal(result.status, 'recovered');
  assert.equal(result.status === 'recovered' ? result.workflowId : undefined, 'workflow-delayed');
  assert.deepEqual(sleeps, [30_000]);
  assert.deepEqual(bitrix.calls.map(({ method }) => method), [
    'bizproc.workflow.start',
    'bizproc.workflow.instances',
    'bizproc.workflow.instances',
  ]);
});

test('TochkaWorkflowService returns needs_review after an unresolved ambiguous start', async () => {
  const bitrix = new FakeBitrix([
    new BitrixWebhookError('bitrix_unavailable', 'Unavailable.', true),
    [],
    [],
  ]);
  const service = new TochkaWorkflowService(bitrix, { sleep: async () => undefined });

  assert.deepEqual(await service.startWithRecovery(83), {
    status: 'needs_review',
    reason: 'no_active_instance',
    activeWorkflowIds: [],
    documentId: [
      'crm',
      'Bitrix\\Crm\\Integration\\BizProc\\Document\\Dynamic',
      'DYNAMIC_1042_83',
    ],
  });
});

test('TochkaWorkflowService never hides observed duplicate workflow instances', async () => {
  const bitrix = new FakeBitrix([
    new BitrixWebhookError('bitrix_response_invalid', 'Invalid response.', true),
    [{ ID: 'workflow-a' }, { ID: 'workflow-b' }],
    [{ ID: 'workflow-a' }],
  ]);
  const service = new TochkaWorkflowService(bitrix, { sleep: async () => undefined });

  const result = await service.startWithRecovery(84);
  assert.equal(result.status, 'needs_review');
  assert.equal(
    result.status === 'needs_review' ? result.reason : undefined,
    'multiple_active_instances',
  );
  assert.deepEqual(
    result.status === 'needs_review' ? result.activeWorkflowIds : [],
    ['workflow-a', 'workflow-b'],
  );
});

test('TochkaWorkflowService performs both checks and catches a later second instance', async () => {
  const bitrix = new FakeBitrix([
    new BitrixWebhookError('bitrix_unavailable', 'Unavailable.', true),
    [{ ID: 'workflow-a' }],
    [{ ID: 'workflow-a' }, { ID: 'workflow-b' }],
  ]);
  const sleeps: number[] = [];
  const service = new TochkaWorkflowService(bitrix, {
    recoveryDelayMs: 30_000,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
  });

  const result = await service.startWithRecovery(87);
  assert.equal(result.status, 'needs_review');
  assert.equal(
    result.status === 'needs_review' ? result.reason : undefined,
    'multiple_active_instances',
  );
  assert.deepEqual(sleeps, [30_000]);
  assert.deepEqual(bitrix.calls.map(({ method }) => method), [
    'bizproc.workflow.start',
    'bizproc.workflow.instances',
    'bizproc.workflow.instances',
  ]);
});

test('TochkaWorkflowService keeps the single instance observed before it completes', async () => {
  const bitrix = new FakeBitrix([
    new BitrixWebhookError('bitrix_unavailable', 'Unavailable.', true),
    [{ ID: 'workflow-short' }],
    [],
  ]);
  const service = new TochkaWorkflowService(bitrix, { sleep: async () => undefined });

  const result = await service.startWithRecovery(88);
  assert.equal(result.status, 'recovered');
  assert.equal(
    result.status === 'recovered' ? result.workflowId : undefined,
    'workflow-short',
  );
});

test('TochkaWorkflowService propagates deterministic start rejection without recovery', async () => {
  const bitrix = new FakeBitrix([
    new BitrixWebhookError(
      'bitrix_request_failed',
      'Rejected.',
      false,
      400,
      'ERROR_WRONG_WORKFLOW_ID',
    ),
  ]);
  const service = new TochkaWorkflowService(bitrix, { sleep: async () => undefined });

  await assert.rejects(service.startWithRecovery(85), BitrixWebhookError);
  assert.deepEqual(bitrix.calls.map(({ method }) => method), ['bizproc.workflow.start']);
});

test('TochkaWorkflowService recovers a structured transient server rejection without retrying start', async () => {
  const bitrix = new FakeBitrix([
    new BitrixWebhookError(
      'bitrix_request_failed',
      'Rejected.',
      true,
      503,
      'INTERNAL_SERVER_ERROR',
    ),
    [],
    [],
  ]);
  const service = new TochkaWorkflowService(bitrix, { sleep: async () => undefined });

  assert.deepEqual(await service.startWithRecovery(86), {
    status: 'needs_review',
    reason: 'no_active_instance',
    activeWorkflowIds: [],
    documentId: [
      'crm',
      'Bitrix\\Crm\\Integration\\BizProc\\Document\\Dynamic',
      'DYNAMIC_1042_86',
    ],
  });
  assert.deepEqual(bitrix.calls.map(({ method }) => method), [
    'bizproc.workflow.start',
    'bizproc.workflow.instances',
    'bizproc.workflow.instances',
  ]);
});
