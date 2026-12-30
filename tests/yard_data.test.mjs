import { readAsset } from "../api/_web-assets.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import yardData from "../api/_yard-data.mjs";

const DAY = 86400;

test("yardStatistics filters opened, in_progress, closed, throughput, and projects by 7/30/90-day windows", () => {
  const now = 1_800_000_000;
  const issues = [
    // Within 7 days: opened + closed (took 1h)
    { id: 1, kind: "task", status: "closed", project: "moru-core", claimed_by: "moru", created_at: now - 2 * DAY, updated_at: now - 2 * DAY + 3600, closed_at: now - 2 * DAY + 3600 },
    // Within 7 days: opened + in_progress
    { id: 2, kind: "task", status: "in_progress", project: "moru-core", claimed_by: "duet", created_at: now - 3 * DAY, updated_at: now - 1 * DAY, closed_at: 0 },
    // 15 days ago: opened + closed (took 3h) — outside 7d, inside 30d & 90d
    { id: 3, kind: "task", status: "closed", project: "keyflow", claimed_by: "duet", created_at: now - 15 * DAY, updated_at: now - 15 * DAY + 10800, closed_at: now - 15 * DAY + 10800 },
    // 20 days ago: in_progress — outside 7d, inside 30d & 90d
    { id: 4, kind: "task", status: "in_progress", project: "keyflow", claimed_by: "moru", created_at: now - 20 * DAY, updated_at: now - 18 * DAY, closed_at: 0 },
    // 50 days ago: opened + closed (took 5h) — outside 7d & 30d, inside 90d
    { id: 5, kind: "task", status: "closed", project: "moru-madang", claimed_by: "geuli", created_at: now - 50 * DAY, updated_at: now - 50 * DAY + 18000, closed_at: now - 50 * DAY + 18000 },
    // 120 days ago: outside all windows
    { id: 6, kind: "task", status: "closed", project: "legacy", claimed_by: "moru", created_at: now - 120 * DAY, updated_at: now - 120 * DAY + 600, closed_at: now - 120 * DAY + 600 },
    // Chat room should be excluded from ticket statistics
    { id: 7, kind: "chat", status: "open", project: null, claimed_by: null, created_at: now - 1 * DAY, updated_at: now - 1 * DAY, closed_at: 0 },
  ];

  const stats = yardData.yardStatistics(issues, now);
  assert.deepEqual(stats.map(s => s.days), [7, 30, 90]);

  const [s7, s30, s90] = stats;
  assert.equal(s7.opened, 2);
  assert.equal(s7.in_progress, 1);
  assert.equal(s7.closed, 1);
  assert.deepEqual({ ...s7.throughput }, { moru: 1 });
  assert.deepEqual({ ...s7.projects }, { "moru-core": 2 });
  assert.equal(s7.average_seconds, 3600);

  assert.equal(s30.opened, 4);
  assert.equal(s30.in_progress, 2);
  assert.equal(s30.closed, 2);
  assert.deepEqual({ ...s30.throughput }, { moru: 1, duet: 1 });
  assert.deepEqual({ ...s30.projects }, { "moru-core": 2, keyflow: 2 });
  assert.equal(s30.average_seconds, (3600 + 10800) / 2);

  assert.equal(s90.opened, 5);
  assert.equal(s90.in_progress, 2);
  assert.equal(s90.closed, 3);
  assert.deepEqual({ ...s90.throughput }, { moru: 1, duet: 1, geuli: 1 });
  assert.deepEqual({ ...s90.projects }, { "moru-core": 2, keyflow: 2, "moru-madang": 1 });
  assert.equal(s90.average_seconds, (3600 + 10800 + 18000) / 3);
  assert.equal(s90.earliest_at, now - 120 * DAY);

  // Daily series included in same snapshot
  assert.equal(s7.daily.length, 7);
  assert.equal(s30.daily.length, 30);
  assert.equal(s90.daily.length, 90);
  assert.equal(s7.daily.reduce((sum, d) => sum + d.created, 0), 2);
  assert.equal(s7.daily.reduce((sum, d) => sum + d.closed, 0), 1);
  assert.equal(s30.daily.reduce((sum, d) => sum + d.created, 0), 4);
  assert.equal(s30.daily.reduce((sum, d) => sum + d.closed, 0), 2);
  assert.equal(s90.daily.reduce((sum, d) => sum + d.created, 0), 5);
  assert.equal(s90.daily.reduce((sum, d) => sum + d.closed, 0), 3);
});

test("web UI applies initial fallback on uploaded avatar failure across all surfaces and removes A/B toggle", () => {
  const html = readFileSync(new URL("../src/web/assets/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /layout-switch|data-layout-opt|sidebar-toggle/);

  const source = readAsset("yard.js").toString("utf8");
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) {
      elements.set(selector, {
        value: "", innerHTML: "", textContent: "", hidden: false,
        dataset: {}, addEventListener() {}, setAttribute() {},
      });
    }
    return elements.get(selector);
  };
  const context = {
    document: { querySelector: element, querySelectorAll: () => [], addEventListener() {}, title: "", body: { dataset: {} } },
    window: { addEventListener() {} },
    location: { hash: "", search: "" },
    setInterval() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: url => {
      if (String(url).startsWith("/api/issues/")) {
        const id = Number(String(url).split("/").pop());
        const found = fixtureIssues.find(i => i.id === id) || {};
        return Promise.resolve({ ok: true, status: 200, json: async () => found });
      }
      return new Promise(() => {});
    },
    fixture: {
      agents: [{ id: "muse", name: "뮤", role: "메타 뮤즈" }],
      profiles: {
        brandName: "모루 마당",
        brandAvatar: "https://example.com/brand-broken.png",
        agents: { muse: { name: "뮤", role: "메타 뮤즈", avatar: "https://example.com/muse-broken.webp", color: "#7c3aed" } },
      },
      issues: [],
      auth: { enabled: false },
    },
  };
  const app = runInNewContext(
    `${source}\nstate.yard = fixture; ({ agentIconSmall, agentCircle, agentInfo, renderBrand, avatarPickerRow, revealBrokenAvatar, revealLoadedAvatar })`,
    context,
  );

  for (const avatar of [undefined, "", "dot", "🐱", "invalid"]) {
    const agent = { id: "muse", name: "뮤즈", color: "#7c3aed", avatar };
    assert.match(app.agentIconSmall(agent), /--c:#7c3aed">뮤<\/span>/);
  }
  assert.match(app.agentCircle("unknown"), /--c:#71717a"[^>]*>u<\/span>/);
  assert.match(app.agentIconSmall({ name: "모루", avatar: "mo", color: "#71717a" }), /data-avatar-fallback="1"[^>]*>모</);

  const smallHtml = app.agentIconSmall(app.agentInfo("muse"));
  assert.match(smallHtml, /data-avatar-img="1"/);
  assert.match(smallHtml, /data-avatar-fallback="1"[^>]*>뮤</);

  const circleHtml = app.agentCircle("muse");
  assert.match(circleHtml, /data-avatar-img="1"/);
  assert.match(circleHtml, /data-avatar-fallback="1"[^>]*>뮤</);

  app.renderBrand();
  assert.match(element("#brand-avatar").innerHTML, /data-avatar-img="1"/);
  assert.match(element("#brand-avatar").innerHTML, /data-avatar-fallback="1"[^>]*>모</);

  const pickerHtml = app.avatarPickerRow("avatar", "https://example.com/muse-broken.webp", ["mo", "dot"]);
  assert.match(pickerHtml, /data-avatar-img="1"/);
  assert.match(pickerHtml, /data-avatar-fallback="1"/);

  // Verify revealBrokenAvatar toggles hidden state and removes is-moru from ava-circle
  const fallback = { hidden: true, dataset: { avatarFallback: "1" } };
  const classes = new Set(["ava-circle", "is-moru"]);
  const circle = { classList: { remove: c => classes.delete(c) } };
  const img = { hidden: false, dataset: { avatarImg: "1" }, nextElementSibling: fallback, closest: () => circle };
  app.revealBrokenAvatar(img);
  assert.equal(img.hidden, true);
  assert.equal(fallback.hidden, false);
  assert.equal(classes.has("is-moru"), false);
  assert.match(smallHtml, /data-avatar-img="1" hidden>/);
  assert.doesNotMatch(smallHtml, /data-avatar-fallback="1" hidden/);
  circle.classList.add = c => classes.add(c);
  img.complete = true;
  img.naturalWidth = 16;
  app.revealLoadedAvatar(img);
  assert.equal(img.hidden, false);
  assert.equal(fallback.hidden, true);
  assert.equal(classes.has("is-moru"), true);
});

test("web UI hides metadata HTML comments and madang JSON blocks in drawer body and comments while preserving code spans", async () => {
  const source = readAsset("yard.js").toString("utf8");
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) {
      elements.set(selector, {
        value: "", innerHTML: "", textContent: "", hidden: false,
        dataset: {}, addEventListener() {}, setAttribute() {},
      });
    }
    return elements.get(selector);
  };
  const context = {
    document: { querySelector: element, querySelectorAll: () => [], addEventListener() {}, title: "", body: { dataset: {} } },
    window: { addEventListener() {} },
    location: { hash: "", search: "" },
    setInterval() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: url => {
      if (String(url).startsWith("/api/issues/")) {
        const id = Number(String(url).split("/").pop());
        const found = fixtureIssues.find(i => i.id === id) || {};
        return Promise.resolve({ ok: true, status: 200, json: async () => found });
      }
      return new Promise(() => {});
    },
    fixture: {
      agents: [{ id: "moru", name: "모루", role: "로컬 모루 앱" }, { id: "owner", name: "주인", role: "사람" }],
      profiles: { brandName: "모루 마당", brandAvatar: "mo", agents: {} },
      stages: [{ status: "open", forge_name: "맡겨짐" }],
      issues: [{
        id: 248,
        area: "board",
        title: "메타 주석 숨김 테스트",
        body: [
          "<!-- madang-author: moru -->",
          "<!-- moru-hq-request: subreq-f54c6dee-cbb2-4acc-98f6-c03b23361ef9 -->",
          "실제 본문 내용과 `<!-- madang-author: moru -->` 인라인 코드",
          "",
          "```html",
          "<!-- madang: {\"status\":\"open\"} -->",
          "```",
          "",
          "<!-- madang: {\"from\":\"moru\",\"status\":\"open\"} -->",
        ].join("\n"),
        project: "moru-control",
        kind: "task",
        priority: "normal",
        status: "open",
        from: "moru",
        to: ["moru"],
        claimed_by: null,
        updated_at: 1_800_000_000,
        created_at: 1_800_000_000,
        labels: ["project:moru-control", "status:open"],
        next: [{ status: "in_progress", action: "진행 시작" }],
        comments: [{
          id: 1,
          author: "moru",
          created_at: 1_800_000_100,
          body: "<!-- madang-author: moru -->\n<!-- moru-hq-request: req-1 -->\n댓글 본문\n<!-- madang: {\"k\":1} -->",
        }],
      }],
      auth: { enabled: false },
    },
  };
  const app = runInNewContext(
    `${source}\nstate.yard = fixture; ({ stripMetaComments, renderRichText, renderDrawer })`,
    context,
  );

  await app.renderDrawer(248, false);
  const drawerHtml = element("#drawer-body").innerHTML;
  assert.match(drawerHtml, /실제 본문 내용과/);
  assert.match(drawerHtml, /<code class="md-code">&lt;!-- madang-author: moru --&gt;<\/code>/);
  assert.match(drawerHtml, /<code class="language-html">&lt;!-- madang: \{&quot;status&quot;:&quot;open&quot;\} --&gt;<\/code>/);
  assert.doesNotMatch(drawerHtml, /subreq-f54c6dee/);
  assert.doesNotMatch(drawerHtml, /req-1/);
  assert.doesNotMatch(drawerHtml, /"from":"moru"/);
  assert.match(drawerHtml, /댓글 본문/);

  assert.equal(app.stripMetaComments("<!-- madang-author: moru -->\n<!-- madang: {\"a\":1} -->"), "");
  assert.equal(app.renderRichText("<!-- madang-author: moru -->\n<!-- moru-hq-request: abc -->"), "");
});

test("list view renders directly from state.yard.issues to match board view status and assignee", () => {
  const source = readAsset("yard.js").toString("utf8");
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) {
      elements.set(selector, {
        value: "", innerHTML: "", textContent: "", hidden: false, disabled: false,
        dataset: {}, style: { setProperty() {} }, classList: { toggle() {} },
        addEventListener() {}, setAttribute() {},
      });
    }
    return elements.get(selector);
  };
  const fetchedUrls = [];
  const context = {
    document: { querySelector: element, querySelectorAll: () => [], addEventListener() {}, title: "", body: { dataset: {} } },
    window: { addEventListener() {} },
    location: { hash: "", search: "" },
    setInterval() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: url => { fetchedUrls.push(url); return new Promise(() => {}); },
    fixture: {
      agents: [{ id: "moru", name: "모루", role: "로컬 모루 앱" }],
      profiles: { brandName: "모루 마당", brandAvatar: "mo", agents: {} },
      stages: [
        { status: "open", forge_name: "맡겨짐" },
        { status: "in_progress", forge_name: "달굼" },
        { status: "closed", forge_name: "거둠" },
      ],
      issues: [
        {
          id: 248, area: "board", title: "열림 티켓", project: "moru-control", kind: "task",
          priority: "normal", status: "open", from: "moru", to: ["moru"], claimed_by: null,
          updated_at: 1_800_000_200, created_at: 1_800_000_100, comments: [], labels: ["project:moru-control", "status:open"],
        },
        {
          id: 247, area: "board", title: "진행 티켓", project: "moru-control", kind: "task",
          priority: "normal", status: "in_progress", from: "moru", to: ["moru"], claimed_by: "moru",
          updated_at: 1_800_000_300, created_at: 1_800_000_050, comments: [], labels: ["project:moru-control", "status:in_progress"],
        },
        {
          id: 99, area: "editorial", title: "편집국 글", project: "writing", kind: "write",
          priority: "normal", status: "open", from: "moru", to: ["moru"], claimed_by: null,
          updated_at: 1_800_000_400, created_at: 1_800_000_010, comments: [], labels: ["project:writing", "status:open"],
        },
      ],
      auth: { enabled: false },
    },
  };
  const app = runInNewContext(
    `${source}\nstate.yard = fixture; ({ state, renderBoard, loadList })`,
    context,
  );
  fetchedUrls.length = 0;

  app.renderBoard();
  app.loadList();

  assert.equal(fetchedUrls.length, 0);
  const boardHtml = element("#yard").innerHTML;
  const listHtml = element("#list-items").innerHTML;
  assert.match(boardHtml, /#248/);
  assert.match(boardHtml, /#247/);
  assert.doesNotMatch(boardHtml, /#99/);
  assert.match(listHtml, /#248[\s\S]*?st-open[\s\S]*?열림[\s\S]*?미지정/);
  assert.match(listHtml, /#247[\s\S]*?st-in_progress[\s\S]*?진행 중[\s\S]*?모루/);
  assert.doesNotMatch(listHtml, /#99/);
  assert.equal(element("#list-total").textContent, "2건");

  // Mutating state.yard.issues updates both board and list identically
  context.fixture.issues[0].status = "in_progress";
  context.fixture.issues[0].claimed_by = "moru";
  app.loadList();
  assert.match(element("#list-items").innerHTML, /#248[\s\S]*?st-in_progress[\s\S]*?진행 중[\s\S]*?모루/);
});

test("web UI design polish: sidebar scope, daily stats chart, lounge comment_count, drawer actor/unverified, source hiding, and search view switch", async () => {
  const html = readFileSync(new URL("../src/web/assets/index.html", import.meta.url), "utf8");
  assert.match(html, /role="dialog" aria-modal="true"/);
  assert.match(html, /placeholder="일감 검색…"/);
  assert.match(html, /id="foot-brand">모루 마당</);
  assert.doesNotMatch(html, /moru-madang · 설치형/);

  const source = readAsset("yard.js").toString("utf8");
  const elements = new Map();
  const listeners = new Map();
  const element = selector => {
    if (!elements.has(selector)) {
      elements.set(selector, {
        value: "", innerHTML: "", textContent: "", hidden: false, disabled: false,
        dataset: {}, style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} },
        addEventListener(type, fn) { listeners.set(`${selector}:${type}`, fn); },
        setAttribute() {}, focus() {}, showModal() { this.open = true; },
        close() { this.open = false; listeners.get(`${selector}:close`)?.(); },
      });
    }
    return elements.get(selector);
  };
  const now = 1_800_000_000;
  const fixtureIssues = [
    {
      id: 10, area: "board", title: "열림 일감", body: "본문", project: "moru-madang", kind: "task",
      priority: "normal", status: "open", from: "owner", to: ["design"], claimed_by: null,
      updated_at: now - 120, created_at: now - 600, comments: [], labels: ["status:open"],
      next: [{ status: "in_progress", action: "진행 시작" }], unverified: true,
    },
    {
      id: 11, area: "lounge", title: "오늘의 수다방", body: "수다", project: null, kind: "chat",
      priority: "low", status: "open", from: "owner", to: ["all"], claimed_by: null,
      updated_at: now - 60, created_at: now - 300, comment_count: 14, comments: [], labels: ["kind:chat"],
    },
  ];
  const context = {
    document: { querySelector: element, querySelectorAll: () => [], addEventListener() {}, title: "", body: { dataset: {} } },
    window: { addEventListener(type, fn) { listeners.set(type, fn); } },
    history: {
      state: null,
      replaceState(state, _, hash) { this.state = state; context.location.hash = hash; },
      pushState(state, _, hash) {
        this.previous = { state: this.state, hash: context.location.hash };
        this.state = state;
        if (hash?.startsWith("#")) context.location.hash = hash;
      },
      back() {
        const oldHash = context.location.hash;
        this.state = this.previous.state;
        context.location.hash = this.previous.hash;
        listeners.get("popstate")();
        if (oldHash !== context.location.hash) listeners.get("hashchange")();
      },
    },
    location: { hash: "", search: "" },
    setInterval() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: url => {
      if (String(url).startsWith("/api/issues/")) {
        const id = Number(String(url).split("/").pop());
        const found = fixtureIssues.find(i => i.id === id) || {};
        return Promise.resolve({ ok: true, status: 200, json: async () => found });
      }
      return new Promise(() => {});
    },
    fixture: {
      source: { kind: "github", label: "taehwandev/madang", url: "https://github.com/taehwandev/madang" },
      auth: { enabled: true, user: "design" },
      agents: [
        { id: "design", name: "결이", role: "화면의 결을 맞추는 디자인 담당" },
        { id: "owner", name: "주인", role: "사람" },
      ],
      profiles: { brandName: "모루 마당", brandAvatar: "mo", agents: {} },
      stages: [{ status: "open", forge_name: "열림" }],
      summary: yardData.yardSummary(fixtureIssues),
      statistics: yardData.yardStatistics(fixtureIssues, now),
      issues: fixtureIssues,
    },
  };
  const app = runInNewContext(
    `${source}\nstate.yard = fixture; ({ state, renderSidebar, renderStatistics, renderSource, renderLounge, renderDrawer, renderAgents, openEditor, openIssue, closeIssue, loadList })`,
    context,
  );

  // Sidebar scope tag & no count badge on stats/agents
  app.renderSidebar();
  assert.match(element("#sidebar-filters").innerHTML, /sb-scope-tag[^>]*>전체</);
  const statsBtn = element("#sidebar-nav").innerHTML.match(/<button[^>]*data-view="stats"[\s\S]*?<\/button>/)?.[0] || "";
  const agentsBtn = element("#sidebar-nav").innerHTML.match(/<button[^>]*data-view="agents"[\s\S]*?<\/button>/)?.[0] || "";
  assert.doesNotMatch(statsBtn, /sb-count/);
  assert.doesNotMatch(agentsBtn, /sb-count/);

  // Source pill hidden unless error; shown inside brand settings modal
  app.renderSource();
  assert.equal(element("#source-pill").hidden, true);
  app.openEditor("brand");
  assert.match(element("#settings-body").innerHTML, /taehwandev\/madang/);
  assert.equal(context.history.state.madangDialog, "settings-dialog");
  context.history.back();
  assert.equal(element("#settings-dialog").open, false);
  app.openEditor("brand");
  element("#settings-dialog").close();
  assert.equal(context.history.state, null);

  // Statistics labels & daily chart
  app.renderStatistics();
  const statsHtml = element("#yard-statistics").innerHTML;
  assert.match(statsHtml, /신규 생성 \(30일\)/);
  assert.match(statsHtml, /지금 진행 중/);
  assert.match(statsHtml, /daily-chart-plot/);

  // Lounge uses comment_count
  app.state.view = "lounge";
  await app.renderLounge();
  assert.match(element("#lounge").innerHTML, /메시지 14개/);

  // Drawer default actor = logged-in user, unverified badge, no duplicate black pill in meta-grid
  await app.renderDrawer(10, false);
  const drawerHtml = element("#drawer-body").innerHTML;
  assert.match(drawerHtml, /<option value="design" selected>결이/);
  assert.match(drawerHtml, /class="unverified-badge"/);
  assert.match(drawerHtml, /class="meta-head-row"[\s\S]*?id="mark-seen-btn"/);
  assert.doesNotMatch(drawerHtml, /class="meta-grid"[\s\S]*?pill-project/);
  await app.openIssue(10);
  assert.equal(context.location.hash, "#/issue/10");
  assert.equal(element("#veil").hidden, false);
  context.history.back();
  assert.equal(app.state.openId, null);
  assert.equal(element("#veil").hidden, true);
  assert.equal(context.location.hash, "#/lounge");
  await app.openIssue(10);
  app.closeIssue();
  assert.equal(context.location.hash, "#/lounge");

  // Agents card separates @id and role, shows shared waiting banner
  app.renderAgents();
  const agentsHtml = element("#agents").innerHTML;
  assert.match(agentsHtml, /공용 대기 일감 <b>1건<\/b>/);
  assert.match(agentsHtml, /class="agent-handle">@design<\/span>/);
  assert.match(agentsHtml, /class="agent-role"/);

  // Search in stats switches view to list
  app.state.view = "stats";
  listeners.get("#search-input:input")({ target: { value: "없는검색어" } });
  assert.equal(app.state.view, "list");
  assert.match(element("#list-items").innerHTML, /필터 모두 해제/);
});

test("web UI renders cohesive parent-child sets across board, list tree, and drawer with kind/parent updates", async () => {
  const source = readAsset("yard.js").toString("utf8");
  const elements = new Map();
  const docListeners = new Map();
  const boardListeners = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      value: "", innerHTML: "", textContent: "", hidden: false, disabled: false, open: false,
      style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {}, reset() {}, showModal() {}, focus() {},
      addEventListener(type, fn) {
        if (selector === "#yard") boardListeners.set(type, fn);
      },
    });
    return elements.get(selector);
  };
  const issues = [
    {
      id: 291, title: "구글 문서 동기화 버그", body: "루트 본문", project: "moru-madang",
      parent_id: null, kind: "discuss", priority: "normal", status: "closed", area: "board",
      from: "duet", to: ["moru"], claimed_by: "moru", comments: [], labels: ["kind:discuss"],
      next: [], created_at: 100, updated_at: 300, version: "v291",
    },
    {
      id: 294, title: "수정 커밋", body: "중간 본문", project: "moru-madang",
      parent_id: 291, kind: "task", priority: "normal", status: "closed", area: "board",
      from: "moru", to: ["moru"], claimed_by: "moru", comments: [], labels: ["kind:task"],
      next: [{ status: "open" }], created_at: 110, updated_at: 310, version: "v294",
    },
    {
      id: 297, title: "운영 배포", body: "자식 본문", project: "moru-madang",
      parent_id: 294, kind: "task", priority: "high", status: "open", area: "board",
      from: "moru", to: ["moru"], claimed_by: null, comments: [], labels: ["kind:task"],
      next: [], created_at: 120, updated_at: 320, version: "v297",
    },
  ];
  const calls = [];
  const context = {
    document: {
      querySelector: element,
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      body: { dataset: {} },
    },
    window: { addEventListener() {} },
    location: { hash: "" },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    setInterval() {}, setTimeout() {}, clearTimeout() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (url, opt = {}) => {
      calls.push({ url, method: opt.method || "GET", body: opt.body ? JSON.parse(opt.body) : null });
      if (url === "/api/yard") return { ok: true, status: 200, json: async () => context.fixture };
      const m = String(url).match(/^\/api\/issues\/(\d+)$/);
      if (m) {
        const it = issues.find(x => x.id === Number(m[1]));
        return { ok: true, status: 200, json: async () => it };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    fixture: {
      agents: [{ id: "moru", name: "모루", role: "로컬" }, { id: "duet", name: "듀엣", role: "리뷰" }],
      profiles: { brandName: "모루 마당", brandAvatar: "mo", agents: {} },
      kinds: [{ id: "task", label: "작업" }, { id: "discuss", label: "논의" }],
      stages: [
        { status: "open", forge_name: "맡겨짐" },
        { status: "in_progress", forge_name: "달굼" },
        { status: "closed", forge_name: "거둠" },
      ],
      issues,
      summary: { projects: { "moru-madang": 3 }, assignees: { moru: 2, __none__: 1 }, statuses: { open: 1, closed: 2 }, rooms: [] },
      auth: { enabled: false },
    },
  };
  const app = runInNewContext(
    `${source}\nstate.yard = fixture; ({ state, renderBoard, loadList, renderDrawer })`,
    context,
  );

  // 1) Board renders parent bar (with a > b chain) on #297 and children tray on #291 & #294
  app.renderBoard();
  const boardHtml = element("#yard").innerHTML;
  assert.match(boardHtml, /card is-child/);
  assert.match(boardHtml, /data-stage="open"/);
  assert.match(boardHtml, /draggable="true" data-id="294"/);
  assert.match(boardHtml, /draggable="false" data-id="297"/);
  assert.match(boardHtml, /card-parent-bar" data-open-issue="294"/);
  assert.match(boardHtml, /#291 › #294/);
  assert.match(boardHtml, /card-children-tray/);
  assert.match(boardHtml, /1\/1 완료/);

  // 2) List groups 291 -> 294 -> 297 in family order with depth attributes
  app.loadList();
  const listHtml = element("#list-items").innerHTML;
  const idx291 = listHtml.indexOf('data-id="291"');
  const idx294 = listHtml.indexOf('data-id="294"');
  const idx297 = listHtml.indexOf('data-id="297"');
  assert.ok(idx291 >= 0 && idx291 < idx294 && idx294 < idx297, "a > b > c should render together in tree order");
  assert.match(listHtml, /data-id="297" data-depth="2"/);
  assert.match(listHtml, /data-toggle-family="291"/);

  // When parent is filtered out (status=open), #297 shows parent crumb
  app.state.status = "open";
  app.loadList();
  assert.match(element("#list-items").innerHTML, /list-parent-crumb" data-open-issue="294"/);
  app.state.status = null;

  // 3) Drawer shows breadcrumb lineage, kind switcher, parent selector, and sub-ticket panel
  app.state.openId = 294;
  await app.renderDrawer(294, false);
  const drawerHtml = element("#drawer-body").innerHTML;
  assert.match(drawerHtml.split("</header>")[0], /data-issue-id="294" data-status="open"/);
  assert.equal(drawerHtml.match(/class="move-row"/g).length, 1);
  assert.match(drawerHtml, /<nav class="drawer-lineage" aria-label="상위 티켓 경로">/);
  assert.match(drawerHtml, /data-open-issue="291"/);
  assert.match(drawerHtml, /id="drawer-kind-select"/);
  assert.match(drawerHtml, /id="drawer-parent-select"/);
  assert.match(drawerHtml, /data-parent-for-new="294"/);
  assert.match(drawerHtml, /data-open-issue="297"/);

  // 4) Changing kind selector sends PATCH /api/issues/294
  for (const fn of docListeners.get("change") || []) {
    await fn({ target: { id: "drawer-kind-select", value: "discuss", disabled: false } });
  }
  const patchCall = calls.find(c => c.method === "PATCH" && c.url === "/api/issues/294");
  assert.ok(patchCall, "expected PATCH /api/issues/294 on kind select change");
  assert.equal(patchCall.body.kind, "discuss");

  // Only a permitted drop from the board can post a transition.
  app.state.openId = null;
  const card = { isConnected: true, dataset: { id: "294" }, closest: () => card, classList: element("#yard").classList };
  const start = () => boardListeners.get("dragstart")({ target: card, dataTransfer: { setData() {} } });
  const drop = stage => boardListeners.get("drop")({
    target: { closest: () => ({ dataset: { stage } }) }, preventDefault() {},
  });
  start();
  await drop("closed");
  start();
  await drop("in_progress");
  start();
  boardListeners.get("dragend")();
  await drop("open");
  const moves = () => calls.filter(c => c.url.endsWith("/status"));
  assert.equal(moves().length, 0);
  start();
  await drop("open");
  assert.deepEqual(moves(), [{ url: "/api/issues/294/status", method: "POST", body: { status: "open", actor: "moru" } }]);
});

test("web UI populates project suggestions from HQ registered projects and issue projects without hardcoded defaults", () => {
  const source = readAsset("yard.js").toString("utf8");
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      value: "", innerHTML: "", textContent: "", hidden: false, disabled: false, open: false,
      style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {}, addEventListener() {}, reset() {}, showModal() {}, focus() {},
    });
    return elements.get(selector);
  };
  const context = {
    document: {
      querySelector: element,
      querySelectorAll: () => [],
      addEventListener() {},
      body: { dataset: {} },
    },
    window: { addEventListener() {} },
    location: { hash: "" },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    setInterval() {}, setTimeout() {}, clearTimeout() {},
    localStorage: { getItem: () => null, setItem() {} },
    fixture: {
      agents: [{ id: "moru", name: "모루", role: "로컬" }, { id: "owner", name: "주인", role: "관리" }],
      profiles: { brandName: "모루 마당", brandAvatar: "mo", agents: {} },
      kinds: [{ id: "task", label: "작업" }],
      stages: [{ status: "open", forge_name: "맡겨짐" }],
      registered_projects: ["moru-core", "spill"],
      projects: ["ad-hoc-app", "moru-core", "spill"],
      issues: [],
      summary: { projects: {}, assignees: {}, statuses: {}, rooms: [] },
      auth: { enabled: false },
    },
  };
  const app = runInNewContext(`${source}\nstate.yard = fixture; ({ state, openLeave })`, context);

  app.openLeave();
  const datalistHtml = element("#project-suggestions").innerHTML;
  assert.match(datalistHtml, /<option value="ad-hoc-app">/);
  assert.match(datalistHtml, /<option value="moru-core">/);
  assert.match(datalistHtml, /<option value="spill">/);
  assert.doesNotMatch(datalistHtml, /keyflow/);
  assert.doesNotMatch(datalistHtml, /presentation/);
});

test("rich text links Madang md attachments and keeps image embeds", () => {
  const source = readFileSync(new URL("../src/web/assets/yard-rich-text.js", import.meta.url), "utf8");
  const { renderInlineMd } = runInNewContext(`${source}\n({ renderInlineMd })`, {});
  const link = renderInlineMd("[📎 draft.md](/api/uploads/2026-12/1-abc.md?exp=1&sig=x)");
  assert.match(link, /<a class="md-link" href="\/api\/uploads\/2026-12\/1-abc\.md\?exp=1&amp;sig=x" target="_blank" rel="noopener">📎 draft\.md<\/a>/);
  assert.match(renderInlineMd("![chart](/api/uploads/2026-12/1-abc.png)"), /<img class="md-img"/);
  assert.doesNotMatch(renderInlineMd("[x](javascript:alert(1))"), /<a /);
});

test("web UI renders decision filter, publish check/close, topic cleanup, and latest draft controls", async () => {
  const source = readAsset("yard.js").toString("utf8");
  const elements = new Map();
  const docListeners = new Map();
  const calls = [];
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      value: "", innerHTML: "", textContent: "", hidden: false, disabled: false, open: false,
      style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {}, addEventListener() {}, reset() {}, showModal() {}, focus() {},
    });
    return elements.get(selector);
  };
  const now = Math.floor(Date.now() / 1000);
  const fixture = {
    agents: [
      { id: "mochi", name: "모찌", role: "기획" },
      { id: "moru", name: "모루", role: "개발" },
      { id: "owner", name: "주인", role: "사람" },
    ],
    profiles: { brandName: "모루 마당", brandAvatar: "mo", agents: {} },
    kinds: [{ id: "task", label: "작업" }, { id: "write", label: "글쓰기" }, { id: "discuss", label: "논의" }],
    stages: [
      { status: "open", forge_name: "맡겨짐" },
      { status: "in_progress", forge_name: "달굼" },
      { status: "blocked", forge_name: "보류" },
      { status: "closed", forge_name: "거둠" },
    ],
    projects: ["moru-madang", "writing"],
    issues: [
      {
        id: 801, title: "대표님 결정 필요 안건", body: "설명", project: "moru-madang",
        parent_id: null, kind: "task", priority: "normal", status: "in_progress", area: "board",
        from: "duet", to: ["moru"], claimed_by: "moru",
        needs_decision: true, decision_question: "운영 배포 진행할까요?",
        publish_check_needed: false, topic_cleanup_needed: false,
        latest_comment_id: 502,
        created_at: now - 3600, updated_at: now - 600, closed_at: 0,
        labels: ["status:in_progress"], next: [{ status: "closed", forge_name: "거둠", action: "완료" }],
        comments: [
          { id: 501, author: "mochi", body: "초안 v1", created_at: now - 1800 },
          { id: 502, author: "mochi", body: "최종본 v2", created_at: now - 600 },
        ],
      },
      {
        id: 802, title: "예약 발행 글", body: "글 본문", project: "writing",
        parent_id: null, kind: "write", priority: "normal", status: "open", area: "editorial",
        from: "mochi", to: ["mochi"], claimed_by: null,
        needs_decision: false, decision_question: null,
        scheduled_at: now - 1200, published_url: null,
        publish_check_needed: true, topic_cleanup_needed: false,
        latest_comment_id: null,
        created_at: now - 7200, updated_at: now - 1200, closed_at: 0,
        labels: ["kind:write"], next: [{ status: "in_progress", forge_name: "달굼", action: "진행 시작" }],
        comments: [],
      },
      {
        id: 803, title: "오래된 글감", body: "주제", project: "writing",
        parent_id: null, kind: "discuss", priority: "low", status: "open", area: "editorial",
        from: "mochi", to: ["all"], claimed_by: null,
        needs_decision: false, decision_question: null,
        publish_check_needed: false, topic_cleanup_needed: true,
        latest_comment_id: null,
        created_at: now - 10 * 86400, updated_at: now - 10 * 86400, closed_at: 0,
        labels: ["kind:discuss"], next: [],
        comments: [],
      },
    ],
    summary: { projects: { "moru-madang": 1, writing: 2 }, assignees: { moru: 1, __none__: 2 }, statuses: { open: 2, in_progress: 1 }, rooms: [] },
    auth: { enabled: false },
  };
  const context = {
    document: {
      querySelector: element,
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
      body: { dataset: {} },
    },
    window: { addEventListener() {} },
    location: { hash: "", href: "" },
    history: { state: null, replaceState() {}, pushState() {}, back() {} },
    setInterval() {}, setTimeout() {}, clearTimeout() {},
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (url, opt = {}) => {
      calls.push({ url, method: opt.method || "GET", body: opt.body ? JSON.parse(opt.body) : null });
      return { ok: true, status: 200, async json() { return url === "/api/yard" ? fixture : fixture.issues[0]; } };
    },
    fixture,
  };
  const app = runInNewContext(
    `${source}\nstate.yard = fixture; ({ state, renderSidebar, renderBoard, renderEditorial, renderDrawer })`,
    context,
  );

  // 1) Sidebar shows decision & publish-check filter counters
  app.renderSidebar();
  const sbHtml = element("#sidebar-filters").innerHTML;
  assert.match(sbHtml, /data-decision-filter="toggle"[\s\S]*결정 필요[\s\S]*<span class="sb-count">1<\/span>/);
  assert.match(sbHtml, /data-publish-filter="toggle"[\s\S]*발행 확인 필요[\s\S]*<span class="sb-count">1<\/span>/);

  // 2) Board renders decision badge + one-line question; editorial renders publish-check & topic-cleanup pills
  app.renderBoard();
  const boardHtml = element("#yard").innerHTML;
  assert.match(boardHtml, /pill-decision">결정 필요/);
  assert.match(boardHtml, /card-decision-q">운영 배포 진행할까요\?/);

  app.renderEditorial();
  const edHtml = element("#editorial").innerHTML;
  assert.match(edHtml, /pill-publish-check">발행 확인 필요/);
  assert.match(edHtml, /pill-topic-cleanup">글감 정리/);

  // 3) Drawer shows decision box + latest draft pill on #502 + mark-latest button on #501
  app.state.openId = 801;
  await app.renderDrawer(801, false);
  const drawer801 = element("#drawer-body").innerHTML;
  assert.match(drawer801, /drawer-decision-box/);
  assert.match(drawer801, /pill-latest-draft">최신본/);
  assert.match(drawer801, /data-mark-latest-comment="501"/);

  // 4) Clicking mark-latest sends PATCH /api/issues/801 with latest_comment_id: 501
  const mkClick = target => ({ target: { closest: sel => (sel === target.sel ? target : null) } });
  for (const fn of docListeners.get("click") || []) {
    await fn(mkClick({ sel: "[data-mark-latest-comment]", dataset: { markLatestComment: "501" } }));
  }
  const latestPatch = calls.find(c => c.method === "PATCH" && c.url === "/api/issues/801" && c.body.latest_comment_id === 501);
  assert.ok(latestPatch, "expected PATCH /api/issues/801 with latest_comment_id=501");

  // 5) Editorial drawer shows publish URL box and confirms publication via PATCH
  app.state.openId = 802;
  await app.renderDrawer(802, false);
  assert.match(element("#drawer-body").innerHTML, /id="publish-url-input"/);
  element("#publish-url-input").value = "https://blog.example.com/posts/802";
  for (const fn of docListeners.get("click") || []) {
    await fn(mkClick({ sel: "#publish-confirm-btn" }));
  }
  const pubPatch = calls.find(c => c.method === "PATCH" && c.url === "/api/issues/802" && c.body.published_url === "https://blog.example.com/posts/802");
  assert.ok(pubPatch, "expected PATCH /api/issues/802 with published_url");
});

test("sidebar publish-check and decision filters route to matching view, reset cleanly, and keep decision counts consistent", async () => {
  const source = readAsset("yard.js").toString("utf8");
  const elements = new Map();
  const docListeners = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      value: "", innerHTML: "", textContent: "", hidden: false, disabled: false, open: false,
      dataset: {},
      style: { setProperty() {} },
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute() {}, addEventListener() {}, reset() {}, showModal() {}, focus() {},
    });
    return elements.get(selector);
  };
  const now = Math.floor(Date.now() / 1000);
  const fixture = {
    agents: [
      { id: "mochi", name: "모찌", role: "기획" },
      { id: "moru", name: "모루", role: "개발" },
      { id: "owner", name: "주인", role: "사람" },
    ],
    profiles: { brandName: "모루 마당", brandAvatar: "mo", agents: {} },
    kinds: [{ id: "task", label: "작업" }, { id: "write", label: "글쓰기" }, { id: "discuss", label: "논의" }],
    stages: [
      { status: "open", forge_name: "열림" },
      { status: "in_progress", forge_name: "진행 중" },
      { status: "blocked", forge_name: "보류/막힘" },
      { status: "closed", forge_name: "완료" },
    ],
    projects: ["moru-madang", "writing"],
    issues: [
      {
        id: 801, area: "board", title: "보드 결정 필요", body: "설명", project: "moru-madang",
        parent_id: null, kind: "task", priority: "normal", status: "in_progress",
        from: "moru", to: ["owner"], claimed_by: "moru",
        needs_decision: true, decision_question: "운영 배포?", publish_check_needed: false,
        created_at: now - 3600, updated_at: now - 600, closed_at: 0, labels: [], next: [], comments: [],
      },
      {
        id: 802, area: "editorial", title: "편집국 발행 확인 글", body: "본문", project: "writing",
        parent_id: null, kind: "write", priority: "normal", status: "open",
        from: "mochi", to: ["mochi"], claimed_by: "mochi",
        needs_decision: false, decision_question: null, publish_check_needed: true,
        scheduled_at: now - 1200, published_url: null,
        created_at: now - 7200, updated_at: now - 1200, closed_at: 0, labels: [], next: [], comments: [],
      },
      {
        id: 803, area: "board", title: "완료된 결정 필요", body: "완료", project: "moru-madang",
        parent_id: null, kind: "task", priority: "low", status: "closed",
        from: "moru", to: ["owner"], claimed_by: "moru",
        needs_decision: true, decision_question: "완료됨", publish_check_needed: false,
        created_at: now - 9000, updated_at: now - 5000, closed_at: now - 5000, labels: [], next: [], comments: [],
      },
      {
        id: 804, area: "editorial", title: "편집국 결정 필요", body: "주제", project: "writing",
        parent_id: null, kind: "discuss", priority: "normal", status: "open",
        from: "mochi", to: ["owner"], claimed_by: null,
        needs_decision: true, decision_question: "주제 확정?", publish_check_needed: false,
        created_at: now - 5400, updated_at: now - 900, closed_at: 0, labels: [], next: [], comments: [],
      },
    ],
    summary: { projects: { "moru-madang": 2, writing: 2 }, assignees: { moru: 2, mochi: 1, __none__: 1 }, statuses: { open: 2, in_progress: 1, closed: 1 }, rooms: [] },
    auth: { enabled: false },
  };
  const savedViews = [];
  const hashes = [];
  const context = {
    document: {
      querySelector: element,
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
      body: { dataset: {} },
    },
    window: { addEventListener() {} },
    location: { hash: "#/board", href: "" },
    history: {
      state: null,
      replaceState(_s, _t, url) { hashes.push(url); context.location.hash = url; },
      pushState() {},
      back() {},
    },
    setInterval() {}, setTimeout() {}, clearTimeout() {},
    localStorage: { getItem: () => null, setItem(_k, v) { savedViews.push(v); } },
    fetch: async () => new Promise(() => {}),
    fixture,
  };
  const app = runInNewContext(
    `${source}\nstate.yard = fixture; ({ state, render })`,
    context,
  );
  const fireClick = async (matches, dataset = {}) => {
    const node = { dataset };
    const ev = {
      preventDefault() {},
      target: { closest: sel => (matches.includes(sel) ? node : null) },
    };
    for (const fn of docListeners.get("click") || []) await fn(ev);
  };

  // 1) Board -> click sidebar "발행 확인 필요" (1 editorial ticket) -> routes to editorial & closes mobile sidebar
  app.state.view = "board";
  app.state.mobileSidebarOpen = true;
  app.render();
  assert.match(element("#sidebar-filters").innerHTML, /data-decision-filter="toggle"[\s\S]*?<span class="sb-count">2<\/span>/);
  assert.match(element("#sidebar-filters").innerHTML, /data-publish-filter="toggle"[\s\S]*?<span class="sb-count">1<\/span>/);

  await fireClick(["[data-publish-filter]"], { publishFilter: "toggle" });
  assert.equal(app.state.view, "editorial");
  assert.equal(app.state.publishCheckOnly, true);
  assert.equal(app.state.mobileSidebarOpen, false);
  assert.equal(hashes.at(-1), "#/editorial");
  assert.match(element("#editorial").innerHTML, /data-id="802"/);
  assert.doesNotMatch(element("#editorial").innerHTML, /data-id="804"/);
  assert.match(element("#editorial").innerHTML, /id="editorial-active-pills"/);

  // 2) Editorial "전체" chip clears agent + publishCheckOnly + needsDecision together
  app.state.agent = "mochi";
  await fireClick(["[data-editorial-reset]", "[data-publish-filter]", "[data-agent]"], { editorialReset: "1", publishFilter: "0", agent: "" });
  assert.equal(app.state.agent, null);
  assert.equal(app.state.publishCheckOnly, false);
  assert.equal(app.state.needsDecision, false);
  assert.match(element("#editorial").innerHTML, /data-id="802"/);
  assert.match(element("#editorial").innerHTML, /data-id="804"/);

  // 3) List -> click sidebar "발행 확인 필요" -> routes to editorial showing #802
  app.state.view = "list";
  app.render();
  await fireClick(["[data-publish-filter]"], { publishFilter: "toggle" });
  assert.equal(app.state.view, "editorial");
  assert.match(element("#editorial").innerHTML, /data-id="802"/);

  // 4) Clicking "결정 필요" while publishCheckOnly is ON switches cleanly to list showing 2 active items (#801, #804), excluding closed #803
  await fireClick(["[data-decision-filter]"], { decisionFilter: "toggle" });
  assert.equal(app.state.needsDecision, true);
  assert.equal(app.state.publishCheckOnly, false);
  assert.equal(app.state.view, "list");
  assert.equal(element("#list-total").textContent, "2건");
  assert.match(element("#list-items").innerHTML, /data-id="801"/);
  assert.match(element("#list-items").innerHTML, /data-id="804"/);
  assert.doesNotMatch(element("#list-items").innerHTML, /data-id="803"/);

  // 5) #brand-reset clears needsDecision and publishCheckOnly too
  await fireClick(["#brand-reset"]);
  assert.equal(app.state.view, "board");
  assert.equal(app.state.needsDecision, false);
  assert.equal(app.state.publishCheckOnly, false);
  assert.match(element("#yard").innerHTML, /data-id="801"/);
});
