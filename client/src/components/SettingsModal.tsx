import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { AlertConfig, AuditEntry, CaseRow, CaseStatus, CategoryFieldDef, CategoryOfItem, MovementLogRow, MovementType, RackItem } from '../types';
import { ManageSectionsItems } from './ManageSectionsItems';

interface Props {
  open: boolean;
  onClose: () => void;
  onUpdated: (cfg: AlertConfig) => void;
  onOpenSectionsManager?: () => void;
  onOpenItemTypeManager?: () => void;
  racks?: RackItem[];
  onRacksChange?: (racks: RackItem[]) => void;
  initialTab?: 'thresholds' | 'fields' | 'backup' | 'log' | 'movements' | 'movementTypes' | 'sections' | 'submissions' | 'database' | 'live';
  // When true, show ONLY the requested part (no tab bar). Used when the
  // user clicks a specific System Setting part from the sidebar, so they
  // land on that one part instead of the whole settings surface.
  single?: boolean;
  // When true, render as a full inline PAGE (no overlay / dimmed backdrop).
  // Used by the /settings route. The focused "Configure threshold" popup
  // from the Alerts screen still uses the modal (single=true, asPage=false).
  asPage?: boolean;
}

// Title shown in the focused (single-part) header strip.
const FOCUS_TITLE: Record<string, string> = {
  thresholds: 'Alert Thresholds',
  fields: 'Manage Categories',
  backup: 'Backup & Restore',
  log: 'Activity log',
  movements: 'Movement Logs',
  movementTypes: 'Manage Movements',
  sections: 'Manage Malkhana',
  submissions: 'Daily Submission',
  database: 'Database',
  live: 'Live Data',
};

const ACTION_LABELS: Record<string, { label: string; tone: 'good' | 'warn' | 'info' | 'critical' }> = {
  'case.create':     { label: 'REGISTERED', tone: 'good' },
  'case.status':     { label: 'STATUS',     tone: 'info' },
  'movement.record': { label: 'MOVED',      tone: 'info' },
  'movement.log':    { label: 'LOG',        tone: 'info' },
  'movement.create': { label: 'NEW LOG',    tone: 'info' },
  'movement.update': { label: 'EDIT LOG',   tone: 'warn' },
  'movement.delete': { label: 'DEL LOG',    tone: 'critical' },
  'scan.read':       { label: 'SCAN',       tone: 'info' },
  'scan.record':     { label: 'SCAN+MOVE',  tone: 'info' },
  'section.rename':  { label: 'SECTION',    tone: 'good' },
  'alerts.config':   { label: 'THRESHOLD',  tone: 'warn' },
  'file.upload':     { label: 'UPLOAD',     tone: 'info' },
  'login':           { label: 'LOGIN',      tone: 'good' },
};

function fmtTime(iso: string) {
  const d = new Date(iso);
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
}

export function SettingsModal({ open, onClose, onUpdated, onOpenSectionsManager, onOpenItemTypeManager, racks = [], onRacksChange, initialTab, single, asPage = false }: Props) {
  const [tab, setTab] = useState<'thresholds' | 'fields' | 'log' | 'backup' | 'movements' | 'movementTypes' | 'sections' | 'submissions' | 'database' | 'live'>('backup');
  const [cfg, setCfg] = useState<AlertConfig | null>(null);
  const [backup, setBackup] = useState<any>(null);
  const [backupLog, setBackupLog] = useState<any[]>([]);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMsg, setBackupMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  // Per-field validation errors shown inline beneath each input (key = AlertConfig field name).
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof AlertConfig, string>>>({});
  const [log, setLog] = useState<AuditEntry[] | null>(null);
  const [logFilter, setLogFilter] = useState('');
  const [logError, setLogError] = useState<string | null>(null);

  useEffect(() => {
    if (open || asPage) {
      setMsg(null);
      setFieldErrors({});
      if (!cfg) {
        api.alertConfig().then(setCfg).catch(e => setMsg({ kind: 'error', text: (e as Error).message }));
      }
      // Lazy-load heavy endpoints only when that tab is active & not yet cached
      if (tab === 'log' && (!log || log.length === 0)) {
        api.audit({ limit: 200 }).then(setLog).catch(e => setLogError((e as Error).message));
      }
      if (tab === 'backup') {
        if (!backup) {
          api.backupStatus().then(setBackup).catch(e => setBackupMsg({ kind: 'error', text: (e as Error).message }));
        }
        if (backupLog.length === 0) {
          api.backupLog(20).then(setBackupLog).catch(() => {});
        }
      }
    }
  }, [open, asPage, tab]);

  // Jump to the tab requested by the caller (e.g. a sidebar deep-link)
  // whenever the modal is (re)opened with an `initialTab`.  In single-part
  // mode we focus that one part and hide the tab bar (see `showTabs`).
  useEffect(() => {
    if ((open || asPage) && initialTab) setTab(initialTab);
  }, [open, asPage, initialTab]);
  const showTabs = !single;
  const activeTab = single && initialTab ? initialTab : tab;

  if (!open && !asPage) return null;

  // Mirror the backend rules. Keep these in sync with server/server.js
  // PATCH /api/alerts/config validation. Positive integers only (1–3650 days),
  // and lastInspection must be a real YYYY-MM-DD date when provided.
  function validate(c: AlertConfig): Partial<Record<keyof AlertConfig, string>> {
    const errs: Partial<Record<keyof AlertConfig, string>> = {};
    for (const k of ['fslDays', 'expertDays', 'courtDays', 'inspectionCycleDays'] as const) {
      const v = c[k];
      if (!Number.isInteger(v) || v < 1 || v > 3650) {
        errs[k] = 'Must be a whole number 1–3650';
      }
    }
    if (c.lastInspection !== undefined && c.lastInspection !== '') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(c.lastInspection)
          || Number.isNaN(new Date(c.lastInspection).getTime())) {
        errs.lastInspection = 'Pick a valid date';
      }
    }
    // Police station name — same 3–80 char rule the server enforces.
    // Skipped in focused "Configure threshold" mode, where the station
    // field isn't shown and we only touch the day-count thresholds.
    if (!single) {
      const s = (c.station || '').trim();
      if (s.length < 3 || s.length > 80) {
        errs.station = 'Station name must be 3–80 characters';
      }
    }
    return errs;
  }

  function set<K extends keyof AlertConfig>(k: K, v: number | string) {
    if (!cfg) return;
    setCfg({ ...cfg, [k]: v });
    // Clear the field error as soon as the user edits the value
    setFieldErrors(prev => {
      if (!prev[k]) return prev;
      const { [k]: _drop, ...rest } = prev;
      return rest;
    });
  }

  async function save() {
    if (!cfg) return;
    const errs = validate(cfg);
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      setMsg({ kind: 'error', text: 'Please fix the highlighted fields and try again.' });
      return;
    }
    setFieldErrors({});
    setBusy(true); setMsg(null);
    try {
      const next = await api.updateAlerts(cfg);
      setCfg(next);
      onUpdated(next);
      setMsg({ kind: 'ok', text: 'Saved · alert scan re-ran.' });
      // refresh log so the change appears immediately
      api.audit({ limit: 200 }).then(setLog).catch(() => {});
    } catch (e) {
      // Server returned 400 with a per-field error map? Surface it inline.
      const err = e as Error & { body?: { fields?: Record<string, string> }, status?: number };
      if (err?.body?.fields) {
        setFieldErrors(err.body.fields as Partial<Record<keyof AlertConfig, string>>);
        setMsg({ kind: 'error', text: 'Server rejected: please fix the highlighted fields.' });
      } else {
        setFieldErrors({});
        setMsg({ kind: 'error', text: (e as Error).message });
      }
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    api.alertConfig().then(setCfg).catch(() => {});
  }

  // Drop 'anonymous' system-trace entries — they carry no real MM Login ID
  // and only add noise to the activity log (see also the user chips below).
  const visibleLog = (log ?? []).filter(e => (e.userId || '').toLowerCase() !== 'anonymous');

  const filteredLog = visibleLog.filter(e => {
    if (!logFilter) return true;
    const f = logFilter.toLowerCase();
    return e.userId.toLowerCase().includes(f)
        || e.userName.toLowerCase().includes(f)
        || (e.userRank || '').toLowerCase().includes(f)
        || (e.userRole || '').toLowerCase().includes(f)
        || (e.userStation || '').toLowerCase().includes(f)
        || e.action.toLowerCase().includes(f)
        || e.target.toLowerCase().includes(f)
        || e.details.toLowerCase().includes(f);
  });

  // Summary counts per user (for the top-of-log strip) — excludes anonymous.
  const userSummary: Record<string, number> = {};
  for (const e of visibleLog) userSummary[e.userId] = (userSummary[e.userId] || 0) + 1;

  const isMoreTab = tab === 'movements';

  const content = (
    <>
      {showTabs ? (
        <>
          <h3 className="ss-page-title">System Settings</h3>
          <div className="sub ss-page-sub">
            Configure thresholds, per-item-type registration fields, backups, and review
            who made what changes — <b>every action is logged with the MM Login ID</b>.
          </div>

          {/* Single-level flat 5-column full-width tabs + crisp separator line */}
          <div className="ss-flat-tabs" role="tablist" aria-label="System settings pages">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'backup'}
              className={`ss-ftab${tab === 'backup' ? ' active' : ''}`}
              onClick={() => setTab('backup')}
            >
              <div className="ss-ftab-t">Backup &amp; Restore</div>
              <div className="ss-ftab-m">
                {backup?.last?.status
                  ? `Last: ${backup.last.status}`
                  : 'Drive backups'}
              </div>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'log'}
              className={`ss-ftab${tab === 'log' ? ' active' : ''}`}
              onClick={() => setTab('log')}
            >
              <div className="ss-ftab-t">Activity log</div>
              <div className="ss-ftab-m">{visibleLog.length} entries</div>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={isMoreTab}
              className={`ss-ftab${isMoreTab ? ' active' : ''}`}
              onClick={() => setTab('movements')}
            >
              <div className="ss-ftab-t">Movement Logs</div>
              <div className="ss-ftab-m">Read-only history</div>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'fields'}
              className={`ss-ftab${tab === 'fields' ? ' active' : ''}`}
              onClick={() => setTab('fields')}
              title="Add, edit, delete & reorder Category of Item master and fields"
            >
              <div className="ss-ftab-t">Manage Categories</div>
              <div className="ss-ftab-m">Fields &amp; item types</div>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'movementTypes'}
              className={`ss-ftab${tab === 'movementTypes' ? ' active' : ''}`}
              onClick={() => setTab('movementTypes')}
              title="Configure the Move-to-status vocabulary"
            >
              <div className="ss-ftab-t">Manage Movements</div>
              <div className="ss-ftab-m">Status options</div>
            </button>
          </div>
        </>
      ) : (
        <div className="settings-focus-head">
          <span className="settings-focus-eyebrow">System Setting</span>
          <h3 className="settings-focus-title">{FOCUS_TITLE[activeTab] ?? 'Settings'}</h3>
        </div>
      )}

      {tab === 'thresholds' && cfg && (
        <>
          <div className="settings-list">
            {single && (
              <div className="sub" style={{ marginBottom: 12 }}>
                Set the day-count thresholds that drive the <b>Alerts &amp; Compliance</b> report.
                Changes apply on save and re-run the alert scan immediately.
              </div>
            )}
            {!single && (
            <div className="settings-row">
              <label>
                Police Station name
                <div className="help">
                  Shown in the dashboard subheader and on every report letterhead
                  (e.g.&nbsp;<i>PS Sector-5, Panchkula</i>).  3–80 characters.
                </div>
              </label>
              <input
                type="text"
                maxLength={80}
                value={cfg.station || ''}
                placeholder="PS Sector-5, Panchkula"
                aria-invalid={!!fieldErrors.station}
                aria-describedby={fieldErrors.station ? 'err-station' : undefined}
                onChange={e => set('station', e.target.value)}
                style={{ minWidth: 240 }}
              />
              {fieldErrors.station && (
                <div id="err-station" className="field-error" role="alert">{fieldErrors.station}</div>
              )}
            </div>
            )}
            <div className="at-list">
              <div className="at-row">
                <div className="at-row-text">
                  <div className="at-row-label">FSL report overdue</div>
                  <div className="at-row-help">Alert after case stays with FSL.</div>
                  {fieldErrors.fslDays && <div id="err-fslDays" className="field-error" role="alert">{fieldErrors.fslDays}</div>}
                </div>
                <div className="at-input-pill">
                  <input type="number" min={1} max={3650} step={1} value={cfg.fslDays}
                    aria-invalid={!!fieldErrors.fslDays} aria-describedby={fieldErrors.fslDays ? 'err-fslDays' : undefined}
                    onChange={e => set('fslDays', Number(e.target.value))} />
                  <span>days</span>
                </div>
              </div>
              <div className="at-row">
                <div className="at-row-text">
                  <div className="at-row-label">Expert opinion overdue</div>
                  <div className="at-row-help">Flag pending viscera / expert opinion.</div>
                  {fieldErrors.expertDays && <div id="err-expertDays" className="field-error" role="alert">{fieldErrors.expertDays}</div>}
                </div>
                <div className="at-input-pill">
                  <input type="number" min={1} max={3650} step={1} value={cfg.expertDays}
                    aria-invalid={!!fieldErrors.expertDays} aria-describedby={fieldErrors.expertDays ? 'err-expertDays' : undefined}
                    onChange={e => set('expertDays', Number(e.target.value))} />
                  <span>days</span>
                </div>
              </div>
              <div className="at-row">
                <div className="at-row-text">
                  <div className="at-row-label">Court-order / disposal overdue</div>
                  <div className="at-row-help">Flag cases awaiting court order.</div>
                  {fieldErrors.courtDays && <div id="err-courtDays" className="field-error" role="alert">{fieldErrors.courtDays}</div>}
                </div>
                <div className="at-input-pill">
                  <input type="number" min={1} max={3650} step={1} value={cfg.courtDays}
                    aria-invalid={!!fieldErrors.courtDays} aria-describedby={fieldErrors.courtDays ? 'err-courtDays' : undefined}
                    onChange={e => set('courtDays', Number(e.target.value))} />
                  <span>days</span>
                </div>
              </div>
              <div className="at-row">
                <div className="at-row-text">
                  <div className="at-row-label">Quarterly inspection cycle</div>
                  <div className="at-row-help">Cycle length for inspection reminder.</div>
                  {fieldErrors.inspectionCycleDays && <div id="err-inspectionCycleDays" className="field-error" role="alert">{fieldErrors.inspectionCycleDays}</div>}
                </div>
                <div className="at-input-pill">
                  <input type="number" min={1} max={3650} step={1} value={cfg.inspectionCycleDays}
                    aria-invalid={!!fieldErrors.inspectionCycleDays} aria-describedby={fieldErrors.inspectionCycleDays ? 'err-inspectionCycleDays' : undefined}
                    onChange={e => set('inspectionCycleDays', Number(e.target.value))} />
                  <span>days</span>
                </div>
              </div>
            </div>
            {!single && (
            <div className="settings-row">
              <label>
                Last inspection
                <div className="help">Date of the most-recent quarterly inspection.</div>
              </label>
              <input type="date" value={cfg.lastInspection}
                aria-invalid={!!fieldErrors.lastInspection} aria-describedby={fieldErrors.lastInspection ? 'err-lastInspection' : undefined}
                onChange={e => set('lastInspection', e.target.value)} />
              {fieldErrors.lastInspection && <div id="err-lastInspection" className="field-error" role="alert">{fieldErrors.lastInspection}</div>}
            </div>
            )}
          </div>
          {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}
          <div className="at-footer">
            <button className="btn ghost" onClick={reset} disabled={busy}>Reset Defaults</button>
            <div className="at-footer-right">
              <button className="btn ghost" onClick={onClose} disabled={busy}>Cancel</button>
              <button className="btn" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save Thresholds'}</button>
            </div>
          </div>
        </>
      )}

      {activeTab === 'fields' && (
        <ItemTypeFieldsManager />
      )}

      {activeTab === 'backup' && (
        <BackupTabContent
          backup={backup}
          backupLog={backupLog}
          busy={backupBusy}
          msg={backupMsg}
          onRun={async () => {
            setBackupBusy(true); setBackupMsg(null);
            try {
              const r = await api.backupRun();
              setBackupMsg({
                kind: r.ok ? 'ok' : 'error',
                text: r.ok ? `Backup uploaded: ${r.fileName || 'success'}` : `Backup failed: ${r.error || 'unknown'}`,
              });
              // refresh status + log
              api.backupStatus().then(setBackup).catch(() => {});
              api.backupLog(20).then(setBackupLog).catch(() => {});
            } catch (e) {
              setBackupMsg({ kind: 'error', text: (e as Error).message });
            } finally {
              setBackupBusy(false);
            }
          }}
        />
      )}
      {activeTab === 'log' && (
        <>
          <div className="ss5-toolbar">
            <div className="ss5-toolbar-left">
              <input
                className="ss5-filter-input"
                placeholder="Filter by ID, name, rank, role, station, action, target…"
                value={logFilter}
                onChange={e => setLogFilter(e.target.value)}
              />
            </div>
            <div className="ss5-toolbar-right">
              <span className="ss5-pill neutral">{filteredLog.length} / {visibleLog.length} entries</span>
              {logFilter && (
                <button type="button" className="btn ghost ss5-btn-sm" onClick={() => setLogFilter('')}>Clear</button>
              )}
            </div>
          </div>

          {logError && <div className="form-msg show error">{logError}</div>}

          <div className="ss5-card">
            <div style={{ maxHeight: 520, overflowY: 'auto', overflowX: 'hidden' }}>
              {log === null ? (
                <div className="ss5-empty">Loading…</div>
              ) : filteredLog.length === 0 ? (
                <div className="ss5-empty">
                  {visibleLog.length === 0
                    ? 'No activity yet. Once any MM updates a case, the change will be logged here with their ID.'
                    : 'No entries match the current filter.'}
                </div>
              ) : (
                <table className="ss5-audit-tbl">
                  <colgroup>
                    <col style={{ width: '11%' }} />
                    <col style={{ width: '14%' }} />
                    <col style={{ width: '22%' }} />
                    <col style={{ width: '22%' }} />
                    <col style={{ width: '18%' }} />
                    <col style={{ width: '13%' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>Action</th>
                      <th>Target</th>
                      <th>Details</th>
                      <th>Officer</th>
                      <th>Role &amp; Station</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredLog.map(e => {
                      const meta = ACTION_LABELS[e.action] || { label: e.action.toUpperCase(), tone: 'info' };
                      const pillTone = meta.tone === 'critical' ? 'bad' : meta.tone;
                      const roleUp = (e.userRole || '').toUpperCase();
                      const roleCls = roleUp === 'MM' ? 'mm' : roleUp === 'SHO' ? 'sho' : roleUp === 'DEV' ? 'dev' : 'other';
                      const d = new Date(e.timestamp);
                      const datePart = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
                      const timePart = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
                      return (
                        <tr key={e.id}>
                          <td><span className={`ss5-pill ${pillTone}`}>{meta.label}</span></td>
                          <td className="mono" style={{ fontWeight: 600, color: 'var(--ink-navy)' }}>{e.target || '—'}</td>
                          <td>{e.details}</td>
                          <td>
                            <div style={{ fontWeight: 600, color: 'var(--ink-navy)' }}>
                              {e.userRank && <span className="ss5-rank-tag">{e.userRank}</span>}
                              {e.userName || '—'}
                            </div>
                            <span className="ss5-officer-id">{e.userId}</span>
                          </td>
                          <td>
                            <div className="ss5-role-line">
                              {roleUp && <span className={`ss5-role-pill ${roleCls}`}>{roleUp}</span>}
                              <span className="ss5-station">{e.userStation || (roleUp ? '' : '—')}</span>
                            </div>
                          </td>
                          <td className="mono" style={{ color: 'var(--slate-soft)' }}>
                            {datePart}
                            <br />
                            {timePart}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div className="form-actions" style={{ marginTop: 10 }}>
            <button className="btn ghost" onClick={onClose}>Close</button>
          </div>
        </>
      )}

      {activeTab === 'movements' && (
        <MovementLogsManager />
      )}

      {activeTab === 'movementTypes' && (
        <MovementTypesManager />
      )}
      {activeTab === 'sections' && (
        <ManageSectionsItems
          embedded
          racks={racks}
          onRacksChange={(nextRacks) => {
            if (onRacksChange) onRacksChange(nextRacks);
            else if (onOpenSectionsManager) onOpenSectionsManager();
          }}
        />
      )}
      {activeTab === 'submissions' && (
        <DailySubmissionsTab />
      )}
      {activeTab === 'database' && (
        <DatabaseAdminTab />
      )}
      {activeTab === 'live' && (
        <LiveDataTab />
      )}
    </>
  );

  if (asPage) {
    return (
      <div className="ss-page-wrap">
        <div className="ss-page-card">
          {content}
        </div>
      </div>
    );
  }

  return (
    <div className="overlay open overlay-fs" onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="form-card audit-card">
        <button className="tag-close" onClick={onClose} aria-label="Close">✕</button>
        {content}
      </div>
    </div>
  );
}

// =============================================================
// Backup tab — shows the latest backup status, the configured
// schedule, and a "Run backup now" button.  The actual backup is
// performed by `server/scripts/backup-to-drive.js` (Node) or
// `server/scripts/backup-to-drive.sh` (bash), driven by the daily
// Windows Task Scheduler entry "e-Malkhana Daily Backup".
//
// The Node script is also spawned by POST /api/backups/run when the
// admin clicks "Run backup now".
// =============================================================
function BackupTabContent(_props: {
  backup: any;
  backupLog: any[];
  busy: boolean;
  msg: { kind: 'ok' | 'error'; text: string } | null;
  onRun: () => void;
}) {
  const [schedTime, setSchedTime] = useState('02:00');
  const [schedEnabled, setSchedEnabled] = useState(true);
  const [schedTimezone, setSchedTimezone] = useState('Asia/Kolkata');
  const [driveFolderUrl, setDriveFolderUrl] = useState('https://drive.google.com/drive/folders/1gcQEnhcF9cXCYnURwYDnJt6mTzt2Ur2b');
  const [schedBusy, setSchedBusy] = useState(false);

  const [backups, setBackups] = useState<{ filename: string; size: number; createdAt: string }[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [backupRunning, setBackupRunning] = useState(false);
  const [driveUploading, setDriveUploading] = useState(false);
  const [gdriveBusy, setGdriveBusy] = useState(false);
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null);

  // Live IST server clock badge (updates every 30s)
  const getIstNow = () => new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date());
  const [serverClock, setServerClock] = useState(getIstNow);

  // Manual CI/CD Deployment state (webhook OR direct VM git pull + build + restart)
  const [deployEnabled, setDeployEnabled] = useState(false);
  const [deployMode, setDeployMode] = useState<'webhook' | 'vm' | 'disabled'>('disabled');
  const [deployBranch, setDeployBranch] = useState('main');
  const [deployCommit, setDeployCommit] = useState('');
  const [deployInProgress, setDeployInProgress] = useState(false);
  const [deployLastLog, setDeployLastLog] = useState('');
  const [deployNote, setDeployNote] = useState('');
  const [deployBusy, setDeployBusy] = useState(false);
  const [deployMsg, setDeployMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const fmtTime = (iso?: string) => iso
    ? new Date(iso).toLocaleString('en-IN', {
        day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: true,
      })
    : '—';

  const fmtSize = (bytes: number) => {
    if (!Number.isFinite(bytes)) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  async function loadSchedule() {
    try {
      const s = await api.systemBackupTimeGet();
      setSchedTime(s.value || '02:00');
      setSchedEnabled(!!s.enabled);
      if (s.timezone) setSchedTimezone(s.timezone);
      if (s.driveFolderUrl) setDriveFolderUrl(s.driveFolderUrl);
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    }
  }

  async function loadBackups() {
    setListLoading(true);
    try {
      const r = await api.systemBackupsList();
      setBackups(r.backups || []);
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
      setBackups([]);
    } finally {
      setListLoading(false);
    }
  }

  async function loadDeployStatus() {
    try {
      const r = await api.deployStatus();
      setDeployEnabled(!!r.enabled);
      setDeployMode(r.mode || (r.enabled ? 'webhook' : 'disabled'));
      if (r.branch) setDeployBranch(r.branch);
      setDeployCommit(r.commit || '');
      setDeployInProgress(!!r.inProgress);
      setDeployLastLog(r.lastLog || '');
      setDeployNote(r.note || '');
    } catch {
      setDeployEnabled(false);
      setDeployMode('disabled');
    }
  }

  useEffect(() => {
    loadSchedule();
    loadBackups();
    loadDeployStatus();
    const timer = window.setInterval(() => setServerClock(getIstNow()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  async function saveSchedule() {
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(schedTime)) {
      setToast({ kind: 'error', text: 'Enter a valid 24-hour time (HH:MM).' });
      return;
    }
    setSchedBusy(true); setToast(null);
    try {
      const r = await api.systemBackupTimeSet(schedTime);
      setSchedTime(r.value);
      setSchedEnabled(!!r.enabled);
      setToast({ kind: 'ok', text: `Schedule saved: ${r.value} (${r.timezone || schedTimezone}) daily.` });
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setSchedBusy(false);
    }
  }

  async function toggleSchedule() {
    const next = !schedEnabled;
    setSchedBusy(true); setToast(null);
    try {
      const r = await api.systemBackupToggle(next);
      setSchedEnabled(!!r.enabled);
      setToast({
        kind: 'ok',
        text: r.enabled
          ? `Automated backup ACTIVE (${r.value} ${r.timezone || schedTimezone}).`
          : 'Automated backup PAUSED.',
      });
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setSchedBusy(false);
    }
  }

  async function createBackupNow() {
    setBackupRunning(true); setToast(null);
    try {
      const r = await api.systemBackupRun();
      if (!r.success) {
        setToast({ kind: 'error', text: r.error || 'Backup failed.' });
      } else {
        setToast({
          kind: 'ok',
          text: `Backup created: ${r.filename} (${fmtSize(r.size || 0)}, ${r.tables ?? 0} tables, ${r.rows ?? 0} rows).`,
        });
        await loadBackups();
      }
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBackupRunning(false);
    }
  }

  async function handleDownload(filename: string) {
    setBusyFile(filename); setToast(null);
    try {
      await api.systemBackupDownload(filename);
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusyFile(null);
    }
  }

  async function handleUploadLatestToDrive() {
    if (!latest) {
      setToast({ kind: 'error', text: 'No local backup found yet. Click Create Backup Now first.' });
      return;
    }
    setDriveUploading(true); setToast(null);
    try {
      const r = await api.systemBackupUploadToDrive(latest.filename);
      if (!r.ok || !r.synced) {
        setToast({ kind: 'error', text: r.error || r.reason || 'Google Drive upload failed.' });
      } else {
        setToast({ kind: 'ok', text: `Uploaded to Google Drive: ${r.fileName || r.filename || latest.filename}` });
      }
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setDriveUploading(false);
    }
  }

  async function pullFromGdrive() {
    setGdriveBusy(true); setToast(null);
    try {
      const r = await api.systemBackupGdriveLatest();
      setToast({ kind: 'ok', text: `Downloaded latest backup from Google Drive: ${r.filename}` });
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setGdriveBusy(false);
    }
  }

  async function triggerDeploy() {
    if (!deployEnabled || deployInProgress) return;
    const modeLabel = deployMode === 'vm'
      ? `This will run git pull --ff-only origin ${deployBranch}, rebuild client/dist, and restart the VM server.`
      : 'This will trigger the configured deploy webhook to pull the latest code and restart.';
    if (!confirm(`Trigger deployment?\n\n${modeLabel}`)) return;
    setDeployBusy(true); setDeployMsg(null);
    try {
      const r = await api.deploy('manual deploy from Backup & Restore');
      if (!r.ok) {
        setDeployMsg({ kind: 'error', text: r.error || `HTTP ${r.status}` });
      } else {
        setDeployMsg({
          kind: r.accepted ? 'ok' : 'error',
          text: r.accepted
            ? (r.mode === 'vm'
                ? 'VM deploy started ✓ (git pull → build → restart). Logs will update in server/deploy.log.'
                : 'Deploy triggered ✓ (build will run on the host).')
            : `Hook responded HTTP ${r.status}: ${r.body || ''}`,
        });
        if (r.mode === 'vm') {
          setDeployInProgress(true);
          window.setTimeout(() => { loadDeployStatus(); }, 4000);
        }
      }
    } catch (e) {
      setDeployMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setDeployBusy(false);
    }
  }

  async function handleRestore(filename: string) {
    if (!confirm(`Restore database from "${filename}"?\n\nThis will replay the SQL dump into PostgreSQL using ON CONFLICT DO NOTHING and reset sequences.`)) return;
    setBusyFile(filename); setToast(null);
    try {
      const r = await api.systemBackupRestore(filename);
      if (!r.success) setToast({ kind: 'error', text: r.error || 'Restore failed.' });
      else setToast({ kind: 'ok', text: `Database restored from ${filename}.` });
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusyFile(null);
    }
  }

  async function handleDelete(filename: string) {
    if (!confirm(`Delete backup "${filename}" permanently? This cannot be undone.`)) return;
    setBusyFile(filename); setToast(null);
    try {
      await api.systemBackupDelete(filename);
      setToast({ kind: 'ok', text: `Deleted backup: ${filename}` });
      await loadBackups();
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusyFile(null);
    }
  }

  const latest = backups[0] || null;

  return (
    <div>
      <div className="ss5-toolbar">
        <div className="ss5-sub" style={{ margin: 0, flex: '1 1 280px' }}>
          Pure Node.js PostgreSQL backup (no <code>pg_dump</code> required) · FK-safe order · keeps latest <b>50</b> backups (30-day rotation).
        </div>
        <div className="ss5-toolbar-right">
          <a
            className="btn ghost ss5-btn-sm"
            href={driveFolderUrl}
            target="_blank"
            rel="noreferrer"
            title="Open Google Drive backups folder in a new tab"
          >
            📁 Open Drive Folder ↗
          </a>
          <button
            type="button"
            className="btn ghost ss5-btn-sm"
            onClick={createBackupNow}
            disabled={backupRunning}
          >
            {backupRunning ? 'Creating…' : '▶ Create Backup Now'}
          </button>
          <button
            type="button"
            className="btn ghost ss5-btn-sm"
            onClick={handleUploadLatestToDrive}
            disabled={driveUploading || backupRunning || !latest}
            title={latest ? `Upload ${latest.filename} to Google Drive` : 'Create a backup first'}
          >
            {driveUploading ? 'Uploading…' : '☁ Upload to Drive'}
          </button>
        </div>
      </div>

      {/* Stat Strip */}
      <div className="ss5-stat-strip">
        <div className="ss5-stat">
          <div className="ss5-stat-k">Latest Backup</div>
          <div className={`ss5-stat-v ${latest ? 'ok' : ''}`}>
            {latest ? fmtSize(latest.size) : 'None yet'}
          </div>
          {latest && (
            <div style={{ fontSize: 10.5, color: 'var(--slate-soft)', marginTop: 2 }}>
              {fmtTime(latest.createdAt)}
            </div>
          )}
        </div>
        <div className="ss5-stat">
          <div className="ss5-stat-k">Schedule ({schedTimezone})</div>
          <div className="ss5-stat-v" style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 13 }}>
            {schedTime} daily
          </div>
        </div>
        <div className="ss5-stat">
          <div className="ss5-stat-k">Automation</div>
          <div className={`ss5-stat-v ${schedEnabled ? 'ok' : 'fail'}`}>
            {schedEnabled ? 'Active' : 'Paused'}
          </div>
        </div>
        <div className="ss5-stat">
          <div className="ss5-stat-k">Saved Backups</div>
          <div className="ss5-stat-v" style={{ fontFamily: 'IBM Plex Mono, monospace' }}>
            {backups.length}
          </div>
        </div>
      </div>

      {/* Schedule Controls */}
      <div className="ss5-card" style={{ marginBottom: 12 }}>
        <div className="ss5-card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h4>Automated Backup Schedule</h4>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <span className="ss5-pill good" style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 11 }}>
              ● Server clock (IST) {serverClock}
            </span>
            <span
              className={`ss5-pill ${schedEnabled ? 'neutral' : 'warn'}`}
              style={{
                fontFamily: 'IBM Plex Mono, monospace',
                fontSize: 11,
                background: schedEnabled ? '#e8f0fe' : undefined,
                color: schedEnabled ? '#1a3b7c' : undefined,
                border: schedEnabled ? '1px solid #c6d8fa' : undefined,
              }}
            >
              Scheduled Job (IST) {schedTime}{schedEnabled ? '' : ' · Paused'}
            </span>
          </div>
        </div>
        <div style={{ padding: '10px 12px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink-navy)' }}>Daily Time (24h):</label>
            <input
              type="time"
              value={schedTime}
              onChange={e => setSchedTime(e.target.value)}
              disabled={schedBusy}
              style={{
                border: '1px solid var(--line)',
                borderRadius: 6,
                padding: '5px 9px',
                fontFamily: 'IBM Plex Mono, monospace',
                fontSize: 12.5,
                background: '#fff',
                color: 'var(--ink-navy)',
              }}
            />
            <button type="button" className="btn ghost ss5-btn-sm" onClick={saveSchedule} disabled={schedBusy}>
              {schedBusy ? 'Saving…' : 'Set Schedule'}
            </button>
          </div>
          <button
            type="button"
            className={`btn ghost ss5-btn-sm${schedEnabled ? ' danger' : ''}`}
            onClick={toggleSchedule}
            disabled={schedBusy}
          >
            {schedEnabled ? 'Turn Off Scheduled Backup' : 'Enable Schedule'}
          </button>
        </div>
      </div>

      {/* Quick Actions & Cloud Sync (aligned with HRMS Backups) */}
      <div className="ss5-card" style={{ marginBottom: 12 }}>
        <div className="ss5-card-head">
          <h4>Manual Data Backup &amp; Cloud Sync</h4>
        </div>
        <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <button
              type="button"
              className="btn ghost ss5-btn-sm"
              onClick={createBackupNow}
              disabled={backupRunning}
            >
              {backupRunning ? 'Creating…' : 'Create Manual Data Backup'}
            </button>
            <button
              type="button"
              className="btn ghost ss5-btn-sm"
              onClick={() => latest && handleDownload(latest.filename)}
              disabled={!latest || busyFile === latest?.filename}
              title={latest ? `Download ${latest.filename}` : 'No backup files available yet'}
            >
              {latest && busyFile === latest.filename ? 'Downloading…' : '↓ Download the latest backup to your computer'}
            </button>
            <button
              type="button"
              className="btn ghost ss5-btn-sm"
              onClick={pullFromGdrive}
              disabled={gdriveBusy}
            >
              {gdriveBusy ? 'Pulling from GDrive…' : '☁ Pull latest backup from GDrive'}
            </button>
          </div>
          <div style={{
            fontSize: 11.5,
            color: '#6b4e16',
            background: '#fdf6e7',
            border: '1px solid #f0dfb4',
            borderRadius: 6,
            padding: '6px 10px',
          }}>
            ℹ Backups are stored on the server and designated Google Drive folder.
          </div>
        </div>
      </div>

      {/* Manual CI/CD Deployment */}
      <div className="ss5-card" style={{ marginBottom: 12 }}>
        <div className="ss5-card-head" style={{ flexWrap: 'wrap', gap: 6 }}>
          <h4>Manual CI/CD Deployment</h4>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {deployCommit && (
              <span className="ss5-pill neutral" style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 11 }}>
                {deployBranch} @ {deployCommit}
              </span>
            )}
            <span className={`ss5-pill ${deployInProgress ? 'warn' : deployEnabled ? 'good' : 'neutral'}`}>
              {deployInProgress
                ? 'Deploying…'
                : deployMode === 'vm'
                  ? 'VM Direct'
                  : deployMode === 'webhook'
                    ? 'Hook Active'
                    : 'Local / Disabled'}
            </span>
          </div>
        </div>
        <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--slate-soft)' }}>
              {deployNote || 'Trigger the deployment pipeline manually (pull latest code from GitHub and restart).'}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn ghost ss5-btn-sm"
                onClick={loadDeployStatus}
                disabled={deployBusy}
              >
                ↻ Status
              </button>
              <button
                type="button"
                className="btn ss5-btn-sm"
                onClick={triggerDeploy}
                disabled={deployBusy || deployInProgress || !deployEnabled}
                style={{ background: deployEnabled && !deployInProgress ? undefined : '#9aa3b2' }}
              >
                {deployBusy || deployInProgress ? 'Deploying…' : '↻ Pull latest code and restart'}
              </button>
            </div>
          </div>
          {deployMsg && (
            <div className={`form-msg show ${deployMsg.kind === 'error' ? 'error' : 'ok'}`} style={{ margin: 0 }}>
              {deployMsg.text}
            </div>
          )}
          {deployLastLog && (
            <details style={{ marginTop: 2 }}>
              <summary style={{ fontSize: 11.5, color: 'var(--ink-navy)', cursor: 'pointer', fontWeight: 600 }}>
                Last Deploy Log (server/deploy.log)
              </summary>
              <pre style={{
                marginTop: 6,
                padding: '8px 10px',
                background: '#0f172a',
                color: '#e2e8f0',
                borderRadius: 6,
                fontSize: 11,
                fontFamily: 'IBM Plex Mono, monospace',
                maxHeight: 180,
                overflow: 'auto',
                whiteSpace: 'pre-wrap',
              }}>
                {deployLastLog}
              </pre>
            </details>
          )}
        </div>
      </div>

      {toast && (
        <div className={`form-msg show ${toast.kind === 'error' ? 'error' : 'ok'}`} style={{ marginBottom: 10 }}>
          {toast.text}
        </div>
      )}

      {/* Backups List Table */}
      <div className="ss5-card">
        <div className="ss5-card-head">
          <h4>Backups List <span className="ss5-pill neutral">{backups.length}</span></h4>
          <button type="button" className="btn ghost ss5-btn-sm" onClick={loadBackups} disabled={listLoading}>
            {listLoading ? 'Loading…' : '↻ Refresh'}
          </button>
        </div>
        <div className="ss5-table-wrap">
          {listLoading && backups.length === 0 ? (
            <div className="ss5-empty">Loading backups…</div>
          ) : backups.length === 0 ? (
            <div className="ss5-empty">
              No backups found yet. Click <b>▶ Create Backup Now</b> to generate your first `.sql.gz` backup.
            </div>
          ) : (
            <table className="ss5-tbl">
              <thead>
                <tr>
                  <th>Filename</th>
                  <th>Created Date / Time</th>
                  <th>File Size</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {backups.map(b => (
                  <tr key={b.filename}>
                    <td className="mono" style={{ fontWeight: 600, color: 'var(--ink-navy)' }}>{b.filename}</td>
                    <td className="mono nowrap" style={{ color: 'var(--slate-soft)' }}>{fmtTime(b.createdAt)}</td>
                    <td className="mono nowrap">{fmtSize(b.size)}</td>
                    <td className="nowrap">
                      <span className="actions">
                        <button
                          type="button"
                          className="btn ghost ss5-btn-sm"
                          disabled={busyFile === b.filename}
                          onClick={() => handleDownload(b.filename)}
                        >
                          ↓ Download
                        </button>
                        <button
                          type="button"
                          className="btn ghost ss5-btn-sm"
                          disabled={busyFile === b.filename}
                          onClick={() => handleRestore(b.filename)}
                        >
                          ↺ Restore
                        </button>
                        <button
                          type="button"
                          className="btn ghost ss5-btn-sm danger"
                          disabled={busyFile === b.filename}
                          onClick={() => handleDelete(b.filename)}
                        >
                          Delete
                        </button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
// =============================================================
// Live Data tab — developer power: search + modify case-property rows
// bypassing the date-lock (the portal's "Live Data Modification" /
// "Force Finalize" override).  Edits carry devOverride so a finalized
// day can still be corrected; every change is audit-logged.
// =============================================================
function LiveDataTab() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [firNo, setFirNo] = useState('');
  const [itemId, setItemId] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [searched, setSearched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null);
  // inline edit state: itemId -> { quantity, status, malkhanaLocation }
  const [edit, setEdit] = useState<Record<string, { quantity: string; status: string; malkhanaLocation: string }>>({});

  async function search() {
    setBusy(true); setMsg(null); setSearched(true);
    try {
      const r = await api.adminEntries({ from, to, firNo, itemId });
      setRows(r.rows || []);
      if ((r.rows || []).length === 0) setMsg({ kind: 'info', text: 'No matching entries.' });
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  function startEdit(r: any) {
    setEdit(e => ({ ...e, [r.itemId]: { quantity: r.quantity || '', status: r.status || '', malkhanaLocation: r.malkhanaLocation || '' } }));
  }
  function setField(id: string, k: 'quantity' | 'status' | 'malkhanaLocation', v: string) {
    setEdit(e => ({ ...e, [id]: { ...(e[id] || { quantity: '', status: '', malkhanaLocation: '' }), [k]: v } }));
  }

  async function save(id: string) {
    const f = edit[id]; if (!f) return;
    setBusy(true); setMsg(null);
    try {
      // Reuse the case-property save with devOverride so the date-lock is bypassed.
      const r: any = await api.saveCasePropertyOverride(id, { quantity: f.quantity, status: f.status, malkhanaLocation: f.malkhanaLocation }, []);
      if (!r.ok) setMsg({ kind: 'error', text: r.error || 'Save failed.' });
      else { setMsg({ kind: 'ok', text: `Saved ${id} (override).` }); setEdit(e => { const n = { ...e }; delete n[id]; return n; }); search(); }
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  async function del(id: string) {
    if (!confirm(`Dev-delete ${id}? This hard-deletes the case-property row + fields.`)) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api.adminEntryDelete(id);
      if (!r.ok) setMsg({ kind: 'error', text: r.error || 'Delete failed.' });
      else { setMsg({ kind: 'ok', text: `Deleted ${id}.` }); search(); }
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  return (
    <div>
      <div className="sub" style={{ marginBottom: 12 }}>
        Developer power — search + fix case-property entries <b>bypassing the daily submission lock</b>
        (Naib Court mistakes). Edits are audit-logged with a dev-override flag.
      </div>

      <div className="scan-bar" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span className="scan-label">From</span>
        <input type="text" placeholder="dd-mm-yyyy" value={from} onChange={e => setFrom(e.target.value)} style={{ width: 120 }} />
        <span className="scan-label">To</span>
        <input type="text" placeholder="dd-mm-yyyy" value={to} onChange={e => setTo(e.target.value)} style={{ width: 120 }} />
        <input type="text" placeholder="FIR/DD no (or part)" value={firNo} onChange={e => setFirNo(e.target.value)} style={{ width: 150 }} />
        <input type="text" placeholder="Item id (MK-…)" value={itemId} onChange={e => setItemId(e.target.value)} style={{ width: 150 }} />
        <button className="btn" onClick={search} disabled={busy}>🔍 Search</button>
        <button className="btn ghost" onClick={() => { setFrom(''); setTo(''); setFirNo(''); setItemId(''); setRows([]); setSearched(false); }}>Clear</button>
      </div>

      {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginTop: 8 }}>{msg.text}</div>}

      {searched && rows.length > 0 && (
        <table className="audit-log-table" style={{ marginTop: 12 }}>
          <thead>
            <tr><th>Item</th><th>FIR/DD</th><th>Receipt</th><th>Qty</th><th>Status</th><th>Location</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const e = edit[r.itemId];
              return (
                <tr key={r.itemId}>
                  <td style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 11 }}>{r.itemId}</td>
                  <td style={{ fontSize: 11.5 }}>{r.firNo}</td>
                  <td style={{ fontSize: 11.5 }}>{r.dateOfReceipt || '—'}</td>
                  {e ? (
                    <>
                      <td><input value={e.quantity} onChange={ev => setField(r.itemId, 'quantity', ev.target.value)} style={{ width: 70 }} /></td>
                      <td><input value={e.status} onChange={ev => setField(r.itemId, 'status', ev.target.value)} style={{ width: 90 }} /></td>
                      <td><input value={e.malkhanaLocation} onChange={ev => setField(r.itemId, 'malkhanaLocation', ev.target.value)} style={{ width: 110 }} /></td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <button className="btn ghost" style={{ fontSize: 11, padding: '3px 9px' }} disabled={busy} onClick={() => save(r.itemId)}>💾 Save</button>
                        <button className="btn ghost" style={{ fontSize: 11, padding: '3px 9px' }} onClick={() => startEdit(r)}>✕ Cancel</button>
                      </td>
                    </>
                  ) : (
                    <>
                      <td style={{ fontSize: 11.5 }}>{r.quantity || '—'}</td>
                      <td style={{ fontSize: 11.5 }}>{r.status}</td>
                      <td style={{ fontSize: 11.5 }}>{r.malkhanaLocation || '—'}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <button className="btn ghost" style={{ fontSize: 11, padding: '3px 9px' }} onClick={() => startEdit(r)}>✏️ Edit</button>
                        <button className="btn ghost" style={{ fontSize: 11, padding: '3px 9px', color: 'var(--seal-red)' }} onClick={() => del(r.itemId)}>🗑️</button>
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

// =============================================================
// Database Admin tab — cleanup + data integrity.  Mirrors the court
// portal's "Database Cleanup" + "Round Off Decimals" panels, scoped to
// e-Malkhana's REAL tables.  Destructive actions require an explicit
// confirm click; FULL SYSTEM WIPE additionally requires a typed "WIPE".
// `users` + `kv` are never cleared (operators stay logged in).
// =============================================================
function DatabaseAdminTab() {
  const [targets, setTargets] = useState<Record<string, { label: string; tables: string[]; rows: number }>>({});
  const [fullRows, setFullRows] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [wipeConfirm, setWipeConfirm] = useState('');
  const [deployEnabled, setDeployEnabled] = useState(false);
  const [deployMsg, setDeployMsg] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null);

  async function reload() {
    setLoading(true); setMsg(null);
    try {
      const r = await api.cleanupTargets();
      setTargets(r.targets || {});
      setFullRows(r.fullWipeRows || 0);
      const ds = await api.deployStatus();
      setDeployEnabled(ds.enabled);
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setLoading(false); }
  }
  useEffect(() => { reload(); /* eslint-disable-line */ }, []);

  async function run(target: string, label: string) {
    if (!confirm(`CLEAR ${label}?\n\nThis deletes the data and cannot be undone. A backup is recommended first.`)) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api.cleanupRun(target);
      if (!r.ok) setMsg({ kind: 'error', text: r.error || 'Cleanup failed.' });
      else { setMsg({ kind: 'ok', text: `Cleared ${r.cleared} row(s) from ${label}.` }); reload(); }
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  async function round() {
    if (!confirm('Round all decimal values to the nearest integer? Safe to run repeatedly.')) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api.roundDecimals();
      if (!r.ok) setMsg({ kind: 'error', text: r.error || 'Failed.' });
      else setMsg({ kind: 'ok', text: `Rounded ${r.touched} decimal value(s) to nearest integer.` });
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  async function wipe() {
    if (wipeConfirm.trim() !== 'WIPE') { setMsg({ kind: 'error', text: 'Type WIPE to confirm.' }); return; }
    if (!confirm('FULL SYSTEM WIPE — this clears ALL case/property/movement/inspection data (users + settings preserved). IRREVERSIBLE.')) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api.cleanupRun('FULL_SYSTEM_WIPE');
      if (!r.ok) setMsg({ kind: 'error', text: r.error || 'Wipe failed.' });
      else { setMsg({ kind: 'ok', text: `Wiped ${r.cleared} row(s). Users + settings preserved.` }); setWipeConfirm(''); reload(); }
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  async function deploy() {
    if (!deployEnabled) return;
    if (!confirm('Trigger deploy? This re-pulls from GitHub and re-deploys (no downtime on Vercel).')) return;
    setBusy(true); setDeployMsg(null);
    try {
      const r = await api.deploy('manual deploy from admin console');
      if (!r.ok) setDeployMsg({ kind: 'error', text: r.error || `HTTP ${r.status}` });
      else setDeployMsg({ kind: r.accepted ? 'ok' : 'error', text: r.accepted ? 'Deploy triggered ✓ (build will run on the host).' : `Hook responded HTTP ${r.status}: ${r.body || ''}` });
    } catch (e) { setDeployMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  return (
    <div>
      <div className="sub" style={{ marginBottom: 12 }}>
        Manual CI/CD — re-pull from GitHub and re-deploy without touching the operator laptop.
      </div>

      <div className="scan-bar" style={{ gap: 8, alignItems: 'center' }}>
        <button className="btn" onClick={deploy} disabled={busy || !deployEnabled} style={{ background: deployEnabled ? undefined : '#9aa3b2' }}>
          ⬇️ Pull Latest Code &amp; Restart Server
        </button>
        <span className="sub" style={{ fontSize: 11.5 }}>
          {deployEnabled ? 'Deploy hook active.' : 'Disabled — set DEPLOY_HOOK_URL on the host to enable.'}
        </span>
      </div>
      {deployMsg && <div className={`form-msg show ${deployMsg.kind}`} style={{ marginTop: 8 }}>{deployMsg.text}</div>}

      <div className="sub" style={{ margin: '22px 0 12px', borderTop: '1px solid var(--slate-line, #e2e6ee)', paddingTop: 14 }}>
        Clear redundant data while keeping core functionality. Every action is audit-logged and
        requires a confirm click. <b>Users &amp; settings are never touched.</b>
      </div>

      <h3 style={{ fontFamily: 'Rajdhani, sans-serif', color: 'var(--ink-navy)', fontSize: 14, margin: '4px 0 8px' }}>
        Clear Table Entries <span className="audit-tab-count">{Object.keys(targets).length}</span>
      </h3>
      {loading ? <div className="sub">Loading…</div> : (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 6, alignItems: 'center' }}>
          {Object.entries(targets).map(([k, t]) => (
            <div key={k} style={{ display: 'contents' }}>
              <div style={{ fontSize: 12.5 }}>
                {t.label} <span className="sub" style={{ fontSize: 11 }}>({t.rows} row{t.rows === 1 ? '' : 's'})</span>
              </div>
              <button className="btn ghost" style={{ fontSize: 11, padding: '3px 12px', color: 'var(--seal-red)' }}
                disabled={busy || t.rows === 0} onClick={() => run(k, t.label)}>Clear</button>
            </div>
          ))}
        </div>
      )}

      <h3 style={{ fontFamily: 'Rajdhani, sans-serif', color: 'var(--ink-navy)', fontSize: 14, margin: '18px 0 8px' }}>
        Data Integrity
      </h3>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn ghost" onClick={round} disabled={busy}>
          🔢 Round Off All Decimal Entries
        </button>
      </div>
      <div className="sub" style={{ fontSize: 11.5, marginTop: 6 }}>
        Scans number-type columns and rounds decimal values (3.5 → 4, 2.1 → 2) to the nearest integer. Idempotent.
      </div>

      <h3 style={{ fontFamily: 'Rajdhani, sans-serif', color: 'var(--seal-red)', fontSize: 14, margin: '18px 0 8px' }}>
        💣 Full System Wipe <span className="sub" style={{ fontSize: 11, color: 'var(--slate-soft)' }}>({fullRows} rows)</span>
      </h3>
      <div className="scan-bar" style={{ gap: 8 }}>
        <input
          placeholder='type WIPE to enable'
          value={wipeConfirm} onChange={e => setWipeConfirm(e.target.value)}
          style={{ flex: 1, minWidth: 160, fontFamily: 'IBM Plex Mono, monospace' }}
        />
        <button className="btn" style={{ background: 'var(--seal-red)', color: '#fff' }}
          disabled={busy || wipeConfirm.trim() !== 'WIPE'} onClick={wipe}>
          WIPE ALL DATA
        </button>
      </div>
      <div className="sub" style={{ fontSize: 11.5, marginTop: 6 }}>
        Clears every data table (cases, property, movements, inspections, FIR/DD master, audit log, item types, BNS sections, submission ledger). Users &amp; key-value settings are preserved so you stay logged in.
      </div>

      {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginTop: 10 }}>{msg.text}</div>}
    </div>
  );
}

// =============================================================
// Daily Submission tab — lock / finalize the Malkhana register for a
// given day.  Mirrors the court portal's "Daily Submissions" power:
// once a day is FINALIZED, case-property edits for that receipt date
// are blocked (unless a dev uses the override).  A merely LOCKED day
// stays editable (ready-for-review).  "Force Finalize" bypasses any
// gating requirement (the portal's dev power).
// =============================================================
function DailySubmissionsTab() {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const [date, setDate] = useState(today);
  const [note, setNote] = useState('');
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);

  async function reload() {
    setLoading(true);
    try { const r = await api.submissionsList(60); setRows(r.submissions || []); }
    catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setLoading(false); }
  }
  useEffect(() => { reload(); /* eslint-disable-line */ }, []);

  async function act(action: 'lock' | 'finalize' | 'reopen') {
    if (!date) { setMsg({ kind: 'error', text: 'Pick a date.' }); return; }
    if (action === 'finalize' && !force && !confirm('Finalize this day? After finalize, edits for this date are locked unless a dev uses override.')) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api.submissionSet(date, action, { note: note.trim() || undefined, force: action === 'finalize' ? force : undefined });
      if (!r.ok) setMsg({ kind: 'error', text: r.error || 'Failed.' });
      else { setMsg({ kind: 'ok', text: `Day ${r.date} → ${r.status}${action === 'finalize' && force ? ' (forced)' : ''}.` }); setNote(''); reload(); }
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  async function remove(id: number) {
    if (!confirm('Delete this ledger entry? The day becomes editable again.')) return;
    try { const r = await api.submissionDelete(id); if (r.ok) reload(); else setMsg({ kind: 'error', text: r.error || 'Delete failed.' }); }
    catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
  }

  const stamp = (s?: string) => s
    ? new Date(s).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true })
    : '—';

  return (
    <div>
      <div className="sub" style={{ marginBottom: 12 }}>
        Lock or finalize the daily Malkhana register by date. A <b>Locked</b> day is ready
        for review but still editable. A <b>Finalized</b> day is signed off — case-property
        edits for that receipt date are blocked (a developer can force-edit via override).
      </div>

      <div className="scan-bar" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span className="scan-label">Date</span>
        <input type="date" value={date} max={today} onChange={e => setDate(e.target.value)} style={{ width: 170 }} />
        <input
          placeholder="Optional note (e.g. SHO sign-off)"
          value={note} onChange={e => setNote(e.target.value)}
          style={{ flex: '1 1 200px', minWidth: 180 }}
        />
      </div>

      <div className="form-actions" style={{ marginTop: 8 }}>
        <button className="btn ghost" onClick={() => act('lock')} disabled={busy}>🔒 Lock</button>
        <button className="btn" onClick={() => act('finalize')} disabled={busy}>✅ Finalize</button>
        <button className="btn ghost" onClick={() => act('reopen')} disabled={busy}>↺ Reopen</button>
        <label className="audit-chip" style={{ marginLeft: 'auto', cursor: 'pointer' }} title="Bypass gating — dev power (portal: Force Finalize)">
          <input type="checkbox" checked={force} onChange={e => setForce(e.target.checked)} /> Force finalize
        </label>
      </div>

      {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginTop: 8 }}>{msg.text}</div>}

      <h3 style={{ fontFamily: 'Rajdhani, sans-serif', color: 'var(--ink-navy)', fontSize: 14, margin: '18px 0 8px' }}>
        Ledger <span className="audit-tab-count">{rows.length}</span>
      </h3>
      {loading ? (
        <div className="sub">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="sub">No days locked or finalized yet.</div>
      ) : (
        <table className="audit-log-table">
          <thead>
            <tr><th>Date</th><th>Status</th><th>By</th><th>When</th><th></th></tr>
          </thead>
          <tbody>
            {rows.map((r: any) => (
              <tr key={r.id}>
                <td style={{ fontFamily: 'IBM Plex Mono, monospace', fontSize: 12 }}>{r.date}</td>
                <td>
                  <span className={`stamp ${r.status === 'finalized' ? 'disposed' : r.status === 'locked' ? 'expert' : 'malkhana'}`}>
                    {r.status}
                  </span>
                </td>
                <td style={{ fontSize: 11.5 }}>{r.finalizedBy || r.lockedBy || '—'}</td>
                <td style={{ fontSize: 11.5, color: 'var(--slate-soft)' }}>{stamp(r.finalizedAt || r.lockedAt)}</td>
                <td style={{ textAlign: 'right' }}>
                  <button className="btn ghost" style={{ fontSize: 11, padding: '3px 9px', color: 'var(--seal-red)' }}
                    onClick={() => remove(r.id)}>🗑️</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// =============================================================
// Item Type Fields manager — the spec's "Form Builder".  Lets an admin
          // configure, per Malkhana section (Narcotics / Weapons / Cash & Documents /
          // Vehicle / Biological), the popup fields that appear when an MM registers
          // an item of that type.  Add / edit / delete / reorder without coding.
          // =============================================================
          // Item Type Fields — now a full Category-of-Item MANAGER.
          // The "Category of Item" master is DB-backed (item_categories),
          // so the admin can: add / edit / delete a category AND add /
          // edit / delete / reorder the columns (fields) inside each
          // category.  Register -> New Case Property reads the SAME table,
          // so edits show up live at registration.
          // =============================================================
          function ItemTypeFieldsManager() {
          const [cats, setCats]         = useState<CategoryOfItem[]>([]);
          const [loading, setLoading]   = useState(false);
          const [busy, setBusy]         = useState(false);
          const [msg, setMsg]           = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

          // which category tab is active (by id)
          const [tab, setTab]           = useState<string>('');

          // category editor (add new / edit existing).  null = closed.
          const [catDraft, setCatDraft] = useState<{ id?: string; label: string; sectionLetter: string; subTypeLabel: string; subTypeControl: 'select' | 'radio'; subTypes: string[]; } | null>(null);

          // field editor (add / edit) for the active category.  null = closed.
          const [fieldDraft, setFieldDraft] = useState<{ key?: string; label: string; type: 'text'|'number'|'select'|'date'|'time'; options: string; unit: string; placeholder: string; required: boolean; } | null>(null);

          const active = cats.find(c => c.id === tab);

          async function reload() {
            try { const list = await api.itemCategories(); setCats(list); }
            catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
          }
          useEffect(() => {
            setLoading(true); setMsg(null);
            api.itemCategories().then(list => { setCats(list); if (!tab && list[0]) setTab(list[0].id); })
              .catch(e => setMsg({ kind: 'error', text: (e as Error).message }))
              .finally(() => setLoading(false));
          }, []); // eslint-disable-line react-hooks/exhaustive-deps

          // ---------- category CRUD ----------
          function openAddCat() {
            setCatDraft({ label: '', sectionLetter: 'A', subTypeLabel: '', subTypeControl: 'select', subTypes: [] });
          }
          function openEditCat(c: CategoryOfItem) {
            setCatDraft({ id: c.id, label: c.label, sectionLetter: c.sectionLetter,
              subTypeLabel: c.subTypeLabel || '', subTypeControl: c.subTypeControl || 'select',
              subTypes: [...(c.subTypes || [])] });
          }
          // --- sub-type helpers (operate on catDraft.subTypes, save on Save) ---
          function addSubType() {
            setCatDraft(d => d ? { ...d, subTypes: [...d.subTypes, ''] } : d);
          }
          function moveSubType(idx: number, dir: -1 | 1) {
            setCatDraft(d => {
              if (!d) return d;
              const arr = [...d.subTypes];
              const ni = idx + dir;
              if (ni < 0 || ni >= arr.length) return d;
              [arr[idx], arr[ni]] = [arr[ni], arr[idx]];
              return { ...d, subTypes: arr };
            });
          }
          function patchSubType(idx: number, value: string) {
            setCatDraft(d => {
              if (!d) return d;
              const arr = [...d.subTypes];
              arr[idx] = value;
              return { ...d, subTypes: arr };
            });
          }
          function deleteSubType(idx: number) {
            setCatDraft(d => d ? { ...d, subTypes: d.subTypes.filter((_, i) => i !== idx) } : d);
          }
          async function saveCat() {
            if (!catDraft) return;
            const id = catDraft.id || slug(catDraft.label);
            // Clean sub-types: trim + drop empty + dedupe (preserving first occurrence order)
            const seen = new Set<string>();
            const cleanSubs = catDraft.subTypes.map(s => s.trim()).filter(s => {
              if (!s) return false;
              const k = s.toLowerCase();
              if (seen.has(k)) return false;
              seen.add(k);
              return true;
            });
            const payload: any = {
              id,
              label: catDraft.label.trim(),
              sectionLetter: catDraft.sectionLetter,
              subTypeLabel: catDraft.subTypeLabel.trim() || null,
              subTypeControl: catDraft.subTypeControl,
              subTypes: cleanSubs,
            };
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory(payload);
              await reload();
              if (!catDraft.id) setTab(id);
              setCatDraft(null);
              setMsg({ kind: 'ok', text: `Saved category "${payload.label}".` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }
          async function toggleCatActive(c: CategoryOfItem) {
            const nextActive = c.active === false;
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory({ id: c.id, active: nextActive });
              await reload();
              setMsg({
                kind: 'ok',
                text: `Part ${c.code || c.sectionLetter} (${c.label}) is now ${nextActive ? 'ACTIVE (visible in registration)' : 'INACTIVE (hidden from registration)'}.`,
              });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }
          async function deleteCat(c: CategoryOfItem) {
            if ((c.count || 0) > 0) {
              setMsg({ kind: 'error', text: `Cannot delete "${c.label}" — ${c.count} case(s) use this category. Disable it instead.` });
              return;
            }
            if (!confirm(`Delete category "Part ${c.code || c.sectionLetter} · ${c.label}"? This also removes its columns.`)) return;
            setBusy(true); setMsg(null);
            try {
              await api.deleteItemCategory(c.id);
              await reload();
              if (tab === c.id) setTab(cats.find(x => x.id !== c.id)?.id || '');
              setMsg({ kind: 'ok', text: `Deleted "${c.label}".` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }

          // Move the active category up/down within the same section.
          // Reorders by swapping sortOrder with the neighbour and persists.
          async function moveCat(c: CategoryOfItem, dir: -1 | 1) {
            // Build the ordered list of categories in the SAME section as `c`,
            // using the persisted sort_order (fall back to the displayed order).
            const inSection = cats
              .filter(x => x.sectionLetter === c.sectionLetter)
              .slice()
              .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id));
            const i = inSection.findIndex(x => x.id === c.id);
            const ni = i + dir;
            if (i < 0 || ni < 0 || ni >= inSection.length) return;
            const a = inSection[i];
            const b = inSection[ni];
            // Swap by re-stamping both with a clean (10-spaced) sort_order so the
            // unique value avoids any drift from previous edits.
            const newOrderA = ni * 10;
            const newOrderB = i * 10;
            setBusy(true); setMsg(null);
            try {
              await Promise.all([
                api.upsertItemCategory({ id: a.id, sortOrder: newOrderA }),
                api.upsertItemCategory({ id: b.id, sortOrder: newOrderB }),
              ]);
              await reload();
              setMsg({ kind: 'ok', text: `Moved "${a.label}" ${dir === -1 ? 'up' : 'down'}.` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }

          // ---------- field (column) CRUD for the active category ----------
          function openAddField() { setFieldDraft({ label: '', type: 'text', options: '', unit: '', placeholder: '', required: false }); }
          function openEditField(f: CategoryFieldDef) {
            setFieldDraft({ key: f.key, label: f.label, type: f.type, options: (f.options || []).join(', '), unit: f.unit || '', placeholder: f.placeholder || '', required: !!f.required });
          }
          async function saveField() {
            if (!active || !fieldDraft) return;
            const key = fieldDraft.key || slug(fieldDraft.label);
            const options = fieldDraft.type === 'select'
              ? fieldDraft.options.split(',').map(s => s.trim()).filter(Boolean) : undefined;
            const trimmedLabel = fieldDraft.label.trim();
            if (!trimmedLabel) { setMsg({ kind: 'error', text: 'Column label is required.' }); return; }
            const trimmedUnit = fieldDraft.unit.trim();
            const trimmedPlaceholder = fieldDraft.placeholder.trim();
            const fields = [...(active.fields || [])];
            const idx = fields.findIndex(f => f.key === key);
            const newField: CategoryFieldDef = {
              key, label: trimmedLabel, type: fieldDraft.type, options,
              placeholder: trimmedPlaceholder || undefined,
              unit: trimmedUnit || undefined,
              required: fieldDraft.required || undefined,
            };
            if (idx >= 0) fields[idx] = newField; else fields.push(newField);
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory({
                id: active.id,
                label: active.label,
                sectionLetter: active.sectionLetter,
                subTypes: active.subTypes || [],
                fields,
              });
              await reload();
              setFieldDraft(null);
              setMsg({ kind: 'ok', text: `Saved column "${newField.label}" for "${active.label}".` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }
          async function deleteField(f: CategoryFieldDef) {
            if (!active) return;
            if (!confirm(`Delete column "${f.label}" from "${active.label}"?`)) return;
            const fields = (active.fields || []).filter(x => x.key !== f.key);
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory({
                id: active.id,
                label: active.label,
                sectionLetter: active.sectionLetter,
                subTypes: active.subTypes || [],
                fields,
              });
              await reload();
              setMsg({ kind: 'ok', text: `Deleted column "${f.label}".` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }
          async function moveField(f: CategoryFieldDef, dir: -1 | 1) {
            if (!active) return;
            const fields = [...(active.fields || [])];
            const i = fields.findIndex(x => x.key === f.key);
            const ni = i + dir;
            if (i < 0 || ni < 0 || ni >= fields.length) return;
            [fields[i], fields[ni]] = [fields[ni], fields[i]];
            setBusy(true);
            try { await api.upsertItemCategory({ id: active.id, fields }); await reload(); }
            catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }

          function slug(s: string) {
            return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'cat';
          }

          // quick inline add states (side-by-side layout)
          const [newCatName, setNewCatName] = useState('');
          const [addingSub, setAddingSub]   = useState(false);
          const [newSubName, setNewSubName] = useState('');
          const [newFldLabel, setNewFldLabel] = useState('');
          const [newFldType, setNewFldType]   = useState<'text'|'number'|'select'|'date'|'time'>('text');
          const [newFldReq, setNewFldReq]     = useState(false);

          async function quickAddCat() {
            const label = newCatName.trim();
            if (!label) return;
            const id = slug(label);
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory({ id, label, sectionLetter: 'A', subTypes: [], fields: [] });
              await reload();
              setTab(id);
              setNewCatName('');
              setMsg({ kind: 'ok', text: `Added category "${label}".` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }

          async function quickAddSub() {
            if (!active) return;
            const name = newSubName.trim();
            if (!name) return;
            const existing = active.subTypes || [];
            if (existing.some(s => s.toLowerCase() === name.toLowerCase())) {
              setMsg({ kind: 'error', text: `"${name}" already exists.` });
              return;
            }
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory({
                id: active.id,
                label: active.label,
                sectionLetter: active.sectionLetter,
                subTypes: [...existing, name],
                fields: active.fields || [],
              });
              await reload();
              setNewSubName('');
              setAddingSub(false);
              setMsg({ kind: 'ok', text: `Added "${name}" to ${active.label}.` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }

          async function quickDeleteSub(sub: string) {
            if (!active) return;
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory({
                id: active.id,
                label: active.label,
                sectionLetter: active.sectionLetter,
                subTypes: (active.subTypes || []).filter(s => s !== sub),
                fields: active.fields || [],
              });
              await reload();
              setMsg({ kind: 'ok', text: `Removed "${sub}".` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }

          async function quickAddField() {
            if (!active) return;
            const label = newFldLabel.trim();
            if (!label) return;
            const key = slug(label);
            const fields = [...(active.fields || [])];
            if (fields.some(f => f.key === key)) {
              setMsg({ kind: 'error', text: `Field "${label}" already exists.` });
              return;
            }
            fields.push({ key, label, type: newFldType, required: newFldReq || undefined });
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory({
                id: active.id,
                label: active.label,
                sectionLetter: active.sectionLetter,
                subTypes: active.subTypes || [],
                fields,
              });
              await reload();
              setNewFldLabel('');
              setNewFldType('text');
              setNewFldReq(false);
              setMsg({ kind: 'ok', text: `Added field "${label}" to ${active.label}.` });
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }

          async function toggleFieldReq(key: string) {
            if (!active) return;
            const fields = (active.fields || []).map(f => f.key === key ? { ...f, required: !f.required } : f);
            setBusy(true); setMsg(null);
            try {
              await api.upsertItemCategory({
                id: active.id,
                label: active.label,
                sectionLetter: active.sectionLetter,
                subTypes: active.subTypes || [],
                fields,
              });
              await reload();
            } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
            finally { setBusy(false); }
          }

          return (
          <div className="msi-wrap">
            {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginBottom: 12 }}>{msg.text}</div>}

            {loading ? (
              <div className="ss5-empty">Loading categories…</div>
            ) : (
              <div className="msi-card">
                {/* LEFT: Categories list */}
                <section className="msi-col msi-col-left">
                  <div className="msi-col-head">
                    <span className="msi-col-label">1. Item Categories ({cats.length})</span>
                  </div>

                  <div className="msi-list">
                    {cats.map((c) => {
                      const isActive = c.id === tab;
                      const isEnabled = c.active !== false;
                      const deletable = (c.count || 0) === 0;
                      const inSection = cats
                        .filter(x => x.sectionLetter === c.sectionLetter && (x.active !== false) === isEnabled)
                        .slice()
                        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id));
                      const sIdx = inSection.findIndex(x => x.id === c.id);
                      return (
                        <div
                          key={c.id}
                          className={`msi-sec-row${isActive ? ' active' : ''}${!isEnabled ? ' is-inactive' : ''}`}
                          onClick={() => { setTab(c.id); setAddingSub(false); }}
                        >
                          <div className="msi-sec-main">
                            <div className="msi-sec-name">Part {c.code || c.sectionLetter} · {c.label}</div>
                            <div className="msi-sec-meta" style={{ fontSize: 10.5, opacity: 0.78, marginTop: 1 }}>
                              {(c.subTypes || []).length} types · {(c.fields || []).length} fields
                              {!isEnabled ? ' · Inactive' : ''}
                            </div>
                          </div>
                          <div className="msi-row-acts" onClick={e => e.stopPropagation()}>
                            <button
                              type="button"
                              className={`msi-icon-btn msi-status-btn${isEnabled ? ' on' : ' off'}`}
                              title={isEnabled
                                ? `Active — click to disable Part ${c.code || c.sectionLetter}`
                                : `Inactive — click to enable Part ${c.code || c.sectionLetter}`}
                              aria-label={isEnabled ? `Disable ${c.label}` : `Enable ${c.label}`}
                              disabled={busy}
                              onClick={() => toggleCatActive(c)}
                            >
                              <span className={`msi-status-dot${isEnabled ? ' on' : ' off'}`} />
                            </button>
                            <button type="button" className="msi-icon-btn" title="Move up" disabled={busy || sIdx <= 0} onClick={() => moveCat(c, -1)}>↑</button>
                            <button type="button" className="msi-icon-btn" title="Move down" disabled={busy || sIdx < 0 || sIdx >= inSection.length - 1} onClick={() => moveCat(c, 1)}>↓</button>
                            <button type="button" className="msi-icon-btn" title="Edit category" disabled={busy} onClick={() => openEditCat(c)}>✎</button>
                            <button
                              type="button"
                              className="msi-icon-btn del"
                              title={deletable ? 'Delete category' : `Cannot delete — ${c.count} case(s) use this category`}
                              disabled={busy || !deletable}
                              onClick={() => deleteCat(c)}
                            >×</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <div className="msi-add-bar">
                    <input
                      value={newCatName}
                      onChange={e => setNewCatName(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') quickAddCat(); }}
                      placeholder="New category name…"
                      disabled={busy}
                    />
                    <button type="button" className="btn small" onClick={quickAddCat} disabled={busy || !newCatName.trim()}>+ Add</button>
                  </div>
                </section>

                {/* RIGHT: Airy Sheet (Sub-Types / Item Types pills + Registration Form Fields table) */}
                <section className="msi-col msi-col-right msi-sheet">
                  {!active ? (
                    <div className="msi-empty" style={{ padding: 24 }}>Select a category on the left to manage its item types and registration fields.</div>
                  ) : (
                    <>
                      <div className="msi-sheet-head" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, flexWrap: 'wrap' }}>
                        <div>
                          <div className="msi-col-title">{active.label}</div>
                          <div className="msi-sheet-meta">
                            Loads automatically when selected in <b>Category of Item</b> during Registration
                          </div>
                        </div>
                        <button type="button" className="btn ghost ss5-btn-sm" onClick={() => openEditCat(active)} disabled={busy}>
                          Edit Details
                        </button>
                      </div>

                      {/* Sub-Types / Item Types */}
                      <div className="msi-block">
                        <div className="msi-sec-banner">
                          <span className="msi-sec-banner-title">Category Items</span>
                          <span className="msi-sec-banner-cnt">{(active.subTypes || []).length} {(active.subTypes || []).length === 1 ? 'type' : 'types'}</span>
                        </div>
                        <div className="msi-chips">
                          {(active.subTypes || []).map(sub => (
                            <span key={sub} className="msi-chip">
                              <span>{sub}</span>
                              <button type="button" disabled={busy} title={`Remove "${sub}"`} onClick={() => quickDeleteSub(sub)}>×</button>
                            </span>
                          ))}
                          {addingSub ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <input
                                className="msi-chip-input"
                                value={newSubName}
                                onChange={e => setNewSubName(e.target.value)}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    if (newSubName.trim()) quickAddSub();
                                  }
                                  if (e.key === 'Escape') { setAddingSub(false); setNewSubName(''); }
                                }}
                                placeholder="Type name + Enter"
                                autoFocus
                                disabled={busy}
                              />
                              <button
                                type="button"
                                className="msi-icon-btn ok"
                                title="Add item"
                                disabled={busy || !newSubName.trim()}
                                onMouseDown={e => e.preventDefault()}
                                onClick={quickAddSub}
                              >✓</button>
                              <button
                                type="button"
                                className="msi-icon-btn"
                                title="Cancel"
                                disabled={busy}
                                onClick={() => { setAddingSub(false); setNewSubName(''); }}
                              >✕</button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="msi-chip-add"
                              disabled={busy}
                              onClick={() => { setAddingSub(true); setNewSubName(''); }}
                            >+ Add type</button>
                          )}
                        </div>
                      </div>

                      {/* Registration Form Fields */}
                      <div className="msi-block">
                        <div className="msi-sec-banner">
                          <span className="msi-sec-banner-title">Category Form Fields</span>
                          <span className="msi-sec-banner-cnt">{(active.fields || []).length} {(active.fields || []).length === 1 ? 'field' : 'fields'}</span>
                        </div>

                        {(active.fields || []).length === 0 ? (
                          <div className="msi-empty" style={{ padding: '10px 0' }}>No custom registration fields yet for this category.</div>
                        ) : (
                          <div className="msi-fld-scroll">
                            <table className="msi-fld-tbl">
                              <thead>
                                <tr>
                                  <th>Field Label</th>
                                  <th style={{ width: 98 }}>Type</th>
                                  <th style={{ width: 96 }}>Required</th>
                                  <th style={{ width: 120, textAlign: 'right' }}>Actions</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(active.fields || []).map((f, i) => (
                                  <tr key={f.key}>
                                    <td>
                                      <b>{f.label}</b>
                                      {f.unit && <span className="msi-fld-unit"> ({f.unit})</span>}
                                      {f.options && f.options.length > 0 && (
                                        <div style={{ fontSize: 10.5, color: 'var(--slate-soft)' }}>{f.options.join(' / ')}</div>
                                      )}
                                    </td>
                                    <td><span className="msi-type-badge">{f.type}</span></td>
                                    <td>
                                      <button
                                        type="button"
                                        className={`msi-req-btn${f.required ? ' on' : ''}`}
                                        disabled={busy}
                                        onClick={() => toggleFieldReq(f.key)}
                                      >
                                        {f.required ? 'Required' : 'Optional'}
                                      </button>
                                    </td>
                                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                      <button type="button" className="msi-icon-btn" title="Move up" onClick={() => moveField(f, -1)} disabled={busy || i === 0}>↑</button>
                                      <button type="button" className="msi-icon-btn" title="Move down" onClick={() => moveField(f, 1)} disabled={busy || i === (active.fields || []).length - 1}>↓</button>
                                      <button type="button" className="msi-icon-btn" title="Edit field" onClick={() => openEditField(f)} disabled={busy}>✎</button>
                                      <button type="button" className="msi-rm-link" style={{ marginLeft: 4 }} onClick={() => deleteField(f)} disabled={busy}>×</button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}

                        <div className="msi-add-field-row">
                          <input
                            value={newFldLabel}
                            onChange={e => setNewFldLabel(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') quickAddField(); }}
                            placeholder="+ Add field (e.g. Seal Number)"
                            disabled={busy}
                          />
                          <select
                            value={newFldType}
                            onChange={e => setNewFldType(e.target.value as 'text'|'number'|'select'|'date'|'time')}
                            disabled={busy}
                          >
                            <option value="text">Text</option>
                            <option value="number">Number</option>
                            <option value="select">Dropdown</option>
                            <option value="date">Date</option>
                            <option value="time">Time</option>
                          </select>
                          <label className="msi-chk">
                            <input
                              type="checkbox"
                              checked={newFldReq}
                              onChange={e => setNewFldReq(e.target.checked)}
                              disabled={busy}
                            />
                            Required
                          </label>
                          <button
                            type="button"
                            className="btn small"
                            onClick={quickAddField}
                            disabled={busy || !newFldLabel.trim()}
                          >Add Field</button>
                        </div>
                      </div>
                    </>
                  )}
                </section>
              </div>
            )}

            {fieldDraft && active && (
              <div className="ss5-drawer" style={{ marginTop: 12 }}>
                <div className="ss5-toolbar" style={{ marginBottom: 0 }}>
                  <b style={{ fontSize: 12.5, color: 'var(--ink-navy)' }}>{fieldDraft.key ? `Edit field — ${fieldDraft.label || fieldDraft.key}` : `+ Add field to ${active.label}`}</b>
                  <div className="actions">
                    <button className="btn ghost ss5-btn-sm" type="button" onClick={() => setFieldDraft(null)} disabled={busy}>Cancel</button>
                    <button className="btn ss5-btn-sm" type="button" onClick={saveField} disabled={busy}>{busy ? 'Saving…' : 'Save Field'}</button>
                  </div>
                </div>
                <div className="ss5-drawer-grid">
                  <label>Field Label
                    <input value={fieldDraft.label} onChange={e => setFieldDraft(d => d && { ...d, label: e.target.value })} placeholder="e.g. Gross Weight" />
                  </label>
                  <label>Input Type
                    <select value={fieldDraft.type} onChange={e => setFieldDraft(d => d && { ...d, type: e.target.value as any })}>
                      <option value="text">Text</option>
                      <option value="number">Number</option>
                      <option value="select">Select (dropdown)</option>
                      <option value="date">Date</option>
                      <option value="time">Time</option>
                    </select>
                  </label>
                  <label>Unit
                    <input value={fieldDraft.unit} onChange={e => setFieldDraft(d => d && { ...d, unit: e.target.value })} placeholder="e.g. g/kg, Rs., ml" />
                  </label>
                  <label>Placeholder hint
                    <input value={fieldDraft.placeholder} onChange={e => setFieldDraft(d => d && { ...d, placeholder: e.target.value })} placeholder="e.g. 250 g / 1.2 kg" />
                  </label>
                </div>
                {fieldDraft.type === 'select' && (
                  <label>Dropdown options (comma-separated)
                    <input value={fieldDraft.options} onChange={e => setFieldDraft(d => d && { ...d, options: e.target.value })} placeholder="e.g. Cash, Fake Currency, Papers" />
                  </label>
                )}
                <label style={{ flexDirection: 'row', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={fieldDraft.required} onChange={e => setFieldDraft(d => d && { ...d, required: e.target.checked })} />
                  <span>Required at registration</span>
                </label>
              </div>
            )}

            {catDraft && (
              <div className="ss5-drawer" style={{ marginTop: 12 }}>
                <div className="ss5-toolbar" style={{ marginBottom: 0 }}>
                  <b style={{ fontSize: 12.5, color: 'var(--ink-navy)' }}>{catDraft.id ? `Edit category — ${catDraft.label}` : 'Add new category'}</b>
                  <div className="actions">
                    <button className="btn ghost ss5-btn-sm" type="button" onClick={() => setCatDraft(null)} disabled={busy}>Cancel</button>
                    <button className="btn ss5-btn-sm" type="button" onClick={saveCat} disabled={busy}>{busy ? 'Saving…' : 'Save Category'}</button>
                  </div>
                </div>
                <div className="ss5-drawer-grid">
                  <label>Category Label
                    <input value={catDraft.label} onChange={e => setCatDraft(d => d && { ...d, label: e.target.value })} placeholder="e.g. Explosives" />
                  </label>
                  <label>Malkhana Section
                    <select value={catDraft.sectionLetter} onChange={e => setCatDraft(d => d && { ...d, sectionLetter: e.target.value })}>
                      {SECTION_LETTERS.map(l => <option key={l} value={l}>Part {l}</option>)}
                    </select>
                  </label>
                  <label>Sub-Type Label
                    <input value={catDraft.subTypeLabel} onChange={e => setCatDraft(d => d && { ...d, subTypeLabel: e.target.value })} placeholder="e.g. Explosive Type" />
                  </label>
                  <label>Sub-Type Control
                    <select value={catDraft.subTypeControl} onChange={e => setCatDraft(d => d && { ...d, subTypeControl: e.target.value as any })}>
                      <option value="select">Dropdown</option>
                      <option value="radio">Radio</option>
                    </select>
                  </label>
                </div>
                <div style={{ borderTop: '1px dashed var(--line)', paddingTop: 8 }}>
                  <div className="ss5-toolbar" style={{ marginBottom: 6 }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--slate-soft)', textTransform: 'uppercase' }}>Sub-Types ({catDraft.subTypes.length})</span>
                    <button type="button" className="btn ghost ss5-btn-sm" onClick={addSubType} disabled={busy}>+ Add sub-type</button>
                  </div>
                  {catDraft.subTypes.map((s, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--slate-soft)', width: 22 }}>#{i + 1}</span>
                      <input className="ss5-inline-input" value={s} onChange={e => patchSubType(i, e.target.value)} placeholder={`Sub-Type ${i + 1}`} />
                      <button type="button" className="ss5-btn-icon" disabled={i === 0} onClick={() => moveSubType(i, -1)}>↑</button>
                      <button type="button" className="ss5-btn-icon" disabled={i === catDraft.subTypes.length - 1} onClick={() => moveSubType(i, 1)}>↓</button>
                      <button type="button" className="ss5-btn-icon danger" onClick={() => deleteSubType(i)}>×</button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          );
          }
          const SECTION_LETTERS = ['A', 'B', 'C', 'D', 'E'];

// =============================================================
// Movement Logs manager — add, edit, and remove rows from the
// persisted movement log.  The same rows are read by the case
// timeline (`CasePropertyDetail`) and the register's Last
// Movement Date column, so a change here reflects everywhere
// immediately.  Uses the System-Settings-only
// /api/movement-logs CRUD endpoints (the case-detail flow is
// unchanged).  Every write is recorded in the audit log under
// the signed-in MM's ID.
// =============================================================
type MovementDraft = {
  caseId: string;
  fromLocation: string;
  toLocation: string;
  movedBy: string;
  timestamp: string;     // datetime-local string (YYYY-MM-DDTHH:MM)
  purpose: string;
  docRef: string;
  status: string;        // optional case status set by this movement (e.g. 'In Malkhana')
};

// Status options for the movement's optional "Set case status" column.
const MOVEMENT_STATUSES: CaseStatus[] = [
  'Seized', 'Expert Opinion Pending', 'In Malkhana',
  'With FSL', 'In Court', 'Disposed', 'Transfer',
];

function emptyMovementDraft(): MovementDraft {
  return {
    caseId: '',
    fromLocation: '',
    toLocation: '',
    movedBy: '',
    timestamp: '',
    purpose: '',
    docRef: '',
    status: '',
  };
}

function toLocalInput(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  // datetime-local needs YYYY-MM-DDTHH:MM in LOCAL time, not UTC.
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function fmtMovementTime(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
    timeZone: 'Asia/Kolkata',
  });
}

function MovementLogsManager() {
  const [rows, setRows]       = useState<MovementLogRow[] | null>(null);
  const [cases, setCases]     = useState<CaseRow[]>([]);
  const [busy, setBusy]       = useState(false);
  const [msg, setMsg]         = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [filter, setFilter]   = useState('');
  const [editing, setEditing] = useState<{ id: number; draft: MovementDraft } | null>(null);
  const [creating, setCreating] = useState<MovementDraft | null>(null);

  async function reload() {
    try {
      const [list, caseList] = await Promise.all([api.movementLogs(), api.cases()]);
      setRows(list);
      setCases(caseList);
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
  }
  useEffect(() => { reload(); }, []);

  const filtered = (rows || []).filter(r => {
    if (!filter.trim()) return true;
    const f = filter.toLowerCase();
    return (r.caseId || '').toLowerCase().includes(f)
        || (r.fromLocation || '').toLowerCase().includes(f)
        || (r.toLocation || '').toLowerCase().includes(f)
        || (r.movedBy || '').toLowerCase().includes(f)
        || (r.purpose || '').toLowerCase().includes(f)
        || (r.docRef || '').toLowerCase().includes(f);
  });

  function startEdit(r: MovementLogRow) {
    setEditing({ id: r.id, draft: {
      caseId: r.caseId,
      fromLocation: r.fromLocation || '',
      toLocation: r.toLocation || '',
      movedBy: r.movedBy || '',
      timestamp: toLocalInput(r.timestamp),
      purpose: r.purpose || '',
      docRef: r.docRef || '',
      status: r.status || '',
    } });
    setCreating(null);
    setMsg(null);
  }
  function cancelDraft() {
    setCreating(null);
    setEditing(null);
  }
  function patchDraft(d: MovementDraft, field: keyof MovementDraft, value: string): MovementDraft {
    return { ...d, [field]: value };
  }
  function validate(d: MovementDraft): string | null {
    if (!d.caseId.trim())   return 'Case is required.';
    if (!d.toLocation.trim()) return 'To location is required.';
    if (!d.movedBy.trim())    return 'Moved by is required.';
    if (d.timestamp) {
      const t = new Date(d.timestamp);
      if (Number.isNaN(t.getTime())) return 'Timestamp must be a valid date and time.';
    }
    return null;
  }
  async function saveCreate() {
    if (!creating) return;
    const err = validate(creating);
    if (err) { setMsg({ kind: 'error', text: err }); return; }
    setBusy(true); setMsg(null);
    try {
      const ts = fromLocalInput(creating.timestamp);
      const created = await api.createMovementLog({
        caseId: creating.caseId.trim(),
        fromLocation: creating.fromLocation.trim(),
        toLocation: creating.toLocation.trim(),
        movedBy: creating.movedBy.trim(),
        purpose: creating.purpose.trim(),
        docRef: creating.docRef.trim(),
        ...(creating.status.trim() ? { status: creating.status.trim() } : {}),
        ...(ts ? { timestamp: ts } : {}),
      });
      setRows(prev => prev ? [created, ...prev] : [created]);
      setCreating(null);
      setMsg({ kind: 'ok', text: `Logged movement #${created.id}.` });
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }
  async function saveEdit() {
    if (!editing) return;
    const err = validate(editing.draft);
    if (err) { setMsg({ kind: 'error', text: err }); return; }
    setBusy(true); setMsg(null);
    try {
      const ts = fromLocalInput(editing.draft.timestamp);
      const updated = await api.updateMovementLog(editing.id, {
        caseId: editing.draft.caseId.trim(),
        fromLocation: editing.draft.fromLocation.trim(),
        toLocation: editing.draft.toLocation.trim(),
        movedBy: editing.draft.movedBy.trim(),
        purpose: editing.draft.purpose.trim(),
        docRef: editing.draft.docRef.trim(),
        ...(editing.draft.status.trim() ? { status: editing.draft.status.trim() } : {}),
        ...(ts ? { timestamp: ts } : {}),
      });
      setRows(prev => prev ? prev.map(r => r.id === updated.id ? updated : r) : [updated]);
      setEditing(null);
      setMsg({ kind: 'ok', text: `Updated movement #${updated.id}.` });
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }
  async function removeRow(r: MovementLogRow) {
    if (!confirm(`Delete movement #${r.id} (${r.fromLocation || 'New'} → ${r.toLocation || '—'}) for case ${r.caseId}? This is permanent and will also be removed from the case timeline.`)) return;
    setBusy(true); setMsg(null);
    try {
      await api.deleteMovementLog(r.id);
      setRows(prev => prev ? prev.filter(x => x.id !== r.id) : prev);
      setMsg({ kind: 'ok', text: `Deleted movement #${r.id}.` });
    } catch (e) { setMsg({ kind: 'error', text: (e as Error).message }); }
    finally { setBusy(false); }
  }

  // Render the form used by both create and edit.
  function renderForm(d: MovementDraft, onChange: (next: MovementDraft) => void) {
    return (
      <div className="itemtype-add" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 8 }}>
        <div className="sub" style={{ margin: 0 }}>Movement details</div>
        <label className="sub" style={{ margin: 0 }}>Case</label>
        <select value={d.caseId} onChange={e => onChange(patchDraft(d, 'caseId', e.target.value))}>
          <option value="">— pick a case —</option>
          {cases.map(c => (
            <option key={c.id} value={c.id}>{c.id} · {c.itemType}</option>
          ))}
        </select>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <div>
            <label className="sub" style={{ margin: 0 }}>From</label>
            <input value={d.fromLocation} onChange={e => onChange(patchDraft(d, 'fromLocation', e.target.value))} placeholder="Previous location (optional — auto-fills if blank)" />
          </div>
          <div>
            <label className="sub" style={{ margin: 0 }}>To</label>
            <input value={d.toLocation} onChange={e => onChange(patchDraft(d, 'toLocation', e.target.value))} placeholder="e.g. Malkhana — Part B" />
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <div>
            <label className="sub" style={{ margin: 0 }}>Moved By</label>
            <input value={d.movedBy} onChange={e => onChange(patchDraft(d, 'movedBy', e.target.value))} placeholder="Officer name" />
          </div>
          <div>
            <label className="sub" style={{ margin: 0 }}>Timestamp</label>
            <input type="datetime-local" value={d.timestamp} onChange={e => onChange(patchDraft(d, 'timestamp', e.target.value))} />
          </div>
        </div>
        <label className="sub" style={{ margin: 0 }}>Purpose</label>
        <input value={d.purpose} onChange={e => onChange(patchDraft(d, 'purpose', e.target.value))} placeholder="e.g. Seizure check-in, FSL dispatch" />
        <label className="sub" style={{ margin: 0 }}>Set case status</label>
        <select value={d.status} onChange={e => onChange(patchDraft(d, 'status', e.target.value))}>
          <option value="">— no change —</option>
          {MOVEMENT_STATUSES.map(s => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <label className="sub" style={{ margin: 0 }}>Doc Ref</label>
        <input value={d.docRef} onChange={e => onChange(patchDraft(d, 'docRef', e.target.value))} placeholder="e.g. SM-2026-0214" />
      </div>
    );
  }

  return (
    <div>
      <div className="sub" style={{ marginBottom: 12 }}>
        Read-only <b>movement log history</b> across all cases. New movements are recorded directly from each Case Property page or QR Scan.
      </div>

      <div className="scan-bar">
        <span className="scan-label">Filter</span>
        <input
          placeholder="Filter by case, location, officer, purpose, or doc ref…"
          value={filter}
          onChange={e => setFilter(e.target.value)}
        />
        <button className="btn ghost" type="button" onClick={reload}>Refresh</button>
      </div>

      {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginTop: 8 }}>{msg.text}</div>}

      <div className="audit-list" style={{ marginTop: 10 }}>
        {rows === null
          ? <div className="sub" style={{ padding: 14 }}>Loading movement logs…</div>
          : filtered.length === 0
            ? <div className="sub" style={{ padding: 14, textAlign: 'center' }}>
                {rows.length === 0
                  ? 'No movement logs yet. Log a movement from a Case Property page.'
                  : 'No movement logs match the current filter.'}
              </div>
            : filtered.map(r => (
                <div key={r.id} className="audit-row tone-info">
                  <div className="audit-row-left">
                    <span className="audit-action tone-info">#{r.id}</span>
                    <span className="audit-target">{r.caseId}</span>
                  </div>
                  <div className="audit-row-right">
                    <span className="audit-detail">
                      <b>{r.fromLocation && r.fromLocation !== '—' ? r.fromLocation : 'New'}</b>
                      <span style={{ color: 'var(--slate-soft)', margin: '0 6px' }}>→</span>
                      <b>{r.toLocation || '—'}</b>
                      {r.purpose ? <> · <i>{r.purpose}</i></> : null}
                      {r.docRef ? <> · doc: {r.docRef}</> : null}
                    </span>
                  </div>
                  <div className="audit-row-foot">
                    <span className="audit-user-name">by {r.movedBy || '—'} · {fmtMovementTime(r.timestamp)}</span>
                  </div>
                </div>
              ))
        }
      </div>

      <div className="form-actions">
        <button className="btn ghost" onClick={reload}>Refresh</button>
      </div>
    </div>
  );
}


// =============================================================================
// Movement Types manager — admin CRUD for the "Move to status" vocabulary.
// Drives the Change Status dropdown, the Register filter, the Dashboard
// tiles, and the validation gate on every case PATCH.  Admins can add,
// rename, reorder, soft-delete, and tweak default location / purpose /
// allowed-next statuses here.  The seven seeded rows are flagged
// `isSystem` and cannot be deleted (only renamed + deactivated).
// =============================================================================
function MovementTypesManager() {
  const [rows, setRows]           = useState<MovementType[] | null>(null);
  const [caseCounts, setCaseCounts] = useState<Record<string, number>>({});
  const [showInactive, setShowInactive] = useState(false);
  const [busy, setBusy]           = useState(false);
  const [msg, setMsg]             = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const [editing, setEditing]     = useState<{ id: number; draft: MovementTypeDraft } | null>(null);
  const [creating, setCreating]   = useState<MovementTypeDraft | null>(null);
  const [delTarget, setDelTarget] = useState<MovementType | null>(null);

  function reload() {
    setBusy(true);
    Promise.all([
      api.movementTypes('all'),
      api.cases().catch(() => [] as CaseRow[]),
    ]).then(([list, cases]) => {
      const counts: Record<string, number> = {};
      for (const c of cases as any[]) {
        const k = String(c.status || '').toLowerCase();
        counts[k] = (counts[k] || 0) + 1;
      }
      setRows(list);
      setCaseCounts(counts);
      setMsg(null);
    }).catch(e => setMsg({ kind: 'error', text: (e as Error).message }))
      .finally(() => setBusy(false));
  }

  useEffect(() => { reload(); }, []);

  const visible = useMemo(() => {
    if (!rows) return [];
    const list = showInactive ? rows : rows.filter(r => r.active !== false);
    return [...list].sort((a, b) =>
      (a.sortOrder || 0) - (b.sortOrder || 0) ||
      (a.id || 0) - (b.id || 0)
    );
  }, [rows, showInactive]);

  function startEdit(m: MovementType) {
    setEditing({ id: m.id, draft: rowToDraft(m) });
    setCreating(null);
  }
  function cancelEdit() { setEditing(null); }
  async function saveEdit() {
    if (!editing) return;
    const d = editing.draft;
    const err = validateDraft(d);
    if (err) { setMsg({ kind: 'error', text: err }); return; }
    setBusy(true); setMsg(null);
    try {
      await api.updateMovementType(editing.id, draftToPatch(d));
      setEditing(null);
      setMsg({ kind: 'ok', text: `Updated "${d.name}".` });
      await reload();
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally { setBusy(false); }
  }

  function startCreate() {
    const maxSort = (rows || []).reduce((m, r) => Math.max(m, r.sortOrder || 0), 0);
    setCreating({
      name: '', defaultLocation: '', defaultPurpose: '',
      next: [], sortOrder: maxSort + 10, active: true,
    });
    setEditing(null);
  }
  async function saveCreate() {
    if (!creating) return;
    const err = validateDraft(creating);
    if (err) { setMsg({ kind: 'error', text: err }); return; }
    setBusy(true); setMsg(null);
    try {
      await api.createMovementType(draftToPatch(creating));
      setCreating(null);
      setMsg({ kind: 'ok', text: `Added "${creating.name}".` });
      await reload();
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally { setBusy(false); }
  }

  async function toggleActive(m: MovementType) {
    if (m.isSystem && m.active) {
      const count = caseCounts[m.name.toLowerCase()] || 0;
      if (count > 0) {
        setMsg({ kind: 'error', text: `Cannot deactivate "${m.name}" — ${count} case(s) still use it. Move them first.` });
        return;
      }
    }
    setBusy(true); setMsg(null);
    try {
      await api.updateMovementType(m.id, { active: !m.active });
      setMsg({ kind: 'ok', text: `${m.active ? 'Deactivated' : 'Reactivated'} "${m.name}".` });
      await reload();
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally { setBusy(false); }
  }

  async function doDelete() {
    if (!delTarget) return;
    setBusy(true); setMsg(null);
    try {
      await api.deleteMovementType(delTarget.id);
      setMsg({ kind: 'ok', text: `Removed "${delTarget.name}".` });
      setDelTarget(null);
      await reload();
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally { setBusy(false); }
  }

  function shift(m: MovementType, dir: -1 | 1) {
    if (!rows) return;
    const sorted = [...rows].sort((a, b) =>
      (a.sortOrder || 0) - (b.sortOrder || 0) || (a.id || 0) - (b.id || 0)
    );
    const idx = sorted.findIndex(r => r.id === m.id);
    const swap = sorted[idx + dir];
    if (!swap) return;
    const aSort = m.sortOrder || 0;
    const bSort = swap.sortOrder || 0;
    setBusy(true);
    Promise.all([
      api.updateMovementType(m.id,   { sortOrder: bSort }),
      api.updateMovementType(swap.id, { sortOrder: aSort }),
    ]).then(() => reload())
      .catch(e => setMsg({ kind: 'error', text: (e as Error).message }))
      .finally(() => setBusy(false));
  }

  function renderRow(m: MovementType) {
    const isEditing = editing && editing.id === m.id;
    const count = caseCounts[m.name.toLowerCase()] || 0;
    const draft = isEditing ? editing!.draft : null;
    const inert = !m.active;

    return (
      <div key={m.id} className={`settings-row${inert ? ' inert' : ''}`}>
        <div className="settings-row-head">
          <div className="settings-row-title">
            {isEditing ? (
              <input
                className="settings-inline-input"
                value={draft!.name}
                maxLength={80}
                onChange={e => setEditing({ id: m.id, draft: { ...draft!, name: e.target.value } })}
                placeholder="Status name"
              />
            ) : (
              <>
                <b>{m.name}</b>
                {m.isSystem && <span className="badge built-in" title="Seeded by the system — cannot be deleted">built-in</span>}
                {!m.active && <span className="badge inactive">inactive</span>}
                <span className="muted small"> · used by {count} case{count === 1 ? '' : 's'}</span>
              </>
            )}
          </div>
          <div className="settings-row-actions">
            {!isEditing && (
              <>
                <button type="button" className="btn ghost sm" onClick={() => shift(m, -1)} disabled={busy} title="Move up">↑</button>
                <button type="button" className="btn ghost sm" onClick={() => shift(m, 1)}  disabled={busy} title="Move down">↓</button>
                <button type="button" className="btn ghost sm" onClick={() => startEdit(m)} disabled={busy}>Edit</button>
                <button type="button" className="btn ghost sm" onClick={() => toggleActive(m)} disabled={busy}>
                  {m.active ? 'Deactivate' : 'Reactivate'}
                </button>
                <button
                  type="button"
                  className="btn ghost sm danger"
                  onClick={() => setDelTarget(m)}
                  disabled={busy || m.isSystem}
                  title={m.isSystem ? 'Built-in statuses cannot be deleted' : 'Delete this movement type'}
                >Delete</button>
              </>
            )}
            {isEditing && (
              <>
                <button type="button" className="btn ghost sm" onClick={cancelEdit} disabled={busy}>Cancel</button>
                <button type="button" className="btn sm" onClick={saveEdit} disabled={busy}>Save</button>
              </>
            )}
          </div>
        </div>

        {isEditing && draft && (
          <div className="settings-row-body">
            <label>Default location
              <input value={draft.defaultLocation} maxLength={200}
                onChange={e => setEditing({ id: m.id, draft: { ...draft, defaultLocation: e.target.value } })}
                placeholder="e.g. Malkhana, FSL Madhuban" />
            </label>
            <label>Default purpose
              <input value={draft.defaultPurpose} maxLength={200}
                onChange={e => setEditing({ id: m.id, draft: { ...draft, defaultPurpose: e.target.value } })}
                placeholder="e.g. Returned to malkhana" />
            </label>
            <label>Allowed next statuses
              <NextChips
                all={visible}
                selected={draft.next}
                exclude={m.name}
                onChange={next => setEditing({ id: m.id, draft: { ...draft, next } })}
              />
            </label>
          </div>
        )}

        {!isEditing && (
          <div className="settings-row-body compact">
            <span className="mt-meta">
              <span className="mt-label">Location:</span>
              <span className="mt-value">{m.defaultLocation || <em>(none)</em>}</span>
            </span>
            <span className="mt-meta">
              <span className="mt-label">Purpose:</span>
              <span className="mt-value">{m.defaultPurpose || <em>(none)</em>}</span>
            </span>
            {Array.isArray(m.next) && m.next.length > 0 && (
              <span className="mt-meta">
                <span className="mt-label">Next:</span>
                <span className="mt-value">{m.next.join(', ')}</span>
              </span>
            )}
          </div>
        )}
      </div>
    );
  }

  if (rows === null) {
    return <div className="ss5-empty">Loading movement types…</div>;
  }
  void renderRow;

  return (
    <div>
      <div className="ss5-toolbar">
        <div className="ss5-sub" style={{ margin: 0, flex: '1 1 260px' }}>
          Configure Move-to-status vocabulary and allowed transition flow.
        </div>
        <div className="ss5-toolbar-right">
          <label className="settings-toggle" style={{ fontSize: 12 }}>
            <input type="checkbox" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} />
            Show inactive
          </label>
          <button type="button" className="btn ghost ss5-btn-sm" onClick={reload} disabled={busy}>↻ Refresh</button>
          <button type="button" className="btn ss5-btn-sm" onClick={startCreate} disabled={busy || !!creating}>+ Add movement type</button>
        </div>
      </div>

      {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginBottom: 8 }}>{msg.text}</div>}

      {creating && (
        <div className="ss5-drawer" style={{ marginTop: 0, marginBottom: 10 }}>
          <div className="ss5-toolbar" style={{ marginBottom: 0 }}>
            <b style={{ fontSize: 12.5, color: 'var(--ink-navy)' }}>New movement type</b>
            <div className="actions">
              <button type="button" className="btn ghost ss5-btn-sm" onClick={() => setCreating(null)} disabled={busy}>Cancel</button>
              <button type="button" className="btn ss5-btn-sm" onClick={saveCreate} disabled={busy}>Add</button>
            </div>
          </div>
          <div className="ss5-drawer-grid">
            <label>Name
              <input value={creating.name} maxLength={80}
                onChange={e => setCreating({ ...creating, name: e.target.value })}
                placeholder="e.g. With Police Custody" />
            </label>
            <label>Default location
              <input value={creating.defaultLocation} maxLength={200}
                onChange={e => setCreating({ ...creating, defaultLocation: e.target.value })}
                placeholder="e.g. Police Lines" />
            </label>
            <label>Default purpose
              <input value={creating.defaultPurpose} maxLength={200}
                onChange={e => setCreating({ ...creating, defaultPurpose: e.target.value })}
                placeholder="e.g. Handed over for investigation" />
            </label>
            <label>Allowed next statuses
              <NextChips
                all={visible}
                selected={creating.next}
                exclude={creating.name}
                onChange={next => setCreating({ ...creating, next })}
              />
            </label>
          </div>
        </div>
      )}

      <div className="ss5-card">
        <div className="ss5-table-wrap">
          {visible.length === 0 ? (
            <div className="ss5-empty">No movement types match the current filter.</div>
          ) : (
            <table className="ss5-tbl">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Default Location</th>
                  <th>Default Purpose</th>
                  <th>Allowed Next</th>
                  <th>Cases</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {visible.map(m => {
                  const isEditing = editing && editing.id === m.id;
                  const draft = isEditing ? editing!.draft : null;
                  const count = caseCounts[m.name.toLowerCase()] || 0;
                  const inert = !m.active;
                  return (
                    <tr key={m.id} className={inert ? 'inert' : undefined}>
                      <td className="nowrap">
                        {isEditing && draft ? (
                          <input className="ss5-inline-input" style={{ minWidth: 120 }} value={draft.name} maxLength={80}
                            onChange={e => setEditing({ id: m.id, draft: { ...draft, name: e.target.value } })} />
                        ) : (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                            <b style={{ color: 'var(--ink-navy)' }}>{m.name}</b>
                            {m.isSystem && <span className="ss5-pill info">built-in</span>}
                            {!m.active && <span className="ss5-pill bad">inactive</span>}
                          </div>
                        )}
                      </td>
                      <td>
                        {isEditing && draft ? (
                          <input className="ss5-inline-input" value={draft.defaultLocation} maxLength={200}
                            onChange={e => setEditing({ id: m.id, draft: { ...draft, defaultLocation: e.target.value } })}
                            placeholder="Default location" />
                        ) : (m.defaultLocation || <span style={{ color: 'var(--slate-soft)' }}>—</span>)}
                      </td>
                      <td>
                        {isEditing && draft ? (
                          <input className="ss5-inline-input" value={draft.defaultPurpose} maxLength={200}
                            onChange={e => setEditing({ id: m.id, draft: { ...draft, defaultPurpose: e.target.value } })}
                            placeholder="Default purpose" />
                        ) : (m.defaultPurpose || <span style={{ color: 'var(--slate-soft)' }}>—</span>)}
                      </td>
                      <td style={{ minWidth: 160 }}>
                        {isEditing && draft ? (
                          <NextChips
                            all={visible}
                            selected={draft.next}
                            exclude={m.name}
                            onChange={next => setEditing({ id: m.id, draft: { ...draft, next } })}
                          />
                        ) : Array.isArray(m.next) && m.next.length > 0 ? (
                          <div className="ss5-next-pills">
                            {m.next.map(n => <span key={n} className="ss5-pill neutral">{n}</span>)}
                          </div>
                        ) : (
                          <span style={{ fontSize: 11, color: 'var(--slate-soft)' }}>Terminal</span>
                        )}
                      </td>
                      <td className="mono nowrap"><b>{count}</b></td>
                      <td className="nowrap">
                        <span className="actions">
                          {isEditing ? (
                            <>
                              <button type="button" className="btn ghost ss5-btn-sm" onClick={cancelEdit} disabled={busy}>Cancel</button>
                              <button type="button" className="btn ss5-btn-sm" onClick={saveEdit} disabled={busy}>Save</button>
                            </>
                          ) : (
                            <>
                              <button type="button" className="ss5-btn-icon" onClick={() => shift(m, -1)} disabled={busy} title="Move up">↑</button>
                              <button type="button" className="ss5-btn-icon" onClick={() => shift(m, 1)} disabled={busy} title="Move down">↓</button>
                              <button type="button" className="btn ghost ss5-btn-sm" onClick={() => startEdit(m)} disabled={busy}>Edit</button>
                              <button type="button" className="btn ghost ss5-btn-sm" onClick={() => toggleActive(m)} disabled={busy}>
                                {m.active ? 'Off' : 'On'}
                              </button>
                              {!m.isSystem && (
                                <button type="button" className="btn ghost ss5-btn-sm danger" onClick={() => setDelTarget(m)} disabled={busy}>Del</button>
                              )}
                            </>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {delTarget && (
        <div className="overlay open" onClick={e => {
          if (e.target === e.currentTarget && !busy) setDelTarget(null);
        }}>
          <div className="form-card confirm">
            <h3>Delete movement type?</h3>
            <div className="sub">
              This permanently removes <b>{delTarget.name}</b>. Cases that currently
              use this status must be moved to a different status first.
            </div>
            <div className="form-actions">
              <button type="button" className="btn ghost" onClick={() => setDelTarget(null)} disabled={busy}>Cancel</button>
              <button type="button" className="btn danger" onClick={doDelete} disabled={busy}>Delete</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface MovementTypeDraft {
  name: string;
  defaultLocation: string;
  defaultPurpose: string;
  next: string[];
  sortOrder: number;
  active: boolean;
}

function rowToDraft(m: MovementType): MovementTypeDraft {
  return {
    name:            m.name,
    defaultLocation: m.defaultLocation || '',
    defaultPurpose:  m.defaultPurpose  || '',
    next:            Array.isArray(m.next) ? m.next : [],
    sortOrder:       m.sortOrder || 0,
    active:          m.active !== false,
  };
}

function draftToPatch(d: MovementTypeDraft) {
  return {
    name:            d.name.trim(),
    defaultLocation: d.defaultLocation,
    defaultPurpose:  d.defaultPurpose,
    next:            d.next,
    sortOrder:       d.sortOrder,
    active:          d.active,
  };
}

function validateDraft(d: MovementTypeDraft): string | null {
  const n = (d.name || '').trim();
  if (!n) return 'Name is required';
  if (n.length > 80) return 'Name must be 80 characters or fewer';
  return null;
}

function NextChips(props: {
  all: MovementType[];
  selected: string[];
  exclude: string;
  onChange: (next: string[]) => void;
}) {
  const candidates = props.all.filter(r =>
    r.active !== false && r.name !== props.exclude);
  function toggle(name: string) {
    const has = props.selected.includes(name);
    const next = has ? props.selected.filter(n => n !== name) : [...props.selected, name];
    props.onChange(next);
  }
  return (
    <div className="chip-row">
      {candidates.length === 0
        ? <span className="muted small">No other statuses available.</span>
        : candidates.map(r => {
            const on = props.selected.includes(r.name);
            return (
              <button
                key={r.id}
                type="button"
                className={`chip${on ? ' on' : ''}`}
                onClick={() => toggle(r.name)}
                title={on ? 'Click to remove' : 'Click to add'}
              >{r.name}</button>
            );
          })
      }
      <span className="muted small" style={{ marginLeft: 8 }}>
        {props.selected.length === 0
          ? '(empty = any active status)'
          : `${props.selected.length} selected`}
      </span>
    </div>
  );
}
