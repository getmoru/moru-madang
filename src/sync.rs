//! `madang sync`: Supabase(본체)에서 일감을 내려받아 로컬 JSON 캐시와
//! 정적 화면용 스냅샷(`yard-data.json`)을 만든다.
//!
//! 동기화는 한 방향이다. Supabase → 로컬 캐시 + 스냅샷.
//! 로컬에서 바꾼 내용은 Supabase로 올라가지 않는다. 바꾸려면
//! Supabase 대시보드나 `madang` 명령(Supabase 저장소 연결 뒤)으로 한다.
//!
//! 스냅샷에는 키가 들어가지 않는다. 대시보드 URL(프로젝트 주소)만 들어간다.

use crate::store::{ListFilter, LocalStore, Result, Store, StoreError};
use crate::supabase_store::SupabaseStore;
use crate::web;
use crate::Issue;
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

/// 정적 화면이 읽는 스냅샷 파일 이름. 데이터 디렉터리(`--dir`) 안에 둔다.
pub const SNAPSHOT_FILE: &str = "yard-data.json";

/// 동기화 결과.
#[derive(Debug, Clone)]
pub struct SyncReport {
    /// 내려받은 일감 개수
    pub pulled: usize,
    /// 동기화한 시각 (Unix 초)
    pub synced_at: u64,
    /// Supabase 대시보드 URL (보기 전용 화면의 "Supabase에서 열기" 링크용)
    pub dashboard_url: Option<String>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 스냅샷(`yard-data.json`)을 쓴다. 참여자, 다섯 단계, 모든 일감,
/// 동기화 시각, 대시보드 URL이 들어간다.
pub fn write_snapshot(
    dir: &Path,
    issues: &[Issue],
    synced_at: u64,
    dashboard_url: Option<String>,
) -> Result<()> {
    let snapshot = web::yard_snapshot(issues.to_vec(), synced_at, dashboard_url);
    let json = serde_json::to_string_pretty(&snapshot)
        .map_err(|e| StoreError::Json(e))?;
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!("{SNAPSHOT_FILE}.tmp"));
    fs::write(&tmp, format!("{json}\n"))?;
    fs::rename(&tmp, dir.join(SNAPSHOT_FILE))?;
    Ok(())
}

/// Supabase에서 모든 일감을 내려받아 로컬 캐시를 갈아엎고 스냅샷을 쓴다.
/// 설정(SUPABASE_URL / SUPABASE_KEY)이 없으면 설정 방법을 담은 오류를 낸다.
pub fn sync_from_supabase(dir: &Path) -> std::result::Result<SyncReport, String> {
    let remote = SupabaseStore::from_env()?;
    let dashboard_url = remote.dashboard_url();
    let issues = remote
        .list_issues(&ListFilter::default())
        .map_err(|e| e.to_string())?;
    let pulled = issues.len();
    let local = LocalStore::new(dir);
    local
        .replace_all(issues.clone())
        .map_err(|e| e.to_string())?;
    let synced_at = now();
    write_snapshot(dir, &issues, synced_at, dashboard_url.clone())
        .map_err(|e| e.to_string())?;
    Ok(SyncReport {
        pulled,
        synced_at,
        dashboard_url,
    })
}
