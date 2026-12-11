//! `madang-yard`: 마당 정적 화면을 미리 보는 읽기 전용 서버.
//!
//! ```text
//! madang-yard --dir madang-data --addr 127.0.0.1:7878
//! ```
//!
//! 쓰기 API가 없다. 화면은 `madang sync`가 만든 `yard-data.json`만 읽는다.
//! 스냅샷이 없으면 화면에 동기화 안내가 보인다.
//! 인증이 없으므로 기본으로 이 컴퓨터(127.0.0.1)에서만 연다.

use clap::Parser;
use moru_madang::web;
use std::net::SocketAddr;
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "madang-yard", version, about = "모루 마당 정적 화면 미리 보기 (보기 전용)")]
struct Args {
    /// 데이터 디렉터리 (yard-data.json 스냅샷이 있는 곳)
    #[arg(long, env = "MADANG_DIR", default_value = "madang-data")]
    dir: PathBuf,
    /// 열 주소. 인증이 없으니 밖으로 열지 마세요.
    #[arg(long, env = "MADANG_ADDR", default_value = "127.0.0.1:7878")]
    addr: SocketAddr,
}

#[tokio::main]
async fn main() -> std::process::ExitCode {
    let args = Args::parse();
    if !args.addr.ip().is_loopback() {
        eprintln!("주의: {}에 엽니다. 이 서버에는 인증이 없습니다.", args.addr);
    }
    let snapshot = args.dir.join(moru_madang::sync::SNAPSHOT_FILE);
    if !snapshot.exists() {
        println!(
            "아직 스냅샷이 없습니다. 먼저 `madang sync`를 실행해 주세요 ({}).",
            snapshot.display()
        );
    }
    let listener = match tokio::net::TcpListener::bind(args.addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("오류: {}에 열 수 없습니다: {e}", args.addr);
            return std::process::ExitCode::FAILURE;
        }
    };
    println!(
        "모루 마당(보기 전용)을 열었습니다: http://{}  (스냅샷: {})",
        args.addr,
        snapshot.display()
    );
    let app = web::router(args.dir);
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
