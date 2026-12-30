// owner: yard-board js; allowed imports: shared yard browser scope; forbidden imports: external packages and server internals; callers/tests: yard asset bundle, web UI tests; verification: node tests, Rust server tests, mobile browser
async function issueDetail(id) {
  const summary = state.yard?.issues.find(i => i.id === id);
  const cached = detailCache.get(id);
  if (summary?.version && cached?.version === summary.version) return cached;
  const detail = await api(`/api/issues/${id}`);
  detailCache.set(id, detail);
  return detail;
}

function renderSource() {
  const s = state.yard.source || { kind: "local", label: "로컬 JSON" };
  const pill = $("#source-pill");
  if (!pill) return;
  const hasError = Boolean(s.error || s.failed || s.status === "error");
  pill.hidden = !hasError;
  if (hasError) {
    pill.innerHTML = `<span class="source-dot warn"></span>연결 확인 필요${s.error ? ` · ${esc(s.error)}` : ""}`;
  } else {
    pill.innerHTML = "";
  }
}

function _closeProfileMenu() {
  const dd = $("#profile-dropdown");
  const btn = $("#profile-btn");
  if (dd) dd.hidden = true;
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function renderAuth() {
  const auth = state.yard.auth || { enabled: false };
  const menu = $("#profile-menu");
  const foot = $("#sidebar-foot");
  if (menu) menu.hidden = !auth.enabled;
  if (foot) foot.hidden = !auth.enabled;
  if (!auth.enabled) {
    _closeProfileMenu();
    return;
  }
  const known = auth.user && state.yard?.agents?.some(a => a.id === auth.user);
  const info = known ? agentInfo(auth.user) : null;
  const label = info ? info.name : (auth.user || "사용자");
  const avaHtml = info ? agentIconSmall(info) : `<span class="ava-initial" style="--c:#3f3f46">${esc(label.slice(0, 1))}</span>`;
  const avaEl = $("#profile-ava");
  if (avaEl) avaEl.innerHTML = avaHtml;
  const nameEl = $("#profile-name");
  if (nameEl) nameEl.textContent = label;
  const headEl = $("#profile-dropdown-head");
  if (headEl) {
    headEl.innerHTML = `<b>${esc(label)}</b>${auth.user ? `<span>@${esc(auth.user)}</span>` : ""}`;
  }
  if (foot) {
    foot.innerHTML = `
      <div class="sb-user">
        <span class="sb-user-info">${avaHtml}<span class="sb-user-name">${esc(label)}</span></span>
        <button class="btn-ghost sb-logout-btn" type="button" data-logout-btn="1">로그아웃</button>
      </div>`;
  }
}

function renderModeTabs() {
  if (document.querySelectorAll) {
    document.querySelectorAll(".mode-tab").forEach(btn => {
      btn.classList.toggle("on", btn.dataset.view === state.view);
    });
  }
  const allBoard = boardIssues();
  const activeBoard = allBoard.filter(i => i.status !== "closed" && i.status !== "cancelled").length;
  const boardBadge = $("#board-badge");
  if (boardBadge) boardBadge.textContent = String(activeBoard);
  const listBadge = $("#list-badge");
  if (listBadge) listBadge.textContent = String(allBoard.length);
  const editorialBadge = $("#editorial-badge");
  if (editorialBadge) {
    editorialBadge.textContent = String(editorialIssues().filter(i => i.status !== "closed").length);
  }
  const loungeBadge = $("#lounge-badge");
  if (loungeBadge) loungeBadge.textContent = String(chatRooms().length);
  const agentsBadge = $("#agents-badge");
  if (agentsBadge) {
    agentsBadge.textContent = String(summarizeAgents(state.yard).filter(r => r.presence === "live").length);
  }
}

function renderFilters() {
  const issues = boardIssues();
  const kinds = (state.yard.kinds || []).filter(k => k.id !== "chat" && k.id !== "write");
  if (state.kind === "write" || state.kind === "chat") state.kind = null;
  const kindEl = $("#kind-filters");
  if (kindEl) {
    kindEl.innerHTML = [
      `<button class="chip ${state.kind ? "" : "on"}" data-kind="">전체</button>`,
      ...kinds.map(k => `<button class="chip ${state.kind === k.id ? "on" : ""}" data-kind="${esc(k.id)}">${esc(k.label)}</button>`),
    ].join("");
  }
  const pillsEl = $("#active-filter-pills");
  if (pillsEl) pillsEl.innerHTML = activeFilterPillsHtml();

  const cancelledCount = issues.filter(i => i.status === "cancelled" && matchesFilters(i)).length;
  const toggleBtn = $("#toggle-cancelled");
  if (toggleBtn) {
    toggleBtn.classList.toggle("on", state.showCancelled);
    toggleBtn.textContent = state.showCancelled
      ? `취소됨 표시 중 (${cancelledCount})`
      : `취소됨 (${cancelledCount})`;
  }
}

function renderCard(issue, hIdx = buildHierarchyIndex(state.yard?.issues || [])) {
  const t = splitTitle(issue.title);
  const kind = issue.kind || "task";
  const last = issue.comments && issue.comments.length ? issue.comments[issue.comments.length - 1] : null;
  const projectPill = issue.project ? `<span class="pill pill-project">${esc(issue.project)}</span>` : "";
  const kindPill = `<span class="pill pill-kind-${esc(kind)}">${esc(KIND_LABELS[kind] || kind)}</span>`;
  const prioPill = issue.priority === "high" ? `<span class="pill pill-prio-high">긴급</span>` : "";
  const decisionPill = issue.needs_decision ? `<span class="pill pill-decision">결정 필요</span>` : "";
  const pubCheckPill = issue.publish_check_needed ? `<span class="pill pill-publish-check">발행 확인 필요</span>` : "";
  const topicCleanupPill = issue.topic_cleanup_needed ? `<span class="pill pill-topic-cleanup">글감 정리</span>` : "";
  const overduePill = isOverdue(issue) ? `<span class="pill pill-overdue">기한 지남</span>` : "";
  const samplePill = t.sample ? `<span class="pill pill-sample">예시</span>` : "";
  const decisionLine = issue.needs_decision && issue.decision_question
    ? `<p class="card-decision-q">${esc(issue.decision_question)}</p>`
    : "";
  const claimed = issue.claimed_by ? `<span class="ava claimed">담당 ${esc(agentInfo(issue.claimed_by).name)}</span>` : "";
  const lastBody = last ? stripMetaComments(last.body) : "";
  const foot = last
    ? `<div class="card-foot"><span class="card-foot-count">${UI_ICONS.chat} ${issue.comments.length}</span><span class="card-foot-snippet"><b>${esc(agentInfo(last.author).name)}</b> ${esc(lastBody)}</span></div>`
    : "";
  const parentBar = renderCardParentBar(issue, hIdx);
  const childrenTray = renderCardChildrenTray(issue, hIdx);
  const cls = `card${issue.parent_id != null ? " is-child" : ""}${childrenTray ? " has-children" : ""}`;

  return `<article class="${cls}" draggable="${issue.area === "board" && !!issue.next?.length}" data-id="${issue.id}" tabindex="0" role="button" aria-label="#${issue.id} ${esc(t.text)}">
    ${parentBar}
    <div class="card-top">
      <span class="issue-no">#${issue.id}</span>
      ${projectPill}${kindPill}${decisionPill}${pubCheckPill}${topicCleanupPill}${prioPill}${overduePill}${samplePill}
      <span class="card-time" title="${esc(when(issue.updated_at))}">${ago(issue.updated_at)}</span>
    </div>
    <h3 class="card-title">${esc(t.text)}</h3>
    ${decisionLine}
    <div class="card-route">
      ${agentPill(issue.from)}
      <span class="route-arrow">→</span>
      ${recipientsHtml(issue)}
      ${claimed}
    </div>
    ${childrenTray}
    ${foot}
  </article>`;
}

function renderBoard() {
  clearBoardDrag();
  const filtered = boardIssues().filter(matchesFilters);
  const stages = state.yard.stages.filter(s => state.showCancelled || s.status !== "cancelled");
  const board = $("#yard");
  board.style.setProperty("--cols", String(stages.length));

  if (!filtered.length && _hasActiveFilters()) {
    board.innerHTML = `<div class="board-empty-state">
      <p>조건에 맞는 일감이 없습니다.</p>
      <button class="btn-ghost empty-reset-btn" data-reset-all-filters="1" type="button">필터 모두 해제</button>
    </div>`;
    return;
  }

  const hIdx = buildHierarchyIndex(state.yard.issues);
  board.innerHTML = stages.map(s => {
    let items = filtered.filter(i => i.status === s.status);
    const total = items.length;
    let more = "";
    if (s.status === "closed" && !state.showAllClosed && total > 6) {
      items = items.slice(0, 6);
      more = `<button class="more-btn" id="more-closed" type="button">완료된 일감 ${total - 6}개 더 보기</button>`;
    }
    const label = STAGE_LABELS[s.status] || s.forge_name;
    return `<section class="col" data-stage="${esc(s.status)}" aria-label="${esc(label)}">
      <header class="col-head">
        <div class="col-title-wrap">
          <span class="status-dot st-${esc(s.status)}"></span>
          <h2>${esc(label)}</h2>
        </div>
        <span class="col-count">${total}</span>
      </header>
      <div class="col-cards">
        ${items.length ? items.map(it => renderCard(it, hIdx)).join("") : `<p class="empty-col">항목 없음</p>`}
        ${more}
      </div>
    </section>`;
  }).join("");
}

// ---------- 편집국 (글감 논의 · 집필 · 발행) ----------

function renderEditorial() {
  const allEd = editorialIssues();
  const activeEd = allEd.filter(i => i.status !== "closed");
  const items = allEd.filter(i => {
    if (state.publishCheckOnly && !isPublishCheckNeeded(i)) return false;
    if (state.needsDecision && !isDecisionNeeded(i)) return false;
    if (state.agent && !involves(i, state.agent)) return false;
    if (!state.query) return true;
    const q = state.query.toLowerCase();
    return `${i.id} ${i.title} ${i.body || ""}`.toLowerCase().includes(q);
  });
  const pubCheckCnt = allEd.filter(isPublishCheckNeeded).length;
  const isAllOn = !state.agent && !state.publishCheckOnly && !state.needsDecision;
  const agentChips = [
    `<button class="chip ${isAllOn ? "on" : ""}" data-editorial-reset="1" data-agent="" data-publish-filter="0" data-decision-filter="0" type="button">전체 <span class="chip-count">${activeEd.length}</span></button>`,
    `<button class="chip ${state.publishCheckOnly ? "on" : ""}" data-publish-filter="toggle" type="button">발행 확인 필요 <span class="chip-count">${pubCheckCnt}</span></button>`,
    ...state.yard.agents.map(base => {
      const a = agentInfo(base.id);
      const cnt = activeEd.filter(i => involves(i, a.id)).length;
      return `<button class="chip ${state.agent === a.id ? "on" : ""}" data-agent="${esc(a.id)}" type="button">${agentIconSmall(a)}${esc(a.name)} <span class="chip-count">${cnt}</span></button>`;
    }),
  ].join("");
  const activePills = activeFilterPillsHtml();
  const hIdx = buildHierarchyIndex(state.yard.issues);
  const stages = ["open", "in_progress", "blocked", "closed"];
  const boardBody = !items.length && _hasActiveFilters()
    ? `<div class="board-empty-state"><p>조건에 맞는 일감이 없습니다.</p><button class="btn-ghost empty-reset-btn" data-reset-all-filters="1" type="button">필터 모두 해제</button></div>`
    : stages.map(st => {
      const colItems = items.filter(i => i.status === st);
      return `<section class="col" aria-label="${EDITORIAL_STAGE_LABELS[st]}">
      <header class="col-head">
        <div class="col-title-wrap">
          <span class="status-dot st-${st}"></span>
          <h2>${EDITORIAL_STAGE_LABELS[st]}</h2>
        </div>
        <span class="col-count">${colItems.length}</span>
      </header>
      <div class="col-cards">
        ${colItems.length ? colItems.map(it => renderCard(it, hIdx)).join("") : `<p class="empty-col">항목 없음</p>`}
      </div>
    </section>`;
    }).join("");

  $("#editorial").innerHTML = `
    <div class="editorial-banner">
      <div>
        <h2>편집국 · 글감 논의 & 집필</h2>
        <p>주제 논의(글감) → 초안 집필 → 발행 완료</p>
      </div>
      <div class="inline-row">
        <button class="btn-ghost" id="new-topic-btn" type="button">+ 글감 논의 열기</button>
        <button class="btn-primary" id="new-draft-btn" type="button">+ 새 글 집필 맡기기</button>
      </div>
    </div>
    <div class="filter-row" style="padding:0 2px;">
      <span class="filter-label">참여자</span>
      <div class="chip-group">${agentChips}</div>
      ${activePills ? `<div class="active-filter-pills" id="editorial-active-pills">${activePills}</div>` : ""}
    </div>
    <div class="board" style="--cols:${stages.length}">${boardBody}</div>`;
}

// Keep cards in their confirmed column until the shared status request succeeds.
let draggedCard = null;
let dropColumn = null;

function clearBoardDrag() {
  draggedCard?.classList.remove("dragging");
  dropColumn?.classList.remove("drop-target");
  draggedCard = dropColumn = null;
}

function boardMoveTarget(target) {
  const column = target.closest("#yard [data-stage]");
  if (!column || !draggedCard?.isConnected) return;
  const issue = state.yard.issues.find(i => i.id === Number(draggedCard.dataset.id));
  const status = column.dataset.stage;
  if (issue && issue.status !== status && issue.next?.some(n => n.status === status)) {
    return { column, issue, status };
  }
}

$("#yard").addEventListener("dragstart", e => {
  const card = e.target.closest('.card[draggable="true"]');
  if (!card || e.target !== card || savingStatus.has(Number(card.dataset.id))) {
    e.preventDefault();
    return;
  }
  draggedCard = card;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("application/x-madang-issue", card.dataset.id);
  card.classList.add("dragging");
});

$("#yard").addEventListener("dragover", e => {
  const target = boardMoveTarget(e.target);
  if (dropColumn !== target?.column) {
    dropColumn?.classList.remove("drop-target");
    dropColumn = target?.column;
    dropColumn?.classList.add("drop-target");
  }
  if (!target) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "move";
});

$("#yard").addEventListener("dragleave", e => {
  if (dropColumn && !dropColumn.contains(e.relatedTarget)) {
    dropColumn.classList.remove("drop-target");
    dropColumn = null;
  }
});

$("#yard").addEventListener("drop", e => {
  const target = boardMoveTarget(e.target);
  clearBoardDrag();
  if (!target) return;
  e.preventDefault();
  const { issue, status } = target;
  const resume = issue.status === "blocked" && status === "in_progress";
  const author = defaultAuthor();
  const actor = validAuthor(author) ? author : state.yard.agents[0]?.id;
  return saveIssueStatus(issue.id, status, actor, resume);
});

$("#yard").addEventListener("dragend", clearBoardDrag);
