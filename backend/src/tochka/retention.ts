import { logger } from '../logger.js';
import type { TochkaPaymentRepository } from './tochka-payment.repository.js';

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;

type RetentionRepository = Pick<TochkaPaymentRepository, 'purgeRawData'>;

interface RetentionLogger {
  info(bindings: Record<string, unknown>, message: string): void;
  warn(bindings: Record<string, unknown>, message: string): void;
}

export interface TochkaRetentionOptions {
  intervalMs?: number;
  retentionMs?: number;
  now?: () => Date;
  retentionLogger?: RetentionLogger;
  runImmediately?: boolean;
}

function positiveInteger(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return value;
}

function safeErrorCode(error: unknown) {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[a-z0-9_.:-]{1,120}$/i.test(code)) {
      return code.toLowerCase();
    }
  }
  return 'tochka_retention_failed';
}

export class TochkaRawDataRetention {
  private readonly intervalMs: number;
  private readonly retentionMs: number;
  private readonly now: () => Date;
  private readonly retentionLogger: RetentionLogger;
  private readonly runImmediately: boolean;
  private timer?: NodeJS.Timeout;
  private task?: Promise<void>;
  private started = false;

  constructor(
    private readonly repository: RetentionRepository,
    options: TochkaRetentionOptions = {},
  ) {
    this.intervalMs = positiveInteger(options.intervalMs ?? DEFAULT_INTERVAL_MS, 'intervalMs');
    this.retentionMs = positiveInteger(options.retentionMs ?? DEFAULT_RETENTION_MS, 'retentionMs');
    this.now = options.now ?? (() => new Date());
    this.retentionLogger = options.retentionLogger ?? logger;
    this.runImmediately = options.runImmediately ?? true;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => this.schedule(), this.intervalMs);
    this.timer.unref?.();
    if (this.runImmediately) this.schedule();
  }

  async runOnce() {
    const cutoff = new Date(this.now().getTime() - this.retentionMs);
    const purged = await this.repository.purgeRawData(cutoff);
    if (purged.length > 0) {
      this.retentionLogger.info(
        { purgedRecords: purged.length },
        'Tochka raw payload retention completed',
      );
    }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.started = false;
    await this.task;
  }

  private schedule() {
    if (!this.started || this.task) return;
    this.task = this.runOnce()
      .catch((error) => {
        this.retentionLogger.warn(
          { errorCode: safeErrorCode(error) },
          'Tochka raw payload retention failed',
        );
      })
      .finally(() => {
        this.task = undefined;
      });
  }
}
