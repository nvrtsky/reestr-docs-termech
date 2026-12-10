import {createRequire} from 'node:module';import fs from 'node:fs/promises';import http from 'node:http';import path from 'node:path';import assert from 'node:assert/strict';
import {registryOnboardingPayload} from './registry-feedback-fixture.mjs';
const require=createRequire(import.meta.url),{chromium}=require(process.env.PLAYWRIGHT_MODULE || '/private/tmp/termech-qa-20261210/node_modules/playwright');
const root=process.cwd(),out=root+'/docs/evidence/columns-anchor-20261210';await fs.mkdir(out,{recursive:true});
const server=http.createServer(async(req,res)=>{try{const file=path.join(root,'frontend/public',new URL(req.url,'http://localhost').pathname);res.setHeader('content-type',file.endsWith('.js')?'text/javascript':file.endsWith('.html')?'text/html':'application/octet-stream');res.end(await fs.readFile(file));}catch{res.statusCode=404;res.end();}});await new Promise(r=>server.listen(4187,'127.0.0.1',r));
const browser=await chromium.launch({channel:'chrome',headless:true}),page=await browser.newPage({viewport:{width:1600,height:950}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
await page.route('**/api/v1/**',r=>{const json=registryOnboardingPayload(r.request().url());if(new URL(r.request().url()).pathname.endsWith('/documents'))json.items=json.items.map((d,i)=>({...d,comment:i===0?'Тестовый комментарий\nВторая строка':''}));return r.fulfill({json});});
await page.route('**/legacy/index.html*',async r=>r.fulfill({contentType:'text/html',body:(await fs.readFile('deploy/production/overlays/comments-20261204/index.html','utf8')).replace('  componentDidMount() {','  componentDidMount() { window.testApp=this;')}));
try{
 await page.goto('http://127.0.0.1:4187/legacy/index.html');await page.waitForFunction(()=>window.testApp?.state.registryReady);
 const result=await page.evaluate(()=>{const a=window.testApp;a.setState({cols:{...a.state.cols,comment:true}});a.persistColumnPreferences(a.state.cols);const defaults=a.loadColumnPreferences();a.applySavedView({id:'test',filters:{},columns:['comment','responsible']});return {saved:defaults.comment,view:a.state.cols.comment,grid:a.gridColsStr(),controls:a.registryControls([]).columnToggles.map(c=>c.label)};});
 assert.equal(result.saved,true);assert.equal(result.view,true);assert.ok(result.controls.includes('Комментарии'));assert.match(result.grid,/minmax\(200px,1fr\)/);
 await page.evaluate(()=>{const a=window.testApp;const rows=a.state.documents||a.state.rows;window.testStateKeys=Object.keys(a.state);if(rows?.length){rows[0].comment='Тестовый комментарий\nВторая строка';a.setState({documents:rows,cols:{...a.state.cols,comment:true}});}a.setState({colsOpen:false});});

 await page.evaluate(()=>{const a=window.testApp;const original=a.availableDynamicFields.bind(a);a.availableDynamicFields=()=>[...original(),...Array.from({length:60},(_,i)=>({key:'qa'+i,label:i===0?'Очень длинное название дополнительного поля для проверки одинакового размера галочек':'Дополнительное поле '+i,dataType:'string'}))];a.setState({colsOpen:false});});
 for(const [width,height,columns] of [[1440,800,3],[640,500,2],[360,450,1]]){
  await page.setViewportSize({width,height});
  await page.locator('.registry-columns-trigger').click();
  const dialog=page.getByRole('dialog',{name:'Колонки реестра'});await dialog.waitFor();
  const bounds=await dialog.boundingBox();
  const trigger=await page.locator('.registry-columns-trigger').boundingBox();
  assert.ok(Math.abs(bounds.y-trigger.y-trigger.height-8)<2 || Math.abs(bounds.y+bounds.height-trigger.y+8)<2,'Chooser must open beside its trigger');
  assert.ok((await page.locator('.registry-column-check').evaluateAll(nodes=>nodes.map(e=>{const r=e.getBoundingClientRect();return [r.width,r.height]}))).every(([w,h])=>w===16&&h===16),'All checkboxes must be 16 by 16');assert.ok(bounds.x>=0&&bounds.y>=0&&bounds.x+bounds.width<=width&&bounds.y+bounds.height<=height);
  const grid=page.locator('.registry-columns-grid');
  assert.equal(await grid.evaluate(e=>getComputedStyle(e).gridTemplateColumns.split(' ').length),columns);
  assert.ok(await grid.evaluate(e=>e.scrollHeight>e.clientHeight));
  const last=dialog.getByRole('checkbox').last();await last.focus();await page.keyboard.press('Space');await page.screenshot({path:out+'/columns-'+width+'.png'});
  assert.equal(await last.getAttribute('aria-checked'),'true');await last.press('Space');
  await page.getByRole('button',{name:'Закрыть выбор колонок'}).click();
 }
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({status:'pass',...result,errors}));
}finally{await browser.close();await new Promise(r=>server.close(r));}
