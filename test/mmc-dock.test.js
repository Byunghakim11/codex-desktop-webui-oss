import test from "node:test";
import assert from "node:assert/strict";
import { createMmcDock } from "../public/mmc-dock.js";
import { mmcDockMessages, workbenchMessages } from "../public/mmc-dock-messages.js";

// Bounded fake DOM: no navigation, no browsing context, no network.
function fakeDoc(){
  const listeners=new Map();
  const doc={activeElement:null,fullscreenElement:null,fullscreenEnabled:true,created:0,
    createElement(tag){doc.created+=1;return fakeEl(tag,doc);},
    addEventListener(type,fn){if(!listeners.has(type))listeners.set(type,[]);listeners.get(type).push(fn);},
    removeEventListener(type,fn){listeners.set(type,(listeners.get(type)||[]).filter(x=>x!==fn));},
    dispatch(type,event={}){for(const fn of [...(listeners.get(type)||[])])fn({type,target:doc,preventDefault(){},...event});},
    listenerCount(type){return (listeners.get(type)||[]).length;},
    listenerTypes(){return [...listeners.keys()].filter(k=>(listeners.get(k)||[]).length>0);},
    async exitFullscreen(){doc.fullscreenElement=null;doc.dispatch("fullscreenchange");}};
  return doc;
}
function fakeEl(tag,doc){
  const listeners=new Map(),attrs=new Map(),classes=new Set();
  const el={tagName:String(tag).toUpperCase(),localName:String(tag).toLowerCase(),ownerDocument:doc,
    children:[],parentNode:null,textContent:"",disabled:false,style:{height:"",width:""},
    setAttribute(n,v){attrs.set(String(n),String(v));},
    getAttribute(n){return attrs.has(String(n))?attrs.get(String(n)):null;},
    hasAttribute(n){return attrs.has(String(n));},
    removeAttribute(n){attrs.delete(String(n));},
    append(...nodes){for(const node of nodes){if(!node)continue;if(node.parentNode)node.parentNode.removeChild(node);node.parentNode=el;el.children.push(node);}},
    appendChild(node){el.append(node);return node;},
    removeChild(node){const i=el.children.indexOf(node);if(i>=0)el.children.splice(i,1);if(node.parentNode===el)node.parentNode=null;},
    replaceChildren(...nodes){for(const c of [...el.children])c.parentNode=null;el.children=[];el.append(...nodes);},
    remove(){el.parentNode?.removeChild(el);},
    addEventListener(t,fn){if(!listeners.has(t))listeners.set(t,[]);listeners.get(t).push(fn);},
    removeEventListener(t,fn){listeners.set(t,(listeners.get(t)||[]).filter(x=>x!==fn));},
    dispatch(t,event={}){for(const fn of [...(listeners.get(t)||[])])fn({type:t,target:el,preventDefault(){},...event});},
    listenerCount(t){return (listeners.get(t)||[]).length;},
    captureListener(t){return (listeners.get(t)||[])[0];},
    click(){el.dispatch("click");},
    focus(){doc.activeElement=el;}};
  el.style.setProperty=()=>{};
  Object.defineProperty(el,"className",{get(){return [...classes].join(" ");},set(v){classes.clear();String(v).split(/\s+/).filter(Boolean).forEach(n=>classes.add(n));}});
  el.classList={add(...n){n.forEach(x=>classes.add(x));},remove(...n){n.forEach(x=>classes.delete(x));},
    contains(n){return classes.has(n);},toggle(n,force){const on=force===undefined?!classes.has(n):Boolean(force);if(on)classes.add(n);else classes.delete(n);return on;}};
  Object.defineProperty(el,"contentWindow",{configurable:true,get(){throw new Error("cross-origin contentWindow read");}});
  Object.defineProperty(el,"contentDocument",{get(){throw new Error("cross-origin contentDocument read");}});
  return el;
}
function descendants(node){const out=[];for(const c of node.children||[])out.push(c,...descendants(c));return out;}
function frames(container){return descendants(container).filter(n=>n.tagName==="IFRAME");}
function byAttr(container,name,value){return descendants(container).find(n=>n.getAttribute(name)===value);}
function mountDock(overrides={}){
  const document=fakeDoc();
  const container=document.createElement("div");
  container.style.height="480px";
  const events={enabled:[],feedback:[]};
  const dock=createMmcDock({container,document,t:key=>`T:${key}`,registerMessages(){},
    onEnabledChange:v=>events.enabled.push(v),onFeedback:v=>events.feedback.push(v),...overrides});
  return {document,container,dock,events};
}
const URL_OK="https://remote.example.invalid";
function integratedFixture(){
  const listeners=new Map();let accepted=true;
  const viewWindow={location:{origin:'https://webui.example.invalid'},addEventListener:(type,fn)=>listeners.set(type,fn),removeEventListener:(type,fn)=>{if(listeners.get(type)===fn)listeners.delete(type);}};
  const f=mountDock({viewWindow,confirmConnect:()=>accepted});
  return {...f,listeners,setAccepted:value=>{accepted=value;},target:{label:'Desk',url:URL_OK,embedUrl:'https://webui.example.invalid/_remote/'}};
}

test('confirmed MMC On hands one connect intent to the ready current frame only',()=>{
  const f=integratedFixture();f.dock.setTarget(f.target);f.dock.setEnabled(true);
  const sent=[],frame=frames(f.container)[0],source={postMessage:(...args)=>sent.push(args)};
  Object.defineProperty(frame,'contentWindow',{value:source});
  const data={type:'codex-webui:remote-ready',version:1,generation:17};
  const dispatch=extra=>f.listeners.get('message')({origin:'https://webui.example.invalid',source,data,...extra});
  dispatch({source:{}});dispatch({origin:'https://foreign.example.invalid'});dispatch({data:{...data,ticket:'private'}});
  assert.equal(sent.length,0);dispatch({});dispatch({});
  assert.deepEqual(sent,[[{type:'codex-webui:remote-connect',version:1,generation:17},'https://webui.example.invalid']]);
  assert.equal(f.dock.getState().remoteStatus,null);
  f.dock.setEnabled(false);dispatch({});assert.equal(sent.length,1);
  f.dock.dispose();
});

test('explicit reconnect grants a new intent but late ready from the old frame cannot use it',()=>{
  const f=integratedFixture();f.dock.setTarget(f.target);f.dock.setEnabled(true);
  const old=frames(f.container)[0],sent=[],source={postMessage:(...args)=>sent.push(args)};
  Object.defineProperty(old,'contentWindow',{value:source});
  byAttr(f.container,'data-mmc-action','reconnect').click();
  const current=frames(f.container)[0],newSource={postMessage:(...args)=>sent.push(args)};
  Object.defineProperty(current,'contentWindow',{value:newSource});
  const message={origin:'https://webui.example.invalid',source,data:{type:'codex-webui:remote-ready',version:1,generation:19}};
  f.listeners.get('message')(message);assert.equal(sent.length,0);
  f.listeners.get('message')({...message,source:newSource});assert.equal(sent.length,1);
  f.dock.dispose();
});

test("dock defaults off and setTarget never connects",()=>{
  const {document,container,dock}=mountDock();
  const created=document.created;
  const state=dock.getState();
  assert.equal(state.enabled,false);assert.equal(state.fullscreen,false);assert.equal(state.pageLoad,"idle");
  assert.equal(state.accessAvailable,true);assert.equal(state.configured,false);assert.equal(state.target,null);
  assert.equal(state.viewer,false);
  assert.equal(frames(container).length,0);
  assert.equal(dock.setTarget({label:"Desk",url:URL_OK}),true);
  assert.equal(document.created,created);
  assert.equal(frames(container).length,0);
  assert.deepEqual(dock.getState().target,{label:"Desk",url:URL_OK});
  assert.equal(dock.getState().enabled,false);
  const toggle=byAttr(container,"data-mmc-action","toggle");
  assert.equal(toggle.disabled,false);
});

test("unconfigured dock is honest: disabled control and unconfigured status",()=>{
  const {container,dock}=mountDock();
  const toggle=byAttr(container,"data-mmc-action","toggle");
  assert.equal(toggle.disabled,true);
  assert.equal(toggle.getAttribute("aria-disabled"),"true");
  const status=byAttr(container,"data-mmc-status","");
  assert.equal(status.textContent,"T:mmc.unconfigured");
  assert.equal(dock.setEnabled(true).enabled,false);
  assert.equal(frames(container).length,0);
});

test("only https targets without userinfo, query or hash are accepted",()=>{
  const {dock}=mountDock();
  for(const url of ["http://remote.example.invalid","https://user:pw@remote.example.invalid",
    "https://remote.example.invalid/?token=1","https://remote.example.invalid/#hash",
    "javascript:alert(1)","/relative","",42,null]){
    assert.equal(dock.setTarget({label:"x",url}),false,String(url));
    assert.equal(dock.getState().target,null);
  }
  assert.equal(dock.setTarget({label:"  ",url:URL_OK}),true);
  assert.equal(dock.getState().target.label,"remote.example.invalid");
  assert.equal(dock.setTarget(null),true);
  assert.equal(dock.getState().target,null);
  assert.equal(dock.getState().enabled,false);
});

test("setEnabled(true) starts exactly one iframe; load means page loaded, not connected",()=>{
  const {document,container,dock,events}=mountDock();
  dock.setTarget({label:"Desk",url:URL_OK});
  const state=dock.setEnabled(true);
  assert.equal(state.enabled,true);assert.equal(state.pageLoad,"loading");assert.equal(state.viewer,true);
  const list=frames(container);
  assert.equal(list.length,1);
  const frame=list[0];
  assert.equal(frame.getAttribute("src"),URL_OK);
  assert.equal(frame.getAttribute("allow"),"fullscreen");
  assert.doesNotMatch(frame.getAttribute("sandbox"), /\ballow-downloads\b/);
  assert.doesNotMatch(String(frame.getAttribute("allow")),/camera|microphone|clipboard|geolocation/i);
  assert.deepEqual(events.enabled,[true]);
  dock.setEnabled(true);
  assert.equal(frames(container).length,1);
  assert.deepEqual(events.enabled,[true]);
  frame.dispatch("load");
  assert.equal(dock.getState().pageLoad,"loaded");
  assert.equal(dock.getState().connected,undefined);
  assert.equal(dock.setEnabled(false).enabled,false);
  assert.equal(frames(container).length,0);
  assert.equal(document.listenerCount("message"),0);
});

test("20 load-error cycles keep node count, dimensions, frame and enabled state",()=>{
  const {document,container,dock}=mountDock();
  dock.setTarget({label:"Desk",url:URL_OK});
  dock.setEnabled(true);
  const frame=frames(container)[0];
  const created=document.created,height=container.style.height,width=container.style.width;
  for(let i=0;i<20;i+=1){
    frame.dispatch("error");
    assert.equal(dock.getState().pageLoad,"error");
    assert.equal(dock.getState().enabled,true);
  }
  assert.equal(document.created,created);
  assert.equal(container.style.height,height);
  assert.equal(container.style.width,width);
  assert.equal(frames(container).length,1);
  assert.equal(frames(container)[0],frame);
  assert.equal(frame.getAttribute("src"),URL_OK);
});

test("recovery is explicit: no auto reload, one reload after a user cycle",async()=>{
  const {container,dock}=mountDock();
  dock.setTarget({label:"Desk",url:URL_OK});
  dock.setEnabled(true);
  const first=frames(container)[0];
  first.dispatch("error");
  await Promise.resolve();await new Promise(r=>setImmediate(r));
  assert.equal(frames(container)[0],first);
  assert.equal(dock.getState().pageLoad,"error");
  dock.setEnabled(false);
  assert.equal(frames(container).length,0);
  dock.setEnabled(true);
  assert.equal(frames(container).length,1);
  assert.notEqual(frames(container)[0],first);
});

test("visible recovery controls open only the approved target and reload one viewer on explicit request",()=>{
  const {container,dock,document,events}=mountDock();dock.setTarget({label:"Desk",url:URL_OK});
  const open=byAttr(container,"data-mmc-action","open"),reconnect=byAttr(container,"data-mmc-action","reconnect");
  assert.ok(open);assert.equal(open.tagName,"A");assert.equal(open.getAttribute("href"),URL_OK);assert.equal(open.getAttribute("target"),"_blank");assert.match(open.getAttribute("rel"),/noopener/);
  assert.equal(reconnect.disabled,true);assert.equal(frames(container).length,0);
  dock.setEnabled(true);const before=frames(container)[0],lateLoad=before.captureListener("load");
  reconnect.click();const current=frames(container)[0];assert.notEqual(current,before);assert.equal(frames(container).length,1);assert.equal(current.getAttribute("src"),URL_OK);
  assert.equal(dock.getState().pageLoad,"loading");lateLoad();assert.equal(dock.getState().pageLoad,"loading");current.dispatch("load");assert.equal(dock.getState().pageLoad,"loaded");
  assert.deepEqual(events.enabled,[true]);assert.equal(document.listenerCount("message"),0);
  dock.setAccessAvailable(false);assert.equal(reconnect.disabled,true);reconnect.click();assert.equal(frames(container).length,0);
  dock.setTarget(null);assert.equal(open.hasAttribute("href"),false);
});

test('integrated mode is exact first-party path and requires explicit session-replacement consent',()=>{
  const f=integratedFixture();
  for(const embedUrl of ['https://attacker.example.invalid/_remote/','https://webui.example.invalid/other','https://webui.example.invalid/_remote/?ticket=1'])assert.equal(f.dock.setTarget({...f.target,embedUrl}),false);
  assert.equal(f.dock.setTarget(f.target),true);f.setAccepted(false);f.dock.setEnabled(true);assert.equal(frames(f.container).length,0);assert.equal(f.dock.getState().enabled,false);
  f.setAccepted(true);f.dock.setEnabled(true);const frame=frames(f.container)[0];assert.equal(frame.getAttribute('src'),f.target.embedUrl);
  assert.match(frame.getAttribute('sandbox'), /\ballow-downloads\b/);
  for(const denied of ['camera','microphone','geolocation'])assert.ok(frame.getAttribute('allow').includes(`${denied} 'none'`));
  for(const delegated of ['clipboard-read','clipboard-write'])assert.ok(frame.getAttribute('allow').includes(`${delegated} 'self'`));
  assert.doesNotMatch(frame.getAttribute('allow'),/clipboard-(?:read|write)\s+\*/);
  assert.equal(byAttr(f.container,'data-mmc-action','login').getAttribute('href'),'https://webui.example.invalid/');
  assert.equal(byAttr(f.container,'data-mmc-action','open').getAttribute('href'),URL_OK);
});

test('integrated auth recovery waits for manual consent and never remounts automatically',()=>{
  const f=integratedFixture();f.dock.setTarget(f.target);f.dock.setEnabled(true);f.dock.setAccessAvailable(false);assert.equal(frames(f.container).length,0);
  f.dock.setAccessAvailable(true);assert.equal(frames(f.container).length,0);assert.equal(f.dock.getState().enabled,true);
  f.setAccepted(false);byAttr(f.container,'data-mmc-action','reconnect').click();assert.equal(frames(f.container).length,0);
  f.setAccepted(true);byAttr(f.container,'data-mmc-action','reconnect').click();assert.equal(frames(f.container).length,1);
});

test('removing and restoring an active integrated target requires fresh connection consent',()=>{
  const f=integratedFixture();f.dock.setTarget(f.target);f.dock.setEnabled(true);
  assert.equal(frames(f.container).length,1);
  f.dock.setTarget(null);f.dock.setTarget(f.target);
  assert.equal(f.dock.getState().enabled,true);assert.equal(frames(f.container).length,0);
  f.setAccepted(false);byAttr(f.container,'data-mmc-action','reconnect').click();assert.equal(frames(f.container).length,0);
  f.setAccepted(true);byAttr(f.container,'data-mmc-action','reconnect').click();assert.equal(frames(f.container).length,1);
});

test('integrated status messages require current source, origin, exact shape and generation',()=>{
  const f=integratedFixture();f.dock.setTarget(f.target);f.dock.setEnabled(true);const frame=frames(f.container)[0],source={};Object.defineProperty(frame,'contentWindow',{value:source});
  const data={type:'codex-webui:remote-state',version:1,generation:7,status:'connected'},dispatch=extra=>f.listeners.get('message')({origin:'https://webui.example.invalid',source,data,...extra});
  dispatch({source:{}});dispatch({origin:'https://remote.example.invalid'});dispatch({data:{...data,ticket:'must not be accepted'}});assert.notEqual(f.dock.getState().remoteStatus,'connected');
  dispatch({});assert.equal(f.dock.getState().remoteStatus,'connected');dispatch({data:{...data,generation:8,status:'ticket-error'}});assert.equal(f.dock.getState().remoteStatus,'connected');
  dispatch({data:{...data,status:'auth-required'}});assert.equal(f.dock.getState().accessAvailable,true);
  f.dock.setAccessAvailable(false);dispatch({});assert.notEqual(f.dock.getState().remoteStatus,'connected');
  f.dock.dispose();assert.equal(f.listeners.has('message'),false);
});

test("access revocation unloads the viewer but keeps enabled and target",()=>{
  const {container,dock,events}=mountDock();
  dock.setTarget({label:"Desk",url:URL_OK});
  dock.setEnabled(true);
  dock.setAccessAvailable(false).accessAvailable;
  let state=dock.getState();
  assert.equal(frames(container).length,0);
  assert.equal(state.enabled,true);
  assert.equal(state.accessAvailable,false);
  assert.deepEqual(state.target,{label:"Desk",url:URL_OK});
  assert.deepEqual(events.enabled,[true]);
  dock.setAccessAvailable(true);
  state=dock.getState();
  assert.equal(state.accessAvailable,true);
  assert.equal(frames(container).length,1);
  assert.equal(frames(container)[0].getAttribute("src"),URL_OK);
});

test("fullscreen rejection keeps enabled and fullscreen state unchanged",async()=>{
  const {container,dock,events}=mountDock();
  container.requestFullscreen=async()=>{throw new Error("denied");};
  dock.setTarget({label:"Desk",url:URL_OK});
  dock.setEnabled(true);
  await dock.toggleFullscreen();
  assert.equal(dock.getState().enabled,true);
  assert.equal(dock.getState().fullscreen,false);
  assert.ok(events.feedback.some(item=>item.code==="mmc.fullscreenError"));
  assert.deepEqual(events.enabled,[true]);
  assert.equal(frames(container).length,1);
});

test("fullscreen targets only the dock container and cleans listeners on dispose",async()=>{
  const {document,container,dock}=mountDock();
  const requested=[];
  container.requestFullscreen=async()=>{requested.push(container);document.fullscreenElement=container;document.dispatch("fullscreenchange");};
  dock.setTarget({label:"Desk",url:URL_OK});
  dock.setEnabled(true);
  await dock.toggleFullscreen();
  assert.deepEqual(requested,[container]);
  assert.equal(dock.getState().fullscreen,true);
  assert.equal(dock.getState().enabled,true);
  await dock.toggleFullscreen();
  assert.equal(dock.getState().fullscreen,false);
  assert.equal(dock.getState().enabled,true);
  assert.ok(document.listenerCount("fullscreenchange")>0);
  dock.dispose();
  for(const type of ["fullscreenchange","webkitfullscreenchange","fullscreenerror"])assert.equal(document.listenerCount(type),0);
  assert.equal(container.children.length,0);
  assert.equal(frames(container).length,0);
});

test("no cross-origin reads, no invented message contract, keyboard/aria labels present",()=>{
  const {document,container,dock}=mountDock();
  dock.setTarget({label:"Desk",url:URL_OK});
  dock.setEnabled(true);
  const frame=frames(container)[0];
  frame.dispatch("load");
  frame.dispatch("error");
  assert.deepEqual(document.listenerTypes().filter(type=>/message/i.test(type)),[]);
  const toggle=byAttr(container,"data-mmc-action","toggle");
  const fullscreen=byAttr(container,"data-mmc-action","fullscreen");
  for(const button of [toggle,fullscreen]){
    assert.equal(button.localName,"button");
    assert.equal(button.getAttribute("type"),"button");
    assert.ok(button.getAttribute("aria-label"));
    assert.ok(button.getAttribute("data-mmc-label")||button.textContent);
  }
  assert.equal(toggle.getAttribute("aria-pressed"),"true");
  assert.equal(frame.getAttribute("title"),"T:mmc.frameTitle");
  dock.setEnabled(false);
  assert.equal(toggle.getAttribute("aria-pressed"),"false");
  dock.refreshLabels();
  assert.equal(toggle.textContent,"T:mmc.on");
});

test("dispose is idempotent and later calls are safe no-ops",()=>{
  const {container,dock,events}=mountDock();
  dock.setTarget({label:"Desk",url:URL_OK});
  dock.setEnabled(true);
  dock.dispose();
  dock.dispose();
  assert.equal(container.children.length,0);
  assert.equal(dock.setTarget({label:"Desk",url:URL_OK}),false);
  assert.equal(dock.setEnabled(true).enabled,true);
  assert.equal(frames(container).length,0);
  assert.deepEqual(events.enabled,[true]);
});

test("dock and layout message bundles stay bilingual and key-complete",()=>{
  for(const bundle of [mmcDockMessages,workbenchMessages]){
    assert.deepEqual(Object.keys(bundle.en).sort(),Object.keys(bundle.ko).sort());
    for(const key of Object.keys(bundle.en)){
      assert.ok(bundle.en[key].trim().length>0,key);
      assert.ok(bundle.ko[key].trim().length>0,key);
      assert.deepEqual([...bundle.en[key].matchAll(/\{(\w+)\}/g)].map(m=>m[1]).sort(),
        [...bundle.ko[key].matchAll(/\{(\w+)\}/g)].map(m=>m[1]).sort(),key);
    }
  }
  assert.equal(mmcDockMessages.en["mmc.on"],"On");
});
