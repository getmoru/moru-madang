// owner: issue workflow rules for auto-status blocking, decisions, editorial publish checks, and draft versioning;
// allowed imports: ./_issue-area.mjs; forbidden imports: network, fs, auth;
// callers/tests: api/index.mjs, tests/vercel_api.test.mjs, tests/vercel_workflows.test.mjs; verification: npm run test:vercel

import { issueArea } from "./_issue-area.mjs";

const AUTO_STATUS_RE = /^[ \t]*<!--\s*madang-auto:\s*status(?:\s+run=([A-Za-z0-9._-]{1,64}))?\s*-->(?:\r?\n|$)/i;
const AUTO_FAIL_RE = /(작업\s*실패|작업을\s*중단|중단했어요|중단됨|실패\s*:|상한\s*도달|\bfailed\b|\baborted\b|\bstopped\b|\btimed\s*out\b)/i;
const AUTO_START_RE = /(작업\s*시작|진행을\s*시작|재개했어요|이어서\s*진행|\bstarted\b|\bresumed\b|\brunning\b)/i;
const RUN_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TOPIC_CLEANUP_AGE_SECS = 7 * 86400;

function _fail(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

function _isHumanActor(actor) {
  return String(actor || "").toLowerCase() === "owner";
}

function _normalizeRunId(raw) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  return RUN_ID_RE.test(trimmed) ? trimmed : null;
}

function _canEditIssueMeta(issue, actor) {
  if (!issue || !actor) return false;
  return actor === "owner" || actor === issue.from || actor === issue.claimed_by
    || (Array.isArray(issue.to) && (issue.to.includes(actor) || issue.to.includes("all")));
}

function _canRecordAutoStatus(issue, actor) {
  if (!issue || issue.status !== "in_progress" || !actor) return false;
  return actor === "owner" || (Boolean(issue.claimed_by) && actor === issue.claimed_by);
}

function _parseAutoStatusNote(body) {
  const text = String(body || "");
  const match = text.match(AUTO_STATUS_RE);
  if (!match) return { isAuto: false, kind: null, runId: null };
  const runId = match[1] || null;
  const clean = text.slice(match[0].length).trim();
  if (AUTO_START_RE.test(clean) && !AUTO_FAIL_RE.test(clean)) return { isAuto: true, kind: "started", runId };
  if (AUTO_FAIL_RE.test(clean)) return { isAuto: true, kind: "failed", runId };
  return { isAuto: true, kind: "other", runId };
}

function _resolveAutoRunStart({ issue, actor, noteBody, runId = null }) {
  const parsed = _parseAutoStatusNote(noteBody);
  if (!parsed.isAuto || parsed.kind !== "started") return { matched: false, runId: null };
  if (!_canRecordAutoStatus(issue, actor)) return { matched: false, runId: null };
  const hasArgRun = runId != null && String(runId).trim() !== "";
  const argRun = _normalizeRunId(runId);
  if (hasArgRun && !argRun) return { matched: false, runId: null };
  if (argRun && parsed.runId && argRun !== parsed.runId) return { matched: false, runId: null };
  return { matched: true, runId: argRun || parsed.runId || null };
}

function _shouldBlockOnAutoStatus({ issue, actor, noteBody, runId = null, activeRun = false }) {
  const parsed = _parseAutoStatusNote(noteBody);
  if (!parsed.isAuto || parsed.kind !== "failed") return false;
  if (!_canRecordAutoStatus(issue, actor) || activeRun === true) return false;
  const hasArgRun = runId != null && String(runId).trim() !== "";
  const argRun = _normalizeRunId(runId);
  if (hasArgRun && !argRun) return false;
  if (argRun && parsed.runId && argRun !== parsed.runId) return false;
  const effectiveRun = argRun || parsed.runId;
  return Boolean(issue.active_run_id && effectiveRun && effectiveRun === issue.active_run_id);
}

function _normalizeDecisionPatch(args = {}) {
  const hasNeeds = "needs_decision" in args && args.needs_decision !== undefined;
  const hasQuestion = "decision_question" in args && args.decision_question !== undefined;
  if (!hasNeeds && !hasQuestion) return { provided: false };
  let needs_decision;
  if (hasNeeds) {
    if (typeof args.needs_decision !== "boolean") _fail(400, "needs_decision must be a boolean");
    needs_decision = args.needs_decision;
  }
  let decision_question;
  if (hasQuestion) {
    if (args.decision_question === null || String(args.decision_question).trim() === "") {
      decision_question = null;
    } else if (typeof args.decision_question === "string") {
      const clean = args.decision_question.replace(/[\r\n]+/g, " ").trim();
      if ([...clean].length > 300) _fail(400, "decision_question must be at most 300 characters");
      decision_question = clean;
    } else {
      _fail(400, "decision_question must be a string or null");
    }
  }
  if (needs_decision === false && !hasQuestion) decision_question = null;
  if (!hasNeeds && decision_question) needs_decision = true;
  return {
    provided: true,
    ...(needs_decision !== undefined ? { needs_decision } : {}),
    ...(decision_question !== undefined ? { decision_question } : {}),
  };
}

function _parseScheduledAt(raw) {
  if (raw === undefined) return { provided: false, value: null };
  if (raw === null || raw === "") return { provided: true, value: null };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) _fail(400, "Invalid scheduled_at");
    return { provided: true, value: raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw) };
  }
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) _fail(400, "Invalid scheduled_at");
    return { provided: true, value: Math.floor(ms / 1000) };
  }
  _fail(400, "Invalid scheduled_at");
}

function _validatePublishedUrl(raw) {
  if (raw === undefined) return { provided: false, value: null };
  if (raw === null || raw === "") return { provided: true, value: null };
  if (typeof raw !== "string") _fail(400, "published_url must be an https:// URL");
  const trimmed = raw.trim();
  if (trimmed.length > 2048 || !trimmed.startsWith("https://")) _fail(400, "published_url must be a valid https:// URL");
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" || !u.hostname) _fail(400, "published_url must be a valid https:// URL");
  } catch {
    _fail(400, "published_url must be a valid https:// URL");
  }
  return { provided: true, value: trimmed };
}

function _computeEditorialSignals(issue, nowSec = Math.floor(Date.now() / 1000)) {
  const active = issue.status !== "closed" && issue.status !== "cancelled";
  const area = issue.area || issueArea(issue);
  const scheduled = typeof issue.scheduled_at === "number" && issue.scheduled_at > 0 ? issue.scheduled_at : null;
  const publish_check_needed = Boolean(active && scheduled != null && scheduled <= nowSec && !issue.published_url);
  const refTs = issue.updated_at || issue.created_at || 0;
  const topic_cleanup_needed = Boolean(
    area === "editorial" && issue.kind === "discuss" && issue.status === "open"
    && refTs > 0 && (nowSec - refTs) >= TOPIC_CLEANUP_AGE_SECS
  );
  return { publish_check_needed, topic_cleanup_needed };
}

function _validateBodyEdit(body, issue, actor) {
  if (actor !== "owner" && actor !== issue.from) _fail(403, "본문 수정은 작성자 또는 주인(owner)만 할 수 있습니다");
  if (typeof body !== "string" || body.length > 20000) _fail(400, "본문은 20000자 이하의 문자열이어야 합니다");
  return body;
}

function _validateLatestCommentId(raw, issue) {
  if (raw === null || raw === "") return null;
  const id = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (!Number.isSafeInteger(id) || id <= 0) _fail(400, "latest_comment_id must be a positive integer or null");
  const comments = Array.isArray(issue.comments) ? issue.comments : [];
  if (!comments.some(c => c.id === id && (c.issue_id == null || issue.id == null || c.issue_id === issue.id))) {
    _fail(404, `댓글 #${id}를 찾을 수 없습니다`);
  }
  return id;
}

function _hasWorkflowMetaFields(args = {}) {
  for (const key of ["needs_decision", "decision_question", "scheduled_at", "published_url", "latest_comment_id"]) {
    if (key in args && args[key] !== undefined) return true;
  }
  return false;
}

function _applyWorkflowUpdate({ issue, actor, args = {}, change, transitions, nowSec = Math.floor(Date.now() / 1000) }) {
  let changed = false;
  if (_hasWorkflowMetaFields(args) && !_canEditIssueMeta(issue, actor)) {
    _fail(403, "작성자, 담당자, 수신자 또는 주인(owner)만 티켓을 수정할 수 있습니다");
  }
  const decision = _normalizeDecisionPatch(args);
  if (decision.provided) {
    if ("needs_decision" in decision) issue.needs_decision = decision.needs_decision;
    if ("decision_question" in decision) issue.decision_question = decision.decision_question;
    issue.content_updated_at = nowSec;
    changed = true;
  }
  const scheduled = _parseScheduledAt(args.scheduled_at);
  if (scheduled.provided) { issue.scheduled_at = scheduled.value; changed = true; }
  const published = _validatePublishedUrl(args.published_url);
  if (published.provided) { issue.published_url = published.value; changed = true; }
  if ("body" in args && args.body !== undefined) {
    issue.body = _validateBodyEdit(args.body, issue, actor);
    issue.content_updated_at = nowSec;
    changed = true;
  }
  if ("latest_comment_id" in args && args.latest_comment_id !== undefined) {
    issue.latest_comment_id = _validateLatestCommentId(args.latest_comment_id, issue);
    issue.content_updated_at = nowSec;
    changed = true;
  }
  if ("status" in args && args.status !== undefined) {
    const nextStatus = String(args.status || "").trim().toLowerCase();
    const nextArgs = { ...args, status: nextStatus };
    if (nextStatus === "closed" && published.provided && published.value && !("result" in args)) {
      nextArgs.result = { summary: `발행 완료: ${published.value}`, links: [published.value] };
    }
    change(issue, actor, nextArgs, transitions);
    issue.active_run_id = issue.status === "in_progress" ? _normalizeRunId(args.run_id) : null;
    issue.auto_blocked_run_id = null;
    changed = true;
  } else if (published.provided && published.value && issue.status !== "closed" && issue.status !== "cancelled") {
    const nextArgs = { ...args, status: "closed" };
    if (!("result" in args)) {
      nextArgs.result = { summary: `발행 완료: ${published.value}`, links: [published.value] };
    }
    change(issue, actor, nextArgs, transitions);
    issue.active_run_id = null;
    issue.auto_blocked_run_id = null;
    changed = true;
  }
  return changed;
}

function _isMentionedForAgent(issue, agent) {
  if (!agent || agent === "all") return false;
  const directTo = Array.isArray(issue.to) && issue.to.includes(agent);
  return directTo || (issue.claimed_by === agent && issue.last_comment_is_human === true);
}

function _filterIssuesAdvanced(issues, args = {}, targetAgent = null, nowSec = Math.floor(Date.now() / 1000)) {
  let out = issues;
  const on = v => v === true || v === "true" || v === "1";
  if (on(args.needs_decision)) out = out.filter(i => i.needs_decision === true);
  if ((on(args.direct_only) || on(args.mentioned)) && targetAgent) out = out.filter(i => _isMentionedForAgent(i, targetAgent));
  if (on(args.human_only) || on(args.is_human_comment)) {
    out = out.filter(i => i.last_comment_is_human === true || (i.comment_count === 0 && _isHumanActor(i.from)));
  }
  if (args.since_comment_id != null && args.since_comment_id !== "") {
    const sinceId = Number(args.since_comment_id);
    if (!Number.isSafeInteger(sinceId) || sinceId < 0) _fail(400, "Invalid since_comment_id");
    out = out.filter(i => Number(i.last_comment_id || 0) > sinceId);
  }
  if (on(args.publish_check_needed)) out = out.filter(i => _computeEditorialSignals(i, nowSec).publish_check_needed);
  if (on(args.topic_cleanup_needed)) out = out.filter(i => _computeEditorialSignals(i, nowSec).topic_cleanup_needed);
  return out;
}

export default {
  applyWorkflowUpdate: _applyWorkflowUpdate,
  canEditIssueMeta: _canEditIssueMeta,
  computeEditorialSignals: _computeEditorialSignals,
  filterIssuesAdvanced: _filterIssuesAdvanced,
  isHumanActor: _isHumanActor,
  isMentionedForAgent: _isMentionedForAgent,
  normalizeDecisionPatch: _normalizeDecisionPatch,
  normalizeRunId: _normalizeRunId,
  parseAutoStatusNote: _parseAutoStatusNote,
  parseScheduledAt: _parseScheduledAt,
  resolveAutoRunStart: _resolveAutoRunStart,
  shouldBlockOnAutoStatus: _shouldBlockOnAutoStatus,
  validatePublishedUrl: _validatePublishedUrl,
};
