import { useEffect, useState } from 'react';
import { Routes, Route, useNavigate, useParams, useLocation } from 'react-router-dom';
import { api, setCurrentMm } from './api';
import type {
  ViewName, CaseRow, CaseStatus, MovementEvent, AlertConfig, RackItem, User,
} from './types';
import { Letterhead } from './components/Letterhead';
import { Sidebar } from './components/Sidebar';
import { Dashboard } from './components/Dashboard';
import { CaseProperty } from './components/CaseProperty';
import { Alerts } from './components/Alerts';
import { MalkhanaLocations } from './components/MalkhanaLocations';
import { ManageSectionsItems } from './components/ManageSectionsItems';
import { Movements } from './components/Movements';
import { Templates } from './components/Templates';
import { Inspection } from './components/Inspection';
import { TagModal } from './components/TagModal';
import { TimelineModal } from './components/TimelineModal';
import { RegisterCaseModal } from './components/RegisterCaseModal';
import { ScanModal } from './components/ScanModal';
import { SettingsModal } from './components/SettingsModal';
import { ChangeStatusModal } from './components/ChangeStatusModal';
import { Login } from './components/Login';
import { SectionsManagerModal } from './components/SectionsManagerModal';
import { ItemTypeManagerModal } from './components/ItemTypeManagerModal';
import { Footer } from './components/Footer';
import { CasePropertyDetail } from './components/CasePropertyDetail';
import { KeyLoader } from './components/KeyLoader';

interface BootData {
  officer: { initials: string; name: string; rank: string };
  racks: RackItem[];
  stats: {
    totalProperty: number; pendingDisposal: number;
    expertPending: number; withFSL: number;
    inspectionDue: string; station: string; asOf: string;
  };
  recentMovements: { fir: string; item: string; movement: string; by: string; time: string }[];
  priorityAlerts: { level: 'urgent' | 'warn'; title: string; desc: string; days: string }[];
  cases: CaseRow[];
  alerts: { level: 'urgent' | 'warn'; title: string; desc: string; days: string }[];
}

const STORAGE_KEY = 'emalkhana_user_v1';
const EXPIRY_KEY = 'emalkhana_session_expiry_v1';
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

// ---- date helpers (DD-MM-YYYY <-> YYYY-MM-DD), used by the date-wise filter ----
function parseDMYLocal(s: string): string | null {
  const m = String(s || '').trim().match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (!m) return null;
  const d = parseInt(m[1], 10), mo = parseInt(m[2], 10), y = parseInt(m[3], 10);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function inDateRange(firDate: string | undefined, from: string, to: string): boolean {
  if (!firDate) return false;
  const t = Date.parse(firDate + 'T00:00:00');
  if (isNaN(t)) return false;
  const f = parseDMYLocal(from);
  const u = parseDMYLocal(to);
  if (f && t < Date.parse(f + 'T00:00:00')) return false;
  if (u && t > Date.parse(u + 'T23:59:59')) return false;
  return true;
}

// Map ViewName <-> URL path.  Keeping this in one place means the sidebar
// and the router can't disagree about what "/alerts" is called.
function viewToPath(v: ViewName): string {
  switch (v) {
    case 'dashboard':    return '/dashboard';
    case 'caseproperty': return '/caseproperty';
    case 'movements':    return '/movements';
    case 'templates':    return '/templates';
    case 'alerts':       return '/alerts';
    case 'inspection':   return '/inspection';
  }
}
function pathToView(p: string): ViewName {
  if (p.startsWith('/caseproperty') || p.startsWith('/case-property')) return 'caseproperty';
  if (p.startsWith('/movements'))    return 'movements';
  if (p.startsWith('/templates'))    return 'templates';
  if (p.startsWith('/alerts'))       return 'alerts';
  if (p.startsWith('/inspection'))   return 'inspection';
  return 'dashboard';
}

export default function App() {
  const navigate = useNavigate();
  const location = useLocation();
  // -------- auth state --------
  const [user, setUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);

  function clearStoredAuth() {
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(EXPIRY_KEY);
      sessionStorage.removeItem(STORAGE_KEY);
    } catch { /* ignore storage errors */ }
  }

  useEffect(() => {
    try {
      const rawLocal = localStorage.getItem(STORAGE_KEY);
      if (rawLocal) {
        const expRaw = localStorage.getItem(EXPIRY_KEY);
        if (!expRaw) {
          // Gracefully migrate existing logged-in sessions without sudden logout.
          localStorage.setItem(EXPIRY_KEY, String(Date.now() + SEVEN_DAYS_MS));
        } else if (Date.now() > Number(expRaw)) {
          clearStoredAuth();
          setSessionExpired(true);
          setAuthChecked(true);
          return;
        }
        const u = JSON.parse(rawLocal);
        setUser(u);
        setCurrentMm(u.id, u.station || '');
      } else {
        const rawSession = sessionStorage.getItem(STORAGE_KEY);
        if (rawSession) {
          const u = JSON.parse(rawSession);
          setUser(u);
          setCurrentMm(u.id, u.station || '');
        }
      }
    } catch { /* ignore */ }
    setAuthChecked(true);
  }, []);

  // Re-check 7-day expiry while the tab remains open or returns to focus.
  useEffect(() => {
    if (!user) return;
    const checkExpiry = () => {
      try {
        const rawLocal = localStorage.getItem(STORAGE_KEY);
        const expRaw = localStorage.getItem(EXPIRY_KEY);
        if (rawLocal && expRaw && Date.now() > Number(expRaw)) {
          clearStoredAuth();
          setUser(null);
          setCurrentMm('anonymous', '');
          setSessionExpired(true);
        }
      } catch { /* ignore */ }
    };
    const timer = window.setInterval(checkExpiry, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', checkExpiry);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', checkExpiry);
    };
  }, [user]);

  function handleLogin(u: User, rememberMe: boolean = true) {
    setSessionExpired(false);
    setUser(u);
    setCurrentMm(u.id, u.station || '');
    clearStoredAuth();
    try {
      if (rememberMe) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(u));
        localStorage.setItem(EXPIRY_KEY, String(Date.now() + SEVEN_DAYS_MS));
      } else {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(u));
      }
    } catch { /* ignore storage errors */ }
    // Force the [user, reloadKey] effect to re-run even when `u` is the
    // same object reference as the previously stored user (logout → login
    // with the same MM, or page refresh that re-hydrates the same user).
    setReloadKey(k => k + 1);
    if (location.pathname === '/login' || location.pathname === '/') {
      navigate('/dashboard', { replace: true });
    }
  }

  // -------- app state --------
  // `view` is derived from the URL pathname so a deep link to
  // /caseproperty or /alerts lights up the right sidebar entry.
  const [view, setView] = useState<ViewName>(() => pathToView(location.pathname));
  useEffect(() => { setView(pathToView(location.pathname)); }, [location.pathname]);
  const [data, setData] = useState<BootData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  const [tagCase, setTagCase]     = useState<CaseRow | null>(null);
  const [tlFir, setTlFir]         = useState<string | null>(null);
  const [tlEvents, setTlEvents]   = useState<MovementEvent[]>([]);

  const [openScan, setOpenScan]                 = useState(false);
  const [openSettings, setOpenSettings]         = useState(false);
  const [settingsTab, setSettingsTab]           = useState<'thresholds' | 'fields' | 'backup' | 'log' | 'movements' | 'movementTypes' | null>(null);
  const [settingsSingle, setSettingsSingle]     = useState(false);
  const [openSectionsManager, setOpenSectionsManager] = useState(false);
  const [openItemTypeManager, setOpenItemTypeManager] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [changeCase, setChangeCase]             = useState<CaseRow | null>(null);
  const [scanFlash, setScanFlash]               = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  // Bumped whenever a scan records a movement (or any action that mutates a
  // single case) so the open Case Property Detail page re-fetches its own
  // caseRow + movements.  App.reload() only refreshes the dashboard/lists,
  // not the detail page's local state — without this the user sees stale
  // "no movements recorded" / old status right after a successful scan.
  const [detailRefresh, setDetailRefresh] = useState(0);

  const [activeSection, setActiveSection] = useState<string | null>(null);
  const [activeStatus,  setActiveStatus]  = useState<CaseStatus | null>(null);
  // "Pending Disposal" tile semantics: show all cases except 'Disposed'.
  // Separate state from activeStatus because that one filters TO a single status.
  const [excludeDisposed, setExcludeDisposed] = useState<boolean>(false);
  // Shared date range for the Case Property Filters panel (owned here so it
  // persists across nav + is included in exports as from/to).
  const [filterDateFrom, setFilterDateFrom] = useState('');
  const [filterDateTo,   setFilterDateTo]   = useState('');

  // Mobile sidebar (drawer) — hidden by default on phones, toggled by hamburger
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Close drawer when viewport widens past the mobile breakpoint
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 981px)');
    const onChange = (e: MediaQueryListEvent) => { if (e.matches) setSidebarOpen(false); };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  // Close on Escape
  useEffect(() => {
    if (!sidebarOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSidebarOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidebarOpen]);
  // Lock body scroll while drawer is open
  useEffect(() => {
    document.body.style.overflow = sidebarOpen ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [sidebarOpen]);

  function navWith(v: ViewName) {
    setActiveSection(null);
    setActiveStatus(null);
    setExcludeDisposed(false);
    setFilterDateFrom('');
    setFilterDateTo('');
    setSidebarOpen(false);  // close drawer on any nav click
    navigate(viewToPath(v));
  }

  // Click on the logo / title in the letterhead — go to the dashboard (home).
  function goHome() {
    navWith('dashboard');
  }

  // Reload = re-fetch dashboard/cases/alerts from the API and replace `data`
  // in one render.  Each call is wrapped in its own try/catch so a single
  // 500 (e.g. dashboard endpoint cold-starting slower than the others) does
  // NOT cause the whole reload to fail and fall through to the red
  // "Could not reach API" box.  The previous Promise.all() did exactly that:
  // dashboard.coldStart → reject → caught → err set → UI shows red screen
  // even though cases() and alerts() would have succeeded individually.
  async function reload() {
    const [dashR, casesR, alertsR] = [
      api.dashboard().catch(e => ({ __err: (e as Error).message })),
      api.cases().catch(e => ({ __err: (e as Error).message })),
      api.alerts().catch(e => ({ __err: (e as Error).message })),
    ];
    const [dash, cases, alerts] = await Promise.all([dashR, casesR, alertsR]);
    const dashErr  = (dash  as any).__err as string | undefined;
    const casesErr = (cases as any).__err as string | undefined;
    if (casesErr) { setErr(casesErr); return; }
    const dashOk = !dashErr && dash ? (dash as any) : null;
    const casesOk = Array.isArray(cases) ? (cases as CaseRow[]) : null;
    const alOk = Array.isArray(alerts) ? (alerts as any) : null;
    setData(d => {
      const next = d ? { ...d } : ({} as BootData);
      if (dashOk) {
        next.officer         = dashOk.officer;
        next.racks           = dashOk.racks;
        next.stats           = dashOk.stats;
        next.recentMovements = dashOk.recentMovements;
        next.priorityAlerts  = dashOk.priorityAlerts;
      }
      if (casesOk) next.cases = casesOk;
      // Apply the shared date-range filter (Case Property Filters panel).
      // Only FIR/DD-dated rows are kept when a from/to is set.
      if (casesOk && (filterDateFrom || filterDateTo)) {
        next.cases = casesOk.filter(c => inDateRange(c.firDate, filterDateFrom, filterDateTo));
      }
      if (alOk) next.alerts = alOk;
      return next as BootData;
    });
    setErr(null);
  }
  // Run reload() on every (re)login.  Two trigger paths:
  //   1. `user` identity actually changes (different MM signs in)
  //   2. `reloadKey` bumps (same MM re-signs in after a logout).  Without
  //      (2), React's [user] dep sees the same object reference, the effect
  //      doesn't fire, and the visible list keeps showing yesterday's cases
  //      even though new writes have landed in Postgres.
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => { if (user) reload(); }, [user, reloadKey]);

  // ---- post-delete toast ----
  // The Case Property Detail page calls navigate('/caseproperty', { state:
  // { deletedItemId, movementsRemoved } }) after a successful DELETE.
  // We detect that state, refresh the list, and show a banner so the MM
  // gets visual confirmation the row is gone (otherwise they only see
  // navigation, which feels ambiguous for a destructive action).
  const [deleteToast, setDeleteToast] = useState<{ id: string; movementsRemoved: number } | null>(null);
  useEffect(() => {
    const st = (location.state as { deletedItemId?: string; movementsRemoved?: number } | null);
    if (st && st.deletedItemId) {
      setDeleteToast({ id: st.deletedItemId, movementsRemoved: st.movementsRemoved || 0 });
      // Clear the state so a refresh doesn't re-trigger the banner.
      window.history.replaceState({}, '');
      // Force a reload so the deleted row vanishes from the register table.
      setReloadKey(k => k + 1);
      // Auto-dismiss after 6s.
      const t = window.setTimeout(() => setDeleteToast(null), 6000);
      return () => window.clearTimeout(t);
    }
  }, [location.state]);

  async function openTimeline(fir: string) {
    setTlFir(fir); setTlEvents([]);
    try {
      const events = await api.movements(fir);
      setTlEvents(events.map(e => ({
        title: `${e.fromLocation === '—' ? 'New' : e.fromLocation} → ${e.toLocation}`,
        meta: `by ${e.movedBy} · ${new Date(e.timestamp).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true })} · ${e.purpose}${e.docRef ? ' · ' + e.docRef : ''}`,
      })));
    } catch { setTlEvents([]); }
  }

  function onRacksChange(racks: RackItem[]) {
    setData(d => d ? { ...d, racks } : d);
  }

  function onAlertsUpdated(_cfg: AlertConfig) {
    // Re-fetch the dashboard stats so the new "Police Station name" and
    // any updated threshold (inspection-due text etc.) show immediately.
    api.dashboard().then(dash => {
      setData(d => d ? { ...d, stats: dash.stats } : d);
    }).catch(() => { /* keep prior stats on transient error */ });
    api.alerts().then(alerts => setData(d => d ? { ...d, alerts } : d));
  }

  function handleLogout() {
    setConfirmLogout(true);
  }

  function performLogout() {
    setConfirmLogout(false);
    setUser(null);
    setCurrentMm('anonymous', '');
    setSessionExpired(false);
    clearStoredAuth();
    // Reset the in-memory snapshot so a re-login as the SAME user still
    // gets fresh data (the [user, reloadKey] effect would otherwise see the
    // same reference and skip the reload).
    setData(null);
    setActiveSection(null);
    setActiveStatus(null);
    setExcludeDisposed(false);
    setFilterDateFrom('');
    setFilterDateTo('');
    navigate('/');
  }

  // Click on a dashboard stat-tile — navigates and pre-filters the case list
  // (or jumps to the alerts page for inspection-due).
  function onStatClick(target: 'all' | 'fsl' | 'court' | 'expert' | 'other' | 'alerts' | 'pending' | 'transfer' | 'inspection') {
    if (target === 'inspection' || target === 'alerts') {
      setActiveSection(null);
      setActiveStatus(null);
      setExcludeDisposed(false);
      navigate('/alerts');
      return;
    }
    if (target === 'other') {
      setActiveSection(null);
      setActiveStatus(null);
      setExcludeDisposed(false);
      navigate('/locations');
      return;
    }
    navigate('/caseproperty');
    setActiveSection(null);
    if      (target === 'all')     { setActiveStatus(null);   setExcludeDisposed(false); }
    else if (target === 'pending') { setActiveStatus(null);   setExcludeDisposed(true);  }
    else if (target === 'fsl')     { setActiveStatus('With FSL'); setExcludeDisposed(false); }
    else if (target === 'court')   { setActiveStatus('In Court'); setExcludeDisposed(false); }
    else if (target === 'expert')  { setActiveStatus('Expert Opinion Pending'); setExcludeDisposed(false); }
    else if (target === 'transfer'){ setActiveStatus('Transfer'); setExcludeDisposed(false); }
  }

  // Download handlers (used by Dashboard, CaseProperty, and Alerts).
  // Filter values are the EXACT ones on screen, so the file rows == the
  // visible rows.  For Dashboard / Alerts there's no filter, so we pass
  // the unfiltered URL.  For the Malkhana Register we respect the active
  // section filter from the sidebar.
  function buildReportFilters(ids?: string[]) {
    if (ids && ids.length) {
      // Export EXACTLY the rows currently visible on screen (respects
      // client-side search, column filters and newest-first sort).
      return { ids };
    }
    return {
      section: activeSection || 'all',
      status: activeStatus || (excludeDisposed ? 'all' : 'all'),
      excludeDisposed,
      // Date-wise range (FIR/DD date) from the Filters panel.
      ...(filterDateFrom ? { from: parseDMYLocal(filterDateFrom) || filterDateFrom } : {}),
      ...(filterDateTo   ? { to:   parseDMYLocal(filterDateTo)   || filterDateTo }   : {}),
    };
  }
  function onDownloadReport(format: 'xlsx' | 'pdf' | 'html', ids?: string[]) {
    const url = api.casePropertyReportUrl(buildReportFilters(ids), format);
    if (format === 'html') {
      // Viewable / interactive page — open in a new tab, don't navigate away.
      window.open(url, '_blank', 'noopener');
    } else {
      window.location.href = url;
    }
  }
  function onGenerateRegister(format: 'pdf' | 'print') {
    if (format === 'pdf') {
      window.location.href = api.malkhanaRegisterUrl(activeSection || 'all');
    } else {
      // Browser print: open the API URL in a new window and let the
      // browser's print dialog render the PDF as a preview-able page.
      window.open(api.malkhanaRegisterUrl(activeSection || 'all'), '_blank');
    }
  }

  // -------- gate: offline -> show centered key loader --------
  if (!isOnline) {
    return <KeyLoader offline />;
  }

  // -------- gate: not authed -> show login --------
  if (!authChecked) {
    return <KeyLoader />;
  }
  if (!user) {
    return <Login onLogin={handleLogin} sessionExpired={sessionExpired} />;
  }

  if (err) {
    return (
      <div style={{ padding: 40, color: 'var(--seal-red)' }}>
        <h2>Could not reach API</h2>
        <pre>{err}</pre>
      </div>
    );
  }
  if (!data) {
    return <KeyLoader />;
  }

  return (
    <>
      <Letterhead
        officer={data.officer}
        user={user}
        onLogout={handleLogout}
        onMenuToggle={() => setSidebarOpen(o => !o)}
        menuOpen={sidebarOpen}
        onHome={goHome}
      />
      {sidebarOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />
      )}
      {deleteToast && (
        <div className="delete-toast" role="status" aria-live="polite">
          <span>🗑</span>
          <span>
            Case <code>{deleteToast.id}</code> deleted
            {deleteToast.movementsRemoved > 0 ? ` (${deleteToast.movementsRemoved} movement${deleteToast.movementsRemoved === 1 ? '' : 's'} also removed)` : ''}.
          </span>
          <button type="button" className="tag-close" onClick={() => setDeleteToast(null)} aria-label="Dismiss">✕</button>
        </div>
      )}
      <div className="app">
        <Sidebar
          active={view}
          onNav={navWith}
          racks={data.racks}
          onRacksChange={onRacksChange}
          onOpenSettings={(tab) => { setSidebarOpen(false); navigate('/settings', { state: tab ? { tab } : {} }); }}
          onOpenSettingsFull={() => { setSidebarOpen(false); navigate('/settings'); }}
          onOpenSectionsManager={() => { setOpenSettings(false); setOpenSectionsManager(true); setSidebarOpen(false); }}
          onOpenSectionsManagerPage={() => { setSidebarOpen(false); navigate('/settings/sections'); }}
          onOpenLocationsPage={() => { setSidebarOpen(false); navigate('/locations'); }}
          onLocationsRoute={location.pathname.startsWith('/locations')}
          onOpenItemTypeManager={() => { setSidebarOpen(false); setOpenItemTypeManager(true); }}
          activeSection={activeSection}
          onSectionFilter={setActiveSection}
          user={user}
          onLogout={handleLogout}
          mobileOpen={sidebarOpen}
          onCloseMobile={() => setSidebarOpen(false)}
          onSettingsRoute={location.pathname.startsWith('/settings')}
        />
        <div className="main">
          <Routes>
            <Route path="/" element={
              <Dashboard
                stats={data.stats}
                movements={data.recentMovements}
                alerts={data.priorityAlerts}
                totalCases={data.cases.length}
                cases={data.cases}
                racks={data.racks}
                user={user}
                onStatClick={onStatClick}
                onOpenTag={setTagCase}
                onOpenTimeline={openTimeline}
                onOpenScan={() => setOpenScan(true)}
                onOpenRegister={() => navigate('/caseproperty/new')}
                onChangeStatus={setChangeCase}
                onDownloadReport={onDownloadReport}
                onLogout={handleLogout}
              />
            } />
            <Route path="/dashboard" element={
              <Dashboard
                stats={data.stats}
                movements={data.recentMovements}
                alerts={data.priorityAlerts}
                totalCases={data.cases.length}
                cases={data.cases}
                racks={data.racks}
                user={user}
                onStatClick={onStatClick}
                onOpenTag={setTagCase}
                onOpenTimeline={openTimeline}
                onOpenScan={() => setOpenScan(true)}
                onOpenRegister={() => navigate('/caseproperty/new')}
                onChangeStatus={setChangeCase}
                onDownloadReport={onDownloadReport}
                onLogout={handleLogout}
              />
            } />
            <Route path="/caseproperty" element={
              <CaseProperty
                cases={data.cases}
                activeSection={activeSection}
                onClearSection={() => setActiveSection(null)}
                setSectionFilter={setActiveSection}
                activeStatus={activeStatus}
                onClearStatus={() => setActiveStatus(null)}
                setStatusFilter={setActiveStatus}
                excludeDisposed={excludeDisposed}
                onClearExcludeDisposed={() => setExcludeDisposed(false)}
                onOpenTag={setTagCase}
                onOpenTimeline={openTimeline}
                onOpenScan={() => setOpenScan(true)}
                onOpenRegister={() => navigate('/caseproperty/new')}
                onChangeStatus={setChangeCase}
                onDownloadReport={onDownloadReport}
                filterDateFrom={filterDateFrom}
                setFilterDateFrom={setFilterDateFrom}
                filterDateTo={filterDateTo}
                setFilterDateTo={setFilterDateTo}
              />
            } />
            <Route path="/caseproperty/new" element={
              <RegisterCaseModal
                open
                asPage
                racks={data.racks}
                user={user}
                onClose={() => navigate('/caseproperty')}
                onCreated={() => { reload(); navigate('/caseproperty'); }}
              />
            } />
            <Route path="/case-property/:item_id" element={
              <CasePropertyDetail refresh={detailRefresh} />
            } />
            <Route path="/movements" element={
              <Movements
                cases={data.cases}
                active={view === 'movements'}
                onOpenScan={() => setOpenScan(true)}
                onOpenChangeStatus={setChangeCase}
                onOpenTag={setTagCase}
              />
            } />
            <Route path="/templates" element={<Templates />} />
            <Route path="/settings" element={
              (() => {
                // Deep-link from the sidebar passes a tab in router state — in
                // that case the page opens in "single" (focused) mode so the
                // tab bar isn't re-shown on top of the focused content (which
                // is what the user complained about on mobile + desktop).
                const stateTab = (location.state as { tab?: 'thresholds' | 'fields' | 'backup' | 'log' | 'movements' | 'movementTypes' } | null)?.tab;
                return (
                  <SettingsModal
                    open
                    asPage
                    single={false}
                    initialTab={stateTab}
                    racks={data.racks}
                    onRacksChange={onRacksChange}
                    onClose={() => navigate('/')}
                    onUpdated={onAlertsUpdated}
                    onOpenSectionsManager={() => setOpenSectionsManager(true)}
                    onOpenItemTypeManager={() => setOpenItemTypeManager(true)}
                  />
                );
              })()
            } />
            <Route path="/settings/sections" element={
              <SectionsManagerModal
                open
                asPage
                racks={data.racks}
                onClose={() => navigate('/settings')}
                onSaved={(racks) => {
                  onRacksChange(racks);
                  setScanFlash({ kind: 'ok', text: 'Section names saved' });
                  setTimeout(() => setScanFlash(null), 2500);
                }}
              />
            } />
            <Route path="/settings/item-types" element={
              <ItemTypeManagerModal
                open
                asPage
                racks={data.racks}
                onClose={() => navigate('/settings')}
                onSaved={() => {
                  setScanFlash({ kind: 'ok', text: 'Item types saved' });
                  setTimeout(() => setScanFlash(null), 2500);
                  reload();
                }}
              />
            } />
            <Route path="/inspection" element={
              <Inspection
                user={user}
                onBack={navWith}
              />
            } />
            <Route path="/locations" element={
              <MalkhanaLocations
                cases={data.cases}
                racks={data.racks}
              />
            } />
            <Route path="/locations/manage" element={
              <ManageSectionsItems
                racks={data.racks}
                onRacksChange={onRacksChange}
              />
            } />
            <Route path="/alerts" element={
              <Alerts
                alerts={data.alerts}
                onOpenSettings={(tab) => { if (tab) setSettingsTab(tab); setSettingsSingle(true); setOpenSettings(true); }}
              />
            } />
            <Route path="*" element={
              <Dashboard
                stats={data.stats}
                movements={data.recentMovements}
                alerts={data.priorityAlerts}
                totalCases={data.cases.length}
                cases={data.cases}
                racks={data.racks}
                user={user}
                onStatClick={onStatClick}
                onOpenTag={setTagCase}
                onOpenTimeline={openTimeline}
                onOpenScan={() => setOpenScan(true)}
                onOpenRegister={() => navigate('/caseproperty/new')}
                onChangeStatus={setChangeCase}
                onDownloadReport={onDownloadReport}
                onLogout={handleLogout}
              />
            } />
          </Routes>
        </div>
      </div>

      <TagModal
        open={!!tagCase}
        data={tagCase}
        onClose={() => setTagCase(null)}
      />
      <TimelineModal
        open={!!tlFir}
        fir={tlFir}
        events={tlEvents}
        onClose={() => setTlFir(null)}
      />
      <ScanModal
        open={openScan}
        onClose={() => setOpenScan(false)}
        onSuccess={(c, recorded) => {
          setScanFlash({ kind: 'ok', text: recorded ? `Recorded movement for ${c.id}` : `Recognised ${c.id}` });
          setTimeout(() => setScanFlash(null), 3000);
          setDetailRefresh(k => k + 1);
          reload();
        }}
      />
      <SettingsModal
        open={openSettings}
        initialTab={settingsTab ?? undefined}
        single={settingsSingle}
        onClose={() => { setOpenSettings(false); setSettingsTab(null); setSettingsSingle(false); }}
        onUpdated={onAlertsUpdated}
        onOpenSectionsManager={() => { setOpenSettings(false); setOpenSectionsManager(true); }}
        onOpenItemTypeManager={() => { setOpenSettings(false); setOpenItemTypeManager(true); }}
      />
      <ChangeStatusModal
        open={!!changeCase}
        caseRow={changeCase}
        onClose={() => setChangeCase(null)}
        onChanged={() => {
          reload();
          setScanFlash({ kind: 'ok', text: 'Status updated · movement logged' });
          setTimeout(() => setScanFlash(null), 3000);
        }}
      />
      <SectionsManagerModal
        open={openSectionsManager}
        racks={data.racks}
        onClose={() => setOpenSectionsManager(false)}
        onSaved={(racks) => {
          onRacksChange(racks);
          setScanFlash({ kind: 'ok', text: 'Section names saved' });
          setTimeout(() => setScanFlash(null), 2500);
        }}
      />
      <ItemTypeManagerModal
        open={openItemTypeManager}
        racks={data.racks}
        onClose={() => setOpenItemTypeManager(false)}
        onSaved={() => {
          setScanFlash({ kind: 'ok', text: 'Item types saved' });
          setTimeout(() => setScanFlash(null), 2500);
          reload();
        }}
      />

      {confirmLogout && (
        <div
          className="overlay open"
          role="dialog"
          aria-modal="true"
          aria-labelledby="logout-confirm-title"
          onClick={e => { if (e.target === e.currentTarget) setConfirmLogout(false); }}
        >
          <div className="form-card" style={{ maxWidth: 380, textAlign: 'center', padding: '26px 26px 22px' }}>
            <div style={{
              width: 46, height: 46, borderRadius: '50%',
              background: 'rgba(179,57,57,0.12)', color: 'var(--seal-red)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              fontSize: 22, margin: '0 auto 12px',
            }} aria-hidden="true">⎋</div>
            <h3 id="logout-confirm-title" style={{ margin: '0 0 6px' }}>Sign out of e-Malkhana?</h3>
            <div className="sub" style={{ marginBottom: 18 }}>
              You are signed in as <b>{user.name}</b> ({user.id}).<br />
              Do you want to end your current session?
            </div>
            <div className="form-actions" style={{ justifyContent: 'center', gap: 10 }}>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setConfirmLogout(false)}
              >Cancel</button>
              <button
                type="button"
                className="btn"
                style={{ background: 'var(--seal-red)', borderColor: 'var(--seal-red)', color: '#fff' }}
                onClick={performLogout}
              >Yes, Sign Out</button>
            </div>
          </div>
        </div>
      )}

      {scanFlash && (
        <div style={{
          position: 'fixed', bottom: 22, right: 22, zIndex: 200,
          background: scanFlash.kind === 'ok' ? 'var(--olive-bg)' : 'var(--seal-red-bg)',
          color: scanFlash.kind === 'ok' ? 'var(--olive)' : 'var(--seal-red)',
          border: '1px solid ' + (scanFlash.kind === 'ok' ? 'var(--olive)' : 'var(--seal-red)'),
          borderRadius: 6, padding: '10px 14px', fontSize: 12.5, fontWeight: 600,
          boxShadow: '0 6px 18px rgba(20,36,61,0.18)',
        }}>
          {scanFlash.text}
        </div>
      )}

      <Footer />
    </>
  );
}
