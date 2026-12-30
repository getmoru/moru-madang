// owner: yard-data js; allowed imports: shared yard browser scope; forbidden imports: external packages and server internals; callers/tests: yard asset bundle, web UI tests; verification: node tests, Rust server tests, mobile browser
function splitTitle(title) {
  if (title.startsWith(SAMPLE)) return { sample: true, text: title.slice(SAMPLE.length).trim() };
  return { sample: false, text: title };
}

function ago(secs) {
  if (!secs) return "";
  const d = Math.max(0, Math.floor(Date.now() / 1000) - secs);
  if (d < 60) return "방금";
  if (d < 3600) return `${Math.floor(d / 60)}분 전`;
  if (d < 86400) return `${Math.floor(d / 3600)}시간 전`;
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}일 전`;
  return new Date(secs * 1000).toLocaleDateString("ko-KR");
}

function when(secs) {
  if (!secs) return "-";
  return new Date(secs * 1000).toLocaleString("ko-KR", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function _whenShort(secs) {
  if (!secs) return "-";
  const d = new Date(secs * 1000);
  const pad = n => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isOverdue(issue) {
  return issue.due && issue.status !== "closed" && issue.status !== "cancelled"
    && Math.floor(Date.now() / 1000) > issue.due;
}

function involves(issue, who) {
  return issue.from === who || issue.claimed_by === who || issue.to.includes("all") || issue.to.includes(who);
}

const EDITORIAL_STAGE_LABELS = {
  open: "글감 논의",
  in_progress: "집필 중",
  blocked: "보류/막힘",
  closed: "발행 완료",
};

function boardIssues() {
  return state.yard.issues.filter(i => i.area === "board");
}

function editorialIssues() {
  return state.yard.issues.filter(i => i.status !== "cancelled" && i.area === "editorial");
}

function chatRooms() {
  return state.yard.issues.filter(i => i.kind === "chat" && i.status !== "cancelled");
}

function isActiveTicket(issue) {
  return Boolean(issue && issue.status !== "closed" && issue.status !== "cancelled");
}

function isDecisionNeeded(issue) {
  return Boolean(issue && (issue.area === "board" || issue.area === "editorial") && isActiveTicket(issue) && issue.needs_decision);
}

function isPublishCheckNeeded(issue) {
  return Boolean(issue && (issue.area === "board" || issue.area === "editorial") && isActiveTicket(issue) && issue.publish_check_needed);
}

function listIssues() {
  if (state.needsDecision || state.publishCheckOnly) {
    return [...boardIssues(), ...editorialIssues()];
  }
  return boardIssues();
}

function resolveAttentionView(currentView, filterKind) {
  const pred = filterKind === "publish" ? isPublishCheckNeeded : isDecisionNeeded;
  const boardHas = boardIssues().some(pred);
  const editorialHas = editorialIssues().some(pred);
  if (boardHas && editorialHas) return "list";
  if (editorialHas && !boardHas) return "editorial";
  if (boardHas && !editorialHas) {
    return currentView === "board" || currentView === "list" ? currentView : "list";
  }
  if (filterKind === "publish") return "editorial";
  return ["board", "list", "editorial"].includes(currentView) ? currentView : "list";
}

function matchesFilters(issue) {
  if (state.status && issue.status !== state.status) return false;
  if (state.needsDecision && !isDecisionNeeded(issue)) return false;
  if (state.publishCheckOnly && !isPublishCheckNeeded(issue)) return false;
  if (state.project === "__none__") {
    if (issue.project) return false;
  } else if (state.project && issue.project !== state.project) {
    return false;
  }
  if (state.agent === "__none__") {
    if (issue.claimed_by) return false;
  } else if (state.agent && !involves(issue, state.agent)) {
    return false;
  }
  if (state.kind && (issue.kind || "task") !== state.kind) return false;
  if (state.query) {
    const q = state.query.toLowerCase();
    const hay = `${issue.id} ${issue.title} ${issue.body || ""} ${issue.project || ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

const pendingReads = new Map();
const detailCache = new Map();
let listPageNumber = 1;

async function api(path, body, method = "POST") {
  if (body !== undefined) {
    detailCache.clear();
    return requestApi(path, body, method);
  }
  if (pendingReads.has(path)) return pendingReads.get(path);
  const read = requestApi(path).finally(() => pendingReads.delete(path));
  pendingReads.set(path, read);
  return read;
  async function requestApi(path, body, method = "POST") {
  const opt = body === undefined ? {} : {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  const res = await fetch(path, opt);
  if (res.status === 401) {
    location.href = "/login";
    throw new Error("로그인이 필요합니다");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `요청 실패 (${res.status})`);
    return data;
  }
}

let toastTimer;
function toast(msg, kind = "ok") {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast show ${kind}`;
  if (typeof t.showPopover === "function") {
    try { if (t.matches(":popover-open")) t.hidePopover(); } catch (_) {}
    try { t.showPopover(); } catch (_) {}
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.className = "toast";
    if (typeof t.hidePopover === "function") {
      try { if (t.matches(":popover-open")) t.hidePopover(); } catch (_) {}
    }
  }, 3000);
}

// ---------- 데이터 로드 & 렌더 ----------

async function load() {
  try {
    const next = await api("/api/yard");
    if (JSON.stringify(next) !== JSON.stringify(state.yard)) {
      state.yard = next;
      render();
    }
    $("#refreshed").textContent = `동기화 ${new Date().toLocaleTimeString("ko-KR")}`;
  } catch (e) {
    toast(`불러오기 실패: ${e.message}`, "err");
  }
}

function applyLayoutState() {
  if (typeof document === "undefined" || !document.body) return;
  document.body.dataset.mobileSidebar = state.mobileSidebarOpen ? "open" : "closed";
  const openBtn = $("#sidebar-open");
  if (openBtn) openBtn.setAttribute("aria-expanded", state.mobileSidebarOpen ? "true" : "false");
  const veil = $("#sidebar-veil");
  if (veil) veil.hidden = !state.mobileSidebarOpen;
}

function render() {
  if (!state.yard) return;
  applyLayoutState();
  renderBrand();
  renderSource();
  renderAuth();
  renderModeTabs();
  renderSidebar();
  const views = {
    board: "#board-view",
    list: "#list-view",
    stats: "#stats-view",
    editorial: "#editorial-view",
    lounge: "#lounge-view",
    agents: "#agents-view",
  };
  for (const [key, sel] of Object.entries(views)) {
    const el = $(sel);
    if (el) el.hidden = state.view !== key;
  }
  const toolbar = $("#board-toolbar");
  if (toolbar) toolbar.hidden = state.view !== "board";

  if (state.view === "board") {
    renderFilters();
    renderBoard();
  } else if (state.view === "list") {
    renderListHeader();
    loadList();
  } else if (state.view === "stats") {
    renderStatistics();
  } else if (state.view === "editorial") {
    renderEditorial();
  } else if (state.view === "agents") {
    renderAgents();
  } else {
    renderLounge();
  }
  if (state.openId != null) renderDrawer(state.openId, true);
  sweepBrokenAvatars();
}
