import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { CameraCaptureModal } from './CameraCaptureModal';
import { SearchableSelect } from './SearchableSelect';
import type { CaseRow, CaseStatus, MovementLogRow, MovementType } from '../types';

// Custom theme-matched dropdown with Deep Olive hover that ALWAYS shows
// every option on click (even after a value is already selected).
function OliveSelect({
  value,
  options,
  placeholder,
  disabled,
  onChange,
}: {
  value: string;
  options: string[];
  placeholder: string;
  disabled?: boolean;
  onChange: (val: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const list = value && !options.includes(value) ? [value, ...options] : options;

  return (
    <div className={`olive-sel${open ? ' open' : ''}`} ref={wrapRef}>
      <button
        type="button"
        className={`olive-sel-trigger${value ? '' : ' is-ph'}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => !disabled && setOpen(o => !o)}
      >
        <span className="olive-sel-val">{value || placeholder}</span>
        <svg className="olive-sel-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {open && (
        <div className="olive-sel-menu" role="listbox">
          <button
            type="button"
            role="option"
            aria-selected={value === ''}
            className={`olive-sel-opt${value === '' ? ' is-selected' : ''}`}
            onClick={() => { onChange(''); setOpen(false); }}
          >
            {placeholder}
          </button>
          {list.map((opt, i) => (
            <button
              key={`${opt}-${i}`}
              type="button"
              role="option"
              aria-selected={value === opt}
              className={`olive-sel-opt${value === opt ? ' is-selected' : ''}`}
              onClick={() => { onChange(opt); setOpen(false); }}
            >
              {opt}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// MovementForm — ONE shared movement form used by every surface in the app:
//   • ScanModal (after a successful QR / tag scan)
//   • CasePropertyDetail "Log New Movement"
//   • ChangeStatusModal (status change + movement in one go)
//
// Layout (identical everywhere):
//   FROM (auto = previous location, read-only)
//   MOVE TO STATUS   (Movement Types vocab — drives to-location + purpose)
//   TO LOCATION      (auto-filled from the status's defaultLocation)
//   MOVED BY
//   PURPOSE OF MOVEMENT (auto-filled from the status's defaultPurpose)
//   ATTACH DOCUMENT  (camera capture + device file picker -> /api/upload)
//
// Props:
//   caseRow        — the case being moved (current status + last location)
//   fromLocation   — the previous location (auto).  Falls back to the case's
//                    last movement toLocation, else '—'.
//   onSubmit(data) — called with the assembled movement payload.
//   submitLabel    — label for the primary button (e.g. "Record movement",
//                    "Record movement & change status").
//   requireStatus  — when true the status select is required (ChangeStatus).
//   busy           — disables inputs while a request is in flight.
//   onCancel       — close handler.
//   initialStatus  — pre-select a status (ChangeStatus forward default).
// ============================================================================

export interface MovementFormData {
  fromLocation: string;
  toStatus: string;        // selected Movement Type name ('' = none / Transfer)
  toLocation: string;
  movedBy: string;
  purpose: string;
  docRef: string;          // uploaded file URL OR typed reference
  attachedName?: string;
}

interface Props {
  caseRow: CaseRow | null;
  fromLocation: string;            // auto previous location
  submitLabel?: string;
  requireStatus?: boolean;
  busy?: boolean;
  onCancel?: () => void;
  onSubmit: (data: MovementFormData) => void | Promise<void>;
  initialStatus?: string;
  initialToLocation?: string;
  initialPurpose?: string;
}

// Forward ordering shown when no server vocab is available (offline-safe).
const FALLBACK_STATUSES: CaseStatus[] = [
  'Seized', 'In Malkhana', 'With FSL', 'Expert Opinion Pending', 'In Court', 'Disposed',
];

function readFileAsDataUrl(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error || new Error('Could not read file'));
    r.readAsDataURL(f);
  });
}

const OTHER_STATION_VAL = '__OTHER__';

export function MovementForm(props: Props) {
  const {
    caseRow, fromLocation, submitLabel = 'Record movement',
    requireStatus = false, busy = false, onCancel, onSubmit,
    initialStatus, initialToLocation, initialPurpose,
  } = props;

  const [types, setTypes] = useState<MovementType[]>([]);
  const [typeStatuses, setTypeStatuses] = useState<string[]>([]);
  const [locSuggestions, setLocSuggestions] = useState<string[]>([]);
  const [hrmsStations, setHrmsStations] = useState<string[]>([]);
  const [stationPick, setStationPick] = useState<string>('');
  const [otherStation, setOtherStation] = useState<string>('');

  const [toStatus, setToStatus]           = useState<string>(initialStatus || '');
  const [toLocation, setToLocation]       = useState<string>(initialToLocation || '');
  const [movedBy, setMovedBy]             = useState<string>('');
  const [purpose, setPurpose]             = useState<string>(initialPurpose || '');
  const [docRef, setDocRef]               = useState<string>('');
  const [attached, setAttached]           = useState<{ name: string; url: string } | null>(null);
  const [uploading, setUploading]         = useState(false);
  const [uploadErr, setUploadErr]         = useState<string | null>(null);
  const [cameraOpen, setCameraOpen]       = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Load the Movement Types vocabulary once.  This is the single source of
  // truth for the status dropdown, the To-location suggestions, and the
  // auto-fill of to-location + purpose per status (per your spec: link the
  // movement types to the movement form everywhere).
  useEffect(() => {
    let alive = true;
    (async () => {
      let list: MovementType[] = [];
      try { list = await api.movementTypes('all'); } catch { list = []; }
      if (!alive) return;
      setTypes(list);
      const names = list.map(t => t.name);
      setTypeStatuses(names.length ? names : FALLBACK_STATUSES as string[]);
      const locs = Array.from(new Set(list.map(t => (t.defaultLocation || '').trim()).filter(Boolean)));
      setLocSuggestions(locs);
    })();
    return () => { alive = false; };
  }, []);

  // Load HRMS police station names for Transfer destination dropdown.
  useEffect(() => {
    let alive = true;
    api.hrmsStations()
      .then(list => {
        if (!alive) return;
        setHrmsStations(Array.isArray(list) ? list : []);
      })
      .catch(() => { if (alive) setHrmsStations([]); });
    return () => { alive = false; };
  }, []);

  // Sync Transfer dropdown state if editing an existing Transfer location.
  useEffect(() => {
    if (toStatus !== 'Transfer') return;
    const cur = (toLocation || '').trim();
    if (!cur) return;
    if (hrmsStations.includes(cur)) {
      setStationPick(cur);
      setOtherStation('');
    } else if (!stationPick) {
      setStationPick(OTHER_STATION_VAL);
      setOtherStation(cur);
    }
  }, [toStatus, hrmsStations]); // eslint-disable-line react-hooks/exhaustive-deps

  // When the selected status changes, auto-fill To location + Purpose from
  // the Movement Type's defaults (unless the user already overrode them).
  function applyStatusDefaults(name: string) {
    setToStatus(name);
    if (name) {
      const t = types.find(x => x.name === name);
      if (t) {
        if (t.defaultLocation) setToLocation(t.defaultLocation);
        if (t.defaultPurpose) setPurpose(t.defaultPurpose);
      }
    }
  }

  async function onPickFile(file: File | undefined) {
    if (!file) return;
    setUploadErr(null); setUploading(true);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const res = await api.upload(file.name, dataUrl);
      const url = res.url || (res as any).filename;
      if (!url) throw new Error('upload returned no URL');
      setAttached({ name: file.name, url });
      setDocRef(url);
    } catch (err) {
      setUploadErr((err as Error).message || 'Upload failed');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (String(caseRow?.status || '').trim().toLowerCase() === 'disposed') return;
    if (requireStatus && !toStatus) return;
    if (isSameStatus || isSameLocation) return;
    const finalLocation = toStatus === 'Transfer'
      ? (stationPick === OTHER_STATION_VAL ? otherStation.trim() : stationPick.trim())
      : (toLocation || '');
    if (toStatus === 'Transfer' && !finalLocation) return;
    onSubmit({
      fromLocation,
      toStatus,
      toLocation: finalLocation,
      movedBy: movedBy.trim(),
      purpose: purpose || '',
      docRef: attached?.url || docRef,
      attachedName: attached?.name,
    });
  }

  const curStatus = (caseRow?.status || '').trim();
  const isDisposed = curStatus.toLowerCase() === 'disposed';
  const normFrom = (fromLocation || '').trim().toLowerCase();
  const anyRow = caseRow as any;
  const hasOtherMalkhanaMeta =
    /other\s*malkhana|dusra\s*malkhana/i.test(String(caseRow?.sectionName || '')) ||
    (Array.isArray(anyRow?.fields) && anyRow.fields.some((f: any) =>
      (f?.key === 'other_malkhana_station' || f?.key === 'other_malkhana_fir') && String(f?.value || '').trim() !== ''
    ));
  // If the item is currently stored in another station's malkhana and has not yet
  // been received back into this station's malkhana, only allow moving to "In Malkhana".
  const isCurrentlyInOtherMalkhana = Boolean(
    hasOtherMalkhanaMeta &&
    !isDisposed &&
    (normFrom === '' || normFrom === '—' || /other\s*malkhana|dusra\s*malkhana/i.test(normFrom))
  );
  const effectiveTo = (toStatus === 'Transfer'
    ? (stationPick === OTHER_STATION_VAL ? otherStation.trim() : stationPick.trim())
    : toLocation).trim();
  const isSameStatus = Boolean(
    !isCurrentlyInOtherMalkhana && curStatus && toStatus && toStatus.trim().toLowerCase() === curStatus.toLowerCase()
  );
  const isSameLocation = Boolean(
    normFrom && normFrom !== '—' && effectiveTo && effectiveTo.toLowerCase() === normFrom
  );
  const selectableStatuses = isCurrentlyInOtherMalkhana
    ? ['In Malkhana']
    : curStatus
      ? typeStatuses.filter(s => s.trim().toLowerCase() !== curStatus.toLowerCase())
      : typeStatuses;

  return (
    <form onSubmit={handleSubmit} className="mv-form-v2">
      <div className="form-grid">
        {isDisposed && (
          <div className="full" style={{ gridColumn: '1 / -1', width: '100%' }}>
            <div
              className="form-msg show error"
              style={{ margin: 0, width: '100%', boxSizing: 'border-box', display: 'block' }}
            >
              🔒 This item is already <b>Disposed</b> — no further movements are allowed.
            </div>
          </div>
        )}
        {isCurrentlyInOtherMalkhana && (
          <div className="full" style={{ gridColumn: '1 / -1', width: '100%' }}>
            <div
              className="form-msg show"
              style={{
                margin: 0, width: '100%', boxSizing: 'border-box', display: 'block',
                background: '#fff4df', color: '#7a4604', border: '1px solid #e7c896',
              }}
            >
              Item is currently in <b>Other Malkhana</b> — receive it into your Malkhana (<b>In Malkhana</b>) first before logging other movements.
            </div>
          </div>
        )}
        {/* FROM — auto previous location (read-only) with current status badge */}
        <label className="full">
          From (previous location)
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              background: '#f3f1ea',
              border: '1px solid #ddd4be',
              borderRadius: 8,
              padding: '8px 12px',
              fontSize: 13,
              fontWeight: 700,
              color: '#0a2540',
            }}
          >
            <span>{fromLocation || '—'}</span>
            {curStatus && (
              <span
                style={{
                  fontSize: 10.5,
                  fontWeight: 800,
                  background: '#e0f2fe',
                  color: '#0369a1',
                  border: '1px solid #bae6fd',
                  borderRadius: 999,
                  padding: '2px 9px',
                  whiteSpace: 'nowrap',
                }}
              >
                Current: {curStatus}
              </span>
            )}
          </div>
        </label>

        {/* MOVE TO STATUS — themed OliveSelect showing ALL selectable options on click */}
        <label className="full">
          Move to status
          <OliveSelect
            value={toStatus}
            options={selectableStatuses}
            placeholder="Select status"
            disabled={busy || isDisposed}
            onChange={applyStatusDefaults}
          />
        </label>

        {/* FROM — auto previous location (read-only) */}
        <label>
          From
          <div className="mv-from-wrap">
            <input value={fromLocation || '—'} readOnly disabled />
            <svg className="mv-from-lock" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
          </div>
        </label>

        {/* TO LOCATION — selectable HRMS police station dropdown (word-prefix searchable) when Transfer */}
        {toStatus === 'Transfer' ? (
          <>
            <label>
              Destination Police Station
              <SearchableSelect
                value={stationPick}
                onChange={val => {
                  setStationPick(val);
                  if (val === OTHER_STATION_VAL) {
                    setToLocation(otherStation.trim());
                  } else {
                    setOtherStation('');
                    setToLocation(val);
                  }
                }}
                options={hrmsStations.map(st => ({ value: st, label: st }))}
                placeholder="— select police station —"
                allowOther
                otherValue={OTHER_STATION_VAL}
                otherLabel="Other (Type manually…)"
                required
                disabled={busy}
              />
            </label>
            {stationPick === OTHER_STATION_VAL && (
              <div className="full other-station-box">
                <label style={{ margin: 0 }}>
                  Enter Other Police Station / Malkhana Name *
                  <input
                    value={otherStation}
                    onChange={e => {
                      setOtherStation(e.target.value);
                      setToLocation(e.target.value);
                    }}
                    placeholder="e.g. PS Sector-5, Panchkula / Crime Branch Karnal"
                    required
                    disabled={busy}
                    autoFocus
                  />
                </label>
              </div>
            )}
          </>
        ) : (
          <label>
            To location
            <OliveSelect
              value={toLocation}
              options={locSuggestions}
              placeholder="Select destination"
              disabled={busy || isDisposed}
              onChange={setToLocation}
            />
          </label>
        )}

        {(isSameStatus || isSameLocation) && (
          <div className="full" style={{ gridColumn: '1 / -1', width: '100%' }}>
            <div
              className="form-msg show error"
              style={{ margin: 0, width: '100%', boxSizing: 'border-box', display: 'block' }}
            >
              {isSameStatus
                ? `Cannot move to "${curStatus}" — item is already in that status.`
                : `Destination ("${effectiveTo}") cannot be the same as previous location ("${fromLocation}").`}
            </div>
          </div>
        )}

        {/* MOVED BY */}
        <label className="full">
          Moved by
          <input value={movedBy} onChange={e => setMovedBy(e.target.value)}
            placeholder="Officer name" disabled={busy} />
        </label>

        {/* PURPOSE */}
        <label className="full">
          Purpose of movement
          <input value={purpose} onChange={e => setPurpose(e.target.value)}
            placeholder="e.g. For forensic analysis" disabled={busy} />
        </label>

        {/* ATTACH DOCUMENT — equal 50/50 Deep Olive buttons with crisp white SVG icons */}
        <label className="full">
          Attach document
          <div className="mv-attach-grid">
            <button type="button" className="mv-attach-btn"
              onClick={() => setCameraOpen(true)}
              disabled={uploading || busy || isDisposed}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                <circle cx="12" cy="13" r="3" />
              </svg>
              <span>Camera</span>
            </button>
            <button type="button" className="mv-attach-btn"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading || busy || isDisposed}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
              <span>From device</span>
            </button>
            <input ref={fileInputRef} type="file"
              accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx,.txt,.csv,.zip"
              style={{ display: 'none' }}
              onChange={e => onPickFile(e.target.files?.[0])} disabled={uploading || busy} />
            {uploading && <span className="attach-busy">Uploading…</span>}
          </div>
          {uploadErr && <div className="form-msg show error" style={{ marginTop: 8 }}>{uploadErr}</div>}
          {attached && (
            <span className="attach-chip">
              <a href={attached.url} target="_blank" rel="noreferrer">{attached.name}</a>
              <span className="x" title="Remove" onClick={() => { setAttached(null); setDocRef(''); }}>×</span>
            </span>
          )}
          {!attached && (
            <input value={docRef} onChange={e => setDocRef(e.target.value)}
              placeholder="or type a document ref (e.g. FSL-FWD-2026-114)"
              style={{ marginTop: 10 }} disabled={busy} />
          )}
        </label>
      </div>

      <div className="form-actions">
        {onCancel && (
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>Cancel</button>
        )}
        <button type="submit" className="btn" disabled={busy || isDisposed || isSameStatus || isSameLocation || (requireStatus && !toStatus)}>
          {busy ? 'Recording…' : submitLabel}
        </button>
      </div>
      <CameraCaptureModal
        open={cameraOpen}
        title="Capture Document / Photo"
        onCapture={(_dataUrl, file) => {
          setCameraOpen(false);
          void onPickFile(file);
        }}
        onClose={() => setCameraOpen(false)}
      />
    </form>
  );
}

export default MovementForm;
