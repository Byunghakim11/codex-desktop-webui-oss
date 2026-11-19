import fs from 'node:fs';
import path from 'node:path';

const APPS=new Set(['mirror','hermes','opencodex']);
const configError=()=>Object.assign(new Error('Invalid private workbench configuration'),{code:'WORKBENCH_CONFIG_INVALID'});
export function safeRuntimeUrl(value) {
  if(typeof value!=='string'||!value||value.length>2048||/[\s\u0000-\u001f\u007f]/.test(value))throw configError();
  let url;try{url=new URL(value);}catch{throw configError();}
  if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw configError();
  return url.href;
}
const label=(value,fallback,max=100)=>{
  if(value===undefined)return fallback;
  if(typeof value!=='string'||!value.trim()||value.length>max||/[\u0000-\u001f\u007f]/.test(value))throw configError();
  return value.trim();
};
export function normalizeRuntimeApps(input={version:1}) {
  if(input?.version!==1||typeof input!=='object'||Array.isArray(input))throw configError();
  const apps=[];const sites=[];
  for(const [id,value]of Object.entries(input.apps??{})) {
    if(!APPS.has(id)||!value||typeof value!=='object')throw configError();
    if(value.url==='')continue;
    apps.push({id,label:label(value.label,id),url:safeRuntimeUrl(value.url)});
  }
  if(input.sites!==undefined&&!Array.isArray(input.sites))throw configError();
  if((input.sites?.length??0)>32)throw configError();
  const seen=new Set();
  for(const site of input.sites??[]) {
    if(!/^[a-z][a-z0-9-]{0,63}$/.test(site?.id)||seen.has(site.id))throw configError();seen.add(site.id);
    const account=typeof site.account==='string'?site.account:'';
    if(account.length>256||/[\u0000-\u001f\u007f]/.test(account))throw configError();
    const accountHint=account?`${account.slice(0,1)}***${account.includes('@')?'@'+account.split('@')[1].slice(0,1)+'***':''}`:'Configured account';
    const profile=site.profile??'';
    if(typeof profile!=='string'||(profile!==''&&!/^[\w-]{1,128}$/.test(profile)))throw configError();
    const successSelector=site.successSelector??'';
    if(typeof successSelector!=='string'||successSelector.length>256||/[\u0000-\u001f\u007f]/.test(successSelector))throw configError();
    sites.push({id:site.id,label:label(site.label,site.id),url:safeRuntimeUrl(site.url),accountHint,profile,successSelector,loginButton:site.loginButton===undefined||site.loginButton===''?'':label(site.loginButton,'',128)});
  }
  return {version:1,apps,sites};
}
export function readRuntimeApps(dataDir) {
  const file=path.join(dataDir,'runtime-apps.json');
  let stat;try{stat=fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return normalizeRuntimeApps();throw configError();}
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>65536)throw configError();
  try{return normalizeRuntimeApps(JSON.parse(fs.readFileSync(file,'utf8')));}catch{throw configError();}
}
export function publicRuntimeApps(config,scope) {
  if(!scope?.id)return null;
  return {apps:config.apps.map(({id,label,url})=>({id,label,url}))};
}
