-- PDS 다이어리 초기 스키마 (pds-schema-v2)
-- D1은 외래 키를 기본 적용. 순환 참조(plans ↔ retros)는 SQLite가 DML 시점에 검사하므로 선언 순서 무관

-- 계획 (Plan)
CREATE TABLE IF NOT EXISTS plans (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  title             TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  period_start      TEXT    NOT NULL CHECK (period_start GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  period_end        TEXT    NOT NULL CHECK (period_end GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  priority          INTEGER NOT NULL CHECK (priority IN (1, 2, 3)),
  success_criteria  TEXT    NOT NULL DEFAULT '' CHECK (length(success_criteria) <= 1000),
  estimated_minutes INTEGER NOT NULL DEFAULT 0 CHECK (estimated_minutes >= 0),
  applied_retro_id  INTEGER NULL REFERENCES retros(id) ON DELETE SET NULL,
  created_at        TEXT    NOT NULL,
  updated_at        TEXT    NOT NULL,
  CHECK (period_end >= period_start)
);

-- 계획 수정 이력 (revision 1 = 최초 계획, 수정 금지)
CREATE TABLE IF NOT EXISTS plan_revisions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id           INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  revision_no       INTEGER NOT NULL CHECK (revision_no >= 1),
  title             TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  period_start      TEXT    NOT NULL,
  period_end        TEXT    NOT NULL,
  priority          INTEGER NOT NULL CHECK (priority IN (1, 2, 3)),
  success_criteria  TEXT    NOT NULL DEFAULT '' CHECK (length(success_criteria) <= 1000),
  estimated_minutes INTEGER NOT NULL DEFAULT 0 CHECK (estimated_minutes >= 0),
  revised_at        TEXT    NOT NULL,
  CHECK (period_end >= period_start),
  UNIQUE (plan_id, revision_no)
);

-- 할 일 (Do)
CREATE TABLE IF NOT EXISTS todos (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id           INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  title             TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  due_date          TEXT    NULL CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  priority          INTEGER NOT NULL CHECK (priority IN (1, 2, 3)),
  tags              TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(tags) AND json_type(tags) = 'array'),
  estimated_minutes INTEGER NOT NULL DEFAULT 0 CHECK (estimated_minutes >= 0),
  status            TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at        TEXT    NOT NULL,
  updated_at        TEXT    NOT NULL,
  deleted_at        TEXT    NULL
);

-- 완료 기록: 할 일당 1건, 멱등 키당 1건
CREATE TABLE IF NOT EXISTS completions (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_id           INTEGER NOT NULL UNIQUE REFERENCES todos(id) ON DELETE CASCADE,
  idempotency_key   TEXT    NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  completed_at      TEXT    NOT NULL
);

-- 실행 기록 (See의 근거)
CREATE TABLE IF NOT EXISTS run_logs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_id           INTEGER NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
  started_at        TEXT    NOT NULL,
  ended_at          TEXT    NOT NULL,
  actual_minutes    INTEGER NOT NULL CHECK (actual_minutes >= 0),
  blocker           TEXT    NULL CHECK (blocker IS NULL OR length(blocker) <= 1000),
  created_at        TEXT    NOT NULL,
  CHECK (ended_at >= started_at)
);

-- 회고 개선점
CREATE TABLE IF NOT EXISTS retros (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id           INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  improvement       TEXT    NOT NULL CHECK (length(improvement) BETWEEN 1 AND 1000),
  created_at        TEXT    NOT NULL
);

-- 조회용 인덱스
CREATE INDEX IF NOT EXISTS idx_plans_applied_retro ON plans(applied_retro_id);
CREATE INDEX IF NOT EXISTS idx_todos_plan_deleted ON todos(plan_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_todos_status_due ON todos(status, due_date);
CREATE INDEX IF NOT EXISTS idx_todos_due ON todos(due_date);
CREATE INDEX IF NOT EXISTS idx_run_logs_todo ON run_logs(todo_id);
CREATE INDEX IF NOT EXISTS idx_retros_plan ON retros(plan_id);
