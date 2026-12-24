const INBOX = "===== 받은 일 =====";
const OUTBOX = "===== 보낸 답 =====";
const POSTED = "(마당에 올림)";
const STAMP = /^받은 일 갱신: [^\n]*\n/;
const RANGE_NAME = /^madang-outbox:(\d+):([\da-f-]{36})$/;
const ENTRY_LIMIT = 20;
// Posted answers kept at the bottom of a separate outbox document; older ones are pruned.
const KEEP_POSTED = 5;
// Stands in for one image or smart chip, so text offsets keep matching Docs indexes.
const OBJECT = "\uFFFC";
// Answers that cannot be posted as text are skipped, with the reason on their first line.
const HELD_NOTE = / *\(마당에 못 올림: [^()\n]*\)/;
const HOLD_OBJECT = "이미지나 스마트 칩을 지우고 글자나 링크로 적어 주세요";
const HOLD_TABLE_END = "표 바로 아래에 빈 줄을 하나 넣어 주세요";
const HOLD_TITLE = "새 글 제목을 #새글과 같은 줄에 적어 주세요";

// Run from an owner-only standalone project, manually or via a time-driven trigger.
function syncMadangDocs() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) throw new Error("Sync busy; retry after the current execution");
  try {
    const props = PropertiesService.getScriptProperties();
    const origin = props.getProperty("MADANG_ORIGIN")?.replace(/\/$/, "");
    const links = JSON.parse(props.getProperty("MADANG_DOCS_LINKS") || "[]");
    const documentIds = Array.isArray(links)
      ? links.flatMap(link => [link?.documentId, link?.outboxDocumentId].filter(id => id !== undefined))
      : [];
    if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(origin || "") ||
        !Array.isArray(links) || !links.length ||
        links.some(link => !/^[\w-]+$/.test(link?.documentId || "") ||
          typeof link.token !== "string" || !/^\S+$/.test(link.token) ||
          (link.agent !== undefined && (typeof link.agent !== "string" || !/^[a-z][a-z0-9_-]{1,31}$/.test(link.agent))) ||
          (link.outboxDocumentId !== undefined && !/^[\w-]+$/.test(String(link.outboxDocumentId))) ||
          (link.inboxComments !== undefined &&
            !(Number.isInteger(link.inboxComments) && link.inboxComments >= 0 && link.inboxComments <= 100))) ||
        new Set(documentIds).size !== documentIds.length ||
        new Set(links.map(link => link.token)).size !== links.length) {
      throw new Error("Invalid MADANG_ORIGIN or MADANG_DOCS_LINKS");
    }
    const failures = [];
    links.forEach((link, index) => {
      try {
        const failed = syncMadangDocument(origin, link);
        if (failed.length) failures.push(`document ${index + 1}: replies ${failed.join(", ")}`);
      } catch (error) {
        failures.push(`document ${index + 1}: sync interrupted (${error.message})`);
      }
    });
    if (failures.length) throw new Error(failures.join("; "));
  } finally {
    lock.releaseLock();
  }
}

// Remove the old hourly trigger in the Apps Script console before installing.
function installMadangHalfHourlyTrigger() {
  if (ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === "syncMadangDocs")) {
    throw new Error("Remove the existing syncMadangDocs trigger before installing");
  }
  ScriptApp.newTrigger("syncMadangDocs").timeBased().everyMinutes(30).create();
}

function syncMadangDocument(origin, link) {
  const { documentId, agent, outboxDocumentId } = link;
  const props = PropertiesService.getScriptProperties();
  const identity = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, origin + "\n" + (agent || "") + "\n" + link.token)
    .map(byte => (byte & 255).toString(16).padStart(2, "0")).join("");
  const stateKey = `MADANG_DOC_STATE_${documentId}`;
  const state = JSON.parse(props.getProperty(stateKey) || "{}");
  // A separate outbox document changes on its own, so its edit time joins the skip check.
  const editedAt = id => DriveApp.getFileById(id).getLastUpdated().getTime();
  let modified = editedAt(documentId);
  let outboxError;
  if (outboxDocumentId) {
    try {
      modified = `${modified}:${editedAt(outboxDocumentId)}`;
    } catch (error) {
      outboxError = error;
    }
  }
  const cursor = !outboxError && state.identity === identity && state.modified === modified ? state.cursor : undefined;
  const snapshot = madangRequest(origin, link.token, undefined, cursor, agent);
  if (snapshot.unchanged === true && cursor) {
    props.setProperty(stateKey, JSON.stringify({ identity, modified, cursor: snapshot.cursor }));
    return [];
  }
  const inbox = formatMadangInbox(snapshot.inbox, link.inboxComments);
  const stamp = `받은 일 갱신: ${Utilities.formatDate(new Date(), "Asia/Seoul", "yyyy-MM-dd HH:mm")} KST · ${snapshot.inbox.length}건\n`;

  const failed = [];
  const held = [];
  let complete = true;
  if (outboxDocumentId) {
    // The outbox document must never keep the inbox below from being refreshed.
    try {
      if (outboxError) throw outboxError;
      const queue = publishMadangOutbox(origin, link, outboxDocumentId, readMadangQueue);
      updateMadangDocument(queue.doc, outboxDocumentId, queue.requests);
      failed.push(...queue.failed.map(number => `outbox document #${number}`));
      held.push(...queue.held.map(number => `outbox document #${number} held`));
      complete = queue.complete;
      if (!queue.failed.length) pruneMadangQueue(outboxDocumentId);
    } catch (error) {
      failed.push(`outbox document (${error.message})`);
    }
  }

  // The bridge document's own outbox section keeps working, so answers left there are not lost.
  const main = publishMadangOutbox(origin, link, documentId, readMadangSections);
  failed.push(...main.failed);
  held.push(...main.held.map(number => `${number} held`));
  const { section, requests } = main;
  // Rewrite only on content changes: a new time every run would defeat the unchanged skip.
  if (!STAMP.test(section.inbox) || section.inbox.replace(STAMP, "") !== inbox) {
    if (section.inboxStart < section.inboxEnd) {
      requests.push({ deleteContentRange: { range: { startIndex: section.inboxStart, endIndex: section.inboxEnd } } });
    }
    requests.push({ insertText: { location: { index: section.inboxStart }, text: stamp + inbox } });
  }
  updateMadangDocument(main.doc, documentId, requests);
  // Use the pre-read timestamp. Concurrent edits and our own writes are seen next tick.
  // Held answers wait for a document edit, which changes that timestamp.
  if (!failed.length && complete && main.complete && snapshot.cursor) {
    props.setProperty(stateKey, JSON.stringify({ identity, modified, cursor: snapshot.cursor }));
  }
  return [...failed, ...held];
}

// Posts the pending outbox entries of one document and returns the marker edits to apply.
function publishMadangOutbox(origin, link, documentId, read) {
  let doc = Docs.Documents.get(documentId);
  let section = read(doc);
  const untracked = section.entries.filter(entry => !entry.receipt && !entry.hold);
  if (untracked.length) {
    // Persist identities before attempting any publication. Indexes move with Docs edits.
    const requests = untracked.map(({ start }) => ({
      createNamedRange: {
        name: `madang-outbox:${Date.now()}:${Utilities.getUuid()}`,
        range: { startIndex: start, endIndex: start + 1 },
      },
    }));
    updateMadangDocument(doc, documentId, requests);
    doc = Docs.Documents.get(documentId);
    section = read(doc);
  }

  const requests = [];
  const failed = [];
  const held = [];
  let attempts = 0;
  // Later entries go first in the batch, and each insert before the delete that precedes it.
  for (const entry of section.entries) {
    const dropNote = entry.note
      ? [{ deleteContentRange: { range: { startIndex: entry.note.start, endIndex: entry.note.end } } }]
      : [];
    if (entry.hold) {
      held.push(entry.number);
      const note = ` (마당에 못 올림: ${entry.hold})`;
      if (entry.note?.text !== note) {
        requests.unshift({ insertText: { location: { index: entry.headerEnd }, text: note } }, ...dropNote);
      }
      continue;
    }
    if (++attempts > ENTRY_LIMIT || !entry.receipt) continue;
    try {
      const receipt = { key: entry.receipt.key, createdAt: entry.receipt.createdAt };
      const { ok } = madangRequest(origin, link.token, { ...entry.payload, ...receipt }, undefined, link.agent);
      if (ok !== true) throw new Error("Missing receipt");
      requests.unshift({ insertText: { location: { index: entry.end }, text: ` ${POSTED}` } }, ...dropNote);
    } catch {
      requests.unshift(...dropNote);
      failed.push(entry.number);
    }
  }
  return { doc, section, requests, failed, held, complete: attempts <= ENTRY_LIMIT };
}

// Keeps a separate outbox small: answers already on Madang are removed, the newest few kept.
function pruneMadangQueue(documentId) {
  const doc = Docs.Documents.get(documentId);
  const { posted } = readMadangQueue(doc);
  const stale = posted.slice(0, Math.max(0, posted.length - KEEP_POSTED));
  if (!stale.length) return;
  const requests = [];
  for (const block of stale) {
    for (const name of block.rangeNames) requests.push({ deleteNamedRange: { name } });
  }
  for (const block of stale.slice().reverse()) {
    requests.push({ deleteContentRange: { range: { startIndex: block.start, endIndex: block.end } } });
  }
  updateMadangDocument(doc, documentId, requests);
}

function madangRequest(origin, token, payload, cursor, agent) {
  const headers = { Authorization: `Bearer ${token}` };
  if (agent) headers["X-Madang-Agent"] = agent;
  const options = {
    headers,
    followRedirects: false,
    muteHttpExceptions: true,
  };
  if (payload) Object.assign(options, {
    method: "post", contentType: "application/json", payload: JSON.stringify(payload),
  });
  const query = cursor ? `?updated_since=${encodeURIComponent(cursor)}` : "";
  const response = UrlFetchApp.fetch(`${origin}/api/docs-sync${query}`, options);
  if (response.getResponseCode() !== 200) throw new Error(`Madang HTTP ${response.getResponseCode()}`);
  return JSON.parse(response.getContentText());
}

function updateMadangDocument(doc, documentId, requests) {
  if (!requests.length) return;
  if (!doc.revisionId) throw new Error("Missing Docs revision");
  Docs.Documents.batchUpdate({ requests, writeControl: { requiredRevisionId: doc.revisionId } }, documentId);
}

function formatMadangInbox(issues, commentLimit) {
  if (!Array.isArray(issues)) throw new Error("Missing inbox");
  const line = value => String(value).replace(/[\u0000-\u001f\u2028\u2029]+/g, " ").trim();
  // Prefix every content line so embedded headings cannot become section separators.
  const quote = value => String(value).split(/\r?\n/).map(row => `> ${row}\n`).join("");
  return issues.map(issue => {
    const comments = issue.comments || [];
    // Long threads make the bridge document too large to edit; optionally keep only the latest.
    const shown = Number.isInteger(commentLimit) ? comments.slice(Math.max(0, comments.length - commentLimit)) : comments;
    const skipped = comments.length - shown.length;
    return `#${issue.id} ${line(issue.title)} (${line(issue.kind)}, ${line(issue.to.join(", "))})\n` +
      (issue.body ? `본문:\n${quote(issue.body)}` : "") +
      (skipped ? `(이전 댓글 ${skipped}개 생략)\n` : "") +
      shown.map(comment => `댓글 (${line(comment.author)}):\n${quote(comment.body)}`).join("") + "\n";
  }).join("");
}

function readMadangLines(doc) {
  return doc.body.content.filter(node => !node.sectionBreak).map(node => {
    const runs = node.paragraph?.elements;
    const text = runs?.map(run => run.textRun?.content ?? OBJECT.repeat(run.endIndex - run.startIndex || 1)).join("");
    return { start: node.startIndex, text, plain: runs?.every(run => run.textRun), table: node.table };
  });
}

function readMadangSections(doc) {
  const lines = readMadangLines(doc);
  const receivedIndex = lines.findIndex(line => line.text?.trim() === INBOX);
  const sentIndex = lines.findIndex((line, index) => index > receivedIndex && line.text?.trim() === OUTBOX);
  if (receivedIndex < 0 || sentIndex < 0) {
    throw new Error("Expected inbox and outbox headings in order");
  }
  const received = lines[receivedIndex];
  const sent = lines[sentIndex];
  const contents = lines.slice(receivedIndex, sentIndex);
  const outbox = lines.slice(sentIndex + 1);
  if (![...contents, sent].every(line => line.plain && line.text.endsWith("\n"))) {
    throw new Error("Use plain paragraphs in the inbox section");
  }
  return {
    inboxStart: received.start + received.text.length,
    inboxEnd: sent.start,
    inbox: contents.slice(1).map(line => line.text).join(""),
    ...parseMadangOutbox(outbox, doc),
  };
}

// A separate outbox document: entries after an optional outbox heading, else the whole body.
function readMadangQueue(doc) {
  const lines = readMadangLines(doc);
  const sentIndex = lines.findIndex(line => line.text?.trim() === OUTBOX);
  return parseMadangOutbox(lines.slice(sentIndex + 1), doc);
}

function parseMadangOutbox(outbox, doc) {
  const receipts = readMadangReceipts(doc.namedRanges || {});
  const last = outbox.at(-1);
  // The final newline of a document cannot be deleted.
  const bodyEnd = last?.text ? last.start + last.text.length - 1 : 0;
  const blocks = [];
  let active;
  for (const row of outbox) {
    const header = row.text?.match(/^([ \uFFFC]*)(#(?:[1-9]\d*|새글))(?=[\s\uFFFC]|$)/);
    if (header) {
      if (active) blocks.push(active);
      const note = row.text.match(HELD_NOTE);
      active = {
        blockStart: row.start,
        start: row.start + header[1].length,
        marker: header[2],
        text: row.text.replace(HELD_NOTE, "").slice(header[0].length),
        headerEnd: row.start + row.text.trimEnd().length,
        note: note && { text: note[0], start: row.start + note.index, end: row.start + note.index + note[0].length },
      };
    }
    if (!active) continue;
    // The posted marker needs a paragraph: after a table, that is the next line, even an empty one.
    if (row.text === undefined) {
      const table = row.table && formatMadangTable(row.table);
      if (table === undefined) active.hold = active.hold || HOLD_OBJECT;
      if (active.marker === "#새글" && !active.text.trim()) active.hold = active.hold || HOLD_TITLE;
      active.text += table ?? "";
      active.end = undefined;
      active.posted = false;
      continue;
    }
    if (!header) active.text += row.text;
    if (!row.plain) active.hold = active.hold || HOLD_OBJECT;
    if (row.text.trim()) {
      active.end = row.start + row.text.trimEnd().length;
      active.posted = row.text.trimEnd().endsWith(POSTED);
    } else {
      active.end = active.end ?? row.start;
    }
  }
  if (active) blocks.push(active);
  const entries = [];
  const posted = [];
  blocks.forEach((block, index) => {
    const text = block.text.trim();
    const hold = block.hold || (block.end === undefined ? HOLD_TABLE_END : undefined);
    if (!text && !hold) return;
    if (block.posted) {
      const next = blocks[index + 1];
      posted.push({
        start: block.blockStart,
        end: next ? next.blockStart : bodyEnd,
        rangeNames: receipts.get(block.start)?.names || [],
      });
      return;
    }
    const number = entries.length + 1;
    const { start, end, headerEnd, note } = block;
    const base = { start, end, headerEnd, note, hold, number, receipt: receipts.get(start) };
    if (block.marker === "#새글") {
      const [title, ...body] = text.split("\n");
      entries.push({ ...base, payload: { title, body: body.join("\n").trim() } });
    } else {
      entries.push({ ...base, payload: { id: Number(block.marker.slice(1)), body: text } });
    }
  });
  return { entries, posted };
}

// Tables become Markdown that the board renders; undefined when a cell holds more than text.
function formatMadangTable(table) {
  const cells = (table.tableRows || []).map(row => (row.tableCells || []).map(cell => cell.content || []));
  if (!cells.flat(2).every(node => node.paragraph?.elements?.every(run => run.textRun))) return undefined;
  const rows = cells.map(row => row.map(nodes => nodes
    .map(node => node.paragraph.elements.map(run => run.textRun.content).join("").replace(/\s+/g, " ").trim())
    .filter(Boolean)));
  const width = Math.max(0, ...rows.map(row => row.length));
  // The board does not render one-column tables, so their cells become plain lines.
  if (width < 2) return `\n${rows.flat(2).join("\n")}\n\n`;
  // Neither line breaks nor escaped pipes survive in the board's table cells.
  const line = row => `| ${Array.from({ length: width }, (_, i) => (row[i] || []).join(" / ").replace(/\|/g, "｜")).join(" | ")} |`;
  const [head, ...body] = rows;
  return `\n${[line(head), `|${" --- |".repeat(width)}`, ...body.map(line)].join("\n")}\n\n`;
}

function readMadangReceipts(namedRanges) {
  const receipts = new Map();
  for (const [name, group] of Object.entries(namedRanges)) {
    const match = name.match(RANGE_NAME);
    if (!match) continue;
    for (const range of group.namedRanges) {
      const anchor = range.ranges[0]?.startIndex;
      if (anchor === undefined) continue;
      if (!receipts.has(anchor)) receipts.set(anchor, { key: match[2], createdAt: Number(match[1]), names: [] });
      const { names } = receipts.get(anchor);
      if (!names.includes(name)) names.push(name);
    }
  }
  return receipts;
}
