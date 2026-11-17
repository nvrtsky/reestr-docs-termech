/** Only a document UUID crosses the frame boundary; never forward OAuth parameters. */
export function registryDeepLink(search:string,options:unknown):string|null {
  const uuid=(value:unknown)=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)?value:null;
  const direct=uuid(new URLSearchParams(search).get('document'));if(direct)return direct;
  let parsed=options;if(typeof parsed==='string'){try{parsed=JSON.parse(parsed);}catch{return null;}}
  if(!parsed||typeof parsed!=='object')return null;
  const fields=parsed as Record<string,unknown>,explicit=uuid(fields.document);if(explicit)return explicit;
  if(typeof fields.URI==='string'){try{return uuid(new URL(fields.URI,'https://portal.invalid').searchParams.get('document'));}catch{return null;}}
  return null;
}
