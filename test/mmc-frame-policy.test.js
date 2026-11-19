import test from 'node:test';
import assert from 'node:assert/strict';
import {patchMmcOriginSource} from '../server/mmc-frame-policy.js';
const source=`const SECURITY_HEADERS = { 'content-security-policy': "frame-ancestors 'self'", 'x-frame-options': 'SAMEORIGIN', 'cache-control': 'private, no-store' };`;
test('MMC candidate allows one explicit parent and preserves other protections',()=>{
  const result=patchMmcOriginSource(source,'https://webui.example.invalid');assert.ok(result.includes("frame-ancestors 'self' https://webui.example.invalid"));assert.ok(result.includes("'cache-control': 'private, no-store'"));assert.equal(result.includes('x-frame-options'),false);assert.equal(source.includes('SAMEORIGIN'),true);
});
test('wildcard, non-HTTPS, credentials, paths and changed source refuse candidate preparation',()=>{
  for(const origin of ['*','http://webui.example.invalid','https://*.example.invalid','https://user:pw@webui.example.invalid','https://webui.example.invalid/path'])assert.throws(()=>patchMmcOriginSource(source,origin));
  assert.throws(()=>patchMmcOriginSource(source+source,'https://webui.example.invalid'));
});
