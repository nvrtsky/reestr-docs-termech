import assert from 'node:assert/strict';
import test from 'node:test';

import type { BitrixWebhookApi } from './bitrix-webhook-client.js';
import {
  TOCHKA_CUSTOM_FIELDS,
  TOCHKA_EXISTING_FIELDS,
  TOCHKA_WORKFLOW_DOCUMENT_CLASS,
} from './bitrix-fields.js';
import {
  TochkaBitrixSetupError,
  TochkaBitrixSetupService,
} from './setup-bitrix.js';

class FakeBitrix implements BitrixWebhookApi {
  readonly portalHost = 'thermech.bitrix24.ru';
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(
    readonly userId: number,
    private readonly handler: (
      method: string,
      params: Record<string, unknown>,
    ) => unknown | Promise<unknown>,
  ) {}

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    return (await this.handler(method, params)) as T;
  }
}

function descriptor(type: string) {
  return {
    type,
    isReadOnly: false,
    isImmutable: false,
    isMultiple: false,
  };
}

function validItemFields() {
  return {
    title: descriptor('string'),
    xmlId: descriptor('string'),
    opportunity: descriptor('double'),
    currencyId: descriptor('crm_currency'),
    isManualOpportunity: descriptor('boolean'),
    ...Object.fromEntries(Object.values(TOCHKA_EXISTING_FIELDS).map((name) => [name, descriptor('string')])),
    ...Object.fromEntries(
      TOCHKA_CUSTOM_FIELDS.map(({ fieldName, userTypeId }) => [fieldName, descriptor(userTypeId)]),
    ),
  };
}

test('TochkaBitrixSetupService provisions exactly 19 fields idempotently', async () => {
  const fields = new Map<string, Record<string, unknown>>();
  const setup = new FakeBitrix(18, (method, params) => {
    if (method === 'userfieldconfig.list') {
      const fieldName = (params.filter as Record<string, unknown>).fieldName as string;
      const field = fields.get(fieldName);
      return { fields: field ? [field] : [] };
    }
    if (method === 'userfieldconfig.add') {
      const input = params.field as Record<string, unknown>;
      const field = { id: String(fields.size + 1), ...input };
      fields.set(input.fieldName as string, field);
      return { field };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const service = new TochkaBitrixSetupService(setup);

  const first = await service.provisionFields();
  const second = await service.provisionFields();

  assert.equal(TOCHKA_CUSTOM_FIELDS.length, 19);
  assert.deepEqual(first.created, TOCHKA_CUSTOM_FIELDS.map(({ fieldName }) => fieldName));
  assert.deepEqual(first.existing, []);
  assert.deepEqual(second.created, []);
  assert.deepEqual(second.existing, TOCHKA_CUSTOM_FIELDS.map(({ fieldName }) => fieldName));
  assert.equal(
    setup.calls.filter(({ method }) => method === 'userfieldconfig.add').length,
    19,
  );
  const payerAmount = fields.get('UF_CRM_12_TCH_PAYER_AMOUNT');
  assert.deepEqual(payerAmount?.settings, { PRECISION: 2 });
});

test('TochkaBitrixSetupService refuses an incompatible existing field', async () => {
  const definition = TOCHKA_CUSTOM_FIELDS[0];
  const setup = new FakeBitrix(18, (method, params) => {
    if (method !== 'userfieldconfig.list') throw new Error(`Unexpected method: ${method}`);
    const fieldName = (params.filter as Record<string, unknown>).fieldName;
    return {
      fields:
        fieldName === definition.fieldName
          ? [
              {
                entityId: 'CRM_12',
                fieldName,
                userTypeId: 'date',
                multiple: 'N',
                mandatory: 'N',
              },
            ]
          : [],
    };
  });

  await assert.rejects(
    new TochkaBitrixSetupService(setup).provisionFields(),
    (error: unknown) => {
      assert.ok(error instanceof TochkaBitrixSetupError);
      assert.deepEqual(error.issues, [`${definition.fieldName}:userTypeId`]);
      return true;
    },
  );
});

test('TochkaBitrixSetupService refuses a payer amount field that would lose kopecks', async () => {
  const setup = new FakeBitrix(18, (method, params) => {
    if (method !== 'userfieldconfig.list') throw new Error(`Unexpected method: ${method}`);
    const fieldName = (params.filter as Record<string, unknown>).fieldName as string;
    const definition = TOCHKA_CUSTOM_FIELDS.find((field) => field.fieldName === fieldName);
    if (!definition) throw new Error(`Unexpected field: ${fieldName}`);
    return {
      fields: [{
        entityId: 'CRM_12',
        fieldName,
        userTypeId: definition.userTypeId,
        multiple: 'N',
        mandatory: 'N',
        ...('settings' in definition
          ? { settings: fieldName === 'UF_CRM_12_TCH_PAYER_AMOUNT'
              ? { PRECISION: 0 }
              : definition.settings }
          : {}),
      }],
    };
  });

  await assert.rejects(
    new TochkaBitrixSetupService(setup).provisionFields(),
    (error: unknown) => {
      assert.ok(error instanceof TochkaBitrixSetupError);
      assert.deepEqual(error.issues, [
        'UF_CRM_12_TCH_PAYER_AMOUNT:settings.PRECISION',
      ]);
      return true;
    },
  );
});

test('TochkaBitrixSetupService preflight verifies type, fields, scopes, and workflow', async () => {
  const setup = new FakeBitrix(18, (method) => {
    if (method === 'crm.type.list') {
      return {
        types: [{ id: 12, entityTypeId: 1042, isBizProcEnabled: 'Y' }],
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  const runtime = new FakeBitrix(17, (method) => {
    if (method === 'scope') return ['im', 'crm', 'bizproc'];
    if (method === 'crm.item.fields') return { fields: validItemFields() };
    if (method === 'bizproc.workflow.template.list') {
      return [
        {
          ID: '394',
          NAME: 'Процесс на связь со счетом',
          MODULE_ID: 'crm',
          ENTITY: TOCHKA_WORKFLOW_DOCUMENT_CLASS,
          DOCUMENT_TYPE: [
            'crm',
            TOCHKA_WORKFLOW_DOCUMENT_CLASS,
            'DYNAMIC_1042',
          ],
          AUTO_EXECUTE: '0',
        },
      ];
    }
    throw new Error(`Unexpected method: ${method}`);
  });

  const report = await new TochkaBitrixSetupService(setup).preflight(runtime);

  assert.equal(report.entityTypeId, 1042);
  assert.equal(report.userfieldEntityId, 'CRM_12');
  assert.equal(report.workflowTemplateId, 394);
  assert.equal(report.workflowTemplateName, 'Процесс на связь со счетом');
  assert.equal(report.runtimeUserId, 17);
  assert.deepEqual(report.scopes, ['bizproc', 'crm', 'im']);
});

test('TochkaBitrixSetupService blocks a workflow template with automatic start', async () => {
  const setup = new FakeBitrix(18, () => ({
    types: [{ id: 12, entityTypeId: 1042, isBizProcEnabled: 'Y' }],
  }));
  const runtime = new FakeBitrix(17, (method) => {
    if (method === 'scope') return ['crm', 'bizproc', 'im'];
    if (method === 'crm.item.fields') return { fields: validItemFields() };
    if (method === 'bizproc.workflow.template.list') {
      return [
        {
          ID: 394,
          MODULE_ID: 'crm',
          ENTITY: TOCHKA_WORKFLOW_DOCUMENT_CLASS,
          DOCUMENT_TYPE: 'DYNAMIC_1042',
          AUTO_EXECUTE: 1,
        },
      ];
    }
    throw new Error(`Unexpected method: ${method}`);
  });

  await assert.rejects(
    new TochkaBitrixSetupService(setup).preflight(runtime),
    (error: unknown) => {
      assert.ok(error instanceof TochkaBitrixSetupError);
      assert.ok(error.issues.includes('workflow_template:auto_execute'));
      return true;
    },
  );
});

test('TochkaBitrixSetupService reports a wrong internal type, missing UF, and document type', async () => {
  const setup = new FakeBitrix(18, () => ({
    types: [{ id: 13, entityTypeId: 1042, isBizProcEnabled: 'Y' }],
  }));
  const fields: Record<string, unknown> = validItemFields();
  delete fields[TOCHKA_EXISTING_FIELDS.payerInn];
  const runtime = new FakeBitrix(17, (method) => {
    if (method === 'scope') return ['crm', 'bizproc', 'im'];
    if (method === 'crm.item.fields') return { fields };
    if (method === 'bizproc.workflow.template.list') {
      return [{
        ID: 394,
        MODULE_ID: 'crm',
        ENTITY: TOCHKA_WORKFLOW_DOCUMENT_CLASS,
        DOCUMENT_TYPE: 'DYNAMIC_999',
        AUTO_EXECUTE: 0,
      }];
    }
    throw new Error(`Unexpected method: ${method}`);
  });

  await assert.rejects(
    new TochkaBitrixSetupService(setup).preflight(runtime),
    (error: unknown) => {
      assert.ok(error instanceof TochkaBitrixSetupError);
      assert.ok(error.issues.includes('crm_type:userfield_entity_mismatch'));
      assert.ok(error.issues.includes(`${TOCHKA_EXISTING_FIELDS.payerInn}:missing`));
      assert.ok(error.issues.includes('workflow_template:document_type'));
      return true;
    },
  );
});
