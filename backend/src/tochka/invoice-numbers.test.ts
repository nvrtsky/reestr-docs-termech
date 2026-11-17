import assert from 'node:assert/strict';
import test from 'node:test';
import { extractInvoiceNumbers, extractInvoiceNumbersForBitrix } from './invoice-numbers.js';

test('extracts supported invoice markers and decorations', () => {
  const cases: Array<[string, string[]]> = [
    ['Оплата по счёту №123 от 26.08.2026', ['123']],
    ['Оплата счета на оплату N A-001/26', ['A-001/26']],
    ['Оплата ПО СЧЁТУ: #АБВ_0007', ['АБВ_0007']],
    ['Сч. №77.', ['77']],
    ['По счетам №A-1, №B-2; #В-003', ['A-1', 'B-2', 'В-003']],
  ];

  for (const [purpose, expected] of cases) {
    assert.deepEqual(extractInvoiceNumbers(purpose), expected, purpose);
  }
});

test('deduplicates case-insensitively and preserves first appearance', () => {
  assert.deepEqual(
    extractInvoiceNumbers('Счет №A-01, №B-02. Повторно по счёту №a-01'),
    ['A-01', 'B-02'],
  );
  assert.equal(
    extractInvoiceNumbersForBitrix('Счет №A-01, №B-02'),
    'A-01, B-02',
  );
});

test('does not infer invoice numbers without a confident marker', () => {
  const cases = [
    'Оплата по договору №123 от 26.08.2026',
    'Оплата заказа 12345',
    'Без счета №777, оплата авансом',
    'Счет ABC без цифровой части',
    'Счет 账123 с символами вне кириллицы и латиницы',
    `Счет №${'1'.repeat(65)}`,
  ];

  for (const purpose of cases) {
    assert.deepEqual(extractInvoiceNumbers(purpose), [], purpose);
    assert.equal(extractInvoiceNumbersForBitrix(purpose), undefined, purpose);
  }
});

test('does not let a negated marker suppress a later positive marker', () => {
  assert.deepEqual(
    extractInvoiceNumbers('Без счета №777, затем оплата по счету №008'),
    ['008'],
  );
});
