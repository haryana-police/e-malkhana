import type {
  CaseRow,
  DashboardStats,
  MovementRow,
  AlertRow,
  CaseStatus,
  RackItem,
  User,
} from '../types';
import { RegisterTable } from './RegisterTable';
import {
  FilterButton, FilterPanel, parseDMY,
  type SectionOpt,
} from './FiltersBar';
import { api } from '../api';
import { useState, useMemo, useEffect, useRef } from 'react';
import { jsPDF } from 'jspdf';
import hpLogo from '../assets/hp-logo.jpg';

function shortStationLabel(station: string): string {
  const s = station.trim();
  if (!s) return 'Station';
  return s
    .replace(/^Test Police Station\s*/i, 'Test PS ')
    .replace(/^PS\s+/i, '')
    .replace(/\s+Police Station\s+Panipat$/i, '')
    .replace(/\s+Panipat$/i, '')
    .trim() || s;
}

function exportExcelCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = '\uFEFF' + [headers.map(esc).join(','), ...rows.map(r => r.map(esc).join(','))].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exportSimplePdf(filename: string, title: string, subtitle: string, rows: string[]) {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 36;
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text(title, margin, 44);
  doc.setFontSize(9.5);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(90);
  doc.text(subtitle, margin, 60);
  doc.setDrawColor(200);
  doc.line(margin, 68, pageW - margin, 68);
  doc.setTextColor(20);
  let y = 86;
  doc.setFontSize(9);
  if (rows.length === 0) {
    doc.text('No matching entries.', margin, y);
  } else {
    for (const line of rows) {
      const wrapped = doc.splitTextToSize(line, pageW - margin * 2);
      if (y + wrapped.length * 13 > pageH - margin) {
        doc.addPage();
        y = margin + 8;
      }
      doc.text(wrapped, margin, y);
      y += wrapped.length * 13 + 6;
    }
  }
  doc.save(filename);
}

interface Props {
  stats: DashboardStats;
  movements: MovementRow[];
  alerts: AlertRow[];
  totalCases: number;
  cases: CaseRow[];
  racks: RackItem[];
  user?: User | null;
  onStatClick: (target: 'all' | 'pending' | 'expert' | 'fsl' | 'transfer' | 'inspection') => void;
  onOpenTag: (c: CaseRow) => void;
  onOpenTimeline: (fir: string) => void;
  onOpenScan: () => void;
  onOpenRegister: () => void;
  onChangeStatus: (c: CaseRow) => void;
  onDownloadReport: (format: 'xlsx' | 'pdf' | 'html') => void;
  onLogout?: () => void;
}

type TileId = 'all' | 'pending' | 'expert' | 'fsl' | 'transfer' | 'inspection';

interface TileSpec {
  id: TileId;
  label: string;
  value: string;
  foot: string;
  urgent?: boolean;
  hint: string;   // visible hint on hover
}

export function Dashboard({
  stats, movements, alerts, totalCases, cases, racks, user,
  onStatClick, onOpenTag, onOpenTimeline,
  onOpenScan, onOpenRegister, onChangeStatus, onDownloadReport, onLogout,
}: Props) {
  const [deskOpen, setDeskOpen] = useState(false);
  const deskRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!deskOpen) return;
    const onDocClick = (ev: MouseEvent) => {
      if (deskRef.current && !deskRef.current.contains(ev.target as Node)) {
        setDeskOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setDeskOpen(false); };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [deskOpen]);
  const MOVE_PAGE_SIZE = 5;
  const [movePage, setMovePage] = useState(1);
  const [bottomTab, setBottomTab] = useState<'cases' | 'moves' | 'alerts'>('cases');
  const [dashQuery, setDashQuery] = useState('');

  // ---- filter state (shared with Case Property via FiltersBar) ----
  const [showFilters, setShowFilters] = useState(false);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [selSections, setSelSections] = useState<string[]>([]);
  const [selStatuses, setSelStatuses] = useState<CaseStatus[]>([]);
  const [notSelected, setNotSelected] = useState(false);

  // Location filter options = the canonical Malkhana section list from the
  // server (data.racks), NOT the distinct sections found in the current
  // cases.  Building from `racks` means every location shows up — including
  // ones with 0 items (e.g. a freshly added "G · excise") and any new
  // section the user creates later.  They appear automatically on reload.
  const sectionOptions: SectionOpt[] = useMemo(() => {
    return (racks || [])
      .slice()
      .sort((a, b) =>
        (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
        a.letter.length - b.letter.length ||
        a.letter.localeCompare(b.letter))
      .map(r => ({
        letter: r.letter,
        name: r.name,
        label: `${r.letter.replace('PART ', '')} · ${r.name}`,
      }));
  }, [racks]);

  const filtered = useMemo(() => {
    let out = cases;
    if (selSections.length) out = out.filter(c => selSections.includes(c.section));
    if (notSelected) out = out.filter(c => !c.section || !c.sectionName);
    if (selStatuses.length) out = out.filter(c => selStatuses.includes(c.status));
    const from = parseDMY(dateFrom);
    const to = parseDMY(dateTo);
    if (from || to) {
      out = out.filter(c => {
        if (!c.firDate) return false;
        const t = Date.parse(c.firDate + 'T00:00:00');
        if (isNaN(t)) return false;
        if (from && t < Date.parse(from + 'T00:00:00')) return false;
        if (to && t > Date.parse(to + 'T23:59:59')) return false;
        return true;
      });
    }
    return out;
  }, [cases, selSections, selStatuses, notSelected, dateFrom, dateTo]);

  // "Recent Movement Activity" should follow the active filter too — fetch
  // movements for just the filtered case ids whenever the set changes.
  const [filteredMovements, setFilteredMovements] = useState<MovementRow[]>(movements);
  useEffect(() => {
    let alive = true;
    const ids = filtered.map(c => c.id);
    // No filter (or no cases): reuse the station-wide recent movements from
    // the boot payload so we don't double-fetch.
    if (ids.length === cases.length || ids.length === 0) {
      setFilteredMovements(movements);
      return;
    }
    api.movementsFor(ids, 50)
      .then(rows => { if (alive) setFilteredMovements(rows); })
      .catch(() => { if (alive) setFilteredMovements(movements); });
    return () => { alive = false; };
  }, [filtered, cases.length, movements]);

  // Stat tiles recompute from the filtered set so every number on the
  // dashboard reflects the active date/section/status filter.
  const num = (s: CaseStatus) => filtered.filter(c => c.status === s).length;
  const filteredStats = {
    totalProperty: filtered.length,
    pendingDisposal: filtered.filter(c => c.status !== 'Disposed').length,
    expertPending: num('Expert Opinion Pending'),
    withFSL: num('With FSL'),
    transfers: num('Transfer'),
  };

  const activeCount =
    ((dateFrom || dateTo) ? 1 : 0) +
    (selSections.length ? 1 : 0) +
    (selStatuses.length ? 1 : 0) +
    (notSelected ? 1 : 0);

  const dateText =
    dateFrom && dateTo ? `${dateFrom} → ${dateTo}`
      : dateFrom ? `from ${dateFrom}`
        : dateTo ? `until ${dateTo}` : '';

  function clearAll() {
    setDateFrom(''); setDateTo(''); setSelSections([]); setSelStatuses([]); setNotSelected(false);
    setShowFilters(false);
  }
  function toggleSection(letter: string) {
    setSelSections(p => p.includes(letter) ? p.filter(x => x !== letter) : [...p, letter]);
  }
  function toggleNotSelected() {
    setNotSelected(p => !p);
  }
  function toggleStatus(s: CaseStatus) {
    setSelStatuses(p => p.includes(s) ? p.filter(x => x !== s) : [...p, s]);
  }

  const filterButton = (
    <FilterButton activeCount={activeCount} open={showFilters} onToggle={() => setShowFilters(o => !o)} />
  );
  const filterPanel = showFilters && (
    <FilterPanel
      dateFrom={dateFrom} setDateFrom={setDateFrom}
      dateTo={dateTo} setDateTo={setDateTo}
      sectionOptions={sectionOptions}
      selSections={selSections} toggleSection={toggleSection}
      selStatuses={selStatuses} toggleStatus={toggleStatus}
      notSelected={notSelected} toggleNotSelected={toggleNotSelected}
      onClearAll={clearAll}
      onClose={() => setShowFilters(false)}
    />
  );

  const searchedMovements = useMemo(() => {
    const q = dashQuery.trim().toLowerCase();
    if (!q) return filteredMovements;
    return filteredMovements.filter(m =>
      `${m.fir || ''} ${m.item || ''} ${m.movement || ''} ${m.by || ''} ${m.time || ''}`.toLowerCase().includes(q)
    );
  }, [filteredMovements, dashQuery]);

  const searchedAlerts = useMemo(() => {
    const q = dashQuery.trim().toLowerCase();
    if (!q) return alerts;
    return alerts.filter(a =>
      `${a.title || ''} ${a.desc || ''} ${a.caseId || ''} ${a.category || ''} ${a.days || ''}`.toLowerCase().includes(q)
    );
  }, [alerts, dashQuery]);

  const moveTotalPages = Math.max(1, Math.ceil(searchedMovements.length / MOVE_PAGE_SIZE));
  const moveSafePage = Math.min(movePage, moveTotalPages);
  const moveShown = searchedMovements.slice((moveSafePage - 1) * MOVE_PAGE_SIZE, moveSafePage * MOVE_PAGE_SIZE);

  function fmtMoveTime(t: string): string {
    if (t && /^\d{4}-\d{2}-\d{2}T/.test(t)) {
      const d = new Date(t);
      if (!isNaN(d.getTime())) {
        return d.toLocaleString('en-IN', {
          day: '2-digit', month: 'short', year: 'numeric',
          hour: '2-digit', minute: '2-digit', hour12: true,
        });
      }
    }
    return t || '';
  }

  function downloadMovements(format: 'xlsx' | 'pdf') {
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'xlsx') {
      exportExcelCsv(
        `e-malkhana-movements-${stamp}.csv`,
        ['#', 'FIR / DD No.', 'Item', 'Movement', 'By', 'Time'],
        searchedMovements.map((m, i) => [i + 1, m.fir, m.item, m.movement, m.by, fmtMoveTime(m.time)]),
      );
    } else {
      exportSimplePdf(
        `e-malkhana-movements-${stamp}.pdf`,
        'e-Malkhana — Recent Movements',
        `${stats.station || ''} · Generated ${stamp} · ${searchedMovements.length} entries`,
        searchedMovements.map((m, i) => `${i + 1}. ${m.fir} | ${m.item} | ${m.movement} | By: ${m.by} | ${fmtMoveTime(m.time)}`),
      );
    }
  }

  function downloadAlerts(format: 'xlsx' | 'pdf') {
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'xlsx') {
      exportExcelCsv(
        `e-malkhana-alerts-${stamp}.csv`,
        ['#', 'Level', 'Title', 'Detail', 'Status / Days'],
        searchedAlerts.map((a, i) => [i + 1, (a.level || '').toUpperCase(), a.title, a.desc, a.days]),
      );
    } else {
      exportSimplePdf(
        `e-malkhana-alerts-${stamp}.pdf`,
        'e-Malkhana — Priority Alerts',
        `${stats.station || ''} · Generated ${stamp} · ${searchedAlerts.length} alerts`,
        searchedAlerts.map((a, i) => `${i + 1}. [${(a.level || 'URGENT').toUpperCase()}] ${a.title} — ${a.desc} (${a.days})`),
      );
    }
  }
  const tiles: TileSpec[] = [
    { id: 'all',        label: 'Total Case Property',     value: String(filteredStats.totalProperty), foot: 'Across all sections', hint: 'Open the full Case Property register' },
    { id: 'pending',    label: 'Pending Disposal',        value: String(filteredStats.pendingDisposal), foot: 'All stages except Disposed', urgent: true, hint: 'Show all cases except those with status "Disposed"' },
    { id: 'expert',     label: 'Expert Opinion Pending',  value: String(filteredStats.expertPending),   foot: 'Viscera / chemical samples', hint: 'Show only cases with status "Expert Opinion Pending"' },
    { id: 'fsl',        label: 'With FSL',                value: String(filteredStats.withFSL),         foot: 'Sent, report awaited', hint: 'Show only cases with status "With F. S. L."' },
    { id: 'transfer',   label: 'Transfer',               value: String(filteredStats.transfers ?? 0),  foot: 'In transit between locations', hint: 'Show only cases currently marked "Transfer"' },
    { id: 'inspection', label: 'Inspection Due',          value: stats.inspectionDue,           foot: 'Quarterly malkhana check', urgent: true, hint: 'Open the Alerts page' },
  ];

  return (
    <div className="view active" id="view-dashboard">
      <div className="page-head">
        <h1>Malkhana Dashboard</h1>
        {(user?.station || stats.station || user?.designation) && (() => {
          const fullStation = user?.station || stats.station || '';
          const shortStation = shortStationLabel(fullStation);
          const roleShort = user?.designation
            ? (/malkhana\s*moharrir|\bmm\b/i.test(user.designation)
                ? 'MM'
                : /\bsho\b/i.test(user.designation)
                  ? 'SHO'
                  : /\bdev\b|developer/i.test(user.designation)
                    ? 'DEV'
                    : user.designation)
            : '';
          return (
            <div className="desk-anchor" ref={deskRef}>
              <button
                type="button"
                className={`desk-pill${deskOpen ? ' open' : ''}`}
                onClick={() => setDeskOpen(v => !v)}
                aria-expanded={deskOpen}
                aria-haspopup="menu"
                title={user ? `Active desk: ${user.name} · ${fullStation}` : fullStation}
              >
                <span className="desk-shield" aria-hidden="true">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M12 2L4 5v6c0 5 3.5 9.7 8 11 4.5-1.3 8-6 8-11V5l-8-3z" />
                    <circle cx="12" cy="11" r="2.5" />
                  </svg>
                  <span className="desk-live" />
                </span>
                <span className="desk-pill-label">{shortStation}</span>
                <span className="desk-chev" aria-hidden="true">▾</span>
              </button>

              {deskOpen && (
                <div className="desk-menu" role="menu">
                  <div className="dm-top">
                    <div className="dm-head">
                      <img src={hpLogo} alt="Haryana Police" className="dm-emblem" />
                      <div className="dm-head-text">
                        <div className="dm-desk-row">
                          <span className="dm-desk-lbl">ACTIVE DESK</span>
                          {roleShort && <span className="dm-role-badge">{roleShort}</span>}
                        </div>
                        {user && (
                          <div className="dm-officer-sub">
                            {user.name}{user.id ? ` · ${user.id}` : ''}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="dm-unit-box">
                      <div className="dm-unit-lbl">Assigned Unit / Station</div>
                      <div className="dm-unit-val">{fullStation || '—'}</div>
                    </div>
                  </div>
                  {onLogout && (
                    <div className="dm-actions">
                      <button
                        type="button"
                        className="dm-item"
                        role="menuitem"
                        onClick={() => { setDeskOpen(false); onLogout(); }}
                      >
                        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                          <polyline points="16 17 21 12 16 7" />
                          <line x1="21" y1="12" x2="9" y2="12" />
                        </svg>
                        <span>Sign Out</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}
      </div>

      {/* Active-filter summary chips */}
      {activeCount > 0 && (
        <div className="section-banner" style={{ background: 'rgba(140,122,84,0.10)', borderColor: 'var(--khaki)' }}>
          Filters active:{' '}
          {dateText && (
            <span className="cfp-chip">Date: <b>{dateText}</b>
              <button className="section-banner-clear" onClick={() => { setDateFrom(''); setDateTo(''); }}>×</button>
            </span>
          )}
          {selSections.map(sec => {
            const o = sectionOptions.find(x => x.letter === sec);
            return (
              <span key={sec} className="cfp-chip">{o ? o.label : sec}
                <button className="section-banner-clear" onClick={() => toggleSection(sec)}>×</button>
              </span>
            );
          })}
          {selStatuses.map(st => (
            <span key={st} className="cfp-chip">{st}
              <button className="section-banner-clear" onClick={() => toggleStatus(st)}>×</button>
            </span>
          ))}
          {notSelected && (
            <span className="cfp-chip">Not Assigned
              <button className="section-banner-clear" onClick={toggleNotSelected}>×</button>
            </span>
          )}
          <button className="section-banner-clear" onClick={clearAll}>Clear all</button>
        </div>
      )}

      <div className="stat-row">
        {tiles.map(t => (
          <button
            key={t.id}
            type="button"
            className={`stat-tile clickable${t.urgent ? ' urgent' : ''}`}
            title={t.hint}
            onClick={() => onStatClick(t.id)}
          >
            <div className="label">{t.label}</div>
            <div className={`value${t.urgent ? ' urgent' : ''}`}>{t.value}</div>
            <div className="foot">{t.foot}</div>
            <div className="stat-tile-arrow" aria-hidden="true">→</div>
          </button>
        ))}
      </div>

      {/* Tabbed bottom panel: Case Property | Recent Movements | Priority Alerts */}
      <div className="panel dash-tab-panel">
        <div className="dash-tabs-bar">
          <div className="dash-tabs" role="tablist" aria-label="Dashboard sections">
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'cases'}
              className={`dash-tab${bottomTab === 'cases' ? ' active' : ''}`}
              onClick={() => setBottomTab('cases')}
            >
              Case Property <span className="dash-tab-count">({filtered.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'moves'}
              className={`dash-tab${bottomTab === 'moves' ? ' active' : ''}`}
              onClick={() => setBottomTab('moves')}
            >
              Recent Movements <span className="dash-tab-count">({searchedMovements.length})</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bottomTab === 'alerts'}
              className={`dash-tab${bottomTab === 'alerts' ? ' active' : ''}`}
              onClick={() => setBottomTab('alerts')}
            >
              Priority Alerts <span className="dash-tab-count">({searchedAlerts.length})</span>
            </button>
          </div>
          <div className="dash-tab-cta-wrap">
            {bottomTab === 'alerts' && (
              <a
                href="#"
                className="dash-tab-link"
                onClick={e => { e.preventDefault(); onStatClick('inspection'); }}
              >
                View all →
              </a>
            )}
            <button className="dash-cta-scan" type="button" onClick={onOpenScan}>
              <span aria-hidden="true">▣</span> Scan QR Tag
            </button>
            <button className="dash-cta-register" type="button" onClick={onOpenRegister}>
              <span aria-hidden="true">＋</span> Register New
            </button>
          </div>
        </div>

        <div className="dash-tab-body">
          {bottomTab === 'cases' && (
            <RegisterTable
              cases={filtered}
              compact
              externalQuery={dashQuery}
              onExternalQueryChange={q => { setDashQuery(q); setMovePage(1); }}
              filterButton={filterButton}
              filterPanel={filterPanel}
              onOpenTag={onOpenTag}
              onOpenTimeline={onOpenTimeline}
              onOpenScan={onOpenScan}
              onOpenRegister={onOpenRegister}
              onChangeStatus={onChangeStatus}
              onDownloadReport={onDownloadReport}
            />
          )}

          {bottomTab === 'moves' && (
            <>
              {filterPanel}
              <div className="scan-bar">
                <input
                  className="scan-bar-filter"
                  placeholder="Search movements by FIR/DD, item, location, officer…"
                  value={dashQuery}
                  onChange={e => { setDashQuery(e.target.value); setMovePage(1); }}
                />
                <button
                  type="button"
                  className="search-btn"
                  title="Search"
                  aria-label="Search"
                  onClick={() => setMovePage(1)}
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="7" />
                    <line x1="20" y1="20" x2="16.2" y2="16.2" />
                  </svg>
                </button>
                {filterButton}
                <button
                  type="button"
                  className="btn small btn-excel"
                  onClick={() => downloadMovements('xlsx')}
                  title="Download filtered movements as Excel (CSV)"
                ><span className="rt-dl-full">⬇ Excel</span><span className="rt-dl-short">XLS</span></button>
                <button
                  type="button"
                  className="btn small btn-pdf"
                  onClick={() => downloadMovements('pdf')}
                  title="Download filtered movements as PDF"
                ><span className="rt-dl-full">⬇ PDF</span><span className="rt-dl-short">PDF</span></button>
              </div>
              {moveTotalPages > 1 && (
                <div className="rt-pager">
                  <button className="pg-btn" disabled={moveSafePage === 1} onClick={() => setMovePage(p => Math.max(1, p - 1))} title="Previous">‹ Prev</button>
                  {Array.from({ length: moveTotalPages }, (_, i) => i + 1)
                    .filter(p => p === 1 || p === moveTotalPages || (p >= moveSafePage - 2 && p <= moveSafePage + 2))
                    .map((p, idx, arr) => (
                      <span key={p} style={{ display: 'inline-flex', alignItems: 'center' }}>
                        {idx > 0 && p !== arr[idx - 1] + 1 && <span className="pg-ellipsis">…</span>}
                        <button className={`pg-btn${p === moveSafePage ? ' active' : ''}`} onClick={() => setMovePage(p)}>{p}</button>
                      </span>
                    ))}
                  <button className="pg-btn" disabled={moveSafePage === moveTotalPages} onClick={() => setMovePage(p => Math.min(moveTotalPages, p + 1))} title="Next">Next ›</button>
                  <span className="pg-info">Page {moveSafePage} of {moveTotalPages} · {searchedMovements.length} entries</span>
                </div>
              )}
              <div style={{ overflowX: 'auto' }}>
                <table>
                  <thead>
                    <tr>
                      <th className="col-sno">#</th>
                      <th>FIR / DD No.</th>
                      <th>Item</th>
                      <th>Movement</th>
                      <th>By</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {moveShown.length === 0 ? (
                      <tr>
                        <td colSpan={6} style={{ textAlign: 'center', color: 'var(--slate-soft)', padding: '16px 10px' }}>
                          {dashQuery.trim() ? 'No matching movement entries.' : 'No recent movement entries.'}
                        </td>
                      </tr>
                    ) : moveShown.map((m, idx) => {
                      let timeText = m.time;
                      if (m.time && /^\d{4}-\d{2}-\d{2}T/.test(m.time)) {
                        const d = new Date(m.time);
                        if (!isNaN(d.getTime())) {
                          timeText = d.toLocaleString('en-IN', {
                            day: '2-digit', month: 'short', year: 'numeric',
                            hour: '2-digit', minute: '2-digit', hour12: true,
                          });
                        }
                      }
                      return (
                        <tr key={m.fir + m.time + idx}>
                          <td className="col-sno">{(moveSafePage - 1) * MOVE_PAGE_SIZE + idx + 1}</td>
                          <td className="fir">{m.fir}</td>
                          <td>{m.item}</td>
                          <td>{m.movement}</td>
                          <td>{m.by}</td>
                          <td style={{ whiteSpace: 'nowrap' }}>{timeText}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {bottomTab === 'alerts' && (
            <>
              {filterPanel}
              <div className="scan-bar">
                <input
                  className="scan-bar-filter"
                  placeholder="Search alerts by FIR/DD, title, detail…"
                  value={dashQuery}
                  onChange={e => setDashQuery(e.target.value)}
                />
                <button
                  type="button"
                  className="search-btn"
                  title="Search"
                  aria-label="Search"
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="7" />
                    <line x1="20" y1="20" x2="16.2" y2="16.2" />
                  </svg>
                </button>
                {filterButton}
                <button
                  type="button"
                  className="btn small btn-excel"
                  onClick={() => downloadAlerts('xlsx')}
                  title="Download filtered alerts as Excel (CSV)"
                ><span className="rt-dl-full">⬇ Excel</span><span className="rt-dl-short">XLS</span></button>
                <button
                  type="button"
                  className="btn small btn-pdf"
                  onClick={() => downloadAlerts('pdf')}
                  title="Download filtered alerts as PDF"
                ><span className="rt-dl-full">⬇ PDF</span><span className="rt-dl-short">PDF</span></button>
              </div>
              <div className="dash-alert-list">
                {searchedAlerts.length === 0 ? (
                  <div className="dash-alert-empty">
                    {dashQuery.trim() ? 'No matching alerts.' : 'No active alerts. All items within threshold.'}
                  </div>
                ) : searchedAlerts.map((a, i) => (
                  <div key={i} className={`dash-alert-row${a.level === 'warn' ? ' warn' : ''}`}>
                    <div className="dash-alert-main">
                      <span className="dash-alert-title">{a.title}</span>
                      <span className="dash-alert-sep">·</span>
                      <span className="dash-alert-desc">{a.desc}</span>
                    </div>
                    <span className={`dash-alert-days${a.level === 'warn' ? ' warn' : ''}`}>{a.days}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Reference data: kept for internal use (no UI shown) */}
      <span style={{ display: 'none' }} data-total={totalCases}></span>
    </div>
  );
}
