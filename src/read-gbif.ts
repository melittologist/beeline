import { pathToFileURL } from "node:url";
import { describeGbif, gbifTrouble, readGbif } from "./load-gbif.js";
import { DEFAULT_DB } from "./person-change.js";

/**
 * Read GBIF by hand, as the weekly gbif job does (beeline-t1ua): every dataset
 * asked for and tied to specimens, and the summary the job writes printed.
 *
 *   pnpm gbif:read [--dry-run] [--accept-loss] [db]
 *
 * --dry-run works everything out and writes nothing. --accept-loss lets
 * through a run the deletion guard refused (src/load-gbif.ts), and nothing
 * else: a read that fails, or whose catalog numbers changed under it, is still
 * not written. Nothing else may hold the store open (ADR 0005), so the app must
 * not be running against it.
 */
export function parseArgs(args: readonly string[]): { dryRun: boolean; acceptLoss: boolean; db: string | undefined } {
  const flags = new Set(["--dry-run", "--accept-loss"]);
  const unknown = args.filter((a) => a.startsWith("--") && !flags.has(a));
  if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(", ")}; usage: pnpm gbif:read [--dry-run] [--accept-loss] [db]`);
  return { dryRun: args.includes("--dry-run"), acceptLoss: args.includes("--accept-loss"), db: args.find((a) => !a.startsWith("--")) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { dryRun, acceptLoss, db } = parseArgs(process.argv.slice(2));
  const { openDuckDb } = await import("./db.js");
  const instance = await openDuckDb(db ?? process.env.BEELINE_DB ?? DEFAULT_DB);
  const conn = await instance.connect();
  const outcomes = await readGbif(conn, { dryRun, acceptLoss });
  if (!dryRun) await conn.run("CHECKPOINT");
  conn.closeSync();
  console.log(`${dryRun ? "(dry run, nothing written) " : ""}${describeGbif(outcomes)}`);
  if (gbifTrouble(outcomes)) process.exitCode = 1;
}
