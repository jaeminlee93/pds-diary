/* Plan-Do-See 다이어리 화면 스크립트
 * - 프레임워크 없이 DOM API만 사용합니다.
 * - 사용자 데이터는 항상 textContent로만 넣습니다. (innerHTML 사용 안 함, XSS 방지)
 * - 로그인 토큰은 sessionStorage(pds_token)에만 두고 Authorization 헤더로 보냅니다. URL에는 넣지 않습니다.
 */
'use strict';

(function () {
  const API = ((window.PDS_CONFIG && window.PDS_CONFIG.API_BASE) || '').replace(/\/+$/, '');

  const CONN_MSG = '서버에 연결하지 못했습니다. 인터넷 연결이나 서버 상태를 확인한 뒤 다시 시도하세요.';
  const PRIORITY = { 1: '높음', 2: '보통', 3: '낮음' };
  const SORT_LABEL = { due_date: '마감일', priority: '우선순위', created_at: '생성일', title: '제목' };
  const ORDER_LABEL = { asc: '오름차순', desc: '내림차순' };
  const METRICS = [
    { key: 'todo_count', label: '계획 수', unit: '개', kind: 'todo', rule: '이 계획에 등록한 할 일 수입니다. 삭제한 할 일은 빼고 셉니다.' },
    { key: 'done_count', label: '완료 수', unit: '개', kind: 'todo', rule: '완료로 표시한 할 일 수입니다.' },
    { key: 'delayed_count', label: '지연 수', unit: '개', kind: 'todo', rule: '지연 = 미완료이면서 마감일이 오늘보다 앞선 할 일입니다. 완료한 할 일은 넣지 않습니다.' },
    { key: 'blocked_count', label: '막힘 수', unit: '개', kind: 'todo', rule: '막힘 사유를 적은 실행 기록이 하나 이상 있는 할 일 수입니다.' },
    { key: 'estimated_minutes', label: '예상 시간', unit: '분', kind: 'todo', rule: '할 일마다 적은 예상 시간(분)을 모두 더한 값입니다.' },
    { key: 'actual_minutes', label: '실제 시간', unit: '분', kind: 'log', rule: '실행 기록의 실제 시간(분)을 모두 더한 값입니다.' },
    { key: 'diff_minutes', label: '차이', unit: '분', kind: 'diff', rule: '차이 = 실제 시간 − 예상 시간입니다. 양수면 예상보다 더 걸렸습니다.' },
  ];
  const TABS = ['plan', 'do', 'see', 'obs'];
  const TOKEN_KEY = 'pds_token';
  const FLASH_KEY = 'pds_flash';
  const EXPIRED_MSG = '로그인이 만료되었습니다. 다시 로그인하세요.';
  const PHASE = { before: '변경 전 규칙', after: '변경 후 규칙' };
  const OBS_RULE_LABEL = [
    ['metric', '지표'], ['unit', '단위'], ['timezone', '날짜 기준'], ['week_start', '한 주 시작'],
    ['missing', '빠진 날'], ['duplicate', '중복'], ['outlier', '이상값'], ['rounding', '반올림'],
  ];
  const OBS_RULES_FALLBACK = {
    metric: '하루 완료한 할 일 수', unit: '개', timezone: 'Asia/Seoul', week_start: '월요일',
    missing: '기록하지 않은 날은 0으로 채우지 않고 결측으로 두며 평균에서 뺀다',
    duplicate: '같은 날 다시 기록하면 덮어쓴다. 같은 할 일은 하루 1번만 센다',
    outlier: '값은 0 이상 정수만. 범위 밖 값은 저장하지 않는다',
    rounding: '평균은 소수 첫째 자리에서 반올림',
  };

  /* ---------- 로그인 토큰 (sessionStorage에만 보관) ---------- */
  function getToken() { try { return sessionStorage.getItem(TOKEN_KEY); } catch (e) { return null; } }
  function setToken(t) { try { sessionStorage.setItem(TOKEN_KEY, t); } catch (e) { /* 무시 */ } }
  function clearToken() { try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* 무시 */ } }

  const state = {
    user: null,
    today: null,
    plans: [],
    retros: [],
    baseLoaded: false,
    // 계획 탭
    editingPlanId: null,
    openRevisions: new Set(),
    revCache: new Map(),
    // 할 일 탭
    doPlanId: null,
    todos: [],
    todoReq: 0,
    editingTodoId: null,
    confirmTodoId: null,
    loggingTodoId: null,
    idemKeys: new Map(),
    pendingComplete: new Set(),
    // 회고 탭
    seePlanId: null,
    seeMetric: null,
    retro: null,
    retroReq: 0,
    seeData: null,
    // 5일 관찰 탭
    obs: null,
    ruleChanges: [],
    obsConfirm: null,
  };

  const $ = (id) => document.getElementById(id);
  let uidSeq = 0;
  const uid = (p) => `${p}-${++uidSeq}`;

  /* ---------- DOM 도우미 (textContent만 사용) ---------- */
  const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'selected', 'required', 'tabIndex']);
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = String(v);
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (PROPS.has(k)) el[k] = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(el, kids);
    return el;
  }
  function append(el, kids) {
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.appendChild(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
  function setKids(el, ...kids) { clear(el); return append(el, kids); }

  function field(label, control, opts = {}) {
    const id = control.id || uid('f');
    control.id = id;
    return h('div', { class: 'field' + (opts.wide ? ' field-wide' : '') },
      h('label', { for: id, class: 'label' }, label, opts.optional ? h('span', { class: 'opt', text: ' (선택)' }) : null),
      control,
      opts.hint ? h('p', { class: 'hint', text: opts.hint }) : null);
  }
  function input(type, value, attrs = {}) {
    return h('input', Object.assign({ type, class: 'input', value: value === null || value === undefined ? '' : String(value) }, attrs));
  }
  function select(options, value, attrs = {}) {
    const s = h('select', Object.assign({ class: 'select' }, attrs));
    for (const [v, label] of options) s.appendChild(h('option', { value: String(v), text: label }));
    if (value !== undefined && value !== null) s.value = String(value);
    return s;
  }
  function priorityOptions() { return [[1, '높음'], [2, '보통'], [3, '낮음']]; }
  function btn(text, onClick, cls = 'soft-btn soft-btn-sm', attrs = {}) {
    return h('button', Object.assign({ type: 'button', class: cls, onClick }, attrs), text);
  }

  /* ---------- 시간 ---------- */
  const seoulFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  function toDate(iso) {
    if (!iso) return null;
    let s = String(iso);
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(' ', 'T') + 'Z';
    const d = new Date(s);
    return isNaN(d) ? null : d;
  }
  function fmtTime(iso) {
    const d = toDate(iso);
    if (!d) return iso ? String(iso) : '-';
    const p = {};
    for (const part of seoulFmt.formatToParts(d)) p[part.type] = part.value;
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }
  function seoulToday() { return fmtTime(new Date().toISOString()).slice(0, 10); }
  function today() { return state.today || seoulToday(); }
  // datetime-local 값(서울 시각)을 UTC ISO 문자열로 바꿉니다.
  function kstLocalToIso(v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v || '');
    if (!m) return null;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5])).toISOString();
  }
  function signed(n) { const v = Number(n) || 0; return (v > 0 ? '+' : '') + v; }

  /* ---------- API ---------- */
  class ApiError extends Error {
    constructor(message, status, code) { super(message); this.status = status; this.code = code; }
  }
  class FormError extends Error {}

  function setConnError(on, text) {
    $('conn-error').hidden = !on;
    if (on) $('conn-error-text').textContent = text || CONN_MSG;
  }

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: Object.assign({}, opts.headers) };
    const token = getToken();
    if (token) init.headers.Authorization = 'Bearer ' + token;
    if (opts.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(API + path, init);
    } catch (e) {
      setConnError(true);
      throw new ApiError(CONN_MSG, 0, 'network');
    }
    setConnError(false);
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
    if (!res.ok) {
      // 세션이 없거나 만료되면 토큰을 지우고 로그인 화면으로
      if (res.status === 401 && data && data.error === 'unauthorized') signOut(EXPIRED_MSG);
      throw new ApiError((data && data.message) || `요청을 처리하지 못했습니다. (오류 ${res.status})`, res.status, data && data.error);
    }
    return data;
  }

  // 로그아웃·만료·계정 삭제: 토큰을 지우고 새로 고침해 화면에 남은 기록을 모두 없앱니다.
  let signingOut = false;
  function signOut(msg, kind = 'error') {
    if (signingOut) return;
    signingOut = true;
    clearToken();
    if (msg) { try { sessionStorage.setItem(FLASH_KEY, JSON.stringify({ msg, kind })); } catch (e) { /* 무시 */ } }
    location.reload();
  }
  function listOf(res, ...keys) {
    if (Array.isArray(res)) return res;
    if (!res || typeof res !== 'object') return [];
    for (const k of keys.concat(['items', 'data'])) if (Array.isArray(res[k])) return res[k];
    return [];
  }
  function tagsOf(t) {
    let tags = t.tags;
    if (typeof tags === 'string') { try { tags = JSON.parse(tags); } catch (e) { tags = tags ? tags.split(',') : []; } }
    return Array.isArray(tags) ? tags.map(String).filter(Boolean) : [];
  }
  function qs(params) {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== '' && v !== null && v !== undefined) u.set(k, v);
    const s = u.toString();
    return s ? '?' + s : '';
  }

  /* ---------- 알림 ---------- */
  let toastTimer = null;
  function say(msg, kind = 'ok') {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast is-visible ' + (kind === 'error' ? 'toast-error' : 'toast-ok');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = 'toast'; }, kind === 'error' ? 6000 : 3500);
  }
  function fail(e) {
    if (e && e.code === 'network') { say(CONN_MSG, 'error'); return; }
    say((e && e.message) || '알 수 없는 오류가 났습니다.', 'error');
  }
  function formMsg(form, msg) {
    let p = form.querySelector('.form-error');
    if (!p) { p = h('p', { class: 'form-error', role: 'alert' }); form.appendChild(p); }
    p.textContent = msg || '';
    p.hidden = !msg;
  }
  async function busy(button, label, fn) {
    const old = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try { return await fn(); } finally { button.disabled = false; button.textContent = old; }
  }

  /* ---------- 기본 데이터 ---------- */
  async function loadBase() {
    const [health, plans, retros] = await Promise.allSettled([
      api('/api/health'), api('/api/plans'), api('/api/retros'),
    ]);
    if (health.status === 'fulfilled' && health.value && health.value.today) state.today = health.value.today;
    if (plans.status === 'fulfilled') state.plans = listOf(plans.value, 'plans');
    if (retros.status === 'fulfilled') state.retros = listOf(retros.value, 'retros');
    state.baseLoaded = plans.status === 'fulfilled';
    fillPlanSelects();
    fillRetroSelects();
  }
  async function reloadPlansAndRetros() {
    const [plans, retros] = await Promise.all([api('/api/plans'), api('/api/retros')]);
    state.plans = listOf(plans, 'plans');
    state.retros = listOf(retros, 'retros');
    state.baseLoaded = true;
    fillPlanSelects();
    fillRetroSelects();
  }
  const planById = (id) => state.plans.find((p) => String(p.id) === String(id));
  const retroById = (id) => state.retros.find((r) => String(r.id) === String(id));

  function fillPlanSelects() {
    for (const id of ['do-plan', 'see-plan']) {
      const s = $(id);
      const key = id === 'do-plan' ? 'doPlanId' : 'seePlanId';
      clear(s);
      if (!state.plans.length) {
        s.appendChild(h('option', { value: '', text: '먼저 계획 탭에서 계획을 만드세요.' }));
        s.disabled = true;
        state[key] = null;
        continue;
      }
      s.disabled = false;
      for (const p of state.plans) s.appendChild(h('option', { value: String(p.id), text: `${p.title} (${p.period_start} ~ ${p.period_end})` }));
      if (!planById(state[key])) state[key] = state.plans[0].id;
      s.value = String(state[key]);
    }
  }
  function retroLabel(r) {
    const plan = planById(r.plan_id);
    const text = String(r.improvement || '');
    const short = text.length > 50 ? text.slice(0, 50) + '…' : text;
    return `${short}${plan ? ` (${plan.title} 회고)` : ''}`;
  }
  function fillRetroSelects() {
    for (const s of document.querySelectorAll('select[data-retro-select]')) {
      const cur = s.value;
      clear(s);
      s.appendChild(h('option', { value: '', text: '반영하지 않음' }));
      for (const r of state.retros) s.appendChild(h('option', { value: String(r.id), text: retroLabel(r) }));
      s.value = retroById(cur) ? cur : '';
    }
  }

  /* ---------- 탭과 주소(hash) ---------- */
  function parseHash() {
    const raw = location.hash.replace(/^#/, '');
    const i = raw.indexOf('?');
    const name = i < 0 ? raw : raw.slice(0, i);
    const params = new URLSearchParams(i < 0 ? '' : raw.slice(i + 1));
    return { tab: TABS.includes(name) ? name : 'plan', params };
  }
  function selectTab(tab) {
    for (const t of TABS) {
      const b = $('tab-' + t);
      const on = t === tab;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      $('panel-' + t).hidden = !on;
    }
  }
  function setupTabs() {
    const list = $('main-tabs');
    list.addEventListener('click', (e) => {
      const b = e.target.closest('[role="tab"]');
      if (!b) return;
      const tab = b.id.replace('tab-', '');
      if (parseHash().tab === tab && location.hash) return;
      location.hash = '#' + tab;
    });
    list.addEventListener('keydown', (e) => {
      const idx = TABS.indexOf(parseHash().tab);
      let next = null;
      if (e.key === 'ArrowRight') next = (idx + 1) % TABS.length;
      else if (e.key === 'ArrowLeft') next = (idx + TABS.length - 1) % TABS.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = TABS.length - 1;
      if (next === null) return;
      e.preventDefault();
      location.hash = '#' + TABS[next];
      $('tab-' + TABS[next]).focus();
    });
  }
  function replaceHash(h2) { history.replaceState(null, '', location.pathname + location.search + h2); }

  async function route() {
    const { tab, params } = parseHash();
    selectTab(tab);
    if (tab === 'plan') await showPlanTab(params);
    else if (tab === 'do') await showDoTab(params);
    else if (tab === 'see') await showSeeTab(params);
    else await showObsTab();
  }

  /* =====================================================
   * 계획(Plan)
   * ===================================================== */
  function planForm({ values = {}, submitLabel, onSubmit, onCancel, withRetro }) {
    const f = {
      title: input('text', values.title, { maxlength: 200, autocomplete: 'off', placeholder: '예: 자격증 필기 1회독' }),
      start: input('date', values.period_start),
      end: input('date', values.period_end),
      priority: select(priorityOptions(), values.priority || 2),
      criteria: h('textarea', { class: 'textarea', rows: 3, maxlength: 1000, placeholder: '예: 기출 3회분 70점 이상' }),
      minutes: input('number', values.estimated_minutes, { min: 0, step: 1, inputmode: 'numeric', placeholder: '예: 600' }),
    };
    f.criteria.value = values.success_criteria || '';
    const form = h('form', { class: 'form-grid', novalidate: true },
      field('제목', f.title, { wide: true }),
      field('기간 시작', f.start),
      field('기간 끝', f.end),
      field('우선순위', f.priority),
      field('예상 시간(분)', f.minutes),
      field('성공 기준', f.criteria, { wide: true }));
    if (withRetro) {
      f.retro = h('select', { class: 'select', 'data-retro-select': '' });
      form.appendChild(field('반영한 회고 개선점', f.retro, { wide: true, optional: true, hint: '지난 회고에서 남긴 개선점을 이번 계획에 반영했다면 고르세요.' }));
    }
    const submit = h('button', { type: 'submit', class: 'primary-btn' }, submitLabel);
    form.appendChild(h('div', { class: 'form-actions field-wide' }, submit, onCancel ? btn('취소', onCancel, 'ghost-btn') : null));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      let body;
      try {
        const title = f.title.value.trim();
        if (!title) throw new FormError('제목을 입력하세요.');
        if (!f.start.value || !f.end.value) throw new FormError('기간 시작과 끝을 모두 고르세요.');
        if (f.start.value > f.end.value) throw new FormError('기간 끝은 시작과 같거나 뒤여야 합니다.');
        const criteria = f.criteria.value.trim();
        if (!criteria) throw new FormError('성공 기준을 입력하세요.');
        const min = f.minutes.value.trim();
        if (!/^\d+$/.test(min)) throw new FormError('예상 시간은 0 이상의 정수(분)로 입력하세요.');
        body = {
          title, period_start: f.start.value, period_end: f.end.value,
          priority: Number(f.priority.value), success_criteria: criteria, estimated_minutes: Number(min),
        };
        if (f.retro) body.applied_retro_id = f.retro.value ? Number(f.retro.value) : null;
      } catch (err) {
        formMsg(form, err.message);
        return;
      }
      formMsg(form, '');
      await busy(submit, '저장 중…', async () => {
        try { await onSubmit(body, form); } catch (err) { formMsg(form, err.message); fail(err); }
      });
    });
    form._fields = f;
    return form;
  }

  let createPlanForm = null;
  function setupPlanForm() {
    createPlanForm = planForm({
      submitLabel: '계획 저장',
      withRetro: true,
      onSubmit: async (body, form) => {
        await api('/api/plans', { method: 'POST', body });
        form.reset();
        form._fields.priority.value = '2';
        say('계획을 저장했습니다. 최초 계획도 함께 보관했습니다.');
        await reloadPlansAndRetros();
        renderPlanList();
      },
    });
    $('plan-form-slot').appendChild(createPlanForm);
    fillRetroSelects();
  }

  async function showPlanTab(params) {
    renderPlanList();
    const retroId = params.get('retro');
    if (retroId) {
      const f = createPlanForm._fields;
      fillRetroSelects();
      if (retroById(retroId)) {
        f.retro.value = String(retroId);
        say('선택한 개선점을 반영하도록 골라 두었습니다. 새 계획 내용을 입력하세요.');
      }
      replaceHash('#plan');
      $('plan-form-title').scrollIntoView({ block: 'start' });
      f.title.focus();
    }
  }

  function renderPlanList() {
    const box = $('plan-list');
    clear(box);
    if (!state.baseLoaded) {
      box.appendChild(h('p', { class: 'empty', text: '계획을 불러오지 못했습니다. 위의 다시 시도 버튼을 누르세요.' }));
      return;
    }
    if (!state.plans.length) {
      box.appendChild(h('p', { class: 'empty', text: '아직 계획이 없습니다. 새 계획 만들기 양식으로 첫 계획을 만드세요.' }));
      return;
    }
    for (const p of state.plans) box.appendChild(planCard(p));
  }

  function appliedText(p) {
    if (!p.applied_retro_id) return null;
    const r = retroById(p.applied_retro_id);
    return (r && r.improvement) || p.applied_retro_improvement || p.applied_improvement || `개선점 #${p.applied_retro_id}`;
  }

  function planCard(p) {
    const editing = state.editingPlanId === p.id;
    const revOpen = state.openRevisions.has(p.id);
    const revCount = p.revision_count || 1;
    const revId = uid('rev');
    const applied = appliedText(p);
    const card = h('article', { class: 'card plan-card', dataset: { planId: String(p.id) } },
      h('div', { class: 'card-head' },
        h('h3', { class: 'plan-title', text: p.title }),
        h('span', { class: 'badge prio-' + p.priority, text: '우선순위 ' + (PRIORITY[p.priority] || p.priority) })),
      h('dl', { class: 'meta-grid' },
        h('div', null, h('dt', { text: '기간' }), h('dd', { text: `${p.period_start} ~ ${p.period_end}` })),
        h('div', null, h('dt', { text: '예상 시간' }), h('dd', { text: `${p.estimated_minutes}분` })),
        h('div', { class: 'meta-wide' }, h('dt', { text: '성공 기준' }), h('dd', { class: 'pre', text: p.success_criteria || '-' }))),
      applied ? h('p', { class: 'applied' }, h('strong', { text: '반영한 개선점: ' }), applied) : null,
      h('div', { class: 'actions' },
        btn(editing ? '수정 닫기' : '수정', () => { state.editingPlanId = editing ? null : p.id; renderPlanList(); focusPlan(p.id, editing ? '.js-edit' : 'input'); },
          'soft-btn soft-btn-sm js-edit', { 'aria-expanded': editing ? 'true' : 'false' }),
        btn(`수정 이력 (${revCount})`, () => toggleRevisions(p.id), 'soft-btn soft-btn-sm js-rev', { 'aria-expanded': revOpen ? 'true' : 'false', 'aria-controls': revId }),
        h('a', { class: 'link-btn', href: `#do?plan=${p.id}` }, '할 일 보기'),
        h('a', { class: 'link-btn', href: `#see?plan=${p.id}` }, '회고 보기')));
    if (editing) {
      card.appendChild(h('div', { class: 'inline-box' },
        h('h4', { class: 'box-title', text: '계획 수정' }),
        h('p', { class: 'hint', text: '수정해도 최초 계획은 그대로 남고, 수정 이력에 새 버전이 쌓입니다.' }),
        planForm({
          values: p, submitLabel: '수정 저장',
          onCancel: () => { state.editingPlanId = null; renderPlanList(); focusPlan(p.id, '.js-edit'); },
          onSubmit: async (body) => {
            await api(`/api/plans/${p.id}`, { method: 'PUT', body });
            state.editingPlanId = null;
            state.revCache.delete(p.id);
            say('계획을 수정했습니다. 수정 이력에 새 버전을 추가했습니다.');
            await reloadPlansAndRetros();
            renderPlanList();
            focusPlan(p.id, '.js-edit');
          },
        })));
    }
    if (revOpen) {
      const slot = h('div', { class: 'inline-box rev-box', id: revId });
      card.appendChild(slot);
      renderRevisions(p.id, slot);
    }
    return card;
  }
  function focusPlan(id, sel) {
    const el = document.querySelector(`[data-plan-id="${id}"] ${sel}`);
    if (el) el.focus();
  }
  function toggleRevisions(id) {
    if (state.openRevisions.has(id)) state.openRevisions.delete(id); else state.openRevisions.add(id);
    renderPlanList();
    focusPlan(id, '.js-rev');
  }
  async function renderRevisions(planId, slot) {
    setKids(slot, h('h4', { class: 'box-title', text: '수정 이력' }), h('p', { class: 'muted', text: '불러오는 중입니다.' }));
    let revs = state.revCache.get(planId);
    if (!revs) {
      try {
        revs = listOf(await api(`/api/plans/${planId}/revisions`), 'revisions');
        revs.sort((a, b) => a.revision_no - b.revision_no);
        state.revCache.set(planId, revs);
      } catch (e) {
        setKids(slot, h('h4', { class: 'box-title', text: '수정 이력' }), h('p', { class: 'form-error', text: e.message }));
        return;
      }
    }
    const rows = [
      ['제목', (r) => r.title],
      ['기간', (r) => `${r.period_start} ~ ${r.period_end}`],
      ['우선순위', (r) => PRIORITY[r.priority] || String(r.priority)],
      ['성공 기준', (r) => r.success_criteria || '-'],
      ['예상 시간', (r) => `${r.estimated_minutes}분`],
      ['기록 시각', (r) => fmtTime(r.revised_at)],
    ];
    const table = h('table', { class: 'rev-table' },
      h('caption', { class: 'sr-only', text: '계획 수정 이력. 열마다 한 버전입니다.' }),
      h('thead', null, h('tr', null, h('th', { scope: 'col', text: '항목' }),
        revs.map((r) => h('th', { scope: 'col', class: r.revision_no === 1 ? 'rev-origin' : '' },
          r.revision_no === 1 ? '최초 계획' : `수정 ${r.revision_no - 1}회차`,
          h('span', { class: 'rev-no', text: `버전 ${r.revision_no}` }))))),
      h('tbody', null, rows.map(([label, get], ri) => h('tr', null,
        h('th', { scope: 'row', text: label }),
        revs.map((r, i) => {
          const v = get(r);
          const changed = ri < 5 && i > 0 && v !== get(revs[i - 1]);
          return h('td', { class: (r.revision_no === 1 ? 'rev-origin ' : '') + (changed ? 'changed' : '') },
            h('span', { class: 'pre', text: v }), changed ? h('span', { class: 'chg-mark', text: '바뀜' }) : null);
        })))));
    setKids(slot,
      h('h4', { class: 'box-title', text: '수정 이력' }),
      h('p', { class: 'hint', text: '최초 계획은 수정해도 바뀌지 않습니다. 바로 앞 버전과 달라진 칸에는 "바뀜" 표시가 있습니다.' }),
      h('div', { class: 'table-scroll', tabindex: 0, role: 'region', 'aria-label': '수정 이력 표' }, table));
  }

  /* =====================================================
   * 할 일·실행(Do)
   * ===================================================== */
  const tb = {};
  function setupDo() {
    $('do-plan').addEventListener('change', (e) => {
      state.doPlanId = Number(e.target.value) || e.target.value;
      replaceHash('#do?plan=' + state.doPlanId);
      resetTodoUi();
      loadTodos();
    });

    // 할 일 추가 양식
    const f = {
      title: input('text', '', { maxlength: 200, autocomplete: 'off', placeholder: '예: 1과목 기출 풀기' }),
      due: input('date', ''),
      priority: select(priorityOptions(), 2),
      tags: input('text', '', { placeholder: '예: 공부, 기출', autocomplete: 'off' }),
      minutes: input('number', '', { min: 0, step: 1, inputmode: 'numeric', placeholder: '예: 60' }),
    };
    const submit = h('button', { type: 'submit', class: 'primary-btn' }, '할 일 추가');
    const form = h('form', { class: 'form-grid form-grid-5', novalidate: true },
      field('제목', f.title, { wide: true }),
      field('마감일', f.due, { optional: true }),
      field('우선순위', f.priority),
      field('태그(쉼표 구분)', f.tags, { optional: true }),
      field('예상 시간(분)', f.minutes),
      h('div', { class: 'form-actions field-wide' }, submit));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.doPlanId) { formMsg(form, '먼저 계획 탭에서 계획을 만드세요.'); return; }
      let body;
      try {
        body = readTodoFields(f);
        body.plan_id = Number(state.doPlanId);
      } catch (err) { formMsg(form, err.message); return; }
      formMsg(form, '');
      await busy(submit, '저장 중…', async () => {
        try {
          await api('/api/todos', { method: 'POST', body });
          form.reset();
          f.priority.value = '2';
          say('할 일을 추가했습니다.');
          await loadTodos();
          f.title.focus();
        } catch (err) { formMsg(form, err.message); fail(err); }
      });
    });
    $('todo-form-slot').appendChild(form);

    // 검색·필터·정렬 도구
    tb.q = input('search', '', { placeholder: '제목이나 태그로 검색', autocomplete: 'off' });
    tb.status = select([['', '전체'], ['open', '진행 중'], ['done', '완료']], '');
    tb.priority = select([['', '전체'], [1, '높음'], [2, '보통'], [3, '낮음']], '');
    tb.tag = input('text', '', { placeholder: '태그 하나', autocomplete: 'off' });
    tb.overdue = h('input', { type: 'checkbox', class: 'check', id: uid('f') });
    tb.sort = select([['due_date', '마감일'], ['priority', '우선순위'], ['created_at', '생성일'], ['title', '제목']], 'due_date');
    tb.order = select([['asc', '오름차순'], ['desc', '내림차순']], 'asc');
    append($('todo-toolbar'), [
      field('검색', tb.q, { wide: true }),
      field('상태', tb.status),
      field('우선순위', tb.priority),
      field('태그', tb.tag),
      field('정렬 기준', tb.sort),
      field('정렬 방향', tb.order),
      h('div', { class: 'field field-check' }, h('label', { class: 'check-label', for: tb.overdue.id }, tb.overdue, '지연만 보기')),
    ]);
    let t = null;
    const later = () => { clearTimeout(t); t = setTimeout(loadTodos, 250); };
    tb.q.addEventListener('input', later);
    tb.tag.addEventListener('input', later);
    for (const el of [tb.status, tb.priority, tb.overdue, tb.sort, tb.order]) el.addEventListener('change', () => loadTodos());
  }

  function readTodoFields(f) {
    const title = f.title.value.trim();
    if (!title) throw new FormError('제목을 입력하세요.');
    const tags = f.tags.value.split(',').map((s) => s.trim()).filter(Boolean);
    if (tags.length > 10) throw new FormError('태그는 10개까지 넣을 수 있습니다.');
    if (tags.some((s) => s.length > 30)) throw new FormError('태그 하나는 30자까지 쓸 수 있습니다.');
    const min = f.minutes.value.trim();
    if (!/^\d+$/.test(min)) throw new FormError('예상 시간은 0 이상의 정수(분)로 입력하세요.');
    return {
      title, due_date: f.due.value || null, priority: Number(f.priority.value),
      tags: Array.from(new Set(tags)), estimated_minutes: Number(min),
    };
  }

  function resetTodoUi() { state.editingTodoId = null; state.confirmTodoId = null; state.loggingTodoId = null; }

  async function showDoTab(params) {
    const p = params.get('plan');
    if (p && planById(p)) {
      if (String(state.doPlanId) !== String(p)) resetTodoUi();
      state.doPlanId = planById(p).id;
      $('do-plan').value = String(state.doPlanId);
    }
    await loadTodos();
  }

  function sortText(sort) {
    const key = (sort && sort.key) || tb.sort.value;
    const order = (sort && sort.order) || tb.order.value;
    const tie = (sort && sort.tiebreaker) || 'id asc';
    const tieText = /^id\s+asc$/i.test(tie) ? '같으면 등록 순서(id)' : `같으면 ${tie}`;
    let s = `정렬: ${SORT_LABEL[key] || key} ${ORDER_LABEL[order] || order} · ${tieText}`;
    if (key === 'due_date') s += ' · 마감일 없는 할 일은 맨 뒤';
    return s;
  }

  async function loadTodos() {
    const list = $('todo-list');
    if (!state.doPlanId) {
      setKids(list, h('li', { class: 'empty', text: '먼저 계획 탭에서 계획을 만드세요.' }));
      $('sort-text').textContent = '';
      $('todo-count').textContent = '';
      return;
    }
    const token = ++state.todoReq;
    list.setAttribute('aria-busy', 'true');
    if (!state.todos.length) setKids(list, h('li', { class: 'empty', text: '불러오는 중입니다.' }));
    let res;
    try {
      res = await api('/api/todos' + qs({
        plan_id: state.doPlanId, q: tb.q.value.trim(), status: tb.status.value, priority: tb.priority.value,
        tag: tb.tag.value.trim(), overdue: tb.overdue.checked ? 1 : '', sort: tb.sort.value, order: tb.order.value,
      }));
    } catch (e) {
      if (token !== state.todoReq) return;
      list.removeAttribute('aria-busy');
      setKids(list, h('li', { class: 'empty error-text', text: e.message }));
      return;
    }
    if (token !== state.todoReq) return;
    list.removeAttribute('aria-busy');
    state.todos = listOf(res, 'todos');
    $('sort-text').textContent = sortText(res && res.sort);
    $('todo-count').textContent = `${state.todos.length}개`;
    renderTodos();
  }

  function renderTodos() {
    const list = $('todo-list');
    clear(list);
    if (!state.todos.length) {
      const filtered = tb.q.value || tb.status.value || tb.priority.value || tb.tag.value || tb.overdue.checked;
      list.appendChild(h('li', { class: 'empty', text: filtered ? '조건에 맞는 할 일이 없습니다.' : '아직 할 일이 없습니다. 위 양식으로 추가하세요.' }));
      return;
    }
    for (const t of state.todos) list.appendChild(todoItem(t));
  }
  function focusTodo(id, sel) {
    const el = document.querySelector(`[data-todo-id="${id}"] ${sel}`);
    if (el) el.focus();
  }

  function todoItem(t) {
    const done = t.status === 'done';
    const delayed = !done && t.due_date && t.due_date < today();
    const tags = tagsOf(t);
    const pending = state.pendingComplete.has(t.id);
    const li = h('li', { class: 'todo' + (done ? ' is-done' : ''), dataset: { todoId: String(t.id) } });
    const toggle = (key, sel) => () => {
      state[key] = state[key] === t.id ? null : t.id;
      renderTodos();
      focusTodo(t.id, state[key] === t.id ? sel : `.js-${key}`);
    };
    append(li, [
      h('div', { class: 'todo-head' },
        h('span', { class: 'badge ' + (done ? 'badge-done' : 'badge-open'), text: done ? '완료' : '진행 중' }),
        delayed ? h('span', { class: 'badge badge-late', text: '지연' }) : null,
        h('h3', { class: 'todo-title', text: t.title })),
      h('div', { class: 'todo-meta' },
        h('span', null, '마감일 ', h('b', { text: t.due_date || '없음' })),
        h('span', null, '우선순위 ', h('b', { text: PRIORITY[t.priority] || String(t.priority) })),
        h('span', null, '예상 ', h('b', { text: `${t.estimated_minutes}분` })),
        tags.length ? h('span', { class: 'tags' }, tags.map((g) => h('span', { class: 'tag', text: '#' + g }))) : null),
      h('div', { class: 'actions' },
        btn('수정', toggle('editingTodoId', 'input'), 'soft-btn soft-btn-sm js-editingTodoId', { 'aria-expanded': state.editingTodoId === t.id ? 'true' : 'false' }),
        done
          ? btn('완료 취소', (e) => reopenTodo(t, e.currentTarget), 'soft-btn soft-btn-sm js-complete')
          : btn(pending ? '처리 중…' : '완료', (e) => completeTodo(t, e.currentTarget), 'primary-btn primary-btn-sm js-complete', { disabled: pending }),
        btn('실행 기록 추가', toggle('loggingTodoId', 'input'), 'soft-btn soft-btn-sm js-loggingTodoId', { 'aria-expanded': state.loggingTodoId === t.id ? 'true' : 'false' }),
        btn('삭제', toggle('confirmTodoId', '.js-confirm-yes'), 'ghost-btn ghost-danger js-confirmTodoId')),
    ]);
    if (state.confirmTodoId === t.id) li.appendChild(confirmBox(t));
    if (state.editingTodoId === t.id) li.appendChild(todoEditForm(t, tags));
    if (state.loggingTodoId === t.id) li.appendChild(runLogForm(t));
    const logs = h('div', { class: 'runlogs' }, h('h4', { class: 'box-title', text: '실행 기록' }), h('p', { class: 'muted', text: '불러오는 중입니다.' }));
    li.appendChild(logs);
    loadRunLogs(t.id, logs);
    return li;
  }

  function confirmBox(t) {
    return h('div', { class: 'confirm-box', role: 'group', 'aria-label': '삭제 확인' },
      h('p', null, '“', h('b', { text: t.title }), '” 할 일을 삭제할까요? 목록과 회고 집계에서 빠집니다.'),
      h('div', { class: 'actions' },
        btn('삭제', async (e) => {
          await busy(e.currentTarget, '삭제 중…', async () => {
            try {
              await api(`/api/todos/${t.id}`, { method: 'DELETE' });
              state.confirmTodoId = null;
              say('할 일을 삭제했습니다.');
              await loadTodos();
              $('todo-list-title').focus();
            } catch (err) { fail(err); }
          });
        }, 'danger-btn js-confirm-yes'),
        btn('취소', () => { state.confirmTodoId = null; renderTodos(); focusTodo(t.id, '.js-confirmTodoId'); }, 'ghost-btn')));
  }

  function todoEditForm(t, tags) {
    const f = {
      title: input('text', t.title, { maxlength: 200, autocomplete: 'off' }),
      due: input('date', t.due_date || ''),
      priority: select(priorityOptions(), t.priority),
      tags: input('text', tags.join(', '), { autocomplete: 'off' }),
      minutes: input('number', t.estimated_minutes, { min: 0, step: 1, inputmode: 'numeric' }),
    };
    const submit = h('button', { type: 'submit', class: 'primary-btn primary-btn-sm' }, '수정 저장');
    const form = h('form', { class: 'inline-box form-grid form-grid-5', novalidate: true },
      h('h4', { class: 'box-title field-wide', text: '할 일 수정' }),
      field('제목', f.title, { wide: true }),
      field('마감일', f.due, { optional: true }),
      field('우선순위', f.priority),
      field('태그(쉼표 구분)', f.tags, { optional: true }),
      field('예상 시간(분)', f.minutes),
      h('div', { class: 'form-actions field-wide' }, submit,
        btn('취소', () => { state.editingTodoId = null; renderTodos(); focusTodo(t.id, '.js-editingTodoId'); }, 'ghost-btn')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      let body;
      try { body = readTodoFields(f); } catch (err) { formMsg(form, err.message); return; }
      await busy(submit, '저장 중…', async () => {
        try {
          await api(`/api/todos/${t.id}`, { method: 'PUT', body });
          state.editingTodoId = null;
          say('할 일을 수정했습니다.');
          await loadTodos();
          focusTodo(t.id, '.js-editingTodoId');
        } catch (err) { formMsg(form, err.message); fail(err); }
      });
    });
    return form;
  }

  function newKey() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const x = Array.from(b, (n) => n.toString(16).padStart(2, '0')).join('');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  }

  // 완료: 할 일마다 Idempotency-Key를 한 번 만들고, 이 화면을 보는 동안 계속 다시 씁니다.
  async function completeTodo(t, button) {
    if (state.pendingComplete.has(t.id)) return;
    let key = state.idemKeys.get(t.id);
    if (!key) { key = newKey(); state.idemKeys.set(t.id, key); }
    state.pendingComplete.add(t.id);
    button.disabled = true;
    button.textContent = '처리 중…';
    try {
      const r = await api(`/api/todos/${t.id}/complete`, { method: 'POST', headers: { 'Idempotency-Key': key } });
      say(r && r.created === false ? '이미 완료된 할 일입니다.' : '완료로 표시했습니다.');
    } catch (e) {
      fail(e);
    } finally {
      state.pendingComplete.delete(t.id);
    }
    await loadTodos();
    focusTodo(t.id, '.js-complete');
  }
  async function reopenTodo(t, button) {
    await busy(button, '처리 중…', async () => {
      try {
        await api(`/api/todos/${t.id}/reopen`, { method: 'POST' });
        say('완료를 취소했습니다.');
      } catch (e) { fail(e); }
    });
    await loadTodos();
    focusTodo(t.id, '.js-complete');
  }

  function runLogForm(t) {
    const start = input('datetime-local', '');
    const end = input('datetime-local', '');
    const blocker = h('textarea', { class: 'textarea', rows: 2, maxlength: 1000, placeholder: '예: 자료를 찾지 못해 30분 멈춤' });
    const calc = h('p', { class: 'calc', 'aria-live': 'polite', text: '실제 시간: 시작과 끝을 고르면 자동으로 계산합니다.' });
    const update = () => {
      const a = kstLocalToIso(start.value), b = kstLocalToIso(end.value);
      if (!a || !b) { calc.textContent = '실제 시간: 시작과 끝을 고르면 자동으로 계산합니다.'; return; }
      const m = Math.round((Date.parse(b) - Date.parse(a)) / 60000);
      calc.textContent = m < 0 ? '종료 시각이 시작 시각보다 앞섭니다.' : `실제 시간: ${m}분 (자동 계산)`;
    };
    start.addEventListener('input', update);
    end.addEventListener('input', update);
    const submit = h('button', { type: 'submit', class: 'primary-btn primary-btn-sm' }, '실행 기록 저장');
    const form = h('form', { class: 'inline-box form-grid', novalidate: true },
      h('h4', { class: 'box-title field-wide', text: '실행 기록 추가' }),
      h('p', { class: 'note field-wide', text: '이 실행 기록은 계획 값을 바꾸지 않습니다. 시각은 서울 시간 기준입니다.' }),
      field('시작 시각', start),
      field('종료 시각', end),
      field('막힘 사유', blocker, { wide: true, optional: true }),
      h('div', { class: 'field-wide' }, calc),
      h('div', { class: 'form-actions field-wide' }, submit,
        btn('취소', () => { state.loggingTodoId = null; renderTodos(); focusTodo(t.id, '.js-loggingTodoId'); }, 'ghost-btn')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const a = kstLocalToIso(start.value), b = kstLocalToIso(end.value);
      if (!a || !b) { formMsg(form, '시작 시각과 종료 시각을 모두 고르세요.'); return; }
      if (b < a) { formMsg(form, '종료 시각은 시작 시각과 같거나 뒤여야 합니다.'); return; }
      formMsg(form, '');
      const body = { todo_id: t.id, started_at: a, ended_at: b };
      const bl = blocker.value.trim();
      if (bl) body.blocker = bl;
      await busy(submit, '저장 중…', async () => {
        try {
          await api('/api/run-logs', { method: 'POST', body });
          state.loggingTodoId = null;
          say('실행 기록을 저장했습니다.');
          renderTodos();
          focusTodo(t.id, '.js-loggingTodoId');
        } catch (err) { formMsg(form, err.message); fail(err); }
      });
    });
    return form;
  }

  async function loadRunLogs(todoId, box) {
    let logs;
    try {
      logs = listOf(await api('/api/run-logs' + qs({ todo_id: todoId })), 'run_logs', 'logs');
    } catch (e) {
      setKids(box, h('h4', { class: 'box-title', text: '실행 기록' }), h('p', { class: 'error-text', text: e.message }));
      return;
    }
    if (!logs.length) {
      setKids(box, h('h4', { class: 'box-title', text: '실행 기록' }), h('p', { class: 'muted', text: '아직 실행 기록이 없습니다.' }));
      return;
    }
    const total = logs.reduce((s, l) => s + (Number(l.actual_minutes) || 0), 0);
    setKids(box,
      h('h4', { class: 'box-title' }, `실행 기록 ${logs.length}건 · 실제 ${total}분`),
      h('ul', { class: 'log-list' }, logs.map((l) => h('li', { class: 'log' + (l.blocker ? ' has-blocker' : '') },
        h('span', null, h('span', { class: 'k', text: '시작 ' }), fmtTime(l.started_at)),
        h('span', null, h('span', { class: 'k', text: '종료 ' }), fmtTime(l.ended_at)),
        h('span', null, h('span', { class: 'k', text: '실제 ' }), `${l.actual_minutes}분`),
        h('span', { class: 'log-blocker' }, h('span', { class: 'k', text: '막힘 사유 ' }), l.blocker ? l.blocker : '없음')))));
  }

  /* =====================================================
   * 회고(See)
   * ===================================================== */
  function setupSee() {
    $('see-plan').addEventListener('change', (e) => {
      state.seePlanId = Number(e.target.value) || e.target.value;
      state.seeMetric = null;
      replaceHash('#see?plan=' + state.seePlanId);
      loadRetro();
    });
    const text = input('text', '', { maxlength: 1000, autocomplete: 'off', placeholder: '예: 할 일을 30분 단위로 더 잘게 나눈다' });
    const submit = h('button', { type: 'submit', class: 'primary-btn' }, '개선점 저장');
    const form = h('form', { class: 'retro-form', novalidate: true },
      field('다음 계획에 반영할 개선점 한 줄', text), h('div', { class: 'form-actions' }, submit));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.seePlanId) { formMsg(form, '먼저 계획 탭에서 계획을 만드세요.'); return; }
      const v = text.value.trim();
      if (!v) { formMsg(form, '개선점을 한 줄 입력하세요.'); return; }
      formMsg(form, '');
      await busy(submit, '저장 중…', async () => {
        try {
          await api('/api/retros', { method: 'POST', body: { plan_id: Number(state.seePlanId), improvement: v } });
          text.value = '';
          say('개선점을 저장했습니다. 다음 계획을 만들 때 고를 수 있습니다.');
          await reloadPlansAndRetros();
          renderRetroList();
        } catch (err) { formMsg(form, err.message); fail(err); }
      });
    });
    $('retro-form-slot').appendChild(form);
  }

  async function showSeeTab(params) {
    const p = params.get('plan');
    if (p && planById(p)) { state.seePlanId = planById(p).id; $('see-plan').value = String(state.seePlanId); }
    const m = params.get('metric');
    state.seeMetric = METRICS.some((x) => x.key === m) ? m : null;
    renderRetroList();
    await loadRetro({ focus: !!state.seeMetric });
  }

  async function loadRetro(opts = {}) {
    const grid = $('metric-grid');
    if (!state.seePlanId) {
      setKids(grid, h('p', { class: 'empty', text: '먼저 계획 탭에서 계획을 만드세요.' }));
      $('evidence').hidden = true;
      $('see-today').textContent = `오늘(서울 기준) ${today()}`;
      return;
    }
    const token = ++state.retroReq;
    grid.setAttribute('aria-busy', 'true');
    if (!state.retro) setKids(grid, h('p', { class: 'empty', text: '불러오는 중입니다.' }));
    let r;
    try {
      r = await api('/api/retro' + qs({ plan_id: state.seePlanId }));
    } catch (e) {
      if (token !== state.retroReq) return;
      grid.removeAttribute('aria-busy');
      setKids(grid, h('p', { class: 'empty error-text', text: e.message }));
      return;
    }
    if (token !== state.retroReq) return;
    grid.removeAttribute('aria-busy');
    state.retro = r;
    state.seeData = null;
    if (r && r.today) state.today = r.today;
    $('see-today').textContent = `오늘(서울 기준) ${today()}`;
    renderMetrics();
    if (state.seeMetric) await showEvidence(state.seeMetric, opts.focus);
    else $('evidence').hidden = true;
  }

  function metricValue(key) {
    const v = Number((state.retro && state.retro.metrics && state.retro.metrics[key]) || 0);
    return key === 'diff_minutes' ? `${signed(v)}분` : `${v}${METRICS.find((m) => m.key === key).unit}`;
  }

  function renderMetrics() {
    const grid = clear($('metric-grid'));
    for (const m of METRICS) {
      const ruleId = uid('rule');
      const on = state.seeMetric === m.key;
      const value = metricValue(m.key);
      const diffCls = m.key === 'diff_minutes' ? (value.startsWith('+') ? ' diff-over' : value.startsWith('-') ? ' diff-under' : '') : '';
      grid.appendChild(h('div', { class: 'metric' + (on ? ' is-active' : '') + diffCls },
        h('button', {
          type: 'button', class: 'metric-btn', 'aria-pressed': on ? 'true' : 'false', 'aria-controls': 'evidence',
          'aria-describedby': ruleId, dataset: { metric: m.key },
          onClick: () => { location.hash = `#see?plan=${state.seePlanId}&metric=${m.key}`; },
        }, h('span', { class: 'metric-label', text: m.label }), h('span', { class: 'metric-value', text: value })),
        h('p', { class: 'metric-rule', id: ruleId, text: m.rule })));
    }
  }

  async function ensureSeeData(needLogs) {
    const planId = state.seePlanId;
    if (!state.seeData || state.seeData.planId !== planId) {
      const todos = listOf(await api('/api/todos' + qs({ plan_id: planId, sort: 'created_at', order: 'asc' })), 'todos');
      state.seeData = { planId, todos, logs: null };
    }
    if (needLogs && !state.seeData.logs) {
      const lists = await Promise.all(state.seeData.todos.map((t) => api('/api/run-logs' + qs({ todo_id: t.id })).then((r) => listOf(r, 'run_logs', 'logs'))));
      state.seeData.logs = lists.flat();
    }
    return state.seeData;
  }

  async function showEvidence(key, focus) {
    const m = METRICS.find((x) => x.key === key);
    const sec = $('evidence');
    const body = $('evidence-body');
    sec.hidden = false;
    $('evidence-title').textContent = `근거 기록: ${m.label} ${metricValue(key)}`;
    $('evidence-rule').textContent = m.rule;
    setKids(body, h('p', { class: 'muted', text: '불러오는 중입니다.' }));
    if (focus) { sec.scrollIntoView({ block: 'start' }); $('evidence-title').focus({ preventScroll: true }); }
    const ev = (state.retro && state.retro.evidence) || {};
    try {
      const data = await ensureSeeData(key === 'actual_minutes' || key === 'blocked_count' || key === 'diff_minutes');
      if (key === 'diff_minutes') {
        const mt = state.retro.metrics || {};
        setKids(body,
          h('p', { class: 'calc-line', text: `실제 ${mt.actual_minutes || 0}분 − 예상 ${mt.estimated_minutes || 0}분 = ${signed(mt.diff_minutes)}분` }),
          h('h3', { class: 'list-title', text: `예상 시간 근거 (할 일 ${(ev.estimated_minutes || []).length}건)` }),
          todoEvidence(ev.estimated_minutes || [], data, 'estimated_minutes'),
          h('h3', { class: 'list-title', text: `실제 시간 근거 (실행 기록 ${(ev.actual_minutes || []).length}건)` }),
          logEvidence(ev.actual_minutes || [], data));
      } else if (m.kind === 'log') {
        setKids(body, logEvidence(ev[key] || [], data));
      } else {
        setKids(body, todoEvidence(ev[key] || [], data, key));
      }
    } catch (e) {
      setKids(body, h('p', { class: 'error-text', text: e.message }));
    }
    if (focus) { sec.scrollIntoView({ block: 'start' }); $('evidence-title').focus({ preventScroll: true }); }
  }

  function todoEvidence(ids, data, key) {
    if (!ids.length) return h('p', { class: 'empty', text: '해당하는 기록이 없습니다.' });
    const byId = new Map(data.todos.map((t) => [String(t.id), t]));
    return h('ul', { class: 'ev-list' }, ids.map((id) => {
      const t = byId.get(String(id));
      if (!t) return h('li', { class: 'ev' }, h('span', { class: 'ev-id', text: `할 일 #${id}` }), h('span', { class: 'muted', text: '목록에서 찾지 못했습니다.' }));
      const blockers = key === 'blocked_count' && data.logs ? data.logs.filter((l) => String(l.todo_id) === String(id) && l.blocker) : [];
      return h('li', { class: 'ev' },
        h('div', { class: 'ev-head' }, h('span', { class: 'ev-id', text: `할 일 #${t.id}` }), h('b', { class: 'ev-title', text: t.title })),
        h('div', { class: 'todo-meta' },
          h('span', null, '상태 ', h('b', { text: t.status === 'done' ? '완료' : '진행 중' })),
          h('span', null, '마감일 ', h('b', { text: t.due_date || '없음' })),
          h('span', null, '예상 ', h('b', { text: `${t.estimated_minutes}분` }))),
        blockers.length ? h('ul', { class: 'ev-sub' }, blockers.map((l) => h('li', null, `막힘 사유: ${l.blocker} (${fmtTime(l.started_at)})`))) : null);
    }));
  }
  function logEvidence(ids, data) {
    if (!ids.length) return h('p', { class: 'empty', text: '해당하는 기록이 없습니다.' });
    const byId = new Map((data.logs || []).map((l) => [String(l.id), l]));
    const todoTitle = new Map(data.todos.map((t) => [String(t.id), t.title]));
    return h('ul', { class: 'ev-list' }, ids.map((id) => {
      const l = byId.get(String(id));
      if (!l) return h('li', { class: 'ev' }, h('span', { class: 'ev-id', text: `실행 기록 #${id}` }), h('span', { class: 'muted', text: '목록에서 찾지 못했습니다.' }));
      return h('li', { class: 'ev' },
        h('div', { class: 'ev-head' }, h('span', { class: 'ev-id', text: `실행 기록 #${l.id}` }), h('b', { class: 'ev-title', text: todoTitle.get(String(l.todo_id)) || `할 일 #${l.todo_id}` })),
        h('div', { class: 'todo-meta' },
          h('span', null, '시작 ', h('b', { text: fmtTime(l.started_at) })),
          h('span', null, '종료 ', h('b', { text: fmtTime(l.ended_at) })),
          h('span', null, '실제 ', h('b', { text: `${l.actual_minutes}분` })),
          h('span', null, '막힘 사유 ', h('b', { text: l.blocker || '없음' }))));
    }));
  }

  function appliedPlansFor(r) {
    const map = new Map();
    for (const p of state.plans) if (String(p.applied_retro_id) === String(r.id)) map.set(String(p.id), p);
    const fromApi = [].concat(r.applied_plans || [], r.applied_plan ? [r.applied_plan] : []);
    for (const p of fromApi) if (p && p.id !== undefined && !map.has(String(p.id))) map.set(String(p.id), p);
    if (r.applied_plan_id && !map.has(String(r.applied_plan_id))) map.set(String(r.applied_plan_id), { id: r.applied_plan_id, title: r.applied_plan_title || `계획 #${r.applied_plan_id}` });
    return Array.from(map.values());
  }

  function renderRetroList() {
    const list = clear($('retro-list'));
    const mine = state.retros.filter((r) => String(r.plan_id) === String(state.seePlanId));
    if (!mine.length) { list.appendChild(h('li', { class: 'empty', text: '아직 남긴 개선점이 없습니다.' })); return; }
    for (const r of mine) {
      const applied = appliedPlansFor(r);
      list.appendChild(h('li', { class: 'retro' },
        h('p', { class: 'retro-text', text: r.improvement }),
        h('p', { class: 'muted small', text: `작성 ${fmtTime(r.created_at)}` }),
        applied.length
          ? h('p', { class: 'retro-applied' }, h('span', { class: 'badge badge-done', text: '반영됨' }), ' 반영한 계획: ',
            applied.map((p, i) => [i ? ', ' : '', h('a', { href: `#do?plan=${p.id}`, text: p.title || `계획 #${p.id}` })]))
          : h('div', { class: 'retro-applied' }, h('span', { class: 'badge badge-open', text: '아직 반영 안 됨' }),
            h('a', { class: 'link-btn', href: `#plan?retro=${r.id}` }, '이 개선점으로 다음 계획 만들기'))));
    }
  }

  /* =====================================================
   * 5일 관찰
   * ===================================================== */
  function addDaysStr(d, n) {
    return new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  }
  function avgText(v) { return v === null || v === undefined ? '-' : `${Number(v).toFixed(1)}개`; }

  const obsF = {};
  function setupObs() {
    // 기록 양식: 규칙 단계 + 메모 → 오늘 기록
    obsF.phase = select([['before', PHASE.before], ['after', PHASE.after]], 'before');
    obsF.note = input('text', '', { maxlength: 200, autocomplete: 'off', placeholder: '예: 오전에 회의가 많았음' });
    const submit = h('button', { type: 'submit', class: 'primary-btn' }, '오늘 관찰 기록 남기기');
    const form = h('form', { class: 'form-grid obs-form', novalidate: true },
      field('규칙 단계', obsF.phase, { hint: '규칙을 바꾸기 전이면 변경 전 규칙을 고르세요.' }),
      field('메모', obsF.note, { optional: true }),
      h('div', { class: 'form-actions field-wide' }, submit));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      formMsg(form, '');
      await busy(submit, '기록 중…', async () => {
        try {
          const body = { rule_phase: obsF.phase.value };
          const note = obsF.note.value.trim();
          if (note) body.note = note;
          const r = await api('/api/observations/today', { method: 'POST', body });
          obsF.note.value = '';
          const v = r && r.item ? r.item.value : 0;
          say(r && r.created === false ? `오늘 기록을 ${v}개로 덮어썼습니다.` : `오늘 기록을 남겼습니다. 완료한 할 일 ${v}개입니다.`);
          await loadObs();
        } catch (err) { formMsg(form, err.message); fail(err); }
      });
    });

    // 지난 날짜 기록 (오늘 포함 최근 7일)
    obsF.date = input('date', '');
    obsF.pastPhase = select([['before', PHASE.before], ['after', PHASE.after]], 'before');
    const pastBtn = h('button', { type: 'submit', class: 'soft-btn' }, '이 날짜로 기록');
    const past = h('form', { class: 'form-grid', novalidate: true },
      field('날짜', obsF.date, { hint: '오늘을 포함해 최근 7일만 고를 수 있습니다.' }),
      field('규칙 단계', obsF.pastPhase),
      h('div', { class: 'form-actions field-wide' }, pastBtn));
    past.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!obsF.date.value) { formMsg(past, '날짜를 고르세요.'); return; }
      formMsg(past, '');
      await busy(pastBtn, '기록 중…', async () => {
        try {
          const r = await api('/api/observations', { method: 'POST', body: { obs_date: obsF.date.value, rule_phase: obsF.pastPhase.value } });
          say(`${obsF.date.value} 기록을 남겼습니다. 완료한 할 일 ${r && r.item ? r.item.value : 0}개입니다.`);
          await loadObs();
        } catch (err) { formMsg(past, err.message); fail(err); }
      });
    });
    append($('obs-form-slot'), [form,
      h('details', { class: 'past-box' }, h('summary', { text: '지난 날짜로 기록하기' }), past)]);

    // 규칙 변경 양식
    const rb = h('textarea', { class: 'textarea', rows: 2, maxlength: 500, placeholder: '예: 할 일을 생각날 때마다 처리한다' });
    const ra = h('textarea', { class: 'textarea', rows: 2, maxlength: 500, placeholder: '예: 오전에 우선순위 높은 할 일 3개를 먼저 끝낸다' });
    const rr = h('textarea', { class: 'textarea', rows: 2, maxlength: 500, placeholder: '예: 오후에 급한 일이 끼어들어 밀렸다' });
    const rs = h('button', { type: 'submit', class: 'primary-btn' }, '규칙 변경 저장');
    const rform = h('form', { class: 'form-grid', novalidate: true },
      field('바꾸기 전 규칙', rb), field('바꾼 뒤 규칙', ra), field('바꾼 이유', rr, { wide: true }),
      h('div', { class: 'form-actions field-wide' }, rs));
    rform.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = { before_rule: rb.value.trim(), after_rule: ra.value.trim(), reason: rr.value.trim() };
      if (!body.before_rule || !body.after_rule || !body.reason) { formMsg(rform, '바꾸기 전 규칙, 바꾼 뒤 규칙, 이유를 모두 입력하세요.'); return; }
      formMsg(rform, '');
      await busy(rs, '저장 중…', async () => {
        try {
          await api('/api/rule-changes', { method: 'POST', body });
          rform.reset();
          obsF.phase.value = 'after';
          say('규칙 변경을 저장했습니다. 이후 기록은 변경 후 규칙으로 남기세요.');
          await loadObs();
        } catch (err) { formMsg(rform, err.message); fail(err); }
      });
    });
    $('rule-form-slot').appendChild(rform);
  }

  async function showObsTab() { await loadObs(); }

  async function loadObs() {
    const t = today();
    $('obs-today').textContent = `오늘(서울 기준) ${t}`;
    obsF.date.max = t;
    obsF.date.min = addDaysStr(t, -6);
    let res, rules;
    try {
      [res, rules] = await Promise.all([api('/api/observations'), api('/api/rule-changes')]);
    } catch (e) {
      setKids($('obs-table-slot'), h('p', { class: 'empty error-text', text: e.message }));
      return;
    }
    const firstLoad = state.obs === null;
    state.obs = res || {};
    state.ruleChanges = listOf(rules, 'rule_changes');
    if (state.obs.today) { state.today = state.obs.today; $('obs-today').textContent = `오늘(서울 기준) ${state.today}`; }
    // 규칙 변경을 남겼다면 기본값을 변경 후 규칙으로
    if (firstLoad && state.ruleChanges.length) obsF.phase.value = 'after';
    renderObs();
  }

  function renderObs() {
    const o = state.obs || {};
    const rules = Object.assign({}, OBS_RULES_FALLBACK, o.rules || {});
    setKids($('obs-rules'), OBS_RULE_LABEL.map(([k, label]) =>
      h('div', { class: 'rule-row' }, h('dt', { text: label }), h('dd', { text: rules[k] }))));

    const sm = o.summary || { days: 0, sum: 0, average: null, before: {}, after: {} };
    const card = (label, value, rule) => h('div', { class: 'metric obs-metric' },
      h('span', { class: 'metric-label', text: label }), h('span', { class: 'metric-value', text: value }),
      h('p', { class: 'metric-rule', text: rule }));
    setKids($('obs-summary'),
      card('기록한 날', `${sm.days || 0}일`, '기록하지 않은 날은 세지 않습니다.'),
      card('합계', `${sm.sum || 0}${rules.unit}`, `기록한 날의 ${rules.metric}를 모두 더한 값입니다.`),
      card('평균', avgText(sm.average), '합계 ÷ 기록한 날. 소수 첫째 자리까지 반올림합니다.'));

    const side = (key) => {
      const v = sm[key] || {};
      return h('div', { class: 'compare-card compare-' + key },
        h('h3', { class: 'compare-title' }, h('span', { class: 'badge ' + (key === 'before' ? 'badge-open' : 'badge-done'), text: PHASE[key] })),
        h('dl', { class: 'compare-stats' },
          h('div', null, h('dt', { text: '기록한 날' }), h('dd', { text: `${v.days || 0}일` })),
          h('div', null, h('dt', { text: '합계' }), h('dd', { text: `${v.sum || 0}${rules.unit}` })),
          h('div', null, h('dt', { text: '하루 평균' }), h('dd', { class: 'compare-avg', text: avgText(v.average) }))));
    };
    const b = sm.before || {}, a = sm.after || {};
    let diff = '변경 전과 변경 후 기록이 모두 있어야 비교할 수 있습니다.';
    if (b.average !== null && b.average !== undefined && a.average !== null && a.average !== undefined) {
      const d = Math.round((a.average - b.average) * 10) / 10;
      diff = `하루 평균이 ${d > 0 ? d.toFixed(1) + '개 늘었습니다' : d < 0 ? (-d).toFixed(1) + '개 줄었습니다' : '같습니다'}. (변경 후 − 변경 전)`;
    }
    setKids($('obs-compare'), side('before'), side('after'),
      h('p', { class: 'compare-note' }, h('b', { text: `${rules.metric}(${rules.unit}) 비교: ` }), diff));

    // 날짜별 표
    const items = listOf(o, 'observations');
    $('obs-count').textContent = `${items.length}일`;
    const slot = $('obs-table-slot');
    if (!items.length) {
      setKids(slot, h('p', { class: 'empty', text: '아직 관찰 기록이 없습니다. 하루를 마칠 때 위 버튼으로 남기세요.' }));
    } else {
      const table = h('table', { class: 'obs-table' },
        h('caption', { class: 'sr-only', text: '날짜별 관찰 기록. 날짜 오름차순입니다.' }),
        h('thead', null, h('tr', null, ['날짜', '값', '규칙 단계', '메모', '관리'].map((x) => h('th', { scope: 'col', text: x })))),
        h('tbody', null, items.map((it) => h('tr', { dataset: { obsDate: it.obs_date } },
          h('th', { scope: 'row', class: 'num', text: it.obs_date }),
          h('td', { class: 'num', text: `${it.value}${rules.unit}` }),
          h('td', null, h('span', { class: 'badge ' + (it.rule_phase === 'after' ? 'badge-done' : 'badge-open'), text: PHASE[it.rule_phase] || it.rule_phase })),
          h('td', { class: 'pre', text: it.note || '-' }),
          h('td', null, state.obsConfirm === it.obs_date
            ? h('div', { class: 'row-confirm' },
              btn('삭제', (e) => deleteObs(it.obs_date, e.currentTarget), 'danger-btn soft-btn-sm js-obs-yes'),
              btn('취소', () => { state.obsConfirm = null; renderObs(); }, 'ghost-btn soft-btn-sm'))
            : btn('삭제', () => { state.obsConfirm = it.obs_date; renderObs(); const y = document.querySelector(`[data-obs-date="${it.obs_date}"] .js-obs-yes`); if (y) y.focus(); }, 'ghost-btn ghost-danger soft-btn-sm', { 'aria-label': `${it.obs_date} 기록 삭제` }))))));
      setKids(slot, h('div', { class: 'table-scroll', tabindex: 0, role: 'region', 'aria-label': '관찰 기록 표' }, table));
    }

    // 규칙 변경 목록
    const list = clear($('rule-list'));
    if (!state.ruleChanges.length) list.appendChild(h('li', { class: 'empty', text: '아직 규칙을 바꾸지 않았습니다.' }));
    for (const r of state.ruleChanges) {
      list.appendChild(h('li', { class: 'retro' },
        h('p', { class: 'muted small', text: `변경 ${fmtTime(r.changed_at)}` }),
        h('dl', { class: 'rule-change' },
          h('div', null, h('dt', { text: '전' }), h('dd', { class: 'pre', text: r.before_rule })),
          h('div', null, h('dt', { text: '후' }), h('dd', { class: 'pre', text: r.after_rule })),
          h('div', null, h('dt', { text: '이유' }), h('dd', { class: 'pre', text: r.reason })))));
    }
  }

  async function deleteObs(d, button) {
    await busy(button, '삭제 중…', async () => {
      try {
        await api(`/api/observations/${encodeURIComponent(d)}`, { method: 'DELETE' });
        state.obsConfirm = null;
        say(`${d} 기록을 지웠습니다.`);
        await loadObs();
      } catch (e) { fail(e); }
    });
  }

  /* =====================================================
   * 로그인·회원가입
   * ===================================================== */
  function authMsg(msg, kind = 'error') {
    const p = $('auth-msg');
    p.textContent = msg || '';
    p.hidden = !msg;
    p.className = 'auth-msg ' + (kind === 'ok' ? 'auth-msg-ok' : 'auth-msg-error');
  }
  function selectAuthTab(which, focus) {
    for (const k of ['login', 'signup']) {
      const on = k === which;
      const b = $('auth-tab-' + k);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      $('auth-panel-' + k).hidden = !on;
    }
    if (focus) $('auth-tab-' + which).focus();
  }
  function setupAuth() {
    const tabs = $('auth-tabs');
    tabs.addEventListener('click', (e) => {
      const b = e.target.closest('[role="tab"]');
      if (b) selectAuthTab(b.id === 'auth-tab-signup' ? 'signup' : 'login');
    });
    tabs.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      selectAuthTab($('auth-tab-login').getAttribute('aria-selected') === 'true' ? 'signup' : 'login', true);
    });

    // 로그인
    const le = input('email', '', { autocomplete: 'username', inputmode: 'email', maxlength: 254, placeholder: 'name@example.com' });
    const lp = input('password', '', { autocomplete: 'current-password', maxlength: 128 });
    const ls = h('button', { type: 'submit', class: 'primary-btn' }, '로그인');
    const lf = h('form', { class: 'auth-form', novalidate: true },
      field('이메일', le), field('비밀번호', lp), h('div', { class: 'form-actions' }, ls));
    lf.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = le.value.trim();
      if (!email || !lp.value) { formMsg(lf, '이메일과 비밀번호를 입력하세요.'); return; }
      formMsg(lf, '');
      authMsg('');
      await busy(ls, '로그인 중…', async () => {
        try {
          const r = await api('/api/auth/login', { method: 'POST', body: { email, password: lp.value } });
          lp.value = '';
          await startSession(r.token);
        } catch (err) { lp.value = ''; formMsg(lf, err.message); }
      });
    });
    $('auth-panel-login').appendChild(lf);

    // 회원가입
    const se = input('email', '', { autocomplete: 'email', inputmode: 'email', maxlength: 254, placeholder: 'name@example.com' });
    const sp = input('password', '', { autocomplete: 'new-password', maxlength: 128 });
    const sp2 = input('password', '', { autocomplete: 'new-password', maxlength: 128 });
    const ss = h('button', { type: 'submit', class: 'primary-btn' }, '회원가입');
    const sf = h('form', { class: 'auth-form', novalidate: true },
      field('이메일', se),
      field('비밀번호', sp, { hint: '8자 이상 128자 이하로 입력하세요.' }),
      field('비밀번호 확인', sp2),
      h('div', { class: 'form-actions' }, ss));
    sf.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = se.value.trim();
      if (!email) { formMsg(sf, '이메일을 입력하세요.'); return; }
      if (sp.value.length < 8 || sp.value.length > 128) { formMsg(sf, '비밀번호는 8자 이상 128자 이하로 입력하세요.'); return; }
      if (sp.value !== sp2.value) { formMsg(sf, '비밀번호 확인이 일치하지 않습니다.'); return; }
      formMsg(sf, '');
      authMsg('');
      await busy(ss, '가입 중…', async () => {
        try {
          const r = await api('/api/auth/signup', { method: 'POST', body: { email, password: sp.value } });
          sp.value = ''; sp2.value = '';
          await startSession(r.token, '가입을 마쳤습니다. 첫 계획을 만들어 보세요.');
        } catch (err) { formMsg(sf, err.message); }
      });
    });
    $('auth-panel-signup').appendChild(sf);
  }

  function showAuth() {
    state.user = null;
    $('boot-msg').hidden = true;
    $('app-screen').hidden = true;
    $('account-bar').hidden = true;
    $('auth-screen').hidden = false;
  }

  // 토큰 저장 → /api/me 확인 → 데이터 화면
  async function startSession(token, welcome) {
    setToken(token);
    const me = await api('/api/me');
    await showApp(me);
    if (welcome) say(welcome);
  }

  async function showApp(me) {
    state.user = me;
    $('account-email').textContent = me.email;
    $('boot-msg').hidden = true;
    $('auth-screen').hidden = true;
    $('account-bar').hidden = false;
    $('app-screen').hidden = false;
    await reload();
  }

  async function boot() {
    let flash = null;
    try { flash = JSON.parse(sessionStorage.getItem(FLASH_KEY) || 'null'); sessionStorage.removeItem(FLASH_KEY); } catch (e) { flash = null; }
    if (!getToken()) {
      showAuth();
      if (flash && flash.msg) authMsg(flash.msg, flash.kind);
      return;
    }
    try {
      const me = await api('/api/me');
      await showApp(me);
    } catch (e) {
      // 401은 api()가 처리. 연결 오류면 로그인 화면 대신 다시 시도 안내만 보여 줌
      if (e && e.code === 'network') { $('boot-msg').textContent = '서버에 연결하지 못해 로그인 상태를 확인하지 못했습니다.'; }
    }
  }

  /* ---------- 계정 설정 (비밀번호 변경·계정 삭제) ---------- */
  function openSettings(which) {
    const sec = $('settings');
    const opening = sec.hidden || sec.dataset.focus !== which;
    sec.hidden = !opening;
    sec.dataset.focus = opening ? which : '';
    $('pw-open-btn').setAttribute('aria-expanded', opening && which === 'pw' ? 'true' : 'false');
    $('del-open-btn').setAttribute('aria-expanded', opening && which === 'del' ? 'true' : 'false');
    $('pw-section').classList.toggle('is-focus', opening && which === 'pw');
    $('del-section').classList.toggle('is-focus', opening && which === 'del');
    if (opening) {
      const target = which === 'pw' ? $('pw-title') : $('del-title');
      sec.scrollIntoView({ block: 'start' });
      target.focus({ preventScroll: true });
    }
  }
  function closeSettings() {
    $('settings').hidden = true;
    $('settings').dataset.focus = '';
    $('pw-open-btn').setAttribute('aria-expanded', 'false');
    $('del-open-btn').setAttribute('aria-expanded', 'false');
  }

  function setupSettings() {
    $('pw-open-btn').addEventListener('click', () => openSettings('pw'));
    $('del-open-btn').addEventListener('click', () => openSettings('del'));
    $('settings-close').addEventListener('click', closeSettings);
    $('logout-btn').addEventListener('click', async (e) => {
      await busy(e.currentTarget, '로그아웃 중…', async () => {
        try { await api('/api/auth/logout', { method: 'POST' }); } catch (err) { /* 토큰은 어차피 지움 */ }
        signOut('로그아웃했습니다.', 'ok');
      });
    });

    // 비밀번호 변경
    const cur = input('password', '', { autocomplete: 'current-password', maxlength: 128 });
    const nw = input('password', '', { autocomplete: 'new-password', maxlength: 128 });
    const nw2 = input('password', '', { autocomplete: 'new-password', maxlength: 128 });
    const ps = h('button', { type: 'submit', class: 'primary-btn primary-btn-sm' }, '비밀번호 바꾸기');
    const pf = h('form', { class: 'form-grid', novalidate: true },
      field('현재 비밀번호', cur, { wide: true }),
      field('새 비밀번호', nw, { hint: '8자 이상 128자 이하' }),
      field('새 비밀번호 확인', nw2),
      h('div', { class: 'form-actions field-wide' }, ps));
    pf.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!cur.value) { formMsg(pf, '현재 비밀번호를 입력하세요.'); return; }
      if (nw.value.length < 8 || nw.value.length > 128) { formMsg(pf, '새 비밀번호는 8자 이상 128자 이하로 입력하세요.'); return; }
      if (nw.value !== nw2.value) { formMsg(pf, '새 비밀번호 확인이 일치하지 않습니다.'); return; }
      formMsg(pf, '');
      await busy(ps, '바꾸는 중…', async () => {
        try {
          const r = await api('/api/auth/password', { method: 'POST', body: { current_password: cur.value, new_password: nw.value } });
          setToken(r.token);
          pf.reset();
          say('비밀번호를 바꿨습니다. 다른 기기의 로그인은 모두 끊겼습니다.');
          closeSettings();
        } catch (err) { cur.value = ''; formMsg(pf, err.message); }
      });
    });
    $('pw-form-slot').appendChild(pf);

    // 계정 삭제: 비밀번호 입력 → 화면 안 확인 → 삭제
    const dp = input('password', '', { autocomplete: 'current-password', maxlength: 128 });
    const ds = h('button', { type: 'submit', class: 'danger-btn' }, '계정 삭제');
    const confirm = h('div', { class: 'confirm-box field-wide', role: 'group', 'aria-label': '계정 삭제 확인', hidden: true });
    const df = h('form', { class: 'form-grid', novalidate: true },
      field('비밀번호 확인', dp, { wide: true, hint: '본인 확인을 위해 지금 비밀번호를 입력하세요.' }),
      h('div', { class: 'form-actions field-wide' }, ds),
      confirm);
    const hideConfirm = () => { confirm.hidden = true; clear(confirm); ds.disabled = false; };
    df.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!dp.value) { formMsg(df, '비밀번호를 입력하세요.'); return; }
      formMsg(df, '');
      ds.disabled = true;
      const yes = btn('영구 삭제', async (ev) => {
        await busy(ev.currentTarget, '삭제 중…', async () => {
          try {
            await api('/api/me', { method: 'DELETE', body: { password: dp.value } });
            dp.value = '';
            signOut('계정을 삭제했습니다. 모든 기록이 함께 지워졌습니다.', 'ok');
          } catch (err) { dp.value = ''; hideConfirm(); formMsg(df, err.message); }
        });
      }, 'danger-btn js-del-yes');
      setKids(confirm,
        h('p', null, h('b', { text: state.user ? state.user.email : '' }), ' 계정과 모든 기록을 지울까요? 되돌릴 수 없습니다.'),
        h('div', { class: 'actions' }, yes, btn('취소', () => { hideConfirm(); ds.focus(); }, 'ghost-btn')));
      confirm.hidden = false;
      yes.focus();
    });
    $('del-form-slot').appendChild(df);
  }

  /* ---------- 내보내기 ---------- */
  async function exportAll(button) {
    await busy(button, '내보내는 중…', async () => {
      let res;
      const token = getToken();
      try {
        res = await fetch(API + '/api/export', { headers: token ? { Authorization: 'Bearer ' + token } : {} });
      } catch (e) { setConnError(true); say(CONN_MSG, 'error'); return; }
      setConnError(false);
      if (res.status === 401) { signOut(EXPIRED_MSG); return; }
      if (!res.ok) {
        let msg = `내보내기에 실패했습니다. (오류 ${res.status})`;
        try { const d = await res.json(); if (d && d.message) msg = d.message; } catch (e) { /* 무시 */ }
        say(msg, 'error');
        return;
      }
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const m = /filename="?([^";]+)"?/i.exec(cd);
      const name = (m && m[1]) || `pds-export-${today()}.json`;
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: name, class: 'sr-only' });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      say(`${name} 파일을 내려받았습니다.`);
    });
  }

  /* ---------- 시작 ---------- */
  async function reload() {
    if (!state.user) return; // 로그인 확인 전에는 데이터를 불러오지 않음
    state.revCache.clear();
    state.retro = null;
    state.seeData = null;
    await loadBase();
    renderPlanList();
    await route();
  }

  function init() {
    setupTabs();
    setupPlanForm();
    setupDo();
    setupSee();
    setupObs();
    setupAuth();
    setupSettings();
    $('export-btn').addEventListener('click', (e) => exportAll(e.currentTarget));
    $('retry-btn').addEventListener('click', (e) => busy(e.currentTarget, '다시 연결 중…', () => (state.user ? reload() : boot())));
    window.addEventListener('hashchange', () => { if (state.user) route(); });
    $('see-today').textContent = `오늘(서울 기준) ${today()}`;
    boot();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
