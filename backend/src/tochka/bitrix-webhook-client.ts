export interface BitrixWebhookApi {
  readonly portalHost: string;
  readonly userId: number;
  call<T>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export type BitrixFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type BitrixWebhookErrorCode =
  | 'bitrix_webhook_url_invalid'
  | 'bitrix_webhook_domain_denied'
  | 'bitrix_method_invalid'
  | 'bitrix_unavailable'
  | 'bitrix_response_invalid'
  | 'bitrix_request_failed';

export class BitrixWebhookError extends Error {
  readonly name = 'BitrixWebhookError';

  constructor(
    readonly code: BitrixWebhookErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly httpStatus?: number,
    readonly bitrixCode?: string,
  ) {
    super(message);
  }
}

export interface BitrixWebhookClientOptions {
  webhookUrl: string;
  allowedDomains: readonly string[];
  timeoutMs: number;
  fetchImpl?: BitrixFetch;
}

interface BitrixEnvelope<T> {
  result?: T;
  error?: unknown;
  error_description?: unknown;
}

const METHOD_PATTERN = /^[a-z][a-z0-9_.]*$/i;
const WEBHOOK_PATH_PATTERN = /^\/rest\/([1-9]\d*)\/([a-z0-9_-]{8,128})\/$/i;
const RETRYABLE_BITRIX_CODES = new Set([
  'ERROR_UNEXPECTED_ANSWER',
  'INTERNAL_SERVER_ERROR',
  'OPERATION_TIME_LIMIT',
  'OVERLOAD_LIMIT',
  'QUERY_LIMIT_EXCEEDED',
]);

function normalizeAllowedDomain(value: string) {
  const domain = value.trim().toLowerCase().replace(/\.$/, '');
  if (
    !domain ||
    !/^[a-z0-9.-]+$/.test(domain) ||
    domain.startsWith('.') ||
    domain.endsWith('.') ||
    domain.includes('..')
  ) {
    throw new BitrixWebhookError(
      'bitrix_webhook_url_invalid',
      'Bitrix24 allowed domain is invalid.',
      false,
    );
  }
  return domain;
}

function bitrixCodeOf(value: unknown) {
  return typeof value === 'string' && value.length <= 120 ? value : undefined;
}

function isRetryableResponse(status: number, bitrixCode?: string) {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500 ||
    (bitrixCode !== undefined && RETRYABLE_BITRIX_CODES.has(bitrixCode))
  );
}

export class BitrixWebhookClient implements BitrixWebhookApi {
  readonly portalHost: string;
  readonly userId: number;

  private readonly baseUrl: URL;
  private readonly timeoutMs: number;
  private readonly fetchImpl: BitrixFetch;

  constructor(options: BitrixWebhookClientOptions) {
    const allowedDomains = new Set(options.allowedDomains.map(normalizeAllowedDomain));
    if (allowedDomains.size === 0) {
      throw new BitrixWebhookError(
        'bitrix_webhook_url_invalid',
        'At least one Bitrix24 domain must be allowed.',
        false,
      );
    }
    if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1_000 || options.timeoutMs > 30_000) {
      throw new BitrixWebhookError(
        'bitrix_webhook_url_invalid',
        'Bitrix24 request timeout must be between 1000 and 30000 milliseconds.',
        false,
      );
    }

    let webhookUrl: URL;
    try {
      webhookUrl = new URL(options.webhookUrl.trim());
    } catch {
      throw new BitrixWebhookError(
        'bitrix_webhook_url_invalid',
        'Bitrix24 webhook URL is invalid.',
        false,
      );
    }

    const host = webhookUrl.hostname.toLowerCase().replace(/\.$/, '');
    if (!allowedDomains.has(host)) {
      throw new BitrixWebhookError(
        'bitrix_webhook_domain_denied',
        'Bitrix24 webhook domain is not allowed.',
        false,
      );
    }
    if (
      webhookUrl.protocol !== 'https:' ||
      webhookUrl.username ||
      webhookUrl.password ||
      (webhookUrl.port && webhookUrl.port !== '443') ||
      webhookUrl.search ||
      webhookUrl.hash
    ) {
      throw new BitrixWebhookError(
        'bitrix_webhook_url_invalid',
        'Bitrix24 webhook URL is invalid.',
        false,
      );
    }

    const pathMatch = WEBHOOK_PATH_PATTERN.exec(webhookUrl.pathname);
    if (!pathMatch) {
      throw new BitrixWebhookError(
        'bitrix_webhook_url_invalid',
        'Bitrix24 webhook URL must use the expected REST path.',
        false,
      );
    }

    const userId = Number(pathMatch[1]);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      throw new BitrixWebhookError(
        'bitrix_webhook_url_invalid',
        'Bitrix24 webhook user ID is invalid.',
        false,
      );
    }

    this.portalHost = host;
    this.userId = userId;
    this.baseUrl = webhookUrl;
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!METHOD_PATTERN.test(method)) {
      throw new BitrixWebhookError(
        'bitrix_method_invalid',
        'Bitrix24 REST method name is invalid.',
        false,
      );
    }

    let response: Response;
    try {
      response = await this.fetchImpl(new URL(`${method}.json`, this.baseUrl), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new BitrixWebhookError(
        'bitrix_unavailable',
        'Bitrix24 REST API is unavailable.',
        true,
      );
    }

    const payload = (await response.json().catch(() => null)) as BitrixEnvelope<T> | null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new BitrixWebhookError(
        'bitrix_response_invalid',
        'Bitrix24 REST API returned an invalid response.',
        response.ok || isRetryableResponse(response.status),
        response.status,
      );
    }

    const bitrixCode = bitrixCodeOf(payload.error);
    if (!response.ok || payload.error !== undefined) {
      throw new BitrixWebhookError(
        'bitrix_request_failed',
        'Bitrix24 REST API rejected the request.',
        isRetryableResponse(response.status, bitrixCode),
        response.status,
        bitrixCode,
      );
    }
    if (!Object.prototype.hasOwnProperty.call(payload, 'result')) {
      throw new BitrixWebhookError(
        'bitrix_response_invalid',
        'Bitrix24 REST API returned an invalid response.',
        true,
        response.status,
      );
    }
    return payload.result as T;
  }
}
