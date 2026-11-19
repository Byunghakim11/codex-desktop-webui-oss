import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { childEnvironment } from './child-environment.js';
import { fileError } from './file-preview-policy.js';

const parserPath=fileURLToPath(new URL('./workbook-parser-process.js',import.meta.url));
const failure=(code,status=422)=>fileError(status,code);
const MAX_BYTES=25*1048576, MAX_RESULT_BYTES=512*1024;

// One bounded child at a time. Cancelling a page never terminates a shared Codex
// or MMC process; this runner owns only the child it creates for this parse.
export class WorkbookRunner {
  constructor({timeoutMs=10000,maxQueued=4,spawn=fork}={}) {
    this.timeoutMs=timeoutMs;this.maxQueued=maxQueued;this.spawn=spawn;
    this.queue=[];this.active=null;this.closed=false;this.heldBytes=0;
  }
  acquireBytes(size) {
    if(this.closed)throw failure('WORKBOOK_UNAVAILABLE',503);
    if(!Number.isSafeInteger(size)||size<0||size>MAX_BYTES||this.heldBytes+size>64*1048576)throw failure('WORKBOOK_BUSY',429);
    this.heldBytes+=size;let alive=true;
    return {runner:this,size,get alive(){return alive;},release:()=>{if(alive){alive=false;this.heldBytes-=size;}}};
  }
  parse(bytes,request={},signal,reservation) {
    if(this.closed)return Promise.reject(failure('WORKBOOK_UNAVAILABLE',503));
    if(signal?.aborted)return Promise.reject(failure('ABORTED',499));
    if(!(bytes instanceof Uint8Array)||bytes.byteLength>MAX_BYTES)return Promise.reject(failure('WORKBOOK_LIMIT',413));
    if(this.active&&this.queue.length>=this.maxQueued)return Promise.reject(failure('WORKBOOK_BUSY',429));
    let ownReservation=false;
    try{if(!reservation){reservation=this.acquireBytes(bytes.byteLength);ownReservation=true;}
      else if(reservation.runner!==this||!reservation.alive||reservation.size!==bytes.byteLength)throw failure('WORKBOOK_UNAVAILABLE',503);
    }catch(error){return Promise.reject(error);}
    return new Promise((resolve,reject)=>{
      const release=()=>{if(ownReservation)reservation.release();};
      const job={bytes,request,signal,resolve:value=>{release();resolve(value);},reject:error=>{release();reject(error);},abort:null};
      job.abort=()=>{
        if(this.active?.job===job)this.active.cancel();
        else {const index=this.queue.indexOf(job);if(index>=0)this.queue.splice(index,1);signal?.removeEventListener('abort',job.abort);job.reject(failure('ABORTED',499));}
      };
      signal?.addEventListener('abort',job.abort,{once:true});
      this.queue.push(job);this.drain();
    });
  }
  drain() {
    if(this.active||this.closed)return;
    const job=this.queue.shift();if(!job)return;
    if(job.signal?.aborted){job.abort();this.drain();return;}
    let child,timer,result,error,finished=false,escalation,hardStop;
    const finish=()=>{
      if(finished)return;finished=true;clearTimeout(timer);clearTimeout(escalation);clearTimeout(hardStop);job.signal?.removeEventListener('abort',job.abort);
      this.active=null;
      if(error)job.reject(error);else if(result)job.resolve(result);else job.reject(failure('WORKBOOK_INVALID'));
      this.drain();
    };
    const terminate=(reason)=>{
      if(finished)return;error??=reason;try{child?.kill();}catch{/* Child may have already exited. */}
      // Only the parser child is signalled. Do not start another parser unless
      // it exits; a missing close fails this runner closed rather than wedging
      // requests or spawning additional unaccounted processes.
      escalation??=setTimeout(()=>{try{child?.kill('SIGKILL');}catch{}},500);escalation.unref();
      hardStop??=setTimeout(()=>{this.closed=true;for(const queued of this.queue.splice(0)){queued.signal?.removeEventListener('abort',queued.abort);queued.reject(failure('WORKBOOK_UNAVAILABLE',503));}child?.unref?.();finish();},1500);hardStop.unref();
    };
    this.active={job,cancel:()=>terminate(failure('ABORTED',499))};
    try {
      const env=childEnvironment();
      child=this.spawn(parserPath,[],{env,windowsHide:true,serialization:'advanced',stdio:['ignore','ignore','ignore','ipc'],execArgv:['--max-old-space-size=160','--max-semi-space-size=8','--disable-proto=throw']});
      child.once('error',()=>{error||=failure('WORKBOOK_UNAVAILABLE',503);if(!child.pid)finish();});
      child.once('exit',()=>{if(!error&&!result)error=failure('WORKBOOK_INVALID');});
      child.once('close',finish);
      child.on('message',message=>{
        if(error||finished)return;
        if(message?.type==='rss') {
          if(!Number.isFinite(message.bytes)||message.bytes>256*1048576)terminate(failure('WORKBOOK_LIMIT',413));
          return;
        }
        if(message?.type!=='result')return;
        if(message.error){error=failure(['WORKBOOK_INVALID','WORKBOOK_UNSUPPORTED','WORKBOOK_LIMIT','ABORTED'].includes(message.error)?message.error:'WORKBOOK_INVALID');return;}
        try {
          if(!message.value||message.value.kind!=='workbook'||Buffer.byteLength(JSON.stringify(message.value))>MAX_RESULT_BYTES)throw Error();
          result=message.value;
        }catch{terminate(failure('WORKBOOK_LIMIT',413));}
      });
      timer=setTimeout(()=>terminate(failure('WORKBOOK_TIMEOUT',408)),this.timeoutMs);timer.unref();
      child.send({bytes:job.bytes,request:job.request},sendError=>{if(sendError)terminate(failure('WORKBOOK_UNAVAILABLE',503));});
    }catch {error=failure('WORKBOOK_UNAVAILABLE',503);if(child?.pid)terminate(error);else finish();}
  }
  dispose() {
    this.closed=true;
    for(const job of this.queue.splice(0)){job.signal?.removeEventListener('abort',job.abort);job.reject(failure('ABORTED',499));}
    this.active?.cancel();
  }
}
