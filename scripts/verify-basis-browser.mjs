import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';
import {registryOnboardingPayload} from './registry-feedback-fixture.mjs';
const require=createRequire(import.meta.url),{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const {createServer}=await import('../frontend/node_modules/vite/dist/node/index.js').catch(()=>import('vite'));
const out=process.env.BROWSER_EVIDENCE_DIR||'/tmp/registry-basis-browser';await fs.mkdir(out,{recursive:true});
const server=await createServer({root:path.resolve('frontend'),server:{host:'127.0.0.1',port:4194}});await server.listen();
const browser=await chromium.launch({channel:'chrome',headless:true}),page=await browser.newPage({viewport:{width:1366,height:900}}),errors=[];
page.on('pageerror',e=>errors.push(e.message));let failLinks=false;
await page.route('**/api/v1/registry/**',async route=>{
 const p=new URL(route.request().url()).pathname;
 if(p.endsWith('/basis-links'))return route.fulfill(failLinks?{status:503,json:{error:{message:'Temporary'}}}:{json:{items:[{id:'1',label:'Счёт № 26-157',url:'https://example.bitrix24.ru/crm/type/31/details/1/'},{id:'deal:10',label:'КП в сделке «Тест»',url:'https://example.bitrix24.ru/crm/deal/details/10/'}]}});
 if(p.endsWith('/documents/demo-client-101'))return route.fulfill({json:registryOnboardingPayload('https://fixture.test/api/v1/registry/documents').items[0]});
 return route.fulfill({json:registryOnboardingPayload(route.request().url())});
});
await page.route('**/legacy/index.html*',async route=>{let html=await fs.readFile(process.env.BROWSER_LEGACY_HTML||'frontend/public/legacy/index.html','utf8');html=html.replace('  componentDidMount() {','  componentDidMount() { window.__basisTest=this;');await route.fulfill({contentType:'text/html',body:html});});
try{
 await page.goto('http://127.0.0.1:4194/legacy/index.html');
 const parsed=await page.evaluate(async()=>{const {registryDeepLink}=await import('/src/registry-deep-link.ts');const id='00000000-0000-4000-8000-000000000001';return [registryDeepLink('',{URI:'/marketplace/app/20/?document='+id+'&AUTH_ID=secret'}),registryDeepLink('?document='+id,null),registryDeepLink('',{document:'invalid'})];});
 assert.deepEqual(parsed,['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',null]);await page.waitForFunction(()=>window.__basisTest?.state.registryReady);
 await page.evaluate(()=>window.__basisTest.openDocument('demo-client-101'));
 // Open the existing relations section to expose basis links in the real assembled UI.
 await page.evaluate(()=>window.__basisTest.setState({drawerRelationsOpen:true}));
 const link=page.getByRole('link',{name:'Счёт № 26-157 ↗'});await link.waitFor();assert.equal(await link.getAttribute('href'),'https://example.bitrix24.ru/crm/type/31/details/1/');
 await page.screenshot({path:out+'/registry-basis-links.png',fullPage:true});
 failLinks=true;await page.evaluate(()=>window.__basisTest.openDocument('demo-client-101'));await page.evaluate(()=>window.__basisTest.setState({drawerRelationsOpen:true}));
 await page.getByText('Не удалось загрузить связанные счета. Откройте карточку повторно.').waitFor();
 assert.equal(await page.getByRole('link',{name:'Счёт № 26-157 ↗'}).count(),0);assert.deepEqual(errors,[]);
 await fs.writeFile(out+'/report.json',JSON.stringify({passed:['deep link UUID from portal placement URI','registry reverse invoice and quote links','failed lookup does not show stale links'],errors},null,2));
}catch(error){await page.screenshot({path:out+'/failure.png',fullPage:true});await fs.writeFile(out+'/failure.json',JSON.stringify(await page.evaluate(()=>({state:window.__basisTest?.state,body:document.body.innerText})),null,2));throw error;}finally{await browser.close();await server.close();}
