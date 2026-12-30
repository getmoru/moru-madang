// owner: yard js; allowed imports: shared yard browser scope; forbidden imports: external packages and server internals; callers/tests: yard asset bundle, web UI tests; verification: node tests, Rust server tests, mobile browser
// 모루 마당 웹 보드 & 수다방 (외부 라이브러리 없음, /api/*만 호출)
"use strict";

const SAMPLE = "[예시]";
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
  blocked: "보류/막힘",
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
  blocked: "보류하기",
  closed: "완료",
  cancelled: "취소",
};

const VIEW_KEY = "madang_active_view_v1";
const VALID_VIEWS = ["board", "list", "stats", "editorial", "lounge", "agents"];
function loadSavedView() {
  try {
    const h = location.hash;
    if (h && h.startsWith("#/") && VALID_VIEWS.includes(h.slice(2))) return h.slice(2);
    const v = localStorage.getItem(VIEW_KEY);
    if (VALID_VIEWS.includes(v)) return v;
  } catch {}
  return "board";
}
function saveView(v) {
  try { localStorage.setItem(VIEW_KEY, v); } catch {}
}
const state = {
  yard: null,
  view: loadSavedView(), // "board" | "list" | "stats" | "editorial" | "lounge" | "agents"
  mobileSidebarOpen: false,
  project: null,
  agent: null,
  status: null,
  kind: null,
  needsDecision: false,
  publishCheckOnly: false,
  query: "",
  showCancelled: false,
  showAllClosed: false,
  statsDays: 30,
  listSort: "updated",
  listDir: "desc",
  openId: null,
  loungeId: null,
};

const $ = (s, el = document) => el.querySelector(s);

const AUTHOR_KEY = "madang_author_v1";
const AUTHOR_SELECTORS = ["#leave-from", "#note-author", "#lounge-author", "#move-actor"];
const rememberedAuthors = new Map();

function authorStorageKey() {
  return `${AUTHOR_KEY}:${state.yard?.auth?.user || ""}`;
}

function validAuthor(id) {
  return id !== "all" && state.yard?.agents.some(a => a.id === id);
}

function defaultAuthor() {
  const key = authorStorageKey();
  let saved = rememberedAuthors.get(key);
  if (!saved) {
    try { saved = localStorage.getItem(key); } catch {}
  }
  if (validAuthor(saved)) return saved;
  const user = state.yard?.auth?.user;
  return validAuthor(user) ? user : "owner";
}

function rememberAuthor(author) {
  if (!validAuthor(author)) return;
  const key = authorStorageKey();
  rememberedAuthors.set(key, author);
  try { localStorage.setItem(key, author); } catch {}
  for (const selector of AUTHOR_SELECTORS) {
    const select = $(selector);
    if (select) select.value = author;
  }
}
