import {
  normalizeTochkaIncomingPayment,
  parseTochkaIncomingPaymentPayload,
  type NormalizedTochkaIncomingPayment,
} from './payload.js';

const TOCHKA_BANK_NAME = 'ООО "Банк Точка"';
const TOCHKA_CORRESPONDENT_ACCOUNT = '30101810745374525104';

export interface TochkaStatementBackfillRecipient {
  account: string;
  accountId: string;
  customerCode: string;
  fullName: string;
  inn?: string;
  kpp?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredText(value: unknown, field: string) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Statement transaction is missing ${field}.`);
  }
  return value.trim();
}

function optionalText(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function requiredRecord(value: unknown, field: string) {
  if (!isRecord(value)) throw new Error(`Statement transaction is missing ${field}.`);
  return value;
}

function amountText(value: unknown) {
  const text = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string'
      ? value.trim()
      : '';
  if (!/^\d+(?:\.\d+)?$/.test(text) || Number(text) <= 0) {
    throw new Error('Statement transaction has an invalid amount.');
  }
  return text;
}

export function selectLatestIncomingRubTransactions(statement: unknown, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5) {
    throw new Error('Historical import limit must be between 1 and 5.');
  }
  const value = requiredRecord(statement, 'statement');
  if (value.status !== 'Ready') throw new Error('Tochka statement is not ready.');
  if (!Array.isArray(value.Transaction)) throw new Error('Tochka statement has no transactions.');

  const selected = value.Transaction.filter((transaction) => {
    if (!isRecord(transaction)) return false;
    const amount = transaction.Amount;
    return transaction.creditDebitIndicator === 'Credit'
      && transaction.status === 'Booked'
      && isRecord(amount)
      && amount.currency === 'RUB';
  }).slice(0, limit);

  if (selected.length !== limit) {
    throw new Error(`Tochka statement contains only ${selected.length} eligible incoming RUB payments.`);
  }
  return selected as Record<string, unknown>[];
}

export function mapStatementTransactionToIncomingPayment(
  transaction: Record<string, unknown>,
  recipient: TochkaStatementBackfillRecipient,
): NormalizedTochkaIncomingPayment {
  const amount = requiredRecord(transaction.Amount, 'Amount');
  const payer = requiredRecord(transaction.DebtorParty, 'DebtorParty');
  const payerAccount = requiredRecord(transaction.DebtorAccount, 'DebtorAccount');
  const payerBank = requiredRecord(transaction.DebtorAgent, 'DebtorAgent');
  const accountParts = recipient.accountId.split('/');
  if (accountParts.length !== 2 || accountParts[0] !== recipient.account) {
    throw new Error('The statement account does not match the allowlisted recipient account.');
  }

  const parsed = parseTochkaIncomingPaymentPayload({
    SidePayer: {
      account: requiredText(payerAccount.identification, 'DebtorAccount.identification'),
      amount: amountText(amount.amount),
      bankCode: requiredText(payerBank.identification, 'DebtorAgent.identification'),
      bankCorrespondentAccount: requiredText(
        payerBank.accountIdentification,
        'DebtorAgent.accountIdentification',
      ),
      bankName: requiredText(payerBank.name, 'DebtorAgent.name'),
      currency: requiredText(amount.currency, 'Amount.currency'),
      inn: requiredText(payer.inn, 'DebtorParty.inn'),
      ...(optionalText(payer.kpp) === undefined ? {} : { kpp: optionalText(payer.kpp) }),
      name: requiredText(payer.name, 'DebtorParty.name'),
    },
    SideRecipient: {
      account: recipient.account,
      amount: amountText(amount.amount),
      bankCode: requiredText(accountParts[1], 'recipient bank code'),
      bankCorrespondentAccount: TOCHKA_CORRESPONDENT_ACCOUNT,
      bankName: TOCHKA_BANK_NAME,
      currency: requiredText(amount.currency, 'Amount.currency'),
      ...(recipient.inn === undefined ? {} : { inn: recipient.inn }),
      ...(recipient.kpp === undefined ? {} : { kpp: recipient.kpp }),
      name: recipient.fullName,
    },
    purpose: requiredText(transaction.description, 'description'),
    documentNumber: requiredText(transaction.documentNumber, 'documentNumber'),
    paymentId: requiredText(transaction.paymentId, 'paymentId'),
    date: requiredText(transaction.documentProcessDate, 'documentProcessDate'),
    webhookType: 'incomingPayment',
    customerCode: recipient.customerCode,
  });

  return normalizeTochkaIncomingPayment(parsed);
}
