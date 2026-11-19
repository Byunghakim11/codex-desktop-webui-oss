import test from "node:test";
import assert from "node:assert/strict";
import { createWorkbenchLayout } from "../public/workbench-layout.js";
import { workbenchMessages } from "../public/mmc-dock-messages.js";

function fakeDoc(){
  const handlers=new Map(),values=new Map();
  const doc={activeElement:null,created:0,
    createElement(tag){doc.created+=1;return fakeEl(tag,doc);}};
  doc.defaultView={localStorage:{getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,String(value))},
    addEventListener(type,fn){if(!handlers.has(type))handlers.set(type,new Set());handlers.get(type).add(fn);},
    removeEventListener(type,fn){handlers.get(type)?.delete(fn);},
    dispatch(type,event={}){for(const fn of [...handlers.get(type)||[]])fn({preventDefault(){},...event});},
    listenerCount(type){return handlers.get(type)?.size||0;}};
  return doc;
}
function fakeEl(tag,doc){
  const listeners=new Map(),attrs=new Map(),classes=new Set(),styles=new Map(),captures=new Set();
  const el={tagName:String(tag).toUpperCase(),localName:String(tag).toLowerCase(),ownerDocument:doc,
    children:[],parentNode:null,textContent:"",disabled:false,hidden:false,
    style:{setProperty:(key,value)=>styles.set(key,String(value)),removeProperty:key=>styles.delete(key),getPropertyValue:key=>styles.get(key)||''},
    getBoundingClientRect(){return el.rect??{top:0,height:el.className==='workbench-toolbar'?40:el.className==='workbench-splitter'?12:600};},
    setPointerCapture(id){captures.add(id);},hasPointerCapture(id){return captures.has(id);},releasePointerCapture(id){captures.delete(id);},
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
    click(){el.dispatch("click");},
    focus(){doc.activeElement=el;}};
  el.classList={add(...n){n.forEach(x=>classes.add(x));},remove(...n){n.forEach(x=>classes.delete(x));},
    contains(n){return classes.has(n);},toggle(n,force){const on=force===undefined?!classes.has(n):Boolean(force);if(on)classes.add(n);else classes.delete(n);return on;}};
  return el;
}
function descendants(node){const out=[];for(const c of node.children||[])out.push(c,...descendants(c));return out;}
function byAttr(container,name,value){return descendants(container).find(n=>n.getAttribute(name)===value);}
function mountLayout(overrides={}){
  const document=fakeDoc();
  const container=document.createElement("section");
  const upper=document.createElement("div");upper.textContent="upper";
  const lower=document.createElement("div");lower.textContent="lower";
  const events={upperMode:[],mmc:[]};
  const layout=createWorkbenchLayout({container,upper,lower,document,t:key=>`T:${key}`,
    onUpperModeChange:v=>events.upperMode.push(v),onMmcEnabledChange:v=>events.mmc.push(v),...overrides});
  return {document,container,upper,lower,layout,events};
}

test("layout adopts upper and lower once with scoped data attributes",()=>{
  const {document,container,upper,lower,layout}=mountLayout();
  const created=document.created;
  assert.equal(upper.parentNode,container);
  assert.equal(lower.parentNode,container);
  assert.equal(container.getAttribute("data-workbench"),"");
  assert.equal(container.getAttribute("data-workbench-upper-mode"),"tree");
  assert.equal(container.getAttribute("data-workbench-mmc"),"false");
  assert.equal(container.getAttribute("data-workbench-lower"),"expanded");
  assert.equal(upper.getAttribute("data-workbench-part"),"upper");
  assert.equal(lower.getAttribute("data-workbench-part"),"lower");
  assert.ok(container.classList.contains("workbench"));
  assert.deepEqual(layout.getState(),{upperMode:"tree",mmcEnabled:false,lowerCollapsed:false});
  assert.equal(document.created,created);
});

test("50 upper-mode changes reuse nodes and preserve unrelated state",()=>{
  const {document,container,upper,lower,layout,events}=mountLayout();
  layout.setMmcEnabled(true);
  byAttr(container,"data-workbench-action","lower-toggle").click();
  const created=document.created;
  for(let i=0;i<50;i+=1)assert.equal(layout.setUpperMode(i%2===0?"preview":"tree"),true);
  assert.equal(document.created,created);
  assert.equal(container.children.length,4);
  assert.equal(upper.parentNode,container);
  assert.equal(lower.parentNode,container);
  assert.deepEqual(layout.getState(),{upperMode:"tree",mmcEnabled:true,lowerCollapsed:true});
  assert.equal(container.getAttribute("data-workbench-upper-mode"),"tree");
  assert.equal(container.getAttribute("data-workbench-mmc"),"true");
  assert.equal(container.getAttribute("data-workbench-lower"),"collapsed");
  assert.deepEqual(events.upperMode.at(-1),"tree");
});

test("invalid modes and reentrant callbacks cannot corrupt layout state",()=>{
  const calls=[];
  const {container,layout}=mountLayout({onUpperModeChange:value=>{calls.push(value);layout.setUpperMode("tree");if(value==="preview")throw new Error("host");}});
  assert.equal(layout.setUpperMode("preview"),true);
  assert.equal(layout.getState().upperMode,"tree");
  assert.equal(layout.setUpperMode("split"),false);
  assert.equal(layout.setUpperMode(null),false);
  assert.deepEqual(layout.getState(),{upperMode:"tree",mmcEnabled:false,lowerCollapsed:false});
  assert.equal(byAttr(container,"data-workbench-action","mode-tree").getAttribute("aria-pressed"),"true");
  assert.deepEqual(calls,["preview","tree"]);
});

test("mmc toggle changes only mmc state and reports the change",()=>{
  const {container,layout,events}=mountLayout();
  const button=byAttr(container,"data-workbench-action","mmc-toggle");
  button.click();
  assert.deepEqual(layout.getState(),{upperMode:"tree",mmcEnabled:true,lowerCollapsed:false});
  assert.deepEqual(events.mmc,[true]);
  assert.equal(button.getAttribute("aria-pressed"),"true");
  assert.equal(container.getAttribute("data-workbench-mmc"),"true");
  assert.equal(layout.setMmcEnabled(false),true);
  assert.deepEqual(events.mmc,[true,false]);
  assert.equal(container.getAttribute("data-workbench-mmc"),"false");
  assert.equal(layout.getState().upperMode,"tree");
});

test("user off lower collapses it to the toolbar and expands upper",()=>{
  const {container,upper,lower,layout}=mountLayout();
  const toggle=byAttr(container,"data-workbench-action","lower-toggle");
  assert.equal(toggle.getAttribute("aria-expanded"),"true");
  toggle.click();
  assert.equal(container.getAttribute("data-workbench-lower"),"collapsed");
  assert.equal(lower.getAttribute("data-workbench-lower"),"collapsed");
  assert.equal(upper.getAttribute("data-workbench-upper-expanded"),"true");
  assert.equal(toggle.getAttribute("aria-expanded"),"false");
  assert.equal(layout.getState().lowerCollapsed,true);
  toggle.click();
  assert.equal(container.getAttribute("data-workbench-lower"),"expanded");
  assert.equal(upper.getAttribute("data-workbench-upper-expanded"),"false");
  assert.equal(toggle.getAttribute("aria-expanded"),"true");
  assert.equal(layout.getState().lowerCollapsed,false);
  assert.equal(layout.getState().upperMode,"tree");
});

test("transport-like input cannot mutate layout; only explicit setters do",()=>{
  const transport={status:"connected",on(){return this;},stop(){return this;}};
  const {container,layout}=mountLayout({transport});
  const before=layout.getState();
  transport.status="disconnected";transport.on();transport.stop();
  assert.deepEqual(layout.getState(),before);
  assert.equal(container.getAttribute("data-workbench-upper-mode"),"tree");
  layout.setUpperMode("preview");
  layout.setMmcEnabled(true);
  assert.deepEqual(layout.getState(),{upperMode:"preview",mmcEnabled:true,lowerCollapsed:false});
  assert.equal(byAttr(container,"data-workbench-action","mode-preview").getAttribute("aria-pressed"),"true");
  assert.equal(byAttr(container,"data-workbench-action","mode-tree").getAttribute("aria-pressed"),"false");
});

test("buttons stay keyboard/aria labelled and EN/KO bundles fall back cleanly",()=>{
  const {container,layout}=mountLayout();
  const buttons=descendants(container).filter(n=>n.localName==="button");
  assert.ok(buttons.length>=4);
  for(const button of buttons){
    assert.equal(button.getAttribute("type"),"button");
    assert.ok(button.getAttribute("aria-label"));
    assert.ok(button.textContent.length>0);
  }
  assert.equal(byAttr(container,"data-workbench-action","mode-tree").textContent,"T:workbench.tree");
  layout.dispose();
  const plain=fakeDoc();
  const plainContainer=plain.createElement("section");
  const plainLayout=createWorkbenchLayout({container:plainContainer,upper:plain.createElement("div"),
    lower:plain.createElement("div"),document:plain});
  assert.equal(byAttr(plainContainer,"data-workbench-action","mode-tree").textContent,workbenchMessages.en["workbench.tree"]);
  plainLayout.dispose();
});

test("dispose removes listeners, toolbar and scoped attributes only",()=>{
  const {container,upper,lower,layout}=mountLayout();
  const toolbar=byAttr(container,"data-workbench-part","toolbar");
  const button=byAttr(container,"data-workbench-action","mode-preview");
  assert.ok(button.listenerCount("click")>0);
  layout.dispose();
  assert.equal(button.listenerCount("click"),0);
  assert.equal(toolbar.parentNode,null);
  assert.equal(container.getAttribute("data-workbench"),null);
  assert.equal(container.getAttribute("data-workbench-upper-mode"),null);
  assert.equal(upper.parentNode,container);
  assert.equal(lower.parentNode,container);
  layout.dispose();
  assert.equal(layout.setUpperMode("preview"),false);
  assert.equal(layout.setMmcEnabled(true),false);
  assert.deepEqual(layout.getState(),{upperMode:"tree",mmcEnabled:false,lowerCollapsed:false});
});

test('horizontal separator adjusts pane heights with keyboard without recreating embedded content',()=>{
  const f=mountLayout(),frame=f.document.createElement('iframe');f.lower.append(frame);
  const split=byAttr(f.container,'data-workbench-part','splitter');assert.ok(split);
  assert.equal(split.getAttribute('role'),'separator');assert.equal(split.getAttribute('aria-orientation'),'horizontal');assert.equal(split.hidden,true);
  f.layout.setMmcEnabled(true);assert.equal(split.hidden,false);
  const before=Number(split.getAttribute('aria-valuenow')),created=f.document.created;
  split.dispatch('keydown',{key:'ArrowUp'});assert.ok(Number(split.getAttribute('aria-valuenow'))<before);
  split.dispatch('keydown',{key:'Home'});assert.equal(split.getAttribute('aria-valuenow'),split.getAttribute('aria-valuemin'));
  split.dispatch('keydown',{key:'End'});assert.equal(split.getAttribute('aria-valuenow'),split.getAttribute('aria-valuemax'));
  assert.equal(f.lower.children[0],frame);assert.equal(f.document.created,created);
});

test('vertical drag is bounded, ignores stale pointers and always releases iframe shielding',()=>{
  const f=mountLayout();f.layout.setMmcEnabled(true);const split=byAttr(f.container,'data-workbench-part','splitter'),view=f.document.defaultView;
  split.dispatch('pointerdown',{pointerId:4,clientY:300,button:0});assert.equal(f.container.classList.contains('workbench-resizing'),true);
  assert.equal(f.document.activeElement,split);
  view.dispatch('pointermove',{pointerId:4,clientY:-2000});assert.equal(split.getAttribute('aria-valuenow'),split.getAttribute('aria-valuemin'));
  view.dispatch('pointercancel',{pointerId:8});assert.equal(f.container.classList.contains('workbench-resizing'),true);
  view.dispatch('pointercancel',{pointerId:4});assert.equal(f.container.classList.contains('workbench-resizing'),false);assert.equal(split.hasPointerCapture(4),false);
  split.dispatch('pointerdown',{pointerId:5,clientY:300,button:0});split.dispatch('lostpointercapture',{pointerId:4});assert.equal(f.container.classList.contains('workbench-resizing'),true);
  view.dispatch('blur');assert.equal(f.container.classList.contains('workbench-resizing'),false);
  split.dispatch('pointerdown',{pointerId:6,clientY:300,button:0});f.layout.setMmcEnabled(false);assert.equal(f.container.classList.contains('workbench-resizing'),false);assert.equal(split.hidden,true);
});

test('pane ratio survives reload and temporary small viewports without persisting a clamped preference',()=>{
  const stored=new Map(),storage={getItem:key=>stored.get(key)??null,setItem:(key,value)=>stored.set(key,String(value))};
  const f=mountLayout({storage});f.layout.setMmcEnabled(true);const split=byAttr(f.container,'data-workbench-part','splitter');split.dispatch('keydown',{key:'ArrowUp'});
  const preferred=f.layout.getSplitState().preferredRatio;assert.ok(preferred<.5);assert.equal(stored.size,1);
  f.container.rect={top:0,height:170};f.document.defaultView.dispatch('resize');assert.equal(f.layout.getSplitState().preferredRatio,preferred);
  f.container.rect={top:0,height:600};f.document.defaultView.dispatch('resize');assert.equal(f.layout.getSplitState().preferredRatio,preferred);
  const other=mountLayout({storage});other.layout.setMmcEnabled(true);assert.equal(other.layout.getSplitState().preferredRatio,preferred);
  byAttr(other.container,'data-workbench-part','splitter').dispatch('dblclick');assert.equal(other.layout.getSplitState().preferredRatio,.5);
});

test('collapse and dispose end vertical dragging and remove owned global listeners',()=>{
  const f=mountLayout();f.layout.setMmcEnabled(true);const split=byAttr(f.container,'data-workbench-part','splitter');
  split.dispatch('pointerdown',{pointerId:1,clientY:300,button:0});byAttr(f.container,'data-workbench-action','lower-toggle').click();
  assert.equal(split.hidden,true);assert.equal(f.container.classList.contains('workbench-resizing'),false);
  byAttr(f.container,'data-workbench-action','lower-toggle').click();assert.equal(split.hidden,false);
  split.dispatch('pointerdown',{pointerId:2,clientY:300,button:0});f.layout.dispose();
  assert.equal(f.container.classList.contains('workbench-resizing'),false);assert.equal(split.parentNode,null);
  for(const name of ['pointermove','pointerup','pointercancel','blur','resize'])assert.equal(f.document.defaultView.listenerCount(name),0);
});

test('a queued resize observer cannot alter a disposed container reused by a newer layout',()=>{
  const callbacks=[],original=globalThis.ResizeObserver;
  globalThis.ResizeObserver=class{constructor(callback){callbacks.push(callback);}observe(){}disconnect(){}};
  try{const f=mountLayout();f.layout.setMmcEnabled(true);f.layout.dispose();f.container.style.setProperty('--workbench-upper-row','77px');callbacks[0]();assert.equal(f.container.style.getPropertyValue('--workbench-upper-row'),'77px');}
  finally{if(original===undefined)delete globalThis.ResizeObserver;else globalThis.ResizeObserver=original;}
});
