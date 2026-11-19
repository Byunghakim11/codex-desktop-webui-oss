import { randomBytes,createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ProjectFiles } from './project-files.js';
import { WorkbookService } from './workbook-service.js';
import { WorkbookRunner } from './workbook-runner.js';
import { WebsiteLoginService } from './website-login.js';
import { AsideLoginDriver } from './aside-login-driver.js';

const error=code=>Object.assign(new Error(code),{code});
const objectSchema=properties=>({type:'object',properties,additionalProperties:false});
export const NATIVE_WORKBENCH_TOOLS=[
  {name:'workbook_roots',description:'List project roots supplied by the native MCP client. No WebUI tab or model API key is used.',inputSchema:objectSchema({}),annotations:{readOnlyHint:true}},
  {name:'workbook_read',description:'Read a bounded, read-only XLSX page from a native-client project root. Formulas are cached data, never executed.',inputSchema:{...objectSchema({root:{type:'string',pattern:'^[a-f0-9]{64}$'},path:{type:'string',minLength:1,maxLength:4096},sheet:{type:'string',minLength:1,maxLength:1024},rowStart:{type:'integer',minimum:1,maximum:1048576},columnStart:{type:'integer',minimum:1,maximum:16384},rowCount:{type:'integer',minimum:1,maximum:200},columnCount:{type:'integer',minimum:1,maximum:50}}),required:['root','path']},annotations:{readOnlyHint:true}},
  {name:'website_login',description:'Request native approval before one login attempt in an existing host Aside browser tab/profile. Only configured sites. No passwords/codes returned. Decline/cancel never opens or clicks the browser.',inputSchema:{...objectSchema({siteId:{type:'string'}}),required:['siteId']},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true}}
];

// Standard stdio MCP: the client owns tool-call routing and elicitation display.
// The opaque origin below is one actual protocol call on this owned stdio channel;
// a model-supplied threadId is never accepted as authentication. The server does
// not claim stdio supplies a globally trusted native conversation identifier.
export class NativeWorkbenchSession {
  constructor({send,dataDir,sites=[],loginDriver=new AsideLoginDriver(),readRoots,readWorkbook,elicit}={}) {
    this.send=send;this.dataDir=dataDir;this.id=randomBytes(16).toString('hex');this.sequence=0;
    this.pending=new Map();this.calls=new Map();this.seen=new Map();this.capabilities=null;this.closed=false;
    this.runner=new WorkbookRunner();this.login=new WebsiteLoginService({sites,driver:loginDriver});
    this.readRoots=readRoots??(signal=>this.ask('roots/list',{},signal));this.workbookOverride=readWorkbook;
    this.elicitOverride=elicit;
  }
  ask(method,params,signal) {
    if(this.closed||signal?.aborted)return Promise.reject(error('ABORTED'));
    return new Promise((resolve,reject)=>{
      const id=`workbench-${++this.sequence}`;
      const abort=()=>{clearTimeout(timer);this.pending.delete(id);signal?.removeEventListener('abort',abort);reject(error('ABORTED'));};
      const timer=setTimeout(()=>{this.pending.delete(id);signal?.removeEventListener('abort',abort);reject(error('NATIVE_CLIENT_TIMEOUT'));},300000);timer.unref();
      const finish=(value,failed)=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);this.pending.delete(id);failed?reject(error('NATIVE_CLIENT_DECLINED')):resolve(value);};
      this.pending.set(id,{finish,abort:()=>finish(null,true)});signal?.addEventListener('abort',abort,{once:true});
      this.send({jsonrpc:'2.0',id,method,params});
    });
  }
  async roots(signal) {
    if(!this.capabilities?.roots&&!this.workbookOverride)throw error('NATIVE_ROOTS_UNAVAILABLE');
    const result=await this.readRoots(signal);
    if(!Array.isArray(result?.roots)||result.roots.length>32)throw error('NATIVE_ROOTS_INVALID');
    return result.roots.map((entry,index)=>{
      let value;try{const url=new URL(entry.uri);if(url.protocol!=='file:'||url.host)throw Error();value=fileURLToPath(url);}catch{throw error('NATIVE_ROOTS_INVALID');}
      return {id:createHash('sha256').update(value).digest('hex'),path:value,label:path.basename(value)||`Project ${index+1}`};
    });
  }
  async call(id,params,signal) {
    if(!params||!NATIVE_WORKBENCH_TOOLS.some(tool=>tool.name===params.name))throw error('TOOL_NOT_FOUND');
    const args=params.arguments??{};
    if(!args||typeof args!=='object'||Array.isArray(args))throw error('INVALID_ARGUMENT');
    const schema=NATIVE_WORKBENCH_TOOLS.find(tool=>tool.name===params.name).inputSchema;
    if(Object.keys(args).some(key=>!Object.hasOwn(schema.properties,key))||(schema.required??[]).some(key=>args[key]===undefined))throw error('INVALID_ARGUMENT');
    for(const [key,value]of Object.entries(args)) {
      const rule=schema.properties[key];
      if(rule.type==='integer'&&(!Number.isInteger(value)||value<(rule.minimum??0)||value>(rule.maximum??Number.MAX_SAFE_INTEGER)))throw error('INVALID_ARGUMENT');
      if(rule.type==='string'&&(typeof value!=='string'||value.length<(rule.minLength??1)||value.length>(rule.maxLength??256)||(rule.pattern&&!new RegExp(rule.pattern).test(value))))throw error('INVALID_ARGUMENT');
    }
    if(params.name==='website_login') {
      if(!this.capabilities?.elicitation&&!this.elicitOverride)throw error('NATIVE_ELICITATION_UNAVAILABLE');
      return this.login.run({principalId:this.id,callId:`${typeof id}:${String(id)}`},args,this.elicitOverride??(request=>this.ask('elicitation/create',request,signal)),signal);
    }
    const roots=await this.roots(signal);
    if(params.name==='workbook_roots')return {roots:roots.map(({id,label})=>({id,label}))};
    const project=roots.find(root=>root.id===args.root);if(!project)throw error('INVALID_ARGUMENT');
    const query={...args};delete query.root;
    if(this.workbookOverride)return this.workbookOverride(project,query,signal);
    const threadId=`native-workbook-${createHash('sha256').update(project.path).digest('hex')}`;
    const files=new ProjectFiles({dataDir:this.dataDir,readThread:async id=>id===threadId?{id,cwd:project.path}:null});
    const scope={id:this.id,threadFilterCwd:project.path,authMode:'native-stdio'};
    const context=await files.context(scope,{threadId},signal);
    const service=new WorkbookService({files,runner:this.runner});
    return service.read(scope,{...query,threadId,rootRevision:context.rootRevision},signal);
  }
  async receive(message) {
    if(this.closed||message?.jsonrpc!=='2.0')return;
    if(!message.method) {this.pending.get(message.id)?.finish(message.result,Boolean(message.error));return;}
    if(message.method==='notifications/cancelled'){this.calls.get(message.params?.requestId)?.abort();return;}
    if(message.id===undefined)return;
    const id=message.id;
    if(!['string','number'].includes(typeof id)||String(id).length>128)return;
    if(this.calls.size>=8){this.send({jsonrpc:'2.0',id,error:{code:-32000,message:'Native workbench is busy'}});return;}
    for(const [oldId,created]of this.seen)if(!this.calls.has(oldId)&&created+600000<=Date.now())this.seen.delete(oldId);
    if(this.seen.has(id)){this.send({jsonrpc:'2.0',id,error:{code:-32600,message:'Duplicate request id'}});return;}
    if(this.seen.size>=2048){this.send({jsonrpc:'2.0',id,error:{code:-32000,message:'Native session request capacity reached'}});return;}
    this.seen.set(id,Date.now());
    const abort=new AbortController();this.calls.set(id,abort);
    try {
      let result;
      if(message.method==='initialize'){
        if(this.capabilities)throw error('ALREADY_INITIALIZED');
        this.capabilities=message.params?.capabilities??{};
        result={protocolVersion:'2025-11-25',capabilities:{tools:{listChanged:false}},serverInfo:{name:'codex-native-workbench',version:'0.1.0'}};
      }else {
        if(!this.capabilities)throw error('NOT_INITIALIZED');
        if(message.method==='ping')result={};
        else if(message.method==='tools/list')result={tools:NATIVE_WORKBENCH_TOOLS.map(tool=>{
          if(tool.name!=='website_login'||!this.login.sites.size)return tool;
          // Let the native model discover the registered IDs without reading
          // the private registry's account, profile or target URL fields.
          return {...tool,inputSchema:{...tool.inputSchema,properties:{siteId:{...tool.inputSchema.properties.siteId,enum:[...this.login.sites.keys()]}}}};
        })};
        else if(message.method==='tools/call')result={content:[{type:'text',text:JSON.stringify(await this.call(id,message.params,abort.signal))}]};
        else throw error('METHOD_NOT_FOUND');
      }
      if(!this.closed)this.send({jsonrpc:'2.0',id,result});
    }catch(cause){
      const code=/^[A-Z_]{1,64}$/.test(cause?.code??'')?cause.code:'WORKBENCH_UNAVAILABLE';
      if(!this.closed)this.send({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:JSON.stringify({error:code})}]}});
    }finally{this.calls.delete(id);}
  }
  close() {
    if(this.closed)return;this.closed=true;
    for(const abort of this.calls.values())abort.abort();
    for(const pending of this.pending.values())pending.abort();
    this.pending.clear();this.runner.dispose();
  }
}
