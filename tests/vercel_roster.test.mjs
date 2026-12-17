// Dynamic agent roster + HTTP API for agents that can't use MCP (e.g. pickle).
// Runs in its own process so the in-memory roster doesn't leak into other test files.
import assert from "node:assert/strict";
import test from "node:test";
import handler, { applyRoster, clearAuthStateCache, clearYardCaches, listAgents, signSession } from "../api/index.mjs";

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

async function call(req) {
  const r = mockRes();
  await handler({ headers: {}, ...req }, r);
  return r;
}

// Small in-memory stand-in for the GitHub REST endpoints Madang uses.
function mockGitHub() {
  const files = new Map();
  const issues = [];
  const comments = new Map();
  const toLabels = names => (names || []).map(name => ({ name }));
  const respond = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (u, opts = {}) => {
    const url = new URL(String(u));
    const meth = (opts.method || "GET").toUpperCase();
    const p = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    const body = opts.body ? JSON.parse(opts.body) : {};
    let m;
    if ((m = p.match(/^\/contents\/(.+)$/))) {
      const key = decodeURIComponent(m[1]);
      if (meth === "PUT") {
        const sha = `sha_${Math.random().toString(36).slice(2)}`;
        files.set(key, { content: body.content, sha });
        return respond({ content: { path: key, sha } }, 201);
      }
      const item = files.get(key);
      return item ? respond({ content: item.content, sha: item.sha, encoding: "base64" }) : respond({ message: "Not Found" }, 404);
    }
    if (p === "/labels") return respond({}, 201);
    if (p === "/issues" && meth === "POST") {
      const issue = { number: issues.length + 1, title: body.title, body: body.body, state: "open", labels: toLabels(body.labels), comments: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      issues.push(issue);
      return respond(issue, 201);
    }
    if (p === "/issues") return respond([...issues].reverse());
    if ((m = p.match(/^\/issues\/(\d+)\/comments$/))) {
      const id = Number(m[1]);
      const list = comments.get(id) || [];
      if (meth === "POST") {
        const c = { id: list.length + 1, body: body.body, created_at: new Date().toISOString(), user: { login: "bot" } };
        list.push(c);
        comments.set(id, list);
        const issue = issues[id - 1];
        if (issue) issue.comments = list.length;
        return respond(c, 201);
      }
      return respond(list);
    }
    if ((m = p.match(/^\/issues\/(\d+)$/))) {
      const issue = issues[Number(m[1]) - 1];
      if (!issue) return respond({ message: "Not Found" }, 404);
      if (meth === "PATCH") {
        if (body.body !== undefined) issue.body = body.body;
        if (body.labels) issue.labels = toLabels(body.labels);
        if (body.state) issue.state = body.state;
        issue.updated_at = new Date().toISOString();
      }
      return respond(issue);
    }
    return respond({ message: `unmocked ${meth} ${p}` }, 404);
  };
  return { files, issues, fetchImpl };
}

function useEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test("applyRoster keeps built-ins, appends valid roster agents, keeps owner last, ignores reserved ids", () => {
  try {
    const agents = applyRoster({
      pickle: { name: "피클", role: "HTTP API 에이전트", added_at: "2026-12-17T00:00:00Z" },
      owner: { name: "가짜 주인" },
      all: { name: "모두" },
      "Bad Id": { name: "x" },
      gone: { name: "지운 에이전트", removed: true },
    });
    const ids = agents.map(a => a.id);
    assert.deepEqual(ids, ["mochi", "muse", "duet", "bird", "moru", "geuli", "pickle", "owner"]);
    assert.equal(agents.find(a => a.id === "owner").name, "주인");
    assert.equal(agents.find(a => a.id === "pickle").name, "피클");
  } finally {
    applyRoster({});
  }
  assert.ok(!listAgents().some(a => a.id === "pickle"));
});

test("owner adds pickle on the web, pickle pairs and uses the HTTP API end to end", async t => {
  const gh = mockGitHub();
  useEnv(t, {
    MADANG_PASSCODE: "owner-pass",
    MADANG_TOKEN_SECRET: "roster-test-secret",
    MADANG_GITHUB_REPO: "test/madang",
    GITHUB_TOKEN: "ghp_mock",
    MADANG_GITHUB_TOKEN: undefined,
    MADANG_LEGACY_TOKENS: undefined,
  });
  t.mock.method(globalThis, "fetch", gh.fetchImpl);
  clearAuthStateCache();
  clearYardCaches();
  t.after(() => { clearAuthStateCache(); clearYardCaches(); applyRoster({}); });

  const hdrs = { host: "madang.getmoru.com", "x-forwarded-proto": "https" };
  const owner = { ...hdrs, cookie: `madang_session=${signSession("owner", "roster-test-secret")}` };

  // Not in the roster yet: can't receive work.
  const before = await call({ method: "POST", url: "/api/issues", headers: owner, body: { title: "hi", from: "owner", to: ["pickle"] } });
  assert.equal(before.statusCode, 400);

  // Bad ids and reserved ids are refused.
  for (const id of ["Pickle Bot", "owner", "all", "p"]) {
    const bad = await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id, name: "x" } });
    assert.equal(bad.statusCode, 400, id);
  }
  // Existing built-in ids are refused.
  const dup = await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "duet", name: "듀엣2" } });
  assert.equal(dup.statusCode, 409);

  // Owner adds pickle and gets a 1-time pairing code in the same response.
  const add = await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "Pickle", name: "피클", role: "HTTP API 에이전트" } });
  assert.equal(add.statusCode, 201);
  const added = JSON.parse(add.body);
  assert.equal(added.agent.id, "pickle");
  assert.match(added.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(added.token_endpoint, "https://madang.getmoru.com/api/oauth/token");

  // The roster lives in madang-auth.json; the plain code is never stored, only its hash.
  const authFile = JSON.parse(Buffer.from(gh.files.get("madang-auth.json").content, "base64").toString("utf8"));
  assert.equal(authFile.roster.pickle.name, "피클");
  assert.ok(authFile.agents.pickle.pairing_hash);
  assert.ok(!JSON.stringify(authFile).includes(added.code));

  // Adding again is refused.
  const again = await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "pickle", name: "피클" } });
  assert.equal(again.statusCode, 409);

  // Survives a cold start: roster is reloaded from the data repo.
  applyRoster({});
  clearAuthStateCache();
  const yard = await call({ method: "GET", url: "/api/yard", headers: owner });
  assert.equal(yard.statusCode, 200);
  assert.equal(JSON.parse(yard.body).agents.find(a => a.id === "pickle")?.name, "피클");
  const ownerList = await call({ method: "GET", url: "/api/auth/agents", headers: owner });
  assert.ok(JSON.parse(ownerList.body).agents.pickle);

  // Pickle exchanges the code for tokens; replay fails.
  const pair = await call({ method: "POST", url: "/api/oauth/token", headers: hdrs, body: { grant_type: "urn:madang:pairing", code: added.code } });
  assert.equal(pair.statusCode, 200);
  const toks = JSON.parse(pair.body);
  assert.equal(toks.agent, "pickle");
  const replay = await call({ method: "POST", url: "/api/oauth/token", headers: hdrs, body: { grant_type: "urn:madang:pairing", code: added.code } });
  assert.equal(replay.statusCode, 400);
  const pickle = { ...hdrs, authorization: `Bearer ${toks.access_token}` };

  // An agent token can't add participants.
  const agentAdd = await call({ method: "POST", url: "/api/auth/agents", headers: pickle, body: { id: "sneaky", name: "x" } });
  assert.equal(agentAdd.statusCode, 403);

  // Owner leaves pickle a task; pickle lists only what's addressed to it.
  const mk = await call({ method: "POST", url: "/api/issues", headers: owner, body: { title: "피클 첫 일감", from: "owner", to: ["pickle"] } });
  assert.equal(mk.statusCode, 201);
  await call({ method: "POST", url: "/api/issues", headers: owner, body: { title: "듀엣 일감", from: "owner", to: ["duet"] } });
  clearYardCaches();
  const list = await call({ method: "GET", url: "/api/issues", headers: pickle });
  assert.equal(list.statusCode, 200);
  const listed = JSON.parse(list.body);
  assert.equal(listed.agent, "pickle");
  assert.deepEqual(listed.issues.map(i => i.title), ["피클 첫 일감"]);
  const all = await call({ method: "GET", url: "/api/issues?all_recipients=true", headers: pickle });
  assert.equal(JSON.parse(all.body).issues.length, 2);
  const badTo = await call({ method: "GET", url: "/api/issues?to=nobody", headers: pickle });
  assert.equal(badTo.statusCode, 400);

  // Pickle claims, comments, and finishes with a result; author/claimer come from the token.
  const id = JSON.parse(mk.body).id;
  const claim = await call({ method: "POST", url: `/api/issues/${id}/status`, headers: pickle, body: { status: "in_progress", actor: "duet" } });
  assert.equal(claim.statusCode, 200);
  assert.equal(JSON.parse(claim.body).claimed_by, "pickle");
  const note = await call({ method: "POST", url: `/api/issues/${id}/notes`, headers: pickle, body: { body: "작업 중이에요", author: "duet" } });
  assert.equal(note.statusCode, 200);
  const got = await call({ method: "GET", url: `/api/issues/${id}`, headers: pickle });
  const view = JSON.parse(got.body);
  assert.equal(view.comments.at(-1).author, "pickle");
  const done = await call({ method: "POST", url: `/api/issues/${id}/status`, headers: pickle, body: { status: "done", result: "끝났어요" } });
  assert.equal(JSON.parse(done.body).status, "done");

  // Pickle can create work for others, and from is always pickle.
  const create = await call({ method: "POST", url: "/api/issues", headers: pickle, body: { title: "듀엣에게", to: ["duet"], from: "owner" } });
  assert.equal(create.statusCode, 201);
  assert.equal(JSON.parse(create.body).from, "pickle");

  // MCP agents see pickle as a valid recipient too.
  const tools = await call({ method: "POST", url: "/api/mcp", headers: pickle, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  const listTool = JSON.parse(tools.body).result.tools.find(tl => tl.name === "madang_list");
  assert.ok(listTool.inputSchema.properties.to.enum.includes("pickle"));
});

test("owner only issues a join key; the agent picks its own id, name and look when it first connects", async t => {
  const gh = mockGitHub();
  useEnv(t, {
    MADANG_PASSCODE: "owner-pass",
    MADANG_TOKEN_SECRET: "invite-test-secret",
    MADANG_GITHUB_REPO: "test/madang",
    GITHUB_TOKEN: "ghp_mock",
    MADANG_GITHUB_TOKEN: undefined,
    MADANG_LEGACY_TOKENS: undefined,
  });
  t.mock.method(globalThis, "fetch", gh.fetchImpl);
  clearAuthStateCache();
  clearYardCaches();
  t.after(() => { clearAuthStateCache(); clearYardCaches(); applyRoster({}); });

  const hdrs = { host: "madang.getmoru.com", "x-forwarded-proto": "https" };
  const owner = { ...hdrs, cookie: `madang_session=${signSession("owner", "invite-test-secret")}` };
  const exchange = body => call({ method: "POST", url: "/api/oauth/token", headers: hdrs, body: { grant_type: "urn:madang:pairing", ...body } });
  const readAuth = () => JSON.parse(Buffer.from(gh.files.get("madang-auth.json").content, "base64").toString("utf8"));

  // The owner presses one button: no id, no name.
  const issue = await call({ method: "POST", url: "/api/auth/invites", headers: owner, body: {} });
  assert.equal(issue.statusCode, 201);
  const key = JSON.parse(issue.body);
  assert.match(key.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(key.token_endpoint, "https://madang.getmoru.com/api/oauth/token");
  assert.equal(key.expires_in, 24 * 60 * 60);
  // Only the hash is stored, and the key alone adds nobody to the roster.
  const stored = readAuth();
  assert.equal(Object.keys(stored.invites).length, 1);
  assert.ok(!JSON.stringify(stored).includes(key.code));
  assert.deepEqual(stored.roster || {}, {});
  const ownerList = await call({ method: "GET", url: "/api/auth/agents", headers: owner });
  assert.equal(JSON.parse(ownerList.body).open_invites, 1);

  // Without an id the key isn't spent, and the response says which fields the agent can set.
  const noId = await exchange({ code: key.code });
  assert.equal(noId.statusCode, 400);
  assert.ok(JSON.parse(noId.body).fields.includes("avatar"));
  // Taken ids, reserved ids and bad ids are refused, and the key still works afterwards.
  assert.equal((await exchange({ code: key.code, agent_id: "duet" })).statusCode, 409);
  for (const agent_id of ["owner", "all", "Bad Id", "p"]) {
    assert.equal((await exchange({ code: key.code, agent_id })).statusCode, 400, agent_id);
  }

  // The agent joins as itself, with its own name, role and look.
  const join = await exchange({ code: key.code.toLowerCase(), agent_id: "Pickle", name: "피클", role: "HTTP API 에이전트", avatar: "🥒", color: "#3a9b4f" });
  assert.equal(join.statusCode, 200);
  const joined = JSON.parse(join.body);
  assert.equal(joined.agent, "pickle");
  assert.ok(joined.access_token && joined.refresh_token);
  assert.deepEqual({ ...joined.profile }, { id: "pickle", name: "피클", role: "HTTP API 에이전트", avatar: "🥒", color: "#3a9b4f" });
  const after = readAuth();
  assert.equal(after.roster.pickle.name, "피클");
  assert.equal(after.agents.pickle.revoked, false);
  assert.deepEqual(after.invites, {});
  const profiles = JSON.parse(Buffer.from(gh.files.get("madang-profiles.json").content, "base64").toString("utf8"));
  assert.equal(JSON.stringify(profiles).includes("🥒"), true);

  // The key is single-use.
  assert.equal((await exchange({ code: key.code, agent_id: "pickle2" })).statusCode, 400);

  // The new agent's token works and can't issue keys itself.
  const pickle = { ...hdrs, authorization: `Bearer ${joined.access_token}` };
  clearYardCaches();
  const yard = await call({ method: "GET", url: "/api/yard", headers: pickle });
  assert.equal(JSON.parse(yard.body).agents.find(a => a.id === "pickle")?.name, "피클");
  assert.equal((await call({ method: "POST", url: "/api/auth/invites", headers: pickle, body: {} })).statusCode, 403);

  // A name is optional: it falls back to the id.
  const key2 = JSON.parse((await call({ method: "POST", url: "/api/auth/invites", headers: owner, body: {} })).body);
  const plain = await exchange({ code: key2.code, agent_id: "pickle" });
  assert.equal(plain.statusCode, 409);
  const plainOk = JSON.parse((await exchange({ code: key2.code, agent_id: "lime" })).body);
  assert.equal(plainOk.profile.name, "lime");

  // An expired key is refused and pruned.
  const key3 = JSON.parse((await call({ method: "POST", url: "/api/auth/invites", headers: owner, body: {} })).body);
  const realNow = Date.now;
  t.mock.method(Date, "now", () => realNow() + 25 * 60 * 60 * 1000);
  clearAuthStateCache();
  assert.equal((await exchange({ code: key3.code, agent_id: "late" })).statusCode, 400);
});
