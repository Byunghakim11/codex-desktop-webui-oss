// Candidate fixed-destination transport. Deployment must retain the existing
// Access application, audience, policy, and backend ticket/UAC signing secrets.
// No home HTTP tunnel, signaling proxy, or service credentials are used here.
const DEADLINE_MS = 10000;
const STATIC_LIMIT = 2 * 1024 * 1024;
const API_LIMIT = 16 * 1024;
const REQUEST_LIMIT = 4096;
const ASSERTION_LIMIT = 16 * 1024;
const ASSET_NAME = /^assets\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:js|css)$/;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const AVAILABILITY_CODES = new Set([
  'PRODUCTION_AUTH_NOT_CONFIGURED', 'TICKET_ISSUER_ERROR', 'ACCESS_VERIFIER_UNAVAILABLE',
  'UAC_VIEW_NOT_CONFIGURED', 'UAC_VIEW_ISSUER_ERROR',
]);
const DENIAL_CODES = new Set([
  'ACCESS_ASSERTION_MISSING', 'ACCESS_DENIED', 'RESUME_PROOF_INVALID', 'RESUME_PROOF_REQUIRED',
  'INVALID_UAC_VIEW_REQUEST',
]);

class GatewayFailure extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code) {
  throw new GatewayFailure(status, code);
}

function exactHttpsOrigin(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(url.hostname);
  } catch { return false; }
}

function configuration(env) {
  try {
    if (!exactHttpsOrigin(env?.PUBLIC_ORIGIN) ||
        typeof env.BACKEND_ORIGIN !== 'string' || !/^https:\/\/[a-f0-9]{8}\.[a-z0-9-]+\.pages\.dev$/.test(env.BACKEND_ORIGIN) ||
        !exactHttpsOrigin(env.BACKEND_ORIGIN) ||
        (env.PARENT_ORIGIN !== undefined && !exactHttpsOrigin(env.PARENT_ORIGIN)) ||
        typeof env.OWNER_EMAIL !== 'string' || env.OWNER_EMAIL.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.OWNER_EMAIL)) {
      fail(503, 'GATEWAY_NOT_CONFIGURED');
    }
    const raw = env.ASSET_MANIFEST;
    if (typeof raw === 'string' && raw.length > API_LIMIT) fail(503, 'GATEWAY_NOT_CONFIGURED');
    const manifest = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(manifest))) fail(503, 'GATEWAY_NOT_CONFIGURED');
    const entries = Object.entries(manifest);
    if (!entries.length || entries.length > 32 || !Object.hasOwn(manifest, 'index.html')) fail(503, 'GATEWAY_NOT_CONFIGURED');
    const assets = new Map();
    for (const [name, hash] of entries) {
      if ((name !== 'index.html' && !ASSET_NAME.test(name)) || name.length > 256 ||
          typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) fail(503, 'GATEWAY_NOT_CONFIGURED');
      assets.set(`/${name}`, hash.toLowerCase());
    }
    return {
      publicOrigin: env.PUBLIC_ORIGIN, backendOrigin: env.BACKEND_ORIGIN,
      owner: env.OWNER_EMAIL.toLowerCase(), parentOrigin: env.PARENT_ORIGIN, assets,
    };
  } catch { fail(503, 'GATEWAY_NOT_CONFIGURED'); }
}

function cancelBody(source) {
  try { Promise.resolve(source?.body?.cancel()).catch(() => {}); } catch { /* Cancellation is best effort. */ }
}

// One budget covers native identity, request body, network, response body, and
// hashing. A fetch implementation that ignores abort cannot cause a late serve.
function deadline(now, clientSignal) {
  const started = now();
  const controller = new AbortController();
  let abortCode = 'REQUEST_ABORTED';
  const abort = code => {
    if (!controller.signal.aborted) {
      abortCode = code;
      controller.abort();
    }
  };
  const onClientAbort = () => abort('REQUEST_ABORTED');
  if (clientSignal?.aborted) onClientAbort();
  else clientSignal?.addEventListener('abort', onClientAbort, { once: true });
  const timer = setTimeout(() => abort('GATEWAY_TIMEOUT'), DEADLINE_MS);
  const check = () => {
    if (now() - started >= DEADLINE_MS) abort('GATEWAY_TIMEOUT');
    if (controller.signal.aborted) fail(503, abortCode);
  };
  return {
    signal: controller.signal,
    check,
    elapsed: () => Math.max(0, Math.round(now() - started)),
    run(work) {
      check();
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new GatewayFailure(503, abortCode));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve().then(() => { check(); return work(); }).then(value => {
          controller.signal.removeEventListener('abort', onAbort);
          try { check(); resolve(value); } catch (error) { reject(error); }
        }, error => {
          controller.signal.removeEventListener('abort', onAbort);
          reject(error);
        });
      });
    },
    dispose() {
      clearTimeout(timer);
      clientSignal?.removeEventListener('abort', onClientAbort);
      controller.abort();
    },
  };
}

async function boundedBytes(source, limit, budget, status, limitCode, invalidCode) {
  const declared = source.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    cancelBody(source);
    fail(status, /^\d+$/.test(declared) ? limitCode : invalidCode);
  }
  if (!source.body) return new Uint8Array();
  const reader = source.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await budget.run(() => reader.read());
      if (done) break;
      if (!(value instanceof Uint8Array)) fail(status, invalidCode);
      size += value.byteLength;
      if (size > limit) fail(status, limitCode);
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch (error) {
    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* Do not wait on a stalled source. */ }
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* A cancelled pending read can retain its lock briefly. */ }
  }
}

function target(request, config) {
  const raw = request.url;
  if (typeof raw !== 'string') fail(400, 'REQUEST_INVALID');
  if (raw.length > 8192) fail(414, 'URL_TOO_LONG');
  let url;
  try { url = new URL(raw); } catch { fail(400, 'REQUEST_INVALID'); }
  if (url.origin !== config.publicOrigin || url.username || url.password) fail(403, 'ROUTE_DENIED');
  if (!raw.startsWith(`${config.publicOrigin}/`)) fail(400, 'REQUEST_INVALID');
  const rawTarget = raw.slice(config.publicOrigin.length);
  const pathname = rawTarget.split('?')[0];
  if (rawTarget.includes('#') || /[%\\#\x00-\x20\x7f]/.test(pathname) || pathname.startsWith('//') ||
      pathname.split('/').some(part => part === '.' || part === '..') || pathname !== url.pathname ||
      /[\x00-\x20\x7f]/.test(rawTarget)) fail(400, 'REQUEST_INVALID');
  return { url, pathname, hasQuery: rawTarget.includes('?') };
}

function assertion(headers) {
  let value = null;
  if (headers.has('cf-access-jwt-assertion')) value = headers.get('cf-access-jwt-assertion');
  else {
    const cookie = headers.get('cookie');
    if (cookie !== null) {
      if (cookie.length > ASSERTION_LIMIT) fail(401, 'ACCESS_ASSERTION_INVALID');
      for (const item of cookie.split(';')) {
        const separator = item.indexOf('=');
        if (separator < 0 || item.slice(0, separator).trim() !== 'CF_Authorization') continue;
        if (value !== null) fail(401, 'ACCESS_ASSERTION_INVALID');
        value = item.slice(separator + 1).trim();
      }
    }
  }
  // Shape validation does not authenticate the JWT. The existing Pages issuer
  // verifies its signature, original audience, expiry, and permitted owner.
  if (value !== null && (value.length > ASSERTION_LIMIT || !JWT.test(value))) fail(401, 'ACCESS_ASSERTION_INVALID');
  return value;
}

function ticketQuery(url) {
  for (const key of url.searchParams.keys()) {
    if (!['permission', 'sessionId'].includes(key) || url.searchParams.getAll(key).length !== 1) fail(400, 'REQUEST_INVALID');
  }
  const permission = url.searchParams.get('permission');
  const sessionId = url.searchParams.get('sessionId');
  if (!['view', 'control'].includes(permission) || (sessionId !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId))) fail(400, 'REQUEST_INVALID');
  const query = new URLSearchParams({ permission });
  if (sessionId !== null) query.set('sessionId', sessionId);
  return `?${query}`;
}

function jsonObject(bytes, status, invalidCode) {
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* Return only a stable typed error, never parser or upstream detail. */ }
  fail(status, invalidCode);
}

function noRequestBody(request) {
  const declared = request.headers.get('content-length');
  if (request.body || request.headers.has('transfer-encoding') ||
      (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== 0))) fail(400, 'REQUEST_INVALID');
}

export async function gatewayFetch(request, env, ctx, { fetchImpl = fetch, now = Date.now } = {}) {
  const correlation = crypto.randomUUID();
  const budget = deadline(now, request.signal);
  let config;
  let upstream;
  let route = 'unknown';
  let resultStatus = 503;
  let resultCode = 'GATEWAY_UNAVAILABLE';
  const reply = (status, code, payload = { code }, type = 'application/json; charset=utf-8') => {
    if (status >= 200 && status < 300) budget.check();
    resultStatus = status;
    resultCode = code;
    const headers = new Headers({
      'content-type': type, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer', 'x-kbh-request-id': correlation,
      // The legacy viewer has no script policy. This changes framing only.
      'content-security-policy': `frame-ancestors 'self'${config?.parentOrigin ? ` ${config.parentOrigin}` : ''}`,
    });
    return new Response(request.method === 'HEAD' ? null : (payload instanceof Uint8Array ? payload : JSON.stringify(payload)), { status, headers });
  };
  try {
    config = configuration(env);
    const incoming = target(request, config);
    const headers = request.headers;
    if (headers.has('upgrade') || /(?:^|,)\s*upgrade\s*(?:,|$)/i.test(headers.get('connection') || '') ||
        ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'service-worker'].some(name => headers.has(name)) ||
        headers.get('sec-fetch-dest')?.toLowerCase() === 'serviceworker') fail(400, 'REQUEST_INVALID');
    const pathname = incoming.pathname;
    const assetPath = pathname === '/' ? '/index.html' : pathname;
    route = pathname === '/session/ticket' ? 'ticket' : pathname === '/uac/view-lease' ? 'uac_lease' :
      pathname === '/_health' ? 'health' : config.assets.has(assetPath) ? 'asset' : 'unknown';
    if (route === 'unknown') fail(404, 'ROUTE_NOT_FOUND');
    if (!ctx?.access || typeof ctx.access.getIdentity !== 'function') fail(403, 'ACCESS_REQUIRED');
    let identity;
    try { identity = await budget.run(() => ctx.access.getIdentity()); }
    catch (error) {
      if (error instanceof GatewayFailure) throw error;
      fail(403, 'ACCESS_DENIED');
    }
    if (typeof identity?.email !== 'string' || identity.email.trim().toLowerCase() !== config.owner) fail(403, 'ACCESS_DENIED');
    const signedAssertion = assertion(headers);
    let query = '';
    let body;
    const forwarded = new Headers();
    if (signedAssertion !== null) forwarded.set('cf-access-jwt-assertion', signedAssertion);
    if (route === 'ticket' || route === 'uac_lease') {
      query = route === 'ticket' ? ticketQuery(incoming.url) : '';
      if (route === 'uac_lease' && incoming.hasQuery) fail(400, 'REQUEST_INVALID');
      if (request.method !== (route === 'ticket' ? 'GET' : 'POST')) fail(405, 'METHOD_NOT_ALLOWED');
      if ((route === 'uac_lease' || headers.has('origin')) && headers.get('origin') !== config.publicOrigin) fail(403, 'ORIGIN_DENIED');
      if (signedAssertion === null) fail(401, 'ACCESS_ASSERTION_MISSING');
      if (route === 'ticket') {
        noRequestBody(request);
        const resume = headers.get('x-mirror-resume-ticket');
        if (resume !== null) {
          if (!resume.length || resume.length > REQUEST_LIMIT || /[^\x21-\x7e]/.test(resume) || resume.includes(',')) fail(400, 'REQUEST_INVALID');
          forwarded.set('x-mirror-resume-ticket', resume);
        }
      } else {
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type') || '') || headers.has('content-encoding')) fail(415, 'UNSUPPORTED_MEDIA_TYPE');
        if (headers.has('content-length') && !/^\d+$/.test(headers.get('content-length'))) fail(400, 'REQUEST_INVALID');
        body = await boundedBytes(request, REQUEST_LIMIT, budget, 413, 'REQUEST_TOO_LARGE', 'REQUEST_INVALID');
        jsonObject(body, 400, 'REQUEST_INVALID');
        forwarded.set('content-type', 'application/json');
        // Caller Origin was checked against PUBLIC_ORIGIN; the unchanged Pages
        // function then applies its original same-origin CSRF check.
        forwarded.set('origin', config.backendOrigin);
      }
    } else {
      if (incoming.hasQuery) fail(400, 'REQUEST_INVALID');
      if (request.method !== 'GET' && !(route === 'asset' && request.method === 'HEAD')) fail(405, 'METHOD_NOT_ALLOWED');
      noRequestBody(request);
      if (route === 'health') return reply(200, 'OK', { service: 'KBH Remote', transport: 'cloud' });
    }
    // Pages redirects /index.html to /. Use its canonical path directly while
    // keeping redirect following disabled and hashing the reviewed index bytes.
    const backendPath = route === 'asset' ? (assetPath === '/index.html' ? '/' : assetPath) : pathname;
    try {
      upstream = await budget.run(() => Promise.resolve(fetchImpl(`${config.backendOrigin}${backendPath}${query}`, {
        method: route === 'uac_lease' ? 'POST' : 'GET', headers: forwarded, ...(body ? { body } : {}),
        redirect: 'manual', signal: budget.signal,
      })).then(response => {
        // Retain the response even if the deadline wins between fulfillment and
        // the awaiting continuation, so its body is always cancelled on exit.
        upstream = response;
        if (budget.signal.aborted) { cancelBody(response); budget.check(); }
        return response;
      }));
    } catch (error) {
      if (error instanceof GatewayFailure) throw error;
      fail(503, 'BACKEND_UNAVAILABLE');
    }
    if (!(upstream instanceof Response)) fail(503, 'BACKEND_RESPONSE_INVALID');
    if (upstream.redirected || (upstream.status >= 300 && upstream.status < 400)) fail(503, 'BACKEND_REDIRECT');
    if (route === 'asset' && upstream.status !== 200) fail(503, 'BACKEND_UNAVAILABLE');
    const bytes = await boundedBytes(upstream, route === 'asset' ? STATIC_LIMIT : API_LIMIT, budget, 503, 'BACKEND_RESPONSE_TOO_LARGE', 'BACKEND_RESPONSE_INVALID');
    if (route === 'asset') {
      const hash = await budget.run(() => crypto.subtle.digest('SHA-256', bytes));
      const hex = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
      if (hex !== config.assets.get(assetPath)) fail(503, 'ASSET_INTEGRITY_FAILED');
      const type = assetPath.endsWith('.js') ? 'text/javascript; charset=utf-8' : assetPath.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8';
      return reply(200, 'OK', bytes, type);
    }
    if (!/^application\/json(?:\s*;|$)/i.test(upstream.headers.get('content-type') || '')) fail(503, 'BACKEND_RESPONSE_INVALID');
    const parsed = jsonObject(bytes, 503, 'BACKEND_RESPONSE_INVALID');
    if (upstream.ok) return reply(upstream.status, 'OK', parsed);
    if ([401, 403].includes(upstream.status)) return reply(upstream.status, DENIAL_CODES.has(parsed.code) ? parsed.code : 'ACCESS_DENIED');
    if (upstream.status >= 500) fail(503, AVAILABILITY_CODES.has(parsed.code) ? parsed.code : 'BACKEND_UNAVAILABLE');
    if ([400, 404, 409, 429].includes(upstream.status)) return reply(upstream.status, DENIAL_CODES.has(parsed.code) ? parsed.code : 'BACKEND_REJECTED');
    fail(503, 'BACKEND_UNAVAILABLE');
  } catch (error) {
    return error instanceof GatewayFailure ? reply(error.status, error.code) : reply(503, 'GATEWAY_UNAVAILABLE');
  } finally {
    cancelBody(upstream);
    cancelBody(request);
    budget.dispose();
    // Never log request targets, identity, headers, bodies, or upstream errors.
    try { console.info(JSON.stringify({ route, status: resultStatus, code: resultCode, durationMs: budget.elapsed(), correlation })); } catch { /* Observability cannot change the response. */ }
  }
}

export default { fetch(request, env, ctx) { return gatewayFetch(request, env, ctx); } };
