import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodexUiRelay } from '../server/opencodex-ui-relay.js';
const origin='https://dashboard.example.invalid';
const html='<html><head><meta name="opencodex-session-token" content="native-session-secret-value"><meta name="opencodex-session-csrf" content="native-csrf-secret-value"><meta name="opencodex-session-origin" content="http://127.0.0.1:10100"><meta name="opencodex-session-server-origin" content="http://127.0.0.1:10100"></head><body>Original OpenCodex UI</body></html>';
const owner={email:'owner@example.invalid',expiresAt:Math.floor(Date.now()/1000)+3600};
function fixture(){const calls=[];const relay=createOpenCodexUiRelay({publicOrigin:origin,authenticate:async()=>owner,fetchImpl:async(url,options)=>{calls.push({url:String(url),options});return new Response(String(url).endsWith('/')?html:'{"ok":true}',{headers:{'content-type':String(url).endsWith('/')?'text/html':'application/json'}});}});return {relay,calls};}
test('every route needs verified outer identity; inference and local-only management stay blocked',async()=>{
  const denied=createOpenCodexUiRelay({publicOrigin:origin,authenticate:async()=>null,fetchImpl:()=>{throw Error('must not forward');}});
  assert.equal((await denied(new Request(origin+'/'))).status,401);
  const f=fixture();for(const path of ['/v1/responses','/v1/chat/completions','/api/keys','/api/stop','/api/client-integrations/restore','/api/codex/desktop-compatibility/settings','/api/link/apply'])assert.equal((await f.relay(new Request(origin+path))).status,403);
  assert.equal(f.calls.length,0);
});
test('original UI gets gateway credentials; existing backend session secrets stay server-side',async()=>{
  const f=fixture();const response=await f.relay(new Request(origin+'/'));const body=await response.text();
  assert.match(body,/Original OpenCodex UI/);assert.equal(body.includes('native-session-secret-value'),false);assert.equal(body.includes('native-csrf-secret-value'),false);
  assert.match(body,/name="opencodex-session-token" content="ocx_session_/);
  assert.match(body,/https:\/\/dashboard\.example\.invalid/);assert.equal(f.calls[0].url,'http://127.0.0.1:10100/');
  assert.equal(response.headers.get('cache-control'),'private, no-store');
});
test('mutations require gateway session and same-origin CSRF, preserving native GUI auth upstream',async()=>{
  const f=fixture();const page=await (await f.relay(new Request(origin+'/'))).text();
  const token=page.match(/name="opencodex-session-token" content="([^"]+)"/)[1],csrf=page.match(/name="opencodex-session-csrf" content="([^"]+)"/)[1];
  const headers={'x-opencodex-api-key':token,'x-opencodex-csrf-token':csrf,'origin':origin,'x-opencodex-gui-origin':origin,'content-type':'application/json'};
  assert.equal((await f.relay(new Request(origin+'/api/model-settings',{method:'PUT',headers:{...headers,origin:'https://evil.example.invalid'},body:'{}'}))).status,403);
  assert.equal((await f.relay(new Request(origin+'/api/model-settings',{method:'PUT',headers:{...headers,'x-opencodex-csrf-token':'bad'},body:'{}'}))).status,403);
  assert.equal((await f.relay(new Request(origin+'/api/model-settings',{method:'PUT',headers,body:'{}'}))).status,200);
  const forwarded=f.calls.at(-1).options.headers;assert.equal(forwarded.get('x-opencodex-api-key'),'native-session-secret-value');assert.equal(forwarded.get('x-opencodex-csrf-token'),'native-csrf-secret-value');assert.equal(forwarded.get('origin'),'http://127.0.0.1:10100');assert.equal(forwarded.has('cookie'),false);
});
test('existing administrator credentials, foreign origins and redirects are never trusted',async()=>{
  const f=fixture();assert.equal((await f.relay(new Request(origin+'/api/providers',{headers:{'x-opencodex-api-key':'administrator-token'}}))).status,401);
  assert.equal((await f.relay(new Request('https://evil.example.invalid/'))).status,403);
  const redirect=createOpenCodexUiRelay({publicOrigin:origin,authenticate:async()=>owner,fetchImpl:async()=>new Response(null,{status:302,headers:{location:'https://evil.example.invalid/'}})});
  assert.equal((await redirect(new Request(origin+'/'))).status,502);
});
test('installed dashboard observation routes are exact GET-only capabilities',async()=>{
  const f=fixture();const page=await (await f.relay(new Request(origin+'/'))).text();
  const token=page.match(/name="opencodex-session-token" content="([^"]+)"/)[1],csrf=page.match(/name="opencodex-session-csrf" content="([^"]+)"/)[1];
  const headers={'x-opencodex-api-key':token,'x-opencodex-gui-origin':origin,origin,'x-opencodex-csrf-token':csrf,'content-type':'application/json'};
  for(const path of ['/api/settings','/api/system/health','/api/system/memory','/api/native-reasoning-retention']) {
    assert.equal((await f.relay(new Request(origin+path,{headers}))).status,200,path);
    const before=f.calls.length;
    for(const method of ['HEAD','POST','PUT','PATCH','DELETE'])assert.equal((await f.relay(new Request(origin+path,{method,headers,...(!['HEAD'].includes(method)?{body:'{}'}:{})}))).status,403,method+' '+path);
    assert.equal((await f.relay(new Request(origin+path+'/extra',{headers}))).status,403);
    assert.equal(f.calls.length,before,'denied operations must never reach the existing backend');
  }
});
test('an upstream API HTML error cannot execute as owner-origin content',async()=>{
  const relay=createOpenCodexUiRelay({publicOrigin:origin,authenticate:async()=>owner,fetchImpl:async url=>new Response(String(url).endsWith('/')?html:'<script>attack()</script>',{headers:{'content-type':'text/html'}})});
  const page=await (await relay(new Request(origin+'/'))).text();const token=page.match(/name="opencodex-session-token" content="([^"]+)"/)[1];
  const result=await relay(new Request(origin+'/api/providers',{headers:{'x-opencodex-api-key':token,'x-opencodex-gui-origin':origin}}));assert.equal(result.status,502);assert.equal((await result.text()).includes('<script>'),false);
});
test('a normal parallel GUI burst queues fairly while retaining an eight-request backend bound',async()=>{
  const releases=[];let calls=0;
  const relay=createOpenCodexUiRelay({publicOrigin:origin,authenticate:async()=>owner,fetchImpl:async url=>{
    if(String(url).endsWith('/'))return new Response(html,{headers:{'content-type':'text/html'}});
    calls++;await new Promise(resolve=>releases.push(resolve));return new Response('{"ok":true}',{headers:{'content-type':'application/json'}});
  }});
  const page=await (await relay(new Request(origin+'/'))).text(),token=page.match(/name="opencodex-session-token" content="([^"]+)"/)[1];
  const requests=Array.from({length:16},()=>relay(new Request(origin+'/api/providers',{headers:{'x-opencodex-api-key':token,'x-opencodex-gui-origin':origin}})));
  await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,8);
  releases.splice(0).forEach(resolve=>resolve());await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,16);
  releases.splice(0).forEach(resolve=>resolve());assert.ok((await Promise.all(requests)).every(response=>response.status===200));
});
test('a gateway session expiring during body read cannot forward a mutation',async()=>{
  let clock=Date.now(),apiCalls=0;
  const relay=createOpenCodexUiRelay({publicOrigin:origin,now:()=>clock,authenticate:async()=>owner,fetchImpl:async url=>{
    if(String(url).endsWith('/'))return new Response(html,{headers:{'content-type':'text/html'}});
    apiCalls++;return new Response('{"ok":true}');
  }});
  const page=await (await relay(new Request(origin+'/'))).text(),token=page.match(/name="opencodex-session-token" content="([^"]+)"/)[1],csrf=page.match(/name="opencodex-session-csrf" content="([^"]+)"/)[1];
  const body=new ReadableStream({pull(controller){clock+=241000;controller.enqueue(Buffer.from('{}'));controller.close();}},{highWaterMark:0});
  const result=await relay(new Request(origin+'/api/model-settings',{method:'PUT',headers:{origin,'x-opencodex-api-key':token,'x-opencodex-gui-origin':origin,'x-opencodex-csrf-token':csrf},body,duplex:'half'}));
  assert.equal(result.status,401);assert.equal(apiCalls,0);
});
