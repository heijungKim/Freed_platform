import React, { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { Badge, CorpTabs, DataTable, FormModal, Modal, PageHeader, useConfirm, useToast } from '../components/ui.jsx';
import { fmtCard, LABELS, num, today, toDateStr, won } from '../format.js';

const STATUS_OPTS = Object.entries(LABELS.settle).filter(([k]) => k !== 'NONE').map(([value, label]) => ({ value, label }));
const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
const shift = (date, n) => {
  const [y, m, d] = date.split('-').map(Number);
  return toDateStr(new Date(y, m - 1, d + n));
};
const short = (date) => {
  const [y, m, d] = date.split('-').map(Number);
  return `${String(m).padStart(2, '0')}.${String(d).padStart(2, '0')} (${WEEK[new Date(y, m - 1, d).getDay()]})`;
};
const nowLocal = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${toDateStr(d)}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const PRESETS = [{ label: '7일', days: 7 }, { label: '14일', days: 14 }, { label: '30일', days: 30 }, { label: '90일', days: 90 }];
const PENDING = ['UNPAID', 'SCHEDULED', 'PARTIAL'];
const PAGE = 20;

/** 금액 셀: 0 이면 흐리게 */
const Amt = ({ v, minus, strong }) => (v
  ? <span className={`num ${minus ? 'cancel-text' : ''} ${strong ? 'b' : ''}`}>{minus ? '−' : ''}{won(v)}</span>
  : <span className="num muted">-</span>);
const Cnt = ({ v }) => (v ? <small className="muted"> {num(v)}건</small> : null);

export default function Settlements() {
  const yesterday = shift(today(), -1);
  const [params, setParams] = useSearchParams();
  const corpId = params.get('corporation_id') || '';
  const selectCorp = (id) => setParams(id ? { corporation_id: String(id) } : {}, { replace: true });
  const [date, setDate] = useState(yesterday); // 거래일 (정산일 = +1)
  const [day, setDay] = useState(null);
  const [period, setPeriod] = useState({ from: shift(yesterday, -13), to: yesterday });
  const [view, setView] = useState('daily');
  const [daily, setDaily] = useState(null);
  const [detail, setDetail] = useState(null);
  const [corpTabs, setCorpTabs] = useState([]);
  const [settling, setSettling] = useState(null);
  const [merchantOf, setMerchantOf] = useState(null); // { date, corporation_id, corporation_name }
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  const confirm = useConfirm();
  const toast = useToast();
  const refresh = () => setVersion((v) => v + 1);

  const [cardData, setCardData] = useState(null);
  const loadDay = useCallback(() => {
    api.get('/settlements/summary', { date, corporation_id: corpId }).then(setDay).catch((e) => setError(e.message));
    if (corpId) api.get('/settlements/cards', { date, corporation_id: corpId }).then(setCardData).catch(() => setCardData(null));
    else setCardData(null);
  }, [date, corpId]);
  const loadPeriod = useCallback(() => {
    const q = { ...period, corporation_id: corpId };
    api.get('/settlements/daily', q).then(setDaily).catch((e) => setError(e.message));
    api.get('/settlements', q).then(setDetail).catch((e) => setError(e.message));
    api.get('/settlements/by-corporation', period).then((d) => setCorpTabs(d.rows)).catch(() => {});
  }, [period, corpId]);
  useEffect(() => { loadDay(); }, [loadDay, version]);
  useEffect(() => { loadPeriod(); }, [loadPeriod, version]);

  const pending = (day?.rows || []).filter((r) => PENDING.includes(r.status) && r.tx_amount > 0);
  const selected = corpTabs.find((c) => String(c.corporation_id) === corpId);
  const tabs = corpTabs.filter((c) => c.status === 'ACTIVE' || c.tx_count || c.cancel_count || String(c.corporation_id) === corpId);
  const allUnpaid = corpTabs.reduce((s, c) => s + c.unpaid_amount, 0);
  const d = day || {};
  const ds = daily?.summary || {};
  const isYesterday = date === yesterday;

  const bulk = async () => {
    const amount = pending.reduce((s, r) => s + r.tx_amount, 0);
    if (!(await confirm(`${date} 거래 미정산 ${pending.length}곳을 정산 대상 금액(승인 − 취소)으로 정산 처리할까요?\n합계 ${won(amount)}`, { okLabel: '일괄 정산' }))) return;
    try {
      const r = await api.post('/settlements/bulk', { tx_date: date, corporation_id: corpId || undefined });
      toast(`${r.count}곳 ${won(r.amount)} 정산 처리되었습니다.`);
      refresh();
    } catch (e) { toast(e.message, 'error'); }
  };
  const cancel = async (r) => {
    if (!(await confirm(`${r.tx_date} ${r.corporation_name} 정산(${won(r.paid_amount)})을 취소할까요?`, { danger: true, okLabel: '정산 취소' }))) return;
    try { await api.del(`/settlements/${r.settlement_id}`); toast('정산이 취소되었습니다.'); refresh(); } catch (e) { toast(e.message, 'error'); }
  };
  const exportCsv = async () => {
    try { await api.download('/settlements/export.csv', { ...period, corporation_id: corpId }, 'settlements.csv'); } catch (e) { toast(e.message, 'error'); }
  };

  const action = (r) => (
    <div className="row-actions">
      {r.tx_amount > 0 || r.settlement_id ? (
        <button className={`btn btn-sm ${r.settlement_id ? '' : 'btn-primary-soft'}`} onClick={(e) => { e.stopPropagation(); setSettling(r); }}>
          {r.settlement_id ? '수정' : '정산'}
        </button>
      ) : null}
      {r.settlement_id && <button className="btn btn-sm btn-ghost-danger" onClick={(e) => { e.stopPropagation(); cancel(r); }}>취소</button>}
    </div>
  );
  const statusCell = (r) => (
    <div className="stack">
      <Badge value={r.status} kind="settle" />
      {r.paid_at && <small className="muted">{r.paid_at.slice(5, 16)}</small>}
      {r.status === 'CARRY' && <small className="muted">다음 정산에서 차감</small>}
    </div>
  );
  // 승인 / 취소 / 정산 대상 / 정산 금액 / 미정산 (공통 열)
  const moneyCols = [
    { key: 'approve_amount', label: '승인', align: 'right', filter: true, render: (r) => <span><Amt v={r.approve_amount} /><Cnt v={r.approve_count} /></span> },
    { key: 'cancel_amount', label: '취소', align: 'right', filter: true, render: (r) => <span><Amt v={r.cancel_amount} minus /><Cnt v={r.cancel_count} /></span> },
    { key: 'tx_amount', label: '정산 대상', align: 'right', filter: true, render: (r) => <span className={`num b ${r.tx_amount < 0 ? 'cancel-text' : ''}`}>{r.tx_amount < 0 ? '−' : ''}{won(Math.abs(r.tx_amount))}</span> },
    { key: 'paid_amount', label: '정산 금액', align: 'right', filter: true, render: (r) => (r.settlement_id ? <Amt v={r.paid_amount} strong /> : <span className="muted">-</span>) },
  ];

  return (
    <>
      <PageHeader
        title="정산 내역"
        desc="거래일 다음 날(D+1) 정산합니다. 정산 대상 = 그날 승인 − 그날 취소."
        actions={<button className="btn" onClick={exportCsv}>CSV</button>}
      />
      {error && <div className="alert">{error}</div>}

      <CorpTabs
        value={corpId}
        onChange={selectCorp}
        allBadge={allUnpaid > 0 ? `미정산 ${won(allUnpaid)}` : null}
        allWarn
        items={[...tabs]
          .sort((a, b) => (b.unpaid_amount > 0) - (a.unpaid_amount > 0) || b.tx_amount - a.tx_amount)
          .map((c) => ({ id: c.corporation_id, name: c.corporation_name, inactive: c.status !== 'ACTIVE',
            badge: c.unpaid_amount > 0 ? won(c.unpaid_amount) : '✓', warn: c.unpaid_amount > 0,
            title: c.unpaid_amount ? `기간 내 미정산 ${won(c.unpaid_amount)}` : '기간 내 미정산 없음' }))}
      />

      {/* ---------- 거래일 정산 ---------- */}
      <section className="card board">
        <div className="board-bar">
          <div className="tx-date">
            <button className="icon-btn" onClick={() => setDate(shift(date, -1))} aria-label="이전 날">‹</button>
            <label className="tx-date-label">
              <strong>{short(date)}</strong>
              <input type="date" value={date} max={today()} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="거래일 선택" />
            </label>
            <button className="icon-btn" onClick={() => setDate(shift(date, 1))} disabled={date >= today()} aria-label="다음 날">›</button>
            <span className="settle-arrow">거래 → 정산 <b>{short(shift(date, 1))}</b></span>
            {isYesterday ? <span className="badge badge-blue">전날 거래</span> : <button className="btn btn-sm" onClick={() => setDate(yesterday)}>전날로</button>}
          </div>
          <button className="btn btn-primary btn-sm" disabled={!pending.length} onClick={bulk}>
            {pending.length ? `미정산 ${pending.length}곳 일괄 정산` : '정산할 대상 없음'}
          </button>
        </div>

        <div className="sum-blocks">
          <div className="sum-block"><label>승인</label><b>{won(d.approve_amount)}</b><small>{num(d.approve_count)}건</small></div>
          <div className={`sum-block cancel ${d.cancel_amount ? '' : 'zero'}`}><label>취소</label><b>{d.cancel_amount ? `−${won(d.cancel_amount)}` : '0원'}</b><small>{num(d.cancel_count)}건</small></div>
          <div className={`sum-block net ${d.tx_amount < 0 ? 'neg' : ''}`}><label>정산 대상</label><b>{d.tx_amount < 0 ? '−' : ''}{won(Math.abs(d.tx_amount || 0))}</b><small>{d.tx_amount < 0 ? '다음 정산에서 차감' : '승인 − 취소'}</small></div>
          <div className="sum-block ok"><label>정산 완료</label><b>{won(d.paid_amount)}</b><small>{num(d.paid_corporations)}곳</small></div>
          <div className={`sum-block ${d.unpaid_amount ? 'warn' : ''}`}><label>미정산</label><b>{won(d.unpaid_amount)}</b>
            <small>{d.unpaid_amount ? `${num(d.unpaid_corporations)}곳 남음` : d.corporations ? '모두 정산됨' : '거래 없음'}</small></div>
          {cardData && (
            <>
              <div className="sum-block"><label>카드 잔액 (현재)</label><b>{won(cardData.summary.balance)}</b><small>카드 {num(cardData.summary.active_cards)}/{num(cardData.summary.cards)}장</small></div>
              <div className={`sum-block ${cardData.summary.need_amount ? 'warn' : 'ok'}`}><label>충전 필요</label><b>{won(cardData.summary.need_amount)}</b>
                <small>{cardData.summary.need_amount ? `${num(cardData.summary.need_count)}건 미충전` : '모두 충전됨'}</small></div>
            </>
          )}
        </div>

        {corpId ? (
          <CardTable data={cardData} onOpen={(r) => setMerchantOf({ date, corporation_id: Number(corpId), corporation_name: selected?.corporation_name, tab: 'cards', card_key: r.id })} />
        ) : (
        <DataTable
          pageSize={PAGE}
          rows={day?.rows || []}
          loading={!day}
          empty={selected ? `${selected.corporation_name}의 이 날 거래가 없습니다.` : '이 날 거래가 없습니다.'}
          onRowClick={(r) => setMerchantOf({ date: r.tx_date, corporation_id: r.corporation_id, corporation_name: r.corporation_name })}
          rowTitle="클릭하여 가맹점별 정산 상세 보기"
          columns={[
            { key: 'corporation_name', label: '법인', filter: true, render: (r) => <strong>{r.corporation_name}</strong> },
            ...moneyCols,
            { key: 'status', label: '상태', width: 130, filter: STATUS_OPTS, render: statusCell },
            { key: 'actions', label: '', align: 'right', width: 120, render: action },
          ]}
        />
        )}
        {corpId && day?.rows?.[0] && (
          <div className="corp-settle-foot">
            <span>정산 상태 <Badge value={day.rows[0].status} kind="settle" /></span>
            {day.rows[0].paid_at && <span className="muted">지급 {day.rows[0].paid_at.slice(0, 16)}</span>}
            <span className="spacer" />
            {action(day.rows[0])}
          </div>
        )}
      </section>

      {/* ---------- 기간별 ---------- */}
      <section className="card board">
        <div className="board-bar">
          <div className="range-picker">
            <strong className="board-title">{selected ? `${selected.corporation_name} · ` : ''}기간별 정산</strong>
            {PRESETS.map((p) => (
              <button key={p.label} type="button"
                className={`btn btn-sm ${period.to === yesterday && period.from === shift(yesterday, -(p.days - 1)) ? 'btn-primary' : ''}`}
                onClick={() => setPeriod({ from: shift(yesterday, -(p.days - 1)), to: yesterday })}>{p.label}</button>
            ))}
            <input type="date" value={period.from} max={period.to} onChange={(e) => setPeriod((r) => ({ ...r, from: e.target.value }))} />
            <span>~</span>
            <input type="date" value={period.to} min={period.from} onChange={(e) => setPeriod((r) => ({ ...r, to: e.target.value }))} />
          </div>
          <div className="seg">
            <button className={view === 'daily' ? 'on' : ''} onClick={() => setView('daily')}>일자별</button>
            <button className={view === 'detail' ? 'on' : ''} onClick={() => setView('detail')}>법인별 상세</button>
          </div>
        </div>
        <div className="sum-line">
          <span>승인 <b>{won(ds.approve_amount)}</b></span>
          <span className={ds.cancel_amount ? 'cancel-text' : ''}>취소 <b>{ds.cancel_amount ? `−${won(ds.cancel_amount)}` : '0원'}</b></span>
          <span className="net">정산 대상 <b>{won(ds.tx_amount)}</b></span>
          <span>정산 완료 <b>{won(ds.paid_amount)}</b></span>
          <span className={ds.unpaid_amount ? 'neg-text' : ''}>미정산 <b>{won(ds.unpaid_amount)}</b></span>
        </div>
        {view === 'daily' ? (
          <DataTable
            pageSize={PAGE}
            loading={!daily}
            rows={daily?.rows || []}
            onRowClick={(r) => setMerchantOf({ date: r.tx_date, corporation_id: corpId || null, corporation_name: selected?.corporation_name || null })}
            rowTitle="클릭하여 그날 가맹점별 정산 상세 보기"
            empty="기간 내 거래가 없습니다."
            columns={[
              { key: 'tx_date', label: '거래일', filter: true, render: (r) => <strong className="link-text">{short(r.tx_date)}</strong> },
              ...moneyCols,
              { key: 'unpaid_amount', label: '미정산', align: 'right', filter: true, render: (r) => (r.unpaid_amount ? <span className="num neg-text">{won(r.unpaid_amount)}</span> : <span className="muted">-</span>) },
              { key: 'status', label: '상태', width: 120, filter: STATUS_OPTS, render: (r) => <Badge value={r.status} kind="settle" /> },
            ]}
          />
        ) : (
          <DataTable
            pageSize={PAGE}
            loading={!detail}
            rows={detail?.rows || []}
            onRowClick={(r) => setMerchantOf({ date: r.tx_date, corporation_id: r.corporation_id, corporation_name: r.corporation_name })}
            rowTitle="클릭하여 가맹점별 정산 상세 보기"
            empty="기간 내 정산 대상이 없습니다."
            columns={[
              { key: 'tx_date', label: '거래일', filter: true, render: (r) => short(r.tx_date) },
              ...(corpId ? [] : [{ key: 'corporation_name', label: '법인', filter: true }]),
              ...moneyCols,
              { key: 'status', label: '상태', width: 130, filter: STATUS_OPTS, render: statusCell },
              { key: 'actions', label: '', align: 'right', width: 120, render: action },
            ]}
          />
        )}
      </section>

      {merchantOf && (
        <MerchantModal
          target={merchantOf}
          onClose={() => setMerchantOf(null)}
          onGoDate={(dt) => { setMerchantOf(null); setDate(dt); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
        />
      )}
      {settling && (
        <FormModal
          title={`${settling.settlement_id ? '정산 수정' : '정산 처리'} · ${settling.tx_date} ${settling.corporation_name}`}
          submitLabel={settling.settlement_id ? '저장' : '정산 처리'}
          initial={{
            breakdown: `승인 ${won(settling.approve_amount)} (${num(settling.approve_count)}건) − 취소 ${won(settling.cancel_amount)} (${num(settling.cancel_count)}건)`,
            target: won(settling.tx_amount),
            paid_amount: settling.settlement_id ? settling.paid_amount : Math.max(0, settling.tx_amount),
            paid_at: settling.paid_at ? settling.paid_at.slice(0, 16).replace(' ', 'T') : nowLocal(),
            memo: settling.memo || '',
          }}
          fields={[
            { name: 'breakdown', label: '승인 / 취소', disabled: true, full: true },
            { name: 'target', label: '정산 대상 (순액)', disabled: true },
            { name: 'paid_amount', label: '정산 금액 (원)', type: 'number', min: '0', required: true, hint: '실제 지급 금액' },
            { name: 'paid_at', label: '지급일시', type: 'datetime-local', required: true },
            { name: 'memo', label: '메모' },
          ]}
          onClose={() => setSettling(null)}
          onSubmit={async (v) => {
            await api.post('/settlements', { tx_date: settling.tx_date, corporation_id: settling.corporation_id, paid_amount: v.paid_amount, paid_at: v.paid_at, memo: v.memo });
            toast(settling.settlement_id ? '정산이 수정되었습니다.' : '정산 처리되었습니다.');
            setSettling(null);
            refresh();
          }}
        />
      )}
    </>
  );
}

/* ---------- 정산 상세 팝업: 카드별(카드 → 가맹점 → 건별) / 가맹점별 ---------- */
function MerchantModal({ target, onClose, onGoDate }) {
  const [tab, setTab] = useState(target.tab === 'merchants' ? 'merchants' : 'cards');
  return (
    <Modal
      title={`정산 상세 · ${short(target.date)} · ${target.corporation_name || '전체 법인'}`}
      width={980}
      onClose={onClose}
      footer={(
        <>
          <div className="foot-left"><button className="btn" onClick={() => onGoDate(target.date)}>이 날 법인별 정산 보기</button></div>
          <button className="btn btn-primary" onClick={onClose}>닫기</button>
        </>
      )}
    >
      <div className="seg" style={{ marginBottom: 10 }}>
        <button className={tab === 'cards' ? 'on' : ''} onClick={() => setTab('cards')}>카드별 (카드 → 가맹점)</button>
        <button className={tab === 'merchants' ? 'on' : ''} onClick={() => setTab('merchants')}>가맹점별 합계</button>
      </div>
      {tab === 'cards' ? <CardDrill target={target} /> : <MerchantSummary target={target} />}
    </Modal>
  );
}

/** 건별 거래 표 (승인/취소) */
function ItemTable({ items, showCorp }) {
  return (
    <DataTable
      rows={items.map((it) => ({ ...it, id: `${it.kind}-${it.id}` }))}
      pageSize={10}
      columns={[
        { key: 'kind', label: '구분', width: 80, render: (it) => (it.kind === 'CANCEL'
          ? <span className="badge badge-red" title={it.cancel_reason || ''}>취소</span> : <span className="badge badge-green">승인</span>) },
        { key: 'at', label: '시각', render: (it) => (
          <div className="stack"><span className="tx-time">{String(it.at).slice(0, 16)}</span>
            {it.kind === 'CANCEL' && it.orig_at && <small className="muted">원거래 {String(it.orig_at).slice(5, 16)}</small>}</div>
        ) },
        { key: 'amount', label: '금액', align: 'right', render: (it) => <span className={`num b ${it.kind === 'CANCEL' ? 'cancel-text' : ''}`}>{it.kind === 'CANCEL' ? '−' : ''}{won(it.amount)}</span> },
        ...(showCorp ? [{ key: 'corporation_name', label: '법인' }] : []),
        { key: 'status', label: '충전', render: (it) => (it.kind === 'CANCEL' ? <span className="muted">충전 차감</span>
          : it.status === 'FAILED' || it.status === 'REQUESTED' ? <span className="badge badge-red" title={it.fail_reason || ''}>충전 필요</span>
            : <span className="badge badge-gray">충전 완료</span>) },
      ]}
    />
  );
}

/** 카드 → 가맹점 → 건별 */
function CardDrill({ target }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [cardKey, setCardKey] = useState(target.card_key ?? null);
  const [merchant, setMerchant] = useState(null);
  useEffect(() => {
    api.get('/settlements/cards', { date: target.date, corporation_id: target.corporation_id || undefined })
      .then(setData).catch((e) => setError(e.message));
  }, [target.date, target.corporation_id]);
  const many = !target.corporation_id;
  const rows = data?.rows || [];
  const card = rows.find((r) => String(r.id) === String(cardKey));
  const m = card?.merchants.find((x) => x.merchant_name === merchant);
  const s = data?.summary || {};
  const cardLabel = (r) => (r.card_no ? `${fmtCard(r.card_no)} · ${r.holder_name}` : r.holder_name);

  return (
    <div className="modal-board">
      {error && <div className="alert">{error}</div>}
      <div className="sum-blocks">
        <div className={`sum-block net ${s.net_amount < 0 ? 'neg' : ''}`}><label>정산 대상</label><b>{s.net_amount < 0 ? '−' : ''}{won(Math.abs(s.net_amount || 0))}</b>
          <small>승인 {won(s.approve_amount)} − 취소 {won(s.cancel_amount)}</small></div>
        <div className="sum-block ok"><label>충전 완료</label><b>{won(s.charged_amount)}</b><small>그날 실제 충전 (순액)</small></div>
        <div className={`sum-block ${s.need_amount ? 'warn' : ''}`}><label>충전 필요</label><b>{won(s.need_amount)}</b><small>{num(s.need_count)}건</small></div>
        <div className="sum-block"><label>카드 · 가맹점</label><b>{num(s.cards)}장 · {num(s.merchants)}곳</b><small>잔액 {won(s.balance)}</small></div>
      </div>

      {/* 위치 표시: 전체 카드 › 카드 › 가맹점 */}
      <div className="drill-crumb">
        <button type="button" className={!card ? 'on' : ''} onClick={() => { setCardKey(null); setMerchant(null); }}>카드 {num(rows.length)}개</button>
        {card && <><span>›</span><button type="button" className={!m ? 'on' : ''} onClick={() => setMerchant(null)}>{cardLabel(card)}</button></>}
        {m && <><span>›</span><button type="button" className="on">{m.merchant_name}</button></>}
      </div>

      {!card && (
        <div className="drill-table">
          <DataTable
            loading={!data}
            rows={rows}
            pageSize={8}
            onRowClick={(r) => { setCardKey(r.id); setMerchant(null); }}
            rowTitle="클릭하여 이 카드에 할당된 가맹점 보기"
            empty="이 날 거래가 있는 카드가 없습니다."
            columns={[
              { key: 'card_no', label: '카드', filter: true, render: (r) => (
                <div className="stack">
                  <span className={r.card_no ? 'mono' : 'neg-text'}>{r.card_no ? fmtCard(r.card_no) : r.holder_name}</span>
                  <small className="muted">{r.card_no ? r.holder_name : ''}{many ? `${r.card_no ? ' · ' : ''}${r.corporation_name}` : ''}{r.status && r.status !== 'ACTIVE' ? ` · ${LABELS.cardStatus[r.status]}` : ''}</small>
                </div>
              ) },
              { key: 'merchant_count', label: '가맹점', align: 'right', render: (r) => (r.merchant_count ? `${num(r.merchant_count)}곳` : <span className="muted">-</span>) },
              { key: 'approve_amount', label: '승인', align: 'right', filter: true, render: (r) => <span><Amt v={r.approve_amount} /><Cnt v={r.approve_count} /></span> },
              { key: 'cancel_amount', label: '취소', align: 'right', filter: true, render: (r) => <span><Amt v={r.cancel_amount} minus /><Cnt v={r.cancel_count} /></span> },
              { key: 'net_amount', label: '정산 대상', align: 'right', filter: true,
                render: (r) => (r.net_amount ? <span className={`num b ${r.net_amount < 0 ? 'cancel-text' : ''}`}>{r.net_amount < 0 ? '−' : ''}{won(Math.abs(r.net_amount))}</span> : <span className="muted">-</span>) },
              { key: 'need_amount', label: '충전 필요', align: 'right', render: (r) => (r.need_amount ? <span className="num b neg-text">{won(r.need_amount)}</span> : <span className="muted">-</span>) },
              { key: 'balance', label: '현재 잔액', align: 'right', render: (r) => (r.balance === null || r.balance === undefined ? '-' : <span className="num">{won(r.balance)}</span>) },
            ]}
          />
        </div>
      )}

      {card && !m && (
        <div className="drill-table">
          <div className="drill-head">
            <div className="stack">
              <strong className={card.card_no ? 'mono' : ''}>{cardLabel(card)}</strong>
              <small className="muted">{card.corporation_name}{card.issuer_name ? ` · ${card.issuer_name}` : ''}
                {card.balance !== null && card.balance !== undefined ? ` · 잔액 ${won(card.balance)}${card.limit_amount ? ` / 한도 ${won(card.limit_amount)}` : ''}` : ''}</small>
            </div>
            <div className="drill-nums">
              <span>정산 대상 <b>{won(card.net_amount)}</b></span>
              {card.need_amount > 0 && <span className="neg-text">충전 필요 <b>{won(card.need_amount)}</b></span>}
            </div>
          </div>
          {card.plain ? (
            <p className="muted" style={{ padding: '12px 14px', margin: 0, fontSize: 13 }}>카드에 배분되지 않은 합계 입력이라 가맹점·건별 정보가 없습니다.</p>
          ) : (
            <DataTable
              rows={card.merchants}
              pageSize={8}
              onRowClick={(x) => setMerchant(x.merchant_name)}
              rowTitle="클릭하여 이 가맹점의 거래 보기"
              empty="이 날 이 카드의 거래가 없습니다."
              columns={[
                { key: 'merchant_name', label: '가맹점', filter: true, render: (x) => <strong>{x.merchant_name}</strong> },
                { key: 'approve_amount', label: '승인', align: 'right', filter: true, render: (x) => <span><Amt v={x.approve_amount} /><Cnt v={x.approve_count} /></span> },
                { key: 'cancel_amount', label: '취소', align: 'right', filter: true, render: (x) => <span><Amt v={x.cancel_amount} minus /><Cnt v={x.cancel_count} /></span> },
                { key: 'net_amount', label: '정산 대상', align: 'right', filter: true,
                  render: (x) => <span className={`num b ${x.net_amount < 0 ? 'cancel-text' : ''}`}>{x.net_amount < 0 ? '−' : ''}{won(Math.abs(x.net_amount))}</span> },
                { key: 'need_amount', label: '충전 필요', align: 'right', render: (x) => (x.need_amount ? <span className="num neg-text">{won(x.need_amount)}</span> : <span className="muted">-</span>) },
                { key: 'share', label: '비중', align: 'right', width: 80,
                  render: (x) => <small className="muted">{card.net_amount > 0 && x.net_amount > 0 ? `${((x.net_amount / card.net_amount) * 100).toFixed(1)}%` : '-'}</small> },
              ]}
            />
          )}
        </div>
      )}

      {card && m && (
        <div className="drill-table">
          <div className="drill-head">
            <div className="stack">
              <strong>{m.merchant_name}</strong>
              <small className="muted">{cardLabel(card)} · {card.corporation_name}</small>
            </div>
            <div className="drill-nums">
              <span>승인 <b>{won(m.approve_amount)}</b> {num(m.approve_count)}건</span>
              {m.cancel_count > 0 && <span className="cancel-text">취소 <b>−{won(m.cancel_amount)}</b> {num(m.cancel_count)}건</span>}
              <span>정산 대상 <b>{won(m.net_amount)}</b></span>
            </div>
          </div>
          <ItemTable items={m.items} />
        </div>
      )}
    </div>
  );
}

/** 가맹점별 합계 (카드 구분 없이) */
function MerchantSummary({ target }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(null);
  useEffect(() => {
    api.get('/settlements/merchants', { date: target.date, corporation_id: target.corporation_id || undefined })
      .then((d) => { setData(d); setPicked(null); }).catch((e) => setError(e.message));
  }, [target.date, target.corporation_id]);
  const s = data?.summary || {};
  const rows = data?.rows || [];
  const sel = rows.find((r) => r.merchant_name === picked);
  const many = !target.corporation_id;
  return (
    <div className="modal-board">
      {error && <div className="alert">{error}</div>}
      <div className="sum-blocks">
        <div className="sum-block"><label>승인</label><b>{won(s.approve_amount)}</b><small>{num(s.approve_count)}건</small></div>
        <div className={`sum-block cancel ${s.cancel_amount ? '' : 'zero'}`}><label>취소</label><b>{s.cancel_amount ? `−${won(s.cancel_amount)}` : '0원'}</b><small>{num(s.cancel_count)}건</small></div>
        <div className={`sum-block net ${s.net_amount < 0 ? 'neg' : ''}`}><label>정산 대상</label><b>{s.net_amount < 0 ? '−' : ''}{won(Math.abs(s.net_amount || 0))}</b><small>정산일 {data ? short(data.settle_date) : ''}</small></div>
        <div className="sum-block"><label>가맹점</label><b>{num(data?.merchants)}곳</b><small>{many ? '전체 법인' : target.corporation_name}</small></div>
      </div>
      <div className="merchant-table">
        <DataTable
          loading={!data}
          rows={rows.map((r) => (r.merchant_name === picked ? { ...r, _focus: true } : r))}
          pageSize={10}
          onRowClick={(r) => setPicked((p) => (p === r.merchant_name ? null : r.merchant_name))}
          rowTitle="클릭하여 이 가맹점의 거래 보기"
          empty="이 날 거래가 없습니다."
          columns={[
            { key: 'merchant_name', label: '가맹점', filter: true, render: (r) => (
              <div className="tx-merchant">
                <strong className={r.plain ? 'muted' : ''}>{r.merchant_name}</strong>
                {many && <small>{r.corporations.join(', ')}</small>}
              </div>
            ) },
            { key: 'approve_amount', label: '승인', align: 'right', filter: true, render: (r) => <span><Amt v={r.approve_amount} /><Cnt v={r.approve_count} /></span> },
            { key: 'cancel_amount', label: '취소', align: 'right', filter: true, render: (r) => <span><Amt v={r.cancel_amount} minus /><Cnt v={r.cancel_count} /></span> },
            { key: 'net_amount', label: '정산 대상', align: 'right', filter: true,
              render: (r) => <span className={`num b ${r.net_amount < 0 ? 'cancel-text' : ''}`}>{r.net_amount < 0 ? '−' : ''}{won(Math.abs(r.net_amount))}</span> },
            { key: 'share', label: '비중', align: 'right', width: 90,
              render: (r) => <small className="muted">{s.net_amount > 0 && r.net_amount > 0 ? `${((r.net_amount / s.net_amount) * 100).toFixed(1)}%` : '-'}</small> },
          ]}
        />
      </div>
      {sel && (
        <div className="merchant-items">
          <div className="merchant-items-head">
            <strong>{sel.merchant_name}</strong>
            <span className="muted">승인 {num(sel.approve_count)}건 · 취소 {num(sel.cancel_count)}건</span>
            <button className="btn btn-sm" onClick={() => setPicked(null)}>닫기</button>
          </div>
          {sel.plain
            ? <p className="muted" style={{ padding: '10px 14px', margin: 0, fontSize: 13 }}>카드에 배분되지 않은 합계 입력이라 건별 거래 정보가 없습니다.</p>
            : <ItemTable items={sel.items} showCorp={many} />}
        </div>
      )}
    </div>
  );
}

/* ---------- 카드별 정산 표 ---------- */
function CardTable({ data, onOpen, plain }) {
  const rows = data?.rows || [];
  return (
    <>
      <DataTable
        loading={!data}
        rows={rows.map((r) => ({ ...r, id: r.id ?? r.card_id ?? 'none' }))}
        pageSize={PAGE}
        onRowClick={onOpen}
        rowTitle={onOpen ? '클릭하여 카드별·가맹점별 상세 보기' : undefined}
        empty="이 법인에 할당된 카드가 없습니다."
        columns={[
          { key: 'card_no', label: '카드', filter: true, render: (r) => (r.card_no ? (
            <div className="stack">
              <span className="mono">{fmtCard(r.card_no)}</span>
              <small className="muted">{r.holder_name}{r.issuer_name ? ` · ${r.issuer_name}` : ''}{r.status && r.status !== 'ACTIVE' ? ` · ${LABELS.cardStatus[r.status]}` : ''}</small>
            </div>
          ) : <span className="neg-text">{r.holder_name}</span>) },
          { key: 'approve_amount', label: '승인', align: 'right', filter: true, render: (r) => <span><Amt v={r.approve_amount} /><Cnt v={r.approve_count} /></span> },
          { key: 'cancel_amount', label: '취소', align: 'right', filter: true, render: (r) => <span><Amt v={r.cancel_amount} minus /><Cnt v={r.cancel_count} /></span> },
          { key: 'net_amount', label: '정산 대상', align: 'right', filter: true,
            render: (r) => (r.net_amount ? <span className={`num b ${r.net_amount < 0 ? 'cancel-text' : ''}`}>{r.net_amount < 0 ? '−' : ''}{won(Math.abs(r.net_amount))}</span> : <span className="muted">-</span>) },
          { key: 'need_amount', label: '충전 필요', align: 'right', filter: true,
            render: (r) => (r.need_amount ? <span className="num b neg-text">{won(r.need_amount)}<Cnt v={r.need_count} /></span> : <span className="muted">-</span>) },
          { key: 'balance', label: '현재 잔액', align: 'right', filter: true, render: (r) => (r.balance === null ? '-' : (
            <div className="stack" style={{ alignItems: 'flex-end' }}>
              <span className="num b">{won(r.balance)}</span>
              <small className="muted">{r.limit_amount ? `한도 ${won(r.limit_amount)} · 여유 ${won(r.room)}` : '한도 없음'}</small>
            </div>
          )) },
        ]}
      />
      {!plain && data && (
        <div className="total-row card-total">
          <span>카드 {num(data.summary.cards)}장 합계</span>
          <span>정산 대상 <b>{won(data.summary.net_amount)}</b></span>
          <span>충전 필요 <b className={data.summary.need_amount ? 'neg-text' : ''}>{won(data.summary.need_amount)}</b></span>
          <span>잔액 <b>{won(data.summary.balance)}</b></span>
        </div>
      )}
    </>
  );
}
