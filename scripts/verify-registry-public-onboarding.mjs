import {chromium,expect} from '@playwright/test';
import {mkdir,writeFile} from 'node:fs/promises';
const evidence={mode:'actual_public_https_noauth',base:process.env.REGISTRY_PUBLIC_ONBOARDING_URL || 'https://reestr.navrotsky.ru/',sdkFaked:false,apiMocked:false,apiWrites:[],apiResponses:[],runtimeErrors:[],checks:[]};
const targetOrigin = new URL(evidence.base).origin;
if (new URL(evidence.base).hostname === '127.0.0.1') evidence.mode = 'actual_local_preserved_production_noauth';
const browser=await chromium.launch({channel:'chrome',headless:true});
const context=await browser.newContext({viewport:{width:1280,height:900}});
const page=await context.newPage();
page.on('pageerror',error=>evidence.runtimeErrors.push(error.message));
page.on('response',r=>{const url = new URL(r.url());if(url.origin===targetOrigin && url.pathname.startsWith('/api/v1/registry/'))evidence.apiResponses.push({path:url.pathname,status:r.status()})});
await page.route(`${targetOrigin}/api/v1/registry/**`,route=>{if(route.request().method()!=='GET'){evidence.apiWrites.push(route.request().method());return route.abort();}return route.continue();});
const dir=process.env.REGISTRY_PUBLIC_EVIDENCE_DIR || 'docs/evidence/onboarding-20261005/public-final';await mkdir(dir,{recursive:true});
try{
 await page.goto(evidence.base,{waitUntil:'domcontentloaded'});
 const frame=page.frameLocator('iframe.legacy-registry');
 await frame.locator('[data-registry-help-entry]').waitFor({state:'visible',timeout:30000});await frame.locator('[data-registry-help-entry]').click();
 await expect(frame.locator('[data-registry-intro-video]')).toBeVisible();
 await expect(frame.getByText('Не удалось загрузить реестр',{exact:true})).toBeVisible();
 evidence.checks.push('real production wrapper/legacy loaded and noauth denial visible');
 const video=frame.locator('[data-registry-intro-video]');evidence.inlineVideo=await video.evaluate(v=>({controls:v.controls,preload:v.preload,autoplay:v.autoplay,playsInline:v.playsInline,paused:v.paused,source:v.querySelector('source')?.src,track:v.querySelector('track')?.src,beforeDescription:!!(v.compareDocumentPosition(document.querySelector('[data-registry-intro-description]'))&Node.DOCUMENT_POSITION_FOLLOWING)}));
 await page.screenshot({path:dir+'/01-public-noauth.png'});
 await frame.locator('[data-registry-guide-start]').click();await frame.locator('[data-registry-guide-dialog]').waitFor();
 evidence.noauthGuide=await frame.locator('[data-registry-guide-dialog]').innerText();
 evidence.guideHighlight=await frame.locator('[data-registry-guide-active]').getAttribute('data-registry-guide');
 await page.screenshot({path:dir+'/02-public-guide.png'});await page.keyboard.press('Escape');await expect(frame.locator('[data-registry-guide-dialog]')).toHaveCount(0);
 evidence.checks.push('noauth guide only existing allowed help target; Escape closes safely');
 await frame.locator('[data-registry-guide="help"]').click();await frame.locator('[data-registry-help-dialog]').waitFor();
 const faq=[];for(const detail of await frame.locator('.registry-faq').all()){await detail.locator('summary').click();await detail.locator('img').scrollIntoViewIfNeeded();await expect.poll(()=>detail.locator('img').evaluate(img=>img.complete && img.naturalWidth>0)).toBe(true);faq.push(await detail.locator('img').evaluate(img=>({src:img.src,complete:img.complete,naturalWidth:img.naturalWidth})));}
 evidence.faqImages=faq;await page.screenshot({path:dir+'/03-public-faq.png'});
 await page.keyboard.press('Escape');await expect(frame.locator('[data-registry-help-dialog]')).toHaveCount(0);evidence.checks.push('actual public FAQ opens and dismisses without auth or API writes');
 await page.setViewportSize({width:375,height:812});await frame.locator('[data-registry-guide="help"]').click();const box=await frame.locator('[data-registry-help-dialog]').boundingBox();evidence.mobileHelpFits=box.x>=0&&box.x+box.width<=375;await page.screenshot({path:dir+'/04-public-mobile.png'});
 evidence.anonymousStoredPreferences=await page.evaluate(()=>[...Object.keys(localStorage),...Object.keys(sessionStorage)].filter(key=>key.startsWith('registry.help.')).length);evidence.status=evidence.anonymousStoredPreferences===0 && faq.every(x=>x.naturalWidth>0)&&evidence.apiWrites.length===0&&evidence.runtimeErrors.length===0?'passed':'partial';
}catch(e){evidence.status='failed';evidence.failure=e.message;await page.screenshot({path:dir+'/failure.png'}).catch(()=>{});}
finally{await writeFile(dir+'/browser-public.json',JSON.stringify(evidence,null,2)+'\n');await browser.close();console.log(JSON.stringify(evidence,null,2));}
