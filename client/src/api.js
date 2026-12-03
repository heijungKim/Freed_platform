let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

/** GitHub Pages 데모 빌드 여부 (서버 없이 브라우저 안에서 동작) */
export const IS_DEMO = import.meta.env.MODE === 'demo';

/**
 * 데모(GitHub Pages) 전용 자동 관리자 접속.
 * 실제 서버 빌드에서는 항상 false → 로그인 화면 유지 (관리자 전용 보안).
 * 로그아웃하면 그 창(sessionStorage)에서는 자동 접속을 멈춘다.
 */
// import.meta.env.MODE 비교는 빌드 시 상수로 바뀌어, 서버용 빌드에서는 아래 데모 값이 번들에서 제거된다
const NO_AUTO_KEY = import.meta.env.MODE === 'demo' ? 'freed-erp-no-autologin' : '';
export const DEMO_ADMIN = import.meta.env.MODE === 'demo' ? { username: 'admin', password: 'admin1234' } : null;
export const autoLoginEnabled = () => {
  if (import.meta.env.MODE !== 'demo') return false;
  try { return sessionStorage.getItem(NO_AUTO_KEY) !== '1'; } catch { return true; }
};
export const setAutoLogin = (on) => {
  if (import.meta.env.MODE !== 'demo') return;
  try { if (on) sessionStorage.removeItem(NO_AUTO_KEY); else sessionStorage.setItem(NO_AUTO_KEY, '1'); } catch { /* ignore */ }
};

async function send(method, url, body) {
  if (import.meta.env.MODE === 'demo') {
    const { handle } = await import('./demo/server.js');
    const r = await handle(method, `/api${url}`, body);
    return { ok: r.status < 400, status: r.status, data: r.body, headers: r.headers || {} };
  }
  const res = await fetch(`/api${url}`, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  const data = isJson ? await res.json().catch(() => ({})) : await res.text();
  return { ok: res.ok, status: res.status, data, headers: { 'content-disposition': res.headers.get('content-disposition') } };
}

async function request(method, url, body) {
  const r = await send(method, url, body);
  if (!r.ok) {
    if (r.status === 401 && !url.startsWith('/auth/login')) onUnauthorized();
    throw new Error(r.data?.error || `요청 실패 (${r.status})`);
  }
  return r.data;
}

export const api = {
  get: (url, params) => request('GET', params ? `${url}?${qs(params)}` : url),
  post: (url, body = {}) => request('POST', url, body),
  put: (url, body) => request('PUT', url, body),
  del: (url) => request('DELETE', url),
  /** 파일 다운로드 (CSV 등) */
  async download(url, params, fallbackName) {
    const r = await send('GET', `${url}?${qs(params)}`);
    if (!r.ok) {
      if (r.status === 401) onUnauthorized();
      throw new Error(r.data?.error || `다운로드 실패 (${r.status})`);
    }
    const name = /filename="([^"]+)"/.exec(r.headers['content-disposition'] || '')?.[1] || fallbackName;
    const blob = new Blob([r.data], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  },
};

export function qs(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  return p.toString();
}
