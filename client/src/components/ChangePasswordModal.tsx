import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { User } from '../types';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  user?: User | null;
}

export function ChangePasswordModal({ isOpen, onClose, user }: Props) {
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setCurrentPw('');
    setNewPw('');
    setConfirmPw('');
    setShowPw(false);
    setMsg(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const isDevAdmin = String(user?.id || '').toUpperCase() === 'DEV-ADMIN';
  const upcKey = String(user?.upc || user?.id || '').trim().toLowerCase();
  const lenOk = newPw.trim().length >= 6;
  const notUpcOk = newPw.trim().length > 0 && newPw.trim().toLowerCase() !== upcKey;
  const matchOk = newPw.trim().length > 0 && newPw.trim() === confirmPw.trim();

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (isDevAdmin) {
      setMsg({ kind: 'err', text: 'Developer Admin PIN is managed via environment configuration.' });
      return;
    }
    if (!currentPw) {
      setMsg({ kind: 'err', text: 'Enter your current password / PIN.' });
      return;
    }
    if (!lenOk) {
      setMsg({ kind: 'err', text: 'New password must be at least 6 characters long.' });
      return;
    }
    if (!notUpcOk) {
      setMsg({ kind: 'err', text: 'New password cannot be your own UPC / Login ID.' });
      return;
    }
    if (!matchOk) {
      setMsg({ kind: 'err', text: 'New password and Confirm password do not match.' });
      return;
    }
    setBusy(true);
    try {
      const r = await api.changePassword(currentPw, newPw.trim());
      setMsg({ kind: 'ok', text: r.message || 'Password updated successfully.' });
      setTimeout(() => onClose(), 900);
    } catch (err) {
      const e2 = err as ApiError;
      setMsg({ kind: 'err', text: String((e2.body && e2.body.error) || e2.message || 'Could not change password.') });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="cp-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cp-modal-title"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="cp-modal">
        <div className="cp-head">
          <h3 id="cp-modal-title">Change Password</h3>
          <button type="button" className="cp-close" onClick={onClose} aria-label="Close">×</button>
        </div>

        <form className="cp-body" onSubmit={onSubmit}>
          {isDevAdmin && (
            <div className="cp-msg err">
              Developer Admin PIN is managed via environment configuration (`DEV_ADMIN_PIN`).
            </div>
          )}
          {msg && <div className={`cp-msg ${msg.kind}`}>{msg.text}</div>}

          <div className="cp-field">
            <label htmlFor="cp-current">Current Password / PIN</label>
            <input
              id="cp-current"
              type={showPw ? 'text' : 'password'}
              value={currentPw}
              onChange={(e) => setCurrentPw(e.target.value)}
              placeholder="Enter current password or PIN"
              autoComplete="current-password"
              disabled={busy || isDevAdmin}
            />
          </div>

          <div className="cp-field">
            <label htmlFor="cp-new">New Password</label>
            <input
              id="cp-new"
              type={showPw ? 'text' : 'password'}
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
              placeholder="Minimum 6 characters"
              autoComplete="new-password"
              disabled={busy || isDevAdmin}
            />
          </div>

          <div className="cp-field">
            <label htmlFor="cp-confirm">Confirm New Password</label>
            <input
              id="cp-confirm"
              type={showPw ? 'text' : 'password'}
              value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)}
              placeholder="Re-enter new password"
              autoComplete="new-password"
              disabled={busy || isDevAdmin}
            />
          </div>

          <label className="cp-show-row">
            <input type="checkbox" checked={showPw} onChange={(e) => setShowPw(e.target.checked)} />
            <span>Show passwords</span>
          </label>

          <ul className="cp-rules">
            <li className={newPw ? (lenOk ? 'pass' : 'fail') : ''}>
              {lenOk ? '✓ ' : '• '}Minimum 6 characters
            </li>
            <li className={newPw ? (notUpcOk ? 'pass' : 'fail') : ''}>
              {notUpcOk ? '✓ ' : '• '}Cannot match your UPC / Login ID
            </li>
            <li className={confirmPw ? (matchOk ? 'pass' : 'fail') : ''}>
              {matchOk ? '✓ ' : '• '}Both passwords match
            </li>
          </ul>

          <div className="cp-actions">
            <button type="button" className="cp-btn-sec" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="submit" className="cp-btn-pri" disabled={busy || isDevAdmin}>
              {busy ? 'Updating…' : 'Update Password'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
