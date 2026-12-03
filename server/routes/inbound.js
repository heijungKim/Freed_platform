/**
 * 법인 시스템 → 거래 통보 수신 API (실시간)
 *
 * POST /api/inbound/v1/transactions
 *   Authorization: Bearer fpk_xxxxxxxxxx_xxxxxxxx...   (또는 X-API-Key 헤더)
 *   {
 *     "notification_id": "법인측 고유 ID (중복 전송 방지)",
 *     "tx_date": "2026-12-03",                 // 생략 시 오늘(건별이면 첫 거래 승인일)
 *     "pg_code": "NURIPG",                     // 선택
 *     "transactions": [                        // 건별 통보 (승인 / 취소 혼합 가능)
 *       { "approval_no": "A123", "approved_at": "2026-12-03 10:21:00", "merchant_name": "GS25 역삼점", "amount": 12000 },
 *       { "type": "CANCEL", "original_approval_no": "A100", "cancelled_at": "2026-12-03 11:00:00" }   // 승인 취소
 *     ]
 *     // 또는 합계 통보: "tx_count": 30, "total_amount": 3000000
 *   }
 * 응답 201: { notification_id, record_id, requests, completed, failed, amount }
 * 중복 200: { duplicate: true, record_id, ... }
 */
import { Router } from 'express';
import { db, tx } from '../db.js';
import { intake } from '../intake.js';
import { findCorporationByKey } from '../apikeys.js';
import { MAX_ALLOC_COUNT, cancelApproval } from '../allocation.js';

const router = Router();
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/;
const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

class InboundError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function log(entry) {
  db.prepare(`INSERT INTO inbound_logs (corporation_id, notification_id, status, http_status, mode, tx_count, total_amount,
      record_id, requests, completed, failed, error, client_ip, cancels, cancel_amount, cancel_failed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    entry.corporation_id ?? null, entry.notification_id ?? null, entry.status, entry.http_status, entry.mode ?? null,
    entry.tx_count ?? null, entry.total_amount ?? null, entry.record_id ?? null, entry.requests ?? null,
    entry.completed ?? null, entry.failed ?? null, entry.error ?? null, entry.client_ip ?? null,
    entry.cancels ?? null, entry.cancel_amount ?? null, entry.cancel_failed ?? null,
  );
}

/** 통보 본문 검증 → intake 입력으로 변환 */
export function parseNotification(body, corp) {
  const b = body && typeof body === 'object' ? body : {};
  const nid = b.notification_id === undefined || b.notification_id === null ? '' : String(b.notification_id).trim();
  if (!nid) throw new InboundError(400, 'notification_id 는 필수입니다.');
  if (nid.length > 100) throw new InboundError(400, 'notification_id 는 100자 이하여야 합니다.');
  let pgId = null;
  if (b.pg_code) {
    const pg = db.prepare('SELECT id FROM pgs WHERE code = ?').get(String(b.pg_code).toUpperCase());
    if (!pg) throw new InboundError(400, `알 수 없는 pg_code 입니다: ${b.pg_code}`);
    pgId = pg.id;
  }
  if (b.tx_date !== undefined && b.tx_date !== null && !DATE.test(String(b.tx_date))) throw new InboundError(400, 'tx_date 형식은 YYYY-MM-DD 입니다.');

  if (Array.isArray(b.transactions)) {
    if (!b.transactions.length) throw new InboundError(400, 'transactions 가 비어 있습니다.');
    if (b.transactions.length > MAX_ALLOC_COUNT) throw new InboundError(400, `transactions 는 최대 ${MAX_ALLOC_COUNT}건입니다.`);
    const cancels = [];
    const approvals = [];
    b.transactions.forEach((t, i) => {
      if (String(t?.type || '').toUpperCase() === 'CANCEL') {
        const orig = t.original_approval_no ?? t.approval_no;
        if (!orig) throw new InboundError(400, `transactions[${i}] 취소 건은 original_approval_no 가 필요합니다.`);
        let at = t.cancelled_at ? String(t.cancelled_at) : null;
        if (at && !DATETIME.test(at)) throw new InboundError(400, `transactions[${i}].cancelled_at 형식은 YYYY-MM-DD HH:mm:ss 입니다.`);
        if (at) { at = at.replace('T', ' '); if (at.length === 16) at += ':00'; }
        cancels.push({ original_approval_no: String(orig).slice(0, 50), cancelled_at: at, cancel_ref: t.approval_no && t.original_approval_no ? String(t.approval_no).slice(0, 50) : null, reason: t.reason ? String(t.reason).slice(0, 200) : null });
      } else {
        approvals.push({ t, i });
      }
    });
    const items = approvals.map(({ t, i }) => {
      const amount = Number(t?.amount);
      if (!Number.isInteger(amount) || amount < 1) throw new InboundError(400, `transactions[${i}].amount 는 1 이상의 정수여야 합니다.`);
      let at = t.approved_at ? String(t.approved_at) : null;
      if (at && !DATETIME.test(at)) throw new InboundError(400, `transactions[${i}].approved_at 형식은 YYYY-MM-DD HH:mm:ss 입니다.`);
      if (at) { at = at.replace('T', ' '); if (at.length === 16) at += ':00'; }
      return {
        amount,
        merchant_name: t.merchant_name ? String(t.merchant_name).trim().slice(0, 100) : null,
        tx_at: at,
        external_ref: t.approval_no ? String(t.approval_no).slice(0, 50) : null,
      };
    });
    if (!items.length && !cancels.length) throw new InboundError(400, 'transactions 가 비어 있습니다.');
    const date = b.tx_date || items.find((it) => it.tx_at)?.tx_at.slice(0, 10) || today();
    for (const it of items) if (it.tx_at && it.tx_at.slice(0, 10) !== date) it.tx_at = null; // 거래일과 다른 승인시각은 무시
    if (date === today()) {
      // 승인시각이 없는 오늘 거래는 수신 시각으로
      const d = new Date();
      const nowAt = `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      for (const it of items) if (!it.tx_at) it.tx_at = nowAt;
    }
    return { mode: 'ITEMS', cancels, data: items.length ? { corporation_id: corp.id, record_date: date, pg_id: pgId, items, source: 'NOTIFY', external_id: nid, memo: `통보 ${nid}` } : null, nid };
  }
  const count = Number(b.tx_count);
  const total = Number(b.total_amount);
  if (!Number.isInteger(count) || count < 1) throw new InboundError(400, 'transactions 배열 또는 tx_count(1 이상 정수)가 필요합니다.');
  if (!Number.isInteger(total) || total < count) throw new InboundError(400, 'total_amount 는 tx_count 이상의 정수여야 합니다.');
  if (count > MAX_ALLOC_COUNT) throw new InboundError(400, `tx_count 는 최대 ${MAX_ALLOC_COUNT}건입니다.`);
  return { mode: 'SUMMARY', cancels: [], nid, data: { corporation_id: corp.id, record_date: b.tx_date || today(), pg_id: pgId, tx_count: count, total_amount: total, source: 'NOTIFY', external_id: nid, memo: `통보 ${nid}` } };
}

/** 통보 처리 (API / 관리자 테스트 공용) */
export function receiveNotification(corp, body, clientIp) {
  const base = { corporation_id: corp.id, notification_id: body?.notification_id ? String(body.notification_id).slice(0, 100) : null, client_ip: clientIp };
  let parsed;
  try {
    if (corp.status !== 'ACTIVE') throw new InboundError(403, '비활성 법인입니다.');
    parsed = parseNotification(body, corp);
  } catch (e) {
    if (!(e instanceof InboundError)) throw e;
    log({ ...base, status: 'REJECTED', http_status: e.status, error: e.message });
    return { status: e.status, body: { error: e.message } };
  }
  const nid = parsed.nid;
  const dup = db.prepare('SELECT * FROM tx_records WHERE corporation_id = ? AND external_id = ?').get(corp.id, nid)
    || db.prepare("SELECT record_id AS id, tx_count, total_amount FROM inbound_logs WHERE corporation_id = ? AND notification_id = ? AND status = 'ACCEPTED'").get(corp.id, nid);
  if (dup) {
    log({ ...base, status: 'DUPLICATE', http_status: 200, mode: parsed.mode, tx_count: dup.tx_count, total_amount: dup.total_amount, record_id: dup.id });
    return { status: 200, body: { duplicate: true, notification_id: nid, record_id: dup.id ?? null, message: '이미 처리된 통보입니다.' } };
  }
  const result = tx(() => {
    const r = parsed.data ? intake(parsed.data, null, { strict: false }) : null;
    // 승인 취소: 법인의 원 승인번호로 완료된 충전을 찾아 취소
    const cancelErrors = [];
    let cancelled = 0;
    let cancelAmount = 0;
    for (const c of parsed.cancels) {
      const cr = db.prepare(`SELECT id FROM charge_requests WHERE corporation_id = ? AND external_ref = ? AND source = 'NOTIFY'
        ORDER BY (status = 'COMPLETED') DESC, id DESC LIMIT 1`).get(corp.id, c.original_approval_no);
      if (!cr) { cancelErrors.push({ original_approval_no: c.original_approval_no, reason: '원 승인건을 찾을 수 없습니다.' }); continue; }
      const x = cancelApproval(cr.id, { reason: c.reason || '법인 통보 취소', cancelled_at: c.cancelled_at, cancel_ref: c.cancel_ref || nid });
      if (x.ok) { cancelled++; cancelAmount += x.amount; } else cancelErrors.push({ original_approval_no: c.original_approval_no, reason: x.reason });
    }
    return { r, cancelled, cancelAmount, cancelErrors };
  });
  const a = result.r?.alloc || { count: 0, amount: 0, requests: 0, completed: 0, failed: 0 };
  log({ ...base, status: 'ACCEPTED', http_status: 201, mode: parsed.mode, tx_count: a.count, total_amount: a.amount,
    record_id: result.r?.record_id ?? null, requests: a.requests, completed: a.completed, failed: a.failed,
    cancels: parsed.cancels.length, cancel_amount: result.cancelAmount, cancel_failed: result.cancelErrors.length,
    error: result.cancelErrors.length ? `취소 실패 ${result.cancelErrors.length}건: ${result.cancelErrors.map((e) => `${e.original_approval_no}(${e.reason})`).join(', ')}`.slice(0, 500) : null });
  return {
    status: 201,
    body: {
      notification_id: nid, record_id: result.r?.record_id ?? null, tx_date: parsed.data?.record_date ?? null,
      requests: a.requests, completed: a.completed, failed: a.failed, amount: a.amount,
      cancels: parsed.cancels.length, cancelled: result.cancelled, cancel_amount: result.cancelAmount, cancel_errors: result.cancelErrors,
    },
  };
}

router.post('/v1/transactions', (req, res, next) => {
  try {
    const auth = req.get?.('authorization') || req.headers?.authorization || '';
    const key = (/^Bearer\s+(.+)$/i.exec(auth)?.[1]) || req.get?.('x-api-key') || req.headers?.['x-api-key'];
    const corp = findCorporationByKey(key);
    if (!corp) {
      log({ status: 'REJECTED', http_status: 401, error: 'API 키가 없거나 올바르지 않습니다.', client_ip: req.ip,
        notification_id: req.body?.notification_id ? String(req.body.notification_id).slice(0, 100) : null });
      return res.status(401).json({ error: 'API 키가 없거나 올바르지 않습니다.' });
    }
    const r = receiveNotification(corp, req.body, req.ip);
    res.status(r.status).json(r.body);
  } catch (e) { next(e); }
});

export default router;
