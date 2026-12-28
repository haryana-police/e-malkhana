// Read-only bridge to the CMS (smart-CMS / Case & Criminal Management System)
// database.
//
// WHY THIS FILE EXISTS
//   The Malkhana Moharrir (MM) must register seized property against the FIR or
//   the GD (General Diary) entry that the police station already filed in CMS.
//   Typing those numbers by hand produced unlinked registers, so e-Malkhana now
//   READS the CMS registers live: FIR register ("FirRecord") and GD register
//   ("GDRecord").  Nothing is copied, nothing is written — the CMS remains the
//   single source of truth for FIR/GD, exactly the way e-Malkhana itself reads
//   the HRMS (SETU) database for officer identity (see hrmsLink.js).
//
// READ-ONLY IS ENFORCED BY POSTGRES, NOT BY CONVENTION
//   Every connection opens with `default_transaction_read_only=on`, so an
//   accidental INSERT/UPDATE/DELETE against CMS fails with SQLSTATE 25006 even
//   if this module were patched to try one.  There is no write path here.
//
// CONFIGURATION
//   CMS_DATABASE_URL  explicit read-only connection string, or
//   DATABASE_URL      the app's own Postgres — the CMS database name is swapped
//                     in (CMS_DB_NAME, default "cms").  On the PHQ VM both live
//                     in the same `platform-postgres` container, so no extra
//                     credential has to be provisioned.
//   When neither is reachable the whole link degrades to "unavailable": the
//   typeahead simply returns local FIR/DD records (never an exception), because
//   e-Malkhana must keep working on a machine that cannot see the CMS.

import pg from 'pg';

const DEFAULT_CMS_DB = process.env.CMS_DB_NAME || 'cms';
const READ_ONLY_OPTIONS = '-c default_transaction_read_only=on';
const QUERY_TIMEOUT_MS = parseInt(process.env.CMS_QUERY_TIMEOUT_MS, 10) || 8000;
const CACHE_TTL_MS = parseInt(process.env.CMS_CACHE_TTL_MS, 10) || 30000;

let _pool = null;
let _poolError = null;
let _lastProbe = 0;
let _statusCache = null;
const _searchCache = new Map();   // key -> { at, rows }

// ---------------------------------------------------------------- connection

/** Swap the database name of a postgres:// URL, keeping host/user/password. */
function swapDatabase(url, dbName) {
  try {
    const u = new URL(url);
    u.pathname = '/' + dbName;
    return u.toString();
  } catch {
    return null;
  }
}

/** Resolve the CMS connection string, or null when the link is not configured. */
export function cmsUrl() {
  const explicit = process.env.CMS_DATABASE_URL;
  if (explicit && explicit.trim()) return explicit.trim();
  const own = process.env.DATABASE_URL;
  if (!own || !own.trim()) return null;
  return swapDatabase(own.trim(), DEFAULT_CMS_DB);
}

function pool() {
  if (_pool) return _pool;
  const cs = cmsUrl();
  if (!cs) {
    _poolError = 'CMS_DATABASE_URL (or DATABASE_URL) is not set';
    return null;
  }
  try {
    _pool = new pg.Pool({
      connectionString: cs,
      max: parseInt(process.env.CMS_POOL_MAX, 10) || 3,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      // Postgres-level read-only + a hard statement cap. Both are enforced by
      // the server so a bad query can never hold a slot or mutate the register.
      options: READ_ONLY_OPTIONS,
      statement_timeout: QUERY_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
    });
    _pool.on('error', e => console.error('[cms] idle client error:', e.message));
    _poolError = null;
  } catch (e) {
    _pool = null;
    _poolError = e.message;
  }
  return _pool;
}

/** Run a read-only SELECT. Throws with `.cmsUnavailable` when the link is down. */
async function q(sql, params = []) {
  const p = pool();
  if (!p) {
    const e = new Error(_poolError || 'CMS database not configured');
    e.cmsUnavailable = true;
    throw e;
  }
  try {
    return await p.query(sql, params);
  } catch (err) {
    // 25006 = read_only_sql_transaction, 42P01 = undefined_table,
    // 28P01/3D000 = auth/database missing; all mean "link not usable here".
    const fatal = ['25006', '42P01', '3D000', '28P01', '08006', '08001', 'ECONNREFUSED', '57P03']
      .includes(err.code) || /ECONNREFUSED|timeout|does not exist|read-only/i.test(err.message || '');
    if (fatal) {
      err.cmsUnavailable = true;
      console.error('[cms] unavailable:', err.message);
    }
    throw err;
  }
}

// ---------------------------------------------------------------- normalising

/** "FIR 245/2026" | "FIR/0245/2026" | "245/2026" -> {prefix,num,year,key} */
export function parseFirNo(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const re = /^\s*(?:(FIR|DD|GD)\s*\/?\s*)?(\d+)\s*(?:\/\s*(\d{2,4}))?\s*$/i;
  const m = s.match(re);
  if (!m) return null;
  const prefix = (m[1] || (s.toUpperCase().startsWith('DD') ? 'DD' : 'FIR')).toUpperCase();
  const num = String(parseInt(m[2], 10));
  let year = m[3] || '';
  if (year.length === 2) year = `20${year}`;
  return { prefix, num, year, key: `${prefix}|${num}|${year}` };
}

function isoDate(v) {
  if (!v) return null;
  const s = String(v);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

/** "Bharatiya Nyaya Sanhita, 2023 (BNS)" -> "BNS"; "IPC 1860" -> "IPC". */
function shortAct(act) {
  const a = String(act || '').trim();
  if (!a) return '';
  const m = a.match(/\(([A-Za-z0-9 .-]{2,12})\)\s*$/);          // trailing (BNS)
  if (m) return m[1].replace(/\s+/g, ' ').toUpperCase();
  const first = a.split(',')[0].trim();                        // "IPC 1860" -> "IPC 1860"
  const word = first.split(/\s+/)[0].toUpperCase();            // -> "IPC"
  return word || a;
}

/** [{act:'IPC 1860', sections:'148, 149'}] -> "IPC: 148, 149" */
function sectionsText(list) {
  if (!Array.isArray(list)) return null;
  const parts = [];
  for (const s of list) {
    if (!s) continue;
    const act = shortAct(s.act || s.actCode || '');
    const secs = String(s.sections || s.section || s.sectionNo || '').trim();
    if (!act && !secs) continue;
    parts.push(act ? `${act}: ${secs}` : secs);
  }
  const out = parts.length ? parts.join(' | ') : null;
  return out && out.length > 160 ? `${out.slice(0, 157)}…` : out;   // keeps the register column readable
}

function parseJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * Compact a station name for cross-system matching between HRMS and smart-CMS.
 * Handles spaces/underscores/prefixes (e.g. "PS Chandnibagh" == "ps_pnp_chandni_bagh"
 * == "PS Chandni Bagh Panipat", and "PS Cyber Crime Police Station Panipat" ==
 * "PS Cyber Crime Panipat").
 */
export function compactStation(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\bpolice\s*station\b/g, ' ')
    .replace(/\bps\b/g, ' ')
    .replace(/\bpnp\b/g, ' ')
    .replace(/\bpanipat\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '');
}

/** One CMS FIR row (payload JSONB) -> the e-Malkhana FirMaster shape. */
function mapFir(payload, id) {
  if (!payload) return null;
  const sections = Array.isArray(payload.actsAndSectionsList)
    ? payload.actsAndSectionsList.filter(Boolean).map(s => ({
      act: String(s.act || s.actCode || ''),
      sections: String(s.sections || s.section || s.sectionNo || ''),
    }))
    : [];
  const firNo = String(payload.firNumber || payload.cmsFirNumber || '').trim();
  if (!firNo) return null;
  return {
    firNo,
    recordType: 'FIR',
    policeStation: String(payload.policeStation || payload.policeStationName || ''),
    firDate: isoDate(payload.firDate || payload.dateOfRegistration),
    firTime: String(payload.firTime || '').trim().slice(0, 5),
    gdNumber: String(payload.gdNumber || payload.gdEntryNumber || '').trim(),
    gdDate: isoDate(payload.gdDate || payload.gdDateTime),
    gdTime: String(payload.gdTime || '').trim().slice(0, 5),
    usSections: sectionsText(sections),
    io: String(payload.ioName || payload.assignedIoName || payload.investigatingOfficer || ''),
    // ---- provenance: the UI labels these rows "CMS" ------------------------
    source: 'CMS',
    cmsId: id || payload.id || null,
    cmsStatus: String(payload.mainStatus || payload.status || ''),
    district: String(payload.district || ''),
    complainantName: String(payload.complainantName || ''),
    complainantFatherSpouse: String(payload.complainantFatherSpouse || ''),
    complainantAddress: String(payload.complainantAddress || ''),
    complainantMobile: String(payload.complainantMobile || payload.complainantPhone || ''),
    incidentPlace: String(payload.incidentPlace || payload.placeOfOccurrence || ''),
    incidentDateFrom: isoDate(payload.incidentDateFrom),
    incidentTimeFrom: String(payload.incidentTimeFrom || '').trim().slice(0, 5),
    incidentLandmark: String(payload.incidentLandmark || ''),
    firContents: String(payload.firContents || payload.firContentText || payload.contentsOfFir || payload.incidentDetails || '').trim(),
    accusedList: Array.isArray(payload.accusedList) ? payload.accusedList.slice(0, 20) : [],
    propertiesList: Array.isArray(payload.propertiesList) ? payload.propertiesList.slice(0, 20) : [],
    totalPropertyEstimatedValue: payload.totalPropertyEstimatedValue ?? null,
    caseDiariesCount: Array.isArray(payload.caseDiaries) ? payload.caseDiaries.length : 0,
    sections,
  };
}

/** One CMS GD row (typed columns) -> the e-Malkhana FirMaster shape (DD). */
function mapGd(row) {
  if (!row) return null;
  const officer = parseJson(row.entry_for_officer) || {};
  const author = parseJson(row.actual_author) || {};
  return {
    firNo: String(row.gd_no || '').trim(),
    recordType: 'DD',
    policeStation: String(row.police_station || ''),
    ddDate: isoDate(row.gd_date),
    gdTime: row.gd_time ? String(row.gd_time).slice(0, 5) : '',
    natureOfDd: String(row.type_display || ''),
    subject: String(row.subject || ''),
    narrative: String(row.narrative || '').trim(),
    reportingPerson: String(officer.name || ''),
    io: String(author.name || ''),
    source: 'CMS',
    cmsId: row.id || null,
    cmsStatus: String(row.status || ''),
    district: String(row.district || ''),
  };
}

// ---------------------------------------------------------------- queries

const FIR_SEARCH_SQL = `
  SELECT id, payload
    FROM "FirRecord"
   WHERE (
          $1 = ''
          OR payload->>'firNumber' ILIKE $1
          OR payload->>'policeStation' ILIKE $1
          OR payload->>'complainantName' ILIKE $1
          OR ($4::int IS NOT NULL
              AND (regexp_match(payload->>'firNumber', '(\\d+)\\s*/\\s*(\\d{4})'))[1]::int = $4
              AND ($5::int IS NULL OR (regexp_match(payload->>'firNumber', '(\\d+)\\s*/\\s*(\\d{4})'))[2]::int = $5))
         )
     AND ($3::text IS NULL OR regexp_replace(regexp_replace(lower(COALESCE(payload->>'policeStation', '')), '[^a-z0-9]', '', 'g'), 'policestation', '', 'g') LIKE $3)
   ORDER BY NULLIF(payload->>'firDate','') DESC NULLS LAST, payload->>'firNumber' DESC
   LIMIT $2`;

const GD_SEARCH_SQL = `
  SELECT id, "gdNumber" AS gd_no, "policeStation" AS police_station, district,
         to_char("gdDate", 'YYYY-MM-DD') AS gd_date,
         to_char("entryDateTime", 'HH24:MI') AS gd_time,
         "typeDisplay" AS type_display,
         subject, narrative, status, "entryForOfficerJson" AS entry_for_officer,
         "actualAuthorJson" AS actual_author
    FROM "GDRecord"
   WHERE (
          $1 = ''
          OR "gdNumber" ILIKE $1
          OR subject ILIKE $1
          OR "policeStation" ILIKE $1
         )
     AND ($3::text IS NULL OR regexp_replace(regexp_replace(lower(COALESCE("policeStation", '')), '[^a-z0-9]', '', 'g'), 'policestation', '', 'g') LIKE $3)
   ORDER BY "gdDate" DESC, "gdNumber" DESC
   LIMIT $2`;

const FIR_EMBEDDED_GD_SQL = `
  SELECT id, payload
    FROM "FirRecord"
   WHERE COALESCE(payload->>'gdNumber', payload->>'gdEntryNumber', '') <> ''
     AND ($1 = '' OR COALESCE(payload->>'gdNumber', payload->>'gdEntryNumber', '') ILIKE $1 OR payload->>'firNumber' ILIKE $1)
     AND ($3::text IS NULL OR regexp_replace(regexp_replace(lower(COALESCE(payload->>'policeStation', '')), '[^a-z0-9]', '', 'g'), 'policestation', '', 'g') LIKE $3)
   ORDER BY NULLIF(payload->>'firDate','') DESC NULLS LAST, payload->>'firNumber' DESC
   LIMIT $2`;

function cacheGet(key) {
  const hit = _searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) { _searchCache.delete(key); return null; }
  return hit.rows;
}
function cacheSet(key, rows) {
  if (_searchCache.size > 200) _searchCache.clear();
  _searchCache.set(key, { at: Date.now(), rows });
}

function qParams(qText, stationFilter) {
  const term = String(qText || '').trim();
  const like = term ? `%${term}%` : '';
  const compact = compactStation(stationFilter);
  const station = compact ? `%${compact}%` : null;
  const parsed = parseFirNo(term);
  const num = parsed && parsed.num ? parseInt(parsed.num, 10) : null;
  const year = parsed && parsed.year ? parseInt(parsed.year, 10) : null;
  return { like, station, num, year };
}

/** Search the CMS FIR register. Returns [] when the link is unavailable. */
export async function searchFirs(text, limit = 10, opts = {}) {
  const { like, station, num, year } = qParams(text, opts.station);
  const key = `fir|${like}|${station || ''}|${num || ''}|${year || ''}|${limit}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  try {
    const { rows } = await q(FIR_SEARCH_SQL, [like, limit, station, num, year]);
    const out = rows.map(r => mapFir(r.payload, r.id)).filter(Boolean);
    cacheSet(key, out);
    return out;
  } catch (e) {
    if (e.cmsUnavailable) return [];
    throw e;
  }
}

/** Search the CMS GD (General Diary) register. Falls back to embedded FirRecord GD refs when empty. */
export async function searchGds(text, limit = 10, opts = {}) {
  const { like, station } = qParams(text, opts.station);
  const key = `gd|${like}|${station || ''}|${limit}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  try {
    const { rows } = await q(GD_SEARCH_SQL, [like, limit, station]);
    const out = rows.map(r => {
      const mapped = mapGd(r);
      if (mapped && r.gd_time) mapped.gdTime = String(r.gd_time).slice(0, 5);
      return mapped;
    }).filter(r => r && r.firNo);
    // Fallback: include embedded GD references from FirRecord when standalone GDRecord is empty.
    if (out.length < limit) {
      const seen = new Set(out.map(x => `${compactStation(x.policeStation)}:${String(x.firNo).toUpperCase()}`));
      const emb = await q(FIR_EMBEDDED_GD_SQL, [like, limit * 2, station]);
      for (const r of emb.rows) {
        const mappedFir = mapFir(r.payload, r.id);
        if (!mappedFir) continue;
        const gdNo = String(mappedFir.gdNumber || '').trim();
        if (!gdNo) continue;
        const k = `${compactStation(mappedFir.policeStation)}:${gdNo.toUpperCase()}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({
          ...mappedFir,
          firNo: gdNo,
          recordType: 'DD',
          ddDate: mappedFir.gdDate || mappedFir.firDate,
          gdTime: mappedFir.gdTime || '',
          natureOfDd: 'FIR GD Reference',
          subject: `Linked to ${mappedFir.firNo}${mappedFir.usSections ? ` · U/S ${mappedFir.usSections}` : ''}`,
          linkedFirNo: mappedFir.firNo,
          linkedFirDate: mappedFir.firDate || '',
          narrative: mappedFir.firContents || '',
          reportingPerson: mappedFir.complainantName || '',
        });
        if (out.length >= limit) break;
      }
    }
    cacheSet(key, out);
    return out;
  } catch (e) {
    if (e.cmsUnavailable) return [];
    throw e;
  }
}

/** Exact FIR lookup by number (accepts "FIR 76/2024" and "FIR/0076/2024"). */
export async function getFir(firNo) {
  const parsed = parseFirNo(firNo);
  const text = String(firNo || '').trim();
  try {
    const { rows } = await q(
      `SELECT id, payload FROM "FirRecord"
        WHERE payload->>'firNumber' ILIKE $1
           OR ($2::int IS NOT NULL
               AND (regexp_match(payload->>'firNumber', '(\\d+)\\s*/\\s*(\\d{4})'))[1]::int = $2
               AND ($3::int IS NULL OR (regexp_match(payload->>'firNumber', '(\\d+)\\s*/\\s*(\\d{4})'))[2]::int = $3))
        ORDER BY (payload->>'firNumber' = $4) DESC
        LIMIT 1`,
      [text, parsed ? parseInt(parsed.num, 10) : null,
        parsed && parsed.year ? parseInt(parsed.year, 10) : null, text],
    );
    if (!rows.length) return null;
    return mapFir(rows[0].payload, rows[0].id);
  } catch (e) {
    if (e.cmsUnavailable) return null;
    throw e;
  }
}

/** Exact GD lookup by its GD number. */
export async function getGd(gdNumber) {
  const text = String(gdNumber || '').trim();
  if (!text) return null;
  try {
    const { rows } = await q(
      `SELECT id, "gdNumber" AS gd_no, "policeStation" AS police_station, district,
              to_char("gdDate", 'YYYY-MM-DD') AS gd_date, "typeDisplay" AS type_display, subject, status,
              "entryForOfficerJson" AS entry_for_officer, "actualAuthorJson" AS actual_author
         FROM "GDRecord" WHERE "gdNumber" ILIKE $1 LIMIT 1`,
      [text],
    );
    return rows.length ? mapGd(rows[0]) : null;
  } catch (e) {
    if (e.cmsUnavailable) return null;
    throw e;
  }
}

/** Link health + register counts. Memoised for 60s so the header chip is cheap. */
export async function status() {
  if (_statusCache && Date.now() - _statusCache.at < 60000) return _statusCache.value;
  const configured = Boolean(cmsUrl());
  const value = {
    configured,
    ok: false,
    database: DEFAULT_CMS_DB,
    firs: null,
    gds: null,
    checkedAt: new Date().toISOString(),
    error: null,
  };
  if (configured) {
    try {
      const { rows } = await q(
        `SELECT (SELECT count(*) FROM "FirRecord")::int AS firs,
                (SELECT count(*) FROM "GDRecord")::int  AS gds`, []);
      value.ok = true;
      value.firs = rows[0]?.firs ?? 0;
      value.gds = rows[0]?.gds ?? 0;
      value.error = null;
    } catch (e) {
      value.error = e.message;
    }
  } else {
    value.error = _poolError || 'CMS_DATABASE_URL is not set';
  }
  _lastProbe = Date.now();
  _statusCache = { at: Date.now(), value };
  return value;
}
