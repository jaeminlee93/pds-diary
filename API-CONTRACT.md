# PDS 다이어리 API 계약 (화면 ↔ 서버 공통 기준)

- 서버: Cloudflare Workers, DB: Cloudflare D1(SQLite). 화면: GitHub Pages(정적).
- 모든 요청·응답은 JSON(UTF-8). 오류는 `{ "error": "<코드>", "message": "<한국어 설명>" }` + 4xx/5xx.
- CORS 허용 출처: `https://jaeminlee93.github.io`, `http://localhost:8000`, `http://127.0.0.1:8000`. 메서드 GET, POST, PUT, DELETE, OPTIONS. 헤더 `authorization`, `content-type`, `idempotency-key`.
- 모든 JSON 응답에 `cache-control: no-store`.
- 시간 규칙: 시각은 ISO 8601 UTC 문자열(`2026-12-07T09:30:00.000Z`), 날짜는 `YYYY-MM-DD`(Asia/Seoul 기준 날짜). "오늘"은 서버가 Asia/Seoul로 계산.
- 시간 단위: 모든 예상·실제 시간은 **분(정수)**.
- 우선순위: 정수 1(높음)·2(보통)·3(낮음).
- 문자열 길이 제한: title 200자, success_criteria·blocker·improvement 1000자, tag 하나 30자·최대 10개. 앞뒤 공백 제거. 서버는 HTML을 저장 그대로 두고, 화면은 항상 textContent로만 표시(XSS 방지).

## 인증·세션 (과제 7)

- 공개 경로는 3개뿐: `GET /api/health`, `POST /api/auth/signup`, `POST /api/auth/login`. 나머지는 모두 로그인 필요.
- 요청 헤더: `Authorization: Bearer <token>`. 쿠키·URL 쿼리로는 받지 않음 (github.io ↔ workers.dev는 서로 다른 사이트).
- 화면은 토큰을 `sessionStorage`의 `pds_token`에만 저장. 탭을 닫으면 사라짐.
- 토큰: 무작위 32바이트(base64url 43자). 서버는 원문을 저장하지 않고 SHA-256 해시(hex)만 `sessions.token_hash`에 저장.
- 세션 유효 조건: 해시 일치 + `revoked_at IS NULL` + `expires_at > 지금`. 유효 기간 12시간.
- 로그아웃: 현재 세션 `revoked_at` 기록. 비밀번호 변경: 그 사용자의 모든 세션 폐기 + 지금 기기용 새 토큰 발급.
- 비밀번호 해시: PBKDF2-HMAC-SHA256, 100000회, 사용자마다 무작위 16바이트 소금, 32바이트 키. 저장 형식 `pbkdf2_sha256$100000$<salt_b64>$<hash_b64>`. 비교는 상수 시간. 비밀번호·해시는 응답·로그에 넣지 않음.
- 이메일: 앞뒤 공백 제거·소문자로 저장, 기본 형식 검사, 중복 불가. 비밀번호: 8~128자(공백 제거 안 함).
- 로그인 실패 메시지는 없는 이메일과 틀린 비밀번호가 같음. 없는 이메일도 가짜 해시로 같은 계산을 해 응답 시간 차이를 줄임.

## 사용자별 접근 제어

- 데이터 행은 모두 주인(`user_id`)이 있음: plans, todos, completions, run_logs, retros, observations, rule_changes. plan_revisions는 plans를 거쳐 주인 확인.
- 모든 목록·단건 조회·수정·삭제 쿼리에 `user_id = <세션 사용자>` 조건. URL·헤더·본문의 `user_id`·owner 값은 무시.
- 남의 행 id로 요청하면 없는 행과 똑같이 **404 `not_found`** (존재 여부 숨김).
- 쓰기 전에 소유를 먼저 확인하고, 여러 문장은 batch(트랜잭션)로 실행. 거부된 요청은 DB를 바꾸지 않음.
- 교차 참조도 같은 사용자여야 함: `todo.plan_id`, `run_log.todo_id`, `plan.applied_retro_id`, `retro.plan_id`. 남의 것이면 404.
- 과제 7 이전 행(`user_id` NULL)은 누구에게도 보이지 않음. 주인 지정은 운영자가 `worker/scripts/claim-legacy.sql.example`로 직접 실행. 이를 위한 HTTP API는 없음.

## 오류 코드

| 상태 | error | 언제 |
|---|---|---|
| 400 | `validation_error` | 입력 형식·범위 오류 |
| 401 | `unauthorized` | 토큰 없음·형식 오류·만료·폐기·모르는 토큰. 메시지 "로그인이 필요합니다." |
| 401 | `invalid_credentials` | 로그인 실패. 메시지 "이메일 또는 비밀번호가 올바르지 않습니다." |
| 403 | `wrong_password` | 비밀번호 변경·계정 삭제 때 현재 비밀번호가 틀림 |
| 404 | `not_found` | 없는 행 또는 남의 행 |
| 405 | `method_not_allowed` | 허용되지 않은 메서드 |
| 409 | `email_taken` | 이미 가입된 이메일. 메시지 "이미 가입된 이메일입니다." |
| 409 | `conflict` | Idempotency-Key를 다른 할 일에 이미 사용 |
| 500 | `internal_error` | 서버 내부 오류 (상세 숨김) |

## 테이블

| 테이블 | 칼럼 |
|---|---|
| `plans` | id INTEGER PK, title, period_start DATE, period_end DATE, priority INT, success_criteria, estimated_minutes INT, applied_retro_id INT NULL → retros.id, created_at, updated_at |
| `plan_revisions` | id PK, plan_id → plans.id, revision_no INT (1 = 최초), title, period_start, period_end, priority, success_criteria, estimated_minutes, revised_at. UNIQUE(plan_id, revision_no) |
| `todos` | id PK, plan_id → plans.id, title, due_date DATE NULL, priority INT, tags TEXT(JSON 배열), estimated_minutes INT, status 'open'|'done', created_at, updated_at, deleted_at NULL |
| `completions` | id PK, todo_id → todos.id **UNIQUE**, idempotency_key TEXT **UNIQUE**, completed_at |
| `run_logs` | id PK, todo_id → todos.id, started_at, ended_at, actual_minutes INT, blocker TEXT NULL, created_at |
| `retros` | id PK, plan_id → plans.id, improvement TEXT, created_at |
| `users` | id PK, email TEXT UNIQUE, password_hash TEXT, created_at, password_changed_at NULL |
| `sessions` | id PK, user_id → users.id (ON DELETE CASCADE), token_hash TEXT UNIQUE (SHA-256 hex), created_at, expires_at, revoked_at NULL |
| `observations` | id PK, user_id → users.id, obs_date DATE (Asia/Seoul), value INT ≥ 0, rule_phase 'before'\|'after', note TEXT NULL(200자), created_at, updated_at. UNIQUE(user_id, obs_date) |
| `rule_changes` | id PK, user_id → users.id, changed_at, before_rule, after_rule, reason (각 1~500자) |

plans·todos·completions·run_logs·retros에는 `user_id INTEGER NULL → users.id`가 추가됨 (0002_auth.sql). 기존 행 때문에 NULL 허용.

## 엔드포인트

| 메서드·경로 | 동작 |
|---|---|
| GET `/api/health` | `{ ok: true, today: "YYYY-MM-DD" }` (공개) |
| POST `/api/auth/signup` | 공개. 본문 `{ email, password }` → 201 `{ user: { id, email, created_at }, token, expires_at }`. 가입하면 바로 로그인. 중복 이메일 409 |
| POST `/api/auth/login` | 공개. 본문 `{ email, password }` → 200 `{ user, token, expires_at }`. 실패 401 `invalid_credentials` |
| POST `/api/auth/logout` | 현재 세션 폐기 → `{ ok: true }`. 같은 토큰은 이후 401 |
| POST `/api/auth/password` | 본문 `{ current_password, new_password }` → 모든 세션 폐기 후 `{ ok: true, token, expires_at }`(새 토큰). 현재 비밀번호 틀림 403 |
| GET `/api/me` | `{ id, email, created_at }` |
| DELETE `/api/me` | 본문 `{ password }` → 이 사용자의 모든 행(계획·수정 이력·할 일·완료·실행 기록·회고·관찰·규칙 변경·세션·계정)을 한 batch로 삭제. 비밀번호 틀림 403 |
| GET `/api/plans` | 계획 목록(최신 값) + 각 계획의 revision_count |
| POST `/api/plans` | 계획 생성 + revision 1(최초 계획) 저장. 본문: title, period_start, period_end, priority, success_criteria, estimated_minutes, applied_retro_id? |
| PUT `/api/plans/:id` | 계획 수정. plans는 새 값으로, plan_revisions에 다음 revision_no로 새 값 스냅숏 추가. revision 1은 절대 바뀌지 않음 |
| GET `/api/plans/:id/revisions` | 수정 이력(revision_no 오름차순) |
| GET `/api/todos` | 할 일 목록(deleted_at 없는 것만). 쿼리: plan_id, q(제목·태그 부분 검색), status(open/done), priority, tag, overdue=1, sort(due_date|priority|created_at|title, 기본 due_date), order(asc|desc). **보조 정렬은 항상 id 오름차순**. 마감일 없는 할 일은 due_date 정렬에서 맨 뒤. 응답에 `sort` 설명 포함: `{ items, sort: { key, order, tiebreaker: "id asc" } }` |
| POST `/api/todos` | 할 일 생성. 본문: plan_id, title, due_date?, priority, tags[], estimated_minutes |
| PUT `/api/todos/:id` | 할 일 내용 수정(title, due_date, priority, tags, estimated_minutes) |
| DELETE `/api/todos/:id` | 삭제 표시(deleted_at). 목록·집계에서 빠짐 |
| POST `/api/todos/:id/complete` | 헤더 `Idempotency-Key` 필수. completions에 1건 INSERT(이미 있으면 무시) 후 status='done'. 응답 `{ created: true|false, completion }`. 같은 할 일을 몇 번 눌러도 1건 |
| POST `/api/todos/:id/reopen` | completions 행 삭제, status='open' |
| GET `/api/run-logs?todo_id=` | 실행 기록 목록 |
| POST `/api/run-logs` | 본문: todo_id, started_at, ended_at, actual_minutes?(없으면 종료−시작 분), blocker?. ended_at ≥ started_at 검사. 계획·할 일 값은 바꾸지 않음 |
| GET `/api/retro?plan_id=` | 회고 집계(아래). plan_id 없으면 전체 |
| POST `/api/retros` | 개선점 저장. 본문: plan_id, improvement |
| GET `/api/retros` | 개선점 목록 + 그 개선점을 반영한 계획(applied_retro_id로 연결) |
| POST `/api/observations/today` | 본문 `{ rule_phase, note? }`. 오늘(Asia/Seoul) 값을 서버가 완료 기록으로 계산해 저장. 같은 날 다시 보내면 덮어씀. 새로 만들면 201, 덮어쓰면 200. 응답 `{ created, item }` |
| POST `/api/observations` | 본문 `{ obs_date, rule_phase, note? }`. 오늘 포함 최근 7일(오늘−6일 ~ 오늘)만. 미래·범위 밖 400. 값은 항상 서버 계산(본문 value 무시) |
| GET `/api/observations` | `{ today, items(날짜 오름차순), summary: { days, sum, average, before: {days,sum,average}, after: {days,sum,average} }, rules }`. 기록 없으면 average null |
| DELETE `/api/observations/:date` | 내 그 날 기록 삭제. 없거나 남의 것 404 |
| POST `/api/rule-changes` | 본문 `{ before_rule, after_rule, reason }` → 201. changed_at은 서버 시각 |
| GET `/api/rule-changes` | 규칙 변경 목록 (changed_at 오름차순) |
| GET `/api/export` | 내 데이터만 JSON 파일(`content-disposition: attachment; filename="pds-export-YYYY-MM-DD.json"`). `schema_version` "pds-schema-v2", `schema_revision` 2, `exported_at`, `user {id,email,created_at}`, plans·plan_revisions·todos·completions·run_logs·retros·observations·rule_changes. 비밀번호 해시·세션은 넣지 않음 |

## 회고 집계 규칙 (GET /api/retro)

대상 = 해당 계획의 할 일 중 deleted_at이 없는 것.

| 값 | 규칙 | 근거(evidence) |
|---|---|---|
| todo_count (계획 수) | 대상 할 일 수 | 대상 할 일 id 목록 |
| done_count (완료 수) | status='done'인 대상 수 | 해당 id |
| delayed_count (지연 수) | status='open' 이고 due_date < 오늘(Asia/Seoul) | 해당 id. 완료한 할 일은 넣지 않음 |
| blocked_count (막힘 수) | blocker가 비어 있지 않은 run_log가 1개 이상인 대상 수 | 해당 id |
| estimated_minutes | 대상 할 일 estimated_minutes 합 | 대상 id |
| actual_minutes | 대상 할 일의 run_logs.actual_minutes 합 | run_log id 목록 |
| diff_minutes | actual − estimated. 대상 없으면 0 | — |

응답: `{ plan_id, today, metrics: { todo_count, done_count, delayed_count, blocked_count, estimated_minutes, actual_minutes, diff_minutes }, evidence: { todo_count: [ids], done_count: [ids], delayed_count: [ids], blocked_count: [ids], estimated_minutes: [todo ids], actual_minutes: [run_log ids] } }`

## 5일 관찰 규칙

| 항목 | 규칙 |
|---|---|
| 지표 | 하루 완료한 할 일 수 (단위 개) |
| 값 계산 | 서울 날짜 D의 00:00~24:00(UTC로 D−1 15:00 ~ D 15:00)에 `completed_at`이 있는 내 완료 기록 수. 삭제한 할 일 제외. 완료 취소하면 완료 기록이 지워져 빠짐 |
| 날짜 기준 | Asia/Seoul, 한 주 시작 월요일 |
| 결측 | 기록하지 않은 날은 0으로 채우지 않고 평균에서 뺌 |
| 중복 | 사용자·날짜당 1행(UNIQUE). 같은 날 다시 기록하면 덮어씀. 완료는 할 일당 1건이라 같은 할 일은 하루 1번만 셈 |
| 이상값 | 0 이상 정수만 (DB CHECK). 클라이언트가 보낸 값은 저장하지 않음 |
| 평균 | 합계 ÷ 기록한 날, 소수 첫째 자리까지 반올림(half-up). 예: 0.25 → 0.3 |
| 비교 | rule_phase가 before인 날과 after인 날을 같은 지표·단위로 따로 집계 |
