/** 공용 DB 스키마 (서버 / 브라우저 데모 공용) */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  role TEXT NOT NULL DEFAULT 'ADMIN' CHECK (role IN ('SUPER_ADMIN','ADMIN','USER')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS corporations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  biz_no TEXT NOT NULL UNIQUE,
  ceo_name TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  contract_date TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  memo TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS pgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  mid TEXT,
  fee_rate REAL NOT NULL DEFAULT 0,
  settlement_cycle TEXT DEFAULT 'D+1',
  manager_name TEXT,
  manager_phone TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  memo TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 선불사업자 (선불전자지급수단 발행업자)
CREATE TABLE IF NOT EXISTS issuers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  biz_no TEXT NOT NULL UNIQUE,
  reg_no TEXT,
  ceo_name TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  bin TEXT NOT NULL UNIQUE,
  protection_type TEXT NOT NULL DEFAULT 'TRUST' CHECK (protection_type IN ('TRUST','GUARANTEE','DEPOSIT')),
  protection_amount INTEGER NOT NULL DEFAULT 0,
  registered_at TEXT,
  manager_name TEXT,
  manager_phone TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  memo TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_no TEXT NOT NULL UNIQUE,
  corporation_id INTEGER NOT NULL REFERENCES corporations(id),
  issuer_id INTEGER REFERENCES issuers(id),
  holder_name TEXT NOT NULL,
  balance INTEGER NOT NULL DEFAULT 0,
  limit_amount INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','LOST','EXPIRED')),
  issued_at TEXT,
  expires_at TEXT,
  memo TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL REFERENCES cards(id),
  corporation_id INTEGER NOT NULL REFERENCES corporations(id),
  pg_id INTEGER REFERENCES pgs(id),
  type TEXT NOT NULL CHECK (type IN ('CHARGE','PAYMENT','REFUND')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  fee INTEGER NOT NULL DEFAULT 0,
  merchant_name TEXT,
  approval_no TEXT,
  status TEXT NOT NULL DEFAULT 'APPROVED' CHECK (status IN ('APPROVED','CANCELLED','FAILED')),
  memo TEXT,
  transacted_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  created_by INTEGER REFERENCES users(id),
  record_id INTEGER -- 거래내역(tx_records) 자동 배분으로 생성된 경우
);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(transacted_at);
CREATE INDEX IF NOT EXISTS idx_tx_corp ON transactions(corporation_id);
CREATE INDEX IF NOT EXISTS idx_tx_card ON transactions(card_id);
CREATE INDEX IF NOT EXISTS idx_tx_pg ON transactions(pg_id);

-- 거래내역 (수동 입력): 법인별 일자별 거래건수 / 총 금액
CREATE TABLE IF NOT EXISTS tx_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_date TEXT NOT NULL,
  corporation_id INTEGER NOT NULL REFERENCES corporations(id),
  pg_id INTEGER REFERENCES pgs(id),
  tx_count INTEGER NOT NULL CHECK (tx_count >= 0),
  total_amount INTEGER NOT NULL CHECK (total_amount >= 0),
  memo TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rec_date ON tx_records(record_date);
CREATE INDEX IF NOT EXISTS idx_rec_corp ON tx_records(corporation_id);
CREATE INDEX IF NOT EXISTS idx_rec_pg ON tx_records(pg_id);

-- 법인이 사용하는 PG (계약/연동 PG)
CREATE TABLE IF NOT EXISTS corporation_pgs (
  corporation_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  pg_id INTEGER NOT NULL REFERENCES pgs(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (corporation_id, pg_id)
);
CREATE INDEX IF NOT EXISTS idx_corp_pgs_pg ON corporation_pgs(pg_id);

-- 정산: 법인별 거래일(D) 거래에 대한 정산 지급 기록 (기본 정산일 D+1)
CREATE TABLE IF NOT EXISTS settlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corporation_id INTEGER NOT NULL REFERENCES corporations(id),
  tx_date TEXT NOT NULL,
  paid_amount INTEGER NOT NULL CHECK (paid_amount >= 0),
  paid_at TEXT NOT NULL,
  memo TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT,
  UNIQUE (corporation_id, tx_date)
);
CREATE INDEX IF NOT EXISTS idx_settle_date ON settlements(tx_date);

-- 충전 요청: 거래(수동 입력/통보) 1건 → 법인 선불카드 1장에 해당 금액 충전 요청 (선불사업자 처리)
CREATE TABLE IF NOT EXISTS charge_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corporation_id INTEGER NOT NULL REFERENCES corporations(id),
  record_id INTEGER,
  card_id INTEGER REFERENCES cards(id),
  issuer_id INTEGER REFERENCES issuers(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  merchant_name TEXT,
  tx_at TEXT,
  external_ref TEXT,
  source TEXT NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL','NOTIFY')),
  status TEXT NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','COMPLETED','FAILED','CANCELLED')),
  transaction_id INTEGER,
  fail_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  requested_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cr_corp ON charge_requests(corporation_id);
CREATE INDEX IF NOT EXISTS idx_cr_record ON charge_requests(record_id);
CREATE INDEX IF NOT EXISTS idx_cr_status ON charge_requests(status);
CREATE INDEX IF NOT EXISTS idx_cr_tx ON charge_requests(transaction_id);
CREATE INDEX IF NOT EXISTS idx_cr_req ON charge_requests(requested_at);

-- 통보 수신 로그 (법인 시스템 → API). 성공/중복/거절 모두 기록
CREATE TABLE IF NOT EXISTS inbound_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corporation_id INTEGER,
  notification_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('ACCEPTED','DUPLICATE','REJECTED')),
  http_status INTEGER NOT NULL,
  mode TEXT,
  tx_count INTEGER,
  total_amount INTEGER,
  record_id INTEGER,
  requests INTEGER,
  completed INTEGER,
  failed INTEGER,
  error TEXT,
  client_ip TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_inbound_corp ON inbound_logs(corporation_id);
`;

/** 기존 DB 업그레이드 (컬럼 추가 등). db: prepare/exec 를 가진 객체 */
export function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(cards)').all().map((c) => c.name);
  if (!cols.includes('issuer_id')) db.exec('ALTER TABLE cards ADD COLUMN issuer_id INTEGER REFERENCES issuers(id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_cards_issuer ON cards(issuer_id)');
  const addCol = (table, col, ddl) => {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  addCol('tx_records', 'source', "source TEXT NOT NULL DEFAULT 'MANUAL'");
  addCol('tx_records', 'external_id', 'external_id TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_rec_ext ON tx_records(corporation_id, external_id) WHERE external_id IS NOT NULL');
  addCol('corporations', 'api_key_prefix', 'api_key_prefix TEXT');
  addCol('corporations', 'api_key_hash', 'api_key_hash TEXT');
  addCol('corporations', 'api_key_issued_at', 'api_key_issued_at TEXT');
  // 승인 취소: cancel_kind = 'APPROVAL_CANCEL'(가맹점 거래 취소 → 취소건) | 'ADMIN'(입력 수정·삭제에 따른 정리, 취소건 아님)
  addCol('charge_requests', 'cancel_kind', 'cancel_kind TEXT');
  addCol('charge_requests', 'cancelled_at', 'cancelled_at TEXT');
  addCol('charge_requests', 'cancel_ref', 'cancel_ref TEXT');
  addCol('charge_requests', 'cancel_reason', 'cancel_reason TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_cr_cancel ON charge_requests(cancelled_at)');
  addCol('inbound_logs', 'cancels', 'cancels INTEGER');
  addCol('inbound_logs', 'cancel_amount', 'cancel_amount INTEGER');
  addCol('inbound_logs', 'cancel_failed', 'cancel_failed INTEGER');
  const txCols = db.prepare('PRAGMA table_info(transactions)').all().map((c) => c.name);
  if (!txCols.includes('record_id')) db.exec('ALTER TABLE transactions ADD COLUMN record_id INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tx_record ON transactions(record_id)');

  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version < 1) {
    // v1: 법인-PG 연결 도입 → 기존 거래내역에 입력된 PG로 1회 자동 채움
    db.exec(`INSERT OR IGNORE INTO corporation_pgs (corporation_id, pg_id)
      SELECT DISTINCT corporation_id, pg_id FROM tx_records WHERE pg_id IS NOT NULL`);
    db.exec('PRAGMA user_version = 1');
  }
}

/** 데이터 보정 (merchants 모듈이 필요한 단계는 여기서) */
export function migrateData(db, pickMerchant) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version < 2) {
    // v2: 거래내역 배분 거래에 가맹점 상호 채움
    const rows = db.prepare('SELECT id, amount FROM transactions WHERE record_id IS NOT NULL AND merchant_name IS NULL').all();
    const upd = db.prepare('UPDATE transactions SET merchant_name = ? WHERE id = ?');
    for (const r of rows) upd.run(pickMerchant(r.amount), r.id);
    db.exec('PRAGMA user_version = 2');
  }
  if (version < 3) {
    // v3: 충전 요청 도입 → 기존 배분 거래를 '완료된 충전 요청'으로 등록
    db.exec(`INSERT INTO charge_requests (corporation_id, record_id, card_id, issuer_id, amount, merchant_name, tx_at, source,
        status, transaction_id, attempts, requested_at, completed_at)
      SELECT t.corporation_id, t.record_id, t.card_id, k.issuer_id, t.amount, t.merchant_name, t.transacted_at, 'MANUAL',
        CASE WHEN t.status = 'APPROVED' THEN 'COMPLETED' ELSE 'CANCELLED' END, t.id, 1, t.transacted_at, t.transacted_at
      FROM transactions t JOIN cards k ON k.id = t.card_id
      WHERE t.record_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM charge_requests c WHERE c.transaction_id = t.id)`);
    db.exec('PRAGMA user_version = 3');
  }
}
