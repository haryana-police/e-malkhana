import { useMemo, useState } from 'react';
import { PICKER_ACTS, searchLegalSections, lsKey, type LegalSection } from '../legalActs';

export interface PickedLegalSection {
  actCode: string;
  sectionNo: string;
  title: string;
  /** True when auto-filled from a smart-CMS FIR (cannot be edited or deleted). */
  locked?: boolean;
}

interface Props {
  value: PickedLegalSection[];
  onChange: (next: PickedLegalSection[]) => void;
  disabled?: boolean;
}

export function LegalSectionPicker({ value, onChange, disabled = false }: Props) {
  const [act, setAct] = useState<string>('');
  const [query, setQuery] = useState<string>('');
  const [listOpen, setListOpen] = useState<boolean>(false);

  const isLocked = disabled || value.some(s => s.locked);

  const pickedSet = useMemo(() => {
    const set = new Set<string>();
    for (const s of value) set.add(lsKey(s.actCode, s.sectionNo));
    return set;
  }, [value]);

  const hits: LegalSection[] = useMemo(() => {
    return searchLegalSections({ query, act: act || null, limit: null, excludeHidden: true });
  }, [query, act]);

  const groupedSelected = useMemo(() => {
    const map = new Map<string, PickedLegalSection[]>();
    for (const s of value) {
      if (!map.has(s.actCode)) map.set(s.actCode, []);
      map.get(s.actCode)!.push(s);
    }
    return Array.from(map.entries());
  }, [value]);

  function toggleSection(sec: LegalSection) {
    if (isLocked) return;
    const key = lsKey(sec.actCode, sec.sectionNo);
    if (pickedSet.has(key)) {
      onChange(value.filter(s => lsKey(s.actCode, s.sectionNo) !== key));
    } else {
      onChange([
        ...value,
        { actCode: sec.actCode, sectionNo: sec.sectionNo, title: sec.title || '' },
      ]);
    }
  }

  function removeOne(actCode: string, sectionNo: string) {
    if (isLocked) return;
    const key = lsKey(actCode, sectionNo);
    onChange(value.filter(s => lsKey(s.actCode, s.sectionNo) !== key));
  }

  function clearAll() {
    if (isLocked) return;
    onChange([]);
  }

  return (
    <div className="lsp-wrap">
      <div className="lsp-controls">
        <div className="lsp-field">
          <span className="lsp-sub-lbl">1. Select Act</span>
          <select
            className="lsp-select"
            value={act}
            disabled={isLocked}
            onChange={e => {
              setAct(e.target.value);
              setQuery('');
              setListOpen(true);
            }}
            aria-label="Select Act"
          >
            <option value="">All Acts</option>
            {PICKER_ACTS.map(a => (
              <option key={a.code} value={a.code}>
                {a.label} ({a.count})
              </option>
            ))}
          </select>
        </div>

        <div className="lsp-field">
          <span className="lsp-sub-lbl">2. Search Section (Number or Name)</span>
          <input
            type="text"
            className="lsp-search"
            value={query}
            disabled={isLocked}
            placeholder={
              isLocked
                ? 'Auto-filled from smart-CMS FIR — cannot edit or delete'
                : 'Type e.g. 303, theft, NDPS 20… (click any row below)'
            }
            onChange={e => {
              setQuery(e.target.value);
              setListOpen(true);
            }}
            onFocus={() => {
              if (!isLocked) setListOpen(true);
            }}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
      </div>

      {!isLocked && (listOpen || act !== '' || query.trim() !== '') && (
        <div className="lsp-list" role="listbox" aria-label="Legal sections">
          {hits.length === 0 ? (
            <div className="lsp-empty">
              No matching sections for “{query || '…'}”{act ? ` in ${act}` : ''}.
            </div>
          ) : (
            hits.map(sec => {
              const k = lsKey(sec.actCode, sec.sectionNo);
              const on = pickedSet.has(k);
              return (
                <button
                  key={k}
                  type="button"
                  role="option"
                  aria-selected={on}
                  className={`lsp-row${on ? ' picked' : ''}`}
                  onClick={() => toggleSection(sec)}
                >
                  <span className="lsp-no">
                    {sec.actCode} {sec.sectionNo}
                  </span>
                  <span className="lsp-name" title={sec.title || ''}>{sec.title || '—'}</span>
                  <span className="lsp-mark" aria-hidden="true">
                    {on ? '✓' : '+'}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}

      {!isLocked && (listOpen || act !== '' || query.trim() !== '') && (
        <div className="lsp-foot-row">
          <span className="lsp-hint">
            Showing {hits.length} section{hits.length === 1 ? '' : 's'} — click any row to add or remove, no Add button needed.
          </span>
          <button
            type="button"
            className="lsp-hide-btn"
            onClick={() => setListOpen(false)}
          >
            Hide list
          </button>
        </div>
      )}

      <div className="lsp-selected">
        {groupedSelected.length === 0 ? (
          <span className="lsp-sel-empty">
            No sections selected yet — choose an Act or search above, then click.
          </span>
        ) : (
          <>
            {groupedSelected.map(([actCode, secs]) => (
              <span key={actCode} className="lsp-group">
                <span className="lsp-group-act">{actCode}</span>
                {secs.map(s => (
                  <span
                    key={lsKey(s.actCode, s.sectionNo)}
                    className={`lsp-chip${s.locked ? ' locked' : ''}`}
                    title={s.title || `${s.actCode} ${s.sectionNo}`}
                  >
                    <span>
                      {s.locked ? '🔒 ' : ''}
                      {s.sectionNo}
                    </span>
                    {!s.locked && !disabled && (
                      <button
                        type="button"
                        onClick={() => removeOne(s.actCode, s.sectionNo)}
                        aria-label={`Remove ${s.actCode} ${s.sectionNo}`}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
              </span>
            ))}
            {!isLocked && (
              <button type="button" className="lsp-clear-all" onClick={clearAll}>
                Clear all
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
