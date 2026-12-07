/**
 * 정산 내역
 *  - 정산 대상: 거래내역(tx_records)의 법인별·거래일별 합계
 *  - 정산일: 거래일 다음 날 (D+1)
 *  - 정산 처리: 실제 지급 금액/일시를 기록 (settlements), 거래 금액과 비교해 상태 산출
 */
import { Router } from 'express';
import { db, tx } from '../db.js';
import { wrap, bad, notFound, dateParam, toInt, csvEscape } from '../util.js';

const router = Router();

const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const todayStr = () => fmt(new Date());
export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(y, m - 1, d + n);
  return fmt(dt);
}
const nowStr = () => {
  const d = new Date();
  return `${fmt(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** 정산 상태: 거래금액 vs 지급금액 */
export function settleStatus(target, paid, settleDate) {
  if (paid === null || paid === undefined) {
    if (!target) return 'NONE';
    if (target < 0) return 'CARRY'; // 취소가 승인보다 많음 → 다음 정산에서 차감
    return settleDate > todayStr() ? 'SCHEDULED' : 'UNPAID';
  }
  if (paid === Math.max(0, target)) return 'PAID';
  return paid < target ? 'PARTIAL' : 'OVER';
}

function range(q) {
  const to = dateParam(q.to, '종료일') || addDays(todayStr(), -1);
  const from = dateParam(q.from, '시작일') || addDays(to, -13);
  if (from > to) throw bad('시작일이 종료일보다 늦습니다.');
  return { from, to };
}

/** (거래일, 법인) 단위 정산 행 */
/**
 * (거래일, 법인) 단위 정산 행
 *  - 승인: 그날 거래 (배분된 입력은 충전 요청 기준, 관리 정리로 취소된 것 제외 / 배분 안 된 입력은 입력 합계)
 *  - 취소: 그날 승인 취소된 금액 (취소일 기준)
 *  - 정산 대상 = 승인 − 취소
 */
const LIVE_CR = "(c.status != 'CANCELLED' OR c.cancel_kind = 'APPROVAL_CANCEL')";
export function settlementRows({ from, to, corporation_id: corpId }) {
  const corpCond = corpId ? 'AND r.corporation_id = ?' : '';
  const approvals = db.prepare(`
    SELECT r.record_date AS tx_date, r.corporation_id, c.name AS corporation_name,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM charge_requests c WHERE c.record_id = r.id AND ${LIVE_CR})
        THEN (SELECT COUNT(*) FROM charge_requests c WHERE c.record_id = r.id AND ${LIVE_CR}) ELSE r.tx_count END) AS approve_count,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM charge_requests c WHERE c.record_id = r.id AND ${LIVE_CR})
        THEN (SELECT SUM(amount) FROM charge_requests c WHERE c.record_id = r.id AND ${LIVE_CR}) ELSE r.total_amount END) AS approve_amount,
      COUNT(*) AS entries
    FROM tx_records r JOIN corporations c ON c.id = r.corporation_id
    WHERE r.record_date BETWEEN ? AND ? ${corpCond}
    GROUP BY r.record_date, r.corporation_id`).all(...(corpId ? [from, to, corpId] : [from, to]));
  const cancels = db.prepare(`
    SELECT substr(cr.cancelled_at, 1, 10) AS tx_date, cr.corporation_id, c.name AS corporation_name,
      COUNT(*) AS cancel_count, SUM(cr.amount) AS cancel_amount
    FROM charge_requests cr JOIN corporations c ON c.id = cr.corporation_id
    WHERE cr.cancel_kind = 'APPROVAL_CANCEL' AND substr(cr.cancelled_at, 1, 10) BETWEEN ? AND ? ${corpId ? 'AND cr.corporation_id = ?' : ''}
    GROUP BY tx_date, cr.corporation_id`).all(...(corpId ? [from, to, corpId] : [from, to]));
  const sets = db.prepare(`
    SELECT s.*, c.name AS corporation_name, u.name AS created_by_name
    FROM settlements s JOIN corporations c ON c.id = s.corporation_id LEFT JOIN users u ON u.id = s.created_by
    WHERE s.tx_date BETWEEN ? AND ? ${corpId ? 'AND s.corporation_id = ?' : ''}`).all(...(corpId ? [from, to, corpId] : [from, to]));

  const map = new Map();
  const get = (d, cId, name) => {
    const k = `${d}|${cId}`;
    if (!map.has(k)) {
      map.set(k, { tx_date: d, corporation_id: cId, corporation_name: name,
        approve_count: 0, approve_amount: 0, cancel_count: 0, cancel_amount: 0, entries: 0, settlement: null });
    }
    return map.get(k);
  };
  for (const a of approvals) Object.assign(get(a.tx_date, a.corporation_id, a.corporation_name), {
    approve_count: a.approve_count || 0, approve_amount: a.approve_amount || 0, entries: a.entries });
  for (const c of cancels) Object.assign(get(c.tx_date, c.corporation_id, c.corporation_name), {
    cancel_count: c.cancel_count, cancel_amount: c.cancel_amount });
  for (const st of sets) get(st.tx_date, st.corporation_id, st.corporation_name).settlement = st;

  return [...map.values()].map((r) => {
    const settleDate = addDays(r.tx_date, 1);
    const target = r.approve_amount - r.cancel_amount; // 정산 대상 (순액)
    const paid = r.settlement ? r.settlement.paid_amount : null;
    return {
      id: `${r.tx_date}-${r.corporation_id}`,
      ...r,
      tx_count: r.approve_count,
      tx_amount: target,
      settle_date: settleDate,
      settlement_id: r.settlement?.id ?? null,
      paid_amount: paid ?? 0,
      paid_at: r.settlement?.paid_at ?? null,
      memo: r.settlement?.memo ?? null,
      created_by_name: r.settlement?.created_by_name ?? null,
      unpaid_amount: Math.max(0, target - (paid ?? 0)),
      carry_amount: target < 0 ? -target : 0,
      diff: (paid ?? 0) - target,
      status: settleStatus(target, paid, settleDate),
    };
  }).filter((r) => r.approve_count || r.cancel_count || r.settlement_id)
    .sort((a, b) => (a.tx_date === b.tx_date ? b.approve_amount - a.approve_amount : b.tx_date.localeCompare(a.tx_date)));
}

function summarize(rows) {
  const s = { tx_count: 0, tx_amount: 0, approve_count: 0, approve_amount: 0, cancel_count: 0, cancel_amount: 0,
    paid_amount: 0, unpaid_amount: 0, carry_amount: 0, corporations: 0, paid_corporations: 0, unpaid_corporations: 0 };
  for (const r of rows) {
    s.tx_count += r.tx_count;
    s.tx_amount += r.tx_amount;
    s.approve_count += r.approve_count;
    s.approve_amount += r.approve_amount;
    s.cancel_count += r.cancel_count;
    s.cancel_amount += r.cancel_amount;
    s.paid_amount += r.paid_amount;
    s.unpaid_amount += r.unpaid_amount;
    s.carry_amount += r.carry_amount;
    s.corporations += 1;
    if (r.status === 'PAID' || r.status === 'OVER') s.paid_corporations += 1;
    if (r.status === 'UNPAID' || r.status === 'PARTIAL' || r.status === 'SCHEDULED') s.unpaid_corporations += 1;
  }
  return s;
}

/** 전날 거래 → 오늘 정산 요약 (기준일 지정 가능: date = 거래일) */
router.get('/summary', wrap((req, res) => {
  const txDate = dateParam(req.query.date, '거래일') || addDays(todayStr(), -1);
  const rows = settlementRows({ from: txDate, to: txDate, corporation_id: req.query.corporation_id });
  res.json({ tx_date: txDate, settle_date: addDays(txDate, 1), ...summarize(rows), rows });
}));

/**
 * 가맹점별 정산 상세 (date: 거래일, corporation_id 선택)
 *  승인: 그날 거래 (충전 요청 기준, 관리 정리로 취소된 것 제외) / 취소: 그날 취소된 것
 *  배분 안 된 입력(건별 정보 없음)은 '가맹점 정보 없음(합계 입력)'으로 묶음
 */
router.get('/merchants', wrap((req, res) => {
  const date = dateParam(req.query.date, '거래일');
  if (!date) throw bad('거래일을 입력해 주세요.');
  const corpId = req.query.corporation_id || null;
  const cc = corpId ? 'AND cr.corporation_id = ?' : '';
  const args = corpId ? [date, corpId] : [date];
  const items = [
    ...db.prepare(`SELECT cr.id, 'APPROVAL' AS kind, cr.merchant_name, cr.amount, COALESCE(cr.tx_at, cr.requested_at) AS at,
        cr.status, cr.corporation_id, c.name AS corporation_name, k.card_no
      FROM charge_requests cr JOIN corporations c ON c.id = cr.corporation_id LEFT JOIN cards k ON k.id = cr.card_id
      JOIN tx_records r ON r.id = cr.record_id
      WHERE r.record_date = ? AND ${LIVE_CR.replace(/c\./g, 'cr.')} ${cc}`).all(...args),
    ...db.prepare(`SELECT cr.id, 'CANCEL' AS kind, cr.merchant_name, cr.amount, cr.cancelled_at AS at, cr.status,
        cr.corporation_id, c.name AS corporation_name, k.card_no, COALESCE(cr.tx_at, cr.requested_at) AS orig_at, cr.cancel_reason
      FROM charge_requests cr JOIN corporations c ON c.id = cr.corporation_id LEFT JOIN cards k ON k.id = cr.card_id
      WHERE cr.cancel_kind = 'APPROVAL_CANCEL' AND substr(cr.cancelled_at, 1, 10) = ? ${cc}`).all(...args),
  ];
  // 배분 안 된 입력 (건별 정보 없음)
  const plain = db.prepare(`SELECT r.id, r.tx_count, r.total_amount, r.corporation_id, c.name AS corporation_name
    FROM tx_records r JOIN corporations c ON c.id = r.corporation_id
    WHERE r.record_date = ? ${corpId ? 'AND r.corporation_id = ?' : ''}
      AND NOT EXISTS (SELECT 1 FROM charge_requests x WHERE x.record_id = r.id AND (x.status != 'CANCELLED' OR x.cancel_kind = 'APPROVAL_CANCEL'))`).all(...args);

  const map = new Map();
  const get = (name) => {
    const key = name || '(가맹점 미상)';
    if (!map.has(key)) map.set(key, { id: key, merchant_name: key, approve_count: 0, approve_amount: 0, cancel_count: 0, cancel_amount: 0, corporations: new Set(), items: [] });
    return map.get(key);
  };
  for (const it of items) {
    const m = get(it.merchant_name);
    if (it.kind === 'APPROVAL') { m.approve_count += 1; m.approve_amount += it.amount; } else { m.cancel_count += 1; m.cancel_amount += it.amount; }
    m.corporations.add(it.corporation_name);
    m.items.push(it);
  }
  for (const p of plain) {
    const m = get('가맹점 정보 없음 (합계 입력)');
    m.approve_count += p.tx_count; m.approve_amount += p.total_amount; m.corporations.add(p.corporation_name);
    m.plain = true;
  }
  const rows = [...map.values()].map((m) => ({
    ...m, corporations: [...m.corporations], net_amount: m.approve_amount - m.cancel_amount,
    items: m.items.sort((a, b) => String(b.at).localeCompare(String(a.at))),
  })).sort((a, b) => b.net_amount - a.net_amount);
  const sum = rows.reduce((s2, r) => ({
    approve_count: s2.approve_count + r.approve_count, approve_amount: s2.approve_amount + r.approve_amount,
    cancel_count: s2.cancel_count + r.cancel_count, cancel_amount: s2.cancel_amount + r.cancel_amount,
  }), { approve_count: 0, approve_amount: 0, cancel_count: 0, cancel_amount: 0 });
  res.json({ date, settle_date: addDays(date, 1), corporation_id: corpId, merchants: rows.length,
    summary: { ...sum, net_amount: sum.approve_amount - sum.cancel_amount }, rows });
}));

/**
 * 카드별 정산 → 카드에 할당된 가맹점 → 건별 거래
 *  date: 거래일, corporation_id: 선택 (없으면 그날 거래가 있는 모든 법인의 카드)
 *  카드별: 승인/취소/정산 대상, 충전 완료, 충전 필요(실패·대기), 현재 잔액·한도
 *  카드에 배정 못 한 실패 건 → '미배정', 카드 배분 없는 합계 입력 → '합계 입력' 그룹
 */
router.get('/cards', wrap((req, res) => {
  const date = dateParam(req.query.date, '거래일');
  if (!date) throw bad('거래일을 입력해 주세요.');
  const corpId = req.query.corporation_id ? Number(req.query.corporation_id) : null;
  let corp = null;
  if (corpId) {
    corp = db.prepare('SELECT id, name FROM corporations WHERE id = ?').get(corpId);
    if (!corp) throw notFound('법인');
  }
  const cc = corpId ? 'AND cr.corporation_id = ?' : '';
  const args = corpId ? [date, corpId] : [date];
  const LIVE = LIVE_CR.replace(/c\./g, 'cr.');
  const items = [
    ...db.prepare(`SELECT cr.id, 'APPROVAL' AS kind, cr.card_id, cr.merchant_name, cr.amount, COALESCE(cr.tx_at, cr.requested_at) AS at,
        cr.status, cr.fail_reason, cr.corporation_id, c.name AS corporation_name
      FROM charge_requests cr JOIN corporations c ON c.id = cr.corporation_id JOIN tx_records r ON r.id = cr.record_id
      WHERE r.record_date = ? AND ${LIVE} ${cc}`).all(...args),
    ...db.prepare(`SELECT cr.id, 'CANCEL' AS kind, cr.card_id, cr.merchant_name, cr.amount, cr.cancelled_at AS at, cr.status,
        cr.cancel_reason, COALESCE(cr.tx_at, cr.requested_at) AS orig_at, cr.corporation_id, c.name AS corporation_name
      FROM charge_requests cr JOIN corporations c ON c.id = cr.corporation_id
      WHERE cr.cancel_kind = 'APPROVAL_CANCEL' AND substr(cr.cancelled_at, 1, 10) = ? ${cc}`).all(...args),
  ];
  const plain = db.prepare(`SELECT r.id, r.tx_count, r.total_amount, r.corporation_id, c.name AS corporation_name
    FROM tx_records r JOIN corporations c ON c.id = r.corporation_id
    WHERE r.record_date = ? ${corpId ? 'AND r.corporation_id = ?' : ''}
      AND NOT EXISTS (SELECT 1 FROM charge_requests x WHERE x.record_id = r.id AND (x.status != 'CANCELLED' OR x.cancel_kind = 'APPROVAL_CANCEL'))`).all(...args);

  // 카드 목록: 법인 지정 시 그 법인 모든 카드, 아니면 그날 거래가 있는 카드
  const cardIds = [...new Set(items.map((it) => it.card_id).filter(Boolean))];
  const cards = corpId
    ? db.prepare(`SELECT k.id, k.card_no, k.holder_name, k.balance, k.limit_amount, k.status, k.corporation_id, c.name AS corporation_name, i.name AS issuer_name
        FROM cards k JOIN corporations c ON c.id = k.corporation_id LEFT JOIN issuers i ON i.id = k.issuer_id
        WHERE k.corporation_id = ? ORDER BY k.status = 'ACTIVE' DESC, k.id`).all(corpId)
    : cardIds.length ? db.prepare(`SELECT k.id, k.card_no, k.holder_name, k.balance, k.limit_amount, k.status, k.corporation_id, c.name AS corporation_name, i.name AS issuer_name
        FROM cards k JOIN corporations c ON c.id = k.corporation_id LEFT JOIN issuers i ON i.id = k.issuer_id
        WHERE k.id IN (${cardIds.map(() => '?').join(',')})`).all(...cardIds) : [];

  const groups = new Map();
  const blank = (o) => ({ approve_count: 0, approve_amount: 0, cancel_count: 0, cancel_amount: 0, need_count: 0, need_amount: 0, merchants: new Map(), ...o });
  for (const k of cards) groups.set(k.id, blank({ ...k, card_id: k.id }));
  const groupOf = (it) => {
    const key = it.card_id ?? `none-${it.corporation_id}`;
    if (!groups.has(key)) {
      groups.set(key, blank({ id: key, card_id: null, card_no: null, holder_name: '미배정 (충전할 카드 없음)', balance: null, limit_amount: null,
        status: null, corporation_id: it.corporation_id, corporation_name: it.corporation_name, unassigned: true }));
    }
    return groups.get(key);
  };
  for (const it of items) {
    const g = groupOf(it);
    const mName = it.merchant_name || '(가맹점 미상)';
    if (!g.merchants.has(mName)) g.merchants.set(mName, { merchant_name: mName, approve_count: 0, approve_amount: 0, cancel_count: 0, cancel_amount: 0, need_amount: 0, items: [] });
    const m = g.merchants.get(mName);
    if (it.kind === 'APPROVAL') {
      g.approve_count += 1; g.approve_amount += it.amount; m.approve_count += 1; m.approve_amount += it.amount;
      if (it.status === 'FAILED' || it.status === 'REQUESTED') { g.need_count += 1; g.need_amount += it.amount; m.need_amount += it.amount; }
    } else {
      g.cancel_count += 1; g.cancel_amount += it.amount; m.cancel_count += 1; m.cancel_amount += it.amount;
    }
    m.items.push(it);
  }
  for (const p of plain) {
    const key = `plain-${p.corporation_id}`;
    if (!groups.has(key)) {
      groups.set(key, blank({ id: key, card_id: null, card_no: null, holder_name: '합계 입력 (카드 배분 없음)', balance: null, limit_amount: null,
        status: null, corporation_id: p.corporation_id, corporation_name: p.corporation_name, plain: true }));
    }
    const g = groups.get(key);
    g.approve_count += p.tx_count; g.approve_amount += p.total_amount;
  }

  const rows = [...groups.values()].map((g) => {
    const merchants = [...g.merchants.values()].map((m) => ({
      ...m, id: m.merchant_name, net_amount: m.approve_amount - m.cancel_amount,
      items: m.items.sort((a, b) => String(b.at).localeCompare(String(a.at))),
    })).sort((a, b) => b.net_amount - a.net_amount);
    return {
      ...g, merchants, merchant_count: merchants.length,
      net_amount: g.approve_amount - g.cancel_amount,
      charged_amount: g.plain ? 0 : g.approve_amount - g.need_amount - g.cancel_amount,
      room: g.limit_amount > 0 ? Math.max(0, g.limit_amount - g.balance) : null,
    };
  });
  if (!corpId) rows.sort((a, b) => b.net_amount - a.net_amount);
  const sum = rows.reduce((s2, r) => ({
    approve_amount: s2.approve_amount + r.approve_amount, approve_count: s2.approve_count + r.approve_count,
    cancel_amount: s2.cancel_amount + r.cancel_amount, cancel_count: s2.cancel_count + r.cancel_count,
    need_amount: s2.need_amount + r.need_amount, need_count: s2.need_count + r.need_count,
    charged_amount: s2.charged_amount + r.charged_amount, balance: s2.balance + (r.balance || 0),
  }), { approve_amount: 0, approve_count: 0, cancel_amount: 0, cancel_count: 0, need_amount: 0, need_count: 0, charged_amount: 0, balance: 0 });
  const realCards = rows.filter((r) => r.card_id);
  res.json({
    date, settle_date: addDays(date, 1), corporation_id: corpId, corporation_name: corp?.name || null,
    summary: { ...sum, net_amount: sum.approve_amount - sum.cancel_amount, cards: realCards.length,
      active_cards: realCards.filter((c) => c.status === 'ACTIVE').length,
      merchants: new Set(items.map((it) => it.merchant_name)).size },
    rows,
  });
}));

/** 거래일별 정산 현황 */
router.get('/daily', wrap((req, res) => {
  const { from, to } = range(req.query);
  const rows = settlementRows({ from, to, corporation_id: req.query.corporation_id });
  const byDate = new Map();
  for (const r of rows) {
    const d = byDate.get(r.tx_date) || [];
    d.push(r);
    byDate.set(r.tx_date, d);
  }
  const days = [...byDate.entries()].map(([date, list]) => {
    const s = summarize(list);
    const status = list.every((r) => r.status === 'PAID' || r.status === 'NONE' || r.status === 'CARRY') ? (list.some((r) => r.status === 'PAID') ? 'PAID' : list.some((r) => r.status === 'CARRY') ? 'CARRY' : 'NONE')
      : list.some((r) => r.status === 'UNPAID' || r.status === 'PARTIAL') ? (s.paid_amount ? 'PARTIAL' : 'UNPAID')
        : list.some((r) => r.status === 'OVER') ? 'OVER' : 'SCHEDULED';
    return { id: date, tx_date: date, settle_date: addDays(date, 1), ...s, status };
  }).sort((a, b) => b.tx_date.localeCompare(a.tx_date));
  res.json({ from, to, rows: days, summary: summarize(rows) });
}));

/** (거래일, 법인) 단위 목록 */
router.get('/', wrap((req, res) => {
  const { from, to } = range(req.query);
  let rows = settlementRows({ from, to, corporation_id: req.query.corporation_id });
  if (req.query.status) rows = rows.filter((r) => r.status === req.query.status);
  res.json({ from, to, rows, summary: summarize(rows) });
}));

router.get('/export.csv', wrap((req, res) => {
  const { from, to } = range(req.query);
  const rows = settlementRows({ from, to, corporation_id: req.query.corporation_id });
  const ST = { PAID: '정산완료', PARTIAL: '부분정산', OVER: '초과정산', UNPAID: '미정산', SCHEDULED: '정산예정', CARRY: '차감이월', NONE: '-' };
  const header = ['거래일', '정산일', '법인', '승인건수', '승인금액', '취소건수', '취소금액', '정산대상(순액)', '정산금액', '미정산금액', '상태', '지급일시', '메모'];
  const lines = rows.map((r) => [r.tx_date, r.settle_date, r.corporation_name, r.approve_count, r.approve_amount, r.cancel_count,
    r.cancel_amount, r.tx_amount, r.paid_amount, r.unpaid_amount, ST[r.status], r.paid_at, r.memo].map(csvEscape).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="settlements_${from}_${to}.csv"`);
  res.send('﻿' + [header.join(','), ...lines].join('\r\n'));
}));

function txAmountOf(corpId, date) {
  const row = settlementRows({ from: date, to: date, corporation_id: corpId })[0];
  return row ? Math.max(0, row.tx_amount) : 0;
}

/** 정산 처리 (없으면 생성, 있으면 수정). paid_amount 미입력 시 거래 금액 전액 */
router.post('/', wrap((req, res) => {
  const b = req.body || {};
  const date = dateParam(b.tx_date, '거래일');
  if (!date) throw bad('거래일을 입력해 주세요.');
  const corp = db.prepare('SELECT id FROM corporations WHERE id = ?').get(b.corporation_id);
  if (!corp) throw notFound('법인');
  const amount = b.paid_amount === undefined || b.paid_amount === ''
    ? txAmountOf(corp.id, date)
    : toInt(String(b.paid_amount).replace(/[,\s원]/g, ''), '정산 금액');
  const paidAt = b.paid_at ? String(b.paid_at).replace('T', ' ').slice(0, 19) : nowStr();
  if (!/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(paidAt)) throw bad('지급일시 형식이 올바르지 않습니다.');
  db.prepare(`
    INSERT INTO settlements (corporation_id, tx_date, paid_amount, paid_at, memo, created_by)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (corporation_id, tx_date) DO UPDATE SET paid_amount = excluded.paid_amount, paid_at = excluded.paid_at,
      memo = excluded.memo, updated_at = datetime('now','localtime')`)
    .run(corp.id, date, amount, paidAt.length === 16 ? `${paidAt}:00` : paidAt, b.memo || null, req.user.id);
  const row = settlementRows({ from: date, to: date, corporation_id: corp.id })[0];
  res.status(201).json(row);
}));

/** 거래일 하나의 미정산 법인 일괄 정산 (거래 금액 전액) */
router.post('/bulk', wrap((req, res) => {
  const date = dateParam(req.body?.tx_date, '거래일');
  if (!date) throw bad('거래일을 입력해 주세요.');
  const targets = settlementRows({ from: date, to: date, corporation_id: req.body?.corporation_id })
    .filter((r) => (r.status === 'UNPAID' || r.status === 'SCHEDULED' || r.status === 'PARTIAL') && r.tx_amount > 0);
  if (!targets.length) throw bad('정산할 대상이 없습니다.');
  const paidAt = nowStr();
  tx(() => {
    for (const r of targets) {
      db.prepare(`
        INSERT INTO settlements (corporation_id, tx_date, paid_amount, paid_at, memo, created_by) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (corporation_id, tx_date) DO UPDATE SET paid_amount = excluded.paid_amount, paid_at = excluded.paid_at,
          updated_at = datetime('now','localtime')`)
        .run(r.corporation_id, date, r.tx_amount, paidAt, '일괄 정산', req.user.id);
    }
  });
  res.status(201).json({ count: targets.length, amount: targets.reduce((s, r) => s + r.tx_amount, 0) });
}));

/** 법인별 정산 현황 (기간 내 미정산 등) — 법인 선택 탭용 */
router.get('/by-corporation', wrap((req, res) => {
  const { from, to } = range(req.query);
  const rows = settlementRows({ from, to });
  const corps = db.prepare('SELECT id, name, status FROM corporations ORDER BY name').all();
  res.json({
    from, to,
    rows: corps.map((c) => {
      const list = rows.filter((r) => r.corporation_id === c.id);
      return { corporation_id: c.id, corporation_name: c.name, status: c.status, ...summarize(list),
        last_tx_date: list.reduce((m, r) => (r.tx_date > m ? r.tx_date : m), '') || null };
    }),
  });
}));

/** 정산 취소 */
router.delete('/:id', wrap((req, res) => {
  const r = db.prepare('DELETE FROM settlements WHERE id = ?').run(Number(req.params.id));
  if (!r.changes) throw notFound('정산 내역');
  res.json({ ok: true });
}));

export default router;
