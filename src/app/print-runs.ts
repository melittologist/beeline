import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import type { Database, OutOfDateField, PrintQueueSampleStatus, PrintQueueStatus, PrintRunState, ReprintReason } from "../model.js";
import { sha256, type LabelRow, type LabelTexts } from "../label-pdf.js";
import { renderLabelsPdfOffThread } from "../label-pdf-worker.js";
import { REPRINT_BLOCKER, SAMPLE_QUEUE_BLOCKER, type ReprintBlocker, type SampleQueueBlocker } from "../print-run.js";
import { collectorsOf } from "./listings.js";

/**
 * The print-run screens' reads (beeline-1kb.2, beeline-1kb.4). Writes —
 * the freeze and the transitions — are src/print-run.ts, on the app's
 * dedicated print connection; everything here is a query the page draws.
 */

export interface RunListRow {
  print_run_id: number;
  state: PrintRunState;
  /** The run's scope as people abbreviate it (program_abbreviation), or null for the program's run. */
  atlas_abbreviation: string | null;
  prepared_by: string;
  prepared_at: Date;
  approved_at: Date | null;
  printed_at: Date | null;
  mailed_at: Date | null;
  canceled_at: Date | null;
  label_count: number;
  sample_count: number;
  collector_count: number;
  sheet_count: number;
  /** Of label_count, how many are reprints (gh-218). */
  reprint_count: number;
  /** Whose print queue the run printed, when it is one person's (print_run_person); null for the program's run and an atlas's. */
  for_person: string | null;
  /**
   * A run for one person that was marked printed and mailed at one moment,
   * because every label went to the person who printed it: nothing was
   * posted, so the page says the printer kept it.
   */
  kept_by_printer: boolean;
}

export async function listRuns(db: Kysely<Database>): Promise<RunListRow[]> {
  const rows = await db
    .selectFrom("print_run as r")
    .innerJoin("print_run_state as s", "s.print_run_id", "r.entity_id")
    .innerJoin("person as p", "p.entity_id", "r.prepared_by")
    .leftJoin("program as a", "a.entity_id", "r.atlas_id")
    .leftJoin("program_abbreviation as ab", "ab.program_id", "a.entity_id")
    .leftJoin("print_run_person as rpp", "rpp.print_run_id", "r.entity_id")
    .leftJoin("print_run_kept_by_printer as kbp", "kbp.print_run_id", "r.entity_id")
    .leftJoin("person as qp", "qp.entity_id", "rpp.person_id")
    .select([
      "r.entity_id as print_run_id",
      "s.state",
      sql<string | null>`coalesce(ab.abbreviation, a.code)`.as("atlas_abbreviation"),
      "qp.display_name as for_person",
      sql<boolean>`(kbp.person_id IS NOT NULL)`.as("kept_by_printer"),
      "p.display_name as prepared_by",
      "r.prepared_at",
      "r.approved_at",
      "r.printed_at",
      "r.mailed_at",
      "r.canceled_at",
      "s.label_count",
      "s.sample_count",
      "s.collector_count",
      "s.sheet_count",
      "s.reprint_count",
    ])
    .orderBy("r.prepared_at", "desc")
    .orderBy("r.entity_id", "desc")
    .execute();
  return rows.map((r) => ({ ...r, print_run_id: Number(r.print_run_id), kept_by_printer: Boolean(r.kept_by_printer) })) as RunListRow[];
}

/** What a Prepare would take, per scope, so the printer sees the size before committing. */
export interface ScopeOption {
  atlas_id: number;
  code: string;
  /** As people abbreviate it (program_abbreviation): what the hint lists. */
  abbreviation: string;
  name: string;
  /** Prints its own labels: the unscoped run leaves it alone, and only such an atlas can be a run's scope. */
  own: boolean;
  samples: number;
  labels: number;
  /** Reprints a run would take, beside the new labels. */
  reprints: number;
}

export interface ScopeCounts {
  program: { samples: number; labels: number; reprints: number };
  atlases: ScopeOption[];
  /**
   * Released samples with labels still to print that wait for the nightly's
   * county stamp to work out their county and state (sample_awaiting_place,
   * schema/150), whatever their scope. If the nightly's areas step cannot run
   * (the gazetteer is missing or out of date), these wait for ever, and this
   * count is where that shows.
   */
  awaiting_place: number;
  /**
   * Samples a run would take, new labels or reprints, whose elevation is
   * empty or was read at another point, and that deserve one
   * (sample_elevation_pending, schema/170; beeline-trl9). Preparing a run
   * reads these again and leaves out those it cannot read, so this is the
   * most a run can leave out for it.
   */
  stale_elevation: number;
  /**
   * What a run of the signed-in person's queue would work on: their queued
   * reprints that can print and their queued samples with labels that can
   * (my_queue_samples of the total).
   */
  my_queue: number;
  my_queue_samples: number;
}

/**
 * The pending samples, read once for a page (beeline-amdt.2, beeline-h35m):
 * pending_print_sample is the other dear view, and the page's counts, the
 * queued samples' statuses and everyone's queues all need to know which
 * samples can print and whose queue each is in. Each takes this as an optional
 * argument, as it takes the printable reprints. print_scope_sample's rule is
 * restated in scopeCounts from these rows (a pending sample in no person's
 * queue under an atlas that does not print its own labels); test/print-
 * queue-samples.test.ts holds the two equal.
 */
export interface PendingSamples {
  rows: Array<{ sample_id: number; pending_count: number; atlas_id: number | null; queue_person_id: number | null }>;
  ids: Set<number>;
}

export async function readPendingSamples(db: Kysely<Database>): Promise<PendingSamples> {
  const found = (
    await sql<{ sample_id: number; pending_count: number; atlas_id: number | null; queue_person_id: number | null }>`
      SELECT p.sample_id, p.pending_count, sa.atlas_id, qp.person_id AS queue_person_id
      FROM pending_print_sample p
      LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
      LEFT JOIN sample_queue_person qp ON qp.sample_id = p.sample_id`.execute(db)
  ).rows.map((r) => ({
    sample_id: Number(r.sample_id),
    pending_count: Number(r.pending_count),
    atlas_id: r.atlas_id === null ? null : Number(r.atlas_id),
    queue_person_id: r.queue_person_id === null ? null : Number(r.queue_person_id),
  }));
  return { rows: found, ids: new Set(found.map((r) => r.sample_id)) };
}

/**
 * The printable reprints, read once for a page (beeline-amdt.2, beeline-h35m):
 * printable_reprint is the dear view, about 190 ms on the store of 2026-12-16,
 * and the page's counts, the queue list, everyone's queues and the waiting
 * list all need to know which reprints can print. Each takes this as an
 * optional argument, so the route reads it once and passes it on, and a caller
 * with no other read reads it itself.
 */
export interface PrintableReprints {
  rows: Array<{ reprint_request_id: number; specimen_id: number; sample_id: number; atlas_id: number | null }>;
  ids: Set<number>;
}

export async function readPrintableReprints(db: Kysely<Database>): Promise<PrintableReprints> {
  const found = (
    await sql<{ reprint_request_id: number; specimen_id: number; sample_id: number; atlas_id: number | null }>`
      SELECT p.reprint_request_id, p.specimen_id, p.sample_id, sa.atlas_id
      FROM printable_reprint p
      LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id`.execute(db)
  ).rows.map((r) => ({
    reprint_request_id: Number(r.reprint_request_id),
    specimen_id: Number(r.specimen_id),
    sample_id: Number(r.sample_id),
    atlas_id: r.atlas_id === null ? null : Number(r.atlas_id),
  }));
  return { rows: found, ids: new Set(found.map((r) => r.reprint_request_id)) };
}

export async function scopeCounts(
  db: Kysely<Database>,
  personId: number | null = null,
  printable?: PrintableReprints,
  pending?: PendingSamples,
): Promise<ScopeCounts> {
  // The expensive part is the chain of views under print_scope_sample and
  // print_scope_reprint (pending_print_sample, printable_reprint, and the
  // findings of every sample under them): about 200 ms and 140 ms on the
  // store of 2026-11-22. So each is read once, as one row per pending sample
  // or reprint with its atlas, and every count on the screen is added up from
  // those rows. The program's counts are those views' rows as they come, the
  // freeze's own definition (schema/155), and no part of what is pending or
  // printable is written again here (beeline-amdt.2).
  const pendingNow = pending ?? (await readPendingSamples(db));
  // print_scope_reprint and the own-atlas reprints are filters of printable_reprint
  // (schema/155: its rows in atlases that do not print their own labels, minus
  // those in a person's queue), so they are taken from the one read of it.
  const printableNow = printable ?? (await readPrintableReprints(db));
  const queuedBy = new Map(
    (await sql<{ reprint_request_id: number; person_id: number }>`SELECT reprint_request_id, person_id FROM reprint_queue_person`.execute(db)).rows.map(
      (r) => [Number(r.reprint_request_id), Number(r.person_id)] as const,
    ),
  );
  const atlasRows = (
    await sql<Omit<ScopeOption, "samples" | "labels" | "reprints">>`
      SELECT a.entity_id AS atlas_id, a.code, coalesce(ab.abbreviation, a.code) AS abbreviation, a.name,
             (ap.atlas_id IS NOT NULL) AS own
      FROM program a
      JOIN (SELECT DISTINCT atlas_id FROM atlas_region WHERE atlas_id IS NOT NULL) reg ON reg.atlas_id = a.entity_id
      LEFT JOIN atlas_printing ap ON ap.atlas_id = a.entity_id
      LEFT JOIN program_abbreviation ab ON ab.program_id = a.entity_id
      ORDER BY a.entity_id`.execute(db)
  ).rows;
  // An atlas that prints its own labels is outside the two views above: they
  // are the program's run. Its pending samples and reprints are read from the
  // views they come from, and only when such an atlas exists (none does on
  // production today), so the usual case pays for nothing it does not use.
  const ownIds = (await sql<{ atlas_id: number }>`SELECT atlas_id FROM atlas_printing`.execute(db)).rows.map((r) =>
    Number(r.atlas_id),
  );
  const ownSet = new Set(ownIds);
  const scopeReprints = printableNow.rows.filter(
    (r) => !queuedBy.has(r.reprint_request_id) && (r.atlas_id === null || !ownSet.has(r.atlas_id)),
  );
  // The program's samples are print_scope_sample's rows (schema/155) and an own atlas's are
  // pending_print_sample's rows under it, each without the samples in a person's queue.
  const scopeSamples = pendingNow.rows.filter((r) => r.queue_person_id === null && (r.atlas_id === null || !ownSet.has(r.atlas_id)));
  const ownSamples = pendingNow.rows.filter(
    (r): r is typeof r & { atlas_id: number } => r.queue_person_id === null && r.atlas_id !== null && ownSet.has(r.atlas_id),
  );
  const ownReprints = printableNow.rows.filter(
    (r): r is typeof r & { atlas_id: number } => r.atlas_id !== null && ownSet.has(r.atlas_id) && !queuedBy.has(r.reprint_request_id),
  );
  // Only those with labels still to print once placed, counted as pending_print_sample
  // counts them, an open request for additional specimens included (sample_awaiting_place_pending).
  const awaiting = await sql<{ n: number }>`
    SELECT CAST(count(*) AS INTEGER) AS n FROM sample_awaiting_place_pending`.execute(db);
  // The samples awaiting an elevation are few and usually none, since the
  // nightly reads them (5 ms on the store of 2026-11-21). Of them, those a run
  // would take are the ones among the samples and reprints read above.
  const wanting = (await sql<{ sample_id: number }>`SELECT sample_id FROM sample_elevation_pending`.execute(db)).rows.map(
    (r) => Number(r.sample_id),
  );
  const mySamples = personId === null ? [] : pendingNow.rows.filter((r) => r.queue_person_id === personId);
  const taken = new Set([...scopeSamples, ...scopeReprints, ...ownSamples, ...ownReprints, ...mySamples].map((r) => Number(r.sample_id)));
  const staleElevation = wanting.filter((id) => taken.has(id)).length;

  // What a run of the person's own queue would work on: their queued reprints a
  // run can print. Those whose sample waits for its elevation are counted too:
  // preparing the run reads that elevation first (samplesNeedingElevation) and
  // then takes them, so the button has to show for them.
  const myReprints =
    personId === null
      ? 0
      : new Set(printableNow.rows.filter((r) => queuedBy.get(r.reprint_request_id) === personId).map((r) => r.specimen_id)).size;
  const mine = myReprints + mySamples.length;

  const labelsOf = (rows: Array<{ pending_count: number }>) => rows.reduce((n, r) => n + Number(r.pending_count), 0);
  const distinctSpecimens = (rows: Array<{ specimen_id: number }>) => new Set(rows.map((r) => Number(r.specimen_id))).size;
  return {
    awaiting_place: Number(awaiting.rows[0]?.n ?? 0),
    stale_elevation: staleElevation,
    my_queue: mine,
    my_queue_samples: mySamples.length,
    program: {
      samples: scopeSamples.length,
      labels: labelsOf(scopeSamples),
      // A specimen asked for twice prints once, so reprints are counted by specimen.
      reprints: distinctSpecimens(scopeReprints),
    },
    atlases: atlasRows.map((a) => {
      const id = Number(a.atlas_id);
      const own = Boolean(a.own);
      const samples = (own ? ownSamples : scopeSamples).filter((r) => Number(r.atlas_id) === id);
      const reprints = (own ? ownReprints : scopeReprints).filter((r) => Number(r.atlas_id) === id);
      return { ...a, atlas_id: id, own, samples: samples.length, labels: labelsOf(samples), reprints: distinctSpecimens(reprints) };
    }),
  };
}

export interface RunDetail extends RunListRow {
  atlas_name: string | null;
  note: string | null;
  pdf_sha256: string | null;
  /** Samples in this run with labels in another live run too: split across mailings. */
  split_samples: number;
  /**
   * A run for one person whose every label goes to that person, so no
   * addresses are needed and nothing is mailed (runKeptByPrinter).
   */
  all_to_printer: boolean;
  /** Labels the proofer should look at. */
  warned: number;
  /**
   * Samples in this unprinted run that staff have since held back
   * (beeline-plu), for the printer to decide on. Empty once it prints.
   */
  held: HeldInRun[];
  /**
   * Samples in this unprinted run that have changed since it was prepared,
   * whose labels still show the values from then (beeline-fq3j), for the
   * printer to decide on. Empty once it prints.
   */
  outOfDate: OutOfDateSample[];
}

export interface OutOfDateSample {
  sample_id: number;
  sample_number: string;
  collector: string;
  /** How many of this sample's labels in the run are affected. */
  labels: number;
  changes: Array<{ field: OutOfDateField; on_label: string | null; now: string | null }>;
}

/**
 * Every sample in the run whose labels no longer match it, one entry per
 * sample with each changed field once: a sample's labels were all made from
 * the same values, so the fields repeat down its labels.
 */
async function loadOutOfDate(db: Kysely<Database>, printRunId: number): Promise<OutOfDateSample[]> {
  const rows = (
    await sql<{
      sample_id: number;
      sample_number: string;
      collector: string;
      field: OutOfDateField;
      on_label: string | null;
      now: string | null;
      labels: number;
    }>`
      SELECT o.sample_id, s.sample_number, p.display_name AS collector, o.field, o.on_label, o.now,
             CAST(count(DISTINCT o.specimen_id) AS INTEGER) AS labels
      FROM printed_label_out_of_date o
      JOIN sample s ON s.entity_id = o.sample_id
      LEFT JOIN sample_location loc ON loc.sample_id = o.sample_id
      JOIN sample_primary_collector pc ON pc.sample_id = o.sample_id
      JOIN person p ON p.entity_id = pc.person_id
      WHERE o.print_run_id = ${printRunId}
        -- A label printed with no elevation because the point is too vague for
        -- one (elevation_derivation_limit) is not out of date for having none.
        AND NOT (o.field = 'elevation' AND o.on_label IS NULL
                 AND coalesce(loc.coordinate_uncertainty_m > (SELECT coordinate_uncertainty_m FROM elevation_derivation_limit), false))
      GROUP BY o.sample_id, s.sample_number, p.display_name, o.field, o.on_label, o.now
      ORDER BY p.display_name, s.sample_number, o.sample_id, o.field`.execute(db)
  ).rows;
  const bySample = new Map<number, OutOfDateSample>();
  for (const r of rows) {
    const id = Number(r.sample_id);
    let entry = bySample.get(id);
    if (entry === undefined) {
      entry = { sample_id: id, sample_number: r.sample_number, collector: r.collector, labels: 0, changes: [] };
      bySample.set(id, entry);
    }
    entry.labels = Math.max(entry.labels, Number(r.labels));
    entry.changes.push({ field: r.field, on_label: r.on_label, now: r.now });
  }
  return [...bySample.values()];
}

export interface HeldInRun {
  sample_id: number;
  sample_number: string;
  /** Whose numbering it is: a run covers many collectors. */
  collector: string;
  reason: string;
}

export async function loadRun(db: Kysely<Database>, printRunId: number): Promise<RunDetail | null> {
  if (!Number.isSafeInteger(printRunId) || printRunId <= 0) return null;
  const row = await db
    .selectFrom("print_run as r")
    .innerJoin("print_run_state as s", "s.print_run_id", "r.entity_id")
    .innerJoin("person as p", "p.entity_id", "r.prepared_by")
    .leftJoin("program as a", "a.entity_id", "r.atlas_id")
    .leftJoin("program_abbreviation as ab", "ab.program_id", "a.entity_id")
    .leftJoin("print_run_person as rpp", "rpp.print_run_id", "r.entity_id")
    .leftJoin("print_run_kept_by_printer as kbp", "kbp.print_run_id", "r.entity_id")
    .leftJoin("person as qp", "qp.entity_id", "rpp.person_id")
    .where("r.entity_id", "=", printRunId)
    .select([
      "r.entity_id as print_run_id",
      "s.state",
      sql<string | null>`coalesce(ab.abbreviation, a.code)`.as("atlas_abbreviation"),
      "qp.display_name as for_person",
      sql<boolean>`(kbp.person_id IS NOT NULL)`.as("kept_by_printer"),
      "a.name as atlas_name",
      "p.display_name as prepared_by",
      "r.prepared_at",
      "r.approved_at",
      "r.printed_at",
      "r.mailed_at",
      "r.canceled_at",
      "r.note",
      "r.pdf_sha256",
      "s.label_count",
      "s.sample_count",
      "s.collector_count",
      "s.sheet_count",
      "s.reprint_count",
      sql<number>`(SELECT count(*) FROM printed_label pl WHERE pl.print_run_id = r.entity_id AND pl.warnings IS NOT NULL)`.as(
        "warned",
      ),
      // First prints only, on both sides: a reprint goes out in an envelope
      // of its own by nature, and counting it named every reprinted sample
      // as split between two mailings (gh-218).
      sql<number>`(
        SELECT count(DISTINCT sp.sample_id)
        FROM printed_label pl
        JOIN specimen sp ON sp.entity_id = pl.specimen_id
        WHERE pl.print_run_id = r.entity_id
          AND NOT EXISTS (SELECT 1 FROM printed_label_reprint rp
                          WHERE rp.print_run_id = pl.print_run_id AND rp.specimen_id = pl.specimen_id)
          AND EXISTS (
            SELECT 1 FROM printed_label other
            JOIN specimen osp ON osp.entity_id = other.specimen_id
            JOIN print_run orun ON orun.entity_id = other.print_run_id
            WHERE osp.sample_id = sp.sample_id
              AND other.print_run_id <> r.entity_id
              AND orun.canceled_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM printed_label_reprint orp
                              WHERE orp.print_run_id = other.print_run_id AND orp.specimen_id = other.specimen_id)))`.as(
        "split_samples",
      ),
    ])
    .executeTakeFirst();
  if (row === undefined) return null;
  // A hold placed after the freeze does not change the run: it is named
  // here and the printer decides whether to cancel and prepare again, which
  // leaves the held sample out (Peter, 2026-10-25). Every sample is named
  // but one from a settled season that staff have not released for printing
  // (settled_unreleased_sample): its labels print with the run regardless. It
  // used to be every sample of the current season, which left out a hold on
  // last season's samples in January and February, when that season is still
  // active.
  const held =
    row.state === "prepared" || row.state === "approved"
      ? (
          await sql<HeldInRun>`
            SELECT DISTINCT s.entity_id AS sample_id, s.sample_number, p.display_name AS collector, h.reason
            FROM printed_label pl
            JOIN specimen sp ON sp.entity_id = pl.specimen_id
            JOIN sample s ON s.entity_id = sp.sample_id
            JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id
            JOIN person p ON p.entity_id = pc.person_id
            JOIN sample_hold h ON h.sample_id = s.entity_id
            WHERE pl.print_run_id = ${printRunId}
              AND NOT EXISTS (SELECT 1 FROM settled_unreleased_sample u WHERE u.sample_id = s.entity_id)
            ORDER BY s.sample_number, s.entity_id`.execute(db)
        ).rows.map((h) => ({ ...h, sample_id: Number(h.sample_id) }))
      : [];
  const outOfDate = row.state === "prepared" || row.state === "approved" ? await loadOutOfDate(db, printRunId) : [];
  const [allToPrinter] = (
    await sql<{ n: number }>`SELECT CAST(count(*) AS INTEGER) AS n FROM print_run_all_to_person a
      -- A run another admin printed still has to reach the person it is for, so it needs its addresses.
      WHERE a.print_run_id = ${printRunId}
        AND NOT EXISTS (SELECT 1 FROM print_run r WHERE r.entity_id = a.print_run_id AND r.printed_by IS NOT NULL AND r.printed_by <> a.person_id)`.execute(db)
  ).rows;
  const kept = Number(allToPrinter?.n ?? 0) > 0;
  return {
    ...row,
    kept_by_printer: Boolean(row.kept_by_printer),
    all_to_printer: kept,
    print_run_id: Number(row.print_run_id),
    warned: Number(row.warned),
    split_samples: Number(row.split_samples),
    held,
    outOfDate,
  } as RunDetail;
}

export interface RunLabelRow extends LabelRow {
  specimen_id: number;
  sample_id: number;
  sample_number: string;
  warnings: string | null;
  /** A second print under a number minted before (gh-218); the reprints follow the new labels. */
  reprint: boolean;
  /** Who the label goes to, when that is someone other than the sample's collector (printed_label_recipient); null otherwise. */
  sent_to: string | null;
}

/** The run's labels in sheet order — the proofing surface, and the renderer's input. */
export async function runLabels(db: Kysely<Database>, printRunId: number): Promise<RunLabelRow[]> {
  const rows = await db
    .selectFrom("printed_label as pl")
    .innerJoin("specimen as sp", "sp.entity_id", "pl.specimen_id")
    .innerJoin("sample as s", "s.entity_id", "sp.sample_id")
    .leftJoin("printed_label_reprint as rp", (join) =>
      join.onRef("rp.print_run_id", "=", "pl.print_run_id").onRef("rp.specimen_id", "=", "pl.specimen_id"),
    )
    .leftJoin("printed_label_recipient as lr", (join) =>
      join.onRef("lr.print_run_id", "=", "pl.print_run_id").onRef("lr.specimen_id", "=", "pl.specimen_id"),
    )
    .leftJoin("person as rcp", "rcp.entity_id", "lr.recipient_person_id")
    .where("pl.print_run_id", "=", printRunId)
    .select([
      "pl.specimen_id",
      "sp.sample_id",
      "s.sample_number",
      "pl.sheet",
      "pl.cell",
      "pl.location_text",
      "pl.coordinates_text",
      "pl.date_text",
      "pl.collector_text",
      "pl.method_text",
      "pl.number_text",
      "pl.warnings",
      sql<boolean>`rp.specimen_id IS NOT NULL`.as("reprint"),
      "rcp.display_name as sent_to",
    ])
    .orderBy("pl.sheet")
    .orderBy("pl.cell")
    .execute();
  return rows.map((r) => ({
    ...r,
    specimen_id: Number(r.specimen_id),
    sample_id: Number(r.sample_id),
    sheet: Number(r.sheet),
    cell: Number(r.cell),
    reprint: Boolean(r.reprint),
    sent_to: r.sent_to ?? null,
  }));
}

export const runPdfPath = (dir: string, printRunId: number) => join(dir, `run-${printRunId}.pdf`);

/**
 * The run's sheets, rendered once and kept: the first render is written
 * beside the other app-written data and its hash recorded on the run, and
 * later requests read the file — but only a file the run vouches for. The
 * cached bytes are served when they hash to the run's recorded pdf_sha256
 * and not otherwise: a file with no recorded hash is one whose write
 * succeeded and whose UPDATE did not, and on the sandbox a reseed restarts
 * the ids while data/print-runs survives, so `run-18.pdf` can be some other
 * run 18's labels (CodeRabbit, #76). Anything unvouched is re-rendered from
 * the snapshot, which is byte-identical by construction (src/label-pdf.ts).
 * If a re-render ever disagrees with a hash already recorded, the renderer
 * has changed under a run that may already be on paper: the fresh sheets
 * are served, the recorded hash is left as the record of what was first
 * rendered, and the disagreement is logged rather than hidden.
 */
export function runPdf(
  db: Kysely<Database>,
  printRunId: number,
  preparedAt: Date,
  recorded: string | null,
  dir: string,
): Promise<{ bytes: Uint8Array; sha256: string; cached: boolean }> {
  // Two people opening the same unrendered run at once would otherwise start
  // two workers on identical input and write the file twice. The entry is
  // dropped when the render settles, so this coalesces concurrent requests
  // and caches nothing: the file and its recorded hash are the cache.
  const inFlight = renderingRuns.get(printRunId);
  if (inFlight !== undefined) return inFlight;
  const render = runPdfUncoalesced(db, printRunId, preparedAt, recorded, dir).finally(() =>
    renderingRuns.delete(printRunId),
  );
  renderingRuns.set(printRunId, render);
  return render;
}

const renderingRuns = new Map<number, Promise<{ bytes: Uint8Array; sha256: string; cached: boolean }>>();

async function runPdfUncoalesced(
  db: Kysely<Database>,
  printRunId: number,
  preparedAt: Date,
  recorded: string | null,
  dir: string,
): Promise<{ bytes: Uint8Array; sha256: string; cached: boolean }> {
  const path = runPdfPath(dir, printRunId);
  if (recorded !== null) {
    try {
      const bytes = await readFile(path);
      if (sha256(bytes) === recorded) return { bytes, sha256: recorded, cached: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const rows = await runLabels(db, printRunId);
  const bytes = await renderLabelsPdfOffThread(rows, { preparedAt });
  const digest = sha256(bytes);
  if (recorded !== null && digest !== recorded) {
    console.warn(`print run ${printRunId}: re-rendered sheets hash ${digest}, recorded ${recorded}`);
  }
  await mkdir(dir, { recursive: true });
  await writeFile(path, bytes);
  // Unindexed, so the UPDATE is allowed on a row the labels reference. Only
  // ever set once: the hash is of the first render.
  await db
    .updateTable("print_run")
    .set({ pdf_sha256: digest })
    .where("entity_id", "=", printRunId)
    .where("pdf_sha256", "is", null)
    .execute();
  return { bytes, sha256: digest, cached: false };
}

/** A specimen's labels across runs, for the specimen page and the proofing lookup. */
export interface SpecimenLabelRow {
  print_run_id: number;
  /** The number as it printed, or would have: a canceled run's is burned, and this is the only place it survives (beeline-1kb.21). */
  number_text: string;
  state: PrintRunState;
  sheet: number;
  cell: number;
  prepared_at: Date;
  printed_at: Date | null;
  mailed_at: Date | null;
  canceled_at: Date | null;
  /** The run finished at printing because its printer kept every label: mailed_at is then the printing time and nothing was posted. */
  kept_by_printer: boolean;
  /** The run's scope, for its name: an atlas as people abbreviate it, or null for the program's run. */
  atlas_abbreviation: string | null;
  /** A reprint, with the request it answered where one can be found (gh-218). */
  reprint: boolean;
  request: ReprintRequestRow | null;
  /** Who the label went to, when that is someone other than the sample's collector (printed_label_recipient); null otherwise. */
  recipient: string | null;
  /** The six strings as frozen on the label, which a canceled run keeps too (schema/035). Null on a row with no printed_label, which no run produces today. */
  texts: LabelTexts | null;
}

/** Who asked for a label again, and why: the reason and note are both optional. */
export interface ReprintRequestRow {
  /** The request's id: a label that answered it carries the same id (printed_label.reprint_request_id). */
  reprint_request_id: number;
  requested_by: string;
  /** Who the reprint goes to, when that is someone other than the sample's collector; null when it goes to the collector. */
  send_to: string | null;
  requested_at: Date;
  reason: ReprintReason | null;
  note: string | null;
}

export async function specimenLabels(db: Kysely<Database>, specimenId: number): Promise<SpecimenLabelRow[]> {
  const rows = await db
    .selectFrom("specimen_label as l")
    .innerJoin("print_run as r", "r.entity_id", "l.print_run_id")
    .leftJoin("program as a", "a.entity_id", "r.atlas_id")
    .leftJoin("program_abbreviation as ab", "ab.program_id", "a.entity_id")
    .leftJoin("printed_label as pl", (join) =>
      join.onRef("pl.print_run_id", "=", "l.print_run_id").onRef("pl.specimen_id", "=", "l.specimen_id"),
    )
    .leftJoin("printed_label_recipient as lr", (join) =>
      join.onRef("lr.print_run_id", "=", "l.print_run_id").onRef("lr.specimen_id", "=", "l.specimen_id"),
    )
    .leftJoin("person as rcp", "rcp.entity_id", "lr.recipient_person_id")
    .where("l.specimen_id", "=", specimenId)
    .select([
      "l.print_run_id",
      "l.number_text",
      "l.state",
      "l.sheet",
      "l.cell",
      "l.prepared_at",
      "l.printed_at",
      "l.mailed_at",
      "l.canceled_at",
      "l.kept_by_printer",
      sql<string | null>`coalesce(ab.abbreviation, a.code)`.as("atlas_abbreviation"),
      "l.reprint",
      "pl.reprint_request_id as answered_request_id",
      "rcp.display_name as recipient",
      "pl.location_text",
      "pl.coordinates_text",
      "pl.date_text",
      "pl.collector_text",
      "pl.method_text",
      "pl.number_text as printed_number_text",
    ])
    .orderBy("l.prepared_at", "desc")
    .orderBy("l.print_run_id", "desc")
    .execute();
  const requests = rows.some((r) => r.reprint) ? await reprintRequests(db, specimenId, false) : [];
  return rows.map(({ answered_request_id, location_text, coordinates_text, date_text, collector_text, method_text, printed_number_text, ...r }) => {
    // A label records the request it answered, which is the one to show. A
    // label printed before it did is matched as it always was: the request
    // is the latest not withdrawn before the run was prepared, pending_reprint's
    // rule read the other way round. That request's recipient is not shown,
    // since such a label went to the collector.
    const byId = answered_request_id === null ? undefined : requests.find((q) => q.reprint_request_id === Number(answered_request_id));
    const byTime = requests.find((q) => q.requested_at.getTime() <= new Date(r.prepared_at).getTime());
    const request = !r.reprint ? null : byId !== undefined ? byId : answered_request_id === null && byTime !== undefined ? { ...byTime, send_to: null } : null;
    return {
      ...r,
      print_run_id: Number(r.print_run_id),
      sheet: Number(r.sheet),
      cell: Number(r.cell),
      reprint: Boolean(r.reprint),
      kept_by_printer: Boolean(r.kept_by_printer),
      request,
      recipient: r.recipient ?? null,
      texts:
        location_text === null || location_text === undefined
          ? null
          : {
              location_text,
              coordinates_text: coordinates_text ?? "",
              date_text: date_text ?? "",
              collector_text: collector_text ?? "",
              method_text: method_text ?? "",
              number_text: printed_number_text ?? r.number_text,
            },
    };
  });
}

/** A specimen's requests not withdrawn, newest first; with `pendingOnly`, the one no run has taken yet. */
async function reprintRequests(
  db: Kysely<Database>,
  specimenId: number,
  pendingOnly: boolean,
): Promise<ReprintRequestRow[]> {
  const from = pendingOnly
    ? sql`(SELECT reprint_request_id AS entity_id, specimen_id, requested_by, requested_at, reason, note, send_to_person_id FROM pending_reprint) q`
    : sql`(SELECT * FROM reprint_request WHERE withdrawn_at IS NULL) q`;
  // The recipient is named only when it is someone other than the sample's
  // primary collector, as printed_label_recipient has it for a stored label.
  const result = await sql<ReprintRequestRow>`
    SELECT q.entity_id AS reprint_request_id, p.display_name AS requested_by, q.requested_at, q.reason, q.note,
           CASE WHEN NOT EXISTS (SELECT 1 FROM sample_primary_collector pc WHERE pc.sample_id = sp.sample_id AND pc.person_id = q.send_to_person_id) THEN rcp.display_name END AS send_to
    FROM ${from}
    JOIN person p ON p.entity_id = q.requested_by
    JOIN specimen sp ON sp.entity_id = q.specimen_id
    LEFT JOIN person rcp ON rcp.entity_id = q.send_to_person_id
    WHERE q.specimen_id = ${specimenId}
    ORDER BY q.requested_at DESC, q.entity_id DESC`.execute(db);
  return result.rows.map((r) => ({ ...r, reprint_request_id: Number(r.reprint_request_id), requested_at: new Date(r.requested_at) }));
}

/**
 * The reprint side of a specimen's page (gh-218): a request no run has taken
 * yet, whether a flag is holding it back from the next run, and whether a
 * new one can be made — the same three tests requestReprint makes, so the
 * form is offered exactly where pressing it would work.
 */
export interface SpecimenReprint {
  pending: (ReprintRequestRow & { waiting: boolean }) | null;
  /** Why a new request cannot be made, or null when it can (REPRINT_BLOCKER). */
  blocker: ReprintBlocker | null;
  /**
   * Whether the sample's season has settled (settled_sample): the form then
   * offers the admin who marks the reprint as its first choice, since the
   * bees have already been turned in; otherwise the collector.
   */
  settled: boolean;
  /**
   * The person whose print queue the waiting request is in (beeline-h35m), or
   * null when it waits in the program's run; `mine` is whether that is the
   * viewer. Null whenever nothing is waiting.
   */
  queue: { name: string; mine: boolean } | null;
}

/** Everyone a reprint can be sent to, by the name the form's box takes, as the unclaimed screen's person box does. */
export async function reprintRecipientNames(db: Kysely<Database>): Promise<string[]> {
  const found = await sql<{ display_name: string }>`SELECT DISTINCT display_name FROM person ORDER BY display_name`.execute(db);
  return found.rows.map((r) => r.display_name);
}

export async function specimenReprint(db: Kysely<Database>, specimenId: number, viewerId: number): Promise<SpecimenReprint> {
  const [pending] = await reprintRequests(db, specimenId, true);
  const queued = pending === undefined ? null : await specimenQueuePerson(db, specimenId);
  const facts = await sql<{ blocker: ReprintBlocker | null; printable: boolean; settled: boolean }>`
    SELECT ${sql.raw(REPRINT_BLOCKER)} AS blocker,
           EXISTS (SELECT 1 FROM printable_reprint p WHERE p.specimen_id = sp.entity_id) AS printable,
           EXISTS (SELECT 1 FROM settled_sample ss WHERE ss.sample_id = sp.sample_id) AS settled
    FROM specimen sp WHERE sp.entity_id = ${specimenId}`.execute(db);
  const f = facts.rows[0];
  return {
    pending: pending === undefined ? null : { ...pending, waiting: !f?.printable },
    blocker: f?.blocker ?? null,
    settled: Boolean(f?.settled),
    queue: queued === null ? null : { name: queued.name, mine: queued.person_id === viewerId },
  };
}

/** A ticked specimen as the reprint decision page lists it. */
export interface ReprintCandidate {
  specimen_id: number;
  field_number: string | null;
  /** The collector line as a listing shows it (labelName for each, in recordedBy order). */
  collectors: string[];
  /** Why it cannot be marked now (REPRINT_BLOCKER), or null. */
  blocker: ReprintBlocker | null;
  /** Whether its sample's season has settled (settled_sample). */
  settled: boolean;
  /** Its sample's season: the calendar year of the sample's first day (sample_season). */
  season: number;
}

/**
 * The specimens ticked for reprint, sorted into where the label goes by
 * default: those of an active season go to their collectors, those of a
 * settled season to the admin who marks them (the rule `requestReprint`
 * applies to `by_season`), and those that cannot be marked are set apart.
 * Nothing is stored: the page carries the ids and asks this again.
 */
export async function reprintCandidates(
  db: Kysely<Database>,
  specimenIds: readonly number[],
): Promise<{ active: ReprintCandidate[]; settled: ReprintCandidate[]; blocked: ReprintCandidate[] }> {
  const csv = specimenIds.join(",");
  const found = await sql<{ specimen_id: number; sample_id: number; field_number: string | null; blocker: ReprintBlocker | null; settled: boolean; season: number }>`
    SELECT sp.entity_id AS specimen_id, sp.sample_id, sp.field_number, ${sql.raw(REPRINT_BLOCKER)} AS blocker,
           EXISTS (SELECT 1 FROM settled_sample ss WHERE ss.sample_id = sp.sample_id) AS settled,
           (SELECT ssn.season FROM sample_season ssn WHERE ssn.sample_id = sp.sample_id) AS season
    FROM specimen sp
    WHERE CAST(sp.entity_id AS TEXT) IN (SELECT unnest(string_split(${csv}, ',')))
    ORDER BY sp.field_number NULLS LAST, sp.entity_id`.execute(db);
  const collectors = await collectorsOf(db, found.rows.map((r) => Number(r.sample_id)));
  const all = found.rows.map((r) => ({
    specimen_id: Number(r.specimen_id),
    field_number: r.field_number,
    collectors: (collectors.get(Number(r.sample_id)) ?? []).map((c) => c.label),
    blocker: r.blocker,
    settled: Boolean(r.settled),
    season: Number(r.season),
  }));
  return {
    active: all.filter((r) => r.blocker === null && !r.settled),
    settled: all.filter((r) => r.blocker === null && r.settled),
    blocked: all.filter((r) => r.blocker !== null),
  };
}

/**
 * What one confirmed reprint request marked, found again from its instant:
 * every label of the request carries the same `requested_at`, so the page
 * that ends the flow asks for the rows this admin wrote at that instant and
 * writes nothing. Each label is sorted by what the request said: no named
 * person means each sample's own collectors, the admin themselves means
 * "you", and any other named person is counted under their name. A named
 * person counts under their name even for a sample they collected, so an
 * admin who sent eleven labels to Dev Dunn reads "11 go to Dev Dunn". (The
 * sheets and the front page still treat a recipient who collected the sample
 * as its collector: `printed_label_recipient`.)
 */
export interface ReprintResult {
  labels: { specimen_id: number; field_number: string | null }[];
  toCollectors: number;
  toMe: number;
  /** Of the labels that went to the admin, how many are in their print queue to print themselves (beeline-h35m). */
  inMyQueue: number;
  /** Everyone else it went to, with how many labels each. */
  toPeople: { name: string; labels: number }[];
}

export async function reprintResult(db: Kysely<Database>, personId: number, at: string): Promise<ReprintResult> {
  const found = await sql<{ specimen_id: number; field_number: string | null; to_person_id: number | null; name: string | null; queue_person_id: number | null }>`
    SELECT q.specimen_id, sp.field_number, q.send_to_person_id AS to_person_id,
           p.display_name AS name, qp.person_id AS queue_person_id
    FROM reprint_request q
    JOIN specimen sp ON sp.entity_id = q.specimen_id
    LEFT JOIN person p ON p.entity_id = q.send_to_person_id
    LEFT JOIN reprint_queue_person qp ON qp.reprint_request_id = q.entity_id
    WHERE q.requested_by = ${personId} AND q.requested_at = CAST(${at} AS TIMESTAMPTZ)
    ORDER BY sp.field_number NULLS LAST, q.specimen_id`.execute(db);
  const people = new Map<string, number>();
  let toCollectors = 0;
  let toMe = 0;
  let inMyQueue = 0;
  for (const r of found.rows) {
    if (r.queue_person_id !== null && Number(r.queue_person_id) === personId) inMyQueue++;
    if (r.to_person_id === null) toCollectors++;
    else if (Number(r.to_person_id) === personId) toMe++;
    else people.set(r.name ?? "", (people.get(r.name ?? "") ?? 0) + 1);
  }
  return {
    labels: found.rows.map((r) => ({ specimen_id: Number(r.specimen_id), field_number: r.field_number })),
    toCollectors,
    toMe,
    inMyQueue,
    toPeople: [...people].map(([name, labels]) => ({ name, labels })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** One reprint in a person's print queue, as the queue's page lists it. */
export interface QueueRow {
  reprint_request_id: number;
  specimen_id: number;
  field_number: string | null;
  sample_id: number;
  sample_number: string;
  collectors: string[];
  requested_by: string;
  requested_at: Date;
  reason: ReprintReason | null;
  note: string | null;
  /** Who the label goes to when that is someone other than the sample's collector; null when it goes to the collector. */
  goes_to: string | null;
  /** For a held row: the rules of the flags that hold it (qc_rule names, as the sample's flags are named), and whether it has no field number. */
  held_rules: string[];
  held_no_number: boolean;
  /** The sample's elevation is being read again (sample_elevation_pending); a run holds it out until the nightly has. */
  held_elevation: boolean;
  /** waiting: the next run takes it. held: a flag or a missing number stops it. withdrawn, answered: nothing more to print. */
  status: PrintQueueStatus;
}

/**
 * A person's print queue, built from the queue's events (print_queue,
 * schema/155) so a reprint that cannot print yet still shows with its
 * status. Reprints a run has already answered are counted and not listed,
 * since they pile up as the person prints; a withdrawn request is listed so
 * that its disappearance is explained.
 */
/**
 * The queue rows without printable_reprint, which is dear: print_queue's
 * status is worked out here from its parts instead, with `live` for the rows
 * the view calls waiting or held, and `elevation` for a sample whose elevation
 * is being read again. printQueueStatus then decides waiting or held from the
 * page's one read of the printable reprints. test/print-queue-app.test.ts holds
 * the result equal to the view.
 */
const QUEUE_BASE = sql`
  SELECT q.person_id, q.reprint_request_id, rq.specimen_id, sp.sample_id, sp.field_number,
         rq.requested_by, rq.requested_at, rq.reason, rq.note, rq.send_to_person_id, q.decided_at,
         CASE WHEN rq.withdrawn_at IS NOT NULL THEN 'withdrawn'
              WHEN pr.specimen_id IS NULL THEN 'answered'
              ELSE 'live' END AS base,
         EXISTS (SELECT 1 FROM sample_elevation_pending e WHERE e.sample_id = sp.sample_id) AS elevation
  FROM reprint_queue_person q
  JOIN reprint_request rq ON rq.entity_id = q.reprint_request_id
  JOIN specimen sp ON sp.entity_id = rq.specimen_id
  LEFT JOIN pending_reprint pr ON pr.reprint_request_id = q.reprint_request_id`;

export function printQueueStatus(row: { base: string; elevation: boolean; reprint_request_id: number }, printable: PrintableReprints): PrintQueueStatus {
  if (row.base === "withdrawn" || row.base === "answered") return row.base;
  return printable.ids.has(Number(row.reprint_request_id)) && !row.elevation ? "waiting" : "held";
}

export async function personQueue(
  db: Kysely<Database>,
  personId: number,
  printable?: PrintableReprints,
): Promise<{ rows: QueueRow[]; answered: number }> {
  const printableNow = printable ?? (await readPrintableReprints(db));
  const found = await sql<{
    reprint_request_id: number; specimen_id: number; field_number: string | null; sample_id: number; sample_number: string;
    requested_by: string; requested_at: Date; reason: ReprintReason | null; note: string | null; goes_to: string | null; base: string;
    elevation: boolean;
  }>`
    SELECT q.reprint_request_id, q.specimen_id, q.field_number, q.sample_id, s.sample_number,
           p.display_name AS requested_by, q.requested_at, q.reason, q.note, q.base, q.elevation,
           CASE WHEN q.send_to_person_id IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM sample_primary_collector pc WHERE pc.sample_id = q.sample_id AND pc.person_id = q.send_to_person_id)
                THEN rcp.display_name END AS goes_to
    FROM (${QUEUE_BASE}) q
    JOIN sample s ON s.entity_id = q.sample_id
    JOIN person p ON p.entity_id = q.requested_by
    LEFT JOIN person rcp ON rcp.entity_id = q.send_to_person_id
    WHERE q.person_id = ${personId}
    ORDER BY q.field_number NULLS LAST, q.specimen_id, q.reprint_request_id`.execute(db);
  const collectors = await collectorsOf(db, found.rows.map((r) => Number(r.sample_id)));
  const withStatus = found.rows.map(({ base, elevation, ...r }) => ({
    ...r,
    held_elevation: false,
    status: printQueueStatus({ base, elevation: Boolean(elevation), reprint_request_id: r.reprint_request_id }, printableNow),
    elevation: Boolean(elevation),
  }));
  // The flags that hold a row are read only for the held ones, usually none: the findings under them are dear to compute for every sample.
  const heldSamples = [...new Set(withStatus.filter((r) => r.status === "held").map((r) => Number(r.sample_id)))];
  const rulesOf = new Map<number, string[]>();
  if (heldSamples.length > 0) {
    const flagged = await sql<{ sample_id: number; rules: string }>`
      SELECT f.sample_id, string_agg(DISTINCT f.rule_name, ',') AS rules
      FROM sample_qc_finding f JOIN qc_rule_unwaivable u ON u.name = f.rule_name
      WHERE f.sample_id IN (${sql.join(heldSamples)})
      GROUP BY f.sample_id`.execute(db);
    for (const f of flagged.rows) rulesOf.set(Number(f.sample_id), f.rules.split(","));
  }
  // Answered ones pile up as the person prints, and withdrawn ones are gone: neither is a row to act on.
  const listed = withStatus.filter((r) => r.status !== "answered" && r.status !== "withdrawn");
  return {
    answered: withStatus.filter((r) => r.status === "answered").length,
    rows: listed.map(({ elevation, ...r }) => ({
      ...r,
      reprint_request_id: Number(r.reprint_request_id),
      specimen_id: Number(r.specimen_id),
      sample_id: Number(r.sample_id),
      requested_at: new Date(r.requested_at),
      collectors: (collectors.get(Number(r.sample_id)) ?? []).map((c) => c.label),
      held_rules: r.status === "held" ? (rulesOf.get(Number(r.sample_id)) ?? []) : [],
      held_no_number: r.status === "held" && r.field_number === null,
      held_elevation: r.status === "held" && elevation,
    })),
  };
}

/** Every person's queue in one line: how many labels wait and how many are held, so an abandoned queue shows. */
export interface QueueSummary {
  person_id: number;
  name: string;
  waiting: number;
  held: number;
  /** When the person's oldest waiting reprint was put in the queue. */
  since: Date | null;
}

export async function queueSummaries(
  db: Kysely<Database>,
  printable?: PrintableReprints,
  queuedSamples?: QueuedSample[],
): Promise<QueueSummary[]> {
  const printableNow = printable ?? (await readPrintableReprints(db));
  const sampleRows = queuedSamples ?? (await readQueuedSamples(db));
  const found = (
    await sql<{ person_id: number; name: string; reprint_request_id: number; base: string; elevation: boolean; decided_at: Date }>`
      SELECT q.person_id, p.display_name AS name, q.reprint_request_id, q.base, q.elevation, q.decided_at
      FROM (${QUEUE_BASE}) q
      JOIN person p ON p.entity_id = q.person_id
      WHERE q.base = 'live'
      ORDER BY p.display_name, q.person_id`.execute(db)
  ).rows;
  const byPerson = new Map<number, QueueSummary>();
  for (const r of found) {
    const id = Number(r.person_id);
    const entry = byPerson.get(id) ?? { person_id: id, name: r.name, waiting: 0, held: 0, since: null };
    if (printQueueStatus({ ...r, elevation: Boolean(r.elevation) }, printableNow) === "waiting") entry.waiting++;
    else entry.held++;
    const at = new Date(r.decided_at);
    if (entry.since === null || at < entry.since) entry.since = at;
    byPerson.set(id, entry);
  }
  // The queued samples count with the reprints: a sample that can print is waiting, any other (held, or nothing left to print) is held back.
  for (const r of sampleRows) {
    const entry = byPerson.get(r.person_id) ?? { person_id: r.person_id, name: r.person_name, waiting: 0, held: 0, since: null };
    if (r.status === "waiting") entry.waiting++;
    else entry.held++;
    if (entry.since === null || r.decided_at < entry.since) entry.since = r.decided_at;
    byPerson.set(r.person_id, entry);
  }
  return [...byPerson.values()].sort((a, b) => a.name.localeCompare(b.name) || a.person_id - b.person_id);
}

/** A reprint waiting in the program's run (or an atlas's), which an admin can move into their own queue. */
export interface ProgramReprintRow {
  reprint_request_id: number;
  specimen_id: number;
  field_number: string | null;
  sample_number: string;
  collectors: string[];
  requested_by: string;
  requested_at: Date;
  reason: ReprintReason | null;
  goes_to: string | null;
  /** False while a flag or a missing number holds it back, as it would hold it from the program's run. */
  printable: boolean;
}

export async function programWaitingReprints(
  db: Kysely<Database>,
  limit: number,
  printable?: PrintableReprints,
): Promise<{ rows: ProgramReprintRow[]; total: number }> {
  const printableNow = printable ?? (await readPrintableReprints(db));
  const total = await sql<{ n: number }>`
    SELECT CAST(count(*) AS INTEGER) AS n
    FROM pending_reprint p LEFT JOIN reprint_queue_person qp ON qp.reprint_request_id = p.reprint_request_id
    WHERE qp.person_id IS NULL`.execute(db);
  const found = await sql<{
    reprint_request_id: number; specimen_id: number; field_number: string | null; sample_id: number; sample_number: string;
    requested_by: string; requested_at: Date; reason: ReprintReason | null; goes_to: string | null; printable: boolean;
  }>`
    SELECT p.reprint_request_id, p.specimen_id, sp.field_number, p.sample_id, s.sample_number,
           pe.display_name AS requested_by, p.requested_at, p.reason,
           CASE WHEN p.send_to_person_id IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM sample_primary_collector pc WHERE pc.sample_id = p.sample_id AND pc.person_id = p.send_to_person_id)
                THEN rcp.display_name END AS goes_to,
           FALSE AS printable
    FROM pending_reprint p
    LEFT JOIN reprint_queue_person qp ON qp.reprint_request_id = p.reprint_request_id
    JOIN specimen sp ON sp.entity_id = p.specimen_id
    JOIN sample s ON s.entity_id = p.sample_id
    JOIN person pe ON pe.entity_id = p.requested_by
    LEFT JOIN person rcp ON rcp.entity_id = p.send_to_person_id
    WHERE qp.person_id IS NULL
    ORDER BY p.requested_at DESC, p.reprint_request_id DESC
    LIMIT ${limit}`.execute(db);
  const collectors = await collectorsOf(db, found.rows.map((r) => Number(r.sample_id)));
  return {
    total: Number(total.rows[0]?.n ?? 0),
    rows: found.rows.map((r) => ({
      ...r,
      reprint_request_id: Number(r.reprint_request_id),
      specimen_id: Number(r.specimen_id),
      requested_at: new Date(r.requested_at),
      printable: printableNow.ids.has(Number(r.reprint_request_id)),
      collectors: (collectors.get(Number(r.sample_id)) ?? []).map((c) => c.label),
    })),
  };
}

/** Where a pending reprint's request sits, for the specimen page: in a person's queue or the program's run. */
export async function specimenQueuePerson(db: Kysely<Database>, specimenId: number): Promise<{ person_id: number; name: string } | null> {
  const found = await sql<{ person_id: number; name: string }>`
    SELECT q.queue_person_id AS person_id, p.display_name AS name
    FROM pending_reprint_queue q JOIN person p ON p.entity_id = q.queue_person_id
    WHERE q.specimen_id = ${specimenId}`.execute(db);
  const row = found.rows[0];
  return row === undefined ? null : { person_id: Number(row.person_id), name: row.name };
}

/**
 * One sample in a person's print queue, as the queue's page lists it
 * (print_queue_sample, schema/171, worked out here from its parts so the page
 * reads pending_print_sample once; test/print-queue-samples.test.ts holds the
 * two equal).
 */
export interface QueuedSample {
  person_id: number;
  person_name: string;
  sample_id: number;
  sample_number: string;
  collectors: string[];
  decided_at: Date;
  /** How many labels the sample has waiting (sample_labels_waiting). */
  labels: number;
  /** waiting: the person's next run freezes it. held: a flag, its place, its release or its elevation stops it. empty: no labels are waiting for it any more. */
  status: PrintQueueSampleStatus;
  /** For a held or empty row: the rules of the flags that block printing (qc_rule names), and the other reasons. */
  held_rules: string[];
  /** Released, but the nightly update has not worked out its county and state yet (sample_awaiting_place). */
  held_place: boolean;
  /** From a settled season that staff have not released (settled_unreleased_sample). */
  held_not_released: boolean;
  /** Its elevation is being read again (sample_elevation_pending); the run reads it when it is prepared. */
  held_elevation: boolean;
}

/** waiting, held or empty, from the queue's parts and the page's one read of the pending samples; print_queue_sample states the same rule. */
export function queuedSampleStatus(row: { labels: number; elevation: boolean; sample_id: number }, pending: PendingSamples): PrintQueueSampleStatus {
  if (row.labels === 0) return "empty";
  return pending.ids.has(Number(row.sample_id)) && !row.elevation ? "waiting" : "held";
}

/**
 * Every queued sample, whoever's queue it is in. Read from the queueing
 * events (sample_queue_person), which are few, so the dear views are asked
 * only about these samples: how many labels each has waiting, and, for those
 * that cannot print, why. The flags are read only for those.
 */
export async function readQueuedSamples(db: Kysely<Database>, pending?: PendingSamples): Promise<QueuedSample[]> {
  const queued = await sql<{ person_id: number; person_name: string; sample_id: number; sample_number: string; decided_at: Date; elevation: boolean }>`
    SELECT q.person_id, p.display_name AS person_name, q.sample_id, s.sample_number, q.decided_at,
           EXISTS (SELECT 1 FROM sample_elevation_pending e WHERE e.sample_id = q.sample_id) AS elevation
    FROM sample_queue_person q
    JOIN sample s ON s.entity_id = q.sample_id
    JOIN person p ON p.entity_id = q.person_id
    ORDER BY p.display_name, q.person_id, s.sample_number, q.sample_id`.execute(db);
  if (queued.rows.length === 0) return [];
  const ids = queued.rows.map((r) => Number(r.sample_id));
  const pendingNow = pending ?? (await readPendingSamples(db));
  const waiting = new Map(
    (await sql<{ sample_id: number; waiting: number }>`SELECT sample_id, waiting FROM sample_labels_waiting WHERE sample_id IN (${sql.join(ids)})`.execute(db)).rows.map(
      (r) => [Number(r.sample_id), Number(r.waiting)] as const,
    ),
  );
  const rows = queued.rows.map((r) => {
    const labels = waiting.get(Number(r.sample_id)) ?? 0;
    return { ...r, sample_id: Number(r.sample_id), person_id: Number(r.person_id), labels, elevation: Boolean(r.elevation), status: queuedSampleStatus({ labels, elevation: Boolean(r.elevation), sample_id: Number(r.sample_id) }, pendingNow) };
  });
  // The reasons are read only for the rows that cannot print, usually none.
  const stuck = rows.filter((r) => r.status !== "waiting").map((r) => r.sample_id);
  const rulesOf = new Map<number, string[]>();
  const placeOf = new Set<number>();
  const unreleased = new Set<number>();
  if (stuck.length > 0) {
    const flagged = await sql<{ sample_id: number; rules: string }>`
      SELECT f.sample_id, string_agg(DISTINCT f.rule_name, ',') AS rules
      FROM sample_qc_finding f JOIN qc_rule r ON r.name = f.rule_name AND r.severity = 'blocking'
      WHERE f.sample_id IN (${sql.join(stuck)})
      GROUP BY f.sample_id`.execute(db);
    for (const f of flagged.rows) rulesOf.set(Number(f.sample_id), f.rules.split(","));
    for (const r of (await sql<{ sample_id: number }>`SELECT sample_id FROM sample_awaiting_place WHERE sample_id IN (${sql.join(stuck)})`.execute(db)).rows) placeOf.add(Number(r.sample_id));
    for (const r of (await sql<{ sample_id: number }>`SELECT sample_id FROM settled_unreleased_sample WHERE sample_id IN (${sql.join(stuck)})`.execute(db)).rows) unreleased.add(Number(r.sample_id));
  }
  const collectors = await collectorsOf(db, ids);
  return rows.map((r) => ({
    person_id: r.person_id,
    person_name: r.person_name,
    sample_id: r.sample_id,
    sample_number: r.sample_number,
    collectors: (collectors.get(r.sample_id) ?? []).map((c) => c.label),
    decided_at: new Date(r.decided_at),
    labels: r.labels,
    status: r.status,
    held_rules: rulesOf.get(r.sample_id) ?? [],
    held_place: placeOf.has(r.sample_id),
    held_not_released: unreleased.has(r.sample_id),
    held_elevation: r.status !== "waiting" && r.elevation,
  }));
}

/** The queued samples of one person, for their queue's section of /print-runs. */
export async function personQueueSamples(db: Kysely<Database>, personId: number, queued?: QueuedSample[]): Promise<QueuedSample[]> {
  return (queued ?? (await readQueuedSamples(db))).filter((r) => r.person_id === personId);
}

/**
 * The sample page's side of the queue (beeline-h35m): whose queue the sample's
 * labels are in, if any, and, when they are in none, why they cannot be put in
 * one (SAMPLE_QUEUE_BLOCKER, the writer's own test), so the control is offered
 * exactly where pressing it would work. One sample, by its key.
 */
export interface SampleQueueState {
  queue: { name: string; mine: boolean } | null;
  blocker: SampleQueueBlocker | null;
}

export async function sampleQueueState(
  db: Kysely<Database>,
  sampleId: number,
  viewerId: number,
  /** Only for a reader who may queue: everyone else is told whose queue the labels are in, and nothing more. */
  withBlocker: boolean,
): Promise<SampleQueueState> {
  const found = await sql<{ person_id: number; name: string }>`
    SELECT q.person_id, p.display_name AS name
    FROM sample_queue_person q JOIN person p ON p.entity_id = q.person_id
    WHERE q.sample_id = ${sampleId}`.execute(db);
  const row = found.rows[0];
  if (row !== undefined) return { queue: { name: row.name, mine: Number(row.person_id) === viewerId }, blocker: null };
  if (!withBlocker) return { queue: null, blocker: null };
  const blocker = await sql<{ blocker: SampleQueueBlocker | null }>`
    SELECT ${sql.raw(SAMPLE_QUEUE_BLOCKER(String(Number(sampleId))))} AS blocker`.execute(db);
  return { queue: null, blocker: blocker.rows[0]?.blocker ?? null };
}
