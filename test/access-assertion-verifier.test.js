import test from 'node:test';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
const module=await import('../cloudflare/verify-access-assertion.js').catch(error=>{if(error.code==='ERR_MODULE_NOT_FOUND')return {};throw error;});
const NOW=1800000000000,ISSUER='https://test-team.cloudflareaccess.com',AUD='synthetic-application',OWNER='owner@example.invalid';
const pair=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const publicKey={...await webcrypto.subtle.exportKey('jwk',pair.publicKey),kid:'key-one'};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
async function token(changes={},headerChanges={},privateKey=pair.privateKey){
 const header=encode({alg:'RS256',typ:'JWT',kid:'key-one',...headerChanges}),payload=encode({iss:ISSUER,aud:[AUD],email:OWNER,sub:'synthetic-subject',iat:NOW/1000-1,nbf:NOW/1000-1,exp:NOW/1000+300,...changes});
 const data=header+'.'+payload,signature=await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',privateKey,Buffer.from(data));return data+'.'+Buffer.from(signature).toString('base64url');
}
function verifier(overrides={}){assert.equal(typeof module.createAccessAssertionVerifier,'function','portable verifier must be implemented');return module.createAccessAssertionVerifier({issuer:ISSUER,audience:AUD,ownerEmail:OWNER,seedJwks:{keys:[publicKey]},seedFetchedAt:NOW,now:()=>NOW,cryptoImpl:webcrypto,fetchImpl:async()=>{throw Error('Unexpected external request');},...overrides});}
const invalid={code:'ACCESS_ASSERTION_INVALID',status:403};
test('a valid signed assertion grants only its configured owner and current application',async()=>{
 const verify=verifier();const value=await verify(await token({email:' OWNER@EXAMPLE.INVALID '}));assert.deepEqual(value,{email:OWNER,subject:'synthetic-subject',expiresAt:NOW/1000+300});
});
for(const [name,claims]of [
 ['other owner',{email:'other@example.invalid'}],['wrong issuer',{iss:'https://other.cloudflareaccess.com'}],['wrong audience',{aud:['other-app']}],
 ['expired',{exp:NOW/1000-1}],['exact expiry',{exp:NOW/1000}],['not yet active',{nbf:NOW/1000+61}],['future issue time',{iat:NOW/1000+61}],
 ['string expiry',{exp:String(NOW/1000+300)}],['missing subject',{sub:''}],['missing owner',{email:undefined}],
])test('rejects a signed assertion with '+name,async()=>{await assert.rejects(verifier()(await token(claims)),invalid);});
for(const [name,header]of [['unsigned algorithm',{alg:'none'}],['HMAC confusion',{alg:'HS256'}],['unsupported critical extension',{crit:['other']}],['oversized key id',{kid:'x'.repeat(300)}]])test('rejects '+name+' without a key-service call',async()=>{let calls=0;const verify=verifier({fetchImpl:async()=>{calls++;throw Error('should not fetch');}});await assert.rejects(verify(await token({},header)),invalid);assert.equal(calls,0);});
test('spoofed identity headers cannot replace a signature, and untrusted key URLs are ignored',async()=>{
 let calls=0;const verify=verifier({fetchImpl:async()=>{calls++;throw Error('forbidden');}}),signed=await token({}, {jku:'https://untrusted.example.invalid/key',x5u:'https://untrusted.example.invalid/cert'});
 assert.equal((await verify(signed)).email,OWNER);const parts=signed.split('.');parts[2]=(parts[2][0]==='A'?'B':'A')+parts[2].slice(1);await assert.rejects(verify(parts.join('.')),invalid);assert.equal(calls,0);
});
test('bounds malformed and oversized assertions before parsing or fetching',async()=>{
 const verify=verifier();for(const value of [null,'','a.b','a.b.c.d','x'.repeat(17000),'a=.b.c'])await assert.rejects(verify(value),invalid);
});
test('unknown signing-key rotation is single-flight across concurrent legitimate requests',async()=>{
 const second=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
 const rotated={...await webcrypto.subtle.exportKey('jwk',second.publicKey),kid:'key-two'};let calls=0;
 const verify=verifier({fetchImpl:async url=>{calls++;assert.equal(url,ISSUER+'/cdn-cgi/access/certs');await new Promise(resolve=>setTimeout(resolve,5));return Response.json({keys:[rotated]});}}),signed=await token({}, {kid:'key-two'},second.privateKey);
 const values=await Promise.all(Array.from({length:12},()=>verify(signed)));assert.equal(calls,1);assert.equal(values.every(x=>x.email===OWNER),true);
});
test('unknown-key misses are throttled while valid known keys remain usable',async()=>{
 let calls=0;const verify=verifier({fetchImpl:async()=>{calls++;return Response.json({keys:[publicKey]});}});
 for(let i=0;i<10;i++)await assert.rejects(verify(await token({}, {kid:'unknown-'+i})),invalid);
 assert.equal(calls,1);assert.equal((await verify(await token())).email,OWNER);
});
test('expired key caches fail closed without exposing private upstream errors',async()=>{
 const verify=verifier({seedFetchedAt:NOW-300001,fetchImpl:async()=>{throw Error('private-key-service-detail');}});
 await assert.rejects(verify(await token()),error=>error.code==='ACCESS_KEYS_UNAVAILABLE'&&error.status===503&&!error.message.includes('private'));
});

test('an optional unknown-key failure cannot delay the mandatory refresh at cache expiry',async()=>{
 let current=NOW,fail=true,calls=0;const verify=verifier({now:()=>current,fetchImpl:async()=>{calls++;if(fail)throw Error('temporary');return Response.json({keys:[publicKey]});}});
 const valid=await token({exp:NOW/1000+900});current=NOW+290000;
 await assert.rejects(verify(await token({exp:NOW/1000+900},{kid:'unknown-before-expiry'})),{code:'ACCESS_KEYS_UNAVAILABLE',status:503});
 assert.equal((await verify(valid)).email,OWNER);current=NOW+300001;fail=false;
 assert.equal((await verify(valid)).email,OWNER);assert.equal(calls,2);
});
test('the key-service deadline includes a stalled response body',async()=>{
 const verify=verifier({seedFetchedAt:NOW-300001,timeoutMs:20,fetchImpl:async()=>new Response(new ReadableStream({start(){}}))});
 await assert.rejects(verify(await token()),{code:'ACCESS_KEYS_UNAVAILABLE',status:503});
});

test('key retrieval uses Worker-supported fetch fields and never forwards caller credentials',async()=>{
 const verify=verifier({seedFetchedAt:NOW-300001,fetchImpl:async(_url,options)=>{
  if(options.redirect==='error'||Object.hasOwn(options,'credentials'))throw Error('Worker RequestInitializerDict field not implemented');
  assert.equal(options.redirect,'manual');assert.deepEqual(options.headers,{accept:'application/json'});return Response.json({keys:[publicKey]});
 }});
 assert.equal((await verify(await token())).email,OWNER);
});

test('manual key retrieval rejects redirects without following an untrusted key origin',async()=>{
 let calls=0,redirect;const verify=verifier({seedFetchedAt:NOW-300001,fetchImpl:async(_url,options)=>{calls++;redirect=options.redirect;return new Response(null,{status:302,headers:{location:'https://untrusted.example.invalid/keys'}});}});
 await assert.rejects(verify(await token()),{code:'ACCESS_KEYS_UNAVAILABLE',status:503});assert.equal(calls,1);assert.equal(redirect,'manual');
});
test('key services with oversized content, duplicate key ids or private material are rejected',async()=>{
 for(const body of [{keys:[publicKey,publicKey]},{keys:[{...publicKey,d:'private-material'}]}]){
  const verify=verifier({seedFetchedAt:NOW-300001,fetchImpl:async()=>Response.json(body)});await assert.rejects(verify(await token()),{code:'ACCESS_KEYS_UNAVAILABLE',status:503});
 }
 const verify=verifier({seedFetchedAt:NOW-300001,fetchImpl:async()=>new Response('x'.repeat(70000))});await assert.rejects(verify(await token()),{code:'ACCESS_KEYS_UNAVAILABLE',status:503});
});
test('a late ignored-abort response cannot install keys after its request deadline',async()=>{
 let finish,calls=0;const verify=verifier({seedJwks:undefined,timeoutMs:20,fetchImpl:()=>{calls++;return new Promise(resolve=>{finish=resolve;});}});
 await assert.rejects(verify(await token()),{code:'ACCESS_KEYS_UNAVAILABLE',status:503});finish(Response.json({keys:[publicKey]}));await new Promise(resolve=>setTimeout(resolve,5));
 await assert.rejects(verify(await token()),{code:'ACCESS_KEYS_UNAVAILABLE',status:503});assert.equal(calls,1);
});
