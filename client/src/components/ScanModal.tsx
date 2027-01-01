import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Html5Qrcode } from 'html5-qrcode';
import { api, ApiError } from '../api';
import type { CaseRow, MovementLogRow } from '../types';
import { MovementForm, type MovementFormData } from './MovementForm';

function getDisplayQuantity(c: CaseRow): string {
  const f = ((c as any).fields || {}) as Record<string, any>;
  for (const k of ['quantity_seized', 'net_weight', 'gross_weight', 'weight', 'quantity', 'qty', 'volume']) {
    const v = f[k];
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  const q = (c as any).quantity;
  if (q != null && String(q).trim() !== '') return String(q).trim();
  return '—';
}

// Allowed status names (mirrors server STATUSES) — used to decide whether a
// selected Movement Type is also a valid case status to record.
const STATUSES_SET = new Set<string>([
  'Seized', 'Expert Opinion Pending', 'In Malkhana',
  'With FSL', 'In Court', 'Disposed', 'Transfer',
]);

interface Props {
  open: boolean;
  onClose: () => void;
  onSuccess: (c: CaseRow, recorded: boolean) => void;
}

// Parse a QR payload (the same one /api/cases/:id/qr encodes).
//   - JSON { v:2, enc:'aes-256-gcm', iv, tag, ct }  →  ENCRYPTED tag.
//     We must NOT try to read an `id` out of it — there isn't one.  We
//     pass the whole blob straight to /api/scan, which is the only place
//     that can decrypt it (backend holds QR_SECRET).  Parse it as an
//     encrypted payload and return id='' so onScanSuccess ships the raw
//     blob to the server rather than failing with "no case id".
//   - JSON { v:1, id, item, ... }  →  legacy plaintext tag (pre-encryption).
//   - Bare FIR/DD number           →  returns it as-is (manual entry).
function parsePayload(raw: string): { id: string; itemId: string; encrypted: boolean } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { id: '', itemId: '', encrypted: false };
  if (trimmed.startsWith('{')) {
    try {
      const j = JSON.parse(trimmed);
      if (j && j.enc === 'aes-256-gcm') {
        // Encrypted tag: nothing to read client-side; server decrypts.
        return { id: '', itemId: '', encrypted: true };
      }
      return { id: j.id || '', itemId: j.item || '', encrypted: false };
    } catch { /* fall through */ }
  }
  return { id: trimmed, itemId: '', encrypted: false };
}

export function ScanModal({ open, onClose, onSuccess }: Props) {
  const navigate = useNavigate();
  const [phase, setPhase]       = useState<'idle' | 'scanning' | 'confirm' | 'manual'>('idle');
  const [showMoveForm, setShowMoveForm] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  // Cameras are still enumerated (so we can detect "no camera detected"
  // and disable the Start button), but the user no longer picks from a
  // dropdown — Start camera always opens the rear (environment) lens.
  const [hasCamera, setHasCamera] = useState(false);
  const [scanner, setScanner]     = useState<Html5Qrcode | null>(null);
  const scannerRef                = useRef<Html5Qrcode | null>(null);
  const firstCameraIdRef          = useRef<string | null>(null);

  // Matched case (set after a successful scan) + optional movement form
  const [matched, setMatched] = useState<CaseRow | null>(null);
  const [movement, setMovement] = useState<MovementLogRow | null>(null);
  // Previous (FROM) location for the movement form — auto from last movement.
  const [fromLocation, setFromLocation] = useState('—');
  // Disambiguation candidates returned by the server when a bare query
  // (e.g. "125") matches more than one case.  Rendered as clickable chips.
  const [suggestions, setSuggestions] = useState<string[]>([]);

  // Manual fallback input
  const [manualPayload, setManualPayload] = useState('');

  // Movement-log post
  const [busy, setBusy] = useState(false);
  const [msg, setMsg]   = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const containerId = 'mm-qr-scanner-region';
  const containerRef = useRef<HTMLDivElement>(null);

  // Camera enumeration on open
  useEffect(() => {
    if (!open) return;
    setScanError(null);
    setPhase('idle');
    setMatched(null); setMovement(null); setMsg(null); setShowMoveForm(false);
    setManualPayload('');

    Html5Qrcode.getCameras()
      .then(list => {
        if (list.length === 0) {
          setHasCamera(false);
          setScanError('No camera detected on this device. Use the manual tag-ID entry below.');
          return;
        }
        // At least one camera is present.  We no longer ask the user to
        // pick one — Start camera always opens the REAR lens via
        // facingMode:'environment' (set in startScanner).  This is what
        // you want for scanning a physical QR tag; the front camera used
        // to open by mistake on phones that enumerated it first.
        firstCameraIdRef.current = list[0]?.id || null;
        setHasCamera(true);
      })
      .catch(e => {
        setHasCamera(false);
        setScanError(`Camera unavailable: ${e?.message || e}. Use the manual entry below.`);
      });
  }, [open]);

  // Cleanup: stop the scanner whenever the modal closes or scanner swaps
  useEffect(() => {
    return () => { stopScanner(); };
  }, []);

  async function startScanner(cameraId: string | null) {
    setScanError(null);
    try {
      // The scanner div only mounts when phase === 'scanning', so we have
      // to flip the phase first, wait for React to commit the DOM, and
      // only THEN construct Html5Qrcode — its constructor looks up the
      // element by id synchronously and throws if it isn't there yet.
      setPhase('scanning');
      // Two rAFs: one for the React state update, one for the layout commit.
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const s = new Html5Qrcode(containerId);
      scannerRef.current = s;
      setScanner(s);
      // Scan the FULL camera frame (omitting `qrbox`) so dense ~224-char
      // encrypted QR codes decode reliably on PC/laptop webcams as well as
      // mobile cameras. Raise fps to 15 and allow mirrored laptop feeds.
      const scanConfig = {
        fps: 15,
        disableFlip: false,
        videoConstraints: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      };
      const attempts: any[] = cameraId
        ? [{ deviceId: { exact: cameraId } }]
        : [
            { facingMode: 'environment' },
            ...(firstCameraIdRef.current ? [{ deviceId: { exact: firstCameraIdRef.current } }] : []),
            { facingMode: 'user' },
          ];
      let started = false;
      let lastErr: any = null;
      for (const camConfig of attempts) {
        try {
          await s.start(camConfig, scanConfig as any, onScanSuccess, _onScanFailure);
          started = true;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!started) throw lastErr || new Error('Could not open any camera');
    } catch (e: any) {
      setScanError(`Failed to start camera: ${e?.message || e}. Try manual entry.`);
      setPhase('idle');
      setScanner(null);
    }
  }

  async function stopScanner() {
    try {
      const live = scannerRef.current || scanner;
      if (live) {
        try { await live.stop(); } catch { /* not running */ }
        try { live.clear(); } catch { /* ignore */ }
      }
      scannerRef.current = null;
      setScanner(null);
    } catch { /* ignore */ }
  }

  async function onScanSuccess(decodedText: string) {
    await stopScanner();
    const { id, itemId, encrypted } = parsePayload(decodedText);
    // Encrypted tags carry no readable id — the server is the only place
    // that can decrypt them, so we forward the raw blob as the payload.
    if (encrypted) {
      await lookupAndPrompt({ payload: decodedText, fallbackId: '', itemId: '' });
      return;
    }
    if (!id) {
      setMsg({ kind: 'error', text: 'QR did not contain a recognisable case id.' });
      setPhase('idle');
      return;
    }
    await lookupAndPrompt({ payload: decodedText, fallbackId: id, itemId });
  }

  // onScanFailure fires on every frame that doesn't decode — keep it silent.
  function _onScanFailure(_msg: string) { /* noop */ }

  async function lookupAndPrompt({ payload, fallbackId, itemId }: { payload: string; fallbackId: string; itemId: string }) {
    setBusy(true); setMsg(null);
    try {
      // The /api/scan endpoint accepts a raw payload (the JSON the QR
      // encodes).  Without a destination it just reports the matched case.
      const r = await api.scan({ payload: payload || fallbackId });
      setMatched(r.case);
      // Fetch the previous (FROM) location from the last movement so the
      // shared MovementForm can show it read-only.
      let from = '—';
      try {
        const mv = await api.movements(r.case.id);
        const mainMoves = Array.isArray(mv) ? mv.filter((m: any) => m.splitId == null) : [];
        if (mainMoves.length) from = mainMoves[mainMoves.length - 1].toLocation || '—';
      } catch { /* leave '—' */ }
      setFromLocation(from);
      setShowMoveForm(false);
      setPhase('confirm');
    } catch (e) {
      const err = e as ApiError;
      const detail = (err.body && err.body.error) || err.message;
      const sug: string[] = (err.body && Array.isArray(err.body.suggestions)) ? err.body.suggestions : [];
      setSuggestions(sug);
      // Stay on the manual-entry screen (don't bounce to idle) and keep the
      // typed value so the user can disambiguate by tapping a suggestion chip
      // rather than retyping the full FIR/DD number.
      setMsg({
        kind: 'error',
        text: `Could not recognise: ${detail}${sug.length ? ' — pick one below:' : ''}`,
      });
    } finally {
      setBusy(false);
    }
  }

  async function submitMovement(data: MovementFormData) {
    if (!matched) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api.scan({
        payload: JSON.stringify({ v: 1, id: matched.id, item: matched.itemId }),
        toLocation: data.toLocation,
        movedBy: data.movedBy,
        purpose: data.purpose,
        docRef: data.docRef,
        setStatus: (data.toStatus && STATUSES_SET.has(data.toStatus as any)) ? (data.toStatus as any) : undefined,
      });
      setMovement(r.movement ?? null);
      setMatched(r.case);
      setMsg({ kind: 'ok', text: r.movement
        ? `Movement recorded: ${r.movement.fromLocation} → ${r.movement.toLocation}`
        : `Item recognised: ${r.case.itemType}` });
      onSuccess(r.case, !!r.movement);
      setTimeout(() => { reset(); onClose(); }, 1500);
    } catch (e: any) {
      const err = e as ApiError;
      setMsg({ kind: 'error', text: (err.body && err.body.error) || err.message });
    } finally {
      setBusy(false);
    }
  }

  function submitManual() {
    if (!manualPayload.trim()) return;
    setBusy(true); setMsg(null);
    const { id, itemId, encrypted } = parsePayload(manualPayload);
    // Encrypted blob pasted manually → forward the raw string to the server.
    if (encrypted) {
      lookupAndPrompt({ payload: manualPayload, fallbackId: '', itemId: '' })
        .finally(() => setBusy(false));
      return;
    }
    lookupAndPrompt({ payload: manualPayload, fallbackId: id, itemId })
      .finally(() => setBusy(false));
  }

  function reset() {
    stopScanner();
    setPhase('idle');
    setShowMoveForm(false);
    setMatched(null); setMovement(null);
    setMsg(null); setScanError(null);
    setManualPayload(''); setSuggestions([]);
  }

  function openFullDetails() {
    if (!matched) return;
    const key = matched.itemId || matched.id;
    reset();
    onClose();
    navigate(`/case-property/${encodeURIComponent(key)}`);
  }

  if (!open) return null;

  return (
    <div className={`overlay${open ? ' open' : ''}`} onClick={e => {
      if (e.target === e.currentTarget && !busy) { reset(); onClose(); }
    }}>
      <div className="form-card" style={{ maxWidth: 540 }}>
        <button type="button" className="tag-close" onClick={() => { reset(); onClose(); }} aria-label="Close">✕</button>
        <h3>Scan QR / Record Movement</h3>
        <div className="sub">
          {phase === 'confirm' && matched
            ? 'Tag verified! View the full case details or log a new movement.'
            : 'Point the camera at the case-property QR tag, or enter the tag id manually below.'}
        </div>

        {phase === 'idle' && (
          <div className="form-grid" style={{ paddingTop: 8 }}>
            {scanError && <div className="form-msg show error full">{scanError}</div>}

            <div className="full" style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn"
                onClick={() => startScanner(null)}
                disabled={!hasCamera}
                style={{ flex: 1 }}
              >▶ Start camera</button>
              <button
                type="button"
                className="btn ghost"
                onClick={() => setPhase('manual')}
                style={{ flex: 1 }}
              >⌨ Enter tag id manually</button>
            </div>
          </div>
        )}

        {phase === 'scanning' && (
          <div>
            <div
              id={containerId}
              ref={containerRef}
              style={{
                width: '100%', minHeight: 280, background: '#000', borderRadius: 6,
                overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            />
            <div className="sub" style={{ marginTop: 8, textAlign: 'center' }}>
              Hold the QR steady in the frame…
            </div>
            <div className="form-actions" style={{ paddingTop: 12 }}>
              <button type="button" className="btn ghost" onClick={async () => { await stopScanner(); setPhase('idle'); }}>
                ◀ Back
              </button>
              <button type="button" className="btn ghost" onClick={() => { stopScanner(); setPhase('manual'); }}>
                Switch to manual
              </button>
            </div>
          </div>
        )}

        {phase === 'manual' && (
          <div className="form-grid" style={{ paddingTop: 8 }}>
            <label className="full">
              Tag id / QR payload
              <input
                value={manualPayload}
                onChange={e => { setManualPayload(e.target.value); setSuggestions([]); }}
                placeholder='e.g. MK-2026-000214  ·  FIR 214/2026  ·  {"v":1,"id":"FIR 214/2026",…}'
                autoFocus
                onKeyDown={e => { if (e.key === 'Enter') submitManual(); }}
              />
            </label>

            {/* Disambiguation chips: when a bare number (e.g. "125") matches
                more than one case, let the user tap the exact one instead of
                retyping "FIR 125" / "DD FIR 125". */}
            {suggestions.length > 0 && (
              <div className="full" style={{ marginTop: 4 }}>
                <div className="sub" style={{ marginBottom: 6 }}>Multiple matches — tap to open:</div>
                <div className="sugg-chips">
                  {suggestions.map(s => (
                    <button
                      key={s}
                      type="button"
                      className="btn ghost small"
                      onClick={() => { setManualPayload(s); setSuggestions([]); submitManual(); }}
                    >{s}</button>
                  ))}
                </div>
              </div>
            )}

            <div className="full" style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn" onClick={submitManual} disabled={busy || !manualPayload.trim()} style={{ flex: 1 }}>
                {busy ? 'Looking up…' : 'Look up'}
              </button>
              <button type="button" className="btn ghost" onClick={() => setPhase('idle')} style={{ flex: 1 }}>
                ◀ Back
              </button>
            </div>
          </div>
        )}

        {phase === 'confirm' && matched && (
          <div>
            {/* Compact Verified Item Card */}
            <div style={{
              background: '#fffdf8',
              border: '1.5px solid #d6c9aa',
              borderRadius: 10,
              padding: 12,
              marginBottom: 12,
            }}>
              <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                {matched.imageUrl && (
                  <img
                    src={matched.imageUrl}
                    alt={matched.itemType}
                    style={{
                      width: 60, height: 60, borderRadius: 8, objectFit: 'cover',
                      border: '1px solid #d6c9aa', flexShrink: 0,
                    }}
                  />
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
                    <span className="case-pill">{matched.itemId}</span>
                    <span style={{
                      fontSize: 10.5, fontWeight: 700, textTransform: 'uppercase',
                      padding: '2px 7px', borderRadius: 999,
                      background: '#e7f6ee', color: '#18794e', border: '1px solid #86efac',
                    }}>
                      {matched.status}
                    </span>
                  </div>
                  <div style={{ fontSize: 14.5, fontWeight: 700, color: '#0e2841', lineHeight: 1.25 }}>
                    {matched.itemType || 'Case Property'}
                  </div>
                  <div style={{ fontSize: 12, color: '#526375', marginTop: 2 }}>
                    {matched.id || 'No FIR/DD'}
                  </div>
                </div>
              </div>

              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                gap: 8,
                marginTop: 10,
                paddingTop: 10,
                borderTop: '1px solid #ece3cc',
                fontSize: 12,
              }}>
                <div>
                  <div style={{ fontSize: 10, fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Quantity</div>
                  <div style={{ fontWeight: 600, color: '#0e2841', marginTop: 1 }}>{getDisplayQuantity(matched)}</div>
                </div>
                <div>
                  <div style={{ fontSize: 10, fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Location</div>
                  <div style={{ fontWeight: 600, color: '#0e2841', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {fromLocation !== '—'
                      ? fromLocation
                      : matched.status === 'In Malkhana'
                        ? (matched.sectionName || 'In Malkhana')
                        : (matched.status || '—')}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 10, fontWeight: 700, color: '#64748b', textTransform: 'uppercase' }}>Officer</div>
                  <div style={{ fontWeight: 600, color: '#0e2841', marginTop: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {matched.seizingOfficer || '—'}
                  </div>
                </div>
              </div>
            </div>

            {!showMoveForm ? (
              <div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={openFullDetails}
                    style={{ flex: 1, minWidth: 150 }}
                  >
                    View Full Details →
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => setShowMoveForm(true)}
                    style={{ flex: 1, minWidth: 150, borderColor: '#0e2841', color: '#0e2841' }}
                  >
                    + Log Movement
                  </button>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => { setMatched(null); setShowMoveForm(false); setMsg(null); setPhase('idle'); }}
                  >
                    ← Scan another
                  </button>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => { reset(); onClose(); }}
                  >
                    Close
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: '#0e2841' }}>Record New Movement</span>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => setShowMoveForm(false)}
                  >
                    ← Back to card
                  </button>
                </div>
                <MovementForm
                  caseRow={matched}
                  fromLocation={fromLocation}
                  busy={busy}
                  submitLabel="Record Movement"
                  onSubmit={submitMovement}
                  onCancel={() => setShowMoveForm(false)}
                />
              </div>
            )}
            {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginTop: 8 }}>{msg.text}</div>}
          </div>
        )}

        {msg && phase !== 'confirm' && (
          <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>
        )}
      </div>
    </div>
  );
}
