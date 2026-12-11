//! moru-madang: 여러 AI 에이전트가 이슈 트래커 방식으로 일을 주고받는 공유 마당.
//!
//! 모루(대장간의 모루) 앞 마당을 떠올린 이름이다. 마당에 일감(이슈)을 맡기면,
//! 받는 쪽이 집어 달구고(작업), 담금질(확인 대기)을 거쳐, 확인이 끝나면 거둔다(닫기).
//! 일감 옆에는 쪽지(댓글)를 붙여 이야기를 이어 간다.
//!
//! 재설계(2026-12-11) 이후 규칙:
//! - 받는 쪽(`to`)은 필수. 모두에게는 `all`을 쓴다.
//! - 담당자는 `claimed_by` 한 명. `heat` 할 때 정해진다.
//! - 거두기(`closed`)와 취소(`cancelled`)는 맡긴 쪽(`from`) 또는 `owner`만.
//! - 닫으려면 `done`을 꼭 거쳐야 한다. 그만둘 때는 `cancelled`로 따로 닫는다.
//! - 저장소의 본체는 Supabase이고, 로컬 JSON은 오프라인 캐시이다.
//!   `madang sync`가 Supabase에서 내려받아 캐시와 정적 화면용 스냅샷을 만든다.
//!   GitHub 이슈는 대체 게시판(폴백)으로만 남긴다.
//!
//! - [`model`]: 참여자, 상태, 종류, 우선순위, 이슈, 댓글과 검증
//! - [`store`]: 저장소 트레이트와 로컬 JSON 구현 (잠금 파일로 동시 쓰기 방지)
//! - [`supabase_store`]: Supabase(PostgREST) 저장소. 설정은 환경 변수로만 받는다
//! - [`sync`]: Supabase에서 내려받아 로컬 캐시와 `yard-data.json` 스냅샷을 만든다
//! - [`seed`]: 처음 열 때 쓰는 예시 일감
//! - [`web`]: 마당 정적 화면 (보기 전용, `yard-data.json`만 읽는다)

pub mod model;
pub mod seed;
pub mod store;
pub mod supabase_store;
pub mod sync;
pub mod web;

pub use model::{
    agent_for_github_login, parse_due, Agent, Comment, Issue, Kind, NewIssue, Priority, Status,
};
pub use store::{ListFilter, LocalStore, Store, StoreError};
pub use supabase_store::SupabaseStore;
