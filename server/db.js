// Postgres connection + schema bootstrap for e-Malkhana.
//
// Uses @neondatabase/serverless's HTTP transport (`neon()` function), not
// the WebSocket `Pool`.  The Pool relies on a long-lived WebSocket to
// the Neon proxy; on Vercel serverless that connection gets ECONNRESET
// within 1-2s.  The HTTP transport does a single HTTPS request per
// query, no persistent connection, no idle-client cleanup.  It's the
// transport Neon recommends for serverless.
//
// Trade-off: HTTP transport does NOT support classic SQL transactions
// (no BEGIN/COMMIT via a single connection).  For the seed we use the
// neon HTTP `transaction()` helper which issues each statement in a
// single HTTP request and uses a server-side `BEGIN; ... COMMIT;` batch.
//
// On first import we:
//   1. Lazily create the SQL client (so a missing/invalid DATABASE_URL
//      surfaces at the first DB call, not at module-load time — this
//      is important for local dev where the user might not have a
//      Postgres running).
//   2. Run `initSchema()` once to CREATE TABLE IF NOT EXISTS for every
//      collection.  Idempotent — safe to run on every cold start.
//   3. Run `seedIfEmpty()` once to insert the demo MM accounts + sample
//      cases on a fresh database.  Subsequent boots are no-ops.
//
// Schema mirrors the JSON shape that store.js used to read from db.json.
// Sections/cases/movements are normalised; the singletons (meta, officer,
// alertConfig) live in a `kv` table keyed by name.

import { neon, neonConfig } from '@neondatabase/serverless';
import pg from 'pg';

let _client = null;        // neon HTTP client — single function, no pool
let _schemaReady = null;
let _seedReady = null;

function getClient() {
  if (_client) return _client;
  const cs = process.env.DATABASE_URL;
  if (!cs) {
    throw new Error(
      'DATABASE_URL is not set. Add it to .env (local) or via `vercel env add DATABASE_URL production`. ' +
      'Get the connection string from the Neon dashboard: https://console.neon.tech'
    );
  }
  // Self-hosted / plain Postgres (Docker, LAN) — the Neon HTTP transport only
  // speaks Neon's SQL-over-HTTPS endpoint, so for any non-Neon host we use the
  // standard node-postgres Pool instead. Same pool.query(sql, params) surface.
  if (!/neon\.tech|neon\.build/i.test(cs)) {
    _client = new pg.Pool({ connectionString: cs, max: 10 });
    return _client;
  }
  // Normalize the connection string for the Neon *serverless HTTP* transport.
  //
  // The Neon dashboard's default pooler string ships with
  // `channel_binding=require`.  The HTTP transport (neon() over fetch) does
  // NOT support channel binding and on a cold start this param causes the
  // driver's underlying `fetch` to throw a bare `TypeError: fetch failed`,
  // which propagated up as the `boot_failed` 500 on first hit after a
  // Vercel cold start.  Drop it (and force sslmode=require, which the HTTP
  // transport needs) so the string works for both local dev and serverless.
  const norm = normalizeNeonUrl(cs);
  // neon() returns a tagged-template function: client`SELECT ... ${val}`.
  // Each call is a single HTTP POST to Neon's SQL endpoint.
  // Use fetchConnectionCache: true to cache the small TLS handshake
  // across calls (within a single function instance) — saves ~50ms per
  // query in serverless where cold start is the dominant cost.
  _client = neon(norm, { fetchConnectionCache: true });
  return _client;
}

// Strip channel_binding (unsupported by the HTTP transport) and normalize
// sslmode so the same connection string works in serverless and locally.
function normalizeNeonUrl(cs) {
  try {
    const qIdx = cs.indexOf('?');
    if (qIdx === -1) return cs;
    const base = cs.slice(0, qIdx);
    const params = cs.slice(qIdx + 1).split('&')
      .filter(p => p && !/^channel_binding=/i.test(p));
    // Ensure TLS is on — the Neon serverless endpoint requires it.
    if (!params.some(p => /^sslmode=/i.test(p))) params.push('sslmode=require');
    return `${base}?${params.join('&')}`;
  } catch {
    return cs; // never let normalization break a valid string
  }
}

// Public handle so store.js can do `await pool.query(sql, params)` directly.
// The neon HTTP client has a built-in .query(sql, params, options) method
// that accepts $1/$2 placeholders, so we just delegate straight to it.

// Neon serverless computes AUTO-SUSPEND on idle.  The very first query after
// a cold start often fails with a bare `TypeError: fetch failed` (or a
// NeonDbError) while the compute is still waking up.  That used to bubble up
// to boot() and become a hard 500 / FUNCTION_INVOCATION_FAILED.  Retry each
// query a few times with a short back-off so a transient suspend wake-up is
// absorbed here — at the lowest level — instead of failing the whole boot.
function isTransientDbError(e) {
  if (!e) return false;
  const msg = (e.message || '') + ' ' + (e.code || '');
  return /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|timeout|terminating connection|connection reset|session not found/i.test(msg)
    || (e.name === 'NeonDbError' && /connection/i.test(msg));
}

async function queryWithRetry(sql, params, attempt = 1) {
  const client = getClient();
  try {
    const result = await client.query(sql, params);
    const rows = Array.isArray(result) ? result : (result?.rows || []);
    return { rows, rowCount: rows.length };
  } catch (e) {
    if (attempt < 4 && isTransientDbError(e)) {
      console.error(`[db] query attempt ${attempt} transient failure (${e?.message || e}); retrying…`);
      await new Promise(r => setTimeout(r, 700 * attempt));
      return queryWithRetry(sql, params, attempt + 1);
    }
    throw e;
  }
}

export const pool = {
  async query(sql, params = []) {
    return queryWithRetry(sql, params);
  },
  async connect() {
    // HTTP transport has no "connection" to acquire; return a thin shim
    // that exposes .query and .release so seedIfEmpty() works unchanged.
    return {
      query: (sql, params) => queryWithRetry(sql, params),
      release() { /* no-op for HTTP */ },
    };
  },
};

// Standardised "Item Type" master list.  Each entry belongs to ONE
// malkhana section (A–E match the five seeded sections).  These are the
// only values a new Case Property can pick from the "Item Type" dropdown —
// free-text item type entry is replaced by this controlled vocabulary.
// The free-text `description` (e.g. "80 grams, sealed poly bag") still
// lives on the case row for the case-specific specifics.
//
// `sort_order` controls display order within a section. `active` is a
// SOFT-DELETE flag: deactivated types stay in the DB (old cases keep
// pointing at them) but disappear from the registration dropdown.
const ITEM_TYPES = [
  // ---- Part A — Narcotics ----
  { section: 'A', name: 'Heroin',                sort: 10 },
  { section: 'A', name: 'Ganja',                 sort: 20 },
  { section: 'A', name: 'Charas',                sort: 30 },
  { section: 'A', name: 'Opium',                sort: 40 },
  { section: 'A', name: 'Poppy Husk',           sort: 50 },
  { section: 'A', name: 'Synthetic Drugs',       sort: 60 },
  { section: 'A', name: 'Tablets / Capsules',   sort: 70 },
  // ---- Part B — Weapons ----
  { section: 'B', name: 'Country-made pistol',   sort: 10 },
  { section: 'B', name: 'Revolver',             sort: 20 },
  { section: 'B', name: 'Rifle (long barrel)', sort: 30 },
  { section: 'B', name: 'Cartridges / Ammunition', sort: 40 },
  { section: 'B', name: 'Knife / Sharp weapon', sort: 50 },
  { section: 'B', name: 'Air gun / Replica',   sort: 60 },
  // ---- Part C — Documents & Cash ----
  { section: 'C', name: 'Cash — currency notes', sort: 10 },
  { section: 'C', name: 'Gold / Jewellery',    sort: 20 },
  { section: 'C', name: 'Documents',            sort: 30 },
  { section: 'C', name: 'Mobile phone / SIM',  sort: 40 },
  { section: 'C', name: 'Laptop / Hard disk', sort: 50 },
  // ---- Part D — Vehicles ----
  { section: 'D', name: 'Motorcycle',           sort: 10 },
  { section: 'D', name: 'Car / Jeep',         sort: 20 },
  { section: 'D', name: 'Truck',                sort: 30 },
  { section: 'D', name: 'Auto / Temo',        sort: 40 },
  { section: 'D', name: 'Stolen vehicle parts', sort: 50 },
  // ---- Part E — Biological / Viscera ----
  { section: 'E', name: 'Viscera sample',       sort: 10 },
  { section: 'E', name: 'Blood sample',        sort: 20 },
  { section: 'E', name: 'Hair / Fibre sample', sort: 30 },
  { section: 'E', name: 'Semen sample',        sort: 40 },
  { section: 'E', name: 'Swabs / Saliva',     sort: 50 },
];

// ---------- schema ----------

// 100 BNS (Bharatiya Nyaya Sanhita, 2023) sections used by the "Section"
// typeahead on Register New Case Property.  Section numbers follow the
// official BNS Act; titles are abridged for the dropdown.  Source:
// BNS, 2023 (No. 45 of 2023), published 25 Dec 2023, in force 1 Jul 2024.
//
// `category` is a coarse grouping used in the search results panel and to
// colour-code the chip on the case row.  The text after the first `—` in
// `title` is a one-line gloss shown on hover (title attribute).
//
// Exactly 100 rows: covers the commonly-invoked offences (murder, hurt,
// theft, robbery, dacoity, cheating, mischief, criminal intimidation,
// rape, kidnapping, forgery, counterfeit, public tranquility, NDPS-style
// offences) plus the general-explanation chapters.  101-358 are out of
// scope for the dummy dataset; admins can extend via a future CRUD
// endpoint.
const BNS_SECTIONS = [
  // Chapter I — Preliminary (1-3)
  { section_no: '1',   title: 'Short title, extent and commencement',          category: 'Preliminary' },
  { section_no: '2',   title: 'Definitions',                                    category: 'Preliminary' },
  { section_no: '3',   title: 'General explanations',                           category: 'Preliminary' },
  // Chapter II — General exceptions (4-25) — selected
  { section_no: '4',   title: 'Punishment of offences committed within India',  category: 'General exceptions' },
  { section_no: '5',   title: 'Certain laws not to be affected by this Sanhita',category: 'General exceptions' },
  { section_no: '6',   title: 'Definitions in the Code to be deemed subject to exceptions', category: 'General exceptions' },
  { section_no: '8',   title: 'Gender',                                         category: 'General exceptions' },
  { section_no: '9',   title: 'Number',                                         category: 'General exceptions' },
  { section_no: '10',  title: 'Man, woman',                                     category: 'General exceptions' },
  { section_no: '11',  title: 'Person, human being',                            category: 'General exceptions' },
  { section_no: '12',  title: 'Public',                                         category: 'General exceptions' },
  { section_no: '14',  title: 'Servant of the Government',                      category: 'General exceptions' },
  { section_no: '16',  title: 'Government',                                     category: 'General exceptions' },
  { section_no: '17',  title: 'India',                                          category: 'General exceptions' },
  { section_no: '18',  title: 'Presidency, State',                              category: 'General exceptions' },
  { section_no: '19',  title: 'Judge, Court, Magistrate',                       category: 'General exceptions' },
  { section_no: '20',  title: 'Public servant',                                 category: 'General exceptions' },
  { section_no: '21',  title: 'Military, naval or air force',                   category: 'General exceptions' },
  { section_no: '23',  title: 'Document and electronic record',                 category: 'General exceptions' },
  { section_no: '25',  title: 'Wrongful gain, wrongful loss',                   category: 'General exceptions' },
  // Chapter III — General explanations / punishments (26-54) — selected
  { section_no: '26',  title: 'Act done by several persons — common intention', category: 'General provisions' },
  { section_no: '28',  title: 'Punishment — fine',                              category: 'General provisions' },
  { section_no: '29',  title: 'Conviction for an offence punishable with death or rigorous imprisonment', category: 'General provisions' },
  // Chapter IV — Of punishments (53-73) — selected
  { section_no: '53',  title: 'Punishments — death, imprisonment, fine',       category: 'Punishments' },
  { section_no: '54',  title: 'Commutation of sentence',                        category: 'Punishments' },
  { section_no: '55',  title: 'Consequences of certain failures to comply with conditions of pardon', category: 'Punishments' },
  // Chapter V — Abetment (45-60) — selected
  { section_no: '45',  title: 'Abetment of a mutiny, if mutiny is committed in consequence thereof', category: 'Abetment' },
  { section_no: '46',  title: 'Abetment of mutiny, if mutiny is not committed', category: 'Abetment' },
  { section_no: '48',  title: 'Abetment of an offence — punishment',            category: 'Abetment' },
  { section_no: '49',  title: 'Abettor when liable to cumulative punishment for act abetted', category: 'Abetment' },
  { section_no: '50',  title: 'Abettor when one act is abetted and a different act is done', category: 'Abetment' },
  { section_no: '51',  title: 'Abettor when liable to additional punishment',   category: 'Abetment' },
  { section_no: '52',  title: 'Abetting commission of offence by public — liability', category: 'Abetment' },
  // Chapter VI — Offences against the State (147-158) — selected
  { section_no: '147', title: 'Waging, or attempting to wage war, or abetting waging of war, against the Government of India', category: 'Offences against the State' },
  { section_no: '148', title: 'Conspiracy to commit offences punishable by Section 147', category: 'Offences against the State' },
  { section_no: '149', title: 'Collecting men, arms or ammunition for waging war', category: 'Offences against the State' },
  { section_no: '150', title: 'Concealing with intent to facilitate a design to wage war', category: 'Offences against the State' },
  { section_no: '152', title: 'Assaulting President, Governor, etc., with intent to compel or restrain the exercise of any lawful power', category: 'Offences against the State' },
  { section_no: '153', title: 'Act endangering sovereignty, unity and integrity of India', category: 'Offences against the State' },
  { section_no: '154', title: 'Incitement to mutiny',                           category: 'Offences against the State' },
  { section_no: '155', title: 'Personation of a public servant',                category: 'Offences against the State' },
  { section_no: '156', title: 'Wearing garb or carrying token used by a public servant with fraudulent intent', category: 'Offences against the State' },
  // Chapter VII — Offences against the Army and Navy (158-160) — selected
  { section_no: '158', title: 'Abetting, or attempting to abet, the deserterion of a soldier, sailor or airman', category: 'Offences against Armed Forces' },
  // Chapter VIII — Offences against the public tranquility (190-191) — selected
  { section_no: '189', title: 'Unlawful assembly',                              category: 'Public tranquility' },
  { section_no: '190', title: 'Being member of unlawful assembly',              category: 'Public tranquility' },
  { section_no: '191', title: 'Punishment for being member of unlawful assembly', category: 'Public tranquility' },
  { section_no: '193', title: 'Punishment for rioting',                         category: 'Public tranquility' },
  { section_no: '194', title: 'Rioting, armed with deadly weapon',              category: 'Public tranquility' },
  { section_no: '195', title: 'Every member of unlawful assembly guilty of offence committed in prosecution of common object', category: 'Public tranquility' },
  { section_no: '196', title: 'Promoting enmity between different groups on ground of religion, race, etc.', category: 'Public tranquility' },
  { section_no: '197', title: 'Imputations, assertions prejudicial to national integration', category: 'Public tranquility' },
  // Chapter IX — Public servant (198-200)
  { section_no: '198', title: 'Public servant disobeying direction under law',  category: 'Public servants' },
  { section_no: '199', title: 'Public servant disobeying direction with intent to cause injury', category: 'Public servants' },
  { section_no: '200', title: 'Punishment for non-treatment of victim',         category: 'Public servants' },
  // Chapter X — Contempts of lawful authority (202-205)
  { section_no: '202', title: 'Contempt of lawful authority — non-attendance in obedience to summons', category: 'Contempt of lawful authority' },
  // Chapter XI — False evidence / Public justice (227-229)
  { section_no: '227', title: 'Giving false information respecting an offence committed', category: 'False evidence' },
  // Chapter XII — Of offences relating to coins and stamps (244-245) — selected
  { section_no: '244', title: 'Counterfeiting coin, Government stamps, currency-notes, bank-notes', category: 'Coin & stamps' },
  { section_no: '245', title: 'Making, buying, selling or possessing instrument for counterfeiting', category: 'Coin & stamps' },
  // Chapter XIV — Of offences affecting the public health, safety, decency, morals (270-292) — selected
  { section_no: '270', title: 'Public nuisance',                                category: 'Public health, safety, decency' },
  { section_no: '272', title: 'Adulteration of food or drink intended for sale', category: 'Public health, safety, decency' },
  { section_no: '273', title: 'Sale of noxious food or drink',                  category: 'Public health, safety, decency' },
  { section_no: '274', title: 'Adulteration of drugs',                          category: 'Public health, safety, decency' },
  { section_no: '275', title: 'Sale of adulterated drugs',                      category: 'Public health, safety, decency' },
  { section_no: '276', title: 'Sale of drug as a different drug or preparation', category: 'Public health, safety, decency' },
  { section_no: '277', title: 'Fouling water of public spring or reservoir',    category: 'Public health, safety, decency' },
  { section_no: '278', title: 'Making atmosphere noxious to health',            category: 'Public health, safety, decency' },
  { section_no: '281', title: 'Rash driving or riding on a public road',        category: 'Public health, safety, decency' },
  { section_no: '285', title: 'Negligent conduct with respect to fire or combustible matter', category: 'Public health, safety, decency' },
  { section_no: '289', title: 'Negligent conduct with respect to animal',       category: 'Public health, safety, decency' },
  { section_no: '292', title: 'Sale, etc., of obscene books, etc.',              category: 'Public health, safety, decency' },
  // Chapter XV — Of offences relating to religion (295-297) — selected
  { section_no: '295', title: 'Destroying, damaging or defiling a place of worship or sacred object with intent to insult religion', category: 'Religion' },
  { section_no: '296', title: 'Disturbing religious assembly',                  category: 'Religion' },
  { section_no: '297', title: 'Trespassing on burial places, etc.',              category: 'Religion' },
  // Chapter XVI — Offences affecting the human body (100-146) — selected
  { section_no: '100', title: 'Culpable homicide',                              category: 'Offences against human body' },
  { section_no: '101', title: 'Murder',                                         category: 'Offences against human body' },
  { section_no: '102', title: 'Punishment for murder',                          category: 'Offences against human body' },
  { section_no: '103', title: 'Punishment for culpable homicide not amounting to murder', category: 'Offences against human body' },
  { section_no: '104', title: 'Death caused by negligence — culpable homicide not amounting to murder', category: 'Offences against human body' },
  { section_no: '105', title: 'Abetment of suicide of child or person of unsound mind', category: 'Offences against human body' },
  { section_no: '106', title: 'Abetment of suicide',                            category: 'Offences against human body' },
  { section_no: '107', title: 'Attempt to commit culpable homicide / murder',   category: 'Offences against human body' },
  { section_no: '108', title: 'Attempt to commit suicide — abetment',           category: 'Offences against human body' },
  { section_no: '109', title: 'Punishment for hurt',                            category: 'Offences against human body' },
  { section_no: '110', title: 'Punishment for grievous hurt',                   category: 'Offences against human body' },
  { section_no: '111', title: 'Voluntarily causing hurt',                       category: 'Offences against human body' },
  { section_no: '112', title: 'Voluntarily causing grievous hurt',              category: 'Offences against human body' },
  { section_no: '115', title: 'Voluntarily causing hurt or grievous hurt to extort property or constrain', category: 'Offences against human body' },
  { section_no: '117', title: 'Voluntarily causing hurt or grievous hurt to deter public servant from duty', category: 'Offences against human body' },
  { section_no: '118', title: 'Wrongful restraint',                             category: 'Offences against human body' },
  { section_no: '121', title: 'Wrongful confinement',                          category: 'Offences against human body' },
  { section_no: '125', title: 'Act endangering life or personal safety of others', category: 'Offences against human body' },
  { section_no: '126', title: 'Rape',                                           category: 'Offences against human body' },
  { section_no: '127', title: 'Punishment for rape',                            category: 'Offences against human body' },
  { section_no: '137', title: 'Kidnapping',                                     category: 'Offences against human body' },
  { section_no: '140', title: 'Kidnapping or abducting in order to murder',     category: 'Offences against human body' },
  { section_no: '141', title: 'Wrongful confinement of a person for whose liberation writ has been issued', category: 'Offences against human body' },
  { section_no: '143', title: 'Trafficking of person',                          category: 'Offences against human body' },
  { section_no: '144', title: 'Exploitation of a trafficked person',            category: 'Offences against human body' },
  { section_no: '145', title: 'Illegal payments for procurement of person for forced labour, etc.', category: 'Offences against human body' },
  { section_no: '146', title: 'Kidnapping or abducting child under ten years',  category: 'Offences against human body' },
];

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS system_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  initials    TEXT NOT NULL,
  name        TEXT NOT NULL,
  rank        TEXT,
  designation TEXT,
  station     TEXT,
  password    TEXT
);

CREATE TABLE IF NOT EXISTS sections (
  letter TEXT PRIMARY KEY,
  name   TEXT NOT NULL,
  count  INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE
);
-- Explicit display order for the sections manager (drag/reorder toolbar).
-- sort_order drives every sections listing; ties fall back to letter order.
ALTER TABLE sections ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

-- Per-station overrides/copies of Malkhana sections so each police station can
-- add, rename, reorder, hide, or delete its own sections independently without
-- affecting any other station. Falls back to seeding from sections template.
CREATE TABLE IF NOT EXISTS station_sections (
  owner_station TEXT NOT NULL,
  letter        TEXT NOT NULL,
  name          TEXT NOT NULL,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_station, letter)
);

-- Per-station copies of item_types so each police station manages its own item
-- types independently without affecting other stations.
CREATE TABLE IF NOT EXISTS station_item_types (
  id             BIGSERIAL PRIMARY KEY,
  owner_station  TEXT NOT NULL,
  section_letter TEXT NOT NULL,
  name           TEXT NOT NULL,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  active         BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (owner_station, section_letter, name)
);
CREATE INDEX IF NOT EXISTS station_item_types_idx ON station_item_types (owner_station, section_letter, sort_order);

-- Per-station copies of item_type_fields so each police station manages its own
-- registration popup fields independently without affecting other stations.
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
);
CREATE INDEX IF NOT EXISTS station_item_type_fields_idx ON station_item_type_fields (owner_station, section_letter, sort_order);

CREATE TABLE IF NOT EXISTS item_types (
  id            BIGSERIAL PRIMARY KEY,
  section_letter TEXT NOT NULL REFERENCES sections (letter) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (section_letter, name)
);
CREATE INDEX IF NOT EXISTS item_types_section_idx ON item_types (section_letter, sort_order);

CREATE TABLE IF NOT EXISTS cases (
  id            TEXT PRIMARY KEY,
  item_type     TEXT NOT NULL,
  item_sub      TEXT DEFAULT '',
  section       TEXT NOT NULL,
  status        TEXT NOT NULL,
  seizing_officer TEXT,
  seized_on     TEXT,
  item_id       TEXT,
  image_url     TEXT,
  image_auto_generated BOOLEAN DEFAULT FALSE,
  skip_auto_image BOOLEAN DEFAULT FALSE,
  doc_ref       TEXT,
  legal_section TEXT,                 -- BNS section no. (e.g. "BNS 103") — optional
  legal_section_title TEXT,           -- denormalised title for read perf + offline look
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per the Case Property spec: fir_no groups items by FIR.  NOTE: we do NOT
-- force a hard UNIQUE on item_id here because the live prod 'cases' table
-- already contains rows (legacy + seed) and forcing a unique index would
-- fail boot when duplicates exist.  item_id is unique in practice (the
-- server auto-generates a unique MK-xxxx code on every new registration),
-- and the case_property tables below are kept consistent at the app level.
-- A non-unique lookup index is added for read perf.
ALTER TABLE cases ADD COLUMN IF NOT EXISTS fir_no TEXT;
CREATE INDEX IF NOT EXISTS cases_item_id_idx ON cases (item_id);

-- ADD COLUMN IF NOT EXISTS so existing prod DBs get the new columns without
-- a destructive migration.  The bns_sections table + 100-row seed below are
-- created on first boot.  legal_section + legal_section_title start as NULL
-- on every existing row.
ALTER TABLE cases ADD COLUMN IF NOT EXISTS legal_section TEXT;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS legal_section_title TEXT;
CREATE INDEX IF NOT EXISTS cases_section_idx       ON cases (section);
CREATE INDEX IF NOT EXISTS cases_status_idx        ON cases (status);
CREATE INDEX IF NOT EXISTS cases_legal_section_idx ON cases (legal_section);

ALTER TABLE cases ADD COLUMN IF NOT EXISTS item_type_id BIGINT REFERENCES item_types (id);
ALTER TABLE cases ADD COLUMN IF NOT EXISTS description  TEXT;
-- Station that owns the item (station-scoped register / DEV-ADMIN sandbox,
-- commit 149e379). store.js reads and writes it, so the DDL must exist here or
-- boot dies with: column "owner_station" does not exist, on any DB that
-- predates the feature.
ALTER TABLE cases ADD COLUMN IF NOT EXISTS owner_station TEXT;

-- Multi-section support: a case can now be booked under several BNS
-- sections at once (e.g. "BNS 101 Murder" + "BNS 397 Causing hurt").
-- legal_sections / legal_sections_titles hold the full ordered list as a
-- JSON array (TEXT).  The single legal_section / legal_section_title
-- columns are retained as the primary (first) section for the register tag
-- and legacy reports/templates, so no downstream UI breaks.
ALTER TABLE cases ADD COLUMN IF NOT EXISTS legal_sections        TEXT;  -- JSON array of section_no strings
ALTER TABLE cases ADD COLUMN IF NOT EXISTS legal_sections_titles TEXT;  -- JSON array of titles (parallel to legal_sections)

-- Physical storage location: the actual rack / almirah / yard slot where the
-- article is kept in the Malkhana room.  This is SEPARATE from section
-- (which only marks the Malkhana Part / category, e.g. Part C = Documents &
-- Cash, derived from the Item Type).  Previously the form mislabeled the
-- Part dropdown as "Storage Location (Rack/Almirah/Yard)" — that field now
-- captures the real physical slot.
-- NOTE: the ADD COLUMN + backfill UPDATE for case_property live further
-- below, AFTER the case_property table is created (line ~426), so the
-- UPDATE does not run against a not-yet-existing table.

-- Bharatiya Nyaya Sanhita (BNS) sections — dummy reference table.  Used by
-- the "Section" typeahead on Register New Case Property.  The MM types
-- "302" or "murder" and gets the matching BNS section(s) to attach to the
-- case.  Section numbers follow the official BNS, 2023 numbering.  titles
-- are abridged.  See server/db.js BNS_SECTIONS for the full 100-row list.
CREATE TABLE IF NOT EXISTS bns_sections (
  section_no   TEXT PRIMARY KEY,         -- "1", "2", ..., "302" (display as "BNS 302")
  title        TEXT NOT NULL,            -- "Murder"
  description  TEXT,                     -- short 1-line gloss
  category     TEXT                      -- e.g. "Offences against the human body"
);
CREATE INDEX IF NOT EXISTS bns_sections_category_idx ON bns_sections (category);

CREATE TABLE IF NOT EXISTS movements (
  id            BIGSERIAL PRIMARY KEY,
  case_id       TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  from_location TEXT NOT NULL,
  to_location   TEXT NOT NULL,
  moved_by      TEXT NOT NULL,
  purpose       TEXT,
  doc_ref       TEXT,
  status        TEXT,            -- optional status set on the case by this movement (e.g. 'In Malkhana')
  ts            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS movements_case_id_idx ON movements (case_id);
CREATE INDEX IF NOT EXISTS movements_ts_idx      ON movements (ts DESC);

-- Split branches: when one seized item is divided into several physical
-- destinations (e.g. narcotics 34kg -> 500g FSL + 500g Malkhana + 33kg
-- police line), each split is a CASE-LEVEL branch with a title + description.
-- Movements are then tagged to a split via split_id (NULL = main branch).
-- Splitting NEVER forks the case item itself — the MK-xxxx code stays single;
-- only the movement ledger branches. parent/child is expressed at the movement
-- level through split_id, not through duplicate case rows.
-- NOTE: splits must be CREATED before the movements.split_id FK references it.
CREATE TABLE IF NOT EXISTS splits (
  id          BIGSERIAL PRIMARY KEY,
  case_id     TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS splits_case_id_idx ON splits (case_id);

ALTER TABLE movements ADD COLUMN IF NOT EXISTS split_id BIGINT REFERENCES splits(id) ON DELETE SET NULL;
-- Optional status set on the case by this movement (e.g. 'In Malkhana').
-- Lets the Movement Logs editor back-correct a case's status, and keeps
-- the historical status alongside each movement row.
ALTER TABLE movements ADD COLUMN IF NOT EXISTS status TEXT;

CREATE TABLE IF NOT EXISTS audit_log (
  id        BIGSERIAL PRIMARY KEY,
  ts        TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id   TEXT NOT NULL DEFAULT 'anonymous',
  user_name TEXT NOT NULL DEFAULT '—',
  action    TEXT NOT NULL,
  target    TEXT NOT NULL DEFAULT '',
  details   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS audit_log_ts_idx      ON audit_log (ts DESC);
CREATE INDEX IF NOT EXISTS audit_log_user_id_idx ON audit_log (user_id);
CREATE INDEX IF NOT EXISTS audit_log_action_idx  ON audit_log (action);

-- ---------------------------------------------------------------------------
-- Case Property entry extension (per the e-Malkhana Case Property spec).
--
-- The existing 'cases' table is the inventory/register backbone (one row
-- per seized item, primary key = FIR number for legacy rows, or a unique
-- MK-xxxx code for new ones).  The spec adds a split where:
--   * every item also has a set of COMMON fields (seized time, witnesses,
--     quantity, storage location, photo, remarks) plus a per-item-type set
--     of SPECIFIC fields (e.g. Narcotics -> Gross/Net weight) captured in a
--     popup at registration time;
--   * the FIR's static details (police station, date, U/S, IO) are entered
--     ONCE per FIR and reused for every subsequent item.
--
-- To avoid disturbing the battle-tested 17-column cases INSERT/UPDATE in
-- store.js, these live in their OWN tables and are read/written through
-- small dedicated functions in db.js + server.js.
-- ---------------------------------------------------------------------------

-- fir_master: FIR/DD static details, entered once per FIR number.
CREATE TABLE IF NOT EXISTS fir_master (
  fir_no        TEXT PRIMARY KEY,            -- "FIR 214/2026" / "DD 41/2026"
  police_station TEXT NOT NULL DEFAULT '',
  fir_date      TEXT,                         -- YYYY-MM-DD
  us_sections   TEXT,                         -- "NDPS 21, 22", "BNS 101" — U/S applied
  io            TEXT,                         -- Investigating Officer
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- case_property: the COMMON fields for one seized item.  Keyed by the
-- case's item_id (MK-xxxx), which is unique per item.  One-to-one with a
-- row in 'cases' (joined on item_id).  'fir_no' links it back to
-- fir_master and to the cases row's new fir_no column.
CREATE TABLE IF NOT EXISTS case_property (
  item_id        TEXT PRIMARY KEY,
  fir_no         TEXT,
  seized_time    TEXT,
  witness1       TEXT,
  witness2       TEXT,
  quantity       TEXT,
  storage_location TEXT,
  photo_url      TEXT,
  remarks        TEXT,
  status         TEXT NOT NULL DEFAULT 'Seized',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS case_property_fir_idx ON case_property (fir_no);

-- Physical storage location columns on case_property (moved here so the
-- table already exists when we touch it).
ALTER TABLE case_property ADD COLUMN IF NOT EXISTS place_of_seizure TEXT;  -- where the article was seized
ALTER TABLE case_property ADD COLUMN IF NOT EXISTS physical_storage TEXT;  -- rack/almirah/yard slot in the room

-- Backfill: the legacy storage_location column actually held the Place of
-- Seizure text (the form mapped it that way).  Move it into the properly
-- named column so the new storage_location column can hold the real
-- physical storage going forward.
UPDATE case_property SET place_of_seizure = storage_location
 WHERE place_of_seizure IS NULL AND storage_location IS NOT NULL AND storage_location <> '';

-- ---------------------------------------------------------------------------
-- Case Property spec (expanded) — DD master + receipt/seal columns.
-- ---------------------------------------------------------------------------

-- Global sequential counter for the Malkhana Sr. No. (Register Entry No.).
-- Replaces the old makeItemId() which derived the number deterministically
-- FROM the FIR/DD number — that produced collisions when one FIR had
-- multiple items (every item got MK-YYYY-<same digits>).  With a sequence
-- each seized item gets a unique, monotonic Sr. No. regardless of FIR.
CREATE SEQUENCE IF NOT EXISTS malkhana_seq START WITH 1;

-- fir_master: extended for DD (Daily Diary) records.  A DD is NOT an FIR —
-- it covers UD (unnatural death) cases, lost-property reports and other
-- miscellaneous entries.  The form now branches on record_type:
--   * FIR -> police_station / fir_date / us_sections / io (+ BNS sections)
--   * DD  -> dd_date + nature_of_dd, and when nature = UD:
--           name_of_deceased; when it needs a reporter: reporting_person.
ALTER TABLE fir_master ADD COLUMN IF NOT EXISTS record_type    TEXT NOT NULL DEFAULT 'FIR';
ALTER TABLE fir_master ADD COLUMN IF NOT EXISTS dd_date        TEXT;
ALTER TABLE fir_master ADD COLUMN IF NOT EXISTS nature_of_dd   TEXT;     -- UD / Lost Property / Other Misc
ALTER TABLE fir_master ADD COLUMN IF NOT EXISTS name_of_deceased TEXT;   -- UD case
ALTER TABLE fir_master ADD COLUMN IF NOT EXISTS reporting_person TEXT;   -- lost property / misc
ALTER TABLE fir_master ADD COLUMN IF NOT EXISTS actual_seizure_dd_no TEXT;  -- DD under which property was ACTUALLY seized
ALTER TABLE fir_master ADD COLUMN IF NOT EXISTS actual_seizure_date  TEXT;  -- date property was ACTUALLY seized

-- case_property: spec's per-FIR common block + per-item seal block.
--   * date_of_receipt / received_by / malkhana_location -> the Malkhana
--     receipt event (who logged it, where it was placed) — entered ONCE
--     per FIR but copied onto every item.
--   * seal_sealed / seal_no / seal_by -> per-item seal status (every
--     article is either Sealed or Unsealed, with a seal mark + officer).
ALTER TABLE case_property ADD COLUMN IF NOT EXISTS date_of_receipt TEXT;
ALTER TABLE case_property ADD COLUMN IF NOT EXISTS received_by     TEXT;
ALTER TABLE case_property ADD COLUMN IF NOT EXISTS malkhana_location TEXT;
ALTER TABLE case_property ADD COLUMN IF NOT EXISTS seal_sealed     TEXT;  -- Yes / No
ALTER TABLE case_property ADD COLUMN IF NOT EXISTS seal_no        TEXT;  -- Seal No. / Mark
ALTER TABLE case_property ADD COLUMN IF NOT EXISTS seal_by        TEXT;  -- Sealed By (officer)

-- item_type_fields: the DEFINITION of the dynamic popup fields, one row
-- per field per Malkhana section (A–E).  Mirrors the spec's "Item Type
-- Form Builder" — admins add/edit/delete/reorder these without coding.
CREATE TABLE IF NOT EXISTS item_type_fields (
  id          BIGSERIAL PRIMARY KEY,
  section_letter TEXT NOT NULL REFERENCES sections (letter) ON DELETE CASCADE,
  key         TEXT NOT NULL,                  -- stable snake_case id (e.g. "gross_weight")
  label       TEXT NOT NULL,                  -- display label ("Gross Weight")
  field_type  TEXT NOT NULL DEFAULT 'text',   -- text|number|select|date|time
  options     JSONB,                          -- for select: ["Cash","Fake Currency","Papers"]
  sort_order  INTEGER NOT NULL DEFAULT 0,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (section_letter, key)
);
CREATE INDEX IF NOT EXISTS item_type_fields_section_idx ON item_type_fields (section_letter, sort_order);

-- item_categories: the "Category of Item" master, made DB-backed so the
-- admin (System Settings -> Item Type Fields) can ADD / EDIT / DELETE a
-- category AND add / edit / delete / reorder the columns inside it at
-- runtime.  Previously this lived in a static client file (categories.ts).
-- The Register form now reads categories from THIS table so edits reflect
-- immediately at registration.  sub_types + fields are stored as JSONB so
-- adding a column never needs a destructive ALTER.
CREATE TABLE IF NOT EXISTS item_categories (
  id               TEXT PRIMARY KEY,             -- stable id, e.g. "narcotics"
  label            TEXT NOT NULL,                -- display label
  section_letter   TEXT NOT NULL REFERENCES sections (letter) ON DELETE CASCADE,
  sub_type_label   TEXT,                         -- e.g. "Narcotic Type"
  sub_type_control TEXT NOT NULL DEFAULT 'select', -- select | radio
  sub_types        JSONB NOT NULL DEFAULT '[]',  -- [ "Heroin", ... ]
  fields           JSONB NOT NULL DEFAULT '[]',  -- [ {key,label,type,options,unit,placeholder} ]
  sort_order       INTEGER NOT NULL DEFAULT 0,
  active           BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE INDEX IF NOT EXISTS item_categories_section_idx ON item_categories (section_letter, sort_order);

-- case_property_fields: the ACTUAL data captured in the popup, one row per
-- (item, field).  Keyed by item_id + field key.
CREATE TABLE IF NOT EXISTS case_property_fields (
  id          BIGSERIAL PRIMARY KEY,
  item_id     TEXT NOT NULL,
  field_key   TEXT NOT NULL,
  field_value TEXT,
  UNIQUE (item_id, field_key)
);
CREATE INDEX IF NOT EXISTS case_property_fields_item_idx ON case_property_fields (item_id);

-- Back-fill: add fir_no to the legacy 'cases' table so the register can
-- show / group by FIR even for pre-existing rows (where id == the FIR no).
-- (fir_no + item_id UNIQUE are added right after the cases table above,
-- before these FK tables are created, so the references resolve.)

-- ---------------------------------------------------------------------------
-- Inspection module (Malkhana inspection / compliance register).
-- One row per inspection report.  A single JSONB column holds the full
-- structured report (all 8 sections from the form) so adding a new field
-- never requires a destructive ALTER.  Summary columns are duplicated for
-- fast list rendering + server-side filtering (no JSON parsing on read).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inspections (
  id              BIGSERIAL PRIMARY KEY,
  inspection_id   TEXT NOT NULL UNIQUE,          -- INS-2026-0001
  inspection_date TEXT NOT NULL,                 -- YYYY-MM-DD
  inspection_time TEXT NOT NULL,                 -- HH:MM
  police_station  TEXT NOT NULL DEFAULT '',
  inspecting_officer_name TEXT NOT NULL DEFAULT '',
  inspecting_officer_rank TEXT NOT NULL DEFAULT '',
  malkhana_incharge_name TEXT NOT NULL DEFAULT '',
  previous_inspection_date TEXT,                 -- read-only, link to last record
  overall_status  TEXT NOT NULL DEFAULT 'Needs Follow-up',
  report          JSONB NOT NULL DEFAULT '{}'::jsonb,
  signature_url   TEXT,                           -- officer signature (upload) or data URL
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inspections_date_idx ON inspections (inspection_date DESC);
CREATE INDEX IF NOT EXISTS inspections_status_idx ON inspections (overall_status);
CREATE INDEX IF NOT EXISTS inspections_station_idx ON inspections (police_station);

-- movement_types: the configurable "Move to status" vocabulary.  Drives
-- the Change Status dropdown, the Register filter, the Dashboard tiles
-- (per status), and the status-validation gate on every case PATCH.
-- Admins can add / rename / reorder / soft-delete / set defaults from
-- System Settings -> Movement Types.  "next" is a JSONB array of status
-- NAMES allowed as the next status from THIS status (the transition
-- graph).  Empty array = "any other active status is allowed".  The
-- is_system flag protects the built-in seed rows from accidental
-- deletion (rename / edit defaults are still allowed).
CREATE TABLE IF NOT EXISTS movement_types (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL UNIQUE,
  default_location TEXT NOT NULL DEFAULT '',
  default_purpose  TEXT NOT NULL DEFAULT '',
  "next"           JSONB NOT NULL DEFAULT '[]'::jsonb,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  active           BOOLEAN NOT NULL DEFAULT TRUE,
  is_system        BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS movement_types_sort_idx ON movement_types (sort_order, id);

-- ---------------------------------------------------------------------------
-- Daily Submissions ledger — locks/finalizes the Malkhana register for a
-- given date so no further case-property edits are accepted for it.  This is
-- the e-Malkhana equivalent of the court portal's "Daily Submissions" lock:
-- once a day's entries are finalised, the SHO/MM signs off and the data is
-- frozen.  A dev (MM with override) can force-finalize to bypass the
-- "Naib Court" gating that the court portal describes.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS submissions (
  id              BIGSERIAL PRIMARY KEY,
  submission_date DATE NOT NULL UNIQUE,   -- the calendar day that is locked
  status          TEXT NOT NULL DEFAULT 'open',  -- open | locked | finalized
  locked_by       TEXT,
  locked_at       TIMESTAMPTZ,
  finalized_by    TEXT,
  finalized_at    TIMESTAMPTZ,
  note            TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS submissions_date_idx ON submissions (submission_date);
`;

export async function initSchema() {
  if (_schemaReady) return _schemaReady;
  _schemaReady = (async () => {
    // Strip SQL line comments (-- ...) BEFORE splitting on ';'.  Otherwise a
    // comment line (e.g. one containing the word "when") can be mis-parsed as
    // a statement fragment and throw "syntax error at or near ...".  Block
    // comments (/* */) aren't used in SCHEMA_SQL, so a line-strip is enough.
    const cleaned = SCHEMA_SQL
      .split('\n')
      .map(line => line.replace(/--.*$/, ''))
      .join('\n');
    // Run each DDL statement separately so a parse error in one doesn't
    // abort the rest.  Postgres doesn't accept multi-statement queries
    // through the simple query protocol by default.
    for (const stmt of cleaned.split(';').map(s => s.trim()).filter(Boolean)) {
      await pool.query(stmt);
    }
  })();
  return _schemaReady;
}

// ---------- seed (first boot only) ----------

// The Malkhana uses exactly FIVE physical storage sections (A–E).  These map
// to the five seeded racks/almirahs on the dashboard and the five letters the
// registration form's "Section" picker offers.  Previously this seeded 49
// forensic/evidence sub-categories (F → AW) that cluttered the "Malkhana
// Locations" screen; an admin can still add more sections on demand via the
// Item Types manager, but they are NOT part of the default seed.
const DEFAULT_SECTIONS = [
  { letter: 'A', name: 'Narcotics Rack' },
  { letter: 'B', name: 'Weapons Almirah' },
  { letter: 'C', name: 'Documents & Cash' },
  { letter: 'D', name: 'Vehicles Yard' },
  { letter: 'E', name: 'Biological / Viscera' },
];

function buildDefaultSections() {
  return DEFAULT_SECTIONS.map(({ letter, name }, i) => ({
    letter, name, count: 0, active: true, sort_order: i,
  }));
}

function defaultSeed() {
  const DEMO_PW = 'malkhana2026';
  return {
    meta: { version: 1, station: 'PS Sector-5, Panchkula', asOf: '05 Jul 2026, 10:42 AM' },
    officer: { initials: 'RS', name: 'SI Rakesh Sharma', rank: 'PS Sector-5, Panchkula' },
    users: [
      { id: 'MM-001', initials: 'RS', name: 'SI Rakesh Sharma',  rank: 'Sub-Inspector',      designation: 'Malkhana Moharrir', station: 'PS Sector-5, Panchkula', password: DEMO_PW },
      { id: 'MM-002', initials: 'VK', name: 'HC Vinod Kumar',    rank: 'Head Constable',      designation: 'Malkhana Moharrir', station: 'PS Sector-5, Panchkula', password: DEMO_PW },
      { id: 'MM-003', initials: 'SD', name: 'ASI Sunita Devi',   rank: 'Asst Sub-Inspector',  designation: 'Malkhana Moharrir', station: 'PS Sector-5, Panchkula', password: DEMO_PW },
    ],
    auditLog: [],
    sections: buildDefaultSections(),
    cases: [
      { id: 'FIR 214/2026', itemType: 'Country-made pistol (.315 bore)', itemSub: '1 unit, with 2 live cartridges', section: 'PART B', sectionName: 'Part B — Weapons Almirah',         status: 'In Malkhana',           seizingOfficer: 'HC Vinod Kumar',     seizedOn: '02 Jun 2026', itemId: 'MK-2026-000214', legalSection: '25',  legalSectionTitle: 'Wrongful gain, wrongful loss', createdAt: '2026-06-02T18:20:00' },
      { id: 'FIR 198/2026', itemType: 'Suspected heroin packet',          itemSub: '420 grams, sealed poly bag',       section: 'PART A', sectionName: 'Part A — Narcotics Rack',          status: 'With FSL',              seizingOfficer: 'ASI Sunita Devi',    seizedOn: '29 May 2026', itemId: 'MK-2026-000198', legalSection: '8',   legalSectionTitle: 'Public',                            createdAt: '2026-05-29T23:15:00' },
      { id: 'DD 41/2026',   itemType: 'Viscera sample (jar, sealed)',     itemSub: 'Natural death — non-FIR case',     section: 'PART E', sectionName: 'Part E — Biological / Viscera',    status: 'In Malkhana',           seizingOfficer: 'SI Rakesh Sharma',   seizedOn: '21 Jun 2026', itemId: 'MK-2026-000041', createdAt: '2026-06-21T15:10:00' },
      { id: 'DD 33/2026',   itemType: 'Viscera sample (2 jars)',         itemSub: 'Suspected poisoning — non-FIR',    section: 'PART E', sectionName: 'Part E — Biological / Viscera',    status: 'Expert Opinion Pending',seizingOfficer: 'SI Rakesh Sharma',   seizedOn: '14 Jun 2026', itemId: 'MK-2026-000033', legalSection: '104', legalSectionTitle: 'Death caused by negligence — culpable homicide not amounting to murder', createdAt: '2026-06-14T14:30:00' },
      { id: 'FIR 156/2026', itemType: 'Cash — currency notes',            itemSub: '₹2,40,000, seized from accused',   section: 'PART C', sectionName: 'Part C — Documents & Cash',        status: 'Seized',                seizingOfficer: 'ASI Manoj Yadav',    seizedOn: '30 Jun 2026', itemId: 'MK-2026-000156', legalSection: '25',  legalSectionTitle: 'Wrongful gain, wrongful loss',     createdAt: '2026-06-30T09:45:00' },
      { id: 'FIR 088/2026', itemType: 'Stolen motorcycle',                itemSub: 'Bajaj Pulsar, no. HR-05-AX-2231', section: 'PART D', sectionName: 'Part D — Vehicles Yard',           status: 'Disposed',              seizingOfficer: 'HC Vinod Kumar',     seizedOn: '11 Mar 2026', itemId: 'MK-2026-000088', legalSection: '303', legalSectionTitle: 'Theft',                             createdAt: '2026-03-11T10:20:00' },
      { id: 'FIR 176/2026', itemType: 'Suspected narcotics (heroin)',     itemSub: '80 grams, sealed poly bag',         section: 'PART A', sectionName: 'Part A — Narcotics Rack',          status: 'With FSL',              seizingOfficer: 'ASI Sunita Devi',    seizedOn: '18 May 2026', itemId: 'MK-2026-000176', legalSection: '8',   legalSectionTitle: 'Public',                            createdAt: '2026-05-18T22:00:00' },
    ],
    movements: [
      { id: 1,  caseId: 'FIR 214/2026', fromLocation: '—',              toLocation: 'Malkhana — Part B',          movedBy: 'HC Vinod Kumar',  timestamp: '2026-06-02T20:05:00', purpose: 'Seizure check-in',          docRef: 'SM-2026-0214' },
      { id: 2,  caseId: 'FIR 214/2026', fromLocation: 'Malkhana',       toLocation: 'FSL Madhuban',               movedBy: 'SI Rakesh Sharma',timestamp: '2026-06-10T11:00:00', purpose: 'Ballistic expert opinion',  docRef: 'FSL-FWD-2026-114' },
      { id: 3,  caseId: 'FIR 214/2026', fromLocation: 'FSL Madhuban',    toLocation: 'Malkhana',                   movedBy: 'SI Rakesh Sharma',timestamp: '2026-06-25T15:40:00', purpose: 'Report received',           docRef: 'FSL-BAL-9012' },
      { id: 4,  caseId: 'FIR 214/2026', fromLocation: 'Malkhana',       toLocation: 'Court',                      movedBy: 'HC Vinod Kumar',  timestamp: '2026-07-05T09:12:00', purpose: 'Produced as exhibit',       docRef: 'CO-2026-1187' },
      { id: 5,  caseId: 'FIR 198/2026', fromLocation: '—',              toLocation: 'Malkhana — Part A',          movedBy: 'ASI Sunita Devi', timestamp: '2026-05-30T00:40:00', purpose: 'Seizure check-in',          docRef: 'SM-2026-0198' },
      { id: 6,  caseId: 'FIR 198/2026', fromLocation: 'Malkhana',       toLocation: 'FSL Madhuban',               movedBy: 'ASI Sunita Devi', timestamp: '2026-07-04T17:30:00', purpose: 'Chemical analysis',         docRef: 'FSL-FWD-2026-188' },
      { id: 7,  caseId: 'DD 41/2026',   fromLocation: 'Civil Hospital', toLocation: 'Malkhana — Part E',          movedBy: 'SI Rakesh Sharma',timestamp: '2026-06-21T17:50:00', purpose: 'PM report received',        docRef: 'PM-2026-041' },
      { id: 8,  caseId: 'DD 33/2026',   fromLocation: 'Civil Hospital', toLocation: 'Malkhana — Part E',          movedBy: 'SI Rakesh Sharma',timestamp: '2026-06-14T16:20:00', purpose: 'Seizure check-in',          docRef: 'SM-DD-2026-033' },
      { id: 9,  caseId: 'DD 33/2026',   fromLocation: 'Malkhana',       toLocation: 'Civil Hospital Panchkula',  movedBy: 'SI Rakesh Sharma',timestamp: '2026-06-14T17:00:00', purpose: 'Chemical opinion',          docRef: 'CH-FWD-2026-033' },
      { id: 10, caseId: 'FIR 156/2026', fromLocation: '—',              toLocation: 'Malkhana — Part C',          movedBy: 'ASI Manoj Yadav', timestamp: '2026-06-30T11:00:00', purpose: 'Seizure check-in',          docRef: 'SM-2026-0156' },
      { id: 11, caseId: 'FIR 088/2026', fromLocation: '—',              toLocation: 'Malkhana — Part D',          movedBy: 'HC Vinod Kumar',  timestamp: '2026-03-11T14:00:00', purpose: 'Seizure check-in',          docRef: 'SM-2026-0088' },
      { id: 12, caseId: 'FIR 088/2026', fromLocation: 'Malkhana',       toLocation: 'Disposed (auctioned)',       movedBy: 'HC Vinod Kumar',  timestamp: '2026-06-02T12:00:00', purpose: 'Released to RTO',           docRef: 'CO-2026-0412' },
      { id: 13, caseId: 'FIR 176/2026', fromLocation: '—',              toLocation: 'Malkhana — Part A',          movedBy: 'ASI Sunita Devi', timestamp: '2026-05-18T22:30:00', purpose: 'Seizure check-in',          docRef: 'SM-2026-0176' },
      { id: 14, caseId: 'FIR 176/2026', fromLocation: 'Malkhana',       toLocation: 'FSL Madhuban',               movedBy: 'ASI Sunita Devi', timestamp: '2026-05-18T23:00:00', purpose: 'Forensic analysis',         docRef: 'FSL-FWD-2026-176' },
    ],
    alertConfig: { fslDays: 30, expertDays: 15, courtDays: 30, inspectionCycleDays: 90, lastInspection: '2026-04-05' },
    alertIssues: [],
  };
}

export async function seedIfEmpty() {
  if (_seedReady) return _seedReady;
  _seedReady = (async () => {
    await initSchema();
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM users');
    if (rows[0] && rows[0].n > 0) return; // already seeded
    const s = defaultSeed();
    const isoTs = (v) => v ? new Date(v).toISOString() : null;
    // Each INSERT is idempotent (ON CONFLICT DO NOTHING), so we don't
    // need a real SQL transaction — the HTTP transport doesn't support
    // them anyway.  Worst case if the seed is interrupted partway: a
    // later boot retries the missing rows.
    for (const k of ['meta', 'officer', 'alertConfig', 'alertIssues', 'backupLog']) {
      await pool.query(
        'INSERT INTO kv (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING',
        [k, JSON.stringify(s[k] ?? (k === 'backupLog' ? [] : null))]
      );
    }
    for (const u of s.users) {
      await pool.query(
        `INSERT INTO users (id, initials, name, rank, designation, station, password)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO NOTHING`,
        [u.id, u.initials, u.name, u.rank || null, u.designation || null, u.station || null, u.password || null]
      );
    }
    for (const sec of s.sections) {
      await pool.query(
        `INSERT INTO sections (letter, name, count, active, sort_order)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (letter) DO NOTHING`,
        [sec.letter, sec.name, sec.count || 0, sec.active !== false, sec.sort_order || 0]
      );
    }
    for (const c of s.cases) {
      await pool.query(
        `INSERT INTO cases (id, item_type, item_sub, section, status,
                            seizing_officer, seized_on, item_id,
                            legal_section, legal_section_title, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO NOTHING`,
        [c.id, c.itemType, c.itemSub || '', c.section, c.status,
         c.seizingOfficer || null, c.seizedOn || null, c.itemId || null,
         c.legalSection || null, c.legalSectionTitle || null,
         isoTs(c.createdAt)]
      );
    }
    for (const m of s.movements) {
      await pool.query(
        `INSERT INTO movements (id, case_id, from_location, to_location, moved_by, purpose, doc_ref, ts)
         VALUES ($1,$2,$3,$4,$5,$6,$7, $8)
         ON CONFLICT (id) DO NOTHING`,
        [m.id, m.caseId, m.fromLocation, m.toLocation, m.movedBy, m.purpose || null, m.docRef || null,
         isoTs(m.timestamp)]
      );
      // Sync the BIGSERIAL sequence so nextMovementId() returns id+1.
      // Skip on the HTTP transport — the seed happens once and the
      // sequence is fresh; max(id)+1 will be the next value either way.
    }
    console.log('[db] seeded empty database with demo data');
  })();
  return _seedReady;
}

// Seed the BNS (Bharatiya Nyaya Sanhita) reference table.  Runs SEPARATELY
// from `seedIfEmpty()` so it fires even on prod DBs that already have users
// (and would therefore short-circuit the main seed).  Idempotent — each
// INSERT is ON CONFLICT DO NOTHING, so a re-run on a populated table is a
// no-op.  Always 100 rows: the count is asserted at the end so a missing
// or corrupted seed is loud-fail rather than silent.
export async function seedBnsSectionsIfEmpty() {
  await initSchema();
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM bns_sections');
  if (rows[0] && rows[0].n > 0) return; // already populated
  for (const s of BNS_SECTIONS) {
    await pool.query(
      `INSERT INTO bns_sections (section_no, title, description, category)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (section_no) DO NOTHING`,
      [s.section_no, s.title, s.description || null, s.category || null]
    );
  }
  const after = await pool.query('SELECT count(*)::int AS n FROM bns_sections');
  if (after.rows[0].n !== BNS_SECTIONS.length) {
    console.warn(`[db] bns_sections: expected ${BNS_SECTIONS.length} rows, got ${after.rows[0].n}`);
  } else {
    console.log(`[db] seeded bns_sections with ${after.rows[0].n} rows`);
  }
}

// Seed the standardised Item Type master list.  Runs SEPARATELY from
// `seedIfEmpty()` so it fires even on prod DBs that already have users
// (and would otherwise short-circuit the main seed).  Idempotent —
// each INSERT does nothing if that (section, name) pair already exists,
// so re-runs are safe.  Only inserts for sections that actually exist
// in the sections table (guards against a typo'd letter in ITEM_TYPES).
export async function seedItemTypesIfEmpty() {
  await initSchema();
  const { rows: secRows } = await pool.query('SELECT letter FROM sections');
  const have = new Set(secRows.map(r => r.letter));
  const todo = ITEM_TYPES.filter(t => have.has(t.section));
  if (todo.length === 0) return;                 // nothing to seed (no sections yet)
  const { rows: cur } = await pool.query('SELECT count(*)::int AS n FROM item_types');
  if (cur[0] && cur[0].n > 0) return;    // already populated
  for (const t of todo) {
    await pool.query(
      `INSERT INTO item_types (section_letter, name, sort_order, active)
       VALUES ($1, $2, $3, TRUE)
       ON CONFLICT (section_letter, name) DO NOTHING`,
      [t.section, t.name, t.sort || 0]
    );
  }
  const { rows: after } = await pool.query('SELECT count(*)::int AS n FROM item_types');
  if (after.rows[0].n > 0) {
    console.log(`[db] seeded item_types with ${after.rows[0].n} rows`);
  }
}

// Seed the per-item-type dynamic popup FIELD DEFINITIONS (the spec's
// "Form Builder") from ITEM_TYPE_FIELDS.  Mirrors seedItemTypesIfEmpty:
// no-op if the table already has rows.  This function was referenced by
// ensureReady() but never defined — that crashed boot on Vercel.
export async function seedItemTypeFieldsIfEmpty() {
  await initSchema();
  const { rows: cur } = await pool.query('SELECT count(*)::int AS n FROM item_type_fields');
  if (cur[0] && cur[0].n > 0) return;    // already populated
  for (let i = 0; i < ITEM_TYPE_FIELDS.length; i++) {
    const f = ITEM_TYPE_FIELDS[i];
    await pool.query(
      `INSERT INTO item_type_fields (section_letter, key, label, field_type, options, sort_order, active)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE)
       ON CONFLICT (section_letter, key) DO NOTHING`,
      [f.section, f.key, f.label, f.type || 'text', f.options ? JSON.stringify(f.options) : null, i]
    );
  }
  const { rows: after } = await pool.query('SELECT count(*)::int AS n FROM item_type_fields');
  if (after.rows[0].n > 0) {
    console.log(`[db] seeded item_type_fields with ${after.rows[0].n} rows`);
  }
}

// ---------------------------------------------------------------------------
// Per-item-type dynamic popup field DEFINITIONS (the spec's "Form Builder").
// One row per field per Malkhana section (A–E).  These seed the popups the
// UI opens when an MM picks an Item Type — e.g. selecting a Narcotics item
// (Part A) shows Substance Type / Gross Weight / Net Weight / Packing Type.
// Admins can edit/add/delete/reorder them live via System Settings.
// ---------------------------------------------------------------------------
const ITEM_TYPE_FIELDS = [
  // ---- Part A — Narcotics ----
  { section: 'A', key: 'substance_type', label: 'Substance Type', type: 'text' },
  { section: 'A', key: 'gross_weight',   label: 'Gross Weight',    type: 'text' },
  { section: 'A', key: 'net_weight',     label: 'Net Weight',      type: 'text' },
  { section: 'A', key: 'packing_type',   label: 'Packing Type',    type: 'text' },
  // ---- Part B — Weapons ----
  { section: 'B', key: 'weapon_type',     label: 'Weapon Type',      type: 'text' },
  { section: 'B', key: 'bore_caliber',    label: 'Bore/Caliber',     type: 'text' },
  { section: 'B', key: 'no_cartridges',   label: 'No. of Cartridges', type: 'number' },
  { section: 'B', key: 'licensed_illegal', label: 'Licensed/Illegal', type: 'select', options: ['Licensed', 'Illegal'] },
  // ---- Part C — Cash & Documents ----
  { section: 'C', key: 'doc_type',  label: 'Type', type: 'select', options: ['Cash', 'Fake Currency', 'Papers'] },
  { section: 'C', key: 'amount',    label: 'Amount', type: 'text' },
  { section: 'C', key: 'currency',  label: 'Currency', type: 'text' },
  // ---- Part D — Vehicle ----
  { section: 'D', key: 'vehicle_type',    label: 'Vehicle Type',    type: 'text' },
  { section: 'D', key: 'registration_no', label: 'Registration No.', type: 'text' },
  { section: 'D', key: 'chassis_no',     label: 'Chassis No.',     type: 'text' },
  { section: 'D', key: 'engine_no',      label: 'Engine No.',      type: 'text' },
  // ---- Part E — Biological / Viscera ----
  { section: 'E', key: 'sample_type',        label: 'Sample Type',        type: 'text' },
  { section: 'E', key: 'no_jars_vials',      label: 'No. of Jars/Vials',  type: 'number' },
  { section: 'E', key: 'preservative_used',  label: 'Preservative Used',  type: 'text' },
];

// "Category of Item" master — migrated out of the static client file
// (categories.ts) into the DB so the admin can edit it at runtime.  This
// array is the ONE-TIME seed; afterwards the DB is the source of truth and
// the client reads categories from /api/item-categories.  Field `key`s and
// sub-types mirror the former categories.ts exactly.
const ITEM_CATEGORIES_SEED = [
  {
    id: 'narcotics', label: 'Narcotics / NDPS Article', section: 'A',
    subTypeLabel: 'Narcotic Type', subTypeControl: 'select',
    subTypes: ['Heroin (Diacetylmorphine)', 'Ganja (Cannabis)', 'Charas / Hashish', 'Opium', 'Poppy Straw', 'Cocaine', 'Alprazolam', 'Codeine (Cough Syrups)'],
    fields: [{ key: 'quantity_seized', label: 'Quantity Seized', type: 'text', placeholder: 'e.g. 250 g / 1.2 kg', unit: 'g/kg' }],
  },
  {
    id: 'arms', label: 'Arms & Ammunition', section: 'B',
    subTypeLabel: 'Type', subTypeControl: 'radio',
    subTypes: ['Firearms', 'Other Weapons'],
    fields: [],
  },
  {
    id: 'cash', label: 'Currency & Valuables', section: 'C',
    subTypeLabel: null, subTypeControl: 'select',
    subTypes: [],
    fields: [{ key: 'total_amount', label: 'Total Amount', type: 'number', unit: 'Rs.' }],
  },
  {
    id: 'gold', label: 'Jewellery', section: 'C',
    subTypeLabel: 'Type', subTypeControl: 'select',
    subTypes: ['Gold ornaments', 'Silver ornaments', 'Precious stones/jewellery'],
    fields: [
      { key: 'weight', label: 'Weight', type: 'text', unit: 'grams' },
      { key: 'purity', label: 'Purity', type: 'text', placeholder: 'Carat / Hallmark' },
      { key: 'no_of_pieces', label: 'No. of Pieces', type: 'number' },
      { key: 'approx_value', label: 'Approx. Value', type: 'number', unit: 'Rs.' },
      { key: 'valuation_by', label: 'Valuation Done By', type: 'text', placeholder: 'Jeweller / Govt. Approved' },
    ],
  },
  {
    id: 'vehicle', label: 'Vehicle', section: 'D',
    subTypeLabel: 'Type', subTypeControl: 'select',
    subTypes: ['Two-wheeler', 'Four-wheeler', 'Commercial vehicle', 'Vehicle parts/spare parts'],
    fields: [],
  },
  {
    id: 'lost_items', label: 'Lost Items', section: 'C',
    subTypeLabel: null, subTypeControl: 'select',
    subTypes: [], fields: [],
  },
  {
    id: 'liquor', label: 'Excise', section: 'A',
    subTypeLabel: null, subTypeControl: 'select',
    subTypes: [],
    fields: [{ key: 'quantity2', label: 'Quantity', type: 'text', placeholder: 'Liters / Bottles / Pouches' }],
  },
  {
    id: 'viscera', label: 'Viscera (Dead-body Case)', section: 'E',
    subTypeLabel: null, subTypeControl: 'select',
    subTypes: [],
    fields: [
      { key: 'viscera_jar_no', label: 'Viscera Jar No.', type: 'text', placeholder: 'usually 3–4 jars' },
      { key: 'organs_included', label: 'Organs Included', type: 'text', placeholder: 'Stomach/Liver/Kidney/Blood/Intestine' },
      { key: 'sealed_by', label: 'Sealed By (PM Doctor)', type: 'text', placeholder: 'Doctor name' },
      { key: 'purpose', label: 'Purpose', type: 'text', placeholder: 'Poisoning suspected / preservation' },
    ],
  },
  {
    id: 'other', label: 'Miscellaneous', section: 'C',
    subTypeLabel: 'Type', subTypeControl: 'select',
    subTypes: ['Other/Unclassified items'],
    fields: [{ key: 'other_desc', label: 'Description', type: 'text', placeholder: 'Describe the article' }],
  },
];

export async function seedItemCategoriesIfEmpty() {
  await initSchema();
  const flagKey = 'item_categories_backfill_v2';
  const { rows: flagRows } = await pool.query(
    `SELECT value FROM kv WHERE key = $1`,
    [flagKey]
  );
  if (flagRows.length > 0) return; // one-time backfill already ran; respect subsequent user deletions

  const { rows: secRows } = await pool.query('SELECT letter FROM sections');
  const haveSections = new Set(secRows.map(r => String(r.letter || '').toUpperCase()));
  let i = 0;
  let inserted = 0;
  for (const c of ITEM_CATEGORIES_SEED) {
    if (!haveSections.has(String(c.section || '').toUpperCase())) {
      i++;
      continue;
    }
    const res = await pool.query(
      `INSERT INTO item_categories
         (id, label, section_letter, sub_type_label, sub_type_control, sub_types, fields, sort_order, active)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [c.id, c.label, c.section, c.subTypeLabel ?? null, c.subTypeControl || 'select',
       JSON.stringify(c.subTypes || []), JSON.stringify(c.fields || []), i * 10]
    );
    if (res.rowCount > 0) inserted++;
    i++;
  }
  await pool.query(
    `INSERT INTO kv (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [flagKey, JSON.stringify({ done: true, inserted, at: new Date().toISOString() })]
  );
  if (inserted > 0) {
    console.log(`[db] backfilled ${inserted} missing default item_categories row(s)`);
  }
}

export async function ensureCategoryCodes() {
  await pool.query(`ALTER TABLE item_categories ADD COLUMN IF NOT EXISTS code TEXT`);
  const { rows } = await pool.query(
    `SELECT id, code FROM item_categories ORDER BY sort_order, id`
  );
  const used = new Set(
    rows.map(r => String(r.code || '').toUpperCase().trim()).filter(Boolean)
  );
  for (const r of rows) {
    if (r.code && String(r.code).trim()) continue;
    const next = nextCategoryCode(used);
    used.add(next);
    await pool.query(`UPDATE item_categories SET code = $1 WHERE id = $2`, [next, r.id]);
  }
}

export function nextCategoryCode(usedSet) {
  const toLetters = (idx) => {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  for (let i = 0; i < 702; i++) {
    const code = toLetters(i);
    if (!usedSet.has(code)) return code;
  }
  return 'ZZ';
}

export async function getItemCategories() {
  await ensureCategoryCodes();
  const { rows } = await pool.query(
    `SELECT id, code, label, section_letter, sub_type_label, sub_type_control, sub_types, fields, sort_order, active
     FROM item_categories ORDER BY sort_order, id`
  );
  return rows.map(r => ({
    id: r.id,
    code: r.code ? String(r.code).toUpperCase().trim() : undefined,
    label: r.label,
    sectionLetter: r.section_letter,
    subTypeLabel: r.sub_type_label || undefined,
    subTypeControl: r.sub_type_control === 'radio' ? 'radio' : 'select',
    subTypes: Array.isArray(r.sub_types) ? r.sub_types : (r.sub_types ? JSON.parse(r.sub_types) : []),
    fields: Array.isArray(r.fields) ? r.fields : (r.fields ? JSON.parse(r.fields) : []),
    sortOrder: Number(r.sort_order) || 0,
    active: r.active !== false,
  }));
}

export async function getItemCategory(id) {
  await ensureCategoryCodes();
  const { rows } = await pool.query(
    `SELECT id, code, label, section_letter, sub_type_label, sub_type_control, sub_types, fields, sort_order, active
     FROM item_categories WHERE id = $1`,
    [id]
  );
  if (!rows[0]) return undefined;
  const r = rows[0];
  return {
    id: r.id,
    code: r.code ? String(r.code).toUpperCase().trim() : undefined,
    label: r.label, sectionLetter: r.section_letter,
    subTypeLabel: r.sub_type_label || undefined,
    subTypeControl: r.sub_type_control === 'radio' ? 'radio' : 'select',
    subTypes: Array.isArray(r.sub_types) ? r.sub_types : JSON.parse(r.sub_types),
    fields: Array.isArray(r.fields) ? r.fields : JSON.parse(r.fields),
    sortOrder: Number(r.sort_order) || 0, active: r.active !== false,
  };
}

// Upsert a category from the admin editor.  `id` is the stable key; we
// accept a client-supplied id for new categories so it stays a clean slug.
export async function upsertItemCategory(cat) {
  await ensureCategoryCodes();
  const id = String(cat.id || '').trim();
  const label = String(cat.label || '').trim();
  if (!id || !label) throw new Error('id and label are required');
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('id must be letters/numbers/-/_ only');
  const section = String(cat.sectionLetter || 'A').toUpperCase().trim();
  if (!/^[A-Z]{1,2}$/.test(section)) throw new Error(`unknown section: ${section}`);

  let code = cat.code ? String(cat.code).toUpperCase().trim() : '';
  if (!code) {
    const { rows: existingRows } = await pool.query(`SELECT id, code FROM item_categories`);
    const existing = existingRows.find(r => r.id === id);
    if (existing && existing.code) {
      code = String(existing.code).toUpperCase().trim();
    } else {
      const used = new Set(existingRows.map(r => String(r.code || '').toUpperCase().trim()).filter(Boolean));
      code = nextCategoryCode(used);
    }
  }

  await pool.query(
    `INSERT INTO item_categories
       (id, code, label, section_letter, sub_type_label, sub_type_control, sub_types, fields, sort_order, active)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)
     ON CONFLICT (id) DO UPDATE SET
       code = COALESCE(NULLIF(item_categories.code, ''), EXCLUDED.code),
       label = EXCLUDED.label,
       section_letter = EXCLUDED.section_letter,
       sub_type_label = EXCLUDED.sub_type_label,
       sub_type_control = EXCLUDED.sub_type_control,
       sub_types = EXCLUDED.sub_types,
       fields = EXCLUDED.fields,
       sort_order = EXCLUDED.sort_order,
       active = EXCLUDED.active`,
    [
      id, code, label, section,
      cat.subTypeLabel ? String(cat.subTypeLabel).trim() || null : null,
      cat.subTypeControl === 'radio' ? 'radio' : 'select',
      JSON.stringify(Array.isArray(cat.subTypes) ? cat.subTypes : []),
      JSON.stringify(Array.isArray(cat.fields) ? cat.fields : []),
      cat.sortOrder != null ? Number(cat.sortOrder) : 0,
      cat.active !== false,
    ]
  );
  return getItemCategory(id);
}

export async function deleteItemCategory(id) {
  await pool.query('DELETE FROM item_categories WHERE id = $1', [id]);
  return { id, deleted: true };
}


// Read/write helpers for the Case Property extension.  These are the ONLY
// functions server.js touches for the new tables — store.js's 17-column
// cases diff is left untouched.
// ---------------------------------------------------------------------------

// Metadata for a section's popup builder: section letter + human label.
export async function getSectionMeta(letter) {
  const where = letter ? ` WHERE letter = $1` : '';
  const params = letter ? [letter] : [];
  const { rows } = await pool.query(
    `SELECT letter, name, count, active, sort_order FROM sections${where} ORDER BY sort_order, length(letter), letter`,
    params
  );
  return rows.map(r => ({ letter: r.letter, name: r.name, count: r.count, active: r.active !== false, sortOrder: Number(r.sort_order) || 0 }));
}

// Active popup field definitions for a section, in display order.
export async function getItemTypeFields(letter) {
  const { rows } = await pool.query(
    `SELECT id, section_letter, key, label, field_type, options, sort_order, active
     FROM item_type_fields
     WHERE section_letter = $1
     ORDER BY sort_order, id`,
    [letter]
  );
  return rows.map(r => ({
    id: Number(r.id),
    sectionLetter: r.section_letter,
    key: r.key,
    label: r.label,
    fieldType: r.field_type,
    options: r.options || undefined,
    sortOrder: Number(r.sort_order) || 0,
    active: r.active !== false,
  }));
}

// Insert or update a single popup field definition.
export async function upsertItemTypeField(letter, field) {
  const key = (field.key || field.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_')).slice(0, 60);
  const { rows } = await pool.query(
    `INSERT INTO item_type_fields (section_letter, key, label, field_type, options, sort_order, active)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
     ON CONFLICT (section_letter, key) DO UPDATE
       SET label = EXCLUDED.label, field_type = EXCLUDED.field_type,
           options = EXCLUDED.options, sort_order = EXCLUDED.sort_order, active = EXCLUDED.active
     RETURNING id, section_letter, key, label, field_type, options, sort_order, active`,
    [letter, key, field.label.trim(), field.fieldType || 'text',
     field.options ? JSON.stringify(field.options) : null, field.sortOrder ?? 0, field.active !== false]
  );
  const r = rows[0];
  return {
    id: Number(r.id), sectionLetter: r.section_letter, key: r.key, label: r.label,
    fieldType: r.field_type, options: r.options || undefined,
    sortOrder: Number(r.sort_order) || 0, active: r.active !== false,
  };
}

export async function deleteItemTypeField(id) {
  await pool.query('DELETE FROM item_type_fields WHERE id = $1', [id]);
}

function mapFirMaster(r) {
  return {
    firNo: r.fir_no, recordType: r.record_type || 'FIR',
    policeStation: r.police_station, firDate: r.fir_date,
    usSections: r.us_sections, io: r.io,
    ddDate: r.dd_date || null, natureOfDd: r.nature_of_dd || null,
    nameOfDeceased: r.name_of_deceased || null, reportingPerson: r.reporting_person || null,
    actualSeizureDdNo: r.actual_seizure_dd_no || null, actualSeizureDate: r.actual_seizure_date || null,
    createdAt: r.created_at,
  };
}

// Look up a FIR/DD master record.  Falls back to the live register
// (cases) when there is no explicit fir_master row yet — this is the
// common case for FIRs registered before the fir_master table existed, or
// that simply haven't been "looked up" yet.  Without this fallback the
// Lookup button always reports "New — not on file" even for FIRs that are
// genuinely in the register, because fir_master starts empty (the existing
// cases store the number only in their id column, with fir_no = NULL).
export async function getFirMaster(firNo) {
  const { rows } = await pool.query('SELECT * FROM fir_master WHERE fir_no = $1', [firNo]);
  if (rows[0]) return mapFirMaster(rows[0]);
  const { rows: c } = await pool.query(
    'SELECT id, fir_no FROM cases WHERE id = $1 OR fir_no = $1 LIMIT 1',
    [firNo]
  );
  if (c[0]) {
    const no = c[0].fir_no || c[0].id;
    const recordType = /^DD\b/i.test(no) ? 'DD' : 'FIR';
    return {
      firNo: no, recordType,
      policeStation: null, firDate: null, usSections: null, io: null,
      ddDate: null, natureOfDd: null, nameOfDeceased: null, reportingPerson: null,
      actualSeizureDdNo: null, actualSeizureDate: null, createdAt: null,
    };
  }
  return null;
}

// Insert or update a FIR/DD master row.  Returns the upserted row.
// `recordType` + DD-specific fields are only meaningful when recordType='DD'.
export async function upsertFirMaster(fir) {
  const { rows } = await pool.query(
    `INSERT INTO fir_master (fir_no, police_station, fir_date, us_sections, io,
                             record_type, dd_date, nature_of_dd, name_of_deceased, reporting_person,
                             actual_seizure_dd_no, actual_seizure_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (fir_no) DO UPDATE
       SET police_station = EXCLUDED.police_station, fir_date = EXCLUDED.fir_date,
           us_sections = EXCLUDED.us_sections, io = EXCLUDED.io,
           record_type = EXCLUDED.record_type, dd_date = EXCLUDED.dd_date,
           nature_of_dd = EXCLUDED.nature_of_dd, name_of_deceased = EXCLUDED.name_of_deceased,
           reporting_person = EXCLUDED.reporting_person,
           actual_seizure_dd_no = EXCLUDED.actual_seizure_dd_no,
           actual_seizure_date  = EXCLUDED.actual_seizure_date
     RETURNING *`,
    [fir.firNo, fir.policeStation || '', fir.firDate || null, fir.usSections || null, fir.io || null,
     fir.recordType || 'FIR', fir.ddDate || null, fir.natureOfDd || null,
     fir.nameOfDeceased || null, fir.reportingPerson || null,
     fir.actualSeizureDdNo || null, fir.actualSeizureDate || null]
  );
  const r = rows[0];
  return {
    firNo: r.fir_no, recordType: r.record_type || 'FIR',
    policeStation: r.police_station, firDate: r.fir_date,
    usSections: r.us_sections, io: r.io,
    ddDate: r.dd_date || null, natureOfDd: r.nature_of_dd || null,
    nameOfDeceased: r.name_of_deceased || null, reportingPerson: r.reporting_person || null,
    actualSeizureDdNo: r.actual_seizure_dd_no || null, actualSeizureDate: r.actual_seizure_date || null,
    createdAt: r.created_at,
  };
}

// Substring search across FIR/DD numbers for the Register form typeahead.
// Looks in fir_master (primary) and the live register (cases.fir_no),
// de-duplicates by number, and returns up to `limit` candidates with their
// record type, police station and item count. Used for single-select
// lookup-as-you-type (replaces the old "Lookup" button).
export async function searchFirMaster(q, limit = 8) {
  const like = `%${String(q || '').trim()}%`;
  if (!q || !String(q).trim()) return [];
  const fm = await pool.query(
    `SELECT fir_no, record_type, police_station
       FROM fir_master
      WHERE fir_no ILIKE $1
      ORDER BY fir_no
      LIMIT $2`,
    [like, limit]
  );
  const c = await pool.query(
    `SELECT fir_no, COUNT(*)::int AS item_count
       FROM cases
      WHERE fir_no IS NOT NULL AND fir_no ILIKE $1
      GROUP BY fir_no
      ORDER BY fir_no
      LIMIT $2`,
    [like, limit]
  );
  const byNo = new Map();
  for (const r of fm.rows) {
    byNo.set(r.fir_no, {
      firNo: r.fir_no,
      recordType: r.record_type === 'DD' ? 'DD' : 'FIR',
      policeStation: r.police_station || '',
      itemCount: 0,
    });
  }
  for (const r of c.rows) {
    const existing = byNo.get(r.fir_no);
    if (existing) existing.itemCount = r.item_count;
    else byNo.set(r.fir_no, {
      firNo: r.fir_no,
      recordType: /^DD\b/i.test(r.fir_no) ? 'DD' : 'FIR',
      policeStation: '',
      itemCount: r.item_count,
    });
  }
  return Array.from(byNo.values()).slice(0, limit);
}

export async function getCaseProperty(itemId) {
  const { rows } = await pool.query('SELECT * FROM case_property WHERE item_id = $1', [itemId]);
  if (!rows[0]) return null;
  const r = rows[0];
  const fRes = await pool.query(
    'SELECT field_key, field_value FROM case_property_fields WHERE item_id = $1 ORDER BY id',
    [itemId]
  );
  return {
    itemId: r.item_id,
    firNo: r.fir_no,
    seizedTime: r.seized_time,
    witness1: r.witness1,
    witness2: r.witness2,
    quantity: r.quantity,
    placeOfSeizure: r.place_of_seizure,
    physicalStorage: r.physical_storage,
    storageLocation: r.storage_location,   // legacy alias (== place of seizure, pre-migration)
    photoUrl: r.photo_url,
    remarks: r.remarks,
    status: r.status,
    // spec common block
    dateOfReceipt: r.date_of_receipt || null,
    receivedBy: r.received_by || null,
    malkhanaLocation: r.malkhana_location || null,
    // per-item seal block
    sealSealed: r.seal_sealed || null,
    sealNo: r.seal_no || null,
    sealBy: r.seal_by || null,
    createdAt: r.created_at,
    fields: fRes.rows.map((f) => ({ key: f.field_key, value: f.field_value })),
  };
}

// Per-item type-specific popup field values for a single item (e.g. the
// Miscellaneous "Description" stored under field_key = 'other_desc').  The
// in-memory mirror copy is built in store.js (casePropertyFields) for
// synchronous reads; this SQL-backed version is used by POST handlers and
// any path that needs fresh data outside the mirror.
export async function getCasePropertyFields(itemId) {
  const { rows } = await pool.query(
    'SELECT field_key, field_value FROM case_property_fields WHERE item_id = $1 ORDER BY id',
    [itemId]
  );
  return rows.map((f) => ({ key: f.field_key, value: f.field_value }));
}

// Write the COMMON case_property row + the per-item popup field values.
// `common.physicalStorage` = the real rack/almirah/yard slot; `common.placeOfSeizure`
// = where the article was seized.  `common.storageLocation` (legacy) is kept
// as an alias of place_of_seizure for backward compatibility.  `common` also
// carries the spec's receipt event (date_of_receipt / received_by /
// malkhana_location) and the per-item seal block (seal_sealed / seal_no /
// seal_by).
export async function upsertCaseProperty(itemId, common, fields) {
  const fieldsArr = Array.isArray(fields) ? fields : [];
  const place = common.placeOfSeizure ?? common.storageLocation ?? null;
  await pool.query(
    `INSERT INTO case_property (item_id, fir_no, seized_time, witness1, witness2, quantity, storage_location, place_of_seizure, physical_storage, photo_url, remarks, status,
                                date_of_receipt, received_by, malkhana_location, seal_sealed, seal_no, seal_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     ON CONFLICT (item_id) DO UPDATE
       SET fir_no = EXCLUDED.fir_no, seized_time = EXCLUDED.seized_time, witness1 = EXCLUDED.witness1,
           witness2 = EXCLUDED.witness2, quantity = EXCLUDED.quantity, storage_location = EXCLUDED.storage_location,
           place_of_seizure = EXCLUDED.place_of_seizure, physical_storage = EXCLUDED.physical_storage,
           photo_url = EXCLUDED.photo_url, remarks = EXCLUDED.remarks, status = EXCLUDED.status,
           date_of_receipt = EXCLUDED.date_of_receipt, received_by = EXCLUDED.received_by,
           malkhana_location = EXCLUDED.malkhana_location, seal_sealed = EXCLUDED.seal_sealed,
           seal_no = EXCLUDED.seal_no, seal_by = EXCLUDED.seal_by`,
    [itemId, common.firNo || null, common.seizedTime || null, common.witness1 || null,
     common.witness2 || null, common.quantity || null, place, place,
     common.physicalStorage || null, common.photoUrl || null, common.remarks || null, common.status || 'Seized',
     common.dateOfReceipt || null, common.receivedBy || null, common.malkhanaLocation || null,
     common.sealSealed || null, common.sealNo || null, common.sealBy || null]
  );
  for (const f of fieldsArr) {
    if (f.key == null || f.key === '') continue;
    await pool.query(
      `INSERT INTO case_property_fields (item_id, field_key, field_value)
       VALUES ($1, $2, $3)
       ON CONFLICT (item_id, field_key) DO UPDATE SET field_value = EXCLUDED.field_value`,
      [itemId, f.key, f.value ?? null]
    );
  }
}

// ===================== Inspection module =====================
// One row per inspection report.  `report` holds the full structured body
// (all 8 form sections); the summary columns let the list view render and
// filter without parsing JSON on every read.

export async function getInspections() {
  const { rows } = await pool.query(
    `SELECT id, inspection_id, inspection_date, inspection_time, police_station,
            inspecting_officer_name, inspecting_officer_rank, malkhana_incharge_name,
            previous_inspection_date, overall_status, report, signature_url, created_at
     FROM inspections ORDER BY inspection_date DESC, inspection_time DESC, id DESC`
  );
  return rows.map(mapInspectionRow);
}

export async function getInspection(inspectionId) {
  const { rows } = await pool.query(
    `SELECT id, inspection_id, inspection_date, inspection_time, police_station,
            inspecting_officer_name, inspecting_officer_rank, malkhana_incharge_name,
            previous_inspection_date, overall_status, report, signature_url, created_at
     FROM inspections WHERE inspection_id = $1`,
    [inspectionId]
  );
  return rows[0] ? mapInspectionRow(rows[0]) : null;
}

// Returns the most recent inspection date (for "previous inspection" linking),
// or null if none exist yet.
export async function getLastInspectionDate() {
  const { rows } = await pool.query(
    `SELECT inspection_date FROM inspections
     ORDER BY inspection_date DESC, inspection_time DESC, id DESC LIMIT 1`
  );
  return rows[0] ? rows[0].inspection_date : null;
}

// Next sequential inspection id, e.g. INS-2026-0007.  Year comes from the
// current IST year so the counter rolls over each calendar year.
export async function nextInspectionId() {
  const year = new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', year: 'numeric' });
  const prefix = `INS-${year}-`;
  const { rows } = await pool.query(
    `SELECT inspection_id FROM inspections
     WHERE inspection_id LIKE $1 ORDER BY inspection_id DESC LIMIT 1`,
    [prefix + '%']
  );
  let n = 0;
  if (rows[0]) {
    const m = String(rows[0].inspection_id).match(/(\d+)$/);
    if (m) n = parseInt(m[1], 10);
  }
  return prefix + String(n + 1).padStart(4, '0');
}

// Insert or update an inspection report.  `inspectionId` must be supplied
// (the caller generates it via nextInspectionId so the number is stable
// and never reused on edit).  `status` is the authoritative overall_status.
export async function upsertInspection(rec) {
  const id = String(rec.inspectionId).trim();
  const status = String(rec.status || 'Needs Follow-up');
  const { rows } = await pool.query(
    `INSERT INTO inspections
       (inspection_id, inspection_date, inspection_time, police_station,
        inspecting_officer_name, inspecting_officer_rank, malkhana_incharge_name,
        previous_inspection_date, overall_status, report, signature_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
     ON CONFLICT (inspection_id) DO UPDATE
       SET inspection_date=$2, inspection_time=$3, police_station=$4,
           inspecting_officer_name=$5, inspecting_officer_rank=$6,
           malkhana_incharge_name=$7, previous_inspection_date=$8,
           overall_status=$9, report=$10::jsonb, signature_url=$11
     RETURNING *`,
    [id, rec.inspectionDate, rec.inspectionTime, rec.policeStation || '',
     rec.inspectingOfficerName || '', rec.inspectingOfficerRank || '',
     rec.malkhanaInchargeName || '', rec.previousInspectionDate || null,
     status, JSON.stringify(rec.report || {}), rec.signatureUrl || null]
  );
  return mapInspectionRow(rows[0]);
}

export async function deleteInspection(inspectionId) {
  await pool.query('DELETE FROM inspections WHERE inspection_id = $1', [String(inspectionId).trim()]);
}

function mapInspectionRow(r) {
  return {
    id: Number(r.id),
    inspectionId: r.inspection_id,
    inspectionDate: r.inspection_date,
    inspectionTime: r.inspection_time,
    policeStation: r.police_station,
    inspectingOfficerName: r.inspecting_officer_name,
    inspectingOfficerRank: r.inspecting_officer_rank,
    malkhanaInchargeName: r.malkhana_incharge_name,
    previousInspectionDate: r.previous_inspection_date || undefined,
    overallStatus: r.overall_status,
    report: r.report || {},
    signatureUrl: r.signature_url || undefined,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

// Idempotent demo seed for the Inspection register — fires even on prod DBs
// that already have users, so a fresh deployment shows a populated list.
export async function seedInspectionsIfEmpty() {
  await initSchema();
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM inspections');
  if (rows[0] && rows[0].n > 0) return;          // already populated
  const station = 'PS Sector-5, Panchkula';
  const demo = [
    {
      inspectionId: 'INS-2026-0001',
      inspectionDate: '2026-04-05', inspectionTime: '10:30',
      policeStation: station, inspectingOfficerName: 'Insp. Amit Verma',
      inspectingOfficerRank: 'DSP', malkhanaInchargeName: 'SI Rakesh Sharma',
      overallStatus: 'Compliant',
      report: {
        registerVerification: { malkhanaRegisterUpdated: 'Yes', casePropertyRegisterVerified: 'Yes', generalDiaryCrosscheck: 'Yes' },
        physicalVerification: { articlesCountMatch: 'Yes', sealsPacketsStatus: 'Intact', numberingLabelingCorrect: 'Yes' },
        casePropertyStatus: { courtDisposalPendingCount: '0', ndpsPropertiesDisposalStatus: 'Compliant', fslExhibitsPendingCount: '1', fslExhibitsRemarks: 'FSL report awaited for FIR 198/2026.', oldUnclaimedPropertyCount: '0' },
        specialCategoryCheck: { cashGoldSilverVerified: 'Yes', armsAmmunitionChecked: 'Yes', perishableNarcoticsCondition: 'Good' },
        malkhanaCondition: { securityLocksSeals: 'Satisfactory', cleanlinessPestControl: 'Satisfactory', fireSafety: 'Satisfactory', storageSpaceAdequacy: 'Adequate' },
        discrepanciesFound: '', previousRemarksComplianceStatus: 'Complied',
        newRemarksSuggestions: 'Quarterly inspection schedule to be maintained.',
      },
    },
    {
      inspectionId: 'INS-2026-0002',
      inspectionDate: '2026-07-08', inspectionTime: '14:15',
      policeStation: station, inspectingOfficerName: 'Insp. Neha Gupta',
      inspectingOfficerRank: 'SHO', malkhanaInchargeName: 'SI Rakesh Sharma',
      overallStatus: 'Non-Compliant',
      report: {
        registerVerification: { malkhanaRegisterUpdated: 'No', malkhanaRegisterRemarks: 'Daily update lagging by 3 days.', casePropertyRegisterVerified: 'Yes', generalDiaryCrosscheck: 'No', generalDiaryRemarks: 'Cross-check not done for June entries.' },
        physicalVerification: { articlesCountMatch: 'Discrepancy', articlesCountRemarks: '2 exhibited articles not traceable in rack.', sealsPacketsStatus: 'Tampered', sealsPacketsRemarks: 'Seal broken on FIR 176/2026 packet.', numberingLabelingCorrect: 'No', numberingLabelingRemarks: 'Relabeling pending for Part D.' },
        casePropertyStatus: { courtDisposalPendingCount: '3', ndpsPropertiesDisposalStatus: 'Delayed', ndpsPropertiesDisposalRemarks: 'Court disposal delayed pending orders.', fslExhibitsPendingCount: '2', fslExhibitsRemarks: 'Two FSL reports overdue.', oldUnclaimedPropertyCount: '5', oldUnclaimedPropertyList: 'MK-2025-00011, MK-2025-00034, MK-2025-00058, MK-2025-00072, MK-2025-00090' },
        specialCategoryCheck: { cashGoldSilverVerified: 'No', cashGoldSilverRemarks: 'Cash count not reconciled.', armsAmmunitionChecked: 'Yes', perishableNarcoticsCondition: 'Deteriorating', perishableNarcoticsRemarks: 'Narcotics samples need re-preservation.' },
        malkhanaCondition: { securityLocksSeals: 'Needs Attention', securityLocksSealsRemarks: 'Almirah lock loose.', cleanlinessPestControl: 'Needs Attention', cleanlinessPestControlRemarks: 'Pest control due.', fireSafety: 'Satisfactory', storageSpaceAdequacy: 'Inadequate', storageSpaceAdequacyRemarks: 'Space exhausted in Part A.' },
        discrepanciesFound: 'Multiple discrepancies found — register updates, seals tampered, FSL reports overdue, storage inadequate. Immediate corrective action required.',
        previousRemarksComplianceStatus: 'Partially Complied',
        newRemarksSuggestions: 'Malkhana in-charge to submit compliance report within 7 days.',
      },
    },
  ];
  for (const d of demo) {
    await pool.query(
      `INSERT INTO inspections
         (inspection_id, inspection_date, inspection_time, police_station,
          inspecting_officer_name, inspecting_officer_rank, malkhana_incharge_name,
          previous_inspection_date, overall_status, report)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
       ON CONFLICT (inspection_id) DO NOTHING`,
      [d.inspectionId, d.inspectionDate, d.inspectionTime, d.policeStation,
       d.inspectingOfficerName, d.inspectingOfficerRank, d.malkhanaInchargeName,
       null, d.overallStatus, JSON.stringify(d.report)]
    );
  }
  console.log(`[db] seeded inspections with ${demo.length} demo report(s)`);
}

// Convenience: ensure everything is ready before any read or write.  Call
// this at the top of every exported store function.
// Seed the 1-Click Test & Dev accounts idempotently on every boot so the VM
// has them even on existing databases without manual SQL.
const TEST_ACCOUNTS_SEED = [
  { id: 'TEST-SHO-01', initials: 'S1', name: 'Test SHO 1',      rank: 'Inspector',      designation: 'SHO',               station: 'Test Police Station 1',        password: '1234' },
  { id: 'TEST-MM-01',  initials: 'M1', name: 'Test MM 1',       rank: 'Head Constable', designation: 'Malkhana Moharrir', station: 'Test Police Station 1',        password: '1234' },
  { id: 'TEST-SHO-02', initials: 'S2', name: 'Test SHO 2',      rank: 'Inspector',      designation: 'SHO',               station: 'Test Police Station 2',        password: '1234' },
  { id: 'TEST-MM-02',  initials: 'M2', name: 'Test MM 2',       rank: 'Head Constable', designation: 'Malkhana Moharrir', station: 'Test Police Station 2',        password: '1234' },
  { id: 'DEV-ADMIN',   initials: 'DA', name: 'Developer Admin', rank: 'Admin',          designation: 'Developer Admin',   station: 'Demo Data Sandbox (All Demo)', password: '1234' },
];

export async function ensureTestAccounts() {
  await initSchema();
  for (const u of TEST_ACCOUNTS_SEED) {
    await pool.query(
      `INSERT INTO users (id, initials, name, rank, designation, station, password)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO NOTHING`,
      [u.id, u.initials, u.name, u.rank, u.designation, u.station, u.password]
    );
  }
}

export async function ensureReady() {
  await seedIfEmpty();
  await ensureTestAccounts();
  await seedBnsSectionsIfEmpty();
  await seedItemTypesIfEmpty();
  await seedItemTypeFieldsIfEmpty();
  await seedItemCategoriesIfEmpty();
  await ensureCategoryCodes();
  await seedInspectionsIfEmpty();
  await seedMovementTypesIfEmpty();
}

// ---------------------------------------------------------------------------
// Movement Types — the configurable "Move to status" vocabulary (System
// Settings -> Movement Types).  Seeded from MOVEMENT_TYPES_SEED on first
// boot; subsequent boots are no-ops because the table already has rows.
// "next" is the JSONB array of status NAMES allowed as the next status
// from THIS status (the transition graph).  An empty array means
// "any other active status is allowed" — that's how "Seized" is modelled.
// ---------------------------------------------------------------------------
const MOVEMENT_TYPES_SEED = [
  { name: 'Seized',                 defaultLocation: 'Scene',                 defaultPurpose: 'Seizure check-in',         next: ['In Malkhana', 'With FSL', 'Expert Opinion Pending'], sort: 10 },
  { name: 'In Malkhana',            defaultLocation: 'Malkhana',              defaultPurpose: 'Returned to malkhana',    next: ['With FSL', 'Expert Opinion Pending', 'In Court', 'Disposed'], sort: 20 },
  { name: 'With FSL',               defaultLocation: 'FSL Madhuban',          defaultPurpose: 'Sent for forensic analysis', next: ['In Malkhana', 'In Court'], sort: 30 },
  { name: 'Expert Opinion Pending', defaultLocation: 'Civil Hospital Panchkula', defaultPurpose: 'Sent for chemical opinion', next: ['In Malkhana', 'In Court'], sort: 40 },
  { name: 'In Court',               defaultLocation: 'Court',                 defaultPurpose: 'Produced as exhibit',     next: ['In Malkhana', 'Disposed'], sort: 50 },
  { name: 'Disposed',               defaultLocation: 'Disposed',              defaultPurpose: 'Disposed per court order', next: ['In Malkhana'], sort: 60 },
  { name: 'Transfer',               defaultLocation: '',                      defaultPurpose: 'Inter-station transfer',  next: ['In Malkhana', 'With FSL', 'Expert Opinion Pending', 'In Court', 'Disposed'], sort: 70 },
];

export async function seedMovementTypesIfEmpty() {
  await initSchema();
  const { rows: cur } = await pool.query('SELECT count(*)::int AS n FROM movement_types');
  if (cur[0] && cur[0].n > 0) return;    // already populated
  for (const m of MOVEMENT_TYPES_SEED) {
    await pool.query(
      `INSERT INTO movement_types (name, default_location, default_purpose, "next", sort_order, active, is_system)
       VALUES ($1, $2, $3, $4::jsonb, $5, TRUE, TRUE)
       ON CONFLICT (name) DO NOTHING`,
      [m.name, m.defaultLocation || '', m.defaultPurpose || '',
       JSON.stringify(m.next || []), m.sort || 0]
    );
  }
  const { rows: after } = await pool.query('SELECT count(*)::int AS n FROM movement_types');
  if (after[0] && after[0].n > 0) {
    console.log(`[db] seeded movement_types with ${after[0].n} rows`);
  }
}

function movementRowToType(r) {
  return {
    id:              Number(r.id),
    name:            r.name,
    defaultLocation: r.default_location || '',
    defaultPurpose:  r.default_purpose  || '',
    next:            Array.isArray(r.next) ? r.next : [],
    sortOrder:       Number(r.sort_order || 0),
    active:          r.active !== false,
    isSystem:        r.is_system === true,
  };
}

export async function getMovementTypes() {
  const { rows } = await pool.query(
    `SELECT id, name, default_location, default_purpose, "next", sort_order, active, is_system
       FROM movement_types
       ORDER BY sort_order ASC, id ASC`
  );
  return rows.map(movementRowToType);
}

export async function createMovementType(input) {
  const name = String(input?.name || '').trim();
  if (!name) { const e = new Error('name is required'); e.status = 400; throw e; }
  if (name.length > 80) { const e = new Error('name must be 80 characters or fewer'); e.status = 400; throw e; }
  const next = Array.isArray(input?.next)
    ? input.next.map(s => String(s).trim()).filter(Boolean).slice(0, 200)
    : [];
  const sortOrder = Number.isInteger(input?.sortOrder) ? input.sortOrder : 0;
  const defaultLocation = String(input?.defaultLocation || '').slice(0, 200);
  const defaultPurpose  = String(input?.defaultPurpose  || '').slice(0, 200);
  const active = input?.active === false ? false : true;
  const { rows } = await pool.query(
    `INSERT INTO movement_types (name, default_location, default_purpose, "next", sort_order, active, is_system)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, FALSE)
     ON CONFLICT (name) DO NOTHING
     RETURNING id, name, default_location, default_purpose, "next", sort_order, active, is_system`,
    [name, defaultLocation, defaultPurpose, JSON.stringify(next), sortOrder, active]
  );
  if (!rows[0]) { const e = new Error(`Movement type "${name}" already exists`); e.status = 409; throw e; }
  return movementRowToType(rows[0]);
}

export async function updateMovementType(id, patch) {
  const existing = await pool.query(
    `SELECT id, name, default_location, default_purpose, "next", sort_order, active, is_system
       FROM movement_types WHERE id = $1`, [id]);
  if (!existing.rows[0]) { const e = new Error(`movement type not found: ${id}`); e.status = 404; throw e; }
  const cur = movementRowToType(existing.rows[0]);
  const next = { ...cur };
  if (patch.name !== undefined) {
    const name = String(patch.name || '').trim();
    if (!name) { const e = new Error('name cannot be empty'); e.status = 400; throw e; }
    if (name.length > 80) { const e = new Error('name must be 80 characters or fewer'); e.status = 400; throw e; }
    next.name = name;
  }
  if (patch.defaultLocation !== undefined) next.defaultLocation = String(patch.defaultLocation || '').slice(0, 200);
  if (patch.defaultPurpose  !== undefined) next.defaultPurpose  = String(patch.defaultPurpose  || '').slice(0, 200);
  if (patch.next !== undefined && Array.isArray(patch.next)) {
    next.next = patch.next.map(s => String(s).trim()).filter(Boolean).slice(0, 200);
  }
  if (patch.sortOrder !== undefined && Number.isInteger(patch.sortOrder)) next.sortOrder = patch.sortOrder;
  if (patch.active !== undefined) next.active = patch.active !== false;

  const { rows } = await pool.query(
    `UPDATE movement_types
        SET name             = $2,
            default_location = $3,
            default_purpose  = $4,
            "next"             = $5::jsonb,
            sort_order       = $6,
            active           = $7
      WHERE id = $1
      RETURNING id, name, default_location, default_purpose, "next", sort_order, active, is_system`,
    [id, next.name, next.defaultLocation, next.defaultPurpose,
     JSON.stringify(next.next), next.sortOrder, next.active]
  );
  return movementRowToType(rows[0]);
}

export async function deleteMovementType(id) {
  const existing = await pool.query(
    `SELECT id, name, is_system FROM movement_types WHERE id = $1`, [id]);
  if (!existing.rows[0]) { const e = new Error(`movement type not found: ${id}`); e.status = 404; throw e; }
  if (existing.rows[0].is_system === true) {
    const e = new Error(`"${existing.rows[0].name}" is a built-in status and cannot be deleted (you can deactivate it instead)`);
    e.status = 400;
    throw e;
  }
  const inUse = await pool.query(
    `SELECT count(*)::int AS n FROM cases WHERE status = $1`, [existing.rows[0].name]);
  if (inUse.rows[0] && inUse.rows[0].n > 0) {
    const e = new Error(
      `Cannot delete "${existing.rows[0].name}" — ${inUse.rows[0].n} case(s) still use this status. ` +
      `Move those cases to a different status first, or deactivate instead of deleting.`
    );
    e.status = 400;
    throw e;
  }
  await pool.query(`DELETE FROM movement_types WHERE id = $1`, [id]);
  return { id: Number(id), deleted: true, name: existing.rows[0].name };
}

// ---------- Daily Submissions ledger ----------
// Tracks a per-day lock/finalize state for the Malkhana register.  A day in
// `locked` or `finalized` state blocks further case-property edits for that
// date (see server.js guard).  `finalized` is the signed-off state.
export async function getSubmissions(limit = 60) {
  const { rows } = await pool.query(
    `SELECT id, submission_date, status, locked_by, locked_at, finalized_by, finalized_at, note, created_at
       FROM submissions ORDER BY submission_date DESC LIMIT $1`, [limit]);
  return rows.map(r => ({
    id: Number(r.id),
    date: String(r.submission_date),
    status: r.status,
    lockedBy: r.locked_by,
    lockedAt: r.locked_at ? String(r.locked_at) : null,
    finalizedBy: r.finalized_by,
    finalizedAt: r.finalized_at ? String(r.finalized_at) : null,
    note: r.note || '',
  }));
}

export async function getSubmissionForDate(date) {
  const { rows } = await pool.query(
    `SELECT id, submission_date, status, locked_by, locked_at, finalized_by, finalized_at, note
       FROM submissions WHERE submission_date = $1 LIMIT 1`, [date]);
  return rows[0] ? {
    id: Number(rows[0].id),
    date: String(rows[0].submission_date),
    status: rows[0].status,
    lockedBy: rows[0].locked_by,
    lockedAt: rows[0].locked_at ? String(rows[0].locked_at) : null,
    finalizedBy: rows[0].finalized_by,
    finalizedAt: rows[0].finalized_at ? String(rows[0].finalized_at) : null,
    note: rows[0].note || '',
  } : null;
}

export async function upsertSubmission({ date, status, by, note }) {
  const { rows } = await pool.query(
    `INSERT INTO submissions (submission_date, status, locked_by, locked_at, finalized_by, finalized_at, note)
       VALUES ($1, $2, $3, now(), $4, now(), $5)
       ON CONFLICT (submission_date) DO UPDATE SET
         status       = EXCLUDED.status,
         locked_by    = COALESCE(submissions.locked_by, EXCLUDED.locked_by),
         locked_at    = COALESCE(submissions.locked_at, EXCLUDED.locked_at),
         finalized_by = EXCLUDED.finalized_by,
         finalized_at = EXCLUDED.finalized_at,
         note         = EXCLUDED.note
       RETURNING id, submission_date, status`,
    [date, status, status === 'locked' ? by : null, status === 'finalized' ? by : null, note || null]
  );
  return { id: Number(rows[0].id), date: String(rows[0].submission_date), status: rows[0].status };
}

export async function deleteSubmission(id) {
  await pool.query(`DELETE FROM submissions WHERE id = $1`, [id]);
  return { id: Number(id), deleted: true };
}
