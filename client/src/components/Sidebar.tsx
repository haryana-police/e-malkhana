import { useEffect, useRef, useState } from 'react';
import type { RackItem, ViewName } from '../types';
import { api } from '../api';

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
  user?: { id: string; name: string } | null;
  onLogout?: () => void;
  mobileOpen?: boolean;
    onCloseMobile?: () => void;
    onSettingsRoute?: boolean;
    onOpenSectionsManagerPage?: () => void;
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

export function Sidebar({ active, onNav, racks, onRacksChange, onOpenSettings, onOpenSettingsFull, onOpenSectionsManager, onOpenSectionsManagerPage, onOpenItemTypeManager, activeSection, onSectionFilter, user, onLogout, mobileOpen, onCloseMobile, onSettingsRoute }: Props) {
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
    }, 220);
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
    return (
      <div className={rootClass} onMouseEnter={onRailEnter} onMouseLeave={onRailLeave}>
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
              {item.view === 'dashboard' && <span className="rail-dot live" aria-hidden="true" />}
              {item.view === 'alerts' && <span className="rail-dot warn" aria-hidden="true" />}
            </button>
          ))}
        </div>

        <div className="rail-divider" aria-hidden="true" />

        <div className="rail-group">
          <button
            type="button"
            className="rail-btn rail-section"
            title={`Malkhana Locations (${racks.length})`}
            onClick={() => { setLocOpen(true); setHoverOpen(true); }}
          >
            <span aria-hidden="true">🗄</span>
            <span className="rail-count">{racks.length}</span>
          </button>
          <button
            type="button"
            className="rail-btn rail-section"
            title="System Settings (5)"
            onClick={() => { setSettingsOpen(true); setHoverOpen(true); }}
          >
            <span aria-hidden="true">⚙</span>
            <span className="rail-count">5</span>
          </button>
        </div>

        <div className="rail-group rail-bottom">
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

  return (
    <div className={rootClass} onMouseEnter={onRailEnter} onMouseLeave={onRailLeave}>
      <div>
        <div className="side-section-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span>Navigate</span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="sidebar-pin-btn"
              onClick={togglePin}
              title={pinned
                ? 'Unpin — sidebar will collapse to an icon rail after you navigate'
                : 'Pin sidebar open (stop auto-collapse)'}
              aria-label={pinned ? 'Unpin sidebar' : 'Pin sidebar open'}
            >{pinned ? '«' : '📌'}</button>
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
          {navItems.map(item => (
            <button
              type="button"
              key={item.view}
              className={`nav-item${active === item.view ? ' active' : ''}`}
              data-view={item.view}
              onClick={() => { onNav(item.view); onSectionFilter(null); collapseAfterNav(); }}
            >
              <span className="nav-active-bar" aria-hidden="true" />
              <span className="nav-icon" aria-hidden="true">{item.icon}</span>
              <span className="nav-text">
                <span className="nav-label">{item.label}</span>
                <span className="nav-desc">{item.desc}</span>
              </span>
              {item.view === 'dashboard' && <span className="nav-dot live" aria-hidden="true" />}
              {item.view === 'alerts' && <span className="nav-dot warn" aria-hidden="true" />}
              {item.view === 'templates' && <span className="nav-chevron" aria-hidden="true">›</span>}
            </button>
          ))}
        </div>
      </div>

      <div className="side-divider" aria-hidden="true" />

      <div className="side-accordions">
        {/* Collapsible: Malkhana Locations */}
        <div className={`side-acc${locOpen ? ' open' : ''}`}>
          <button
            type="button"
            className="side-acc-head"
            aria-expanded={locOpen}
            onClick={() => setLocOpen(o => !o)}
          >
            <span className="side-acc-left">
              <span className={`side-acc-chev${locOpen ? ' open' : ''}`} aria-hidden="true">▸</span>
              <span className="side-acc-title">Malkhana Locations</span>
            </span>
            <span className="side-acc-right">
              <span className="side-acc-count">{racks.length}</span>
            </span>
          </button>
          <div className={`side-acc-body${locOpen ? ' open' : ''}`}>
            <div className="side-acc-inner">
              <div className="rack-list">
                {racks.map(r => {
                  const isActive = activeSection === r.letter;
                  return (
                    <div
                      key={r.letter}
                      className={`rack-row${isActive ? ' active' : ''}`}
                      style={{ cursor: 'pointer' }}
                      onClick={() => onRackClick(r.letter)}
                      title={`Show only Part ${r.letter} cases in Case Property`}
                    >
                      <div className="rack-letter">{r.letter}</div>
                      <span
                        className="rack-name"
                        title={`Part ${r.letter} — ${r.name} (rename via Malkhana Locations in System Setting)`}
                      >{r.name}</span>
                      <span className="rack-count" title={`Filter to Part ${r.letter}`}>{r.count}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Collapsible: System Settings */}
        <div className={`side-acc${settingsOpen ? ' open' : ''}`}>
          <button
            type="button"
            className="side-acc-head"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen(o => !o)}
          >
            <span className="side-acc-left">
              <span className={`side-acc-chev${settingsOpen ? ' open' : ''}`} aria-hidden="true">▸</span>
              <span className="side-acc-title">System Settings</span>
            </span>
            <span className="side-acc-right">
              <span className="side-acc-count">5</span>
            </span>
          </button>
          <div className={`side-acc-body${settingsOpen ? ' open' : ''}`}>
            <div className="side-acc-inner">
              <div className="system-setting-list">
                <button
                  type="button"
                  className="sys-setting-item"
                  onClick={() => { onOpenSettings('fields'); collapseAfterNav(); }}
                >Item Type Fields</button>
                <button
                  type="button"
                  className="sys-setting-item"
                  onClick={() => { onOpenSettings('backup'); collapseAfterNav(); }}
                >Backup &amp; Restore</button>
                <button
                  type="button"
                  className="sys-setting-item"
                  onClick={() => { onOpenSettings('log'); collapseAfterNav(); }}
                >Activity log
                  {auditCount != null && <span className="sys-setting-count">{auditCount}</span>}
                </button>
                <button
                  type="button"
                  className="sys-setting-item"
                  onClick={() => { onOpenSettings('movementTypes'); collapseAfterNav(); }}
                  title="Configure the Move-to-status vocabulary"
                >Movement Types</button>
                <button
                  type="button"
                  className="sys-setting-item"
                  onClick={() => { (onOpenSectionsManagerPage ? onOpenSectionsManagerPage() : onOpenSectionsManager()); collapseAfterNav(); }}
                >Malkhana Locations</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="sidebar-footer-slot">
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
  );
}
