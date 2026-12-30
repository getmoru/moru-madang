// owner: outbound Mochi-only disabled-by-default webhooks with cooldown, daily cap, and circuit breaker;
// allowed imports: node:crypto, ./_issue-workflows.mjs; forbidden imports: fs, auth, github storage;
// callers/tests: api/index.mjs, tests/vercel_webhooks.test.mjs; verification: npm run test:vercel

import crypto from "node:crypto";
import issueWorkflows from "./_issue-workflows.mjs";
const { isHumanActor, parseAutoStatusNote } = issueWorkflows;

const WEBHOOK_TIMEOUT_MS = 4000;
const WEBHOOK_EXCERPT_CHARS = 500;
const DEFAULT_WEBHOOK_EVENTS = ["issue.created", "note.created"];
const DEFAULT_SIGNATURE_HEADER = "X-Madang-Signature";
const ALLOWED_WEBHOOK_AGENTS = new Set(["mochi"]);
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_DAILY_CAP = 50;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

const AGENT_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const FINISHED_STATUSES = new Set(["closed", "cancelled"]);
const KNOWN_EVENTS = new Set(DEFAULT_WEBHOOK_EVENTS);

let invalidConfigLogged = false;
const guardState = {
  dayKey: "",
  dailyCount: 0,
  consecutiveFailures: 0,
  tripped: false,
  issueCooldown: new Map(),
};

function _syncGuardDay(nowMs) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  if (guardState.dayKey !== day) {
    guardState.dayKey = day;
    guardState.dailyCount = 0;
    guardState.consecutiveFailures = 0;
    guardState.tripped = false;
    guardState.issueCooldown.clear();
  }
}

function _resetWebhookGuardState() {
  guardState.dayKey = "";
  guardState.dailyCount = 0;
  guardState.consecutiveFailures = 0;
  guardState.tripped = false;
  guardState.issueCooldown.clear();
  invalidConfigLogged = false;
}

function _isWebhooksEnabled(env = process.env) {
  const flag = String(env?.MADANG_WEBHOOKS_ENABLED || "").trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function _envTimeoutMs() {
  const raw = process.env.MADANG_WEBHOOK_TIMEOUT_MS;
  if (raw == null || String(raw).trim() === "") return WEBHOOK_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(10000, Math.max(100, Math.floor(n))) : WEBHOOK_TIMEOUT_MS;
}

function _excerptText(text, limit = WEBHOOK_EXCERPT_CHARS) {
  const chars = Array.from(String(text || "").replace(/\s+/g, " ").trim());
  return chars.length <= limit ? chars.join("") : chars.slice(0, limit).join("") + "…";
}

function _allowedWebhookUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (url.protocol === "https:") return url.toString();
  return url.protocol === "http:" && local ? url.toString() : null;
}

function _headerSafe(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 2048 && !/[\r\n]/.test(value);
}

function _normalizeTarget(raw, agentHint) {
  const obj = typeof raw === "string" ? { url: raw } : raw;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const agent = String(agentHint || obj.agent || "").trim().toLowerCase();
  if (!AGENT_ID_RE.test(agent) || !ALLOWED_WEBHOOK_AGENTS.has(agent)) return null;
  const url = _allowedWebhookUrl(String(obj.url || "").trim());
  if (!url) return null;
  let events = [...DEFAULT_WEBHOOK_EVENTS];
  if (Array.isArray(obj.events)) events = obj.events.map(e => String(e).trim()).filter(e => KNOWN_EVENTS.has(e));
  const authorization = _headerSafe(obj.authorization) ? obj.authorization : null;
  if (obj.authorization != null && obj.authorization !== "" && !authorization) return null;
  const secret = typeof obj.secret === "string" && obj.secret.length > 0 && obj.secret.length <= 2048 ? obj.secret : null;
  if (obj.secret != null && obj.secret !== "" && !secret) return null;
  let signatureHeader = DEFAULT_SIGNATURE_HEADER;
  if (obj.signature_header != null && obj.signature_header !== "") {
    if (!HEADER_NAME_RE.test(String(obj.signature_header))) return null;
    signatureHeader = String(obj.signature_header);
  }
  return { agent, url, authorization, secret, events, signatureHeader };
}

function _parseWebhookConfig(raw) {
  if (raw == null || !String(raw).trim()) return [];
  let parsed;
  try { parsed = JSON.parse(String(raw)); }
  catch {
    if (!invalidConfigLogged) {
      invalidConfigLogged = true;
      console.error("MADANG_WEBHOOKS is not valid JSON; outbound webhooks are disabled");
    }
    return [];
  }
  const targets = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) { const t = _normalizeTarget(item); if (t) targets.push(t); }
  } else if (parsed && typeof parsed === "object") {
    for (const [agent, value] of Object.entries(parsed)) { const t = _normalizeTarget(value, agent); if (t) targets.push(t); }
  }
  return targets;
}

function _matchingWebhookTargets(targets, { event, issue, actor, noteBody }) {
  if (!KNOWN_EVENTS.has(event) || !issue || issue.kind === "chat") return [];
  const from = String(actor || "").toLowerCase();
  const to = Array.isArray(issue.to) ? issue.to : [];
  if (event === "note.created") {
    if (parseAutoStatusNote(noteBody).isAuto || FINISHED_STATUSES.has(issue.status) || !isHumanActor(from)) return [];
  }
  return (targets || []).filter(target => {
    if (!ALLOWED_WEBHOOK_AGENTS.has(target.agent) || !target.events.includes(event) || target.agent === from) return false;
    return event === "issue.created" ? to.includes(target.agent) : (to.includes(target.agent) || issue.claimed_by === target.agent);
  });
}

function _buildWebhookPayload({ event, issue, actor, noteBody, noteId, repo, now = new Date() }) {
  const payload = {
    event,
    timestamp: now.toISOString(),
    issue_id: issue.id,
    title: issue.title || "",
    from: actor,
    to: Array.isArray(issue.to) ? issue.to : [],
    kind: issue.kind || null,
    project: issue.project || null,
    status: issue.status || null,
    needs_decision: Boolean(issue.needs_decision),
    url: issue.html_url || (repo && issue.id ? `https://github.com/${repo}/issues/${issue.id}` : null),
    excerpt: _excerptText(event === "note.created" ? noteBody : issue.body),
  };
  if (event === "note.created" && noteId != null) payload.note_id = noteId;
  return payload;
}

function _signWebhookBody(secret, rawBody, timestamp) {
  const digest = crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

function _webhookHeaders(target, rawBody, timestamp) {
  const headers = { "Content-Type": "application/json", "User-Agent": "moru-madang-webhook" };
  if (target.authorization) headers.Authorization = target.authorization;
  if (target.secret) headers[target.signatureHeader] = _signWebhookBody(target.secret, rawBody, timestamp);
  return headers;
}

function _safeErrorMessage(err) {
  const name = err && err.name ? String(err.name) : "Error";
  const message = err && err.message ? String(err.message) : "webhook delivery failed";
  return `${name}: ${message}`.replace(/(authorization|bearer|secret|token)[=: ]+\S+/gi, "$1=[redacted]").slice(0, 180);
}

async function _postWebhook(target, payload, { fetchImpl, timeoutMs, nowSecs }) {
  const rawBody = JSON.stringify(payload);
  const timestamp = nowSecs ?? Math.floor(Date.now() / 1000);
  const headers = _webhookHeaders(target, rawBody, timestamp);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(target.url, { method: "POST", headers, body: rawBody, signal: controller.signal });
    if (!res || !res.ok) {
      console.error(`madang webhook failed agent=${target.agent} event=${payload.event} issue=${payload.issue_id} status=${res?.status || 0}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`madang webhook failed agent=${target.agent} event=${payload.event} issue=${payload.issue_id} ${_safeErrorMessage(err)}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function _deliverAgentWebhooks(input, options = {}) {
  try {
    if (!(options.enabled ?? _isWebhooksEnabled(options.env || process.env))) return { sent: 0, skipped: "disabled" };
    const nowMs = options.nowMs ?? Date.now();
    const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const dailyCap = options.dailyCap ?? DEFAULT_DAILY_CAP;
    const maxFailures = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    _syncGuardDay(nowMs);
    if (guardState.tripped) return { sent: 0, skipped: "circuit_open" };
    if (guardState.dailyCount >= dailyCap) return { sent: 0, skipped: "daily_cap" };
    const targets = _matchingWebhookTargets(options.targets || _parseWebhookConfig(process.env.MADANG_WEBHOOKS), input);
    if (!targets.length) return { sent: 0, skipped: "no_match" };
    const issueKey = String(input.issue?.id || "");
    if (issueKey && nowMs - (guardState.issueCooldown.get(issueKey) || 0) < cooldownMs) return { sent: 0, skipped: "cooldown" };

    const payload = _buildWebhookPayload({ ...input, now: new Date(nowMs) });
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? _envTimeoutMs();
    const nowSecs = options.nowSecs ?? Math.floor(nowMs / 1000);
    let sent = 0;
    for (const target of targets) {
      if (guardState.dailyCount >= dailyCap || guardState.tripped) break;
      const ok = await _postWebhook(target, payload, { fetchImpl, timeoutMs, nowSecs });
      if (ok) {
        sent += 1;
        guardState.dailyCount += 1;
        guardState.consecutiveFailures = 0;
        if (issueKey) guardState.issueCooldown.set(issueKey, nowMs);
      } else {
        guardState.consecutiveFailures += 1;
        if (guardState.consecutiveFailures >= maxFailures) guardState.tripped = true;
      }
    }
    return { sent, skipped: null };
  } catch (err) {
    console.error(`madang webhook dispatch failed ${_safeErrorMessage(err)}`);
    return { sent: 0, skipped: "error" };
  }
}

function _scheduleWebhookDelivery(work, waitUntil) {
  if (typeof waitUntil === "function") {
    try { waitUntil(work); return null; } catch {}
  }
  return work;
}

export default {
  deliverAgentWebhooks: _deliverAgentWebhooks,
  isWebhooksEnabled: _isWebhooksEnabled,
  matchingWebhookTargets: _matchingWebhookTargets,
  parseWebhookConfig: _parseWebhookConfig,
  resetWebhookGuardState: _resetWebhookGuardState,
  scheduleWebhookDelivery: _scheduleWebhookDelivery,
  signWebhookBody: _signWebhookBody,
};
