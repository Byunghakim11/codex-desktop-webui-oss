import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WorkbookRunner } from '../server/workbook-runner.js';
import { childEnvironment } from '../server/child-environment.js';

test('queued workbook bytes are reserved before allocation and returned on release',()=>{
  const runner=new WorkbookRunner();const a=runner.acquireBytes(25*1048576),b=runner.acquireBytes(25*1048576);
  assert.throws(()=>runner.acquireBytes(25*1048576),{code:'WORKBOOK_BUSY'});a.release();a.release();assert.equal(runner.heldBytes,25*1048576);
  b.release();assert.equal(runner.heldBytes,0);runner.dispose();
});
test('owned helper environment excludes provider, cookie and SSH credentials',()=>{
  const env=childEnvironment({Path:'bin',LOCALAPPDATA:'data',AWS_ACCESS_KEY_ID:'secret',GOOGLE_APPLICATION_CREDENTIALS:'secret',SSH_AUTH_SOCK:'secret',SITE_COOKIE:'secret',NODE_OPTIONS:'--require dangerous'});
  assert.deepEqual(env,{Path:'bin',LOCALAPPDATA:'data'});
});
test('cancelling a queued parse releases its reservation without cancelling the active child',async()=>{
  const child=new EventEmitter();child.pid=123;let killed=0;child.send=()=>{};child.kill=()=>{killed++;queueMicrotask(()=>child.emit('close'));};
  const runner=new WorkbookRunner({spawn:()=>child});const active=runner.parse(Buffer.from('x'));
  const abort=new AbortController();const queued=runner.parse(Buffer.from('y'),{},abort.signal);abort.abort();
  await assert.rejects(queued,{code:'ABORTED'});assert.equal(killed,0);assert.equal(runner.heldBytes,1);
  runner.dispose();await assert.rejects(active,{code:'ABORTED'});assert.equal(runner.heldBytes,0);
});
test('a child that never confirms exit fails the runner closed instead of wedging or spawning another',async t=>{
  const keepAlive=setTimeout(()=>{},3000);t.after(()=>clearTimeout(keepAlive));
  const child=new EventEmitter(),signals=[];child.pid=123;child.send=()=>{};child.kill=signal=>{signals.push(signal??'SIGTERM');};child.unref=()=>{};
  let spawned=0;const runner=new WorkbookRunner({timeoutMs:10,spawn:()=>{spawned++;return child;}});
  const first=runner.parse(Buffer.from('x')),queued=runner.parse(Buffer.from('y'));
  const settled=await Promise.allSettled([first,queued]);
  assert.equal(settled[0].reason.code,'WORKBOOK_TIMEOUT');assert.equal(settled[1].reason.code,'WORKBOOK_UNAVAILABLE');
  assert.equal(runner.closed,true);assert.equal(spawned,1);assert.ok(signals.includes('SIGKILL'));assert.equal(runner.heldBytes,0);
});
