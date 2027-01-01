import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { CameraCaptureModal } from './CameraCaptureModal';
import { SearchableSelect } from './SearchableSelect';
import type { CaseRow, CaseStatus, MovementLogRow, MovementType } from '../types';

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
  const effectiveTo = (toStatus === 'Transfer'
    ? (stationPick === OTHER_STATION_VAL ? otherStation.trim() : stationPick.trim())
    : toLocation).trim();
  const isSameStatus = Boolean(curStatus && toStatus && toStatus.trim().toLowerCase() === curStatus.toLowerCase());
  const isSameLocation = Boolean(
    normFrom && normFrom !== '—' && effectiveTo && effectiveTo.toLowerCase() === normFrom
  );
  const selectableStatuses = curStatus
    ? typeStatuses.filter(s => s.trim().toLowerCase() !== curStatus.toLowerCase())
    : typeStatuses;

  return (
    <form onSubmit={handleSubmit}>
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

        {/* MOVE TO STATUS — Movement Types vocabulary (current status excluded) */}
        <label className="full">
          Move to status
          <SearchableSelect
            value={toStatus}
            onChange={applyStatusDefaults}
            options={selectableStatuses.map(s => ({ value: s, label: s }))}
            placeholder="— pick a status / movement type —"
            required={requireStatus}
            disabled={busy}
          />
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
            <input
              list="mv-loc-suggestions"
              value={toLocation}
              onChange={e => setToLocation(e.target.value)}
              placeholder="Destination (from Manage Movements)"
              required
              disabled={busy}
              style={isSameLocation ? { borderColor: '#b91c1c', background: '#fef2f2' } : undefined}
            />
            <datalist id="mv-loc-suggestions">
              {locSuggestions.map((l, i) => <option key={i} value={l} />)}
            </datalist>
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
        <label>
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

        {/* ATTACH DOCUMENT — camera + device picker */}
        <label className="full">
          Attach document
          <div className="attach-row" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn ghost small"
              onClick={() => setCameraOpen(true)}
              disabled={uploading || busy}>📷 Camera</button>
            <button type="button" className="btn ghost small"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading || busy}>📎 From device</button>
            <input ref={fileInputRef} type="file"
              accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx,.txt,.csv,.zip"
              style={{ display: 'none' }}
              onChange={e => onPickFile(e.target.files?.[0])} disabled={uploading || busy} />
            {uploading && <span className="attach-busy">Uploading…</span>}
          </div>
          {uploadErr && <div className="form-msg show error" style={{ marginTop: 8 }}>{uploadErr}</div>}
          {attached && (
            <span className="attach-chip">
              📎 <a href={attached.url} target="_blank" rel="noreferrer">{attached.name}</a>
              <span className="x" title="Remove" onClick={() => { setAttached(null); setDocRef(''); }}>✕</span>
            </span>
          )}
          {!attached && (
            <input value={docRef} onChange={e => setDocRef(e.target.value)}
              placeholder="or type a document ref (e.g. FSL-FWD-2026-114)"
              style={{ marginTop: 8 }} disabled={busy} />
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
        title="Capture Movement Document"
        onClose={() => setCameraOpen(false)}
        onCapture={(_dataUrl, file) => { onPickFile(file); }}
      />
    </form>
  );
}

export default MovementForm;
