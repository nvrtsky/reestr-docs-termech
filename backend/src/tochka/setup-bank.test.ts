import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildTochkaWebhookUrl,
  runSetupBankCli,
  setupBankWebhook,
  TochkaWebhookConflictError,
} from './setup-bank.js';

test('setup bank CLI refuses registration before an allowlisted recipient exists', async () => {
  await assert.rejects(
    runSetupBankCli({
      TOCHKA_API_TOKEN: 'one-use-token',
      TOCHKA_CLIENT_ID: 'client-id',
      WEB_ORIGIN: 'https://termech.example.ru',
      TOCHKA_ALLOWED_RECIPIENTS_JSON: '{}',
    }),
    /must contain at least one customerCode/,
  );
});

interface RecordedRequest {
  url: string;
  init: RequestInit;
}

function jsonResponse(status: number, body?: unknown): Response {
  return new Response(body === undefined ? undefined : JSON.stringify(body), {
    status,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
  });
}

function fakeFetch(
  handler: (request: RecordedRequest) => Response | Promise<Response>,
): typeof fetch {
  return (async (input: URL | RequestInfo, init: RequestInit = {}) => handler({
    url: String(input),
    init,
  })) as typeof fetch;
}

test('buildTochkaWebhookUrl creates the fixed public endpoint', () => {
  assert.equal(
    buildTochkaWebhookUrl('https://termech.example.ru'),
    'https://termech.example.ru/api/v1/tochka/events',
  );
});

test('buildTochkaWebhookUrl rejects an origin that Tochka cannot call', () => {
  for (const value of [
    'http://termech.example.ru',
    'https://termech.example.ru:8443',
    'https://termech.example.ru/registry/',
    'https://user:pass@termech.example.ru',
    'https://termech.example.ru?test=1',
  ]) {
    assert.throws(() => buildTochkaWebhookUrl(value));
  }
});

test('setupBankWebhook creates the sole incomingPayment webhook after a 404', async () => {
  const requests: RecordedRequest[] = [];
  const fetchImpl = fakeFetch((request) => {
    requests.push(request);
    if (requests.length === 1) {
      return jsonResponse(404, { code: '404' });
    }

    return jsonResponse(200, {
      Data: {
        webhooksList: ['incomingPayment'],
        url: 'https://termech.example.ru/api/v1/tochka/events',
      },
    });
  });

  const result = await setupBankWebhook({
    apiToken: 'one-use-token',
    clientId: 'client/id',
    webOrigin: 'https://termech.example.ru',
  }, {
    fetchImpl,
  });

  assert.deepEqual(result, {
    status: 'created',
    url: 'https://termech.example.ru/api/v1/tochka/events',
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.url, 'https://enter.tochka.com/uapi/webhook/v1.0/client%2Fid');
  assert.equal(requests[0]?.init.method, 'GET');
  assert.equal(new Headers(requests[0]?.init.headers).get('authorization'), 'Bearer one-use-token');
  assert.equal(requests[1]?.init.method, 'PUT');
  assert.deepEqual(JSON.parse(String(requests[1]?.init.body)), {
    webhooksList: ['incomingPayment'],
    url: 'https://termech.example.ru/api/v1/tochka/events',
  });
});

test('setupBankWebhook does not write when the current webhook matches', async () => {
  let calls = 0;
  const result = await setupBankWebhook({
    apiToken: 'one-use-token',
    clientId: 'client-id',
    webOrigin: 'https://termech.example.ru',
  }, {
    fetchImpl: fakeFetch(() => {
      calls += 1;
      return jsonResponse(200, {
        Data: {
          webhooksList: ['incomingPayment'],
          url: 'https://termech.example.ru/api/v1/tochka/events',
        },
      });
    }),
  });

  assert.equal(calls, 1);
  assert.equal(result.status, 'unchanged');
});

test('setupBankWebhook aborts without PUT when another webhook exists', async () => {
  let calls = 0;
  await assert.rejects(
    setupBankWebhook({
      apiToken: 'one-use-token',
      clientId: 'client-id',
      webOrigin: 'https://termech.example.ru',
    }, {
      fetchImpl: fakeFetch(() => {
        calls += 1;
        return jsonResponse(200, {
          Data: {
            webhooksList: ['outgoingPayment'],
            url: 'https://another.example.ru/private-token',
          },
        });
      }),
    }),
    TochkaWebhookConflictError,
  );

  assert.equal(calls, 1);
});

test('setupBankWebhook does not include the API token or response message in an error', async () => {
  const secret = 'do-not-print-this-token';
  await assert.rejects(
    setupBankWebhook({
      apiToken: secret,
      clientId: 'client-id',
      webOrigin: 'https://termech.example.ru',
    }, {
      fetchImpl: fakeFetch(() => jsonResponse(403, {
        code: 'FORBIDDEN',
        message: `Reflected value ${secret}`,
      })),
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Tochka API request failed with HTTP 403, code FORBIDDEN.');
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
});
