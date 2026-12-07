import crypto from 'node:crypto';
import { db, tx } from './db.js';
import { hashPassword } from './auth.js';
import { generateCardNo } from './routes/cards.js';
import { newApprovalNo } from './ledger.js';
import { allocateRecord, cancelApproval } from './allocation.js';
import { issueApiKey } from './apikeys.js';
import { settlementRows } from './routes/settlements.js';

/** 사용자가 한 명도 없으면 기본 최고 관리자 계정을 생성 */
export function ensureAdmin() {
  const n = db.prepare('SELECT COUNT(*) n FROM users').get().n;
  if (n > 0) return;
  const username = process.env.ADMIN_USERNAME || 'admin';
  const password = process.env.ADMIN_PASSWORD || 'admin1234';
  db.prepare("INSERT INTO users (username, password_hash, name, role) VALUES (?, ?, '최고관리자', 'SUPER_ADMIN')")
    .run(username, hashPassword(password));
  console.log(`[seed] 기본 관리자 계정 생성: ${username} (최초 로그인 후 비밀번호를 변경하세요)`);
}

const rand = (min, max) => crypto.randomInt(min, max + 1);
const choice = (arr) => arr[rand(0, arr.length - 1)];
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtDateTime = (d) => `${fmtDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** 데이터가 비어있으면 데모 데이터를 생성 (가상의 법인/PG) */
export function seedDemo() {
  if (db.prepare('SELECT COUNT(*) n FROM corporations').get().n > 0) return;

  tx(() => {
    const corps = [
      ['(주)한결테크', '214-81-10001', '김한결', '서울 강남구 테헤란로 100'],
      ['(주)누리물류', '120-86-20002', '이누리', '경기 성남시 분당구 판교로 200'],
      ['바른식품(주)', '305-81-30003', '박바른', '대전 유성구 대학로 30'],
      ['(주)온새미로', '617-86-40004', '최온새', '부산 해운대구 센텀로 40'],
      ['(주)다솜건설', '410-81-50005', '정다솜', '광주 서구 상무대로 50'],
      ['(주)미리내소프트', '107-87-60006', '윤미리', '서울 마포구 월드컵북로 60'],
    ];
    const corpIds = corps.map(([name, biz, ceo, addr], i) => Number(db.prepare(`
      INSERT INTO corporations (name, biz_no, ceo_name, phone, email, address, contract_date, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      name, biz, ceo, `02-555-${1000 + i}`, `contact${i + 1}@example.com`, addr,
      `2025-${pad(i + 1)}-15`, i === 5 ? 'INACTIVE' : 'ACTIVE',
    ).lastInsertRowid));

    const pgs = [
      ['한빛페이먼츠', 'HANBIT', 'hanbit0001'],
      ['누리PG', 'NURIPG', 'nuri_m_7781'],
      ['바른결제', 'BAREUN', 'brn-55120'],
      ['스마트정산', 'SMARTPAY', 'smt000912'],
    ];
    const pgRows = pgs.map(([name, code, mid], i) => {
      const id = Number(db.prepare(`
        INSERT INTO pgs (name, code, mid, manager_name, manager_phone, status)
        VALUES (?, ?, ?, ?, ?, 'ACTIVE')`).run(name, code, mid, `담당자${i + 1}`, `010-1234-${5000 + i}`).lastInsertRowid);
      return { id };
    });

    // 선불사업자 (가상의 회사)
    const issuers = [
      ['(주)프리드페이', '220-88-70001', '2019-선불-0012', '한지수', '9410', 'TRUST', 150_000_000, '2019-03-11', '서울 영등포구 국제금융로 10'],
      ['(주)한빛선불', '211-87-70002', '2020-선불-0031', '문태호', '9420', 'GUARANTEE', 80_000_000, '2020-07-01', '서울 중구 세종대로 20'],
      ['누리머니(주)', '135-86-70003', '2021-선불-0047', '서하윤', '9430', 'DEPOSIT', 50_000_000, '2021-11-22', '경기 성남시 분당구 정자일로 30'],
    ];
    const issuerRows = issuers.map(([name, biz, reg, ceo, bin, ptype, pamt, regAt, addr], i) => ({
      bin,
      id: Number(db.prepare(`
        INSERT INTO issuers (name, biz_no, reg_no, ceo_name, phone, email, address, bin, protection_type, protection_amount,
          registered_at, manager_name, manager_phone, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`).run(
        name, biz, reg, ceo, `02-777-${2000 + i}`, `issuer${i + 1}@example.com`, addr, bin, ptype, pamt,
        regAt, `정산담당${i + 1}`, `010-5555-${3000 + i}`,
      ).lastInsertRowid),
    }));

    const names = ['김민준', '이서연', '박도윤', '최하은', '정시우', '강지유', '조예준', '윤수아', '장주원', '임하린',
      '한지호', '오서윤', '서건우', '신채원', '권우진', '황지민', '안현우', '송다은', '류은우', '전소율'];
    const merchants = ['GS편의점', '스타벅스코리아', '이마트', '쿠팡', '카카오T', '배달의민족', 'CU편의점', '올리브영',
      '교보문고', '코레일', '대한항공', '롯데마트', '다이소', '맥도날드', '주유소'];

    const now = new Date();
    const cards = [];
    for (let i = 0; i < 24; i++) {
      const corpIdx = i % 5; // 비활성 법인 제외
      const issued = new Date(now);
      issued.setDate(issued.getDate() - 120 + rand(0, 10));
      const exp = new Date(issued);
      exp.setFullYear(exp.getFullYear() + 5);
      const status = i === 22 ? 'SUSPENDED' : i === 23 ? 'LOST' : 'ACTIVE';
      const issuer = issuerRows[corpIdx % issuerRows.length]; // 법인별로 거래 선불사업자 고정
      const id = Number(db.prepare(`
        INSERT INTO cards (card_no, corporation_id, issuer_id, holder_name, balance, limit_amount, status, issued_at, expires_at)
        VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(
        generateCardNo(issuer.bin), corpIds[corpIdx], issuer.id, names[i % names.length], i < 5 ? 0 : choice([0, 0, 30_000_000, 50_000_000]), // 법인별 첫 카드는 한도 없음, 나머지는 한도 없음/큰 한도
        status, fmtDate(issued), fmtDate(exp),
      ).lastInsertRowid);
      cards.push({ id, corp: corpIds[corpIdx], balance: 0 });
    }

    // 최근 90일 거래 시뮬레이션 (시간순, 잔액 일관성 유지)
    const events = [];
    for (const card of cards) {
      const n = rand(15, 35);
      for (let k = 0; k < n; k++) {
        const d = new Date(now);
        d.setDate(d.getDate() - rand(0, 89));
        d.setHours(rand(8, 22), rand(0, 59), rand(0, 59));
        if (d > now) d.setTime(now.getTime() - rand(1, 600) * 60_000);
        events.push({ card, at: d });
      }
    }
    events.sort((a, b) => a.at - b.at);

    const ins = db.prepare(`
      INSERT INTO transactions (card_id, corporation_id, pg_id, type, amount, fee, merchant_name, approval_no, status, transacted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const { card, at } of events) {
      const pg = choice(pgRows);
      let type;
      let amount;
      if (card.balance < 50_000 || rand(1, 100) <= 15) {
        type = 'CHARGE';
        amount = choice([100_000, 200_000, 300_000, 500_000, 1_000_000]);
      } else if (rand(1, 100) <= 6) {
        type = 'REFUND';
        amount = rand(1, 50) * 1000;
      } else {
        type = 'PAYMENT';
        amount = Math.min(card.balance, rand(3, 150) * 1000);
      }
      const status = rand(1, 100) <= 4 ? 'CANCELLED' : 'APPROVED';
      if (status === 'APPROVED') card.balance += type === 'PAYMENT' ? -amount : amount;
      const fee = 0;
      ins.run(card.id, card.corp, type === 'CHARGE' && rand(0, 1) ? null : pg.id, type, amount, fee,
        type === 'CHARGE' ? null : choice(merchants), newApprovalNo(), status, fmtDateTime(at));
    }
    const upd = db.prepare('UPDATE cards SET balance = ? WHERE id = ?');
    for (const c of cards) upd.run(c.balance, c.id);

    // 거래내역(수동 입력) 데모: 최근 90일, 활성 법인별로 2~3일마다 거래건수/총 금액 입력
    const recIns = db.prepare(`
      INSERT INTO tx_records (record_date, corporation_id, pg_id, tx_count, total_amount, memo, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const scale = [1.6, 1.2, 0.8, 1.0, 0.6]; // 법인별 규모 차이
    // 법인별 사용 PG (1~2곳)
    const corpPgs = corpIds.map((_, ci) => (ci % 2 === 0
      ? [pgRows[ci % pgRows.length], pgRows[(ci + 1) % pgRows.length]]
      : [pgRows[ci % pgRows.length]]));
    for (let day = 89; day >= 0; day--) {
      const d = new Date(now);
      d.setDate(d.getDate() - day);
      const busy = day < 7; // 최근 7일은 거래가 많음 (일별 화면 페이지 나눔 데모)
      corpIds.slice(0, 5).forEach((corpId, ci) => {
        if (!busy && rand(1, 100) > 45) return;
        const count = busy ? Math.round(rand(25, 70) * scale[ci]) : Math.max(1, Math.round(rand(3, 40) * scale[ci]));
        const amount = count * (busy ? rand(12, 35) : rand(8, 60)) * 1000;
        recIns.run(fmtDate(d), corpId, choice(corpPgs[ci]).id, count, amount, null, `${fmtDate(d)} 18:00:00`);
      });
    }

    // 추가 법인 25곳 (가상, 소규모): 정산·거래내역 페이지 나눔 데모
    const pre = ['가온', '나래', '다온', '라온', '마루', '새봄', '아라', '자람', '하늘', '한별', '두리', '미르', '보람',
      '소담', '예솔', '온누리', '조은', '푸른', '해솔', '늘봄', '빛나', '여울', '초록', '이음', '가람'];
    const suf = ['물산', '상사', '테크', '유통', '푸드', '로지스', '네트웍스', '에너지', '바이오', '디자인'];
    pre.forEach((p1, idx) => {
      const name = `(주)${p1}${suf[idx % suf.length]}`;
      const cid = Number(db.prepare(`INSERT INTO corporations (name, biz_no, ceo_name, phone, email, address, contract_date, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`).run(
        name, `${500 + idx}-8${idx % 10}-${String(70000 + idx).padStart(5, '0')}`, `대표${idx + 1}`, `02-600-${2000 + idx}`,
        `corp${idx + 7}@example.com`, choice(['서울 강남구', '서울 송파구', '경기 성남시', '인천 연수구', '부산 해운대구']) + ` ${rand(1, 300)}`,
        `2026-${pad(rand(1, 11))}-${pad(rand(1, 28))}`,
      ).lastInsertRowid);
      const issuer = issuerRows[idx % issuerRows.length];
      const nCards = rand(2, 4);
      for (let j = 0; j < nCards; j++) {
        const issued = new Date(now); issued.setDate(issued.getDate() - rand(40, 200));
        const exp = new Date(issued); exp.setFullYear(exp.getFullYear() + 5);
        db.prepare(`INSERT INTO cards (card_no, corporation_id, issuer_id, holder_name, balance, limit_amount, status, issued_at, expires_at)
          VALUES (?, ?, ?, ?, 0, ?, 'ACTIVE', ?, ?)`).run(generateCardNo(issuer.bin), cid, issuer.id, choice(names),
          j === 0 ? 0 : choice([0, 20_000_000]), fmtDate(issued), fmtDate(exp));
      }
      const pgOf = pgRows[idx % pgRows.length];
      for (let day = 59; day >= 0; day--) {
        const recent14 = day < 14;
        if (rand(1, 100) > (recent14 ? 75 : 35)) continue;
        const d = new Date(now); d.setDate(d.getDate() - day);
        const count = recent14 ? rand(2, 9) : rand(1, 6);
        recIns.run(fmtDate(d), cid, pgOf.id, count, count * rand(9, 40) * 1000, null, `${fmtDate(d)} 18:00:00`);
      }
    });

    // 최근 30일 거래내역은 카드에 배분 (건별 상세·가맹점 데모). 한도 부족 등으로 실패하면 미배분으로 둠
    const recent = fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29));
    for (const r of db.prepare('SELECT * FROM tx_records WHERE record_date >= ? ORDER BY record_date, id').all(recent)) {
      try { allocateRecord(r, null); } catch { /* 미배분 */ }
    }
    // 충전 요청 시각 = 거래 시각 (데모)
    db.exec('UPDATE charge_requests SET requested_at = tx_at, completed_at = tx_at WHERE tx_at IS NOT NULL');
    // 법인 API 키 (앞 3개 법인 연동 중) + 최근 14일 입력 중 연동 법인 것은 '통보'로 접수된 것으로 표시
    for (const cid of corpIds.slice(0, 3)) issueApiKey(cid);
    const since14 = fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 13));
    const notifyRecs = db.prepare(`SELECT r.* FROM tx_records r WHERE r.record_date >= ? AND r.corporation_id IN (${corpIds.slice(0, 3).join(',')})`).all(since14);
    for (const r of notifyRecs) {
      const nid = `ERP-${r.record_date.replace(/-/g, '')}-${String(r.id).padStart(4, '0')}`;
      db.prepare("UPDATE tx_records SET source = 'NOTIFY', external_id = ?, memo = ? WHERE id = ?").run(nid, `통보 ${nid}`, r.id);
      db.prepare("UPDATE charge_requests SET source = 'NOTIFY', external_ref = 'AP' || substr('00000000' || id, -8) WHERE record_id = ?").run(r.id);
      const c = db.prepare("SELECT COUNT(*) n, COUNT(CASE WHEN status='COMPLETED' THEN 1 END) ok, COUNT(CASE WHEN status='FAILED' THEN 1 END) f FROM charge_requests WHERE record_id = ?").get(r.id);
      db.prepare(`INSERT INTO inbound_logs (corporation_id, notification_id, status, http_status, mode, tx_count, total_amount, record_id,
        requests, completed, failed, client_ip, received_at) VALUES (?, ?, 'ACCEPTED', 201, 'SUMMARY', ?, ?, ?, ?, ?, ?, '10.0.0.' || ?, ?)`)
        .run(r.corporation_id, nid, r.tx_count, r.total_amount, r.id, c.n, c.ok, c.f, r.corporation_id,
          r.record_date === fmtDate(now) ? fmtDateTime(new Date(now.getTime() - rand(5, 50) * 60_000)) : `${r.record_date} 23:5${rand(0, 9)}:${pad(rand(0, 59))}`);
    }
    db.prepare(`INSERT INTO inbound_logs (corporation_id, notification_id, status, http_status, error, client_ip, received_at)
      VALUES (?, 'ERP-RETRY-TEST', 'REJECTED', 400, 'total_amount 는 tx_count 이상의 정수여야 합니다.', '10.0.0.1', ?)`)
      .run(corpIds[0], `${fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2))} 23:41:07`);

    // 승인 취소 데모: 최근 14일 충전 완료 거래 중 약 4% 를 가맹점 취소 (취소 시각 = 거래 후 10분~20시간, 현재 이전)
    for (const cr of db.prepare(`SELECT id, tx_at FROM charge_requests WHERE status = 'COMPLETED' AND tx_at >= ?`).all(`${since14} 00:00:00`)) {
      if (rand(1, 100) > 4) continue;
      const t = new Date(cr.tx_at.replace(' ', 'T'));
      const at = new Date(Math.min(now.getTime() - 60_000, t.getTime() + rand(10, 1200) * 60_000));
      if (at <= t) continue;
      cancelApproval(cr.id, { reason: choice(['고객 요청 취소', '결제 오류 취소', '중복 결제 취소', '상품 반품']), cancelled_at: fmtDateTime(at) });
    }

    // 충전 실패 데모: 최근 3일 일부 충전 요청을 '실패'로 (충전 필요금액·재시도 데모)
    const since3 = fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2));
    const failTargets = db.prepare(`SELECT cr.id, cr.transaction_id, cr.card_id, cr.amount FROM charge_requests cr
      WHERE cr.status = 'COMPLETED' AND cr.tx_at >= ? AND cr.corporation_id IN (${[corpIds[0], corpIds[2]].join(',')})`).all(`${since3} 00:00:00`);
    for (const f of failTargets) {
      if (rand(1, 100) > 6) continue;
      db.prepare('UPDATE cards SET balance = balance - ? WHERE id = ?').run(f.amount, f.card_id);
      db.prepare("UPDATE transactions SET status = 'CANCELLED' WHERE id = ?").run(f.transaction_id);
      db.prepare(`UPDATE charge_requests SET status = 'FAILED', transaction_id = NULL,
        fail_reason = ? WHERE id = ?`).run(choice(['선불사업자 응답 지연 (재시도 필요)', '선불사업자 점검 시간', '충전 승인 거절 (일시 오류)']), f.id);
    }

    // 정산 데모: 그저께까지는 D+1 오전에 전액 정산, 어제 거래는 일부 법인만 정산 (나머지 미정산)
    const yesterday = fmtDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
    // 정산 대상 = 그날 승인 − 그날 취소 (정산 화면과 같은 계산)
    const toSettle = settlementRows({ from: '2000-01-01', to: yesterday })
      .filter((r) => r.tx_amount > 0)
      .map((r) => ({ corporation_id: r.corporation_id, record_date: r.tx_date, amt: r.tx_amount }));
    const setIns = db.prepare(`INSERT INTO settlements (corporation_id, tx_date, paid_amount, paid_at, memo)
      VALUES (?, ?, ?, ?, ?)`);
    for (const t of toSettle) {
      const [y, m, d] = t.record_date.split('-').map(Number);
      const settleDay = fmtDate(new Date(y, m - 1, d + 1));
      if (t.record_date === yesterday && rand(1, 100) <= 50) continue; // 어제 거래: 절반은 아직 미정산
      const paid = rand(1, 100) <= 4 ? t.amt - rand(1, 20) * 1000 : t.amt; // 가끔 부분 정산
      setIns.run(t.corporation_id, t.record_date, Math.max(0, paid), `${settleDay} ${pad(rand(9, 11))}:${pad(rand(0, 59))}:00`,
        paid < t.amt ? '차액 익일 정산 예정' : null);
    }

    // 법인-PG 연결 (거래내역에 입력된 PG + 비활성 법인도 1곳 연결)
    db.exec(`INSERT OR IGNORE INTO corporation_pgs (corporation_id, pg_id)
      SELECT DISTINCT corporation_id, pg_id FROM tx_records WHERE pg_id IS NOT NULL`);
    db.prepare('INSERT OR IGNORE INTO corporation_pgs (corporation_id, pg_id) VALUES (?, ?)').run(corpIds[5], pgRows[3].id);

    // 데모용 일반 사용자(로그인 불가) & 관리자 — 공개 배포 시에는 SEED_DEMO_USERS=false 로 생성하지 않음
    if (process.env.SEED_DEMO_USERS === 'false') return;
    db.prepare("INSERT INTO users (username, password_hash, name, email, role) VALUES ('manager01', ?, '운영관리자', 'manager01@example.com', 'ADMIN')")
      .run(hashPassword('manager1234'));
    db.prepare("INSERT INTO users (username, password_hash, name, email, role) VALUES ('user01', ?, '일반사용자', 'user01@example.com', 'USER')")
      .run(hashPassword('user12345'));
  });
  console.log('[seed] 데모 데이터 생성 완료');
}
