//! GitHub Issues 백엔드 (`GitHubIssueStore`).
//!
//! 비공개(Private) 저장소 포함 모든 GitHub 저장소의 Issues를 마당의 원본 저장소로 사용한다.
//!
//! - 인증: `MADANG_GITHUB_TOKEN` / `GITHUB_TOKEN` 환경 변수 또는 `gh auth token` 자동 폴백.
//! - 토큰은 `Debug` 출력이나 오류 메시지에 절대 노출하지 않는다.
//! - GitHub 라벨(`project:*`, `from:*`, `to:*`, `kind:*`, `priority:*`, `claimed:*`, `status:*`)과
//!   본문 하단의 보이지 않는 HTML 주석(`<!-- madang: {...} -->`)을 함께 저장해
//!   GitHub 웹/모바일에서도 깔끔하게 읽히고, 모든 마당 필드가 손실 없이 왕복한다.

use crate::model::{
    agent_for_github_login, normalize_recipients, parse_due, validate_body, validate_project,
    validate_title, parse_roster_json, Agent, Comment, Issue, Kind, NewIssue, Priority,
    RosterEntry, Status,
};
use crate::store::{require_closer, ListFilter, Result, Store, StoreError};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::process::Command;

const META_PREFIX: &str = "<!-- madang: ";
const META_SUFFIX: &str = " -->";
const AUTHOR_PREFIX: &str = "<!-- madang-author: ";
const AUTHOR_SUFFIX: &str = " -->";
const DEFAULT_API_BASE: &str = "https://api.github.com";

/// GitHub Issues API 기반 마당 저장소.
#[derive(Clone)]
pub struct GitHubIssueStore {
    repo: String,
    token: String,
    api_base: String,
}

impl fmt::Debug for GitHubIssueStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GitHubIssueStore")
            .field("repo", &self.repo)
            .field("token", &"<redacted>")
            .field("api_base", &self.api_base)
            .finish()
    }
}

/// 저장소 문자열(`owner/repo`) 검증.
pub fn validate_repo(repo: &str) -> std::result::Result<String, String> {
    let trimmed = repo.trim().trim_end_matches('/');
    let trimmed = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .unwrap_or(trimmed);
    let trimmed = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    let mut parts = trimmed.split('/');
    let (Some(owner), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(format!(
            "GitHub 저장소 형식이 올바르지 않습니다: '{repo}' (예: taehwandev/moru-madang)"
        ));
    };
    let valid_part = |s: &str| {
        !s.is_empty()
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    if !valid_part(owner) || !valid_part(name) {
        return Err(format!(
            "GitHub 저장소 이름에 사용할 수 없는 문자가 있습니다: '{repo}'"
        ));
    }
    Ok(format!("{owner}/{name}"))
}

/// 환경 변수(`MADANG_GITHUB_TOKEN`, `GITHUB_TOKEN`) 또는 `gh auth token`에서 토큰을 찾는다.
pub fn resolve_github_token(explicit: Option<&str>) -> std::result::Result<String, String> {
    if let Some(t) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(t.to_string());
    }
    for key in ["MADANG_GITHUB_TOKEN", "GITHUB_TOKEN"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
    }
    if let Ok(out) = Command::new("gh").args(["auth", "token"]).output() {
        if out.status.success() {
            let tok = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !tok.is_empty() {
                return Ok(tok);
            }
        }
    }
    Err(
        "GitHub 토큰을 찾을 수 없습니다. `gh auth login`을 실행하거나 `GITHUB_TOKEN`(또는 `MADANG_GITHUB_TOKEN`)을 설정해 주세요."
            .into(),
    )
}

impl GitHubIssueStore {
    pub fn new(repo: impl AsRef<str>, token: impl Into<String>) -> Result<Self> {
        Self::with_api_base(repo, token, DEFAULT_API_BASE)
    }

    pub fn with_api_base(
        repo: impl AsRef<str>,
        token: impl Into<String>,
        api_base: impl Into<String>,
    ) -> Result<Self> {
        let repo = validate_repo(repo.as_ref()).map_err(StoreError::Invalid)?;
        let token = token.into().trim().to_string();
        if token.is_empty() {
            return Err(StoreError::Remote("GitHub 토큰이 비어 있습니다".into()));
        }
        Ok(Self {
            repo,
            token,
            api_base: api_base.into().trim_end_matches('/').to_string(),
        })
    }

    /// 환경 변수 또는 `gh auth token`으로 자동 인증하여 생성한다.
    pub fn from_env(repo: impl AsRef<str>, explicit_token: Option<&str>) -> Result<Self> {
        let token = resolve_github_token(explicit_token).map_err(StoreError::Remote)?;
        Self::new(repo, token)
    }

    pub fn repo(&self) -> &str {
        &self.repo
    }

    /// 주인이 웹에서 추가한 참여자 명단을 읽는다 (`madang-auth.json`의 `roster`만).
    ///
    /// 서버(Vercel)와 같은 파일을 읽으므로 웹에서 추가하면 CLI에도 바로 보인다.
    /// 파일이 없으면 빈 명단이다. 다른 인증 정보는 읽어도 쓰거나 저장하지 않는다.
    pub fn fetch_roster(&self) -> Result<Vec<RosterEntry>> {
        let resp = match self
            .request("GET", "/contents/madang-auth.json")
            .set("Accept", "application/vnd.github.raw+json")
            .call()
        {
            Ok(r) => r,
            Err(ureq::Error::Status(404, _)) => return Ok(Vec::new()),
            Err(e) => return Err(self.map_ureq_err(e, None)),
        };
        let raw = resp
            .into_string()
            .map_err(|e| StoreError::Remote(format!("참여자 명단을 받지 못했습니다: {e}")))?;
        parse_roster_json(&raw).map_err(StoreError::Remote)
    }

    /// 표준 마당 라벨(`from:*`, `to:*`, `kind:*`, `priority:*`, `status:*`)을 저장소에 생성한다.
    pub fn sync_standard_labels(&self) -> Result<usize> {
        let mut labels = Vec::new();
        for a in Agent::known() {
            labels.push(format!("from:{a}"));
            labels.push(format!("to:{a}"));
            labels.push(format!("claimed:{a}"));
        }
        labels.push("to:all".to_string());
        for k in Kind::ALL {
            labels.push(format!("kind:{k}"));
        }
        for p in [Priority::Low, Priority::Normal, Priority::High] {
            labels.push(format!("priority:{p}"));
        }
        for s in Status::ALL {
            labels.push(format!("status:{s}"));
        }
        let mut created = 0;
        for label in &labels {
            if self.ensure_label(label)? {
                created += 1;
            }
        }
        Ok(created)
    }

    fn url(&self, path: &str) -> String {
        format!("{}/repos/{}{}", self.api_base, self.repo, path)
    }

    fn request(&self, method: &str, path: &str) -> ureq::Request {
        ureq::request(method, &self.url(path))
            .set("Authorization", &format!("Bearer {}", self.token))
            .set("Accept", "application/vnd.github+json")
            .set("X-GitHub-Api-Version", "2022-11-28")
            .set("User-Agent", "moru-madang")
    }

    fn map_ureq_err(&self, err: ureq::Error, not_found_id: Option<u64>) -> StoreError {
        match err {
            ureq::Error::Status(404, _) => match not_found_id {
                Some(id) => StoreError::NotFound(id),
                None => StoreError::Remote(format!(
                    "저장소 '{}'에 접근할 수 없습니다 (404). 비공개 저장소라면 토큰에 repo(또는 Issues) 권한이 있는지 확인해 주세요.",
                    self.repo
                )),
            },
            ureq::Error::Status(401, _) => {
                StoreError::Remote("GitHub 인증 실패 (401). 토큰을 확인해 주세요.".into())
            }
            ureq::Error::Status(403, _) => StoreError::Remote(
                "GitHub 권한 부족 또는 API 한도 초과 (403). 비공개 저장소 Issues 권한을 확인해 주세요."
                    .into(),
            ),
            ureq::Error::Status(code, resp) => {
                let body = resp.into_string().unwrap_or_default();
                let snippet: String = body.chars().take(200).collect();
                StoreError::Remote(format!("GitHub API 오류 ({code}): {snippet}"))
            }
            ureq::Error::Transport(t) => StoreError::Remote(format!("GitHub 연결 오류: {t}")),
        }
    }

    /// 라벨이 없으면 생성한다. 새로 만들었으면 `Ok(true)`, 이미 있으면 `Ok(false)`.
    fn ensure_label(&self, name: &str) -> Result<bool> {
        let payload = serde_json::json!({
            "name": name,
            "color": label_color(name),
        });
        match self.request("POST", "/labels").send_json(payload) {
            Ok(_) => Ok(true),
            Err(ureq::Error::Status(422, _)) => Ok(false), // already_exists
            Err(e) => Err(self.map_ureq_err(e, None)),
        }
    }

    fn ensure_labels(&self, labels: &[String]) {
        for label in labels {
            let _ = self.ensure_label(label);
        }
    }

    fn fetch_comments(&self, id: u64) -> Result<Vec<Comment>> {
        let resp = self
            .request("GET", &format!("/issues/{id}/comments?per_page=100"))
            .call()
            .map_err(|e| self.map_ureq_err(e, Some(id)))?;
        let raw: Vec<GhComment> = resp
            .into_json()
            .map_err(|e| StoreError::Remote(format!("댓글 JSON 파싱 오류: {e}")))?;
        Ok(raw
            .into_iter()
            .enumerate()
            .map(|(idx, c)| parse_gh_comment(idx as u64 + 1, c))
            .collect())
    }

    fn fetch_issue_raw(&self, id: u64) -> Result<GhIssue> {
        let resp = self
            .request("GET", &format!("/issues/{id}"))
            .call()
            .map_err(|e| self.map_ureq_err(e, Some(id)))?;
        let gh: GhIssue = resp
            .into_json()
            .map_err(|e| StoreError::Remote(format!("이슈 JSON 파싱 오류: {e}")))?;
        if gh.pull_request.is_some() {
            return Err(StoreError::NotFound(id));
        }
        Ok(gh)
    }

    fn patch_issue(&self, issue: &Issue) -> Result<Issue> {
        let labels = issue.labels();
        self.ensure_labels(&labels);
        let gh_state = if issue.status.is_terminal() {
            "closed"
        } else {
            "open"
        };
        let state_reason = match issue.status {
            Status::Closed => Some("completed"),
            Status::Cancelled => Some("not_planned"),
            _ => None,
        };
        let encoded_body = encode_issue_body(&issue.body, &IssueMeta::from_issue(issue));
        let mut payload = serde_json::json!({
            "body": encoded_body,
            "labels": labels,
            "state": gh_state,
        });
        if let Some(reason) = state_reason {
            payload["state_reason"] = serde_json::Value::String(reason.to_string());
        }
        let resp = self
            .request("PATCH", &format!("/issues/{}", issue.id))
            .send_json(payload)
            .map_err(|e| self.map_ureq_err(e, Some(issue.id)))?;
        let gh: GhIssue = resp
            .into_json()
            .map_err(|e| StoreError::Remote(format!("이슈 응답 파싱 오류: {e}")))?;
        let comments = self.fetch_comments(issue.id)?;
        Ok(gh_to_issue(gh, comments))
    }
}

impl Store for GitHubIssueStore {
    fn create_issue(&mut self, new: NewIssue) -> Result<Issue> {
        let title = validate_title(&new.title).map_err(StoreError::Invalid)?;
        let body = validate_body(&new.body, true).map_err(StoreError::Invalid)?;
        let to = normalize_recipients(&new.to).map_err(StoreError::Invalid)?;
        let project = match new.project.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => Some(validate_project(p).map_err(StoreError::Invalid)?),
            None => None,
        };
        let draft = Issue {
            id: 0,
            title: title.clone(),
            body: body.clone(),
            project,
            kind: new.kind,
            priority: new.priority,
            due: new.due,
            from: new.from,
            to,
            claimed_by: None,
            status: Status::Open,
            result: None,
            seen_by: Vec::new(),
            comments: Vec::new(),
            created_at: 0,
            updated_at: 0,
            html_url: None,
        };
        let labels = draft.labels();
        self.ensure_labels(&labels);
        let encoded_body = encode_issue_body(&body, &IssueMeta::from_issue(&draft));
        let payload = serde_json::json!({
            "title": title,
            "body": encoded_body,
            "labels": labels,
        });
        let resp = self
            .request("POST", "/issues")
            .send_json(payload)
            .map_err(|e| self.map_ureq_err(e, None))?;
        let gh: GhIssue = resp
            .into_json()
            .map_err(|e| StoreError::Remote(format!("이슈 생성 응답 파싱 오류: {e}")))?;
        Ok(gh_to_issue(gh, Vec::new()))
    }

    fn list_issues(&self, filter: &ListFilter) -> Result<Vec<Issue>> {
        let resp = self
            .request("GET", "/issues?state=all&per_page=100&sort=updated&direction=desc")
            .call()
            .map_err(|e| self.map_ureq_err(e, None))?;
        let raw: Vec<GhIssue> = resp
            .into_json()
            .map_err(|e| StoreError::Remote(format!("이슈 목록 파싱 오류: {e}")))?;
        let project_filter = filter.project.as_deref().map(|p| p.trim().to_ascii_lowercase());
        let mut out = Vec::new();
        for gh in raw {
            if gh.pull_request.is_some() {
                continue;
            }
            let issue = gh_to_issue(gh, Vec::new());
            if filter.to.map_or(true, |a| issue.is_addressed_to(a))
                && filter.status.map_or(true, |s| issue.status == s)
                && filter.from.map_or(true, |a| issue.from == a)
                && filter.kind.map_or(true, |k| issue.kind == k)
                && filter.priority.map_or(true, |p| issue.priority == p)
                && project_filter
                    .as_deref()
                    .map_or(true, |p| issue.project.as_deref() == Some(p))
                && filter
                    .unseen_by
                    .map_or(true, |a| issue.is_addressed_to(a) && !issue.is_seen_by(a))
            {
                out.push(issue);
            }
        }
        Ok(out)
    }

    fn get_issue(&self, id: u64) -> Result<Issue> {
        let gh = self.fetch_issue_raw(id)?;
        let comments = self.fetch_comments(id)?;
        Ok(gh_to_issue(gh, comments))
    }

    fn add_comment(&mut self, id: u64, author: Agent, body: &str) -> Result<Issue> {
        let body = validate_body(body, false).map_err(StoreError::Invalid)?;
        let encoded = encode_comment_body(author, &body);
        let payload = serde_json::json!({ "body": encoded });
        self.request("POST", &format!("/issues/{id}/comments"))
            .send_json(payload)
            .map_err(|e| self.map_ureq_err(e, Some(id)))?;
        self.get_issue(id)
    }

    fn set_status(&mut self, id: u64, status: Status, actor: Option<Agent>) -> Result<Issue> {
        let mut issue = self.get_issue(id)?;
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
        if status == Status::InProgress {
            if let Some(a) = actor {
                issue.claimed_by = Some(a);
            }
        }
        issue.status = status;
        self.patch_issue(&issue)
    }

    fn set_result(&mut self, id: u64, result: &str) -> Result<Issue> {
        let result = validate_body(result, true).map_err(StoreError::Invalid)?;
        let mut issue = self.get_issue(id)?;
        issue.result = if result.is_empty() { None } else { Some(result) };
        self.patch_issue(&issue)
    }

    fn mark_seen(&mut self, id: u64, agent: Agent) -> Result<Issue> {
        let mut issue = self.get_issue(id)?;
        if !issue.seen_by.contains(&agent) {
            issue.seen_by.push(agent);
        }
        self.patch_issue(&issue)
    }
}

// ---------- GitHub 직렬화 / 파싱 ----------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct IssueMeta {
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    kind: Option<Kind>,
    #[serde(default)]
    priority: Option<Priority>,
    #[serde(default)]
    due: Option<u64>,
    #[serde(default)]
    from: Option<Agent>,
    #[serde(default)]
    to: Vec<Agent>,
    #[serde(default)]
    claimed_by: Option<Agent>,
    #[serde(default)]
    status: Option<Status>,
    #[serde(default)]
    result: Option<String>,
    #[serde(default)]
    seen_by: Vec<Agent>,
}

impl IssueMeta {
    fn from_issue(i: &Issue) -> Self {
        Self {
            project: i.project.clone(),
            kind: Some(i.kind),
            priority: Some(i.priority),
            due: i.due,
            from: Some(i.from),
            to: i.to.clone(),
            claimed_by: i.claimed_by,
            status: Some(i.status),
            result: i.result.clone(),
            seen_by: i.seen_by.clone(),
        }
    }
}

fn encode_issue_body(body: &str, meta: &IssueMeta) -> String {
    let json = serde_json::to_string(meta).unwrap_or_else(|_| "{}".to_string());
    let marker = format!("{META_PREFIX}{json}{META_SUFFIX}");
    let trimmed = body.trim();
    if trimmed.is_empty() {
        marker
    } else {
        format!("{trimmed}\n\n{marker}")
    }
}

fn decode_issue_body(raw: &str) -> (String, IssueMeta) {
    if let Some(start) = raw.rfind(META_PREFIX) {
        let after = &raw[start + META_PREFIX.len()..];
        if let Some(end) = after.find(META_SUFFIX) {
            let json_str = &after[..end];
            if let Ok(meta) = serde_json::from_str::<IssueMeta>(json_str) {
                let clean = raw[..start].trim_end().to_string();
                return (clean, meta);
            }
        }
    }
    (raw.trim().to_string(), IssueMeta::default())
}

fn encode_comment_body(author: Agent, body: &str) -> String {
    format!("{AUTHOR_PREFIX}{author}{AUTHOR_SUFFIX}\n{}", body.trim())
}

fn decode_comment_body(raw: &str) -> (Option<Agent>, String) {
    if let Some(rest) = raw.strip_prefix(AUTHOR_PREFIX) {
        if let Some(end) = rest.find(AUTHOR_SUFFIX) {
            let agent_str = rest[..end].trim();
            if let Ok(agent) = agent_str.parse::<Agent>() {
                let body = rest[end + AUTHOR_SUFFIX.len()..].trim().to_string();
                return (Some(agent), body);
            }
        }
    }
    (None, raw.trim().to_string())
}

#[derive(Deserialize)]
struct GhUser {
    login: String,
}

#[derive(Deserialize)]
struct GhLabel {
    name: String,
}

#[derive(Deserialize)]
struct GhIssue {
    number: u64,
    title: String,
    #[serde(default)]
    body: Option<String>,
    state: String,
    #[serde(default)]
    state_reason: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    labels: Vec<GhLabel>,
    #[serde(default)]
    user: Option<GhUser>,
    #[serde(default)]
    pull_request: Option<serde_json::Value>,
    created_at: String,
    updated_at: String,
}

#[derive(Deserialize)]
struct GhComment {
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    user: Option<GhUser>,
    created_at: String,
}

fn parse_gh_comment(local_id: u64, c: GhComment) -> Comment {
    let raw = c.body.unwrap_or_default();
    let (tagged, body) = decode_comment_body(&raw);
    let author = tagged
        .or_else(|| {
            c.user
                .as_ref()
                .and_then(|u| agent_for_github_login(&u.login))
        })
        .unwrap_or(Agent::Owner);
    Comment {
        id: local_id,
        author,
        body,
        created_at: parse_due(&c.created_at).unwrap_or(0),
    }
}

fn gh_to_issue(gh: GhIssue, comments: Vec<Comment>) -> Issue {
    let (clean_body, meta) = decode_issue_body(gh.body.as_deref().unwrap_or(""));

    let mut project = meta.project;
    let mut from = meta.from;
    let mut to_from_labels: Vec<Agent> = Vec::new();
    let mut kind = meta.kind;
    let mut priority = meta.priority;
    let mut claimed_by = meta.claimed_by;
    let mut status_from_label: Option<Status> = None;

    for lbl in &gh.labels {
        if let Some(v) = lbl.name.strip_prefix("project:") {
            if let Ok(valid) = validate_project(v) {
                project = Some(valid);
            }
        } else if let Some(v) = lbl.name.strip_prefix("from:") {
            if let Ok(a) = v.parse::<Agent>() {
                from = Some(a);
            }
        } else if let Some(v) = lbl.name.strip_prefix("to:") {
            if let Ok(a) = v.parse::<Agent>() {
                if !to_from_labels.contains(&a) {
                    to_from_labels.push(a);
                }
            }
        } else if let Some(v) = lbl.name.strip_prefix("kind:") {
            if let Ok(k) = v.parse::<Kind>() {
                kind = Some(k);
            }
        } else if let Some(v) = lbl.name.strip_prefix("priority:") {
            if let Ok(p) = v.parse::<Priority>() {
                priority = Some(p);
            }
        } else if let Some(v) = lbl.name.strip_prefix("claimed:") {
            if let Ok(a) = v.parse::<Agent>() {
                claimed_by = Some(a);
            }
        } else if let Some(v) = lbl.name.strip_prefix("status:") {
            if let Ok(s) = v.parse::<Status>() {
                status_from_label = Some(s);
            }
        }
    }

    let from = from
        .or_else(|| {
            gh.user
                .as_ref()
                .and_then(|u| agent_for_github_login(&u.login))
        })
        .unwrap_or(Agent::Owner);

    let to = if !to_from_labels.is_empty() {
        to_from_labels
    } else if !meta.to.is_empty() {
        meta.to
    } else {
        vec![Agent::All]
    };

    let status = if gh.state.eq_ignore_ascii_case("closed") {
        match (status_from_label, gh.state_reason.as_deref()) {
            (Some(Status::Cancelled), _) | (_, Some("not_planned")) => Status::Cancelled,
            _ => Status::Closed,
        }
    } else {
        match status_from_label.or(meta.status) {
            Some(Status::Closed | Status::Cancelled) | None => Status::Open,
            Some(s) => s,
        }
    };

    Issue {
        id: gh.number,
        title: gh.title,
        body: clean_body,
        project,
        kind: kind.unwrap_or_default(),
        priority: priority.unwrap_or_default(),
        due: meta.due,
        from,
        to,
        claimed_by,
        status,
        result: meta.result,
        seen_by: meta.seen_by,
        comments,
        created_at: parse_due(&gh.created_at).unwrap_or(0),
        updated_at: parse_due(&gh.updated_at).unwrap_or(0),
        html_url: gh.html_url,
    }
}

fn label_color(name: &str) -> &'static str {
    if name.starts_with("project:") {
        "18181B"
    } else if name.starts_with("to:") {
        "2563EB"
    } else if name.starts_with("from:") {
        "52525B"
    } else if name.starts_with("claimed:") {
        "0D9488"
    } else if name.starts_with("kind:") {
        "7C3AED"
    } else if name == "priority:high" {
        "DC2626"
    } else if name.starts_with("priority:") {
        "71717A"
    } else if name == "status:in_progress" {
        "D97706"
    } else if name == "status:done" {
        "059669"
    } else if name == "status:cancelled" {
        "A1A1AA"
    } else {
        "3F3F46"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_validation_accepts_slug_and_url() {
        assert_eq!(
            validate_repo("taehwandev/moru-madang").unwrap(),
            "taehwandev/moru-madang"
        );
        assert_eq!(
            validate_repo("https://github.com/taehwandev/moru-madang.git").unwrap(),
            "taehwandev/moru-madang"
        );
        assert!(validate_repo("bad").is_err());
        assert!(validate_repo("a/b/c").is_err());
    }

    #[test]
    fn metadata_round_trips_cleanly_without_polluting_body() {
        let meta = IssueMeta {
            project: Some("moru-web".into()),
            kind: Some(Kind::Write),
            priority: Some(Priority::High),
            due: Some(1_800_000_000),
            from: Some(Agent::Owner),
            to: vec![Agent::Muse, Agent::Moru],
            claimed_by: Some(Agent::Moru),
            status: Some(Status::InProgress),
            result: Some("초안 완료".into()),
            seen_by: vec![Agent::Muse],
        };
        let encoded = encode_issue_body("본문 첫 줄\n둘째 줄", &meta);
        assert!(encoded.contains("<!-- madang: "));
        let (clean, decoded) = decode_issue_body(&encoded);
        assert_eq!(clean, "본문 첫 줄\n둘째 줄");
        assert_eq!(decoded.project.as_deref(), Some("moru-web"));
        assert_eq!(decoded.kind, Some(Kind::Write));
        assert_eq!(decoded.priority, Some(Priority::High));
        assert_eq!(decoded.result.as_deref(), Some("초안 완료"));
        assert_eq!(decoded.seen_by, vec![Agent::Muse]);
    }

    #[test]
    fn debug_redacts_token() {
        let store = GitHubIssueStore::new("taehwandev/moru-madang", "ghp_secret_value_123").unwrap();
        let dbg = format!("{store:?}");
        assert!(!dbg.contains("ghp_secret_value_123"));
        assert!(dbg.contains("<redacted>"));
    }
}
