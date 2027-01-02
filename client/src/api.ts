import type {
  DashboardData,
  CaseRow,
  AlertRow,
  MovementRow,
  MovementLogRow,
  AlertConfig,
  NewCaseInput,
  ScanInput,
  User,
  UploadResult,
  AuditEntry,
  BnsSection,
  ItemType,
  ItemTypeField,
  SectionMeta,
  FirMaster,
  CasePropertyData,
  InspectionReport,
  InspectionMeta,
  CategoryOfItem,
  MovementType,
  Split,
  RegisterLinkStatus,
} from './types';

const base = '/api';

// The currently signed-in MM.  Set this from App.tsx on login/logout so that
// every write request automatically carries an X-MM-Id header for the audit
// log.  Defaults to "anonymous" when no one is signed in.
let currentMmId: string = 'anonymous';
let currentMmStation: string = '';
export function setCurrentMm(id: string, station: string = '') {
  currentMmId = (id || 'anonymous').toUpperCase();
  currentMmStation = String(station || '').trim();
}
export function getCurrentMm() { return resolveMmId(); }
export function getCurrentMmStation() { return currentMmStation; }

function readStoredUser(): any | null {
  try {
    const raw = localStorage.getItem('emalkhana_user_v1');
    if (raw) {
      const exp = Number(localStorage.getItem('emalkhana_session_expiry_v1') || '0');
      if (!exp || Date.now() <= exp) return JSON.parse(raw);
    }
  } catch { /* ignore storage errors */ }
  try {
    const raw = sessionStorage.getItem('emalkhana_user_v1');
    if (raw) return JSON.parse(raw);
  } catch { /* ignore storage errors */ }
  return null;
}

function resolveMmId(): string {
  if (currentMmId && currentMmId !== 'anonymous') return currentMmId;
  const u = readStoredUser();
  if (u?.id) return String(u.id).toUpperCase();
  return currentMmId || 'anonymous';
}

function resolveMmStation(): string {
  if (currentMmStation) return currentMmStation;
  const u = readStoredUser();
  if (u && (u.station || u.policeStation)) return String(u.station || u.policeStation).trim();
  return currentMmStation || '';
}

// Cold-start retry: a fresh Vercel function instance can take 1-3s to
// load the Postgres mirror (boot IIFE + Neon HTTP roundtrip).  During that
// window the audit middleware in server.js may throw "before boot()" and
// the API returns 500.  We retry GETs on that specific error a few times
// with a small backoff so the user sees the page load, not a flash of
// red text.  Writes are NOT retried — those should be idempotent on the
// server, not retried from the client (would risk double-PATCH / double-
// POST / double-DELETE).
function isColdStartError(status: number, body: any): boolean {
  if (status !== 500) return false;
  const msg = (body && body.error) || (typeof body === 'string' ? body : '');
  // Function crashed at module-load (Vercel returns an HTML
  // "FUNCTION_INVOCATION_FAILED" page, not JSON) — treat that as a
  // cold-start transient too so we retry instead of showing "500: undefined".
  const isHtml = typeof msg === 'string' && /function_invocation_failed|server error has occurred/i.test(msg);
  if (isHtml) return true;
  return typeof msg === 'string' && (
    msg.includes('before boot()') ||
    msg.includes('boot still in progress') ||
    msg.includes('cold start') ||
    msg.includes('boot_failed')
  );
}

async function get<T>(path: string): Promise<T> {
  const MAX_RETRIES = 3;
  for (let attempt = 0; ; attempt++) {
    const mmId = resolveMmId();
    const mmStation = resolveMmStation();
    const res = await fetch(`${base}${path}`, {
      headers: { 'X-MM-Id': mmId, 'X-MM-Name': mmId, 'X-MM-Station': mmStation },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let parsed: any = null; try { parsed = JSON.parse(text); } catch { parsed = text; }
      if (attempt < MAX_RETRIES - 1 && isColdStartError(res.status, parsed)) {
        // 1.2s, 2.4s, 4.8s — small backoff so the boot can finish.
        await new Promise(r => setTimeout(r, 1200 * Math.pow(2, attempt)));
        continue;
      }
      const detail = (parsed && parsed.error) || (typeof parsed === 'string' ? parsed : JSON.stringify(parsed));
      throw new ApiError('GET', path, res.status, parsed, detail);
    }
    return res.json() as Promise<T>;
  }
}

export class ApiError extends Error {
  status: number;
  body: any;
  constructor(method: string, path: string, status: number, body: any, detailOverride?: string) {
    const detail = detailOverride || (body && typeof body === 'object' && body.error)
      ? body.error
      : (typeof body === 'string' ? body : JSON.stringify(body));
    super(`API ${method} ${path} -> ${status}: ${detail}`);
    this.status = status;
    this.body = body;
    this.name = 'ApiError';
  }
}

async function send<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body: unknown): Promise<T> {
  const mmId = resolveMmId();
  const mmStation = resolveMmStation();
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-MM-Id': mmId,
      'X-MM-Name': mmId,
      'X-MM-Station': mmStation,
    },
    // Only attach a body when there is one to send.  The previous
    // `method === 'DELETE' ? undefined : ...` short-circuit silently
    // stripped payloads from DELETE calls, which broke
    // DELETE /api/cases/:id (the server reads req.body.confirmItemId
    // for the re-type-to-confirm guard) and would break any future
    // DELETE that carries a body.  DELETE with no payload still goes
    // out bodyless.
    body: body === undefined || body === null ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let parsed: any = null;
    const text = await res.text().catch(() => '');
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    throw new ApiError(method, path, res.status, parsed);
  }
  return res.json() as Promise<T>;
}

export const api = {
  // reads
  dashboard:   () => get<DashboardData>('/dashboard'),
  cases:       () => get<CaseRow[]>('/cases'),
  case:        (id: string) => get<CaseRow>(`/cases/${encodeURIComponent(id)}`),
  alerts:      () => get<AlertRow[]>('/alerts'),
  alertConfig: () => get<AlertConfig>('/alerts/config'),
  itemTypes:   (section?: string) => get<ItemType[]>(`/item-types${section ? `?section=${encodeURIComponent(section)}` : ''}`),

  // ---- Category of Item master (DB-backed, admin-editable) ----
  itemCategories: () => get<CategoryOfItem[]>('/item-categories'),
  upsertItemCategory: (cat: Partial<CategoryOfItem> & { id: string; label?: string }) =>
    send<CategoryOfItem>('POST', '/item-categories', cat),
  deleteItemCategory: (id: string) =>
    send<{ id: string; deleted: boolean }>('DELETE', `/item-categories/${encodeURIComponent(id)}`, {}),
  // ---- Item Type Fields (legacy per-section popup builder) ----
  itemTypeFields: (section: string) => get<ItemTypeField[]>(`/item-type-fields?section=${encodeURIComponent(section)}`),
  upsertItemTypeField: (section: string, f: Partial<ItemTypeField> & { label: string }) =>
    send<ItemTypeField>('POST', '/item-type-fields', { section, ...f }),
  deleteItemTypeField: (id: number) =>
    send<{ id: number; deleted: boolean }>('DELETE', `/item-type-fields/${id}`, {}),
  firMaster: (firNo: string) => get<FirMaster>(`/fir-master/${encodeURIComponent(firNo)}`),
  // Live substring search across FIR/DD numbers for the Register form
  // typeahead (single-select lookup-as-you-type). Returns candidates with
  // record type, police station and item count.
  searchFirMaster: (q: string, limit: number = 8, station?: string, type?: 'FIR' | 'DD', opts?: { seizureOnly?: boolean }) => {
    const p = new URLSearchParams();
    if (q.trim()) p.set('q', q.trim());
    if (station && station.trim()) p.set('station', station.trim());
    if (type) p.set('type', type);
    if (opts?.seizureOnly) p.set('seizureOnly', '1');
    p.set('limit', String(limit));
    return get<FirMaster[]>(`/fir-master/search?${p.toString()}`);
  },
  upsertFirMaster: (fir: Partial<FirMaster> & { firNo: string }) =>
    send<FirMaster>('POST', '/fir-master', fir),
  caseProperty: (itemId: string) => get<CasePropertyData>(`/case-property/${encodeURIComponent(itemId)}`),
  saveCaseProperty: (payload: { itemId: string; firNo?: string; common: Record<string, string>; fields: { key: string; value: string }[] }) =>
    send<CasePropertyData>('POST', '/case-property', payload),
  // Dev override save — bypasses the daily-submission date-lock.
  saveCasePropertyOverride: (itemId: string, common: Record<string, string>, fields: { key: string; value: string }[]) =>
    send<CasePropertyData>('POST', '/case-property', { itemId, common, fields, devOverride: true }),
  // Multi-item registration under one FIR/DD.  See server.js POST /api/cases/batch.
  createCaseBatch: (payload: {
    firOrDd: string; firNo?: string; recordType?: 'FIR' | 'DD';
    policeStation?: string; firDate?: string | null; usSections?: string | null; io?: string | null;
    ddDate?: string | null; natureOfDd?: string | null; nameOfDeceased?: string | null; reportingPerson?: string | null;
    actualSeizureDdNo?: string | null; actualSeizureDate?: string | null;
    common: Record<string, any>;
    items: Array<{
      itemType: string; sectionLetter: string; itemTypeId?: number | null; description?: string;
      category?: string; subType?: string; malkhanaSection?: string; legalSections?: string[];
      seizingOfficer?: string; photo?: string; status?: string;
      quantity?: string; placeOfSeizure?: string; physicalStorage?: string; remarks?: string;
      sealSealed?: string; sealNo?: string; sealBy?: string;
      popupFields: { key: string; value: string }[];
    }>;
  }) => send<{ firNo: string; items: { itemId: string; itemType: string; section: string }[] }>('POST', '/cases/batch', payload),
  sections:    (active: 'true' | 'false' | 'all' = 'true') =>
    get<{ letter: string; name: string; count: number; active?: boolean }[]>(`/sections?active=${active}`),
  // manager CRUD (auth as the signed-in MM, like the sections API)
  createItemType:  (sectionLetter: string, name: string, sortOrder?: number) =>
    send<ItemType>('POST', '/item-types', { sectionLetter, name, ...(sortOrder != null ? { sortOrder } : {}) }),
  updateItemType:  (id: number, patch: Partial<{ name: string; sortOrder: number; active: boolean }>) =>
    send<ItemType>('PATCH', `/item-types/${id}`, patch),
  deleteItemType:  (id: number) =>
    send<{ id: number; sectionLetter: string; name: string; deleted: boolean }>('DELETE', `/item-types/${id}`, {}),
  // Movement Types — the configurable "Move to status" vocabulary shown
  // on the Change Status modal, the Register filter, the Dashboard tiles,
  // and used to validate every case PATCH.  Admins add/edit/delete/reorder
  // these from System Settings -> Movement Types.  `active` defaults to
  // "true" on the server; pass "all" to include deactivated rows so the
  // manager can show them greyed out + offer reactivation.
  movementTypes: (active: 'true' | 'false' | 'all' = 'true') =>
    get<MovementType[]>(`/movement-types?active=${active}`),
  createMovementType: (input: {
    name: string; defaultLocation?: string; defaultPurpose?: string;
    next?: string[]; sortOrder?: number; active?: boolean;
  }) => send<MovementType>('POST', '/movement-types', input),
  updateMovementType: (id: number, patch: Partial<{
    name: string; defaultLocation: string; defaultPurpose: string;
    next: string[]; sortOrder: number; active: boolean;
  }>) => send<MovementType>('PATCH', `/movement-types/${id}`, patch),
  deleteMovementType: (id: number) =>
    send<{ id: number; name: string; deleted: boolean }>('DELETE', `/movement-types/${id}`, {}),
  // BNS (Bharatiya Nyaya Sanhita) section typeahead.  `q` is the live
  // search text from the Register form.  Empty `q` returns the first 15
  // (so the dropdown has content the moment the field is focused).
  bnsSections: (q: string = '', limit: number = 15) => {
    const p = new URLSearchParams();
    if (q.trim()) p.set('q', q.trim());
    p.set('limit', String(limit));
    return get<BnsSection[]>(`/bns-sections?${p.toString()}`);
  },
  users:       () => get<User[]>('/users'),
  qr:          (id: string) => get<{ dataUrl: string; payload: string; encrypted?: boolean; mask?: string }>(`/cases/${encodeURIComponent(id)}/qr`),
  movements:   (id: string) => get<MovementLogRow[]>(`/cases/${encodeURIComponent(id)}/movements`),
  // Bulk movements for a set of case ids — used by the dashboard to derive
  // "Recent Movement Activity" from the currently filtered case set (so the
  // movement list follows the active date/section/status filter).
  // `limit` caps the joined rows (newest first); omit for all.
  movementsFor: (ids: string[], limit?: number) => {
    const p = new URLSearchParams();
    p.set('ids', ids.join(','));
    if (limit != null) p.set('limit', String(limit));
    return get<{ fir: string; item: string; movement: string; by: string; time: string }[]>(`/movements/by-cases?${p.toString()}`);
  },
  // System Settings manages the persisted movement-log rows directly.
  // The list is sorted newest-first; the same caseId, fromLocation,
  // toLocation, movedBy, purpose, docRef, and timestamp fields apply
  // that the case-detail timeline already shows.
  movementLogs: (params?: { limit?: number; q?: string }) => {
    const q = new URLSearchParams();
    if (params?.limit != null) q.set('limit', String(params.limit));
    if (params?.q && params.q.trim()) q.set('q', params.q.trim());
    const qs = q.toString();
    return get<MovementLogRow[]>(`/movement-logs${qs ? '?' + qs : ''}`);
  },
  createMovementLog: (row: { caseId: string; fromLocation?: string; toLocation: string; movedBy: string; timestamp?: string; purpose?: string; docRef?: string; status?: string | null; splitId?: number | null }) =>
    send<MovementLogRow>('POST', '/movement-logs', row),
  updateMovementLog: (id: number, patch: { caseId?: string; fromLocation?: string; toLocation?: string; movedBy?: string; timestamp?: string; purpose?: string; docRef?: string; status?: string | null; splitId?: number | null }) =>
    send<MovementLogRow>('PATCH', `/movement-logs/${id}`, patch),
  deleteMovementLog: (id: number) =>
    send<{ id: number; deleted: boolean }>('DELETE', `/movement-logs/${id}`, {}),
  // Splits — case-level branches of a single seized item.  Each split has a
  // title + description; movements are tagged to a split via splitId.
  splits:       (caseId: string) => get<Split[]>(`/cases/${encodeURIComponent(caseId)}/splits`),
  createSplits: (caseId: string, splits: { title: string; description?: string }[]) =>
    send<Split[]>('POST', `/cases/${encodeURIComponent(caseId)}/splits`, splits),
  updateSplit:  (id: number, patch: { title?: string; description?: string; sortOrder?: number }) =>
    send<Split>('PATCH', `/splits/${id}`, patch),
  deleteSplit:  (id: number) =>
    send<{ id: number; deleted: boolean }>('DELETE', `/splits/${id}`, {}),
  audit:       (params?: { limit?: number; q?: string; userId?: string; action?: string; target?: string }) => {
    const q = new URLSearchParams();
    if (params?.limit  != null) q.set('limit',  String(params.limit));
    if (params?.q && params.q.trim()) q.set('q', params.q.trim());
    if (params?.userId)         q.set('userId', params.userId);
    if (params?.action)         q.set('action', params.action);
    if (params?.target)         q.set('target', params.target);
    const qs = q.toString();
    return get<AuditEntry[]>(`/audit${qs ? '?' + qs : ''}`);
  },

  // writes
  login:         (loginId: string, password?: string) => send<{ user: User; station: string; asOf: string; authSource?: string }>('POST', '/login', { loginId, password }),
  startOtpLogin: (identifier: string) => send<{
    ok: boolean;
    challengeId: string;
    maskedMobile: string;
    ttlMinutes: number;
    dryRun: boolean;
    devOtp?: string;
    displayName?: string;
    designation?: string;
    station?: string;
  }>('POST', '/login/otp/start', { identifier }),
  verifyOtpLogin: (challengeId: string, code: string) =>
    send<{ user: User; station: string; asOf: string; authSource?: string }>('POST', '/login/otp/verify', { challengeId, code }),
  // ---- Password Reset (SHO & MM via HRMS OTP) & Change Password -----------
  startForgotPassword: (identifier: string) => send<{
    ok: boolean;
    challengeId: string;
    maskedMobile: string;
    ttlMinutes: number;
    dryRun?: boolean;
    devOtp?: string;
    displayName?: string;
    designation?: string;
    role?: string;
    station?: string;
    upc?: string;
  }>('POST', '/auth/forgot/start', { identifier }),
  verifyForgotPassword: (challengeId: string, code: string, newPassword: string) =>
    send<{ ok: boolean; user: User; message: string }>('POST', '/auth/forgot/verify', { challengeId, code, newPassword }),
  changePassword: (currentPassword: string, newPassword: string) =>
    send<{ ok: boolean; message: string }>('POST', '/auth/change-password', { currentPassword, newPassword }),
  // How this deployment lets officers in (HRMS-only MM/SHO vs demo logins too).
  loginConfig:   () => get<{ localLoginEnabled: boolean; authSource: string; roles: string[]; pinHint: string; identityField: string; scopeLabel?: string; unitScope?: string }>('/login-config'),

  // ---- CMS register link (READ-ONLY) --------------------------------------
  // The police station's FIR + GD registers as filed in CMS. Selecting one in
  // the registration wizard fills the FIR/DD details; nothing is written back.
  cmsStatus:      () => get<RegisterLinkStatus>('/cms/status'),
  cmsFirs:        (q?: string, limit = 20, station?: string) => {
    const p = new URLSearchParams();
    if (q && q.trim()) p.set('q', q.trim());
    if (station && station.trim()) p.set('station', station.trim());
    p.set('limit', String(limit));
    return get<FirMaster[]>(`/cms/firs?${p.toString()}`);
  },
  cmsFir:         (firNo: string) => get<FirMaster>(`/cms/firs/${encodeURIComponent(firNo)}`),
  cmsGds:         (q?: string, limit = 20, station?: string) => {
    const p = new URLSearchParams();
    if (q && q.trim()) p.set('q', q.trim());
    if (station && station.trim()) p.set('station', station.trim());
    p.set('limit', String(limit));
    return get<FirMaster[]>(`/cms/gds?${p.toString()}`);
  },
  cmsGd:          (gdNumber: string) => get<FirMaster>(`/cms/gds/${encodeURIComponent(gdNumber)}`),

  // ---- HRMS officer link (READ-ONLY) — MM + SHO only ----------------------
  hrmsStatus:     () => get<RegisterLinkStatus>('/hrms/status'),
  hrmsQuickLogins: () => get<{ ok: boolean; officers: { id: string; name: string; role: string; station: string; initials: string }[] }>('/hrms/quick-logins'),
  hrmsOfficers:   (unit: string) => get<{ upc: string; name: string; rank: string; role: string; station: string }[]>(`/hrms/officers?unit=${encodeURIComponent(unit)}`),
  hrmsStations:   () => get<string[]>('/hrms/stations'),

  createCase:    (input: NewCaseInput)   => send<CaseRow>('POST',  '/cases', input),
  updateStatus:  (id: string, status: string) => send<CaseRow>('PATCH', `/cases/${encodeURIComponent(id)}/status`, { status }),

  // Edit editable fields of an existing case from the Case Property Detail
  // page. Mirrors the on-screen detail card 1-for-1 so only the actual
  // rendered fields are sent (no DD-extras / seal / per-cat popup fields
  // — those are gated behind categories the Edit modal doesn't show).
  // Only present keys are sent to the server, so a partial update is fine.
  // Returns the updated CaseRow (with fresh sectionName joined server-side).
  updateCase:    (id: string, patch: Partial<{
    itemType: string; itemSub: string; section: string;
    seizingOfficer: string; itemId: string;
    legalSection: string | null; legalSections?: string[];
    description?: string | null; itemTypeId?: number | null;
    receivedBy?: string | null; firDate?: string | null; firNo?: string | null;
    imageUrl?: string | null; status?: string;
    // case_property payload — only the slim set the modal exposes.
    caseProperty?: Partial<{
      seizedTime: string; receivedBy: string; quantity: string; remarks: string;
      placeOfSeizure: string; sealSealed: string; sealNo: string; sealBy: string;
    }>;
    // fir_master payload — DD-extras + actual seizure columns (mirrors
    // RegisterCaseModal's Step 1, persisted via the PATCH /api/cases/:id handler).
    firMaster?: {
      firNo: string; recordType: 'FIR' | 'DD';
      ddDate?: string | null; natureOfDd?: string | null; nameOfDeceased?: string | null;
      reportingPerson?: string | null; actualSeizureDdNo?: string | null; actualSeizureDate?: string | null;
    };
  }>) => send<CaseRow>('PATCH', `/cases/${encodeURIComponent(id)}`, patch),

  // Permanently delete a case (and its movements + case_property row).
  // The server enforces a re-type-to-confirm guard: confirmItemId must
  // equal the case's Malkhana number exactly (case-insensitive).  Returns
  // { id, deleted, movementsRemoved, casePropertyCleared }.
  deleteCase:    (id: string, confirmItemId: string) =>
    send<{ id: string; deleted: boolean; movementsRemoved: number; casePropertyCleared: boolean }>(
      'DELETE', `/cases/${encodeURIComponent(id)}`, { confirmItemId }
    ),

  // downloads — the browser does the navigation; we just return the URL.
  // Filters match the API exactly so the rows on screen == the rows in
  // the file.
  casePropertyReportUrl: (filters: {
    section?: string; status?: string | null; excludeDisposed?: boolean;
    from?: string; to?: string; q?: string; ids?: string[];
  }, format: 'xlsx' | 'pdf' | 'html') => {
    const p = new URLSearchParams();
    p.set('format', format);
    if (filters.ids && filters.ids.length) {
      p.set('ids', filters.ids.join(','));
    } else {
      if (filters.section && filters.section !== 'all') p.set('section', filters.section);
      if (filters.status  && filters.status  !== 'all') p.set('status',  filters.status);
      if (filters.excludeDisposed) p.set('excludeDisposed', '1');
      if (filters.from) p.set('from', filters.from);
      if (filters.to)   p.set('to',   filters.to);
      if (filters.q)    p.set('q',    filters.q);
    }
    return `${base}/reports/case-property?${p.toString()}`;
  },
  malkhanaRegisterUrl: (section: string = 'all') =>
    `${base}/reports/malkhana-register?section=${encodeURIComponent(section)}&format=pdf`,

  // backups (admin)
    backupStatus: () => get<{
        transport: 'drive';
        remote: string;
        folderUrl: string;
        folderId: string;
        retentionDays: number;
        schedule: string;
        scriptPath: string;
        statusFile: string;
        last: any; lastSuccess: any; lastFailed: any;
        totalRuns: number; summary: string;
      }>('/backups/status'),
    backupLog:    (limit = 20) => get<any[]>(`/backups/log?limit=${limit}`),
    backupRun:    () => send<{ ok: boolean; code?: number; fileName?: string; error?: string; transport?: string }>('POST', '/backups/run', {}),
    backupList:   () => get<{ ok: boolean; files: { name: string; sizeBytes: number; modTime: string }[]; folderUrl: string; restoreSupported?: boolean; note?: string; error?: string }>('/backups/list'),
    backupDownloadUrl: (name: string) => `${base}/backups/${encodeURIComponent(name)}/download`,
    backupDelete: (name: string) => send<{ ok: boolean; error?: string }>('DELETE', `/backups/${encodeURIComponent(name)}`, {}),
    backupRestore: (name: string) => send<{ ok: boolean; stagingSchema?: string; note?: string; counts?: string; error?: string }>('POST', `/backups/${encodeURIComponent(name)}/restore`, {}),

    // system backup, scheduling, cloud sync & restore (/api/v1/system/*)
    systemBackupTimeGet: () =>
      get<{
        value: string;
        enabled: boolean;
        timezone?: string;
        driveFolderId?: string;
        driveFolderUrl?: string;
        driveConfigured?: boolean;
      }>('/v1/system/settings/backup-time'),
    systemBackupTimeSet: (value: string) =>
      send<{ ok: boolean; value: string; enabled: boolean; timezone?: string }>('POST', '/v1/system/settings/backup-time', { value }),
    systemBackupToggle: (enabled: boolean) =>
      send<{ ok: boolean; value: string; enabled: boolean; timezone?: string }>('POST', '/v1/system/settings/backup-toggle', { enabled }),
    systemBackupRun: () =>
      send<{
        success: boolean;
        filename?: string | null;
        size?: number;
        tables?: number;
        rows?: number;
        cloudSync?: { synced?: boolean; skipped?: boolean; provider?: string; reason?: string; error?: string; fileId?: string } | null;
        pruned?: string[];
        error?: string | null;
      }>('POST', '/v1/system/backup', {}),
    systemBackupsList: () =>
      get<{ backups: { filename: string; size: number; createdAt: string }[]; backupDir?: string }>('/v1/system/backups-list'),
    systemBackupDownload: async (filename: string) => {
      const res = await fetch(`${base}/v1/system/backups/download/${encodeURIComponent(filename)}`, {
        headers: { 'x-mm-id': resolveMmId() },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Download failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    },
    systemBackupDelete: (filename: string) =>
      send<{ ok: boolean; deleted?: string; error?: string }>('DELETE', `/v1/system/backups/${encodeURIComponent(filename)}`, {}),
    systemBackupRestore: (filename: string) =>
      send<{ success: boolean; filename?: string; error?: string | null }>('POST', '/v1/system/restore', { filename }),
    systemBackupUploadToDrive: (filename?: string) =>
      send<{
        ok: boolean;
        synced?: boolean;
        filename?: string;
        fileId?: string;
        fileName?: string;
        webViewLink?: string | null;
        provider?: string;
        error?: string;
        reason?: string;
      }>('POST', '/v1/system/backups/upload-drive', filename ? { filename } : {}),
    systemBackupGdriveLatest: async () => {
      const res = await fetch(`${base}/v1/system/backups/gdrive/latest`, {
        headers: { 'x-mm-id': resolveMmId() },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Google Drive download failed (HTTP ${res.status})`);
      }
      const cd = res.headers.get('content-disposition') || '';
      const m = /filename="?([^"]+)"?/i.exec(cd);
      const filename = m ? m[1] : 'latest-backup.sql.gz';
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      return { filename };
    },

    // daily submissions (lock / finalize)
    submissionsList: (limit = 60) => get<{ ok: boolean; submissions: { id: number; date: string; status: string; lockedBy?: string; finalizedBy?: string; finalizedAt?: string; note: string }[] }>(`/submissions?limit=${limit}`),
    submissionSet:  (date: string, action: 'lock' | 'finalize' | 'reopen', opts?: { note?: string; force?: boolean }) =>
      send<{ ok: boolean; id: number; date: string; status: string; error?: string }>('POST', '/submissions', { date, action, ...(opts || {}) }),
    submissionDelete: (id: number) => send<{ ok: boolean; deleted: boolean; error?: string }>('DELETE', `/submissions/${id}`, {}),

    // admin: cleanup + data integrity
    cleanupTargets: () => get<{ ok: boolean; targets: Record<string, { label: string; tables: string[]; rows: number }>; fullWipeTables: string[]; fullWipeRows: number }>('/admin/cleanup-targets'),
    cleanupRun:    (target: string) => send<{ ok: boolean; target: string; label: string; tables: string[]; cleared: number; error?: string }>('POST', '/admin/cleanup', { target, confirm: true }),
    roundDecimals: () => send<{ ok: boolean; touched: number; error?: string }>('POST', '/admin/round-decimals', { confirm: true }),
    deployStatus: () => get<{
      ok: boolean;
      enabled: boolean;
      mode?: 'webhook' | 'vm' | 'disabled';
      branch?: string;
      commit?: string;
      inProgress?: boolean;
      lastLog?: string;
      note: string;
    }>('/admin/deploy-status'),
    deploy:       (reason?: string) => send<{ ok: boolean; mode?: 'webhook' | 'vm'; status: number; accepted: boolean; body?: string; error?: string }>('POST', '/admin/deploy', { reason }),
    // admin: live data modification (dev bypass)
    adminEntries: (f: { from?: string; to?: string; firNo?: string; itemId?: string }) =>
      get<{ ok: boolean; count: number; rows: { itemId: string; firNo: string; dateOfReceipt: string; seizedTime: string; quantity: string; malkhanaLocation: string; status: string; createdAt: string }[] }>(
        `/admin/entries?from=${encodeURIComponent(f.from || '')}&to=${encodeURIComponent(f.to || '')}&firNo=${encodeURIComponent(f.firNo || '')}&itemId=${encodeURIComponent(f.itemId || '')}`
      ),
    adminEntryDelete: (itemId: string) => send<{ ok: boolean; deleted: string; error?: string }>('DELETE', `/admin/entries/${encodeURIComponent(itemId)}`, {}),

  // other
  renameSection: (letter: string, name: string) => send<{ letter: string; name: string; count: number; active?: boolean }>('PATCH', `/sections/${encodeURIComponent(letter)}`, { name }),
  setSectionActive: (letter: string, active: boolean) => send<{ letter: string; name: string; count: number; active?: boolean }>('PATCH', `/sections/${encodeURIComponent(letter)}/active`, { active }),
  createSection: (name: string)                => send<{ letter: string; name: string; count: number; active?: boolean }>('POST',  '/sections', { name }),
  deleteSection: (letter: string)               => send<{ letter: string; name: string; count: number; deleted: boolean }>('DELETE', `/sections/${encodeURIComponent(letter)}`, {}),
  toggleSection: (letter: string, active: boolean) => send<{ letter: string; name: string; count: number; active?: boolean; sortOrder?: number }>('POST', `/sections/${encodeURIComponent(letter)}/toggle`, { active }),
  reorderSections: (order: string[])            => send<{ letter: string; name: string; count: number; active?: boolean; sortOrder?: number }[]>('PATCH', '/sections/order', { order }),
  updateAlerts:  (cfg: Partial<AlertConfig>) => send<AlertConfig>('PATCH', '/alerts/config', cfg),
  createMovement: (input: ScanInput) => send<{ case: CaseRow; movement?: MovementLogRow }>('POST', '/movements', input),
  scan:           (input: ScanInput) => send<{ case: CaseRow; movement?: MovementLogRow }>('POST', '/scan', input),
  // ---- Inspection register ----
  inspections:        () => get<InspectionReport[]>('/inspections'),
  inspection:         (id: string) => get<InspectionReport>(`/inspections/${encodeURIComponent(id)}`),
  inspectionMeta:     () => get<InspectionMeta>('/inspections/meta/next-id'),
  saveInspection:     (rec: Partial<InspectionReport> & { status: string; report: any }) =>
    send<InspectionReport>('POST', '/inspections', rec),
  updateInspection:   (rec: Partial<InspectionReport> & { inspectionId: string; status: string; report: any }) =>
    send<InspectionReport>('PATCH', '/inspections', rec),
  deleteInspection:   (id: string) => send<{ id: string; deleted: boolean }>('DELETE', `/inspections/${encodeURIComponent(id)}`, {}),

  upload:         (name: string, dataUrl: string) => send<UploadResult>('POST', '/upload', { name, dataUrl }),
};
