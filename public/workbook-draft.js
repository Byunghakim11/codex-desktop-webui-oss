import { buildWorkbookReference } from './workbook-reference.js';

// A pending reference belongs to this exact draft revision, not merely the same
// visible text. Switching away/back or editing away/back invalidates it too.
export function insertWorkbookDraft({input,snapshot,ticket,current}) {
  if(!ticket||!current||!input||current.sending||!current.connected)return false;
  for(const key of ['threadId','rootRevision','loadSeq','serial','revision','text','cursor'])if(ticket[key]!==current[key])return false;
  if(snapshot?.context?.threadId!==current.threadId||snapshot?.context?.rootRevision!==current.rootRevision||input.value!==ticket.text)return false;
  const reference=buildWorkbookReference(snapshot);
  let position=Math.max(0,Math.min(input.value.length,Number.isInteger(ticket.cursor)?ticket.cursor:input.value.length));
  // A reference is a separate data block. Finish the current line instead of
  // splitting a word when the insertion cursor sits inside ordinary text.
  if(position>0&&input.value[position-1]!=='\n'&&position<input.value.length){const end=input.value.indexOf('\n',position);position=end<0?input.value.length:end;}
  const addition=`${position&&input.value[position-1]!=='\n'?'\n':''}${reference}\n`;
  if(new TextEncoder().encode(input.value+addition).byteLength>65536)return false;
  if(typeof input.setRangeText==='function')input.setRangeText(addition,position,position,'end');
  else input.value=input.value.slice(0,position)+addition+input.value.slice(position);
  const EventType=input.ownerDocument?.defaultView?.Event??globalThis.Event;
  input.dispatchEvent?.(new EventType('input',{bubbles:true}));input.focus?.();
  return true;
}
