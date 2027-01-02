// Shared types between client and server (mirrored on the server side)

export type ViewName = 'dashboard' | 'caseproperty' | 'movements' | 'templates' | 'alerts' | 'inspection';

export type CaseStatus =
  | 'Seized'
  | 'Expert Opinion Pending'
  | 'In Malkhana'
  | 'With FSL'
  | 'In Court'
  | 'Disposed'
  | 'Transfer';

export interface CaseRow {
  id: string;                 // "FIR 214/2026" or "DD 41/2026"
  firNo: string;              // FIR number for register grouping (== id for legacy rows)
  itemType: string;           // "Country-made pistol (.315 bore)"
  itemSub: string;            // "1 unit, with 2 live cartridges"
  quantity?: string;          // parsed count, e.g. "2" (decorated server-side)
  remainingQuantity?: string; // remaining qty after splits, else total (decorated server-side)
  splitQtyNote?: string;      // e.g. "of 1000 g (700 g split)" (decorated server-side)
  isSplitZero?: boolean;      // true when fully split (0 remaining)
  itemTypeId?: number | null; // FK to item_types master row (controlled vocab)
  description?: string;       // free-text specifics, e.g. "80 grams, sealed poly bag"
  categoryDetail?: string;    // Misc sub-detail (other_desc), shown under the category label
  lastMovement?: string;      // YYYY-MM-DD of last movement-log entry (decorated server-side)
  section: string;            // "PART B" — letter reference, never display
  splitStatuses?: { title: string; qty?: string; status: string; toLocation?: string; timestamp?: string }[];
  sectionName: string;        // "Weapons Almirah" — joined from sections table at read time
  sectionLetter?: string;     // "B" — convenience for the UI; same as section.replace('PART ', '')
  status: CaseStatus;
  seizingOfficer: string;
  seizedOn: string;           // "02 Jun 2026"
  itemId: string;             // "MK-2026-000214"
  imageUrl?: string;          // "/uploads/case-FIR-214-2026.svg"
  docRef?: string;            // "/uploads/doc-FIR-214-2026.pdf" (seizure memo)
  legalSection?: string;          // "101" — primary BNS section no. (without "BNS " prefix)
  legalSectionTitle?: string;     // "Murder" — denormalised title for offline render
  legalSections?: string[];        // all booked section numbers (multi-select)
  legalSectionsTitles?: string[];  // parallel titles (multi-select)
  firDate?: string;               // FIR/DD registration date (YYYY-MM-DD) — joined from fir_master
  receivedBy?: string;            // Malkhana Moharrir who received the item — joined from case_property
  createdAt: string;
}

// One BNS (Bharatiya Nyaya Sanhita, 2023) section row.  Sourced from the
// bns_sections table on the server; the client uses the typeahead on
// "Register New Case Property" to pick a section.
export interface BnsSection {
  sectionNo: string;          // "101"
  title: string;              // "Murder"
  description?: string;
  category?: string;          // "Offences against human body"
}

export interface MovementEvent {
  title: string;
  meta: string;               // "by ... · date · note"
  docRef?: string;            // optional attached-doc ref/URL for this step
}

export interface MovementRow {
  fir: string;
  item: string;
  movement: string;
  by: string;
  time: string;
  events?: MovementEvent[];   // optional timeline (for log modal)
}

// The raw row stored in the append-only log on the server.
export interface MovementLogRow {
  id: number;
  caseId: string;
  fromLocation: string;
  toLocation: string;
  movedBy: string;
  timestamp: string;
  docRef?: string;
  purpose?: string;
  status?: string | null;
  splitId?: number | null;   // null = main branch; otherwise the split this movement belongs to
  events?: MovementEvent[];   // optional timeline (for log modal)
}

// A "split" is a case-level branch of a single seized item.  The item's
// MK-xxxx code stays single — only the movement ledger branches.  Each split
// carries a title + description; movements are tagged to it via splitId.
export interface Split {
  id: number;
  caseId: string;
  title: string;
  description: string;
  sortOrder: number;
}


// vocabulary (System Settings -> Movement Types).  Drives the Change
// Status dropdown, the Register filter, the Dashboard tiles, and the
// status-validation gate on every case PATCH.  `next` lists the status
// NAMES allowed as the next status from THIS status; an empty array
// means "any other active status is allowed".  `isSystem` is true for
// the seven built-in rows seeded by the server — those cannot be deleted
// (only deactivated), but they CAN be renamed and their defaults edited.
export interface MovementType {
  id: number;
  name: string;
  defaultLocation: string;
  defaultPurpose: string;
  next: string[];
  sortOrder: number;
  active: boolean;
  isSystem: boolean;
}

export interface AlertRow {
  level: 'urgent' | 'warn';
  title: string;
  desc: string;
  days: string;
  category?: string;
  caseId?: string;
}

export interface DashboardStats {
  totalProperty: number;
  pendingDisposal: number;
  expertPending: number;
  withFSL: number;
  inspectionDue: string;       // e.g. "2 days"
  station: string;             // "PS Sector-5, Panchkula"
  asOf: string;                // "05 Jul 2026, 10:42 AM"
  transfers?: number;          // count of cases currently in 'Transfer' status
}

// Standardised "Item Type" master row (controlled vocabulary per section).
// Mirrors the server's ItemType shape exactly.
export interface ItemType {
  id: number;
  sectionLetter: string;     // "A".."E"
  name: string;
  sortOrder: number;
  active: boolean;            // false = soft-deleted (hidden from dropdown)
  caseCount: number;          // how many cases currently use this type
}

export interface RackItem {
  letter: string;              // "A" or "AA"
  name: string;                // "Narcotics Rack"
  count: number;               // 18
  active?: boolean;            // false = hidden from "Register New" dropdown
  sortOrder?: number;          // explicit display order in the sections manager
}

export interface Officer {
  initials: string;
  name: string;
  rank: string;
}

export interface DashboardData {
  officer: Officer;
  racks: RackItem[];
  stats: DashboardStats;
  recentMovements: MovementRow[];
  priorityAlerts: AlertRow[];
}

export interface AlertConfig {
  fslDays: number;
  expertDays: number;
  courtDays: number;
  inspectionCycleDays: number;
  lastInspection: string;
  // Editable police-station name (was hardcoded). The dashboard subheader,
  // report letterhead, and login response all read from this single field.
  station: string;
}

export interface NewCaseInput {
  firOrDd: string;
  itemType: string;
  itemSub?: string;
  section: string;          // letter "A".."E"
  seizingOfficer: string;
  firNo?: string;           // FIR number for register grouping (defaults to id on server)
  status?: CaseStatus;
  itemId?: string;          // MK-xxxx; server auto-generates if omitted
  photo?: string;            // OPTIONAL — URL of the uploaded photo of the seized object
  supportingDoc?: string;   // OPTIONAL — URL of the seizure memo / supporting document
  legalSection?: string;    // OPTIONAL — BNS section no. (e.g. "101" or "BNS 101"); server validates
  legalSections?: string[]; // OPTIONAL — multiple BNS section numbers (multi-select)
  itemTypeId?: number | null; // OPTIONAL — FK to the item_types master row
  description?: string;       // OPTIONAL — free-text specifics, e.g. "80 grams, sealed poly bag"
}

// ---- Case Property entry extension (per the spec) ----------------------
// A "section" is one of the five Malkhana categories (Narcotics = A,
// Weapons = B, Cash & Documents = C, Vehicle = D, Biological/Viscera = E).
// The "Item Type" chosen at registration belongs to one section; its
// popup fields are defined per section in item_type_fields.
export interface ItemTypeField {
  id: number;
  sectionLetter: string;   // "A".."E"
  key: string;             // stable snake_case id (e.g. "gross_weight")
  label: string;           // "Gross Weight"
  fieldType: 'text' | 'number' | 'select' | 'date' | 'time';
  options?: string[];       // for select
  sortOrder: number;
  active: boolean;
}

export interface SectionMeta {
  letter: string;           // "A".."E"
  name: string;             // "Narcotics Rack"
  count: number;
  active: boolean;
}

// The FIR's static master details, entered once and reused per item.
export interface FirMaster {
  firNo: string;            // "FIR 214/2026" / "DD 41/2026"
  recordType?: 'FIR' | 'DD'; // FIR or DD (Daily Diary)
  policeStation: string;
  firDate?: string;         // YYYY-MM-DD
  usSections?: string;      // "NDPS 21, 22" / "BNS 101"
  io?: string;              // Investigating Officer
  // DD-specific
  ddDate?: string;          // YYYY-MM-DD
  natureOfDd?: string;      // UD / Lost Property / Other Misc
  typeCode?: string;        // CMS GDRecord typeCode (e.g. PROPERTY_SEIZURE, LOST_PROPERTY)
  nameOfDeceased?: string;  // UD case
  reportingPerson?: string; // lost property / misc reporter
  // Actual seizure details (the DD under which the property was ACTUALLY seized)
  actualSeizureDdNo?: string; // e.g. "DD 12/2026"
  actualSeizureDate?: string; // YYYY-MM-DD — date property was actually seized
  itemCount?: number;       // number of registered items under this FIR/DD (search hits)
  createdAt?: string;
  // ---- provenance -------------------------------------------------------
  // 'MALKHANA' = this register's own row; 'CMS' = read live from the CMS FIR /
  // GD register (police station's original entry).  CMS rows are selectable but
  // are NOT yet stored here — they are saved as fir_master on registration.
  source?: 'MALKHANA' | 'CMS';
  cmsId?: string | null;
  cmsStatus?: string;       // CMS status text (Under Investigation / LOCKED / …)
  district?: string;
  subject?: string;         // GD entry subject
  narrative?: string;       // Full GD / DD narrative or linked FIR text
  complainantName?: string;
  complainantFatherSpouse?: string;
  complainantAddress?: string;
  complainantMobile?: string;
  incidentPlace?: string;
  incidentDateFrom?: string;
  incidentTimeFrom?: string;
  incidentLandmark?: string;
  firTime?: string;
  gdNumber?: string;
  gdDate?: string;
  gdTime?: string;
  firContents?: string;
  accusedList?: Record<string, unknown>[];
  propertiesList?: Record<string, unknown>[];
  totalPropertyEstimatedValue?: string | number | null;
  caseDiariesCount?: number;
  linkedFirNo?: string;
  linkedFirDate?: string;
  sections?: { act: string; sections: string }[];
}

// CMS / HRMS link health — shown in the header ("CMS: linked · 4,054 FIR").
export interface RegisterLinkStatus {
  configured: boolean;
  ok: boolean;
  database: string;
  checkedAt: string;
  error?: string | null;
  firs?: number | null;
  gds?: number | null;
  sho?: number | null;
  mm?: number | null;
}

// The COMMON fields + per-item type-specific (popup) values for one item.
export interface CasePropertyData {
  itemId: string;
  firNo?: string;
  seizedTime?: string;
  witness1?: string;
  witness2?: string;
  quantity?: string;
  placeOfSeizure?: string;     // where the article was seized
  physicalStorage?: string;    // rack/almirah/yard slot in the Malkhana room
  storageLocation?: string;    // legacy alias (place of seizure)
  photoUrl?: string;
  remarks?: string;
  status?: string;
  // spec common block (Malkhana receipt event)
  receivedBy?: string;         // Malkhana Moharrir name
  malkhanaLocation?: string;   // Malkhana location / placement
  // per-item seal block
  sealSealed?: string;         // Yes / No
  sealNo?: string;             // Seal No. / Mark
  sealBy?: string;             // Sealed By (officer)
  dateOfReceipt?: string;       // when the item was received at the Malkhana
  createdAt?: string;
  fields: { key: string; value: string }[];  // type-specific popup values
}

export interface ScanInput {
  payload?: string;         // raw QR text (JSON or case id)
  caseId?: string;
  toLocation?: string;
  movedBy?: string;
  purpose?: string;
  docRef?: string;
  setStatus?: CaseStatus;
  splitId?: number | null;  // tag the movement to a split (null = main branch)
}

export interface User {
  id: string;
  initials: string;
  name: string;
  /** Short rank shown on screen and in print: HC, ASI, SI, Insp … */
  rank: string;
  /** Full substantive rank behind `rank` (tooltip / exports). */
  substantiveRank?: string;
  /** HRMS raw_rank exactly as stored (same value as `rank` when present). */
  rawRank?: string;
  designation: string;
  station: string;
  upc?: string;
  hrmsRole?: string;
  malkhanaRole?: string;
}

export interface UploadResult {
  url: string;
  filename: string;
  mime: string;
  bytes: number;
}

export interface AuditEntry {
  id: number;
  timestamp: string;        // ISO
  userId: string;           // "MM-001" or "system" or "anonymous"
  userName: string;         // "SI Rakesh Sharma"
  userRank?: string;        // "L/INSP" | "EASI" | "PSI"
  userRole?: string;        // "MM" | "SHO" | "DEV"
  userStation?: string;     // "Chandnibagh" | "All Stations"
  action: string;           // "case.create" | "case.status" | "movement.record" | "section.rename" | "alerts.config" | "login" | "file.upload" | "scan.read" | "scan.record"
  target: string;           // e.g. "FIR 214/2026" or "thresholds"
  details: string;          // human-readable description
}

// ---- Inspection register (Malkhana compliance inspection) ------------
// Mirrors the server's `inspections` table row.  `report` holds the full
// structured body (all 8 form sections); summary fields are duplicated for
// fast list rendering + filtering without parsing JSON on the client.
export type InspectionStatus = 'Compliant' | 'Non-Compliant' | 'Needs Follow-up' | 'Pending';

export interface InspectionReport {
  id: number;
  inspectionId: string;          // INS-2026-0001
  inspectionDate: string;        // YYYY-MM-DD
  inspectionTime: string;        // HH:MM
  policeStation: string;
  inspectingOfficerName: string;
  inspectingOfficerRank: string; // SHO/DSP/SP/Other
  malkhanaInchargeName: string;
  previousInspectionDate?: string;
  overallStatus: InspectionStatus;
  report: InspectionBody;
  signatureUrl?: string;
  createdAt: string;
}

// Structured body — every field is optional so drafts / partial saves work.
export interface InspectionBody {
  registerVerification?: {
    malkhanaRegisterUpdated?: string; malkhanaRegisterRemarks?: string;
    casePropertyRegisterVerified?: string; casePropertyRegisterRemarks?: string;
    generalDiaryCrosscheck?: string; generalDiaryRemarks?: string;
  };
  physicalVerification?: {
    articlesCountMatch?: string; articlesCountRemarks?: string;
    sealsPacketsStatus?: string; sealsPacketsRemarks?: string;
    numberingLabelingCorrect?: string; numberingLabelingCorrectRemarks?: string;
  };
  casePropertyStatus?: {
    courtDisposalPendingCount?: string; ndpsPropertiesDisposalStatus?: string; ndpsPropertiesDisposalRemarks?: string;
    fslExhibitsPendingCount?: string; fslExhibitsRemarks?: string;
    oldUnclaimedPropertyCount?: string; oldUnclaimedPropertyList?: string;
  };
  specialCategoryCheck?: {
    cashGoldSilverVerified?: string; cashGoldSilverRemarks?: string;
    armsAmmunitionChecked?: string; armsAmmunitionRemarks?: string;
    perishableNarcoticsCondition?: string; perishableNarcoticsRemarks?: string;
  };
  malkhanaCondition?: {
    securityLocksSeals?: string; securityLocksSealsRemarks?: string;
    cleanlinessPestControl?: string; cleanlinessPestControlRemarks?: string;
    fireSafety?: string; fireSafetyRemarks?: string;
    storageSpaceAdequacy?: string; storageSpaceAdequacyRemarks?: string;
  };
  discrepanciesFound?: string;
  previousRemarksComplianceStatus?: string; // Complied/Partially Complied/Not Complied
  newRemarksSuggestions?: string;
}

export interface InspectionMeta {
  nextInspectionId: string;
  previousInspectionDate: string | null;
}

// ---- Category of Item master (mirrors server item_categories table) ------
// This is the DB-backed, admin-editable master the Register form reads from.
// `fields` define the popup columns shown for the category; `subTypes` is
// the inner Type dropdown.  Replaces the old static categories.ts source.
export type CatFieldType = 'text' | 'number' | 'select' | 'date' | 'time';

export interface CategoryFieldDef {
  key: string;            // stable snake_case id
  label: string;          // display label
  type: CatFieldType;     // text | number | select | date | time
  options?: string[];     // for select
  placeholder?: string;
  unit?: string;          // e.g. "grams", "Rs."
  required?: boolean;     // enforce non-empty value at registration
}

export interface CategoryOfItem {
  id: string;             // stable id, e.g. "narcotics"
  code?: string;          // unique fixed letter code (A, B, C, ..., I, J...)
  label: string;         // display label, e.g. "Narcotics / NDPS Article"
  sectionLetter: string; // suggested Malkhana Part (A–E)
  subTypeLabel?: string; // label for the sub-type dropdown, e.g. "Narcotic Type"
  subTypeControl?: 'select' | 'radio';
  subTypes?: string[];    // the inner type dropdown options
  fields: CategoryFieldDef[];
  sortOrder?: number;
  active: boolean;
  count?: number;         // number of cases using this category (delete guard)
}

