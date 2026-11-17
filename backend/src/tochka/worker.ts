import { randomUUID } from 'node:crypto';

import type { TochkaIncomingPayment } from '../db/schema/tochka.js';
import { logger } from '../logger.js';
import type { TochkaBitrixItemService } from './bitrix-item.service.js';
import type { TochkaBitrixNotificationService } from './bitrix-notification.service.js';
import { nextRetryAt } from './retry.js';
import type {
  TochkaFailureStage,
  TochkaPaymentRepository,
} from './tochka-payment.repository.js';
import type { TochkaWorkflowService } from './workflow.service.js';

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_PREFLIGHT_RETRY_INTERVAL_MS = 60_000;
const DEFAULT_LEASE_MS = 2 * 60 * 1_000;
const DEFAULT_BATCH_SIZE = 10;

type WorkerRepository = Pick<
  TochkaPaymentRepository,
  | 'claimDue'
  | 'isLeaseCurrent'
  | 'markAlertSent'
  | 'markItemCreated'
  | 'markNeedsReview'
  | 'markRecoveryAlertSent'
  | 'markWorkflowStarted'
  | 'recordFailure'
  | 'releaseLease'
  | 'renewLease'
>;

type WorkerItemService = Pick<TochkaBitrixItemService, 'createOrRecover'>;
type WorkerWorkflowService = Pick<TochkaWorkflowService, 'startWithRecovery'>;
type WorkerNotificationService = Pick<TochkaBitrixNotificationService, 'notify'>;

interface WorkerLogger {
  info(bindings: Record<string, unknown>, message: string): void;
  warn(bindings: Record<string, unknown>, message: string): void;
  error(bindings: Record<string, unknown>, message: string): void;
}

export interface TochkaWorkerDependencies {
  repository: WorkerRepository;
  itemService: WorkerItemService;
  workflowService: WorkerWorkflowService;
  notificationService: WorkerNotificationService;
  preflight: () => Promise<unknown>;
  workerLogger?: WorkerLogger;
}

export interface TochkaWorkerOptions {
  batchSize?: number;
  leaseMs?: number;
  leaseHeartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  preflightRetryIntervalMs?: number;
  leaseOwner?: string;
  now?: () => Date;
  runImmediately?: boolean;
}

type WorkerState = 'idle' | 'starting' | 'ready' | 'not_ready' | 'stopped';

interface TaggedError {
  code?: unknown;
  needsReview?: unknown;
  retryable?: unknown;
}

export class TochkaWorkerNotReadyError extends Error {
  readonly name = 'TochkaWorkerNotReadyError';
  readonly code = 'tochka_worker_not_ready';
}

function positiveInteger(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return value;
}

function errorTag(error: unknown): TaggedError {
  return typeof error === 'object' && error !== null ? error : {};
}

function safeErrorCode(error: unknown, fallback: string) {
  const code = errorTag(error).code;
  return typeof code === 'string' && /^[a-z0-9_.:-]{1,120}$/i.test(code)
    ? code.toLowerCase()
    : fallback;
}

function shouldReview(error: unknown) {
  const tagged = errorTag(error);
  return tagged.needsReview === true || tagged.retryable === false;
}

function safeErrorSummary(stage: TochkaFailureStage) {
  if (stage === 'item') return 'Bitrix24 item processing failed.';
  if (stage === 'workflow') return 'Bitrix24 workflow processing failed.';
  return 'Bitrix24 administrator notification failed.';
}

function safeNotificationValue(value: string) {
  return value.replace(/[\r\n\[\]<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 255);
}

function failureNotification(record: TochkaIncomingPayment) {
  const lines = [
    'Интеграция Точки требует внимания.',
    `Запись inbox: ${record.id}`,
    `customerCode: ${safeNotificationValue(record.customerCode)}`,
    `paymentId: ${safeNotificationValue(record.paymentId)}`,
    `Статус: ${record.status}`,
    `Код ошибки: ${safeNotificationValue(record.lastErrorCode ?? 'processing_failed')}`,
  ];
  if (record.bitrixItemId) lines.push(`Элемент Bitrix24: ${safeNotificationValue(record.bitrixItemId)}`);
  return lines.join('\n');
}

function recoveryNotification(record: TochkaIncomingPayment) {
  const lines = [
    'Интеграция Точки восстановлена.',
    `Запись inbox: ${record.id}`,
    `customerCode: ${safeNotificationValue(record.customerCode)}`,
    `paymentId: ${safeNotificationValue(record.paymentId)}`,
  ];
  if (record.bitrixItemId) lines.push(`Элемент Bitrix24: ${safeNotificationValue(record.bitrixItemId)}`);
  if (record.bitrixWorkflowId) {
    lines.push(`Процесс Bitrix24: ${safeNotificationValue(record.bitrixWorkflowId)}`);
  }
  return lines.join('\n');
}

function bitrixItemId(record: TochkaIncomingPayment) {
  if (record.bitrixItemId === null) return undefined;
  const itemId = Number(record.bitrixItemId);
  return Number.isSafeInteger(itemId) && itemId > 0 ? itemId : undefined;
}

export class TochkaWorker {
  private readonly repository: WorkerRepository;
  private readonly itemService: WorkerItemService;
  private readonly workflowService: WorkerWorkflowService;
  private readonly notificationService: WorkerNotificationService;
  private readonly preflight: () => Promise<unknown>;
  private readonly workerLogger: WorkerLogger;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly leaseHeartbeatIntervalMs: number;
  private readonly pollIntervalMs: number;
  private readonly preflightRetryIntervalMs: number;
  private readonly leaseOwner: string;
  private readonly now: () => Date;
  private readonly runImmediately: boolean;

  private state: WorkerState = 'idle';
  private readinessCode = 'tochka_worker_not_started';
  private pollTimer?: NodeJS.Timeout;
  private preflightRetryTimer?: NodeJS.Timeout;
  private preflightTask?: Promise<boolean>;
  private pollTask?: Promise<void>;

  constructor(dependencies: TochkaWorkerDependencies, options: TochkaWorkerOptions = {}) {
    this.repository = dependencies.repository;
    this.itemService = dependencies.itemService;
    this.workflowService = dependencies.workflowService;
    this.notificationService = dependencies.notificationService;
    this.preflight = dependencies.preflight;
    this.workerLogger = dependencies.workerLogger ?? logger;
    this.batchSize = positiveInteger(options.batchSize ?? DEFAULT_BATCH_SIZE, 'batchSize');
    this.leaseMs = positiveInteger(options.leaseMs ?? DEFAULT_LEASE_MS, 'leaseMs');
    this.leaseHeartbeatIntervalMs = positiveInteger(
      options.leaseHeartbeatIntervalMs ?? Math.max(1, Math.floor(this.leaseMs / 3)),
      'leaseHeartbeatIntervalMs',
    );
    if (this.leaseHeartbeatIntervalMs >= this.leaseMs) {
      throw new TypeError('leaseHeartbeatIntervalMs must be shorter than leaseMs.');
    }
    this.pollIntervalMs = positiveInteger(
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      'pollIntervalMs',
    );
    this.preflightRetryIntervalMs = positiveInteger(
      options.preflightRetryIntervalMs ?? DEFAULT_PREFLIGHT_RETRY_INTERVAL_MS,
      'preflightRetryIntervalMs',
    );
    this.leaseOwner = options.leaseOwner ?? `tochka-worker-${process.pid}-${randomUUID()}`;
    this.now = options.now ?? (() => new Date());
    this.runImmediately = options.runImmediately ?? true;
  }

  start(): Promise<boolean> {
    if (this.state === 'ready') return Promise.resolve(true);
    if (this.preflightTask) return this.preflightTask;
    if (this.state === 'stopped') {
      return Promise.reject(new Error('A stopped Tochka worker cannot be started again.'));
    }

    if (this.preflightRetryTimer) clearTimeout(this.preflightRetryTimer);
    this.preflightRetryTimer = undefined;
    const preflightTask = this.attemptPreflight().finally(() => {
      if (this.preflightTask === preflightTask) this.preflightTask = undefined;
    });
    this.preflightTask = preflightTask;
    return preflightTask;
  }

  private async attemptPreflight() {
    this.state = 'starting';
    try {
      await this.preflight();
    } catch (error) {
      if (this.isStopped()) return false;
      this.readinessCode = safeErrorCode(error, 'tochka_preflight_failed');
      this.state = 'not_ready';
      this.workerLogger.error(
        { errorCode: this.readinessCode },
        'Tochka worker preflight failed',
      );
      if (errorTag(error).retryable !== false) this.schedulePreflightRetry();
      return false;
    }

    if (this.isStopped()) return false;

    this.readinessCode = '';
    this.state = 'ready';
    this.pollTimer = setInterval(() => this.schedulePoll(), this.pollIntervalMs);
    this.pollTimer.unref?.();

    if (this.runImmediately) {
      this.schedulePoll();
    }
    this.workerLogger.info({ leaseOwner: this.leaseOwner }, 'Tochka worker started');
    return true;
  }

  assertReady() {
    if (this.state !== 'ready') {
      throw new TochkaWorkerNotReadyError(
        this.readinessCode || `tochka_worker_${this.state}`,
      );
    }
  }

  async runOnce() {
    this.assertReady();
    const records = await this.repository.claimDue(
      this.leaseOwner,
      this.now(),
      this.batchSize,
      this.leaseMs,
    );
    await Promise.all(records.map(async (record) => {
      try {
        await this.processRecordWithLeaseHeartbeat(record);
      } catch (error) {
        this.workerLogger.error(
          {
            errorCode: safeErrorCode(error, 'tochka_record_processing_failed'),
            recordId: record.id,
          },
          'Tochka worker could not persist a record transition',
        );
      }
    }));
  }

  async stop() {
    if (this.state === 'stopped') return;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.preflightRetryTimer) clearTimeout(this.preflightRetryTimer);
    this.pollTimer = undefined;
    this.preflightRetryTimer = undefined;
    this.state = 'stopped';
    await Promise.allSettled(
      [this.preflightTask, this.pollTask].filter(Boolean),
    );
    this.workerLogger.info({ leaseOwner: this.leaseOwner }, 'Tochka worker stopped');
  }

  private schedulePoll() {
    if (this.state !== 'ready' || this.pollTask) return;
    this.pollTask = this.runOnce()
      .catch((error) => {
        this.workerLogger.warn(
          { errorCode: safeErrorCode(error, 'tochka_poll_failed') },
          'Tochka worker poll failed',
        );
      })
      .finally(() => {
        this.pollTask = undefined;
      });
  }

  private schedulePreflightRetry() {
    if (this.state !== 'not_ready' || this.preflightRetryTimer) return;
    this.preflightRetryTimer = setTimeout(() => {
      this.preflightRetryTimer = undefined;
      if (this.state !== 'not_ready') return;
      void this.start().catch((error) => {
        this.workerLogger.warn(
          { errorCode: safeErrorCode(error, 'tochka_preflight_retry_failed') },
          'Tochka worker preflight retry failed',
        );
      });
    }, this.preflightRetryIntervalMs);
    this.preflightRetryTimer.unref?.();
  }

  private isStopped() {
    return this.state === 'stopped';
  }

  private async processRecordWithLeaseHeartbeat(record: TochkaIncomingPayment) {
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let heartbeatTask: Promise<void> | undefined;
    let leaseActive = true;

    const renew = () => {
      if (!leaseActive || heartbeatTask) return;
      const task = this.repository
        .renewLease(record.id, this.leaseOwner, this.now(), this.leaseMs)
        .then((renewed) => {
          if (renewed) return;
          leaseActive = false;
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          this.workerLogger.warn(
            { errorCode: 'tochka_lease_lost', recordId: record.id },
            'Tochka worker lost a payment lease during processing',
          );
        })
        .catch((error) => {
          this.workerLogger.warn(
            {
              errorCode: safeErrorCode(error, 'tochka_lease_renewal_failed'),
              recordId: record.id,
            },
            'Tochka payment lease renewal failed',
          );
        })
        .finally(() => {
          if (heartbeatTask === task) heartbeatTask = undefined;
        });
      heartbeatTask = task;
    };

    heartbeatTimer = setInterval(renew, this.leaseHeartbeatIntervalMs);
    heartbeatTimer.unref?.();
    try {
      await this.processRecord(record);
    } finally {
      leaseActive = false;
      clearInterval(heartbeatTimer);
      await heartbeatTask;
      await this.repository.releaseLease(record.id, this.leaseOwner);
    }
  }

  private async processRecord(record: TochkaIncomingPayment) {
    let stage: TochkaFailureStage = record.status === 'received' ? 'item' : 'workflow';
    try {
      if (record.alertPending) {
        if (!await this.isRecordCurrent(record)) return;
        stage = 'notification';
        await this.notificationService.notify(
          failureNotification(record),
        );
        const alertRecorded = await this.repository.markAlertSent(
          record.id,
          this.leaseOwner,
          record.status,
        );
        if (!alertRecorded) return;
        record.alertPending = false;
        record.alertSentAt = this.now();
        if (record.status === 'needs_review') return;
      }

      if (record.status === 'workflow_started') {
        if (record.recoveryAlertPending) {
          if (!await this.isRecordCurrent(record)) return;
          stage = 'notification';
          await this.notificationService.notify(
            recoveryNotification(record),
          );
          await this.repository.markRecoveryAlertSent(
            record.id,
            this.leaseOwner,
            record.status,
          );
        }
        return;
      }

      if (record.status === 'needs_review') return;

      if (record.status === 'received') {
        if (!await this.isRecordCurrent(record)) return;
        stage = 'item';
        const result = await this.itemService.createOrRecover(record.normalizedPayload);
        await this.repository.markItemCreated(
          record.id,
          this.leaseOwner,
          String(result.itemId),
        );
        return;
      }

      stage = 'workflow';
      const itemId = bitrixItemId(record);
      if (itemId === undefined) {
        await this.repository.markNeedsReview(
          record.id,
          this.leaseOwner,
          'bitrix_item_id_invalid',
          'A persisted Bitrix24 item ID is missing or invalid.',
          record.status,
        );
        return;
      }

      if (!await this.isRecordCurrent(record)) return;
      const result = await this.workflowService.startWithRecovery(itemId);
      if (result.status === 'needs_review') {
        await this.repository.markNeedsReview(
          record.id,
          this.leaseOwner,
          `workflow_${result.reason}`,
          'The Bitrix24 workflow start result requires manual review.',
          record.status,
        );
        return;
      }
      await this.repository.markWorkflowStarted(
        record.id,
        this.leaseOwner,
        result.workflowId,
      );
    } catch (error) {
      if (!await this.isRecordCurrent(record)) return;
      const code = safeErrorCode(error, `tochka_${stage}_failed`);
      const summary = safeErrorSummary(stage);
      if (stage !== 'notification' && shouldReview(error)) {
        await this.repository.markNeedsReview(
          record.id,
          this.leaseOwner,
          code,
          summary,
          record.status,
        );
        return;
      }
      const failures = record.consecutiveFailures + 1;
      if (
        stage !== 'notification'
        && failures >= 6
        && !record.alertPending
        && record.alertSentAt === null
      ) {
        try {
          await this.notificationService.notify(
            failureNotification({ ...record, lastErrorCode: code }),
          );
          await this.repository.markAlertSent(
            record.id,
            this.leaseOwner,
            record.status,
          );
          record.alertSentAt = this.now();
        } catch (notificationError) {
          this.workerLogger.warn(
            {
              errorCode: safeErrorCode(
                notificationError,
                'tochka_failure_notification_failed',
              ),
              recordId: record.id,
            },
            'Tochka failure notification could not be delivered',
          );
        }
      }
      await this.repository.recordFailure(
        record,
        this.leaseOwner,
        stage,
        code,
        summary,
        nextRetryAt(this.now(), failures),
      );
    }
  }

  private isRecordCurrent(record: TochkaIncomingPayment) {
    return this.repository.isLeaseCurrent(
      record.id,
      this.leaseOwner,
      record.status,
      this.now(),
    );
  }
}
