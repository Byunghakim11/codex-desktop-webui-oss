import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readRemoteBridgeConfig} from '../server/remote-bridge-config.js';

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'cw-remote-config-')),assetRoot=path.join(root,'assets');await fs.mkdir(assetRoot);
  t.after(async()=>{if(path.dirname(root)!==os.tmpdir()||!path.basename(root).startsWith('cw-remote-config-'))throw Error('Unsafe fixture cleanup');await fs.rm(root,{recursive:true,force:true});});
  const html=Buffer.from('<html><head></head><body>reviewed fixture</body></html>');await fs.writeFile(path.join(assetRoot,'index.html'),html);
  const config={enabled:true,publicOrigin:'https://webui.example.invalid',backendOrigin:'https://1234abcd.remote-backend.pages.dev',deviceId:'device_fixture_12345678',assetRoot,assetManifest:{'index.html':createHash('sha256').update(html).digest('hex')}};
  return {root,assetRoot,config,write:async value=>fs.writeFile(path.join(root,'remote-bridge.json'),JSON.stringify(value))};
}

test('optional bridge is disabled by default and requires explicit activation',async t=>{
  const f=await fixture(t);assert.equal(readRemoteBridgeConfig(f.root),null);await f.write({enabled:false,assetRoot:'not read'});assert.equal(readRemoteBridgeConfig(f.root),null);
});

test('reviewed assets are exact hash-pinned snapshots, without private paths in public metadata',async t=>{
  const f=await fixture(t);await f.write(f.config);const config=readRemoteBridgeConfig(f.root);assert.equal(config.publicOrigin,f.config.publicOrigin);assert.equal(config.assets.size,1);assert.match(config.assets.get('index.html').bytes.toString(),/reviewed fixture/);
  await fs.writeFile(path.join(f.assetRoot,'index.html'),'unreviewed');assert.match(config.assets.get('index.html').bytes.toString(),/reviewed fixture/);assert.throws(()=>readRemoteBridgeConfig(f.root),/Invalid remote deployment/);
});

test('deployment origin and manifest cannot become an arbitrary proxy or file reader',async t=>{
  const f=await fixture(t);
  for(const value of [
    {...f.config,backendOrigin:'https://attacker.example.invalid'},
    {...f.config,backendOrigin:'https://1234abcd.remote-backend.pages.dev/path'},
    {...f.config,publicOrigin:'https://user:pass@webui.example.invalid'},
    {...f.config,assetManifest:{'../secret':f.config.assetManifest['index.html']}},
    {...f.config,assetManifest:{'index.html':'0'.repeat(64)}},
    {...f.config,deviceId:''}
  ]){await f.write(value);assert.throws(()=>readRemoteBridgeConfig(f.root),/Invalid remote deployment/);}
});
