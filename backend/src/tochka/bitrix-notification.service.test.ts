import assert from 'node:assert/strict';
import test from 'node:test';

import type { BitrixWebhookApi } from './bitrix-webhook-client.js';
import {
  TochkaBitrixNotificationResponseError,
  TochkaBitrixNotificationService,
} from './bitrix-notification.service.js';

class FakeBitrix implements BitrixWebhookApi {
  readonly portalHost = 'thermech.bitrix24.ru';
  readonly userId = 17;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(private readonly result: unknown = 42) {}

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    return this.result as T;
  }
}

test('Bitrix notification uses the runtime webhook user without app-only TAG fields', async () => {
  const bitrix = new FakeBitrix();
  const result = await new TochkaBitrixNotificationService(bitrix).notify(
    'Интеграция Точки требует внимания.',
  );

  assert.equal(result, 42);
  assert.deepEqual(bitrix.calls, [{
    method: 'im.notify.system.add',
    params: {
      USER_ID: 17,
      MESSAGE: 'Интеграция Точки требует внимания.',
      MESSAGE_OUT: 'Интеграция Точки требует внимания.',
    },
  }]);
  assert.equal('TAG' in bitrix.calls[0].params, false);
  assert.equal('CLIENT_ID' in bitrix.calls[0].params, false);
});

test('Bitrix notification rejects an empty message and an invalid result', async () => {
  await assert.rejects(
    new TochkaBitrixNotificationService(new FakeBitrix()).notify('  '),
    TochkaBitrixNotificationResponseError,
  );
  await assert.rejects(
    new TochkaBitrixNotificationService(new FakeBitrix(false)).notify('Ошибка'),
    TochkaBitrixNotificationResponseError,
  );
});
