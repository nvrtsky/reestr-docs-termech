import {sectionPolicy,redactSectionCore} from '../integrations/section-policy.js';
import ExcelJS from '@excel.js/exceljs';
import { and, eq, inArray } from 'drizzle-orm';
import { registryDocumentTypes, registryFieldDefinitions, registryLifecycles, registryTypeFields, } from '../db/schema/index.js';
import { ApiError } from '../http/api-error.js';
import { isTypePermissionGranted, isDocumentFieldHidden, loadRegistryPolicy, } from '../permissions/policy.service.js';
import { listBitrixUsers } from '../users/bitrix-users.service.js';
const EXPORT_PAGE_SIZE = 100;
const MAX_EXPORT_ROWS = 10_000;
export function dynamicExportColumns(keys, fields, singleType = false) {
    return keys.map((key, index) => {
        const definitions = fields.filter((field) => field.key === key);
        const field = definitions[0];
        const typeNames = [...new Set(definitions.map((definition) => definition.typeName))]
            .sort((left, right) => left.localeCompare(right, 'ru'));
        const label = field.labelOverride || field.label;
        return {
            header: singleType ? label : `${label} · ${typeNames.join(', ')}`,
            key: `dynamic_${index}`,
            fieldKey: key,
            width: 24,
        };
    });
}
export class DocumentsExportService {
    dependencies;
    constructor(dependencies) {
        this.dependencies = dependencies;
    }
    async create(context, query) {
        const policy = await loadRegistryPolicy(this.dependencies.database, context);
        const hasTypeExportGrant = Object.values(policy.permissions.byType ?? {})
            .some((permissions) => permissions.export === true);
        if (!policy.permissions.export && !hasTypeExportGrant) {
            throw new ApiError(403, 'export_access_denied', 'Document export is not allowed.');
        }
        if (query.type && !isTypePermissionGranted(policy, query.type, 'export', policy.permissions.export)) {
            throw new ApiError(403, 'type_permission_denied', 'Export is disabled for this document type.');
        }
        const firstPage = await this.dependencies.documents.list(context, {
            ...query,
            limit: EXPORT_PAGE_SIZE,
            offset: 0,
        });
        if (firstPage.meta.total > MAX_EXPORT_ROWS) {
            throw new ApiError(413, 'export_row_limit_exceeded', `Export is limited to ${MAX_EXPORT_ROWS} documents. Narrow the filters and retry.`, { total: firstPage.meta.total, limit: MAX_EXPORT_ROWS });
        }
        const items = [...firstPage.items];
        for (let offset = EXPORT_PAGE_SIZE; offset < firstPage.meta.total; offset += EXPORT_PAGE_SIZE) {
            const page = await this.dependencies.documents.list(context, {
                ...query,
                limit: EXPORT_PAGE_SIZE,
                offset,
            });
            items.push(...page.items);
        }
        const exportableItems = items.filter((item) => isTypePermissionGranted(policy, item.type.code, 'export', policy.permissions.export));
        const statusLabels = await this.loadStatusLabels(context.portalUrl);
        const responsibleNames = await this.loadResponsibleNames(context);
        const dynamicColumns = await this.loadDynamicColumns(context, policy, query.columns, query.type);
        const columns = this.exportColumns(policy.hideMoney, policy.hiddenFields, query.columns, dynamicColumns);
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Реестр документов Bitrix24';
        workbook.created = new Date();
        workbook.modified = new Date();
        const worksheet = workbook.addWorksheet('Документы', {
            views: [{ state: 'frozen', ySplit: 1 }],
            pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1 },
        });
        worksheet.columns = columns;
        for (const item of exportableItems) {
            const row = {
                number: item.number || '',
                title: item.title,
                type: item.type.name,
            };
            if (query.columns === undefined || query.columns.includes('section')) {
                row.section = item.section.name;
            }
            if (query.columns === undefined || query.columns.includes('counterparty')) {
                row.counterparty = item.counterpartyName || '';
            }
            if (query.columns === undefined || query.columns.includes('status')) {
                row.status = statusLabels.get(`${item.lifecycleCode}:${item.status}`) || item.status;
            }
            if ((query.columns === undefined || query.columns.includes('amount')) && !item.moneyHidden) {
                row.amount = item.amount == null ? null : Number(item.amount);
                row.currency = item.currency || '';
            }
            if (query.columns === undefined || query.columns.includes('docDate')) {
                row.documentDate = this.excelDate(item.documentDate);
            }
            if (query.columns === undefined || query.columns.includes('responsible')) {
                row.responsible = responsibleNames.get(item.responsibleId)
                    || item.responsibleName
                    || `Пользователь #${item.responsibleId}`;
            }
            if (query.columns?.includes('comment')) row.comment = item.comment || '';
            for (const dynamicColumn of dynamicColumns) {
                const field = item.fields.find((candidate) => candidate.key === dynamicColumn.fieldKey);
                row[dynamicColumn.key] = this.exportFieldValue(field?.value, field?.dataType);
            }
            worksheet.addRow(row);
        }
        const header = worksheet.getRow(1);
        header.height = 24;
        header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF30343B' } };
        header.alignment = { vertical: 'middle' };
        worksheet.autoFilter = {
            from: { row: 1, column: 1 },
            to: { row: 1, column: columns.length },
        };
        if (columns.some((column) => column.key === 'documentDate')) {
            worksheet.getColumn('documentDate').numFmt = 'dd.mm.yyyy';
        }
        if (columns.some((column) => column.key === 'amount')) {
            worksheet.getColumn('amount').numFmt = '#,##0.00';
        }
        worksheet.eachRow((row, rowNumber) => {
            if (rowNumber === 1)
                return;
            row.alignment = { vertical: 'top', wrapText: true };
        });
        const buffer = await workbook.xlsx.writeBuffer();
        const date = new Date().toISOString().slice(0, 10);
        return {
            buffer: Buffer.from(buffer),
            filename: `registry-documents-${date}.xlsx`,
            rowCount: exportableItems.length,
        };
    }
    exportColumns(hideMoney, hiddenFields, selectedColumns, dynamicColumns) {
        const selected = new Set(selectedColumns ?? [
            'section',
            'counterparty',
            'status',
            'amount',
            'docDate',
            'responsible',
        ]);
        const columns = [
            { header: 'Номер', key: 'number', width: 18 },
            { header: 'Документ', key: 'title', width: 42 },
            { header: 'Тип', key: 'type', width: 25 },
        ];
        if (selected.has('section')) {
            columns.push({ header: 'Раздел', key: 'section', width: 20 });
        }
        if (selected.has('counterparty')) {
            columns.push({ header: 'Контрагент', key: 'counterparty', width: 30 });
        }
        if (selected.has('status')) {
            columns.push({ header: 'Статус', key: 'status', width: 20 });
        }
        if (selected.has('amount')) {
            columns.push({ header: 'Сумма', key: 'amount', width: 18 });
        }
        if (selected.has('amount')) {
            columns.push({ header: 'Валюта', key: 'currency', width: 12 });
        }
        if (selected.has('docDate')) {
            columns.push({ header: 'Дата документа', key: 'documentDate', width: 17 });
        }
        if (selected.has('responsible')) {
            columns.push({ header: 'Ответственный', key: 'responsible', width: 24 });
        }
        if (selected.has('comment')) columns.push({ header: 'Комментарии', key: 'comment', width: 50 });
        columns.push(...dynamicColumns);
        return columns;
    }
    async loadDynamicColumns(context, policy, selectedColumns, typeCode) {
        const keys = (selectedColumns ?? [])
            .filter((column) => column.startsWith('field:'))
            .map((column) => column.slice('field:'.length));
        if (!keys.length)
            return [];
        const rows = await this.dependencies.database
            .select({
            key: registryFieldDefinitions.key,
            label: registryFieldDefinitions.label,
            labelOverride: registryTypeFields.labelOverride,
            dataType: registryFieldDefinitions.dataType,
            typeCode: registryDocumentTypes.code,
            typeName: registryDocumentTypes.name,
        })
            .from(registryTypeFields)
            .innerJoin(registryFieldDefinitions, eq(registryTypeFields.fieldDefinitionId, registryFieldDefinitions.id))
            .innerJoin(registryDocumentTypes, eq(registryTypeFields.typeId, registryDocumentTypes.id))
            .where(and(eq(registryTypeFields.portalUrl, context.portalUrl), eq(registryFieldDefinitions.portalUrl, context.portalUrl), eq(registryFieldDefinitions.isActive, true), eq(registryDocumentTypes.portalUrl, context.portalUrl), ...(typeCode ? [eq(registryDocumentTypes.code, typeCode)] : []), inArray(registryFieldDefinitions.key, keys)));
        const rowByKey = new Map(rows.map((row) => [row.key, row]));
        const unknown = keys.filter((key) => !rowByKey.has(key));
        if (unknown.length) {
            throw new ApiError(400, 'unknown_document_fields', 'Unknown dynamic export columns.', { keys: unknown });
        }
        const accessibleRows = rows.filter((field) => policy.visibleSectionCodes.some(section=>!isDocumentFieldHidden(sectionPolicy(policy,section), field, field.typeCode))
            && isTypePermissionGranted(policy, field.typeCode, 'export', policy.permissions.export));
        const accessibleRowByKey = new Map(accessibleRows.map((row) => [row.key, row]));
        const forbidden = rows
            .filter((field) => !accessibleRowByKey.has(field.key))
            .map((field) => field.key);
        if (forbidden.length) {
            throw new ApiError(403, 'document_fields_access_denied', 'Dynamic export columns are hidden for this role.', { keys: forbidden });
        }
        return dynamicExportColumns(keys, accessibleRows, !!typeCode);
    }
    exportFieldValue(value, dataType) {
        if (value === null || value === undefined)
            return '';
        if (dataType === 'boolean')
            return value ? 'Да' : 'Нет';
        if (dataType === 'file' && typeof value === 'object')
            return 'Файл в Bitrix24 Диск';
        if (Array.isArray(value))
            return value.join(', ');
        if (typeof value === 'object')
            return JSON.stringify(value);
        return value;
    }
    async loadStatusLabels(portalUrl) {
        const lifecycles = await this.dependencies.database
            .select({ code: registryLifecycles.code, config: registryLifecycles.config })
            .from(registryLifecycles)
            .where(eq(registryLifecycles.portalUrl, portalUrl));
        const labels = new Map();
        for (const lifecycle of lifecycles) {
            for (const state of lifecycle.config.states) {
                labels.set(`${lifecycle.code}:${state.code}`, state.label);
            }
        }
        return labels;
    }
    async loadResponsibleNames(context) {
        try {
            const users = await listBitrixUsers(context, this.dependencies.bitrix);
            return new Map(users.map((user) => [user.id, user.name]));
        }
        catch {
            return new Map();
        }
    }
    excelDate(value) {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
        if (!match)
            return value;
        return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    }
}
//# sourceMappingURL=documents-export.service.js.map