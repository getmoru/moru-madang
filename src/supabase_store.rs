//! Supabase 저장소: PostgREST(REST API)로 말하는 `Store` 구현.
//!
//! **저장소의 본체는 Supabase Postgres**이다. 로컬 JSON은 오프라인 캐시이고,
//! `madang sync`가 Supabase에서 내려받아 캐시와 정적 화면용 스냅샷을 만든다.
//!
//! 설정은 환경 변수로만 받는다. 키를 코드에 넣지 않고, 로그나 테스트 출력에
//! 찍지 않는다.
//!
//! ```text
//! SUPABASE_URL=https://<프로젝트ref>.supabase.co
//! SUPABASE_KEY=<service_role 키>
//! ```
//!
//! 이 파일의 클라이언트는 blocking(reqwest blocking)이다. tokio 런타임
//! 안에서는 쓰지 않는다. CLI(`madang`)에서만 쓴다.

use crate::model::{
    normalize_recipients, validate_body, validate_title, Agent, Comment, Issue, Kind, NewIssue,
    Priority, Status,
};
use crate::store::{require_closer, ListFilter, Result, Store, StoreError};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 환경 변수 이름.
pub const SUPABASE_URL_ENV: &str = "SUPABASE_URL";
/// 환경 변수 이름. 키 값은 절대 로그나 오류 메시지에 찍지 않는다.
pub const SUPABASE_KEY_ENV: &str = "SUPABASE_KEY";

/// Supabase `issues` 테이블의 한 행. `Issue` 모델과 1:1이다.
/// `from`은 SQL 예약어라 스키마에서 쌍따옴표로 감싸지만, JSON 키는 "from" 그대로다.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct IssueRow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<i64>,
    pub title: String,
    pub body: String,
    pub kind: String,
    pub priority: String,
    pub due: Option<i64>,
    #[serde(rename = "from")]
    pub from: String,
    pub to: Vec<String>,
    pub claimed_by: Option<String>,
    pub status: String,
    pub result: Option<String>,
    pub seen_by: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// PostgREST 임베딩(`select=*,comments(*)`)으로 함께 온 쪽지. 없으면 비어 있다.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comments: Option<Vec<CommentRow>>,
}

/// Supabase `comments` 테이블의 한 행.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CommentRow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<i64>,
    pub issue_id: i64,
    pub author: String,
    pub body: String,
    pub created_at: i64,
}

// ---------- 행 ↔ 모델 변환 (순수 함수. 네트워크 없이 테스트한다) ----------

fn parse_agent(s: &str, what: &str) -> std::result::Result<Agent, String> {
    s.parse::<Agent>()
        .map_err(|_| format!("Supabase 행의 {what} 값이 알 수 없습니다: '{s}'"))
}

/// Supabase 행을 `Issue`로 바꾼다. 종류·우선순위·상태·참여자가 모르는 값이면 오류.
pub fn issue_from_row(row: IssueRow) -> std::result::Result<Issue, String> {
    let id = row
        .id
        .ok_or_else(|| "Supabase 행에 id가 없습니다".to_string())?;
    if id < 0 {
        return Err(format!("Supabase 행의 id가 올바르지 않습니다: {id}"));
    }
    let kind: Kind = row
        .kind
        .parse()
        .map_err(|_| format!("Supabase 행의 kind 값이 알 수 없습니다: '{}'", row.kind))?;
    let priority: Priority = row.priority.parse().map_err(|_| {
        format!(
            "Supabase 행의 priority 값이 알 수 없습니다: '{}'",
            row.priority
        )
    })?;
    let status: Status = row.status.parse().map_err(|_| {
        format!(
            "Supabase 행의 status 값이 알 수 없습니다: '{}'",
            row.status
        )
    })?;
    let from = parse_agent(&row.from, "from")?;
    let mut to = Vec::new();
    for a in &row.to {
        to.push(parse_agent(a, "to")?);
    }
    if to.is_empty() {
        return Err(format!("Supabase 행 #{}의 받는 쪽(to)이 비어 있습니다", row.id.unwrap_or(0)));
    }
    let claimed_by = match &row.claimed_by {
        Some(c) => Some(parse_agent(c, "claimed_by")?),
        None => None,
    };
    let mut seen_by = Vec::new();
    for a in &row.seen_by {
        seen_by.push(parse_agent(a, "seen_by")?);
    }
    let comments = row
        .comments
        .unwrap_or_default()
        .into_iter()
        .map(comment_from_row)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(Issue {
        id: id as u64,
        title: row.title,
        body: row.body,
        kind,
        priority,
        due: row.due.map(|d| d as u64),
        from,
        to,
        claimed_by,
        status,
        result: row.result,
        seen_by,
        comments,
        created_at: row.created_at as u64,
        updated_at: row.updated_at as u64,
    })
}

/// `Issue`를 Supabase 행으로 바꾼다. 쓰기(POS/ PATCH) 본문으로 쓴다.
pub fn issue_to_row(issue: &Issue) -> IssueRow {
    IssueRow {
        id: Some(issue.id as i64),
        title: issue.title.clone(),
        body: issue.body.clone(),
        kind: issue.kind.as_str().to_string(),
        priority: issue.priority.as_str().to_string(),
        due: issue.due.map(|d| d as i64),
        from: issue.from.as_str().to_string(),
        to: issue.to.iter().map(|a| a.as_str().to_string()).collect(),
        claimed_by: issue.claimed_by.map(|a| a.as_str().to_string()),
        status: issue.status.as_str().to_string(),
        result: issue.result.clone(),
        seen_by: issue.seen_by.iter().map(|a| a.as_str().to_string()).collect(),
        created_at: issue.created_at as i64,
        updated_at: issue.updated_at as i64,
        comments: None,
    }
}

/// Supabase 쪽지 행을 `Comment`로 바꾼다.
pub fn comment_from_row(row: CommentRow) -> std::result::Result<Comment, String> {
    let id = row
        .id
        .ok_or_else(|| "Supabase 쪽지 행에 id가 없습니다".to_string())?;
    let author = parse_agent(&row.author, "author")?;
    Ok(Comment {
        id: id as u64,
        author,
        body: row.body,
        created_at: row.created_at as u64,
    })
}

/// 새 쪽지를 Supabase 행으로 바꾼다. id는 서버에서 만든다.
pub fn comment_to_row(issue_id: u64, author: Agent, body: &str, created_at: u64) -> CommentRow {
    CommentRow {
        id: None,
        issue_id: issue_id as i64,
        author: author.as_str().to_string(),
        body: body.to_string(),
        created_at: created_at as i64,
    }
}

/// `list_issues` 필터 중 서버(PostgREST 쿼리)로 보낼 수 있는 것만 만든다.
///
/// - `status`/`kind`/`priority`/`from`은 `eq.` 필터로 보낸다.
/// - 받는 쪽(`to`)과 읽음(`unseen_by`)은 서버로 보내지 않고, 받은 뒤
///   클라이언트에서 거른다. `to`에 `all`이 있으면 "받는 쪽에 나 포함"이
///   되는데, PostgREST 한 번의 쿼리로 표현하기 어렵고, 마당 데이터는
///   적어서(수백 개 수준) 클라이언트 필터로 충분하기 때문이다.
pub fn list_query(filter: &ListFilter) -> Vec<(String, String)> {
    let mut q = vec![
        ("select".to_string(), "*,comments(*)".to_string()),
        ("order".to_string(), "updated_at.desc".to_string()),
    ];
    if let Some(s) = filter.status {
        q.push(("status".to_string(), format!("eq.{}", s.as_str())));
    }
    if let Some(k) = filter.kind {
        q.push(("kind".to_string(), format!("eq.{}", k.as_str())));
    }
    if let Some(p) = filter.priority {
        q.push(("priority".to_string(), format!("eq.{}", p.as_str())));
    }
    if let Some(a) = filter.from {
        q.push(("from".to_string(), format!("eq.{}", a.as_str())));
    }
    q
}

/// Supabase 프로젝트 URL에서 대시보드 URL을 만든다.
/// `https://<ref>.supabase.co` → `https://supabase.com/dashboard/project/<ref>`.
/// 형식이 다르면 None. 키는 쓰지 않는다.
pub fn dashboard_url_for(supabase_url: &str) -> Option<String> {
    let host = supabase_url
        .trim()
        .trim_end_matches('/')
        .strip_prefix("https://")
        .or_else(|| supabase_url.trim().trim_end_matches('/').strip_prefix("http://"))?;
    let host = host.split('/').next()?;
    let ref_part = host.strip_suffix(".supabase.co")?;
    if ref_part.is_empty() || ref_part.contains('.') {
        return None;
    }
    Some(format!("https://supabase.com/dashboard/project/{ref_part}"))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Supabase REST(PostgREST) 저장소.
///
/// 키는 이 구조체 안에만 두고, `Debug`에는 찍지 않는다.
pub struct SupabaseStore {
    /// `https://<ref>.supabase.co/rest/v1` (끝 슬래시 없음)
    rest_url: String,
    api_key: String,
    client: reqwest::blocking::Client,
}

impl fmt::Debug for SupabaseStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 키는 절대 찍지 않는다.
        f.debug_struct("SupabaseStore")
            .field("rest_url", &self.rest_url)
            .field("api_key", &"<redacted>")
            .finish()
    }
}

impl SupabaseStore {
    /// 환경 변수(`SUPABASE_URL`, `SUPABASE_KEY`)에서 만든다.
    /// 없으면 설정 방법을 담은 오류를 돌려준다. 키 값은 메시지에 넣지 않는다.
    pub fn from_env() -> std::result::Result<Self, String> {
        let url = std::env::var(SUPABASE_URL_ENV).ok();
        let key = std::env::var(SUPABASE_KEY_ENV).ok();
        Self::from_parts(url, key)
    }

    /// URL과 키(값 그대로, Option)를 받아 만든다. 테스트용.
    /// 빈 값이나 http(s)로 시작하지 않는 URL은 오류다.
    pub fn from_parts(
        url: Option<String>,
        key: Option<String>,
    ) -> std::result::Result<Self, String> {
        let url = url
            .map(|u| u.trim().trim_end_matches('/').to_string())
            .filter(|u| !u.is_empty())
            .ok_or_else(|| {
                format!(
                    "SUPABASE_URL이 없습니다. Supabase 프로젝트 URL을 환경 변수로 설정해 주세요.\n\
                     (무료 프로젝트를 만들고 supabase/schema.sql을 SQL Editor에서 실행한 뒤,\n\
                     Settings → API에서 Project URL을 확인하세요)"
                )
            })?;
        if !url.starts_with("https://") && !url.starts_with("http://") {
            return Err(format!(
                "SUPABASE_URL이 올바르지 않습니다: '{url}' (https://로 시작해야 합니다)"
            ));
        }
        let key = key
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .ok_or_else(|| {
                format!(
                    "SUPABASE_KEY가 없습니다. Supabase service_role 키를 환경 변수로 설정해 주세요.\n\
                     (Settings → API에서 확인하세요. 키는 코드에 넣거나 공개 저장소에 올리지 마세요)"
                )
            })?;
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("HTTP 클라이언트를 만들지 못했습니다: {e}"))?;
        Ok(SupabaseStore {
            rest_url: format!("{url}/rest/v1"),
            api_key: key,
            client,
        })
    }

    /// 이 저장소가 말하는 REST 주소 (키 제외).
    pub fn rest_url(&self) -> &str {
        &self.rest_url
    }

    /// Supabase 프로젝트 URL에서 만든 대시보드 URL. 보기 전용 화면의
    /// "Supabase에서 열기" 링크에 쓴다.
    pub fn dashboard_url(&self) -> Option<String> {
        let project_url = self.rest_url.strip_suffix("/rest/v1")?;
        dashboard_url_for(project_url)
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::blocking::RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.rest_url))
            .header("apikey", &self.api_key)
            .header("Authorization", format!("Bearer {}", self.api_key))
            .header("Accept", "application/json")
    }

    fn send_json(
        &self,
        req: reqwest::blocking::RequestBuilder,
    ) -> Result<serde_json::Value> {
        let res = req.send().map_err(|e| {
            StoreError::Remote(format!("Supabase에 연결하지 못했습니다: {e}"))
        })?;
        let status = res.status();
        let text = res.text().map_err(|e| {
            StoreError::Remote(format!("Supabase 응답을 읽지 못했습니다: {e}"))
        })?;
        if !status.is_success() {
            // 오류 본문은 500자까지만. 키는 들어 있지 않다.
            let snippet: String = text.chars().take(500).collect();
            return Err(StoreError::Remote(format!(
                "Supabase가 {status} 오류를 냈습니다: {snippet}"
            )));
        }
        if text.trim().is_empty() {
            return Ok(serde_json::Value::Null);
        }
        serde_json::from_str(&text).map_err(|e| {
            StoreError::Remote(format!("Supabase 응답이 JSON이 아닙니다: {e}"))
        })
    }

    fn fetch_issue(&self, id: u64) -> Result<Issue> {
        let value = self.send_json(
            self.request(reqwest::Method::GET, "/issues")
                .query(&[("select", "*,comments(*)"), ("id", &format!("eq.{id}"))]),
        )?;
        let rows: Vec<IssueRow> = serde_json::from_value(value).map_err(|e| {
            StoreError::Remote(format!("Supabase 응답을 일감으로 바꾸지 못했습니다: {e}"))
        })?;
        let row = rows.into_iter().next().ok_or(StoreError::NotFound(id))?;
        issue_from_row(row).map_err(StoreError::Invalid)
    }

    fn patch_issue(&self, id: u64, body: serde_json::Value) -> Result<Issue> {
        let value = self.send_json(
            self.request(reqwest::Method::PATCH, "/issues")
                .query(&[("id", format!("eq.{id}"))])
                .header("Prefer", "return=representation")
                .header("Content-Type", "application/json")
                .json(&body),
        )?;
        let rows: Vec<IssueRow> = serde_json::from_value(value).map_err(|e| {
            StoreError::Remote(format!("Supabase 응답을 일감으로 바꾸지 못했습니다: {e}"))
        })?;
        let row = rows.into_iter().next().ok_or(StoreError::NotFound(id))?;
        issue_from_row(row).map_err(StoreError::Invalid)
    }
}

impl Store for SupabaseStore {
    fn create_issue(&mut self, new: NewIssue) -> Result<Issue> {
        let title = validate_title(&new.title).map_err(StoreError::Invalid)?;
        let body = validate_body(&new.body, true).map_err(StoreError::Invalid)?;
        let to = normalize_recipients(&new.to).map_err(StoreError::Invalid)?;
        let t = now();
        let row = IssueRow {
            id: None,
            title,
            body,
            kind: new.kind.as_str().to_string(),
            priority: new.priority.as_str().to_string(),
            due: new.due.map(|d| d as i64),
            from: new.from.as_str().to_string(),
            to: to.iter().map(|a| a.as_str().to_string()).collect(),
            claimed_by: None,
            status: Status::Open.as_str().to_string(),
            result: None,
            seen_by: Vec::new(),
            created_at: t as i64,
            updated_at: t as i64,
            comments: None,
        };
        let value = self.send_json(
            self.request(reqwest::Method::POST, "/issues")
                .header("Prefer", "return=representation")
                .header("Content-Type", "application/json")
                .json(&row),
        )?;
        let rows: Vec<IssueRow> = serde_json::from_value(value).map_err(|e| {
            StoreError::Remote(format!("Supabase 응답을 일감으로 바꾸지 못했습니다: {e}"))
        })?;
        let row = rows
            .into_iter()
            .next()
            .ok_or_else(|| StoreError::Remote("Supabase가 만든 일감을 돌려주지 않았습니다".into()))?;
        issue_from_row(row).map_err(StoreError::Invalid)
    }

    fn list_issues(&self, filter: &ListFilter) -> Result<Vec<Issue>> {
        let query = list_query(filter);
        let value = self.send_json(self.request(reqwest::Method::GET, "/issues").query(&query))?;
        let rows: Vec<IssueRow> = serde_json::from_value(value).map_err(|e| {
            StoreError::Remote(format!("Supabase 응답을 일감으로 바꾸지 못했습니다: {e}"))
        })?;
        let mut issues = Vec::new();
        for row in rows {
            issues.push(issue_from_row(row).map_err(StoreError::Invalid)?);
        }
        // 받는 쪽/읽음은 클라이언트에서 거른다 (list_query 주석 참고).
        Ok(issues
            .into_iter()
            .filter(|i| filter.to.map_or(true, |a| i.is_addressed_to(a)))
            .filter(|i| {
                filter
                    .unseen_by
                    .map_or(true, |a| i.is_addressed_to(a) && !i.is_seen_by(a))
            })
            .collect())
    }

    fn get_issue(&self, id: u64) -> Result<Issue> {
        self.fetch_issue(id)
    }

    fn add_comment(&mut self, id: u64, author: Agent, body: &str) -> Result<Issue> {
        let body = validate_body(body, false).map_err(StoreError::Invalid)?;
        // 없는 일감이면 여기서 NotFound가 난다.
        self.fetch_issue(id)?;
        let row = comment_to_row(id, author, &body, now());
        self.send_json(
            self.request(reqwest::Method::POST, "/comments")
                .header("Prefer", "return=representation")
                .header("Content-Type", "application/json")
                .json(&row),
        )?;
        // 쪽지가 붙으면 마지막 변경 시각을 올린다.
        self.patch_issue(id, serde_json::json!({ "updated_at": now() as i64 }))
    }

    fn set_status(&mut self, id: u64, status: Status, actor: Option<Agent>) -> Result<Issue> {
        let issue = self.fetch_issue(id)?;
        if !issue.status.can_transition_to(status) {
            return Err(StoreError::InvalidTransition {
                from: issue.status,
                to: status,
            });
        }
        if matches!(status, Status::Closed | Status::Cancelled) {
            let action = if status == Status::Closed { "거둘" } else { "치울" };
            require_closer(&issue, actor, action)?;
        }
        let mut patch = serde_json::json!({
            "status": status.as_str(),
            "updated_at": now() as i64,
        });
        if status == Status::InProgress {
            if let Some(a) = actor {
                patch["claimed_by"] = serde_json::json!(a.as_str());
            }
        }
        self.patch_issue(id, patch)
    }

    fn set_result(&mut self, id: u64, result: &str) -> Result<Issue> {
        let result = validate_body(result, true).map_err(StoreError::Invalid)?;
        self.patch_issue(
            id,
            serde_json::json!({
                "result": if result.is_empty() { serde_json::Value::Null } else { serde_json::json!(result) },
                "updated_at": now() as i64,
            }),
        )
    }

    fn mark_seen(&mut self, id: u64, agent: Agent) -> Result<Issue> {
        let issue = self.fetch_issue(id)?;
        if issue.seen_by.contains(&agent) {
            return Ok(issue);
        }
        let mut seen: Vec<String> = issue
            .seen_by
            .iter()
            .map(|a| a.as_str().to_string())
            .collect();
        seen.push(agent.as_str().to_string());
        self.patch_issue(
            id,
            serde_json::json!({ "seen_by": seen, "updated_at": now() as i64 }),
        )
    }
}
