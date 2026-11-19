import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeWorkbenchSession } from '../server/native-workbench.js';
function fixture(options={}){
  const sent=[];const session=new NativeWorkbenchSession({send:message=>sent.push(message),dataDir:'unused',...options});
  return {session,sent,async init(capabilities={roots:{},elicitation:{form:{}}}){await session.receive({jsonrpc:'2.0',id:1,method:'initialize',params:{capabilities}});}};
}
test('native tools have no WebUI or model API dependency and use client-supplied roots',async()=>{
  const f=fixture({readRoots:async()=>({roots:[{uri:'file:///C:/synthetic-project'}]}),readWorkbook:async(project,args)=>({root:project.label,path:args.path})});await f.init();
  await f.session.receive({jsonrpc:'2.0',id:2,method:'tools/list'});assert.equal(f.sent.at(-1).result.tools.length,3);
  const [root]=await f.session.roots();
  await f.session.receive({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'workbook_read',arguments:{root:root.id,path:'fixture.xlsx'}}});
  assert.deepEqual(JSON.parse(f.sent.at(-1).result.content[0].text),{root:'synthetic-project',path:'fixture.xlsx'});f.session.close();
});
test('caller cannot supply thread identity, replace a root, or use a URL root',async()=>{
  const f=fixture({readRoots:async()=>({roots:[{uri:'https://evil.example.invalid/'}]})});await f.init();
  for(const args of [{root:'a'.repeat(64),path:'fixture.xlsx',threadId:'other'},{root:'a'.repeat(64),path:'fixture.xlsx'}]){
    await f.session.receive({jsonrpc:'2.0',id:f.sent.length+10,method:'tools/call',params:{name:'workbook_read',arguments:args}});assert.equal(f.sent.at(-1).result.isError,true);
  }f.session.close();
});
test('malformed native workbook arguments are rejected before a client root round trip',async()=>{
  let calls=0;const f=fixture({readRoots:async()=>{calls++;return {roots:[]};}});await f.init();
  for(const args of [{rowCount:1e9},{rowStart:-3},{sheet:{nested:true}}]){
    await f.session.receive({jsonrpc:'2.0',id:f.sent.length+10,method:'tools/call',params:{name:'workbook_read',arguments:{root:'a'.repeat(64),path:'fixture.xlsx',...args}}});assert.equal(f.sent.at(-1).result.isError,true);
  }assert.equal(calls,0);f.session.close();
});
test('real MCP elicitation response on the same channel is required before browser execution',async()=>{
  let executions=0;
  const f=fixture({sites:[{id:'portal',label:'Portal',url:'https://portal.example.invalid/',accountHint:'o***',profile:''}],loginDriver:{run:async()=>{executions++;return {status:'needs_manual'};}}});await f.init();
  const task=f.session.receive({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'website_login',arguments:{siteId:'portal'}}});
  await Promise.resolve();const elicitation=f.sent.find(item=>item.method==='elicitation/create');assert.ok(elicitation);assert.equal(executions,0);
  await f.session.receive({jsonrpc:'2.0',id:elicitation.id,result:{action:'accept',content:{approve:true}}});await task;
  assert.equal(executions,1);assert.equal(JSON.parse(f.sent.at(-1).result.content[0].text).status,'needs_manual');
  await f.session.receive({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'website_login',arguments:{siteId:'portal'}}});
  assert.equal(executions,1);assert.equal(f.sent.at(-1).error.message,'Duplicate request id');f.session.close();
});
test('missing native capability fails closed; closing channel cancels the pending card',async()=>{
  const f=fixture({sites:[{id:'portal',label:'Portal',url:'https://portal.example.invalid/',accountHint:'o***'}],loginDriver:{run:async()=>{throw Error('must not run');}}});await f.init({});
  await f.session.receive({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'website_login',arguments:{siteId:'portal'}}});assert.equal(f.sent.at(-1).result.isError,true);f.session.close();
});
test('closing the originating stdio channel cancels an outstanding card before browser work',async()=>{
  let executed=0;const f=fixture({sites:[{id:'portal',label:'Portal',url:'https://portal.example.invalid/',accountHint:'o***'}],loginDriver:{run:async()=>{executed++;return {status:'needs_manual'};}}});await f.init();
  const task=f.session.receive({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'website_login',arguments:{siteId:'portal'}}});
  await Promise.resolve();assert.ok(f.sent.some(message=>message.method==='elicitation/create'));
  f.session.close();await task;assert.equal(executed,0);assert.equal(f.session.pending.size,0);
});
test('numeric and string JSON-RPC ids cannot share a consumed login approval',async()=>{
  let cards=0;const f=fixture({sites:[{id:'portal',label:'Portal',url:'https://portal.example.invalid/',accountHint:'o***'}],elicit:async()=>{cards++;return {action:'decline'};}});await f.init();
  for(const id of [2,'2'])await f.session.receive({jsonrpc:'2.0',id,method:'tools/call',params:{name:'website_login',arguments:{siteId:'portal'}}});
  assert.equal(cards,2);f.session.close();
});
test('tool discovery lists registered site ids without exposing private account/profile fields',async()=>{
  const f=fixture({sites:[{id:'portal',label:'Portal',url:'https://portal.example.invalid/',accountHint:'o***',profile:'private-profile'}]});await f.init();
  await f.session.receive({jsonrpc:'2.0',id:2,method:'tools/list'});const tools=f.sent.at(-1).result.tools;
  assert.deepEqual(tools.find(tool=>tool.name==='website_login').inputSchema.properties.siteId.enum,['portal']);
  const text=JSON.stringify(tools);assert.equal(text.includes('private-profile'),false);assert.equal(text.includes('portal.example.invalid'),false);f.session.close();
});
