// node:sqlite로 D1 API 흉내 (테스트 전용)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 운영과 같은 순서로 적용
const MIGRATIONS = ['0001_init.sql', '0002_auth.sql'].map((f) =>
  fileURLToPath(new URL(`../migrations/${f}`, import.meta.url))
);
const plain = (r) => (r ? { ...r } : null);

class Statement {
  constructor(raw, sql, args = []) {
    this.raw = raw;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    // D1처럼 undefined는 거부
    if (args.some((a) => a === undefined)) throw new Error('D1_TYPE_ERROR: undefined bind');
    return new Statement(this.raw, this.sql, args);
  }
  _stmt() {
    return this.raw.prepare(this.sql);
  }
  async first(col) {
    const r = plain(this._stmt().get(...this.args));
    if (!r) return null;
    return col ? r[col] ?? null : r;
  }
  async all() {
    return { success: true, results: this._stmt().all(...this.args).map(plain), meta: {} };
  }
  runSync() {
    const r = this._stmt().run(...this.args);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async run() {
    return this.runSync();
  }
}

// beforeAuth(raw): 0001 적용 뒤·0002 적용 전에 실행 (기존 데이터가 있는 운영 DB 흉내)
export function createD1({ beforeAuth } = {}) {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(readFileSync(MIGRATIONS[0], 'utf8'));
  if (beforeAuth) beforeAuth(raw);
  raw.exec(readFileSync(MIGRATIONS[1], 'utf8'));
  return {
    raw,
    prepare: (sql) => new Statement(raw, sql),
    exec: async (sql) => {
      raw.exec(sql);
      return { count: 1 };
    },
    // 트랜잭션으로 묶어 실행 (하나라도 실패하면 전체 취소)
    batch: async (stmts) => {
      raw.exec('BEGIN');
      try {
        const out = stmts.map((s) => s.runSync());
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
  };
}
