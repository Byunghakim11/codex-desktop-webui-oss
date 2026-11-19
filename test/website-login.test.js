import test from 'node:test';
import assert from 'node:assert/strict';
import { WebsiteLoginService } from '../server/website-login.js';
const site={id:'portal',label:'Portal',url:'https://portal.example.invalid/',accountHint:'o***@e***',profile:'saved',successSelector:'[data-authenticated]'};
function fixture() {
  let executions=0,clock=0;
  const service=new WebsiteLoginService({sites:[site],now:()=>clock,driver:{run:async()=>{executions++;return {status:'needs_manual',reason:'MANUAL_AUTH_REQUIRED'};}}});
  return {service,context:{principalId:'native-stdio',callId:'call-1'},get executions(){return executions;},advance:()=>{clock=300001;}};
}
test('decline and cancel never touch the host browser',async()=>{
  for(const action of ['decline','cancel']){const f=fixture();const result=await f.service.run(f.context,{siteId:'portal'},async()=>({action}));assert.equal(result.status,'cancelled');assert.equal(f.executions,0);}
});
test('explicit checkbox acceptance is required, and the exact registered site is shown',async()=>{
  const f=fixture();const result=await f.service.run(f.context,{siteId:'portal'},async params=>{
    assert.match(params.message,/portal\.example\.invalid/);assert.match(params.message,/o\*\*\*@e\*\*\*/);
    assert.equal(params.requestedSchema.properties.approve.default,false);return {action:'accept',content:{approve:false}};
  });assert.equal(result.status,'cancelled');assert.equal(f.executions,0);
});
test('one native tool invocation consumes one approval, and cannot replay a login',async()=>{
  const f=fixture();const approve=async()=>({action:'accept',content:{approve:true}});
  const first=await f.service.run(f.context,{siteId:'portal'},approve);const again=await f.service.run(f.context,{siteId:'portal'},approve);
  assert.equal(first.status,'needs_manual');assert.equal(again.id,first.id);assert.equal(f.executions,1);
  await assert.rejects(f.service.run(f.context,{siteId:'different'},approve));
});
test('stale approval and untrusted missing context cannot run',async()=>{
  const f=fixture();const result=await f.service.run(f.context,{siteId:'portal'},async()=>{f.advance();return {action:'accept',content:{approve:true}};});
  assert.equal(result.status,'expired');assert.equal(f.executions,0);
  await assert.rejects(f.service.run({},{siteId:'portal'},async()=>({action:'accept',content:{approve:true}})));
});
test('opening a page is not reported as authentication success',async()=>{
  const f=fixture();f.service.driver={run:async()=>({status:'page-opened',url:'https://portal.example.invalid/?secret=bad',cookie:'bad'})};
  const result=await f.service.run(f.context,{siteId:'portal'},async()=>({action:'accept',content:{approve:true}}));
  assert.equal(result.status,'unknown');assert.equal(JSON.stringify(result).includes('secret'),false);assert.equal(JSON.stringify(result).includes('cookie'),false);
});
test('timed-out driver retains its profile lock until the owned operation settles',async t=>{
  const keepAlive=setTimeout(()=>{},1000);t.after(()=>clearTimeout(keepAlive));let settle;
  const f=fixture();f.service.executionMs=10;f.service.driver={run:()=>new Promise(resolve=>{settle=resolve;})};
  const approve=async()=>({action:'accept',content:{approve:true}});
  const first=await f.service.run(f.context,{siteId:'portal'},approve);assert.equal(first.status,'unknown');assert.equal(f.service.profiles.size,1);
  const second=await f.service.run({...f.context,callId:'call-2'},{siteId:'portal'},approve);assert.equal(second.reason,'BROWSER_PROFILE_BUSY');
  settle({status:'needs_manual'});await Promise.resolve();await Promise.resolve();assert.equal(f.service.profiles.size,0);
});
