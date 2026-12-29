import { Fragment, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import type { CaseRow, CaseStatus } from '../types';

const MOBILE_MQ = '(max-width: 768px)';

function useIsMobile(): boolean {
  // SSR-safe default = false. Hydrate from current matchMedia state, then
  // subscribe to breakpoint changes so re-sizing the window keeps the layout
  // correct (e.g. rotating a tablet splits/joins the layout live).
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia(MOBILE_MQ).matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia(MOBILE_MQ);
    const onChange = () => setIsMobile(mq.matches);
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else mq.addListener(onChange);                // Safari < 14 fallback
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', onChange);
      else mq.removeListener(onChange);
    };
  }, []);
  return isMobile;
}

interface Props {
  cases: CaseRow[];
  compact?: boolean;                 // Dashboard: cap rows + show "view all" link
  activeSection?: string | null;
  onClearSection?: () => void;
  activeStatus?: CaseStatus | null;
  onClearStatus?: () => void;
  excludeDisposed?: boolean;
  onClearExcludeDisposed?: () => void;
  onOpenTag?: (c: CaseRow) => void;
  onOpenTimeline?: (fir: string) => void;
  onOpenScan?: () => void;
  onChangeStatus?: (c: CaseRow) => void;
  onDownloadReport?: (format: 'xlsx' | 'pdf' | 'html', ids?: string[]) => void;
  externalQuery?: string;
  onExternalQueryChange?: (q: string) => void;
  onOpenRegister?: () => void;
  // Optional shared Filters slot (rendered in the register header + below it).
  // Used by the Dashboard and Case Property pages for date-wise / section-wise
  // / status-wise filtering. When omitted, the register renders as before.
  filterButton?: React.ReactNode;
  filterPanel?: React.ReactNode;
};

function statusClass(s: CaseStatus): string {
  switch (s) {
    case 'Seized':                  return 'seized';
    case 'Expert Opinion Pending':  return 'expert';
    case 'In Malkhana':             return 'malkhana';
    case 'With FSL':                return 'fsl';
    case 'In Court':                return 'court';
    case 'Disposed':                return 'disposed';
    case 'Transfer':                return 'transfer';
  }
}

const ALL_STATUSES: CaseStatus[] = [
  'Seized', 'Expert Opinion Pending', 'In Malkhana', 'With FSL',
  'In Court', 'Disposed', 'Transfer',
];

// ---- Column model for the Case Property Register -------------------------
type ColKey =
  | 'sno' | 'id' | 'firDate' | 'usSection'
  | 'category' | 'location' | 'receivedBy'
  | 'lastMovement' | 'status' | 'actions';

interface ColumnDef {
  key: ColKey;
  label: string;
  className?: string;
  locked?: boolean;                 // S.NO + Actions stay put
  render: (c: CaseRow, i: number) => React.ReactNode;
}

// Statutory order: S.No · FIR/DD No. · FIR Date · Section (U/S) ·
// Category of Item · Location · Received By (Moharrir) · Last Movement
// Date · Status · Action.
const DEFAULT_ORDER: ColKey[] = [
  'sno', 'id', 'firDate', 'usSection',
  'category', 'location', 'receivedBy',
  'lastMovement', 'status', 'actions',
];

// U/S (legal section) — "BNS 101 — Murder · NDPS 20 — Possession of
// cannabis · …".  Picks up the new "ACT:N" multi-act format from the
// Register picker (BNS:101, IPC:304A, NDPS:20, POCSO:6 …).  Legacy rows
// stored as bare "101" continue to display as "BNS 101" since the old
// picker was BNS-only.
function sectionDisplay(s: string): string {
  const str = String(s).trim();
  const m = str.match(/^([A-Z]{2,10}):(\S+)$/);
  if (m) return `${m[1]} ${m[2]}`;
  if (/^[a-zA-Z]/.test(str)) return str;   // already-prefixed ("BNS 101" / "Cr.P.C.")
  return `BNS ${str}`;
}
function usSectionText(c: CaseRow): string {
  if (c.legalSections && c.legalSections.length) {
    return c.legalSections
      .map((s, i) => {
        const title = c.legalSectionsTitles && c.legalSectionsTitles[i] ? ' — ' + c.legalSectionsTitles[i] : '';
        return `${sectionDisplay(s)}${title}`;
      })
      .join(' · ');
  }
  if (c.legalSection) {
    const title = c.legalSectionTitle ? ' — ' + c.legalSectionTitle : '';
    return `${sectionDisplay(c.legalSection)}${title}`;
  }
  if ((c as any).usSections) {
    return String((c as any).usSections);
  }
  return '';
}

function isOtherMalkhanaRow(c: CaseRow): boolean {
  if (/dusra\s*malkhana|other\s*malkhana/i.test(c.sectionName || '')) return true;
  const anyC = c as any;
  if (typeof anyC.physicalStorage === 'string' && /^other\s*malkhana/i.test(anyC.physicalStorage.trim())) return true;
  if (Array.isArray(anyC.fields)) {
    return anyC.fields.some((f: any) =>
      (f?.key === 'other_malkhana_station' || f?.key === 'other_malkhana_fir') &&
      String(f?.value || '').trim() !== ''
    );
  }
  return false;
}

function getOtherMalkhanaStation(c: CaseRow): string {
  const anyC = c as any;
  if (Array.isArray(anyC.fields)) {
    const hit = anyC.fields.find((f: any) => f?.key === 'other_malkhana_station' && String(f?.value || '').trim() !== '');
    if (hit) return String(hit.value).trim();
  }
  if (typeof anyC.physicalStorage === 'string' && /^other\s*malkhana\s*:/i.test(anyC.physicalStorage.trim())) {
    return anyC.physicalStorage.replace(/^other\s*malkhana\s*:\s*/i, '').trim();
  }
  return '';
}

function StatusCell({ c }: { c: CaseRow }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const lastHoverRef = useRef(0);

  const showOther = c.status === 'In Malkhana' && isOtherMalkhanaRow(c);
  const activeSplits = Array.isArray(c.splitStatuses) ? c.splitStatuses : [];
  const hasMulti = activeSplits.length >= 2;

  function openHover(fromHover = false) {
    if (!hasMulti || !wrapRef.current) return;
    if (fromHover) lastHoverRef.current = Date.now();
    const rect = wrapRef.current.getBoundingClientRect();
    const popWidth = 270;
    const left = Math.max(10, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 10));
    const estHeight = 52 + activeSplits.length * 46;
    const openUp = rect.bottom + estHeight + 12 > window.innerHeight && rect.top > estHeight;
    setPos({
      top: openUp ? Math.max(10, rect.top - estHeight - 6) : rect.bottom + 6,
      left,
    });
    setOpen(true);
  }

  return (
    <td className="col-status">
      <div
        ref={wrapRef}
        className={`st-wrap${hasMulti ? ' has-multi' : ''}`}
        onMouseEnter={() => openHover(true)}
        onMouseLeave={() => setOpen(false)}
        onClick={e => {
          if (!hasMulti) return;
          e.stopPropagation();
          if (open && Date.now() - lastHoverRef.current < 350) return;
          if (open) setOpen(false);
          else openHover(false);
        }}
      >
        {showOther ? (
          <span
            className="stamp s-seized"
            style={{ color: '#9a5b08', background: '#fff4df', borderColor: '#d9b06c' }}
            title={getOtherMalkhanaStation(c) ? `Other Malkhana: ${getOtherMalkhanaStation(c)}` : 'Stored in another police station malkhana'}
          >
            Other Malkhana
          </span>
        ) : (
          <span className={`stamp ${statusClass(c.status)}`} title={hasMulti ? undefined : c.status}>
            {shortStatusLabel(c.status)}
          </span>
        )}
        {hasMulti && (
          <span className="st-more">+{activeSplits.length - 1} more</span>
        )}
      </div>
      {open && hasMulti && pos && createPortal(
        <div
          className="st-popover"
          style={{ top: pos.top, left: pos.left }}
          onMouseEnter={() => setOpen(true)}
          onMouseLeave={() => setOpen(false)}
          onClick={e => e.stopPropagation()}
        >
          <div className="st-popover-head">
            <span>{activeSplits.length} Active Splits</span>
            <span>{c.itemId || c.id}</span>
          </div>
          {activeSplits.map((sp, i) => (
            <div key={i} className="st-popover-row">
              <div className="st-pop-left">
                <div className="st-pop-title">{sp.title}</div>
                <div className="st-pop-meta">
                  {[sp.qty, sp.toLocation].filter(Boolean).join(' · ') || '—'}
                </div>
              </div>
              <span className={`stamp ${statusClass(sp.status as CaseStatus)}`}>
                {shortStatusLabel(sp.status as CaseStatus)}
              </span>
            </div>
          ))}
        </div>,
        document.body
      )}
    </td>
  );
}

function groupChipsByAct(chips: { code: string; title: string }[]): { act: string; nums: string[] }[] {
  const map = new Map<string, string[]>();
  for (const ch of chips) {
    const code = ch.code.trim();
    const m = code.match(/^([A-Za-z][A-Za-z0-9./ -]*?)\s+(\S+)$/);
    const act = m ? m[1].trim() : 'Other';
    const num = m ? m[2].trim() : code;
    if (!map.has(act)) map.set(act, []);
    map.get(act)!.push(num);
  }
  return Array.from(map.entries()).map(([act, nums]) => ({ act, nums }));
}

function SectionChipsCell({ chips, caseKey }: { chips: { code: string; title: string }[]; caseKey: string }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const lastHoverRef = useRef(0);

  function openPopover(fromHover = false) {
    if (fromHover) lastHoverRef.current = Date.now();
    const el = wrapRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      const popWidth = 265;
      const left = Math.max(10, Math.min(rect.left, window.innerWidth - popWidth - 10));
      const groupsCount = groupChipsByAct(chips).length;
      const estHeight = Math.min(260, 48 + Math.max(chips.length, groupsCount) * 28);
      const openUp = rect.bottom + estHeight + 12 > window.innerHeight && rect.top > estHeight;
      setPos({
        top: openUp ? Math.max(10, rect.top - estHeight - 6) : rect.bottom + 6,
        left,
      });
    }
    setOpen(true);
  }

  function togglePopover() {
    if (open && Date.now() - lastHoverRef.current < 350) return;
    if (open) setOpen(false);
    else openPopover(false);
  }

  useEffect(() => {
    if (!open) return;
    const onDocClick = (ev: MouseEvent) => {
      const t = ev.target as Node;
      if (wrapRef.current?.contains(t) || popRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setOpen(false); };
    const onScrollOrResize = () => setOpen(false);
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [open]);

  if (!chips.length) return <td className="us-section">—</td>;

  const groups = groupChipsByAct(chips);
  const isGrouped = chips.length > 2;
  const visible = isGrouped ? groups.slice(0, 2) : [];
  const hiddenCount = isGrouped ? groups.length - visible.length : 0;

  return (
    <td className="us-section">
      <div
        className="us-pop-anchor"
        ref={wrapRef}
        onMouseEnter={() => openPopover(true)}
        onMouseLeave={() => setOpen(false)}
        onClick={e => { e.stopPropagation(); togglePopover(); }}
      >
        <div className="us-chip-list">
          {!isGrouped ? (
            chips.map((ch, idx) => (
              <span key={idx} className="us-chip" style={{ cursor: 'pointer' }}>{ch.code}</span>
            ))
          ) : (
            <>
              {visible.map(g => (
                <button
                  key={g.act}
                  type="button"
                  className="us-chip us-chip-group"
                >
                  {g.act} <b>({g.nums.length})</b>
                </button>
              ))}
              {hiddenCount > 0 && (
                <button
                  type="button"
                  className="us-chip us-chip-more"
                >
                  +{hiddenCount} more
                </button>
              )}
            </>
          )}
        </div>
        {open && pos && createPortal(
          <div
            ref={popRef}
            className="us-popover us-popover-portal"
            role="dialog"
            aria-label={`Sections for ${caseKey}`}
            style={{ top: pos.top, left: pos.left, width: 265 }}
            onMouseEnter={() => setOpen(true)}
            onMouseLeave={() => setOpen(false)}
            onClick={e => e.stopPropagation()}
          >
            <div className="us-popover-head">
              <span>{groups.length} {groups.length === 1 ? 'Act' : 'Acts'} · {chips.length} {chips.length === 1 ? 'Section' : 'Sections'}</span>
              <span>{caseKey}</span>
            </div>
            {isGrouped ? (
              groups.map(g => (
                <div key={g.act} className="us-popover-row">
                  <b>{g.act} ({g.nums.length}):</b> {g.nums.join(', ')}
                </div>
              ))
            ) : (
              chips.map((ch, i) => (
                <div key={i} className="us-popover-row">
                  <b>{ch.code}</b>
                  {ch.title && ch.title !== ch.code ? ` — ${ch.title.replace(/^[^—]+—\s*/, '')}` : ''}
                </div>
              ))
            )}
          </div>,
          document.body
        )}
      </div>
    </td>
  );
}

function usSectionChips(c: CaseRow): { code: string; title: string }[] {
  if (c.legalSections && c.legalSections.length) {
    return c.legalSections.map((s, i) => {
      const code = sectionDisplay(s);
      const t = c.legalSectionsTitles && c.legalSectionsTitles[i] ? c.legalSectionsTitles[i] : '';
      return { code, title: t ? `${code} — ${t}` : code };
    });
  }
  if (c.legalSection) {
    const code = sectionDisplay(c.legalSection);
    const t = c.legalSectionTitle || '';
    return [{ code, title: t ? `${code} — ${t}` : code }];
  }
  if ((c as any).usSections) {
    const raw = String((c as any).usSections).trim();
    if (raw) {
      return raw.split(/\s*[,·|]\s*/).filter(Boolean).map(p => ({ code: p, title: p }));
    }
  }
  return [];
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function formatShortDate(iso?: string): string {
  if (!iso) return '—';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso;
  const mo = parseInt(m[2], 10);
  if (mo < 1 || mo > 12) return iso;
  return `${m[3]} ${SHORT_MONTHS[mo - 1]} ${m[1]}`;
}
function shortStatusLabel(s: CaseStatus): string {
  return s === 'Expert Opinion Pending' ? 'Expert Pending' : s;
}

export function RegisterTable({
  cases, compact,
  activeSection, onClearSection,
  activeStatus, onClearStatus,
  excludeDisposed, onClearExcludeDisposed,
  onOpenTag, onOpenTimeline, onOpenScan, onChangeStatus,
  onDownloadReport, onOpenRegister,
  filterButton, filterPanel,
  externalQuery, onExternalQueryChange,
}: Props) {
  const [innerTextFilter, setInnerTextFilter] = useState('');
  const textFilter = externalQuery !== undefined ? externalQuery : innerTextFilter;
  const setTextFilter = (val: string) => {
    if (onExternalQueryChange) onExternalQueryChange(val);
    else setInnerTextFilter(val);
  };
  const order: ColKey[] = DEFAULT_ORDER;
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const PAGE_SIZE = 8;
  const [page, setPage] = useState(1);
  const [openCol, setOpenCol] = useState<ColKey | null>(null);
  const [colFilters, setColFilters] = useState<Partial<Record<ColKey, string>>>({});
  const [statusFilter, setStatusFilter] = useState<CaseStatus[]>([]);
  const [expandedFirs, setExpandedFirs] = useState<Record<string, boolean>>({});
  // "Take Action" popover: anchored to the clicked button. `place` picks
  // above (preferred) or below when there isn't enough room above.
  const [openActionsFor, setOpenActionsFor] = useState<{
    id: string; top: number; bottom: number; right: number; place: 'above' | 'below';
  } | null>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);

  // Close the "Take Action" popup with the Escape key.
  useEffect(() => {
    if (!openActionsFor) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenActionsFor(null); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openActionsFor]);

  // Reset the register pager when any search or filter changes.
  useEffect(() => { setPage(1); }, [textFilter, colFilters, statusFilter, activeSection, activeStatus, excludeDisposed]);

  useEffect(() => {
    if (!openCol) return;
    const onDocDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest('[data-colpop]')) setOpenCol(null);
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [openCol]);

  const TEXT_COLS: ColKey[] = ['id', 'firDate', 'usSection', 'category', 'location', 'receivedBy', 'lastMovement'];

  function cellText(c: CaseRow, key: ColKey): string {
    switch (key) {
      case 'id': return c.firNo || c.id;   // search matches the visible FIR/DD, not the hidden Sr. No.
      case 'firDate': return c.createdAt ? formatShortDate(c.createdAt) : '';
      case 'usSection': return usSectionText(c);
      case 'category': return c.itemType || '';
      case 'location': return c.sectionName || '';
      case 'receivedBy': return c.receivedBy || '';
      case 'lastMovement': return c.lastMovement || '';
      default: return '';
    }
  }
  function isColFiltered(key: ColKey): boolean {
    if (key === 'status') return statusFilter.length > 0;
    return !!(colFilters[key] && colFilters[key]!.trim());
  }
  function clearColFilter(key: ColKey) {
    if (key === 'status') setStatusFilter([]);
    else setColFilters(p => { const n = { ...p }; delete n[key]; return n; });
  }
  function applyColFilters(rows: CaseRow[]): CaseRow[] {
    let out = rows;
    for (const key of TEXT_COLS) {
      const v = colFilters[key];
      if (v && v.trim()) {
        const f = v.toLowerCase();
        out = out.filter(c => (cellText(c, key) || '').toLowerCase().includes(f));
      }
    }
    if (statusFilter.length) out = out.filter(c => statusFilter.includes(c.status));
    return out;
  }
  const colFilterCount = TEXT_COLS.filter(isColFiltered).length + (statusFilter.length ? 1 : 0);

  function firGroupKey(c: CaseRow): string | null {
    const raw = (c.firNo || '').trim();
    if (!raw || raw === 'FIR' || raw === 'DD' || /^MK-/i.test(raw)) return null;
    return raw.toUpperCase();
  }
  function toggleFirGroup(key: string) {
    setExpandedFirs(prev => ({ ...prev, [key]: !prev[key] }));
  }

  const columns: Record<ColKey, ColumnDef> = {
    sno: {
      key: 'sno', label: '#', className: 'col-sno', locked: true,
      render: (_c, i) => <td className="sno">{i + 1}</td>,
    },
    id: {
      key: 'id', label: 'FIR / DD', className: 'col-id',
      render: (c) => {
        const hasFir = Boolean(c.firNo && c.firNo !== 'FIR' && c.firNo !== 'DD' && !c.firNo.startsWith('MK-'));
        const gKey = firGroupKey(c);
        const gCount = gKey ? (firCounts[gKey] || 1) : 1;
        const isExpanded = gKey ? !!expandedFirs[gKey] : false;
        return (
          <td className="fir">
            <span className="fir-cell-inner">
              <Link
                to={`/case-property/${encodeURIComponent(c.id)}`}
                className="case-link"
                onClick={(e) => e.stopPropagation()}
                title={`Open detail page for ${c.itemId || c.id}`}
              >
                {hasFir ? (
                  c.firNo
                ) : (
                  <span style={{ color: 'var(--text-muted, #999)', fontStyle: 'italic' }}>—</span>
                )}
              </Link>
              {gKey && gCount > 1 && (
                <button
                  type="button"
                  className={`fir-count-badge${isExpanded ? ' open' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleFirGroup(gKey);
                  }}
                  title={isExpanded ? `Collapse ${gCount} entries under ${c.firNo}` : `Show all ${gCount} entries under ${c.firNo}`}
                >
                  {gCount} items {isExpanded ? '▲' : '▼'}
                </button>
              )}
            </span>
          </td>
        );
      },
    },
    firDate: {
      key: 'firDate', label: 'Entry Date', className: 'col-firdate',
      render: (c) => {
        if (!c.createdAt) return <td className="date-col">—</td>;
        const d = new Date(c.createdAt);
        if (isNaN(d.getTime())) return <td className="date-col">{formatShortDate(c.createdAt)}</td>;
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const yyyy = d.getFullYear();
        return <td className="date-col" style={{ whiteSpace: 'nowrap', fontWeight: 600 }}>{`${dd}-${mm}-${yyyy}`}</td>;
      },
    },
    usSection: {
      key: 'usSection', label: 'Section (U/S)', className: 'col-us',
      render: (c) => <SectionChipsCell chips={usSectionChips(c)} caseKey={c.id || c.itemId} />,
    },
    category: {
      key: 'category', label: 'Category of Item', className: 'col-category',
      render: (c) => (
        <td className="type">
          {c.itemType ? (
            <>
              <span className="type-main">{c.itemType}</span>
              {c.categoryDetail ? (
                <span className="type-detail">{c.categoryDetail}</span>
              ) : null}
            </>
          ) : (
            <span style={{ color: 'var(--text-muted, #999)', fontStyle: 'italic' }}>Not Selected</span>
          )}
        </td>
      ),
    },
    location: {
      key: 'location', label: 'Location', className: 'col-location',
      render: (c) => {
        const isOther = isOtherMalkhanaRow(c);
        const otherSt = isOther ? getOtherMalkhanaStation(c) : '';
        return (
          <td>
            {c.section && c.sectionName ? (
              <span
                className="section-tag"
                style={{
                  cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6,
                  ...(isOther ? { background: '#fff4df', borderColor: '#e7c896', color: '#7a4604' } : {}),
                }}
                onClick={(e) => { e.stopPropagation(); if (onClearSection) onClearSection(); }}
                title={isOther
                  ? `Other Malkhana${otherSt ? ` — ${otherSt}` : ''}`
                  : (c.sectionName || 'Not Selected')}
              >
                <span>{isOther ? 'Other Malkhana' : c.sectionName}</span>
              </span>
            ) : (
              <span style={{ color: 'var(--text-muted, #999)', fontStyle: 'italic' }}>Not Selected</span>
            )}
          </td>
        );
      },
    },
    receivedBy: {
      key: 'receivedBy', label: 'Received By', className: 'col-received',
      render: (c) => <td>{c.receivedBy ? c.receivedBy : '—'}</td>,
    },
    status: {
      key: 'status', label: 'Status', className: 'col-status',
      render: (c) => <StatusCell c={c} />,
    },
    lastMovement: {
      key: 'lastMovement', label: 'Last Move', className: 'col-lastmove',
      render: (c) => <td className="date-col">{formatShortDate(c.lastMovement)}</td>,
    },
    actions: {
      key: 'actions', label: 'Action', className: 'col-actions', locked: true,
      render: (c) => (
        <td className="actions-cell">
          <div className="row-actions-hover">
            <button
              type="button"
              className="act-btn act-take"
              title="Take action (QR code · Movement log · Change status)"
              onClick={(e) => {
                e.stopPropagation();
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                // Prefer opening ABOVE the button; flip below when the row
                // is near the top of the viewport (~230px popup height).
                const place: 'above' | 'below' = r.top > 240 ? 'above' : 'below';
                setOpenActionsFor({ id: c.id, top: r.top, bottom: r.bottom, right: r.right, place });
              }}
            ><span className="act-ico">⚙</span><span className="act-lbl">Take Action</span></button>
          </div>
        </td>
      ),
    },
  };

  const bySection = activeSection
    ? cases.filter(c => c.section === `PART ${activeSection}`)
    : cases;

  const byStatus = activeStatus
    ? bySection.filter(c => c.status === activeStatus)
    : bySection;

  const byExcludeDisposed = excludeDisposed
    ? byStatus.filter(c => c.status !== 'Disposed')
    : byStatus;

  const searchFiltered = byExcludeDisposed.filter(c => {
    if (!textFilter) return true;
    const f = textFilter.toLowerCase();
    const us = usSectionText(c).toLowerCase();
    return c.id.toLowerCase().includes(f)
        || (c.itemId || '').toLowerCase().includes(f)
        || c.itemType.toLowerCase().includes(f)
        || (c.description || c.itemSub || '').toLowerCase().includes(f)
        || (c.receivedBy || '').toLowerCase().includes(f)
        || (c.createdAt || '').toLowerCase().includes(f)
        || (c.firDate || '').toLowerCase().includes(f)
        || c.sectionName.toLowerCase().includes(f)
        || us.includes(f)
        || c.status.toLowerCase().includes(f);
  });

  const visible = applyColFilters(searchFiltered);

  // Newest first: by createdAt (malkhana entry time).  Stable fallback so
  // equal/blank dates keep their original array order.
  const sorted = [...visible].sort((a, b) => {
    const da = a.createdAt ? Date.parse(a.createdAt) : NaN;
    const db = b.createdAt ? Date.parse(b.createdAt) : NaN;
    if (!isNaN(da) && !isNaN(db)) return db - da;
    if (!isNaN(db)) return 1;
    if (!isNaN(da)) return -1;
    return 0;
  });

  // Group rows sharing the same FIR/DD No. so multiple seized items under one
  // case stay together on the same page and expand cleanly with full columns.
  const firCounts: Record<string, number> = {};
  const grouped: { key: string; groupKey: string | null; items: CaseRow[] }[] = [];
  const groupIdx = new Map<string, number>();
  for (const c of sorted) {
    const gk = firGroupKey(c);
    if (gk) {
      firCounts[gk] = (firCounts[gk] || 0) + 1;
      const existing = groupIdx.get(gk);
      if (existing != null) {
        grouped[existing].items.push(c);
        continue;
      }
      groupIdx.set(gk, grouped.length);
      grouped.push({ key: `fir:${gk}`, groupKey: gk, items: [c] });
    } else {
      grouped.push({ key: `case:${c.id}`, groupKey: null, items: [c] });
    }
  }

  const totalPages = Math.max(1, Math.ceil(grouped.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const shownGroups = grouped.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return (
    <div className="register-wrap">
      {!compact && (onDownloadReport || onOpenRegister || onOpenScan) && (
        <div className="page-head" style={{ marginTop: 0 }}>
          <div>
            <h1>Case Property Register</h1>
            <div className="sub">Scan an evidence tag or register new seized property from FIR / DD.</div>
          </div>
          <div className="dash-head-actions">
            {onOpenScan && (
              <button className="btn-hero-scan" type="button" onClick={onOpenScan}>
                <span className="hero-ico" aria-hidden="true">▣</span>
                <span>Scan QR Tag</span>
              </button>
            )}
            {onOpenRegister && (
              <button className="btn-hero-register" type="button" onClick={onOpenRegister}>
                <span className="hero-ico" aria-hidden="true">＋</span>
                <span>Register New</span>
              </button>
            )}
          </div>
        </div>
      )}

      {activeSection && (
        <div className="section-banner">
          Showing only <b>Part {activeSection}</b> cases
          <button className="section-banner-clear" onClick={onClearSection}>× clear filter</button>
        </div>
      )}

      {activeStatus && (
        <div className="section-banner" style={{ background: 'rgba(140,122,84,0.10)', borderColor: 'var(--khaki)' }}>
          Filtered by status: <b>{activeStatus}</b>
          {onClearStatus && (
            <button className="section-banner-clear" onClick={onClearStatus}>× clear</button>
          )}
        </div>
      )}

      {excludeDisposed && (
        <div className="section-banner" style={{ background: 'rgba(140,122,84,0.10)', borderColor: 'var(--khaki)' }}>
          Showing all non-disposed cases
          {onClearExcludeDisposed && (
            <button className="section-banner-clear" onClick={onClearExcludeDisposed}>× clear</button>
          )}
        </div>
      )}

      {TEXT_COLS.some(isColFiltered) && (
        <div className="section-banner" style={{ background: 'rgba(140,122,84,0.10)', borderColor: 'var(--khaki)' }}>
          Column filters:{' '}
          {TEXT_COLS.filter(isColFiltered).map(key => (
            <span key={key} className="cfp-chip">{columns[key].label}: <b>{colFilters[key]}</b>
              <button className="section-banner-clear" onClick={() => clearColFilter(key)}>×</button>
            </span>
          ))}
        </div>
      )}

      {filterPanel}

      <div className="scan-bar">
        <input
          ref={filterInputRef}
          className="scan-bar-filter"
          placeholder="Filter by FIR/DD, item, officer, status…  (press Enter to open scanner)"
          value={textFilter}
          onChange={e => setTextFilter(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && textFilter.trim() && onOpenScan) onOpenScan(); }}
        />
        <button
          type="button"
          className="search-btn"
          onClick={() => {
            const el = filterInputRef.current;
            if (el) {
              el.focus();
              el.scrollIntoView({ block: 'center', behavior: 'smooth' });
            }
            // Reset pager to page 1 so the search result is always shown
            // from the top, even when the user was deep in pagination.
            setPage(1);
          }}
          title="Search"
          aria-label="Search"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <line x1="20" y1="20" x2="16.2" y2="16.2" />
          </svg>
        </button>
        {filterButton}
        {onDownloadReport && (
          <button
            type="button"
            className="btn small btn-excel"
            onClick={() => onDownloadReport('xlsx', sorted.map(c => c.id))}
            title="Download all matching cases (every page) as Excel"
          ><span className="rt-dl-full">⬇ Excel</span><span className="rt-dl-short">XLS</span></button>
        )}
        {onDownloadReport && (
          <button
            type="button"
            className="btn small btn-pdf"
            onClick={() => onDownloadReport('pdf', sorted.map(c => c.id))}
            title="Download all matching cases (every page) as PDF"
          ><span className="rt-dl-full">⬇ PDF</span><span className="rt-dl-short">PDF</span></button>
        )}
        {totalPages > 1 && (
          <div className="rt-pager rt-pager-inline">
            <button className="pg-btn" disabled={safePage === 1} onClick={() => setPage(p => Math.max(1, p - 1))} title="Previous">‹ Prev</button>
            <button className="pg-btn" disabled={safePage === totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))} title="Next">Next ›</button>
            <span className="pg-info">Page {safePage} of {totalPages} · {shownGroups.reduce((sum, g) => sum + g.items.length, 0)} entries</span>
          </div>
        )}
      </div>

      {!compact && (
        <div className="rt-status-tabs" role="tablist" aria-label="Status filters">
          <button
            type="button"
            className={`rt-status-tab${statusFilter.length === 0 ? ' active' : ''}`}
            onClick={() => { setStatusFilter([]); setPage(1); }}
          >
            All <span className="cnt">{searchFiltered.length}</span>
          </button>
          {ALL_STATUSES.map(st => {
            const cnt = searchFiltered.filter(c => c.status === st).length;
            if (cnt === 0 && !statusFilter.includes(st)) return null;
            const isActive = statusFilter.length === 1 && statusFilter[0] === st;
            return (
              <button
                key={st}
                type="button"
                className={`rt-status-tab${isActive ? ' active' : ''}`}
                onClick={() => { setStatusFilter(isActive ? [] : [st]); setPage(1); }}
              >
                {shortStatusLabel(st)} <span className="cnt">{cnt}</span>
              </button>
            );
          })}
        </div>
      )}

      {visible.length === 0 && (
        <div className="panel" style={{ padding: '14px 16px', textAlign: 'center', color: 'var(--slate-soft)' }}>
          No matching cases. {activeSection && <a href="#" onClick={e => { e.preventDefault(); if (onClearSection) onClearSection(); }}>Clear location filter</a>}
          {textFilter && <a href="#" onClick={e => { e.preventDefault(); setTextFilter(''); }}>Clear text filter</a>}
        </div>
      )}

      {visible.length > 0 && (
        <div className={`panel${isMobile ? ' is-mobile' : ''}`}>
          <table className="register-table">
            <thead>
              <tr>
                {order.map((key) => {
                  const col = columns[key];
                  return (
                    <th
                      key={key}
                      data-colpop
                      className={[col.className, openCol === key ? 'col-filter-open' : '', isColFiltered(key) ? 'col-filtered' : ''].filter(Boolean).join(' ')}
                      title={`Click heading to filter by ${col.label}`}
                      onClick={() => setOpenCol(o => o === key ? null : key)}
                    >
                      {col.label}
                      {isColFiltered(key) && <span className="col-filter-dot" title="Column filtered">▾</span>}
                      {openCol === key && (
                        <div className="col-filter-pop" onClick={e => e.stopPropagation()}>
                          {key === 'status' ? (
                            <>
                              <div className="cfp-title">Filter by Status</div>
                              <div className="cfp-checks">
                                {ALL_STATUSES.map(s => (
                                  <label key={s} className="cfp-check">
                                    <input
                                      type="checkbox"
                                      checked={statusFilter.includes(s)}
                                      onChange={() => setStatusFilter(p => p.includes(s) ? p.filter(x => x !== s) : [...p, s])}
                                    />
                                    <span className={`stamp ${statusClass(s)}`}>{s}</span>
                                  </label>
                                ))}
                              </div>
                              <div className="cfp-actions">
                                <button className="btn tiny ghost" onClick={() => setStatusFilter([])}>Clear</button>
                                <button className="btn tiny" onClick={() => setOpenCol(null)}>Done</button>
                              </div>
                            </>
                          ) : (
                            <>
                              <div className="cfp-title">Filter by {col.label}</div>
                              <input
                                autoFocus
                                className="cfp-input"
                                placeholder={`Type ${col.label}…`}
                                value={colFilters[key] || ''}
                                onChange={e => setColFilters(p => ({ ...p, [key]: e.target.value }))}
                              />
                              <div className="cfp-actions">
                                <button className="btn tiny ghost" onClick={() => clearColFilter(key)}>Clear</button>
                                <button className="btn tiny" onClick={() => setOpenCol(null)}>Done</button>
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {shownGroups.map((g, gi) => {
                const primary = g.items[0];
                const isExpanded = !!(g.groupKey && expandedFirs[g.groupKey]);
                const snoIndex = (safePage - 1) * PAGE_SIZE + gi;
                return (
                  <Fragment key={g.key}>
                    <tr
                      key={primary.id}
                      className="row-clickable"
                      onClick={() => navigate(`/case-property/${encodeURIComponent(primary.id)}`, { state: { sno: snoIndex + 1 } })}
                      onKeyDown={(e) => { if (e.key === 'Enter') navigate(`/case-property/${encodeURIComponent(primary.id)}`, { state: { sno: snoIndex + 1 } }); }}
                      tabIndex={0}
                      role="link"
                      aria-label={`Open ${primary.id} detail page`}
                      title={`Open ${primary.id} detail page`}
                    >
                      {order.map((key) => columns[key].render(primary, snoIndex))}
                    </tr>
                    {isExpanded && g.items.slice(1).map((sub, si) => (
                      <tr
                        key={sub.id}
                        className="row-clickable fir-sub-row"
                        onClick={() => navigate(`/case-property/${encodeURIComponent(sub.id)}`, { state: { sno: snoIndex + 1 } })}
                        onKeyDown={(e) => { if (e.key === 'Enter') navigate(`/case-property/${encodeURIComponent(sub.id)}`, { state: { sno: snoIndex + 1 } }); }}
                        tabIndex={0}
                        role="link"
                        aria-label={`Open ${sub.itemId || sub.id} detail page`}
                        title={`Open detail page for ${sub.itemId || sub.id}`}
                      >
                        {order.map((key) => {
                          if (key === 'sno') {
                            return <td key={key} className="sno fir-sub-sno" aria-label={`Sub-item ${si + 2}`}>•</td>;
                          }
                          if (key === 'id') {
                            return (
                              <td key={key} className="fir fir-sub-id">
                                <Link
                                  to={`/case-property/${encodeURIComponent(sub.id)}`}
                                  className="case-link"
                                  onClick={(e) => e.stopPropagation()}
                                  title={`Open detail page for ${sub.itemId || sub.id}`}
                                >
                                  <span className="fir-sub-arrow" aria-hidden="true">↳</span>
                                  {sub.firNo || sub.id}
                                </Link>
                              </td>
                            );
                          }
                          return columns[key].render(sub, snoIndex);
                        })}
                      </tr>
                    ))}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {openActionsFor && (() => {
        const c = cases.find(x => x.id === openActionsFor.id);
        if (!c) return null;
        const a = openActionsFor;
        const pos: React.CSSProperties = a.place === 'above'
          ? { position: 'fixed', bottom: window.innerHeight - a.top + 8, right: Math.max(8, window.innerWidth - a.right), zIndex: 210 }
          : { position: 'fixed', top: a.bottom + 8, right: Math.max(8, window.innerWidth - a.right), zIndex: 210 };
        return (
          <div className="act-pop-backdrop" onClick={e => { if (e.target === e.currentTarget) setOpenActionsFor(null); }}>
            <div className={`act-popup act-popup-anchored ${a.place === 'above' ? 'act-popup-above' : 'act-popup-below'}`} style={pos} role="dialog" aria-modal="true" aria-label="Take action">
              <button className="tag-close" onClick={() => setOpenActionsFor(null)} aria-label="Close">✕</button>
              <h3>Take Action</h3>
              <div className="fir-line">FIR/DD: {c.firNo || c.id} · Status: {c.status}</div>
              <div className="act-popup-btns">
                <button
                  type="button"
                  className="act-btn act-tag"
                  title="View QR code tag"
                  onClick={() => { setOpenActionsFor(null); if (onOpenTag) onOpenTag(c); }}
                ><span className="act-ico">▦</span><span className="act-lbl">QR code</span></button>
                <button
                  type="button"
                  className="act-btn act-log"
                  title="View movement log"
                  onClick={() => { setOpenActionsFor(null); if (onOpenTimeline) onOpenTimeline(c.id); }}
                ><span className="act-ico">⏱</span><span className="act-lbl">Movement log</span></button>
                <button
                  type="button"
                  className="act-btn act-status"
                  title="Change status (record a movement)"
                  onClick={() => { setOpenActionsFor(null); if (onChangeStatus) onChangeStatus(c); }}
                ><span className="act-ico">↻</span><span className="act-lbl">Change status</span></button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
