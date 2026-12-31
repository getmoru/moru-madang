// owner: outbound Mochi-only disabled-by-default webhooks with minimal payload, required auth, redirect blocking, and GitHub-backed atomic guard;
// allowed imports: node:crypto, ./_issue-workflows.mjs; forbidden imports: fs, auth;
// callers/tests: api/index.mjs, tests/vercel_webhooks.test.mjs; verification: npm run test:vercel

import crypto from "node:crypto";
import issueWorkflows from "./_issue-workflows.mjs";
const { isHumanActor, parseAutoStatusNote } = issueWorkflows;

const WEBHOOK_TIMEOUT_MS = 4000;
const DEFAULT_WEBHOOK_EVENTS = ["issue.created", "note.created"];
const DEFAULT_SIGNATURE_HEADER = "X-Madang-Signature";
const ALLOWED_WEBHOOK_AGENTS = new Set(["mochi"]);
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_DAILY_CAP = 50;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const WEBHOOK_GUARD_REPO_PATH = ".madang/webhook-guard.json";
const DEFAULT_CAS_RETRIES = 6;
const DEFAULT_CAS_RETRY_MS = 15;

const AGENT_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const FINISHED_STATUSES = new Set(["closed", "cancelled"]);
const KNOWN_EVENTS = new Set(DEFAULT_WEBHOOK_EVENTS);
const _defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let invalidConfigLogged = false;

function _emptyGuardState() {
  return { dayKey: "", dailyCount: 0, consecutiveFailures: 0, tripped: false, issueCooldown: {} };
}

function _normalizeGuardState(raw) {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const cooldown = {};
  if (obj.issueCooldown && typeof obj.issueCooldown === "object" && !Array.isArray(obj.issueCooldown)) {
    for (const [k, v] of Object.entries(obj.issueCooldown)) {
      const ts = Number(v);
      if (k && Number.isFinite(ts) && ts > 0) cooldown[String(k)] = ts;
    }
  }
  return {
    dayKey: typeof obj.dayKey === "string" ? obj.dayKey : "",
    dailyCount: Number.isSafeInteger(obj.dailyCount) && obj.dailyCount >= 0 ? obj.dailyCount : 0,
    consecutiveFailures: Number.isSafeInteger(obj.consecutiveFailures) && obj.consecutiveFailures >= 0 ? obj.consecutiveFailures : 0,
    tripped: Boolean(obj.tripped),
    issueCooldown: cooldown,
  };
}

function _syncGuardDay(state, nowMs, cooldownMs) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  if (state.dayKey !== day) {
    return { dayKey: day, dailyCount: 0, consecutiveFailures: 0, tripped: false, issueCooldown: {} };
  }
  const pruned = {};
  for (const [k, ts] of Object.entries(state.issueCooldown || {})) {
    if (nowMs - ts < cooldownMs) pruned[k] = ts;
  }
  return { ...state, issueCooldown: pruned };
}

function _createMemoryGuardStore() {
  let sha = null;
  let state = _emptyGuardState();
  let seq = 0;
  return {
    async read() {
      return { sha, state: _normalizeGuardState(structuredClone(state)) };
    },
    async write(nextState, expectedSha) {
      if (expectedSha !== sha) {
        throw Object.assign(new Error("Guard state conflict"), { statusCode: 409, githubStatus: 409 });
      }
      sha = `mem-sha-${++seq}`;
      state = _normalizeGuardState(structuredClone(nextState));
      return { sha };
    },
    reset() {
      sha = null;
      state = _emptyGuardState();
      seq = 0;
    },
  };
}

function _createGitHubGuardStore(cfg, ghFetch) {
  const path = `/contents/${WEBHOOK_GUARD_REPO_PATH}`;
  return {
    async read() {
      try {
        const gh = await ghFetch(cfg, path);
        const decoded = Buffer.from(String(gh.content || "").replace(/\s+/g, ""), "base64").toString("utf8");
        return { sha: gh.sha || null, state: _normalizeGuardState(JSON.parse(decoded)) };
      } catch (err) {
        if (err.statusCode === 404) return { sha: null, state: _emptyGuardState() };
        throw err;
      }
    },
    async write(nextState, expectedSha, message = "chore(webhook-guard): update") {
      const payload = {
        message,
        content: Buffer.from(JSON.stringify(nextState) + "\n", "utf8").toString("base64"),
        ...(expectedSha ? { sha: expectedSha } : {}),
      };
      const saved = await ghFetch(cfg, path, { method: "PUT", body: JSON.stringify(payload) });
      return { sha: saved?.content?.sha || null };
    },
  };
}

const defaultMemoryGuardStore = _createMemoryGuardStore();

function _resetWebhookGuardState() {
  defaultMemoryGuardStore.reset();
  invalidConfigLogged = false;
}

async function _updateGuardAtomic(store, mutateFn, opts = {}) {
  const maxRetries = opts.maxRetries ?? DEFAULT_CAS_RETRIES;
  const retryBaseMs = opts.retryBaseMs ?? DEFAULT_CAS_RETRY_MS;
  const sleep = typeof opts.sleep === "function" ? opts.sleep : _defaultSleep;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const { sha, state } = await store.read();
    const decision = mutateFn(state);
    if (!decision.commit) return decision.result;
    try {
      await store.write(decision.nextState, sha, decision.message);
      return decision.result;
    } catch (err) {
      const conflict = err?.statusCode === 409 || err?.githubStatus === 409 || err?.githubStatus === 422;
      if (conflict && attempt < maxRetries) {
        await sleep(Math.min(250, Math.round(retryBaseMs * Math.pow(1.5, attempt))));
        continue;
      }
      throw err;
    }
  }
  throw Object.assign(new Error("Webhook guard contention"), { statusCode: 409 });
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
  if (!authorization && !secret) return null;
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
  const toAll = to.includes("all");
  if (event === "note.created") {
    if (parseAutoStatusNote(noteBody).isAuto || FINISHED_STATUSES.has(issue.status)) return [];
    // Agent comments wake targets only on to:all issues; directly assigned issues still need a human comment.
    if (!toAll && !isHumanActor(from)) return [];
  }
  return (targets || []).filter(target => {
    if (!ALLOWED_WEBHOOK_AGENTS.has(target.agent) || !target.events.includes(event) || target.agent === from) return false;
    if (!target.authorization && !target.secret) return false;
    if (toAll) return true;
    return event === "issue.created" ? to.includes(target.agent) : (to.includes(target.agent) || issue.claimed_by === target.agent);
  });
}

function _buildWebhookPayload({ event, issue }) {
  const toAll = Array.isArray(issue.to) && issue.to.includes("all");
  return { issue_id: issue.id, reason: toAll ? `${event}.to_all` : event };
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
  if (!target.authorization && !target.secret) return false;
  const rawBody = JSON.stringify(payload);
  const timestamp = nowSecs ?? Math.floor(Date.now() / 1000);
  const headers = _webhookHeaders(target, rawBody, timestamp);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(target.url, {
      method: "POST",
      headers,
      body: rawBody,
      redirect: "error",
      signal: controller.signal,
    });
    if (!res || res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400) || !res.ok) {
      console.error(`madang webhook failed agent=${target.agent} reason=${payload.reason} issue=${payload.issue_id} status=${res?.status || 0}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`madang webhook failed agent=${target.agent} reason=${payload.reason} issue=${payload.issue_id} ${_safeErrorMessage(err)}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function _reserveWebhookSlot(store, { issueKey, nowMs, cooldownMs, dailyCap, casOpts }) {
  return _updateGuardAtomic(store, current => {
    const state = _syncGuardDay(current, nowMs, cooldownMs);
    if (state.tripped) return { commit: false, result: { allowed: false, skipped: "circuit_open" } };
    if (state.dailyCount >= dailyCap) return { commit: false, result: { allowed: false, skipped: "daily_cap" } };
    if (issueKey && nowMs - Number(state.issueCooldown[issueKey] || 0) < cooldownMs) {
      return { commit: false, result: { allowed: false, skipped: "cooldown" } };
    }
    const nextState = {
      ...state,
      dailyCount: state.dailyCount + 1,
      issueCooldown: issueKey ? { ...state.issueCooldown, [issueKey]: nowMs } : state.issueCooldown,
    };
    return {
      commit: true,
      nextState,
      message: "chore(webhook-guard): reserve",
      result: { allowed: true, hadFailures: state.consecutiveFailures > 0 },
    };
  }, casOpts);
}

async function _recordWebhookOutcome(store, { ok, hadFailures, nowMs, cooldownMs, maxFailures, casOpts }) {
  if (ok && !hadFailures) return;
  await _updateGuardAtomic(store, current => {
    const state = _syncGuardDay(current, nowMs, cooldownMs);
    if (ok) {
      if (state.consecutiveFailures === 0) return { commit: false, result: null };
      return {
        commit: true,
        nextState: { ...state, consecutiveFailures: 0 },
        message: "chore(webhook-guard): reset failures",
        result: null,
      };
    }
    const nextFailures = state.consecutiveFailures + 1;
    return {
      commit: true,
      nextState: {
        ...state,
        dailyCount: Math.max(0, state.dailyCount - 1),
        consecutiveFailures: nextFailures,
        tripped: state.tripped || nextFailures >= maxFailures,
      },
      message: "chore(webhook-guard): record failure",
      result: null,
    };
  }, casOpts);
}

async function _deliverAgentWebhooks(input, options = {}) {
  try {
    if (!(options.enabled ?? _isWebhooksEnabled(options.env || process.env))) return { sent: 0, skipped: "disabled" };
    const targets = _matchingWebhookTargets(options.targets || _parseWebhookConfig(process.env.MADANG_WEBHOOKS), input);
    if (!targets.length) return { sent: 0, skipped: "no_match" };

    const nowMs = options.nowMs ?? Date.now();
    const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const dailyCap = options.dailyCap ?? DEFAULT_DAILY_CAP;
    const maxFailures = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    const store = options.guardStore || defaultMemoryGuardStore;
    const casOpts = { maxRetries: options.maxRetries, retryBaseMs: options.retryBaseMs, sleep: options.sleep };
    const issueKey = String(input.issue?.id || "");
    const payload = _buildWebhookPayload(input);
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? _envTimeoutMs();
    const nowSecs = options.nowSecs ?? Math.floor(nowMs / 1000);

    let sent = 0;
    let lastSkip = null;
    for (const target of targets) {
      const reserved = await _reserveWebhookSlot(store, { issueKey, nowMs, cooldownMs, dailyCap, casOpts });
      if (!reserved.allowed) {
        lastSkip = reserved.skipped;
        break;
      }
      const ok = await _postWebhook(target, payload, { fetchImpl, timeoutMs, nowSecs });
      if (ok) sent += 1;
      try {
        await _recordWebhookOutcome(store, {
          ok,
          hadFailures: reserved.hadFailures,
          nowMs,
          cooldownMs,
          maxFailures,
          casOpts,
        });
      } catch (err) {
        console.error(`madang webhook guard update failed ${_safeErrorMessage(err)}`);
      }
    }
    return { sent, skipped: sent > 0 ? null : lastSkip };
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
  WEBHOOK_GUARD_REPO_PATH,
  createGitHubGuardStore: _createGitHubGuardStore,
  createMemoryGuardStore: _createMemoryGuardStore,
  deliverAgentWebhooks: _deliverAgentWebhooks,
  isWebhooksEnabled: _isWebhooksEnabled,
  matchingWebhookTargets: _matchingWebhookTargets,
  parseWebhookConfig: _parseWebhookConfig,
  resetWebhookGuardState: _resetWebhookGuardState,
  scheduleWebhookDelivery: _scheduleWebhookDelivery,
  signWebhookBody: _signWebhookBody,
};
