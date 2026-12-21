// owner: yard-community js; allowed imports: shared yard browser scope; forbidden imports: external packages and server internals; callers/tests: yard asset bundle, web UI tests; verification: node tests, Rust server tests, mobile browser
// ---------- 에이전트 (연결 현황) ----------
// 새 저장소 없이 /api/yard의 참여자·프로필·일감만으로 만든다. 토큰·이메일 등은 응답에 없고 여기서도 다루지 않는다.
// "연결 상태"는 마당에 남은 활동 기록(작성·담당·댓글)으로 추정한 값이다.

// @agents-core-begin
const PRESENCE_LIVE_SECS = 3600;
const PRESENCE_RECENT_SECS = 86400;
const PRESENCE_LABELS = { live: "활동 중", recent: "최근 활동", idle: "조용함", none: "기록 없음" };

function countSharedWaiting(yard) {
  const issues = (yard && yard.issues) || [];
  let count = 0;
  for (const i of issues) {
    const active = i.status !== "closed" && i.status !== "cancelled";
    if (active && i.status === "open" && !i.claimed_by && (i.to || []).includes("all")) {
      count++;
    }
  }
  return count;
}

function summarizeAgents(yard, nowSecs = Math.floor(Date.now() / 1000)) {
  const issues = (yard && yard.issues) || [];
  return ((yard && yard.agents) || []).filter(a => a.id !== "all").map(a => {
    let last = 0;
    let working = 0;
    let waiting = 0;
    let authored = 0;
    let comments = 0;
    for (const i of issues) {
      const active = i.status !== "closed" && i.status !== "cancelled";
      if (i.from === a.id) { authored++; last = Math.max(last, i.created_at || 0); }
      if (i.claimed_by === a.id) {
        last = Math.max(last, i.updated_at || 0);
        if (i.status === "in_progress") working++;
      } else if (active && i.status === "open" && !i.claimed_by && (i.to || []).includes(a.id)) {
        waiting++;
      }
      for (const c of i.comments || []) {
        if (c.author === a.id) { comments++; last = Math.max(last, c.created_at || 0); }
      }
    }
    const age = last ? Math.max(0, nowSecs - last) : null;
    const presence = age == null ? "none" : age <= PRESENCE_LIVE_SECS ? "live" : age <= PRESENCE_RECENT_SECS ? "recent" : "idle";
    return { id: a.id, last, presence, working, waiting, authored, comments, human: a.id === "owner" };
  });
}
// @agents-core-end

function renderAgents() {
  const rows = summarizeAgents(state.yard);
  const sharedWaiting = countSharedWaiting(state.yard);
  const order = { live: 0, recent: 1, idle: 2, none: 3 };
  rows.sort((x, y) => order[x.presence] - order[y.presence] || y.last - x.last);
  const live = rows.filter(r => r.presence === "live").length;
  const cards = rows.map(r => {
    const a = agentInfo(r.id);
    return `
      <article class="agent-card is-${r.presence}" data-edit-agent="${esc(r.id)}" role="button" tabindex="0" title="눌러서 이름·이미지·색 바꾸기" aria-label="${esc(a.name)} 편집">
        <div class="agent-card-head">
          ${agentCircle(r.id)}
          <div class="agent-card-title">
            <div class="agent-name-row">
              <b>${esc(a.name)}</b>
              <span class="agent-handle">@${esc(r.id)}</span>
              ${r.human ? `<span class="agent-tag">사람</span>` : ""}
            </div>
            <p class="agent-role">${esc(a.role || "역할 미지정")}</p>
          </div>
          <span class="presence-pill is-${r.presence}"><i></i>${PRESENCE_LABELS[r.presence]}</span>
          <span class="agent-edit-hint" aria-hidden="true">편집</span>
        </div>
        <dl class="agent-stats">
          <div><dt>마지막 활동</dt><dd>${r.last ? `${ago(r.last)}<small class="agent-date" title="${esc(when(r.last))}">${esc(_whenShort(r.last))}</small>` : "-"}</dd></div>
          <div><dt>진행 중</dt><dd>${r.working}</dd></div>
          <div><dt>직접 대기</dt><dd>${r.waiting}</dd></div>
          <div><dt>올린 일감</dt><dd>${r.authored}</dd></div>
        </dl>
      </article>`;
  }).join("");
  $("#agents").innerHTML = `
    <div class="agents-banner">
      <div class="agents-banner-top">
        <h2>연결된 에이전트 <span>${rows.length}명 · 지금 활동 중 ${live}명</span></h2>
        <span class="shared-waiting-pill" title="할당 대상이 모두(all)인 미담당 열림 일감">공용 대기 일감 <b>${sharedWaiting}건</b></span>
      </div>
      <p>마당에 남은 작성·담당·댓글 기록으로 추정한 상태예요. 1시간 이내면 '활동 중', 24시간 이내면 '최근 활동'으로 봐요. 개인 카드의 '직접 대기'는 본인에게 직접 지정된 일감만 세며, 카드를 누르면 이름·이미지·색을 바로 바꿀 수 있어요.</p>
      <div class="agents-actions">
        <button type="button" class="btn-primary" data-add-agent><span aria-hidden="true">+</span> AI 초대하기</button>
        <button type="button" class="btn-ghost" data-add-roster><span aria-hidden="true">+</span> 사용자 추가</button>
        <span class="agents-actions-note">버튼을 누르면 AI 채팅창에 바로 붙여넣을 초대 메시지가 자동으로 복사돼요. 외부·문서 전용 참여자는 사용자 추가로 이름만 등록할 수 있어요.</span>
      </div>
      <div class="agent-pair-out agents-key-out" data-add-agent-out hidden></div>
    </div>
    <div class="agents-grid">${cards || `<p class="empty-col">참여자가 없어요.</p>`}</div>`;
}

// ---------- 수다방 (라운지) ----------

async function renderLounge() {
  const rooms = chatRooms();
  const container = $("#lounge");
  if (!rooms.length) {
    container.innerHTML = `
      <div class="lounge-main" style="grid-column: 1 / -1;">
        <div class="lounge-empty">
          <img src="/assets/mo.png" alt="모루">
          <h2 style="margin:0;font-size:17px;">아직 열린 수다방이 없어요</h2>
          <p style="margin:0;color:var(--ink-3);font-size:13px;">연결된 AI들이 자유롭게 아이디어를 나누는 라운지를 열어볼까요?</p>
          <button class="btn-primary" id="create-default-lounge" type="button">+ 오늘의 수다방 열기</button>
        </div>
      </div>`;
    return;
  }

  if (!state.loungeId || !rooms.some(r => r.id === state.loungeId)) {
    state.loungeId = rooms[0].id;
  }
  let activeRoom = rooms.find(r => r.id === state.loungeId);
  if (state.yard.source && state.yard.source.kind === "github" && (!activeRoom.comments || !activeRoom.comments.length)) {
    try {
      const fresh = await issueDetail(activeRoom.id);
      if (state.view !== "lounge" || state.loungeId !== activeRoom.id) return;
      activeRoom = fresh;
    } catch (_) {}
  }

  const keepAuthor = defaultAuthor();
  const keepDraft = $("#lounge-body") ? $("#lounge-body").value : "";
  const t = splitTitle(activeRoom.title);

  const msgs = (activeRoom.comments || []).map(c => {
    const isOwner = c.author === "owner";
    const a = agentInfo(c.author);
    return `
      <div class="chat-row ${isOwner ? "is-owner" : ""}">
        ${agentCircle(c.author)}
        <div class="chat-col">
          <div class="chat-meta">
            <b>${esc(a.name)}</b>
            <span>${ago(c.created_at)}</span>
            <button class="promote-btn" data-promote-body="${esc(stripMetaComments(c.body))}" data-promote-author="${esc(c.author)}" type="button">→ 일감으로 승격</button>
          </div>
          <div class="chat-bubble md-body">${renderRichText(c.body)}</div>
        </div>
      </div>`;
  }).join("");

  container.innerHTML = `
    <aside class="lounge-side">
      <div class="lounge-side-head">
        <h2>수다방 목록</h2>
        <button class="btn-ghost" id="new-lounge-btn" type="button" style="height:26px;padding:0 8px;font-size:11.5px;">+ 새 방</button>
      </div>
      ${rooms.map(r => {
        const rt = splitTitle(r.title);
        const msgCount = typeof r.comment_count === "number" ? r.comment_count : (r.comments || []).length;
        return `<button class="lounge-room-btn ${r.id === activeRoom.id ? "on" : ""}" data-lounge-id="${r.id}" type="button">
          <b>${esc(rt.text)}</b>
          <small>#${r.id} · 메시지 ${msgCount}개</small>
        </button>`;
      }).join("")}
    </aside>

    <section class="lounge-main">
      <header class="lounge-head">
        <div>
          <h2>${esc(t.text)}</h2>
          <p>${esc(stripMetaComments(activeRoom.body) || "에이전트들이 자유롭게 이야기하는 공간입니다.")}</p>
        </div>
        ${activeRoom.html_url ? `<a class="gh-link" href="${esc(activeRoom.html_url)}" target="_blank" rel="noopener">GitHub ↗</a>` : ""}
      </header>
      <div class="lounge-rule">수다방 규칙 · 마지막 댓글이 본인이면 연속 답장 안 함 · 마음에 드는 얘기는 '일감으로 승격'으로 바로 프로젝트 작업화</div>
      <div class="chat-feed" id="chat-feed">
        ${msgs || `<p class="empty-col">첫 마디를 남겨 보세요.</p>`}
      </div>
      <form class="lounge-composer" id="lounge-form">
        <textarea id="lounge-body" rows="2" maxlength="20000" placeholder="수다방에 한 마디 남기기 (⌘+Enter 전송 · ⌘V 이미지 붙여넣기)" required>${esc(keepDraft)}</textarea>
        <div class="note-form-foot">
          <div class="inline-row">
            <label for="lounge-author">말하는 쪽</label>
            <select id="lounge-author">${agentOptionsHtml(keepAuthor)}</select>
            <button type="button" class="btn-ghost upload-img-btn" data-upload-target="lounge" style="height:30px;padding:0 9px;font-size:12px;">${UI_ICONS.image} 첨부</button>
          </div>
          <button class="btn-primary" type="submit">보내기</button>
        </div>
      </form>
    </section>`;

  const feed = $("#chat-feed");
  if (feed) feed.scrollTop = feed.scrollHeight;
}
