import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const PREFIX = '/_remote/';
const REQUEST_LIMIT = 4096;
const RESPONSE_LIMIT = 16 * 1024;
const DEADLINE_MS = 10_000;
const CONTEXT_LIFETIME_MS = 12 * 60 * 60 * 1000;
const CACHE_LIFETIME_MS = 30_000;
const REQUEST_ID = /^[A-Za-z0-9_-]{16,80}$/;
const SESSION_ID = /^session_[A-Za-z0-9_-]{8,120}$/;
const SECRET_HEADER = /^[A-Za-z0-9_-]{43}$/;
const SECURITY_HEADERS = {
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "frame-ancestors 'self'; base-uri 'self'; object-src 'none'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()',
  'referrer-policy': 'no-referrer',
};
const UPSTREAM_CODES = new Map([
  ['WEBUI_AUTH_NOT_CONFIGURED', 503], ['ACCESS_ASSERTION_MISSING', 403],
  ['ACCESS_DENIED', 403], ['ACCESS_VERIFIER_UNAVAILABLE', 503],
  ['RESUME_PROOF_INVALID', 403], ['RESUME_PROOF_REQUIRED', 403],
  ['TICKET_ISSUER_ERROR', 503], ['INVALID_SESSION_ID', 400],
  ['UAC_VIEW_NOT_CONFIGURED', 503], ['INVALID_UAC_VIEW_REQUEST', 400],
  ['UAC_VIEW_ISSUER_ERROR', 503],
]);

class RemoteError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code) { throw new RemoteError(status, code); }
function digest(value) { return createHash('sha256').update(value).digest(); }
function equalSecret(first, second) { return timingSafeEqual(digest(first), digest(second)); }
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function graphicAscii(value) { return typeof value === 'string' && /^[\x21-\x7e]+$/.test(value); }

function validateOrigin(value) {
  if (typeof value !== 'string') throw new TypeError('An exact HTTPS public origin is required.');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password || url.hostname.includes('*')) {
    throw new TypeError('An exact HTTPS public origin is required.');
  }
  return value;
}

function copyManifest(assets) {
  if (!(assets instanceof Map) || !assets.has('index.html')) throw new TypeError('A verified remote asset manifest is required.');
  const result = new Map();
  for (const [name, entry] of assets) {
    if (typeof name !== 'string' || !name || name.startsWith('/') || /[\\%?#\x00-\x20]/.test(name)
      || name.split('/').some((segment) => !segment || segment === '.' || segment === '..')
      || !(entry?.bytes instanceof Uint8Array) || typeof entry.type !== 'string' || /[\r\n]/.test(entry.type)) {
      throw new TypeError('The remote asset manifest contains an invalid entry.');
    }
    result.set(name, { bytes: Buffer.from(entry.bytes), type: entry.type });
  }
  return result;
}

function abortReason(signal) {
  return signal.reason instanceof RemoteError ? signal.reason : new RemoteError(409, 'REMOTE_REQUEST_ABORTED');
}

function abortable(promise, signal) {
  const incoming = Promise.resolve(promise);
  if (signal.aborted) {
    void incoming.catch(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(abortReason(signal)); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    incoming.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

function cancelBody(message) {
  if (message?.body && !message.body.locked) void message.body.cancel().catch(() => {});
}

async function readBounded(message, limit, signal, check, upstream = false) {
  const oversized = () => fail(upstream ? 503 : 413, upstream ? 'REMOTE_UPSTREAM_FAILED' : 'REMOTE_PAYLOAD_TOO_LARGE');
  const length = message.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) { cancelBody(message); oversized(); }
  if (!message.body) return Buffer.alloc(0);
  const reader = message.body.getReader();
  const chunks = [];
  let total = 0;
  let complete = false;
  try {
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      check();
      if (done) { complete = true; break; }
      total += value.byteLength;
      if (total > limit) oversized();
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    // A peer may never settle cancel(); cleanup must not extend the deadline.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseJson(bytes, upstream = false) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail(upstream ? 503 : 400, upstream ? 'REMOTE_UPSTREAM_FAILED' : 'REMOTE_INVALID_JSON'); }
}

function jsonResponse(value, status = 200) {
  const headers = { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8' };
  if ((status === 401 || status === 403) && ['RESUME_PROOF_INVALID', 'RESUME_PROOF_REQUIRED', 'REMOTE_ORIGIN_DENIED'].includes(value.code)) {
    headers['x-codex-remote-denial'] = value.code;
  }
  return new Response(JSON.stringify(value), { status, headers });
}

function ticketCacheExpiry(ticket, ceiling) {
  // Decoding only shortens retention. It never authenticates or authorizes a request.
  try {
    const parts=ticket.split('.');
    const part=parts.length===2?parts[0]:parts.length===3?parts[1]:null;
    if (!part || part.length > RESPONSE_LIMIT) return ceiling;
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) return Math.min(ceiling, payload.exp * 1000);
  } catch { /* An opaque ticket may have no readable expiration. */ }
  return ceiling;
}

/**
 * First-party manifest server and fixed-destination broker. The injected verifier
 * must verify the parent audience, signature, issuer, owner and enabled scope on
 * every call. Same-origin reviewed scripts share the parent's trust boundary.
 */
export function createRemoteBridge({ publicOrigin, backendOrigin, deviceId, assets, authenticate, fetchImpl = fetch, now = Date.now, onEvent = () => {} }) {
  validateOrigin(publicOrigin);
  if (typeof backendOrigin !== 'string' || !/^https:\/\/[a-f0-9]{8}\.[a-z0-9-]+\.pages\.dev$/.test(backendOrigin)) {
    throw new TypeError('An immutable HTTPS Pages deployment origin is required.');
  }
  if (!graphicAscii(deviceId) || deviceId.length > 256 || typeof authenticate !== 'function'
    || typeof fetchImpl !== 'function' || typeof now !== 'function' || typeof onEvent !== 'function') {
    throw new TypeError('Invalid remote bridge configuration.');
  }
  const files = copyManifest(assets);
  const contexts = new Map();
  const newIssuances = new Map();
  const queue = [];
  const requests = new Set();
  let activeBackend = 0;
  let generation = 0;
  let disposed = false;
  let totalRequests = 0;
  let rejectedRequests = 0;

  function discardOperation(ctx, id, op) {
    if (ctx.ops.get(id) === op) ctx.ops.delete(id);
    if (op.result) { op.result.bytes.fill(0); op.result = null; }
  }

  function closeContext(ctx, reason = new RemoteError(409, 'REMOTE_CONTEXT_CLOSED')) {
    if (ctx.closed) return;
    ctx.closed = true;
    contexts.delete(ctx.id);
    ctx.controller.abort(reason);
    for (const [id, op] of ctx.ops) discardOperation(ctx, id, op);
    ctx.issued = null;
    ctx.csrf = '';
  }

  function cleanExpired() {
    const time = now();
    for (const ctx of contexts.values()) {
      if (ctx.expiresAt <= time) { closeContext(ctx, new RemoteError(403, 'REMOTE_CONTEXT_EXPIRED')); continue; }
      for (const [id, op] of ctx.ops) {
        if (op.result && op.result.expiresAt <= time) discardOperation(ctx, id, op);
      }
    }
  }

  function pump() {
    while (activeBackend < 8 && queue.length) {
      const entry = queue.shift();
      entry.signal.removeEventListener('abort', entry.abort);
      if (entry.signal.aborted) { entry.reject(abortReason(entry.signal)); continue; }
      activeBackend += 1;
      entry.resolve(releaseSlot);
    }
  }

  function releaseSlot() { activeBackend -= 1; pump(); }

  function acquire(signal) {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    if (activeBackend < 8) { activeBackend += 1; return Promise.resolve(releaseSlot); }
    if (queue.length >= 32) return Promise.reject(new RemoteError(429, 'REMOTE_BACKEND_LIMIT'));
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, abort: null };
      entry.abort = () => {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        reject(abortReason(signal));
      };
      signal.addEventListener('abort', entry.abort, { once: true });
      queue.push(entry);
    });
  }

  function validateIdentity(value) {
    if (!isObject(value) || ['scopeId', 'subject', 'email'].some((key) => typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 512)
      || typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt) || value.expiresAt * 1000 <= now()
      || !graphicAscii(value.assertion)) fail(401, 'REMOTE_AUTH_REQUIRED');
    if (value.assertion.length > RESPONSE_LIMIT) fail(413, 'REMOTE_PAYLOAD_TOO_LARGE');
    return { scopeId: value.scopeId, subject: value.subject, email: value.email, expiresAt: value.expiresAt * 1000, assertion: value.assertion,
      owner: JSON.stringify([value.scopeId, value.subject, value.email]) };
  }

  function newContext(auth) {
    cleanExpired();
    if (contexts.size >= 64) fail(429, 'REMOTE_CONTEXT_LIMIT');
    const ctx = { id: randomBytes(32).toString('base64url'), csrf: randomBytes(32).toString('base64url'), generation: ++generation,
      owner: auth.owner, expiresAt: Math.min(auth.expiresAt, now() + CONTEXT_LIFETIME_MS), controller: new AbortController(),
      ops: new Map(), ticketFlight: null, uacFlight: null, issued: null, newAttempted: false, renewalDenied: false, closed: false };
    contexts.set(ctx.id, ctx);
    return ctx;
  }

  function findContext(request, auth) {
    const id = request.headers.get('x-codex-remote-context') || '';
    const csrf = request.headers.get('x-codex-remote-csrf') || '';
    const ctx = SECRET_HEADER.test(id) ? contexts.get(id) : null;
    if (!ctx || !SECRET_HEADER.test(csrf) || !equalSecret(id, ctx.id) || !equalSecret(csrf, ctx.csrf)
      || auth.owner !== ctx.owner || ctx.closed || ctx.expiresAt <= now()) fail(403, 'REMOTE_CONTEXT_DENIED');
    const requestedGeneration = request.headers.get('x-codex-remote-generation');
    if (requestedGeneration !== null && requestedGeneration !== String(ctx.generation)) fail(403, 'REMOTE_CONTEXT_DENIED');
    ctx.expiresAt = Math.min(ctx.expiresAt, auth.expiresAt);
    return ctx;
  }

  function route(request) {
    const url = new URL(request.url);
    if (url.origin !== publicOrigin) fail(403, 'REMOTE_ORIGIN_DENIED');
    if (!url.pathname.startsWith(PREFIX)) fail(404, 'REMOTE_NOT_FOUND');
    if (request.headers.has('service-worker')) fail(403, 'REMOTE_SERVICE_WORKER_DENIED');
    if (url.search || url.hash || request.url.includes('?') || request.url.includes('#') || /[%\\]/.test(url.pathname)
      || url.pathname.includes('//') || url.pathname.split('/').some((part) => part === '.' || part === '..')) fail(400, 'REMOTE_INVALID_PATH');
    return url.pathname.slice(PREFIX.length);
  }

  function readTicketInput(request, body, ctx) {
    if (!isObject(body) || Object.keys(body).some((key) => !['permission', 'sessionId'].includes(key))
      || !['view', 'control'].includes(body.permission)) fail(400, 'REMOTE_INVALID_TICKET_REQUEST');
    const hasSession = Object.hasOwn(body, 'sessionId');
    if (hasSession && (typeof body.sessionId !== 'string' || !SESSION_ID.test(body.sessionId))) fail(400, 'REMOTE_INVALID_TICKET_REQUEST');
    const proof = request.headers.get('x-mirror-resume-ticket');
    if (proof !== null && proof.length > REQUEST_LIMIT) fail(413, 'REMOTE_PAYLOAD_TOO_LARGE');
    if (hasSession ? !graphicAscii(proof) : proof !== null) fail(400, 'REMOTE_INVALID_RESUME_PROOF');
    const intent = request.headers.get('x-codex-remote-intent');
    if (!hasSession && intent !== 'new') fail(409, 'REMOTE_NEW_SESSION_REQUIRED');
    return { permission: body.permission, sessionId: hasSession ? body.sessionId : null, proof, intent: hasSession ? null : intent };
  }

  async function upstream(kind, input, rawBody, ctx, auth, signal, check, refresh) {
    const release = await acquire(signal);
    try {
      check();
      const forwardingAuth = await refresh();
      check();
      const headers = { origin: publicOrigin, 'cf-access-jwt-assertion': forwardingAuth.assertion, accept: 'application/json' };
      let url;
      let init;
      if (kind === 'ticket') {
        const params = new URLSearchParams({ permission: input.permission });
        if (input.sessionId) { params.set('sessionId', input.sessionId); headers['x-mirror-resume-ticket'] = input.proof; }
        url = `${backendOrigin}/session/webui-ticket?${params}`;
        init = { method: 'GET', headers, redirect: 'manual', signal };
        if (!input.sessionId) ctx.newAttempted = true;
      } else {
        headers['content-type'] = 'application/json';
        url = `${backendOrigin}/uac/webui-view-lease`;
        init = { method: 'POST', headers, body: rawBody, redirect: 'manual', signal };
      }
      const response = await abortable(fetchImpl(url, init), signal);
      check();
      if (!(response instanceof Response) || response.redirected || response.type === 'opaqueredirect'
        || (response.url && response.url !== url) || response.status >= 300 && response.status < 400
        || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        cancelBody(response);
        fail(503, 'REMOTE_UPSTREAM_FAILED');
      }
      const bytes = await readBounded(response, RESPONSE_LIMIT, signal, check, true);
      check();
      const body = parseJson(bytes, true);
      if (!response.ok) {
        const code = isObject(body) && typeof body.code === 'string' ? body.code : '';
        if (code === 'RESUME_PROOF_INVALID' || code === 'RESUME_PROOF_REQUIRED' || code === 'ACCESS_DENIED' || code === 'ACCESS_ASSERTION_MISSING') {
          ctx.renewalDenied = true;
          for (const [id, op] of ctx.ops) if (op.result) discardOperation(ctx, id, op);
        }
        if (UPSTREAM_CODES.has(code)) fail(UPSTREAM_CODES.get(code), code);
        if (response.status === 429) fail(429, 'REMOTE_BACKEND_LIMIT');
        if (response.status === 504) fail(504, 'REMOTE_TIMEOUT');
        fail(503, 'REMOTE_UPSTREAM_FAILED');
      }
      const replyAuth = await refresh();
      check();
      let expiresAt = Math.min(ctx.expiresAt, replyAuth.expiresAt, now() + CACHE_LIFETIME_MS);
      let resultBytes = bytes;
      if (kind === 'ticket') {
        if (!isObject(body) || body.deviceId !== deviceId || body.permission !== input.permission || !SESSION_ID.test(body.sessionId)
          || input.sessionId !== null && body.sessionId !== input.sessionId
          || !graphicAscii(body.ticket) || body.ticket.length > 12 * 1024) fail(503, 'REMOTE_UPSTREAM_FAILED');
        expiresAt = ticketCacheExpiry(body.ticket, expiresAt);
        if (expiresAt <= now()) fail(503, 'REMOTE_UPSTREAM_FAILED');
        ctx.issued = { sessionId: body.sessionId, permission: body.permission, deviceId };
        resultBytes = Buffer.from(JSON.stringify({ deviceId, permission: body.permission, sessionId: body.sessionId, ticket: body.ticket }));
      } else if (isObject(body) && typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)) {
        expiresAt = Math.min(expiresAt, body.expiresAt);
      }
      check();
      return { bytes: resultBytes, expiresAt };
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      if (error instanceof RemoteError) throw error;
      fail(503, 'REMOTE_UPSTREAM_FAILED');
    } finally { release(); }
  }

  async function operation(request, kind, raw, body, ctx, auth, signal, check, refresh) {
    const id = request.headers.get('x-codex-remote-request') || '';
    if (!REQUEST_ID.test(id)) fail(400, 'REMOTE_INVALID_REQUEST_ID');
    const input = kind === 'ticket' ? readTicketInput(request, body, ctx) : null;
    if (kind === 'ticket' && ctx.renewalDenied) fail(409, 'REMOTE_NEW_SESSION_REQUIRED');
    const fingerprint = digest(kind === 'ticket' ? JSON.stringify({ kind, permission: input.permission, sessionId: input.sessionId,
      proofHash: input.proof ? digest(input.proof).toString('hex') : null, intent: input.intent }) : Buffer.concat([Buffer.from('uac:'), raw])).toString('hex');
    const existing = ctx.ops.get(id);
    if (existing) {
      if (!equalSecret(existing.fingerprint, fingerprint)) fail(409, 'REMOTE_REQUEST_CONFLICT');
      const result = existing.result || await abortable(existing.promise, signal);
      const replyBytes = Buffer.from(result.bytes);
      await refresh();
      check();
      if (kind === 'ticket' && ctx.renewalDenied) fail(409, 'REMOTE_NEW_SESSION_REQUIRED');
      if (result.expiresAt <= now()) fail(409, 'REMOTE_REQUEST_EXPIRED');
      return new Response(replyBytes, { headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8' } });
    }
    const flightName = kind === 'ticket' ? 'ticketFlight' : 'uacFlight';
    if (ctx[flightName]) fail(429, 'REMOTE_OPERATION_IN_FLIGHT');
    const ownerDevice = JSON.stringify([auth.owner, deviceId]);
    if (kind === 'ticket') {
      if (input.sessionId) {
        if (!ctx.issued || ctx.issued.sessionId !== input.sessionId || ctx.issued.permission !== input.permission || ctx.issued.deviceId !== deviceId) fail(409, 'REMOTE_SESSION_MISMATCH');
      } else {
        if (ctx.issued || ctx.newAttempted) fail(409, 'REMOTE_NEW_SESSION_REQUIRED');
        if (newIssuances.has(ownerDevice)) fail(429, 'REMOTE_OPERATION_IN_FLIGHT');
      }
    }
    while (ctx.ops.size >= 4) {
      const retained = [...ctx.ops].find(([, op]) => op.result);
      if (!retained) fail(429, 'REMOTE_OPERATION_LIMIT');
      discardOperation(ctx, retained[0], retained[1]);
    }
    const op = { fingerprint, promise: null, result: null };
    ctx.ops.set(id, op);
    ctx[flightName] = op;
    if (kind === 'ticket' && !input.sessionId) newIssuances.set(ownerDevice, op);
    op.promise = (async () => {
      try {
        const result = await upstream(kind, input, new TextDecoder().decode(raw), ctx, auth, signal, check, refresh);
        check();
        if (kind === 'ticket' && ctx.renewalDenied) fail(409, 'REMOTE_NEW_SESSION_REQUIRED');
        if (ctx.ops.get(id) !== op) fail(409, 'REMOTE_CONTEXT_CLOSED');
        op.result = result;
        return result;
      } finally {
        if (ctx[flightName] === op) ctx[flightName] = null;
        if (newIssuances.get(ownerDevice) === op) newIssuances.delete(ownerDevice);
        if (!op.result) discardOperation(ctx, id, op);
      }
    })();
    const result = await abortable(op.promise, signal);
    const replyBytes = Buffer.from(result.bytes);
    await refresh();
    check();
    if (kind === 'ticket' && ctx.renewalDenied) fail(409, 'REMOTE_NEW_SESSION_REQUIRED');
    if (result.expiresAt <= now()) fail(409, 'REMOTE_REQUEST_EXPIRED');
    return new Response(replyBytes, { headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8' } });
  }

  async function handle(request) {
    const startedAt = now();
    const controller = new AbortController();
    requests.add(controller);
    const abort = () => controller.abort(new RemoteError(409, 'REMOTE_REQUEST_ABORTED'));
    request.signal.addEventListener('abort', abort, { once: true });
    if (request.signal.aborted) abort();
    const timer = setTimeout(() => controller.abort(new RemoteError(504, 'REMOTE_TIMEOUT')), DEADLINE_MS);
    let authTimer;
    let contextTimer;
    let contextSignal;
    let contextAbort;
    let auth = null;
    let ctx = null;
    let response;
    let failureCode=null;
    totalRequests += 1;
    function check() {
      if (controller.signal.aborted) throw abortReason(controller.signal);
      if (disposed) fail(503, 'REMOTE_UNAVAILABLE');
      if (now() - startedAt >= DEADLINE_MS) fail(504, 'REMOTE_TIMEOUT');
      if (auth && auth.expiresAt <= now()) fail(401, 'REMOTE_AUTH_REQUIRED');
      if (ctx && (ctx.closed || contexts.get(ctx.id) !== ctx || auth.owner !== ctx.owner || ctx.expiresAt <= now())) fail(403, 'REMOTE_CONTEXT_DENIED');
    }
    async function verifiedNow() {
      let identity;
      try { identity = await abortable(Promise.resolve(authenticate(request)), controller.signal); }
      catch (error) {
        if (controller.signal.aborted) throw abortReason(controller.signal);
        if (error?.status === 503 && error?.code === 'ACCESS_VERIFIER_UNAVAILABLE') fail(503, 'ACCESS_VERIFIER_UNAVAILABLE');
        if (error?.status === 403) fail(403, 'REMOTE_FORBIDDEN');
        fail(401, 'REMOTE_AUTH_REQUIRED');
      }
      check();
      return validateIdentity(identity);
    }
    async function refresh() {
      try {
        const current = await verifiedNow();
        if (current.owner !== auth.owner || ctx && current.owner !== ctx.owner) fail(403, 'REMOTE_CONTEXT_DENIED');
        auth = current;
        clearTimeout(authTimer);
        authTimer = setTimeout(() => controller.abort(new RemoteError(401, 'REMOTE_AUTH_REQUIRED')), Math.min(DEADLINE_MS, auth.expiresAt - now()));
        if (ctx) {
          ctx.expiresAt = Math.min(ctx.expiresAt, auth.expiresAt);
          clearTimeout(contextTimer);
          contextTimer = setTimeout(() => controller.abort(new RemoteError(403, 'REMOTE_CONTEXT_EXPIRED')), Math.min(DEADLINE_MS, ctx.expiresAt - now()));
        }
        check();
        return auth;
      } catch (error) {
        if (ctx && (error?.status === 401 || error?.status === 403)) closeContext(ctx, error);
        throw error;
      }
    }
    try {
      // Call even for unknown routes/disposed requests; no token scope shortcut.
      auth = await verifiedNow();
      authTimer = setTimeout(() => controller.abort(new RemoteError(401, 'REMOTE_AUTH_REQUIRED')), Math.min(DEADLINE_MS, auth.expiresAt - now()));
      cleanExpired();
      const name = route(request);
      const apiRoute = name === 'session/ticket' || name === 'uac/view-lease' || name === 'context';
      if (!apiRoute) {
        if (!files.has(name || 'index.html')) fail(404, 'REMOTE_NOT_FOUND');
        if (!['GET', 'HEAD'].includes(request.method)) fail(405, 'REMOTE_METHOD_NOT_ALLOWED');
        const entry = files.get(name || 'index.html');
        let bytes = entry.bytes;
        if ((!name || name === 'index.html') && request.method === 'GET') {
          const site=request.headers.get('sec-fetch-site'),dest=request.headers.get('sec-fetch-dest');
          if(site&&site!=='same-origin'||dest&&dest!=='iframe'&&dest!=='empty'||/prefetch|prerender/i.test(request.headers.get('sec-purpose')||request.headers.get('purpose')||''))fail(403,'REMOTE_EMBED_ONLY');
          const html = bytes.toString('utf8');
          if (!/<\/head\s*>/i.test(html)) fail(503, 'REMOTE_ASSETS_UNAVAILABLE');
          ctx = newContext(auth);
          const meta = `<meta name="codex-remote-context" content="${ctx.id}"><meta name="codex-remote-csrf" content="${ctx.csrf}"><meta name="codex-remote-generation" content="${ctx.generation}"><meta name="codex-remote-auth-expires" content="${ctx.expiresAt}">`;
          bytes = Buffer.from(html.replace(/<\/head\s*>/i, `${meta}</head>`));
        }
        check();
        const headers = { ...SECURITY_HEADERS, 'content-type': entry.type };
        // Only the reviewed, authenticated same-origin viewer document can use
        // gesture-gated clipboard controls. APIs, errors and other assets keep
        // the stricter policy above; frame-ancestors remains self-only.
        if (!name || name === 'index.html') headers['permissions-policy'] = 'camera=(), microphone=(), geolocation=(), clipboard-read=(self), clipboard-write=(self)';
        response = new Response(request.method === 'HEAD' ? null : Buffer.from(bytes), { headers });
      } else {
        if (request.method !== (name === 'context' ? 'DELETE' : 'POST')) fail(405, 'REMOTE_METHOD_NOT_ALLOWED');
        if (request.headers.get('origin') !== publicOrigin) fail(403, 'REMOTE_ORIGIN_DENIED');
        ctx = findContext(request, auth);
        contextSignal = ctx.controller.signal;
        contextAbort = () => controller.abort(abortReason(contextSignal));
        contextSignal.addEventListener('abort', contextAbort, { once: true });
        if (contextSignal.aborted) contextAbort();
        contextTimer = setTimeout(() => controller.abort(new RemoteError(403, 'REMOTE_CONTEXT_EXPIRED')), Math.min(DEADLINE_MS, ctx.expiresAt - now()));
        check();
        if (name === 'context') {
          closeContext(ctx);
          response = new Response(null, { status: 204, headers: SECURITY_HEADERS });
        } else {
          if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') fail(415, 'REMOTE_JSON_REQUIRED');
          const bytes = await readBounded(request, REQUEST_LIMIT, controller.signal, check);
          check();
          const body = parseJson(bytes);
          await refresh();
          check();
          response = await operation(request, name === 'session/ticket' ? 'ticket' : 'uac', bytes, body, ctx, auth, controller.signal, check, refresh);
          check();
        }
      }
    } catch (error) {
      const safe = error instanceof RemoteError ? error : new RemoteError(503, 'REMOTE_UNAVAILABLE');
      failureCode=safe.code;
      response = jsonResponse({ code: safe.code }, safe.status);
    } finally {
      clearTimeout(timer);
      clearTimeout(authTimer);
      clearTimeout(contextTimer);
      request.signal.removeEventListener('abort', abort);
      if (contextSignal) contextSignal.removeEventListener('abort', contextAbort);
      requests.delete(controller);
    }
    if (response.status >= 400) rejectedRequests += 1;
    const id = request.headers.get('x-codex-remote-request') || '';
    try { onEvent({ type: 'request_complete', status: response.status, ...(REQUEST_ID.test(id) ? { requestId: id } : {}), ...(failureCode?{code:failureCode}:{}), durationMs: Math.max(0, now() - startedAt) }); }
    catch { /* Observability must not alter authentication or response behavior. */ }
    return response;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const ctx of contexts.values()) closeContext(ctx);
    for (const controller of requests) controller.abort(new RemoteError(503, 'REMOTE_UNAVAILABLE'));
  }

  function getStatus() {
    cleanExpired();
    let inflightOperations = 0;
    let cachedOperations = 0;
    for (const ctx of contexts.values()) for (const op of ctx.ops.values()) {
      if (op.result) cachedOperations += 1;
      else inflightOperations += 1;
    }
    return { disposed, contexts: contexts.size, activeBackend, queuedBackend: queue.length, inflightOperations, cachedOperations, totalRequests, rejectedRequests };
  }

  return { handle, dispose, getStatus };
}
