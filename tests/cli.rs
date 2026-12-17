//! CLI 명령과 별칭이 동작하는지 확인한다.
use std::path::PathBuf;
use std::process::Command;

fn madang(dir: &PathBuf, args: &[&str]) -> (bool, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_madang"))
        .arg("--dir")
        .arg(dir)
        .args(args)
        .output()
        .expect("madang 실행");
    let text = String::from_utf8_lossy(&out.stdout).to_string()
        + &String::from_utf8_lossy(&out.stderr);
    (out.status.success(), text)
}

#[test]
fn forge_commands_and_plain_aliases_work_the_same() {
    let dir = std::env::temp_dir().join(format!("moru-madang-cli-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);

    let (ok, out) = madang(&dir, &["leave", "-t", "첫 일감", "-f", "owner", "-r", "mochi"]);
    assert!(ok, "{out}");
    assert!(out.contains("open(맡겨짐)"), "{out}");

    let (ok, _) = madang(&dir, &["create", "-t", "둘째 일감", "-f", "mochi", "--to", "muse"]);
    assert!(ok);

    let (ok, out) = madang(&dir, &["comment", "1", "-f", "mochi", "-b", "별칭으로 단 쪽지"]);
    assert!(ok, "{out}");
    let (ok, out) = madang(&dir, &["heat", "1", "-f", "mochi"]);
    assert!(ok && out.contains("in_progress(달굼)"), "{out}");
    let (ok, out) = madang(&dir, &["quench", "1", "--result", "PR #1에 초안 있음"]);
    assert!(ok && out.contains("done(담금질)"), "{out}");
    // 거두기는 맡긴 쪽 또는 owner만. -f 없이 거두면 실패한다
    let (ok, out) = madang(&dir, &["finish", "1"]);
    assert!(!ok && out.contains("-f"), "{out}");
    let (ok, out) = madang(&dir, &["finish", "1", "-f", "mochi"]);
    assert!(!ok && out.contains("맡긴 쪽"), "{out}");
    let (ok, out) = madang(&dir, &["finish", "1", "-f", "owner"]);
    assert!(ok && out.contains("closed(거둠)"), "{out}");

    // 기본 목록은 거둔 일감을 숨긴다
    let (ok, out) = madang(&dir, &["list"]);
    assert!(ok && out.contains("둘째 일감") && !out.contains("첫 일감"), "{out}");
    let (ok, out) = madang(&dir, &["list", "--status", "거둠"]);
    assert!(ok && out.contains("첫 일감"), "{out}");

    let (ok, out) = madang(&dir, &["show", "1"]);
    assert!(ok && out.contains("별칭으로 단 쪽지"), "{out}");
    assert!(out.contains("PR #1에 초안 있음"), "{out}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn redesigned_commands_work() {
    let dir = std::env::temp_dir().join(format!("moru-madang-cli2-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);

    // 받는 쪽이 없으면 만들 수 없다
    let (ok, out) = madang(&dir, &["leave", "-t", "받을 사람 없음", "-f", "owner"]);
    assert!(!ok && out.contains("받는 쪽"), "{out}");

    // 종류/우선순위/기한을 붙여 맡기기
    let (ok, out) = madang(
        &dir,
        &[
            "leave", "-t", "질문 일감", "-f", "owner", "-r", "muse",
            "--kind", "question", "--priority", "high", "--due", "2026-12-12T18:00:00+09:00",
        ],
    );
    assert!(ok, "{out}");
    assert!(out.contains("question") && out.contains("high"), "{out}");

    // 안 읽은 일감만 보기
    let (ok, out) = madang(&dir, &["list", "--to", "muse", "--unseen"]);
    assert!(ok && out.contains("질문 일감"), "{out}");
    let (ok, _) = madang(&dir, &["seen", "1", "-f", "muse"]);
    assert!(ok);
    let (ok, out) = madang(&dir, &["list", "--to", "muse", "--unseen"]);
    assert!(ok && !out.contains("질문 일감"), "{out}");

    // 치우기: done을 거치지 않고 취소할 수 있다. 받는 쪽은 치울 수 없다
    let (ok, out) = madang(&dir, &["cancel", "1", "-f", "muse"]);
    assert!(!ok && out.contains("맡긴 쪽"), "{out}");
    let (ok, out) = madang(&dir, &["cancel", "1", "-f", "owner"]);
    assert!(ok && out.contains("cancelled(치움)"), "{out}");

    // done을 거치지 않고 거둘 수 없다
    let (ok, _) = madang(&dir, &["leave", "-t", "거두기 시험", "-f", "owner", "-r", "mochi"]);
    assert!(ok);
    let (ok, out) = madang(&dir, &["finish", "2", "-f", "owner"]);
    assert!(!ok && out.contains("바꿀 수 없습니다"), "{out}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn agents_added_to_the_roster_can_be_used_without_code_changes() {
    let dir = std::env::temp_dir().join(format!("moru-madang-cli-roster-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    // 명단에 없으면 오타로 보고 거절한다
    let (ok, out) = madang(&dir, &["leave", "-t", "피클에게", "-f", "owner", "-r", "pickle"]);
    assert!(!ok && out.contains("알 수 없는 참여자 'pickle'"), "{out}");

    // 로컬 모드: roster.json에 넣으면 바로 쓸 수 있다
    std::fs::write(
        dir.join("roster.json"),
        r#"{"roster":{"pickle":{"name":"피클","role":"HTTP API","added_at":1}}}"#,
    )
    .unwrap();
    let (ok, out) = madang(&dir, &["leave", "-t", "피클에게", "-f", "owner", "-r", "pickle"]);
    assert!(ok && out.contains("owner -> pickle"), "{out}");
    let (ok, out) = madang(&dir, &["heat", "1", "-f", "pickle"]);
    assert!(ok, "{out}");
    let (ok, out) = madang(&dir, &["list", "--to", "pickle"]);
    assert!(ok && out.contains("담당:pickle"), "{out}");
    let (ok, out) = madang(&dir, &["note", "1", "-f", "pikle", "-b", "오타"]);
    assert!(!ok && out.contains("가능한 값") && out.contains("pickle"), "{out}");

    let _ = std::fs::remove_dir_all(&dir);
}
