import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import type { User } from '../types';

interface Props {
  onLogin: (user: User, rememberMe?: boolean) => void;
  sessionExpired?: boolean;
}

type DistrictKey = 'Test' | 'Panipat';

interface Sample {
  id: string;
  name: string;
  role: string;
  district: DistrictKey;
  station: string;
  initials: string;
}

// Demo accounts shown on the right-side "Officer Login by District" panel.
const SAMPLE_IDS: Sample[] = [
  { id: 'TEST-SHO-01', name: 'Test SHO 1',      role: 'SHO', district: 'Test',    station: 'Test Police Station 1',                 initials: 'S1' },
  { id: 'TEST-MM-01',  name: 'Test MM 1',       role: 'MM',  district: 'Test',    station: 'Test Police Station 1',                 initials: 'M1' },
  { id: 'TEST-SHO-02', name: 'Test SHO 2',      role: 'SHO', district: 'Test',    station: 'Test Police Station 2',                 initials: 'S2' },
  { id: 'TEST-MM-02',  name: 'Test MM 2',       role: 'MM',  district: 'Test',    station: 'Test Police Station 2',                 initials: 'M2' },
  { id: 'DEV-ADMIN',   name: 'Developer Admin', role: 'DEV', district: 'Test',    station: 'Demo Data Sandbox (All Demo)',          initials: 'DA' },
  { id: '5I4LHG',      name: 'REKHA',           role: 'SHO', district: 'Panipat', station: 'PS Chandnibagh',                        initials: 'RK' },
  { id: '3F4L11',      name: 'BIJENDER SINGH',  role: 'MM',  district: 'Panipat', station: 'PS Chandnibagh',                        initials: 'BS' },
  { id: 'EFAYF2',      name: 'AJAY KUMAR',      role: 'SHO', district: 'Panipat', station: 'PS Cyber Crime Police Station Panipat', initials: 'AK' },
  { id: 'HHBHJ9',      name: 'ROBIN NAIN',      role: 'SHO', district: 'Panipat', station: 'PS Industrial Sector 29 Panipat',       initials: 'RN' },
  { id: 'AH0BSF',      name: 'VINOD KUMAR',     role: 'MM',  district: 'Panipat', station: 'PS Industrial Sector 29 Panipat',       initials: 'VK' },
];

const DISTRICTS: DistrictKey[] = ['Test', 'Panipat'];

const DEMO_PASSWORD = '1234';

export function Login({ onLogin, sessionExpired = false }: Props) {
  const [mode, setMode]           = useState<'otp' | 'pin'>('otp');
  const [rememberMe, setRememberMe] = useState(true);
  const [loginId, setLoginId]     = useState('');
  const [password, setPassword]   = useState('');
  const [showPw, setShowPw]       = useState(false);

  // Mobile / UPC OTP state
  const [otpIdent, setOtpIdent]       = useState('');
  const [otpCode, setOtpCode]         = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [otpMeta, setOtpMeta]         = useState<{
    masked: string; name?: string; station?: string; role?: string; dryRun?: boolean; devOtp?: string; ttl?: number;
  } | null>(null);
  const [resendLeft, setResendLeft]   = useState(0);

  const [busy, setBusy]           = useState(false);
  const [busyId, setBusyId]       = useState<string | null>(null);
  const [msg, setMsg]             = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // Right-side 1-Click Login filters
  const [search, setSearch]               = useState('');
  const [districtFilter, setDistrictFilter] = useState<DistrictKey>('Test');

  // Auth config from server (HRMS-only deployments hide the 1-Click panel).
  const [localLogin, setLocalLogin] = useState(true);
  const [pinHint, setPinHint]       = useState('4-digit departmental PIN (default 1234)');
  const [scopeLabel, setScopeLabel] = useState('Panipat');

  // Live HRMS active officers for the Panipat quick-login tab.
  const [liveOfficers, setLiveOfficers] = useState<Sample[] | null>(null);

  useEffect(() => {
    api.loginConfig()
      .then(c => {
        setLocalLogin(c.localLoginEnabled !== false);
        if (c.pinHint) setPinHint(c.pinHint);
        if (c.scopeLabel) setScopeLabel(c.scopeLabel);
      })
      .catch(() => { /* keep defaults */ });
    api.hrmsQuickLogins()
      .then(r => {
        if (r?.ok && Array.isArray(r.officers) && r.officers.length > 0) {
          setLiveOfficers(r.officers.map(o => ({
            id: o.id,
            name: o.name,
            role: o.role,
            district: 'Panipat' as DistrictKey,
            station: o.station,
            initials: o.initials,
          })));
        }
      })
      .catch(() => { /* fallback to static SAMPLE_IDS if HRMS temporarily unreachable */ });
  }, []);

  const isLocalHost = typeof window !== 'undefined'
    && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  const filteredSamples = useMemo(() => {
    const q = search.trim().toLowerCase();
    const pool = districtFilter === 'Panipat' && liveOfficers && liveOfficers.length > 0
      ? liveOfficers
      : SAMPLE_IDS.filter(s => s.district === districtFilter);
    return pool.filter(s => {
      if (s.id === 'DEV-ADMIN' && !isLocalHost) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.role.toLowerCase().includes(q) ||
        s.station.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q)
      );
    });
  }, [search, districtFilter, isLocalHost, liveOfficers]);

  useEffect(() => {
    if (!challengeId || resendLeft <= 0) return;
    const t = setTimeout(() => setResendLeft(v => Math.max(0, v - 1)), 1000);
    return () => clearTimeout(t);
  }, [challengeId, resendLeft]);

  function switchMode(next: 'otp' | 'pin') {
    setMode(next);
    setMsg(null);
    setChallengeId(null);
    setOtpMeta(null);
    setOtpCode('');
    setResendLeft(0);
  }

  async function doLogin(id: string, pw: string, via: 'form' | 'quick') {
    setBusy(true);
    if (via === 'quick') setBusyId(id);
    setMsg(null);
    try {
      const r = await api.login(id, pw);
      setMsg({ kind: 'ok', text: `Welcome, ${r.user.name}.` });
      onLogin(r.user, rememberMe);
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
          ? `Not authorised to login — only MM and SHO of ${scopeLabel} district may sign in.`
          : `${detail}${hint ? ` ${hint}` : ''}`,
      });
    } finally {
      setBusy(false);
      setBusyId(null);
    }
  }

  async function sendOtp(e: React.FormEvent) {
    e.preventDefault();
    const id = otpIdent.trim();
    if (!id) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.startOtpLogin(id);
      setChallengeId(r.challengeId);
      setOtpCode('');
      setResendLeft(30);
      setOtpMeta({
        masked: r.maskedMobile,
        name: r.displayName,
        station: r.station,
        role: r.designation,
        dryRun: r.dryRun,
        devOtp: r.devOtp,
        ttl: r.ttlMinutes,
      });
      setMsg({
        kind: 'ok',
        text: r.dryRun
          ? `OTP generated for ${r.displayName || 'officer'} (${r.maskedMobile}) — local dry-run mode.`
          : `OTP sent to ${r.maskedMobile}. Valid for ${r.ttlMinutes} minutes.`,
      });
    } catch (err) {
      const e2 = err as ApiError;
      const detail = String((e2.body && e2.body.error) || e2.message || '');
      const hint = String((e2.body && e2.body.hint) || '');
      setMsg({ kind: 'error', text: `${detail}${hint ? ` — ${hint}` : ''}` });
    } finally {
      setBusy(false);
    }
  }

  async function resendOtp() {
    const id = otpIdent.trim();
    if (!id || busy || resendLeft > 0) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.startOtpLogin(id);
      setChallengeId(r.challengeId);
      setOtpCode('');
      setResendLeft(30);
      setOtpMeta({
        masked: r.maskedMobile,
        name: r.displayName,
        station: r.station,
        role: r.designation,
        dryRun: r.dryRun,
        devOtp: r.devOtp,
        ttl: r.ttlMinutes,
      });
      setMsg({
        kind: 'ok',
        text: r.dryRun
          ? `New OTP generated for ${r.displayName || 'officer'} (${r.maskedMobile}) — previous OTP invalidated.`
          : `New OTP sent to ${r.maskedMobile}. Previous code is no longer valid.`,
      });
    } catch (err) {
      const e2 = err as ApiError;
      const detail = String((e2.body && e2.body.error) || e2.message || '');
      const hint = String((e2.body && e2.body.hint) || '');
      setMsg({ kind: 'error', text: `${detail}${hint ? ` — ${hint}` : ''}` });
    } finally {
      setBusy(false);
    }
  }

  async function verifyOtp(e: React.FormEvent) {
    e.preventDefault();
    if (!challengeId || otpCode.length !== 6) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.verifyOtpLogin(challengeId, otpCode);
      setMsg({ kind: 'ok', text: `Welcome, ${r.user.name}.` });
      onLogin(r.user, rememberMe);
    } catch (err) {
      const e2 = err as ApiError;
      setMsg({ kind: 'error', text: String((e2.body && e2.body.error) || e2.message || 'OTP verification failed.') });
    } finally {
      setBusy(false);
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    doLogin(loginId.trim(), password, 'form');
  }

  return (
    <div className="login-page">
      <div className="login-portal-stripe" aria-hidden="true" />
      <header className="login-portal-banner">
        <div className="login-portal-inner">
          <div className="login-portal-brand">
            <div className="login-portal-crest-wrap">
              <svg
                className="login-portal-crest"
                viewBox="0 0 64 72"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                aria-hidden="true"
              >
                <path
                  d="M8 10C8 10 22 4 32 4C42 4 56 10 56 10V36C56 54 32 68 32 68C32 68 8 54 8 36V10Z"
                  fill="#b91c1c"
                  stroke="#f0c75e"
                  strokeWidth="2.5"
                />
                <path
                  d="M9 38H55C54 53.2 32 66.8 32 66.8C32 66.8 10 53.2 9 38Z"
                  fill="#314b8e"
                />
                <circle cx="32" cy="35" r="14.5" stroke="#f0c75e" strokeWidth="1.9" fill="none" />
                <path d="M32 13L34.4 18.2H40L35.5 21.4L37.2 26.8L32 23.5L26.8 26.8L28.5 21.4L24 18.2H29.6L32 13Z" fill="#f0c75e" transform="translate(0,-1) scale(0.82) translate(7,3)" />
                <text
                  x="32"
                  y="41.5"
                  textAnchor="middle"
                  fill="#f8fafc"
                  fontSize="11.5"
                  fontWeight="700"
                  fontFamily="Georgia, serif"
                >
                  ह.पु.
                </text>
              </svg>
            </div>
            <div className="login-portal-copy">
              <div className="login-portal-badge">HARYANA POLICE</div>
              <div className="login-portal-title">E-Malkhana Portal</div>
            </div>
          </div>
          <div className="login-portal-meta-wrap">
            <div className="login-portal-meta">
              <span className="login-portal-dot" aria-hidden="true" />
              <span>{scopeLabel} District</span>
            </div>
            <div className="login-portal-meta-sub">HRMS / CMS Connected</div>
          </div>
        </div>
      </header>
      <div className="login-shell">
      <div className={`login-split-card${localLogin ? '' : ' single'}`}>
        {/* LEFT PANE: Ivory Credentials Form */}
        <section className="login-left-pane">
          <div>
            <div className="login-welcome-head">
              <h1 className="login-welcome-title">Officer Sign In</h1>
              <p className="login-welcome-sub">
                {mode === 'otp'
                  ? `Authorized MM & SHO access · ${scopeLabel} District`
                  : `Enter your UPC number and 4-digit PIN · ${scopeLabel} District`}
              </p>
            </div>

            {sessionExpired && (
              <div className="login-session-expired" role="alert">
                <span aria-hidden="true">⏱</span>
                <span><b>Session expired after 7 days.</b> Please sign in again to continue.</span>
              </div>
            )}

            {/* Mode Switcher */}
            <div
              role="tablist"
              aria-label="Sign-in method"
              style={{
                display: 'flex',
                gap: 6,
                background: 'rgba(20, 36, 61, 0.06)',
                padding: 4,
                borderRadius: 10,
                marginBottom: 18,
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'otp'}
                onClick={() => switchMode('otp')}
                style={{
                  flex: 1,
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: 12.5,
                  fontWeight: 600,
                  background: mode === 'otp' ? '#14243d' : 'transparent',
                  color: mode === 'otp' ? '#ffffff' : '#475569',
                  transition: 'all 0.15s ease',
                }}
              >
                Mobile / UPC OTP
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'pin'}
                onClick={() => switchMode('pin')}
                style={{
                  flex: 1,
                  padding: '8px 10px',
                  borderRadius: 7,
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: 12.5,
                  fontWeight: 600,
                  background: mode === 'pin' ? '#14243d' : 'transparent',
                  color: mode === 'pin' ? '#ffffff' : '#475569',
                  transition: 'all 0.15s ease',
                }}
              >
                UPC / PIN
              </button>
            </div>

            {/* OTP STEP 1: Enter Mobile / UPC */}
            {mode === 'otp' && !challengeId && (
              <form onSubmit={sendOtp} className="login-form">
                <label className="login-field">
                  <span className="login-field-label">Registered Mobile Number or UPC</span>
                  <div className="login-input-wrap">
                    <svg className="login-input-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                      <rect x="6" y="2" width="12" height="20" rx="2" />
                      <line x1="12" y1="18" x2="12.01" y2="18" strokeLinecap="round" strokeWidth="2.2" />
                    </svg>
                    <input
                      value={otpIdent}
                      onChange={e => setOtpIdent(e.target.value)}
                      placeholder="10-digit mobile or UPC (e.g. 3F4L11)"
                      autoFocus
                      required
                    />
                  </div>
                </label>

                <div className="login-pw-hint">
                  Only <b>Malkhana Moharrir (MM)</b> and <b>SHO</b> of <b>{scopeLabel} district</b> may sign in.
                </div>

                {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}

                <button
                  type="submit"
                  className="login-submit-btn"
                  disabled={busy || !otpIdent.trim()}
                >
                  {busy ? 'Sending OTP…' : 'Send OTP →'}
                </button>
              </form>
            )}

            {/* OTP STEP 2: Verify 6-digit OTP */}
            {mode === 'otp' && challengeId && (
              <form onSubmit={verifyOtp} className="login-form">
                <div style={{
                  fontSize: 12.5,
                  lineHeight: 1.5,
                  background: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  color: '#1e3a8a',
                  borderRadius: 10,
                  padding: '10px 12px',
                  marginBottom: 4,
                }}>
                  <div><b>{otpMeta?.name}</b> ({otpMeta?.role} · {otpMeta?.station})</div>
                  <div>OTP sent to: <b>{otpMeta?.masked}</b> · Valid {otpMeta?.ttl || 5} min</div>
                  {otpMeta?.dryRun && otpMeta?.devOtp && (
                    <div style={{ marginTop: 4, color: '#92400e', fontWeight: 700 }}>
                      Local dry-run OTP: <code style={{ fontSize: 13 }}>{otpMeta.devOtp}</code>
                    </div>
                  )}
                </div>

                <label className="login-field">
                  <span className="login-field-label">Enter 6-digit OTP</span>
                  <div className="login-input-wrap">
                    <svg className="login-input-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                      <rect x="5" y="11" width="14" height="9" rx="2" />
                      <path d="M8 11V8a4 4 0 018 0v3" strokeLinecap="round" />
                    </svg>
                    <input
                      value={otpCode}
                      onChange={e => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="••••••"
                      inputMode="numeric"
                      autoFocus
                      required
                    />
                  </div>
                </label>

                {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}

                <button
                  type="submit"
                  className="login-submit-btn"
                  disabled={busy || otpCode.length !== 6}
                >
                  {busy ? 'Verifying…' : 'Verify & Sign In →'}
                </button>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6 }}>
                  <button
                    type="button"
                    onClick={() => { setChallengeId(null); setOtpMeta(null); setOtpCode(''); setResendLeft(0); setMsg(null); }}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#475569',
                      fontSize: 12.5,
                      cursor: 'pointer',
                      padding: '4px 0',
                    }}
                  >
                    ← Change Mobile / UPC
                  </button>
                  <button
                    type="button"
                    onClick={resendOtp}
                    disabled={busy || resendLeft > 0}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: resendLeft > 0 ? '#94a3b8' : '#1e40af',
                      fontSize: 12.5,
                      fontWeight: 600,
                      cursor: resendLeft > 0 || busy ? 'not-allowed' : 'pointer',
                      padding: '4px 0',
                    }}
                  >
                    {resendLeft > 0 ? `Resend in ${resendLeft}s` : 'Resend OTP'}
                  </button>
                </div>
              </form>
            )}

            {/* UPC / PIN FORM */}
            {mode === 'pin' && (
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
            )}
          </div>

          <label className={`login-remember-box${rememberMe ? ' on' : ''}`}>
            <input
              type="checkbox"
              checked={rememberMe}
              onChange={e => setRememberMe(e.target.checked)}
            />
            <div>
              <div className="login-remember-title">Keep me signed in for 7 days</div>
              <div className="login-remember-hint">
                {rememberMe
                  ? 'Stays logged in on this device for 7 days.'
                  : 'Logs out automatically when this browser window closes.'}
              </div>
            </div>
          </label>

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
                  <h2>Officer Login by District</h2>
                  <p className="login-quick-sub">Select a district &amp; officer to sign in instantly</p>
                </div>
                <span className="login-oneclick-badge">1-Click Login</span>
              </div>

              <div className="login-quick-box">
                <div className="login-quick-controls">
                  <select
                    className="login-station-select"
                    aria-label="Select district"
                    value={districtFilter}
                    onChange={e => setDistrictFilter(e.target.value as DistrictKey)}
                  >
                    {DISTRICTS.map(d => (
                      <option key={d} value={d}>{d}</option>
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
    </div>
  );
}
