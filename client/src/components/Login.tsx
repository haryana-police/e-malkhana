import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import type { User } from '../types';

interface Props {
  onLogin: (user: User) => void;
}

interface Sample {
  id: string;
  name: string;
  role: string;
  station: string;
  initials: string;
}

// Demo accounts shown on the right-side "1-Click Login" panel for local dev.
const SAMPLE_IDS: Sample[] = [
  { id: '5I4LHG',    name: 'REKHA',           role: 'SHO', station: 'PS Chandnibagh',                        initials: 'RK' },
  { id: '3F4L11',    name: 'BIJENDER SINGH',  role: 'MM',  station: 'PS Chandnibagh',                        initials: 'BS' },
  { id: 'EFAYF2',    name: 'AJAY KUMAR',      role: 'SHO', station: 'PS Cyber Crime Police Station Panipat', initials: 'AK' },
  { id: 'HHBHJ9',    name: 'ROBIN NAIN',      role: 'SHO', station: 'PS Industrial Sector 29 Panipat',       initials: 'RN' },
  { id: 'AH0BSF',    name: 'VINOD KUMAR',     role: 'MM',  station: 'PS Industrial Sector 29 Panipat',       initials: 'VK' },
  { id: 'DEV-ADMIN', name: 'Developer Admin', role: 'DEV', station: 'Demo Data Sandbox (All Demo)',          initials: 'DA' },
];

const DEMO_PASSWORD = '1234';

export function Login({ onLogin }: Props) {
  const [loginId, setLoginId]     = useState('');
  const [password, setPassword]   = useState('');
  const [showPw, setShowPw]       = useState(false);
  const [busy, setBusy]           = useState(false);
  const [busyId, setBusyId]       = useState<string | null>(null);
  const [msg, setMsg]             = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // Right-side 1-Click Login filters
  const [search, setSearch]       = useState('');
  const [stationFilter, setStationFilter] = useState('ALL');

  // Auth config from server (HRMS-only deployments hide the 1-Click panel).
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

  const stations = useMemo(() => {
    return Array.from(new Set(SAMPLE_IDS.map(s => s.station)));
  }, []);

  const filteredSamples = useMemo(() => {
    const q = search.trim().toLowerCase();
    return SAMPLE_IDS.filter(s => {
      if (stationFilter !== 'ALL' && s.station !== stationFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.role.toLowerCase().includes(q) ||
        s.station.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q)
      );
    });
  }, [search, stationFilter]);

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
      const detail = String((err.body && err.body.error) || err.message || '');
      const hint = String((err.body && err.body.hint) || '');
      const isRoleBlocked =
        err.status === 403 ||
        /only the malkhana moharrir|not authori[sz]ed|only mm and sho/i.test(detail);
      setMsg({
        kind: 'error',
        text: isRoleBlocked
          ? 'Only MM and SHO are authorised to login/access e-Malkhana.'
          : `${detail}${hint ? ` ${hint}` : ''}`,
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
      <div className={`login-split-card${localLogin ? '' : ' single'}`}>
        {/* LEFT PANE: Ivory Credentials Form */}
        <section className="login-left-pane">
          <div>
            <div className="login-brand-inline">
              <div className="login-brand-badge">HP</div>
              <div>
                <div className="login-brand-name">e-Malkhana</div>
                <div className="login-brand-caption">Haryana Police · Digital Records</div>
              </div>
            </div>

            <h1 className="login-welcome-title">Welcome back</h1>
            <p className="login-welcome-sub">
              Enter your UPC number and 4-digit PIN to access your station malkhana.
            </p>

            <form onSubmit={submit} className="login-form">
              <label className="login-field">
                <span className="login-field-label">Permanent Police Number (UPC)</span>
                <div className="login-input-wrap">
                  <svg className="login-input-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <circle cx="12" cy="8" r="4" />
                    <path d="M4 20c0-3.8 3.6-6.5 8-6.5s8 2.7 8 6.5" strokeLinecap="round" />
                  </svg>
                  <input
                    value={loginId}
                    onChange={e => setLoginId(e.target.value.toUpperCase())}
                    placeholder="e.g. 5I4LHG"
                    autoFocus
                    required
                    autoComplete="username"
                  />
                </div>
              </label>

              <label className="login-field">
                <span className="login-field-label">Security PIN / Password</span>
                <div className="login-input-wrap">
                  <svg className="login-input-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <rect x="5" y="11" width="14" height="9" rx="2" />
                    <path d="M8 11V8a4 4 0 018 0v3" strokeLinecap="round" />
                  </svg>
                  <input
                    type={showPw ? 'text' : 'password'}
                    inputMode="numeric"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="••••"
                    autoComplete="current-password"
                  />
                  <button
                    type="button"
                    className="login-pw-toggle"
                    onClick={() => setShowPw(v => !v)}
                    aria-label={showPw ? 'Hide PIN' : 'Show PIN'}
                    title={showPw ? 'Hide PIN' : 'Show PIN'}
                  >
                    {showPw ? (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                        <path d="M3 3l18 18" strokeLinecap="round" />
                        <path d="M10.6 10.6a2 2 0 002.8 2.8" />
                        <path d="M9.9 5.2A10.7 10.7 0 0112 5c6.5 0 10 7 10 7a17.6 17.6 0 01-3.2 4.3" strokeLinecap="round" />
                        <path d="M6.6 6.6A17.7 17.7 0 002 12s3.5 7 10 7a10.4 10.4 0 004.2-.9" strokeLinecap="round" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                    )}
                  </button>
                </div>
              </label>

              <div className="login-pw-hint">
                {pinHint}. Only <b>Malkhana Moharrir (MM)</b> and <b>SHO</b> of <b>{scopeLabel} district</b> may sign in.
              </div>

              {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}

              <button
                type="submit"
                className="login-submit-btn"
                disabled={busy || !loginId.trim()}
              >
                {busy && !busyId ? 'Signing in…' : 'Sign In to e-Malkhana →'}
              </button>
            </form>
          </div>

          <div className="login-panel-foot">
            <span>Security: RESTRICTED</span>
            <span>HRMS / CMS Integrated</span>
          </div>
        </section>

        {/* RIGHT PANE: Deep Emerald Quick Station Access */}
        {localLogin && (
          <section className="login-right-pane">
            <div>
              <div className="login-quick-top">
                <div>
                  <h2>Quick Station Access</h2>
                  <p className="login-quick-sub">Select an officer to sign in instantly</p>
                </div>
                <span className="login-oneclick-badge">1-Click</span>
              </div>

              <div className="login-quick-box">
                <div className="login-quick-controls">
                  <select
                    className="login-station-select"
                    value={stationFilter}
                    onChange={e => setStationFilter(e.target.value)}
                    aria-label="Filter by police station"
                  >
                    <option value="ALL">All police stations</option>
                    {stations.map(st => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                  </select>
                  <input
                    type="search"
                    className="login-quick-search"
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    placeholder="Search officer or role..."
                    aria-label="Search officer or role"
                  />
                </div>

                {/* Scrollable list with HIDDEN scrollbar */}
                <div className="login-officer-list">
                  {filteredSamples.map(s => (
                    <button
                      type="button"
                      key={s.id}
                      className="login-officer-card"
                      disabled={busy}
                      onClick={() => doLogin(s.id, DEMO_PASSWORD, 'quick')}
                    >
                      <div className="login-officer-avatar">{s.initials}</div>
                      <div className="login-officer-info">
                        <div className="login-officer-name-row">
                          <span className="login-officer-name">{s.name}</span>
                          <span className={`login-role-pill ${s.role === 'SHO' ? 'sho' : s.role === 'DEV' ? 'dev' : 'mm'}`}>
                            {s.role}
                          </span>
                        </div>
                        <div className="login-officer-meta">
                          {s.station} · {s.id}
                        </div>
                      </div>
                      <span className="login-officer-arrow" aria-hidden="true">
                        {busyId === s.id ? '…' : '→'}
                      </span>
                    </button>
                  ))}
                  {filteredSamples.length === 0 && (
                    <div className="login-officer-empty">No matching officers found.</div>
                  )}
                </div>
              </div>
            </div>

            <div className="login-right-foot">
              <span>Demo PIN: <code>{DEMO_PASSWORD}</code></span>
              <span>{filteredSamples.length} active officers</span>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
