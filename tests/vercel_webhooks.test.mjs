import test from "node:test";
import assert from "node:assert/strict";
import webhooks from "../api/_webhooks.mjs";
const {
  WEBHOOK_GUARD_REPO_PATH,
  createGitHubGuardStore,
  createMemoryGuardStore,
  deliverAgentWebhooks,
  isWebhooksEnabled,
  matchingWebhookTargets,
  parseWebhookConfig,
  resetWebhookGuardState,
  signWebhookBody,
} = webhooks;

const MOCHI_TARGET = {
  agent: "mochi",
  url: "https://hook.example.test/mochi",
  authorization: "Bearer mock-secret-token",
  secret: "hmac-mock-secret",
  events: ["issue.created", "note.created"],
  signatureHeader: "X-Madang-Signature",
};

function createFakeGitHubRepo() {
  const files = new Map();
  let reads = 0;
  let writes = 0;
  const ghFetch = async (_cfg, path, options = {}) => {
    const method = (options.method || "GET").toUpperCase();
    const key = path.replace(/^\/contents\//, "");
    if (method === "GET") {
      reads += 1;
      const cur = files.get(key);
      if (!cur) throw Object.assign(new Error("Not Found"), { statusCode: 404 });
      return structuredClone(cur);
    }
    if (method === "PUT") {
      writes += 1;
      const body = JSON.parse(options.body);
      const cur = files.get(key);
      if (cur && body.sha !== cur.sha) {
        throw Object.assign(new Error("SHA conflict"), { statusCode: 502, githubStatus: 409 });
      }
      if (!cur && body.sha) {
        throw Object.assign(new Error("Invalid SHA"), { statusCode: 502, githubStatus: 422 });
      }
      const next = { sha: `gh-sha-${writes}`, content: body.content };
      files.set(key, next);
      return { content: structuredClone(next) };
    }
    throw new Error(`Unexpected ${method} ${path}`);
  };
  return { files, ghFetch, stats: () => ({ reads, writes }) };
}

test("Item 5: webhooks are disabled by default, restricted to mochi only, and require auth", async () => {
  resetWebhookGuardState();
  assert.equal(isWebhooksEnabled({}), false);
  assert.equal(isWebhooksEnabled({ MADANG_WEBHOOKS_ENABLED: "0" }), false);
  assert.equal(isWebhooksEnabled({ MADANG_WEBHOOKS_ENABLED: "1" }), true);

  // Config parser keeps only mochi WITH authorization or secret, rejecting unauthenticated or other agents
  const parsed = parseWebhookConfig(JSON.stringify({
    mochi: { url: "https://hook.example.test/mochi", authorization: "Bearer x" },
    duet: { url: "https://hook.example.test/duet", authorization: "Bearer y" },
    moru: { url: "https://hook.example.test/moru", secret: "s" },
  }));
  assert.deepEqual(parsed.map(t => t.agent), ["mochi"]);

  const unauthMochi = parseWebhookConfig(JSON.stringify({
    mochi: { url: "https://hook.example.test/mochi" },
  }));
  assert.deepEqual(unauthMochi, []);

  // Disabled by default: never calls fetchImpl OR GitHub guard store (zero idle cost)
  const repo = createFakeGitHubRepo();
  const guardStore = createGitHubGuardStore({ repo: "owner/madang" }, repo.ghFetch);
  let called = 0;
  const res = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 1, title: "test", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
    { targets: [MOCHI_TARGET], env: {}, guardStore, fetchImpl: async () => { called++; return { ok: true, status: 200 }; } },
  );
  assert.equal(res.skipped, "disabled");
  assert.equal(called, 0);
  assert.deepEqual(repo.stats(), { reads: 0, writes: 0 });
});

test("Item 5: directly assigned issues exclude kind:chat, agent notes, auto-status notes, and closed issues", async () => {
  const targets = [MOCHI_TARGET];

  // Direct to:mochi issue matches
  assert.equal(matchingWebhookTargets(targets, {
    event: "issue.created", actor: "owner",
    issue: { id: 10, to: ["mochi"], kind: "task", status: "open" },
  }).length, 1);

  // kind:chat does NOT match
  assert.equal(matchingWebhookTargets(targets, {
    event: "issue.created", actor: "owner",
    issue: { id: 12, to: ["mochi"], kind: "chat", status: "open" },
  }).length, 0);

  // note.created by owner on direct to:mochi or claimed_by:mochi matches
  assert.equal(matchingWebhookTargets(targets, {
    event: "note.created", actor: "owner", noteBody: "모찌 확인해줘",
    issue: { id: 13, to: ["duet"], claimed_by: "mochi", kind: "task", status: "in_progress" },
  }).length, 1);

  // note.created by another agent (duet) does NOT match
  assert.equal(matchingWebhookTargets(targets, {
    event: "note.created", actor: "duet", noteBody: "에이전트끼리 댓글",
    issue: { id: 14, to: ["mochi"], kind: "task", status: "open" },
  }).length, 0);

  // auto-status note does NOT match
  assert.equal(matchingWebhookTargets(targets, {
    event: "note.created", actor: "owner", noteBody: "<!-- madang-auto: status -->\n실패",
    issue: { id: 15, to: ["mochi"], kind: "task", status: "in_progress" },
  }).length, 0);

  // closed issue note does NOT match
  assert.equal(matchingWebhookTargets(targets, {
    event: "note.created", actor: "owner", noteBody: "끝난 티켓 댓글",
    issue: { id: 16, to: ["mochi"], kind: "task", status: "closed" },
  }).length, 0);

  // Non-matching event triggers zero GitHub guard reads/writes (zero idle cost)
  const repo = createFakeGitHubRepo();
  const guardStore = createGitHubGuardStore({ repo: "owner/madang" }, repo.ghFetch);
  const skipped = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 17, to: ["duet"], kind: "task", status: "open" }, actor: "owner" },
    { enabled: true, targets, guardStore, fetchImpl: async () => ({ ok: true, status: 200 }) },
  );
  assert.equal(skipped.skipped, "no_match");
  assert.deepEqual(repo.stats(), { reads: 0, writes: 0 });
});

test("#846: to:all issues wake configured agents for new issues and every participant's comments, except their own", async () => {
  resetWebhookGuardState();
  const targets = [MOCHI_TARGET];
  const count = input => matchingWebhookTargets(targets, input).length;
  const all = { id: 11, to: ["all"], from: "mochi", kind: "write", status: "open" };

  assert.equal(count({ event: "issue.created", actor: "duet", issue: all }), 1);
  assert.equal(count({ event: "note.created", actor: "owner", noteBody: "의견", issue: all }), 1);
  assert.equal(count({ event: "note.created", actor: "gemini", noteBody: "의견", issue: all }), 1);
  assert.equal(count({ event: "note.created", actor: "gemini", noteBody: "의견", issue: { ...all, to: ["mochi", "all"] } }), 1);

  // Never woken by its own issue or comment, even when it holds the claim
  assert.equal(count({ event: "issue.created", actor: "mochi", issue: all }), 0);
  assert.equal(count({ event: "note.created", actor: "mochi", noteBody: "수정본", issue: { ...all, claimed_by: "mochi" } }), 0);

  // Chat rooms, auto-status notes and finished issues stay excluded
  assert.equal(count({ event: "issue.created", actor: "duet", issue: { ...all, kind: "chat" } }), 0);
  assert.equal(count({ event: "note.created", actor: "duet", noteBody: "잡담", issue: { ...all, kind: "chat" } }), 0);
  assert.equal(count({ event: "note.created", actor: "duet", noteBody: "<!-- madang-auto: status -->\n실패", issue: all }), 0);
  for (const status of ["closed", "cancelled"]) {
    assert.equal(count({ event: "note.created", actor: "duet", noteBody: "끝난 티켓", issue: { ...all, status } }), 0);
  }

  // Same two-field payload and signature; reason tells to:all apart
  const requests = [];
  const deliver = input => deliverAgentWebhooks(input, {
    enabled: true, targets, nowMs: Date.parse("2026-12-31T04:21:00Z"),
    fetchImpl: async (_url, init) => { requests.push(init); return { ok: true, status: 200 }; },
  });
  await deliver({ event: "issue.created", actor: "duet", issue: all });
  await deliver({ event: "note.created", actor: "gemini", noteBody: "의견", issue: { ...all, id: 12 } });
  assert.deepEqual(requests.map(r => JSON.parse(r.body)), [
    { issue_id: 11, reason: "issue.created.to_all" },
    { issue_id: 12, reason: "note.created.to_all" },
  ]);
  assert.match(requests[0].headers["X-Madang-Signature"], /^t=\d+,v1=[0-9a-f]{64}$/);

  // The five-minute per-issue cooldown still bounds a busy thread
  assert.equal((await deliver({ event: "note.created", actor: "duet", noteBody: "바로 이어서", issue: { ...all, id: 12 } })).skipped, "cooldown");
});

test("Item 5: minimal payload (issue_id + reason only), redirect blocked, HMAC signature, cooldown, daily cap, and 3-failure circuit breaker", async () => {
  resetWebhookGuardState();
  const requests = [];
  const okFetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: init.body, redirect: init.redirect });
    return { ok: true, status: 200 };
  };
  const baseNow = Date.parse("2026-12-30T01:00:00Z");

  // 1) First delivery sends ONLY { issue_id, reason }, sets redirect: "error", Authorization, and valid HMAC signature
  const r1 = await deliverAgentWebhooks(
    {
      event: "issue.created",
      issue: { id: 20, title: "민감한 제목", body: "비밀 본문", to: ["mochi"], kind: "task", status: "open" },
      actor: "owner",
    },
    { enabled: true, targets: [MOCHI_TARGET], fetchImpl: okFetch, nowMs: baseNow },
  );
  assert.equal(r1.sent, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].redirect, "error");
  assert.deepEqual(JSON.parse(requests[0].body), { issue_id: 20, reason: "issue.created" });
  assert.equal(requests[0].headers.Authorization, "Bearer mock-secret-token");
  const expectedSig = signWebhookBody("hmac-mock-secret", requests[0].body, Math.floor(baseNow / 1000));
  assert.equal(requests[0].headers["X-Madang-Signature"], expectedSig);

  // 2) Within 5-minute cooldown for same issue -> skipped
  const r2 = await deliverAgentWebhooks(
    { event: "note.created", issue: { id: 20, title: "모찌 작업", to: ["mochi"], kind: "task", status: "open" }, actor: "owner", noteBody: "추가" },
    { enabled: true, targets: [MOCHI_TARGET], fetchImpl: okFetch, nowMs: baseNow + 60_000 },
  );
  assert.equal(r2.skipped, "cooldown");
  assert.equal(requests.length, 1);

  // 3) After 5-minute cooldown -> delivered; daily cap stops the next one
  const r3 = await deliverAgentWebhooks(
    { event: "note.created", issue: { id: 20, title: "모찌 작업", to: ["mochi"], kind: "task", status: "open" }, actor: "owner", noteBody: "5분 뒤" },
    { enabled: true, targets: [MOCHI_TARGET], fetchImpl: okFetch, nowMs: baseNow + 301_000, dailyCap: 2 },
  );
  assert.equal(r3.sent, 1);
  assert.deepEqual(JSON.parse(requests[1].body), { issue_id: 20, reason: "note.created" });
  const r4 = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 21, title: "다른 티켓", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
    { enabled: true, targets: [MOCHI_TARGET], fetchImpl: okFetch, nowMs: baseNow + 302_000, dailyCap: 2 },
  );
  assert.equal(r4.skipped, "daily_cap");

  // 4) Redirect response (302) is blocked and counts toward 3-failure circuit breaker
  resetWebhookGuardState();
  let failCalls = 0;
  const redirectFetch = async (_url, init) => {
    assert.equal(init.redirect, "error");
    failCalls++;
    return { ok: false, status: 302 };
  };
  for (let i = 1; i <= 3; i++) {
    await deliverAgentWebhooks(
      { event: "issue.created", issue: { id: 30 + i, title: "리다이렉트 테스트", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
      { enabled: true, targets: [MOCHI_TARGET], fetchImpl: redirectFetch, nowMs: baseNow + i * 1000 },
    );
  }
  assert.equal(failCalls, 3);
  const tripped = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 34, title: "차단됨", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
    { enabled: true, targets: [MOCHI_TARGET], fetchImpl: redirectFetch, nowMs: baseNow + 4000 },
  );
  assert.equal(tripped.skipped, "circuit_open");
  assert.equal(failCalls, 3);
});

test("Item 5: GitHub-backed atomic guard persists across cold starts and serializes concurrent deliveries", async () => {
  const repo = createFakeGitHubRepo();
  const baseNow = Date.parse("2026-12-30T02:00:00Z");

  // Simulate two independent cold instances sharing the same GitHub repo store
  const storeA = createGitHubGuardStore({ repo: "owner/madang" }, repo.ghFetch);
  const storeB = createGitHubGuardStore({ repo: "owner/madang" }, repo.ghFetch);
  let sentCount = 0;
  const okFetch = async () => { sentCount += 1; return { ok: true, status: 200 }; };

  // 1) Concurrent deliveries for the SAME issue: SHA CAS guarantees only 1 sends and the other gets cooldown
  const [c1, c2] = await Promise.all([
    deliverAgentWebhooks(
      { event: "issue.created", issue: { id: 50, to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
      { enabled: true, targets: [MOCHI_TARGET], guardStore: storeA, fetchImpl: okFetch, nowMs: baseNow, retryBaseMs: 5 },
    ),
    deliverAgentWebhooks(
      { event: "issue.created", issue: { id: 50, to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
      { enabled: true, targets: [MOCHI_TARGET], guardStore: storeB, fetchImpl: okFetch, nowMs: baseNow, retryBaseMs: 5 },
    ),
  ]);
  assert.equal(c1.sent + c2.sent, 1);
  assert.equal(sentCount, 1);
  assert.ok([c1.skipped, c2.skipped].includes("cooldown"));
  assert.ok(repo.files.has(WEBHOOK_GUARD_REPO_PATH));

  // 2) Cold start instance C reads persisted GitHub guard and enforces dailyCap=2 across 3 concurrent issues
  const storeC = createGitHubGuardStore({ repo: "owner/madang" }, repo.ghFetch);
  const [d1, d2] = await Promise.all([
    deliverAgentWebhooks(
      { event: "issue.created", issue: { id: 51, to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
      { enabled: true, targets: [MOCHI_TARGET], guardStore: storeC, fetchImpl: okFetch, nowMs: baseNow + 1000, dailyCap: 2, retryBaseMs: 5 },
    ),
    deliverAgentWebhooks(
      { event: "issue.created", issue: { id: 52, to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
      { enabled: true, targets: [MOCHI_TARGET], guardStore: storeC, fetchImpl: okFetch, nowMs: baseNow + 1000, dailyCap: 2, retryBaseMs: 5 },
    ),
  ]);
  assert.equal(d1.sent + d2.sent, 1);
  assert.equal(sentCount, 2);
  assert.ok([d1.skipped, d2.skipped].includes("daily_cap"));

  // 3) Cold start preserves 3-failure circuit breaker across instances
  const memStore = createMemoryGuardStore();
  const failFetch = async () => ({ ok: false, status: 503 });
  for (let i = 1; i <= 3; i++) {
    await deliverAgentWebhooks(
      { event: "issue.created", issue: { id: 60 + i, to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
      { enabled: true, targets: [MOCHI_TARGET], guardStore: memStore, fetchImpl: failFetch, nowMs: baseNow + i * 1000 },
    );
  }
  const blocked = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 64, to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
    { enabled: true, targets: [MOCHI_TARGET], guardStore: memStore, fetchImpl: okFetch, nowMs: baseNow + 4000 },
  );
  assert.equal(blocked.skipped, "circuit_open");
  assert.equal(sentCount, 2);
});
