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

// Exact monochrome line SVG icons matching the Khaki & Deep Olive theme.
const svgProps = {
  width: 20,
  height: 20,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};

const Icons = {
  dashboard: (
    <svg {...svgProps}>
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </svg>
  ),
  templates: (
    <svg {...svgProps}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6" />
      <path d="M8 13h8" />
      <path d="M8 17h5" />
    </svg>
  ),
  alerts: (
    <svg {...svgProps}>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  ),
  sections: (
    <svg {...svgProps}>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M4 12h16" />
      <path d="M10 7.5h4" />
      <path d="M10 16.5h4" />
    </svg>
  ),
  settings: (
    <svg {...svgProps}>
      <path d="M4 8h16" />
      <path d="m17 5 3 3-3 3" />
      <path d="M20 16H4" />
      <path d="m7 13-3 3 3 3" />
    </svg>
  ),
};

const navItems: { view: ViewName; label: string; icon: JSX.Element; desc: string }[] = [
  { view: 'dashboard',     label: 'Case Property',        icon: Icons.dashboard, desc: 'Registered FIR / DD property & evidence' },
  { view: 'templates',     label: 'Templates',            icon: Icons.templates, desc: 'Fill-in-the-blank receipt & form sheets' },
  { view: 'alerts',        label: 'Alerts & Compliance',  icon: Icons.alerts,    desc: 'Overdue / threshold & compliance flags' },
];

// Icon glyphs used by the collapsed mini-rail (desktop only).
const navIcons: Record<string, JSX.Element> = {
  dashboard: Icons.dashboard,
  templates: Icons.templates,
  alerts:    Icons.alerts,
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
  const sidebarRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try { localStorage.setItem('emk.sidebar.rail', collapsed ? '1' : '0'); } catch { /* ignore */ }
  }, [collapsed]);
  useEffect(() => () => { if (hoverT.current) window.clearTimeout(hoverT.current); }, []);

  // Safety guard: whenever the desktop hover-overlay is open, guarantee it
  // collapses if the mouse moves onto the main screen (even after DOM swap)
  // or when the user presses Escape.
  useEffect(() => {
    if (!hoverOpen || pinned || mobileOpen) return;
    if (!window.matchMedia('(min-width: 769px)').matches) return;
    const closeNow = () => {
      if (hoverT.current) { window.clearTimeout(hoverT.current); hoverT.current = null; }
      setHoverOpen(false);
      setCollapsed(true);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeNow(); };
    const onMove = (e: MouseEvent) => {
      const el = sidebarRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (e.clientX > r.right + 4 || e.clientY < r.top - 4 || e.clientY > r.bottom + 4) {
        if (!hoverT.current) {
          hoverT.current = window.setTimeout(closeNow, 120);
        }
      } else if (hoverT.current) {
        window.clearTimeout(hoverT.current);
        hoverT.current = null;
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousemove', onMove, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousemove', onMove);
    };
  }, [hoverOpen, pinned, mobileOpen]);

  const isDesktop = () => window.matchMedia('(min-width: 769px)').matches;

  /** Collapse to the icon rail (and unpin if requested) on desktop. */
  function collapseToRail(unpin = false) {
    if (hoverT.current) { window.clearTimeout(hoverT.current); hoverT.current = null; }
    if (unpin) {
      setPinned(false);
      try { localStorage.setItem('emk.sidebar.pinned', '0'); } catch { /* ignore */ }
    }
    setHoverOpen(false);
    setCollapsed(true);
  }

  /** Collapse to the icon rail after any navigation click (desktop, unpinned). */
  function collapseAfterNav() {
    if (!pinned && isDesktop()) collapseToRail(false);
  }

  function handleCloseClick(e: React.MouseEvent) {
    e.stopPropagation();
    if (mobileOpen && onCloseMobile) {
      onCloseMobile();
      return;
    }
    if (isDesktop()) {
      collapseToRail(true);
    } else if (onCloseMobile) {
      onCloseMobile();
    }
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
      <div ref={sidebarRef} className={rootClass} onMouseEnter={onRailEnter} onMouseLeave={onRailLeave}>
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
              className={`rail-btn rail-nav${!onLocationsRoute && !onSettingsRoute && active === item.view ? ' active' : ''}`}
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
            {Icons.sections}
          </button>
          <button
            type="button"
            className={`rail-btn rail-section${onSettingsRoute ? ' active' : ''}`}
            title="System Settings"
            onClick={() => { onOpenSettingsFull(); collapseAfterNav(); }}
          >
            {Icons.settings}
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
            >Sign out</button>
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
      <div ref={sidebarRef} className={rootClass} onMouseEnter={onRailEnter} onMouseLeave={onRailLeave}>
      <div className="sidebar-top-group">
        <div
          className="sidebar-brand sidebar-brand--clean"
          role="button"
          tabIndex={0}
          onClick={() => { onNav('dashboard'); onSectionFilter(null); collapseAfterNav(); }}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onNav('dashboard'); onSectionFilter(null); collapseAfterNav(); } }}
          title="Go to Dashboard"
        >
          <div className="sidebar-brand-emblem"><img src={hpLogo} alt="Haryana Police" className="hp-emblem-img" /></div>
          <div className="sidebar-brand-text">
            <div className="sidebar-brand-title">e-Malkhana</div>
            <div className="sidebar-brand-sub">Haryana Police</div>
          </div>
          {(onCloseMobile || isDesktop()) && (
            <button
              type="button"
              className="sidebar-close-btn"
              onClick={handleCloseClick}
              aria-label={mobileOpen ? 'Close navigation' : 'Collapse sidebar'}
              title={mobileOpen ? 'Close' : 'Collapse to icon rail'}
              style={{ marginLeft: 'auto' }}
            >×</button>
          )}
        </div>

        <div className="nav-list nav-list--clean">
          {navItems.map(item => {
            const isActive = !onLocationsRoute && !onSettingsRoute && active === item.view;
            return (
              <button
                type="button"
                key={item.view}
                className={`nav-item nav-item--clean${isActive ? ' active' : ''}`}
                data-view={item.view}
                onClick={() => { onNav(item.view); onSectionFilter(null); collapseAfterNav(); }}
              >
                <span className="nav-icon" aria-hidden="true">{item.icon}</span>
                <span className="nav-label">{item.label}</span>
              </button>
            );
          })}

          <button
            type="button"
            className={`nav-item nav-item--clean${onLocationsRoute ? ' active' : ''}`}
            data-view="locations"
            aria-current={onLocationsRoute ? 'page' : undefined}
            onClick={() => { if (onOpenLocationsPage) onOpenLocationsPage(); else setLocOpen(o => !o); collapseAfterNav(); }}
          >
            <span className="nav-icon" aria-hidden="true">{Icons.sections}</span>
            <span className="nav-label">Malkhana Sections</span>
          </button>

          <button
            type="button"
            className={`nav-item nav-item--clean${onSettingsRoute ? ' active' : ''}`}
            data-view="settings"
            aria-current={onSettingsRoute ? 'page' : undefined}
            onClick={() => { onOpenSettingsFull(); collapseAfterNav(); }}
          >
            <span className="nav-icon" aria-hidden="true">{Icons.settings}</span>
            <span className="nav-label">System Settings</span>
          </button>
        </div>
      </div>

      <div className="sidebar-footer-slot sidebar-footer-slot--clean">
        {user && (
          <div className="sidebar-footer-user" title={user.station || undefined}>
            <div className="sidebar-footer-name">{user.name}</div>
            <div className="sidebar-footer-sub">
              {[user.rank || user.designation, user.id].filter(Boolean).join(', ')}
            </div>
          </div>
        )}
        {user && onLogout && (
          <button
            type="button"
            className="sidebar-footer-signout"
            onClick={onLogout}
            title={`Sign out ${user.id}`}
            aria-label="Sign out"
          >Sign out</button>
        )}
      </div>
    </div>
    </>
  );
}
