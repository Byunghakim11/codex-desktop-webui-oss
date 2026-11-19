// Fixed-destination relay. The Access policy and origin verifier remain separate
// gates. Missing platform context never authorizes an unverified request.
function exactOrigin(value){try{const url=new URL(value);return url.protocol==='https:'&&url.origin===value&&!url.username&&!url.password;}catch{return false;}}
export function createWebuiRelay({publicOrigin,origin,ownerEmail,verifyAssertion,fetchOrigin=globalThis.fetch,onEvent=()=>{}}={}){
 const owner=String(ownerEmail||'').trim().toLowerCase();
 if(!exactOrigin(publicOrigin)||!exactOrigin(origin)||!owner.includes('@')||typeof verifyAssertion!=='function'||typeof fetchOrigin!=='function')throw new Error('INVALID_RELAY_CONFIGURATION');
 function emit(code,status){try{onEvent({event:'relay-denied',code,status});}catch{/* Diagnostics cannot change authorization. */}}
 function blocked(message,code,status=403){emit(code,status);return new Response(message,{status,headers:{'content-type':'text/plain; charset=utf-8','cache-control':'no-store','x-codex-gateway':'assertion-1','x-codex-gateway-error':code}});}
 async function gateway(request,ctx){
  const incoming=new URL(request.url);
  if(incoming.protocol!=='https:'||incoming.origin!==publicOrigin)return blocked('Unknown gateway host.','GATEWAY_HOST_DENIED');
  let identity,auth='native';
  if(!ctx?.access||typeof ctx.access.getIdentity!=='function'){
   try{identity=await verifyAssertion(request.headers.get('cf-access-jwt-assertion'));auth='verified-assertion';}
   catch(error){return error?.code==='ACCESS_KEYS_UNAVAILABLE'?blocked('Access verification temporarily unavailable.','GATEWAY_KEY_SERVICE_UNAVAILABLE',503):blocked('Cloudflare Access authentication required.','GATEWAY_ASSERTION_INVALID');}
  }else{
   try{identity=await ctx.access.getIdentity();}catch{return blocked('Unable to validate Access identity.','GATEWAY_IDENTITY_UNAVAILABLE');}
  }
  if(!String(identity?.email||'').trim())return blocked('Access denied.','GATEWAY_IDENTITY_MISSING');
  if(String(identity.email).trim().toLowerCase()!==owner)return blocked('Access denied.','GATEWAY_ACCESS_DENIED');

  if(incoming.pathname==='/_gateway/resources'&&request.method==='GET'){
   const checks=await Promise.all(['/i18n.js','/vendor/purify.min.js','/vendor/markdown-it.min.js','/app.js'].map(async resource=>{
    const started=Date.now(),result=await gateway(new Request(new URL(resource,incoming),request),ctx),buffer=await result.arrayBuffer();
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',buffer));
    return {resource,status:result.status,type:result.headers.get('content-type'),bytes:buffer.byteLength,sha256:Array.from(digest,byte=>byte.toString(16).padStart(2,'0')).join(''),elapsedMs:Date.now()-started,gatewayError:new TextDecoder().decode(buffer).includes('Bad gateway')};
   }));
   return new Response(JSON.stringify({checks}),{headers:{'content-type':'application/json','cache-control':'private, no-store','x-codex-gateway':'assertion-1','x-codex-gateway-auth':auth}});
  }
  const target=new URL(origin);target.pathname=incoming.pathname;target.search=incoming.search;
  const forwarded=new Request(target,request);forwarded.headers.set('host',target.host);
  for(const name of ['cf-access-client-id','cf-access-client-secret','authorization'])forwarded.headers.delete(name);
  let response;try{response=await fetchOrigin(forwarded,{redirect:'manual'});}catch{return blocked('Origin temporarily unavailable.','GATEWAY_ORIGIN_UNAVAILABLE',502);}
  if(response.status===101)return response;
  const headers=new Headers(response.headers),location=headers.get('location');
  if(location){const redirect=new URL(location,target);if(redirect.origin!==origin)return blocked('Upstream authentication failed. Refresh your Access session.','GATEWAY_UPSTREAM_AUTH',502);redirect.protocol=incoming.protocol;redirect.host=incoming.host;headers.set('location',redirect.href);}
  headers.set('cache-control','private, no-store');headers.set('x-codex-gateway','assertion-1');headers.set('x-codex-gateway-auth',auth);
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
 }
 return gateway;
}
