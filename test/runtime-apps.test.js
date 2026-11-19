import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRuntimeApps,publicRuntimeApps } from '../server/runtime-apps.js';
test('runtime destinations are absent by default and authenticated-only',()=>{
  assert.deepEqual(publicRuntimeApps(normalizeRuntimeApps({version:1}),null),null);
  assert.deepEqual(publicRuntimeApps(normalizeRuntimeApps({version:1}),{id:'owner'}),{apps:[]});
});
test('only HTTPS base URLs for known companions are exported',()=>{
  const config=normalizeRuntimeApps({version:1,apps:{mirror:{label:'MMC',url:'https://remote.example.invalid/'},opencodex:{url:'https://admin.example.invalid/'}}});
  assert.equal(publicRuntimeApps(config,{id:'owner'}).apps.length,2);
  for(const url of ['http://remote.example.invalid/','https://user:secret@remote.example.invalid','https://remote.example.invalid/?token=secret','https://remote.example.invalid/#token','https://remote.example.invalid/\n'])assert.throws(()=>normalizeRuntimeApps({version:1,apps:{mirror:{url}}}));
  assert.throws(()=>normalizeRuntimeApps({version:1,apps:{unknown:{url:'https://remote.example.invalid/'}}}));
});
test('site account labels are masked and server-only driver settings stay private',()=>{
  const config=normalizeRuntimeApps({version:1,sites:[{id:'portal',label:'Portal',url:'https://login.example.invalid/',account:'owner@example.invalid',profile:'profile-1',successSelector:'[data-authenticated="true"]'}]});
  const published=JSON.stringify(publicRuntimeApps(config,{id:'owner'}));
  assert.equal(published.includes('owner@example.invalid'),false);assert.equal(published.includes('successSelector'),false);
  assert.equal(config.sites[0].accountHint.includes('owner'),false);
});
test('an explicit empty login selector/button keeps a registered site in manual mode',()=>{
  const config=normalizeRuntimeApps({version:1,sites:[{id:'portal',url:'https://portal.example.invalid/',profile:'',successSelector:'',loginButton:''}]});
  assert.equal(config.sites[0].loginButton,'');assert.equal(config.sites[0].successSelector,'');
});
