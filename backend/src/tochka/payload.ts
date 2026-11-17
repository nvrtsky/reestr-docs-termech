import { z } from 'zod';

const exactString = (maximumLength: number) => z.string().min(1).max(maximumLength);

const decimalStringSchema = exactString(64).regex(
  /^\d+(?:\.\d+)?$/,
  'Expected a non-negative decimal string without an exponent.',
);

const currencySchema = exactString(3).regex(/^[A-Z]{3}$/, 'Expected an ISO 4217 currency code.');

const isoDateSchema = exactString(10)
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected a date in YYYY-MM-DD format.')
  .refine((value) => {
    const [year, month, day] = value.split('-').map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));

    return parsed.getUTCFullYear() === year
      && parsed.getUTCMonth() === month - 1
      && parsed.getUTCDate() === day;
  }, 'Expected a valid calendar date.');

export const tochkaPaymentSideSchema = z.object({
  bankCode: exactString(64),
  bankName: exactString(512),
  bankCorrespondentAccount: exactString(64),
  account: exactString(64),
  name: exactString(1024),
  amount: decimalStringSchema,
  currency: currencySchema,
  inn: exactString(32).optional(),
  kpp: exactString(32).optional(),
}).passthrough();

export const tochkaIncomingPaymentPayloadSchema = z.object({
  SidePayer: tochkaPaymentSideSchema,
  SideRecipient: tochkaPaymentSideSchema,
  purpose: exactString(4096),
  documentNumber: exactString(255),
  paymentId: exactString(255),
  date: isoDateSchema,
  webhookType: z.literal('incomingPayment'),
  customerCode: exactString(255),
}).passthrough();

export const tochkaWebhookDiscriminatorSchema = z.object({
  webhookType: exactString(255),
}).passthrough();

const exactAllowlistString = (maximumLength: number) => exactString(maximumLength).refine(
  (value) => value === value.trim(),
  'Leading and trailing whitespace is not allowed in an exact allowlist value.',
);

const allowedRecipientAccountsSchema = z.array(exactAllowlistString(64)).min(1);

export const tochkaAllowedRecipientsSchema = z.record(
  exactAllowlistString(255),
  allowedRecipientAccountsSchema,
);

export type TochkaPaymentSide = z.infer<typeof tochkaPaymentSideSchema>;
export type TochkaIncomingPaymentPayload = z.infer<typeof tochkaIncomingPaymentPayloadSchema>;
export type TochkaWebhookDiscriminator = z.infer<typeof tochkaWebhookDiscriminatorSchema>;
export type TochkaAllowedRecipients = z.infer<typeof tochkaAllowedRecipientsSchema>;

export interface NormalizedTochkaPaymentSide {
  account: string;
  amount: string;
  bankCode: string;
  bankCorrespondentAccount: string;
  bankName: string;
  currency: string;
  inn?: string;
  kpp?: string;
  name: string;
}

export interface NormalizedTochkaIncomingPayment {
  customerCode: string;
  date: string;
  documentNumber: string;
  paymentId: string;
  purpose: string;
  sidePayer: NormalizedTochkaPaymentSide;
  sideRecipient: NormalizedTochkaPaymentSide;
  webhookType: 'incomingPayment';
}

export function parseTochkaIncomingPaymentPayload(input: unknown): TochkaIncomingPaymentPayload {
  return tochkaIncomingPaymentPayloadSchema.parse(input);
}

export function parseTochkaWebhookDiscriminator(input: unknown): TochkaWebhookDiscriminator {
  return tochkaWebhookDiscriminatorSchema.parse(input);
}

export function normalizeTochkaIncomingPayment(
  payload: TochkaIncomingPaymentPayload,
): NormalizedTochkaIncomingPayment {
  return {
    customerCode: payload.customerCode,
    date: payload.date,
    documentNumber: payload.documentNumber,
    paymentId: payload.paymentId,
    purpose: payload.purpose,
    sidePayer: normalizeSide(payload.SidePayer),
    sideRecipient: normalizeSide(payload.SideRecipient),
    webhookType: payload.webhookType,
  };
}

export function parseTochkaAllowedRecipientsJson(value: string): TochkaAllowedRecipients {
  let parsed: unknown;

  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new TochkaAllowedRecipientsParseError('TOCHKA_ALLOWED_RECIPIENTS_JSON is not valid JSON.', error);
  }

  const result = tochkaAllowedRecipientsSchema.safeParse(parsed);
  if (!result.success) {
    throw new TochkaAllowedRecipientsParseError(
      'TOCHKA_ALLOWED_RECIPIENTS_JSON must map each customerCode to a non-empty account array.',
      result.error,
    );
  }

  return result.data;
}

export function isAllowedTochkaRecipient(
  customerCode: string,
  recipientAccount: string,
  allowedRecipients: TochkaAllowedRecipients,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(allowedRecipients, customerCode)) {
    return false;
  }

  return allowedRecipients[customerCode]?.includes(recipientAccount) ?? false;
}

export class TochkaAllowedRecipientsParseError extends Error {
  constructor(message: string, options?: unknown) {
    super(message, options === undefined ? undefined : { cause: options });
    this.name = 'TochkaAllowedRecipientsParseError';
  }
}

function normalizeSide(side: TochkaPaymentSide): NormalizedTochkaPaymentSide {
  return {
    account: side.account,
    amount: side.amount,
    bankCode: side.bankCode,
    bankCorrespondentAccount: side.bankCorrespondentAccount,
    bankName: side.bankName,
    currency: side.currency,
    ...(side.inn === undefined ? {} : { inn: side.inn }),
    ...(side.kpp === undefined ? {} : { kpp: side.kpp }),
    name: side.name,
  };
}
