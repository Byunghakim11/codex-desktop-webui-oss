#!/usr/bin/env node
// Explicit local native-tool invocation. This never connects to a model API or
// requires a WebUI server/tab; the current native tool's working directory is
// the default project authority. A user may explicitly select --project.
import path from 'node:path';
import fs from 'node:fs/promises';
import { ProjectFiles } from '../server/project-files.js';
import { WorkbookService } from '../server/workbook-service.js';
import { resolveDataDir } from '../server/token-store.js';

const args=process.argv.slice(2),command=args.shift(),options={};
try {
  if(command!=='read-workbook'||args.length%2)throw Error('INVALID_ARGUMENT');
  for(let index=0;index<args.length;index+=2){const key=args[index];if(!['--project','--file','--sheet','--row','--column','--rows','--columns'].includes(key)||options[key]!==undefined)throw Error('INVALID_ARGUMENT');options[key]=args[index+1];}
  const project=path.resolve(options['--project']??process.cwd());
  const dataDir=resolveDataDir();await fs.mkdir(dataDir,{recursive:true});
  const threadId='native-local-workbook',scope={id:'native-local-cli',threadFilterCwd:project,authMode:'native-cli'};
  const files=new ProjectFiles({dataDir,readThread:async id=>id===threadId?{id,cwd:project}:null});
  const service=new WorkbookService({files});
  try {
    const context=await files.context(scope,{threadId});
    const query={threadId,rootRevision:context.rootRevision,path:options['--file']};
    if(options['--sheet'])query.sheet=options['--sheet'];
    for(const [flag,key]of [['--row','rowStart'],['--column','columnStart'],['--rows','rowCount'],['--columns','columnCount']])if(options[flag]!==undefined){if(!/^[1-9]\d{0,8}$/.test(options[flag]))throw Error('INVALID_ARGUMENT');query[key]=Number(options[flag]);}
    console.log(JSON.stringify(await service.read(scope,query)));
  }finally{service.dispose();}
}catch(error){console.error(JSON.stringify({error:/^[A-Z_]{1,64}$/.test(error.code??error.message)?error.code??error.message:'WORKBENCH_UNAVAILABLE'}));process.exitCode=1;}
