// Owns one browser transport. Reconnection restores reads; it never replays a
// chat submission, approval, file write or other application mutation.
export function createSocketSession({url,createSocket=value=>new WebSocket(value),onSocket=()=>{},onOpen=()=>{},onMessage=()=>{},onDisconnect=()=>{},onState=()=>{},onError=()=>{},onObservation=()=>{},probeAuth=async()=>"unavailable",online=()=>globalThis.navigator?.onLine!==false,visible=()=>!globalThis.document?.hidden,now=()=>globalThis.performance?.now?.()??Date.now(),setTimer=(fn,ms)=>setTimeout(fn,ms),clearTimer=id=>clearTimeout(id),random=Math.random,connectTimeoutMs=10000,heartbeatMs=20000,pongTimeoutMs=20000,probeTimeoutMs=6500,retryBaseMs=750,retryMaxMs=15000}={}){
 let socket=null,generation=0,disposed=false,blocked=false,attempts=0,openedAt=0,wasOpen=false;
 let retryTimer=null,connectTimer=null,pulseTimer=null,pongTimer=null,awaiting=null,pongBudget=null,sequence=0,authEpoch=null,knownOnline=online();
 const invoke=(fn,...args)=>{try{const result=fn(...args);if(result?.catch)result.catch(onError);}catch(error){onError(error);}};
 const clear=name=>{const id=name==="retry"?retryTimer:name==="connect"?connectTimer:name==="pulse"?pulseTimer:pongTimer;if(id!==null)clearTimer(id);if(name==="retry")retryTimer=null;else if(name==="connect")connectTimer=null;else if(name==="pulse")pulseTimer=null;else pongTimer=null;};
 const clearLink=()=>{for(const name of ["connect","pulse","pong"])clear(name);awaiting=null;pongBudget=null;};
 function schedule(){
  if(disposed||blocked||socket||retryTimer!==null)return;
  if(!online()){invoke(onState,"offline");return;}
  const delay=Math.round(Math.min(retryMaxMs,retryBaseMs*2**Math.min(attempts,6))*(0.8+random()*0.4));
  invoke(onState,"reconnecting");retryTimer=setTimer(()=>{retryTimer=null;connect();},delay);
 }
 async function checkAuth(epoch){
  if(authEpoch===epoch)return;authEpoch=epoch;
  let timer;let result="unavailable";
  try{result=await Promise.race([Promise.resolve().then(probeAuth),new Promise(resolve=>{timer=setTimer(()=>resolve("unavailable"),probeTimeoutMs);})]);}catch{}finally{if(timer!==undefined)clearTimer(timer);if(authEpoch===epoch)authEpoch=null;}
  if(disposed||generation!==epoch||socket)return;
  if(result==="auth-required"){blocked=true;invoke(onState,"auth-required");return;}
  if(result==="valid")blocked=false;
  schedule();
 }
 function retire(target,reason="disconnected",skipProbe=false){
  if(disposed||socket!==target)return;
  const opened=wasOpen;
  if(opened&&now()-openedAt>=30000)attempts=0;else attempts++;
  socket=null;wasOpen=false;generation++;const epoch=generation;clearLink();
  invoke(onSocket,null);invoke(onDisconnect,{reason,opened});
  try{target.close(1000,"Reconnecting");}catch{}
  if(!online()){invoke(onState,"offline");return;}
  invoke(onState,"reconnecting");
  if(skipProbe)schedule();else void checkAuth(epoch);
 }
 function nextPulse(){clear("pulse");if(disposed||!socket||socket.readyState!==1||!visible()||awaiting!==null)return;pulseTimer=setTimer(()=>{pulseTimer=null;ping();},heartbeatMs);}
 function pausePong(){
  if(pongBudget&&!pongBudget.paused){const left=pongBudget.due-now();pongBudget.remainingMs=Math.max(0,left);pongBudget.overdueBy=Math.max(0,-left);pongBudget.paused=true;}
  clear('pong');
 }
 function armPong(current,nonce,budget){
  if(disposed||socket!==current||awaiting!==nonce||pongBudget!==budget)return;
  clear('pong');budget.due=now()+budget.remainingMs;budget.paused=!visible();
  if(budget.paused)return;
  pongTimer=setTimer(()=>{
   pongTimer=null;if(socket!==current||awaiting!==nonce||pongBudget!==budget)return;
   if(!visible()){pausePong();return;}
   // A delayed renderer cannot dispatch a queued pong. Give it one fresh,
   // bounded round after a measured scheduling gap, not endless grace.
   const lateBy=now()-budget.due+budget.overdueBy;
   if(!budget.afterStall&&lateBy>Math.min(1000,pongTimeoutMs/4)){
    awaiting=null;pongBudget=null;
    invoke(onObservation,{event:'probe-delayed',latenessMs:Math.min(60000,Math.max(0,Math.round(lateBy)))});
    ping(true);return;
   }
   retire(current,"heartbeat-timeout");
  },budget.remainingMs);
 }
 function ping(afterStall=false){
  const current=socket;if(disposed||!current||current.readyState!==1||awaiting!==null||(!visible()&&wasOpen))return;
  clear('pulse');const nonce=`${generation}-${++sequence}`;awaiting=nonce;
  const budget={remainingMs:pongTimeoutMs,due:now()+pongTimeoutMs,afterStall,paused:false,overdueBy:0};pongBudget=budget;
  try{current.send(JSON.stringify({type:'webui-ping',nonce}));}catch{retire(current,'send-failed');return;}
  armPong(current,nonce,budget);
 }
 function connect(){
  if(disposed||blocked||socket)return;
  clear("retry");if(!online()){invoke(onState,"offline");return;}
  const epoch=++generation;let current;
  try{current=createSocket(typeof url==="function"?url():url);}catch(error){attempts++;invoke(onError,error);schedule();return;}
  socket=current;wasOpen=false;invoke(onSocket,current);invoke(onState,"connecting");
  connectTimer=setTimer(()=>{connectTimer=null;if(socket===current&&generation===epoch&&!wasOpen&&current.readyState!==1)retire(current,"connect-timeout");},connectTimeoutMs);
  current.addEventListener("open",()=>{
   if(disposed||socket!==current||generation!==epoch)return;
   // An HTTP upgrade is not yet an application round trip. Do not dispatch
   // bootstrap reads into a path whose replies are still unavailable.
   clear("connect");ping();
  });
  current.addEventListener("message",event=>{
   if(disposed||socket!==current||generation!==epoch)return;
   let value;try{value=JSON.parse(event.data);}catch{invoke(onError,new Error("INVALID_SOCKET_MESSAGE"));return;}
   if(value?.type==="webui-pong"){
    if(value.nonce===awaiting){
     awaiting=null;pongBudget=null;clear("pong");
     if(!wasOpen){wasOpen=true;openedAt=now();invoke(onState,"connected");invoke(onOpen,current);}
     nextPulse();
    }return;
   }
   invoke(onMessage,value,typeof event.data==="string"?event.data:"");
  });
  current.addEventListener("close",event=>{
   // A peer's free-form reason may contain private URLs. Only protocol fields
   // are observed, including closes queued after a transport error.
   invoke(onObservation,{event:"close",code:Number.isInteger(event?.code)&&event.code>=1000&&event.code<=4999?event.code:null,wasClean:event?.wasClean===true});
   retire(current,"disconnected");
  });
  current.addEventListener("error",()=>{
   if(disposed||socket!==current||generation!==epoch)return;
   retire(current,"transport-error");
  });
 }
 function checkLiveness(){
  if(disposed)return;
  if(blocked){void checkAuth(generation);return;}
  if(socket?.readyState===1){if(pongBudget?.paused&&visible())armPong(socket,awaiting,pongBudget);else ping();return;}
  if(!socket&&!blocked&&retryTimer===null&&authEpoch===null)connect();
 }
 function onlineChanged(){
  if(disposed)return;
  const isOnline=online(),becameOnline=isOnline&&!knownOnline;knownOnline=isOnline;
  if(!isOnline){if(socket)retire(socket,"offline",true);clear("retry");invoke(onState,"offline");return;}
  if(becameOnline)clear('retry');
  checkLiveness();
 }
 function visibilityChanged(){
  if(disposed)return;
  if(visible())checkLiveness();else{clear('pulse');pausePong();}
 }
 function retry(){if(disposed)return;blocked=false;clear("retry");if(!socket)connect();else checkLiveness();}
 function dispose(){
  if(disposed)return;disposed=true;generation++;for(const name of ["retry","connect","pulse","pong"])clear(name);
  const previous=socket;socket=null;awaiting=null;pongBudget=null;try{previous?.close(1000,"Page closed");}catch{}invoke(onSocket,null);
 }
 return {connect,retry,checkLiveness,onlineChanged,visibilityChanged,dispose,getSocket:()=>socket,getState:()=>({connected:Boolean(socket?.readyState===1&&wasOpen),authRequired:blocked,retryScheduled:retryTimer!==null,generation})};
}
