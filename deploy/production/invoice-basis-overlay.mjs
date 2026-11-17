// Preserve the installed marketplace release; add only invoice-basis endpoints and UI.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, copyFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { registryBasisOverlay } from '../../scripts/registry-basis-overlay.mjs';
const [runtime, output] = process.argv.slice(2);
assert(runtime && output, 'Usage: node invoice-basis-overlay.mjs <runtime snapshot> <output>');
const changes = [];
const hash = value => createHash('sha256').update(value).digest('hex');
async function patch(relative, change) {
  const old = await readFile(path.join(runtime, relative), 'utf8');
  const updated = change(old);
  assert.notEqual(updated, old, relative);
  await mkdir(path.dirname(path.join(output, relative)), {recursive: true});
  await writeFile(path.join(output, relative), updated);
  changes.push({path: relative, before: hash(old), after: hash(updated)});
}
function once(source, before, after) {
  assert.equal(source.split(before).length, 2, `Overlay anchor: ${before.slice(0, 100)}`);
  return source.replace(before, after);
}
await patch('backend/dist/app.js', source => {
  source = "import { createBasisIntegrationRouter, createBasisRouter, createBasisDelegatedRouter } from './basis/basis.router.js';\n" + source;
  source = once(source, "        const registryRouter = express.Router();", "        app.use('/api/v1/integrations/kp', createBasisIntegrationRouter(database, config, bitrix));\n        const basisSessions = new BitrixSessionService(database, bitrix, {assertActive: (...args) => installations.assertActive(...args), assertApplicationAccess: async domain => {await installations.accessToken(domain);}});\n        const invalidateRegistrySessions = sessions.invalidatePortal?.bind(sessions);\n        sessions.invalidatePortal = portal => {invalidateRegistrySessions?.(portal); basisSessions.invalidatePortal(portal);};\n        app.use('/api/v1/integrations/kp/user', createBasisDelegatedRouter(database, config, bitrix, createRegistryContextMiddleware(config, basisSessions)));\n        const registryRouter = express.Router();");
  return once(source, "        registryRouter.use(createRegistryContextMiddleware(config, sessions));", "        registryRouter.use(createRegistryContextMiddleware(config, sessions));\n        registryRouter.use(createBasisRouter(database, bitrix));");
});
await patch('backend/dist/config.js', source => once(source, 'const environmentSchema = z.object({', "const environmentSchema = z.object({\n    KP_BASIS_APP_ID: z.preprocess(v => v === '' ? undefined : v, z.string().regex(/^[1-9]\\d*$/).optional()),\n    KP_BASIS_PORTAL: z.preprocess(v => v === '' ? undefined : v, z.string().regex(/^[a-z0-9.-]+$/).optional()),\n    KP_BASIS_INTEGRATION_KEY: z.preprocess(value => value === '' ? undefined : value, z.string().min(32).optional()),"));
await patch('backend/dist/documents/document-search.js', source => {
  source = once(source, "import { ilike, inArray, or }", "import { ilike, inArray, or, sql }");
  return once(source, 'return or(ilike(registryDocuments.number,', "return or(sql`to_char(${registryDocuments.documentDate}, 'DD.MM.YYYY') ILIKE ${`%${search}%`}`, sql`CAST(${registryDocuments.documentDate} AS text) ILIKE ${`%${search}%`}`, ilike(registryDocuments.number,");
});
await patch('backend/dist/documents/documents.service.js', source => once(source, "['number','title','counterparty','counterpartyName','counterpartyId']", "['number','title','documentDate','counterparty','counterpartyName','counterpartyId']"));
await patch('frontend/html/legacy/index.html', registryBasisOverlay);
await patch('frontend/html/assets/index-ze7JJeM8.js', source => once(once(source, 'const e=new URL(s);return gl(e.search)', 'const e=new URL(s,"https://portal.invalid");return gl(e.search)'), '["PLACEMENT_OPTIONS","placementOptions","options","PARAMS","params","APP_PARAMS","appParams"]', '["PLACEMENT_OPTIONS","placementOptions","options","PARAMS","params","APP_PARAMS","appParams","URI","uri"]'));
// A new URL is required because production caches JS assets as immutable.
const oldAsset = 'frontend/html/assets/index-ze7JJeM8.js';
const assetChange = changes.find(change => change.path === oldAsset);
const newAsset = `frontend/html/assets/index-basis-${assetChange.after.slice(0, 12)}.js`;
await rename(path.join(output, oldAsset), path.join(output, newAsset));
assetChange.path = newAsset;
assetChange.before = null;
await patch('frontend/html/index.html', source => once(source, '/assets/index-ze7JJeM8.js', '/' + newAsset.replace('frontend/html/', '')));
await patch('backend/drizzle/meta/_journal.json', source => {
  const journal = JSON.parse(source);
  assert.equal(journal.entries.at(-1).tag, '0017_deal_link_responsibility');
  journal.entries.push({idx: 18, version: '7', when: 1794916800000, tag: '0018_invoice_basis_links', breakpoints: true});
  return JSON.stringify(journal, null, 2) + '\n';
});
for (const [source, target] of [
  ['backend/dist/basis/basis.router.js', 'backend/dist/basis/basis.router.js'],
  ['backend/drizzle/0006_basis_links.sql', 'backend/drizzle/0018_invoice_basis_links.sql'],
]) {
  await mkdir(path.dirname(path.join(output, target)), {recursive: true});
  await copyFile(source, path.join(output, target));
  changes.push({path: target, before: null, after: hash(await readFile(source))});
}
await mkdir(output, {recursive: true});
await writeFile(path.join(output, 'changes.json'), JSON.stringify(changes, null, 2) + '\n');
console.log(`Prepared ${changes.length} targeted production changes.`);
