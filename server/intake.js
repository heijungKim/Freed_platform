/**
 * 거래 접수 공통 처리: 수동 입력 / 통보(API) → 거래내역 저장 → 법인 선불카드 충전 요청
 */
import { db } from './db.js';
import { allocateRecord } from './allocation.js';

/**
 * @param data { corporation_id, record_date, pg_id, tx_count, total_amount, memo, items?, source, external_id? }
 * @param opts { allocate = true, strict }
 * @returns {{ record_id, alloc }}
 */
export function intake(data, userId, { allocate = true, strict = data.source !== 'NOTIFY' } = {}) {
  const items = data.items || null;
  const txCount = items ? items.length : data.tx_count;
  const total = items ? items.reduce((s, it) => s + it.amount, 0) : data.total_amount;
  const id = Number(db.prepare(`
    INSERT INTO tx_records (record_date, corporation_id, pg_id, tx_count, total_amount, memo, created_by, source, external_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    data.record_date, data.corporation_id, data.pg_id ?? null, txCount, total, data.memo ?? null, userId ?? null,
    data.source || 'MANUAL', data.external_id ?? null,
  ).lastInsertRowid);
  const alloc = allocate
    ? allocateRecord({ id, record_date: data.record_date, corporation_id: data.corporation_id, pg_id: data.pg_id, tx_count: txCount, total_amount: total },
      userId, { strict, source: data.source || 'MANUAL', items })
    : null;
  return { record_id: id, alloc };
}
