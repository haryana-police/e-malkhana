import { useEffect, useRef, useState } from 'react';
import type { User } from '../types';
import hpLogo from '../assets/hp-logo.jpg';
import { ChangePasswordModal } from './ChangePasswordModal';

interface Props {
  user?: User | null;
  station: string;
  onLogout?: () => void;
}

function getInitials(name?: string): string {
  const s = String(name || '').trim();
  if (!s) return 'HP';
  const parts = s.split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return s.slice(0, 2).toUpperCase();
}

export function UserProfileMenu({ user, station, onLogout }: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onOutside);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const roleShort = user?.designation
    ? (/malkhana moharrir|^mm$/i.test(user.designation)
        ? 'MM'
        : /\bsho\b/i.test(user.designation)
          ? 'SHO'
          : /\bdev\b|developer/i.test(user.designation)
            ? 'DEV'
            : user.designation)
    : '';

  const isDevDesk = roleShort === 'DEV' || String(user?.id || '').toUpperCase() === 'DEV-ADMIN';
  const displayName = user?.name || user?.id || 'Officer';
  const unitLabel = user?.station || station || '—';
  const loginId = String(user?.upc || user?.id || '').trim();
  const pillText = (isDevDesk ? 'DEV SANDBOX' : (loginId || displayName))
    .split(/[._\-\s]+/)
    .filter(Boolean)
    .slice(0, 2)
    .join(' ')
    .toUpperCase() || 'USER';

  return (
    <div className="upm-wrap" ref={wrapRef}>
      <button
        type="button"
        id="btn-user-profile-menu"
        className={`upm-pill${menuOpen ? ' active' : ''}`}
        onClick={() => setMenuOpen(v => !v)}
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        title={user ? `${displayName} · ${unitLabel}` : unitLabel}
      >
        <span className="upm-avatar">
          {isDevDesk ? (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            </svg>
          ) : (
            <span>{user?.initials || getInitials(displayName)}</span>
          )}
          <span className="upm-dot" title="Active Session" />
        </span>
        <span className="upm-pill-text">{pillText}</span>
        <svg className={`upm-chevron${menuOpen ? ' rot' : ''}`} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {menuOpen && (
        <div className="upm-dropdown" role="menu" aria-labelledby="btn-user-profile-menu">
          {/* Header — exact HRMS fields */}
          <div className="upm-header">
            <div className="upm-identity">
              <div className="upm-dd-avatar">
                {isDevDesk ? (
                  <img src={hpLogo} alt="Haryana Police" className="upm-crest" />
                ) : (
                  <span>{user?.initials || getInitials(displayName)}</span>
                )}
              </div>
              <div className="upm-info">
                <div className="upm-name-row">
                  <span className="upm-name">{isDevDesk ? 'Active Desk' : displayName}</span>
                  {roleShort && <span className="upm-role-pill">{roleShort}</span>}
                </div>
                {!isDevDesk && loginId && (
                  <div className="upm-upc">{loginId}</div>
                )}
              </div>
            </div>

            <div className="upm-unit-block">
              <span className="upm-unit-label">Assigned Unit / Station</span>
              <div className="upm-unit-value">{unitLabel}</div>
            </div>
          </div>

          {/* Action Items — exact HRMS structure */}
          <div className="upm-items">
            <button
              type="button"
              className="upm-item"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                setPwOpen(true);
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="upm-ico-gold" aria-hidden="true">
                <circle cx="7.5" cy="15.5" r="5.5" />
                <path d="m21 2-9.6 9.6" />
                <path d="m15.5 7.5 3 3L22 7l-3-3" />
              </svg>
              <span>Change Password</span>
            </button>

            {onLogout && (
              <button
                type="button"
                id="btn-logout"
                className="upm-item danger"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onLogout();
                }}
                title="Sign out"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                  <polyline points="16 17 21 12 16 7" />
                  <line x1="21" y1="12" x2="9" y2="12" />
                </svg>
                <span>Sign Out</span>
              </button>
            )}
          </div>
        </div>
      )}

      <ChangePasswordModal isOpen={pwOpen} onClose={() => setPwOpen(false)} user={user} />
    </div>
  );
}
