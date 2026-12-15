import type { DuckDBConnection } from "@duckdb/node-api";
import { legacyExportSources, legacyExportSql } from "../legacy-export.js";
import { loadSampleHistory } from "../legacy-export-history.js";
import { duckdbReader } from "../person-change.js";
import { readSampleHistoryParts, type SampleHistoryParts } from "../sample-change.js";

/**
 * A file in old Beeline's format, uploaded again after it was edited (beeline-e9pl; Peter, 2026-12-14): the layout of
 * src/legacy-export.ts, which `/exports/occurrences.csv` and each program's Data tab give out.
 *
 * What it needs that the specimens file does not:
 *
 * - A row is found by `fieldNumber`. Its `specimenId` column is the old system's specimen number, which is never new
 *   Beeline's id, and a new Beeline specimen can have an id that is another's old number. Excel may rewrite a field number
 *   (a long number as `1.23E+15`, a number without its leading zeros), so a row found by it is checked against what the
 *   export now writes for that specimen, and a number that names no specimen or more than one holds the row.
 * - What the row was edited against is `beelineModified`, the export's own time of the row's last change, which this
 *   works out again with the export's own query (`legacyExportSql`). It is coarser than the specimens file's
 *   specimenVersion: any change to the row since the download holds it.
 * - What the export wrote for the specimen, as it wrote it, which is what each cell is compared with: the old format's
 *   sex and caste, for one, are not always the determination's.
 */

/** The columns read from a file in this format. Every other column is reported as not read. */
export const LEGACY_PARTS = ["family", "genus", "subgenus", "specificEpithet"] as const;
/** Never read: a volunteer's determination comes from the volunteer. */
export const LEGACY_VOLUNTEER_COLUMNS = ["familyVolDet", "genusVolDet", "speciesVolDet", "sexVolDet", "casteVolDet"] as const;

/** What the export now writes for one specimen: every column of the format by name, "" for none, and which specimen it is. */
export interface LegacyRow {
  specimenId: number;
  values: ReadonlyMap<string, string>;
  /** The expert determination whose name and determiner the row shows; null where it shows the old record's own text, or nothing. */
  shownDetermination: number | null;
}

/** What the lookup found. */
export interface LegacyFound {
  byFieldNumber: Map<string, LegacyRow[]>;
  /** False where the sample history could not be read, so that no `beelineModified` here can be trusted to be the time of the row's last change. */
  historyReadable: boolean;
}

/** Calls to one connection, one at a time: they share a temporary table. */
let queue: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const turn = queue.then(work, work);
  queue = turn.catch(() => undefined);
  return turn;
};

/** The file's field numbers, for the one pass. */
const NUMBERS_TABLE = "legacy_upload_numbers";
/** The sample history's own table, never the nightly export's, which may be using the same connection. */
const UPLOAD_HISTORY_TABLE = "legacy_upload_history";

/**
 * Every specimen whose field number is one of these, as the export writes it now, by field number (a number can be more
 * than one specimen's). `beelineModified` is worked out from the sample history, loaded for these specimens' samples
 * only. A history that cannot be read is said (`historyReadable`), and the caller holds every edited row: unlike the nightly
 * export, an upload may not fall back to the store's own times.
 */
export function legacyRowsByFieldNumber(conn: DuckDBConnection, fieldNumbers: readonly string[], sampleChangesPath: string | null): Promise<LegacyFound> {
  return inTurn(async () => {
    const out = new Map<string, LegacyRow[]>();
    const wanted = [...new Set(fieldNumbers)];
    let historyReadable = true;
    if (wanted.length === 0) return { byFieldNumber: out, historyReadable };
    const read = duckdbReader(conn);
    const { staging, rowSource } = await legacyExportSources(conn);
    // One snapshot of the store for everything below: the sample history is worked out from the store's tables and the
    // export's query reads them again, and a sample correction committing between the two would give a row an old
    // beelineModified. The nightly export takes its snapshot the same way (src/legacy-export.ts).
    await conn.run("BEGIN TRANSACTION");
    try {
      let parts: SampleHistoryParts | null = null;
      try {
        parts = await readSampleHistoryParts(read, sampleChangesPath || null);
      } catch {
        // The nightly export may fall back to the times the store has; an upload may not: it would take a changed row for an unchanged one.
        historyReadable = false;
      }
      // One pass over the whole file: its field numbers go into a temporary table, which the export's query is restricted by
      // with a join, and the sample history is loaded once for all of the file's samples.
      await conn.run(`DROP TABLE IF EXISTS temp.${NUMBERS_TABLE}`);
      await conn.run(`CREATE TEMP TABLE ${NUMBERS_TABLE} (field_number VARCHAR)`);
      const appender = await conn.createAppender(NUMBERS_TABLE, "main", "temp");
      for (const n of wanted) {
        appender.appendVarchar(n);
        appender.endRow();
      }
      appender.closeSync();
      const among = `SELECT sp.entity_id FROM specimen sp JOIN ${NUMBERS_TABLE} n ON n.field_number = sp.field_number`;
      const samples = new Set((await read(`SELECT DISTINCT sample_id FROM specimen WHERE entity_id IN (${among})`)).map((r) => Number(r.sample_id)));
      if (samples.size === 0) return { byFieldNumber: out, historyReadable };
      // A change whose time cannot be read is left out of the history, so a row it changed could keep its old beelineModified.
      const loaded = await loadSampleHistory(conn, parts, { table: UPLOAD_HISTORY_TABLE, samples });
      if (loaded.unreadable > 0) historyReadable = false;
      const { rows } = legacyExportSql(staging, rowSource, among, UPLOAD_HISTORY_TABLE);
      for (const r of await read(rows)) {
        const values = new Map<string, string>();
        for (const [column, value] of Object.entries(r)) if (column !== "sort_tiebreak" && column !== "shown_determination") values.set(column, value === null || value === undefined ? "" : String(value).trim());
        const number = values.get("fieldNumber") ?? "";
        const shown = r.shown_determination === null || r.shown_determination === undefined ? null : Number(r.shown_determination);
        (out.get(number) ?? out.set(number, []).get(number)!).push({ specimenId: Number(r.sort_tiebreak), values, shownDetermination: shown });
      }
      return { byFieldNumber: out, historyReadable };
    } finally {
      await conn.run("ROLLBACK").catch(() => undefined);
      await conn.run(`DROP TABLE IF EXISTS temp.${UPLOAD_HISTORY_TABLE}`).catch(() => undefined);
      await conn.run(`DROP TABLE IF EXISTS temp.${NUMBERS_TABLE}`).catch(() => undefined);
    }
  });
}

/** A time as the export writes `beelineModified`: ISO 8601 in UTC to the second. A spreadsheet that rewrote it has not left it in this form. */
export const MODIFIED_FORM = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * A name as compared: case, spacing, a subgenus in brackets and a qualifier (cf., aff., nr.) do not make two names differ,
 * so "Lasioglossum nr. tenax" and "Lasioglossum tenax" are the one taxon.
 */
const same = (a: string, b: string) => {
  const norm = (t: string) => t.replace(/\([^)]*\)/g, " ").replace(/\b(?:cf|aff|nr)\b\.?/gi, " ").replace(/\s+/g, " ").trim().toLowerCase();
  return norm(a) === norm(b);
};

/** The name the parts say: genus and epithet, else genus, else family. The subgenus is not part of it. */
export function nameOfParts(parts: { family: string; genus: string; specificEpithet: string }): string {
  if (parts.genus !== "" && parts.specificEpithet !== "") return `${parts.genus} ${parts.specificEpithet}`;
  if (parts.genus !== "") return parts.genus;
  return parts.family;
}

export type LegacyName =
  /** The name the row says, which is the file's scientificName cell when that is what was edited or nothing was. */
  | { ok: true; name: string }
  /** Both the parts and the whole name were edited and say different taxa. */
  | { ok: false; kind: "disagree"; fromParts: string; fromName: string }
  /** An epithet with no genus says no name. */
  | { ok: false; kind: "epithet_without_genus" }
  /** Only the subgenus or the family was edited, which the name does not carry: the person is asked to edit scientificName. */
  | { ok: false; kind: "parts_alone" };

/**
 * The identification a row of the old format says (Peter, 2026-12-14): the whole name (scientificName) and the parts
 * (family, genus, subgenus, specificEpithet). Only the parts edited: they say a new name only if the name they make
 * (`nameOfParts`) is not the one the export's parts make, and then it is that name; otherwise the name stands as the export
 * wrote it, with its qualifier or subspecies, and an edit to the subgenus or family alone, which no name carries, is held. Only the name
 * edited, or neither: the name is read. Both edited: they must name the same taxon, and then the name is read; otherwise the
 * row is held. An epithet without a genus is held. A column the file does not have is not edited. `taxonRank` is not read.
 */
export function legacyName(file: ReadonlyMap<string, string | null>, now: ReadonlyMap<string, string>): LegacyName {
  const said = (column: string): string | null => file.get(column) ?? null;
  const was = (column: string) => now.get(column) ?? "";
  const nameEdited = said("scientificName") !== null && said("scientificName") !== was("scientificName");
  const edited = LEGACY_PARTS.filter((c) => said(c) !== null && said(c) !== was(c));
  const name = said("scientificName") ?? was("scientificName");
  if (edited.length === 0) return { ok: true, name };
  const part = (c: (typeof LEGACY_PARTS)[number]) => said(c) ?? was(c);
  const filed = { family: part("family"), genus: part("genus"), specificEpithet: part("specificEpithet") };
  if (filed.genus === "" && filed.specificEpithet !== "") return { ok: false, kind: "epithet_without_genus" };
  const fromParts = nameOfParts(filed);
  const unchanged = fromParts === nameOfParts({ family: was("family"), genus: was("genus"), specificEpithet: was("specificEpithet") });
  if (!nameEdited) {
    if (!unchanged) return { ok: true, name: fromParts };
    return edited.every((c) => c === "subgenus" || c === "family") ? { ok: false, kind: "parts_alone" } : { ok: true, name };
  }
  return same(fromParts, name) ? { ok: true, name } : { ok: false, kind: "disagree", fromParts, fromName: name };
}
