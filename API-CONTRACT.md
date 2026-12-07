# PDS 다이어리 API 계약 (화면 ↔ 서버 공통 기준)

- 서버: Cloudflare Workers, DB: Cloudflare D1(SQLite). 화면: GitHub Pages(정적).
- 모든 요청·응답은 JSON(UTF-8). 오류는 `{ "error": "<코드>", "message": "<한국어 설명>" }` + 4xx/5xx.
- CORS 허용 출처: `https://jaeminlee93.github.io`, `http://localhost:8000`, `http://127.0.0.1:8000`. 메서드 GET, POST, PUT, DELETE, OPTIONS. 헤더 `content-type`, `idempotency-key`.
- 시간 규칙: 시각은 ISO 8601 UTC 문자열(`2026-12-07T09:30:00.000Z`), 날짜는 `YYYY-MM-DD`(Asia/Seoul 기준 날짜). "오늘"은 서버가 Asia/Seoul로 계산.
- 시간 단위: 모든 예상·실제 시간은 **분(정수)**.
- 우선순위: 정수 1(높음)·2(보통)·3(낮음).
- 문자열 길이 제한: title 200자, success_criteria·blocker·improvement 1000자, tag 하나 30자·최대 10개. 앞뒤 공백 제거. 서버는 HTML을 저장 그대로 두고, 화면은 항상 textContent로만 표시(XSS 방지).

## 테이블

| 테이블 | 칼럼 |
|---|---|
| `plans` | id INTEGER PK, title, period_start DATE, period_end DATE, priority INT, success_criteria, estimated_minutes INT, applied_retro_id INT NULL → retros.id, created_at, updated_at |
| `plan_revisions` | id PK, plan_id → plans.id, revision_no INT (1 = 최초), title, period_start, period_end, priority, success_criteria, estimated_minutes, revised_at. UNIQUE(plan_id, revision_no) |
| `todos` | id PK, plan_id → plans.id, title, due_date DATE NULL, priority INT, tags TEXT(JSON 배열), estimated_minutes INT, status 'open'|'done', created_at, updated_at, deleted_at NULL |
| `completions` | id PK, todo_id → todos.id **UNIQUE**, idempotency_key TEXT **UNIQUE**, completed_at |
| `run_logs` | id PK, todo_id → todos.id, started_at, ended_at, actual_minutes INT, blocker TEXT NULL, created_at |
| `retros` | id PK, plan_id → plans.id, improvement TEXT, created_at |

## 엔드포인트

| 메서드·경로 | 동작 |
|---|---|
| GET `/api/health` | `{ ok: true, today: "YYYY-MM-DD" }` |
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
| GET `/api/export` | 전체 데이터 JSON 파일(`content-disposition: attachment; filename="pds-export-YYYY-MM-DD.json"`). 테이블별 배열 + exported_at + schema_version "pds-schema-v2" |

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
