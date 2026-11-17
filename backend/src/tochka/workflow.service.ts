import {
  BitrixWebhookError,
  type BitrixWebhookApi,
} from './bitrix-webhook-client.js';
import {
  TOCHKA_ENTITY_TYPE_ID,
  TOCHKA_WORKFLOW_DOCUMENT_CLASS,
  TOCHKA_WORKFLOW_TEMPLATE_ID,
} from './bitrix-fields.js';

export type TochkaWorkflowDocumentId = readonly [
  'crm',
  typeof TOCHKA_WORKFLOW_DOCUMENT_CLASS,
  string,
];

export type Sleep = (milliseconds: number) => Promise<void>;

export interface TochkaWorkflowServiceOptions {
  recoveryDelayMs?: number;
  sleep?: Sleep;
}

export type TochkaWorkflowStartResult =
  | {
      status: 'started' | 'recovered';
      workflowId: string;
      documentId: TochkaWorkflowDocumentId;
    }
  | {
      status: 'needs_review';
      reason: 'no_active_instance' | 'multiple_active_instances' | 'recovery_check_failed';
      activeWorkflowIds: readonly string[];
      documentId: TochkaWorkflowDocumentId;
    };

export class TochkaWorkflowResponseError extends Error {
  readonly name = 'TochkaWorkflowResponseError';
  readonly code = 'tochka_workflow_response_invalid';
  readonly retryable = true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validItemId(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TochkaWorkflowResponseError('Bitrix24 item ID is invalid.');
  }
  return value;
}

function workflowIdOf(value: unknown) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (!isRecord(value)) return undefined;
  const candidate = value.ID ?? value.id ?? value.workflowId;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
}

function instanceListOf(result: unknown): readonly unknown[] {
  if (Array.isArray(result)) return result;
  if (isRecord(result) && Array.isArray(result.instances)) return result.instances;
  if (isRecord(result) && Array.isArray(result.items)) return result.items;
  throw new TochkaWorkflowResponseError(
    'bizproc.workflow.instances returned an unsupported result shape.',
  );
}

function defaultSleep(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

export function tochkaWorkflowDocumentId(itemId: number): TochkaWorkflowDocumentId {
  return [
    'crm',
    TOCHKA_WORKFLOW_DOCUMENT_CLASS,
    `DYNAMIC_${TOCHKA_ENTITY_TYPE_ID}_${validItemId(itemId)}`,
  ];
}

function isAmbiguousStartError(error: unknown) {
  if (error instanceof TochkaWorkflowResponseError) return true;
  if (!(error instanceof BitrixWebhookError)) return false;
  if (error.code === 'bitrix_unavailable' || error.code === 'bitrix_response_invalid') {
    return true;
  }
  if (error.code !== 'bitrix_request_failed' || !error.retryable) return false;

  return (
    error.httpStatus === undefined
    || error.httpStatus === 408
    || error.httpStatus >= 500
    || error.bitrixCode === 'INTERNAL_SERVER_ERROR'
    || error.bitrixCode === 'ERROR_UNEXPECTED_ANSWER'
  );
}

export class TochkaWorkflowService {
  private readonly recoveryDelayMs: number;
  private readonly sleep: Sleep;

  constructor(
    private readonly bitrix: BitrixWebhookApi,
    options: TochkaWorkflowServiceOptions = {},
  ) {
    this.recoveryDelayMs = options.recoveryDelayMs ?? 30_000;
    if (
      !Number.isInteger(this.recoveryDelayMs) ||
      this.recoveryDelayMs < 0 ||
      this.recoveryDelayMs > 300_000
    ) {
      throw new TochkaWorkflowResponseError('Workflow recovery delay is invalid.');
    }
    this.sleep = options.sleep ?? defaultSleep;
  }

  async findActiveWorkflowIds(itemId: number): Promise<string[]> {
    const documentId = tochkaWorkflowDocumentId(itemId);
    const result = await this.bitrix.call<unknown>('bizproc.workflow.instances', {
      select: ['ID', 'MODULE_ID', 'ENTITY', 'DOCUMENT_ID', 'TEMPLATE_ID', 'STARTED'],
      filter: {
        MODULE_ID: 'crm',
        ENTITY: TOCHKA_WORKFLOW_DOCUMENT_CLASS,
        DOCUMENT_ID: documentId[2],
        TEMPLATE_ID: TOCHKA_WORKFLOW_TEMPLATE_ID,
      },
      order: { STARTED: 'DESC' },
      start: 0,
    });
    const ids = instanceListOf(result).map(workflowIdOf);
    if (ids.some((id) => id === undefined)) {
      throw new TochkaWorkflowResponseError(
        'bizproc.workflow.instances returned an instance without an ID.',
      );
    }
    return [...new Set(ids as string[])];
  }

  async start(itemId: number): Promise<string> {
    const result = await this.bitrix.call<unknown>('bizproc.workflow.start', {
      TEMPLATE_ID: TOCHKA_WORKFLOW_TEMPLATE_ID,
      DOCUMENT_ID: tochkaWorkflowDocumentId(itemId),
    });
    const workflowId = workflowIdOf(result);
    if (!workflowId) {
      throw new TochkaWorkflowResponseError(
        'bizproc.workflow.start returned a response without a workflow ID.',
      );
    }
    return workflowId;
  }

  async startWithRecovery(itemId: number): Promise<TochkaWorkflowStartResult> {
    const documentId = tochkaWorkflowDocumentId(itemId);
    try {
      const workflowId = await this.start(itemId);
      return { status: 'started', workflowId, documentId };
    } catch (error) {
      if (!isAmbiguousStartError(error)) throw error;
    }

    let firstCheck: string[] | undefined;
    try {
      firstCheck = await this.findActiveWorkflowIds(itemId);
    } catch {
      firstCheck = undefined;
    }
    await this.sleep(this.recoveryDelayMs);

    let secondCheck: string[] | undefined;
    try {
      secondCheck = await this.findActiveWorkflowIds(itemId);
    } catch {
      secondCheck = undefined;
    }

    const observedIds = [...new Set([...(firstCheck ?? []), ...(secondCheck ?? [])])];
    if (
      (firstCheck?.length ?? 0) > 1
      || (secondCheck?.length ?? 0) > 1
      || observedIds.length > 1
    ) {
      return {
        status: 'needs_review',
        reason: 'multiple_active_instances',
        activeWorkflowIds: observedIds,
        documentId,
      };
    }
    if (firstCheck === undefined || secondCheck === undefined) {
      return {
        status: 'needs_review',
        reason: 'recovery_check_failed',
        activeWorkflowIds: observedIds,
        documentId,
      };
    }
    if (observedIds.length === 1) {
      return { status: 'recovered', workflowId: observedIds[0], documentId };
    }
    return {
      status: 'needs_review',
      reason: 'no_active_instance',
      activeWorkflowIds: observedIds,
      documentId,
    };
  }
}
