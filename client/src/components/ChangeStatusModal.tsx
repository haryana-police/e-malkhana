import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { CaseRow, CaseStatus, MovementLogRow, Split } from '../types';
import { MovementForm, type MovementFormData } from './MovementForm';

interface Props {
  open: boolean;
  caseRow: CaseRow | null;
  onClose: () => void;
  onChanged: () => void;
}

function splitQtyText(desc?: string | null): string {
  const m = String(desc || '').match(/Qty:\s*([^·]+)/i);
  return m ? m[1].trim() : '';
}

// The forward transitions offered in addition to the Movement Types vocab
// (used only as a fallback when the server vocab is unreachable).
const FORWARD: Record<CaseStatus, CaseStatus[]> = {
  'Seized':                 ['In Malkhana', 'With FSL', 'Expert Opinion Pending'],
  'In Malkhana':            ['With FSL', 'Expert Opinion Pending', 'In Court', 'Disposed'],
  'With FSL':               ['In Malkhana', 'In Court'],
  'Expert Opinion Pending': ['In Malkhana', 'In Court'],
  'In Court':               ['In Malkhana', 'Disposed'],
  'Disposed':               ['In Malkhana'],
  'Transfer':               ['In Malkhana', 'With FSL', 'Expert Opinion Pending', 'In Court', 'Disposed'],
};

export function ChangeStatusModal({ open, caseRow, onClose, onChanged }: Props) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [splits, setSplits] = useState<Split[]>([]);
  const [movements, setMovements] = useState<MovementLogRow[]>([]);
  const [logSplitId, setLogSplitId] = useState<number | null>(null);

  useEffect(() => {
    if (!open || !caseRow) {
      setSplits([]);
      setMovements([]);
      setLogSplitId(null);
      return;
    }
    let alive = true;
    Promise.all([
      api.splits(caseRow.id).catch(() => [] as Split[]),
      api.movements(caseRow.id).catch(() => [] as MovementLogRow[]),
    ]).then(([sp, mv]) => {
      if (!alive) return;
      setSplits(Array.isArray(sp) ? sp : []);
      setMovements(Array.isArray(mv) ? mv : []);
      setLogSplitId(null);
    });
    return () => { alive = false; };
  }, [open, caseRow?.id]);

  const fromLocation = useMemo(() => {
    if (!caseRow) return '—';
    if (logSplitId == null) {
      const main = movements.filter(m => !m.splitId);
      return main.length ? main[main.length - 1].toLocation : (caseRow.sectionName || '—');
    }
    const branch = movements.filter(m => Number(m.splitId) === Number(logSplitId));
    return branch.length ? branch[branch.length - 1].toLocation : (caseRow.sectionName || '—');
  }, [movements, logSplitId, caseRow]);

  const activeSplit = logSplitId != null ? splits.find(s => s.id === logSplitId) : null;
  const mainQty = (caseRow as any)?.remainingQty || (caseRow as any)?.remainingQuantity || (caseRow as any)?.quantity || '';
  const rawQtyLabel = String(activeSplit ? splitQtyText(activeSplit.description) : mainQty).trim();
  const activeQtyLabel = rawQtyLabel && rawQtyLabel !== '—' && rawQtyLabel !== '-' && rawQtyLabel !== '–' ? rawQtyLabel : '';

  function reset() {
    setMsg(null);
    setLogSplitId(null);
  }

  async function handleSubmit(data: MovementFormData) {
    if (!caseRow) return;
    const isTransfer = data.toStatus === 'Transfer';
    // If no status chosen, default to current status (pure movement).
    const status = data.toStatus
      ? (isTransfer ? 'Transfer' : (STATUSES_OK.has(data.toStatus as CaseStatus) ? data.toStatus as CaseStatus : caseRow.status))
      : caseRow.status;
    setBusy(true); setMsg(null);
    try {
      await api.createMovement({
        caseId: caseRow.id,
        toLocation: data.toLocation || '',
        movedBy: data.movedBy,
        purpose: data.purpose,
        docRef: data.docRef,
        setStatus: status as CaseStatus,
        splitId: logSplitId,
      });
      const text = logSplitId != null
        ? `Split "${activeSplit?.title || `#${logSplitId}`}" updated → ${status}. Movement logged.`
        : isTransfer
          ? `Transfer logged → ${data.toLocation || 'new location'}. Status set to Transfer.`
          : `Status changed: ${caseRow.status} → ${status}. Movement logged.`;
      setMsg({ kind: 'ok', text });
      onChanged();
      setTimeout(() => { reset(); onClose(); }, 900);
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  if (!caseRow) return null;

  // Initial status hint: forward transition, or just leave blank so the
  // MovementForm's vocabulary drives it.
  const forward = FORWARD[caseRow.status] || [];
  const initialStatus = forward[0] ?? '';

  return (
    <div className={`overlay${open ? ' open overlay-center' : ''}`} onClick={e => {
      if (e.target === e.currentTarget && !busy) { reset(); onClose(); }
    }}>
      <div className="form-card cpd-center-card cpd-card-md cpd-modal-v2">
        <div className="cpd-modal-head">
          <div className="cpd-modal-head-text">
            <h3 className="cpd-modal-title">{logSplitId != null ? 'Change status for split' : 'Change status'}</h3>
            <div className="cpd-modal-id">{caseRow.id}</div>
          </div>
          <button type="button" className="tag-close cpd-modal-x" onClick={() => { reset(); onClose(); }} aria-label="Close">×</button>
        </div>

        <div className="cpd-modal-body">
          <div className="cpd-status-pill-row">
            <span className="cpd-status-pill">Current status: {caseRow.status}</span>
          </div>

        {splits.length > 0 && (
          <div className="cpd-log-qty-bar">
            <label className="cpd-log-qty-label">
              <span className="cpd-log-qty-k">Select Quantity / Split</span>
              <select
                className="cpd-log-qty-select"
                value={logSplitId != null ? String(logSplitId) : ''}
                onChange={e => setLogSplitId(e.target.value ? Number(e.target.value) : null)}
                disabled={busy}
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
        )}

        <MovementForm
          caseRow={caseRow}
          fromLocation={fromLocation}
          busy={busy}
          requireStatus={false}
          submitLabel={activeQtyLabel
            ? (initialStatus === 'Transfer' ? `Record transfer (${activeQtyLabel})` : `Record movement (${activeQtyLabel})`)
            : (initialStatus === 'Transfer' ? 'Record transfer' : 'Record movement')}
          initialStatus={initialStatus}
          onSubmit={handleSubmit}
          onCancel={() => { reset(); onClose(); }}
        />

        {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginTop: 8 }}>{msg.text}</div>}
        </div>
      </div>
    </div>
  );
}

const STATUSES_OK = new Set<string>([
  'Seized', 'Expert Opinion Pending', 'In Malkhana',
  'With FSL', 'In Court', 'Disposed', 'Transfer',
]);

export default ChangeStatusModal;
