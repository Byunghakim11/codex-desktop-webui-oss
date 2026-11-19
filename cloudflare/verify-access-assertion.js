// Portable Cloudflare Access verification for authenticated requests which do
// not receive ctx.access (for example, an intervening router Worker). No keys,
// tokens, deployment domains or account identities are stored in this module.
const invalid=()=>Object.assign(new Error('ACCESS_ASSERTION_INVALID'),{code:'ACCESS_ASSERTION_INVALID',status:403});
const unavailable=()=>Object.assign(new Error('ACCESS_KEYS_UNAVAILABLE'),{code:'ACCESS_KEYS_UNAVAILABLE',status:503});
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const b64=/^[A-Za-z0-9_-]+$/;
function decode(value){
 if(typeof value!=='string'||!b64.test(value)||value.length%4===1)throw invalid();
 try{return Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));}catch{throw invalid();}
}
function jsonPart(value){try{const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(decode(value)));if(!object(parsed))throw invalid();return parsed;}catch{throw invalid();}}
function keySet(value){
 if(!object(value)||!Array.isArray(value.keys)||!value.keys.length||value.keys.length>16)throw unavailable();
 const keys=new Map();
 for(const key of value.keys){
  if(!object(key)||key.kty!=='RSA'||(key.alg!==undefined&&key.alg!=='RS256')||(key.use!==undefined&&key.use!=='sig')||typeof key.kid!=='string'||!b64.test(key.kid)||key.kid.length>256||keys.has(key.kid)||['d','p','q','dp','dq','qi'].some(name=>Object.hasOwn(key,name)))throw unavailable();
  const n=decode(key.n),e=decode(key.e);if(n.length<256||n.length>512||e.length>8)throw unavailable();
  keys.set(key.kid,{kty:'RSA',n:key.n,e:key.e,alg:'RS256',ext:true});
 }
 return keys;
}
function cancelBody(response){try{void response.body?.cancel().catch(()=>{});}catch{/* Cancellation is best effort. */}}
async function keyResponse(response,signal){
 if(signal.aborted){cancelBody(response);throw unavailable();}
 if(!response.ok||Number(response.headers.get('content-length'))>65536||!response.body?.getReader){cancelBody(response);throw unavailable();}
 const reader=response.body.getReader(),parts=[];let total=0,complete=false;
 const abort=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener('abort',abort,{once:true});
 try{
  for(;;){if(signal.aborted)throw unavailable();const next=await reader.read();if(signal.aborted)throw unavailable();if(next.done){complete=true;break;}total+=next.value.byteLength;if(total>65536)throw unavailable();parts.push(next.value);}
  const bytes=new Uint8Array(total);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.byteLength;}
  return keySet(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
 }finally{signal.removeEventListener('abort',abort);if(!complete)void reader.cancel().catch(()=>{});reader.releaseLock();}
}

export function createAccessAssertionVerifier({issuer,audience,ownerEmail,seedJwks,seedFetchedAt=0,now=Date.now,fetchImpl=globalThis.fetch,cryptoImpl=globalThis.crypto,timeoutMs=5000,cacheTtlMs=300000}={}){
 const owner=String(ownerEmail||'').trim().toLowerCase();
 if(typeof issuer!=='string'||!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)||typeof audience!=='string'||!audience||audience.length>256||!owner||owner.length>254||!owner.includes('@')||typeof now!=='function'||typeof fetchImpl!=='function'||!cryptoImpl?.subtle)throw new Error('INVALID_ACCESS_VERIFIER_CONFIG');
 const deadlineMs=Math.max(1,Math.min(5000,Number(timeoutMs)||5000)),ttlMs=Math.max(30000,Math.min(300000,Number(cacheTtlMs)||300000));
 let keys=seedJwks?keySet(seedJwks):new Map(),expiresAt=Number.isFinite(seedFetchedAt)?seedFetchedAt+ttlMs:0,refreshPromise=null,nextRefreshAt=0,nextRequiredRefreshAt=0;
 const imported=new Map();
 async function refresh(required=false){
  if(refreshPromise)return refreshPromise;
  if(now()<(required?nextRequiredRefreshAt:nextRefreshAt))throw unavailable();
  if(required)nextRequiredRefreshAt=now()+30000;else nextRefreshAt=now()+30000;
  const controller=new AbortController();let timer;
  const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(unavailable());},deadlineMs);});
  // Workerd supports follow/manual, not redirect:error or Request.credentials.
  // A fresh server-side request carries only these headers; redirects are
  // rejected by keyResponse's non-2xx check without forwarding any credentials.
  const operation=(async()=>keyResponse(await fetchImpl(issuer+'/cdn-cgi/access/certs',{method:'GET',headers:{accept:'application/json'},redirect:'manual',signal:controller.signal}),controller.signal))();
  refreshPromise=(async()=>{
   try{const fresh=await Promise.race([operation,deadline]);if(controller.signal.aborted)throw unavailable();keys=fresh;imported.clear();expiresAt=now()+ttlMs;nextRefreshAt=now()+30000;nextRequiredRefreshAt=0;}
   catch{throw unavailable();}
   finally{clearTimeout(timer);controller.abort();refreshPromise=null;}
  })();
  return refreshPromise;
 }
 async function signingKey(kid){
  if(now()>=expiresAt||!keys.size)await refresh(true);
  if(!keys.has(kid)){if(refreshPromise)await refreshPromise;else if(now()>=nextRefreshAt)await refresh();}
  const jwk=keys.get(kid);if(!jwk)throw invalid();
  let pending=imported.get(kid);
  if(!pending){pending=cryptoImpl.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);imported.set(kid,pending);}
  try{const key=await pending;if(key.algorithm.modulusLength<2048||key.algorithm.modulusLength>4096)throw unavailable();return key;}catch{imported.delete(kid);throw unavailable();}
 }
 return async assertion=>{
  if(typeof assertion!=='string'||!assertion||assertion.length>16384)throw invalid();
  const parts=assertion.split('.');if(parts.length!==3||parts.some(part=>!part||!b64.test(part)))throw invalid();
  const header=jsonPart(parts[0]),payload=jsonPart(parts[1]);
  if(header.alg!=='RS256'||typeof header.kid!=='string'||!b64.test(header.kid)||header.kid.length>256||(header.crit!==undefined&&(!Array.isArray(header.crit)||header.crit.length)))throw invalid();
  const signature=decode(parts[2]);if(signature.byteLength<256||signature.byteLength>512)throw invalid();
  const key=await signingKey(header.kid);let valid=false;
  try{valid=await cryptoImpl.subtle.verify('RSASSA-PKCS1-v1_5',key,signature,new TextEncoder().encode(parts[0]+'.'+parts[1]));}catch{throw invalid();}
  if(!valid)throw invalid();
  const second=Math.floor(now()/1000),audiences=Array.isArray(payload.aud)?payload.aud:[payload.aud];
  if(payload.iss!==issuer||audiences.length>16||!audiences.every(x=>typeof x==='string')||!audiences.includes(audience)||!Number.isSafeInteger(payload.exp)||payload.exp<=second||(payload.nbf!==undefined&&(!Number.isSafeInteger(payload.nbf)||payload.nbf>second+60))||(payload.iat!==undefined&&(!Number.isSafeInteger(payload.iat)||payload.iat>second+60))||typeof payload.email!=='string'||payload.email.trim().toLowerCase()!==owner||typeof payload.sub!=='string'||!payload.sub||payload.sub.length>256)throw invalid();
  return {email:owner,subject:payload.sub,expiresAt:payload.exp};
 };
}
