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
 * extractor failed on is not loaded at all, so a better extraction can be.
 */

export const LOADED_KINDS = ["labels", "regenerated", "unknown"] as const;

export interface LoadOptions {
  labelsFile: string;
  sheetsFile: string;
  /** The Drive id of the stored labels CSV: where these rows came from. */
  sourceFileId: string;
  reference?: string | null;
}

export interface LoadResult {
  /** Sheets in the extraction, and what became of them. */
  sheets: { inFile: number; loaded: number; alreadyHeld: number; failed: number };
  /** The sheets loaded this run, by kind. */
  loadedByKind: Record<string, number>;
  /** Labels in the extraction on the sheets loaded this run, and how many were stored. */
  labels: { stored: number; leftOutByKind: Record<string, number> };
  /** Labels stored this run, by the season their number begins with: 25, 26 or other. */
  storedBySeason: Record<string, number>;
  /** Labels stored this run, by kind. */
  storedByKind: Record<string, number>;
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

const SHEET_SOURCE = (file: string) => `read_csv(${quote(file)}, header = true, all_varchar = true)`;

export async function loadOldLabels(conn: DuckDBConnection, opts: LoadOptions): Promise<LoadResult> {
  const rows = async (sql: string) => (await conn.runAndReadAll(sql)).getRows();
  const count = async (sql: string) => Number((await rows(sql))[0]?.[0] ?? 0);
  const reference = opts.reference?.trim() ? opts.reference.trim() : null;

  await conn.run("BEGIN TRANSACTION");
  try {
    // The sheets the extraction holds that the store does not, one row per sha256
    await conn.run(`CREATE OR REPLACE TEMP TABLE old_label_sheet_in AS
      SELECT source_sha256 AS sha256, source_file AS file_name, nullif(drive_file_id, '') AS drive_file_id,
             CAST(made_at AS TIMESTAMP) AS made_at, kind, layout, status
      FROM ${SHEET_SOURCE(opts.sheetsFile)}`);
    const inFile = await count(`SELECT count(*) FROM old_label_sheet_in`);
    const failed = await count(`SELECT count(*) FROM old_label_sheet_in WHERE status = 'failed'`);
    const alreadyHeld = await count(
      `SELECT count(*) FROM old_label_sheet_in i WHERE i.status <> 'failed' AND i.sha256 IN (SELECT sha256 FROM old_label_sheet)`,
    );
    await conn.run(`CREATE OR REPLACE TEMP TABLE old_label_sheet_new AS
      SELECT * FROM old_label_sheet_in i WHERE i.status <> 'failed' AND i.sha256 NOT IN (SELECT sha256 FROM old_label_sheet)`);
    await conn.run(
      `INSERT INTO old_label_sheet (sha256, file_name, drive_file_id, made_at, kind, layout, source_file_id, reference)
       SELECT sha256, file_name, drive_file_id, made_at, kind, layout, ${quote(opts.sourceFileId)}, ${reference === null ? "NULL" : quote(reference)}
       FROM old_label_sheet_new`,
    );
    const loadedByKind: Record<string, number> = {};
    for (const [kind, n] of await rows(`SELECT kind, count(*) FROM old_label_sheet_new GROUP BY kind ORDER BY kind`)) loadedByKind[String(kind)] = Number(n);

    const kinds = LOADED_KINDS.map(quote).join(", ");
    await conn.run(`CREATE OR REPLACE TEMP TABLE old_label_in AS
      SELECT l.source_sha256 AS sheet_sha256, CAST(l.page AS INTEGER) AS page, CAST(l."cell" AS INTEGER) AS "cell",
             coalesce(l.location_text, '') AS location_text, coalesce(l.coordinates_text, '') AS coordinates_text, coalesce(l.date_text, '') AS date_text,
             coalesce(l.collector_text, '') AS collector_text, coalesce(l.method_text, '') AS method_text, coalesce(l.number_text, '') AS number_text, s.kind
      FROM ${SHEET_SOURCE(opts.labelsFile)} l JOIN old_label_sheet_new s ON s.sha256 = l.source_sha256`);
    const leftOutByKind: Record<string, number> = {};
    for (const [kind, n] of await rows(`SELECT kind, count(*) FROM old_label_in WHERE kind NOT IN (${kinds}) GROUP BY kind ORDER BY kind`)) {
      leftOutByKind[String(kind)] = Number(n);
    }
    await conn.run(
      `INSERT INTO old_printed_label (sheet_sha256, page, "cell", location_text, coordinates_text, date_text, collector_text, method_text, number_text)
       SELECT sheet_sha256, page, "cell", location_text, coordinates_text, date_text, collector_text, method_text, number_text
       FROM old_label_in WHERE kind IN (${kinds})`,
    );
    const season = `CASE WHEN number_text LIKE '25%' THEN '25' WHEN number_text LIKE '26%' THEN '26' ELSE 'other' END`;
    const storedBySeason: Record<string, number> = {};
    for (const [s, n] of await rows(`SELECT ${season}, count(*) FROM old_label_in WHERE kind IN (${kinds}) GROUP BY 1 ORDER BY 1`)) storedBySeason[String(s)] = Number(n);
    const storedByKind: Record<string, number> = {};
    for (const [k, n] of await rows(`SELECT kind, count(*) FROM old_label_in WHERE kind IN (${kinds}) GROUP BY 1 ORDER BY 1`)) storedByKind[String(k)] = Number(n);
    const stored = Object.values(storedByKind).reduce((a, b) => a + b, 0);
    await conn.run("COMMIT");
    return {
      sheets: { inFile, loaded: Object.values(loadedByKind).reduce((a, b) => a + b, 0), alreadyHeld, failed },
      loadedByKind,
      labels: { stored, leftOutByKind },
      storedBySeason,
      storedByKind,
    };
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await conn.run("DROP TABLE IF EXISTS old_label_sheet_in").catch(() => undefined);
    await conn.run("DROP TABLE IF EXISTS old_label_sheet_new").catch(() => undefined);
    await conn.run("DROP TABLE IF EXISTS old_label_in").catch(() => undefined);
  }
}

const list = (m: Record<string, number>) => Object.entries(m).map(([k, n]) => `${k} ${n}`).join(", ") || "none";

export function describeLoad(r: LoadResult): string {
  return (
    `${r.sheets.inFile} sheets in the file: ${r.sheets.loaded} loaded (${list(r.loadedByKind)}), ${r.sheets.alreadyHeld} already held, ${r.sheets.failed} failed in extraction and left out; ` +
    `${r.labels.stored} labels stored (by kind: ${list(r.storedByKind)}; by season of the number: ${list(r.storedBySeason)})` +
    (Object.keys(r.labels.leftOutByKind).length > 0 ? `; labels on sheets whose kind is not loaded: ${list(r.labels.leftOutByKind)}` : "")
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
    const result = await loadOldLabels(conn, { labelsFile, sheetsFile, sourceFileId, reference: option("--reference") });
    await conn.run("CHECKPOINT");
    console.log(describeLoad(result));
    console.error(`${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } finally {
    conn.closeSync();
  }
}
