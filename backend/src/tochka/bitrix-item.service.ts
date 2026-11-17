import {
  BitrixWebhookError,
  type BitrixWebhookApi,
} from './bitrix-webhook-client.js';
import {
  TOCHKA_ENTITY_TYPE_ID,
  TOCHKA_EXISTING_FIELDS,
} from './bitrix-fields.js';
import type { NormalizedTochkaIncomingPayment } from './payload.js';

export type InvoiceNumberExtractor = (purpose: string) => readonly string[];

export type TochkaBitrixItemFields = Record<string, string | number> & {
  title: string;
  xmlId: string;
  opportunity: string;
  currencyId: string;
  isManualOpportunity: 'Y';
};

export interface TochkaBitrixItemResult {
  itemId: number;
  outcome: 'created' | 'recovered';
  xmlId: string;
}

export class TochkaBitrixMappingError extends Error {
  readonly name = 'TochkaBitrixMappingError';
  readonly code = 'tochka_bitrix_mapping_invalid';
  readonly retryable = false;
}

export class TochkaBitrixItemResponseError extends Error {
  readonly name = 'TochkaBitrixItemResponseError';
  readonly code = 'tochka_bitrix_response_invalid';
  readonly retryable = true;
}

export class TochkaBitrixItemAmbiguityError extends Error {
  readonly name = 'TochkaBitrixItemAmbiguityError';
  readonly code = 'tochka_bitrix_item_ambiguous';
  readonly retryable = false;
  readonly needsReview = true;

  constructor(readonly itemIds: readonly number[]) {
    super('More than one Bitrix24 item has the same external ID.');
  }
}

function requiredText(value: string, field: string) {
  const normalized = value.trim();
  if (!normalized) {
    throw new TochkaBitrixMappingError(`Required payment field is empty: ${field}.`);
  }
  return normalized;
}

function optionalText(value: string | null | undefined) {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

function normalizeIdentifier(value: string, field: string) {
  const normalized = requiredText(value, field);
  if (/[:\r\n]/.test(normalized)) {
    throw new TochkaBitrixMappingError(`Payment identifier is invalid: ${field}.`);
  }
  return normalized;
}

function normalizeAmount(value: string | number, field: string) {
  const normalized = typeof value === 'number' ? String(value) : value.trim().replace(',', '.');
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) {
    throw new TochkaBitrixMappingError(`Payment amount is invalid: ${field}.`);
  }
  const numeric = Number(normalized);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new TochkaBitrixMappingError(`Payment amount is invalid: ${field}.`);
  }
  return normalized;
}

function normalizeCurrency(value: string, field: string) {
  const normalized = requiredText(value, field).toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new TochkaBitrixMappingError(`Payment currency is invalid: ${field}.`);
  }
  return normalized;
}

function normalizeDate(value: string) {
  const normalized = requiredText(value, 'date');
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(normalized);
  if (!match) {
    throw new TochkaBitrixMappingError('Payment date is invalid: date.');
  }
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new TochkaBitrixMappingError('Payment date is invalid: date.');
  }
  return date;
}

function compactTitlePart(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

function putOptional(
  fields: Record<string, string | number>,
  name: string,
  value: string | null | undefined,
) {
  const normalized = optionalText(value);
  if (normalized !== undefined) fields[name] = normalized;
}

export function tochkaPaymentXmlId(payment: Pick<NormalizedTochkaIncomingPayment, 'customerCode' | 'paymentId'>) {
  return `TOCHKA:${normalizeIdentifier(payment.customerCode, 'customerCode')}:${normalizeIdentifier(
    payment.paymentId,
    'paymentId',
  )}`;
}

export function buildTochkaBitrixItemFields(
  payment: NormalizedTochkaIncomingPayment,
  extractInvoiceNumbers: InvoiceNumberExtractor,
): TochkaBitrixItemFields {
  const purpose = requiredText(payment.purpose, 'purpose');
  const payerName = requiredText(payment.sidePayer.name, 'sidePayer.name');
  const date = normalizeDate(payment.date);
  const recipientAmount = normalizeAmount(payment.sideRecipient.amount, 'sideRecipient.amount');
  const recipientCurrency = normalizeCurrency(payment.sideRecipient.currency, 'sideRecipient.currency');
  const payerAmount = normalizeAmount(payment.sidePayer.amount, 'sidePayer.amount');
  const payerCurrency = normalizeCurrency(payment.sidePayer.currency, 'sidePayer.currency');
  const invoiceNumbers = [...new Set(extractInvoiceNumbers(purpose).map((value) => value.trim()).filter(Boolean))];

  const title = compactTitlePart(
    `Входящий платёж — ${payerName} — ${recipientAmount} ${recipientCurrency} — ${date}`,
  ).slice(0, 255);
  const fields: TochkaBitrixItemFields = {
    title,
    xmlId: tochkaPaymentXmlId(payment),
    opportunity: recipientAmount,
    currencyId: recipientCurrency,
    isManualOpportunity: 'Y',
    [TOCHKA_EXISTING_FIELDS.purpose]: purpose,
    [TOCHKA_EXISTING_FIELDS.paymentBasis]: purpose,
    UF_CRM_12_TCH_PAYMENT_ID: requiredText(payment.paymentId, 'paymentId'),
    UF_CRM_12_TCH_PAYMENT_DATE: date,
    UF_CRM_12_TCH_EVENT_TYPE: payment.webhookType,
    UF_CRM_12_TCH_CUSTOMER_CODE: requiredText(payment.customerCode, 'customerCode'),
    UF_CRM_12_TCH_PAYER_NAME: payerName,
    UF_CRM_12_TCH_PAYER_ACCOUNT: requiredText(payment.sidePayer.account, 'sidePayer.account'),
    UF_CRM_12_TCH_PAYER_AMOUNT: payerAmount,
    UF_CRM_12_TCH_PAYER_CURRENCY: payerCurrency,
    UF_CRM_12_TCH_RECIPIENT_NAME: requiredText(payment.sideRecipient.name, 'sideRecipient.name'),
    UF_CRM_12_TCH_RECIPIENT_ACCOUNT: requiredText(
      payment.sideRecipient.account,
      'sideRecipient.account',
    ),
  };

  if (invoiceNumbers.length > 0) {
    fields[TOCHKA_EXISTING_FIELDS.invoiceNumbers] = invoiceNumbers.join(', ');
  }
  putOptional(fields, TOCHKA_EXISTING_FIELDS.payerInn, payment.sidePayer.inn);
  putOptional(fields, TOCHKA_EXISTING_FIELDS.payerKpp, payment.sidePayer.kpp);
  putOptional(fields, 'UF_CRM_12_TCH_DOCUMENT_NUMBER', payment.documentNumber);
  putOptional(fields, 'UF_CRM_12_TCH_PAYER_BANK_NAME', payment.sidePayer.bankName);
  putOptional(fields, 'UF_CRM_12_TCH_PAYER_BANK_BIC', payment.sidePayer.bankCode);
  putOptional(
    fields,
    'UF_CRM_12_TCH_PAYER_BANK_CORR_ACCOUNT',
    payment.sidePayer.bankCorrespondentAccount,
  );
  putOptional(fields, 'UF_CRM_12_TCH_RECIPIENT_INN', payment.sideRecipient.inn);
  putOptional(fields, 'UF_CRM_12_TCH_RECIPIENT_KPP', payment.sideRecipient.kpp);
  putOptional(fields, 'UF_CRM_12_TCH_RECIPIENT_BANK_NAME', payment.sideRecipient.bankName);
  putOptional(fields, 'UF_CRM_12_TCH_RECIPIENT_BANK_BIC', payment.sideRecipient.bankCode);
  putOptional(
    fields,
    'UF_CRM_12_TCH_RECIPIENT_BANK_CORR_ACCOUNT',
    payment.sideRecipient.bankCorrespondentAccount,
  );
  return fields;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePositiveId(value: unknown) {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function itemIdOf(value: unknown) {
  if (!isRecord(value)) return undefined;
  return parsePositiveId(value.id ?? value.ID);
}

function itemListOf(result: unknown): readonly unknown[] {
  if (Array.isArray(result)) return result;
  if (isRecord(result) && Array.isArray(result.items)) return result.items;
  throw new TochkaBitrixItemResponseError('crm.item.list returned an unsupported result shape.');
}

function addedItemIdOf(result: unknown) {
  const directId = parsePositiveId(result);
  if (directId !== undefined) return directId;
  if (!isRecord(result)) return undefined;
  return itemIdOf(result.item) ?? itemIdOf(result);
}

export class TochkaBitrixItemService {
  constructor(
    private readonly bitrix: BitrixWebhookApi,
    private readonly extractInvoiceNumbers: InvoiceNumberExtractor,
  ) {}

  async findItemIds(xmlId: string): Promise<number[]> {
    const result = await this.bitrix.call<unknown>('crm.item.list', {
      entityTypeId: TOCHKA_ENTITY_TYPE_ID,
      select: ['id', 'xmlId'],
      filter: { xmlId },
      order: { id: 'ASC' },
      start: 0,
      useOriginalUfNames: 'Y',
    });
    const ids = itemListOf(result).map(itemIdOf);
    if (ids.some((id) => id === undefined)) {
      throw new TochkaBitrixItemResponseError('crm.item.list returned an item without an ID.');
    }
    return [...new Set(ids as number[])];
  }

  async recoverByXmlId(xmlId: string): Promise<number | undefined> {
    const itemIds = await this.findItemIds(xmlId);
    if (itemIds.length > 1) throw new TochkaBitrixItemAmbiguityError(itemIds);
    return itemIds[0];
  }

  async createOrRecover(payment: NormalizedTochkaIncomingPayment): Promise<TochkaBitrixItemResult> {
    const xmlId = tochkaPaymentXmlId(payment);
    const existingItemId = await this.recoverByXmlId(xmlId);
    if (existingItemId !== undefined) {
      return { itemId: existingItemId, outcome: 'recovered', xmlId };
    }

    const fields = buildTochkaBitrixItemFields(payment, this.extractInvoiceNumbers);
    let addResult: unknown;
    try {
      addResult = await this.bitrix.call<unknown>('crm.item.add', {
        entityTypeId: TOCHKA_ENTITY_TYPE_ID,
        fields,
        useOriginalUfNames: 'Y',
      });
    } catch (error) {
      if (!(error instanceof BitrixWebhookError) || !error.retryable) throw error;
      let recoveredItemId: number | undefined;
      try {
        recoveredItemId = await this.recoverByXmlId(xmlId);
      } catch (recoveryError) {
        if (recoveryError instanceof TochkaBitrixItemAmbiguityError) throw recoveryError;
        throw error;
      }
      if (recoveredItemId !== undefined) {
        return { itemId: recoveredItemId, outcome: 'recovered', xmlId };
      }
      throw error;
    }

    const itemId = addedItemIdOf(addResult);
    if (itemId !== undefined) return { itemId, outcome: 'created', xmlId };

    let recoveredItemId: number | undefined;
    try {
      recoveredItemId = await this.recoverByXmlId(xmlId);
    } catch (recoveryError) {
      if (recoveryError instanceof TochkaBitrixItemAmbiguityError) throw recoveryError;
      throw new TochkaBitrixItemResponseError('crm.item.add returned an item without an ID.');
    }
    if (recoveredItemId !== undefined) {
      return { itemId: recoveredItemId, outcome: 'recovered', xmlId };
    }
    throw new TochkaBitrixItemResponseError('crm.item.add returned an item without an ID.');
  }
}
