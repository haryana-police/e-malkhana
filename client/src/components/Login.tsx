import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import type { User } from '../types';
import hpLogo from '../assets/hp-logo.jpg';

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

const DEV_ADMIN_UPC = String(import.meta.env.VITE_DEV_ADMIN_UPC || 'DEV-ADMIN').trim();
const DEV_ADMIN_PIN = String(import.meta.env.VITE_DEV_ADMIN_PIN || '1234');

// Demo accounts shown on the right-side "Officer Login by District" panel.
const SAMPLE_IDS: Sample[] = [
  { id: 'TEST-SHO-01', name: 'Test SHO 1',      role: 'SHO', district: 'Test',    station: 'Test Police Station 1',                 initials: 'S1' },
  { id: 'TEST-MM-01',  name: 'Test MM 1',       role: 'MM',  district: 'Test',    station: 'Test Police Station 1',                 initials: 'M1' },
  { id: 'TEST-SHO-02', name: 'Test SHO 2',      role: 'SHO', district: 'Test',    station: 'Test Police Station 2',                 initials: 'S2' },
  { id: 'TEST-MM-02',  name: 'Test MM 2',       role: 'MM',  district: 'Test',    station: 'Test Police Station 2',                 initials: 'M2' },
  { id: DEV_ADMIN_UPC, name: 'Developer Admin', role: 'DEV', district: 'Test',    station: 'Demo Data Sandbox (All Demo)',          initials: 'DA' },
  { id: '5I4LHG',      name: 'REKHA',           role: 'SHO', district: 'Panipat', station: 'PS Chandnibagh',                        initials: 'RK' },
  { id: '3F4L11',      name: 'BIJENDER SINGH',  role: 'MM',  district: 'Panipat', station: 'PS Chandnibagh',                        initials: 'BS' },
  { id: 'EFAYF2',      name: 'AJAY KUMAR',      role: 'SHO', district: 'Panipat', station: 'PS Cyber Crime Police Station Panipat', initials: 'AK' },
  { id: 'HHBHJ9',      name: 'ROBIN NAIN',      role: 'SHO', district: 'Panipat', station: 'PS Industrial Sector 29 Panipat',       initials: 'RN' },
  { id: 'AH0BSF',      name: 'VINOD KUMAR',     role: 'MM',  district: 'Panipat', station: 'PS Industrial Sector 29 Panipat',       initials: 'VK' },
];

const DISTRICTS: DistrictKey[] = ['Panipat', 'Test'];

const DEMO_PASSWORD = '1234';

export function Login({ onLogin, sessionExpired = false }: Props) {
  const [mode, setMode]           = useState<'otp' | 'pin' | 'forgot'>('otp');
  const [rememberMe, setRememberMe] = useState(true);
  const [loginId, setLoginId]     = useState('');
  const [password, setPassword]   = useState('');
  const [showPw, setShowPw]       = useState(false);

  // Forgot Password (SHO & MM via HRMS OTP) state
  const [fpIdent, setFpIdent]           = useState('');
  const [fpChallengeId, setFpChallengeId] = useState<string | null>(null);
  const [fpMeta, setFpMeta]             = useState<{
    masked: string; name?: string; station?: string; role?: string; upc?: string; dryRun?: boolean; devOtp?: string; ttl?: number;
  } | null>(null);
  const [fpCode, setFpCode]             = useState('');
  const [fpNewPw, setFpNewPw]           = useState('');
  const [fpConfirmPw, setFpConfirmPw]   = useState('');
  const [fpDone, setFpDone]             = useState(false);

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
  const [districtFilter, setDistrictFilter] = useState<DistrictKey>('Panipat');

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
    const tokens = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const pool = districtFilter === 'Panipat' && liveOfficers && liveOfficers.length > 0
      ? liveOfficers
      : SAMPLE_IDS.filter(s => s.district === districtFilter);
    return pool.filter(s => {
      if ((s.id === 'DEV-ADMIN' || s.role === 'DEV') && !isLocalHost) return false;
      if (tokens.length === 0) return true;
      const haystack = `${s.name} ${s.role} ${s.station} ${s.district} ${s.id}`.toLowerCase();
      return tokens.every(tok => haystack.includes(tok));
    });
  }, [search, districtFilter, isLocalHost, liveOfficers]);

  useEffect(() => {
    if (!challengeId || resendLeft <= 0) return;
    const t = setTimeout(() => setResendLeft(v => Math.max(0, v - 1)), 1000);
    return () => clearTimeout(t);
  }, [challengeId, resendLeft]);

  function switchMode(next: 'otp' | 'pin' | 'forgot') {
    setMode(next);
    setMsg(null);
    setChallengeId(null);
    setOtpMeta(null);
    setOtpCode('');
    setResendLeft(0);
    if (next !== 'forgot') {
      setFpChallengeId(null);
      setFpMeta(null);
      setFpCode('');
      setFpNewPw('');
      setFpConfirmPw('');
      setFpDone(false);
    }
  }

  async function startForgot(e: React.FormEvent) {
    e.preventDefault();
    const id = fpIdent.trim();
    if (!id) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.startForgotPassword(id);
      setFpChallengeId(r.challengeId);
      setFpCode('');
      setFpNewPw('');
      setFpConfirmPw('');
      setFpDone(false);
      setFpMeta({
        masked: r.maskedMobile,
        name: r.displayName,
        station: r.station,
        role: r.role || r.designation,
        upc: r.upc,
        dryRun: r.dryRun,
        devOtp: r.devOtp,
        ttl: r.ttlMinutes,
      });
      setMsg({
        kind: 'ok',
        text: r.dryRun
          ? `Reset OTP generated for ${r.displayName || 'officer'} (${r.maskedMobile}) — local dry-run mode.`
          : `Reset OTP sent to ${r.maskedMobile}. Valid for ${r.ttlMinutes} minutes.`,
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

  async function finishForgot(e: React.FormEvent) {
    e.preventDefault();
    if (!fpChallengeId || fpCode.length !== 6) return;
    const nw = fpNewPw.trim();
    if (nw.length < 6) {
      setMsg({ kind: 'error', text: 'New password must be at least 6 characters long.' });
      return;
    }
    if (fpMeta?.upc && nw.toLowerCase() === fpMeta.upc.toLowerCase()) {
      setMsg({ kind: 'error', text: 'Your new password cannot be your own UPC.' });
      return;
    }
    if (nw !== fpConfirmPw.trim()) {
      setMsg({ kind: 'error', text: 'New password and Confirm password do not match.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.verifyForgotPassword(fpChallengeId, fpCode, nw);
      setFpDone(true);
      if (r.user?.upc || r.user?.id) setLoginId(r.user.upc || r.user.id);
      setPassword('');
      setMsg({ kind: 'ok', text: r.message || 'Password updated successfully.' });
    } catch (err) {
      const e2 = err as ApiError;
      setMsg({ kind: 'error', text: String((e2.body && e2.body.error) || e2.message || 'Could not reset password.') });
    } finally {
      setBusy(false);
    }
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
    <div className="login-v5-page">
      <div className="login-v5-outer">
        {/* Top Centered Insignia Pill (matching smart-CMS header) */}
        <header className="login-v5-brand">
          <div className="login-v5-brand-pill">
            <img src={hpLogo} alt="Haryana Police Emblem" className="login-v5-logo" />
            <div className="login-v5-brand-copy">
              <div className="login-v5-org">Haryana Police</div>
              <div className="login-v5-title">e-Malkhana</div>
            </div>
          </div>
          <div className="login-v5-brand-sub">Digital Case Property Register</div>
        </header>

        {/* Two Separate Floating White Cards (zero page scroll) */}
        <div className={`login-v5-shell${localLogin ? '' : ' single'}`}>
          {/* LEFT CARD: Police Personnel Login */}
          <section className="login-v5-card login-v5-card-form">
            <div className="login-v5-form-top">
              <div className="login-v5-card-head">
                <div className="login-v5-title-row">
                  <span aria-hidden="true">🛡️</span>
                  <h2>Police Personnel Login</h2>
                </div>
                <p>Sign in with your assigned Mobile/OTP or UPC and PIN.</p>
              </div>

              {sessionExpired && (
                <div className="login-session-expired" role="alert" style={{ marginBottom: 10 }}>
                  <span aria-hidden="true">⏱</span>
                  <span><b>Session expired after 7 days.</b> Please sign in again to continue.</span>
                </div>
              )}

              <div className="login-v5-tabs" role="tablist" aria-label="Sign-in method">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'otp'}
                  onClick={() => switchMode('otp')}
                >
                  Mobile / OTP
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'pin'}
                  onClick={() => switchMode('pin')}
                >
                  UPC / PIN
                </button>
              </div>

              {/* OTP STEP 1 */}
              {mode === 'otp' && !challengeId && (
                <form onSubmit={sendOtp} className="login-v5-form">
                  <label className="login-v5-lbl" htmlFor="login-otp-ident">Registered Mobile or UPC</label>
                  <input
                    id="login-otp-ident"
                    type="text"
                    className="login-v5-input mono"
                    value={otpIdent}
                    onChange={e => setOtpIdent(e.target.value)}
                    placeholder="10-digit mobile or UPC (e.g. 3F4L11)"
                    autoFocus
                    required
                  />
                  <label className="login-v5-remember">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={e => setRememberMe(e.target.checked)}
                    />
                    <span>Keep me signed in for 7 days</span>
                  </label>
                  <p className="login-v5-note">
                    Only <b>MM</b> and <b>SHO</b> of <b>{scopeLabel} district</b> may sign in.
                  </p>
                  {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}
                  <button
                    type="submit"
                    className="login-v5-go"
                    disabled={busy || !otpIdent.trim()}
                  >
                    {busy ? 'Sending OTP…' : 'Send OTP →'}
                  </button>
                </form>
              )}

              {/* OTP STEP 2 */}
              {mode === 'otp' && challengeId && (
                <form onSubmit={verifyOtp} className="login-v5-form">
                  <div className="login-v5-otp-box">
                    <div><b>{otpMeta?.name}</b> ({otpMeta?.role} · {otpMeta?.station})</div>
                    <div>OTP sent to: <b>{otpMeta?.masked}</b> · Valid {otpMeta?.ttl || 5} min</div>
                    {otpMeta?.dryRun && otpMeta?.devOtp && (
                      <div className="login-v5-devotp">
                        Local dry-run OTP: <code>{otpMeta.devOtp}</code>
                      </div>
                    )}
                  </div>
                  <label className="login-v5-lbl" htmlFor="login-otp-code">Enter 6-digit OTP</label>
                  <input
                    id="login-otp-code"
                    type="text"
                    className="login-v5-input mono"
                    value={otpCode}
                    onChange={e => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••••"
                    inputMode="numeric"
                    autoFocus
                    required
                  />
                  {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}
                  <button
                    type="submit"
                    className="login-v5-go"
                    disabled={busy || otpCode.length !== 6}
                  >
                    {busy ? 'Verifying…' : 'Verify & Sign In →'}
                  </button>
                  <div className="login-v5-otp-links">
                    <button
                      type="button"
                      onClick={() => { setChallengeId(null); setOtpMeta(null); setOtpCode(''); setResendLeft(0); setMsg(null); }}
                    >
                      ← Change Mobile / UPC
                    </button>
                    <button
                      type="button"
                      className="resend"
                      onClick={resendOtp}
                      disabled={busy || resendLeft > 0}
                    >
                      {resendLeft > 0 ? `Resend in ${resendLeft}s` : 'Resend OTP'}
                    </button>
                  </div>
                </form>
              )}

              {/* UPC / PIN FORM */}
              {mode === 'pin' && (
                <form onSubmit={submit} className="login-v5-form">
                  <label className="login-v5-lbl" htmlFor="login-upc-id">Permanent Police Number (UPC)</label>
                  <input
                    id="login-upc-id"
                    type="text"
                    className="login-v5-input mono"
                    value={loginId}
                    onChange={e => setLoginId(e.target.value.toUpperCase())}
                    placeholder="e.g. 5I4LHG"
                    autoFocus
                    required
                    autoComplete="username"
                  />
                  <label className="login-v5-lbl" htmlFor="login-pin-input">Password / Security PIN</label>
                  <div className="login-v5-pw-wrap">
                    <input
                      id="login-pin-input"
                      type={showPw ? 'text' : 'password'}
                      className="login-v5-input mono"
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      placeholder="Enter password or PIN"
                      autoComplete="current-password"
                    />
                    <button
                      type="button"
                      className="login-v5-pw-btn"
                      onClick={() => setShowPw(v => !v)}
                      aria-label={showPw ? 'Hide password' : 'Show password'}
                    >
                      {showPw ? 'Hide' : 'Show'}
                    </button>
                  </div>
                  <div className="login-v5-remember-row">
                    <label className="login-v5-remember" style={{ margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={rememberMe}
                        onChange={e => setRememberMe(e.target.checked)}
                      />
                      <span>Keep me signed in for 7 days</span>
                    </label>
                    <button
                      type="button"
                      className="login-v5-forgot-link"
                      onClick={() => {
                        setFpIdent(loginId.trim());
                        switchMode('forgot');
                      }}
                    >
                      Forgot Password?
                    </button>
                  </div>
                  <p className="login-v5-note">
                    {pinHint}. Only <b>MM</b> and <b>SHO</b> of <b>{scopeLabel} district</b> may sign in.
                  </p>
                  {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}
                  <button
                    type="submit"
                    className="login-v5-go"
                    disabled={busy || !loginId.trim()}
                  >
                    {busy && !busyId ? 'Signing in…' : 'Sign In to e-Malkhana'}
                  </button>
                </form>
              )}

              {/* FORGOT PASSWORD FLOW (SHO & MM ONLY) */}
              {mode === 'forgot' && !fpChallengeId && (
                <form onSubmit={startForgot} className="login-v5-form">
                  <p className="login-v5-note" style={{ marginTop: 0 }}>
                    <b>Reset Password</b> — Apna UPC ya HRMS mobile number daalo. Sirf active <b>SHO</b> aur <b>MM</b> ({scopeLabel}) ko OTP bheja jayega.
                  </p>
                  <label className="login-v5-lbl" htmlFor="fp-ident">UPC or Registered Mobile</label>
                  <input
                    id="fp-ident"
                    type="text"
                    className="login-v5-input mono"
                    value={fpIdent}
                    onChange={e => setFpIdent(e.target.value)}
                    placeholder="10-digit mobile or UPC (e.g. 3F4L11)"
                    autoFocus
                    required
                  />
                  {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}
                  <button
                    type="submit"
                    className="login-v5-go"
                    disabled={busy || !fpIdent.trim()}
                  >
                    {busy ? 'Sending OTP…' : 'Send Reset OTP →'}
                  </button>
                  <div className="login-v5-otp-links">
                    <button type="button" onClick={() => switchMode('pin')}>← Back to Sign In</button>
                  </div>
                </form>
              )}

              {mode === 'forgot' && fpChallengeId && !fpDone && (
                <form onSubmit={finishForgot} className="login-v5-form">
                  <div className="login-v5-otp-box">
                    <div><b>{fpMeta?.name}</b> ({fpMeta?.role} · {fpMeta?.station})</div>
                    <div>OTP sent to: <b>{fpMeta?.masked}</b> · Valid {fpMeta?.ttl || 5} min</div>
                    {fpMeta?.dryRun && fpMeta?.devOtp && (
                      <div className="login-v5-devotp">
                        Local dry-run OTP: <code>{fpMeta.devOtp}</code>
                      </div>
                    )}
                  </div>
                  <label className="login-v5-lbl" htmlFor="fp-otp">6-Digit OTP</label>
                  <input
                    id="fp-otp"
                    type="text"
                    className="login-v5-input mono"
                    value={fpCode}
                    onChange={e => setFpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••••"
                    inputMode="numeric"
                    autoFocus
                    required
                  />
                  <label className="login-v5-lbl" htmlFor="fp-new-pw">New Password (min 6 chars)</label>
                  <input
                    id="fp-new-pw"
                    type={showPw ? 'text' : 'password'}
                    className="login-v5-input"
                    value={fpNewPw}
                    onChange={e => setFpNewPw(e.target.value)}
                    placeholder="Enter new password"
                    autoComplete="new-password"
                    required
                  />
                  <label className="login-v5-lbl" htmlFor="fp-confirm-pw">Confirm New Password</label>
                  <input
                    id="fp-confirm-pw"
                    type={showPw ? 'text' : 'password'}
                    className="login-v5-input"
                    value={fpConfirmPw}
                    onChange={e => setFpConfirmPw(e.target.value)}
                    placeholder="Re-enter new password"
                    autoComplete="new-password"
                    required
                  />
                  {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}
                  <button
                    type="submit"
                    className="login-v5-go"
                    disabled={busy || fpCode.length !== 6 || fpNewPw.trim().length < 6}
                  >
                    {busy ? 'Updating…' : 'Verify & Set Password'}
                  </button>
                  <div className="login-v5-otp-links">
                    <button type="button" onClick={() => { setFpChallengeId(null); setFpMeta(null); setMsg(null); }}>
                      ← Change UPC / Mobile
                    </button>
                    <button type="button" onClick={() => setShowPw(v => !v)}>
                      {showPw ? 'Hide passwords' : 'Show passwords'}
                    </button>
                  </div>
                </form>
              )}

              {mode === 'forgot' && fpDone && (
                <div className="login-v5-form">
                  {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}
                  <div className="login-v5-otp-box">
                    <div><b>Password Updated</b></div>
                    <div>Purane active sessions revoke ho gaye hain. Ab naye password se login karein.</div>
                  </div>
                  <button
                    type="button"
                    className="login-v5-go"
                    onClick={() => switchMode('pin')}
                  >
                    Back to Sign In →
                  </button>
                </div>
              )}
            </div>

            <div className="login-v5-card-foot">
              <span>Security: RESTRICTED</span>
              <span>Haryana Police · Official Portal</span>
            </div>
          </section>

          {/* RIGHT CARD: Officer Login by District */}
          {localLogin && (
            <section className="login-v5-card login-v5-card-demo">
              <div className="login-v5-demo-top">
                <div className="login-v5-demo-head">
                  <h2>Officer Login by District</h2>
                  <span className="login-v5-oneclick">1-Click Login</span>
                </div>
                <div className="login-v5-controls">
                  <select
                    aria-label="District"
                    className="login-v5-input"
                    value={districtFilter}
                    onChange={e => setDistrictFilter(e.target.value as DistrictKey)}
                  >
                    {DISTRICTS.map(d => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="login-v5-input"
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    placeholder="Search officer or station…"
                    aria-label="Search officer or station"
                  />
                </div>
              </div>

              <div className="login-v5-list">
                {filteredSamples.map(s => (
                  <button
                    type="button"
                    key={s.id}
                    className="login-v5-off"
                    disabled={busy}
                    onClick={() => doLogin(s.id, s.role === 'DEV' ? DEV_ADMIN_PIN : DEMO_PASSWORD, 'quick')}
                  >
                    <span className="login-v5-ava">{s.initials}</span>
                    <span className="login-v5-off-info">
                      <b>{s.name}</b>{' '}
                      <em className={s.role === 'MM' ? 'mm' : ''}>{s.role}</em>
                      <small>{s.station} · {s.id}</small>
                    </span>
                    <span className="login-v5-arr" aria-hidden="true">
                      {busyId === s.id ? '…' : '→'}
                    </span>
                  </button>
                ))}
                {filteredSamples.length === 0 && (
                  <div className="login-v5-empty">No matching officers found.</div>
                )}
              </div>
            </section>
          )}
        </div>

        <p className="login-v5-security">
          Authorized Haryana Police Personnel Only. Unauthorized access is punishable under IT Act 2000.
        </p>
      </div>
    </div>
  );
}
