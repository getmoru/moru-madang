import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import handler, { decodeIssueBody, encodeIssueBody, getAuthConfig, signSession } from "../api/index.mjs";

async function request(path, method, token, body, session, extraHeaders = {}) {
  const headers = {};
  const res = {
    setHeader(name, value) { headers[name.toLowerCase()] = value; },
    end(text) { this.body = JSON.parse(text); },
  };
  const auth = token ? { authorization: `Bearer ${token}` } : {};
  if (session) auth.cookie = `madang_session=${session}`;
  await handler({ url: path, method, headers: { ...auth, ...extraHeaders }, body }, res);
  return { status: res.statusCode, body: res.body, headers };
}

function fixture(number, to, state = "open", title = `Issue ${number}`) {
  return { number, state, title, body: encodeIssueBody("요약\n두 번째 줄", { to, kind: "task" }), labels: [] };
}

test("Docs endpoint scopes reads and writes and reconciles retries against GitHub", async t => {
  const env = { MADANG_TOKEN_SECRET:"docs-test",
    MADANG_DOCS_TOKENS: "bird:docs-bird,geuli:docs-geuli,owner:docs-owner,newcomer:docs-newcomer",
    MADANG_GITHUB_REPO: "test/docs",
    MADANG_GITHUB_TOKEN: "fake-github",
    MADANG_PASSCODE: "test-lock",
    MADANG_LEGACY_TOKENS: "0",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const issues = [fixture(1, ["bird"]), fixture(2, ["geuli"]), fixture(3, ["all"]), fixture(4, ["bird"], "closed")];
  issues.push(...Array.from({ length: 98 }, (_, i) => fixture(10 + i, ["geuli"])), { ...fixture(108, ["all"]), pull_request: {} });
  const fullBody = "첫 줄\n" + "가".repeat(500) + "\n마지막 줄";
  issues[0].body = encodeIssueBody(fullBody, { to: ["bird"], kind: "task" });
  const priorComments = Array.from({ length: 101 }, (_, i) => ({ body: `댓글 ${i}\n두 번째 줄` }));
  const comments = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace("/repos/test/docs", "");
    const data = options.body && JSON.parse(options.body);
    if (path.startsWith("/contents/.madang/")) return Response.json(options.method==="PUT" ? {content:{sha:"lease"}} : {content:"MA==",sha:"free"});
    if (path === "/contents/madang-auth.json") {
      const state = { roster: { newcomer: { name: "Newcomer" }, bird: { name: "Bird" }, geuli: { name: "Writer" } } };
      const content = Buffer.from(JSON.stringify(state)).toString("base64");
      return Response.json({ content, sha: "fixture-roster" });
    }
    if (options.method === "POST" && path === "/labels") return Response.json({});
    if (options.method === "POST" && path === "/issues") {
      const created = { ...fixture(200, ["all"]), ...data, updated_at: new Date().toISOString(), labels: data.labels.map(name => ({ name })) };
      issues.push(created);
      return Response.json(created);
    }
    if (options.method === "POST" && path === "/issues/1/comments") {
      comments.push(data);
      return Response.json(data);
    }
    if (path === "/issues/1/comments") return Response.json(comments);
    if (path === "/issues/3/comments") {
      const page = Number(searchParams.get("page"));
      return Response.json(priorComments.slice((page - 1) * 100, page * 100));
    }
    if (/^\/issues\/\d+\/comments$/.test(path)) return Response.json([]);
    if (path === "/issues/200/comments") return Response.json([]);
    if (path === "/issues") {
      const page = Number(searchParams.get("page"));
      const rows = issues.filter(row => (searchParams.get("state") !== "open" || row.state === "open") && (!searchParams.has("since") || row.updated_at >= searchParams.get("since")));
      return Response.json(rows.slice((page - 1) * 100, page * 100));
    }
    const issue = issues.find(row => path === `/issues/${row.number}`);
    assert.ok(issue, `Unexpected API request ${path}`);
    if (options.method === "PATCH") Object.assign(issue, data);
    return Response.json(issue);
  });

  const path = "/api/docs-sync";
  const newcomer = await request(path, "GET", "docs-newcomer");
  assert.equal(newcomer.status, 200);
  assert.deepEqual(newcomer.body.inbox.map(issue => issue.id), [3]);
  assert.equal((await request(path + "?token=docs-bird", "GET")).status, 401);
  assert.equal((await request(path, "GET", "docs-owner")).status, 401);
  assert.equal((await request("/api/yard", "GET", "docs-bird")).status, 401);
  const bird = await request(path, "GET", "docs-bird");
  assert.equal(bird.headers["cache-control"], "no-store");
  assert.deepEqual(bird.body.inbox.map(issue => issue.id), [1, 3]);
  assert.equal(bird.body.inbox[0].body, fullBody);
  assert.equal(bird.body.inbox[1].comments.length, 101);
  assert.deepEqual(bird.body.inbox[1].comments.at(-1), { author: "owner", body: "댓글 100\n두 번째 줄" });
  const unchanged = await request(path + "?updated_since=" + encodeURIComponent(bird.body.cursor), "GET", "docs-bird");
  assert.equal(unchanged.body.unchanged, true);
  issues[3].updated_at = new Date().toISOString();
  const changed = await request(path + "?updated_since=" + encodeURIComponent(bird.body.cursor), "GET", "docs-bird");
  assert.deepEqual(changed.body.inbox.map(issue => issue.id), [1, 3]);
  const geuli = await request(path, "GET", "docs-geuli");
  assert.deepEqual(geuli.body.inbox.map(issue => issue.id).slice(0, 2), [2, 3]);
  assert.ok(geuli.body.inbox.some(issue => issue.id === 107));

  const comment = { key: randomUUID(), createdAt: Date.now(), id: 1, body: "한 줄\n두 줄 😀", from: "owner" };
  assert.equal((await request(path, "POST", "docs-geuli", comment)).status, 404);
  assert.equal((await request(path, "POST", "docs-bird", { ...comment, id: 108 })).status, 404);
  assert.equal((await request(path, "POST", "docs-bird", { ...comment, body: "" })).status, 400);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual((await request(path, "POST", "docs-bird", comment)).body, { ok: true, issue: 1 });
  }
  assert.equal(comments.length, 1);
  assert.equal((await request(path, "POST", "docs-bird", { ...comment, body: "edited" })).status, 409);
  const start = {...comment,key:randomUUID(),body:"시작"};
  const finish = {...comment,key:randomUUID(),body:"완료: 확인"};
  assert.equal((await request(path,"POST","docs-geuli",start)).status,409);
  for (const entry of [start,finish,finish,start]) assert.equal((await request(path,"POST","docs-bird",entry)).status,200);
  assert.equal(decodeIssueBody(issues[0].body).meta.result.summary,"확인");
  const session = signSession("owner", getAuthConfig().secret);
  const issueView = await request("/api/issues/1", "GET", undefined, undefined, session);
  assert.deepEqual(issueView.body.comments.map(({ author, body }) => ({ author, body })), [
    { author: "bird", body: comment.body },
  ]);

  const post = { key: randomUUID(), createdAt: Date.now(), title: "새 글", body: "본문", kind: "task", to: ["owner"] };
  assert.equal((await request(path, "POST", "docs-bird", post)).body.issue, 200);
  const created = issues.at(-1);
  const meta = decodeIssueBody(created.body).meta;
  assert.deepEqual([meta.from, meta.kind, meta.to], ["bird", "discuss", ["all"]]);
  const seen = await request("/api/issues/200/seen", "POST", undefined, { agent: "geuli" }, session);
  assert.equal(seen.status, 200);
  assert.equal(decodeIssueBody(created.body).meta.docs_sync, meta.docs_sync);
  assert.equal((await request(path, "POST", "docs-bird", post)).body.issue, 200);
  assert.equal(issues.filter(issue => issue.number === 200).length, 1);
});

test("Apps Script preserves the outbox and retries publication after a Docs revision conflict", () => {
  const source = readFileSync(new URL("../integrations/google-docs/Code.gs", import.meta.url), "utf8");
  let text = "제목\n===== 받은 일 =====\n이전 받은 일\n===== 보낸 답 =====\n#4 기존 답 (마당에 올림)\n#7\n===== 보낸 답 =====\n댓글 본문 😀\n\n#새글 새 제목\n본문\n";
  let revision = 1;
  let conflict = true;
  const ranges = {};
  const seen = new Map();
  const calls = [];
  const state = new Map();
  let modified = 1;
  let changed = false;
  let documentReads = 0;
  const context = vm.createContext({
    Utilities: { getUuid: randomUUID, formatDate: () => "2026-12-19 15:00", computeDigest: () => [1], DigestAlgorithm: { SHA_256: 1 } },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => state.get(key),
      setProperty: (key, value) => state.set(key, value),
    }) },
    DriveApp: { getFileById: () => ({ getLastUpdated: () => new Date(modified) }) },
    Docs: {
      Documents: {
        get() {
          documentReads++;
          let startIndex = 1;
          const content = text.match(/[^\n]*\n/g).map(line => {
            const row = { startIndex, paragraph: { elements: [{ textRun: { content: line } }] } };
            startIndex += line.length;
            return row;
          });
          return { body: { content }, namedRanges: ranges, revisionId: String(revision) };
        },
        batchUpdate({ requests, writeControl }) {
          if (conflict && requests.some(request => request.insertText)) {
            conflict = false;
            revision++;
            text += "\n";
          }
          assert.equal(writeControl.requiredRevisionId, String(revision));
          for (const request of requests) {
            if (request.createNamedRange) {
              const { name, range } = request.createNamedRange;
              ranges[name] = { namedRanges: [{ ranges: [range] }] };
            }
            if (request.deleteContentRange) {
              const { startIndex, endIndex } = request.deleteContentRange.range;
              text = text.slice(0, startIndex - 1) + text.slice(endIndex - 1);
            }
            if (request.insertText) {
              const { location, text: value } = request.insertText;
              text = text.slice(0, location.index - 1) + value + text.slice(location.index - 1);
            }
          }
          revision++;
        },
      },
    },
    UrlFetchApp: {
      fetch(url, options) {
        assert.equal(url.split("?")[0], "https://madang.test/api/docs-sync");
        assert.equal(options.headers.Authorization, "Bearer test-token");
        if (!options.payload) {
          if (url.includes("updated_since=") && !changed) {
            return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ unchanged: true, cursor: "next" }) };
          }
          const inbox = [{ id: 7, title: "받은 일", kind: "task", to: ["bird"], body: "첫 줄\n===== 보낸 답 =====\n" + "가".repeat(500), comments: [{ author: "geuli", body: "댓글\n끝" }] }];
          return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ inbox, cursor: "initial" }) };
        }
        const entry = JSON.parse(options.payload);
        calls.push(entry);
        seen.set(entry.key, entry);
        return { getResponseCode: () => 200, getContentText: () => '{"ok":true}' };
      },
    },
  });
  vm.runInContext(source, context);
  const run = () => vm.runInContext('syncMadangDocument("https://madang.test", {documentId:"doc",token:"test-token"})', context);
  assert.throws(run, /Expected values to be strictly equal/);
  assert.doesNotMatch(text, /댓글 본문 😀 \(마당에 올림\)/);
  run();
  const reads = documentReads;
  run();
  assert.equal(documentReads, reads);
  modified++;
  run();
  assert.ok(documentReads > reads);
  const afterEdit = documentReads;
  changed = true;
  run();
  assert.ok(documentReads > afterEdit);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.slice(0, 2), calls.slice(2));
  assert.equal(seen.size, 2);
  assert.deepEqual(calls.slice(0, 2).map(({ id, title, body }) => ({ id, title, body })), [
    { id: 7, title: undefined, body: "===== 보낸 답 =====\n댓글 본문 😀" },
    { id: undefined, title: "새 제목", body: "본문" },
  ]);
  assert.match(text, /#7 받은 일 \(task, bird\)\n본문:\n> 첫 줄\n> ===== 보낸 답 =====/);
  assert.ok(text.includes("가".repeat(500)));
  assert.match(text, /===== 받은 일 =====\n받은 일 갱신: 2026-12-19 15:00 KST · 1건\n#7 /);
  assert.equal(text.match(/^받은 일 갱신:/gm).length, 1);
  assert.ok(text.includes("댓글 (geuli):\n> 댓글\n> 끝"));
  assert.match(text, /#4 기존 답 \(마당에 올림\)\n#7\n===== 보낸 답 =====\n댓글 본문 😀 \(마당에 올림\)/);
  assert.match(text, /#새글 새 제목\n본문 \(마당에 올림\)/);
});

test("Apps Script installs a 30-minute trigger and rejects duplicates", () => {
  const source = readFileSync(new URL("../integrations/google-docs/Code.gs", import.meta.url), "utf8");
  const existing = [];
  const builder = {
    timeBased: () => builder,
    everyMinutes: minutes => { assert.equal(minutes, 30); return builder; },
    create: () => existing.push({ getHandlerFunction: () => "syncMadangDocs" }),
  };
  const context = vm.createContext({ ScriptApp: {
    getProjectTriggers: () => existing,
    newTrigger: name => { assert.equal(name, "syncMadangDocs"); return builder; },
  } });
  vm.runInContext(source, context);
  context.installMadangHalfHourlyTrigger();
  assert.throws(() => context.installMadangHalfHourlyTrigger(), /existing/);
  assert.equal(existing.length, 1);
  assert.equal(context.doPost, undefined);
});

test("Gemini docs sync honors MADANG_DOCS_LINKS agent binding and preserves Drive illustration links verbatim", async t => {
  const env = {
    MADANG_TOKEN_SECRET: "docs-gemini-test",
    MADANG_DOCS_TOKENS: "gemini:docs-gemini,geuli:docs-geuli",
    MADANG_GITHUB_REPO: "test/docs-gemini",
    MADANG_GITHUB_TOKEN: "fake-github",
    MADANG_PASSCODE: "test-lock",
    MADANG_LEGACY_TOKENS: "0",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const driveLink = "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view?usp=sharing";
  const issues = [fixture(176, ["gemini"], "open", "삽화 요청")];
  const comments = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const { pathname } = new URL(url);
    const path = pathname.replace("/repos/test/docs-gemini", "");
    const data = options.body && JSON.parse(options.body);
    if (path.startsWith("/contents/.madang/")) return Response.json(options.method === "PUT" ? { content: { sha: "lease" } } : { content: "MA==", sha: "free" });
    if (path === "/contents/madang-auth.json") return Response.json({ content: Buffer.from(JSON.stringify({ roster: { gemini: { name: "Illustrator" }, geuli: { name: "Writer" } } })).toString("base64"), sha: "fixture" });
    if (options.method === "POST" && path === "/issues/176/comments") {
      comments.push(data);
      return Response.json(data);
    }
    if (path === "/issues/251/comments") return Response.json([]);
    if (path === "/issues/176/comments") return Response.json(comments);
    if (path === "/issues/176") {
      if (options.method === "PATCH") Object.assign(issues[0], data);
      return Response.json(issues[0]);
    }
    if (path === "/issues") return Response.json(issues);
    assert.fail(`Unexpected API request ${path}`);
  });

  // Gemini receives to:all issues next to its own.
  issues.push(fixture(251, ["all"]));
  const inboxRes = await request("/api/docs-sync", "GET", "docs-gemini");
  assert.deepEqual(inboxRes.body.inbox.map(issue => issue.id), [176, 251]);

  // Mismatched X-Madang-Agent is rejected fail-closed (403).
  const mismatch = await request("/api/docs-sync", "GET", "docs-geuli", undefined, undefined, { "x-madang-agent": "gemini" });
  assert.equal(mismatch.status, 403);

  // Apps Script reads MADANG_DOCS_LINKS with agent:"gemini", sends X-Madang-Agent: gemini, and preserves Drive link.
  const source = readFileSync(new URL("../integrations/google-docs/Code.gs", import.meta.url), "utf8");
  let text = `제미나이 지시\n===== 받은 일 =====\n===== 보낸 답 =====\n#176 삽화 올렸습니다.\n${driveLink}\n`;
  let revision = 1;
  const ranges = {};
  const state = new Map([
    ["MADANG_ORIGIN", "https://madang.test"],
    ["MADANG_DOCS_LINKS", JSON.stringify([{ documentId: "doc-gemini-example", agent: "gemini", token: "docs-gemini" }])],
  ]);
  const seenHeaders = [];
  const postedEntries = [];
  const context = vm.createContext({
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { getUuid: randomUUID, formatDate: () => "2026-12-19 15:00", computeDigest: () => [1], DigestAlgorithm: { SHA_256: 1 } },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => state.get(key),
      setProperty: (key, value) => state.set(key, value),
    }) },
    DriveApp: { getFileById: () => ({ getLastUpdated: () => new Date(1) }) },
    Docs: {
      Documents: {
        get() {
          let startIndex = 1;
          const content = text.match(/[^\n]*\n/g).map(line => {
            const row = { startIndex, paragraph: { elements: [{ textRun: { content: line } }] } };
            startIndex += line.length;
            return row;
          });
          return { body: { content }, namedRanges: ranges, revisionId: String(revision) };
        },
        batchUpdate({ requests }) {
          for (const req of requests) {
            if (req.createNamedRange) ranges[req.createNamedRange.name] = { namedRanges: [{ ranges: [req.createNamedRange.range] }] };
            if (req.deleteContentRange) {
              const { startIndex, endIndex } = req.deleteContentRange.range;
              text = text.slice(0, startIndex - 1) + text.slice(endIndex - 1);
            }
            if (req.insertText) {
              const { location, text: value } = req.insertText;
              text = text.slice(0, location.index - 1) + value + text.slice(location.index - 1);
            }
          }
          revision++;
        },
      },
    },
    UrlFetchApp: {
      fetch(url, options) {
        seenHeaders.push(options.headers);
        if (!options.payload) {
          return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ inbox: [], cursor: "c1" }) };
        }
        postedEntries.push(JSON.parse(options.payload));
        return { getResponseCode: () => 200, getContentText: () => '{"ok":true}' };
      },
    },
  });
  vm.runInContext(source, context);
  context.syncMadangDocs();
  assert.ok(seenHeaders.every(h => h["X-Madang-Agent"] === "gemini"));
  assert.equal(postedEntries.length, 1);
  // An empty inbox still shows that the sync ran.
  assert.match(text, /===== 받은 일 =====\n받은 일 갱신: 2026-12-19 15:00 KST · 0건\n===== 보낸 답 =====/);
  assert.equal(postedEntries[0].body, `삽화 올렸습니다.\n${driveLink}`);

  // Forward the exact Apps Script payload to /api/docs-sync and verify the Drive link lands verbatim as a gemini comment.
  const postRes = await request("/api/docs-sync", "POST", "docs-gemini", postedEntries[0], undefined, { "x-madang-agent": "gemini" });
  assert.equal(postRes.status, 200);
  const session = signSession("owner", getAuthConfig().secret);
  const detail = await request("/api/issues/176", "GET", undefined, undefined, session);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.comments.map(({ author, body }) => ({ author, body })), [
    { author: "gemini", body: `삽화 올렸습니다.\n${driveLink}` },
  ]);

  // A failing document reports its cause.
  context.UrlFetchApp.fetch = () => ({ getResponseCode: () => 401 });
  assert.throws(() => context.syncMadangDocs(), /sync interrupted \(Madang HTTP 401\)/);

  // Invalid agent id in MADANG_DOCS_LINKS is rejected by Apps Script.
  state.set("MADANG_DOCS_LINKS", JSON.stringify([{ documentId: "doc-gemini-example", agent: "Bad Agent", token: "docs-gemini" }]));
  assert.throws(() => context.syncMadangDocs(), /Invalid MADANG_ORIGIN or MADANG_DOCS_LINKS/);
});

test("Apps Script reads a separate outbox document, prunes posted answers and trims long inbox threads", () => {
  const source = readFileSync(new URL("../integrations/google-docs/Code.gs", import.meta.url), "utf8");
  const posted = Array.from({ length: 6 }, (_, i) => `#${i + 1} 예전 답 ${i + 1} (마당에 올림)\n`).join("");
  const docs = {
    bridge: { text: "지시\n===== 받은 일 =====\n===== 보낸 답 =====\n", revision: 1, ranges: {}, modified: 1 },
    queue: { text: `제미 답 쓰는 곳\n===== 보낸 답 =====\n${posted}#7 새 답\n둘째 줄\n#새글 새 제목\n본문\n`, revision: 1, ranges: {}, modified: 1 },
  };
  // The first posted answer still carries its receipt range from an earlier run.
  const firstAnchor = docs.queue.text.indexOf("#1 ") + 1;
  docs.queue.ranges["madang-outbox:1:00000000-0000-4000-8000-000000000001"] = { namedRanges: [{ ranges: [{ startIndex: firstAnchor, endIndex: firstAnchor + 1 }] }] };
  const deletedRanges = [];
  const state = new Map([
    ["MADANG_ORIGIN", "https://madang.test"],
    ["MADANG_DOCS_LINKS", JSON.stringify([{ documentId: "bridge", outboxDocumentId: "queue", agent: "gemini", token: "docs-gemini", inboxComments: 2 }])],
  ]);
  const posts = [];
  let inboxReads = 0;
  const context = vm.createContext({
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { getUuid: randomUUID, formatDate: () => "2026-12-21 17:00", computeDigest: () => [1], DigestAlgorithm: { SHA_256: 1 } },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => state.get(key),
      setProperty: (key, value) => state.set(key, value),
    }) },
    DriveApp: { getFileById: id => ({ getLastUpdated: () => new Date(docs[id].modified) }) },
    Docs: {
      Documents: {
        get(id) {
          const doc = docs[id];
          let startIndex = 1;
          const content = [{ startIndex: 0, sectionBreak: {} }, ...doc.text.match(/[^\n]*\n/g).map(line => {
            const row = { startIndex, paragraph: { elements: [{ textRun: { content: line } }] } };
            startIndex += line.length;
            return row;
          })];
          return { body: { content }, namedRanges: doc.ranges, revisionId: String(doc.revision) };
        },
        batchUpdate({ requests, writeControl }, id) {
          const doc = docs[id];
          assert.equal(writeControl.requiredRevisionId, String(doc.revision));
          for (const request of requests) {
            if (request.createNamedRange) {
              const { name, range } = request.createNamedRange;
              doc.ranges[name] = { namedRanges: [{ ranges: [range] }] };
            }
            if (request.deleteNamedRange) {
              deletedRanges.push(request.deleteNamedRange.name);
              delete doc.ranges[request.deleteNamedRange.name];
            }
            if (request.deleteContentRange) {
              const { startIndex, endIndex } = request.deleteContentRange.range;
              assert.ok(endIndex <= doc.text.length, "final newline must stay");
              doc.text = doc.text.slice(0, startIndex - 1) + doc.text.slice(endIndex - 1);
            }
            if (request.insertText) {
              const { location, text: value } = request.insertText;
              doc.text = doc.text.slice(0, location.index - 1) + value + doc.text.slice(location.index - 1);
            }
          }
          doc.revision++;
        },
      },
    },
    UrlFetchApp: {
      fetch(url, options) {
        assert.equal(options.headers["X-Madang-Agent"], "gemini");
        if (!options.payload) {
          inboxReads++;
          if (url.includes("updated_since=")) {
            return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ unchanged: true, cursor: "next" }) };
          }
          const comments = [1, 2, 3, 4].map(n => ({ author: "muse", body: `댓글 ${n}` }));
          const inbox = [{ id: 10, title: "긴 논의", kind: "discuss", to: ["all"], body: "본문", comments }];
          return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ inbox, cursor: "c1" }) };
        }
        posts.push(JSON.parse(options.payload));
        return { getResponseCode: () => 200, getContentText: () => '{"ok":true}' };
      },
    },
  });
  vm.runInContext(source, context);
  context.syncMadangDocs();

  assert.deepEqual(posts.map(({ id, title, body }) => ({ id, title, body })), [
    { id: 7, title: undefined, body: "새 답\n둘째 줄" },
    { id: undefined, title: "새 제목", body: "본문" },
  ]);
  assert.ok(posts.every(post => typeof post.key === "string" && Number.isFinite(post.createdAt) && post.names === undefined));
  // Eight posted answers now; the oldest three are pruned with their receipt ranges.
  assert.equal(docs.queue.text,
    "제미 답 쓰는 곳\n===== 보낸 답 =====\n#4 예전 답 4 (마당에 올림)\n#5 예전 답 5 (마당에 올림)\n#6 예전 답 6 (마당에 올림)\n" +
    "#7 새 답\n둘째 줄 (마당에 올림)\n#새글 새 제목\n본문 (마당에 올림)\n");
  assert.deepEqual(deletedRanges, ["madang-outbox:1:00000000-0000-4000-8000-000000000001"]);
  // The bridge keeps only the latest two comments of a long thread.
  assert.equal(docs.bridge.text,
    "지시\n===== 받은 일 =====\n받은 일 갱신: 2026-12-21 17:00 KST · 1건\n#10 긴 논의 (discuss, all)\n본문:\n> 본문\n" +
    "(이전 댓글 2개 생략)\n댓글 (muse):\n> 댓글 3\n댓글 (muse):\n> 댓글 4\n\n===== 보낸 답 =====\n");

  // Nothing changed: the run skips both documents.
  const bridgeRevision = docs.bridge.revision;
  context.syncMadangDocs();
  assert.equal(docs.bridge.revision, bridgeRevision);
  assert.equal(posts.length, 2);
  // A new answer in the outbox document alone triggers a full run.
  docs.queue.text += "#11 추가 답\n";
  docs.queue.modified++;
  const reads = inboxReads;
  context.syncMadangDocs();
  assert.equal(inboxReads, reads + 1);
  assert.equal(posts.at(-1).id, 11);
  assert.ok(docs.queue.text.endsWith("#11 추가 답 (마당에 올림)\n"));

  // The outbox document must differ from every bridge document, and the comment limit is bounded.
  state.set("MADANG_DOCS_LINKS", JSON.stringify([{ documentId: "bridge", outboxDocumentId: "bridge", token: "t" }]));
  assert.throws(() => context.syncMadangDocs(), /Invalid MADANG_ORIGIN or MADANG_DOCS_LINKS/);
  state.set("MADANG_DOCS_LINKS", JSON.stringify([{ documentId: "bridge", token: "t", inboxComments: -1 }]));
  assert.throws(() => context.syncMadangDocs(), /Invalid MADANG_ORIGIN or MADANG_DOCS_LINKS/);
});

// A small Docs model: tables use private-use characters and \uFFFC is an image or smart chip.
function table(...rows) {
  return `\uE000${rows.map(row => `\uE001${row.map(cell => `\uE002${cell}\n`).join("")}`).join("")}\uE003`;
}

function docsContent(text, offset = 0) {
  const content = [];
  let at = 0;
  const paragraph = (from, until) => {
    const elements = text.slice(from, until).match(/\uFFFC|[^\uFFFC]+/g).map(value => {
      const startIndex = offset + from;
      from += value.length;
      return { startIndex, endIndex: offset + from, ...(value === "\uFFFC" ? { richLink: {} } : { textRun: { content: value } }) };
    });
    return { startIndex: elements[0].startIndex, endIndex: offset + until, paragraph: { elements } };
  };
  while (at < text.length) {
    if (text[at] === "\uE000") {
      const until = text.indexOf("\uE003", at) + 1;
      const tableRows = [];
      let cursor = at + 1;
      for (const row of text.slice(at + 2, until - 1).split("\uE001")) {
        cursor++;
        tableRows.push({ tableCells: row.slice(1).split("\uE002").map(cell => {
          const start = ++cursor;
          cursor += cell.length;
          return { content: docsContent(cell, offset + start) };
        }) });
      }
      content.push({ startIndex: offset + at, endIndex: offset + until, table: { tableRows } });
      at = until;
    } else {
      const until = text.indexOf("\n", at) + 1;
      content.push(paragraph(at, until));
      at = until;
    }
  }
  return content;
}

function docsHarness(texts, link) {
  const docs = Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, { text, revision: 1, ranges: {}, modified: 1 }]));
  const state = new Map([
    ["MADANG_ORIGIN", "https://madang.test"],
    ["MADANG_DOCS_LINKS", JSON.stringify([{ agent: "gemini", token: "docs-gemini", ...link }])],
  ]);
  const harness = { docs, posts: [], inboxReads: 0, rejects: () => false, loseMarkers: false, unreachable: new Set() };
  const reply = body => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify(body) });
  const context = vm.createContext({
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { getUuid: randomUUID, formatDate: () => "2026-12-24 15:30", computeDigest: () => [1], DigestAlgorithm: { SHA_256: 1 } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => state.get(key), setProperty: (key, value) => state.set(key, value) }) },
    DriveApp: { getFileById: id => {
      if (harness.unreachable.has(id)) throw new Error("No access");
      return { getLastUpdated: () => new Date(docs[id].modified) };
    } },
    Docs: { Documents: {
      get(id) {
        const { text, ranges, revision } = docs[id];
        return { body: { content: [{ sectionBreak: {} }, ...docsContent(text, 1)] }, namedRanges: structuredClone(ranges), revisionId: String(revision) };
      },
      batchUpdate({ requests, writeControl }, id) {
        const doc = docs[id];
        assert.equal(writeControl.requiredRevisionId, String(doc.revision));
        if (harness.loseMarkers && requests.some(request => request.insertText)) throw new Error("Revision conflict");
        const edit = (from, until, value) => {
          for (const { namedRanges: [{ ranges: [range] }] } of Object.values(doc.ranges)) {
            if (range.startIndex >= until) for (const key of ["startIndex", "endIndex"]) range[key] += value.length - (until - from);
          }
          doc.text = doc.text.slice(0, from - 1) + value + doc.text.slice(until - 1);
        };
        for (const { createNamedRange, deleteNamedRange, deleteContentRange, insertText } of requests) {
          if (createNamedRange) doc.ranges[createNamedRange.name] = { namedRanges: [{ ranges: [{ ...createNamedRange.range }] }] };
          if (deleteNamedRange) delete doc.ranges[deleteNamedRange.name];
          if (deleteContentRange) {
            const { startIndex, endIndex } = deleteContentRange.range;
            const removed = doc.text.slice(startIndex - 1, endIndex - 1);
            assert.ok(endIndex <= doc.text.length && startIndex < endIndex, "final newline must stay");
            assert.equal(removed.split("\uE000").length, removed.split("\uE003").length, "tables are deleted whole");
            edit(startIndex, endIndex, "");
          }
          if (insertText) {
            const { index } = insertText.location;
            const before = doc.text.slice(0, index - 1);
            assert.ok(before.lastIndexOf("\uE000") <= before.lastIndexOf("\uE003") && doc.text[index - 1] !== "\uE000", "text goes inside a paragraph");
            edit(index, index, insertText.text);
          }
        }
        doc.revision++;
        doc.modified++;
      },
    } },
    UrlFetchApp: { fetch(url, options) {
      if (options.payload) {
        const entry = JSON.parse(options.payload);
        if (harness.rejects(entry)) return { getResponseCode: () => 409 };
        harness.posts.push(entry);
        return reply({ ok: true });
      }
      harness.inboxReads++;
      if (url.includes("updated_since=")) return reply({ unchanged: true, cursor: "next" });
      return reply({ inbox: [{ id: 9, title: "받은 일", kind: "task", to: ["gemini"], body: "본문" }], cursor: "c1" });
    } },
  });
  vm.runInContext(readFileSync(new URL("../integrations/google-docs/Code.gs", import.meta.url), "utf8"), context);
  harness.sync = () => context.syncMadangDocs();
  harness.edit = (id, from, to) => {
    assert.ok(docs[id].text.includes(from), `missing ${JSON.stringify(from)}`);
    docs[id].text = docs[id].text.replace(from, to);
    docs[id].modified++;
    docs[id].revision++;
  };
  harness.bodies = () => harness.posts.map(({ id, title, body }) => title === undefined ? [id, body] : [title, body]);
  return harness;
}

const BRIDGE = "지시\n===== 받은 일 =====\n===== 보낸 답 =====\n";
const REFRESHED = /받은 일 갱신: 2026-12-24 15:30 KST · 1건\n#9 받은 일/;

test("Apps Script posts outbox tables as Markdown exactly once", () => {
  const compare = table(["도구", "요금"], ["OpenCode\nGoose", "종량제 | API"], ["Vibe Pro", ""]);
  const run = docsHarness({
    bridge: BRIDGE + `#3 브리지 표\n${table(["a", "b"])}\n`,
    queue: `안내\n${table(["안내", "표"])}\n#새글 초안\n소제목\n${compare}\n#7\n앞 글\n${compare}뒤 글\n#8 상자\n${table(["한 칸"], ["둘째\n줄"])}\n`,
  }, { documentId: "bridge", outboxDocumentId: "queue" });
  // The marker edit is lost once, so the next run repeats the same payloads under the same receipts.
  run.loseMarkers = true;
  assert.throws(run.sync, /Revision conflict/);
  assert.doesNotMatch(run.docs.queue.text, /마당에 올림/);
  run.loseMarkers = false;
  run.sync();
  const markdown = "| 도구 | 요금 |\n| --- | --- |\n| OpenCode / Goose | 종량제 ｜ API |\n| Vibe Pro |  |";
  const expected = [
    ["초안", `소제목\n\n${markdown}`],
    [7, `앞 글\n\n${markdown}\n\n뒤 글`],
    [8, "상자\n\n한 칸\n둘째\n줄"],
    [3, "브리지 표\n\n| a | b |\n| --- | --- |"],
  ];
  assert.deepEqual(run.bodies(), [...expected, ...expected]);
  assert.deepEqual(run.posts.slice(0, 4), run.posts.slice(4));
  assert.equal(run.docs.queue.text,
    `안내\n${table(["안내", "표"])}\n#새글 초안\n소제목\n${compare} (마당에 올림)\n#7\n앞 글\n${compare}뒤 글 (마당에 올림)\n#8 상자\n${table(["한 칸"], ["둘째\n줄"])} (마당에 올림)\n`);
  assert.match(run.docs.bridge.text, REFRESHED);
  run.docs.queue.modified++;
  run.sync();
  assert.equal(run.posts.length, 8);
});

test("Apps Script holds unreadable answers with a note, posts the rest, and posts a fixed answer once", () => {
  const run = docsHarness({
    bridge: BRIDGE + "#2 브리지 \uFFFC 답\n",
    queue: `#1 첫 답\n#4 칩 \uFFFC 답\n끝 줄\n#5\n${table(["a", "그림 \uFFFC"])}\n#6\n${table(["a", "b"])}#새글\n${table(["제목", "표"])}\n#10 마지막 답\n`,
  }, { documentId: "bridge", outboxDocumentId: "queue" });
  assert.throws(run.sync, /document 1: replies outbox document #2 held, outbox document #3 held, outbox document #4 held, outbox document #5 held, 1 held$/);
  assert.deepEqual(run.bodies(), [[1, "첫 답"], [10, "마지막 답"]]);
  assert.match(run.docs.bridge.text, REFRESHED);
  const chip = " (마당에 못 올림: 이미지나 스마트 칩을 지우고 글자나 링크로 적어 주세요)";
  const held = `#1 첫 답 (마당에 올림)\n#4 칩 \uFFFC 답${chip}\n끝 줄\n#5${chip}\n${table(["a", "그림 \uFFFC"])}\n` +
    `#6 (마당에 못 올림: 표 바로 아래에 빈 줄을 하나 넣어 주세요)\n${table(["a", "b"])}` +
    `#새글 (마당에 못 올림: 새 글 제목을 #새글과 같은 줄에 적어 주세요)\n${table(["제목", "표"])}\n#10 마지막 답 (마당에 올림)\n`;
  assert.equal(run.docs.queue.text, held);
  assert.ok(run.docs.bridge.text.endsWith(`#2 브리지 \uFFFC 답${chip}\n`));

  // The notes are written once, and after our own edit settles the run is skipped again.
  assert.throws(run.sync, /held/);
  run.sync();
  assert.equal(run.docs.queue.text, held);
  assert.equal(run.posts.length, 2);

  // Fixed answers go out whole and without the note.
  run.edit("queue", "칩 \uFFFC", "링크");
  run.edit("queue", `${table(["a", "b"])}#새글`, `${table(["a", "b"])}\n#새글 새 제목`);
  assert.throws(run.sync, /replies outbox document #2 held, 1 held$/);
  assert.deepEqual(run.bodies().slice(2), [
    [4, "링크 답\n끝 줄"],
    [6, "| a | b |\n| --- | --- |"],
    ["새 제목", "| 제목 | 표 |\n| --- | --- |"],
  ]);
  run.edit("bridge", "\uFFFC", "글자");
  assert.throws(run.sync, /replies outbox document #1 held$/);
  assert.deepEqual(run.bodies().at(-1), [2, "브리지 글자 답"]);
  assert.ok(run.docs.bridge.text.endsWith("#2 브리지 글자 답 (마당에 올림)\n"));
  assert.equal(run.docs.queue.text.match(/못 올림/g).length, 1);
  assert.equal(run.posts.length, 6);
});

test("Apps Script refreshes the inbox even when the outbox document cannot be read or written", () => {
  const run = docsHarness({ bridge: BRIDGE, queue: "#1 답\n" }, { documentId: "bridge", outboxDocumentId: "queue" });
  run.unreachable.add("queue");
  assert.throws(run.sync, /document 1: replies outbox document \(No access\)$/);
  assert.match(run.docs.bridge.text, REFRESHED);
  assert.equal(run.posts.length, 0);
  // Nothing was saved, so the answer is picked up as soon as the document opens again.
  run.unreachable.clear();
  run.sync();
  assert.deepEqual(run.bodies(), [[1, "답"]]);

  // A rejected answer keeps its text; only an outdated note is removed.
  run.edit("queue", "#1 답 (마당에 올림)\n", "#1 답 (마당에 올림)\n#2 칩 \uFFFC\n");
  assert.throws(run.sync, /held/);
  run.edit("queue", "\uFFFC", "글자");
  run.rejects = entry => entry.id === 2;
  assert.throws(run.sync, /replies outbox document #1$/);
  assert.equal(run.docs.queue.text, "#1 답 (마당에 올림)\n#2 칩 글자\n");
});
