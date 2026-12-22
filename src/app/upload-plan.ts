import { sql, type Kysely } from "kysely";
import { DETERMINATION_CASTES, DETERMINATION_QUALIFIERS, DETERMINATION_SEXES, type Database } from "../model.js";
import { readSexAndCaste, readWrittenDate } from "../determination-fields.js";
import { DISPOSITIONS } from "../load-dispositions.js";
import {
  ALL,
  EMPTY_QUERY,
  STAFF_READER,
  SPECIMEN_CSV_HEADER,
  STAFF_FILE_KNOWN,
  STAFF_VOLUNTEER_COLUMNS,
  STAFF_VOLUNTEER_VERSION,
  hostNamesOnce,
  listSpecimens,
  sampleVersion,
  specimenCsvRow,
  specimensFileCells,
  staffSpecimenVersion,
  textCell,
  type Reader,
  type SpecimenRow,
  type StaffBlocks,
  volunteerVersion,
} from "./listings.js";
import { otherPrograms, type ChangedRecord, type OtherProgram } from "./upload-atlases.js";
import { ownIdentifications, ownVersion, withOwnIdentification } from "./own-identification.js";
import { oregonToday } from "../oregon-today.js";
import { columnName, type CellType, type XlsxCell, type XlsxRead, type XLSX_REFUSALS } from "./xlsx.js";
import { LEGACY_PARTS, MODIFIED_FORM, legacyName, legacyRowsByFieldNumber, type LegacyRow } from "./legacy-upload.js";
import type { DuckDBConnection } from "@duckdb/node-api";
import { readSpreadsheet, type ReadLimits, type SpreadsheetFormat } from "./xlsx-reader.js";

/**
 * The columns of the specimens download whose cells take one of a few words,
 * with the words: the Excel download offers them as a dropdown, and they are
 * the lists UNIT_RULES holds a cell to, so the file cannot offer a word the
 * comparison would then hold.
 */
export const SPECIMEN_CHOICES = {
  disposition: DISPOSITIONS,
  identificationQualifier: DETERMINATION_QUALIFIERS,
  sex: DETERMINATION_SEXES,
  caste: DETERMINATION_CASTES,
  volunteerSex: DETERMINATION_SEXES,
  volunteerCaste: DETERMINATION_CASTES,
} as const;

/**
 * Comparing an edited copy of the specimens download with what Beeline says
 * now (beeline-kgyd). Nothing here writes: the plan says what differs and what
 * is held, and a later slice applies it. See
 * docs/architecture/loading-an-edited-download.md for the decisions.
 *
 * The file is the Excel download, every cell of it text, so the comparison is
 * exact: a cell is unchanged when its text is Beeline's text, and otherwise it
 * is read strictly by the kind of column it is in. What Beeline says now comes
 * from the download itself, the rows of `listSpecimens` through
 * `specimenCsvRow` and `textCell`, so the two cannot drift.
 *
 * A fact is held or listed whole. The units are a specimen's identification,
 * a specimen's disposition and remarks, and for a sample its dates and method,
 * its locality and its coordinates. A unit that differs is listed only if it
 * is complete (`UNIT_RULES`, the one place that says what complete is);
 * otherwise every cell of it that differs is held with the reason. Nothing
 * here checks that a name is in the taxonomy or a determiner is a known
 * person: those checks come when changes can be applied.
 */

/** A whole file Beeline will not read. */
export const REFUSALS = [
  "too_large",
  "too_large_unpacked",
  "took_too_long",
  "too_many_rows",
  "not_a_zip",
  "protected_file",
  "not_a_workbook",
  "no_such_sheet",
  "too_wide",
  "unreadable",
  "no_specimen_id_column",
  "repeated_column",
  "no_rows",
  // A file with the columns staff's file has and a volunteer's lacks, uploaded by someone who is not staff.
  "staff_file",
  // The samples file has no sampleId column, so no row can be found.
  "no_sample_id_column",
  // The samples file, uploaded by someone who is not staff: only staff may for now.
  "staff_only_samples",
  // A file in old Beeline's format, uploaded by someone who is not staff.
  "staff_only_legacy",
] as const;
export type Refusal = (typeof REFUSALS)[number];
// The reader's refusals are all refusals here.
const _readerRefusalsAreRefusals: (typeof XLSX_REFUSALS)[number] extends Refusal ? true : never = true;
void _readerRefusalsAreRefusals;

/** The column Beeline adds after the last column of a file it hands back with a note on each row (src/app/upload-notes.ts). */
export const NOTE_COLUMN = "Beeline's note";

/** The sheet of the specimens download, and so the sheet that is read. */
export const SHEET_NAME = "specimens";
/** The sheet of the samples download (beeline-kgyd.4.9). */
export const SAMPLES_SHEET_NAME = "samples";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/**
 * The most data rows a file may have, for each kind of file. A samples file may be the whole store's samples (about
 * 71,000 on 2026-12-15, compared in under a minute: docs/architecture/loading-an-edited-download.md). The specimens
 * file stays at 20,000: larger sizes were never measured, and its rows are about three times as wide.
 */
export const MAX_SPECIMENS_ROWS = 20_000;
export const MAX_SAMPLES_ROWS = 100_000;
/** The most rows a file of this kind may have. */
export const maxRowsOf = (kind: "specimens" | "samples"): number => (kind === "samples" ? MAX_SAMPLES_ROWS : MAX_SPECIMENS_ROWS);

/** Why a row, a cell or a unit is held. */
export const HOLD_REASONS = [
  // The whole row, in this order.
  "no_id",
  "repeated",
  "no_specimen",
  "number_disagrees",
  // In a file in old Beeline's format, where a row is found by its field number (LEGACY_HOLDS).
  "no_field_number",
  "field_number_unknown",
  "field_number_shared",
  // A cell that cannot be read.
  "number_unreadable",
  "date_unreadable",
  "converted_to_date",
  "holds_time",
  "holds_formula",
  "converted_other",
  // A unit that is not complete (UNIT_RULES).
  "name_blank",
  "qualifier_unknown",
  "sex_unknown",
  "caste_unknown",
  "caste_sex",
  "date_identified_future",
  "disposition_unknown",
  "remarks_blank",
  "event_date_blank",
  "event_date_future",
  "coordinates_incomplete",
  "latitude_range",
  "longitude_range",
  "uncertainty_invalid",
  // What the file was edited against, and how its rows agree.
  "specimen_changed_since",
  "sample_changed_since",
  "rows_disagree",
  "column_missing",
  // A file in old Beeline's format (LEGACY_HOLDS).
  "modified_unreadable",
  "name_columns_disagree",
  "name_parts_without_genus",
  "name_parts_alone",
  "history_unreadable",
  "qualifier_unclear",
  // A volunteer's identification, which becomes a draft (src/app/upload-drafts.ts): what saveDrafts would refuse,
  // change or drop is held instead, so nothing is saved that the person did not write.
  "not_yours",
  "name_not_in_tree",
  "name_ambiguous",
  "sex_not_draft",
  "caste_not_taken",
  "caste_no_sex",
  "drone_unsaid",
  "already_said",
  "matches_another",
  // A staff member's determination, which becomes a new recorded determination (src/app/upload-determinations.ts).
  "staff_name_unknown",
  "staff_name_ambiguous",
  "staff_name_uncertain",
  "staff_name_either_or",
  "staff_name_species_group",
  "staff_name_morphospecies",
  "staff_name_hybrid",
  "staff_name_not_a_bee",
  "staff_name_qualifier_alone",
  "staff_name_qualifier_misplaced",
  "staff_name_unsupported_marker",
  "staff_name_sex_or_caste",
  "staff_name_unreadable",
  "staff_subspecies_unknown",
  "staff_qualifier_disagrees",
  "staff_qualifier_above_species",
  "determiner_unknown",
  "determiner_ambiguous",
  "determiner_unsaid",
  "date_unsaid",
  "date_before_collection",
  "determination_changed_since",
  "volunteer_named_expert",
  "volunteer_name_qualifier",
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];
/** The reasons only a file in old Beeline's format holds for (src/app/legacy-upload.ts), never the specimens file. */
export const LEGACY_HOLDS: readonly HoldReason[] = [
  "no_field_number",
  "field_number_unknown",
  "field_number_shared",
  "modified_unreadable",
  "name_columns_disagree",
  "name_parts_without_genus",
  "name_parts_alone",
  "history_unreadable",
  "qualifier_unclear",
];
/** The reasons only a volunteer's drafts hold for (src/app/upload-drafts.ts), never the comparison itself. */
export const DRAFT_HOLDS: readonly HoldReason[] = [
  "not_yours",
  "name_not_in_tree",
  "name_ambiguous",
  "sex_not_draft",
  "caste_not_taken",
  "caste_no_sex",
  "drone_unsaid",
  "already_said",
  "matches_another",
];
/** The reasons only a staff member's determinations hold for (src/app/upload-determinations.ts), never the comparison itself. */
export const DETERMINATION_HOLDS: readonly HoldReason[] = [
  "staff_name_unknown",
  "staff_name_ambiguous",
  "staff_name_uncertain",
  "staff_name_either_or",
  "staff_name_species_group",
  "staff_name_morphospecies",
  "staff_name_hybrid",
  "staff_name_not_a_bee",
  "staff_name_qualifier_alone",
  "staff_name_qualifier_misplaced",
  "staff_name_unsupported_marker",
  "staff_name_sex_or_caste",
  "staff_name_unreadable",
  "staff_subspecies_unknown",
  "staff_qualifier_disagrees",
  "staff_qualifier_above_species",
  "determiner_unknown",
  "determiner_ambiguous",
  "determiner_unsaid",
  "date_unsaid",
  "date_before_collection",
  "determination_changed_since",
  "volunteer_named_expert",
  "volunteer_name_qualifier",
];
const ROW_HOLDS: readonly HoldReason[] = ["no_id", "repeated", "no_specimen", "number_disagrees", "no_field_number", "field_number_unknown", "field_number_shared"];

/** What kind of change a cell is, which decides what a later slice may do with it. */
export const CHANGE_KINDS = ["determination", "volunteer_determination", "method_dates", "place", "coordinates", "disposition", "not_applied"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];
export type SpecimenUnit = "determination" | "volunteer_determination" | "disposition";
export type SampleUnit = "method_dates" | "place" | "coordinates";
export type Unit = SpecimenUnit | SampleUnit;
const SPECIMEN_UNITS: readonly SpecimenUnit[] = ["determination", "volunteer_determination", "disposition"];
const SAMPLE_UNITS: readonly SampleUnit[] = ["method_dates", "place", "coordinates"];

/** How a column's cell is read when its text is not Beeline's text. */
export type Reads =
  | "text" // any text: it differs
  | "word" // text compared ignoring case, read as the lower-case word
  | "number" // a plain decimal number
  | "days" // YYYY-MM-DD, or YYYY-MM-DD/YYYY-MM-DD
  | "moment" // YYYY-MM-DD, YYYY-MM or YYYY
  | "names"; // names between `|`, trimmed, blanks dropped: a list, so `A|B` is `A | B`

interface ColumnRule {
  kind: ChangeKind;
  reads: Reads;
}

/**
 * Columns the comparison does not read as differences: the keys that find the
 * row and say what it was edited against, and the field number, which is
 * checked as the row's identity instead.
 */
const NOT_COMPARED = new Set(["specimenId", "specimenVersion", "sampleVersion", "fieldNumber"]);

const RULES = new Map<string, ColumnRule>();
for (const column of SPECIMEN_CSV_HEADER) {
  if (NOT_COMPARED.has(column)) continue;
  RULES.set(column, { kind: "not_applied", reads: "text" });
}
const rule = (column: string, kind: ChangeKind, reads: Reads) => RULES.set(column, { kind, reads });
rule("scientificName", "determination", "text");
rule("identificationQualifier", "determination", "word");
rule("sex", "determination", "word");
rule("caste", "determination", "word");
rule("identifiedBy", "determination", "text");
rule("dateIdentified", "determination", "moment");
// The staff file's second determination: the volunteer's (beeline-rzpu). Not columns of the CSV, so they are ruled here and not above.
rule("volunteerScientificName", "volunteer_determination", "text");
rule("volunteerSex", "volunteer_determination", "word");
rule("volunteerCaste", "volunteer_determination", "word");
rule("volunteerIdentifiedBy", "volunteer_determination", "text");
rule("volunteerDateIdentified", "volunteer_determination", "moment");
rule("samplingProtocol", "method_dates", "text");
rule("eventDate", "method_dates", "days");
rule("locality", "place", "text");
rule("decimalLatitude", "coordinates", "number");
rule("decimalLongitude", "coordinates", "number");
rule("coordinateUncertaintyInMeters", "coordinates", "number");
rule("disposition", "disposition", "text");
rule("occurrenceRemarks", "disposition", "text");
// Beeline writes this as true or false; a spreadsheet may write TRUE. Never applied.
rule("identifiedByExpert", "not_applied", "word");

/**
 * The tabs Beeline puts in the download beside the one that is edited, which
 * are for looking up and are not read from an upload. An upload does not list
 * them as tabs that were not read, and a change to one changes nothing.
 */
export const REFERENCE_TABS = ["names", "identifiers", "collectors", "words", "about"] as const;

/** How a column is read, for the file's own account of what each column takes. */
export const columnRule = (column: string): { reads: Reads; kind: ChangeKind } | undefined => RULES.get(column);

/**
 * The Excel file a person downloads to edit specimens (Peter, 2026-11-17: the
 * uploads are by what a row is, specimens and samples; and the specimens file
 * is for whatever is edited on a specimen, identifying first, not the CSV's
 * 46 columns). A layout is a list of headings in order and the one place that
 * says which columns are read from the file. The comparison finds columns by
 * heading, so a file that has other columns under their own headings (an
 * older download, or the CSV's columns pasted in) is still read: what differs
 * in them is reported as columns Beeline does not read from this file.
 *
 * - `recognise`: to recognise the bee. Shaded, not read. `fieldNumber` is
 *   still checked as the row's identity.
 * - `read`: the columns the comparison takes as differences, white and
 *   bold-headed: the specimen's two units, its identification and its
 *   disposition with its remarks.
 * - then the bookkeeping columns, shaded, read but not to be edited. The
 *   `sampleVersion` of the CSV is not among them: only a sample's units use
 *   it, and the specimens file reads none of those.
 *
 * The comparison still holds rules for a sample's dates and method, its
 * locality and coordinates, but the specimens file does not read those
 * columns: the samples file does, with its own layout (SAMPLES_LAYOUT).
 */
export const BOOKKEEPING_COLUMNS = ["specimenId", "specimenVersion"] as const;

export interface Layout {
  /** Which file this is: the specimens file, or the samples file, whose rows are samples (src/app/samples-upload-plan.ts). */
  kind: "specimens" | "samples";
  /** The column that finds a row, which a file cannot do without: `specimenId`, or `sampleId`. */
  idColumn: string;
  /** The tab that is read. */
  sheetName: string;
  /** The headings Beeline knows by name: any other heading in a file is a column it did not read. */
  known: readonly string[];
  recognise: readonly string[];
  read: readonly string[];
  /**
   * Columns that say the file is another layout's, which is refused whole
   * (`staff_file`): a volunteer's upload of staff's file, whose cells are the
   * identification of record and an expert's name among them.
   */
  refuses: readonly string[];
  /** Every heading, in order. */
  headings: readonly string[];
  /** The headings shaded grey: those that only recognise the bee, and the bookkeeping ones that must be left alone. */
  shaded: readonly string[];
  /**
   * A file in old Beeline's format (src/legacy-export.ts), whose rows are found by `fieldNumber` and not by the
   * `specimenId` it also has (the old specimen number), and whose version is `beelineModified`. Staff's only.
   */
  legacy?: true;
}

const layout = (
  recognise: readonly string[],
  read: readonly string[],
  refuses: readonly string[] = [],
  /** The staff file's own: its extra bookkeeping column, and the headings it knows by name (`STAFF_FILE_KNOWN`). */
  own: { bookkeeping: readonly string[]; known: readonly string[] } = { bookkeeping: BOOKKEEPING_COLUMNS, known: SPECIMEN_CSV_HEADER },
): Layout => ({
  kind: "specimens",
  idColumn: "specimenId",
  sheetName: SHEET_NAME,
  known: own.known,
  recognise,
  read,
  refuses,
  headings: [...recognise, ...read, ...own.bookkeeping],
  shaded: [...recognise, ...own.bookkeeping],
});

const RECOGNISE = [
  "fieldNumber",
  "sampleNumber",
  "specimenNumber",
  "recordedBy",
  "eventDate",
  "samplingProtocol",
  "locality",
  "county",
  "stateProvince",
  "decimalLatitude",
  "decimalLongitude",
  "coordinateUncertaintyInMeters",
  "minimumElevationInMeters",
  "maximumElevationInMeters",
  "associatedTaxa",
  "hostFamily",
];

export const SPECIMENS_LAYOUT: Layout = layout(
  RECOGNISE,
  [
    // The expert's determination (the Darwin Core block), then the volunteer's (beeline-rzpu).
    "scientificName",
    "identificationQualifier",
    "sex",
    "caste",
    "identifiedBy",
    "dateIdentified",
    ...STAFF_VOLUNTEER_COLUMNS,
    "disposition",
    "occurrenceRemarks",
  ],
  [],
  { bookkeeping: [...BOOKKEEPING_COLUMNS, STAFF_VOLUNTEER_VERSION], known: STAFF_FILE_KNOWN },
);

/**
 * The file of someone who is not staff (Peter, 2026-11-18): the same columns to
 * recognise the bee, then only what they may change, their own name, sex and
 * caste, which become drafts as on Identify specimens. No qualifier, date
 * identified, disposition or remark, none of which a volunteer may change, and
 * no identifiedBy: every row is the person's own identification and a draft is
 * credited to whoever is signed in, so the column would say nothing. A file
 * with staff's columns is refused, since its names are the identification of
 * record and would come back as the volunteer's own.
 */
export const VOLUNTEER_LAYOUT: Layout = layout(
  RECOGNISE,
  ["scientificName", "sex", "caste"],
  SPECIMENS_LAYOUT.read.filter((c) => !["scientificName", "sex", "caste"].includes(c)),
);

/**
 * The Excel file a staff member downloads to edit samples, one row for each
 * sample (beeline-kgyd.4.9, Peter, 2026-11-19: it will be "the main way trap
 * samples are created and updated"). Every column but the last two is white
 * and read, `fieldNumber` being the sample's number, which finds nothing but
 * checks that a row is the sample it says; the last two are grey and left
 * alone: `sampleId` finds the row (a blank one is a new trap sample) and
 * `sampleVersion` says what the row was written against. Which columns the
 * comparison takes, and by what rule, is src/app/samples-upload-plan.ts.
 */
export const SAMPLES_READ = [
  "fieldNumber",
  "recordedBy",
  "eventDate",
  "samplingProtocol",
  "trapCount",
  "specimenCount",
  "decimalLatitude",
  "decimalLongitude",
  "coordinateUncertaintyInMeters",
  "countryCode",
  "stateProvince",
  "county",
  "locality",
] as const;
export const SAMPLES_BOOKKEEPING = ["sampleId", "sampleVersion"] as const;
export const SAMPLES_LAYOUT: Layout = {
  kind: "samples",
  idColumn: "sampleId",
  sheetName: SAMPLES_SHEET_NAME,
  known: [...SAMPLES_READ, ...SAMPLES_BOOKKEEPING],
  recognise: [],
  read: SAMPLES_READ,
  refuses: [],
  headings: [...SAMPLES_READ, ...SAMPLES_BOOKKEEPING],
  shaded: SAMPLES_BOOKKEEPING,
};

/**
 * Old Beeline's format, the layout of `/exports/occurrences.csv` (src/legacy-export.ts, beeline-e9pl). What is read: the
 * identification as a whole name (`scientificName`) or in its parts, `identifiedBy`, `sex`, `caste` and
 * `occurrenceRemarks`. `fieldNumber` finds the row, and `specimenId` (the old specimen number) only checks that the row
 * found is the one the file was made from. The volunteer columns are never read, nor is any other: they are reported as
 * columns that were not read.
 */
export const LEGACY_READ = ["scientificName", "family", "genus", "subgenus", "specificEpithet", "sex", "caste", "identifiedBy", "occurrenceRemarks"] as const;
/** The columns of a file in this format that the comparison takes as differences: the ones the specimens file's units have a rule for. */
const LEGACY_COMPARED: readonly string[] = LEGACY_READ.filter((c) => RULES.has(c));
export const LEGACY_LAYOUT: Layout = {
  kind: "specimens",
  idColumn: "fieldNumber",
  sheetName: SHEET_NAME,
  known: ["fieldNumber", "specimenId", "sampleId", ...LEGACY_READ, "beelineModified"],
  recognise: [],
  read: LEGACY_READ,
  refuses: [],
  headings: [],
  shaded: [],
  legacy: true,
};

/** The columns that say a file is in old Beeline's format: none of them is a column of the specimens or samples file. */
const LEGACY_SIGNATURE = ["fieldNumber", "familyVolDet", "genusVolDet", "speciesVolDet"] as const;
/**
 * Whether a file's headings are old Beeline's format's: the volunteer columns, or, in a file with those deleted, the columns
 * only this format has beside the field number (the time of the row's last change and a label or error column).
 */
const isLegacyHeadings = (headings: ReadonlySet<string>): boolean =>
  LEGACY_SIGNATURE.every((h) => headings.has(h)) || (headings.has("fieldNumber") && headings.has("beelineModified") && (headings.has("dateLabelPrint") || headings.has("errorFlags")));

// A layout cannot say a column is read that the comparison has no unit for, or that the download does not have.
for (const [name, l] of [["specimens", SPECIMENS_LAYOUT], ["volunteer", VOLUNTEER_LAYOUT]] as const) {
  const known = new Set<string>(l.known);
  for (const c of l.headings) if (!known.has(c)) throw new Error(`the ${name} layout has a heading that is not a column of the download: ${c}`);
  for (const c of l.read) if (RULES.get(c) === undefined || RULES.get(c)!.kind === "not_applied") throw new Error(`the ${name} layout reads ${c}, which the comparison does not take`);
}

/** What the comparison can read, for tests of the rules the samples file shares: every column that belongs to a unit. */
export const UNIT_COLUMNS: readonly string[] = [...SPECIMEN_CSV_HEADER, ...STAFF_VOLUNTEER_COLUMNS].filter((c) => RULES.get(c) !== undefined && RULES.get(c)!.kind !== "not_applied");

/** The most row numbers an item names; a count says how many more there are. A file of thousands of rows of one sample must not print them all. */
export const ROWS_NAMED = 10;
const firstRows = (rows: readonly number[]): { rows: number[]; moreRows: number } => ({ rows: rows.slice(0, ROWS_NAMED), moreRows: Math.max(0, rows.length - ROWS_NAMED) });

/** The columns of the download a plan can say something about, in the download's order. */
export const COMPARED_COLUMNS: readonly string[] = [...SPECIMEN_CSV_HEADER, ...STAFF_VOLUNTEER_COLUMNS].filter((c) => RULES.has(c));
const columnsOfUnit = (unit: ChangeKind): string[] => COMPARED_COLUMNS.filter((c) => RULES.get(c)!.kind === unit);

export interface SeasonSplit {
  active: number;
  settled: number;
  /** Rows that name no specimen Beeline has, so no sample and no season. */
  unplaced: number;
}

export interface PlanCounts {
  /** Every data row in the file. */
  rows: SeasonSplit;
  /** Rows of a specimen whose every compared cell agrees with Beeline's. */
  unchanged: SeasonSplit;
  /** Rows with at least one cell that differs or is held, whether its unit is held or not. */
  withDifferences: SeasonSplit;
  /** Rows not compared at all (the first four hold reasons). */
  held: SeasonSplit;
}

/** What a cell says, as read by the kind of column it is in. A later step reads this, not the text. */
export type CellValue =
  | { kind: "blank" }
  | { kind: "text"; text: string }
  /** Lower-cased: sex, caste, a qualifier. */
  | { kind: "word"; word: string }
  | { kind: "number"; number: number }
  /** A day is `start` equal to `end`. */
  | { kind: "days"; start: string; end: string }
  /** `date` is as written: `2025`, `2025-07` or `2025-07-14`. */
  | { kind: "moment"; date: string; precision: "year" | "month" | "day" }
  /** The names of a list, in order. */
  | { kind: "list"; items: string[] };

/** One cell of a unit, as the file gives it and as Beeline has it. */
export interface UnitCell {
  column: string;
  /** What Beeline says now, as the download writes it; "" for none. */
  was: string;
  /** What the file says, trimmed; "" for none. */
  fileSays: string;
  /** The file's cell as read. */
  value: CellValue;
  differs: boolean;
}

/**
 * A specimen's identification or disposition that differs from Beeline's,
 * complete: every cell of the unit that the file has, with which differ. At
 * least one does.
 */
export interface SpecimenDifference {
  unit: SpecimenUnit;
  /** The row in the file, the header being row 1. */
  row: number;
  specimenId: number;
  sampleId: number;
  /**
   * The determination this unit's cells were read from when the file was downloaded; null for a specimen with none. For the
   * `determination` unit of the staff file it is the expert block's (the first tier of schema/110), and for
   * `volunteer_determination` the volunteer block's (`nameStaffBlocks`), so each unit is checked against its own. For a volunteer's
   * file and a file in old Beeline's format it is the determination of record.
   */
  determinationId: number | null;
  /**
   * For the `determination` unit of the staff file: whether the volunteer block changed since the file was downloaded (its
   * `volunteerVersion` is not the specimen's now, or the file has none). An expert-column edit by someone who is not marked is
   * recorded as a volunteer's and so displaces the volunteer block's name: it must not, if the editor never saw that name.
   */
  volunteerStale?: boolean;
  /** The volunteer block's determination when the comparison read the specimen: what the recording expects to still stand. */
  volunteerBlockId?: number | null;
  /**
   * In a file in old Beeline's format only: the expert determination whose name and determiner the export showed for the row,
   * or null where it showed the old record's own text or nothing. It is what an edit to the name or the identifier is an edit of,
   * and it is not the determination of record, which may be a volunteer's the file never showed.
   */
  shownDeterminationId?: number | null;
  fieldNumber: string | null;
  cells: UnitCell[];
}

/** A sample's dates and method, locality or coordinates that differ, complete, once for the sample. */
export interface SampleDifference {
  unit: SampleUnit;
  sampleId: number;
  sampleNumber: string;
  sample: SampleLabel;
  cells: UnitCell[];
  /** The first rows of the sample that the file holds (at most ROWS_NAMED), the header being row 1. */
  rows: number[];
  /** How many more rows of the sample the file holds. */
  moreRows: number;
  /** Every row of the sample the file holds. */
  everyRow: number[];
  specimensInFile: number;
  specimensInSample: number;
  /** Whether any label of the sample is on paper (the printed_sample view). */
  printed: boolean;
}

/** A difference in a column Beeline never reads from a file. */
export interface CellChange {
  row: number;
  specimenId: number;
  fieldNumber: string | null;
  column: string;
  was: string;
  fileSays: string;
}

/** A sample as the listings name it: its number, who collected it and when. */
export interface SampleLabel {
  id: number;
  number: string;
  /** Everyone who collected it, in the label form the listings use. */
  collectors: string[];
  dateStart: Date;
  dateEnd: Date;
}

export interface HeldCell {
  /** Set where rows of a sample say different things: the first rows that say this (at most ROWS_NAMED). */
  rows?: number[];
  /** How many more rows say it. */
  moreRows?: number;
  column: string;
  was: string;
  fileSays: string;
}

export interface HeldItem {
  reason: HoldReason;
  /** The first row concerned, the header being row 1. */
  row: number;
  /** The first rows concerned, where more than one is (at most ROWS_NAMED). */
  rows: number[];
  /** How many more rows are concerned. */
  moreRows: number;
  /** Every row concerned, for the note each gets in the file (src/app/upload-notes.ts). */
  everyRow: number[];
  specimenId: number | null;
  fieldNumber: string | null;
  sampleNumber: string | null;
  sample: SampleLabel | null;
  /** The unit held, where a unit is. */
  unit: ChangeKind | null;
  /** The cell that caused the hold, or the first differing cell of the unit. */
  column: string | null;
  /** Every cell held with it. */
  columns: string[];
  /** The same cells, with what Beeline says and what the file says for each. */
  cells: HeldCell[];
  /** What the file said that could not be used, or what it said about the field number. */
  detail: string;
}

/** A column of the file that is not a column of the download, so was not read. */
export interface UnrecognisedColumn {
  /** The column's letter in the spreadsheet. */
  letter: string;
  header: string;
  /** The download column it matches except for case or spaces, which is probably what was meant. */
  probably: string | null;
}

export interface UploadPlan {
  counts: PlanCounts;
  /** Columns of the file that were not read. */
  unrecognised: UnrecognisedColumn[];
  /** Sheets of the workbook that were not read. */
  otherSheets: string[];
  /** A specimen's identification or disposition that differs and is complete. */
  differences: SpecimenDifference[];
  /** A sample's dates and method, locality or coordinates that differ and are complete. */
  sampleDifferences: SampleDifference[];
  held: HeldItem[];
  /** Differences in columns Beeline does not read from this file: the columns that only help recognise the bee, and those it never reads. */
  notApplied: CellChange[];
  /** The specimens the file's rows were matched to, in the file's order: every row not held whole. */
  matched: number[];
  /**
   * The programs other than the ones the person leads whose specimens' disposition or remarks the file changes, each with
   * a count (beeline-kgyd.13). A change of identification is not counted: taxonomists identify bees for one another's
   * atlases. Nothing is applied from this file yet, so this is shown and not asked about; the apply that comes will
   * ask. Null where the comparison was made without saying who is uploading.
   */
  otherPrograms: OtherProgram[] | null;
  /**
   * The file was in old Beeline's format, which has no date identified: a changed identification from it is recorded with
   * no date, where the specimens file's is held until the person gives one (src/app/upload-determinations.ts).
   */
  legacyFormat: boolean;
  /**
   * Determination units that are complete and were held only because the row's version is not the specimen's now
   * (`specimen_changed_since`), each with the hold it was given. The staff upload works out what each would record: one that
   * says what a determination of the specimen already says, as a file uploaded twice does, is not held, since it records
   * nothing (src/app/upload-determinations.ts). Everything else about them stays a hold.
   */
  stale?: Array<{ difference: SpecimenDifference; held: HeldItem }>;
}

/**
 * Who the comparison reads as. Staff's file is compared with what staff are
 * shown: every location, and the identification of record. A volunteer's file
 * is compared with what their own download wrote (Peter, 2026-11-18): the
 * locations they may not see blank, as their listing blanks them, and their
 * own identification in place of the record's (src/app/own-identification.ts).
 * So the preview never shows them a value their file did not, and a cell they
 * left alone is never a difference.
 */
export interface Viewpoint {
  reader: Reader;
  /** The person whose own identification the file carries: the determiner, for a volunteer's file. Absent for staff's. */
  ownOf?: number;
}

export const STAFF_VIEW: Viewpoint = { reader: STAFF_READER };

export interface ParsedUpload {
  /** Which columns are read from the file: the specimens layout, unless a test or a later upload says otherwise. */
  layout: Layout;
  /** An Excel workbook, or a CSV file, whose result file comes back as the same kind. */
  format: SpreadsheetFormat;
  /** Column name to its position in a row. */
  columns: Map<string, number>;
  /** Every heading of the file by its position, "" where there is none: what the file with notes repeats. */
  header: string[];
  /** The tab that was read, and the row of the sheet its headings are in: where the file with notes adds its column. */
  sheetName: string;
  headerRow: number;
  unrecognised: UnrecognisedColumn[];
  /** The names of the workbook's other sheets, which were not read. */
  otherSheets: string[];
  /** Data rows with their row number in the sheet (the header is the first). Rows with nothing in them are left out. */
  rows: Array<{ row: number; cells: Map<number, XlsxCell> }>;
}

export type Parsed = { ok: true; upload: ParsedUpload } | { ok: false; refusal: Refusal; detail?: string };
export type PlanResult = { ok: true; plan: UploadPlan; rowCount: number } | { ok: false; refusal: Refusal; detail?: string };

// --- Reading the file ---

const squashed = (header: string) => header.replace(/\s+/g, "").toLowerCase();

/**
 * Whether a file can be read at all, and if so its columns and rows. The layout says which file this is expected to
 * be, and so which tab is read.
 */
export async function parseUpload(bytes: Uint8Array, limits: Partial<ReadLimits> = {}, layout: Layout = SPECIMENS_LAYOUT): Promise<Parsed> {
  // The sheet the download names, which is the one the person edits; a workbook with only one sheet is read whatever it is called.
  const read = await readSpreadsheet(bytes, { maxBytes: MAX_FILE_BYTES, maxRows: maxRowsOf(layout.kind) + 1, sheetName: layout.sheetName, ...limits });
  return parseSheet(read, layout, (limits.maxRows ?? maxRowsOf(layout.kind) + 1) - 1);
}

/**
 * `parseUpload` for a file that may be either upload: the specimens file (read as `layout`) or the samples file. Which
 * it is comes from the file itself, each time it is read, so nothing is stored about it: a heading `sampleId` and no
 * heading `specimenId` is a samples file, and so is a tab named `samples` with no `specimenId` (which then says
 * what is missing, and not that a specimen column is).
 */
export async function parseAnyUpload(bytes: Uint8Array, limits: Partial<ReadLimits> = {}, layout: Layout = SPECIMENS_LAYOUT): Promise<Parsed> {
  // The kind of file is known only once its headings are read, so read up to the larger limit, and parseSheet refuses
  // by the limit of the file's own kind.
  const read = await readSpreadsheet(bytes, { maxBytes: MAX_FILE_BYTES, maxRows: MAX_SAMPLES_ROWS + 1, sheetName: [layout.sheetName, SAMPLES_SHEET_NAME], ...limits });
  // A file past the larger limit is refused before its headings are seen, so the sentence names that limit.
  const readLimit = (limits.maxRows ?? MAX_SAMPLES_ROWS + 1) - 1;
  if (read.ok) {
    const headings = new Set([...(read.sheet.rows[0]?.cells.values() ?? [])].map((c) => c.text.trim()));
    // Old Beeline's format is told by its own columns, whatever the file is called.
    if (isLegacyHeadings(headings)) return parseSheet(read, LEGACY_LAYOUT, readLimit);
    if (!headings.has("specimenId") && (headings.has("sampleId") || read.sheet.name === SAMPLES_SHEET_NAME)) return parseSheet(read, SAMPLES_LAYOUT, readLimit);
  }
  return parseSheet(read, layout, readLimit);
}

function parseSheet(read: XlsxRead & { format: SpreadsheetFormat }, layout: Layout, readLimit: number): Parsed {
  if (!read.ok) {
    // For too_many_rows the detail is the limit the reader stopped at; for no_such_sheet, the workbook's sheet names.
    const detail = read.refusal === "too_many_rows" ? String(readLimit) : read.sheets === undefined ? undefined : JSON.stringify(read.sheets);
    return { ok: false, refusal: read.refusal, ...(detail === undefined ? {} : { detail }) };
  }
  const [head, ...body] = read.sheet.rows;
  const known = new Set<string>(layout.known);
  const columns = new Map<string, number>();
  const unrecognised: UnrecognisedColumn[] = [];
  const headings: string[] = [];
  if (head !== undefined) {
    for (const [at, cell] of [...head.cells.entries()].sort((a, b) => a[0] - b[0])) {
      const header = cell.text.trim();
      headings[at] = header;
      // The column Beeline adds to a file it hands back with notes: never read, and not a column it failed to read.
      if (header === "" || header === NOTE_COLUMN) continue;
      if (known.has(header)) {
        // Two columns of one name: which one is meant cannot be told.
        if (columns.has(header)) return { ok: false, refusal: "repeated_column", detail: header };
        columns.set(header, at);
      } else {
        const probably = layout.known.find((name) => squashed(name) === squashed(header)) ?? null;
        unrecognised.push({ letter: columnName(at), header, probably });
      }
    }
  }
  const foreign = layout.refuses.find((c) => columns.has(c));
  if (foreign !== undefined) return { ok: false, refusal: "staff_file", detail: foreign };
  if (!columns.has(layout.idColumn)) {
    return {
      ok: false,
      refusal: layout.kind === "samples" ? "no_sample_id_column" : "no_specimen_id_column",
      ...(unrecognised.find((u) => u.probably === layout.idColumn) ? { detail: layout.idColumn } : {}),
    };
  }
  const rows = body.filter((r) => [...r.cells.values()].some((c) => c.text.trim() !== ""));
  if (rows.length > maxRowsOf(layout.kind)) return { ok: false, refusal: "too_many_rows", detail: String(maxRowsOf(layout.kind)) };
  if (rows.length === 0) return { ok: false, refusal: "no_rows" };
  const header = Array.from({ length: headings.length }, (_, at) => headings[at] ?? "");
  return { ok: true, upload: { layout, format: read.format, columns, header, sheetName: read.sheet.name, headerRow: head?.row ?? 1, unrecognised, otherSheets: read.otherSheets.filter((n) => !(REFERENCE_TABS as readonly string[]).includes(n)), rows } };
}

// --- Reading a cell ---

export type CellProblem = "number_unreadable" | "date_unreadable" | "converted_to_date" | "holds_time" | "holds_formula" | "converted_other";

/** A cell as the strict reading found it: what it says, or why it cannot be used. */
export interface Evaluated {
  column: string;
  /** Beeline's text for the cell, trimmed. */
  nowText: string;
  /** The file's text, trimmed. */
  fileText: string;
  value: CellValue;
  differs: boolean;
  problem: CellProblem | null;
}

const BLANK: CellValue = { kind: "blank" };

/** A line break inside a cell, however the spreadsheet saved it, as a line feed. */
export const foldBreaks = (text: string): string => text.replace(/\r\n?/g, "\n");

/** Excel keeps a number to 15 significant digits, so a longer one a person converts or pastes comes back rounded. */
const roundedTo15 = (text: string): number | null => {
  const n = Number(text);
  return PLAIN_NUMBER.test(text) && Number.isFinite(n) ? Number(n.toPrecision(15)) : null;
};

const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)$/;
const NUMBER_WITH_EXPONENT = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** A real calendar day as `YYYY-MM-DD`, or null. */
function validDay(text: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m === null) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1000 || date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return text;
}

/**
 * Beeline's own value for a cell, from the text the download writes. The number a download wrote as `1e-7` is that
 * number, which is not a thing a person would type and so not a thing the strict reading of a person's text takes.
 * What the text of a number is, is the number: `String(n)` and `Number(text)` are each other's inverse.
 */
function readOwn(reads: Reads, text: string): CellValue {
  if (reads === "number" && text !== "") {
    const number = Number(text);
    if (Number.isFinite(number)) return { kind: "number", number };
  }
  const read = readText(reads, text, "text");
  return isProblem(read) ? { kind: "text", text } : read;
}

/** What a cell of this text says, or the problem if it says nothing the column can use. `type` allows an exponent only on a number. */
function readText(reads: Reads, text: string, type: CellType): CellValue | CellProblem {
  if (text === "") return BLANK;
  switch (reads) {
    case "text":
      return { kind: "text", text };
    case "word":
      return { kind: "word", word: text.toLowerCase() };
    case "number": {
      if (!(type === "number" ? NUMBER_WITH_EXPONENT : PLAIN_NUMBER).test(text)) return "number_unreadable";
      const number = Number(text);
      return Number.isFinite(number) ? { kind: "number", number } : "number_unreadable";
    }
    case "days": {
      const m = /^(\d{4}-\d{2}-\d{2})(?:\/(\d{4}-\d{2}-\d{2}))?$/.exec(text);
      if (m === null) return "date_unreadable";
      const start = validDay(m[1]!);
      const end = m[2] === undefined ? start : validDay(m[2]);
      return start === null || end === null || end < start ? "date_unreadable" : { kind: "days", start, end };
    }
    case "names": {
      const items = text.split("|").map((t) => t.trim()).filter((t) => t !== "");
      return items.length === 0 ? BLANK : { kind: "list", items };
    }
    case "moment": {
      // Typed text is ambiguous, so only the forms the download itself writes are read (sheetForms false).
      const when = readWrittenDate(text, { sheetForms: false });
      if (when.kind !== "date") return "date_unreadable";
      // A day before the year 1000 was never read here, and a typo such as 0024-05-01 should not pass.
      if (when.precision === "day" && Number(when.first.slice(0, 4)) < 1000) return "date_unreadable";
      return { kind: "moment", date: text, precision: when.precision };
    }
  }
}

const isProblem = (read: CellValue | CellProblem): read is CellProblem => typeof read === "string";

const sameValue = (a: CellValue, b: CellValue): boolean => {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "blank":
      return true;
    case "text":
      return a.text === (b as typeof a).text;
    case "word":
      return a.word === (b as typeof a).word;
    case "number":
      return a.number === (b as typeof a).number;
    case "days":
      return a.start === (b as typeof a).start && a.end === (b as typeof a).end;
    case "moment":
      return a.date === (b as typeof a).date;
    case "list": {
      const other = (b as typeof a).items;
      return a.items.length === other.length && a.items.every((item, at) => item === other[at]);
    }
  }
};

const PROBLEM_OF_TYPE: Partial<Record<CellType, CellProblem>> = {
  date: "converted_to_date",
  formula: "holds_formula",
  boolean: "converted_other",
  error: "converted_other",
};

/**
 * One cell of a row against what Beeline says. Exact first: the file's text,
 * trimmed, is Beeline's text, whatever the cell's type. Otherwise the cell is
 * read strictly by the column's kind, and one the spreadsheet converted (to a
 * date, a formula, a boolean or an error) or that is not in the form the
 * column takes is a problem, not a value.
 */
function evaluate(column: string, cell: XlsxCell | undefined, nowText: string, applied: boolean): Evaluated {
  return evaluateAs(RULES.get(column)!.reads, column, cell, nowText, applied);
}

/** `evaluate` for a column read in the way `reads` says: the samples file's columns are not the specimens download's (src/app/samples-upload-plan.ts). */
export function evaluateAs(reads: Reads, column: string, cell: XlsxCell | undefined, nowText: string, applied: boolean): Evaluated {
  const fileText = foldBreaks(cell?.text ?? "").trim();
  const type: CellType = cell?.type ?? "text";
  const was = foldBreaks(nowText).trim();
  // The file's text is Beeline's text here, so the value is Beeline's.
  const lenient = (): CellValue => readOwn(reads, fileText);
  if (fileText === was) return { column, nowText: was, fileText, value: lenient(), differs: false, problem: null };
  // A number the spreadsheet stored, which it keeps to 15 digits: it is Beeline's number where that is Beeline's number to 15 digits.
  // A text cell is not rounded, so a person who types fewer digits is still seen to have changed them.
  // Unchanged, so the value is Beeline's own and not the file's rounded one.
  if (type === "number" && reads === "number" && roundedTo15(was) === Number(fileText) && roundedTo15(was) !== null) {
    return { column, nowText: was, fileText, value: readOwn(reads, was), differs: false, problem: null };
  }
  // A column Beeline does not read from this file has no unit to hold: a difference is listed, whatever the cell is.
  if (!applied) {
    const read = readText(reads, fileText, "text");
    const value = isProblem(read) ? ({ kind: "text", text: fileText } as const) : read;
    return { column, nowText: was, fileText, value, differs: !sameValue(value, readOwn(reads, was)), problem: null };
  }
  // A real date cell in a date column is that day: the file stores it as a serial and the workbook's date system,
  // which is unambiguous, unlike typed text. Staff fill the file by pasting rows from other sheets, which bring their
  // cell types with them. A date with a time of day is not a day, and is held.
  if (type === "date" && (reads === "days" || reads === "moment")) {
    if (/\d\s+\d/.test(fileText)) return { column, nowText: was, fileText, value: { kind: "text", text: fileText }, differs: true, problem: "holds_time" };
    const read = readText(reads, fileText, "text");
    if (isProblem(read)) return { column, nowText: was, fileText, value: { kind: "text", text: fileText }, differs: true, problem: read };
    return { column, nowText: was, fileText, value: read, differs: !sameValue(read, readOwn(reads, was)), problem: null };
  }
  const convertedTo = PROBLEM_OF_TYPE[type];
  if (convertedTo !== undefined) {
    return { column, nowText: was, fileText, value: { kind: "text", text: fileText }, differs: true, problem: convertedTo };
  }
  const read = readText(reads, fileText, type);
  if (isProblem(read)) return { column, nowText: was, fileText, value: { kind: "text", text: fileText }, differs: true, problem: read };
  return { column, nowText: was, fileText, value: read, differs: !sameValue(read, readOwn(reads, was)), problem: null };
}

/** A cell the file does not have, as Beeline's own: what a unit is completed with when the file leaves its column out. */
export function fromBeeline(column: string, nowText: string, reads: Reads = RULES.get(column)!.reads): Evaluated {
  const was = foldBreaks(nowText).trim();
  return { column, nowText: was, fileText: was, value: readOwn(reads, was), differs: false, problem: null };
}

// --- When a unit is complete ---

/** Why a unit is not complete, and the cell that says so. */
interface Incomplete {
  reason: HoldReason;
  column: string;
}

export const MAX_INTEGER = 2_147_483_647;


export type UnitCells = ReadonlyMap<string, Evaluated>;
const blank = (cells: UnitCells, column: string): boolean => cells.get(column)!.value.kind === "blank";
const wordOf = (cells: UnitCells, column: string): string | null => {
  const v = cells.get(column)!.value;
  return v.kind === "word" ? v.word : v.kind === "text" ? v.text : null;
};
const textOf = (cells: UnitCells, column: string): string => {
  const v = cells.get(column)!.value;
  return v.kind === "text" ? v.text : v.kind === "word" ? v.word : "";
};

/**
 * What each unit needs to be complete, and the only place that says so. Each
 * returns the first thing that is wrong, or null. What the store can hold is
 * the rule where the schema has a CHECK: schema/040 for an identification,
 * schema/030 for a disposition and for coordinates. A name being in the
 * taxonomy, or a determiner being a known person, is not checked: that comes
 * when changes can be applied.
 */
/** The columns a determination's cells are in: the expert block's, or the volunteer block's, which has no qualifier. */
interface DeterminationColumns {
  name: string;
  qualifier: string | null;
  sex: string;
  caste: string;
  when: string;
}
const EXPERT_BLOCK: DeterminationColumns = { name: "scientificName", qualifier: "identificationQualifier", sex: "sex", caste: "caste", when: "dateIdentified" };
export const VOLUNTEER_BLOCK: DeterminationColumns = { name: "volunteerScientificName", qualifier: null, sex: "volunteerSex", caste: "volunteerCaste", when: "volunteerDateIdentified" };

function determinationComplete(cells: UnitCells, today: string, c: DeterminationColumns, strictWords: boolean): Incomplete | null {
  if (blank(cells, c.name)) return { reason: "name_blank", column: c.name };
  const qualifier = c.qualifier === null ? null : wordOf(cells, c.qualifier);
  if (c.qualifier !== null && qualifier !== null && !(DETERMINATION_QUALIFIERS as readonly string[]).includes(qualifier)) return { reason: "qualifier_unknown", column: c.qualifier };
  if (strictWords) {
    // The volunteer's own file reads only the words the CHECKs allow: src/app/upload-drafts.ts takes the cells' text as it is, so a word the
    // reader would read ("queen", "f") must stay held there, or saveDrafts would save the draft without it.
    const sex = wordOf(cells, c.sex);
    if (sex !== null && !(DETERMINATION_SEXES as readonly string[]).includes(sex)) return { reason: "sex_unknown", column: c.sex };
    const caste = wordOf(cells, c.caste);
    if (caste !== null && !(DETERMINATION_CASTES as readonly string[]).includes(caste)) return { reason: "caste_unknown", column: c.caste };
    // The CHECK on determination: a drone is male and a male is a drone, where both are said.
    if (caste !== null && sex !== null && (caste === "drone") !== (sex === "male")) return { reason: "caste_sex", column: c.caste };
  } else {
    const said = readSexAndCaste(wordOf(cells, c.sex), wordOf(cells, c.caste));
    if (said.kind === "hold") return { reason: said.code, column: said.code === "sex_unknown" ? c.sex : c.caste };
  }
  const when = cells.get(c.when)!.value;
  if (when.kind === "moment") {
    // The first day of the period said: a year or month that has begun is not in the future.
    const first = when.precision === "year" ? `${when.date}-01-01` : when.precision === "month" ? `${when.date}-01` : when.date;
    if (first > today) return { reason: "date_identified_future", column: c.when };
  }
  return null;
}

export const UNIT_RULES: Record<Unit, (cells: UnitCells, today: string, strictWords?: boolean) => Incomplete | null> = {
  determination: (cells, today, strictWords = false) => determinationComplete(cells, today, EXPERT_BLOCK, strictWords),
  volunteer_determination: (cells, today) => determinationComplete(cells, today, VOLUNTEER_BLOCK, false),
  disposition(cells) {
    const disposition = textOf(cells, "disposition");
    if (disposition !== "" && !(DISPOSITIONS as readonly string[]).includes(disposition)) return { reason: "disposition_unknown", column: "disposition" };
    // specimen_disposition.remarks is NOT NULL and not empty: a row without a remark cannot be stored.
    if (blank(cells, "occurrenceRemarks")) return { reason: "remarks_blank", column: "occurrenceRemarks" };
    return null;
  },
  method_dates(cells, today) {
    const days = cells.get("eventDate")!.value;
    if (days.kind === "blank") return { reason: "event_date_blank", column: "eventDate" };
    if (days.kind === "days" && days.end > today) return { reason: "event_date_future", column: "eventDate" };
    return null;
  },
  coordinates(cells) {
    const [latitude, longitude, uncertainty] = ["decimalLatitude", "decimalLongitude", "coordinateUncertaintyInMeters"].map((c) => cells.get(c)!.value);
    const none = (v: CellValue) => v.kind === "blank";
    // A point is both its numbers, or nothing at all, and an uncertainty is the uncertainty of a point.
    if (none(latitude!) !== none(longitude!) || (none(latitude!) && !none(uncertainty!))) {
      return { reason: "coordinates_incomplete", column: none(latitude!) ? "decimalLatitude" : "decimalLongitude" };
    }
    if (latitude!.kind === "number" && Math.abs(latitude!.number) > 90) return { reason: "latitude_range", column: "decimalLatitude" };
    if (longitude!.kind === "number" && Math.abs(longitude!.number) > 180) return { reason: "longitude_range", column: "decimalLongitude" };
    // The CHECK is positive, and the column is a 32-bit INTEGER (schema/030, sample_location).
    if (uncertainty!.kind === "number" && !(Number.isInteger(uncertainty!.number) && uncertainty!.number > 0 && uncertainty!.number <= MAX_INTEGER)) {
      return { reason: "uncertainty_invalid", column: "coordinateUncertaintyInMeters" };
    }
    return null;
  },
  // Any text, blank included: a blank locality makes the sample follow iNaturalist's again (setPlace in sample-corrections.ts).
  place: () => null,
};

/** The unit's first unusable cell, else the first thing its rule finds wrong. */
function incomplete(unit: Unit, cells: UnitCells, today: string, strictWords = false): Incomplete | null {
  for (const column of columnsOfUnit(unit)) {
    const problem = cells.get(column)!.problem;
    if (problem !== null) return { reason: problem, column };
  }
  return UNIT_RULES[unit](cells, today, strictWords);
}

// --- What Beeline says now ---

interface Now {
  row: SpecimenRow;
  /** The expert block's and the volunteer block's determinations: staff's file only (`withStaffBlocks`). */
  blocks?: StaffBlocks;
  /** The download's cells for this specimen, as text, trimmed, by column name. */
  cells: Map<string, string>;
  specimenVersion: string;
  /** What the volunteer block said: staff's file only. */
  volunteerVersion?: string;
  sampleVersion: string;
  sample: SampleLabel;
}

const CHUNK = 500;

async function readNow(db: Kysely<Database>, ids: number[], view: Viewpoint): Promise<Map<number, Now>> {
  const now = new Map<number, Now>();
  const hostNames = hostNamesOnce(db);
  const query = { ...EMPTY_QUERY, scope: ALL };
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const page = await listSpecimens(db, query, 0, view.reader, {
      ids: chunk,
      limit: chunk.length,
      offset: 0,
      withTotal: false,
      hostNames: await hostNames(),
      // Staff's file says two determinations; a volunteer's own is read as their own (below).
      withStaffBlocks: view.ownOf === undefined,
    });
    const own = view.ownOf === undefined ? null : await ownIdentifications(db, view.ownOf, chunk);
    for (const listed of page.rows) {
      // What the person's own download writes for this specimen: for a volunteer, their own identification.
      const row = own === null ? listed : withOwnIdentification(listed, own.get(listed.specimen_id));
      const blocks = own === null ? (page.staffBlocks?.get(row.specimen_id) ?? { expert: null, volunteer: null }) : undefined;
      const cells = new Map<string, string>();
      let version: string;
      if (own === null) {
        // What the staff file would write for this specimen now.
        for (const [name, value] of specimensFileCells(row, page)) cells.set(name, (textCell(value) ?? "").trim());
        version = cells.get("specimenVersion")!;
      } else {
        version = ownVersion(row);
        const written = specimenCsvRow(row, page);
        SPECIMEN_CSV_HEADER.forEach((name, j) => cells.set(name, (textCell(written[j]) ?? "").trim()));
        cells.set("specimenVersion", version);
      }
      now.set(row.specimen_id, {
        row,
        ...(blocks === undefined ? {} : { blocks, volunteerVersion: cells.get(STAFF_VOLUNTEER_VERSION)! }),
        cells,
        specimenVersion: version,
        sampleVersion: sampleVersion(row),
        sample: {
          id: row.sample_id,
          number: row.sample_number,
          collectors: (page.collectors.get(row.sample_id) ?? []).map((c) => c.label),
          dateStart: row.date_start,
          dateEnd: row.date_end,
        },
      });
    }
  }
  return now;
}

interface SampleFacts {
  specimens: Map<number, number>;
  settled: Set<number>;
  printed: Set<number>;
}

async function readSampleFacts(db: Kysely<Database>, sampleIds: number[]): Promise<SampleFacts> {
  const facts: SampleFacts = { specimens: new Map(), settled: new Set(), printed: new Set() };
  for (let i = 0; i < sampleIds.length; i += CHUNK) {
    const list = sql.join(sampleIds.slice(i, i + CHUNK).map((id) => sql`${id}`));
    const counts = await sql<{ sample_id: number; n: bigint }>`
      SELECT sample_id, count(*) AS n FROM specimen WHERE sample_id IN (${list}) GROUP BY sample_id`.execute(db);
    for (const r of counts.rows) facts.specimens.set(Number(r.sample_id), Number(r.n));
    const settled = await sql<{ sample_id: number }>`SELECT sample_id FROM settled_sample WHERE sample_id IN (${list})`.execute(db);
    for (const r of settled.rows) facts.settled.add(Number(r.sample_id));
    const printed = await sql<{ sample_id: number }>`SELECT sample_id FROM printed_sample WHERE sample_id IN (${list})`.execute(db);
    for (const r of printed.rows) facts.printed.add(Number(r.sample_id));
  }
  return facts;
}

// --- The comparison ---

const emptySplit = (): SeasonSplit => ({ active: 0, settled: 0, unplaced: 0 });

/** One matched row's cells, kept until the whole sample is known. */
interface MatchedRow {
  row: number;
  specimenId: number;
  fieldNumber: string | null;
  /** The cells of the columns the file has. */
  results: Map<string, Evaluated>;
  /** Those, and Beeline's own for the columns the file leaves out: what a unit is complete or not with. */
  full: Map<string, Evaluated>;
  versionCell: string | null;
}

/** The plan for a file's bytes: refused, or what differs and what is held. Writes nothing. */
export async function planUpload(
  db: Kysely<Database>,
  bytes: Uint8Array,
  options: { today?: string; limits?: Partial<ReadLimits>; layout?: Layout; view?: Viewpoint; uploader?: number } = {},
): Promise<PlanResult> {
  const parsed = await parseUpload(bytes, options.limits, options.layout);
  if (!parsed.ok) return parsed;
  const plan = await comparePlan(db, parsed.upload, options);
  return { ok: true, plan, rowCount: parsed.upload.rows.length };
}

const heldCells = (cells: UnitCells, columns: string[]): HeldCell[] =>
  columns.map((c) => ({ column: c, was: cells.get(c)!.nowText, fileSays: cells.get(c)!.fileText }));

/** What a file in old Beeline's format is compared with: the store's connection, which the export's own query runs on, and the old sample log it reads. */
export interface LegacyDep {
  conn: DuckDBConnection;
  sampleChangesPath: string | null;
}

export async function comparePlan(
  db: Kysely<Database>,
  upload: ParsedUpload,
  options: { today?: string; view?: Viewpoint; uploader?: number; legacy?: LegacyDep } = {},
): Promise<UploadPlan> {
  const today = options.today ?? oregonToday();
  const { layout } = upload;
  const legacyFile = layout.legacy === true;
  if (legacyFile && options.legacy === undefined) throw new Error("comparing a file in old Beeline's format needs the store connection");
  const readHere = new Set(layout.read);
  const blankCell: XlsxCell = { text: "", type: "text" };
  // A file in old Beeline's format is found by field number and read as one identification; its rows are copied so that
  // the name cell can be set to the name the row says (below), and a column the file lacks given a place.
  const columns = new Map(upload.columns);
  const rows = legacyFile ? upload.rows.map(({ row, cells }) => ({ row, cells: new Map(cells) })) : upload.rows;
  if (legacyFile && !columns.has("scientificName")) {
    let width = upload.header.length;
    for (const r of rows) for (const at of r.cells.keys()) width = Math.max(width, at + 1);
    columns.set("scientificName", width);
  }
  /** A cell of a row: a cell that is absent is blank. */
  const cell = (cells: Map<number, XlsxCell>, column: string): XlsxCell => {
    const at = columns.get(column);
    return at === undefined ? blankCell : (cells.get(at) ?? blankCell);
  };
  const text = (cells: Map<number, XlsxCell>, column: string): string => cell(cells, column).text.trim();

  // Which specimen each row names. The specimens file says so in its specimenId column; a file in old Beeline's format by
  // its field number, which the export now writes for exactly one specimen or the row is held.
  const lookup = legacyFile ? await legacyRowsByFieldNumber(options.legacy!.conn, rows.map(({ cells }) => text(cells, "fieldNumber")).filter((t) => t !== ""), options.legacy!.sampleChangesPath) : null;
  const found = lookup?.byFieldNumber ?? null;
  const legacyAt = (cells: Map<number, XlsxCell>) => (found === null ? null : (found.get(text(cells, "fieldNumber")) ?? []));
  const idOf = rows.map(({ cells }) => {
    if (found !== null) {
      const matches = legacyAt(cells)!;
      return matches.length === 1 ? matches[0]!.specimenId : null;
    }
    const t = text(cells, "specimenId");
    const n = /^\d+$/.test(t) ? Number(t) : 0;
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  });
  const timesNamed = new Map<number, number>();
  for (const id of idOf) if (id !== null) timesNamed.set(id, (timesNamed.get(id) ?? 0) + 1);
  const now = await readNow(db, [...timesNamed.keys()], options.view ?? STAFF_VIEW);
  // What the export now writes for each specimen found: what the file's cells are compared with.
  const exported = new Map<number, LegacyRow>();
  for (const matches of found?.values() ?? []) for (const m of matches) exported.set(m.specimenId, m);
  for (const [id, specimen] of now) {
    const row = exported.get(id);
    if (row !== undefined) for (const column of LEGACY_COMPARED) specimen.cells.set(column, row.values.get(column) ?? "");
  }
  // The latest time any row of the file gives: the earliest the file can have been downloaded (a lower bound, since the
  // rows downloaded are not all changed at once), and the latest time of any determination of each specimen.
  let latestModified = "";
  const lastDetermination = new Map<number, string>();
  if (legacyFile) {
    for (const { cells } of rows) {
      const t = text(cells, "beelineModified");
      if (MODIFIED_FORM.test(t) && t > latestModified) latestModified = t;
    }
    // When each determination crossed into Beeline: an Ecdysis identification from its past is recorded at the time Ecdysis entered it,
    // and crossed when it was loaded (as loadExportEvents, src/legacy-export.ts, takes it).
    const ids = [...exported.keys()];
    for (let i = 0; i < ids.length; i += 500) {
      const r = await sql<{ specimen_id: number; at: string }>`
        SELECT d.specimen_id,
               strftime(timezone('UTC', max(CASE WHEN d.channel = 'ecdysis_import' THEN coalesce(ei.loaded_at, d.recorded_at) ELSE d.recorded_at END)), '%Y-%m-%dT%H:%M:%SZ') AS at
        FROM determination d
        LEFT JOIN (SELECT determination_id, min(loaded_at) AS loaded_at FROM ecdysis_identification GROUP BY determination_id) ei ON ei.determination_id = d.entity_id
        WHERE d.specimen_id IN (${sql.join(ids.slice(i, i + 500))}) GROUP BY d.specimen_id`.execute(db);
      for (const d of r.rows) lastDetermination.set(Number(d.specimen_id), d.at);
    }
  }
  // The name each row says, from the whole name and the parts (src/app/legacy-upload.ts); a row whose two disagree, or whose parts say nothing a name can, is held.
  const nameHeld = new Map<number, { reason: HoldReason; detail: string }>();
  if (found !== null) {
    rows.forEach(({ cells }, index) => {
      const specimenId = idOf[index];
      const exportedRow = specimenId === null || specimenId === undefined ? undefined : exported.get(specimenId);
      if (exportedRow === undefined) return;
      const said = new Map<string, string | null>();
      for (const c of ["scientificName", ...LEGACY_PARTS]) said.set(c, upload.columns.has(c) ? text(cells, c) : null);
      const name = legacyName(said, exportedRow.values);
      if (name.ok) {
        // A formula stays one, so that the cell is held as a formula and not read as the text it shows (holds_formula).
        const formula = [cell(cells, "scientificName"), ...LEGACY_PARTS.map((c) => cell(cells, c))].some((c) => c.type === "formula");
        cells.set(columns.get("scientificName")!, { text: name.name, type: formula ? "formula" : "text" });
      } else if (name.kind === "disagree") nameHeld.set(index, { reason: "name_columns_disagree", detail: `${name.fromParts}\n${name.fromName}` });
      else nameHeld.set(index, { reason: name.kind === "epithet_without_genus" ? "name_parts_without_genus" : "name_parts_alone", detail: "" });
    });
  }
  const facts = await readSampleFacts(db, [...new Set([...now.values()].map((n) => n.row.sample_id))]);

  const counts: PlanCounts = { rows: emptySplit(), unchanged: emptySplit(), withDifferences: emptySplit(), held: emptySplit() };
  const season = (sampleId: number | null): keyof SeasonSplit =>
    sampleId === null ? "unplaced" : facts.settled.has(sampleId) ? "settled" : "active";
  const plan: UploadPlan = { counts, unrecognised: upload.unrecognised, otherSheets: upload.otherSheets, differences: [], sampleDifferences: [], held: [], notApplied: [], matched: [], otherPrograms: null, legacyFormat: legacyFile };

  const hold = (
    item: Pick<HeldItem, "reason" | "row" | "specimenId" | "fieldNumber" | "detail"> &
      Partial<Pick<HeldItem, "rows" | "sampleNumber" | "sample" | "unit" | "column" | "columns" | "cells">>,
  ) => plan.held.push({ sampleNumber: null, sample: null, unit: null, column: null, columns: [], cells: [], ...item, ...firstRows(item.rows ?? [item.row]), everyRow: item.rows ?? [item.row] });

  const bySample = new Map<number, MatchedRow[]>();
  const touchedRows: Array<{ sampleId: number; touched: boolean }> = [];
  const present = (unit: ChangeKind): string[] => columnsOfUnit(unit).filter((c) => readHere.has(c) && columns.has(c));

  rows.forEach(({ row, cells }, index) => {
    const id = idOf[index] ?? null;
    const known = id === null ? undefined : now.get(id);
    const sampleId = known?.row.sample_id ?? null;
    const fieldNumber = known?.row.field_number ?? null;
    counts.rows[season(sampleId)]++;

    let reason: HoldReason | null = null;
    let detail = "";
    // The field number is checked as it is: a spreadsheet that kept the cell as text has not changed it.
    const fileNumber = columns.has("fieldNumber") ? text(cells, "fieldNumber") : null;
    if (legacyFile) {
      // A file in old Beeline's format is found by its field number, and the row found is checked against the old specimen
      // number the file carries, so a field number a spreadsheet rewrote into another specimen's is held, not matched.
      const matches = legacyAt(cells)!;
      if (fileNumber === "") reason = "no_field_number";
      else if (matches.length === 0) {
        reason = "field_number_unknown";
        detail = fileNumber ?? "";
      } else if (matches.length > 1) {
        reason = "field_number_shared";
        detail = fileNumber ?? "";
      } else if (known === undefined) {
        reason = "field_number_unknown";
        detail = fileNumber ?? "";
      } else if (id !== null && (timesNamed.get(id) ?? 0) > 1) {
        reason = "repeated";
        detail = fileNumber ?? "";
      } else if (columns.has("specimenId") && text(cells, "specimenId") !== "" && text(cells, "specimenId") !== (matches[0]!.values.get("specimenId") ?? "")) {
        reason = "number_disagrees";
        detail = text(cells, "specimenId");
      } else if (columns.has("sampleId") && text(cells, "sampleId") !== "" && text(cells, "sampleId") !== (matches[0]!.values.get("sampleId") ?? "")) {
        // The old sample number too: a field number a spreadsheet rewrote into another specimen's is not matched by the pair.
        reason = "number_disagrees";
        detail = text(cells, "sampleId");
      }
    } else if (id === null) {
      reason = "no_id";
      detail = text(cells, "specimenId");
    } else if ((timesNamed.get(id) ?? 0) > 1) {
      reason = "repeated";
      detail = String(id);
    } else if (known === undefined) {
      reason = "no_specimen";
      detail = String(id);
    } else if (fileNumber !== null && fileNumber !== (known.row.field_number ?? "").trim()) {
      reason = "number_disagrees";
      detail = fileNumber;
    }
    if (reason !== null) {
      counts.held[season(sampleId)]++;
      // A specimen Beeline does not have has no page to link to; the id is in the detail.
      hold({ reason, row, specimenId: known === undefined ? null : id, fieldNumber, sampleNumber: known?.row.sample_number ?? null, sample: known?.sample ?? null, detail });
      return;
    }
    const specimen = known!;
    const specimenId = id!;
    const sample = specimen.row.sample_id;
    plan.matched.push(specimenId);

    // A file downloaded while a block was empty, with every cell of it still blank, says nothing about it: where a determination has
    // reached the block since (this file's own edit by someone not marked lands in the volunteer block; an expert's can arrive in the
    // expert block), that is not an edit. A file that clears a block that had a name does not match, and is held as before.
    const blankAtDownload = (blockColumns: readonly string[], versionMatches: boolean) =>
      !legacyFile && versionMatches && blockColumns.every((c) => !columns.has(c) || text(cells, c) === "");
    const expertColumns = columnsOfUnit("determination");
    // The version of an empty expert block, made from the disposition and remarks as they are now and as the file's own cells say (what
    // was downloaded, unless staff edited them): a disposition changed since the download must not make an untouched block look edited.
    const emptyExpertVersions = (row: SpecimenRow): string[] => {
      const fromFile = { ...row, disposition: columns.has("disposition") ? text(cells, "disposition") || null : row.disposition, occurrence_remarks: columns.has("occurrenceRemarks") ? text(cells, "occurrenceRemarks") || null : row.occurrence_remarks };
      return [staffSpecimenVersion(row, undefined), staffSpecimenVersion(fromFile, undefined)];
    };
    const unsaid = new Set<string>([
      ...(blankAtDownload(STAFF_VOLUNTEER_COLUMNS, columns.has(STAFF_VOLUNTEER_VERSION) && text(cells, STAFF_VOLUNTEER_VERSION) === volunteerVersion(specimenId, null)) ? STAFF_VOLUNTEER_COLUMNS : []),
      // The specimen's version is of the expert block and the disposition together, so it says the block was empty only if the disposition is as it was too.
      ...(specimen.blocks !== undefined && blankAtDownload(expertColumns, columns.has("specimenVersion") && emptyExpertVersions(specimen.row).includes(text(cells, "specimenVersion"))) ? expertColumns : []),
    ]);
    // Every compared column the file has, for this row; Beeline's own for the rest.
    const results = new Map<string, Evaluated>();
    const full = new Map<string, Evaluated>();
    for (const column of COMPARED_COLUMNS) {
      const nowText = specimen.cells.get(column) ?? "";
      if (unsaid.has(column) && columns.has(column)) {
        const blank: Evaluated = { column, nowText: "", fileText: "", value: BLANK, differs: false, problem: null };
        results.set(column, blank);
        full.set(column, blank);
        continue;
      }
      // In old Beeline's format a column that has the specimens file's name (locality, county, the coordinates) is not that
      // file's cell, and is reported with the other columns that were not read.
      if (columns.has(column) && (!legacyFile || LEGACY_COMPARED.includes(column))) {
        const r = evaluate(column, cell(cells, column), nowText, readHere.has(column));
        results.set(column, r);
        // A unit is judged on what Beeline would hold after the upload: the file's cell where this file's column is
        // read, and Beeline's own value where it is not, so that an edit to a column the file is not read for
        // cannot hold the unit it belongs to.
        full.set(column, readHere.has(column) ? r : fromBeeline(column, nowText));
      } else full.set(column, fromBeeline(column, nowText));
    }
    const touched = [...results.values()].some((r) => r.differs || r.problem !== null);

    for (const [column, result] of results) {
      if (!readHere.has(column) && result.differs) {
        plan.notApplied.push({ row, specimenId, fieldNumber, column, was: result.nowText, fileSays: result.fileText });
      }
    }

    // A specimen's own units: listed whole or held whole.
    for (const unit of SPECIMEN_UNITS) {
      const own = present(unit);
      const touchedCells = own.filter((c) => results.get(c)!.differs || results.get(c)!.problem !== null);
      // Both the whole name and the parts were edited, and name different taxa: the row says nothing Beeline can use.
      const said = unit === "determination" ? nameHeld.get(index) : undefined;
      if (said !== undefined) {
        const held = ["scientificName", ...LEGACY_PARTS.filter((c) => columns.has(c))];
        hold({
          reason: said.reason,
          row,
          specimenId,
          fieldNumber,
          sampleNumber: specimen.row.sample_number,
          sample: specimen.sample,
          unit,
          column: "scientificName",
          columns: held,
          cells: [],
          detail: said.detail,
        });
        continue;
      }
      if (touchedCells.length === 0) continue;
      const wrong = incomplete(unit, full, today, upload.layout === VOLUNTEER_LAYOUT);
      let why: { reason: HoldReason; column: string; detail: string } | null =
        wrong === null ? null : { reason: wrong.reason, column: wrong.column, detail: full.get(wrong.column)!.fileText };
      if (why === null) {
        // The row's own cell says what it was edited against: the specimens file's specimenVersion, and in old Beeline's
        // format the time the export gave the row, which any change to the row since moves.
        if (legacyFile) {
          const modified = text(cells, "beelineModified");
          if (!columns.has("beelineModified")) why = { reason: "column_missing", column: touchedCells[0]!, detail: "beelineModified" };
          else if (!MODIFIED_FORM.test(modified)) why = { reason: "modified_unreadable", column: touchedCells[0]!, detail: modified };
          else if (!lookup!.historyReadable) why = { reason: "history_unreadable", column: touchedCells[0]!, detail: "" };
          else if (modified !== (exported.get(specimenId)?.values.get("beelineModified") ?? "")) {
            why = { reason: "specimen_changed_since", column: touchedCells[0]!, detail: modified };
          } else if (latestModified !== "" && (lastDetermination.get(specimenId) ?? "") > latestModified) {
            // beelineModified leaves out what Ecdysis identified (Peter, 2026-12-01), so a specimen it re-identified since the
            // download has the time the file has. The latest time any row of the file gives is the earliest the file can have been
            // downloaded: a determination recorded after it is a change the row was not edited against.
            why = { reason: "specimen_changed_since", column: touchedCells[0]!, detail: latestModified };
          }
        } else {
          // Each determination unit is checked against its own version: a new volunteer name does not hold an expert's edit, nor the reverse.
          const versionColumn = unit === "volunteer_determination" ? STAFF_VOLUNTEER_VERSION : "specimenVersion";
          const nowVersion = unit === "volunteer_determination" ? specimen.volunteerVersion : specimen.specimenVersion;
          if (!columns.has(versionColumn)) why = { reason: "column_missing", column: touchedCells[0]!, detail: versionColumn };
          else if (text(cells, versionColumn) !== nowVersion) why = { reason: "specimen_changed_since", column: touchedCells[0]!, detail: text(cells, versionColumn) };
        }
      }
      const difference: SpecimenDifference = {
        unit,
        row,
        specimenId,
        sampleId: sample,
        determinationId: legacyFile || specimen.blocks === undefined ? (specimen.row.determination_id ?? null) : ((unit === "volunteer_determination" ? specimen.blocks.volunteer : specimen.blocks.expert)?.id ?? null),
        ...(legacyFile ? { shownDeterminationId: exported.get(specimenId)?.shownDetermination ?? null } : {}),
        ...(unit === "determination" && !legacyFile && specimen.blocks !== undefined
          ? { volunteerBlockId: specimen.blocks.volunteer?.id ?? null, volunteerStale: !columns.has(STAFF_VOLUNTEER_VERSION) || text(cells, STAFF_VOLUNTEER_VERSION) !== specimen.volunteerVersion }
          : {}),
        fieldNumber,
        cells: own.map((c) => ({ column: c, was: results.get(c)!.nowText, fileSays: results.get(c)!.fileText, value: results.get(c)!.value, differs: results.get(c)!.differs })),
      };
      if (why !== null) {
        const held = [...new Set([...touchedCells, ...(wrong === null ? [] : [wrong.column])])];
        hold({
          reason: why.reason,
          row,
          specimenId,
          fieldNumber,
          sampleNumber: specimen.row.sample_number,
          sample: specimen.sample,
          unit,
          column: why.column,
          columns: held,
          cells: heldCells(full, held),
          detail: why.detail,
        });
        // A complete determination edited against an older version: the staff upload may find it says nothing new (UploadPlan.stale).
        if (why.reason === "specimen_changed_since" && wrong === null && !legacyFile && (unit === "determination" || unit === "volunteer_determination")) {
          (plan.stale ??= []).push({ difference, held: plan.held[plan.held.length - 1]! });
        }
        continue;
      }
      plan.differences.push(difference);
    }

    (bySample.get(sample) ?? bySample.set(sample, []).get(sample)!).push({
      row,
      specimenId,
      fieldNumber,
      results,
      full,
      versionCell: columns.has("sampleVersion") ? text(cells, "sampleVersion") : null,
    });
    touchedRows.push({ sampleId: sample, touched });
  });

  for (const { sampleId, touched } of touchedRows) counts[touched ? "withDifferences" : "unchanged"][season(sampleId)]++;

  // A sample's units: one difference for the sample, however many of its rows say it.
  const nowOfSample = new Map<number, Now>();
  for (const n of now.values()) if (!nowOfSample.has(n.row.sample_id)) nowOfSample.set(n.row.sample_id, n);
  for (const [sampleId, sampleRows] of bySample) {
    const sampleNow = nowOfSample.get(sampleId)!;
    const sampleNumber = sampleNow.row.sample_number;
    for (const unit of SAMPLE_UNITS) {
      const own = present(unit);
      const touchedBy = (c: string) => sampleRows.filter((sr) => sr.results.get(c)!.differs || sr.results.get(c)!.problem !== null);
      const touchedCells = own.filter((c) => touchedBy(c).length > 0);
      if (touchedCells.length === 0) continue;
      const first = touchedBy(touchedCells[0]!)[0]!;
      /** `shownFrom` is the row whose cells are shown: the one that failed, and by default the first that says something. */
      const heldAs = (reason: HoldReason, rowsConcerned: MatchedRow[], column: string, detail: string, extra: string[] = [], shownFrom: MatchedRow = first, override?: HeldCell[]) => {
        const columnsHeld = [...new Set([...touchedCells, ...extra])];
        hold({
          reason,
          row: rowsConcerned[0]!.row,
          rows: rowsConcerned.map((r) => r.row), // cut to ROWS_NAMED by hold()
          specimenId: rowsConcerned.length === 1 && reason !== "rows_disagree" ? rowsConcerned[0]!.specimenId : null,
          fieldNumber: rowsConcerned.length === 1 && reason !== "rows_disagree" ? rowsConcerned[0]!.fieldNumber : null,
          sampleNumber,
          sample: sampleNow.sample,
          unit,
          column,
          columns: columnsHeld,
          cells: override ?? heldCells(shownFrom.full, columnsHeld),
          detail,
        });
      };
      // Coordinates travel as a pair, so a file without one of the two columns cannot say a point.
      const missing = unit === "coordinates" ? ["decimalLatitude", "decimalLongitude"].filter((c) => !columns.has(c)) : [];
      if (missing.length > 0) {
        heldAs("column_missing", sampleRows, touchedCells[0]!, missing.join(", "));
        continue;
      }
      // A cell that cannot be used, or a unit that is not complete, holds it for the whole sample.
      let bad = false;
      for (const sr of sampleRows) {
        const wrong = incomplete(unit, sr.full, today);
        if (wrong !== null) {
          bad = true;
          heldAs(wrong.reason, [sr], wrong.column, sr.full.get(wrong.column)!.fileText, [wrong.column], sr);
        }
      }
      if (bad) continue;
      const differing = touchedCells.filter((c) => touchedBy(c).some((sr) => sr.results.get(c)!.differs));
      const disagreeing = differing.find((c) => !sampleRows.every((sr) => sameValue(sr.results.get(c)!.value, sampleRows[0]!.results.get(c)!.value)));
      if (disagreeing !== undefined) {
        const said = [...new Set(sampleRows.map((sr) => sr.results.get(disagreeing)!.fileText))].map((t) => (t === "" ? "(blank)" : t));
        // What each row says, so the person can see which rows differ: one entry for each thing said, with its rows.
        const byText = new Map<string, number[]>();
        for (const sr of sampleRows) {
          const t = sr.results.get(disagreeing)!.fileText;
          // Appended in place: copying the list for each row is quadratic work on a sample of thousands of rows.
          const saying = byText.get(t);
          if (saying === undefined) byText.set(t, [sr.row]);
          else saying.push(sr.row);
        }
        const each: HeldCell[] = [...byText].map(([fileSays, rowsSaying]) => ({
          column: disagreeing,
          was: sampleRows[0]!.results.get(disagreeing)!.nowText,
          fileSays,
          ...firstRows(rowsSaying),
        }));
        heldAs("rows_disagree", sampleRows, disagreeing, said.join(" | "), [], first, each);
        continue;
      }
      if (!columns.has("sampleVersion")) {
        heldAs("column_missing", sampleRows, touchedCells[0]!, "sampleVersion");
        continue;
      }
      if (sampleRows.some((sr) => sr.versionCell !== sampleNow.sampleVersion)) {
        heldAs("sample_changed_since", sampleRows, touchedCells[0]!, first.results.get(touchedCells[0]!)!.fileText);
        continue;
      }
      plan.sampleDifferences.push({
        unit,
        sampleId,
        sampleNumber,
        sample: sampleNow.sample,
        cells: own.map((c) => {
          const r = first.results.get(c)!;
          return { column: c, was: r.nowText, fileSays: r.fileText, value: r.value, differs: differing.includes(c) };
        }),
        ...firstRows(sampleRows.map((r) => r.row)),
        everyRow: sampleRows.map((r) => r.row),
        specimensInFile: sampleRows.length,
        specimensInSample: facts.specimens.get(sampleId) ?? 0,
        printed: facts.printed.has(sampleId),
      });
    }
  }
  if (options.uploader !== undefined) {
    plan.otherPrograms = await otherPrograms(
      db,
      options.uploader,
      plan.differences.filter((d) => d.unit === "disposition").map((d): ChangedRecord => ({ sampleId: d.sampleId, season: season(d.sampleId) })),
    );
  }
  plan.held.sort((a, b) => a.row - b.row);
  plan.sampleDifferences.sort((a, b) => a.rows[0]! - b.rows[0]! || SAMPLE_UNITS.indexOf(a.unit) - SAMPLE_UNITS.indexOf(b.unit));
  return plan;
}

/** Whether a hold is of the whole row, which is then not compared at all. */
export const holdsWholeRow = (reason: HoldReason): boolean => ROW_HOLDS.includes(reason);
