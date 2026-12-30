import { createHash, randomUUID } from "node:crypto";
import { closeDenial } from "./_status-policy.mjs";

const DEFAULT_LOCK_LEASE_MS = 45_000;
const DEFAULT_LOCK_MAX_WAIT_MS = 5_000;
const DEFAULT_LOCK_RETRY_MS = 150;
const _defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function _conflict409(message, retryAfter = 2) {
  throw Object.assign(new Error(message), { statusCode: 409, retryAfter });
}

// GitHub Issues PATCH has no revision precondition. Serialize cooperating writers
// via the Contents API's expected blob SHA. A crashed writer leaves a short bounded lease,
// and contending writers wait briefly before returning 409 with Retry-After.
async function _lockedWithDigest(digest, cfg, key, gh, action, opts = {}) {
  const leaseMs = Number(opts.leaseMs ?? process.env.MADANG_LOCK_LEASE_MS ?? DEFAULT_LOCK_LEASE_MS);
  const maxWaitMs = Number(opts.maxWaitMs ?? process.env.MADANG_LOCK_MAX_WAIT_MS ?? DEFAULT_LOCK_MAX_WAIT_MS);
  const retryBaseMs = Number(opts.retryBaseMs ?? process.env.MADANG_LOCK_RETRY_MS ?? DEFAULT_LOCK_RETRY_MS);
  const sleep = typeof opts.sleep === "function" ? opts.sleep : _defaultSleep;
  const nowFn = typeof opts.now === "function" ? opts.now : Date.now;
  const path = "/contents/.madang/locks/" + digest(key);
  const put = (sha, value) => gh(cfg, path, { method: "PUT", body: JSON.stringify({
    sha, message: "Madang write lease", content: Buffer.from(value).toString("base64"),
  }) });
  const deadline = nowFn() + Math.max(0, maxWaitMs);
  let attempt = 0;
  let lease = null;
  while (!lease) {
    let old;
    try { old = await gh(cfg, path); } catch (e) { if (e.statusCode !== 404) throw e; }
    const expiresAt = old ? Number(Buffer.from(old.content, "base64").toString().split(":")[0]) : 0;
    const now = nowFn();
    if (old && expiresAt > now) {
      if (now >= deadline) _conflict409("Write in progress", Math.max(1, Math.min(10, Math.ceil((expiresAt - now) / 1000))));
      const delay = Math.min(Math.max(10, retryBaseMs * Math.pow(1.5, attempt)), Math.max(10, deadline - now));
      attempt += 1;
      await sleep(delay);
      continue;
    }
    try {
      lease = await put(old?.sha, (now + Math.max(1000, leaseMs)) + ":" + randomUUID());
    } catch (e) {
      if ([409, 422].includes(e.githubStatus)) {
        if (nowFn() >= deadline) _conflict409("Concurrent write", 2);
        const delay = Math.min(Math.max(10, retryBaseMs * Math.pow(1.5, attempt)), Math.max(10, deadline - nowFn()));
        attempt += 1;
        await sleep(delay);
        continue;
      }
      throw e;
    }
  }
  try { return await action(); }
  finally { try { await put(lease.content.sha, "0"); } catch {} }
}

export function ticketProtocol() {
  function fail(statusCode, message) {
    throw Object.assign(new Error(message), { statusCode });
  }
  const digest = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const record = (v, keys) => v && typeof v === "object" && !Array.isArray(v)
    && Object.keys(v).every(k => keys.includes(k));
  const text = (s, n) => typeof s === "string" && s.length && [...s].length <= n;
  function writeResult(issue, actor, input, closing = false) {
    if (!closing && actor !== "owner" && (!actor || actor !== issue.claimed_by)) fail(403, "Only claimant or owner can write result");
    const r = typeof input === "string" ? {summary: input} : input;
    if (!record(r, ["summary","links","evidence"]) || !text(r.summary,4000)
      || ("links" in r && !(Array.isArray(r.links) && r.links.length <= 20
        && r.links.every(l => typeof l === "string" && l.startsWith("https://"))))) fail(400,"Invalid result");
    const e = r.evidence;
    if ("evidence" in r && (!record(e, ["commit","pr","checks","core_version","verdict"])
      || !["passed","failed"].includes(e.verdict)
      || [e.pr,e.core_version,e.commit].some(s => s != null && typeof s !== "string")
      || (e.commit != null && !/^[0-9a-f]{7,40}$/.test(e.commit))
      || ("checks" in e && !(Array.isArray(e.checks) && e.checks.length <= 50 && e.checks.every(c =>
        record(c,["name","status"]) && text(c.name,200) && ["passed","failed","skipped"].includes(c.status)))))) fail(400,"Invalid evidence");
    issue.result = r;
    issue.verified_by = e?.verdict === "passed" ? actor : null;
  }
  function change(issue, actor, args, transitions) {
    const next = args.status;
    if (next === "in_progress") {
      if (issue.status === "blocked" && args.resume !== true) fail(409, "Blocked issue requires explicit resume");
      if (actor !== "owner" && ((issue.claimed_by && issue.claimed_by !== actor)
        || !(issue.to.includes(actor) || issue.to.includes("all")))) fail(409,"Claim conflict");
    }
    if (!(transitions[issue.status] || []).includes(next) && !(next === "in_progress" && issue.status === next))
      fail(409,"Invalid transition");
    const denied = closeDenial(issue, actor, next);
    if (denied) fail(403, denied);
    if ("result" in args && args.result !== undefined) {
      if (next !== "closed") fail(400,"Result requires closed");
      writeResult(issue,actor,args.result,true);
    }
    if (next === "open" && actor !== "owner" && actor !== issue.from) fail(403,"Author or owner required");
    if (next === "open") {
      issue.result = issue.verified_by = issue.claimed_by = null;
    }
    if (next === "in_progress") issue.claimed_by = actor;
    issue.status = next;
  }
  // Hand over (next = agent id) or release (next = null) the claim. Claimant or owner only.
  function reassign(issue, actor, next) {
    if (actor !== "owner" && actor !== issue.claimed_by) fail(403, "Only claimant or owner can reassign");
    if (issue.status === "blocked") fail(409, "Issue is blocked");
    if (issue.status !== "open" && issue.status !== "in_progress") fail(409, "Issue is finished");
    if (!issue.claimed_by) fail(409, "Not claimed");
    if (next === null) {
      // in_progress without a claimant does not exist: back to open, cleared like any open ticket.
      if (issue.status === "in_progress") issue.result = issue.verified_by = null;
      issue.status = "open";
    } else if (!issue.to.includes(next) && !issue.to.includes("all")) issue.to = [...issue.to, next];
    issue.claimed_by = next;
  }
  function seconds(raw = 0) {
    const n = Number.isFinite(+raw) ? +raw : Date.parse(raw)/1000;
    if (!Number.isFinite(n) || n < 0 || n > 8640000000000) fail(400,"Invalid updated_since");
    return Math.floor(n);
  }
  function sinceQuery(raw) {
    const n = seconds(raw);
    return n ? "&since="+encodeURIComponent(new Date((n-1)*1000).toISOString()) : "";
  }
  function page(rows, query) {
    const size = Number(query.per_page ?? 100), index = Number(query.page ?? 1);
    const since = seconds(query.updated_since);
    if (![size,index].every(n => Number.isSafeInteger(n) && n > 0) || size > 100 || !Number.isFinite(since))
      fail(400,"Invalid paging parameters");
    return rows.filter(r => r.updated_at >= Math.floor(since)).slice((index-1)*size,index*size);
  }

  const locked = (cfg, key, gh, action, opts) => _lockedWithDigest(digest, cfg, key, gh, action, opts);
  return { change, digest, fail, locked, page, reassign, sinceQuery, writeResult };
}
