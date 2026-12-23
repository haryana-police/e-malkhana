import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { User } from '../types';

interface Props {
  onLogin: (user: User) => void;
}

interface Sample {
  id: string;
  name: string;
  rank: string;
  initials: string;
}

// Demo accounts shown on the login screen for quick one-click sign-in.
// All three share a single demo password (set on the server seed in
// server/store.js) so the /api/login endpoint has something real to
// validate.  The hint below the password field shows it for the demo;
// production deployments must override per-user via the MM_USERS env var
// or by editing server/data/db.json after first run.
const SAMPLE_IDS: Sample[] = [
  { id: '5I4LHG',    name: 'REKHA',           rank: 'SHO · PS Chandnibagh',                        initials: 'RK' },
  { id: '3F4L11',    name: 'BIJENDER SINGH',  rank: 'MM · PS Chandnibagh',                         initials: 'BS' },
  { id: 'EFAYF2',    name: 'AJAY KUMAR',      rank: 'SHO · PS Cyber Crime Police Station Panipat', initials: 'AK' },
  { id: 'HHBHJ9',    name: 'ROBIN NAIN',      rank: 'SHO · PS Industrial Sector 29 Panipat',       initials: 'RN' },
  { id: 'AH0BSF',    name: 'VINOD KUMAR',     rank: 'MM · PS Industrial Sector 29 Panipat',        initials: 'VK' },
  { id: 'DEV-ADMIN', name: 'Developer Admin', rank: 'DEV · Demo Data Sandbox (All Demo)',          initials: 'DA' },
];

const DEMO_PASSWORD = '1234';

export function Login({ onLogin }: Props) {
  const [loginId, setLoginId]   = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy]         = useState(false);
  const [busyId, setBusyId]     = useState<string | null>(null);
  const [msg, setMsg]           = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  // How this deployment authenticates. A real station runs HRMS-only (MM + SHO
  // with UPC + PIN), so the demo tiles must disappear instead of failing.
  const [localLogin, setLocalLogin] = useState(true);
  const [pinHint, setPinHint]       = useState('4-digit departmental PIN (default 1234)');
  const [scopeLabel, setScopeLabel] = useState('Panipat');

  useEffect(() => {
    api.loginConfig()
      .then(c => {
        setLocalLogin(c.localLoginEnabled !== false);
        if (c.pinHint) setPinHint(c.pinHint);
        if (c.scopeLabel) setScopeLabel(c.scopeLabel);
      })
      .catch(() => { /* keep defaults */ });
  }, []);

  function pickSample(s: Sample) {
    setLoginId(s.id);
    setPassword(DEMO_PASSWORD);
    setMsg(null);
  }

  async function doLogin(id: string, pw: string, via: 'form' | 'quick') {
    setBusy(true);
    if (via === 'quick') setBusyId(id);
    setMsg(null);
    try {
      const r = await api.login(id, pw);
      setMsg({ kind: 'ok', text: `Welcome, ${r.user.name}.` });
      onLogin(r.user);
    } catch (e) {
      const err = e as ApiError;
      const detail = (err.body && err.body.error) || err.message;
      const hint = (err.body && err.body.hint) || '';
      const suggestions: string[] = (err.body && Array.isArray(err.body.suggestions)) ? err.body.suggestions : [];
      setMsg({
        kind: 'error',
        text: `${detail}${hint ? ` ${hint}` : ''}${suggestions.length ? ` — known IDs: ${suggestions.join(', ')}` : ''}`,
      });
    } finally {
      setBusy(false);
      setBusyId(null);
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    doLogin(loginId.trim(), password, 'form');
  }

  return (
    <div className="login-shell">
      <div className="login-card">
        <div className="login-emblem">HP</div>
        <div className="login-eyebrow">Haryana Police · Digital Records</div>
        <h1 className="login-title">e-Malkhana</h1>
        <div className="login-sub">Malkhana Moharrir (MM) &amp; SHO sign-in</div>

        {localLogin && (
          <>
            {/* =============== QUICK LOGIN (development only) =============== */}
            <div className="login-quick-header">⚡ Quick Login — Chandnibagh · Cyber · Sec-29 · Dev Admin</div>
            <div className="login-quick">
              {SAMPLE_IDS.map(s => (
                <button
                  type="button"
                  key={s.id}
                  className="login-quick-btn"
                  disabled={busy}
                  onClick={() => doLogin(s.id, DEMO_PASSWORD, 'quick')}
                >
                  <div className="login-quick-avatar">{s.initials}</div>
                  <div className="login-quick-body">
                    <div className="login-quick-id">{s.id}</div>
                    <div className="login-quick-name">{s.name}</div>
                    <div className="login-quick-rank">{s.rank}</div>
                  </div>
                  <div className="login-quick-arrow">
                    {busyId === s.id ? '…' : '→'}
                  </div>
                </button>
              ))}
            </div>

            <div className="login-divider">— or sign in manually —</div>
          </>
        )}

        {/* =============== MANUAL LOGIN (HRMS officer) =============== */}
        <form onSubmit={submit}>
          <div className="form-grid">
            <label className="full">
              UPC / Belt No.
              <input
                value={loginId}
                onChange={e => setLoginId(e.target.value.toUpperCase())}
                placeholder="e.g. 7G161W"
                autoFocus
                required
                autoComplete="username"
              />
            </label>
            <label className="full">
              PIN
              <input
                type="password"
                inputMode="numeric"
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="1234"
                autoComplete="current-password"
              />
              <div className="login-pw-hint">
                {pinHint}. Only the <b>Malkhana Moharrir (MM)</b> and <b>SHO</b> of{' '}
                <b>{scopeLabel} district</b> may sign in — the officer is verified live against HRMS.
              </div>
            </label>
          </div>

          {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}

          <div className="form-actions">
            <button type="submit" className="btn" disabled={busy || !loginId.trim()}>
              {busy ? 'Signing in…' : 'Sign in →'}
            </button>
          </div>
        </form>

        {/* =============== ACCOUNTS TABLE (development only) =============== */}
        {localLogin && (
          <>
            <div className="login-creds-header">Demo accounts (one-click sign-in above, or copy ID below)</div>
            <table className="login-creds">
              <thead>
                <tr><th>Login ID</th><th>Officer</th><th></th></tr>
              </thead>
              <tbody>
                {SAMPLE_IDS.map(s => (
                  <tr key={s.id}>
                    <td><b>{s.id}</b></td>
                    <td>{s.name}</td>
                    <td>
                      <button
                        type="button"
                        className="btn ghost xsmall"
                        onClick={() => pickSample(s)}
                        title="Copy this ID into the sign-in form"
                      >fill</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}

        <div className="login-foot">
          Officers from HRMS &nbsp;·&nbsp; FIR / GD registers from CMS &nbsp;·&nbsp; {new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
        </div>
      </div>
    </div>
  );
}
