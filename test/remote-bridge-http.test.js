import test from 'node:test';import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {CloudflareAccessAuthenticator} from '../server/cloudflare-access.js';
import {createRemoteIdentityResolver} from '../server/remote-bridge-http.js';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048}),now=Date.now(),exp=Math.floor(now/1000)+3600;
const cfg={teamDomain:'owner.cloudflareaccess.com',audience:'parent-audience',allowedEmails:['owner@example.invalid']};
const jwk={...publicKey.export({format:'jwk'}),kid:'test-key',alg:'RS256',use:'sig'};
function assertion(changes={}){const header=Buffer.from(JSON.stringify({alg:'RS256',kid:'test-key'})).toString('base64url'),body=Buffer.from(JSON.stringify({iss:'https://owner.cloudflareaccess.com',aud:'parent-audience',sub:'owner',email:'owner@example.invalid',exp,...changes})).toString('base64url');return `${header}.${body}.${sign('RSA-SHA256',Buffer.from(`${header}.${body}`),privateKey).toString('base64url')}`;}
const request=token=>new Request('https://webui.example.invalid/_remote/',{headers:token?{'cf-access-jwt-assertion':token}:{authorization:'Bearer local-token'}});

test('remote identity uses verified parent assertion and current enabled scope, never bearer fallback',async()=>{
  let active=true;const auth=new CloudflareAccessAuthenticator(cfg,{now:()=>now,fetchImpl:async()=>new Response(JSON.stringify({keys:[jwk]}))});
  const resolve=createRemoteIdentityResolver({accessConfig:cfg,authenticator:auth,resolveActiveScope:async()=>active?{id:'owner-scope'}:null,now:()=>now});
  assert.equal(await resolve(request()),null);const token=assertion(),identity=await resolve(request(token));assert.equal(identity.scopeId,'owner-scope');assert.equal(identity.assertion,token);
  active=false;assert.equal(await resolve(request(token)),null);
  for(const bad of [{aud:'legacy-remote-audience'},{email:'other@example.invalid'},{exp:Math.floor(now/1000)-1},{sub:''}])assert.equal(await resolve(request(assertion(bad))),null);
});

test('remote verifier outage remains a retryable availability response',async()=>{
  const auth=new CloudflareAccessAuthenticator(cfg,{fetchImpl:async()=>new Response('',{status:503})});
  const resolve=createRemoteIdentityResolver({accessConfig:cfg,authenticator:auth,resolveActiveScope:async()=>({id:'owner-scope'}),now:()=>now});
  await assert.rejects(resolve(request(assertion())),error=>error.status===503&&error.code==='ACCESS_VERIFIER_UNAVAILABLE');
});
