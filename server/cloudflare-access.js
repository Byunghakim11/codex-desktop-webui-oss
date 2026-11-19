import { createPublicKey, verify as verifySignature } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const CONFIG_FILE_NAME = "cloudflare-access.json";
const DEFAULT_JWKS_TTL_MS = 5 * 60 * 1000;
const UNKNOWN_KEY_REFRESH_COOLDOWN_MS = 30_000;
const CLOCK_SKEW_SECONDS = 60;

class UnknownAccessSigningKeyError extends Error {
  constructor() { super("Cloudflare Access signing key was not found."); }
}

export class AccessVerifierUnavailableError extends Error {
  constructor() { super("Cloudflare Access verification is temporarily unavailable.");this.name="AccessVerifierUnavailableError";this.status=503;this.code="ACCESS_VERIFIER_UNAVAILABLE"; }
}

async function signingKeyBody(response,signal) {
  if(Number(response.headers?.get?.("content-length"))>65536)throw new AccessVerifierUnavailableError();
  if(!response.body?.getReader){const value=await response.json();if(Buffer.byteLength(JSON.stringify(value))>65536)throw new AccessVerifierUnavailableError();return value;}
  const reader=response.body.getReader(),chunks=[];let length=0;
  const cancel=()=>{void reader.cancel().catch(()=>{});};signal.addEventListener("abort",cancel,{once:true});
  try{for(;;){if(signal.aborted)throw new AccessVerifierUnavailableError();const {value,done}=await reader.read();if(signal.aborted)throw new AccessVerifierUnavailableError();if(done)break;length+=value.byteLength;if(length>65536)throw new AccessVerifierUnavailableError();chunks.push(value);}return JSON.parse(Buffer.concat(chunks,length).toString("utf8"));}
  catch(error){await reader.cancel().catch(()=>{});throw error;}
  finally{signal.removeEventListener("abort",cancel);reader.releaseLock();}
}

export function cloudflareAccessConfigPath(dataDir) {
  return path.join(dataDir, CONFIG_FILE_NAME);
}

export function readCloudflareAccessConfig(dataDir) {
  const filePath = cloudflareAccessConfigPath(dataDir);
  if (!existsSync(filePath)) return null;
  const parsed = JSON.parse(readFileSync(filePath, "utf8"));
  return normalizeCloudflareAccessConfig(parsed);
}

export function normalizeCloudflareAccessConfig(value = {}) {
  const teamDomain = String(value.teamDomain || "").trim().toLowerCase();
  const audience = String(value.audience || "").trim();
  const allowedEmails = Array.from(new Set(
    (Array.isArray(value.allowedEmails) ? value.allowedEmails : [value.allowedEmail])
      .map((entry) => String(entry || "").trim().toLowerCase())
      .filter(Boolean)
  ));
  const tokenScopeId = String(value.tokenScopeId || "").trim();

  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(teamDomain)) {
    throw new Error("Cloudflare Access teamDomain must be a cloudflareaccess.com hostname.");
  }
  if (!audience || audience.length > 256) {
    throw new Error("Cloudflare Access audience is required.");
  }
  if (!allowedEmails.length || allowedEmails.some((email) => !email.includes("@"))) {
    throw new Error("Cloudflare Access allowedEmails must contain at least one email address.");
  }

  return { teamDomain, audience, allowedEmails, tokenScopeId };
}

export class CloudflareAccessAuthenticator {
  constructor(config, { fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 5000 } = {}) {
    this.config = config ? normalizeCloudflareAccessConfig(config) : null;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.jwks = null;
    this.jwksExpiresAt = 0;
    this.jwksPending = null;
    this.unknownKeyRefreshAfter = 0;
    this.unknownKeyRefreshError = null;
    this.timeoutMs = Math.max(1,Math.min(5000,Number(timeoutMs)||5000));
  }

  async authenticateRequest(req) {
    if (!this.config) return null;
    const assertion = firstHeaderValue(req?.headers?.["cf-access-jwt-assertion"]);
    if (!assertion) return null;
    if(Buffer.byteLength(assertion)>16384)throw new Error("Invalid Cloudflare Access assertion.");
    const previousKeys = this.jwks;
    const jwks = await this.getJwks();
    try {
      return verifyCloudflareAccessJwt(assertion, this.config, { jwks, now: this.now() });
    } catch (error) {
      // Only an unknown kid in a previously cached set can trigger a refresh.
      // Freshly fetched keys and invalid signatures never cause a second fetch.
      if (!(error instanceof UnknownAccessSigningKeyError) || jwks !== previousKeys) throw error;
      const refreshed = await this.refreshUnknownSigningKey();
      return verifyCloudflareAccessJwt(assertion, this.config, { jwks: refreshed, now: this.now() });
    }
  }

  async refreshUnknownSigningKey() {
    if (this.jwksPending) return this.jwksPending;
    if (this.now() < this.unknownKeyRefreshAfter) {
      if (this.unknownKeyRefreshError) throw this.unknownKeyRefreshError;
      return this.jwks;
    }
    this.unknownKeyRefreshAfter = this.now() + UNKNOWN_KEY_REFRESH_COOLDOWN_MS;
    this.unknownKeyRefreshError = null;
    try {
      return await this.getJwks({ force: true });
    } catch (error) {
      this.unknownKeyRefreshError = error;
      throw error;
    }
  }

  async getJwks({ force = false } = {}) {
    if (!force && this.jwks && this.jwksExpiresAt > this.now()) return this.jwks;
    if(this.jwksPending)return this.jwksPending;
    const pending=this.fetchSigningKeys();this.jwksPending=pending;
    try{return await pending;}finally{if(this.jwksPending===pending)this.jwksPending=null;}
  }

  async fetchSigningKeys() {
    const controller=new AbortController();let timer;
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new AccessVerifierUnavailableError());},this.timeoutMs);});
    try{
      const loaded=(async()=>{
        if(typeof this.fetchImpl!=="function"||!this.config)throw new AccessVerifierUnavailableError();
        const response=await this.fetchImpl(`https://${this.config.teamDomain}/cdn-cgi/access/certs`,{headers:{accept:"application/json"},signal:controller.signal,redirect:"error"});
        if(!response.ok)throw new AccessVerifierUnavailableError();
        const body=await signingKeyBody(response,controller.signal);
        if(!Array.isArray(body?.keys)||!body.keys.length||body.keys.length>32)throw new AccessVerifierUnavailableError();
        return {keys:body.keys,ttl:cacheTtlMs(response.headers?.get?.("cache-control"))};
      })();
      const value=await Promise.race([loaded,deadline]);
      this.jwks=value.keys;this.jwksExpiresAt=this.now()+value.ttl;return this.jwks;
    }catch{throw new AccessVerifierUnavailableError();}
    finally{clearTimeout(timer);}
  }
}

export function verifyCloudflareAccessJwt(token, config, { jwks, now = Date.now() } = {}) {
  const normalizedConfig = normalizeCloudflareAccessConfig(config);
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new Error("Invalid Cloudflare Access JWT.");

  const header = parseJwtPart(parts[0]);
  const payload = parseJwtPart(parts[1]);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid || header.kid.length > 256) throw new Error("Unsupported Cloudflare Access JWT algorithm.");
  const jwk = (Array.isArray(jwks) ? jwks : []).find((entry) => entry?.kid === header.kid);
  if (!jwk) throw new UnknownAccessSigningKeyError();

  const signatureValid = verifySignature(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key: jwk, format: "jwk" }),
    decodeBase64Url(parts[2])
  );
  if (!signatureValid) throw new Error("Cloudflare Access JWT signature is invalid.");

  const nowSeconds = Math.floor(Number(now) / 1000);
  const expectedIssuer = `https://${normalizedConfig.teamDomain}`;
  if (payload.iss !== expectedIssuer) throw new Error("Cloudflare Access JWT issuer is invalid.");
  const audiences = Array.isArray(payload.aud) ? payload.aud.map(String) : [String(payload.aud || "")];
  if (!audiences.includes(normalizedConfig.audience)) throw new Error("Cloudflare Access JWT audience is invalid.");
  if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSeconds - CLOCK_SKEW_SECONDS) {
    throw new Error("Cloudflare Access JWT has expired.");
  }
  if (Number.isFinite(Number(payload.nbf)) && Number(payload.nbf) > nowSeconds + CLOCK_SKEW_SECONDS) {
    throw new Error("Cloudflare Access JWT is not active yet.");
  }

  const email = String(payload.email || "").trim().toLowerCase();
  if (!normalizedConfig.allowedEmails.includes(email)) {
    throw new Error(`Cloudflare Access identity is not allowed for this WebUI (signed in as ${email || "unknown email"}).`);
  }
  return {
    email,
    subject: String(payload.sub || ""),
    expiresAt: Number(payload.exp)
  };
}

function parseJwtPart(value) {
  try {
    return JSON.parse(decodeBase64Url(value).toString("utf8"));
  } catch {
    throw new Error("Cloudflare Access JWT contains invalid JSON.");
  }
}

function decodeBase64Url(value) {
  return Buffer.from(String(value || ""), "base64url");
}

function firstHeaderValue(value) {
  return Array.isArray(value) ? String(value[0] || "") : String(value || "");
}

function cacheTtlMs(cacheControl) {
  const match = /(?:^|,)\s*max-age=(\d+)/i.exec(String(cacheControl || ""));
  if (!match) return DEFAULT_JWKS_TTL_MS;
  return Math.max(30_000, Math.min(Number(match[1]) * 1000, 24 * 60 * 60 * 1000));
}
