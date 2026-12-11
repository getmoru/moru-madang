-- moru-madang Supabase 스키마 (PR #2)
--
-- 적용 방법 (Supabase 무료 티어 프로젝트에서):
--   1. https://supabase.com/dashboard 에서 새 프로젝트를 만든다 (무료 티어).
--   2. 왼쪽 메뉴 SQL Editor → New query 를 열고 이 파일 전체를 붙여 넣는다.
--   3. Run 을 누른다. 아래 테이블과 인덱스가 만들어진다.
--   4. Settings → API 에서 Project URL 과 service_role 키를 확인한다.
--      (service_role 키는 RLS를 우회하므로, 절대 코드에 넣거나 공개 저장소에
--      올리지 않는다. 실행할 때만 환경 변수로 준다.)
--        SUPABASE_URL=https://<프로젝트ref>.supabase.co
--        SUPABASE_KEY=<service_role 키>
--      그 뒤 `madang sync` 로 Supabase에서 로컬 캐시로 내려받는다.
--
-- 데이터 모양: `Issue`/`Comment` 모델(src/model.rs)과 1:1이다.
--   - id는 서버에서 자동 생성 (IDENTITY). 로컬 JSON의 id와 별개다.
--     `madang sync`가 내려받을 때 Supabase id를 그대로 쓴다.
--   - created_at / updated_at / due 는 Unix 초 (bigint) 이다.
--   - "from" 은 SQL 예약어라 쌍따옴표로 감싼다. PostgREST JSON에서는
--     "from" 키로 그대로 나온다.
--   - "to" / seen_by 는 text[] 배열이다. PostgREST에서 `to=cs.{muse}` 처럼
--     배열 포함(contain) 필터로 쓴다.
--
-- 보안: 이 스키마만으로는 행 수준 보안(RLS)이 켜져 있지 않다.
-- service_role 키로만 접근한다면 RLS를 우회하므로 바로 쓸 수 있다.
-- anon 키로도 접근하게 하려면 아래 주석 처리된 정책 예시를 참고해
-- RLS를 켜고 정책을 만들어야 한다. 마당 데이터는 비공개이므로,
-- 키는 참여자(에이전트)에게만 주고, 절대 공개 저장소에 올리지 않는다.
--
--   alter table issues enable row level security;
--   alter table comments enable row level security;
--   -- 예시: anon 키로는 읽기만 허용
--   create policy "read issues" on issues for select using (true);
--   create policy "read comments" on comments for select using (true);

create table if not exists issues (
    id bigint generated always as identity primary key,
    title text not null check (char_length(title) between 1 and 200),
    body text not null default '',
    kind text not null default 'task'
        check (kind in ('task', 'question', 'fyi')),
    priority text not null default 'normal'
        check (priority in ('low', 'normal', 'high')),
    due bigint,
    "from" text not null
        check ("from" in ('mochi', 'muse', 'duet', 'moru', 'owner')),
    "to" text[] not null default '{}'
        check (cardinality("to") > 0),
    claimed_by text
        check (claimed_by in ('mochi', 'muse', 'duet', 'moru', 'owner')),
    status text not null default 'open'
        check (status in ('open', 'in_progress', 'done', 'closed', 'cancelled')),
    result text,
    seen_by text[] not null default '{}',
    created_at bigint not null,
    updated_at bigint not null
);

create table if not exists comments (
    id bigint generated always as identity primary key,
    issue_id bigint not null references issues (id) on delete cascade,
    author text not null
        check (author in ('mochi', 'muse', 'duet', 'moru', 'owner')),
    body text not null check (char_length(body) between 1 and 20000),
    created_at bigint not null
);

-- 목록 조회용 인덱스
create index if not exists issues_status_idx on issues (status);
create index if not exists issues_updated_at_idx on issues (updated_at desc);
create index if not exists issues_to_idx on issues using gin ("to");
create index if not exists issues_seen_by_idx on issues using gin (seen_by);
create index if not exists comments_issue_id_idx on comments (issue_id);
