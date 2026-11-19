import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {readRemoteBridgeConfig} from './remote-bridge-config.js';
import {createRemoteBridge} from './remote-bridge.js';
import {AccessVerifierUnavailableError} from './cloudflare-access.js';

export function createRemoteIdentityResolver({accessConfig,authenticator,resolveActiveScope,now=Date.now}){
  return async request=>{
    if(!accessConfig)return null;
    const assertion=request.headers.get('cf-access-jwt-assertion');
    if(!assertion||Buffer.byteLength(assertion)>16384)return null;
    let identity;
    try{identity=await authenticator.authenticateRequest({headers:{'cf-access-jwt-assertion':assertion}});}
    catch(error){if(error instanceof AccessVerifierUnavailableError)throw error;return null;}
    if(!identity?.subject||!Number.isSafeInteger(identity.expiresAt)||identity.expiresAt<=Math.floor(now()/1000))return null;
    const scope=await resolveActiveScope(identity);if(!scope?.id)return null;
    return {scopeId:scope.id,email:identity.email,subject:identity.subject,expiresAt:identity.expiresAt,assertion};
  };
}

const json=(res,status,code)=>{if(res.headersSent||res.destroyed)return;res.writeHead(status,{'content-type':'application/json','cache-control':'private, no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify({code}));};

export function createRemoteBridgeHttp({dataDir,accessConfig,authenticator,resolveActiveScope,onEvent}){
  const config=readRemoteBridgeConfig(dataDir),authenticate=createRemoteIdentityResolver({accessConfig,authenticator,resolveActiveScope});
  const trace=new AsyncLocalStorage(),recent=[];
  function observe(event){
    const code=typeof event.code==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(event.code)?event.code:null;
    const stage=code?.includes('ABORTED')?'request-cancelled':code?.includes('VERIFIER')?'auth-service':code?.includes('AUTH')||code==='ACCESS_DENIED'?'authentication':code?.includes('CSRF')||code?.includes('ORIGIN')?'request-validation':code?.includes('PROOF')||code?.includes('SESSION_REQUIRED')?'session-proof':code?.includes('TIMEOUT')?'deadline':code?.includes('UPSTREAM')||code?.includes('ISSUER')?'ticket-upstream':'response';
    const entry={at:new Date().toISOString(),requestId:trace.getStore()||null,status:Number(event.status)||0,stage,code,durationMs:Math.max(0,Math.round(Number(event.durationMs)||0))};
    recent.push(entry);if(recent.length>50)recent.shift();
    try{onEvent?.(entry);}catch{/* Diagnostics never alter a response. */}
  }
  const bridge=config&&accessConfig?createRemoteBridge({...config,authenticate,onEvent:observe}):null;
  return {
    publicConfigFor(scope){return bridge&&scope?.authMode==='cloudflare-access'?{viewerPath:'/_remote/',loginPath:'/',authMode:'shared'}:null;},
    async serve(req,res,url){
      const raw=String(req.url||'/'),claimed=raw.startsWith('/_remote')||url.pathname.startsWith('/_remote')||url.pathname==='/api/remote/status';if(!claimed)return false;
      const requestId=randomUUID();res.setHeader('x-codex-remote-request-id',requestId);
      // Reject raw traversal before WHATWG URL normalization can hide it.
      if(!raw.startsWith('/')||raw.startsWith('//')||raw.length>8192||raw.includes('?')||raw.includes('#')||raw.includes('\\')||/%(?:2e|2f|5c|00)/i.test(raw)||raw.split('/').some(x=>x==='.'||x==='..')){json(res,403,'REMOTE_ROUTE_DENIED');return true;}
      if(req.rawHeaders?.filter((name,index)=>index%2===0&&name.toLowerCase()==='cf-access-jwt-assertion').length>1){json(res,401,'ACCESS_ASSERTION_MISSING');return true;}
      const cancel=new AbortController(),abort=()=>cancel.abort();req.once('aborted',abort);res.once('close',abort);
      try{
        const headers=new Headers();for(const[name,value]of Object.entries(req.headers)){if(value!==undefined)headers.set(name,Array.isArray(value)?value.join(', '):String(value));}
        const request=new Request(new URL(raw,config?.publicOrigin||'https://disabled.example.invalid'),{method:req.method,headers,signal:cancel.signal,...(!['GET','HEAD'].includes(req.method)?{body:Readable.toWeb(req),duplex:'half'}:{})});
        if(url.pathname==='/api/remote/status'){
          if(req.method!=='GET'){json(res,405,'METHOD_NOT_ALLOWED');return true;}
          const identity=await authenticate(request);if(!identity){json(res,401,'ACCESS_ASSERTION_MISSING');return true;}
          res.writeHead(200,{'content-type':'application/json','cache-control':'private, no-store','x-content-type-options':'nosniff'});
          res.end(JSON.stringify({configured:Boolean(bridge),authMode:'shared',accessExpiresAt:identity.expiresAt,...(bridge?{status:bridge.getStatus(),recent}:{} )}));return true;
        }
        if(!bridge){const identity=await authenticate(request);json(res,identity?503:401,identity?'REMOTE_NOT_CONFIGURED':'ACCESS_ASSERTION_MISSING');return true;}
        const response=await trace.run(requestId,()=>bridge.handle(request));if(res.destroyed)return true;
        res.writeHead(response.status,Object.fromEntries(response.headers));
        if(response.body)await pipeline(Readable.fromWeb(response.body),res);else res.end();
      }catch(error){json(res,error instanceof AccessVerifierUnavailableError?503:500,error instanceof AccessVerifierUnavailableError?'ACCESS_VERIFIER_UNAVAILABLE':'REMOTE_UNAVAILABLE');}
      finally{req.off('aborted',abort);res.off('close',abort);}
      return true;
    },
    dispose(){bridge?.dispose();}
  };
}
