//! 마당 정적 화면 (보기 전용).
//!
//! `madang-yard`는 이제 쓰기 API가 없는 정적 파일 서버이다. 화면은
//! `yard-data.json` 스냅샷만 읽고, 아무것도 바꾸지 않는다. 바꾸려면
//! Supabase 대시보드에서 issues 테이블을 열어야 한다.
//!
//! - `GET /`                       마당 화면 (한 장짜리 HTML + CSS + JS)
//! - `GET /assets/yard.css`        화면 스타일
//! - `GET /assets/yard.js`         화면 동작 (yard-data.json만 읽는다)
//! - `GET /yard-data.json`         스냅샷 (`madang sync`가 만든다)
//! - `GET /favicon.svg`            모루 아이콘
//!
//! 스냅샷이 없으면 화면에 "아직 동기화하지 않았습니다"가 보인다.
//! 인증이 없으므로 기본으로 127.0.0.1에만 열고, 밖으로 공개하지 않는다.

use crate::model::{Agent, Issue, Status};
use axum::http::{header, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;
use std::path::PathBuf;

const INDEX_HTML: &str = include_str!("assets/index.html");
const YARD_CSS: &str = include_str!("assets/yard.css");
const YARD_JS: &str = include_str!("assets/yard.js");
/// 모루(모루대) 모양 아이콘
const FAVICON_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#2a1b12"/><path d="M5 11h22c0 3-3 5-8 5h-1v4h4v4H10v-4h4v-4h-2c-4 0-7-2-7-5z" fill="#c9ced3"/><circle cx="25" cy="7" r="2" fill="#ff8a3d"/></svg>"##;

/// `madang-yard`가 서빙하는 정적 라우터. 상태가 없고, 쓰기 경로가 없다.
/// `dir`은 `yard-data.json` 스냅샷이 있는 데이터 디렉터리이다.
pub fn router(dir: PathBuf) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/assets/yard.css", get(css))
        .route("/assets/yard.js", get(js))
        .route("/yard-data.json", get(snapshot))
        .route("/favicon.svg", get(favicon))
        .with_state(dir)
}

// ---------- 화면에 보낼 모양 ----------

#[derive(Serialize)]
pub struct AgentView {
    pub id: &'static str,
    pub name: &'static str,
    pub role: &'static str,
}

pub fn agent_view(a: Agent) -> AgentView {
    let (name, role) = match a {
        Agent::Mochi => ("모찌", "Grok Bot"),
        Agent::Muse => ("뮤즈", "메타 뮤즈"),
        Agent::Duet => ("듀엣", "클로드 듀엣"),
        Agent::Moru => ("모루", "로컬 모루 앱"),
        Agent::Owner => ("주인", "사람"),
        Agent::All => ("모두", "모두에게"),
    };
    AgentView { id: a.as_str(), name, role }
}

#[derive(Serialize)]
pub struct StageView {
    pub status: &'static str,
    pub forge_name: &'static str,
    pub place: &'static str,
    pub desc: &'static str,
}

pub fn stage_view(s: Status) -> StageView {
    let (place, desc) = match s {
        Status::Open => ("마당 선반", "놓여 있고 아직 아무도 집지 않은 일감"),
        Status::InProgress => ("화덕", "받는 쪽이 불에 올려 두드리는 중"),
        Status::Done => ("물통", "다 만들어 식히는 중. 확인을 기다림"),
        Status::Closed => ("거둔 자리", "확인을 마치고 거둬 간 일감"),
        Status::Cancelled => ("버린 자리", "그만두기로 해서 치운 일감"),
    };
    StageView { status: s.as_str(), forge_name: s.forge_name(), place, desc }
}

#[derive(Serialize)]
pub struct NextStep {
    pub status: &'static str,
    pub forge_name: &'static str,
    /// 다음 단계 이름 (보기 전용 화면에서는 설명으로만 쓴다)
    pub action: &'static str,
}

fn action_name(from: Status, to: Status) -> &'static str {
    match to {
        Status::InProgress if from == Status::Done => "다시 화덕에 올리기",
        Status::InProgress => "화덕에 올리기",
        Status::Done => "담금질하기",
        Status::Closed => "거두기",
        Status::Cancelled => "치우기",
        Status::Open if from == Status::Closed || from == Status::Cancelled => "다시 마당에 놓기",
        Status::Open => "선반에 도로 놓기",
    }
}

#[derive(Serialize)]
pub struct IssueView {
    #[serde(flatten)]
    pub issue: Issue,
    pub forge_name: &'static str,
    pub labels: Vec<String>,
    /// 지금 상태에서 갈 수 있는 상태들 (보기 전용 화면에서는 설명으로만 쓴다)
    pub next: Vec<NextStep>,
}

pub fn issue_view(issue: Issue) -> IssueView {
    let next = Status::ALL
        .into_iter()
        .filter(|s| issue.status.can_transition_to(*s))
        .map(|s| NextStep {
            status: s.as_str(),
            forge_name: s.forge_name(),
            action: action_name(issue.status, s),
        })
        .collect();
    IssueView {
        forge_name: issue.status.forge_name(),
        labels: issue.labels(),
        next,
        issue,
    }
}

/// `madang sync`가 만드는 스냅샷(`yard-data.json`) 모양.
/// 화면은 이 파일만 읽는다. 키는 들어가지 않는다.
#[derive(Serialize)]
pub struct YardSnapshot {
    pub agents: Vec<AgentView>,
    pub stages: Vec<StageView>,
    pub issues: Vec<IssueView>,
    /// 동기화한 시각 (Unix 초)
    pub synced_at: u64,
    /// Supabase 대시보드 URL. "Supabase에서 열기" 링크에 쓴다. 없으면 링크를 숨긴다.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supabase_dashboard_url: Option<String>,
    /// 이 화면은 보기 전용이다.
    pub read_only: bool,
}

/// 일감 목록에서 스냅샷을 만든다. 최근에 손댄 일감이 위로 온다.
pub fn yard_snapshot(
    mut issues: Vec<Issue>,
    synced_at: u64,
    supabase_dashboard_url: Option<String>,
) -> YardSnapshot {
    issues.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(b.id.cmp(&a.id)));
    YardSnapshot {
        agents: Agent::ALL.into_iter().map(agent_view).collect(),
        stages: Status::ALL.into_iter().map(stage_view).collect(),
        issues: issues.into_iter().map(issue_view).collect(),
        synced_at,
        supabase_dashboard_url,
        read_only: true,
    }
}

// ---------- 정적 핸들러 ----------

async fn index() -> Html<&'static str> {
    Html(INDEX_HTML)
}

async fn css() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], YARD_CSS)
}

async fn js() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8")], YARD_JS)
}

async fn favicon() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "image/svg+xml")], FAVICON_SVG)
}

async fn snapshot(
    axum::extract::State(dir): axum::extract::State<PathBuf>,
) -> Response {
    let path = dir.join(crate::sync::SNAPSHOT_FILE);
    match std::fs::read_to_string(&path) {
        Ok(text) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
            text,
        )
            .into_response(),
        Err(_) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "error": "아직 동기화하지 않았습니다. madang sync를 실행해 주세요."
            })),
        )
            .into_response(),
    }
}
