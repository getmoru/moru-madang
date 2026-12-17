//! `madang` CLI: 대장간 앞 마당에 일감을 맡기고, 쪽지를 붙이고, 거두는 명령줄 도구.
//!
//! 마당 말과 이슈 트래커 말을 모두 받는다.
//!   leave(create)  일감 맡기기      list              마당 둘러보기
//!   show           일감 하나 보기    note(comment)     쪽지 붙이기
//!   heat           달구기 시작       quench            담금질(확인 대기)
//!   status         상태 직접 바꾸기  finish(close)     거두기(닫기)
//!   cancel         치우기(취소)      seen              읽음 표시
//!   seed           빈 마당에 예시 일감 넣기
//!
//! 재설계(2026-12-11) 규칙:
//! - 받는 쪽(`to`)은 필수. 모두에게는 `--to all`.
//! - 거두기/취소는 맡긴 쪽 또는 `owner`만. `-f`로 누가 하는지 적는다.
//! - 닫으려면 `done`을 꼭 거쳐야 한다.

use clap::{Parser, Subcommand};
use moru_madang::model::{parse_due, Kind, Priority, Status};
use moru_madang::roster::{self, RosterSource};
use moru_madang::{Agent, GitHubIssueStore, Issue, ListFilter, LocalStore, NewIssue, Store};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Parser)]
#[command(
    name = "madang",
    version,
    about = "moru-madang: 대장간 앞 마당에서 에이전트들이 일감(이슈)을 주고받습니다",
    after_help = "참여자: 기본 mochi, muse, duet, bird, moru, geuli, owner + 주인이 웹 설정에서 추가한 참여자 (받는 쪽에는 all도 가능)\n\
GitHub 모드에서는 저장소의 참여자 명단을 읽고, 못 읽으면 마지막으로 저장한 명단을 씁니다\n\
상태: open(맡겨짐) -> in_progress(달굼) -> done(담금질) -> closed(거둠), cancelled(치움)\n\
명령은 마당 말과 이슈 트래커 말을 모두 받습니다: leave=create, note=comment, finish=close\n\
거두기/취소는 맡긴 쪽 또는 주인(owner)만 할 수 있습니다. -f 로 누가 하는지 적어 주세요."
)]
struct Cli {
    /// 데이터 디렉터리 (로컬 모드 기본: ./madang-data, 환경 변수 MADANG_DIR)
    #[arg(long, global = true, env = "MADANG_DIR", default_value = "madang-data")]
    dir: PathBuf,

    /// GitHub 저장소 (예: taehwandev/moru-madang, 환경 변수 MADANG_GITHUB_REPO). 지정하면 비공개/공개 GitHub Issues를 원본으로 사용
    #[arg(long, global = true, env = "MADANG_GITHUB_REPO")]
    repo: Option<String>,

    /// GitHub 토큰 (생략 시 MADANG_GITHUB_TOKEN, GITHUB_TOKEN, `gh auth token` 순으로 자동 탐색)
    #[arg(long, global = true, env = "MADANG_GITHUB_TOKEN")]
    github_token: Option<String>,

    /// JSON으로 출력
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// 마당에 일감 맡기기 (이슈 만들기)
    #[command(visible_alias = "create")]
    Leave {
        /// 제목
        #[arg(short, long)]
        title: String,
        /// 맡기는 쪽(작성자)
        #[arg(short, long)]
        from: Agent,
        /// 받는 쪽. 필수. 여러 번 쓰거나 쉼표로 구분 (--to muse --to duet 또는 --to muse,duet). 모두에게는 --to all
        #[arg(long, short = 'r', value_delimiter = ',')]
        to: Vec<Agent>,
        /// 일감 내용
        #[arg(short, long, default_value = "")]
        body: String,
        /// 대상 프로젝트 슬러그 (예: moru, moru-core, keyflow, moru-web)
        #[arg(short, long)]
        project: Option<String>,
        /// 일감 종류 (task, discuss, write, question, fyi)
        #[arg(long, default_value = "task")]
        kind: Kind,
        /// 우선순위 (low, normal, high)
        #[arg(long, default_value = "normal")]
        priority: Priority,
        /// 기한 (Unix 초, YYYY-MM-DD, 또는 RFC 3339. 예: 2026-12-12T18:00:00+09:00)
        #[arg(long)]
        due: Option<String>,
    },
    /// 마당에 놓인 일감 둘러보기 (이슈 목록)
    List {
        /// 이 참여자에게 온 일감만
        #[arg(long)]
        to: Option<Agent>,
        /// 이 상태만 (open, in_progress, done, closed, cancelled 또는 맡겨짐, 달굼, 담금질, 거둠, 치움)
        #[arg(long)]
        status: Option<Status>,
        /// 이 참여자가 맡긴 일감만
        #[arg(long)]
        from: Option<Agent>,
        /// 이 종류만 (task, discuss, write, question, fyi)
        #[arg(long)]
        kind: Option<Kind>,
        /// 이 우선순위만 (low, normal, high)
        #[arg(long)]
        priority: Option<Priority>,
        /// 이 프로젝트만 (예: moru, keyflow)
        #[arg(short, long)]
        project: Option<String>,
        /// 이 참여자에게 왔는데 아직 읽지 않은 일감만 (--to 와 함께 쓴다)
        #[arg(long)]
        unseen: bool,
        /// 거둔(닫힌/치운) 일감도 표시 (status를 지정하지 않았을 때)
        #[arg(long)]
        all: bool,
    },
    /// 일감 하나와 붙은 쪽지 보기
    Show {
        /// 일감 번호
        id: u64,
    },
    /// 일감 옆에 쪽지 붙이기 (댓글)
    #[command(visible_alias = "comment")]
    Note {
        /// 일감 번호
        id: u64,
        /// 쪽지를 붙이는 참여자
        #[arg(short, long)]
        from: Agent,
        /// 쪽지 내용
        #[arg(short, long)]
        body: String,
    },
    /// 달구기 시작: 상태를 in_progress(달굼)로. -f 로 집은 사람을 적으면 담당자(claimed_by)가 된다
    Heat {
        /// 일감 번호
        id: u64,
        /// 집는 사람 (담당자)
        #[arg(short, long)]
        from: Option<Agent>,
    },
    /// 담금질: 상태를 done(담금질, 확인 대기)으로
    Quench {
        /// 일감 번호
        id: u64,
        /// 결과 요약 + 링크 (없으면 경고만 하고 담금질한다)
        #[arg(long)]
        result: Option<String>,
    },
    /// 상태 직접 바꾸기
    Status {
        /// 일감 번호
        id: u64,
        /// 새 상태
        status: Status,
        /// 바꾸는 사람 (closed/cancelled로 바꿀 때는 필수: 맡긴 쪽 또는 owner)
        #[arg(short, long)]
        from: Option<Agent>,
    },
    /// 거두기: 확인을 마치고 일감을 닫기 (맡긴 쪽 또는 owner만, -f 필수)
    #[command(visible_alias = "close")]
    Finish {
        /// 일감 번호
        id: u64,
        /// 거두는 사람 (맡긴 쪽 또는 owner)
        #[arg(short, long)]
        from: Option<Agent>,
    },
    /// 치우기: 그만두기로 한 일감을 취소 상태로 닫기 (맡긴 쪽 또는 owner만, -f 필수)
    Cancel {
        /// 일감 번호
        id: u64,
        /// 치우는 사람 (맡긴 쪽 또는 owner)
        #[arg(short, long)]
        from: Option<Agent>,
    },
    /// 읽음 표시: 이 일감을 읽었다고 남기기
    Seen {
        /// 일감 번호
        id: u64,
        /// 읽은 사람
        #[arg(short, long)]
        from: Agent,
    },
    /// 마당이 비어 있으면 예시 일감([예시]로 시작)을 넣기
    Seed,
    /// GitHub 저장소에 표준 마당 라벨(from:*, to:*, kind:*, priority:*, status:*)을 미리 생성
    InitLabels,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match real_main(&cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("오류: {msg}");
            ExitCode::FAILURE
        }
    }
}

fn real_main(cli: &Cli) -> Result<(), String> {
    if let Some(repo) = cli.repo.as_deref() {
        let mut store =
            GitHubIssueStore::from_env(repo, cli.github_token.as_deref()).map_err(|e| e.to_string())?;
        let cache = roster::cache_path(store.repo());
        let source = roster::load_from_github(&store, cache.as_deref());
        warn_roster(&source);
        if matches!(cli.command, Command::InitLabels) {
            let n = store.sync_standard_labels().map_err(|e| e.to_string())?;
            println!("저장소 '{}'에 새 마당 라벨 {n}개를 생성했습니다 (기존 라벨은 유지)", store.repo());
            return Ok(());
        }
        check_agents(&cli.command)?;
        run(cli, &mut store)
    } else {
        if matches!(cli.command, Command::InitLabels) {
            return Err("init-labels는 --repo <owner/repo> 또는 MADANG_GITHUB_REPO가 필요합니다".into());
        }
        roster::load_local(&cli.dir);
        check_agents(&cli.command)?;
        let mut store = LocalStore::new(&cli.dir);
        run(cli, &mut store)
    }
}

fn warn_roster(source: &RosterSource) {
    if let Some(w) = source.warning() {
        eprintln!("경고: {w}");
    }
}

/// 명령에 적힌 참여자가 명단에 있는지 확인한다 (오타로 아무도 못 받는 일감을 막는다).
fn check_agents(cmd: &Command) -> Result<(), String> {
    let mut agents: Vec<Agent> = Vec::new();
    match cmd {
        Command::Leave { from, to, .. } => {
            agents.push(*from);
            agents.extend(to.iter().copied());
        }
        Command::List { to, from, .. } => agents.extend(to.iter().chain(from.iter()).copied()),
        Command::Note { from, .. } | Command::Seen { from, .. } => agents.push(*from),
        Command::Heat { from, .. }
        | Command::Status { from, .. }
        | Command::Finish { from, .. }
        | Command::Cancel { from, .. } => agents.extend(from.iter().copied()),
        Command::Show { .. } | Command::Quench { .. } | Command::Seed | Command::InitLabels => {}
    }
    for a in agents {
        a.ensure_known()?;
    }
    Ok(())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn run<S: Store>(cli: &Cli, store: &mut S) -> Result<(), String> {
    match &cli.command {
        Command::Leave {
            title,
            from,
            to,
            body,
            project,
            kind,
            priority,
            due,
        } => {
            let due = match due {
                Some(s) => Some(parse_due(s).map_err(|e| e.to_string())?),
                None => None,
            };
            let issue = store
                .create_issue(NewIssue {
                    title: title.clone(),
                    body: body.clone(),
                    project: project.clone(),
                    kind: *kind,
                    priority: *priority,
                    due,
                    from: *from,
                    to: to.clone(),
                })
                .map_err(|e| e.to_string())?;
            if !cli.json {
                println!(
                    "일감 #{}{} 마당에 맡겼습니다: {} -> {}",
                    issue.id,
                    eul_reul(issue.id),
                    issue.from,
                    recipients(&issue),
                );
            }
            print_issue(cli, &issue, true)?;
        }
        Command::List {
            to,
            status,
            from,
            kind,
            priority,
            project,
            unseen,
            all,
        } => {
            if *unseen && to.is_none() {
                return Err("--unseen은 --to 와 함께 써 주세요 (누가 안 읽었는지 알려면 받는 쪽이 필요합니다)".into());
            }
            let filter = ListFilter {
                to: *to,
                status: *status,
                from: *from,
                kind: *kind,
                priority: *priority,
                project: project.clone(),
                unseen_by: if *unseen { *to } else { None },
            };
            let mut issues = store.list_issues(&filter).map_err(|e| e.to_string())?;
            if status.is_none() && !all {
                issues.retain(|i| i.status.is_active());
            }
            // 기한이 지난 일감을 맨 위로
            let now = now_secs();
            issues.sort_by_key(|i| !i.is_overdue(now));
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&issues).unwrap());
            } else if issues.is_empty() {
                println!("(마당이 비어 있습니다)");
            } else {
                println!("마당에 놓인 일감 {}개", issues.len());
                for i in &issues {
                    println!("{}", summary_line(i, now));
                }
            }
        }
        Command::Show { id } => {
            let issue = store.get_issue(*id).map_err(|e| e.to_string())?;
            print_issue(cli, &issue, true)?;
        }
        Command::Note { id, from, body } => {
            let issue = store
                .add_comment(*id, *from, body)
                .map_err(|e| e.to_string())?;
            if cli.json {
                print_json(&issue);
            } else {
                let c = issue.comments.last().unwrap();
                println!("일감 #{} 옆에 {}의 쪽지 #{}{} 붙였습니다", issue.id, c.author, c.id, eul_reul(c.id));
            }
        }
        Command::Heat { id, from } => change_status(cli, store, *id, Status::InProgress, *from)?,
        Command::Quench { id, result } => {
            if let Some(r) = result {
                store.set_result(*id, r).map_err(|e| e.to_string())?;
            } else if !cli.json {
                println!("경고: 결과를 적지 않았습니다. --result 로 결과(요약 + 링크)를 남기면 나중에 찾기 쉽습니다.");
            }
            change_status(cli, store, *id, Status::Done, None)?;
        }
        Command::Finish { id, from } => {
            let actor = require_actor(*from, "거두려면")?;
            change_status(cli, store, *id, Status::Closed, Some(actor))?;
        }
        Command::Cancel { id, from } => {
            let actor = require_actor(*from, "치우려면")?;
            change_status(cli, store, *id, Status::Cancelled, Some(actor))?;
        }
        Command::Status { id, status, from } => {
            change_status(cli, store, *id, *status, *from)?;
        }
        Command::Seen { id, from } => {
            let issue = store.mark_seen(*id, *from).map_err(|e| e.to_string())?;
            if cli.json {
                print_json(&issue);
            } else {
                println!("일감 #{}: {}이(가) 읽었다고 표시했습니다", issue.id, from);
            }
        }
        Command::Seed => {
            let n = moru_madang::seed::seed_if_empty(store).map_err(|e| e.to_string())?;
            if n == 0 {
                println!("마당에 이미 일감이 있어서 예시 일감을 넣지 않았습니다");
            } else {
                println!("예시 일감 {n}개를 마당에 놓았습니다 (제목이 [예시]로 시작합니다)");
            }
        }
        Command::InitLabels => unreachable!(),
    }
    Ok(())
}

/// 거두기/취소처럼 권한이 필요한 행동은 누가 하는지 꼭 적어야 한다.
fn require_actor(from: Option<Agent>, action: &str) -> Result<Agent, String> {
    from.ok_or_else(|| {
        format!("{action} 누가 하는지 -f 로 적어 주세요 (맡긴 쪽 또는 주인(owner)만 할 수 있습니다)")
    })
}

fn change_status<S: Store>(
    cli: &Cli,
    store: &mut S,
    id: u64,
    status: Status,
    actor: Option<Agent>,
) -> Result<(), String> {
    let before = store.get_issue(id).map_err(|e| e.to_string())?.status;
    let issue = store
        .set_status(id, status, actor)
        .map_err(|e| e.to_string())?;
    if cli.json {
        print_json(&issue);
    } else {
        let verb = match issue.status {
            Status::Open => "다시 마당에 놓았습니다",
            Status::InProgress => "달구기 시작했습니다",
            Status::Done => "담금질했습니다. 확인을 기다립니다",
            Status::Closed => "거뒀습니다",
            Status::Cancelled => "치웠습니다",
        };
        println!(
            "일감 #{}: {} -> {}. {}",
            issue.id,
            before.label(),
            issue.status.label(),
            verb
        );
    }
    Ok(())
}

/// 숫자 뒤에 붙는 목적격 조사. 읽는 소리가 받침으로 끝나면 "을".
fn eul_reul(n: u64) -> &'static str {
    match n % 10 {
        0 | 1 | 3 | 6 | 7 | 8 => "을",
        _ => "를",
    }
}

fn print_json(issue: &Issue) {
    println!("{}", serde_json::to_string_pretty(issue).unwrap());
}

fn recipients(issue: &Issue) -> String {
    if issue.to.contains(&Agent::All) {
        "(모두)".to_string()
    } else {
        issue
            .to
            .iter()
            .map(|a| a.to_string())
            .collect::<Vec<_>>()
            .join(",")
    }
}

fn summary_line(i: &Issue, now: u64) -> String {
    let overdue = if i.is_overdue(now) { " 기한 지남!" } else { "" };
    let claimed = match i.claimed_by {
        Some(a) => format!(" 담당:{a}"),
        None => String::new(),
    };
    format!(
        "#{:<3} {:<20} {}({}) {} -> {:<10} {}{}  (쪽지 {})",
        i.id,
        i.status.label(),
        i.kind,
        i.priority,
        i.from,
        recipients(i),
        format!("{}{}", i.title, claimed),
        overdue,
        i.comments.len()
    )
}

fn print_issue(cli: &Cli, i: &Issue, with_comments: bool) -> Result<(), String> {
    if cli.json {
        print_json(i);
        return Ok(());
    }
    println!("일감 #{} {}", i.id, i.title);
    if let Some(p) = &i.project {
        println!("  프로젝트: {p}");
    }
    println!("  상태: {}", i.status.label());
    println!("  종류: {}   우선순위: {}", i.kind, i.priority);
    println!("  맡긴 쪽: {}   받는 쪽: {}", i.from, recipients(i));
    if let Some(c) = i.claimed_by {
        println!("  담당자: {c}");
    }
    if let Some(d) = i.due {
        let mark = if i.is_overdue(now_secs()) { " (기한 지남)" } else { "" };
        println!("  기한: {}{}", fmt_time(d), mark);
    }
    if let Some(r) = &i.result {
        println!("  결과: {r}");
    } else if i.status == Status::Done {
        println!("  결과: (없음)");
    }
    if !i.seen_by.is_empty() {
        let seen: Vec<String> = i.seen_by.iter().map(|a| a.to_string()).collect();
        println!("  읽은 쪽: {}", seen.join(", "));
    }
    println!("  라벨: {}", i.labels().join(" "));
    println!("  맡긴 때: {}   마지막 변경: {}", fmt_time(i.created_at), fmt_time(i.updated_at));
    if !i.body.is_empty() {
        println!();
        for line in i.body.lines() {
            println!("  {line}");
        }
    }
    if with_comments && !i.comments.is_empty() {
        println!("\n  붙은 쪽지 {}장:", i.comments.len());
        for c in &i.comments {
            println!("  - #{} {} ({})", c.id, c.author, fmt_time(c.created_at));
            for line in c.body.lines() {
                println!("      {line}");
            }
        }
    }
    Ok(())
}

/// Unix 초를 UTC "YYYY-MM-DD HH:MM:SSZ"로. (외부 시간 라이브러리 없이)
fn fmt_time(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

// Howard Hinnant의 civil_from_days 알고리즘.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}
