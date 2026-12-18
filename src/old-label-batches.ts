import type { DuckDBConnection } from "@duckdb/node-api";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { DriveFile } from "./drive-service-account.js";
import { describeLoad, extractionIdsOf, loadOldLabels, type LoadResult } from "./load-old-labels.js";
import { fetchReceived, listReceived, readReceived } from "./received-files.js";

/**
 * The batches of old Beeline's label sheets that wait in the received-files folder (beeline-pmze.3).
 *
 * A batch is extracted on a workstation (`pnpm old-labels:extract`, which writes `labels.csv` and `labels.sheets.csv`),
 * and its two files are stored with `pnpm received:store` under the names `old-label-sheets-<YYYY-MM-DD>.csv` and
 * `old-label-sheets-<YYYY-MM-DD>.sheets.csv`, the date being the day it was extracted. The `old-label-sheets` job lists
 * the folder, groups the files by that date, pairs the newest labels file and sheets file of a day that carry the same extraction id,
 * and loads every pair not yet loaded. A pair is loaded when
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

/**
 * The files of each day, newest first. Which labels file goes with which sheets file is not told by their names, which are the
 * same for every extraction of a day, but by the extraction id each carries, so that is read when the files are fetched.
 */
export function groupBatches(files: DriveFile[]): Map<string, { labels: DriveFile[]; sheets: DriveFile[] }> {
  const days = new Map<string, { labels: DriveFile[]; sheets: DriveFile[] }>();
  for (const f of files) {
    const l = LABELS.exec(f.name)?.[1];
    const s = SHEETS.exec(f.name)?.[1];
    const date = l ?? s;
    if (date === undefined) continue;
    const day = days.get(date) ?? { labels: [], sheets: [] };
    (l !== undefined ? day.labels : day.sheets).push(f);
    days.set(date, day);
  }
  for (const day of days.values()) {
    for (const list of [day.labels, day.sheets]) list.sort((a, b) => (a.createdTime < b.createdTime ? 1 : a.createdTime > b.createdTime ? -1 : a.id.localeCompare(b.id)));
  }
  return new Map([...days].sort(([a], [b]) => a.localeCompare(b)));
}

export interface LoadBatchesOptions {
  /** Where fetched files go: a folder the store is allowed to read. */
  dir: string;
  step?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  list?: () => Promise<DriveFile[]>;
  fetch?: (id: string, dir: string) => Promise<unknown>;
}

export interface LoadBatchesResult {
  /** Dates with a complete pair, and of those loaded this run. */
  found: string[];
  loaded: { date: string; result: LoadResult }[];
  alreadyLoaded: string[];
  /** Dates with a file that has no partner from the same extraction (a replacement that is not complete yet); a complete pair of the day or of another day is not held up by it. */
  unpaired: string[];
}

export async function loadPendingBatches(conn: DuckDBConnection, opts: LoadBatchesOptions): Promise<LoadBatchesResult> {
  const step = opts.step ?? (<T>(_: string, fn: () => Promise<T>) => fn());
  const days = groupBatches(await step("list the received files", opts.list ?? listReceived));
  const held = new Set(
    (await (await conn.runAndReadAll(`SELECT labels_file_id FROM old_label_batch`)).getRows()).map((r) => String(r[0])),
  );
  const result: LoadBatchesResult = { found: [], loaded: [], alreadyLoaded: [], unpaired: [] };
  const fetchOne = opts.fetch ?? fetchReceived;
  for (const [date, day] of days) {
    // Fetched only when needed, each once, and all removed when the day is done: they hold real collectors' names and coordinates, and Drive has them
    const fetched = new Map<string, { dir: string; ids: string[]; claimed: number | null }>();
    const removals: string[] = [];
    try {
      const get = async (f: DriveFile) => {
        let got = fetched.get(f.id);
        if (got === undefined) {
          const dir = join(opts.dir, f.id);
          removals.push(dir);
          await fetchOne(f.id, dir);
          got = { dir, ...(await extractionIdsOf(conn, (await readReceived(dir)).path)) };
          fetched.set(f.id, got);
        }
        return got;
      };
      let pair: { labels: DriveFile; sheets: DriveFile } | null = null;
      let alreadyLoaded = false;
      search: for (const l of day.labels) {
        // A labels file already loaded was loaded with its partner: the newest complete pair of the day is then this one
        if (held.has(l.id)) {
          alreadyLoaded = true;
          break;
        }
        const lf = await get(l);
        for (const s of day.sheets) {
          const sf = await get(s);
          const same = lf.ids.length === 1 && sf.ids.length === 1 && lf.ids[0] === sf.ids[0] && lf.ids[0] !== "";
          // A labels file of blank sheets only has no rows to carry an id: it goes with a sheets file that claims no labels
          const blankOnly = lf.ids.length === 0 && sf.ids.length === 1 && sf.claimed === 0;
          if (same || blankOnly) {
            pair = { labels: l, sheets: s };
            break search;
          }
        }
      }
      const newestLabels = day.labels[0];
      const newestSheets = day.sheets[0];
      if (alreadyLoaded) {
        result.found.push(date);
        result.alreadyLoaded.push(date);
        if (newestLabels !== undefined && !held.has(newestLabels.id)) result.unpaired.push(date);
        continue;
      }
      if (pair === null) {
        result.unpaired.push(date);
        continue;
      }
      result.found.push(date);
      // A newer file than the pair's has no partner: say so, and load the pair
      if (pair.labels.id !== newestLabels?.id || pair.sheets.id !== newestSheets?.id) result.unpaired.push(date);
      const { labels, sheets } = pair;
      const loaded = await step(`load the batch of ${date}`, async () =>
        loadOldLabels(conn, {
          labelsFile: (await readReceived(fetched.get(labels.id)!.dir)).path,
          sheetsFile: (await readReceived(fetched.get(sheets.id)!.dir)).path,
          sourceFileId: labels.id,
          sheetsFileId: sheets.id,
          reference: `loaded by the old-label-sheets job from the files of ${date}`,
        }),
      );
      result.loaded.push({ date, result: loaded });
    } finally {
      // Every removal is attempted, even if one fails
      await Promise.allSettled(removals.map((dir) => rm(dir, { recursive: true, force: true })));
    }
  }
  return result;
}

export function describeBatches(r: LoadBatchesResult): string {
  const parts = [
    `${r.found.length} pairs of files found, ${r.loaded.length} loaded, ${r.alreadyLoaded.length} already loaded`,
    ...r.loaded.map((l) => `${l.date}: ${describeLoad(l.result)}`),
  ];
  if (r.unpaired.length > 0) parts.push(`a file with no partner from the same extraction for ${r.unpaired.join(", ")}`);
  return parts.join("; ");
}
