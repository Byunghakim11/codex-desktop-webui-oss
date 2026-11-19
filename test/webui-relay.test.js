import test from 'node:test';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
import {createAccessAssertionVerifier} from '../cloudflare/verify-access-assertion.js';
const module=await import('../cloudflare/webui-relay.js').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
const PUBLIC='https://webui.example.invalid',ORIGIN='https://origin.example.invalid',ISSUER='https://team-example.cloudflareaccess.com',AUD='test-audience',OWNER='owner@example.invalid',NOW=1800000000000;
const pair=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk={...await webcrypto.subtle.exportKey('jwk',pair.publicKey),kid:'test-key'};
async function assertion(email=OWNER){const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),parts=b64({alg:'RS256',kid:'test-key'})+'.'+b64({iss:ISSUER,aud:[AUD],sub:'test-subject',email,exp:NOW/1000+300});return parts+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,Buffer.from(parts))).toString('base64url');}
function fixture(options={}){assert.equal(typeof module.createWebuiRelay,'function');return module.createWebuiRelay({publicOrigin:PUBLIC,origin:ORIGIN,ownerEmail:OWNER,verifyAssertion:createAccessAssertionVerifier({issuer:ISSUER,audience:AUD,ownerEmail:OWNER,seedJwks:{keys:[jwk]},seedFetchedAt:NOW,now:()=>NOW,cryptoImpl:webcrypto}),fetchOrigin:async()=>new Response('owner-data'),...options});}
const native={access:{getIdentity:async()=>({email:OWNER})}};
test('missing ctx.access still requires the configured issuer signature, app and owner',async()=>{
 let calls=0;const relay=fixture({fetchOrigin:async r=>{calls++;assert.equal(r.headers.has('cf-access-jwt-assertion'),true);return new Response('owner-data');}});
 const response=await relay(new Request(PUBLIC+'/app.js',{headers:{'cf-access-jwt-assertion':await assertion()}}),{});
 assert.equal(response.status,200);assert.equal(calls,1);assert.equal(await response.text(),'owner-data');assert.equal(response.headers.get('x-codex-gateway-auth'),'verified-assertion');
});
test('spoofed email headers and unsigned assertions are denied without contacting the origin',async()=>{
 let calls=0;const relay=fixture({fetchOrigin:async()=>{calls++;return new Response('should never happen');}});
 for(const header of [undefined,'a.b.c',await assertion('other@example.invalid')]){
  const request=new Request(PUBLIC+'/app.js',{headers:{'cf-access-authenticated-user-email':OWNER,...(header?{'cf-access-jwt-assertion':header}:{})}}),response=await relay(request,{});
  assert.equal(response.status,403);assert.equal(response.headers.get('x-codex-gateway-error'),'GATEWAY_ASSERTION_INVALID');
 }
 assert.equal(calls,0);
});
test('an explicit different native identity is denied even with an owner-signed header',async()=>{
 let calls=0;const relay=fixture({fetchOrigin:async()=>{calls++;return new Response('no');}}),response=await relay(new Request(PUBLIC+'/',{headers:{'cf-access-jwt-assertion':await assertion()}}),{access:{getIdentity:async()=>({email:'other@example.invalid'})}});
 assert.equal(response.status,403);assert.equal(calls,0);assert.equal(response.headers.get('x-codex-gateway-error'),'GATEWAY_ACCESS_DENIED');
});
test('native identity lookup failures keep their denial rather than trusting raw identity headers',async()=>{
 const relay=fixture(),response=await relay(new Request(PUBLIC+'/',{headers:{'cf-access-authenticated-user-email':OWNER}}),{access:{getIdentity:async()=>{throw Error('private-info');}}});
 assert.equal(response.status,403);assert.equal(response.headers.get('x-codex-gateway-error'),'GATEWAY_IDENTITY_UNAVAILABLE');assert.doesNotMatch(await response.text(),/private-info/);
});
test('concurrent missing-context module requests all use real signature verification',async()=>{
 let calls=0;const relay=fixture({fetchOrigin:async()=>{calls++;return new Response('module');}}),signed=await assertion();
 const responses=await Promise.all(Array.from({length:40},(_,i)=>relay(new Request(PUBLIC+'/module-'+i+'.js',{headers:{'cf-access-jwt-assertion':signed}}),{})));
 assert.equal(calls,40);assert.equal(responses.every(r=>r.status===200&&r.headers.get('x-codex-gateway-auth')==='verified-assertion'),true);
});
test('public key service unavailability fails closed with typed503',async()=>{
 let calls=0;const relay=fixture({verifyAssertion:async()=>{throw Object.assign(Error('private'),{code:'ACCESS_KEYS_UNAVAILABLE'});},fetchOrigin:async()=>{calls++;return new Response('no');}});
 const response=await relay(new Request(PUBLIC+'/app.js'),{});assert.equal(response.status,503);assert.equal(calls,0);assert.equal(response.headers.get('x-codex-gateway-error'),'GATEWAY_KEY_SERVICE_UNAVAILABLE');
});
test('native authenticated forwarding keeps cookies and strips caller service credentials',async()=>{
 const relay=fixture({fetchOrigin:async(request,options)=>{assert.equal(new URL(request.url).origin,ORIGIN);assert.equal(options.redirect,'manual');assert.equal(request.headers.get('cookie'),'synthetic=1');for(const name of ['authorization','cf-access-client-id','cf-access-client-secret'])assert.equal(request.headers.has(name),false);return new Response('ok');}});
 const response=await relay(new Request(PUBLIC+'/app.js',{headers:{cookie:'synthetic=1',authorization:'Bearer synthetic','cf-access-client-id':'synthetic','cf-access-client-secret':'synthetic'}}),native);assert.equal(response.status,200);assert.equal(response.headers.get('x-codex-gateway-auth'),'native');
});
test('both authentication paths preserve the original101 WebSocket object',async()=>{
 const upgrade={status:101,webSocket:{synthetic:true}},relay=fixture({fetchOrigin:async()=>upgrade});assert.equal(await relay(new Request(PUBLIC+'/ws'),native),upgrade);assert.equal(await relay(new Request(PUBLIC+'/ws',{headers:{'cf-access-jwt-assertion':await assertion()}}),{}),upgrade);
});
test('client paths cannot select a different upstream host and external redirects are blocked',async()=>{
 const relay=fixture({fetchOrigin:async request=>{assert.equal(new URL(request.url).origin,ORIGIN);return new Response('ok');}});assert.equal((await relay(new Request(PUBLIC+'//foreign.example.invalid/path?url=https://foreign.example.invalid'),native)).status,200);
 const redirect=fixture({fetchOrigin:async()=>new Response(null,{status:302,headers:{location:'https://foreign.example.invalid/'}})});assert.equal((await redirect(new Request(PUBLIC+'/'),native)).status,502);
});
