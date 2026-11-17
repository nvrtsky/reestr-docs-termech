import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { createTochkaEventsRouter } from './events.router.js';
import { TochkaJwtVerificationError } from './jwt-verifier.js';

const payload = {
  SidePayer: {
    bankCode: '044525000',
    bankName: 'Банк плательщика',
    bankCorrespondentAccount: '30101810000000000000',
    account: '40702810000000000001',
    name: 'ООО Плательщик',
    amount: '1250.50',
    currency: 'RUB',
    inn: '7700000000',
  },
  SideRecipient: {
    bankCode: '044525104',
    bankName: 'Точка',
    bankCorrespondentAccount: '30101810745374525104',
    account: '40702810000000000002',
    name: 'ООО Получатель',
    amount: '1250.50',
    currency: 'RUB',
    inn: '7800000000',
    kpp: '780001001',
  },
  purpose: 'Оплата по счету № A-15',
  documentNumber: '42',
  paymentId: 'payment-1',
  date: '2026-08-26',
  webhookType: 'incomingPayment',
  customerCode: '300123123',
  futureClaim: { nested: true },
};

test('accepts an allowed signed incoming payment', async () => {
  const ingested: unknown[] = [];
  const response = await requestRouter({
    repository: {
      async ingest(value) {
        ingested.push(value);
        return { status: 'accepted', id: 'row-1' };
      },
    },
    verifier: { async verify() { return { payload, protectedHeader: { alg: 'RS256' } }; } },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'accepted' });
  assert.equal(ingested.length, 1);
  assert.deepEqual(
    (ingested[0] as { sourcePayload: Record<string, unknown> }).sourcePayload.futureClaim,
    { nested: true },
  );
});

test('ignores signed events outside the customer/account allowlist', async () => {
  let writes = 0;
  const response = await requestRouter({
    allowedRecipients: { other: ['40702810000000000002'] },
    repository: {
      async ingest() {
        writes += 1;
        return { status: 'accepted', id: 'row-1' };
      },
    },
    verifier: { async verify() { return { payload, protectedHeader: { alg: 'RS256' } }; } },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ignored' });
  assert.equal(writes, 0);
});

test('maps signature and key errors to different HTTP statuses', async () => {
  const invalid = await requestRouter({
    verifier: {
      async verify() {
        throw new TochkaJwtVerificationError('invalid_signature', 'bad signature');
      },
    },
  });
  const unavailable = await requestRouter({
    verifier: {
      async verify() {
        throw new TochkaJwtVerificationError('key_unavailable', 'no key');
      },
    },
  });

  assert.equal(invalid.status, 401);
  assert.equal(unavailable.status, 503);
});

test('rejects a non-text request before JWT verification', async () => {
  let verificationCalls = 0;
  const response = await requestRouter({
    contentType: 'application/json',
    verifier: {
      async verify() {
        verificationCalls += 1;
        return { payload, protectedHeader: { alg: 'RS256' } };
      },
    },
  });

  assert.equal(response.status, 415);
  assert.equal(verificationCalls, 0);
});

test('returns duplicate and conflict without rewriting the HTTP contract', async () => {
  for (const status of ['duplicate', 'conflict'] as const) {
    const response = await requestRouter({
      repository: {
        async ingest() {
          return { status, id: 'row-1' };
        },
      },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status });
  }
});

test('ignores a validly signed webhook of another type without writing', async () => {
  let writes = 0;
  const response = await requestRouter({
    repository: {
      async ingest() {
        writes += 1;
        return { status: 'accepted', id: 'row-1' };
      },
    },
    verifier: {
      async verify() {
        return {
          payload: { webhookType: 'outgoingPayment', futureClaim: 'preserved' },
          protectedHeader: { alg: 'RS256' },
        };
      },
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ignored' });
  assert.equal(writes, 0);
});

test('returns 400 for a malformed token or invalid signed payment', async () => {
  const malformedToken = await requestRouter({
    verifier: {
      async verify() {
        throw new TochkaJwtVerificationError('malformed_token', 'invalid token');
      },
    },
  });
  const invalidPayment = await requestRouter({
    verifier: {
      async verify() {
        return {
          payload: { webhookType: 'incomingPayment' },
          protectedHeader: { alg: 'RS256' },
        };
      },
    },
  });

  assert.equal(malformedToken.status, 400);
  assert.equal(invalidPayment.status, 400);
});

test('returns 503 when the verified inbox write fails', async () => {
  const response = await requestRouter({
    repository: {
      async ingest() {
        throw new Error('database failure that must not reach the response');
      },
    },
  });

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: {
      code: 'inbox_unavailable',
      message: 'The payment inbox is unavailable.',
    },
  });
});

test('rejects a body larger than 16 KiB', async () => {
  const response = await requestRouter({ body: 'x'.repeat(16 * 1024 + 1) });

  assert.equal(response.status, 413);
});

interface RouterTestOptions {
  allowedRecipients?: Record<string, string[]>;
  body?: string;
  contentType?: string;
  repository?: {
    ingest: (value: never) => Promise<
      { status: 'accepted' | 'duplicate' | 'conflict'; id: string }
    >;
  };
  verifier?: {
    verify: (jwt: string) => Promise<{
      payload: Record<string, unknown>;
      protectedHeader: { alg: string };
    }>;
  };
}

async function requestRouter(options: RouterTestOptions = {}) {
  const app = express();
  app.use('/api/v1/tochka/events', createTochkaEventsRouter({
    allowedRecipients: options.allowedRecipients ?? {
      '300123123': ['40702810000000000002'],
    },
    repository: options.repository ?? {
      async ingest() {
        return { status: 'accepted', id: 'row-1' };
      },
    },
    verifier: options.verifier ?? {
      async verify() {
        return { payload, protectedHeader: { alg: 'RS256' } };
      },
    },
  }));
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    const status = error && typeof error === 'object' && 'status' in error
      ? Number((error as { status?: unknown }).status)
      : 500;
    response.status(Number.isInteger(status) ? status : 500).end();
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));

  try {
    const { port } = server.address() as AddressInfo;
    return await fetch(`http://127.0.0.1:${port}/api/v1/tochka/events`, {
      method: 'POST',
      headers: { 'content-type': options.contentType ?? 'text/plain' },
      body: options.body ?? 'signed.jwt.value',
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}
