import type { BitrixWebhookApi } from './bitrix-webhook-client.js';
import {
  TOCHKA_CUSTOM_FIELDS,
  TOCHKA_ENTITY_TYPE_ID,
  TOCHKA_EXISTING_FIELDS,
  TOCHKA_USERFIELD_ENTITY_ID,
  TOCHKA_WORKFLOW_DOCUMENT_CLASS,
  TOCHKA_WORKFLOW_TEMPLATE_ID,
  type TochkaCustomFieldDefinition,
} from './bitrix-fields.js';

interface UserFieldConfig {
  id?: unknown;
  entityId?: unknown;
  fieldName?: unknown;
  userTypeId?: unknown;
  multiple?: unknown;
  mandatory?: unknown;
  settings?: unknown;
}

export interface TochkaBitrixProvisionReport {
  created: string[];
  existing: string[];
}

export interface TochkaBitrixPreflightReport {
  entityTypeId: typeof TOCHKA_ENTITY_TYPE_ID;
  userfieldEntityId: typeof TOCHKA_USERFIELD_ENTITY_ID;
  workflowTemplateId: typeof TOCHKA_WORKFLOW_TEMPLATE_ID;
  workflowTemplateName?: string;
  runtimeUserId: number;
  scopes: string[];
  validatedFields: string[];
}

export class TochkaBitrixSetupError extends Error {
  readonly name = 'TochkaBitrixSetupError';
  readonly code = 'tochka_bitrix_setup_invalid';
  readonly retryable = false;

  constructor(message: string, readonly issues: readonly string[] = []) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOf(value: unknown) {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function configFieldsOf(result: unknown): UserFieldConfig[] {
  if (Array.isArray(result)) return result.filter(isRecord);
  if (isRecord(result) && Array.isArray(result.fields)) return result.fields.filter(isRecord);
  throw new TochkaBitrixSetupError('userfieldconfig.list returned an unsupported result shape.');
}

function addedConfigFieldOf(result: unknown): UserFieldConfig {
  if (isRecord(result) && isRecord(result.field)) return result.field;
  if (isRecord(result) && result.fieldName !== undefined) return result;
  throw new TochkaBitrixSetupError('userfieldconfig.add returned an unsupported result shape.');
}

function assertCompatibleConfigField(
  field: UserFieldConfig,
  definition: TochkaCustomFieldDefinition,
) {
  const issues: string[] = [];
  if (field.entityId !== TOCHKA_USERFIELD_ENTITY_ID) issues.push('entityId');
  if (field.fieldName !== definition.fieldName) issues.push('fieldName');
  if (field.userTypeId !== definition.userTypeId) issues.push('userTypeId');
  if (field.multiple !== undefined && field.multiple !== 'N' && field.multiple !== false) {
    issues.push('multiple');
  }
  if (field.mandatory !== undefined && field.mandatory !== 'N' && field.mandatory !== false) {
    issues.push('mandatory');
  }
  if (definition.settings !== undefined) {
    if (!isRecord(field.settings)) {
      issues.push('settings');
    } else {
      for (const [setting, expected] of Object.entries(definition.settings)) {
        const actual = field.settings[setting];
        if (String(actual) !== String(expected)) {
          issues.push(`settings.${setting}`);
        }
      }
    }
  }
  if (issues.length > 0) {
    throw new TochkaBitrixSetupError(
      `Existing Bitrix24 field is incompatible: ${definition.fieldName}.`,
      issues.map((issue) => `${definition.fieldName}:${issue}`),
    );
  }
}

function crmTypesOf(result: unknown): Record<string, unknown>[] {
  if (isRecord(result) && Array.isArray(result.types)) return result.types.filter(isRecord);
  if (Array.isArray(result)) return result.filter(isRecord);
  throw new TochkaBitrixSetupError('crm.type.list returned an unsupported result shape.');
}

function crmFieldsOf(result: unknown): Record<string, unknown> {
  if (isRecord(result) && isRecord(result.fields)) return result.fields;
  throw new TochkaBitrixSetupError('crm.item.fields returned an unsupported result shape.');
}

function templatesOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result.filter(isRecord);
  if (isRecord(result) && Array.isArray(result.templates)) return result.templates.filter(isRecord);
  throw new TochkaBitrixSetupError(
    'bizproc.workflow.template.list returned an unsupported result shape.',
  );
}

function isExpectedWorkflowDocumentType(value: unknown) {
  const expectedType = `DYNAMIC_${TOCHKA_ENTITY_TYPE_ID}`;
  if (value === expectedType) return true;
  return (
    Array.isArray(value)
    && value.length === 3
    && value[0] === 'crm'
    && value[1] === TOCHKA_WORKFLOW_DOCUMENT_CLASS
    && value[2] === expectedType
  );
}

function scopesOf(result: unknown) {
  if (!Array.isArray(result) || result.some((scope) => typeof scope !== 'string')) {
    throw new TochkaBitrixSetupError('scope returned an unsupported result shape.');
  }
  return [...new Set(result.map((scope) => (scope as string).toLowerCase()))].sort();
}

const REQUIRED_ITEM_FIELDS: ReadonlyArray<{
  name: string;
  acceptedTypes: readonly string[];
}> = [
  { name: 'title', acceptedTypes: ['string'] },
  { name: 'xmlId', acceptedTypes: ['string'] },
  { name: 'opportunity', acceptedTypes: ['double'] },
  { name: 'currencyId', acceptedTypes: ['crm_currency'] },
  { name: 'isManualOpportunity', acceptedTypes: ['boolean'] },
  ...Object.values(TOCHKA_EXISTING_FIELDS).map((name) => ({ name, acceptedTypes: ['string'] })),
  ...TOCHKA_CUSTOM_FIELDS.map(({ fieldName, userTypeId }) => ({
    name: fieldName,
    acceptedTypes: [userTypeId],
  })),
];

function validateItemFields(fields: Record<string, unknown>) {
  const issues: string[] = [];
  for (const requirement of REQUIRED_ITEM_FIELDS) {
    const descriptor = fields[requirement.name];
    if (!isRecord(descriptor)) {
      issues.push(`${requirement.name}:missing`);
      continue;
    }
    if (!requirement.acceptedTypes.includes(String(descriptor.type))) {
      issues.push(`${requirement.name}:type`);
    }
    if (descriptor.isReadOnly === true || descriptor.isImmutable === true) {
      issues.push(`${requirement.name}:readonly`);
    }
    if (descriptor.isMultiple === true) {
      issues.push(`${requirement.name}:multiple`);
    }
  }
  return issues;
}

export class TochkaBitrixSetupService {
  constructor(private readonly setupBitrix: BitrixWebhookApi) {}

  async provisionFields(): Promise<TochkaBitrixProvisionReport> {
    const report: TochkaBitrixProvisionReport = { created: [], existing: [] };
    for (const configuredDefinition of TOCHKA_CUSTOM_FIELDS) {
      const definition: TochkaCustomFieldDefinition = configuredDefinition;
      const listResult = await this.setupBitrix.call<unknown>('userfieldconfig.list', {
        moduleId: 'crm',
        // Some Bitrix24 portals reject `entityId` when it is named explicitly
        // even though the field is present in the response. `*` is supported
        // by all current userfieldconfig.list implementations and keeps the
        // compatibility checks below intact.
        select: ['*'],
        filter: {
          entityId: TOCHKA_USERFIELD_ENTITY_ID,
          fieldName: definition.fieldName,
        },
      });
      const existing = configFieldsOf(listResult);
      if (existing.length > 1) {
        throw new TochkaBitrixSetupError(
          `Bitrix24 contains duplicate field definitions: ${definition.fieldName}.`,
          [`${definition.fieldName}:duplicate`],
        );
      }
      if (existing.length === 1) {
        assertCompatibleConfigField(existing[0], definition);
        report.existing.push(definition.fieldName);
        continue;
      }

      const addResult = await this.setupBitrix.call<unknown>('userfieldconfig.add', {
        moduleId: 'crm',
        field: {
          entityId: TOCHKA_USERFIELD_ENTITY_ID,
          fieldName: definition.fieldName,
          userTypeId: definition.userTypeId,
          multiple: 'N',
          mandatory: 'N',
          editFormLabel: { ru: definition.label },
          ...(definition.settings === undefined ? {} : { settings: definition.settings }),
        },
      });
      assertCompatibleConfigField(addedConfigFieldOf(addResult), definition);
      report.created.push(definition.fieldName);
    }
    return report;
  }

  async preflight(runtimeBitrix: BitrixWebhookApi): Promise<TochkaBitrixPreflightReport> {
    const issues: string[] = [];

    const typeResult = await this.setupBitrix.call<unknown>('crm.type.list', {
      filter: { entityTypeId: TOCHKA_ENTITY_TYPE_ID },
    });
    const matchingTypes = crmTypesOf(typeResult).filter(
      (type) => numberOf(type.entityTypeId) === TOCHKA_ENTITY_TYPE_ID,
    );
    if (matchingTypes.length !== 1) {
      issues.push('crm_type:not_unique');
    } else {
      if (`CRM_${numberOf(matchingTypes[0].id)}` !== TOCHKA_USERFIELD_ENTITY_ID) {
        issues.push('crm_type:userfield_entity_mismatch');
      }
      if (matchingTypes[0].isBizProcEnabled !== 'Y') {
        issues.push('crm_type:bizproc_disabled');
      }
    }

    const scopeResult = await runtimeBitrix.call<unknown>('scope');
    const scopes = scopesOf(scopeResult);
    for (const requiredScope of ['crm', 'bizproc', 'im']) {
      if (!scopes.includes(requiredScope)) issues.push(`scope:${requiredScope}`);
    }

    const itemFieldsResult = await runtimeBitrix.call<unknown>('crm.item.fields', {
      entityTypeId: TOCHKA_ENTITY_TYPE_ID,
      useOriginalUfNames: 'Y',
    });
    const itemFields = crmFieldsOf(itemFieldsResult);
    issues.push(...validateItemFields(itemFields));

    const templateResult = await runtimeBitrix.call<unknown>('bizproc.workflow.template.list', {
      select: ['ID', 'NAME', 'MODULE_ID', 'ENTITY', 'DOCUMENT_TYPE', 'AUTO_EXECUTE'],
      filter: { ID: TOCHKA_WORKFLOW_TEMPLATE_ID },
      order: { ID: 'ASC' },
      start: 0,
    });
    const matchingTemplates = templatesOf(templateResult).filter(
      (template) => numberOf(template.ID ?? template.id) === TOCHKA_WORKFLOW_TEMPLATE_ID,
    );
    const template = matchingTemplates[0];
    if (matchingTemplates.length !== 1 || !template) {
      issues.push('workflow_template:not_unique');
    } else {
      if (template.MODULE_ID !== 'crm') issues.push('workflow_template:module');
      if (template.ENTITY !== TOCHKA_WORKFLOW_DOCUMENT_CLASS) {
        issues.push('workflow_template:entity');
      }
      if (!isExpectedWorkflowDocumentType(template.DOCUMENT_TYPE)) {
        issues.push('workflow_template:document_type');
      }
      if (numberOf(template.AUTO_EXECUTE) !== 0) {
        issues.push('workflow_template:auto_execute');
      }
    }

    if (issues.length > 0) {
      throw new TochkaBitrixSetupError('Bitrix24 Tochka preflight failed.', issues);
    }

    return {
      entityTypeId: TOCHKA_ENTITY_TYPE_ID,
      userfieldEntityId: TOCHKA_USERFIELD_ENTITY_ID,
      workflowTemplateId: TOCHKA_WORKFLOW_TEMPLATE_ID,
      workflowTemplateName:
        template && typeof template.NAME === 'string' ? template.NAME : undefined,
      runtimeUserId: runtimeBitrix.userId,
      scopes,
      validatedFields: REQUIRED_ITEM_FIELDS.map((field) => field.name),
    };
  }
}
