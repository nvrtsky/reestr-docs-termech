import { pathToFileURL } from 'node:url';

import { parseTochkaAllowedRecipientsJson } from './payload.js';

const TOCHKA_API_BASE_URL = 'https://enter.tochka.com/uapi';
const TOCHKA_WEBHOOK_PATH = '/api/v1/tochka/events';
const INCOMING_PAYMENT = 'incomingPayment';
const DEFAULT_TIMEOUT_MS = 15_000;

type FetchImplementation = typeof fetch;

interface TochkaWebhook {
  url: string;
  webhooksList: string[];
}

interface TochkaWebhookResponse {
  Data: TochkaWebhook;
}

export interface SetupBankInput {
  apiToken: string;
  clientId: string;
  webOrigin: string;
}

export interface SetupBankOptions {
  fetchImpl?: FetchImplementation;
  timeoutMs?: number;
}

export type SetupBankResult =
  | { status: 'created'; url: string }
  | { status: 'unchanged'; url: string };

export class TochkaWebhookConflictError extends Error {
  constructor() {
    super('For this client_id, another webhook configuration already exists. No changes were made.');
    this.name = 'TochkaWebhookConflictError';
  }
}

function requiredSecret(value: string, name: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new Error(`${name} is required.`);
  }

  return normalized;
}

export function buildTochkaWebhookUrl(webOrigin: string): string {
  const origin = new URL(webOrigin);

  if (
    origin.protocol !== 'https:'
    || (origin.port !== '' && origin.port !== '443')
    || origin.username !== ''
    || origin.password !== ''
    || origin.pathname !== '/'
    || origin.search !== ''
    || origin.hash !== ''
  ) {
    throw new Error('WEB_ORIGIN must be an HTTPS origin on port 443 without credentials, path, query, or fragment.');
  }

  return new URL(TOCHKA_WEBHOOK_PATH, origin).toString();
}

function isWebhook(value: unknown): value is TochkaWebhook {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate.url === 'string'
    && Array.isArray(candidate.webhooksList)
    && candidate.webhooksList.every((event) => typeof event === 'string');
}

function parseWebhookResponse(value: unknown): TochkaWebhook {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Tochka API returned an invalid webhook response.');
  }

  const response = value as Partial<TochkaWebhookResponse>;
  if (!isWebhook(response.Data)) {
    throw new Error('Tochka API returned an invalid webhook response.');
  }

  return response.Data;
}

function isExpectedWebhook(webhook: TochkaWebhook, url: string): boolean {
  return webhook.url === url
    && webhook.webhooksList.length === 1
    && webhook.webhooksList[0] === INCOMING_PAYMENT;
}

function readErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }

  const code = (value as Record<string, unknown>).code;
  return typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/.test(code)
    ? code
    : undefined;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Tochka API returned non-JSON data with HTTP ${response.status}.`);
  }
}

async function requestTochka(
  fetchImpl: FetchImplementation,
  url: string,
  apiToken: string,
  timeoutMs: number,
  method: 'GET' | 'PUT',
  body?: TochkaWebhook,
): Promise<{ response: Response; payload: unknown }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiToken}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await readJson(response);
    return { response, payload };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Tochka API returned non-JSON')) {
      throw error;
    }

    throw new Error('Could not reach Tochka API.');
  } finally {
    clearTimeout(timeout);
  }
}

function throwApiError(response: Response, payload: unknown): never {
  const code = readErrorCode(payload);
  const suffix = code === undefined ? '' : `, code ${code}`;
  throw new Error(`Tochka API request failed with HTTP ${response.status}${suffix}.`);
}

export async function setupBankWebhook(
  input: SetupBankInput,
  options: SetupBankOptions = {},
): Promise<SetupBankResult> {
  const apiToken = requiredSecret(input.apiToken, 'TOCHKA_API_TOKEN');
  const clientId = requiredSecret(input.clientId, 'TOCHKA_CLIENT_ID');
  const webhookUrl = buildTochkaWebhookUrl(input.webOrigin);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const endpoint = `${TOCHKA_API_BASE_URL}/webhook/v1.0/${encodeURIComponent(clientId)}`;

  const current = await requestTochka(fetchImpl, endpoint, apiToken, timeoutMs, 'GET');
  if (current.response.ok) {
    const webhook = parseWebhookResponse(current.payload);
    if (isExpectedWebhook(webhook, webhookUrl)) {
      return { status: 'unchanged', url: webhookUrl };
    }

    throw new TochkaWebhookConflictError();
  }

  if (current.response.status !== 404) {
    throwApiError(current.response, current.payload);
  }

  const desired: TochkaWebhook = {
    webhooksList: [INCOMING_PAYMENT],
    url: webhookUrl,
  };
  const created = await requestTochka(fetchImpl, endpoint, apiToken, timeoutMs, 'PUT', desired);
  if (!created.response.ok) {
    throwApiError(created.response, created.payload);
  }

  const webhook = parseWebhookResponse(created.payload);
  if (!isExpectedWebhook(webhook, webhookUrl)) {
    throw new Error('Tochka API created a webhook, but the returned configuration does not match the request. Run the command again to verify it.');
  }

  return { status: 'created', url: webhookUrl };
}

export async function runSetupBankCli(environment = process.env): Promise<void> {
  const allowedRecipients = parseTochkaAllowedRecipientsJson(
    environment.TOCHKA_ALLOWED_RECIPIENTS_JSON ?? '{}',
  );
  if (Object.keys(allowedRecipients).length === 0) {
    throw new Error(
      'TOCHKA_ALLOWED_RECIPIENTS_JSON must contain at least one customerCode and recipient account before webhook registration.',
    );
  }

  const result = await setupBankWebhook({
    apiToken: environment.TOCHKA_API_TOKEN ?? '',
    clientId: environment.TOCHKA_CLIENT_ID ?? '',
    webOrigin: environment.WEB_ORIGIN ?? '',
  });

  const action = result.status === 'created' ? 'created' : 'already matches';
  process.stdout.write(`Tochka incomingPayment webhook ${action}: ${result.url}\n`);
}

function isMainModule(): boolean {
  const entrypoint = process.argv[1];
  return entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href;
}

if (isMainModule()) {
  runSetupBankCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown setup error.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
