import test from "node:test";import assert from "node:assert/strict";import {createSocketSession} from "../public/socket-session.js";
const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};
function fixture(overrides={}){
 let time=0,next=0,isOnline=true,isVisible=true,auth="valid";const jobs=new Map(),sockets=[],states=[],messages=[],disconnects=[];
 const clock={set(fn,ms){const id=++next;jobs.set(id,{fn,at:time+ms});return id;},clear(id){jobs.delete(id);},async advance(ms){const end=time+ms;for(let n=0;n<1000;n++){const entry=[...jobs].filter(([,j])=>j.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!entry)break;time=entry[1].at;jobs.delete(entry[0]);entry[1].fn();await flush();}time=end;await flush();}};
 class Socket{constructor(){this.readyState=0;this.listeners={};this.sent=[];this.closed=false;sockets.push(this);}addEventListener(type,fn){this.listeners[type]=fn;}send(text){if(this.readyState!==1)throw Error("closed");this.sent.push(JSON.parse(text));}close(){this.closed=true;this.readyState=3;this.listeners.close?.({});}open(confirm=true){this.readyState=1;this.listeners.open?.({});const initial=this.sent.at(-1);if(confirm&&initial?.type==='webui-ping'){this.message({type:'webui-pong',nonce:initial.nonce});this.sent.length=0;}}message(value){this.listeners.message?.({data:JSON.stringify(value)});}}
 clock.starve=async ms=>{time+=ms;const ready=[...jobs].filter(([,j])=>j.at<=time).sort((a,b)=>a[1].at-b[1].at);for(const[id,job]of ready){if(!jobs.has(id))continue;jobs.delete(id);job.fn();await flush();}};
 const session=createSocketSession({url:()=>"wss://synthetic.invalid/ws?token=synthetic-retained",createSocket:()=>new Socket(),now:()=>time,setTimer:clock.set,clearTimer:clock.clear,random:()=>0.5,online:()=>isOnline,visible:()=>isVisible,probeAuth:async()=>typeof auth==="function"?auth():auth,onState:value=>states.push(value),onMessage:value=>messages.push(value),onDisconnect:value=>disconnects.push(value),connectTimeoutMs:10,heartbeatMs:20,pongTimeoutMs:15,probeTimeoutMs:8,retryBaseMs:2,retryMaxMs:20,...overrides});
 return {session,clock,sockets,states,messages,disconnects,setOnline:value=>isOnline=value,setVisible:value=>isVisible=value,setAuth:value=>auth=value};
}

test('application bootstrap waits for a matching end-to-end pong after the transport opens',()=>{
 let opens=0;const f=fixture({onOpen:()=>opens++});try{f.session.connect();const socket=f.sockets[0];socket.open(false);
 assert.equal(opens,0);assert.equal(f.session.getState().connected,false);
 socket.message({type:'hello',desktopBridgeConnected:true});assert.equal(opens,0);
 socket.message({type:'webui-pong',nonce:'wrong'});assert.equal(opens,0);
 socket.message({type:'webui-pong',nonce:socket.sent.at(-1).nonce});assert.equal(opens,1);assert.equal(f.session.getState().connected,true);
 }finally{f.session.dispose();}
});

test('a black-holed new transport cannot start metadata reads and leave their send gate hanging',async()=>{
 let reads=0;const f=fixture({onOpen:()=>reads++});try{f.session.connect();const socket=f.sockets[0];socket.open(false);
 await f.clock.advance(15);assert.equal(socket.closed,true);assert.equal(reads,0);await f.clock.advance(5);
 const recovered=f.sockets.at(-1);recovered.open();assert.equal(reads,1);assert.equal(f.session.getState().connected,true);
 assert.equal(socket.sent.every(m=>m.type==='webui-ping'),true);
 }finally{f.session.dispose();}
});

test('a transport opened in the background can confirm its initial handshake without periodic hidden pings',async()=>{
 let opens=0;const f=fixture({onOpen:()=>opens++});try{f.setVisible(false);f.session.connect();const socket=f.sockets[0];socket.open(false);
 assert.equal(socket.sent.length,1);await f.clock.advance(100);assert.equal(socket.closed,false);assert.equal(opens,0);
 socket.message({type:'webui-pong',nonce:socket.sent[0].nonce});assert.equal(opens,1);await f.clock.advance(100);assert.equal(socket.sent.length,1);
 }finally{f.session.dispose();}
});

test('an unanswered background handshake resumes its foreground budget without an immediate stale expiry',async()=>{
 const f=fixture();try{f.setVisible(false);f.session.connect();const socket=f.sockets[0];socket.open(false);await f.clock.advance(100);
 f.setVisible(true);f.session.visibilityChanged();await f.clock.advance(14);assert.equal(socket.closed,false);await f.clock.advance(1);assert.equal(socket.closed,true);
 }finally{f.session.dispose();}
});

test('repeated focus checks keep the same unanswered ping and its original failure deadline',async()=>{
 const f=fixture();try{f.session.connect();const socket=f.sockets[0];socket.open();f.session.checkLiveness();const nonce=socket.sent[0].nonce;
 for(let i=0;i<20;i++)f.session.checkLiveness();
 assert.equal(socket.sent.length,1);socket.message({type:'webui-pong',nonce});assert.equal(socket.closed,false);
 f.session.checkLiveness();await f.clock.advance(10);for(let i=0;i<20;i++)f.session.checkLiveness();await f.clock.advance(5);
 assert.equal(socket.closed,true);assert.equal(socket.sent.every(m=>m.type==='webui-ping'),true);
 }finally{f.session.dispose();}
});

test('a renderer stall past the pong deadline gets one fresh probe instead of closing a healthy socket',async()=>{
 const f=fixture({heartbeatMs:20000,pongTimeoutMs:20000});try{f.session.connect();const socket=f.sockets[0];socket.open();await f.clock.advance(20000);
 await f.clock.starve(25000);assert.equal(socket.closed,false);assert.equal(socket.sent.length,2);
 socket.message({type:'webui-pong',nonce:socket.sent.at(-1).nonce});assert.equal(f.session.getState().connected,true);assert.equal(f.sockets.length,1);
 await f.clock.advance(20000);await f.clock.advance(20000);assert.equal(socket.closed,true);
 }finally{f.session.dispose();}
});

test('an already-open transport waiting to dispatch its open event survives a queued connect deadline',async()=>{
 const f=fixture();try{f.session.connect();const socket=f.sockets[0];socket.readyState=1;
 await f.clock.starve(12);assert.equal(socket.closed,false);socket.open();assert.equal(f.session.getState().connected,true);
 }finally{f.session.dispose();}
});

test('repeated scheduling stalls cannot renew a dead socket without a matching pong forever',async()=>{
 const f=fixture({heartbeatMs:20000,pongTimeoutMs:20000});try{f.session.connect();const socket=f.sockets[0];socket.open();await f.clock.advance(20000);
 await f.clock.starve(25000);assert.equal(socket.closed,false);await f.clock.starve(25000);assert.equal(socket.closed,true);
 assert.equal(socket.sent.length,2);assert.equal(socket.sent.every(m=>m.type==='webui-ping'),true);
 }finally{f.session.dispose();}
});

test('hidden tabs do not start a ping whose old deadline can expire immediately on return',async()=>{
 const f=fixture();try{f.session.connect();const socket=f.sockets[0];socket.open();f.setVisible(false);f.session.visibilityChanged();
 await f.clock.advance(34);assert.equal(socket.sent.length,0);f.setVisible(true);f.session.visibilityChanged();await f.clock.advance(2);assert.equal(socket.closed,false);
 socket.message({type:'webui-pong',nonce:socket.sent.at(-1).nonce});assert.equal(f.session.getState().connected,true);
 }finally{f.session.dispose();}
});

test('hide/show preserves the unanswered foreground deadline instead of granting unlimited retries',async()=>{
 const f=fixture();try{f.session.connect();const socket=f.sockets[0];socket.open();f.session.checkLiveness();await f.clock.advance(10);
 f.setVisible(false);f.session.visibilityChanged();await f.clock.advance(100);assert.equal(socket.closed,false);
 f.setVisible(true);f.session.visibilityChanged();await f.clock.advance(4);assert.equal(socket.closed,false);
 f.setVisible(false);f.session.visibilityChanged();await f.clock.advance(100);f.setVisible(true);f.session.visibilityChanged();await f.clock.advance(2);
 assert.equal(socket.closed,true);
 }finally{f.session.dispose();}
});

test('visibility toggles preserve the used scheduling grace until a matching pong arrives',async()=>{
 const f=fixture({heartbeatMs:20000,pongTimeoutMs:20000});try{f.session.connect();const socket=f.sockets[0];socket.open();await f.clock.advance(20000);await f.clock.starve(25000);await f.clock.advance(5000);
 f.setVisible(false);f.session.visibilityChanged();await f.clock.advance(100000);assert.equal(socket.closed,false);
 f.setVisible(true);f.session.visibilityChanged();await f.clock.advance(15000);assert.equal(socket.closed,true);
 }finally{f.session.dispose();}
});

test('passive focus checks respect an existing retry backoff, explicit retry can bypass it',async()=>{
 let attempts=0;const f=fixture({createSocket:()=>{attempts++;throw Error('Synthetic connection failure');}});try{
 f.session.connect();for(let i=0;i<20;i++)f.session.checkLiveness();assert.equal(attempts,1);await f.clock.advance(4);assert.equal(attempts,2);
 f.session.retry();assert.equal(attempts,3);
 }finally{f.session.dispose();}
});

test('passive focus checks wait for the current auth probe rather than opening new generations',async()=>{
 const f=fixture();let finish;try{f.setAuth(()=>new Promise(resolve=>{finish=resolve;}));f.session.connect();f.sockets[0].close();await flush();
 for(let i=0;i<20;i++)f.session.checkLiveness();assert.equal(f.sockets.length,1);finish('auth-required');await flush();assert.equal(f.session.getState().authRequired,true);
 }finally{finish?.('valid');await flush();f.session.dispose();}
});

test('close diagnostics retain only bounded code and clean flag, never peer reason or URL',()=>{
 const observations=[],sockets=[];
 const session=createSocketSession({url:'wss://synthetic.invalid/private?token=secret',createSocket:()=>{
  const listeners={};const socket={readyState:0,addEventListener:(type,fn)=>{listeners[type]=fn;},send(){},close(){},fire:(type,value)=>listeners[type]?.(value)};sockets.push(socket);return socket;
 },onObservation:event=>observations.push(event),probeAuth:async()=>'valid'});
 try{
  session.connect();sockets[0].readyState=1;sockets[0].fire('open',{});
  sockets[0].fire('close',{code:1013,wasClean:true,reason:'https://private.invalid/?token=secret'});
  assert.deepEqual(observations,[{event:'close',code:1013,wasClean:true}]);
  assert.equal(JSON.stringify(observations).includes('secret'),false);
 }finally{session.dispose();}
});
test("transient close before open retains authentication and schedules one retry",async()=>{
 const f=fixture();f.session.connect();f.sockets[0].close();await flush();assert.equal(f.session.getState().authRequired,false);assert.equal(f.session.getState().retryScheduled,true);await f.clock.advance(4);assert.equal(f.sockets.length,2);assert.equal(f.states.includes("auth-required"),false);f.session.dispose();
});

test("valid authentication does not reset backoff for repeated short-lived connections",async()=>{
 const f=fixture();f.session.connect();f.sockets[0].open();f.sockets[0].close();await flush();
 await f.clock.advance(3);assert.equal(f.sockets.length,1);await f.clock.advance(1);assert.equal(f.sockets.length,2);
 f.sockets[1].open();f.sockets[1].close();await flush();await f.clock.advance(7);assert.equal(f.sockets.length,2);await f.clock.advance(1);assert.equal(f.sockets.length,3);f.session.dispose();
});
test("silent connecting transport has a finite deadline and ignores late open/message",async()=>{
 const f=fixture();f.session.connect();const old=f.sockets[0];await f.clock.advance(11);assert.equal(old.closed,true);await f.clock.advance(5);assert.equal(f.sockets.length,2);old.open();old.message({type:"late"});assert.deepEqual(f.messages,[]);assert.equal(f.session.getState().connected,false);f.session.dispose();
});
test("half-open transport recovers after missing pong and never replays mutations",async()=>{
 const f=fixture();f.session.connect();const old=f.sockets[0];old.open();await f.clock.advance(20);assert.equal(old.sent[0].type,"webui-ping");await f.clock.advance(15);assert.equal(old.closed,true);await f.clock.advance(5);assert.equal(f.sockets.length,2);assert.equal(old.sent.every(message=>message.type==="webui-ping"),true);f.session.dispose();
});
test("healthy pong keeps a slow native request independent from transport liveness",async()=>{
 const f=fixture();f.session.connect();const socket=f.sockets[0];socket.open();for(let i=0;i<5;i++){await f.clock.advance(20);socket.message({type:"webui-pong",nonce:socket.sent.at(-1).nonce});await f.clock.advance(5);}assert.equal(socket.closed,false);assert.equal(f.sockets.length,1);assert.deepEqual(f.messages,[]);f.session.dispose();
});
test("confirmed expiry stops retries; returning with a valid session reconnects once",async()=>{
 const f=fixture();f.setAuth("auth-required");f.session.connect();f.sockets[0].close();await flush();await f.clock.advance(40);assert.equal(f.sockets.length,1);assert.equal(f.session.getState().authRequired,true);f.setAuth("valid");f.session.visibilityChanged();f.session.visibilityChanged();await flush();await f.clock.advance(4);assert.equal(f.sockets.length,2);f.session.dispose();
});
test("overlapping online/focus/visibility events cannot open duplicate sockets",async()=>{
 const f=fixture();f.session.connect();f.sockets[0].open();f.setOnline(false);f.session.onlineChanged();await flush();await f.clock.advance(40);assert.equal(f.sockets.length,1);f.setOnline(true);f.session.onlineChanged();f.session.visibilityChanged();f.session.checkLiveness();assert.equal(f.sockets.length,2);f.session.dispose();
});
test("an old auth probe cannot block a newer healthy connection",async()=>{
 const f=fixture();let resolve;f.setAuth(()=>new Promise(done=>resolve=done));f.session.connect();f.sockets[0].close();await flush();f.session.retry();f.sockets[1].open();resolve("auth-required");await flush();assert.equal(f.session.getState().connected,true);assert.equal(f.session.getState().authRequired,false);f.session.dispose();
});
test("background timer throttling does not expire a healthy resumed socket",async()=>{
 const f=fixture();f.session.connect();const socket=f.sockets[0];socket.open();await f.clock.advance(20);f.setVisible(false);f.session.visibilityChanged();await f.clock.advance(40);assert.equal(socket.closed,false);f.setVisible(true);f.session.visibilityChanged();socket.message({type:"webui-pong",nonce:socket.sent.at(-1).nonce});assert.equal(f.session.getState().connected,true);f.session.dispose();
});
