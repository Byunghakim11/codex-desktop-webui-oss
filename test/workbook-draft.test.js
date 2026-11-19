import test from 'node:test';
import assert from 'node:assert/strict';
import { insertWorkbookDraft } from '../public/workbook-draft.js';
const snapshot={context:{threadId:'thread-1',rootRevision:'r1'},path:'book.xlsx',version:'v1',sheet:'Fixture',range:{rowStart:1,columnStart:1,rowCount:1,columnCount:1},rows:[{index:1,cells:[{ref:'A1',row:1,column:1,type:'number',value:'123',cached:false}]}]};
const ticket={threadId:'thread-1',rootRevision:'r1',loadSeq:1,serial:1,revision:1,text:'Keep this',cursor:4,connected:true,sending:false};
test('reference is inserted at cursor without replacing existing text or submitting',()=>{
  let inputEvents=0;const input={value:ticket.text,dispatchEvent:event=>{assert.equal(event.type,'input');inputEvents++;},focus(){}};
  assert.equal(insertWorkbookDraft({input,snapshot,ticket,current:{...ticket}}),true);
  assert.ok(input.value.startsWith('Keep this\n<codex-workbook-reference-v1>'));assert.equal(inputEvents,1);
});
test('old conversation, text revision and pending-send references cannot change a draft',()=>{
  for(const change of [{threadId:'other'},{rootRevision:'new-root'},{cursor:7},{loadSeq:2},{serial:2},{revision:2},{text:'different'},{sending:true},{connected:false}]){
    const input={value:ticket.text};assert.equal(insertWorkbookDraft({input,snapshot,ticket,current:{...ticket,...change}}),false);assert.equal(input.value,ticket.text);
  }
});
