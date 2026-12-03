/**
 * 충전 요청 내역 / 통보 수신 내역 (관리자)
 */
import { Router } from 'express';
import crypto from 'node:crypto';
import { db, tx } from '../db.js';
import { paging, wrap, bad, notFound, dateParam, csvEscape, columnFilters } from '../util.js';
import { retryChargeRequest, requestNo } from '../allocation.js';
import { receiveNotification } from './inbound.js';
import { pickMerchant } from '../merchants.js';

const router = Router();

const SELECT = `
  SELECT cr.*, c.name AS corporation_name, k.card_no, k.holder_name, i.name AS issuer_name,
    r.record_date, r.external_id AS notification_id
  FROM charge_requests cr
  JOIN corporations c ON c.id = cr.corporation_id
  LEFT JOIN cards k ON k.id = cr.card_id
  LEFT JOIN issuers i ON i.id = cr.issuer_id
  LEFT JOIN tx_records r ON r.id = cr.record_id`;

const COLUMN_FILTERS = {
  requested_at: 'cr.requested_at', corporation_name: 'c.name', issuer_name: 'i.name', card_no: 'k.card_no',
  holder_name: 'k.holder_name', merchant_name: 'cr.merchant_name', tx_at: 'COALESCE(cr.tx_at, cr.requested_at)', cancelled_at: 'cr.cancelled_at', amount: { sql: 'cr.amount', num: true },
  status: { sql: 'cr.status', exact: true }, source: { sql: 'cr.source', exact: true }, fail_reason: 'cr.fail_reason',
  notification_id: 'r.external_id', request_no: "('CR-' || replace(substr(cr.requested_at,1,10),'-','') || '-' || substr('000000' || cr.id, -6))",
};

function filter(q) {
  const where = [];
  const params = [];
  const from = dateParam(q.from, '시작일');
  const to = dateParam(q.to, '종료일');
  if (from) { where.push('cr.requested_at >= ?'); params.push(`${from} 00:00:00`); }
  if (to) { where.push('cr.requested_at <= ?'); params.push(`${to} 23:59:59`); }
  const txDate = dateParam(q.tx_date, '거래일');
  // kind=approved: 승인건(거래일 기준, 나중에 취소된 승인 포함) / kind=cancelled: 취소건(취소일 기준)
  if (q.kind === 'cancelled') {
    where.push("cr.cancel_kind = 'APPROVAL_CANCEL'");
    if (txDate) { where.push('substr(cr.cancelled_at, 1, 10) = ?'); params.push(txDate); }
  } else {
    if (q.kind === 'approved') where.push("(cr.status != 'CANCELLED' OR cr.cancel_kind = 'APPROVAL_CANCEL')");
    if (txDate) { where.push('substr(COALESCE(cr.tx_at, cr.requested_at), 1, 10) = ?'); params.push(txDate); }
  }
  if (q.exclude_cancelled === '1' || q.exclude_cancelled === 'true') where.push("cr.status != 'CANCELLED'");
  for (const k of ['corporation_id', 'status', 'source', 'record_id']) {
    if (q[k]) { where.push(`cr.${k} = ?`); params.push(q[k]); }
  }
  columnFilters(q, COLUMN_FILTERS, where, params);
  return { w: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}
const withNo = (r) => ({ ...r, request_no: requestNo(r) });

router.get('/charge-requests', wrap((req, res) => {
  const { page, size, offset } = paging(req.query);
  const { w, params } = filter(req.query);
  const base = `FROM charge_requests cr JOIN corporations c ON c.id = cr.corporation_id LEFT JOIN cards k ON k.id = cr.card_id
    LEFT JOIN issuers i ON i.id = cr.issuer_id LEFT JOIN tx_records r ON r.id = cr.record_id ${w}`;
  const total = db.prepare(`SELECT COUNT(*) n ${base}`).get(...params).n;
  const summary = db.prepare(`SELECT
      COUNT(*) AS requests, COALESCE(SUM(cr.amount),0) AS amount,
      COUNT(CASE WHEN cr.status='COMPLETED' THEN 1 END) AS completed,
      COALESCE(SUM(CASE WHEN cr.status='COMPLETED' THEN cr.amount END),0) AS completed_amount,
      COUNT(CASE WHEN cr.status='FAILED' THEN 1 END) AS failed,
      COALESCE(SUM(CASE WHEN cr.status='FAILED' THEN cr.amount END),0) AS failed_amount,
      COUNT(CASE WHEN cr.status='REQUESTED' THEN 1 END) AS pending,
      COUNT(CASE WHEN cr.source='NOTIFY' THEN 1 END) AS notify,
      COUNT(DISTINCT cr.card_id) AS cards ${base}`).get(...params);
  const order = req.query.order === 'tx_at' ? 'COALESCE(cr.tx_at, cr.requested_at) DESC, cr.id DESC'
    : req.query.order === 'cancelled_at' ? 'cr.cancelled_at DESC, cr.id DESC' : 'cr.id DESC';
  const rows = db.prepare(`${SELECT} ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, size, offset).map(withNo);
  const maxId = db.prepare('SELECT COALESCE(MAX(id),0) m FROM charge_requests').get().m;
  res.json({ rows, total, page, size, summary, max_id: maxId });
}));

/**
 * 1일 단위 거래 현황 (거래내역 일별 실시간 화면)
 * 거래일(tx_at 기준) 하루의 법인별 건수·금액, 시간대별 분포, 합계
 */
router.get('/charge-requests/day', wrap((req, res) => {
  const date = dateParam(req.query.date, '거래일');
  if (!date) throw bad('거래일을 입력해 주세요.');
  const corpCond = req.query.corporation_id ? 'AND cr.corporation_id = ?' : '';
  const args = req.query.corporation_id ? [date, req.query.corporation_id] : [date];
  // 승인: 거래 시각 기준 (관리 정리로 취소된 것 제외, 가맹점 취소된 승인은 포함)
  const APPROVED = `substr(COALESCE(cr.tx_at, cr.requested_at), 1, 10) = ? AND (cr.status != 'CANCELLED' OR cr.cancel_kind = 'APPROVAL_CANCEL')`;
  // 취소: 취소 시각 기준
  const CANCELLED = "cr.cancel_kind = 'APPROVAL_CANCEL' AND substr(cr.cancelled_at, 1, 10) = ?";
  const ap = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(cr.amount),0) AS amount,
      COUNT(CASE WHEN cr.status='FAILED' THEN 1 END) AS failed,
      COUNT(CASE WHEN cr.status='CANCELLED' THEN 1 END) AS later_cancelled,
      COUNT(DISTINCT cr.card_id) AS cards, COUNT(DISTINCT cr.merchant_name) AS merchants,
      MAX(COALESCE(cr.tx_at, cr.requested_at)) AS last_at
    FROM charge_requests cr WHERE ${APPROVED} ${corpCond}`).get(...args);
  const cn = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(cr.amount),0) AS amount, MAX(cr.cancelled_at) AS last_at
    FROM charge_requests cr WHERE ${CANCELLED} ${corpCond}`).get(...args);
  const summary = {
    count: ap.count, amount: ap.amount, failed: ap.failed, later_cancelled: ap.later_cancelled, cards: ap.cards, merchants: ap.merchants,
    last_at: [ap.last_at, cn.last_at].filter(Boolean).sort().pop() || null,
    cancel_count: cn.count, cancel_amount: cn.amount, net_amount: ap.amount - cn.amount,
  };
  const hourly = Array.from({ length: 24 }, () => ({ count: 0, amount: 0 }));
  for (const h of db.prepare(`SELECT CAST(substr(COALESCE(cr.tx_at, cr.requested_at), 12, 2) AS INTEGER) AS h,
      COUNT(*) AS c, SUM(cr.amount) AS a FROM charge_requests cr WHERE ${APPROVED} ${corpCond} GROUP BY h`).all(...args)) {
    if (h.h >= 0 && h.h < 24) hourly[h.h] = { count: h.c, amount: h.a };
  }
  const corporations = db.prepare(`SELECT c.id AS corporation_id, c.name AS corporation_name, c.status,
      (SELECT COUNT(*) FROM charge_requests cr WHERE cr.corporation_id = c.id AND ${APPROVED}) AS count,
      (SELECT COALESCE(SUM(amount),0) FROM charge_requests cr WHERE cr.corporation_id = c.id AND ${APPROVED}) AS amount,
      (SELECT COUNT(*) FROM charge_requests cr WHERE cr.corporation_id = c.id AND cr.status = 'FAILED' AND ${APPROVED}) AS failed,
      (SELECT MAX(COALESCE(tx_at, requested_at)) FROM charge_requests cr WHERE cr.corporation_id = c.id AND ${APPROVED}) AS last_at,
      (SELECT COUNT(*) FROM charge_requests cr WHERE cr.corporation_id = c.id AND ${CANCELLED}) AS cancel_count,
      (SELECT COALESCE(SUM(amount),0) FROM charge_requests cr WHERE cr.corporation_id = c.id AND ${CANCELLED}) AS cancel_amount
    FROM corporations c ORDER BY amount DESC, c.name`).all(date, date, date, date, date, date);
  const maxId = db.prepare('SELECT COALESCE(MAX(id),0) m FROM charge_requests').get().m;
  res.json({ date, summary, hourly, corporations, max_id: maxId });
}));

/** 실시간 확인용: after_id 이후 새 충전 요청 수 / 최신 id */
router.get('/charge-requests/live', wrap((req, res) => {
  const after = Number(req.query.after_id) || 0;
  const cond = req.query.corporation_id ? 'AND corporation_id = ?' : '';
  const args = req.query.corporation_id ? [after, req.query.corporation_id] : [after];
  const s = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) a, COUNT(DISTINCT record_id) recs,
      COUNT(CASE WHEN status='FAILED' THEN 1 END) f FROM charge_requests WHERE id > ? ${cond}`).get(...args);
  const maxId = db.prepare('SELECT COALESCE(MAX(id),0) m FROM charge_requests').get().m;
  const lastLog = db.prepare('SELECT COALESCE(MAX(id),0) m FROM inbound_logs').get().m;
  const cancelStamp = db.prepare("SELECT COALESCE(MAX(cancelled_at),'') m, COUNT(*) n FROM charge_requests WHERE cancel_kind = 'APPROVAL_CANCEL'").get();
  res.json({ new_count: s.n, new_amount: s.a, new_records: s.recs, new_failed: s.f, max_id: maxId, last_log_id: lastLog,
    cancel_stamp: `${cancelStamp.m}#${cancelStamp.n}` });
}));

router.post('/charge-requests/:id/retry', wrap((req, res) => {
  const id = Number(req.params.id);
  const r = tx(() => retryChargeRequest(id, req.body || {}, req.user.id));
  const row = db.prepare(`${SELECT} WHERE cr.id = ?`).get(id);
  if (!r.ok) return res.status(400).json({ error: `재시도 실패 - ${r.reason}`, row: withNo(row) });
  res.json(withNo(row));
}));

/** 실패 건 일괄 재시도 (법인 지정 가능) */
router.post('/charge-requests/retry-failed', wrap((req, res) => {
  const cond = req.body?.corporation_id ? 'AND corporation_id = ?' : '';
  const ids = db.prepare(`SELECT id FROM charge_requests WHERE status = 'FAILED' ${cond} ORDER BY id`)
    .all(...(req.body?.corporation_id ? [req.body.corporation_id] : [])).map((r) => r.id);
  if (!ids.length) throw bad('실패한 충전 요청이 없습니다.');
  let ok = 0;
  let fail = 0;
  for (const id of ids) {
    try {
      const r = tx(() => retryChargeRequest(id, {}, req.user.id));
      if (r.ok) ok++; else fail++;
    } catch { fail++; }
  }
  res.json({ total: ids.length, completed: ok, failed: fail });
}));

router.get('/charge-requests/export.csv', wrap((req, res) => {
  const { w, params } = filter(req.query);
  const rows = db.prepare(`${SELECT} ${w} ORDER BY cr.id DESC LIMIT 100000`).all(...params);
  const ST = { REQUESTED: '요청됨', COMPLETED: '충전 완료', FAILED: '실패', CANCELLED: '취소' };
  const SRC = { MANUAL: '수동 입력', NOTIFY: '통보' };
  const header = ['요청번호', '요청일시', '출처', '통보ID', '법인', '선불사업자', '카드번호', '사용자', '가맹점', '거래시각', '금액', '상태', '처리일시', '실패사유'];
  const lines = rows.map((r) => [requestNo(r), r.requested_at, SRC[r.source], r.notification_id, r.corporation_name, r.issuer_name,
    r.card_no, r.holder_name, r.merchant_name, r.tx_at, r.amount, ST[r.status], r.completed_at, r.fail_reason].map(csvEscape).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="charge_requests_${Date.now()}.csv"`);
  res.send('﻿' + [header.join(','), ...lines].join('\r\n'));
}));

/* ---------- 통보 수신 내역 ---------- */
router.get('/inbound-logs', wrap((req, res) => {
  const { page, size, offset } = paging(req.query);
  const where = [];
  const params = [];
  const from = dateParam(req.query.from, '시작일');
  const to = dateParam(req.query.to, '종료일');
  if (from) { where.push('l.received_at >= ?'); params.push(`${from} 00:00:00`); }
  if (to) { where.push('l.received_at <= ?'); params.push(`${to} 23:59:59`); }
  if (req.query.corporation_id) { where.push('l.corporation_id = ?'); params.push(req.query.corporation_id); }
  columnFilters(req.query, {
    received_at: 'l.received_at', corporation_name: 'c.name', notification_id: 'l.notification_id',
    status: { sql: 'l.status', exact: true }, mode: { sql: 'l.mode', exact: true }, error: 'l.error',
  }, where, params);
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const base = `FROM inbound_logs l LEFT JOIN corporations c ON c.id = l.corporation_id ${w}`;
  const total = db.prepare(`SELECT COUNT(*) n ${base}`).get(...params).n;
  const rows = db.prepare(`SELECT l.*, c.name AS corporation_name ${base} ORDER BY l.id DESC LIMIT ? OFFSET ?`).all(...params, size, offset);
  res.json({ rows, total, page, size });
}));

/**
 * 테스트 통보 (관리자 화면에서 법인 대신 통보 보내기 — API 와 같은 처리 경로)
 * body: { corporation_id, mode: 'ITEMS'|'SUMMARY', count, total_amount?, notification_id? }
 */
router.post('/notifications/test', wrap((req, res) => {
  const b = req.body || {};
  const corp = db.prepare('SELECT * FROM corporations WHERE id = ?').get(b.corporation_id);
  if (!corp) throw notFound('법인');
  const count = Math.max(1, Math.min(200, Number(b.count) || 5));
  const nid = b.notification_id || `TEST-${Date.now().toString(36).toUpperCase()}-${crypto.randomInt(1000, 9999)}`;
  let body;
  if (b.mode === 'CANCEL') {
    // 법인의 최근 통보 승인건(충전 완료) 중 count 건을 승인 취소
    const targets = db.prepare(`SELECT external_ref FROM charge_requests WHERE corporation_id = ? AND source = 'NOTIFY'
      AND status = 'COMPLETED' AND external_ref IS NOT NULL ORDER BY COALESCE(tx_at, requested_at) DESC LIMIT ?`).all(corp.id, count);
    if (!targets.length) throw bad('취소할 통보 승인건이 없습니다. 먼저 건별 통보를 보내세요.');
    body = { notification_id: nid, transactions: targets.map((t) => ({ type: 'CANCEL', original_approval_no: t.external_ref, reason: '테스트 취소' })) };
  } else if (b.mode === 'SUMMARY') {
    const total = Number(String(b.total_amount ?? '').replace(/[,\s원]/g, '')) || count * (crypto.randomInt(8, 60) * 1000);
    body = { notification_id: nid, tx_count: count, total_amount: total };
  } else {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    body = {
      notification_id: nid,
      transactions: Array.from({ length: count }, (_, i) => {
        const amount = (crypto.randomInt(0, 10) < 7 ? crypto.randomInt(3, 60) * 1000 : crypto.randomInt(30, 600) * 100);
        const t = new Date(now.getTime() - (count - i) * crypto.randomInt(5, 90) * 1000);
        return {
          approval_no: String(crypto.randomInt(10_000_000, 99_999_999)),
          approved_at: `${date} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`,
          merchant_name: pickMerchant(amount),
          amount,
        };
      }).filter((t) => t.approved_at.startsWith(date)),
    };
    if (!body.transactions.length) body.transactions = [{ amount: 10000, merchant_name: pickMerchant(10000) }];
  }
  const r = receiveNotification(corp, body, 'admin-test');
  res.status(r.status).json({ ...r.body, request: body });
}));

export default router;
