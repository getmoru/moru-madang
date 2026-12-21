// owner: yard-rich-text js; allowed imports: shared yard browser scope; forbidden imports: external packages and server internals; callers/tests: yard asset bundle, web UI tests; verification: node tests, Rust server tests, mobile browser
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function renderInlineMd(raw) {
  let s = esc(raw);
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    const idx = codes.length;
    codes.push(`<code class="md-code">${c}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  // Markdown images: ![alt](/api/uploads/... or https://...)
  s = s.replace(/!\[([^\]]*)\]\(((?:\/api\/uploads\/|https?:\/\/)[^)\s]+)\)/g, (_, alt, url) => {
    return `<a class="md-img-link" href="${url}" target="_blank" rel="noopener"><img class="md-img" src="${url}" alt="${alt || "image"}" loading="lazy"></a>`;
  });
  // Markdown links: [text](https://... or /api/uploads/... attachments)
  s = s.replace(/\[([^\]]+)\]\(((?:\/api\/uploads\/|https?:\/\/)[^)\s]+)\)/g, (_, label, url) => {
    return `<a class="md-link" href="${url}" target="_blank" rel="noopener">${label}</a>`;
  });
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codes[Number(i)] || "");
  return s;
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.trim());
}

function isTableSep(line) {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function stripMetaCommentsFromText(text) {
  return String(text || "")
    .replace(/(`[^`\n]+`)|<!--\s*(?:madang(?:-[a-z0-9_-]+)?|moru(?:-[a-z0-9_-]+)?)\s*:[\s\S]*?-->/gi, (match, code) => (code ? match : ""))
    .replace(/^[ \t]+\n/gm, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripMetaComments(raw) {
  if (!raw) return "";
  const text = String(raw).replace(/\r\n?/g, "\n");
  const fences = [];
  const withFences = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, match => {
    const idx = fences.length;
    fences.push(match);
    return `\u0000FENCE${idx}\u0000`;
  });
  const stripped = stripMetaCommentsFromText(withFences);
  return stripped.replace(/\u0000FENCE(\d+)\u0000/g, (_, idx) => fences[Number(idx)] || "");
}

function renderRichText(raw) {
  const cleaned = stripMetaComments(raw);
  if (!cleaned) return "";
  const text = cleaned.replace(/\r\n?/g, "\n");
  const fences = [];
  const withFences = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = fences.length;
    const cls = lang ? ` class="language-${esc(lang)}"` : "";
    fences.push(`<pre class="md-pre"><code${cls}>${esc(code.replace(/\n$/, ""))}</code></pre>`);
    return `\n\u0000FENCE${idx}\u0000\n`;
  });

  const lines = withFences.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    const fenceMatch = trimmed.match(/^\u0000FENCE(\d+)\u0000$/);
    if (fenceMatch) {
      out.push(fences[Number(fenceMatch[1])] || "");
      i++;
      continue;
    }

    const headMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headMatch) {
      const lvl = headMatch[1].length;
      out.push(`<h${lvl} class="md-h md-h${lvl}">${renderInlineMd(headMatch[2])}</h${lvl}>`);
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push(`<hr class="md-hr">`);
      i++;
      continue;
    }

    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map(h => `<th>${renderInlineMd(h)}</th>`).join("")}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map(r => `<tr>${headers.map((_, ci) => `<td>${renderInlineMd(r[ci] || "")}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(`<blockquote class="md-quote">${renderInlineMd(qLines.join("\n")).replace(/\n/g, "<br>")}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*+]\s+/, "");
        const task = content.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) {
          const checked = task[1].toLowerCase() === "x";
          items.push(`<li class="md-task">${checked ? "☑" : "☐"} ${renderInlineMd(task[2])}</li>`);
        } else {
          items.push(`<li>${renderInlineMd(content)}</li>`);
        }
        i++;
      }
      out.push(`<ul class="md-list">${items.join("")}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInlineMd(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol class="md-list">${items.join("")}</ol>`);
      continue;
    }

    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\u0000FENCE\d+\u0000$/.test(lines[i].trim()) &&
      !/^#{1,6}\s+/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim()) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      para.push(renderInlineMd(lines[i]));
      i++;
    }
    if (para.length) out.push(`<p class="md-p">${para.join("<br>")}</p>`);
  }

  return out.join("");
}

function isMarkdownFile(file) {
  return /\.(md|markdown)$/i.test(file.name || "") || /^text\/(x-)?markdown$/i.test(file.type || "");
}

async function uploadMarkdownFile(file, textarea) {
  if (file.size > 1024 * 1024) {
    toast("md 파일은 최대 1MB까지 첨부할 수 있습니다", "err");
    return;
  }
  toast("md 파일 첨부 중...");
  try {
    const resp = await fetch("/api/uploads", {
      method: "POST",
      headers: {
        "Content-Type": "text/markdown",
        "X-Filename": encodeURIComponent(file.name || "draft.md"),
      },
      body: file,
    });
    if (resp.status === 401) { location.href = "/login"; return; }
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(res.error || `첨부 실패 (${resp.status})`);
    const insert = `\n${res.markdown}\n`;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    textarea.value = textarea.value.slice(0, start) + insert + textarea.value.slice(end);
    textarea.focus();
    toast("md 파일을 첨부했습니다 (서명 링크 포함)");
  } catch (err) {
    toast(`첨부 실패: ${err.message}`, "err");
  }
}

async function uploadImageFile(file, textarea) {
  if (!file || !textarea) return;
  if (isMarkdownFile(file)) return uploadMarkdownFile(file, textarea);
  if (file.size > 4.2 * 1024 * 1024) {
    toast("이미지는 최대 4.2MB까지 업로드할 수 있습니다", "err");
    return;
  }
  toast("이미지 업로드 중...");
  try {
    const resp = await fetch("/api/uploads", {
      method: "POST",
      headers: {
        "Content-Type": file.type || "image/png",
        "X-Filename": encodeURIComponent(file.name || "image.png"),
      },
      body: file,
    });
    if (resp.status === 401) { location.href = "/login"; return; }
    const res = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(res.error || `업로드 실패 (${resp.status})`);
    const insert = `\n${res.markdown}\n`;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    textarea.value = textarea.value.slice(0, start) + insert + textarea.value.slice(end);
    textarea.focus();
    toast("이미지를 Git 저장소에 올렸습니다 (서명 URL 포함)");
  } catch (err) {
    toast(`업로드 실패: ${err.message}`, "err");
  }
}
