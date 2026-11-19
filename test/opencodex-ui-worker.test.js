import test from 'node:test';
import assert from 'node:assert/strict';
import {relayUiRequest} from '../cloudflare/opencodex-ui-worker.js';
const env={PUBLIC_ORIGIN:'https://dashboard.example.invalid',TUNNEL_ORIGIN:'https://origin.example.invalid'};
test('UI transport refuses missing Access, foreign host, upgrade and invalid destinations',async()=>{
  for(const request of [new Request(env.PUBLIC_ORIGIN),new Request('https://evil.example.invalid/'),new Request(env.PUBLIC_ORIGIN,{headers:{upgrade:'websocket','cf-access-jwt-assertion':'assertion'}})])assert.ok((await relayUiRequest(request,env,()=>{throw Error('must not forward');})).status>=400);
  assert.equal((await relayUiRequest(new Request(env.PUBLIC_ORIGIN),{...env,TUNNEL_ORIGIN:'http://origin.example.invalid'})).status,503);
});
test('fixed origin preserves only the scoped GUI credential and JWT; cookies and raw Authorization are stripped',async()=>{
  let forwarded;
  const result=await relayUiRequest(new Request(env.PUBLIC_ORIGIN+'/api/providers?limit=2',{headers:{'cf-access-jwt-assertion':'signed-assertion','x-opencodex-api-key':'gateway-capability','x-opencodex-gui-origin':env.PUBLIC_ORIGIN,authorization:'raw-admin-must-not-forward',cookie:'private-cookie'}}),env,async request=>{forwarded=request;return new Response('{"ok":true}',{headers:{'content-type':'application/json','set-cookie':'upstream-secret'}});});
  assert.equal(forwarded.url,'https://origin.example.invalid/api/providers?limit=2');assert.equal(forwarded.headers.get('x-opencodex-api-key'),'gateway-capability');assert.equal(forwarded.headers.get('cf-access-jwt-assertion'),'signed-assertion');assert.equal(forwarded.headers.has('authorization'),false);assert.equal(forwarded.headers.has('cookie'),false);assert.equal(result.headers.has('set-cookie'),false);
});
test('private origin authentication redirects are never followed or revealed to the company browser',async()=>{
  const result=await relayUiRequest(new Request(env.PUBLIC_ORIGIN,{headers:{'cf-access-jwt-assertion':'assertion'}}),env,async()=>new Response(null,{status:302,headers:{location:'https://origin.example.invalid/cdn-cgi/access/login'}}));
  assert.equal(result.status,401);assert.equal(result.headers.has('location'),false);
});
