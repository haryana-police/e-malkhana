import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { AlertConfig, AlertRow } from '../types';

interface Props {
  alerts: AlertRow[];
  onOpenSettings: (tab?: 'thresholds' | 'fields' | 'backup' | 'log' | 'movements' | 'movementTypes') => void;
  active?: boolean;
}

type CategoryKey = 'all' | 'fsl' | 'expert' | 'court' | 'inspection';
type LevelFilter = 'all' | 'urgent' | 'warn';

interface NormalizedAlert {
  category: Exclude<CategoryKey, 'all'>;
  categoryLabel: string;
  refId: string;
  detail: string;
  since: string;
  limitText: string;
  pending: string;
  level: 'urgent' | 'warn';
}

const DEFAULT_THRESHOLDS = {
  fslDays: 30,
  expertDays: 15,
  courtDays: 30,
  inspectionCycleDays: 90,
};

const CATEGORIES: { key: CategoryKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'fsl', label: 'FSL Overdue' },
  { key: 'expert', label: 'Expert Opinion' },
  { key: 'court', label: 'Court / Disposal' },
  { key: 'inspection', label: 'Inspection' },
];

function detectCategory(a: AlertRow): Exclude<CategoryKey, 'all'> {
  const raw = (a.category || '').toLowerCase();
  if (raw === 'fsl' || raw === 'expert' || raw === 'court' || raw === 'inspection') return raw;
  const t = `${a.title} ${a.desc}`.toLowerCase();
  if (t.includes('fsl')) return 'fsl';
  if (t.includes('expert')) return 'expert';
  if (t.includes('inspection') || t.includes('quarterly')) return 'inspection';
  return 'court';
}

function categoryLabel(cat: Exclude<CategoryKey, 'all'>): string {
  switch (cat) {
    case 'fsl': return 'FSL';
    case 'expert': return 'Expert';
    case 'court': return 'Court';
    case 'inspection': return 'Inspection';
  }
}

function extractRefId(a: AlertRow, cat: Exclude<CategoryKey, 'all'>): string {
  if (a.caseId) return a.caseId;
  const dashIdx = a.title.indexOf('—');
  if (dashIdx > 0) {
    const left = a.title.slice(0, dashIdx).trim();
    if (cat === 'inspection') {
      const right = a.title.slice(dashIdx + 1).trim();
      return right.replace(/^Malkhana,\s*/i, '') || left;
    }
    return left;
  }
  const m = a.title.match(/\b(?:FIR|DD)\s+\d+\/\d+\b/i);
  if (m) return m[0];
  return '—';
}

function extractSince(desc: string): string {
  const m = desc.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  return m ? m[1] : '—';
}

function extractDetail(a: AlertRow): string {
  const cleaned = a.desc.replace(/\s*Threshold:\s*\d+\s*days?\.?/i, '').trim();
  return cleaned || a.title;
}

export function Alerts({ alerts, onOpenSettings, active }: Props) {
  const [catFilter, setCatFilter] = useState<CategoryKey>('all');
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [query, setQuery] = useState('');
  const [cfg, setCfg] = useState<Pick<AlertConfig, 'fslDays' | 'expertDays' | 'courtDays' | 'inspectionCycleDays'>>(DEFAULT_THRESHOLDS);

  useEffect(() => {
    let cancelled = false;
    api.alertConfig()
      .then(c => {
        if (!cancelled && c) {
          setCfg({
            fslDays: c.fslDays || DEFAULT_THRESHOLDS.fslDays,
            expertDays: c.expertDays || DEFAULT_THRESHOLDS.expertDays,
            courtDays: c.courtDays || DEFAULT_THRESHOLDS.courtDays,
            inspectionCycleDays: c.inspectionCycleDays || DEFAULT_THRESHOLDS.inspectionCycleDays,
          });
        }
      })
      .catch(() => { /* keep defaults */ });
    return () => { cancelled = true; };
  }, [alerts.length]);

  const rows = useMemo<NormalizedAlert[]>(() => {
    return alerts.map(a => {
      const cat = detectCategory(a);
      const limitDays =
        cat === 'fsl' ? cfg.fslDays :
        cat === 'expert' ? cfg.expertDays :
        cat === 'court' ? cfg.courtDays :
        cfg.inspectionCycleDays;
      return {
        category: cat,
        categoryLabel: categoryLabel(cat),
        refId: extractRefId(a, cat),
        detail: extractDetail(a),
        since: extractSince(a.desc),
        limitText: `${limitDays}d`,
        pending: a.days || '—',
        level: a.level === 'warn' ? 'warn' : 'urgent',
      };
    });
  }, [alerts, cfg]);

  const counts = useMemo(() => {
    const map: Record<CategoryKey, number> = { all: rows.length, fsl: 0, expert: 0, court: 0, inspection: 0 };
    let urgent = 0;
    let warn = 0;
    for (const r of rows) {
      map[r.category] += 1;
      if (r.level === 'urgent') urgent += 1;
      else warn += 1;
    }
    return { ...map, urgent, warn };
  }, [rows]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter(r => {
      if (catFilter !== 'all' && r.category !== catFilter) return false;
      if (levelFilter !== 'all' && r.level !== levelFilter) return false;
      if (q && !(
        r.refId.toLowerCase().includes(q) ||
        r.detail.toLowerCase().includes(q) ||
        r.categoryLabel.toLowerCase().includes(q)
      )) return false;
      return true;
    });
  }, [rows, catFilter, levelFilter, query]);

  return (
    <div className={`view${active ? ' active' : ''}`} id="view-alerts">
      <div className="al-head">
        <div className="al-head-left">
          <h1>Alerts &amp; Compliance</h1>
          <span className="al-thresholds">
            Thresholds: FSL {cfg.fslDays}d · Expert {cfg.expertDays}d · Court {cfg.courtDays}d · Inspection {cfg.inspectionCycleDays}d
          </span>
        </div>
        <button type="button" className="al-btn" onClick={() => onOpenSettings('thresholds')}>
          Thresholds
        </button>
      </div>

      <div className="al-toolbar">
        <div className="al-chips" role="group" aria-label="Filter by category">
          {CATEGORIES.map(c => (
            <button
              key={c.key}
              type="button"
              className={`al-chip${catFilter === c.key ? ' active' : ''}`}
              onClick={() => setCatFilter(c.key)}
            >
              {c.label} <span className="al-mono al-chip-count">{counts[c.key]}</span>
            </button>
          ))}
        </div>

        <div className="al-controls">
          <input
            type="text"
            className="al-search"
            placeholder="Search FIR / detail"
            value={query}
            onChange={e => setQuery(e.target.value)}
            aria-label="Search alerts"
          />
          <select
            className="al-select"
            value={levelFilter}
            onChange={e => setLevelFilter(e.target.value as LevelFilter)}
            aria-label="Filter by status"
          >
            <option value="all">All ({counts.all})</option>
            <option value="urgent">Overdue ({counts.urgent})</option>
            <option value="warn">Due ({counts.warn})</option>
          </select>
        </div>
      </div>

      <div className="al-table-wrap">
        <table className="al-table">
          <thead>
            <tr>
              <th className="al-col-cat">Category</th>
              <th className="al-col-ref">FIR / DD</th>
              <th>Detail</th>
              <th className="al-col-since">Since</th>
              <th className="al-col-limit">Limit</th>
              <th className="al-col-pending">Pending</th>
              <th className="al-col-status">Status</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={7} className="al-empty">
                  {rows.length === 0 ? 'No active alerts. All items within threshold.' : 'No matching alerts.'}
                </td>
              </tr>
            ) : filtered.map((r, i) => (
              <tr key={`${r.refId}-${r.category}-${i}`} className={r.level === 'urgent' ? 'al-row-urgent' : 'al-row-warn'}>
                <td className="al-cat">{r.categoryLabel}</td>
                <td className="al-mono al-ref">{r.refId}</td>
                <td className="al-detail">{r.detail}</td>
                <td className="al-mono al-muted">{r.since}</td>
                <td className="al-mono al-muted">{r.limitText}</td>
                <td className={`al-mono al-pending ${r.level === 'urgent' ? 'urgent' : 'warn'}`}>{r.pending}</td>
                <td className="al-col-status">
                  <span className={`al-tag ${r.level === 'urgent' ? 'urgent' : 'warn'}`}>
                    {r.level === 'urgent' ? 'OVERDUE' : 'DUE'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="al-foot">
        <span>Showing {filtered.length} of {rows.length} alerts</span>
        <span className="al-mono">Overdue: {counts.urgent} | Due: {counts.warn}</span>
      </div>
    </div>
  );
}
