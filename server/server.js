// e-Malkhana — single-port server: API on /api/* + static frontend on /*.
// Storage: Postgres (Neon) via server/store.js.
// Run:  node server.js   (port 4000 by default, override with PORT env)
//
// Load .env at startup so DATABASE_URL is available for the DB layer.  On
// Vercel the env is supplied by `vercel env add`, so dotenv's "missing file"
// path is a no-op.
import 'dotenv/config';

import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import cron from 'node-cron';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  getDb, mutate, getCase, getCaseByItemId, getMovements, nextMovementId, rebuildSectionCounts,
  nextMalkhanaSeq, formatMalkhanaSrNo, syncMalkhanaSeq,
  appendAudit, boot as bootStore, ensureBoot,
  syncRegistrationMirrors,
} from './store.js';
import {
  getSectionMeta, getItemTypeFields, upsertItemTypeField, deleteItemTypeField,
  getFirMaster, upsertFirMaster, searchFirMaster, getCaseProperty, upsertCaseProperty,
  getInspections, getInspection, upsertInspection, deleteInspection,
  nextInspectionId, getLastInspectionDate,
  getItemCategories, getItemCategory, upsertItemCategory, deleteItemCategory,
  getSubmissions, getSubmissionForDate, upsertSubmission, deleteSubmission,
  pool,
} from './db.js';
import { ensureUploadsDir, writeUpload, ensureCaseImage, UPLOADS_DIR } from './uploads.js';
import systemRouter from './routes/system.js';
import { refreshBackupSchedule } from './services/cronService.js';
// ---- External registers (both READ-ONLY, enforced by Postgres) -------------
// cmsLink  : the CMS (smart-CMS) FIR + GD registers — so the MM picks the real
//            FIR/GD instead of typing a number that links to nothing.
// hrmsLink : the HRMS/SETU officer master — so only the station's MM and SHO
//            can sign in, exactly like CMS builds its SHO/IO logins from HRMS.
import {
  searchFirs as cmsSearchFirs, searchGds as cmsSearchGds,
  getFir as cmsGetFir, getGd as cmsGetGd, status as cmsStatus, parseFirNo,
} from './cmsLink.js';
import {
  authenticate as hrmsAuthenticate, cachedUser as hrmsCachedUser,
  status as hrmsStatus, unitOfficers as hrmsUnitOfficers, listStations as hrmsListStations,
  quickLogins as hrmsQuickLogins, scopeLabel as hrmsScopeLabel,
  lookupOfficerForOtp as hrmsLookupOfficerForOtp,
} from './hrmsLink.js';
import { isOtpLoginEnabled, startOtpChallenge, verifyOtpChallenge, OTP_TTL_MINUTES } from './otp.js';
import { verifyCustomPassword, setCustomPassword } from './authCredentials.js';
import crypto from 'node:crypto';

// Defence-in-depth: surface unhandled rejections instead of silently killing
// the process (which is what the live PATCH bug looked like from the client).
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason && (reason.stack || reason.message || reason));
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && (err.stack || err.message || err));
});

// Detect Vercel serverless environment.  On Vercel the function is stateless
// and persistent state lives in /tmp (per-instance, lost on cold start).
const IS_VERCEL = !!process.env.VERCEL;

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
// Body-size cap. 256kb was too small for /api/cases/batch when a registration
// inlines base64 photo data-URLs (esp. multi-item batches) -> 413. Raised to
// 4mb; override via MAX_JSON_BODY. Keep <= platform cap (Vercel hobby ~4.5MB).
app.use(express.json({ limit: process.env.MAX_JSON_BODY || '60mb' }));

// Audit context middleware: every request gets `req.mm = { id, name }` from
// the X-MM-Id header (set by the client).  Falls back to 'anonymous' for
// un-authenticated requests (e.g. login itself).  All write endpoints use
// `auditMm(req, action, target, details)` to record a log entry.
//
// On Vercel the boot IIFE in this file can call mutate() AFTER boot()
// resolves (backfillImages / rebuildSectionCountsIn / scanAlerts).  If
// any of those fail, mutate()'s rollback path does `_mirror = null`,
// which would make a request that just awaited bootOnce() in api/index.js
// throw "before boot()" when the middleware hits getDb() below.  We
// await ensureBoot() here as defence-in-depth: every request is safe
// regardless of what the IIFE does to the mirror after initial boot.
app.use(async (req, _res, next) => {
  try {
    await ensureBoot();
    const id = String(req.header('x-mm-id') || '').trim().toUpperCase();
    const name = String(req.header('x-mm-name') || '').trim();
    const db = getDb();
    let u = null;
    if (id) u = (db.users || []).find(x => x.id.toUpperCase() === id) || hrmsCachedUser(id) || null;
    req.mm = { id: u?.id || 'anonymous', name: u?.name || (id ? name : '—') };
    next();
  } catch (e) {
    next(e);
  }
});

function auditMm(req, action, target, details) {
  // Returns a promise — callers should `await` to ensure the audit is
  // written to disk before the response goes back to the client.
  return appendAudit({
    userId:   req.mm?.id   || 'anonymous',
    userName: req.mm?.name || '—',
    action, target, details,
  });
}

// Serve uploaded files (photos, supporting documents, generated SVGs).
// Locally we use express.static on the persistent data dir.  On Vercel
// /tmp/uploads/ is per-instance and not servable by Vercel's static
// engine, so we expose them through an API route that streams from the
// UPLOADS_DIR exported by uploads.js (which already points at /tmp on
// Vercel — see uploads.js).
//
// IMPORTANT: this route must be registered BEFORE the
// `app.use('/api', ...)` 404 catch-all further down the file, otherwise
// the catch-all will eat every /api/uploads/* request.
if (!IS_VERCEL) {
  const uploadsDir = join(__dirname, 'data', 'uploads');
  if (existsSync(uploadsDir)) {
    app.use('/uploads', express.static(uploadsDir));
  }
} else {
  app.get('/api/uploads/:filename', (req, res) => {
    const safe = String(req.params.filename || '').replace(/[^A-Za-z0-9._-]/g, '');
    if (!safe) return res.status(400).json({ error: 'bad filename' });
    // resolve() ensures the path is absolute — required by res.sendFile.
    const full = resolve(join(UPLOADS_DIR, safe));
    if (!existsSync(full)) return res.status(404).json({ error: 'not found' });
    const ext = safe.split('.').pop()?.toLowerCase();
    const mime = ext === 'svg' ? 'image/svg+xml'
              : ext === 'png' ? 'image/png'
              : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
              : ext === 'webp' ? 'image/webp'
              : 'application/octet-stream';
    res.type(mime).sendFile(full);
  });
}

// =================== helpers ===================

// STATUSES used to be a hardcoded constant; the active list now lives in
// the movement_types table (see db_statusNameSet() below).  Keeping a
// module-level snapshot for any synchronous readers that still expect a
// Set/Array — values are loaded lazily from the mirror on first access.
const STATUSES = (typeof Proxy !== 'undefined') ? new Proxy([], {
  get(_t, prop) {
    const arr = Array.from(db_statusNameSet());
    const v = arr[prop];
    if (typeof prop === 'string' && /^\d+$/.test(prop)) return v;
    if (prop === 'length') return arr.length;
    if (prop === Symbol.iterator) return arr[Symbol.iterator].bind(arr);
    if (prop === 'includes') return (x) => arr.includes(x);
    return v;
  },
}) : Array.from(db_statusNameSet());

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}
function nowISO() {
  return new Date().toISOString();
}
function daysBetween(fromISO, toISO = nowISO()) {
  const a = new Date(fromISO); const b = new Date(toISO);
  return Math.floor((b - a) / 86400000);
}
function makeItemId(seed) {
  // DEPRECATED deterministic form (derived the number FROM the FIR/DD number
  // -> collisions for multi-item FIRs).  Kept for callers that pass a seed
  // but now delegates to the global sequence for a unique, monotonic number.
  // The seed argument is ignored; the sequence owns the number.
  throw new Error('makeItemId() is deprecated — use nextMalkhanaSrNo() (async sequence).');
}
// Returns the next unique Malkhana Sr. No. (Register Entry No.), e.g.
// MK-2026-000521.  Each call consumes one sequence value, so even several
// items registered under the same FIR each get a distinct Sr. No.
async function nextMalkhanaSrNo() {
  const n = await nextMalkhanaSeq();
  return formatMalkhanaSrNo(n);
}
function findOrThrow(id) {
  const r = resolveCaseId(id);
  if (!r.case) { const err = new Error('case not found'); err.status = 404; err.payload = { tried: id, suggestions: r.suggestions }; throw err; }
  return withFreshSectionName(r.case, getDb());
}

// Resolve a (possibly partial) case id. Returns { case, suggestions }.
//   1. exact match wins
//   2. case-insensitive exact match
//   3. "215" → matches "FIR 215/2026" (numeric substring match)
//   4. any other partial substring (case-insensitive) when unique
// Normalise a free-text FIR/DD query into its canonical stored id form.
// Handles the messy ways MMs actually type the number at the scanner /
// manual-entry box:
//   "FIR 125"          → "FIR 125/2026"   (year auto-filled to current FY)
//   "fir no 125"       → "FIR 125/2026"
//   "125"              → "125"            (yearless: matched loosely below)
//   "DD 125"           → "DD 125/2026"
//   "dd fir 125"       → "DD FIR 125/2026"  (a FIR logged as a DD)
//   "DD FIR 125"       → "DD FIR 125/2026"
// Anything that doesn't look like a FIR/DD query is returned unchanged so
// the existing exact / substring fallbacks still work (MK- no., etc.).
function normaliseFirQuery(q) {
  const s = String(q || '').trim();
  if (!s) return s;
  const low = s.toLowerCase();

  // Pull the leading integer(s) — the case number.  Allow "125" or
  // "2026/125" style; we only care about the trailing number when a year
  // prefix is present.  Capture trailing digits group.
  const numMatch = s.match(/(\d{1,6})\s*(?:\/\s*(\d{2,4}))?\s*$/);
  if (!numMatch) return s;
  const num = numMatch[1];
  const yr = numMatch[2]
    ? normaliseFyYear(numMatch[2])
    : currentFyYear();

  // Determine record type + whether it's a FIR-under-DD.
  const isDd = /(^|\s)dd(\s|$)/.test(low);
  const isFir = /(^|\s)fir(\s|$)/.test(low);
  const isDdFir = isDd && isFir; // "dd fir 125" / "dd fir no 125"

  if (isDdFir) return `DD FIR ${num}/${yr}`;
  if (isDd)     return `DD ${num}/${yr}`;
  if (isFir)    return `FIR ${num}/${yr}`;

  // No keyword at all (e.g. just "125").  Leave it as the bare number so
  // the loose matching below can match both "FIR 125/2026" and
  // "DD FIR 125/2026" and surface them as candidates.
  return num;
}

// Normalise a 2- or 4-digit year to the 4-digit FY year used in ids.
function normaliseFyYear(y) {
  const n = parseInt(y, 10);
  if (y.length <= 2) {
    // "25" → 2025, "26" → 2026.  Assume 2000s.
    return 2000 + n;
  }
  return n;
}

// Current financial-year year suffix (Apr–Mar).  Used when the MM omits
// the year, e.g. "FIR 125" → "FIR 125/2026".
function currentFyYear() {
  const now = new Date();
  // FY starts 1 Apr: Apr–Dec → same year; Jan–Mar → previous year.
  const fy = (now.getMonth() >= 3) ? now.getFullYear() : now.getFullYear() - 1;
  return fy + 1; // FY label year (e.g. "2026" for Apr 2025–Mar 2026)
}

function resolveCaseId(raw) {
  const db = getDb();
  const all = [...db.cases, ...(db.extraCasesForAlerts || [])];
  const q = String(raw || '').trim();
  if (!q) return { case: null, suggestions: all.slice(0, 5).map(c => c.id) };

  // ---- FIR/DD-aware matching ----
  // Normalise keywords ("fir 125" → "FIR 125/2026", "dd 125" → "DD 125/2026",
  // "dd fir 125" → "DD FIR 125/2026", "125" → "125").
  const norm = normaliseFirQuery(q);

  // 1) exact (canonical or normalised)
  let hit = all.find(c => c.id === norm || c.id === q);
  if (hit) return { case: hit, suggestions: [] };

  // 1b) case-insensitive (also match Malkhana No. / itemId printed on QR tags)
  const normL = norm.toLowerCase();
  const qL = q.toLowerCase();
  hit = all.find(c =>
    c.id.toLowerCase() === normL
    || c.id.toLowerCase() === qL
    || (c.itemId && String(c.itemId).toLowerCase() === qL)
  );
  if (hit) return { case: hit, suggestions: [] };

  // 2) loose keyword match:
  //    - If a FIR/DD keyword was present, match the canonical-type prefix
  //      exactly (e.g. "FIR 125" only matches ids starting "FIR 125").
  //    - If no keyword (bare number "125"), match ANY id containing that
  //      number so "FIR 125/2026" AND "DD FIR 125/2026" both surface.
  //    This is what disambiguates between "FIR 125" and "DD FIR 125".
  const looksFirDd = /(^|\s)(fir|dd)(\s|$)/i.test(q);
  const numMatch = norm.match(/\d{1,6}/);
  const num = numMatch ? numMatch[0] : null;
  if (num) {
    const matches = all.filter(c => {
      const idL = c.id.toLowerCase();
      if (looksFirDd) {
        // keyword present → demand the exact prefix token before the number
        const prefix = /dd fir/i.test(q) ? 'dd fir '
          : /(^|\s)dd(\s|$)/i.test(q) ? 'dd '
          : 'fir ';
        return idL.startsWith(prefix + num + '/') || idL === prefix.trim() + ' ' + num;
      }
      // bare number → any id containing that number
      return idL.includes(num);
    });
    if (matches.length === 1) return { case: matches[0], suggestions: [] };
    if (matches.length > 1)  return { case: null, suggestions: matches.slice(0, 8).map(c => c.id) };
  }

  // 3) any substring (unique) — last resort for MK- numbers, partial text
  const subs = all.filter(c => c.id.toLowerCase().includes(qL));
  if (subs.length === 1) return { case: subs[0], suggestions: [] };
  return { case: null, suggestions: subs.slice(0, 8).map(c => c.id) };
}
function allCases() {
  const db = getDb();
  // Always resolve section name at read time so renames propagate.
  // The case record stores ONLY the letter reference ("PART A"); the
  // display name is joined from db.sections on every read.
  return [...db.cases, ...(db.extraCasesForAlerts || [])]
    .map(c => withFreshSectionName(c, db))
    .map(c => decorateCaseRow(c, db));
}

// Attach the two derived columns the Case Property Register (and the
// downloadable reports) need: a parsed `quantity` and the
// `lastMovement` date.  Computed synchronously from the in-memory
// mirror so /api/cases can return them alongside every case.  Mirrors
// the logic in toReportRow()/lastMovementDate() used by the report
// endpoints, so the on-screen table and the PDF/XLSX stay in lock-step.
function decorateCaseRow(c, db) {
  if (!c) return c;
  // Quantity is parsed out of the leading "<n> unit(s) · …" pattern that
  // RegisterCaseModal prefixes into itemSub.  Falls back to "1" when
  // nothing is parseable (legacy seed rows).
  let quantity = '1';
  if (c.itemSub) {
    const m = c.itemSub.match(/^(\d+)\s*unit/i);
    if (m) quantity = m[1];
  }
  c.quantity = quantity;

  // Smart quantity + remaining after splits for ALL categories and units.
  // Reads real entered values from db.casePropertyFields (since db.caseProperty
  // mirror only keeps { itemId, receivedBy }).
  try {
    const idSet = new Set([c.itemId, c.id].filter(Boolean).map(x => String(x).toLowerCase()));
    const fields = (db.casePropertyFields || []).filter(f => f.itemId && idSet.has(String(f.itemId).toLowerCase()));
    const fieldVal = (keys) => {
      for (const k of keys) {
        const hit = fields.find(f => String(f.key || '').toLowerCase() === k && String(f.value ?? '').trim() !== '');
        if (hit) return String(hit.value).trim();
      }
      return '';
    };
    // Priority: explicit qty/weight fields -> amount -> itemSub -> plain legacy quantity (never force fake "1 pcs").
    let rawTotal = fieldVal(['quantity_seized', 'net_weight', 'gross_weight', 'weight', 'quantity', 'qty', 'volume']);
    const rawAmount = !rawTotal ? fieldVal(['total_amount', 'amount']) : '';
    if (!rawTotal && rawAmount) {
      rawTotal = /[a-zA-Z₹]/.test(rawAmount) ? rawAmount : `Rs. ${rawAmount}`;
    }
    if (!rawTotal && c.itemSub) {
      const mSub = String(c.itemSub).match(/(\d+(?:\.\d+)?\s*(?:kg|kgs|kilogram|kilograms|gm|gms|gram|grams|g|mg|ml|ltr|lt|litre|liter|l|jars?|bags?|packets?|bottles?|strips?|cartridges?|notes?|pcs?|pieces?|units?|nos?\.?))/i);
      if (mSub) rawTotal = mSub[1].trim();
    }
    if (!rawTotal && quantity && quantity !== '1') {
      rawTotal = quantity;
    }

    const fmtN = (n) => {
      const rounded = Math.round(n * 1000) / 1000;
      return Number.isInteger(rounded) ? String(rounded) : String(rounded);
    };
    const fmtSmart = (parsed, valInBase) => {
      if (parsed.baseUnit === 'g') {
        if (valInBase >= 1000) return `${fmtN(valInBase / 1000)} kg`;
        if (valInBase > 0 && valInBase < 1) return `${fmtN(valInBase * 1000)} mg`;
        return `${fmtN(valInBase)} g`;
      }
      if (parsed.baseUnit === 'ml') {
        if (valInBase >= 1000) return `${fmtN(valInBase / 1000)} L`;
        return `${fmtN(valInBase)} ml`;
      }
      return parsed.origUnit ? `${fmtN(valInBase)} ${parsed.origUnit}` : fmtN(valInBase);
    };

    const parseWithOrig = (raw) => {
      const p = parseQtyServer(raw);
      if (!p) return null;
      const m = String(raw).trim().match(/(\d+(?:\.\d+)?)\s*([a-zA-Z.]+)/);
      p.origUnit = m ? m[2].trim() : '';
      return p;
    };

    const totalParsed = rawTotal && !/^Rs\.?/i.test(rawTotal) ? parseWithOrig(rawTotal) : null;
    const itemSplits = (db.splits || []).filter(s => s.caseId === c.id);

    if (totalParsed) {
      const totalLabel = fmtSmart(totalParsed, totalParsed.baseValue);
      const splitTotal = itemSplits.reduce((sum, s) => sum + splitQtyBaseServer(s, totalParsed.baseUnit), 0);
      if (itemSplits.length > 0 && splitTotal > 0) {
        const rem = Math.max(0, totalParsed.baseValue - splitTotal);
        c.remainingQuantity = fmtSmart(totalParsed, rem);
        c.splitQtyNote = rem <= 1e-6
          ? `of ${totalLabel} (all split)`
          : `of ${totalLabel} (${fmtSmart(totalParsed, splitTotal)} split)`;
        c.isSplitZero = rem <= 1e-6;
      } else {
        // Keep the exact entered format when not split (e.g. "50 gm", "1.5 kg", "2 jars").
        c.remainingQuantity = rawTotal;
        c.splitQtyNote = '';
        c.isSplitZero = false;
      }
    } else {
      c.remainingQuantity = rawTotal || '—';
      c.splitQtyNote = '';
      c.isSplitZero = false;
    }
  } catch {
    c.remainingQuantity = '—';
    c.splitQtyNote = '';
    c.isSplitZero = false;
  }

  // Normalize a stale legacy default.  Rows registered before the
  // "Article" default was removed (see client RegisterCaseModal) may still
  // carry itemType === 'Article' (the old fallback literal).  Treat that as
  // "Not Selected" so the register table / detail page render the same
  // "Not Selected" italic tag as a genuinely blank category, instead of the
  // misleading word "Article".
  if (!c.itemType || String(c.itemType).trim().toLowerCase() === 'article') {
    c.itemType = '';
  }

  // FIR Date — joined from the FIR/DD master (fir_master.fir_date, falling
  // back to dd_date for DD records).  This is the date the FIR/DD was
  // registered, shown in the register's "FIR Date" column.  Empty when no
  // master row exists yet (legacy rows registered before fir_master).
  const fmKey = String(c.id || '').toLowerCase();
  const fmFirNo = String(c.firNo || c.id || '').toLowerCase();
  const fm = (db.firMaster || []).find(f => f.firNo && (
    f.firNo.toLowerCase() === fmKey || f.firNo.toLowerCase() === fmFirNo
  ));
  c.firDate = fm && fm.firDate ? fm.firDate : '';
  if (!c.legalSection && (!c.legalSections || !c.legalSections.length) && fm && fm.usSections) {
    c.legalSection = fm.usSections;
  }

  // Received By (Malkhana Moharrir) — joined from case_property.received_by,
  // keyed by the item's unique item_id (MK-xxxx).  Empty when the receipt
  // hasn't been recorded yet.
  const cpKey = String(c.itemId || '').toLowerCase();
  const cp = (db.caseProperty || []).find(p => p.itemId && p.itemId.toLowerCase() === cpKey);
  c.receivedBy = cp && cp.receivedBy ? cp.receivedBy : '';

  // Category sub-detail: a one-line description of the seized article, shown
  // right under the Category-of-Item label in the Register so each row is
  // identifiable at a glance (e.g. Narcotics -> "1 Packet — brown powder…",
  // Miscellaneous -> the article's Description).  Built per category:
  //   • Miscellaneous: the per-item 'other_desc' field (its "Description").
  //   • Narcotics / NDPS: itemSub ("1 Packet") + the free-text description
  //     ("brown coloured powder…"), joined as "itemSub — description".
  //   • Everything else: falls back to itemSub when present.
  // Empty string when nothing meaningful exists (the cell then shows just
  // the category name).
  const cpf = (db.casePropertyFields || []).filter(
    f => f.itemId && cpKey && f.itemId.toLowerCase() === cpKey
  );
  const otherDesc = cpf.find(f => f.key === 'other_desc')?.value || '';
  let detailVal = '';
  if (otherDesc) {
    detailVal = otherDesc;                       // Miscellaneous / any 'other_desc'
  } else if (/narcotic|ndps/i.test(c.itemType || '')) {
    const sub = (c.itemSub || '').trim();
    const desc = (c.description || '').trim();
    detailVal = [sub, desc].filter(Boolean).join(' — ');
  } else if (c.itemSub) {
    detailVal = c.itemSub;                        // generic fallback
  }
  c.categoryDetail = detailVal ? String(detailVal) : '';

  // Last-movement date: most recent movements-log entry for this case,
  // else the case's createdAt / seizedOn as a fallback.
  const ms = (db.movements || [])
    .filter(m => m.caseId === c.id)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  c.lastMovement = ms.length
    ? ms[ms.length - 1].timestamp.slice(0, 10)
    : (c.createdAt ? c.createdAt.slice(0, 10) : '');
  return c;
}

// Resolve the current section name for a case. Replaces any stale
// `sectionName` stored on the case record (e.g. from before a section
// rename). The letter reference ("PART A" or "PART AA") stays on c.section —
// only the display name is recomputed. Falls back to whatever was stored
// if the section is missing or deleted, so we never silently lose data.
function attachSplitStatuses(c, db) {
  if (!c || !db) return c;
  const caseMoves = (db.movements || [])
    .filter(m => m.caseId === c.id)
    .sort((a, b) => Date.parse(b.timestamp || '') - Date.parse(a.timestamp || ''));
  if (!caseMoves.length) {
    c.splitStatuses = [];
    return c;
  }
  const caseSplits = (db.splits || [])
    .filter(s => s.caseId === c.id)
    .slice()
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || Number(a.id) - Number(b.id));
  const splitMap = new Map(caseSplits.map(s => [Number(s.id), s]));
  const splitCodeMap = new Map(caseSplits.map((s, idx) => [Number(s.id), `${c.itemId || c.id}-S${idx + 1}`]));
  const active = [];
  const seenSplits = new Set();

  // 1) Collect latest movement for every split that has at least 1 movement
  for (const sp of caseSplits) {
    const sm = caseMoves.filter(m => Number(m.splitId) === Number(sp.id));
    if (!sm.length) continue;
    seenSplits.add(Number(sp.id));
    const latest = sm[0];
    const qtyMatch = String(sp.description || '').match(/Qty:\s*([^·]+)/i);
    active.push({
      isSplit: true,
      splitId: Number(sp.id),
      splitCode: splitCodeMap.get(Number(sp.id)) || `${c.itemId || c.id}-S?`,
      title: sp.title || 'Split',
      qty: qtyMatch ? qtyMatch[1].trim() : '',
      status: latest.status || c.status || '',
      toLocation: latest.toLocation || '',
      timestamp: latest.timestamp || '',
    });
  }

  // 2) Fallback: if user logged multiple movements to different statuses/locations
  //    without tagging a splitId, show those distinct active destinations too.
  if (active.length < 2) {
    const byDest = new Map();
    for (const m of caseMoves) {
      if (m.splitId && seenSplits.has(Number(m.splitId))) continue;
      if (!m.status) continue;
      const key = `${String(m.status).toLowerCase()}|${String(m.toLocation || '').toLowerCase()}`;
      if (!byDest.has(key)) {
        const sp = m.splitId ? splitMap.get(Number(m.splitId)) : null;
        const qtyMatch = sp ? String(sp.description || '').match(/Qty:\s*([^·]+)/i) : null;
        byDest.set(key, {
          title: sp ? sp.title : (m.toLocation || m.status),
          qty: qtyMatch ? qtyMatch[1].trim() : '',
          status: m.status,
          toLocation: sp ? (m.toLocation || '') : (m.purpose || ''),
          timestamp: m.timestamp || '',
        });
      }
    }
    for (const item of byDest.values()) active.push(item);
  }

  active.sort((a, b) => Date.parse(b.timestamp || '') - Date.parse(a.timestamp || ''));
  c.splitStatuses = active;
  return c;
}
function withFreshSectionName(c, db) {
  if (!c) return c;
  attachSplitStatuses(c, db);
  const m = String(c.section || '').match(/PART ([A-Z]{1,2})/i);
  if (m) {
    const letter = m[1].toUpperCase();
    const owner = String(c.ownerStation || '').trim();
    const stRows = owner && _stationSectionsCache.has(owner) ? _stationSectionsCache.get(owner) : null;
    const s = (stRows && stRows.find(x => x.letter === letter)) || (db.sections || []).find(x => x.letter === letter);
    if (s) { c.sectionName = s.name; c.sectionLetter = letter; return c; }
  }
  // Fallback: section was deleted. Keep the stored name (or letter) so the
  // user can still see what was there, but mark it.
  if (!c.sectionName) c.sectionName = c.section || 'Unknown section';
  return c;
}
function dashboardStats() {
  const db = getDb();
  const cs = allCases();
  const total        = cs.length;
  // Pending Disposal = every case in any stage EXCEPT 'Disposed'.
  // (Covers Seized, Expert Opinion Pending, In Malkhana, With FSL, In Court.)
  const pendingDisp  = cs.filter(c => c.status !== 'Disposed').length;
  const expert       = cs.filter(c => c.status === 'Expert Opinion Pending').length;
  const withFsl      = cs.filter(c => c.status === 'With FSL').length;
  const transfers    = cs.filter(c => c.status === 'Transfer').length;
  return {
    totalProperty:   db.cases.length,            // only "real" register, matches design
    pendingDisposal: pendingDisp,
    expertPending:   expert,
    withFSL:         withFsl,
    transfers:       transfers,
    inspectionDue:   inspectionDueText(),
    station:         db.meta.station,
    // Always show the current server time — never a stale seeded value
    // (the dashboard "As of …" should reflect whenever it was loaded).
    asOf:            formatAsOf(new Date()),
  };
}

// Matches the visual format the dashboard was designed around:
//   "05 Jul 2026, 10:42 AM"
// Pinned to Asia/Kolkata so the "As of …" stamp shows IST (the deployment
// host — Vercel — runs in UTC, otherwise the time is off by 5h30m).
function formatAsOf(d) {
  return d.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
    timeZone: 'Asia/Kolkata',
  });
}
function inspectionDueText() {
  const db = getDb();
  const last = new Date(db.alertConfig.lastInspection);
  const next = new Date(last.getTime() + db.alertConfig.inspectionCycleDays * 86400000);
  const days = Math.floor((next - new Date()) / 86400000);
  return days <= 0 ? 'Overdue' : `${days} days`;
}
function recentMovements(limit = 8) {
  const db = getDb();
  // Look up the case from the in-memory mirror SYNCHRONOUSLY.  getCase()
  // is async (it awaits ensureReady()), so calling it without await here
  // returned a Promise and `c?.itemType` was always undefined — which is
  // why the Item column rendered as "—" forever.  The mirror is fully
  // loaded by boot() before any handler runs, so a direct find is safe.
  const caseById = (id) =>
    (db.cases || []).find(x => x.id === id)
    || (db.extraCasesForAlerts || []).find(x => x.id === id);
  return [...db.movements]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, limit)
    .map(m => {
      const c = caseById(m.caseId);
      const from = m.fromLocation === '—' ? 'New' : m.fromLocation;
      return {
        fir: m.caseId,
        item: c?.itemType || '—',
        movement: `${from} → ${m.toLocation}`,
        by: m.movedBy,
        time: humanTime(m.timestamp),
      };
    });
}
// Format a movement timestamp for the dashboard's Recent Activity table.
// Pinned to Asia/Kolkata so the "Today"/"Yesterday" boundary and the time
// itself are correct for Indian users even though the host (Vercel) is UTC.
// A movement logged at IST 02:00 is stored as UTC 20:30 the previous day,
// so the midnight comparison MUST happen in IST or it gets mislabeled.
function humanTime(iso) {
  const d = new Date(iso);
  const istDate = (x) => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(x); // "YYYY-MM-DD" in IST
  const time = d.toLocaleTimeString('en-IN', {
    hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
  });
  const todayStr = istDate(new Date());
  const movStr = istDate(d);
  if (movStr === todayStr) return `Today, ${time}`;
  const yest = new Date(Date.now() - 86400000);
  if (istDate(yest) === movStr) return `Yesterday, ${time}`;
  return d.toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
  });
}

// =================== alert scan job ===================

function computeAlerts() {
  const db = getDb();
  const rawCfg = db.alertConfig || {};
  const posNum = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const cfg = {
    fslDays: posNum(rawCfg.fslDays, 30),
    expertDays: posNum(rawCfg.expertDays, 15),
    courtDays: posNum(rawCfg.courtDays, 30),
    inspectionCycleDays: posNum(rawCfg.inspectionCycleDays, 90),
    lastInspection: rawCfg.lastInspection || '2026-04-05',
  };
  const out = [];
  const seenKeys = new Set();

  const sortNewest = (a, b) =>
    (Date.parse(b.timestamp || '') || 0) - (Date.parse(a.timestamp || '') || 0)
    || (Number(b.id) || 0) - (Number(a.id) || 0);

  const inferMoveStatus = (m) => {
    if (!m) return '';
    const explicit = String(m.status || '').trim();
    if (explicit) return explicit;
    const hay = `${m.toLocation || ''} ${m.purpose || ''}`;
    if (/fsl|forensic/i.test(hay)) return 'With FSL';
    if (/court/i.test(hay)) return 'In Court';
    if (/expert|hospital|viscera/i.test(hay)) return 'Expert Opinion Pending';
    if (!/other\s+malkhana/i.test(hay) && /malkhana/i.test(hay)) return 'In Malkhana';
    if (/dispos/i.test(hay)) return 'Disposed';
    return '';
  };

  const isClosedStatus = (st) => st === 'In Malkhana' || st === 'Disposed';
  const isTrackableStatus = (st) =>
    st === 'With FSL' || st === 'Expert Opinion Pending' || st === 'In Court';

  for (const c of allCases()) {
    // Helper: push an overdue alert (deduped by caseId + status + labelSuffix)
    const checkStatusOverdue = (status, sinceIso, toLocation, labelSuffix) => {
      if (!sinceIso || !Number.isFinite(Date.parse(sinceIso))) return;
      const days = daysBetween(sinceIso);
      if (!Number.isFinite(days)) return;
      const tag = labelSuffix ? `${c.id} (${labelSuffix})` : c.id;
      const dedupeKey = `${c.id}|${status}|${labelSuffix || 'main'}`.toLowerCase();
      if (seenKeys.has(dedupeKey)) return;

      if (status === 'With FSL' && days > cfg.fslDays) {
        seenKeys.add(dedupeKey);
        out.push({
          level: 'urgent',
          title: `${tag} — FSL report pending ${days} days`,
          desc:  `Sent to ${toLocation || 'FSL'} on ${String(sinceIso).slice(0,10)}. Threshold: ${cfg.fslDays} days.`,
          days:  `+${days - cfg.fslDays} days over`,
          category: 'fsl',
          caseId: c.id,
        });
      } else if (status === 'Expert Opinion Pending' && days > cfg.expertDays) {
        seenKeys.add(dedupeKey);
        out.push({
          level: 'urgent',
          title: `${tag} — Expert opinion pending ${days} days`,
          desc:  `Sent to ${toLocation || 'Expert'} on ${String(sinceIso).slice(0,10)} for opinion. Threshold: ${cfg.expertDays} days.`,
          days:  `+${days - cfg.expertDays} days over`,
          category: 'expert',
          caseId: c.id,
        });
      } else if (status === 'In Court' && days > cfg.courtDays) {
        seenKeys.add(dedupeKey);
        out.push({
          level: 'urgent',
          title: `${tag} — Court order / disposal pending ${days} days`,
          desc:  `In Court since ${String(sinceIso).slice(0,10)}. Threshold: ${cfg.courtDays} days.`,
          days:  `+${days - cfg.courtDays} days over`,
          category: 'court',
          caseId: c.id,
        });
      }
    };

    const caseSplits = (db.splits || []).filter(
      s => s.caseId === c.id || (c.itemId && s.caseId === c.itemId)
    );
    const splitIds = new Set(caseSplits.map(s => Number(s.id)));
    const caseMoves = (db.movements || []).filter(m => m.caseId === c.id);
    const mainMoves = caseMoves
      .filter(m => m.splitId == null || m.splitId === '')
      .sort(sortNewest);
    const hasAnySplitMove = caseMoves.some(
      m => m.splitId != null && m.splitId !== '' && splitIds.has(Number(m.splitId))
    );

    // 1) Check main branch status.
    //    - If main-branch moves exist, verify the newest status-bearing move isn't closed.
    //    - Only fall back to c.createdAt when NO main moves AND NO split moves exist
    //      (legacy cases registered directly in FSL/Expert/Court without movement rows).
    //      This prevents bogus createdAt alerts when a case's status was set by a split move.
    const isClosed = isClosedStatus(c.status);
    if (isTrackableStatus(c.status)) {
      if (mainMoves.length > 0) {
        const latestMainWithStatus = mainMoves.find(m => inferMoveStatus(m) !== '');
        if (!latestMainWithStatus || !isClosedStatus(inferMoveStatus(latestMainWithStatus))) {
          const matchedMove = mainMoves.find(m => inferMoveStatus(m) === c.status) || mainMoves[0];
          const fallbackLoc = c.status === 'With FSL' ? 'FSL' : c.status === 'Expert Opinion Pending' ? 'Expert' : 'Court';
          checkStatusOverdue(c.status, matchedMove?.timestamp || c.createdAt, matchedMove?.toLocation || fallbackLoc, '');
        }
      } else if (!hasAnySplitMove) {
        const fallbackLoc = c.status === 'With FSL' ? 'FSL' : c.status === 'Expert Opinion Pending' ? 'Expert' : 'Court';
        checkStatusOverdue(c.status, c.createdAt, fallbackLoc, '');
      }
    }

    // 2) Safety net for unlinked multi-destination movements (splitId: null).
    //    Walk newest-first and stop at the first closed move ('In Malkhana' / 'Disposed')
    //    so returned/disposed items never emit stale alerts from older movements.
    if (!isClosed && mainMoves.length > 1) {
      const latestByStatus = new Map();
      for (const m of mainMoves) {
        const st = inferMoveStatus(m);
        if (isClosedStatus(st)) break;
        if (isTrackableStatus(st) && !latestByStatus.has(st)) {
          latestByStatus.set(st, m);
        }
      }
      for (const [st, m] of latestByStatus.entries()) {
        checkStatusOverdue(st, m.timestamp, m.toLocation, '');
      }
    }

    // 3) Check every split branch independently using its most recent status-bearing movement.
    //    - If returned to 'In Malkhana' or 'Disposed', no alert is emitted for that split.
    //    - Informational follow-up moves with status=null (e.g. "Court -> Scene") do NOT
    //      silently wipe out an active pending alert for that split.
    for (const sp of caseSplits) {
      const sm = caseMoves
        .filter(m => m.splitId != null && Number(m.splitId) === Number(sp.id))
        .sort(sortNewest);
      const latestWithStatus = sm.find(m => inferMoveStatus(m) !== '');
      if (!latestWithStatus) continue;
      const inferredStatus = inferMoveStatus(latestWithStatus);
      if (isClosedStatus(inferredStatus) || !isTrackableStatus(inferredStatus)) continue;
      checkStatusOverdue(inferredStatus, latestWithStatus.timestamp, latestWithStatus.toLocation, sp.title || `Split #${sp.id}`);
    }
  }

  // Inspection reminder (DEV-ADMIN only — enforced by scopedAlertsForReq)
  {
    const last = new Date(cfg.lastInspection);
    if (Number.isFinite(last.getTime())) {
      const next = new Date(last.getTime() + cfg.inspectionCycleDays * 86400000);
      const days = Math.floor((next - new Date()) / 86400000);
      out.push({
        level: days <= 7 ? 'warn' : 'urgent',
        title: `Quarterly inspection due — Malkhana, ${db.meta.station}`,
        desc:  `Last inspection: ${cfg.lastInspection}. Next due: ${next.toISOString().slice(0,10)}.`,
        days:  days <= 0 ? 'Overdue' : (days === 1 ? '1 day' : `${days} days`),
        category: 'inspection',
      });
    }
  }

  return out;
}

function scopedAlertsForReq(req, preScopedIds) {
  const { isDevAdmin } = reqOwnerScope(req);
  const scopedIds = preScopedIds || new Set(allCases().filter(c => visibleCaseToReq(c, req)).map(c => c.id));
  return getAlertIssues().filter(a => {
    // Inspection alert has no caseId -> strictly DEV-ADMIN only.
    if (!a.caseId) return isDevAdmin;
    // All case/split alerts -> strictly scoped to the caller's own station.
    return scopedIds.has(a.caseId);
  });
}

function scanAlerts() {
  const out = computeAlerts();
  // Persist into alert_issues. Catch so an unhandled rejection can't crash
  // the process if the alertIssues write fails after a PATCH.
  mutate(d => { d.alertIssues = out; })
    .catch(e => console.error('[alerts] failed to persist alertIssues:', e.message));
  return out;
}
function getAlertIssues() {
  return computeAlerts();
}

// =================== API: dashboard / cases / alerts ===================

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'e-malkhana', time: nowISO() });
});

// =================== API: MM login ===================
// POST /api/login   { loginId, password? }
// Returns the user record on success, 401 on failure.
app.post('/api/login', async (req, res) => {
  const { loginId, password } = req.body || {};
  const db = getDb();
  // Normalise: trim + uppercase, then accept EITHER the official id (MM-001)
  // OR the officer's name (full name or first name, case-insensitive). This
  // matches the real-world flow where MMs type what they remember — the
  // ledger says "Rakesh" but the form field says "MM-001" and confusion follows.
  const raw = String(loginId || '').trim();
  const idKey = raw.toUpperCase();
  const nameKey = raw.toLowerCase().replace(/\s+/g, ' ').trim();

  // Manual Developer Admin login (works on VM too even when quick-login is hidden
  // or E_MALKHANA_LOCAL_LOGIN=off). Env overrides supported: DEV_ADMIN_UPC / DEV_ADMIN_PIN.
  const devAdminUpc = String(process.env.DEV_ADMIN_UPC || 'DEV-ADMIN').trim().toUpperCase();
  if (idKey === devAdminUpc) {
    const supplied = String(password == null ? '' : password);
    const envPin = process.env.DEV_ADMIN_PIN;
    let ok = false;
    if (envPin != null && String(envPin).length > 0) {
      const a = Buffer.from(supplied);
      const b = Buffer.from(String(envPin));
      ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    } else {
      const [salt, expectedHex] = 'emalkhana-dev-admin-v1:39911169ec7acfe39d4d5f9b29942ab4c6926cc18f5c65690f29b63ebc7cf9a7'.split(':');
      const derived = crypto.scryptSync(supplied, salt, 32);
      const expected = Buffer.from(expectedHex, 'hex');
      ok = derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    }
    if (!ok) {
      return res.status(401).json({ error: 'Wrong PIN.' });
    }
    const devUser = {
      id: 'DEV-ADMIN',
      initials: 'DA',
      name: 'Developer Admin',
      rank: 'Admin',
      designation: 'Developer Admin',
      station: 'Demo Data Sandbox (All Demo)',
      source: 'LOCAL',
    };
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json({ user: devUser, station: devUser.station, asOf: formatAsOf(new Date()), authSource: 'LOCAL' });
    await auditMm({ mm: { id: devUser.id, name: devUser.name } }, 'login', devUser.id, 'Developer Admin signed in');
    return;
  }

  // Local (demo / desk-created) accounts can be switched OFF for a real
  // deployment: E_MALKHANA_LOCAL_LOGIN=off leaves HRMS as the ONLY way in, so
  // no passwordless demo row can ever stand in for an officer.
  const localLoginEnabled = String(process.env.E_MALKHANA_LOCAL_LOGIN || 'on').toLowerCase() !== 'off';
  // Only dedicated TEST-* accounts may sign in via the local `users` table
  // (DEV-ADMIN is handled separately above). Real HRMS officers MUST always
  // verify live against HRMS even if stale rows exist in VM/Prod `users`.
  const users = localLoginEnabled
    ? (db.users || []).filter(x => /^TEST-/i.test(String(x.id || '').trim()))
    : [];
  const u = users.find(x =>
    x.id.toUpperCase() === idKey
    || (x.name || '').toLowerCase() === nameKey
    || (x.name || '').toLowerCase().split(/\s+/).includes(nameKey)          // any single word
    || (nameKey.length >= 3 && (x.name || '').toLowerCase().includes(nameKey))  // "rakesh sharma" → "SI Rakesh Sharma"
  );
  if (!u) {
    // ---- HRMS (SETU) officer sign-in — MM and SHO only --------------------
    // Check if the officer has set a custom password via Forgot/Change Password
    // first. Always re-read live role & station from HRMS so a transferred or
    // re-roled officer reflects immediately.
    const liveWho = await hrmsLookupOfficerForOtp(raw).catch(() => null);
    if (liveWho?.ok) {
      const customCheck = await verifyCustomPassword(liveWho.user.id, String(password == null ? '' : password));
      if (customCheck.hasCustom) {
        if (!customCheck.ok) {
          return res.status(401).json({
            error: 'Wrong password.',
            hint: 'Use Forgot Password if you do not remember your password.',
            code: 'bad_pin',
            authSource: 'HRMS',
          });
        }
        const signedUser = liveWho.user;
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.json({
          user: signedUser,
          station: signedUser.station || db.meta.station,
          asOf: formatAsOf(new Date()),
          authSource: 'HRMS',
        });
        await auditMm({ mm: { id: signedUser.id, name: signedUser.name } }, 'login',
          signedUser.id, `${signedUser.designation} signed in from HRMS (UPC ${signedUser.upc})`);
        return;
      }
    }

    const attempt = await hrmsAuthenticate(raw, password);
    if (attempt.ok) {
      const signedUser = attempt.user;
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.json({
        user: signedUser,
        station: signedUser.station || db.meta.station,
        asOf: formatAsOf(new Date()),
        authSource: 'HRMS',
      });
      await auditMm({ mm: { id: signedUser.id, name: signedUser.name } }, 'login',
        signedUser.id, `${signedUser.designation} signed in from HRMS (UPC ${signedUser.upc})`);
      return;
    }
    const statusCode = ['not_allowed', 'unit_not_allowed'].includes(attempt.code) ? 403 : 401;
    return res.status(statusCode).json({
      error: attempt.error,
      hint: attempt.hint,
      code: attempt.code,
      authSource: 'HRMS',
      suggestions: attempt.code === 'unavailable' ? [] : users.map(x => x.id),
      ...(attempt.code === 'not_allowed' ? {} : {
        hint2: localLoginEnabled ? 'Use your MM Login ID (e.g. MM-001) or your HRMS UPC + PIN.' : undefined,
      }),
    });
  }
  if (u.password && password !== u.password) {
    return res.status(401).json({ error: 'wrong password', hint: `Demo password: ${process.env.DEMO_PW || 'malkhana2026'}` });
  }
  // strip the password before returning
  const { password: _pw, ...safe } = u;
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.json({ user: { ...safe, source: safe.source || 'LOCAL' }, station: db.meta.station, asOf: formatAsOf(new Date()), authSource: 'LOCAL' });
  // Audit the login (using the same request that we now know is authenticated)
  await auditMm({ mm: { id: u.id, name: u.name } }, 'login', u.id, `Malkhana Moharrir signed in`);
});

// ---- Mobile / UPC OTP Login (same HRMS + BSNL pattern as SETU) ------------
app.post('/api/login/otp/start', async (req, res) => {
  try {
    if (!isOtpLoginEnabled()) {
      return res.status(403).json({ error: 'OTP login is switched off.' });
    }
    const identifier = String(req.body?.identifier || '').trim();
    if (!identifier) {
      return res.status(400).json({ error: 'Enter your registered mobile number or UPC.' });
    }
    const who = await hrmsLookupOfficerForOtp(identifier);
    if (!who.ok) {
      const status = ['not_allowed', 'unit_not_allowed'].includes(who.code) ? 403
        : who.code === 'unavailable' ? 503
          : 404;
      return res.status(status).json({ error: who.error, hint: who.hint, code: who.code });
    }
    const challenge = await startOtpChallenge({
      user: who.user,
      mobile: who.mobile,
      ip: req.ip || '',
    });
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json({
      ok: true,
      ...challenge,
      displayName: who.user.name,
      designation: who.user.designation,
      station: who.user.station,
      ttlMinutes: OTP_TTL_MINUTES,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Could not start OTP login.' });
  }
});

app.post('/api/login/otp/verify', async (req, res) => {
  try {
    const challengeId = String(req.body?.challengeId || '').trim();
    const code = String(req.body?.code || '').trim();
    const { user } = await verifyOtpChallenge({ challengeId, code });
    const db = getDb();
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json({
      user,
      station: user.station || db.meta.station,
      asOf: formatAsOf(new Date()),
      authSource: 'HRMS_OTP',
    });
    await auditMm({ mm: { id: user.id, name: user.name } }, 'login',
      user.id, `${user.designation} signed in via OTP (UPC ${user.upc})`);
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'OTP verification failed.' });
  }
});

// ---- Forgot Password (SHO & MM only, OTP via HRMS-registered mobile) ------
app.post('/api/auth/forgot/start', async (req, res) => {
  try {
    const identifier = String(req.body?.identifier || '').trim();
    if (!identifier) {
      return res.status(400).json({ error: 'Enter your UPC or HRMS-registered mobile number.' });
    }
    const who = await hrmsLookupOfficerForOtp(identifier);
    if (!who.ok) {
      const status = ['not_allowed', 'unit_not_allowed'].includes(who.code) ? 403
        : who.code === 'unavailable' ? 503
          : 404;
      return res.status(status).json({ error: who.error, hint: who.hint, code: who.code });
    }
    const challenge = await startOtpChallenge({
      user: { ...who.user, __purpose: 'reset' },
      mobile: who.mobile,
      ip: req.ip || '',
    });
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json({
      ok: true,
      ...challenge,
      displayName: who.user.name,
      designation: who.user.designation,
      role: who.user.malkhanaRole || who.user.hrmsRole,
      station: who.user.station,
      upc: who.user.upc,
      ttlMinutes: OTP_TTL_MINUTES,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Could not start password reset.' });
  }
});

app.post('/api/auth/forgot/verify', async (req, res) => {
  try {
    const challengeId = String(req.body?.challengeId || '').trim();
    const code = String(req.body?.code || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
    }
    const { user } = await verifyOtpChallenge({ challengeId, code });
    const upc = String(user?.upc || user?.id || '').trim();
    if (newPassword.toLowerCase() === upc.toLowerCase()) {
      return res.status(400).json({ error: 'Your new password cannot be your own UPC. Choose a different password.' });
    }
    // Re-verify live HRMS role & district scope before committing reset.
    const live = await hrmsLookupOfficerForOtp(upc);
    if (!live.ok) {
      const status = ['not_allowed', 'unit_not_allowed'].includes(live.code) ? 403 : 403;
      return res.status(status).json({ error: live.error, hint: live.hint, code: live.code });
    }
    await setCustomPassword(live.user.id, newPassword);
    await auditMm({ mm: { id: live.user.id, name: live.user.name } }, 'password_reset',
      live.user.id, `${live.user.designation} reset password via HRMS OTP (UPC ${live.user.upc})`);
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json({
      ok: true,
      user: live.user,
      message: `Password updated for ${live.user.name} (${live.user.designation}).`,
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Could not reset password.' });
  }
});

// ---- Change Password (logged-in officer, no OTP needed) -------------------
app.post('/api/auth/change-password', async (req, res) => {
  try {
    const loginId = String(req.headers['x-mm-id'] || '').trim().toUpperCase();
    if (!loginId) {
      return res.status(401).json({ error: 'Sign in required.' });
    }
    const devAdminUpc = String(process.env.DEV_ADMIN_UPC || 'DEV-ADMIN').trim().toUpperCase();
    if (loginId === devAdminUpc) {
      return res.status(400).json({ error: 'Developer Admin PIN is managed via environment configuration.' });
    }
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '').trim();
    if (!currentPassword) {
      return res.status(400).json({ error: 'Enter your current password / PIN.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
    }
    if (newPassword.toLowerCase() === loginId.toLowerCase()) {
      return res.status(400).json({ error: 'Your new password cannot be your own UPC / Login ID.' });
    }

    // Verify current credential: custom scrypt hash if set, else HRMS default PIN.
    const customCheck = await verifyCustomPassword(loginId, currentPassword);
    let currentOk = false;
    let officerName = String(req.headers['x-mm-name'] || loginId).trim();
    if (customCheck.hasCustom) {
      currentOk = customCheck.ok;
    } else {
      const attempt = await hrmsAuthenticate(loginId, currentPassword);
      if (attempt.ok) {
        currentOk = true;
        officerName = attempt.user.name;
      } else if (attempt.code === 'not_found') {
        const db = getDb();
        const localUser = (db.users || []).find(x => x.id.toUpperCase() === loginId);
        if (localUser && (!localUser.password || localUser.password === currentPassword)) {
          currentOk = true;
          officerName = localUser.name;
        }
      } else if (['not_allowed', 'unit_not_allowed'].includes(attempt.code)) {
        return res.status(403).json({ error: attempt.error, hint: attempt.hint });
      }
    }
    if (!currentOk) {
      return res.status(401).json({ error: 'Current password / PIN is incorrect.' });
    }

    await setCustomPassword(loginId, newPassword);
    await auditMm({ mm: { id: loginId, name: officerName } }, 'password_changed',
      loginId, `${officerName} changed password`);
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.json({ ok: true, message: 'Password updated successfully.' });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Could not change password.' });
  }
});

app.get('/api/users', (_req, res) => {
  const db = getDb();
  // Never return the password field
  res.json((db.users || []).map(({ password, ...u }) => u));
});

// GET /api/login-config -> how this deployment signs officers in.
// The sign-in screen uses it to hide the demo quick-login tiles on a real
// (HRMS-only) deployment instead of showing buttons that are guaranteed to fail.
app.get('/api/login-config', (_req, res) => {
  const localLoginEnabled = String(process.env.E_MALKHANA_LOCAL_LOGIN || 'on').toLowerCase() !== 'off';
  res.json({
    localLoginEnabled,
    authSource: localLoginEnabled ? 'LOCAL+HRMS' : 'HRMS',
    roles: ['MM', 'SHO'],
    // e-Malkhana is enabled for one district only (E_MALKHANA_UNIT_ROOTS).
    scopeLabel: hrmsScopeLabel(),
    unitScope: process.env.E_MALKHANA_UNIT_ROOTS || 'panipat-district',
    pinHint: `4-digit departmental PIN (default ${process.env.E_MALKHANA_PIN || '1234'})`,
    identityField: 'UPC / Belt No.',
  });
});

// Data-scoping helpers:
//   - DEV-ADMIN owns all demo data (`ownerStation === 'DEV-SANDBOX'`).
//   - Every real Panipat SHO & MM sees ONLY their own station's data (clean
//     empty state until they register real items — demo data never leaks).
function reqOwnerScope(req) {
  const id = String(req?.headers?.['x-mm-id'] || '').trim().toUpperCase();
  const station = String(req?.headers?.['x-mm-station'] || '').trim();
  const isDevAdmin = id === 'DEV-ADMIN';
  return { isDevAdmin, station: isDevAdmin ? 'DEV-SANDBOX' : station };
}

function visibleCaseToReq(c, req) {
  if (!req) return true;
  const { isDevAdmin, station } = reqOwnerScope(req);
  const owner = String(c?.ownerStation || '').trim();
  if (isDevAdmin) return owner === 'DEV-SANDBOX' || owner === '';
  if (owner === 'DEV-SANDBOX') return false;
  if (!station) return owner === '';
  return owner.toLowerCase() === station.toLowerCase();
}

app.get('/api/dashboard', async (req, res, next) => { try {
  const db = getDb();
  const scopedCases = allCases().filter(c => visibleCaseToReq(c, req));
  const scopedIds = new Set(scopedCases.map(c => c.id));
  const isDevAdmin = reqOwnerScope(req).isDevAdmin;

  const countsBySec = new Map();
  for (const c of scopedCases) {
    const letter = String(c.section || '').replace(/^PART\s+/i, '').trim();
    if (letter) countsBySec.set(letter, (countsBySec.get(letter) || 0) + 1);
  }
  const activeSections = await getStationSectionsForReq(req, { activeOnly: true, scopedCases });

  const stats = {
    totalProperty:   scopedCases.length,
    pendingDisposal: scopedCases.filter(c => c.status !== 'Disposed').length,
    expertPending:   scopedCases.filter(c => c.status === 'Expert Opinion Pending').length,
    withFSL:         scopedCases.filter(c => c.status === 'With FSL').length,
    transfers:       scopedCases.filter(c => c.status === 'Transfer').length,
  };
  const scopedMovements = [...(db.movements || [])]
    .filter(m => scopedIds.has(m.caseId))
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
    .slice(0, 8)
    .map(m => {
      const c = scopedCases.find(x => x.id === m.caseId);
      const from = m.fromLocation === '—' ? 'New' : m.fromLocation;
      return {
        fir: c?.firNo || m.caseId,
        item: c?.itemType || '—',
        movement: `${from} → ${m.toLocation}`,
        by: m.movedBy || '—',
        time: m.timestamp,
      };
    });
  const scopedAlerts = scopedAlertsForReq(req, scopedIds).slice(0, 3);

  res.json({
    officer: db.officer,
    racks: activeSections,
    stats,
    recentMovements: scopedMovements,
    priorityAlerts: scopedAlerts,
  });
} catch (e) { next(e); } });

app.get('/api/cases', (req, res) => {
  res.json(allCases().filter(c => visibleCaseToReq(c, req)));
});

app.get('/api/cases/:id', (req, res, next) => {
  try {
    const db = getDb();
    const row = findOrThrow(req.params.id);
    if (!visibleCaseToReq(row, req)) {
      return res.status(404).json({ error: 'not found' });
    }
    res.json(decorateCaseRow(withFreshSectionName(row, db), db));
  }
  catch (e) { next(e); }
});

app.post('/api/cases', async (req, res, next) => {
  try {
    const out = await createOneCase(req, req.body || {});
    res.status(201).json(withFreshSectionName(out.newCase, getDb()));
  } catch (e) { next(e); }
});

// Shared case-creation logic used by POST /api/cases (single item) and
// POST /api/cases/batch (multiple items under one FIR/DD).  Validates the
// FIR/DD number, section, item type, and BNS legal sections; mints a UNIQUE
// Malkhana Sr. No. (sequence) per item; returns the new case row + metadata
// the caller needs to write the per-item case_property row.
async function createOneCase(req, body) {
  const required = []; // firOrDd, itemType, section, photo, seizingOfficer are optional at API level
  for (const k of required) if (!body[k]) { const e = new Error(`missing field: ${k}`); e.status = 400; throw e; }

  const secLetter = String(body.section || '').trim().replace(/^PART\s+/i, '').toUpperCase();
  const section = secLetter ? db_sectionByLetter(secLetter, sectionOwnerKey(req)) : null;
  const rawFir = String(body.firOrDd || body.firNo || '').trim();
  const cleanFir = (rawFir && rawFir !== 'FIR' && rawFir !== 'DD' && rawFir !== 'FIR ' && rawFir !== 'DD ') ? rawFir : '';
  const itemId = body.itemId || await nextMalkhanaSrNo();
  const id = itemId;
  const createdAt = nowISO();

  // Item Type: optional controlled-vocabulary link.  The MM picks
  // from /api/item-types dropdown (per section).  If supplied we
  // validate it exists + belongs to the chosen section; the free-text
  // `description` (e.g. "80 grams, sealed poly bag") carries the
  // case-specific specifics instead of overloading itemType.
  let itemTypeId = null, itemTypeName = null;
  if (body.itemTypeId != null && body.itemTypeId !== '' && body.itemTypeId !== 0) {
    const it = await resolveItemTypeById(Number(body.itemTypeId), sectionOwnerKey(req));
    if (!it) { const e = new Error(`unknown item type id: ${body.itemTypeId}`); e.status = 400; throw e; }
    if (section && it.sectionLetter !== section.letter) {
      const e = new Error(`item type "${it.name}" belongs to Part ${it.sectionLetter}, not Part ${section.letter}`);
      e.status = 400; throw e;
    }
    itemTypeId = it.id;
    itemTypeName = it.name;
  }
  // Multi-section support: the user can book a case under several legal
  // sections across multiple acts at once (e.g. "BNS 101 — Murder" +
  // "NDPS 20 — Possession of cannabis").  `body.legalSections` is an
  // ordered array of section keys, each formatted as "ACT:N" (e.g.
  // "BNS:101", "NDPS:20", "IPC:304A").  Each is validated against the
  // multi-act reference table; the legacy `legalSection`/`legalSectionTitle`
  // columns keep the PRIMARY (first) entry's bare number + title for the
  // register tag / reports.
  let legalSection = null, legalSectionTitle = null;
  let legalSections = [], legalSectionsTitles = [];
  let legalSectionsActs = [], legalSectionsNos = [];
  if (Array.isArray(body.legalSections) && body.legalSections.length) {
    for (const raw of body.legalSections) {
      const hit = db_legalSectionByKey(raw);
      if (hit) {
        legalSectionsActs.push(hit.actCode);
        legalSectionsNos.push(hit.sectionNo);
        legalSections.push(`${hit.actCode}:${hit.sectionNo}`);
        legalSectionsTitles.push(hit.title);
      } else {
        // Fallback: accept the raw key without validation so legacy
        // single-act BNS rows don't break.
        const parsed = parseLegalKey(raw);
        if (parsed) {
          legalSectionsActs.push(parsed.actCode);
          legalSectionsNos.push(parsed.sectionNo);
          legalSections.push(`${parsed.actCode}:${parsed.sectionNo}`);
          legalSectionsTitles.push('');
        }
      }
    }
    legalSection = legalSectionsNos[0] || null;
    legalSectionTitle = legalSectionsTitles[0] || null;
  } else if (body.legalSection) {
    // Backward-compat: single section still accepted.
    const hit = db_legalSectionByKey(body.legalSection);
    if (hit) {
      legalSectionsActs = [hit.actCode];
      legalSectionsNos = [hit.sectionNo];
      legalSections = [`${hit.actCode}:${hit.sectionNo}`];
      legalSectionsTitles = [hit.title];
      legalSection = hit.sectionNo;
      legalSectionTitle = hit.title;
    } else {
      const secNo = String(body.legalSection).replace(/^BNS\s+/i, '').trim();
      const parsed = parseLegalKey(body.legalSection);
      legalSection = secNo || null;
      legalSectionTitle = '';
      legalSectionsActs = parsed ? [parsed.actCode] : ['BNS'];
      legalSectionsNos = parsed ? [parsed.sectionNo] : [secNo];
      legalSections = parsed ? [`${parsed.actCode}:${parsed.sectionNo}`] : [secNo];
      legalSectionsTitles = [''];
    }
  } else if (body.usSections || body.us_sections) {
    const rawUs = String(body.usSections || body.us_sections).trim();
    if (rawUs) {
      // Legacy "NDPS 21, 22" style free-text — accept as-is, mark as BNS.
      legalSection = rawUs;
      legalSectionTitle = '';
      legalSections = [rawUs];
      legalSectionsTitles = [''];
      legalSectionsActs = [];
      legalSectionsNos = [];
    }
  }
  const newCase = {
    id,
    firNo: cleanFir,
    ownerStation: reqOwnerScope(req).station,
    itemType:   itemTypeName || body.itemType || '',
    itemSub:    body.itemSub || '',
    section:    section ? `PART ${section.letter}` : '',
    status:     body.status || (cleanFir ? 'In Malkhana' : 'Seized'),
    seizingOfficer: body.seizingOfficer,
    itemId,
    imageUrl:   body.photo || undefined,
    skipAutoImage: !body.photo,                              // protect newly-registered cases from auto-dummy
    docRef:     body.supportingDoc || undefined,             // optional — seizure memo URL
    legalSection,
    legalSectionTitle,
    legalSections,
    legalSectionsTitles,
    legalSectionAct: legalSectionsActs[0] || null,        // primary act code
    legalSectionsActs: legalSectionsActs || [],            // parallel array
    itemTypeId: itemTypeId != null ? itemTypeId : undefined,
    description: body.description || undefined,
    createdAt,
  };
  await mutate(d => { d.cases.push(newCase); rebuildSectionCountsIn(d); });
  await auditMm(req, 'case.create', id, `Registered item: ${newCase.itemType || 'Uncategorized'} (${section ? `Part ${section.letter} — ${section.name}` : 'No Location'}) — seized by ${body.seizingOfficer}${legalSection ? ` — ${(legalSectionsActs[0] || 'BNS')} ${legalSection} (${legalSectionTitle})` : ''} — Sr. No. ${itemId}`);
  return { newCase, itemId, legalSection, legalSectionTitle };
}

// POST /api/cases/batch  — register several items under one FIR/DD in a
// single request.  Body:
//   { firOrDd, firNo?, recordType?, ...firMaster,   // FIR/DD master upserted once
//     common: { seizedTime, witness1, witness2, quantity, placeOfSeizure,
//               physicalStorage, remarks, status, dateOfReceipt, receivedBy,
//               malkhanaLocation, seizedOn?, seizingOfficer? },
//     items: [ { itemType, section, sectionLetter, itemTypeId?, description?,
//                category?, malkhanaSection?, legalSections?, photo?,
//                popupFields:[{key,value}], sealSealed?, sealNo?, sealBy? } ] }
// Each item gets its OWN unique Malkhana Sr. No.  The FIR master is upserted
// once; the common block + per-item case_property rows are written under
// each item's Sr. No.  Returns { items: [{ itemId, ... }], firNo }.
app.post('/api/cases/batch', async (req, res, next) => {
  try {
    const body = req.body || {};
    const rawFir = String(body.firOrDd || body.firNo || '').trim();
    const firNo = (rawFir && rawFir !== 'FIR' && rawFir !== 'DD' && rawFir !== 'FIR ' && rawFir !== 'DD ') ? rawFir : '';
    if (!Array.isArray(body.items) || !body.items.length) {
      const e = new Error('items[] is required (at least one)'); e.status = 400; throw e;
    }
    // 1) Upsert FIR/DD master once if firNo is present.
    if (firNo && (body.policeStation !== undefined || body.recordType || body.ddDate || body.natureOfDd)) {
      await upsertFirMaster({
        firNo, recordType: body.recordType || 'FIR',
        policeStation: body.policeStation || '', firDate: body.firDate || null,
        usSections: body.usSections || null, io: body.io || null,
        ddDate: body.ddDate || null, natureOfDd: body.natureOfDd || null,
        nameOfDeceased: body.nameOfDeceased || null, reportingPerson: body.reportingPerson || null,
        actualSeizureDdNo: body.actualSeizureDdNo || null, actualSeizureDate: body.actualSeizureDate || null,
      });
    }
    // 2) Common block (copied onto every item, with per-item overrides below).
    const c = body.common || {};
    const created = [];
    for (const it of body.items) {
      // Upload an inline data: URL photo AT MOST ONCE; if client already sent an
      // uploaded /api/uploads/... or http(s) URL, reuse that exact URL everywhere
      // so newCase.imageUrl, case_property.photoUrl, and attachments stay identical.
      const resolvedPhotoUrl = it.photo
        ? (/^data:/i.test(String(it.photo).trim()) ? await apiUploadInline(it.photo) : String(it.photo).trim())
        : undefined;
      const one = await createOneCase(req, {
        firOrDd: firNo,
        firNo,
        itemType: it.itemType,
        itemSub: it.itemSub || '',
        section: it.sectionLetter || it.section,   // accept either letter or "PART X"
        seizingOfficer: it.seizingOfficer || c.seizingOfficer || '',
        itemTypeId: it.itemTypeId != null ? it.itemTypeId : null,
        legalSections: it.legalSections || c.legalSections || [],
        description: it.description || '',
        photo: resolvedPhotoUrl || undefined,
        status: it.status || c.status || (firNo ? 'In Malkhana' : 'Seized'),
      });
      // 3) Write the case_property (common + per-item specific + seal block).
      const common = {
        firNo,
        seizedTime: it.seizedTime ?? c.seizedTime,
        witness1: c.witness1, witness2: c.witness2,
        quantity: it.quantity ?? c.quantity,
        placeOfSeizure: it.placeOfSeizure ?? c.placeOfSeizure,
        physicalStorage: it.physicalStorage ?? c.physicalStorage,
        photoUrl: resolvedPhotoUrl || c.photoUrl,
        remarks: it.remarks ?? c.remarks,
        status: it.status || c.status || (firNo ? 'In Malkhana' : 'Seized'),
        dateOfReceipt: it.dateOfReceipt ?? c.dateOfReceipt,
        receivedBy: it.receivedBy ?? c.receivedBy,
        malkhanaLocation: it.malkhanaLocation ?? c.malkhanaLocation,
        sealSealed: it.sealSealed ?? null,
        sealNo: it.sealNo ?? null,
        sealBy: it.sealBy ?? null,
      };
      const fields = Array.isArray(it.popupFields)
        ? it.popupFields.map(f => ({ key: f.key, value: f.value }))
        : [];
      // Persist the item's chosen Malkhana Section (placement) as a field too.
      if (it.malkhanaSection) fields.push({ key: 'malkhana_section', value: it.malkhanaSection });
      if (it.category) fields.push({ key: 'category', value: it.category });
      await upsertCaseProperty(one.itemId, common, fields);
      created.push({ itemId: one.itemId, itemType: one.newCase.itemType, section: one.newCase.section });
    }
    // Refresh the in-memory mirror's caseProperty / firMaster slices so the
    // freshly-registered item's Received-By + FIR-Date join correctly on the
    // very next detail GET (decorateCaseRow reads them from the mirror).
    // Best-effort: never fails the registration that already succeeded.
    try {
      await syncRegistrationMirrors(created[0]?.itemId, firNo);
    } catch { /* no-op */ }
    res.status(201).json({ firNo, items: created });
  } catch (e) { next(e); }
});

// Upload endpoint — accepts JSON { name, type, dataUrl } where dataUrl is
// a `data:<mime>;base64,...` string.  Saves the file and returns its URL.
app.post('/api/upload', async (req, res) => {
  const { name, dataUrl } = req.body || {};
  if (!name || !dataUrl) return res.status(400).json({ error: 'name and dataUrl are required' });
  const m = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!m) return res.status(400).json({ error: 'dataUrl must be data:<mime>;base64,<...>' });
  const mime = m[1].toLowerCase();
  const isAllowed = mime.startsWith('image/') || mime.startsWith('video/') || mime === 'application/pdf';
  if (!isAllowed) return res.status(400).json({ error: 'Only photo, video, or PDF files are allowed' });
  const extRaw = (mime.split('/')[1] || 'bin').replace(/[^a-z0-9]+/gi, '').toLowerCase();
  const ext = extRaw === 'quicktime' ? 'mov' : extRaw === 'jpeg' ? 'jpg' : extRaw;
  const safeBase = name.replace(/\.[^/.]+$/, '').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'file';
  const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${safeBase}.${ext}`;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 25 * 1024 * 1024) return res.status(413).json({ error: 'file too large (25MB max)' });
  const url = writeUpload(filename, buf);
  await auditMm(req, 'file.upload', name, `Uploaded ${humanBytes(buf.length)} (${mime}) → ${url}`);
  res.status(201).json({ url, filename, mime, bytes: buf.length });
});

function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// Upload a data: URL photo and return its public URL.  Used by the batch
// registration endpoint so a per-item photo can be attached inline.  Returns
// null if the value isn't a valid data URL (caller falls back to common).
async function apiUploadInline(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const m = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!m) return null;
  const mime = m[1];
  const ext = mime.split('/')[1] || 'bin';
  const safeName = `item-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 10 * 1024 * 1024) return null;
  return writeUpload(safeName, buf);
}

app.patch('/api/cases/:id/status', async (req, res, next) => {
  try {
    const id = req.params.id;
    const { status } = req.body || {};
    if (!STATUSES.includes(status)) { const e = new Error('invalid status'); e.status = 400; throw e; }
    let updated = null;
    await mutate(d => {
      const c = d.cases.find(x => x.id === id);
      if (!c) { const e = new Error('case not found'); e.status = 404; throw e; }
      c.status = status;
      updated = c;
    });
    await auditMm(req, 'case.status', id, `Changed status: ${id} → ${status}`);
    res.json(updated);
  } catch (e) { next(e); }
});

// =================== helpers (case_property + fir_master writes) ===================
//
// The PATCH /api/cases/:id handler below can edit fields that live in
// sibling tables (case_property.received_by, fir_master.fir_date).  These
// helpers keep the in-memory mirror and Postgres in lock-step so the
// subsequent decorateCaseRow() pass (called by withFreshSectionName before
// res.json) sees the freshly-written value.

function ensureCasePropertyFor(c) {
  const db = getDb();
  if (!db.caseProperty) db.caseProperty = [];
  let cp = db.caseProperty.find(p => p.itemId && p.itemId.toLowerCase() === String(c.itemId || '').toLowerCase());
  if (!cp) {
    cp = { itemId: c.itemId, firNo: c.firNo || null, receivedBy: null };
    db.caseProperty.push(cp);
  } else if (!cp.firNo && c.firNo) {
    cp.firNo = c.firNo;
  }
  return cp;
}

async function dbSaveCaseProperty(cp) {
  // Mirror upsertCaseProperty in db.js — but keeps the in-memory copy the
  // source of truth so subsequent reads see the new value immediately.
  // Signature is upsertCaseProperty(itemId, common, fields); the in-memory
  // `cp` row has the exact `common` shape (firNo, seizedTime, …), so pass it
  // as the middle arg and stash any per-item popup fields on cp._fields.
  if (!cp || !cp.itemId) return;
  const { upsertCaseProperty } = await import('./db.js').catch(() => ({}));
  if (typeof upsertCaseProperty === 'function') {
    await upsertCaseProperty(cp.itemId, cp, Array.isArray(cp._fields) ? cp._fields : []);
  }
}

async function upsertFirMasterPartial({ firNo, firDate }) {
  if (!firNo) return;
  const db = getDb();
  if (!db.firMaster) db.firMaster = [];
  let fm = db.firMaster.find(f => f.firNo && f.firNo.toLowerCase() === firNo.toLowerCase());
  if (!fm) {
    fm = { firNo, policeStation: '', firDate: firDate || null, usSections: null, io: null,
           recordType: 'FIR', ddDate: null, natureOfDd: null, nameOfDeceased: null,
           reportingPerson: null, actualSeizureDdNo: null, actualSeizureDate: null };
    db.firMaster.push(fm);
  } else {
    fm.firDate = firDate || null;
  }
  // Best-effort Postgres upsert (silently no-op if the helper changes shape).
  try {
    const { upsertFirMaster } = await import('./db.js');
    if (typeof upsertFirMaster === 'function') {
      await upsertFirMaster(fm);
    }
  } catch {}
}

// PATCH /api/cases/:id
//
// Edit the editable fields of a case from the Case Property Detail page.
// The case id itself is immutable (it's the FIR/DD number — renaming that
// would break every movement / alert / QR link that points at it).  All
// other fields the user can see in the detail view are editable, but only
// the actually-rendered slim set (13 fields) — the Edit Case Property
// modal mirrors the on-screen detail card 1-for-1, not the full
// registration form.  Seal / per-category popup / DD-extras stay editable
// through the dedicated `/cases/batch` (registration) endpoint, NOT here.
//
// Body (all fields OPTIONAL — only present keys are touched):
//   {
//     itemType?, itemSub?, section?, seizingOfficer?, itemId?,
//     legalSection?, legalSections?, itemTypeId?, description?,
//     receivedBy?,   (Malkhana Moharrir → case_property.received_by)
//     firDate?,      (YYYY-MM-DD → fir_master.fir_date)
//     imageUrl?,     (data-URL OR URL OR null/"" to clear)
//     status?,       (must be one of STATUSES)
//     caseProperty?: { seizedTime?, receivedBy?, quantity?, remarks? }
//   }
//
// Returns the updated CaseRow (with fresh sectionName joined from the
// sections table, same as GET /api/cases/:id).
//
// Audit log entry is written for every successful update, summarising
// ONLY the fields that actually changed (so a no-op PATCH doesn't pollute
// the audit log).
app.patch('/api/cases/:id', async (req, res, next) => {
  try {
    const id = req.params.id;
    const body = req.body || {};

    // Allow-list of editable keys.  Anything outside this list is silently
    // dropped.  Mirrors the Edit Case Property modal, which exposes EVERY
    // column RegisterCaseModal captures (superset match): the case-level
    // fields, the case_property payload (incl. seal block + quantity), and
    // the firMaster payload (DD-extras + actual seizure columns).
    // See client/src/components/CasePropertyDetail.tsx for the matching form.
    //
    // shortVal: trim noisy strings for the audit log diff so a 200-char
    // remarks change doesn't balloon the entry to multiple lines.
    const shortVal = (s) => (s == null ? '—' : String(s).length > 30 ? String(s).slice(0, 27) + '…' : String(s));
    const ALLOWED = ['itemType', 'itemSub', 'section', 'seizingOfficer', 'itemId', 'legalSection',
                      'legalSections', 'itemTypeId', 'description',
                      'receivedBy', 'firDate', 'firNo', 'imageUrl', 'status',
                      'caseProperty', 'firMaster'];
    const patch = {};
    for (const k of ALLOWED) {
      if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k];
    }
    if (Object.keys(patch).length === 0) { const e = new Error('no editable fields supplied'); e.status = 400; throw e; }

    // Validate status if provided (same allow-list as PATCH /:id/status).
    if (Object.prototype.hasOwnProperty.call(patch, 'status') && !STATUSES.includes(patch.status)) {
      const e = new Error(`invalid status: ${patch.status}`); e.status = 400; throw e;
    }
    // Normalise empty firDate to null so we can clear it.
    let newFirDate = undefined;          // undefined = no change requested
    if (Object.prototype.hasOwnProperty.call(patch, 'firDate')) {
      const raw = patch.firDate;
      if (raw == null || String(raw).trim() === '') newFirDate = null;
      else {
        // Accept YYYY-MM-DD or display formats like "17 Jul 2026".
        const iso = String(raw).trim().match(/^\d{4}-\d{2}-\d{2}$/) ? String(raw).trim()
          : (() => { const d = new Date(raw); return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10); })();
        if (!iso) { const e = new Error(`invalid firDate: ${raw}`); e.status = 400; throw e; }
        newFirDate = iso;
      }
    }
    let newImageUrl = undefined;        // undefined = no change requested
    if (Object.prototype.hasOwnProperty.call(patch, 'imageUrl')) {
      const raw = patch.imageUrl;
      if (raw == null || String(raw).trim() === '') {
        newImageUrl = null;
      } else {
        const s = String(raw).trim();
        // data: URL — upload via the existing inline helper and replace
        // the file on disk.  Caller is the Edit Case Property modal.
        if (s.startsWith('data:')) {
          const uploaded = await apiUploadInline(s);
          if (!uploaded) { const e = new Error('failed to upload photo (bad data URL)'); e.status = 400; throw e; }
          newImageUrl = uploaded;
        } else {
          // Pass-through URL (already on disk, e.g. user untouched it).
          newImageUrl = s;
        }
      }
    }
    let newReceivedBy = undefined;      // undefined = no change requested
    if (Object.prototype.hasOwnProperty.call(patch, 'receivedBy')) {
      const raw = patch.receivedBy;
      newReceivedBy = (raw == null || String(raw).trim() === '') ? '' : String(raw).trim();
    }

    // Normalise / validate section letter if provided.
    let newSectionLetter = null;
    if (patch.section != null) {
      const ownerKey = sectionOwnerKey(req);
      await ensureStationSectionsSeeded(ownerKey);
      const sec = db_sectionByLetter(patch.section, ownerKey);
      if (!sec) { const e = new Error(`unknown section: ${patch.section}`); e.status = 400; throw e; }
      newSectionLetter = sec.letter;
    }

    // Validate + normalise itemTypeId if provided.
    let newItemTypeId = undefined;        // undefined = no change requested
    let newItemTypeName = undefined;
    if (Object.prototype.hasOwnProperty.call(patch, 'itemTypeId')) {
      const raw = patch.itemTypeId;
      if (raw == null || raw === '' || raw === 0) {
        newItemTypeId = null;                    // clear the link
        newItemTypeName = null;
      } else {
        const it = await resolveItemTypeById(Number(raw), sectionOwnerKey(req));
        if (!it) { const e = new Error(`unknown item type: ${raw}`); e.status = 400; throw e; }
        if (newSectionLetter && it.sectionLetter !== newSectionLetter) {
          const e = new Error(`item type "${it.name}" belongs to Part ${it.sectionLetter}, not Part ${newSectionLetter}`);
          e.status = 400; throw e;
        }
        newItemTypeId = it.id;
        newItemTypeName = it.name;
      }
    }
    let newLegalSection = undefined;
    let newLegalSectionTitle = undefined;
    let newLegalSections = undefined;        // undefined = no change requested
    let newLegalSectionsTitles = undefined;
    if (Object.prototype.hasOwnProperty.call(patch, 'legalSections')) {
      // Multi-section edit: an array of section numbers.
      const arr = Array.isArray(patch.legalSections) ? patch.legalSections : [];
      const secs = [], tits = [];
      for (const raw of arr) {
        const trimmed = String(raw || '').trim();
        if (!trimmed) continue;
        const hit = db_legalSectionByKey(trimmed);
        if (hit) {
          secs.push(`${hit.actCode}:${hit.sectionNo}`);
          tits.push(hit.title);
        } else {
          // Allow custom / Act-prefixed sections (e.g. BNSS:9, NDPS:20, ARMS:25).
          const parsed = parseLegalKey(trimmed);
          secs.push(parsed ? `${parsed.actCode}:${parsed.sectionNo}` : trimmed);
          tits.push('');
        }
      }
      newLegalSections = secs;
      newLegalSectionsTitles = tits;
      newLegalSection = secs[0] || null;          // primary = first
      newLegalSectionTitle = tits[0] || null;
    } else if (Object.prototype.hasOwnProperty.call(patch, 'legalSection')) {
      const raw = patch.legalSection;
      if (raw == null || String(raw).trim() === '') {
        newLegalSection = null;
        newLegalSectionTitle = null;
      } else {
        const trimmed = String(raw).trim();
        const hit = db_legalSectionByKey(trimmed);
        if (hit) {
          newLegalSection = `${hit.actCode}:${hit.sectionNo}`;
          newLegalSectionTitle = hit.title;
        } else {
          const parsed = parseLegalKey(trimmed);
          newLegalSection = parsed ? `${parsed.actCode}:${parsed.sectionNo}` : trimmed;
          newLegalSectionTitle = '';
        }
      }
    }

    let updated = null;
    const changes = [];
    await mutate(async d => {
      const c = d.cases.find(x => x.id === id);
      if (!c) { const e = new Error('case not found'); e.status = 404; throw e; }

      // Apply each field + record a change line for the audit log.
      if ('itemType' in patch) {
        const v = String(patch.itemType || '').trim();
        if (!v) { const e = new Error('itemType cannot be empty'); e.status = 400; throw e; }
        if (c.itemType !== v) { changes.push(`item: "${c.itemType}" → "${v}"`); c.itemType = v; }
      }
      if ('itemSub' in patch) {
        const v = String(patch.itemSub || '').trim();
        if (c.itemSub !== v) { changes.push(`detail: "${c.itemSub || ''}" → "${v}"`); c.itemSub = v; }
      }
      if ('section' in patch) {
        if (c.section !== `PART ${newSectionLetter}`) {
          changes.push(`section: ${c.section} → PART ${newSectionLetter}`);
          c.section = `PART ${newSectionLetter}`;
        }
      }
      if ('seizingOfficer' in patch) {
        const v = String(patch.seizingOfficer || '').trim();
        if (!v) { const e = new Error('seizingOfficer cannot be empty'); e.status = 400; throw e; }
        if (c.seizingOfficer !== v) { changes.push(`officer: "${c.seizingOfficer}" → "${v}"`); c.seizingOfficer = v; }
      }
      if ('itemId' in patch) {
        const v = String(patch.itemId || '').trim();
        if (c.itemId !== v) { changes.push(`item id: ${c.itemId || ''} → ${v}`); c.itemId = v; }
      }
      if (newLegalSection !== undefined) {
        const oldSec = c.legalSection || '';
        const oldTit = c.legalSectionTitle || '';
        if (oldSec !== (newLegalSection || '') ||
            (newLegalSections !== undefined && JSON.stringify(c.legalSections || []) !== JSON.stringify(newLegalSections))) {
          if (newLegalSection) {
            const titleSuffix = newLegalSectionTitle ? ` (${newLegalSectionTitle})` : '';
            changes.push(`legal section: ${oldSec || '—'} → ${newLegalSection}${titleSuffix}`);
          } else {
            changes.push(`legal section: ${oldSec || '—'} → (cleared)`);
          }
          c.legalSection = newLegalSection || undefined;
          c.legalSectionTitle = newLegalSectionTitle || undefined;
          if (newLegalSections !== undefined) {
            c.legalSections = newLegalSections;
            c.legalSectionsTitles = newLegalSectionsTitles;
          }
        }
      }

      if (newItemTypeId !== undefined) {
        const oldId = c.itemTypeId || null;
        if (oldId !== newItemTypeId) {
          if (newItemTypeId) {
            changes.push(`item type: ${c.itemType || '—'} → ${newItemTypeName}`);
            // Mirror the canonical type name into itemType so the
            // register table keeps rendering a readable label.
            c.itemType = newItemTypeName || c.itemType;
          } else {
            changes.push(`item type: ${c.itemType || '—'} → (cleared)`);
          }
          c.itemTypeId = newItemTypeId || undefined;
        }
      }
      if ('description' in patch) {
        const v = patch.description == null ? '' : String(patch.description);
        if (c.description !== v) {
          const short = (s) => (s && s.length > 40 ? s.slice(0, 37) + '…' : (s || '—'));
          changes.push(`description: ${short(c.description)} → ${short(v)}`);
          c.description = v || undefined;
        }
      }
      if ('status' in patch) {
        const v = String(patch.status);
        if (c.status !== v) {
          changes.push(`status: ${c.status || '—'} → ${v}`);
          c.status = v;
          const cp = ensureCasePropertyFor(c);
          cp.status = v;
          await dbSaveCaseProperty(cp);
        }
      }
      if (newImageUrl !== undefined) {
        const oldUrl = c.imageUrl || '';
        if ((newImageUrl || '') !== oldUrl) {
          changes.push(`photo: ${!newImageUrl ? 'removed' : oldUrl ? 'replaced' : 'added'}`);
          c.imageUrl = newImageUrl || undefined;
          // Newly-uploaded photo is user-provided; protect it from the
          // auto-generated SVG fallback that runs for cases without a photo.
          c.skipAutoImage = !!c.imageUrl;
          const cp = ensureCasePropertyFor(c);
          cp.photoUrl = newImageUrl || null;
          if (!newImageUrl && Array.isArray(cp._fields)) {
            cp._fields = cp._fields.filter(f => !/attachment|photo|evidence_file/i.test(f.key || ''));
          }
          if (!newImageUrl && pool) {
            await pool.query(
              `DELETE FROM case_property_fields WHERE item_id = $1 AND field_key ~* '(attachment|photo|evidence_file)'`,
              [c.itemId]
            );
          }
          await dbSaveCaseProperty(cp);
        }
      }
      // firNo (the visible FIR/DD number) — editable so a blank FIR entered at
      // registration can be filled in later via Edit Property Details.  Blank
      // is allowed (clears the visible number; the hidden Sr. No. is untouched
      // and continues to route the row).
      if ('firNo' in patch) {
        const raw = patch.firNo == null ? '' : String(patch.firNo).trim();
        const v = (raw && raw !== 'FIR' && raw !== 'DD') ? raw : '';
        if (c.firNo !== v) {
          changes.push(`FIR/DD: ${c.firNo || '—'} → ${v || '—'}`);
          c.firNo = v || undefined;
          const cp = ensureCasePropertyFor(c);
          cp.firNo = v || null;
          await dbSaveCaseProperty(cp);
        }
      }
      // receivedBy / firDate / imageUrl touch sibling tables — handle
      // OUTSIDE the in-memory mutate so the data is consistent before the
      // re-decorate below.  We capture the values, then write after the
      // mutate returns.
      if (newReceivedBy !== undefined) {
        const cp = ensureCasePropertyFor(c);
        if (cp.receivedBy !== newReceivedBy) {
          changes.push(`received by: ${cp.receivedBy || '—'} → ${newReceivedBy || '—'}`);
          cp.receivedBy = newReceivedBy || null;
          await dbSaveCaseProperty(cp);
        }
      }
      if (newFirDate !== undefined) {
        const fmKey = String(c.firNo || c.id || '').trim();
        if (fmKey) {
          const fm = (getDb().firMaster || []).find(f => f.firNo && f.firNo.toLowerCase() === fmKey.toLowerCase());
          const old = fm && fm.firDate ? fm.firDate : '';
          const next = newFirDate || null;
          if ((next || '') !== old) {
            changes.push(`fir date: ${old || '—'} → ${next || '—'}`);
            await upsertFirMasterPartial({ firNo: fmKey, firDate: next });
          }
        }
      }

      // ---- case_property STEP-2 payload.  Persists the common receipt
      //      block (seized time, moharrir, quantity, remarks, place of
      //      seizure, seal block) AND the per-category popup fields (e.g.
      //      sub_type, quantity_seized, total_amount, weight …) that the
      //      Edit modal now exposes so it mirrors the registration form. ----
      if (patch.caseProperty && typeof patch.caseProperty === 'object') {
        const cpPatch = patch.caseProperty || {};
        const cp = ensureCasePropertyFor(c);
        let cpChanged = false;
        const scalars = [
          ['seizedTime', cpPatch.seizedTime],
          ['receivedBy', cpPatch.receivedBy],
          ['quantity',   cpPatch.quantity],
          ['remarks',    cpPatch.remarks],
          ['placeOfSeizure', cpPatch.placeOfSeizure],
          ['sealSealed', cpPatch.sealSealed],
          ['sealNo',     cpPatch.sealNo],
          ['sealBy',     cpPatch.sealBy],
        ];
        for (const [k, v] of scalars) {
          if (v === undefined) continue;
          const next = v == null ? (k === 'receivedBy' ? null : '') : String(v);
          const old = cp[k] == null ? (k === 'receivedBy' ? '' : '') : String(cp[k]);
          if (next !== old) {
            changes.push(`${k}: ${shortVal(cp[k])} → ${shortVal(next)}`);
            cp[k] = next || null;
            cpChanged = true;
          }
        }
        // Per-category popup fields + sub_type.  Written to the sibling
        // case_property_fields table so they round-trip exactly like at
        // registration.  `fields` is an array of {key, value}.
        if (Array.isArray(cpPatch.fields)) {
          const want = cpPatch.fields
            .map(f => ({ key: String(f.key), value: f.value == null ? null : String(f.value) }))
            .filter(f => f.key && f.key !== '');
          // Read the currently-stored fields for this item so we can diff.
          const curFields = (await getCaseProperty(c.itemId))?.fields || [];
          const curMap = new Map(curFields.map(f => [f.key, f.value]));
          const wantMap = new Map(want.map(f => [f.key, f.value == null ? null : String(f.value)]));
          let fieldsChanged = curFields.length !== want.length;
          if (!fieldsChanged) {
            for (const [k, v] of wantMap) if (curMap.get(k) !== v) { fieldsChanged = true; break; }
          }
          if (fieldsChanged) {
            cp._fields = want;
            changes.push(`fields: ${curFields.length} → ${want.length} key(s)`);
            cpChanged = true;
          }
        }
        if (cpChanged) await dbSaveCaseProperty(cp);
      }

      // ---- fir_master DD-extras + actual seizure columns ----
      // Registration stored these on the fir_master row (see
      // RegisterCaseModal -> createCaseBatch -> firMaster upsert).  The Edit
      // modal now sends them as a `firMaster` sub-payload so the same Step 1
      // columns can be corrected post-registration.  We upsert the row with
      // only the provided keys (preserving anything the client didn't send).
      if (patch.firMaster && typeof patch.firMaster === 'object') {
        const fm = patch.firMaster || {};
        const fmKey = String(fm.firNo || c.firNo || c.id || '').trim();
        if (fmKey) {
          const existing = (getDb().firMaster || []).find(f => f.firNo && f.firNo.toLowerCase() === fmKey.toLowerCase());
          const nextFm = {
            firNo: fmKey,
            recordType: fm.recordType || existing?.recordType || c.firNo?.toUpperCase().startsWith('DD ') ? 'DD' : 'FIR',
            policeStation: existing?.policeStation || '',
            firDate: existing?.firDate || c.firDate || null,
            usSections: existing?.usSections || null,
            io: existing?.io || null,
            ddDate: fm.ddDate !== undefined ? fm.ddDate : existing?.ddDate || null,
            natureOfDd: fm.natureOfDd !== undefined ? fm.natureOfDd : existing?.natureOfDd || null,
            nameOfDeceased: fm.nameOfDeceased !== undefined ? fm.nameOfDeceased : existing?.nameOfDeceased || null,
            reportingPerson: fm.reportingPerson !== undefined ? fm.reportingPerson : existing?.reportingPerson || null,
            actualSeizureDdNo: fm.actualSeizureDdNo !== undefined ? fm.actualSeizureDdNo : existing?.actualSeizureDdNo || null,
            actualSeizureDate: fm.actualSeizureDate !== undefined ? fm.actualSeizureDate : existing?.actualSeizureDate || null,
          };
          // Diff for the audit log (only the keys the client actually sent).
          const fmChanges = [];
          for (const key of ['recordType', 'ddDate', 'natureOfDd', 'nameOfDeceased', 'reportingPerson', 'actualSeizureDdNo', 'actualSeizureDate']) {
            if (fm[key] === undefined) continue;
            const nv = fm[key] == null ? null : String(fm[key]);
            const ov = existing && existing[key] != null ? String(existing[key]) : '';
            if (nv !== ov) fmChanges.push(`${key}: ${shortVal(ov)} → ${shortVal(nv)}`);
          }
          try {
            const { upsertFirMaster } = await import('./db.js');
            if (typeof upsertFirMaster === 'function') {
              await upsertFirMaster(nextFm);
              if (fmChanges.length) changes.push(`firMaster[${fmKey}]: ${fmChanges.join('; ')}`);
            }
          } catch { /* best-effort: continue even if db upsert helper differs */ }
        }
      }

      // section counts are derived from the cases table; recompute so the
      // sidebar/dashboard counters stay accurate after a move.
      rebuildSectionCountsIn(d);
      updated = c;
    });

    const summary = changes.length > 0 ? changes.join('; ') : '(no-op)';
    await auditMm(req, 'case.update', id, `Edited ${id}: ${summary}`);
    res.json(withFreshSectionName(updated, getDb()));
  } catch (e) { next(e); }
});

// DELETE /api/cases/:id — permanent case delete used by the Edit Case
// Property modal.  Body: { confirmItemId }.  Hard-removes the case row
// (cascades to movements), clears the sibling case_property row,
// recomputes section counts, and writes a `case.delete` audit entry.
app.delete('/api/cases/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id || '');
    const confirmItemId = String((req.body && req.body.confirmItemId) || '').trim();
    if (!confirmItemId) { const e = new Error('confirmItemId is required'); e.status = 400; throw e; }

    let deletedMeta = null;
    let movementsRemoved = 0;
    let cpTouched = false;

    await mutate(async d => {
      const idx = d.cases.findIndex(x => x.id === id);
      if (idx < 0) { const e = new Error(`case not found: ${id}`); e.status = 404; throw e; }
      const victim = d.cases[idx];

      // Re-type-to-confirm guard — same shape every destructive endpoint
      // in this server uses (movement-logs, sections, item-types,
      // inspections).  Case-insensitive so the user can type either case.
      const want = confirmItemId.toLowerCase();
      const have = String(victim.itemId || '').trim().toLowerCase();
      if (!have || want !== have) {
        const e = new Error(`item id mismatch — expected "${victim.itemId}"`); e.status = 400; throw e;
      }

      movementsRemoved = (d.movements || []).filter(m => m.caseId === id).length;

      // Sibling case_property row has no FK to cases, so we clear it here.
      const beforeCp = (d.caseProperty || []).length;
      d.caseProperty = (d.caseProperty || []).filter(p =>
        !(p.itemId && String(p.itemId).toLowerCase() === String(victim.itemId || '').toLowerCase())
      );
      cpTouched = d.caseProperty.length !== beforeCp;

      d.cases.splice(idx, 1);                            // cascades to movements.case_id
      rebuildSectionCountsIn(d);

      deletedMeta = { id: victim.id, itemId: victim.itemId, itemType: victim.itemType, section: victim.section };
    });

    await auditMm(req, 'case.delete', deletedMeta.id,
      `Deleted case ${deletedMeta.id} (${deletedMeta.itemType}, Malkhana ${deletedMeta.itemId}) — ${movementsRemoved} movement(s) removed` +
      (cpTouched ? ', case_property row cleared' : ''));

    res.json({ id: deletedMeta.id, deleted: true, movementsRemoved, casePropertyCleared: cpTouched });
  } catch (e) { next(e); }
});

function db_sectionByLetter(letter, ownerKey = null) {
  const l = String(letter).toUpperCase();
  if (ownerKey && _stationSectionsCache.has(ownerKey)) {
    const hit = _stationSectionsCache.get(ownerKey).find(s => s.letter === l);
    if (hit) return hit;
  }
  const db = getDb();
  return db.sections.find(s => s.letter === l);
}
function db_bnsSectionByNo(no) {
  const db = getDb();
  const n = String(no || '').replace(/^BNS\s+/i, '').trim();
  return (db.bnsSections || []).find(s => s.sectionNo === n);
}

// ----------------------------------------------------------------------
// Multi-Act legal-section lookup.  Keys can be either:
//   - "BNS:101" (preferred — disambiguates between acts with same number)
//   - "BNS 101"  (BNS only, with optional space)
//   - "101"      (legacy bare number — treated as BNS for backward compat)
//
// On startup we load the same JSON the client bundles
// (client/src/data/legalSections.json — also mirrored under
// server/data/legal_sections.json) into `db.legalSections`, keyed by
// `${actCode}:${sectionNo}`.  Validation rejects unknown tuples with HTTP
// 400 — same shape as the old BNS-only validator.
// ----------------------------------------------------------------------
function db_loadLegalSections() {
  try {
    const fs = require('fs');
    const path = require('path');
    // Try a few likely locations for the bundled JSON.
    const candidates = [
      path.join(__dirname, 'data', 'legal_sections.json'),
      path.join(__dirname, '..', 'client', 'src', 'data', 'legalSections.json'),
    ];
    let rows = null;
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        rows = JSON.parse(fs.readFileSync(p, 'utf-8'));
        console.log(`[legal] loaded ${rows.length} sections from ${p}`);
        break;
      }
    }
    if (!rows) {
      console.warn('[legal] legal_sections.json not found — multi-act picker will reject everything');
      return [];
    }
    return rows.map(r => ({
      actCode: r.act_code,
      actName: r.act_name,
      actYear: r.act_year,
      actLabel: r.act_label,
      sectionNo: r.section_no,
      title: r.title,
      category: r.category || '',
      key: `${r.act_code}:${r.section_no}`,
    }));
  } catch (err) {
    console.error('[legal] failed to load:', err.message);
    return [];
  }
}

// Parse a section key like "BNS:101", "BNS 101", "IPC:304A", or "101".
// Returns {actCode, sectionNo} or null if the input can't be parsed.
function parseLegalKey(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const m = s.match(/^([A-Za-z]{2,10})\s*[:\-]\s*(\S+)$/);
  if (m) return { actCode: m[1].toUpperCase(), sectionNo: m[2] };
  const m2 = s.match(/^([A-Za-z]{2,10})\s+(\S+)$/);
  if (m2) return { actCode: m2[1].toUpperCase(), sectionNo: m2[2] };
  return { actCode: 'BNS', sectionNo: s };   // legacy: bare number = BNS
}

// Look up a section by any of the accepted key formats.
// Returns the matched row or null.
function db_legalSectionByKey(raw) {
  const db = getDb();
  const parsed = parseLegalKey(raw);
  if (!parsed) return null;
  const key = `${parsed.actCode}:${parsed.sectionNo}`;
  return (db.legalSections || []).find(s => s.key === key) || null;
}

// Resolve an array of section keys into the canonical {sectionNo, title}
// rows used by createOneCase / upsertFirMaster.  Throws 400 on unknown key.
function resolveLegalSectionList(rawList) {
  if (!Array.isArray(rawList)) return { legalSections: [], legalSectionsTitles: [] };
  const out = [];
  const titles = [];
  for (const raw of rawList) {
    const hit = db_legalSectionByKey(raw);
    if (!hit) {
      const e = new Error(`unknown legal section: ${raw}`);
      e.status = 400;
      throw e;
    }
    out.push(`${hit.actCode}:${hit.sectionNo}`);
    titles.push(hit.title);
  }
  return { legalSections: out, legalSectionsTitles: titles };
}

// Express the primary section as a single canonical "ACT:N" key for the
// legacy `legal_section` column, plus a parallel title.  Falls back to the
// first entry when the array has more than one.
function primaryLegalSection(legalSections, legalSectionsTitles) {
  if (!legalSections || !legalSections.length) return { legalSection: null, legalSectionTitle: null };
  const head = legalSections[0];
  const title = legalSectionsTitles && legalSectionsTitles[0];
  // Strip the "ACT:" prefix when persisting into the legacy `legal_section`
  // column — that column has always been a bare number.  Server-side
  // readers that need the act code can recover it from the parallel
  // legal_sections_acts column (added below) or by joining against the
  // resolved key string in legal_sections[].
  const m = head.match(/^([A-Z]{2,10}):(\S+)$/);
  return {
    legalSection: m ? m[2] : head,
    legalSectionTitle: title || null,
  };
}
function rebuildSectionCountsIn(d) {
  for (const s of d.sections) s.count = 0;
  for (const c of [...d.cases, ...(d.extraCasesForAlerts || [])]) {
    // 1- or 2-letter section keys: "PART A" … "PART AZ"
    const m = c.section?.match(/PART ([A-Z]{1,2})/);
    if (m) {
      const s = d.sections.find(x => x.letter === m[1]);
      if (s) s.count += 1;
    }
  }
}

// =================== API: BNS sections (typeahead reference) ===================
//
// GET /api/bns-sections?q=<text>&limit=<n>
//   - returns matching BNS sections ordered by section number
//   - `q` is matched (case-insensitive) against sectionNo, title, and category
//   - `limit` defaults to 15, capped at 100
//   - when `q` is empty/missing, returns the first 15 (so the dropdown has
//     content the moment the field is focused)
//
// Idempotent: a single boot-time seed populates exactly 100 rows
// (see server/db.js `BNS_SECTIONS`).  The endpoint never writes; it
// just reads from the in-memory mirror.
app.get('/api/bns-sections', (req, res) => {
  const db = getDb();
  const q = String(req.query.q || '').trim().toLowerCase();
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 100);
  const all = db.bnsSections || [];
  let hits;
  if (!q) {
    hits = all.slice(0, limit);
  } else {
    // "starts with" beats "contains" for short numeric queries like "30"
    // so the user typing "30" sees BNS 30 first, not BNS 130/230/300.
    const exact = [], starts = [], contains = [];
    for (const s of all) {
      const no = s.sectionNo.toLowerCase();
      const title = s.title.toLowerCase();
      const cat = (s.category || '').toLowerCase();
      if (no === q) exact.push(s);
      else if (no.startsWith(q) || title.startsWith(q)) starts.push(s);
      else if (title.includes(q) || cat.includes(q) || no.includes(q)) contains.push(s);
    }
    hits = [...exact, ...starts, ...contains].slice(0, limit);
  }
  res.json(hits);
});

// =================== API: QR codes ===================
// The QR tag encodes a compact JSON payload (case id + item id + type).
// To stop anyone with a generic QR scanner from reading case data, the
// payload is AES-256-GCM encrypted server-side.  Only the e-Malkhana
// backend (which holds QR_SECRET) can decrypt it via /api/scan, so a tag
// is meaningless until an MM has logged in and points the app at it.
// Fallback secret keeps local/dev working; SET QR_SECRET in production.
const QR_SECRET = (() => {
  const raw = process.env.QR_SECRET || 'eMalkhana-QR-v1-secret-key!!';
  return Buffer.from(raw, 'utf8').subarray(0, 32).toString('utf8').padEnd(32, '0');
})();

// Encrypt a plain object into a compact, self-describing AES-256-GCM blob.
// Returns a JSON string: { v:2, enc:'aes-256-gcm', iv, tag, ct } (base64).
function encryptQrPayload(obj) {
  const plaintext = JSON.stringify(obj);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(QR_SECRET, 'utf8'), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const b64 = (buf) => buf.toString('base64');
  return JSON.stringify({ v: 2, enc: 'aes-256-gcm', iv: b64(iv), tag: b64(authTag), ct: b64(enc) });
}

// Reverse of encryptQrPayload.  Throws if the blob isn't aes-256-gcm.
function decryptQrPayload(encJson) {
  const j = JSON.parse(encJson);
  if (!j || j.enc !== 'aes-256-gcm') throw new Error('unsupported QR encryption');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm', Buffer.from(QR_SECRET, 'utf8'), Buffer.from(j.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(j.tag, 'base64'));
  const dec = Buffer.concat([decipher.update(Buffer.from(j.ct, 'base64')), decipher.final()]);
  return JSON.parse(dec.toString('utf8'));
}

app.get('/api/cases/:id/qr', async (req, res, next) => {
  try {
    const c = findOrThrow(req.params.id);
    // Plain payload that the backend would decode.  We ENCRYPT it before
    // encoding into the QR so the printed tag carries no readable case data.
    const payloadObj = {
      v: 1,
      id: c.id,
      item: c.itemId,
      type: c.itemType,
      section: c.section,
    };
    const encrypted = encryptQrPayload(payloadObj);
    const dataUrl = await QRCode.toDataURL(encrypted, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 256,
      color: { dark: '#14243D', light: '#FAF7EE' },
    });
    // The on-screen "Payload" line must NOT leak case data — show a mask.
    res.json({
      dataUrl,
      payload: encrypted,
      encrypted: true,
      mask: '🔒 Encrypted — scan with e-Malkhana to decode',
      case: c,
    });
  } catch (e) { next(e); }
});

// =================== API: movements ===================

app.get('/api/cases/:id/movements', async (req, res, next) => {
  try {
    // getMovements is async (queries the mirror or PG).  We MUST await it
    // before res.json — otherwise the Promise serialises as `{}` and the
    // client gets an empty object instead of an array, which crashes
    // .map/.length on the case-detail page.
    const rows = await getMovements(req.params.id);
    res.json(rows);
  } catch (e) { next(e); }
});

// Movements for a specific set of cases (used by the dashboard so the
// "Recent Movement Activity" list follows the active date/section/status
// filter).  Mirrors recentMovements()'s row shape exactly.
app.get('/api/movements/by-cases', async (req, res, next) => {
  try {
    const idsParam = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean);
    const limit = req.query.limit != null ? Math.max(1, parseInt(String(req.query.limit), 10) || 50) : undefined;
    const db = getDb();
    const caseById = (id) =>
      (db.cases || []).find(x => x.id === id)
      || (db.extraCasesForAlerts || []).find(x => x.id === id);
    let rows = [...(db.movements || [])]
      .filter(m => idsParam.length === 0 || idsParam.includes(m.caseId))
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    if (limit != null) rows = rows.slice(0, limit);
    res.json(rows.map(m => {
      const c = caseById(m.caseId);
      const from = m.fromLocation === '—' ? 'New' : m.fromLocation;
      return {
        fir: m.caseId,
        item: c?.itemType || '—',
        movement: `${from} → ${m.toLocation}`,
        by: m.movedBy,
        time: humanTime(m.timestamp),
      };
    }));
  } catch (e) { next(e); }
});

// System Settings CRUD for the actual persisted movement-log rows. The
// normal case-detail flow continues to use POST /movements; these endpoints
// are for controlled corrections, manual back-entry, and removal of an
// incorrect log.
app.get('/api/movement-logs', async (req, res, next) => {
  try {
    const rawLimit = parseInt(String(req.query.limit ?? '200'), 10);
    const limit = Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 200, 500);
    const q = String(req.query.q || '').trim().toLowerCase();
    let rows = [...(getDb().movements || [])]
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.id - a.id);
    if (q) {
      rows = rows.filter(r =>
        String(r.id).includes(q)
        || (r.caseId || '').toLowerCase().includes(q)
        || (r.fromLocation || '').toLowerCase().includes(q)
        || (r.toLocation || '').toLowerCase().includes(q)
        || (r.movedBy || '').toLowerCase().includes(q)
        || (r.purpose || '').toLowerCase().includes(q)
        || (r.docRef || '').toLowerCase().includes(q)
        || (r.status || '').toLowerCase().includes(q)
      );
    }
    res.json(rows.slice(0, limit));
  } catch (e) { next(e); }
});

function movementText(value) {
  return value == null ? '' : String(value).trim();
}

function normaliseMovementTimestamp(value, fallback = nowISO()) {
  if (value == null || String(value).trim() === '') return fallback;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    const e = new Error('timestamp must be a valid date and time');
    e.status = 400;
    throw e;
  }
  return d.toISOString();
}

app.post('/api/movement-logs', async (req, res, next) => {
  try {
    const b = req.body || {};
    const caseId = movementText(b.caseId);
    const toLocation = movementText(b.toLocation);
    const movedBy = movementText(b.movedBy);
    if (!caseId) { const e = new Error('caseId is required'); e.status = 400; throw e; }
    if (!toLocation) { const e = new Error('toLocation is required'); e.status = 400; throw e; }
    if (!movedBy) { const e = new Error('movedBy is required'); e.status = 400; throw e; }

    const c = findOrThrow(caseId);
    const allM = await getMovements(c.id);
    const prior = b.splitId != null
      ? allM.filter(m => m.splitId === Number(b.splitId))
      : allM.filter(m => !m.splitId);
    const movement = {
      id: await nextMovementId(),
      caseId: c.id,
      fromLocation: movementText(b.fromLocation) || (prior.length ? prior[prior.length - 1].toLocation : '—'),
      toLocation,
      movedBy,
      timestamp: normaliseMovementTimestamp(b.timestamp),
      purpose: movementText(b.purpose),
      docRef: movementText(b.docRef),
      splitId: b.splitId != null ? Number(b.splitId) || null : null,
    };
    await mutate(d => { d.movements.push(movement); });
    await auditMm(req, 'movement.create', c.id,
      `Created movement: ${movement.fromLocation} → ${movement.toLocation}${movement.purpose ? ` — ${movement.purpose}` : ''}`);
    res.status(201).json(movement);
  } catch (e) { next(e); }
});

app.patch('/api/movement-logs/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid movement id'); e.status = 400; throw e; }
    const existing = (getDb().movements || []).find(m => m.id === id);
    if (!existing) { const e = new Error(`movement not found: ${id}`); e.status = 404; throw e; }
    const b = req.body || {};
    const caseId = b.caseId != null ? movementText(b.caseId) : existing.caseId;
    const toLocation = b.toLocation != null ? movementText(b.toLocation) : existing.toLocation;
    const movedBy = b.movedBy != null ? movementText(b.movedBy) : existing.movedBy;
    if (!caseId) { const e = new Error('caseId is required'); e.status = 400; throw e; }
    if (!toLocation) { const e = new Error('toLocation is required'); e.status = 400; throw e; }
    if (!movedBy) { const e = new Error('movedBy is required'); e.status = 400; throw e; }
    const targetCase = findOrThrow(caseId);
    const movement = {
      ...existing,
      caseId: targetCase.id,
      fromLocation: b.fromLocation != null ? movementText(b.fromLocation) : existing.fromLocation,
      toLocation,
      movedBy,
      timestamp: normaliseMovementTimestamp(b.timestamp, existing.timestamp),
      purpose: b.purpose != null ? movementText(b.purpose) : existing.purpose,
      docRef: b.docRef != null ? movementText(b.docRef) : existing.docRef,
      status: b.status != null ? movementText(b.status) : existing.status,
      splitId: b.splitId !== undefined ? (b.splitId != null ? (Number(b.splitId) || null) : null) : existing.splitId,
    };
    await mutate(d => {
      const index = d.movements.findIndex(m => m.id === id);
      if (index >= 0) d.movements[index] = movement;
      // Keep the case's current status in sync if this movement carries one.
      if (movement.status && STATUSES.includes(movement.status)) {
        const x = d.cases.find(y => y.id === targetCase.id);
        if (x) x.status = movement.status;
      }
    });
    await auditMm(req, 'movement.update', targetCase.id,
      `Updated movement #${id}: ${movement.fromLocation} → ${movement.toLocation}`);
    res.json(movement);
  } catch (e) { next(e); }
});

app.delete('/api/movement-logs/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid movement id'); e.status = 400; throw e; }
    const existing = (getDb().movements || []).find(m => m.id === id);
    if (!existing) { const e = new Error(`movement not found: ${id}`); e.status = 404; throw e; }
    await mutate(d => { d.movements = d.movements.filter(m => m.id !== id); });
    await auditMm(req, 'movement.delete', existing.caseId,
      `Deleted movement #${id}: ${existing.fromLocation} → ${existing.toLocation}`);
    res.json({ id, deleted: true });
  } catch (e) { next(e); }
});

// =================== API: splits (case-level branches) ===================
// A "split" is a subdivision of a single seized item (the MK-xxxx code stays
// single — only the movement ledger branches).  Each split has a title +
// description; movements are tagged to a split via split_id (NULL = main).

function nextSplitId() {
  const ids = (getDb().splits || []).map(s => Number(s.id) || 0);
  return ids.length ? Math.max(...ids) + 1 : 1;
}

// List splits for a case (detail panel + edit selector).
app.get('/api/cases/:id/splits', async (req, res, next) => {
  try {
    const rows = [...(getDb().splits || [])]
      .filter(s => s.caseId === req.params.id)
      .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || a.id - b.id);
    res.json(rows);
  } catch (e) { next(e); }
});

function parseQtyServer(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const m = s.match(/(\d+(?:\.\d+)?)\s*([a-zA-Z.]*)/);
  if (!m) return null;
  const value = parseFloat(m[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  const u = (m[2] || '').toLowerCase().replace(/\.$/, '');
  if (u === 'mg') return { value, baseValue: value / 1000, baseUnit: 'g' };
  if (u === 'g' || u === 'gm' || u === 'gms' || u === 'gram' || u === 'grams') return { value, baseValue: value, baseUnit: 'g' };
  if (u === 'kg' || u === 'kgs' || u === 'kilogram' || u === 'kilograms') return { value, baseValue: value * 1000, baseUnit: 'g' };
  if (u === 'ml' || u === 'millilitre' || u === 'milliliter') return { value, baseValue: value, baseUnit: 'ml' };
  if (u === 'l' || u === 'lt' || u === 'ltr' || u === 'litre' || u === 'liter' || u === 'litres' || u === 'liters') return { value, baseValue: value * 1000, baseUnit: 'ml' };
  return { value, baseValue: value, baseUnit: 'pcs' };
}

function splitQtyBaseServer(split, expectedBaseUnit) {
  const desc = String(split?.description || '');
  const m = desc.match(/Qty:\s*([0-9]+(?:\.[0-9]+)?\s*[a-zA-Z.]*)/i);
  const parsed = m ? parseQtyServer(m[1]) : parseQtyServer(split?.title);
  if (!parsed || parsed.baseUnit !== expectedBaseUnit) return 0;
  return parsed.baseValue;
}

// Bulk-create N splits from the Split modal (count -> N title/desc rows).
app.post('/api/cases/:id/splits', async (req, res, next) => {
  try {
    const caseId = movementText(req.params.id);
    const c = findOrThrow(caseId);
    const list = Array.isArray(req.body) ? req.body
      : Array.isArray(req.body?.splits) ? req.body.splits : [];
    const cleaned = list
      .map(x => ({ title: movementText(x?.title), description: movementText(x?.description) || '' }))
      .filter(x => x.title);
    if (!cleaned.length) { const e = new Error('at least one split with a title is required'); e.status = 400; throw e; }

    // Reject non-numeric quantities when a Qty: value is provided.
    for (const x of cleaned) {
      const qm = String(x.description || '').match(/Qty:\s*([^·]+)/i);
      if (qm) {
        const qVal = qm[1].trim();
        if (qVal && !parseQtyServer(qVal)) {
          const e = new Error(`Invalid split quantity "${qVal}" for "${x.title}" — enter a valid number (e.g. "250 g" or "2").`);
          e.status = 400;
          throw e;
        }
      }
    }

    // Enforce sum(existing + new split quantities) <= total item quantity when parseable.
    const totalParsed = parseQtyServer(c.quantity);
    if (totalParsed) {
      const existingSplits = (getDb().splits || []).filter(s => s.caseId === c.id);
      const already = existingSplits.reduce((sum, s) => sum + splitQtyBaseServer(s, totalParsed.baseUnit), 0);
      const incoming = cleaned.reduce((sum, s) => sum + splitQtyBaseServer(s, totalParsed.baseUnit), 0);
      if (already + incoming > totalParsed.baseValue + 1e-6) {
        const e = new Error(`Can't split quantity higher than total quantity. (Entered: ${Math.round((already + incoming) * 1000) / 1000} ${totalParsed.baseUnit}, Total: ${Math.round(totalParsed.baseValue * 1000) / 1000} ${totalParsed.baseUnit})`);
        e.status = 400;
        throw e;
      }
    }
    const created = [];
    await mutate(d => {
      const base = nextSplitId();
      cleaned.forEach((x, i) => {
        const split = {
          id: base + i,
          caseId: c.id,
          title: x.title,
          description: x.description,
          sortOrder: i,
          createdAt: new Date().toISOString(),
        };
        d.splits.push(split);
        created.push(split);
      });
    });
    await auditMm(req, 'split.create', c.id,
      `Created ${created.length} split(s): ${created.map(s => s.title).join(', ')}`);
    res.status(201).json(created);
  } catch (e) { next(e); }
});

app.patch('/api/splits/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid split id'); e.status = 400; throw e; }
    const existing = (getDb().splits || []).find(s => s.id === id);
    if (!existing) { const e = new Error(`split not found: ${id}`); e.status = 404; throw e; }
    const b = req.body || {};
    const updated = {
      ...existing,
      title: b.title != null ? movementText(b.title) || existing.title : existing.title,
      description: b.description != null ? movementText(b.description) : existing.description,
      sortOrder: b.sortOrder != null ? Number(b.sortOrder) || existing.sortOrder : existing.sortOrder,
    };
    if (!updated.title) { const e = new Error('title is required'); e.status = 400; throw e; }
    await mutate(d => {
      const i = d.splits.findIndex(s => s.id === id);
      if (i >= 0) d.splits[i] = updated;
    });
    await auditMm(req, 'split.update', existing.caseId, `Updated split #${id}: ${updated.title}`);
    res.json(updated);
  } catch (e) { next(e); }
});

app.delete('/api/splits/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid split id'); e.status = 400; throw e; }
    const existing = (getDb().splits || []).find(s => s.id === id);
    if (!existing) { const e = new Error(`split not found: ${id}`); e.status = 404; throw e; }
    await mutate(d => { d.splits = d.splits.filter(s => s.id !== id); });
    await auditMm(req, 'split.delete', existing.caseId, `Deleted split #${id}: ${existing.title}`);
    res.json({ id, deleted: true });
  } catch (e) { next(e); }
});

app.post('/api/movements', async (req, res, next) => {
  try {
    const b = req.body || {};
    const required = ['caseId', 'toLocation', 'movedBy'];
    for (const k of required) if (!b[k]) { const e = new Error(`missing field: ${k}`); e.status = 400; throw e; }
    const c = findOrThrow(b.caseId);
    const reqSplitId = b.splitId != null ? (Number(b.splitId) || null) : null;
    if (reqSplitId != null) {
      const splitMoves = (getDb().movements || []).filter(m => m.caseId === c.id && Number(m.splitId) === reqSplitId);
      if (splitMoves.some(m => String(m.status || '').toLowerCase() === 'disposed')) {
        const e = new Error('This split is already Disposed — no further movements are allowed.');
        e.status = 409;
        throw e;
      }
    } else if (String(c.status || '').toLowerCase() === 'disposed') {
      const e = new Error('This item is already Disposed — no further movements are allowed.');
      e.status = 409;
      throw e;
    }
    // append-only — no id reuse, no from/to mutation
    const movementId = await nextMovementId();
    const movement = {
      id: movementId,
      caseId: c.id,
      fromLocation: await lastLocationOf(c.id, b.splitId != null ? Number(b.splitId) : null),
      toLocation:   b.toLocation,
      movedBy:      b.movedBy || getDb().officer.name,
      timestamp:    nowISO(),
      purpose:      b.purpose || `Scan @ ${b.toLocation}`,
      docRef:       b.docRef || `SCAN-${Date.now()}`,
      status:       (b.setStatus && STATUSES.includes(b.setStatus)) ? b.setStatus : null,
      splitId:      b.splitId != null ? (Number(b.splitId) || null) : null,
    };
    await mutate(d => { d.movements.push(movement); });
    // Only update the main case & case_property status for main-branch movements
    // (split movements track their own status on the movement row).
    if (movement.splitId == null && b.setStatus && STATUSES.includes(b.setStatus)) {
      await mutate(d => { const x = d.cases.find(y => y.id === b.caseId); if (x) x.status = b.setStatus; });
      const cp = ensureCasePropertyFor(c);
      cp.status = b.setStatus;
      await dbSaveCaseProperty(cp);
    }
    const updatedCase = await getCase(b.caseId);
    const finalCase = withFreshSectionName(updatedCase || c, getDb());
    await auditMm(req, b.setStatus ? 'movement.record' : 'movement.log', c.id,
      `${b.setStatus ? 'Recorded movement + status: ' : 'Logged movement: '}${movement.fromLocation} → ${movement.toLocation}${b.setStatus ? ` (status: ${b.setStatus})` : ''}${b.purpose ? ' — ' + b.purpose : ''}`);
    res.status(201).json({ case: finalCase, movement });
    return;
  } catch (e) { next(e); }
});

// =================== API: scan endpoint ===================

async function lastLocationOf(caseId, splitId = null) {
  const all = await getMovements(caseId);
  // Scope strictly to the active branch so splits never link to each other
  // (or to the Main branch).  Each branch's from = its own last toLocation.
  const branch = splitId != null
    ? all.filter(m => m.splitId === splitId)
    : all.filter(m => !m.splitId);
  return branch.length ? branch[branch.length - 1].toLocation : '—';
}

// =================== API: scan endpoint ===================
// Accepts either a raw case id (e.g. "FIR 214/2026"), the encrypted QR
// blob (aes-256-gcm), or a legacy plaintext JSON payload.  A logged-in
// MM is required (the X-MM-Id header must resolve to a known user) —
// anonymous scans are refused so a found tag can't be decoded by anyone.

app.post('/api/scan', async (req, res, next) => {
  try {
    const b = req.body || {};
    const raw = (b.payload || b.caseId || '').trim();
    if (!raw) { const e = new Error('payload (QR text) or caseId is required'); e.status = 400; throw e; }

    // Gate: only an authenticated MM may decode a tag.  The audit
    // middleware sets req.mm from the X-MM-Id header; 'anonymous' means
    // nobody is signed in (or the app didn't send the header).
    if (!req.mm || req.mm.id === 'anonymous') {
      const e = new Error('login required to scan');
      e.status = 401;
      throw e;
    }

    // Resolve the candidate case id from whatever form the input takes.
    let candidate = raw;
    try {
      const looksEncrypted = raw.includes('"enc":"aes-256-gcm"') || raw.startsWith('enc::');
      if (looksEncrypted) {
        // Encrypted QR payload — only the backend holding QR_SECRET can read it.
        const encJson = raw.startsWith('enc::') ? raw.slice('enc::'.length) : raw;
        const obj = decryptQrPayload(encJson);
        candidate = obj.id || raw;
      } else if (raw.startsWith('{')) {
        // Legacy plaintext JSON payload (pre-encryption tags / manual).
        candidate = JSON.parse(raw).id || raw;
      }
      // otherwise: a bare case id typed manually — keep as-is.
    } catch (decErr) {
      // If decryption fails (wrong secret / tampered tag), do NOT fall
      // back to treating the blob as a case id — that would leak/scrub it.
      const e = new Error('could not decode QR tag');
      e.status = 400;
      e.payload = { detail: String(decErr?.message || decErr) };
      throw e;
    }

    const r = resolveCaseId(candidate);
    if (!r.case) {
      const e = new Error('case not found');
      e.status = 404;
      e.payload = { tried: candidate, suggestions: r.suggestions };
      throw e;
    }
    const c = withFreshSectionName(r.case, getDb());

    // If a destination is provided, log movement. Otherwise, just report the case
    // (this is what the QR scanner typically does first: "what is this item?").
    if (b.toLocation) {
      if (String(c.status || '').toLowerCase() === 'disposed') {
        const e = new Error('This item is already Disposed — no further movements are allowed.');
        e.status = 409;
        throw e;
      }
      const movement = {
        id: await nextMovementId(),
        caseId: c.id,
        fromLocation: await lastLocationOf(c.id),
        toLocation:   b.toLocation,
        movedBy:      b.movedBy || getDb().officer.name,
        timestamp:    nowISO(),
        purpose:      b.purpose || `Scan @ ${b.toLocation}`,
        docRef:       b.docRef || `SCAN-${Date.now()}`,
        status:       (b.setStatus && STATUSES.includes(b.setStatus)) ? b.setStatus : null,
      };
      await mutate(d => { d.movements.push(movement); });
      if (b.setStatus && STATUSES.includes(b.setStatus)) {
        await mutate(d => { const x = d.cases.find(y => y.id === c.id); if (x) x.status = b.setStatus; });
        const cp = ensureCasePropertyFor(c);
        cp.status = b.setStatus;
        await dbSaveCaseProperty(cp);
      }
      const finalCase = withFreshSectionName(await getCase(c.id) || c, getDb());
      await auditMm(req, 'scan.record', c.id, `Scan + movement: ${movement.fromLocation} → ${movement.toLocation}${b.setStatus ? ` (status → ${b.setStatus})` : ''}`);
      res.status(201).json({ case: finalCase, movement });
      return;
    }
    res.json({ case: c });
  } catch (e) { next(e); }
});

// Helper: resolve an item type by id from global mirror OR station_item_types table.
function db_itemTypeById(id) {
  const db = getDb();
  const n = Number(id);
  if (!Number.isInteger(n)) return null;
  return (db.itemTypes || []).find(t => t.id === n) || null;
}
async function resolveItemTypeById(id, ownerKey = null) {
  const globalHit = db_itemTypeById(id);
  if (globalHit) return globalHit;
  const n = Number(id);
  if (!Number.isInteger(n)) return null;
  try {
    await ensureStationItemTypesTable();
    const res = await pool.query(
      ownerKey
        ? `SELECT id::int AS id, section_letter AS "sectionLetter", name, sort_order AS "sortOrder", active FROM station_item_types WHERE id = $1 AND owner_station = $2 LIMIT 1`
        : `SELECT id::int AS id, section_letter AS "sectionLetter", name, sort_order AS "sortOrder", active FROM station_item_types WHERE id = $1 LIMIT 1`,
      ownerKey ? [n, ownerKey] : [n]
    );
    return res.rows[0] || null;
  } catch {
    return null;
  }
}

// =================== helpers: Movement Types (admin-managed vocabulary) ===================
// Movement Types is the configurable "Move to status" list shown on the
// Change Status modal and the Register filter dropdown.  We read it from
// the in-memory mirror (loaded once at boot from the movement_types
// table) so every endpoint and dashboard tile can resolve it
// synchronously.  Writes go through mutate() so persistDiff() syncs them
// back to Postgres and auditMm() records who changed what.

// Resolve the full list of movement types (sorted by sortOrder, then id).
function db_movementTypes({ activeOnly = false } = {}) {
  const db = getDb();
  let rows = db.movementTypes || [];
  if (activeOnly) rows = rows.filter(m => m.active !== false);
  return [...rows].sort((a, b) =>
    (a.sortOrder || 0) - (b.sortOrder || 0) ||
    (a.id || 0) - (b.id || 0)
  );
}

// Set of valid status names — used to validate PATCH /api/cases/:id/status.
// Built from the mirror so admins can extend the list without a code
// change.  The legacy "Transfer" status is always allowed (back-compat
// for older client builds) but is also a row in movement_types — adding
// it explicitly keeps the union non-empty even if the seed didn't fire.
function db_statusNameSet() {
  const names = db_movementTypes({ activeOnly: true }).map(m => m.name);
  // Always include legacy statuses that older clients may still use,
  // even if the admin deactivated the row.
  for (const legacy of ['Seized', 'In Malkhana', 'With FSL', 'Expert Opinion Pending', 'In Court', 'Disposed', 'Transfer']) {
    if (!names.includes(legacy)) names.push(legacy);
  }
  return new Set(names);
}

// Look up a movement type by name (used by ChangeStatusModal and
// status-validation fallbacks).  Returns null when not found.
function db_movementTypeByName(name) {
  if (!name) return null;
  return (getDb().movementTypes || []).find(m => m.name === name) || null;
}

// Build the per-status FORWARD transition map for ChangeStatusModal.
// Reads the `next` JSONB column from each movement type.  If `next`
// is empty we fall back to "every active status" (open graph).
function db_forwardTransitions() {
  const all = db_movementTypes({ activeOnly: true });
  const names = all.map(m => m.name);
  const out = {};
  for (const m of all) {
    if (Array.isArray(m.next) && m.next.length > 0) {
      // Only include names that still exist as active statuses.
      out[m.name] = m.next.filter(n => names.includes(n));
    } else {
      out[m.name] = names.filter(n => n !== m.name);
    }
  }
  return out;
}

// TO_LOCATION + PURPOSE defaults used to pre-fill the Change Status
// modal.  Falls back to legacy hardcoded values when the admin hasn't
// customised a particular status yet.
const LEGACY_DEFAULT_LOCATION = {
  'Seized': 'Scene',
  'In Malkhana': 'Malkhana',
  'With FSL': 'FSL Madhuban',
  'Expert Opinion Pending': 'Civil Hospital Panchkula',
  'In Court': 'Court',
  'Disposed': 'Disposed',
  'Transfer': '',
};
const LEGACY_DEFAULT_PURPOSE = {
  'Seized': 'Seizure check-in',
  'In Malkhana': 'Returned to malkhana',
  'With FSL': 'Sent for forensic analysis',
  'Expert Opinion Pending': 'Sent for chemical opinion',
  'In Court': 'Produced as exhibit',
  'Disposed': 'Disposed per court order',
  'Transfer': 'Inter-station transfer',
};
function db_defaultLocationFor(statusName) {
  const m = db_movementTypeByName(statusName);
  return (m && m.defaultLocation) || LEGACY_DEFAULT_LOCATION[statusName] || '';
}
function db_defaultPurposeFor(statusName) {
  const m = db_movementTypeByName(statusName);
  return (m && m.defaultPurpose) || LEGACY_DEFAULT_PURPOSE[statusName] || '';
}

// =================== API: Movement Types (admin-managed status vocabulary) ===================
// These endpoints back System Settings -> Movement Types.  The list drives
// the "Move to status" dropdown, the Register filter, the Dashboard
// tiles, and the validation gate on every case PATCH.  Admins can add,
// rename, reorder, soft-delete, and tweak default location / purpose /
// allowed-next statuses without redeploying.

// GET /api/movement-types?active=true|false|all
//   default `active=true` — the manager's "show inactive" toggle flips
//   this client-side.
app.get('/api/movement-types', (req, res, next) => {
  try {
    const a = String(req.query.active || 'true');
    const activeOnly = a === 'true';
    const list = activeOnly
      ? db_movementTypes({ activeOnly: true })
      : (a === 'all' ? db_movementTypes() : db_movementTypes({ activeOnly: false }));
    res.json(list);
  } catch (e) { next(e); }
});

// POST /api/movement-types  { name, defaultLocation?, defaultPurpose?, next?, sortOrder?, active? }
//   name is required and unique (case-insensitive on the DB side via UNIQUE).
app.post('/api/movement-types', async (req, res, next) => {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) { const e = new Error('name is required'); e.status = 400; throw e; }
    if (name.length > 80) { const e = new Error('name must be 80 characters or fewer'); e.status = 400; throw e; }
    const existing = db_movementTypes();
    if (existing.some(m => m.name.toLowerCase() === name.toLowerCase())) {
      const e = new Error(`"${name}" already exists`); e.status = 409; throw e;
    }
    const maxSort = existing.reduce((m, t) => Math.max(m, t.sortOrder || 0), 0);
    const next = Array.isArray(body.next)
      ? body.next.map(s => String(s).trim()).filter(Boolean).slice(0, 200)
      : [];
    let created;
    await mutate(d => {
      const nextId = (d.movementTypes || []).reduce((m, t) => Math.max(m, t.id || 0), 0) + 1;
      created = {
        id:              nextId,
        name,
        defaultLocation: String(body.defaultLocation || '').slice(0, 200),
        defaultPurpose:  String(body.defaultPurpose  || '').slice(0, 200),
        next,
        sortOrder:       Number.isInteger(body.sortOrder) ? body.sortOrder : maxSort + 10,
        active:          body.active === false ? false : true,
        isSystem:        false,           // new rows are user-managed
      };
      d.movementTypes = [...(d.movementTypes || []), created];
    });
    await auditMm(req, 'movementtype.create', String(created.id),
      `Added movement type "${created.name}"`);
    res.status(201).json(created);
  } catch (e) { next(e); }
});

// PATCH /api/movement-types/:id  { name?, defaultLocation?, defaultPurpose?, next?, sortOrder?, active? }
app.patch('/api/movement-types/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid id'); e.status = 400; throw e; }
    const body = req.body || {};
    const existing = (getDb().movementTypes || []).find(m => m.id === id);
    if (!existing) { const e = new Error(`movement type not found: ${id}`); e.status = 404; throw e; }

    const patch = {};
    const changes = [];
    if (body.name !== undefined) {
      const name = String(body.name || '').trim();
      if (!name) { const e = new Error('name cannot be empty'); e.status = 400; throw e; }
      if (name.length > 80) { const e = new Error('name must be 80 characters or fewer'); e.status = 400; throw e; }
      const clash = (getDb().movementTypes || []).some(m =>
        m.id !== id && m.name.toLowerCase() === name.toLowerCase());
      if (clash) { const e = new Error(`"${name}" already exists`); e.status = 409; throw e; }
      patch.name = name;
    }
    if (body.defaultLocation !== undefined) {
      patch.defaultLocation = String(body.defaultLocation || '').slice(0, 200);
    }
    if (body.defaultPurpose !== undefined) {
      patch.defaultPurpose = String(body.defaultPurpose || '').slice(0, 200);
    }
    if (body.next !== undefined) {
      if (!Array.isArray(body.next)) { const e = new Error('next must be an array of status names'); e.status = 400; throw e; }
      patch.next = body.next.map(s => String(s).trim()).filter(Boolean).slice(0, 200);
    }
    if (body.sortOrder !== undefined) {
      const so = Number(body.sortOrder);
      if (!Number.isInteger(so) || so < 0) { const e = new Error('sortOrder must be a non-negative integer'); e.status = 400; throw e; }
      patch.sortOrder = so;
    }
    if (body.active !== undefined) {
      const active = !!body.active;
      if (!active) {
        // Refuse to deactivate a status that still has live cases — they'd
        // be stranded (the Register filter / Change Status modal would no
        // longer show this option).  The manager surfaces this constraint
        // by counting cases on each row.
        const inUse = (getDb().cases || []).filter(c => c.status === existing.name).length;
        if (inUse > 0) {
          const e = new Error(
            `Cannot deactivate "${existing.name}" — ${inUse} case(s) still use this status. ` +
            `Move those cases to a different status first, or rename instead of deactivating.`
          );
          e.status = 409; e.payload = { caseCount: inUse }; throw e;
        }
      }
      patch.active = active;
    }
    if (Object.keys(patch).length === 0) {
      const e = new Error('no editable fields supplied'); e.status = 400; throw e;
    }

    await mutate(d => {
      const m = (d.movementTypes || []).find(x => x.id === id);
      if (!m) { const e = new Error(`movement type not found: ${id}`); e.status = 404; throw e; }
      if (patch.name !== undefined && m.name !== patch.name) { changes.push(`name: "${m.name}" → "${patch.name}"`); m.name = patch.name; }
      if (patch.defaultLocation !== undefined) m.defaultLocation = patch.defaultLocation;
      if (patch.defaultPurpose  !== undefined) m.defaultPurpose  = patch.defaultPurpose;
      if (patch.next !== undefined) m.next = patch.next;
      if (patch.sortOrder !== undefined) m.sortOrder = patch.sortOrder;
      if (patch.active !== undefined) {
        if (m.active !== patch.active) changes.push(`active: ${m.active} → ${patch.active}`);
        m.active = patch.active;
      }
    });
    const updated = db_movementTypes().find(m => m.id === id);
    const summary = changes.length ? changes.join('; ') : '(no-op)';
    await auditMm(req, 'movementtype.update', String(id),
      `Edited movement type "${updated.name}": ${summary}`);
    res.json(updated);
  } catch (e) { next(e); }
});

// DELETE /api/movement-types/:id  — HARD delete, guarded:
//   - refuse to delete a built-in (is_system) row
//   - refuse if any case still uses this status (count = 0 also blocks it)
app.delete('/api/movement-types/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid id'); e.status = 400; throw e; }
    const existing = (getDb().movementTypes || []).find(m => m.id === id);
    if (!existing) { const e = new Error(`movement type not found: ${id}`); e.status = 404; throw e; }
    if (existing.isSystem) {
      const e = new Error(
        `"${existing.name}" is a built-in status and cannot be deleted. ` +
        `You can deactivate it instead (only safe when no cases use it).`
      );
      e.status = 400; throw e;
    }
    const inUse = (getDb().cases || []).filter(c => c.status === existing.name).length;
    if (inUse > 0) {
      const e = new Error(
        `Cannot delete "${existing.name}" — ${inUse} case(s) still use this status. ` +
        `Move those cases to a different status first.`
      );
      e.status = 409; e.payload = { caseCount: inUse }; throw e;
    }
    await mutate(d => {
      d.movementTypes = (d.movementTypes || []).filter(m => m.id !== id);
    });
    await auditMm(req, 'movementtype.delete', String(id),
      `Removed movement type "${existing.name}"`);
    res.json({ id, name: existing.name, deleted: true });
  } catch (e) { next(e); }
});

// =================== API: Item Types (per-section controlled vocabulary) ===================
// GET /api/item-types?section=A|all
//   - section=A       → only Part A types
//   - section=all     → every type, grouped by section client-side
//   - active=true     → only active types (the register dropdown uses this;
//                       default when no `active` param is supplied)
//   - active=all     → active + deactivated (the manager uses this)
// Returns ItemType[] = { id, sectionLetter, name, sortOrder, active, caseCount }
// ============================================================================
// PER-STATION ITEM TYPES
// Each police station owns its own copy in `station_item_types`, seeded from
// the global `item_types` template on first access for that station.
// ============================================================================
let _stationItemTypesReady = false;

async function ensureStationItemTypesTable() {
  if (_stationItemTypesReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS station_item_types (
      id             BIGSERIAL PRIMARY KEY,
      owner_station  TEXT NOT NULL,
      section_letter TEXT NOT NULL,
      name           TEXT NOT NULL,
      sort_order     INTEGER NOT NULL DEFAULT 0,
      active         BOOLEAN NOT NULL DEFAULT TRUE,
      UNIQUE (owner_station, section_letter, name)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS station_item_types_idx
    ON station_item_types (owner_station, section_letter, sort_order)
  `);
  _stationItemTypesReady = true;
  // Drop legacy global FKs so per-station sections & item types can be saved cleanly.
  await pool.query(`ALTER TABLE item_categories DROP CONSTRAINT IF EXISTS item_categories_section_letter_fkey`).catch(() => {});
  await pool.query(`ALTER TABLE cases DROP CONSTRAINT IF EXISTS cases_item_type_id_fkey`).catch(() => {});
}

async function ensureStationItemTypesSeeded(ownerKey) {
  await ensureStationItemTypesTable();
  const existing = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM station_item_types WHERE owner_station = $1`,
    [ownerKey]
  );
  if (existing.rows[0].cnt > 0) return;
  const template = (getDb().itemTypes || []);
  for (const t of template) {
    await pool.query(
      `INSERT INTO station_item_types (owner_station, section_letter, name, sort_order, active)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_station, section_letter, name) DO NOTHING`,
      [ownerKey, String(t.sectionLetter).toUpperCase(), t.name, t.sortOrder || 0, t.active !== false]
    );
  }
}

function itemTypeCaseCountsForReq(req) {
  const cases = (getDb().cases || []).filter(c => visibleCaseToReq(c, req));
  const byName = new Map();
  for (const c of cases) {
    const sec = String(c.section || '').replace(/^PART\s+/i, '').trim().toUpperCase();
    const nm = String(c.itemType || '').trim().toLowerCase();
    if (!nm) continue;
    const key = `${sec}|${nm}`;
    byName.set(key, (byName.get(key) || 0) + 1);
    const bare = nm.includes('—') ? nm.split('—').pop().trim() : nm;
    if (bare !== nm) {
      const bKey = `${sec}|${bare}`;
      byName.set(bKey, (byName.get(bKey) || 0) + 1);
    }
  }
  return byName;
}

async function getStationItemTypesForReq(req, { section = 'ALL', wantActive = 'true' } = {}) {
  const ownerKey = sectionOwnerKey(req);
  await ensureStationItemTypesSeeded(ownerKey);
  const params = [ownerKey];
  const where = ['owner_station = $1'];
  if (section !== 'ALL') {
    params.push(section);
    where.push(`section_letter = $${params.length}`);
  }
  if (wantActive !== 'all') {
    params.push(wantActive === 'false' ? false : true);
    where.push(`active = $${params.length}`);
  }
  const { rows } = await pool.query(
    `SELECT id::int AS id, section_letter AS "sectionLetter", name, sort_order AS "sortOrder", active
     FROM station_item_types
     WHERE ${where.join(' AND ')}
     ORDER BY section_letter, sort_order, name`,
    params
  );
  const counts = itemTypeCaseCountsForReq(req);
  return rows.map(r => ({
    ...r,
    caseCount: counts.get(`${String(r.sectionLetter).toUpperCase()}|${String(r.name).trim().toLowerCase()}`) || 0,
  }));
}

app.get('/api/item-types', async (req, res, next) => {
  try {
    const section = String(req.query.section || 'all').toUpperCase();
    const wantActive = String(req.query.active || 'true').toLowerCase();
    const rows = await getStationItemTypesForReq(req, { section, wantActive });
    res.json(rows);
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// CASE PROPERTY ENTRY EXTENSION
// ---------------------------------------------------------------------------

// GET /api/sections/meta  -> [{ letter, name, count, active }] for the popup
// builder.  Lightweight list of the five Malkhana sections (Narcotics,
// Weapons, Cash & Documents, Vehicle, Biological/Viscera).
app.get('/api/sections/meta', async (_req, res, next) => {
  try { res.json(await getSectionMeta()); } catch (e) { next(e); }
});

// ============================================================================
// PER-STATION ITEM TYPE FIELDS (Form Builder popup fields)
// Each police station owns its own copy in station_item_type_fields, seeded
// from the global item_type_fields template on first access for that station.
// ============================================================================
let _stationItemTypeFieldsReady = false;

async function ensureStationItemTypeFieldsTable() {
  if (_stationItemTypeFieldsReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS station_item_type_fields (
      id             BIGSERIAL PRIMARY KEY,
      owner_station  TEXT NOT NULL,
      section_letter TEXT NOT NULL,
      key            TEXT NOT NULL,
      label          TEXT NOT NULL,
      field_type     TEXT NOT NULL DEFAULT 'text',
      options        JSONB,
      sort_order     INTEGER NOT NULL DEFAULT 0,
      active         BOOLEAN NOT NULL DEFAULT TRUE,
      UNIQUE (owner_station, section_letter, key)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS station_item_type_fields_idx
    ON station_item_type_fields (owner_station, section_letter, sort_order)
  `);
  _stationItemTypeFieldsReady = true;
}

async function ensureStationItemTypeFieldsSeeded(ownerKey, letter) {
  await ensureStationItemTypeFieldsTable();
  const check = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM station_item_type_fields WHERE owner_station = $1 AND section_letter = $2`,
    [ownerKey, letter]
  );
  if (check.rows[0].cnt > 0) return;
  const template = await getItemTypeFields(letter);
  for (const f of template) {
    await pool.query(
      `INSERT INTO station_item_type_fields (owner_station, section_letter, key, label, field_type, options, sort_order, active)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       ON CONFLICT (owner_station, section_letter, key) DO NOTHING`,
      [ownerKey, letter, f.key, f.label, f.fieldType || 'text', f.options ? JSON.stringify(f.options) : null, f.sortOrder ?? 0, f.active !== false]
    );
  }
}

function mapStationField(r) {
  return {
    id: Number(r.id),
    sectionLetter: r.section_letter,
    key: r.key,
    label: r.label,
    fieldType: r.field_type,
    options: r.options || undefined,
    sortOrder: Number(r.sort_order) || 0,
    active: r.active !== false,
  };
}

// GET /api/item-type-fields?section=A  -> per-station popup field definitions
app.get('/api/item-type-fields', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const letter = String(req.query.section || '').toUpperCase().trim();
    if (!/^[A-Z]{1,2}$/.test(letter)) { const e = new Error('section is required (A–Z)'); e.status = 400; throw e; }
    await ensureStationItemTypeFieldsSeeded(ownerKey, letter);
    const { rows } = await pool.query(
      `SELECT id, section_letter, key, label, field_type, options, sort_order, active
       FROM station_item_type_fields
       WHERE owner_station = $1 AND section_letter = $2
       ORDER BY sort_order, id`,
      [ownerKey, letter]
    );
    res.json(rows.map(mapStationField));
  } catch (e) { next(e); }
});

// POST /api/item-type-fields  -> upsert per-station popup field definition
app.post('/api/item-type-fields', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const body = req.body || {};
    const section = String(body.section || '').toUpperCase().trim();
    if (!/^[A-Z]{1,2}$/.test(section)) { const e = new Error('section must be 1-2 letters A-Z'); e.status = 400; throw e; }
    const stationSecs = await ensureStationSectionsSeeded(ownerKey);
    if (!stationSecs.some(s => s.letter === section)) { const e = new Error(`unknown section: ${section}`); e.status = 400; throw e; }
    if (!body.label || !String(body.label).trim()) { const e = new Error('label is required'); e.status = 400; throw e; }
    await ensureStationItemTypeFieldsSeeded(ownerKey, section);
    const label = String(body.label).trim();
    const key = (body.key || label.toLowerCase().replace(/[^a-z0-9]+/g, '_')).slice(0, 60);
    const { rows } = await pool.query(
      `INSERT INTO station_item_type_fields (owner_station, section_letter, key, label, field_type, options, sort_order, active)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
       ON CONFLICT (owner_station, section_letter, key) DO UPDATE
         SET label = EXCLUDED.label, field_type = EXCLUDED.field_type,
             options = EXCLUDED.options, sort_order = EXCLUDED.sort_order, active = EXCLUDED.active
       RETURNING id, section_letter, key, label, field_type, options, sort_order, active`,
      [ownerKey, section, key, label, body.fieldType || 'text',
       Array.isArray(body.options) ? JSON.stringify(body.options.map(String)) : null,
       body.sortOrder ?? 0, body.active !== false]
    );
    const f = mapStationField(rows[0]);
    await auditMm(req, 'section.fields', section, `Saved popup field "${f.label}" for Part ${section} (${ownerKey})`);
    res.status(201).json(f);
  } catch (e) { next(e); }
});

// DELETE /api/item-type-fields/:id  -> delete per-station popup field
app.delete('/api/item-type-fields/:id', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid id'); e.status = 400; throw e; }
    await ensureStationItemTypeFieldsTable();
    await pool.query(
      `DELETE FROM station_item_type_fields WHERE id = $1 AND owner_station = $2`,
      [id, ownerKey]
    );
    await auditMm(req, 'section.fields', String(id), `Deleted popup field #${id} (${ownerKey})`);
    res.json({ id, deleted: true });
  } catch (e) { next(e); }
});

// ---- Item Category of Item master (DB-backed, admin-editable) -----------
// Helper: count how many cases reference a category label (exact or "Label — SubType").
function countCasesForCategory(label, casesList) {
  const lbl = String(label || '').trim().toLowerCase();
  if (!lbl || !Array.isArray(casesList)) return 0;
  let cnt = 0;
  for (const c of casesList) {
    const it = String(c.itemType || c.item_type || '').trim().toLowerCase();
    if (!it) continue;
    if (it === lbl || it.startsWith(`${lbl} —`) || it.startsWith(`${lbl} -`)) cnt++;
  }
  return cnt;
}

// GET /api/item-categories -> full ordered list (active first then inactive) with case counts.
app.get('/api/item-categories', async (_req, res, next) => {
  try {
    const list = await getItemCategories();
    const casesList = getDb()?.cases || [];
    for (const c of list) {
      c.count = countCasesForCategory(c.label, casesList);
    }
    // active first, then inactive, each by sortOrder then code
    list.sort((a, b) => (
      a.active === b.active
        ? ((a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.code || '').localeCompare(String(b.code || '')))
        : (a.active ? -1 : 1)
    ));
    res.json(list);
  } catch (e) { next(e); }
});

// POST /api/item-categories  { id, label, sectionLetter, subTypeLabel?,
//   subTypeControl?, subTypes?, fields? } -> create or replace a category.
app.post('/api/item-categories', async (req, res, next) => {
  try {
    const body = req.body || {};
    const id = String(body.id || '').trim();
    if (!id) { const e = new Error('id is required'); e.status = 400; throw e; }
    const existing = await getItemCategory(id);
    const label = body.label != null ? String(body.label).trim() : (existing?.label || '');
    if (!label) { const e = new Error('label is required'); e.status = 400; throw e; }
    const cat = await upsertItemCategory({
      id,
      code: body.code !== undefined ? body.code : existing?.code,
      label,
      sectionLetter: body.sectionLetter !== undefined ? body.sectionLetter : existing?.sectionLetter,
      subTypeLabel: body.subTypeLabel !== undefined ? body.subTypeLabel : existing?.subTypeLabel,
      subTypeControl: body.subTypeControl !== undefined ? body.subTypeControl : existing?.subTypeControl,
      subTypes: Array.isArray(body.subTypes) ? body.subTypes : (existing?.subTypes || []),
      fields: Array.isArray(body.fields) ? body.fields : (existing?.fields || []),
      sortOrder: body.sortOrder !== undefined ? body.sortOrder : existing?.sortOrder,
      active: body.active != null ? !!body.active : (existing ? existing.active : true),
    });
    await auditMm(req, 'category.upsert', id, `Saved category "${cat.label}" (Part ${cat.code || cat.sectionLetter})`);
    res.status(201).json(cat);
  } catch (e) { next(e); }
});

// PATCH /api/item-categories/:id  -> partial update (label / section /
// subTypes / fields / active / sortOrder).  Same upsert at the DB layer.
app.patch('/api/item-categories/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) { const e = new Error('id is required'); e.status = 400; throw e; }
    const existing = await getItemCategory(id);
    if (!existing) { const e = new Error(`unknown category: ${id}`); e.status = 404; throw e; }
    const b = req.body || {};
    const merged = {
      id,
      code: existing.code,
      label: b.label != null ? String(b.label).trim() : existing.label,
      sectionLetter: b.sectionLetter != null ? b.sectionLetter : existing.sectionLetter,
      subTypeLabel: b.subTypeLabel !== undefined ? b.subTypeLabel : existing.subTypeLabel,
      subTypeControl: b.subTypeControl != null ? b.subTypeControl : existing.subTypeControl,
      subTypes: Array.isArray(b.subTypes) ? b.subTypes : existing.subTypes,
      fields: Array.isArray(b.fields) ? b.fields : existing.fields,
      sortOrder: b.sortOrder != null ? Number(b.sortOrder) : existing.sortOrder,
      active: b.active != null ? !!b.active : existing.active,
    };
    const cat = await upsertItemCategory(merged);
    await auditMm(req, 'category.upsert', id, `Updated category "${cat.label}"`);
    res.json(cat);
  } catch (e) { next(e); }
});

// DELETE /api/item-categories/:id — blocked if any case uses this category.
app.delete('/api/item-categories/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id) { const e = new Error('id is required'); e.status = 400; throw e; }
    const existing = await getItemCategory(id);
    if (!existing) { const e = new Error(`unknown category: ${id}`); e.status = 404; throw e; }
    const cntRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM cases
        WHERE LOWER(TRIM(item_type)) = LOWER($1)
           OR LOWER(item_type) LIKE LOWER($2)
           OR LOWER(item_type) LIKE LOWER($3)`,
      [existing.label.trim(), `${existing.label.trim()} —%`, `${existing.label.trim()} -%`]
    );
    const cnt = cntRes.rows[0]?.cnt || 0;
    if (cnt > 0) {
      const e = new Error(`Cannot delete "${existing.label}" — ${cnt} case(s) use this category. Disable it instead.`);
      e.status = 409;
      e.payload = { count: cnt, id };
      throw e;
    }
    await deleteItemCategory(id);
    await auditMm(req, 'category.delete', id, `Deleted category "${existing.label}"`);
    res.json({ id, deleted: true });
  } catch (e) { next(e); }
});


// Declared BEFORE the /:firNo(*) route so "search" is not captured as a
// firNo param.  Returns [] (never 404) so the typeahead can render an
// empty state.
// Local FIR/DD rows are MERGED with the live CMS registers (FIR + GD), so the
// MM picks the number from the same list the police station already filed.  An
// empty q returns the most recent CMS entries, which is what the field shows on
// focus.  `?cms=0` returns local hits only.
function registerKeyOf(firNo) {
  const p = parseFirNo(firNo);
  return p ? p.key : String(firNo || '').trim().toUpperCase();
}

app.get('/api/fir-master/search', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(parseInt(req.query.limit, 10) || 8, 25);
    const includeCms = String(req.query.cms ?? '1') !== '0';
    const station = String(req.query.station || req.headers['x-mm-station'] || '').trim() || undefined;
    const typeFilter = String(req.query.type || '').trim().toUpperCase(); // 'FIR' | 'DD' | '' (both)
    const gdSeizureFlag = String(req.query.seizureOnly || req.query.gdType || '').trim().toLowerCase();
    const seizureOnly = gdSeizureFlag === '1' || gdSeizureFlag === 'true' || gdSeizureFlag === 'property_seizure';
    const rawLocal = await searchFirMaster(q, limit);
    const local = typeFilter === 'FIR' || typeFilter === 'DD'
      ? rawLocal.filter(h => (h.recordType || 'FIR') === typeFilter)
      : rawLocal;
    let cms = [];
    if (includeCms) {
      const [firs, gds] = await Promise.all([
        typeFilter === 'DD' ? Promise.resolve([]) : cmsSearchFirs(q, limit, { station }).catch(() => []),
        typeFilter === 'FIR' ? Promise.resolve([]) : cmsSearchGds(q, limit, { station, seizureOnly }).catch(() => []),
      ]);
      // Interleave only when no explicit type filter is requested.
      for (let i = 0; i < Math.max(firs.length, gds.length); i += 1) {
        if (firs[i]) cms.push(firs[i]);
        if (gds[i]) cms.push(gds[i]);
      }
    }
    const seen = new Set();
    const out = [];
    for (const h of local) {
      const k = registerKeyOf(h.firNo);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ ...h, source: h.source || 'MALKHANA' });
    }
    for (const h of cms) {
      const k = registerKeyOf(h.firNo);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(h);
    }
    res.json(out.slice(0, Math.max(limit, 8)));
  } catch (e) { next(e); }
});

// GET /api/fir-master/:firNo  -> FIR master record (or 404 null).
// NOTE: the FIR/DD number contains a slash (e.g. "FIR 088/2026"), so the
// `*` modifier on :firNo is REQUIRED — a plain :firNo param stops at the
// first "/" and the route would never match, silently returning 404 (the
// original bug: the Lookup button always reported "New — not on file").
app.get('/api/fir-master/:firNo(*)', async (req, res, next) => {
  try {
    const firNo = String(req.params.firNo || '').trim();
    let fir = await getFirMaster(firNo);
    // Not registered in e-Malkhana yet? Fall back to the police station's own
    // CMS FIR / GD record so the static details (PS, date, U/S, IO) arrive
    // filled instead of the MM retyping them.
    if (!fir) fir = await cmsGetFir(firNo).catch(() => null);
    if (!fir) fir = await cmsGetGd(firNo).catch(() => null);
    if (!fir) { res.status(404).json({ error: 'not found', source: 'NONE' }); return; }
    res.json(fir);
  } catch (e) { next(e); }
});

// POST /api/fir-master  { firNo, policeStation?, firDate?, usSections?, io? }
//   upsert the FIR's static details (entered once, reused per item).
app.post('/api/fir-master', async (req, res, next) => {
  try {
    const body = req.body || {};
    const firNo = String(body.firNo || '').trim();
    if (!firNo) { const e = new Error('firNo is required'); e.status = 400; throw e; }
    const fir = await upsertFirMaster({
      firNo,
      policeStation: body.policeStation,
      firDate: body.firDate,
      usSections: body.usSections,
      io: body.io,
      actualSeizureDdNo: body.actualSeizureDdNo || null,
      actualSeizureDate: body.actualSeizureDate || null,
    });
    await auditMm(req, 'fir.master', firNo, `Saved FIR master for ${firNo}`);
    res.status(201).json(fir);
  } catch (e) { next(e); }
});

// =================== API: CMS register link (READ-ONLY) ===================
// These four routes expose the police station's own FIR / GD register from the
// CMS database.  Nothing here writes: every CMS connection is opened with
// default_transaction_read_only=on, so even a bug cannot alter a CMS row.
// They are also what the register screen's FIR/DD dropdown reads.

app.get('/api/cms/status', async (_req, res, next) => {
  try { res.json(await cmsStatus()); } catch (e) { next(e); }
});

// GET /api/cms/firs?q=&limit=&station=   -> recent / matching FIR rows
app.get('/api/cms/firs', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const station = String(req.query.station || req.headers['x-mm-station'] || '').trim() || undefined;
    res.json(await cmsSearchFirs(q, limit, { station }));
  } catch (e) { next(e); }
});

// GET /api/cms/firs/FIR/0076/2024   -> one FIR with sections + status
app.get('/api/cms/firs/:firNo(*)', async (req, res, next) => {
  try {
    const fir = await cmsGetFir(String(req.params.firNo || '').trim());
    if (!fir) { res.status(404).json({ error: 'not found in CMS' }); return; }
    res.json(fir);
  } catch (e) { next(e); }
});

// GET /api/cms/gds?q=&limit=&station=&seizureOnly=   -> recent / matching locked GD rows
app.get('/api/cms/gds', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const station = String(req.query.station || req.headers['x-mm-station'] || '').trim() || undefined;
    const flag = String(req.query.seizureOnly || req.query.type || '').trim().toLowerCase();
    const seizureOnly = flag === '1' || flag === 'true' || flag === 'property_seizure';
    res.json(await cmsSearchGds(q, limit, { station, seizureOnly }));
  } catch (e) { next(e); }
});

// GET /api/cms/gds/GD-2026-12-22-020  -> one GD entry
app.get('/api/cms/gds/:gdNumber(*)', async (req, res, next) => {
  try {
    const gd = await cmsGetGd(String(req.params.gdNumber || '').trim());
    if (!gd) { res.status(404).json({ error: 'not found in CMS' }); return; }
    res.json(gd);
  } catch (e) { next(e); }
});

// =================== API: HRMS officer link (READ-ONLY) ===================
// Who may sign in to this station's malkhana: its MM and its SHO, read live
// from the HRMS officer master (same source CMS uses for its SHO/IO logins).

app.get('/api/hrms/status', async (req, res, next) => {
  try {
    const fresh = req.query.fresh === '1';
    res.set('Cache-Control', 'no-store');
    res.json(await hrmsStatus(fresh));
  } catch (e) { next(e); }
});

// GET /api/hrms/quick-logins -> live active MM + SHO officers in district scope
app.get('/api/hrms/quick-logins', async (_req, res, next) => {
  try {
    const officers = await hrmsQuickLogins();
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, officers });
  } catch (e) { next(e); }
});

// GET /api/hrms/officers?unit=ps-chandnibagh -> MM + SHO of one station
app.get('/api/hrms/officers', async (req, res, next) => {
  try {
    const unit = String(req.query.unit || '').trim();
    res.set('Cache-Control', 'no-store');
    res.json(await hrmsUnitOfficers(unit));
  } catch (e) { next(e); }
});

// GET /api/hrms/stations -> Panipat police stations for Transfer / Other Malkhana dropdowns
app.get('/api/hrms/stations', async (req, res, next) => {
  try {
    const fresh = req.query.fresh === '1';
    res.set('Cache-Control', 'no-store');
    res.json(await hrmsListStations(fresh));
  } catch (e) { next(e); }
});

// GET /api/case-property/:itemId  -> common + type-specific fields for an item.
app.get('/api/case-property/:itemId', async (req, res, next) => {
  try {
    const itemId = decodeURIComponent(req.params.itemId).trim();
    const cp = await getCaseProperty(itemId);
    if (!cp) { res.status(404).json({ error: 'not found' }); return; }
    res.json(cp);
  } catch (e) { next(e); }
});

// POST /api/case-property  { itemId, firNo?, common:{...}, fields:[{key,value}] }
//   write the COMMON case_property row + per-item popup field values.
app.post('/api/case-property', async (req, res, next) => {
  try {
    const body = req.body || {};
    const itemId = String(body.itemId || '').trim();
    if (!itemId) { const e = new Error('itemId is required'); e.status = 400; throw e; }
    // The case_property tables are keyed by the Malkhana Sr. No. (item_id),
    // not by the FIR id.  Look the case up by item_id so a valid item never
    // 404s (the previous bug: it matched against the FIR id and rejected
    // every save with "unknown item: MK-2026-000500").
    if (!(await getCaseByItemId(itemId))) { const e = new Error(`unknown item: ${itemId}`); e.status = 404; throw e; }
    // --- Daily Submission lock guard ---
    // If the item's receipt date has a FINALIZED submission ledger entry,
    // block the edit unless a developer passes devOverride (matches the
    // court portal's "Force Finalize / bypass" power).  A merely `locked`
    // day still allows edits (lock == ready-for-review, finalize == signed off).
    const recDate = common.dateOfReceipt || null;
    if (recDate && !body.devOverride) {
      const sub = await getSubmissionForDate(recDate);
      if (sub && sub.status === 'finalized') {
        const e = new Error(`Submissions for ${recDate} are finalized. Edits are locked. Use dev override to force-edit.`);
        e.status = 423; throw e;
      }
    }
    const common = body.common || {};
    const fields = Array.isArray(body.fields) ? body.fields : [];
    await upsertCaseProperty(itemId, {
      firNo: body.firNo,
      seizedTime: common.seizedTime,
      witness1: common.witness1,
      witness2: common.witness2,
      quantity: common.quantity,
      storageLocation: common.placeOfSeizure ?? common.storageLocation,
      placeOfSeizure: common.placeOfSeizure ?? common.storageLocation,
      physicalStorage: common.physicalStorage,
      photoUrl: common.photoUrl,
      remarks: common.remarks,
      status: common.status || 'In Malkhana',
      dateOfReceipt: common.dateOfReceipt ?? null,
      receivedBy: common.receivedBy ?? null,
      malkhanaLocation: common.malkhanaLocation ?? null,
      sealSealed: common.sealSealed ?? null,
      sealNo: common.sealNo ?? null,
      sealBy: common.sealBy ?? null,
    }, fields.map(f => ({ key: String(f.key), value: f.value == null ? null : String(f.value) })));
    await auditMm(req, 'case.property', itemId, `Saved case property for ${itemId} (${fields.length} type-specific field(s))`);
    res.status(201).json(await getCaseProperty(itemId));
  } catch (e) { next(e); }
});

// POST /api/cases
//   - creates a new item type in the given section
//   - name must be unique within the section (UNIQUE constraint + guard)
app.post('/api/item-types', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const body = req.body || {};
    const sectionLetter = String(body.sectionLetter || '').toUpperCase().trim();
    const name = String(body.name || '').trim();
    if (!/^[A-Z]{1,2}$/.test(sectionLetter)) {
      const e = new Error('sectionLetter must be 1-2 letters A-Z'); e.status = 400; throw e;
    }
    if (!name) { const e = new Error('name is required'); e.status = 400; throw e; }
    const stationSecs = await ensureStationSectionsSeeded(ownerKey);
    if (!stationSecs.some(s => s.letter === sectionLetter)) {
      const e = new Error(`unknown section: ${sectionLetter}`); e.status = 400; throw e;
    }
    await ensureStationItemTypesSeeded(ownerKey);
    const existingRes = await pool.query(
      `SELECT id::int AS id, name, sort_order AS "sortOrder"
       FROM station_item_types
       WHERE owner_station = $1 AND section_letter = $2`,
      [ownerKey, sectionLetter]
    );
    if (existingRes.rows.some(t => t.name.toLowerCase() === name.toLowerCase())) {
      const e = new Error(`"${name}" already exists in Part ${sectionLetter}`); e.status = 409; throw e;
    }
    const maxSort = existingRes.rows.reduce((m, t) => Math.max(m, t.sortOrder || 0), 0);
    const sortOrder = Number.isInteger(body.sortOrder) ? body.sortOrder : maxSort + 10;
    const ins = await pool.query(
      `INSERT INTO station_item_types (owner_station, section_letter, name, sort_order, active)
       VALUES ($1, $2, $3, $4, TRUE)
       RETURNING id::int AS id, section_letter AS "sectionLetter", name, sort_order AS "sortOrder", active`,
      [ownerKey, sectionLetter, name, sortOrder]
    );
    const created = { ...ins.rows[0], caseCount: 0 };
    await auditMm(req, 'itemtype.create', `${sectionLetter}:${created.id}`, `Added item type "${name}" to Part ${sectionLetter} (${ownerKey})`);
    res.status(201).json(created);
  } catch (e) { next(e); }
});

app.patch('/api/item-types/:id', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid id'); e.status = 400; throw e; }
    await ensureStationItemTypesSeeded(ownerKey);
    const curRes = await pool.query(
      `SELECT id::int AS id, section_letter AS "sectionLetter", name, sort_order AS "sortOrder", active
       FROM station_item_types
       WHERE id = $1 AND owner_station = $2`,
      [id, ownerKey]
    );
    const t = curRes.rows[0];
    if (!t) { const e = new Error('item type not found'); e.status = 404; throw e; }
    const counts = itemTypeCaseCountsForReq(req);
    const tCount = counts.get(`${String(t.sectionLetter).toUpperCase()}|${String(t.name).trim().toLowerCase()}`) || 0;

    const body = req.body || {};
    let nextName = t.name;
    let nextSort = t.sortOrder || 0;
    let nextActive = t.active !== false;
    const changes = [];

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) { const e = new Error('name cannot be empty'); e.status = 400; throw e; }
      const clashRes = await pool.query(
        `SELECT 1 FROM station_item_types
         WHERE owner_station = $1 AND section_letter = $2 AND LOWER(name) = LOWER($3) AND id <> $4`,
        [ownerKey, t.sectionLetter, name, id]
      );
      if (clashRes.rows.length > 0) { const e = new Error(`"${name}" already exists in Part ${t.sectionLetter}`); e.status = 409; throw e; }
      if (name !== t.name) changes.push(`name: "${t.name}" → "${name}"`);
      nextName = name;
    }
    if (body.sortOrder !== undefined) {
      const so = Number(body.sortOrder);
      if (!Number.isInteger(so) || so < 0) { const e = new Error('sortOrder must be a non-negative integer'); e.status = 400; throw e; }
      nextSort = so;
    }
    if (body.active !== undefined) {
      const active = !!body.active;
      if (!active && tCount > 0) {
        const e = new Error(`cannot deactivate — ${tCount} case(s) still use "${t.name}". Move or reassign them first.`);
        e.status = 409; e.payload = { caseCount: tCount }; throw e;
      }
      nextActive = active;
    }
    if (body.name === undefined && body.sortOrder === undefined && body.active === undefined) {
      const e = new Error('no editable fields supplied'); e.status = 400; throw e;
    }
    const upd = await pool.query(
      `UPDATE station_item_types
       SET name = $3, sort_order = $4, active = $5
       WHERE id = $1 AND owner_station = $2
       RETURNING id::int AS id, section_letter AS "sectionLetter", name, sort_order AS "sortOrder", active`,
      [id, ownerKey, nextName, nextSort, nextActive]
    );
    const updated = { ...upd.rows[0], caseCount: counts.get(`${String(t.sectionLetter).toUpperCase()}|${String(nextName).trim().toLowerCase()}`) || 0 };
    const summary = changes.length ? changes.join('; ') : (body.active !== undefined ? `active → ${updated.active}` : '(no-op)');
    await auditMm(req, 'itemtype.update', `${t.sectionLetter}:${id}`, `Edited item type in Part ${t.sectionLetter} (${ownerKey}): ${summary}`);
    res.json(updated);
  } catch (e) { next(e); }
});

app.delete('/api/item-types/:id', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) { const e = new Error('invalid id'); e.status = 400; throw e; }
    await ensureStationItemTypesSeeded(ownerKey);
    const curRes = await pool.query(
      `SELECT id::int AS id, section_letter AS "sectionLetter", name
       FROM station_item_types
       WHERE id = $1 AND owner_station = $2`,
      [id, ownerKey]
    );
    const t = curRes.rows[0];
    if (!t) { const e = new Error('item type not found'); e.status = 404; throw e; }
    const counts = itemTypeCaseCountsForReq(req);
    const tCount = counts.get(`${String(t.sectionLetter).toUpperCase()}|${String(t.name).trim().toLowerCase()}`) || 0;
    if (tCount > 0) {
      const e = new Error(`cannot delete — ${tCount} case(s) still use "${t.name}". Reassign them first.`);
      e.status = 409; e.payload = { caseCount: tCount }; throw e;
    }
    await pool.query(`DELETE FROM station_item_types WHERE id = $1 AND owner_station = $2`, [id, ownerKey]);
    await auditMm(req, 'itemtype.delete', `${t.sectionLetter}:${id}`, `Removed item type "${t.name}" from Part ${t.sectionLetter} (${ownerKey})`);
    res.json({ id, sectionLetter: t.sectionLetter, name: t.name, deleted: true });
  } catch (e) { next(e); }
});

// =================== API: sections (configurable malkhana sections) ===================

// GET /api/sections?active=true|false|all
// Default: only active sections (the dropdowns the MM uses should never
// include deactivated rows; the admin section manager sets the filter to
// `all` to see every row).
// ============================================================================
// PER-STATION MALKHANA SECTIONS
// Each police station owns its own copy of sections in `station_sections`.
// On a station's first access, it is seeded from the global `sections` template
// so existing stations immediately see the same starting list.
// Changes (add / rename / reorder / active / delete) affect ONLY that station.
// ============================================================================
const _stationSectionsCache = new Map(); // ownerKey -> Array<{ letter, name, active, sortOrder }>
let _stationSectionsReady = false;

function sectionOwnerKey(req) {
  const { isDevAdmin, station } = reqOwnerScope(req);
  if (isDevAdmin) return 'DEV-SANDBOX';
  return station || '__GLOBAL__';
}

const sortSectionRows = (rows) => rows.slice().sort((a, b) =>
  (a.sortOrder || 0) - (b.sortOrder || 0) ||
  a.letter.length - b.letter.length ||
  a.letter.localeCompare(b.letter)
);

async function ensureStationSectionsTable() {
  if (_stationSectionsReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS station_sections (
      owner_station TEXT NOT NULL,
      letter        TEXT NOT NULL,
      name          TEXT NOT NULL,
      active        BOOLEAN NOT NULL DEFAULT TRUE,
      sort_order    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner_station, letter)
    )
  `);
  _stationSectionsReady = true;
}

async function ensureStationSectionsSeeded(ownerKey) {
  await ensureStationSectionsTable();
  const { rows } = await pool.query(
    `SELECT letter, name, active, sort_order AS "sortOrder"
     FROM station_sections
     WHERE owner_station = $1
     ORDER BY sort_order, length(letter), letter`,
    [ownerKey]
  );
  if (rows.length > 0) {
    const sorted = sortSectionRows(rows);
    _stationSectionsCache.set(ownerKey, sorted);
    return sorted;
  }
  const template = (getDb().sections || []);
  for (const s of template) {
    await pool.query(
      `INSERT INTO station_sections (owner_station, letter, name, active, sort_order)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_station, letter) DO NOTHING`,
      [ownerKey, s.letter, s.name, s.active !== false, s.sortOrder || 0]
    );
  }
  const seeded = await pool.query(
    `SELECT letter, name, active, sort_order AS "sortOrder"
     FROM station_sections
     WHERE owner_station = $1
     ORDER BY sort_order, length(letter), letter`,
    [ownerKey]
  );
  const sorted = sortSectionRows(seeded.rows);
  _stationSectionsCache.set(ownerKey, sorted);
  return sorted;
}

function sectionCountsForReq(req, preScopedCases) {
  const cases = preScopedCases || (getDb().cases || []).filter(c => visibleCaseToReq(c, req));
  const map = new Map();
  for (const c of cases) {
    const letter = String(c.section || '').replace(/^PART\s+/i, '').trim().toUpperCase();
    if (letter) map.set(letter, (map.get(letter) || 0) + 1);
  }
  return map;
}

async function getStationSectionsForReq(req, { activeOnly = false, scopedCases = null } = {}) {
  const ownerKey = sectionOwnerKey(req);
  const rows = await ensureStationSectionsSeeded(ownerKey);
  const counts = sectionCountsForReq(req, scopedCases);
  const out = rows.map(s => ({
    letter: s.letter,
    name: s.name,
    active: s.active !== false,
    sortOrder: s.sortOrder || 0,
    count: counts.get(String(s.letter).toUpperCase()) || 0,
  }));
  return activeOnly ? out.filter(s => s.active) : out;
}

app.get('/api/sections', async (req, res, next) => {
  try {
    const want = String(req.query.active || 'true').toLowerCase();
    const all = await getStationSectionsForReq(req);
    if (want === 'all') return res.json(all);
    const filter = want === 'false' ? false : true;
    res.json(all.filter(s => !!s.active === filter));
  } catch (e) { next(e); }
});

// Persist an explicit display order for this station's sections.
app.patch('/api/sections/order', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const current = await ensureStationSectionsSeeded(ownerKey);
    const incoming = Array.isArray(req.body?.order) ? req.body.order.map(x => String(x).toUpperCase()) : [];
    if (!incoming.length) { const e = new Error('order is required (array of letters)'); e.status = 400; throw e; }
    const present = new Set(current.map(s => s.letter));
    for (const l of incoming) {
      if (!present.has(l)) { const e = new Error(`unknown section: ${l}`); e.status = 400; throw e; }
    }
    const rank = new Map(incoming.map((l, i) => [l, i]));
    let tail = incoming.length;
    for (const s of current) {
      const nextOrder = rank.has(s.letter) ? rank.get(s.letter) : tail++;
      await pool.query(
        `UPDATE station_sections SET sort_order = $3 WHERE owner_station = $1 AND letter = $2`,
        [ownerKey, s.letter, nextOrder]
      );
    }
    _stationSectionsCache.delete(ownerKey);
    const result = await getStationSectionsForReq(req);
    await auditMm(req, 'section.reorder', '*', `Reordered ${incoming.length} section(s) for ${ownerKey}`);
    res.json(result);
  } catch (e) { next(e); }
});

app.patch('/api/sections/:letter', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const letter = String(req.params.letter).toUpperCase();
    const name = String((req.body || {}).name || '').trim();
    if (!name) { const e = new Error('name is required'); e.status = 400; throw e; }
    const current = await ensureStationSectionsSeeded(ownerKey);
    const existing = current.find(x => x.letter === letter);
    if (!existing) { const e = new Error('section not found'); e.status = 404; throw e; }
    const prev = existing.name;
    await pool.query(
      `UPDATE station_sections SET name = $2 WHERE letter = $1`,
      [letter, name]
    );
    await pool.query(`UPDATE sections SET name = $2 WHERE letter = $1`, [letter, name]).catch(() => {});
    _stationSectionsCache.clear();
    const mirrorSec = getDb().sections.find(x => x.letter === letter);
    if (mirrorSec) mirrorSec.name = name;
    const updated = (await getStationSectionsForReq(req)).find(x => x.letter === letter);
    await auditMm(req, 'section.rename', letter, `Renamed Part ${letter} globally (${ownerKey}): "${prev}" → "${name}"`);
    res.json(updated);
  } catch (e) { next(e); }
});

// Toggle the active flag on a station's section.
app.patch('/api/sections/:letter/active', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const letter = String(req.params.letter).toUpperCase();
    const active = !!(req.body || {}).active;
    const current = await ensureStationSectionsSeeded(ownerKey);
    if (!current.some(x => x.letter === letter)) { const e = new Error('section not found'); e.status = 404; throw e; }
    await pool.query(
      `UPDATE station_sections SET active = $3 WHERE owner_station = $1 AND letter = $2`,
      [ownerKey, letter, active]
    );
    _stationSectionsCache.delete(ownerKey);
    const updated = (await getStationSectionsForReq(req)).find(x => x.letter === letter);
    await auditMm(req, 'section.active', letter, `${active ? 'Activated' : 'Deactivated'} Part ${letter} (${ownerKey}): "${updated.name}"`);
    res.json(updated);
  } catch (e) { next(e); }
});

// Add a new malkhana section for THIS station only.
// Toggle a section Active (green dot) / Inactive (red dot) for THIS station only.
// Item types & fields follow their parent section automatically.
app.post('/api/sections/:letter/toggle', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const letter = String(req.params.letter || '').toUpperCase().trim();
    if (!/^[A-Z]{1,2}$/.test(letter)) { const e = new Error('invalid section letter'); e.status = 400; throw e; }
    await ensureStationSectionsSeeded(ownerKey);
    const nextActive = typeof req.body?.active === 'boolean' ? req.body.active : null;
    if (nextActive === null) { const e = new Error('active (boolean) is required'); e.status = 400; throw e; }
    const upd = await pool.query(
      `UPDATE station_sections SET active = $3 WHERE owner_station = $1 AND letter = $2 RETURNING letter, name, active, sort_order AS "sortOrder"`,
      [ownerKey, letter, nextActive]
    );
    if (!upd.rows.length) {
      const e = new Error('section not found for this station'); e.status = 404; throw e;
    }
    _stationSectionsCache.delete(ownerKey);
    const fresh = (await getStationSectionsForReq(req)).find(x => x.letter === letter);
    await auditMm(req, 'section.toggle', letter, `${nextActive ? 'Enabled' : 'Disabled'} Part ${letter} (${ownerKey}): "${fresh?.name || letter}"`);
    res.json(fresh || upd.rows[0]);
  } catch (e) { next(e); }
});

app.post('/api/sections', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) { const e = new Error('name is required'); e.status = 400; throw e; }
    if (name.length > 60) { const e = new Error('name too long (max 60 chars)'); e.status = 400; throw e; }

    const current = await ensureStationSectionsSeeded(ownerKey);
    const used = new Set(current.map(s => s.letter));
    const explicit = String(body.letter || '').toUpperCase().trim();
    let chosen = '';
    if (explicit) {
      if (!/^[A-Z]{1,2}$/.test(explicit)) { const e = new Error('letter must be 1-2 letters A-Z'); e.status = 400; throw e; }
      if (used.has(explicit))             { const e = new Error(`section "${explicit}" already exists`); e.status = 409; throw e; }
      chosen = explicit;
    } else {
      const maxLen = Math.max(0, ...[...used].map(l => l.length));
      const poolLen = maxLen === 0 ? 1 : maxLen;
      let found = null;
      for (let len = 1; len <= poolLen + 1 && !found; len++) {
        for (let i = 0; i < 26; i++) {
          const candidate = String.fromCharCode(65 + i).repeat(len);
          if (!used.has(candidate)) { found = candidate; break; }
        }
      }
      if (!found) { const e = new Error('no free section letter available'); e.status = 409; throw e; }
      chosen = found;
    }
    const maxOrder = current.reduce((m, s) => Math.max(m, (s.sortOrder || 0)), -1);
    // Insert ACTIVE (Green dot) for the creating station, and INACTIVE (Red dot)
    // for every other station + global sections master so they can opt in.
    await pool.query(
      `INSERT INTO sections (letter, name, active, sort_order)
       VALUES ($1, $2, FALSE, $3)
       ON CONFLICT (letter) DO UPDATE SET name = EXCLUDED.name`,
      [chosen, name, maxOrder + 1]
    ).catch(() => {});
    await pool.query(
      `INSERT INTO station_sections (owner_station, letter, name, active, sort_order)
       VALUES ($1, $2, $3, TRUE, $4)
       ON CONFLICT (owner_station, letter) DO UPDATE SET name = EXCLUDED.name, active = TRUE`,
      [ownerKey, chosen, name, maxOrder + 1]
    );
    const otherStations = await pool.query(
      `SELECT DISTINCT owner_station FROM station_sections WHERE owner_station <> $1`,
      [ownerKey]
    );
    for (const row of otherStations.rows) {
      await pool.query(
        `INSERT INTO station_sections (owner_station, letter, name, active, sort_order)
         VALUES ($1, $2, $3, FALSE, $4)
         ON CONFLICT (owner_station, letter) DO NOTHING`,
        [row.owner_station, chosen, name, maxOrder + 1]
      );
    }
    _stationSectionsCache.clear();
    const created = (await getStationSectionsForReq(req)).find(x => x.letter === chosen);
    if (created && !getDb().sections.some(x => x.letter === chosen)) {
      getDb().sections.push({ letter: chosen, name, active: false, sortOrder: maxOrder + 1 });
    }
    // Auto-create a linked item_categories entry so Malkhana Section Fields works right away.
    try {
      const catId = `section_${created.letter.toLowerCase()}`;
      const existingCats = await getItemCategories();
      if (!existingCats.some(x => x.id === catId)) {
        await upsertItemCategory({
          id: catId,
          label: created.name,
          sectionLetter: created.letter,
          fields: [],
          active: true,
        });
      }
    } catch (catErr) {
      console.warn('[sections] auto-sync item_category skipped:', catErr?.message || catErr);
    }
    await auditMm(req, 'section.create', created.letter, `Added Part ${created.letter} (${ownerKey}): "${created.name}"`);
    res.status(201).json(created);
  } catch (e) { next(e); }
});

// Delete a malkhana section for THIS station only. Refuses if THIS station
// still has any case stored in that section.
app.delete('/api/sections/:letter', async (req, res, next) => {
  try {
    const ownerKey = sectionOwnerKey(req);
    const letter = String(req.params.letter).toUpperCase();
    const all = await getStationSectionsForReq(req);
    const s = all.find(x => x.letter === letter);
    if (!s) { const e = new Error('section not found'); e.status = 404; throw e; }
    // Block deletion if ANY station in the database still has a case in this section.
    const globalCntRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM cases WHERE UPPER(TRIM(section)) IN ($1, $2)`,
      [letter, `PART ${letter}`]
    );
    const globalCount = globalCntRes.rows[0]?.cnt || 0;
    if (globalCount > 0 || s.count > 0) {
      const cnt = Math.max(globalCount, s.count || 0);
      const e = new Error(`cannot delete — ${cnt} case(s) still exist in Part ${letter} across stations. Move or dispose them first.`);
      e.status = 409; e.payload = { count: cnt, letter }; throw e;
    }
    const removedName = s.name;
    await pool.query(`DELETE FROM station_sections WHERE letter = $1`, [letter]);
    await pool.query(`DELETE FROM sections WHERE letter = $1`, [letter]).catch(() => {});
    _stationSectionsCache.clear();
    // Clean up auto-created empty item_category row if it exists.
    try {
      const catId = `section_${letter.toLowerCase()}`;
      const existingCats = await getItemCategories();
      const cat = existingCats.find(x => x.id === catId);
      if (cat && (!Array.isArray(cat.fields) || cat.fields.length === 0)) {
        await deleteItemCategory(catId);
      }
    } catch { /* ignore */ }
    await auditMm(req, 'section.delete', letter, `Removed Part ${letter} (${ownerKey}): "${removedName}"`);
    res.json({ letter, name: removedName, count: 0, deleted: true });
  } catch (e) { next(e); }
});

app.get('/api/audit', (req, res) => {
  // Returns the most-recent audit log entries (newest first).
  // Query params: limit (default 100, max 500), q (full-DB search), userId, action, target.
  const db = getDb();
  const rawLimit = parseInt(String(req.query.limit ?? '100'), 10);
  const limit = Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 100, 500);
  const q = String(req.query.q || '').trim().toLowerCase();
  const userId = (req.query.userId || '').trim().toUpperCase();
  const action = (req.query.action || '').trim();
  const target = (req.query.target || '').trim();
  let entries = (db.auditLog || []).slice();
  if (userId) entries = entries.filter(e => e.userId === userId);
  if (action) entries = entries.filter(e => e.action === action);
  if (target) entries = entries.filter(e => e.target === target);
  entries.reverse();

  // Enrich with rank, role, and station from db.users / HRMS cache
  const userMap = new Map();
  for (const u of (db.users || [])) {
    if (u?.id) userMap.set(String(u.id).toUpperCase(), u);
  }
  const cleanRole = (u, uid) => {
    const id = String(uid || '').toUpperCase();
    if (id === 'DEV-ADMIN') return 'DEV';
    const r = String(u?.role || u?.designation || '').toUpperCase();
    if (r.includes('SHO')) return 'SHO';
    if (r.includes('MALKHANA') || r === 'MM' || r.includes('MOHARRIR')) return 'MM';
    if (r.includes('DEV') || r.includes('ADMIN')) return 'DEV';
    return r ? r.slice(0, 8) : '';
  };
  const cleanStation = (u, uid) => {
    if (String(uid || '').toUpperCase() === 'DEV-ADMIN') return 'All Stations';
    const raw = String(u?.station || u?.policeStation || '').trim();
    return raw.replace(/^(PS|Police Station)\s+/i, '').trim();
  };

  const enrichEntry = (e) => {
    const uid = String(e.userId || '').toUpperCase();
    const u = userMap.get(uid) || hrmsCachedUser(uid) || null;
    return {
      ...e,
      userRank: String(u?.rank || u?.rawRank || '').trim(),
      userRole: cleanRole(u, uid),
      userStation: cleanStation(u, uid),
    };
  };

  // Search across ALL entries before applying `limit` so older entries (#250+) stay findable.
  let enriched;
  if (q) {
    enriched = [];
    for (const e of entries) {
      const row = enrichEntry(e);
      if (
        (row.userId || '').toLowerCase().includes(q)
        || (row.userName || '').toLowerCase().includes(q)
        || (row.userRank || '').toLowerCase().includes(q)
        || (row.userRole || '').toLowerCase().includes(q)
        || (row.userStation || '').toLowerCase().includes(q)
        || (row.action || '').toLowerCase().includes(q)
        || (row.target || '').toLowerCase().includes(q)
        || (row.details || '').toLowerCase().includes(q)
      ) {
        enriched.push(row);
        if (enriched.length >= limit) break;
      }
    }
  } else {
    enriched = entries.slice(0, limit).map(enrichEntry);
  }
  res.json(enriched);
});

// =================== API: alerts ===================

app.get('/api/alerts', (req, res) => {
  res.json(scopedAlertsForReq(req));
});

app.get('/api/alerts/config', (_req, res) => {
  // Return alertConfig + the editable station name so the Settings UI
  // can show and update it in a single Save action.
  const db = getDb();
  res.json({ ...db.alertConfig, station: db.meta.station });
});

app.patch('/api/alerts/config', async (req, res, next) => {
  try {
    const b = req.body || {};

    // ---- Validate BEFORE persisting (don't corrupt db on bad input) ----
    const fields = {};
    const dayKeys = ['fslDays', 'expertDays', 'courtDays', 'inspectionCycleDays'];
    for (const k of dayKeys) {
      if (b[k] === undefined) continue;                                 // partial PATCH is OK
      const v = b[k];
      if (!Number.isInteger(v) || v < 1 || v > 3650) {
        fields[k] = 'must be a whole number between 1 and 3650 days';
      }
    }
    if (b.lastInspection !== undefined) {
      const li = b.lastInspection;
      if (typeof li !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(li)) {
        fields.lastInspection = 'must be a date in YYYY-MM-DD format';
      } else if (Number.isNaN(new Date(li).getTime())) {
        fields.lastInspection = 'must be a real calendar date';
      }
    }
    // Police station name — free text but bounded so it fits in the
    // dashboard subheader and the report letterhead.  3–80 chars, trimmed.
    if (b.station !== undefined) {
      const s = String(b.station).trim();
      if (s.length < 3 || s.length > 80) {
        fields.station = 'station name must be 3–80 characters';
      }
    }
    if (Object.keys(fields).length > 0) {
      return res.status(400).json({ error: 'validation failed', fields });
    }

    // ---- Persist ----
    const result = await mutate(d => {
      const c = d.alertConfig;
      const m = d.meta;
      const changes = [];
      for (const k of dayKeys) {
        if (b[k] !== undefined && c[k] !== b[k]) {
          changes.push(`${k}: ${c[k]} → ${b[k]}`);
          c[k] = b[k];
        }
      }
      if (b.lastInspection !== undefined && c.lastInspection !== b.lastInspection) {
        changes.push(`lastInspection: ${c.lastInspection} → ${b.lastInspection}`);
        c.lastInspection = b.lastInspection;
      }
      if (b.station !== undefined) {
        const newStation = String(b.station).trim();
        if (m.station !== newStation) {
          changes.push(`station: ${m.station} → ${newStation}`);
          m.station = newStation;
        }
      }
      return { config: c, changes };
    });

    // ---- Re-scan alerts but never let a scan failure poison the PATCH response ----
    try { scanAlerts(); }
    catch (e) { console.error('[alerts] scanAlerts failed (config saved, scan skipped):', e.message); }

    await auditMm(req, 'alerts.config', 'thresholds', result.changes.length ? result.changes.join('; ') : 'no changes');
    res.json(result.config);
  } catch (e) { next(e); }
});

// =================== API: Inspection register ===================

// GET /api/inspections  -> all inspection reports (latest first).
app.get('/api/inspections', async (req, res, next) => {
  try {
    const rows = await getInspections();
    const { isDevAdmin, station } = reqOwnerScope(req);
    const filtered = rows.filter((r) => {
      const owner = String(r.owner_station || r.ownerStation || '').trim();
      if (isDevAdmin) return owner === 'DEV-SANDBOX' || owner === '';
      if (owner === 'DEV-SANDBOX') return false;
      if (!station) return owner === '';
      return owner.toLowerCase() === station.toLowerCase();
    });
    res.json(filtered);
  } catch (e) { next(e); }
});

// GET /api/inspections/:id  -> a single report (or 404).
app.get('/api/inspections/:id', async (req, res, next) => {
  try {
    const id = decodeURIComponent(req.params.id).trim();
    const rec = await getInspection(id);
    if (!rec) { res.status(404).json({ error: 'not found' }); return; }
    res.json(rec);
  } catch (e) { next(e); }
});

// GET /api/inspections/meta/next-id  -> next sequential inspection id +
// the previous inspection date (for the read-only "last record" link).
app.get('/api/inspections/meta/next-id', async (_req, res, next) => {
  try {
    const [nextId, prevDate] = await Promise.all([nextInspectionId(), getLastInspectionDate()]);
    res.json({ nextInspectionId: nextId, previousInspectionDate: prevDate || null });
  } catch (e) { next(e); }
});

// POST|PUT /api/inspections  { inspectionId?, ... , report, status, signatureUrl? }
//   create OR update a single inspection report.  If inspectionId is
//   omitted, a fresh sequential id is minted server-side.  `status` is the
//   authoritative overall_status (auto-calculated client-side or manual).
app.post('/api/inspections', async (req, res, next) => {
  try {
    const body = req.body || {};
    // Mint a fresh sequential id when none is supplied (client "new" flow).
    const inspectionId = body.inspectionId ? String(body.inspectionId).trim() : await nextInspectionId();
    const rec = sanitizeInspection({ ...body, inspectionId });
    if (!rec) {
      const e = new Error('inspection_date, inspection_time, inspecting_officer_name and police_station are required');
      e.status = 400; throw e;
    }
    const saved = await upsertInspection(rec);
    await auditMm(req, 'inspection.create', saved.inspectionId,
      `Inspection ${saved.inspectionId} — ${saved.overallStatus} (officer: ${saved.inspectingOfficerName})`);
    res.status(201).json(saved);
  } catch (e) { next(e); }
});

app.patch('/api/inspections', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.inspectionId) { const e = new Error('inspectionId is required to update'); e.status = 400; throw e; }
    const rec = sanitizeInspection(body);
    if (!rec) { const e = new Error('inspection_date, inspection_time, inspecting_officer_name and police_station are required'); e.status = 400; throw e; }
    const saved = await upsertInspection(rec);
    await auditMm(req, 'inspection.update', saved.inspectionId, `Inspection updated — ${saved.overallStatus}`);
    res.json(saved);
  } catch (e) { next(e); }
});

// DELETE /api/inspections/:id  -> remove a report (admin/MM correction).
app.delete('/api/inspections/:id', async (req, res, next) => {
  try {
    const id = decodeURIComponent(req.params.id).trim();
    const existing = await getInspection(id);
    if (!existing) { res.status(404).json({ error: 'not found' }); return; }
    await deleteInspection(id);
    await auditMm(req, 'inspection.delete', id, `Inspection ${id} deleted`);
    res.json({ id, deleted: true });
  } catch (e) { next(e); }
});

// Build a clean, snake_cased inspection record from the loose request body.
// Returns null if any required field is missing.  isNew tells the caller
// whether to mint a fresh id.
function sanitizeInspection(b) {
  const inspectionDate = String(b.inspectionDate || '').trim();
  const inspectionTime = String(b.inspectionTime || '').trim();
  const inspectingOfficerName = String(b.inspectingOfficerName || '').trim();
  const policeStation = String(b.policeStation || '').trim();
  if (!inspectionDate || !inspectionTime || !inspectingOfficerName || !policeStation) return null;
  return {
    inspectionId: b.inspectionId ? String(b.inspectionId).trim() : null,
    inspectionDate,
    inspectionTime,
    policeStation,
    inspectingOfficerName,
    inspectingOfficerRank: String(b.inspectingOfficerRank || '').trim(),
    malkhanaInchargeName: String(b.malkhanaInchargeName || '').trim(),
    previousInspectionDate: b.previousInspectionDate || null,
    status: String(b.status || 'Needs Follow-up').trim(),
    report: b.report && typeof b.report === 'object' ? b.report : {},
    signatureUrl: b.signatureUrl || null,
    isNew: !b.inspectionId,
  };
}

// =================== API: Reports (Excel + PDF) ===================
// One source of truth for filtering the case list — used by the JSON list
// endpoint, the xlsx export, and the PDF export, so the "respect currently
// applied filters" requirement is enforced server-side.
//
// Filters accepted via query string (all optional):
//   section = "A" | "B" | … | "AA" | "all"        (default: all)
//   status  = "Seized" | "In Malkhana" | … | "all" (default: all)
//   excludeDisposed = "1"                         (default: false)
//   from    = "YYYY-MM-DD"   (seizedOn lower bound, inclusive)
//   to      = "YYYY-MM-DD"   (seizedOn upper bound, inclusive)
//   q       = "search"       (substring match on FIR/DD, item, officer, …)
function parseCaseFilters(query) {
  const section = String(query.section || 'all').toUpperCase();
  const status  = String(query.status  || 'all');
  const excludeDisposed = String(query.excludeDisposed || '') === '1';
  const from = String(query.from || '').trim();
  const to   = String(query.to   || '').trim();
  const q    = String(query.q    || '').trim().toLowerCase();
  // Ordered list of item ids to export EXACTLY (in this order).  When
  // present, the export mirrors the rows currently visible on screen
  // (after search / column filters / sort), overriding section/status/etc.
  const rawIds = String(query.ids || '').trim();
  const ids = rawIds ? rawIds.split(',').map(s => s.trim()).filter(Boolean) : null;
  return { section, status, excludeDisposed, from, to, q, ids };
}

function applyCaseFilters(filters) {
  const db = getDb();
  // When an explicit ordered id list is supplied (export "what's on screen"),
  // return exactly those cases, in that order, ignoring other filters.
  if (filters.ids && filters.ids.length) {
    const byId = new Map(allCases().map(c => [c.id, c]));
    return filters.ids.map(id => byId.get(id)).filter(Boolean);
  }
  let rows = allCases();
  if (filters.section && filters.section !== 'ALL') {
    rows = rows.filter(c => (c.sectionLetter || c.section?.replace('PART ', '')) === filters.section);
  }
  if (filters.status && filters.status !== 'all') {
    rows = rows.filter(c => c.status === filters.status);
  }
  if (filters.excludeDisposed) {
    rows = rows.filter(c => c.status !== 'Disposed');
  }
  if (filters.from) {
    rows = rows.filter(c => String(c.createdAt || '').slice(0,10) >= filters.from);
  }
  if (filters.to) {
    rows = rows.filter(c => String(c.createdAt || '').slice(0,10) <= filters.to);
  }
  if (filters.q) {
    const f = filters.q;
    rows = rows.filter(c =>
      c.id.toLowerCase().includes(f) ||
      c.itemType.toLowerCase().includes(f) ||
      c.itemSub.toLowerCase().includes(f) ||
      c.seizingOfficer.toLowerCase().includes(f) ||
      (c.sectionName || '').toLowerCase().includes(f) ||
      c.status.toLowerCase().includes(f) ||
      (c.itemId || '').toLowerCase().includes(f)
    );
  }
  return rows;
}

// Last-movement date per case: used in the "Last Movement Date" column of
// the report.  Falls back to the case's createdAt / seizedOn for items
// that have no movement log yet.
function lastMovementDate(caseId, fallback) {
  const ms = getMovements(caseId);
  if (!ms.length) return fallback || '';
  return ms[ms.length - 1].timestamp.slice(0, 10);
}

// Canonical column shape used by both xlsx and PDF outputs.
// Column order & labels MIRROR the on-screen Case Property Register table
// (S.No., FIR/DD No., FIR Date, Section U/S, Category of Item, Location,
// Received By, Last Movement Date, Status).  "Action" is UI-only (buttons)
// and is intentionally excluded from the export.
const REPORT_COLUMNS = [
  { key: 'sno',         label: 'S.No.' },
  { key: 'id',          label: 'FIR / DD No.' },
  { key: 'firDate',     label: 'FIR Date' },
  { key: 'usSection',   label: 'Section (U/S legal section)' },
  { key: 'category',    label: 'Category of Item' },
  { key: 'location',    label: 'Location' },
  { key: 'receivedBy',  label: 'Received By (Malkhana Moharrir)' },
  { key: 'lastMovement',label: 'Last Movement Date' },
  { key: 'status',      label: 'Status' },
];

// Mirror of the client's usSectionText(): "BNS 101 — Murder · BNS 22 — …".
function usSectionText(c) {
  if (Array.isArray(c.legalSections) && c.legalSections.length) {
    return c.legalSections
      .map((s, i) => {
        const title = Array.isArray(c.legalSectionsTitles) && c.legalSectionsTitles[i] ? ' — ' + c.legalSectionsTitles[i] : '';
        const str = String(s).trim();
        const hasPrefix = /^[a-zA-Z]/.test(str);
        return hasPrefix ? `${str}${title}` : `BNS ${str}${title}`;
      })
      .join(' · ');
  }
  if (c.legalSection) {
    const title = c.legalSectionTitle ? ' — ' + c.legalSectionTitle : '';
    const str = String(c.legalSection).trim();
    const hasPrefix = /^[a-zA-Z]/.test(str);
    return hasPrefix ? `${str}${title}` : `BNS ${str}${title}`;
  }
  return '';
}

function toReportRow(c, idx) {
  const letter = c.sectionLetter || c.section?.replace('PART ', '') || '';
  return {
    sno:          String(idx + 1),
    id:           c.id,
    firDate:      c.firDate || '',
    usSection:    usSectionText(c),
    category:     c.itemType || '',
    location:     letter ? `${letter} — ${c.sectionName || ''}`.trim() : (c.sectionName || ''),
    receivedBy:   c.receivedBy || '',
    lastMovement: lastMovementDate(c.id, c.createdAt?.slice(0, 10) || ''),
    status:       c.status || '',
  };
}

function reportFileName(stem, ext, filters) {
  const today = new Date().toISOString().slice(0, 10);
  const bits = [stem, today];
  if (filters.section && filters.section !== 'ALL') bits.push(`part-${filters.section}`);
  if (filters.status  && filters.status  !== 'all') bits.push(filters.status.toLowerCase().replace(/\s+/g, '-'));
  if (filters.from) bits.push(`from-${filters.from}`);
  if (filters.to)   bits.push(`to-${filters.to}`);
  return bits.join('-') + '.' + ext;
}

// CSV-style stream of report rows.  Used by both ExcelJS (as in-memory
// rows) and pdfkit (rendered into a table).
function buildReportRows(filters) {
  return applyCaseFilters(filters).map(toReportRow);
}

// ---------------- HTML (viewable / interactive) ----------------
// The PDF endpoint renders every row onto a SINGLE page and auto-compresses
// the row height + font (down to ~5pt with ellipsis) to force it to fit,
// which is why long Section/Status values truncate and columns become
// unreadable on dense registers.  HTML is the fix: a self-contained,
// fully-scrollable page with the full text, sortable columns, a live
// search box, red-outlined Section + Status cells (matching the printed
// register), and a Print / Save-as-PDF button.  No data is ever clipped.
const HTML_RED_COLUMNS = new Set(['usSection', 'status']); // mirror the PDF's red boxes

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function buildHtmlReport({ rows, columns, station, officer, generatedAt, filters }) {
  const today = new Date().toISOString().slice(0, 10);
  const filename = reportFileName('case-property', 'html', filters);

  const headCells = columns.map(c =>
    `<th data-key="${c.key}"${HTML_RED_COLUMNS.has(c.key) ? ' class="red-col"' : ''}>${escapeHtml(c.label)}<span class="sortcaret"></span></th>`
  ).join('');

  // Pre-compute red-column flag per column index so each body cell matches.
  const redIdx = new Set(columns.map((c, i) => HTML_RED_COLUMNS.has(c.key) ? i : -1).filter(i => i >= 0));

  const bodyRows = rows.map((r, ri) => {
    const cells = columns.map((c, ci) =>
      `<td class="${redIdx.has(ci) ? 'red-col' : ''}">${escapeHtml(r[c.key])}</td>`
    ).join('');
    return `<tr class="${ri % 2 ? 'odd' : 'even'}">${cells}</tr>`;
  }).join('');

  const metaBits = [`Generated by ${escapeHtml(officer)} · ${generatedAt} · ${rows.length} item(s)`];
  if (filters.section && filters.section !== 'ALL') metaBits.push(`Part ${escapeHtml(String(filters.section))}`);
  if (filters.status && filters.status !== 'all') metaBits.push(escapeHtml(String(filters.status)));
  const metaLine = metaBits.join(' · ');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(station)} — Case Property Register</title>
<style>
  :root{
    --navy:#14243D; --cream:#F0EBDD; --line:#C9BFA0; --ink:#2B2B28;
    --grey:#5C5A4E; --red:#C0392B; --even:#FFFFFF; --odd:#F6F1E6;
  }
  *{ box-sizing:border-box; }
  body{ margin:0; font-family:"Segoe UI",Roboto,Helvetica,Arial,sans-serif; color:var(--ink); background:#f4f2ec; }
  header{
    position:sticky; top:0; z-index:5; background:#fff;
    border-bottom:1px solid var(--line);
    padding:14px 24px 10px; box-shadow:0 1px 4px rgba(0,0,0,.06);
  }
  .station{ font-size:22px; font-weight:700; color:var(--navy); text-align:center; letter-spacing:.3px; }
  .doctitle{ font-size:13px; font-weight:600; color:var(--navy); text-align:center; }
  .meta{ font-size:11px; color:var(--grey); text-align:center; margin-top:2px; }
  .toolbar{ display:flex; gap:10px; align-items:center; margin-top:10px; flex-wrap:wrap; }
  .toolbar input[type=search]{
    flex:1 1 260px; min-width:200px; padding:7px 10px; border:1px solid var(--line);
    border-radius:6px; font-size:13px;
  }
  .toolbar .spacer{ flex:1; }
  .btn{
    cursor:pointer; border:1px solid transparent; border-radius:6px; padding:7px 12px;
    font-size:13px; font-weight:600; color:#fff;
  }
  .btn-print{ background:var(--navy); }
  .btn-html{ background:#2f6fb0; }
  .btn-excel{ background:#1f7a3d; }
  .btn-pdf{ background:var(--red); }
  .btn:active{ transform:translateY(1px); }
  .count{ font-size:12px; color:var(--grey); margin-left:6px; }
  .tablewrap{ padding:14px 24px 40px; overflow-x:auto; }
  table{ border-collapse:collapse; width:100%; min-width:980px; font-size:12.5px; background:#fff;
    box-shadow:0 1px 3px rgba(0,0,0,.08); }
  thead th{
    position:sticky; top:118px; z-index:3; background:var(--navy); color:#FAF7EE;
    text-align:left; font-weight:700; padding:9px 10px; white-space:nowrap; cursor:pointer;
    border-right:1px solid #2c3e5e; user-select:none;
  }
  thead th .sortcaret{ font-size:10px; opacity:.7; margin-left:4px; }
  tbody td{ padding:8px 10px; border:1px solid var(--line); vertical-align:top; line-height:1.35; }
  tbody tr.even td{ background:var(--even); }
  tbody tr.odd  td{ background:var(--odd); }
  tbody tr:hover td{ background:#fff6df; }
  /* Red-outlined columns (Section + Status) — mirrors the printed register. */
  th.red-col, td.red-col{ box-shadow:inset 0 0 0 1.5px var(--red); }
  td.red-col{ font-weight:600; color:#7a241b; }
  .empty{ text-align:center; color:var(--grey); padding:30px; font-style:italic; }
  /* Print: clean, one row per page-ish, no toolbar. */
  @media print{
    body{ background:#fff; }
    header{ position:static; box-shadow:none; }
    .toolbar{ display:none; }
    thead th{ position:static; }
    .tablewrap{ padding:0; }
    table{ box-shadow:none; }
    tbody tr{ page-break-inside:avoid; }
    a.btn{ display:none; }
  }
</style>
</head>
<body>
<header>
  <div class="station">${escapeHtml(station)}</div>
  <div class="doctitle">Case Property Register</div>
  <div class="meta">${metaLine}</div>
  <div class="toolbar">
    <input type="search" id="q" placeholder="Search any column…" aria-label="Search the register" />
    <span class="count" id="count"></span>
    <span class="spacer"></span>
    <button class="btn btn-print" onclick="window.print()" title="Print or Save as PDF">🖨 Print / Save PDF</button>
    <a class="btn btn-excel" href="?format=xlsx">⬇ Excel</a>
    <a class="btn btn-pdf" href="?format=pdf">⬇ PDF</a>
  </div>
</header>
<main class="tablewrap">
  <table id="register">
    <thead><tr>${headCells}</tr></thead>
    <tbody>${bodyRows || `<tr><td class="empty" colspan="${columns.length}">No cases match the applied filters.</td></tr>`}</tbody>
  </table>
</main>
<script>
  (function(){
    var table=document.getElementById('register');
    var tbody=table.tBodies[0];
    var q=document.getElementById('q');
    var count=document.getElementById('count');
    var allRows=Array.prototype.slice.call(tbody.rows);
    var headers=table.tHead.rows[0].cells;
    var sortDir={};
    function render(){
      var term=q.value.trim().toLowerCase();
      var vis=allRows.filter(function(r){
        if(!term) return true;
        return Array.prototype.some.call(r.cells,function(c){ return c.textContent.toLowerCase().indexOf(term)>-1; });
      });
      allRows.forEach(function(r){ r.style.display='none'; });
      vis.forEach(function(r){ r.style.display=''; });
      count.textContent=vis.length+' of '+allRows.length+' shown';
    }
    q.addEventListener('input', render);
    Array.prototype.forEach.call(headers,function(th,i){
      th.addEventListener('click',function(){
        sortDir[i]=(sortDir[i]==='asc')?'desc':'asc';
        var dir=sortDir[i];
        var dirn=(dir==='asc')?1:-1;
        vis=allRows.slice().sort(function(a,b){
          var x=a.cells[i].textContent.trim().toLowerCase();
          var y=b.cells[i].textContent.trim().toLowerCase();
          return x<y?-1*dirn:x>y?1*dirn:0;
        });
        vis.forEach(function(r){ tbody.appendChild(r); });
        Array.prototype.forEach.call(headers,function(h){ h.querySelector('.sortcaret').textContent=''; });
        th.querySelector('.sortcaret').textContent=(dir==='asc'?'▲':'▼');
      });
    });
    render();
  })();
</script>
</body>
</html>`;
}

// ---------------- Excel (.xlsx) ----------------
app.get('/api/reports/case-property', async (req, res, next) => {
  try {
    const filters = parseCaseFilters(req.query);
    const format  = String(req.query.format || 'xlsx').toLowerCase();

    const rows = buildReportRows(filters);
    const db = getDb();
    const officer = req.mm?.name || db.officer?.name || 'Malkhana Moharrir';
    const station = db.meta.station;
    const generatedAt = new Date().toLocaleString('en-IN', {
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true,
    });

    if (format === 'json') {
      // Useful for debugging / future integrations.  Not a download.
      return res.json({ rows, columns: REPORT_COLUMNS, station, officer, generatedAt, filters });
    }

    if (format === 'html') {
      // Viewable, interactive, self-contained register page.  Full text
      // (nothing clipped like the squashed PDF), sortable columns, live
      // search, red-outlined Section + Status cells, and a Print/Save-PDF
      // button.  See buildHtmlReport() above.
      const html = buildHtmlReport({ rows, columns: REPORT_COLUMNS, station, officer, generatedAt, filters });
      const filename = reportFileName('case-property', 'html', filters);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      res.status(200).send(html);
      auditMm(req, 'report.export', 'case-property', `Exported html: ${rows.length} row(s), filters=${JSON.stringify(filters)}`)
        .catch(e => console.error('[html] audit failed (non-fatal):', e && e.message));
      return;
    }

    if (format === 'xlsx') {
      const ExcelJS = (await import('exceljs')).default;
      const wb = new ExcelJS.Workbook();
      wb.creator = officer;
      wb.created = new Date();
      const ws = wb.addWorksheet('Case Property Register', {
        pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
        headerFooter: {
          oddHeader: `&L&"-,Bold"${station}&C&"-,Bold"Case Property Register&R&"-,Italic"Generated by ${officer} on ${generatedAt}`,
          oddFooter: '&LPage &P of &N&R&"-,Italic"e-Malkhana',
        },
      });
      // Top title block
      ws.mergeCells(1, 1, 1, REPORT_COLUMNS.length);
      const title = ws.getCell('A1');
      title.value = `${station} — Case Property Register`;
      title.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FF14243D' } };
      title.alignment = { vertical: 'middle', horizontal: 'center' };
      ws.getRow(1).height = 24;
      ws.mergeCells(2, 1, 2, REPORT_COLUMNS.length);
      const meta = ws.getCell('A2');
      meta.value = `Generated by ${officer} on ${generatedAt} · ${rows.length} item(s)${filters.section && filters.section !== 'ALL' ? ` · Part ${filters.section}` : ''}${filters.status && filters.status !== 'all' ? ` · ${filters.status}` : ''}`;
      meta.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF5C5A4E' } };
      meta.alignment = { vertical: 'middle', horizontal: 'center' };
      ws.getRow(2).height = 18;

      // Header row
      const headerRow = ws.getRow(4);
      headerRow.values = REPORT_COLUMNS.map(c => c.label);
      headerRow.font = { bold: true, color: { argb: 'FFFAF7EE' } };
      headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF14243D' } };
      headerRow.alignment = { vertical: 'middle', horizontal: 'left' };
      headerRow.height = 20;

      // Data rows
      rows.forEach((r, i) => {
        const row = ws.getRow(5 + i);
        row.values = REPORT_COLUMNS.map(c => r[c.key]);
        row.font = { name: 'Calibri', size: 10 };
        if (i % 2 === 1) {
          row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0EBDD' } };
        }
      });

      // Column widths (approximate; ExcelJS uses character widths) — one
      // per REPORT_COLUMNS entry, in the same order.
      const widths = [8, 20, 12, 36, 40, 22, 22, 16, 16];
      widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });

      // Borders on the table region
      const lastRow = 4 + rows.length;
      for (let r = 4; r <= lastRow; r++) {
        for (let c = 1; c <= REPORT_COLUMNS.length; c++) {
          const cell = ws.getCell(r, c);
          cell.border = {
            top:    { style: 'hair', color: { argb: 'FFC9BFA0' } },
            bottom: { style: 'hair', color: { argb: 'FFC9BFA0' } },
            left:   { style: 'hair', color: { argb: 'FFC9BFA0' } },
            right:  { style: 'hair', color: { argb: 'FFC9BFA0' } },
          };
        }
      }

      const filename = reportFileName('case-property', 'xlsx', filters);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      try {
        await wb.xlsx.write(res);
      } catch (e) { console.error('[xlsx] write failed:', e && (e.stack || e.message)); throw e; }
      res.end();
      // Audit AFTER res.end() so a slow audit doesn't block the download.
      // (We don't await — fire-and-forget is fine for an audit row.)
      auditMm(req, 'report.export', 'case-property', `Exported xlsx: ${rows.length} row(s), filters=${JSON.stringify(filters)}`)
        .catch(e => console.error('[xlsx] audit failed (non-fatal):', e && e.message));
      return;
    }

    if (format === 'pdf') {
      const PDFDocument = (await import('pdfkit')).default;
      const doc = new PDFDocument({
        size: 'A4',
        layout: 'landscape',
        margins: { top: 110, bottom: 0, left: 36, right: 36 },
        info: { Title: 'Case Property Register', Author: officer, Subject: 'e-Malkhana export' },
      });
      const filename = reportFileName('case-property', 'pdf', filters);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      doc.on('error', e => console.error('[pdf] doc error:', e && (e.stack || e.message)));
      try {
        doc.pipe(res);
      } catch (e) { console.error('[pdf] pipe failed:', e && (e.stack || e.message)); throw e; }

      // Letterhead + footer (drawn manually on every page; the pageAdded
      // event in older pdfkit builds can recurse on certain text() calls,
      // so we just call the drawing helpers explicitly before each table).
      function drawHeader() {
        doc.save();
        doc.lineWidth(0.5).strokeColor('#14243D').moveTo(36, 80).lineTo(doc.page.width - 36, 80).stroke();
        doc.fillColor('#14243D').font('Helvetica-Bold').fontSize(14)
           .text(station, 36, 40, { width: doc.page.width - 72, align: 'center' });
        doc.font('Helvetica').fontSize(10).fillColor('#5C5A4E')
           .text('Case Property Register', 36, 58, { width: doc.page.width - 72, align: 'center' });
        doc.fontSize(8).fillColor('#5C5A4E')
           .text(`Generated by ${officer} · ${generatedAt} · ${rows.length} item(s)${filters.section && filters.section !== 'ALL' ? ` · Part ${filters.section}` : ''}${filters.status && filters.status !== 'all' ? ` · ${filters.status}` : ''}`,
                 36, 70, { width: doc.page.width - 72, align: 'center' });
        doc.restore();
      }
      // Prepared-by / Prepared-on / signature block, pinned to the bottom
      // of the single page (replaces the old "Page N" footer).  The officer
      // signs here — there is no electronic signature, just a signature line.
      function drawPreparedBy() {
        const blockH = 72;
        const y = doc.page.height - blockH;
        doc.save();
        doc.lineWidth(0.5).strokeColor('#C9BFA0').moveTo(36, y).lineTo(doc.page.width - 36, y).stroke();
        doc.font('Helvetica').fontSize(9).fillColor('#2B2B28');
        doc.text(`Prepared by: ${officer}`, 36, y + 10, { width: 260 });
        doc.text(`Prepared on: ${generatedAt}`, 36, y + 26, { width: 260 });
        // signature line (right side)
        const sx = doc.page.width - 250;
        doc.lineWidth(0.4).strokeColor('#2B2B28')
           .moveTo(sx, y + 30).lineTo(doc.page.width - 36, y + 30).stroke();
        doc.font('Helvetica-Oblique').fontSize(8).fillColor('#5C5A4E')
           .text('Signature of Malkhana Moharrir', sx, y + 34, { width: doc.page.width - 36 - sx });
        doc.restore();
      }
      // Single-page layout: letterhead at top, ONE table header, all rows
      // beneath, and a "Prepared by / Prepared on / Signature" block pinned
      // to the bottom.  No pagination — if there are many rows the row
      // height auto-compresses so everything still fits on one page.
      drawHeader();

      // Column widths (proportional).  Total = page width minus margins.
      const colWidths = REPORT_COLUMNS.map((_, i) => {
        const widths = [40, 95, 55, 150, 160, 95, 95, 60, 55];
        return widths[i] || 60;
      });
      const colTotal = colWidths.reduce((a, b) => a + b, 0);
      const pageWidth = doc.page.width - 72;
      const scale = pageWidth / colTotal;
      const w = colWidths.map(x => x * scale);

      // Reserve space for the prepared-by block, then share the rest among
      // the rows (capped at 18pt; never overflows the single page).
      const topY = 100;
      const signBlockH = 72;
      const usableH = doc.page.height - topY - signBlockH;
      const headerH = 18;
      const rowH = rows.length > 0
        ? Math.min(18, (usableH - headerH) / rows.length)
        : 18;
      const rowFont = Math.min(7.5, Math.max(5, rowH - 2));

      function drawTableHeader(y) {
        let x = 36;
        doc.save();
        doc.rect(36, y, pageWidth, headerH).fillAndStroke('#14243D', '#14243D');
        doc.fillColor('#FAF7EE').font('Helvetica-Bold').fontSize(Math.min(8, Math.max(5, headerH - 3)));
        REPORT_COLUMNS.forEach((c, i) => {
          doc.text(c.label, x + 4, y + 5, { width: w[i] - 6, align: 'left' });
          x += w[i];
        });
        doc.restore();
        return y + headerH;
      }

      function drawRow(r, y) {
        let x = 36;
        doc.save();
        doc.rect(36, y, pageWidth, rowH).fillAndStroke('#FAF7EE', '#C9BFA0');
        doc.fillColor('#2B2B28').font('Helvetica').fontSize(rowFont);
        const values = REPORT_COLUMNS.map(c => String(r[c.key] ?? ''));
        values.forEach((v, i) => {
          doc.text(v, x + 4, y + 3, { width: w[i] - 6, align: 'left', ellipsis: true });
          x += w[i];
        });
        doc.restore();
        return y + rowH;
      }

      let y = topY;
      y = drawTableHeader(y);
      if (rows.length === 0) {
        doc.font('Helvetica-Oblique').fontSize(10).fillColor('#5C5A4E')
           .text('No cases match the applied filters.', 36, y + 8);
      } else {
        for (const r of rows) {
          y = drawRow(r, y);
        }
      }

      // Prepared-by / prepared-on / signature block on the same page.
      drawPreparedBy();
      try { doc.end(); }
      catch (e) { console.error('[pdf] end failed:', e && (e.stack || e.message)); throw e; }
      auditMm(req, 'report.export', 'case-property', `Exported pdf: ${rows.length} row(s), filters=${JSON.stringify(filters)}`)
        .catch(e => console.error('[pdf] audit failed (non-fatal):', e && e.message));
      return;
    }

    res.status(400).json({ error: 'unsupported format', expected: ['xlsx', 'pdf', 'json'] });
  } catch (e) { next(e); }
});

// ---------------- Malkhana Register (official printed register) ----------------
// GET /api/reports/malkhana-register?section=all|<letter>&format=pdf
// Each page: station letterhead, table (Sl. No., FIR/DD, item, seizure date,
// section, status, blank Remarks), and MM + SHO signature lines at the bottom.
app.get('/api/reports/malkhana-register', async (req, res, next) => {
  try {
    const db = getDb();
    const sectionFilter = String(req.query.section || 'all').toUpperCase();
    const format  = String(req.query.format || 'pdf').toLowerCase();
    if (format !== 'pdf') {
      return res.status(400).json({ error: 'unsupported format', expected: ['pdf'] });
    }
    const officer = req.mm?.name || db.officer?.name || 'Malkhana Moharrir';
    const station = db.meta.station;
    const generatedAt = new Date().toLocaleString('en-IN', {
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true,
    });

    let rows = allCases();
    if (sectionFilter && sectionFilter !== 'ALL') {
      rows = rows.filter(c => (c.sectionLetter || c.section?.replace('PART ', '')) === sectionFilter);
    }
    // Order: section letter, then FIR number ascending (numeric within FIR/DD)
    rows.sort((a, b) => {
      const la = a.sectionLetter || a.section?.replace('PART ', '') || '';
      const lb = b.sectionLetter || b.section?.replace('PART ', '') || '';
      if (la !== lb) return la.localeCompare(lb);
      // numeric part of id ascending
      const na = parseInt((a.id.match(/\d+/) || ['0'])[0], 10);
      const nb = parseInt((b.id.match(/\d+/) || ['0'])[0], 10);
      return na - nb;
    });

    const PDFDocument = (await import('pdfkit')).default;
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'portrait',
      margins: { top: 120, bottom: 120, left: 36, right: 36 },
      info: { Title: 'Malkhana Register', Author: officer, Subject: 'e-Malkhana official register' },
    });
    const filename = (sectionFilter && sectionFilter !== 'ALL'
        ? `malkhana-register-part-${sectionFilter}`
        : 'malkhana-register') + '.pdf';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    doc.on('error', e => console.error('[reg] doc error:', e && (e.stack || e.message)));
    try { doc.pipe(res); }
    catch (e) { console.error('[reg] pipe failed:', e && (e.stack || e.message)); throw e; }

    const pageW = doc.page.width - 72;
    const pageH = doc.page.height;

    function drawPageHeader() {
      doc.save();
      // Decorative double line
      doc.lineWidth(1).strokeColor('#14243D').moveTo(36, 70).lineTo(doc.page.width - 36, 70).stroke();
      doc.lineWidth(0.4).moveTo(36, 73).lineTo(doc.page.width - 36, 73).stroke();
      doc.fillColor('#14243D').font('Helvetica-Bold').fontSize(15)
         .text(station, 36, 36, { width: pageW, align: 'center' });
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#2B2B28')
         .text('MALKHANA REGISTER', 36, 56, { width: pageW, align: 'center' });
      const sub = sectionFilter && sectionFilter !== 'ALL'
        ? `Part ${sectionFilter} only · ${rows.length} entries`
        : `All sections · ${rows.length} entries`;
      doc.font('Helvetica-Oblique').fontSize(9).fillColor('#5C5A4E')
         .text(sub, 36, 80, { width: pageW, align: 'center' });
      doc.font('Helvetica').fontSize(8).fillColor('#5C5A4E')
         .text(`Generated by ${officer} on ${generatedAt}`, 36, 92, { width: pageW, align: 'center' });
      doc.restore();
    }

    function drawSignatureBlock() {
      const y = pageH - 90;
      doc.save();
      doc.lineWidth(0.4).strokeColor('#2B2B28')
         .moveTo(36, y).lineTo(60, y).stroke();
      doc.moveTo(pageW / 2 - 24, y).lineTo(pageW / 2 + 24, y).stroke();
      doc.moveTo(doc.page.width - 60, y).lineTo(doc.page.width - 36, y).stroke();
      doc.font('Helvetica').fontSize(9).fillColor('#2B2B28')
         .text('Prepared by', 36, y + 4, { width: 100 });
      doc.text('Checked by', pageW / 2 - 50, y + 4, { width: 100, align: 'center' });
      doc.text('Station House Officer', doc.page.width - 200, y + 4, { width: 164, align: 'right' });
      doc.font('Helvetica-Oblique').fontSize(8).fillColor('#5C5A4E')
         .text('Malkhana Moharrir', 36, y + 16, { width: 100 });
      doc.text('(MM Signature)', pageW / 2 - 50, y + 16, { width: 100, align: 'center' });
      doc.text('(SHO Signature)', doc.page.width - 200, y + 16, { width: 164, align: 'right' });
      doc.font('Helvetica').fontSize(7).fillColor('#8C7A54')
         .text(`Page ${doc.pageNumber}  ·  e-Malkhana  ·  ${generatedAt}`,
               36, pageH - 30, { width: pageW, align: 'center' });
      doc.restore();
    }

    // 6 columns: Sl.No. | FIR/DD | Item Description | Section | Status | Remarks
    const headers = ['Sl. No.', 'FIR / DD No.', 'Item Description', 'Section', 'Status', 'Remarks'];
    const widths  = [28, 65, 235, 95, 75, 40];
    const sumW = widths.reduce((a, b) => a + b, 0);
    const scale = pageW / sumW;
    const w = widths.map(x => x * scale);
    const headerH = 22;
    const rowH = 22;

    function drawTableHeader(y) {
      let x = 36;
      doc.save();
      doc.rect(36, y, pageW, headerH).fillAndStroke('#14243D', '#14243D');
      doc.fillColor('#FAF7EE').font('Helvetica-Bold').fontSize(9);
      headers.forEach((h, i) => {
        doc.text(h, x + 4, y + 6, { width: w[i] - 6, align: 'left' });
        x += w[i];
      });
      doc.restore();
      return y + headerH;
    }

    function drawRow(sl, c, y) {
      let x = 36;
      doc.save();
      doc.rect(36, y, pageW, rowH).fillAndStroke('#FAF7EE', '#C9BFA0');
      doc.fillColor('#2B2B28').font('Helvetica').fontSize(8);
      const values = [
        String(sl),
        c.id,
        c.itemSub ? `${c.itemType} — ${c.itemSub}` : c.itemType,
        `Part ${c.sectionLetter || c.section?.replace('PART ', '')} · ${c.sectionName}`,
        c.status,
        '',   // blank Remarks
      ];
      values.forEach((v, i) => {
        doc.text(v, x + 4, y + 6, { width: w[i] - 6, align: 'left', height: rowH - 8, ellipsis: true });
        x += w[i];
      });
      doc.restore();
      return y + rowH;
    }

    // First page: draw header + signature block.  Subsequent pages: call
    // them again after doc.addPage().  We avoid the pageAdded event here
    // for the same reason as the case-property PDF.
    drawPageHeader();
    drawSignatureBlock();

    let y = 130;
    y = drawTableHeader(y);

    if (rows.length === 0) {
      doc.font('Helvetica-Oblique').fontSize(10).fillColor('#5C5A4E')
         .text('No cases match this section filter.', 36, y + 16, { width: pageW, align: 'center' });
    } else {
      let sl = 1;
      for (const c of rows) {
        if (y + rowH > pageH - 130) {
          doc.addPage();
          drawPageHeader();
          drawSignatureBlock();
          y = 130;
          y = drawTableHeader(y);
        }
        y = drawRow(sl++, c, y);
      }
    }
    try { doc.end(); }
    catch (e) { console.error('[reg] end failed:', e && (e.stack || e.message)); throw e; }
    auditMm(req, 'report.export', 'malkhana-register', `Exported pdf: ${rows.length} row(s), section=${sectionFilter}`)
      .catch(e => console.error('[reg] audit failed (non-fatal):', e && e.message));
  } catch (e) { next(e); }
});

// =================== API: Daily Submissions (lock / finalize) ===================
// e-Malkhana is a single-station Malkhana register scoped by DATE.  The
// court portal's "Daily Submissions: lock/finalize per court/district" maps
// here to a per-DAY ledger.  Once a day is `finalized`, case-property
// edits for that receipt date are blocked (see the POST /api/case-property
// guard).  A dev can `force` finalize to bypass the gating requirement.

// GET /api/submissions?limit=N — recent ledger entries, newest date first.
app.get('/api/submissions', async (req, res, next) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit ?? '60'), 10) || 60, 200);
    const rows = await getSubmissions(limit);
    res.json({ ok: true, submissions: rows });
  } catch (e) { next(e); }
});

// GET /api/submissions/:date — single day's state (date = YYYY-MM-DD).
app.get('/api/submissions/:date', async (req, res, next) => {
  try {
    const date = String(req.params.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    const sub = await getSubmissionForDate(date);
    res.json({ ok: true, submission: sub });
  } catch (e) { next(e); }
});

// POST /api/submissions  { date, action: 'lock'|'finalize'|'reopen', note?, force? }
//   - lock:    mark the day ready-for-review (edits still allowed).
//   - finalize: sign off; edits blocked unless devOverride passed on the save.
//   - reopen:   clear the lock/finalize (admin only).
app.post('/api/submissions', async (req, res, next) => {
  try {
    const { date, action, note } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
      const e = new Error('date must be YYYY-MM-DD'); e.status = 400; throw e;
    }
    const act = String(action || '').toLowerCase();
    if (!['lock', 'finalize', 'reopen'].includes(act)) {
      const e = new Error('action must be one of: lock, finalize, reopen'); e.status = 400; throw e;
    }
    const by = req.mm?.id || 'anonymous';
    let status;
    if (act === 'reopen') status = 'open';
    else {
      // dev power: force-finalize bypasses any gating requirement.
      const force = !!req.body?.force;
      status = act === 'finalize' ? 'finalized' : 'locked';
      if (act === 'finalize' && !force) {
        // Normal finalize path.  (Gating checks, if any, go here.)
      }
    }
    const r = await upsertSubmission({ date: String(date), status, by, note: note || '' });
    await auditMm(req, 'submission.' + act, date, `Day ${date} → ${status}${act === 'finalize' && req.body?.force ? ' (forced)' : ''}`);
    res.json({ ok: true, ...r });
  } catch (e) { next(e); }
});

// DELETE /api/submissions/:id — remove a ledger entry (admin only).
app.delete('/api/submissions/:id', async (req, res, next) => {
  try {
    const id = parseInt(String(req.params.id || ''), 10);
    if (!Number.isInteger(id)) return res.status(400).json({ ok: false, error: 'invalid id' });
    const r = await deleteSubmission(id);
    await auditMm(req, 'submission.delete', String(id), `Removed ledger entry #${id}`);
    res.json({ ok: true, ...r });
  } catch (e) { next(e); }
});

// =================== API: Admin — Database Cleanup & Data Integrity ===================
// Maps the court portal's "Database Cleanup" + "Round Off Decimals" panels
// to e-Malkhana's REAL tables (single-station Malkhana register).
//
// Safety rules:
//   * Every mutating call requires `confirm: true` from the client.
//   * FULL_SYSTEM_WIPE only clears DATA tables — `users` and `kv` are
//     preserved on purpose so operators don't lock themselves out.
//   * Every action is written to the audit log.
//   * These are dev/operator tools; they run only on the operator context.

// Tables that can be cleared, grouped by the portal's cleanup vocabulary.
// `related` lets one button clear a parent + its child rows atomically.
const CLEANUP_TARGETS = {
  cases:            { tables: ['cases'],                                            label: 'Case Register (all FIR/DD entries)' },
  case_property:   { tables: ['case_property_fields', 'case_property'],         label: 'Case Property (articles + type fields)' },
  movements:        { tables: ['movements'],                                         label: 'Movement Logs' },
  inspections:      { tables: ['inspections'],                                       label: 'Inspection Reports' },
  fir_master:       { tables: ['fir_master'],                                         label: 'FIR / DD Master' },
  audit_log:        { tables: ['audit_log'],                                         label: 'Activity Log' },
  item_types:       { tables: ['item_type_fields', 'item_categories', 'item_types'], label: 'Item Types + Categories + Fields' },
  bns_sections:     { tables: ['bns_sections'],                                       label: 'BNS Sections corpus' },
  submissions:      { tables: ['submissions'],                                       label: 'Daily Submission ledger' },
};
// FULL_SYSTEM_WIPE = every data table EXCEPT users + kv (preserved deliberately).
const FULL_WIPE_TABLES = [
  'case_property_fields', 'case_property', 'movements', 'inspections', 'fir_master',
  'cases', 'audit_log', 'item_type_fields', 'item_categories', 'item_types',
  'bns_sections', 'submissions', 'sections',
];

// GET /api/admin/cleanup-targets — list clearable targets + live row counts.
app.get('/api/admin/cleanup-targets', async (_req, res, next) => {
  try {
    const targets = {};
    for (const [key, def] of Object.entries(CLEANUP_TARGETS)) {
      let total = 0;
      for (const t of def.tables) {
        try {
          const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "${t}"`);
          total += rows[0]?.n || 0;
        } catch { /* table may not exist yet on a fresh boot */ }
      }
      targets[key] = { label: def.label, tables: def.tables, rows: total };
    }
    let wipeRows = 0;
    for (const t of FULL_WIPE_TABLES) {
      try { const { rows } = await pool.query(`SELECT count(*)::int AS n FROM "${t}"`); wipeRows += rows[0]?.n || 0; } catch {}
    }
    res.json({ ok: true, targets, fullWipeTables: FULL_WIPE_TABLES, fullWipeRows: wipeRows });
  } catch (e) { next(e); }
});

// POST /api/admin/cleanup  { target: key|FULL_SYSTEM_WIPE, confirm: true }
app.post('/api/admin/cleanup', async (req, res, next) => {
  try {
    const { target, confirm } = req.body || {};
    if (confirm !== true) return res.status(400).json({ ok: false, error: 'confirm:true is required for a destructive cleanup.' });
    let tables = [];
    let label = '';
    if (target === 'FULL_SYSTEM_WIPE') { tables = [...FULL_WIPE_TABLES]; label = 'FULL SYSTEM WIPE'; }
    else if (CLEANUP_TARGETS[target]) { tables = [...CLEANUP_TARGETS[target].tables]; label = CLEANUP_TARGETS[target].label; }
    else return res.status(400).json({ ok: false, error: `unknown target: ${target}` });
    if (tables.length === 0) return res.status(400).json({ ok: false, error: 'no tables resolved' });
    let cleared = 0;
    for (const t of tables) {
      try { const { rows } = await pool.query(`DELETE FROM "${t}"`); cleared += rows[0]?.n ?? 0; } catch (e) { console.error('[cleanup]', t, e.message); }
    }
    await auditMm(req, 'admin.cleanup', label, `Cleared ${cleared} row(s) across: ${tables.join(', ')}`);
    res.json({ ok: true, target, label, tables, cleared });
  } catch (e) { next(e); }
});

// POST /api/admin/round-decimals — round numeric-looking values to integers.
// e-Malkhana stores most quantities as TEXT, so we round the TEXT cells
// that match a decimal pattern, plus real numeric columns. Idempotent.
app.post('/api/admin/round-decimals', async (req, res, next) => {
  try {
    const { confirm } = req.body || {};
    if (confirm !== true) return res.status(400).json({ ok: false, error: 'confirm:true is required.' });
    let touched = 0;
    // 1) case_property_fields.value : "3.5" -> "4", "2.1" -> "2"
    {
      const { rows } = await pool.query(
        `UPDATE case_property_fields
           SET value = (value::numeric(20,4) + 0.5)::int::text
           WHERE value ~ '^[0-9]+\\.[0-9]+$'
           RETURNING id`
      );
      touched += rows.length;
    }
    // 2) numeric-looking TEXT columns on case_property (quantity, weight, amount…)
    for (const col of ['quantity', 'seized_time']) {
      try {
        const { rows } = await pool.query(
          `UPDATE case_property SET "${col}" = (("${col}"::numeric(20,4) + 0.5)::int)::text
             WHERE "${col}" ~ '^[0-9]+\\.[0-9]+$' RETURNING item_id`
        );
        touched += rows.length;
      } catch {}
    }
    await auditMm(req, 'admin.round_decimals', 'all-data', `Rounded ${touched} decimal value(s) to nearest integer`);
    res.json({ ok: true, touched });
  } catch (e) { next(e); }
});

// --- Manual CI/CD Deployment (dual-mode: Webhook OR direct VM git pull + build + restart) ---
const DEPLOY_REPO_ROOT = resolve(__dirname, '..');
const DEPLOY_SCRIPT    = join(DEPLOY_REPO_ROOT, 'scripts', 'vm-deploy.sh');
const DEPLOY_LOG_FILE  = process.env.DEPLOY_LOG_FILE || join(__dirname, 'deploy.log');
const DEPLOY_BRANCH    = process.env.DEPLOY_BRANCH || 'main';
let vmDeployInProgress = false;

function getDeployMode() {
  if (DEPLOY_HOOK_URL) return 'webhook';
  const hasGit = existsSync(join(DEPLOY_REPO_ROOT, '.git'));
  const explicit = String(process.env.VM_DEPLOY_ENABLED || '').toLowerCase();
  if (explicit === 'false') return 'disabled';
  if (!process.env.VERCEL && hasGit && existsSync(DEPLOY_SCRIPT) && (explicit === 'true' || process.platform === 'linux')) {
    return 'vm';
  }
  return 'disabled';
}

function getGitMeta() {
  try {
    const c = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: DEPLOY_REPO_ROOT, encoding: 'utf8', timeout: 3000 });
    const b = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: DEPLOY_REPO_ROOT, encoding: 'utf8', timeout: 3000 });
    return {
      commit: c.status === 0 ? c.stdout.trim() : '',
      branch: b.status === 0 ? b.stdout.trim() : DEPLOY_BRANCH,
    };
  } catch {
    return { commit: '', branch: DEPLOY_BRANCH };
  }
}

function readDeployLogTail(maxChars = 1500) {
  try {
    if (!existsSync(DEPLOY_LOG_FILE)) return '';
    const txt = readFileSync(DEPLOY_LOG_FILE, 'utf8');
    return txt.length > maxChars ? txt.slice(-maxChars) : txt;
  } catch {
    return '';
  }
}

// GET /api/admin/deploy-status — report webhook or VM deploy capability + last log.
app.get('/api/admin/deploy-status', (_req, res) => {
  const mode = getDeployMode();
  const git = getGitMeta();
  const note = mode === 'webhook'
    ? 'Manual deploy webhook configured.'
    : mode === 'vm'
      ? `VM direct deploy ready (git pull --ff-only origin ${DEPLOY_BRANCH} → build client → restart).`
      : 'Disabled locally. Works automatically on a Linux VM (or set DEPLOY_HOOK_URL / VM_DEPLOY_ENABLED=true).';
  res.json({
    ok: true,
    enabled: mode !== 'disabled',
    mode,
    branch: git.branch,
    commit: git.commit,
    inProgress: vmDeployInProgress,
    lastLog: readDeployLogTail(),
    note,
  });
});

// POST /api/admin/deploy — trigger manual CI/CD deploy (webhook or VM script).
app.post('/api/admin/deploy', async (req, res, next) => {
  try {
    const mode = getDeployMode();
    if (mode === 'disabled') {
      return res.status(503).json({
        ok: false,
        error: 'Manual deploy is disabled on this host. Set DEPLOY_HOOK_URL (webhook) or run on a Linux VM / set VM_DEPLOY_ENABLED=true.',
      });
    }

    const body = req.body || {};

    if (mode === 'vm') {
      if (vmDeployInProgress) {
        return res.status(409).json({
          ok: false,
          error: 'A VM deployment is already running. Please wait and refresh status.',
        });
      }
      vmDeployInProgress = true;
      await auditMm(req, 'admin.deploy', DEPLOY_BRANCH, 'Triggered VM direct deploy (git pull + build + restart)');

      const child = spawn('bash', [DEPLOY_SCRIPT], {
        cwd: DEPLOY_REPO_ROOT,
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, DEPLOY_BRANCH, DEPLOY_LOG_FILE },
      });
      child.on('exit', () => { vmDeployInProgress = false; });
      child.on('error', () => { vmDeployInProgress = false; });
      child.unref();

      return res.status(202).json({
        ok: true,
        mode: 'vm',
        status: 202,
        accepted: true,
        body: `VM deploy started for branch "${DEPLOY_BRANCH}". Logs: server/deploy.log`,
      });
    }

    let r;
    try {
      r = await fetch(DEPLOY_HOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'e-malkhana-admin' },
        body: JSON.stringify({ ref: DEPLOY_BRANCH, reason: body.reason || 'manual deploy from admin console', by: req.mm?.id || 'anonymous' }),
      });
    } catch (e) {
      return res.status(502).json({ ok: false, error: 'Deploy hook unreachable: ' + (e && e.message ? e.message : String(e)) });
    }
    const text = await r.text().catch(() => '');
    await auditMm(req, 'admin.deploy', DEPLOY_BRANCH, `Triggered deploy hook (HTTP ${r.status})`);
    res.json({
      ok: r.ok,
      mode: 'webhook',
      status: r.status,
      accepted: r.status < 400,
      body: text.slice(0, 400),
    });
  } catch (e) { next(e); }
});

// GET /api/admin/entries — dev-only search across case_property, bypassing
// the date-lock so an admin can fix Naib Court data-entry mistakes.
// Filters: from, to (dd-mm-yyyy or yyyy-mm-dd), firNo, itemId, section.
app.get('/api/admin/entries', async (req, res, next) => {
  try {
    const q = req.query || {};
    const wheres = [];
    const params = [];
    const norm = (s) => String(s || '').trim();
    if (norm(q.firNo)) { wheres.push(`fir_no ILIKE $${params.length + 1}`); params.push('%' + norm(q.firNo) + '%'); }
    if (norm(q.itemId)) { wheres.push(`item_id ILIKE $${params.length + 1}`); params.push('%' + norm(q.itemId) + '%'); }
    // date range against date_of_receipt (dd-mm-yyyy).  Convert to a
    // comparable form: parse dd-mm-yyyy -> yyyy-mm-dd.
    const toIso = (s) => {
      const m = String(s).match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
      if (m) { const [, d, mo, y] = m; return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`; }
      const m2 = String(s).match(/^\d{4}-\d{2}-\d{2}$/);
      return m2 ? String(s) : '';
    };
    const from = toIso(q.from), to = toIso(q.to);
    if (from) { wheres.push(`to_date(date_of_receipt) >= $${params.length + 1}`); params.push(from); }
    if (to)   { wheres.push(`to_date(date_of_receipt) <= $${params.length + 1}`); params.push(to); }
    const where = wheres.length ? `WHERE ${wheres.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT item_id, fir_no, date_of_receipt, seized_time, quantity, malkhana_location, status, created_at
         FROM case_property ${where} ORDER BY date_of_receipt NULLS LAST, item_id DESC LIMIT 200`,
      params
    );
    res.json({ ok: true, count: rows.length, rows: rows.map(r => ({
      itemId: r.item_id, firNo: r.fir_no, dateOfReceipt: r.date_of_receipt,
      seizedTime: r.seized_time, quantity: r.quantity, malkhanaLocation: r.malkhana_location,
      status: r.status, createdAt: String(r.created_at),
    })) });
  } catch (e) { next(e); }
});

// DELETE /api/admin/entries/:itemId — dev-only hard delete of a case_property
// row + its field values.  Bypasses the date-lock.  Audit-logged.
app.delete('/api/admin/entries/:itemId', async (req, res, next) => {
  try {
    const itemId = decodeURIComponent(req.params.itemId).trim();
    if (!itemId) return res.status(400).json({ ok: false, error: 'itemId required' });
    const chk = await pool.query('SELECT item_id FROM case_property WHERE item_id = $1', [itemId]);
    if (!chk.rows[0]) return res.status(404).json({ ok: false, error: 'not found' });
    await pool.query('DELETE FROM case_property_fields WHERE item_id = $1', [itemId]);
    await pool.query('DELETE FROM case_property WHERE item_id = $1', [itemId]);
    await auditMm(req, 'admin.entry.delete', itemId, `Dev-deleted case property ${itemId} (bypassed lock)`);
    res.json({ ok: true, deleted: itemId });
  } catch (e) { next(e); }
});

// =================== API: Daily backup to Google Drive ===================
// Reads server/data/backup-status.json (written by server/scripts/backup-to-drive.js
// or server/scripts/backup-to-drive.sh, both run from the daily Windows Task
// Scheduler job).  Also supports a manual "Run backup now" endpoint which
// spawns the Node script on demand.
//
// Transport: Google Drive (rclone + Google account OAuth).
//   - No service-account JSON key required.
//   - pg_dump | gzip | rclone rcat streamed straight to Drive folder
//     "e-Malkhana Backups" owned by asppanipat01@gmail.com.

const BACKUP_RETENTION_DAYS = parseInt(process.env.BACKUP_RETENTION_DAYS || '10', 10);
const BACKUP_STATUS_FILE    = process.env.BACKUP_STATUS_FILE
  || (process.env.VERCEL ? join(process.env.TMPDIR || '/tmp', 'backup-status.json')
                         : join(__dirname, 'data', 'backup-status.json'));
const BACKUP_SCRIPT         = join(__dirname, 'scripts', 'backup-to-drive.js');
const BACKUP_FOLDER_URL     = process.env.GDRIVE_FOLDER_URL
  || 'https://drive.google.com/drive/folders/1gcQEnhcF9cXCYnURwYDnJt6mTzt2Ur2b';
const BACKUP_ACCOUNT        = process.env.GDRIVE_ACCOUNT || 'asppanipat01@gmail.com';
const BACKUP_REMOTE         = process.env.GDRIVE_REMOTE  || 'gdrive:e-Malkhana Backups';
// Manual CI/CD deploy hook.  On Vercel there is no in-process git pull
// (the function is stateless), so the honest equivalent of the court portal's
// "Pull Latest Code & Restart" is a deploy hook: a GitHub webhook /
// Vercel deploy URL that re-pulls from GitHub and re-deploys.  Set
// DEPLOY_HOOK_URL to enable the button; if unset the UI disables it.
const DEPLOY_HOOK_URL     = process.env.DEPLOY_HOOK_URL || '';
// Schedule label kept in one place — shown on the admin page and in
// friendly error messages.
const BACKUP_SCHEDULE_LABEL  = '14:10 daily';

function readBackupStatus() {
  try {
    if (!existsSync(BACKUP_STATUS_FILE)) return { runs: [], last: null, lastSuccess: null, lastFailed: null };
    return JSON.parse(readFileSync(BACKUP_STATUS_FILE, 'utf8'));
  } catch (e) {
    console.warn('[backup] failed to read backup-status.json:', e.message);
    return { runs: [], last: null, lastSuccess: null, lastFailed: null };
  }
}

function fmtRun(r) {
  if (!r) return null;
  // Strip any sensitive / unwanted fields before sending to the client.
  const { account, ...safe } = r;
  return {
    ...safe,
    prettyTime: new Date(r.timestamp || r.finishedAt || r.startedAt).toLocaleString('en-IN', {
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true,
    }),
  };
}

// GET /api/backups/status — drive-only, no email transport.
app.get('/api/backups/status', async (req, res, next) => {
  try {
    const st = readBackupStatus();
    const last       = st.last || null;
    const lastSuccess = st.lastSuccess || null;
    const lastFailed  = st.lastFailed || null;
    res.json({
      transport: 'drive',
      remote: BACKUP_REMOTE,
      folderUrl: BACKUP_FOLDER_URL,
      folderId: '1gcQEnhcF9cXCYnURwYDnJt6mTzt2Ur2b',
      retentionDays: BACKUP_RETENTION_DAYS,
      schedule: BACKUP_SCHEDULE_LABEL,
      scriptPath: BACKUP_SCRIPT,
      statusFile: BACKUP_STATUS_FILE,
      last: fmtRun(last),
      lastSuccess: fmtRun(lastSuccess),
      lastFailed: fmtRun(lastFailed),
      totalRuns: (st.runs || []).length,
      summary: last
        ? `Last backup: ${fmtRun(last).prettyTime} — ${
            last.status === 'success' ? 'Success' :
            last.status === 'failed'  ? 'Failed'  :
            last.status === 'running' ? 'Running…' : 'Unknown'
          }`
        : 'No backups yet',
    });
  } catch (e) { next(e); }
});

// GET /api/backups/log?limit=N — recent drive backup attempts, newest first.
app.get('/api/backups/log', async (req, res, next) => {
  try {
    const st = readBackupStatus();
    const limit = Math.min(parseInt(String(req.query.limit ?? '20'), 10) || 20, 100);
    const log = (st.runs || []).slice().reverse().slice(0, limit).map(fmtRun);
    res.json(log);
  } catch (e) { next(e); }
});

// POST /api/backups/run — trigger a drive backup right now. Spawns the
// Node script with the same env the server is running under.
//
// On Vercel (serverless), the script falls back to a pure-SQL dump (using
// the bundled @neondatabase/serverless pool) instead of pg_dump, and uses
// the rclone binary fetched at build time (server/bin/rclone) plus the
// RCLONE_CONFIG_BASE64 token for Drive auth.  So "Run backup now" works
// from the server too — no laptop required.
app.post('/api/backups/run', async (req, res, next) => {
  try {
    if (!existsSync(BACKUP_SCRIPT)) {
      return res.status(503).json({
        ok: false,
        error: 'Backup script not available on this server. The daily backup runs automatically from the operator laptop at ' + BACKUP_SCHEDULE_LABEL + '.',
      });
    }
    const startedAt = new Date();
    const child = spawn(process.execPath, [BACKUP_SCRIPT], {
      env: {
        ...process.env,
        BACKUP_RETENTION_DAYS: String(BACKUP_RETENTION_DAYS),
        GDRIVE_FOLDER_URL:     BACKUP_FOLDER_URL,
        GDRIVE_FOLDER_ID:      '1gcQEnhcF9cXCYnURwYDnJt6mTzt2Ur2b',
        GDRIVE_ACCOUNT:        BACKUP_ACCOUNT,
        GDRIVE_REMOTE:         BACKUP_REMOTE,
        BACKUP_STATUS_FILE:    BACKUP_STATUS_FILE,
        RCLONE_CONFIG_BASE64:  process.env.RCLONE_CONFIG_BASE64 || '',
        VERCEL:                process.env.VERCEL || '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d.toString());
    child.stderr.on('data', d => { stderr += d.toString(); console.error('[backup]', d.toString().trim()); });
    child.on('error', e => {
      console.error('[backup] spawn error:', e.message);
      // Friendly message — the operator doesn't see stack traces.
      res.json({
        ok: false,
        code: 1,
        error: 'Backup could not run on this server. The daily backup runs automatically from the operator laptop at ' + BACKUP_SCHEDULE_LABEL + '.',
      });
    });
    child.on('close', code => {
      const m = stdout.match(/✓ uploaded:\s+(\S+)/);
      const fileName = m ? m[1] : null;
      if (code === 0) {
        res.json({ ok: true, code, fileName, transport: 'drive' });
      } else {
        // Surface the full stderr so Vercel failures are diagnosable.
        const tail = (stderr || stdout || `backup script exited with code ${code}`).trim().split('\n').slice(-6).join(' | ');
        const friendly = /rclone not found|pg_dump not found/.test(tail)
          ? 'Backup tools (rclone + pg_dump) are not installed on this server. The daily backup runs automatically from the operator laptop at ' + BACKUP_SCHEDULE_LABEL + '.'
          : tail;
        res.json({ ok: false, code, error: friendly });
      }
    });
  } catch (e) { next(e); }
});

// =================== API: Restore from Archive (Drive) ===================
// Backups live in a Google Drive folder (rclone remote).  These endpoints
// LIST / DOWNLOAD / DELETE stored archives, and RESTORE one into a *staging*
// schema (never the live `public` schema) so a bad archive can't wipe
// production.  Restore is only possible on the operator laptop where
// `psql` + `pg_restore` + rclone are installed (same as pg_dump). On
// Vercel the list/download still work; restore/delete are refused.

function locateRclone() {
  const candidates = [
    join(__dirname, 'bin', 'rclone'),
    join(__dirname, 'bin', 'rclone.exe'),
    join(process.env.USERPROFILE || process.env.HOME || '', 'bin', 'rclone-v1.74.4-windows-amd64', 'rclone.exe'),
    '/usr/local/bin/rclone',
    '/usr/bin/rclone',
    'C:\\Program Files\\rclone\\rclone.exe',
    process.env.RCLONE_BIN || '',
  ].filter(Boolean);
  for (const p of candidates) { try { if (existsSync(p)) return p; } catch { /* bad path */ } }
  return null;
}

function locatePsql() {
  const candidates = [
    'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe',
    'C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe',
    'C:\\Program Files\\PostgreSQL\\16\\bin\\psql.exe',
    'C:\\Program Files\\PostgreSQL\\15\\bin\\psql.exe',
    '/usr/bin/psql',
    '/usr/local/bin/psql',
  ];
  for (const p of candidates) { try { if (existsSync(p)) return p; } catch { /* bad path */ } }
  return null;
}

function rcloneConfigArg() {
  if (process.env.RCLONE_CONFIG_BASE64) {
    const tmpDir = process.env.TMPDIR || process.env.TMP || '/tmp';
    const tmp = join(tmpDir, '.rclone-gdrive.conf');
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(tmp, Buffer.from(process.env.RCLONE_CONFIG_BASE64, 'base64'), 'utf8');
    return ['--config', tmp];
  }
  return [];
}

// Strip directory traversal / non-archive characters from a user-supplied
// file name.  Backups are always `backup-<ts>.sql.gz`.
function safeBackupName(name) {
  const m = String(name || '').match(/^backup-\d{4}-\d{2}-\d{2}-\d{4}\.sql\.gz$/);
  return m ? m[0] : null;
}

const RCLONE_BIN = locateRclone();
const PSQL_BIN   = locatePsql();
const RESTORE_SCHEMA = 'public_restore';

// GET /api/backups/list — list archives in the Drive folder (newest first).
app.get('/api/backups/list', async (_req, res, next) => {
  try {
    if (!RCLONE_BIN) {
      return res.json({ ok: true, files: [], note: 'rclone not available on this server.' });
    }
    const out = spawnSync(RCLONE_BIN, [
      ...rcloneConfigArg(), 'lsjson', `${BACKUP_REMOTE}/`,
      '--include', 'backup-*.sql.gz', '--files-only',
    ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    if (out.status !== 0) {
      return res.json({ ok: false, error: 'Could not list Drive backups: ' + (out.stderr || '').toString().slice(0, 300) });
    }
    let files = [];
    try { files = JSON.parse(out.stdout || '[]'); } catch { files = []; }
    files = files
      .filter(f => /^backup-\d{4}-\d{2}-\d{2}-\d{4}\.sql\.gz$/.test(f.Name || ''))
      .map(f => ({
        name: f.Name,
        sizeBytes: f.Size || 0,
        // rclone ModTime is RFC3339 UTC — render in IST for the admin.
        modTime: f.ModTime ? new Date(f.ModTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—',
      }))
      .sort((a, b) => b.name.localeCompare(a.name));
    res.json({ ok: true, files, remote: BACKUP_REMOTE, folderUrl: BACKUP_FOLDER_URL, restoreSupported: !!PSQL_BIN && !IS_VERCEL });
  } catch (e) { next(e); }
});

// GET /api/backups/:name/download — stream the archive (.sql.gz) to the admin.
app.get('/api/backups/:name/download', async (req, res, next) => {
  try {
    const name = safeBackupName(req.params.name);
    if (!name) return res.status(400).json({ error: 'invalid backup name' });
    if (!RCLONE_BIN) return res.status(503).json({ error: 'rclone not available on this server.' });
    // Verify the file exists first (clean 404 instead of a broken stream).
    const ls = spawnSync(RCLONE_BIN, [...rcloneConfigArg(), 'lsjson', `${BACKUP_REMOTE}/${name}`], { encoding: 'utf8' });
    if (ls.status !== 0 || !ls.stdout.trim()) return res.status(404).json({ error: 'backup not found on Drive' });
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Content-Type', 'application/gzip');
    const child = spawn(RCLONE_BIN, [...rcloneConfigArg(), 'cat', `${BACKUP_REMOTE}/${name}`]);
    child.stdout.pipe(res);
    child.on('error', err => { console.error('[restore] rclone cat error:', err.message); res.destroy(); });
    child.on('close', code => { if (code !== 0) { try { res.destroy(); } catch {} } });
  } catch (e) { next(e); }
});

// DELETE /api/backups/:name — remove an archive from Drive (laptop only,
// because rclone write ops require the local rclone binary).
app.delete('/api/backups/:name', async (req, res, next) => {
  try {
    const name = safeBackupName(req.params.name);
    if (!name) return res.status(400).json({ ok: false, error: 'invalid backup name' });
    if (!RCLONE_BIN || IS_VERCEL) {
      return res.status(503).json({ ok: false, error: 'Delete is only available on the operator laptop.' });
    }
    const rm = spawnSync(RCLONE_BIN, [
      ...rcloneConfigArg(), 'delete', `${BACKUP_REMOTE}/${name}`, '--drive-use-trash=false',
    ], { encoding: 'utf8' });
    if (rm.status !== 0) {
      return res.json({ ok: false, error: 'Delete failed: ' + (rm.stderr || '').toString().slice(0, 300) });
    }
    appendAudit({ userId: 'system', userName: '—', action: 'backup.delete', target: name, details: 'Deleted archive from Drive' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// POST /api/backups/:name/restore — load an archive into a STAGING schema.
// Never overwrites live `public`.  Refuse on Vercel / when psql missing.
app.post('/api/backups/:name/restore', async (req, res, next) => {
  try {
    const name = safeBackupName(req.params.name);
    if (!name) return res.status(400).json({ ok: false, error: 'invalid backup name' });
    if (!PSQL_BIN || IS_VERCEL) {
      return res.status(503).json({ ok: false, error: 'Restore requires psql + the operator laptop. This server cannot restore.' });
    }
    if (!RCLONE_BIN) return res.status(503).json({ ok: false, error: 'rclone not available on this server.' });

    const workDir = join(process.env.TMPDIR || process.env.TMP || '/tmp', 'mm-restore');
    mkdirSync(workDir, { recursive: true });
    const gzPath  = join(workDir, name);
    const sqlPath = join(workDir, name.replace(/\.gz$/, ''));

    // 1) pull archive from Drive
    const pull = spawnSync(RCLONE_BIN, [...rcloneConfigArg(), 'copyto', `${BACKUP_REMOTE}/${name}`, gzPath], { encoding: 'utf8' });
    if (pull.status !== 0) return res.json({ ok: false, error: 'Failed to fetch archive: ' + (pull.stderr || '').toString().slice(0, 300) });

    // 2) gunzip on disk
    writeFileSync(sqlPath, gunzipSync(readFileSync(gzPath)));

    // 3) recreate staging schema, load
    const env = { ...process.env, PGPASSWORD: (() => { try { return new URL(process.env.DATABASE_URL).password || ''; } catch { return ''; } })() };
    const dsn = process.env.DATABASE_URL || '';
    const drop = spawnSync(PSQL_BIN, [dsn, '-c', `DROP SCHEMA IF EXISTS "${RESTORE_SCHEMA}" CASCADE; CREATE SCHEMA "${RESTORE_SCHEMA}";`], { encoding: 'utf8', env });
    if (drop.status !== 0) return res.json({ ok: false, error: 'Staging schema reset failed: ' + (drop.stderr || '').toString().slice(0, 300) });
    // Re-point the loaded tables into the staging schema. The dump uses
    // unqualified `"table"` identifiers (which would resolve to live `public`),
    // so we rewrite them to `"public_restore"."table"` BEFORE executing — this
    // guarantees the live schema is never touched.
    const scrubbed = readFileSync(sqlPath, 'utf8')
      .replace(/DROP TABLE IF EXISTS "([^"]+)"/g, `DROP TABLE IF EXISTS "${RESTORE_SCHEMA}"."$1"`)
      .replace(/CREATE TABLE "([^"]+)"/g, `CREATE TABLE "${RESTORE_SCHEMA}"."$1"`)
      .replace(/INSERT INTO "([^"]+)"/g, `INSERT INTO "${RESTORE_SCHEMA}"."$1"`);
    writeFileSync(sqlPath + '.staged.sql', scrubbed);
    const load2 = spawnSync(PSQL_BIN, [dsn, '-v', `ON_ERROR_STOP=0`, '-f', sqlPath + '.staged.sql'], { encoding: 'utf8', env });
    if (load2.status !== 0) {
      return res.json({ ok: false, error: 'Load into staging failed: ' + (load2.stderr || '').toString().slice(0, 300) });
    }
    appendAudit({ userId: req.mm?.id || 'system', userName: req.mm?.name || '—', action: 'backup.restore', target: name, details: `Loaded into staging schema "${RESTORE_SCHEMA}" (verify before promoting).` });
    // 4) report table row counts in staging so the admin can eyeball
    const cnt = spawnSync(PSQL_BIN, [dsn, '-t', '-c', `SELECT string_agg(format('%s:%s', table_name, (xpath('/rowcount/text()', query_to_xml(format('SELECT count(*) AS rowcount FROM %I.%I', '${RESTORE_SCHEMA}', table_name), false, true, '')))[1]::text), ', ') FROM information_schema.tables WHERE table_schema='${RESTORE_SCHEMA}';`], { encoding: 'utf8', env });
    res.json({
      ok: true,
      stagingSchema: RESTORE_SCHEMA,
      note: 'Archive loaded into staging schema. Inspect it, then promote from the operator laptop.',
      counts: cnt.stdout?.trim() || '',
    });
  } catch (e) { next(e); }
});

app.use('/api/v1/system', systemRouter);
app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));

// JSON error handler — turns thrown Errors into clean { error, ...payload } responses
app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  const body = { error: err.message || 'internal error' };
  if (err.payload) Object.assign(body, err.payload);
  res.status(status).json(body);
});

// =================== static frontend (local dev only) ===================

if (!IS_VERCEL) {
  const distDir = join(__dirname, '..', 'client', 'dist');
  if (existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get(/^\/(?!api).*/, (_req, res) => {
      res.sendFile(join(distDir, 'index.html'));
    });
    console.log(`[e-malkhana] serving frontend from ${distDir}`);
  } else {
    app.get('/', (_req, res) => {
      res.type('text/plain').send(
        'e-Malkhana API is running, but the frontend has not been built yet.\n' +
        'Run:  cd ../client && npm run build   then restart this server.\n' +
        'Or use the dev server:  cd ../client && npm run dev  (port 5173).\n'
      );
    });
  }
}

// =================== boot ===================

// Generate a placeholder SVG image for every case that DOES NOT have one.
// This is a one-time migration: it only ever sets imageUrl on cases that have
// no imageUrl at all.  Crucially, a case that was registered through the app
// without a photo keeps imageUrl = undefined forever — no dummy is ever
// generated for it.  The placeholder is purely for pre-existing/seeded data.
function backfillImages() {
  const db = getDb();
  for (const c of [...db.cases, ...(db.extraCasesForAlerts || [])]) {
    if (c.imageUrl) continue;                                  // already has a real image (uploaded or previously generated)
    if (c.imageAutoGenerated) continue;                        // already attempted before
    if (c.skipAutoImage) continue;                             // case was registered via the app without a photo — leave it
    const url = ensureCaseImage(c);
    mutate(d => {
      const target = d.cases.find(x => x.id === c.id) || d.extraCasesForAlerts?.find(x => x.id === c.id);
      if (target && !target.imageUrl) {
        target.imageUrl = url;
        target.imageAutoGenerated = true;                      // mark so we don't redo this
      }
    });
  }
}

if (!IS_VERCEL) {
  // Long-lived Node process: do the one-time migrations and start the listener.
  // bootStore() loads the PG mirror synchronously into memory; after this point
  // getDb() can be called as a sync accessor (legacy JSON-store style).
  (async () => {
    try {
      await bootStore();
    } catch (e) {
      console.error('[boot] failed to load store mirror:', e && e.message);
      console.error('[boot] start anyway — first request will retry and surface the real error');
    }
    // Fast-forward malkhana_seq past existing item_id values so the next
    // Sr. No. never collides with a seeded/prod MK-YYYY-NNNNNN.
    try { await syncMalkhanaSeq(); } catch (e) { console.error('[boot] syncMalkhanaSeq failed (non-fatal):', e && e.message); }
    ensureUploadsDir();
    backfillImages();
    try { mutate(d => { rebuildSectionCountsIn(d); }); }
    catch (e) { console.error('[boot] rebuildSectionCountsIn failed (non-fatal):', e && e.message); }
    scanAlerts();
    setInterval(scanAlerts, 60 * 60 * 1000);
    refreshBackupSchedule().catch(e => console.error('[boot] refreshBackupSchedule failed (non-fatal):', e && e.message));

    app.listen(PORT, () => {
      console.log(`[e-malkhana] http://localhost:${PORT}`);
      console.log(`[e-malkhana] API:  http://localhost:${PORT}/api/health`);
      if (existsSync(join(__dirname, '..', 'client', 'dist'))) console.log(`[e-malkhana] App:  http://localhost:${PORT}/`);
    });
  })();
} else {
  // Vercel serverless: state is per-instance, so on first invocation within
  // a fresh container we backfill the seeded cases' placeholder images.
  // (The function's request handler will still call getDb() lazily, so this
  // is safe to do at module-load time.)
  //
  // We LOG (but don't swallow) bootStore errors — if DATABASE_URL is wrong
  // or the pool can't reach Neon, the user MUST see the real reason, not
  // the silent "store.getDb() called before boot()" error in the response.
  console.log('[boot] Vercel cold start.  DATABASE_URL present:', !!process.env.DATABASE_URL,
    ' length:', (process.env.DATABASE_URL || '').length,
    ' prefix:', (process.env.DATABASE_URL || '').slice(0, 30) + '...');
  (async () => {
    try {
      await bootStore();
      console.log('[boot] store mirror loaded; rows:',
        'users=' + (getDb().users.length),
        'cases=' + (getDb().cases.length),
        'sections=' + (getDb().sections.length));
    } catch (e) {
      // DO NOT `throw` here.  Throwing at module-load crashes the whole
      // function instance → Vercel returns FUNCTION_INVOCATION_FAILED (an
      // HTML page), and the client gets `500: undefined`.  Instead log the
      // real error; bootStore() already records it in store.js's _bootError,
      // and api/index.js's bootWithRetry() re-runs boot on the first request
      // (with the query-level retry in db.js absorbing Neon cold-start
      // wake-ups).  So a failed module-load boot is recovered per-request
      // rather than taking down the instance.
      console.error('[boot] module-load mirror load failed (non-fatal — recovered per-request):', e && e.message);
      console.error('[boot] stack:', e && e.stack);
    }
    // Load multi-Act legal-section reference into the in-memory db so the
    // new "ACT:N" picker (Register form) and server-side validation can
    // resolve every section across BNS / IPC / NDPS / POCSO / Arms / MV /
    // CrPC / etc.  Comes from the same JSON the client bundles; mirror
    // copy lives at server/data/legal_sections.json for Vercel deploys.
    try {
      const sections = db_loadLegalSections();
      await mutate(d => { d.legalSections = sections; });
      console.log('[boot] legalSections loaded:', (getDb().legalSections || []).length);
    } catch (e) {
      console.error('[boot] legalSections load failed (non-fatal):', e && e.message);
    }
    // Fast-forward malkhana_seq past existing item_id values.
    try { await syncMalkhanaSeq(); } catch (e) { console.error('[boot] syncMalkhanaSeq failed (non-fatal):', e && e.message); }
    try {
      ensureUploadsDir();
      backfillImages();
    } catch (e) {
      console.error('[boot] sync init error (non-fatal):', e && e.message);
    }
    const p1 = mutate(d => { rebuildSectionCountsIn(d); });
    if (p1 && typeof p1.catch === 'function') p1.catch(e => console.error('[boot] mutate error (non-fatal):', e && e.message));
    const p2 = scanAlerts();
    if (p2 && typeof p2.catch === 'function') p2.catch(e => console.error('[boot] scanAlerts error (non-fatal):', e && e.message));
  })();
}

export default app;
