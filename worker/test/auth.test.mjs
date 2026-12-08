// 과제 7 테스트: 가입·로그인·세션·사용자별 접근 제어·5일 관찰·내보내기·계정 삭제
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { handle, avg1 } from '../src/app.js';
import { createD1 } from './d1-shim.mjs';

const BASE = 'https://api.test';
const ORIGIN = 'https://jaeminlee93.github.io';
const PW = 'correct-horse-9';
let db;
let nowValue;
const now = () => new Date(nowValue);

async function call(method, path, { body, token, headers = {} } = {}) {
  const init = { method, headers: { origin: ORIGIN, ...headers } };
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await handle(new Request(BASE + path, init), db, now);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, data: text ? JSON.parse(text) : null };
}

async function signup(email, password = PW) {
  const r = await call('POST', '/api/auth/signup', { body: { email, password } });
  assert.equal(r.status, 201, r.text);
  return { ...r.data.user, token: r.data.token };
}
const login = (email, password = PW) => call('POST', '/api/auth/login', { body: { email, password } });

const UNAUTH = { error: 'unauthorized', message: '로그인이 필요합니다.' };
const BAD_LOGIN = { error: 'invalid_credentials', message: '이메일 또는 비밀번호가 올바르지 않습니다.' };
const TABLES = ['users', 'sessions', 'plans', 'plan_revisions', 'todos', 'completions', 'run_logs', 'retros', 'observations', 'rule_changes'];
const OWNED = ['plans', 'todos', 'completions', 'run_logs', 'retros', 'observations', 'rule_changes'];

const count = (sql, ...a) => db.raw.prepare(sql).get(...a).n;
function countsFor(uid) {
  const out = {};
  for (const t of OWNED) out[t] = count(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`, uid);
  out.plan_revisions = count('SELECT COUNT(*) AS n FROM plan_revisions r JOIN plans p ON p.id = r.plan_id WHERE p.user_id = ?', uid);
  out.sessions = count('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', uid);
  out.users = count('SELECT COUNT(*) AS n FROM users WHERE id = ?', uid);
  return out;
}
const snapshot = () => Object.fromEntries(TABLES.map((t) => [t, db.raw.prepare(`SELECT * FROM ${t} ORDER BY id`).all().map((r) => ({ ...r }))]));

// 한 사용자에게 모든 종류의 데이터를 만듦
async function seed(u, label) {
  const t = u.token;
  const plan = (await call('POST', '/api/plans', {
    token: t,
    body: { title: `${label} 계획`, period_start: '2026-12-01', period_end: '2026-12-31', priority: 1, success_criteria: '기준', estimated_minutes: 60 },
  })).data;
  await call('PUT', `/api/plans/${plan.id}`, { token: t, body: { title: `${label} 계획 수정` } });
  const todo = (await call('POST', '/api/todos', { token: t, body: { plan_id: plan.id, title: `${label} 할 일`, priority: 2, tags: [label], estimated_minutes: 30 } })).data;
  const todo2 = (await call('POST', '/api/todos', { token: t, body: { plan_id: plan.id, title: `${label} 할 일 2`, priority: 2, tags: [], estimated_minutes: 10 } })).data;
  await call('POST', `/api/todos/${todo.id}/complete`, { token: t, headers: { 'idempotency-key': `${label}-k1` } });
  const log = (await call('POST', '/api/run-logs', {
    token: t, body: { todo_id: todo.id, started_at: '2026-12-07T01:00:00Z', ended_at: '2026-12-07T01:30:00Z', blocker: '막힘' },
  })).data;
  const retro = (await call('POST', '/api/retros', { token: t, body: { plan_id: plan.id, improvement: `${label} 개선` } })).data;
  await call('POST', '/api/observations/today', { token: t, body: { rule_phase: 'before', note: label } });
  await call('POST', '/api/rule-changes', { token: t, body: { before_rule: '전', after_rule: '후', reason: label } });
  for (const x of [plan, todo, todo2, log, retro]) assert.ok(x && x.id, label);
  return { plan, todo, todo2, log, retro };
}

beforeEach(() => {
  db = createD1();
  nowValue = '2026-12-07T03:00:00.000Z'; // KST 12-07 12:00
});

describe('가입·로그인·로그아웃', () => {
  test('가입하면 토큰 발급, /api/me 확인, 로그인·로그아웃', async () => {
    const r = await call('POST', '/api/auth/signup', { body: { email: '  Alice@Example.COM ', password: PW } });
    assert.equal(r.status, 201);
    assert.equal(r.data.user.email, 'alice@example.com');
    assert.match(r.data.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(r.data.expires_at, '2026-12-07T15:00:00.000Z'); // 12시간
    assert.doesNotMatch(r.text, /password|pbkdf2/i);
    const me = await call('GET', '/api/me', { token: r.data.token });
    assert.equal(me.status, 200);
    assert.deepEqual(me.data, { id: r.data.user.id, email: 'alice@example.com', created_at: '2026-12-07T03:00:00.000Z' });

    const l = await login('ALICE@example.com');
    assert.equal(l.status, 200);
    assert.notEqual(l.data.token, r.data.token);
    // DB에는 토큰 원문이 없고 SHA-256 해시(64자 hex)만 있음
    const rows = db.raw.prepare('SELECT token_hash FROM sessions').all();
    assert.equal(rows.length, 2);
    for (const s of rows) {
      assert.match(s.token_hash, /^[0-9a-f]{64}$/);
      assert.notEqual(s.token_hash, l.data.token);
    }

    const out = await call('POST', '/api/auth/logout', { token: l.data.token });
    assert.equal(out.status, 200);
    // 로그아웃한 토큰으로 같은 요청 → 401
    const again = await call('GET', '/api/me', { token: l.data.token });
    assert.equal(again.status, 401);
    assert.deepEqual(again.data, UNAUTH);
    assert.equal((await call('POST', '/api/auth/logout', { token: l.data.token })).status, 401);
    // 다른 세션은 그대로
    assert.equal((await call('GET', '/api/me', { token: r.data.token })).status, 200);
  });

  test('같은 이메일 재가입 → 409 (대소문자·공백 무시)', async () => {
    await signup('dup@example.com');
    const r = await call('POST', '/api/auth/signup', { body: { email: ' DUP@example.com', password: 'another-pass-1' } });
    assert.equal(r.status, 409);
    assert.deepEqual(r.data, { error: 'email_taken', message: '이미 가입된 이메일입니다.' });
    assert.equal(count('SELECT COUNT(*) AS n FROM users'), 1);
  });

  test('없는 이메일과 틀린 비밀번호는 같은 상태 코드·같은 메시지', async () => {
    await signup('bob@example.com');
    const unknown = await login('nobody@example.com');
    const wrong = await login('bob@example.com', 'wrong-password');
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.deepEqual(unknown.data, BAD_LOGIN);
    assert.deepEqual(wrong.data, BAD_LOGIN);
    assert.equal(unknown.text, wrong.text);
    assert.equal(count('SELECT COUNT(*) AS n FROM sessions'), 1); // 가입 때 1개뿐
  });

  test('입력 검사: 이메일 형식, 비밀번호 8~128자', async () => {
    for (const body of [
      { email: 'no-at-sign', password: PW },
      { email: 'a@b', password: PW },
      { email: 'x@example.com', password: 'short' },
      { email: 'x@example.com', password: 'x'.repeat(129) },
      { email: 'x@example.com' },
      { password: PW },
    ]) {
      const r = await call('POST', '/api/auth/signup', { body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.data.message, /[가-힣]/);
    }
    assert.equal(count('SELECT COUNT(*) AS n FROM users'), 0);
    assert.equal((await call('POST', '/api/auth/signup', { body: { email: 'x@example.com', password: 'x'.repeat(128) } })).status, 201);
  });
});

describe('비밀번호 저장', () => {
  test('pbkdf2_sha256$100000$salt$hash 형식, 평문 없음, 같은 비밀번호도 해시가 다름', async () => {
    await signup('a@example.com', 'same-password-1');
    await signup('b@example.com', 'same-password-1');
    const rows = db.raw.prepare('SELECT password_hash FROM users ORDER BY id').all();
    const re = /^pbkdf2_sha256\$100000\$([A-Za-z0-9+/]{22}==)\$([A-Za-z0-9+/]{43}=)$/;
    for (const r of rows) {
      assert.match(r.password_hash, re);
      assert.ok(!r.password_hash.includes('same-password-1'));
    }
    assert.notEqual(rows[0].password_hash, rows[1].password_hash);
    assert.notEqual(re.exec(rows[0].password_hash)[1], re.exec(rows[1].password_hash)[1]); // 소금이 다름
    // DB 어디에도 평문 비밀번호 없음
    const dump = JSON.stringify(snapshot());
    assert.ok(!dump.includes('same-password-1'));
  });
});

describe('세션 필수', () => {
  test('토큰 없음·형식 오류·가짜 토큰·URL 토큰 → 401', async () => {
    const u = await signup('a@example.com');
    const paths = [
      ['GET', '/api/me'], ['DELETE', '/api/me'], ['POST', '/api/auth/logout'], ['POST', '/api/auth/password'],
      ['GET', '/api/plans'], ['POST', '/api/plans'], ['PUT', '/api/plans/1'], ['GET', '/api/plans/1/revisions'],
      ['GET', '/api/todos'], ['POST', '/api/todos'], ['PUT', '/api/todos/1'], ['DELETE', '/api/todos/1'],
      ['POST', '/api/todos/1/complete'], ['POST', '/api/todos/1/reopen'], ['GET', '/api/run-logs'], ['POST', '/api/run-logs'],
      ['GET', '/api/retro'], ['GET', '/api/retros'], ['POST', '/api/retros'], ['GET', '/api/export'],
      ['GET', '/api/observations'], ['POST', '/api/observations'], ['POST', '/api/observations/today'],
      ['DELETE', '/api/observations/2026-12-07'], ['GET', '/api/rule-changes'], ['POST', '/api/rule-changes'], ['GET', '/api/nope'],
    ];
    for (const [m, p] of paths) {
      const r = await call(m, p, { body: m === 'GET' ? undefined : {} });
      assert.equal(r.status, 401, `${m} ${p}`);
      assert.deepEqual(r.data, UNAUTH);
    }
    const bads = [
      { authorization: u.token },
      { authorization: `Basic ${u.token}` },
      { authorization: 'Bearer ' + 'A'.repeat(43) },
      { authorization: `Bearer ${u.token}x` },
      { cookie: `token=${u.token}` },
    ];
    for (const headers of bads) assert.equal((await call('GET', '/api/me', { headers })).status, 401, JSON.stringify(headers));
    assert.equal((await call('GET', `/api/me?token=${u.token}`)).status, 401);
    // 공개 경로는 토큰 없이 됨
    assert.equal((await call('GET', '/api/health')).status, 200);
  });

  test('만료된 세션 → 401 (12시간)', async () => {
    const u = await signup('a@example.com'); // 03:00 발급 → 15:00 만료
    nowValue = '2026-12-07T14:59:59.000Z';
    assert.equal((await call('GET', '/api/me', { token: u.token })).status, 200);
    nowValue = '2026-12-07T15:00:00.000Z';
    const r = await call('GET', '/api/plans', { token: u.token });
    assert.equal(r.status, 401);
    assert.deepEqual(r.data, UNAUTH);
  });

  test('비밀번호 변경 → 모든 기존 세션 폐기, 새 토큰만 유효', async () => {
    const u = await signup('a@example.com');
    const other = (await login('a@example.com')).data.token;
    // 현재 비밀번호가 틀리면 403, 아무것도 안 바뀜
    const before = snapshot();
    const wrong = await call('POST', '/api/auth/password', { token: u.token, body: { current_password: 'nope-nope-1', new_password: 'new-password-1' } });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.data.error, 'wrong_password');
    assert.deepEqual(snapshot(), before);
    assert.equal((await call('POST', '/api/auth/password', { token: u.token, body: { current_password: PW, new_password: 'short' } })).status, 400);

    nowValue = '2026-12-07T04:00:00.000Z';
    const r = await call('POST', '/api/auth/password', { token: u.token, body: { current_password: PW, new_password: 'new-password-1' } });
    assert.equal(r.status, 200);
    assert.match(r.data.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await call('GET', '/api/me', { token: u.token })).status, 401);
    assert.equal((await call('GET', '/api/me', { token: other })).status, 401);
    assert.equal((await call('GET', '/api/me', { token: r.data.token })).status, 200);
    assert.equal(count('SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL'), 1);
    assert.equal(db.raw.prepare('SELECT password_changed_at AS t FROM users').get().t, '2026-12-07T04:00:00.000Z');
    assert.equal((await login('a@example.com')).status, 401);
    assert.equal((await login('a@example.com', 'new-password-1')).status, 200);
  });
});

describe('사용자별 접근 제어 (A ↔ B 양방향)', () => {
  for (const [ownerName, intruderName] of [['A', 'B'], ['B', 'A']]) {
    test(`${intruderName}가 ${ownerName}의 id로 읽기·수정·삭제·완료·재개 → 404, ${ownerName}의 행은 그대로`, async () => {
      const users = { A: await signup('a@example.com'), B: await signup('b@example.com') };
      const data = { A: await seed(users.A, 'A'), B: await seed(users.B, 'B') };
      const owner = users[ownerName];
      const t = users[intruderName].token;
      const o = data[ownerName];
      const mine = data[intruderName];
      const before = snapshot();
      const ownerCounts = countsFor(owner.id);

      const attempts = [
        ['PUT', `/api/plans/${o.plan.id}`, { title: '탈취' }],
        ['GET', `/api/plans/${o.plan.id}/revisions`],
        ['PUT', `/api/todos/${o.todo.id}`, { title: '탈취' }],
        ['DELETE', `/api/todos/${o.todo2.id}`],
        ['POST', `/api/todos/${o.todo2.id}/complete`, undefined, { 'idempotency-key': 'steal-1' }],
        ['POST', `/api/todos/${o.todo.id}/reopen`],
        ['POST', '/api/run-logs', { todo_id: o.todo.id, started_at: '2026-12-07T01:00:00Z', ended_at: '2026-12-07T02:00:00Z' }],
        ['GET', `/api/retro?plan_id=${o.plan.id}`],
        ['POST', '/api/retros', { plan_id: o.plan.id, improvement: '탈취' }],
        // 교차 참조: 남의 계획에 할 일, 남의 개선점을 내 계획에 반영
        ['POST', '/api/todos', { plan_id: o.plan.id, title: '끼워 넣기', priority: 1, tags: [], estimated_minutes: 0 }],
        ['POST', '/api/plans', { title: 'x', period_start: '2026-12-01', period_end: '2026-12-02', priority: 1, success_criteria: 'x', estimated_minutes: 0, applied_retro_id: o.retro.id }],
        ['PUT', `/api/plans/${mine.plan.id}`, { applied_retro_id: o.retro.id }],
      ];
      for (const [m, p, body, headers] of attempts) {
        const r = await call(m, p, { token: t, body, headers });
        assert.equal(r.status, 404, `${m} ${p} → ${r.status} ${r.text}`);
        assert.equal(r.data.error, 'not_found');
      }
      // 남의 run-log·retro는 목록 필터로도 안 보임
      assert.deepEqual((await call('GET', `/api/run-logs?todo_id=${o.todo.id}`, { token: t })).data.items, []);
      assert.deepEqual((await call('GET', `/api/retros?plan_id=${o.plan.id}`, { token: t })).data.items, []);
      assert.deepEqual((await call('GET', `/api/todos?plan_id=${o.plan.id}`, { token: t })).data.items, []);
      // 거부된 요청은 DB를 하나도 바꾸지 않음
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(countsFor(owner.id), ownerCounts);
    });
  }

  test('목록에는 내 행만 나옴', async () => {
    const A = await signup('a@example.com');
    const B = await signup('b@example.com');
    const a = await seed(A, 'A');
    const b = await seed(B, 'B');
    for (const [u, d, other] of [[A, a, b], [B, b, a]]) {
      const ids = async (p) => (await call('GET', p, { token: u.token })).data.items.map((x) => x.id);
      assert.deepEqual(await ids('/api/plans'), [d.plan.id]);
      assert.deepEqual(await ids('/api/todos'), [d.todo.id, d.todo2.id]);
      assert.deepEqual(await ids('/api/run-logs'), [d.log.id]);
      assert.deepEqual(await ids('/api/retros'), [d.retro.id]);
      assert.equal((await ids('/api/observations')).length, 1);
      assert.equal((await ids('/api/rule-changes')).length, 1);
      const all = (await call('GET', '/api/retro', { token: u.token })).data;
      assert.deepEqual(all.evidence.todo_count, [d.todo.id, d.todo2.id]);
      assert.ok(!all.evidence.todo_count.includes(other.todo.id));
      assert.deepEqual(all.evidence.actual_minutes, [d.log.id]);
    }
  });

  test('body·header·query의 user_id는 무시하고 세션 사용자로 저장', async () => {
    const A = await signup('a@example.com');
    const B = await signup('b@example.com');
    const a = await seed(A, 'A');
    const spoof = { 'x-user-id': String(A.id), 'x-owner-id': String(A.id) };
    const p = await call('POST', `/api/plans?user_id=${A.id}`, {
      token: B.token, headers: spoof,
      body: { user_id: A.id, owner: A.id, title: '위장', period_start: '2026-12-01', period_end: '2026-12-02', priority: 1, success_criteria: 'x', estimated_minutes: 0 },
    });
    assert.equal(p.status, 201);
    assert.equal(p.data.user_id, B.id);
    const t = await call('POST', '/api/todos', { token: B.token, headers: spoof, body: { user_id: A.id, plan_id: p.data.id, title: 't', priority: 1 } });
    assert.equal(t.data.user_id, B.id);
    // 수정 본문의 user_id도 무시
    await call('PUT', `/api/plans/${p.data.id}`, { token: B.token, body: { user_id: A.id, title: '바뀜' } });
    assert.equal(db.raw.prepare('SELECT user_id FROM plans WHERE id = ?').get(p.data.id).user_id, B.id);
    // 남의 id를 쿼리로 넣어도 내 목록만
    const list = await call('GET', `/api/plans?user_id=${A.id}`, { token: B.token, headers: spoof });
    assert.deepEqual(list.data.items.map((x) => x.id), [p.data.id]);
    assert.ok(!list.data.items.some((x) => x.id === a.plan.id));
  });

  test('기존(주인 없는) 행은 누구에게도 안 보이고, 운영자 SQL로만 주인 지정', async () => {
    db = createD1({
      beforeAuth: (raw) => {
        const ts = '2026-12-05T00:00:00.000Z';
        raw.exec(`
          INSERT INTO plans (title, period_start, period_end, priority, success_criteria, estimated_minutes, created_at, updated_at)
            VALUES ('옛 계획', '2026-12-01', '2026-12-31', 1, '', 0, '${ts}', '${ts}');
          INSERT INTO plan_revisions (plan_id, revision_no, title, period_start, period_end, priority, success_criteria, estimated_minutes, revised_at)
            VALUES (1, 1, '옛 계획', '2026-12-01', '2026-12-31', 1, '', 0, '${ts}');
          INSERT INTO todos (plan_id, title, priority, created_at, updated_at, status) VALUES (1, '옛 할 일', 1, '${ts}', '${ts}', 'done');
          INSERT INTO completions (todo_id, idempotency_key, completed_at) VALUES (1, 'old', '${ts}');
          INSERT INTO run_logs (todo_id, started_at, ended_at, actual_minutes, created_at) VALUES (1, '${ts}', '${ts}', 0, '${ts}');
          INSERT INTO retros (plan_id, improvement, created_at) VALUES (1, '옛 개선점', '${ts}');`);
      },
    });
    // 마이그레이션 뒤에도 기존 행은 그대로, user_id만 NULL
    for (const t of ['plans', 'todos', 'completions', 'run_logs', 'retros']) {
      assert.equal(count(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IS NULL`), 1, t);
    }
    const u = await signup('me@example.com');
    const g = async (p) => (await call('GET', p, { token: u.token })).data;
    assert.deepEqual((await g('/api/plans')).items, []);
    assert.deepEqual((await g('/api/todos')).items, []);
    assert.deepEqual((await g('/api/run-logs')).items, []);
    assert.deepEqual((await g('/api/retros')).items, []);
    assert.equal((await g('/api/retro')).metrics.todo_count, 0);
    assert.equal((await call('PUT', '/api/plans/1', { token: u.token, body: { title: 'x' } })).status, 404);
    assert.equal((await call('POST', '/api/todos/1/reopen', { token: u.token })).status, 404);
    assert.equal((await g('/api/export')).plans.length, 0);

    // claim-legacy.sql.example 의 :USER_ID를 바꿔 실행하면 내 것이 됨
    const sqlPath = fileURLToPath(new URL('../scripts/claim-legacy.sql.example', import.meta.url));
    db.raw.exec(readFileSync(sqlPath, 'utf8').replaceAll(':USER_ID', String(u.id)));
    assert.deepEqual((await g('/api/plans')).items.map((p) => p.title), ['옛 계획']);
    assert.equal((await g('/api/retro')).metrics.done_count, 1);
    assert.equal((await g('/api/plans/1/revisions')).items.length, 1);
  });
});

describe('5일 관찰', () => {
  async function doneAt(u, planId, title, iso, { remove = false, reopen = false } = {}) {
    const t = (await call('POST', '/api/todos', { token: u.token, body: { plan_id: planId, title, priority: 2 } })).data;
    const keep = nowValue;
    nowValue = iso; // 완료 시각에 맞춰 다시 로그인 (세션 12시간)
    const tok = (await login(u.email)).data.token;
    const c = await call('POST', `/api/todos/${t.id}/complete`, { token: tok, headers: { 'idempotency-key': `k-${t.id}` } });
    assert.equal(c.status, 201, c.text);
    nowValue = keep;
    if (remove) await call('DELETE', `/api/todos/${t.id}`, { token: u.token });
    if (reopen) await call('POST', `/api/todos/${t.id}/reopen`, { token: u.token });
    return t;
  }

  test('값은 KST 날짜별 완료 수로 서버가 계산, 같은 날 다시 기록하면 덮어씀', async () => {
    const A = await signup('a@example.com');
    const B = await signup('b@example.com');
    const pa = (await call('POST', '/api/plans', { token: A.token, body: { title: 'p', period_start: '2026-12-01', period_end: '2026-12-31', priority: 1, success_criteria: 'x', estimated_minutes: 0 } })).data;
    const pb = (await call('POST', '/api/plans', { token: B.token, body: { title: 'p', period_start: '2026-12-01', period_end: '2026-12-31', priority: 1, success_criteria: 'x', estimated_minutes: 0 } })).data;
    await doneAt(A, pa.id, 't1', '2026-12-07T14:59:59.000Z'); // KST 12-07 23:59
    await doneAt(A, pa.id, 't2', '2026-12-07T15:00:00.000Z'); // KST 12-08 00:00
    await doneAt(A, pa.id, 't3', '2026-12-08T02:00:00.000Z'); // KST 12-08 11:00
    await doneAt(A, pa.id, 't4', '2026-12-08T02:10:00.000Z', { remove: true }); // 삭제 → 제외
    await doneAt(A, pa.id, 't5', '2026-12-08T02:20:00.000Z', { reopen: true }); // 완료 취소 → 제외
    await doneAt(B, pb.id, 'b1', '2026-12-08T02:30:00.000Z'); // 남의 완료 → 제외

    nowValue = '2026-12-08T03:00:00.000Z'; // KST 12-08 12:00
    A.token = (await login('a@example.com')).data.token;
    const r1 = await call('POST', '/api/observations/today', { token: A.token, body: { rule_phase: 'before', note: '첫 기록', value: 99 } });
    assert.equal(r1.status, 201);
    assert.equal(r1.data.created, true);
    assert.equal(r1.data.item.obs_date, '2026-12-08');
    assert.equal(r1.data.item.value, 2); // t2, t3 (보낸 value 99는 무시)
    assert.equal(r1.data.item.user_id, A.id);

    const past = await call('POST', '/api/observations', { token: A.token, body: { obs_date: '2026-12-07', rule_phase: 'before', value: 50 } });
    assert.equal(past.status, 201);
    assert.equal(past.data.item.value, 1); // t1

    // 같은 날 다시 기록 → 행 1개 유지, 값·규칙 단계·메모 갱신
    await doneAt(A, pa.id, 't6', '2026-12-08T02:50:00.000Z');
    const r2 = await call('POST', '/api/observations/today', { token: A.token, body: { rule_phase: 'after' } });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.created, false);
    assert.equal(r2.data.item.id, r1.data.item.id);
    assert.equal(r2.data.item.value, 3);
    assert.equal(r2.data.item.rule_phase, 'after');
    assert.equal(r2.data.item.note, null);
    assert.equal(count('SELECT COUNT(*) AS n FROM observations WHERE user_id = ?', A.id), 2);

    // 범위·형식 검사
    const bad = async (body) => (await call('POST', '/api/observations', { token: A.token, body })).status;
    assert.equal(await bad({ obs_date: '2026-12-09', rule_phase: 'before' }), 400); // 미래
    assert.equal(await bad({ obs_date: '2026-12-01', rule_phase: 'before' }), 400); // 7일 넘음
    assert.equal(await bad({ obs_date: '2026-12-02', rule_phase: 'before' }), 201); // 오늘 포함 7일째
    assert.equal(await bad({ obs_date: '2026-12-07', rule_phase: 'middle' }), 400);
    assert.equal(await bad({ obs_date: '12/07', rule_phase: 'before' }), 400);
    assert.equal((await call('POST', '/api/observations/today', { token: A.token, body: { rule_phase: 'after', note: 'x'.repeat(201) } })).status, 400);

    // B에게는 A의 기록이 안 보이고, A의 날짜를 지울 수 없음
    nowValue = '2026-12-08T03:00:00.000Z';
    B.token = (await login('b@example.com')).data.token;
    assert.deepEqual((await call('GET', '/api/observations', { token: B.token })).data.items, []);
    assert.equal((await call('DELETE', '/api/observations/2026-12-08', { token: B.token })).status, 404);
    assert.equal(count('SELECT COUNT(*) AS n FROM observations WHERE user_id = ?', A.id), 3);
    // 내 기록 삭제
    assert.equal((await call('DELETE', '/api/observations/2026-12-02', { token: A.token })).status, 200);
    assert.equal((await call('DELETE', '/api/observations/2026-12-02', { token: A.token })).status, 404);
  });

  test('요약: 합계·평균·변경 전/후, 날짜 오름차순, 규칙 문구', async () => {
    const A = await signup('a@example.com');
    const ins = db.raw.prepare(
      "INSERT INTO observations (user_id, obs_date, value, rule_phase, note, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, 'x', 'x')"
    );
    // 결측일(12-05)은 0으로 채우지 않음
    for (const [d, v, ph] of [['2026-12-06', 2, 'before'], ['2026-12-03', 1, 'before'], ['2026-12-04', 2, 'before'], ['2026-12-07', 0, 'after'], ['2026-12-08', 1, 'after']]) {
      ins.run(A.id, d, v, ph);
    }
    const r = (await call('GET', '/api/observations', { token: A.token })).data;
    assert.deepEqual(r.items.map((o) => o.obs_date), ['2026-12-03', '2026-12-04', '2026-12-06', '2026-12-07', '2026-12-08']);
    assert.deepEqual(r.summary, {
      days: 5, sum: 6, average: 1.2,
      before: { days: 3, sum: 5, average: 1.7 }, // 1.666… → 1.7
      after: { days: 2, sum: 1, average: 0.5 },
    });
    assert.deepEqual(r.rules, {
      metric: '하루 완료한 할 일 수',
      unit: '개',
      timezone: 'Asia/Seoul',
      week_start: '월요일',
      missing: '기록하지 않은 날은 0으로 채우지 않고 결측으로 두며 평균에서 뺀다',
      duplicate: '같은 날 다시 기록하면 덮어쓴다. 같은 할 일은 하루 1번만 센다',
      outlier: '값은 0 이상 정수만. 범위 밖 값은 저장하지 않는다',
      rounding: '평균은 소수 첫째 자리에서 반올림',
    });
    // 기록이 없으면 평균은 null
    const B = await signup('b@example.com');
    const e = (await call('GET', '/api/observations', { token: B.token })).data.summary;
    assert.deepEqual(e, { days: 0, sum: 0, average: null, before: { days: 0, sum: 0, average: null }, after: { days: 0, sum: 0, average: null } });
    // DB도 음수 값을 거부
    assert.throws(() => ins.run(A.id, '2026-12-01', -1, 'before'));
  });

  test('평균 반올림은 half-up (소수 첫째 자리)', () => {
    assert.equal(avg1(1, 4), 0.3); // 0.25
    assert.equal(avg1(3, 4), 0.8); // 0.75
    assert.equal(avg1(5, 3), 1.7);
    assert.equal(avg1(4, 3), 1.3);
    assert.equal(avg1(7, 2), 3.5);
    assert.equal(avg1(0, 5), 0);
    assert.equal(avg1(0, 0), null);
  });

  test('규칙 변경 기록: 저장·목록, 남에게 안 보임', async () => {
    const A = await signup('a@example.com');
    const B = await signup('b@example.com');
    const r = await call('POST', '/api/rule-changes', { token: A.token, body: { before_rule: '할 일 아무 때나', after_rule: '아침에 3개 먼저', reason: '오후에 밀림' } });
    assert.equal(r.status, 201);
    assert.equal(r.data.changed_at, '2026-12-07T03:00:00.000Z');
    assert.equal((await call('POST', '/api/rule-changes', { token: A.token, body: { before_rule: '', after_rule: 'x', reason: 'y' } })).status, 400);
    assert.equal((await call('GET', '/api/rule-changes', { token: A.token })).data.items.length, 1);
    assert.deepEqual((await call('GET', '/api/rule-changes', { token: B.token })).data.items, []);
  });
});

describe('계정 삭제·내보내기', () => {
  test('계정 삭제: 내 행만 모두 지우고 남의 행은 그대로', async () => {
    const A = await signup('a@example.com');
    const B = await signup('b@example.com');
    await seed(A, 'A');
    await seed(B, 'B');
    const bBefore = countsFor(B.id);
    const aBefore = countsFor(A.id);
    for (const [k, v] of Object.entries(aBefore)) assert.ok(v > 0, k);

    const before = snapshot();
    const wrong = await call('DELETE', '/api/me', { token: A.token, body: { password: 'wrong-password' } });
    assert.equal(wrong.status, 403);
    assert.deepEqual(snapshot(), before);
    assert.equal((await call('DELETE', '/api/me', { token: A.token, body: {} })).status, 400);

    const r = await call('DELETE', '/api/me', { token: A.token, body: { password: PW } });
    assert.equal(r.status, 200);
    for (const [k, v] of Object.entries(countsFor(A.id))) assert.equal(v, 0, k);
    assert.deepEqual(countsFor(B.id), bBefore);
    assert.equal((await call('GET', '/api/me', { token: A.token })).status, 401);
    assert.deepEqual((await login('a@example.com')).data, BAD_LOGIN);
    // 같은 이메일로 다시 가입 가능, 예전 데이터는 없음
    const A2 = await signup('a@example.com');
    assert.deepEqual((await call('GET', '/api/plans', { token: A2.token })).data.items, []);
  });

  test('내보내기: 내 행만, 비밀번호 해시·세션 없음', async () => {
    const A = await signup('a@example.com');
    const B = await signup('b@example.com');
    const a = await seed(A, 'A');
    await seed(B, 'B');
    const r = await call('GET', '/api/export', { token: A.token });
    assert.equal(r.status, 200);
    assert.equal(r.data.schema_version, 'pds-schema-v2');
    assert.equal(r.data.schema_revision, 2);
    assert.deepEqual(r.data.user, { id: A.id, email: 'a@example.com', created_at: '2026-12-07T03:00:00.000Z' });
    assert.deepEqual(r.data.plans.map((p) => p.id), [a.plan.id]);
    assert.deepEqual(r.data.todos.map((t) => t.id), [a.todo.id, a.todo2.id]);
    assert.equal(r.data.plan_revisions.length, 2);
    for (const k of ['plans', 'todos', 'completions', 'run_logs', 'retros', 'observations', 'rule_changes']) {
      assert.ok(r.data[k].length >= 1, k);
      for (const row of r.data[k]) assert.equal(row.user_id, A.id, k);
    }
    assert.ok(!('sessions' in r.data));
    assert.ok(!('users' in r.data));
    assert.doesNotMatch(r.text, /pbkdf2|password|token_hash|b@example\.com|B 계획/);
  });
});
