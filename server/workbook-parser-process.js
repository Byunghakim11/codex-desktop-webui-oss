// This isolated parser receives authorized bytes, never a user-selected path.
// Heap/RSS monitoring and a parent deadline are resource controls, not an OS sandbox.
import { parseWorkbook } from './workbook-parser.js';

const send=message=>new Promise(resolve=>{if(!process.connected)return resolve();process.send(message,()=>resolve());});
process.once('message',async message=>{
  const memory=setInterval(()=>{void send({type:'rss',bytes:process.memoryUsage().rss});},40);memory.unref();
  let output;
  try {
    const value=await parseWorkbook(message?.bytes,message?.request);
    if(process.memoryUsage().rss>256*1048576||Buffer.byteLength(JSON.stringify(value))>512*1024)throw Object.assign(Error(),{code:'WORKBOOK_LIMIT'});
    output={type:'result',value};
  }catch(error){output={type:'result',error:['WORKBOOK_INVALID','WORKBOOK_UNSUPPORTED','WORKBOOK_LIMIT','ABORTED'].includes(error?.code)?error.code:'WORKBOOK_INVALID'};}
  clearInterval(memory);await send(output);process.disconnect();
});
process.once('disconnect',()=>process.exit(0));
