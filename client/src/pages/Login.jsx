import React, { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, IS_DEMO, DEMO_ADMIN, setAutoLogin } from '../api.js';
import { useAuth } from '../App.jsx';

export default function Login() {
  const { setUser } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [form, setForm] = useState({ username: '', password: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { user } = await api.post('/auth/login', form);
      if (IS_DEMO) setAutoLogin(true);
      setUser(user);
      navigate(location.state?.from && location.state.from !== '/login' ? location.state.from : '/stats', { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={submit}>
        <div className="brand brand-lg">
          <span className="brand-mark">F</span>
          <div>
            <strong>Freed Platform</strong>
            <small>관리자 ERP</small>
          </div>
        </div>
        <p className="muted login-desc">관리자 계정으로만 접속할 수 있습니다.</p>
        {IS_DEMO && (
          <div className="demo-note">
            <button type="button" className="btn btn-primary btn-block" disabled={busy} style={{ marginBottom: 8 }}
              onClick={async () => {
                setBusy(true); setError('');
                try {
                  const { user } = await api.post('/auth/login', DEMO_ADMIN);
                  setAutoLogin(true);
                  setUser(user);
                  navigate('/stats', { replace: true });
                } catch (err) { setError(err.message); } finally { setBusy(false); }
              }}>관리자로 바로 접속</button>
            <strong>체험용 데모</strong>
            <span>데모 링크는 열면 자동으로 관리자 접속됩니다. (로그아웃한 창에서는 이 화면이 보입니다)</span>
            <span>관리자 <code>admin</code> / <code>admin1234</code></span>
            <span>일반 사용자 <code>user01</code> / <code>user12345</code> (로그인 거부 확인용)</span>
            <small>데이터는 이 브라우저에만 저장됩니다.</small>
          </div>
        )}
        <label className="field">
          <span className="field-label">아이디</span>
          <input
            autoFocus
            autoComplete="username"
            value={form.username}
            onChange={(e) => setForm({ ...form, username: e.target.value })}
            required
          />
        </label>
        <label className="field">
          <span className="field-label">비밀번호</span>
          <input
            type="password"
            autoComplete="current-password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
            required
          />
        </label>
        {error && <div className="form-error">{error}</div>}
        <button className="btn btn-primary btn-block" disabled={busy}>{busy ? '로그인 중…' : '로그인'}</button>
      </form>
    </div>
  );
}
