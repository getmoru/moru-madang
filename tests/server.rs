//! 정적 보기 전용 화면(라우터)이 스냅샷만 서빙하는지 확인한다. 실제 포트는 열지 않는다.
//! 쓰기 API(/api/...)는 없어야 한다.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use moru_madang::{seed, web, ListFilter, LocalStore, Store};
use serde_json::Value;
use tower::ServiceExt;

fn temp_dir(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("moru-madang-web-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    d
}

async fn call(app: &axum::Router, method: &str, uri: &str) -> (StatusCode, Value, String) {
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let json = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, json, text)
}

#[tokio::test]
async fn page_and_assets_are_served() {
    let dir = temp_dir("page");
    let app = web::router(dir.clone());
    let (s, _, html) = call(&app, "GET", "/").await;
    assert_eq!(s, StatusCode::OK);
    assert!(html.contains("모루 마당"));
    assert!(!html.contains("leave-dialog"), "보기 전용 화면에 일감 맡기기 대화상자가 없어야 한다");
    let (s, _, js) = call(&app, "GET", "/assets/yard.js").await;
    assert_eq!(s, StatusCode::OK);
    assert!(js.contains("yard-data.json"), "화면은 yard-data.json만 읽어야 한다");
    let (s, _, _) = call(&app, "GET", "/assets/yard.css").await;
    assert_eq!(s, StatusCode::OK);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn snapshot_is_served_when_present_and_api_is_gone() {
    let dir = temp_dir("snap");
    // 예시 일감으로 스냅샷을 만든다 (madang sync가 하는 일과 같다).
    let mut store = LocalStore::new(&dir);
    let n = seed::seed_if_empty(&mut store).unwrap();
    assert!(n >= 4);
    let issues = store.list_issues(&ListFilter::default()).unwrap();
    moru_madang::sync::write_snapshot(
        &dir,
        &issues,
        1_796_961_940,
        Some("https://supabase.com/dashboard/project/abcdef".to_string()),
    )
    .unwrap();

    let app = web::router(dir.clone());
    let (s, snap, _) = call(&app, "GET", "/yard-data.json").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(snap["read_only"], true);
    assert_eq!(snap["stages"].as_array().unwrap().len(), 5);
    assert_eq!(snap["stages"][1]["forge_name"], "달굼");
    assert_eq!(snap["stages"][4]["forge_name"], "치움");
    assert_eq!(snap["issues"].as_array().unwrap().len(), n);
    assert_eq!(snap["synced_at"], 1_796_961_940);
    assert_eq!(
        snap["supabase_dashboard_url"],
        "https://supabase.com/dashboard/project/abcdef"
    );

    // 쓰기 API는 사라졌다. 옛날 /api/yard도 404다.
    for uri in ["/api/yard", "/api/issues", "/api/issues/1/notes"] {
        let (s, _, _) = call(&app, "GET", uri).await;
        assert_eq!(s, StatusCode::NOT_FOUND, "{uri}");
    }
    let (s, _, _) = call(&app, "POST", "/api/issues").await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn snapshot_missing_is_a_helpful_404() {
    let dir = temp_dir("empty");
    let app = web::router(dir.clone());
    let (s, err, _) = call(&app, "GET", "/yard-data.json").await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert!(
        err["error"].as_str().unwrap().contains("madang sync"),
        "{}",
        err
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn seed_fills_an_empty_yard_once_with_labeled_samples() {
    let dir = temp_dir("seed");
    let mut store = LocalStore::new(&dir);
    let n = seed::seed_if_empty(&mut store).unwrap();
    assert!(n >= 4);
    let all = store.list_issues(&ListFilter::default()).unwrap();
    assert_eq!(all.len(), n);
    assert!(all.iter().all(|i| i.title.starts_with(seed::SAMPLE_PREFIX)));
    // 다섯 단계가 모두 채워진다
    for st in moru_madang::Status::ALL {
        assert!(all.iter().any(|i| i.status == st), "{st} 비어 있음");
    }
    assert_eq!(seed::seed_if_empty(&mut store).unwrap(), 0);
    let _ = std::fs::remove_dir_all(&dir);
}
