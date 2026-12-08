// API 통합 테스트 (node:test + node:sqlite D1 흉내)
// 과제 7부터 모든 데이터 요청은 로그인한 세션으로 보냄 (beforeEach에서 가입)
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/app.js';
import { createD1 } from './d1-shim.mjs';

const BASE = 'https://api.test';
const ORIGIN = 'https://jaeminlee93.github.io';
let db;
let nowValue;
let token;
const now = () => new Date(nowValue);

async function call(method, path, body, headers = {}) {
  const init = { method, headers: { origin: ORIGIN, authorization: `Bearer ${token}`, ...headers } };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await handle(new Request(BASE + path, init), db, now);
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
}

const planBody = (o = {}) => ({
  title: '자격증 공부',
  period_start: '2026-12-01',
  period_end: '2026-12-31',
  priority: 1,
  success_criteria: '모의고사 80점',
  estimated_minutes: 600,
  ...o,
});

async function mkPlan(o) {
  const r = await call('POST', '/api/plans', planBody(o));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}
async function mkTodo(plan_id, o = {}) {
  const r = await call('POST', '/api/todos', { plan_id, title: '할 일', priority: 2, tags: [], estimated_minutes: 30, ...o });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}
const retro = async (plan_id) => (await call('GET', `/api/retro${plan_id ? `?plan_id=${plan_id}` : ''}`)).data;
const ids = (r) => r.data.items.map((x) => x.id);

beforeEach(async () => {
  db = createD1();
  nowValue = '2026-12-07T03:00:00.000Z'; // KST 12-07 12:00
  token = null;
  // 세션은 12시간. 이 파일의 테스트 시각(12-07 03:00 ~ 12-08 00:00)을 모두 덮도록 12-07 12:01에 가입
  nowValue = '2026-12-07T12:01:00.000Z';
  const r = await call('POST', '/api/auth/signup', { email: 'tester@example.com', password: 'password-1234' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  token = r.data.token;
  nowValue = '2026-12-07T03:00:00.000Z';
});

describe('health', () => {
  test('today는 KST 기준', async () => {
    nowValue = '2026-12-07T16:30:00.000Z';
    const r = await call('GET', '/api/health');
    assert.deepEqual(r.data, { ok: true, today: '2026-12-08' });
  });
});

describe('계획·수정 이력', () => {
  test('생성 시 revision 1 저장', async () => {
    const p = await mkPlan();
    assert.equal(p.revision_count, 1);
    const r = await call('GET', `/api/plans/${p.id}/revisions`);
    assert.equal(r.data.items.length, 1);
    assert.equal(r.data.items[0].revision_no, 1);
    assert.equal(r.data.items[0].title, '자격증 공부');
  });

  test('두 번 수정 → revision 1,2,3 이고 revision 1은 원본 그대로', async () => {
    const p = await mkPlan();
    const orig = (await call('GET', `/api/plans/${p.id}/revisions`)).data.items[0];
    nowValue = '2026-12-08T00:00:00.000Z';
    const u1 = await call('PUT', `/api/plans/${p.id}`, planBody({ title: '수정1', estimated_minutes: 700 }));
    assert.equal(u1.status, 200);
    assert.equal(u1.data.title, '수정1');
    assert.equal(u1.data.revision_count, 2);
    const u2 = await call('PUT', `/api/plans/${p.id}`, { priority: 3 }); // 부분 수정
    assert.equal(u2.data.priority, 3);
    assert.equal(u2.data.title, '수정1');
    const revs = (await call('GET', `/api/plans/${p.id}/revisions`)).data.items;
    assert.deepEqual(revs.map((r) => r.revision_no), [1, 2, 3]);
    assert.deepEqual(revs[0], orig);
    assert.equal(revs[2].priority, 3);
    const list = (await call('GET', '/api/plans')).data.items;
    assert.equal(list[0].revision_count, 3);
    assert.equal(list[0].title, '수정1');
  });

  test('없는 계획 수정 → 404, 잘못된 기간 → 400', async () => {
    assert.equal((await call('PUT', '/api/plans/999', planBody())).status, 404);
    const r = await call('POST', '/api/plans', planBody({ period_end: '2026-11-30' }));
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'validation_error');
    assert.match(r.data.message, /period_end/);
  });

  test('applied_retro_id 연결 + GET /api/retros', async () => {
    const p = await mkPlan();
    const rt = await call('POST', '/api/retros', { plan_id: p.id, improvement: '아침에 하기' });
    assert.equal(rt.status, 201);
    const p2 = await mkPlan({ title: '다음 계획', applied_retro_id: rt.data.id });
    assert.equal(p2.applied_retro_id, rt.data.id);
    const list = (await call('GET', '/api/retros')).data.items;
    assert.deepEqual(list[0].applied_plans, [{ id: p2.id, title: '다음 계획' }]);
    assert.equal((await call('POST', '/api/plans', planBody({ applied_retro_id: 999 }))).status, 404);
  });
});

describe('할 일 CRUD', () => {
  test('생성·수정·삭제', async () => {
    const p = await mkPlan();
    const t = await mkTodo(p.id, { title: '  공백 제거  ', tags: ['a', ' b ', '', 'a'], due_date: '2026-12-10' });
    assert.equal(t.title, '공백 제거');
    assert.deepEqual(t.tags, ['a', 'b']);
    assert.equal(t.status, 'open');
    const u = await call('PUT', `/api/todos/${t.id}`, { title: '바뀜', due_date: null, tags: ['x'] });
    assert.equal(u.status, 200);
    assert.equal(u.data.title, '바뀜');
    assert.equal(u.data.due_date, null);
    assert.deepEqual(u.data.tags, ['x']);
    assert.equal(u.data.priority, 2);
    const d = await call('DELETE', `/api/todos/${t.id}`);
    assert.equal(d.status, 200);
    assert.deepEqual(ids(await call('GET', '/api/todos')), []);
    // 삭제된 할 일은 수정·완료·삭제 모두 404
    assert.equal((await call('PUT', `/api/todos/${t.id}`, { title: 'x' })).status, 404);
    assert.equal((await call('POST', `/api/todos/${t.id}/complete`, undefined, { 'idempotency-key': 'k' })).status, 404);
    assert.equal((await call('DELETE', `/api/todos/${t.id}`)).status, 404);
    assert.equal((await call('POST', `/api/todos/${t.id}/reopen`)).status, 404);
  });

  test('없는 계획에 할 일 → 404', async () => {
    const r = await call('POST', '/api/todos', { plan_id: 99, title: 'x', priority: 1, tags: [], estimated_minutes: 0 });
    assert.equal(r.status, 404);
  });
});

describe('완료 멱등성', () => {
  test('같은 키·다른 키로 두 번 눌러도 1건, done_count +1만', async () => {
    const p = await mkPlan();
    const t = await mkTodo(p.id);
    assert.equal((await retro(p.id)).metrics.done_count, 0);
    const c1 = await call('POST', `/api/todos/${t.id}/complete`, undefined, { 'idempotency-key': 'k1' });
    assert.equal(c1.data.created, true);
    assert.equal(c1.data.completion.todo_id, t.id);
    assert.equal(c1.data.todo.status, 'done');
    const c2 = await call('POST', `/api/todos/${t.id}/complete`, undefined, { 'idempotency-key': 'k1' });
    assert.equal(c2.data.created, false);
    const c3 = await call('POST', `/api/todos/${t.id}/complete`, undefined, { 'idempotency-key': 'k2' });
    assert.equal(c3.data.created, false);
    assert.equal(c3.data.completion.id, c1.data.completion.id);
    const n = await db.prepare('SELECT COUNT(*) AS n FROM completions').first('n');
    assert.equal(n, 1);
    const m = (await retro(p.id)).metrics;
    assert.equal(m.done_count, 1);
    assert.deepEqual((await retro(p.id)).evidence.done_count, [t.id]);
  });

  test('키 없으면 400, 다른 할 일에 쓴 키는 409', async () => {
    const p = await mkPlan();
    const a = await mkTodo(p.id);
    const b = await mkTodo(p.id);
    const r = await call('POST', `/api/todos/${a.id}/complete`);
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Idempotency-Key/);
    await call('POST', `/api/todos/${a.id}/complete`, undefined, { 'idempotency-key': 'same' });
    const r2 = await call('POST', `/api/todos/${b.id}/complete`, undefined, { 'idempotency-key': 'same' });
    assert.equal(r2.status, 409);
    const tb = (await call('GET', '/api/todos')).data.items.find((x) => x.id === b.id);
    assert.equal(tb.status, 'open');
  });

  test('reopen → 완료 기록 삭제, done_count 원래대로', async () => {
    const p = await mkPlan();
    const t = await mkTodo(p.id);
    await call('POST', `/api/todos/${t.id}/complete`, undefined, { 'idempotency-key': 'k1' });
    const r = await call('POST', `/api/todos/${t.id}/reopen`);
    assert.equal(r.status, 200);
    assert.equal(r.data.todo.status, 'open');
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM completions').first('n'), 0);
    assert.equal((await retro(p.id)).metrics.done_count, 0);
    // 다시 완료 가능
    const c = await call('POST', `/api/todos/${t.id}/complete`, undefined, { 'idempotency-key': 'k3' });
    assert.equal(c.data.created, true);
  });
});

describe('목록 검색·필터·정렬', () => {
  let p, a, b, c, d;
  beforeEach(async () => {
    p = await mkPlan();
    nowValue = '2026-12-07T03:00:00.000Z';
    a = await mkTodo(p.id, { title: '보고서 작성', due_date: '2026-12-05', priority: 1, tags: ['업무'] });
    nowValue = '2026-12-07T03:01:00.000Z';
    b = await mkTodo(p.id, { title: '운동', due_date: null, priority: 2, tags: ['건강', '습관'] });
    nowValue = '2026-12-07T03:02:00.000Z';
    c = await mkTodo(p.id, { title: '독서', due_date: '2026-12-10', priority: 1, tags: ['습관'] });
    nowValue = '2026-12-07T03:00:00.000Z'; // created_at 동점 (a와 같음)
    d = await mkTodo(p.id, { title: '가계부 100%', due_date: '2026-12-05', priority: 3, tags: [] });
  });

  test('응답에 sort 설명 포함', async () => {
    const r = await call('GET', '/api/todos');
    assert.deepEqual(r.data.sort, { key: 'due_date', order: 'asc', tiebreaker: 'id asc' });
  });

  test('q: 제목·태그 부분 검색, LIKE 특수문자는 글자 그대로', async () => {
    assert.deepEqual(ids(await call('GET', '/api/todos?q=' + encodeURIComponent('보고'))), [a.id]);
    assert.deepEqual(ids(await call('GET', '/api/todos?q=' + encodeURIComponent('습'))), [c.id, b.id]);
    assert.deepEqual(ids(await call('GET', '/api/todos?q=' + encodeURIComponent('%'))), [d.id]);
    assert.deepEqual(ids(await call('GET', '/api/todos?q=' + encodeURIComponent('_'))), []);
  });

  test('status·tag·priority·overdue·plan_id 필터', async () => {
    await call('POST', `/api/todos/${a.id}/complete`, undefined, { 'idempotency-key': 'x' });
    assert.deepEqual(ids(await call('GET', '/api/todos?status=done')), [a.id]);
    assert.deepEqual(ids(await call('GET', '/api/todos?status=open&sort=created_at')), [d.id, b.id, c.id]);
    assert.deepEqual(ids(await call('GET', '/api/todos?tag=' + encodeURIComponent('습관'))), [c.id, b.id]);
    assert.deepEqual(ids(await call('GET', '/api/todos?tag=' + encodeURIComponent('습'))), []); // 태그는 정확히 일치
    assert.deepEqual(ids(await call('GET', '/api/todos?priority=1')), [a.id, c.id]);
    // overdue: 열린 것 + 마감 < 오늘(12-07), 완료한 a 제외
    assert.deepEqual(ids(await call('GET', '/api/todos?overdue=1')), [d.id]);
    const p2 = await mkPlan({ title: '다른 계획' });
    const e = await mkTodo(p2.id);
    assert.deepEqual(ids(await call('GET', `/api/todos?plan_id=${p2.id}`)), [e.id]);
  });

  test('정렬: 각 키 asc/desc + 보조 정렬 id asc + 마감일 없음은 맨 뒤', async () => {
    const q = async (s) => ids(await call('GET', `/api/todos?${s}`));
    // due: a(12-05) d(12-05) c(12-10) b(null)
    assert.deepEqual(await q('sort=due_date&order=asc'), [a.id, d.id, c.id, b.id]);
    assert.deepEqual(await q('sort=due_date&order=desc'), [c.id, a.id, d.id, b.id]);
    // priority: a1 c1 b2 d3
    assert.deepEqual(await q('sort=priority&order=asc'), [a.id, c.id, b.id, d.id]);
    assert.deepEqual(await q('sort=priority&order=desc'), [d.id, b.id, a.id, c.id]);
    // created_at: a=d(03:00) b(03:01) c(03:02)
    assert.deepEqual(await q('sort=created_at&order=asc'), [a.id, d.id, b.id, c.id]);
    assert.deepEqual(await q('sort=created_at&order=desc'), [c.id, b.id, a.id, d.id]);
    // title (코드포인트 순): 가계부 < 독서 < 보고서 < 운동
    assert.deepEqual(await q('sort=title&order=asc'), [d.id, c.id, a.id, b.id]);
    assert.deepEqual(await q('sort=title&order=desc'), [b.id, a.id, c.id, d.id]);
  });

  test('허용되지 않은 정렬 키·방향은 400 (SQL 주입 차단)', async () => {
    const r = await call('GET', '/api/todos?sort=' + encodeURIComponent('id; DROP TABLE todos'));
    assert.equal(r.status, 400);
    assert.equal((await call('GET', '/api/todos?order=sideways')).status, 400);
    assert.equal((await call('GET', '/api/todos?status=closed')).status, 400);
    assert.equal((await call('GET', '/api/todos?priority=5')).status, 400);
    assert.equal((await call('GET', '/api/todos')).data.items.length, 4);
  });
});

describe('실행 기록', () => {
  test('분 자동 계산, 계획·할 일 값은 그대로', async () => {
    const p = await mkPlan();
    const t = await mkTodo(p.id, { estimated_minutes: 45 });
    const beforePlan = (await call('GET', '/api/plans')).data.items[0];
    const beforeTodo = (await call('GET', '/api/todos')).data.items[0];
    const r = await call('POST', '/api/run-logs', {
      todo_id: t.id,
      started_at: '2026-12-07T01:00:00.000Z',
      ended_at: '2026-12-07T01:50:40.000Z',
    });
    assert.equal(r.status, 201);
    assert.equal(r.data.actual_minutes, 51); // 50.67분 → 반올림
    assert.equal(r.data.blocker, null);
    const r2 = await call('POST', '/api/run-logs', {
      todo_id: t.id,
      started_at: '2026-12-07T02:00:00Z',
      ended_at: '2026-12-07T02:10:00Z',
      actual_minutes: 7,
      blocker: '  자료 부족 ',
    });
    assert.equal(r2.data.actual_minutes, 7);
    assert.equal(r2.data.blocker, '자료 부족');
    assert.equal(r2.data.started_at, '2026-12-07T02:00:00.000Z');
    assert.deepEqual((await call('GET', '/api/plans')).data.items[0], beforePlan);
    assert.deepEqual((await call('GET', '/api/todos')).data.items[0], beforeTodo);
    const list = await call('GET', `/api/run-logs?todo_id=${t.id}`);
    assert.deepEqual(list.data.items.map((x) => x.id), [r.data.id, r2.data.id]);
  });

  test('종료 < 시작 → 400, 없는 할 일 → 404, 음수 분 → 400', async () => {
    const p = await mkPlan();
    const t = await mkTodo(p.id);
    const base = { todo_id: t.id, started_at: '2026-12-07T02:00:00Z', ended_at: '2026-12-07T01:00:00Z' };
    assert.equal((await call('POST', '/api/run-logs', base)).status, 400);
    assert.equal(
      (await call('POST', '/api/run-logs', { ...base, ended_at: '2026-12-07T03:00:00Z', actual_minutes: -1 })).status,
      400
    );
    assert.equal((await call('POST', '/api/run-logs', { ...base, todo_id: 999, ended_at: '2026-12-07T03:00:00Z' })).status, 404);
  });
});

describe('회고 집계', () => {
  test('빈 계획은 모두 0', async () => {
    const p = await mkPlan();
    const r = await retro(p.id);
    assert.equal(r.plan_id, p.id);
    assert.deepEqual(r.metrics, {
      todo_count: 0, done_count: 0, delayed_count: 0, blocked_count: 0,
      estimated_minutes: 0, actual_minutes: 0, diff_minutes: 0,
    });
    assert.deepEqual(r.evidence, {
      todo_count: [], done_count: [], delayed_count: [], blocked_count: [], estimated_minutes: [], actual_minutes: [],
    });
    assert.equal((await call('GET', '/api/retro?plan_id=999')).status, 404);
  });

  test('지연 수는 KST 오늘 기준·완료 제외, 막힘·시간·근거 id', async () => {
    const p = await mkPlan();
    const other = await mkPlan({ title: '다른 계획' });
    // UTC 12-07 16:30 = KST 12-08 01:30 → 오늘 2026-12-08
    nowValue = '2026-12-07T16:30:00.000Z';
    const t1 = await mkTodo(p.id, { due_date: '2026-12-07', estimated_minutes: 30 }); // 지연 (KST 기준)
    const t2 = await mkTodo(p.id, { due_date: '2026-12-08', estimated_minutes: 20 }); // 오늘 마감 → 지연 아님
    const t3 = await mkTodo(p.id, { due_date: '2026-12-01', estimated_minutes: 10 }); // 완료 → 지연 제외
    const t4 = await mkTodo(p.id, { due_date: null, estimated_minutes: 40 }); // 삭제 예정
    const o1 = await mkTodo(other.id, { due_date: '2026-12-01', estimated_minutes: 99 });
    await call('POST', `/api/todos/${t3.id}/complete`, undefined, { 'idempotency-key': 'k' });
    const log = (todo_id, mins, blocker) =>
      call('POST', '/api/run-logs', {
        todo_id, started_at: '2026-12-07T10:00:00Z', ended_at: '2026-12-07T12:00:00Z', actual_minutes: mins, blocker,
      });
    const l1 = (await log(t1.id, 25, '환경 설정 오류')).data;
    const l2 = (await log(t1.id, 15, '')).data;
    const l3 = (await log(t2.id, 30, '   ')).data;
    const l4 = (await log(t4.id, 50, '막힘')).data;
    await log(o1.id, 5, '다른 계획 막힘');
    await call('DELETE', `/api/todos/${t4.id}`);

    const r = await retro(p.id);
    assert.equal(r.today, '2026-12-08');
    assert.deepEqual(r.metrics, {
      todo_count: 3, done_count: 1, delayed_count: 1, blocked_count: 1,
      estimated_minutes: 60, actual_minutes: 70, diff_minutes: 10,
    });
    assert.deepEqual(r.evidence, {
      todo_count: [t1.id, t2.id, t3.id],
      done_count: [t3.id],
      delayed_count: [t1.id],
      blocked_count: [t1.id],
      estimated_minutes: [t1.id, t2.id, t3.id],
      actual_minutes: [l1.id, l2.id, l3.id],
    });
    assert.ok(!r.evidence.actual_minutes.includes(l4.id));

    // 같은 시각을 UTC 날짜(12-07)로 계산했다면 t1은 지연이 아님 → KST 사용 확인
    nowValue = '2026-12-07T14:59:00.000Z'; // KST 12-07 23:59
    assert.equal((await retro(p.id)).metrics.delayed_count, 0);

    // plan_id 없으면 전체
    nowValue = '2026-12-07T16:30:00.000Z';
    const all = await retro();
    assert.equal(all.plan_id, null);
    assert.equal(all.metrics.todo_count, 4);
    assert.equal(all.metrics.delayed_count, 2);
    assert.equal(all.metrics.blocked_count, 2);
  });

  test('실적 기록 없을 때 diff = 0 − 예상', async () => {
    const p = await mkPlan();
    await mkTodo(p.id, { estimated_minutes: 30 });
    const m = (await retro(p.id)).metrics;
    assert.equal(m.actual_minutes, 0);
    assert.equal(m.diff_minutes, -30);
  });
});

describe('보안·검증', () => {
  test('스크립트 문자열은 데이터로 그대로 저장·반환', async () => {
    const s = '<script>alert(1)</script>';
    const p = await mkPlan({ title: s, success_criteria: s });
    const t = await mkTodo(p.id, { title: s, tags: ['<b>x</b>'] });
    assert.equal(p.title, s);
    assert.equal(p.success_criteria, s);
    const got = (await call('GET', '/api/todos')).data.items[0];
    assert.equal(got.title, s);
    assert.deepEqual(got.tags, ['<b>x</b>']);
    const rt = await call('POST', '/api/retros', { plan_id: p.id, improvement: s });
    assert.equal(rt.data.improvement, s);
    assert.equal(t.title, s);
  });

  test('CORS: 허용 출처만 반영, preflight', async () => {
    for (const o of ['https://jaeminlee93.github.io', 'http://localhost:8000', 'http://127.0.0.1:8000']) {
      const r = await call('GET', '/api/health', undefined, { origin: o });
      assert.equal(r.headers.get('access-control-allow-origin'), o);
    }
    const bad = await call('GET', '/api/health', undefined, { origin: 'https://evil.example' });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const pre = await handle(
      new Request(BASE + '/api/todos/1/complete', {
        method: 'OPTIONS',
        headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type, idempotency-key' },
      }),
      db,
      now
    );
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
    assert.match(pre.headers.get('access-control-allow-methods'), /DELETE/);
    assert.match(pre.headers.get('access-control-allow-headers'), /idempotency-key/);
    assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
    const preBad = await handle(
      new Request(BASE + '/api/todos', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }),
      db,
      now
    );
    assert.equal(preBad.status, 403);
    assert.equal(preBad.headers.get('access-control-allow-origin'), null);
    // 오류 응답에도 CORS 헤더
    const nf = await call('GET', '/api/nope');
    assert.equal(nf.status, 404);
    assert.equal(nf.headers.get('access-control-allow-origin'), ORIGIN);
  });

  test('검증 오류는 400 + 한국어 메시지', async () => {
    const cases = [
      planBody({ title: '   ' }),
      planBody({ title: 'x'.repeat(201) }),
      planBody({ priority: 4 }),
      planBody({ priority: '1' }),
      planBody({ estimated_minutes: -5 }),
      planBody({ estimated_minutes: 1.5 }),
      planBody({ period_start: '2026-02-30' }),
      planBody({ success_criteria: 'x'.repeat(1001) }),
    ];
    for (const b of cases) {
      const r = await call('POST', '/api/plans', b);
      assert.equal(r.status, 400, JSON.stringify(b));
      assert.equal(r.data.error, 'validation_error');
      assert.match(r.data.message, /[가-힣]/);
    }
    const p = await mkPlan();
    const tcases = [
      { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) },
      { tags: ['x'.repeat(31)] },
      { tags: 'a,b' },
      { due_date: '12/10' },
    ];
    for (const o of tcases) {
      const r = await call('POST', '/api/todos', { plan_id: p.id, title: 'x', priority: 1, estimated_minutes: 0, ...o });
      assert.equal(r.status, 400, JSON.stringify(o));
    }
    const badJson = await call('POST', '/api/plans', '{not json');
    assert.equal(badJson.status, 400);
    assert.equal((await call('POST', '/api/retros', { plan_id: p.id, improvement: '' })).status, 400);
    assert.equal((await call('GET', '/api/todos?plan_id=abc')).status, 400);
    assert.equal((await call('PATCH', '/api/plans')).status, 405);
  });

  test('내부 오류는 일반 메시지만 (스택 노출 없음)', async () => {
    const broken = { prepare() { throw new Error('SECRET stack detail'); }, batch() { throw new Error('x'); } };
    const res = await handle(
      new Request(BASE + '/api/plans', { headers: { origin: ORIGIN, authorization: `Bearer ${token}` } }),
      broken,
      now
    );
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.doesNotMatch(text, /SECRET|stack|at /);
    assert.deepEqual(JSON.parse(text), { error: 'internal_error', message: '서버 내부 오류가 발생했습니다.' });
  });
});

describe('내보내기', () => {
  test('JSON 첨부 파일, 모든 테이블 + exported_at + schema_version', async () => {
    nowValue = '2026-12-07T16:30:00.000Z';
    const p = await mkPlan();
    const t = await mkTodo(p.id, { tags: ['a'] });
    await call('POST', `/api/todos/${t.id}/complete`, undefined, { 'idempotency-key': 'k' });
    await call('POST', '/api/run-logs', { todo_id: t.id, started_at: '2026-12-07T10:00:00Z', ended_at: '2026-12-07T10:30:00Z' });
    await call('POST', '/api/retros', { plan_id: p.id, improvement: '개선' });
    const r = await call('GET', '/api/export');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-disposition'), 'attachment; filename="pds-export-2026-12-08.json"');
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.match(r.headers.get('access-control-expose-headers'), /content-disposition/);
    assert.equal(r.data.schema_version, 'pds-schema-v2');
    assert.equal(r.data.exported_at, '2026-12-07T16:30:00.000Z');
    for (const k of ['plans', 'plan_revisions', 'todos', 'completions', 'run_logs', 'retros']) {
      assert.ok(Array.isArray(r.data[k]), k);
      assert.equal(r.data[k].length, 1, k);
    }
    assert.deepEqual(r.data.todos[0].tags, ['a']);
  });
});
