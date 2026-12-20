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
 * the folder and loads every complete batch not yet recorded in `old_label_batch`, oldest first, whatever its date:
 * a day may hold two extractions, and a sheet is matched by its SHA-256, so the order does not matter to the result.
 *
 * A batch is a labels file and a sheets file that carry the same extraction id, which the extractor writes into every row of
 * both. The names say nothing about which goes with which. A batch that holds no labels at all (every sheet blank) needs no
 * labels file, since a file with no rows has no row to carry the id: its sheets file stands alone, and is recorded under its own
 * Drive id. A file with no partner is reported and skipped, and a file that cannot be read is reported as a failure; neither
 * holds up the other batches. A batch that fails (a download, the load) is reported and the next one is tried; the job then ends failed.
 */

const LABELS = /^old-label-sheets-(\d{4}-\d{2}-\d{2})\.csv$/;
const SHEETS = /^old-label-sheets-(\d{4}-\d{2}-\d{2})\.sheets\.csv$/;

export interface Batch {
  /** The day in the file names; for the report only. */
  date: string;
  /** Null for a batch that holds no labels at all. */
  labels: DriveFile | null;
  sheets: DriveFile;
}

export interface LoadBatchesOptions {
  /** Where fetched files go: a folder the store is allowed to read. */
  dir: string;
  step?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  list?: () => Promise<DriveFile[]>;
  fetch?: (id: string, dir: string) => Promise<unknown>;
  /** Aborted when the process is shutting down: the run stops at the next file. */
  signal?: AbortSignal;
}

export interface LoadBatchesResult {
  /** The batches found that were not yet loaded, by the day in their names. */
  found: string[];
  loaded: { date: string; result: LoadResult }[];
  /** Files (the sheets file of each batch) whose batch is already recorded. */
  alreadyLoaded: string[];
  /** Files with no partner from the same extraction. */
  unpaired: string[];
  /** Batches or files that failed: a download that failed, a file that cannot be read, a load that was refused. */
  failed: { files: string[]; why: string }[];
}

const dayOf = (f: DriveFile) => (LABELS.exec(f.name) ?? SHEETS.exec(f.name))?.[1] ?? "";
const newestFirst = (a: DriveFile, b: DriveFile) => (a.createdTime < b.createdTime ? 1 : a.createdTime > b.createdTime ? -1 : a.id.localeCompare(b.id));

export async function loadPendingBatches(conn: DuckDBConnection, opts: LoadBatchesOptions): Promise<LoadBatchesResult> {
  const step = opts.step ?? (<T>(_: string, fn: () => Promise<T>) => fn());
  const files = await step("list the received files", opts.list ?? listReceived);
  const heldRows = (await (await conn.runAndReadAll(`SELECT labels_file_id, sheets_file_id FROM old_label_batch`)).getRows()).flat();
  const held = new Set(heldRows.filter((x) => x !== null).map(String));
  const result: LoadBatchesResult = { found: [], loaded: [], alreadyLoaded: [], unpaired: [], failed: [] };
  const fetchOne = opts.fetch ?? fetchReceived;

  const labelFiles = files.filter((f) => LABELS.test(f.name)).sort(newestFirst);
  const sheetFiles = files.filter((f) => SHEETS.test(f.name)).sort(newestFirst);
  // A file of a batch already recorded is neither fetched nor read again
  for (const f of sheetFiles) if (held.has(f.id)) result.alreadyLoaded.push(f.name);
  const open = (list: DriveFile[]) => list.filter((f) => !held.has(f.id));

  // Fetched once each, kept until the end of the run, and all removed then: they hold real collectors' names and coordinates, and Drive has them
  const removals: string[] = [];
  type Read = { dir: string; path: string; ids: string[]; rows: number; claimed: number | null };
  const reads = new Map<string, Read | { failure: string }>();
  const read = async (f: DriveFile): Promise<Read | { failure: string }> => {
    const known = reads.get(f.id);
    if (known !== undefined) return known;
    opts.signal?.throwIfAborted();
    const dir = join(opts.dir, f.id);
    removals.push(dir);
    let got: Read | { failure: string };
    try {
      await fetchOne(f.id, dir);
      const path = (await readReceived(dir)).path;
      const info = await extractionIdsOf(conn, path);
      got = info.ok ? { dir, path, ids: info.ids, rows: info.rows, claimed: info.claimed } : { failure: `${f.name} cannot be read: ${info.why}` };
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      got = { failure: `${f.name} could not be fetched: ${(e as Error).message.split("\n")[0]}` };
    }
    reads.set(f.id, got);
    return got;
  };

  try {
    // The sheets files first: each names its extraction, and says whether the batch holds labels at all
    const sheetInfo: { file: DriveFile; id: string; claimed: number; path: string }[] = [];
    for (const f of open(sheetFiles)) {
      const r = await read(f);
      if ("failure" in r) {
        result.failed.push({ files: [f.name], why: r.failure });
      } else if (r.ids.length !== 1 || r.ids[0] === "" || r.claimed === null) {
        result.failed.push({ files: [f.name], why: `${f.name} does not carry one extraction id` });
      } else {
        sheetInfo.push({ file: f, id: r.ids[0]!, claimed: r.claimed, path: r.path });
      }
    }
    // Two stored copies of one extraction are one batch: the newest is used
    const seenSheets = new Set<string>();
    const batches: { batch: Batch; labelsPath: string | null; sheetsPath: string }[] = [];
    const usedLabels = new Set<string>();
    for (const s of sheetInfo) {
      if (seenSheets.has(s.id)) continue;
      seenSheets.add(s.id);
      if (s.claimed === 0) {
        batches.push({ batch: { date: dayOf(s.file), labels: null, sheets: s.file }, labelsPath: null, sheetsPath: s.path });
        continue;
      }
      let found: { file: DriveFile; path: string } | null = null;
      for (const l of open(labelFiles)) {
        const r = await read(l);
        if ("failure" in r) continue;
        if (r.ids.length === 1 && r.ids[0] === s.id) {
          found = { file: l, path: r.path };
          break;
        }
      }
      if (found === null) {
        result.unpaired.push(s.file.name);
        continue;
      }
      usedLabels.add(found.file.id);
      batches.push({ batch: { date: dayOf(s.file), labels: found.file, sheets: s.file }, labelsPath: found.path, sheetsPath: s.path });
    }
    // Labels files that went with no batch: unreadable ones are failures, files with no rows are what a batch of blank sheets
    // writes beside its sheets file, and any other has no sheets file
    for (const l of open(labelFiles)) {
      const r = await read(l);
      if ("failure" in r) result.failed.push({ files: [l.name], why: r.failure });
      else if (!usedLabels.has(l.id) && r.rows > 0 && !sheetInfo.some((s) => r.ids.length === 1 && r.ids[0] === s.id)) result.unpaired.push(l.name);
    }

    batches.sort((a, b) => (a.batch.sheets.createdTime < b.batch.sheets.createdTime ? -1 : a.batch.sheets.createdTime > b.batch.sheets.createdTime ? 1 : a.batch.sheets.id.localeCompare(b.batch.sheets.id)));
    for (const { batch, labelsPath, sheetsPath } of batches) {
      opts.signal?.throwIfAborted();
      result.found.push(batch.date);
      const key = batch.labels?.id ?? batch.sheets.id;
      try {
        const loaded = await step(`load the batch of ${batch.date}`, async () =>
          loadOldLabels(conn, {
            labelsFile: labelsPath,
            sheetsFile: sheetsPath,
            sourceFileId: key,
            sheetsFileId: batch.sheets.id,
            reference: `loaded by the old-label-sheets job from the files of ${batch.date}`,
          }),
        );
        result.loaded.push({ date: batch.date, result: loaded });
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        result.failed.push({ files: [batch.sheets.name], why: `the load of ${batch.sheets.name} failed: ${(e as Error).message.split("\n")[0]}` });
      }
    }
  } finally {
    // Every removal is attempted, even if one fails
    await Promise.allSettled(removals.map((dir) => rm(dir, { recursive: true, force: true })));
  }
  return result;
}

export function describeBatches(r: LoadBatchesResult): string {
  const parts = [
    `${r.found.length} batches found, ${r.loaded.length} loaded, ${r.alreadyLoaded.length} already loaded`,
    ...r.loaded.map((l) => `${l.date}: ${describeLoad(l.result)}`),
  ];
  if (r.unpaired.length > 0) parts.push(`no partner from the same extraction for ${r.unpaired.join(", ")}`);
  if (r.failed.length > 0) parts.push(`FAILED: ${r.failed.map((f) => f.why).join("; ")}`);
  return parts.join("; ");
}
