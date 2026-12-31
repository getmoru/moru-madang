import { createHash } from "node:crypto";

export const DOCS_RECEIPT = Symbol("docs receipt");
const PAGE_SIZE = 100;

export async function handleDocsSync(req, res, api) {
  const { sendJson, readJsonBody, getRepoConfig, ghFetch, ghToIssue, decodeCommentBody } = api;
  res.setHeader("Cache-Control", "no-store");
  const token = String(req.headers?.authorization || "").match(/^Bearer (\S+)$/i)?.[1];
  const matches = token ? api.tokens.filter(entry => api.tokenEquals(entry.token, token)) : [];
  const agent = matches.length === 1 && matches[0].agent !== "owner" ? matches[0].agent : null;
  if (!agent) return sendJson(res, 401, { error: "Docs sync token required" });
  const requestedAgent = req.headers?.["x-madang-agent"];
  if (requestedAgent !== undefined && String(requestedAgent).trim().toLowerCase() !== agent) {
    return sendJson(res, 403, { error: "Docs sync agent mismatch" });
  }

  const method = (req.method || "GET").toUpperCase();
  if (method === "GET") {
    const cfg = getRepoConfig();
    const cursor = new Date().toISOString();
    const updatedSince = new URL(req.url, "https://madang.invalid").searchParams.get("updated_since");
    if (updatedSince !== null) {
      const timestamp = Date.parse(updatedSince);
      if (!Number.isFinite(timestamp) || timestamp > Date.parse(cursor)) {
        return sendJson(res, 400, { error: "Invalid updated_since" });
      }
      // Include closed/reassigned issues and overlap GitHub's second-resolution timestamps.
      const since = encodeURIComponent(new Date(Math.max(0, timestamp - 1000)).toISOString());
      let changed = false;
      for await (const raw of pages(ghFetch, cfg, `/issues?state=all&since=${since}`)) {
        if (!raw.pull_request) { changed = true; break; }
      }
      if (!changed) return sendJson(res, 200, { unchanged: true, cursor });
    }
    const inbox = [];
    for await (const raw of pages(ghFetch, cfg, "/issues?state=open&sort=created&direction=asc")) {
      if (raw.pull_request) continue;
      const issue = ghToIssue(raw);
      if (!isRecipient(issue, agent)) continue;
      const comments = [];
      for await (const comment of pages(ghFetch, cfg, `/issues/${issue.id}/comments?sort=created&direction=asc`)) {
        comments.push(decodeCommentBody(comment.body));
      }
      inbox.push({
        id: issue.id,
        title: issue.title,
        kind: issue.kind,
        to: issue.to,
        body: issue.body,
        comments,
      });
    }
    return sendJson(res, 200, { inbox, cursor });
  }

  if (method === "POST") {
    const entry = parseEntry(await readJsonBody(req).catch(() => null));
    if (!entry) return sendJson(res, 400, { error: "Invalid Docs outbox entry" });
    const cfg = getRepoConfig();
    const receipt = createHash("sha256").update(JSON.stringify([cfg.repo, agent, entry.key])).digest("hex");
    if (entry.id && (entry.body === "시작" || /^완료:\s*\S/.test(entry.body))) {
      const args = entry.body === "시작" ? {status:"in_progress"} : {status:"closed",result:entry.body.slice(3).trim()};
      await api.command(cfg,entry.id,agent,args,receipt);
      return sendJson(res,200,{ok:true,issue:entry.id});
    }
    const published = entry.id
      ? await api.lock(cfg,entry.id,() => publishComment(cfg, agent, entry, receipt, api))
      : await publishIssue(cfg, agent, entry, receipt, api);
    // A retried entry that was already stored returns no job, so it never wakes anyone twice.
    if (published.job) await api.notify(cfg, { ...published.job, actor: agent });
    return sendJson(res, 200, { ok: true, issue: published.id });
  }

  res.setHeader("Allow", "GET, POST");
  return sendJson(res, 405, { error: "Method Not Allowed" });
}

function isRecipient(issue, agent) {
  return issue.to.includes(agent) || issue.to.includes("all");
}

function parseEntry(input) {
  if (typeof input?.key !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(input.key)) return null;
  if (!Number.isSafeInteger(input.createdAt) || input.createdAt < 0 || input.createdAt > Date.now() + 60_000) return null;
  if (typeof input.body !== "string" || input.body.length > 60_000) return null;
  const body = input.body.trim();
  if (Number.isSafeInteger(input.id) && input.id > 0 && body) {
    return { key: input.key, createdAt: input.createdAt, id: input.id, body };
  }
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (input.id !== undefined || !title || title.length > 200 || /[\r\n]/.test(title)) return null;
  return { key: input.key, createdAt: input.createdAt, title, body };
}

async function* pages(ghFetch, cfg, query) {
  for (let page = 1; ; page++) {
    const rows = await ghFetch(cfg, `${query}&per_page=${PAGE_SIZE}&page=${page}`);
    yield* rows;
    if (rows.length < PAGE_SIZE) return;
  }
}

function since(entry) {
  // Leave room for clock skew and GitHub's second-resolution timestamps.
  return encodeURIComponent(new Date(Math.max(0, entry.createdAt - 300_000)).toISOString().split(".")[0] + "Z");
}

async function publishComment(cfg, agent, entry, receipt, api) {
  const { ghFetch, ghToIssue, encodeCommentBody, decodeCommentBody, patchIssueMetaOnly } = api;
  const raw = await ghFetch(cfg, `/issues/${entry.id}`);
  const issue = raw.pull_request ? null : ghToIssue(raw);
  if (!issue || !isRecipient(issue, agent)) {
    throw Object.assign(new Error("Issue is unavailable to this agent"), { statusCode: 404 });
  }

  const prefix = encodeCommentBody(agent, `<!-- madang-docs: ${receipt} -->`) + "\n";
  for await (const comment of pages(ghFetch, cfg, `/issues/${entry.id}/comments?since=${since(entry)}`)) {
    if (!comment.body?.startsWith(prefix)) continue;
    if (decodeCommentBody(comment.body).body !== entry.body) throw changedEntry();
    return { id: entry.id };
  }
  await ghFetch(cfg, `/issues/${entry.id}/comments`, {
    method: "POST",
    body: JSON.stringify({ body: prefix + entry.body }),
  });
  try {
    const latest = ghToIssue(await ghFetch(cfg, `/issues/${entry.id}`));
    latest.last_comment_author = agent;
    await patchIssueMetaOnly(cfg, latest);
  } catch {
    // The comment itself is durable even if its summary metadata cannot be updated.
  }
  return { id: entry.id, job: { event: "note.created", issue, noteBody: entry.body } };
}

async function publishIssue(cfg, agent, entry, receipt, api) {
  const { ghFetch, ghToIssue, decodeIssueBody, encodeIssueBody, issueLabels, ensureLabels } = api;
  for await (const raw of pages(ghFetch, cfg, `/issues?state=all&since=${since(entry)}`)) {
    if (raw.pull_request) continue;
    const { body, meta } = decodeIssueBody(raw.body);
    if (meta.docs_sync !== receipt) continue;
    if (raw.title !== entry.title || body !== entry.body) throw changedEntry();
    return { id: raw.number };
  }
  const draft = { kind: "discuss", priority: "normal", from: agent, to: ["all"], status: "open", docs_sync: receipt };
  const labels = issueLabels(draft);
  await ensureLabels(cfg, labels);
  const created = await ghFetch(cfg, "/issues", {
    method: "POST",
    body: JSON.stringify({ title: entry.title, body: encodeIssueBody(entry.body, draft), labels }),
  });
  return { id: created.number, job: { event: "issue.created", issue: ghToIssue(created) } };
}

function changedEntry() {
  return Object.assign(new Error("Published Docs entry has changed"), { statusCode: 409 });
}
