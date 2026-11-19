import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import {
  CloudflareAccessAuthenticator,
  normalizeCloudflareAccessConfig,
  verifyCloudflareAccessJwt
} from "../server/cloudflare-access.js";

const now = Date.UTC(2026, 7, 21, 8, 0, 0);
const nowSeconds = Math.floor(now / 1000);
const config = {
  teamDomain: "example.cloudflareaccess.com",
  audience: "aud-codex-webui",
  allowedEmails: ["owner@example.com"]
};
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };

function jwt(payload = {}, kid = "test-key") {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
  const body = Buffer.from(JSON.stringify({
    iss: "https://example.cloudflareaccess.com",
    aud: "aud-codex-webui",
    email: "owner@example.com",
    sub: "owner",
    nbf: nowSeconds - 10,
    exp: nowSeconds + 3600,
    ...payload
  })).toString("base64url");
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${body}`), privateKey).toString("base64url");
  return `${header}.${body}.${signature}`;
}

test("normalizes a bounded Cloudflare Access configuration", () => {
  assert.deepEqual(normalizeCloudflareAccessConfig({
    teamDomain: "Example.CloudflareAccess.com",
    audience: "aud-codex-webui",
    allowedEmails: ["OWNER@example.com", "owner@example.com"]
  }), {
    teamDomain: "example.cloudflareaccess.com",
    audience: "aud-codex-webui",
    allowedEmails: ["owner@example.com"],
    tokenScopeId: ""
  });
  assert.throws(() => normalizeCloudflareAccessConfig({ teamDomain: "example.com" }), /teamDomain/);
});

test("verifies issuer, audience, signature, expiry and allowed email", () => {
  const identity = verifyCloudflareAccessJwt(jwt(), config, { jwks: [publicJwk], now });
  assert.deepEqual(identity, {
    email: "owner@example.com",
    subject: "owner",
    expiresAt: nowSeconds + 3600
  });
  assert.throws(() => verifyCloudflareAccessJwt(jwt({ aud: "wrong" }), config, { jwks: [publicJwk], now }), /audience/);
  assert.throws(() => verifyCloudflareAccessJwt(jwt({ email: "other@example.com" }), config, { jwks: [publicJwk], now }), /not allowed.*other@example\.com/);
  assert.throws(() => verifyCloudflareAccessJwt(jwt({ exp: nowSeconds - 120 }), config, { jwks: [publicJwk], now }), /expired/);
});

test("authenticator fetches and caches Cloudflare signing keys", async () => {
  let fetches = 0;
  const authenticator = new CloudflareAccessAuthenticator(config, {
    now: () => now,
    fetchImpl: async () => {
      fetches += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "public, max-age=600" },
        json: async () => ({ keys: [publicJwk] })
      };
    }
  });
  const req = { headers: { "cf-access-jwt-assertion": jwt() } };
  assert.equal((await authenticator.authenticateRequest(req)).email, "owner@example.com");
  assert.equal((await authenticator.authenticateRequest(req)).email, "owner@example.com");
  assert.equal(fetches, 1);
  assert.equal(await authenticator.authenticateRequest({ headers: {} }), null);
});

test("concurrent Access requests coalesce one signing-key fetch",async()=>{
  let calls=0,release;
  const pending=new Promise(resolve=>{release=resolve;});
  const auth=new CloudflareAccessAuthenticator(config,{now:()=>now,fetchImpl:async()=>{calls++;await pending;return new Response(JSON.stringify({keys:[publicJwk]}));}});
  const requests=Array.from({length:12},()=>auth.authenticateRequest({headers:{'cf-access-jwt-assertion':jwt()}}));
  release();assert.ok((await Promise.all(requests)).every(x=>x.email==='owner@example.com'));assert.equal(calls,1);
});

test("signing-key service failures are availability errors, not authentication denial",async()=>{
  const auth=new CloudflareAccessAuthenticator(config,{fetchImpl:async()=>new Response('unavailable',{status:503})});
  await assert.rejects(auth.getJwks(),error=>error.status===503&&error.code==='ACCESS_VERIFIER_UNAVAILABLE');
});

test("key-fetch deadline aborts an unresponsive request without caching its late reply",{timeout:1000},async()=>{
  let finish,signal,calls=0;
  const auth=new CloudflareAccessAuthenticator(config,{now:()=>now,timeoutMs:15,fetchImpl:async(_url,options)=>{calls++;signal=options.signal;if(calls===1)return new Promise(resolve=>{finish=resolve;});return new Response(JSON.stringify({keys:[publicJwk]}));}});
  await assert.rejects(auth.getJwks(),error=>error.code==='ACCESS_VERIFIER_UNAVAILABLE');assert.equal(signal.aborted,true);
  finish(new Response(JSON.stringify({keys:[{kid:'stale'}]})));await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await auth.getJwks(),[publicJwk]);assert.equal(calls,2);
});

test("signing-key response bytes and key count are bounded",async()=>{
  for(const body of [JSON.stringify({keys:Array.from({length:33},()=>publicJwk)}),JSON.stringify({keys:[publicJwk],padding:'x'.repeat(70000)})]){
    const auth=new CloudflareAccessAuthenticator(config,{fetchImpl:async()=>new Response(body)});
    await assert.rejects(auth.getJwks(),error=>error.code==='ACCESS_VERIFIER_UNAVAILABLE');
  }
});

test("an unknown signing key refreshes a valid cache once and concurrent requests share it", async () => {
  let calls = 0, release;
  const waiting = new Promise(resolve => { release = resolve; });
  const rotated = { ...publicJwk, kid: "rotated-key" };
  const auth = new CloudflareAccessAuthenticator(config, {
    now: () => now,
    fetchImpl: async () => {
      calls++;
      if (calls > 1) await waiting;
      return new Response(JSON.stringify({ keys: calls === 1 ? [publicJwk] : [publicJwk, rotated] }));
    }
  });
  await auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt() } });
  const requests = Array.from({ length: 12 }, () => auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt({}, "rotated-key") } }));
  release();
  assert.ok((await Promise.all(requests)).every(identity => identity.email === "owner@example.com"));
  assert.equal(calls, 2);
});

test("unknown keys have one global refresh cooldown; bad signatures never refresh", async () => {
  let clock = now, calls = 0;
  const auth = new CloudflareAccessAuthenticator(config, {
    now: () => clock,
    fetchImpl: async () => { calls++; return new Response(JSON.stringify({ keys: [publicJwk] })); }
  });
  await auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt() } });
  for (let i = 0; i < 8; i++) {
    await assert.rejects(auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt({}, `unknown-${i}`) } }), /signing key/);
  }
  assert.equal(calls, 2);
  const parts = jwt().split('.');
  parts[2] = Buffer.alloc(256).toString('base64url');
  await assert.rejects(auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": parts.join('.') } }), /signature/);
  assert.equal(calls, 2);
  clock += 30_001;
  await assert.rejects(auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt({}, 'still-unknown') } }), /signing key/);
  assert.equal(calls, 3);
});

test("a failed unknown-key refresh stays an availability error during cooldown", async () => {
  let clock = now, calls = 0;
  const auth = new CloudflareAccessAuthenticator(config, {
    now: () => clock,
    fetchImpl: async () => {
      calls++;
      return calls === 1 || calls > 2
        ? new Response(JSON.stringify({ keys: [publicJwk, ...(calls > 2 ? [{ ...publicJwk, kid: 'rotated' }] : [])] }))
        : new Response('unavailable', { status: 503 });
    }
  });
  await auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt() } });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt({}, 'rotated') } }), error => error.status === 503 && error.code === 'ACCESS_VERIFIER_UNAVAILABLE');
  }
  assert.equal(calls, 2);
  assert.equal((await auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt() } })).subject, 'owner');
  clock += 30_001;
  assert.equal((await auth.authenticateRequest({ headers: { "cf-access-jwt-assertion": jwt({}, 'rotated') } })).subject, 'owner');
  assert.equal(calls, 3);
});
