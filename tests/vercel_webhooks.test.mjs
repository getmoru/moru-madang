import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import handler, { clearAuthStateCache, clearYardCaches } from "../api/index.mjs";
import {
  buildWebhookPayload,
  matchingWebhookTargets,
  parseWebhookConfig,
  resetWebhookConfigLog,
  signWebhookBody,
} from "../api/_webhooks.mjs";

const REPO = "test/hooks";
const SECRET = "webhook-signing-secret";
const AUTH = "Bearer grok-webhook-key";

function mockRes() {
  const headers = {};
  let body = "";
  const pending = [];
  return {
    statusCode: 200,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk = "") { body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk); },
    waitUntil(promise) { pending.push(promise); },
    get headers() { return headers; },
    get body() { return body; },
    get pending() { return pending; },
  };
}

function authFile() {
  return {
    sha: "auth-sha",
    content: Buffer.from(JSON.stringify({
      roster: {
        mochi: { name: "Mochi" },
        duet: { name: "Duet" },
        moru: { name: "Moru" },
      },
    })).toString("base64"),
  };
}

function installGitHub(t, { webhook } = {}) {
  const issues = [];
  const comments = new Map();
  const files = new Map([["madang-auth.json", authFile()]]);
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (input, opts = {}) => {
    const url = String(input);
    const method = (opts.method || "GET").toUpperCase();
    if (!url.startsWith("https://api.github.com/")) {
      calls.push({ url, method, headers: opts.headers || {}, body: opts.body, signal: opts.signal });
      if (webhook) return webhook(input, opts, calls);
      return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
    }
    const path = url.slice(`https://api.github.com/repos/${REPO}`.length);
    const file = path.match(/^\/contents\/(.+?)(?:\?.*)?$/);
    if (file) {
      const key = decodeURIComponent(file[1]);
      if (method === "GET") {
        const entry = files.get(key);
        if (!entry) return { ok: false, status: 404, text: async () => "missing", json: async () => ({}) };
        return { ok: true, status: 200, json: async () => entry };
      }
      if (method === "PUT") {
        const parsed = JSON.parse(opts.body);
        const sha = `sha-${files.size}-${Math.random()}`;
        files.set(key, { sha, content: parsed.content });
        return { ok: true, status: 200, json: async () => ({ content: { sha } }) };
      }
    }
    if (path.startsWith("/labels") && method === "POST") {
      return { ok: true, status: 201, json: async () => ({}) };
    }
    const commentPost = path.match(/^\/issues\/(\d+)\/comments$/);
    if (commentPost && method === "POST") {
      const id = Number(commentPost[1]);
      const list = comments.get(id) || [];
      const created = {
        id: 1000 + list.length + 1,
        body: JSON.parse(opts.body).body,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        user: { login: "bot" },
      };
      list.push(created);
      comments.set(id, list);
      const issue = issues.find(item => item.number === id);
      if (issue) issue.comments = list.length;
      return { ok: true, status: 201, json: async () => created };
    }
    const commentList = path.match(/^\/issues\/(\d+)\/comments/);
    if (commentList && method === "GET") {
      return { ok: true, status: 200, json: async () => comments.get(Number(commentList[1])) || [] };
    }
    const one = path.match(/^\/issues\/(\d+)$/);
    if (one) {
      const found = issues.find(item => item.number === Number(one[1]));
      if (!found) return { ok: false, status: 404, text: async () => "missing", json: async () => ({}) };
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
    if (path.startsWith("/issues?") && method === "GET") {
      return { ok: true, status: 200, headers: new Map(), json: async () => [...issues].reverse() };
    }
    if (path === "/issues" && method === "POST") {
      const body = JSON.parse(opts.body);
      const now = new Date().toISOString();
      const created = {
        number: issues.length + 1,
        title: body.title,
        body: body.body,
        state: "open",
        labels: (body.labels || []).map(name => ({ name })),
        comments: 0,
        created_at: now,
        updated_at: now,
        closed_at: null,
        html_url: `https://github.com/${REPO}/issues/${issues.length + 1}`,
      };
      issues.push(created);
      return { ok: true, status: 201, json: async () => created };
    }
    throw new Error(`Unexpected GitHub fetch ${method} ${url}`);
  };
  t.after(() => { globalThis.fetch = orig; });
  return { issues, comments, calls };
}

async function withEnv(t, extra = {}) {
  const keys = [
    "MADANG_TOKEN_SECRET", "MADANG_GITHUB_REPO", "GITHUB_TOKEN", "MADANG_LEGACY_TOKENS",
    "MADANG_AGENT_TOKENS", "MADANG_WEBHOOKS", "MADANG_WEBHOOK_TIMEOUT_MS", "MADANG_PASSCODE",
  ];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.MADANG_TOKEN_SECRET = "webhook-test-secret";
  process.env.MADANG_GITHUB_REPO = REPO;
  process.env.GITHUB_TOKEN = "ghp_test";
  process.env.MADANG_LEGACY_TOKENS = "1";
  process.env.MADANG_AGENT_TOKENS = "mochi:tok-mochi,duet:tok-duet,moru:tok-moru";
  delete process.env.MADANG_PASSCODE;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearAuthStateCache();
  clearYardCaches();
  resetWebhookConfigLog();
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearAuthStateCache();
    clearYardCaches();
    resetWebhookConfigLog();
  });
}

async function call(req, res = mockRes()) {
  await handler({ headers: {}, ...req }, res);
  return res;
}

function webhooksEnv(targets) {
  return { MADANG_WEBHOOKS: JSON.stringify(targets) };
}

describe("agent webhooks", { concurrency: 1 }, () => {
test("webhook config accepts an array or agent map and drops unsafe targets", () => {
  const array = parseWebhookConfig(JSON.stringify([
    { agent: "mochi", url: "https://hooks.example/mochi", authorization: AUTH, secret: SECRET },
    { agent: "bad id", url: "https://hooks.example/bad" },
    { agent: "duet", url: "http://example.com/insecure" },
    { agent: "moru", url: "https://user:pass@hooks.example/moru" },
  ]));
  assert.equal(array.length, 1);
  assert.equal(array[0].agent, "mochi");
  assert.deepEqual(array[0].events, ["issue.created", "note.created"]);

  const mapped = parseWebhookConfig(JSON.stringify({
    duet: "https://hooks.example/duet",
    moru: { url: "http://127.0.0.1:8787/hook", events: ["note.created"] },
  }));
  assert.deepEqual(mapped.map(item => item.agent).sort(), ["duet", "moru"]);
  assert.deepEqual(mapped.find(item => item.agent === "moru").events, ["note.created"]);
});

test("webhook matching covers recipients, all, claimant, self-post, auto status, and finished tickets", () => {
  const targets = parseWebhookConfig(JSON.stringify([
    { agent: "mochi", url: "https://hooks.example/mochi" },
    { agent: "duet", url: "https://hooks.example/duet" },
    { agent: "moru", url: "https://hooks.example/moru", events: ["note.created"] },
  ]));
  const issue = { to: ["mochi"], claimed_by: null, status: "open" };
  assert.deepEqual(
    matchingWebhookTargets(targets, { event: "issue.created", issue, actor: "duet" }).map(t => t.agent),
    ["mochi"],
  );
  assert.deepEqual(
    matchingWebhookTargets(targets, { event: "issue.created", issue: { ...issue, to: ["all"] }, actor: "mochi" }).map(t => t.agent).sort(),
    ["duet"],
  );
  assert.deepEqual(
    matchingWebhookTargets(targets, { event: "note.created", issue, actor: "mochi", noteBody: "mine" }),
    [],
  );
  assert.deepEqual(
    matchingWebhookTargets(targets, {
      event: "note.created",
      issue: { to: ["duet"], claimed_by: "mochi", status: "in_progress" },
      actor: "duet",
      noteBody: "please look",
    }).map(t => t.agent),
    ["mochi"],
  );
  assert.deepEqual(
    matchingWebhookTargets(targets, {
      event: "note.created", issue, actor: "duet", noteBody: "<!-- madang-auto: status -->\n진행 시작",
    }),
    [],
  );
  assert.deepEqual(
    matchingWebhookTargets(targets, {
      event: "note.created",
      issue: { ...issue, status: "closed" },
      actor: "duet",
      noteBody: "follow up",
    }),
    [],
  );
  assert.deepEqual(
    matchingWebhookTargets(targets, {
      event: "note.created",
      issue: { to: ["moru"], claimed_by: null, status: "open" },
      actor: "duet",
      noteBody: "note only",
    }).map(t => t.agent),
    ["moru"],
  );
});

test("webhook payload stays bounded and HMAC uses the Stripe-style header", () => {
  const payload = buildWebhookPayload({
    event: "note.created",
    actor: "duet",
    noteId: 44,
    noteBody: "hello ".repeat(200),
    repo: REPO,
    issue: {
      id: 7, title: "Ship it", body: "issue body", to: ["mochi"], kind: "task",
      project: "madang", status: "open", html_url: null,
    },
    now: new Date("2026-12-21T00:00:00.000Z"),
  });
  assert.deepEqual(Object.keys(payload), [
    "event", "timestamp", "issue_id", "title", "from", "to", "kind", "project", "status", "url", "excerpt", "note_id",
  ]);
  assert.equal(payload.url, `https://github.com/${REPO}/issues/7`);
  assert.equal(payload.from, "duet");
  assert.equal(payload.note_id, 44);
  assert.ok(payload.excerpt.length <= 501);
  assert.ok(payload.excerpt.endsWith("…"));
  const raw = JSON.stringify(payload);
  const header = signWebhookBody(SECRET, raw, 1700000000);
  const expected = crypto.createHmac("sha256", SECRET).update(`1700000000.${raw}`).digest("hex");
  assert.equal(header, `t=1700000000,v1=${expected}`);
});

test("REST and MCP writes notify matching agents and ignore webhook failure", async t => {
  await withEnv(t, webhooksEnv([
    { agent: "mochi", url: "https://hooks.example/mochi", authorization: AUTH, secret: SECRET },
    { agent: "duet", url: "https://hooks.example/duet" },
  ]));
  const errors = [];
  t.mock.method(console, "error", (...args) => { errors.push(args.join(" ")); });
  const github = installGitHub(t, {
    webhook: async (url) => {
      if (String(url).includes("/mochi")) return { ok: false, status: 503, json: async () => ({}), text: async () => "no" };
      return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
    },
  });

  const created = await call({
    method: "POST",
    url: "/api/issues",
    headers: { authorization: "Bearer tok-duet" },
    body: { title: "Webhook wake", to: ["mochi", "duet"], body: "Please review the board change.", kind: "task", project: "madang" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const issue = JSON.parse(created.body);
  assert.equal(github.calls.length, 1);
  assert.equal(github.calls[0].url, "https://hooks.example/mochi");
  const sent = github.calls[0];
  assert.equal(sent.headers.Authorization, AUTH);
  const payload = JSON.parse(sent.body);
  assert.equal(payload.event, "issue.created");
  assert.equal(payload.issue_id, issue.id);
  assert.equal(payload.title, "Webhook wake");
  assert.equal(payload.from, "duet");
  assert.deepEqual(payload.to, ["mochi", "duet"]);
  assert.equal(payload.kind, "task");
  assert.equal(payload.project, "madang");
  assert.equal(payload.status, "open");
  assert.equal(payload.url, issue.html_url);
  assert.equal(payload.excerpt, "Please review the board change.");
  assert.match(payload.timestamp, /^\d{4}-\d{2}-\d{2}T/);
  const signature = sent.headers["X-Madang-Signature"];
  const stamp = signature.match(/^t=(\d+),v1=([a-f0-9]+)$/);
  assert.ok(stamp);
  assert.equal(stamp[2], crypto.createHmac("sha256", SECRET).update(`${stamp[1]}.${sent.body}`).digest("hex"));
  assert.equal(errors.some(line => line.includes(AUTH) || line.includes(SECRET)), false);
  assert.equal(errors.some(line => line.includes("agent=mochi") && line.includes("status=503")), true);

  github.calls.length = 0;
  const self = await call({
    method: "POST",
    url: "/api/issues",
    headers: { authorization: "Bearer tok-mochi" },
    body: { title: "Own note", to: ["mochi"], body: "self" },
  });
  assert.equal(self.statusCode, 201, self.body);
  assert.equal(github.calls.length, 0);

  github.calls.length = 0;
  const broadcast = await call({
    method: "POST",
    url: "/api/mcp",
    headers: { authorization: "Bearer tok-moru" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "madang_create", arguments: { title: "All hands", to: ["all"], body: "standup" } } },
  });
  assert.equal(broadcast.statusCode, 200, broadcast.body);
  assert.deepEqual(github.calls.map(item => item.url).sort(), [
    "https://hooks.example/duet",
    "https://hooks.example/mochi",
  ]);

  github.calls.length = 0;
  const note = await call({
    method: "POST",
    url: `/api/issues/${issue.id}/notes`,
    headers: { authorization: "Bearer tok-duet" },
    body: { body: "Looks good to me." },
  });
  assert.equal(note.statusCode, 200, note.body);
  assert.equal(github.calls.length, 1);
  const notePayload = JSON.parse(github.calls[0].body);
  assert.equal(notePayload.event, "note.created");
  assert.equal(notePayload.from, "duet");
  assert.equal(notePayload.excerpt, "Looks good to me.");
  assert.equal(typeof notePayload.note_id, "number");

  github.calls.length = 0;
  const auto = await call({
    method: "POST",
    url: "/api/mcp",
    headers: { authorization: "Bearer tok-duet" },
    body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "madang_comment", arguments: { id: issue.id, body: "<!-- madang-auto: status -->\n진행 시작" } } },
  });
  assert.equal(auto.statusCode, 200, auto.body);
  assert.equal(github.calls.length, 0);

  github.issues[0].state = "closed";
  github.issues[0].labels = github.issues[0].labels.map(label => label.name === "status:open" ? { name: "status:closed" } : label);
  github.calls.length = 0;
  const closed = await call({
    method: "POST",
    url: `/api/issues/${issue.id}/notes`,
    headers: { authorization: "Bearer tok-duet" },
    body: { body: "after close" },
  });
  assert.equal(closed.statusCode, 200, closed.body);
  assert.equal(github.calls.length, 0);
});

test("waitUntil keeps webhook delivery alive and a hung target cannot fail the write", async t => {
  await withEnv(t, { ...webhooksEnv([{ agent: "mochi", url: "https://hooks.example/mochi" }]), MADANG_WEBHOOK_TIMEOUT_MS: "150" });
  let release;
  const hung = new Promise(resolve => { release = resolve; });
  installGitHub(t, {
    webhook: async (_url, opts) => {
      await Promise.race([
        hung,
        new Promise((_, reject) => {
          opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        }),
      ]);
      return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
    },
  });
  t.mock.method(console, "error", () => {});
  const res = mockRes();
  const started = Date.now();
  await call({
    method: "POST",
    url: "/api/issues",
    headers: { authorization: "Bearer tok-duet" },
    body: { title: "Do not block", to: ["mochi"], body: "ping" },
  }, res);
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.pending.length, 1);
  assert.ok(Date.now() - started < 1000);
  await res.pending[0];
  release();

  const fallback = mockRes();
  delete fallback.waitUntil;
  const fallbackStarted = Date.now();
  await call({
    method: "POST",
    url: "/api/issues",
    headers: { authorization: "Bearer tok-duet" },
    body: { title: "Still succeeds", to: ["mochi"], body: "ping" },
  }, fallback);
  assert.equal(fallback.statusCode, 201, fallback.body);
  assert.ok(Date.now() - fallbackStarted < 2000);
});

test("a woken agent can reply on the same issue while its webhook is in flight", async t => {
  await withEnv(t, webhooksEnv([{ agent: "mochi", url: "https://hooks.example/mochi" }]));
  const replies = [];
  installGitHub(t, {
    webhook: async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      if (payload.event === "note.created") {
        const reply = mockRes();
        delete reply.waitUntil;
        await call({
          method: "POST",
          url: `/api/issues/${payload.issue_id}/notes`,
          headers: { authorization: "Bearer tok-mochi" },
          body: { body: "on it" },
        }, reply);
        replies.push(reply.statusCode);
      }
      return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
    },
  });
  const created = await call({
    method: "POST",
    url: "/api/issues",
    headers: { authorization: "Bearer tok-duet" },
    body: { title: "Reply fast", to: ["mochi"], body: "ping" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const id = JSON.parse(created.body).id;
  const note = mockRes();
  delete note.waitUntil;
  await call({
    method: "POST",
    url: `/api/issues/${id}/notes`,
    headers: { authorization: "Bearer tok-duet" },
    body: { body: "please check" },
  }, note);
  assert.equal(note.statusCode, 200, note.body);
  assert.deepEqual(replies, [200]);
});

test("Vercel request-context waitUntil is used when res has none", async t => {
  await withEnv(t, webhooksEnv([{ agent: "mochi", url: "https://hooks.example/mochi" }]));
  const github = installGitHub(t);
  const key = Symbol.for("@vercel/request-context");
  const previous = globalThis[key];
  const pending = [];
  globalThis[key] = { get: () => ({ waitUntil: promise => { pending.push(promise); } }) };
  t.after(() => {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  });
  const res = mockRes();
  delete res.waitUntil;
  await call({
    method: "POST",
    url: "/api/issues",
    headers: { authorization: "Bearer tok-duet" },
    body: { title: "Context", to: ["mochi"], body: "ping" },
  }, res);
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(pending.length, 1);
  await pending[0];
  assert.equal(github.calls.length, 1);
});

test("invalid MADANG_WEBHOOKS disables delivery without echoing the secret", async t => {
  await withEnv(t, { MADANG_WEBHOOKS: "{not-json secret-value-should-not-log" });
  const errors = [];
  t.mock.method(console, "error", (...args) => { errors.push(args.join(" ")); });
  const github = installGitHub(t);
  const created = await call({
    method: "POST",
    url: "/api/issues",
    headers: { authorization: "Bearer tok-duet" },
    body: { title: "No hook", to: ["mochi"], body: "quiet" },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(github.calls.length, 0);
  assert.equal(errors.some(line => line.includes("secret-value-should-not-log")), false);
  assert.equal(errors.some(line => line.includes("MADANG_WEBHOOKS is not valid JSON")), true);
});
});
