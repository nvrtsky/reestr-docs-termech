import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import {
  isAllowedTochkaRecipient,
  normalizeTochkaIncomingPayment,
  parseTochkaAllowedRecipientsJson,
  parseTochkaIncomingPaymentPayload,
  parseTochkaWebhookDiscriminator,
  TochkaAllowedRecipientsParseError,
} from './payload.js';

const validPayload = {
  SidePayer: {
    account: '00112233445566778899',
    amount: '40.0',
    bankCode: '044525999',
    bankCorrespondentAccount: '00998877665544332211',
    bankName: 'Банк плательщика',
    currency: 'RUB',
    inn: '0012345678',
    name: 'ООО Плательщик',
    payerFutureClaim: 'preserved',
  },
  SideRecipient: {
    account: '00000000000000000001',
    amount: '40.0',
    bankCode: '044525104',
    bankCorrespondentAccount: '30101810745374525104',
    bankName: 'Точка',
    currency: 'RUB',
    inn: '0098765432',
    kpp: '001001001',
    name: 'ООО Получатель',
  },
  customerCode: '000300123123',
  date: '2026-08-26',
  documentNumber: '00001',
  futureClaim: { nested: true },
  paymentId: '0000000001',
  purpose: 'Оплата по счету №А-0007',
  webhookType: 'incomingPayment',
};

test('parses and normalizes an incomingPayment without coercing exact strings', () => {
  const parsed = parseTochkaIncomingPaymentPayload(validPayload);
  const normalized = normalizeTochkaIncomingPayment(parsed);

  assert.equal(normalized.customerCode, '000300123123');
  assert.equal(normalized.paymentId, '0000000001');
  assert.equal(normalized.sideRecipient.account, '00000000000000000001');
  assert.equal(normalized.sidePayer.inn, '0012345678');
  assert.equal(normalized.sidePayer.kpp, undefined);
  assert.deepEqual(parsed.futureClaim, { nested: true });
  assert.equal(parsed.SidePayer.payerFutureClaim, 'preserved');
  assert.equal('source' in normalized, false);
});

test('rejects coerced identifiers, invalid dates, and non-incoming events', () => {
  assert.throws(
    () => parseTochkaIncomingPaymentPayload({ ...validPayload, paymentId: 1 }),
    z.ZodError,
  );
  assert.throws(
    () => parseTochkaIncomingPaymentPayload({ ...validPayload, date: '2026-02-30' }),
    z.ZodError,
  );
  assert.throws(
    () => parseTochkaIncomingPaymentPayload({ ...validPayload, webhookType: 'outgoingPayment' }),
    z.ZodError,
  );
});

test('parses the webhook discriminator before event-specific validation', () => {
  assert.equal(
    parseTochkaWebhookDiscriminator({ webhookType: 'outgoingPayment', arbitrary: true }).webhookType,
    'outgoingPayment',
  );
  assert.throws(() => parseTochkaWebhookDiscriminator({ arbitrary: true }), z.ZodError);
});

test('matches allowlisted customer and account pairs exactly', () => {
  const allowlist = parseTochkaAllowedRecipientsJson(JSON.stringify({
    '000300123123': ['00000000000000000001', '00000000000000000002'],
    'other-customer': ['10000000000000000000'],
  }));

  assert.equal(
    isAllowedTochkaRecipient('000300123123', '00000000000000000001', allowlist),
    true,
  );
  assert.equal(
    isAllowedTochkaRecipient('000300123123', '0000000000000000001', allowlist),
    false,
  );
  assert.equal(
    isAllowedTochkaRecipient('other-customer', '00000000000000000001', allowlist),
    false,
  );
});

test('rejects malformed and empty allowlist values', () => {
  assert.throws(
    () => parseTochkaAllowedRecipientsJson('{'),
    TochkaAllowedRecipientsParseError,
  );
  assert.throws(
    () => parseTochkaAllowedRecipientsJson('{"customer":[]}'),
    TochkaAllowedRecipientsParseError,
  );
  assert.throws(
    () => parseTochkaAllowedRecipientsJson('{" customer":["00000000000000000001"]}'),
    TochkaAllowedRecipientsParseError,
  );
  assert.throws(
    () => parseTochkaAllowedRecipientsJson('{"customer":["00000000000000000001 "]}'),
    TochkaAllowedRecipientsParseError,
  );
});
