import assert from 'node:assert/strict';
import test from 'node:test';

import {
  mapStatementTransactionToIncomingPayment,
  selectLatestIncomingRubTransactions,
} from './statement-backfill.js';

function transaction(overrides: Record<string, unknown> = {}) {
  return {
    transactionId: 'transaction-1',
    paymentId: 'payment-1',
    creditDebitIndicator: 'Credit',
    status: 'Booked',
    documentNumber: '17',
    documentProcessDate: '2026-08-26',
    description: 'Оплата по счету №A-17',
    Amount: { amount: 1250.5, currency: 'RUB' },
    DebtorParty: { inn: '7701000000', kpp: '770101001', name: 'ООО Плательщик' },
    DebtorAccount: { identification: '40702810000000000001' },
    DebtorAgent: {
      identification: '044525999',
      accountIdentification: '30101810000000000999',
      name: 'Банк плательщика',
    },
    ...overrides,
  };
}

test('statement backfill selects only the latest booked incoming RUB payments', () => {
  const first = transaction({ paymentId: 'payment-1' });
  const ignoredDebit = transaction({
    paymentId: 'payment-debit',
    creditDebitIndicator: 'Debit',
  });
  const second = transaction({ paymentId: 'payment-2' });
  const ignoredCurrency = transaction({
    paymentId: 'payment-cny',
    Amount: { amount: 10, currency: 'CNY' },
  });

  assert.deepEqual(
    selectLatestIncomingRubTransactions({
      status: 'Ready',
      Transaction: [first, ignoredDebit, second, ignoredCurrency],
    }, 2),
    [first, second],
  );
});

test('statement backfill maps complete bank data into the incoming payment contract', () => {
  const payment = mapStatementTransactionToIncomingPayment(transaction(), {
    account: '40702810420000098675',
    accountId: '40702810420000098675/044525104',
    customerCode: '304262557',
    fullName: 'ООО Получатель',
    inn: '7702000000',
    kpp: '770201001',
  });

  assert.equal(payment.paymentId, 'payment-1');
  assert.equal(payment.sidePayer.account, '40702810000000000001');
  assert.equal(payment.sidePayer.inn, '7701000000');
  assert.equal(payment.sideRecipient.account, '40702810420000098675');
  assert.equal(payment.sideRecipient.bankCode, '044525104');
  assert.equal(payment.sideRecipient.amount, '1250.5');
  assert.equal(payment.sideRecipient.currency, 'RUB');
});

test('statement backfill refuses incomplete latest payments instead of substituting older rows', () => {
  assert.throws(
    () => mapStatementTransactionToIncomingPayment(
      transaction({ DebtorAgent: { identification: '044525999' } }),
      {
        account: '40702810420000098675',
        accountId: '40702810420000098675/044525104',
        customerCode: '304262557',
        fullName: 'ООО Получатель',
      },
    ),
    /DebtorAgent\.accountIdentification/,
  );
});
