// PDS 다이어리 API 본체 (라우팅·인증·검증·집계)
// D1 형식 인터페이스(prepare/bind/first/all/run, batch)만 사용
// 모든 데이터 쿼리는 세션 사용자(uid)로 거름. 다른 사용자 행은 404로 숨김
import {
  hashPassword, verifyPassword, DUMMY_HASH, newToken, sha256Hex, bearerToken, SESSION_HOURS,
} from './auth.js';

export const SCHEMA_VERSION = 'pds-schema-v2';

const ALLOWED_ORIGINS = new Set([
  'https://jaeminlee93.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
]);

const LIMITS = { title: 200, long: 1000, tag: 30, tags: 10, minutes: 1000000, key: 200, note: 200, rule: 500 };
const PW = { min: 8, max: 128 };
const OBS_BACK_DAYS = 6; // 지난 날짜 기록: 오늘 포함 최근 7일
const SORT_COLUMNS = { due_date: 'due_date', priority: 'priority', created_at: 'created_at', title: 'title' };

// 응답·오류 도우미
class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (msg) => new HttpError(400, 'validation_error', msg);
const notFound = (msg = '대상을 찾을 수 없습니다.') => new HttpError(404, 'not_found', msg);
const unauthorized = () => new HttpError(401, 'unauthorized', '로그인이 필요합니다.');
const invalidCredentials = () =>
  new HttpError(401, 'invalid_credentials', '이메일 또는 비밀번호가 올바르지 않습니다.');
const wrongPassword = () => new HttpError(403, 'wrong_password', '비밀번호가 올바르지 않습니다.');

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function corsHeaders(origin) {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return { vary: 'Origin' };
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, idempotency-key',
    'access-control-expose-headers': 'content-disposition',
    'access-control-max-age': '86400',
    vary: 'Origin',
  };
}

function withCors(res, origin) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(corsHeaders(origin))) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}

// 시간: "오늘"은 Asia/Seoul(UTC+9, 서머타임 없음)
export function seoulToday(date) {
  return new Date(date.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
// YYYY-MM-DD 에 n일 더하기
function addDays(d, n) {
  return new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}
// 서울 날짜 D의 시작·끝을 UTC ISO로 [start, end)
export function seoulDayRange(d) {
  const start = Date.parse(`${d}T00:00:00+09:00`);
  return [new Date(start).toISOString(), new Date(start + 86400000).toISOString()];
}

// 입력 검증 도우미
function str(v, name, max, { required = true, allowEmpty = false } = {}) {
  if (v === undefined || v === null) {
    if (required) throw bad(`${name}은(는) 필수입니다.`);
    return null;
  }
  if (typeof v !== 'string') throw bad(`${name}은(는) 문자열이어야 합니다.`);
  const s = v.trim();
  if (!s && !allowEmpty) {
    if (required) throw bad(`${name}을(를) 입력하세요.`);
    return null;
  }
  if (s.length > max) throw bad(`${name}은(는) ${max}자 이하여야 합니다.`);
  return s;
}

function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function date(v, name, { required = true } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${name}은(는) 필수입니다.`);
    return null;
  }
  if (!isValidDate(v)) throw bad(`${name}은(는) YYYY-MM-DD 형식의 올바른 날짜여야 합니다.`);
  return v;
}

function timestamp(v, name) {
  if (typeof v !== 'string' || !v.trim()) throw bad(`${name}은(는) 필수입니다.`);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw bad(`${name}은(는) ISO 8601 시각이어야 합니다.`);
  return d;
}

function int(v, name, min, max) {
  if (v === undefined || v === null) throw bad(`${name}은(는) 필수입니다.`);
  if (!Number.isInteger(v)) throw bad(`${name}은(는) 정수여야 합니다.`);
  if (v < min || v > max) throw bad(`${name}은(는) ${min}~${max} 사이여야 합니다.`);
  return v;
}

const priority = (v) => int(v, 'priority', 1, 3);
const minutes = (v, name = 'estimated_minutes') => int(v, name, 0, LIMITS.minutes);

function idParam(v, name = 'id') {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v;
  if (typeof v === 'string' && /^[1-9]\d{0,15}$/.test(v)) return Number(v);
  throw bad(`${name}은(는) 양의 정수여야 합니다.`);
}

function tagsOf(v) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad('tags는 문자열 배열이어야 합니다.');
  const out = [];
  for (const t of v) {
    if (typeof t !== 'string') throw bad('tags는 문자열 배열이어야 합니다.');
    const s = t.trim();
    if (!s) continue; // 빈 태그는 버림
    if (s.length > LIMITS.tag) throw bad(`태그 하나는 ${LIMITS.tag}자 이하여야 합니다.`);
    if (!out.includes(s)) out.push(s); // 중복 제거
  }
  if (out.length > LIMITS.tags) throw bad(`태그는 최대 ${LIMITS.tags}개입니다.`);
  return out;
}

async function readBody(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    throw bad('요청 본문이 올바른 JSON이 아닙니다.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('요청 본문은 JSON 객체여야 합니다.');
  return body;
}

// 행 변환
const todoOut = (r) => (r ? { ...r, tags: JSON.parse(r.tags || '[]') } : r);
const rows = async (stmt) => (await stmt.all()).results || [];

// 존재·소유 확인: id와 user_id가 모두 맞아야 함
// 없는 것과 남의 것을 구분하지 않고 똑같이 404 (존재 여부 숨김)
async function getPlan(db, uid, id) {
  const p = await db.prepare('SELECT * FROM plans WHERE id = ? AND user_id = ?').bind(id, uid).first();
  if (!p) throw notFound('계획을 찾을 수 없습니다.');
  return p;
}
async function getLiveTodo(db, uid, id) {
  const t = await db
    .prepare('SELECT * FROM todos WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(id, uid)
    .first();
  if (!t) throw notFound('할 일을 찾을 수 없습니다.');
  return t;
}
async function checkRetro(db, uid, id) {
  if (id === undefined || id === null) return null;
  const rid = idParam(id, 'applied_retro_id');
  const r = await db.prepare('SELECT id FROM retros WHERE id = ? AND user_id = ?').bind(rid, uid).first();
  if (!r) throw notFound('반영할 개선점을 찾을 수 없습니다.');
  return rid;
}
const planWithCount = (db, uid, id) =>
  db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM plan_revisions r WHERE r.plan_id = p.id) AS revision_count
       FROM plans p WHERE p.id = ? AND p.user_id = ?`
    )
    .bind(id, uid)
    .first();

// 계획 입력 검증 (base가 있으면 부분 수정)
function planInput(b, base = {}) {
  const pick = (k) => (k in b ? b[k] : base[k]);
  const v = {
    title: str(pick('title'), 'title', LIMITS.title),
    period_start: date(pick('period_start'), 'period_start'),
    period_end: date(pick('period_end'), 'period_end'),
    priority: priority(pick('priority')),
    success_criteria: str(pick('success_criteria') ?? '', 'success_criteria', LIMITS.long, { allowEmpty: true }),
    estimated_minutes: minutes(pick('estimated_minutes') ?? 0),
  };
  if (v.period_end < v.period_start) throw bad('period_end는 period_start보다 빠를 수 없습니다.');
  return v;
}

// ---------- 인증 ----------
function emailOf(v) {
  if (typeof v !== 'string') throw bad('이메일을 입력하세요.');
  const e = v.trim().toLowerCase();
  if (!e) throw bad('이메일을 입력하세요.');
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw bad('이메일 형식이 올바르지 않습니다.');
  return e;
}
function passwordOf(v, name = '비밀번호') {
  // 비밀번호는 앞뒤 공백도 그대로 둠 (trim 안 함)
  if (typeof v !== 'string' || !v) throw bad(`${name}를 입력하세요.`);
  if (v.length < PW.min || v.length > PW.max) throw bad(`${name}는 ${PW.min}~${PW.max}자여야 합니다.`);
  return v;
}

// 세션 생성: 토큰 원문은 응답으로만 주고 DB에는 해시만 저장
async function sessionInsert(db, uid, now) {
  const token = newToken();
  const tokenHash = await sha256Hex(token);
  const created = now.toISOString();
  const expires = new Date(now.getTime() + SESSION_HOURS * 3600 * 1000).toISOString();
  const stmt = db
    .prepare('INSERT INTO sessions (user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(uid, tokenHash, created, expires);
  return { stmt, token, expires_at: expires };
}

// 세션 확인: 해시가 같고, 폐기되지 않았고, 만료 전이어야 함
async function authenticate(request, db, now) {
  const token = bearerToken(request);
  if (!token) throw unauthorized();
  const tokenHash = await sha256Hex(token);
  const s = await db
    .prepare(
      `SELECT s.id AS session_id, u.id AS user_id, u.email, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`
    )
    .bind(tokenHash, now.toISOString())
    .first();
  if (!s) throw unauthorized();
  return { uid: s.user_id, sessionId: s.session_id, user: { id: s.user_id, email: s.email, created_at: s.created_at } };
}

async function signup(db, request, now) {
  const b = await readBody(request);
  const email = emailOf(b.email);
  const password = passwordOf(b.password);
  const dup = () => new HttpError(409, 'email_taken', '이미 가입된 이메일입니다.');
  if (await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()) throw dup();
  const hash = await hashPassword(password);
  const ts = now.toISOString();
  let res;
  try {
    res = await db
      .prepare('INSERT INTO users (email, password_hash, created_at) VALUES (?, ?, ?)')
      .bind(email, hash, ts)
      .run();
  } catch (e) {
    // 동시에 같은 이메일로 가입한 경우
    if (/UNIQUE/i.test(String(e && e.message))) throw dup();
    throw e;
  }
  const uid = res.meta.last_row_id;
  const s = await sessionInsert(db, uid, now);
  await s.stmt.run();
  return json({ user: { id: uid, email, created_at: ts }, token: s.token, expires_at: s.expires_at }, 201);
}

async function login(db, request, now) {
  const b = await readBody(request);
  const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
  const password = typeof b.password === 'string' ? b.password : '';
  if (!email || !password) throw bad('이메일과 비밀번호를 입력하세요.');
  const u = await db.prepare('SELECT id, email, password_hash, created_at FROM users WHERE email = ?').bind(email).first();
  // 없는 이메일도 같은 계산을 해서 응답 시간 차이를 줄임. 실패 메시지는 항상 같음
  const ok = await verifyPassword(password.slice(0, PW.max * 4), u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok) throw invalidCredentials();
  const s = await sessionInsert(db, u.id, now);
  await s.stmt.run();
  return json({ user: { id: u.id, email: u.email, created_at: u.created_at }, token: s.token, expires_at: s.expires_at });
}

async function logout(db, auth, ts) {
  await db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(ts, auth.sessionId).run();
  return json({ ok: true });
}

async function checkCurrentPassword(db, uid, password) {
  const row = await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(uid).first();
  const ok = await verifyPassword(typeof password === 'string' ? password.slice(0, PW.max * 4) : '', row ? row.password_hash : DUMMY_HASH);
  if (!row || !ok) throw wrongPassword();
}

// 비밀번호 변경: 이 사용자의 모든 세션을 폐기하고 지금 기기용 새 세션 1개 발급
async function changePassword(db, request, auth, now) {
  const b = await readBody(request);
  if (typeof b.current_password !== 'string' || !b.current_password) throw bad('현재 비밀번호를 입력하세요.');
  const next = passwordOf(b.new_password, '새 비밀번호');
  await checkCurrentPassword(db, auth.uid, b.current_password);
  const ts = now.toISOString();
  const hash = await hashPassword(next);
  const s = await sessionInsert(db, auth.uid, now);
  await db.batch([
    db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').bind(hash, ts, auth.uid),
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(ts, auth.uid),
    s.stmt,
  ]);
  return json({ ok: true, token: s.token, expires_at: s.expires_at });
}

// 계정 삭제: 이 사용자의 모든 행을 한 batch로 지움 (하나라도 실패하면 전체 취소)
async function deleteAccount(db, request, auth) {
  const b = await readBody(request);
  if (typeof b.password !== 'string' || !b.password) throw bad('비밀번호를 입력하세요.');
  await checkCurrentPassword(db, auth.uid, b.password);
  const u = auth.uid;
  await db.batch([
    db.prepare('DELETE FROM completions WHERE user_id = ? OR todo_id IN (SELECT id FROM todos WHERE user_id = ?)').bind(u, u),
    db.prepare('DELETE FROM run_logs WHERE user_id = ? OR todo_id IN (SELECT id FROM todos WHERE user_id = ?)').bind(u, u),
    db.prepare('UPDATE plans SET applied_retro_id = NULL WHERE user_id = ?').bind(u),
    db.prepare('DELETE FROM todos WHERE user_id = ?').bind(u),
    db.prepare('DELETE FROM retros WHERE user_id = ?').bind(u),
    db.prepare('DELETE FROM plan_revisions WHERE plan_id IN (SELECT id FROM plans WHERE user_id = ?)').bind(u),
    db.prepare('DELETE FROM plans WHERE user_id = ?').bind(u),
    db.prepare('DELETE FROM observations WHERE user_id = ?').bind(u),
    db.prepare('DELETE FROM rule_changes WHERE user_id = ?').bind(u),
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u),
    db.prepare('DELETE FROM users WHERE id = ?').bind(u),
  ]);
  return json({ ok: true });
}

// ---------- 계획 ----------
async function listPlans(db, uid) {
  return json({
    items: await rows(
      db
        .prepare(
          `SELECT p.*, (SELECT COUNT(*) FROM plan_revisions r WHERE r.plan_id = p.id) AS revision_count
           FROM plans p WHERE p.user_id = ? ORDER BY p.id DESC`
        )
        .bind(uid)
    ),
  });
}

async function createPlan(db, uid, request, ts) {
  const b = await readBody(request);
  const v = planInput(b);
  const applied = await checkRetro(db, uid, b.applied_retro_id);
  // 계획 + revision 1을 한 번에 저장
  const [res] = await db.batch([
    db
      .prepare(
        `INSERT INTO plans (user_id, title, period_start, period_end, priority, success_criteria, estimated_minutes, applied_retro_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(uid, v.title, v.period_start, v.period_end, v.priority, v.success_criteria, v.estimated_minutes, applied, ts, ts),
    db
      .prepare(
        `INSERT INTO plan_revisions (plan_id, revision_no, title, period_start, period_end, priority, success_criteria, estimated_minutes, revised_at)
         VALUES (last_insert_rowid(), 1, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(v.title, v.period_start, v.period_end, v.priority, v.success_criteria, v.estimated_minutes, ts),
  ]);
  return json(await planWithCount(db, uid, res.meta.last_row_id), 201);
}

async function updatePlan(db, uid, request, id, ts) {
  const cur = await getPlan(db, uid, id); // 쓰기 전에 소유 확인
  const b = await readBody(request);
  const v = planInput(b, cur);
  const applied = 'applied_retro_id' in b ? await checkRetro(db, uid, b.applied_retro_id) : cur.applied_retro_id;
  // 계획 갱신 + 다음 revision 추가 (기존 revision은 손대지 않음). 두 문장 모두 user_id 조건 포함
  await db.batch([
    db
      .prepare(
        `UPDATE plans SET title = ?, period_start = ?, period_end = ?, priority = ?, success_criteria = ?, estimated_minutes = ?,
         applied_retro_id = ?, updated_at = ? WHERE id = ? AND user_id = ?`
      )
      .bind(v.title, v.period_start, v.period_end, v.priority, v.success_criteria, v.estimated_minutes, applied, ts, id, uid),
    db
      .prepare(
        `INSERT INTO plan_revisions (plan_id, revision_no, title, period_start, period_end, priority, success_criteria, estimated_minutes, revised_at)
         SELECT p.id, (SELECT COALESCE(MAX(r.revision_no), 0) + 1 FROM plan_revisions r WHERE r.plan_id = p.id), ?, ?, ?, ?, ?, ?, ?
         FROM plans p WHERE p.id = ? AND p.user_id = ?`
      )
      .bind(v.title, v.period_start, v.period_end, v.priority, v.success_criteria, v.estimated_minutes, ts, id, uid),
  ]);
  return json(await planWithCount(db, uid, id));
}

async function listRevisions(db, uid, id) {
  await getPlan(db, uid, id);
  return json({
    items: await rows(
      db
        .prepare(
          `SELECT r.* FROM plan_revisions r JOIN plans p ON p.id = r.plan_id
           WHERE r.plan_id = ? AND p.user_id = ? ORDER BY r.revision_no ASC`
        )
        .bind(id, uid)
    ),
  });
}

// ---------- 할 일 ----------
async function listTodos(db, uid, url, today) {
  const p = url.searchParams;
  const where = ['t.user_id = ?', 't.deleted_at IS NULL'];
  const args = [uid];

  if (p.get('plan_id')) {
    where.push('t.plan_id = ?');
    args.push(idParam(p.get('plan_id'), 'plan_id'));
  }
  const q = (p.get('q') || '').trim();
  if (q) {
    // 제목·태그 부분 검색 (LIKE 특수문자 이스케이프)
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    where.push(
      `(t.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM json_each(t.tags) j WHERE j.value LIKE ? ESCAPE '\\'))`
    );
    args.push(like, like);
  }
  const status = p.get('status');
  if (status) {
    if (status !== 'open' && status !== 'done') throw bad('status는 open 또는 done이어야 합니다.');
    where.push('t.status = ?');
    args.push(status);
  }
  const pr = p.get('priority');
  if (pr) {
    if (!/^[123]$/.test(pr)) throw bad('priority는 1, 2, 3 중 하나여야 합니다.');
    where.push('t.priority = ?');
    args.push(Number(pr));
  }
  const tag = (p.get('tag') || '').trim();
  if (tag) {
    where.push('EXISTS (SELECT 1 FROM json_each(t.tags) j WHERE j.value = ?)');
    args.push(tag);
  }
  const overdue = p.get('overdue');
  if (overdue === '1') {
    where.push("t.status = 'open' AND t.due_date IS NOT NULL AND t.due_date < ?");
    args.push(today);
  } else if (overdue && overdue !== '0') {
    throw bad('overdue는 1 또는 0이어야 합니다.');
  }

  // 정렬 키·방향은 화이트리스트로만
  const key = p.get('sort') || 'due_date';
  if (!(key in SORT_COLUMNS)) throw bad('sort는 due_date, priority, created_at, title 중 하나여야 합니다.');
  const order = (p.get('order') || 'asc').toLowerCase();
  if (order !== 'asc' && order !== 'desc') throw bad('order는 asc 또는 desc여야 합니다.');
  const dir = order === 'desc' ? 'DESC' : 'ASC';
  const col = `t.${SORT_COLUMNS[key]}`;
  // 마감일 없는 할 일은 방향과 무관하게 맨 뒤, 보조 정렬은 항상 id 오름차순
  const orderBy =
    key === 'due_date' ? `(${col} IS NULL) ASC, ${col} ${dir}, t.id ASC` : `${col} ${dir}, t.id ASC`;

  const items = await rows(
    db.prepare(`SELECT t.* FROM todos t WHERE ${where.join(' AND ')} ORDER BY ${orderBy}`).bind(...args)
  );
  return json({ items: items.map(todoOut), sort: { key, order, tiebreaker: 'id asc' } });
}

const todoById = async (db, uid, id) =>
  todoOut(await db.prepare('SELECT * FROM todos WHERE id = ? AND user_id = ?').bind(id, uid).first());

async function createTodo(db, uid, request, ts) {
  const b = await readBody(request);
  const planId = idParam(b.plan_id, 'plan_id');
  const v = {
    title: str(b.title, 'title', LIMITS.title),
    due_date: date(b.due_date, 'due_date', { required: false }),
    priority: priority(b.priority),
    tags: tagsOf(b.tags),
    estimated_minutes: minutes(b.estimated_minutes ?? 0),
  };
  await getPlan(db, uid, planId); // 남의 계획이면 404
  const res = await db
    .prepare(
      `INSERT INTO todos (user_id, plan_id, title, due_date, priority, tags, estimated_minutes, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
    )
    .bind(uid, planId, v.title, v.due_date, v.priority, JSON.stringify(v.tags), v.estimated_minutes, ts, ts)
    .run();
  return json(await todoById(db, uid, res.meta.last_row_id), 201);
}

async function updateTodo(db, uid, request, id, ts) {
  const cur = todoOut(await getLiveTodo(db, uid, id));
  const b = await readBody(request);
  const pick = (k) => (k in b ? b[k] : cur[k]);
  const v = {
    title: str(pick('title'), 'title', LIMITS.title),
    due_date: date(pick('due_date'), 'due_date', { required: false }),
    priority: priority(pick('priority')),
    tags: tagsOf(pick('tags')),
    estimated_minutes: minutes(pick('estimated_minutes')),
  };
  await db
    .prepare(
      `UPDATE todos SET title = ?, due_date = ?, priority = ?, tags = ?, estimated_minutes = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
    )
    .bind(v.title, v.due_date, v.priority, JSON.stringify(v.tags), v.estimated_minutes, ts, id, uid)
    .run();
  return json(await todoById(db, uid, id));
}

async function deleteTodo(db, uid, id, ts) {
  await getLiveTodo(db, uid, id);
  await db
    .prepare('UPDATE todos SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(ts, ts, id, uid)
    .run();
  return json({ ok: true, id, deleted_at: ts });
}

async function completeTodo(db, uid, request, id, ts) {
  const key = (request.headers.get('idempotency-key') || '').trim();
  if (!key) throw bad('Idempotency-Key 헤더가 필요합니다.');
  if (key.length > LIMITS.key) throw bad(`Idempotency-Key는 ${LIMITS.key}자 이하여야 합니다.`);
  await getLiveTodo(db, uid, id);
  // todo_id·키 중 하나라도 겹치면 무시 → 완료 기록은 항상 1건. 내 할 일일 때만 INSERT
  const [ins] = await db.batch([
    db
      .prepare(
        `INSERT INTO completions (user_id, todo_id, idempotency_key, completed_at)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM todos WHERE id = ? AND user_id = ? AND deleted_at IS NULL)
         ON CONFLICT DO NOTHING`
      )
      .bind(uid, id, key, ts, id, uid),
    db
      .prepare(
        `UPDATE todos SET status = 'done', updated_at = ?
         WHERE id = ? AND user_id = ? AND status <> 'done' AND EXISTS (SELECT 1 FROM completions WHERE todo_id = ?)`
      )
      .bind(ts, id, uid, id),
  ]);
  const completion = await db
    .prepare('SELECT * FROM completions WHERE todo_id = ? AND user_id = ?')
    .bind(id, uid)
    .first();
  if (!completion) {
    // 같은 키를 다른 할 일에 이미 사용한 경우
    throw new HttpError(409, 'conflict', '이 Idempotency-Key는 다른 할 일에 이미 사용되었습니다.');
  }
  const todo = await todoById(db, uid, id);
  return json({ created: ins.meta.changes === 1, completion, todo }, ins.meta.changes === 1 ? 201 : 200);
}

async function reopenTodo(db, uid, id, ts) {
  await getLiveTodo(db, uid, id);
  await db.batch([
    db
      .prepare('DELETE FROM completions WHERE todo_id = ? AND todo_id IN (SELECT id FROM todos WHERE id = ? AND user_id = ?)')
      .bind(id, id, uid),
    db.prepare("UPDATE todos SET status = 'open', updated_at = ? WHERE id = ? AND user_id = ?").bind(ts, id, uid),
  ]);
  return json({ ok: true, todo: await todoById(db, uid, id) });
}

// ---------- 실행 기록 ----------
async function listRunLogs(db, uid, url) {
  const tid = url.searchParams.get('todo_id');
  const stmt = tid
    ? db
        .prepare('SELECT * FROM run_logs WHERE user_id = ? AND todo_id = ? ORDER BY started_at ASC, id ASC')
        .bind(uid, idParam(tid, 'todo_id'))
    : db.prepare('SELECT * FROM run_logs WHERE user_id = ? ORDER BY started_at ASC, id ASC').bind(uid);
  return json({ items: await rows(stmt) });
}

async function createRunLog(db, uid, request, ts) {
  const b = await readBody(request);
  const todoId = idParam(b.todo_id, 'todo_id');
  const s = timestamp(b.started_at, 'started_at');
  const e = timestamp(b.ended_at, 'ended_at');
  if (e < s) throw bad('ended_at은 started_at보다 빠를 수 없습니다.');
  const actual =
    b.actual_minutes === undefined || b.actual_minutes === null
      ? Math.round((e - s) / 60000)
      : minutes(b.actual_minutes, 'actual_minutes');
  const blocker = str(b.blocker, 'blocker', LIMITS.long, { required: false });
  await getLiveTodo(db, uid, todoId); // 남의 할 일이면 404
  // 계획·할 일은 건드리지 않고 run_logs에만 추가
  const res = await db
    .prepare(
      'INSERT INTO run_logs (user_id, todo_id, started_at, ended_at, actual_minutes, blocker, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(uid, todoId, s.toISOString(), e.toISOString(), actual, blocker, ts)
    .run();
  return json(
    await db.prepare('SELECT * FROM run_logs WHERE id = ? AND user_id = ?').bind(res.meta.last_row_id, uid).first(),
    201
  );
}

// ---------- 회고 ----------
async function retroSummary(db, uid, url, today) {
  const raw = url.searchParams.get('plan_id');
  let planId = null;
  if (raw) {
    planId = idParam(raw, 'plan_id');
    await getPlan(db, uid, planId);
  }
  const filter = planId === null ? '' : ' AND t.plan_id = ?';
  const fargs = planId === null ? [uid] : [uid, planId];
  const todos = await rows(
    db
      .prepare(
        `SELECT t.id, t.status, t.due_date, t.estimated_minutes FROM todos t
         WHERE t.user_id = ? AND t.deleted_at IS NULL${filter} ORDER BY t.id ASC`
      )
      .bind(...fargs)
  );
  const logs = await rows(
    db
      .prepare(
        `SELECT l.id, l.todo_id, l.actual_minutes, l.blocker FROM run_logs l JOIN todos t ON t.id = l.todo_id
         WHERE t.user_id = ? AND l.user_id = t.user_id AND t.deleted_at IS NULL${filter} ORDER BY l.id ASC`
      )
      .bind(...fargs)
  );

  const ids = todos.map((t) => t.id);
  const done = todos.filter((t) => t.status === 'done').map((t) => t.id);
  const delayed = todos.filter((t) => t.status === 'open' && t.due_date && t.due_date < today).map((t) => t.id);
  const blockedSet = new Set(logs.filter((l) => l.blocker && l.blocker.trim()).map((l) => l.todo_id));
  const blocked = ids.filter((id) => blockedSet.has(id));
  const est = todos.reduce((a, t) => a + (t.estimated_minutes || 0), 0);
  const act = logs.reduce((a, l) => a + (l.actual_minutes || 0), 0);

  return json({
    plan_id: planId,
    today,
    metrics: {
      todo_count: ids.length,
      done_count: done.length,
      delayed_count: delayed.length,
      blocked_count: blocked.length,
      estimated_minutes: est,
      actual_minutes: act,
      diff_minutes: ids.length ? act - est : 0,
    },
    evidence: {
      todo_count: ids,
      done_count: done,
      delayed_count: delayed,
      blocked_count: blocked,
      estimated_minutes: ids,
      actual_minutes: logs.map((l) => l.id),
    },
  });
}

async function createRetro(db, uid, request, ts) {
  const b = await readBody(request);
  const planId = idParam(b.plan_id, 'plan_id');
  const improvement = str(b.improvement, 'improvement', LIMITS.long);
  await getPlan(db, uid, planId); // 남의 계획이면 404
  const res = await db
    .prepare('INSERT INTO retros (user_id, plan_id, improvement, created_at) VALUES (?, ?, ?, ?)')
    .bind(uid, planId, improvement, ts)
    .run();
  const r = await db.prepare('SELECT * FROM retros WHERE id = ? AND user_id = ?').bind(res.meta.last_row_id, uid).first();
  return json({ ...r, applied_plans: [] }, 201);
}

async function listRetros(db, uid, url) {
  const raw = url.searchParams.get('plan_id');
  const stmt = raw
    ? db.prepare('SELECT * FROM retros WHERE user_id = ? AND plan_id = ? ORDER BY id DESC').bind(uid, idParam(raw, 'plan_id'))
    : db.prepare('SELECT * FROM retros WHERE user_id = ? ORDER BY id DESC').bind(uid);
  const retros = await rows(stmt);
  const applied = await rows(
    db
      .prepare('SELECT id, title, applied_retro_id FROM plans WHERE user_id = ? AND applied_retro_id IS NOT NULL ORDER BY id ASC')
      .bind(uid)
  );
  return json({
    items: retros.map((r) => ({
      ...r,
      applied_plans: applied.filter((p) => p.applied_retro_id === r.id).map(({ id, title }) => ({ id, title })),
    })),
  });
}

// ---------- 5일 관찰 ----------
export const OBS_RULES = {
  metric: '하루 완료한 할 일 수',
  unit: '개',
  timezone: 'Asia/Seoul',
  week_start: '월요일',
  missing: '기록하지 않은 날은 0으로 채우지 않고 결측으로 두며 평균에서 뺀다',
  duplicate: '같은 날 다시 기록하면 덮어쓴다. 같은 할 일은 하루 1번만 센다',
  outlier: '값은 0 이상 정수만. 범위 밖 값은 저장하지 않는다',
  rounding: '평균은 소수 첫째 자리에서 반올림',
};

// 평균: 소수 첫째 자리까지, 반올림(half-up). 정수 연산으로 부동소수 오차 없음
export function avg1(sum, days) {
  if (!days) return null;
  return Math.floor((sum * 20 + days) / (days * 2)) / 10;
}
const stat = (list) => {
  const sum = list.reduce((a, o) => a + o.value, 0);
  return { days: list.length, sum, average: avg1(sum, list.length) };
};

// 서울 날짜 D에 완료한 내 할 일 수 (삭제한 할 일 제외, 완료는 할 일당 1건이라 중복 없음)
async function dailyDoneCount(db, uid, d) {
  const [start, end] = seoulDayRange(d);
  return db
    .prepare(
      `SELECT COUNT(DISTINCT c.todo_id) AS n FROM completions c JOIN todos t ON t.id = c.todo_id
       WHERE c.user_id = ? AND t.user_id = ? AND t.deleted_at IS NULL AND c.completed_at >= ? AND c.completed_at < ?`
    )
    .bind(uid, uid, start, end)
    .first('n');
}

function phaseOf(v) {
  if (v !== 'before' && v !== 'after') throw bad('rule_phase는 before 또는 after여야 합니다.');
  return v;
}

async function recordObservation(db, uid, request, ts, today, { forToday }) {
  const b = await readBody(request);
  let d = today;
  if (!forToday) {
    d = date(b.obs_date, 'obs_date');
    if (d > today) throw bad('미래 날짜는 기록할 수 없습니다.');
    if (d < addDays(today, -OBS_BACK_DAYS)) throw bad('오늘을 포함해 최근 7일 안의 날짜만 기록할 수 있습니다.');
  }
  const rulePhase = phaseOf(b.rule_phase);
  const note = str(b.note, 'note', LIMITS.note, { required: false });
  // 값은 항상 서버가 완료 기록으로 계산 (body의 value는 무시)
  const value = Number(await dailyDoneCount(db, uid, d)) || 0;
  const existed = await db.prepare('SELECT id FROM observations WHERE user_id = ? AND obs_date = ?').bind(uid, d).first();
  await db
    .prepare(
      `INSERT INTO observations (user_id, obs_date, value, rule_phase, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, obs_date) DO UPDATE SET
         value = excluded.value, rule_phase = excluded.rule_phase, note = excluded.note, updated_at = excluded.updated_at`
    )
    .bind(uid, d, value, rulePhase, note, ts, ts)
    .run();
  const item = await db.prepare('SELECT * FROM observations WHERE user_id = ? AND obs_date = ?').bind(uid, d).first();
  return json({ created: !existed, item }, existed ? 200 : 201);
}

async function listObservations(db, uid, today) {
  const items = await rows(
    db.prepare('SELECT * FROM observations WHERE user_id = ? ORDER BY obs_date ASC').bind(uid)
  );
  return json({
    today,
    items,
    summary: {
      ...stat(items),
      before: stat(items.filter((o) => o.rule_phase === 'before')),
      after: stat(items.filter((o) => o.rule_phase === 'after')),
    },
    rules: OBS_RULES,
  });
}

async function deleteObservation(db, uid, d) {
  const res = await db.prepare('DELETE FROM observations WHERE user_id = ? AND obs_date = ?').bind(uid, d).run();
  if (!res.meta.changes) throw notFound('관찰 기록을 찾을 수 없습니다.');
  return json({ ok: true, obs_date: d });
}

async function createRuleChange(db, uid, request, ts) {
  const b = await readBody(request);
  const v = {
    before: str(b.before_rule, 'before_rule', LIMITS.rule),
    after: str(b.after_rule, 'after_rule', LIMITS.rule),
    reason: str(b.reason, 'reason', LIMITS.rule),
  };
  const res = await db
    .prepare('INSERT INTO rule_changes (user_id, changed_at, before_rule, after_rule, reason) VALUES (?, ?, ?, ?, ?)')
    .bind(uid, ts, v.before, v.after, v.reason)
    .run();
  return json(
    await db.prepare('SELECT * FROM rule_changes WHERE id = ? AND user_id = ?').bind(res.meta.last_row_id, uid).first(),
    201
  );
}

async function listRuleChanges(db, uid) {
  return json({
    items: await rows(db.prepare('SELECT * FROM rule_changes WHERE user_id = ? ORDER BY changed_at ASC, id ASC').bind(uid)),
  });
}

// ---------- 내보내기 (내 행만, 비밀번호 해시·세션 제외) ----------
async function exportAll(db, auth, now, today) {
  const uid = auth.uid;
  const out = {
    schema_version: SCHEMA_VERSION,
    schema_revision: 2,
    exported_at: now.toISOString(),
    user: { id: auth.user.id, email: auth.user.email, created_at: auth.user.created_at },
  };
  // 테이블 이름은 고정 목록에서만 사용
  for (const t of ['plans', 'todos', 'completions', 'run_logs', 'retros', 'observations', 'rule_changes']) {
    const items = await rows(db.prepare(`SELECT * FROM ${t} WHERE user_id = ? ORDER BY id ASC`).bind(uid));
    out[t] = t === 'todos' ? items.map(todoOut) : items;
  }
  out.plan_revisions = await rows(
    db
      .prepare('SELECT r.* FROM plan_revisions r JOIN plans p ON p.id = r.plan_id WHERE p.user_id = ? ORDER BY r.id ASC')
      .bind(uid)
  );
  return json(out, 200, { 'content-disposition': `attachment; filename="pds-export-${today}.json"` });
}

// ---------- 라우터 ----------
const methodNotAllowed = () => new HttpError(405, 'method_not_allowed', '허용되지 않은 메서드입니다.');

async function route(request, db, now) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const m = request.method.toUpperCase();
  const ts = now.toISOString();
  const today = seoulToday(now);
  let mm;

  // 공개 경로 (로그인 없이 허용): health, signup, login
  if (path === '/api/health') {
    if (m !== 'GET') throw methodNotAllowed();
    return json({ ok: true, today });
  }
  if (path === '/api/auth/signup') {
    if (m !== 'POST') throw methodNotAllowed();
    return signup(db, request, now);
  }
  if (path === '/api/auth/login') {
    if (m !== 'POST') throw methodNotAllowed();
    return login(db, request, now);
  }

  // 그 밖의 모든 경로는 유효한 세션 필요. uid는 항상 세션에서만 가져옴 (URL·헤더·본문의 user_id는 무시)
  const auth = await authenticate(request, db, now);
  const uid = auth.uid;

  if (path === '/api/auth/logout') {
    if (m !== 'POST') throw methodNotAllowed();
    return logout(db, auth, ts);
  }
  if (path === '/api/auth/password') {
    if (m !== 'POST') throw methodNotAllowed();
    return changePassword(db, request, auth, now);
  }
  if (path === '/api/me') {
    if (m === 'GET') return json(auth.user);
    if (m === 'DELETE') return deleteAccount(db, request, auth);
    throw methodNotAllowed();
  }
  if (path === '/api/plans') {
    if (m === 'GET') return listPlans(db, uid);
    if (m === 'POST') return createPlan(db, uid, request, ts);
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/plans\/([^/]+)$/))) {
    if (m === 'PUT') return updatePlan(db, uid, request, idParam(mm[1]), ts);
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/plans\/([^/]+)\/revisions$/))) {
    if (m === 'GET') return listRevisions(db, uid, idParam(mm[1]));
    throw methodNotAllowed();
  }
  if (path === '/api/todos') {
    if (m === 'GET') return listTodos(db, uid, url, today);
    if (m === 'POST') return createTodo(db, uid, request, ts);
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/todos\/([^/]+)$/))) {
    if (m === 'PUT') return updateTodo(db, uid, request, idParam(mm[1]), ts);
    if (m === 'DELETE') return deleteTodo(db, uid, idParam(mm[1]), ts);
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/todos\/([^/]+)\/(complete|reopen)$/))) {
    if (m !== 'POST') throw methodNotAllowed();
    const id = idParam(mm[1]);
    return mm[2] === 'complete' ? completeTodo(db, uid, request, id, ts) : reopenTodo(db, uid, id, ts);
  }
  if (path === '/api/run-logs') {
    if (m === 'GET') return listRunLogs(db, uid, url);
    if (m === 'POST') return createRunLog(db, uid, request, ts);
    throw methodNotAllowed();
  }
  if (path === '/api/retro') {
    if (m === 'GET') return retroSummary(db, uid, url, today);
    throw methodNotAllowed();
  }
  if (path === '/api/retros') {
    if (m === 'GET') return listRetros(db, uid, url);
    if (m === 'POST') return createRetro(db, uid, request, ts);
    throw methodNotAllowed();
  }
  if (path === '/api/observations') {
    if (m === 'GET') return listObservations(db, uid, today);
    if (m === 'POST') return recordObservation(db, uid, request, ts, today, { forToday: false });
    throw methodNotAllowed();
  }
  if (path === '/api/observations/today') {
    if (m === 'POST') return recordObservation(db, uid, request, ts, today, { forToday: true });
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/observations\/([^/]+)$/))) {
    if (m === 'DELETE') return deleteObservation(db, uid, date(mm[1], 'obs_date'));
    throw methodNotAllowed();
  }
  if (path === '/api/rule-changes') {
    if (m === 'GET') return listRuleChanges(db, uid);
    if (m === 'POST') return createRuleChange(db, uid, request, ts);
    throw methodNotAllowed();
  }
  if (path === '/api/export') {
    if (m === 'GET') return exportAll(db, auth, now, today);
    throw methodNotAllowed();
  }
  throw notFound('요청한 경로가 없습니다.');
}

export async function handle(request, db, now = () => new Date()) {
  const origin = request.headers.get('origin');
  // 사전 요청(preflight): 허용 출처만 통과
  if (request.method.toUpperCase() === 'OPTIONS') {
    if (!origin || !ALLOWED_ORIGINS.has(origin)) {
      return withCors(json({ error: 'forbidden_origin', message: '허용되지 않은 출처입니다.' }, 403), origin);
    }
    return withCors(new Response(null, { status: 204 }), origin);
  }
  let res;
  try {
    res = await route(request, db, now());
  } catch (err) {
    if (err instanceof HttpError) {
      res = json({ error: err.code, message: err.message }, err.status);
    } else {
      // 내부 오류 상세는 숨김 (요청 본문·비밀번호는 기록하지 않음)
      console.error('internal error', err && err.message);
      res = json({ error: 'internal_error', message: '서버 내부 오류가 발생했습니다.' }, 500);
    }
  }
  return withCors(res, origin);
}
