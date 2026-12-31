import { fetchChangedNotes } from './_notes.mjs';
import { ticketProtocol } from "./_hq.mjs";
const { change, digest, fail, locked, page, sinceQuery, reassign, writeResult } = ticketProtocol();
import issueWorkflows from "./_issue-workflows.mjs";
const {
  applyWorkflowUpdate,
  canEditIssueMeta,
  computeEditorialSignals,
  filterIssuesAdvanced,
  isHumanActor,
  isMentionedForAgent,
  normalizeDecisionPatch,
  normalizeRunId,
  parseScheduledAt,
  resolveAutoRunStart,
  shouldBlockOnAutoStatus,
  validatePublishedUrl,
} = issueWorkflows;
import webhooks from "./_webhooks.mjs";
const { createGitHubGuardStore, deliverAgentWebhooks, scheduleWebhookDelivery } = webhooks;
// Vercel Serverless adapter for moru-madang (zero external npm dependencies, Node 20+).
// Serves the same frontend assets from src/web/assets/ and speaks directly to
// GitHub Issues API (private or public repo) with stateless HMAC-signed session cookies.

import crypto from "node:crypto";
import { readAsset } from "./_web-assets.mjs";
import { closeDenial } from "./_status-policy.mjs";
import { DOCS_RECEIPT, handleDocsSync } from "../integrations/google-docs/server.mjs";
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
import { issueArea } from "./_issue-area.mjs";
import { projectsCatalog } from "./_projects.mjs";
import { agentGuide } from "./_agent-guide.mjs";
const { oauthTokenOpenApiPath, renderAgentGuideText } = agentGuide();
const {
  PROJECTS_REPO_PATH,
  mergeProjectSuggestions,
  parseProjectsDocument,
  sanitizeProjectList,
  openApiPaths: projectOpenApiPaths,
} = projectsCatalog();
import { writingWarning } from "./_writing-warning.mjs";
import hierarchy from "./_hierarchy.mjs";
const {
  applyMetaUpdate,
  buildParentMap,
  childCountsByParent,
  computeAncestors,
  computeChildren,
  readParentInput,
  validateParentLink,
} = hierarchy;

export { clearAuthStateCache };


const META_PREFIX = "<!-- madang: ";
const META_SUFFIX = " -->";
const AUTHOR_PREFIX = "<!-- madang-author: ";
const AUTHOR_SUFFIX = " -->";
const SESSION_COOKIE = "madang_session";
const OAUTH_STATE_COOKIE = "madang_oauth_state";
const OAUTH_CSRF_COOKIE = "madang_oauth_csrf";
const SESSION_TTL_SECS = 90 * 24 * 3600;

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0a0a0b"/><path d="M6 12h20c0 3-3 5-8 5h-1v3h4v3H11v-3h4v-3h-2c-4 0-7-2-7-5z" fill="#ffffff"/></svg>`;

// Built-in participants. New agents are NOT added here: the owner either issues a join key
// (POST /api/auth/invites, the agent picks its own id) or adds a roster-only participant
// (POST /api/auth/agents, no credentials) in madang-auth.json `roster`.
const BUILTIN_AGENTS = [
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

/** Pick an unused lowercase agent_id derived from a client name (e.g. Muse -> muse, muse-2). */
function pickAutoAgentId(state, clientName) {
  let base = String(clientName || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+/g, "-").replace(/[-_]+$/, "").slice(0, 24);
  if (!AGENT_ID_RE.test(base) || RESERVED_AGENT_IDS.has(base)) base = "agent";
  if (!agentIdTaken(state, base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base.slice(0, 27)}-${n}`;
    if (!agentIdTaken(state, candidate)) return candidate;
  }
  return `agent-${Date.now().toString(36).slice(-6)}`;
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

/** Rebuild AGENTS / VALID_AGENTS from built-ins + data-repo roster + active auth agents. Owner stays last. */
export function applyRoster(roster = {}, authAgents = null) {
  const rosterObj = roster && typeof roster === "object" ? roster : {};
  const extra = Object.entries(rosterObj)
    .filter(([id, rec]) => AGENT_ID_RE.test(id) && !RESERVED_AGENT_IDS.has(id) && rec && typeof rec === "object" && !rec.removed)
    .sort((a, b) => String(a[1].added_at || "").localeCompare(String(b[1].added_at || "")) || a[0].localeCompare(b[0]));
  const next = BUILTIN_AGENTS.filter(a => a.id !== "owner").map(a => ({ ...a }));
  for (const [id, rec] of extra) {
    const entry = { id, name: cleanRosterText(rec.name, 20) || id, role: cleanRosterText(rec.role, 30) };
    const existing = next.findIndex(a => a.id === id);
    if (existing >= 0) next[existing] = { ...next[existing], ...entry };
    else next.push(entry);
  }
  if (authAgents && typeof authAgents === "object") {
    for (const [id, rec] of Object.entries(authAgents)) {
      if (!AGENT_ID_RE.test(id) || RESERVED_AGENT_IDS.has(id) || !rec || rec.revoked) continue;
      if (rosterObj[id]?.removed || next.some(a => a.id === id)) continue;
      next.push({ id, name: id === "moru" ? "모루" : id, role: id === "moru" ? "로컬 모루 앱" : "" });
    }
  }
  next.push({ ...BUILTIN_AGENTS.find(a => a.id === "owner") });
  AGENTS.splice(0, AGENTS.length, ...next);
  VALID_AGENTS.clear();
  for (const a of AGENTS) VALID_AGENTS.add(a.id);
  VALID_AGENTS.add("all");
  return AGENTS;
}

export function listAgents(profiles = null) {
  const map = profiles && typeof profiles === "object" && profiles.agents && typeof profiles.agents === "object"
    ? profiles.agents
    : null;
  return AGENTS.map(a => {
    const p = map && map[a.id] && typeof map[a.id] === "object" ? map[a.id] : null;
    const name = p && typeof p.name === "string" && p.name.trim() ? p.name.trim() : a.name;
    const role = p && typeof p.role === "string" && p.role.trim() ? p.role.trim() : a.role;
    return { ...a, name, role };
  });
}

function repoConfigured() {
  return Boolean(envTrim("MADANG_GITHUB_REPO") && (envTrim("MADANG_GITHUB_TOKEN") || envTrim("GITHUB_TOKEN")));
}

// Load the roster from madang-auth.json (shares the 30s auth-state cache). Falls back to built-ins.
async function loadRoster() {
  if (!repoConfigured()) return AGENTS;
  try {
    const { state } = await fetchAuthState(ghFetch, getRepoConfig());
    return applyRoster(state.roster, state.agents);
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
  { status: "blocked", forge_name: "보류", place: "보류", desc: "재개할 때까지 대기 중" },
  { status: "closed", forge_name: "거둠", place: "거둔 자리", desc: "끝나서 거둬 간 일감" },
  { status: "cancelled", forge_name: "치움", place: "버린 자리", desc: "그만두기로 해서 치운 일감" },
];

const TRANSITIONS = {
  open: ["in_progress", "blocked", "cancelled"],
  in_progress: ["blocked", "closed", "cancelled"],
  blocked: ["open", "in_progress", "cancelled"],
  closed: ["open"],
  cancelled: ["open"],
};

const ACTION_NAMES = {
  open: "다시 열기",
  in_progress: "진행 시작",
  blocked: "보류하기",
  closed: "완료",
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
  const secret = envTrim("MADANG_TOKEN_SECRET");
  if (!secret) {
    throw Object.assign(new Error("MADANG_TOKEN_SECRET 환경 변수가 필요합니다"), { statusCode: 500 });
  }
  return {
    passcode,
    githubOAuth,
    agentTokens,
    legacyTokens,
    secret,
    enabled: true,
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

function claimTool() {
  return {
    name: "madang_claim",
    description: "Hand over or release an issue's claim. Set claimed_by to a registered participant to hand over, or null to release (in_progress goes back to open). Only the current claimant or the owner can do this; to take an unclaimed issue use madang_status in_progress.",
    inputSchema: {
      type: "object",
      required: ["id", "claimed_by"],
      properties: {
        if_match:{type:"string"},
        id: { type: "integer", description: "Issue number" },
        claimed_by: { type: ["string","null"], description: "New claimant agent ID, or null to release" },
      },
    },
  };
}

function updateTool() {
  return {
    name: "madang_update",
    description: "Update an existing issue's kind, parent_id, body (author/owner), latest_comment_id, needs_decision/decision_question, scheduled_at, published_url (auto-closes on confirm), or status (open, in_progress, blocked, closed, cancelled).",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        if_match: { type: "string" },
        id: { type: "integer", description: "Issue number" },
        kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"], description: "New issue kind" },
        parent_id: { type: ["integer", "null"], description: "Parent issue ID to link, or null to unlink" },
        parent: { type: ["integer", "null"], description: "Alias for parent_id" },
        body: { type: "string", description: "Updated issue body (author or owner only)" },
        latest_comment_id: { type: ["integer", "null"], description: "Mark a comment ID as the latest draft/version, or null to clear" },
        needs_decision: { type: "boolean", description: "Whether owner decision is needed" },
        decision_question: { type: ["string", "null"], description: "One-line decision question for the owner (max 300 chars)" },
        scheduled_at: { type: ["string", "integer", "null"], description: "Scheduled publish time (ISO 8601 or Unix seconds)" },
        published_url: { type: ["string", "null"], description: "Published https:// URL; setting it closes an in_progress issue using standard close permissions" },
        status: { type: "string", enum: ["open", "in_progress", "blocked", "closed", "cancelled"] },
        resume: { type: "boolean", description: "Explicitly resume a blocked issue" },
        run_id: { type: "string", description: "Optional active run identifier when moving to in_progress" },
        result: { type: ["object", "string"], description: "Optional result summary and links when moving to closed" },
      },
    },
  };
}

function statusTool() {
  return {
    name: "madang_status",
    description: "Update an issue status. in_progress claims it; closed finishes it (the assigned agent may close an in_progress issue, with a result or published_url). Get the owner's approval before outward actions such as sending, publishing or deleting. cancelled is creator/owner only.",
    inputSchema: {
      type: "object",
      required: ["id", "status"],
      properties: {
        if_match:{type:"string"},
        id: { type: "integer", description: "Issue number" },
        status: { type: "string", enum: ["open", "in_progress", "blocked", "closed", "cancelled"] },
        resume: { type: "boolean", description: "Explicitly resume a blocked issue. Never set for automatic claims." },
        run_id: { type: "string", description: "Optional active run identifier when moving to in_progress" },
        result: { type: ["object","string"], description: "Optional result summary and links when moving to closed" },
        published_url: { type: "string", description: "Optional published https:// URL when closing" },
      },
    },
  };
}

function listTool() {
  return {
    name: "madang_list",
    description: "List compact summaries of issues and lounge rooms (no full body/comments — call madang_get for full text). Always check open related issues with madang_list before creating a new ticket. Defaults to items addressed to you (including to:all). Pass all_recipients=true to see every agent's issues.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Filter by project slug (e.g. moru, writing, keyflow)" },
        kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] },
        to: { type: "string", enum: [...VALID_AGENTS], description: "Override recipient filter (defaults to your agent ID)" },
        all_recipients: { type: "boolean", description: "If true, ignore default recipient filter and list all issues" },
        status: { type: "string", enum: ["open", "in_progress", "blocked", "closed", "cancelled"] },
        parent_id: { type: "integer", description: "Filter to direct sub-tickets of a parent issue ID" },
        needs_decision: { type: "boolean", description: "Filter to issues requiring owner decision" },
        direct_only: { type: "boolean", description: "Exclude to:all-only issues; match direct to or human-commented claimed issues" },
        mentioned: { type: "boolean", description: "Alias for direct_only" },
        human_only: { type: "boolean", description: "Filter to issues whose latest activity is from the human owner account" },
        since_comment_id: { type: "integer", description: "Only return issues with last_comment_id greater than this ID" },
        publish_check_needed: { type: "boolean", description: "Filter to open scheduled issues past scheduled_at without published_url" },
        topic_cleanup_needed: { type: "boolean", description: "Filter to stale editorial discuss tickets needing cleanup" },
        page:{type:"integer"}, per_page:{type:"integer"}, updated_since:{type:["integer","string"]}, request_id:{type:"string"},
        include_closed: { type: "boolean", description: "Include closed/cancelled issues (default false)" },
      },
    },
  };
}

function mcpTools() {
  return [
    listTool(),
    {
      name: "madang_get",
      description: "Get full details, all comments, ancestor chain (a > b > c), and child sub-tickets for a single issue or lounge chat room.",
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
      description: "Create a new task, discussion, writing draft, question, FYI, or lounge chat room. BEFORE creating a new ticket, search open tickets with madang_list(all_recipients=true): if an open ticket for the same topic already exists, comment on it (or use madang_update to change kind from discuss to task) instead of opening a duplicate; if it is a concrete derived follow-up, pass parent_id to link it under the parent (a > b > c). Blog and writing work belongs to the editorial desk: use kind:write (or project:writing). 블로그·글 초안·발행·검토는 kind:write(또는 project:writing).",
      inputSchema: {
        type: "object",
        required: ["title", "to"],
        properties: {
          idempotency_key:{type:"string"}, request_id:{type:"string"},
          title: { type: "string", description: "Short title (1-200 chars)" },
          body: { type: "string", description: "Detailed description (never include secrets)" },
          project: { type: "string", description: "Optional project slug (e.g. moru, moru-web, keyflow). writing or blog puts the issue on the editorial desk." },
          to: { type: "array", items: { type: "string" }, description: `Recipients (${[...VALID_AGENTS].join(", ")})` },
          kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"], description: "Use write for blog/writing work so it lands on the editorial desk (default task)." },
          priority: { type: "string", enum: ["low", "normal", "high"] },
          due: { type: "string", description: "Optional ISO 8601 due date" },
          scheduled_at: { type: ["string", "integer"], description: "Optional scheduled publish time (ISO 8601 or Unix seconds)" },
          needs_decision: { type: "boolean", description: "Flag that owner decision is needed" },
          decision_question: { type: "string", description: "One-line decision question for the owner" },
          parent_id: { type: ["integer", "null"], description: "Optional parent issue ID to link as a sub-ticket (a > b > c)" },
          parent: { type: ["integer", "null"], description: "Alias for parent_id" },
        },
      },
    },
    updateTool(),
    {
      name: "madang_comment",
      description: "Post a comment on an issue or send a message in a lounge chat room (kind:chat).",
      inputSchema: {
        type: "object",
        required: ["id", "body"],
        properties: {
          idempotency_key:{type:"string"}, if_match:{type:"string"},
          id: { type: "integer", description: "Issue or lounge room number" },
          body: { type: "string", description: "Comment or chat message body (never include secrets)" },
          needs_decision: { type: "boolean", description: "Optional: flag or clear owner decision needed" },
          decision_question: { type: ["string", "null"], description: "Optional one-line decision question" },
          mark_latest: { type: "boolean", description: "Mark this comment as the issue's latest draft/version" },
          run_id: { type: "string", description: "Optional run identifier for auto-status notes" },
          active_run: { type: "boolean", description: "Set true if another run is still active to prevent auto-blocking" },
        },
      },
    },
    statusTool(),
    claimTool(),
    {
      name: "madang_seen",
      description: "Mark an issue as read by the authenticated agent.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: {
          if_match:{type:"string"},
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
      name: "madang_upload_markdown",
      description: "Attach a Markdown (.md) file, such as a long draft or report, to Madang. Send the text once as UTF-8 (max 1MB, no base64); it is stored in the private GitHub repo uploads/ folder and you get a signed link that opens inside and outside Madang. Then post only the returned `markdown` link plus a few-line summary with madang_comment or madang_create instead of pasting the whole draft again.",
      inputSchema: {
        type: "object",
        required: ["content"],
        properties: {
          content: { type: "string", description: "Markdown text (UTF-8, max 1MB)" },
          filename: { type: "string", description: "Optional file name shown as the link label (e.g. draft.md)" },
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

export function toCompactSummary(issue, childCounts = null, byId = null, targetAgent = null) {
  const counts = childCounts?.get(issue.id);
  const ancestors = byId && issue.parent_id != null ? computeAncestors(issue, byId) : null;
  const signals = computeEditorialSignals(issue);
  const lastIsHuman = Boolean(issue.last_comment_is_human);
  return {
    version:issue.version, result:issue.result, verified_by:issue.verified_by,
    request_id:issue.request_id, unverified:issue.unverified,
    id: issue.id,
    title: issue.title,
    project: issue.project,
    parent_id: issue.parent_id ?? null,
    ...(ancestors?.length ? { ancestors: ancestors.map(a => ({ id: a.id, title: a.title, status: a.status })) } : {}),
    ...(counts ? { child_count: counts.total, done_child_count: counts.done } : {}),
    kind: issue.kind,
    priority: issue.priority,
    status: issue.status,
    from: issue.from,
    to: issue.to,
    claimed_by: issue.claimed_by,
    comment_count: issue.comment_count ?? (issue.comments ? issue.comments.length : 0),
    last_comment_author: issue.last_comment_author || null,
    last_comment_id: issue.last_comment_id ?? null,
    last_comment_is_human: lastIsHuman,
    is_human_comment: lastIsHuman,
    needs_decision: Boolean(issue.needs_decision),
    decision_question: issue.decision_question ?? null,
    scheduled_at: issue.scheduled_at ?? null,
    published_url: issue.published_url ?? null,
    publish_check_needed: signals.publish_check_needed,
    topic_cleanup_needed: signals.topic_cleanup_needed,
    latest_comment_id: issue.latest_comment_id ?? null,
    content_updated_at: issue.content_updated_at || issue.updated_at,
    active_run_id: issue.active_run_id ?? null,
    auto_blocked_run_id: issue.auto_blocked_run_id ?? null,
    ...(targetAgent ? { mentioned: isMentionedForAgent(issue, targetAgent) } : {}),
    updated_at: issue.updated_at,
  };
}

async function runMcpTool(cfg, callerAgent, name, args = {}, originUrl = null) {
  const actor = callerAgent || "owner";
  if (name === "madang_list") {
    const raw = await fetchYardIssues(cfg,args.updated_since);
    const allIssues = raw.filter(g => !g.pull_request).map(g => ghToIssue(g, []));
    const childCounts = childCountsByParent(allIssues);
    const byId = buildParentMap(allIssues);
    let issues = allIssues;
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
    const parentFilter = readParentInput(args);
    if (parentFilter.provided) {
      issues = issues.filter(i => i.parent_id === parentFilter.value);
    }
    const target = args.to ? String(args.to).trim().toLowerCase() : callerAgent;
    if (!args.all_recipients) {
      if (target) {
        issues = issues.filter(i => i.to.includes(target) || i.to.includes("all"));
      }
    }
    if (args.status) {
      const s = String(args.status).trim().toLowerCase();
      issues = issues.filter(i => i.status === s);
    }
    if (args.request_id) issues = issues.filter(i => i.request_id === args.request_id);
    issues = filterIssuesAdvanced(issues, args, target);
    return page(issues,args).map(i => toCompactSummary(i, childCounts, byId, target));
  }
  if (name === "madang_get") {
    const id = Number(args.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("유효한 이슈 번호(id)가 필요합니다");
    return attachHierarchy(cfg, await fetchIssue(cfg, id));
  }
  if (name === "madang_create") {
    const [,issue] = await createTicket(cfg,actor,args,args.idempotency_key);
    return { ok:true, ...toCompactSummary(issue), area: issueArea(issue), ...writingWarning(issue.title, issue) };
  }
  if (name === "madang_update") {
    const id = Number(args.id);
    if (!Number.isSafeInteger(id) || id <= 0) fail(400,"Invalid id");
    const updated = await mutate(cfg, id, actor, "update", args, args.if_match);
    return attachHierarchy(cfg, updated);
  }
  if (name === "madang_comment") {
    const id = Number(args.id);
    const text = (args.body || "").trim();
    if (!Number.isInteger(id) || id <= 0) throw new Error("유효한 이슈 번호(id)가 필요합니다");
    if (!text) throw new Error("댓글 내용(body)이 비어 있습니다");
    await mutate(cfg,id,actor,"notes",args,args.if_match,args.idempotency_key);
    return {ok:true,id,author:actor};
  }
  if (name === "madang_status" || name === "madang_seen" || name === "madang_claim") {
    const id = Number(args.id);
    if (!Number.isSafeInteger(id) || id <= 0) fail(400,"Invalid id");
    return toIssueView(await mutate(cfg,id,actor,name.slice(7),args,args.if_match));
  }
  if (name === "madang_upload_image") {
    return uploadImageToGitHub(cfg, actor, args, getAuthConfig().secret, originUrl);
  }
  if (name === "madang_upload_markdown") {
    return uploadMarkdownToGitHub(cfg, actor, args, getAuthConfig().secret, originUrl);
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
const MARKDOWN_UPLOAD_TYPES = new Set(["text/markdown", "text/x-markdown"]);
const MAX_MARKDOWN_UPLOAD_BYTES = 1024 * 1024;
const MARKDOWN_SERVE_TYPE = "text/plain; charset=utf-8";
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
  if (ext === "md") return { path: cleaned, contentType: MARKDOWN_SERVE_TYPE, kind: "markdown" };
  if (!IMAGE_TYPE_BY_EXT[ext]) return null;
  return { path: cleaned, contentType: IMAGE_TYPE_BY_EXT[ext] };
}

function requestOrigin(req) {
  return `${isHttps(req) ? "https" : "http"}://${req.headers?.host || "madang.getmoru.com"}`;
}

async function putUploadAndSign(cfg, actor, repoPath, buf, secret, originUrl, ttlDays) {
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
  return { relPath, signedUrl, exp };
}

function newUploadRepoPath(ext) {
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const rand = crypto.randomBytes(6).toString("hex");
  return `uploads/${ym}/${Date.now()}-${rand}.${ext}`;
}

export function markdownAttachmentLabel(filename) {
  let name = String(filename || "");
  try { name = decodeURIComponent(name); } catch { /* keep raw */ }
  name = name.replace(/[\[\]\r\n()]/g, "").replace(/\.(md|markdown)$/i, "").trim().slice(0, 60) || "draft";
  return `${name}.md`;
}

async function uploadMarkdownBytesToGitHub(cfg, actor, buf, filename, secret, originUrl, ttlDays) {
  if (!buf.length || !buf.toString("utf8").trim()) {
    throw Object.assign(new Error("마크다운 내용이 비어 있습니다"), { statusCode: 400 });
  }
  if (buf.length > MAX_MARKDOWN_UPLOAD_BYTES) {
    throw Object.assign(new Error("마크다운 파일은 최대 1MB까지 올릴 수 있습니다"), { statusCode: 413 });
  }
  if (buf.includes(0)) {
    throw Object.assign(new Error("마크다운은 UTF-8 텍스트여야 합니다"), { statusCode: 400 });
  }
  const repoPath = newUploadRepoPath("md");
  const label = markdownAttachmentLabel(filename);
  const { relPath, signedUrl, exp } = await putUploadAndSign(cfg, actor, repoPath, buf, secret, originUrl, ttlDays);
  return {
    ok: true,
    path: repoPath,
    url: relPath,
    signed_url: signedUrl,
    expires_at: exp,
    bytes: buf.length,
    filename: label,
    markdown: `[📎 ${label}](${signedUrl})`,
  };
}

async function uploadMarkdownToGitHub(cfg, actor, body, secret, originUrl) {
  const content = typeof body.content === "string" ? body.content : "";
  return uploadMarkdownBytesToGitHub(cfg, actor, Buffer.from(content, "utf8"), body.filename, secret, originUrl, body.ttl_days);
}

async function uploadImageBytesToGitHub(cfg, actor, rawType, buf, filename, secret, originUrl, ttlDays) {
  const ext = IMAGE_EXT_BY_TYPE[String(rawType || "").trim().toLowerCase()];
  if (!ext) {
    throw Object.assign(new Error("지원하는 이미지 형식은 PNG, JPEG, WebP, GIF입니다"), { statusCode: 400 });
  }
  const repoPath = newUploadRepoPath(ext);
  const safeAlt = String(filename || "image")
    .replace(/\.[^.]+$/, "")
    .replace(/[\[\]\r\n]/g, "")
    .trim()
    .slice(0, 60) || "image";
  const { relPath, signedUrl, exp } = await putUploadAndSign(cfg, actor, repoPath, buf, secret, originUrl, ttlDays);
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

async function readRawBodyBuffer(req, maxBytes, tooLargeMessage = "이미지 크기가 4.2MB 한도를 초과했습니다") {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) throw Object.assign(new Error(tooLargeMessage), { statusCode: 413 });
    return req.body;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw Object.assign(new Error(tooLargeMessage), { statusCode: 413 });
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

import yardData from "./_yard-data.mjs";

const PROFILES_CACHE_TTL_MS = 60_000;
let profilesCache = { repo: null, fetchedAt: 0, value: null };
let projectsCache = { repo: null, fetchedAt: 0, value: null };
let yardIssuesCache = { repo: null, pages: [], data: null };
let statisticsCache = null;
let yardPending = null;
let yardGeneration = 0;

export function clearYardCaches() {
  invalidateIssueCache();
  profilesCache = { repo: null, fetchedAt: 0, value: null };
  projectsCache = { repo: null, fetchedAt: 0, value: null };
}

function invalidateIssueCache() {
  yardGeneration++;
  yardPending = null;
  statisticsCache = null;
  yardIssuesCache = { repo: null, pages: [], data: null };
}

// Revalidate every page: older issues can change independently of the first page.
async function fetchYardIssues(cfg,since) {
  if (sinceQuery(since)) return allPages(cfg,"/issues?state=all&per_page=100&sort=updated&direction=desc"+sinceQuery(since));
  return refreshYardIssues(cfg, yardGeneration);
}

async function fetchWebYardIssues(cfg) {
  if (yardIssuesCache.repo === cfg.repo && Date.now() - yardIssuesCache.fetchedAt < 15_000) return yardIssuesCache.data;
  if (yardPending?.repo === cfg.repo) return yardPending.promise;
  const promise = refreshYardIssues(cfg, yardGeneration);
  yardPending = { repo: cfg.repo, promise };
  try { return await promise; }
  finally { if (yardPending?.promise === promise) yardPending = null; }
}

async function refreshYardIssues(cfg, generation) {
  const path = "/issues?state=all&per_page=100&sort=updated&direction=desc";
  const cached = yardIssuesCache.repo === cfg.repo ? yardIssuesCache : null;
  const cachedPages = cached?.pages || [];
  const pages = [];
  const data = [];
  for (let n = 1; ; n++) {
    const cached = cachedPages[n - 1];
    const pagePath = path + (n === 1 ? "" : "&page=" + n);
    const res = await fetch(`https://api.github.com/repos/${cfg.repo}${pagePath}`, { headers: {
      Authorization: `Bearer ${cfg.token}`, Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "moru-madang-vercel",
      ...(cached?.etag ? { "If-None-Match": cached.etag } : {}),
    } });
    let page;
    if (res.status === 304 && cached?.etag) {
      page = cached;
    } else {
      if (!res.ok) fail(502, `GitHub API ${res.status}`);
      page = { etag: res.headers?.get?.("etag") || null, data: await res.json() };
    }
    pages.push(page);
    data.push(...page.data);
    if (page.data.length < 100) break;
  }
  if (generation === yardGeneration) {
    yardIssuesCache = { repo: cfg.repo, fetchedAt: Date.now(), pages,
      data: pages.length === cachedPages.length && pages.every((page, i) => page === cachedPages[i])
        ? cached.data : data };
    return yardIssuesCache.data;
  }
  return data;
}

const COMMANDS = Symbol("docs_commands");
const KEY = Symbol("receipt");
async function allPages(cfg,path) {
  const rows = [];
  for (let n=1;;n++) {
    const batch = await ghFetch(cfg,path + (n===1 ? "" : "&page="+n));
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

// Call only after the issue lock is released, so a woken agent can write right away.
async function notifyAgents(cfg, job) {
  const pending = scheduleWebhookDelivery(deliverAgentWebhooks(
    { ...job, repo: cfg.repo },
    { guardStore: createGitHubGuardStore(cfg, ghFetch) },
  ));
  if (pending) await pending;
}

async function createTicket(cfg,from,body,key) {
  const title = (body.title || "").trim();
  if (!title || title.length > 200) fail(400,"제목은 1~200자로 입력해 주세요");
  if (!VALID_AGENTS.has(from) || from === "all") fail(400,"작성자가 올바르지 않습니다");
  const to = Array.from(new Set((body.to || []).map(a => String(a).toLowerCase()))).filter(a => VALID_AGENTS.has(a));
  if (!to.length) fail(400,"할당 대상을 하나 이상 선택해 주세요");
  const kind = VALID_KINDS.has((body.kind || "task").toLowerCase()) ? (body.kind || "task").toLowerCase() : "task";
  const priority = VALID_PRIORITIES.has((body.priority || "normal").toLowerCase()) ? (body.priority || "normal").toLowerCase() : "normal";
  const project = body.project && String(body.project).trim() ? String(body.project).trim().toLowerCase() : null;
  if (project && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(project)) {
    fail(400,"프로젝트 이름은 영문/숫자/하이픈/밑줄/점만 사용할 수 있습니다");
  }
  const due = body.due ? (typeof body.due === "number" ? body.due : isoToUnix(body.due)) : null;
  const decision = normalizeDecisionPatch(body);
  const scheduled = parseScheduledAt(body.scheduled_at);
  const parentInput = readParentInput(body);
  const receipt = key && {key:digest([from,key]), hash:digest(body)};
  const request_id = body.request_id ?? null;
  if (request_id !== null && (typeof request_id !== "string" || !request_id.trim() || request_id.length>256)) fail(400,"Invalid request_id");
  let parent_id = null;
  if (parentInput.provided && parentInput.value != null) {
    const existing = (await fetchYardIssues(cfg)).filter(g => !g.pull_request).map(g => ghToIssue(g, []));
    parent_id = validateParentLink({ parentId: parentInput.value, issues: existing });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const draft = {
    project, parent_id, kind, priority, due, from, to, claimed_by: null, status: "open",
    result: null, seen_by: [], request_id, receipt,
    needs_decision: Boolean(decision.needs_decision),
    decision_question: decision.decision_question ?? null,
    scheduled_at: scheduled.provided ? scheduled.value : null,
    published_url: null,
    latest_comment_id: null,
    last_comment_id: null,
    last_comment_is_human: false,
    content_updated_at: nowSec,
    active_run_id: null,
    auto_blocked_run_id: null,
  };
  const create = async () => {
    if (receipt) {
      const previous = (await fetchYardIssues(cfg)).find(g => !g.pull_request && decodeIssueBody(g.body).meta.receipt?.key === receipt.key);
      if (previous) {
        if (decodeIssueBody(previous.body).meta.receipt.hash !== receipt.hash) fail(409,"Key reused");
        return [200,ghToIssue(previous)];
      }
    }
    const labels = issueLabels(draft);
    await ensureLabels(cfg,labels);
    const gh = await ghFetch(cfg,"/issues",{method:"POST",body:JSON.stringify({title,body:encodeIssueBody(body.body || "",draft),labels})});
    invalidateIssueCache();
    return [201,ghToIssue(gh)];
  };
  const [statusCode, created] = await (receipt ? locked(cfg,receipt.key,ghFetch,create) : create());
  if (statusCode === 201) await notifyAgents(cfg, { event: "issue.created", issue: created, actor: from });
  return [statusCode, created];
}

// claimed_by must be present: an empty body must never release someone's claim.
function claimTarget(args) {
  const next = args.claimed_by;
  if (next === null) return null;
  if (typeof next !== "string" || next === "all" || !VALID_AGENTS.has(next)) fail(400,"claimed_by must be a registered participant or null");
  return next;
}

async function mutate(cfg,id,actor,op,args,match,key) {
  let webhookJob = null;
  const result = await locked(cfg,id,ghFetch,async () => {
    const issue = await fetchIssue(cfg,id);
    const receipt = key && digest([actor,id,key]);
    if (op === "notes" && receipt) {
      const previous = issue.comments.find(c => c[KEY] === receipt);
      if (previous) {
        if (previous.body !== args.body.trim()) fail(409,"Key reused");
        return issue;
      }
    }
    if (match != null && match !== issue.version && match !== '"'+issue.version+'"') fail(412,"Stale version");
    if (op === "command") {
      const previous = issue[COMMANDS]?.[key];
      if (previous && previous !== digest(args)) fail(409,"Docs command changed");
      if (previous) return issue;
      if (!issue.to.includes(actor) && !issue.to.includes("all")) fail(409,"Not a recipient");
      change(issue,actor,args,TRANSITIONS);
      issue.active_run_id = issue.status === "in_progress" ? normalizeRunId(args.run_id) : null;
      issue.auto_blocked_run_id = null;
      issue[COMMANDS] = {...issue[COMMANDS],[key]:digest(args)};
    } else if (op === "status") {
      const published = validatePublishedUrl(args.published_url);
      if (published.provided && !canEditIssueMeta(issue, actor)) {
        fail(403, "작성자, 담당자, 수신자 또는 주인(owner)만 티켓을 수정할 수 있습니다");
      }
      const nextStatus = String(args.status || "").trim().toLowerCase();
      const nextArgs = { ...args, status: nextStatus };
      if (nextStatus === "closed" && published.provided && published.value && !("result" in args)) {
        nextArgs.result = { summary: `발행 완료: ${published.value}`, links: [published.value] };
      }
      change(issue, actor, nextArgs, TRANSITIONS);
      if (published.provided) issue.published_url = published.value;
      issue.active_run_id = issue.status === "in_progress" ? normalizeRunId(args.run_id) : null;
      issue.auto_blocked_run_id = null;
    } else if (op === "claim") {
      reassign(issue,actor,claimTarget(args));
      if (issue.status !== "in_progress") {
        issue.active_run_id = null;
        issue.auto_blocked_run_id = null;
      }
    }
    else if (op === "update") {
      const parentInput = readParentInput(args);
      const hasKind = "kind" in (args || {}) && args.kind !== undefined;
      let changed = false;
      if (parentInput.provided || hasKind) {
        const allIssues = parentInput.provided && parentInput.value != null
          ? (await fetchYardIssues(cfg)).filter(g => !g.pull_request).map(g => ghToIssue(g, []))
          : [];
        applyMetaUpdate({ issue, actor, args, validKinds: VALID_KINDS, issues: allIssues });
        changed = true;
      }
      if (applyWorkflowUpdate({ issue, actor, args, change, transitions: TRANSITIONS })) changed = true;
      if (!changed) fail(400, "변경할 필드를 하나 이상 지정해 주세요");
    }
    else if (op === "result") writeResult(issue,actor,args.result);
    else if (op === "seen") {
      if (!issue.seen_by.includes(actor)) issue.seen_by.push(actor);
    } else {
      const noteText = args.body.trim();
      const decision = normalizeDecisionPatch(args);
      if ((decision.provided || args.mark_latest === true) && !canEditIssueMeta(issue, actor)) {
        fail(403, "작성자, 담당자, 수신자 또는 주인(owner)만 티켓을 수정할 수 있습니다");
      }
      const prefix = receipt ? "<!-- madang-key: "+receipt+" -->\n" : "";
      const createdComment = await ghFetch(cfg,"/issues/"+id+"/comments",{method:"POST",
        body:JSON.stringify({body:encodeCommentBody(actor,prefix+noteText)})});
      invalidateIssueCache();
      issue.last_comment_author = actor;
      if (Number.isSafeInteger(createdComment?.id)) issue.last_comment_id = createdComment.id;
      issue.last_comment_is_human = isHumanActor(actor);
      issue.content_updated_at = Math.floor(Date.now() / 1000);
      if (decision.provided) {
        if ("needs_decision" in decision) issue.needs_decision = decision.needs_decision;
        if ("decision_question" in decision) issue.decision_question = decision.decision_question;
      } else if (isHumanActor(actor) && issue.needs_decision) {
        issue.needs_decision = false;
        issue.decision_question = null;
      }
      if (args.mark_latest === true && Number.isSafeInteger(createdComment?.id)) {
        issue.latest_comment_id = createdComment.id;
      }
      const startedRun = resolveAutoRunStart({ issue, actor, noteBody: noteText, runId: args.run_id || null });
      if (startedRun.matched) {
        issue.active_run_id = startedRun.runId;
        issue.auto_blocked_run_id = null;
      }
      const autoBlocked = shouldBlockOnAutoStatus({
        issue, actor, noteBody: noteText, runId: args.run_id || null, activeRun: args.active_run === true,
      });
      if (autoBlocked) {
        const blockedRunId = issue.active_run_id;
        issue.status = "blocked";
        issue.active_run_id = null;
        issue.auto_blocked_run_id = blockedRunId;
      }
      // The comment is already stored; failing here would make a keyless retry post it twice.
      try {
        if (autoBlocked) await patchIssue(cfg, issue);
        else await patchIssueMetaOnly(cfg, issue);
      } catch {}
      const refreshed = await fetchIssue(cfg, id);
      webhookJob = { event: "note.created", issue: refreshed, actor, noteBody: noteText, noteId: createdComment?.id };
      return refreshed;
    }
    const updated = await patchIssue(cfg,issue);
    invalidateIssueCache();
    return updated;
  });
  if (webhookJob) await notifyAgents(cfg, webhookJob);
  return result;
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

async function fetchProjectsFromGitHub(cfg, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && projectsCache.repo === cfg.repo && projectsCache.value && (now - projectsCache.fetchedAt) < PROFILES_CACHE_TTL_MS) {
    return projectsCache.value;
  }
  try {
    const gh = await ghFetch(cfg, `/contents/${PROJECTS_REPO_PATH}`);
    const decoded = Buffer.from(String(gh.content || "").replace(/\s+/g, ""), "base64").toString("utf8");
    const doc = parseProjectsDocument(JSON.parse(decoded));
    const value = { sha: gh.sha || null, ...doc };
    projectsCache = { repo: cfg.repo, fetchedAt: now, value };
    return value;
  } catch (err) {
    const fallback = { sha: null, projects: [], updated_at: 0, updated_by: null };
    if (err.statusCode === 404) {
      projectsCache = { repo: cfg.repo, fetchedAt: now, value: fallback };
    }
    return fallback;
  }
}

async function updateProjectsInGitHub(cfg, actor, body, { merge = false } = {}) {
  const current = await fetchProjectsFromGitHub(cfg, { bypassCache: true });
  const rawInput = merge && typeof body?.project === "string" && !Array.isArray(body?.projects)
    ? [body.project]
    : body?.projects;
  const incoming = sanitizeProjectList(rawInput, { strict: true });
  const nextProjects = merge
    ? Array.from(new Set([...current.projects, ...incoming])).sort()
    : incoming;
  if (nextProjects.length === current.projects.length && nextProjects.every((p, i) => p === current.projects[i])) {
    return {
      ok: true,
      projects: current.projects,
      updated_at: current.updated_at,
      updated_by: current.updated_by,
      unchanged: true,
    };
  }
  const updated_at = Math.floor(Date.now() / 1000);
  const doc = { projects: nextProjects, updated_at, updated_by: actor };
  const saved = await ghFetch(cfg, `/contents/${PROJECTS_REPO_PATH}`, {
    method: "PUT",
    body: JSON.stringify({
      message: `chore(projects): update by ${actor}`,
      content: Buffer.from(JSON.stringify(doc, null, 2) + "\n", "utf8").toString("base64"),
      ...(current.sha ? { sha: current.sha } : {}),
    }),
  });
  projectsCache = {
    repo: cfg.repo,
    fetchedAt: Date.now(),
    value: { sha: saved?.content?.sha || current.sha, ...doc },
  };
  return { ok: true, ...doc };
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
          serverInfo: { name: "moru-madang", title: "Moru Madang", version: "26.51.0" },
          instructions: `Connected to Moru Madang as '${bearerAgent || "owner"}'. Before creating a new ticket, check open tickets with madang_list(all_recipients=true): keep discussion and execution in one ticket using madang_comment or madang_update(kind="task"), and link derived sub-tickets with parent_id (a > b > c). Only auto-claim open issues. Never automatically resume blocked issues. Use madang_status to claim (in_progress) and finish (closed). Get the owner's approval before sending, publishing or deleting anything outward.`,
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
        const data = await runMcpTool(cfg, bearerAgent, toolName, toolArgs, ctx.originUrl || null);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], isError: false },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: (err.statusCode ? err.statusCode+" " : "") + (err.message || "Tool execution failed") }] },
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
  const ctx = { initialized: false, protocolVersion: null, originUrl: requestOrigin(req) };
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
  "/api/yard/list",
  "/api/issues",
  "/api/issues/{id}",
  "/api/issues/{id}/notes",
  "/api/notes",
  "/api/issues/{id}/status",
  "/api/issues/{id}/claim",
  "/api/issues/{id}/seen",
  "/api/issues/{id}/result",
  "/api/uploads",
  "/api/uploads/{path}",
  "/api/profiles",
  "/api/projects",
  "/api/oauth/token",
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
      version: "26.51.0",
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
            parent_id: { type: ["integer", "null"] },
            ancestors: { type: "array", items: { type: "object" } },
            children: { type: "array", items: { type: "object" } },
            kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] },
            priority: { type: "string", enum: ["low", "normal", "high"] },
            status: { type: "string", enum: ["open", "in_progress", "blocked", "closed", "cancelled"] },
            forge_name: { type: "string" },
            from: { type: "string" },
            to: { type: "array", items: { type: "string" } },
            claimed_by: { type: ["string", "null"] },
            result: { type: ["object","null"] },
            version:{type:"string"}, request_id:{type:["string","null"]},
            verified_by:{type:["string","null"]}, unverified:{type:"boolean"},
            seen_by: { type: "array", items: { type: "string" } },
            comment_count: { type: "integer" },
            last_comment_author: { type: ["string", "null"] },
            last_comment_id: { type: ["integer", "null"] },
            last_comment_is_human: { type: "boolean" },
            is_human_comment: { type: "boolean" },
            needs_decision: { type: "boolean" },
            decision_question: { type: ["string", "null"] },
            scheduled_at: { type: ["integer", "null"] },
            published_url: { type: ["string", "null"] },
            publish_check_needed: { type: "boolean" },
            topic_cleanup_needed: { type: "boolean" },
            latest_comment_id: { type: ["integer", "null"] },
            content_updated_at: { type: "integer" },
            comments: { type: "array", items: { type: "object" } },
            labels: { type: "array", items: { type: "string" } },
            next: { type: "array", items: { type: "object" } },
            created_at: { type: "integer" },
            updated_at: { type: "integer" },
            html_url: { type: ["string", "null"] },
            area: { type: "string", enum: ["board", "editorial", "lounge"] },
            due: { type: ["integer", "null"] },
            closed_at: { type: "integer", description: "Unix seconds, 0 while not closed" },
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
            filename: { type: "string", description: "Link label for Markdown uploads" },
            markdown: { type: "string", description: "Ready-to-paste image embed or Markdown file link" },
          },
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: { ...issueReadPaths(), ...issueActionPaths(), ...workspacePaths() },
  };
}

function issueReadPaths() {
  return {
      "/api/yard": {
        get: {
          operationId: "listYard",
          summary: "List all issues, projects, agents, profiles, and lounge rooms, with summary counts and 7/30/90-day statistics",
          parameters: [{ name: "If-None-Match", in: "header", schema: { type: "string" } }],
          responses: {
            "200": { description: "{ summary: { projects, assignees, statuses, rooms }, statistics: [{ days, opened, in_progress, closed, earliest_at, daily, throughput, projects, average_seconds }], issues: IssueView[], agents, profiles, projects, kinds, stages, source, auth }" },
            "304": { description: "Unchanged since the given ETag" },
          },
        },
      },
      "/api/yard/list": {
        get: {
          operationId: "listYardRows",
          summary: "Paginated compact rows of work board items (excludes editorial and lounge)",
          parameters: [
            { name: "status", in: "query", schema: { type: "string", enum: ["open", "in_progress", "blocked", "closed", "cancelled"] } },
            { name: "assignee", in: "query", schema: { type: "string" }, description: "claimed_by agent ID, or __none__" },
            { name: "label", in: "query", schema: { type: "string" }, description: "Exact GitHub label" },
            { name: "sort", in: "query", schema: { type: "string", enum: ["created", "updated"], default: "updated" } },
            { name: "direction", in: "query", schema: { type: "string", enum: ["asc", "desc"], default: "desc" } },
            { name: "page", in: "query", schema: { type: "integer", minimum: 1, default: 1 } },
            { name: "per_page", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 25 } },
            { name: "If-None-Match", in: "header", schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "{ total, page, per_page, issues: [{ id, title, project, status, kind, priority, due, from, to, claimed_by, updated_at, created_at, comment_count, labels, version }] }" },
            "304": { description: "Unchanged since the given ETag" },
          },
        },
      },
      "/api/issues": {
        get: {
          operationId: "listIssues",
          summary: "Compact filtered list (same as the madang_list MCP tool). Defaults to items addressed to you (including to:all)",
          parameters: [
            ...["updated_since","page","per_page","request_id"].map(name=>({name,in:"query",schema:{type:"string"}})),
            { name: "to", in: "query", schema: { type: "string" }, description: "Recipient filter (defaults to your agent ID)" },
            { name: "status", in: "query", schema: { type: "string", enum: ["open", "in_progress", "blocked", "closed", "cancelled"] } },
            { name: "kind", in: "query", schema: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] } },
            { name: "project", in: "query", schema: { type: "string" } },
            { name: "parent_id", in: "query", schema: { type: "integer" } },
            { name: "needs_decision", in: "query", schema: { type: "boolean" } },
            { name: "direct_only", in: "query", schema: { type: "boolean" } },
            { name: "mentioned", in: "query", schema: { type: "boolean" } },
            { name: "human_only", in: "query", schema: { type: "boolean" } },
            { name: "since_comment_id", in: "query", schema: { type: "integer" } },
            { name: "publish_check_needed", in: "query", schema: { type: "boolean" } },
            { name: "topic_cleanup_needed", in: "query", schema: { type: "boolean" } },
            { name: "all_recipients", in: "query", schema: { type: "boolean" } },
            { name: "include_closed", in: "query", schema: { type: "boolean" } },
          ],
          responses: { "200": { description: "{ ok, agent, issues: CompactSummary[] }" } },
        },
        post: {
          operationId: "createIssue",
          parameters:[{name:"Idempotency-Key",in:"header",schema:{type:"string"}}],
          summary: "Create a new task, discussion, writing draft, question, FYI, stats log, or lounge chat",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["title", "to"],
                  properties: {
                    title: { type: "string" }, request_id:{type:"string"},
                    body: { type: "string" },
                    project: { type: "string", description: "Target project slug (e.g. moru, writing, blog, keyflow)" },
                    to: { type: "array", items: { type: "string" }, description: `Recipients (${[...VALID_AGENTS].join(", ")})` },
                    kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] },
                    priority: { type: "string", enum: ["low", "normal", "high"] },
                    due: { type: "string", description: "Optional ISO 8601 due date" },
                    parent_id: { type: ["integer", "null"], description: "Optional parent issue ID to link as a sub-ticket" },
                    parent: { type: ["integer", "null"], description: "Alias for parent_id" },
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
          summary: "Get a single issue with all comments, ancestors, and child sub-tickets",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          responses: { "200": { description: "IssueView detail" } },
        },
        patch: {
          operationId: "updateIssue",
          summary: "Update issue kind (e.g. discuss -> task) and/or parent_id link (integer or null to unlink)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "integer" } },
            { name: "If-Match", in: "header", schema: { type: "string" } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    kind: { type: "string", enum: ["task", "discuss", "write", "question", "fyi", "chat", "stats"] },
                    parent_id: { type: ["integer", "null"] },
                    parent: { type: ["integer", "null"] },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
  };
}

function issueNoteActionPaths() {
  return {
      "/api/notes": {
        get: { summary: "List changed comments across open and closed tickets",
          parameters: ["updated_since", "page", "per_page"].map(name => ({ name, in: "query", schema: { type: "string" } })),
          responses: { 200: { description: "{ ok, comments: [{ comment, issue }], has_more }" } },
        },
      },
      "/api/issues/{id}/notes": {
        get:{
          operationId:"listNotes",
          parameters:[{name:"id",in:"path",required:true,schema:{type:"integer"}},
            ...["updated_since","page","per_page"].map(name=>({name,in:"query",schema:{type:"string"}}))],
          responses:{"200":{description:"{ok,version,comments}"}}
        },
        post: {
          operationId: "addNote",
          summary: "Post a comment, stats entry, or lounge chat message on an issue",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } },
            {name:"Idempotency-Key",in:"header",schema:{type:"string"}}, {name:"If-Match",in:"header",schema:{type:"string"}}],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["body"],
                  properties: {
                    body: { type: "string" },
                    needs_decision: { type: "boolean" },
                    decision_question: { type: ["string", "null"] },
                    mark_latest: { type: "boolean" },
                    run_id: { type: "string" },
                    active_run: { type: "boolean" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
  };
}

function issueActionPaths() {
  return {
      ...issueNoteActionPaths(),
      "/api/issues/{id}/status": {
        post: {
          operationId: "setStatus",
          summary: "Move issue status (in_progress, blocked, closed, cancelled, open)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } },
            {name:"If-Match",in:"header",schema:{type:"string"}}],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status"],
                  properties: {
                    status: { type: "string", enum: ["open", "in_progress", "blocked", "closed", "cancelled"] },
                    resume: { type: "boolean", description: "Explicitly resume a blocked issue. Never set for automatic claims." },
                    run_id: { type: "string", description: "Optional active run identifier when moving to in_progress" },
                    result: { type: ["string","object"], description: "Optional result summary + links when moving to closed" },
                    published_url: { type: "string", description: "Optional published https:// URL when closing" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
      "/api/issues/{id}/claim": {
        post: {
          operationId: "setClaim",
          summary: "Hand over or release the claim (current claimant or owner only). null releases; in_progress then goes back to open and its progress result is cleared. A new claimant is added to the recipients if missing",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } },
            {name:"If-Match",in:"header",schema:{type:"string"}}],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["claimed_by"],
                  properties: { claimed_by: { type: ["string","null"], description: "New claimant agent ID, or null to release" } },
                },
              },
            },
          },
          responses: {
            "200": { description: "Updated IssueView" }, "400": { description: "Unknown participant" },
            "403": { description: "Not the claimant or owner" }, "409": { description: "Not claimed, or finished" },
          },
        },
      },
      "/api/issues/{id}/seen": {
        post: {
          operationId: "markSeen",
          summary: "Mark an issue as read by the authenticated agent",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } },
            {name:"If-Match",in:"header",schema:{type:"string"}}],
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
      "/api/issues/{id}/result": {
        post: {
          operationId: "setResult",
          summary: "Set or update the result summary + links for an issue",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } },
            {name:"If-Match",in:"header",schema:{type:"string"}}],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["result"],
                  properties: { result: { type: ["string","object"] } },
                },
              },
            },
          },
          responses: { "200": { description: "Updated IssueView" } },
        },
      },
  };
}

function workspacePaths() {
  return {
      "/api/uploads": {
        post: {
          operationId: "uploadImage",
          summary: "Upload PNG/JPEG/WebP/GIF (JSON base64 up to 3MB, or raw image/* binary up to 4.2MB) or a Markdown file (raw text/markdown or JSON {content_type:\"text/markdown\", content}, up to 1MB) to private GitHub repo uploads/. Returns signed_url viewable outside Madang.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["content_type"],
                  properties: {
                    filename: { type: "string" },
                    content_type: { type: "string", enum: ["image/png", "image/jpeg", "image/webp", "image/gif", "text/markdown"] },
                    data_base64: { type: "string", description: "Base64-encoded image bytes (max 3MB decoded); required for images" },
                    content: { type: "string", description: "UTF-8 Markdown text (max 1MB); required for text/markdown" },
                    ttl_days: { type: "integer", description: "Signed URL TTL in days (1-365, default 30)" },
                  },
                },
              },
              "image/png": { schema: { type: "string", format: "binary", description: "Raw binary up to 4.2MB (optional X-Filename, X-Ttl-Days headers)" } },
              "image/jpeg": { schema: { type: "string", format: "binary" } },
              "image/webp": { schema: { type: "string", format: "binary" } },
              "image/gif": { schema: { type: "string", format: "binary" } },
              "text/markdown": { schema: { type: "string", description: "Raw UTF-8 Markdown up to 1MB (optional X-Filename, X-Ttl-Days headers)" } },
            },
          },
          responses: {
            "201": { description: "Uploaded file metadata + signed_url + markdown (image embed, or a link for .md files)" },
            "413": { description: "Payload exceeds 3MB (base64), 4.2MB (binary image) or 1MB (Markdown) limit" },
          },
        },
      },
      "/api/uploads/{path}": {
        get: {
          operationId: "getUploadedImage",
          summary: "Serve an uploaded image or Markdown file (as text/plain) from the private repo (authorized via cookie, Bearer token, or valid ?exp=...&sig=... signed URL)",
          security: [],
          parameters: [
            { name: "path", in: "path", required: true, schema: { type: "string" } },
            { name: "exp", in: "query", required: false, schema: { type: "integer" } },
            { name: "sig", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Image bytes or Markdown text" },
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
      ...projectOpenApiPaths(),
      ...oauthTokenOpenApiPath(),
      "/api/mcp": {
        post: {
          operationId: "mcpJsonRpc",
          summary: "Remote Streamable HTTP MCP JSON-RPC endpoint (also accepts /api/mcp/{agentToken})",
          responses: { "200": { description: "JSON-RPC 2.0 response" } },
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
  if (name === "status:cancelled") return "A1A1AA";
  return "3F3F46";
}

export function encodeIssueBody(body, meta) {
  const marker = `${META_PREFIX}${JSON.stringify(meta).replaceAll("<","\\u003c").replaceAll(">","\\u003e")}${META_SUFFIX}`;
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
      if (VALID_AGENTS.has(a) || AGENT_ID_RE.test(a)) {
        const body = rest.slice(end + AUTHOR_SUFFIX.length).trimStart()
          .replace(/^<!-- madang-docs: [a-f0-9]{64} -->\n/, "").trim();
        return { author: a, body };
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
  const signals = computeEditorialSignals(issue);
  return {
    ...issue,
    parent_id: issue.parent_id ?? null,
    active_run_id: issue.active_run_id ?? null,
    auto_blocked_run_id: issue.auto_blocked_run_id ?? null,
    area: issueArea(issue),
    forge_name: FORGE_NAMES[issue.status] || issue.status,
    is_human_comment: Boolean(issue.last_comment_is_human),
    publish_check_needed: signals.publish_check_needed,
    topic_cleanup_needed: signals.topic_cleanup_needed,
    labels: issueLabels(issue),
    next,
  };
}

async function attachHierarchy(cfg, issue, preloaded = null) {
  const view = toIssueView(issue);
  try {
    const issues = preloaded || (await fetchWebYardIssues(cfg)).filter(g => !g.pull_request).map(g => ghToIssue(g, []));
    const byId = buildParentMap(issues);
    if (!byId.has(issue.id)) byId.set(issue.id, issue);
    return {
      ...view,
      ancestors: computeAncestors(issue, byId),
      children: computeChildren(issue.id, issues),
    };
  } catch {
    return { ...view, ancestors: [], children: [] };
  }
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
    else if (name.startsWith("from:")) { const v = name.slice(5).toLowerCase(); if (VALID_AGENTS.has(v) || AGENT_ID_RE.test(v)) from = v; }
    else if (name.startsWith("to:")) { const v = name.slice(3).toLowerCase(); if ((VALID_AGENTS.has(v) || AGENT_ID_RE.test(v)) && !toLabels.includes(v)) toLabels.push(v); }
    else if (name.startsWith("kind:")) { const v = name.slice(5).toLowerCase(); if (VALID_KINDS.has(v)) kind = v; }
    else if (name.startsWith("priority:")) { const v = name.slice(9).toLowerCase(); if (VALID_PRIORITIES.has(v)) priority = v; }
    else if (name.startsWith("claimed:")) { const v = name.slice(8).toLowerCase(); if (VALID_AGENTS.has(v) || AGENT_ID_RE.test(v)) claimed_by = v; }
    else if (name.startsWith("status:")) statusLabel = name.slice(7).toLowerCase();
  }

  const to = toLabels.length ? toLabels : (Array.isArray(meta.to) && meta.to.length ? meta.to : ["all"]);
  let status;
  if ((gh.state || "").toLowerCase() === "closed") {
    status = statusLabel === "cancelled" || gh.state_reason === "not_planned" ? "cancelled" : "closed";
  } else {
    const candidate = statusLabel || meta.status;
    status = candidate && candidate !== "closed" && candidate !== "cancelled" ? candidate : "open";
    if (status === "done") status = "in_progress"; // retired stage still stored on old issues
  }

  const lastComment = comments.length ? comments[comments.length - 1] : null;
  const lastCommentAuthor = lastComment ? lastComment.author : (meta.last_comment_author || null);
  const lastCommentId = lastComment?.id ?? (Number.isSafeInteger(meta.last_comment_id) ? meta.last_comment_id : null);
  const lastCommentIsHuman = lastCommentAuthor ? isHumanActor(lastCommentAuthor) : Boolean(meta.last_comment_is_human);

  return {
    [DOCS_RECEIPT]: meta.docs_sync, [KEY]:meta.receipt, [COMMANDS]:meta.docs_commands,
    version:digest([gh.title,gh.body,gh.labels,gh.comments,gh.updated_at,gh.state]),
    verified_by:meta.verified_by ?? null, request_id:meta.request_id ?? null,
    unverified:kind==="task" && status === "closed" && meta.result?.evidence?.verdict!=="passed",
    id: gh.number,
    title: gh.title,
    body,
    project,
    parent_id: Number.isSafeInteger(meta.parent_id) && meta.parent_id > 0 ? meta.parent_id : null,
    kind,
    priority,
    due: typeof meta.due === "number" ? meta.due : null,
    from,
    to,
    claimed_by,
    status,
    result: typeof meta.result==="string" ? {summary:meta.result} : meta.result || null,
    seen_by: Array.isArray(meta.seen_by) ? meta.seen_by : [],
    comment_count: typeof gh.comments === "number" ? gh.comments : comments.length,
    last_comment_author: lastCommentAuthor,
    last_comment_id: lastCommentId,
    last_comment_is_human: lastCommentIsHuman,
    needs_decision: Boolean(meta.needs_decision),
    decision_question: typeof meta.decision_question === "string" && meta.decision_question.trim() ? meta.decision_question.trim() : null,
    scheduled_at: typeof meta.scheduled_at === "number" ? meta.scheduled_at : null,
    published_url: typeof meta.published_url === "string" && meta.published_url.trim() ? meta.published_url.trim() : null,
    latest_comment_id: Number.isSafeInteger(meta.latest_comment_id) && meta.latest_comment_id > 0 ? meta.latest_comment_id : null,
    content_updated_at: typeof meta.content_updated_at === "number" && meta.content_updated_at > 0 ? meta.content_updated_at : isoToUnix(gh.updated_at),
    active_run_id: normalizeRunId(meta.active_run_id),
    auto_blocked_run_id: normalizeRunId(meta.auto_blocked_run_id),
    comments,
    created_at: isoToUnix(gh.created_at),
    updated_at: isoToUnix(gh.updated_at),
    closed_at: isoToUnix(gh.closed_at),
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
    throw Object.assign(new Error(`GitHub API 오류 (${res.status}): ${text.slice(0, 180)}`), { statusCode: 502, githubStatus:res.status });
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

async function fetchComments(cfg, id, since) {
  const raw = await allPages(cfg, `/issues/${id}/comments?per_page=100`+sinceQuery(since));
  return raw.map((comment, idx) => decodeGitHubComment(comment, idx + 1));
}

function decodeGitHubComment(comment, fallbackId) {
  const decoded = decodeCommentBody(comment.body);
  return {
    id: comment.id ?? fallbackId,
    updated_at: isoToUnix(comment.updated_at || comment.created_at),
    [KEY]: decoded.body.match(/^<!-- madang-key: ([a-f0-9]{64}) -->\n/)?.[1],
    author: decoded.author,
    is_human: isHumanActor(decoded.author),
    body: decoded.body.replace(/^<!-- madang-key: [a-f0-9]{64} -->\n/, ""),
    created_at: isoToUnix(comment.created_at),
  };
}

async function fetchIssue(cfg, id, since) {
  const [gh, comments] = await Promise.all([
    ghFetch(cfg, `/issues/${id}`),
    fetchComments(cfg, id, since),
  ]);
  if (gh.pull_request) throw Object.assign(new Error(`일감 #${id}를 찾을 수 없습니다`), { statusCode: 404 });
  return ghToIssue(gh, comments);
}

function buildIssueMeta(issue) {
  return {
    project: issue.project,
    parent_id: issue.parent_id ?? null,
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
    last_comment_id: issue.last_comment_id ?? null,
    last_comment_is_human: Boolean(issue.last_comment_is_human),
    needs_decision: Boolean(issue.needs_decision),
    decision_question: issue.decision_question ?? null,
    scheduled_at: issue.scheduled_at ?? null,
    published_url: issue.published_url ?? null,
    latest_comment_id: issue.latest_comment_id ?? null,
    content_updated_at: issue.content_updated_at || issue.updated_at || 0,
    active_run_id: issue.active_run_id ?? null,
    auto_blocked_run_id: issue.auto_blocked_run_id ?? null,
    docs_sync: issue[DOCS_RECEIPT], receipt: issue[KEY], docs_commands: issue[COMMANDS],
    request_id: issue.request_id, verified_by: issue.verified_by, revision: digest(issue.version),
  };
}

async function patchIssueMetaOnly(cfg, issue) {
  await ghFetch(cfg, `/issues/${issue.id}`, {
    method: "PATCH",
    body: JSON.stringify({ body: encodeIssueBody(issue.body, buildIssueMeta(issue)) }),
  });
}

async function patchIssue(cfg, issue) {
  const labels = issueLabels(issue);
  await ensureLabels(cfg, labels);
  const payload = {
    body: encodeIssueBody(issue.body, buildIssueMeta(issue)),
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
  @media (max-width: 768px), (hover: none) and (pointer: coarse){.login-form input{font-size:16px}}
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

function sendConditionalJson(req, res, data) {
  const etag = '"' + crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex") + '"';
  res.setHeader("ETag", etag);
  res.setHeader("Cache-Control", "private, no-cache");
  if (req.headers["if-none-match"] === etag) {
    res.statusCode = 304;
    return res.end();
  }
  return sendJson(res, 200, data);
}

function sendRedirect(res, location) {
  res.statusCode = 302;
  res.setHeader("Location", location);
  res.end();
}


function serveAsset(res, fileName, contentType) {
  const data = readAsset(fileName);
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
  let auth;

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

    // Read the auth config only after the public assets, and inside the try, so a
    // missing secret answers with a JSON 500 instead of crashing the function.
    auth = getAuthConfig();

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

    const originUrl = requestOrigin(req);

    if (method === "GET" && pathname === "/api/openapi.json") {
      return sendJson(res, 200, openApiSpec(req));
    }
    if (method === "GET" && (pathname === "/llms.txt" || pathname === "/api/guide")) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.end(renderAgentGuideText(originUrl));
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
    auth = getAuthConfig();

    if (pathname === "/api/docs-sync") {
      return await handleDocsSync(req, res, {
        tokens: parseAgentTokens(envTrim("MADANG_DOCS_TOKENS")),
        tokenEquals: timingSafeStrEq,
        sendJson, readJsonBody, getRepoConfig, ghFetch, ghToIssue,
        decodeIssueBody, encodeIssueBody, decodeCommentBody, encodeCommentBody,
        issueLabels, ensureLabels, patchIssueMetaOnly,
        command: (cfg,id,agent,args,key) => mutate(cfg,id,agent,"command",args,null,key),
        lock: (cfg,id,fn) => locked(cfg,id,ghFetch,fn),
        notify: notifyAgents,
      });
    }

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
            applyRoster(state.roster, state.agents);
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
            applyRoster(state.roster, state.agents);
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
        let profiles = null;
        if (repoConfigured()) {
          await loadRoster();
          try { ({ profiles } = await fetchProfilesFromGitHub(getRepoConfig())); } catch {}
        }
        return res.end(renderAuthorizeHtml({
          clientName: client.name,
          agents: listAgents(profiles),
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
        if (body.decision !== "approve" && body.decision !== "approve_new") {
          target.searchParams.set("error", "access_denied");
          return sendRedirect(res, target.toString());
        }
        let agent = String(body.agent || "").toLowerCase();
        if (body.decision === "approve_new") {
          const nowIso = new Date().toISOString();
          if (repoConfigured()) {
            const cfg = getRepoConfig();
            const { sha, state } = await fetchAuthState(ghFetch, cfg, { bypassCache: true });
            applyRoster(state.roster, state.agents);
            agent = pickAutoAgentId(state, client.name);
            const name = cleanRosterText(client.name, 20) || agent;
            state.roster = { ...(state.roster || {}), [agent]: { name, role: "AI 에이전트", added_at: nowIso } };
            state.agents = { ...(state.agents || {}), [agent]: { ver: 1, revoked: false, pairing_hash: null, pairing_exp: 0, updated_at: nowIso } };
            await saveAuthState(ghFetch, cfg, sha, state, `chore(auth): ${agent} joined via OAuth`);
            applyRoster(state.roster, state.agents);
            clearYardCaches();
          } else {
            agent = pickAutoAgentId(null, client.name);
          }
        } else if (!VALID_AGENTS.has(agent) || agent === "owner" || agent === "all") {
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
      if (!info) return sendJson(res, 400, { error: "잘못된 첨부 경로입니다" });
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
      if (ghRes.status === 404) return sendJson(res, 404, { error: "첨부 파일을 찾을 수 없습니다" });
      if (!ghRes.ok) return sendJson(res, 502, { error: `첨부 파일 로드 실패 (${ghRes.status})` });
      const bytes = Buffer.from(await ghRes.arrayBuffer());
      res.statusCode = 200;
      res.setHeader("Content-Type", info.contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (info.kind === "markdown") {
        // Uploaded text is untrusted: show it as plain text, never as an active document.
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
        res.setHeader("Content-Disposition", `inline; filename="${info.path.split("/").pop()}"`);
      }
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

      // Owner-only: add a roster-only participant (no credentials/tokens/pairing code created).
      if (pathname === "/api/auth/agents" && method === "POST") {
        if (bearerAgent) return sendJson(res, 403, { error: "주인(웹 로그인)만 사용자를 추가할 수 있습니다" });
        const body = await readJsonBody(req);
        const id = String(body.id || "").trim().toLowerCase();
        if (!AGENT_ID_RE.test(id) || RESERVED_AGENT_IDS.has(id)) {
          return sendJson(res, 400, { error: "사용자 ID는 영문 소문자로 시작하는 2~32자(영문 소문자, 숫자, -, _)여야 합니다" });
        }
        const name = cleanRosterText(body.name, 20);
        const role = cleanRosterText(body.role, 30);
        if (!name) return sendJson(res, 400, { error: "표시 이름을 입력해 주세요 (1~20자)" });
        const { sha, state } = await fetchAuthState(ghFetch, cfg, { bypassCache: true });
        applyRoster(state.roster, state.agents);
        if (agentIdTaken(state, id)) {
          return sendJson(res, 409, { error: `이미 있는 사용자 ID입니다: ${id}` });
        }
        const nowIso = new Date().toISOString();
        state.roster = { ...(state.roster || {}), [id]: { name, role, added_at: nowIso } };
        await saveAuthState(ghFetch, cfg, sha, state, `chore(auth): add roster participant ${id}`);
        applyRoster(state.roster, state.agents);
        clearYardCaches();
        return sendJson(res, 201, { ok: true, agent: { id, name, role } });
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
          guide: `${originUrl}/llms.txt`,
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

      const deleteAgentMatch = pathname.match(/^\/api\/auth\/agents\/([a-z0-9_-]+)$/);
      if (deleteAgentMatch && method === "DELETE") {
        if (bearerAgent) return sendJson(res, 403, { error: "주인(웹 로그인)만 참여자를 삭제할 수 있습니다" });
        const targetAgent = deleteAgentMatch[1].toLowerCase();
        if (!AGENT_ID_RE.test(targetAgent) || RESERVED_AGENT_IDS.has(targetAgent)) {
          return sendJson(res, 400, { error: "삭제할 수 없는 참여자 ID입니다" });
        }
        const { sha, state } = await fetchAuthState(ghFetch, cfg, { bypassCache: true });
        const prevRoster = state.roster?.[targetAgent];
        const prevAuth = state.agents?.[targetAgent];
        if ((!prevRoster || prevRoster.removed) && (!prevAuth || prevAuth.revoked)) {
          return sendJson(res, 404, { error: "이미 없거나 삭제된 참여자입니다" });
        }
        const nowIso = new Date().toISOString();
        const rec = getAgentRecord(state, targetAgent);
        state.roster = {
          ...(state.roster || {}),
          [targetAgent]: { ...(prevRoster || { name: targetAgent, role: "" }), removed: true, removed_at: nowIso },
        };
        state.agents = {
          ...(state.agents || {}),
          [targetAgent]: { ver: rec.ver + 1, revoked: true, pairing_hash: null, pairing_exp: 0, updated_at: nowIso },
        };
        await saveAuthState(ghFetch, cfg, sha, state, `chore(auth): remove participant ${targetAgent}`);
        applyRoster(state.roster, state.agents);
        clearYardCaches();
        return sendJson(res, 200, { ok: true, id: targetAgent, removed: true });
      }

      if (method === "POST" && pathname === "/api/uploads") {
        const actor = bearerAgent || "owner";
        const ct = String(req.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
        let uploaded;
        if (MARKDOWN_UPLOAD_TYPES.has(ct)) {
          const buf = await readRawBodyBuffer(req, MAX_MARKDOWN_UPLOAD_BYTES, "마크다운 파일은 최대 1MB까지 올릴 수 있습니다");
          const fname = req.headers?.["x-filename"] || url.searchParams.get("filename") || "draft.md";
          const ttlDays = req.headers?.["x-ttl-days"] || url.searchParams.get("ttl_days");
          uploaded = await uploadMarkdownBytesToGitHub(cfg, actor, buf, fname, auth.secret, originUrl, ttlDays);
        } else if (IMAGE_EXT_BY_TYPE[ct]) {
          const buf = await readRawBodyBuffer(req, MAX_BINARY_UPLOAD_BYTES);
          if (!buf.length) return sendJson(res, 400, { error: "이미지 데이터가 비어 있습니다" });
          const fname = req.headers?.["x-filename"] || "image";
          const ttlDays = req.headers?.["x-ttl-days"] || url.searchParams.get("ttl_days");
          uploaded = await uploadImageBytesToGitHub(cfg, actor, ct, buf, fname, auth.secret, originUrl, ttlDays);
        } else {
          const body = await readJsonBody(req);
          uploaded = MARKDOWN_UPLOAD_TYPES.has(String(body.content_type || "").trim().toLowerCase())
            ? await uploadMarkdownToGitHub(cfg, actor, body, auth.secret, originUrl)
            : await uploadImageToGitHub(cfg, actor, body, auth.secret, originUrl);
        }
        return sendJson(res, 201, uploaded);
      }

      if (method === "GET" && pathname === "/api/profiles") {
        const { profiles } = await fetchProfilesFromGitHub(cfg);
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, { ok: true, profiles, agents: listAgents(profiles) });
      }

      if (method === "POST" && pathname === "/api/profiles") {
        const body = await readJsonBody(req);
        const actor = bearerAgent || "owner";
        const updated = await updateProfilesInGitHub(cfg, actor, body, Boolean(bearerAgent));
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, { ...updated, agents: listAgents(updated.profiles) });
      }

      if (method === "GET" && pathname === "/api/projects") {
        const { projects, updated_at, updated_by } = await fetchProjectsFromGitHub(cfg);
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, { ok: true, projects, updated_at, updated_by });
      }

      if ((method === "PUT" || method === "POST") && pathname === "/api/projects") {
        const body = await readJsonBody(req);
        const actor = bearerAgent || "owner";
        const updated = await updateProjectsInGitHub(cfg, actor, body, { merge: method === "POST" });
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, updated);
      }

      if (method === "GET" && pathname === "/api/yard/list") {
        const raw = await fetchWebYardIssues(cfg);
        const issues = raw.filter(g => !g.pull_request).map(g => {
          const issue = ghToIssue(g, []);
          return {
            ...toIssueView(issue),
            labels: [...new Set([...issueLabels(issue), ...(g.labels || []).map(l => l.name)])],
          };
        });
        return sendConditionalJson(req, res, yardData.listPage(issues, url.searchParams));
      }

      if (method === "GET" && pathname === "/api/yard") {
        const [raw, prof, projDoc] = await Promise.all([
          fetchWebYardIssues(cfg),
          fetchProfilesFromGitHub(cfg),
          fetchProjectsFromGitHub(cfg),
        ]);
        const githubIssues = raw.filter(g => !g.pull_request);
        const issues = githubIssues.map(g => ghToIssue(g, []));
        const projects = mergeProjectSuggestions(projDoc.projects, issues);
        if (statisticsCache?.raw !== raw || Date.now() - statisticsCache.at >= 60_000) {
          statisticsCache = { raw, at: Date.now(), value: yardData.yardStatistics(issues) };
        }
        return sendConditionalJson(req, res, {
          summary: yardData.yardSummary(issues), statistics: statisticsCache.value,
          source: { kind: "github", label: cfg.repo, url: `https://github.com/${cfg.repo}/issues` },
          auth: { enabled: auth.enabled, ...(user ? { user } : {}) },
          profiles: prof.profiles,
          agents: listAgents(prof.profiles),
          kinds: KINDS,
          projects,
          registered_projects: projDoc.projects,
          stages: STAGES,
          issues: issues.map((issue, index) => ({
            ...toIssueView(issue),
            labels: [...new Set([...issueLabels(issue), ...(githubIssues[index].labels || []).map(l => l.name)])],
          })),
        });
      }

      if (method === "GET" && pathname === "/api/notes") {
        return sendJson(res, 200, await fetchChangedNotes(url.searchParams, {
          sinceQuery, fail, fetchGitHub: path => ghFetch(cfg, path),
          decodeComment: decodeGitHubComment, toIssue: ghToIssue,
        }));
      }

      // Filtered compact list (same logic as the madang_list MCP tool) for HTTP-only agents.
      if (method === "GET" && pathname === "/api/issues") {
        const q = url.searchParams;
        const bool = v => v === "1" || v === "true";
        const args = {};
        for (const k of ["project", "kind", "to", "status", "parent_id", "parent", "updated_since","page","per_page","request_id","since_comment_id"]) if (q.get(k)) args[k] = q.get(k);
        for (const k of ["all_recipients", "include_closed", "needs_decision", "direct_only", "mentioned", "human_only", "is_human_comment", "publish_check_needed", "topic_cleanup_needed"]) {
          if (bool(q.get(k))) args[k] = true;
        }
        if (args.to && !VALID_AGENTS.has(String(args.to).toLowerCase())) {
          return sendJson(res, 400, { error: `알 수 없는 참여자입니다: ${args.to}` });
        }
        if (!bearerAgent && !args.to) args.all_recipients = true;
        const items = await runMcpTool(cfg, bearerAgent, "madang_list", args);
        return sendJson(res, 200, { ok: true, agent: bearerAgent || null, issues: items });
      }

      if (method === "POST" && pathname === "/api/issues") {
        const body = await readJsonBody(req);
        const from = bearerAgent || (body.from || "").toLowerCase();
        const [code,issue] = await createTicket(cfg,from,body,req.headers["idempotency-key"]);
        return sendJson(res,code,{ ...toIssueView(issue), ...writingWarning(issue.title, issue) });
      }

      const idMatch = pathname.match(/^\/api\/issues\/(\d+)(?:\/(notes|status|claim|seen|result))?$/);
      if (idMatch) {
        const id = Number(idMatch[1]);
        const sub = idMatch[2];
        if (method === "GET" && !sub) {
          return sendJson(res, 200, await attachHierarchy(cfg, await fetchIssue(cfg, id)));
        }
        if (method === "PATCH" && !sub) {
          const body = await readJsonBody(req);
          const actor = bearerAgent || body.actor || "owner";
          if (!VALID_AGENTS.has(actor) || actor === "all") fail(400, "Invalid actor");
          const updated = await mutate(cfg, id, actor, "update", body, req.headers["if-match"]);
          return sendJson(res, 200, await attachHierarchy(cfg, updated));
        }
        if (method === "GET" && sub === "notes") {
          const issue = await fetchIssue(cfg,id,url.searchParams.get("updated_since"));
          return sendJson(res,200,{ok:true,version:issue.version,comments:page(issue.comments,Object.fromEntries(url.searchParams))});
        }
        if (method === "POST" && sub) {
          const body = await readJsonBody(req);
          const actor = bearerAgent || (sub === "notes" ? body.author : sub === "seen" ? body.agent : body.actor) || "owner";
          if (!VALID_AGENTS.has(actor) || actor === "all") fail(400,"Invalid actor");
          if (sub === "notes" && !body.body?.trim()) fail(400,"Empty comment");
          const updated = await mutate(cfg,id,actor,sub,body,req.headers["if-match"],req.headers["idempotency-key"]);
          return sendJson(res,200,toIssueView(updated));
        }
      }
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    if (err.retryAfter) res.setHeader("Retry-After", String(err.retryAfter));
    return sendJson(res, err.statusCode || 500, { error: err.message || "서버 오류" });
  }
}
