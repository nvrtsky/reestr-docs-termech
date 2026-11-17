import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BitrixWebhookClient,
  BitrixWebhookError,
  type BitrixFetch,
} from './bitrix-webhook-client.js';

const WEBHOOK_URL = 'https://thermech.bitrix24.ru/rest/17/abcdefgh12345678/';

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('BitrixWebhookClient validates the webhook and sends a JSON REST call', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;
  const fetchImpl: BitrixFetch = async (input, init) => {
    requestUrl = String(input);
    requestInit = init;
    return jsonResponse({ result: { item: { id: 42 } } });
  };
  const client = new BitrixWebhookClient({
    webhookUrl: WEBHOOK_URL,
    allowedDomains: ['thermech.bitrix24.ru'],
    timeoutMs: 1_000,
    fetchImpl,
  });

  const result = await client.call<{ item: { id: number } }>('crm.item.add', {
    entityTypeId: 1042,
  });

  assert.equal(client.portalHost, 'thermech.bitrix24.ru');
  assert.equal(client.userId, 17);
  assert.equal(
    requestUrl,
    'https://thermech.bitrix24.ru/rest/17/abcdefgh12345678/crm.item.add.json',
  );
  assert.equal(requestInit?.method, 'POST');
  assert.deepEqual(JSON.parse(String(requestInit?.body)), { entityTypeId: 1042 });
  assert.deepEqual(result, { item: { id: 42 } });
});

test('BitrixWebhookClient rejects unsafe webhook URL variants', () => {
  const invalidUrls = [
    'http://thermech.bitrix24.ru/rest/17/abcdefgh12345678/',
    'https://evil.example/rest/17/abcdefgh12345678/',
    'https://thermech.bitrix24.ru/rest/17/abcdefgh12345678',
    'https://thermech.bitrix24.ru/rest/17/abcdefgh12345678/?debug=1',
    'https://thermech.bitrix24.ru/rest/17/abcdefgh12345678/#fragment',
    'https://thermech.bitrix24.ru/rest/17/abcdefgh12345678/extra/',
    'https://thermech.bitrix24.ru/rest/17/abc%64efgh12345678/',
  ];

  for (const webhookUrl of invalidUrls) {
    assert.throws(
      () =>
        new BitrixWebhookClient({
          webhookUrl,
          allowedDomains: ['thermech.bitrix24.ru'],
          timeoutMs: 1_000,
        }),
      BitrixWebhookError,
      webhookUrl,
    );
  }
});

test('BitrixWebhookClient exposes only redacted transport and API errors', async () => {
  const transportClient = new BitrixWebhookClient({
    webhookUrl: WEBHOOK_URL,
    allowedDomains: ['thermech.bitrix24.ru'],
    timeoutMs: 1_000,
    fetchImpl: async () => {
      throw new Error(`connection failed for ${WEBHOOK_URL}`);
    },
  });
  await assert.rejects(transportClient.call('scope'), (error: unknown) => {
    assert.ok(error instanceof BitrixWebhookError);
    assert.equal(error.code, 'bitrix_unavailable');
    assert.equal(error.retryable, true);
    assert.equal(JSON.stringify(error).includes('abcdefgh12345678'), false);
    assert.equal(error.message.includes('abcdefgh12345678'), false);
    return true;
  });

  const apiClient = new BitrixWebhookClient({
    webhookUrl: WEBHOOK_URL,
    allowedDomains: ['thermech.bitrix24.ru'],
    timeoutMs: 1_000,
    fetchImpl: async () =>
      jsonResponse(
        {
          error: 'ACCESS_DENIED',
          error_description: `do not expose ${WEBHOOK_URL}`,
        },
        403,
      ),
  });
  await assert.rejects(apiClient.call('scope'), (error: unknown) => {
    assert.ok(error instanceof BitrixWebhookError);
    assert.equal(error.bitrixCode, 'ACCESS_DENIED');
    assert.equal(error.retryable, false);
    assert.equal(JSON.stringify(error).includes('abcdefgh12345678'), false);
    assert.equal(error.message.includes('abcdefgh12345678'), false);
    return true;
  });
});

test('BitrixWebhookClient marks overload responses as retryable and accepts false results', async () => {
  const responses = [
    jsonResponse({ error: 'QUERY_LIMIT_EXCEEDED', error_description: 'busy' }, 503),
    jsonResponse({ result: false }),
  ];
  const client = new BitrixWebhookClient({
    webhookUrl: WEBHOOK_URL,
    allowedDomains: ['thermech.bitrix24.ru'],
    timeoutMs: 1_000,
    fetchImpl: async () => responses.shift()!,
  });

  await assert.rejects(client.call('scope'), (error: unknown) => {
    assert.ok(error instanceof BitrixWebhookError);
    assert.equal(error.retryable, true);
    return true;
  });
  assert.equal(await client.call<boolean>('im.notify.system.add'), false);
});

test('BitrixWebhookClient treats an invalid 5xx response as transient', async () => {
  const client = new BitrixWebhookClient({
    webhookUrl: WEBHOOK_URL,
    allowedDomains: ['thermech.bitrix24.ru'],
    timeoutMs: 1_000,
    fetchImpl: async () => new Response('upstream failure', { status: 503 }),
  });

  await assert.rejects(client.call('crm.item.add'), (error: unknown) => {
    assert.ok(error instanceof BitrixWebhookError);
    assert.equal(error.code, 'bitrix_response_invalid');
    assert.equal(error.retryable, true);
    return true;
  });
});
