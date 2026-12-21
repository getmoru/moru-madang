// Outbound agent webhooks. Configuration lives only in MADANG_WEBHOOKS.
// Delivery never throws to the caller and never logs secrets or auth headers.

import crypto from "node:crypto";

export const WEBHOOK_TIMEOUT_MS = 4000;
export const WEBHOOK_EXCERPT_CHARS = 500;
export const DEFAULT_WEBHOOK_EVENTS = ["issue.created", "note.created"];
export const DEFAULT_SIGNATURE_HEADER = "X-Madang-Signature";

const AGENT_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const AUTO_STATUS_RE = /<!--\s*madang-auto:\s*status\s*-->/i;
const FINISHED_STATUSES = new Set(["closed", "cancelled"]);
const KNOWN_EVENTS = new Set(DEFAULT_WEBHOOK_EVENTS);

let invalidConfigLogged = false;

function envTimeoutMs() {
  const raw = process.env.MADANG_WEBHOOK_TIMEOUT_MS;
  if (raw == null || String(raw).trim() === "") return WEBHOOK_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return WEBHOOK_TIMEOUT_MS;
  return Math.min(10000, Math.max(100, Math.floor(n)));
}

export function isAutoStatusNote(body) {
  return AUTO_STATUS_RE.test(String(body || ""));
}

export function excerptText(text, limit = WEBHOOK_EXCERPT_CHARS) {
  const chars = Array.from(String(text || "").replace(/\s+/g, " ").trim());
  if (chars.length <= limit) return chars.join("");
  return chars.slice(0, limit).join("") + "…";
}

function allowedWebhookUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (url.protocol === "https:") return url.toString();
  if (url.protocol === "http:" && local) return url.toString();
  return null;
}

function headerSafe(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 2048 && !/[\r\n]/.test(value);
}

function normalizeTarget(raw, agentHint) {
  const obj = typeof raw === "string" ? { url: raw } : raw;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const agent = String(agentHint || obj.agent || "").trim().toLowerCase();
  if (!AGENT_ID_RE.test(agent) || agent === "all") return null;
  const url = allowedWebhookUrl(String(obj.url || "").trim());
  if (!url) return null;
  let events = [...DEFAULT_WEBHOOK_EVENTS];
  if (Array.isArray(obj.events)) {
    events = obj.events.map(e => String(e).trim()).filter(e => KNOWN_EVENTS.has(e));
  }
  const authorization = headerSafe(obj.authorization) ? obj.authorization : null;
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

/** Parse MADANG_WEBHOOKS. Invalid JSON disables delivery and logs once, without the raw value. */
export function parseWebhookConfig(raw) {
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
    for (const item of parsed) {
      const target = normalizeTarget(item);
      if (target) targets.push(target);
    }
  } else if (parsed && typeof parsed === "object") {
    for (const [agent, value] of Object.entries(parsed)) {
      const target = normalizeTarget(value, agent);
      if (target) targets.push(target);
    }
  }
  return targets;
}

export function resetWebhookConfigLog() {
  invalidConfigLogged = false;
}

function issueAddressedTo(issue, agent) {
  const to = Array.isArray(issue?.to) ? issue.to : [];
  return to.includes(agent) || to.includes("all") || issue?.claimed_by === agent;
}

/** Targets that should be woken for this write. */
export function matchingWebhookTargets(targets, { event, issue, actor, noteBody }) {
  if (!KNOWN_EVENTS.has(event) || !issue) return [];
  if (event === "note.created" && isAutoStatusNote(noteBody)) return [];
  if (event === "note.created" && FINISHED_STATUSES.has(issue.status)) return [];
  const from = String(actor || "").toLowerCase();
  return (targets || []).filter(target =>
    target.events.includes(event)
    && target.agent !== from
    && issueAddressedTo(issue, target.agent)
  );
}

export function buildWebhookPayload({ event, issue, actor, noteBody, noteId, repo, now = new Date() }) {
  const excerptSource = event === "note.created" ? noteBody : issue.body;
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
    url: issue.html_url || (repo && issue.id ? `https://github.com/${repo}/issues/${issue.id}` : null),
    excerpt: excerptText(excerptSource),
  };
  if (event === "note.created" && noteId != null) payload.note_id = noteId;
  return payload;
}

export function signWebhookBody(secret, rawBody, timestamp) {
  const digest = crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

export function webhookHeaders(target, rawBody, timestamp) {
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "moru-madang-webhook",
  };
  if (target.authorization) headers.Authorization = target.authorization;
  if (target.secret) headers[target.signatureHeader] = signWebhookBody(target.secret, rawBody, timestamp);
  return headers;
}

function safeErrorMessage(err) {
  const name = err && err.name ? String(err.name) : "Error";
  const message = err && err.message ? String(err.message) : "webhook delivery failed";
  return `${name}: ${message}`.replace(/(authorization|bearer|secret|token)[=: ]+\S+/gi, "$1=[redacted]").slice(0, 180);
}

async function postWebhook(target, payload, { fetchImpl, timeoutMs, nowSecs }) {
  const rawBody = JSON.stringify(payload);
  const timestamp = nowSecs ?? Math.floor(Date.now() / 1000);
  const headers = webhookHeaders(target, rawBody, timestamp);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(target.url, {
      method: "POST",
      headers,
      body: rawBody,
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      const status = res && res.status ? res.status : 0;
      console.error(`madang webhook failed agent=${target.agent} event=${payload.event} issue=${payload.issue_id} status=${status}`);
    }
  } catch (err) {
    console.error(`madang webhook failed agent=${target.agent} event=${payload.event} issue=${payload.issue_id} ${safeErrorMessage(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deliver matching webhooks. Resolves after every attempt settles.
 * Never rejects. Callers may hand the returned promise to waitUntil.
 */
export async function deliverAgentWebhooks(input, options = {}) {
  try {
    const targets = matchingWebhookTargets(
      options.targets || parseWebhookConfig(process.env.MADANG_WEBHOOKS),
      input,
    );
    if (!targets.length) return;
    const payload = buildWebhookPayload(input);
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? envTimeoutMs();
    const nowSecs = options.nowSecs;
    await Promise.allSettled(targets.map(target => postWebhook(target, payload, { fetchImpl, timeoutMs, nowSecs })));
  } catch (err) {
    console.error(`madang webhook dispatch failed ${safeErrorMessage(err)}`);
  }
}

/** Prefer platform waitUntil; otherwise the caller should await the bounded delivery. */
export function scheduleWebhookDelivery(work, waitUntil) {
  if (typeof waitUntil === "function") {
    try {
      waitUntil(work);
      return null;
    } catch {
      // Fall through and let the caller await so the serverless runtime cannot drop the POST.
    }
  }
  return work;
}
