import type { DuckDBConnection } from "@duckdb/node-api";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { openDuckDb } from "./db.js";
import { DEFAULT_DB } from "./person-change.js";
import { RECEIVED_DIR, readReceived } from "./received-files.js";

/**
 * Loads the labels old Beeline printed, as `pnpm old-labels:extract` read them
 * off its saved sheets, into old_label_sheet and old_printed_label
 * (beeline-pmze.3, schema/184). Nothing here decides which record a label was
 * printed for: that is src/link-old-labels.ts.
 *
 *   pnpm old-labels:load [db] --labels-id <drive id> --sheets-id <drive id> [--reference <ref>]
 *   pnpm old-labels:load [db] --labels-file labels.csv --sheets-file labels.sheets.csv --source-file-id <id> [--reference <ref>]
 *
 * The extraction's two CSVs are kept in Drive with `pnpm received:store`; by
 * id, the loader reads them where `pnpm received:fetch <id>` left them
 * (data/received/<id>/). A sheet is loaded once: one whose SHA-256 is already
 * here is skipped with its labels, so a load can be repeated, and a second
 * extraction that adds sheets adds only those. Nothing is ever updated.
 *
 * Which labels are loaded: those on labels, regenerated and unknown sheets.
 * A warnings sheet repeats labels of the same run, and an uploaded sheet was
 * made from a file that never entered old Beeline's database (Peter,
 * 2026-12-17), so those sheets get their row and no labels. A sheet the
 * extractor failed on, found nothing on in a file that is not provably blank, or flagged
 * with problems in reading its labels is not loaded, so a better extraction can load it. A load is refused whole when the
 * two files are not one extraction, when a sheet claims labels the labels file lacks, or when labels are on an unlisted sheet.
 */

export const LOADED_KINDS = ["labels", "regenerated", "pulled", "unknown"] as const;

export interface LoadOptions {
  /** Null where the batch holds no labels at all (every sheet blank), since such a file has no row to carry an extraction id. */
  labelsFile: string | null;
  sheetsFile: string;
  /** The Drive id of the stored labels CSV: where these rows came from; of the sheets CSV where there is no labels file. */
  sourceFileId: string;
  /** The Drive id of the stored sheets CSV, where it has one. */
  sheetsFileId?: string | null;
  reference?: string | null;
}

export interface LoadResult {
  extractionId: string;
  /** Sheets in the extraction, and what became of them. */
  sheets: { inFile: number; loaded: number; alreadyHeld: number; refused: number };
  /** The sheets loaded this run, by kind. */
  loadedByKind: Record<string, number>;
  /** Sheets left out, with the reason, so that a later extraction can load them. */
  refused: { file: string; why: string }[];
  /** Sheets already held whose kind, file name or time differ from this extraction's. */
  heldDiffer: string[];
  /** Labels in the extraction on the sheets loaded this run, and how many were stored. */
  labels: { stored: number; leftOutByKind: Record<string, number> };
  /** Labels stored this run, by the year the sheet was made. The season of a label is known only once it is linked to a record. */
  storedByYear: Record<string, number>;
  /** Labels stored this run, by kind. */
  storedByKind: Record<string, number>;
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

const SHEET_SOURCE = (file: string) => `read_csv(${quote(file)}, header = true, all_varchar = true)`;

const NO_LABELS = `(SELECT CAST(NULL AS VARCHAR) AS source_sha256, CAST(NULL AS VARCHAR) AS page, CAST(NULL AS VARCHAR) AS "cell", CAST(NULL AS VARCHAR) AS location_text,
  CAST(NULL AS VARCHAR) AS coordinates_text, CAST(NULL AS VARCHAR) AS date_text, CAST(NULL AS VARCHAR) AS collector_text, CAST(NULL AS VARCHAR) AS method_text,
  CAST(NULL AS VARCHAR) AS number_text, CAST(NULL AS VARCHAR) AS extraction_id WHERE false)`;
const labelsSource = (file: string | null) => (file === null ? NO_LABELS : SHEET_SOURCE(file));

/**
 * What a file says about its extraction, to pair the two files of a batch before loading: the ids it carries (none, for a labels
 * file with a header and no rows), how many rows it has and, for a sheets file, how many labels its sheets claim in all. A file that
 * is not a labels or sheets file at all, such as one without the `extraction_id` column, is not readable, which is not the same as
 * having no rows.
 */
export async function extractionIdsOf(
  conn: DuckDBConnection,
  file: string,
): Promise<{ ok: true; ids: string[]; rows: number; claimed: number | null } | { ok: false; why: string }> {
  try {
    const ids = (await conn.runAndReadAll(`SELECT DISTINCT extraction_id FROM ${SHEET_SOURCE(file)}`)).getRows().map((r) => String(r[0] ?? ""));
    const rows = Number((await conn.runAndReadAll(`SELECT count(*) FROM ${SHEET_SOURCE(file)}`)).getRows()[0]?.[0] ?? 0);
    let claimed: number | null = null;
    try {
      claimed = Number((await conn.runAndReadAll(`SELECT coalesce(sum(CAST(labels AS INTEGER)), 0) FROM ${SHEET_SOURCE(file)}`)).getRows()[0]?.[0] ?? 0);
    } catch {
      // a labels file has no such column
    }
    return { ok: true, ids, rows, claimed };
  } catch (e) {
    return { ok: false, why: (e as Error).message.split("\n")[0]! };
  }
}

export async function loadOldLabels(conn: DuckDBConnection, opts: LoadOptions): Promise<LoadResult> {
  const rows = async (sql: string) => (await conn.runAndReadAll(sql)).getRows();
  const count = async (sql: string) => Number((await rows(sql))[0]?.[0] ?? 0);
  const reference = opts.reference?.trim() ? opts.reference.trim() : null;
  const kinds = LOADED_KINDS.map(quote).join(", ");

  await conn.run("BEGIN TRANSACTION");
  try {
    // Both files must be one extraction: a labels file from one run with a sheets file from another would store sheets
    // without the labels they claim, and the sheet is never loaded again
    const ids = async (source: string) => (await rows(`SELECT DISTINCT extraction_id FROM ${source}`)).map((r) => String(r[0] ?? ""));
    const sheetIds = await ids(SHEET_SOURCE(opts.sheetsFile));
    const labelIds = await ids(labelsSource(opts.labelsFile));
    // A batch of only blank sheets has a labels file with a header and no rows, so no row can carry the id; the sheets
    // file's claims then stand in, and none claims a label, so nothing can be stored without labels it should have
    const claimedInFile = Number((await rows(`SELECT coalesce(sum(CAST(labels AS INTEGER)), 0) FROM ${SHEET_SOURCE(opts.sheetsFile)}`))[0]?.[0] ?? 0);
    const noLabelRows = labelIds.length === 0 && claimedInFile === 0;
    if (sheetIds.length !== 1 || sheetIds[0] === "" || !(noLabelRows || (labelIds.length === 1 && labelIds[0] === sheetIds[0]))) {
      throw new Error(
        `the two files are not one extraction: the sheets file has the extraction id ${JSON.stringify(sheetIds)} and the labels file ${JSON.stringify(labelIds)}; nothing was loaded`,
      );
    }
    const extractionId = sheetIds[0]!;

    await conn.run(`CREATE OR REPLACE TEMP TABLE old_label_sheet_in AS
      SELECT source_sha256 AS sha256, source_file AS file_name, nullif(drive_file_id, '') AS drive_file_id,
             TRY_CAST(nullif(made_at, '') AS TIMESTAMP) AS made_at, kind, layout, status, CAST(labels AS INTEGER) AS claimed,
             coalesce(problems, '') AS problems
      FROM ${SHEET_SOURCE(opts.sheetsFile)}`);
    await conn.run(`CREATE OR REPLACE TEMP TABLE old_label_count_in AS SELECT source_sha256 AS sha256, count(*) AS n FROM ${labelsSource(opts.labelsFile)} GROUP BY 1`);
    const inFile = await count(`SELECT count(*) FROM old_label_sheet_in`);
    const unnamed = await count(`SELECT count(*) FROM ${labelsSource(opts.labelsFile)} WHERE coalesce(source_sha256, '') = ''`);
    if (unnamed > 0) throw new Error(`the labels file has ${unnamed} labels that name no sheet; nothing was loaded`);
    const strays = await rows(`SELECT c.sha256 FROM old_label_count_in c WHERE NOT EXISTS (SELECT 1 FROM old_label_sheet_in i WHERE i.sha256 = c.sha256) LIMIT 3`);
    if (strays.length > 0) throw new Error(`the labels file has labels on a sheet the sheets file does not list (${strays.map((r) => String(r[0]).slice(0, 12)).join(", ")}); nothing was loaded`);

    // What is left out, so that a later extraction can load it: a read that failed or found nothing on a file that is
    // not provably blank, and a sheet whose labels carry order or shape problems
    const heldAlready = `i.sha256 IN (SELECT sha256 FROM old_label_sheet)`;
    const why = `CASE WHEN i.status = 'failed' THEN 'failed in extraction: ' || i.problems
                      WHEN i.made_at IS NULL THEN 'no time in its name, so it cannot be dated'
                      WHEN i.status = 'empty' THEN 'no labels were read from a file that is not provably blank'
                      WHEN i.status = 'ok' AND i.problems <> '' AND i.kind IN (${kinds}) THEN 'problems reading it: ' || i.problems END`;
    const refused = (await rows(`SELECT i.file_name, ${why} FROM old_label_sheet_in i WHERE NOT ${heldAlready} AND ${why} IS NOT NULL ORDER BY i.file_name`)).map((r) => ({
      file: String(r[0]),
      why: String(r[1]),
    }));
    await conn.run(`CREATE OR REPLACE TEMP TABLE old_label_sheet_new AS
      SELECT * FROM old_label_sheet_in i WHERE NOT ${heldAlready} AND ${why} IS NULL`);
    const alreadyHeld = await count(`SELECT count(*) FROM old_label_sheet_in i WHERE ${heldAlready}`);
    const mismatched = await rows(
      `SELECT n.file_name, n.claimed, coalesce(c.n, 0) FROM old_label_sheet_new n LEFT JOIN old_label_count_in c USING (sha256) WHERE n.claimed IS DISTINCT FROM coalesce(c.n, 0) LIMIT 5`,
    );
    if (mismatched.length > 0) {
      throw new Error(
        `the sheets file claims labels the labels file does not hold (${mismatched.map((r) => `${r[0]}: ${r[1] ?? "no"} claimed, ${r[2]} found`).join("; ")}); nothing was loaded`,
      );
    }
    const heldDiffer = (
      await rows(`SELECT i.file_name FROM old_label_sheet_in i JOIN old_label_sheet s USING (sha256)
                  WHERE (s.kind, s.file_name, s.made_at) IS DISTINCT FROM (i.kind, i.file_name, i.made_at) ORDER BY 1`)
    ).map((r) => String(r[0]));

    await conn.run(
      `INSERT INTO old_label_sheet (sha256, file_name, drive_file_id, made_at, kind, layout, source_file_id, reference)
       SELECT sha256, file_name, drive_file_id, made_at, kind, layout, ${quote(opts.sourceFileId)}, ${reference === null ? "NULL" : quote(reference)}
       FROM old_label_sheet_new`,
    );
    const loadedByKind: Record<string, number> = {};
    for (const [kind, n] of await rows(`SELECT kind, count(*) FROM old_label_sheet_new GROUP BY kind ORDER BY kind`)) loadedByKind[String(kind)] = Number(n);

    await conn.run(`CREATE OR REPLACE TEMP TABLE old_label_in AS
      SELECT l.source_sha256 AS sheet_sha256, CAST(l.page AS INTEGER) AS page, CAST(l."cell" AS INTEGER) AS "cell",
             coalesce(l.location_text, '') AS location_text, coalesce(l.coordinates_text, '') AS coordinates_text, coalesce(l.date_text, '') AS date_text,
             coalesce(l.collector_text, '') AS collector_text, coalesce(l.method_text, '') AS method_text, coalesce(l.number_text, '') AS number_text,
             s.kind, year(s.made_at) AS made_year
      FROM ${labelsSource(opts.labelsFile)} l JOIN old_label_sheet_new s ON s.sha256 = l.source_sha256`);
    const leftOutByKind: Record<string, number> = {};
    for (const [kind, n] of await rows(`SELECT kind, count(*) FROM old_label_in WHERE kind NOT IN (${kinds}) GROUP BY kind ORDER BY kind`)) {
      leftOutByKind[String(kind)] = Number(n);
    }
    await conn.run(
      `INSERT INTO old_printed_label (sheet_sha256, page, "cell", location_text, coordinates_text, date_text, collector_text, method_text, number_text)
       SELECT sheet_sha256, page, "cell", location_text, coordinates_text, date_text, collector_text, method_text, number_text
       FROM old_label_in WHERE kind IN (${kinds})`,
    );
    const storedByYear: Record<string, number> = {};
    for (const [y, n] of await rows(`SELECT made_year, count(*) FROM old_label_in WHERE kind IN (${kinds}) GROUP BY 1 ORDER BY 1`)) storedByYear[String(y)] = Number(n);
    const storedByKind: Record<string, number> = {};
    for (const [k, n] of await rows(`SELECT kind, count(*) FROM old_label_in WHERE kind IN (${kinds}) GROUP BY 1 ORDER BY 1`)) storedByKind[String(k)] = Number(n);
    const stored = Object.values(storedByKind).reduce((a, b) => a + b, 0);
    const loaded = Object.values(loadedByKind).reduce((a, b) => a + b, 0);
    await conn.run(
      `INSERT INTO old_label_batch (labels_file_id, sheets_file_id, extraction_id, sheets_in_file, sheets_loaded, reference)
       SELECT ${quote(opts.sourceFileId)}, ${opts.sheetsFileId ? quote(opts.sheetsFileId) : "NULL"}, ${quote(extractionId)}, ${inFile}, ${loaded}, ${reference === null ? "NULL" : quote(reference)}
       WHERE NOT EXISTS (SELECT 1 FROM old_label_batch WHERE labels_file_id = ${quote(opts.sourceFileId)})`,
    );
    await conn.run("COMMIT");
    return {
      extractionId,
      sheets: { inFile, loaded, alreadyHeld, refused: refused.length },
      loadedByKind,
      refused,
      heldDiffer,
      labels: { stored, leftOutByKind },
      storedByYear,
      storedByKind,
    };
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    for (const t of ["old_label_sheet_in", "old_label_sheet_new", "old_label_count_in", "old_label_in"]) await conn.run(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined);
  }
}

const list = (m: Record<string, number>) => Object.entries(m).map(([k, n]) => `${k} ${n}`).join(", ") || "none";

export function describeLoad(r: LoadResult): string {
  return (
    `${r.sheets.inFile} sheets in the file: ${r.sheets.loaded} loaded (${list(r.loadedByKind)}), ${r.sheets.alreadyHeld} already held, ${r.sheets.refused} left out; ` +
    `${r.labels.stored} labels stored (by kind: ${list(r.storedByKind)}; by the year the sheet was made: ${list(r.storedByYear)})` +
    (Object.keys(r.labels.leftOutByKind).length > 0 ? `; labels on sheets whose kind is not loaded: ${list(r.labels.leftOutByKind)}` : "") +
    (r.refused.length > 0 ? `; left out so that a later extraction can load them: ${r.refused.map((x) => `${x.file} (${x.why})`).join("; ")}` : "") +
    (r.heldDiffer.length > 0 ? `; held sheets whose kind, file name or time differ from this extraction's: ${r.heldDiffer.join(", ")}` : "")
  );
}

// CLI, as described at the top of this file.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const option = (name: string): string | undefined => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const valued = ["--labels-id", "--sheets-id", "--labels-file", "--sheets-file", "--source-file-id", "--reference"];
  const dbPath = args.find((a, i) => !a.startsWith("--") && !valued.includes(args[i - 1] ?? "")) ?? process.env.BEELINE_DB ?? DEFAULT_DB;
  let labelsFile = option("--labels-file");
  let sheetsFile = option("--sheets-file");
  let sourceFileId = option("--source-file-id");
  const labelsId = option("--labels-id");
  const sheetsId = option("--sheets-id");
  if (labelsId !== undefined && sheetsId !== undefined) {
    labelsFile = (await readReceived(join(RECEIVED_DIR, labelsId))).path;
    sheetsFile = (await readReceived(join(RECEIVED_DIR, sheetsId))).path;
    sourceFileId = labelsId;
  }
  if (labelsFile === undefined || sheetsFile === undefined || sourceFileId === undefined) {
    console.error(
      "usage: pnpm old-labels:load [db] --labels-id <drive id> --sheets-id <drive id> [--reference <ref>]   (fetch both first: pnpm received:fetch <id>)\n" +
        "       pnpm old-labels:load [db] --labels-file <labels.csv> --sheets-file <labels.sheets.csv> --source-file-id <id> [--reference <ref>]",
    );
    process.exit(2);
  }
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  try {
    const t0 = Date.now();
    const result = await loadOldLabels(conn, { labelsFile, sheetsFile, sourceFileId, sheetsFileId: sheetsId ?? null, reference: option("--reference") });
    await conn.run("CHECKPOINT");
    console.log(describeLoad(result));
    console.error(`${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } finally {
    conn.closeSync();
  }
}
