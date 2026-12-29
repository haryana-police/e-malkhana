import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { CaseRow, RackItem } from '../types';

interface Props {
  cases: CaseRow[];
  racks: RackItem[];
}

function sectionCode(sec: string): string {
  return (sec || '').replace(/^PART\s+/i, '').trim().toUpperCase();
}

function statusTone(status: string): 'urgent' | 'warn' | 'ok' {
  if (status === 'With FSL' || status === 'Expert Opinion Pending') return 'urgent';
  if (status === 'In Court' || status === 'Seized' || status === 'Transfer') return 'warn';
  return 'ok';
}

export function MalkhanaLocations({ cases, racks }: Props) {
  const [selectedLoc, setSelectedLoc] = useState<string>('ALL');
  const [query, setQuery] = useState('');

  const sortedRacks = useMemo(() => {
    return (racks || [])
      .slice()
      .sort((a, b) =>
        (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
        a.letter.length - b.letter.length ||
        a.letter.localeCompare(b.letter)
      );
  }, [racks]);

  const counts = useMemo(() => {
    const map: Record<string, number> = { ALL: cases.length };
    for (const c of cases) {
      const code = sectionCode(c.section);
      if (code) map[code] = (map[code] || 0) + 1;
    }
    return map;
  }, [cases]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return cases
      .filter(c => {
        if (selectedLoc !== 'ALL' && sectionCode(c.section) !== selectedLoc) return false;
        if (q) {
          const hay = `${c.id} ${c.firNo || ''} ${c.itemType || ''} ${c.seizingOfficer || ''} ${c.sectionName || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const da = a.createdAt ? Date.parse(a.createdAt) : NaN;
        const db = b.createdAt ? Date.parse(b.createdAt) : NaN;
        if (!isNaN(da) && !isNaN(db) && db !== da) return db - da;
        if (!isNaN(db)) return 1;
        if (!isNaN(da)) return -1;
        return 0;
      });
  }, [cases, selectedLoc, query]);

  const currentLabel = useMemo(() => {
    if (selectedLoc === 'ALL') return 'All Locations';
    const r = sortedRacks.find(x => sectionCode(x.letter) === selectedLoc);
    return r ? r.name : selectedLoc;
  }, [selectedLoc, sortedRacks]);

  return (
    <div className="view active" id="view-locations">
      <div className="ml-head" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h1 className="ml-title">Malkhana Sections</h1>
          <div className="ml-sub">
            Select a rack, almirah, or yard to view stored items, FIRs, and remaining quantities.
          </div>
        </div>
        <Link
          to="/locations/manage"
          className="btn small"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, textDecoration: 'none', whiteSpace: 'nowrap' }}
        >
          ⚙ Manage Sections
        </Link>
      </div>

      {/* Same Option A Accent-Top Card strip as System Settings */}
      <div className="ml-strip" role="tablist" aria-label="Malkhana locations">
        <button
          type="button"
          role="tab"
          aria-selected={selectedLoc === 'ALL'}
          className={`ss-tile${selectedLoc === 'ALL' ? ' active' : ''}`}
          onClick={() => setSelectedLoc('ALL')}
        >
          <div className="ss-tile-name">All Locations</div>
          <div className="ss-tile-meta">{counts.ALL} items</div>
        </button>

        {sortedRacks.map(r => {
          const code = sectionCode(r.letter);
          const n = counts[code] ?? r.count ?? 0;
          const active = selectedLoc === code;
          return (
            <button
              key={r.letter}
              type="button"
              role="tab"
              aria-selected={active}
              className={`ss-tile${active ? ' active' : ''}`}
              onClick={() => setSelectedLoc(code)}
              title={r.name}
            >
              <div className="ss-tile-name">{r.name}</div>
              <div className="ss-tile-meta">{n} {n === 1 ? 'item' : 'items'}</div>
            </button>
          );
        })}
      </div>

      <div className="ml-panel">
        <div className="ml-panel-bar">
          <div className="ml-panel-title">
            <span>{currentLabel}</span>
            <span className="ml-count">({filtered.length} shown)</span>
          </div>
          <input
            type="text"
            className="ml-search"
            placeholder="Search FIR / item / officer"
            value={query}
            onChange={e => setQuery(e.target.value)}
            aria-label="Search stored property"
          />
        </div>

        <div className="ml-table-wrap">
          <table className="ml-table">
            <thead>
              <tr>
                <th>FIR / DD No.</th>
                <th>Item</th>
                <th>Quantity</th>
                <th>Location</th>
                <th>Seizing Officer</th>
                <th>Status</th>
                <th>Seized On</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="ml-empty">
                    No matching items in this location.
                  </td>
                </tr>
              ) : filtered.map(c => {
                const tone = statusTone(c.status);
                const qtyDisplay = c.remainingQuantity || c.quantity || '—';
                return (
                  <tr key={`${c.id}-${c.itemId || ''}`}>
                    <td className="ml-mono ml-fir">
                      <Link to={`/case-property/${encodeURIComponent(c.id)}`} className="ml-link">
                        {c.firNo && c.firNo !== c.id ? c.firNo : c.id}
                      </Link>
                    </td>
                    <td className="ml-item">
                      <div>{c.itemType}</div>
                      {c.itemId && <div className="ml-mono ml-item-sub">{c.itemId}</div>}
                    </td>
                    <td className="ml-qty-cell">
                      <div className={`ml-mono ml-qty-main${c.isSplitZero ? ' zero' : ''}`}>{qtyDisplay}</div>
                      {c.splitQtyNote && <div className="ml-qty-sub">{c.splitQtyNote}</div>}
                    </td>
                    <td className="ml-muted">{c.sectionName || c.section || '—'}</td>
                    <td>{c.seizingOfficer || '—'}</td>
                    <td>
                      <span className={`ml-pill ${tone}`}>{c.status}</span>
                    </td>
                    <td className="ml-mono ml-muted ml-nowrap">{c.seizedOn || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
