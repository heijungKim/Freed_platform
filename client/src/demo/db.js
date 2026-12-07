/**
 * 브라우저 데모용 DB: sql.js(SQLite WASM)를 node:sqlite DatabaseSync와 같은 형태로 감싼다.
 * 서버 코드(server/*.js)가 그대로 동작하도록 `db`, `tx`를 동일하게 export.
 */
import initSqlJs from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { SCHEMA, migrate, migrateData } from '../../../server/schema.js';
import { pickMerchant } from '../../../server/merchants.js';

const STORAGE_KEY = 'freed-erp-demo-db-v12';
let raw = null; // sql.js Database
let dirty = false;

const norm = (params) => params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));

class Statement {
  constructor(sql) { this.sql = sql; }
  all(...params) {
    const s = raw.prepare(this.sql);
    try {
      s.bind(norm(params));
      const rows = [];
      while (s.step()) rows.push(s.getAsObject());
      return rows;
    } finally { s.free(); }
  }
  get(...params) { return this.all(...params)[0]; }
  run(...params) {
    raw.run(this.sql, norm(params));
    dirty = true;
    const changes = raw.getRowsModified();
    const lastInsertRowid = raw.exec('SELECT last_insert_rowid()')[0].values[0][0];
    return { changes, lastInsertRowid };
  }
}

export const db = {
  prepare: (sql) => new Statement(sql),
  exec: (sql) => { raw.exec(sql); dirty = true; },
};

export function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/* ---------- 저장소: IndexedDB (localStorage 5MB 한도 회피), 실패 시 메모리만 ---------- */
const IDB_NAME = 'freed-erp-demo';
const IDB_STORE = 'db';
function idb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'));
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbOp(mode, fn) {
  const conn = await idb();
  return new Promise((resolve, reject) => {
    const t = conn.transaction(IDB_STORE, mode);
    const r = fn(t.objectStore(IDB_STORE));
    t.oncomplete = () => { conn.close(); resolve(r?.result); };
    t.onerror = () => { conn.close(); reject(t.error); };
  });
}
async function load() {
  try {
    const v = await idbOp('readonly', (st) => st.get(STORAGE_KEY));
    return v ? new Uint8Array(v) : null;
  } catch { return null; }
}

/** 변경된 DB를 브라우저(localStorage)에 저장 */
let saveTimer = null;
export function persist() {
  if (!dirty || !raw) return;
  // 연속 변경은 모아서 한 번에 저장
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const bytes = raw.export();
      dirty = false;
      idbOp('readwrite', (st) => st.put(bytes, STORAGE_KEY)).catch(() => { /* 저장 불가 → 메모리에서만 동작 */ });
    } catch { /* ignore */ }
  }, 300);
}

export async function resetStorage() {
  clearTimeout(saveTimer);
  dirty = false;
  try { await idbOp('readwrite', (st) => st.delete(STORAGE_KEY)); } catch { /* ignore */ }
}

/** @returns true 이면 새 DB (시드 필요) */
export async function initDb() {
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  // 이전 버전이 localStorage 에 남긴 데모 DB 정리
  try { Object.keys(localStorage).filter((k) => k.startsWith('freed-erp-demo-db-')).forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
  const saved = await load();
  try {
    raw = saved ? new SQL.Database(saved) : new SQL.Database();
  } catch {
    raw = new SQL.Database();
  }
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(SCHEMA);
  migrate(db);
  migrateData(db, pickMerchant);
  return !saved;
}
