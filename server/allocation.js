/**
 * 거래내역(수동 입력) → 법인 선불카드 충전 자동 배분
 *
 * 거래건수 N, 총 금액 A 를 입력하면 해당 법인의 정상(ACTIVE) 카드들에
 * 금액이 서로 다른 충전 거래 N건을 만들어 합계가 정확히 A 가 되도록 나눈다.
 * 실제 사용처럼 '균등하지 않게' 나눈다:
 *  - 금액: 로그정규 분포(소액 다수 + 고액 일부), 100원 단위 금액도 섞임
 *  - 카드: 카드마다 사용량 가중치를 무작위로 부여(많이 쓰는 카드/적게 쓰는 카드/미사용 카드),
 *          가중치 비례 무작위 배정, 카드 충전 한도 준수
 *  - 시각: 거래일 09:00~21:59 사이 무작위 (오늘이면 현재 시각 이전)
 */
import crypto from 'node:crypto';
import { db } from './db.js';
import { applyTransaction } from './ledger.js';
import { bad } from './util.js';
import { pickMerchant } from './merchants.js';

export const MAX_ALLOC_COUNT = 5000;

const rnd = () => crypto.randomInt(0, 1_000_000) / 1_000_000;
/** 표준정규 난수 (Box-Muller) */
const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd() * 0.999999)) * Math.cos(2 * Math.PI * rnd());
/** 로그정규 가중치: 평균 1 근처, sigma 클수록 편차 큼 */
const logNormal = (sigma) => Math.exp(gauss() * sigma);
const pad = (n) => String(n).padStart(2, '0');

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 합계가 정확히 total 이 되는 count 개의 금액 (균등하지 않게)
 *  - 기본 100원 단위(불가능하면 1원), 약 70%는 1,000원 단위로 반올림해 자연스럽게
 */
export function splitAmount(total, count) {
  if (count < 1) throw bad('거래건수는 1건 이상이어야 합니다.');
  if (total < count) throw bad(`총 금액(${total.toLocaleString()}원)은 거래건수(${count.toLocaleString()}건) 이상이어야 합니다.`);
  const unit = total >= count * 100 ? 100 : 1;
  const units = Math.floor(total / unit);
  const leftover = total - units * unit;

  // 로그정규 가중치: 소액이 많고 고액이 가끔 (편차 큼)
  const weights = Array.from({ length: count }, () => logNormal(0.85));
  const wsum = weights.reduce((s, w) => s + w, 0);
  const extra = units - count; // 각 1단위씩 먼저 배정
  const parts = weights.map((w) => 1 + Math.floor((extra * w) / wsum));
  // 일부 금액은 1,000원 단위로 맞춤 (차액은 나머지로 이동)
  const free = []; // 1,000원 단위로 맞추지 않은 금액 (차액 조정용)
  for (let i = 0; i < count; i++) {
    if (unit === 100 && rnd() < 0.7 && parts[i] >= 10) parts[i] = Math.max(10, Math.round(parts[i] / 10) * 10);
    else free.push(i);
  }
  if (!free.length) free.push(crypto.randomInt(0, count));
  let diff = units - parts.reduce((s, v) => s + v, 0);
  // 차액 조정: 우선 단위를 맞추지 않은 금액에서, 1단위 미만으로 내려가지 않게
  let guard = 0;
  while (diff !== 0 && guard++ < 1_000_000) {
    const pool = guard > 10_000 ? null : free; // 조정이 오래 걸리면 전체에서
    const i = pool ? pool[crypto.randomInt(0, pool.length)] : crypto.randomInt(0, count);
    if (diff > 0) {
      const add = Math.min(diff, 1 + crypto.randomInt(0, Math.max(1, Math.ceil(diff / count))));
      parts[i] += add; diff -= add;
    } else if (parts[i] > 1) {
      const sub = Math.min(-diff, parts[i] - 1, 1 + crypto.randomInt(0, Math.max(1, Math.ceil(-diff / count))));
      parts[i] -= sub; diff += sub;
    }
  }

  const amounts = parts.map((p) => p * unit);
  if (leftover) {
    const maxIdx = amounts.indexOf(Math.max(...amounts));
    amounts[maxIdx] += leftover;
  }
  return amounts;
}

function randomTimes(date, count) {
  const now = new Date();
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  let start = 9 * 3600;
  let end = 22 * 3600 - 1;
  if (date === today) {
    // 오늘: 현재 시각 이전으로만 (오전 9시 전이면 0시부터)
    if (nowSec < start + 60) start = 0;
    end = Math.max(start + 1, Math.min(end, nowSec));
  }
  return Array.from({ length: count }, () => start + crypto.randomInt(0, end - start + 1))
    .sort((a, b) => a - b)
    .map((s) => `${date} ${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`);
}

const nowStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** 충전 요청 번호: CR-YYYYMMDD-000123 */
export const requestNo = (cr) => `CR-${String(cr.requested_at || '').slice(0, 10).replace(/-/g, '')}-${String(cr.id).padStart(6, '0')}`;

/**
 * 충전 요청 처리 (선불사업자 충전 요청 → 결과 반영). DB 트랜잭션 안에서 호출.
 * 성공: 카드 잔액 증가(원장 CHARGE 거래 생성) + COMPLETED / 실패: FAILED + 사유 (예외를 던지지 않음)
 */
export function processChargeRequest(id, userId) {
  const cr = db.prepare('SELECT * FROM charge_requests WHERE id = ?').get(id);
  const fail = (reason) => {
    db.prepare("UPDATE charge_requests SET status = 'FAILED', fail_reason = ?, attempts = attempts + 1, completed_at = ? WHERE id = ?")
      .run(reason, nowStr(), id);
    return { ok: false, reason };
  };
  if (!cr.card_id) return fail(cr.fail_reason || '배정 가능한 카드가 없습니다.');
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(cr.card_id);
  if (!card) return fail('카드를 찾을 수 없습니다.');
  if (card.status !== 'ACTIVE') return fail(`카드 상태가 정상이 아닙니다. (${card.status})`);
  const issuer = card.issuer_id ? db.prepare('SELECT * FROM issuers WHERE id = ?').get(card.issuer_id) : null;
  if (issuer && issuer.status !== 'ACTIVE') return fail(`선불사업자(${issuer.name})가 비활성 상태입니다.`);
  if (card.limit_amount > 0 && card.balance + cr.amount > card.limit_amount) {
    return fail(`충전 한도 초과 (한도 ${card.limit_amount.toLocaleString()}원, 잔액 ${card.balance.toLocaleString()}원)`);
  }
  const record = cr.record_id ? db.prepare('SELECT pg_id FROM tx_records WHERE id = ?').get(cr.record_id) : null;
  let txId;
  try {
    txId = applyTransaction({
      card_id: card.id, pg_id: record?.pg_id || null, type: 'CHARGE', amount: cr.amount, merchant_name: cr.merchant_name,
      memo: `충전요청 ${requestNo(cr)}`, transacted_at: cr.tx_at, created_by: userId, record_id: cr.record_id,
    });
  } catch (e) {
    return fail(e.message);
  }
  db.prepare(`UPDATE charge_requests SET status = 'COMPLETED', transaction_id = ?, issuer_id = ?, fail_reason = NULL,
    attempts = attempts + 1, completed_at = ? WHERE id = ?`).run(txId, card.issuer_id, nowStr(), id);
  return { ok: true, transaction_id: txId };
}

/** 충전 요청 생성 + 즉시 처리 */
export function createChargeRequest({ corporation_id, record_id, card_id, amount, merchant_name, tx_at, source, external_ref, fail_reason }, userId) {
  const issuerId = card_id ? db.prepare('SELECT issuer_id FROM cards WHERE id = ?').get(card_id)?.issuer_id ?? null : null;
  const id = Number(db.prepare(`
    INSERT INTO charge_requests (corporation_id, record_id, card_id, issuer_id, amount, merchant_name, tx_at, source, external_ref, fail_reason, requested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    corporation_id, record_id ?? null, card_id ?? null, issuerId, amount, merchant_name ?? null, tx_at ?? null,
    source || 'MANUAL', external_ref ?? null, fail_reason ?? null, nowStr(),
  ).lastInsertRowid);
  const r = processChargeRequest(id, userId);
  return { id, ...r };
}

/** 법인 정상 카드 (한도 여유·가중치 포함) */
function corpCards(corporationId) {
  return db.prepare("SELECT id, balance, limit_amount FROM cards WHERE corporation_id = ? AND status = 'ACTIVE'")
    .all(corporationId)
    .map((c) => ({ id: c.id, room: c.limit_amount > 0 ? Math.max(0, c.limit_amount - c.balance) : Infinity, n: 0, w: logNormal(1.1) }));
}

function weightedPick(list) {
  const sumW = list.reduce((s, c) => s + c.w, 0);
  if (sumW <= 0) return list[crypto.randomInt(0, list.length)];
  let x = rnd() * sumW;
  for (const c of list) { x -= c.w; if (x <= 0) return c; }
  return list[list.length - 1];
}

/**
 * 거래내역 1건 → 법인 선불카드 충전 요청 (DB 트랜잭션 안에서 호출)
 * @param opts.strict  true(수동 입력): 카드 없음/한도 부족이면 예외 → 저장 안 됨
 *                     false(통보): 저장하고, 배정 못 한 건은 '실패' 충전 요청으로 남김(재시도 가능)
 * @param opts.items   건별 거래 [{ amount, merchant_name, tx_at, external_ref }] — 없으면 건수/총액을 나눠 생성
 * @returns {{ count, amount, cards, requests, completed, failed }}
 */
export function allocateRecord(record, userId, { strict = true, source = 'MANUAL', items = null } = {}) {
  const count = items ? items.length : Number(record.tx_count);
  const total = items ? items.reduce((s, it) => s + it.amount, 0) : Number(record.total_amount);
  if (!total && !count) return { count: 0, amount: 0, cards: 0, requests: 0, completed: 0, failed: 0 };
  if (count > MAX_ALLOC_COUNT) throw bad(`카드 배분은 1회 입력당 최대 ${MAX_ALLOC_COUNT.toLocaleString()}건까지 가능합니다.`);
  const corpName = db.prepare('SELECT name FROM corporations WHERE id = ?').get(record.corporation_id)?.name || '';

  const cards = corpCards(record.corporation_id);
  if (strict) {
    if (!cards.length) throw bad(`${corpName}: 정상 상태의 발급 카드가 없어 배분할 수 없습니다. 먼저 카드를 발급하세요.`);
    const capacity = cards.reduce((s, c) => s + c.room, 0);
    if (capacity < total) {
      throw bad(`${corpName}: 카드 충전 한도 여유(${capacity.toLocaleString()}원)가 총 금액보다 적습니다. 한도를 늘리거나 카드를 추가 발급하세요.`);
    }
  }

  const list = items
    ? items.map((it) => ({ ...it }))
    : splitAmount(total, count).map((amount) => ({ amount, merchant_name: pickMerchant(amount) }));
  // 카드 사용량 가중치: 카드가 4장 이상이면 일부(약 20%)는 이번 배분에서 쉬게 함
  if (cards.length >= 4) {
    for (const c of cards) if (rnd() < 0.2) c.w = 0;
    if (!cards.some((c) => c.w > 0)) cards[crypto.randomInt(0, cards.length)].w = 1;
  }
  // 큰 금액부터, 한도 여유가 있는 카드 중 가중치 비례 무작위
  const order = list.map((a, i) => i).sort((a, b) => list[b].amount - list[a].amount);
  for (const i of order) {
    const fit = cards.filter((c) => c.room >= list[i].amount);
    if (!fit.length) {
      if (strict) throw bad(`${corpName}: 카드별 충전 한도 때문에 ${list[i].amount.toLocaleString()}원을 배정할 카드가 없습니다.`);
      list[i].card_id = null;
      list[i].fail_reason = cards.length ? '배정 가능한 카드 없음 (충전 한도 부족)' : '정상 상태의 발급 카드가 없습니다.';
      continue;
    }
    const active = fit.filter((c) => c.w > 0);
    const c = weightedPick(active.length ? active : fit);
    c.room -= list[i].amount;
    c.n += 1;
    list[i].card_id = c.id;
  }

  // 시각: 통보에 승인시각이 있으면 사용, 없으면 거래일 내 무작위
  const times = randomTimes(record.record_date, count);
  const ordered = items ? list : shuffle(list);
  let k = 0;
  for (const it of ordered) if (!it.tx_at) it.tx_at = times[k++];
  ordered.sort((a, b) => String(a.tx_at).localeCompare(String(b.tx_at)));

  let completed = 0;
  let failed = 0;
  for (const it of ordered) {
    const r = createChargeRequest({
      corporation_id: record.corporation_id, record_id: record.id, card_id: it.card_id, amount: it.amount,
      merchant_name: it.merchant_name, tx_at: it.tx_at, source, external_ref: it.external_ref, fail_reason: it.fail_reason,
    }, userId);
    if (r.ok) completed++; else failed++;
  }
  if (strict && failed) {
    const reason = db.prepare("SELECT fail_reason FROM charge_requests WHERE record_id = ? AND status = 'FAILED' LIMIT 1").get(record.id)?.fail_reason;
    throw bad(`${corpName}: 충전 요청 실패 - ${reason}`);
  }
  return { count, amount: total, cards: cards.filter((c) => c.n > 0).length, requests: count, completed, failed };
}

/** 실패한 충전 요청 재시도 (카드 지정 가능, 미지정 시 자동 배정) */
export function retryChargeRequest(id, { card_id } = {}, userId) {
  const cr = db.prepare('SELECT * FROM charge_requests WHERE id = ?').get(id);
  if (!cr) throw bad('충전 요청을 찾을 수 없습니다.');
  if (cr.status !== 'FAILED') throw bad('실패한 충전 요청만 재시도할 수 있습니다.');
  let cardId = card_id ? Number(card_id) : null;
  if (cardId) {
    loadCard(cardId, cr.corporation_id);
  } else {
    const fit = corpCards(cr.corporation_id).filter((c) => c.room >= cr.amount);
    if (!fit.length) throw bad('충전 가능한 정상 카드가 없습니다. 카드 발급·한도를 확인하세요.');
    cardId = weightedPick(fit).id;
  }
  const issuerId = db.prepare('SELECT issuer_id FROM cards WHERE id = ?').get(cardId)?.issuer_id ?? null;
  db.prepare("UPDATE charge_requests SET card_id = ?, issuer_id = ?, status = 'REQUESTED', fail_reason = NULL WHERE id = ?").run(cardId, issuerId, id);
  const r = processChargeRequest(id, userId);
  if (cr.record_id && r.ok) syncRecordTotals(cr.record_id);
  return r;
}

/** 배분된 충전 거래를 취소하고 카드 잔액을 되돌린다 (DB 트랜잭션 안에서 호출) */
export function revertAllocation(recordId) {
  db.prepare(`UPDATE charge_requests SET status = 'CANCELLED', cancel_kind = 'ADMIN', cancelled_at = ?
    WHERE record_id = ? AND status IN ('REQUESTED','FAILED')`).run(nowStr(), recordId);
  const txs = db.prepare("SELECT id, card_id, amount FROM transactions WHERE record_id = ? AND status = 'APPROVED' AND type = 'CHARGE'").all(recordId);
  if (!txs.length) return 0;
  const byCard = new Map();
  for (const t of txs) byCard.set(t.card_id, (byCard.get(t.card_id) || 0) + t.amount);
  for (const [cardId, amt] of byCard) {
    const card = db.prepare('SELECT card_no, balance FROM cards WHERE id = ?').get(cardId);
    if (card.balance < amt) {
      throw bad(`카드 ${card.card_no.slice(-4)}의 잔액(${card.balance.toLocaleString()}원)이 배분된 충전액(${amt.toLocaleString()}원)보다 적어 되돌릴 수 없습니다.`);
    }
  }
  for (const [cardId, amt] of byCard) db.prepare('UPDATE cards SET balance = balance - ? WHERE id = ?').run(amt, cardId);
  db.prepare("UPDATE transactions SET status = 'CANCELLED' WHERE record_id = ? AND status = 'APPROVED'").run(recordId);
  db.prepare(`UPDATE charge_requests SET status = 'CANCELLED', cancel_kind = 'ADMIN', cancelled_at = ?
    WHERE record_id = ? AND status = 'COMPLETED'`).run(nowStr(), recordId);
  return txs.length;
}

/* ---------- 배분된 충전 개별 수정 ---------- */

/** 입력의 거래건수/총 금액을 현재 배분 합계로 맞춘다 */
export function syncRecordTotals(recordId) {
  const s = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) a FROM charge_requests
    WHERE record_id = ? AND status != 'CANCELLED'`).get(recordId);
  db.prepare("UPDATE tx_records SET tx_count = ?, total_amount = ?, updated_at = datetime('now','localtime') WHERE id = ?")
    .run(s.n, s.a, recordId);
  return { tx_count: s.n, total_amount: s.a };
}

function loadCard(cardId, corporationId) {
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId);
  if (!card) throw bad('카드를 찾을 수 없습니다.');
  if (card.corporation_id !== corporationId) throw bad('이 법인에 발급된 카드만 선택할 수 있습니다.');
  return card;
}

function checkRoom(card, add) {
  if (card.limit_amount > 0 && card.balance + add > card.limit_amount) {
    throw bad(`카드 ${card.card_no.slice(-4)}의 충전 한도(${card.limit_amount.toLocaleString()}원)를 초과합니다. (현재 잔액 ${card.balance.toLocaleString()}원)`);
  }
}

function getAllocTx(recordId, txId) {
  const t = db.prepare("SELECT * FROM transactions WHERE id = ? AND record_id = ? AND status = 'APPROVED'").get(txId, recordId);
  if (!t) throw bad('배분된 충전 거래를 찾을 수 없습니다.');
  return t;
}

/** 충전 1건 추가 */
export function addAllocation(record, { card_id, amount, transacted_at, merchant_name }, userId) {
  const amt = Number(amount);
  if (!Number.isInteger(amt) || amt < 1) throw bad('금액은 1원 이상의 정수여야 합니다.');
  const card = loadCard(Number(card_id), record.corporation_id);
  if (card.status !== 'ACTIVE') throw bad('정상 상태의 카드에만 충전할 수 있습니다.');
  checkRoom(card, amt);
  const r = createChargeRequest({
    corporation_id: record.corporation_id, record_id: record.id, card_id: card.id, amount: amt,
    merchant_name: String(merchant_name || '').trim().slice(0, 100) || pickMerchant(amt),
    tx_at: transacted_at || randomTimes(record.record_date, 1)[0], source: 'MANUAL',
  }, userId);
  if (!r.ok) throw bad(`충전 요청 실패 - ${r.reason}`);
  return syncRecordTotals(record.id);
}

/** 충전 1건 수정: 금액 / 카드 변경 */
export function updateAllocation(record, txId, { card_id, amount, merchant_name }) {
  const t = getAllocTx(record.id, txId);
  const amt = amount === undefined || amount === '' ? t.amount : Number(amount);
  if (!Number.isInteger(amt) || amt < 1) throw bad('금액은 1원 이상의 정수여야 합니다.');
  const newCardId = card_id ? Number(card_id) : t.card_id;
  const oldCard = loadCard(t.card_id, record.corporation_id);

  if (newCardId === t.card_id) {
    const diff = amt - t.amount;
    if (diff < 0 && oldCard.balance < -diff) throw bad(`카드 잔액(${oldCard.balance.toLocaleString()}원)이 부족해 금액을 줄일 수 없습니다.`);
    if (diff > 0) checkRoom(oldCard, diff);
    db.prepare('UPDATE cards SET balance = balance + ? WHERE id = ?').run(diff, oldCard.id);
  } else {
    const newCard = loadCard(newCardId, record.corporation_id);
    if (newCard.status !== 'ACTIVE') throw bad('정상 상태의 카드로만 옮길 수 있습니다.');
    if (oldCard.balance < t.amount) throw bad(`기존 카드 잔액(${oldCard.balance.toLocaleString()}원)이 부족해 다른 카드로 옮길 수 없습니다.`);
    checkRoom(newCard, amt);
    db.prepare('UPDATE cards SET balance = balance - ? WHERE id = ?').run(t.amount, oldCard.id);
    db.prepare('UPDATE cards SET balance = balance + ? WHERE id = ?').run(amt, newCard.id);
  }
  const merchant = merchant_name === undefined ? t.merchant_name : (String(merchant_name || '').trim().slice(0, 100) || null);
  db.prepare("UPDATE transactions SET amount = ?, card_id = ?, merchant_name = ?, memo = ? WHERE id = ?")
    .run(amt, newCardId, merchant, `거래내역 #${record.id} 배분 (수정됨)`, t.id);
  db.prepare(`UPDATE charge_requests SET amount = ?, card_id = ?, merchant_name = ?,
    issuer_id = (SELECT issuer_id FROM cards WHERE id = ?) WHERE transaction_id = ?`).run(amt, newCardId, merchant, newCardId, t.id);
  return syncRecordTotals(record.id);
}

/** 충전 1건 삭제(취소) */
export function removeAllocation(record, txId, { reason } = {}) {
  const t = getAllocTx(record.id, txId);
  const cr = db.prepare("SELECT id FROM charge_requests WHERE transaction_id = ? AND status = 'COMPLETED'").get(t.id);
  if (cr) {
    const r = cancelApproval(cr.id, { reason: reason || '관리자 승인 취소' });
    if (!r.ok) throw bad(r.reason);
    return syncRecordTotals(record.id);
  }
  const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(t.card_id);
  if (card.balance < t.amount) throw bad(`카드 잔액(${card.balance.toLocaleString()}원)이 충전액보다 적어 취소할 수 없습니다.`);
  db.prepare('UPDATE cards SET balance = balance - ? WHERE id = ?').run(t.amount, card.id);
  db.prepare("UPDATE transactions SET status = 'CANCELLED' WHERE id = ?").run(t.id);
  return syncRecordTotals(record.id);
}

/**
 * 승인 취소 (가맹점 거래 취소) → '취소건'. DB 트랜잭션 안에서 호출.
 * 완료된 충전을 되돌리고(카드 잔액 차감) 충전 요청을 CANCELLED/APPROVAL_CANCEL 로 기록, 입력 합계 갱신.
 * @returns {{ ok, reason? }} (예외를 던지지 않음)
 */
export function cancelApproval(crId, { reason, cancelled_at, cancel_ref } = {}) {
  const cr = db.prepare('SELECT * FROM charge_requests WHERE id = ?').get(crId);
  if (!cr) return { ok: false, reason: '충전 요청을 찾을 수 없습니다.' };
  if (cr.status === 'CANCELLED') return { ok: false, reason: '이미 취소된 거래입니다.' };
  if (cr.status === 'COMPLETED' && cr.transaction_id) {
    const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(cr.transaction_id);
    if (t && t.status === 'APPROVED') {
      const card = db.prepare('SELECT * FROM cards WHERE id = ?').get(t.card_id);
      if (card.balance < t.amount) {
        return { ok: false, reason: `카드 ${card.card_no.slice(-4)} 잔액(${card.balance.toLocaleString()}원)이 취소 금액보다 적어 취소할 수 없습니다.` };
      }
      db.prepare('UPDATE cards SET balance = balance - ? WHERE id = ?').run(t.amount, card.id);
      db.prepare("UPDATE transactions SET status = 'CANCELLED' WHERE id = ?").run(t.id);
    }
  }
  db.prepare(`UPDATE charge_requests SET status = 'CANCELLED', cancel_kind = 'APPROVAL_CANCEL', cancelled_at = ?, cancel_ref = ?, cancel_reason = ?
    WHERE id = ?`).run(cancelled_at || nowStr(), cancel_ref ?? null, reason ?? null, crId);
  if (cr.record_id) syncRecordTotals(cr.record_id);
  return { ok: true, amount: cr.amount };
}
