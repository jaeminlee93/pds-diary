-- 과제 7: 회원가입·로그인·세션·사용자별 접근 제어·5일 관찰
-- 운영 DB에 이미 있는 행을 지우거나 바꾸지 않습니다.
-- 기존 행은 user_id가 NULL로 남고, 누구에게도 보이지 않습니다.
-- 기존 행의 주인 지정은 worker/scripts/claim-legacy.sql.example 참고

-- 사용자
CREATE TABLE IF NOT EXISTS users (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  email               TEXT    NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 254),
  password_hash       TEXT    NOT NULL CHECK (password_hash LIKE 'pbkdf2_sha256$%'),
  created_at          TEXT    NOT NULL,
  password_changed_at TEXT    NULL
);

-- 세션: 토큰 원문은 저장하지 않고 SHA-256 해시만 저장
CREATE TABLE IF NOT EXISTS sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT    NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  created_at  TEXT    NOT NULL,
  expires_at  TEXT    NOT NULL,
  revoked_at  TEXT    NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, revoked_at);

-- 기존 테이블에 주인 칼럼 추가 (기존 행 때문에 NULL 허용)
ALTER TABLE plans       ADD COLUMN user_id INTEGER NULL REFERENCES users(id);
ALTER TABLE todos       ADD COLUMN user_id INTEGER NULL REFERENCES users(id);
ALTER TABLE run_logs    ADD COLUMN user_id INTEGER NULL REFERENCES users(id);
ALTER TABLE completions ADD COLUMN user_id INTEGER NULL REFERENCES users(id);
ALTER TABLE retros      ADD COLUMN user_id INTEGER NULL REFERENCES users(id);

CREATE INDEX IF NOT EXISTS idx_plans_user       ON plans(user_id, id);
CREATE INDEX IF NOT EXISTS idx_todos_user       ON todos(user_id, plan_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_run_logs_user    ON run_logs(user_id, todo_id);
CREATE INDEX IF NOT EXISTS idx_completions_user ON completions(user_id, completed_at);
CREATE INDEX IF NOT EXISTS idx_retros_user      ON retros(user_id, plan_id);

-- 5일 관찰: 하루 완료한 할 일 수 (사용자·날짜당 1행)
CREATE TABLE IF NOT EXISTS observations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  obs_date    TEXT    NOT NULL CHECK (obs_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  value       INTEGER NOT NULL CHECK (value >= 0),
  rule_phase  TEXT    NOT NULL CHECK (rule_phase IN ('before', 'after')),
  note        TEXT    NULL CHECK (note IS NULL OR length(note) <= 200),
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  UNIQUE (user_id, obs_date)
);

-- 규칙 변경 기록
CREATE TABLE IF NOT EXISTS rule_changes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  changed_at  TEXT    NOT NULL,
  before_rule TEXT    NOT NULL CHECK (length(before_rule) BETWEEN 1 AND 500),
  after_rule  TEXT    NOT NULL CHECK (length(after_rule) BETWEEN 1 AND 500),
  reason      TEXT    NOT NULL CHECK (length(reason) BETWEEN 1 AND 500)
);
CREATE INDEX IF NOT EXISTS idx_rule_changes_user ON rule_changes(user_id, changed_at);
