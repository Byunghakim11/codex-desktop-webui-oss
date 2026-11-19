import { randomBytes,timingSafeEqual } from 'node:crypto';

const UPSTREAM='http://127.0.0.1:10100';
const API_ROOTS=new Set(['status','providers','models','combos','usage','logs','subagents','model-settings','fallback','codex-auth','routing','preferences','stats','config','v2']);
// Required by the installed original dashboard. These exact observation paths
// do not expose their settings mutations or sibling system-management routes.
const OBSERVATION_ROUTES=new Set(['/api/settings','/api/system/health','/api/system/memory','/api/native-reasoning-retention']);
// Exact settings roots used by the installed original Models/Subagents views.
for(const name of ['selected-models','provider-context-caps','model-presets','model-discovery','shadow-call-settings','auto-review-settings','sidecar-settings','provider-quotas','startup-health','effort-caps','subagent-models','subagent-profiles','subagent-routing'])API_ROOTS.add(name);
const LOCAL_ONLY=/^\/api\/(?:stop|update|keys|storage|export|client-integrations|link|remote-workspace|machine|claude-intercept)(?:\/|$)|^\/api\/codex\/desktop-compatibility(?:\/|$)/;
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const fail=(status,code)=>new Response(JSON.stringify({error:code}),{status,headers:{'content-type':'application/json','cache-control':'private, no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'}});
const freshHeaders=type=>new Headers({'content-type':type||'application/octet-stream','cache-control':'private, no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"frame-ancestors 'none'; base-uri 'self'; object-src 'none'"});
async function readBounded(body,maxBytes,signal) {
  if(!body)return new Uint8Array();
  const reader=body.getReader(),chunks=[];let size=0;
  const cancel=()=>{void reader.cancel().catch(()=>{});};signal?.addEventListener('abort',cancel,{once:true});
  try {for(;;){if(signal?.aborted)throw Error('ABORTED');const {value,done}=await reader.read();if(signal?.aborted)throw Error('ABORTED');if(done)break;size+=value.byteLength;if(size>maxBytes)throw Error('RELAY_LIMIT');chunks.push(value);}return Buffer.concat(chunks,size);}
  catch(error){await reader.cancel().catch(()=>{});throw error;}finally{signal?.removeEventListener('abort',cancel);reader.releaseLock();}
}

// An optional separately protected UI entry for the EXISTING local OpenCodex
// process. No admin token is read, no inference request is proxied, no provider
// setting is changed by startup. Native GUI session credentials stay in memory
// on this host; the browser receives a separate owner-bound gateway capability.
export function createOpenCodexUiRelay({publicOrigin,authenticate,fetchImpl=fetch,now=Date.now}={}) {
  const publicUrl=new URL(publicOrigin);
  if(publicUrl.protocol!=='https:'||publicUrl.origin!==publicOrigin||publicUrl.username||publicUrl.password||typeof authenticate!=='function')throw Error('Invalid UI relay configuration');
  const sessions=new Map(),waiting=[];let active=0;
  const takeSlot=signal=>{
    if(signal.aborted)return Promise.reject(Error('ABORTED'));
    if(active<8&&!waiting.length){active++;return Promise.resolve();}
    if(waiting.length>=32)return Promise.reject(Object.assign(Error('UI_RELAY_BUSY'),{code:'UI_RELAY_BUSY'}));
    return new Promise((resolve,reject)=>{
      const entry={grant:null,abort:null};
      entry.abort=()=>{const index=waiting.indexOf(entry);if(index>=0)waiting.splice(index,1);signal.removeEventListener('abort',entry.abort);reject(Error('ABORTED'));};
      entry.grant=()=>{signal.removeEventListener('abort',entry.abort);active++;resolve();};
      waiting.push(entry);signal.addEventListener('abort',entry.abort,{once:true});
    });
  };
  const releaseSlot=()=>{active--;const next=waiting.shift();if(next)next.grant();};
  return async function relay(request) {
    const url=new URL(request.url),method=request.method;
    if(url.origin!==publicOrigin||request.url.length>8192||/%(?:2f|5c|00)/i.test(url.pathname)||url.pathname.includes('\\'))return fail(403,'UI_RELAY_DENIED');
    let identity;try{identity=await authenticate(request);}catch{return fail(401,'ACCESS_REQUIRED');}
    if(typeof identity?.email!=='string'||!identity.email||!Number.isFinite(identity.expiresAt)||identity.expiresAt*1000<=now())return fail(401,'ACCESS_REQUIRED');
    const owner=identity.email.trim().toLowerCase();
    for(const [id,session]of sessions)if(session.expires<=now())sessions.delete(id);
    const api=url.pathname.startsWith('/api/');
    const apiRoot=url.pathname.split('/')[2];
    const bootstrap=(url.pathname==='/'||url.pathname==='/opencodex-session')&&method==='GET';
    const health=url.pathname==='/healthz'&&['GET','HEAD'].includes(method);
    const asset=/^\/(?:assets\/[A-Za-z0-9_./-]+\.(?:js|css|woff2?|ttf|png|svg)|provider-icons\/[A-Za-z0-9_.-]+\.(?:svg|png)|(?:favicon|logo)\.(?:png|svg)|icons\.svg)$/.test(url.pathname);
    const observation=OBSERVATION_ROUTES.has(url.pathname);
    if(LOCAL_ONLY.test(url.pathname)||(api&&!API_ROOTS.has(apiRoot)&&!observation)||(observation&&method!=='GET')||(!api&&!bootstrap&&!asset&&!health)||(!api&&!['GET','HEAD'].includes(method)))return fail(403,'UI_ROUTE_NOT_EXPOSED');
    if(apiRoot==='config'&&(url.pathname!=='/api/config'||method!=='GET'))return fail(403,'UI_ROUTE_NOT_EXPOSED');
    if(apiRoot==='v2'&&(url.pathname!=='/api/v2'||method!=='GET'))return fail(403,'UI_ROUTE_NOT_EXPOSED');
    if(!['GET','HEAD','POST','PUT','PATCH','DELETE'].includes(method))return fail(405,'METHOD_NOT_ALLOWED');
    const incomingOrigin=request.headers.get('origin');
    if(incomingOrigin&&incomingOrigin!==publicOrigin)return fail(403,'UI_ORIGIN_DENIED');
    const headers=new Headers({accept:request.headers.get('accept')||'*/*'});
    let gatewaySession;
    const type=request.headers.get('content-type');if(type)headers.set('content-type',type);
    if(api) {
      const key=request.headers.get('x-opencodex-api-key')||request.headers.get('authorization')?.replace(/^Bearer /i,'');
      const session=sessions.get(key);
      if(!session||session.owner!==owner||session.expires<=now())return fail(401,'UI_SESSION_REQUIRED');
      gatewaySession=session;
      if(request.headers.get('x-opencodex-gui-origin')!==publicOrigin)return fail(403,'UI_ORIGIN_DENIED');
      if(!['GET','HEAD'].includes(method)&&(incomingOrigin!==publicOrigin||!same(request.headers.get('x-opencodex-csrf-token'),session.csrf)))return fail(403,'UI_CSRF_DENIED');
      headers.set('x-opencodex-api-key',session.nativeToken);
      headers.set('x-opencodex-gui-origin',UPSTREAM);
      headers.set('origin',UPSTREAM);
      if(!['GET','HEAD'].includes(method))headers.set('x-opencodex-csrf-token',session.nativeCsrf);
    }
    const abort=new AbortController(),cancel=()=>abort.abort();request.signal.addEventListener('abort',cancel,{once:true});
    const timer=setTimeout(cancel,20000);timer.unref();
    let acquired=false;
    try {
      if(request.signal.aborted)abort.abort();
      await takeSlot(abort.signal);acquired=true;
      if(identity.expiresAt*1000<=now())return fail(401,'ACCESS_REQUIRED');
      if(gatewaySession?.expires<=now())return fail(401,'UI_SESSION_REQUIRED');
      const body=['GET','HEAD'].includes(method)?undefined:await readBounded(request.body,1048576,abort.signal);
      if(request.signal.aborted)return fail(499,'ABORTED');
      if(identity.expiresAt*1000<=now())return fail(401,'ACCESS_REQUIRED');
      if(gatewaySession?.expires<=now())return fail(401,'UI_SESSION_REQUIRED');
      const target=new URL(UPSTREAM);target.pathname=url.pathname;target.search=url.search;
      const response=await fetchImpl(target,{method,headers,body,redirect:'manual',signal:abort.signal});
      // Redirects and cookies cannot carry owner/native credentials to another
      // service. OAuth/manual sign-in belongs to the approved host login flow.
      if(response.status>=300&&response.status<400)return fail(502,'UI_REDIRECT_REFUSED');
      const bytes=await readBounded(response.body,8*1048576,abort.signal),responseType=response.headers.get('content-type');
      if(bootstrap) {
        if(response.status!==200||!responseType?.includes('text/html'))return fail(503,'LOCAL_GUI_SESSION_UNAVAILABLE');
        let html=Buffer.from(bytes).toString('utf8');
        const names=['token','csrf','origin','server-origin'],native={};
        for(const name of names) {
          const match=html.match(new RegExp(`<meta name="opencodex-session-${name}" content="([^"]+)">`));
          if(!match)return fail(503,'LOCAL_GUI_SESSION_UNAVAILABLE');native[name]=match[1];
        }
        if(native.origin!==UPSTREAM||native['server-origin']!==UPSTREAM||!/^[\w.:-]{16,512}$/.test(native.token)||!/^[\w.:-]{16,512}$/.test(native.csrf))return fail(503,'LOCAL_GUI_SESSION_UNAVAILABLE');
        if(sessions.size>=64)return fail(429,'UI_SESSION_CAPACITY');
        // The installed GUI explicitly recognizes this protocol prefix. The
        // value remains a new gateway capability, never the native token.
        const key='ocx_session_'+randomBytes(32).toString('base64url'),csrf=randomBytes(32).toString('base64url');
        sessions.set(key,{owner,csrf,nativeToken:native.token,nativeCsrf:native.csrf,expires:Math.min(now()+240000,identity.expiresAt*1000)});
        for(const [name,value]of Object.entries({token:key,csrf,origin:publicOrigin,'server-origin':publicOrigin}))html=html.replace(new RegExp(`(<meta name="opencodex-session-${name}" content=")[^"]+(">)`),(_match,left,right)=>left+value+right);
        if(html.includes(native.token)||html.includes(native.csrf)){sessions.delete(key);return fail(503,'LOCAL_GUI_SESSION_UNAVAILABLE');}
        return new Response(html,{headers:freshHeaders('text/html; charset=utf-8')});
      }
      if(api||health){
        if(bytes.length){try{JSON.parse(Buffer.from(bytes).toString('utf8'));}catch{return fail(502,'UI_JSON_REQUIRED');}}
        const safe=freshHeaders('application/json; charset=utf-8');safe.set('content-security-policy',"sandbox; default-src 'none'; frame-ancestors 'none'");
        return new Response(method==='HEAD'||[204,205,304].includes(response.status)?null:bytes,{status:response.status,headers:safe});
      }
      // No upstream cookies, CORS, encoding, length or credential headers are
      // copied. Fetch may already have decompressed the bounded response body.
      return new Response(method==='HEAD'||[204,205,304].includes(response.status)?null:bytes,{status:response.status,headers:freshHeaders(responseType)});
    }catch(error){return error?.code==='UI_RELAY_BUSY'?fail(429,'UI_RELAY_BUSY'):fail(abort.signal.aborted?504:502,'UI_UPSTREAM_UNAVAILABLE');}
    finally{clearTimeout(timer);request.signal.removeEventListener('abort',cancel);if(acquired)releaseSlot();}
  };
}
