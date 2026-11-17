import assert from 'node:assert/strict';
import test from 'node:test';

import { loadConfig } from '../config.js';

test('Tochka allowlist preserves exact account strings and leading zeroes', () => {
  const config = loadConfig({
    TOCHKA_ALLOWED_RECIPIENTS_JSON:
      '{"000-customer":["00000000000000000001","00000000000000000002"]}',
  });

  assert.deepEqual(config.TOCHKA_ALLOWED_RECIPIENTS_JSON, {
    '000-customer': ['00000000000000000001', '00000000000000000002'],
  });
});

test('Tochka worker requires a dedicated Bitrix service webhook', () => {
  assert.throws(
    () => loadConfig({ TOCHKA_WORKER_ENABLED: 'true' }),
    /BITRIX_SERVICE_WEBHOOK_URL/,
  );
});

test('Tochka worker refuses an empty recipient allowlist', () => {
  assert.throws(
    () => loadConfig({
      TOCHKA_WORKER_ENABLED: 'true',
      BITRIX_SERVICE_WEBHOOK_URL: 'https://thermech.bitrix24.ru/rest/1/secret/',
    }),
    /non-empty recipient allowlist/,
  );
});

test('Tochka allowlist rejects surrounding whitespace instead of changing exact keys', () => {
  for (const allowlist of [
    '{" customer":["00000000000000000001"]}',
    '{"customer":[" 00000000000000000001"]}',
  ]) {
    assert.throws(
      () => loadConfig({ TOCHKA_ALLOWED_RECIPIENTS_JSON: allowlist }),
      /TOCHKA_ALLOWED_RECIPIENTS_JSON/,
    );
  }
});

test('Tochka integration refuses IDs outside the approved smart process and workflow', () => {
  assert.throws(
    () => loadConfig({ TOCHKA_BITRIX_ENTITY_TYPE_ID: '999' }),
    /Only Bitrix entity type 1042 is supported/,
  );
  assert.throws(
    () => loadConfig({ TOCHKA_BITRIX_WORKFLOW_TEMPLATE_ID: '999' }),
    /Only Bitrix workflow template 394 is supported/,
  );
});
