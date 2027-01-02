import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { RackItem, BnsSection, User, FirMaster, CategoryOfItem, CategoryFieldDef } from '../types';
import { classifyNdps, getCategory, ITEM_CATEGORIES, type CategoryField } from '../categories';
import { CameraCaptureModal } from './CameraCaptureModal';
import { SearchableSelect } from './SearchableSelect';
import { LegalSectionPicker, type PickedLegalSection } from './LegalSectionPicker';
import {
  ACTS, LEGAL_SECTIONS, searchLegalSections, lsKey, lsDisplay,
  type LegalSection,
} from '../legalActs';

// One picked section in the multi-select chip list (re-exported from LegalSectionPicker).

// Local lookup over the DB-loaded category list (replaces static getCategory).
function getCat(list: CategoryOfItem[] | null, id: string | null | undefined): CategoryOfItem | undefined {
  if (!list || !id) return undefined;
  return list.find(c => c.id === id);
}

interface Props {
  open: boolean;
  racks: RackItem[];
  user?: User | null;
  onClose: () => void;
  onCreated: () => void;
  /** Render inline as a full page instead of a centered modal popup. */
  asPage?: boolean;
}

interface PendingFile {
  file: File;
  dataUrl: string;
}

// One item in the multi-item list (before submit).
interface DraftItem {
  localId: string;
  categoryId: string;
  subType: string;
  sectionLetter: string;
  otherMalkhanaStation: string;
  otherMalkhanaFir: string;
  catValues: Record<string, string>;
  seizingOfficer: string;
  quantity: string;
  placeOfSeizure: string;
  physicalStorage: string;
  remarks: string;
  attachments: PendingFile[];
  sealSealed: string;
  sealNo: string;
  sealBy: string;
  // Manual NDPS quantity class override (Small / Intermediate / Commercial).
  // When undefined the class tracks the auto value from the NDPS table; once
  // the user picks a radio this locks the chosen class even if the quantity
  // later changes.
  ndpsOverride?: 'Small' | 'Intermediate' | 'Commercial';
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

let _localSeq = 0;
function newLocalId() { return `li_${Date.now()}_${_localSeq++}`; }

// Demo MM name used as the investigating officer fallback (UI field removed
// per request — IO is captured from the signed-in MM automatically).
function defaultIo(user?: User | null) {
  const rank = String(user?.rank || '').trim();
  const name = String(user?.name || '').trim();
  if (!rank && !name) return 'SI (on duty)';
  if (!rank) return name;
  if (!name) return rank;
  if (name.toLowerCase().startsWith(rank.toLowerCase())) return name;
  return `${rank} ${name}`;
}

export function RegisterCaseModal({ open, racks, user, onClose, onCreated, asPage = false }: Props) {
  const isOtherMalkhanaSection = (letter: string) => {
    const r = racks.find(x => x.letter === letter);
    return !!r && /other\s+malkhana|another\s+ps/i.test(r.name || '');
  };
  const today = new Date().toISOString().slice(0, 10);
  const station = user?.station || '';

  // ---------- step state (interactive wizard) ----------
  const [step, setStep] = useState<1 | 2>(1);

  // ---------- record type + FIR/DD master ----------
  const [recordType, setRecordType] = useState<'FIR' | 'DD'>('FIR');
  const [firNo, setFirNo] = useState('');
  const [ddNo, setDdNo] = useState('');            // secondary DD reference (optional)
  const [firChecking, setFirChecking] = useState(false);
  const [firExists, setFirExists] = useState<boolean | null>(null);
  const [firLoaded, setFirLoaded] = useState(false);
  // ---- FIR/DD live typeahead (single-select, replaces Lookup button) ----
  const [firHits, setFirHits] = useState<FirMaster[]>([]);
  const [firOpen, setFirOpen] = useState(false);
  const [firLoading, setFirLoading] = useState(false);
  const [firActive, setFirActive] = useState(-1);
  // When the MM picks a number that came from the CMS register (not this
  // malkhana's own fir_master), the exact number / station / sections are kept
  // here and written to fir_master on registration — the CMS numbering stays
  // untouched, so the malkhana item points at the real FIR/GD entry.
  const [cmsPick, setCmsPick] = useState<FirMaster | null>(null);
  const firBoxRef = useRef<HTMLDivElement>(null);
  const [firDate, setFirDate] = useState('');
  const [firTime, setFirTime] = useState('');
  const [firDateLocked, setFirDateLocked] = useState(false);
  // DD-specific
  const [ddDate, setDdDate] = useState('');
  const [ddTime, setDdTime] = useState('');
  const [ddDateLocked, setDdDateLocked] = useState(false);
  const [natureOfDd, setNatureOfDd] = useState('');
  const [natureOfDdCustom, setNatureOfDdCustom] = useState('');
  const [nameOfDeceased, setNameOfDeceased] = useState('');
  const [reportingPerson, setReportingPerson] = useState('');
  // Actual seizure details — the DD under which the property was ACTUALLY seized
  const [actualSeizureDdNo, setActualSeizureDdNo] = useState('');
  const [actualSeizureDate, setActualSeizureDate] = useState('');
  const [actualSeizureTime, setActualSeizureTime] = useState('');
  const [actualSeizureLocked, setActualSeizureLocked] = useState(false);
  // Preview modal before selecting an FIR or DD/GD record
  const [previewRecord, setPreviewRecord] = useState<FirMaster | null>(null);
  const [previewTarget, setPreviewTarget] = useState<'main' | 'seizure'>('main');
  // Live CMS GD dropdown on DD No. (Seizure)
  const [gdHits, setGdHits] = useState<FirMaster[]>([]);
  const [gdOpen, setGdOpen] = useState(false);
  const [gdLoading, setGdLoading] = useState(false);
  const gdBoxRef = useRef<HTMLDivElement>(null);

  // ---------- Legal sections (multi, any Act) ----------
  // Replaces the old BNS-only picker.  Each picked entry is {actCode,
  // sectionNo, title}; we render the chip as "BNS 101 — Murder" and pass
  // "BNS:101" to the server so the multi-act namespace is preserved.
  const [legalAct, setLegalAct] = useState<string>('');    // '' = all acts
  const [legalQuery, setLegalQuery] = useState('');
  const [legalHits, setLegalHits] = useState<LegalSection[]>([]);
  const [legalOpen, setLegalOpen] = useState(false);
  const [legalActive, setLegalActive] = useState<number>(-1);
  const [legalSections, setLegalSections] = useState<PickedLegalSection[]>([]);
  const legalBoxRef = useRef<HTMLLabelElement>(null);

  // ---------- common block (once) ----------
  const [receivedBy, setReceivedBy] = useState(() => defaultIo(user));
  // Seizing Officer is a common receipt value (same for all items), so it
  // lives at the form level — NOT on items[0], which is empty at step 1.
  const [seizingOfficer, setSeizingOfficer] = useState('');

  // ---------- multi-item list ----------
  const [items, setItems] = useState<DraftItem[]>([]);
  const [itemsCollapsed, setItemsCollapsed] = useState(false);

  // In-app camera modal state (live getUserMedia capture). keyed by item localId.
  const [camOpen, setCamOpen] = useState(false);
  const [camItemId, setCamItemId] = useState<string | null>(null);
  const [previewAtt, setPreviewAtt] = useState<PendingFile | null>(null);

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  // Category-of-Item master is now DB-backed and admin-editable, so we load
  // it from the API (not the static categories.ts file).  Edits made in
  // System Settings -> Item Type Fields show up here on the next open.
  const [categories, setCategories] = useState<CategoryOfItem[] | null>(null);
  const [hrmsStations, setHrmsStations] = useState<string[]>([]);
  const [otherPickMap, setOtherPickMap] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!open && !asPage) return;
    setMsg(null); setErrors([]); setStep(1); setFirExists(null); setFirLoaded(false);
    setOtherPickMap({});
    api.itemCategories().then(setCategories).catch(() => setCategories([]));
    api.hrmsStations().then(list => setHrmsStations(Array.isArray(list) ? list : [])).catch(() => setHrmsStations([]));
  }, [open, asPage]);

  // Legal-section typeahead (in-memory; bundled JSON).
  useEffect(() => {
    if (!legalOpen) return;
    const hits = searchLegalSections({ query: legalQuery, act: legalAct || null, limit: 15 });
    setLegalHits(hits);
    setLegalActive(hits.length ? 0 : -1);
  }, [legalQuery, legalOpen, legalAct]);

  useEffect(() => {
    if (!legalOpen) return;
    function onDocClick(e: MouseEvent) {
      if (legalBoxRef.current && !legalBoxRef.current.contains(e.target as Node)) setLegalOpen(false);
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [legalOpen]);

  function reset() {
    setStep(1); setRecordType('FIR'); setFirNo(''); setDdNo(''); setFirExists(null); setFirLoaded(false);
    setCmsPick(null);
    setFirDate(''); setFirTime(''); setFirDateLocked(false); setDdDate(''); setDdTime(''); setDdDateLocked(false); setNatureOfDd(''); setNatureOfDdCustom(''); setNameOfDeceased(''); setReportingPerson('');
    setActualSeizureDdNo(''); setActualSeizureDate(''); setActualSeizureTime(''); setActualSeizureLocked(false);
    setFirHits([]); setFirOpen(false); setFirActive(-1); setPreviewRecord(null);
    setGdHits([]); setGdOpen(false);
    setLegalAct(''); setLegalQuery(''); setLegalSections([]);
    setReceivedBy(defaultIo(user));
    setSeizingOfficer('');
    setItems([]); setMsg(null); setErrors([]); setItemsCollapsed(false);
  }

  // ---------- FIR/DD lookup (fetches existing data if present) ----------
  // FIR/DD live typeahead search (debounced).  Triggers on every keystroke
 // in the FIR/DD No. field and shows matching records from the DB to
 // single-select, replacing the old "Lookup" button.
 useEffect(() => {
   if (!firOpen) return;
   // Empty box is NOT "no search": on focus the MM sees the station's most
   // recent CMS FIR / GD entries, so he picks instead of typing.
   const q = firNo.trim();
   let cancelled = false;
   setFirLoading(true);
   const timer = setTimeout(() => {
     api.searchFirMaster(q, 12, user?.station || '', recordType)
       .then(rows => { if (!cancelled) { setFirHits(rows); setFirActive(rows.length ? 0 : -1); } })
       .catch(() => { if (!cancelled) setFirHits([]); })
       .finally(() => { if (!cancelled) setFirLoading(false); });
   }, 220);
   return () => { cancelled = true; clearTimeout(timer); };
 }, [firNo, firOpen, recordType, user?.station]);

 useEffect(() => {
   if (!firOpen) return;
   function onDocClick(e: MouseEvent) {
     if (firBoxRef.current && !firBoxRef.current.contains(e.target as Node)) setFirOpen(false);
   }
   document.addEventListener('mousedown', onDocClick);
   return () => document.removeEventListener('mousedown', onDocClick);
 }, [firOpen]);

 useEffect(() => {
   if (!gdOpen) return;
   const q = actualSeizureDdNo.trim();
   let cancelled = false;
   setGdLoading(true);
   const timer = setTimeout(() => {
     api.searchFirMaster(q, 12, user?.station || '', 'DD', { seizureOnly: true })
       .then(rows => { if (!cancelled) setGdHits(rows); })
       .catch(() => { if (!cancelled) setGdHits([]); })
       .finally(() => { if (!cancelled) setGdLoading(false); });
   }, 220);
   return () => { cancelled = true; clearTimeout(timer); };
 }, [actualSeizureDdNo, gdOpen, user?.station]);

 useEffect(() => {
   if (!gdOpen) return;
   function onDocClick(e: MouseEvent) {
     if (gdBoxRef.current && !gdBoxRef.current.contains(e.target as Node)) setGdOpen(false);
   }
   document.addEventListener('mousedown', onDocClick);
   return () => document.removeEventListener('mousedown', onDocClick);
 }, [gdOpen]);

 // Single-select a FIR/DD candidate: prefill the wizard exactly like the
 // old lookup did, then close the typeahead.
 // A candidate may come from the CMS register (source 'CMS'); then the exact
 // CMS number, police station and U/S are kept in `cmsPick` and written to
 // fir_master when the registration is submitted.
 function resolveCmsActCode(rawAct: string): string {
   const s = String(rawAct || '').trim();
   if (!s) return 'BNS';
   const paren = s.match(/\(([A-Za-z0-9\s/-]{2,12})\)/);
   if (paren) {
     const code = paren[1].trim().toUpperCase().replace(/\s+/g, '');
     const match = ACTS.find(a => a.code.toUpperCase() === code || a.code.toUpperCase().replace(/\s+/g, '') === code);
     if (match) return match.code;
     return paren[1].trim().toUpperCase();
   }
   const up = s.toUpperCase();
   if (up.includes('NYAYA SANHITA') || /\bBNS\b/.test(up)) return 'BNS';
   if (up.includes('PENAL CODE') || /\bIPC\b/.test(up)) return 'IPC';
   if (up.includes('NARCOTIC') || /\bNDPS\b/.test(up)) return 'NDPS';
   if (up.includes('ARMS ACT')) return 'ARMS';
   if (up.includes('EXCISE')) return 'EXCISE';
   if (up.includes('INFORMATION TECHNOLOGY') || /\bIT ACT\b/.test(up)) return 'IT';
   if (up.includes('POCSO')) return 'POCSO';
   if (up.includes('GAMBLING')) return 'GAMBLING';
   return s.split(/\s+/)[0].toUpperCase();
 }

 function parseCmsLegalSections(fir: FirMaster): PickedLegalSection[] {
   const picked: PickedLegalSection[] = [];
   const seen = new Set<string>();
   const push = (actCode: string, secNo: string) => {
     const code = actCode.trim().toUpperCase();
     const sec = secNo.trim();
     if (!code || !sec) return;
     const key = `${code}:${sec.toUpperCase()}`;
     if (seen.has(key)) return;
     seen.add(key);
     const baseSec = sec.replace(/\(.+$/, '').trim();
     const hit = LEGAL_SECTIONS.find(r => r.actCode.toUpperCase() === code && (r.sectionNo.toUpperCase() === sec.toUpperCase() || r.sectionNo.toUpperCase() === baseSec.toUpperCase()));
     picked.push({ actCode: hit?.actCode || code, sectionNo: sec, title: hit?.title || '', locked: true });
   };
   if (Array.isArray(fir.sections) && fir.sections.length) {
     for (const entry of fir.sections) {
       const actCode = resolveCmsActCode(entry.act || '');
       for (const part of String(entry.sections || '').split(/[,;]+/)) {
         const cleaned = part.trim();
         if (cleaned) push(actCode, cleaned);
       }
     }
   }
   return picked;
 }

 function toIsoDate(raw?: string): string {
   const s = String(raw || '').trim();
   if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
   const m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
   return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
 }

 function applySeizureGdSelection(g: FirMaster) {
   setActualSeizureDdNo(g.firNo);
   const isoGd = toIsoDate(g.ddDate || g.firDate);
   if (isoGd) { setActualSeizureDate(isoGd); setActualSeizureLocked(true); }
   setActualSeizureTime(g.gdTime || '');
   // Seizing Officer always comes from the DD Seizure entry (entryForOfficer / actualAuthor).
   const ddOfficer = String(g.reportingPerson || g.io || '').trim();
   if (ddOfficer) setSeizingOfficer(ddOfficer);
   const parsedGdSections = parseCmsLegalSections(g);
   if (parsedGdSections.length) setLegalSections(parsedGdSections);
   if (g.linkedFirNo) {
     setRecordType('FIR');
     setFirNo(g.linkedFirNo);
     setFirExists(true);
     setFirLoaded(true);
     setCmsPick({ ...g, firNo: g.linkedFirNo, recordType: 'FIR' });
     const isoLinkedFir = toIsoDate(g.linkedFirDate || g.firDate);
     if (isoLinkedFir) {
       setFirDate(isoLinkedFir);
       setFirDateLocked(true);
     }
     setFirTime(g.firTime || '');
     if (!receivedBy.trim()) setReceivedBy(defaultIo(user));
     setMsg({
       kind: 'ok',
       text: `GD ${g.firNo} selected — linked ${g.linkedFirNo} auto-filled with Date, Time${ddOfficer ? `, Seizing Officer (${ddOfficer})` : ''}${parsedGdSections.length ? ` & ${parsedGdSections.length} locked section(s)` : ''}.`,
     });
   } else {
     if (!firNo.trim()) {
       setFirDate('');
       setFirTime('');
       setFirDateLocked(false);
     }
     if (ddOfficer) {
       setMsg({
         kind: 'ok',
         text: `Seizure DD ${g.firNo} selected — Date, Time & Seizing Officer (${ddOfficer}) auto-filled.`,
       });
     }
   }
   setGdOpen(false);
 }

 function resolveNatureOfDd(fir: FirMaster): { option: string; custom: string } {
   const code = String(fir.typeCode || '').trim().toUpperCase();
   if (code === 'LOST_PROPERTY') return { option: 'Lost Property', custom: '' };
   if (code === 'UIDB_IDENTIFIED_DEAD_BODY' || code === 'ACCIDENTAL_DEATH') {
     return { option: 'Unnatural Death', custom: '' };
   }
   return { option: 'Other', custom: String(fir.natureOfDd || '').trim() };
 }

 async function selectFir(fir: FirMaster) {
   const isCms = fir.source === 'CMS';
   setFirNo(fir.firNo);
   setFirOpen(false);
   setFirHits([]);
   setFirLoading(false);
   setCmsPick(isCms ? fir : null);
   if (isCms) {
     setFirExists(true);
     setFirLoaded(true);
     const nextType = fir.recordType || recordType;
     setRecordType(nextType);
     if (nextType === 'DD') {
       // DD / GD registration -> always use that GD/DD's own date & time
       const isoDd = toIsoDate(fir.ddDate || fir.firDate);
       if (isoDd) { setDdDate(isoDd); setDdDateLocked(true); }
       else { setDdDate(''); setDdDateLocked(false); }
       setDdTime(fir.gdTime || '');
       setFirDate(''); setFirTime(''); setFirDateLocked(false);
       const mappedNature = resolveNatureOfDd(fir);
       setNatureOfDd(mappedNature.option);
       setNatureOfDdCustom(mappedNature.custom);
     } else {
       // FIR registration -> always use the FIR's own date & time
       const isoFir = toIsoDate(fir.firDate || fir.ddDate);
       if (isoFir) { setFirDate(isoFir); setFirDateLocked(true); }
       else { setFirDate(''); setFirDateLocked(false); }
       setFirTime(fir.firTime || '');
       setDdDate(''); setDdTime(''); setDdDateLocked(false);
       setNatureOfDd(''); setNatureOfDdCustom('');
     }
     // Keep Seizure DD details & Seizing Officer blank — they should only
     // auto-fill when the user selects a DD No. in the Seizure section (applySeizureGdSelection).
     setActualSeizureDdNo('');
     setActualSeizureDate('');
     setActualSeizureTime('');
     setActualSeizureLocked(false);
     setSeizingOfficer('');
     const parsed = parseCmsLegalSections(fir);
     if (parsed.length) setLegalSections(parsed);
     if (!receivedBy.trim()) setReceivedBy(defaultIo(user));
     setMsg({
       kind: 'ok',
       text: `${fir.firNo} selected from CMS (${fir.policeStation || '—'})${parsed.length ? ` — ${parsed.length} legal section(s) locked` : ''}. Review below, then click Next.`,
     });
     return;
   }
   setFirDateLocked(false);
   setDdDateLocked(false);
   setFirChecking(true); setMsg(null); setFirExists(null);
   try {
     const m = await api.firMaster(fir.firNo);
     setFirExists(true); setFirLoaded(true);
     setRecordType(m.recordType || fir.recordType || recordType);
     setFirDate(m.firDate || '');
     setDdDate(m.ddDate || '');
     const rawNature = String(m.natureOfDd || '').trim();
     if (!rawNature || rawNature === 'Unnatural Death' || rawNature === 'Lost Property' || rawNature === 'Other') {
       setNatureOfDd(rawNature);
       setNatureOfDdCustom('');
     } else {
       setNatureOfDd('Other');
       setNatureOfDdCustom(rawNature);
     }
     setNameOfDeceased(m.nameOfDeceased || ''); setReportingPerson(m.reportingPerson || '');
     // Do not carry over previous Seizure DD details when picking Register FIR/DD.
     setActualSeizureDdNo(''); setActualSeizureDate(''); setActualSeizureTime(''); setActualSeizureLocked(false);
     if (!receivedBy.trim()) setReceivedBy(defaultIo(user));
     setMsg({
       kind: 'ok',
       text: isCms
         ? `${fir.firNo} selected from the CMS register${fir.policeStation ? ` (${fir.policeStation})` : ''} — `
           + `details loaded. Review below, then click Next.`
         : `${fir.firNo} already on file — details loaded. Review below, then click Next.`,
     });
   } catch {
     setFirExists(false); setFirLoaded(false);
     setMsg({ kind: 'ok', text: `New ${fir.firNo} — please fill the ${fir.recordType === 'DD' ? 'DD' : 'FIR'} details below.` });
   } finally {
     setFirChecking(false);
   }
 }

 function onFirKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
   if (e.key === 'ArrowDown') { e.preventDefault(); setFirOpen(true); setFirActive(i => Math.min(i + 1, firHits.length - 1)); }
   else if (e.key === 'ArrowUp') { e.preventDefault(); setFirActive(i => Math.max(i - 1, 0)); }
   else if (e.key === 'Enter') {
     if (firOpen && firActive >= 0 && firHits[firActive]) { e.preventDefault(); selectFir(firHits[firActive]); }
   } else if (e.key === 'Escape') { setFirOpen(false); }
   }

   async function checkFir() {
    const no = firNo.trim();
    const prefix = recordType === 'DD' ? 'DD ' : 'FIR ';
    const full = no.startsWith(prefix) ? no : `${prefix}${no}`;
    if (!no) { setMsg({ kind: 'error', text: 'Enter a FIR/DD number first.' }); return; }
    setFirChecking(true); setMsg(null);
    try {
      const fir = await api.firMaster(full);
      setFirExists(true); setFirLoaded(true);
      setRecordType(fir.recordType || recordType);
      setFirDate(fir.firDate || '');
      setDdDate(fir.ddDate || ''); setNatureOfDd(fir.natureOfDd || '');
      setNameOfDeceased(fir.nameOfDeceased || ''); setReportingPerson(fir.reportingPerson || '');
      // Do not carry over previous Seizure DD details when looking up Register FIR/DD.
      setActualSeizureDdNo(''); setActualSeizureDate(''); setActualSeizureTime(''); setActualSeizureLocked(false);
      // The FIR's static details are now loaded — default the Malkhana
      // receipt block (this-registration info) so the user can jump
      // straight to item entry without step 1 blocking on empty required
      // fields.  Received-By defaults to the signed-in Moharrir.
      if (!receivedBy.trim()) setReceivedBy(defaultIo(user));
      // Fill the details in place and STAY on Step 1 (same page) — do NOT
      // auto-advance to Step 2. The MM can review the loaded details and
      // click "Next" when ready to add the seized item(s).
      setMsg({ kind: 'ok', text: `${full} already on file — details loaded. Review below, then click Next.` });
    } catch {
      setFirExists(false); setFirLoaded(false);
      setMsg({ kind: 'ok', text: `New ${full} — please fill the ${recordType === 'DD' ? 'DD' : 'FIR'} details below.` });
    } finally {
      setFirChecking(false);
    }
  }

  function addLegal(s: LegalSection) {
    setLegalSections(prev => prev.find(x => x.actCode === s.actCode && x.sectionNo === s.sectionNo) ? prev : [...prev, { actCode: s.actCode, sectionNo: s.sectionNo, title: s.title }]);
    setLegalQuery(''); setLegalOpen(true); setLegalActive(-1);
  }
  function removeLegal(act: string, sec: string) {
    setLegalSections(prev => prev.filter(x => x.locked || !(x.actCode === act && x.sectionNo === sec)));
  }
  function onLegalKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setLegalOpen(true); setLegalActive(i => Math.min(i + 1, legalHits.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setLegalActive(i => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter') {
      if (legalOpen && legalActive >= 0 && legalHits[legalActive]) { e.preventDefault(); addLegal(legalHits[legalActive]); }
      else if (legalHits.length === 1) { e.preventDefault(); addLegal(legalHits[0]); }
    } else if (e.key === 'Escape') setLegalOpen(false);
  }

  // ---------- item list helpers ----------
  function addItem() {
    setItems(prev => [...prev, {
      localId: newLocalId(),
      categoryId: '', subType: '', sectionLetter: '',
      otherMalkhanaStation: '', otherMalkhanaFir: '',
      catValues: {}, seizingOfficer,
      quantity: '', placeOfSeizure: '', physicalStorage: '', remarks: '',
      attachments: [], sealSealed: 'Yes', sealNo: '', sealBy: '', ndpsOverride: undefined,
    }]);
  }
  function removeItem(localId: string) {
    setItems(prev => prev.filter(it => it.localId !== localId));
  }
  function patchItem(localId: string, patch: Partial<DraftItem>) {
    setItems(prev => prev.map(it => it.localId === localId ? { ...it, ...patch } : it));
  }
  function isAllowedAttachment(f: File): boolean {
    const t = (f.type || '').toLowerCase();
    if (t.startsWith('image/') || t.startsWith('video/') || t === 'application/pdf') return true;
    return /\.(png|jpe?g|webp|gif|bmp|pdf|mp4|webm|mov|mkv|avi)$/i.test(f.name);
  }
  function attachmentKind(f: File): 'image' | 'video' | 'pdf' {
    const t = (f.type || '').toLowerCase();
    if (t.startsWith('video/') || /\.(mp4|webm|mov|mkv|avi)$/i.test(f.name)) return 'video';
    if (t === 'application/pdf' || /\.pdf$/i.test(f.name)) return 'pdf';
    return 'image';
  }
  function fmtFileBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  function onPickItemFiles(localId: string, e: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    if (!picked.length) return;
    const valid = picked.filter(isAllowedAttachment);
    const rejected = picked.length - valid.length;
    if (rejected > 0) {
      setMsg({ kind: 'error', text: `${rejected} file(s) skipped — only photo, video, or PDF files are allowed.` });
    }
    if (!valid.length) return;
    const oversized = valid.filter(f => f.size > 25 * 1024 * 1024);
    if (oversized.length > 0) {
      setMsg({ kind: 'error', text: `${oversized.map(f => f.name).join(', ')} exceeded 25 MB limit.` });
    }
    const okFiles = valid.filter(f => f.size <= 25 * 1024 * 1024);
    if (!okFiles.length) return;
    Promise.all(okFiles.map(async (f) => ({ file: f, dataUrl: await fileToDataUrl(f) })))
      .then(added => {
        setItems(prev => prev.map(it => it.localId === localId
          ? { ...it, attachments: [...it.attachments, ...added] }
          : it));
      })
      .catch(() => setMsg({ kind: 'error', text: 'Failed to read selected file(s).' }));
  }
  function removeItemAttachment(localId: string, idx: number) {
    setItems(prev => prev.map(it => it.localId === localId
      ? { ...it, attachments: it.attachments.filter((_, i) => i !== idx) }
      : it));
  }
  function renderCatField(localId: string, it: DraftItem, f: CategoryFieldDef) {
    const v = it.catValues[f.key] ?? '';
    const set = (val: string) => patchItem(localId, { catValues: { ...it.catValues, [f.key]: val } });
    if (f.type === 'select') {
      return (
        <SearchableSelect
          value={v}
          onChange={set}
          options={(f.options || []).map(o => ({ value: o, label: o }))}
          placeholder="— select —"
        />
      );
    }
    if (f.type === 'number') return <input type="number" value={v} placeholder={f.placeholder} onChange={e => set(e.target.value)} />;
    if (f.type === 'date') return <input type="date" value={v} onChange={e => set(e.target.value)} />;
    if (f.type === 'time') return <input type="time" value={v} onChange={e => set(e.target.value)} />;
    return <input type="text" value={v} placeholder={f.placeholder} onChange={e => set(e.target.value)} />;
  }

  // Live NDPS quantity classification badge (Small / Intermediate / Commercial)
  // shown when the item is a Narcotics article with a narcotic type + quantity.
  // The auto-derived class is shown, and the user may override it via radio
  // buttons (e.g. when the actual classification differs from the table value).
  const NDPS_CLASSES: ('Small' | 'Intermediate' | 'Commercial')[] = ['Small', 'Intermediate', 'Commercial'];
  function renderNdpsClassBadge(it: DraftItem) {
    const cat = getCat(categories, it.categoryId);
    if (!cat || cat.id !== 'narcotics') return null;
    if (!it.subType) return null;
    const auto = classifyNdps(it.subType, it.catValues['quantity_seized'] || '');
    if (auto === 'Unknown') return null;
    // Effective class = manual override if set, otherwise the auto value.
    const effective = it.ndpsOverride ?? auto;
    const tone = effective === 'Small' ? 'small' : effective === 'Intermediate' ? 'inter' : 'comm';
    const overriden = it.ndpsOverride != null && it.ndpsOverride !== auto;
    return (
      <div className="ndps-class-badge">
        <div className="ndps-class-main">
          <span className="ndps-class-label">NDPS Quantity Class</span>
          <span className={`ndps-class ndps-${tone}`}>{effective} Quantity</span>
          {overriden
            ? <span className="ndps-class-hint">auto: {auto}</span>
            : <span className="ndps-class-hint">auto from NDPS table</span>}
        </div>
        <div className="ndps-override" role="radiogroup" aria-label="Override NDPS quantity class">
          <span className="ndps-override-cap">Change class:</span>
          {NDPS_CLASSES.map(c => (
            <label key={c} className={`ndps-radio ${it.ndpsOverride === c ? 'sel' : ''}`}>
              <input
                type="radio"
                name={`ndps-class-${it.localId}`}
                value={c}
                checked={it.ndpsOverride === c}
                onChange={() => patchItem(it.localId, { ndpsOverride: c })}
              />
              {c}
            </label>
          ))}
          <button
            type="button"
            className="ndps-reset"
            disabled={it.ndpsOverride == null}
            onClick={() => patchItem(it.localId, { ndpsOverride: undefined })}
            title="Revert to the auto value from the NDPS table"
          >Auto</button>
        </div>
      </div>
    );
  }

  const prefix = recordType === 'DD' ? 'DD ' : 'FIR ';
  // Dynamic label for the primary FIR/DD reference column — the use-case
  // keyword in brackets tells the MM what the number is for (case registration).
  const refLabel = recordType === 'FIR' ? 'FIR No. (Registration)' : 'DD No. (Registration)';

  // ---------- validation ----------
  // Nothing in the registration form is mandatory — this digitizes the physical
  // MM register where items (e.g. Excise Act raids) may be deposited before an
  // FIR/DD number is registered and updated later.
  function validateStep1(): string[] {
    return [];
  }
  function validateStep2(): string[] {
    return [];
  }

  const stepChangedAtRef = useRef<number>(0);

  function goNext() {
    const e = validateStep1();
    if (e.length) { setErrors(e); setMsg({ kind: 'error', text: e[0] }); return; }
    stepChangedAtRef.current = Date.now();
    setErrors([]); setMsg(null); setStep(2);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (step === 1) {
      goNext();
      return;
    }
    // Guard against the same click that transitioned Step 1 -> Step 2 accidentally submitting.
    if (Date.now() - stepChangedAtRef.current < 400) {
      return;
    }
    const e1 = validateStep1(); const e2 = validateStep2();
    const all = [...e1, ...e2];
    if (all.length) { setErrors(all); setMsg({ kind: 'error', text: all[0] }); setStep(e1.length ? 1 : 2); return; }
    // A CMS-selected entry keeps its own number exactly as CMS recorded it
    // ("FIR/0076/2024", "GD-2026-12-22-020"); never re-prefix it, or the item
    // stops matching the police station's FIR/GD register. If left blank (e.g.
    // Excise Act raid prior to FIR), send an empty string so it can be added later.
    const trimmedFir = firNo.trim();
    const fullNo = cmsPick
      ? (trimmedFir || cmsPick.firNo)
      : (!trimmedFir ? '' : (trimmedFir.startsWith(prefix) ? trimmedFir : `${prefix}${trimmedFir}`));
    const firStation = (cmsPick && cmsPick.policeStation) ? cmsPick.policeStation : station;
    setBusy(true); setMsg(null); setErrors([]);
    try {
      const res = await api.createCaseBatch({
        firOrDd: fullNo,
        firNo: fullNo,
        recordType,
        policeStation: firStation,         // CMS police station when the FIR came from CMS
        firDate: recordType === 'FIR' ? (firDate || null) : null,
        usSections: cmsPick?.usSections || null,   // U/S from the CMS FIR, else entered as before
        io: (cmsPick && cmsPick.io) || defaultIo(user),
        ddDate: recordType === 'DD' ? (ddDate || null) : null,
        natureOfDd: recordType === 'DD'
          ? (natureOfDd === 'Other' ? (natureOfDdCustom.trim() || 'Other') : natureOfDd)
          : null,
        nameOfDeceased: recordType === 'DD' && natureOfDd === 'Unnatural Death' ? nameOfDeceased : null,
        reportingPerson: recordType === 'DD' && (natureOfDd === 'Lost Property' || natureOfDd === 'Other') ? reportingPerson : null,
        actualSeizureDdNo: actualSeizureDdNo.trim() || null,
        actualSeizureDate: actualSeizureDate.trim() || null,
        common: {
          seizedTime: null,
          witness1: null, witness2: null,  // removed from form
          receivedBy, malkhanaLocation: '',
          legalSections: legalSections.map(s => lsKey(s.actCode, s.sectionNo)),
          seizingOfficer: seizingOfficer.trim(),
        },
        items: await Promise.all(items.map(async (it) => {
          const cat = getCat(categories, it.categoryId);
          const itemFields: { key: string; value: string }[] = [];
          if (cat?.subTypes && it.subType) itemFields.push({ key: 'sub_type', value: it.subType });
          if (ddNo.trim()) itemFields.push({ key: 'dd_no', value: ddNo.trim() });   // persist optional DD ref
          for (const f of cat?.fields || []) {
            const val = it.catValues[f.key];
            if (val != null && val !== '') itemFields.push({ key: f.key, value: val });
          }
          // Auto-classify the NDPS quantity (Small / Intermediate / Commercial)
          // from the narcotic type + seized weight, using the official table.
          if (cat?.id === 'narcotics' && it.subType) {
            const cls = it.ndpsOverride ?? classifyNdps(it.subType, it.catValues['quantity_seized'] || '');
            if (cls !== 'Unknown') itemFields.push({ key: 'quantity_class', value: cls });
          }
          // Upload all attachments (photo / video / PDF) ONCE and store metadata array.
          // Reuse the uploaded URL (up.url) as the primary photo — never raw dataUrl —
          // so imageUrl, photoUrl, and attachments all point to the exact same file.
          let primaryPhotoUrl: string | undefined;
          if (it.attachments.length > 0) {
            const uploadedMeta: { name: string; url: string; mime: string; bytes: number }[] = [];
            for (const att of it.attachments) {
              const up = await api.upload(att.file.name, att.dataUrl);
              uploadedMeta.push({ name: att.file.name, url: up.url, mime: up.mime, bytes: up.bytes });
              if (!primaryPhotoUrl && attachmentKind(att.file) === 'image' && up.url) {
                primaryPhotoUrl = up.url;
              }
            }
            itemFields.push({ key: 'attachments', value: JSON.stringify(uploadedMeta) });
          }
          const isOtherMalkhana = isOtherMalkhanaSection(it.sectionLetter);
          if (isOtherMalkhana) {
            const st = it.otherMalkhanaStation.trim();
            const ofir = it.otherMalkhanaFir.trim();
            if (st) itemFields.push({ key: 'other_malkhana_station', value: st });
            if (ofir) itemFields.push({ key: 'other_malkhana_fir', value: ofir });
          }
          const combinedStorage = isOtherMalkhana && it.otherMalkhanaStation.trim()
            ? `Other Malkhana: ${it.otherMalkhanaStation.trim()}${it.otherMalkhanaFir.trim() ? ` (${it.otherMalkhanaFir.trim()})` : ''}`
            : it.physicalStorage;
          const qtyFieldKeys = ['quantity_seized', 'net_weight', 'gross_weight', 'weight', 'quantity', 'qty', 'volume'];
          const customQty = qtyFieldKeys
            .map(k => (it.catValues[k] ?? '').trim())
            .find(Boolean);
          const resolvedQty = customQty || it.quantity.trim();
          return {
            itemType: (cat?.subTypes && it.subType) ? `${cat.label} — ${it.subType}` : (cat?.label || ''),
            sectionLetter: it.sectionLetter,
            category: it.categoryId,
            subType: it.subType,
            malkhanaSection: it.sectionLetter,
            legalSections: legalSections.map(s => lsKey(s.actCode, s.sectionNo)),
            seizingOfficer: it.seizingOfficer,
            quantity: resolvedQty,
            placeOfSeizure: it.placeOfSeizure,
            physicalStorage: combinedStorage,
            remarks: it.remarks,
            photo: primaryPhotoUrl,
            status: fullNo ? 'In Malkhana' : 'Seized',
            sealSealed: it.sealSealed,
            sealNo: it.sealNo,
            sealBy: it.sealBy,
            popupFields: itemFields,
          };
        })),
      });
      const ids = res.items.map(i => i.itemId).join(', ');
      const appliedStatus = fullNo ? 'In Malkhana' : 'Seized';
      setMsg({
        kind: 'ok',
        text: fullNo
          ? `Registered ${res.items.length} item(s) under ${fullNo}. Sr. No(s): ${ids}. Status: ${appliedStatus}.`
          : `Registered ${res.items.length} item(s) without FIR/DD. Sr. No(s): ${ids}. Status: ${appliedStatus}.`,
      });
      onCreated();
      setTimeout(() => { reset(); onClose(); }, 1400);
    } catch (err) {
      setMsg({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  if (!open && !asPage) return null;

  const lookupPill = firChecking
    ? <span className="lookup-pill checking">checking…</span>
    : firExists === true
      ? <span className="lookup-pill ok">✓ Fetched from records</span>
      : firExists === false && firNo.trim()
        ? <span className="lookup-pill neu">New — not on file</span>
        : null;

  const inner = (
    <>
    <form
      className={`form-card rc${asPage ? ' rc-page' : ''}`}
      onSubmit={submit}
      style={asPage
        ? undefined
        : step === 2
          ? { width: 'min(1120px, 95vw)', maxWidth: 1120 }
          : { width: 560, maxWidth: 560 }}
    >
      <div className="rc-head rc-head-compact">
        <div className="rc-head-left">
          <h3>Register Property</h3>
        </div>
        <div className="rc-head-right">
          <span className="rc-step-pill">Step {step} of 2</span>
          <button type="button" className="tag-close rc-head-close" onClick={() => { reset(); onClose(); }} aria-label="Close">✕</button>
        </div>
      </div>

      {/* 3px progress bar replacing tall stepper tabs */}
      <div className="rc-progress-track" aria-hidden="true">
        <div className="rc-progress-fill" style={{ width: step === 1 ? '50%' : '100%' }} />
      </div>

        {/* ============ SCROLLABLE BODY ============ */}
        <div className="rc-body">

          {step === 1 && (
            <>
              {/* --- Record group --- */}
              <section className="rc-group">
                <div className="rc-grid">
                  <div className="rc-type-field">
                    <span className="rc-type-lbl">Record Type</span>
                    <div className="rc-radio-row" role="radiogroup" aria-label="Record Type">
                      <label className="rc-radio">
                        <input
                          type="radio"
                          name="recordType"
                          checked={recordType === 'FIR'}
                          onChange={() => {
                            if (recordType === 'FIR') return;
                            setRecordType('FIR');
                            setCmsPick(null); setFirNo(''); setFirExists(null); setFirLoaded(false);
                            setFirDate(''); setFirTime(''); setDdDate(''); setDdTime('');
                            setFirDateLocked(false); setDdDateLocked(false);
                            setNatureOfDd(''); setNatureOfDdCustom('');
                            setActualSeizureDdNo(''); setActualSeizureDate(''); setActualSeizureTime(''); setActualSeizureLocked(false);
                            if (legalSections.some(s => s.locked)) setLegalSections([]);
                            setFirOpen(false); setFirHits([]);
                          }}
                        />
                        <span>FIR</span>
                      </label>
                      <label className="rc-radio">
                        <input
                          type="radio"
                          name="recordType"
                          checked={recordType === 'DD'}
                          onChange={() => {
                            if (recordType === 'DD') return;
                            setRecordType('DD');
                            setCmsPick(null); setFirNo(''); setFirExists(null); setFirLoaded(false);
                            setFirDate(''); setFirTime(''); setDdDate(''); setDdTime('');
                            setFirDateLocked(false); setDdDateLocked(false);
                            setNatureOfDd(''); setNatureOfDdCustom('');
                            setActualSeizureDdNo(''); setActualSeizureDate(''); setActualSeizureTime(''); setActualSeizureLocked(false);
                            if (legalSections.some(s => s.locked)) setLegalSections([]);
                            setFirOpen(false); setFirHits([]);
                          }}
                        />
                        <span>DD (Daily Diary)</span>
                      </label>
                    </div>
                  </div>

                  <label><span>{refLabel}{cmsPick ? ' 🔒 (from CMS)' : ''}</span>
                    <div className="rc-fir-row fir-typeahead" ref={firBoxRef}>
                      <div className="cms-locked-wrap">
                        <input
                          type="text"
                          inputMode="text"
                          value={firNo}
                          readOnly={Boolean(cmsPick)}
                          className={cmsPick ? 'cms-locked-input' : undefined}
                          onChange={e => { if (cmsPick) return; setFirNo(e.target.value); setCmsPick(null); setFirExists(null); setFirLoaded(false); setFirOpen(true); setFirDateLocked(false); setDdDateLocked(false); if (legalSections.some(s => s.locked)) setLegalSections([]); }}
                          onFocus={() => { if (!cmsPick) setFirOpen(true); }}
                          onKeyDown={onFirKeyDown}
                          placeholder={recordType === 'DD' ? 'e.g. DD 12/2026' : 'e.g. FIR 245/2026'}
                          autoComplete="off" spellCheck={false}
                          role="combobox" aria-expanded={!cmsPick && firOpen} aria-autocomplete="list" aria-controls="fir-hits"
                        />
                        {cmsPick && (
                          <button
                            type="button"
                            className="cms-locked-clear"
                            title="Clear CMS selection"
                            aria-label="Clear CMS selection"
                            onClick={() => {
                              setCmsPick(null); setFirNo(''); setFirExists(null); setFirLoaded(false);
                              setFirDate(''); setFirTime(''); setDdDate(''); setDdTime('');
                              setFirDateLocked(false); setDdDateLocked(false);
                              setNatureOfDd(''); setNatureOfDdCustom('');
                              setActualSeizureDdNo(''); setActualSeizureDate(''); setActualSeizureTime(''); setActualSeizureLocked(false);
                              if (legalSections.some(s => s.locked)) setLegalSections([]);
                              setFirOpen(false);
                            }}
                          >✕</button>
                        )}
                      </div>
                      {lookupPill}
                      {!cmsPick && firOpen && (
                        <div className="fir-hits cms-dd-list" id="fir-hits" role="listbox">
                          {firLoading && firHits.length === 0 && <div className="fir-empty">searching CMS + this register…</div>}
                          {!firLoading && firHits.length === 0 && firNo.trim() &&
                            <div className="fir-empty">No matching FIR/DD for “{firNo.trim()}” — in this malkhana or the CMS register.</div>}
                          {!firLoading && firHits.length === 0 && !firNo.trim() &&
                            <div className="fir-empty">Type a FIR/GD number, or pick from the CMS register…</div>}
                          {firHits.map((h, i) => (
                            <div
                              key={`${h.source || 'M'}-${h.firNo}`}
                              role="option" aria-selected={i === firActive}
                              className={`cms-dd-row${i === firActive ? ' active' : ''}`}
                              onMouseDown={() => selectFir(h)}
                              onMouseEnter={() => setFirActive(i)}
                            >
                              <span className="cms-dd-no">{h.firNo}</span>
                              <span className="cms-dd-ps" title={h.policeStation || ''}>{h.policeStation || (h.recordType === 'DD' ? 'DD' : 'FIR')}</span>
                              {(() => {
                                const rowDate = h.recordType === 'DD' ? (h.ddDate || h.firDate) : (h.firDate || h.ddDate);
                                return rowDate ? <span className="cms-dd-date">{rowDate}</span> : null;
                              })()}
                              {h.source === 'CMS' && <span className="cms-dd-badge">CMS</span>}
                              <button
                                type="button"
                                className="cms-dd-eye"
                                onMouseDown={e => { e.preventDefault(); e.stopPropagation(); setPreviewTarget('main'); setPreviewRecord(h); }}
                                title="Preview"
                                aria-label={`Preview ${h.firNo}`}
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

                  {recordType === 'FIR' ? (
                    <>
                      <label>{firDateLocked ? 'FIR Date 🔒 (from CMS)' : 'FIR Date'}
                        <input
                          type="date" value={firDate} max={today}
                          readOnly={firDateLocked} disabled={firDateLocked}
                          style={firDateLocked ? { background: '#eff6ff', borderColor: '#93c5fd', color: '#1e3a8a', fontWeight: 600 } : undefined}
                          onChange={e => setFirDate(e.target.value)}
                        />
                      </label>
                      <label>{firDateLocked && firTime ? 'FIR Time 🔒 (from CMS)' : 'FIR Time'}
                        <input
                          type="time" value={firTime}
                          readOnly={firDateLocked && Boolean(firTime)} disabled={firDateLocked && Boolean(firTime)}
                          style={firDateLocked && firTime ? { background: '#eff6ff', borderColor: '#93c5fd', color: '#1e3a8a', fontWeight: 600 } : undefined}
                          onChange={e => setFirTime(e.target.value)}
                        />
                      </label>
                    </>
                  ) : (
                    <>
                      <label>{ddDateLocked ? 'DD Date 🔒 (from CMS)' : 'DD Date'}
                        <input
                          type="date" value={ddDate} max={today}
                          readOnly={ddDateLocked} disabled={ddDateLocked}
                          style={ddDateLocked ? { background: '#eff6ff', borderColor: '#93c5fd', color: '#1e3a8a', fontWeight: 600 } : undefined}
                          onChange={e => setDdDate(e.target.value)}
                        />
                      </label>
                      <label>{ddDateLocked && ddTime ? 'DD Time 🔒 (from CMS)' : 'DD Time'}
                        <input
                          type="time" value={ddTime}
                          readOnly={ddDateLocked && Boolean(ddTime)} disabled={ddDateLocked && Boolean(ddTime)}
                          style={ddDateLocked && ddTime ? { background: '#eff6ff', borderColor: '#93c5fd', color: '#1e3a8a', fontWeight: 600 } : undefined}
                          onChange={e => setDdTime(e.target.value)}
                        />
                      </label>
                      <label>Nature of DD
                        <select
                          value={natureOfDd}
                          onChange={e => {
                            const val = e.target.value;
                            setNatureOfDd(val);
                            if (val !== 'Other') setNatureOfDdCustom('');
                          }}
                        >
                          <option value="">— select —</option>
                          <option value="Unnatural Death">Unnatural Death</option>
                          <option value="Lost Property">Lost Property</option>
                          <option value="Other">Other</option>
                        </select>
                      </label>
                      {natureOfDd === 'Other' && (
                        <label>DD nature
                          <input
                            type="text"
                            value={natureOfDdCustom}
                            onChange={e => setNatureOfDdCustom(e.target.value)}
                            placeholder="Enter DD nature (e.g. Property Seizure)"
                          />
                        </label>
                      )}
                      {natureOfDd === 'Unnatural Death' && (
                        <label className="full">Name of Deceased
                          <input value={nameOfDeceased} onChange={e => setNameOfDeceased(e.target.value)} placeholder="Name of deceased" />
                        </label>
                      )}
                      {(natureOfDd === 'Lost Property' || natureOfDd === 'Other') && (
                        <label className="full">Reporting Person Name &amp; Address
                          <input value={reportingPerson} onChange={e => setReportingPerson(e.target.value)} placeholder="Name & address of reporter" />
                        </label>
                      )}
                    </>
                  )}
                </div>
              </section>

              {/* --- Actual Seizure group --- */}
              <section className="rc-group">
                <div className="rc-grid">
                  <label>{actualSeizureLocked ? 'DD No. (Seizure) 🔒 (from CMS)' : 'DD No. (Seizure)'}
                    <div className="rc-fir-row fir-typeahead" ref={gdBoxRef}>
                      <div className="cms-locked-wrap">
                        <input
                          value={actualSeizureDdNo}
                          readOnly={actualSeizureLocked}
                          className={actualSeizureLocked ? 'cms-locked-input' : undefined}
                          onChange={e => { if (actualSeizureLocked) return; setActualSeizureDdNo(e.target.value); setGdOpen(true); setActualSeizureLocked(false); setActualSeizureTime(''); }}
                          onFocus={() => { if (!actualSeizureLocked) setGdOpen(true); }}
                          placeholder="e.g. DD 12/2026 (click to pick from CMS)"
                          autoComplete="off" spellCheck={false}
                        />
                        {actualSeizureLocked && (
                          <button
                            type="button"
                            className="cms-locked-clear"
                            title="Clear CMS DD selection"
                            aria-label="Clear CMS DD selection"
                            onClick={() => {
                              setActualSeizureDdNo(''); setActualSeizureDate(''); setActualSeizureTime('');
                              setActualSeizureLocked(false); setGdOpen(false);
                            }}
                          >✕</button>
                        )}
                      </div>
                      {!actualSeizureLocked && gdOpen && (
                        <div className="fir-hits cms-dd-list" role="listbox">
                          {gdLoading && gdHits.length === 0 && <div className="fir-empty">searching CMS GD entries…</div>}
                          {!gdLoading && gdHits.length === 0 && (
                            <div className="fir-empty">No matching CMS GD / DD entries{station ? ` for ${station}` : ''}.</div>
                          )}
                          {gdHits.map(g => (
                            <div
                              key={`${g.source || 'M'}-${g.firNo}`}
                              role="option"
                              className="cms-dd-row"
                              onMouseDown={() => applySeizureGdSelection(g)}
                            >
                              <span className="cms-dd-no">{g.firNo}</span>
                              <span className="cms-dd-ps" title={g.policeStation || ''}>{g.policeStation || g.subject || 'GD'}</span>
                              {(g.ddDate || g.firDate) && <span className="cms-dd-date">{g.ddDate || g.firDate}</span>}
                              {g.source === 'CMS' && <span className="cms-dd-badge">CMS</span>}
                              <button
                                type="button"
                                className="cms-dd-eye"
                                onMouseDown={e => { e.preventDefault(); e.stopPropagation(); setPreviewTarget('seizure'); setPreviewRecord(g); }}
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
                  <label>{actualSeizureLocked ? 'Date 🔒 (from CMS)' : 'Date'}
                    <input
                      type="date" value={actualSeizureDate} max={today}
                      readOnly={actualSeizureLocked} disabled={actualSeizureLocked}
                      style={actualSeizureLocked ? { background: '#eff6ff', borderColor: '#93c5fd', color: '#1e3a8a', fontWeight: 600 } : undefined}
                      onChange={e => setActualSeizureDate(e.target.value)}
                    />
                  </label>
                  <label>{actualSeizureLocked && actualSeizureTime ? 'Time 🔒 (from CMS)' : 'Time'}
                    <input
                      type="time" value={actualSeizureTime}
                      readOnly={actualSeizureLocked && Boolean(actualSeizureTime)} disabled={actualSeizureLocked && Boolean(actualSeizureTime)}
                      style={actualSeizureLocked && actualSeizureTime ? { background: '#eff6ff', borderColor: '#93c5fd', color: '#1e3a8a', fontWeight: 600 } : undefined}
                      onChange={e => setActualSeizureTime(e.target.value)}
                    />
                  </label>
                </div>
              </section>

              {/* --- Legal sections group --- */}
              <section className="rc-group">
                <div className="rc-grid">
                  <div className="full">
                    <div className="lsp-header-lbl">
                      Section (U/S legal section) — {legalSections.some(s => s.locked) ? '🔒 Locked from smart-CMS FIR (read-only)' : 'multiple allowed'}
                    </div>
                    <LegalSectionPicker
                      value={legalSections}
                      onChange={setLegalSections}
                    />
                  </div>
                </div>
              </section>

              {/* --- Malkhana receipt group --- */}
              <section className="rc-group">
                <div className="rc-grid">
                  <label>Received By (Malkhana Moharrir)
                    <input value={receivedBy} onChange={e => setReceivedBy(e.target.value)} placeholder="Moharrir name" />
                  </label>
                  <label>Seizing Officer
                    <input value={seizingOfficer} onChange={e => setSeizingOfficer(e.target.value)} placeholder="Seizing officer name" />
                  </label>
                </div>
              </section>
            </>
          )}

          {step === 2 && (
            <>
              <div className={`rc-items-head${items.length ? ' clickable' : ''}`} onClick={() => items.length && !busy && setItemsCollapsed(c => !c)} role="button" tabIndex={items.length ? 0 : -1} aria-expanded={!itemsCollapsed} onKeyDown={e => { if (items.length && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setItemsCollapsed(c => !c); } }} title={items.length ? (itemsCollapsed ? 'Expand seized items' : 'Collapse seized items') : undefined}>
                <span className="rc-items-count">Seized Items <b>({items.length})</b>{items.length > 0 && <span className="rc-collapse-caret">{itemsCollapsed ? '▸' : '▾'}</span>}</span>
                <button type="button" className="btn add-item-btn" onClick={e => { e.stopPropagation(); addItem(); }} disabled={busy}>+ Add Item</button>
              </div>

              {items.length > 0 && itemsCollapsed && (
                <div className="rc-collapsed-note">Seized items hidden — click <b>“Seized Items ({items.length})”</b> to expand.</div>
              )}

              {items.length === 0 && (
                <div
                  className="rc-empty rc-empty-clickable"
                  role="button"
                  tabIndex={0}
                  onClick={addItem}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      addItem();
                    }
                  }}
                  title="Click to add a seized article"
                >
                  <div className="rc-empty-ic">📦</div>
                  <p>No items yet — click here or <b>“+ Add Item”</b> to add each seized article.</p>
                </div>
              )}

              <div className="items-grid" style={itemsCollapsed ? { display: 'none' } : undefined}>
                {items.map((it, idx) => {
                  const cat = getCat(categories, it.categoryId);
                  // Before a category is selected, hide the highlighted columns — Quantity
                  // and the common seizure fields (Place of Seizure, Sealed/Unsealed, Seal
                  // No./Mark, Sealed By). Only Category, Malkhana Section, Description and
                  // Photo remain, so the blank item row isn't cluttered with empty fields.
                  const noCat = !it.categoryId;
                  // "Minimal" categories (Lost Items, Viscera, Miscellaneous) keep ONLY the
                  // highlighted columns — Malkhana Section, Item Description and Photo (plus
                  // the always-present Category selector).  All other common/per-category
                  // fields are suppressed so the item row stays a clean 3-column block.
                  const isMinimal = cat?.id === 'lost_items' || cat?.id === 'viscera' || cat?.id === 'other';
                  // Currency & Valuables has NO Type/sub-type column — per the required
                  // register layout it shows only Category, Malkhana Section, Total Amount,
                  // Description and Photo.  Force-suppress any Type dropdown (even if a
                  // stale DB row ever carries subTypes) so Cash never renders a Type.
                  // Excise (Liquor) is the same: per the trimmed register layout the
                  // item row only keeps Category, Malkhana Section, Quantity, Description
                  // and Photo — no Type dropdown, even if a stale DB row carries subTypes.
                  const cashNoType = cat?.id === 'cash';
                  const liquorNoType = cat?.id === 'liquor';
                  const seqHint = `MK-2026-${(items.length ? String(idx + 1).padStart(6, '0') : '000001')} (server-assigned)`;
                  return (
                    <div key={it.localId} className="item-card">
                      <div className="item-card-head">
                        <span className="item-no">Item {idx + 1}</span>
                        <span className="sr-hint">Sr. No. → {seqHint}</span>
                        <button type="button" className="item-remove" onClick={() => removeItem(it.localId)} aria-label="Remove item" title="Remove item">✕</button>
                      </div>
                      <div className={`rc-grid item-grid${cat?.id === 'arms' ? ' arms-grid' : ''}`}>
                        <label>Category of Item
                          <SearchableSelect
                            value={it.categoryId}
                            onChange={val => {
                              patchItem(it.localId, { categoryId: val, subType: '', catValues: {} });
                            }}
                            options={(categories || [])
                              .filter(c => c.active !== false)
                              .map(c => ({ value: c.id, label: c.label }))}
                            placeholder="— select category —"
                          />
                        </label>
                        <label>Location
                          <SearchableSelect
                            value={it.sectionLetter}
                            onChange={val => patchItem(it.localId, { sectionLetter: val })}
                            options={racks
                              .filter(r => r.active !== false)
                              .map(r => ({ value: r.letter, label: r.name }))}
                            placeholder="— select location —"
                          />
                        </label>
                        {isOtherMalkhanaSection(it.sectionLetter) && (() => {
                          const curVal = it.otherMalkhanaStation || '';
                          const isManual = !!otherPickMap[it.localId] || (curVal !== '' && !hrmsStations.includes(curVal));
                          const selVal = isManual ? '__OTHER__' : curVal;
                          return (
                            <>
                              <label>Malkhana / Police Station Name
                                <SearchableSelect
                                  value={selVal}
                                  onChange={v => {
                                    if (v === '__OTHER__') {
                                      setOtherPickMap(m => ({ ...m, [it.localId]: true }));
                                      if (hrmsStations.includes(curVal)) {
                                        patchItem(it.localId, { otherMalkhanaStation: '' });
                                      }
                                    } else {
                                      setOtherPickMap(m => ({ ...m, [it.localId]: false }));
                                      patchItem(it.localId, { otherMalkhanaStation: v });
                                    }
                                  }}
                                  options={hrmsStations.map(st => ({ value: st, label: st }))}
                                  placeholder="— select police station —"
                                  allowOther
                                  otherValue="__OTHER__"
                                  otherLabel="Other (Type manually…)"
                                />
                              </label>
                              {isManual && (
                                <label className="other-station-box">Enter Other Police Station / Malkhana Name *
                                  <input
                                    type="text"
                                    value={it.otherMalkhanaStation}
                                    onChange={e => patchItem(it.localId, { otherMalkhanaStation: e.target.value })}
                                    placeholder="e.g. PS Sector-5, Panchkula"
                                  />
                                </label>
                              )}
                              <label>Other PS FIR / DD No.
                                <input
                                  type="text"
                                  value={it.otherMalkhanaFir}
                                  onChange={e => patchItem(it.localId, { otherMalkhanaFir: e.target.value })}
                                  placeholder="e.g. FIR 214/2026 or DD 41/2026"
                                />
                              </label>
                            </>
                          );
                        })()}

                        {/* Quantity is hidden for Narcotics / NDPS, Arms & Ammunition,
                            Cash & Valuables, Jewellery and Vehicle (not a highlighted
                            column — only Category, Section, Type, Description, Photo are).
                            For Liquor / Excise, a SEPARATE category-field Quantity is
                            shown instead (below), so the common Quantity is suppressed.
                            Also hidden until a Category is selected (noCat). */}
                        {!noCat && !isMinimal && cat?.id !== 'narcotics' && cat?.id !== 'arms' && cat?.id !== 'cash' && cat?.id !== 'gold' && cat?.id !== 'vehicle' && cat?.id !== 'liquor' && (
                          <label>Quantity
                            <input value={it.quantity} onChange={e => patchItem(it.localId, { quantity: e.target.value })} placeholder="e.g. 1 or 2 kg" />
                          </label>
                        )}

                        {cat?.subTypes && cat.subTypes.length > 0 && cat.subTypeControl === 'radio' ? (
                          <div className={`rc-radio req${cat?.id === 'arms' ? ' inline' : ''}${it.subType ? ' filled' : ''}`}>
                            <span className="rc-field-label">{cat.subTypeLabel || 'Category Item'}</span>
                            <div className="rc-radio-row">
                              {cat.subTypes.map(t => (
                                <label key={t} className={`rc-radio-opt ${it.subType === t ? 'on' : ''}`}>
                                  <input type="radio" name={`${it.localId}-subtype`} value={t}
                                    checked={it.subType === t}
                                    onChange={() => patchItem(it.localId, { subType: t })} />
                                  <span>{t}</span>
                                </label>
                              ))}
                            </div>
                          </div>
                        ) : cat?.subTypes && cat.subTypes.length > 0 && (
                          <label>{cat.subTypeLabel || 'Category Item'}
                            <select value={it.subType} onChange={e => patchItem(it.localId, { subType: e.target.value })}>
                              <option value="">— select —</option>
                              {cat.subTypes.map(t => <option key={t} value={t}>{t}</option>)}
                            </select>
                          </label>
                        )}

                        {/* The following common seizure fields are hidden for Narcotics / NDPS,
                            Arms & Ammunition, Cash & Valuables, Jewellery, Liquor / Excise
                            and Vehicle (only the highlighted columns — Category, Section,
                            Type, Description, Photo — are kept per the required markup).
                            They are also hidden until a Category is selected (noCat), so a
                            fresh item row shows only Category, Section, Description, Photo. */}
                        {!noCat && !isMinimal && cat?.id !== 'narcotics' && cat?.id !== 'arms' && cat?.id !== 'cash' && cat?.id !== 'gold' && cat?.id !== 'vehicle' && cat?.id !== 'liquor' && (
                          <>
                            <label>Place of Seizure
                              <input value={it.placeOfSeizure} onChange={e => patchItem(it.localId, { placeOfSeizure: e.target.value })} placeholder="e.g. Near bus stand" />
                            </label>

                            <label>Sealed / Unsealed
                              <select value={it.sealSealed} onChange={e => patchItem(it.localId, { sealSealed: e.target.value })}>
                                <option value="Yes">Sealed</option>
                                <option value="No">Unsealed</option>
                              </select>
                            </label>
                            <label>Seal No. / Mark
                              <input value={it.sealNo} onChange={e => patchItem(it.localId, { sealNo: e.target.value })} placeholder="Seal no. / mark" />
                            </label>
                            <label>Sealed By (Officer)
                              <input value={it.sealBy} onChange={e => patchItem(it.localId, { sealBy: e.target.value })} placeholder="Officer name" />
                            </label>
                          </>
                        )}

                        {/* Per-category columns configured in System Settings →
                            Item Type Fields render for EVERY category here, so the MM
                            fills exactly the columns the admin defined (no category is
                            silently dropped — Jewellery, Viscera, Miscellaneous included).
                            The "minimal" flag still hides the shared common seizure block
                            (Place of Seizure / Sealed / Seal No. / Sealed By) for those
                            categories, but never the admin-defined columns. */}
                        {cat?.fields.map(f => (
                          <label key={f.key}>
                            {f.label}{f.unit ? ` (${f.unit})` : ''}{f.required ? <span style={{ color: 'var(--seal-red)', marginLeft: 4 }}>*</span> : null}
                            {renderCatField(it.localId, it, f)}
                          </label>
                        ))}

                        {renderNdpsClassBadge(it)}

                        <label className="full">Item Description (detailed — brand, colour, size, marks)
                          <textarea value={it.remarks} onChange={e => patchItem(it.localId, { remarks: e.target.value })} placeholder="Detailed description" />
                        </label>
                        <div className="full rc-att-field">
                          <div className="rc-att-head">
                            <span>Attachments (Photo / Video / PDF)</span>
                            {it.attachments.length > 0 && (
                              <span className="rc-att-count">{it.attachments.length} file{it.attachments.length === 1 ? '' : 's'} attached</span>
                            )}
                          </div>
                          <div className="rc-att-drop">
                            <button
                              type="button"
                              className="btn small camera-btn"
                              onClick={() => { setCamItemId(it.localId); setCamOpen(true); }}
                              disabled={busy}
                              title="Open camera"
                            >📷 Camera</button>
                            <label className="rc-att-pick">
                              + Choose Files
                              <input
                                type="file"
                                multiple
                                accept="image/*,video/*,application/pdf"
                                onChange={e => onPickItemFiles(it.localId, e)}
                                disabled={busy}
                                style={{ display: 'none' }}
                              />
                            </label>
                            <span className="rc-att-note">* Only photo / video / PDF allowed</span>
                          </div>
                          {it.attachments.length > 0 && (
                            <div className="rc-att-grid">
                              {it.attachments.map((att, ai) => {
                                const kind = attachmentKind(att.file);
                                return (
                                  <div key={`${att.file.name}-${ai}`} className="rc-att-card">
                                    <div
                                      className="rc-att-thumb"
                                      onClick={() => setPreviewAtt(att)}
                                      title="Click to preview"
                                    >
                                      {kind === 'image' && <img src={att.dataUrl} alt={att.file.name} />}
                                      {kind === 'video' && <video src={att.dataUrl} muted />}
                                      {kind === 'pdf' && <span className="rc-att-badge pdf">PDF</span>}
                                    </div>
                                    <div className="rc-att-meta">
                                      <div className="rc-att-name" title={att.file.name}>{att.file.name}</div>
                                      <div className="rc-att-row">
                                        <span>{fmtFileBytes(att.file.size)}</span>
                                        <span className="rc-att-btns">
                                          <button
                                            type="button"
                                            className="rc-att-btn"
                                            onClick={() => setPreviewAtt(att)}
                                          >Preview</button>
                                          <button
                                            type="button"
                                            className="rc-att-btn del"
                                            onClick={() => removeItemAttachment(it.localId, ai)}
                                            disabled={busy}
                                          >Remove</button>
                                        </span>
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}
          {errors.length > 1 && (
            <ul className="form-errors">
              {errors.map((er, i) => <li key={i}>{er}</li>)}
            </ul>
          )}
        </div>

        {/* ============ STICKY FOOTER ACTIONS ============ */}
        <div className="rc-actions">
          {step === 1 ? (
            <>
              <button key="btn-cancel" type="button" className="btn ghost" onClick={() => { reset(); onClose(); }} disabled={busy}>Cancel</button>
              <button key="btn-next" type="button" className="btn" onClick={goNext} disabled={busy}>Next: Add Items →</button>
            </>
          ) : (
            <>
              <button key="btn-back" type="button" className="btn ghost" onClick={() => setStep(1)} disabled={busy}>← Back</button>
              <button key="btn-submit" type="submit" className="btn" disabled={busy || items.length === 0}>
                {busy ? 'Saving…' : `Register ${items.length || ''} Item(s) & Generate Tags`}
              </button>
            </>
          )}
        </div>
      </form>
      <CameraCaptureModal
        open={camOpen}
        title="Capture Photo of Seized Object"
        onCapture={(dataUrl, file) => {
          if (camItemId) {
            setItems(prev => prev.map(it => it.localId === camItemId
              ? { ...it, attachments: [...it.attachments, { file, dataUrl }] }
              : it));
          }
        }}
        onClose={() => { setCamOpen(false); setCamItemId(null); }}
      />
      {previewAtt && (() => {
        const kind = attachmentKind(previewAtt.file);
        return (
          <div className="rc-att-modal-bg" onClick={e => { if (e.target === e.currentTarget) setPreviewAtt(null); }}>
            <div className="rc-att-modal">
              <div className="rc-att-modal-head">
                <span className="rc-att-modal-title">{previewAtt.file.name} ({fmtFileBytes(previewAtt.file.size)})</span>
                <button type="button" className="rc-att-btn" onClick={() => setPreviewAtt(null)}>Close</button>
              </div>
              <div className="rc-att-modal-body">
                {kind === 'image' && <img src={previewAtt.dataUrl} alt={previewAtt.file.name} />}
                {kind === 'video' && <video src={previewAtt.dataUrl} controls />}
                {kind === 'pdf' && <iframe src={previewAtt.dataUrl} title={previewAtt.file.name} />}
              </div>
            </div>
          </div>
        );
      })()}
      {previewRecord && (
        <div
          className="overlay open"
          style={{ zIndex: 1200 }}
          onClick={e => { if (e.target === e.currentTarget) setPreviewRecord(null); }}
        >
          <div className="form-card" style={{ width: 'min(700px, 95vw)', maxWidth: 700, maxHeight: '88vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <button type="button" className="tag-close" onClick={() => setPreviewRecord(null)} aria-label="Close">✕</button>
            <h3 style={{ marginBottom: 4 }}>Preview — {previewRecord.firNo}</h3>
            <p className="rc-sub" style={{ marginBottom: 12 }}>
              Verify this record from {previewRecord.source === 'CMS' ? 'smart-CMS (read-only)' : 'e-Malkhana'} before selecting.
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: '145px 1fr', gap: '6px 12px', fontSize: 13 }}>
              <b>Record No.</b><span>{previewRecord.firNo}</span>
              <b>Type</b><span>{previewRecord.recordType === 'DD' ? 'DD / GD (Daily Diary)' : 'FIR'}</span>
              <b>Police Station</b><span>{previewRecord.policeStation || '—'}</span>
              <b>Date / Time</b><span>{previewRecord.recordType === 'DD'
                ? `${previewRecord.ddDate || previewRecord.firDate || '—'}${previewRecord.gdTime ? ` at ${previewRecord.gdTime}` : ''}`
                : `${previewRecord.firDate || previewRecord.ddDate || '—'}${previewRecord.firTime ? ` at ${previewRecord.firTime}` : ''}`}</span>
              {previewRecord.usSections && (<><b>U/S Sections</b><span>{previewRecord.usSections}</span></>)}
              {previewRecord.gdNumber && (<><b>GD No. / Date / Time</b><span>{previewRecord.gdNumber}{previewRecord.gdDate ? ` (${previewRecord.gdDate}${previewRecord.gdTime ? ` ${previewRecord.gdTime}` : ''})` : ''}</span></>)}
              {previewRecord.linkedFirNo && (<><b>Linked FIR</b><span>{previewRecord.linkedFirNo}</span></>)}
              {previewRecord.complainantName && (
                <><b>Complainant</b><span>
                  {previewRecord.complainantName}
                  {previewRecord.complainantFatherSpouse ? ` S/O / W/O ${previewRecord.complainantFatherSpouse}` : ''}
                  {previewRecord.complainantMobile ? ` · ${previewRecord.complainantMobile}` : ''}
                </span></>
              )}
              {previewRecord.complainantAddress && (<><b>Address</b><span>{previewRecord.complainantAddress}</span></>)}
              {(previewRecord.incidentDateFrom || previewRecord.incidentTimeFrom) && (
                <><b>Incident When</b><span>{[previewRecord.incidentDateFrom, previewRecord.incidentTimeFrom].filter(Boolean).join(' ')}</span></>
              )}
              {previewRecord.incidentPlace && (
                <><b>Incident Place</b><span>{previewRecord.incidentPlace}{previewRecord.incidentLandmark ? ` (${previewRecord.incidentLandmark})` : ''}</span></>
              )}
              {previewRecord.io && (<><b>IO / Officer</b><span>{previewRecord.io}</span></>)}
              {previewRecord.natureOfDd && (<><b>Nature / Type</b><span>{previewRecord.natureOfDd}</span></>)}
              {previewRecord.reportingPerson && (<><b>Reported By / For</b><span>{previewRecord.reportingPerson}</span></>)}
              {previewRecord.cmsStatus && (<><b>Status</b><span>{previewRecord.cmsStatus}</span></>)}
              {previewRecord.district && (<><b>District</b><span>{previewRecord.district}</span></>)}
              {previewRecord.subject && (<><b>Subject</b><span>{previewRecord.subject}</span></>)}
              {previewRecord.totalPropertyEstimatedValue != null && String(previewRecord.totalPropertyEstimatedValue).trim() !== '' && (
                <><b>Est. Property Value</b><span>₹{String(previewRecord.totalPropertyEstimatedValue)}</span></>
              )}
              {previewRecord.caseDiariesCount != null && previewRecord.caseDiariesCount > 0 && (
                <><b>Case Diaries</b><span>{previewRecord.caseDiariesCount} diary(ies)</span></>
              )}
            </div>
            {previewRecord.accusedList && previewRecord.accusedList.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <b style={{ fontSize: 13 }}>Accused ({previewRecord.accusedList.length})</b>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                  {previewRecord.accusedList.map((a, idx) => (
                    <li key={idx}>{String(a.name || a.accusedName || a.fullName || JSON.stringify(a))}</li>
                  ))}
                </ul>
              </div>
            )}
            {previewRecord.propertiesList && previewRecord.propertiesList.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <b style={{ fontSize: 13 }}>Properties in CMS ({previewRecord.propertiesList.length})</b>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12.5 }}>
                  {previewRecord.propertiesList.map((p, idx) => (
                    <li key={idx}>
                      {[p.category, p.propertyType, p.description || p.details, p.estimatedValue ? `₹${p.estimatedValue}` : '']
                        .filter(Boolean).join(' · ') || JSON.stringify(p)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {(previewRecord.firContents || previewRecord.narrative) && (
              <div style={{ marginTop: 12 }}>
                <b style={{ fontSize: 13, display: 'block', marginBottom: 4 }}>
                  {previewRecord.recordType === 'DD' ? 'GD / DD Narrative (Brief Facts)' : 'FIR Contents (Full Text)'}
                </b>
                <div style={{
                  whiteSpace: 'pre-wrap', fontSize: 12.5, lineHeight: 1.55,
                  background: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: 6,
                  padding: '10px 12px', maxHeight: 280, overflowY: 'auto',
                }}>
                  {previewRecord.recordType === 'DD'
                    ? (previewRecord.narrative || previewRecord.firContents)
                    : (previewRecord.firContents || previewRecord.narrative)}
                </div>
              </div>
            )}
            <div className="form-actions" style={{ marginTop: 16 }}>
              <button type="button" className="btn ghost" onClick={() => setPreviewRecord(null)}>Close</button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  if (previewTarget === 'seizure') {
                    applySeizureGdSelection(previewRecord);
                  } else {
                    selectFir(previewRecord);
                  }
                  setPreviewRecord(null);
                }}
              >
                Use this {previewRecord.recordType === 'DD' ? 'GD / DD' : 'FIR'} →
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  if (asPage) {
    return <div className="rc-page-wrap">{inner}</div>;
  }

  return (
    <div className={`overlay${open ? ' open' : ''}`} onClick={e => { if (e.target === e.currentTarget && !busy) { reset(); onClose(); } }}>
      {inner}
    </div>
  );
}
