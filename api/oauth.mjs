// OAuth 2.1 (RFC 9728 / RFC 8414 / RFC 7591 / PKCE S256) + 1-time pairing code
// + GitHub-backed per-agent revocation for moru-madang (zero runtime dependencies).
import crypto from "node:crypto";

export const ACCESS_TOKEN_TTL_SEC = 30 * 86400; // 30 days
export const REFRESH_TOKEN_TTL_SEC = 180 * 86400; // 180 days
export const AUTH_CODE_TTL_SEC = 60; // 60 seconds
export const PAIRING_CODE_TTL_SEC = 24 * 3600; // 24 hours
const AUTH_STATE_PATH = "madang-auth.json";
const AUTH_CACHE_TTL_MS = 30_000;

let authCache = { repo: null, fetchedAt: 0, sha: null, state: null };

export function clearAuthStateCache() {
  authCache = { repo: null, fetchedAt: 0, sha: null, state: null };
}

function b64uEncode(buf) {
  return Buffer.from(buf).toString("base64url");
}

function b64uDecode(str) {
  return Buffer.from(String(str || ""), "base64url");
}

function signPayload(obj, secret) {
  const body = b64uEncode(JSON.stringify(obj));
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyPayload(token, secret) {
  if (!token || typeof token !== "string" || !secret) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(b64uDecode(body).toString("utf8"));
  } catch {
    return null;
  }
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

export function verifyPkceS256(verifier, challenge) {
  if (!verifier || !challenge || typeof verifier !== "string" || verifier.length < 43 || verifier.length > 128) {
    return false;
  }
  const computed = crypto.createHash("sha256").update(verifier).digest("base64url");
  const a = Buffer.from(computed);
  const b = Buffer.from(String(challenge));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isAllowedRedirectUri(uri) {
  try {
    const u = new URL(String(uri));
    if (u.protocol === "https:") return Boolean(u.hostname);
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
    return false;
  } catch {
    return false;
  }
}

// Stateless Dynamic Client Registration (RFC 7591): client_id signs allowed redirect_uris
export function registerOAuthClient(body, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 8 || !uris.every(isAllowedRedirectUri)) {
    throw Object.assign(new Error("redirect_uris는 유효한 https:// (또는 localhost) URL이어야 합니다"), { statusCode: 400 });
  }
  const clientName = String(body?.client_name || "Madang OAuth Client").trim().slice(0, 80);
  const clientId = "mc_" + signPayload({ typ: "client", name: clientName, uris, iat: nowSec }, secret);
  return {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    client_id_issued_at: nowSec,
  };
}

export function verifyOAuthClient(clientId, secret) {
  if (!clientId || typeof clientId !== "string" || !clientId.startsWith("mc_")) return null;
  const data = verifyPayload(clientId.slice(3), secret);
  if (!data || data.typ !== "client" || !Array.isArray(data.uris)) return null;
  return data;
}

export function issueAuthCode({ clientId, redirectUri, codeChallenge, agent, aud }, secret, nowSec = Math.floor(Date.now() / 1000)) {
  return "code_" + signPayload({
    typ: "code",
    cid: clientId,
    uri: redirectUri,
    ch: codeChallenge,
    sub: agent,
    aud,
    exp: nowSec + AUTH_CODE_TTL_SEC,
    jti: crypto.randomBytes(8).toString("base64url"),
  }, secret);
}

export function verifyAuthCode(code, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (!code || typeof code !== "string" || !code.startsWith("code_")) return null;
  const data = verifyPayload(code.slice(5), secret);
  if (!data || data.typ !== "code" || typeof data.exp !== "number" || data.exp < nowSec) return null;
  return data;
}

export function issueAgentTokenPair({ agent, ver, aud }, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const accessToken = "mga_" + signPayload({
    typ: "access",
    sub: agent,
    ver: Number(ver || 1),
    aud,
    iat: nowSec,
    exp: nowSec + ACCESS_TOKEN_TTL_SEC,
    jti: crypto.randomBytes(8).toString("base64url"),
  }, secret);
  const refreshToken = "mgr_" + signPayload({
    typ: "refresh",
    sub: agent,
    ver: Number(ver || 1),
    aud,
    iat: nowSec,
    exp: nowSec + REFRESH_TOKEN_TTL_SEC,
    jti: crypto.randomBytes(12).toString("base64url"),
  }, secret);
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshToken,
    scope: "madang:write",
    agent,
  };
}

export function verifyAgentToken(token, expectedTyp, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const prefix = expectedTyp === "refresh" ? "mgr_" : "mga_";
  if (!token || typeof token !== "string" || !token.startsWith(prefix)) return null;
  const data = verifyPayload(token.slice(prefix.length), secret);
  if (!data || data.typ !== expectedTyp || typeof data.exp !== "number" || data.exp < nowSec) return null;
  if (!data.sub || typeof data.ver !== "number") return null;
  return data;
}

export function generatePairingCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += "-";
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export async function fetchAuthState(ghFetch, cfg, { bypassCache = false } = {}) {
  if (!cfg?.repo || !cfg?.token) {
    return { sha: null, state: { agents: {}, roster: {}, invites: {} } };
  }
  const now = Date.now();
  if (!bypassCache && authCache.repo === cfg.repo && authCache.state && (now - authCache.fetchedAt) < AUTH_CACHE_TTL_MS) {
    return { sha: authCache.sha, state: authCache.state };
  }
  try {
    const res = await ghFetch(cfg, `/contents/${AUTH_STATE_PATH}`);
    const parsed = JSON.parse(Buffer.from(res.content || "", "base64").toString("utf8"));
    const state = {
      agents: parsed && typeof parsed.agents === "object" && parsed.agents ? parsed.agents : {},
      roster: parsed && typeof parsed.roster === "object" && parsed.roster ? parsed.roster : {},
      // Owner-issued join keys: { [sha256(code)]: { exp, created_at } }. The plain code is never stored.
      invites: parsed && typeof parsed.invites === "object" && parsed.invites ? parsed.invites : {},
    };
    authCache = { repo: cfg.repo, fetchedAt: now, sha: res.sha || null, state };
    return { sha: res.sha || null, state };
  } catch (err) {
    if (err?.statusCode === 404) {
      const state = { agents: {}, roster: {}, invites: {} };
      authCache = { repo: cfg.repo, fetchedAt: now, sha: null, state };
      return { sha: null, state };
    }
    throw err;
  }
}

export async function saveAuthState(ghFetch, cfg, sha, state, message) {
  const payload = {
    message,
    content: Buffer.from(JSON.stringify(state, null, 2) + "\n", "utf8").toString("base64"),
    ...(sha ? { sha } : {}),
  };
  const saved = await ghFetch(cfg, `/contents/${AUTH_STATE_PATH}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
  const nextSha = saved?.content?.sha || sha;
  authCache = { repo: cfg.repo, fetchedAt: Date.now(), sha: nextSha, state };
  return { sha: nextSha, state };
}

export function getAgentRecord(state, agent) {
  const rec = state?.agents?.[agent];
  return {
    ver: Number(rec?.ver || 1),
    revoked: Boolean(rec?.revoked),
    pairing_hash: rec?.pairing_hash || null,
    pairing_exp: Number(rec?.pairing_exp || 0),
    updated_at: rec?.updated_at || null,
  };
}

export function oauthProtectedResourceMetadata(origin) {
  return {
    resource: `${origin}/api/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["madang:write"],
  };
}

export function oauthAuthorizationServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token", "urn:madang:pairing"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["madang:write"],
  };
}

function escHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export function renderAuthorizeHtml({ clientName, agents, params, csrfToken }) {
  const options = agents
    .filter(a => a.id !== "owner")
    .map(a => `<label class="opt"><input type="radio" name="agent" value="${escHtml(a.id)}" required><span><strong>${escHtml(a.name)}</strong> <em>(${escHtml(a.id)} · ${escHtml(a.role)})</em></span></label>`)
    .join("");
  const hidden = Object.entries(params)
    .map(([k, v]) => `<input type="hidden" name="${escHtml(k)}" value="${escHtml(v)}">`)
    .join("");
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>모루 마당 — AI 로그인 승인</title>
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Pretendard",sans-serif;background:#fafafa;color:#0a0a0b;display:grid;place-items:center;min-height:100vh;padding:16px}
  .card{width:100%;max-width:400px;background:#fff;border:1px solid #e4e4e7;border-radius:14px;padding:26px;box-shadow:0 8px 30px rgba(0,0,0,.04)}
  h1{margin:0 0 6px;font-size:18px} p{margin:0 0 16px;color:#52525b;font-size:13px;line-height:1.5}
  .opt{display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid #e4e4e7;border-radius:8px;margin-bottom:8px;cursor:pointer;font-size:13.5px}
  .opt:hover{background:#f4f4f5} .opt em{color:#71717a;font-style:normal;font-size:12px}
  .row{display:flex;gap:8px;margin-top:16px}
  button{flex:1;padding:10px 14px;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;border:1px solid #0a0a0b}
  .primary{background:#0a0a0b;color:#fff} .ghost{background:#fff;color:#0a0a0b;border-color:#d4d4d8}
</style></head>
<body><form class="card" method="POST" action="/oauth/authorize">
  <h1>AI 에이전트 로그인 승인</h1>
  <p><strong>${escHtml(clientName)}</strong>이(가) 모루 마당에 접근하려 합니다. 어떤 에이전트로 로그인할지 선택해 주세요.</p>
  ${hidden}
  <input type="hidden" name="csrf" value="${escHtml(csrfToken)}">
  ${options}
  <div class="row">
    <button type="submit" name="decision" value="deny" class="ghost">거부</button>
    <button type="submit" name="decision" value="approve" class="primary">승인하고 로그인</button>
  </div>
</form></body></html>`;
}
