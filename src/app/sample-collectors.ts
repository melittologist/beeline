import type { DuckDBConnection } from "@duckdb/node-api";
import { matchCollectors, type MatchedCollector } from "../collector-match.js";
import { upsertCorrections, type CorrectionEvent } from "../corrections.js";
import { withPrintRunLock } from "../print-run.js";
import { isWriteConflict } from "../write-conflict.js";
import { mirrorCorrectionsOn } from "./correction-store.js";

/**
 * Staff correcting who collected a sample (beeline-kgyd.4.5): adding,
 * removing and reordering its collectors, the first included, for the API and
 * the samples upload (beeline-kgyd.4), and the Change link on the sample page (beeline-v0j).
 *
 * The list is `sample_collector`, position 1 being the primary collector,
 * whose numbering the sample's number is (AGENTS.md). The names are matched
 * by src/collector-match.ts, the rule the trap form uses too; a list that
 * reads exactly as the sample's does now is unchanged without being matched,
 * so an upload row that repeats the sample's collectors is never refused over
 * a name. Nobody is created here.
 *
 * Where the correction is kept, by what the sample was built from:
 *
 * - From the old Beeline's records: one `recordedBy` event per record in the
 *   corrections file, the display names joined with " | " as the export
 *   writes them, mirrored into the store's correction tables, so the
 *   legacy-format export and `legacy:compare-export` read the records as
 *   corrected. Never `firstName` or `lastName`: promotion groups records into
 *   samples by them, and so do the tools still reading the old records on
 *   production (ingest/promote-legacy.sql says which), so changing them could
 *   have carry-over make a second sample under the old collector.
 * - Entered in Beeline, or made from an observation: `sample_collector` alone.
 *
 * What the first collector carries, and so what changing it is refused for:
 *
 * - `observation_tied`: an observation claims the sample
 *   (`sample_claiming_observation`) or minting matches it (`sample_mint_match`)
 *   through an account other than the observer of the observation the sample
 *   cites, or an unlinked observation of the new first collector carries its
 *   number on its dates. Minting and claims find a sample through its first
 *   collector's iNaturalist account and through the observer of the
 *   observation it cites (`sample_match_account`, schema/108), so a sample
 *   that cites an observation may change first collector (two households
 *   share one login: beeline-v0j) and the observer's other observations
 *   still match it. Any other match would stop, and the trap's other
 *   observation, which minting deliberately passed over, could be minted as a
 *   new sample and its pins labelled twice. A sample citing nothing has no
 *   observer to keep them, so any claim or match refuses it.
 * - `number_taken`: the new first collector already has a sample with this
 *   number on this start date, since the number is theirs for the day.
 *
 * Refused whatever changes while a print run that has not printed holds the
 * sample (`in_print_run`), since the run froze the collector line its labels
 * carry. Labels on paper name the old collectors, so the answer says how many
 * (`reprint_needed`) and staff ask for the reprint; nothing is requested here.
 *
 * The write is one transaction on the print connection, behind the print
 * runs' lock, as the trap form's and a staff point's are: the app's own
 * connection is shared by every request, so a transaction there would take
 * other requests' statements into it. The reads that decide the answer,
 * matching and the observation checks among them, run before the lock; the
 * lock then asks again what a print run or another writer could have changed.
 * The transaction ends by asking `sample_primary_collector_invalid`
 * (schema/116), and rolls back if the sample has no head or two. Callers run
 * it in the sample's queue turn (src/app/sample-queue.ts) and record the
 * history after it.
 */

export interface CollectorsInput {
  /** Names or references in order, the first being the primary collector. Blank entries are left out. */
  collectors: readonly string[];
  note: string;
  /** iNat login of whoever is acting: the events' author. */
  author: string;
  /** Work out the answer and write nothing. */
  dryRun: boolean;
  /**
   * The people who were the sample's collectors, in order, when the staff
   * member was shown what the change would do. A save refuses with `changed`
   * if the list is not that when it is made. Left out, the list as this
   * request read it is the one that must still stand.
   */
  expectedBefore?: readonly number[];
  /**
   * Whether the person changing the list is staff. Staff may name people by id
   * and add them on /unclaimed or /people; a collector may not, so their
   * refusals say to ask staff, and a reprint is for staff to request. Left out,
   * staff.
   */
  staff?: boolean;
}

export interface CollectorLine {
  position: number;
  person_id: number;
  name: string;
}

export type CollectorsResult =
  | {
      outcome: "saved" | "planned";
      collectors: CollectorLine[];
      first_changed: boolean;
      /** Labels on paper that print the old list: what a reprint would replace. */
      reprint_needed: number;
      /** What follows from the change, in sentences for staff. */
      warnings: string[];
      /** The sample's collectors, as person ids in order, before the change: what a save of this answer expects to find. */
      collectors_before: number[];
    }
  | { outcome: "unchanged"; collectors: CollectorLine[] }
  | { outcome: "not_found" }
  | { outcome: "unavailable" }
  | { outcome: "invalid"; problem: string }
  | { outcome: "in_print_run" | "number_taken" | "observation_tied" }
  /** The list changed between working out the answer and writing it; nothing was done. */
  | { outcome: "changed" }
  /** The store write lost a write conflict and nothing was recorded anywhere. */
  | { outcome: "write_conflict" }
  /** The corrections file holds the change, but the store write lost a write conflict. */
  | { outcome: "not_applied" };

export interface CollectorsDeps {
  /** The app's connection, for an instance with no print connection of its own. */
  conn?: DuckDBConnection;
  /** The connection the write's transaction runs on. */
  printWriter?: DuckDBConnection;
  correctionsPath: string;
}

export interface SampleRow {
  sample_number: string;
  date_start: string;
  date_end: string;
  inat_observation_id: bigint | null;
}

async function rows<T>(conn: DuckDBConnection, sql: string, params: unknown[] = []): Promise<T[]> {
  const reader = await conn.runAndReadAll(sql, params as never);
  return reader.getRowObjectsJS() as T[];
}

async function exists(conn: DuckDBConnection, sql: string, params: unknown[]): Promise<boolean> {
  return (await rows<{ e: boolean }>(conn, `SELECT EXISTS (${sql}) AS e`, params))[0]?.e === true;
}

/** What the checks read of the sample: its number, its dates and the observation it cites. */
async function sampleRow(conn: DuckDBConnection, sampleId: number): Promise<SampleRow | undefined> {
  return (
    await rows<SampleRow>(
      conn,
      `SELECT sample_number, strftime(date_start, '%Y-%m-%d') AS date_start, strftime(date_end, '%Y-%m-%d') AS date_end, inat_observation_id
       FROM sample WHERE entity_id = $1`,
      [sampleId],
    )
  )[0];
}

/** The sample's collectors as they stand, in order. */
async function currentList(conn: DuckDBConnection, sampleId: number): Promise<MatchedCollector[]> {
  return (
    await rows<{ person_id: number; display_name: string }>(
      conn,
      `SELECT c.person_id, p.display_name FROM sample_collector c JOIN person p ON p.entity_id = c.person_id
       WHERE c.sample_id = $1 ORDER BY c.position`,
      [sampleId],
    )
  ).map((r) => ({ person_id: Number(r.person_id), display_name: r.display_name }));
}

const sameIds = (a: readonly MatchedCollector[], b: readonly MatchedCollector[]) =>
  a.length === b.length && a.every((c, i) => c.person_id === b[i]!.person_id);

const lines = (list: readonly MatchedCollector[]): CollectorLine[] =>
  list.map((c, i) => ({ position: i + 1, person_id: c.person_id, name: c.display_name }));

/** Whether labels for this sample are in a print run that has not printed. */
const heldByUnprintedRun = (conn: DuckDBConnection, sampleId: number) =>
  exists(conn, `SELECT 1 FROM sample_label_in_progress WHERE sample_id = $1 AND printing_count > 0`, [sampleId]);

/** Whether the new first collector already has a sample with this number on this start date. */
const numberTaken = (conn: DuckDBConnection, sampleId: number, sample: SampleRow, personId: number) =>
  exists(
    conn,
    `SELECT 1 FROM sample s JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id
     WHERE pc.person_id = $1 AND s.sample_number = $2 AND s.date_start = $3::DATE AND s.entity_id <> $4`,
    [personId, sample.sample_number, sample.date_start, sampleId],
  );

/**
 * Whether changing the first collector would leave an observation that finds
 * this sample through the old one with nothing to match.
 *
 * Minting and claims find a sample through two iNaturalist accounts: its first
 * collector's, and the account that posted the observation it cites
 * (`sample_match_account`, schema/108). So the cited observation's own
 * observer keeps matching after the change, and a sample that cites an
 * observation is not refused for that. What is refused, for every sample:
 *
 * - an observation that claims or matches the sample through any other
 *   account, which is the old first collector's own login where it differs
 *   from the observer's, since that would stop matching;
 * - a sample citing an observation Beeline has not read, whose observer is
 *   therefore unknown;
 * - for a sample citing nothing, any claim or match at all, since there is no
 *   observer to keep them;
 * - an unlinked observation of the new first collector with the sample's
 *   number on its dates, which `sample_mint_match` cannot answer while they
 *   are not first yet, and which could be minted as a second sample. One by
 *   the cited observation's own observer is not counted: it matches the
 *   sample before the change and after it.
 */
async function observationTied(conn: DuckDBConnection, sampleId: number, sample: SampleRow, newFirst: number): Promise<boolean> {
  // coalesce on both sides so that an observation missing from observation_field, or a
  // sample citing nothing, is never taken to share an observer.
  const otherObserver = `coalesce(f.user_id, -2) <> coalesce((SELECT o.user_id FROM observation_field o WHERE o.inat_id = $2), -1)`;
  const cited = sample.inat_observation_id;
  // A cited observation Beeline has not read names no observer, so after the
  // change nothing would find the sample through the old first collector's
  // account, and their later observation with this number could be minted
  // beside it (CodeRabbit).
  if (cited !== null && !(await exists(conn, `SELECT 1 FROM observation_field WHERE inat_id = $1 AND user_id IS NOT NULL`, [cited]))) return true;
  if (
    await exists(
      conn,
      `SELECT 1 FROM sample_claiming_observation c LEFT JOIN observation_field f ON f.inat_id = c.inat_id
       WHERE c.sample_id = $1 AND c.inat_id <> coalesce($2, -1) AND ${otherObserver}`,
      [sampleId, cited],
    )
  ) return true;
  if (
    await exists(
      conn,
      `SELECT 1 FROM sample_mint_match m LEFT JOIN observation_field f ON f.inat_id = m.lead_inat_id
       WHERE m.sample_id = $1 AND ${otherObserver}`,
      [sampleId, cited],
    )
  ) return true;
  return exists(
    conn,
    `SELECT 1 FROM sample_mint_group g
     WHERE (g.person_id = $1
            -- Their own account's observation too: under a shared login's number
            -- ranges (beeline-nfw2) it may be the partner's pending sample, yet the
            -- sample's account would match it once they are first.
            OR g.user_id IN (SELECT a.inat_user_id FROM inat_account a WHERE a.person_id = $1))
       AND g.sample_number = $2 AND g.observed_on BETWEEN $3::DATE AND $4::DATE
       AND coalesce(g.user_id, -2) <> coalesce((SELECT o.user_id FROM observation_field o WHERE o.inat_id = $5), -1)`,
    [newFirst, sample.sample_number, sample.date_start, sample.date_end, cited],
  );
}

/** The old records the sample was built from, with what each says now; none for a sample not built from them. */
async function oldRecords(conn: DuckDBConnection, sampleId: number): Promise<{ _id: string; recordedBy: string | null }[]> {
  const promoted = await exists(conn, `SELECT 1 FROM duckdb_tables() WHERE table_name = 'legacy_specimen_number' AND NOT temporary`, []);
  if (!promoted) return [];
  return rows(
    conn,
    `SELECT o._id, o."recordedBy" AS "recordedBy" FROM legacy_specimen_number n JOIN legacy_occurrence o ON o._id = n._id
     WHERE n.sample_id = $1 ORDER BY o._id`,
    [sampleId],
  );
}

/**
 * The sentences for staff about what a change does. A dry run has saved
 * nothing, so it says what would happen; a save says what has.
 */
function warningsFor(before: readonly MatchedCollector[], after: readonly MatchedCollector[], sample: SampleRow, reprints: number, dryRun: boolean, staff: boolean): string[] {
  const out: string[] = [];
  const names = (list: readonly MatchedCollector[]) => list.map((c) => c.display_name).join(", ");
  if (before[0]!.person_id !== after[0]!.person_id) {
    const by = sample.inat_observation_id !== null && sample.inat_observation_id !== undefined
      ? "by the observer of the observation the sample cites or by the new first collector"
      : "by the new first collector";
    const match = `An iNaturalist observation with this number on these dates, ${by}, would match it.`;
    out.push(
      dryRun
        ? `${after[0]!.display_name} would be the first collector, in place of ${before[0]!.display_name}: sample ${sample.sample_number} of ${sample.date_start} would be numbered as theirs and its labels mailed to them. ${match}`
        : `${after[0]!.display_name} is now the first collector, in place of ${before[0]!.display_name}: sample ${sample.sample_number} of ${sample.date_start} is numbered as theirs and its labels are mailed to them. ${match}`,
    );
  }
  const added = after.filter((c) => !before.some((b) => b.person_id === c.person_id));
  const removed = before.filter((c) => !after.some((a) => a.person_id === c.person_id));
  if (added.length > 0) {
    out.push(
      `${names(added)} ${dryRun ? "would have" : added.length === 1 ? "now has" : "now have"} what its collectors have: ${dryRun ? "they would see" : "they see"} where it was collected even where iNaturalist hides that, and ${dryRun ? "could" : "may"} correct it.`,
    );
  }
  if (removed.length > 0) {
    out.push(
      `${names(removed)} ${dryRun ? "would no longer be" : removed.length === 1 ? "is no longer" : "are no longer"} among its collectors, so ${dryRun ? "they would no longer see" : "they no longer see"} where it was collected where iNaturalist hides that, nor correct it (whoever entered a sample may still edit it on the trap form until it prints).`,
    );
  }
  if (reprints > 0) {
    out.push(`${reprints} label${reprints === 1 ? "" : "s"} on paper print the old collectors: ${staff ? "ask for a reprint" : "ask staff for a reprint"} ${dryRun ? "once the change is saved" : "now the change is made"}.`);
  }
  return out;
}

/**
 * Whether a signed-in person who is not staff may change a sample's
 * collectors (beeline-phiy): when they are its first collector, or act for its
 * first collector through `person_delegate`. Gretchen holds a login and acts
 * for Robert, who has none: on Robert's sample she may make herself first, and
 * on her own she may make Robert first. A collector after the first, and
 * whoever acts for one, may not: giving credit away is safe, claiming it is
 * not. Staff are checked by the caller, and so is viewing as someone else.
 */
export async function mayChangeCollectors(conn: DuckDBConnection, sampleId: number, signedInPersonId: number): Promise<boolean> {
  return exists(
    conn,
    `SELECT 1 FROM sample_collector c
     WHERE c.sample_id = $1 AND c.position = 1
       AND (c.person_id = $2 OR EXISTS (SELECT 1 FROM person_delegate d WHERE d.person_id = $2 AND d.acts_for_id = c.person_id))`,
    [sampleId, signedInPersonId],
  );
}

/**
 * What a dry run reads of one sample before it can say what a change of collectors would do. `sqlCollectorReads` asks
 * the store for one sample at a time, as a save does; the samples upload's preview reads the same facts once for a
 * whole file (src/app/samples-upload-batch.ts) and hands them to the same decision. test/samples-upload-batch.test.ts
 * holds the two to the same answers.
 */
export interface CollectorReads {
  sampleRow(sampleId: number): Promise<SampleRow | undefined>;
  currentList(sampleId: number): Promise<MatchedCollector[]>;
  heldByUnprintedRun(sampleId: number): Promise<boolean>;
  observationTied(sampleId: number, sample: SampleRow, newFirst: number): Promise<boolean>;
  numberTaken(sampleId: number, sample: SampleRow, newFirst: number): Promise<boolean>;
  /** How many labels on paper print the old list. */
  reprints(sampleId: number): Promise<number>;
}

/** The reads one sample at a time, on `conn`: what a save and the API's dry run use. */
export function sqlCollectorReads(conn: DuckDBConnection): CollectorReads {
  return {
    sampleRow: (id) => sampleRow(conn, id),
    currentList: (id) => currentList(conn, id),
    heldByUnprintedRun: (id) => heldByUnprintedRun(conn, id),
    observationTied: (id, sample, newFirst) => observationTied(conn, id, sample, newFirst),
    numberTaken: (id, sample, newFirst) => numberTaken(conn, id, sample, newFirst),
    reprints: async (id) => Number((await rows<{ n: number }>(conn, `SELECT count(*)::INTEGER AS n FROM specimen_on_paper WHERE sample_id = $1`, [id]))[0]?.n ?? 0),
  };
}

/** What a dry run may be given instead of reading the store for each sample: the facts of many samples read at once, and the people read once. */
export interface DryRunReads {
  reads: CollectorReads;
  people?: readonly MatchedCollector[];
}

export async function setStaffCollectors(deps: CollectorsDeps, sampleId: number, input: CollectorsInput, dry?: DryRunReads): Promise<CollectorsResult> {
  // Read on the app's connection, write on the print connection: every
  // statement on the print connection is made behind the lock, so nothing
  // read there can land inside another writer's transaction.
  const conn = deps.conn ?? deps.printWriter;
  const writer = deps.printWriter ?? deps.conn;
  if (conn === undefined || writer === undefined) return { outcome: "unavailable" };
  // A dry run may be given facts read once for a file; a save always asks the store for this sample.
  const reads = input.dryRun && dry !== undefined ? dry.reads : sqlCollectorReads(conn);
  const sample = await reads.sampleRow(sampleId);
  if (sample === undefined) return { outcome: "not_found" };
  const before = await reads.currentList(sampleId);
  const given = input.collectors.map((n) => n.trim()).filter((n) => n !== "");
  // Before the shortcut below, which a sample with no collectors at all would otherwise take (CodeRabbit).
  if (given.length === 0) return { outcome: "invalid", problem: "At least one collector is needed." };
  // The list as it reads now is no change, and needs no name matched.
  if (given.length === before.length && given.every((n, i) => n === before[i]!.display_name)) {
    return { outcome: "unchanged", collectors: lines(before) };
  }
  const matched = await matchCollectors(conn, given, { staff: input.staff !== false, ...(input.dryRun && dry?.people !== undefined ? { people: dry.people } : {}) });
  if ("problem" in matched) return { outcome: "invalid", problem: matched.problem };
  const after = matched.collectors;
  if (sameIds(before, after)) return { outcome: "unchanged", collectors: lines(before) };

  const firstChanged = before.length === 0 || before[0]!.person_id !== after[0]!.person_id;
  if (firstChanged && (await reads.observationTied(sampleId, sample, after[0]!.person_id))) return { outcome: "observation_tied" };
  if (firstChanged && (await reads.numberTaken(sampleId, sample, after[0]!.person_id))) return { outcome: "number_taken" };
  if (await reads.heldByUnprintedRun(sampleId)) return { outcome: "in_print_run" };

  const recordedBy = after.map((c) => c.display_name).join(" | ");
  const reason = input.note.trim() !== "" ? input.note.trim() : "edited in Beeline";
  const reprints = await reads.reprints(sampleId);
  const answer = {
    collectors: lines(after),
    first_changed: firstChanged,
    reprint_needed: reprints,
    warnings: before.length === 0 ? [] : warningsFor(before, after, sample, reprints, input.dryRun, input.staff !== false),
    collectors_before: before.map((c) => c.person_id),
  };
  if (input.dryRun) return { outcome: "planned", ...answer };

  // The old records' events are worked out only for a save, which writes them: a dry run reads none of them.
  const events: CorrectionEvent[] = (await oldRecords(conn, sampleId)).map((r) => ({
    _id: r._id,
    field: "recordedBy",
    base_value: r.recordedBy ?? "",
    new_value: recordedBy,
    author: input.author,
    reason,
  }));

  return withPrintRunLock(async (): Promise<CollectorsResult> => {
    // Asked again under the lock: a run may have been prepared, or the trap
    // form may have saved, since the answer was worked out.
    if (await heldByUnprintedRun(writer, sampleId)) return { outcome: "in_print_run" };
    // The list must be what this request read and, where the staff member
    // was shown a preview, what that preview was worked out from.
    const current = await currentList(writer, sampleId);
    const expected = input.expectedBefore?.map((person_id) => ({ person_id, display_name: "" }));
    if (!sameIds(current, before) || (expected !== undefined && !sameIds(current, expected))) return { outcome: "changed" };
    // So were the number, the dates and the link the checks above read: the
    // trap form or the nightly's free link may have changed them (CodeRabbit).
    const now = await sampleRow(writer, sampleId);
    const same = (k: keyof SampleRow) => String(now?.[k] ?? "") === String(sample[k] ?? "");
    if (now === undefined || !(["sample_number", "date_start", "date_end", "inat_observation_id"] as const).every(same)) return { outcome: "changed" };
    // And whether an observation is tied now: one may have arrived while this waited.
    if (firstChanged && (await observationTied(writer, sampleId, now, after[0]!.person_id))) return { outcome: "observation_tied" };
    if (firstChanged && (await numberTaken(writer, sampleId, sample, after[0]!.person_id))) return { outcome: "number_taken" };
    // Durability before immediacy: if the file write fails, nothing applied.
    if (events.length > 0) await upsertCorrections(deps.correctionsPath, events);
    await writer.run("BEGIN TRANSACTION");
    try {
      await writer.run(`DELETE FROM sample_collector WHERE sample_id = $1`, [sampleId] as never);
      for (const [i, c] of after.entries()) {
        await writer.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES ($1, $2, $3)`, [sampleId, c.person_id, i + 1] as never);
      }
      await mirrorCorrectionsOn(writer, events);
      // One head, exactly (schema/116); the engine cannot say so itself.
      if (await exists(writer, `SELECT 1 FROM sample_primary_collector_invalid WHERE sample_id = $1`, [sampleId])) {
        throw new Error(`sample ${sampleId} would not have exactly one first collector`);
      }
      await writer.run("COMMIT");
    } catch (err) {
      await writer.run("ROLLBACK").catch(() => undefined);
      // The old records' events are in the file by now; nothing else is recorded anywhere.
      if (isWriteConflict(err)) return { outcome: events.length > 0 ? "not_applied" : "write_conflict" };
      throw err;
    }
    return { outcome: "saved", ...answer };
  });
}

/**
 * Whether nobody among these people can sign in to Beeline: none has an
 * iNaturalist account, and nobody with one acts for any of them
 * (`person_delegate`). The page says so before a change is saved, since a
 * sample whose collectors cannot sign in can be seen and corrected only by
 * staff.
 */
export async function nobodyCanSignIn(conn: DuckDBConnection, personIds: readonly number[]): Promise<boolean> {
  const ids = personIds.map((id) => Math.trunc(Number(id))).filter((id) => Number.isFinite(id));
  if (ids.length === 0) return true;
  return !(await exists(
    conn,
    `SELECT 1 FROM person p
     WHERE p.entity_id IN (${ids.join(", ")})
       AND (EXISTS (SELECT 1 FROM inat_account a WHERE a.person_id = p.entity_id)
            OR EXISTS (SELECT 1 FROM person_delegate d JOIN inat_account da ON da.person_id = d.person_id WHERE d.acts_for_id = p.entity_id))`,
    [],
  ));
}
