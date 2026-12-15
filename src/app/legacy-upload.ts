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
 * only; a history that cannot be read leaves the time to the store alone, as the nightly export does.
 */
export function legacyRowsByFieldNumber(conn: DuckDBConnection, fieldNumbers: readonly string[], sampleChangesPath: string | null): Promise<Map<string, LegacyRow[]>> {
  return inTurn(async () => {
    const out = new Map<string, LegacyRow[]>();
    const wanted = [...new Set(fieldNumbers)];
    if (wanted.length === 0) return out;
    const read = duckdbReader(conn);
    const { staging, rowSource } = await legacyExportSources(conn);
    let parts: SampleHistoryParts | null = null;
    try {
      parts = await readSampleHistoryParts(read, sampleChangesPath || null);
    } catch {
      parts = null;
    }
    // One pass over the whole file: its field numbers go into a temporary table, which the export's query is restricted by
    // with a join, and the sample history is loaded once for all of the file's samples.
    await conn.run(`DROP TABLE IF EXISTS temp.${NUMBERS_TABLE}`);
    await conn.run(`CREATE TEMP TABLE ${NUMBERS_TABLE} (field_number VARCHAR)`);
    try {
      const appender = await conn.createAppender(NUMBERS_TABLE, "main", "temp");
      for (const n of wanted) {
        appender.appendVarchar(n);
        appender.endRow();
      }
      appender.closeSync();
      const among = `SELECT sp.entity_id FROM specimen sp JOIN ${NUMBERS_TABLE} n ON n.field_number = sp.field_number`;
      const samples = new Set((await read(`SELECT DISTINCT sample_id FROM specimen WHERE entity_id IN (${among})`)).map((r) => Number(r.sample_id)));
      if (samples.size === 0) return out;
      await loadSampleHistory(conn, parts, { table: UPLOAD_HISTORY_TABLE, samples });
      const { rows } = legacyExportSql(staging, rowSource, among, UPLOAD_HISTORY_TABLE);
      for (const r of await read(rows)) {
        const values = new Map<string, string>();
        for (const [column, value] of Object.entries(r)) if (column !== "sort_tiebreak") values.set(column, value === null || value === undefined ? "" : String(value).trim());
        const number = values.get("fieldNumber") ?? "";
        (out.get(number) ?? out.set(number, []).get(number)!).push({ specimenId: Number(r.sort_tiebreak), values });
      }
    } finally {
      await conn.run(`DROP TABLE IF EXISTS temp.${UPLOAD_HISTORY_TABLE}`);
      await conn.run(`DROP TABLE IF EXISTS temp.${NUMBERS_TABLE}`);
    }
    return out;
  });
}

/** A time as the export writes `beelineModified`: ISO 8601 in UTC to the second. A spreadsheet that rewrote it has not left it in this form. */
export const MODIFIED_FORM = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** A name's parts compared as taxa: case, spacing and a subgenus in brackets do not make two names differ. */
const same = (a: string, b: string) => {
  const norm = (t: string) => t.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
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
  | { ok: false; fromParts: string; fromName: string };

/**
 * The identification a row of the old format says (Peter, 2026-12-14): the whole name (scientificName) and the parts
 * (family, genus, subgenus, specificEpithet). Only the parts edited: the name is built from the lowest part filled in.
 * Only the name edited, or neither: the name is read. Both edited: they must name the same taxon, and then the name is
 * read; otherwise the row is held. A column the file does not have is not edited. `taxonRank` is not read.
 */
export function legacyName(file: ReadonlyMap<string, string | null>, now: ReadonlyMap<string, string>): LegacyName {
  const said = (column: string): string | null => file.get(column) ?? null;
  const was = (column: string) => now.get(column) ?? "";
  const nameEdited = said("scientificName") !== null && said("scientificName") !== was("scientificName");
  const partsEdited = LEGACY_PARTS.some((c) => said(c) !== null && said(c) !== was(c));
  const name = said("scientificName") ?? was("scientificName");
  if (!partsEdited) return { ok: true, name };
  const part = (c: (typeof LEGACY_PARTS)[number]) => said(c) ?? was(c);
  const fromParts = nameOfParts({ family: part("family"), genus: part("genus"), specificEpithet: part("specificEpithet") });
  if (!nameEdited) return { ok: true, name: fromParts };
  return same(fromParts, name) ? { ok: true, name } : { ok: false, fromParts, fromName: name };
}
