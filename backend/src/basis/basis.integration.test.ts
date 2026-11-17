import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import express from 'express';
import postgres from 'postgres';
import {drizzle} from 'drizzle-orm/postgres-js';
import {migrate} from 'drizzle-orm/postgres-js/migrator';
import * as schema from '../db/schema/index.js';
import {createBasisIntegrationRouter,createBasisRouter,integrationKeyMatches} from './basis.router.js';
import type {BitrixApiClient} from '../bitrix/bitrix-client.js';
import type {AppConfig} from '../config.js';
import {ApiError} from '../http/api-error.js';
test('integration keys reject empty and incorrect credentials',()=>{assert.equal(integrationKeyMatches('',''),false);assert.equal(integrationKeyMatches('x'.repeat(32),'x'.repeat(32)),true);assert.equal(integrationKeyMatches('x'.repeat(31),'x'.repeat(32)),false);});
test('registry basis: migrations, search dates, portal/role access, monotonic links and accessible invoices',{skip:!process.env.TEST_DATABASE_URL},async()=>{
 const name='registry_basis_'+randomUUID().replace(/-/g,''),admin=postgres(process.env.TEST_DATABASE_URL!);
 await admin.unsafe(`CREATE DATABASE ${name}`);const url=new URL(process.env.TEST_DATABASE_URL!);url.pathname='/'+name;
 const client=postgres(url.toString()),db=drizzle(client,{schema});
 const portal='https://example.bitrix24.ru',secret='x'.repeat(32),docId=randomUUID();
 let server:ReturnType<ReturnType<typeof express>['listen']>|undefined;
 try{
  await migrate(db,{migrationsFolder:'drizzle'});
  const [section]=await db.insert(schema.registrySections).values({portalUrl:portal,code:'client',name:'Клиентские'}).returning();
  const [type]=await db.insert(schema.registryDocumentTypes).values({portalUrl:portal,sectionId:section.id,code:'contract',name:'Договор'}).returning();
  await db.insert(schema.registryRolePolicies).values({portalUrl:portal,roleCode:'admin',roleName:'Admin',visibleSectionCodes:['client'],hiddenFields:[],permissions:{create:true,editOwn:true,editAny:true,transitionOwn:true,transitionAny:true,softDelete:true,restore:true,export:true,administer:true}});
  await db.insert(schema.registryRolePolicies).values({portalUrl:portal,roleCode:'hidden',roleName:'Hidden',visibleSectionCodes:[],hiddenFields:[],permissions:{create:false,editOwn:false,editAny:false,transitionOwn:false,transitionAny:false,softDelete:false,restore:false,export:false,administer:false}});
  await db.insert(schema.registryDocuments).values({id:docId,portalUrl:portal,sectionId:section.id,typeId:type.id,title:'Поставка оборудования',number:null,documentDate:'2026-11-17',status:'active',responsibleId:1,createdBy:1});
  const bitrix={normalizeDomain:(v:string)=>{if(v!=='example.bitrix24.ru')throw new ApiError(403,'denied','Другой портал');return v;},call:async(_domain:string,_token:string,method:string,params:{id:string})=>{
   if(params.id==='2')throw new ApiError(502,'bitrix_request_failed','Rejected',{bitrixCode:'ACCESS_DENIED'});
   if(method==='crm.item.get')return {item:{id:Number(params.id),accountNumber:'26-157'}};
   return {ID:params.id,TITLE:'Тестовая сделка'};
  }} as unknown as BitrixApiClient;
  const app=express();app.use(express.json());app.use('/integration',createBasisIntegrationRouter(db,{KP_BASIS_INTEGRATION_KEY:secret} as AppConfig,bitrix));
  app.use((req,_res,next)=>{req.registryContext={portalUrl:portal,userId:1,roleCode:req.header('x-test-role')||'admin',source:'bitrix',bitrix:{domain:'example.bitrix24.ru',accessToken:'test'}};next();});
  app.use(createBasisRouter(db,bitrix));app.use((error:ApiError,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(error.status||500).json({error:error.message}));
  server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server!.once('listening',r));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const search=await fetch(base+'/basis/search?search=17.11.2026');assert.equal(search.status,200);assert.equal((await search.json()).items[0].id,docId);
  assert.equal((await (await fetch(base+'/basis/search?search=Поставка')).json()).items.length,1);
  assert.equal((await (await fetch(base+'/basis/search',{headers:{'x-test-role':'hidden'}})).json()).items.length,0);
  const body={portal:'example.bitrix24.ru',groupId:'quote:q',revision:2,documentId:docId,quoteId:'q',dealId:'10',invoiceIds:['1','2']};
  const put=(data:unknown,key=secret)=>fetch(base+'/integration/basis-links',{method:'PUT',headers:{'content-type':'application/json','x-kp-integration-key':key},body:JSON.stringify(data)});
  assert.equal((await put(body,'bad')).status,401);assert.equal((await put({...body,portal:'other.bitrix24.ru'})).status,403);assert.equal((await put(body)).status,200);
  await put({...body,revision:1,documentId:null});let links=await (await fetch(base+`/documents/${docId}/basis-links`)).json();assert.equal(links.items.length,2);assert.equal(links.items[0].id,'1');assert.ok(!links.items.some((i:{id:string})=>i.id==='2'));
  await put({...body,revision:3,documentId:null});links=await (await fetch(base+`/documents/${docId}/basis-links`)).json();assert.equal(links.items.length,0);
 }finally{if(server)await new Promise<void>(r=>server!.close(()=>r()));await client.end();await admin.unsafe(`DROP DATABASE ${name}`);await admin.end();}
});

test('delegated searches require server key, configured portal and exact KP OAuth application',async()=>{
 const {createBasisDelegateGuard}=await import('./basis.router.js');let calls=0,applicationId=52;
 const config={KP_BASIS_INTEGRATION_KEY:'x'.repeat(32),KP_BASIS_APP_ID:'52',KP_BASIS_PORTAL:'example.bitrix24.ru'} as AppConfig;
 const bitrix={normalizeDomain:(v:string)=>v,call:async(_domain:string,token:string)=>{calls++;assert.equal(token,'user-oauth-token');return {ID:applicationId};}} as unknown as BitrixApiClient;
 const app=express();app.use(createBasisDelegateGuard(config,bitrix));app.get('/',(req,res)=>res.json({authorization:req.header('authorization')}));
 app.use((e:ApiError,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(e.status||500).json({error:e.code}));
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));const url=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const headers={'x-kp-integration-key':'x'.repeat(32),'x-bitrix-domain':'example.bitrix24.ru',authorization:'Bearer user-oauth-token'};
 try{
  assert.equal((await fetch(url)).status,401);assert.equal(calls,0);
  assert.equal((await fetch(url,{headers:{...headers,'x-bitrix-domain':'other.bitrix24.ru'}})).status,403);assert.equal(calls,0);
  applicationId=50;assert.equal((await fetch(url,{headers})).status,403);
  applicationId=52;const response=await fetch(url,{headers});assert.equal(response.status,200);assert.equal((await response.json()).authorization,headers.authorization);
  config.KP_BASIS_APP_ID=undefined;assert.equal((await fetch(url,{headers})).status,503);
 }finally{await new Promise<void>(r=>server.close(()=>r()));}
});
