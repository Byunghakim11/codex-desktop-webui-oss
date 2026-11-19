#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {resolveDataDir} from '../server/token-store.js';
import {CloudflareAccessAuthenticator,readCloudflareAccessConfig} from '../server/cloudflare-access.js';
import {createOpenCodexUiRelay} from '../server/opencodex-ui-relay.js';

const dataDir=resolveDataDir(),file=path.join(dataDir,'opencodex-ui-relay.json'),stat=fs.lstatSync(file);
if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>8192)throw Error('Invalid private relay config');
const config=JSON.parse(fs.readFileSync(file,'utf8'));
if(config.enabled!==true)throw Error('Private UI relay is not enabled; rollout approval is required');
if(!Number.isInteger(config.port)||config.port<1024||config.port>65535||typeof config.originHost!=='string'||!/^[a-z0-9.-]+$/.test(config.originHost))throw Error('Invalid private relay config');
const accessConfig=readCloudflareAccessConfig(dataDir);if(!accessConfig)throw Error('Cloudflare Access protection is required');
const access=new CloudflareAccessAuthenticator(accessConfig);
const relay=createOpenCodexUiRelay({publicOrigin:config.publicOrigin,authenticate:request=>access.authenticateRequest({headers:{'cf-access-jwt-assertion':request.headers.get('cf-access-jwt-assertion')}})});
const server=createServer(async(req,res)=>{
  const controller=new AbortController(),cancel=()=>controller.abort();req.once('aborted',cancel);res.once('close',cancel);
  try {
    if(String(req.headers.host??'').toLowerCase().replace(/:443$/,'')!==config.originHost){res.writeHead(403);res.end();return;}
    const request=new Request(new URL(req.url,config.publicOrigin),{method:req.method,headers:req.headers,signal:controller.signal,...(!['GET','HEAD'].includes(req.method)?{body:Readable.toWeb(req),duplex:'half'}:{})});
    const response=await relay(request);res.writeHead(response.status,Object.fromEntries(response.headers));
    if(response.body)await pipeline(Readable.fromWeb(response.body),res);else res.end();
  }catch{if(!res.headersSent)res.writeHead(502);res.end();}
  finally{req.off('aborted',cancel);res.off('close',cancel);}
});
server.on('upgrade',(_req,socket)=>socket.destroy());
server.listen(config.port,'127.0.0.1',()=>console.log('Protected OpenCodex UI relay listening on loopback.'));
