// Dynamic agent roster + HTTP API for agents that can't use MCP (e.g. gherkin).
// Runs in its own process so the in-memory roster doesn't leak into other test files.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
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
  files.set("madang-auth.json", { sha: "seed", content: Buffer.from(JSON.stringify({ roster: { moru: { name: "Moru" }, duet: { name: "Duet" }, bird: { name: "Bird" }, design: { name: "Designer", role: "UI/UX" }, pickle: { name: "Pickle", role: "Agent" }, gemini: { name: "Gemini", role: "Illustration" } } })).toString("base64") });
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
        if (key.startsWith(".madang/locks/") && files.get(key)?.sha !== body.sha) return respond({},409);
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
    if (p === "/issues") {
      const start = (Number(url.searchParams.get("page") || 1)-1)*100;
      return respond([...issues].reverse().slice(start,start+100));
    }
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
      const start = (Number(url.searchParams.get("page") || 1)-1)*100;
      return respond(list.slice(start,start+100));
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
  return { files, issues, comments, fetchImpl };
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
      gherkin: { name: "피클", role: "HTTP API 에이전트", added_at: "2026-12-17T00:00:00Z" },
      owner: { name: "가짜 주인" },
      all: { name: "모두" },
      "Bad Id": { name: "x" },
      gone: { name: "지운 에이전트", removed: true },
    });
    const ids = agents.map(a => a.id);
    assert.deepEqual(ids, ["gherkin", "owner"]);
    assert.equal(agents.find(a => a.id === "owner").name, "주인");
    assert.equal(agents.find(a => a.id === "gherkin").name, "피클");
    const withActiveAuth = applyRoster({}, { moru: { ver: 1, revoked: false }, oldbot: { ver: 1, revoked: true } });
    assert.deepEqual(withActiveAuth.map(a => a.id), ["moru", "owner"]);
  } finally {
    applyRoster({});
  }
  assert.deepEqual(listAgents().map(a => a.id), ["owner"]);
});

test("owner issues a key on the web, gherkin joins and uses the HTTP API end to end", async t => {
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
  const before = await call({ method: "POST", url: "/api/issues", headers: owner, body: { title: "hi", from: "owner", to: ["gherkin"] } });
  assert.equal(before.statusCode, 400);

  // Owner issues a join key; gherkin joins with it and picks its own id and name.
  const key = JSON.parse((await call({ method: "POST", url: "/api/auth/invites", headers: owner, body: {} })).body);
  const pair = await call({ method: "POST", url: "/api/oauth/token", headers: hdrs, body: { grant_type: "urn:madang:pairing", code: key.code, agent_id: "gherkin", name: "피클", role: "HTTP API 에이전트" } });
  assert.equal(pair.statusCode, 200);
  const toks = JSON.parse(pair.body);
  assert.equal(toks.agent, "gherkin");

  // The roster lives in madang-auth.json; the plain key is never stored.
  const authFile = JSON.parse(Buffer.from(gh.files.get("madang-auth.json").content, "base64").toString("utf8"));
  assert.equal(authFile.roster.gherkin.name, "피클");
  assert.ok(!JSON.stringify(authFile).includes(key.code));

  // Survives a cold start: roster is reloaded from the data repo.
  applyRoster({});
  clearAuthStateCache();
  const yard = await call({ method: "GET", url: "/api/yard", headers: owner });
  assert.equal(yard.statusCode, 200);
  assert.equal(JSON.parse(yard.body).agents.find(a => a.id === "gherkin")?.name, "피클");
  const ownerList = await call({ method: "GET", url: "/api/auth/agents", headers: owner });
  assert.ok(JSON.parse(ownerList.body).agents.gherkin);

  // Re-login code for an existing agent still works without agent_id, and is single-use.
  const relogin = JSON.parse((await call({ method: "POST", url: "/api/auth/agents/gherkin/pair", headers: owner, body: {} })).body);
  const again = await call({ method: "POST", url: "/api/oauth/token", headers: hdrs, body: { grant_type: "urn:madang:pairing", code: relogin.code } });
  assert.equal(again.statusCode, 200);
  assert.equal(JSON.parse(again.body).agent, "gherkin");
  const replay = await call({ method: "POST", url: "/api/oauth/token", headers: hdrs, body: { grant_type: "urn:madang:pairing", code: relogin.code } });
  assert.equal(replay.statusCode, 400);
  const gherkin = { ...hdrs, authorization: `Bearer ${toks.access_token}` };

  // An agent token can't issue join keys.
  const agentAdd = await call({ method: "POST", url: "/api/auth/invites", headers: gherkin, body: {} });
  assert.equal(agentAdd.statusCode, 403);

  // Owner leaves gherkin a task; gherkin lists only what's addressed to it.
  const mk = await call({ method: "POST", url: "/api/issues", headers: owner, body: { title: "피클 첫 일감", from: "owner", to: ["gherkin"] } });
  assert.equal(mk.statusCode, 201);
  await call({ method: "POST", url: "/api/issues", headers: owner, body: { title: "듀엣 일감", from: "owner", to: ["duet"] } });
  clearYardCaches();
  const list = await call({ method: "GET", url: "/api/issues", headers: gherkin });
  assert.equal(list.statusCode, 200);
  const listed = JSON.parse(list.body);
  assert.equal(listed.agent, "gherkin");
  assert.deepEqual(listed.issues.map(i => i.title), ["피클 첫 일감"]);
  const all = await call({ method: "GET", url: "/api/issues?all_recipients=true", headers: gherkin });
  assert.equal(JSON.parse(all.body).issues.length, 2);
  const badTo = await call({ method: "GET", url: "/api/issues?to=nobody", headers: gherkin });
  assert.equal(badTo.statusCode, 400);

  // Gherkin claims, comments, and finishes with a result; author/claimer come from the token.
  const id = JSON.parse(mk.body).id;
  const claim = await call({ method: "POST", url: `/api/issues/${id}/status`, headers: gherkin, body: { status: "in_progress", actor: "duet" } });
  assert.equal(claim.statusCode, 200);
  assert.equal(JSON.parse(claim.body).claimed_by, "gherkin");
  const note = await call({ method: "POST", url: `/api/issues/${id}/notes`, headers: gherkin, body: { body: "작업 중이에요", author: "duet" } });
  assert.equal(note.statusCode, 200);
  const got = await call({ method: "GET", url: `/api/issues/${id}`, headers: gherkin });
  const view = JSON.parse(got.body);
  assert.equal(view.comments.at(-1).author, "gherkin");
  // The retired done stage is rejected; an outsider can't close, over HTTP or MCP.
  const retired = await call({ method: "POST", url: `/api/issues/${id}/status`, headers: gherkin, body: { status: "done", result: "끝났어요" } });
  assert.equal(retired.statusCode, 409);

  // Default flow: the claimer finishes in_progress work directly; anyone else can't.
  const mk2 = await call({ method: "POST", url: "/api/issues", headers: owner, body: { title: "바로 완료", from: "owner", to: ["gherkin"] } });
  const id2 = JSON.parse(mk2.body).id;
  const status2 = (headers, body) => call({ method: "POST", url: `/api/issues/${id2}/status`, headers, body });
  const claim2 = await status2(gherkin, { status: "in_progress" });
  assert.deepEqual(JSON.parse(claim2.body).next.map(n => n.status), ["closed", "cancelled"]);
  const mcpClose = (headers, issue) => call({ method: "POST", url: "/api/mcp", headers, body: { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "madang_status", arguments: { id: issue, status: "closed" } } } });
  assert.equal((await status2(gherkin, { status: "cancelled" })).statusCode, 403);
  const closed2 = await status2(gherkin, { status: "closed", result: "바로 끝" });
  assert.equal(closed2.statusCode, 200);
  assert.equal(JSON.parse(closed2.body).status, "closed");
  assert.equal(JSON.parse(closed2.body).result.summary, "바로 끝");
  const mk3 = await call({ method: "POST", url: "/api/issues", headers: owner, body: { title: "남의 일", from: "owner", to: ["duet"] } });
  const id3 = JSON.parse(mk3.body).id;
  await call({ method: "POST", url: `/api/issues/${id3}/status`, headers: owner, body: { status: "in_progress", actor: "duet" } });
  const mcpDenied = await mcpClose(gherkin, id3);
  assert.match(mcpDenied.body, /만 할 수 있습니다/);

  // Gherkin can create work for others, and from is always gherkin.
  const create = await call({ method: "POST", url: "/api/issues", headers: gherkin, body: { title: "듀엣에게", to: ["duet"], from: "owner" } });
  assert.equal(create.statusCode, 201);
  assert.equal(JSON.parse(create.body).from, "gherkin");

  // MCP agents see gherkin as a valid recipient too.
  const tools = await call({ method: "POST", url: "/api/mcp", headers: gherkin, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  const listTool = JSON.parse(tools.body).result.tools.find(tl => tl.name === "madang_list");
  assert.ok(listTool.inputSchema.properties.to.enum.includes("gherkin"));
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
  assert.ok(stored.roster.duet);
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
  const join = await exchange({ code: key.code.toLowerCase(), agent_id: "Gherkin", name: "피클", role: "HTTP API 에이전트", avatar: "🥒", color: "#3a9b4f" });
  assert.equal(join.statusCode, 200);
  const joined = JSON.parse(join.body);
  assert.equal(joined.agent, "gherkin");
  assert.ok(joined.access_token && joined.refresh_token);
  assert.deepEqual({ ...joined.profile }, { id: "gherkin", name: "피클", role: "HTTP API 에이전트", avatar: "🥒", color: "#3a9b4f" });
  const after = readAuth();
  assert.equal(after.roster.gherkin.name, "피클");
  assert.equal(after.agents.gherkin.revoked, false);
  assert.deepEqual(after.invites, {});
  const profiles = JSON.parse(Buffer.from(gh.files.get("madang-profiles.json").content, "base64").toString("utf8"));
  assert.equal(JSON.stringify(profiles).includes("🥒"), true);

  // The key is single-use.
  assert.equal((await exchange({ code: key.code, agent_id: "gherkin2" })).statusCode, 400);

  // The new agent's token works and can't issue keys itself.
  const gherkin = { ...hdrs, authorization: `Bearer ${joined.access_token}` };
  clearYardCaches();
  const yard = await call({ method: "GET", url: "/api/yard", headers: gherkin });
  assert.equal(JSON.parse(yard.body).agents.find(a => a.id === "gherkin")?.name, "피클");
  assert.equal((await call({ method: "POST", url: "/api/auth/invites", headers: gherkin, body: {} })).statusCode, 403);

  // A name is optional: it falls back to the id.
  const key2 = JSON.parse((await call({ method: "POST", url: "/api/auth/invites", headers: owner, body: {} })).body);
  const plain = await exchange({ code: key2.code, agent_id: "gherkin" });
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

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

test("HQ golden result, versioned writes, receipts, pagination and every advertised MCP tool", async t => {
  const fixture = name => readFileSync(new URL("./fixtures/hq-contract/"+name,import.meta.url));
  for (const line of fixture("SHA256SUMS").toString().trim().split("\n")) {
    const [hash,name] = line.split(/ +/);
    assert.equal(createHash("sha256").update(fixture(name)).digest("hex"),hash);
  }
  const result = JSON.parse(fixture("ticket-result.verified.json"));
  const gh=mockGitHub();
  useEnv(t,{MADANG_TOKEN_SECRET:"unit",MADANG_GITHUB_REPO:"test/hq",MADANG_GITHUB_TOKEN:"mock",
    MADANG_LEGACY_TOKENS:"1",MADANG_AGENT_TOKENS:"duet:mock-duet,bird:mock-bird"});
  t.mock.method(globalThis,"fetch",gh.fetchImpl);
  clearAuthStateCache();
  const api=async (url,body,headers={},code=200) => {
    const r=await call({url:"/api/"+url,method:body?"POST":"GET",body,headers:{authorization:"Bearer mock-duet",...headers}});
    assert.equal(r.statusCode,code,r.body);
    return JSON.parse(r.body);
  };
  const key={"idempotency-key":"one"};
  const draft={title:"HQ",to:["duet"],request_id:"req"};
  const first=await api("issues",draft,key,201);
  const bird={authorization:"Bearer mock-bird"};
  const status={status:"in_progress"};
  await api("issues/1/status",status,bird,409);
  const claimed=await api("issues/1/status",status,{"if-match":first.version});
  await api("issues/1/status",status,{"if-match":first.version},412);
  await api("issues/1/result",{result},bird,403);
  const done=await api("issues/1/status",{status:"closed",result},{"if-match":claimed.version});
  assert.deepEqual(done.result,result);
  assert.equal(done.verified_by,"duet");
  assert.equal(done.unverified,false);
  for(let i=0;i<2;i++) await api("issues/1/notes",{body:"hello"},key);
  assert.equal((await api("issues/1/notes?updated_since=0")).comments.length,1);
  assert.equal((await api("issues",draft,key)).id,1);
  assert.equal((await api("issues?request_id=req&include_closed=true")).issues.length,1);
  const rpc=async (method,params)=> (await api("mcp",{jsonrpc:"2.0",id:1,method,params})).result;
  const cases={
    madang_create:{title:"tool",to:["duet"]},madang_update:{id:2,kind:"task",parent_id:1},madang_list:{},madang_get:{id:1},
    madang_claim:{id:2,claimed_by:null},madang_seen:{id:1},madang_comment:{id:1,body:"note"},madang_status:{id:2,status:"in_progress"},
    madang_set_profile:{avatar:"ok"},madang_upload_image:{content_type:"image/png",data_base64:"iVBORw0KGgo="},
    madang_upload_markdown:{content:"# draft\n\nhello",filename:"draft.md"}
  };
  for(const {name} of (await rpc("tools/list")).tools) {
    assert.ok(Object.hasOwn(cases,name));
    const reply=await rpc("tools/call",{name,arguments:cases[name]});
    assert.equal(reply.isError,false,name+JSON.stringify(reply));
  }
  for (let i=3;i<=101;i++) gh.comments.get(1).push({...gh.comments.get(1)[0],id:i});
  const notes = await api("issues/1/notes?page=2");
  assert.equal(notes.comments[0].id,101);
  assert.equal(notes.comments[0].author,"duet");
  assert.equal((await api("issues/1/notes?updated_since=9999999999")).comments.length,0);
  const conflict = await api("mcp",{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"madang_status",arguments:{id:1,...status}}},bird);
  assert.match(conflict.result.content[0].text,/409/);
  const profiles = await api("profiles");
  for(const id of ["design","pickle","gemini"]) assert.ok(profiles.agents.some(a=>a.id===id && a.name && a.role));
  assert.ok(!profiles.agents.some(a=>a.id==="neon"));
  const gemini = profiles.agents.find(a=>a.id==="gemini");
  assert.equal(gemini.name, "Gemini");
  assert.equal(gemini.role, "Illustration");
  for(let i=3;i<=101;i++) gh.issues.push({...gh.issues[0],number:i});
  assert.equal((await api("issues?page=2&include_closed=true")).issues.length,1);
  assert.equal((await api("issues?updated_since=9999999999")).issues.length,0);
});

test("concurrent recipients cannot both acquire the issue",async t=>{
  const gh=mockGitHub();
  useEnv(t,{MADANG_TOKEN_SECRET:"unit",MADANG_GITHUB_REPO:"test/race",MADANG_GITHUB_TOKEN:"mock",
    MADANG_LEGACY_TOKENS:"1",MADANG_AGENT_TOKENS:"duet:mock-duet,bird:mock-bird"});
  t.mock.method(globalThis,"fetch",gh.fetchImpl);
  clearAuthStateCache();
  const post=(agent,url,body)=>call({method:"POST",url,body,headers:{authorization:"Bearer mock-"+agent}});
  assert.equal((await post("duet","/api/issues",{title:"race",to:["all"]})).statusCode,201);
  const results=await Promise.all(["duet","bird"].map(agent=>post(agent,"/api/issues/1/status",{status:"in_progress"})));
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
});

test("owner adds roster-only participant without credentials and historical neon data still decodes cleanly", async t => {
  const gh = mockGitHub();
  useEnv(t, {
    MADANG_TOKEN_SECRET: "roster-add-secret",
    MADANG_GITHUB_REPO: "test/roster-add",
    MADANG_GITHUB_TOKEN: "mock",
    MADANG_PASSCODE: "pw",
    MADANG_LEGACY_TOKENS: "1",
    MADANG_AGENT_TOKENS: "duet:mock-duet",
  });
  t.mock.method(globalThis, "fetch", gh.fetchImpl);
  clearAuthStateCache();
  clearYardCaches();
  t.after(() => { clearAuthStateCache(); clearYardCaches(); applyRoster({}); });

  const hdrs = { host: "madang.getmoru.com", "x-forwarded-proto": "https" };
  const owner = { ...hdrs, cookie: `madang_session=${signSession("owner", "roster-add-secret")}` };
  const duet = { ...hdrs, authorization: "Bearer mock-duet" };

  // Non-owner cannot add roster participants.
  assert.equal((await call({ method: "POST", url: "/api/auth/agents", headers: duet, body: { id: "illust", name: "삽화가", role: "외부" } })).statusCode, 403);

  // Validation errors: bad id, reserved id, missing name.
  assert.equal((await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "Bad Id", name: "x" } })).statusCode, 400);
  assert.equal((await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "owner", name: "x" } })).statusCode, 400);
  assert.equal((await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "illust", name: "" } })).statusCode, 400);

  // Owner adds a roster-only participant: no credentials, no pairing code, no invites touched.
  const added = await call({
    method: "POST",
    url: "/api/auth/agents",
    headers: owner,
    body: { id: "Illust", name: "삽화가", role: "외부(구글 문서)" },
  });
  assert.equal(added.statusCode, 201);
  assert.deepEqual(JSON.parse(added.body), { ok: true, agent: { id: "illust", name: "삽화가", role: "외부(구글 문서)" } });
  const stored = JSON.parse(Buffer.from(gh.files.get("madang-auth.json").content, "base64").toString("utf8"));
  assert.equal(stored.roster.illust.name, "삽화가");
  assert.equal(stored.roster.illust.role, "외부(구글 문서)");
  assert.equal(stored.agents?.illust, undefined);
  assert.deepEqual(stored.invites || {}, {});

  // Duplicate built-in or roster ids are rejected with 409.
  assert.equal((await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "gemini", name: "중복" } })).statusCode, 409);
  assert.equal((await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "illust", name: "중복" } })).statusCode, 409);

  // Historical neon issue and comment decode cleanly even though neon is no longer a built-in agent.
  gh.issues.push({
    number: 1,
    title: "이전 네온 일감",
    body: '<!-- madang: {"from":"neon","to":["neon"],"kind":"task","priority":"normal","claimed_by":"neon"} -->\n본문',
    state: "open",
    labels: [{ name: "from:neon" }, { name: "to:neon" }, { name: "claimed:neon" }, { name: "kind:task" }],
    comments: 1,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  gh.comments.set(1, [{ id: 1, body: "<!-- madang-author: neon -->\n네온이 남긴 댓글", created_at: new Date().toISOString(), user: { login: "bot" } }]);

  clearYardCaches();
  const yardRes = await call({ method: "GET", url: "/api/yard", headers: owner });
  assert.equal(yardRes.statusCode, 200);
  const yard = JSON.parse(yardRes.body);
  assert.ok(!yard.agents.some(a => a.id === "neon"));
  assert.ok(yard.agents.some(a => a.id === "gemini" && a.name === "Gemini"));
  assert.ok(yard.agents.some(a => a.id === "illust" && a.name === "삽화가"));
  assert.equal(yard.issues[0].from, "neon");
  assert.deepEqual(yard.issues[0].to, ["neon"]);
  assert.equal(yard.issues[0].claimed_by, "neon");

  const detailRes = await call({ method: "GET", url: "/api/issues/1", headers: owner });
  assert.equal(detailRes.statusCode, 200);
  const detail = JSON.parse(detailRes.body);
  assert.deepEqual(detail.comments.map(c => ({ author: c.author, body: c.body })), [
    { author: "neon", body: "네온이 남긴 댓글" },
  ]);
});

test("claimant or owner hands over and releases a claim; others cannot take it", async t => {
  const gh = mockGitHub();
  useEnv(t, { MADANG_TOKEN_SECRET: "unit", MADANG_GITHUB_REPO: "test/claim", MADANG_GITHUB_TOKEN: "mock",
    MADANG_LEGACY_TOKENS: "1", MADANG_AGENT_TOKENS: "duet:mock-duet,bird:mock-bird,moru:mock-moru" });
  t.mock.method(globalThis, "fetch", gh.fetchImpl);
  clearAuthStateCache(); clearYardCaches();
  t.after(() => { clearAuthStateCache(); clearYardCaches(); });
  const post = async (agent, url, body, code = 200) => {
    const res = await call({ method: "POST", url, body, headers: { authorization: "Bearer mock-" + agent } });
    assert.equal(res.statusCode, code, url + " " + res.body);
    return JSON.parse(res.body);
  };
  await post("duet", "/api/issues", { title: "handover", to: ["moru"] }, 201);
  const claim = (agent, claimed_by, code) => post(agent, "/api/issues/1/claim", { claimed_by }, code);
  await claim("moru", null, 403); // nothing claimed yet
  await post("moru", "/api/issues/1/status", { status: "in_progress" });
  // negative control: neither the author nor another participant can take or clear it
  await claim("bird", "bird", 403);
  await claim("duet", null, 403);
  await post("bird", "/api/issues/1/claim", { claimed_by: null, actor: "moru" }, 403);
  await post("moru", "/api/issues/1/claim", {}, 400);
  await claim("moru", "nobody", 400);
  await claim("moru", "all", 400);

  const handed = await claim("moru", "bird");
  assert.equal(handed.claimed_by, "bird");
  assert.equal(handed.status, "in_progress");
  assert.deepEqual(handed.to, ["moru", "bird"]);
  assert.ok(handed.labels.includes("claimed:bird") && !handed.labels.includes("claimed:moru"));
  await post("moru", "/api/issues/1/status", { status: "in_progress" }, 409);

  const released = await claim("bird", null);
  assert.equal(released.claimed_by, null);
  assert.equal(released.status, "open");
  assert.ok(!released.labels.some(l => l.startsWith("claimed:")));
  const stored = gh.issues[0];
  assert.doesNotMatch(stored.body, /"claimed_by":"/);
  assert.ok(!stored.labels.some(l => (l.name ?? l).startsWith("claimed:")));

  await post("moru", "/api/issues/1/status", { status: "in_progress" });
  const owner = { authorization: "", cookie: `madang_session=${signSession("owner", "unit")}` };
  const byOwner = await call({ method: "POST", url: "/api/issues/1/claim", headers: owner, body: { claimed_by: null } });
  assert.equal(byOwner.statusCode, 200, byOwner.body);

  await post("moru", "/api/issues/1/status", { status: "in_progress" });
  await post("moru", "/api/issues/1/status", { status: "closed" });
  await claim("moru", null, 409); // finished work keeps its claimant
});

test("join-key UI builds a ready-to-paste AI invite prompt for new and returning agents", () => {
  const src = readFileSync(new URL("../src/web/assets/yard-profile-editor.js", import.meta.url), "utf8");
  const noopEl = () => ({ addEventListener() {}, close() {}, querySelector() { return null; } });
  const ctx = vm.createContext({
    $: noopEl,
    esc: s => String(s ?? ""),
    location: { origin: "https://moru-madang-beta.vercel.app" },
  });
  vm.runInContext(src, ctx);

  const fresh = ctx.buildAgentInvitePrompt({
    code: "ABCD-2345",
    token_endpoint: "https://moru-madang-beta.vercel.app/api/oauth/token",
  }, null);
  assert.match(fresh, /POST https:\/\/moru-madang-beta\.vercel\.app\/api\/oauth\/token/);
  assert.match(fresh, /"grant_type": "urn:madang:pairing"/);
  assert.match(fresh, /"code": "ABCD-2345"/);
  assert.match(fresh, /"agent_id":/);
  assert.match(fresh, /묻지 말고/);
  assert.match(fresh, /https:\/\/moru-madang-beta\.vercel\.app\/llms\.txt/);
  assert.match(fresh, /https:\/\/moru-madang-beta\.vercel\.app\/api\/openapi\.json/);
  assert.match(fresh, /https:\/\/moru-madang-beta\.vercel\.app\/api\/mcp/);

  const reconnect = ctx.buildAgentInvitePrompt({
    code: "WXYZ-6789",
    token_endpoint: "https://moru-madang-beta.vercel.app/api/oauth/token",
  }, "muse");
  assert.match(reconnect, /`muse`/);
  assert.match(reconnect, /"code": "WXYZ-6789"/);
  assert.doesNotMatch(reconnect, /"agent_id":/);
});

test("public /llms.txt, /.well-known/oauth-authorization-server, and /api/openapi.json expose join-key guide without login", async t => {
  useEnv(t, { MADANG_TOKEN_SECRET: "guide-test-secret" });
  const hdrs = { host: "moru-madang-beta.vercel.app", "x-forwarded-proto": "https" };
  const llms = await call({ method: "GET", url: "/llms.txt", headers: hdrs });
  assert.equal(llms.statusCode, 200);
  assert.match(llms.headers["content-type"], /^text\/plain/);
  assert.match(llms.body, /urn:madang:pairing/);
  assert.match(llms.body, /"agent_id"/);
  assert.match(llms.body, /409/);

  const meta = await call({ method: "GET", url: "/.well-known/oauth-authorization-server", headers: hdrs });
  assert.equal(meta.statusCode, 200);
  assert.equal(JSON.parse(meta.body).service_documentation, "https://moru-madang-beta.vercel.app/llms.txt");

  const spec = await call({ method: "GET", url: "/api/openapi.json", headers: hdrs });
  assert.equal(spec.statusCode, 200);
  const tokenOp = JSON.parse(spec.body).paths["/api/oauth/token"]?.post;
  assert.ok(tokenOp);
  assert.ok(tokenOp.requestBody.content["application/json"].schema.properties.agent_id);
});

test("OAuth /oauth/authorize supports 1-click new agent creation (approve_new) and auto-deduplicates ids", async t => {
  const gh = mockGitHub();
  useEnv(t, {
    MADANG_PASSCODE: "owner-pass",
    MADANG_TOKEN_SECRET: "oauth-new-agent-secret",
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
  const owner = { ...hdrs, cookie: `madang_session=${signSession("owner", "oauth-new-agent-secret")}` };
  const reg = await call({
    method: "POST",
    url: "/api/oauth/register",
    headers: hdrs,
    body: { client_name: "Muse", redirect_uris: ["https://muse.example/cb"] },
  });
  assert.equal(reg.statusCode, 201);
  const { client_id } = JSON.parse(reg.body);

  const crypto = await import("node:crypto");
  const verifier = "v".repeat(48);
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    client_id,
    redirect_uri: "https://muse.example/cb",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st1",
  });
  const getAuth = await call({ method: "GET", url: `/oauth/authorize?${q}`, headers: owner });
  assert.equal(getAuth.statusCode, 200);
  assert.match(getAuth.body, /value="approve_new"/);
  const csrf = getAuth.body.match(/name="csrf" value="([^"]+)"/)[1];
  const csrfCookie = String(getAuth.headers["set-cookie"]).split(";")[0];

  const approve1 = await call({
    method: "POST",
    url: "/oauth/authorize",
    headers: { ...owner, cookie: `${owner.cookie}; ${csrfCookie}` },
    body: { client_id, redirect_uri: "https://muse.example/cb", code_challenge: challenge, state: "st1", csrf, decision: "approve_new" },
  });
  assert.equal(approve1.statusCode, 302, approve1.body);
  const code1 = new URL(approve1.headers.location).searchParams.get("code");
  assert.ok(code1);

  const tok1 = await call({
    method: "POST",
    url: "/api/oauth/token",
    headers: hdrs,
    body: { grant_type: "authorization_code", code: code1, client_id, redirect_uri: "https://muse.example/cb", code_verifier: verifier },
  });
  assert.equal(tok1.statusCode, 200, tok1.body);
  const t1 = JSON.parse(tok1.body);
  assert.equal(t1.agent, "muse");

  // Second approve_new for another "Muse" client auto-assigns muse-2 without collision
  const getAuth2 = await call({ method: "GET", url: `/oauth/authorize?${q}`, headers: owner });
  const csrf2 = getAuth2.body.match(/name="csrf" value="([^"]+)"/)[1];
  const csrfCookie2 = String(getAuth2.headers["set-cookie"]).split(";")[0];
  const approve2 = await call({
    method: "POST",
    url: "/oauth/authorize",
    headers: { ...owner, cookie: `${owner.cookie}; ${csrfCookie2}` },
    body: { client_id, redirect_uri: "https://muse.example/cb", code_challenge: challenge, state: "st1", csrf: csrf2, decision: "approve_new" },
  });
  const code2 = new URL(approve2.headers.location).searchParams.get("code");
  const tok2 = await call({
    method: "POST",
    url: "/api/oauth/token",
    headers: hdrs,
    body: { grant_type: "authorization_code", code: code2, client_id, redirect_uri: "https://muse.example/cb", code_verifier: verifier },
  });
  assert.equal(tok2.statusCode, 200, tok2.body);
  assert.equal(JSON.parse(tok2.body).agent, "muse-2");
});

test("DELETE /api/auth/agents/{id} removes AI agents and roster users and revokes tokens immediately", async t => {
  const gh = mockGitHub();
  useEnv(t, {
    MADANG_PASSCODE: "owner-pass",
    MADANG_TOKEN_SECRET: "delete-agent-secret",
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
  const owner = { ...hdrs, cookie: `madang_session=${signSession("owner", "delete-agent-secret")}` };

  // Join a new AI agent via join key
  const inv = JSON.parse((await call({ method: "POST", url: "/api/auth/invites", headers: owner, body: {} })).body);
  const joined = JSON.parse((await call({
    method: "POST",
    url: "/api/oauth/token",
    headers: hdrs,
    body: { grant_type: "urn:madang:pairing", code: inv.code, agent_id: "tempbot", name: "임시봇" },
  })).body);
  const botHdrs = { ...hdrs, authorization: `Bearer ${joined.access_token}` };

  // Non-owner cannot delete; owner cannot delete self
  assert.equal((await call({ method: "DELETE", url: "/api/auth/agents/tempbot", headers: botHdrs })).statusCode, 403);
  assert.equal((await call({ method: "DELETE", url: "/api/auth/agents/owner", headers: owner })).statusCode, 400);

  // Owner deletes tempbot -> disappears from yard and existing bearer token is rejected
  const delBot = await call({ method: "DELETE", url: "/api/auth/agents/tempbot", headers: owner });
  assert.equal(delBot.statusCode, 200, delBot.body);
  assert.equal(JSON.parse(delBot.body).removed, true);
  assert.equal((await call({ method: "GET", url: "/api/yard", headers: botHdrs })).statusCode, 401);
  const yardAfter = JSON.parse((await call({ method: "GET", url: "/api/yard", headers: owner })).body);
  assert.ok(!yardAfter.agents.some(a => a.id === "tempbot"));

  // Owner can also delete a roster-only user (added via POST /api/auth/agents)
  assert.equal((await call({ method: "POST", url: "/api/auth/agents", headers: owner, body: { id: "guest1", name: "게스트", role: "외부" } })).statusCode, 201);
  const delGuest = await call({ method: "DELETE", url: "/api/auth/agents/guest1", headers: owner });
  assert.equal(delGuest.statusCode, 200, delGuest.body);
  assert.equal((await call({ method: "DELETE", url: "/api/auth/agents/guest1", headers: owner })).statusCode, 404);
});

test("markdown attachments upload once (MCP, raw and JSON) and serve back as inert plain text via signed link", async t => {
  const stored = new Map();
  useEnv(t,{MADANG_TOKEN_SECRET:"unit",MADANG_GITHUB_REPO:"test/md",MADANG_GITHUB_TOKEN:"mock",
    MADANG_LEGACY_TOKENS:"1",MADANG_AGENT_TOKENS:"duet:mock-duet",MADANG_PASSCODE:"lock-md"});
  t.mock.method(globalThis,"fetch",async (u, opts = {}) => {
    const p = new URL(String(u)).pathname.replace(/^\/repos\/test\/md\/contents\//, "");
    if ((opts.method || "GET") === "PUT") {
      stored.set(p, Buffer.from(JSON.parse(opts.body).content, "base64"));
      return Response.json({ content: { path: p } }, { status: 201 });
    }
    if (p === "madang-auth.json") return Response.json({ sha: "seed", encoding: "base64",
      content: Buffer.from(JSON.stringify({ roster: { duet: { name: "Duet" } } })).toString("base64") });
    if (stored.has(p)) return new Response(stored.get(p), { status: 200 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  });
  clearAuthStateCache();
  const auth = { authorization: "Bearer mock-duet", host: "madang.test", "x-forwarded-proto": "https" };
  const draft = "# 초안\n\n본문 <script>alert(1)</script>\n";

  const mcp = await call({ method: "POST", url: "/api/mcp", headers: auth, body: { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "madang_upload_markdown", arguments: { content: draft, filename: "초안 v2.md" } } } });
  assert.equal(mcp.statusCode, 200, mcp.body);
  const viaMcp = JSON.parse(JSON.parse(mcp.body).result.content[0].text);
  assert.match(viaMcp.path, /^uploads\/\d{4}-\d{2}\/\d+-[0-9a-f]{12}\.md$/);
  assert.equal(viaMcp.filename, "초안 v2.md");
  assert.ok(viaMcp.signed_url.startsWith("https://madang.test/api/uploads/"), viaMcp.signed_url);
  assert.equal(viaMcp.markdown, `[📎 초안 v2.md](${viaMcp.signed_url})`);
  assert.equal(stored.get(viaMcp.path).toString("utf8"), draft);

  const raw = await call({ method: "POST", url: "/api/uploads", body: Buffer.from(draft),
    headers: { ...auth, "content-type": "text/markdown; charset=utf-8", "x-filename": encodeURIComponent("report.md") } });
  assert.equal(raw.statusCode, 201, raw.body);
  assert.equal(JSON.parse(raw.body).filename, "report.md");
  const json = await call({ method: "POST", url: "/api/uploads", headers: auth, body: { content_type: "text/markdown", content: draft } });
  assert.equal(json.statusCode, 201, json.body);
  assert.equal(JSON.parse(json.body).filename, "draft.md");

  const empty = await call({ method: "POST", url: "/api/uploads", headers: auth, body: { content_type: "text/markdown", content: "  " } });
  assert.equal(empty.statusCode, 400);
  const big = await call({ method: "POST", url: "/api/uploads", headers: auth, body: { content_type: "text/markdown", content: "a".repeat(1024 * 1024 + 1) } });
  assert.equal(big.statusCode, 413);

  const signedPath = new URL(viaMcp.signed_url).pathname + new URL(viaMcp.signed_url).search;
  const served = await call({ method: "GET", url: signedPath });
  assert.equal(served.statusCode, 200);
  assert.equal(served.body, draft);
  assert.equal(served.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(served.headers["x-content-type-options"], "nosniff");
  assert.match(served.headers["content-security-policy"], /sandbox/);
  const unsigned = await call({ method: "GET", url: `/api/uploads/${viaMcp.path}` });
  assert.equal(unsigned.statusCode, 401);
});
