import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { loadConfig } from '../config.js';
import { createDatabase } from '../db/database.js';
import { canonicalJsonSha256 } from './canonical-json.js';
import { parseTochkaAllowedRecipientsJson } from './payload.js';
import {
  mapStatementTransactionToIncomingPayment,
  selectLatestIncomingRubTransactions,
} from './statement-backfill.js';
import { TochkaPaymentRepository } from './tochka-payment.repository.js';

const TOCHKA_API_BASE_URL = 'https://enter.tochka.com/uapi';
const POLL_INTERVAL_MS = 2_000;
const MAX_POLLS = 30;

function requiredRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Tochka API response is missing ${field}.`);
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, field: string) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Tochka API response is missing ${field}.`);
  }
  return value.trim();
}

function optionalString(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseLimit(argv: readonly string[]) {
  if (!argv.includes('--acknowledge-historical-import')) {
    throw new Error('Historical import requires --acknowledge-historical-import.');
  }
  const limitArgument = argv.find((argument) => argument.startsWith('--limit='));
  const limit = Number(limitArgument?.slice('--limit='.length));
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5) {
    throw new Error('--limit must be an integer between 1 and 5.');
  }
  return limit;
}

function readApiToken(environment: NodeJS.ProcessEnv) {
  const fromEnvironment = environment.TOCHKA_API_TOKEN?.trim();
  if (fromEnvironment) return fromEnvironment;
  const fromStdin = readFileSync(0, 'utf8').trim();
  if (!fromStdin) throw new Error('TOCHKA_API_TOKEN is required through stdin or the environment.');
  return fromStdin;
}

async function requestJson(
  path: string,
  token: string,
  init: RequestInit = {},
) {
  let response: Response;
  try {
    response = await fetch(`${TOCHKA_API_BASE_URL}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error('Could not reach Tochka API.');
  }
  const payload = await response.json().catch(() => undefined) as unknown;
  if (!response.ok) throw new Error(`Tochka API request failed with HTTP ${response.status}.`);
  return payload;
}

function isoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

async function loadReadyStatement(token: string, accountId: string) {
  const end = new Date();
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 90);
  const initialized = requiredRecord(await requestJson('/open-banking/v1.0/statements', token, {
    method: 'POST',
    body: JSON.stringify({
      Data: {
        Statement: {
          accountId,
          startDateTime: isoDate(start),
          endDateTime: isoDate(end),
        },
      },
    }),
  }), 'response');
  const initializedData = requiredRecord(initialized.Data, 'Data');
  const initializedStatement = requiredRecord(initializedData.Statement, 'Data.Statement');
  const statementId = requiredString(initializedStatement.statementId, 'statementId');

  for (let attempt = 0; attempt < MAX_POLLS; attempt += 1) {
    const response = requiredRecord(await requestJson(
      `/open-banking/v1.0/accounts/${encodeURIComponent(accountId)}/statements/${encodeURIComponent(statementId)}`,
      token,
    ), 'response');
    const data = requiredRecord(response.Data, 'Data');
    if (!Array.isArray(data.Statement) || data.Statement.length !== 1) {
      throw new Error('Tochka API returned an invalid statement list.');
    }
    const statement = requiredRecord(data.Statement[0], 'Data.Statement[0]');
    if (statement.status === 'Ready') return { statement, statementId };
    if (statement.status === 'Error') throw new Error('Tochka statement generation failed.');
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error('Tochka statement generation timed out.');
}

export async function runBackfillCli(
  environment = process.env,
  argv = process.argv.slice(2),
) {
  const limit = parseLimit(argv);
  const token = readApiToken(environment);
  const config = loadConfig(environment);
  if (!config.TOCHKA_WORKER_ENABLED) {
    throw new Error('TOCHKA_WORKER_ENABLED must be true for historical import.');
  }
  const allowlist = parseTochkaAllowedRecipientsJson(
    environment.TOCHKA_ALLOWED_RECIPIENTS_JSON ?? '{}',
  );
  const allowedEntries = Object.entries(allowlist);
  if (allowedEntries.length !== 1 || allowedEntries[0][1].length !== 1) {
    throw new Error('Historical import requires exactly one allowlisted customer and account.');
  }
  const [customerCode, [recipientAccount]] = allowedEntries[0];

  const accountsResponse = requiredRecord(
    await requestJson('/open-banking/v1.0/accounts', token),
    'accounts response',
  );
  const accountsData = requiredRecord(accountsResponse.Data, 'Data');
  if (!Array.isArray(accountsData.Account)) throw new Error('Tochka API returned no accounts.');
  const account = accountsData.Account.find((candidate) => {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return false;
    const value = candidate as Record<string, unknown>;
    return value.customerCode === customerCode
      && value.currency === 'RUB'
      && typeof value.accountId === 'string'
      && value.accountId.startsWith(`${recipientAccount}/`);
  });
  const accountRecord = requiredRecord(account, 'allowlisted RUB account');
  const accountId = requiredString(accountRecord.accountId, 'accountId');

  const customerResponse = requiredRecord(
    await requestJson(`/open-banking/v1.0/customers/${encodeURIComponent(customerCode)}`, token),
    'customer response',
  );
  const customer = requiredRecord(customerResponse.Data, 'customer Data');
  if (customer.customerCode !== customerCode) {
    throw new Error('Tochka customer response does not match the allowlist.');
  }

  const { statement, statementId } = await loadReadyStatement(token, accountId);
  const transactions = selectLatestIncomingRubTransactions(statement, limit);
  const recipient = {
    account: recipientAccount,
    accountId,
    customerCode,
    fullName: requiredString(customer.fullName, 'customer fullName'),
    ...(optionalString(customer.taxCode) === undefined
      ? {}
      : { inn: optionalString(customer.taxCode) }),
    ...(optionalString(customer.kpp) === undefined
      ? {}
      : { kpp: optionalString(customer.kpp) }),
  };
  const preparedPayments = transactions.map((transaction) => ({
    normalizedPayload: mapStatementTransactionToIncomingPayment(transaction, recipient),
    transaction,
  }));

  const database = createDatabase(config);
  const repository = new TochkaPaymentRepository(database.db);
  const counts = { accepted: 0, conflict: 0, duplicate: 0 };
  try {
    for (const { normalizedPayload, transaction } of preparedPayments) {
      const result = await repository.ingest({
        rawJwt: null,
        sourcePayload: {
          ingestSource: 'tochka_statement_api_historical_import',
          statementId,
          transaction,
        },
        rawJwtSha256: canonicalJsonSha256(transaction),
        payloadSha256: canonicalJsonSha256(normalizedPayload),
        normalizedPayload,
      });
      counts[result.status] += 1;
    }
  } finally {
    await database.close();
  }

  if (counts.conflict > 0) {
    throw new Error('Historical import encountered a payment payload conflict.');
  }
  process.stdout.write(
    `Historical payments selected=${transactions.length} accepted=${counts.accepted} duplicate=${counts.duplicate}.\n`,
  );
}

function isMainModule() {
  const entrypoint = process.argv[1];
  return entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href;
}

if (isMainModule()) {
  runBackfillCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Historical import failed.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
