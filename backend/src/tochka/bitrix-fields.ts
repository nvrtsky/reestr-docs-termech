export const TOCHKA_ENTITY_TYPE_ID = 1042;
export const TOCHKA_USERFIELD_ENTITY_ID = 'CRM_12';
export const TOCHKA_WORKFLOW_TEMPLATE_ID = 394;
export const TOCHKA_WORKFLOW_DOCUMENT_CLASS =
  'Bitrix\\Crm\\Integration\\BizProc\\Document\\Dynamic';

export const TOCHKA_EXISTING_FIELDS = {
  invoiceNumbers: 'UF_CRM_12_1787659826641',
  payerInn: 'UF_CRM_12_1787659839779',
  payerKpp: 'UF_CRM_12_1787659886650',
  purpose: 'UF_CRM_12_1787659860554',
  paymentBasis: 'UF_CRM_12_1787659870009',
} as const;

export type TochkaUserFieldType = 'string' | 'date' | 'double';

export interface TochkaCustomFieldDefinition {
  readonly fieldName: string;
  readonly userTypeId: TochkaUserFieldType;
  readonly label: string;
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
}

export const TOCHKA_CUSTOM_FIELDS = [
  { fieldName: 'UF_CRM_12_TCH_PAYMENT_ID', userTypeId: 'string', label: 'ID платежа Точки' },
  { fieldName: 'UF_CRM_12_TCH_PAYMENT_DATE', userTypeId: 'date', label: 'Дата платежа' },
  {
    fieldName: 'UF_CRM_12_TCH_DOCUMENT_NUMBER',
    userTypeId: 'string',
    label: '№ платёжного документа',
  },
  { fieldName: 'UF_CRM_12_TCH_EVENT_TYPE', userTypeId: 'string', label: 'Тип события Точки' },
  {
    fieldName: 'UF_CRM_12_TCH_CUSTOMER_CODE',
    userTypeId: 'string',
    label: 'customerCode Точки',
  },
  { fieldName: 'UF_CRM_12_TCH_PAYER_NAME', userTypeId: 'string', label: 'Плательщик' },
  {
    fieldName: 'UF_CRM_12_TCH_PAYER_ACCOUNT',
    userTypeId: 'string',
    label: 'Расчётный счёт плательщика',
  },
  {
    fieldName: 'UF_CRM_12_TCH_PAYER_AMOUNT',
    userTypeId: 'double',
    label: 'Сумма со стороны плательщика',
    settings: { PRECISION: 2 },
  },
  {
    fieldName: 'UF_CRM_12_TCH_PAYER_CURRENCY',
    userTypeId: 'string',
    label: 'Валюта со стороны плательщика',
  },
  {
    fieldName: 'UF_CRM_12_TCH_PAYER_BANK_NAME',
    userTypeId: 'string',
    label: 'Банк плательщика',
  },
  {
    fieldName: 'UF_CRM_12_TCH_PAYER_BANK_BIC',
    userTypeId: 'string',
    label: 'БИК банка плательщика',
  },
  {
    fieldName: 'UF_CRM_12_TCH_PAYER_BANK_CORR_ACCOUNT',
    userTypeId: 'string',
    label: 'Корр. счёт банка плательщика',
  },
  { fieldName: 'UF_CRM_12_TCH_RECIPIENT_NAME', userTypeId: 'string', label: 'Получатель' },
  {
    fieldName: 'UF_CRM_12_TCH_RECIPIENT_INN',
    userTypeId: 'string',
    label: 'ИНН получателя',
  },
  {
    fieldName: 'UF_CRM_12_TCH_RECIPIENT_KPP',
    userTypeId: 'string',
    label: 'КПП получателя',
  },
  {
    fieldName: 'UF_CRM_12_TCH_RECIPIENT_ACCOUNT',
    userTypeId: 'string',
    label: 'Расчётный счёт получателя',
  },
  {
    fieldName: 'UF_CRM_12_TCH_RECIPIENT_BANK_NAME',
    userTypeId: 'string',
    label: 'Банк получателя',
  },
  {
    fieldName: 'UF_CRM_12_TCH_RECIPIENT_BANK_BIC',
    userTypeId: 'string',
    label: 'БИК банка получателя',
  },
  {
    fieldName: 'UF_CRM_12_TCH_RECIPIENT_BANK_CORR_ACCOUNT',
    userTypeId: 'string',
    label: 'Корр. счёт банка получателя',
  },
] as const satisfies readonly TochkaCustomFieldDefinition[];

if (TOCHKA_CUSTOM_FIELDS.length !== 19) {
  throw new Error('Tochka custom field contract must contain exactly 19 fields.');
}
