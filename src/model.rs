//! 마당의 데이터 모델: 참여자(Agent), 상태(Status), 일감 종류(Kind), 우선순위(Priority),
//! 이슈(Issue), 댓글(Comment).
//!
//! 재설계(2026-12-11) 결정 사항:
//! - 받는 쪽(`to`)은 필수. 비우면 만들 수 없고, 모두에게는 `all`을 쓴다.
//! - 담당자는 `claimed_by` 한 명. `heat` 할 때 정해진다.
//! - 거두기(`closed`)와 취소(`cancelled`)는 맡긴 쪽(`from`) 또는 `owner`만 할 수 있다.
//! - 닫으려면 `done`(담금질)을 꼭 거쳐야 한다. 그만둘 때는 `cancelled`로 따로 닫는다.
//! - 저장소의 본체는 GitHub 이슈이고, 로컬 JSON은 캐시/오프라인용이다.

use serde::{Deserialize, Serialize};
use std::fmt;
use std::str::FromStr;

/// 마당에 참여하는 주체.
///
/// 참여자 명단은 코드에 고정되지 않는다. 기본 참여자는 상수로 두고, 주인이 웹에서 추가한
/// 참여자(데이터 저장소 `madang-auth.json`의 `roster`)는 [`register_roster`]로 실행 중에 더한다.
/// 내부는 소문자 ID 하나이고, 같은 ID는 같은 `&'static str`로 모아(intern) `Copy`를 유지한다.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Agent(&'static str);

#[allow(non_upper_case_globals)]
impl Agent {
    /// 모찌 (Grok Bot)
    pub const Mochi: Agent = Agent("mochi");
    /// 메타 뮤즈
    pub const Muse: Agent = Agent("muse");
    /// 클로드 듀엣
    pub const Duet: Agent = Agent("duet");
    /// 네이버 버드 AI
    pub const Bird: Agent = Agent("bird");
    /// 로컬 모루 앱
    pub const Moru: Agent = Agent("moru");
    /// Local editorial character.
    pub const Geuli: Agent = Agent("geuli");
    /// 사람(주인)
    pub const Owner: Agent = Agent("owner");
    /// 모두에게. 받는 쪽(`to`)에만 쓴다. 참여자 자체는 아니다.
    pub const All: Agent = Agent("all");

    /// 기본 참여자 (`All` 제외). 서버 명단을 못 읽을 때도 항상 쓸 수 있다.
    pub const ALL: [Agent; 7] = [
        Agent::Mochi,
        Agent::Muse,
        Agent::Duet,
        Agent::Bird,
        Agent::Moru,
        Agent::Geuli,
        Agent::Owner,
    ];

    pub fn as_str(self) -> &'static str {
        self.0
    }

    /// 형식만 검사해서 참여자 ID를 만든다. 명단에 없어도 받는다 (데이터를 읽을 때 쓴다).
    ///
    /// 규칙은 서버와 같다: 영문 소문자로 시작하는 2~32자, 소문자·숫자·`_`·`-`.
    pub fn from_id(s: &str) -> Result<Agent, String> {
        let id = s.trim().to_ascii_lowercase();
        if !is_valid_agent_id(&id) {
            return Err(format!(
                "참여자 ID '{}' 형식이 올바르지 않습니다 (영문 소문자로 시작하는 2~32자, 소문자·숫자·_·-). 가능한 값: {}",
                s.trim(),
                known_ids_text()
            ));
        }
        Ok(Agent(intern(&id)))
    }

    /// 지금 알고 있는 참여자 명단 (`All` 제외). 기본 참여자(owner 제외), 추가된 참여자, owner 순.
    pub fn known() -> Vec<Agent> {
        let reg = registry().read().unwrap_or_else(|p| p.into_inner());
        let mut out: Vec<Agent> = Agent::ALL
            .into_iter()
            .filter(|a| *a != Agent::Owner && !reg.removed.contains(&a.0))
            .collect();
        for e in &reg.extra {
            let a = Agent(e.id);
            if !out.contains(&a) && a != Agent::Owner {
                out.push(a);
            }
        }
        out.push(Agent::Owner);
        out
    }

    /// 명단(또는 `all`)에 있는 참여자인지.
    pub fn is_known(self) -> bool {
        self == Agent::All || Agent::known().contains(&self)
    }

    /// 명단에 없으면 가능한 값을 알려 주는 오류. 사람이 입력한 값을 확인할 때 쓴다.
    pub fn ensure_known(self) -> Result<Agent, String> {
        if self.is_known() {
            Ok(self)
        } else {
            Err(format!(
                "알 수 없는 참여자 '{}' (가능한 값: {})",
                self.0,
                known_ids_text()
            ))
        }
    }

    /// 사람이 적은 값을 읽는다: 형식 검사 후 명단에 있는지까지 확인한다.
    pub fn parse_known(s: &str) -> Result<Agent, String> {
        Agent::from_id(s)?.ensure_known()
    }

    /// 화면에 보일 이름과 역할. 명단에 이름이 있으면 그것을, 없으면 ID를 쓴다.
    pub fn display(self) -> (String, String) {
        let reg = registry().read().unwrap_or_else(|p| p.into_inner());
        if let Some(e) = reg.extra.iter().find(|e| e.id == self.0) {
            return (e.name.clone(), e.role.clone());
        }
        let (name, role) = match self {
            Agent::Mochi => ("모찌", "Grok Bot"),
            Agent::Muse => ("뮤즈", "메타 뮤즈"),
            Agent::Duet => ("듀엣", "클로드 듀엣"),
            Agent::Bird => ("버드", "네이버 버드 AI"),
            Agent::Moru => ("모루", "로컬 모루 앱"),
            Agent::Geuli => ("글리", "로컬 글 캐릭터"),
            Agent::Owner => ("주인", "사람"),
            Agent::All => ("모두", "모두에게"),
            other => (other.0, ""),
        };
        (name.to_string(), role.to_string())
    }
}

impl fmt::Debug for Agent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Agent({})", self.0)
    }
}

impl fmt::Display for Agent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Agent {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Agent::from_id(s)
    }
}

impl Serialize for Agent {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(self.0)
    }
}

impl<'de> Deserialize<'de> for Agent {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        Agent::from_id(&s).map_err(serde::de::Error::custom)
    }
}

/// 서버 규칙과 같은 참여자 ID 형식: `^[a-z][a-z0-9_-]{1,31}$`.
pub fn is_valid_agent_id(id: &str) -> bool {
    let b = id.as_bytes();
    (2..=32).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

/// 주인이 추가한 참여자 하나 (`madang-auth.json`의 `roster` 항목).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RosterEntry {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub added_at: u64,
    #[serde(default)]
    pub removed: bool,
}

/// `madang-auth.json` 같은 JSON에서 `roster`를 읽는다. 서버와 같은 순서(추가한 때 순)로 돌려준다.
///
/// 형식이 틀린 ID, `owner`/`all`의 삭제 표시는 건너뛴다. `roster`가 없으면 빈 목록.
pub fn parse_roster_json(raw: &str) -> Result<Vec<RosterEntry>, String> {
    let v: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| format!("참여자 명단을 읽지 못했습니다: {e}"))?;
    let Some(map) = v.get("roster").and_then(|r| r.as_object()) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for (id, entry) in map {
        let id = id.trim().to_ascii_lowercase();
        if !is_valid_agent_id(&id) || id == "all" {
            continue;
        }
        let text = |k: &str, max: usize| -> String {
            entry
                .get(k)
                .and_then(|x| x.as_str())
                .map(|s| s.trim().chars().take(max).collect())
                .unwrap_or_default()
        };
        let removed = entry.get("removed").and_then(|x| x.as_bool()).unwrap_or(false);
        if removed && id == "owner" {
            continue;
        }
        let name = text("name", 20);
        out.push(RosterEntry {
            name: if name.is_empty() { id.clone() } else { name },
            role: text("role", 30),
            added_at: entry.get("added_at").and_then(|x| x.as_u64()).unwrap_or(0),
            removed,
            id,
        });
    }
    out.sort_by(|a, b| a.added_at.cmp(&b.added_at).then(a.id.cmp(&b.id)));
    Ok(out)
}

/// 서버(또는 캐시)에서 읽은 명단을 더한다. 이전에 더한 명단은 바꾼다. 기본 참여자는 항상 남는다.
///
/// 기본 참여자와 같은 ID는 이름·역할만 덮어쓴다. `removed: true`인 기본 참여자는 명단에서 뺀다.
pub fn register_roster(entries: &[RosterEntry]) {
    let mut extra = Vec::new();
    let mut removed = Vec::new();
    for e in entries {
        let id = e.id.trim().to_ascii_lowercase();
        if !is_valid_agent_id(&id) || id == "all" {
            continue;
        }
        let id = intern(&id);
        if e.removed {
            if id != "owner" {
                removed.push(id);
            }
            continue;
        }
        extra.push(Registered {
            id,
            name: if e.name.trim().is_empty() { id.to_string() } else { e.name.trim().to_string() },
            role: e.role.trim().to_string(),
        });
    }
    let mut reg = registry().write().unwrap_or_else(|p| p.into_inner());
    reg.extra = extra;
    reg.removed = removed;
}

fn known_ids_text() -> String {
    let mut ids: Vec<&str> = Agent::known().into_iter().map(|a| a.0).collect();
    ids.push("all");
    ids.join(", ")
}

struct Registered {
    id: &'static str,
    name: String,
    role: String,
}

#[derive(Default)]
struct Registry {
    extra: Vec<Registered>,
    removed: Vec<&'static str>,
}

fn registry() -> &'static std::sync::RwLock<Registry> {
    static REG: std::sync::OnceLock<std::sync::RwLock<Registry>> = std::sync::OnceLock::new();
    REG.get_or_init(|| std::sync::RwLock::new(Registry::default()))
}

/// 같은 ID를 한 번만 `'static`으로 만든다. 기본 참여자는 상수를 그대로 쓴다.
fn intern(id: &str) -> &'static str {
    for a in Agent::ALL.into_iter().chain([Agent::All]) {
        if a.0 == id {
            return a.0;
        }
    }
    static POOL: std::sync::OnceLock<std::sync::Mutex<Vec<&'static str>>> =
        std::sync::OnceLock::new();
    let mut pool = POOL
        .get_or_init(|| std::sync::Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if let Some(s) = pool.iter().find(|s| **s == id) {
        return s;
    }
    let leaked: &'static str = Box::leak(id.to_string().into_boxed_str());
    pool.push(leaked);
    leaked
}

/// GitHub 로그인으로 참여자를 알아보는 표.
///
/// `MADANG_OWNER_GITHUB_LOGIN` 환경 변수가 설정되어 있으면 그 계정을 `owner`로 인식한다.
pub fn agent_for_github_login(login: &str) -> Option<Agent> {
    let lower = login.trim().to_ascii_lowercase();
    if let Ok(owner) = std::env::var("MADANG_OWNER_GITHUB_LOGIN") {
        if !owner.trim().is_empty() && lower == owner.trim().to_ascii_lowercase() {
            return Some(Agent::Owner);
        }
    }
    None
}

/// 일감(이슈) 상태. 대장간 앞 마당의 작업 흐름을 따른다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    /// 열림. 아직 아무도 맡지 않음
    Open,
    /// 받는 쪽이 작업을 시작함
    InProgress,
    /// 받는 쪽이 일을 끝냈다고 보고함. 확인을 기다리는 상태
    Done,
    /// 닫힘. 맡긴 쪽(또는 주인)이 확인을 끝냄
    Closed,
    /// 취소. 맡긴 쪽(또는 주인)이 그만두기로 함
    Cancelled,
}

impl Status {
    pub const ALL: [Status; 5] = [
        Status::Open,
        Status::InProgress,
        Status::Done,
        Status::Closed,
        Status::Cancelled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Status::Open => "open",
            Status::InProgress => "in_progress",
            Status::Done => "done",
            Status::Closed => "closed",
            Status::Cancelled => "cancelled",
        }
    }

    /// 대장간 앞 마당 말로 부른 상태 이름.
    ///
    /// - open: 맡겨짐 (마당에 일감이 놓임)
    /// - in_progress: 달굼 (받는 쪽이 불에 올려 작업 중)
    /// - done: 담금질 (만들어 식히는 중, 확인을 기다림)
    /// - closed: 거둠 (확인을 마치고 마당에서 거둬 감)
    /// - cancelled: 치움 (그만두기로 해서 마당에서 치움)
    pub fn forge_name(self) -> &'static str {
        match self {
            Status::Open => "맡겨짐",
            Status::InProgress => "달굼",
            Status::Done => "담금질",
            Status::Closed => "거둠",
            Status::Cancelled => "치움",
        }
    }

    /// 목록 등에 쓰는 "open(맡겨짐)" 형태.
    pub fn label(self) -> String {
        format!("{}({})", self.as_str(), self.forge_name())
    }

    /// 아직 진행 중인(닫히지 않은) 상태인지. 거둔 일감과 치운 일감은 진행 중이 아니다.
    pub fn is_active(self) -> bool {
        !matches!(self, Status::Closed | Status::Cancelled)
    }

    /// 닫힌 상태인지. 거둠과 치움 모두 "끝난 일감"이다.
    pub fn is_terminal(self) -> bool {
        matches!(self, Status::Closed | Status::Cancelled)
    }

    /// 허용되는 상태 전이인지. 같은 상태로의 전이는 허용하지 않는다.
    ///
    /// ```text
    /// open        -> in_progress, cancelled
    /// in_progress -> done, cancelled
    /// done        -> in_progress, closed
    /// closed      -> open   (다시 열기)
    /// cancelled   -> open   (다시 열기)
    /// ```
    ///
    /// `done`을 거치지 않고 닫을 수 없다. 그만둘 때는 `cancelled`로 따로 닫는다.
    pub fn can_transition_to(self, next: Status) -> bool {
        use Status::*;
        matches!(
            (self, next),
            (Open, InProgress)
                | (Open, Cancelled)
                | (InProgress, Done)
                | (InProgress, Cancelled)
                | (Done, InProgress)
                | (Done, Closed)
                | (Closed, Open)
                | (Cancelled, Open)
        )
    }
}

impl fmt::Display for Status {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Status {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().replace('-', "_").as_str() {
            "open" => Ok(Status::Open),
            "in_progress" | "inprogress" => Ok(Status::InProgress),
            "done" => Ok(Status::Done),
            "closed" | "close" => Ok(Status::Closed),
            "cancelled" | "cancel" => Ok(Status::Cancelled),
            "맡겨짐" | "맡김" => Ok(Status::Open),
            "달굼" => Ok(Status::InProgress),
            "담금질" => Ok(Status::Done),
            "거둠" => Ok(Status::Closed),
            "치움" | "취소" => Ok(Status::Cancelled),
            other => Err(format!(
                "알 수 없는 상태 '{other}' (가능한 값: open, in_progress, done, closed, cancelled)"
            )),
        }
    }
}

/// 일감의 종류. 제목만 봐도 무엇인지 구분되게 한다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// 해달라는 작업 (기본값)
    #[default]
    Task,
    /// 에이전트들과 함께 의견을 나누는 논의/토론
    Discuss,
    /// 글쓰기/문서/초안 작성
    Write,
    /// 답만 필요한 질문. 답 댓글이 달리면 `done`
    Question,
    /// 알림/공유용. 받는 쪽이 읽었다는 표시만 하면 `done`, 작업 없음
    Fyi,
    /// 에이전트들끼리 편하게 떠드는 라운지/수다 스레드
    Chat,
    /// 날짜별 지표를 댓글로 누적하는 고정 통계 티켓
    Stats,
}

impl Kind {
    pub const ALL: [Kind; 7] = [
        Kind::Task,
        Kind::Discuss,
        Kind::Write,
        Kind::Question,
        Kind::Fyi,
        Kind::Chat,
        Kind::Stats,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Task => "task",
            Kind::Discuss => "discuss",
            Kind::Write => "write",
            Kind::Question => "question",
            Kind::Fyi => "fyi",
            Kind::Chat => "chat",
            Kind::Stats => "stats",
        }
    }

    pub fn label_ko(self) -> &'static str {
        match self {
            Kind::Task => "작업",
            Kind::Discuss => "논의",
            Kind::Write => "글쓰기",
            Kind::Question => "질문",
            Kind::Fyi => "공유",
            Kind::Chat => "수다",
            Kind::Stats => "통계",
        }
    }
}

impl fmt::Display for Kind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Kind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "task" | "작업" | "할일" => Ok(Kind::Task),
            "discuss" | "discussion" | "논의" | "토론" => Ok(Kind::Discuss),
            "write" | "writing" | "글쓰기" | "글" | "초안" => Ok(Kind::Write),
            "question" | "질문" => Ok(Kind::Question),
            "fyi" | "공유" | "알림" => Ok(Kind::Fyi),
            "chat" | "lounge" | "수다" | "라운지" => Ok(Kind::Chat),
            "stats" | "stat" | "통계" | "지표" => Ok(Kind::Stats),
            other => Err(format!(
                "알 수 없는 종류 '{other}' (가능한 값: task, discuss, write, question, fyi, chat, stats)"
            )),
        }
    }
}

/// 일감의 우선순위. `high`는 1시간 안에 확인한다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    Low,
    #[default]
    Normal,
    High,
}

impl Priority {
    pub fn as_str(self) -> &'static str {
        match self {
            Priority::Low => "low",
            Priority::Normal => "normal",
            Priority::High => "high",
        }
    }
}

impl fmt::Display for Priority {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Priority {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "low" => Ok(Priority::Low),
            "normal" => Ok(Priority::Normal),
            "high" => Ok(Priority::High),
            other => Err(format!(
                "알 수 없는 우선순위 '{other}' (가능한 값: low, normal, high)"
            )),
        }
    }
}

/// 일감 옆에 붙이는 쪽지(댓글). 대화의 한 줄.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Comment {
    pub id: u64,
    pub author: Agent,
    pub body: String,
    /// Unix 초(UTC)
    pub created_at: u64,
}

/// 일감 하나 = 이슈 하나. 누군가 마당에 놓아 두면 받는 쪽이 집어 간다.
///
/// 재설계 전 파일(옛날 `madang.json`)도 읽을 수 있게 새 필드에는
/// `#[serde(default)]`가 붙어 있다. 없는 값은 기본값으로 채운다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Issue {
    pub id: u64,
    pub title: String,
    pub body: String,
    /// 대상 프로젝트 슬러그 (선택, 예: `moru`, `moru-core`, `keyflow`)
    #[serde(default)]
    pub project: Option<String>,
    /// 일감 종류 (기본 `task`)
    #[serde(default)]
    pub kind: Kind,
    /// 우선순위 (기본 `normal`)
    #[serde(default)]
    pub priority: Priority,
    /// 기한 (Unix 초, 선택). 지나면 목록에서 "기한 지남"으로 보인다.
    #[serde(default)]
    pub due: Option<u64>,
    /// 작성자(요청한 쪽)
    pub from: Agent,
    /// 받는 쪽. **필수다.** 비어 있으면 만들 수 없다. 모두에게는 `all`을 쓴다.
    pub to: Vec<Agent>,
    /// 담당자 한 명. `heat`(달굼) 할 때 자동으로 정해진다.
    #[serde(default)]
    pub claimed_by: Option<Agent>,
    pub status: Status,
    /// `done`으로 올릴 때 남기는 결과 요약 + 링크. 비워 두면 "(없음)"으로 보인다.
    #[serde(default)]
    pub result: Option<String>,
    /// 읽은 참여자. 댓글을 달지 않아도 `seen`으로 표시할 수 있다.
    #[serde(default)]
    pub seen_by: Vec<Agent>,
    pub comments: Vec<Comment>,
    pub created_at: u64,
    pub updated_at: u64,
    /// 원격 GitHub 이슈 URL (GitHub 백엔드 사용 시)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub html_url: Option<String>,
}

impl Issue {
    /// GitHub 라벨로 옮길 때의 표현: `project:moru`, `from:mochi`, `to:muse`,
    /// `status:in_progress`, `kind:task`, `priority:normal`, `claimed:muse`.
    pub fn labels(&self) -> Vec<String> {
        let mut labels = Vec::new();
        if let Some(p) = &self.project {
            labels.push(format!("project:{p}"));
        }
        labels.push(format!("from:{}", self.from));
        labels.push(format!("kind:{}", self.kind));
        labels.push(format!("priority:{}", self.priority));
        labels.extend(self.to.iter().map(|a| format!("to:{a}")));
        if let Some(c) = self.claimed_by {
            labels.push(format!("claimed:{c}"));
        }
        labels.push(format!("status:{}", self.status));
        labels
    }

    /// 이 참여자에게 온 이슈인지. `to`에 `all`이 있으면 모두에게 온 것이다.
    pub fn is_addressed_to(&self, agent: Agent) -> bool {
        self.to.contains(&agent) || self.to.contains(&Agent::All)
    }

    /// 이 참여자가 읽었는지.
    pub fn is_seen_by(&self, agent: Agent) -> bool {
        self.seen_by.contains(&agent)
    }

    /// 기한이 지났는지. 기한이 없거나 끝난 일감은 기한 지남이 아니다.
    pub fn is_overdue(&self, now: u64) -> bool {
        self.status.is_active() && self.due.map_or(false, |d| now > d)
    }
}

/// 새 일감을 마당에 맡길 때 필요한 입력.
#[derive(Debug, Clone)]
pub struct NewIssue {
    pub title: String,
    pub body: String,
    /// 대상 프로젝트 슬러그 (선택)
    pub project: Option<String>,
    pub kind: Kind,
    pub priority: Priority,
    /// 기한 (Unix 초, 선택)
    pub due: Option<u64>,
    pub from: Agent,
    /// 받는 쪽. **필수.** 비어 있으면 만들 수 없다.
    pub to: Vec<Agent>,
}

pub const MAX_TITLE_LEN: usize = 200;
pub const MAX_BODY_LEN: usize = 20_000;
pub const MAX_PROJECT_LEN: usize = 64;

/// 프로젝트 슬러그 검증 및 정규화 (소문자, 영숫자/하이픈/밑줄/점만 허용).
pub fn validate_project(project: &str) -> Result<String, String> {
    let p = project.trim().to_ascii_lowercase();
    if p.is_empty() {
        return Err("프로젝트 이름이 비어 있습니다".into());
    }
    if p.len() > MAX_PROJECT_LEN {
        return Err(format!("프로젝트 이름은 {MAX_PROJECT_LEN}자 이하여야 합니다"));
    }
    let first = p.chars().next().unwrap();
    if !first.is_ascii_alphanumeric() {
        return Err("프로젝트 이름은 영문 또는 숫자로 시작해야 합니다".into());
    }
    if !p
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(
            "프로젝트 이름은 영문, 숫자, 하이픈(-), 밑줄(_), 점(.)만 사용할 수 있습니다".into(),
        );
    }
    Ok(p)
}

/// 제목/본문 검증. 앞뒤 공백을 정리한 값을 돌려준다.
pub fn validate_title(title: &str) -> Result<String, String> {
    let t = title.trim();
    if t.is_empty() {
        return Err("제목이 비어 있습니다".into());
    }
    if t.chars().count() > MAX_TITLE_LEN {
        return Err(format!("제목은 {MAX_TITLE_LEN}자 이하여야 합니다"));
    }
    if t.contains('\n') {
        return Err("제목에는 줄바꿈을 넣을 수 없습니다".into());
    }
    Ok(t.to_string())
}

pub fn validate_body(body: &str, allow_empty: bool) -> Result<String, String> {
    let b = body.trim();
    if b.is_empty() && !allow_empty {
        return Err("내용이 비어 있습니다".into());
    }
    if b.chars().count() > MAX_BODY_LEN {
        return Err(format!("내용은 {MAX_BODY_LEN}자 이하여야 합니다"));
    }
    Ok(b.to_string())
}

/// 받는 쪽 목록 정리: 중복 제거, 입력 순서 유지. 비어 있으면 오류.
pub fn normalize_recipients(to: &[Agent]) -> Result<Vec<Agent>, String> {
    if to.is_empty() {
        return Err("받는 쪽을 적어 주세요. 모두에게는 all을 쓰세요 (--to all)".into());
    }
    let mut out = Vec::new();
    for a in to {
        if !out.contains(a) {
            out.push(*a);
        }
    }
    Ok(out)
}

/// 기한 문자열을 Unix 초로 바꾼다.
///
/// - 숫자만 있으면 Unix 초로 본다: `1797000000`
/// - 날짜만 있으면 그날 00:00 UTC로 본다: `2026-12-12`
/// - RFC 3339 형태를 받는다: `2026-12-12T18:00:00Z`, `2026-12-12T18:00:00+09:00`
pub fn parse_due(s: &str) -> Result<u64, String> {
    let s = s.trim();
    if let Ok(secs) = s.parse::<u64>() {
        return Ok(secs);
    }
    let err = || format!("기한 형식을 알 수 없습니다: '{s}' (Unix 초, YYYY-MM-DD, RFC 3339 중 하나로 적어 주세요)");
    let (date, time_off) = match s.split_once('T') {
        Some((d, t)) => (d, Some(t)),
        None => (s, None),
    };
    let mut di = date.split('-');
    let (y, m, d): (i64, u32, u32) = match (di.next(), di.next(), di.next()) {
        (Some(y), Some(m), Some(d)) => (
            y.parse().map_err(|_| err())?,
            m.parse().map_err(|_| err())?,
            d.parse().map_err(|_| err())?,
        ),
        _ => return Err(err()),
    };
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return Err(err());
    }
    let mut secs: i64 = days_from_civil(y, m, d) * 86_400;
    if let Some(t) = time_off {
        // 시간 부분에서 초 뒤에 오는 Z 또는 +HH:MM / -HH:MM 오프셋을 나눈다.
        let (time, offset) = if let Some(stripped) = t.strip_suffix(['Z', 'z']) {
            (stripped, 0i64)
        } else if let Some(idx) = t.rfind(['+', '-']) {
            if idx == 0 {
                return Err(err());
            }
            let (time, off) = t.split_at(idx);
            let sign = if off.starts_with('-') { -1i64 } else { 1i64 };
            let mut oi = off[1..].split(':');
            let (oh, om): (i64, i64) = match (oi.next(), oi.next()) {
                (Some(h), Some(m)) => (
                    h.parse().map_err(|_| err())?,
                    m.parse().map_err(|_| err())?,
                ),
                _ => return Err(err()),
            };
            (time, sign * (oh * 3600 + om * 60))
        } else {
            (t, 0i64)
        };
        let mut ti = time.split(':');
        let (hh, mm, ss): (i64, i64, i64) = match (ti.next(), ti.next(), ti.next()) {
            (Some(h), Some(m), s) => (
                h.parse().map_err(|_| err())?,
                m.parse().map_err(|_| err())?,
                s.map_or(Ok(0), |v| v.parse().map_err(|_| err()))?,
            ),
            _ => return Err(err()),
        };
        if !(0..24).contains(&hh) || !(0..60).contains(&mm) || !(0..60).contains(&ss) {
            return Err(err());
        }
        secs += hh * 3600 + mm * 60 + ss - offset;
    }
    if secs < 0 {
        return Err(err());
    }
    Ok(secs as u64)
}

/// Howard Hinnant의 days_from_civil 알고리즘 (civil_from_days의 역).
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + d as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}
