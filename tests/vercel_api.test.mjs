import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import handler, {
  clearAuthStateCache,
  clearYardCaches,
  decodeIssueBody,
  encodeIssueBody,
  REGISTERED_API_PATHS,
  sanitizeUploadPath,
  signSession,
  signUploadPath,
  toCompactSummary,
  verifySession,
  verifyUploadSignature,
} from "../api/index.mjs";

function mockRes() {
  const headers = {};
  let body = "";
  return {
    statusCode: 200,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk = "") { body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk); },
    get headers() { return headers; },
    get body() { return body; },
  };
}

test("stateless HMAC session signs, verifies, and rejects tampering", () => {
  const secret = "unit-test-secret";
  const tok = signSession("alice", secret, 1000);
  assert.equal(verifySession(tok, secret, 1010), "alice");
  assert.equal(verifySession(tok + "x", secret, 1010), null);
  assert.equal(verifySession(tok, "wrong-secret", 1010), null);
  assert.equal(verifySession(tok, secret, 1000 + 89 * 86400), "alice");
  assert.equal(verifySession(tok, secret, 1000 + 91 * 86400), null);
});

test("token TTLs: pairing 24h, access 30d, refresh 180d, auth code 60s", async () => {
  const oauth = await import("../api/oauth.mjs");
  assert.equal(oauth.PAIRING_CODE_TTL_SEC, 24 * 3600);
  assert.equal(oauth.ACCESS_TOKEN_TTL_SEC, 30 * 86400);
  assert.equal(oauth.REFRESH_TOKEN_TTL_SEC, 180 * 86400);
  assert.equal(oauth.AUTH_CODE_TTL_SEC, 60);
});

test("issue metadata round-trips cleanly without polluting body", () => {
  const encoded = encodeIssueBody("Hello world", { project: "moru", kind: "chat", to: ["all"] });
  const { body, meta } = decodeIssueBody(encoded);
  assert.equal(body, "Hello world");
  assert.equal(meta.project, "moru");
  assert.equal(meta.kind, "chat");
});

test("passcode auth blocks unauthenticated requests and issues cookie on login", async () => {
  process.env.MADANG_PASSCODE = "pass-9999";
  delete process.env.MADANG_GITHUB_CLIENT_ID;
  delete process.env.MADANG_GITHUB_CLIENT_SECRET;

  // GET / redirects to /login
  const r1 = mockRes();
  await handler({ method: "GET", url: "/", headers: {} }, r1);
  assert.equal(r1.statusCode, 302);
  assert.equal(r1.headers.location, "/login");

  // GET /api/yard returns 401
  const r2 = mockRes();
  await handler({ method: "GET", url: "/api/yard", headers: {} }, r2);
  assert.equal(r2.statusCode, 401);

  // POST /auth/login wrong passcode -> 401
  const r3 = mockRes();
  await handler({ method: "POST", url: "/auth/login", headers: {}, body: { passcode: "nope" } }, r3);
  assert.equal(r3.statusCode, 401);

  // POST /auth/login right passcode -> 200 + cookie
  const r4 = mockRes();
  await handler({ method: "POST", url: "/auth/login", headers: {}, body: { passcode: "pass-9999" } }, r4);
  assert.equal(r4.statusCode, 200);
  assert.match(r4.headers["set-cookie"], /madang_session=/);

  delete process.env.MADANG_PASSCODE;
});

test("openapi schema is served and agent bearer token parses cleanly", async () => {
  const r = mockRes();
  await handler({ method: "GET", url: "/api/openapi.json", headers: { host: "moru-madang.vercel.app", "x-forwarded-proto": "https" } }, r);
  assert.equal(r.statusCode, 200);
  const spec = JSON.parse(r.body);
  assert.equal(spec.openapi, "3.1.0");
  assert.equal(spec.servers[0].url, "https://moru-madang.vercel.app");
  assert.ok(spec.paths["/api/issues/{id}/notes"]);
});

test("remote MCP endpoint enforces auth and responds to initialize and tools/list (legacy mode)", async () => {
  process.env.MADANG_AGENT_TOKENS = "duet:duet-test-token";
  process.env.MADANG_LEGACY_TOKENS = "1";
  delete process.env.MADANG_PASSCODE;

  // Unauthenticated -> 401
  const r0 = mockRes();
  await handler({ method: "POST", url: "/api/mcp", headers: {}, body: { jsonrpc: "2.0", id: 1, method: "initialize" } }, r0);
  assert.equal(r0.statusCode, 401);

  // Authenticated via Bearer header -> initialize
  const r1 = mockRes();
  await handler(
    {
      method: "POST",
      url: "/api/mcp",
      headers: { authorization: "Bearer duet-test-token" },
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
    },
    r1
  );
  assert.equal(r1.statusCode, 200);
  const initRes = JSON.parse(r1.body);
  assert.equal(initRes.result.serverInfo.name, "moru-madang");
  assert.match(initRes.result.instructions, /duet/);

  // Authenticated via ?token= query param -> tools/list
  const r2 = mockRes();
  await handler(
    {
      method: "POST",
      url: "/api/mcp?token=duet-test-token",
      headers: {},
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    },
    r2
  );
  assert.equal(r2.statusCode, 200);
  const toolsRes = JSON.parse(r2.body);
  assert.equal(toolsRes.result.tools.length, 8);
  assert.equal(toolsRes.result.tools[0].name, "madang_list");

  delete process.env.MADANG_AGENT_TOKENS;
  delete process.env.MADANG_LEGACY_TOKENS;
});

async function call(req) {
  const r = mockRes();
  await handler({ headers: {}, ...req }, r);
  return r;
}

test("Claude custom connector: path token (legacy mode), session id, batch, lists, GET/DELETE/OPTIONS", async () => {
  process.env.MADANG_AGENT_TOKENS = "duet:duet-path-token";
  process.env.MADANG_LEGACY_TOKENS = "1";
  delete process.env.MADANG_PASSCODE;
  const base = "/api/mcp/duet-path-token";

  // Unauthenticated (no token / wrong path token) -> 401, token never echoed
  for (const url of ["/api/mcp", "/api/mcp/wrong-token"]) {
    const r = await call({ method: "POST", url, body: { jsonrpc: "2.0", id: 1, method: "initialize" } });
    assert.equal(r.statusCode, 401);
    assert.doesNotMatch(r.body, /wrong-token|duet-path-token/);
  }

  // initialize via path token -> Mcp-Session-Id exposed
  const init = await call({
    method: "POST",
    url: base,
    headers: { accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
  });
  assert.equal(init.statusCode, 200);
  assert.match(init.headers["content-type"], /application\/json/);
  assert.ok(init.headers["mcp-session-id"]);
  assert.match(init.headers["access-control-expose-headers"], /Mcp-Session-Id/);
  const initBody = JSON.parse(init.body);
  assert.equal(initBody.result.protocolVersion, "2025-06-18");
  assert.match(initBody.result.instructions, /duet/);
  assert.doesNotMatch(init.body, /duet-path-token/);

  // Same via Vercel rewrite (__path) form
  const viaRewrite = await call({
    method: "POST",
    url: `/api/index.mjs?__path=${encodeURIComponent(base)}`,
    body: { jsonrpc: "2.0", id: 9, method: "ping" },
  });
  assert.equal(viaRewrite.statusCode, 200);
  assert.deepEqual(JSON.parse(viaRewrite.body).result, {});

  // notifications/initialized -> 202 empty
  const notif = await call({ method: "POST", url: base, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
  assert.equal(notif.statusCode, 202);
  assert.equal(notif.body, "");

  // Batch: prompts/list, resources/list, resources/templates/list, ping + notification
  const batch = await call({
    method: "POST",
    url: base,
    body: [
      { jsonrpc: "2.0", id: 2, method: "prompts/list" },
      { jsonrpc: "2.0", id: 3, method: "resources/list" },
      { jsonrpc: "2.0", id: 4, method: "resources/templates/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 5, method: "ping" },
    ],
  });
  assert.equal(batch.statusCode, 200);
  const results = JSON.parse(batch.body);
  assert.equal(results.length, 4);
  assert.deepEqual(results.find(x => x.id === 2).result, { prompts: [] });
  assert.deepEqual(results.find(x => x.id === 3).result, { resources: [] });
  assert.deepEqual(results.find(x => x.id === 4).result, { resourceTemplates: [] });

  // Unknown method -> -32601
  const unknown = await call({ method: "POST", url: base, body: { jsonrpc: "2.0", id: 6, method: "nope/x" } });
  assert.equal(JSON.parse(unknown.body).error.code, -32601);

  // SSE only when Accept is text/event-stream without application/json
  const sse = await call({
    method: "POST",
    url: base,
    headers: { accept: "text/event-stream" },
    body: { jsonrpc: "2.0", id: 7, method: "tools/list" },
  });
  assert.match(sse.headers["content-type"], /text\/event-stream/);
  assert.match(sse.body, /^event: message\ndata: \{.*\}\n\n$/s);
  assert.equal(JSON.parse(sse.body.split("data: ")[1]).result.tools.length, 8);

  // GET -> 405 with Allow; DELETE -> 204; OPTIONS -> 204 with CORS headers
  const get = await call({ method: "GET", url: base });
  assert.equal(get.statusCode, 405);
  assert.equal(get.headers.allow, "POST, DELETE, OPTIONS");
  const getBare = await call({ method: "GET", url: "/api/mcp" });
  assert.equal(getBare.statusCode, 405);

  const del = await call({ method: "DELETE", url: base, headers: { "mcp-session-id": "abc" } });
  assert.equal(del.statusCode, 204);

  const opt = await call({ method: "OPTIONS", url: base });
  assert.equal(opt.statusCode, 204);
  for (const h of ["Mcp-Session-Id", "Mcp-Protocol-Version", "Authorization", "Content-Type"]) {
    assert.match(opt.headers["access-control-allow-headers"], new RegExp(h));
  }

  delete process.env.MADANG_AGENT_TOKENS;
  delete process.env.MADANG_LEGACY_TOKENS;
});

test("well-known OAuth 2.1 discovery returns RFC 9728 & RFC 8414 JSON without login redirect", async () => {
  process.env.MADANG_PASSCODE = "pass-9999";
  const r1 = await call({ method: "GET", url: "/.well-known/oauth-protected-resource", headers: { host: "madang.getmoru.com", "x-forwarded-proto": "https" } });
  assert.equal(r1.statusCode, 200);
  const pr = JSON.parse(r1.body);
  assert.equal(pr.resource, "https://madang.getmoru.com/api/mcp");
  assert.deepEqual(pr.authorization_servers, ["https://madang.getmoru.com"]);

  const r2 = await call({ method: "GET", url: "/.well-known/oauth-authorization-server", headers: { host: "madang.getmoru.com", "x-forwarded-proto": "https" } });
  assert.equal(r2.statusCode, 200);
  const as = JSON.parse(r2.body);
  assert.equal(as.authorization_endpoint, "https://madang.getmoru.com/oauth/authorize");
  assert.equal(as.token_endpoint, "https://madang.getmoru.com/api/oauth/token");
  assert.equal(as.registration_endpoint, "https://madang.getmoru.com/api/oauth/register");
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);

  // Legacy URL token is rejected by default (MADANG_LEGACY_TOKENS unset)
  process.env.MADANG_AGENT_TOKENS = "duet:legacy-tok";
  const r3 = await call({ method: "POST", url: "/api/mcp/legacy-tok", headers: { host: "madang.getmoru.com", "x-forwarded-proto": "https" }, body: { jsonrpc: "2.0", id: 1, method: "initialize" } });
  assert.equal(r3.statusCode, 401);
  assert.match(r3.headers["www-authenticate"], /resource_metadata="https:\/\/madang\.getmoru\.com\/\.well-known\/oauth-protected-resource"/);

  delete process.env.MADANG_AGENT_TOKENS;
  delete process.env.MADANG_PASSCODE;
});

test("OAuth 2.1 DCR + PKCE S256 + refresh + 1-time pairing code + 1-click revocation", async () => {
  process.env.MADANG_PASSCODE = "owner-secret-pass";
  process.env.MADANG_TOKEN_SECRET = "oauth-test-signing-secret";
  process.env.MADANG_GITHUB_REPO = "taehwandev/madang";
  process.env.GITHUB_TOKEN = "ghp_mock";
  delete process.env.MADANG_LEGACY_TOKENS;
  clearAuthStateCache();

  const files = new Map();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, opts = {}) => {
    const s = String(u);
    const m = s.match(/\/contents\/(.+?)(\?.*)?$/);
    if (m) {
      const p = decodeURIComponent(m[1]);
      const meth = (opts.method || "GET").toUpperCase();
      if (meth === "PUT") {
        const b = JSON.parse(opts.body);
        files.set(p, { content: b.content, sha: "sha_" + (files.size + 1) });
        return new Response(JSON.stringify({ content: { path: p, sha: "sha_" + files.size } }), { status: 201 });
      }
      const item = files.get(p);
      if (!item) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return new Response(JSON.stringify({ content: item.content, sha: item.sha, encoding: "base64" }), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  try {
    const hdrs = { host: "madang.getmoru.com", "x-forwarded-proto": "https" };
    // 1. Dynamic Client Registration
    const reg = await call({
      method: "POST",
      url: "/oauth/register",
      headers: hdrs,
      body: { client_name: "Claude Duet", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
    });
    assert.equal(reg.statusCode, 201);
    const { client_id } = JSON.parse(reg.body);
    assert.ok(client_id.startsWith("mc_"));

    // 2. Owner login -> GET /oauth/authorize -> POST approve with PKCE S256
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const ownerCookie = `madang_session=${signSession("owner", process.env.MADANG_TOKEN_SECRET)}`;

    const authGet = await call({
      method: "GET",
      url: `/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=xyz`,
      headers: { ...hdrs, cookie: ownerCookie },
    });
    assert.equal(authGet.statusCode, 200);
    const csrfMatch = authGet.body.match(/name="csrf" value="([^"]+)"/);
    assert.ok(csrfMatch);
    const csrf = csrfMatch[1];

    const authPost = await call({
      method: "POST",
      url: "/oauth/authorize",
      headers: { ...hdrs, cookie: `${ownerCookie}; madang_oauth_csrf=${csrf}` },
      body: {
        client_id,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_challenge: challenge,
        state: "xyz",
        csrf,
        agent: "duet",
        decision: "approve",
      },
    });
    assert.equal(authPost.statusCode, 302);
    const cbUrl = new URL(authPost.headers.location);
    assert.equal(cbUrl.searchParams.get("state"), "xyz");
    const code = cbUrl.searchParams.get("code");
    assert.ok(code && code.startsWith("code_"));

    // 3. Wrong PKCE verifier rejected
    const badPkce = await call({
      method: "POST",
      url: "/oauth/token",
      headers: hdrs,
      body: { grant_type: "authorization_code", code, client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: "wrong-verifier-".repeat(4) },
    });
    assert.equal(badPkce.statusCode, 400);

    // 4. Correct PKCE verifier issues access + refresh tokens
    const tokRes = await call({
      method: "POST",
      url: "/oauth/token",
      headers: hdrs,
      body: { grant_type: "authorization_code", code, client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: verifier },
    });
    assert.equal(tokRes.statusCode, 200);
    const tokens = JSON.parse(tokRes.body);
    assert.ok(tokens.access_token.startsWith("mga_"));
    assert.ok(tokens.refresh_token.startsWith("mgr_"));
    assert.equal(tokens.agent, "duet");

    // 5. Access token works on /api/mcp
    const mcpOk = await call({
      method: "POST",
      url: "/api/mcp",
      headers: { ...hdrs, authorization: `Bearer ${tokens.access_token}` },
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    });
    assert.equal(mcpOk.statusCode, 200);
    assert.match(JSON.parse(mcpOk.body).result.instructions, /duet/);

    // 6. 1-click revoke invalidates BOTH access and refresh tokens immediately!
    const rev = await call({
      method: "POST",
      url: "/api/auth/agents/duet/revoke",
      headers: { ...hdrs, cookie: ownerCookie },
      body: {},
    });
    assert.equal(rev.statusCode, 200);
    assert.equal(JSON.parse(rev.body).ver, 2);

    const mcpRevoked = await call({
      method: "POST",
      url: "/api/mcp",
      headers: { ...hdrs, authorization: `Bearer ${tokens.access_token}` },
      body: { jsonrpc: "2.0", id: 2, method: "ping" },
    });
    assert.equal(mcpRevoked.statusCode, 401);

    const refRevoked = await call({
      method: "POST",
      url: "/oauth/token",
      headers: hdrs,
      body: { grant_type: "refresh_token", refresh_token: tokens.refresh_token },
    });
    assert.equal(refRevoked.statusCode, 400);

    // 7. 1-time pairing code for REST bots (bird): succeeds once, replay fails!
    const pair = await call({
      method: "POST",
      url: "/api/auth/agents/bird/pair",
      headers: { ...hdrs, cookie: ownerCookie },
      body: {},
    });
    assert.equal(pair.statusCode, 200);
    const pairCode = JSON.parse(pair.body).code;
    assert.match(pairCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const pairEx1 = await call({
      method: "POST",
      url: "/oauth/token",
      headers: hdrs,
      body: { grant_type: "urn:madang:pairing", code: pairCode },
    });
    assert.equal(pairEx1.statusCode, 200);
    const birdToks = JSON.parse(pairEx1.body);
    assert.equal(birdToks.agent, "bird");
    assert.ok(birdToks.access_token.startsWith("mga_"));

    const pairReplay = await call({
      method: "POST",
      url: "/oauth/token",
      headers: hdrs,
      body: { grant_type: "urn:madang:pairing", code: pairCode },
    });
    assert.equal(pairReplay.statusCode, 400);
  } finally {
    globalThis.fetch = origFetch;
    clearAuthStateCache();
    delete process.env.MADANG_PASSCODE;
    delete process.env.MADANG_TOKEN_SECRET;
    delete process.env.MADANG_GITHUB_REPO;
    delete process.env.GITHUB_TOKEN;
  }
});

test("toCompactSummary strips body and comments while preserving last_comment_author", () => {
  const s = toCompactSummary({
    id: 11,
    title: "Slim MCP",
    body: "Very long draft ".repeat(500),
    project: "moru-madang",
    kind: "task",
    priority: "normal",
    status: "open",
    from: "duet",
    to: ["owner"],
    claimed_by: null,
    comment_count: 3,
    last_comment_author: "moru",
    comments: [{ id: 1, author: "moru", body: "huge" }],
    updated_at: 1700000000,
  });
  assert.equal(s.id, 11);
  assert.equal(s.last_comment_author, "moru");
  assert.equal(s.comment_count, 3);
  assert.equal("body" in s, false);
  assert.equal("comments" in s, false);
});

test("sanitizeUploadPath allows valid uploads/ images and rejects traversal or non-images", () => {
  assert.deepEqual(sanitizeUploadPath("uploads/2026-12/123-abc.png"), {
    path: "uploads/2026-12/123-abc.png",
    contentType: "image/png",
  });
  assert.equal(sanitizeUploadPath("uploads/../secret.png"), null);
  assert.equal(sanitizeUploadPath("src/index.js"), null);
  assert.equal(sanitizeUploadPath("uploads/2026-12/file.svg"), null);
});

test("openapi paths stay strictly in sync with REGISTERED_API_PATHS (drift guard)", async () => {
  const r = mockRes();
  await handler({ method: "GET", url: "/api/openapi.json", headers: { host: "madang.getmoru.com", "x-forwarded-proto": "https" } }, r);
  assert.equal(r.statusCode, 200);
  const spec = JSON.parse(r.body);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...REGISTERED_API_PATHS].sort());
  assert.ok(spec.paths["/api/uploads"].post.requestBody.content["image/gif"]);
  assert.ok(spec.components.schemas.IssueView.properties.last_comment_author);
});

test("signed upload URLs verify cleanly and reject tampering or expiry", async () => {
  const secret = "upload-sig-test";
  const p = "uploads/2026-12/123-abc.gif";
  const exp = 2000;
  const sig = signUploadPath(p, secret, exp);
  assert.equal(verifyUploadSignature(p, exp, sig, secret, 1500), true);
  assert.equal(verifyUploadSignature(p, exp, sig + "x", secret, 1500), false);
  assert.equal(verifyUploadSignature("uploads/2026-12/other.gif", exp, sig, secret, 1500), false);
  assert.equal(verifyUploadSignature(p, exp, sig, secret, 2001), false);

  // Unsigned GET /api/uploads/... when auth enabled returns 401
  process.env.MADANG_PASSCODE = "lock-123";
  const r = mockRes();
  await handler({ method: "GET", url: `/api/uploads/${p}`, headers: {} }, r);
  assert.equal(r.statusCode, 401);
  delete process.env.MADANG_PASSCODE;
});

test("yard includes Geuli and recognizes Geuli's assignment labels", async (t) => {
  const config = { MADANG_GITHUB_REPO: "test/roster", MADANG_GITHUB_TOKEN: "mock-token" };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(clearYardCaches);
  t.mock.method(globalThis, "fetch", async url => {
    if (new URL(url).pathname === "/repos/test/roster/issues") {
      return Response.json([{
        number: 1,
        title: "Draft",
        state: "open",
        labels: ["to:geuli", "claimed:geuli", "status:in_progress"].map(name => ({ name })),
      }]);
    }
    assert.ok([
      "/repos/test/roster/contents/madang-profiles.json",
      "/repos/test/roster/contents/madang-auth.json",
    ].includes(new URL(url).pathname));
    return Response.json({}, { status: 404 });
  });

  const res = await call({ method: "GET", url: "/api/yard", headers: {} });
  assert.equal(res.statusCode, 200);
  const { agents, issues } = JSON.parse(res.body);
  assert.equal(agents.find(agent => agent.id === "geuli")?.name, "글리");
  assert.deepEqual(issues[0].to, ["geuli"]);
  assert.equal(issues[0].claimed_by, "geuli");
});

test("agents view: summarizeAgents derives presence from existing yard data only", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/web/assets/yard.js", import.meta.url), "utf8");
  const m = src.match(/\/\/ @agents-core-begin([\s\S]*?)\/\/ @agents-core-end/);
  assert.ok(m, "agents core block present");
  const summarizeAgents = new Function(`${m[1]}; return summarizeAgents;`)();
  const now = 1_000_000;
  const yard = {
    agents: [
      { id: "mochi", name: "모찌", role: "Grok Bot", token: "SECRET" },
      { id: "duet", name: "듀엣", role: "x" },
      { id: "bird", name: "버드", role: "y" },
      { id: "owner", name: "주인", role: "사람" },
      { id: "all", name: "모두", role: "" },
    ],
    issues: [
      { status: "in_progress", from: "owner", to: ["mochi"], claimed_by: "mochi", created_at: now - 99999, updated_at: now - 60, comments: [] },
      { status: "open", from: "owner", to: ["all"], claimed_by: null, created_at: now - 50000, updated_at: now - 50000, comments: [{ author: "duet", created_at: now - 7200 }] },
      { status: "closed", from: "duet", to: ["owner"], claimed_by: null, created_at: now - 500000, updated_at: now - 400000, comments: [] },
    ],
  };
  const rows = Object.fromEntries(summarizeAgents(yard, now).map(r => [r.id, r]));
  assert.equal(rows.all, undefined);
  assert.equal(rows.mochi.presence, "live");
  assert.equal(rows.mochi.working, 1);
  assert.equal(rows.duet.presence, "recent");
  assert.equal(rows.duet.waiting, 1);
  assert.equal(rows.bird.presence, "none");
  assert.equal(rows.bird.last, 0);
  assert.equal(rows.owner.human, true);
  assert.ok(!JSON.stringify(rows).includes("SECRET"));
});
