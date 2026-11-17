import { timingSafeEqual } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/database.js';
import type { BitrixApiClient } from '../bitrix/bitrix-client.js';
import type { AppConfig } from '../config.js';
import { registryDocuments } from '../db/schema/index.js';
import { createDocumentsService } from '../documents/documents.service.js';
import { documentListQuerySchema } from '../documents/documents.schemas.js';
import { requireRegistryContext } from '../http/registry-context.js';
import { ApiError } from '../http/api-error.js';

export const basisLinkInput = z.object({
  portal: z.string().min(1).max(255), groupId: z.string().min(1).max(200),
  revision: z.number().int().positive(), documentId: z.string().uuid().nullable(),
  quoteId: z.string().max(200).nullable(), dealId: z.string().regex(/^[1-9]\d*$/).nullable(),
  invoiceIds: z.array(z.string().regex(/^[1-9]\d*$/)).max(1000),
});
export function integrationKeyMatches(actual: string, expected?: string) {
  if (!expected || expected.length < 32) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Mounted outside the user router: only the configured KP integration can project links. */
export function createBasisIntegrationRouter(database: Database, config: AppConfig, bitrix: BitrixApiClient) {
  const router = Router();
  router.put('/basis-links', async (request, response, next) => {
    try {
      if (!integrationKeyMatches(request.header('x-kp-integration-key') || '', config.KP_BASIS_INTEGRATION_KEY))
        throw new ApiError(401, 'integration_unauthorized', 'Недействительный ключ интеграции КП.');
      const input = basisLinkInput.parse(request.body);
      const portal = `https://${bitrix.normalizeDomain(input.portal)}`;
      if (input.documentId) {
        const [document] = await database.select({ id: registryDocuments.id }).from(registryDocuments).where(and(
          eq(registryDocuments.id, input.documentId), eq(registryDocuments.portalUrl, portal),
          isNull(registryDocuments.deletedAt), ne(registryDocuments.status, 'archived'),
        )).limit(1);
        if (!document) throw new ApiError(404, 'document_not_found', 'Документ основания удалён или недоступен.');
      }
      await database.execute(sql`INSERT INTO registry_basis_groups(portal_url, group_id, revision, document_id, quote_id, deal_id, invoice_ids)
        VALUES (${portal},${input.groupId},${input.revision},${input.documentId}::uuid,${input.quoteId},${input.dealId},${JSON.stringify([...new Set(input.invoiceIds)])}::jsonb)
        ON CONFLICT (portal_url,group_id) DO UPDATE SET revision=EXCLUDED.revision,document_id=EXCLUDED.document_id,
        quote_id=EXCLUDED.quote_id,deal_id=EXCLUDED.deal_id,invoice_ids=EXCLUDED.invoice_ids,updated_at=now()
        WHERE registry_basis_groups.revision < EXCLUDED.revision`);
      response.json({ ok: true });
    } catch (error) { next(error); }
  });
  return router;
}

export function createBasisRouter(database: Database, bitrix: BitrixApiClient) {
  const router = Router(), documents = createDocumentsService({ database, bitrix });
  router.get('/basis/search', async (request, response, next) => {
    try {
      const query = documentListQuerySchema.parse({ search: request.query.search, limit: 20, offset: request.query.offset });
      const result = await documents.list(requireRegistryContext(request), query);
      response.json({ items: result.items.map(row => ({ id: row.id, title: row.title, number: row.number,
        date: row.documentDate, counterparty: row.counterpartyName })), meta: result.meta });
    } catch (error) { next(error); }
  });
  router.get('/documents/:id/basis-links', async (request, response, next) => {
    try {
      const id = z.string().uuid().parse(request.params.id), context = requireRegistryContext(request);
      await documents.getById(context, id);
      const groups = await database.execute(sql`SELECT group_id,quote_id,deal_id,invoice_ids FROM registry_basis_groups
        WHERE portal_url=${context.portalUrl} AND document_id=${id}::uuid ORDER BY group_id`);
      const items: { id: string; label: string; url: string }[] = [];
      if (context.bitrix) for (const group of groups) {
        for (const invoiceId of group.invoice_ids as string[]) {
          if (items.some(item => item.id === invoiceId)) continue;
          try {
            const result = await bitrix.call<{ item: { id: number; accountNumber?: string; title?: string } }>(
              context.bitrix.domain, context.bitrix.accessToken, 'crm.item.get', { entityTypeId: 31, id: invoiceId });
            if (String(result.item?.id) !== invoiceId) continue;
            items.push({ id: invoiceId, label: `Счёт № ${result.item.accountNumber || invoiceId}`,
              url: `${context.portalUrl}/crm/type/31/details/${invoiceId}/` });
          } catch (error) {
            if (error instanceof ApiError && (error.status === 403 || error.status === 404 || /ACCESS_DENIED|NOT_FOUND|NOTFOUND|ERROR_NOT_FOUND/i.test(String((error.details as {bitrixCode?:string}|undefined)?.bitrixCode||error.message)))) continue;
            throw error;
          }
        }
        if (group.deal_id && !items.some(item => item.id === `deal:${group.deal_id}`)) {
          try {
            const deal = await bitrix.call<{ ID: string; TITLE: string }>(context.bitrix.domain, context.bitrix.accessToken,
              'crm.deal.get', { id: group.deal_id });
            items.push({ id: `deal:${group.deal_id}`, label: `КП в сделке «${deal.TITLE}»`,
              url: `${context.portalUrl}/crm/deal/details/${group.deal_id}/` });
          } catch (error) {
            if (error instanceof ApiError && (error.status === 403 || error.status === 404 || /ACCESS_DENIED|NOT_FOUND|NOTFOUND|ERROR_NOT_FOUND/i.test(String((error.details as {bitrixCode?:string}|undefined)?.bitrixCode||error.message)))) continue;
            throw error;
          }
        }
      }
      response.json({ items });
    } catch (error) { next(error); }
  });
  return router;
}

/** User identity remains the KP OAuth user; the shared key authenticates only the calling server. */
export function createBasisDelegateGuard(config: AppConfig, bitrix: BitrixApiClient): RequestHandler {
  return async (request, _response, next) => {
    try {
      if (!integrationKeyMatches(request.header('x-kp-integration-key') || '', config.KP_BASIS_INTEGRATION_KEY))
        throw new ApiError(401, 'integration_unauthorized', 'Недействительный ключ интеграции КП.');
      const domain = bitrix.normalizeDomain(request.header('x-bitrix-domain') || '');
      const token = /^Bearer\s+(.{10,4096})$/i.exec(request.header('authorization') || '')?.[1];
      if (!config.KP_BASIS_APP_ID || !config.KP_BASIS_PORTAL)
        throw new ApiError(503, 'kp_application_not_configured', 'Не настроено приложение КП.');
      if (!token || domain !== config.KP_BASIS_PORTAL)
        throw new ApiError(403, 'kp_application_denied', 'Приложение КП или портал не соответствует интеграции.');
      const application = await bitrix.call<{ID: string | number}>(domain, token, 'app.info');
      if (String(application.ID) !== config.KP_BASIS_APP_ID)
        throw new ApiError(403, 'kp_application_denied', 'OAuth принадлежит другому приложению.');
      next();
    } catch (error) { next(error); }
  };
}

export function createBasisDelegatedRouter(database: Database, config: AppConfig, bitrix: BitrixApiClient, userContext: RequestHandler) {
  const router = Router();
  router.use(createBasisDelegateGuard(config, bitrix), userContext);
  router.use(createBasisRouter(database, bitrix));
  router.get('/documents/:id', async (request, response, next) => {
    try {
      const id = z.string().uuid().parse(request.params.id);
      const document = await createDocumentsService({database, bitrix}).getById(requireRegistryContext(request), id);
      response.json({id: document.id, title: document.title, number: document.number, documentDate: document.documentDate});
    } catch (error) { next(error); }
  });
  return router;
}
