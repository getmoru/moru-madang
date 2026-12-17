//! 참여자 명단: 서버(데이터 저장소)에서 읽기, 캐시로 버티기, 기본 명단으로 돌아가기.
//!
//! 명단은 프로세스 전역이라 이 파일은 한 테스트 안에서 순서대로 확인한다.
use moru_madang::model::parse_roster_json;
use moru_madang::roster::{self, RosterSource};
use moru_madang::{register_roster, Agent, GitHubIssueStore, RosterEntry};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;

const AUTH_JSON: &str = r#"{
  "agents": { "pickle": { "ver": 1, "pairing_hash": "not-copied" } },
  "roster": {
    "zeta": { "name": "제타", "role": "나중에 추가", "added_at": 200 },
    "pickle": { "name": "피클", "role": "HTTP API 에이전트", "added_at": 100 },
    "gone": { "name": "빠짐", "added_at": 50, "removed": true },
    "Bad ID!": { "name": "무시" },
    "muse": { "name": "뮤즈2", "role": "덮어쓴 역할", "added_at": 10 }
  }
}"#;

/// `/repos/o/r/contents/madang-auth.json`에 AUTH_JSON을 돌려주는 아주 작은 HTTP 서버.
fn mock_github() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut first = String::new();
            reader.read_line(&mut first).unwrap();
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
            let mut body = vec![0; len];
            let _ = reader.read_exact(&mut body);
            let (code, text) = if first.contains("/contents/madang-auth.json") {
                ("200 OK", AUTH_JSON)
            } else {
                ("404 Not Found", "{}")
            };
            let resp = format!(
                "HTTP/1.1 {code}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                text.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    format!("http://{addr}")
}

#[test]
fn roster_comes_from_server_then_cache_then_builtins() {
    // 기본 명단: 서버를 읽기 전에도 기본 참여자는 항상 있다
    let known = Agent::known();
    assert_eq!(known.first(), Some(&Agent::Mochi));
    assert_eq!(known.last(), Some(&Agent::Owner));
    assert!(Agent::parse_known("pickle").is_err());

    // 파싱: 추가한 때 순서, 형식이 틀린 ID 무시, 인증 정보는 담지 않음
    let entries = parse_roster_json(AUTH_JSON).unwrap();
    let ids: Vec<&str> = entries.iter().map(|e| e.id.as_str()).collect();
    assert_eq!(ids, vec!["muse", "gone", "pickle", "zeta"]);

    // 서버에서 읽기
    let base = mock_github();
    let store = GitHubIssueStore::with_api_base("o/r", "test-token", &base).unwrap();
    let cache =
        std::env::temp_dir().join(format!("moru-madang-roster-{}.json", std::process::id()));
    let _ = std::fs::remove_file(&cache);
    assert_eq!(
        roster::load_from_github(&store, Some(&cache)),
        RosterSource::Server
    );

    let pickle = Agent::parse_known("pickle").expect("서버 명단의 pickle");
    assert_eq!(
        pickle.display(),
        ("피클".to_string(), "HTTP API 에이전트".to_string())
    );
    assert_eq!(Agent::Muse.display().0, "뮤즈2");
    assert!(Agent::parse_known("gone").is_err());
    let known: Vec<String> = Agent::known().iter().map(|a| a.to_string()).collect();
    assert_eq!(
        known,
        vec!["mochi", "muse", "duet", "bird", "moru", "geuli", "pickle", "zeta", "owner"]
    );

    // 캐시에는 명단만 있고 인증 정보는 없다
    let cached = std::fs::read_to_string(&cache).unwrap();
    assert!(
        cached.contains("pickle") && !cached.contains("pairing_hash"),
        "{cached}"
    );

    // 오프라인: 서버를 못 읽으면 마지막 캐시를 쓴다
    register_roster(&[]);
    assert!(Agent::parse_known("pickle").is_err());
    let dead = GitHubIssueStore::with_api_base("o/r", "test-token", "http://127.0.0.1:9").unwrap();
    let source = roster::load_from_github(&dead, Some(&cache));
    assert!(matches!(source, RosterSource::Cache(_)), "{source:?}");
    assert!(source.warning().is_some());
    assert!(Agent::parse_known("pickle").is_ok());

    // 캐시도 없으면 기본 명단만
    let _ = std::fs::remove_file(&cache);
    let source = roster::load_from_github(&dead, Some(&cache));
    assert!(matches!(source, RosterSource::Builtin(_)), "{source:?}");
    assert!(Agent::parse_known("pickle").is_err());
    assert!(Agent::parse_known("duet").is_ok());

    // 서버 데이터에 명단에 없는 참여자가 있어도 읽기는 된다 (owner로 바뀌지 않음)
    let a: Agent = serde_json::from_str("\"newbie\"").unwrap();
    assert_eq!(a.as_str(), "newbie");
    assert_eq!(serde_json::to_string(&a).unwrap(), "\"newbie\"");

    // 같은 ID는 같은 값으로 모인다
    register_roster(&[RosterEntry {
        id: "pickle".into(),
        name: "피클".into(),
        role: String::new(),
        added_at: 1,
        removed: false,
    }]);
    assert_eq!("PICKLE".parse::<Agent>().unwrap(), pickle);
}
