/**
 * 법인 API 키: fpk_<prefix 10자>_<secret 32자>
 * DB에는 prefix 와 secret 해시만 저장 (원문은 발급 시 1회만 표시)
 */
import crypto from 'node:crypto';
import { db } from './db.js';
import { hashPassword, verifyPassword } from './password.js';

const hex = (n) => crypto.randomBytes(n).toString('hex');

export function issueApiKey(corporationId) {
  const prefix = hex(5);
  const secret = hex(16);
  db.prepare("UPDATE corporations SET api_key_prefix = ?, api_key_hash = ?, api_key_issued_at = datetime('now','localtime') WHERE id = ?")
    .run(prefix, hashPassword(secret), corporationId);
  return `fpk_${prefix}_${secret}`;
}

export function revokeApiKey(corporationId) {
  db.prepare('UPDATE corporations SET api_key_prefix = NULL, api_key_hash = NULL, api_key_issued_at = NULL WHERE id = ?').run(corporationId);
}

/** 키 검증 → 법인 반환 (없거나 틀리면 null) */
export function findCorporationByKey(key) {
  const m = /^fpk_([0-9a-f]{10})_([0-9a-f]{32})$/.exec(String(key || '').trim());
  if (!m) return null;
  const corp = db.prepare('SELECT * FROM corporations WHERE api_key_prefix = ?').get(m[1]);
  if (!corp || !verifyPassword(m[2], corp.api_key_hash)) return null;
  return corp;
}
