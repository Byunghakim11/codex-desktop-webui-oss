import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const invalid=()=>new Error('Invalid remote deployment');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const publicOrigin=value=>{if(typeof value!=='string')throw invalid();let url;try{url=new URL(value);}catch{throw invalid();}if(url.protocol!=='https:'||url.origin!==value||url.username||url.password)throw invalid();return url.origin;};

// Operator-owned, private deployment metadata. This never accepts a destination
// from a browser request and never reads signing keys or provider credentials.
export function readRemoteBridgeConfig(dataDir){
  const file=path.join(dataDir,'remote-bridge.json');let stat;
  try{stat=fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return null;throw invalid();}
  try{
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>65536)throw invalid();
    const value=JSON.parse(fs.readFileSync(file,'utf8'));if(value?.enabled!==true)return null;
    const origin=publicOrigin(value.publicOrigin),backend=publicOrigin(value.backendOrigin);
    if(!/^https:\/\/[a-f0-9]{8}\.[a-z0-9-]+\.pages\.dev$/.test(backend)||typeof value.deviceId!=='string'||!/^[A-Za-z0-9_-]{16,128}$/.test(value.deviceId))throw invalid();
    if(typeof value.assetRoot!=='string'||!path.isAbsolute(value.assetRoot)||fs.lstatSync(value.assetRoot).isSymbolicLink())throw invalid();
    const root=fs.realpathSync(value.assetRoot),manifest=value.assetManifest;
    if(!manifest||typeof manifest!=='object'||Array.isArray(manifest)||!Object.hasOwn(manifest,'index.html')||Object.keys(manifest).length>32)throw invalid();
    const assets=new Map();let total=0;
    for(const [name,expected]of Object.entries(manifest)){
      if(!/^(?:index\.html|assets\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:js|css))$/.test(name)||typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected))throw invalid();
      const target=path.join(root,name),entry=fs.lstatSync(target),real=fs.realpathSync(target),relative=path.relative(root,real);
      if(!entry.isFile()||entry.isSymbolicLink()||entry.nlink!==1||relative.startsWith('..')||path.isAbsolute(relative)||entry.size>16*1024*1024||(total+=entry.size)>64*1024*1024)throw invalid();
      const bytes=fs.readFileSync(target);if(hash(bytes)!==expected)throw invalid();
      const type=name.endsWith('.html')?'text/html; charset=utf-8':name.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8';assets.set(name,{bytes,type});
    }
    return {publicOrigin:origin,backendOrigin:backend,deviceId:value.deviceId,assets};
  }catch{throw invalid();}
}
