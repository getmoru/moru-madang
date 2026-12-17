//! `madang-yard`: 모루 마당 웹 보드 서버.
//!
//! - GitHub Private/Public 저장소 모드 (설치형 표준):
//!   `madang-yard --repo taehwandev/madang --addr 127.0.0.1:7878`
//! - 외부 공개 시 로그인 잠금 (패스코드 또는 GitHub OAuth + 허용 계정):
//!   `MADANG_PASSCODE=... madang-yard --repo taehwandev/madang --addr 0.0.0.0:7878`
//!   `MADANG_GITHUB_CLIENT_ID=... MADANG_GITHUB_CLIENT_SECRET=... MADANG_ALLOWED_USERS=taehwandev madang-yard ...`

use clap::Parser;
use moru_madang::web::auth::{parse_agent_tokens, AuthConfig, GitHubOAuthConfig};
use moru_madang::web::{self, SourceInfo};
use moru_madang::{roster, seed, GitHubIssueStore, LocalStore};
use std::net::SocketAddr;
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "madang-yard", version, about = "모루 마당 웹 보드 서버 (GitHub Issues / 로컬 JSON + 로그인 잠금)")]
struct Args {
    /// GitHub 저장소 (예: taehwandev/madang, 환경 변수 MADANG_GITHUB_REPO).
    #[arg(long, env = "MADANG_GITHUB_REPO")]
    repo: Option<String>,
    /// GitHub 토큰 (생략 시 MADANG_GITHUB_TOKEN, GITHUB_TOKEN, `gh auth token` 순으로 자동 탐색)
    #[arg(long, env = "MADANG_GITHUB_TOKEN")]
    github_token: Option<String>,
    /// 로컬 데이터 디렉터리 (--repo 미지정 시 사용)
    #[arg(long, env = "MADANG_DIR", default_value = "madang-data")]
    dir: PathBuf,
    /// 열 주소 (기본 127.0.0.1:7878)
    #[arg(long, env = "MADANG_ADDR", default_value = "127.0.0.1:7878")]
    addr: SocketAddr,
    /// 마당이 비어 있으면 예시 일감([예시]로 시작)을 넣고 시작 (로컬 모드 전용)
    #[arg(long)]
    seed: bool,
    /// 간편 패스코드 잠금 (환경 변수 MADANG_PASSCODE)
    #[arg(long, env = "MADANG_PASSCODE")]
    passcode: Option<String>,
    /// GitHub OAuth Client ID (환경 변수 MADANG_GITHUB_CLIENT_ID)
    #[arg(long, env = "MADANG_GITHUB_CLIENT_ID")]
    github_client_id: Option<String>,
    /// GitHub OAuth Client Secret (환경 변수 MADANG_GITHUB_CLIENT_SECRET)
    #[arg(long, env = "MADANG_GITHUB_CLIENT_SECRET")]
    github_client_secret: Option<String>,
    /// GitHub OAuth 허용 계정 목록 (쉼표 구분, 예: taehwandev, 환경 변수 MADANG_ALLOWED_USERS)
    #[arg(long, env = "MADANG_ALLOWED_USERS", value_delimiter = ',')]
    allowed_users: Vec<String>,
    /// 외부 공개 URL (OAuth 콜백용, 선택, 예: https://madang.example.com)
    #[arg(long, env = "MADANG_PUBLIC_URL")]
    public_url: Option<String>,
    /// 에이전트 전용 Bearer 토큰 (형식: mochi:tok1,muse:tok2,duet:tok3,moru:tok4)
    #[arg(long, env = "MADANG_AGENT_TOKENS")]
    agent_tokens: Option<String>,
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let args = Args::parse();
    let (shared_store, source, display_target) = if let Some(repo) = args.repo.as_deref() {
        match GitHubIssueStore::from_env(repo, args.github_token.as_deref()) {
            Ok(store) => {
                let normalized = store.repo().to_string();
                // 참여자 명단: 서버에서 읽고(못 읽으면 캐시), 주인이 웹에서 추가하면 1분 안에 반영
                let cache = roster::cache_path(&normalized);
                if let Some(w) = roster::load_from_github(&store, cache.as_deref()).warning() {
                    eprintln!("경고: {w}");
                }
                let refresher = store.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(60));
                    let _ = roster::load_from_github(&refresher, cache.as_deref());
                });
                let source = SourceInfo {
                    kind: "github".into(),
                    label: normalized.clone(),
                    url: Some(format!("https://github.com/{normalized}/issues")),
                };
                let target = format!("GitHub Issues ({normalized})");
                (web::shared(store), source, target)
            }
            Err(e) => {
                eprintln!("오류: GitHub 저장소 연결 실패: {e}");
                return std::process::ExitCode::FAILURE;
            }
        }
    } else {
        roster::load_local(&args.dir);
        let mut store = LocalStore::new(&args.dir);
        if args.seed {
            match seed::seed_if_empty(&mut store) {
                Ok(0) => println!("마당에 이미 일감이 있어서 예시 일감은 넣지 않았습니다"),
                Ok(n) => println!("예시 일감 {n}개를 마당에 놓았습니다"),
                Err(e) => {
                    eprintln!("오류: 예시 일감을 넣지 못했습니다: {e}");
                    return std::process::ExitCode::FAILURE;
                }
            }
        }
        let target = store.file_path().display().to_string();
        let source = SourceInfo {
            kind: "local".into(),
            label: target.clone(),
            url: None,
        };
        (web::shared(store), source, target)
    };

    let github_oauth = match (
        args.github_client_id.filter(|s| !s.trim().is_empty()),
        args.github_client_secret.filter(|s| !s.trim().is_empty()),
    ) {
        (Some(client_id), Some(client_secret)) => {
            let allowed_users: Vec<String> = args
                .allowed_users
                .into_iter()
                .map(|u| u.trim().to_ascii_lowercase())
                .filter(|u| !u.is_empty())
                .collect();
            Some(GitHubOAuthConfig {
                client_id,
                client_secret,
                allowed_users,
                public_url: args.public_url.filter(|s| !s.trim().is_empty()),
            })
        }
        _ => None,
    };

    let auth_cfg = AuthConfig {
        passcode: args.passcode.filter(|s| !s.trim().is_empty()),
        github_oauth,
        agent_tokens: args
            .agent_tokens
            .as_deref()
            .map(parse_agent_tokens)
            .unwrap_or_default(),
    };

    if !args.addr.ip().is_loopback() && !auth_cfg.is_enabled() {
        eprintln!(
            "주의: {}에 열지만 로그인 잠금이 꺼져 있습니다. 외부 공개 시 MADANG_PASSCODE 또는 GitHub OAuth를 설정하세요.",
            args.addr
        );
    }

    let listener = match tokio::net::TcpListener::bind(args.addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("오류: {}에 열 수 없습니다: {e}", args.addr);
            return std::process::ExitCode::FAILURE;
        }
    };
    let auth_label = if auth_cfg.is_enabled() { "잠금 켜짐" } else { "로컬 무인증" };
    println!(
        "모루 마당을 열었습니다: http://{}  (연결: {} · {})",
        args.addr, display_target, auth_label
    );
    let app = web::router_with_options(shared_store, source, auth_cfg);
    let served = axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await;
    match served {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("오류: {e}");
            std::process::ExitCode::FAILURE
        }
    }
}
