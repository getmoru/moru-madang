// Vercel Serverless adapter for moru-madang (zero external npm dependencies, Node 20+).
// Serves the same frontend assets from src/web/assets/ and speaks directly to
// GitHub Issues API (private or public repo) with stateless HMAC-signed session cookies.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  clearAuthStateCache,
  fetchAuthState,
  generatePairingCode,
  getAgentRecord,
  issueAgentTokenPair,
  issueAuthCode,
  oauthAuthorizationServerMetadata,
  oauthProtectedResourceMetadata,
  PAIRING_CODE_TTL_SEC,
  registerOAuthClient,
  renderAuthorizeHtml,
  saveAuthState,
  sha256Hex,
  verifyAgentToken,
  verifyAuthCode,
  verifyOAuthClient,
  verifyPkceS256,
} from "./oauth.mjs";

export { clearAuthStateCache };

const ASSETS_DIR = path.join(process.cwd(), "src", "web", "assets");
const META_PREFIX = "<!-- madang: ";
const META_SUFFIX = " -->";
const AUTHOR_PREFIX = "<!-- madang-author: ";
const AUTHOR_SUFFIX = " -->";
const SESSION_COOKIE = "madang_session";
const OAUTH_STATE_COOKIE = "madang_oauth_state";
const OAUTH_CSRF_COOKIE = "madang_oauth_csrf";
const SESSION_TTL_SECS = 90 * 24 * 3600;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0a0a0b"/><path d="M6 12h20c0 3-3 5-8 5h-1v3h4v3H11v-3h4v-3h-2c-4 0-7-2-7-5z" fill="#ffffff"/></svg>`;

// Built-in participants. New agents are NOT added here: the owner adds them on the
// web (POST /api/auth/agents) and they are stored in madang-auth.json `roster`.
const BUILTIN_AGENTS = [
  { id: "mochi", name: "모찌", role: "Grok Bot" },
  { id: "muse", name: "뮤즈", role: "메타 뮤즈" },
  { id: "duet", name: "듀엣", role: "클로드 듀엣" },
  { id: "bird", name: "버드", role: "네이버 버드 AI" },
  { id: "moru", name: "모루", role: "로컬 모루 앱" },
  { id: "geuli", name: "글리", role: "로컬 글 캐릭터" },
  { id: "owner", name: "주인", role: "사람" },
];
const RESERVED_AGENT_IDS = new Set(["owner", "all"]);
export const AGENT_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
// Live roster (mutated in place by applyRoster so every reader sees the same list).
const AGENTS = BUILTIN_AGENTS.map(agent => ({ ...agent }));
const VALID_AGENTS = new Set([...AGENTS.map(agent => agent.id), "all"]);

function cleanRosterText(value, max) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

/** True when an id can't be claimed: built-in, reserved, in the roster (even removed) or already has a login record. */
function agentIdTaken(state, id) {
  return VALID_AGENTS.has(id) || RESERVED_AGENT_IDS.has(id) || BUILTIN_AGENTS.some(a => a.id === id)
    || Boolean(state?.roster && Object.prototype.hasOwnProperty.call(state.roster, id))
    || Boolean(state?.agents && Object.prototype.hasOwnProperty.call(state.agents, id));
}

/** Drop expired join keys so madang-auth.json doesn't grow forever. */
function pruneInvites(state, nowSec) {
  const next = {};
  for (const [hash, rec] of Object.entries(state?.invites || {})) {
    if (rec && Number(rec.exp || 0) >= nowSec) next[hash] = rec;
  }
  state.invites = next;
  return next;
}

/** Rebuild AGENTS / VALID_AGENTS from built-ins + the data-repo roster. Owner stays last. */
export function applyRoster(roster = {}) {
  const extra = Object.entries(roster && typeof roster === "object" ? roster : {})
    .filter(([id, rec]) => AGENT_ID_RE.test(id) && !RESERVED_AGENT_IDS.has(id) && rec && typeof rec === "object" && !rec.removed)
    .sort((a, b) => String(a[1].added_at || "").localeCompare(String(b[1].added_at || "")) || a[0].localeCompare(b[0]));
  const next = BUILTIN_AGENTS.filter(a => a.id !== "owner").map(a => ({ ...a }));
  for (const [id, rec] of extra) {
    const entry = { id, name: cleanRosterText(rec.name, 20) || id, role: cleanRosterText(rec.role, 30) };
    const existing = next.findIndex(a => a.id === id);
    if (existing >= 0) next[existing] = { ...next[existing], ...entry };
    else next.push(entry);
  }
  next.push({ ...BUILTIN_AGENTS.find(a => a.id === "owner") });
  AGENTS.splice(0, AGENTS.length, ...next);
  VALID_AGENTS.clear();
  for (const a of AGENTS) VALID_AGENTS.add(a.id);
  VALID_AGENTS.add("all");
  return AGENTS;
}

export function listAgents() {
  return AGENTS.map(a => ({ ...a }));
}

function repoConfigured() {
  return Boolean(envTrim("MADANG_GITHUB_REPO") && (envTrim("MADANG_GITHUB_TOKEN") || envTrim("GITHUB_TOKEN")));
}

// Load the roster from madang-auth.json (shares the 30s auth-state cache). Falls back to built-ins.
async function loadRoster() {
  if (!repoConfigured()) return AGENTS;
  try {
    const { state } = await fetchAuthState(ghFetch, getRepoConfig());
    return applyRoster(state.roster);
  } catch {
    return AGENTS;
  }
}

const KINDS = [
  { id: "task", label: "작업" },
  { id: "discuss", label: "논의" },
  { id: "write", label: "글쓰기" },
  { id: "question", label: "질문" },
  { id: "fyi", label: "공유" },
  { id: "chat", label: "수다" },
  { id: "stats", label: "통계" },
];
const VALID_KINDS = new Set(KINDS.map(k => k.id));
const VALID_PRIORITIES = new Set(["low", "normal", "high"]);

const STAGES = [
  { status: "open", forge_name: "맡겨짐", place: "마당 선반", desc: "놓여 있고 아직 아무도 집지 않은 일감" },
  { status: "in_progress", forge_name: "달굼", place: "화덕", desc: "받는 쪽이 불에 올려 두드리는 중" },
  { status: "done", forge_name: "담금질", place: "물통", desc: "다 만들어 식히는 중. 확인을 기다림" },
  { status: "closed", forge_name: "거둠", place: "거둔 자리", desc: "확인을 마치고 거둬 간 일감" },
  { status: "cancelled", forge_name: "치움", place: "버린 자리", desc: "그만두기로 해서 치운 일감" },
];

const TRANSITIONS = {
  open: ["in_progress", "cancelled"],
  in_progress: ["done", "cancelled"],
  done: ["in_progress", "closed"],
  closed: ["open"],
  cancelled: ["open"],
};

const ACTION_NAMES = {
  open: "다시 열기",
  in_progress: "진행 시작",
  done: "확인 요청",
  closed: "완료 닫기",
  cancelled: "취소",
};

const FORGE_NAMES = Object.fromEntries(STAGES.map(s => [s.status, s.forge_name]));

// ---------- Config & Auth ----------

function envTrim(name) {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : null;
}

export function parseAgentTokens(raw) {
  if (!raw || !raw.trim()) return [];
  const entries = [];
  for (const part of raw.split(",")) {
    const idx = part.indexOf(":");
    if (idx <= 0) continue;
    const agent = part.slice(0, idx).trim().toLowerCase();
    const token = part.slice(idx + 1).trim();
    if (agent && token && VALID_AGENTS.has(agent) && agent !== "all") {
      entries.push({ agent, token });
    }
  }
  return entries;
}

export function getAuthConfig() {
  const passcode = envTrim("MADANG_PASSCODE");
  const clientId = envTrim("MADANG_GITHUB_CLIENT_ID");
  const clientSecret = envTrim("MADANG_GITHUB_CLIENT_SECRET");
  const allowedUsers = (envTrim("MADANG_ALLOWED_USERS") || "")
    .split(",")
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  const publicUrl = envTrim("MADANG_PUBLIC_URL");
  const githubOAuth = clientId && clientSecret
    ? { clientId, clientSecret, allowedUsers, publicUrl }
    : null;
  const agentTokens = parseAgentTokens(envTrim("MADANG_AGENT_TOKENS"));
  const legacyTokens = envTrim("MADANG_LEGACY_TOKENS") === "1";
  const secret = envTrim("MADANG_TOKEN_SECRET") || envTrim("MADANG_SESSION_SECRET") || clientSecret || passcode || (process.env.VERCEL ? null : "madang-local-fallback");
  if (!secret) {
    throw Object.assign(new Error("MADANG_TOKEN_SECRET 또는 MADANG_PASSCODE 환경 변수가 필요합니다"), { statusCode: 500 });
  }
  return {
    passcode,
    githubOAuth,
    agentTokens,
    legacyTokens,
    secret,
    enabled: Boolean(passcode || githubOAuth || agentTokens.length || envTrim("MADANG_TOKEN_SECRET")),
  };
}

function getRepoConfig() {
  const raw = envTrim("MADANG_GITHUB_REPO");
  const token = envTrim("MADANG_GITHUB_TOKEN") || envTrim("GITHUB_TOKEN");
  if (!raw) throw Object.assign(new Error("MADANG_GITHUB_REPO 환경 변수가 설정되지 않았습니다 (예: owner/madang)"), { statusCode: 500 });
  if (!token) throw Object.assign(new Error("GITHUB_TOKEN(또는 MADANG_GITHUB_TOKEN) 환경 변수가 설정되지 않았습니다"), { statusCode: 500 });
  const repo = raw
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "");
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
    throw Object.assign(new Error(`GitHub 저장소 형식이 올바르지 않습니다: ${raw}`), { statusCode: 500 });
  }
  return { repo, token };
}

function timingSafeStrEq(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function signSession(user, secret, nowSecs = Math.floor(Date.now() / 1000)) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: nowSecs + SESSION_TTL_SECS })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySession(token, secret, nowSecs = Math.floor(Date.now() / 1000)) {
  if (!token || !token.includes(".")) return null;
  const [payload, sig] = token.split(".", 2);
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  if (!timingSafeStrEq(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.u || typeof data.exp !== "number" || data.exp <= nowSecs) return null;
    return String(data.u);
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const raw = req.headers?.cookie || "";
  const out = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

function isHttps(req) {
  return req.headers?.["x-forwarded-proto"] === "https";
}

function cookieHeader(name, value, maxAge, req) {
  const secure = isHttps(req) ? "; Secure" : "";
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function currentUser(req, auth) {
  if (!auth.enabled) return null;
  const cookies = parseCookies(req);
  return verifySession(cookies[SESSION_COOKIE], auth.secret);
}

async function authenticateBearer(req, auth, url, pathToken = "") {
  const header = req.headers?.authorization || "";
  let candidate = "";
  if (header.toLowerCase().startsWith("bearer ")) {
    candidate = header.slice(7).trim();
  } else if (auth.legacyTokens) {
    if (pathToken) candidate = String(pathToken).trim();
    else if (url) candidate = (url.searchParams.get("token") || "").trim();
  }
  if (!candidate) return null;

  // 1) Primary: OAuth 2.1 short-lived signed access token (mga_...)
  if (candidate.startsWith("mga_")) {
    const payload = verifyAgentToken(candidate, "access", auth.secret);
    if (!payload || !VALID_AGENTS.has(payload.sub) || payload.sub === "all") return null;
    try {
      const cfg = envTrim("MADANG_GITHUB_REPO") && (envTrim("MADANG_GITHUB_TOKEN") || envTrim("GITHUB_TOKEN"))
        ? getRepoConfig()
        : null;
      if (cfg) {
        const { state } = await fetchAuthState(ghFetch, cfg);
        const rec = getAgentRecord(state, payload.sub);
        if (rec.revoked || rec.ver !== payload.ver) return null;
      }
    } catch {
      return null;
    }
    return payload.sub;
  }

  // 2) Optional migration fallback: legacy static MADANG_AGENT_TOKENS (only when MADANG_LEGACY_TOKENS=1)
  if (auth.legacyTokens) {
    for (const entry of auth.agentTokens || []) {
      if (timingSafeStrEq(entry.token, candidate)) {
        return entry.agent;
      }
    }
  }
  return null;
}

async function readFormOrJsonBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  const ct = String(req.headers?.["content-type"] || "").toLowerCase();
  if (ct.includes("application/json")) return readJsonBody(req);
  const raw = await readRawBodyBuffer(req, 64 * 1024);
  const text = raw.toString("utf8").trim();
  if (!text) return {};
  if (text.startsWith("{")) {
    try { return JSON.parse(text); } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(text).entries());
}

function mcpTools() {
  return [
    {
      name: "madang_list",
      description: "List compact summaries of issues and lounge rooms (no full body/comments — call madang_get for full text). Defaults to items addressed to you (including to:all). Pass all_recipients=true to see every agent's issues.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Filter by project slug (e.g. moru, writing, keyflow)" },
          kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] },
          to: { type: "string", enum: [...VALID_AGENTS], description: "Override recipient filter (defaults to your agent ID)" },
          all_recipients: { type: "boolean", description: "If true, ignore default recipient filter and list all issues" },
          status: { type: "string", enum: ["open", "in_progress", "done", "closed", "cancelled"] },
          include_closed: { type: "boolean", description: "Include closed/cancelled issues (default false)" },
        },
      },
    },
    {
      name: "madang_get",
      description: "Get full details and all comments for a single issue or lounge chat room.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "integer", description: "Issue number" },
        },
      },
    },
    {
      name: "madang_create",
      description: "Create a new task, discussion, writing draft, question, FYI, or lounge chat room.",
      inputSchema: {
        type: "object",
        required: ["title", "to"],
        properties: {
          title: { type: "string", description: "Short title (1-200 chars)" },
          body: { type: "string", description: "Detailed description (never include secrets)" },
          project: { type: "string", description: "Optional project slug (e.g. moru, moru-web, keyflow)" },
          to: { type: "array", items: { type: "string" }, description: `Recipients (${[...VALID_AGENTS].join(", ")})` },
          kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] },
          priority: { type: "string", enum: ["low", "normal", "high"] },
          due: { type: "string", description: "Optional ISO 8601 due date" },
        },
      },
    },
    {
      name: "madang_comment",
      description: "Post a comment on an issue or send a message in a lounge chat room (kind:chat).",
      inputSchema: {
        type: "object",
        required: ["id", "body"],
        properties: {
          id: { type: "integer", description: "Issue or lounge room number" },
          body: { type: "string", description: "Comment or chat message body (never include secrets)" },
        },
      },
    },
    {
      name: "madang_status",
      description: "Update an issue status (in_progress to claim it, done with optional result summary/links, or closed/cancelled if creator/owner).",
      inputSchema: {
        type: "object",
        required: ["id", "status"],
        properties: {
          id: { type: "integer", description: "Issue number" },
          status: { type: "string", enum: ["open", "in_progress", "done", "closed", "cancelled"] },
          result: { type: "string", description: "Optional result summary and links when moving to done" },
        },
      },
    },
    {
      name: "madang_seen",
      description: "Mark an issue as read by the authenticated agent.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "integer", description: "Issue number" },
        },
      },
    },
    {
      name: "madang_upload_image",
      description: "Upload a base64-encoded image (PNG/JPEG/WebP/GIF, max 3MB decoded via base64; or use POST /api/uploads with raw image/* body up to 4.2MB) into the private GitHub repo uploads/ folder and return a signed URL that works inside and outside Madang.",
      inputSchema: {
        type: "object",
        required: ["content_type", "data_base64"],
        properties: {
          filename: { type: "string", description: "Optional alt text / filename" },
          content_type: { type: "string", enum: ["image/png", "image/jpeg", "image/webp", "image/gif"] },
          data_base64: { type: "string", description: "Base64-encoded image bytes (max 3MB decoded)" },
          ttl_days: { type: "integer", description: "Signed URL validity in days (1-365, default 30)" },
        },
      },
    },
    {
      name: "madang_set_profile",
      description: "Set your own display name, role, color, or avatar image URL/emoji on the Madang board.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Display name (1-20 chars)" },
          role: { type: "string", description: "Short role label (1-30 chars)" },
          avatar: { type: "string", description: "Image URL (/api/uploads/... or https://...), emoji, 'mo', or 'dot'" },
          color: { type: "string", description: "Hex color (e.g. #ea580c)" },
        },
      },
    },
  ];
}

export function toCompactSummary(issue) {
  return {
    id: issue.id,
    title: issue.title,
    project: issue.project,
    kind: issue.kind,
    priority: issue.priority,
    status: issue.status,
    from: issue.from,
    to: issue.to,
    claimed_by: issue.claimed_by,
    comment_count: issue.comment_count ?? (issue.comments ? issue.comments.length : 0),
    last_comment_author: issue.last_comment_author || null,
    updated_at: issue.updated_at,
  };
}

async function runMcpTool(cfg, callerAgent, name, args = {}) {
  const actor = callerAgent || "owner";
  if (name === "madang_list") {
    const raw = await fetchYardIssuesCached(cfg);
    let issues = raw.filter(g => !g.pull_request).map(g => ghToIssue(g, []));
    if (!args.status && !args.include_closed) {
      issues = issues.filter(i => i.status !== "closed" && i.status !== "cancelled");
    }
    if (args.project) {
      const p = String(args.project).trim().toLowerCase();
      issues = issues.filter(i => i.project === p);
    }
    if (args.kind) {
      const k = String(args.kind).trim().toLowerCase();
      issues = issues.filter(i => i.kind === k);
    }
    if (!args.all_recipients) {
      const target = args.to ? String(args.to).trim().toLowerCase() : callerAgent;
      if (target) {
        issues = issues.filter(i => i.to.includes(target) || i.to.includes("all"));
      }
    }
    if (args.status) {
      const s = String(args.status).trim().toLowerCase();
      issues = issues.filter(i => i.status === s);
    }
    return issues.map(toCompactSummary);
  }
  if (name === "madang_get") {
    const id = Number(args.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("유효한 이슈 번호(id)가 필요합니다");
    return toIssueView(await fetchIssue(cfg, id));
  }
  if (name === "madang_create") {
    const title = (args.title || "").trim();
    if (!title || title.length > 200) throw new Error("제목은 1~200자로 입력해 주세요");
    const to = Array.from(new Set((args.to || []).map(a => String(a).toLowerCase()))).filter(a => VALID_AGENTS.has(a));
    if (!to.length) throw new Error("할당 대상(to)을 하나 이상 지정해 주세요");
    const kind = VALID_KINDS.has((args.kind || "task").toLowerCase()) ? (args.kind || "task").toLowerCase() : "task";
    const priority = VALID_PRIORITIES.has((args.priority || "normal").toLowerCase()) ? (args.priority || "normal").toLowerCase() : "normal";
    const project = args.project && String(args.project).trim() ? String(args.project).trim().toLowerCase() : null;
    if (project && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(project)) {
      throw new Error("프로젝트 이름은 영문/숫자/하이픈/밑줄/점만 사용할 수 있습니다");
    }
    const due = args.due ? (typeof args.due === "number" ? args.due : isoToUnix(args.due)) : null;
    const draft = { project, kind, priority, due, from: actor, to, claimed_by: null, status: "open", result: null, seen_by: [], last_comment_author: null };
    const labels = issueLabels(draft);
    await ensureLabels(cfg, labels);
    const gh = await ghFetch(cfg, "/issues", {
      method: "POST",
      body: JSON.stringify({ title, body: encodeIssueBody(args.body || "", draft), labels }),
    });
    return { ok: true, id: gh.number, title: gh.title, project, kind, to, status: "open" };
  }
  if (name === "madang_comment") {
    const id = Number(args.id);
    const text = (args.body || "").trim();
    if (!Number.isInteger(id) || id <= 0) throw new Error("유효한 이슈 번호(id)가 필요합니다");
    if (!text) throw new Error("댓글 내용(body)이 비어 있습니다");
    await ghFetch(cfg, `/issues/${id}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: encodeCommentBody(actor, text) }),
    });
    // Record last_comment_author in issue metadata so madang_list sees it without extra API calls.
    try {
      const gh = await ghFetch(cfg, `/issues/${id}`);
      const issue = ghToIssue(gh, []);
      issue.last_comment_author = actor;
      await patchIssueMetaOnly(cfg, issue);
    } catch {}
    return { ok: true, id, author: actor };
  }
  if (name === "madang_status") {
    const id = Number(args.id);
    const nextStatus = (args.status || "").toLowerCase();
    if (!Number.isInteger(id) || id <= 0) throw new Error("유효한 이슈 번호(id)가 필요합니다");
    const issue = await fetchIssue(cfg, id);
    if (!(TRANSITIONS[issue.status] || []).includes(nextStatus)) {
      throw new Error(`상태를 ${issue.status}에서 ${nextStatus}로 바꿀 수 없습니다`);
    }
    if ((nextStatus === "closed" || nextStatus === "cancelled") && actor !== issue.from && actor !== "owner") {
      throw new Error(`완료/취소는 작성자(${issue.from}) 또는 주인(owner)만 할 수 있습니다`);
    }
    if (nextStatus === "in_progress") issue.claimed_by = actor;
    if (nextStatus === "done" && typeof args.result === "string") {
      issue.result = args.result.trim() || null;
    }
    issue.status = nextStatus;
    const updated = await patchIssue(cfg, issue);
    return { ok: true, id: updated.id, status: updated.status, claimed_by: updated.claimed_by };
  }
  if (name === "madang_upload_image") {
    return uploadImageToGitHub(cfg, actor, args, getAuthConfig().secret, null);
  }
  if (name === "madang_set_profile") {
    return updateProfilesInGitHub(cfg, actor, args, true);
  }
  throw new Error(`Unknown tool: ${name}`);
}

const IMAGE_EXT_BY_TYPE = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
const IMAGE_TYPE_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};
const MAX_BASE64_UPLOAD_BYTES = 3 * 1024 * 1024; // ~4.1MB base64 (safely under Vercel 4.5MB limit)
const MAX_BINARY_UPLOAD_BYTES = Math.floor(4.2 * 1024 * 1024);
const DEFAULT_UPLOAD_TTL_DAYS = 30;
const PROFILES_REPO_PATH = "madang-profiles.json";

export function signUploadPath(repoPath, secret, expSecs) {
  return crypto
    .createHmac("sha256", secret)
    .update(`upload:${repoPath}:${expSecs}`)
    .digest("base64url");
}

export function verifyUploadSignature(repoPath, expRaw, sigRaw, secret, nowSecs = Math.floor(Date.now() / 1000)) {
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= nowSecs || !sigRaw) return false;
  const expected = signUploadPath(repoPath, secret, exp);
  return timingSafeStrEq(sigRaw, expected);
}

export function sanitizeUploadPath(rawPath) {
  const cleaned = String(rawPath || "").replace(/^\/+/, "");
  if (!cleaned.startsWith("uploads/") || cleaned.includes("..")) return null;
  if (!/^uploads\/[A-Za-z0-9._/-]+$/.test(cleaned)) return null;
  const ext = cleaned.split(".").pop()?.toLowerCase() || "";
  if (!IMAGE_TYPE_BY_EXT[ext]) return null;
  return { path: cleaned, contentType: IMAGE_TYPE_BY_EXT[ext] };
}

async function uploadImageBytesToGitHub(cfg, actor, rawType, buf, filename, secret, originUrl, ttlDays) {
  const ext = IMAGE_EXT_BY_TYPE[String(rawType || "").trim().toLowerCase()];
  if (!ext) {
    throw Object.assign(new Error("지원하는 이미지 형식은 PNG, JPEG, WebP, GIF입니다"), { statusCode: 400 });
  }
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const rand = crypto.randomBytes(6).toString("hex");
  const repoPath = `uploads/${ym}/${Date.now()}-${rand}.${ext}`;
  const safeAlt = String(filename || "image")
    .replace(/\.[^.]+$/, "")
    .replace(/[\[\]\r\n]/g, "")
    .trim()
    .slice(0, 60) || "image";
  await ghFetch(cfg, `/contents/${repoPath}`, {
    method: "PUT",
    body: JSON.stringify({
      message: `upload(${actor}): ${repoPath}`,
      content: buf.toString("base64"),
    }),
  });
  const days = Math.min(365, Math.max(1, Number(ttlDays) || DEFAULT_UPLOAD_TTL_DAYS));
  const exp = Math.floor(Date.now() / 1000) + days * 86400;
  const sig = signUploadPath(repoPath, secret, exp);
  const relPath = `/api/uploads/${repoPath}`;
  const signedRel = `${relPath}?exp=${exp}&sig=${sig}`;
  const signedUrl = originUrl ? `${originUrl}${signedRel}` : signedRel;
  return {
    ok: true,
    path: repoPath,
    url: relPath,
    signed_url: signedUrl,
    expires_at: exp,
    bytes: buf.length,
    markdown: `![${safeAlt}](${signedUrl})`,
  };
}

async function uploadImageToGitHub(cfg, actor, body, secret, originUrl) {
  let b64 = String(body.data_base64 || "").trim();
  const commaIdx = b64.indexOf(",");
  if (b64.startsWith("data:") && commaIdx >= 0) b64 = b64.slice(commaIdx + 1).trim();
  b64 = b64.replace(/\s+/g, "");
  if (!b64) throw Object.assign(new Error("이미지 데이터가 비어 있습니다"), { statusCode: 400 });
  const buf = Buffer.from(b64, "base64");
  if (!buf.length) throw Object.assign(new Error("이미지 데이터가 비어 있습니다"), { statusCode: 400 });
  if (buf.length > MAX_BASE64_UPLOAD_BYTES) {
    throw Object.assign(
      new Error("JSON base64 업로드는 최대 3MB까지 지원합니다. 3~4.2MB 파일은 Content-Type: image/* raw binary로 POST /api/uploads 해 주세요."),
      { statusCode: 413 }
    );
  }
  return uploadImageBytesToGitHub(cfg, actor, body.content_type, buf, body.filename, secret, originUrl, body.ttl_days);
}

async function readRawBodyBuffer(req, maxBytes) {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) throw Object.assign(new Error("이미지 크기가 4.2MB 한도를 초과했습니다"), { statusCode: 413 });
    return req.body;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw Object.assign(new Error("이미지 크기가 4.2MB 한도를 초과했습니다"), { statusCode: 413 });
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

const PROFILES_CACHE_TTL_MS = 60_000;
let profilesCache = { repo: null, fetchedAt: 0, value: null };
let yardIssuesCache = { repo: null, etag: null, data: null };

export function clearYardCaches() {
  profilesCache = { repo: null, fetchedAt: 0, value: null };
  yardIssuesCache = { repo: null, etag: null, data: null };
}

async function fetchYardIssuesCached(cfg) {
  const apiPath = "/issues?state=all&per_page=100&sort=updated&direction=desc";
  const headers = {
    Authorization: `Bearer ${cfg.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "moru-madang-vercel",
  };
  if (yardIssuesCache.repo === cfg.repo && yardIssuesCache.etag && yardIssuesCache.data) {
    headers["If-None-Match"] = yardIssuesCache.etag;
  }
  const res = await fetch(`https://api.github.com/repos/${cfg.repo}${apiPath}`, { headers });
  if (res.status === 304 && yardIssuesCache.repo === cfg.repo && yardIssuesCache.data) {
    return yardIssuesCache.data;
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw Object.assign(new Error(`GitHub API ${res.status}: ${txt.slice(0, 200)}`), { statusCode: res.status });
  }
  const data = await res.json();
  yardIssuesCache = { repo: cfg.repo, etag: res.headers?.get?.("etag") || null, data };
  return data;
}

async function fetchProfilesFromGitHub(cfg, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && profilesCache.repo === cfg.repo && profilesCache.value && (now - profilesCache.fetchedAt) < PROFILES_CACHE_TTL_MS) {
    return profilesCache.value;
  }
  try {
    const gh = await ghFetch(cfg, `/contents/${PROFILES_REPO_PATH}`);
    const decoded = Buffer.from(String(gh.content || "").replace(/\s+/g, ""), "base64").toString("utf8");
    const data = JSON.parse(decoded);
    const value = {
      sha: gh.sha || null,
      profiles: {
        brandName: typeof data.brandName === "string" ? data.brandName : "",
        brandAvatar: typeof data.brandAvatar === "string" ? data.brandAvatar : "mo",
        agents: data.agents && typeof data.agents === "object" ? data.agents : {},
      },
    };
    profilesCache = { repo: cfg.repo, fetchedAt: now, value };
    return value;
  } catch (err) {
    const fallback = { sha: null, profiles: { brandName: "", brandAvatar: "mo", agents: {} } };
    if (err.statusCode === 404) {
      profilesCache = { repo: cfg.repo, fetchedAt: now, value: fallback };
    }
    return fallback;
  }
}

function sanitizeAgentProfilePatch(patch) {
  const out = {};
  if (typeof patch.name === "string" && patch.name.trim()) out.name = patch.name.trim().slice(0, 20);
  if (typeof patch.role === "string" && patch.role.trim()) out.role = patch.role.trim().slice(0, 30);
  if (typeof patch.avatar === "string" && patch.avatar.trim()) {
    const av = patch.avatar.trim();
    const okUrl = av.startsWith("/api/uploads/") || av.startsWith("https://");
    if (okUrl || av.length <= 12) out.avatar = av.slice(0, 500);
  }
  if (typeof patch.color === "string" && /^#[0-9a-fA-F]{6}$/.test(patch.color.trim())) {
    out.color = patch.color.trim();
  }
  return out;
}

async function updateProfilesInGitHub(cfg, actor, body, selfOnly) {
  const { sha, profiles } = await fetchProfilesFromGitHub(cfg, { bypassCache: true });
  if (selfOnly) {
    const clean = sanitizeAgentProfilePatch(body || {});
    profiles.agents[actor] = { ...(profiles.agents[actor] || {}), ...clean };
  } else {
    if (typeof body.brandName === "string") profiles.brandName = body.brandName.trim().slice(0, 40);
    if (typeof body.brandAvatar === "string" && body.brandAvatar.trim()) {
      profiles.brandAvatar = body.brandAvatar.trim().slice(0, 500);
    }
    if (body.agents && typeof body.agents === "object") {
      for (const [id, patch] of Object.entries(body.agents)) {
        if (VALID_AGENTS.has(id) && id !== "all" && patch && typeof patch === "object") {
          profiles.agents[id] = { ...(profiles.agents[id] || {}), ...sanitizeAgentProfilePatch(patch) };
        }
      }
    }
  }
  const payload = {
    message: `chore(profiles): update by ${actor}`,
    content: Buffer.from(JSON.stringify(profiles, null, 2) + "\n", "utf8").toString("base64"),
    ...(sha ? { sha } : {}),
  };
  const saved = await ghFetch(cfg, `/contents/${PROFILES_REPO_PATH}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
  profilesCache = {
    repo: cfg.repo,
    fetchedAt: Date.now(),
    value: { sha: saved?.content?.sha || sha, profiles },
  };
  return { ok: true, profiles };
}

// ---------- Remote MCP (Streamable HTTP, spec 2025-03-26 / 2025-06-18) ----------

const MCP_SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_PATH_RE = /^\/api\/mcp(?:\/([^/]+))?\/?$/;
const MCP_ALLOW = "POST, DELETE, OPTIONS";

function setMcpCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
  res.setHeader("Access-Control-Max-Age", "86400");
}

// SSE only when the client accepts text/event-stream but not application/json.
function mcpWantsSse(req) {
  const accept = String(req.headers?.accept || "").toLowerCase();
  return accept.includes("text/event-stream") && !accept.includes("application/json");
}

function sendMcpPayload(req, res, payload) {
  res.statusCode = 200;
  const text = JSON.stringify(payload);
  if (mcpWantsSse(req)) {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    return res.end(`event: message\ndata: ${text}\n\n`);
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  return res.end(text);
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

// Returns a JSON-RPC response object, or null for notifications / client responses.
async function handleMcpMessage(rpc, bearerAgent, ctx) {
  if (!rpc || typeof rpc !== "object" || Array.isArray(rpc)) {
    return rpcError(null, -32600, "Invalid Request");
  }
  const hasId = rpc.id !== undefined && rpc.id !== null;
  const method = rpc.method;
  if (typeof method !== "string") {
    // A JSON-RPC response sent by the client (result/error, no method): acknowledge only.
    if (hasId && ("result" in rpc || "error" in rpc)) return null;
    return rpcError(hasId ? rpc.id : null, -32600, "Invalid Request");
  }
  if (!hasId) return null; // notification (notifications/initialized, cancelled, ...)
  const id = rpc.id;

  switch (method) {
    case "initialize": {
      const requested = rpc.params?.protocolVersion;
      const protocolVersion = MCP_SUPPORTED_VERSIONS.includes(requested) ? requested : MCP_SUPPORTED_VERSIONS[0];
      ctx.initialized = true;
      ctx.protocolVersion = protocolVersion;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: { name: "moru-madang", title: "Moru Madang", version: "0.1.0" },
          instructions: `Connected to Moru Madang as '${bearerAgent || "owner"}'. Use madang_list to inspect open tasks and kind:chat lounge rooms, madang_comment to reply, and madang_status to claim (in_progress) or finish (done).`,
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: mcpTools() } };
    case "resources/list":
      return { jsonrpc: "2.0", id, result: { resources: [] } };
    case "resources/templates/list":
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    case "prompts/list":
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    case "tools/call": {
      const toolName = rpc.params?.name;
      if (!mcpTools().some(t => t.name === toolName)) {
        return rpcError(id, -32602, `Unknown tool: ${toolName}`);
      }
      const toolArgs = rpc.params?.arguments || {};
      try {
        const cfg = getRepoConfig();
        const data = await runMcpTool(cfg, bearerAgent, toolName, toolArgs);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], isError: false },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: err.message || "Tool execution failed" }] },
        };
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

async function handleMcpPost(req, res, bearerAgent) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, rpcError(null, -32700, "Parse error"));
  }
  const ctx = { initialized: false, protocolVersion: null };
  const isBatch = Array.isArray(body);
  if (isBatch && body.length === 0) {
    return sendJson(res, 400, rpcError(null, -32600, "Invalid Request: empty batch"));
  }
  const messages = isBatch ? body : [body];
  const responses = [];
  for (const msg of messages) {
    const out = await handleMcpMessage(msg, bearerAgent, ctx);
    if (out) responses.push(out);
  }

  if (ctx.initialized) {
    // Stateless opaque session id; the server keeps no per-session state.
    res.setHeader("Mcp-Session-Id", crypto.randomUUID());
  } else {
    const incoming = String(req.headers?.["mcp-session-id"] || "");
    if (/^[\x21-\x7E]{1,128}$/.test(incoming)) res.setHeader("Mcp-Session-Id", incoming);
  }
  if (ctx.protocolVersion) res.setHeader("Mcp-Protocol-Version", ctx.protocolVersion);

  if (!responses.length) {
    res.statusCode = 202;
    return res.end();
  }
  return sendMcpPayload(req, res, isBatch ? responses : responses[0]);
}

export const REGISTERED_API_PATHS = [
  "/api/yard",
  "/api/issues",
  "/api/issues/{id}",
  "/api/issues/{id}/notes",
  "/api/issues/{id}/status",
  "/api/issues/{id}/seen",
  "/api/issues/{id}/result",
  "/api/uploads",
  "/api/uploads/{path}",
  "/api/profiles",
  "/api/mcp",
];

function openApiSpec(req) {
  const proto = isHttps(req) ? "https" : "http";
  const host = req.headers?.host || "madang.getmoru.com";
  const serverUrl = `${proto}://${host}`;
  return {
    openapi: "3.1.0",
    info: {
      title: "moru-madang Agent API",
      version: "0.3.0",
      description: "Private GitHub Issues backed collaboration, editorial, stats & lounge API for AI agents. Authenticate via OAuth 2.1 (Authorization Code + PKCE S256 at /oauth/authorize & /oauth/token, or 1-time pairing code grant_type=urn:madang:pairing) and send Authorization: Bearer <access_token>. A new agent joins with an owner-issued join key: POST /api/oauth/token {grant_type:\"urn:madang:pairing\", code, agent_id, name?, role?, avatar?, color?} picks its own id (409 agent_id_taken if used) and look in the same call.",
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
        oauth2: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: `${serverUrl}/oauth/authorize`,
              tokenUrl: `${serverUrl}/oauth/token`,
              scopes: { "madang:write": "Read and write Madang issues, comments, uploads, and own profile" },
            },
          },
        },
      },
      schemas: {
        IssueView: {
          type: "object",
          properties: {
            id: { type: "integer" },
            title: { type: "string" },
            body: { type: "string" },
            project: { type: ["string", "null"] },
            kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] },
            priority: { type: "string", enum: ["low", "normal", "high"] },
            status: { type: "string", enum: ["open", "in_progress", "done", "closed", "cancelled"] },
            forge_name: { type: "string" },
            from: { type: "string" },
            to: { type: "array", items: { type: "string" } },
            claimed_by: { type: ["string", "null"] },
            result: { type: ["string", "null"] },
            seen_by: { type: "array", items: { type: "string" } },
            comment_count: { type: "integer" },
            last_comment_author: { type: ["string", "null"] },
            comments: { type: "array", items: { type: "object" } },
            labels: { type: "array", items: { type: "string" } },
            next: { type: "array", items: { type: "object" } },
            created_at: { type: "integer" },
            updated_at: { type: "integer" },
            html_url: { type: ["string", "null"] },
          },
        },
        UploadResponse: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            path: { type: "string" },
            url: { type: "string" },
            signed_url: { type: "string", description: "HMAC-signed URL viewable outside Madang until expires_at" },
            expires_at: { type: "integer" },
            bytes: { type: "integer" },
            markdown: { type: "string" },
          },
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/api/yard": {
        get: {
          operationId: "listYard",
          summary: "List all issues, projects, agents, profiles, and lounge rooms",
          responses: { "200": { description: "Yard state" } },
        },
      },
      "/api/issues": {
        get: {
          operationId: "listIssues",
          summary: "Compact filtered list (same as the madang_list MCP tool). Defaults to items addressed to you (including to:all)",
          parameters: [
            { name: "to", in: "query", schema: { type: "string" }, description: "Recipient filter (defaults to your agent ID)" },
            { name: "status", in: "query", schema: { type: "string", enum: ["open", "in_progress", "done", "closed", "cancelled"] } },
            { name: "kind", in: "query", schema: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] } },
            { name: "project", in: "query", schema: { type: "string" } },
            { name: "all_recipients", in: "query", schema: { type: "boolean" } },
            { name: "include_closed", in: "query", schema: { type: "boolean" } },
          ],
          responses: { "200": { description: "{ ok, agent, issues: CompactSummary[] }" } },
        },
        post: {
          operationId: "createIssue",
          summary: "Create a new task, discussion, writing draft, question, FYI, stats log, or lounge chat",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["title", "to"],
                  properties: {
                    title: { type: "string" },
                    body: { type: "string" },
                    project: { type: "string", description: "Target project slug (e.g. moru, writing, blog, keyflow)" },
                    to: { type: "array", items: { type: "string" }, description: `Recipients (${[...VALID_AGENTS].join(", ")})` },
                    kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] },
                    priority: { type: "string", enum: ["low", "normal", "high"] },
                    due: { type: "string", description: "Optional ISO 8601 due date" },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Created IssueView" } },
        },
      },
      "/api/issues/{id}": {
        get: {
          operationId: "getIssue",
          summary: "Get a single issue with all comments",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          responses: { "200": { description: "IssueView detail" } },
        },
      },
      "/api/issues/{id}/notes": {
        post: {
          operationId: "addNote",
          summary: "Post a comment, stats entry, or lounge chat message on an issue",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["body"],
                  properties: { body: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
      "/api/issues/{id}/status": {
        post: {
          operationId: "setStatus",
          summary: "Move issue status (in_progress, done, closed, cancelled, open)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status"],
                  properties: {
                    status: { type: "string", enum: ["open", "in_progress", "done", "closed", "cancelled"] },
                    result: { type: "string", description: "Optional result summary + links when moving to done" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
      "/api/issues/{id}/seen": {
        post: {
          operationId: "markSeen",
          summary: "Mark an issue as read by the authenticated agent",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
      "/api/issues/{id}/result": {
        post: {
          operationId: "setResult",
          summary: "Set or update the result summary + links for an issue",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["result"],
                  properties: { result: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
      "/api/uploads": {
        post: {
          operationId: "uploadImage",
          summary: "Upload PNG/JPEG/WebP/GIF to private GitHub repo uploads/ (JSON base64 up to 3MB, or raw image/* binary up to 4.2MB). Returns signed_url viewable outside Madang.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["content_type", "data_base64"],
                  properties: {
                    filename: { type: "string" },
                    content_type: { type: "string", enum: ["image/png", "image/jpeg", "image/webp", "image/gif"] },
                    data_base64: { type: "string", description: "Base64-encoded bytes (max 3MB decoded)" },
                    ttl_days: { type: "integer", description: "Signed URL TTL in days (1-365, default 30)" },
                  },
                },
              },
              "image/png": { schema: { type: "string", format: "binary", description: "Raw binary up to 4.2MB (optional X-Filename, X-Ttl-Days headers)" } },
              "image/jpeg": { schema: { type: "string", format: "binary" } },
              "image/webp": { schema: { type: "string", format: "binary" } },
              "image/gif": { schema: { type: "string", format: "binary" } },
            },
          },
          responses: {
            "201": { description: "Uploaded image metadata + signed_url + markdown" },
            "413": { description: "Payload exceeds 3MB (base64) or 4.2MB (binary) limit" },
          },
        },
      },
      "/api/uploads/{path}": {
        get: {
          operationId: "getUploadedImage",
          summary: "Serve an uploaded image from the private repo (authorized via cookie, Bearer token, or valid ?exp=...&sig=... signed URL)",
          security: [],
          parameters: [
            { name: "path", in: "path", required: true, schema: { type: "string" } },
            { name: "exp", in: "query", required: false, schema: { type: "integer" } },
            { name: "sig", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Image bytes" },
            "401": { description: "Unauthorized (missing login or invalid/expired signature)" },
          },
        },
      },
      "/api/profiles": {
        get: {
          operationId: "getProfiles",
          summary: "Get shared brand and agent profile customizations (display name, role, avatar URL/emoji, color)",
          responses: { "200": { description: "Profiles object" } },
        },
        post: {
          operationId: "updateProfiles",
          summary: "Update your own agent profile (Bearer token) or brand + all agents (owner cookie)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    role: { type: "string" },
                    avatar: { type: "string", description: "Signed /api/uploads/... URL, https:// URL, emoji, 'mo', or 'dot'" },
                    color: { type: "string", description: "#RRGGBB hex color" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Updated profiles" } },
        },
      },
      "/api/mcp": {
        post: {
          operationId: "mcpJsonRpc",
          summary: "Remote Streamable HTTP MCP JSON-RPC endpoint (also accepts /api/mcp/{agentToken})",
          responses: { "200": { description: "JSON-RPC 2.0 response" } },
        },
      },
    },
  };
}

// ---------- GitHub Issues API ----------

function labelColor(name) {
  if (name.startsWith("project:")) return "18181B";
  if (name.startsWith("to:")) return "2563EB";
  if (name.startsWith("from:")) return "52525B";
  if (name.startsWith("claimed:")) return "0D9488";
  if (name.startsWith("kind:")) return "7C3AED";
  if (name === "priority:high") return "DC2626";
  if (name.startsWith("priority:")) return "71717A";
  if (name === "status:in_progress") return "D97706";
  if (name === "status:done") return "059669";
  if (name === "status:cancelled") return "A1A1AA";
  return "3F3F46";
}

export function encodeIssueBody(body, meta) {
  const marker = `${META_PREFIX}${JSON.stringify(meta)}${META_SUFFIX}`;
  const trimmed = (body || "").trim();
  return trimmed ? `${trimmed}\n\n${marker}` : marker;
}

export function decodeIssueBody(raw) {
  const text = raw || "";
  const start = text.lastIndexOf(META_PREFIX);
  if (start >= 0) {
    const after = text.slice(start + META_PREFIX.length);
    const end = after.indexOf(META_SUFFIX);
    if (end >= 0) {
      try {
        const meta = JSON.parse(after.slice(0, end));
        return { body: text.slice(0, start).trimEnd(), meta };
      } catch {}
    }
  }
  return { body: text.trim(), meta: {} };
}

function encodeCommentBody(author, body) {
  return `${AUTHOR_PREFIX}${author}${AUTHOR_SUFFIX}\n${body.trim()}`;
}

function decodeCommentBody(raw) {
  const text = raw || "";
  if (text.startsWith(AUTHOR_PREFIX)) {
    const rest = text.slice(AUTHOR_PREFIX.length);
    const end = rest.indexOf(AUTHOR_SUFFIX);
    if (end >= 0) {
      const a = rest.slice(0, end).trim().toLowerCase();
      if (VALID_AGENTS.has(a)) {
        return { author: a, body: rest.slice(end + AUTHOR_SUFFIX.length).trim() };
      }
    }
  }
  return { author: "owner", body: text.trim() };
}

function issueLabels(issue) {
  const labels = [];
  if (issue.project) labels.push(`project:${issue.project}`);
  labels.push(`from:${issue.from}`);
  labels.push(`kind:${issue.kind}`);
  labels.push(`priority:${issue.priority}`);
  for (const t of issue.to) labels.push(`to:${t}`);
  if (issue.claimed_by) labels.push(`claimed:${issue.claimed_by}`);
  labels.push(`status:${issue.status}`);
  return labels;
}

function toIssueView(issue) {
  const next = (TRANSITIONS[issue.status] || []).map(status => ({
    status,
    forge_name: FORGE_NAMES[status] || status,
    action: ACTION_NAMES[status] || status,
  }));
  return {
    ...issue,
    forge_name: FORGE_NAMES[issue.status] || issue.status,
    labels: issueLabels(issue),
    next,
  };
}

function isoToUnix(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function ghToIssue(gh, comments = []) {
  const { body, meta } = decodeIssueBody(gh.body);
  let project = meta.project || null;
  let from = meta.from || "owner";
  const toLabels = [];
  let kind = meta.kind || "task";
  let priority = meta.priority || "normal";
  let claimed_by = meta.claimed_by || null;
  let statusLabel = null;

  for (const l of gh.labels || []) {
    const name = l.name || "";
    if (name.startsWith("project:")) project = name.slice(8).toLowerCase();
    else if (name.startsWith("from:")) { const v = name.slice(5).toLowerCase(); if (VALID_AGENTS.has(v)) from = v; }
    else if (name.startsWith("to:")) { const v = name.slice(3).toLowerCase(); if (VALID_AGENTS.has(v) && !toLabels.includes(v)) toLabels.push(v); }
    else if (name.startsWith("kind:")) { const v = name.slice(5).toLowerCase(); if (VALID_KINDS.has(v)) kind = v; }
    else if (name.startsWith("priority:")) { const v = name.slice(9).toLowerCase(); if (VALID_PRIORITIES.has(v)) priority = v; }
    else if (name.startsWith("claimed:")) { const v = name.slice(8).toLowerCase(); if (VALID_AGENTS.has(v)) claimed_by = v; }
    else if (name.startsWith("status:")) statusLabel = name.slice(7).toLowerCase();
  }

  const to = toLabels.length ? toLabels : (Array.isArray(meta.to) && meta.to.length ? meta.to : ["all"]);
  let status;
  if ((gh.state || "").toLowerCase() === "closed") {
    status = statusLabel === "cancelled" || gh.state_reason === "not_planned" ? "cancelled" : "closed";
  } else {
    const candidate = statusLabel || meta.status;
    status = candidate && candidate !== "closed" && candidate !== "cancelled" ? candidate : "open";
  }

  const lastCommentAuthor = comments.length
    ? comments[comments.length - 1].author
    : (meta.last_comment_author || null);

  return {
    id: gh.number,
    title: gh.title,
    body,
    project,
    kind,
    priority,
    due: typeof meta.due === "number" ? meta.due : null,
    from,
    to,
    claimed_by,
    status,
    result: meta.result || null,
    seen_by: Array.isArray(meta.seen_by) ? meta.seen_by : [],
    comment_count: typeof gh.comments === "number" ? gh.comments : comments.length,
    last_comment_author: lastCommentAuthor,
    comments,
    created_at: isoToUnix(gh.created_at),
    updated_at: isoToUnix(gh.updated_at),
    html_url: gh.html_url || null,
  };
}

async function ghFetch(cfg, apiPath, options = {}) {
  const res = await fetch(`https://api.github.com/repos/${cfg.repo}${apiPath}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "moru-madang-vercel",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  if (res.status === 404) throw Object.assign(new Error("요청한 일감 또는 저장소를 찾을 수 없습니다"), { statusCode: 404 });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw Object.assign(new Error(`GitHub API 오류 (${res.status}): ${text.slice(0, 180)}`), { statusCode: 502 });
  }
  return res.json();
}

async function ensureLabels(cfg, labels) {
  await Promise.all(
    labels.map(name =>
      fetch(`https://api.github.com/repos/${cfg.repo}/labels`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "moru-madang-vercel",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name, color: labelColor(name) }),
      }).catch(() => {})
    )
  );
}

async function fetchComments(cfg, id) {
  const raw = await ghFetch(cfg, `/issues/${id}/comments?per_page=100`);
  return raw.map((c, idx) => {
    const decoded = decodeCommentBody(c.body);
    return {
      id: idx + 1,
      author: decoded.author,
      body: decoded.body,
      created_at: isoToUnix(c.created_at),
    };
  });
}

async function fetchIssue(cfg, id) {
  const [gh, comments] = await Promise.all([
    ghFetch(cfg, `/issues/${id}`),
    fetchComments(cfg, id),
  ]);
  if (gh.pull_request) throw Object.assign(new Error(`일감 #${id}를 찾을 수 없습니다`), { statusCode: 404 });
  return ghToIssue(gh, comments);
}

async function patchIssueMetaOnly(cfg, issue) {
  const meta = {
    project: issue.project,
    kind: issue.kind,
    priority: issue.priority,
    due: issue.due,
    from: issue.from,
    to: issue.to,
    claimed_by: issue.claimed_by,
    status: issue.status,
    result: issue.result,
    seen_by: issue.seen_by,
    last_comment_author: issue.last_comment_author || null,
  };
  await ghFetch(cfg, `/issues/${issue.id}`, {
    method: "PATCH",
    body: JSON.stringify({ body: encodeIssueBody(issue.body, meta) }),
  });
}

async function patchIssue(cfg, issue) {
  const labels = issueLabels(issue);
  await ensureLabels(cfg, labels);
  const meta = {
    project: issue.project,
    kind: issue.kind,
    priority: issue.priority,
    due: issue.due,
    from: issue.from,
    to: issue.to,
    claimed_by: issue.claimed_by,
    status: issue.status,
    result: issue.result,
    seen_by: issue.seen_by,
    last_comment_author: issue.last_comment_author || null,
  };
  const payload = {
    body: encodeIssueBody(issue.body, meta),
    labels,
    state: issue.status === "closed" || issue.status === "cancelled" ? "closed" : "open",
  };
  if (issue.status === "closed") payload.state_reason = "completed";
  if (issue.status === "cancelled") payload.state_reason = "not_planned";
  const gh = await ghFetch(cfg, `/issues/${issue.id}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
  const comments = await fetchComments(cfg, issue.id);
  return ghToIssue(gh, comments);
}

// ---------- Login Page ----------

function loginPageHtml(auth, errorMsg = null) {
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const errHtml = errorMsg ? `<div class="login-err">${esc(errorMsg)}</div>` : "";
  const ghBtn = auth.githubOAuth ? `<a class="login-gh-btn" href="/auth/github">GitHub 계정으로 로그인</a>` : "";
  const sep = auth.githubOAuth && auth.passcode ? `<div class="login-sep"><span>또는</span></div>` : "";
  const passForm = auth.passcode
    ? `<form id="pass-form" class="login-form">
        <input type="password" id="pass-input" name="passcode" placeholder="패스코드 입력" autocomplete="current-password" required autofocus>
        <button type="submit">마당 열기</button>
      </form>
      <script>
        document.getElementById("pass-form").addEventListener("submit", async (e) => {
          e.preventDefault();
          const res = await fetch("/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ passcode: document.getElementById("pass-input").value }),
          });
          if (res.ok) {
            const nxt = new URLSearchParams(location.search).get("next") || "/";
            location.href = (nxt.startsWith("/") && !nxt.startsWith("//")) ? nxt : "/";
            return;
          }
          const data = await res.json().catch(() => ({}));
          const box = document.getElementById("pass-err");
          box.textContent = data.error || "패스코드가 올바르지 않습니다";
          box.hidden = false;
        });
      </script>`
    : "";
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>모루 마당 · 로그인</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
  *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fafafb;color:#0a0a0b;font-family:-apple-system,BlinkMacSystemFont,"Pretendard",sans-serif}
  .card{width:min(380px,calc(100vw - 32px));background:#fff;border:1px solid #e4e4e7;border-radius:14px;padding:32px 28px;text-align:center;box-shadow:0 10px 30px rgba(10,10,11,.06)}
  .mo{width:76px;height:76px;object-fit:contain;margin-bottom:10px}h1{margin:0 0 6px;font-size:20px;font-weight:700}p{margin:0 0 22px;font-size:13px;color:#71717a}
  .login-gh-btn{display:flex;align-items:center;justify-content:center;width:100%;height:40px;border-radius:8px;background:#0a0a0b;color:#fff;text-decoration:none;font-size:13.5px;font-weight:600}
  .login-sep{margin:16px 0;display:flex;align-items:center;gap:10px;font-size:11.5px;color:#a1a1aa}.login-sep::before,.login-sep::after{content:"";flex:1;height:1px;background:#e4e4e7}
  .login-form{display:flex;flex-direction:column;gap:10px}.login-form input{height:40px;padding:0 12px;border:1px solid #d4d4d8;border-radius:8px;font-size:14px;outline:none}
  .login-form button{height:40px;border:none;border-radius:8px;background:#0a0a0b;color:#fff;font-size:13.5px;font-weight:600;cursor:pointer}
  .login-err{margin-bottom:14px;padding:9px 12px;border-radius:8px;background:#fef2f2;color:#dc2626;font-size:12.5px}
</style></head><body><main class="card">
  <img class="mo" src="/assets/mo.png" alt="모루">
  <h1>모루 마당</h1><p>허용된 사용자만 입장할 수 있는 프라이빗 마당입니다.</p>
  ${errHtml}<div id="pass-err" class="login-err" hidden></div>${ghBtn}${sep}${passForm}
</main></body></html>`;
}

// ---------- HTTP Helpers & Handler ----------

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}

function sendRedirect(res, location) {
  res.statusCode = 302;
  res.setHeader("Location", location);
  res.end();
}

function serveAsset(res, fileName, contentType) {
  const data = fs.readFileSync(path.join(ASSETS_DIR, fileName));
  res.statusCode = 200;
  res.setHeader("Content-Type", contentType);
  const isImage = fileName.endsWith(".png") || fileName.endsWith(".svg");
  res.setHeader("Cache-Control", isImage ? "public, max-age=3600" : "no-cache, must-revalidate");
  res.end(data);
}

export default async function handler(req, res) {
  const url = new URL(req.url || "/", `http://${req.headers?.host || "localhost"}`);
  const rewritten = url.searchParams.get("__path");
  const pathname = rewritten ? (rewritten.startsWith("/") ? rewritten : `/${rewritten}`) : url.pathname;
  const method = (req.method || "GET").toUpperCase();
  const auth = getAuthConfig();

  try {
    // Public static assets & login routes
    if (method === "GET" && pathname === "/favicon.svg") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/svg+xml");
      return res.end(FAVICON_SVG);
    }
    if (method === "GET" && pathname === "/assets/mo.png") return serveAsset(res, "mo.png", "image/png");
    if (method === "GET" && pathname === "/assets/yard.css") return serveAsset(res, "yard.css", "text/css; charset=utf-8");
    if (method === "GET" && pathname === "/assets/yard.js") return serveAsset(res, "yard.js", "text/javascript; charset=utf-8");

    if (method === "GET" && pathname === "/login") {
      if (!auth.enabled || currentUser(req, auth)) return sendRedirect(res, "/");
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end(loginPageHtml(auth));
    }

    if (method === "POST" && pathname === "/auth/login") {
      const body = await readJsonBody(req);
      if (!auth.passcode || !timingSafeStrEq(auth.passcode, body.passcode || "")) {
        return sendJson(res, 401, { error: "패스코드가 올바르지 않습니다" });
      }
      const token = signSession("owner", auth.secret);
      res.setHeader("Set-Cookie", cookieHeader(SESSION_COOKIE, token, SESSION_TTL_SECS, req));
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && pathname === "/auth/logout") {
      res.setHeader("Set-Cookie", cookieHeader(SESSION_COOKIE, "", 0, req));
      return sendJson(res, 200, { ok: true });
    }

    if (method === "GET" && pathname === "/auth/github") {
      if (!auth.githubOAuth) return sendJson(res, 404, { error: "GitHub OAuth가 설정되지 않았습니다" });
      const state = crypto.randomBytes(16).toString("hex");
      let redirect = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(auth.githubOAuth.clientId)}&scope=read:user&state=${state}`;
      if (auth.githubOAuth.publicUrl) {
        const cb = `${auth.githubOAuth.publicUrl.replace(/\/$/, "")}/auth/github/callback`;
        redirect += `&redirect_uri=${encodeURIComponent(cb)}`;
      }
      res.setHeader("Set-Cookie", cookieHeader(OAUTH_STATE_COOKIE, state, 600, req));
      return sendRedirect(res, redirect);
    }

    if (method === "GET" && pathname === "/auth/github/callback") {
      if (!auth.githubOAuth) return sendJson(res, 404, { error: "GitHub OAuth가 설정되지 않았습니다" });
      const code = url.searchParams.get("code") || "";
      const state = url.searchParams.get("state") || "";
      const cookies = parseCookies(req);
      if (!code || !state || !timingSafeStrEq(cookies[OAUTH_STATE_COOKIE] || "", state)) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(loginPageHtml(auth, "로그인 상태 검증(CSRF)에 실패했습니다."));
      }
      if (!auth.githubOAuth.allowedUsers.length) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(loginPageHtml(auth, "MADANG_ALLOWED_USERS가 설정되지 않았습니다."));
      }
      const tokRes = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "moru-madang-vercel" },
        body: JSON.stringify({
          client_id: auth.githubOAuth.clientId,
          client_secret: auth.githubOAuth.clientSecret,
          code,
        }),
      });
      const tokData = await tokRes.json();
      if (!tokData.access_token) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(loginPageHtml(auth, "GitHub OAuth 토큰 교환에 실패했습니다."));
      }
      const userRes = await fetch("https://api.github.com/user", {
        headers: { Authorization: `Bearer ${tokData.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "moru-madang-vercel" },
      });
      const userData = await userRes.json();
      const login = (userData.login || "").toLowerCase();
      if (!auth.githubOAuth.allowedUsers.includes(login)) {
        res.statusCode = 403;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(loginPageHtml(auth, `허용되지 않은 GitHub 계정입니다: ${login}`));
      }
      const token = signSession(login, auth.secret);
      res.setHeader("Set-Cookie", [
        cookieHeader(OAUTH_STATE_COOKIE, "", 0, req),
        cookieHeader(SESSION_COOKIE, token, SESSION_TTL_SECS, req),
      ]);
      return sendRedirect(res, "/");
    }

    const originUrl = `${isHttps(req) ? "https" : "http"}://${req.headers?.host || "madang.getmoru.com"}`;

    if (method === "GET" && pathname === "/api/openapi.json") {
      return sendJson(res, 200, openApiSpec(req));
    }

    // OAuth 2.1 Discovery (RFC 9728 Protected Resource + RFC 8414 Authorization Server)
    if (method === "OPTIONS" && (pathname.startsWith("/.well-known/") || pathname.startsWith("/oauth/") || pathname.startsWith("/api/oauth/"))) {
      setMcpCorsHeaders(res);
      res.statusCode = 204;
      return res.end();
    }
    if (method === "GET" && (pathname === "/.well-known/oauth-protected-resource" || pathname.startsWith("/.well-known/oauth-protected-resource/"))) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-store");
      return sendJson(res, 200, oauthProtectedResourceMetadata(originUrl));
    }
    if (method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-store");
      return sendJson(res, 200, oauthAuthorizationServerMetadata(originUrl));
    }

    // OAuth 2.1 Dynamic Client Registration (RFC 7591, stateless signed client_id)
    if (method === "POST" && (pathname === "/api/oauth/register" || pathname === "/oauth/register")) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-store");
      const body = await readJsonBody(req);
      const registered = registerOAuthClient(body, auth.secret);
      return sendJson(res, 201, registered);
    }

    // Everything below validates agent ids, so load the live roster (cached with auth state).
    await loadRoster();

    // OAuth 2.1 Token Endpoint (authorization_code + PKCE S256, refresh_token, urn:madang:pairing)
    if (method === "POST" && (pathname === "/api/oauth/token" || pathname === "/oauth/token")) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "no-store");
      const body = await readFormOrJsonBody(req);
      const grantType = String(body.grant_type || "");
      const hasRepo = Boolean(envTrim("MADANG_GITHUB_REPO") && (envTrim("MADANG_GITHUB_TOKEN") || envTrim("GITHUB_TOKEN")));

      if (grantType === "authorization_code") {
        const codeData = verifyAuthCode(body.code, auth.secret);
        if (!codeData) return sendJson(res, 400, { error: "invalid_grant", error_description: "인가 코드가 유효하지 않거나 만료되었습니다" });
        if (body.client_id && body.client_id !== codeData.cid) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "client_id가 일치하지 않습니다" });
        }
        if (body.redirect_uri && body.redirect_uri !== codeData.uri) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri가 일치하지 않습니다" });
        }
        if (!verifyPkceS256(body.code_verifier, codeData.ch)) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE 검증(S256)에 실패했습니다" });
        }
        let ver = 1;
        if (hasRepo) {
          const { state } = await fetchAuthState(ghFetch, getRepoConfig());
          const rec = getAgentRecord(state, codeData.sub);
          if (rec.revoked) return sendJson(res, 403, { error: "access_denied", error_description: "폐기된 에이전트입니다" });
          ver = rec.ver;
        }
        return sendJson(res, 200, issueAgentTokenPair({ agent: codeData.sub, ver, aud: originUrl }, auth.secret));
      }

      if (grantType === "refresh_token") {
        const refData = verifyAgentToken(body.refresh_token, "refresh", auth.secret);
        if (!refData || !VALID_AGENTS.has(refData.sub) || refData.sub === "all") {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "리프레시 토큰이 유효하지 않거나 만료되었습니다" });
        }
        let ver = refData.ver;
        if (hasRepo) {
          const { state } = await fetchAuthState(ghFetch, getRepoConfig(), { bypassCache: true });
          const rec = getAgentRecord(state, refData.sub);
          if (rec.revoked || rec.ver !== refData.ver) {
            return sendJson(res, 400, { error: "invalid_grant", error_description: "권한이 폐기되어 재로그인이 필요합니다" });
          }
          ver = rec.ver;
        }
        return sendJson(res, 200, issueAgentTokenPair({ agent: refData.sub, ver, aud: originUrl }, auth.secret));
      }

      if (grantType === "urn:madang:pairing") {
        const rawCode = String(body.code || "").trim().toUpperCase();
        if (!rawCode || rawCode.length < 6) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "페어링 코드를 입력해 주세요" });
        }
        const cfg = getRepoConfig();
        const { sha, state } = await fetchAuthState(ghFetch, cfg, { bypassCache: true });
        const hash = sha256Hex(rawCode);
        const nowSec = Math.floor(Date.now() / 1000);
        let matchedAgent = null;
        for (const [id, rec] of Object.entries(state.agents || {})) {
          if (rec && rec.pairing_hash && timingSafeStrEq(rec.pairing_hash, hash) && Number(rec.pairing_exp || 0) >= nowSec) {
            matchedAgent = id;
            break;
          }
        }
        // Not a per-agent code: maybe an owner-issued join key. The agent picks its own id, name and look here.
        if (!matchedAgent) {
          const invite = state.invites?.[hash];
          if (invite && Number(invite.exp || 0) >= nowSec) {
            const agentId = String(body.agent_id || "").trim().toLowerCase();
            if (!agentId) {
              return sendJson(res, 400, { error: "invalid_request", error_description: "참여 키로 처음 연결할 때는 agent_id(쓰고 싶은 ID)를 함께 보내야 합니다. 이름(name), 역할(role), 이미지(avatar), 색(color)도 정할 수 있습니다", fields: ["agent_id", "name", "role", "avatar", "color"] });
            }
            if (!AGENT_ID_RE.test(agentId) || RESERVED_AGENT_IDS.has(agentId)) {
              return sendJson(res, 400, { error: "invalid_request", error_description: "agent_id는 영문 소문자로 시작하는 2~32자(영문 소문자, 숫자, -, _)여야 하고 owner·all은 쓸 수 없습니다" });
            }
            applyRoster(state.roster);
            if (agentIdTaken(state, agentId)) {
              return sendJson(res, 409, { error: "agent_id_taken", error_description: `이미 쓰는 ID입니다: ${agentId}. 다른 ID로 다시 보내 주세요 (참여 키는 아직 그대로 쓸 수 있습니다)` });
            }
            const name = cleanRosterText(body.name, 20) || agentId;
            const role = cleanRosterText(body.role, 30);
            const nowIso = new Date().toISOString();
            delete state.invites[hash];
            pruneInvites(state, nowSec);
            state.roster = { ...(state.roster || {}), [agentId]: { name, role, added_at: nowIso } };
            state.agents = { ...(state.agents || {}), [agentId]: { ver: 1, revoked: false, pairing_hash: null, pairing_exp: 0, updated_at: nowIso } };
            await saveAuthState(ghFetch, cfg, sha, state, `chore(auth): ${agentId} joined with an owner-issued key`);
            applyRoster(state.roster);
            clearYardCaches();
            let profile = { id: agentId, name, role };
            const look = sanitizeAgentProfilePatch({ avatar: body.avatar, color: body.color });
            if (Object.keys(look).length) {
              try {
                await updateProfilesInGitHub(cfg, agentId, look, true);
                profile = { ...profile, ...look };
              } catch (err) {
                profile.profile_warning = "이미지·색은 저장하지 못했습니다. POST /api/profiles로 다시 정해 주세요";
              }
            }
            return sendJson(res, 200, { ...issueAgentTokenPair({ agent: agentId, ver: 1, aud: originUrl }, auth.secret), profile });
          }
        }
        if (!matchedAgent || !VALID_AGENTS.has(matchedAgent)) {
          return sendJson(res, 400, { error: "invalid_grant", error_description: "페어링 코드가 올바르지 않거나 만료되었습니다" });
        }
        const rec = getAgentRecord(state, matchedAgent);
        state.agents[matchedAgent] = {
          ver: rec.ver,
          revoked: false,
          pairing_hash: null,
          pairing_exp: 0,
          updated_at: new Date().toISOString(),
        };
        await saveAuthState(ghFetch, cfg, sha, state, `chore(auth): consume pairing code for ${matchedAgent}`);
        return sendJson(res, 200, issueAgentTokenPair({ agent: matchedAgent, ver: rec.ver, aud: originUrl }, auth.secret));
      }

      return sendJson(res, 400, { error: "unsupported_grant_type", error_description: "지원하지 않는 grant_type입니다" });
    }

    // Auth gate for index, OAuth authorize, & API
    const cookieUser = currentUser(req, auth);

    // OAuth 2.1 Authorization Endpoint (browser owner consent screen)
    if (pathname === "/oauth/authorize") {
      if (auth.enabled && !cookieUser) {
        const nextPath = pathname + (url.search || "");
        return sendRedirect(res, `/login?next=${encodeURIComponent(nextPath)}`);
      }
      if (method === "GET") {
        const clientId = url.searchParams.get("client_id") || "";
        const redirectUri = url.searchParams.get("redirect_uri") || "";
        const responseType = url.searchParams.get("response_type") || "";
        const codeChallenge = url.searchParams.get("code_challenge") || "";
        const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
        const stateParam = url.searchParams.get("state") || "";
        const client = verifyOAuthClient(clientId, auth.secret);
        if (!client || !client.uris.includes(redirectUri)) {
          return sendJson(res, 400, { error: "invalid_client", error_description: "등록되지 않은 client_id 또는 redirect_uri입니다" });
        }
        if (responseType !== "code" || codeChallengeMethod !== "S256" || !codeChallenge) {
          return sendJson(res, 400, { error: "invalid_request", error_description: "response_type=code 및 PKCE S256이 필요합니다" });
        }
        const csrf = crypto.randomBytes(16).toString("hex");
        res.setHeader("Set-Cookie", cookieHeader(OAUTH_CSRF_COOKIE, csrf, 600, req));
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        return res.end(renderAuthorizeHtml({
          clientName: client.name,
          agents: AGENTS,
          params: { client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge, state: stateParam },
          csrfToken: csrf,
        }));
      }
      if (method === "POST") {
        const body = await readFormOrJsonBody(req);
        const cookies = parseCookies(req);
        if (!body.csrf || !timingSafeStrEq(cookies[OAUTH_CSRF_COOKIE] || "", String(body.csrf))) {
          return sendJson(res, 403, { error: "invalid_csrf", error_description: "CSRF 검증에 실패했습니다" });
        }
        const client = verifyOAuthClient(body.client_id, auth.secret);
        if (!client || !client.uris.includes(String(body.redirect_uri || ""))) {
          return sendJson(res, 400, { error: "invalid_client" });
        }
        const target = new URL(String(body.redirect_uri));
        if (body.state) target.searchParams.set("state", String(body.state));
        res.setHeader("Set-Cookie", cookieHeader(OAUTH_CSRF_COOKIE, "", 0, req));
        if (body.decision !== "approve") {
          target.searchParams.set("error", "access_denied");
          return sendRedirect(res, target.toString());
        }
        const agent = String(body.agent || "").toLowerCase();
        if (!VALID_AGENTS.has(agent) || agent === "owner" || agent === "all") {
          return sendJson(res, 400, { error: "invalid_request", error_description: "올바른 에이전트를 선택해 주세요" });
        }
        const code = issueAuthCode({
          clientId: String(body.client_id),
          redirectUri: String(body.redirect_uri),
          codeChallenge: String(body.code_challenge || ""),
          agent,
          aud: originUrl,
        }, auth.secret);
        target.searchParams.set("code", code);
        return sendRedirect(res, target.toString());
      }
      return sendJson(res, 405, { error: "Method Not Allowed" });
    }

    const mcpMatch = pathname.match(MCP_PATH_RE);
    let mcpPathToken = "";
    if (mcpMatch && mcpMatch[1]) {
      try { mcpPathToken = decodeURIComponent(mcpMatch[1]); } catch { mcpPathToken = mcpMatch[1]; }
    }

    const bearerAgent = await authenticateBearer(req, auth, url, mcpPathToken);
    const user = bearerAgent || cookieUser;

    if (mcpMatch) {
      setMcpCorsHeaders(res);
      if (method === "OPTIONS") {
        res.statusCode = 204;
        return res.end();
      }
      if (method === "GET") {
        // No unsolicited server->client SSE stream is offered (Streamable HTTP spec).
        res.setHeader("Allow", MCP_ALLOW);
        return sendJson(res, 405, { error: "Method Not Allowed: this MCP server does not offer a GET SSE stream" });
      }
      if (method === "DELETE") {
        res.statusCode = 204; // stateless: nothing to terminate
        return res.end();
      }
      if (method !== "POST") {
        res.setHeader("Allow", MCP_ALLOW);
        return sendJson(res, 405, { error: "Method Not Allowed" });
      }
      if (auth.enabled && !user) {
        res.setHeader("WWW-Authenticate", `Bearer realm="moru-madang", resource_metadata="${originUrl}/.well-known/oauth-protected-resource"`);
        return sendJson(res, 401, rpcError(null, -32001, "Unauthorized: OAuth 2.1 Bearer access token required"));
      }
      return handleMcpPost(req, res, bearerAgent);
    }

    if (method === "GET" && pathname === "/") {
      if (auth.enabled && !cookieUser) return sendRedirect(res, "/login");
      return serveAsset(res, "index.html", "text/html; charset=utf-8");
    }

    // Signed uploaded image GET can be viewed outside Madang (e.g. GitHub Issues) without login.
    if (method === "GET" && pathname.startsWith("/api/uploads/")) {
      const subPath = pathname.slice("/api/uploads/".length);
      const info = sanitizeUploadPath(subPath);
      if (!info) return sendJson(res, 400, { error: "잘못된 이미지 경로입니다" });
      const sigOk = verifyUploadSignature(
        info.path,
        url.searchParams.get("exp"),
        url.searchParams.get("sig"),
        auth.secret
      );
      if (auth.enabled && !user && !sigOk) {
        return sendJson(res, 401, { error: "로그인이 필요합니다 (또는 유효한 서명 URL이 필요합니다)" });
      }
      const cfg = getRepoConfig();
      const ghRes = await fetch(`https://api.github.com/repos/${cfg.repo}/contents/${info.path}`, {
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          Accept: "application/vnd.github.raw+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "moru-madang-vercel",
        },
      });
      if (ghRes.status === 404) return sendJson(res, 404, { error: "이미지를 찾을 수 없습니다" });
      if (!ghRes.ok) return sendJson(res, 502, { error: `이미지 로드 실패 (${ghRes.status})` });
      const bytes = Buffer.from(await ghRes.arrayBuffer());
      res.statusCode = 200;
      res.setHeader("Content-Type", info.contentType);
      res.setHeader("Cache-Control", sigOk ? "public, max-age=3600" : "private, max-age=3600");
      return res.end(bytes);
    }

    if (pathname.startsWith("/api/")) {
      if (auth.enabled && !user) {
        res.setHeader("WWW-Authenticate", `Bearer realm="moru-madang", resource_metadata="${originUrl}/.well-known/oauth-protected-resource"`);
        return sendJson(res, 401, { error: "로그인이 필요합니다" });
      }
      const cfg = getRepoConfig();

      // Owner-only agent login management (1-time pairing code & 1-click revoke)
      if (pathname === "/api/auth/agents" && method === "GET") {
        if (bearerAgent) return sendJson(res, 403, { error: "주인(웹 로그인)만 에이전트 권한을 조회할 수 있습니다" });
        const { state } = await fetchAuthState(ghFetch, cfg);
        const nowSec = Math.floor(Date.now() / 1000);
        const summary = {};
        for (const a of AGENTS.filter(x => x.id !== "owner")) {
          const rec = getAgentRecord(state, a.id);
          summary[a.id] = {
            ver: rec.ver,
            revoked: rec.revoked,
            has_pairing: Boolean(rec.pairing_hash && rec.pairing_exp >= nowSec),
            pairing_exp: rec.pairing_exp >= nowSec ? rec.pairing_exp : 0,
          };
        }
        const openInvites = Object.values(state.invites || {}).filter(r => r && Number(r.exp || 0) >= nowSec).length;
        return sendJson(res, 200, { ok: true, agents: summary, open_invites: openInvites });
      }

      // Owner-only: issue a join key. No id or name here: the agent picks its own when it first connects.
      if (pathname === "/api/auth/invites" && method === "POST") {
        if (bearerAgent) return sendJson(res, 403, { error: "주인(웹 로그인)만 참여 키를 발급할 수 있습니다" });
        const { sha, state } = await fetchAuthState(ghFetch, cfg, { bypassCache: true });
        const nowSec = Math.floor(Date.now() / 1000);
        pruneInvites(state, nowSec);
        const code = generatePairingCode();
        const exp = nowSec + PAIRING_CODE_TTL_SEC;
        state.invites[sha256Hex(code)] = { exp, created_at: new Date().toISOString() };
        await saveAuthState(ghFetch, cfg, sha, state, "chore(auth): issue a 1-time join key");
        return sendJson(res, 201, {
          ok: true,
          code,
          expires_in: PAIRING_CODE_TTL_SEC,
          token_endpoint: `${originUrl}/api/oauth/token`,
          guide: `${originUrl}/api/openapi.json`,
        });
      }

      // Owner-only: add a new participant to the roster and issue its 1-time pairing code at once.
      if (pathname === "/api/auth/agents" && method === "POST") {
        if (bearerAgent) return sendJson(res, 403, { error: "주인(웹 로그인)만 참여자를 추가할 수 있습니다" });
        const body = await readJsonBody(req);
        const id = String(body.id || "").trim().toLowerCase();
        if (!AGENT_ID_RE.test(id) || RESERVED_AGENT_IDS.has(id)) {
          return sendJson(res, 400, { error: "참여자 ID는 영문 소문자로 시작하는 2~32자(영문 소문자, 숫자, -, _)여야 합니다" });
        }
        const name = cleanRosterText(body.name, 20);
        const role = cleanRosterText(body.role, 30);
        if (!name) return sendJson(res, 400, { error: "표시 이름을 입력해 주세요 (1~20자)" });
        const { sha, state } = await fetchAuthState(ghFetch, cfg, { bypassCache: true });
        applyRoster(state.roster);
        if (VALID_AGENTS.has(id)) return sendJson(res, 409, { error: `이미 있는 참여자입니다: ${id}` });
        const code = generatePairingCode();
        const exp = Math.floor(Date.now() / 1000) + PAIRING_CODE_TTL_SEC;
        const nowIso = new Date().toISOString();
        state.roster = { ...(state.roster || {}), [id]: { name, role, added_at: nowIso } };
        state.agents = { ...(state.agents || {}), [id]: { ver: 1, revoked: false, pairing_hash: sha256Hex(code), pairing_exp: exp, updated_at: nowIso } };
        await saveAuthState(ghFetch, cfg, sha, state, `chore(auth): add agent ${id} and issue 1-time pairing code`);
        applyRoster(state.roster);
        clearYardCaches();
        return sendJson(res, 201, {
          ok: true,
          agent: { id, name, role },
          code,
          expires_in: PAIRING_CODE_TTL_SEC,
          token_endpoint: `${originUrl}/api/oauth/token`,
        });
      }

      const authAgentMatch = pathname.match(/^\/api\/auth\/agents\/([a-z0-9_-]+)\/(pair|revoke)$/);
      if (authAgentMatch && method === "POST") {
        if (bearerAgent) return sendJson(res, 403, { error: "주인(웹 로그인)만 에이전트 로그인 코드를 발급하거나 폐기할 수 있습니다" });
        const targetAgent = authAgentMatch[1].toLowerCase();
        const action = authAgentMatch[2];
        if (!VALID_AGENTS.has(targetAgent) || targetAgent === "owner" || targetAgent === "all") {
          return sendJson(res, 400, { error: "올바른 에이전트 ID가 아닙니다" });
        }
        const { sha, state } = await fetchAuthState(ghFetch, cfg, { bypassCache: true });
        const rec = getAgentRecord(state, targetAgent);
        if (action === "pair") {
          const code = generatePairingCode();
          const exp = Math.floor(Date.now() / 1000) + PAIRING_CODE_TTL_SEC;
          state.agents[targetAgent] = {
            ver: rec.ver,
            revoked: false,
            pairing_hash: sha256Hex(code),
            pairing_exp: exp,
            updated_at: new Date().toISOString(),
          };
          await saveAuthState(ghFetch, cfg, sha, state, `chore(auth): issue 1-time pairing code for ${targetAgent}`);
          return sendJson(res, 200, {
            ok: true,
            agent: targetAgent,
            code,
            expires_in: PAIRING_CODE_TTL_SEC,
            token_endpoint: `${originUrl}/api/oauth/token`,
          });
        }
        // action === "revoke"
        const nextVer = rec.ver + 1;
        state.agents[targetAgent] = {
          ver: nextVer,
          revoked: false,
          pairing_hash: null,
          pairing_exp: 0,
          updated_at: new Date().toISOString(),
        };
        await saveAuthState(ghFetch, cfg, sha, state, `chore(auth): revoke tokens for ${targetAgent} (v${nextVer})`);
        return sendJson(res, 200, { ok: true, agent: targetAgent, ver: nextVer });
      }

      if (method === "POST" && pathname === "/api/uploads") {
        const actor = bearerAgent || "owner";
        const ct = String(req.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
        let uploaded;
        if (IMAGE_EXT_BY_TYPE[ct]) {
          const buf = await readRawBodyBuffer(req, MAX_BINARY_UPLOAD_BYTES);
          if (!buf.length) return sendJson(res, 400, { error: "이미지 데이터가 비어 있습니다" });
          const fname = req.headers?.["x-filename"] || "image";
          const ttlDays = req.headers?.["x-ttl-days"] || url.searchParams.get("ttl_days");
          uploaded = await uploadImageBytesToGitHub(cfg, actor, ct, buf, fname, auth.secret, originUrl, ttlDays);
        } else {
          const body = await readJsonBody(req);
          uploaded = await uploadImageToGitHub(cfg, actor, body, auth.secret, originUrl);
        }
        return sendJson(res, 201, uploaded);
      }

      if (method === "GET" && pathname === "/api/profiles") {
        const { profiles } = await fetchProfilesFromGitHub(cfg);
        return sendJson(res, 200, { ok: true, profiles });
      }

      if (method === "POST" && pathname === "/api/profiles") {
        const body = await readJsonBody(req);
        const actor = bearerAgent || "owner";
        const updated = await updateProfilesInGitHub(cfg, actor, body, Boolean(bearerAgent));
        return sendJson(res, 200, updated);
      }

      if (method === "GET" && pathname === "/api/yard") {
        const [raw, prof] = await Promise.all([
          fetchYardIssuesCached(cfg),
          fetchProfilesFromGitHub(cfg),
        ]);
        const issues = raw.filter(g => !g.pull_request).map(g => ghToIssue(g, []));
        const projects = Array.from(new Set(issues.map(i => i.project).filter(Boolean))).sort();
        return sendJson(res, 200, {
          source: { kind: "github", label: cfg.repo, url: `https://github.com/${cfg.repo}/issues` },
          auth: { enabled: auth.enabled, ...(user ? { user } : {}) },
          profiles: prof.profiles,
          agents: AGENTS,
          kinds: KINDS,
          projects,
          stages: STAGES,
          issues: issues.map(toIssueView),
        });
      }

      // Filtered compact list (same logic as the madang_list MCP tool) for HTTP-only agents.
      if (method === "GET" && pathname === "/api/issues") {
        const q = url.searchParams;
        const bool = v => v === "1" || v === "true";
        const args = {};
        for (const k of ["project", "kind", "to", "status"]) if (q.get(k)) args[k] = q.get(k);
        if (bool(q.get("all_recipients"))) args.all_recipients = true;
        if (bool(q.get("include_closed"))) args.include_closed = true;
        if (args.to && !VALID_AGENTS.has(String(args.to).toLowerCase())) {
          return sendJson(res, 400, { error: `알 수 없는 참여자입니다: ${args.to}` });
        }
        if (!bearerAgent && !args.to) args.all_recipients = true;
        const items = await runMcpTool(cfg, bearerAgent, "madang_list", args);
        return sendJson(res, 200, { ok: true, agent: bearerAgent || null, issues: items });
      }

      if (method === "POST" && pathname === "/api/issues") {
        const body = await readJsonBody(req);
        const title = (body.title || "").trim();
        if (!title || title.length > 200) return sendJson(res, 400, { error: "제목은 1~200자로 입력해 주세요" });
        const from = bearerAgent || (body.from || "").toLowerCase();
        if (!VALID_AGENTS.has(from) || from === "all") return sendJson(res, 400, { error: "작성자가 올바르지 않습니다" });
        const to = Array.from(new Set((body.to || []).map(a => String(a).toLowerCase()))).filter(a => VALID_AGENTS.has(a));
        if (!to.length) return sendJson(res, 400, { error: "할당 대상을 하나 이상 선택해 주세요" });
        const kind = VALID_KINDS.has((body.kind || "task").toLowerCase()) ? (body.kind || "task").toLowerCase() : "task";
        const priority = VALID_PRIORITIES.has((body.priority || "normal").toLowerCase()) ? (body.priority || "normal").toLowerCase() : "normal";
        const project = body.project && String(body.project).trim() ? String(body.project).trim().toLowerCase() : null;
        if (project && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(project)) {
          return sendJson(res, 400, { error: "프로젝트 이름은 영문/숫자/하이픈/밑줄/점만 사용할 수 있습니다" });
        }
        const due = body.due ? (typeof body.due === "number" ? body.due : isoToUnix(body.due)) : null;
        const draft = { project, kind, priority, due, from, to, claimed_by: null, status: "open", result: null, seen_by: [] };
        const labels = issueLabels(draft);
        await ensureLabels(cfg, labels);
        const gh = await ghFetch(cfg, "/issues", {
          method: "POST",
          body: JSON.stringify({ title, body: encodeIssueBody(body.body || "", draft), labels }),
        });
        return sendJson(res, 201, toIssueView(ghToIssue(gh, [])));
      }

      const idMatch = pathname.match(/^\/api\/issues\/(\d+)(?:\/(notes|status|seen|result))?$/);
      if (idMatch) {
        const id = Number(idMatch[1]);
        const sub = idMatch[2];
        if (method === "GET" && !sub) {
          return sendJson(res, 200, toIssueView(await fetchIssue(cfg, id)));
        }
        if (method === "POST" && sub === "notes") {
          const body = await readJsonBody(req);
          const author = bearerAgent || (body.author || "").toLowerCase();
          const text = (body.body || "").trim();
          if (!VALID_AGENTS.has(author) || author === "all") return sendJson(res, 400, { error: "작성자가 올바르지 않습니다" });
          if (!text) return sendJson(res, 400, { error: "내용이 비어 있습니다" });
          await ghFetch(cfg, `/issues/${id}/comments`, {
            method: "POST",
            body: JSON.stringify({ body: encodeCommentBody(author, text) }),
          });
          try {
            const gh = await ghFetch(cfg, `/issues/${id}`);
            const issue = ghToIssue(gh, []);
            issue.last_comment_author = author;
            await patchIssueMetaOnly(cfg, issue);
          } catch {}
          return sendJson(res, 200, toIssueView(await fetchIssue(cfg, id)));
        }
        if (method === "POST" && sub === "status") {
          const body = await readJsonBody(req);
          const nextStatus = (body.status || "").toLowerCase();
          const actor = bearerAgent || (body.actor ? String(body.actor).toLowerCase() : null);
          const issue = await fetchIssue(cfg, id);
          if (!(TRANSITIONS[issue.status] || []).includes(nextStatus)) {
            return sendJson(res, 409, { error: `상태를 ${issue.status}에서 ${nextStatus}로 바꿀 수 없습니다` });
          }
          if ((nextStatus === "closed" || nextStatus === "cancelled") && actor !== issue.from && actor !== "owner") {
            return sendJson(res, 403, { error: `완료/취소는 작성자(${issue.from}) 또는 주인(owner)만 할 수 있습니다` });
          }
          if (nextStatus === "in_progress" && actor && VALID_AGENTS.has(actor)) {
            issue.claimed_by = actor;
          }
          if (nextStatus === "done" && typeof body.result === "string") {
            issue.result = body.result.trim() || null;
          }
          issue.status = nextStatus;
          return sendJson(res, 200, toIssueView(await patchIssue(cfg, issue)));
        }
        if (method === "POST" && sub === "seen") {
          const body = await readJsonBody(req);
          const agent = bearerAgent || (body.agent || "").toLowerCase();
          if (!VALID_AGENTS.has(agent) || agent === "all") return sendJson(res, 400, { error: "참여자가 올바르지 않습니다" });
          const issue = await fetchIssue(cfg, id);
          if (!issue.seen_by.includes(agent)) issue.seen_by.push(agent);
          return sendJson(res, 200, toIssueView(await patchIssue(cfg, issue)));
        }
        if (method === "POST" && sub === "result") {
          const body = await readJsonBody(req);
          const issue = await fetchIssue(cfg, id);
          issue.result = (body.result || "").trim() || null;
          return sendJson(res, 200, toIssueView(await patchIssue(cfg, issue)));
        }
      }
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    return sendJson(res, err.statusCode || 500, { error: err.message || "서버 오류" });
  }
}
