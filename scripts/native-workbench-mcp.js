#!/usr/bin/env node
import { StringDecoder } from 'node:string_decoder';
import { NativeWorkbenchSession } from '../server/native-workbench.js';
import { resolveDataDir } from '../server/token-store.js';
import { readRuntimeApps } from '../server/runtime-apps.js';

const dataDir=resolveDataDir(),config=readRuntimeApps(dataDir);
let session;
const fail=()=>{process.exitCode=1;session?.close();process.stdin.destroy();};
session=new NativeWorkbenchSession({dataDir,sites:config.sites,send:message=>{
  if(process.stdout.destroyed||process.stdout.writableLength>1048576){fail();return;}
  process.stdout.write(JSON.stringify(message)+'\n');
}});
process.stdout.on('error',fail);
const decoder=new StringDecoder('utf8');let buffer='';
process.stdin.on('data',chunk=>{
  buffer+=decoder.write(chunk);
  if(Buffer.byteLength(buffer)>1048576){fail();return;}
  for(let index;(index=buffer.indexOf('\n'))>=0;){
    const line=buffer.slice(0,index);buffer=buffer.slice(index+1);
    if(!line.trim())continue;
    let message;try{message=JSON.parse(line);}catch{fail();return;}
    void session.receive(message);
  }
});
process.stdin.on('end',()=>session.close());process.stdin.on('error',()=>session.close());
