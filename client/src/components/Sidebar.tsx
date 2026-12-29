import { useEffect, useRef, useState } from 'react';
import type { RackItem, User, ViewName } from '../types';
import { api } from '../api';
import hpLogo from '../assets/hp-logo.jpg';

interface Props {
  active: ViewName;
  onNav: (v: ViewName) => void;
  racks: RackItem[];
  onRacksChange: (racks: RackItem[]) => void;
  onOpenSettings: (tab?: 'thresholds' | 'fields' | 'backup' | 'log' | 'movements' | 'movementTypes') => void;
  onOpenSettingsFull: () => void;
  onOpenSectionsManager: () => void;
  onOpenItemTypeManager: () => void;
  activeSection: string | null;
  onSectionFilter: (letter: string | null) => void;
  user?: User | null;
  onLogout?: () => void;
  mobileOpen?: boolean;
    onCloseMobile?: () => void;
    onSettingsRoute?: boolean;
    onOpenSectionsManagerPage?: () => void;
  onOpenLocationsPage?: () => void;
  onLocationsRoute?: boolean;
}

const navItems: { view: ViewName; label: string; icon: string; desc: string }[] = [
  { view: 'dashboard',     label: 'Case Property',        icon: '📦', desc: 'Registered FIR / DD property & evidence' },
  { view: 'templates',     label: 'Templates',            icon: '📝', desc: 'Fill-in-the-blank receipt & form sheets' },
  { view: 'alerts',        label: 'Alerts & Compliance',  icon: '🔔', desc: 'Overdue / threshold & compliance flags' },
];

// Icon glyphs used by the collapsed mini-rail (desktop only).
const navIcons: Record<string, string> = {
  dashboard: '📦',
  templates: '📝',
  alerts:    '🔔',
};

export function Sidebar({ active, onNav, racks, onRacksChange, onOpenSettings, onOpenSettingsFull, onOpenSectionsManager, onOpenSectionsManagerPage, onOpenLocationsPage, onLocationsRoute, onOpenItemTypeManager, activeSection, onSectionFilter, user, onLogout, mobileOpen, onCloseMobile, onSettingsRoute }: Props) {
  // Collapsible accordions — both default to collapsed (hidden) until clicked.
  const [locOpen, setLocOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Live Activity-log entry count for the System Setting card badge.
  const [auditCount, setAuditCount] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    api.audit({ limit: 1 })
      .then(rows => { if (alive) setAuditCount(rows?.length ?? 0); })
      .catch(() => { if (alive) setAuditCount(null); });
    return () => { alive = false; };
  }, []);

  // ---- Mini-rail collapse / hover-expand (desktop ≥769px only) ----------
  // pinned    = user locked the sidebar permanently open (classic view).
  // collapsed = sidebar is in rail mode (64px icon buttons).
  // hoverOpen = mouse is over the rail → temporarily show the full detail
  //             view as an overlay (negative margin keeps layout at 64px so
  //             the dashboard content does NOT reflow on hover).
  // Mini-rail collapse / hover-expand (desktop ≥769px):
  // Default unpinned so hovering the 64px rail smoothly expands into the
  // full redesigned sidebar, and leaving collapses it back.
  const [pinned, setPinned] = useState<boolean>(() => {
    try { return localStorage.getItem('emk.sidebar.pinned') === '1'; } catch { return false; }
  });
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('emk.sidebar.pinned') !== '1'
          && localStorage.getItem('emk.sidebar.rail') === '1';
    } catch { return false; }
  });
  const [hoverOpen, setHoverOpen] = useState(false);
  const hoverT = useRef<number | null>(null);

  useEffect(() => {
    try { localStorage.setItem('emk.sidebar.rail', collapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [collapsed]);
  useEffect(() => () => { if (hoverT.current) window.clearTimeout(hoverT.current); }, []);

  const isDesktop = () => window.matchMedia('(min-width: 769px)').matches;

  /** Collapse to the icon rail after any navigation click (desktop, unpinned). */
  function collapseAfterNav() {
    if (!pinned && isDesktop()) { setCollapsed(true); setHoverOpen(false); }
  }

  function togglePin() {
    setPinned(p => {
      const next = !p;
      try { localStorage.setItem('emk.sidebar.pinned', next ? '1' : '0'); } catch { /* ignore */ }
      if (next) { setCollapsed(false); setHoverOpen(false); }   // pin ⇒ stay open
      else      { setCollapsed(true);  setHoverOpen(false); }   // unpin ⇒ show rail
      return next;
    });
  }

  function onRailEnter() {
    if (!isDesktop()) return;
    if (hoverT.current) { window.clearTimeout(hoverT.current); hoverT.current = null; }
    if (collapsed) setHoverOpen(true);
  }
  function onRailLeave() {
    if (pinned || !isDesktop()) return;
    if (hoverT.current) window.clearTimeout(hoverT.current);
    hoverT.current = window.setTimeout(() => {
      setHoverOpen(false);
      setCollapsed(true);
    }, 120);
  }

  function onRackClick(letter: string) {
    // First click: switch to Case Property + filter by this section
    onNav('caseproperty');
    onSectionFilter(activeSection === letter ? null : letter);
    collapseAfterNav();
  }

  // Rail (icon-only) markup renders only when collapsed, not hover-expanded,
  // and NOT while the mobile drawer is open (drawer always shows full view).
  const rail = collapsed && !hoverOpen && !mobileOpen;

  const rootClass =
    `sidebar${mobileOpen ? ' mobile-open' : ''}` +
    `${collapsed ? ' rail-mode' : ''}` +
    `${rail ? ' rail' : ''}` +
    `${collapsed && hoverOpen ? ' hover-open' : ''}`;

  if (rail) {
    const initials = user?.initials || (user?.name ? user.name.slice(0, 2).toUpperCase() : 'HP');
    const roleText = user?.designation ? `${user.rank ? `${user.rank} · ` : ''}${user.designation}` : '';
    return (
      <div className={rootClass} onMouseEnter={onRailEnter} onMouseLeave={onRailLeave}>
        <button
          type="button"
          className="rail-brand"
          onClick={() => { onNav('dashboard'); onSectionFilter(null); }}
          title="e-Malkhana — Haryana Police · Go to Dashboard"
          aria-label="e-Malkhana Home"
        ><img src={hpLogo} alt="Haryana Police" className="hp-emblem-img" /></button>

        <button
          type="button"
          className="rail-btn rail-pin"
          onClick={togglePin}
          title="Pin sidebar open"
          aria-label="Pin sidebar open"
        >»</button>

        <div className="rail-group">
          {navItems.map(item => (
            <button
              key={item.view}
              type="button"
              data-view={item.view}
              className={`rail-btn rail-nav${active === item.view ? ' active' : ''}`}
              title={`${item.label} — ${item.desc}`}
              onClick={() => { onNav(item.view); onSectionFilter(null); }}
            >
              <span className="rail-active-bar" aria-hidden="true" />
              <span aria-hidden="true">{navIcons[item.view]}</span>
            </button>
          ))}
        </div>

        <div className="rail-divider" aria-hidden="true" />

        <div className="rail-group">
          <button
            type="button"
            className={`rail-btn rail-section${onLocationsRoute ? ' active' : ''}`}
            title="Malkhana Sections"
            onClick={() => { if (onOpenLocationsPage) onOpenLocationsPage(); else { setLocOpen(true); setHoverOpen(true); } collapseAfterNav(); }}
          >
            <span aria-hidden="true">🗄</span>
          </button>
          <button
            type="button"
            className={`rail-btn rail-section${onSettingsRoute ? ' active' : ''}`}
            title="System Settings"
            onClick={() => { onOpenSettingsFull(); collapseAfterNav(); }}
          >
            <span aria-hidden="true">⚙</span>
          </button>
        </div>

        <div className="rail-group rail-bottom">
          {user && (
            <div
              className="rail-avatar"
              title={`${user.name}${roleText ? ` (${roleText})` : ''}${user.station ? ` · ${user.station}` : ''}`}
            >{initials}</div>
          )}
          {user && onLogout && (
            <button
              type="button"
              className="rail-btn rail-logout"
              title={`Sign out ${user.id}`}
              onClick={onLogout}
            >⎋</button>
          )}
        </div>
      </div>
    );
  }

  const expandedInitials = user?.initials || (user?.name ? user.name.slice(0, 2).toUpperCase() : 'HP');
  const expandedRoleText = user?.designation ? `${user.rank ? `${user.rank} · ` : ''}${user.designation}` : '';

  const isHoverOverlay = collapsed && hoverOpen && !mobileOpen;

  return (
    <>
      {isHoverOverlay && <div className="sidebar-rail-spacer" aria-hidden="true" />}
      <div className={rootClass} onMouseEnter={onRailEnter} onMouseLeave={onRailLeave}>
      <div>
        <div
          className="sidebar-brand"
          role="button"
          tabIndex={0}
          onClick={() => { onNav('dashboard'); onSectionFilter(null); collapseAfterNav(); }}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onNav('dashboard'); onSectionFilter(null); collapseAfterNav(); } }}
          title="Go to Dashboard"
        >
          <div className="sidebar-brand-emblem"><img src={hpLogo} alt="Haryana Police" className="hp-emblem-img" /></div>
          <div className="sidebar-brand-text">
            <div className="sidebar-brand-eyebrow">Haryana Police · Digital Records</div>
            <div className="sidebar-brand-title">e-Malkhana</div>
          </div>
        </div>

        <div className="side-section-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span>Navigate</span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {onCloseMobile && (
              <button
                type="button"
                className="sidebar-close-btn"
                onClick={onCloseMobile}
                aria-label="Close navigation"
                title="Close"
              >×</button>
            )}
          </span>
        </div>
        <div className="nav-list">
          {navItems.map(item => {
            const isActive = !onLocationsRoute && !onSettingsRoute && active === item.view;
            return (
              <button
                type="button"
                key={item.view}
                className={`nav-item${isActive ? ' active' : ''}`}
                data-view={item.view}
                onClick={() => { onNav(item.view); onSectionFilter(null); collapseAfterNav(); }}
              >
                <span className="nav-active-bar" aria-hidden="true" />
                <span className="nav-icon" aria-hidden="true">{item.icon}</span>
                <span className="nav-text">
                  <span className="nav-label">{item.label}</span>
                  <span className="nav-desc">{item.desc}</span>
                </span>
              </button>
            );
          })}

          <button
            type="button"
            className={`nav-item${onLocationsRoute ? ' active' : ''}`}
            data-view="locations"
            aria-current={onLocationsRoute ? 'page' : undefined}
            onClick={() => { if (onOpenLocationsPage) onOpenLocationsPage(); else setLocOpen(o => !o); collapseAfterNav(); }}
          >
            <span className="nav-active-bar" aria-hidden="true" />
            <span className="nav-icon" aria-hidden="true">🗄</span>
            <span className="nav-text">
              <span className="nav-label">Malkhana Sections</span>
              <span className="nav-desc">Racks, items &amp; quantities</span>
            </span>
          </button>

          <button
            type="button"
            className={`nav-item${onSettingsRoute ? ' active' : ''}`}
            data-view="settings"
            aria-current={onSettingsRoute ? 'page' : undefined}
            onClick={() => { onOpenSettingsFull(); collapseAfterNav(); }}
          >
            <span className="nav-active-bar" aria-hidden="true" />
            <span className="nav-icon" aria-hidden="true">⚙</span>
            <span className="nav-text">
              <span className="nav-label">System Settings</span>
              <span className="nav-desc">Backup, log &amp; config</span>
            </span>
          </button>
        </div>
      </div>

      <div className="sidebar-footer-slot">
        {user && (
          <div className="sidebar-user-chip" title={user.station || undefined}>
            <div className="sidebar-user-avatar">{expandedInitials}</div>
            <div className="sidebar-user-meta">
              <div className="sidebar-user-name">{user.name}</div>
              {expandedRoleText && <div className="sidebar-user-rank">{expandedRoleText}</div>}
            </div>
          </div>
        )}
        {user && onLogout && (
          <button
            className="sidebar-logout-btn"
            onClick={onLogout}
            title={`Sign out ${user.id}`}
            aria-label="Sign out"
          >
            <span className="sidebar-logout-icon" aria-hidden="true">⎋</span>
            <span className="sidebar-logout-text">
              <span className="lbl">Sign out</span>
              <span className="desc">End session · {user.id}</span>
            </span>
          </button>
        )}
      </div>
    </div>
    </>
  );
}
