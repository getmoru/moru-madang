use moru_madang::model::{parse_due, Kind, Priority, Status, MAX_TITLE_LEN};
use moru_madang::{Agent, ListFilter, LocalStore, NewIssue, Store, StoreError};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// 테스트마다 고유한 임시 디렉터리.
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!(
            "moru-madang-test-{}-{}-{n}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        TempDir(p)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn new_issue(title: &str, from: Agent, to: &[Agent]) -> NewIssue {
    NewIssue {
        title: title.into(),
        body: "본문".into(),
        project: None,
        kind: Kind::Task,
        priority: Priority::Normal,
        due: None,
        from,
        to: to.to_vec(),
    }
}

#[test]
fn create_assigns_increasing_ids_and_open_status() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    let a = s.create_issue(new_issue("첫 일", Agent::Owner, &[Agent::Mochi])).unwrap();
    let b = s.create_issue(new_issue("둘째 일", Agent::Mochi, &[Agent::Muse])).unwrap();
    assert_eq!((a.id, b.id), (1, 2));
    assert_eq!(a.status, Status::Open);
    assert_eq!(a.kind, Kind::Task);
    assert_eq!(a.priority, Priority::Normal);
    assert_eq!(a.due, None);
    assert_eq!(a.claimed_by, None);
    assert_eq!(a.result, None);
    assert!(a.seen_by.is_empty());
    assert_eq!(
        a.labels(),
        vec!["from:owner", "kind:task", "priority:normal", "to:mochi", "status:open"]
    );
}

#[test]
fn data_persists_across_store_instances() {
    let d = TempDir::new();
    {
        let mut s = LocalStore::new(&d.0);
        s.create_issue(new_issue("저장 확인", Agent::Owner, &[Agent::Duet])).unwrap();
    }
    let s = LocalStore::new(&d.0);
    let got = s.get_issue(1).unwrap();
    assert_eq!(got.title, "저장 확인");
    assert!(d.0.join("madang.json").exists());
}

#[test]
fn duplicate_recipients_are_removed() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    let i = s
        .create_issue(new_issue("중복", Agent::Owner, &[Agent::Muse, Agent::Muse, Agent::Duet]))
        .unwrap();
    assert_eq!(i.to, vec![Agent::Muse, Agent::Duet]);
}

#[test]
fn empty_recipients_are_rejected_but_all_is_allowed() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    // 받는 쪽이 비어 있으면 만들 수 없다
    assert!(matches!(
        s.create_issue(new_issue("받을 사람 없음", Agent::Owner, &[])),
        Err(StoreError::Invalid(_))
    ));
    // 모두에게는 all을 쓴다
    let i = s
        .create_issue(new_issue("모두에게", Agent::Owner, &[Agent::All]))
        .unwrap();
    assert!(i.is_addressed_to(Agent::Muse));
    assert!(i.is_addressed_to(Agent::Duet));
}

#[test]
fn empty_or_too_long_title_is_rejected() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    assert!(matches!(
        s.create_issue(new_issue("   ", Agent::Owner, &[Agent::Mochi])),
        Err(StoreError::Invalid(_))
    ));
    let long = "가".repeat(MAX_TITLE_LEN + 1);
    assert!(matches!(
        s.create_issue(new_issue(&long, Agent::Owner, &[Agent::Mochi])),
        Err(StoreError::Invalid(_))
    ));
}

#[test]
fn list_filters_by_recipient_and_status() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    s.create_issue(new_issue("뮤즈에게", Agent::Mochi, &[Agent::Muse])).unwrap();
    s.create_issue(new_issue("듀엣에게", Agent::Mochi, &[Agent::Duet])).unwrap();
    s.create_issue(new_issue("모두에게", Agent::Owner, &[Agent::All])).unwrap();
    s.set_status(2, Status::InProgress, Some(Agent::Duet)).unwrap();

    let to_muse = s
        .list_issues(&ListFilter { to: Some(Agent::Muse), ..Default::default() })
        .unwrap();
    let ids: Vec<u64> = to_muse.iter().map(|i| i.id).collect();
    assert_eq!(ids, vec![1, 3], "to에 all이 있으면 모두에게 온 것으로 본다");

    let in_progress = s
        .list_issues(&ListFilter { status: Some(Status::InProgress), ..Default::default() })
        .unwrap();
    assert_eq!(in_progress.len(), 1);
    assert_eq!(in_progress[0].id, 2);

    let from_owner = s
        .list_issues(&ListFilter { from: Some(Agent::Owner), ..Default::default() })
        .unwrap();
    assert_eq!(from_owner.len(), 1);
}

#[test]
fn comments_are_numbered_per_issue() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    s.create_issue(new_issue("대화", Agent::Owner, &[Agent::Mochi])).unwrap();
    s.add_comment(1, Agent::Mochi, "시작할게요").unwrap();
    let i = s.add_comment(1, Agent::Owner, "좋아요").unwrap();
    assert_eq!(i.comments.len(), 2);
    assert_eq!(i.comments[1].id, 2);
    assert_eq!(i.comments[0].author, Agent::Mochi);
    assert!(matches!(s.add_comment(1, Agent::Owner, "  "), Err(StoreError::Invalid(_))));
    assert!(matches!(s.add_comment(99, Agent::Owner, "없음"), Err(StoreError::NotFound(99))));
}

#[test]
fn status_transitions_follow_redesigned_rules() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    s.create_issue(new_issue("전이", Agent::Owner, &[Agent::Moru])).unwrap();

    // open -> done, open -> closed 는 이제 허용하지 않는다 (done을 꼭 거쳐야 한다)
    assert!(matches!(
        s.set_status(1, Status::Done, None),
        Err(StoreError::InvalidTransition { .. })
    ));
    assert!(matches!(
        s.set_status(1, Status::Closed, Some(Agent::Owner)),
        Err(StoreError::InvalidTransition { .. })
    ));

    // heat: 담당자가 자동으로 정해진다
    let i = s.set_status(1, Status::InProgress, Some(Agent::Moru)).unwrap();
    assert_eq!(i.status, Status::InProgress);
    assert_eq!(i.claimed_by, Some(Agent::Moru));

    assert_eq!(s.set_status(1, Status::Done, None).unwrap().status, Status::Done);
    // done -> open 은 허용하지 않음
    assert!(matches!(
        s.set_status(1, Status::Open, None),
        Err(StoreError::InvalidTransition { .. })
    ));
    // done -> in_progress (다시 작업)는 허용
    assert_eq!(s.set_status(1, Status::InProgress, Some(Agent::Moru)).unwrap().status, Status::InProgress);
    assert_eq!(s.set_status(1, Status::Done, None).unwrap().status, Status::Done);
    // 거두기는 맡긴 쪽 또는 owner만
    assert!(matches!(
        s.set_status(1, Status::Closed, Some(Agent::Moru)),
        Err(StoreError::Forbidden(_))
    ));
    assert!(matches!(
        s.set_status(1, Status::Closed, None),
        Err(StoreError::Forbidden(_))
    ));
    assert_eq!(s.set_status(1, Status::Closed, Some(Agent::Owner)).unwrap().status, Status::Closed);
    // closed 에서는 open(다시 열기)만 가능
    assert!(matches!(
        s.set_status(1, Status::Done, None),
        Err(StoreError::InvalidTransition { .. })
    ));
    // 같은 상태로 바꾸기 불가
    assert!(matches!(
        s.set_status(1, Status::Closed, Some(Agent::Owner)),
        Err(StoreError::InvalidTransition { .. })
    ));
    assert_eq!(s.set_status(1, Status::Open, Some(Agent::Owner)).unwrap().status, Status::Open);
}

#[test]
fn cancelled_is_a_separate_terminal_state() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    s.create_issue(new_issue("취소", Agent::Owner, &[Agent::Muse])).unwrap();
    // open에서 바로 치울 수 있다. 받는 쪽은 치울 수 없다
    assert!(matches!(
        s.set_status(1, Status::Cancelled, Some(Agent::Muse)),
        Err(StoreError::Forbidden(_))
    ));
    let i = s.set_status(1, Status::Cancelled, Some(Agent::Owner)).unwrap();
    assert_eq!(i.status, Status::Cancelled);
    assert!(i.status.is_terminal());
    assert!(!i.status.is_active());
    // 치운 일감은 다시 열 수 있다
    assert_eq!(s.set_status(1, Status::Open, Some(Agent::Owner)).unwrap().status, Status::Open);
}

#[test]
fn result_is_recorded_on_done() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    s.create_issue(new_issue("결과", Agent::Owner, &[Agent::Mochi])).unwrap();
    s.set_status(1, Status::InProgress, Some(Agent::Mochi)).unwrap();
    s.set_result(1, "PR #5에 초안 있음").unwrap();
    let i = s.set_status(1, Status::Done, None).unwrap();
    assert_eq!(i.result.as_deref(), Some("PR #5에 초안 있음"));
    // 결과를 지우면 None이 된다
    let i = s.set_result(1, "   ").unwrap();
    assert_eq!(i.result, None);
}

#[test]
fn seen_marks_are_tracked_and_filterable() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    s.create_issue(new_issue("읽음", Agent::Owner, &[Agent::Muse])).unwrap();
    s.create_issue(new_issue("안 읽음", Agent::Owner, &[Agent::Muse])).unwrap();
    s.mark_seen(1, Agent::Muse).unwrap();
    // 두 번 표시해도 중복되지 않는다
    let i = s.mark_seen(1, Agent::Muse).unwrap();
    assert_eq!(i.seen_by, vec![Agent::Muse]);

    let unseen = s
        .list_issues(&ListFilter { unseen_by: Some(Agent::Muse), ..Default::default() })
        .unwrap();
    assert_eq!(unseen.iter().map(|i| i.id).collect::<Vec<_>>(), vec![2]);
}

#[test]
fn overdue_detection_uses_due_and_active_status() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);
    let mut n = new_issue("기한", Agent::Owner, &[Agent::Mochi]);
    n.due = Some(1); // 1970년: 이미 지남
    s.create_issue(n).unwrap();
    let i = s.get_issue(1).unwrap();
    assert!(i.is_overdue(1_000_000));
    assert!(!i.is_overdue(0));
    // 거두면 기한 지남이 아니다
    s.set_status(1, Status::InProgress, Some(Agent::Mochi)).unwrap();
    s.set_status(1, Status::Done, None).unwrap();
    s.set_status(1, Status::Closed, Some(Agent::Owner)).unwrap();
    assert!(!s.get_issue(1).unwrap().is_overdue(1_000_000));
}

#[test]
fn due_strings_parse() {
    assert_eq!(parse_due("1797000000").unwrap(), 1_797_000_000);
    assert_eq!(parse_due("2026-12-12").unwrap(), 1_797_033_600);
    assert_eq!(parse_due("2026-12-12T18:00:00Z").unwrap(), 1_797_098_400);
    assert_eq!(parse_due("2026-12-12T18:00:00+09:00").unwrap(), 1_797_066_000);
    assert!(parse_due("내일").is_err());
    assert!(parse_due("2026-13-01").is_err());
}

#[test]
fn parsing_agents_kinds_priorities_and_statuses() {
    assert_eq!("Muse".parse::<Agent>().unwrap(), Agent::Muse);
    assert_eq!("all".parse::<Agent>().unwrap(), Agent::All);
    // 형식만 맞으면 읽을 수는 있지만(서버 데이터용), 명단에 없으면 사람이 적은 값으로는 거절한다
    assert!("claude".parse::<Agent>().is_ok());
    assert!(Agent::parse_known("claude").is_err());
    assert!("Bad ID!".parse::<Agent>().is_err());
    assert!("x".parse::<Agent>().is_err());
    assert_eq!("question".parse::<Kind>().unwrap(), Kind::Question);
    assert_eq!("high".parse::<Priority>().unwrap(), Priority::High);
    assert_eq!("in-progress".parse::<Status>().unwrap(), Status::InProgress);
    assert_eq!("closed".parse::<Status>().unwrap(), Status::Closed);
    assert_eq!("cancelled".parse::<Status>().unwrap(), Status::Cancelled);
    assert_eq!("치움".parse::<Status>().unwrap(), Status::Cancelled);
    assert!("finished".parse::<Status>().is_err());
}

#[test]
fn forge_yard_names_map_to_statuses() {
    assert_eq!(Status::Open.forge_name(), "맡겨짐");
    assert_eq!(Status::InProgress.forge_name(), "달굼");
    assert_eq!(Status::Done.forge_name(), "담금질");
    assert_eq!(Status::Closed.forge_name(), "거둠");
    assert_eq!(Status::Cancelled.forge_name(), "치움");
    assert_eq!(Status::Done.label(), "done(담금질)");
    // 상태 값으로 마당 말도 받는다
    assert_eq!("담금질".parse::<Status>().unwrap(), Status::Done);
    assert_eq!("거둠".parse::<Status>().unwrap(), Status::Closed);
}

#[test]
fn old_json_without_new_fields_still_loads() {
    // 재설계 전 madang.json에는 kind/priority/due/claimed_by/result/seen_by가 없다.
    let d = TempDir::new();
    std::fs::create_dir_all(&d.0).unwrap();
    std::fs::write(
        d.0.join("madang.json"),
        r#"{"version":1,"next_id":2,"issues":[{"id":1,"title":"옛 일감","body":"","from":"owner","to":["mochi"],"status":"open","comments":[],"created_at":100,"updated_at":100}]}"#,
    )
    .unwrap();
    let s = LocalStore::new(&d.0);
    let got = s.get_issue(1).unwrap();
    assert_eq!(got.title, "옛 일감");
    assert_eq!(got.kind, Kind::Task);
    assert_eq!(got.priority, Priority::Normal);
    assert_eq!(got.due, None);
    assert_eq!(got.claimed_by, None);
    assert_eq!(got.result, None);
    assert!(got.seen_by.is_empty());
}

#[test]
fn project_targeting_and_extended_kinds_work() {
    let d = TempDir::new();
    let mut s = LocalStore::new(&d.0);

    let mut discuss = new_issue("아키텍처 논의", Agent::Owner, &[Agent::Muse, Agent::Moru]);
    discuss.project = Some("Moru-Core".into());
    discuss.kind = "논의".parse::<Kind>().unwrap();
    let i1 = s.create_issue(discuss).unwrap();
    assert_eq!(i1.project.as_deref(), Some("moru-core"));
    assert_eq!(i1.kind, Kind::Discuss);
    assert!(i1.labels().contains(&"project:moru-core".to_string()));
    assert!(i1.labels().contains(&"kind:discuss".to_string()));

    let mut write = new_issue("블로그 초안", Agent::Owner, &[Agent::Duet]);
    write.project = Some("keyflow".into());
    write.kind = "글쓰기".parse::<Kind>().unwrap();
    let i2 = s.create_issue(write).unwrap();
    assert_eq!(i2.kind, Kind::Write);

    let only_keyflow = s
        .list_issues(&ListFilter {
            project: Some("keyflow".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(only_keyflow.len(), 1);
    assert_eq!(only_keyflow[0].id, i2.id);

    let mut bad = new_issue("잘못된 프로젝트", Agent::Owner, &[Agent::Moru]);
    bad.project = Some("bad project/name".into());
    assert!(matches!(s.create_issue(bad), Err(StoreError::Invalid(_))));
}
