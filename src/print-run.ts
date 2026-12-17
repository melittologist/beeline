import type { DuckDBConnection } from "@duckdb/node-api";
import { composeLabel, layoutSheets, type LabelInput } from "./label-text.js";
import type { ReprintReason } from "./model.js";
import type { PersonNameParts } from "./person-name.js";

/**
 * Print runs (beeline-1kb.2; the tables are schema/035, their meaning
 * schema/155). Preparing a run is the freeze: it creates specimen rows for
 * every pending printable sample in scope, mints their field numbers, and
 * snapshots what each label will say. Everything after that is a guarded
 * timestamp. It mints no occurrenceID: a specimen gets that from the museum
 * database its record reaches (ADR 0008, amended 2026-10-23).
 *
 * Every writer here runs behind one in-process lock, and the caller gives the
 * freeze a connection of its own. The app shares a single connection whose
 * transactions are raw BEGIN/COMMIT, so two requests inside one transaction
 * would interleave statements; the lock keeps two Prepares from racing, and
 * the second then finds nothing pending, because the first created the
 * specimen rows that take a sample out of pending_print_sample. If anything
 * slips past both, the registry's PRIMARY KEY and specimen's UNIQUE
 * (sample_id, specimen_number) fail the transaction rather than mint twice —
 * safety from the model, not from one careful operator
 * (reference-implementation.md, requirement 9).
 */

let chain: Promise<unknown> = Promise.resolve();
/** Serialises every print-run write in this process. */
export function withPrintRunLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}

/**
 * The store declining to do what was asked, for a reason the person asking
 * can act on: a pending sample that is not fit to freeze, a run that cannot
 * be canceled because somebody has already determined one of its specimens.
 * Typed and coded so a caller can answer with the reason rather than a bare
 * failure (CodeRabbit, #76: the cancel refusal reached the printer as a 500),
 * and so the words are the catalog's and not this module's. Anything else
 * thrown here is a fault, not a refusal.
 */
export type PrintRunRefusal =
  | { code: "no_location"; sampleId: number }
  | { code: "no_primary_collector"; sampleId: number }
  | { code: "determined"; printRunId: number; specimens: number }
  | { code: "atlas_not_printing"; atlasId: number }
  /** A run is for an atlas or for one person's print queue, never both. */
  | { code: "queue_and_atlas" }
  /** The person a queue move names is not known to Beeline. */
  | { code: "queue_person_unknown"; personId: number }
  /**
   * Every sample the run would have taken lacks an elevation read at its
   * present point, and it could not be read just now (beeline-trl9).
   * `samples` is how many were held out.
   */
  | { code: "awaiting_elevation"; samples: number }
  /**
   * Nothing the request named could be asked for. Of `specimens`, how many
   * have no number to print, are asked for already, or are in a run that
   * has not printed; one specimen is exactly one of the three.
   */
  | { code: "reprint_refused"; specimens: number; unnumbered: number; asked: number; printing: number };

export class PrintRunRefused extends Error {
  constructor(public readonly refusal: PrintRunRefusal) {
    super(
      refusal.code === "reprint_refused"
        ? `no reprint requested: of ${refusal.specimens} specimen(s), ${refusal.unnumbered} have no number, ${refusal.asked} are asked for already, ${refusal.printing} are in an unprinted run`
        : refusal.code === "atlas_not_printing"
        ? `atlas ${refusal.atlasId} does not print its own labels; a run scoped to it is refused`
        : refusal.code === "queue_and_atlas"
        ? `a run is for an atlas or for one person's print queue, not both`
        : refusal.code === "queue_person_unknown"
        ? `no person ${refusal.personId} to queue labels for`
        : refusal.code === "awaiting_elevation"
        ? `${refusal.samples} sample(s) have no elevation read for their present point, and it could not be read just now; nothing else was pending`
        : refusal.code === "determined"
        ? `print run ${refusal.printRunId} has ${refusal.specimens} determined specimen(s); cancel refused`
        : refusal.code === "no_location"
          ? `sample ${refusal.sampleId} is pending print but has no location row`
          : `sample ${refusal.sampleId} is pending print but has no single primary collector`,
    );
  }
}

export interface PrepareOptions {
  /**
   * Null = every atlas that does not print its own labels (atlas_printing),
   * plus samples outside any atlas. Otherwise an atlas in atlas_printing: the
   * rest are the program's to print, so a run scoped to one is refused.
   */
  atlasId: number | null;
  personId: number;
  /**
   * Set, the run is one person's print queue (beeline-h35m): it takes only
   * the samples queued for that person (their pending first labels and open
   * additional-specimen requests, frozen and numbered as any run's) and the
   * printable reprints queued for them, and a print_run_person row is
   * written with it. Not together with an atlas. Null or absent is the
   * program's run or an atlas's, which never take a queued sample or reprint.
   */
  queuePersonId?: number | null;
  now?: Date;
  /**
   * Run inside the freeze's transaction, after every row is written and
   * before the commit; a throw rolls the run back. The app raises the
   * registry mark here (src/registry-mark.ts, beeline-l3w7), so that a run
   * cannot commit with the mark still behind it.
   */
  beforeCommit?: (conn: DuckDBConnection) => Promise<void>;
  /**
   * Reads these samples' elevations again from the tiles on the server's
   * disk, and writes them (beeline-trl9). Called before the freeze, outside
   * the print-run lock, with the samples of the run whose elevation is empty
   * or was read at another point. The app supplies one that runs
   * deriveElevations on the promotion connection behind the promotion lock,
   * as the staff coordinates routes do. Absent, nothing is read again and
   * those samples are held out of the run. A throw is logged and the samples
   * stay held.
   */
  readElevations?: (sampleIds: number[]) => Promise<void>;
}

export interface PrepareResult {
  printRunId: number;
  /** Every label in the run, reprints included. */
  labels: number;
  reprints: number;
  /** Of the new labels, those for additional specimens a request asked for (beeline-3vs.10). */
  additional: number;
  samples: number;
  sheets: number;
  /**
   * Samples left out because their elevation was empty or read at another
   * point, and could not be read for the present point just now (beeline-trl9).
   * They wait for the nightly.
   */
  heldForElevation: number;
}

interface PendingRow {
  sample_id: number;
  kind: "net" | "trap";
  sample_number: string;
  date_start: Date;
  date_end: Date;
  specimen_count: number;
  country: string | null;
  state_province: string | null;
  county: string | null;
  locality: string | null;
  method_label_word: string | null;
  latitude: number | null;
  longitude: number | null;
  elevation_m: number | null;
  primary_id: number;
}

interface CollectorRow extends PersonNameParts {
  sample_id: number;
  position: number;
}

const rows = async <T>(conn: DuckDBConnection, sql: string, params: unknown[] = []): Promise<T[]> =>
  (await (await conn.run(sql, params as never)).getRowObjectsJson()) as T[];

const asDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));

/**
 * One multi-row INSERT per chunk of rows, every value a bound parameter.
 * `casts` names a type per column where the engine cannot infer one from the
 * parameter (a timestamp or date passed as text, a column that is NULL in
 * the first row); "" leaves the parameter bare.
 */
async function insertMany(
  conn: DuckDBConnection,
  insertInto: string,
  casts: readonly string[],
  all: unknown[][],
  chunk = 500,
): Promise<void> {
  for (let at = 0; at < all.length; at += chunk) {
    const part = all.slice(at, at + chunk);
    let p = 0;
    const tuples = part.map(
      (row) => `(${row.map((_, i) => (casts[i] ? `CAST($${++p} AS ${casts[i]})` : `$${++p}`)).join(", ")})`,
    );
    await conn.run(`${insertInto} VALUES ${tuples.join(", ")}`, part.flat() as never);
  }
}

/**
 * The first number this run mints (ADR 0008 §7): one past the highest
 * eight-digit number anywhere — the imported corpus AND the registry, never
 * the registry alone, since a rebuilt store has an empty registry beside a
 * full corpus — floored at YY000001 for the current Pacific year, which is
 * the reference's convention of starting each year's block at the year. The
 * imported ceiling is 26072091, so a 2026 run starts at 26072092 and not at
 * 26000001. SIMILAR TO is standard SQL and a full match in both engines,
 * which `~` is not (CLAUDE.md).
 */
export async function nextFieldNumber(conn: DuckDBConnection, now: Date): Promise<number> {
  const [row] = await rows<{ ceiling: number | null }>(
    conn,
    `SELECT max(n) AS ceiling FROM (
       SELECT CAST(field_number AS BIGINT) AS n FROM specimen WHERE field_number SIMILAR TO '[0-9]{8}'
       UNION ALL
       SELECT CAST(field_number AS BIGINT) FROM minted_field_number WHERE field_number SIMILAR TO '[0-9]{8}'
     ) numbered`,
  );
  const ceiling = row?.ceiling === null || row?.ceiling === undefined ? 0 : Number(row.ceiling);
  const year = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "2-digit" }).format(now),
  );
  return Math.max(ceiling + 1, year * 1_000_000 + 1);
}

/** Natural order for sample numbers: 12 after 9, OBAS-00657 after OBAS-00099. */
function naturalKey(s: string): Array<string | number> {
  return s.split(/(\d+)/).filter((part) => part !== "").map((part) => (/^\d+$/.test(part) ? Number(part) : part));
}
function compareNatural(a: string, b: string): number {
  const ka = naturalKey(a);
  const kb = naturalKey(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const x = ka[i];
    const y = kb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

/**
 * Freeze: one transaction on the connection given, which must be the
 * caller's own (see the module note). Returns null, and writes nothing, when
 * the scope has nothing pending.
 */
export async function prepareRun(conn: DuckDBConnection, opts: PrepareOptions): Promise<PrepareResult | null> {
  // Elevations are read again first, in a lock of their own and not inside
  // the freeze (beeline-trl9, Peter, 2026-11-21). Reading tiles is file I/O
  // and deriveElevations runs a transaction, which cannot nest in the
  // freeze's; the app's reader holds the promotion lock, which elsewhere is
  // taken before the print-run lock and so cannot be taken inside it; and the
  // print-run lock is not held across the reads. The split is safe because
  // the freeze asks the store again which samples still lack a current
  // elevation and holds those, so a point that moves, or a promotion that
  // empties an elevation, between the two is held rather than printed.
  if (opts.readElevations !== undefined) {
    const ids = await withPrintRunLock(() => samplesNeedingElevation(conn, opts.atlasId, opts.queuePersonId ?? null));
    if (ids.length > 0) {
      try {
        await opts.readElevations(ids);
      } catch (err) {
        console.warn(`[print run] elevations not read again: ${(err as Error).message}`);
      }
    }
  }
  return withPrintRunLock(() => prepareRunUnlocked(conn, opts));
}

/**
 * The samples a run in this scope would take, new labels or reprints, whose
 * elevation is empty or was read at another point and that deserve one
 * (sample_elevation_pending, schema/170).
 */
async function samplesNeedingElevation(
  conn: DuckDBConnection,
  atlasId: number | null,
  queuePersonId: number | null,
): Promise<number[]> {
  const inScope =
    queuePersonId !== null
      ? `SELECT p.sample_id FROM printable_reprint p JOIN reprint_queue_person q ON q.reprint_request_id = p.reprint_request_id
         WHERE q.person_id = ${Number(queuePersonId)}
         UNION SELECT p.sample_id FROM pending_print_sample p JOIN sample_queue_person q ON q.sample_id = p.sample_id
         WHERE q.person_id = ${Number(queuePersonId)}`
      : atlasId === null
      ? `SELECT sample_id FROM print_scope_sample UNION SELECT sample_id FROM print_scope_reprint`
      : `SELECT p.sample_id FROM pending_print_sample p JOIN sample_atlas sa ON sa.sample_id = p.sample_id
           LEFT JOIN sample_queue_person qs ON qs.sample_id = p.sample_id
           WHERE sa.atlas_id = ${Number(atlasId)} AND qs.person_id IS NULL
         UNION SELECT p.sample_id FROM printable_reprint p JOIN sample_atlas sa ON sa.sample_id = p.sample_id
           LEFT JOIN reprint_queue_person qp ON qp.reprint_request_id = p.reprint_request_id
           WHERE sa.atlas_id = ${Number(atlasId)} AND qp.person_id IS NULL`;
  const found = await rows<{ sample_id: number }>(
    conn,
    `SELECT DISTINCT e.sample_id FROM sample_elevation_pending e WHERE e.sample_id IN (${inScope})`,
  );
  return found.map((r) => Number(r.sample_id));
}

async function prepareRunUnlocked(conn: DuckDBConnection, opts: PrepareOptions): Promise<PrepareResult | null> {
  const now = opts.now ?? new Date();
  const nowSql = now.toISOString();
  const queuePersonId = opts.queuePersonId ?? null;
  if (queuePersonId !== null && opts.atlasId !== null) throw new PrintRunRefused({ code: "queue_and_atlas" });
  await conn.run("BEGIN TRANSACTION");
  try {
    // The scope, materialised once so the two reads below see the same set.
    // A LEFT JOIN on the location and a check afterwards rather than an inner
    // join: printability guarantees a location row (missing_location and
    // obscured_no_true_coordinates both block), so a pending sample without
    // one is an invariant broken somewhere else and should stop the run, not
    // be quietly left pending forever.
    await conn.run(`DROP TABLE IF EXISTS freeze_scope`);
    if (queuePersonId !== null) {
      // A person's print queue: the samples queued for them, frozen and
      // numbered exactly as the program's run freezes its own (beeline-h35m).
      await conn.run(
        `CREATE TEMP TABLE freeze_scope AS
           SELECT p.sample_id, p.pending_count, p.additional_count
           FROM pending_print_sample p
           JOIN sample_queue_person q ON q.sample_id = p.sample_id
           WHERE q.person_id = $1`,
        [queuePersonId],
      );
    } else if (opts.atlasId === null) {
      await conn.run(
        `CREATE TEMP TABLE freeze_scope AS SELECT sample_id, pending_count, additional_count FROM print_scope_sample`,
      );
    } else {
      // Checked here rather than only in the scope picker, so no caller can
      // print an atlas's labels that the unscoped run already covers.
      const [printing] = await rows<{ n: bigint }>(
        conn,
        `SELECT count(*) AS n FROM atlas_printing WHERE atlas_id = $1`,
        [opts.atlasId],
      );
      if (Number(printing?.n ?? 0) === 0) {
        throw new PrintRunRefused({ code: "atlas_not_printing", atlasId: opts.atlasId });
      }
      await conn.run(
        `CREATE TEMP TABLE freeze_scope AS
           SELECT p.sample_id, p.pending_count, p.additional_count
           FROM pending_print_sample p
           JOIN sample_atlas sa ON sa.sample_id = p.sample_id
           -- A sample in a person's print queue is theirs to print, never an atlas's.
           WHERE sa.atlas_id = $1
             AND p.sample_id NOT IN (SELECT q.sample_id FROM sample_queue_person q)`,
        [opts.atlasId],
      );
    }
    // The reprints the same scope takes (gh-218), one row per specimen
    // however many requests name it, and every sample either list touches.
    // When two requests name one specimen the latest answers (ties go to the
    // later entity id), chosen here so the label can carry that request's id
    // and the recipient is read from it.
    await conn.run(`DROP TABLE IF EXISTS freeze_reprint`);
    await conn.run(`DROP TABLE IF EXISTS freeze_samples`);
    if (queuePersonId !== null) {
      await conn.run(
        `CREATE TEMP TABLE freeze_reprint AS
           SELECT specimen_id, sample_id, reprint_request_id, send_to_person_id
           FROM (SELECT p.*, row_number() OVER (
                   PARTITION BY p.specimen_id ORDER BY p.requested_at DESC, p.reprint_request_id DESC) AS rn
                 FROM printable_reprint p) t
           WHERE rn = 1 AND t.reprint_request_id IN (SELECT q.reprint_request_id FROM reprint_queue_person q WHERE q.person_id = $1)`,
        [queuePersonId],
      );
    } else if (opts.atlasId === null) {
      await conn.run(
        `CREATE TEMP TABLE freeze_reprint AS
           SELECT specimen_id, sample_id, reprint_request_id, send_to_person_id
           FROM (SELECT p.*, row_number() OVER (
                   PARTITION BY p.specimen_id ORDER BY p.requested_at DESC, p.reprint_request_id DESC) AS rn
                 FROM print_scope_reprint p) t
           WHERE rn = 1`,
      );
    } else {
      await conn.run(
        `CREATE TEMP TABLE freeze_reprint AS
           SELECT specimen_id, sample_id, reprint_request_id, send_to_person_id
           FROM (SELECT p.*, row_number() OVER (
                   PARTITION BY p.specimen_id ORDER BY p.requested_at DESC, p.reprint_request_id DESC) AS rn
                 FROM printable_reprint p) t
           -- The atlas filter comes after the window, which changes nothing (a specimen
           -- has one sample) and avoids a DuckDB planning failure when the filter sits
           -- beneath the window.
           -- A reprint in a person's print queue is theirs to print, never an atlas's.
           WHERE rn = 1 AND t.sample_id IN (SELECT sa.sample_id FROM sample_atlas sa WHERE sa.atlas_id = $1)
             AND t.reprint_request_id NOT IN (SELECT q.reprint_request_id FROM reprint_queue_person q)`,
        [opts.atlasId],
      );
    }
    await conn.run(
      `CREATE TEMP TABLE freeze_samples AS
         SELECT sample_id FROM freeze_scope UNION SELECT sample_id FROM freeze_reprint`,
    );
    // The join below is on sample_primary_collector, which is "the row at
    // position 1": a sample with none would be skipped and stay pending
    // forever, and one with two would be frozen twice. The invariant is
    // checked, not enforced (schema/116_view_sample_primary_collector_invalid.sql), so it is checked here first, the
    // way the location row is checked after — an invariant broken somewhere
    // else stops the run rather than being quietly worked around.
    const [headless] = await rows<{ sample_id: number | null }>(
      conn,
      `SELECT min(i.sample_id) AS sample_id
       FROM sample_primary_collector_invalid i JOIN freeze_samples fs ON fs.sample_id = i.sample_id`,
    );
    if (headless?.sample_id !== null && headless?.sample_id !== undefined) {
      throw new PrintRunRefused({ code: "no_primary_collector", sampleId: Number(headless.sample_id) });
    }
    const samplesInRun = await rows<PendingRow & { pending: boolean; declared_pending: number }>(
      conn,
      `SELECT s.entity_id AS sample_id, s.kind, s.sample_number, s.date_start, s.date_end,
              s.specimen_count, s.country, s.state_province, s.county, s.locality, md.label_word AS method_label_word,
              loc.latitude, loc.longitude, loc.elevation_m,
              pc.person_id AS primary_id,
              (scope.sample_id IS NOT NULL) AS pending,
              coalesce(scope.pending_count - scope.additional_count, 0) AS declared_pending
       FROM freeze_samples fs
       JOIN sample s ON s.entity_id = fs.sample_id
       LEFT JOIN sample_method sm ON sm.sample_id = s.entity_id
       LEFT JOIN method md ON md.code = sm.method_code
       LEFT JOIN freeze_scope scope ON scope.sample_id = s.entity_id
       LEFT JOIN sample_location loc ON loc.sample_id = s.entity_id
       JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id`,
    );
    if (samplesInRun.length === 0) {
      await conn.run("ROLLBACK");
      return null;
    }
    // No label carries an elevation read at another point, or goes without
    // one it should have (beeline-trl9). Every promotion empties the stale
    // elevations it finds, so empty and stale both count: a sample in
    // sample_elevation_pending is held out of the run until the nightly has
    // read it. One whose elevation is stale only because its point is too
    // vague for an elevation (the nightly never reads it) prints none.
    const heldRows = await rows<{ sample_id: number }>(
      conn,
      `SELECT DISTINCT e.sample_id FROM sample_elevation_pending e JOIN freeze_samples fs ON fs.sample_id = e.sample_id`,
    );
    const vagueStale = await rows<{ sample_id: number }>(
      conn,
      `SELECT st.sample_id
       FROM sample_elevation_stale st
       JOIN sample_location loc ON loc.sample_id = st.sample_id
       JOIN freeze_samples fs ON fs.sample_id = st.sample_id
       WHERE loc.coordinate_uncertainty_m > (SELECT coordinate_uncertainty_m FROM elevation_derivation_limit)`,
    );
    const heldIds = new Set<number>(heldRows.map((r) => Number(r.sample_id)));
    const vague = new Set<number>(vagueStale.map((r) => Number(r.sample_id)));
    for (const sample of samplesInRun) if (vague.has(Number(sample.sample_id))) sample.elevation_m = null;
    const isHeld = (sampleId: number) => heldIds.has(Number(sampleId));
    const pending = samplesInRun.filter((s) => s.pending && !isHeld(s.sample_id));
    const sampleById = new Map(samplesInRun.map((s) => [Number(s.sample_id), s]));
    // Each reprint with its number and the last label it had, if Beeline
    // printed one, so the proofer is told where the reprint will read
    // differently. An imported specimen has no label to compare against.
    const allReprintRows = await rows<{
      specimen_id: number;
      sample_id: number;
      reprint_request_id: number;
      send_to_person_id: number | null;
      specimen_number: number;
      field_number: string;
      location_text: string | null;
      coordinates_text: string | null;
      date_text: string | null;
      collector_text: string | null;
      method_text: string | null;
    }>(
      conn,
      `SELECT fr.specimen_id, fr.sample_id, fr.reprint_request_id, fr.send_to_person_id, sp.specimen_number, sp.field_number,
              last.location_text, last.coordinates_text, last.date_text, last.collector_text, last.method_text
       FROM freeze_reprint fr
       JOIN specimen sp ON sp.entity_id = fr.specimen_id
       LEFT JOIN (
         SELECT pl.specimen_id, pl.location_text, pl.coordinates_text, pl.date_text, pl.collector_text, pl.method_text,
                row_number() OVER (PARTITION BY pl.specimen_id ORDER BY r.prepared_at DESC, r.entity_id DESC) AS rn
         FROM printed_label pl
         JOIN print_run r ON r.entity_id = pl.print_run_id
         WHERE r.canceled_at IS NULL
       ) last ON last.specimen_id = fr.specimen_id AND last.rn = 1`,
    );
    const reprintRows = allReprintRows.filter((r) => !isHeld(r.sample_id));
    // The specimen rows these samples already have: individuated ones keep
    // their place in 1..N and are skipped; the rest were left behind by a
    // canceled run and are re-adopted — same row, a fresh number — rather
    // than inserted beside (schema/117 says why
    // nothing is deleted).
    const existing = await rows<{ sample_id: number; specimen_id: number; specimen_number: number; individuated: boolean }>(
      conn,
      `SELECT sp.sample_id, sp.entity_id AS specimen_id, sp.specimen_number,
              EXISTS (SELECT 1 FROM individuated_specimen i WHERE i.specimen_id = sp.entity_id) AS individuated
       FROM freeze_scope fs JOIN specimen sp ON sp.sample_id = fs.sample_id`,
    );
    const taken = new Map<number, Set<number>>();
    const orphans = new Map<number, Map<number, number>>();
    for (const e of existing) {
      const sampleId = Number(e.sample_id);
      if (e.individuated) {
        if (!taken.has(sampleId)) taken.set(sampleId, new Set());
        taken.get(sampleId)!.add(Number(e.specimen_number));
      } else {
        if (!orphans.has(sampleId)) orphans.set(sampleId, new Map());
        orphans.get(sampleId)!.set(Number(e.specimen_number), Number(e.specimen_id));
      }
    }
    // The open request for additional specimens of each sample in scope
    // (beeline-3vs.10; at most one per sample, src/additional-specimens.ts):
    // its places are count_seen + 1 .. through_place, whatever the declared
    // count says now, and the ones nothing numbers print as its own.
    const requests = await rows<{ request_id: number; sample_id: number; count_seen: number; through_place: number }>(
      conn,
      `SELECT q.request_id, q.sample_id, q.count_seen, q.through_place
       FROM additional_specimen_request_state q
       JOIN freeze_scope fs ON fs.sample_id = q.sample_id
       WHERE q.state = 'open'
       ORDER BY q.through_place, q.request_id`,
    );
    const requestsOf = new Map<number, Array<{ request_id: number; count_seen: number; through_place: number }>>();
    for (const q of requests) {
      const id = Number(q.sample_id);
      if (!requestsOf.has(id)) requestsOf.set(id, []);
      requestsOf.get(id)!.push({ request_id: Number(q.request_id), count_seen: Number(q.count_seen), through_place: Number(q.through_place) });
    }
    const collectors = await rows<CollectorRow>(
      conn,
      `SELECT sc.sample_id, sc.position, p.display_name, p.given_name, p.family_name, p.label_name
       FROM freeze_samples fs
       JOIN sample_collector sc ON sc.sample_id = fs.sample_id
       JOIN person p ON p.entity_id = sc.person_id
       ORDER BY sc.sample_id, sc.position`,
    );
    const collectorsOf = new Map<number, PersonNameParts[]>();
    for (const c of collectors) {
      if (!collectorsOf.has(c.sample_id)) collectorsOf.set(c.sample_id, []);
      collectorsOf.get(c.sample_id)!.push(c);
    }

    const inputFor = (sample: PendingRow, specimenNumber: number): LabelInput => ({
      country: sample.country,
      state_province: sample.state_province,
      county: sample.county,
      locality: sample.locality,
      latitude: Number(sample.latitude),
      longitude: Number(sample.longitude),
      elevation_m: sample.elevation_m === null ? null : Number(sample.elevation_m),
      date_start: asDate(sample.date_start),
      date_end: asDate(sample.date_end),
      sample_number: sample.sample_number,
      specimen_number: specimenNumber,
      kind: sample.kind,
      method_label_word: sample.method_label_word,
      collectors: collectorsOf.get(sample.sample_id) ?? [],
    });
    for (const sample of samplesInRun) {
      if (sample.latitude === null || sample.longitude === null) {
        throw new PrintRunRefused({ code: "no_location", sampleId: Number(sample.sample_id) });
      }
    }

    // One entry per label, in sheet order: collector, then date, then sample
    // number (natural), then specimen number — so a collector's numbers run
    // together, as the reference sorted them. The collector line is what the
    // sheet is cut apart by, so it is the primary key of the order; the
    // person id breaks a tie between two people whose lines read the same.
    // The new labels come first and the reprints after them in the same
    // order, a second series on the same sheets (gh-218).
    type Pending = {
      sample: PendingRow;
      input: LabelInput;
      specimen_number: number;
      collector: string;
      /** An existing row to re-adopt or reprint, or null to insert. */
      specimen_id: number | null;
      /** A reprint: the number it already carries, and the lines that read differently from its last label. */
      reprint: { field_number: string; differs: string[] } | null;
      /** A reprint: the request it answers, written on its label. */
      reprint_request_id: number | null;
      /**
       * A reprint that goes to someone other than the sample's collector: that
       * person. The rule printed_label_recipient (schema/155) states for
       * stored labels: the request names a person, and that person is not
       * the sample's primary collector.
       */
      recipient: number | null;
      /** The request for additional specimens this label answers, or null for a declared place or a reprint. */
      request_id: number | null;
    };
    const toMint: Pending[] = [];
    // Nothing is left to print, but only because every sample was held: say
    // so, rather than that nothing was waiting.
    if (heldIds.size > 0 && pending.length === 0 && reprintRows.length === 0) {
      throw new PrintRunRefused({ code: "awaiting_elevation", samples: heldIds.size });
    }
    for (const sample of pending) {
      const have = taken.get(Number(sample.sample_id)) ?? new Set<number>();
      const place = (n: number, requestId: number | null) => {
        const input = inputFor(sample, n);
        // The collector line is composed once here and reused for the sort;
        // composeLabel below recomputes it identically for the snapshot.
        toMint.push({
          sample,
          input,
          specimen_number: n,
          collector: composeLabel(input, "").collector,
          // A row a canceled run left behind is re-adopted, above the count too.
          specimen_id: orphans.get(Number(sample.sample_id))?.get(n) ?? null,
          reprint: null,
          reprint_request_id: null,
          recipient: null,
          request_id: requestId,
        });
        have.add(n);
      };
      // The request's places first (beeline-3vs.10), so a declared place
      // among them prints as the request's: a count that rose before this
      // run takes the requested bees in only in that nothing is minted past
      // the request's place.
      for (const q of requestsOf.get(Number(sample.sample_id)) ?? []) {
        for (let n = q.count_seen + 1; n <= q.through_place; n++) if (!have.has(n)) place(n, q.request_id);
      }
      // Then the declared places, 1..count, unless only a request brings
      // the sample here (a settled season's sample nobody released).
      const count = Number(sample.specimen_count);
      if (Number(sample.declared_pending) > 0) {
        for (let n = 1; n <= count; n++) if (!have.has(n)) place(n, null);
      }
    }
    // A reprint is composed from the record as it stands, as a new label is
    // (Peter, 2026-10-30): for a lost label that is what printed, since a
    // printed sample stops following iNaturalist, and for a corrected record
    // it is the correction (gh-17). Where it reads differently from the last
    // label Beeline printed, the proofer is told which lines.
    const reprints: Pending[] = reprintRows.map((r) => {
      const sample = sampleById.get(Number(r.sample_id))!;
      const input = inputFor(sample, Number(r.specimen_number));
      const text = composeLabel(input, r.field_number);
      const lines = [
        ["location", text.location, r.location_text],
        ["coordinates", text.coordinates, r.coordinates_text],
        ["date", text.date, r.date_text],
        ["collector", text.collector, r.collector_text],
        ["method", text.method, r.method_text],
      ] as const;
      const differs =
        r.location_text === null ? [] : lines.filter(([, now, then]) => now !== then).map(([line]) => line);
      return {
        sample,
        input,
        specimen_number: Number(r.specimen_number),
        collector: text.collector,
        specimen_id: Number(r.specimen_id),
        reprint: { field_number: r.field_number, differs },
        reprint_request_id: Number(r.reprint_request_id),
        recipient:
          r.send_to_person_id !== null && Number(r.send_to_person_id) !== Number(sample.primary_id)
            ? Number(r.send_to_person_id)
            : null,
        request_id: null,
      };
    });
    const sheetOrder = (a: Pending, b: Pending) =>
      a.collector.localeCompare(b.collector) ||
      a.sample.primary_id - b.sample.primary_id ||
      a.input.date_start.getTime() - b.input.date_start.getTime() ||
      compareNatural(a.sample.sample_number, b.sample.sample_number) ||
      a.specimen_number - b.specimen_number;
    toMint.sort(sheetOrder);
    // The reprints for their collectors come first, then those going to
    // someone else, a person's together and in the usual order within them.
    reprints.sort(
      (a, b) =>
        Number(a.recipient !== null) - Number(b.recipient !== null) ||
        (a.recipient ?? 0) - (b.recipient ?? 0) ||
        sheetOrder(a, b),
    );

    const [run] = await rows<{ entity_id: number }>(
      conn,
      `INSERT INTO print_run (atlas_id, prepared_by, prepared_at)
       VALUES ($1, $2, CAST($3 AS TIMESTAMPTZ)) RETURNING entity_id`,
      [opts.atlasId, opts.personId, nowSql],
    );
    const printRunId = Number(run!.entity_id);
    // A person's run says whose it is, in the transaction that prepares it.
    if (queuePersonId !== null) {
      await conn.run(`INSERT INTO print_run_person (print_run_id, person_id) VALUES ($1, $2)`, [printRunId, queuePersonId]);
    }

    let number = await nextFieldNumber(conn, now);
    // The reprints are set off from the new labels by one blank cell, the gap
    // between two collectors, rather than a fresh sheet (Peter, 2026-10-30).
    // A label going to someone else is cut apart by who gets it, not by whose
    // sample it is, so the sheets can be divided into the envelopes.
    const laidOut = layoutSheets([...toMint, ...reprints], (l) =>
      l.recipient !== null ? `to ${l.recipient}` : `${l.reprint === null ? "new" : "reprint"} ${l.collector}`,
    );

    // Written in bulk, not label by label: three statements per label was
    // seven seconds for 5,411 labels on a workstation and minutes on the
    // sandbox's two shared threads, all of it inside one transaction holding
    // the print lock (found demonstrating it, 2026-09-18). New specimens get
    // their ids drawn up front, so every row of all three tables is known
    // before anything is inserted and each table takes a handful of
    // multi-row statements.
    const fresh = laidOut.filter((l) => l.label.specimen_id === null).length;
    const drawn = (
      await rows<{ id: number }>(conn, `SELECT nextval('entity_id_seq') AS id FROM range(${fresh})`)
    ).map((r) => Number(r.id));
    let sheets = 0;
    const samples = new Set<number>();
    const specimenRows: unknown[][] = [];
    const adoptRows: unknown[][] = [];
    const registryRows: unknown[][] = [];
    const labelRows: unknown[][] = [];
    const additionalRows: unknown[][] = [];
    for (const { label, sheet, cell } of laidOut) {
      // A reprint carries the number it has; only a first print mints one,
      // and having no registry row in this run is what makes a label a
      // reprint (printed_label_reprint, schema/101).
      const fieldNumber = label.reprint?.field_number ?? String(number++).padStart(8, "0");
      const text = composeLabel(label.input, fieldNumber);
      const differs = label.reprint?.differs ?? [];
      const warnings =
        differs.length === 0
          ? text.warnings
          : [text.warnings, `reprint differs from its last label: ${differs.join(", ")}`]
              .filter((w) => w !== null)
              .join("; ");
      let specimenId: number;
      if (label.reprint !== null) {
        specimenId = label.specimen_id!;
      } else if (label.specimen_id === null) {
        specimenId = drawn.shift()!;
        specimenRows.push([specimenId, label.sample.sample_id, label.specimen_number, fieldNumber, nowSql]);
      } else {
        specimenId = label.specimen_id;
        adoptRows.push([specimenId, fieldNumber]);
      }
      if (label.reprint === null) registryRows.push([fieldNumber, printRunId, specimenId, nowSql]);
      if (label.request_id !== null) additionalRows.push([label.request_id, printRunId, specimenId]);
      labelRows.push([
        printRunId,
        specimenId,
        sheet,
        cell,
        text.location,
        text.coordinates,
        text.date,
        text.collector,
        text.method,
        text.number,
        label.input.latitude,
        label.input.longitude,
        label.input.elevation_m,
        label.input.date_start.toISOString().slice(0, 10),
        label.input.date_end.toISOString().slice(0, 10),
        label.input.locality,
        label.input.county,
        label.input.state_province,
        label.input.country,
        warnings,
        label.reprint_request_id,
      ]);
      sheets = Math.max(sheets, sheet);
      samples.add(label.sample.sample_id);
    }
    await insertMany(
      conn,
      `INSERT INTO specimen (entity_id, sample_id, specimen_number, field_number, created_at)`,
      ["", "", "", "", "TIMESTAMPTZ"],
      specimenRows,
    );
    if (adoptRows.length > 0) {
      await conn.run(`CREATE OR REPLACE TEMP TABLE freeze_adopt (specimen_id INTEGER, field_number TEXT)`);
      await insertMany(conn, `INSERT INTO freeze_adopt (specimen_id, field_number)`, ["", ""], adoptRows);
      await conn.run(
        `UPDATE specimen SET field_number = a.field_number FROM freeze_adopt a WHERE specimen.entity_id = a.specimen_id`,
      );
      await conn.run(`DROP TABLE freeze_adopt`);
    }
    await insertMany(
      conn,
      `INSERT INTO minted_field_number (field_number, print_run_id, specimen_id, minted_at)`,
      ["", "", "", "TIMESTAMPTZ"],
      registryRows,
    );
    await insertMany(
      conn,
      `INSERT INTO printed_label (
         print_run_id, specimen_id, sheet, cell,
         location_text, coordinates_text, date_text, collector_text, method_text, number_text,
         latitude, longitude, elevation_m, date_start, date_end,
         locality, county, state_province, country, warnings, reprint_request_id)`,
      ["", "", "", "", "", "", "", "", "", "", "", "", "INTEGER", "DATE", "DATE", "TEXT", "TEXT", "TEXT", "TEXT", "TEXT", "INTEGER"],
      labelRows,
    );
    // Which specimens each request made, so the request reads as answered
    // while this run is live (additional_specimen_request_state, schema/117).
    await insertMany(
      conn,
      `INSERT INTO additional_specimen_label (request_id, print_run_id, specimen_id)`,
      ["", "", ""],
      additionalRows,
    );
    await conn.run(`DROP TABLE IF EXISTS freeze_scope`);
    await conn.run(`DROP TABLE IF EXISTS freeze_reprint`);
    await conn.run(`DROP TABLE IF EXISTS freeze_samples`);
    await opts.beforeCommit?.(conn);
    await conn.run("COMMIT");
    return {
      printRunId,
      labels: laidOut.length,
      reprints: reprints.length,
      additional: additionalRows.length,
      samples: samples.size,
      sheets,
      heldForElevation: heldIds.size,
    };
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
}

export type PrintRunState = "prepared" | "approved" | "printed" | "mailed" | "canceled";

export async function runState(conn: DuckDBConnection, printRunId: number): Promise<PrintRunState | null> {
  const [row] = await rows<{ state: PrintRunState }>(
    conn,
    `SELECT state FROM print_run_state WHERE print_run_id = $1`,
    [printRunId],
  );
  return row?.state ?? null;
}

export class PrintRunTransitionError extends Error {
  constructor(
    public readonly printRunId: number,
    public readonly from: PrintRunState | null,
    public readonly to: PrintRunState,
  ) {
    super(`print run ${printRunId} is ${from ?? "missing"}; cannot mark it ${to}`);
  }
}

interface TransitionOptions {
  personId: number;
  now?: Date;
  note?: string | null;
}

async function transition(
  conn: DuckDBConnection,
  printRunId: number,
  from: PrintRunState,
  to: Exclude<PrintRunState, "prepared" | "canceled">,
  opts: TransitionOptions,
  /** Also record the run as mailed in the same UPDATE: nothing is posted (see runKeptByPrinter). */
  alsoMailed = false,
): Promise<void> {
  const state = await runState(conn, printRunId);
  if (state !== from) throw new PrintRunTransitionError(printRunId, state, to);
  const nowSql = (opts.now ?? new Date()).toISOString();
  await conn.run(
    `UPDATE print_run SET ${to}_by = $1, ${to}_at = CAST($2 AS TIMESTAMPTZ),
                          ${alsoMailed ? "mailed_by = $1, mailed_at = CAST($2 AS TIMESTAMPTZ)," : ""}
                          note = coalesce($3, note)
      WHERE entity_id = $4`,
    [opts.personId, nowSql, opts.note ?? null, printRunId],
  );
}

/**
 * Whether every label in a run goes to the person whose print queue it
 * prints (beeline-h35m): the view print_run_all_to_person states the rule
 * (each label's recipient, the person its request names or else the sample's
 * primary collector, is that person). Then the labels are in the printer's
 * hands when they print and nothing is posted, so marking the run printed
 * also marks it mailed, but only when the person marking it printed is the one
 * it was prepared for: if another admin prints it, the labels still have to
 * reach that person, so it keeps its mailed step. A run for one person that
 * holds any label for someone else keeps its mailed step, and so does every run
 * with no such row.
 */
export async function runKeptByPrinter(conn: DuckDBConnection, printRunId: number, printedBy?: number): Promise<boolean> {
  const [row] = await rows<{ n: bigint }>(
    conn,
    `SELECT count(*) AS n FROM print_run_all_to_person WHERE print_run_id = $1 AND (CAST($2 AS INTEGER) IS NULL OR person_id = CAST($2 AS INTEGER))`,
    [printRunId, printedBy ?? null],
  );
  return Number(row?.n ?? 0) > 0;
}

/** Proofed and good to print. */
export const approveRun = (conn: DuckDBConnection, id: number, opts: TransitionOptions) =>
  withPrintRunLock(() => transition(conn, id, "prepared", "approved", opts));

/** The labels are on paper: from here the samples are locked (printed_sample). */
export const markPrinted = (conn: DuckDBConnection, id: number, opts: TransitionOptions) =>
  withPrintRunLock(async () => transition(conn, id, "approved", "printed", opts, await runKeptByPrinter(conn, id, opts.personId)));

/** The envelopes went out. */
export const markMailed = (conn: DuckDBConnection, id: number, opts: TransitionOptions) =>
  withPrintRunLock(() => transition(conn, id, "printed", "mailed", opts));

/**
 * Cancel an unprinted run. Nothing is deleted (schema/117 says why the
 * engine will not let it be, and why a half-done cancel would be worse than
 * none): the labels stay as the record of what was prepared and never
 * printed, the specimens keep their rows with the field number cleared, and
 * every number the run minted is burned — its registry row loses its
 * specimen and is never reissued. individuated_specimen takes the specimens
 * back out of the count, the samples are pending again, and the next run's
 * freeze re-adopts the rows. Refuses a run that has printed, and a run any
 * of whose specimens carries a determination, which should not happen before
 * printing and would be orphaned from its number if it had.
 */
export const cancelRun = (conn: DuckDBConnection, id: number, opts: TransitionOptions) =>
  withPrintRunLock(async () => {
    const state = await runState(conn, id);
    if (state !== "prepared" && state !== "approved") throw new PrintRunTransitionError(id, state, "canceled");
    await conn.run("BEGIN TRANSACTION");
    try {
      const [determinedRow] = await rows<{ determined: number }>(
        conn,
        `SELECT count(*) AS determined FROM determination d
          WHERE d.specimen_id IN (SELECT specimen_id FROM minted_field_number WHERE print_run_id = $1)`,
        [id],
      );
      const determined = Number(determinedRow?.determined ?? 0);
      if (determined > 0) {
        throw new PrintRunRefused({ code: "determined", printRunId: id, specimens: determined });
      }
      // field_number is unindexed, so this UPDATE is allowed on a row the
      // run's labels reference (duckdb/duckdb#20246); the registry rows are
      // referenced by nothing.
      await conn.run(
        `UPDATE specimen SET field_number = NULL
          WHERE entity_id IN (SELECT specimen_id FROM minted_field_number WHERE print_run_id = $1)`,
        [id],
      );
      await conn.run(`UPDATE minted_field_number SET specimen_id = NULL WHERE print_run_id = $1`, [id]);
      const nowSql = (opts.now ?? new Date()).toISOString();
      await conn.run(
        `UPDATE print_run SET canceled_by = $1, canceled_at = CAST($2 AS TIMESTAMPTZ), note = coalesce($3, note)
          WHERE entity_id = $4`,
        [opts.personId, nowSql, opts.note ?? null, id],
      );
      await conn.run("COMMIT");
    } catch (err) {
      await conn.run("ROLLBACK");
      throw err;
    }
  });

/**
 * What a reprint request names (gh-218): one specimen, from its page, or the
 * specimens ticked on the specimens listing (beeline-1kb.23). Reprinting is
 * specimen by specimen (Peter, 2026-11-06): a whole sample's labels are
 * asked for again by ticking its specimens.
 */
export type ReprintTarget = { specimenId: number } | { specimenIds: readonly number[] };

/**
 * Who a reprint request asks the label to go to: the sample's collector, a
 * named person, or by_season, the default, which is settled for each
 * specimen as the request is written. For a sample from a settled season
 * (settled_sample) the label goes to the admin who marks it, since its bees
 * have been turned in; for one from an active season it goes to its
 * collector. Nothing else about the sample counts, a release for printing
 * included (Peter, 2026-12-04). What is stored is the person's id, or NULL
 * for the collector (reprint_request.send_to_person_id).
 *
 * print_myself (beeline-h35m) is for an admin who prints the labels
 * themselves: the label goes to the admin, as `{ personId }` of the admin
 * would, and the request is also put in the admin's print queue
 * (print_queue_event), in the same transaction, so their own run takes it
 * and the program's run does not.
 */
export type ReprintSendTo = "collector" | "by_season" | "print_myself" | { personId: number };

export interface ReprintOptions {
  personId: number;
  /** Who the label goes to; by_season when left out. */
  sendTo?: ReprintSendTo;
  /** Optional: a quick choice, or nothing (Peter, 2026-10-30). */
  reason?: ReprintReason | null;
  note?: string | null;
  now?: Date;
}

/**
 * The target as a predicate on `sp` and its one parameter. A list travels as
 * one comma-joined string of integers, so every target binds exactly $1 and
 * nothing a caller sends is ever spliced into the SQL.
 */
function targetWhere(target: ReprintTarget): { sql: string; id: number | string } {
  if ("specimenId" in target) return { sql: "sp.entity_id = $1", id: target.specimenId };
  if (!target.specimenIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error("specimen ids must be positive integers");
  }
  return {
    sql: "CAST(sp.entity_id AS TEXT) IN (SELECT unnest(string_split($1, ',')))",
    id: target.specimenIds.join(","),
  };
}

/** Why a specimen's label cannot be marked for reprint now (REPRINT_BLOCKER). */
export type ReprintBlocker = "unnumbered" | "asked" | "printing";

/**
 * Why the specimen `sp` cannot be marked for reprint now, or NULL when it
 * can: it has no number to print, a reprint is already waiting, or a run
 * that has not printed yet holds a label for it. The one statement of the
 * rule, read by the writer below and by every page that offers the action
 * (the specimen and sample pages, the specimens listing), so a form is
 * offered exactly where pressing it would work. The first that applies
 * wins, so each specimen has one reason.
 */
export const REPRINT_BLOCKER = `CASE
  WHEN sp.field_number IS NULL THEN 'unnumbered'
  WHEN EXISTS (SELECT 1 FROM pending_reprint p WHERE p.specimen_id = sp.entity_id) THEN 'asked'
  WHEN EXISTS (SELECT 1 FROM printed_label pl JOIN print_run r ON r.entity_id = pl.print_run_id
               WHERE pl.specimen_id = sp.entity_id AND r.canceled_at IS NULL AND r.printed_at IS NULL) THEN 'printing'
END`;

/**
 * Ask for labels to be printed again. A specimen can be asked for when it has
 * a number to print, nothing is already asked for it, and no run that has
 * not printed yet holds a label for it — that run is about to print one, and
 * if it is the wrong one the answer is to cancel it. For a sample, every
 * specimen that can be asked for is, and the rest are left as they are; the
 * refusal comes only when none can. Behind the print-run lock, so a request
 * is wholly before or wholly after any freeze: pending_reprint compares the
 * request's instant with the run's.
 */
export const requestReprint = async (conn: DuckDBConnection, target: ReprintTarget, opts: ReprintOptions) => {
  const { requested, of, toCollector, toSomeoneElse } = await requestReprints(conn, [{ target, sendTo: opts.sendTo }], opts);
  return { requested, of, toCollector, toSomeoneElse };
};

/** One group of a request that has several: its own specimens and its own recipient. */
export interface ReprintGroup {
  target: ReprintTarget;
  /** Who this group's labels go to; by_season when left out. */
  sendTo?: ReprintSendTo;
}

/**
 * Ask for several groups of labels at once, each with its own recipient
 * (beeline-k039). One lock, one transaction and one `requested_at` for all
 * of them, so a failure part way cannot leave one group marked, and the
 * instant names the request as a whole. Every recipient is checked before
 * anything is written. A group with nothing left to mark is counted, not
 * refused; the refusal comes only when no group had anything to mark. A
 * specimen in two groups is marked by the first and counted as asked by the
 * second. `beforeCommit` runs inside the transaction after the last group,
 * and a failure in it undoes them all.
 */
export const requestReprints = (
  conn: DuckDBConnection,
  groups: readonly ReprintGroup[],
  opts: Omit<ReprintOptions, "sendTo"> & { beforeCommit?: (conn: DuckDBConnection) => Promise<void> },
) =>
  withPrintRunLock(async () => {
    const wheres = groups.map((g) => targetWhere(g.target));
    const sendTos = groups.map((g) => g.sendTo ?? "by_season");
    // A recipient nobody knows is refused before anything is written.
    for (const sendTo of sendTos) {
      if (typeof sendTo === "object") {
        const safe = Number.isSafeInteger(sendTo.personId);
        const [known] = safe ? await rows<{ n: bigint }>(conn, `SELECT count(*) AS n FROM person WHERE entity_id = $1`, [sendTo.personId]) : [];
        if (!safe || Number(known?.n ?? 0) === 0) {
          throw new Error(`no person ${String(sendTo.personId)} to send the reprint to`);
        }
      } else if (sendTo !== "collector" && sendTo !== "by_season" && sendTo !== "print_myself") {
        throw new Error(`unknown send_to: ${String(sendTo)}`);
      }
    }
    const at = (opts.now ?? new Date()).toISOString();
    const sum = { total: 0, unnumbered: 0, asked: 0, printing: 0, can: 0, toSomeoneElse: 0, written: 0, queued: 0 };
    await conn.run("BEGIN TRANSACTION");
    try {
      for (const [i, where] of wheres.entries()) {
        const sendTo = sendTos[i]!;
        const [counts] = await rows<{ total: bigint; unnumbered: bigint; asked: bigint; printing: bigint; can: bigint }>(
          conn,
          `SELECT count(*) AS total,
                  count(*) FILTER (WHERE blocker = 'unnumbered') AS unnumbered,
                  count(*) FILTER (WHERE blocker = 'asked') AS asked,
                  count(*) FILTER (WHERE blocker = 'printing') AS printing,
                  count(*) FILTER (WHERE blocker IS NULL) AS can
           FROM (SELECT ${REPRINT_BLOCKER} AS blocker FROM specimen sp WHERE ${where.sql}) t`,
          [where.id],
        );
        sum.total += Number(counts?.total ?? 0);
        sum.unnumbered += Number(counts?.unnumbered ?? 0);
        sum.asked += Number(counts?.asked ?? 0);
        sum.printing += Number(counts?.printing ?? 0);
        const can = Number(counts?.can ?? 0);
        if (can === 0) continue;
        sum.can += can;
        const written = await rows<{ entity_id: number }>(
          conn,
          `INSERT INTO reprint_request (specimen_id, requested_by, requested_at, reason, note, send_to_person_id)
           SELECT sp.entity_id, $2, CAST($3 AS TIMESTAMPTZ), $4, $5,
                  CASE WHEN CAST($6 AS TEXT) = 'collector' THEN NULL
                       WHEN CAST($6 AS TEXT) = 'print_myself' THEN $2
                       WHEN CAST($6 AS TEXT) = 'by_season'
                         THEN CASE WHEN EXISTS (SELECT 1 FROM settled_sample ss WHERE ss.sample_id = sp.sample_id)
                                   THEN $2 END
                       ELSE TRY_CAST($6 AS INTEGER) END
           FROM specimen sp
           WHERE ${where.sql} AND (${REPRINT_BLOCKER}) IS NULL
           RETURNING entity_id`,
          [
            where.id,
            opts.personId,
            at,
            opts.reason ?? null,
            opts.note ?? null,
            typeof sendTo === "object" ? String(sendTo.personId) : sendTo,
          ],
        );
        // Counted as the sheets will treat them: a label sent to a person who is
        // its own sample's primary collector goes to its collector
        // (printed_label_recipient states the rule for stored labels).
        const ids = written.map((w) => w.entity_id).join(",");
        const [else_] = await rows<{ n: bigint }>(
          conn,
          `SELECT count(*) AS n
           FROM reprint_request q
           JOIN specimen sp ON sp.entity_id = q.specimen_id
           WHERE CAST(q.entity_id AS TEXT) IN (SELECT unnest(string_split($1, ',')))
             AND q.send_to_person_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM sample_primary_collector pc WHERE pc.sample_id = sp.sample_id AND pc.person_id = q.send_to_person_id)`,
          [ids],
        );
        sum.toSomeoneElse += Number(else_?.n ?? 0);
        sum.written += written.length;
        // The admin prints these themselves: they go in the admin's own print queue.
        if (sendTo === "print_myself" && written.length > 0) {
          await conn.run(
            `INSERT INTO print_queue_event (person_id, reprint_request_id, decided_by, decided_at)
             SELECT $2, q.entity_id, $2, CAST($3 AS TIMESTAMPTZ)
             FROM reprint_request q
             WHERE CAST(q.entity_id AS TEXT) IN (SELECT unnest(string_split($1, ',')))`,
            [ids, opts.personId, at],
          );
          sum.queued += written.length;
        }
      }
      if (sum.can === 0) {
        throw new PrintRunRefused({
          code: "reprint_refused",
          specimens: sum.total,
          unnumbered: sum.unnumbered,
          asked: sum.asked,
          printing: sum.printing,
        });
      }
      await opts.beforeCommit?.(conn);
      await conn.run("COMMIT");
    } catch (err) {
      await conn.run("ROLLBACK");
      throw err;
    }
    return {
      requested: sum.can,
      of: sum.total,
      toCollector: sum.written - sum.toSomeoneElse,
      toSomeoneElse: sum.toSomeoneElse,
      /** Of the labels marked, how many went into the admin's own print queue. */
      toMyQueue: sum.queued,
      /** The specimens not marked, by the reason (REPRINT_BLOCKER). */
      unnumbered: sum.unnumbered,
      asked: sum.asked,
      printing: sum.printing,
      /** The one instant every row of this request carries. */
      requestedAt: at,
    };
  });

/**
 * Take back requests no run has taken yet. One a run has taken is answered:
 * to stop that label, cancel the run, which puts the request back here.
 * Withdrawing nothing is not an error — the request may have been taken or
 * withdrawn by someone else between the page and the press — and the count
 * says what happened.
 */
export const withdrawReprint = (conn: DuckDBConnection, target: ReprintTarget, opts: ReprintOptions) =>
  withPrintRunLock(async () => {
    const where = targetWhere(target);
    const [row] = await rows<{ n: bigint }>(
      conn,
      `SELECT count(*) AS n FROM pending_reprint p JOIN specimen sp ON sp.entity_id = p.specimen_id WHERE ${where.sql}`,
      [where.id],
    );
    await conn.run(
      `UPDATE reprint_request SET withdrawn_by = $2, withdrawn_at = CAST($3 AS TIMESTAMPTZ)
        WHERE entity_id IN (
          SELECT p.reprint_request_id FROM pending_reprint p JOIN specimen sp ON sp.entity_id = p.specimen_id
          WHERE ${where.sql})`,
      [where.id, opts.personId, (opts.now ?? new Date()).toISOString()],
    );
    return { withdrawn: Number(row?.n ?? 0) };
  });

/** What a move did: how many were moved, and how many were left, by the reason. */
export interface QueueMove {
  /** Reprints moved. */
  moved: number;
  /** Samples moved (their own labels, not reprints). */
  samplesMoved: number;
  /** Not waiting for a run: a run has taken it, or it was withdrawn. */
  taken: number;
  /** Already where the move would put it. */
  alreadyThere: number;
  /** A hand-back (`fromPersonId`): it is no longer in that person's queue, because it was moved or put back since the list was read. */
  elsewhere: number;
  /** Moving into a person's queue: it is in another person's queue, which only that person or a hand-back may empty. */
  inOthersQueue: number;
  /** A sample put in a queue that has no labels waiting (SAMPLE_QUEUE_BLOCKER), or is not a sample at all. */
  noLabels: number;
  /** A sample from a settled season that staff have not released, which queueing never releases. */
  notReleased: number;
  /** A sample whose labels are in a prepared run that has not printed. */
  inRun: number;
}

/** Why a sample's labels cannot be put in a print queue now (SAMPLE_QUEUE_BLOCKER). */
export type SampleQueueBlocker = "no_labels" | "not_released" | "printing";

/**
 * Why the sample whose id the SQL expression `sampleId` gives cannot be put in
 * a print queue now, or NULL when it can: it has no labels waiting (and, if its
 * season has settled and it was never released, that is why: queueing never
 * releases), or a run that has not printed already holds its labels. The one
 * statement of the rule, read by the writer and by the sample page that offers
 * the action, so the button is offered exactly where pressing it would work.
 * A settled sample with an open additional-specimens request has labels
 * waiting (sample_labels_waiting) and can be queued: they print in any season.
 * A flag or a place not worked out yet does not refuse it: the queue shows the
 * sample as held and says why.
 */
export const SAMPLE_QUEUE_BLOCKER = (sampleId: string) => `CASE
  WHEN NOT EXISTS (SELECT 1 FROM sample_labels_waiting w WHERE w.sample_id = ${sampleId})
    THEN CASE WHEN EXISTS (SELECT 1 FROM settled_unreleased_sample u WHERE u.sample_id = ${sampleId}) THEN 'not_released' ELSE 'no_labels' END
  WHEN EXISTS (SELECT 1 FROM sample_label_in_progress p WHERE p.sample_id = ${sampleId} AND p.printing_count > 0) THEN 'printing'
END`;

/**
 * Put waiting reprints, and samples' own labels, in a person's print queue, or
 * back in the regular run (beeline-h35m): one print_queue_event per request or
 * sample, the request or sample itself untouched. `toPersonId` null puts them
 * back. Only requests waiting for a run (pending_reprint) are moved. A
 * request or sample already where it is asked to go is left alone and counted,
 * and so is one in another person's queue when the move is into a person's
 * queue: taking it would silently leave that person's run one label short.
 * Any admin may put someone else's queued reprint or sample back in the
 * regular run (toPersonId null), as the owner or a hand-back does. A sample put
 * in a queue must have labels waiting, be released if its season has settled,
 * and have no labels in a run that has not printed (SAMPLE_QUEUE_BLOCKER); the
 * ones that do not are counted by their reason, and queueing never releases a
 * sample. A hand-back names `fromPersonId`, and only requests and samples
 * still in that person's queue under the lock are moved, since the list it was
 * made from may be out of date. Behind the print-run lock, so a move is wholly
 * before or wholly after any freeze. Who may move what is the caller's to
 * decide.
 */
export const moveReprintsToQueue = (
  conn: DuckDBConnection,
  requestIds: readonly number[],
  opts: { toPersonId: number | null; decidedBy: number; note?: string | null; now?: Date; sampleIds?: readonly number[]; fromPersonId?: number },
) =>
  withPrintRunLock(async (): Promise<QueueMove> => {
    const sampleIds = opts.sampleIds ?? [];
    if (!requestIds.every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error("reprint request ids must be positive integers");
    if (!sampleIds.every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error("sample ids must be positive integers");
    if (opts.toPersonId !== null) {
      const [known] = await rows<{ n: bigint }>(conn, `SELECT count(*) AS n FROM person WHERE entity_id = $1`, [opts.toPersonId]);
      if (Number(known?.n ?? 0) === 0) throw new PrintRunRefused({ code: "queue_person_unknown", personId: opts.toPersonId });
    }
    const asked = [...new Set(requestIds)];
    const askedSamples = [...new Set(sampleIds)];
    const at = (opts.now ?? new Date()).toISOString();
    await conn.run("BEGIN TRANSACTION");
    try {
      const result: QueueMove = { moved: 0, samplesMoved: 0, taken: 0, alreadyThere: 0, inOthersQueue: 0, elsewhere: 0, noLabels: 0, notReleased: 0, inRun: 0 };
      // Where something is and whether it may go to `toPersonId`: counted into the reason it cannot.
      const decide = (queue: number | null): "move" | null => {
        if (opts.fromPersonId !== undefined && queue !== opts.fromPersonId) result.elsewhere++;
        else if (queue === opts.toPersonId) result.alreadyThere++;
        else if (opts.toPersonId !== null && queue !== null) result.inOthersQueue++;
        else return "move";
        return null;
      };
      const where = await rows<{ reprint_request_id: number; queue_person_id: number | null }>(
        conn,
        `SELECT p.reprint_request_id, q.person_id AS queue_person_id
         FROM pending_reprint p LEFT JOIN reprint_queue_person q ON q.reprint_request_id = p.reprint_request_id
         WHERE CAST(p.reprint_request_id AS TEXT) IN (SELECT unnest(string_split($1, ',')))`,
        [asked.join(",")],
      );
      result.taken = asked.length - where.length;
      const eligible: number[] = [];
      for (const w of where) {
        if (decide(w.queue_person_id === null ? null : Number(w.queue_person_id)) === "move") eligible.push(Number(w.reprint_request_id));
      }
      if (eligible.length > 0) {
        await conn.run(
          `INSERT INTO print_queue_event (person_id, reprint_request_id, decided_by, decided_at, note)
           SELECT $2, p.reprint_request_id, $3, CAST($4 AS TIMESTAMPTZ), $5
           FROM pending_reprint p
           WHERE CAST(p.reprint_request_id AS TEXT) IN (SELECT unnest(string_split($1, ',')))`,
          [eligible.join(","), opts.toPersonId, opts.decidedBy, at, opts.note ?? null],
        );
        result.moved = eligible.length;
      }
      if (askedSamples.length > 0) {
        // The blocker is worked out only for a move into a queue: a sample can always be put back.
        const found = await rows<{ sample_id: number; queue_person_id: number | null; blocker: SampleQueueBlocker | null }>(
          conn,
          `SELECT s.entity_id AS sample_id, q.person_id AS queue_person_id,
                  ${opts.toPersonId === null ? "CAST(NULL AS TEXT)" : SAMPLE_QUEUE_BLOCKER("s.entity_id")} AS blocker
           FROM sample s LEFT JOIN sample_queue_person q ON q.sample_id = s.entity_id
           WHERE CAST(s.entity_id AS TEXT) IN (SELECT unnest(string_split($1, ',')))`,
          [askedSamples.join(",")],
        );
        result.noLabels += askedSamples.length - found.length;
        const samplesToMove: number[] = [];
        for (const f of found) {
          if (decide(f.queue_person_id === null ? null : Number(f.queue_person_id)) !== "move") continue;
          if (f.blocker === "no_labels") result.noLabels++;
          else if (f.blocker === "not_released") result.notReleased++;
          else if (f.blocker === "printing") result.inRun++;
          else samplesToMove.push(Number(f.sample_id));
        }
        if (samplesToMove.length > 0) {
          await conn.run(
            `INSERT INTO print_queue_event (person_id, sample_id, decided_by, decided_at, note)
             SELECT $2, s.entity_id, $3, CAST($4 AS TIMESTAMPTZ), $5
             FROM sample s
             WHERE CAST(s.entity_id AS TEXT) IN (SELECT unnest(string_split($1, ',')))`,
            [samplesToMove.join(","), opts.toPersonId, opts.decidedBy, at, opts.note ?? null],
          );
          result.samplesMoved = samplesToMove.length;
        }
      }
      await conn.run("COMMIT");
      return result;
    } catch (err) {
      await conn.run("ROLLBACK");
      throw err;
    }
  });
