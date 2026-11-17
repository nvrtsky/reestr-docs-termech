import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { registryDocuments } from './documents.js';
export const registryBasisGroups = pgTable('registry_basis_groups', {
  portalUrl: text('portal_url').notNull(), groupId: text('group_id').notNull(),
  revision: integer('revision').notNull(), documentId: uuid('document_id').references(()=>registryDocuments.id,{onDelete:'set null'}),
  quoteId: text('quote_id'), dealId: text('deal_id'), invoiceIds: jsonb('invoice_ids').$type<string[]>().notNull().default([]),
  updatedAt: timestamp('updated_at',{withTimezone:true}).notNull().defaultNow(),
},table=>[primaryKey({columns:[table.portalUrl,table.groupId]}),index('registry_basis_groups_document_idx').on(table.portalUrl,table.documentId)]);
