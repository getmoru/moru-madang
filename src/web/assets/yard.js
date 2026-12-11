// 모루 마당 보기 전용 화면. yard-data.json 스냅샷만 읽고, 아무것도 바꾸지 않는다.
// 쓰기(POST/PUT/PATCH/DELETE)는 이 파일에 없다. 바꾸려면 Supabase 대시보드에서 한다.
"use strict";

const SAMPLE = "[예시]";
const AGENT_COLOR = {
  mochi: "#f0b98a", muse: "#b893e6", duet: "#6cb6d6", moru: "#d8b04f", owner: "#e2785c", all: "#9aa1a8",
};

const STAGE_ART = {
  open: `
    <svg viewBox="0 0 220 96" aria-hidden="true">
      <rect x="22" y="14" width="8" height="80" fill="#5a3b26"/><rect x="190" y="14" width="8" height="80" fill="#5a3b26"/>
      <rect x="14" y="20" width="192" height="9" rx="2" fill="#8a5a36"/>
      <rect x="14" y="58" width="192" height="9" rx="2" fill="#8a5a36"/>
      <g class="hang">
        <path d="M60 29 v8" stroke="#c9b48a"/><rect x="48" y="37" width="24" height="16" rx="2" fill="#d8c39a"/>
        <path d="M108 29 v12" stroke="#c9b48a"/><rect x="96" y="41" width="24" height="14" rx="2" fill="#cdb589"/>
        <path d="M150 29 v6" stroke="#c9b48a"/><rect x="138" y="35" width="24" height="17" rx="2" fill="#e2cfa6"/>
      </g>
      <rect x="40" y="70" width="30" height="20" fill="#6b4630"/><rect x="150" y="74" width="36" height="16" fill="#71492f"/>
    </svg>`,
  in_progress: `
    <svg viewBox="0 0 220 96" aria-hidden="true">
      <rect x="40" y="18" width="110" height="74" rx="6" fill="#5b3528"/>
      <g fill="#6d4031">${[0,1,2,3].map(r=>[0,1,2,3,4].map(c=>`<rect x="${44+c*21+(r%2)*10}" y="${22+r*17}" width="18" height="13" rx="1"/>`).join("")).join("")}</g>
      <rect x="60" y="48" width="70" height="40" rx="20" fill="#1a0f0b"/>
      <g class="flames">
        <path class="f1" d="M72 88 C70 70 84 66 82 52 C92 64 98 70 94 88 Z" fill="#e4572e"/>
        <path class="f2" d="M88 88 C86 66 102 62 98 46 C112 62 116 72 110 88 Z" fill="#f28a2e"/>
        <path class="f3" d="M104 88 C104 72 114 70 114 58 C122 70 124 78 120 88 Z" fill="#ffc14d"/>
      </g>
      <g class="anvil">
        <path d="M148 58 h58 c0 7 -9 11 -20 11 h-8 v8 h12 v9 h-40 v-9 h12 v-8 h-4 c-6 0 -10 -5 -10 -11 z" fill="#3f4247"/>
        <path d="M148 58 h58" stroke="#8d939b" stroke-width="2"/>
      </g>
    </svg>`,
  done: `
    <svg viewBox="0 0 220 96" aria-hidden="true">
      <g class="steam" stroke="#cfd8df" stroke-width="3" fill="none" stroke-linecap="round">
        <path class="st1" d="M70 44 c-8 -8 8 -14 0 -24"/>
        <path class="st2" d="M110 40 c-8 -8 8 -14 0 -26"/>
        <path class="st3" d="M150 44 c-8 -8 8 -14 0 -24"/>
      </g>
      <path d="M30 50 h160 l-12 40 h-136 z" fill="#6a4530"/>
      <path d="M30 50 h160" stroke="#8a5a36" stroke-width="6"/>
      <rect x="38" y="53" width="144" height="8" fill="#3f7c95"/>
      <path d="M38 57 q18 -4 36 0 t36 0 t36 0 t36 0" stroke="#86c3d8" stroke-width="2" fill="none" class="ripple"/>
      <path d="M52 66 h116 M48 78 h124" stroke="#563624" stroke-width="2"/>
    </svg>`,
  closed: `
    <svg viewBox="0 0 220 96" aria-hidden="true">
      <path d="M40 46 h140 l-14 46 h-112 z" fill="#9a7445"/>
      <g stroke="#7a5a33" stroke-width="2">
        ${[0,1,2,3,4,5,6].map(i=>`<path d="M${52+i*19} 48 l-4 42"/>`).join("")}
        <path d="M44 60 h132 M48 74 h124"/>
      </g>
      <path d="M66 46 C66 18 154 18 154 46" stroke="#7a5a33" stroke-width="5" fill="none"/>
      <g class="goods">
        <rect x="70" y="34" width="10" height="16" rx="1" fill="#9aa1a8"/>
        <path d="M96 22 l24 0 l-4 26 h-16 z" fill="#b7bec5"/>
        <rect x="134" y="30" width="18" height="20" rx="3" fill="#8d949b"/>
      </g>
    </svg>`,
  cancelled: `
    <svg viewBox="0 0 220 96" aria-hidden="true">
      <path d="M50 30 h120 l-10 52 h-100 z" fill="#8a7a68"/>
      <g stroke="#6b5a48" stroke-width="2">
        <path d="M62 32 l-6 48 M86 32 l-3 48 M110 32 l0 48 M134 32 l3 48 M158 32 l6 48"/>
        <path d="M54 48 h112 M56 66 h108"/>
      </g>
      <path d="M70 30 C70 12 150 12 150 30" stroke="#6b5a48" stroke-width="5" fill="none"/>
      <path d="M40 20 l12 6 M180 20 l-12 6" stroke="#6b5a48" stroke-width="3" stroke-linecap="round"/>
    </svg>`,
};

const state = { yard: null, focus: null, showAllClosed: false, openId: null };

// ---------- 작은 도우미 ----------

const $ = (s, el = document) => el.querySelector(s);

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function agent(id) {
  return (state.yard && state.yard.agents.find(a => a.id === id)) || { id, name: id, role: "" };
}

function avatar(id, size = "") {
  const a = agent(id);
  return `<span class="ava ${size}" style="--c:${AGENT_COLOR[id] || "#aaa"}" title="${esc(a.name)} (${esc(a.id)}) · ${esc(a.role)}">${esc(a.name)}</span>`;
}

function recipients(issue, size = "") {
  if (!issue.to.length) return `<span class="ava everyone ${size}" title="받는 쪽이 비어 있는 오래된 일감">받는 쪽 없음</span>`;
  if (issue.to.includes("all")) return `<span class="ava everyone ${size}" title="모두에게 온 일감">모두에게</span>`;
  return issue.to.map(t => avatar(t, size)).join("");
}

function splitTitle(title) {
  if (title.startsWith(SAMPLE)) return { sample: true, text: title.slice(SAMPLE.length).trim() };
  return { sample: false, text: title };
}

function ago(secs) {
  const d = Math.max(0, Math.floor(Date.now() / 1000) - secs);
  if (d < 60) return "방금";
  if (d < 3600) return `${Math.floor(d / 60)}분 전`;
  if (d < 86400) return `${Math.floor(d / 3600)}시간 전`;
  if (d < 86400 * 30) return `${Math.floor(d / 86400)}일 전`;
  return when(secs);
}

function when(secs) {
  return new Date(secs * 1000).toLocaleString("ko-KR", {
    year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  });
}

function involves(issue, who) {
  return issue.from === who || issue.to.includes("all") || issue.to.includes(who);
}

function isOverdue(issue) {
  return issue.due && issue.status !== "closed" && issue.status !== "cancelled"
    && Math.floor(Date.now() / 1000) > issue.due;
}

let toastTimer;
function toast(msg, kind = "ok") {
  const t = $("#toast");
  t.textContent = msg;
  t.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), 3200);
}

// ---------- 마당 그리기 (읽기만 한다) ----------

async function load() {
  try {
    // GET만 쓴다. 스냅샷(yard-data.json)은 madang sync가 만든다.
    const res = await fetch("yard-data.json", { cache: "no-store" });
    if (!res.ok) throw new Error("아직 동기화하지 않았습니다. madang sync를 실행해 주세요.");
    state.yard = await res.json();
    render();
    const link = $("#supabase-link");
    if (state.yard.supabase_dashboard_url) {
      link.href = state.yard.supabase_dashboard_url;
      link.hidden = false;
    } else {
      link.hidden = true;
    }
    $("#refreshed").textContent = state.yard.synced_at
      ? `마지막 동기화: ${when(state.yard.synced_at)} · 보기 전용`
      : "보기 전용";
  } catch (e) {
    $("#yard").innerHTML = `<p class="empty-spot">${esc(e.message)}</p>`;
    toast(e.message, "err");
  }
}

function render() {
  renderFolk();
  renderYard();
  if (state.openId != null) renderDrawer(state.openId);
}

function renderFolk() {
  const y = state.yard;
  const active = y.issues.filter(i => i.status !== "closed" && i.status !== "cancelled");
  const chips = [`<button class="folk-chip ${state.focus ? "" : "on"}" data-who="">
      <span class="ava everyone">모두</span><span class="folk-meta"><b>마당 전체</b><small>놓인 일감 ${active.length}</small></span></button>`];
  for (const a of y.agents) {
    const forMe = active.filter(i => i.to.includes(a.id) || i.to.includes("all")).length;
    chips.push(`<button class="folk-chip ${state.focus === a.id ? "on" : ""}" data-who="${esc(a.id)}">
      ${avatar(a.id)}<span class="folk-meta"><b>${esc(a.role)}</b><small>받을 일감 ${forMe}</small></span></button>`);
  }
  $("#folk").innerHTML = chips.join("");
  $("#folk-hint").textContent = state.focus
    ? `${agent(state.focus).name}과(와) 얽힌 일감만 밝게 보여요 (받는 쪽, 맡긴 쪽, 모두에게 온 일감)`
    : "사람을 누르면 그 사람과 얽힌 일감만 밝게 보여요";
}

function card(issue) {
  const t = splitTitle(issue.title);
  const last = issue.comments[issue.comments.length - 1];
  const faded = state.focus && !involves(issue, state.focus) ? "faded" : "";
  const tilt = ((issue.id * 37) % 7 - 3) * 0.35;
  const overdue = isOverdue(issue) ? `<span class="stamp overdue" title="기한이 지났어요">기한 지남</span>` : "";
  const kind = issue.kind && issue.kind !== "task" ? `<span class="kind-tag">${esc(issue.kind)}</span>` : "";
  const prio = issue.priority && issue.priority !== "normal" ? `<span class="kind-tag prio-${esc(issue.priority)}">${esc(issue.priority)}</span>` : "";
  return `<button class="tag st-${issue.status} ${faded}" data-id="${issue.id}" style="--tilt:${tilt}deg">
    <span class="nail" aria-hidden="true"></span>
    <div class="tag-top">
      <span class="tag-no">#${issue.id}</span>
      ${t.sample ? `<span class="stamp" title="화면을 보여 주기 위한 예시 일감">예시</span>` : ""}
      ${overdue}${kind}${prio}
      <span class="tag-time" title="${esc(when(issue.updated_at))}">${ago(issue.updated_at)}</span>
    </div>
    <h3>${esc(t.text)}</h3>
    <div class="route">
      <span class="route-part"><small>맡긴 쪽</small>${avatar(issue.from, "sm")}</span>
      <span class="route-arrow" aria-hidden="true">→</span>
      <span class="route-part"><small>받는 쪽</small><span class="ava-row">${recipients(issue, "sm")}</span></span>
    </div>
    ${last ? `<div class="slip-peek"><span class="slip-count">쪽지 ${issue.comments.length}장</span>
      <span class="slip-line"><b>${esc(agent(last.author).name)}</b> ${esc(last.body)}</span></div>`
      : `<div class="slip-peek empty"><span class="slip-count">쪽지 없음</span></div>`}
  </button>`;
}

function renderYard() {
  const y = state.yard;
  const html = [`<div class="yard-path" aria-hidden="true"></div>`];
  y.stages.forEach((s, idx) => {
    let items = y.issues.filter(i => i.status === s.status);
    const total = items.length;
    let more = "";
    if (s.status === "closed" && !state.showAllClosed && total > 4) {
      items = items.slice(0, 4);
      more = `<button class="more-btn" id="more-closed">거둔 일감 ${total - 4}개 더 보기</button>`;
    }
    const empty = {
      open: "선반이 비어 있어요.",
      in_progress: "화덕이 쉬고 있어요.",
      done: "물통에서 식히는 일감이 없어요.",
      closed: "아직 거둔 일감이 없어요.",
      cancelled: "치운 일감이 없어요.",
    }[s.status];
    html.push(`<section class="station st-${s.status}" aria-label="${esc(s.forge_name)}">
      <div class="station-art">${STAGE_ART[s.status]}</div>
      <header class="station-head">
        <span class="step">${idx + 1}</span>
        <div><h2>${esc(s.forge_name)} <span class="count">${total}</span></h2>
        <p><b>${esc(s.place)}</b> · ${esc(s.desc)}</p></div>
        <code class="raw">${esc(s.status)}</code>
      </header>
      <div class="tags">${items.length ? items.map(card).join("") : `<p class="empty-spot">${empty}</p>`}${more}</div>
    </section>`);
    if (idx < y.stages.length - 1) html.push(`<div class="step-arrow" aria-hidden="true">›</div>`);
  });
  $("#yard").innerHTML = html.join("");
}

// ---------- 일감 펼쳐 보기 (읽기만 한다) ----------

function openIssue(id) {
  state.openId = id;
  if (location.hash !== `#/issue/${id}`) history.replaceState(null, "", `#/issue/${id}`);
  renderDrawer(id);
  $("#veil").hidden = false;
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
}

function closeIssue() {
  state.openId = null;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  $("#veil").hidden = true;
  history.replaceState(null, "", location.pathname);
}

function renderDrawer(id) {
  const issue = state.yard && state.yard.issues.find(i => i.id === id);
  if (!issue) { closeIssue(); return; }
  const t = splitTitle(issue.title);
  const stage = state.yard.stages.find(s => s.status === issue.status);
  const notes = issue.comments.map((c, i) => `
    <li class="slip" style="--tilt:${(i % 2 ? 0.6 : -0.5)}deg">
      <div class="slip-head">${avatar(c.author, "sm")}<b>${esc(agent(c.author).name)}</b>
        <span class="slip-no">쪽지 #${c.id}</span><time title="${esc(when(c.created_at))}">${ago(c.created_at)}</time></div>
      <p>${esc(c.body)}</p>
    </li>`).join("");
  const metaExtra = [
    `<div><dt>종류</dt><dd>${esc(issue.kind || "task")}</dd></div>`,
    `<div><dt>우선순위</dt><dd>${esc(issue.priority || "normal")}</dd></div>`,
    issue.due ? `<div><dt>기한</dt><dd>${esc(when(issue.due))}${isOverdue(issue) ? ` <span class="stamp overdue">기한 지남</span>` : ""}</dd></div>` : "",
    issue.claimed_by ? `<div><dt>담당자</dt><dd>${avatar(issue.claimed_by)} <span>${esc(agent(issue.claimed_by).role)}</span></dd></div>` : "",
    issue.result ? `<div><dt>결과</dt><dd>${esc(issue.result)}</dd></div>` : (issue.status === "done" ? `<div><dt>결과</dt><dd>(없음)</dd></div>` : ""),
    issue.seen_by && issue.seen_by.length ? `<div><dt>읽은 쪽</dt><dd class="ava-row">${issue.seen_by.map(s => avatar(s, "sm")).join("")}</dd></div>` : "",
  ].join("");
  const nextText = issue.next && issue.next.length
    ? issue.next.map(n => `${esc(n.action)} (${esc(n.forge_name)})`).join(" · ")
    : "더 갈 곳이 없어요";
  const dash = state.yard.supabase_dashboard_url
    ? `<p class="readonly-note">이 화면은 보기 전용이에요. 바꾸려면 <a href="${esc(state.yard.supabase_dashboard_url)}" target="_blank" rel="noopener">Supabase 대시보드</a>에서 issues 테이블을 열어 주세요.</p>`
    : `<p class="readonly-note">이 화면은 보기 전용이에요. 바꾸려면 Supabase 대시보드에서 issues 테이블을 열어 주세요.</p>`;
  $("#drawer-body").innerHTML = `
    <div class="drawer-top st-${issue.status}">
      <button class="close-x" id="drawer-close" aria-label="닫기">×</button>
      <div class="drawer-stage"><span class="stage-pill st-${issue.status}">${esc(issue.forge_name)}</span>
        <span>${esc(stage ? stage.place : "")}</span><code class="raw">${esc(issue.status)}</code></div>
      <h2><span class="tag-no">#${issue.id}</span> ${esc(t.text)}</h2>
      ${t.sample ? `<p class="sample-note"><span class="stamp">예시</span> 화면을 보여 주려고 넣은 예시 일감이에요.</p>` : ""}
    </div>
    <div class="drawer-scroll">
      <dl class="meta">
        <div><dt>맡긴 쪽</dt><dd>${avatar(issue.from)} <span>${esc(agent(issue.from).role)}</span></dd></div>
        <div><dt>받는 쪽</dt><dd class="ava-row">${recipients(issue)}</dd></div>
        ${metaExtra}
        <div><dt>맡긴 때</dt><dd>${esc(when(issue.created_at))}</dd></div>
        <div><dt>마지막 손질</dt><dd>${esc(when(issue.updated_at))}</dd></div>
      </dl>
      ${issue.body ? `<div class="parchment">${esc(issue.body)}</div>` : `<div class="parchment empty">내용 없이 맡긴 일감이에요.</div>`}
      <div class="labels">${issue.labels.map(l => `<code>${esc(l)}</code>`).join("")}<small>Supabase 행에도 같은 값이 들어 있어요</small></div>

      <h3 class="sec">다음에 갈 수 있는 단계</h3>
      <p>${nextText}</p>
      ${dash}

      <h3 class="sec">붙은 쪽지 <span class="count">${issue.comments.length}</span></h3>
      ${notes ? `<ol class="slips">${notes}</ol>` : `<p class="empty-spot">아직 붙은 쪽지가 없어요.</p>`}
    </div>`;
}

// ---------- 이벤트 (읽기만 한다) ----------

document.addEventListener("click", e => {
  const who = e.target.closest(".folk-chip");
  if (who) { state.focus = who.dataset.who || null; render(); return; }
  if (e.target.closest("#more-closed")) { state.showAllClosed = true; renderYard(); return; }
  const tag = e.target.closest(".tag");
  if (tag) { openIssue(Number(tag.dataset.id)); return; }
  if (e.target.closest("#drawer-close") || e.target.id === "veil") { closeIssue(); return; }
  if (e.target.closest("#refresh-btn")) { load(); return; }
});

document.addEventListener("keydown", e => { if (e.key === "Escape" && state.openId != null) closeIssue(); });

function fromHash() {
  const m = location.hash.match(/^#\/issue\/(\d+)$/);
  if (m) openIssue(Number(m[1]));
}
window.addEventListener("hashchange", fromHash);

load().then(fromHash);
