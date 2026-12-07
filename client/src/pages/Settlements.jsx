import React, { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { Badge, DataTable, FormModal, PageHeader, useConfirm, useToast } from '../components/ui.jsx';
import { LABELS, num, today, toDateStr, won } from '../format.js';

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
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  const confirm = useConfirm();
  const toast = useToast();
  const refresh = () => setVersion((v) => v + 1);

  const loadDay = useCallback(() => {
    api.get('/settlements/summary', { date, corporation_id: corpId }).then(setDay).catch((e) => setError(e.message));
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

      <div className="corp-tabs compact" role="tablist" aria-label="법인 선택">
        <button type="button" role="tab" aria-selected={!corpId} className={`corp-tab ${!corpId ? 'on' : ''}`} onClick={() => selectCorp('')}>
          전체 {allUnpaid > 0 && <span className="cnt cnt-warn">미정산 {won(allUnpaid)}</span>}
        </button>
        {tabs.map((c) => (
          <button key={c.corporation_id} type="button" role="tab" aria-selected={String(c.corporation_id) === corpId}
            className={`corp-tab ${String(c.corporation_id) === corpId ? 'on' : ''} ${c.status !== 'ACTIVE' ? 'inactive' : ''}`}
            onClick={() => selectCorp(c.corporation_id)} title={c.unpaid_amount ? `기간 내 미정산 ${won(c.unpaid_amount)}` : '기간 내 미정산 없음'}>
            {c.corporation_name}{c.unpaid_amount > 0 ? <span className="cnt cnt-warn">{won(c.unpaid_amount)}</span> : <span className="cnt">✓</span>}
          </button>
        ))}
      </div>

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
        </div>

        <DataTable
          rows={day?.rows || []}
          loading={!day}
          empty={selected ? `${selected.corporation_name}의 이 날 거래가 없습니다.` : '이 날 거래가 없습니다.'}
          columns={[
            { key: 'corporation_name', label: '법인', filter: true, render: (r) => <strong>{r.corporation_name}</strong> },
            ...moneyCols,
            { key: 'status', label: '상태', width: 130, filter: STATUS_OPTS, render: statusCell },
            { key: 'actions', label: '', align: 'right', width: 120, render: action },
          ]}
        />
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
            loading={!daily}
            rows={daily?.rows || []}
            onRowClick={(r) => { setDate(r.tx_date); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
            rowTitle="클릭하면 위에서 그날 법인별 정산을 봅니다"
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
            loading={!detail}
            rows={detail?.rows || []}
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
