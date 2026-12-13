import type { DuckDBConnection } from "@duckdb/node-api";
import {
  GBIF_DATASETS,
  fetchByCatalogNumbers,
  fetchDataset,
  type GbifDataset,
  type GbifFetchOptions,
  type GbifRecord,
} from "./fetch-gbif.js";

/**
 * Which specimens GBIF holds, and under which record number (beeline-t1ua,
 * schema/179). The records come from src/fetch-gbif.ts; this ties each to a
 * specimen of Beeline's and keeps `specimen_gbif_occurrence` equal to what GBIF
 * says, one dataset at a time.
 *
 * It reads and stores nothing about identifications: no name, determiner or
 * version. The loader that did (beeline-muke, removed by beeline-wjwa) held
 * Beeline to an expert's name it then had to defend; presence of a record is
 * all this claims.
 *
 * HOLDING. A record is tied to a specimen only where nothing doubts the tie;
 * otherwise it is held, and the first reason that applies is its reason.
 *  - Catalog-number datasets (Washington, British Columbia): the record has a
 *    catalog number; exactly one specimen has it, case ignored; and, for
 *    Washington, the record's occurrenceID equals the Symbiota recordID Beeline
 *    read the number under. The last is the check that the same number has not
 *    been given to two specimens by two systems.
 *  - Oregon, by field number: the rules the removed OSAC loader used
 *    (`git show 82d2c1ed:src/load-archive.ts`), without any of its name,
 *    determiner or version logic. A record is held with no field number
 *    (`no_number`); no specimen with the number (`no_specimen`) or several
 *    (`ambiguous_number`); no collector or no whole day (`number_unconfirmed`);
 *    a collector the sample does not have (`collector_disagrees`); a day outside
 *    the sample's (`date_disagrees`). The removed loader also held a number that
 *    two records gave, because it then had to say which record's identification
 *    stood; this claims presence only, so a specimen OSAC publishes twice gets
 *    a row for each record that passes the collector and day checks (as a
 *    specimen GBIF publishes twice does in the other datasets). It is not scoped
 *    to Oregon's program: the removed loader found 143 of OSAC's records on
 *    Idaho specimens and 38 on Washington's.
 *
 * DELETING IS GUARDED. A row goes when its record is no longer in GBIF's
 * answer, which would be wrong after a short answer. The fetch checks that the
 * answer is whole (src/fetch-gbif.ts); this checks what the answer would do:
 * every specimen that had a row and would have none (whether its record went
 * or its number moved to another specimen) is counted, and if there are more
 * than {@link LOST_ALLOWANCE}, or a hundredth of those the dataset had, nothing
 * is written for the dataset and the run says so. `acceptLoss` (the CLI's
 * --accept-loss) lets that one refusal through. It counts specimens, not
 * gbifIDs, so a dataset that GBIF renumbers wholesale (as British Columbia's
 * may be if it switches its occurrenceIDs, beeline-8dx9.14) passes: every
 * specimen finds its new record and the rows are replaced.
 *
 * RECORDS WITH NO YEAR are not read: GBIF's search cannot select them (src/fetch-gbif.ts),
 * and the summary says how many. They never had a row, since a record with no date is
 * held (`number_unconfirmed`), so leaving them out loses nothing. But a stored row
 * whose record has since lost its year is not in the answer: it is removed like any
 * row whose record went, counts toward the guard as a lost specimen, and is listed
 * among the removed examples.
 *
 * EVERY RUN READS EVERY DATASET. There is no skip for a dataset GBIF has not
 * crawled again: a crawl that finished is not a crawl that is indexed, and a
 * skip kept the matching inputs out of its test. A weekly read is a few hundred
 * requests.
 *
 * A READ THAT RACES AN IMPORT is refused. The catalog numbers are read before
 * GBIF is asked and again inside the load's transaction; if they differ (the
 * nightly Ecdysis load ran between), the dataset waits for the next run rather
 * than hold the records of the new numbers as `no_specimen` and drop their links.
 *
 * The table is changed by MERGE and only where a row differs, never by
 * deleting everything and inserting it again: that leaks file space when a page
 * is reading (beeline-kh13).
 */

/** The on-demand job that reads as the weekly one does and lets a refused loss through. */
export const GBIF_ACCEPT_LOSS_JOB = "gbif-accept-loss";

/** Specimens that may lose their row in one run without the run being refused. */
export const LOST_ALLOWANCE = 20;
/** And the share of the dataset's specimens that may. */
export const LOST_SHARE = 0.01;

export type HeldReason =
  | "no_number"
  | "no_specimen"
  | "ambiguous_number"
  | "number_unconfirmed"
  | "collector_disagrees"
  | "date_disagrees"
  | "occurrence_disagrees";

/** Counts of specimens by whether their season is still active; see the Season entry in CONTEXT.md. */
export interface BySeason {
  active: number;
  settled: number;
}

export interface GbifLoadResult {
  datasetKey: string;
  /** Records GBIF returned. */
  records: number;
  /** Records tied to a specimen; the rows the table holds for the dataset afterwards. */
  kept: number;
  /** Specimens those rows are for. */
  specimens: BySeason;
  /** Rows written that were not there. */
  added: number;
  /** Rows whose record stayed and whose specimen or text changed. */
  changed: number;
  /** Rows removed because GBIF no longer returns the record, and the specimens that thereby have no row. */
  removed: number;
  /** The first few removed rows as "gbifID value", for the job's detail. */
  removedExamples: string[];
  specimensLost: BySeason;
  /** Records held, by reason, and the first few as "gbifID value" for the job's detail. */
  held: Partial<Record<HeldReason, number>>;
  heldExamples: string[];
  /** Held records whose specimen is known, by the season of its sample. */
  heldBySeason: BySeason;
  /** Why nothing was written, where the deletion guard or the check of the numbers refused; null where the run wrote (or, dry, would have). */
  refused: string | null;
  /** loss: the deletion guard, which acceptLoss lets through. changed: the numbers moved during the read, which nothing does. */
  refusedKind: "loss" | "changed" | null;
}

const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const rowsOf = async (conn: DuckDBConnection, sql: string, params: unknown[] = []): Promise<unknown[][]> =>
  (await (await conn.run(sql, params as never)).getRows()) as unknown[][];
const num = async (conn: DuckDBConnection, sql: string): Promise<number> => Number((await rowsOf(conn, sql))[0]?.[0] ?? 0);

/**
 * A name folded to its letters, lower case, so O'Loughlin and OLoughlin are one.
 * The removed OSAC loader kept only A-Za-z, so a name written with an accented
 * letter lost the letter and could fold to nothing; this keeps every Unicode
 * letter (an accent is still a difference: José is not Jose). A name that
 * folds to nothing is never a match (see the checks below).
 */
const FOLD = (col: string) => `lower(regexp_replace(${col}, '[^\\p{L}]', '', 'g'))`;

/**
 * The first word of a name that has a letter in it, folded (a quote or a
 * stray dot standing apart is not a word), so “J.” Smith reads as J, as J.
 * Smith does. Empty where the name has no such word.
 */
const GIVEN = (col: string) =>
  `lower(regexp_replace(coalesce(list_filter(string_split_regex(trim(${col}), '\\s+'), lambda t: regexp_replace(t, '[^\\p{L}]', '', 'g') <> '')[1], ''), '[^\\p{L}]', '', 'g'))`;

async function bySeason(conn: DuckDBConnection, table: string, idColumn = "specimen_id"): Promise<BySeason> {
  const [r] = await rowsOf(
    conn,
    `SELECT count(DISTINCT t.${idColumn}) FILTER (WHERE st.sample_id IS NULL),
            count(DISTINCT t.${idColumn}) FILTER (WHERE st.sample_id IS NOT NULL)
     FROM ${table} t
     JOIN specimen sp ON sp.entity_id = t.${idColumn}
     LEFT JOIN settled_sample st ON st.sample_id = sp.sample_id`,
  );
  return { active: Number(r![0]), settled: Number(r![1]) };
}

export interface LoadGbifOptions {
  /** What the run reads as now; a test fixes it. */
  now?: Date;
  /** Work out what would be written and write nothing. */
  dryRun?: boolean;
  /** Let a refused loss through (the CLI's --accept-loss); nothing else is let through. */
  acceptLoss?: boolean;
  /**
   * The catalog numbers the records were asked for. The load compares them with the numbers present when it
   * runs, and refuses the dataset if they differ.
   */
  askedNumbers?: readonly string[];
}

/**
 * Tie one dataset's records to specimens and bring the dataset's rows into line,
 * in one transaction. `records` must be the whole answer for the numbers asked:
 * the fetch guarantees that.
 */
export async function loadGbifDataset(
  conn: DuckDBConnection,
  dataset: GbifDataset,
  records: readonly GbifRecord[],
  opts: LoadGbifOptions = {},
): Promise<GbifLoadResult> {
  if (!KEY.test(dataset.key)) throw new Error(`${dataset.key} is not a dataset key`);
  const now = opts.now ?? new Date();
  const key = dataset.key;

  await conn.run("BEGIN TRANSACTION");
  try {
    await conn.run(`CREATE OR REPLACE TEMP TABLE gb_row (gbif_id BIGINT, occurrence_id VARCHAR, catalog_number VARCHAR, field_number VARCHAR,
                                                         recorded_by VARCHAR, event_start VARCHAR, event_end VARCHAR)`);
    const appender = await conn.createAppender("gb_row", "main", "temp");
    const text = (v: string | null) => (v === null ? appender.appendNull() : appender.appendVarchar(v));
    for (const r of records) {
      appender.appendBigInt(BigInt(r.gbifId));
      text(r.occurrenceId);
      text(r.catalogNumber);
      text(r.fieldNumber);
      text(r.recordedBy);
      text(r.eventStart);
      text(r.eventEnd);
      appender.endRow();
    }
    appender.closeSync();
    if ((await num(conn, "SELECT count(*) - count(DISTINCT gbif_id) FROM gb_row")) > 0) throw new Error("a gbifID on more than one record");

    if (dataset.match === "catalog") {
      const prefix = dataset.catalogPrefix.toLowerCase().replaceAll("'", "''");
      await conn.run(`
        CREATE OR REPLACE TEMP TABLE gb_outcome AS
        WITH n AS (
          SELECT lower(catalog_number) AS k, count(*) AS specimens, min(specimen_id) AS specimen_id, min(lower(occurrence_id)) AS record_id
          FROM specimen_catalog_number
          WHERE starts_with(lower(catalog_number), '${prefix}')
          GROUP BY 1)
        SELECT r.gbif_id, r.occurrence_id, r.catalog_number AS matched_value, n.specimen_id,
               CASE
                 WHEN r.catalog_number IS NULL THEN 'no_number'
                 WHEN n.k IS NULL THEN 'no_specimen'
                 WHEN n.specimens > 1 THEN 'ambiguous_number'
                 ${dataset.occurrenceIdIsRecordId ? "WHEN r.occurrence_id IS NULL OR n.record_id IS NULL OR lower(r.occurrence_id) <> n.record_id THEN 'occurrence_disagrees'" : ""}
               END AS outcome
        FROM gb_row r LEFT JOIN n ON n.k = lower(r.catalog_number)`);
    } else {
      await conn.run(`
        CREATE OR REPLACE TEMP TABLE gb_parsed AS
        SELECT r.*, nullif(trim(r.field_number), '') AS number,
               try_cast(r.event_start AS DATE) AS start_day, try_cast(r.event_end AS DATE) AS end_day,
               (SELECT count(*) FROM specimen s WHERE s.field_number = nullif(trim(r.field_number), '')) AS specimens,
               (SELECT min(s.entity_id) FROM specimen s WHERE s.field_number = nullif(trim(r.field_number), '')) AS specimen_id
        FROM gb_row r`);
      // What the specimen's sample says, to confirm the number: any of the
      // record's collectors, by whole name or by family name, and the day.
      // Ported from the removed OSAC loader (beeline-muke).
      await conn.run(`
        CREATE OR REPLACE TEMP TABLE gb_sample AS
        SELECT p.gbif_id, sa.date_start, sa.date_end,
               EXISTS (SELECT 1
                       FROM sample_collector sc JOIN person pe ON pe.entity_id = sc.person_id,
                            -- OSAC joins collectors with a pipe on some records and a semicolon on others.
                            unnest(string_split_regex(p.recorded_by, '[|;]')) AS part(collector)
                       WHERE sc.sample_id = sa.entity_id
                         AND ((${FOLD("pe.display_name")} <> '' AND ${FOLD("pe.display_name")} = ${FOLD("part.collector")})
                              -- The family name, where the given names do not contradict each other. Either side may
                              -- give none, or only an initial (J. Smith), and then the first letter decides. Where both
                              -- give a name in full they must begin with the same three letters, which takes the short
                              -- forms the archive writes (Steve for Steven) and not another member of the household:
                              -- John Smith does not confirm a number on Jane Smith's specimen.
                              OR (${FOLD("pe.family_name")} <> ''
                                  AND ${FOLD("pe.family_name")} = ${FOLD("regexp_extract(trim(part.collector), '([^ ]+)$', 1)")}
                                  AND (nullif(trim(pe.given_name), '') IS NULL
                                       OR NOT contains(trim(part.collector), ' ')
                                       OR CASE WHEN length(${GIVEN("pe.given_name")}) > 1 AND length(${GIVEN("part.collector")}) > 1
                                               THEN left(${GIVEN("pe.given_name")}, 3) = left(${GIVEN("part.collector")}, 3)
                                               ELSE ${GIVEN("pe.given_name")} <> '' AND left(${GIVEN("pe.given_name")}, 1) = left(${GIVEN("part.collector")}, 1) END)))) AS collector_matches
        FROM gb_parsed p JOIN specimen sp ON sp.entity_id = p.specimen_id JOIN sample sa ON sa.entity_id = sp.sample_id
        WHERE p.specimens = 1 AND p.recorded_by IS NOT NULL`);
      await conn.run(`
        CREATE OR REPLACE TEMP TABLE gb_outcome AS
        SELECT p.gbif_id, p.occurrence_id, p.number AS matched_value, p.specimen_id,
               CASE
                 WHEN p.number IS NULL THEN 'no_number'
                 WHEN p.specimens = 0 THEN 'no_specimen'
                 WHEN p.specimens > 1 THEN 'ambiguous_number'
                 -- A number nothing else confirms is not taken on its own word.
                 WHEN p.recorded_by IS NULL OR p.start_day IS NULL OR p.end_day IS NULL THEN 'number_unconfirmed'
                 WHEN NOT s.collector_matches THEN 'collector_disagrees'
                 WHEN p.start_day < s.date_start OR p.end_day > s.date_end THEN 'date_disagrees'
               END AS outcome
        FROM gb_parsed p LEFT JOIN gb_sample s USING (gbif_id)`);
    }

    const [before] = await rowsOf(conn, `SELECT count(*), count(DISTINCT specimen_id) FROM specimen_gbif_occurrence WHERE dataset_key = '${key}'`);
    await conn.run(`CREATE OR REPLACE TEMP TABLE gb_before AS SELECT * FROM specimen_gbif_occurrence WHERE dataset_key = '${key}'`);
    await conn.run(`CREATE OR REPLACE TEMP TABLE gb_match AS SELECT gbif_id, specimen_id, occurrence_id, matched_value FROM gb_outcome WHERE outcome IS NULL`);

    const kept = await num(conn, "SELECT count(*) FROM gb_match");
    const added = await num(conn, "SELECT count(*) FROM gb_match m WHERE NOT EXISTS (SELECT 1 FROM gb_before b WHERE b.gbif_id = m.gbif_id)");
    const changed = await num(
      conn,
      `SELECT count(*) FROM gb_match m JOIN gb_before b ON b.gbif_id = m.gbif_id
       WHERE (b.specimen_id, b.occurrence_id, b.matched_value) IS DISTINCT FROM (m.specimen_id, m.occurrence_id, m.matched_value)`,
    );
    await conn.run(`CREATE OR REPLACE TEMP TABLE gb_removed AS SELECT b.* FROM gb_before b WHERE NOT EXISTS (SELECT 1 FROM gb_match m WHERE m.gbif_id = b.gbif_id)`);
    const removed = await num(conn, "SELECT count(*) FROM gb_removed");
    // Every specimen that had a row and has none now: its record may have gone, or its number moved to another specimen.
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE gb_lost AS SELECT DISTINCT specimen_id FROM gb_before b WHERE NOT EXISTS (SELECT 1 FROM gb_match m WHERE m.specimen_id = b.specimen_id)`,
    );
    const removedExamples = (await rowsOf(conn, `SELECT gbif_id, matched_value FROM gb_removed ORDER BY gbif_id LIMIT 5`)).map(
      (r) => `gbifID ${String(r[0])}${r[1] === null ? "" : ` (${String(r[1])})`}`,
    );
    const lost = await num(conn, "SELECT count(*) FROM gb_lost");
    const heldSeasons = await bySeason(conn, "(SELECT specimen_id FROM gb_outcome WHERE outcome IS NOT NULL AND specimen_id IS NOT NULL)");
    const heldRows = await rowsOf(conn, `SELECT outcome, count(*) FROM gb_outcome WHERE outcome IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1`);
    const examples = await rowsOf(
      conn,
      `SELECT outcome, gbif_id, matched_value FROM gb_outcome WHERE outcome IS NOT NULL ORDER BY outcome, gbif_id LIMIT 10`,
    );

    const result: GbifLoadResult = {
      datasetKey: key,
      records: records.length,
      kept,
      specimens: await bySeason(conn, "gb_match"),
      added,
      changed,
      removed,
      removedExamples,
      specimensLost: await bySeason(conn, "gb_lost", "specimen_id"),
      held: Object.fromEntries(heldRows.map((r) => [String(r[0]), Number(r[1])])) as GbifLoadResult["held"],
      heldExamples: examples.map((r) => `${String(r[0])}: gbifID ${String(r[1])}${r[2] === null ? "" : ` (${String(r[2])})`}`),
      heldBySeason: heldSeasons,
      refused: null,
      refusedKind: null,
    };

    // The guard: counted in specimens, so that a renumbering passes.
    const previously = Number(before![1]);
    const allowed = Math.max(LOST_ALLOWANCE, Math.ceil(previously * LOST_SHARE));
    if (records.length === 0 && previously > 0) {
      result.refused = `GBIF returned no records, and the dataset had ${previously} specimens with a row`;
      result.refusedKind = "loss";
    } else if (lost > allowed) {
      result.refused = `${lost} specimens would be left with no GBIF row (more than the ${allowed} allowed of the ${previously} that had one)`;
      result.refusedKind = "loss";
    }
    if (result.refusedKind === "loss" && opts.acceptLoss === true) {
      result.refused = null;
      result.refusedKind = null;
    }
    // The numbers the records were asked for are the numbers there are now, or the records of a new number would be held as unknown.
    if (opts.askedNumbers !== undefined && dataset.match === "catalog") {
      const now = new Set((await catalogNumbersFor(conn, dataset.catalogPrefix)).map((n) => n.toLowerCase()));
      const asked = new Set(opts.askedNumbers.map((n) => n.toLowerCase()));
      if (now.size !== asked.size || [...now].some((n) => !asked.has(n))) {
        result.refused = "Beeline's catalog numbers changed while GBIF was being read, so the records are not matched this run; the dataset is read again next time";
        result.refusedKind = "changed";
      }
    }

    if (result.refused !== null || opts.dryRun === true) {
      await conn.run("ROLLBACK");
      return result;
    }

    await conn.run(
      `MERGE INTO specimen_gbif_occurrence t
         USING (SELECT gbif_id, specimen_id, '${key}' AS dataset_key, occurrence_id, matched_value FROM gb_match) s ON t.gbif_id = s.gbif_id
       WHEN MATCHED AND (t.specimen_id, t.dataset_key, t.occurrence_id, t.matched_value) IS DISTINCT FROM (s.specimen_id, s.dataset_key, s.occurrence_id, s.matched_value)
         THEN UPDATE SET specimen_id = s.specimen_id, dataset_key = s.dataset_key, occurrence_id = s.occurrence_id, matched_value = s.matched_value
       WHEN NOT MATCHED THEN INSERT (gbif_id, specimen_id, dataset_key, occurrence_id, matched_value, first_seen_at)
         VALUES (s.gbif_id, s.specimen_id, s.dataset_key, s.occurrence_id, s.matched_value, CAST($1 AS TIMESTAMPTZ))
       WHEN NOT MATCHED BY SOURCE AND t.dataset_key = '${key}' THEN DELETE`,
      [now.toISOString()] as never,
    );
    await conn.run("COMMIT");
    return result;
  } catch (err) {
    await conn.run("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    for (const t of TEMP_TABLES) await conn.run(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined);
  }
}

/** What a load makes in the connection's temporary schema, dropped when it ends. */
const TEMP_TABLES = ["gb_row", "gb_parsed", "gb_sample", "gb_outcome", "gb_before", "gb_match", "gb_removed", "gb_lost"];

/** What reading one dataset came to. */
export type GbifDatasetOutcome =
  | { dataset: GbifDataset; kind: "skipped"; why: string }
  | { dataset: GbifDataset; kind: "read"; result: GbifLoadResult; requests: number; noYear: number }
  | { dataset: GbifDataset; kind: "failed"; error: string };

export interface ReadGbifOptions extends GbifFetchOptions {
  now?: Date;
  dryRun?: boolean;
  /** Let a refused loss through (see {@link LoadGbifOptions.acceptLoss}). */
  acceptLoss?: boolean;
  /** Read these datasets, not all of GBIF_DATASETS; a test reads one. */
  datasets?: readonly GbifDataset[];
}

/** The numbers a catalog-number dataset is asked for: one per number whatever its case, as Beeline holds it. */
async function catalogNumbersFor(conn: DuckDBConnection, prefix: string): Promise<string[]> {
  const rows = await rowsOf(
    conn,
    `SELECT min(catalog_number) FROM specimen_catalog_number WHERE starts_with(lower(catalog_number), lower($1)) GROUP BY lower(catalog_number) ORDER BY 1`,
    [prefix],
  );
  return rows.map((r) => String(r[0]));
}

/**
 * Read every dataset and bring its rows into line. A dataset that fails is
 * reported and the others still run; a failure of a dataset's own is never
 * thrown, only a shutdown or the job's deadline, which is checked again at the
 * end so a stop during the last dataset is not reported as a clean run.
 */
export async function readGbif(conn: DuckDBConnection, opts: ReadGbifOptions = {}): Promise<GbifDatasetOutcome[]> {
  const outcomes: GbifDatasetOutcome[] = [];
  for (const dataset of opts.datasets ?? GBIF_DATASETS) {
    opts.signal?.throwIfAborted();
    try {
      const numbers = dataset.match === "catalog" ? await catalogNumbersFor(conn, dataset.catalogPrefix) : null;
      const [[stored]] = (await rowsOf(conn, `SELECT count(*) FROM specimen_gbif_occurrence WHERE dataset_key = '${dataset.key}'`)) as [[bigint | number]];
      const specimens = numbers !== null ? numbers.length : await num(conn, "SELECT count(*) FROM specimen WHERE field_number IS NOT NULL");
      // Nothing to ask about and nothing stored: nothing to do. With links stored, the load runs, and the guard decides.
      if (specimens === 0 && Number(stored) === 0) {
        outcomes.push({ dataset, kind: "skipped", why: "no specimens to ask about" });
        continue;
      }
      const fetched =
        numbers === null ? await fetchDataset(dataset.key, opts) : numbers.length === 0 ? { records: [], requests: 0, noYear: 0 } : await fetchByCatalogNumbers(dataset.key, numbers, opts);
      const result = await loadGbifDataset(conn, dataset, fetched.records, {
        now: opts.now,
        dryRun: opts.dryRun,
        acceptLoss: opts.acceptLoss,
        askedNumbers: numbers ?? undefined,
      });
      outcomes.push({ dataset, kind: "read", result, requests: fetched.requests, noYear: fetched.noYear });
    } catch (err) {
      opts.signal?.throwIfAborted();
      outcomes.push({ dataset, kind: "failed", error: (err as Error).message });
    }
  }
  opts.signal?.throwIfAborted();
  return outcomes;
}

const seasons = (s: BySeason) => `${s.active} in active seasons and ${s.settled} in settled ones`;

/** The job's detail: what each dataset came to, with specimen counts split by season. */
export function describeGbif(outcomes: readonly GbifDatasetOutcome[]): string {
  return outcomes
    .map((o) => {
      const name = o.dataset.label;
      if (o.kind === "skipped") return `${name}: skipped, ${o.why}`;
      if (o.kind === "failed") return `${name}: failed (${o.error}); nothing written for it`;
      const r = o.result;
      const held = Object.entries(r.held).map(([reason, n]) => `${n} ${reason}`);
      const lead =
        `${name}: ${r.records} records from ${o.requests} request(s)${o.noYear > 0 ? ` and ${o.noYear} without a year, not read` : ""}; ${r.kept} tied to specimens (${seasons(r.specimens)})`;
      const removedList = r.removedExamples.length > 0 ? ` (first removed: ${r.removedExamples.join("; ")})` : "";
      if (r.refused !== null) {
        // Only a loss can be accepted, and only by the on-demand job (or the command line); the other refusals wait for the next run.
        const how = r.refusedKind === "loss" ? `. If GBIF really withdrew them, run the ${GBIF_ACCEPT_LOSS_JOB} job on /jobs to accept it (or pnpm gbif:read --accept-loss)` : "";
        return `${lead}; REFUSED, nothing written: ${r.refused}${removedList}${how}${held.length > 0 ? `; held ${held.join(", ")}` : ""}`;
      }
      return (
        `${lead}; ${r.added} added, ${r.changed} changed, ${r.removed} removed${removedList}` +
        (r.specimensLost.active + r.specimensLost.settled > 0 ? ` (leaving ${seasons(r.specimensLost)} with no row)` : "") +
        (held.length > 0
          ? `; held ${held.join(", ")} (those with a known specimen: ${seasons(r.heldBySeason)}); first held: ${r.heldExamples.slice(0, 5).join("; ")}`
          : "")
      );
    })
    .join(" | ");
}

/** True where a dataset could not be read, or was refused: the run goes on, and /jobs says the step failed. */
export const gbifTrouble = (outcomes: readonly GbifDatasetOutcome[]): boolean =>
  outcomes.some((o) => o.kind === "failed" || (o.kind === "read" && o.result.refused !== null));
