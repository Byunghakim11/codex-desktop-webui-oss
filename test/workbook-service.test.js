import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbookService } from '../server/workbook-service.js';

function setup({size=4,changed=false,extension='book.xlsx'}={}) {
  let closes=0, parses=0;
  const stat={dev:1n,ino:2n,size:BigInt(size),mtimeNs:3n,ctimeNs:4n};
  const context={threadId:'native-thread',rootRevision:'root-v1',rootName:'fixture'};
  const opened={relative:extension,context,stat,lease:{alive:true},
    handle:{read:async(buffer,offset,length)=>{buffer.fill(1,offset,offset+length);return {bytesRead:length};},stat:async()=>({...stat,mtimeNs:changed?5n:3n})},close:async()=>{closes++;}};
  const files={open:async()=>opened,context:async()=>context,publicContext:value=>value};
  const service=new WorkbookService({files,parse:async()=>{parses++;return {kind:'workbook',sheets:[{name:'Fixture'}],sheet:'Fixture',rows:[]};}});
  return {service,opened,context,get closes(){return closes;},get parses(){return parses;}};
}

test('workbook uses the already authorized descriptor and releases it',async()=>{
  const state=setup();const result=await state.service.read({id:'owner'},{threadId:'native-thread',path:'book.xlsx',rootRevision:'root-v1'});
  assert.equal(result.kind,'workbook');assert.equal(result.path,'book.xlsx');assert.equal(result.context.rootRevision,'root-v1');
  assert.equal(typeof result.version,'string');assert.equal(state.parses,1);assert.equal(state.closes,1);
});
test('workbook rejects oversized and unsupported originals before parsing',async()=>{
  for(const options of [{size:25*1048576+1},{extension:'legacy.xls'},{extension:'macro.xlsm'}]) {
    const state=setup(options);await assert.rejects(state.service.read({id:'owner'},{}));
    assert.equal(state.parses,0);assert.equal(state.closes,1);
  }
});
test('changed workbook is never returned as a current preview',async()=>{
  const state=setup({changed:true});await assert.rejects(state.service.read({id:'owner'},{}),{code:'FILE_CHANGED'});
  assert.equal(state.closes,1);
});
test('expected version rejects page requests after workbook replacement',async()=>{
  const state=setup();await assert.rejects(state.service.read({id:'owner'},{version:'outdated'}),{code:'FILE_CHANGED'});
  assert.equal(state.parses,0);assert.equal(state.closes,1);
});
test('cancelled requests never open or parse a workbook',async()=>{
  const state=setup();const controller=new AbortController();controller.abort();
  await assert.rejects(state.service.read({id:'owner'},{},controller.signal),{code:'ABORTED'});
  assert.equal(state.closes,0);assert.equal(state.parses,0);
});
test('native project revision is revalidated after parsing',async()=>{
  const state=setup();state.service.files.context=async()=>({...state.context,rootRevision:'changed'});
  await assert.rejects(state.service.read({id:'owner'},{}),{code:'PROJECT_CHANGED'});assert.equal(state.closes,1);
});
