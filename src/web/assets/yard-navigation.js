// owner: yard-navigation js; allowed imports: shared yard browser scope; forbidden imports: external packages and server internals; callers/tests: yard asset bundle, web UI tests; verification: node tests, Rust server tests, mobile browser
const SB_ICONS = {
  board: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="3.5" width="4" height="13" rx="1"/><rect x="8" y="3.5" width="4" height="9" rx="1"/><rect x="13" y="3.5" width="4" height="11" rx="1"/></svg>`,
  list: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 5.5h12M4 10h12M4 14.5h12" stroke-linecap="round"/></svg>`,
  stats: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 15.5V10m4.5 5.5V5.5M13 15.5V8m3 7.5v-4" stroke-linecap="round"/></svg>`,
  editorial: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4.5 4h11v12h-11z" rx="1"/><path d="M7.5 8h5M7.5 11.5h3.5" stroke-linecap="round"/></svg>`,
  lounge: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 5.5a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3H5.5A1.5 1.5 0 0 1 4 11.5z" stroke-linejoin="round"/></svg>`,
  agents: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="8" cy="7" r="2.5"/><path d="M3.5 15.5c.6-2.2 2.2-3.5 4.5-3.5s3.9 1.3 4.5 3.5" stroke-linecap="round"/><circle cx="14" cy="8" r="2"/><path d="M13.5 12c1.6.2 2.7 1.2 3.2 2.8" stroke-linecap="round"/></svg>`,
  filter: `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3.5 5h13l-4.8 5.6v4.4l-3.4 1.5v-5.9z" stroke-linejoin="round"/></svg>`,
  room: `<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M5 7h10M5 13h10M8 4l-1.2 12M13.2 4L12 16" stroke-linecap="round"/></svg>`,
};

function _renderSidebarFilters(summary, allBoard) {
  const statusOrder = ["open", "in_progress", "blocked", "closed", "cancelled"];
  const statusItems = statusOrder
    .filter(st => summary.statuses[st] !== undefined || st !== "cancelled")
    .map(st => `<button class="sb-item ${state.status === st ? "on" : ""}" data-status-filter="${esc(st)}" type="button">
      <span class="sb-item-left"><span class="status-dot st-${esc(st)}"></span><span class="sb-item-text">${esc(STAGE_LABELS[st] || st)}</span></span>
      <span class="sb-count">${summary.statuses[st] || 0}</span>
    </button>`).join("");

  const projectEntries = Object.entries(summary.projects || {})
    .sort((a, b) => (a[0] === "__none__" ? 1 : b[0] === "__none__" ? -1 : b[1] - a[1] || a[0].localeCompare(b[0])));
  const totalIssues = Object.values(summary.projects || {}).reduce((s, n) => s + n, 0) || allBoard.length;
  const projectItems = [
    `<button class="sb-item ${!state.project ? "on" : ""}" data-project="" type="button"><span class="sb-item-left"><span class="sb-item-text">전체</span></span><span class="sb-count">${totalIssues}</span></button>`,
    ...projectEntries.map(([key, cnt]) => `<button class="sb-item ${state.project === key ? "on" : ""}" data-project="${esc(key)}" type="button"><span class="sb-item-left"><span class="sb-item-text">${esc(key === "__none__" ? "미지정" : key)}</span></span><span class="sb-count">${cnt}</span></button>`),
  ].join("");

  const assigneeEntries = Object.entries(summary.assignees || {})
    .sort((a, b) => (a[0] === "__none__" ? 1 : b[0] === "__none__" ? -1 : b[1] - a[1] || a[0].localeCompare(b[0])));
  const assigneeItems = [
    `<button class="sb-item ${!state.agent ? "on" : ""}" data-agent="" type="button"><span class="sb-item-left"><span class="sb-item-text">전체</span></span><span class="sb-count">${totalIssues}</span></button>`,
    ...assigneeEntries.map(([key, cnt]) => {
      if (key === "__none__") {
        return `<button class="sb-item ${state.agent === "__none__" ? "on" : ""}" data-agent="__none__" type="button"><span class="sb-item-left"><span class="ava-initial ava-none">–</span><span class="sb-item-text">미지정</span></span><span class="sb-count">${cnt}</span></button>`;
      }
      const a = agentInfo(key);
      return `<button class="sb-item ${state.agent === key ? "on" : ""}" data-agent="${esc(key)}" type="button"><span class="sb-item-left">${agentIconSmall(a)}<span class="sb-item-text">${esc(a.name)}</span></span><span class="sb-count">${cnt}</span></button>`;
    }),
  ].join("");

  const filtersEl = $("#sidebar-filters");
  if (!filtersEl) return;
  const scope = `<span class="sb-scope-tag" title="편집국·수다방 포함 전체 기준">전체</span>`;
  const decisionCount = (state.yard?.issues || []).filter(i => i.needs_decision && i.status !== "closed" && i.status !== "cancelled").length;
  const publishCheckCount = (state.yard?.issues || []).filter(i => i.publish_check_needed).length;
  filtersEl.innerHTML = `
    <div class="sb-group"><div class="sb-group-head"><span class="sb-group-title">확인 필요 ${scope}</span>${(state.needsDecision || state.publishCheckOnly) ? `<button class="sb-clear" data-decision-filter="0" data-publish-filter="0" type="button">해제</button>` : ""}</div><div class="sb-list">
      <button class="sb-item ${state.needsDecision ? "on" : ""}" data-decision-filter="toggle" type="button"><span class="sb-item-left"><span class="status-dot st-blocked"></span><span class="sb-item-text">결정 필요</span></span><span class="sb-count">${decisionCount}</span></button>
      <button class="sb-item ${state.publishCheckOnly ? "on" : ""}" data-publish-filter="toggle" type="button"><span class="sb-item-left"><span class="status-dot st-in_progress"></span><span class="sb-item-text">발행 확인 필요</span></span><span class="sb-count">${publishCheckCount}</span></button>
    </div></div>
    <div class="sb-group"><div class="sb-group-head"><span class="sb-group-title">상태 ${scope}</span>${state.status ? `<button class="sb-clear" data-status-filter="" type="button">해제</button>` : ""}</div><div class="sb-list">${statusItems}</div></div>
    <div class="sb-group"><div class="sb-group-head"><span class="sb-group-title">프로젝트 ${scope}</span>${state.project ? `<button class="sb-clear" data-project="" type="button">해제</button>` : ""}</div><div class="sb-list">${projectItems}</div></div>
    <div class="sb-group"><div class="sb-group-head"><span class="sb-group-title">담당자 ${scope}</span>${state.agent ? `<button class="sb-clear" data-agent="" type="button">해제</button>` : ""}</div><div class="sb-list">${assigneeItems}</div></div>`;
}

function renderSidebar() {
  const navEl = $("#sidebar-nav");
  if (!navEl) return;
  const summary = state.yard.summary || { projects: {}, assignees: {}, statuses: {}, rooms: [] };
  const allBoard = boardIssues();
  const activeBoard = allBoard.filter(i => i.status !== "closed" && i.status !== "cancelled").length;
  const activeEditorial = editorialIssues().filter(i => i.status !== "closed").length;
  const rooms = summary.rooms && summary.rooms.length ? summary.rooms : chatRooms();
  const liveAgents = summarizeAgents(state.yard).filter(r => r.presence === "live").length;

  const navItems = [
    { id: "board", label: "보드", count: activeBoard },
    { id: "list", label: "목록", count: allBoard.length },
    { id: "stats", label: "통계", count: null },
    { id: "editorial", label: "편집국", count: activeEditorial },
    { id: "lounge", label: "수다방", count: rooms.length },
    { id: "agents", label: "에이전트", count: null, liveDot: liveAgents > 0, liveCount: liveAgents },
  ];

  navEl.innerHTML = navItems.map(item => {
    const rightBadge = item.count !== null
      ? `<span class="sb-count">${item.count}</span>`
      : (item.liveDot ? `<span class="sb-live-dot" title="활동 중 ${item.liveCount}명" aria-label="활동 중 ${item.liveCount}명"></span>` : "");
    const titleAttr = item.count !== null ? `${item.label} (${item.count})` : item.label;
    return `<button class="sb-nav-item ${state.view === item.id ? "on" : ""}" data-view="${item.id}" type="button" title="${esc(titleAttr)}"><span class="sb-icon">${SB_ICONS[item.id]}</span><span class="sb-label">${esc(item.label)}</span>${rightBadge}</button>`;
  }).join("");

  _renderSidebarFilters(summary, allBoard);

  const roomsEl = $("#sidebar-rooms");
  if (roomsEl) {
    roomsEl.innerHTML = `
      <div class="sb-group">
        <div class="sb-group-head"><span>채팅방</span><span class="sb-head-count">${rooms.length}</span></div>
        <div class="sb-list">
          ${rooms.length
            ? rooms.map(r => `<button class="sb-item ${state.view === "lounge" && state.loungeId === r.id ? "on" : ""}" data-sidebar-room="${r.id}" type="button"><span class="sb-item-left"><span class="sb-room-hash">${SB_ICONS.room}</span><span class="sb-item-text">${esc(r.title)}</span></span></button>`).join("")
            : `<p class="sb-empty">열린 채팅방 없음</p>`}
        </div>
      </div>`;
  }
}

function _hasActiveFilters() {
  return Boolean(state.status || state.project || state.agent || state.kind || state.needsDecision || state.publishCheckOnly || state.query);
}

function activeFilterPillsHtml() {
  const pills = [];
  if (state.needsDecision) pills.push(`<button class="active-pill" data-decision-filter="0" type="button">결정 필요 ${UI_ICONS.closeSm}</button>`);
  if (state.publishCheckOnly) pills.push(`<button class="active-pill" data-publish-filter="0" type="button">발행 확인 필요 ${UI_ICONS.closeSm}</button>`);
  if (state.status) pills.push(`<button class="active-pill" data-status-filter="" type="button">상태: ${esc(STAGE_LABELS[state.status] || state.status)} ${UI_ICONS.closeSm}</button>`);
  if (state.project) pills.push(`<button class="active-pill" data-project="" type="button">프로젝트: ${esc(state.project === "__none__" ? "미지정" : state.project)} ${UI_ICONS.closeSm}</button>`);
  if (state.agent) {
    const label = state.agent === "__none__" ? "미지정" : agentInfo(state.agent).name;
    pills.push(`<button class="active-pill" data-agent="" type="button">담당: ${esc(label)} ${UI_ICONS.closeSm}</button>`);
  }
  if (pills.length > 1) {
    pills.push(`<button class="active-pill active-pill-reset" id="clear-all-filters" type="button">모두 해제</button>`);
  }
  return pills.join("");
}

function renderListHeader() {
  const pillsEl = $("#list-active-pills");
  if (pillsEl) pillsEl.innerHTML = activeFilterPillsHtml();
  const sortEl = $("#list-sort");
  if (sortEl) sortEl.value = state.listSort;
  const dirEl = $("#list-dir");
  if (dirEl) dirEl.textContent = state.listDir === "desc" ? "최신순 ↓" : "오래된순 ↑";
}

function renderListRow(entry) {
  const issue = entry.issue || entry;
  const depth = entry.depth || 0;
  const visibleChildCount = entry.visibleChildCount || 0;
  const allChildren = entry.allChildren || [];
  const collapsed = Boolean(entry.collapsed);
  const hiddenParent = entry.hiddenParent || null;
  const t = splitTitle(issue.title);
  const kind = issue.kind || "task";
  const proj = issue.project ? `<span class="pill pill-project-subtle">${esc(issue.project)}</span>` : `<span class="list-muted">—</span>`;
  const prio = issue.priority === "high" ? `<span class="pill pill-prio-high">긴급</span>` : "";
  const decisionPill = issue.needs_decision ? `<span class="pill pill-decision">결정 필요</span>` : "";
  const pubCheckPill = issue.publish_check_needed ? `<span class="pill pill-publish-check">발행 확인 필요</span>` : "";
  const topicCleanupPill = issue.topic_cleanup_needed ? `<span class="pill pill-topic-cleanup">글감 정리</span>` : "";
  const kindTag = kind !== "task" ? `<span class="pill pill-kind-neutral">${esc(KIND_LABELS[kind] || kind)}</span>` : "";
  const who = issue.claimed_by
    ? agentPill(issue.claimed_by, "list-ava")
    : `<span class="list-muted">미지정</span>`;
  const prog = allChildren.length ? childProgress(allChildren) : null;
  const familyPill = prog ? `<span class="list-family-pill" title="하위 티켓 ${prog.total}건 중 ${prog.done}건 완료">하위 ${prog.done}/${prog.total}</span>` : "";
  const toggleBtn = visibleChildCount > 0
    ? `<button type="button" class="list-family-toggle" data-toggle-family="${issue.id}" aria-expanded="${collapsed ? "false" : "true"}" title="${collapsed ? "하위 티켓 펼치기" : "하위 티켓 접기"}">${collapsed ? "▸" : "▾"}</button>`
    : "";
  const treeLead = depth > 0
    ? `<span class="list-tree-indent" style="--depth:${depth}"><span class="list-tree-elbow" aria-hidden="true">└</span>${toggleBtn}</span>`
    : (toggleBtn ? `<span class="list-tree-indent" style="--depth:0">${toggleBtn}</span>` : "");
  const parentCrumb = hiddenParent
    ? `<button type="button" class="list-parent-crumb" data-open-issue="${hiddenParent.id}" title="상위 티켓 #${hiddenParent.id} 열기"><span aria-hidden="true">↳</span><span>#${hiddenParent.id} ${esc(shortTitle(hiddenParent.title, 20))}</span></button>`
    : "";
  const rowCls = `list-row${depth > 0 ? " is-family-child" : (visibleChildCount > 0 ? " is-family-root" : "")}`;

  return `<tr class="${rowCls}" data-id="${issue.id}" data-depth="${depth}" tabindex="0" role="button" aria-label="#${issue.id} ${esc(t.text)}">
    <td class="col-no"><span class="issue-no">#${issue.id}</span></td>
    <td class="col-title">
      <div class="list-title-cell">
        ${treeLead}${parentCrumb}
        <span class="list-title-text">${esc(t.text)}</span>
        ${familyPill}${decisionPill}${pubCheckPill}${topicCleanupPill}${prio}${kindTag}
      </div>
    </td>
    <td class="col-proj">${proj}</td>
    <td class="col-stat"><span class="list-status"><span class="status-dot st-${esc(issue.status)}"></span>${esc(STAGE_LABELS[issue.status] || issue.status)}</span></td>
    <td class="col-who">${who}</td>
    <td class="col-time" title="${esc(when(issue.updated_at))}">${ago(issue.updated_at)}</td>
  </tr>`;
}

function loadList() {
  if (!state.yard) return;
  const sortKey = state.listSort === "created" ? "created_at" : "updated_at";
  const dir = state.listDir === "asc" ? 1 : -1;
  const filtered = boardIssues().filter(matchesFilters);
  const rows = buildFamilyListRows(filtered, state.yard.issues, sortKey, dir);
  const perPage = 25;
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  listPageNumber = Math.min(Math.max(1, listPageNumber), totalPages);
  const start = total ? (listPageNumber - 1) * perPage + 1 : 0;
  const end = Math.min(total, listPageNumber * perPage);
  const pageRows = rows.slice((listPageNumber - 1) * perPage, listPageNumber * perPage);
  const tbody = $("#list-items");
  if (tbody) {
    tbody.innerHTML = pageRows.length
      ? pageRows.map(renderListRow).join("")
      : `<tr><td colspan="6" class="list-empty"><div class="empty-state"><p>조건에 맞는 일감이 없습니다.</p>${_hasActiveFilters() ? `<button class="btn-ghost empty-reset-btn" data-reset-all-filters="1" type="button">필터 모두 해제</button>` : ""}</div></td></tr>`;
  }
  const totalEl = $("#list-total");
  if (totalEl) totalEl.textContent = `${total}건`;
  const rangeEl = $("#list-range");
  if (rangeEl) rangeEl.textContent = total ? `${start}–${end} / 총 ${total}건` : "0건";
  const pageEl = $("#list-page");
  if (pageEl) pageEl.textContent = `${listPageNumber} / ${totalPages}`;
  const prevEl = $("#list-prev");
  if (prevEl) prevEl.disabled = listPageNumber <= 1;
  const nextEl = $("#list-next");
  if (nextEl) nextEl.disabled = listPageNumber * perPage >= total;
}
