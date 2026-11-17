import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

interface VerifiedRegistryIdentity {source?:string;portalUrl?:string;userId?:number}
/** Called only after the Registry's existing authenticated policy middleware. */
export function registryHelpMetadata(context:VerifiedRegistryIdentity,visit:string,keyHex:string|undefined){
 if(context.source!=='bitrix'||!Number.isSafeInteger(context.userId)||context.userId!<=0||!context.portalUrl||!keyHex||!/^[a-f0-9]{64}$/.test(keyHex))return {};
 let portal:string;
 try{const url=new URL(context.portalUrl);if(url.protocol!=='https:'||url.username||url.password)return {};portal=url.origin;}catch{return {};}
 const scope=['registry-help/v1','navrotskyru.reestr_dokumentov',portal,String(context.userId)];
 const digest=(label:string,values:string[])=>createHmac('sha256',Buffer.from(keyHex,'hex')).update(JSON.stringify([label,...values])).digest('base64url');
 return {helpPreferenceScope:digest('scope',scope),helpVisitId:digest('visit',[...scope,visit.slice(0,4096)])};
}

/** Sliding UI session used only after the Registry's existing policy authorization. */
export function registryHelpSessionMetadata(context:VerifiedRegistryIdentity,visit:string,keyHex:string|undefined,marker:unknown,nowMs=Date.now()){
 const identity=registryHelpMetadata(context,visit,keyHex);
 if(!identity.helpPreferenceScope||!keyHex)return {metadata:identity,cookie:undefined};
 const key=Buffer.from(keyHex,'hex'),sign=(seed:string,issued:string)=>createHmac('sha256',key).update(JSON.stringify(['registry-help-session/v1',identity.helpPreferenceScope,seed,issued])).digest('base64url');
 let seed=randomBytes(32).toString('base64url');
 if(typeof marker==='string'&&/^[A-Za-z0-9_-]{43}\.\d{1,15}\.[A-Za-z0-9_-]{43}$/.test(marker)){
  const [candidate,issued,signature]=marker.split('.');const age=nowMs-Number(issued);
  if(age>=0&&age<1800000&&timingSafeEqual(Buffer.from(signature!),Buffer.from(sign(candidate!,issued!))))seed=candidate!;
 }
 const issued=String(nowMs);
 return {metadata:registryHelpMetadata(context,seed,keyHex),cookie:seed+'.'+issued+'.'+sign(seed,issued)};
}
