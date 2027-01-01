import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useParams, Link } from 'react-router-dom';
import { api, getCurrentMmStation } from '../api';
import type {
  CaseRow, CasePropertyData, FirMaster, CategoryOfItem, CaseStatus, MovementLogRow, Split,
} from '../types';
import { MovementForm, type MovementFormData } from './MovementForm';
import { CameraCaptureModal } from './CameraCaptureModal';
import { SplitModal } from './SplitModal';
import { SearchableSelect } from './SearchableSelect';
import { LegalSectionPicker, type PickedLegalSection } from './LegalSectionPicker';
import { lsKey } from '../legalActs';
import {
  classifyNdps, type NdpsClass,
} from '../categories';

// Convert a File picked from <input type="file"> to a data-URL string.
function fileToDataUrl(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });
}

// ============================================================
// CasePropertyDetail — REGISTRATION SNAPSHOT (read-only fields)
// with ACTION TOOLBAR at the top.
// ============================================================
//
// Opens when the user clicks a FIR/DD No. from the register. Renders
// the EXACT same fields as `RegisterCaseModal` (the registration
// form) — Step 1 (booking) + Step 2 (per-item) — but the field
// values are static, read-only cells.  The action toolbar at the
// top of the page lets the MM trigger the five page-level actions:
//
//   + Log New Movement   (opens the standard MovementForm in a modal)
//   ✎ Edit Case Property (compact single-form Edit modal)
//   🏷 Print Tag         (opens a minimal QR-tag window for printing)
//   🖨 Print full detail (opens the full card in a print-ready HTML)
//   🗑 Delete            (red, requires re-typing the Malkhana No.)
//
// The encrypted QR generated at registration is pinned in the
// TOP-RIGHT corner of the page header (same `api.qr(id)` payload).
//
// Data sources:
//   GET /api/cases/:id              → CaseRow (booked fields, sectionName, etc.)
//   GET /api/fir-master/:firNo      → FirMaster (police station, IO, DD-specific)
//   GET /api/case-property/:itemId  → CasePropertyData (seizedTime, quantity,
//                                     placeOfSeizure, seal block, …)
//   GET /api/item-categories        → CategoryOfItem[] (per-category field defs)
//   GET /api/cases/:id/qr           → encrypted QR data URL + mask
//   GET /api/cases/:id/movements    → MovementLogRow[] (last from-location for Log)
//   GET /api/sections?active=all    → for Edit Location dropdown
//   GET /api/item-types             → for Edit Category dropdown

// Status list mirrors server STATUSES.  Kept in sync via the same
// allow-list check on the server.
const STATUS_OPTIONS: CaseStatus[] = [
  'Seized', 'Expert Opinion Pending', 'In Malkhana',
  'With FSL', 'In Court', 'Disposed', 'Transfer',
];

const STATUS_TONE: Record<string, string> = {
  'Seized': 'tone-info', 'In Malkhana': 'tone-info',
  'With FSL': 'tone-warn', 'Expert Opinion Pending': 'tone-warn',
  'In Court': 'tone-info', 'Disposed': 'tone-good',
  'Transfer': 'tone-info',
};

// HTML escaper for the print windows so a malicious item name can't
// break out of the print template.
function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Format U/S section(s) as "ACT N — title" using the ACT:N form stored
// on the row.  Falls back to bare numbers with "BNS " prefix for legacy
// rows.  Empty -> em-dash.
function detailUsText(c: CaseRow): string {
  const fmt = (s: string) => {
    const str = String(s).trim();
    const m = str.match(/^([A-Z]{2,10}):(\S+)$/);
    if (m) return `${m[1]} ${m[2]}`;
    if (/^[a-zA-Z]/.test(str)) return str;
    return `BNS ${str}`;
  };
  if (c.legalSections && c.legalSections.length) {
    return c.legalSections
      .map((s, i) =>
        `${fmt(s)}${c.legalSectionsTitles && c.legalSectionsTitles[i] ? ' — ' + c.legalSectionsTitles[i] : ''}`,
      )
      .join(' · ');
  }
  if (c.legalSection) return `${fmt(c.legalSection)}${c.legalSectionTitle ? ' — ' + c.legalSectionTitle : ''}`;
  return '—';
}

// Section display letter — strips "PART " prefix from `section`.
function sectionLetter(c: CaseRow): string {
  return (c.section || '').replace('PART ', '').trim();
}

// Decide Record Type (FIR vs DD).  Prefer `fir_master.recordType`;
// fall back to parsing the first token of `c.id` ("FIR …" / "DD …").
function recordTypeOf(c: CaseRow, fm: FirMaster | null): 'FIR' | 'DD' {
  if (fm?.recordType === 'FIR' || fm?.recordType === 'DD') return fm.recordType;
  const head = (c.id || '').trim().split(/\s+/)[0].toUpperCase();
  return head === 'DD' ? 'DD' : 'FIR';
}

// Category lookup helpers — mirror those used by RegisterCaseModal so the
// Edit form can resolve the same CategoryOfItem master row by id or by the
// composed `itemType` label.
function findCatById(list: CategoryOfItem[] | null, id: string | null | undefined): CategoryOfItem | undefined {
  if (!list || !id) return undefined;
  return list.find(c => c.id === id);
}
function findCatByLabel(list: CategoryOfItem[] | null, itemType: string | null | undefined): CategoryOfItem | undefined {
  if (!list || !itemType) return undefined;
  return list.find(c => itemType === c.label || itemType.startsWith(c.label + ' — '));
}
// Display label for the category column — blank means "Not Selected"
// (a row registered without a category), never the literal word "Article".
function itemTypeLabel(c: CaseRow): string {
  return c.itemType?.trim() || 'Not Selected';
}
// Compose the display `itemType` exactly like RegisterCaseModal does at
// registration: "<Category> — <sub-type>" when a sub-type is chosen, else
// just the category label.  Empty when no category is selected.
function composeItemType(cat: CategoryOfItem | undefined, subType: string): string {
  if (!cat) return '';
  return (cat.subTypes && subType) ? `${cat.label} — ${subType}` : cat.label;
}

// Format a yyyy-mm-dd (or ISO) as a readable DD MMM YYYY for display.
function fmtDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

// Format ISO timestamp as DD MMM HH:MM (en-IN) for movement chain / print.
function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
}

// One movement-list item (shared by the Main branch and each split branch).
function renderMovementLi(m: MovementLogRow, idx: number) {
  return (
    <li key={`${m.id ?? idx}`}>
      <div className="t-route">
        {m.fromLocation || 'New'}
        <span className="t-arrow">→</span>
        {m.toLocation || '—'}
      </div>
      <div className="t-meta">
        {m.movedBy || '—'} · {fmtTime(m.timestamp)}
        {m.purpose ? ` · ${m.purpose}` : ''}
        {m.status ? ` · [${m.status}]` : ''}
      </div>
    </li>
  );
}

// ============================================================
// Read-only cell — wraps a `<label>` exactly like the registration
// form, but the input is replaced by a `.ro-val` static value so the
// layout is identical (same label font, same border).
// ============================================================
function ReadOnlyField({ label, value, mono, full, className }: {
  label: React.ReactNode;
  value: React.ReactNode;
  mono?: boolean;
  full?: boolean;
  className?: string;
}) {
  const cls = [full ? 'full' : '', className || ''].filter(Boolean).join(' ');
  return (
    <label className={cls}>
      {label}
      <div className={`ro-val${mono ? ' mono' : ''}`}>{value || '—'}</div>
    </label>
  );
}

export function CasePropertyDetail({ refresh = 0 }: { refresh?: number }) {
  const { item_id: idParam } = useParams<{ item_id: string }>();
  const [caseRow, setCaseRow] = useState<CaseRow | null>(null);
  const [caseProperty, setCaseProperty] = useState<CasePropertyData | null>(null);
  const [firMaster, setFirMaster] = useState<FirMaster | null>(null);
  const [categories, setCategories] = useState<CategoryOfItem[] | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [qrMask, setQrMask] = useState<string | null>(null);
  const [movements, setMovements] = useState<MovementLogRow[]>([]);
  const [splits, setSplits] = useState<Split[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // ---- Edit modal dropdown options ----
  const [sections, setSections] = useState<{ letter: string; name: string }[]>([]);

  // ---- Action modal state ----
  const [showLog, setShowLog] = useState(false);
  const [logErr, setLogErr] = useState<string | null>(null);
  const [logBusy, setLogBusy] = useState(false);

  const [showEdit, setShowEdit] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);

  // ---- Split flow state ----
  const [showSplit, setShowSplit] = useState(false);
  const [splitBusy, setSplitBusy] = useState(false);
  const [splitErr, setSplitErr] = useState<string | null>(null);
  // Which split the "Log New Movement" form is tagging (null = main branch).
  const [logSplitId, setLogSplitId] = useState<number | null>(null);
  // Inline split editing state.
  const [editSplitId, setEditSplitId] = useState<number | null>(null);
  const [editSplitTitle, setEditSplitTitle] = useState('');
  const [editSplitDesc, setEditSplitDesc] = useState('');
  const [openMvBranch, setOpenMvBranch] = useState<'main' | number | null>(null);
  const [showGallery, setShowGallery] = useState(false);
  const [galleryIdx, setGalleryIdx] = useState<number | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  // ---- Step 1 (FIR / DD & Receipt) — Edit state ----
  const [edRecordType, setEdRecordType] = useState<'FIR' | 'DD'>('FIR');
  const [edFirNo, setEdFirNo] = useState('');              // FIR/DD No. (editable for future entry)
  const [edFirDate, setEdFirDate] = useState('');
  // Common block
  const [edUs, setEdUs] = useState('');
  const [edReceivedBy, setEdReceivedBy] = useState('');
  const [edSeizingOfficer, setEdSeizingOfficer] = useState('');
  const [edSeizedTime, setEdSeizedTime] = useState('');
  // DD-extras — mirror RegisterCaseModal's Step 1 exactly so the Edit form
  // exposes EVERY column that existed at registration (superset match).
  const [edDdDate, setEdDdDate] = useState('');
  const [edNatureOfDd, setEdNatureOfDd] = useState('');
  const [edNameOfDeceased, setEdNameOfDeceased] = useState('');
  const [edReportingPerson, setEdReportingPerson] = useState('');
  // Actual Seizure group (the DD under which the property was ACTUALLY seized).
  const [edActualSeizureDdNo, setEdActualSeizureDdNo] = useState('');
  const [edActualSeizureDate, setEdActualSeizureDate] = useState('');

  // ---- Step 2 (Seized Item Details) — Edit state ----
  // Mirrors RegisterCaseModal: we track the chosen category by ID, the inner
  // sub-type, and a bag of per-category field values, then compose
  // `itemType` exactly like registration does on save.  This keeps the Edit
  // form showing the SAME columns that existed at registration time.
  const [edCatId, setEdCatId] = useState('');
  const [edSubType, setEdSubType] = useState('');
  const [edCatValues, setEdCatValues] = useState<Record<string, string>>({});
  const [edSection, setEdSection] = useState('');
  const [edStatus, setEdStatus] = useState<CaseStatus>('Seized');
  const [edMoveToMalkhana, setEdMoveToMalkhana] = useState(false);

  // CMS typeahead state for Edit modal (FIR/DD No. & Actual Seizure DD No.)
  const [edFirHits, setEdFirHits] = useState<FirMaster[]>([]);
  const [edFirOpen, setEdFirOpen] = useState(false);
  const [edFirLoading, setEdFirLoading] = useState(false);
  const edFirBoxRef = useRef<HTMLDivElement>(null);

  const [edGdHits, setEdGdHits] = useState<FirMaster[]>([]);
  const [edGdOpen, setEdGdOpen] = useState(false);
  const [edGdLoading, setEdGdLoading] = useState(false);
  const edGdBoxRef = useRef<HTMLDivElement>(null);

  const [edFirLocked, setEdFirLocked] = useState(false);
  const [edGdLocked, setEdGdLocked] = useState(false);
  const [edPreviewRec, setEdPreviewRec] = useState<{ rec: FirMaster; target: 'main' | 'seizure' } | null>(null);

  const edStation = (caseRow as any)?.ownerStation || getCurrentMmStation() || '';

  function toIsoDateStr(raw?: string | null): string {
    const s = String(raw || '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    const m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
    return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
  }

  useEffect(() => {
    if (!showEdit || !edFirOpen) return;
    let cancelled = false;
    setEdFirLoading(true);
    const t = setTimeout(() => {
      api.searchFirMaster(edFirNo.trim(), 12, edStation, edRecordType)
        .then(rows => { if (!cancelled) setEdFirHits(rows); })
        .catch(() => { if (!cancelled) setEdFirHits([]); })
        .finally(() => { if (!cancelled) setEdFirLoading(false); });
    }, 180);
    return () => { cancelled = true; clearTimeout(t); };
  }, [showEdit, edFirNo, edFirOpen, edRecordType, edStation]);

  useEffect(() => {
    if (!showEdit || !edGdOpen) return;
    let cancelled = false;
    setEdGdLoading(true);
    const t = setTimeout(() => {
      api.searchFirMaster(edActualSeizureDdNo.trim(), 12, edStation, 'DD')
        .then(rows => { if (!cancelled) setEdGdHits(rows); })
        .catch(() => { if (!cancelled) setEdGdHits([]); })
        .finally(() => { if (!cancelled) setEdGdLoading(false); });
    }, 180);
    return () => { cancelled = true; clearTimeout(t); };
  }, [showEdit, edActualSeizureDdNo, edGdOpen, edStation]);

  useEffect(() => {
    if (!edFirOpen && !edGdOpen) return;
    const onDoc = (ev: MouseEvent) => {
      if (edFirOpen && edFirBoxRef.current && !edFirBoxRef.current.contains(ev.target as Node)) setEdFirOpen(false);
      if (edGdOpen && edGdBoxRef.current && !edGdBoxRef.current.contains(ev.target as Node)) setEdGdOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [edFirOpen, edGdOpen]);

  function selectEdFir(f: FirMaster) {
    setEdFirNo(f.firNo);
    const nextType = f.recordType || edRecordType;
    setEdRecordType(nextType);
    const iso = toIsoDateStr(f.firDate || f.ddDate);
    if (iso) {
      setEdFirDate(iso);
      if (nextType === 'DD') setEdDdDate(iso);
    }
    if (f.usSections) setEdUs(f.usSections);
    if (nextType === 'FIR' && f.io) setEdSeizingOfficer(f.io);
    if (f.source === 'CMS') setEdFirLocked(true);
    setEdFirOpen(false);
    setEdFirHits([]);
  }

  function selectEdGd(g: FirMaster) {
    setEdActualSeizureDdNo(g.firNo);
    const iso = toIsoDateStr(g.ddDate || g.firDate);
    if (iso) setEdActualSeizureDate(iso);
    if (g.source === 'CMS') setEdGdLocked(true);
    if (g.linkedFirNo) {
      setEdRecordType('FIR');
      setEdFirNo(g.linkedFirNo);
      if (g.source === 'CMS') setEdFirLocked(true);
      const isoFir = toIsoDateStr(g.linkedFirDate || g.firDate);
      if (isoFir) setEdFirDate(isoFir);
      if (g.io && !edSeizingOfficer.trim()) setEdSeizingOfficer(g.io);
    }
    setEdGdOpen(false);
    setEdGdHits([]);
  }
  const [edRemarks, setEdRemarks] = useState('');
  // Common seal block — editable in Edit (mirrors RegisterCaseModal's Step 2
  // for the generic categories). Initialised from caseProperty.
  const [edPlaceOfSeizure, setEdPlaceOfSeizure] = useState('');
  const [edSealSealed, setEdSealSealed] = useState('Yes');
  const [edSealNo, setEdSealNo] = useState('');
  const [edSealBy, setEdSealBy] = useState('');
  // Common Quantity (visible for the same categories registration shows it).
  const [edQuantity, setEdQuantity] = useState('');

  // ---- Photo edit state ----
  // `null` = server had no photo and user hasn't picked one yet,
  // `''` = explicitly cleared, `'data:...'` = picked/re-captured photo.
  // We always PATCH the server with the latest chosen state (data-URL
  // or null) so the on-disk file matches what the user sees.
  const [edPhotoDataUrl, setEdPhotoDataUrl] = useState<string | null>(null);
  const [edPhotoFile, setEdPhotoFile] = useState<File | null>(null);
  const [edPhotoOriginalUrl, setEdPhotoOriginalUrl] = useState<string | null>(null);
  // NDPS quantity class (Small / Intermediate / Commercial) for Narcotics
  // articles. `null` = no manual override (use the auto value derived from
  // the NDPS table at edit time). When set, it forces the shown/saved class
  // regardless of the table. We persist whatever the user sees (auto or
  // override) so the detail view + register match exactly.
  const [edNdpsOverride, setEdNdpsOverride] = useState<'Small' | 'Intermediate' | 'Commercial' | null>(null);
  // Camera modal
  const [editCamOpen, setEditCamOpen] = useState(false);

  const [showDelete, setShowDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);

  // ---- Initial fetch + dropdown options ----
  useEffect(() => {
    api.sections('all').then(s => setSections(s.map(x => ({ letter: x.letter, name: x.name })))).catch(() => setSections([]));
  }, []);

  // Fit the whole detail view to exactly one screen, no page scroll.
  // Render the detail sheet at full size and full column width so it
  // fills the available space (no empty side margins). We no longer apply
  // a uniform scale-to-fit-everything-on-one-screen transform: that shrank
  // the sheet's WIDTH too and recreated the blank side gaps on wide
  // screens. The page scrolls vertically if a short viewport can't fit it
  // all at once — the canonical A4 proportions are preserved in the
  // separate "Print full detail" window.
  useEffect(() => {
    const reset = () => {
      const main = document.querySelector('.main') as HTMLElement | null;
      const wrap = document.querySelector('.case-detail') as HTMLElement | null;
      if (main) { main.style.height = ''; main.style.overflow = ''; main.style.boxSizing = ''; }
      if (wrap) { wrap.style.transform = ''; wrap.style.transformOrigin = ''; wrap.style.height = ''; }
    };
    reset();
    return () => { reset(); };
  }, [caseRow, movements]);

  useEffect(() => {
    if (!idParam) return;
    setErr(null);
    setBusy(true);
    (async () => {
      try {
        const c = await api.case(idParam);
        setCaseRow(c);
        const [qr, fm, cp, catList, mv, sp] = await Promise.all([
          api.qr(c.id).catch(() => null),
          api.firMaster(c.firNo || c.id).catch(() => null),
          api.caseProperty(c.itemId).catch(() => null),
          api.itemCategories().catch(() => [] as CategoryOfItem[]),
          api.movements(c.id).catch(() => [] as MovementLogRow[]),
          api.splits(c.id).catch(() => [] as Split[]),
        ]);
        setQrUrl(qr?.dataUrl ?? null);
        setQrMask(qr?.mask ?? null);
        setFirMaster(fm);
        setCaseProperty(cp);
        setCategories(catList);
        setMovements(Array.isArray(mv) ? mv : []);
        setSplits(Array.isArray(sp) ? sp : []);
        // The Edit Category dropdown is driven by the item-categories master
        // (already loaded in `categories`), so no separate item-types fetch
        // is needed here.
      } catch (e) {
        setErr((e as Error).message);
      } finally {
        setBusy(false);
      }
    })();
  }, [idParam, refresh]);

  // ============================================================
  // Action handlers
  // ============================================================

  async function openLog() {
    if (!caseRow) return;
    setShowLog(true);
    setLogErr(null);
    setLogSplitId(null); // default to main branch
    // Use helper/logic for existing log form state
  }

  async function submitLog(data: MovementFormData) {
    if (!caseRow) return;
    if (!data.toLocation.trim()) { setLogErr('Destination location is required.'); return; }
    setLogBusy(true); setLogErr(null);
    try {
      await api.createMovement({
        caseId: caseRow.id,
        toLocation: data.toLocation.trim(),
        movedBy: data.movedBy.trim() || 'Moharrir',
        purpose: data.purpose.trim() || 'Movement',
        docRef: data.docRef || undefined,
        setStatus: (data.toStatus && STATUS_OPTIONS.includes(data.toStatus as CaseStatus)) ? (data.toStatus as CaseStatus) : undefined,
        splitId: logSplitId,
      });
      setShowLog(false);
      const [c, mv, sp] = await Promise.all([
        api.case(caseRow.id).catch(() => caseRow),
        api.movements(caseRow.id).catch(() => [] as MovementLogRow[]),
        api.splits(caseRow.id).catch(() => [] as Split[]),
      ]);
      setCaseRow(c);
      setMovements(Array.isArray(mv) ? mv : []);
      setSplits(Array.isArray(sp) ? sp : []);
    } catch (err) {
      setLogErr((err as Error).message);
    } finally {
      setLogBusy(false);
    }
  }

  // "From" location shown in the Log modal — scoped to the ACTIVE branch so a
  // split's chain never borrows the previous location of a sibling split.
  // Main branch: last main-branch toLocation (else the section as seed).
  // Split branch: last toLocation of that split's own movements (else the Main
  // branch head — the physical split-off point — never a sibling's route).
  const logFrom = useMemo(() => {
    if (logSplitId == null) {
      const main = movements.filter(m => !m.splitId);
      return main.length ? main[main.length - 1].toLocation : (caseRow?.sectionName || '—');
    }
    const branch = movements.filter(m => m.splitId === logSplitId);
    return branch.length ? branch[branch.length - 1].toLocation : '—';
  }, [movements, logSplitId, caseRow]);

  function openEdit() {
    if (!caseRow) return;
    setShowEdit(true);
    setEditErr(null);

    // ---- Step 1: FIR/DD & Receipt ----
    const isDD = recordTypeOf(caseRow, firMaster) === 'DD';
    setEdRecordType(isDD ? 'DD' : 'FIR');
    setEdFirNo(caseRow.firNo && !caseRow.firNo.startsWith('MK-') ? caseRow.firNo : '');
    setEdFirDate(caseRow.firDate || '');
    setEdReceivedBy(caseRow.receivedBy || caseProperty?.receivedBy || '');
    setEdSeizingOfficer(caseRow.seizingOfficer || '');
    // DD-extras — pull from the FIR master row (registration stored them there).
    setEdDdDate(firMaster?.ddDate || '');
    setEdNatureOfDd(firMaster?.natureOfDd || '');
    setEdNameOfDeceased(firMaster?.nameOfDeceased || '');
    setEdReportingPerson(firMaster?.reportingPerson || '');
    setEdActualSeizureDdNo(firMaster?.actualSeizureDdNo || '');
    setEdActualSeizureDate(firMaster?.actualSeizureDate || '');
    if (caseRow.legalSections && caseRow.legalSections.length) setEdUs(caseRow.legalSections.join(', '));
    else if (caseRow.legalSection) setEdUs(caseRow.legalSection);
    else setEdUs('');

    // ---- Step 2: Seized Item ----
    // Resolve the category the same way registration would: prefer the
    // category id stored in the per-item fields, then fall back to matching
    // the composed `itemType` label.  Re-hydrate sub-type + per-category
    // field values from the saved fields so the Edit form opens with the
    // exact columns that existed at registration.
    const cpFields = (caseProperty?.fields || []).map(f => ({ key: f.key, value: f.value }));
    const fMap = new Map(cpFields.map(f => [f.key, f.value]));
    const cat = findCatById(categories, fMap.get('category')) || findCatByLabel(categories, caseRow.itemType);
    setEdCatId(cat?.id || '');
    setEdSubType(fMap.get('sub_type') || '');
    const cv: Record<string, string> = {};
    for (const f of cat?.fields || []) cv[f.key] = fMap.get(f.key) || '';
    setEdCatValues(cv);
    setEdSection(caseRow.section?.replace('PART ', '') || '');
    setEdStatus(caseRow.status || 'Seized');
    setEdMoveToMalkhana(false);
    setEdFirOpen(false); setEdFirHits([]);
    setEdGdOpen(false); setEdGdHits([]);
    setEdFirLocked(false); setEdGdLocked(false);
    setEdRemarks(caseProperty?.remarks || caseRow.description || '');
    // Common seal block + quantity — hydrate from the case_property row.
    setEdPlaceOfSeizure(caseProperty?.placeOfSeizure || '');
    setEdSealSealed(caseProperty?.sealSealed || 'Yes');
    setEdSealNo(caseProperty?.sealNo || '');
    setEdSealBy(caseProperty?.sealBy || '');
    setEdQuantity(caseProperty?.quantity || '');

    // NDPS quantity class — for narcotics articles, restore any manual
    // override saved on the item (mirrors RegisterCaseModal's ndpsOverride).
    // When none was saved the user sees the live auto value from the table.
    const savedClass = fMap.get('quantity_class');
    setEdNdpsOverride(
      (savedClass === 'Small' || savedClass === 'Intermediate' || savedClass === 'Commercial')
        ? savedClass
        : null,
    );

    // ---- Photo ----
    const initialPhoto = caseRow.imageUrl || caseProperty?.photoUrl || null;
    setEdPhotoOriginalUrl(initialPhoto);
    setEdPhotoDataUrl(null);     // null = "no change to what the server has"
    setEdPhotoFile(null);
  }

  // Create splits from the SplitModal (array of {title, description}).
  async function handleCreateSplits(drafts: { title: string; description: string }[]) {
    if (!caseRow) return;
    setSplitBusy(true); setSplitErr(null);
    try {
      const created = await api.createSplits(caseRow.id, drafts);
      setSplits(prev => [...prev, ...created]);
      setShowSplit(false);
    } catch (e) {
      setSplitErr((e as Error).message);
    } finally {
      setSplitBusy(false);
    }
  }

  // Delete a split (its movements are auto-reparented to Main branch server-side).
  async function handleDeleteSplit(id: number) {
    if (!caseRow) return;
    if (!window.confirm('Delete this split? Its movements will move back to the Main branch.')) return;
    try {
      await api.deleteSplit(id);
      setSplits(prev => prev.filter(s => s.id !== id));
      setMovements(prev => prev.map(m => (m.splitId === id ? { ...m, splitId: null } : m)));
    } catch (e) {
      window.alert((e as Error).message);
    }
  }

  // Open inline edit for a split (title/description) inside the branch.
  function startEditSplit(s: Split) {
    setEditSplitId(s.id);
    setEditSplitTitle(s.title);
    setEditSplitDesc(s.description || '');
  }

  // Save inline split edit.
  async function saveEditSplit(id: number) {
    if (!editSplitTitle.trim()) return;
    try {
      const updated = await api.updateSplit(id, { title: editSplitTitle.trim(), description: editSplitDesc });
      setSplits(prev => prev.map(x => (x.id === id ? updated : x)));
      setEditSplitId(null);
    } catch (e) {
      window.alert((e as Error).message);
    }
  }

  // Open the Log modal pre-targeted at a specific split.
  function openLogForSplit(splitId: number) {
    if (!caseRow) return;
    setShowLog(true);
    setLogErr(null);
    setLogSplitId(splitId);
  }
  // Camera captured a new image — store as data-URL + File, close modal.
  function onEditCamCapture(dataUrl: string, file: File) {
    setEdPhotoDataUrl(dataUrl);
    setEdPhotoFile(file);
    setEditCamOpen(false);
  }
  // File input picked a new photo.
  async function onEditPhotoFile(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const d = await fileToDataUrl(f);
    setEdPhotoDataUrl(d);
    setEdPhotoFile(f);
  }
  // Remove the photo — clears state and we PATCH `imageUrl: null` on save.
  function clearEditPhoto() {
    setEdPhotoDataUrl('');
    setEdPhotoFile(null);
  }

  async function submitEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!caseRow) return;
    setEditBusy(true); setEditErr(null);
    try {
      const usArr = (edUs || '').split(',').map(s => s.replace(/^BNS\s+/i, '').trim()).filter(Boolean);

      // Compose the display `itemType` exactly like RegisterCaseModal does
      // at registration, and build the per-item popup `fields` array (sub_type
      // + every per-category value + the chosen category id + malkhana
      // section).  This is what makes the Edit form mirror registration.
      const cat = findCatById(categories, edCatId);
      const itemType = composeItemType(cat, edSubType);
      const ppFields: { key: string; value: string }[] = [];
      if (edSubType) ppFields.push({ key: 'sub_type', value: edSubType });
      for (const f of cat?.fields || []) {
        const v = (edCatValues[f.key] ?? '').trim();
        if (v !== '') ppFields.push({ key: f.key, value: v });
      }
      if (edCatId) ppFields.push({ key: 'category', value: edCatId });
      if (edSection) ppFields.push({ key: 'malkhana_section', value: edSection });
      // Auto-classify the NDPS quantity (Small / Intermediate / Commercial)
      // from the narcotic type + seized weight, using the official table —
      // mirror RegisterCaseModal. Honour a manual override if set.
      if (edCatId === 'narcotics' && edSubType) {
        const cls = edNdpsOverride ?? classifyNdps(edSubType, edCatValues['quantity_seized'] || '');
        if (cls !== 'Unknown') ppFields.push({ key: 'quantity_class', value: cls });
      }

      const qtyKeys = ['quantity_seized', 'net_weight', 'gross_weight', 'weight', 'quantity', 'qty', 'volume'];
      const customEditQty = qtyKeys
        .map(k => (edCatValues[k] || '').trim())
        .find(Boolean);
      const cpPatch: Partial<{
        receivedBy: string; quantity: string; remarks: string;
        placeOfSeizure: string; sealSealed: string; sealNo: string; sealBy: string;
        fields: { key: string; value: string }[];
      }> = {
        receivedBy: edReceivedBy.trim() || undefined,
        // Keep common Quantity column in sync with custom category quantity fields
        // (e.g. quantity_seized = "1.2kg") so DB never stays stuck on default "1".
        quantity: (customEditQty || edQuantity.trim()) || undefined,
        remarks:    edRemarks.trim() || undefined,
        // Seal block is now editable (mirrors registration for the generic
        // categories). Send the captured values; the server persists them.
        placeOfSeizure: edPlaceOfSeizure.trim() || undefined,
        sealSealed: edSealSealed || undefined,
        sealNo: edSealNo.trim() || undefined,
        sealBy: edSealBy.trim() || undefined,
        fields: ppFields,
      };

      // DD-extras — persist the same Step 1 columns registration wrote to the
      // fir_master row. Sent as a `firMaster` sub-payload the server upserts.
      const firMasterPatch: {
        firNo: string;
        recordType: 'FIR' | 'DD';
        ddDate?: string | null;
        natureOfDd?: string | null;
        nameOfDeceased?: string | null;
        reportingPerson?: string | null;
        actualSeizureDdNo?: string | null;
        actualSeizureDate?: string | null;
      } = {
        firNo: caseRow.firNo || caseRow.id,
        recordType: edRecordType,
        ddDate: edRecordType === 'DD' ? (edDdDate.trim() || null) : null,
        natureOfDd: edRecordType === 'DD' ? (edNatureOfDd.trim() || null) : null,
        nameOfDeceased: (edRecordType === 'DD' && edNatureOfDd === 'Unnatural Death') ? (edNameOfDeceased.trim() || null) : null,
        reportingPerson: (edRecordType === 'DD' && (edNatureOfDd === 'Lost Property' || edNatureOfDd === 'Other')) ? (edReportingPerson.trim() || null) : null,
        actualSeizureDdNo: edActualSeizureDdNo.trim() || null,
        actualSeizureDate: edActualSeizureDate.trim() || null,
      };

      const imageUrlOverride: string | null | undefined =
        edPhotoDataUrl === null
          ? undefined
          : (edPhotoDataUrl === '' ? null : edPhotoDataUrl);

      if (imageUrlOverride === null && Array.isArray(cpPatch.fields)) {
        cpPatch.fields = cpPatch.fields.filter(
          (f: { key?: string }) => !/attachment|photo|evidence_file/i.test(f.key || '')
        );
      }

      const updated = await api.updateCase(caseRow.id, {
        itemType:       itemType,
        section:        edSection,
        status:         edStatus,
        seizingOfficer: edSeizingOfficer.trim(),
        receivedBy:     edReceivedBy.trim() || null,
        firDate:        edFirDate.trim() || null,
        firNo:          edFirNo.trim() || null,
        description:    edRemarks.trim() || null,
        imageUrl:       imageUrlOverride,
        legalSections:  usArr,
        caseProperty:   cpPatch,
        firMaster:      firMasterPatch,
      });
      setCaseRow(updated);
      // Re-fetch so the on-screen detail cards reflect the edits.
      const [fresh, cpFresh, fmFresh] = await Promise.all([
        api.case(caseRow.id).catch(() => updated),
        api.caseProperty(caseRow.itemId).catch(() => null),
        api.firMaster(caseRow.firNo || caseRow.id).catch(() => null),
      ]);
      setCaseRow(fresh);
      setCaseProperty(cpFresh);
      setFirMaster(fmFresh);
      setShowEdit(false);
    } catch (err) {
      setEditErr((err as Error).message);
    } finally {
      setEditBusy(false);
    }
  }

  async function deleteCase() {
    if (!caseRow) return;
    setDeleteBusy(true); setDeleteErr(null);
    try {
      const result = await api.deleteCase(caseRow.id, caseRow.itemId);
      // After delete, navigate back to the register with a flash.
      window.history.back();
      setTimeout(() => { window.location.href = '/caseproperty'; }, 100);
      console.log('Deleted:', result);
    } catch (err) {
      setDeleteErr((err as Error).message);
    } finally {
      setDeleteBusy(false);
    }
  }

  // ============================================================
  // Print functions
  // ============================================================
  function printTag() {
    if (!qrUrl || !caseRow) return;
    const wSize = 440, hSize = 620;
    const left = Math.max(0, Math.round((window.screen.availWidth - wSize) / 2));
    const top = Math.max(0, Math.round((window.screen.availHeight - hSize) / 2));
    const w = window.open('', '_blank', `width=${wSize},height=${hSize},left=${left},top=${top},resizable=yes,scrollbars=yes`);
    if (!w) return;
    w.document.write(`<!doctype html><html><head><title>Tag · ${escapeHtml(caseRow.id)}</title>
      <style>
        *{ box-sizing: border-box; }
        html, body{ margin: 0; padding: 0; min-height: 100%; background: #e9e4d8; font-family: 'IBM Plex Sans', 'Segoe UI', Arial, sans-serif; color: #14243D; display: flex; align-items: center; justify-content: center; }
        .tag-card{ width: 360px; max-width: calc(100vw - 32px); margin: 20px auto; background: #FAF7EE; border: 2px solid #14243D; border-radius: 12px; overflow: hidden; box-shadow: 0 12px 30px rgba(20,36,61,0.18); text-align: center; }
        .tag-head{ background: #14243D; color: #fff; padding: 12px 16px; }
        .tag-head .org{ font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; opacity: 0.8; }
        .tag-head .sys{ font-size: 18px; font-weight: 700; margin-top: 2px; }
        .tag-body{ padding: 18px 20px 20px; }
        img{ width: 230px; height: 230px; border: 5px solid #14243D; border-radius: 6px; background: #fff; padding: 6px; display: block; margin: 0 auto; }
        h2{ margin: 14px 0 6px; font-size: 17px; line-height: 1.25; }
        .id{ display: inline-block; font-family: 'IBM Plex Mono', monospace; font-size: 13px; font-weight: 700; background: #FDF3D7; border: 1px solid #C89A2A; color: #14243D; padding: 4px 10px; border-radius: 6px; margin: 4px 0 8px; }
        .meta{ font-size: 12.5px; color: #4F6079; margin-top: 3px; }
        .status{ display: inline-block; margin-top: 10px; padding: 3px 10px; border-radius: 999px; background: #E6ECF2; color: #14243D; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; }
        .no-print{ margin-top: 16px; display: flex; justify-content: center; gap: 8px; }
        .no-print button{ padding: 8px 18px; border-radius: 6px; font-size: 13px; font-weight: 600; cursor: pointer; border: 1px solid #14243D; }
        .no-print .primary{ background: #14243D; color: #fff; }
        .no-print .ghost{ background: #fff; color: #14243D; }
        @media print {
          html, body{ background: #fff; display: block; }
          .tag-card{ margin: 0 auto; box-shadow: none; }
          .no-print{ display: none; }
        }
      </style></head><body>
        <div class="tag-card">
          <div class="tag-head">
            <div class="org">Haryana Police · Digital Records</div>
            <div class="sys">e-Malkhana QR Tag</div>
          </div>
          <div class="tag-body">
            <img src="${qrUrl}" />
            <h2>${escapeHtml(caseRow.itemType)}</h2>
            <div class="id">${escapeHtml(caseRow.itemId || caseRow.id)}</div>
            <div class="meta">${escapeHtml(caseRow.id)}</div>
            <div class="meta">Location: ${escapeHtml(caseRow.sectionName || '—')}</div>
            <div class="status">${escapeHtml(caseRow.status)}</div>
            <div class="no-print">
              <button class="primary" onclick="window.print()">🖨 Print Tag</button>
              <button class="ghost" onclick="window.close()">Close</button>
            </div>
          </div>
        </div>
      </body></html>`);
    w.document.close();
  }

  function printDetail() {
    if (!caseRow) return;
    const c = caseRow;
    const cp = caseProperty;
    const fm = firMaster;
    const isDD = recordTypeOf(c, fm) === 'DD';
    // Build the same Step 1 / Step 2 rows as the on-screen cards.
    const usText = detailUsText(c);
    const photoUrl = c.imageUrl || cp?.photoUrl || '';

    // Reuse the same contextbar pattern.
    const contextBar = `
      <div class="ctx">
        <span><b>Station:</b> ${escapeHtml(fm?.policeStation || '—')}</span>
        <span><b>Moharrir:</b> ${escapeHtml(cp?.receivedBy || c.receivedBy || '—')}</span>
        <span><b>Item:</b> ${escapeHtml(c.id)}</span>
      </div>`;

    const step1Rows = `
      <div><span class="k">Record Type</span><span class="v">${escapeHtml(isDD ? 'DD (Daily Diary)' : 'FIR')}</span></div>
      <div><span class="k">FIR / DD No.</span><span class="v mono">${escapeHtml(c.id)}</span></div>
      <div><span class="k">${escapeHtml(isDD ? 'DD Date' : 'FIR Date')}</span><span class="v mono">${escapeHtml(fmtDate(c.firDate))}</span></div>
      <div class="full"><span class="k">Section (U/S Legal Section)</span><span class="v mono">${escapeHtml(usText)}</span></div>
      <div><span class="k">Received By (Malkhana Moharrir)</span><span class="v">${escapeHtml(cp?.receivedBy || c.receivedBy || '—')}</span></div>
      <div><span class="k">Seized Time</span><span class="v mono">${escapeHtml(cp?.seizedTime || '—')}</span></div>
      <div><span class="k">Seizing Officer</span><span class="v">${escapeHtml(c.seizingOfficer || '—')}</span></div>
    `;

    const QTY_KEYS = ['quantity_seized', 'net_weight', 'gross_weight', 'weight', 'quantity', 'qty', 'volume'];
    const fieldQty = (cp?.fields || [])
      .filter(f => QTY_KEYS.includes((f.key || '').toLowerCase()) && String(f.value || '').trim() !== '')
      .sort((a, b) => QTY_KEYS.indexOf(a.key.toLowerCase()) - QTY_KEYS.indexOf(b.key.toLowerCase()))[0]?.value;
    const printQty = fieldQty || cp?.quantity || c.quantity || c.itemSub || '—';

    const step2Rows = `
      <div><span class="k">Category of Item</span><span class="v">${escapeHtml(c.itemType)}</span></div>
      <div><span class="k">Location</span><span class="v">${escapeHtml(c.sectionName || '—')}</span></div>
      <div><span class="k">Quantity</span><span class="v">${escapeHtml(printQty)}</span></div>
      <div class="full"><span class="k">Item Description</span><span class="v">${escapeHtml(cp?.remarks || c.description || '—')}</span></div>
    `;

    const movementHtml = movements.length === 0
      ? '<div class="empty">No movements recorded yet.</div>'
      : `<ol class="timeline">${movements.map((m) => {
          return `<li>
            <div class="t-route">${escapeHtml(m.fromLocation || 'New')}<span class="t-arrow">→</span>${escapeHtml(m.toLocation || '—')}</div>
            <div class="t-meta">${escapeHtml(m.movedBy || '—')} · ${fmtTime(m.timestamp)}${m.purpose ? ' · ' + escapeHtml(m.purpose) : ''}</div>
          </li>`;
        }).join('')}</ol>`;

    const html = `<!doctype html><html><head><title>Case Detail · ${escapeHtml(c.id)}</title>
      <style>
        @page { size: A4; margin: 14mm; }
        html, body { min-height: 100%; }
        body  { font-family: 'IBM Plex Sans', 'Segoe UI', Arial, sans-serif; color: #14243D; margin: 0; padding: 18px 16px 32px; background: #e9e4d8; box-sizing: border-box; }
        .sheet { width: 100%; max-width: 210mm; min-height: 269mm; margin: 0 auto; padding: 14mm; background: #FAF7EE; border: 1px solid #d5c5a1; border-radius: 8px; box-shadow: 0 12px 32px rgba(20,36,61,0.16); display: flex; flex-direction: column; box-sizing: border-box; }
        h1, h2, h3 { font-family: 'Rajdhani', sans-serif; color: #14243D; margin: 0; }
        .dept { background: #14243D; color: #fff; border-radius: 4px; padding: 12px 16px; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; }
        .dept .org { font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.8; }
        .dept .sys { font-size: 22px; font-weight: 700; margin-top: 2px; }
        .dept .r { text-align: right; }
        .stamp{ display: inline-block; padding: 5px 12px; border-radius: 3px; background: #E6ECF2; color: #14243D; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; border: 1px solid rgba(255,255,255,0.35); }
        .stamp.tone-warn { background: #FFEED1; color: #8A4B00; }
        .stamp.tone-good { background: #D6F0DC; color: #1A5A33; }
        .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #8C7A54; padding-bottom: 8px; margin-bottom: 10px; }
        .id   { font-family: 'IBM Plex Mono', monospace; font-size: 12px; color: #8C7A54; }
        .title{ font-size: 30px; margin: 4px 0; }
        .sub  { color: #4F6079; font-size: 13px; }
        .card { border: 1px solid #D9D2C2; border-radius: 5px; padding: 14px 16px; margin-bottom: 12px; background: #fff; }
        .card h3 { font-size: 15px; text-transform: uppercase; letter-spacing: 0.06em; color: #14243D; margin: 0 0 10px; padding-bottom: 7px; border-bottom: 1px solid #D9D2C2; }
        .ctx { display: flex; flex-wrap: wrap; gap: 18px; padding: 10px 12px; background: #F2EDDB; border: 1px solid #A99968; border-radius: 4px; margin-bottom: 12px; font-size: 13px; align-items: center; }
        .ctx b { color: #8C7A54; text-transform: uppercase; font-size: 11px; letter-spacing: 0.06em; margin-right: 5px; }
        .step1-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; }
        .step1-head .left { flex: 1; min-width: 0; }
        .step1-qr { flex: 0 0 auto; text-align: center; padding: 8px 10px; border: 1px solid #D9D2C2; border-radius: 4px; background: #fff; }
        .step1-qr img { width: 150px; height: 150px; display: block; border: 3px solid #14243D; }
        .step1-qr-cap { font-size: 10px; color: #4F6079; margin-top: 4px; max-width: 150px; }
        .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px 20px; }
        .k { font-size: 11px; text-transform: uppercase; color: #8C7A54; display: block; letter-spacing: 0.06em; margin-bottom: 2px; }
        .v { font-size: 14px; color: #14243D; font-weight: 500; word-break: break-word; }
        .v.mono { font-family: 'IBM Plex Mono', monospace; font-size: 13.5px; }
        .full { grid-column: 1 / -1; }
        .bottom-row { display: flex; gap: 14px; margin-bottom: 12px; align-items: stretch; flex: 1; min-height: 230px; }
        .bottom-row .movement-card { flex: 1.15 1 0; display: flex; flex-direction: column; }
        .bottom-row .evidence-card { flex: 1 1 0; display: flex; flex-direction: column; }
        .movement-card .timeline-wrap { flex: 1; }
        .movement-card .empty { min-height: 200px; display: flex; align-items: center; }
        .evidence-card { border: 2px solid #14243D; padding: 14px 16px; }
        .evidence-card h3 { font-size: 15px; color: #14243D; border-bottom: 2px solid #14243D; padding-bottom: 8px; }
        .evidence-card .evidence-body { flex: 1; display: flex; align-items: center; justify-content: center; min-height: 200px; padding: 10px; background: #FAF7EE; border-radius: 4px; text-align: center; }
        .evidence-card .evidence-body.empty { color: #4F6079; font-style: italic; font-size: 13px; border: 1px dashed #D9D2C2; }
        .photo-lg { max-width: 100%; max-height: 420px; display: inline-block; border: 2px solid #14243D; border-radius: 4px; box-shadow: 0 2px 8px rgba(20,36,61,0.12); }
        .movement-card { border: 2px solid #14243D; padding: 14px 16px; }
        .movement-card h3 { font-size: 15px; color: #14243D; border-bottom: 2px solid #14243D; padding-bottom: 8px; display: flex; justify-content: space-between; align-items: baseline; }
        .movement-card h3 .muted { font-size: 12px; font-weight: 400; color: #4F6079; text-transform: none; letter-spacing: 0; }
        .timeline { list-style: none; padding: 0; margin: 6px 0 0; }
        .timeline li { position: relative; padding: 5px 10px 5px 14px; border-left: 2px solid #14243D; margin-left: 5px; margin-bottom: 5px; background: #F2EDDB; border-radius: 0 4px 4px 0; }
        .timeline li:last-child { margin-bottom: 0; border-left-color: transparent; }
        .t-route { font-size: 13px; font-weight: 600; color: #14243D; word-break: break-word; }
        .t-arrow { color: #8C7A54; font-weight: 700; margin: 0 6px; }
        .t-meta  { font-size: 11px; color: #4F6079; margin-top: 2px; }
        .empty   { color: #4F6079; font-size: 12px; font-style: italic; }
        .sign { display: flex; gap: 24px; margin-top: auto; padding-top: 14px; border-top: 1px solid #D9D2C2; }
        .sign .col { flex: 1; }
        .sign .line { border-top: 1px solid #14243D; margin-top: 36px; padding-top: 5px; font-size: 11px; color: #4F6079; text-transform: uppercase; letter-spacing: 0.04em; }
        .footer  { display: flex; justify-content: space-between; font-size: 10.5px; color: #4F6079; margin-top: 10px; }
        .noprint { max-width: 210mm; margin: 0 auto 12px; display: flex; justify-content: space-between; align-items: center; gap: 10px; background: #fffdf8; border: 1px solid #d5c5a1; border-radius: 8px; padding: 8px 14px; box-sizing: border-box; }
        .noprint .lbl { font-size: 12.5px; font-weight: 700; color: #14243D; }
        .noprint .btns { display: flex; gap: 8px; }
        .noprint button { padding: 7px 16px; border: 1px solid #14243D; background: #14243D; color: #fff; border-radius: 6px; cursor: pointer; font-weight: 600; font-size: 12.5px; }
        .noprint button.ghost { background: #fff; color: #14243D; }
        @media print {
          body { background: #fff; padding: 0; }
          .sheet { max-width: none; margin: 0; padding: 0; border: none; border-radius: 0; box-shadow: none; background: #FAF7EE; }
          .noprint { display: none; }
        }
      </style></head><body>
        <div class="noprint">
          <span class="lbl">Case Detail Preview · A4</span>
          <div class="btns">
            <button onclick="window.print()">🖨 Print this page</button>
            <button class="ghost" onclick="window.close()">Close</button>
          </div>
        </div>
        <div class="sheet">
        <div class="dept">
          <div>
            <div class="org">Haryana Police · Digital Records</div>
            <div class="sys">e-Malkhana</div>
          </div>
          <div class="r"><span class="stamp ${STATUS_TONE[c.status] || ''}">${escapeHtml(c.status)}</span></div>
        </div>
        <div class="head">
          <div>
            <h1 class="title">${escapeHtml(c.itemType)}</h1>
            ${c.itemSub ? `<div class="sub">${escapeHtml(c.itemSub)}</div>` : ''}
          </div>
          <div style="text-align:right">
            <div class="id">${escapeHtml(c.id)}</div>
          </div>
        </div>
        ${contextBar}
        <div class="card">
          <h3>Step 1 of 2 — ${escapeHtml(isDD ? 'DD' : 'FIR')} &amp; Receipt</h3>
          <div class="step1-head">
            <div class="left">
              <div class="grid">${step1Rows}</div>
            </div>
            ${qrUrl ? `
            <div class="step1-qr">
              <img src="${escapeHtml(qrUrl)}" alt="Encrypted QR" />
            </div>` : ''}
          </div>
        </div>
        <div class="card">
          <h3>Step 2 of 2 — Seized Item Details</h3>
          <div class="grid">${step2Rows}</div>
        </div>
        ${(movements.length > 0 || photoUrl) ? `
        <div class="bottom-row">
          <div class="card movement-card">
            <h3>Movement Chain <span class="muted">(${movements.length} ${movements.length === 1 ? 'entry' : 'entries'})</span></h3>
            <div class="timeline-wrap">${movementHtml}</div>
          </div>
          ${photoUrl ? `
          <div class="card evidence-card">
            <h3>Photo of Seized Object</h3>
            <div class="evidence-body">
              <img class="photo-lg" src="${escapeHtml(photoUrl)}" alt="${escapeHtml(c.itemType)}" />
            </div>
          </div>` : `<div class="card evidence-card empty-photo"><h3>Photo of Seized Object</h3><div class="evidence-body empty">No photo was uploaded at registration.</div></div>`}
        </div>` : `
        <div class="bottom-row">
          <div class="card movement-card">
            <h3>Movement Chain <span class="muted">(${movements.length} ${movements.length === 1 ? 'entry' : 'entries'})</span></h3>
            <div class="timeline-wrap empty">No movements recorded yet.</div>
          </div>
          <div class="card evidence-card empty-photo">
            <h3>Photo of Seized Object</h3>
            <div class="evidence-body empty">No photo was uploaded at registration.</div>
          </div>
        </div>`}
        <div class="sign">
          <div class="col"><div class="line">Signature of Malkhana Moharrir</div></div>
          <div class="col"><div class="line">Signature of Seizing Officer</div></div>
          <div class="col"><div class="line">Verified by (SHO / In-charge)</div></div>
        </div>
        <div class="footer">
          <span>e-Malkhana · Case Detail</span>
          <span>Printed: ${escapeHtml(new Date().toLocaleString('en-IN'))}</span>
        </div>
        </div>
      </body></html>`;
    const wSize = Math.min(920, window.screen.availWidth - 40);
    const hSize = Math.min(900, window.screen.availHeight - 40);
    const left = Math.max(0, Math.round((window.screen.availWidth - wSize) / 2));
    const top = Math.max(0, Math.round((window.screen.availHeight - hSize) / 2));
    const w = window.open('', '_blank', `width=${wSize},height=${hSize},left=${left},top=${top},resizable=yes,scrollbars=yes`);
    if (!w) return;
    w.document.write(html);
    w.document.close();
  }

  // ============================================================
  // Render
  // ============================================================

  if (busy) return <div className="empty-state">Loading…</div>;
  if (err) {
    return (
      <div className="empty-state">
        <p>❌ {err}</p>
        <Link to="/caseproperty" className="emk-back-btn">← Back</Link>
      </div>
    );
  }
  if (!caseRow) return null;

  const c = caseRow;
  const cp = caseProperty;
  const fm = firMaster;
  const recordType = recordTypeOf(c, fm);
  const isDD = recordType === 'DD';

  // Collect all evidence photos / attachments.
  // Order matters for legacy rows created before the single-URL fix:
  //   1) Explicit attachments array / field entries are canonical.
  //   2) Only fall back to cp.photoUrl / c.imageUrl if no attachment image exists
  //      (prevents old rows from rendering 3 copies of the same photo: raw dataUrl,
  //      server re-upload UUID-A, and client upload UUID-B).
  const evidenceMedia: { url: string; label: string; isPdf: boolean }[] = [];
  const seenUrls = new Set<string>();
  const pushMedia = (rawUrl?: string | null, label?: string) => {
    const u = String(rawUrl || '').trim();
    if (!u || seenUrls.has(u)) return;
    seenUrls.add(u);
    const isPdf = /\.pdf(\?|$)/i.test(u) || u.startsWith('data:application/pdf');
    evidenceMedia.push({ url: u, label: label || (isPdf ? 'Document' : 'Evidence Photo'), isPdf });
  };
  const rawAtt = (c as any).attachments || (cp as any)?.attachments;
  if (Array.isArray(rawAtt)) {
    rawAtt.forEach((a: any, idx: number) => {
      if (typeof a === 'string') pushMedia(a, `Attachment ${idx + 1}`);
      else if (a && (a.url || a.dataUrl)) pushMedia(a.url || a.dataUrl, a.name || `Attachment ${idx + 1}`);
    });
  }
  (cp?.fields || []).forEach((f) => {
    if (/attachment|photo|evidence_file/i.test(f.key || '') && f.value) {
      try {
        const parsed = JSON.parse(f.value);
        if (Array.isArray(parsed)) {
          parsed.forEach((x: any, idx: number) => {
            if (typeof x === 'string') pushMedia(x, `File ${idx + 1}`);
            else if (x?.url) pushMedia(x.url, x.name || `File ${idx + 1}`);
          });
        } else {
          pushMedia(f.value, f.key);
        }
      } catch {
        if (/^https?:\/\/|^\/|^data:/i.test(f.value.trim())) pushMedia(f.value, f.key);
      }
    }
  });
  const hasAttachmentImage = evidenceMedia.some(m => !m.isPdf);
  if (!hasAttachmentImage) {
    if (cp?.photoUrl) {
      pushMedia(cp.photoUrl, 'Evidence Photo');
      // Avoid adding a duplicate raw base64 copy when cp.photoUrl is already stored.
      if (c.imageUrl && !/^data:/i.test(String(c.imageUrl).trim())) {
        pushMedia(c.imageUrl, 'Evidence Photo');
      }
    } else {
      pushMedia(c.imageUrl, 'Evidence Photo');
    }
  }
  const firstMedia = evidenceMedia[0] || null;
  const extraMediaCount = Math.max(0, evidenceMedia.length - 1);

  return (
    <div className="case-detail">
      {/* ===== Top action bar ===== */}
      <div className="case-detail-bar">
        <Link to="/caseproperty" className="link-back">← All Case Property</Link>
        <div className="case-detail-actions">
          <button
            className="btn"
            type="button"
            onClick={openLog}
            disabled={c.status === 'Disposed' && splits.length === 0}
            title={c.status === 'Disposed' && splits.length === 0 ? 'Item is Disposed — no further movements allowed' : undefined}
          >
            {c.status === 'Disposed' && splits.length === 0 ? '🔒 Disposed · Locked' : '＋ Log New Movement'}
          </button>
          <button className="btn ghost" type="button" onClick={() => setShowSplit(true)}>⊟ Split Item</button>
          <button className="btn ghost" type="button" onClick={openEdit}>✎ Edit Case Property</button>
          <button className="btn ghost" type="button" onClick={printTag}>🏷 Print Tag</button>
          <button className="btn ghost" type="button" onClick={printDetail}>🖨 Print full detail</button>
          <button
            className="btn ghost danger"
            type="button"
            onClick={() => { setDeleteErr(null); setShowDelete(true); }}
          >
            🗑 Delete
          </button>
        </div>
      </div>

      {/* ============================================================
          SINGLE-PAGE A4 LAYOUT — mirrors the printable Case Detail
          exactly so what the user prints is exactly what they see.
          {/* ============================================================
              SINGLE-PAGE A4 LAYOUT — mirrors the printable Case Detail
              exactly so what the user prints is exactly what they see.
              Every section (Step 1 + Step 2 + Movement + Photo) lives
              inside ONE A4 sheet so nothing scrolls off the screen.
              ============================================================ */}
          <div className="case-a4-sheet cpd-reg-sheet">

            {/* Title + status stamp + docked QR code (Option C Register Sheet) */}
            <div className="cpd-reg-head">
              <div className="cpd-reg-head-left">
                <div className="cpd-reg-id">
                  {c.firNo && c.firNo !== 'FIR' && c.firNo !== 'DD' && !c.firNo.startsWith('MK-') ? c.firNo : (c.itemId || c.id)}
                  {c.itemId && c.firNo && c.firNo !== 'FIR' && c.firNo !== 'DD' && !c.firNo.startsWith('MK-') && (
                    <span className="cpd-reg-dot"> · {c.itemId}</span>
                  )}
                </div>
                <h1 className="cpd-reg-title">{c.itemType}</h1>
                {c.itemSub && <div className="cpd-reg-sub">{c.itemSub}</div>}
              </div>
              <div className="cpd-reg-head-right">
                <span className={`case-a4-stamp ${STATUS_TONE[c.status] || ''}`}>{c.status}</span>
                <div className="cpd-media-qr-stack">
                  <div className="cpd-media-qr-row">
                    {firstMedia ? (
                      <button
                        type="button"
                        className="cpd-hero-media"
                        onClick={() => { setGalleryIdx(evidenceMedia.length === 1 ? 0 : null); setShowGallery(true); }}
                        title={extraMediaCount > 0 ? `View all ${evidenceMedia.length} files` : 'View evidence photo'}
                      >
                        {firstMedia.isPdf ? (
                          <span className="cpd-hero-pdf">📄<span>PDF</span></span>
                        ) : (
                          <img src={firstMedia.url} alt={`Seized ${c.itemType}`} />
                        )}
                        {extraMediaCount > 0 && (
                          <span className="cpd-hero-media-more">+{extraMediaCount} more</span>
                        )}
                      </button>
                    ) : (
                      <div className="cpd-hero-media-empty" title="No photo uploaded">
                        <span aria-hidden="true">📷</span>
                        <span>No Photo</span>
                      </div>
                    )}
                    {qrUrl ? (
                      <button
                        type="button"
                        className="cpd-reg-qr"
                        style={{ cursor: 'pointer', padding: 6 }}
                        onClick={() => setShowQrModal(true)}
                        title={qrMask ? `${qrMask} — click to enlarge` : 'Click to enlarge QR code'}
                        aria-label="Enlarge QR code"
                      >
                        <img src={qrUrl} alt={`Encrypted QR for ${c.id}`} className="cpd-reg-qr-img" />
                      </button>
                    ) : (
                      <div className="cpd-reg-qr">
                        <div className="cpd-reg-qr-ph">No QR</div>
                      </div>
                    )}
                  </div>
                  {qrMask && (
                    <span className="cpd-qr-enc-cap" title={qrMask}>🔒 Encrypted · scan with e-Malkhana</span>
                  )}
                </div>
              </div>
            </div>

            {/* MIDDLE ROW: FIR & Receipt Details | Seized Item Details (side-by-side, laser-aligned) */}
            <div className="cpd-mid-split">
              {/* LEFT: FIR & Receipt Details — strict 3-column grid */}
              <div className="cpd-mid-col">
                <div className="cpd-reg-sec-head">
                  <h3>{isDD ? 'DD' : 'FIR'} &amp; Receipt Details</h3>
                </div>
                <div className="cpd-fir-grid">
                  <div className="cpd-f-cell">
                    <span className="k">Type</span>
                    <span className="v">{isDD ? 'DD' : 'FIR'}</span>
                  </div>
                  <div className="cpd-f-cell">
                    <span className="k">FIR / DD No.</span>
                    <span className="v mono">{c.firNo && c.firNo !== 'FIR' && c.firNo !== 'DD' && !c.firNo.startsWith('MK-') ? c.firNo : '—'}</span>
                  </div>
                  <div className="cpd-f-cell">
                    <span className="k">{isDD ? 'DD Date & Time' : 'FIR Date & Time'}</span>
                    <span className="v">{fmtDate(c.firDate)}{cp?.seizedTime ? ` · ${cp.seizedTime}` : ' · —'}</span>
                  </div>
                </div>
                <div className="cpd-fir-grid">
                  <div className="cpd-f-cell">
                    <span className="k">Location</span>
                    <span className="v">
                      {c.sectionName || '—'}
                    </span>
                  </div>
                  <div className="cpd-f-cell">
                    <span className="k">Received By (MM)</span>
                    <span className="v">{cp?.receivedBy || c.receivedBy || '—'}</span>
                  </div>
                  <div className="cpd-f-cell">
                    <span className="k">Seizing Officer</span>
                    <span className="v">{c.seizingOfficer || '—'}</span>
                  </div>
                </div>
                <div className="cpd-fir-grid">
                  <div className="cpd-f-cell full">
                    <span className="k">Section (U/S Legal Section)</span>
                    <span className="v mono">{detailUsText(c)}</span>
                  </div>
                </div>
              </div>

              {/* RIGHT: Seized Item Details — strict 2-column grid */}
              <div className="cpd-mid-col">
                <div className="cpd-reg-sec-head">
                  <h3>Seized Item Details</h3>
                </div>
                <div className="cpd-item-grid">
                  <div className="cpd-f-cell">
                    <span className="k">Category of Item</span>
                    <span className="v">{c.itemType}</span>
                  </div>
                  <div className="cpd-f-cell">
                    <span className="k">Quantity</span>
                    <span className="v">{(() => {
                      const QTY_KEYS = ['quantity_seized', 'net_weight', 'gross_weight', 'weight', 'quantity', 'qty', 'volume'];
                      const fieldQty = (cp?.fields || [])
                        .filter(f => QTY_KEYS.includes((f.key || '').toLowerCase()) && String(f.value || '').trim() !== '')
                        .sort((a, b) => QTY_KEYS.indexOf(a.key.toLowerCase()) - QTY_KEYS.indexOf(b.key.toLowerCase()))[0]?.value;
                      return fieldQty || cp?.quantity || c.quantity || c.itemSub || '—';
                    })()}</span>
                  </div>
                </div>
                {(() => {
                  const cpFields = (cp?.fields || []).map(f => ({ key: f.key, value: f.value }));
                  const fMapD = new Map(cpFields.map(f => [f.key, f.value]));
                  const isNarc = (findCatById(categories, fMapD.get('category')) || findCatByLabel(categories, c.itemType))?.id === 'narcotics';
                  if (!isNarc) return null;
                  const cls = classifyNdps(fMapD.get('sub_type') || '', fMapD.get('quantity_seized') || '');
                  if (cls === 'Unknown') return null;
                  const tone = cls === 'Small' ? 'small' : cls === 'Intermediate' ? 'inter' : 'comm';
                  return (
                    <div className="cpd-item-grid">
                      <div className="cpd-f-cell full">
                        <span className="k">NDPS Quantity Class</span>
                        <span className={`ndps-class ndps-${tone} ndps-detail`}>{cls} Quantity</span>
                      </div>
                    </div>
                  );
                })()}
                <div className="cpd-item-grid cpd-item-grow">
                  <div className="cpd-f-cell full">
                    <span className="k">Item Description</span>
                    <span className="v">{cp?.remarks || c.description || '—'}</span>
                  </div>
                </div>
              </div>
            </div>

            {(() => {
              const fieldsArr = cp?.fields || [];
              const otherStation = fieldsArr.find(f => f.key === 'other_malkhana_station')?.value?.trim() || '';
              const otherFir = fieldsArr.find(f => f.key === 'other_malkhana_fir')?.value?.trim() || '';
              const storage = (cp as any)?.physicalStorage ? String((cp as any).physicalStorage).trim() : '';
              const isOther =
                /dusra\s*malkhana|other\s*malkhana/i.test(c.sectionName || '') ||
                /^other\s*malkhana/i.test(storage) ||
                Boolean(otherStation || otherFir);
              if (!isOther) return null;
              return (
                <div className="cpd-reg-section" style={{ background: '#fffaf0', borderTop: '2px solid #d9b06c' }}>
                  <div className="cpd-reg-sec-head" style={{ background: '#fff4df', borderBottom: '1px solid #e7c896' }}>
                    <h3 style={{ color: '#7a4604' }}>Other Malkhana Details</h3>
                  </div>
                  <div className="cpd-reg-grid">
                    <div className="cpd-reg-cell">
                      <span className="k">Other Station Name</span>
                      <span className="v" style={{ color: '#7a4604', fontWeight: 700 }}>{otherStation || '—'}</span>
                    </div>
                    <div className="cpd-reg-cell">
                      <span className="k">Other Station FIR / Ref No.</span>
                      <span className="v mono">{otherFir || '—'}</span>
                    </div>
                    {storage && (
                      <div className="cpd-reg-cell cpd-reg-span2">
                        <span className="k">Storage / Registration Details</span>
                        <span className="v">{storage}</span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* MOVEMENT CHAIN — full width (Photo moved beside QR in header) */}
            <div className="case-a4-bottom cpd-mv-fullwidth">
              <div className="case-a4-card case-a4-movement">
                <h3>
                  Movement Chain
                  <span className="muted"> ({movements.length} {movements.length === 1 ? 'entry' : 'entries'})</span>
                </h3>
                {movements.length === 0
                  ? <div className="case-a4-empty">No movements recorded yet.</div>
                  : (
                    <div className="cpd-mv-table-wrap">
                      <table className="cpd-mv-table">
                        <thead>
                          <tr>
                            <th>Branch</th>
                            <th>Route (From → To)</th>
                            <th>Purpose</th>
                            <th>Officer &amp; Date</th>
                            <th>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {movements
                            .slice()
                            .sort((a, b) => Date.parse(b.timestamp || '') - Date.parse(a.timestamp || ''))
                            .map((m, idx) => {
                              const sp = m.splitId ? splits.find(s => s.id === m.splitId) : null;
                              const qtyMatch = sp ? String(sp.description || '').match(/Qty:\s*([^·]+)/i) : null;
                              const branchLabel = sp
                                ? `${sp.title}${qtyMatch ? ` · ${qtyMatch[1].trim()}` : ''}`
                                : 'Main item';
                              const st = m.status || c.status;
                              return (
                                <tr key={`${m.id ?? idx}`}>
                                  <td>
                                    <span className={`cpd-branch-tag${sp ? ' split' : ''}`}>{branchLabel}</span>
                                  </td>
                                  <td className="cpd-mv-route">
                                    <span>{m.fromLocation || 'Main'}</span>
                                    <span className="cpd-mv-arrow">→</span>
                                    <span>{m.toLocation || '—'}</span>
                                  </td>
                                  <td className="cpd-mv-purpose">{m.purpose || '—'}</td>
                                  <td className="cpd-mv-meta">{m.movedBy || '—'} · {fmtTime(m.timestamp)}</td>
                                  <td>
                                    <span className={`mv-status-pill ${STATUS_TONE[st as CaseStatus] || ''}`}>{st}</span>
                                  </td>
                                </tr>
                              );
                            })}
                        </tbody>
                      </table>
                    </div>
                  )}
              </div>
            </div>

      {/* Enlarged QR Code In-Page Lightbox */}
      {showQrModal && qrUrl && (
        <div
          className="overlay open cpd-lb-overlay"
          role="dialog"
          aria-modal="true"
          tabIndex={-1}
          autoFocus
          onKeyDown={e => { if (e.key === 'Escape') setShowQrModal(false); }}
          onClick={e => { if (e.target === e.currentTarget) setShowQrModal(false); }}
        >
          <div className="cpd-lb-shell" style={{ maxWidth: 420 }}>
            <div className="cpd-lb-head">
              <div className="cpd-lb-head-left">
                <span className="cpd-lb-title">QR Tag · {c.itemId || c.id}</span>
              </div>
              <div className="cpd-lb-actions">
                <a href={qrUrl} download={`QR-${c.itemId || c.id}.png`} className="cpd-lb-btn">⬇ Download</a>
                <button type="button" className="cpd-lb-btn" onClick={() => setShowQrModal(false)}>✕ Close</button>
              </div>
            </div>
            <div className="cpd-lb-stage" style={{ flexDirection: 'column', gap: 12, minHeight: 330 }}>
              <div style={{ background: '#fff', padding: 14, borderRadius: 12, boxShadow: '0 8px 24px rgba(0,0,0,0.3)' }}>
                <img src={qrUrl} alt={`Encrypted QR for ${c.id}`} style={{ width: 250, height: 250, display: 'block' }} />
              </div>
              <div style={{ color: '#f0c75e', fontSize: 12, fontWeight: 700, textAlign: 'center' }}>
                🔒 Encrypted · scan with e-Malkhana
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Evidence Photo / Attachments — Step 1: Grid, Step 2: Only clicked file opens BIG (no new tab) */}
      {showGallery && evidenceMedia.length > 0 && (() => {
        const hasMany = evidenceMedia.length > 1;
        if (galleryIdx == null) {
          return (
            <div
              className="overlay open"
              role="dialog"
              aria-modal="true"
              tabIndex={-1}
              autoFocus
              onKeyDown={e => { if (e.key === 'Escape') setShowGallery(false); }}
              onClick={e => { if (e.target === e.currentTarget) setShowGallery(false); }}
            >
              <div className="form-card" style={{ maxWidth: 620 }}>
                <button type="button" className="tag-close" onClick={() => setShowGallery(false)} aria-label="Close">✕</button>
                <h3>Evidence Attachments ({evidenceMedia.length})</h3>
                <div className="sub">{c.itemId} · Click any file to preview it full-size on this page</div>
                <div className="cpd-gal-grid">
                  {evidenceMedia.map((m, i) => (
                    <button
                      key={i}
                      type="button"
                      className="cpd-gal-item"
                      style={{ cursor: 'pointer', padding: 0, textAlign: 'left', font: 'inherit' }}
                      onClick={() => setGalleryIdx(i)}
                      title={`Preview ${m.label}`}
                    >
                      {m.isPdf ? (
                        <div className="cpd-gal-pdf">📄 PDF Document</div>
                      ) : (
                        <img src={m.url} alt={m.label} />
                      )}
                      <span className="cpd-gal-cap">{m.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          );
        }
        const safeIdx = Math.min(galleryIdx, evidenceMedia.length - 1);
        const cur = evidenceMedia[safeIdx];
        return (
          <div
            className="overlay open cpd-lb-overlay"
            role="dialog"
            aria-modal="true"
            tabIndex={-1}
            autoFocus
            onKeyDown={e => {
              if (e.key === 'Escape') {
                if (hasMany) setGalleryIdx(null);
                else setShowGallery(false);
              }
            }}
            onClick={e => {
              if (e.target === e.currentTarget) {
                if (hasMany) setGalleryIdx(null);
                else setShowGallery(false);
              }
            }}
          >
            <div className="cpd-lb-shell">
              <div className="cpd-lb-head">
                <div className="cpd-lb-head-left">
                  {hasMany && (
                    <button type="button" className="cpd-lb-btn" onClick={() => setGalleryIdx(null)}>← All files</button>
                  )}
                  <span className="cpd-lb-title">{cur.label}</span>
                </div>
                <div className="cpd-lb-actions">
                  <a href={cur.url} download={cur.label} className="cpd-lb-btn">⬇ Download</a>
                  <button type="button" className="cpd-lb-btn" onClick={() => setShowGallery(false)}>✕ Close</button>
                </div>
              </div>
              <div className="cpd-lb-stage">
                {cur.isPdf ? (
                  <iframe src={cur.url} title={cur.label} className="cpd-lb-iframe" />
                ) : (
                  <img src={cur.url} alt={cur.label} className="cpd-lb-img" />
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Footer (printed-style) + back link, all inside the scaling sheet */}
      <div className="case-a4-footer">
        <span>e-Malkhana · Case Detail · {recordType} {c.id}</span>
        <span className="case-a4-footer-right">
          <Link to="/caseproperty" className="emk-back-btn">← Back</Link>
          <span className="case-a4-footer-ts">{escapeHtml(new Date().toLocaleString('en-IN'))}</span>
        </span>
      </div>
    </div>

      {/* ============================================================
          Action modals (Log / Edit / Delete)
          ============================================================ */}

      {/* Log New Movement */}
      {showLog && createPortal(
        <div className="overlay open overlay-center" onClick={e => { if (e.target === e.currentTarget && !logBusy) setShowLog(false); }}>
          <div className="form-card cpd-center-card cpd-card-md">
            <button type="button" className="tag-close" onClick={() => setShowLog(false)} aria-label="Close">✕</button>
            <h3>
              {logSplitId != null ? 'Log Movement for Split' : 'Log / Edit Movement'} — {c.id}
            </h3>
            {logSplitId != null && (() => {
              const sp = splits.find(s => s.id === logSplitId);
              const bm = movements.filter(m => m.splitId === logSplitId);
              const latest = bm.length > 0
                ? bm.slice().sort((a, b) => Date.parse(b.timestamp || '') - Date.parse(a.timestamp || ''))[0]
                : null;
              const st = latest?.status || '—';
              const dCount = latest?.timestamp
                ? Math.max(0, Math.floor((Date.now() - Date.parse(latest.timestamp)) / 86400000))
                : null;
              return (
                <div style={{
                  marginBottom: 10, padding: '8px 12px', borderRadius: 8,
                  background: '#fffbeb', border: '1px solid #f59e0b',
                  color: '#78350f', fontSize: 12, lineHeight: 1.4,
                }}>
                  <div><b>{sp?.title || `Split #${logSplitId}`}</b> · Current status: <b>{st}</b>{dCount !== null ? ` (${dCount}d)` : ''}</div>
                  <div style={{ fontSize: 11, marginTop: 2 }}>Main item status stays <b>{c.status}</b> — only this split branch updates.</div>
                </div>
              );
            })()}
            <div className="sub">{c.itemType} · Current: {c.sectionName}</div>

            {/* Compact Select Quantity dropdown: pick Main (remaining/total) or any Split */}
            {splits.length > 0 && (() => {
              const splitQtyText = (desc?: string | null) => {
                const m = String(desc || '').match(/Qty:\s*([^·]+)/i);
                return m ? m[1].trim() : '';
              };
              const mainQty = (c as any).remainingQty || (c as any).remainingQuantity || cp?.quantity || c.quantity || '';
              const activeSplit = logSplitId != null ? splits.find(s => s.id === logSplitId) : null;
              const activeQtyLabel = activeSplit ? splitQtyText(activeSplit.description) : mainQty;
              return (
                <>
                  <div className="cpd-log-qty-bar">
                    <label className="cpd-log-qty-label">
                      <span className="cpd-log-qty-k">Select Quantity / Split</span>
                      <select
                        className="cpd-log-qty-select"
                        value={logSplitId != null ? String(logSplitId) : ''}
                        onChange={e => setLogSplitId(e.target.value ? Number(e.target.value) : null)}
                        disabled={logBusy}
                      >
                        <option value="">Total / Remaining{mainQty ? ` — ${mainQty}` : ''}</option>
                        {splits.map(s => {
                          const sq = splitQtyText(s.description);
                          return (
                            <option key={s.id} value={String(s.id)}>
                              {s.title}{sq ? ` — ${sq}` : ''}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                    {logSplitId == null && (
                      <div style={{
                        marginTop: 6,
                        fontSize: 11.5,
                        color: '#7a5200',
                        background: '#fdf3d7',
                        border: '1px solid #e6c675',
                        borderRadius: 6,
                        padding: '5px 9px',
                      }}>
                        Note: This updates the <b>main item branch</b>. To move or return a specific split to <b>In Malkhana</b>, select it above.
                      </div>
                    )}
                  </div>

                  <MovementForm
                    caseRow={c}
                    fromLocation={logFrom}
                    busy={logBusy}
                    submitLabel={activeQtyLabel ? `Record movement (${activeQtyLabel})` : 'Record movement'}
                    onSubmit={submitLog}
                    onCancel={() => setShowLog(false)}
                  />
                </>
              );
            })()}

            {splits.length === 0 && (
              <MovementForm
                caseRow={c}
                fromLocation={logFrom}
                busy={logBusy}
                submitLabel="Record movement"
                onSubmit={submitLog}
                onCancel={() => setShowLog(false)}
              />
            )}
            {logErr && <div className="form-msg show error" style={{ marginTop: 8 }}>{logErr}</div>}
          </div>
        </div>,
        document.body,
      )}

      {/* Split Item modal */}
      {showSplit && (
        <SplitModal
          caseId={c.id}
          totalQuantity={
            caseProperty?.fields?.find(f => f.key === 'quantity_seized')?.value
            || caseProperty?.quantity
            || c.quantity
            || ''
          }
          existingSplits={splits}
          busy={splitBusy}
          onCancel={() => setShowSplit(false)}
          onSubmit={handleCreateSplits}
        />
      )}
      {splitErr && (
        <div className="form-msg show error" style={{ position: 'fixed', bottom: 16, left: 16, zIndex: 50 }}>
          {splitErr}
        </div>
      )}

      {/* Edit Case Property — slim modal.  Only the fields that already
          appear on the on-screen detail card are editable (the same Step 1 +
          Step 2 layout the registration form uses, but trimmed to the
          actual-rendered columns).  No DD-extras block (case id immutable),
          no seal block (visible only on a few categories — not in the
          screenshot register path), no per-cat popup fields (visible only
          on a few categories).  Save writes 13 fields in one PATCH. */}
      {showEdit && (() => {
        const today = new Date().toISOString().slice(0, 10);
        // Photo preview — pick the freshly captured data-URL if any, else
        // the original server URL (read-only).
        const previewPhoto = edPhotoDataUrl === null ? edPhotoOriginalUrl : edPhotoDataUrl;
        return createPortal(
        <div className="overlay open overlay-center" onClick={e => { if (e.target === e.currentTarget && !editBusy) setShowEdit(false); }}>
          <form className="form-card form-card-wide cpd-center-card cpd-card-lg" onSubmit={submitEdit}>
            <button type="button" className="tag-close" onClick={() => setShowEdit(false)} aria-label="Close">✕</button>
            <h3>Edit Case Property — {c.id}</h3>
            <div className="sub">{c.itemType} · Current: {c.sectionName} · Current status: {c.status}</div>

            {/* ============= Step 1 of 2 — FIR/DD & Receipt ============= */}
            <fieldset className="edit-step">
              <legend>Step 1 of 2 — FIR / DD &amp; Receipt</legend>

              {/* --- Record group: Record Type / FIR·DD No / FIR Date / DD extras --- */}
              <section className="rc-group">
                <div className="rc-group-title">Record (FIR / DD)</div>
                <div className="rc-grid">
                  {/* Record Type radio + FIR/DD No. read-only (case id immutable) */}
                  <div className="rc-radio-row full">
                    <span className="rc-field-label">Record Type</span>
                    <div className="rc-radio-row-inner">
                      <label className={`rc-radio-opt ${edRecordType === 'FIR' ? 'on' : ''}`}>
                        <input type="radio" name="ed-record-type" checked={edRecordType === 'FIR'} onChange={() => setEdRecordType('FIR')} />
                        <span>FIR</span>
                      </label>
                      <label className={`rc-radio-opt ${edRecordType === 'DD' ? 'on' : ''}`}>
                        <input type="radio" name="ed-record-type" checked={edRecordType === 'DD'} onChange={() => setEdRecordType('DD')} />
                        <span>DD (Daily Diary)</span>
                      </label>
                    </div>
                  </div>

                  <label>{edFirLocked ? 'FIR / DD No. 🔒 (from CMS)' : 'FIR / DD No.'}
                    <div className="fir-typeahead" ref={edFirBoxRef}>
                      <div className="cms-locked-wrap">
                        <input
                          value={edFirNo}
                          readOnly={edFirLocked}
                          onChange={e => { if (edFirLocked) return; setEdFirNo(e.target.value); setEdFirOpen(true); }}
                          onFocus={() => { if (!edFirLocked) setEdFirOpen(true); }}
                          placeholder={edRecordType === 'DD' ? 'Search CMS DD No.' : 'Search CMS FIR No.'}
                          autoComplete="off"
                          className={`ro-val mono${edFirLocked ? ' cms-locked-input' : ''}`}
                        />
                        {edFirLocked && (
                          <button
                            type="button"
                            className="cms-locked-clear"
                            title="Clear CMS selection"
                            aria-label="Clear CMS selection"
                            onClick={() => { setEdFirLocked(false); setEdFirNo(''); setEdFirOpen(false); }}
                          >✕</button>
                        )}
                      </div>
                      {!edFirLocked && edFirOpen && (
                        <div className="fir-hits cms-dd-list" role="listbox">
                          {edFirLoading && edFirHits.length === 0 && <div className="fir-empty">Searching CMS…</div>}
                          {!edFirLoading && edFirHits.length === 0 && <div className="fir-empty">No matching CMS {edRecordType} found</div>}
                          {edFirHits.map(f => (
                            <div
                              key={`${f.source || 'DB'}-${f.firNo}`}
                              role="option"
                              className="cms-dd-row"
                              onMouseDown={ev => { ev.preventDefault(); selectEdFir(f); }}
                            >
                              <span className="cms-dd-no">{f.firNo}</span>
                              <span className="cms-dd-ps" title={f.policeStation || ''}>{f.policeStation || '—'}</span>
                              {(f.firDate || f.ddDate) && <span className="cms-dd-date">{fmtDate(f.firDate || f.ddDate)}</span>}
                              {f.source === 'CMS' && <span className="cms-dd-badge">CMS</span>}
                              <button
                                type="button"
                                className="cms-dd-eye"
                                onMouseDown={ev => { ev.preventDefault(); ev.stopPropagation(); setEdPreviewRec({ rec: f, target: 'main' }); }}
                                title="Preview"
                                aria-label={`Preview ${f.firNo}`}
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                  <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
                                  <circle cx="12" cy="12" r="3" />
                                </svg>
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </label>
                  <label>{edRecordType === 'DD' ? 'DD Date' : 'FIR Date'}
                    <input type="date" value={edFirDate} onChange={e => setEdFirDate(e.target.value)} max={today} />
                  </label>
                  {caseRow.status === 'Seized' && edFirNo.trim() !== '' && (
                    <label className="cpd-move-malkhana-opt full">
                      <input
                        type="checkbox"
                        checked={edMoveToMalkhana}
                        onChange={e => {
                          const checked = e.target.checked;
                          setEdMoveToMalkhana(checked);
                          setEdStatus(checked ? 'In Malkhana' : 'Seized');
                        }}
                      />
                      <span>Move status from <b>Seized</b> → <b>In Malkhana</b></span>
                    </label>
                  )}

                  {/* DD-extras block — same columns as RegisterCaseModal Step 1,
                      shown only when Record Type is DD (mirrors registration). */}
                  {edRecordType === 'DD' && (
                    <>
                      <label>Nature of DD
                        <select value={edNatureOfDd} onChange={e => setEdNatureOfDd(e.target.value)}>
                          <option value="">— select —</option>
                          <option value="Unnatural Death">Unnatural Death</option>
                          <option value="Lost Property">Lost Property</option>
                          <option value="Other">Other</option>
                        </select>
                      </label>
                      {edNatureOfDd === 'Unnatural Death' && (
                        <label>Name of Deceased
                          <input value={edNameOfDeceased} onChange={e => setEdNameOfDeceased(e.target.value)} placeholder="Name of deceased" />
                        </label>
                      )}
                      {(edNatureOfDd === 'Lost Property' || edNatureOfDd === 'Other') && (
                        <label className="full">Reporting Person Name &amp; Address
                          <input value={edReportingPerson} onChange={e => setEdReportingPerson(e.target.value)} placeholder="Name & address of reporter" />
                        </label>
                      )}
                    </>
                  )}
                </div>
              </section>

              {/* --- Legal section group --- */}
              <section className="rc-group">
                <div className="rc-group-title">Legal Section</div>
                <div className="rc-grid">
                  <div className="full">
                    <div className="lsp-header-lbl">Section (U/S Legal Section) — multiple allowed</div>
                    <LegalSectionPicker
                      value={(edUs || '')
                        .split(',')
                        .map(s => s.trim())
                        .filter(Boolean)
                        .map(tok => {
                          const m = tok.match(/^([A-Za-z][A-Za-z0-9./-]*?)\s*[: ]\s*(.+)$/);
                          if (m) return { actCode: m[1].toUpperCase(), sectionNo: m[2].trim(), title: '' };
                          return { actCode: 'BNS', sectionNo: tok, title: '' };
                        }) as PickedLegalSection[]}
                      onChange={next => setEdUs(next.map(s => lsKey(s.actCode, s.sectionNo)).join(', '))}
                    />
                  </div>
                </div>
              </section>

              {/* --- Actual Seizure group — the DD under which the property was
                  ACTUALLY seized. Same columns as RegisterCaseModal Step 1. --- */}
              <section className="rc-group">
                <div className="rc-group-title">Actual Seizure</div>
                <div className="rc-grid">
                  <label>{edGdLocked ? 'DD No. (Seizure) 🔒 (from CMS)' : 'DD No. (Seizure)'}
                    <div className="fir-typeahead" ref={edGdBoxRef}>
                      <div className="cms-locked-wrap">
                        <input
                          value={edActualSeizureDdNo}
                          readOnly={edGdLocked}
                          onChange={e => { if (edGdLocked) return; setEdActualSeizureDdNo(e.target.value); setEdGdOpen(true); }}
                          onFocus={() => { if (!edGdLocked) setEdGdOpen(true); }}
                          placeholder="Search CMS DD No."
                          autoComplete="off"
                          className={`mono${edGdLocked ? ' cms-locked-input' : ''}`}
                        />
                        {edGdLocked && (
                          <button
                            type="button"
                            className="cms-locked-clear"
                            title="Clear CMS DD selection"
                            aria-label="Clear CMS DD selection"
                            onClick={() => { setEdGdLocked(false); setEdActualSeizureDdNo(''); setEdActualSeizureDate(''); setEdGdOpen(false); }}
                          >✕</button>
                        )}
                      </div>
                      {!edGdLocked && edGdOpen && (
                        <div className="fir-hits cms-dd-list" role="listbox">
                          {edGdLoading && edGdHits.length === 0 && <div className="fir-empty">Searching CMS…</div>}
                          {!edGdLoading && edGdHits.length === 0 && <div className="fir-empty">No matching CMS DD found</div>}
                          {edGdHits.map(g => (
                            <div
                              key={`${g.source || 'DB'}-${g.firNo}`}
                              role="option"
                              className="cms-dd-row"
                              onMouseDown={ev => { ev.preventDefault(); selectEdGd(g); }}
                            >
                              <span className="cms-dd-no">{g.firNo}</span>
                              <span className="cms-dd-ps" title={g.policeStation || ''}>{g.policeStation || g.subject || '—'}</span>
                              {(g.ddDate || g.firDate) && <span className="cms-dd-date">{fmtDate(g.ddDate || g.firDate)}</span>}
                              {g.source === 'CMS' && <span className="cms-dd-badge">CMS</span>}
                              <button
                                type="button"
                                className="cms-dd-eye"
                                onMouseDown={ev => { ev.preventDefault(); ev.stopPropagation(); setEdPreviewRec({ rec: g, target: 'seizure' }); }}
                                title="Preview"
                                aria-label={`Preview ${g.firNo}`}
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                                  <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" />
                                  <circle cx="12" cy="12" r="3" />
                                </svg>
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </label>
                  <label>Date
                    <input type="date" value={edActualSeizureDate} onChange={e => setEdActualSeizureDate(e.target.value)} max={today} />
                  </label>
                </div>
              </section>

              {/* --- Receipt / custody group --- */}
              <section className="rc-group">
                <div className="rc-group-title">Receipt &amp; Custody</div>
                <div className="rc-grid">
                  <label>Received By (Malkhana Moharrir)
                    <input value={edReceivedBy} onChange={e => setEdReceivedBy(e.target.value)} placeholder="Officer name" />
                  </label>
                  <label>Seizing Officer
                    <input value={edSeizingOfficer} onChange={e => setEdSeizingOfficer(e.target.value)} placeholder="Officer name" required />
                  </label>
                </div>
              </section>
            </fieldset>

            {/* ============= Step 2 of 2 — Seized Item Details ============= */}
            {/* Mirrors RegisterCaseModal's Step 2 exactly: the same columns
                that existed at registration time render here (sub-type,
                per-category fields, seal block for the few generic
                categories, description, photo). */}
            <fieldset className="edit-step">
              <legend>Step 2 of 2 — Seized Item Details</legend>
              <div className="edit-step-fields">
                {(() => {
                  const cat = findCatById(categories, edCatId);
                  const noCat = !edCatId;
                  // "Minimal" categories keep ONLY Category, Section, Description,
                  // Photo — the same rule as registration.
                  const isMinimal = cat?.id === 'lost_items' || cat?.id === 'viscera' || cat?.id === 'other';
                  // Cash & Valuables and Liquor / Excise force-suppress the inner
                  // Type dropdown (mirrors registration).
                  const cashNoType = cat?.id === 'cash';
                  const liquorNoType = cat?.id === 'liquor';
                  // Common seizure block (Place of Seizure / Sealed / Seal No. /
                  // Sealed By) shows for the same categories registration shows it
                  // for — i.e. NOT the special-handled or minimal categories.
                  const showSealBlock = !noCat && !isMinimal
                    && cat?.id !== 'narcotics' && cat?.id !== 'arms'
                    && cat?.id !== 'cash' && cat?.id !== 'gold'
                    && cat?.id !== 'vehicle' && cat?.id !== 'liquor';
                  const setCatVal = (key: string, val: string) =>
                    setEdCatValues(prev => ({ ...prev, [key]: val }));
                  return (
                    <>
                      <section className="rc-group">
                        <div className="rc-group-title">Item Details</div>
                        <div className="rc-grid">
                      <label>Category of Item
                        <SearchableSelect
                          value={edCatId}
                          onChange={id => {
                            setEdCatId(id);
                            setEdSubType('');
                            setEdCatValues({});
                            const c = findCatById(categories, id);
                            if (c?.sectionLetter) setEdSection(c.sectionLetter);
                          }}
                          options={(categories || []).filter(c => c.active).map(c => ({ value: c.id, label: c.label }))}
                          placeholder="— select category —"
                        />
                      </label>

                      <label>Location
                        <SearchableSelect
                          value={edSection}
                          onChange={setEdSection}
                          options={sections.map(s => ({ value: s.letter, label: s.name }))}
                          placeholder="— pick a section —"
                          required
                        />
                      </label>

                      <label>Status
                        <SearchableSelect
                          value={edStatus}
                          onChange={val => { const v = val as CaseStatus; setEdStatus(v); setEdMoveToMalkhana(v === 'In Malkhana'); }}
                          options={STATUS_OPTIONS.map(s => ({ value: s, label: s }))}
                          placeholder="— select status —"
                        />
                      </label>

                      {/* Sub-type (Type) — for categories that have one.
                          Arms & Ammunition uses radio buttons; others a select.
                          Cash & Liquor force-suppress it. */}
                      {!noCat && cat?.subTypes && !cashNoType && !liquorNoType && (
                        cat.subTypeControl === 'radio' ? (
                          <div className={`rc-radio req full${cat.id === 'arms' ? ' inline' : ''}`}>
                            <span className="rc-field-label">{cat.subTypeLabel || 'Type'}</span>
                            <div className="rc-radio-row">
                              {cat.subTypes.map(t => (
                                <label key={t} className={`rc-radio-opt ${edSubType === t ? 'on' : ''}`}>
                                  <input
                                    type="radio"
                                    name="ed-subtype"
                                    value={t}
                                    checked={edSubType === t}
                                    onChange={() => setEdSubType(t)}
                                  />
                                  <span>{t}</span>
                                </label>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <label>{cat.subTypeLabel || 'Type'}
                            <SearchableSelect
                              value={edSubType}
                              onChange={setEdSubType}
                              options={cat.subTypes.map(t => ({ value: t, label: t }))}
                              placeholder="— select —"
                            />
                          </label>
                        )
                      )}

                      {/* Per-category fields (e.g. Quantity Seized for Narcotics,
                          Total Amount for Cash, Weight for Jewellery).  These are
                          the column(s) registration captured for this category. */}
                        {cat?.fields.map(f => (
                        <label key={f.key}>
                          {f.label}{f.unit ? ` (${f.unit})` : ''}
                          {f.type === 'select' ? (
                            <SearchableSelect
                              value={edCatValues[f.key] || ''}
                              onChange={val => setCatVal(f.key, val)}
                              options={(f.options || []).map(o => ({ value: o, label: o }))}
                              placeholder="— select —"
                            />
                          ) : f.type === 'number' ? (
                            <input type="number" value={edCatValues[f.key] || ''} placeholder={f.placeholder} onChange={e => setCatVal(f.key, e.target.value)} />
                          ) : f.type === 'date' ? (
                            <input type="date" value={edCatValues[f.key] || ''} onChange={e => setCatVal(f.key, e.target.value)} />
                          ) : f.type === 'time' ? (
                            <input type="time" value={edCatValues[f.key] || ''} onChange={e => setCatVal(f.key, e.target.value)} />
                          ) : (
                            <input type="text" value={edCatValues[f.key] || ''} placeholder={f.placeholder} onChange={e => setCatVal(f.key, e.target.value)} />
                          )}
                        </label>
                      ))}

                      {/* NDPS Quantity Class badge — live Small / Intermediate /
                          Commercial classification for Narcotics articles. Always
                          shown for the Narcotics category (this is mandatory legal
                          classification data). Renders as soon as a Narcotic Type
                          and Quantity Seized yield a class; otherwise it shows a
                          hint prompting the user to pick the type / enter quantity. */}
                      {cat?.id === 'narcotics' && (() => {
                        const auto = classifyNdps(edSubType, edCatValues['quantity_seized'] || '');
                        const effective = edNdpsOverride ?? (auto !== 'Unknown' ? auto : null);
                        const tone = effective === 'Small' ? 'small' : effective === 'Intermediate' ? 'inter' : 'comm';
                        const overriden = edNdpsOverride != null && edNdpsOverride !== auto;
                        const NDPS_CLASSES: ('Small' | 'Intermediate' | 'Commercial')[] = ['Small', 'Intermediate', 'Commercial'];
                        return (
                          <div className="ndps-class-badge full">
                            <div className="ndps-class-main">
                              <span className="ndps-class-label">NDPS Quantity Class</span>
                              {effective ? (
                                <span className={`ndps-class ndps-${tone}`}>{effective} Quantity</span>
                              ) : (
                                <span className="ndps-class-hint">Pick a Narcotic Type and enter Quantity Seized to classify</span>
                              )}
                              {effective && (overriden
                                ? <span className="ndps-class-hint">auto: {auto}</span>
                                : <span className="ndps-class-hint">auto from NDPS table</span>)}
                            </div>
                            <div className="ndps-override" role="radiogroup" aria-label="Override NDPS quantity class">
                              <span className="ndps-override-cap">Change class:</span>
                              {NDPS_CLASSES.map(cls => (
                                <label key={cls} className={`ndps-radio ${edNdpsOverride === cls ? 'sel' : ''}`}>
                                  <input
                                    type="radio"
                                    name="ed-ndps-class"
                                    value={cls}
                                    checked={edNdpsOverride === cls}
                                    onChange={() => setEdNdpsOverride(cls)}
                                  />
                                  {cls}
                                </label>
                              ))}
                              <button
                                type="button"
                                className="ndps-reset"
                                disabled={edNdpsOverride == null}
                                onClick={() => setEdNdpsOverride(null)}
                                title="Revert to the auto value from the NDPS table"
                              >Auto</button>
                            </div>
                          </div>
                        );
                      })()}

                      {/* Common Quantity — same categories as RegisterCaseModal
                          Step 2 (hidden for Narcotics / Arms / Cash / Gold /
                          Vehicle / Liquor and the minimal categories). */}
                      {!noCat && !isMinimal && cat?.id !== 'narcotics' && cat?.id !== 'arms' && cat?.id !== 'cash' && cat?.id !== 'gold' && cat?.id !== 'vehicle' && cat?.id !== 'liquor' && (
                        <label>Quantity
                          <input value={edQuantity} onChange={e => setEdQuantity(e.target.value)} placeholder="e.g. 1 or 2 kg" />
                        </label>
                      )}

                        </div>{/* /Item Details grid */}
                      </section>

                      {showSealBlock && (
                        <section className="rc-group">
                          <div className="rc-group-title">Seizure &amp; Seal</div>
                          <div className="rc-grid">
                          <label>Place of Seizure
                            <input value={edPlaceOfSeizure} onChange={e => setEdPlaceOfSeizure(e.target.value)} placeholder="e.g. Near bus stand" />
                          </label>
                          <label>Sealed / Unsealed
                            <select value={edSealSealed} onChange={e => setEdSealSealed(e.target.value)}>
                              <option value="Yes">Sealed</option>
                              <option value="No">Unsealed</option>
                            </select>
                          </label>
                          <label>Seal No. / Mark
                            <input value={edSealNo} onChange={e => setEdSealNo(e.target.value)} placeholder="Seal no. / mark" />
                          </label>
                          <label>Sealed By (Officer)
                            <input value={edSealBy} onChange={e => setEdSealBy(e.target.value)} placeholder="Officer name" />
                          </label>
                          </div>
                        </section>
                      )}

                      <section className="rc-group">
                        <div className="rc-group-title">Description</div>
                        <div className="rc-grid">
                          <label className="full">Item Description (detailed — brand, colour, size, marks)
                            <textarea
                              value={edRemarks}
                              onChange={e => setEdRemarks(e.target.value)}
                              placeholder="Detailed description"
                              rows={3}
                            />
                          </label>
                        </div>
                      </section>
                    </>
                  );
                })()}
                <section className="rc-group">
                  <div className="rc-group-title">Photo</div>
                  <label className="full rc-photo-label">Photo of the seized object
                    <div className="edit-photo-zone">
                      {previewPhoto ? (
                        <div className="edit-photo-preview">
                          <img src={previewPhoto} alt={`Seized ${composeItemType(findCatById(categories, edCatId), edSubType) || ''}`} />
                          <span className="edit-photo-meta">
                            {edPhotoDataUrl && edPhotoDataUrl !== ''
                              ? 'New photo selected — click Save to upload.'
                              : 'Current photo (unchanged).'}
                          </span>
                        </div>
                      ) : (
                        <div className="rc-photo-empty">No photo on this case property.</div>
                      )}
                      <div className="edit-photo-actions">
                        <label className="btn ghost edit-photo-btn">
                          📁 Upload new
                          <input type="file" accept="image/*" style={{ display: 'none' }} onChange={onEditPhotoFile} />
                        </label>
                        <button type="button" className="btn ghost edit-photo-btn" onClick={() => setEditCamOpen(true)}>📷 Use camera</button>
                        {previewPhoto && (
                          <button type="button" className="btn ghost edit-photo-btn danger" onClick={clearEditPhoto}>🗑 Remove</button>
                        )}
                      </div>
                    </div>
                  </label>
                </section>
              </div>
            </fieldset>

            {editErr && <div className="form-msg show error" style={{ marginTop: 8 }}>{editErr}</div>}
            <div className="form-actions">
              <button type="button" className="btn ghost" onClick={() => setShowEdit(false)} disabled={editBusy}>Cancel</button>
              <button type="submit" className="btn"
                      disabled={editBusy || !edSection || !edSeizingOfficer.trim()}>
                {editBusy ? 'Saving…' : 'Save all changes'}
              </button>
            </div>
          </form>
        </div>,
        document.body,
        );
      })()}

      {/* Camera capture for the Edit modal */}
      <CameraCaptureModal
        open={editCamOpen}
        onClose={() => setEditCamOpen(false)}
        onCapture={onEditCamCapture}
      />

      {/* CMS record preview modal — full facts (triggered by eye icon) */}
      {edPreviewRec && (() => {
        const rec = edPreviewRec.rec;
        const isRecDd = rec.recordType === 'DD';
        return createPortal(
          <div className="cms-dd-preview-backdrop" onClick={e => { if (e.target === e.currentTarget) setEdPreviewRec(null); }}>
            <div className="cms-dd-preview-card cms-dd-preview-full">
              <div className="cms-dd-preview-head">
                <div>
                  <strong>Preview — {rec.firNo}</strong>
                  <div style={{ fontSize: 11.5, color: 'var(--slate-soft)', marginTop: 2 }}>
                    Verify this record from {rec.source === 'CMS' ? 'smart-CMS (read-only)' : 'e-Malkhana'} before selecting.
                  </div>
                </div>
                <button type="button" className="tag-close" onClick={() => setEdPreviewRec(null)} aria-label="Close" style={{ position: 'static' }}>✕</button>
              </div>
              <div className="cms-dd-preview-body">
                <div className="cms-dd-preview-grid">
                  <b>Record No.</b><span>{rec.firNo}</span>
                  <b>Type</b><span>{isRecDd ? 'DD / GD (Daily Diary)' : 'FIR'}</span>
                  <b>Police Station</b><span>{rec.policeStation || '—'}</span>
                  <b>Date / Time</b><span>{rec.firDate || rec.ddDate || '—'}{(rec.firTime || rec.gdTime) ? ` at ${rec.firTime || rec.gdTime}` : ''}</span>
                  {rec.usSections && (<><b>U/S Sections</b><span>{rec.usSections}</span></>)}
                  {rec.gdNumber && (<><b>GD No. / Date / Time</b><span>{rec.gdNumber}{rec.gdDate ? ` (${rec.gdDate}${rec.gdTime ? ` ${rec.gdTime}` : ''})` : ''}</span></>)}
                  {rec.linkedFirNo && (<><b>Linked FIR</b><span>{rec.linkedFirNo}</span></>)}
                  {rec.complainantName && (
                    <><b>Complainant</b><span>
                      {rec.complainantName}
                      {rec.complainantFatherSpouse ? ` S/O / W/O ${rec.complainantFatherSpouse}` : ''}
                      {rec.complainantMobile ? ` · ${rec.complainantMobile}` : ''}
                    </span></>
                  )}
                  {rec.complainantAddress && (<><b>Address</b><span>{rec.complainantAddress}</span></>)}
                  {(rec.incidentDateFrom || rec.incidentTimeFrom) && (
                    <><b>Incident When</b><span>{[rec.incidentDateFrom, rec.incidentTimeFrom].filter(Boolean).join(' ')}</span></>
                  )}
                  {rec.incidentPlace && (
                    <><b>Incident Place</b><span>{rec.incidentPlace}{rec.incidentLandmark ? ` (${rec.incidentLandmark})` : ''}</span></>
                  )}
                  {rec.io && (<><b>IO / Officer</b><span>{rec.io}</span></>)}
                  {rec.natureOfDd && (<><b>Nature / Type</b><span>{rec.natureOfDd}</span></>)}
                  {rec.reportingPerson && (<><b>Reported By / For</b><span>{rec.reportingPerson}</span></>)}
                  {rec.cmsStatus && (<><b>Status</b><span>{rec.cmsStatus}</span></>)}
                  {rec.district && (<><b>District</b><span>{rec.district}</span></>)}
                  {rec.subject && (<><b>Subject</b><span>{rec.subject}</span></>)}
                  {rec.totalPropertyEstimatedValue != null && String(rec.totalPropertyEstimatedValue).trim() !== '' && (
                    <><b>Est. Property Value</b><span>₹{String(rec.totalPropertyEstimatedValue)}</span></>
                  )}
                  {rec.caseDiariesCount != null && rec.caseDiariesCount > 0 && (
                    <><b>Case Diaries</b><span>{rec.caseDiariesCount} diary(ies)</span></>
                  )}
                </div>
                {rec.accusedList && rec.accusedList.length > 0 && (
                  <div className="cms-dd-preview-block">
                    <b>Accused ({rec.accusedList.length})</b>
                    <ul>
                      {rec.accusedList.map((a, idx) => (
                        <li key={idx}>{String(a.name || a.accusedName || a.fullName || JSON.stringify(a))}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {rec.propertiesList && rec.propertiesList.length > 0 && (
                  <div className="cms-dd-preview-block">
                    <b>Properties in CMS ({rec.propertiesList.length})</b>
                    <ul>
                      {rec.propertiesList.map((p, idx) => (
                        <li key={idx}>
                          {[p.category, p.propertyType, p.description || p.details, p.estimatedValue ? `₹${p.estimatedValue}` : '']
                            .filter(Boolean).join(' · ') || JSON.stringify(p)}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {(rec.firContents || rec.narrative) && (
                  <div className="cms-dd-preview-block">
                    <b>{isRecDd ? 'GD / DD Narrative (Brief Facts)' : 'FIR Contents (Full Text)'}</b>
                    <div className="cms-dd-preview-text">
                      {isRecDd ? (rec.narrative || rec.firContents) : (rec.firContents || rec.narrative)}
                    </div>
                  </div>
                )}
              </div>
              <div className="cms-dd-preview-foot">
                <button type="button" className="btn ghost" onClick={() => setEdPreviewRec(null)}>Close</button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    if (edPreviewRec.target === 'main') selectEdFir(rec);
                    else selectEdGd(rec);
                    setEdPreviewRec(null);
                  }}
                >
                  Use This Record
                </button>
              </div>
            </div>
          </div>,
          document.body,
        );
      })()}

      {/* Delete confirm */}
      {showDelete && createPortal(
        <div className="overlay open overlay-center" onClick={e => { if (e.target === e.currentTarget && !deleteBusy) setShowDelete(false); }}>
          <div className="form-card cpd-center-card cpd-card-sm">
            <button type="button" className="tag-close" onClick={() => setShowDelete(false)} aria-label="Close">✕</button>
            <h3>Delete Case Property</h3>
            <p className="sub">Are you sure you want to delete <strong>{c.itemId}</strong>? This permanently removes the registration record and its movement history. This action cannot be undone.</p>
            {deleteErr && <div className="form-msg show error" style={{ marginTop: 8 }}>{deleteErr}</div>}
            <div className="form-actions">
              <button type="button" className="btn ghost" onClick={() => setShowDelete(false)} disabled={deleteBusy}>Cancel</button>
              <button type="button" className="btn danger" onClick={deleteCase} disabled={deleteBusy}>{deleteBusy ? 'Deleting…' : 'Confirm'}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
