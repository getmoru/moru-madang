// owner: yard-dialogs js; allowed imports: shared yard browser scope; forbidden imports: external packages and server internals; callers/tests: yard asset bundle, web UI tests; verification: node tests, Rust server tests, mobile browser
// ---------- 상세 드로어 ----------

let lastDrawerTrigger = null;

async function openIssue(id) {
  if (typeof document !== "undefined" && document.activeElement && document.activeElement !== document.body) {
    lastDrawerTrigger = document.activeElement;
  }
  state.openId = id;
  if (location.hash !== `#/issue/${id}` || !history.state?.madangIssue) {
    history.replaceState(null, "", `#/${state.view}`);
    history.pushState({ madangIssue: true }, "", `#/issue/${id}`);
  }
  await renderDrawer(id, true);
  if (state.openId !== id) return;
  $("#veil").hidden = false;
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  const focusTarget = $("#drawer-close") || $("#drawer");
  if (focusTarget && typeof focusTarget.focus === "function") focusTarget.focus();
}

function closeIssue() {
  if (history.state?.madangIssue) history.back();
  else history.replaceState(null, "", `#/${state.view}`);
  hideIssue();
}

function hideIssue() {
  state.openId = null;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  $("#veil").hidden = true;
  if (lastDrawerTrigger && typeof lastDrawerTrigger.focus === "function") {
    lastDrawerTrigger.focus();
  }
  lastDrawerTrigger = null;
}

// Claim display with hand-over / release controls for claimed, unfinished issues.
function claimHtml(issue) {
  if (!issue.claimed_by) return `<span class="meta-muted">아직 없음</span>`;
  const pill = agentPill(issue.claimed_by, "claimed");
  if (issue.status !== "open" && issue.status !== "in_progress") return pill;
  const others = (state.yard.agents || []).filter(a => a.id !== "all" && a.id !== issue.claimed_by);
  return `${pill}
    <select id="claim-to" class="claim-select" aria-label="담당 넘겨받을 참여자">
      <option value="">담당 넘기기…</option>
      ${others.map(a => `<option value="${esc(a.id)}">${esc(agentInfo(a.id).name)}</option>`).join("")}
    </select>
    <button type="button" class="btn-ghost drawer-seen-btn" id="claim-release-btn">내려놓기</button>`;
}

function _drawerCommentsHtml(issue) {
  return issue.comments.map(c => {
    const isLatest = issue.latest_comment_id != null && issue.latest_comment_id === c.id;
    return `
    <li class="comment-item${isLatest ? " is-latest-draft" : ""}">
      <div class="comment-head">
        ${agentPill(c.author)}
        <span>#${c.id}</span>
        ${isLatest ? `<span class="pill pill-latest-draft">최신본</span>` : `<button type="button" class="btn-ghost drawer-seen-btn" data-mark-latest-comment="${c.id}">최신본 지정</button>`}
        <time title="${esc(when(c.created_at))}">${ago(c.created_at)}</time>
      </div>
      <div class="comment-body md-body">${renderRichText(c.body)}</div>
    </li>`;
  }).join("");
}

function _drawerWorkflowBoxes(issue) {
  const decisionBanner = issue.needs_decision
    ? `<div class="drawer-decision-box" role="status">
        <div class="drawer-decision-head">
          <span class="pill pill-decision">대표님 결정 필요</span>
          <button type="button" class="btn-ghost drawer-seen-btn" id="clear-decision-btn">결정 완료 해제</button>
        </div>
        ${issue.decision_question ? `<p class="drawer-decision-q">${esc(issue.decision_question)}</p>` : ""}
      </div>`
    : "";
  const publishBox = (issue.area === "editorial" || issue.scheduled_at || issue.published_url) && issue.status !== "closed" && issue.status !== "cancelled"
    ? `<div class="drawer-publish-box">
        <div class="inline-row" style="width:100%">
          <input type="url" id="publish-url-input" class="publish-url-input" placeholder="발행 주소 (https://...)" value="${esc(issue.published_url || "")}" aria-label="발행 주소">
          <button type="button" class="btn-primary" id="publish-confirm-btn">발행 확인 후 닫기</button>
        </div>
      </div>`
    : "";
  return `${decisionBanner}${publishBox}`;
}

async function renderDrawer(id, fetchFresh = false) {
  let issue = state.yard && state.yard.issues.find(i => i.id === id);
  if (fetchFresh || !issue) {
    try {
      issue = await issueDetail(id);
      if (state.openId !== id) return;
    } catch (e) {
      if (state.openId !== id) return;
      toast(e.message, "err");
      closeIssue();
      return;
    }
  }
  const t = splitTitle(issue.title);
  const kind = issue.kind || "task";
  const keepAuthor = defaultAuthor();
  const keepActor = ($("#move-actor") && $("#move-actor").value) ? $("#move-actor").value : keepAuthor;
  const keepDraft = $("#note-body") ? $("#note-body").value : "";
  const canClose = issue.next.some(n => n.status === "closed");
  const primaryNext = issue.status === "open" || issue.status === "blocked" ? "in_progress" : "closed";

  const bodyHtml = renderRichText(issue.body);
  const hIdx = buildHierarchyIndex(state.yard?.issues || []);
  const lineageHtml = renderDrawerLineage(issue, hIdx);
  const childrenHtml = renderDrawerChildrenPanel(issue, hIdx);
  const commentsHtml = _drawerCommentsHtml(issue);
  const workflowBoxesHtml = _drawerWorkflowBoxes(issue);

  $("#drawer-body").innerHTML = `
    <header class="drawer-head">
      <div class="drawer-head-row">
        <div class="drawer-badges">
          <span class="issue-no">#${issue.id}</span>
          <span class="pill pill-kind-${esc(kind)}">${esc(KIND_LABELS[kind] || kind)}</span>
          ${issue.project ? `<span class="pill pill-project-subtle">${esc(issue.project)}</span>` : ""}
          <span class="ava"><span class="status-dot st-${esc(issue.status)}"></span>${esc(STAGE_LABELS[issue.status] || issue.forge_name)}</span>
        </div>
        <div class="drawer-badges">
          ${issue.html_url ? `<a class="gh-link" href="${esc(issue.html_url)}" target="_blank" rel="noopener">GitHub ↗</a>` : ""}
          <button class="icon-btn" id="drawer-close" type="button" aria-label="닫기">${UI_ICONS.close}</button>
        </div>
      </div>
      <h2>${esc(t.text)}</h2>
      <div class="move-row" role="group" aria-label="상태 변경">
        ${issue.next.map(n => {
          const resume = issue.status === "blocked" && n.status === "in_progress";
          const label = resume ? "재개하기" : ACTION_LABELS[n.status] || n.action;
          return `<button type="button" class="move-btn to-${esc(n.status)} ${n.status === primaryNext ? "is-primary" : ""}" data-issue-id="${issue.id}" data-status="${esc(n.status)}" data-resume="${resume}">${esc(label)}</button>`;
        }).join("")}
      </div>
      <details class="move-options">
        <summary>실행 주체${canClose ? " · 완료 결과" : ""}</summary>
        <div class="inline-row">
          <label for="move-actor">실행 주체</label>
          <select id="move-actor">${agentOptionsHtml(keepActor)}</select>
        </div>
        ${canClose ? `<textarea id="result-input-text" class="result-input" aria-label="완료 결과" rows="2" placeholder="완료 시 남길 결과 요약이나 링크 (선택)">${esc(issue.result?.summary || issue.result || "")}</textarea>` : ""}
      </details>
    </header>

    <div class="drawer-scroll">
      ${lineageHtml}
      ${workflowBoxesHtml}
      <div class="body-box md-body ${bodyHtml ? "" : "empty"}">${bodyHtml || "내용이 없습니다."}</div>

      <div class="meta-wrap">
        <div class="meta-head-row">
          <span class="meta-head-label">상세 정보</span>
          <button type="button" class="btn-ghost drawer-seen-btn" id="mark-seen-btn">읽음 표시</button>
        </div>
        <dl class="meta-grid">
          <div><dt>종류</dt><dd>${renderDrawerKindSelect(issue)}</dd></div>
          <div><dt>상위 티켓</dt><dd>${renderDrawerParentMeta(issue, hIdx)}</dd></div>
          <div><dt>프로젝트</dt><dd>${issue.project ? `<span class="meta-plain">${esc(issue.project)}</span>` : `<span class="meta-muted">미지정</span>`}</dd></div>
          <div><dt>우선순위</dt><dd>${issue.priority === "high" ? `<span class="pill pill-prio-high">높음</span>` : esc(issue.priority === "low" ? "낮음" : "보통")}</dd></div>
          <div><dt>작성자</dt><dd>${agentPill(issue.from)}</dd></div>
          <div><dt>할당 대상</dt><dd>${recipientsHtml(issue)}</dd></div>
          <div><dt>담당자</dt><dd>${claimHtml(issue)}</dd></div>
          <div><dt>기한</dt><dd>${issue.due ? `${esc(when(issue.due))}${isOverdue(issue) ? ` <span class="pill pill-overdue">지남</span>` : ""}` : `<span class="meta-muted">없음</span>`}</dd></div>
          ${issue.scheduled_at ? `<div><dt>예약 시각</dt><dd>${esc(when(issue.scheduled_at))}${issue.publish_check_needed ? ` <span class="pill pill-publish-check">발행 확인 필요</span>` : ""}</dd></div>` : ""}
          ${issue.published_url ? `<div><dt>발행 주소</dt><dd><a class="gh-link" href="${esc(issue.published_url)}" target="_blank" rel="noopener">${esc(issue.published_url)}</a></dd></div>` : ""}
          ${issue.seen_by && issue.seen_by.length ? `<div><dt>읽음</dt><dd>${issue.seen_by.map(s => agentPill(s)).join("")}</dd></div>` : ""}
          <div><dt>최근 수정</dt><dd>${esc(when(issue.updated_at))}</dd></div>
        </dl>
      </div>

      ${childrenHtml}

      ${(issue.unverified || (issue.kind==="task" && issue.status==="closed" && issue.result?.evidence?.verdict!=="passed")) ? `<div class="unverified-badge" role="status">${UI_ICONS.alert}<span>검증 안 됨</span></div>` : ""}
      ${issue.result ? `<div><h3 class="sec-title">결과</h3><div class="result-box md-body">${renderRichText(issue.result.summary ?? issue.result)}</div></div>` : ""}

      <div>
        <h3 class="sec-title">논의 스레드 <span>${issue.comments.length}</span></h3>
        ${commentsHtml ? `<ol class="comments">${commentsHtml}</ol>` : `<p class="empty-col" style="padding:14px 0">아직 댓글이 없습니다.</p>`}
      </div>

      <form class="note-form" id="note-form">
        <textarea id="note-body" rows="3" maxlength="20000" placeholder="의견이나 작업 진행 상황을 남겨 주세요 (⌘+Enter 등록 · ⌘V 이미지 붙여넣기)" required>${esc(keepDraft)}</textarea>
        <div class="note-form-foot">
          <div class="inline-row">
            <label for="note-author">작성자</label>
            <select id="note-author">${agentOptionsHtml(keepAuthor)}</select>
            <button type="button" class="btn-ghost upload-img-btn" data-upload-target="note" style="height:30px;padding:0 9px;font-size:12px;">${UI_ICONS.image} 첨부</button>
          </div>
          <button class="btn-primary" type="submit">댓글 등록</button>
        </div>
      </form>

      <div class="labels-row">
        ${issue.labels.map(l => `<code>${esc(l)}</code>`).join("")}
      </div>
    </div>`;
}

// ---------- 새 일감 모달 ----------

function openLeave(prefill = {}) {
  const y = state.yard;
  const kinds = y.kinds || Object.entries(KIND_LABELS).map(([id, label]) => ({ id, label }));
  const chosenKind = prefill.kind || "task";
  $("#leave-kind").innerHTML = kinds.map(k => `
    <label class="seg-pill">
      <input type="radio" name="kind" value="${esc(k.id)}" ${k.id === chosenKind ? "checked" : ""}>
      <span>${esc(k.label)}</span>
    </label>`).join("");

  const suggestions = Array.from(new Set(
    [...(y.registered_projects || []), ...(y.projects || [])].filter(Boolean)
  )).sort();
  $("#project-suggestions").innerHTML = suggestions.map(p => `<option value="${esc(p)}">`).join("");

  const author = defaultAuthor();
  $("#leave-from").innerHTML = agentOptionsHtml(author);

  const defaultToAll = prefill.toAll !== false;
  $("#leave-to").innerHTML = `
    <label class="pick-chip"><input type="checkbox" name="to" value="all" ${defaultToAll ? "checked" : ""}><span>모두에게</span></label>`
    + y.agents.map(base => {
      const a = agentInfo(base.id);
      return `<label class="pick-chip">
        <input type="checkbox" name="to" value="${esc(a.id)}">${agentIconSmall(a)}<span>${esc(a.name)}</span>
      </label>`;
    }).join("");

  $("#leave-form").reset();
  const parentSel = $("#leave-parent");
  if (parentSel) {
    parentSel.innerHTML = parentOptionsHtml(null, prefill.parentId ?? null);
    if (prefill.parentId != null) parentSel.value = String(prefill.parentId);
  }
  if (prefill.project || state.project) {
    $("#leave-form [name=project]").value = prefill.project || state.project;
  }
  if (prefill.title) $("#leave-form [name=title]").value = prefill.title;
  if (prefill.body) $("#leave-form [name=body]").value = prefill.body;
  showHistoryDialog("leave-dialog", prefill);
  $("#leave-form [name=title]").focus();
}
