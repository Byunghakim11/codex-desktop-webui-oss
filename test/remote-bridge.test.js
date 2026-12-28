import test from 'node:test';
import assert from 'node:assert/strict';

const remoteModule = await import('../server/remote-bridge.js').catch((error) => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});
const PUBLIC = 'https://webui.example.invalid';
const BACKEND = 'https://a1b2c3d4.mirror-viewer.pages.dev';
const DEVICE = 'device_primary';
const START = 1_799_999_000_000;
const manifest = () => new Map([
  ['index.html', { bytes: Buffer.from('<!doctype html><html><head><title>Remote</title></head><body></body></html>'), type: 'text/html; charset=utf-8' }],
  ['assets/known.js', { bytes: Buffer.from('export const trusted = true;'), type: 'text/javascript; charset=utf-8' }],
]);
const verified = (overrides = {}) => ({ scopeId: 'scope-owner', subject: 'owner-sub', email: 'owner@example.invalid', expiresAt: (START + 60_000) / 1000, assertion: 'verified.assertion.only', ...overrides });
const token = (overrides = {}) => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: (START + 50_000) / 1000, ...overrides })).toString('base64url')}.signature`;
const success = (overrides = {}) => ({ ticket: token(), sessionId: 'session_initial1', deviceId: DEVICE, permission: 'control', ...overrides });

test('actual two-part HMAC ticket expiration shortens successful response retention',async()=>{
  let clock=START,calls=0;
  const ticket=Buffer.from(JSON.stringify({exp:(START+1000)/1000})).toString('base64url')+'.hmac_signature';
  const bridge=fixture({now:()=>clock,fetchImpl:async()=>{calls++;return json(success({ticket}));}});
  const ctx=await context(bridge);assert.equal((await bridge.handle(api(ctx))).status,200);
  clock+=2000;assert.equal((await bridge.handle(api(ctx))).status,409);assert.equal(calls,1);bridge.dispose();
});
const json = (body, init = {}) => new Response(JSON.stringify(body), { ...init, headers: { 'content-type': 'application/json', ...init.headers } });
function fixture(options = {}) {
  assert.equal(typeof remoteModule.createRemoteBridge, 'function', 'createRemoteBridge must be implemented');
  return remoteModule.createRemoteBridge({ publicOrigin: PUBLIC, backendOrigin: BACKEND, deviceId: DEVICE, assets: manifest(), authenticate: async () => verified(), fetchImpl: async () => json(success()), now: () => START, ...options });
}
function req(path, init = {}) {
  return new Request(`${PUBLIC}${path}`, init);
}
async function context(bridge, headers = {}) {
  const response = await bridge.handle(req('/_remote/', { headers }));
  assert.equal(response.status, 200);
  const html = await response.text();
  const read = (name) => new RegExp(`<meta name="${name}" content="([^"]+)">`).exec(html)?.[1];
  return { id: read('codex-remote-context'), csrf: read('codex-remote-csrf'), generation: read('codex-remote-generation'), expires: read('codex-remote-auth-expires'), html, response };
}
function api(ctx, { path = '/_remote/session/ticket', method = 'POST', body = { permission: 'control' }, requestId = 'request_0000000001', headers = {}, signal } = {}) {
  return req(path, { method, headers: { origin: PUBLIC, 'content-type': 'application/json', 'x-codex-remote-context': ctx.id, 'x-codex-remote-csrf': ctx.csrf, 'x-codex-remote-generation': ctx.generation, 'x-codex-remote-request': requestId, 'x-codex-remote-intent': 'new', ...headers }, ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}), signal });
}
async function until(predicate) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise(setImmediate);
  }
  assert.fail('expected asynchronous boundary was not reached');
}

test('remote bridge rejects non-origin and mutable backend configuration', () => {
  assert.equal(typeof remoteModule.createRemoteBridge, 'function');
  for (const publicOrigin of ['http://webui.example.invalid', `${PUBLIC}/`, `${PUBLIC}/path`, `${PUBLIC}?x`, 'https://user:pass@webui.example.invalid']) {
    assert.throws(() => fixture({ publicOrigin }));
  }
  for (const backendOrigin of ['https://mirror-viewer.pages.dev', 'https://branch.mirror-viewer.pages.dev', `${BACKEND}/`, `${BACKEND}:443`, `${BACKEND}/session/ticket`, 'http://a1b2c3d4.mirror-viewer.pages.dev', 'https://a1b2c3d4.mirror-viewer.pages.dev@evil.invalid']) {
    assert.throws(() => fixture({ backendOrigin }));
  }
});

test('every request uses the verifier, rejects unauthenticated/audience-denied identity, and distinguishes verifier outage', async () => {
  let checks = 0;
  const bridge = fixture({ authenticate: async (request) => {
    checks += 1;
    if (request.headers.get('x-test-audience') === 'legacy') return null;
    if (request.headers.has('x-test-outage')) throw Object.assign(new Error('secret verifier details'), { status: 503, code: 'ACCESS_VERIFIER_UNAVAILABLE' });
    return null;
  } });
  for (const path of ['/_remote/', '/_remote/assets/known.js', '/_remote/session/ticket', '/outside']) {
    assert.equal((await bridge.handle(req(path, { headers: { 'x-test-audience': 'legacy' } }))).status, 401);
  }
  const outage = await bridge.handle(req('/_remote/', { headers: { 'x-test-outage': '1' } }));
  assert.equal(outage.status, 503);
  assert.equal((await outage.json()).code, 'ACCESS_VERIFIER_UNAVAILABLE');
  assert.equal(checks, 5);
  bridge.dispose();
});

test('missing scope/subject/assertion and expired verified identity fail closed', async () => {
  for (const identity of [verified({ scopeId: '' }), verified({ subject: '' }), verified({ assertion: '' }), verified({ expiresAt: START / 1000 }), verified({ expiresAt: '9999999999' })]) {
    const bridge = fixture({ authenticate: async () => identity });
    assert.equal((await bridge.handle(req('/_remote/'))).status, 401);
    bridge.dispose();
  }
});

test('manifest-only HTML injects RAM context without granting a ticket or exposing assertions', async () => {
  let upstream = 0;
  const bridge = fixture({ fetchImpl: async () => { upstream += 1; return json(success()); } });
  const first = await context(bridge);
  const next = await context(bridge);
  assert.match(first.id, /^[A-Za-z0-9_-]{32,}$/);
  assert.match(first.csrf, /^[A-Za-z0-9_-]{32,}$/);
  assert.ok(Number(next.generation) > Number(first.generation));
  assert.equal(Number(first.expires), START + 60_000);
  assert.ok(first.html.indexOf('codex-remote-context') < first.html.indexOf('</head>'));
  assert.equal(first.html.includes('verified.assertion.only'), false);
  assert.equal(upstream, 0);
  assert.match(first.response.headers.get('cache-control'), /no-store/);
  assert.equal(first.response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(first.response.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(first.response.headers.get('content-security-policy'), /object-src 'none'/);
  assert.doesNotMatch(first.response.headers.get('content-security-policy'), /unsafe-/);
  for (const permission of ['camera', 'microphone', 'geolocation']) {
    assert.ok(first.response.headers.get('permissions-policy').includes(`${permission}=()`));
  }
  for (const permission of ['clipboard-read','clipboard-write']) {
    assert.ok(first.response.headers.get('permissions-policy').includes(`${permission}=(self)`));
  }
  for(const resource of ['/_remote/assets/known.js','/_remote/assets/missing.js']){
    const response=await bridge.handle(req(resource));
    for(const permission of ['clipboard-read','clipboard-write'])assert.ok(response.headers.get('permissions-policy').includes(`${permission}=()`));
  }
  bridge.dispose();
});

test('integrated document bootstrap cannot be triggered by cross-site embedding or browser prerender',async()=>{
  const bridge=fixture();
  for(const headers of [{'sec-fetch-site':'cross-site','sec-fetch-dest':'iframe'},{'sec-fetch-site':'same-origin','sec-fetch-dest':'document'},{'sec-fetch-site':'same-origin','sec-purpose':'prefetch;prerender'}])assert.equal((await bridge.handle(req('/_remote/',{headers}))).status,403);
  assert.equal(bridge.getStatus().contexts,0);
  assert.equal((await bridge.handle(req('/_remote/',{headers:{'sec-fetch-site':'same-origin','sec-fetch-dest':'iframe'}}))).status,200);
  bridge.dispose();
});

test('exact manifest rejects query, encoded separators, traversal, undeclared files and alternate origins', async () => {
  const bridge = fixture();
  for (const path of ['/_remote/?x=1', '/_remote/assets%2fknown.js', '/_remote/assets%5cknown.js', '/_remote/%2e%2e/outside', '/_remote/assets//known.js', '/_remote/assets/unknown.js', '/_remote/index.html?']) {
    assert.ok((await bridge.handle(req(path))).status >= 400, path);
  }
  assert.equal((await bridge.handle(new Request('https://other.invalid/_remote/'))).status, 403);
  const head = await bridge.handle(req('/_remote/assets/known.js', { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await bridge.handle(req('/_remote/assets/known.js', { method: 'POST' }))).status, 405);
  bridge.dispose();
});

test('POST requires exact Origin, JSON, context, constant-time CSRF, generation and request id', async () => {
  let upstream = 0;
  const bridge = fixture({ fetchImpl: async () => { upstream += 1; return json(success()); } });
  const ctx = await context(bridge);
  const variants = [
    { origin: 'https://other.invalid' }, { origin: 'null' }, { origin: `${PUBLIC}/` },
    { 'content-type': 'text/plain' }, { 'x-codex-remote-context': 'unknown' },
    { 'x-codex-remote-csrf': 'incorrect' }, { 'x-codex-remote-generation': '9999' },
    { 'x-codex-remote-request': '' }, { 'x-codex-remote-request': '../request' },
  ];
  for (const headers of variants) assert.ok((await bridge.handle(api(ctx, { headers }))).status >= 400);
  assert.equal(upstream, 0);
  bridge.dispose();
});

test('context belongs to exact scope, subject and email, and expires with parent authorization', async () => {
  let identity = verified();
  let clock = START;
  let upstream = 0;
  const bridge = fixture({ authenticate: async () => identity, now: () => clock, fetchImpl: async () => { upstream += 1; return json(success()); } });
  const ctx = await context(bridge);
  for (const identityDelta of [{ scopeId: 'other-scope' }, { subject: 'other-subject' }, { email: 'other@example.invalid' }]) {
    identity = verified(identityDelta);
    assert.equal((await bridge.handle(api(ctx))).status, 403);
  }
  identity = verified({ expiresAt: (START + 3600_000) / 1000 });
  clock += 60_001;
  assert.equal((await bridge.handle(api(ctx))).status, 403);
  assert.equal(upstream, 0);
  bridge.dispose();
});

test('only 64 contexts are retained and expired entries are reclaimed', async () => {
  let clock = START;
  const bridge = fixture({ now: () => clock, authenticate: async () => verified({ expiresAt: (clock + 1000) / 1000 }) });
  for (let i = 0; i < 64; i += 1) await context(bridge);
  assert.equal((await bridge.handle(req('/_remote/'))).status, 429);
  assert.equal(bridge.getStatus().contexts, 64);
  clock += 1001;
  await context(bridge);
  assert.equal(bridge.getStatus().contexts, 1);
  bridge.dispose();
});

test('new session is explicit and fixed upstream receives only verified assertion and allowlisted headers', async () => {
  const calls = [];
  const bridge = fixture({ fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); return json(success(), { headers: { 'set-cookie': 'upstream=secret', 'access-control-allow-origin': '*', 'x-upstream-secret': 'private' } }); } });
  const ctx = await context(bridge);
  assert.equal((await bridge.handle(api(ctx, { headers: { 'x-codex-remote-intent': '' } }))).status, 409);
  const response = await bridge.handle(api(ctx, { headers: { cookie: 'secret-cookie', authorization: 'Bearer secret', 'cf-access-jwt-assertion': 'caller-forgery', 'x-forwarded-host': 'evil.invalid' } }));
  assert.equal(response.status, 200);
  assert.equal(calls[0].url, `${BACKEND}/session/webui-ticket?permission=control`);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'manual');
  const sent = new Headers(calls[0].init.headers);
  assert.equal(sent.get('origin'), PUBLIC);
  assert.equal(sent.get('cf-access-jwt-assertion'), 'verified.assertion.only');
  for (const name of ['cookie', 'authorization', 'x-forwarded-host']) assert.equal(sent.has(name), false);
  for (const name of ['set-cookie', 'access-control-allow-origin', 'x-upstream-secret']) assert.equal(response.headers.has(name), false);
  assert.equal((await bridge.handle(api(ctx, { requestId: 'request_second0001' }))).status, 409);
  assert.equal(calls.length, 1);
  bridge.dispose();
});

test('strict ticket request rejects extra fields, invalid sessions, absent/unexpected proofs and mismatched issued permission', async () => {
  let calls = 0;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return json(success()); } });
  const ctx = await context(bridge);
  for (const body of [{ permission: 'admin' }, { permission: 'control', url: 'https://evil.invalid' }, [], { permission: 'control', sessionId: 'other' }, { permission: 'control', sessionId: 'session_initial1' }]) {
    assert.ok((await bridge.handle(api(ctx, { body }))).status >= 400);
  }
  assert.ok((await bridge.handle(api(ctx, { headers: { 'x-mirror-resume-ticket': token() } }))).status >= 400);
  assert.equal(calls, 0);
  assert.equal((await bridge.handle(api(ctx))).status, 200);
  assert.equal((await bridge.handle(api(ctx, { requestId: 'resume_0000000001', body: { permission: 'view', sessionId: 'session_initial1' }, headers: { 'x-mirror-resume-ticket': token() } }))).status, 409);
  assert.equal((await bridge.handle(api(ctx, { requestId: 'resume_0000000002', body: { permission: 'control', sessionId: 'session_another1' }, headers: { 'x-mirror-resume-ticket': token() } }))).status, 409);
  assert.equal(calls, 1);
  bridge.dispose();
});

test('idempotent duplicates share one issuance and reject changed payload under the same request id', async () => {
  let calls = 0;
  let release;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return new Promise((resolve) => { release = resolve; }); } });
  const ctx = await context(bridge);
  const first = bridge.handle(api(ctx));
  await until(() => calls === 1);
  const duplicate = bridge.handle(api(ctx));
  const conflict = await bridge.handle(api(ctx, { body: { permission: 'view' } }));
  assert.equal(conflict.status, 409);
  release(json(success()));
  const responses = await Promise.all([first, duplicate]);
  assert.deepEqual(await responses[0].json(), await responses[1].json());
  assert.equal((await bridge.handle(api(ctx))).status, 200);
  assert.equal(calls, 1);
  bridge.dispose();
});

test('owner/device new issuance and same-context renewals are single flight', async () => {
  let calls = 0;
  let release;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return new Promise((resolve) => { release = resolve; }); } });
  const one = await context(bridge);
  const two = await context(bridge);
  const first = bridge.handle(api(one));
  await until(() => calls === 1);
  assert.equal((await bridge.handle(api(two))).status, 429);
  assert.equal((await bridge.handle(api(one, { requestId: 'request_other0001' }))).status, 429);
  release(json(success()));
  assert.equal((await first).status, 200);
  const renewal = bridge.handle(api(one, { requestId: 'resume_0000000001', body: { permission: 'control', sessionId: 'session_initial1' }, headers: { 'x-mirror-resume-ticket': token() } }));
  await until(() => calls === 2);
  assert.equal((await bridge.handle(api(one, { requestId: 'resume_0000000002', body: { permission: 'control', sessionId: 'session_initial1' }, headers: { 'x-mirror-resume-ticket': token() } }))).status, 429);
  release(json(success()));
  assert.equal((await renewal).status, 200);
  bridge.dispose();
});

test('proof denial never falls back to a new session and blocks further automatic renewal', async () => {
  let calls = 0;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return calls === 1 ? json(success()) : json({ code: 'RESUME_PROOF_INVALID', secret: 'do-not-return' }, { status: 403 }); } });
  const ctx = await context(bridge);
  await bridge.handle(api(ctx));
  const renewal = () => api(ctx, { requestId: `resume_000000000${calls}`, body: { permission: 'control', sessionId: 'session_initial1' }, headers: { 'x-mirror-resume-ticket': token() } });
  const denial = await bridge.handle(renewal());
  assert.equal(denial.status, 403);
  assert.equal(denial.headers.get('x-codex-remote-denial'), 'RESUME_PROOF_INVALID');
  assert.equal((await denial.json()).code, 'RESUME_PROOF_INVALID');
  assert.equal((await bridge.handle(renewal())).status, 409);
  assert.equal((await bridge.handle(api(ctx, { requestId: 'new_after_denial1' }))).status, 409);
  assert.equal((await bridge.handle(api(ctx))).status, 409);
  assert.equal(calls, 2);
  bridge.dispose();
});

test('request, proof and assertion limits reject before forwarding', async () => {
  let calls = 0;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return json(success()); } });
  const ctx = await context(bridge);
  assert.equal((await bridge.handle(api(ctx, { body: ' '.repeat(4097) }))).status, 413);
  assert.equal((await bridge.handle(api(ctx, { body: { permission: 'control', sessionId: 'session_initial1' }, headers: { 'x-mirror-resume-ticket': 'p'.repeat(4097) } }))).status, 413);
  assert.equal(calls, 0);
  bridge.dispose();
  const oversized = fixture({ authenticate: async () => verified({ assertion: 'a'.repeat(16385) }) });
  assert.equal((await oversized.handle(req('/_remote/'))).status, 413);
  oversized.dispose();
});

test('redirects, non-JSON and oversized replies fail closed without leaking upstream data', async () => {
  const replies = [
    () => new Response(null, { status: 302, headers: { location: 'https://evil.invalid/?ticket=secret' } }),
    () => new Response('<html>secret upstream login</html>', { headers: { 'content-type': 'text/html' } }),
    () => json({ ...success(), secret: 's'.repeat(17_000) }),
    () => json(success({ sessionId: 'session_another1', permission: 'view', deviceId: 'device_other' })),
  ];
  for (const reply of replies) {
    const bridge = fixture({ fetchImpl: async () => reply() });
    const ctx = await context(bridge);
    const response = await bridge.handle(api(ctx));
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /secret|evil|device_other|session_another1/);
    assert.equal(response.headers.has('location'), false);
    bridge.dispose();
  }
});

test('DELETE closes only its context and suppresses late upstream replies after abort', async () => {
  let release;
  let sentSignal;
  const bridge = fixture({ fetchImpl: async (_url, init) => { sentSignal = init.signal; return new Promise((resolve) => { release = resolve; }); } });
  const one = await context(bridge);
  const two = await context(bridge);
  const pending = bridge.handle(api(one));
  await until(() => release);
  assert.equal((await bridge.handle(api(one, { path: '/_remote/context', method: 'DELETE' }))).status, 204);
  assert.equal(sentSignal.aborted, true);
  assert.equal((await pending).status, 409);
  release(json(success()));
  await new Promise(setImmediate);
  assert.equal((await bridge.handle(api(one))).status, 403);
  assert.equal(bridge.getStatus().contexts, 1);
  assert.equal((await bridge.handle(api(two, { path: '/_remote/context', method: 'DELETE' }))).status, 204);
  bridge.dispose();
});

test('request abort cancels upstream and disposal prevents a late result becoming a cached ticket', async () => {
  let release;
  let sentSignal;
  const bridge = fixture({ fetchImpl: async (_url, init) => { sentSignal = init.signal; return new Promise((resolve) => { release = resolve; }); } });
  const ctx = await context(bridge);
  const controller = new AbortController();
  const pending = bridge.handle(api(ctx, { signal: controller.signal }));
  await until(() => release);
  controller.abort();
  assert.equal((await pending).status, 409);
  assert.equal(sentSignal.aborted, true);
  bridge.dispose();
  release(json(success()));
  await new Promise(setImmediate);
  assert.equal(bridge.getStatus().contexts, 0);
  assert.equal(bridge.getStatus().cachedOperations, 0);
  assert.equal((await bridge.handle(api(ctx))).status, 503);
});

test('absolute deadline covers a never-resolving backend and disallows automatic new issuance after unknown outcome', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sent = false;
  let sentSignal;
  const bridge = fixture({ fetchImpl: async (_url, init) => { sent = true; sentSignal = init.signal; return new Promise(() => {}); } });
  const ctx = await context(bridge);
  const pending = bridge.handle(api(ctx));
  await until(() => sent);
  t.mock.timers.tick(10_000);
  assert.equal((await pending).status, 504);
  assert.equal(sentSignal.aborted, true);
  assert.equal((await bridge.handle(api(ctx, { requestId: 'after_timeout001' }))).status, 409);
  bridge.dispose();
});

test('bounded global backend queue rejects the 41st operation and drains cancelled entries', async () => {
  const releases = [];
  const bridge = fixture({ authenticate: async (request) => verified({ subject: request.headers.get('x-test-owner') || 'default' }), fetchImpl: async () => new Promise((resolve) => releases.push(resolve)) });
  const contexts = [];
  for (let i = 0; i < 41; i += 1) contexts.push(await context(bridge, { 'x-test-owner': `owner${i}` }));
  const pending = contexts.slice(0, 40).map((ctx, i) => bridge.handle(api(ctx, { headers: { 'x-test-owner': `owner${i}` } })));
  await until(() => bridge.getStatus().queuedBackend === 32);
  assert.equal(releases.length, 8);
  assert.equal((await bridge.handle(api(contexts[40], { headers: { 'x-test-owner': 'owner40' } }))).status, 429);
  bridge.dispose();
  assert.ok((await Promise.all(pending)).every((response) => response.status === 409 || response.status === 503));
  assert.equal(bridge.getStatus().queuedBackend, 0);
  for (const release of releases) release(json(success()));
});

test('UAC has its own single flight, forwards bounded raw JSON and never copies credentials', async () => {
  const calls = [];
  const bridge = fixture({ fetchImpl: async (url, init) => { calls.push({ url, init }); return json({ lease: 'signed-view-only-lease' }); } });
  const ctx = await context(bridge);
  const raw = '{ "sessionId":"session_initial1", "ticket":"opaque-proof" }';
  const response = await bridge.handle(api(ctx, { path: '/_remote/uac/view-lease', body: raw, headers: { authorization: 'Bearer secret', cookie: 'secret=1' } }));
  assert.equal(response.status, 200);
  assert.equal(calls[0].url, `${BACKEND}/uac/webui-view-lease`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, raw);
  assert.equal(new Headers(calls[0].init.headers).get('origin'), PUBLIC);
  assert.equal(new Headers(calls[0].init.headers).has('cookie'), false);
  assert.equal(new Headers(calls[0].init.headers).has('authorization'), false);
  assert.deepEqual(await response.json(), { lease: 'signed-view-only-lease' });
  bridge.dispose();
});

test('events and status contain only counters, fixed enums and safe request metadata', async () => {
  const events = [];
  const bridge = fixture({ onEvent: (event) => events.push(event) });
  const ctx = await context(bridge);
  await bridge.handle(api(ctx));
  const report = JSON.stringify({ events, status: bridge.getStatus() });
  assert.doesNotMatch(report, /assertion|owner@example|owner-sub|scope-owner|session_initial1|signature|https:|codex-remote-context/);
  assert.ok(events.length >= 2);
  for (const event of events) {
    assert.ok(['request_complete'].includes(event.type));
    assert.ok(Number.isInteger(event.status));
    assert.ok(event.durationMs >= 0);
    assert.ok(Object.keys(event).every((key) => ['type', 'status', 'requestId', 'durationMs'].includes(key)));
  }
  bridge.dispose();
});

test('manifest snapshots caller bytes and refuses service-worker registration requests', async () => {
  const assets = manifest();
  const bridge = fixture({ assets });
  assets.get('assets/known.js').bytes.fill(120);
  assets.set('assets/unreviewed.js', { bytes: Buffer.from('unreviewed'), type: 'text/javascript' });
  assert.equal(await (await bridge.handle(req('/_remote/assets/known.js'))).text(), 'export const trusted = true;');
  assert.equal((await bridge.handle(req('/_remote/assets/unreviewed.js'))).status, 404);
  assert.equal((await bridge.handle(req('/_remote/assets/known.js', { headers: { 'service-worker': 'script' } }))).status, 403);
  bridge.dispose();
});

test('streaming request limit is enforced without trusting content-length', async () => {
  let calls = 0;
  let cancelled = false;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return json(success()); } });
  const ctx = await context(bridge);
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(4096)); controller.enqueue(new Uint8Array(1)); }, cancel() { cancelled = true; } });
  const response = await bridge.handle(new Request(`${PUBLIC}/_remote/session/ticket`, { method: 'POST', headers: api(ctx).headers, body, duplex: 'half' }));
  assert.equal(response.status, 413);
  assert.equal(cancelled, true);
  assert.equal(calls, 0);
  bridge.dispose();
});

test('unread upstream bodies are cancelled on oversized declarations and non-JSON response rejection', async () => {
  for (const headers of [{ 'content-type': 'text/html' }, { 'content-type': 'application/json', 'content-length': '16385' }]) {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const bridge = fixture({ fetchImpl: async () => new Response(body, { headers }) });
    const ctx = await context(bridge);
    assert.equal((await bridge.handle(api(ctx))).status, 503);
    assert.equal(cancelled, true);
    bridge.dispose();
  }
});

test('aborted requests drain a rejecting verifier promise without unhandled rejection', async () => {
  const bridge = fixture({ authenticate: async () => { throw new Error('private verifier error'); } });
  const controller = new AbortController();
  controller.abort();
  const response = await bridge.handle(req('/_remote/', { signal: controller.signal }));
  assert.equal(response.status, 409);
  await new Promise(setImmediate);
  bridge.dispose();
});

test('late result after parent authorization expires cannot be returned or cached', async () => {
  let clock = START;
  let release;
  const bridge = fixture({ now: () => clock, authenticate: async () => verified({ expiresAt: (START + 2_000) / 1000 }), fetchImpl: async () => new Promise((resolve) => { release = resolve; }) });
  const ctx = await context(bridge);
  const pending = bridge.handle(api(ctx));
  await until(() => release);
  clock += 2_001;
  release(json(success()));
  const response = await pending;
  assert.equal(response.status, 401);
  assert.equal(bridge.getStatus().cachedOperations, 0);
  bridge.dispose();
});

test('response streaming limit aborts and cancels a body with a dishonest short content-length', async () => {
  let cancelled = false;
  const bridge = fixture({ fetchImpl: async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(16 * 1024)); controller.enqueue(new Uint8Array(1)); }, cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json', 'content-length': '2' } }) });
  const ctx = await context(bridge);
  assert.equal((await bridge.handle(api(ctx))).status, 503);
  assert.equal(cancelled, true);
  assert.equal(bridge.getStatus().cachedOperations, 0);
  bridge.dispose();
});

test('UAC and ticket may proceed independently, but distinct concurrent UAC requests are refused', async () => {
  const pendingBackend = [];
  const bridge = fixture({ fetchImpl: async (url) => new Promise((resolve) => pendingBackend.push({ url, resolve })) });
  const ctx = await context(bridge);
  const ticket = bridge.handle(api(ctx));
  const lease = bridge.handle(api(ctx, { path: '/_remote/uac/view-lease', requestId: 'uac_request000001', body: { deviceId: DEVICE } }));
  await until(() => pendingBackend.length === 2);
  assert.equal((await bridge.handle(api(ctx, { path: '/_remote/uac/view-lease', requestId: 'uac_request000002', body: { deviceId: DEVICE } }))).status, 429);
  for (const item of pendingBackend) item.resolve(item.url.includes('/uac/') ? json({ token: 'lease', expiresAt: START + 10_000, devicePublicKey: { kty: 'RSA' } }) : json(success()));
  assert.equal((await ticket).status, 200);
  assert.equal((await lease).status, 200);
  bridge.dispose();
});

test('only four recent operations per context are retained and opaque token expiry only shortens cache lifetime', async () => {
  let calls = 0;
  let clock = START;
  const bridge = fixture({ now: () => clock, fetchImpl: async () => { calls += 1; return json(success({ ticket: token({ exp: (START + 10_000) / 1000 }) })); } });
  const ctx = await context(bridge);
  await bridge.handle(api(ctx));
  for (let i = 1; i <= 7; i += 1) {
    const response = await bridge.handle(api(ctx, { requestId: `renew_cache_0000${i}`, body: { permission: 'control', sessionId: 'session_initial1' }, headers: { 'x-mirror-resume-ticket': token() } }));
    assert.equal(response.status, 200);
    assert.ok(bridge.getStatus().cachedOperations <= 4);
  }
  assert.equal(bridge.getStatus().cachedOperations, 4);
  assert.equal(calls, 8);
  clock += 10_001;
  assert.equal(bridge.getStatus().cachedOperations, 0);
  assert.equal(bridge.getStatus().contexts, 1);
  bridge.dispose();
});

test('known upstream denials/availability codes are stripped to typed codes and never impersonate parent login expiry', async () => {
  for (const [code, upstreamStatus, wanted] of [['ACCESS_DENIED', 403, 403], ['RESUME_PROOF_REQUIRED', 401, 403], ['ACCESS_VERIFIER_UNAVAILABLE', 503, 503], ['WEBUI_AUTH_NOT_CONFIGURED', 503, 503], ['TICKET_ISSUER_ERROR', 500, 503], ['OTHER_PRIVATE_REASON', 500, 503]]) {
    const bridge = fixture({ fetchImpl: async () => json({ code, reason: 'private detail', claims: { email: 'private' } }, { status: upstreamStatus }) });
    const ctx = await context(bridge);
    const response = await bridge.handle(api(ctx));
    assert.equal(response.status, wanted);
    assert.deepEqual(await response.json(), { code: code === 'OTHER_PRIVATE_REASON' ? 'REMOTE_UPSTREAM_FAILED' : code });
    bridge.dispose();
  }
});

test('absolute deadline includes a stalled request body without any backend forwarding', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return json(success()); } });
  const ctx = await context(bridge);
  const body = new ReadableStream();
  const pending = bridge.handle(new Request(`${PUBLIC}/_remote/session/ticket`, { method: 'POST', headers: api(ctx).headers, body, duplex: 'half' }));
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  assert.equal((await pending).status, 504);
  assert.equal(calls, 0);
  bridge.dispose();
});

test('scope revocation while reading a request body prevents forwarding', async () => {
  let enabled = true;
  let checks = 0;
  let calls = 0;
  let stream;
  const bridge = fixture({ authenticate: async () => { checks += 1; if (!enabled) throw Object.assign(new Error('disabled scope'), { status: 403 }); return verified(); }, fetchImpl: async () => { calls += 1; return json(success()); } });
  const ctx = await context(bridge);
  const body = new ReadableStream({ start(controller) { stream = controller; } });
  const pending = bridge.handle(new Request(`${PUBLIC}/_remote/session/ticket`, { method: 'POST', headers: api(ctx).headers, body, duplex: 'half' }));
  await until(() => checks >= 2);
  enabled = false;
  stream.enqueue(Buffer.from('{"permission":"control"}'));
  stream.close();
  assert.equal((await pending).status, 403);
  assert.equal(calls, 0);
  bridge.dispose();
});

test('scope revocation while queued is reverified before a backend slot forwards the request', async () => {
  let revoked = false;
  let calls = 0;
  const releases = [];
  const bridge = fixture({ authenticate: async (request) => {
    const owner = request.headers.get('x-test-owner');
    if (owner === 'owner8' && revoked) throw Object.assign(new Error('disabled scope'), { status: 403 });
    return verified({ subject: owner });
  }, fetchImpl: async () => { calls += 1; return new Promise((resolve) => releases.push(resolve)); } });
  const contexts = [];
  for (let i = 0; i < 9; i += 1) contexts.push(await context(bridge, { 'x-test-owner': `owner${i}` }));
  const pending = contexts.map((ctx, i) => bridge.handle(api(ctx, { headers: { 'x-test-owner': `owner${i}` } })));
  await until(() => bridge.getStatus().queuedBackend === 1);
  revoked = true;
  releases[0](json(success()));
  assert.equal((await pending[8]).status, 403);
  assert.equal(calls, 8);
  bridge.dispose();
  for (const release of releases.slice(1)) release(json(success()));
  await Promise.all(pending);
});

test('scope revocation during backend work blocks the reply and cache even when the backend succeeds', async () => {
  let enabled = true;
  let release;
  const bridge = fixture({ authenticate: async () => { if (!enabled) throw Object.assign(new Error('disabled scope'), { status: 403 }); return verified(); }, fetchImpl: async () => new Promise((resolve) => { release = resolve; }) });
  const ctx = await context(bridge);
  const pending = bridge.handle(api(ctx));
  await until(() => release);
  enabled = false;
  release(json(success()));
  assert.equal((await pending).status, 403);
  assert.equal(bridge.getStatus().cachedOperations, 0);
  bridge.dispose();
});

test('queued operations consume the same absolute deadline and never forward after timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const bridge = fixture({ authenticate: async (request) => verified({ subject: request.headers.get('x-test-owner') }), fetchImpl: async () => { calls += 1; return new Promise(() => {}); } });
  const pending = [];
  for (let i = 0; i < 9; i += 1) {
    const ctx = await context(bridge, { 'x-test-owner': `owner${i}` });
    pending.push(bridge.handle(api(ctx, { headers: { 'x-test-owner': `owner${i}` } })));
  }
  await until(() => bridge.getStatus().queuedBackend === 1);
  t.mock.timers.tick(10_000);
  assert.ok((await Promise.all(pending)).every((response) => response.status === 504));
  assert.equal(calls, 8);
  assert.equal(bridge.getStatus().queuedBackend, 0);
  bridge.dispose();
});

test('resume idempotency hashes proof content and does not replay a result for a changed proof', async () => {
  let calls = 0;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return json(success()); } });
  const ctx = await context(bridge);
  await bridge.handle(api(ctx));
  const renewal = { requestId: 'resume_proof00001', body: { permission: 'control', sessionId: 'session_initial1' }, headers: { 'x-mirror-resume-ticket': token() } };
  assert.equal((await bridge.handle(api(ctx, renewal))).status, 200);
  assert.equal((await bridge.handle(api(ctx, { ...renewal, headers: { 'x-mirror-resume-ticket': token({ nonce: 'different' }) } }))).status, 409);
  assert.equal(calls, 2);
  bridge.dispose();
});

test('each success identity field is independently validated and resume cannot change session', async () => {
  for (const delta of [{ deviceId: 'device_other' }, { permission: 'view' }, { sessionId: 'malformed' }, { ticket: '' }, { ticket: null }]) {
    const bridge = fixture({ fetchImpl: async () => json(success(delta)) });
    const ctx = await context(bridge);
    assert.equal((await bridge.handle(api(ctx))).status, 503);
    assert.equal(bridge.getStatus().cachedOperations, 0);
    bridge.dispose();
  }
  let calls = 0;
  const bridge = fixture({ fetchImpl: async () => { calls += 1; return json(success(calls > 1 ? { sessionId: 'session_another1' } : {})); } });
  const ctx = await context(bridge);
  assert.equal((await bridge.handle(api(ctx))).status, 200);
  assert.equal((await bridge.handle(api(ctx, { requestId: 'resume_other0001', body: { permission: 'control', sessionId: 'session_initial1' }, headers: { 'x-mirror-resume-ticket': token() } }))).status, 503);
  assert.equal(calls, 2);
  bridge.dispose();
});
