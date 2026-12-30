import test from "node:test";
import assert from "node:assert/strict";
import webhooks from "../api/_webhooks.mjs";
const {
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

test("Item 5: webhooks are disabled by default and restricted to mochi only", async () => {
  resetWebhookGuardState();
  assert.equal(isWebhooksEnabled({}), false);
  assert.equal(isWebhooksEnabled({ MADANG_WEBHOOKS_ENABLED: "0" }), false);
  assert.equal(isWebhooksEnabled({ MADANG_WEBHOOKS_ENABLED: "1" }), true);

  // Config parser keeps only mochi and ignores other agents
  const parsed = parseWebhookConfig(JSON.stringify({
    mochi: { url: "https://hook.example.test/mochi", authorization: "Bearer x" },
    duet: { url: "https://hook.example.test/duet", authorization: "Bearer y" },
    moru: { url: "https://hook.example.test/moru" },
  }));
  assert.deepEqual(parsed.map(t => t.agent), ["mochi"]);

  // Disabled by default: never calls fetchImpl even with matching issue
  let called = 0;
  const res = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 1, title: "test", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
    { targets: [MOCHI_TARGET], env: {}, fetchImpl: async () => { called++; return { ok: true, status: 200 }; } },
  );
  assert.equal(res.skipped, "disabled");
  assert.equal(called, 0);
});

test("Item 5: narrow trigger rules exclude to:all, kind:chat, agent-to-agent notes, auto-status notes, and closed issues", () => {
  const targets = [MOCHI_TARGET];

  // Direct to:mochi issue matches
  assert.equal(matchingWebhookTargets(targets, {
    event: "issue.created", actor: "owner",
    issue: { id: 10, to: ["mochi"], kind: "task", status: "open" },
  }).length, 1);

  // to:all does NOT match
  assert.equal(matchingWebhookTargets(targets, {
    event: "issue.created", actor: "owner",
    issue: { id: 11, to: ["all"], kind: "task", status: "open" },
  }).length, 0);

  // kind:chat does NOT match
  assert.equal(matchingWebhookTargets(targets, {
    event: "issue.created", actor: "owner",
    issue: { id: 12, to: ["mochi"], kind: "chat", status: "open" },
  }).length, 0);

  // note.created by owner on to:mochi or claimed_by:mochi matches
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
});

test("Item 5: mocked delivery verifies HMAC signature, 5-min per-issue cooldown, daily cap, and 3-failure circuit breaker", async () => {
  resetWebhookGuardState();
  const requests = [];
  const okFetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: init.body });
    return { ok: true, status: 200 };
  };
  const baseNow = Date.parse("2026-12-30T01:00:00Z");

  // 1) First delivery succeeds with Authorization & valid HMAC signature
  const r1 = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 20, title: "모찌 작업", body: "내용", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
    { enabled: true, targets: [MOCHI_TARGET], fetchImpl: okFetch, nowMs: baseNow },
  );
  assert.equal(r1.sent, 1);
  assert.equal(requests.length, 1);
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
  const r4 = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 21, title: "다른 티켓", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
    { enabled: true, targets: [MOCHI_TARGET], fetchImpl: okFetch, nowMs: baseNow + 302_000, dailyCap: 2 },
  );
  assert.equal(r4.skipped, "daily_cap");

  // 4) Circuit breaker trips after 3 consecutive failures
  resetWebhookGuardState();
  let failCalls = 0;
  const failFetch = async () => { failCalls++; return { ok: false, status: 503 }; };
  for (let i = 1; i <= 3; i++) {
    await deliverAgentWebhooks(
      { event: "issue.created", issue: { id: 30 + i, title: "실패 테스트", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
      { enabled: true, targets: [MOCHI_TARGET], fetchImpl: failFetch, nowMs: baseNow + i * 1000 },
    );
  }
  assert.equal(failCalls, 3);
  const tripped = await deliverAgentWebhooks(
    { event: "issue.created", issue: { id: 34, title: "차단됨", to: ["mochi"], kind: "task", status: "open" }, actor: "owner" },
    { enabled: true, targets: [MOCHI_TARGET], fetchImpl: failFetch, nowMs: baseNow + 4000 },
  );
  assert.equal(tripped.skipped, "circuit_open");
  assert.equal(failCalls, 3);
});
