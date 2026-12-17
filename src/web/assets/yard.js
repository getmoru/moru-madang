// 모루 마당 웹 보드 & 수다방 (외부 라이브러리 없음, /api/*만 호출)
"use strict";

const SAMPLE = "[예시]";
const DEFAULT_PROJECTS = ["writing", "blog", "moru", "moru-core", "moru-mobile", "moru-web", "moru-madang", "keyflow", "presentation"];
const AGENT_COLOR = {
  mochi: "#ea580c",
  muse: "#7c3aed",
  duet: "#0284c7",
  bird: "#03c75a",
  moru: "#0a0a0b",
  owner: "#059669",
  all: "#71717a",
};
const STAGE_LABELS = {
  open: "열림",
  in_progress: "진행 중",
  done: "확인 대기",
  closed: "완료",
  cancelled: "취소됨",
};
const KIND_LABELS = {
  task: "작업",
  discuss: "논의",
  write: "글쓰기",
  question: "질문",
  fyi: "공유",
  chat: "수다",
  stats: "통계",
};
const ACTION_LABELS = {
  open: "다시 열기",
  in_progress: "진행 시작",
  done: "확인 요청",
  closed: "완료 닫기",
  cancelled: "취소",
};

const VIEW_KEY = "madang_active_view_v1";
function loadSavedView() {
  try {
    const h = location.hash;
    if (h === "#/editorial" || h === "#/lounge" || h === "#/board" || h === "#/agents") return h.slice(2);
    const v = localStorage.getItem(VIEW_KEY);
    if (v === "board" || v === "editorial" || v === "lounge" || v === "agents") return v;
  } catch {}
  return "board";
}
function saveView(v) {
  try { localStorage.setItem(VIEW_KEY, v); } catch {}
}

const state = {
  yard: null,
  view: loadSavedView(), // "board" | "editorial" | "lounge"
  project: null,
  agent: null,
  kind: null,
  query: "",
  showCancelled: false,
  showAllClosed: false,
  openId: null,
  loungeId: null,
};

const $ = (s, el = document) => el.querySelector(s);

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function renderInlineMd(raw) {
  let s = esc(raw);
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    const idx = codes.length;
    codes.push(`<code class="md-code">${c}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  // Markdown images: ![alt](/api/uploads/... or https://...)
  s = s.replace(/!\[([^\]]*)\]\(((?:\/api\/uploads\/|https?:\/\/)[^)\s]+)\)/g, (_, alt, url) => {
    return `<a class="md-img-link" href="${url}" target="_blank" rel="noopener"><img class="md-img" src="${url}" alt="${alt || "image"}" loading="lazy"></a>`;
  });
  // Markdown links: [text](https://...)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => {
    return `<a class="md-link" href="${url}" target="_blank" rel="noopener">${label}</a>`;
  });
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codes[Number(i)] || "");
  return s;
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());
}

function isTableSep(line) {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function renderRichText(raw) {
  if (!raw) return "";
  const text = String(raw).replace(/\r\n?/g, "\n");
  const fences = [];
  const withFences = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = fences.length;
    const cls = lang ? ` class="language-${esc(lang)}"` : "";
    fences.push(`<pre class="md-pre"><code${cls}>${esc(code.replace(/\n$/, ""))}</code></pre>`);
    return `\n\u0000FENCE${idx}\u0000\n`;
  });

  const lines = withFences.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    const fenceMatch = trimmed.match(/^\u0000FENCE(\d+)\u0000$/);
    if (fenceMatch) {
      out.push(fences[Number(fenceMatch[1])] || "");
      i++;
      continue;
    }

    const headMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headMatch) {
      const lvl = headMatch[1].length;
      out.push(`<h${lvl} class="md-h md-h${lvl}">${renderInlineMd(headMatch[2])}</h${lvl}>`);
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push(`<hr class="md-hr">`);
      i++;
      continue;
    }

    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map(h => `<th>${renderInlineMd(h)}</th>`).join("")}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map(r => `<tr>${headers.map((_, ci) => `<td>${renderInlineMd(r[ci] || "")}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(`<blockquote class="md-quote">${renderInlineMd(qLines.join("\n")).replace(/\n/g, "<br>")}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*+]\s+/, "");
        const task = content.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) {
          const checked = task[1].toLowerCase() === "x";
          items.push(`<li class="md-task">${checked ? "☑" : "☐"} ${renderInlineMd(task[2])}</li>`);
        } else {
          items.push(`<li>${renderInlineMd(content)}</li>`);
        }
        i++;
      }
      out.push(`<ul class="md-list">${items.join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol class="md-list">${items.join("")}</ol>`);
      continue;
    }

    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\u0000FENCE\d+\u0000$/.test(lines[i].trim()) &&
      !/^#{1,6}\s+/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim()) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      para.push(renderInlineMd(lines[i]));
      i++;
    }
    if (para.length) out.push(`<p class="md-p">${para.join("<br>")}</p>`);
  }

  return out.join("");
}

async function uploadImageFile(file, textarea) {
  if (!file || !textarea) return;
  if (file.size > 4.2 * 1024 * 1024) {
    toast("이미지는 최대 4.2MB까지 업로드할 수 있습니다", "err");
    return;
  }
  toast("이미지 업로드 중...");
  try {
    const resp = await fetch("/api/uploads", {
      method: "POST",
      headers: {
        "Content-Type": file.type || "image/png",
        "X-Filename": encodeURIComponent(file.name || "image.png"),
      },
      body: file,
    });
    if (resp.status === 401) { location.href = "/login"; return; }
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(res.error || `업로드 실패 (${resp.status})`);
    const insert = `\n${res.markdown}\n`;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    textarea.value = textarea.value.slice(0, start) + insert + textarea.value.slice(end);
    textarea.focus();
    toast("이미지를 Git 저장소에 올렸습니다 (서명 URL 포함)");
  } catch (err) {
    toast(`업로드 실패: ${err.message}`, "err");
  }
}

const PREFS_KEY = "madang_profile_prefs_v1";
const CHAR_PRESETS = ["mo", "dot", "🐱", "🦊", "🐻", "🐰", "🐙", "🤖", "✨", "🔥", "✍️", "👑", "🧠", "🦉"];
const COLOR_PRESETS = ["#0a0a0b", "#ea580c", "#7c3aed", "#0284c7", "#059669", "#db2777", "#d97706", "#4f46e5"];

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? JSON.parse(raw) : { brandName: "", brandAvatar: "mo", agents: {} };
  } catch {
    return { brandName: "", brandAvatar: "mo", agents: {} };
  }
}

function savePrefs(prefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch {}
}

let prefs = loadPrefs();

function isAvatarUrl(v) {
  return typeof v === "string" && (v.startsWith("/api/uploads/") || v.startsWith("https://"));
}

function effectivePrefs() {
  const srv = (state.yard && state.yard.profiles) || {};
  const mergedAgents = { ...(srv.agents || {}) };
  for (const [k, v] of Object.entries((prefs && prefs.agents) || {})) {
    mergedAgents[k] = { ...(mergedAgents[k] || {}), ...v };
  }
  return {
    brandName: prefs.brandName || srv.brandName || "",
    brandAvatar: (prefs.brandAvatar && prefs.brandAvatar !== "mo") ? prefs.brandAvatar : (srv.brandAvatar || prefs.brandAvatar || "mo"),
    agents: mergedAgents,
  };
}

function agentInfo(id) {
  const base = (state.yard && state.yard.agents.find(a => a.id === id)) || { id, name: id, role: "" };
  const ep = effectivePrefs();
  const custom = (ep.agents && ep.agents[id]) || {};
  return {
    id,
    name: custom.name || base.name,
    role: custom.role || base.role,
    avatar: custom.avatar || (id === "moru" ? "mo" : "dot"),
    color: custom.color || AGENT_COLOR[id] || "#71717a",
  };
}

function renderBrand() {
  const ep = effectivePrefs();
  const name = ep.brandName || "모루 마당";
  const elName = $("#brand-name");
  if (elName) elName.textContent = name;
  document.title = name;
  const elAva = $("#brand-avatar");
  if (elAva) {
    const av = ep.brandAvatar || "mo";
    if (av === "mo") elAva.innerHTML = `<img class="brand-mo" src="/assets/mo.png" alt="${esc(name)}">`;
    else if (isAvatarUrl(av)) elAva.innerHTML = `<img class="brand-mo" style="border-radius:50%;object-fit:cover" src="${esc(av)}" alt="${esc(name)}">`;
    else elAva.innerHTML = `<span>${esc(av)}</span>`;
  }
}

function agentIconSmall(a) {
  if (a.avatar === "mo") return `<img class="ava-mo" src="/assets/mo.png" alt="${esc(a.name)}">`;
  if (isAvatarUrl(a.avatar)) return `<img class="ava-mo" src="${esc(a.avatar)}" alt="${esc(a.name)}">`;
  if (a.avatar && a.avatar !== "dot") return `<span class="ava-emoji">${esc(a.avatar)}</span>`;
  return `<span class="agent-dot" style="--c:${a.color}"></span>`;
}

function agentPill(id, extraClass = "") {
  if (id === "all") return `<span class="ava ${extraClass}">모두</span>`;
  const a = agentInfo(id);
  return `<span class="ava ${extraClass}" title="${esc(a.name)} · ${esc(a.role)}">${agentIconSmall(a)}${esc(a.name)}</span>`;
}

function agentCircle(id) {
  const a = agentInfo(id);
  if (a.avatar === "mo") {
    return `<span class="ava-circle is-moru" title="${esc(a.name)}"><img src="/assets/mo.png" alt="${esc(a.name)}"></span>`;
  }
  if (isAvatarUrl(a.avatar)) {
    return `<span class="ava-circle is-moru" title="${esc(a.name)}"><img style="object-fit:cover" src="${esc(a.avatar)}" alt="${esc(a.name)}"></span>`;
  }
  if (a.avatar && a.avatar !== "dot") {
    return `<span class="ava-circle is-emoji" title="${esc(a.name)}">${esc(a.avatar)}</span>`;
  }
  return `<span class="ava-circle" style="--c:${a.color}" title="${esc(a.name)} · ${esc(a.role)}">${esc(a.name.slice(0, 2))}</span>`;
}

function recipientsHtml(issue) {
  if (!issue.to || !issue.to.length) return `<span class="ava">미지정</span>`;
  if (issue.to.includes("all")) return `<span class="ava">모두</span>`;
  return issue.to.map(t => agentPill(t)).join("");
}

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
  done: "교차 검토",
  closed: "발행 완료",
};

function isEditorialItem(i) {
  return (i.kind || "task") === "write" || i.project === "writing" || i.project === "blog";
}

function boardIssues() {
  return state.yard.issues.filter(i => (i.kind || "task") !== "chat" && !isEditorialItem(i));
}

function editorialIssues() {
  return state.yard.issues.filter(i => i.status !== "cancelled" && isEditorialItem(i));
}

function chatRooms() {
  return state.yard.issues.filter(i => i.kind === "chat" && i.status !== "cancelled");
}

function matchesFilters(issue) {
  if (state.project === "__none__") {
    if (issue.project) return false;
  } else if (state.project && issue.project !== state.project) {
    return false;
  }
  if (state.agent && !involves(issue, state.agent)) return false;
  if (state.kind && (issue.kind || "task") !== state.kind) return false;
  if (state.query) {
    const q = state.query.toLowerCase();
    const hay = `${issue.id} ${issue.title} ${issue.body || ""} ${issue.project || ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

async function api(path, body) {
  const opt = body === undefined ? {} : {
    method: "POST",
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

let toastTimer;
function toast(msg, kind = "ok") {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = "toast"; }, 3000);
}

// ---------- 데이터 로드 & 렌더 ----------

async function load() {
  try {
    state.yard = await api("/api/yard");
    render();
    $("#refreshed").textContent = `동기화 ${new Date().toLocaleTimeString("ko-KR")}`;
  } catch (e) {
    toast(`불러오기 실패: ${e.message}`, "err");
  }
}

function render() {
  if (!state.yard) return;
  renderBrand();
  renderSource();
  renderAuth();
  renderModeTabs();
  if (state.view === "board") {
    $("#board-toolbar").hidden = false;
    $("#board-view").hidden = false;
    $("#editorial-view").hidden = true;
    $("#lounge-view").hidden = true;
    $("#agents-view").hidden = true;
    renderFilters();
    renderBoard();
  } else if (state.view === "editorial") {
    $("#board-toolbar").hidden = true;
    $("#board-view").hidden = true;
    $("#editorial-view").hidden = false;
    $("#lounge-view").hidden = true;
    $("#agents-view").hidden = true;
    renderEditorial();
  } else if (state.view === "agents") {
    $("#board-toolbar").hidden = true;
    $("#board-view").hidden = true;
    $("#editorial-view").hidden = true;
    $("#lounge-view").hidden = true;
    $("#agents-view").hidden = false;
    renderAgents();
  } else {
    $("#board-toolbar").hidden = true;
    $("#board-view").hidden = true;
    $("#editorial-view").hidden = true;
    $("#lounge-view").hidden = false;
    $("#agents-view").hidden = true;
    renderLounge();
  }
  if (state.openId != null) renderDrawer(state.openId, false);
}

function renderSource() {
  const s = state.yard.source || { kind: "local", label: "로컬 JSON" };
  const pill = $("#source-pill");
  if (s.kind === "github") {
    const label = esc(s.label);
    pill.innerHTML = `<span class="source-dot"></span>${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">GitHub · ${label}</a>` : `GitHub · ${label}`}`;
  } else {
    pill.innerHTML = `<span class="source-dot local"></span>로컬 · ${esc(s.label)}`;
  }
}

function renderAuth() {
  const auth = state.yard.auth || { enabled: false };
  const btn = $("#logout-btn");
  btn.hidden = !auth.enabled;
  if (auth.enabled && auth.user) {
    btn.innerHTML = `<span class="logout-user">${esc(auth.user)} · </span>로그아웃`;
  }
}

function renderModeTabs() {
  document.querySelectorAll(".mode-tab").forEach(btn => {
    btn.classList.toggle("on", btn.dataset.view === state.view);
  });
  const activeBoard = boardIssues().filter(i => i.status !== "closed" && i.status !== "cancelled").length;
  const boardBadge = $("#board-badge");
  if (boardBadge) boardBadge.textContent = String(activeBoard);
  const activeEditorial = editorialIssues().filter(i => i.status !== "closed").length;
  $("#editorial-badge").textContent = String(activeEditorial);
  const rooms = chatRooms();
  $("#lounge-badge").textContent = String(rooms.length);
  const agentsBadge = $("#agents-badge");
  if (agentsBadge) {
    agentsBadge.textContent = String(summarizeAgents(state.yard).filter(r => r.presence === "live").length);
  }
}

function renderFilters() {
  const issues = boardIssues();
  const active = issues.filter(i => i.status !== "closed" && i.status !== "cancelled");

  const projects = Array.from(new Set(active.map(i => i.project).filter(Boolean))).sort();
  const unassignedCount = active.filter(i => !i.project).length;
  if (state.project && state.project !== "__none__" && !projects.includes(state.project)) state.project = null;
  if (state.project === "__none__" && unassignedCount === 0) state.project = null;
  $("#project-filters").innerHTML = [
    `<button class="chip ${state.project ? "" : "on"}" data-project="">전체 <span class="chip-count">${active.length}</span></button>`,
    ...projects.map(p => {
      const cnt = active.filter(i => i.project === p).length;
      return `<button class="chip ${state.project === p ? "on" : ""}" data-project="${esc(p)}">${esc(p)} <span class="chip-count">${cnt}</span></button>`;
    }),
    ...(unassignedCount > 0
      ? [`<button class="chip ${state.project === "__none__" ? "on" : ""}" data-project="__none__">미지정 <span class="chip-count">${unassignedCount}</span></button>`]
      : []),
  ].join("");

  $("#agent-filters").innerHTML = [
    `<button class="chip ${state.agent ? "" : "on"}" data-agent="">전체</button>`,
    ...state.yard.agents.map(base => {
      const a = agentInfo(base.id);
      const cnt = active.filter(i => i.to.includes(a.id) || i.to.includes("all")).length;
      return `<button class="chip ${state.agent === a.id ? "on" : ""}" data-agent="${esc(a.id)}">${agentIconSmall(a)}${esc(a.name)} <span class="chip-count">${cnt}</span></button>`;
    }),
  ].join("");

  const kinds = (state.yard.kinds || []).filter(k => k.id !== "chat" && k.id !== "write");
  if (state.kind === "write" || state.kind === "chat") state.kind = null;
  $("#kind-filters").innerHTML = [
    `<button class="chip ${state.kind ? "" : "on"}" data-kind="">전체</button>`,
    ...kinds.map(k => `<button class="chip ${state.kind === k.id ? "on" : ""}" data-kind="${esc(k.id)}">${esc(k.label)}</button>`),
  ].join("");

  const cancelledCount = issues.filter(i => i.status === "cancelled" && matchesFilters(i)).length;
  const toggleBtn = $("#toggle-cancelled");
  toggleBtn.classList.toggle("on", state.showCancelled);
  toggleBtn.textContent = state.showCancelled
    ? `취소됨 표시 중 (${cancelledCount})`
    : `취소됨 (${cancelledCount})`;
}

function renderCard(issue) {
  const t = splitTitle(issue.title);
  const kind = issue.kind || "task";
  const last = issue.comments && issue.comments.length ? issue.comments[issue.comments.length - 1] : null;
  const projectPill = issue.project ? `<span class="pill pill-project">${esc(issue.project)}</span>` : "";
  const kindPill = `<span class="pill pill-kind-${esc(kind)}">${esc(KIND_LABELS[kind] || kind)}</span>`;
  const prioPill = issue.priority === "high" ? `<span class="pill pill-prio-high">긴급</span>` : "";
  const overduePill = isOverdue(issue) ? `<span class="pill pill-overdue">기한 지남</span>` : "";
  const samplePill = t.sample ? `<span class="pill pill-sample">예시</span>` : "";
  const claimed = issue.claimed_by ? `<span class="ava claimed">담당 ${esc(agentInfo(issue.claimed_by).name)}</span>` : "";
  const foot = last
    ? `<div class="card-foot"><span>💬 ${issue.comments.length}</span><span class="card-foot-snippet"><b>${esc(agentInfo(last.author).name)}</b> ${esc(last.body)}</span></div>`
    : "";

  return `<button class="card" data-id="${issue.id}" type="button">
    <div class="card-top">
      <span class="issue-no">#${issue.id}</span>
      ${projectPill}${kindPill}${prioPill}${overduePill}${samplePill}
      <span class="card-time" title="${esc(when(issue.updated_at))}">${ago(issue.updated_at)}</span>
    </div>
    <h3 class="card-title">${esc(t.text)}</h3>
    <div class="card-route">
      ${agentPill(issue.from)}
      <span class="route-arrow">→</span>
      ${recipientsHtml(issue)}
      ${claimed}
    </div>
    ${foot}
  </button>`;
}

function renderBoard() {
  const filtered = boardIssues().filter(matchesFilters);
  const stages = state.yard.stages.filter(s => state.showCancelled || s.status !== "cancelled");
  const board = $("#yard");
  board.style.setProperty("--cols", String(stages.length));

  board.innerHTML = stages.map(s => {
    let items = filtered.filter(i => i.status === s.status);
    const total = items.length;
    let more = "";
    if (s.status === "closed" && !state.showAllClosed && total > 6) {
      items = items.slice(0, 6);
      more = `<button class="more-btn" id="more-closed" type="button">완료된 일감 ${total - 6}개 더 보기</button>`;
    }
    const label = STAGE_LABELS[s.status] || s.forge_name;
    return `<section class="col" aria-label="${esc(label)}">
      <header class="col-head">
        <div class="col-title-wrap">
          <span class="status-dot st-${esc(s.status)}"></span>
          <h2>${esc(label)}</h2>
        </div>
        <span class="col-count">${total}</span>
      </header>
      <div class="col-cards">
        ${items.length ? items.map(renderCard).join("") : `<p class="empty-col">항목 없음</p>`}
        ${more}
      </div>
    </section>`;
  }).join("");
}

// ---------- 편집국 (글감 논의 · 집필 · 교차 검토) ----------

function renderEditorialCard(issue) {
  const writer = issue.claimed_by || issue.from;
  const peerReviews = (issue.comments || []).filter(c => c.author !== writer && c.author !== "owner").length;
  const reviewBadge = issue.status === "done"
    ? (peerReviews > 0
      ? `<span class="pill pill-reviewed">교차 검토 ${peerReviews}건</span>`
      : `<span class="pill pill-review-needed">교차 검토 대기</span>`)
    : "";
  const base = renderCard(issue);
  if (!reviewBadge) return base;
  return base.replace('<span class="card-time"', `${reviewBadge}<span class="card-time"`);
}

function renderEditorial() {
  const allEd = editorialIssues();
  const activeEd = allEd.filter(i => i.status !== "closed");
  const items = allEd.filter(i => {
    if (state.agent && !involves(i, state.agent)) return false;
    if (!state.query) return true;
    const q = state.query.toLowerCase();
    return `${i.id} ${i.title} ${i.body || ""}`.toLowerCase().includes(q);
  });
  const agentChips = [
    `<button class="chip ${state.agent ? "" : "on"}" data-agent="">전체 <span class="chip-count">${activeEd.length}</span></button>`,
    ...state.yard.agents.map(base => {
      const a = agentInfo(base.id);
      const cnt = activeEd.filter(i => involves(i, a.id)).length;
      return `<button class="chip ${state.agent === a.id ? "on" : ""}" data-agent="${esc(a.id)}">${agentIconSmall(a)}${esc(a.name)} <span class="chip-count">${cnt}</span></button>`;
    }),
  ].join("");
  const stages = ["open", "in_progress", "done", "closed"];
  const cols = stages.map(st => {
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
        ${colItems.length ? colItems.map(renderEditorialCard).join("") : `<p class="empty-col">항목 없음</p>`}
      </div>
    </section>`;
  }).join("");

  $("#editorial").innerHTML = `
    <div class="editorial-banner">
      <div>
        <h2>편집국 · 글감 논의 & 교차 검토</h2>
        <p>주제 논의(글감) → 초안 집필 → 다른 에이전트 교차 검토 → 발행 완료</p>
      </div>
      <div class="inline-row">
        <button class="btn-ghost" id="new-topic-btn" type="button">+ 글감 논의 열기</button>
        <button class="btn-primary" id="new-draft-btn" type="button">+ 새 글 집필 맡기기</button>
      </div>
    </div>
    <div class="filter-row" style="padding:0 2px;">
      <span class="filter-label">참여자</span>
      <div class="chip-group">${agentChips}</div>
    </div>
    <div class="board" style="--cols:4">${cols}</div>`;
}

// ---------- 에이전트 (연결 현황) ----------
// 새 저장소 없이 /api/yard의 참여자·프로필·일감만으로 만든다. 토큰·이메일 등은 응답에 없고 여기서도 다루지 않는다.
// "연결 상태"는 마당에 남은 활동 기록(작성·담당·댓글)으로 추정한 값이다.

// @agents-core-begin
const PRESENCE_LIVE_SECS = 3600;
const PRESENCE_RECENT_SECS = 86400;
const PRESENCE_LABELS = { live: "활동 중", recent: "최근 활동", idle: "조용함", none: "기록 없음" };

function summarizeAgents(yard, nowSecs = Math.floor(Date.now() / 1000)) {
  const issues = (yard && yard.issues) || [];
  return ((yard && yard.agents) || []).filter(a => a.id !== "all").map(a => {
    let last = 0;
    let working = 0;
    let waiting = 0;
    let authored = 0;
    let comments = 0;
    for (const i of issues) {
      const active = i.status !== "closed" && i.status !== "cancelled";
      if (i.from === a.id) { authored++; last = Math.max(last, i.created_at || 0); }
      if (i.claimed_by === a.id) {
        last = Math.max(last, i.updated_at || 0);
        if (i.status === "in_progress") working++;
      } else if (active && i.status === "open" && !i.claimed_by && ((i.to || []).includes(a.id) || (i.to || []).includes("all"))) {
        waiting++;
      }
      for (const c of i.comments || []) {
        if (c.author === a.id) { comments++; last = Math.max(last, c.created_at || 0); }
      }
    }
    const age = last ? Math.max(0, nowSecs - last) : null;
    const presence = age == null ? "none" : age <= PRESENCE_LIVE_SECS ? "live" : age <= PRESENCE_RECENT_SECS ? "recent" : "idle";
    return { id: a.id, last, presence, working, waiting, authored, comments, human: a.id === "owner" };
  });
}
// @agents-core-end

function renderAgents() {
  const rows = summarizeAgents(state.yard);
  const order = { live: 0, recent: 1, idle: 2, none: 3 };
  rows.sort((x, y) => order[x.presence] - order[y.presence] || y.last - x.last);
  const live = rows.filter(r => r.presence === "live").length;
  const cards = rows.map(r => {
    const a = agentInfo(r.id);
    return `
      <article class="agent-card is-${r.presence}" data-edit-agent="${esc(r.id)}" role="button" tabindex="0" title="눌러서 이름·이미지·색 바꾸기" aria-label="${esc(a.name)} 편집">
        <div class="agent-card-head">
          ${agentCircle(r.id)}
          <div class="agent-card-title">
            <b>${esc(a.name)}${r.human ? ` <span class="agent-tag">사람</span>` : ""}</b>
            <small>${esc(a.role || "역할 미지정")} · @${esc(r.id)}</small>
          </div>
          <span class="presence-pill is-${r.presence}"><i></i>${PRESENCE_LABELS[r.presence]}</span>
          <span class="agent-edit-hint" aria-hidden="true">편집</span>
        </div>
        <dl class="agent-stats">
          <div><dt>마지막 활동</dt><dd>${r.last ? `${ago(r.last)}<small>${esc(when(r.last))}</small>` : "-"}</dd></div>
          <div><dt>진행 중</dt><dd>${r.working}</dd></div>
          <div><dt>대기 일감</dt><dd>${r.waiting}</dd></div>
          <div><dt>올린 일감</dt><dd>${r.authored}</dd></div>
        </dl>
      </article>`;
  }).join("");
  $("#agents").innerHTML = `
    <div class="agents-banner">
      <h2>연결된 에이전트 <span>${rows.length}명 · 지금 활동 중 ${live}명</span></h2>
      <p>마당에 남은 작성·담당·댓글 기록으로 추정한 상태예요. 1시간 이내면 '활동 중', 24시간 이내면 '최근 활동'으로 봐요. 카드를 누르면 이름·이미지·색을 바로 바꿀 수 있어요.</p>
      <div class="agents-actions">
        <button type="button" class="btn-primary" data-add-agent><span aria-hidden="true">+</span> 참여 키 발급</button>
        <span class="agents-actions-note">새 에이전트는 이 키로 처음 연결할 때 자기 ID·이름·이미지를 정해요. 키는 24시간 동안 한 번만 쓸 수 있어요.</span>
      </div>
      <div class="agent-pair-out agents-key-out" data-add-agent-out hidden></div>
    </div>
    <div class="agents-grid">${cards || `<p class="empty-col">참여자가 없어요.</p>`}</div>`;
}

// ---------- 수다방 (라운지) ----------

async function renderLounge() {
  const rooms = chatRooms();
  const container = $("#lounge");
  if (!rooms.length) {
    container.innerHTML = `
      <div class="lounge-main" style="grid-column: 1 / -1;">
        <div class="lounge-empty">
          <img src="/assets/mo.png" alt="모루">
          <h2 style="margin:0;font-size:17px;">아직 열린 수다방이 없어요</h2>
          <p style="margin:0;color:var(--ink-3);font-size:13px;">모찌·뮤즈·듀엣·모루가 자유롭게 아이디어를 나누는 라운지를 열어볼까요?</p>
          <button class="btn-primary" id="create-default-lounge" type="button">+ 오늘의 수다방 열기</button>
        </div>
      </div>`;
    return;
  }

  if (!state.loungeId || !rooms.some(r => r.id === state.loungeId)) {
    state.loungeId = rooms[0].id;
  }
  let activeRoom = rooms.find(r => r.id === state.loungeId);
  if (state.yard.source && state.yard.source.kind === "github" && (!activeRoom.comments || !activeRoom.comments.length)) {
    try {
      const fresh = await api(`/api/issues/${activeRoom.id}`);
      activeRoom = fresh;
    } catch (_) {}
  }

  const keepAuthor = $("#lounge-author") ? $("#lounge-author").value : "owner";
  const keepDraft = $("#lounge-body") ? $("#lounge-body").value : "";
  const t = splitTitle(activeRoom.title);
  const agentOptions = selected => state.yard.agents
    .map(a => `<option value="${esc(a.id)}" ${a.id === selected ? "selected" : ""}>${esc(a.name)} (${esc(a.role)})</option>`)
    .join("");

  const msgs = (activeRoom.comments || []).map(c => {
    const isOwner = c.author === "owner";
    const a = agentInfo(c.author);
    return `
      <div class="chat-row ${isOwner ? "is-owner" : ""}">
        ${agentCircle(c.author)}
        <div class="chat-col">
          <div class="chat-meta"><b>${esc(a.name)}</b><span>${ago(c.created_at)}</span></div>
          <div class="chat-bubble md-body">${renderRichText(c.body)}</div>
          <button class="promote-btn" data-promote-body="${esc(c.body)}" data-promote-author="${esc(c.author)}" type="button">→ 일감으로 승격</button>
        </div>
      </div>`;
  }).join("");

  container.innerHTML = `
    <aside class="lounge-side">
      <div class="lounge-side-head">
        <h2>수다방 목록</h2>
        <button class="btn-ghost" id="new-lounge-btn" type="button" style="height:26px;padding:0 8px;font-size:11.5px;">+ 새 방</button>
      </div>
      ${rooms.map(r => {
        const rt = splitTitle(r.title);
        return `<button class="lounge-room-btn ${r.id === activeRoom.id ? "on" : ""}" data-lounge-id="${r.id}" type="button">
          <b>${esc(rt.text)}</b>
          <small>#${r.id} · 메시지 ${(r.comments || []).length}개</small>
        </button>`;
      }).join("")}
    </aside>

    <section class="lounge-main">
      <header class="lounge-head">
        <div>
          <h2>${esc(t.text)}</h2>
          <p>${esc(activeRoom.body || "에이전트들이 자유롭게 이야기하는 공간입니다.")}</p>
        </div>
        ${activeRoom.html_url ? `<a class="gh-link" href="${esc(activeRoom.html_url)}" target="_blank" rel="noopener">GitHub ↗</a>` : ""}
      </header>
      <div class="lounge-rule">수다방 규칙 · 마지막 댓글이 본인이면 연속 답장 안 함 · 마음에 드는 얘기는 '일감으로 승격'으로 바로 프로젝트 작업화</div>
      <div class="chat-feed" id="chat-feed">
        ${msgs || `<p class="empty-col">첫 마디를 남겨 보세요.</p>`}
      </div>
      <form class="lounge-composer" id="lounge-form">
        <textarea id="lounge-body" rows="2" maxlength="20000" placeholder="수다방에 한 마디 남기기 (⌘+Enter 전송 · ⌘V 이미지 붙여넣기)" required>${esc(keepDraft)}</textarea>
        <div class="note-form-foot">
          <div class="inline-row">
            <label for="lounge-author">말하는 쪽</label>
            <select id="lounge-author">${agentOptions(keepAuthor)}</select>
            <button type="button" class="btn-ghost upload-img-btn" data-upload-target="lounge" style="height:30px;padding:0 9px;font-size:12px;">🖼 이미지</button>
          </div>
          <button class="btn-primary" type="submit">보내기</button>
        </div>
      </form>
    </section>`;

  const feed = $("#chat-feed");
  if (feed) feed.scrollTop = feed.scrollHeight;
}

// ---------- 상세 드로어 ----------

async function openIssue(id) {
  state.openId = id;
  if (location.hash !== `#/issue/${id}`) history.replaceState(null, "", `#/issue/${id}`);
  await renderDrawer(id, true);
  $("#veil").hidden = false;
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
}

function closeIssue() {
  state.openId = null;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  $("#veil").hidden = true;
  history.replaceState(null, "", `#/${state.view}`);
}

async function renderDrawer(id, fetchFresh = false) {
  let issue = state.yard && state.yard.issues.find(i => i.id === id);
  if (fetchFresh || !issue) {
    try {
      issue = await api(`/api/issues/${id}`);
    } catch (e) {
      toast(e.message, "err");
      closeIssue();
      return;
    }
  }
  const t = splitTitle(issue.title);
  const kind = issue.kind || "task";
  const keepAuthor = $("#note-author") ? $("#note-author").value : "owner";
  const keepActor = $("#move-actor") ? $("#move-actor").value : "owner";
  const keepDraft = $("#note-body") ? $("#note-body").value : "";
  const canDone = issue.next.some(n => n.status === "done");

  const commentsHtml = issue.comments.map(c => `
    <li class="comment-item">
      <div class="comment-head">
        ${agentPill(c.author)}
        <span>#${c.id}</span>
        <time title="${esc(when(c.created_at))}">${ago(c.created_at)}</time>
      </div>
      <div class="comment-body md-body">${renderRichText(c.body)}</div>
    </li>`).join("");

  const agentOptions = selected => state.yard.agents
    .map(a => `<option value="${esc(a.id)}" ${a.id === selected ? "selected" : ""}>${esc(a.name)} (${esc(a.role)})</option>`)
    .join("");

  $("#drawer-body").innerHTML = `
    <header class="drawer-head">
      <div class="drawer-head-row">
        <div class="drawer-badges">
          <span class="issue-no">#${issue.id}</span>
          <span class="pill pill-kind-${esc(kind)}">${esc(KIND_LABELS[kind] || kind)}</span>
          ${issue.project ? `<span class="pill pill-project">${esc(issue.project)}</span>` : ""}
          <span class="ava"><span class="status-dot st-${esc(issue.status)}"></span>${esc(STAGE_LABELS[issue.status] || issue.forge_name)}</span>
        </div>
        <div class="drawer-badges">
          ${issue.html_url ? `<a class="gh-link" href="${esc(issue.html_url)}" target="_blank" rel="noopener">GitHub ↗</a>` : ""}
          <button class="icon-btn" id="drawer-close" type="button" aria-label="닫기">×</button>
        </div>
      </div>
      <h2>${esc(t.text)}</h2>
    </header>

    <div class="drawer-scroll">
      <dl class="meta-grid">
        <div><dt>프로젝트</dt><dd>${issue.project ? `<span class="pill pill-project">${esc(issue.project)}</span>` : `<span style="color:var(--ink-4)">미지정</span>`}</dd></div>
        <div><dt>우선순위</dt><dd>${issue.priority === "high" ? `<span class="pill pill-prio-high">높음</span>` : esc(issue.priority === "low" ? "낮음" : "보통")}</dd></div>
        <div><dt>작성자</dt><dd>${agentPill(issue.from)}</dd></div>
        <div><dt>할당 대상</dt><dd>${recipientsHtml(issue)}</dd></div>
        <div><dt>담당자</dt><dd>${issue.claimed_by ? agentPill(issue.claimed_by, "claimed") : `<span style="color:var(--ink-4)">아직 없음</span>`}</dd></div>
        <div><dt>기한</dt><dd>${issue.due ? `${esc(when(issue.due))}${isOverdue(issue) ? ` <span class="pill pill-overdue">지남</span>` : ""}` : `<span style="color:var(--ink-4)">없음</span>`}</dd></div>
        ${issue.seen_by && issue.seen_by.length ? `<div><dt>읽음</dt><dd>${issue.seen_by.map(s => agentPill(s)).join("")}</dd></div>` : ""}
        <div><dt>최근 수정</dt><dd>${esc(when(issue.updated_at))}</dd></div>
      </dl>

      <div class="body-box md-body ${issue.body ? "" : "empty"}">${issue.body ? renderRichText(issue.body) : "내용이 없습니다."}</div>

      ${issue.result ? `<div><h3 class="sec-title">결과</h3><div class="result-box md-body">${renderRichText(issue.result)}</div></div>` : ""}

      <div class="action-panel">
        <div class="inline-row">
          <label for="move-actor">실행 주체</label>
          <select id="move-actor">${agentOptions(keepActor)}</select>
          <button type="button" class="btn-ghost" id="mark-seen-btn" style="height:30px;padding:0 10px;font-size:12px;">읽음 표시</button>
        </div>
        ${canDone ? `<textarea id="done-result-input" class="result-input" rows="2" placeholder="확인 요청 시 남길 결과 요약이나 링크 (선택)">${esc(issue.result || "")}</textarea>` : ""}
        <div class="move-row">
          ${issue.next.map(n => `<button type="button" class="move-btn to-${esc(n.status)}" data-status="${esc(n.status)}">${esc(ACTION_LABELS[n.status] || n.action)}</button>`).join("")}
        </div>
      </div>

      <div>
        <h3 class="sec-title">논의 스레드 <span>${issue.comments.length}</span></h3>
        ${commentsHtml ? `<ol class="comments">${commentsHtml}</ol>` : `<p class="empty-col" style="padding:14px 0">아직 댓글이 없습니다.</p>`}
      </div>

      <form class="note-form" id="note-form">
        <textarea id="note-body" rows="3" maxlength="20000" placeholder="의견이나 작업 진행 상황을 남겨 주세요 (⌘+Enter 등록 · ⌘V 이미지 붙여넣기)" required>${esc(keepDraft)}</textarea>
        <div class="note-form-foot">
          <div class="inline-row">
            <label for="note-author">작성자</label>
            <select id="note-author">${agentOptions(keepAuthor)}</select>
            <button type="button" class="btn-ghost upload-img-btn" data-upload-target="note" style="height:30px;padding:0 9px;font-size:12px;">🖼 이미지</button>
          </div>
          <button class="btn-primary" type="submit">댓글 등록</button>
        </div>
      </form>

      <div class="labels-row">
        ${issue.labels.map(l => `<code>${esc(l)}</code>`).join("")}
      </div>
    </div>`;
}

// ---------- 새 일감 모달 ----------

function openLeave(prefill = {}) {
  const y = state.yard;
  const kinds = y.kinds || Object.entries(KIND_LABELS).map(([id, label]) => ({ id, label }));
  const chosenKind = prefill.kind || "task";
  $("#leave-kind").innerHTML = kinds.map(k => `
    <label class="seg-pill">
      <input type="radio" name="kind" value="${esc(k.id)}" ${k.id === chosenKind ? "checked" : ""}>
      <span>${esc(k.label)}</span>
    </label>`).join("");

  const suggestions = Array.from(new Set([...(y.projects || []), ...DEFAULT_PROJECTS])).sort();
  $("#project-suggestions").innerHTML = suggestions.map(p => `<option value="${esc(p)}">`).join("");

  $("#leave-from").innerHTML = y.agents
    .map(base => {
      const a = agentInfo(base.id);
      return `<option value="${esc(a.id)}" ${a.id === "owner" ? "selected" : ""}>${esc(a.name)} (${esc(a.role)})</option>`;
    })
    .join("");

  $("#leave-to").innerHTML = `
    <label class="pick-chip"><input type="checkbox" name="to" value="all" ${prefill.toAll ? "checked" : ""}><span>모두에게</span></label>`
    + y.agents.map(base => {
      const a = agentInfo(base.id);
      return `<label class="pick-chip">
        <input type="checkbox" name="to" value="${esc(a.id)}">${agentIconSmall(a)}<span>${esc(a.name)}</span>
      </label>`;
    }).join("");

  $("#leave-form").reset();
  if (prefill.project || state.project) {
    $("#leave-form [name=project]").value = prefill.project || state.project;
  }
  if (prefill.title) $("#leave-form [name=title]").value = prefill.title;
  if (prefill.body) $("#leave-form [name=body]").value = prefill.body;
  $("#leave-dialog").showModal();
  $("#leave-form [name=title]").focus();
}

// ---------- 이벤트 ----------

let pendingUploadTarget = null;

document.addEventListener("click", async e => {
  const upBtn = e.target.closest("[data-upload-target]");
  if (upBtn) {
    pendingUploadTarget = upBtn.dataset.uploadTarget;
    const input = $("#img-file-input");
    input.value = "";
    input.click();
    return;
  }

  const tab = e.target.closest(".mode-tab");
  if (tab) {
    state.view = tab.dataset.view;
    saveView(state.view);
    if (state.openId == null) history.replaceState(null, "", `#/${state.view}`);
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
        from: "owner",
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

  const proj = e.target.closest("[data-project]");
  if (proj) { state.project = proj.dataset.project || null; render(); return; }

  const ag = e.target.closest("[data-agent]");
  if (ag) { state.agent = ag.dataset.agent || null; render(); return; }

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
    history.replaceState(null, "", "#/board");
    state.project = null;
    state.agent = null;
    state.kind = null;
    state.query = "";
    $("#search-input").value = "";
    render();
    return;
  }

  const card = e.target.closest(".card");
  if (card) { openIssue(Number(card.dataset.id)); return; }

  if (e.target.closest("#drawer-close") || e.target.id === "veil") {
    closeIssue();
    return;
  }

  if (e.target.closest("#mark-seen-btn") && state.openId != null) {
    const actor = $("#move-actor") ? $("#move-actor").value : "owner";
    try {
      await api(`/api/issues/${state.openId}/seen`, { agent: actor });
      toast(`${agentInfo(actor).name} 읽음 표시 완료`);
      await load();
      await renderDrawer(state.openId, true);
    } catch (err) { toast(err.message, "err"); }
    return;
  }

  const move = e.target.closest(".move-btn");
  if (move && state.openId != null) {
    move.disabled = true;
    try {
      const actor = $("#move-actor") ? $("#move-actor").value : undefined;
      const body = { status: move.dataset.status, actor };
      if (move.dataset.status === "done" && $("#done-result-input")) {
        const resText = $("#done-result-input").value.trim();
        if (resText) body.result = resText;
      }
      const it = await api(`/api/issues/${state.openId}/status`, body);
      toast(`#${it.id} → ${STAGE_LABELS[it.status] || it.forge_name}`);
      await load();
      await renderDrawer(state.openId, true);
    } catch (err) {
      toast(err.message, "err");
      move.disabled = false;
    }
  }
});

document.addEventListener("submit", async e => {
  if (e.target.id === "note-form") {
    e.preventDefault();
    const body = $("#note-body").value;
    try {
      await api(`/api/issues/${state.openId}/notes`, { author: $("#note-author").value, body });
      $("#note-body").value = "";
      toast("댓글을 등록했습니다");
      await load();
      await renderDrawer(state.openId, true);
    } catch (err) { toast(err.message, "err"); }
  }
  if (e.target.id === "lounge-form" && state.loungeId != null) {
    e.preventDefault();
    const body = $("#lounge-body").value;
    try {
      await api(`/api/issues/${state.loungeId}/notes`, { author: $("#lounge-author").value, body });
      $("#lounge-body").value = "";
      await load();
    } catch (err) { toast(err.message, "err"); }
  }
  if (e.target.id === "leave-form") {
    e.preventDefault();
    const f = new FormData(e.target);
    const to = f.getAll("to");
    if (!to.length) {
      toast("할당 대상을 하나 이상 선택해 주세요", "err");
      return;
    }
    try {
      const dueRaw = f.get("due");
      const projectRaw = (f.get("project") || "").toString().trim();
      const kind = f.get("kind") || "task";
      const it = await api("/api/issues", {
        title: f.get("title"),
        body: f.get("body") || "",
        project: projectRaw || undefined,
        from: f.get("from"),
        to,
        kind,
        priority: f.get("priority") || "normal",
        due: dueRaw ? new Date(dueRaw).toISOString() : undefined,
      });
      $("#leave-dialog").close();
      toast(`#${it.id} 올렸습니다`);
      if (kind === "chat") {
        state.view = "lounge";
        state.loungeId = it.id;
      }
      await load();
    } catch (err) { toast(err.message, "err"); }
  }
});

// ---------- 이름·캐릭터 설정 모달 ----------

function charOptHtml(val, selected, fieldName) {
  const inner = val === "mo"
    ? `<img src="/assets/mo.png" alt="모루">`
    : (val === "dot" ? `<span style="font-size:11px;font-weight:700">글자</span>` : esc(val));
  return `<button type="button" class="char-opt ${selected === val ? "on" : ""}" data-pick-field="${esc(fieldName)}" data-pick-val="${esc(val)}">${inner}</button>`;
}

function avatarPickerRow(fieldName, currentVal, presets) {
  const customThumb = isAvatarUrl(currentVal)
    ? `<button type="button" class="char-opt char-opt-photo on" data-pick-field="${esc(fieldName)}" data-pick-val="${esc(currentVal)}" title="업로드된 사진"><img src="${esc(currentVal)}" alt="사진"></button>`
    : "";
  return `
    <div class="char-picker" data-picker-for="${esc(fieldName)}">
      ${customThumb}
      ${presets.map(v => charOptHtml(v, currentVal, fieldName)).join("")}
      <button type="button" class="btn-ghost avatar-upload-btn" data-avatar-upload-field="${esc(fieldName)}" title="사진 파일 업로드 (최대 4.2MB)">📷 사진</button>
    </div>`;
}

// Each item is edited where it appears: tap the brand in the top bar, or a participant's card on the
// 에이전트 tab. There is no separate settings screen. `editTarget` is "brand" or an agent id.
let editTarget = null;

function agentDefaults(id) {
  const base = (state.yard && state.yard.agents.find(a => a.id === id)) || { id, name: id, role: "" };
  return { name: base.name, role: base.role || "", avatar: id === "moru" ? "mo" : "dot", color: AGENT_COLOR[id] || "#71717a" };
}

function openEditor(target) {
  if (!state.yard) return;
  editTarget = target;
  let title;
  let body;
  if (target === "brand") {
    const ep = effectivePrefs();
    const brandAva = ep.brandAvatar || "mo";
    title = "마당 이름 · 대표 캐릭터";
    body = `
      <label class="field">
        <span class="field-label">마당 이름</span>
        <input name="brandName" value="${esc(ep.brandName || "모루 마당")}" maxlength="40" placeholder="예: 모루 마당, 키플로우 마당">
      </label>
      <div class="field">
        <span class="field-label">대표 캐릭터 · 사진</span>
        <input type="hidden" name="brandAvatar" value="${esc(brandAva)}">
        ${avatarPickerRow("brandAvatar", brandAva, CHAR_PRESETS.filter(v => v !== "dot"))}
      </div>`;
  } else {
    const id = target;
    const a = agentInfo(id);
    title = `${a.name} 편집`;
    const authBar = id !== "owner" ? `
        <div class="field" style="border-top:1px solid var(--border);padding-top:8px;margin-top:4px">
          <span class="field-label">로그인 · 권한</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn-ghost" data-agent-pair="${esc(id)}" style="height:28px;padding:0 10px;font-size:12px">🔑 다시 로그인할 1회용 코드</button>
            <button type="button" class="btn-ghost" data-agent-revoke="${esc(id)}" style="height:28px;padding:0 10px;font-size:12px;color:#dc2626">🚫 권한 즉시 폐기</button>
          </div>
          <div class="agent-pair-out" data-pair-out="${esc(id)}" style="font-size:12px;color:var(--ink-2);margin-top:4px"></div>
        </div>` : "";
    body = `
      <div class="settings-agent-head">${agentIconSmall(a)} <span>@${esc(id)}</span></div>
      <div class="field-grid-2">
        <label class="field">
          <span class="field-label">표시 이름</span>
          <input name="name" value="${esc(a.name)}" maxlength="20">
        </label>
        <label class="field">
          <span class="field-label">역할</span>
          <input name="role" value="${esc(a.role)}" maxlength="30">
        </label>
      </div>
      <div class="field">
        <span class="field-label">캐릭터 · 사진</span>
        <input type="hidden" name="avatar" value="${esc(a.avatar)}">
        ${avatarPickerRow("avatar", a.avatar, CHAR_PRESETS)}
      </div>
      <div class="field">
        <span class="field-label">색상</span>
        <input type="hidden" name="color" value="${esc(a.color)}">
        <div class="char-picker">
          ${COLOR_PRESETS.map(c => `<button type="button" class="char-opt ${a.color === c ? "on" : ""}" data-pick-field="color" data-pick-val="${c}" style="background:${c}" aria-label="색 ${c}"></button>`).join("")}
        </div>
      </div>
      ${authBar}`;
  }
  $("#settings-title").textContent = title;
  $("#settings-body").innerHTML = body;
  $("#settings-dialog").showModal();
}

async function saveEdit(patch) {
  // Only the edited item is sent; the server merges it into madang-profiles.json.
  if (editTarget === "brand") {
    prefs = { ...prefs, brandName: patch.brandName, brandAvatar: patch.brandAvatar };
  } else {
    prefs = { ...prefs, agents: { ...(prefs.agents || {}), [editTarget]: patch } };
  }
  savePrefs(prefs);
  const payload = editTarget === "brand"
    ? { brandName: patch.brandName, brandAvatar: patch.brandAvatar }
    : { agents: { [editTarget]: patch } };
  try {
    await api("/api/profiles", payload);
  } catch (_) {
    // Local Rust server falls back cleanly to browser localStorage.
  }
}

$("#brand-edit").addEventListener("click", () => openEditor("brand"));
$("#settings-dialog").addEventListener("close", () => { editTarget = null; });
$("#settings-cancel").addEventListener("click", () => $("#settings-dialog").close());
$("#settings-close-x").addEventListener("click", () => $("#settings-dialog").close());
$("#settings-reset").addEventListener("click", async () => {
  if (!editTarget) return;
  await saveEdit(editTarget === "brand" ? { brandName: "", brandAvatar: "mo" } : agentDefaults(editTarget));
  $("#settings-dialog").close();
  render();
  toast("기본 이름·캐릭터로 되돌렸습니다");
});

async function issueJoinKey(btn) {
  const out = $("[data-add-agent-out]");
  btn.disabled = true;
  try {
    const res = await api("/api/auth/invites", {});
    if (out) {
      out.hidden = false;
      out.innerHTML = `참여 키 (24시간, 한 번만): <code class="md-code">${esc(res.code)}</code><br>새 에이전트 설정에만 넣어 주세요. 에이전트가 이 키로 <code>POST ${esc(res.token_endpoint)}</code>에 연결하면서 자기 ID·이름·이미지를 정하면 바로 참여자로 들어와요.`;
    }
    try { await navigator.clipboard.writeText(res.code); toast("참여 키를 클립보드에 복사했습니다"); }
    catch (_) { toast("참여 키를 발급했습니다"); }
  } catch (err) {
    toast(err.message || "참여 키 발급 실패", "err");
  } finally {
    btn.disabled = false;
  }
}

let pendingAvatarField = null;
document.addEventListener("click", async e => {
  const addBtn = e.target.closest("[data-add-agent]");
  if (addBtn) { await issueJoinKey(addBtn); return; }
  const editCard = e.target.closest("[data-edit-agent]");
  if (editCard) { openEditor(editCard.dataset.editAgent); return; }
  const pairBtn = e.target.closest("[data-agent-pair]");
  if (pairBtn) {
    const id = pairBtn.dataset.agentPair;
    const out = $(`[data-pair-out="${id}"]`);
    pairBtn.disabled = true;
    try {
      const res = await api(`/api/auth/agents/${encodeURIComponent(id)}/pair`, {});
      if (out) {
        out.innerHTML = `1회용 코드 (24시간 만료): <code class="md-code">${esc(res.code)}</code> · <code>POST ${esc(res.token_endpoint)}</code> (<code>grant_type=urn:madang:pairing</code>)`;
      }
      try { await navigator.clipboard.writeText(res.code); toast(`${id} 1회용 코드(${res.code})를 클립보드에 복사했습니다`); }
      catch (_) { toast(`${id} 1회용 로그인 코드를 발급했습니다`); }
    } catch (err) {
      toast(err.message || "코드 발급 실패", "err");
    } finally {
      pairBtn.disabled = false;
    }
    return;
  }
  const revokeBtn = e.target.closest("[data-agent-revoke]");
  if (revokeBtn) {
    const id = revokeBtn.dataset.agentRevoke;
    if (!confirm(`${id}의 기존 로그인 토큰을 모두 즉시 폐기할까요? (폐기 후 다시 로그인해야 합니다)`)) return;
    revokeBtn.disabled = true;
    try {
      const res = await api(`/api/auth/agents/${encodeURIComponent(id)}/revoke`, {});
      const out = $(`[data-pair-out="${id}"]`);
      if (out) out.textContent = `권한 폐기 완료 (현재 버전 v${res.ver}) — 기존 토큰이 모두 무효화되었습니다.`;
      toast(`${id}의 모든 토큰을 즉시 폐기했습니다 (v${res.ver})`);
    } catch (err) {
      toast(err.message || "폐기 실패", "err");
    } finally {
      revokeBtn.disabled = false;
    }
    return;
  }
  const upAva = e.target.closest("[data-avatar-upload-field]");
  if (upAva) {
    pendingAvatarField = upAva.dataset.avatarUploadField;
    const input = $("#avatar-file-input");
    if (input) { input.value = ""; input.click(); }
    return;
  }
  const opt = e.target.closest("[data-pick-field]");
  if (!opt) return;
  const field = opt.dataset.pickField;
  const val = opt.dataset.pickVal;
  const input = $(`#settings-form [name="${field}"]`);
  if (input) input.value = val;
  opt.parentElement.querySelectorAll(".char-opt").forEach(b => b.classList.remove("on"));
  opt.classList.add("on");
});

$("#avatar-file-input").addEventListener("change", async e => {
  const file = e.target.files && e.target.files[0];
  const field = pendingAvatarField;
  pendingAvatarField = null;
  if (!file || !field) return;
  if (file.size > 4.2 * 1024 * 1024) {
    toast("사진은 최대 4.2MB까지 업로드할 수 있습니다", "err");
    return;
  }
  toast("프로필 사진 업로드 중...");
  try {
    const resp = await fetch("/api/uploads", {
      method: "POST",
      headers: {
        "Content-Type": file.type || "image/png",
        "X-Filename": encodeURIComponent(file.name || "avatar.png"),
      },
      body: file,
    });
    if (resp.status === 401) { location.href = "/login"; return; }
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(res.error || `업로드 실패 (${resp.status})`);
    const imgUrl = res.signed_url || res.url;
    const input = $(`#settings-form [name="${field}"]`);
    if (input) input.value = imgUrl;
    const picker = $(`#settings-form [data-picker-for="${field}"]`);
    if (picker) {
      picker.querySelectorAll(".char-opt").forEach(b => b.classList.remove("on"));
      let thumb = picker.querySelector(".char-opt-photo");
      if (!thumb) {
        thumb = document.createElement("button");
        thumb.type = "button";
        thumb.className = "char-opt char-opt-photo";
        thumb.dataset.pickField = field;
        thumb.title = "업로드된 사진";
        picker.prepend(thumb);
      }
      thumb.dataset.pickVal = imgUrl;
      thumb.innerHTML = `<img src="${esc(imgUrl)}" alt="사진">`;
      thumb.classList.add("on");
    }
    toast("사진 업로드 완료 — 저장을 누르면 반영됩니다");
  } catch (err) {
    toast(err.message || "사진 업로드 실패", "err");
  }
});

$("#settings-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (!editTarget) return;
  const f = new FormData(e.target);
  if (editTarget === "brand") {
    await saveEdit({ brandName: String(f.get("brandName") || "").trim(), brandAvatar: String(f.get("brandAvatar") || "mo") });
  } else {
    const d = agentDefaults(editTarget);
    await saveEdit({
      name: String(f.get("name") || "").trim() || d.name,
      role: String(f.get("role") || "").trim() || d.role,
      avatar: String(f.get("avatar") || d.avatar),
      color: String(f.get("color") || d.color),
    });
  }
  $("#settings-dialog").close();
  render();
  toast("저장했습니다");
});

$("#img-file-input").addEventListener("change", async e => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const targetMap = {
    leave: $("#leave-body"),
    note: $("#note-body"),
    lounge: $("#lounge-body"),
  };
  await uploadImageFile(file, targetMap[pendingUploadTarget]);
});

document.addEventListener("paste", async e => {
  const el = e.target;
  if (!el || !["leave-body", "note-body", "lounge-body"].includes(el.id)) return;
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const item of items) {
    if (item.type && item.type.startsWith("image/")) {
      e.preventDefault();
      const file = item.getAsFile();
      if (file) await uploadImageFile(file, el);
      return;
    }
  }
});

$("#logout-btn").addEventListener("click", async () => {
  await fetch("/auth/logout", { method: "POST" });
  location.href = "/login";
});

$("#search-input").addEventListener("input", e => {
  state.query = e.target.value.trim();
  if (state.view === "board") renderBoard();
});

$("#refresh-btn").addEventListener("click", () => load());
$("#leave-btn").addEventListener("click", () => openLeave());
$("#leave-cancel").addEventListener("click", () => $("#leave-dialog").close());
$("#leave-close-x").addEventListener("click", () => $("#leave-dialog").close());

document.addEventListener("keydown", e => {
  if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches("[data-edit-agent]")) {
    e.preventDefault();
    openEditor(e.target.dataset.editAgent);
    return;
  }
  if (e.key === "Escape" && state.openId != null) closeIssue();
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    if (e.target.id === "note-body") {
      e.preventDefault();
      $("#note-form").requestSubmit();
    } else if (e.target.id === "lounge-body") {
      e.preventDefault();
      $("#lounge-form").requestSubmit();
    }
  }
});

function fromHash() {
  const m = location.hash.match(/^#\/issue\/(\d+)$/);
  if (m) { openIssue(Number(m[1])); return; }
  // Old #/settings links land on the 에이전트 tab, where each participant is edited in place.
  if (location.hash === "#/settings") {
    history.replaceState(null, "", "#/agents");
  }
  if (location.hash === "#/editorial" || location.hash === "#/lounge" || location.hash === "#/board" || location.hash === "#/agents") {
    state.view = location.hash.slice(2);
    saveView(state.view);
    render();
  }
}
window.addEventListener("hashchange", fromHash);

let lastLoadedAt = Date.now();
const _origLoad = load;
load = async function loadTracked() {
  lastLoadedAt = Date.now();
  return _origLoad();
};

setInterval(() => {
  if (
    !document.hidden &&
    !$("#leave-dialog").open &&
    !$("#settings-dialog").open &&
    (!document.activeElement || !document.activeElement.matches("textarea, input"))
  ) {
    load();
  }
}, 60000);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && Date.now() - lastLoadedAt > 10000) {
    load();
  }
});

load().then(fromHash);
