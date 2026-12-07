// PDS 다이어리 API 본체 (라우팅·검증·집계)
// D1 형식 인터페이스(prepare/bind/first/all/run, batch)만 사용

export const SCHEMA_VERSION = 'pds-schema-v2';

const ALLOWED_ORIGINS = new Set([
  'https://jaeminlee93.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
]);

const LIMITS = { title: 200, long: 1000, tag: 30, tags: 10, minutes: 1000000, key: 200 };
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

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extra },
  });
}

function corsHeaders(origin) {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return { vary: 'Origin' };
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, idempotency-key',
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

// 존재 확인
async function getPlan(db, id) {
  const p = await db.prepare('SELECT * FROM plans WHERE id = ?').bind(id).first();
  if (!p) throw notFound('계획을 찾을 수 없습니다.');
  return p;
}
async function getLiveTodo(db, id) {
  const t = await db.prepare('SELECT * FROM todos WHERE id = ? AND deleted_at IS NULL').bind(id).first();
  if (!t) throw notFound('할 일을 찾을 수 없습니다.');
  return t;
}
async function checkRetro(db, id) {
  if (id === undefined || id === null) return null;
  const rid = idParam(id, 'applied_retro_id');
  const r = await db.prepare('SELECT id FROM retros WHERE id = ?').bind(rid).first();
  if (!r) throw notFound('반영할 개선점을 찾을 수 없습니다.');
  return rid;
}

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

// ---------- 계획 ----------
async function listPlans(db) {
  return json({
    items: await rows(
      db.prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM plan_revisions r WHERE r.plan_id = p.id) AS revision_count
         FROM plans p ORDER BY p.id DESC`
      )
    ),
  });
}

async function createPlan(db, request, ts) {
  const b = await readBody(request);
  const v = planInput(b);
  const applied = await checkRetro(db, b.applied_retro_id);
  // 계획 + revision 1을 한 번에 저장
  const [res] = await db.batch([
    db
      .prepare(
        `INSERT INTO plans (title, period_start, period_end, priority, success_criteria, estimated_minutes, applied_retro_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(v.title, v.period_start, v.period_end, v.priority, v.success_criteria, v.estimated_minutes, applied, ts, ts),
    db
      .prepare(
        `INSERT INTO plan_revisions (plan_id, revision_no, title, period_start, period_end, priority, success_criteria, estimated_minutes, revised_at)
         VALUES (last_insert_rowid(), 1, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(v.title, v.period_start, v.period_end, v.priority, v.success_criteria, v.estimated_minutes, ts),
  ]);
  const id = res.meta.last_row_id;
  const plan = await db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM plan_revisions r WHERE r.plan_id = p.id) AS revision_count FROM plans p WHERE p.id = ?`
    )
    .bind(id)
    .first();
  return json(plan, 201);
}

async function updatePlan(db, request, id, ts) {
  const cur = await getPlan(db, id);
  const b = await readBody(request);
  const v = planInput(b, cur);
  const applied = 'applied_retro_id' in b ? await checkRetro(db, b.applied_retro_id) : cur.applied_retro_id;
  // 계획 갱신 + 다음 revision 추가 (기존 revision은 손대지 않음)
  await db.batch([
    db
      .prepare(
        `UPDATE plans SET title = ?, period_start = ?, period_end = ?, priority = ?, success_criteria = ?, estimated_minutes = ?,
         applied_retro_id = ?, updated_at = ? WHERE id = ?`
      )
      .bind(v.title, v.period_start, v.period_end, v.priority, v.success_criteria, v.estimated_minutes, applied, ts, id),
    db
      .prepare(
        `INSERT INTO plan_revisions (plan_id, revision_no, title, period_start, period_end, priority, success_criteria, estimated_minutes, revised_at)
         SELECT ?, COALESCE(MAX(revision_no), 0) + 1, ?, ?, ?, ?, ?, ?, ? FROM plan_revisions WHERE plan_id = ?`
      )
      .bind(id, v.title, v.period_start, v.period_end, v.priority, v.success_criteria, v.estimated_minutes, ts, id),
  ]);
  const plan = await db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM plan_revisions r WHERE r.plan_id = p.id) AS revision_count FROM plans p WHERE p.id = ?`
    )
    .bind(id)
    .first();
  return json(plan);
}

async function listRevisions(db, id) {
  await getPlan(db, id);
  return json({
    items: await rows(db.prepare('SELECT * FROM plan_revisions WHERE plan_id = ? ORDER BY revision_no ASC').bind(id)),
  });
}

// ---------- 할 일 ----------
async function listTodos(db, url, today) {
  const p = url.searchParams;
  const where = ['t.deleted_at IS NULL'];
  const args = [];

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

async function createTodo(db, request, ts) {
  const b = await readBody(request);
  const planId = idParam(b.plan_id, 'plan_id');
  const v = {
    title: str(b.title, 'title', LIMITS.title),
    due_date: date(b.due_date, 'due_date', { required: false }),
    priority: priority(b.priority),
    tags: tagsOf(b.tags),
    estimated_minutes: minutes(b.estimated_minutes ?? 0),
  };
  await getPlan(db, planId);
  const res = await db
    .prepare(
      `INSERT INTO todos (plan_id, title, due_date, priority, tags, estimated_minutes, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`
    )
    .bind(planId, v.title, v.due_date, v.priority, JSON.stringify(v.tags), v.estimated_minutes, ts, ts)
    .run();
  const t = await db.prepare('SELECT * FROM todos WHERE id = ?').bind(res.meta.last_row_id).first();
  return json(todoOut(t), 201);
}

async function updateTodo(db, request, id, ts) {
  const cur = todoOut(await getLiveTodo(db, id));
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
       WHERE id = ? AND deleted_at IS NULL`
    )
    .bind(v.title, v.due_date, v.priority, JSON.stringify(v.tags), v.estimated_minutes, ts, id)
    .run();
  return json(todoOut(await db.prepare('SELECT * FROM todos WHERE id = ?').bind(id).first()));
}

async function deleteTodo(db, id, ts) {
  await getLiveTodo(db, id);
  await db.prepare('UPDATE todos SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').bind(ts, ts, id).run();
  return json({ ok: true, id, deleted_at: ts });
}

async function completeTodo(db, request, id, ts) {
  const key = (request.headers.get('idempotency-key') || '').trim();
  if (!key) throw bad('Idempotency-Key 헤더가 필요합니다.');
  if (key.length > LIMITS.key) throw bad(`Idempotency-Key는 ${LIMITS.key}자 이하여야 합니다.`);
  await getLiveTodo(db, id);
  // todo_id·키 중 하나라도 겹치면 무시 → 완료 기록은 항상 1건
  const [ins] = await db.batch([
    db
      .prepare('INSERT INTO completions (todo_id, idempotency_key, completed_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .bind(id, key, ts),
    db
      .prepare(
        `UPDATE todos SET status = 'done', updated_at = ?
         WHERE id = ? AND status <> 'done' AND EXISTS (SELECT 1 FROM completions WHERE todo_id = ?)`
      )
      .bind(ts, id, id),
  ]);
  const completion = await db.prepare('SELECT * FROM completions WHERE todo_id = ?').bind(id).first();
  if (!completion) {
    // 같은 키를 다른 할 일에 이미 사용한 경우
    throw new HttpError(409, 'conflict', '이 Idempotency-Key는 다른 할 일에 이미 사용되었습니다.');
  }
  const todo = todoOut(await db.prepare('SELECT * FROM todos WHERE id = ?').bind(id).first());
  return json({ created: ins.meta.changes === 1, completion, todo }, ins.meta.changes === 1 ? 201 : 200);
}

async function reopenTodo(db, id, ts) {
  await getLiveTodo(db, id);
  await db.batch([
    db.prepare('DELETE FROM completions WHERE todo_id = ?').bind(id),
    db.prepare("UPDATE todos SET status = 'open', updated_at = ? WHERE id = ?").bind(ts, id),
  ]);
  return json({ ok: true, todo: todoOut(await db.prepare('SELECT * FROM todos WHERE id = ?').bind(id).first()) });
}

// ---------- 실행 기록 ----------
async function listRunLogs(db, url) {
  const tid = url.searchParams.get('todo_id');
  const stmt = tid
    ? db.prepare('SELECT * FROM run_logs WHERE todo_id = ? ORDER BY started_at ASC, id ASC').bind(idParam(tid, 'todo_id'))
    : db.prepare('SELECT * FROM run_logs ORDER BY started_at ASC, id ASC');
  return json({ items: await rows(stmt) });
}

async function createRunLog(db, request, ts) {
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
  await getLiveTodo(db, todoId);
  // 계획·할 일은 건드리지 않고 run_logs에만 추가
  const res = await db
    .prepare(
      'INSERT INTO run_logs (todo_id, started_at, ended_at, actual_minutes, blocker, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .bind(todoId, s.toISOString(), e.toISOString(), actual, blocker, ts)
    .run();
  return json(await db.prepare('SELECT * FROM run_logs WHERE id = ?').bind(res.meta.last_row_id).first(), 201);
}

// ---------- 회고 ----------
async function retroSummary(db, url, today) {
  const raw = url.searchParams.get('plan_id');
  let planId = null;
  if (raw) {
    planId = idParam(raw, 'plan_id');
    await getPlan(db, planId);
  }
  const filter = planId === null ? '' : ' AND plan_id = ?';
  const fargs = planId === null ? [] : [planId];
  const todos = await rows(
    db
      .prepare(`SELECT id, status, due_date, estimated_minutes FROM todos WHERE deleted_at IS NULL${filter} ORDER BY id ASC`)
      .bind(...fargs)
  );
  const logs = await rows(
    db
      .prepare(
        `SELECT l.id, l.todo_id, l.actual_minutes, l.blocker FROM run_logs l JOIN todos t ON t.id = l.todo_id
         WHERE t.deleted_at IS NULL${filter.replace('plan_id', 't.plan_id')} ORDER BY l.id ASC`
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

async function createRetro(db, request, ts) {
  const b = await readBody(request);
  const planId = idParam(b.plan_id, 'plan_id');
  const improvement = str(b.improvement, 'improvement', LIMITS.long);
  await getPlan(db, planId);
  const res = await db
    .prepare('INSERT INTO retros (plan_id, improvement, created_at) VALUES (?, ?, ?)')
    .bind(planId, improvement, ts)
    .run();
  const r = await db.prepare('SELECT * FROM retros WHERE id = ?').bind(res.meta.last_row_id).first();
  return json({ ...r, applied_plans: [] }, 201);
}

async function listRetros(db, url) {
  const raw = url.searchParams.get('plan_id');
  const stmt = raw
    ? db.prepare('SELECT * FROM retros WHERE plan_id = ? ORDER BY id DESC').bind(idParam(raw, 'plan_id'))
    : db.prepare('SELECT * FROM retros ORDER BY id DESC');
  const retros = await rows(stmt);
  const applied = await rows(
    db.prepare('SELECT id, title, applied_retro_id FROM plans WHERE applied_retro_id IS NOT NULL ORDER BY id ASC')
  );
  return json({
    items: retros.map((r) => ({
      ...r,
      applied_plans: applied.filter((p) => p.applied_retro_id === r.id).map(({ id, title }) => ({ id, title })),
    })),
  });
}

// ---------- 내보내기 ----------
async function exportAll(db, now, today) {
  const tables = ['plans', 'plan_revisions', 'todos', 'completions', 'run_logs', 'retros'];
  const out = { schema_version: SCHEMA_VERSION, exported_at: now.toISOString() };
  for (const t of tables) {
    // 테이블 이름은 고정 목록에서만 사용
    const items = await rows(db.prepare(`SELECT * FROM ${t} ORDER BY id ASC`));
    out[t] = t === 'todos' ? items.map(todoOut) : items;
  }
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

  if (path === '/api/health') {
    if (m !== 'GET') throw methodNotAllowed();
    return json({ ok: true, today });
  }
  if (path === '/api/plans') {
    if (m === 'GET') return listPlans(db);
    if (m === 'POST') return createPlan(db, request, ts);
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/plans\/([^/]+)$/))) {
    if (m === 'PUT') return updatePlan(db, request, idParam(mm[1]), ts);
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/plans\/([^/]+)\/revisions$/))) {
    if (m === 'GET') return listRevisions(db, idParam(mm[1]));
    throw methodNotAllowed();
  }
  if (path === '/api/todos') {
    if (m === 'GET') return listTodos(db, url, today);
    if (m === 'POST') return createTodo(db, request, ts);
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/todos\/([^/]+)$/))) {
    if (m === 'PUT') return updateTodo(db, request, idParam(mm[1]), ts);
    if (m === 'DELETE') return deleteTodo(db, idParam(mm[1]), ts);
    throw methodNotAllowed();
  }
  if ((mm = path.match(/^\/api\/todos\/([^/]+)\/(complete|reopen)$/))) {
    if (m !== 'POST') throw methodNotAllowed();
    const id = idParam(mm[1]);
    return mm[2] === 'complete' ? completeTodo(db, request, id, ts) : reopenTodo(db, id, ts);
  }
  if (path === '/api/run-logs') {
    if (m === 'GET') return listRunLogs(db, url);
    if (m === 'POST') return createRunLog(db, request, ts);
    throw methodNotAllowed();
  }
  if (path === '/api/retro') {
    if (m === 'GET') return retroSummary(db, url, today);
    throw methodNotAllowed();
  }
  if (path === '/api/retros') {
    if (m === 'GET') return listRetros(db, url);
    if (m === 'POST') return createRetro(db, request, ts);
    throw methodNotAllowed();
  }
  if (path === '/api/export') {
    if (m === 'GET') return exportAll(db, now, today);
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
      // 내부 오류 상세는 숨김
      console.error('internal error', err && err.message);
      res = json({ error: 'internal_error', message: '서버 내부 오류가 발생했습니다.' }, 500);
    }
  }
  return withCors(res, origin);
}
