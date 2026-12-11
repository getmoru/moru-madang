//! Supabase 저장소 테스트. 라이브 프로젝트 없이 할 수 있는 것만 테스트한다.
//! (행 ↔ 모델 변환, 설정 검증, 쿼리 만들기, 동기화 스냅샷, 정적 화면 쓰기 금지)
use moru_madang::model::{Agent, Comment, Issue, Kind, Priority, Status};
use moru_madang::supabase_store::{
    comment_from_row, comment_to_row, dashboard_url_for, issue_from_row, issue_to_row,
    list_query, CommentRow, IssueRow, SupabaseStore,
};
use moru_madang::store::{ListFilter, LocalStore};
use moru_madang::Store;
use moru_madang::sync;
use moru_madang::web;
use std::path::PathBuf;

fn sample_issue() -> Issue {
    Issue {
        id: 7,
        title: "릴리스 노트 초안 써 주기".to_string(),
        body: "이번 주 변경 사항을 정리해 줘".to_string(),
        kind: Kind::Task,
        priority: Priority::High,
        due: Some(1_797_000_000),
        from: Agent::Owner,
        to: vec![Agent::Mochi, Agent::Muse],
        claimed_by: Some(Agent::Mochi),
        status: Status::InProgress,
        result: Some("PR #5에 초안 있음".to_string()),
        seen_by: vec![Agent::Mochi],
        comments: vec![Comment {
            id: 1,
            author: Agent::Mochi,
            body: "절반쯤 했어요".to_string(),
            created_at: 1_796_961_940,
        }],
        created_at: 1_796_961_900,
        updated_at: 1_796_961_940,
    }
}

fn sample_row() -> IssueRow {
    IssueRow {
        id: Some(7),
        title: "릴리스 노트 초안 써 주기".to_string(),
        body: "이번 주 변경 사항을 정리해 줘".to_string(),
        kind: "task".to_string(),
        priority: "high".to_string(),
        due: Some(1_797_000_000),
        from: "owner".to_string(),
        to: vec!["mochi".to_string(), "muse".to_string()],
        claimed_by: Some("mochi".to_string()),
        status: "in_progress".to_string(),
        result: Some("PR #5에 초안 있음".to_string()),
        seen_by: vec!["mochi".to_string()],
        created_at: 1_796_961_900,
        updated_at: 1_796_961_940,
        comments: Some(vec![CommentRow {
            id: Some(1),
            issue_id: 7,
            author: "mochi".to_string(),
            body: "절반쯤 했어요".to_string(),
            created_at: 1_796_961_940,
        }]),
    }
}

#[test]
fn issue_row_round_trip() {
    let issue = sample_issue();
    let row = issue_to_row(&issue);
    // JSON으로 한 번 갔다 와도 (PostgREST가 하는 일) 같아야 한다.
    let text = serde_json::to_string(&row).unwrap();
    assert!(!text.contains("comments"), "쓰기 본문에 쪽지를 함께 보내지 않는다");
    let row2: IssueRow = serde_json::from_str(&text).unwrap();
    assert_eq!(row, row2);
    let back = issue_from_row(sample_row()).unwrap();
    assert_eq!(back, issue);
}

#[test]
fn comment_row_round_trip() {
    let row = comment_to_row(7, Agent::Mochi, "절반쯤 했어요", 1_796_961_940);
    assert_eq!(row.id, None, "새 쪽지의 id는 서버에서 만든다");
    let text = serde_json::to_string(&row).unwrap();
    let row2: CommentRow = serde_json::from_str(&text).unwrap();
    assert_eq!(row, row2);
    let mut with_id = row2;
    with_id.id = Some(1);
    let back = comment_from_row(with_id).unwrap();
    assert_eq!(back.author, Agent::Mochi);
    assert_eq!(back.body, "절반쯤 했어요");
}

#[test]
fn row_with_unknown_values_is_rejected() {
    let mut row = sample_row();
    row.kind = "nope".to_string();
    assert!(issue_from_row(row).is_err());

    let mut row = sample_row();
    row.status = "bogus".to_string();
    assert!(issue_from_row(row).is_err());

    let mut row = sample_row();
    row.to = vec![];
    assert!(issue_from_row(row).is_err(), "받는 쪽이 비어 있으면 안 된다");

    let mut row = sample_row();
    row.id = None;
    assert!(issue_from_row(row).is_err());
}

#[test]
fn from_parts_requires_url_and_key() {
    let err = SupabaseStore::from_parts(None, None).unwrap_err();
    assert!(err.contains("SUPABASE_URL"), "{err}");
    assert!(!err.contains("secret"), "오류 메시지에 키 값이 없어야 한다");

    let err = SupabaseStore::from_parts(
        Some("https://abcdef.supabase.co".to_string()),
        None,
    )
    .unwrap_err();
    assert!(err.contains("SUPABASE_KEY"), "{err}");

    let err = SupabaseStore::from_parts(Some("not-a-url".to_string()), Some("k".to_string()))
        .unwrap_err();
    assert!(err.contains("SUPABASE_URL"), "{err}");

    // 네트워크 호출 없이 만들어진다.
    let store = SupabaseStore::from_parts(
        Some("https://abcdef.supabase.co/".to_string()),
        Some("dummy-key-for-test".to_string()),
    )
    .unwrap();
    assert_eq!(store.rest_url(), "https://abcdef.supabase.co/rest/v1");
    // Debug에도 키가 찍히지 않는다.
    assert!(!format!("{store:?}").contains("dummy-key-for-test"));
}

#[test]
fn dashboard_url_derivation() {
    assert_eq!(
        dashboard_url_for("https://abcdef.supabase.co"),
        Some("https://supabase.com/dashboard/project/abcdef".to_string())
    );
    assert_eq!(
        dashboard_url_for("https://abcdef.supabase.co/"),
        Some("https://supabase.com/dashboard/project/abcdef".to_string())
    );
    assert_eq!(dashboard_url_for("https://example.com"), None);
    assert_eq!(dashboard_url_for("not a url"), None);
    assert_eq!(dashboard_url_for("https://a.b.supabase.co"), None);
}

#[test]
fn list_query_sends_only_server_side_filters() {
    let filter = ListFilter {
        to: Some(Agent::Muse),
        status: Some(Status::Open),
        kind: Some(Kind::Question),
        priority: None,
        from: None,
        unseen_by: Some(Agent::Muse),
    };
    let q = list_query(&filter);
    assert!(q.iter().any(|(k, v)| k == "status" && v == "eq.open"));
    assert!(q.iter().any(|(k, v)| k == "kind" && v == "eq.question"));
    // 받는 쪽/읽음은 서버로 보내지 않고 클라이언트에서 거른다.
    assert!(!q.iter().any(|(k, _)| k == "to"));
    assert!(!q.iter().any(|(k, _)| k == "unseen_by"));
    assert!(q.iter().any(|(k, v)| k == "select" && v == "*,comments(*)"));
}

fn temp_dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("moru-madang-sync-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}

#[test]
fn replace_all_and_snapshot_write_yard_data() {
    let dir = temp_dir("snap");
    let mut issue = sample_issue();
    issue.due = Some(1); // 기한 지남
    let mut other = sample_issue();
    other.id = 8;
    other.title = "둘째 일감".to_string();
    other.status = Status::Open;
    other.due = None;
    other.claimed_by = None;

    let store = LocalStore::new(&dir);
    store.replace_all(vec![issue.clone(), other.clone()]).unwrap();
    // 갈아엎은 캐시를 다시 읽으면 그대로 나온다. 다음 id는 가장 큰 id + 1이다.
    let store2 = LocalStore::new(&dir);
    let all = store2.list_issues(&ListFilter::default()).unwrap();
    assert_eq!(all.len(), 2);

    sync::write_snapshot(
        &dir,
        &all,
        1_796_961_940,
        Some("https://supabase.com/dashboard/project/abcdef".to_string()),
    )
    .unwrap();
    let text = std::fs::read_to_string(dir.join(sync::SNAPSHOT_FILE)).unwrap();
    let snap: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(snap["read_only"], true);
    assert_eq!(snap["stages"].as_array().unwrap().len(), 5);
    assert_eq!(snap["issues"].as_array().unwrap().len(), 2);
    assert_eq!(snap["synced_at"], 1_796_961_940);
    assert_eq!(
        snap["supabase_dashboard_url"],
        "https://supabase.com/dashboard/project/abcdef"
    );
    // 스냅샷 모양은 web::yard_snapshot이 만든 것과 같다.
    let built = web::yard_snapshot(all, 1_796_961_940, None);
    assert_eq!(built.issues.len(), 2);
    assert!(built.read_only);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn static_view_makes_no_write_calls() {
    // 정적 화면(yard.js)은 yard-data.json을 GET으로만 읽는다.
    let js = include_str!("../src/web/assets/yard.js");
    assert!(js.contains("yard-data.json"), "스냅샷을 읽어야 한다");
    assert!(!js.contains("/api/"), "쓰기 API 경로가 없어야 한다");
    assert!(!js.contains("method:"), "POST/PUT/PATCH/DELETE 같은 쓰기 호출이 없어야 한다");
    assert_eq!(
        js.matches("fetch(").count(),
        1,
        "yard.js의 fetch는 yard-data.json GET 한 번뿐이어야 한다"
    );

    let html = include_str!("../src/web/assets/index.html");
    assert!(!html.contains("leave-dialog"), "일감 맡기기 대화상자가 없어야 한다");
    assert!(!html.contains("leave-form"), "일감 맡기기 폼이 없어야 한다");
    assert!(html.contains("supabase-link"), "Supabase에서 열기 링크가 있어야 한다");
}
