import type { DuckDBConnection } from "@duckdb/node-api";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { DriveFile } from "./drive-service-account.js";
import { describeLoad, loadOldLabels, type LoadResult } from "./load-old-labels.js";
import { fetchReceived, listReceived, readReceived } from "./received-files.js";

/**
 * The batches of old Beeline's label sheets that wait in the received-files folder (beeline-pmze.3).
 *
 * A batch is extracted on a workstation (`pnpm old-labels:extract`, which writes `labels.csv` and `labels.sheets.csv`),
 * and its two files are stored with `pnpm received:store` under the names `old-label-sheets-<YYYY-MM-DD>.csv` and
 * `old-label-sheets-<YYYY-MM-DD>.sheets.csv`, the date being the day it was extracted. The `old-label-sheets` job lists
 * the folder, pairs the files by that date, and loads every pair not yet loaded. A pair is loaded when
 * `old_label_batch` holds its labels file's Drive id (a pair is recorded even when every sheet in it was already held); the sheets inside are idempotent on their SHA-256
 * all the same, so a pair loaded twice by mistake adds nothing.
 */

const LABELS = /^old-label-sheets-(\d{4}-\d{2}-\d{2})\.csv$/;
const SHEETS = /^old-label-sheets-(\d{4}-\d{2}-\d{2})\.sheets\.csv$/;

export interface Batch {
  date: string;
  labels: DriveFile;
  sheets: DriveFile;
}

/** The pairs among the files, oldest day first, and the dates that have only one of the two files. A name stored twice takes the newest. */
export function pairBatches(files: DriveFile[]): { batches: Batch[]; unpaired: string[] } {
  const newest = (a: DriveFile | undefined, b: DriveFile) => (a === undefined || b.createdTime > a.createdTime ? b : a);
  const labels = new Map<string, DriveFile>();
  const sheets = new Map<string, DriveFile>();
  for (const f of files) {
    const l = LABELS.exec(f.name)?.[1];
    const s = SHEETS.exec(f.name)?.[1];
    if (l !== undefined) labels.set(l, newest(labels.get(l), f));
    else if (s !== undefined) sheets.set(s, newest(sheets.get(s), f));
  }
  const dates = [...new Set([...labels.keys(), ...sheets.keys()])].sort();
  const batches: Batch[] = [];
  const unpaired: string[] = [];
  for (const date of dates) {
    const l = labels.get(date);
    const s = sheets.get(date);
    if (l && s) batches.push({ date, labels: l, sheets: s });
    else unpaired.push(date);
  }
  return { batches, unpaired };
}

export interface LoadBatchesOptions {
  /** Where fetched files go: a folder the store is allowed to read. */
  dir: string;
  step?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  list?: () => Promise<DriveFile[]>;
  fetch?: (id: string, dir: string) => Promise<unknown>;
}

export interface LoadBatchesResult {
  /** Dates of pairs found, and of those loaded this run. */
  found: string[];
  loaded: { date: string; result: LoadResult }[];
  alreadyLoaded: string[];
  unpaired: string[];
}

export async function loadPendingBatches(conn: DuckDBConnection, opts: LoadBatchesOptions): Promise<LoadBatchesResult> {
  const step = opts.step ?? (<T>(_: string, fn: () => Promise<T>) => fn());
  const { batches, unpaired } = pairBatches(await step("list the received files", opts.list ?? listReceived));
  const held = new Set(
    (await (await conn.runAndReadAll(`SELECT labels_file_id FROM old_label_batch`)).getRows()).map((r) => String(r[0])),
  );
  const result: LoadBatchesResult = { found: batches.map((b) => b.date), loaded: [], alreadyLoaded: [], unpaired };
  for (const b of batches) {
    if (held.has(b.labels.id)) {
      result.alreadyLoaded.push(b.date);
      continue;
    }
    const loaded = await step(`load the batch of ${b.date}`, async () => {
      const labelsDir = join(opts.dir, b.labels.id);
      const sheetsDir = join(opts.dir, b.sheets.id);
      await (opts.fetch ?? fetchReceived)(b.labels.id, labelsDir);
      await (opts.fetch ?? fetchReceived)(b.sheets.id, sheetsDir);
      try {
        return await loadOldLabels(conn, {
          labelsFile: (await readReceived(labelsDir)).path,
          sheetsFile: (await readReceived(sheetsDir)).path,
          sourceFileId: b.labels.id,
          sheetsFileId: b.sheets.id,
          reference: `loaded by the old-label-sheets job from the files of ${b.date}`,
        });
      } finally {
        // The files hold real collectors' names and coordinates, and Drive has them; the machine keeps no copy
        await rm(labelsDir, { recursive: true, force: true });
        await rm(sheetsDir, { recursive: true, force: true });
      }
    });
    result.loaded.push({ date: b.date, result: loaded });
  }
  return result;
}

export function describeBatches(r: LoadBatchesResult): string {
  const parts = [
    `${r.found.length} pairs of files found, ${r.loaded.length} loaded, ${r.alreadyLoaded.length} already loaded`,
    ...r.loaded.map((l) => `${l.date}: ${describeLoad(l.result)}`),
  ];
  if (r.unpaired.length > 0) parts.push(`only one of the two files for ${r.unpaired.join(", ")}`);
  return parts.join("; ");
}
