//! 저장소 추상화(`Store`)와 로컬 JSON 구현(`LocalStore`).
//!
//! **저장소의 본체는 GitHub 이슈**이고, 로컬 JSON은 캐시/오프라인용이다.
//! 이 파일의 `LocalStore`는 로컬 JSON만 다룬다. GitHub 이슈 백엔드
//! (`GitHubIssueStore`)와 HTTP API 백엔드는 아직 만들지 않았다.
//!
//! 로컬 JSON을 여러 프로세스(CLI와 웹 서버)가 동시에 쓸 때를 대비해,
//! 쓰는 동안에는 `<dir>/madang.lock` 잠금 파일을 잡는다. 잠금 파일이
//! 오래된(죽은 프로세스의) 것이면 지우고 다시 잡는다.

use crate::model::{
    normalize_recipients, validate_body, validate_title, Agent, Comment, Issue, Kind, NewIssue,
    Priority, Status,
};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug)]
pub enum StoreError {
    NotFound(u64),
    Invalid(String),
    InvalidTransition { from: Status, to: Status },
    /// 거두기/취소처럼 권한이 필요한 행동을 권한 없는 쪽이 하려 할 때.
    Forbidden(String),
    /// Supabase 같은 원격 저장소와 통신할 때의 오류. 키 값은 절대 들어가지 않는다.
    Remote(String),
    Io(std::io::Error),
    Json(serde_json::Error),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoreError::NotFound(id) => write!(f, "일감 #{id}{} 찾을 수 없습니다", if matches!(id % 10, 0 | 1 | 3 | 6 | 7 | 8) { "을" } else { "를" }),
            StoreError::Invalid(msg) => write!(f, "{msg}"),
            StoreError::InvalidTransition { from, to } => {
                write!(f, "상태를 {from}에서 {to} 상태로 바꿀 수 없습니다")
            }
            StoreError::Forbidden(msg) => write!(f, "{msg}"),
            StoreError::Remote(msg) => write!(f, "원격 저장소 오류: {msg}"),
            StoreError::Io(e) => write!(f, "파일 오류: {e}"),
            StoreError::Json(e) => write!(f, "JSON 오류: {e}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<std::io::Error> for StoreError {
    fn from(e: std::io::Error) -> Self {
        StoreError::Io(e)
    }
}

impl From<serde_json::Error> for StoreError {
    fn from(e: serde_json::Error) -> Self {
        StoreError::Json(e)
    }
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// 목록 필터.
#[derive(Debug, Clone, Default)]
pub struct ListFilter {
    /// 이 참여자에게 온 이슈만
    pub to: Option<Agent>,
    /// 이 상태만
    pub status: Option<Status>,
    /// 이 참여자가 만든 이슈만
    pub from: Option<Agent>,
    /// 이 참여자에게 왔는데 아직 읽지 않은 이슈만 (`to`와 함께 쓴다)
    pub unseen_by: Option<Agent>,
    /// 이 종류만
    pub kind: Option<Kind>,
    /// 이 우선순위만
    pub priority: Option<Priority>,
}

/// 마당 저장소가 제공해야 하는 동작.
pub trait Store {
    fn create_issue(&mut self, new: NewIssue) -> Result<Issue>;
    fn list_issues(&self, filter: &ListFilter) -> Result<Vec<Issue>>;
    fn get_issue(&self, id: u64) -> Result<Issue>;
    fn add_comment(&mut self, id: u64, author: Agent, body: &str) -> Result<Issue>;
    /// 상태를 바꾼다. `actor`는 바꾸는 쪽(없으면 알 수 없음).
    ///
    /// - `closed`/`cancelled`로 바꾸려면 `actor`가 맡긴 쪽(`from`) 또는 `owner`여야 한다.
    /// - `in_progress`로 바꾸면 `actor`가 있으면 그 사람을 담당자(`claimed_by`)로 정한다.
    fn set_status(&mut self, id: u64, status: Status, actor: Option<Agent>) -> Result<Issue>;
    /// `done`으로 올릴 때 남기는 결과 요약 + 링크를 적는다.
    fn set_result(&mut self, id: u64, result: &str) -> Result<Issue>;
    /// 읽었다는 표시를 남긴다.
    fn mark_seen(&mut self, id: u64, agent: Agent) -> Result<Issue>;
}

/// 파일 하나에 담기는 전체 데이터.
#[derive(Debug, Serialize, Deserialize)]
struct Db {
    version: u32,
    next_id: u64,
    issues: Vec<Issue>,
}

impl Default for Db {
    fn default() -> Self {
        Db {
            version: 2,
            next_id: 1,
            issues: Vec::new(),
        }
    }
}

/// 로컬 JSON 파일 저장소. `<dir>/madang.json` 하나에 모든 이슈를 저장한다.
///
/// 쓰는 동안 `<dir>/madang.lock` 잠금 파일을 잡아, CLI와 웹 서버가
/// 동시에 써도 마지막 쓰기가 이기지 않게 한다.
#[derive(Debug, Clone)]
pub struct LocalStore {
    dir: PathBuf,
}

impl LocalStore {
    pub const FILE_NAME: &'static str = "madang.json";
    pub const LOCK_NAME: &'static str = "madang.lock";

    pub fn new(dir: impl Into<PathBuf>) -> Self {
        LocalStore { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn file_path(&self) -> PathBuf {
        self.dir.join(Self::FILE_NAME)
    }

    /// 로컬 캐시를 통째로 바꾼다. `madang sync`가 Supabase에서 내려받은
    /// 일감으로 캐시를 갈아엎을 때 쓴다. 다음 id는 가장 큰 id + 1이다.
    pub fn replace_all(&self, issues: Vec<Issue>) -> Result<()> {
        let next_id = issues.iter().map(|i| i.id).max().unwrap_or(0) + 1;
        let _guard = self.acquire_lock()?;
        let db = Db {
            version: 2,
            next_id,
            issues,
        };
        self.save(&db)
    }

    pub fn lock_path(&self) -> PathBuf {
        self.dir.join(Self::LOCK_NAME)
    }

    fn load(&self) -> Result<Db> {
        let path = self.file_path();
        if !path.exists() {
            return Ok(Db::default());
        }
        let text = fs::read_to_string(&path)?;
        if text.trim().is_empty() {
            return Ok(Db::default());
        }
        Ok(serde_json::from_str(&text)?)
    }

    /// 임시 파일에 쓴 뒤 이름을 바꿔서, 중간에 끊겨도 기존 파일이 깨지지 않게 한다.
    fn save(&self, db: &Db) -> Result<()> {
        fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join(format!("{}.tmp", Self::FILE_NAME));
        let json = serde_json::to_string_pretty(db)?;
        {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(json.as_bytes())?;
            f.write_all(b"\n")?;
            f.sync_all()?;
        }
        fs::rename(&tmp, self.file_path())?;
        Ok(())
    }

    /// 잠금을 잡고, 받은 일을 하고, 저장하고, 잠금을 놓는다.
    /// 읽기만 하는 동작은 잠금을 잡지 않는다.
    fn with_locked_db<F>(&self, f: F) -> Result<Issue>
    where
        F: FnOnce(&mut Db) -> Result<Issue>,
    {
        let _guard = self.acquire_lock()?;
        let mut db = self.load()?;
        let out = f(&mut db)?;
        self.save(&db)?;
        Ok(out)
    }

    /// 잠금 파일을 독점 생성으로 잡는다. 죽은 프로세스의 잠금(오래된 잠금)은
    /// 지우고 다시 잡는다. 최대 5초까지 기다린다.
    fn acquire_lock(&self) -> Result<LockGuard> {
        fs::create_dir_all(&self.dir)?;
        let path = self.lock_path();
        let pid = std::process::id();
        for _ in 0..250 {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut f) => {
                    let _ = f.write_all(pid.to_string().as_bytes());
                    let _ = f.sync_all();
                    return Ok(LockGuard { path });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    if self.lock_is_stale() {
                        let _ = fs::remove_file(&path);
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(e) => return Err(StoreError::Io(e)),
            }
        }
        Err(StoreError::Invalid(
            "마당 잠금을 잡지 못했습니다. 다른 madang이 쓰고 있거나 오래된 잠금 파일이 남아 있습니다.".into(),
        ))
    }

    /// 잠금 파일이 죽은 프로세스의 것인지 확인한다.
    /// 파일에 적힌 pid가 살아 있지 않으면(또는 읽을 수 없으면) 오래된 것으로 본다.
    fn lock_is_stale(&self) -> bool {
        let Ok(text) = fs::read_to_string(self.lock_path()) else {
            return false;
        };
        let Ok(pid) = text.trim().parse::<u32>() else {
            return true;
        };
        // /proc/<pid>가 없으면 그 프로세스는 죽었다.
        !Path::new(&format!("/proc/{pid}")).exists()
    }
}

/// 잡은 잠금을 놓는 일. `Drop`에서 잠금 파일을 지운다.
struct LockGuard {
    path: PathBuf,
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn find_mut(db: &mut Db, id: u64) -> Result<&mut Issue> {
    db.issues
        .iter_mut()
        .find(|i| i.id == id)
        .ok_or(StoreError::NotFound(id))
}

/// 거두기/취소는 맡긴 쪽(`from`) 또는 `owner`만 할 수 있다.
/// LocalStore와 SupabaseStore가 같은 규칙을 쓰도록 공용으로 둔다.
pub(crate) fn require_closer(issue: &Issue, actor: Option<Agent>, action: &str) -> Result<()> {
    match actor {
        Some(a) if a == issue.from || a == Agent::Owner => Ok(()),
        Some(_) => Err(StoreError::Forbidden(format!(
            "일감 #{}을(를) {action} 수 있는 쪽은 맡긴 쪽({}) 또는 주인(owner)뿐입니다",
            issue.id, issue.from
        ))),
        None => Err(StoreError::Forbidden(format!(
            "일감 #{}을(를) {action} 수 있는 쪽은 맡긴 쪽({}) 또는 주인(owner)뿐입니다. 누가 하는지 -f 로 적어 주세요",
            issue.id, issue.from
        ))),
    }
}

impl Store for LocalStore {
    fn create_issue(&mut self, new: NewIssue) -> Result<Issue> {
        let title = validate_title(&new.title).map_err(StoreError::Invalid)?;
        let body = validate_body(&new.body, true).map_err(StoreError::Invalid)?;
        let to = normalize_recipients(&new.to).map_err(StoreError::Invalid)?;
        let kind = new.kind;
        let priority = new.priority;
        let due = new.due;
        let from = new.from;
        self.with_locked_db(|db| {
            let t = now();
            let issue = Issue {
                id: db.next_id,
                title,
                body,
                kind,
                priority,
                due,
                from,
                to,
                claimed_by: None,
                status: Status::Open,
                result: None,
                seen_by: Vec::new(),
                comments: Vec::new(),
                created_at: t,
                updated_at: t,
            };
            db.next_id += 1;
            db.issues.push(issue.clone());
            Ok(issue)
        })
    }

    fn list_issues(&self, filter: &ListFilter) -> Result<Vec<Issue>> {
        let db = self.load()?;
        Ok(db
            .issues
            .into_iter()
            .filter(|i| filter.to.map_or(true, |a| i.is_addressed_to(a)))
            .filter(|i| filter.status.map_or(true, |s| i.status == s))
            .filter(|i| filter.from.map_or(true, |a| i.from == a))
            .filter(|i| filter.kind.map_or(true, |k| i.kind == k))
            .filter(|i| filter.priority.map_or(true, |p| i.priority == p))
            .filter(|i| {
                filter
                    .unseen_by
                    .map_or(true, |a| i.is_addressed_to(a) && !i.is_seen_by(a))
            })
            .collect())
    }

    fn get_issue(&self, id: u64) -> Result<Issue> {
        let db = self.load()?;
        db.issues
            .into_iter()
            .find(|i| i.id == id)
            .ok_or(StoreError::NotFound(id))
    }

    fn add_comment(&mut self, id: u64, author: Agent, body: &str) -> Result<Issue> {
        let body = validate_body(body, false).map_err(StoreError::Invalid)?;
        self.with_locked_db(|db| {
            let issue = find_mut(db, id)?;
            let t = now();
            let cid = issue.comments.iter().map(|c| c.id).max().unwrap_or(0) + 1;
            issue.comments.push(Comment {
                id: cid,
                author,
                body,
                created_at: t,
            });
            issue.updated_at = t;
            Ok(issue.clone())
        })
    }

    fn set_status(&mut self, id: u64, status: Status, actor: Option<Agent>) -> Result<Issue> {
        self.with_locked_db(|db| {
            let issue = find_mut(db, id)?;
            if !issue.status.can_transition_to(status) {
                return Err(StoreError::InvalidTransition {
                    from: issue.status,
                    to: status,
                });
            }
            if matches!(status, Status::Closed | Status::Cancelled) {
                let action = if status == Status::Closed { "거둘" } else { "치울" };
                require_closer(issue, actor, action)?;
            }
            if status == Status::InProgress {
                if let Some(a) = actor {
                    issue.claimed_by = Some(a);
                }
            }
            issue.status = status;
            issue.updated_at = now();
            Ok(issue.clone())
        })
    }

    fn set_result(&mut self, id: u64, result: &str) -> Result<Issue> {
        let result = validate_body(result, true).map_err(StoreError::Invalid)?;
        self.with_locked_db(|db| {
            let issue = find_mut(db, id)?;
            issue.result = if result.is_empty() { None } else { Some(result) };
            issue.updated_at = now();
            Ok(issue.clone())
        })
    }

    fn mark_seen(&mut self, id: u64, agent: Agent) -> Result<Issue> {
        self.with_locked_db(|db| {
            let issue = find_mut(db, id)?;
            if !issue.seen_by.contains(&agent) {
                issue.seen_by.push(agent);
            }
            issue.updated_at = now();
            Ok(issue.clone())
        })
    }
}
