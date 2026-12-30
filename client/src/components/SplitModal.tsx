import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Split } from '../types';

interface SplitDraft {
  title: string;
  description: string;
  quantity?: string;
}

interface ParsedQty {
  value: number;
  unit: string;
  baseValue: number;
  baseUnit: 'g' | 'ml' | 'pcs';
}

function parseQty(raw?: string | null): ParsedQty | null {
  if (!raw) return null;
  const s = String(raw).trim();
  const m = s.match(/(\d+(?:\.\d+)?)\s*([a-zA-Z.]*)/);
  if (!m) return null;
  const value = parseFloat(m[1]);
  if (!isFinite(value) || value < 0) return null;
  const uRaw = (m[2] || '').toLowerCase().replace(/\.$/, '');
  if (uRaw === 'mg') return { value, unit: 'mg', baseValue: value / 1000, baseUnit: 'g' };
  if (uRaw === 'g' || uRaw === 'gm' || uRaw === 'gms' || uRaw === 'gram' || uRaw === 'grams') {
    return { value, unit: 'g', baseValue: value, baseUnit: 'g' };
  }
  if (uRaw === 'kg' || uRaw === 'kgs' || uRaw === 'kilogram' || uRaw === 'kilograms') {
    return { value, unit: 'kg', baseValue: value * 1000, baseUnit: 'g' };
  }
  if (uRaw === 'ml' || uRaw === 'millilitre' || uRaw === 'milliliter') {
    return { value, unit: 'ml', baseValue: value, baseUnit: 'ml' };
  }
  if (uRaw === 'l' || uRaw === 'lt' || uRaw === 'ltr' || uRaw === 'litre' || uRaw === 'liter' || uRaw === 'litres' || uRaw === 'liters') {
    return { value, unit: 'L', baseValue: value * 1000, baseUnit: 'ml' };
  }
  return { value, unit: uRaw || 'pcs', baseValue: value, baseUnit: 'pcs' };
}

function extractSplitQtyBase(s: Split, expectedBaseUnit: 'g' | 'ml' | 'pcs'): number {
  const desc = s.description || '';
  const m = desc.match(/Qty:\s*([0-9]+(?:\.[0-9]+)?\s*[a-zA-Z.]*)/i);
  const parsed = m ? parseQty(m[1]) : parseQty(s.title);
  if (!parsed || parsed.baseUnit !== expectedBaseUnit) return 0;
  return parsed.baseValue;
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
}

interface Props {
  caseId: string;
  totalQuantity?: string;
  existingSplits?: Split[];
  onCancel: () => void;
  onSubmit: (drafts: { title: string; description: string }[]) => Promise<void> | void;
  busy?: boolean;
}

const SAMPLE_TITLES = ['Sent for FSL', 'Retained in Malkhana', 'Sent to Police Line'];

export function SplitModal({ caseId, totalQuantity, existingSplits = [], onCancel, onSubmit, busy = false }: Props) {
  const [count, setCount] = useState<number>(2);
  const [rows, setRows] = useState<SplitDraft[]>(makeRows(2));
  const [err, setErr] = useState<string | null>(null);

  const totalParsed = useMemo(() => parseQty(totalQuantity), [totalQuantity]);

  const alreadyAllocated = useMemo(() => {
    if (!totalParsed) return 0;
    return existingSplits.reduce((sum, s) => sum + extractSplitQtyBase(s, totalParsed.baseUnit), 0);
  }, [existingSplits, totalParsed]);

  const newAllocated = useMemo(() => {
    if (!totalParsed) return 0;
    return rows.reduce((sum, r) => {
      const q = (r.quantity || '').trim();
      if (!q) return sum;
      const p = parseQty(`${q} ${/[a-zA-Z]/.test(q) ? '' : totalParsed.unit}`);
      if (!p || p.baseUnit !== totalParsed.baseUnit) return sum;
      return sum + p.baseValue;
    }, 0);
  }, [rows, totalParsed]);

  const remaining = totalParsed ? totalParsed.baseValue - alreadyAllocated - newAllocated : null;
  const isOverLimit = remaining !== null && remaining < -1e-6;

  // When the count changes, grow/shrink the row array without losing typed data.
  function applyCount(n: number) {
    const c = Math.max(1, Math.min(20, Math.floor(n) || 1));
    setCount(c);
    setRows(prev => {
      const next = [...prev];
      while (next.length < c) next.push({ title: '', description: '', quantity: '' });
      return next.slice(0, c);
    });
  }

  useEffect(() => { setRows(makeRows(2)); /* eslint-disable-next-line */ }, [caseId]);

  function setRow(i: number, key: keyof SplitDraft, val: string) {
    setRows(prev => prev.map((r, idx) => (idx === i ? { ...r, [key]: val } : r)));
  }

  async function handleSave() {
    if (isOverLimit && totalParsed) {
      setErr(`Can't split quantity higher than total quantity. (Entered: ${fmtNum(alreadyAllocated + newAllocated)} ${totalParsed.baseUnit}, Total: ${fmtNum(totalParsed.baseValue)} ${totalParsed.baseUnit})`);
      return;
    }
    const cleaned = rows
      .map(r => {
        const title = r.title.trim();
        const rawQty = (r.quantity || '').trim();
        const desc = r.description.trim();
        if (rawQty && totalParsed) {
          const qtyWithUnit = /[a-zA-Z]/.test(rawQty) ? rawQty : `${rawQty} ${totalParsed.unit}`;
          const finalDesc = desc ? `Qty: ${qtyWithUnit} · ${desc}` : `Qty: ${qtyWithUnit}`;
          return { title, description: finalDesc };
        }
        return { title, description: desc };
      })
      .filter(r => r.title);
    if (!cleaned.length) {
      setErr('Add at least one split title.');
      return;
    }
    setErr(null);
    await onSubmit(cleaned);
  }

  return createPortal(
    <div
      className="overlay open overlay-center"
      style={{ zIndex: 1200 }}
      onClick={e => { if (e.target === e.currentTarget && !busy) onCancel(); }}
    >
      <div className="form-card split-modal-card cpd-center-card cpd-card-md">
        <button type="button" className="tag-close" onClick={() => !busy && onCancel()} aria-label="Close">✕</button>
        <h3>Split Seized Item — {caseId}</h3>
        <div className="sub">
          One item stays as a single Malkhana entry (single MK no.). You are only
          branching its <b>movement ledger</b> into destinations.
        </div>

        {totalParsed && (
          <div className={`split-qty-bar${isOverLimit ? ' over' : ''}`}>
            <span>Total: <b>{fmtNum(totalParsed.baseValue)} {totalParsed.baseUnit}</b></span>
            <span>Already split: <b>{fmtNum(alreadyAllocated)} {totalParsed.baseUnit}</b></span>
            <span>New splits: <b>{fmtNum(newAllocated)} {totalParsed.baseUnit}</b></span>
            <span className="split-qty-rem">
              Remaining: <b>{fmtNum(remaining ?? 0)} {totalParsed.baseUnit}</b>
            </span>
          </div>
        )}

        <label className="full">
          Divide into how many splits?
          <input
            type="number" min={1} max={20} value={count}
            onChange={e => applyCount(parseInt(e.target.value, 10))}
            disabled={busy}
          />
        </label>

        <div className="split-rows">
          {rows.map((r, i) => {
            const parseRowBase = (raw?: string) => {
              if (!totalParsed) return 0;
              const q = (raw || '').trim();
              if (!q) return 0;
              const p = parseQty(`${q} ${/[a-zA-Z]/.test(q) ? '' : totalParsed.unit}`);
              if (!p || p.baseUnit !== totalParsed.baseUnit) return 0;
              return p.baseValue;
            };
            const thisRowBase = parseRowBase(r.quantity);
            const otherRowsBase = rows.reduce((sum, x, idx) => (idx === i ? sum : sum + parseRowBase(x.quantity)), 0);
            const maxForRow = totalParsed ? Math.max(0, totalParsed.baseValue - alreadyAllocated - otherRowsBase) : 0;
            const rowOver = Boolean(totalParsed && thisRowBase > maxForRow + 1e-6);
            return (
            <div className="split-row" key={i}>
              <div className="split-row-head">
                <span className="split-idx">Split {i + 1}</span>
                <button type="button" className="btn ghost tiny"
                  title="Fill sample title"
                  onClick={() => setRow(i, 'title', SAMPLE_TITLES[i % SAMPLE_TITLES.length])}
                  disabled={busy}>↧ sample</button>
              </div>
              <label>
                Title
                <input
                  value={r.title}
                  onChange={e => setRow(i, 'title', e.target.value)}
                  placeholder="e.g. Sent for FSL"
                  disabled={busy}
                />
              </label>
              {totalParsed && (
                <label className={rowOver ? 'split-qty-err-lbl' : undefined}>
                  <span style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                    <span>Quantity ({totalParsed.unit})</span>
                    <span style={{ fontSize: 10.5, fontWeight: 600, color: rowOver ? '#b91c1c' : 'var(--slate-soft)', textTransform: 'none', letterSpacing: 0 }}>
                      Available: <b>{fmtNum(maxForRow)} {totalParsed.baseUnit}</b>
                    </span>
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    className={rowOver ? 'split-qty-input-err' : undefined}
                    value={r.quantity || ''}
                    onChange={e => setRow(i, 'quantity', e.target.value)}
                    placeholder={`e.g. ${fmtNum(Math.max(0, totalParsed.value / count))} ${totalParsed.unit}`}
                    disabled={busy}
                  />
                  {rowOver && (
                    <span className="split-qty-inline-err">
                      ⚠ Maximum <b>{fmtNum(maxForRow)} {totalParsed.baseUnit}</b> is available.
                    </span>
                  )}
                </label>
              )}
              <label>
                Description
                <textarea
                  value={r.description}
                  onChange={e => setRow(i, 'description', e.target.value)}
                  placeholder="any extra detail"
                  rows={2}
                  disabled={busy}
                />
              </label>
            </div>
            );
          })}
        </div>

        {err && !isOverLimit && (
          <div className="form-msg show error" style={{ marginTop: 8 }}>
            {err}
          </div>
        )}

        <div className="form-actions">
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" className="btn" onClick={handleSave} disabled={busy || isOverLimit}>
            {busy ? 'Saving…' : `Create ${rows.length} split(s)`}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function makeRows(n: number): SplitDraft[] {
  return Array.from({ length: n }, () => ({ title: '', description: '', quantity: '' }));
}
