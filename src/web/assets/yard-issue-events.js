// owner: yard-issue-events js; allowed imports: shared yard browser scope; forbidden imports: external packages and server internals; callers/tests: yard asset bundle, web UI tests; verification: node tests, Rust server tests, mobile browser
// ---------- 이벤트 ----------

let pendingUploadTarget = null;

function switchView(nextView) {
  if (!nextView || state.view === nextView) return;
  state.view = nextView;
  saveView(nextView);
  if (state.openId == null && typeof history !== "undefined") {
    history.replaceState(null, "", `#/${nextView}`);
  }
}

function applyAttentionFilter(kind, el) {
  const isDecision = kind === "decision";
  const mode = isDecision ? el.dataset.decisionFilter : el.dataset.publishFilter;
  const next = mode === "toggle"
    ? !(isDecision ? state.needsDecision : state.publishCheckOnly)
    : mode === "1";
  if (isDecision) {
    state.needsDecision = next;
    if (el.dataset.publishFilter === "0") state.publishCheckOnly = false;
  } else {
    state.publishCheckOnly = next;
  }
  if (next) {
    const both = (state.yard?.issues || []).some(i => isDecisionNeeded(i) && isPublishCheckNeeded(i));
    if (isDecision && state.publishCheckOnly && !both) state.publishCheckOnly = false;
    if (!isDecision && state.needsDecision && !both) state.needsDecision = false;
    if (state.status === "closed" || state.status === "cancelled") state.status = null;
    switchView(resolveAttentionView(state.view, kind));
  }
  listPageNumber = 1;
  state.mobileSidebarOpen = false;
  render();
}

document.addEventListener("change", async e => {
  if (e.target.id === "claim-to" && e.target.value && state.openId != null) {
    const select = e.target;
    select.disabled = true;
    if (!await changeClaim(select.value)) { select.disabled = false; select.value = ""; }
    return;
  }
  if (e.target.id === "drawer-kind-select" && state.openId != null) {
    const select = e.target;
    select.disabled = true;
    if (!await updateIssueMeta({ kind: select.value }, `종류 → ${KIND_LABELS[select.value] || select.value}`)) {
      select.disabled = false;
      await renderDrawer(state.openId, false);
    }
    return;
  }
  if (e.target.id === "drawer-parent-select" && state.openId != null) {
    const select = e.target;
    const nextParent = select.value ? Number(select.value) : null;
    select.disabled = true;
    const msg = nextParent ? `상위 티켓 → #${nextParent}` : "상위 티켓 연결을 해제했습니다";
    if (!await updateIssueMeta({ parent_id: nextParent }, msg)) {
      select.disabled = false;
      await renderDrawer(state.openId, false);
    }
    return;
  }
  if (AUTHOR_SELECTORS.includes(`#${e.target.id}`)) rememberAuthor(e.target.value);
  if (e.target.id === "list-sort") {
    state.listSort = e.target.value === "created" ? "created" : "updated";
    listPageNumber = 1;
    loadList();
  }
});

document.addEventListener("click", async e => {
  if (e.target.closest("#profile-btn")) {
    const dd = $("#profile-dropdown");
    const btn = $("#profile-btn");
    if (dd) {
      const nextHidden = !dd.hidden;
      dd.hidden = nextHidden;
      if (btn) btn.setAttribute("aria-expanded", nextHidden ? "false" : "true");
    }
    return;
  }
  if (e.target.closest("#profile-brand-btn")) {
    _closeProfileMenu();
    openEditor("brand");
    return;
  }
  if (e.target.closest("[data-logout-btn]")) {
    _closeProfileMenu();
    await fetch("/auth/logout", { method: "POST" });
    location.href = "/login";
    return;
  }
  if (!e.target.closest("#profile-menu")) {
    _closeProfileMenu();
  }
  if (e.target.closest("#sidebar-open")) {
    state.mobileSidebarOpen = true;
    applyLayoutState();
    return;
  }
  if (e.target.closest("#sidebar-close") || e.target.id === "sidebar-veil") {
    state.mobileSidebarOpen = false;
    applyLayoutState();
    return;
  }
  if (e.target.closest("#list-dir")) {
    state.listDir = state.listDir === "desc" ? "asc" : "desc";
    listPageNumber = 1;
    renderListHeader();
    await loadList();
    return;
  }
  if (e.target.closest("#list-prev") || e.target.closest("#list-next")) {
    listPageNumber = Math.max(1, listPageNumber + (e.target.closest("#list-next") ? 1 : -1));
    await loadList();
    return;
  }
  const periodBtn = e.target.closest("[data-stats-days]");
  if (periodBtn) {
    state.statsDays = Number(periodBtn.dataset.statsDays) || 30;
    renderStatistics();
    return;
  }
  const sbRoom = e.target.closest("[data-sidebar-room]");
  if (sbRoom) {
    state.view = "lounge";
    state.loungeId = Number(sbRoom.dataset.sidebarRoom);
    state.mobileSidebarOpen = false;
    saveView("lounge");
    if (state.openId == null && typeof history !== "undefined") history.replaceState(null, "", "#/lounge");
    render();
    return;
  }
  if (e.target.closest("#clear-all-filters") || e.target.closest("[data-reset-all-filters]")) {
    state.status = null;
    state.project = null;
    state.agent = null;
    state.kind = null;
    state.needsDecision = false;
    state.publishCheckOnly = false;
    state.query = "";
    state.mobileSidebarOpen = false;
    const searchEl = $("#search-input");
    if (searchEl) searchEl.value = "";
    listPageNumber = 1;
    render();
    return;
  }
  if (e.target.closest("[data-editorial-reset]")) {
    state.agent = null;
    state.publishCheckOnly = false;
    state.needsDecision = false;
    listPageNumber = 1;
    state.mobileSidebarOpen = false;
    render();
    return;
  }
  const decFilter = e.target.closest("[data-decision-filter]");
  if (decFilter) { applyAttentionFilter("decision", decFilter); return; }
  const pubFilter = e.target.closest("[data-publish-filter]");
  if (pubFilter) { applyAttentionFilter("publish", pubFilter); return; }
  const upBtn = e.target.closest("[data-upload-target]");
  if (upBtn) {
    pendingUploadTarget = upBtn.dataset.uploadTarget;
    const input = $("#img-file-input");
    input.value = "";
    input.click();
    return;
  }

  const tab = e.target.closest(".mode-tab, .sb-nav-item");
  if (tab) {
    state.view = tab.dataset.view;
    state.mobileSidebarOpen = false;
    saveView(state.view);
    if (state.openId == null && typeof history !== "undefined") history.replaceState(null, "", `#/${state.view}`);
    render();
    return;
  }

  const roomBtn = e.target.closest("[data-lounge-id]");
  if (roomBtn) { state.loungeId = Number(roomBtn.dataset.loungeId); renderLounge(); return; }

  if (e.target.closest("#create-default-lounge")) {
    try {
      const it = await api("/api/issues", {
        title: "오늘의 수다방",
        body: "모찌·뮤즈·듀엣·모루가 자유롭게 아이디어를 나누는 라운지입니다.",
        kind: "chat",
        priority: "low",
        from: defaultAuthor(),
        to: ["all"],
      });
      state.loungeId = it.id;
      toast("수다방을 열었습니다");
      await load();
    } catch (err) { toast(err.message, "err"); }
    return;
  }

  if (e.target.closest("#new-lounge-btn")) {
    openLeave({ kind: "chat", toAll: true });
    return;
  }

  if (e.target.closest("#new-topic-btn")) {
    openLeave({ kind: "discuss", project: "writing", toAll: true });
    return;
  }

  if (e.target.closest("#new-draft-btn")) {
    openLeave({ kind: "write", project: "writing" });
    return;
  }

  const promote = e.target.closest("[data-promote-body]");
  if (promote) {
    const raw = promote.dataset.promoteBody || "";
    const firstLine = raw.split("\n")[0].slice(0, 60);
    openLeave({
      kind: "task",
      title: firstLine,
      body: `수다방(${agentInfo(promote.dataset.promoteAuthor).name})에서 나온 아이디어:\n\n${raw}`,
    });
    return;
  }

  const stFilter = e.target.closest("[data-status-filter]");
  if (stFilter) {
    const next = stFilter.dataset.statusFilter || null;
    state.status = state.status === next ? null : next;
    if (state.status === "cancelled") state.showCancelled = true;
    listPageNumber = 1;
    state.mobileSidebarOpen = false;
    if (state.view !== "board" && state.view !== "list") state.view = "list";
    render();
    return;
  }

  const proj = e.target.closest("[data-project]");
  if (proj) {
    state.project = proj.dataset.project || null;
    listPageNumber = 1;
    state.mobileSidebarOpen = false;
    if (state.view !== "board" && state.view !== "list") state.view = "list";
    render();
    return;
  }

  const ag = e.target.closest("[data-agent]");
  if (ag) {
    state.agent = ag.dataset.agent || null;
    listPageNumber = 1;
    state.mobileSidebarOpen = false;
    if (!["board", "list", "editorial"].includes(state.view)) state.view = "list";
    render();
    return;
  }

  const kd = e.target.closest("[data-kind]");
  if (kd) { state.kind = kd.dataset.kind || null; render(); return; }

  if (e.target.closest("#toggle-cancelled")) {
    state.showCancelled = !state.showCancelled;
    render();
    return;
  }

  if (e.target.closest("#more-closed")) {
    state.showAllClosed = true;
    renderBoard();
    return;
  }

  if (e.target.closest("#brand-reset")) {
    e.preventDefault();
    state.view = "board";
    saveView("board");
    if (typeof history !== "undefined") history.replaceState(null, "", "#/board");
    state.project = null;
    state.agent = null;
    state.status = null;
    state.kind = null;
    state.needsDecision = false;
    state.publishCheckOnly = false;
    state.query = "";
    state.mobileSidebarOpen = false;
    listPageNumber = 1;
    $("#search-input").value = "";
    render();
    return;
  }

  const toggleFam = e.target.closest("[data-toggle-family]");
  if (toggleFam) {
    e.stopPropagation();
    const fid = Number(toggleFam.dataset.toggleFamily);
    if (collapsedFamilies.has(fid)) collapsedFamilies.delete(fid);
    else collapsedFamilies.add(fid);
    loadList();
    return;
  }

  const jumpBtn = e.target.closest("[data-open-issue]");
  if (jumpBtn) {
    e.stopPropagation();
    openIssue(Number(jumpBtn.dataset.openIssue));
    return;
  }

  const addSubBtn = e.target.closest("[data-parent-for-new]");
  if (addSubBtn) {
    const pid = Number(addSubBtn.dataset.parentForNew);
    const parentIssue = state.yard?.issues.find(i => i.id === pid);
    openLeave({
      kind: "task",
      parentId: pid,
      project: parentIssue?.project || undefined,
    });
    return;
  }

  const card = e.target.closest(".card, .list-row");
  if (card) { openIssue(Number(card.dataset.id)); return; }

  if (e.target.closest("#drawer-close") || e.target.id === "veil") {
    closeIssue();
    return;
  }

  if (e.target.closest("#clear-decision-btn") && state.openId != null) {
    await updateIssueMeta({ needs_decision: false, decision_question: null }, "결정 필요를 해제했습니다");
    return;
  }
  if (e.target.closest("#publish-confirm-btn") && state.openId != null) {
    const urlVal = ($("#publish-url-input")?.value || "").trim();
    if (!urlVal.startsWith("https://")) {
      toast("발행 주소는 https:// 로 시작해야 합니다", "err");
      return;
    }
    await updateIssueMeta({ published_url: urlVal }, "발행 확인 후 완료 처리했습니다");
    return;
  }
  const latestBtn = e.target.closest("[data-mark-latest-comment]");
  if (latestBtn && state.openId != null) {
    const cid = Number(latestBtn.dataset.markLatestComment);
    await updateIssueMeta({ latest_comment_id: cid }, `최신본 → #${cid}`);
    return;
  }
  if (e.target.closest("#mark-seen-btn") && state.openId != null) {
    const actor = $("#move-actor") ? $("#move-actor").value : defaultAuthor();
    try {
      await api(`/api/issues/${state.openId}/seen`, { agent: actor });
      toast(`${agentInfo(actor).name} 읽음 표시 완료`);
      await load();
      await renderDrawer(state.openId, true);
    } catch (err) { toast(err.message, "err"); }
    return;
  }

  const release = e.target.closest("#claim-release-btn");
  if (release && state.openId != null) {
    release.disabled = true;
    if (!await changeClaim(null)) release.disabled = false;
    return;
  }

  const move = e.target.closest(".move-btn");
  if (move && Number(move.dataset.issueId) === state.openId) {
    await saveIssueStatus(state.openId, move.dataset.status, $("#move-actor").value,
      move.dataset.resume === "true", $("#result-input-text")?.value.trim());
  }
});

async function changeClaim(next) {
  const id = state.openId;
  const actor = $("#move-actor") ? $("#move-actor").value : defaultAuthor();
  try {
    await api(`/api/issues/${id}/claim`, { claimed_by: next, actor });
    toast(next ? `#${id} 담당 → ${agentInfo(next).name}` : `#${id} 담당을 내려놓았습니다`);
    await load();
    await renderDrawer(id, true);
    return true;
  } catch (err) {
    toast(err.message, "err");
    return false;
  }
}

async function updateIssueMeta(patch, okMessage) {
  const id = state.openId;
  const actor = $("#move-actor") ? $("#move-actor").value : defaultAuthor();
  try {
    await api(`/api/issues/${id}`, { ...patch, actor }, "PATCH");
    toast(`#${id} ${okMessage}`);
    await load();
    await renderDrawer(id, true);
    return true;
  } catch (err) {
    toast(err.message, "err");
    return false;
  }
}

const savingStatus = new Set();

async function saveIssueStatus(id, status, actor, resume, result) {
  if (savingStatus.has(id)) return;
  savingStatus.add(id);
  const buttons = document.querySelectorAll(`.move-btn[data-issue-id="${id}"]`);
  buttons.forEach(button => button.disabled = true);
  try {
    const body = { status, actor };
    if (resume) body.resume = true;
    if (status === "closed" && result) body.result = result;
    const it = await api(`/api/issues/${id}/status`, body);
    toast(`#${it.id} → ${STAGE_LABELS[it.status] || it.forge_name}`);
    await load();
    if (state.openId === id) {
      await renderDrawer(id, true);
      if (state.openId === id) $("#drawer-close")?.focus();
    }
  } catch (err) {
    toast(err.message, "err");
  } finally {
    savingStatus.delete(id);
    buttons.forEach(button => button.disabled = false);
  }
}
