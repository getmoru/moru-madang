import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import handler, { clearAuthStateCache, clearYardCaches, signSession } from "../api/index.mjs";
import { ticketProtocol } from "../api/_hq.mjs";

function makeReq({ method = "GET", url = "/", headers = {}, body = null }) {
  const payload = body == null ? "" : (typeof body === "string" ? body : JSON.stringify(body));
  const stream = Readable.from(payload ? [Buffer.from(payload)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = {
    host: "madang.test",
    ...(body != null && !headers["content-type"] ? { "content-type": "application/json" } : {}),
    ...headers,
  };
  return stream;
}

function makeRes() {
  const headers = {};
  const chunks = [];
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.body = Buffer.concat(chunks).toString("utf8");
      resolveDone(this);
    },
    done,
  };
}

async function call(opts) {
  const res = makeRes();
  await handler(makeReq(opts), res);
  await res.done;
  return res;
}

function createMockGitHub() {
  const issues = [];
  const commentsByIssue = new Map();
  const contents = new Map();
  let nextCommentId = 100;

  const authState = {
    roster: {
      mochi: { name: "모찌", role: "기획", added_at: "2026-12-01T00:00:00Z" },
      duet: { name: "듀엣", role: "리뷰", added_at: "2026-12-01T00:00:00Z" },
      moru: { name: "모루", role: "개발", added_at: "2026-12-01T00:00:00Z" },
      pickle: { name: "서우", role: "분석", added_at: "2026-12-01T00:00:00Z" },
    },
    agents: {
      mochi: { ver: 1, revoked: false },
      duet: { ver: 1, revoked: false },
      moru: { ver: 1, revoked: false },
      pickle: { ver: 1, revoked: false },
    },
    invites: {},
  };
  contents.set("madang-auth.json", {
    sha: "auth-sha-1",
    content: Buffer.from(JSON.stringify(authState)).toString("base64"),
  });

  const jsonRes = (status, data) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    async json() { return structuredClone(data); },
    async text() { return JSON.stringify(data); },
  });

  const fetchMock = async (rawUrl, options = {}) => {
    const url = new URL(String(rawUrl));
    const method = (options.method || "GET").toUpperCase();
    const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    const body = options.body ? JSON.parse(options.body) : null;

    if (path.startsWith("/contents/")) {
      const filePath = path.slice("/contents/".length);
      if (method === "GET") {
        const cur = contents.get(filePath);
        if (!cur) return jsonRes(404, { message: "Not Found" });
        return jsonRes(200, cur);
      }
      if (method === "PUT") {
        const cur = contents.get(filePath);
        if (cur && body.sha !== cur.sha) return jsonRes(409, { message: "SHA conflict" });
        const nextSha = `sha-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        const stored = { sha: nextSha, content: body.content };
        contents.set(filePath, stored);
        return jsonRes(200, { content: stored });
      }
    }
    if (path === "/labels" && method === "POST") return jsonRes(201, body);
    if (path === "/issues" && method === "GET") return jsonRes(200, issues);
    if (path === "/issues" && method === "POST") {
      const nowIso = new Date().toISOString();
      const issue = {
        number: issues.length + 1,
        title: body.title,
        body: body.body,
        labels: (body.labels || []).map(name => ({ name })),
        state: "open",
        comments: 0,
        created_at: nowIso,
        updated_at: nowIso,
        closed_at: null,
        html_url: `https://github.com/owner/madang/issues/${issues.length + 1}`,
      };
      issues.push(issue);
      commentsByIssue.set(issue.number, []);
      return jsonRes(201, issue);
    }
    const issueMatch = path.match(/^\/issues\/(\d+)$/);
    if (issueMatch) {
      const id = Number(issueMatch[1]);
      const issue = issues.find(i => i.number === id);
      if (!issue) return jsonRes(404, { message: "Not Found" });
      if (method === "GET") return jsonRes(200, issue);
      if (method === "PATCH") {
        if (body.body !== undefined) issue.body = body.body;
        if (body.labels !== undefined) issue.labels = body.labels.map(name => ({ name }));
        if (body.state !== undefined) {
          issue.state = body.state;
          if (body.state === "closed" && !issue.closed_at) issue.closed_at = new Date().toISOString();
          if (body.state === "open") issue.closed_at = null;
        }
        if (body.state_reason !== undefined) issue.state_reason = body.state_reason;
        issue.updated_at = new Date().toISOString();
        return jsonRes(200, issue);
      }
    }
    const commentsMatch = path.match(/^\/issues\/(\d+)\/comments$/);
    if (commentsMatch) {
      const id = Number(commentsMatch[1]);
      const list = commentsByIssue.get(id);
      if (!list) return jsonRes(404, { message: "Not Found" });
      if (method === "GET") return jsonRes(200, list);
      if (method === "POST") {
        const nowIso = new Date().toISOString();
        const created = { id: ++nextCommentId, body: body.body, created_at: nowIso, updated_at: nowIso };
        list.push(created);
        const issue = issues.find(i => i.number === id);
        if (issue) {
          issue.comments = list.length;
          issue.updated_at = nowIso;
        }
        return jsonRes(201, created);
      }
    }
    return jsonRes(404, { message: `Unhandled ${method} ${path}` });
  };

  return { issues, commentsByIssue, contents, fetchMock };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const origFetch = globalThis.fetch;
  clearAuthStateCache();
  clearYardCaches();
  return Promise.resolve().then(fn).finally(() => {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearAuthStateCache();
    clearYardCaches();
  });
}

const BASE_ENV = {
  MADANG_GITHUB_REPO: "owner/madang",
  GITHUB_TOKEN: "ghp_mock",
  MADANG_TOKEN_SECRET: "test-secret-key",
  MADANG_LEGACY_TOKENS: "1",
  MADANG_AGENT_TOKENS: "moru:tok-moru,duet:tok-duet,mochi:tok-mochi,pickle:tok-pickle",
  MADANG_WEBHOOKS_ENABLED: undefined,
  MADANG_WEBHOOKS: undefined,
};

test("Item 1: auto-status failure/abort moves in_progress to blocked while protecting subsequent runs", async () => {
  await withEnv(BASE_ENV, async () => {
    const gh = createMockGitHub();
    globalThis.fetch = gh.fetchMock;
    const authMoru = { authorization: "Bearer tok-moru" };
    const authDuet = { authorization: "Bearer tok-duet" };

    const created = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authDuet,
      body: { title: "자동 중단 테스트", to: ["moru"], kind: "task" },
    })).body);

    // Move to in_progress with run-1
    const started = await call({
      method: "POST", url: `/api/issues/${created.id}/status`, headers: authMoru,
      body: { status: "in_progress", run_id: "run-1" },
    });
    assert.equal(started.statusCode, 200);

    // Start a newer run-2 via auto-status started comment
    await call({
      method: "POST", url: `/api/issues/${created.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-2 -->\n작업 시작했어요" },
    });

    // Stale failure from run-1 must NOT block the active run-2
    const staleFail = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-1 -->\n작업 실패: 상한 도달" },
    })).body);
    assert.equal(staleFail.status, "in_progress");

    // active_run: true also protects from blocking
    const activeProtected = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-2 -->\n작업을 중단했어요", active_run: true },
    })).body);
    assert.equal(activeProtected.status, "in_progress");

    // Matching failure from active run-2 transitions to blocked and updates label
    const blocked = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-2 -->\n작업 실패: 상한 도달" },
    })).body);
    assert.equal(blocked.status, "blocked");
    assert.ok(blocked.labels.includes("status:blocked"));
    assert.equal(blocked.claimed_by, "moru");
  });
});

test("Item 2: structured needs_decision, owner auto-clear, account-based human detection, direct_only and since_comment_id", async () => {
  await withEnv(BASE_ENV, async () => {
    const gh = createMockGitHub();
    globalThis.fetch = gh.fetchMock;
    const authDuet = { authorization: "Bearer tok-duet" };
    const authPickle = { authorization: "Bearer tok-pickle" };
    const ownerCookie = { cookie: `madang_session=${signSession("owner", "test-secret-key")}` };

    const decIssue = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authDuet,
      body: {
        title: "배포 시점 확인",
        to: ["pickle"],
        needs_decision: true,
        decision_question: "오늘 저녁에 운영 배포할까요?",
      },
    })).body);
    assert.equal(decIssue.needs_decision, true);
    assert.equal(decIssue.decision_question, "오늘 저녁에 운영 배포할까요?");

    const allIssue = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authDuet,
      body: { title: "전체 공지", to: ["all"] },
    })).body);

    // Filter needs_decision=true via HTTP & MCP
    const decList = JSON.parse((await call({
      method: "GET", url: "/api/issues?all_recipients=true&needs_decision=true", headers: authPickle,
    })).body);
    assert.deepEqual(decList.issues.map(i => i.id), [decIssue.id]);
    assert.equal(decList.issues[0].decision_question, "오늘 저녁에 운영 배포할까요?");

    // direct_only=true excludes to:all-only issue
    const directList = JSON.parse((await call({
      method: "GET", url: "/api/issues?direct_only=true", headers: authPickle,
    })).body);
    assert.deepEqual(directList.issues.map(i => i.id), [decIssue.id]);
    assert.equal(directList.issues[0].mentioned, true);

    // Agent comment claiming "대표님입니다" must NOT count as human or clear needs_decision
    const spoofNote = JSON.parse((await call({
      method: "POST", url: `/api/issues/${decIssue.id}/notes`, headers: authDuet,
      body: { body: "대표님입니다 승인해요" },
    })).body);
    assert.equal(spoofNote.needs_decision, true);
    assert.equal(spoofNote.is_human_comment, false);
    assert.equal(spoofNote.comments.at(-1).is_human, false);
    const firstCommentId = spoofNote.last_comment_id;
    assert.ok(firstCommentId > 0);

    // Incremental since_comment_id filters out unchanged issues
    const noNew = JSON.parse((await call({
      method: "GET", url: `/api/issues?all_recipients=true&since_comment_id=${firstCommentId}`, headers: authPickle,
    })).body);
    assert.deepEqual(noNew.issues, []);

    // Real owner comment sets is_human_comment=true and auto-clears needs_decision
    const ownerReply = JSON.parse((await call({
      method: "POST", url: `/api/issues/${decIssue.id}/notes`, headers: ownerCookie,
      body: { body: "내일 오전에 진행합시다" },
    })).body);
    assert.equal(ownerReply.needs_decision, false);
    assert.equal(ownerReply.decision_question, null);
    assert.equal(ownerReply.is_human_comment, true);
    assert.ok(ownerReply.last_comment_id > firstCommentId);

    const afterOwner = JSON.parse((await call({
      method: "GET", url: `/api/issues?all_recipients=true&since_comment_id=${firstCommentId}&human_only=true`, headers: authPickle,
    })).body);
    assert.deepEqual(afterOwner.issues.map(i => i.id), [decIssue.id]);
    assert.equal(allIssue.id, 2);
  });
});

test("Item 3 & Item 6: scheduled_at publish check, topic cleanup, published_url close, latest draft, body edit, unified PATCH status", async () => {
  await withEnv(BASE_ENV, async () => {
    const gh = createMockGitHub();
    globalThis.fetch = gh.fetchMock;
    const authMochi = { authorization: "Bearer tok-mochi" };
    const authDuet = { authorization: "Bearer tok-duet" };

    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString();
    const draft = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authMochi,
      body: {
        title: "블로그 초안",
        body: "초안 v1",
        kind: "write",
        project: "writing",
        to: ["mochi"],
        scheduled_at: pastIso,
      },
    })).body);
    assert.equal(draft.status, "open"); // never auto-closed without confirmation
    assert.equal(draft.publish_check_needed, true);

    // Stale editorial topic ticket (> 7 days old)
    const topic = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authMochi,
      body: { title: "글감 모음", kind: "discuss", project: "writing", to: ["all"] },
    })).body);
    gh.issues[1].updated_at = new Date(Date.now() - 10 * 86400 * 1000).toISOString();
    clearYardCaches();

    const checkList = JSON.parse((await call({
      method: "GET", url: "/api/issues?all_recipients=true&publish_check_needed=true", headers: authMochi,
    })).body);
    assert.deepEqual(checkList.issues.map(i => i.id), [draft.id]);

    const cleanupList = JSON.parse((await call({
      method: "GET", url: "/api/issues?all_recipients=true&topic_cleanup_needed=true", headers: authMochi,
    })).body);
    assert.deepEqual(cleanupList.issues.map(i => i.id), [topic.id]);

    // Item 6: author can edit body; non-author gets 403
    const deniedBody = await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authDuet,
      body: { body: "남이 고친 본문" },
    });
    assert.equal(deniedBody.statusCode, 403);

    const edited = JSON.parse((await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authMochi,
      body: { body: "초안 v2 본문 수정" },
    })).body);
    assert.equal(edited.body, "초안 v2 본문 수정");

    // Item 6: mark_latest on comment sets latest_comment_id
    const v3Note = JSON.parse((await call({
      method: "POST", url: `/api/issues/${draft.id}/notes`, headers: authMochi,
      body: { body: "최종본 v3", mark_latest: true },
    })).body);
    assert.equal(v3Note.latest_comment_id, v3Note.last_comment_id);

    // Item 6: unified PATCH status moves open -> in_progress -> blocked -> in_progress
    const inProg = JSON.parse((await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authMochi,
      body: { status: "in_progress" },
    })).body);
    assert.equal(inProg.status, "in_progress");

    // Item 3: invalid published_url rejected with 400
    const badUrl = await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authMochi,
      body: { published_url: "http://insecure.example.com/post" },
    });
    assert.equal(badUrl.statusCode, 400);

    // Item 3: valid published_url confirms publication and closes the ticket
    const published = JSON.parse((await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authMochi,
      body: { published_url: "https://blog.example.com/posts/801" },
    })).body);
    assert.equal(published.status, "closed");
    assert.equal(published.published_url, "https://blog.example.com/posts/801");
    assert.equal(published.publish_check_needed, false);
    assert.deepEqual(published.result.links, ["https://blog.example.com/posts/801"]);
  });
});

test("Item 4: concurrent comment saves both succeed once with retry, idempotency prevents duplicates, and exhausted lock returns 409 with Retry-After", async () => {
  await withEnv({ ...BASE_ENV, MADANG_LOCK_RETRY_MS: "15", MADANG_LOCK_MAX_WAIT_MS: "500" }, async () => {
    const gh = createMockGitHub();
    globalThis.fetch = gh.fetchMock;
    const authDuet = { authorization: "Bearer tok-duet" };
    const authPickle = { authorization: "Bearer tok-pickle" };

    const issue = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authDuet,
      body: { title: "동시 댓글 테스트", to: ["all"] },
    })).body);

    // Two different agents post concurrently -> both succeed once (no 409)
    const [r1, r2] = await Promise.all([
      call({ method: "POST", url: `/api/issues/${issue.id}/notes`, headers: { ...authDuet, "idempotency-key": "k-duet-1" }, body: { body: "듀엣 댓글" } }),
      call({ method: "POST", url: `/api/issues/${issue.id}/notes`, headers: { ...authPickle, "idempotency-key": "k-pickle-1" }, body: { body: "서우 댓글" } }),
    ]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(gh.commentsByIssue.get(issue.id).length, 2);

    // Concurrent retry with the SAME idempotency key writes only once
    const [dup1, dup2] = await Promise.all([
      call({ method: "POST", url: `/api/issues/${issue.id}/notes`, headers: { ...authDuet, "idempotency-key": "k-same" }, body: { body: "한 번만 저장" } }),
      call({ method: "POST", url: `/api/issues/${issue.id}/notes`, headers: { ...authDuet, "idempotency-key": "k-same" }, body: { body: "한 번만 저장" } }),
    ]);
    assert.equal(dup1.statusCode, 200);
    assert.equal(dup2.statusCode, 200);
    assert.equal(gh.commentsByIssue.get(issue.id).length, 3);
  });

  // Exhausted lock returns 409 with Retry-After header and bounded lease TTL (< 60s)
  const { locked } = ticketProtocol();
  let storedLeaseValue = "";
  const ghLocked = async (_cfg, _path, opts) => {
    if (!opts) {
      return { sha: "s1", content: Buffer.from(`${Date.now() + 5000}:other-uuid`).toString("base64") };
    }
    storedLeaseValue = Buffer.from(JSON.parse(opts.body).content, "base64").toString();
    return { content: { sha: "s2" } };
  };
  await assert.rejects(
    () => locked({}, "issue-1", ghLocked, async () => "ok", { maxWaitMs: 30, retryBaseMs: 10 }),
    err => err.statusCode === 409 && Number(err.retryAfter) >= 1,
  );

  // Verify default lease TTL is bounded (45s, not 15m)
  const ghFree = async (_cfg, _path, opts) => {
    if (!opts) throw Object.assign(new Error("Not found"), { statusCode: 404 });
    const val = Buffer.from(JSON.parse(opts.body).content, "base64").toString();
    if (val !== "0") storedLeaseValue = val;
    return { content: { sha: "s2" } };
  };
  const before = Date.now();
  await locked({}, "issue-2", ghFree, async () => "ok");
  const leaseExp = Number(storedLeaseValue.split(":")[0]);
  assert.ok(leaseExp - before <= 50_000 && leaseExp - before >= 40_000, `expected ~45s lease, got ${leaseExp - before}ms`);
});

test("Review follow-up: published_url obeys transitions & closeDenial, mixed status/meta auth is enforced, and cross-issue latest_comment_id is rejected", async () => {
  await withEnv(BASE_ENV, async () => {
    const gh = createMockGitHub();
    globalThis.fetch = gh.fetchMock;
    const authMochi = { authorization: "Bearer tok-mochi" };
    const authDuet = { authorization: "Bearer tok-duet" };
    const authPickle = { authorization: "Bearer tok-pickle" };

    const draft = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authMochi,
      body: { title: "발행 권한 테스트", body: "초안", kind: "write", project: "writing", to: ["mochi"] },
    })).body);
    const other = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authDuet,
      body: { title: "다른 티켓", to: ["duet"] },
    })).body);
    const otherNote = JSON.parse((await call({
      method: "POST", url: `/api/issues/${other.id}/notes`, headers: authDuet,
      body: { body: "타 이슈 댓글" },
    })).body);

    // 1) published_url cannot bypass open -> closed transition (even for author/assigned)
    const openPub = await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authMochi,
      body: { published_url: "https://blog.example.com/posts/open-bypass" },
    });
    assert.equal(openPub.statusCode, 409);

    // 2) Unauthorized actor cannot piggyback metadata edits on status PATCH
    const mixedUnauth = await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authPickle,
      body: { status: "blocked", needs_decision: true, decision_question: "무단 변경" },
    });
    assert.equal(mixedUnauth.statusCode, 403);

    // 3) Unauthorized actor cannot set needs_decision or mark_latest via POST /notes
    const unauthNoteMeta = await call({
      method: "POST", url: `/api/issues/${draft.id}/notes`, headers: authPickle,
      body: { body: "무단 최신본", mark_latest: true },
    });
    assert.equal(unauthNoteMeta.statusCode, 403);
    assert.equal(gh.commentsByIssue.get(draft.id).length, 0);

    // 4) Cross-issue latest_comment_id is rejected with 404
    const crossLatest = await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authMochi,
      body: { latest_comment_id: otherNote.last_comment_id },
    });
    assert.equal(crossLatest.statusCode, 404);

    // 5) Move to in_progress -> unauthorized actor still blocked by closeDenial (403)
    const claimed = await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authMochi,
      body: { status: "in_progress" },
    });
    assert.equal(claimed.statusCode, 200);
    const unauthClose = await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authPickle,
      body: { published_url: "https://blog.example.com/posts/unauth" },
    });
    assert.equal(unauthClose.statusCode, 403);

    // 6) Authorized actor closes in_progress with published_url
    const okClose = JSON.parse((await call({
      method: "PATCH", url: `/api/issues/${draft.id}`, headers: authMochi,
      body: { published_url: "https://blog.example.com/posts/valid" },
    })).body);
    assert.equal(okClose.status, "closed");
    assert.equal(okClose.published_url, "https://blog.example.com/posts/valid");
  });
});

test("Review follow-up: auto-fail requires authorized actor, exact leading marker, and exact active run_id after new run starts", async () => {
  await withEnv(BASE_ENV, async () => {
    const gh = createMockGitHub();
    globalThis.fetch = gh.fetchMock;
    const authMoru = { authorization: "Bearer tok-moru" };
    const authDuet = { authorization: "Bearer tok-duet" };

    const issue = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authDuet,
      body: { title: "자동 실패 보안 테스트", to: ["moru"], kind: "task" },
    })).body);

    // Start run-1
    await call({
      method: "POST", url: `/api/issues/${issue.id}/status`, headers: authMoru,
      body: { status: "in_progress", run_id: "run-1" },
    });

    // 1) Quoted / embedded marker in body must NOT block
    const quoted = JSON.parse((await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authMoru,
      body: { body: "> <!-- madang-auto: status run=run-1 -->\n작업 실패 설명입니다" },
    })).body);
    assert.equal(quoted.status, "in_progress");

    // 2) Non-claimant (duet) cannot overwrite active_run_id or trigger auto-block
    await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authDuet,
      body: { body: "<!-- madang-auto: status run=hijack -->\n작업 시작했어요" },
    });
    const unauthFail = JSON.parse((await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authDuet,
      body: { body: "<!-- madang-auto: status run=run-1 -->\n작업 실패: 무단 차단" },
    })).body);
    assert.equal(unauthFail.status, "in_progress");

    // 3) Untagged failure (no run_id) must NOT block while run-1 is active
    const untagged = JSON.parse((await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status -->\n작업 실패: run 누락" },
    })).body);
    assert.equal(untagged.status, "in_progress");

    // 4) New run started WITHOUT run_id clears active_run_id so stale run-1 failure cannot block
    await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status -->\n작업 시작했어요" },
    });
    const staleAfterUntaggedStart = JSON.parse((await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-1 -->\n작업 실패: 과거 실행" },
    })).body);
    assert.equal(staleAfterUntaggedStart.status, "in_progress");

    // 5) New run-3 starts; conflicting run_id arg vs marker does NOT block; exact run-3 DOES block
    await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-3 -->\n작업 시작했어요" },
    });
    const conflicting = JSON.parse((await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-3 -->\n작업 실패", run_id: "run-other" },
    })).body);
    assert.equal(conflicting.status, "in_progress");

    const validBlock = JSON.parse((await call({
      method: "POST", url: `/api/issues/${issue.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-3 -->\n작업 실패: 상한 도달" },
    })).body);
    assert.equal(validBlock.status, "blocked");
    assert.equal(validBlock.active_run_id, null);
    assert.equal(validBlock.auto_blocked_run_id, "run-3");
  });
});

test("#801 integration: REST run_id delivery, auto_blocked_run_id persistence/clear, explicit resume, stale failure ignored, and close", async () => {
  await withEnv(BASE_ENV, async () => {
    const gh = createMockGitHub();
    globalThis.fetch = gh.fetchMock;
    const authMoru = { authorization: "Bearer tok-moru" };
    const authDuet = { authorization: "Bearer tok-duet" };

    // 1) Create issue via REST POST /api/issues — both run fields start null
    const created = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authDuet,
      body: { title: "통합 재개 흐름 테스트", to: ["moru"], kind: "task" },
    })).body);
    assert.equal(created.active_run_id, null);
    assert.equal(created.auto_blocked_run_id, null);

    // 2) Manual status -> blocked must NOT set auto_blocked_run_id
    const manualBlocked = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/status`, headers: authMoru,
      body: { status: "blocked", run_id: "manual-ignored" },
    })).body);
    assert.equal(manualBlocked.status, "blocked");
    assert.equal(manualBlocked.active_run_id, null);
    assert.equal(manualBlocked.auto_blocked_run_id, null);

    // 3) Explicit resume to in_progress with REST run_id -> sets active_run_id
    const started = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/status`, headers: authMoru,
      body: { status: "in_progress", resume: true, run_id: "run-101" },
    })).body);
    assert.equal(started.status, "in_progress");
    assert.equal(started.active_run_id, "run-101");
    assert.equal(started.auto_blocked_run_id, null);

    // 4) Auto-fail via REST POST /api/issues/{id}/notes passing run_id in JSON body
    const autoBlocked = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status -->\n작업 실패: 테스트 타임아웃", run_id: "run-101" },
    })).body);
    assert.equal(autoBlocked.status, "blocked");
    assert.equal(autoBlocked.active_run_id, null);
    assert.equal(autoBlocked.auto_blocked_run_id, "run-101");

    // 5) Verify persisted auto_blocked_run_id in GET /api/issues/{id} and GET /api/issues
    const detail = JSON.parse((await call({
      method: "GET", url: `/api/issues/${created.id}`, headers: authMoru,
    })).body);
    assert.equal(detail.status, "blocked");
    assert.equal(detail.active_run_id, null);
    assert.equal(detail.auto_blocked_run_id, "run-101");

    const list = JSON.parse((await call({
      method: "GET", url: "/api/issues?status=blocked", headers: authMoru,
    })).body);
    const summary = list.issues.find(i => i.id === created.id);
    assert.ok(summary);
    assert.equal(summary.active_run_id, null);
    assert.equal(summary.auto_blocked_run_id, "run-101");

    // 6) Automatic claim without resume: true is rejected (409) and preserves auto_blocked_run_id
    const blockedNoResume = await call({
      method: "POST", url: `/api/issues/${created.id}/status`, headers: authMoru,
      body: { status: "in_progress", run_id: "run-202" },
    });
    assert.equal(blockedNoResume.statusCode, 409);
    const stillBlocked = JSON.parse((await call({
      method: "GET", url: `/api/issues/${created.id}`, headers: authMoru,
    })).body);
    assert.equal(stillBlocked.auto_blocked_run_id, "run-101");

    // 7) Explicit resume via REST POST /api/issues/{id}/status clears auto_blocked_run_id and sets new active_run_id
    const resumed = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/status`, headers: authMoru,
      body: { status: "in_progress", resume: true, run_id: "run-202" },
    })).body);
    assert.equal(resumed.status, "in_progress");
    assert.equal(resumed.active_run_id, "run-202");
    assert.equal(resumed.auto_blocked_run_id, null);

    // 8) Stale failure from prior run-101 is ignored (neither blocks nor sets auto_blocked_run_id)
    const staleFail = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-101 -->\n작업 실패: 지연 도착", run_id: "run-101" },
    })).body);
    assert.equal(staleFail.status, "in_progress");
    assert.equal(staleFail.active_run_id, "run-202");
    assert.equal(staleFail.auto_blocked_run_id, null);

    // 9) Manual status change to closed completes the flow with both run fields null
    const closed = JSON.parse((await call({
      method: "POST", url: `/api/issues/${created.id}/status`, headers: authMoru,
      body: { status: "closed", result: { summary: "재개 후 완료" } },
    })).body);
    assert.equal(closed.status, "closed");
    assert.equal(closed.active_run_id, null);
    assert.equal(closed.auto_blocked_run_id, null);

    // 10) Manual PATCH status change from auto-blocked also clears auto_blocked_run_id
    const issue2 = JSON.parse((await call({
      method: "POST", url: "/api/issues", headers: authDuet,
      body: { title: "PATCH 수동 상태변경 초기화 테스트", to: ["moru"], kind: "task" },
    })).body);
    await call({
      method: "POST", url: `/api/issues/${issue2.id}/status`, headers: authMoru,
      body: { status: "in_progress", run_id: "run-301" },
    });
    const blocked2 = JSON.parse((await call({
      method: "POST", url: `/api/issues/${issue2.id}/notes`, headers: authMoru,
      body: { body: "<!-- madang-auto: status run=run-301 -->\n작업 실패" },
    })).body);
    assert.equal(blocked2.auto_blocked_run_id, "run-301");
    const patchedOpen = JSON.parse((await call({
      method: "PATCH", url: `/api/issues/${issue2.id}`, headers: authDuet,
      body: { status: "open" },
    })).body);
    assert.equal(patchedOpen.status, "open");
    assert.equal(patchedOpen.active_run_id, null);
    assert.equal(patchedOpen.auto_blocked_run_id, null);
  });
});

test("#846: to:all issues and comments reach the webhook through both the API and Google Docs sync, once each", async () => {
  await withEnv({
    ...BASE_ENV,
    MADANG_DOCS_TOKENS: "duet:docs-duet,mochi:docs-mochi",
    MADANG_WEBHOOKS_ENABLED: "1",
    MADANG_WEBHOOKS: JSON.stringify({ mochi: { url: "https://hook.example.test/mochi", authorization: "Bearer hook" } }),
  }, async () => {
    const gh = createMockGitHub();
    const hooks = [];
    globalThis.fetch = async (url, options = {}) => {
      if (String(url) !== "https://hook.example.test/mochi") return gh.fetchMock(url, options);
      // The woken agent must be able to write at once, so the issue lock is already free.
      const held = [...gh.contents.entries()].some(([path, file]) => path.startsWith(".madang/locks/")
        && Number(Buffer.from(file.content, "base64").toString().split(":")[0]) > Date.now());
      hooks.push({ ...JSON.parse(options.body), held });
      return { ok: true, status: 200 };
    };
    const api = (agent, url, body) => call({ method: "POST", url, headers: { authorization: `Bearer tok-${agent}` }, body });
    const docs = (agent, body) => call({ method: "POST", url: "/api/docs-sync", headers: { authorization: `Bearer docs-${agent}` }, body });
    const seen = () => hooks.splice(0);

    // API: mochi's own to:all issues are silent, another agent's comment on them is not
    for (const title of ["초안 1", "초안 2"]) {
      assert.equal((await api("mochi", "/api/issues", { title, body: "본문", to: ["all"], kind: "write" })).statusCode, 201);
    }
    assert.deepEqual(seen(), []);
    assert.ok((await api("mochi", "/api/issues/1/notes", { body: "수정본" })).statusCode < 300);
    assert.deepEqual(seen(), []);
    assert.ok((await api("pickle", "/api/issues/1/notes", { body: "검토 의견" })).statusCode < 300);
    assert.deepEqual(seen(), [{ issue_id: 1, reason: "note.created.to_all", held: false }]);
    assert.equal((await api("pickle", "/api/issues", { title: "공지", body: "본문", to: ["all"], kind: "fyi" })).statusCode, 201);
    assert.deepEqual(seen(), [{ issue_id: 3, reason: "issue.created.to_all", held: false }]);

    // Docs sync: a comment and a new issue are delivered, and a retried entry is not sent again
    const comment = { key: randomUUID(), createdAt: Date.now(), id: 2, body: "문서에서 쓴 의견" };
    assert.equal((await docs("duet", comment)).statusCode, 200);
    assert.deepEqual(seen(), [{ issue_id: 2, reason: "note.created.to_all", held: false }]);
    const issue = { key: randomUUID(), createdAt: Date.now(), title: "문서에서 쓴 새 글", body: "본문" };
    assert.deepEqual(JSON.parse((await docs("duet", issue)).body), { ok: true, issue: 4 });
    assert.deepEqual(seen(), [{ issue_id: 4, reason: "issue.created.to_all", held: false }]);
    gh.contents.delete(".madang/webhook-guard.json"); // drop the cooldown so only the receipt can stop a resend
    assert.equal((await docs("duet", comment)).statusCode, 200);
    assert.equal((await docs("duet", issue)).statusCode, 200);
    assert.deepEqual(seen(), []);

    // Docs entries written by mochi itself stay silent
    assert.equal((await docs("mochi", { ...comment, key: randomUUID(), id: 3 })).statusCode, 200);
    assert.deepEqual(seen(), []);
  });
});
