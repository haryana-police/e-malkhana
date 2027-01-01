// Legal Acts reference data — extracted from the BNS 2023, BNSS 2023, BSA 2023,
// IPC 1860, CrPC 1973, NDPS 1985, POCSO 2012, Arms 1959, MV 1988, IT 2000,
// Dowry 1961, DV 2005, SC/ST 1989, Explosives 1884, PMLA 2002, PC Act 1988,
// Benami 1988, D&C 1940, EP Act 1986, DM Act 2005, FSS 2006, ITPA 1956,
// JJ 2015, NS 1980, OS Act 1923, Passports 1967, Gambling 1867, Tele 2023,
// UAPA 1967 PDFs at script-extraction time.  Used by the Register form's
// "Section (U/S legal section) — multiple allowed" picker.
//
// One row per (act_code, section_no).  Each entry carries:
//   - act_code:    short label shown before the section number ("BNS 101")
//   - act_name:    full act title
//   - act_year:    year of the Act
//   - act_label:   human-friendly display label ("BNS 2023")
//   - section_no:  bare number string ("101", "304A", "33-O")
//   - title:       short heading of the section
//   - category:    chapter / sub-chapter the section belongs to (used as
//                  the right-hand label in the dropdown)

export interface LegalSection {
  actCode: string;
  actName: string;
  actYear: number;
  actLabel: string;
  sectionNo: string;
  title: string;
  category: string;
}

import raw from './data/legalSections.json';
// Raw row shape as it lives in the JSON (snake_case keys from extractor).
interface RawLegalSection {
  act_code: string;
  act_name: string;
  act_year: number;
  act_label: string;
  section_no: string;
  title: string;
  category: string;
}
const DATA = raw as unknown as RawLegalSection[];

export const LEGAL_SECTIONS: LegalSection[] = (() => {
  const seen = new Set<string>();
  const out: LegalSection[] = [];
  for (const r of DATA) {
    const key = `${r.act_code}:${r.section_no}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      actCode: r.act_code,
      actName: r.act_name,
      actYear: r.act_year,
      actLabel: r.act_label,
      sectionNo: r.section_no,
      title: r.title,
      category: r.category,
    });
  }
  return out;
})();

/** UI-only filter for the manual picker: hides preliminary/definition/
 *  application/commencement/extent rows, administrative rule-making/repeal/
 *  audit/good-faith rows, PDF-extraction junk rows (years & DCA book titles),
 *  and genuinely [Omitted]/[Repealed] sections.  Footnote-corrupted active
 *  sections (e.g. DP 4, PCACT 7, ITPA 3-13, ARMS 3-10) stay visible, and
 *  LEGAL_SECTIONS / backend JSON stay untouched for CMS auto-fill & history. */
export function isHiddenInPicker(s: LegalSection): boolean {
  const t = (s.title || '').trim();
  const m = String(s.sectionNo || '').match(/^(\d+)/);
  const n = m ? parseInt(m[1], 10) : 0;

  // Group 3: PDF-extraction junk rows (years, cross-refs, DCA book titles)
  if (n >= 1800) return true;
  if (s.actCode === 'JJ' && n === 359) return true;
  if (s.actCode === 'PCACT' && n === 617) return true;
  if (s.actCode === 'IT' && n === 195) return true;
  if (s.actCode === 'CrPC' && n === 509) return true;
  if (s.actCode === 'DV' && s.sectionNo === '498A') return true;
  if (s.actCode === 'ITPA' && n === 262) return true;
  if (s.actCode === 'UAPA' && n === 1373) return true;
  if (s.actCode === 'DCA' && n >= 55 && n <= 83) return true;
  if (/^\(\d+ of \d{4}\)/.test(t)) return true;

  // Group 1: Short title / definition / application / commencement / extent
  const keepSubstantiveDef =
    /criminal conspiracy|explosive|private defen[cs]e/i.test(t) ||
    /^application to (high )?court|^procedure when after commencement|^commencement of period|^interpretation of evidence|^evidence as to meaning/i.test(t);
  if (
    !keepSubstantiveDef &&
    /^(short title|definitions?|interpretation|general explanations?|construction of references|extent|commencement|application of|\[?definition of)\b/i.test(t)
  ) {
    return true;
  }

  // Group 2: Rules / regulations / remove difficulties / repeal & savings / audit / grants / good faith
  const keepPublicServantOffence =
    /public servant (voluntarily|negligently|disobeying|framing|unlawfully|concealing|omitting|taking)/i.test(t) ||
    /assaulting|obstructing|personating|wearing garb|false (statement|information)|refusing|omission to|resistance to/i.test(t);
  if (
    !keepPublicServantOffence &&
    /\b(power\b.{0,35}\bmake (rules|regulations|orders|scheme)|power to remove difficulties|rules?\b.{0,25}\b(to be laid|laid before)|laying of rules|repeals?\b.{0,15}\bsavings?|repeal of|savings?$|protection of action taken in good faith|act not in derogation|effect of laws inconsistent|bar of jurisdiction|annual report|accounts and audit|audit of accounts|term of office|salaries and allowances|vacancies,? etc|grants by (central|state) government|budget|delegation of powers?)\b/i.test(t)
  ) {
    return true;
  }

  // Group 4 (surgical): genuinely [Omitted] / [Repealed] sections only
  if (/^\[(omitted|repealed)\.?\]$/i.test(t)) return true;
  if (/^\[.+\]\s*(omitted|rep\.)\b/i.test(t)) return true;

  return false;
}

export const PICKER_LEGAL_SECTIONS: LegalSection[] = LEGAL_SECTIONS.filter(s => !isHiddenInPicker(s));

function buildActs(list: LegalSection[]): { code: string; name: string; year: number; label: string; count: number }[] {
  const m = new Map<string, { name: string; year: number; label: string; count: number }>();
  for (const r of list) {
    const e = m.get(r.actCode);
    if (e) e.count++;
    else m.set(r.actCode, { name: r.actName, year: r.actYear, label: r.actLabel, count: 1 });
  }
  return [...m.entries()]
    .map(([code, v]) => ({ code, ...v }))
    .sort((a, b) => b.year - a.year || a.code.localeCompare(b.code));
}

// Act catalogue in display order — derived from data so it always matches
// what's actually present.  Sort by year desc, then alpha.
export const ACTS: { code: string; name: string; year: number; label: string; count: number }[] = buildActs(LEGAL_SECTIONS);
export const PICKER_ACTS: { code: string; name: string; year: number; label: string; count: number }[] = buildActs(PICKER_LEGAL_SECTIONS);

/** Stable id for a (act_code, section_no) tuple — used in chips + payloads. */
export function lsKey(act: string, sec: string): string {
  return `${act}:${sec}`;
}

/** Parse a "BNS:101" style id back into {act, sec}. */
export function parseLsKey(k: string): { act: string; sec: string } | null {
  const i = k.indexOf(':');
  if (i < 0) return null;
  return { act: k.slice(0, i), sec: k.slice(i + 1) };
}

/** Pretty display: "BNS 101 — Murder". */
export function lsDisplay(s: { actCode: string; sectionNo: string; title: string }): string {
  const t = (s.title || '').trim();
  return t ? `${s.actCode} ${s.sectionNo} — ${t}` : `${s.actCode} ${s.sectionNo}`;
}

export interface TypeaheadOptions {
  query: string;           // live search text
  act?: string | null;     // optional act filter (e.g. "BNS")
  limit?: number | null;   // max results; omit/null/0/Infinity = no limit
  excludeHidden?: boolean; // when true, exclude picker-hidden non-substantive/junk/omitted rows
  /** When true, the result list must begin with `act_code + section_no` prefix
   *  matches before any title contains matches. Default true. */
  preferSectionNo?: boolean;
}

/** In-memory typeahead over LEGAL_SECTIONS.  Same scoring rules as the
 *  original BNS server endpoint: exact > starts-with > contains; section_no
 *  match beats title match for short numeric queries. */
export function searchLegalSections(opts: TypeaheadOptions): LegalSection[] {
  const q = (opts.query || '').trim().toLowerCase();
  const max = opts.limit;
  const hasLimit = typeof max === 'number' && Number.isFinite(max) && max > 0;
  const act = opts.act || null;
  const base = opts.excludeHidden ? PICKER_LEGAL_SECTIONS : LEGAL_SECTIONS;
  const pool = act ? base.filter(s => s.actCode === act) : base;
  if (!q) {
    return hasLimit ? pool.slice(0, max) : pool;
  }
  const exact: LegalSection[] = [];
  const starts: LegalSection[] = [];
  const contains: LegalSection[] = [];
  for (const s of pool) {
    const no = s.sectionNo.toLowerCase();
    const code = s.actCode.toLowerCase();
    const codeNo = `${code} ${no}`;
    const title = s.title.toLowerCase();
    const cat = s.category.toLowerCase();
    if (no === q || codeNo === q) exact.push(s);
    else if (no.startsWith(q) || codeNo.startsWith(q) || title.startsWith(q)) starts.push(s);
    else if (title.includes(q) || cat.includes(q) || no.includes(q) || code.includes(q)) contains.push(s);
  }
  const all = [...exact, ...starts, ...contains];
  return hasLimit ? all.slice(0, max) : all;
}
