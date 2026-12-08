// 두 계정 사이의 접근 차단을 서버에 직접 요청해 확인하고 증거 표를 만든다.
//
// 사용법 (worker 폴더에서)
//   node scripts/isolation-check.mjs
//   node scripts/isolation-check.mjs https://pds-diary-v2.jaeminlee93.workers.dev
//
// 하는 일
// 1. 시험용 계정 A, B를 새로 만든다. (이메일·비밀번호는 무작위, 비밀번호는 화면에 찍지 않는다.)
// 2. 허용된 요청과 거절돼야 하는 요청을 보내고 상태 코드를 표로 남긴다.
// 3. 토큰은 앞 6글자만 남기고 가린다.
// 4. 사용자가 Enter를 누르면 시험용 계정 두 개를 삭제한다.
// 5. 결과 표를 isolation-evidence.md 파일로 저장한다.

import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE = 'https://pds-diary-v2.jaeminlee93.workers.dev';
const ORIGIN = 'https://jaeminlee93.github.io';

export const mask = (t) => (typeof t === 'string' && t ? `${t.slice(0, 6)}…(가림)` : '-');

export async function run({ base = DEFAULT_BASE, fetchImpl = fetch, pause, log = console.log, outFile } = {}) {
  const rows = [];
  const stamp = new Date().toISOString();
  const rand = randomBytes(4).toString('hex');
  const password = `Pw-${randomBytes(9).toString('base64url')}-9`;
  const emailA = `pds-test-a-${rand}@example.com`;
  const emailB = `pds-test-b-${rand}@example.com`;
  const tokens = { A: null, B: null };

  async function call(method, path, { token, body, headers = {} } = {}) {
    const init = { method, headers: { origin: ORIGIN, ...headers } };
    if (token) init.headers.authorization = `Bearer ${token}`;
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers['content-type'] = 'application/json';
    }
    const res = await fetchImpl(base + path, init);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  }

  // who: 요청을 보낸 쪽, expect: 기대 상태 코드
  async function check(who, label, expect, fn) {
    const r = await fn();
    const ok = r.status === expect;
    rows.push({ no: rows.length + 1, who, label, expect, actual: r.status, ok, code: r.data && r.data.error ? r.data.error : '' });
    log(`${ok ? '통과' : '실패'}  [${who}] ${label}  기대 ${expect} / 실제 ${r.status}`);
    return r;
  }

  const health = await call('GET', '/api/health');
  if (health.status !== 200 || !health.data || !health.data.today) throw new Error(`서버 상태 확인 실패 (${health.status})`);
  const today = health.data.today;

  // 1. 가입 (가입하면 바로 로그인 상태가 된다)
  const sa = await check('A', '계정 A 가입', 201, () => call('POST', '/api/auth/signup', { body: { email: emailA, password } }));
  const sb = await check('B', '계정 B 가입 (A와 같은 비밀번호)', 201, () => call('POST', '/api/auth/signup', { body: { email: emailB, password } }));
  tokens.A = sa.data && sa.data.token;
  tokens.B = sb.data && sb.data.token;
  if (!tokens.A || !tokens.B) throw new Error('가입에 실패해 시험을 멈춥니다.');

  // 2. 각자 자기 데이터 만들기
  const planBody = (title) => ({ title, period_start: today, period_end: today, priority: 2, success_criteria: '접근 차단 시험', estimated_minutes: 10 });
  const todoBody = (planId, title) => ({ plan_id: planId, title, due_date: today, priority: 2, tags: ['시험'], estimated_minutes: 5 });

  const pa = await check('A', 'A가 자기 계획 만들기', 201, () => call('POST', '/api/plans', { token: tokens.A, body: planBody('A의 시험 계획') }));
  const pb = await check('B', 'B가 자기 계획 만들기', 201, () => call('POST', '/api/plans', { token: tokens.B, body: planBody('B의 시험 계획') }));
  const planA = pa.data && pa.data.id;
  const planB = pb.data && pb.data.id;
  const ta = await check('A', 'A가 자기 할 일 만들기', 201, () => call('POST', '/api/todos', { token: tokens.A, body: todoBody(planA, 'A의 시험 할 일') }));
  const tb = await check('B', 'B가 자기 할 일 만들기', 201, () => call('POST', '/api/todos', { token: tokens.B, body: todoBody(planB, 'B의 시험 할 일') }));
  const todoA = ta.data && ta.data.id;
  const todoB = tb.data && tb.data.id;
  if (!planA || !planB || !todoA || !todoB) throw new Error('시험 데이터 만들기에 실패해 시험을 멈춥니다.');

  // 3. 허용돼야 하는 요청 (자기 것)
  await check('A', 'A가 자기 계획 수정 이력 보기', 200, () => call('GET', `/api/plans/${planA}/revisions`, { token: tokens.A }));
  await check('A', 'A가 자기 할 일 수정', 200, () => call('PUT', `/api/todos/${todoA}`, { token: tokens.A, body: { title: 'A의 시험 할 일 (수정)' } }));

  // 4. 목록에는 자기 것만 보여야 한다
  const lb = await check('B', 'B의 계획 목록 조회', 200, () => call('GET', '/api/plans', { token: tokens.B }));
  const bIds = ((lb.data && lb.data.items) || []).map((p) => p.id);
  rows.push({ no: rows.length + 1, who: 'B', label: 'B의 계획 목록에 A의 계획이 없다', expect: '없음', actual: bIds.includes(planA) ? '있음' : '없음', ok: !bIds.includes(planA), code: '' });
  log(`${bIds.includes(planA) ? '실패' : '통과'}  [B] B의 계획 목록에 A의 계획이 없다`);
  const lt = await check('B', 'B의 할 일 목록 조회', 200, () => call('GET', '/api/todos', { token: tokens.B }));
  const tIds = ((lt.data && lt.data.items) || []).map((t) => t.id);
  rows.push({ no: rows.length + 1, who: 'B', label: 'B의 할 일 목록에 A의 할 일이 없다', expect: '없음', actual: tIds.includes(todoA) ? '있음' : '없음', ok: !tIds.includes(todoA), code: '' });
  log(`${tIds.includes(todoA) ? '실패' : '통과'}  [B] B의 할 일 목록에 A의 할 일이 없다`);

  // 5. B가 A의 것을 건드리면 404 (있는지 없는지도 알려 주지 않는다)
  await check('B', 'B가 A의 계획 수정 이력 요청', 404, () => call('GET', `/api/plans/${planA}/revisions`, { token: tokens.B }));
  await check('B', 'B가 A의 계획 수정 요청', 404, () => call('PUT', `/api/plans/${planA}`, { token: tokens.B, body: planBody('가로채기') }));
  await check('B', 'B가 A의 할 일 수정 요청', 404, () => call('PUT', `/api/todos/${todoA}`, { token: tokens.B, body: { title: '가로채기' } }));
  await check('B', 'B가 A의 할 일 완료 요청', 404, () =>
    call('POST', `/api/todos/${todoA}/complete`, { token: tokens.B, headers: { 'idempotency-key': `iso-${rand}-b-complete` } })
  );
  await check('B', 'B가 A의 할 일 삭제 요청', 404, () => call('DELETE', `/api/todos/${todoA}`, { token: tokens.B }));
  await check('B', 'B가 A의 계획 번호로 자기 할 일 만들기', 404, () => call('POST', '/api/todos', { token: tokens.B, body: todoBody(planA, '남의 계획에 끼워 넣기') }));

  // 6. 반대 방향 (A가 B의 것을 건드리기)
  await check('A', 'A가 B의 계획 수정 이력 요청', 404, () => call('GET', `/api/plans/${planB}/revisions`, { token: tokens.A }));
  await check('A', 'A가 B의 할 일 수정 요청', 404, () => call('PUT', `/api/todos/${todoB}`, { token: tokens.A, body: { title: '가로채기' } }));
  await check('A', 'A가 B의 할 일 삭제 요청', 404, () => call('DELETE', `/api/todos/${todoB}`, { token: tokens.A }));

  // 7. 로그인 없이, 가짜 토큰으로
  await check('없음', '토큰 없이 계획 목록 요청', 401, () => call('GET', '/api/plans'));
  await check('가짜', '가짜 토큰으로 계획 목록 요청', 401, () => call('GET', '/api/plans', { token: 'x'.repeat(43) }));

  // 8. 로그아웃하면 옛 토큰은 못 쓴다
  const oldTokenA = tokens.A;
  await check('A', 'A 로그아웃', 200, () => call('POST', '/api/auth/logout', { token: oldTokenA }));
  await check('A', '로그아웃한 A의 옛 토큰으로 내 정보 요청', 401, () => call('GET', '/api/me', { token: oldTokenA }));

  // 9. 로그인 실패와 중복 가입
  await check('A', '틀린 비밀번호로 로그인', 401, () => call('POST', '/api/auth/login', { body: { email: emailA, password: `${password}x` } }));
  await check('B', '같은 이메일로 다시 가입', 409, () => call('POST', '/api/auth/signup', { body: { email: emailB, password } }));
  const relog = await check('A', 'A 다시 로그인', 200, () => call('POST', '/api/auth/login', { body: { email: emailA, password } }));
  tokens.A = relog.data && relog.data.token;

  // 10. 비밀번호 저장 확인은 사용자가 DB에서 직접 본다
  log('');
  log('두 계정은 같은 비밀번호로 가입했습니다. 저장된 해시가 서로 다른지 확인하세요.');
  log('다른 터미널(worker 폴더)에서 아래 명령을 실행하세요.');
  const sql = `SELECT id, email, substr(password_hash, 1, 60) AS hash_head FROM users WHERE email LIKE 'pds-test-%${rand}@example.com'`;
  log(`npx.cmd wrangler d1 execute pds-diary-v2 --remote --command="${sql}"`);
  log('');
  if (pause) await pause('확인을 끝냈으면 Enter를 누르세요. 시험용 계정 두 개를 삭제합니다. ');

  // 11. 시험용 계정 정리
  await check('A', 'A 계정 삭제 (시험 정리)', 200, () => call('DELETE', '/api/me', { token: tokens.A, body: { password } }));
  await check('B', 'B 계정 삭제 (시험 정리)', 200, () => call('DELETE', '/api/me', { token: tokens.B, body: { password } }));
  await check('B', '삭제된 B의 토큰으로 내 정보 요청', 401, () => call('GET', '/api/me', { token: tokens.B }));

  const passed = rows.filter((r) => r.ok).length;
  const md = [
    '# 접근 차단 확인 결과',
    '',
    `- 시각(UTC): ${stamp}`,
    `- 서버: ${base}`,
    `- 시험용 계정: ${emailA}, ${emailB} (시험 뒤 삭제함, 비밀번호는 기록하지 않음)`,
    `- 토큰 표기: 앞 6글자만 남김 (예: ${mask(oldTokenA)})`,
    `- 결과: ${rows.length}건 중 ${passed}건 통과`,
    '',
    '| 번호 | 요청 보낸 쪽 | 요청 내용 | 기대 | 실제 | 판정 | 오류 코드 |',
    '|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.no} | ${r.who} | ${r.label} | ${r.expect} | ${r.actual} | ${r.ok ? '통과' : '실패'} | ${r.code || '-'} |`),
    '',
  ].join('\n');
  if (outFile) writeFileSync(outFile, md, 'utf8');
  log('');
  log(`결과: ${rows.length}건 중 ${passed}건 통과${outFile ? ` / 저장: ${outFile}` : ''}`);
  return { rows, passed, md };
}

// 터미널에서 직접 실행한 경우
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const base = process.argv[2] || DEFAULT_BASE;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  run({ base, pause: (q) => rl.question(q), outFile: 'isolation-evidence.md' })
    .then((r) => {
      rl.close();
      process.exit(r.passed === r.rows.length ? 0 : 1);
    })
    .catch((e) => {
      rl.close();
      console.error(`오류: ${e.message}`);
      process.exit(2);
    });
}
