// Read-only bridge to the HRMS / SETU database (vacancy-and-duty-management)
// used for OFFICER IDENTITY AND LOGIN.
//
// WHY THIS FILE EXISTS
//   e-Malkhana is a police-station record: the only people allowed to sign in
//   are the Malkhana Moharrir (MM) of that station and its SHOs.  Rather than
//   maintaining a second user list, the officer is read live from HRMS — the
//   same way CMS creates its SHO / IO logins from HRMS.  A person who leaves,
//   is removed or is re-posted stops matching and can no longer sign in, with
//   no manual de-provisioning.
//
// WHO MAY SIGN IN
//   persons.role = 'SHO'           -> SHO
//   persons.role begins with 'MM'  -> MM   ("MM", "MM Staff", "MM PS SEC-65")
//   persons.role is a Malkhana Moharrir / Moharrir designation -> MM
//   Everyone else (IO, MHC, GD staff, constables, ERV, …) is refused with
//   HTTP 403 and the reason names the officer's actual role.
//
// CREDENTIAL
//   UPC + PIN.  The PIN is the departmental 4-digit PIN, defaulting to 1234
//   exactly like the CMS login, overridable per officer with the JSON env
//   E_MALKHANA_MM_PINS={"7G161W":"4821"} or globally with E_MALKHANA_PIN.
//
// READ-ONLY IS ENFORCED BY POSTGRES
//   Connections open with default_transaction_read_only=on; this module only
//   ever issues SELECTs.

import pg from 'pg';

const DEFAULT_HRMS_DB = process.env.HRMS_DB_NAME || 'setu_test';
const READ_ONLY_OPTIONS = '-c default_transaction_read_only=on';
const QUERY_TIMEOUT_MS = parseInt(process.env.HRMS_QUERY_TIMEOUT_MS, 10) || 8000;

let _pool = null;
let _poolError = null;
let _statusCache = null;
const _userCache = new Map();     // upc -> signed-in officer (for audit middleware)

function swapDatabase(url, dbName) {
  try {
    const u = new URL(url);
    u.pathname = '/' + dbName;
    return u.toString();
  } catch {
    return null;
  }
}

export function hrmsUrl() {
  const explicit = process.env.HRMS_DATABASE_URL;
  if (explicit && explicit.trim()) return explicit.trim();
  const own = process.env.DATABASE_URL;
  if (!own || !own.trim()) return null;
  return swapDatabase(own.trim(), DEFAULT_HRMS_DB);
}

function pool() {
  if (_pool) return _pool;
  const cs = hrmsUrl();
  if (!cs) { _poolError = 'HRMS_DATABASE_URL (or DATABASE_URL) is not set'; return null; }
  try {
    _pool = new pg.Pool({
      connectionString: cs,
      max: parseInt(process.env.HRMS_POOL_MAX, 10) || 3,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      options: READ_ONLY_OPTIONS,
      statement_timeout: QUERY_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
    });
    _pool.on('error', e => console.error('[hrms] idle client error:', e.message));
    _poolError = null;
  } catch (e) {
    _pool = null;
    _poolError = e.message;
  }
  return _pool;
}

let _hrmsDownUntil = 0;

async function q(sql, params = []) {
  if (Date.now() < _hrmsDownUntil) {
    const e = new Error('HRMS temporarily offline (fast-circuit)');
    e.hrmsUnavailable = true;
    throw e;
  }
  const p = pool();
  if (!p) {
    const e = new Error(_poolError || 'HRMS database not configured');
    e.hrmsUnavailable = true;
    throw e;
  }
  try {
    return await p.query(sql, params);
  } catch (err) {
    if (['25006', '42P01', '3D000', '28P01', '08006', '08001', '57P03'].includes(err.code)
      || /ECONNREFUSED|timeout|does not exist/i.test(err.message || '')) {
      err.hrmsUnavailable = true;
      _hrmsDownUntil = Date.now() + 30_000;
      console.error('[hrms] unavailable (fast-circuit 30s):', err.message);
    }
    throw err;
  }
}

// ---------------------------------------------------------------- role mapping

/** HRMS role title -> 'SHO' | 'MM' | null (null = not allowed to sign in). */
export function malkhanaRoleOf(roleTitle) {
  const t = String(roleTitle || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!t) return null;
  if (t === 'SHO' || t === 'SHO/IC') return 'SHO';
  // Several districts title the station in-charge "Incharge" instead of "SHO"
  // (Panipat stores its unit in-charges that way). Same authority, same gate.
  // NOTE: plain string tests — a \b regex written through a Python heredoc
  // landed a literal backspace byte and never matched at runtime.
  if (t === 'INCHARGE' || t.startsWith('INCHARGE ') || t.endsWith(' INCHARGE')) return 'SHO';
  // "MM", "MM Staff", "MM PS SEC-65", "MM PS PALAM VIHAR" — the token, not a
  // substring, so "SWAT COMMANDO"/"SUMMON" never match by accident.
  if (/^MM(\s|\/|$)/.test(t)) return 'MM';
  if (/MALKHANA\s*MOHARRIR|^MOHARRIR/.test(t)) return 'MM';
  return null;
}

const DESIGNATION = { SHO: 'SHO', MM: 'Malkhana Moharrir' };

// The RANK column shows HRMS `persons.raw_rank` exactly as stored (owner rule:
// "HRMS ka raw rank wala column hi reflect karna hai"), e.g. HC / SI / PSI /
// EASI / CONST. This map is only the FALLBACK used when raw_rank is empty, and
// it derives the code from the full substantive rank name.
const RANK_SHORT = [
  [/^DIRECTOR GENERAL|^DGP/, 'DGP'],
  [/^ADDL?\.? ?DIRECTOR GENERAL|^ADG/, 'ADGP'],
  [/^INSPECTOR GENERAL|^IG/, 'IG'],
  [/^DEPUTY INSPECTOR GENERAL|^DIG/, 'DIG'],
  [/^SENIOR SUPERINTENDENT|^SSP/, 'SSP'],
  [/^SUPERINTENDENT OF POLICE|^SP\b/, 'SP'],
  [/^ADDITIONAL SUPERINTENDENT|^ADDL\.? ?SP|^ASP/, 'ASP'],
  [/^DEPUTY SUPERINTENDENT|^DSP/, 'DSP'],
  [/^INSPECTOR|^INSP\b/, 'Insp'],
  [/^ASSISTANT SUB ?INSPECTOR|^ASI/, 'ASI'],
  [/^SUB ?INSPECTOR|^SI\b/, 'SI'],
  [/^HEAD CONSTABLE|^HC\b/, 'HC'],
  [/^CONSTABLE|^CT\b/, 'CT'],
];

/** The RANK column value: HRMS raw_rank as-is, else a code from the full rank. */
export function rawRankOf(officer) {
  const raw = String((officer && officer.raw_rank) || '').trim();
  if (raw) return raw;
  return shortRank(officer && officer.rank);
}

/** "Head Constable" -> "HC", "Sub Inspector" -> "SI", unknown -> as-is. */
export function shortRank(rank) {
  const r = String(rank || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!r) return '';
  for (const [re, code] of RANK_SHORT) if (re.test(r)) return code;
  return String(rank || '').trim();
}

function initialsOf(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'MM';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function pinsFromEnv() {
  let map = {};
  try { map = JSON.parse(process.env.E_MALKHANA_MM_PINS || '{}') || {}; } catch { map = {}; }
  return map;
}

function expectedPin(upc) {
  const map = pinsFromEnv();
  const key = Object.keys(map).find(k => k.toLowerCase() === String(upc || '').toLowerCase());
  if (key) return String(map[key]);
  return String(process.env.E_MALKHANA_PIN || '1234');
}

// ---------------------------------------------------------------- unit scope
// e-Malkhana is enabled for ONE district (owner ruling 2026-12-22: "sirf Panipat
// ke SHO aur MM"). Every login is checked against the HRMS unit subtree of these
// roots, so an MM/SHO posted anywhere else is refused even though the role fits.
// Set E_MALKHANA_UNIT_ROOTS to a comma-separated list of unit ids to widen it.
const SCOPE_ROOTS = String(process.env.E_MALKHANA_UNIT_ROOTS || 'panipat-district')
  .split(',').map(s => s.trim()).filter(Boolean);
const SCOPE_TTL_MS = 15 * 1000;
let _scope = { at: 0, ids: null };

/** Clear short-lived HRMS caches so role/station reads hit PostgreSQL live. */
export function invalidateHrmsCaches() {
  _scope = { at: 0, ids: null };
  _stationsCache = { at: 0, list: null };
  _statusCache = null;
}

/** Unit ids of the in-scope district (root + every child/grandchild), short-TTL live cached. */
export async function allowedUnits(forceFresh = false) {
  if (!forceFresh && _scope.ids && Date.now() - _scope.at < SCOPE_TTL_MS) return _scope.ids;
  const { rows } = await q(
    `WITH RECURSIVE tree AS (
        SELECT id FROM units WHERE id = ANY($1::text[])
        UNION ALL
        SELECT u.id FROM units u JOIN tree t ON u.parent_id = t.id
     )
     SELECT id FROM tree`, [SCOPE_ROOTS]);
  const ids = new Set(rows.map(r => r.id));
  _scope = { at: Date.now(), ids };
  return ids;
}

/** Human label for the login screen, e.g. "Panipat". */
export function scopeLabel() {
  return SCOPE_ROOTS
    .map(r => r.replace(/-district$/, '').replace(/^ps-/, '').replace(/-/g, ' '))
    .map(s => s.replace(/\b\w/g, c => c.toUpperCase()))
    .join(', ');
}

// ---------------------------------------------------------------- lookup

const OFFICER_SQL = `
  SELECT p.upc, p.name, p.rank, p.raw_rank, p.role, p.belt_no, p.working_unit_id, p.du_id, p.pu_id,
         u.name AS unit_name,
         COALESCE(p.mobile, '') AS mobile
    FROM persons p
    LEFT JOIN units u ON u.id = p.working_unit_id
   WHERE lower(p.upc) = lower($1)
      OR lower(coalesce(p.belt_no,'')) = lower($1)
   ORDER BY (lower(p.upc) = lower($1)) DESC
   LIMIT 1`;

const OFFICER_BY_UNIT_SQL = `
  SELECT p.upc, p.name, p.rank, p.role, p.belt_no, p.working_unit_id,
         u.name AS unit_name,
         COALESCE(p.mobile, '') AS mobile
    FROM persons p
    LEFT JOIN units u ON u.id = p.working_unit_id
   WHERE lower(p.working_unit_id) = lower($1)
     AND lower(p.name) = lower($2)
   LIMIT 1`;

async function findOfficer(loginId) {
  const id = String(loginId || '').trim();
  if (!id) return null;
  const { rows } = await q(OFFICER_SQL, [id]);
  if (rows.length) return rows[0];
  // "UPC/name" fallback is not supported; a name alone is ambiguous state-wide,
  // so names only resolve inside a station (used by /api/hrms/officers).
  return null;
}

/**
 * Authenticate an officer against HRMS.
 * Returns { ok:true, user } | { ok:false, code, error, hint? }
 *   code: 'not_found' | 'not_allowed' | 'bad_pin' | 'unavailable'
 */
export async function authenticate(loginId, password) {
  const id = String(loginId || '').trim();
  const pin = String(password == null ? '' : password).trim();
  if (!id) return { ok: false, code: 'not_found', error: 'Enter your UPC / Belt number.' };

  let officer;
  try {
    officer = await findOfficer(id);
  } catch (e) {
    if (e.hrmsUnavailable) {
      return {
        ok: false, code: 'unavailable',
        error: 'HRMS (officer master) is not reachable right now, so officer login is unavailable.',
        hint: 'Contact PHQ if this persists.',
      };
    }
    throw e;
  }
  if (!officer) {
    return {
      ok: false, code: 'not_found',
      error: `UPC ${id} was not found in HRMS.`,
      hint: 'Use the officer\'s UPC (as printed on the belt card) or his Belt number.',
    };
  }

  const role = malkhanaRoleOf(officer.role);
  if (!role) {
    return {
      ok: false, code: 'not_allowed',
      officer: { upc: officer.upc, name: officer.name, role: officer.role || '' },
      error: `Only the Malkhana Moharrir (MM) and the SHO may sign in to e-Malkhana. `
        + `${officer.name || id} (UPC ${officer.upc || id}) is posted here as "${officer.role || 'no role'}".`,
    };
  }

  // ---- unit scope: this deployment serves ONE district only --------------
  // Role alone is not enough: an MM/SHO of any other district must be refused.
  const officerUnit = String(officer.working_unit_id || officer.du_id || officer.pu_id || '').trim();
  let scopeIds;
  try {
    scopeIds = await allowedUnits();
  } catch (e) {
    if (e.hrmsUnavailable) {
      return {
        ok: false, code: 'unavailable',
        error: 'HRMS (officer master) is not reachable right now, so officer login is unavailable.',
      };
    }
    throw e;
  }
  if (!scopeIds.has(officerUnit)) {
    return {
      ok: false, code: 'unit_not_allowed',
      officer: { upc: officer.upc, name: officer.name, role: officer.role || '', unit: officerUnit },
      error: `e-Malkhana is enabled for ${scopeLabel()} district only. `
        + `${officer.name || id} (UPC ${officer.upc || id}) is posted at `
        + `${officer.unit_name || officerUnit || 'an unknown unit'}, which is outside that district.`,
    };
  }

  const want = expectedPin(officer.upc || id);
  if (!pin || pin !== want) {
    return {
      ok: false, code: 'bad_pin',
      error: 'Wrong PIN.',
      hint: 'The PIN is the 4-digit departmental PIN (default 1234). Ask your SHO/PHQ to set it if it fails.',
    };
  }

  const user = {
    id: String(officer.upc || id).toUpperCase(),
    name: String(officer.name || '').trim() || String(officer.upc || id),
    // HRMS is the source of truth: the RANK column carries persons.raw_rank
    // exactly as the department stores it (HC / SI / EASI / CONST / PSI …).
    // Only when that cell is empty do we fall back to a code derived from the
    // substantive rank. The full substantive name stays on `substantiveRank`.
    rank: rawRankOf(officer),
    rawRank: String(officer.raw_rank || '').trim(),
    substantiveRank: String(officer.rank || '').trim(),
    designation: DESIGNATION[role],
    station: String(officer.unit_name || officer.working_unit_id || '').trim(),
    initials: initialsOf(officer.name),
    upc: String(officer.upc || id).toUpperCase(),
    beltNumber: String(officer.belt_no || ''),
    hrmsRole: role,
    malkhanaRole: role,
    workingUnitId: String(officer.working_unit_id || ''),
    source: 'HRMS',
  };
  _userCache.set(user.id, user);
  return { ok: true, user };
}

/**
 * Resolve a Panipat MM / SHO officer by registered Mobile Number or UPC for OTP login.
 * Strictly read-only against HRMS. Returns:
 *   - { ok: true, user, mobile }
 *   - { ok: false, code: 'not_found' | 'not_allowed' | 'unit_not_allowed' | 'no_mobile' | 'ambiguous' | 'unavailable', error }
 */
export async function lookupOfficerForOtp(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return { ok: false, code: 'not_found', error: 'Enter a mobile number or UPC.' };
  const digits = raw.replace(/\D/g, '');
  const isMobile = digits.length === 10 || (digits.length === 12 && digits.startsWith('91'));
  const mobile10 = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;

  try {
    const { rows } = isMobile
      ? await q(
        `SELECT p.upc, p.name, p.rank, p.raw_rank, p.role, p.belt_no, p.mobile,
                p.working_unit_id, u.name AS unit_name
           FROM persons p
           LEFT JOIN units u ON u.id = COALESCE(NULLIF(p.working_unit_id, ''), p.du_id)
          WHERE regexp_replace(COALESCE(p.mobile, ''), '\\D', '', 'g') LIKE '%' || $1
          LIMIT 25`,
        [mobile10]
      )
      : await q(
        `SELECT p.upc, p.name, p.rank, p.raw_rank, p.role, p.belt_no, p.mobile,
                p.working_unit_id, u.name AS unit_name
           FROM persons p
           LEFT JOIN units u ON u.id = COALESCE(NULLIF(p.working_unit_id, ''), p.du_id)
          WHERE UPPER(TRIM(p.upc)) = UPPER($1)
             OR UPPER(TRIM(COALESCE(p.belt_no, ''))) = UPPER($1)
          LIMIT 10`,
        [raw]
      );

    if (!rows.length) {
      return {
        ok: false,
        code: 'not_found',
        error: isMobile
          ? 'No officer is registered with this mobile number.'
          : 'No officer is registered with this UPC / Belt No.',
      };
    }

    // Filter to Panipat district + MM/SHO role only.
    const units = await allowedUnits();
    const roleMatches = rows.filter(r => Boolean(malkhanaRoleOf(r.role)));
    if (!roleMatches.length) {
      const sample = rows[0];
      return {
        ok: false,
        code: 'not_allowed',
        error: 'Not authorised to login',
        hint: `${sample.name} (${sample.role || 'Staff'}) — only ${scopeLabel()} SHO and MM (Malkhana Moharrir) are authorised.`,
      };
    }
    const unitMatches = roleMatches.filter(r => !units.size || units.has(String(r.working_unit_id || '').toLowerCase()));
    if (!unitMatches.length) {
      const sample = roleMatches[0];
      return {
        ok: false,
        code: 'unit_not_allowed',
        error: 'Not authorised to login',
        hint: `${sample.name} is posted outside ${scopeLabel()} (${sample.unit_name || 'Unknown unit'}).`,
      };
    }

    // Collapse duplicate UPC rows for the same officer.
    const uniq = [];
    const seenUpc = new Set();
    for (const r of unitMatches) {
      const k = String(r.upc || '').toUpperCase();
      if (seenUpc.has(k)) continue;
      seenUpc.add(k);
      uniq.push(r);
    }
    const officer = uniq[0];
    const cleanMobile = String(officer.mobile || '').replace(/\D/g, '');
    if (cleanMobile.length < 10) {
      return {
        ok: false,
        code: 'no_mobile',
        error: 'No mobile number is registered for this account in HRMS. Contact your district OSI.',
      };
    }

    const role = malkhanaRoleOf(officer.role);
    const user = {
      id: String(officer.upc || raw).toUpperCase(),
      name: String(officer.name || '').trim() || String(officer.upc || raw),
      rank: rawRankOf(officer),
      rawRank: String(officer.raw_rank || '').trim(),
      substantiveRank: String(officer.rank || '').trim(),
      designation: DESIGNATION[role],
      station: String(officer.unit_name || officer.working_unit_id || '').trim(),
      initials: initialsOf(officer.name),
      upc: String(officer.upc || raw).toUpperCase(),
      beltNumber: String(officer.belt_no || ''),
      hrmsRole: role,
      malkhanaRole: role,
      workingUnitId: String(officer.working_unit_id || ''),
      source: 'HRMS',
    };
    _userCache.set(user.id, user);
    return { ok: true, user, mobile: cleanMobile.slice(-10) };
  } catch (e) {
    if (e.hrmsUnavailable) {
      return { ok: false, code: 'unavailable', error: 'HRMS database is currently unavailable.' };
    }
    throw e;
  }
}

/** Officer resolved during this process's lifetime — used by the audit middleware. */
export function cachedUser(id) {
  return _userCache.get(String(id || '').trim().toUpperCase()) || null;
}

/**
 * Officers of one station who may sign in (MM + SHO), for the login screen's
 * station picker.  Read-only, never returns anyone else.
 */
export async function unitOfficers(unitId) {
  const id = String(unitId || '').trim();
  if (!id) return [];
  try {
    const { rows } = await q(
      `SELECT p.upc, p.name, p.rank, p.raw_rank, p.role, p.belt_no, u.name AS unit_name
         FROM persons p LEFT JOIN units u ON u.id = p.working_unit_id
        WHERE lower(p.working_unit_id) = lower($1)
        ORDER BY p.role NULLS LAST, p.name`, [id]);
    return rows
      .map(r => ({ ...r, malkhanaRole: malkhanaRoleOf(r.role) }))
      .filter(r => r.malkhanaRole)
      .map(r => ({
        upc: String(r.upc || '').toUpperCase(), name: r.name || '', rank: rawRankOf(r),
        rawRank: String(r.raw_rank || '').trim(), substantiveRank: r.rank || '',
        role: r.malkhanaRole, station: r.unit_name || id,
      }));
  } catch (e) {
    if (e.hrmsUnavailable) return [];
    throw e;
  }
}

/**
 * All currently active MM + SHO officers in the configured district scope
 * for the login screen's 1-Click panel. Matches authenticate() rules exactly
 * so transferred or demoted officers disappear immediately.
 */
export async function quickLogins() {
  try {
    const ids = Array.from(await allowedUnits());
    if (!ids.length) return [];
    const { rows } = await q(
      `SELECT p.upc, p.name, p.role, p.working_unit_id, u.name AS unit_name
         FROM persons p
         LEFT JOIN units u ON u.id = p.working_unit_id
        WHERE p.working_unit_id = ANY($1::text[])
          AND (
            upper(trim(coalesce(p.role, ''))) IN ('SHO', 'SHO/IC', 'INCHARGE')
            OR upper(trim(coalesce(p.role, ''))) LIKE 'INCHARGE %'
            OR upper(trim(coalesce(p.role, ''))) LIKE '% INCHARGE'
            OR upper(trim(coalesce(p.role, ''))) LIKE 'MM%'
            OR upper(coalesce(p.role, '')) LIKE '%MALKHANA%MOHARRIR%'
            OR upper(trim(coalesce(p.role, ''))) LIKE 'MOHARRIR%'
          )
        ORDER BY u.name NULLS LAST, p.name`,
      [ids]
    );
    const mapped = rows
      .map(r => ({ ...r, malkhanaRole: malkhanaRoleOf(r.role) }))
      .filter(r => r.malkhanaRole && r.upc);
    // Only show SHOs whose station/unit also has an active MM (Malkhana Moharrir).
    const stationsWithMm = new Set(
      mapped.filter(r => r.malkhanaRole === 'MM').map(r => r.working_unit_id)
    );
    const out = mapped
      .filter(r => r.malkhanaRole === 'MM' || stationsWithMm.has(r.working_unit_id))
      .map(r => ({
        id: String(r.upc).toUpperCase(),
        name: String(r.name || '').trim() || String(r.upc).toUpperCase(),
        role: r.malkhanaRole,
        station: String(r.unit_name || r.working_unit_id || '').trim(),
        initials: initialsOf(r.name),
      }));
    out.sort((a, b) =>
      a.station.localeCompare(b.station)
      || (a.role === b.role ? 0 : a.role === 'SHO' ? -1 : 1)
      || a.name.localeCompare(b.name)
    );
    return out;
  } catch (e) {
    if (e.hrmsUnavailable) return [];
    throw e;
  }
}

/**
 * List police stations in the configured district scope for transfer / Other Malkhana
 * dropdowns. Read-only, short-TTL (15s) so HRMS station changes reflect promptly.
 */
let _stationsCache = { at: 0, list: null };
export async function listStations(forceFresh = false) {
  if (!forceFresh && _stationsCache.list && Date.now() - _stationsCache.at < SCOPE_TTL_MS) {
    return _stationsCache.list;
  }
  try {
    const { rows } = await q(
      `WITH RECURSIVE tree AS (
          SELECT id, name FROM units WHERE id = ANY($1::text[])
          UNION ALL
          SELECT u.id, u.name FROM units u JOIN tree t ON u.parent_id = t.id
       )
       SELECT DISTINCT name FROM tree
        WHERE name IS NOT NULL AND trim(name) <> ''
          AND (lower(id) LIKE 'ps-%' OR name ILIKE 'PS %' OR name ILIKE '%Police Station%')
        ORDER BY name`, [SCOPE_ROOTS]);
    const list = rows.map(r => String(r.name || '').trim()).filter(Boolean);
    _stationsCache = { at: Date.now(), list };
    return list;
  } catch (e) {
    if (e.hrmsUnavailable) return [];
    throw e;
  }
}

/** Link health + how many MM / SHO identities HRMS would hand out. */
export async function status(forceFresh = false) {
  if (!forceFresh && _statusCache && Date.now() - _statusCache.at < SCOPE_TTL_MS) return _statusCache.value;
  const configured = Boolean(hrmsUrl());
  const value = {
    configured, ok: false, database: DEFAULT_HRMS_DB,
    sho: null, mm: null, scopeRoots: SCOPE_ROOTS, scopeUnits: null,
    checkedAt: new Date().toISOString(), error: null,
  };
  if (configured) {
    try {
      // Count only identities that can actually sign in: the district scope.
      const ids = Array.from(await allowedUnits());
      const { rows } = await q(
        `SELECT count(*) FILTER (WHERE upper(trim(role)) IN ('SHO','SHO/IC')
                                    OR upper(trim(role)) LIKE 'INCHARGE%')::int AS sho,
                count(*) FILTER (WHERE upper(trim(role)) LIKE 'MM%'
                                   OR upper(role) LIKE 'MALKHANA MOHARRIR%')::int AS mm
           FROM persons
          WHERE working_unit_id = ANY($1::text[])`, [ids]);
      value.ok = true;
      value.sho = rows[0]?.sho ?? 0;
      value.mm = rows[0]?.mm ?? 0;
      value.scopeRoots = SCOPE_ROOTS;
      value.scopeUnits = ids.length;
    } catch (e) {
      value.error = e.message;
    }
  } else {
    value.error = _poolError || 'HRMS_DATABASE_URL is not set';
  }
  _statusCache = { at: Date.now(), value };
  return value;
}
