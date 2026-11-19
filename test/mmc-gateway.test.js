import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import gateway, { gatewayFetch } from '../cloudflare/mmc-gateway.js';

const PUBLIC = 'https://remote.example.invalid';
const BACKEND = 'https://1a2b3c4d.viewer-snapshot.pages.dev';
const PARENT = 'https://workbench.example.invalid';
const OWNER = 'owner@example.invalid';
const ASSERTION = 'header.payload.signature';
const COOKIE_ASSERTION = 'cookie.payload.signature';
const HTML = '<!doctype html><title>KBH Remote</title>';
const JS = 'export const transport = "existing-web-rtc";';
const CSS = 'body { color: #123; }';
const digest = value => createHash('sha256').update(value).digest('hex');
const logRecords = [];
const originalInfo = console.info;
const originalFetch = globalThis.fetch;

test.before(() => {
  console.info = record => logRecords.push(record);
  globalThis.fetch = () => { throw new Error('Tests must never use the network'); };
});
test.after(() => {
  console.info = originalInfo;
  globalThis.fetch = originalFetch;
});

function environment(extra = {}) {
  return {
    PUBLIC_ORIGIN: PUBLIC, BACKEND_ORIGIN: BACKEND, OWNER_EMAIL: OWNER,
    ASSET_MANIFEST: JSON.stringify({
      'index.html': digest(HTML), 'assets/viewer-a1.js': digest(JS),
      'assets/viewer-a1.css': digest(CSS), 'assets/fileHash.worker-a1.js': digest(JS),
    }), ...extra,
  };
}

function context(email = OWNER) {
  return { access: { getIdentity: async () => ({ email }) } };
}

function request(path = '/', init = {}) {
  return new Request(`${PUBLIC}${path}`, init);
}

function apiRequest(path = '/session/ticket?permission=view', init = {}) {
  return request(path, { ...init, headers: { 'cf-access-jwt-assertion': ASSERTION, ...init.headers } });
}

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}

async function call(input = request(), { env = environment(), ctx = context(), fetchImpl = async () => new Response(HTML), now } = {}) {
  return gatewayFetch(input, env, ctx, { fetchImpl, ...(now ? { now } : {}) });
}

async function code(response) {
  return (await response.json()).code;
}

test('native Access identity is required before any backend request', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(HTML); };
  for (const ctx of [undefined, {}, { access: {} }, { access: { getIdentity: async () => null } }, context('other@example.invalid')]) {
    const response = await gatewayFetch(request('/', { headers: { 'cf-access-authenticated-user-email': OWNER, 'x-auth-email': OWNER } }), environment(), ctx, { fetchImpl });
    assert.equal(response.status, 403);
  }
  assert.equal(calls, 0);
});

test('only the trusted identity supplies the owner and identity errors fail closed', async () => {
  assert.equal((await call(request(), { ctx: context(` ${OWNER.toUpperCase()} `) })).status, 200);
  const denied = await call(request(), { ctx: { access: { getIdentity: async () => { throw new Error('private identity detail'); } } } });
  assert.equal(denied.status, 403);
  assert.equal(await code(denied), 'ACCESS_DENIED');
});

test('exact origins, immutable Pages snapshots and reviewed manifests are required', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(HTML); };
  for (const extra of [
    { PUBLIC_ORIGIN: `${PUBLIC}/` }, { PUBLIC_ORIGIN: 'http://remote.example.invalid' },
    { PUBLIC_ORIGIN: 'https://*.example.invalid' }, { PUBLIC_ORIGIN: 'https://user:pass@remote.example.invalid' },
    { BACKEND_ORIGIN: 'https://viewer-snapshot.pages.dev' }, { BACKEND_ORIGIN: `${BACKEND}/` },
    { BACKEND_ORIGIN: 'https://main.viewer-snapshot.pages.dev' }, { BACKEND_ORIGIN: 'https://1a2b3c4d.viewer-snapshot.pages.dev.evil.invalid' },
    { PARENT_ORIGIN: '*' }, { PARENT_ORIGIN: `${PARENT}/path` }, { OWNER_EMAIL: '' },
    { ASSET_MANIFEST: '[]' }, { ASSET_MANIFEST: '{}' },
    { ASSET_MANIFEST: JSON.stringify({ 'index.html': 'not-a-sha256' }) },
    { ASSET_MANIFEST: JSON.stringify({ 'index.html': digest(HTML), '../escape.js': digest(JS) }) },
  ]) {
    const response = await call(request(), { env: environment(extra), fetchImpl });
    assert.equal(response.status, 503, JSON.stringify(extra));
    assert.equal(await code(response), 'GATEWAY_NOT_CONFIGURED');
  }
  assert.equal(calls, 0);
});

test('header assertion wins and arbitrary headers never reach the fixed backend', async () => {
  let seen;
  const response = await call(apiRequest('/session/ticket?permission=control&sessionId=session_1', { headers: {
    cookie: `CF_Authorization=${COOKIE_ASSERTION}; other=private-cookie`, authorization: 'Bearer private-auth',
    'cf-access-client-id': 'private-id', 'cf-access-client-secret': 'private-secret',
    'x-forwarded-host': 'other.example.invalid', 'x-kbh-request-id': 'untrusted-id', 'x-mirror-resume-ticket': 'resume-proof',
  } }), { fetchImpl: async (url, init) => { seen = { url, init }; return json({ ticket: 'issued-ticket' }); } });
  assert.equal(response.status, 200);
  assert.equal(seen.url, `${BACKEND}/session/ticket?permission=control&sessionId=session_1`);
  assert.equal(seen.init.redirect, 'manual');
  assert.equal(seen.init.method, 'GET');
  assert.deepEqual(Object.fromEntries(new Headers(seen.init.headers)), {
    'cf-access-jwt-assertion': ASSERTION, 'x-mirror-resume-ticket': 'resume-proof',
  });
  assert.ok(seen.init.signal instanceof AbortSignal);
});

test('only the signed Access cookie is extracted after native owner verification', async () => {
  let seen;
  const response = await call(request('/session/ticket?permission=view', { headers: { cookie: `unrelated=do-not-forward; CF_Authorization=${COOKIE_ASSERTION}` } }), {
    fetchImpl: async (_url, init) => { seen = new Headers(init.headers); return json({ ticket: 'issued-ticket' }); },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(Object.fromEntries(seen), { 'cf-access-jwt-assertion': COOKIE_ASSERTION });
  let fetched = false;
  assert.equal((await call(request('/session/ticket?permission=view', { headers: { cookie: `CF_Authorization=${COOKIE_ASSERTION}`, 'cf-access-authenticated-user-email': OWNER } }), {
    ctx: context('other@example.invalid'), fetchImpl: async () => { fetched = true; return json({}); },
  })).status, 403);
  assert.equal(fetched, false);
});

test('invalid or duplicate assertions cannot fall back to cookies', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return json({}); };
  for (const assertion of ['', 'not-a-jwt', 'a.b.c, d.e.f', 'a b.c.d', 'a'.repeat(16385)]) {
    const response = await call(request('/session/ticket?permission=view', { headers: {
      'cf-access-jwt-assertion': assertion, cookie: `CF_Authorization=${COOKIE_ASSERTION}`,
    } }), { fetchImpl });
    assert.equal(response.status, 401);
    assert.equal(await code(response), 'ACCESS_ASSERTION_INVALID');
  }
  for (const cookie of [`CF_Authorization=${ASSERTION}; CF_Authorization=${COOKIE_ASSERTION}`, 'CF_Authorization=unsigned', `CF_Authorization=${'a'.repeat(16385)}`]) {
    assert.equal((await call(request('/session/ticket?permission=view', { headers: { cookie } }), { fetchImpl })).status, 401);
  }
  assert.equal(calls, 0);
});

test('APIs need assertions but assets and health need the native owner only', async () => {
  assert.equal((await call(request())).status, 200);
  const response = await call(request('/session/ticket?permission=view'));
  assert.equal(response.status, 401);
  assert.equal(await code(response), 'ACCESS_ASSERTION_MISSING');
  assert.deepEqual(await (await call(request('/_health'))).json(), { service: 'KBH Remote', transport: 'cloud' });
  assert.equal((await call(request('/_health'), { ctx: context('other@example.invalid') })).status, 403);
  let headers;
  assert.equal((await call(request('/', { headers: { cookie: `CF_Authorization=${COOKIE_ASSERTION}; unrelated=private` } }), {
    fetchImpl: async (_url, init) => { headers = new Headers(init.headers); return new Response(HTML); },
  })).status, 200);
  assert.deepEqual(Object.fromEntries(headers), { 'cf-access-jwt-assertion': COOKIE_ASSERTION });
});

test('assets verify reviewed bytes and choose MIME without trusting upstream headers', async () => {
  for (const [path, body, type] of [
    ['/', HTML, 'text/html; charset=utf-8'], ['/index.html', HTML, 'text/html; charset=utf-8'],
    ['/assets/viewer-a1.js', JS, 'text/javascript; charset=utf-8'], ['/assets/viewer-a1.css', CSS, 'text/css; charset=utf-8'],
    ['/assets/fileHash.worker-a1.js', JS, 'text/javascript; charset=utf-8'],
  ]) {
    const response = await call(request(path), { env: environment({ PARENT_ORIGIN: PARENT }), fetchImpl: async (url, init) => {
      assert.equal(url, `${BACKEND}${path === '/' || path === '/index.html' ? '/' : path}`);
      assert.equal(init.method, 'GET');
      return new Response(body, { headers: {
        'content-type': 'application/octet-stream', 'content-encoding': 'gzip', 'content-length': '1',
        'set-cookie': 'upstream=private', 'access-control-allow-origin': '*', 'x-frame-options': 'DENY',
        connection: 'keep-alive', 'keep-alive': 'timeout=99', 'transfer-encoding': 'chunked', 'x-private-header': 'private',
        'content-security-policy': "script-src 'unsafe-eval'",
      } });
    } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
    assert.equal(response.headers.get('content-type'), type);
    for (const name of ['content-encoding', 'content-length', 'set-cookie', 'access-control-allow-origin', 'x-frame-options', 'connection', 'keep-alive', 'transfer-encoding', 'x-private-header']) assert.equal(response.headers.has(name), false, name);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('content-security-policy'), `frame-ancestors 'self' ${PARENT}`);
  }
  const mismatch = await call(request(), { fetchImpl: async () => new Response('tampered asset') });
  assert.equal(mismatch.status, 503);
  assert.equal(await code(mismatch), 'ASSET_INTEGRITY_FAILED');
});

test('Pages canonical index path is fetched directly without following redirects', async () => {
  for (const path of ['/', '/index.html']) {
    const response = await call(request(path), { fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'manual');
      return url === `${BACKEND}/index.html`
        ? new Response(null, { status: 308, headers: { location: '/' } })
        : url === `${BACKEND}/` ? new Response(HTML) : new Response('not found', { status: 404 });
    } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), HTML);
  }
});

test('HEAD verifies the whole asset but returns no body', async () => {
  let method;
  const response = await call(request('/assets/viewer-a1.js', { method: 'HEAD' }), { fetchImpl: async (_url, init) => { method = init.method; return new Response(JS); } });
  assert.equal(method, 'GET');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
});

test('only reviewed paths and exact query-free asset or health requests can fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(HTML); };
  for (const [path, status] of [['/unknown', 404], ['/ws', 404], ['/assets/unknown.js', 404], ['/service-worker.js', 404], ['/assets/viewer-a1.js?x=1', 400], ['/?', 400], ['/index.html?', 400], ['/_health?', 400]]) {
    assert.equal((await call(request(path), { fetchImpl })).status, status, path);
  }
  assert.equal(calls, 0);
});

test('untrusted hosts and raw traversal cannot become arbitrary proxy destinations', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(HTML); };
  for (const url of [
    'https://other.example.invalid/', 'http://remote.example.invalid/', `${PUBLIC}//other.example.invalid/index.html`,
    `${PUBLIC}/assets/../index.html`, `${PUBLIC}/./index.html`, `${PUBLIC}/assets/%2e%2e/index.html`,
    `${PUBLIC}/assets%2fviewer-a1.js`, `${PUBLIC}/assets%5cviewer-a1.js`, `${PUBLIC}/assets\\viewer-a1.js`,
    `${PUBLIC}/index.html#fragment`, `${PUBLIC}/%252findex.html`, `${PUBLIC}/https://other.example.invalid/`,
  ]) {
    // Preserve the raw target that WHATWG Request would otherwise normalize.
    const response = await call({ url, method: 'GET', headers: new Headers(), signal: new AbortController().signal, body: null }, { fetchImpl });
    const expected = url === `${PUBLIC}/https://other.example.invalid/` ? 404 : url.startsWith(`${PUBLIC}/`) ? 400 : 403;
    assert.equal(response.status, expected, url);
  }
  assert.equal(calls, 0);
});

test('upgrades and service-worker registrations never fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(JS); };
  for (const headers of [{ upgrade: 'websocket' }, { connection: 'Upgrade' }, { 'sec-websocket-key': 'key' }, { 'service-worker': 'script' }, { 'sec-fetch-dest': 'serviceworker' }]) {
    assert.equal((await call(request('/assets/viewer-a1.js', { headers }), { fetchImpl })).status, 400);
  }
  assert.equal(calls, 0);
});

test('ticket query keys, cardinality and legacy identifiers are validated before fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return json({}); };
  for (const path of [
    '/session/ticket', '/session/ticket?permission=admin', '/session/ticket?permission=',
    '/session/ticket?permission=view&permission=control', '/session/ticket?permission=view&url=https://other.example.invalid',
    '/session/ticket?permission=view&sessionId=a&sessionId=b', '/session/ticket?permission=view&sessionId=',
    '/session/ticket?permission=view&sessionId=../escape', `/session/ticket?permission=view&sessionId=${'a'.repeat(129)}`,
    '/session/ticket?permission=view&sessionId=%C3%A9', '/uac/view-lease?x=1',
  ]) assert.equal((await call(apiRequest(path), { fetchImpl })).status, 400, path);
  assert.equal((await call(apiRequest('/session/ticket?permission=view', { method: 'POST' }), { fetchImpl })).status, 405);
  assert.equal(calls, 0);
});

test('resume proof is a bounded graphic ASCII header and never becomes query data', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return json({}); };
  for (const proof of ['', 'a b', 'a,b', 'a'.repeat(4097), 'é']) {
    assert.equal((await call(apiRequest('/session/ticket?permission=view', { headers: { 'x-mirror-resume-ticket': proof } }), { fetchImpl })).status, 400);
  }
  assert.equal((await call(apiRequest('/session/ticket?permission=view&resumeTicket=proof'), { fetchImpl })).status, 400);
  assert.equal(calls, 0);
  const valid = 'a'.repeat(4096);
  assert.equal((await call(apiRequest('/session/ticket?permission=view', { headers: { 'x-mirror-resume-ticket': valid } }), { fetchImpl: async (url, init) => {
    assert.equal(url, `${BACKEND}/session/ticket?permission=view`);
    assert.equal(new Headers(init.headers).get('x-mirror-resume-ticket'), valid);
    return json({});
  } })).status, 200);
});

test('UAC requires the exact public Origin before rewriting only the backend Origin', async () => {
  let seen;
  const body = JSON.stringify({ sessionId: 'session_1', nonce: 'nonce-fixture' });
  const response = await call(apiRequest('/uac/view-lease', { method: 'POST', headers: {
    origin: PUBLIC, 'content-type': 'application/json; charset=utf-8', cookie: 'other=private',
    authorization: 'private', 'x-mirror-resume-ticket': 'not-forwarded',
  }, body }), { fetchImpl: async (url, init) => { seen = { url, init }; return json({ lease: 'issued-lease', expiresAt: 12345 }); } });
  assert.equal(response.status, 200);
  assert.equal(seen.url, `${BACKEND}/uac/view-lease`);
  assert.equal(seen.init.method, 'POST');
  assert.deepEqual(Object.fromEntries(new Headers(seen.init.headers)), {
    'cf-access-jwt-assertion': ASSERTION, 'content-type': 'application/json', origin: BACKEND,
  });
  assert.equal(new TextDecoder().decode(seen.init.body), body);
  let fetched = false;
  for (const origin of [undefined, 'null', 'https://other.example.invalid', `${PUBLIC}/`, BACKEND]) {
    const headers = { 'content-type': 'application/json', ...(origin === undefined ? {} : { origin }) };
    assert.equal((await call(apiRequest('/uac/view-lease', { method: 'POST', headers, body: '{}' }), { fetchImpl: async () => { fetched = true; return json({}); } })).status, 403);
  }
  assert.equal(fetched, false);
});

test('ticket Origin is optional but any supplied Origin must be exact', async () => {
  assert.equal((await call(apiRequest(), { fetchImpl: async () => json({}) })).status, 200);
  assert.equal((await call(apiRequest(undefined, { headers: { origin: PUBLIC } }), { fetchImpl: async () => json({}) })).status, 200);
  assert.equal((await call(apiRequest(undefined, { headers: { origin: `${PUBLIC}/` } }), { fetchImpl: async () => json({}) })).status, 403);
});

test('UAC accepts only bounded JSON objects', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return json({}); };
  const headers = { origin: PUBLIC, 'content-type': 'application/json' };
  for (const body of ['{bad', '[]', 'null', '"string"', '']) {
    assert.equal((await call(apiRequest('/uac/view-lease', { method: 'POST', headers, body }), { fetchImpl })).status, 400);
  }
  assert.equal((await call(apiRequest('/uac/view-lease', { method: 'POST', headers, body: ' '.repeat(4097) }), { fetchImpl })).status, 413);
  assert.equal((await call(apiRequest('/uac/view-lease', { method: 'POST', headers: { origin: PUBLIC, 'content-type': 'text/plain' }, body: '{}' }), { fetchImpl })).status, 415);
  assert.equal(calls, 0);
});

test('declared request size, streaming size and URL bounds are enforced', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return json({}); };
  assert.equal((await call(apiRequest('/uac/view-lease', { method: 'POST', headers: {
    origin: PUBLIC, 'content-type': 'application/json', 'content-length': '4097',
  }, body: '{}' }), { fetchImpl })).status, 413);
  assert.equal((await call(apiRequest(undefined, { headers: { 'content-length': '1' } }), { fetchImpl })).status, 400);
  assert.equal((await call(request(`/?${'a'.repeat(8192)}`), { fetchImpl })).status, 414);
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(4097)); },
    cancel() { cancelled = true; },
  });
  assert.equal((await call(apiRequest('/uac/view-lease', { method: 'POST', headers: { origin: PUBLIC, 'content-type': 'application/json' }, body, duplex: 'half' }), { fetchImpl })).status, 413);
  assert.equal(cancelled, true);
  assert.equal(calls, 0);
});

test('malformed request length is a bad request rather than a size-limit failure', async () => {
  const response = await call(apiRequest('/uac/view-lease', { method: 'POST', headers: {
    origin: PUBLIC, 'content-type': 'application/json', 'content-length': 'invalid',
  }, body: '{}' }));
  assert.equal(response.status, 400);
  assert.equal(await code(response), 'REQUEST_INVALID');
});

test('even an empty fragment cannot add unvalidated target syntax', async () => {
  let calls = 0;
  const response = await call(apiRequest('/session/ticket?permission=view#'), { fetchImpl: async () => { calls++; return json({}); } });
  assert.equal(response.status, 400);
  assert.equal(calls, 0);
});

test('static and API response byte limits cancel oversized streams', async () => {
  for (const [input, size] of [[request(), 2 * 1024 * 1024 + 1], [apiRequest(), 16 * 1024 + 1]]) {
    let cancelled = false;
    const response = await call(input, { fetchImpl: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(size)); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'application/json' } }) });
    assert.equal(response.status, 503);
    assert.equal(await code(response), 'BACKEND_RESPONSE_TOO_LARGE');
    assert.equal(cancelled, true);
  }
});

test('API success preserves the existing ticket and signaling protocol', async () => {
  const payload = {
    ticket: 'ticket-fixture', sessionId: 'session_1', permission: 'control', deviceId: 'device-fixture',
    signalingUrl: 'wss://signaling.example.invalid/ws?existing=unchanged',
    turn: { urls: ['turns:turn.example.invalid:5349'], username: 'temporary-fixture', credential: 'temporary-fixture' },
  };
  const response = await call(apiRequest('/session/ticket?permission=control'), { fetchImpl: async () => json(payload, 200, { 'set-cookie': 'private', 'x-private-header': 'private' }) });
  assert.deepEqual(await response.json(), payload);
  assert.equal(response.headers.has('set-cookie'), false);
  assert.equal(response.headers.has('x-private-header'), false);
});

test('real JSON denials preserve status and only allowlisted codes', async () => {
  for (const [status, upstreamCode, expectedCode] of [
    [401, 'ACCESS_ASSERTION_MISSING', 'ACCESS_ASSERTION_MISSING'], [403, 'ACCESS_DENIED', 'ACCESS_DENIED'],
    [403, 'private-diagnostic', 'ACCESS_DENIED'], [409, 'RESUME_PROOF_REQUIRED', 'RESUME_PROOF_REQUIRED'],
    [403, 'RESUME_PROOF_INVALID', 'RESUME_PROOF_INVALID'], [400, 'INVALID_UAC_VIEW_REQUEST', 'INVALID_UAC_VIEW_REQUEST'],
  ]) {
    const response = await call(apiRequest(), { fetchImpl: async () => json({ code: upstreamCode, reason: 'private upstream detail', error: 'private body', ticket: 'private ticket' }, status) });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { code: expectedCode });
  }
});

test('network, redirects, invalid JSON and generic 5xx are availability failures', async () => {
  for (const fetchImpl of [
    async () => { throw new Error('private network details'); },
    async () => new Response('private redirect', { status: 302, headers: { location: 'https://login.example.invalid/private' } }),
    async () => new Response('private HTML 502', { status: 502 }),
    async () => json({ code: 'ACCESS_DENIED', reason: 'private details' }, 502),
    async () => new Response('{bad', { headers: { 'content-type': 'application/json' } }),
    async () => json([]), async () => json(null), async () => new Response('{}', { headers: { 'content-type': 'text/plain' } }),
    async () => new Response('<html>Access login</html>', { status: 403 }),
  ]) {
    const response = await call(apiRequest(), { fetchImpl });
    assert.equal(response.status, 503);
    assert.equal(response.headers.has('location'), false);
    assert.ok(['BACKEND_UNAVAILABLE', 'BACKEND_REDIRECT', 'BACKEND_RESPONSE_INVALID'].includes(await code(response)));
  }
  for (const [status, upstreamCode] of [[501, 'PRODUCTION_AUTH_NOT_CONFIGURED'], [500, 'TICKET_ISSUER_ERROR'], [503, 'UAC_VIEW_NOT_CONFIGURED'], [500, 'UAC_VIEW_ISSUER_ERROR'], [503, 'ACCESS_VERIFIER_UNAVAILABLE']]) {
    const response = await call(apiRequest(), { fetchImpl: async () => json({ code: upstreamCode, error: 'private' }, status) });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: upstreamCode });
  }
});

test('redirect bodies are cancelled and redirects are never followed', async () => {
  let calls = 0;
  let cancelled = false;
  const response = await call(apiRequest(), { fetchImpl: async (_url, init) => {
    calls++;
    assert.equal(init.redirect, 'manual');
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 307, headers: { location: '/session/ticket' } });
  } });
  assert.equal(response.status, 503);
  assert.equal(calls, 1);
  assert.equal(cancelled, true);
});

test('total deadline includes native identity and prevents a later fetch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const pending = call(request(), { ctx: { access: { getIdentity: () => new Promise(() => {}) } }, fetchImpl: async () => { calls++; return new Response(HTML); } });
  t.mock.timers.tick(10000);
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(await code(response), 'GATEWAY_TIMEOUT');
  assert.equal(calls, 0);
});

test('stalled fetch is aborted at the total deadline without retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let signal;
  const pending = call(apiRequest(), { fetchImpl: async (_url, init) => { calls++; signal = init.signal; return new Promise(() => {}); } });
  for (let i = 0; i < 20 && !signal; i++) await Promise.resolve();
  assert.ok(signal);
  t.mock.timers.tick(10000);
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(await code(response), 'GATEWAY_TIMEOUT');
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
});

test('response reading shares the total deadline and cancels a stalled reader', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reading = false;
  let cancelled = false;
  let signal;
  const pending = call(apiRequest(), { fetchImpl: async (_url, init) => {
    signal = init.signal;
    return new Response(new ReadableStream({
      pull() { reading = true; return new Promise(() => {}); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'application/json' } });
  } });
  for (let i = 0; i < 30 && !reading; i++) await Promise.resolve();
  assert.equal(reading, true);
  t.mock.timers.tick(10000);
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(await code(response), 'GATEWAY_TIMEOUT');
  assert.equal(signal.aborted, true);
  assert.equal(cancelled, true);
});

test('client abort cancels work and discards late backend bodies', async () => {
  const controller = new AbortController();
  let resolveFetch;
  let signal;
  const pending = call(apiRequest(undefined, { signal: controller.signal }), { fetchImpl: async (_url, init) => {
    signal = init.signal;
    return new Promise(resolve => { resolveFetch = resolve; });
  } });
  for (let i = 0; i < 20 && !signal; i++) await Promise.resolve();
  controller.abort();
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(await code(response), 'REQUEST_ABORTED');
  assert.equal(signal.aborted, true);
  let cancelled = false;
  resolveFetch(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  for (let i = 0; i < 10 && !cancelled; i++) await Promise.resolve();
  assert.equal(cancelled, true);
});

test('injected time accounts for identity and fetch against one deadline', async () => {
  let time = 100;
  let calls = 0;
  const response = await call(apiRequest(), {
    now: () => time,
    ctx: { access: { getIdentity: async () => { time += 6000; return { email: OWNER }; } } },
    fetchImpl: async () => { calls++; time += 4000; return json({ ticket: 'private' }); },
  });
  assert.equal(response.status, 503);
  assert.equal(await code(response), 'GATEWAY_TIMEOUT');
  assert.equal(calls, 1);
});

test('server UUID correlation and logs contain only safe bounded fields', async () => {
  const before = logRecords.length;
  const response = await call(apiRequest('/session/ticket?permission=view&sessionId=private_session', { headers: {
    'x-kbh-request-id': 'untrusted-correlation', 'x-mirror-resume-ticket': 'private-proof',
    cookie: 'other=private-cookie', authorization: 'private-authorization',
  } }), { fetchImpl: async () => json({ code: 'ACCESS_DENIED', ticket: 'private-ticket', reason: 'private-upstream-message' }, 502) });
  const id = response.headers.get('x-kbh-request-id');
  assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const record = JSON.parse(logRecords.at(-1));
  assert.deepEqual(Object.keys(record).sort(), ['code', 'correlation', 'durationMs', 'route', 'status']);
  assert.equal(record.correlation, id);
  assert.equal(record.route, 'ticket');
  assert.equal(record.status, 503);
  assert.ok(Number.isFinite(record.durationMs));
  const logs = logRecords.slice(before).join('\n');
  for (const secret of [PUBLIC, BACKEND, OWNER, ASSERTION, 'private_session', 'private-proof', 'private-cookie', 'private-authorization', 'private-ticket', 'private-upstream-message', 'untrusted-correlation']) assert.equal(logs.includes(secret), false, secret);
});

test('default Cloudflare entry point uses the same native owner gate', async () => {
  const response = await gateway.fetch(request('/_health'), environment(), context());
  assert.deepEqual(await response.json(), { service: 'KBH Remote', transport: 'cloud' });
});
