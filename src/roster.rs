//! 참여자 명단 불러오기: 서버(데이터 저장소) → 캐시 → 기본 명단 순으로 쓴다.
//!
//! - GitHub 모드: `madang-auth.json`의 `roster`를 읽고, 성공하면 캐시에 저장한다.
//!   못 읽으면(오프라인 등) 마지막 캐시를, 캐시도 없으면 기본 참여자만 쓴다.
//! - 로컬 모드: 데이터 디렉터리의 `roster.json`(같은 `{"roster": {...}}` 형식)이 있으면 쓴다.
//!
//! 캐시에는 참여자 ID·이름·역할만 담는다. 토큰이나 코드 같은 인증 정보는 담지 않는다.

use crate::github_store::GitHubIssueStore;
use crate::model::{parse_roster_json, register_roster, RosterEntry};
use std::path::{Path, PathBuf};

/// 명단을 어디서 가져왔는지.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RosterSource {
    /// 서버(데이터 저장소)에서 방금 읽음
    Server,
    /// 서버를 못 읽어 마지막 캐시를 씀. 이유를 담는다.
    Cache(String),
    /// 서버도 캐시도 없어 기본 참여자만 씀. 이유를 담는다.
    Builtin(String),
    /// 로컬 모드 `roster.json`
    LocalFile,
    /// 로컬 모드에 `roster.json`이 없어 기본 참여자만 씀
    LocalBuiltin,
}

impl RosterSource {
    /// 서버를 못 읽어서 예전/기본 명단을 쓰는 중이면 사람에게 알릴 한 줄.
    pub fn warning(&self) -> Option<String> {
        match self {
            RosterSource::Cache(why) => Some(format!(
                "참여자 명단을 서버에서 못 읽어 마지막으로 저장한 명단을 씁니다 ({why})"
            )),
            RosterSource::Builtin(why) => Some(format!(
                "참여자 명단을 서버에서 못 읽어 기본 참여자만 씁니다 ({why})"
            )),
            _ => None,
        }
    }
}

/// 저장소별 캐시 파일 위치. `MADANG_ROSTER_CACHE`가 있으면 그것을, 없으면
/// `$XDG_CACHE_HOME/moru-madang/roster-<owner>-<repo>.json` 또는 `~/.cache/...`.
pub fn cache_path(repo: &str) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("MADANG_ROSTER_CACHE") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p.trim()));
        }
    }
    let base = std::env::var("XDG_CACHE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|h| PathBuf::from(h).join(".cache"))
        })?;
    let safe: String = repo
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect();
    Some(base.join("moru-madang").join(format!("roster-{safe}.json")))
}

/// 캐시를 읽는다. 없거나 깨졌으면 `None`.
pub fn load_cache(path: &Path) -> Option<Vec<RosterEntry>> {
    let raw = std::fs::read_to_string(path).ok()?;
    parse_roster_json(&raw).ok()
}

/// 명단을 캐시에 저장한다 (`{"roster": {id: {name, role, added_at, removed}}}`). 실패해도 무시한다.
pub fn save_cache(path: &Path, entries: &[RosterEntry]) {
    let mut map = serde_json::Map::new();
    for e in entries {
        map.insert(
            e.id.clone(),
            serde_json::json!({
                "name": e.name,
                "role": e.role,
                "added_at": e.added_at,
                "removed": e.removed,
            }),
        );
    }
    let doc = serde_json::json!({ "roster": map });
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, serde_json::to_string_pretty(&doc).unwrap_or_default()).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// GitHub 모드: 서버 명단을 읽어 등록한다. 못 읽으면 캐시, 그다음 기본 명단.
pub fn load_from_github(store: &GitHubIssueStore, cache: Option<&Path>) -> RosterSource {
    match store.fetch_roster() {
        Ok(entries) => {
            register_roster(&entries);
            if let Some(p) = cache {
                save_cache(p, &entries);
            }
            RosterSource::Server
        }
        Err(e) => {
            let why = e.to_string();
            if let Some(entries) = cache.and_then(load_cache) {
                register_roster(&entries);
                RosterSource::Cache(why)
            } else {
                register_roster(&[]);
                RosterSource::Builtin(why)
            }
        }
    }
}

/// 로컬 모드: `<dir>/roster.json`이 있으면 등록한다.
pub fn load_local(dir: &Path) -> RosterSource {
    match load_cache(&dir.join("roster.json")) {
        Some(entries) => {
            register_roster(&entries);
            RosterSource::LocalFile
        }
        None => {
            register_roster(&[]);
            RosterSource::LocalBuiltin
        }
    }
}
