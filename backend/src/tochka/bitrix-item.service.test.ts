import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildTochkaBitrixItemFields,
  TochkaBitrixItemAmbiguityError,
  TochkaBitrixItemService,
} from './bitrix-item.service.js';
import { BitrixWebhookError, type BitrixWebhookApi } from './bitrix-webhook-client.js';
import type { NormalizedTochkaIncomingPayment } from './payload.js';

const payment: NormalizedTochkaIncomingPayment = {
  webhookType: 'incomingPayment',
  customerCode: '0300123123',
  paymentId: 'pay-001',
  date: '2026-08-26',
  documentNumber: '00007',
  purpose: 'Оплата по счетам №A-1, №B-2',
  sidePayer: {
    name: 'ООО Плательщик',
    account: '00000000000000000001',
    amount: '1500.50',
    currency: 'RUB',
    inn: '0012345678',
    kpp: '001234567',
    bankCode: '000000001',
    bankName: 'Банк плательщика',
    bankCorrespondentAccount: '00000000000000000002',
  },
  sideRecipient: {
    name: 'ООО Получатель',
    account: '00000000000000000003',
    amount: '1500.50',
    currency: 'RUB',
    inn: '0098765432',
    kpp: '009876543',
    bankCode: '000000004',
    bankName: 'Банк получателя',
    bankCorrespondentAccount: '00000000000000000005',
  },
};

class FakeBitrix implements BitrixWebhookApi {
  readonly portalHost = 'thermech.bitrix24.ru';
  readonly userId = 17;
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(
    private readonly handler: (
      method: string,
      params: Record<string, unknown>,
      callIndex: number,
    ) => unknown | Promise<unknown>,
  ) {}

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    return (await this.handler(method, params, this.calls.length - 1)) as T;
  }
}

test('buildTochkaBitrixItemFields maps all contract fields without routing overrides', () => {
  const fields = buildTochkaBitrixItemFields(payment, () => ['A-1', 'B-2', 'A-1']);

  assert.equal(
    fields.title,
    'Входящий платёж — ООО Плательщик — 1500.50 RUB — 2026-08-26',
  );
  assert.equal(fields.xmlId, 'TOCHKA:0300123123:pay-001');
  assert.equal(fields.opportunity, '1500.50');
  assert.equal(fields.currencyId, 'RUB');
  assert.equal(fields.isManualOpportunity, 'Y');
  assert.equal(fields.UF_CRM_12_1787659826641, 'A-1, B-2');
  assert.equal(fields.UF_CRM_12_1787659839779, '0012345678');
  assert.equal(fields.UF_CRM_12_1787659886650, '001234567');
  assert.equal(fields.UF_CRM_12_1787659860554, payment.purpose);
  assert.equal(fields.UF_CRM_12_1787659870009, payment.purpose);
  assert.equal(fields.UF_CRM_12_TCH_RECIPIENT_ACCOUNT, '00000000000000000003');
  assert.equal(fields.UF_CRM_12_TCH_PAYER_AMOUNT, '1500.50');
  assert.equal('assignedById' in fields, false);
  assert.equal('categoryId' in fields, false);
  assert.equal('stageId' in fields, false);
});

test('mapping preserves a non-RUB currency and omits an absent payer KPP', () => {
  const fields = buildTochkaBitrixItemFields({
    ...payment,
    sidePayer: { ...payment.sidePayer, currency: 'EUR', kpp: undefined },
    sideRecipient: { ...payment.sideRecipient, currency: 'EUR' },
  }, () => []);

  assert.equal(fields.opportunity, '1500.50');
  assert.equal(fields.currencyId, 'EUR');
  assert.equal(fields.UF_CRM_12_TCH_PAYER_CURRENCY, 'EUR');
  assert.equal('UF_CRM_12_1787659886650' in fields, false);
  assert.equal('UF_CRM_12_1787659826641' in fields, false);
});

test('TochkaBitrixItemService creates an item after an empty xmlId lookup', async () => {
  const bitrix = new FakeBitrix((method) => {
    if (method === 'crm.item.list') return { items: [] };
    if (method === 'crm.item.add') return { item: { id: '42' } };
    throw new Error(`Unexpected method: ${method}`);
  });
  const service = new TochkaBitrixItemService(bitrix, () => ['A-1']);

  assert.deepEqual(await service.createOrRecover(payment), {
    itemId: 42,
    outcome: 'created',
    xmlId: 'TOCHKA:0300123123:pay-001',
  });
  assert.deepEqual(bitrix.calls.map(({ method }) => method), ['crm.item.list', 'crm.item.add']);
  assert.deepEqual(bitrix.calls[0].params, {
    entityTypeId: 1042,
    select: ['id', 'xmlId'],
    filter: { xmlId: 'TOCHKA:0300123123:pay-001' },
    order: { id: 'ASC' },
    start: 0,
    useOriginalUfNames: 'Y',
  });
  const addParams = bitrix.calls[1].params;
  assert.equal(addParams.entityTypeId, 1042);
  assert.equal(addParams.useOriginalUfNames, 'Y');
});

test('TochkaBitrixItemService recovers an item after an ambiguous add failure', async () => {
  let listCalls = 0;
  const bitrix = new FakeBitrix((method) => {
    if (method === 'crm.item.list') {
      listCalls += 1;
      return listCalls === 1 ? { items: [] } : { items: [{ id: 77 }] };
    }
    if (method === 'crm.item.add') {
      throw new BitrixWebhookError('bitrix_unavailable', 'Unavailable.', true);
    }
    throw new Error(`Unexpected method: ${method}`);
  });

  const result = await new TochkaBitrixItemService(bitrix, () => []).createOrRecover(payment);
  assert.deepEqual(result, {
    itemId: 77,
    outcome: 'recovered',
    xmlId: 'TOCHKA:0300123123:pay-001',
  });
});

test('TochkaBitrixItemService refuses multiple items with the same xmlId', async () => {
  const bitrix = new FakeBitrix(() => ({ items: [{ id: 11 }, { id: '12' }] }));
  const service = new TochkaBitrixItemService(bitrix, () => []);

  await assert.rejects(service.createOrRecover(payment), (error: unknown) => {
    assert.ok(error instanceof TochkaBitrixItemAmbiguityError);
    assert.deepEqual(error.itemIds, [11, 12]);
    assert.equal(error.needsReview, true);
    return true;
  });
});
