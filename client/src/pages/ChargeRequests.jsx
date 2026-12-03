import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, IS_DEMO } from '../api.js';
import { useList, useOptions } from '../hooks.js';
import { Badge, DataTable, FormModal, Modal, PageHeader, Pagination, StatCard, useConfirm, useToast } from '../components/ui.jsx';
import { daysAgo, fmtCard, LABELS, num, today, won } from '../format.js';

const opts = (o) => Object.entries(o).map(([value, label]) => ({ value, label }));
const POLL_MS = 3000;
const PRESETS = [
  { label: '오늘', from: () => today() },
  { label: '7일', from: () => daysAgo(6) },
  { label: '30일', from: () => daysAgo(29) },
];

export default function ChargeRequests() {
  const [params, setParams] = useSearchParams();
  const corpId = params.get('corporation_id') || '';
  const selectCorp = (id) => setParams(id ? { corporation_id: String(id) } : {}, { replace: true });
  const [period, setPeriod] = useState({ from: daysAgo(6), to: today() });
  const [view, setView] = useState('requests');
  const [corps] = useOptions('/corporations/options');
  const [live, setLive] = useState(true);
  const [auto, setAuto] = useState(false);
  const [lastCheck, setLastCheck] = useState(null);
  const [newIds, setNewIds] = useState(0); // 이 id 보다 큰 행은 '새로 들어옴' 강조
  const [modal, setModal] = useState(null); // test | guide
  const [version, setVersion] = useState(0);
  const maxIdRef = useRef(null);
  const toast = useToast();
  const confirm = useConfirm();
  const range = { ...period, corporation_id: corpId };
  const refresh = () => setVersion((v) => v + 1);

  // 실시간: 3초마다 새 충전 요청 확인
  const poll = useCallback(async () => {
    try {
      const r = await api.get('/charge-requests/live', { after_id: maxIdRef.current ?? 0, corporation_id: corpId });
      setLastCheck(new Date());
      if (maxIdRef.current === null) { maxIdRef.current = r.max_id; return; }
      if (r.max_id > maxIdRef.current) {
        if (r.new_count) {
          toast(`새 충전 요청 ${num(r.new_count)}건 · ${won(r.new_amount)}${r.new_failed ? ` (실패 ${num(r.new_failed)}건)` : ''}`, r.new_failed ? 'error' : 'success');
        }
        setNewIds(maxIdRef.current);
        maxIdRef.current = r.max_id;
        refresh();
      }
    } catch { /* 다음 주기에 재시도 */ }
  }, [corpId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { maxIdRef.current = null; poll(); }, [poll]);
  useEffect(() => {
    if (!live) return undefined;
    const t = setInterval(poll, POLL_MS);
    return () => clearInterval(t);
  }, [live, poll]);

  // 자동 통보 시뮬레이션 (데모·테스트): 6~10초마다 무작위 법인이 건별 통보 전송
  const activeCorps = corps.filter((c) => c.status === 'ACTIVE' && c.active_card_count > 0);
  useEffect(() => {
    if (!auto || !activeCorps.length) return undefined;
    let stop = false;
    let timer;
    const tick = async () => {
      const c = corpId ? corps.find((x) => String(x.id) === corpId) : activeCorps[Math.floor(Math.random() * activeCorps.length)];
      if (c) {
        try { await api.post('/notifications/test', { corporation_id: c.id, mode: 'ITEMS', count: 1 + Math.floor(Math.random() * 6) }); } catch { /* ignore */ }
        poll();
      }
      if (!stop) timer = setTimeout(tick, 6000 + Math.random() * 4000);
    };
    timer = setTimeout(tick, 800);
    return () => { stop = true; clearTimeout(timer); };
  }, [auto, corpId, corps.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const retryAll = async (failed) => {
    if (!(await confirm(`실패한 충전 요청 ${num(failed)}건을 다시 요청할까요?\n카드는 법인 정상 카드 중에서 자동으로 다시 배정됩니다.`, { okLabel: '일괄 재시도' }))) return;
    try {
      const r = await api.post('/charge-requests/retry-failed', { corporation_id: corpId || undefined });
      toast(`재시도 ${num(r.total)}건: 완료 ${num(r.completed)} · 실패 ${num(r.failed)}`, r.failed ? 'error' : 'success');
      refresh();
    } catch (e) { toast(e.message, 'error'); }
  };

  const exportCsv = async () => {
    try { await api.download('/charge-requests/export.csv', range, 'charge_requests.csv'); } catch (e) { toast(e.message, 'error'); }
  };

  return (
    <>
      <PageHeader
        title="충전 요청"
        desc="법인이 등록(수동 입력)하거나 통보(API)한 거래를 실시간으로 받아, 법인에 할당된 선불카드에 금액만큼 충전 요청한 내역입니다."
        actions={(
          <>
            <button className="btn" onClick={() => setModal('guide')}>연동 안내 (API)</button>
            <button className="btn" onClick={exportCsv}>CSV</button>
            <button className="btn btn-primary" onClick={() => setModal('test')}>테스트 통보 보내기</button>
          </>
        )}
      />

      <div className="flow-bar">
        <span className="flow-step">법인 거래 발생</span><span className="flow-arrow">→</span>
        <span className="flow-step">수동 입력 / API 통보</span><span className="flow-arrow">→</span>
        <span className="flow-step on">충전 요청 (카드별 금액)</span><span className="flow-arrow">→</span>
        <span className="flow-step">선불사업자 충전 처리</span><span className="flow-arrow">→</span>
        <span className="flow-step">완료 / 실패·재시도</span>
      </div>

      <div className={`live-bar ${live ? 'on' : ''}`}>
        <span className="live-dot" aria-hidden />
        <strong>{live ? '실시간 수신 중' : '실시간 일시정지'}</strong>
        <span className="muted">{live ? `${POLL_MS / 1000}초마다 새 요청 확인` : ''}{lastCheck ? ` · 마지막 확인 ${lastCheck.toLocaleTimeString('ko-KR')}` : ''}</span>
        <div className="live-actions">
          <label className="switch">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
            <span>자동 통보 시뮬레이션{auto ? ' (6~10초마다)' : ''}</span>
          </label>
          <button className="btn btn-sm" onClick={() => setLive((v) => !v)}>{live ? '일시정지' : '다시 시작'}</button>
        </div>
      </div>

      <div className="corp-tabs" role="tablist" aria-label="법인 선택">
        <button type="button" role="tab" aria-selected={!corpId} className={`corp-tab ${!corpId ? 'on' : ''}`} onClick={() => selectCorp('')}>전체 법인</button>
        {corps.filter((c) => c.status === 'ACTIVE' || String(c.id) === corpId).map((c) => (
          <button key={c.id} type="button" role="tab" aria-selected={String(c.id) === corpId}
            className={`corp-tab ${String(c.id) === corpId ? 'on' : ''}`} onClick={() => selectCorp(c.id)}>
            {c.name} <span className="cnt">카드 {num(c.active_card_count)}</span>
          </button>
        ))}
      </div>

      <div className="filter-bar">
        <div className="range-picker">
          {PRESETS.map((p) => (
            <button key={p.label} type="button" className={`btn btn-sm ${period.from === p.from() && period.to === today() ? 'btn-primary' : ''}`}
              onClick={() => setPeriod({ from: p.from(), to: today() })}>{p.label}</button>
          ))}
          <input type="date" value={period.from} max={period.to} onChange={(e) => setPeriod((r) => ({ ...r, from: e.target.value }))} />
          <span>~</span>
          <input type="date" value={period.to} min={period.from} onChange={(e) => setPeriod((r) => ({ ...r, to: e.target.value }))} />
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h2>{view === 'requests' ? '충전 요청 내역' : '통보 수신 내역'}</h2>
          <div className="seg">
            <button className={view === 'requests' ? 'on' : ''} onClick={() => setView('requests')}>충전 요청 내역</button>
            <button className={view === 'inbound' ? 'on' : ''} onClick={() => setView('inbound')}>통보 수신 내역</button>
          </div>
        </div>
        {view === 'requests'
          ? <RequestList key={corpId} range={range} version={version} newAfter={newIds} corpSelected={Boolean(corpId)} onRetryAll={retryAll} onChanged={refresh} />
          : <InboundList key={corpId} range={range} version={version} corpSelected={Boolean(corpId)} />}
      </div>

      {modal === 'test' && (
        <TestNotifyModal
          corps={corps.filter((c) => c.status === 'ACTIVE')}
          defaultCorpId={corpId}
          onClose={() => setModal(null)}
          onSent={(r) => {
            setModal(null);
            if (r.cancels) toast(`취소 통보 접수: ${num(r.cancelled)}건 취소 · −${won(r.cancel_amount)}${r.cancel_errors?.length ? ` (실패 ${r.cancel_errors.length})` : ''}`, r.cancel_errors?.length ? 'error' : 'success');
            else toast(`통보 접수: 충전 요청 ${num(r.requests)}건 (완료 ${num(r.completed)} · 실패 ${num(r.failed)}) · ${won(r.amount)}`, r.failed ? 'error' : 'success');
            poll();
          }}
        />
      )}
      {modal === 'guide' && <GuideModal onClose={() => setModal(null)} />}
    </>
  );
}

/* ---------- 충전 요청 목록 ---------- */
function RequestList({ range, version, newAfter, corpSelected, onRetryAll, onChanged }) {
  const list = useList('/charge-requests', { ...range }, 30);
  const [retrying, setRetrying] = useState(null);
  const toast = useToast();
  useEffect(() => {
    list.applyFilter('from', range.from);
    list.applyFilter('to', range.to);
    list.applyFilter('corporation_id', range.corporation_id);
  }, [range.from, range.to, range.corporation_id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (version) list.reload(); }, [version]); // eslint-disable-line react-hooks/exhaustive-deps
  const s = list.data.summary || {};

  return (
    <>
      <div className="stat-grid cr-stats">
        <StatCard label="충전 요청" value={`${num(s.requests)}건`} sub={`${won(s.amount)} · 통보 ${num(s.notify)}건`} tone="blue" />
        <StatCard label="충전 완료" value={won(s.completed_amount)} sub={`${num(s.completed)}건 · 카드 ${num(s.cards)}장`} tone="green" />
        <StatCard label="실패" value={`${num(s.failed)}건`} sub={s.failed ? won(s.failed_amount) : '실패 없음'} tone={s.failed ? 'red' : undefined} />
        <StatCard label="완료율" value={s.requests ? `${((s.completed / s.requests) * 100).toFixed(1)}%` : '-'}
          sub={s.failed ? <button className="btn btn-sm btn-primary-soft" onClick={() => onRetryAll(s.failed)}>실패 {num(s.failed)}건 일괄 재시도</button> : null} />
      </div>
      <DataTable
        rows={list.data.rows.map((r) => (newAfter && r.id > newAfter ? { ...r, _focus: true } : r))}
        loading={list.loading}
        colFilters={list.colFilters}
        onColFilter={list.onColFilter}
        empty="기간 내 충전 요청이 없습니다."
        columns={[
          { key: 'request_no', label: '요청번호', filter: true, render: (r) => <code>{r.request_no}</code> },
          { key: 'requested_at', label: '요청일시', filter: true },
          { key: 'source', label: '출처', filter: opts(LABELS.source), render: (r) => <Badge value={r.source} kind="source" /> },
          ...(corpSelected ? [] : [{ key: 'corporation_name', label: '법인', filter: true }]),
          { key: 'merchant_name', label: '가맹점 (거래)', filter: true, render: (r) => (
            <div className="stack"><span>{r.merchant_name || '-'}</span><small className="muted">{r.tx_at || ''}</small></div>
          ) },
          { key: 'amount', label: '충전 금액', align: 'right', filter: true, render: (r) => <strong>{won(r.amount)}</strong> },
          { key: 'card_no', label: '카드 / 사용자', filter: true, render: (r) => (r.card_no
            ? <div className="stack"><span className="mono">{fmtCard(r.card_no)}</span><small className="muted">{r.holder_name} · {r.issuer_name || '-'}</small></div>
            : <span className="muted">미배정</span>) },
          { key: 'status', label: '상태', filter: opts(LABELS.crStatus), render: (r) => (
            <div className="stack">
              {r.status === 'CANCELLED' && r.cancel_kind === 'APPROVAL_CANCEL'
                ? <span className="badge badge-red" title={`${r.cancelled_at} · ${r.cancel_reason || ''}`}>승인 취소</span>
                : <Badge value={r.status} kind="crStatus" />}
              {r.status === 'FAILED' && <small className="neg-text cr-reason">{r.fail_reason}</small>}
            </div>
          ) },
          { key: 'completed_at', label: '처리일시', render: (r) => (r.status === 'COMPLETED' ? r.completed_at : '-') },
          { key: 'actions', label: '', align: 'right', render: (r) => (r.status === 'FAILED'
            ? <button className="btn btn-sm btn-primary-soft" onClick={() => setRetrying(r)}>재시도</button> : null) },
        ]}
      />
      <Pagination page={list.page} size={list.size} total={list.data.total} onChange={list.setPage} />
      {retrying && (
        <RetryModal
          request={retrying}
          onClose={() => setRetrying(null)}
          onDone={(ok, msg) => { toast(msg, ok ? 'success' : 'error'); setRetrying(null); list.reload(); onChanged(); }}
        />
      )}
    </>
  );
}

function RetryModal({ request, onClose, onDone }) {
  const [cards, setCards] = useState([]);
  useEffect(() => {
    api.get('/cards', { corporation_id: request.corporation_id, status: 'ACTIVE', size: 500 }).then((d) => setCards(d.rows)).catch(() => {});
  }, [request.corporation_id]);
  return (
    <FormModal
      title={`충전 재시도 · ${request.request_no}`}
      submitLabel="재시도"
      initial={{ info: `${request.corporation_name} · ${won(request.amount)} · ${request.merchant_name || ''}`, card_id: '' }}
      fields={[
        { name: 'info', label: '충전 요청', disabled: true, full: true },
        { name: 'reason', label: '실패 사유', disabled: true, full: true, default: request.fail_reason || '' },
        { name: 'card_id', label: '충전할 카드', type: 'select', full: true, hint: '선택하지 않으면 한도 여유가 있는 카드에 자동 배정합니다.',
          options: cards.map((c) => ({ value: c.id, label: `${fmtCard(c.card_no)} · ${c.holder_name} · 잔액 ${won(c.balance)}${c.limit_amount ? ` / 한도 ${won(c.limit_amount)}` : ''}` })) },
      ]}
      onClose={onClose}
      onSubmit={async (v) => {
        const r = await api.post(`/charge-requests/${request.id}/retry`, { card_id: v.card_id || undefined });
        onDone(true, `충전 완료 · ${fmtCard(r.card_no)} ${won(r.amount)}`);
      }}
    />
  );
}

/* ---------- 통보 수신 내역 ---------- */
function InboundList({ range, version, corpSelected }) {
  const list = useList('/inbound-logs', { ...range }, 30);
  useEffect(() => {
    list.applyFilter('from', range.from);
    list.applyFilter('to', range.to);
    list.applyFilter('corporation_id', range.corporation_id);
  }, [range.from, range.to, range.corporation_id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (version) list.reload(); }, [version]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <DataTable
        rows={list.data.rows}
        loading={list.loading}
        colFilters={list.colFilters}
        onColFilter={list.onColFilter}
        empty="기간 내 수신된 통보가 없습니다."
        columns={[
          { key: 'received_at', label: '수신일시', filter: true },
          ...(corpSelected ? [] : [{ key: 'corporation_name', label: '법인', filter: true, render: (r) => r.corporation_name || <span className="muted">인증 실패</span> }]),
          { key: 'notification_id', label: '통보 ID', filter: true, render: (r) => (r.notification_id ? <code>{r.notification_id}</code> : '-') },
          { key: 'mode', label: '방식', filter: opts(LABELS.mode), render: (r) => (r.mode ? <Badge value={r.mode} kind="mode" /> : '-') },
          { key: 'tx_count', label: '거래', align: 'right', render: (r) => (r.tx_count != null ? `${num(r.tx_count)}건` : '-') },
          { key: 'total_amount', label: '금액', align: 'right', render: (r) => (r.total_amount != null ? won(r.total_amount) : '-') },
          { key: 'status', label: '결과', filter: opts(LABELS.inbound), render: (r) => <Badge value={r.status} kind="inbound" /> },
          { key: 'requests', label: '처리 결과', render: (r) => (r.status !== 'ACCEPTED' ? '-' : (
            <div className="stack">
              {r.requests ? <span>승인 {num(r.completed)} 완료{r.failed ? <span className="neg-text"> · {num(r.failed)} 실패</span> : ''}</span> : null}
              {r.cancels ? <span className="cancel-text">취소 {num(r.cancels - (r.cancel_failed || 0))}건 −{won(r.cancel_amount)}{r.cancel_failed ? ` · ${r.cancel_failed} 실패` : ''}</span> : null}
            </div>
          )) },
          { key: 'error', label: '오류 / HTTP', filter: true, render: (r) => (r.error ? <span className="neg-text">{r.http_status} · {r.error}</span> : <span className="muted">{r.http_status}</span>) },
        ]}
      />
      <Pagination page={list.page} size={list.size} total={list.data.total} onChange={list.setPage} />
    </>
  );
}

/* ---------- 테스트 통보 ---------- */
function TestNotifyModal({ corps, defaultCorpId, onClose, onSent }) {
  return (
    <FormModal
      title="테스트 통보 보내기"
      submitLabel="통보 보내기"
      initial={{ corporation_id: defaultCorpId || corps[0]?.id || '', mode: 'ITEMS', count: 5, total_amount: '' }}
      fields={[
        { name: 'corporation_id', label: '보내는 법인', type: 'select', required: true, full: true,
          options: corps.map((c) => ({ value: c.id, label: `${c.name} (정상 카드 ${c.active_card_count}장)` })) },
        { name: 'mode', label: '통보 방식', type: 'select', required: true,
          options: [{ value: 'ITEMS', label: '건별 승인 (가맹점·금액·승인시각)' }, { value: 'SUMMARY', label: '합계 승인 (건수·총 금액)' }, { value: 'CANCEL', label: '승인 취소 (최근 통보 승인건)' }] },
        { name: 'count', label: '거래 건수 (취소 방식은 취소할 건수)', type: 'number', min: '1', required: true },
        { name: 'total_amount', label: '총 금액 (합계 방식, 원)', type: 'number', min: '1', full: true, hint: '건별 방식은 금액이 무작위로 생성됩니다. 합계 방식에서 비워두면 무작위.' },
      ]}
      onClose={onClose}
      onSubmit={async (v) => {
        const r = await api.post('/notifications/test', v);
        onSent(r);
      }}
    >
      <p className="muted" style={{ fontSize: 12.5, marginTop: 12 }}>
        법인 시스템이 API로 보내는 것과 같은 경로로 처리됩니다. 접수 즉시 법인 선불카드에 충전 요청이 생성됩니다.
      </p>
    </FormModal>
  );
}

/* ---------- 연동 안내 ---------- */
function GuideModal({ onClose }) {
  const url = `${window.location.origin}/api/inbound/v1/transactions`;
  const items = `{
  "notification_id": "ERP-20261203-0001",
  "tx_date": "2026-12-03",
  "pg_code": "NURIPG",
  "transactions": [
    { "approval_no": "A1001", "approved_at": "2026-12-03 09:12:30", "merchant_name": "GS25 역삼점", "amount": 4500 },
    { "approval_no": "A1002", "approved_at": "2026-12-03 12:40:05", "merchant_name": "카카오T 택시", "amount": 23000 }
  ]
}`;
  const cancel = `{
  "notification_id": "ERP-20261203-CXL-01",
  "transactions": [
    { "type": "CANCEL", "original_approval_no": "A1001", "cancelled_at": "2026-12-03 15:20:00", "reason": "고객 환불" }
  ]
}`;
  const summary = `{
  "notification_id": "ERP-20261203-SUM",
  "tx_date": "2026-12-03",
  "tx_count": 30,
  "total_amount": 3000000
}`;
  const curl = `curl -X POST ${url} \\
  -H "Authorization: Bearer fpk_xxxxxxxxxx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" \\
  -H "Content-Type: application/json" \\
  -d @notification.json`;
  return (
    <Modal title="거래 통보 API 연동 안내" width={820} onClose={onClose} footer={<button className="btn btn-primary" onClick={onClose}>닫기</button>}>
      {IS_DEMO && (
        <div className="alert alert-info">
          GitHub Pages 데모는 서버가 없어 외부에서 통보를 받을 수 없습니다. 실제 서버(npm start)로 실행하면 아래 주소로 받습니다.
          데모에서는 &apos;테스트 통보 보내기&apos;로 같은 처리를 확인할 수 있습니다.
        </div>
      )}
      <div className="guide">
        <h4>1. API 키 발급</h4>
        <p>법인 관리 → 법인 선택 → <b>API 연동</b>에서 키를 발급합니다. 키는 발급 시 한 번만 표시됩니다.</p>
        <h4>2. 요청</h4>
        <p><code>POST {url}</code><br />헤더 <code>Authorization: Bearer &lt;API 키&gt;</code> (또는 <code>X-API-Key</code>), <code>Content-Type: application/json</code></p>
        <h4>3. 본문 — 건별 통보 (권장)</h4>
        <pre>{items}</pre>
        <h4>또는 합계 통보</h4>
        <pre>{summary}</pre>
        <h4>승인 취소 통보</h4>
        <pre>{cancel}</pre>
        <p>원 승인번호(<code>original_approval_no</code>)의 승인건을 취소합니다. 카드 충전액이 차감되고 거래내역에 <b>취소건</b>으로 기록됩니다 (승인·취소를 한 통보에 함께 보내도 됩니다).</p>
        <ul>
          <li><code>notification_id</code>: 필수, 법인 측 고유값. 같은 값이 다시 오면 처리하지 않고 기존 결과를 돌려줍니다 (중복 방지).</li>
          <li>건별: 거래마다 충전 요청 1건 (가맹점·금액·승인시각 그대로). 합계: 건수만큼 금액을 나눠 충전 요청.</li>
          <li>최대 5,000건 / 1회. <code>pg_code</code>, <code>tx_date</code> 는 선택.</li>
        </ul>
        <h4>4. 응답</h4>
        <pre>{`201 {"notification_id":"ERP-20261203-0001","record_id":812,"requests":2,"completed":2,"failed":0,"amount":27500}
200 {"duplicate":true, ...}   // 이미 처리된 통보
400 {"error":"..."}            // 형식 오류
401 {"error":"API 키가 없거나 올바르지 않습니다."}`}</pre>
        <p>카드 미발급·한도 부족 등으로 충전하지 못한 건도 통보는 <b>접수</b>되고, 충전 요청이 <b>실패</b>로 남아 관리자가 재시도할 수 있습니다.</p>
        <h4>curl 예시</h4>
        <pre>{curl}</pre>
      </div>
    </Modal>
  );
}
