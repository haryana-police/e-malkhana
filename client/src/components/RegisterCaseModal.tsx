import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { RackItem, BnsSection, User, FirMaster, CategoryOfItem, CategoryFieldDef } from '../types';
import { classifyNdps, getCategory, ITEM_CATEGORIES, type CategoryField } from '../categories';
import { CameraCaptureModal } from './CameraCaptureModal';
import {
  ACTS, searchLegalSections, lsKey, lsDisplay,
  type LegalSection,
} from '../legalActs';

// One picked section in the multi-select chip list.
interface PickedLegalSection {
  actCode: string;
  sectionNo: string;
  title: string;
}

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
  catValues: Record<string, string>;
  seizingOfficer: string;
  quantity: string;
  placeOfSeizure: string;
  physicalStorage: string;
  remarks: string;
  photo: PendingFile | null;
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
  return user?.name || user?.rank || 'SI (on duty)';
}

export function RegisterCaseModal({ open, racks, user, onClose, onCreated, asPage = false }: Props) {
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
  const [firDate, setFirDate] = useState(today);
  // DD-specific
  const [ddDate, setDdDate] = useState(today);
  const [natureOfDd, setNatureOfDd] = useState('');
  const [nameOfDeceased, setNameOfDeceased] = useState('');
  const [reportingPerson, setReportingPerson] = useState('');
  // Actual seizure details — the DD under which the property was ACTUALLY seized
  const [actualSeizureDdNo, setActualSeizureDdNo] = useState('');
  const [actualSeizureDate, setActualSeizureDate] = useState('');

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
  const [receivedBy, setReceivedBy] = useState('');
  // Seizing Officer is a common receipt value (same for all items), so it
  // lives at the form level — NOT on items[0], which is empty at step 1.
  const [seizingOfficer, setSeizingOfficer] = useState('');

  // ---------- multi-item list ----------
  const [items, setItems] = useState<DraftItem[]>([]);
  const [itemsCollapsed, setItemsCollapsed] = useState(false);

  // In-app camera modal state (live getUserMedia capture). keyed by item localId.
  const [camOpen, setCamOpen] = useState(false);
  const [camItemId, setCamItemId] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  // Category-of-Item master is now DB-backed and admin-editable, so we load
  // it from the API (not the static categories.ts file).  Edits made in
  // System Settings -> Item Type Fields show up here on the next open.
  const [categories, setCategories] = useState<CategoryOfItem[] | null>(null);

  useEffect(() => {
    if (!open && !asPage) return;
    setMsg(null); setErrors([]); setStep(1); setFirExists(null); setFirLoaded(false);
    api.itemCategories().then(setCategories).catch(() => setCategories([]));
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
    setFirDate(today); setDdDate(today); setNatureOfDd(''); setNameOfDeceased(''); setReportingPerson('');
    setActualSeizureDdNo(''); setActualSeizureDate('');
    setFirHits([]); setFirOpen(false); setFirActive(-1);
    setLegalAct(''); setLegalQuery(''); setLegalSections([]);
    setReceivedBy('');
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
     api.searchFirMaster(q, 12, user?.station || '')
       .then(rows => { if (!cancelled) { setFirHits(rows); setFirActive(rows.length ? 0 : -1); } })
       .catch(() => { if (!cancelled) setFirHits([]); })
       .finally(() => { if (!cancelled) setFirLoading(false); });
   }, 220);
   return () => { cancelled = true; clearTimeout(timer); };
 }, [firNo, firOpen]);

 useEffect(() => {
   if (!firOpen) return;
   function onDocClick(e: MouseEvent) {
     if (firBoxRef.current && !firBoxRef.current.contains(e.target as Node)) setFirOpen(false);
   }
   document.addEventListener('mousedown', onDocClick);
   return () => document.removeEventListener('mousedown', onDocClick);
 }, [firOpen]);

 // Single-select a FIR/DD candidate: prefill the wizard exactly like the
 // old lookup did, then close the typeahead.
 // A candidate may come from the CMS register (source 'CMS'); then the exact
 // CMS number, police station and U/S are kept in `cmsPick` and written to
 // fir_master when the registration is submitted.
 async function selectFir(fir: FirMaster) {
   const isCms = fir.source === 'CMS';
   setFirNo(fir.firNo);
   setFirOpen(false);
   setFirHits([]);
   setFirLoading(false);
   setCmsPick(isCms ? fir : null);
   setFirChecking(true); setMsg(null); setFirExists(null);
   try {
     const m = await api.firMaster(fir.firNo);
     setFirExists(true); setFirLoaded(true);
     setRecordType(m.recordType || fir.recordType || recordType);
     setFirDate(m.firDate || today);
     setDdDate(m.ddDate || today); setNatureOfDd(m.natureOfDd || '');
     setNameOfDeceased(m.nameOfDeceased || ''); setReportingPerson(m.reportingPerson || '');
     setActualSeizureDdNo(m.actualSeizureDdNo || ''); setActualSeizureDate(m.actualSeizureDate || '');
     if (!receivedBy.trim()) setReceivedBy(defaultIo(user));
     if (!seizingOfficer.trim()) setSeizingOfficer(defaultIo(user));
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
      setFirDate(fir.firDate || today);
      setDdDate(fir.ddDate || today); setNatureOfDd(fir.natureOfDd || '');
      setNameOfDeceased(fir.nameOfDeceased || ''); setReportingPerson(fir.reportingPerson || '');
      setActualSeizureDdNo(fir.actualSeizureDdNo || ''); setActualSeizureDate(fir.actualSeizureDate || '');
      // The FIR's static details are now loaded — default the Malkhana
      // receipt block (this-registration info) so the user can jump
      // straight to item entry without step 1 blocking on empty required
      // fields.  Received-By defaults to the signed-in Moharrir.
      if (!receivedBy.trim()) setReceivedBy(defaultIo(user));
      if (!seizingOfficer.trim()) setSeizingOfficer(defaultIo(user));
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
    setLegalSections(prev => prev.filter(x => !(x.actCode === act && x.sectionNo === sec)));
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
      catValues: {}, seizingOfficer,
      quantity: '1', placeOfSeizure: '', physicalStorage: '', remarks: '',
      photo: null, sealSealed: 'Yes', sealNo: '', sealBy: '', ndpsOverride: undefined,
    }]);
  }
  function removeItem(localId: string) {
    setItems(prev => prev.filter(it => it.localId !== localId));
  }
  function patchItem(localId: string, patch: Partial<DraftItem>) {
    setItems(prev => prev.map(it => it.localId === localId ? { ...it, ...patch } : it));
  }
  function onPickItemPhoto(localId: string, e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    fileToDataUrl(f).then(d => patchItem(localId, { photo: { file: f, dataUrl: d } }))
      .catch(() => setMsg({ kind: 'error', text: 'Failed to read the photo file.' }))
      .finally(() => { e.target.value = ''; }); // reset so picking the same file again re-triggers onChange
  }
  function renderCatField(localId: string, it: DraftItem, f: CategoryFieldDef) {
    const v = it.catValues[f.key] ?? '';
    const set = (val: string) => patchItem(localId, { catValues: { ...it.catValues, [f.key]: val } });
    if (f.type === 'select') {
      return (<select value={v} onChange={e => set(e.target.value)}><option value="">— select —</option>{(f.options || []).map(o => <option key={o} value={o}>{o}</option>)}</select>);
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
  // All fields are optional — no compulsory inputs (per request). Returning []
  // means nothing blocks submission.
  function validateStep1(): string[] {
    return [];
  }
  function validateStep2(): string[] {
    return [];
  }

  function goNext() {
    const e = validateStep1();
    if (e.length) { setErrors(e); setMsg({ kind: 'error', text: e[0] }); return; }
    setErrors([]); setMsg(null); setStep(2);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const e1 = validateStep1(); const e2 = validateStep2();
    const all = [...e1, ...e2];
    if (all.length) { setErrors(all); setMsg({ kind: 'error', text: all[0] }); setStep(e1.length ? 1 : 2); return; }
    // A CMS-selected entry keeps its own number exactly as CMS recorded it
    // ("FIR/0076/2024", "GD-2026-12-22-020"); never re-prefix it, or the item
    // stops matching the police station's FIR/GD register.
    const fullNo = cmsPick
      ? (firNo.trim() || cmsPick.firNo)
      : (firNo.trim().startsWith(prefix) ? firNo.trim() : `${prefix}${firNo.trim()}`);
    const firStation = (cmsPick && cmsPick.policeStation) ? cmsPick.policeStation : station;
    setBusy(true); setMsg(null); setErrors([]);
    try {
      const res = await api.createCaseBatch({
        firOrDd: fullNo,
        firNo: fullNo,
        recordType,
        policeStation: firStation,         // CMS police station when the FIR came from CMS
        firDate: recordType === 'FIR' ? firDate : null,
        usSections: cmsPick?.usSections || null,   // U/S from the CMS FIR, else entered as before
        io: (cmsPick && cmsPick.io) || defaultIo(user),
        ddDate: recordType === 'DD' ? ddDate : null,
        natureOfDd: recordType === 'DD' ? natureOfDd : null,
        nameOfDeceased: recordType === 'DD' && natureOfDd === 'Unnatural Death' ? nameOfDeceased : null,
        reportingPerson: recordType === 'DD' && (natureOfDd === 'Lost Property' || natureOfDd === 'Other') ? reportingPerson : null,
        actualSeizureDdNo: actualSeizureDdNo.trim() || null,
        actualSeizureDate: actualSeizureDate.trim() || null,
        common: {
          seizedTime: null,
          witness1: null, witness2: null,  // removed from form
          receivedBy, malkhanaLocation: '',
          legalSections: legalSections.map(s => lsKey(s.actCode, s.sectionNo)),
          seizingOfficer: seizingOfficer.trim() ? seizingOfficer : defaultIo(user),
        },
        items: items.map((it, idx) => {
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
          return {
            itemType: (cat?.subTypes && it.subType) ? `${cat.label} — ${it.subType}` : (cat?.label || ''),
            sectionLetter: it.sectionLetter,
            category: it.categoryId,
            subType: it.subType,
            malkhanaSection: it.sectionLetter,
            legalSections: legalSections.map(s => lsKey(s.actCode, s.sectionNo)),
            seizingOfficer: it.seizingOfficer,
            quantity: it.quantity,
            placeOfSeizure: it.placeOfSeizure,
            physicalStorage: it.physicalStorage,
            remarks: it.remarks,
            photo: it.photo?.dataUrl,
            status: 'Seized',
            sealSealed: it.sealSealed,
            sealNo: it.sealNo,
            sealBy: it.sealBy,
            popupFields: itemFields,
          };
        }),
      });
      const ids = res.items.map(i => i.itemId).join(', ');
      setMsg({ kind: 'ok', text: `Registered ${res.items.length} item(s) under ${fullNo}. Sr. No(s): ${ids}. Status: Seized.` });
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
      <button type="button" className="tag-close" onClick={() => { reset(); onClose(); }} aria-label="Close">✕</button>

      <div className="rc-head">
          <h3>Register New Case Property</h3>
          <p className="rc-sub">Step {step} of 2 — {step === 1 ? 'FIR / DD & Receipt' : 'Seized Items'}</p>
        </div>

        {/* ----- stepper ----- */}
        <div className="stepper">
          <div className={`step ${step === 1 ? 'active' : ''} ${step > 1 ? 'done' : ''}`} onClick={() => !busy && setStep(1)}>
            <span className="step-no">1</span> FIR / DD &amp; Receipt
          </div>
          <div className="step-sep" />
          <div
            className={`step ${step === 2 ? 'active clickable' : 'clickable'}`}
            role="button"
            tabIndex={busy ? -1 : 0}
            aria-current={step === 2 ? 'step' : undefined}
            onClick={() => { if (busy) return; if (step === 1) goNext(); else setStep(2); }}
            onKeyDown={e => { if (busy) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (step === 1) goNext(); else setStep(2); } }}
          >
            <span className="step-no">2</span> Seized Items ({items.length})
          </div>
        </div>

        {station && (
          <div className="station-badge">📍 Station: <b>{station}</b> &nbsp;·&nbsp; Moharrir: <b>{user?.name}</b></div>
        )}

        {/* ============ SCROLLABLE BODY ============ */}
        <div className="rc-body">

          {step === 1 && (
            <>
              {/* --- Record group --- */}
              <section className="rc-group">
                <div className="rc-grid">
                  <label>Record Type
                    <div className="rc-radio-row" role="radiogroup" aria-label="Record Type">
                      <label className="rc-radio">
                        <input
                          type="radio"
                          name="recordType"
                          value="FIR"
                          checked={recordType === 'FIR'}
                          onChange={() => { setRecordType('FIR'); setFirExists(null); setFirLoaded(false); setFirOpen(false); setFirHits([]); }}
                        />
                        <span>FIR</span>
                      </label>
                      <label className="rc-radio">
                        <input
                          type="radio"
                          name="recordType"
                          value="DD"
                          checked={recordType === 'DD'}
                          onChange={() => { setRecordType('DD'); setFirExists(null); setFirLoaded(false); setFirOpen(false); setFirHits([]); }}
                        />
                        <span>DD (Daily Diary)</span>
                      </label>
                    </div>
                  </label>

                  <label>{refLabel}
                    <div className="rc-fir-row fir-typeahead" ref={firBoxRef}>
                      <input
                        type="text"
                        inputMode="text"
                        value={firNo}
                        onChange={e => { setFirNo(e.target.value); setCmsPick(null); setFirExists(null); setFirLoaded(false); setFirOpen(true); }}
                        onFocus={() => setFirOpen(true)}
                        onKeyDown={onFirKeyDown}
                        placeholder={recordType === 'DD' ? 'e.g. DD 12/2026' : 'e.g. FIR 245/2026'}
                        autoComplete="off" spellCheck={false}
                        role="combobox" aria-expanded={firOpen} aria-autocomplete="list" aria-controls="fir-hits"
                      />
                      {lookupPill}
                      {firOpen && (
                        <div className="fir-hits" id="fir-hits" role="listbox">
                          {firLoading && firHits.length === 0 && <div className="fir-empty">searching CMS + this register…</div>}
                          {!firLoading && firHits.length === 0 && firNo.trim() &&
                            <div className="fir-empty">No matching FIR/DD for “{firNo.trim()}” — in this malkhana or the CMS register.</div>}
                          {!firLoading && firHits.length === 0 && !firNo.trim() &&
                            <div className="fir-empty">Type a FIR/GD number, or pick from the CMS register…</div>}
                          {firHits.map((h, i) => (
                            <div
                              key={`${h.source || 'M'}-${h.firNo}`}
                              role="option" aria-selected={i === firActive}
                              className={`fir-opt ${i === firActive ? 'active' : ''} ${h.recordType === 'DD' ? 'is-dd' : ''}`}
                              onMouseDown={() => selectFir(h)}
                              onMouseEnter={() => setFirActive(i)}
                            >
                              <span className="fir-opt-no">
                                {h.firNo}
                                {h.source === 'CMS' && <span className="fir-opt-cms" title="Read live from the CMS register">CMS</span>}
                              </span>
                              <span className="fir-opt-meta">
                                {h.recordType === 'DD' ? (h.source === 'CMS' ? 'GD' : 'DD') : 'FIR'}
                                {h.policeStation ? ` · ${h.policeStation}` : ''}
                                {h.firDate || h.ddDate ? ` · ${h.firDate || h.ddDate}` : ''}
                                {h.cmsStatus ? ` · ${h.cmsStatus}` : ''}
                                {h.itemCount != null ? ` · ${h.itemCount} item(s)` : ''}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </label>

                  {recordType === 'FIR' ? (
                    <label>FIR Date
                      <input type="date" value={firDate} max={today} onChange={e => setFirDate(e.target.value)} />
                    </label>
                  ) : (
                    <>
                      <label>DD Date
                        <input type="date" value={ddDate} max={today} onChange={e => setDdDate(e.target.value)} />
                      </label>
                      <label>Nature of DD
                        <select value={natureOfDd} onChange={e => setNatureOfDd(e.target.value)}>
                          <option value="">— select —</option>
                          <option value="Unnatural Death">Unnatural Death</option>
                          <option value="Lost Property">Lost Property</option>
                          <option value="Other">Other</option>
                        </select>
                      </label>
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
                  <label>DD No. (Seizure)
                    <input value={actualSeizureDdNo} onChange={e => setActualSeizureDdNo(e.target.value)} placeholder="e.g. DD 12/2026" />
                  </label>
                  <label>Date
                    <input type="date" value={actualSeizureDate} max={today} onChange={e => setActualSeizureDate(e.target.value)} />
                  </label>
                </div>
              </section>

              {/* --- Legal sections group --- */}
              <section className="rc-group">
                <div className="rc-grid">
                  <label className="full" ref={legalBoxRef}>
                    Section (U/S legal section) — multiple allowed
                    <div className="legal-typeahead">
                      <div className="legal-typeahead-row">
                        <select
                          className="legal-act-pick"
                          value={legalAct}
                          onChange={e => { setLegalAct(e.target.value); setLegalOpen(true); setLegalQuery(''); }}
                          aria-label="Act"
                        >
                          <option value="">All acts</option>
                          {ACTS.map(a => (
                            <option key={a.code} value={a.code}>{a.label} ({a.count})</option>
                          ))}
                        </select>
                        <input
                          className="legal-q"
                          value={legalQuery}
                          placeholder={legalSections.length ? 'Add another section…' : `Type section no. or title, e.g. 101, "murder", "rape" — ${ACTS[0]?.label || ''}, ${ACTS[1]?.label || ''}, ${ACTS[2]?.label || ''}…`}
                          onChange={e => { setLegalQuery(e.target.value); setLegalOpen(true); }}
                          onFocus={() => setLegalOpen(true)}
                          onKeyDown={onLegalKeyDown}
                          autoComplete="off" spellCheck={false}
                          role="combobox" aria-expanded={legalOpen} aria-autocomplete="list" aria-controls="legal-hits"
                        />
                      </div>
                      {legalOpen && (
                        <div className="legal-hits" id="legal-hits" role="listbox">
                          {legalHits.length === 0 && (
                            <div className="legal-empty">
                              No match for “{legalQuery || '…'}”{legalAct ? ` in ${legalAct}` : ''}.
                            </div>
                          )}
                          {legalHits.map((s, i) => {
                            const picked = legalSections.some(x => x.actCode === s.actCode && x.sectionNo === s.sectionNo);
                            return (
                              <div key={`${s.actCode}:${s.sectionNo}`} role="option" aria-selected={i === legalActive}
                                className={`legal-hit${i === legalActive ? ' active' : ''}${picked ? ' picked' : ''}`}
                                onMouseDown={(e) => { e.preventDefault(); if (!picked) addLegal(s); }}
                                onMouseEnter={() => setLegalActive(i)} title={s.title}>
                                <span className="legal-no">{s.actCode}&nbsp;{s.sectionNo}</span>
                                <span className="legal-title">{s.title}</span>
                                {s.category && <span className="legal-cat">{s.category}</span>}
                                {picked && <span className="legal-tick">✓</span>}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    {legalSections.length > 0 && (
                      <div className="legal-chips">
                        {legalSections.map(s => (
                          <span key={lsKey(s.actCode, s.sectionNo)} className="legal-chip">
                            <b>{s.actCode} {s.sectionNo}</b> — {s.title}
                            <button type="button" className="legal-chip-x" onClick={() => removeLegal(s.actCode, s.sectionNo)} aria-label={`Remove ${s.actCode} ${s.sectionNo}`}>×</button>
                          </span>
                        ))}
                      </div>
                    )}
                  </label>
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
                <div className="rc-empty">
                  <div className="rc-empty-ic">📦</div>
                  <p>No items yet — click <b>“+ Add Item”</b> to add each seized article.</p>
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
                          <select value={it.categoryId} onChange={e => {
                            const c = getCat(categories, e.target.value);
                            patchItem(it.localId, { categoryId: e.target.value, subType: '', sectionLetter: c?.sectionLetter || it.sectionLetter, catValues: {} });
                          }} >
                            <option value="">— select category —</option>
                            {categories?.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
                          </select>
                        </label>
                        <label>Location
                          <select value={it.sectionLetter} onChange={e => patchItem(it.localId, { sectionLetter: e.target.value })}>
                            <option value="">— select location —</option>
                            {racks.map(r => <option key={r.letter} value={r.letter}>Part {r.letter} — {r.name}</option>)}
                          </select>
                        </label>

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

                        {!isMinimal && !cashNoType && !liquorNoType && cat?.subTypes && cat.subTypeControl === 'radio' ? (
                          <div className={`rc-radio req${cat?.id === 'arms' ? ' inline' : ''}${it.subType ? ' filled' : ''}`}>
                            <span className="rc-field-label">{cat.subTypeLabel || 'Type'}</span>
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
                        ) : !isMinimal && !cashNoType && !liquorNoType && cat?.subTypes && (
                          <label>{cat.subTypeLabel || 'Type'}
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

                        <label className="full">Item Description (detailed — brand, colour, size, marks) <span className="opt-tag">(optional)</span>
                          <textarea value={it.remarks} onChange={e => patchItem(it.localId, { remarks: e.target.value })} placeholder="Detailed description" />
                        </label>
                        <label className="full">Photo of the seized object <span className="opt-tag">(optional)</span>
                          <div className="file-field">
                            {!it.photo && (
                              <button
                                type="button"
                                className="btn small camera-btn"
                                onClick={() => { setCamItemId(it.localId); setCamOpen(true); }}
                                disabled={busy}
                                title="Open camera"
                              >📷 Camera</button>
                            )}
                            <input
                              type="file"
                              accept="image/*"
                              capture="environment"
                              onChange={e => onPickItemPhoto(it.localId, e)}
                              disabled={busy}
                            />
                            {it.photo && (
                              <>
                                <img className="file-thumb" src={it.photo.dataUrl} alt="preview" />
                                <span className="file-info"><b>{it.photo.file.name}</b></span>
                                <button
                                  type="button"
                                  className="btn small camera-btn"
                                  onClick={() => { setCamItemId(it.localId); setCamOpen(true); }}
                                  disabled={busy}
                                >📷 Retake</button>
                                <button
                                  type="button"
                                  className="file-remove"
                                  onClick={() => patchItem(it.localId, { photo: null })}
                                  disabled={busy}
                                >Remove</button>
                              </>
                            )}
                          </div>
                        </label>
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
              <button type="button" className="btn ghost" onClick={() => { reset(); onClose(); }} disabled={busy}>Cancel</button>
              <button type="button" className="btn" onClick={goNext} disabled={busy}>Next: Add Items →</button>
            </>
          ) : (
            <>
              <button type="button" className="btn ghost" onClick={() => setStep(1)} disabled={busy}>← Back</button>
              <button type="submit" className="btn" disabled={busy || items.length === 0}>
                {busy ? 'Saving…' : `Register ${items.length || ''} Item(s) & Generate Tags`}
              </button>
            </>
          )}
        </div>
      </form>
      <CameraCaptureModal
        open={camOpen}
        title="Capture Photo of Seized Object"
        onCapture={(dataUrl, file) => { if (camItemId) patchItem(camItemId, { photo: { file, dataUrl } }); }}
        onClose={() => { setCamOpen(false); setCamItemId(null); }}
      />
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
