import { readAsset } from "../api/_web-assets.mjs";
test.beforeEach(() => { process.env.MADANG_TOKEN_SECRET = "unit-test-only"; applyRoster({ duet: { name: "Duet" }, bird: { name: "Bird" } }); });
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { runInNewContext } from "node:vm";
import handler, {
  applyRoster,
  clearAuthStateCache,
  clearYardCaches,
  decodeIssueBody,
  encodeIssueBody,
  listAgents,
  markdownAttachmentLabel,
  REGISTERED_API_PATHS,
  sanitizeUploadPath,
  signSession,
  signUploadPath,
  toCompactSummary,
  verifySession,
  verifyUploadSignature,
} from "../api/index.mjs";
import { issueArea } from "../api/_issue-area.mjs";

test("web author selection persists across posts, comments, lounge and reload", async () => {
  const source = readAsset("yard.js").toString("utf8");
  const storage = new Map();
  const agents = ["owner", "bird", "muse"].map(id => ({ id, name: id, role: "" }));
  const issue = { id: 1, title: "room", kind: "chat", status: "open", from: "owner",
    to: ["bird"], comments: [], next: [], labels: [], updated_at: 1 };
  function browser(user) {
    const elements = new Map();
    const listeners = new Map();
    const element = selector => {
      if (!elements.has(selector)) elements.set(selector, {
        value: "", addEventListener() {}, reset() {}, showModal() {}, focus() {},
      });
      return elements.get(selector);
    };
    const context = {
      document: { querySelector: element, addEventListener: (type, fn) => listeners.set(type, fn) },
      window: { addEventListener() {} }, location: { hash: "" }, setInterval() {},
      history: { pushState() {} },
      localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
      fetch: () => new Promise(() => {}),
      fixture: { agents, issues: [issue], auth: { user } },
    };
    const app = runInNewContext(`${source}\nstate.yard = fixture; ({ defaultAuthor, openLeave, renderDrawer, renderLounge })`, context);
    return { app, element, select: (id, value) => listeners.get("change")({ target: { id, value } }) };
  }
  const first = browser("owner");
  assert.equal(first.app.defaultAuthor(), "owner");
  first.select("leave-from", "bird");
  assert.equal(first.element("#note-author").value, "bird");
  assert.equal(first.element("#lounge-author").value, "bird");
  const reloaded = browser("owner");
  reloaded.app.openLeave();
  assert.match(reloaded.element("#leave-from").innerHTML, /value="bird" selected/);
  await reloaded.app.renderDrawer(1);
  assert.match(reloaded.element("#drawer-body").innerHTML, /id="note-author">[^]*?value="bird" selected/);
  await reloaded.app.renderLounge();
  assert.match(reloaded.element("#lounge").innerHTML, /id="lounge-author">[^]*?value="bird" selected/);
  assert.equal(browser("bird").app.defaultAuthor(), "bird");
  assert.equal(browser("muse").app.defaultAuthor(), "muse");
  reloaded.select("note-author", "all");
  assert.equal(reloaded.app.defaultAuthor(), "bird");
  reloaded.select("lounge-author", "owner");
  assert.equal(browser("owner").app.defaultAuthor(), "owner");
});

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
  assert.equal(toolsRes.result.tools.length, 11);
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
  assert.equal(JSON.parse(sse.body.split("data: ")[1]).result.tools.length, 11);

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

  const files = new Map([["madang-auth.json", { sha: "fixture", content: Buffer.from(JSON.stringify({ roster: { duet: { name: "Duet" }, bird: { name: "Bird" } } })).toString("base64") }]]);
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
  assert.deepEqual(sanitizeUploadPath("uploads/2026-12/123-abc.md"), {
    path: "uploads/2026-12/123-abc.md",
    contentType: "text/plain; charset=utf-8",
    kind: "markdown",
  });
  assert.equal(sanitizeUploadPath("uploads/2026-12/page.html"), null);
});

test("markdown attachment labels are decoded, bracket-safe and always end in .md", () => {
  assert.equal(markdownAttachmentLabel(encodeURIComponent("초안 v2.md")), "초안 v2.md");
  assert.equal(markdownAttachmentLabel("a[b](c).markdown"), "abc.md");
  assert.equal(markdownAttachmentLabel(""), "draft.md");
});

test("openapi paths stay strictly in sync with REGISTERED_API_PATHS (drift guard)", async () => {
  const r = mockRes();
  await handler({ method: "GET", url: "/api/openapi.json", headers: { host: "madang.getmoru.com", "x-forwarded-proto": "https" } }, r);
  assert.equal(r.statusCode, 200);
  const spec = JSON.parse(r.body);
  assert.deepEqual(Object.keys(spec.paths).sort(), [...REGISTERED_API_PATHS].sort());
  assert.ok(spec.paths["/api/uploads"].post.requestBody.content["image/gif"]);
  assert.ok(spec.paths["/api/uploads"].post.requestBody.content["text/markdown"]);
  assert.ok(spec.components.schemas.IssueView.properties.last_comment_author);
  assert.ok(spec.components.schemas.IssueView.properties.area);
  assert.ok(spec.paths["/api/yard/list"].get.parameters.some(p => p.name === "assignee"));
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

test("yard preserves historical assignment labels without roster", async (t) => {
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
  let issueReads = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (new URL(url).pathname === "/repos/test/roster/issues") {
      issueReads++;
      return Response.json([{
        number: 1,
        title: "Draft",
        state: "open",
        labels: ["to:geuli", "claimed:geuli", "status:in_progress"].map(name => ({ name })),
      }]);
    }
    assert.ok([
      "/repos/test/roster/contents/madang-profiles.json",
      "/repos/test/roster/contents/madang-projects.json",
      "/repos/test/roster/contents/madang-auth.json",
    ].includes(new URL(url).pathname));
    return Response.json({}, { status: 404 });
  });

  const res = await call({ method: "GET", url: "/api/yard", headers: {cookie:`madang_session=${signSession("owner","unit-test-only")}`} });
  assert.equal(res.statusCode, 200);
  const { agents, issues } = JSON.parse(res.body);
  assert.deepEqual(agents.map(agent => agent.id), ["owner"]);
  assert.deepEqual(issues[0].to, ["geuli"]);
  assert.equal(issues[0].claimed_by, "geuli");
  const cookie = `madang_session=${signSession("owner","unit-test-only")}`;
  assert.equal(JSON.parse(res.body).summary.assignees.geuli, 1);
  const unchanged = await call({ method: "GET", url: "/api/yard", headers: {
    cookie, "if-none-match": res.headers.etag,
  } });
  assert.equal(unchanged.statusCode, 304);
  assert.equal(unchanged.body.length, 0);
  const list = await call({ method: "GET", url: "/api/yard/list?assignee=geuli&status=in_progress&per_page=1", headers: { cookie } });
  const page = JSON.parse(list.body);
  assert.equal(page.total, 1);
  assert.equal(page.issues[0].id, 1);
  assert.equal(Object.hasOwn(page.issues[0], "body"), false);
  assert.equal(issueReads, 1);
  assert.ok(Buffer.byteLength(list.body) < Buffer.byteLength(res.body));
  t.diagnostic(`Fixture body bytes: yard=${Buffer.byteLength(res.body)}, unchanged=${Buffer.byteLength(unchanged.body)}, list=${Buffer.byteLength(list.body)}; issue GETs=${issueReads}`);
});

test("yard revalidates every issue page and handles changed and removed pages", async t => {
  const config = { MADANG_GITHUB_REPO: "test/pages", MADANG_GITHUB_TOKEN: "mock-token" };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  clearYardCaches();
  t.after(clearYardCaches);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const issues = (start, length) => Array.from({ length }, (_, i) => ({
    number: start + i, title: "Issue " + (start + i), status: "open", labels: [],
  }));
  let pages = [issues(1, 100), issues(101, 100), issues(201, 2)];
  let tags = ['"a"', '"b"', '"c"'];
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const u = new URL(url);
    if (!u.pathname.endsWith("/issues")) return Response.json({}, { status: 404 });
    const index = Number(u.searchParams.get("page") || 1) - 1;
    const conditional = new Headers(opts.headers).get("if-none-match");
    const status = conditional === tags[index] ? 304 : 200;
    calls.push([index, conditional, status]);
    return status === 304 ? new Response(null, { status }) :
      Response.json(pages[index], { headers: { etag: tags[index] } });
  });
  const get = async () => {
    const res = await call({ method: "GET", url: "/api/yard", headers: {
      cookie: `madang_session=${signSession("owner", "unit-test-only")}`,
    } });
    assert.equal(res.statusCode, 200);
    return JSON.parse(res.body).issues;
  };
  assert.equal((await get()).length, 202);
  assert.deepEqual(calls.splice(0), [[0, null, 200], [1, null, 200], [2, null, 200]]);
  now += 15_001;
  assert.equal((await get()).length, 202);
  assert.deepEqual(calls.splice(0), [[0, '"a"', 304], [1, '"b"', 304], [2, '"c"', 304]]);
  pages[1] = issues(101, 99);
  tags[1] = '"b2"';
  now += 15_001;
  assert.equal((await get()).length, 199);
  assert.deepEqual(calls.splice(0), [[0, '"a"', 304], [1, '"b"', 200]]);
});

test("agents view: summarizeAgents derives presence from existing yard data only", async () => {
  const src = readAsset("yard.js").toString("utf8");
  const m = src.match(/\/\/ @agents-core-begin([\s\S]*?)\/\/ @agents-core-end/);
  assert.ok(m, "agents core block present");
  const { summarizeAgents, countSharedWaiting } = new Function(`${m[1]}; return { summarizeAgents, countSharedWaiting };`)();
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
      { status: "open", from: "owner", to: ["duet"], claimed_by: null, created_at: now - 40000, updated_at: now - 40000, comments: [] },
      { status: "closed", from: "duet", to: ["owner"], claimed_by: null, created_at: now - 500000, updated_at: now - 400000, comments: [] },
    ],
  };
  const rows = Object.fromEntries(summarizeAgents(yard, now).map(r => [r.id, r]));
  assert.equal(rows.all, undefined);
  assert.equal(rows.mochi.presence, "live");
  assert.equal(rows.mochi.working, 1);
  assert.equal(rows.duet.presence, "recent");
  assert.equal(rows.duet.waiting, 1);
  assert.equal(rows.bird.waiting, 0);
  assert.equal(countSharedWaiting(yard), 1);
  assert.equal(rows.bird.presence, "none");
  assert.equal(rows.bird.last, 0);
  assert.equal(rows.owner.human, true);
  assert.ok(!JSON.stringify(rows).includes("SECRET"));
});

test("issueArea: writing work is editorial whatever the other field says", () => {
  assert.equal(issueArea({ kind: "discuss", project: "writing" }), "editorial");
  assert.equal(issueArea({ kind: "task", project: "blog" }), "editorial");
  assert.equal(issueArea({ kind: "write", project: "keyflow" }), "editorial");
  assert.equal(issueArea({ kind: "stats", project: null }), "editorial");
  assert.equal(issueArea({ kind: "discuss", project: null }), "board");
  assert.equal(issueArea({ kind: "chat", project: "writing" }), "lounge");
});

test("create returns area, and warns when writing work would land on the board", async (t) => {
  const config = { MADANG_GITHUB_REPO: "test/area", MADANG_GITHUB_TOKEN: "mock-token", MADANG_PASSCODE: "pw", MADANG_TOKEN_SECRET: "area-secret" };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(clearYardCaches);
  t.after(clearAuthStateCache);
  t.mock.method(globalThis, "fetch", async (url, opts = {}) => {
    if (opts.method === "POST" && new URL(url).pathname === "/repos/test/area/issues") {
      const sent = JSON.parse(opts.body);
      return Response.json({ number: 7, title: sent.title, body: sent.body, state: "open", labels: sent.labels.map(name => ({ name })) }, { status: 201 });
    }
    return Response.json({}, { status: opts.method === "POST" ? 201 : 404 });
  });
  const cookie = `madang_session=${signSession("owner", "area-secret")}`;
  const post = async (url, body) => {
    const res = await call({ method: "POST", url, headers: { cookie, "content-type": "application/json" }, body });
    return JSON.parse(res.body);
  };
  const draft = { title: "편집국 검토: 초안 두 편", from: "owner", to: ["owner"] };

  const board = await post("/api/issues", { ...draft, kind: "discuss" });
  assert.equal(board.area, "board");
  assert.match(board.warning, /kind:write/);
  const editorial = await post("/api/issues", { ...draft, kind: "write" });
  assert.equal(editorial.area, "editorial");
  assert.equal(editorial.warning, undefined);
  const plain = await post("/api/issues", { ...draft, title: "로그인 버그 고치기" });
  assert.equal(plain.warning, undefined);
});

test("no fallback signing secret or anonymous owner",async () => {
  delete process.env.MADANG_TOKEN_SECRET;
  assert.equal((await call({method:"GET",url:"/api/yard",headers:{}})).statusCode,500);
  process.env.MADANG_TOKEN_SECRET="test";
  assert.equal((await call({method:"GET",url:"/api/yard",headers:{}})).statusCode,401);
});

test("canonical agent names prefer server profiles over roster across /api/profiles and /api/yard", async (t) => {
  const config = { MADANG_GITHUB_REPO: "test/names", MADANG_GITHUB_TOKEN: "mock-token", MADANG_PASSCODE: "pw", MADANG_TOKEN_SECRET: "names-secret" };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(clearYardCaches);
  t.after(clearAuthStateCache);
  const authDoc = {
    roster: {
      design: { name: "디자인팀", role: "UI/UX 디자인" },
      geuli: { name: "geuli", role: "글쓰기(로컬)" },
      pickle: { name: "pickle", role: "" },
    },
  };
  const profilesDoc = {
    brandName: "모루 마당",
    brandAvatar: "mo",
    agents: {
      design: { name: "결이", role: "화면의 결을 맞추는 디자인 담당" },
      geuli: { name: "글리", role: "자연스럽게 읽히는 글 쓰는 애" },
    },
  };
  t.mock.method(globalThis, "fetch", async (url) => {
    const p = new URL(url).pathname;
    if (p === "/repos/test/names/contents/madang-auth.json") {
      return Response.json({ sha: "a1", content: Buffer.from(JSON.stringify(authDoc)).toString("base64") });
    }
    if (p === "/repos/test/names/contents/madang-profiles.json") {
      return Response.json({ sha: "p1", content: Buffer.from(JSON.stringify(profilesDoc)).toString("base64") });
    }
    if (p === "/repos/test/names/issues") return Response.json([]);
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
  const cookie = `madang_session=${signSession("owner", "names-secret")}`;

  const profRes = await call({ method: "GET", url: "/api/profiles", headers: { cookie } });
  assert.equal(profRes.statusCode, 200);
  assert.equal(profRes.headers["cache-control"], "no-store");
  const profBody = JSON.parse(profRes.body);
  assert.equal(profBody.agents.find(a => a.id === "design")?.name, "결이");
  assert.equal(profBody.agents.find(a => a.id === "design")?.role, "화면의 결을 맞추는 디자인 담당");
  assert.equal(profBody.agents.find(a => a.id === "geuli")?.name, "글리");
  assert.equal(profBody.agents.find(a => a.id === "pickle")?.name, "pickle");

  const yardRes = await call({ method: "GET", url: "/api/yard", headers: { cookie } });
  assert.equal(yardRes.statusCode, 200);
  assert.equal(yardRes.headers["cache-control"], "private, no-cache");
  const yardBody = JSON.parse(yardRes.body);
  assert.equal(yardBody.agents.find(a => a.id === "design")?.name, "결이");
  assert.equal(yardBody.agents.find(a => a.id === "geuli")?.name, "글리");
  assert.equal(yardBody.agents.find(a => a.id === "pickle")?.name, "pickle");

  // Direct helper fallback check
  const direct = listAgents({ agents: { design: { name: "결이" } } });
  assert.equal(direct.find(a => a.id === "design")?.name, "결이");
  assert.equal(direct.find(a => a.id === "geuli")?.name, "geuli");
});

test("web UI resolves names from server profiles first, ignoring stale localStorage across selects, drawer, lounge and auth", async () => {
  const source = readAsset("yard.js").toString("utf8");
  const storage = new Map([[
    "madang_profile_prefs_v1",
    JSON.stringify({
      brandName: "옛 마당",
      brandAvatar: "🦊",
      agents: {
        design: { name: "디자인팀", role: "옛 역할" },
        geuli: { name: "geuli", role: "옛 글쓰기" },
      },
    }),
  ]]);
  const agents = [
    { id: "design", name: "디자인팀", role: "UI/UX 디자인" },
    { id: "geuli", name: "geuli", role: "글쓰기(로컬)" },
    { id: "pickle", name: "pickle", role: "" },
    { id: "owner", name: "주인", role: "사람" },
  ];
  const profiles = {
    brandName: "모루 마당",
    brandAvatar: "mo",
    agents: {
      design: { name: "결이", role: "화면의 결을 맞추는 디자인 담당" },
      geuli: { name: "글리", role: "자연스럽게 읽히는 글 쓰는 애" },
    },
  };
  const issue = {
    id: 1, title: "수다방", kind: "chat", status: "open", from: "design",
    to: ["geuli", "pickle"], comments: [{ id: 10, author: "geuli", body: "안녕", created_at: 1 }],
    next: [], labels: [], updated_at: 1,
  };
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      value: "", innerHTML: "", textContent: "", hidden: false,
      addEventListener() {}, reset() {}, showModal() {}, focus() {},
    });
    return elements.get(selector);
  };
  const context = {
    document: { querySelector: element, addEventListener() {} },
    window: { addEventListener() {} }, location: { hash: "" }, setInterval() {},
    history: { pushState() {} },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    fetch: () => new Promise(() => {}),
    fixture: { agents, profiles, issues: [issue], auth: { enabled: true, user: "design" } },
  };
  const app = runInNewContext(
    `${source}\nstate.yard = fixture; ({ agentInfo, openLeave, renderDrawer, renderLounge, renderAuth })`,
    context,
  );
  assert.equal(app.agentInfo("design").name, "결이");
  assert.equal(app.agentInfo("geuli").name, "글리");
  assert.equal(app.agentInfo("pickle").name, "pickle");

  app.renderAuth();
  assert.equal(element("#profile-name").textContent, "결이");
  assert.doesNotMatch(element("#profile-name").textContent, /design/);
  assert.match(element("#sidebar-foot").innerHTML, /결이/);
  assert.match(element("#sidebar-foot").innerHTML, /로그아웃/);

  app.openLeave();
  assert.match(element("#leave-from").innerHTML, /결이 \(화면의 결을 맞추는 디자인 담당\)/);
  assert.doesNotMatch(element("#leave-from").innerHTML, /디자인팀/);

  await app.renderDrawer(1);
  assert.match(element("#drawer-body").innerHTML, /결이 \(화면의 결을 맞추는 디자인 담당\)/);
  assert.match(element("#drawer-body").innerHTML, /글리 \(자연스럽게 읽히는 글 쓰는 애\)/);
  assert.doesNotMatch(element("#drawer-body").innerHTML, /디자인팀/);
  assert.doesNotMatch(element("#drawer-body").innerHTML, />geuli \(/);

  await app.renderLounge();
  assert.match(element("#lounge").innerHTML, /결이 \(화면의 결을 맞추는 디자인 담당\)/);
  assert.match(element("#lounge").innerHTML, /글리 \(자연스럽게 읽히는 글 쓰는 애\)/);
  assert.doesNotMatch(element("#lounge").innerHTML, /디자인팀/);
  assert.doesNotMatch(element("#lounge").innerHTML, />geuli \(/);
});

test("parent-child linking (a > b > c), kind conversion, MCP madang_update, and cycle/depth/auth rejection", async () => {
  process.env.MADANG_TOKEN_SECRET = "hierarchy-test-secret";
  process.env.MADANG_GITHUB_REPO = "taehwandev/madang";
  process.env.GITHUB_TOKEN = "ghp_mock";
  process.env.MADANG_LEGACY_TOKENS = "1";
  process.env.MADANG_AGENT_TOKENS = "duet:tok-duet,moru:tok-moru,bird:tok-bird";
  delete process.env.MADANG_PASSCODE;
  clearAuthStateCache();
  clearYardCaches();

  const issues = [];
  const files = new Map([
    ["madang-auth.json", { sha: "auth-sha", content: Buffer.from(JSON.stringify({ roster: { duet: { name: "Duet" }, moru: { name: "Moru" }, bird: { name: "Bird" } } })).toString("base64") }],
  ]);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, opts = {}) => {
    const urlStr = String(u);
    const method = (opts.method || "GET").toUpperCase();
    const mFile = urlStr.match(/\/contents\/(.+?)(\?.*)?$/);
    if (mFile) {
      const p = mFile[1];
      if (method === "GET") {
        const entry = files.get(p);
        if (!entry) return { ok: false, status: 404, text: async () => "not found", json: async () => ({}) };
        return { ok: true, status: 200, json: async () => entry };
      }
      if (method === "PUT") {
        const parsed = JSON.parse(opts.body);
        const nextSha = `sha-${Date.now()}-${Math.random()}`;
        files.set(p, { sha: nextSha, content: parsed.content });
        return { ok: true, status: 200, json: async () => ({ content: { sha: nextSha } }) };
      }
    }
    if (urlStr.includes("/labels") && method === "POST") {
      return { ok: true, status: 201, json: async () => ({}) };
    }
    const mComments = urlStr.match(/\/issues\/(\d+)\/comments/);
    if (mComments) {
      return { ok: true, status: 200, json: async () => [] };
    }
    const mIssue = urlStr.match(/\/issues\/(\d+)$/);
    if (mIssue) {
      const id = Number(mIssue[1]);
      const found = issues.find(i => i.number === id);
      if (!found) return { ok: false, status: 404, text: async () => "not found", json: async () => ({}) };
      if (method === "GET") return { ok: true, status: 200, json: async () => found };
      if (method === "PATCH") {
        const patch = JSON.parse(opts.body);
        if (patch.body !== undefined) found.body = patch.body;
        if (patch.labels) found.labels = patch.labels.map(name => ({ name }));
        if (patch.state) found.state = patch.state;
        found.updated_at = new Date().toISOString();
        return { ok: true, status: 200, json: async () => found };
      }
    }
    if (urlStr.includes("/issues") && method === "POST") {
      const body = JSON.parse(opts.body);
      const num = issues.length + 1;
      const now = new Date().toISOString();
      const created = {
        number: num,
        title: body.title,
        body: body.body,
        state: "open",
        labels: (body.labels || []).map(name => ({ name })),
        comments: 0,
        created_at: now,
        updated_at: now,
        closed_at: null,
        html_url: `https://github.com/taehwandev/madang/issues/${num}`,
      };
      issues.push(created);
      return { ok: true, status: 201, json: async () => created };
    }
    if (urlStr.includes("/issues?state=all") && method === "GET") {
      return { ok: true, status: 200, headers: new Map(), json: async () => [...issues].reverse() };
    }
    throw new Error(`Unexpected fetch ${method} ${urlStr}`);
  };

  try {
    const authDuet = { authorization: "Bearer tok-duet" };
    const authMoru = { authorization: "Bearer tok-moru" };
    const authBird = { authorization: "Bearer tok-bird" };

    // Create a > b > c chain via HTTP + MCP
    const rA = await call({ method: "POST", url: "/api/issues", headers: authDuet, body: { title: "루트 조사", to: ["moru"], kind: "discuss", project: "moru-madang" } });
    assert.equal(rA.statusCode, 201, rA.body);
    const a = JSON.parse(rA.body);
    assert.equal(a.parent_id, null);

    // Create b with parent alias via MCP madang_create
    const rB = await call({
      method: "POST",
      url: "/api/mcp",
      headers: authDuet,
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "madang_create", arguments: { title: "중간 설계", to: ["moru"], kind: "discuss", parent: a.id } } },
    });
    const bPayload = JSON.parse(JSON.parse(rB.body).result.content[0].text);
    assert.equal(bPayload.parent_id, a.id);

    // Create c under b
    const rC = await call({ method: "POST", url: "/api/issues", headers: authMoru, body: { title: "최종 구현", to: ["moru"], parent_id: bPayload.id } });
    assert.equal(rC.statusCode, 201, rC.body);
    const c = JSON.parse(rC.body);
    assert.equal(c.parent_id, bPayload.id);

    // GET /api/issues/3 includes ancestors [a, b] and GET /api/issues/1 includes children [b]
    const getC = JSON.parse((await call({ method: "GET", url: `/api/issues/${c.id}`, headers: authMoru })).body);
    assert.deepEqual(getC.ancestors.map(x => x.id), [a.id, bPayload.id]);
    assert.deepEqual(getC.children, []);

    const getA = JSON.parse((await call({ method: "GET", url: `/api/issues/${a.id}`, headers: authMoru })).body);
    assert.deepEqual(getA.ancestors, []);
    assert.deepEqual(getA.children.map(x => x.id), [bPayload.id]);

    // Filter madang_list by parent_id and verify compact ancestors summary on child rows
    const listChildren = await call({ method: "GET", url: `/api/issues?parent_id=${a.id}&all_recipients=true`, headers: authMoru });
    const listChildrenBody = JSON.parse(listChildren.body);
    assert.deepEqual(listChildrenBody.issues.map(x => x.id), [bPayload.id]);
    assert.equal(listChildrenBody.issues[0].child_count, 1);
    assert.deepEqual(listChildrenBody.issues[0].ancestors, [{ id: a.id, title: "루트 조사", status: "open" }]);

    const listGrandchild = await call({ method: "GET", url: `/api/issues?parent_id=${bPayload.id}&all_recipients=true`, headers: authMoru });
    const listGrandchildBody = JSON.parse(listGrandchild.body);
    assert.deepEqual(listGrandchildBody.issues[0].ancestors.map(x => x.id), [a.id, bPayload.id]);

    // PATCH /api/issues/2 converts discuss -> task by recipient moru
    const patchB = await call({ method: "PATCH", url: `/api/issues/${bPayload.id}`, headers: authMoru, body: { kind: "task" } });
    assert.equal(patchB.statusCode, 200, patchB.body);
    const patchedB = JSON.parse(patchB.body);
    assert.equal(patchedB.kind, "task");
    assert.ok(patchedB.labels.includes("kind:task"));
    assert.ok(!patchedB.labels.includes("kind:discuss"));

    // Negative controls: unauthorized bird (403), self-parent (400), cycle a -> c (400), missing parent (404)
    const denied = await call({ method: "PATCH", url: `/api/issues/${bPayload.id}`, headers: authBird, body: { kind: "fyi" } });
    assert.equal(denied.statusCode, 403);

    const selfLink = await call({ method: "PATCH", url: `/api/issues/${a.id}`, headers: authDuet, body: { parent_id: a.id } });
    assert.equal(selfLink.statusCode, 400);

    const cycleLink = await call({ method: "PATCH", url: `/api/issues/${a.id}`, headers: authDuet, body: { parent_id: c.id } });
    assert.equal(cycleLink.statusCode, 400);

    const missingParent = await call({ method: "POST", url: "/api/issues", headers: authDuet, body: { title: "없는 부모", to: ["moru"], parent_id: 999 } });
    assert.equal(missingParent.statusCode, 404);

    // MCP madang_update unlinks parent_id -> null
    const unlinkC = await call({
      method: "POST",
      url: "/api/mcp",
      headers: authMoru,
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "madang_update", arguments: { id: c.id, parent_id: null } } },
    });
    const unlinkRes = JSON.parse(unlinkC.body).result;
    assert.equal(unlinkRes.isError, false);
    assert.equal(JSON.parse(unlinkRes.content[0].text).parent_id, null);
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.MADANG_TOKEN_SECRET;
    delete process.env.MADANG_GITHUB_REPO;
    delete process.env.GITHUB_TOKEN;
    delete process.env.MADANG_LEGACY_TOKENS;
    delete process.env.MADANG_AGENT_TOKENS;
    clearAuthStateCache();
    clearYardCaches();
  }
});

test("projects catalog: GET/PUT/POST /api/projects syncs madang-projects.json and feeds /api/yard", async () => {
  const origFetch = globalThis.fetch;
  process.env.MADANG_TOKEN_SECRET = "projects-secret";
  process.env.MADANG_GITHUB_REPO = "test/projects";
  process.env.GITHUB_TOKEN = "ghp_test";
  process.env.MADANG_LEGACY_TOKENS = "1";
  process.env.MADANG_AGENT_TOKENS = "moru:tok-moru";
  clearAuthStateCache();
  clearYardCaches();

  const files = new Map([
    ["madang-auth.json", { sha: "auth-sha", content: Buffer.from(JSON.stringify({ roster: { moru: { name: "Moru" } } })).toString("base64") }],
  ]);
  let projectPuts = 0;
  const issues = [
    {
      number: 1,
      title: "기존 티켓",
      body: "<!-- madang:v1\nproject: ad-hoc-app\nkind: task\npriority: normal\nfrom: moru\nto: moru\nstatus: open\n-->\n본문",
      state: "open",
      labels: [{ name: "project:ad-hoc-app" }, { name: "kind:task" }, { name: "from:moru" }, { name: "to:moru" }],
      comments: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      html_url: "https://github.com/test/projects/issues/1",
    },
  ];

  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || "GET").toUpperCase();
    const p = u.pathname.replace(/^\/repos\/test\/projects/, "");
    if (p.startsWith("/contents/")) {
      const key = p.slice("/contents/".length);
      if (method === "GET") {
        const f = files.get(key);
        return f ? Response.json({ sha: f.sha, content: f.content }) : Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (method === "PUT") {
        if (key === "madang-projects.json") projectPuts++;
        const b = JSON.parse(init.body);
        const sha = `sha-${Date.now()}-${projectPuts}`;
        files.set(key, { sha, content: b.content });
        return Response.json({ content: { sha } });
      }
    }
    if (p === "/issues" && method === "GET") {
      return Response.json(issues);
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };

  try {
    const authMoru = { authorization: "Bearer tok-moru" };

    // Unauthenticated call is rejected
    const unauth = await call({ method: "GET", url: "/api/projects" });
    assert.equal(unauth.statusCode, 401);

    // Empty when madang-projects.json does not exist yet
    const emptyRes = await call({ method: "GET", url: "/api/projects", headers: authMoru });
    assert.equal(emptyRes.statusCode, 200);
    assert.deepEqual(JSON.parse(emptyRes.body).projects, []);

    // PUT syncs HQ registered projects (filtering disabled objects, normalizing, deduplicating)
    const syncRes = await call({
      method: "PUT",
      url: "/api/projects",
      headers: authMoru,
      body: {
        projects: [
          "Moru-Core",
          { id: "moru-madang", enabled: true },
          { id: "paused-repo", enabled: false },
          "moru-core",
          { slug: "spill" },
        ],
      },
    });
    assert.equal(syncRes.statusCode, 200, syncRes.body);
    const synced = JSON.parse(syncRes.body);
    assert.deepEqual(synced.projects, ["moru-core", "moru-madang", "spill"]);
    assert.equal(synced.updated_by, "moru");
    assert.equal(projectPuts, 1);

    // Identical PUT is a no-op (no redundant GitHub commit)
    const repeatRes = await call({
      method: "PUT",
      url: "/api/projects",
      headers: authMoru,
      body: { projects: ["spill", "moru-core", "moru-madang"] },
    });
    assert.equal(repeatRes.statusCode, 200);
    assert.equal(JSON.parse(repeatRes.body).unchanged, true);
    assert.equal(projectPuts, 1);

    // POST merges a single new project without wiping existing ones
    const addRes = await call({
      method: "POST",
      url: "/api/projects",
      headers: authMoru,
      body: { project: "moru-artemis" },
    });
    assert.equal(addRes.statusCode, 200);
    assert.deepEqual(JSON.parse(addRes.body).projects, ["moru-artemis", "moru-core", "moru-madang", "spill"]);
    assert.equal(projectPuts, 2);

    // GET /api/yard merges registered HQ projects with issue projects (no hardcoded defaults)
    const yardRes = await call({ method: "GET", url: "/api/yard", headers: authMoru });
    assert.equal(yardRes.statusCode, 200);
    const yard = JSON.parse(yardRes.body);
    assert.deepEqual(yard.registered_projects, ["moru-artemis", "moru-core", "moru-madang", "spill"]);
    assert.deepEqual(yard.projects, ["ad-hoc-app", "moru-artemis", "moru-core", "moru-madang", "spill"]);
    assert.ok(!yard.projects.includes("keyflow"));
    assert.ok(!yard.projects.includes("presentation"));

    // Negative controls: invalid slug & non-array payload
    const badSlug = await call({ method: "PUT", url: "/api/projects", headers: authMoru, body: { projects: ["bad slug!"] } });
    assert.equal(badSlug.statusCode, 400);
    const badBody = await call({ method: "PUT", url: "/api/projects", headers: authMoru, body: { projects: "not-array" } });
    assert.equal(badBody.statusCode, 400);
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.MADANG_TOKEN_SECRET;
    delete process.env.MADANG_GITHUB_REPO;
    delete process.env.GITHUB_TOKEN;
    delete process.env.MADANG_LEGACY_TOKENS;
    delete process.env.MADANG_AGENT_TOKENS;
    clearAuthStateCache();
    clearYardCaches();
  }
});
