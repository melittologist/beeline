import type { DuckDBConnection } from "@duckdb/node-api";
import { pathToFileURL } from "node:url";
import {
  formatHost,
  formatPoint,
  NO_HOST,
  parseHost,
  parsePoint,
  parseSampleRef,
  waivedRule,
  type OverlayPoint,
  type SampleOverlayRow,
} from "./sample-overlay.js";

/**
 * Apply staff decisions about samples to the store (src/sample-overlay.ts).
 * Runs at the end of observation promotion, after minting and the free link
 * have set every observation id a row can name, so a rebuilt store carries
 * every decision forward — and again in-process when the sample page records
 * one, so an edit is live without a rebuild.
 *
 * Nothing here guesses. A reference that names no sample, or two, is
 * returned as an unresolved row for a human to look at, never applied to the
 * nearest plausible one.
 */

export interface UnresolvedSampleRow {
  sample_ref: string;
  field: string;
  reason: string;
}

export interface ApplySampleResult {
  applied: number;
  unresolved: UnresolvedSampleRow[];
}

const rows = async (conn: DuckDBConnection, sql: string, params: unknown[] = []) =>
  (await (await conn.run(sql, params as never)).getRows()) as unknown[][];

/**
 * What the observation yields for this sample right now — the merge base a
 * new override records, and the value a removed override hands the sample
 * back to. Null where there is no observation, or it yields nothing.
 */
export async function observationLocalityOf(conn: DuckDBConnection, sampleId: number): Promise<string | null> {
  const r = await rows(
    conn,
    `SELECT loc.locality FROM sample s
     LEFT JOIN observation_locality loc ON loc.inat_id = s.inat_observation_id
     WHERE s.entity_id = $1`,
    [sampleId],
  );
  const v = r[0]?.[0];
  return v === null || v === undefined ? null : String(v);
}

/**
 * The one sample carrying an observation, or why there is not exactly one.
 * The store admits two samples on one observation (a legacy shape,
 * sample_multi_observation's inverse), and a decision keyed by that
 * observation then names nobody rather than both. The route asks this
 * before writing the file, so an ambiguous reference is refused at the
 * form rather than persisted as a row every nightly reports and never
 * applies.
 */
export async function resolveObservationSample(
  conn: DuckDBConnection,
  inatObservationId: bigint | number | string,
): Promise<{ sampleId: number } | { problem: string }> {
  const found = await rows(conn, `SELECT entity_id FROM sample WHERE inat_observation_id = $1`, [
    BigInt(inatObservationId),
  ]);
  if (found.length === 1) return { sampleId: Number(found[0]![0]) };
  return {
    problem:
      found.length === 0
        ? `no sample carries observation ${inatObservationId}`
        : `${found.length} samples carry observation ${inatObservationId}`,
  };
}

/** Whether this store holds the old Beeline's records at all: legacy promotion makes the table, the schema does not. */
async function hasOldRecords(conn: DuckDBConnection): Promise<boolean> {
  return (await rows(conn, `SELECT 1 FROM duckdb_tables() WHERE table_name = 'legacy_specimen_number' AND NOT temporary`)).length > 0;
}

/**
 * The reference that names a sample built from old records: the id of its
 * first record, the lowest (the record whose values the sample took, as
 * promotion's arg_min over _id does). Null where this store holds no old
 * records or none of them is in this sample.
 */
export async function firstOldRecordOf(conn: DuckDBConnection, sampleId: number): Promise<string | null> {
  if (!(await hasOldRecords(conn))) return null;
  const r = await rows(conn, `SELECT min(_id) FROM legacy_specimen_number WHERE sample_id = $1`, [sampleId]);
  const v = r[0]?.[0];
  return v === null || v === undefined ? null : String(v);
}

/**
 * The sample an old record went into, or why there is none. A store with no
 * old records (one built from iNaturalist alone, or a developer's) says so
 * and applies nothing: the row waits in the file for a store that has them,
 * and the nightly reports it rather than stopping.
 */
export async function resolveOldRecordSample(
  conn: DuckDBConnection,
  legacyId: string,
): Promise<{ sampleId: number } | { problem: string }> {
  if (!(await hasOldRecords(conn))) return { problem: `this store holds no old Beeline records, so ${legacyId} names no sample` };
  const found = await rows(conn, `SELECT sample_id FROM legacy_specimen_number WHERE _id = $1`, [legacyId]);
  if (found.length === 1) return { sampleId: Number(found[0]![0]) };
  return { problem: found.length === 0 ? `no sample holds old record ${legacyId}` : `${found.length} samples hold old record ${legacyId}` };
}

/** The sample a reference names, in whichever of its two forms. */
async function resolveSampleRef(conn: DuckDBConnection, ref: NonNullable<ReturnType<typeof parseSampleRef>>) {
  return "legacy_id" in ref ? resolveOldRecordSample(conn, ref.legacy_id) : resolveObservationSample(conn, ref.inat_observation_id);
}

/**
 * The base a new coordinate override records, in the overlay's own grammar:
 * what removal will restore. Where an override already stands, its recorded
 * base — the row as it stood before any staff point — and not the current
 * row, which by then IS the earlier staff point; a second save must not make
 * the first save the thing removal goes back to (CodeRabbit on PR #99).
 * Otherwise the sample_location row as it stands. Empty where the sample
 * has no coordinates.
 */
export async function currentLocationOf(conn: DuckDBConnection, sampleId: number): Promise<string> {
  const prior = await rows(
    conn,
    `SELECT observed_latitude, observed_longitude, observed_uncertainty_m, observed_source
     FROM sample_location_override WHERE sample_id = $1`,
    [sampleId],
  );
  const p = prior[0];
  if (p !== undefined) {
    if (p[0] === null) return "";
    return formatPoint({
      latitude: Number(p[0]),
      longitude: Number(p[1]),
      coordinate_uncertainty_m: p[2] === null ? null : Number(p[2]),
      source: String(p[3]),
    });
  }
  const r = await rows(
    conn,
    `SELECT latitude, longitude, coordinate_uncertainty_m, source FROM sample_location WHERE sample_id = $1`,
    [sampleId],
  );
  const row = r[0];
  if (row === undefined) return "";
  return formatPoint({
    latitude: Number(row[0]),
    longitude: Number(row[1]),
    coordinate_uncertainty_m: row[2] === null ? null : Number(row[2]),
    source: String(row[3]),
  });
}

/** Write a point onto sample_location, keeping or inserting the row. */
async function writeLocation(conn: DuckDBConnection, sampleId: number, p: OverlayPoint, source: string): Promise<void> {
  const existing = await rows(conn, `SELECT latitude, longitude FROM sample_location WHERE sample_id = $1`, [sampleId]);
  const exists = existing.length > 0;
  // A point that moves has not been looked at by the nightly's county stamp
  // (sample_place_stamped, schema/038): a released sample waits for it again.
  // A replay of the same point, as every promotion does, leaves the record.
  if (exists && (Number(existing[0]![0]) !== p.latitude || Number(existing[0]![1]) !== p.longitude)) {
    await conn.run(`DELETE FROM sample_place_stamped WHERE sample_id = $1`, [sampleId] as never);
  }
  if (exists) {
    // The elevation is left where it is: sample_elevation_stale notices the
    // move and the derive job re-reads it (schema/170, beeline-x5c).
    await conn.run(
      `UPDATE sample_location SET latitude = $1, longitude = $2, coordinate_uncertainty_m = $3, source = $4
       WHERE sample_id = $5`,
      [p.latitude, p.longitude, p.coordinate_uncertainty_m, source, sampleId] as never,
    );
  } else {
    await conn.run(
      `INSERT INTO sample_location (sample_id, latitude, longitude, coordinate_uncertainty_m, source)
       VALUES ($1, $2, $3, $4, $5)`,
      [sampleId, p.latitude, p.longitude, p.coordinate_uncertainty_m, source] as never,
    );
  }
}

/**
 * Why a waiver on this flag cannot stand, or null if it can: the flag must be
 * a blocking rule, not one of the unwaivable (schema/050), and the waiver
 * needs a reason. The route asks this before writing the file, and the
 * applier again for rows that reach the file some other way.
 */
export async function waiverProblem(conn: DuckDBConnection, ruleName: string, reason: string): Promise<string | null> {
  const found = await rows(
    conn,
    `SELECT r.severity, EXISTS (SELECT 1 FROM qc_rule_unwaivable u WHERE u.name = r.name)
     FROM qc_rule r WHERE r.name = $1`,
    [ruleName],
  );
  const r = found[0];
  if (r === undefined) return `'${ruleName}' is not a flag`;
  if (r[0] !== "blocking") return `'${ruleName}' does not block printing, so there is nothing to waive`;
  if (r[1] === true) return `'${ruleName}' cannot be waived`;
  if (reason.trim() === "") return "a waiver needs a reason";
  return null;
}

/** The person an iNat login names, case-insensitively as the roster resolves logins; null where none. */
export async function personOfLogin(conn: DuckDBConnection, login: string): Promise<number | null> {
  const found = await rows(conn, `SELECT person_id FROM inat_account WHERE lower(login) = lower($1) LIMIT 1`, [login]);
  return found[0] === undefined ? null : Number(found[0][0]);
}

/**
 * Run `work` as one transaction when asked. A caller already inside one
 * (observation promotion applies the overlay within its own) passes false;
 * a page or an entered sample passes true, on a connection nothing else
 * writes through (src/app/locality-override.ts), so that a failure part way
 * through a save cannot leave a half-written point.
 */
async function atomically<T>(conn: DuckDBConnection, transactional: boolean, work: () => Promise<T>): Promise<T> {
  if (!transactional) return work();
  await conn.run("BEGIN TRANSACTION");
  try {
    const result = await work();
    await conn.run("COMMIT");
    return result;
  } catch (err) {
    // The failure to report is the original one, not a rollback that has
    // nothing to undo because the engine already ended the transaction.
    await conn.run("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

/**
 * Apply one `coordinates` row to a sample already resolved: set the staff
 * point, or (an empty value) take it away. Null if applied, else why not.
 * Exported because a sample entered in Beeline is named by nothing a file
 * could hold, so its point is written here directly (src/app/locality-override.ts).
 *
 * Only a sample with an observation has a removal (beeline-942): there it
 * hands back what the sample held and lets the observation be followed
 * again. A sample with none has no observation to follow, and putting back
 * what an imported or entered sample held (its place, atlas, elevation) was
 * found, in three review rounds, to need more of the past than the store
 * keeps: staff correct a wrong point by setting the right one. The callers
 * refuse a removal there; a removal row naming one is reported, not applied.
 */
export async function applyStaffPoint(
  conn: DuckDBConnection,
  sampleId: number,
  row: Pick<SampleOverlayRow, "base_value" | "value" | "reason">,
  setBy: number | null,
  /**
   * `transactional`: the write is its own transaction. `settleFinding`: delete
   * the stored finding that the old records disagreed about the point, which
   * the save itself does and a replay of the file does not (the nightly
   * would otherwise delete it again on every pass).
   */
  opts: { transactional?: boolean; settleFinding?: boolean } = {},
): Promise<string | null> {
  const transactional = opts.transactional ?? false;
  if (row.value === "") {
    // Removal restores what the row held before the override — an imported
    // point as readily as an observation's — unless the labels have printed
    // since, in which case the point on paper stays. A sample that had no
    // coordinates goes back to having none; if the observation yields some,
    // the next promotion writes them.
    const base = await rows(conn, `SELECT observed_latitude, observed_longitude, observed_uncertainty_m, observed_source
                                   FROM sample_location_override WHERE sample_id = $1`, [sampleId]);
    // The file keeps a removal row for good and every promotion replays
    // it. With no override standing it has been applied already: there
    // is nothing to take away or hand back, and the point promotion has
    // since written from the observation stays.
    if (base[0] === undefined) return null;
    await atomically(conn, transactional, async () => {
      await conn.run(`DELETE FROM sample_location_override WHERE sample_id = $1`, [sampleId] as never);
      const printed = (await rows(conn, `SELECT 1 FROM printed_sample WHERE sample_id = $1`, [sampleId])).length > 0;
      if (printed) return;
      const b = base[0]!;
      if (b[0] === null) {
        await conn.run(`DELETE FROM sample_place_stamped WHERE sample_id = $1`, [sampleId] as never);
        await conn.run(`DELETE FROM sample_location WHERE sample_id = $1`, [sampleId] as never);
      } else {
        await writeLocation(
          conn,
          sampleId,
          { latitude: Number(b[0]), longitude: Number(b[1]), coordinate_uncertainty_m: b[2] === null ? null : Number(b[2]), source: null },
          String(b[3]),
        );
      }
    });
    return null;
  }
  const p = parsePoint(row.value);
  if ("problem" in p) return p.problem;
  const base = row.base_value === "" ? null : parsePoint(row.base_value);
  const observed = base !== null && !("problem" in base) ? base : null;
  await atomically(conn, transactional, async () => {
    await conn.run(`DELETE FROM sample_location_override WHERE sample_id = $1`, [sampleId] as never);
    await conn.run(
      `INSERT INTO sample_location_override (sample_id, latitude, longitude, coordinate_uncertainty_m,
         observed_latitude, observed_longitude, observed_uncertainty_m, observed_source, set_by, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        sampleId, p.latitude, p.longitude, p.coordinate_uncertainty_m,
        observed?.latitude ?? null, observed?.longitude ?? null, observed?.coordinate_uncertainty_m ?? null,
        observed?.source ?? (observed === null ? null : "legacy_import"),
        setBy, row.reason === "" ? null : row.reason,
      ] as never,
    );
    await writeLocation(conn, sampleId, p, "staff_entry");
    // The old records' disagreement about where the sample was is answered
    // by the point staff chose, as a collector's edit answers one
    // (src/app/sample-edit.ts). There is no removal to bring it back for.
    if (opts.settleFinding === true) {
      await conn.run(
        `DELETE FROM sample_promotion_finding
         WHERE sample_id = $1 AND rule_name = 'within_sample_disagreement' AND details LIKE 'coordinates: %'`,
        [sampleId] as never,
      );
    }
  });
  return null;
}

/**
 * The base a new host override records, in the overlay's own grammar: what the
 * SAMPLE holds as its host, which is what removal will restore (beeline-hlay).
 * Where an override already stands, its recorded base, and not the current
 * row, which by then is the earlier staff host: a second save must not make
 * the first save the thing removal goes back to, as currentLocationOf does for
 * a point. Empty where the sample has no host.
 */
export async function currentHostOf(conn: DuckDBConnection, sampleId: number): Promise<string> {
  const prior = await rows(
    conn,
    `SELECT observed_host_inat_taxon_id, observed_host_rank, observed_host_name FROM sample_host_override WHERE sample_id = $1`,
    [sampleId],
  );
  const r =
    prior[0] ??
    (await rows(conn, `SELECT host_inat_taxon_id, host_rank, host_name_as_observed FROM sample WHERE entity_id = $1`, [sampleId]))[0];
  if (r === undefined) return "";
  return formatHost({
    inat_taxon_id: r[0] === null ? null : Number(r[0]),
    rank: r[1] === null ? null : String(r[1]),
    name: r[2] === null ? null : String(r[2]),
  });
}

/**
 * Apply one `host` row to a sample already resolved: set the staff host (or
 * `none`, no floral host), or, with an empty value, take it away. Null if
 * applied, else why not. Delete-then-insert, as the locality's is.
 *
 * Removal gives the sample back the host it held before staff set one (the
 * override's recorded base), then applies the follow rule's two statements to
 * it (ingest/mint-samples.sql), now rather than at the next nightly. The base
 * has to be restored first: the follow rule writes only while the observation
 * names a plant, so on an observation that names none the staff host would
 * otherwise stay on the sample with nothing recording that staff set it. A
 * removal row replayed with no override standing has been applied already.
 * Printing makes no difference: no label carries the host.
 */
export async function applyStaffHost(
  conn: DuckDBConnection,
  sampleId: number,
  row: Pick<SampleOverlayRow, "base_value" | "value" | "reason">,
  setBy: number | null,
  /** `transactional`: the write is its own transaction, as a staff point's is; promotion, which is inside one, passes false. */
  opts: { transactional?: boolean } = {},
): Promise<string | null> {
  const transactional = opts.transactional ?? false;
  if (row.value === "") {
    const held = await rows(
      conn,
      `SELECT observed_host_inat_taxon_id, observed_host_rank, observed_host_name FROM sample_host_override WHERE sample_id = $1`,
      [sampleId],
    );
    const b = held[0];
    if (b === undefined) return null;
    // The sample first and the override last, in one transaction: a failure part
    // way leaves the override standing, and the sample as it was.
    await atomically(conn, transactional, async () => {
      await writeHost(conn, sampleId, {
        inat_taxon_id: b[0] === null ? null : Number(b[0]),
        rank: b[1] === null ? null : String(b[1]),
        name: b[2] === null ? null : String(b[2]),
      });
      await followObservationHost(conn, sampleId);
      await conn.run(`DELETE FROM sample_host_override WHERE sample_id = $1`, [sampleId] as never);
    });
    return null;
  }
  if (row.reason.trim() === "") return "a floral host needs a reason";
  const host = row.value === NO_HOST ? { inat_taxon_id: null, rank: null, name: null } : parseHost(row.value);
  if ("problem" in host) return host.problem;
  const base = row.base_value === "" ? { inat_taxon_id: null, rank: null, name: null } : parseHost(row.base_value, true);
  if ("problem" in base) return `base ${base.problem}`;
  await atomically(conn, transactional, async () => {
    await conn.run(`DELETE FROM sample_host_override WHERE sample_id = $1`, [sampleId] as never);
    await conn.run(
      `INSERT INTO sample_host_override (sample_id, host_inat_taxon_id, host_name, host_rank,
         observed_host_inat_taxon_id, observed_host_name, observed_host_rank, set_by, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        sampleId, host.inat_taxon_id === null ? null : BigInt(host.inat_taxon_id), host.name, host.rank,
        base.inat_taxon_id === null ? null : BigInt(base.inat_taxon_id), base.name, base.rank, setBy, row.reason,
      ] as never,
    );
    await writeHost(conn, sampleId, host);
  });
  return null;
}

/** The three host columns on the sample, together, and only if one differs. */
async function writeHost(conn: DuckDBConnection, sampleId: number, h: { inat_taxon_id: number | null; rank: string | null; name: string | null }) {
  await conn.run(
    `UPDATE sample SET host_inat_taxon_id = $2, host_name_as_observed = $3, host_rank = $4
     WHERE entity_id = $1
       AND (host_inat_taxon_id IS DISTINCT FROM $2 OR host_name_as_observed IS DISTINCT FROM $3 OR host_rank IS DISTINCT FROM $4)`,
    [sampleId, h.inat_taxon_id === null ? null : BigInt(h.inat_taxon_id), h.name, h.rank] as never,
  );
}

/** The follow rule's two statements, for one sample (ingest/mint-samples.sql, "The floral host follows its observation"). */
async function followObservationHost(conn: DuckDBConnection, sampleId: number): Promise<void> {
  await conn.run(
    `UPDATE sample SET
       host_inat_taxon_id    = f.host_taxon_id,
       host_name_as_observed = f.host_taxon_name,
       host_rank             = f.host_taxon_rank
     FROM observation_host f
     WHERE sample.entity_id = $1
       AND sample.inat_observation_id = f.inat_id
       AND f.host_taxon_id IS NOT NULL
       AND (sample.host_inat_taxon_id    IS DISTINCT FROM f.host_taxon_id
         OR sample.host_name_as_observed IS DISTINCT FROM f.host_taxon_name
         OR sample.host_rank             IS DISTINCT FROM f.host_taxon_rank)`,
    [sampleId] as never,
  );
  await conn.run(
    `UPDATE sample SET host_inat_taxon_id = NULL, host_name_as_observed = NULL, host_rank = NULL
     FROM observation_field f
     JOIN inat_taxon_not_a_host x ON x.inat_taxon_id = f.host_taxon_id
     WHERE sample.entity_id = $1
       AND sample.inat_observation_id = f.inat_id
       AND sample.host_inat_taxon_id IN (
         SELECT inat_taxon_id FROM inat_taxon_ancestor
         GROUP BY inat_taxon_id
         HAVING NOT bool_or(ancestor_id = 211194))`,
    [sampleId] as never,
  );
}

export async function applySampleOverlay(
  conn: DuckDBConnection,
  overlay: readonly SampleOverlayRow[],
  /** Whether a point's write is its own transaction: not where the caller is inside one (promotion). */
  opts: { transactional?: boolean } = {},
): Promise<ApplySampleResult> {
  const result: ApplySampleResult = { applied: 0, unresolved: [] };
  if (overlay.length === 0) {
    await refreshWaivers(conn);
    return result;
  }

  // Logins the way the roster resolves them: case-insensitively, since
  // iNaturalist logins are.
  const byLogin = new Map<string, number>();
  for (const [login, pid] of await rows(conn, `SELECT login, person_id FROM inat_account WHERE login IS NOT NULL`)) {
    byLogin.set(String(login).toLowerCase(), Number(pid));
  }

  for (const row of overlay) {
    const ref = parseSampleRef(row.sample_ref);
    if (ref === null) {
      result.unresolved.push({ sample_ref: row.sample_ref, field: row.field, reason: "not a sample reference" });
      continue;
    }
    if ("legacy_id" in ref && row.field !== "coordinates" && row.field !== "host") {
      // Reported, never thrown: the file may hold one, and the nightly goes on.
      result.unresolved.push({ sample_ref: row.sample_ref, field: row.field, reason: "an old record's reference carries only a point or a floral host" });
      continue;
    }
    const found = await resolveSampleRef(conn, ref);
    if ("problem" in found) {
      result.unresolved.push({ sample_ref: row.sample_ref, field: row.field, reason: found.problem });
      continue;
    }
    const { sampleId } = found;
    if ("legacy_id" in ref && row.value === "" && row.field === "coordinates") {
      // A removal under an old record's key is for a sample that has since been
      // linked to an observation (the key standing in the file is kept, so the
      // sample never has two rows); one with no observation has no removal.
      const linked = await rows(conn, `SELECT inat_observation_id IS NOT NULL FROM sample WHERE entity_id = $1`, [sampleId]);
      if (linked[0]?.[0] !== true) {
        result.unresolved.push({
          sample_ref: row.sample_ref,
          field: row.field,
          reason: "a sample with no observation has no removal; its point is corrected by setting the right one",
        });
        continue;
      }
    }
    const setBy = byLogin.get(row.author.toLowerCase()) ?? null;

    // Holds and waivers (beeline-plu, beeline-1kb.9). Delete-then-insert, as
    // below; a standing one with no reason is refused rather than inserted,
    // since the CHECK would fail the whole promotion transaction around it.
    if (row.field === "hold") {
      await conn.run(`DELETE FROM sample_hold WHERE sample_id = $1`, [sampleId] as never);
      if (row.value !== "") {
        if (row.reason.trim() === "") {
          result.unresolved.push({ sample_ref: row.sample_ref, field: row.field, reason: "a hold needs a reason" });
          continue;
        }
        await conn.run(`INSERT INTO sample_hold (sample_id, reason, held_by) VALUES ($1, $2, $3)`, [
          sampleId,
          row.reason,
          setBy,
        ] as never);
      }
      result.applied++;
      continue;
    }
    const rule = waivedRule(row.field);
    if (rule !== null) {
      await conn.run(`DELETE FROM sample_qc_waiver WHERE sample_id = $1 AND rule_name = $2`, [sampleId, rule] as never);
      if (row.value !== "") {
        const problem = await waiverProblem(conn, rule, row.reason);
        if (problem !== null) {
          result.unresolved.push({ sample_ref: row.sample_ref, field: row.field, reason: problem });
          continue;
        }
        // in_force is settled by refreshWaivers once every row is applied.
        await conn.run(
          `INSERT INTO sample_qc_waiver (sample_id, rule_name, finding, reason, waived_by, in_force)
           VALUES ($1, $2, $3, $4, $5, false)`,
          [sampleId, rule, row.base_value, row.reason, setBy] as never,
        );
      }
      result.applied++;
      continue;
    }

    if (row.field === "coordinates") {
      const problem = await applyStaffPoint(conn, sampleId, row, setBy, { transactional: opts.transactional });
      if (problem !== null) result.unresolved.push({ sample_ref: row.sample_ref, field: row.field, reason: problem });
      else result.applied++;
      continue;
    }

    if (row.field === "host") {
      const problem = await applyStaffHost(conn, sampleId, row, setBy, { transactional: opts.transactional });
      if (problem !== null) result.unresolved.push({ sample_ref: row.sample_ref, field: row.field, reason: problem });
      else result.applied++;
      continue;
    }

    if (row.field !== "locality") {
      // A field this applier does not know must not fall through to the
      // locality branch, whose removal would drop the sample's override.
      result.unresolved.push({ sample_ref: row.sample_ref, field: row.field, reason: "not a field this applier knows" });
      continue;
    }

    if (row.value === "") {
      // Removal: the observation is the only writer again. Hand the sample
      // back what the follow rule would give it — now, rather than at the
      // next nightly, so the page does not show a value nobody stands
      // behind for a day. The follow rule's terms exactly: a printed sample
      // keeps what it has, since the label is on paper, and so does one
      // whose observation is gone from observation_field — the inner join
      // is what says so, and without it an absent observation reads as a
      // locality of nothing (CodeRabbit on PR #94).
      await conn.run(`DELETE FROM sample_locality_override WHERE sample_id = $1`, [sampleId] as never);
      await conn.run(
        `UPDATE sample SET locality = followed.locality
         FROM (SELECT s.entity_id AS sample_id, coalesce(loc.locality, point.locality) AS locality
               FROM sample s
               JOIN observation_field f ON f.inat_id = s.inat_observation_id
               LEFT JOIN observation_locality loc ON loc.inat_id = f.inat_id
               LEFT JOIN sample_locality_from_point point ON point.sample_id = s.entity_id
               WHERE s.entity_id = $1
                 AND NOT EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = s.entity_id)) followed
         WHERE sample.entity_id = followed.sample_id
           AND sample.locality IS DISTINCT FROM followed.locality`,
        [sampleId] as never,
      );
      result.applied++;
      continue;
    }

    // Delete-then-insert rather than an engine-specific upsert (ADR 0001);
    // nothing references this table, so the delete is unconditional.
    await conn.run(`DELETE FROM sample_locality_override WHERE sample_id = $1`, [sampleId] as never);
    await conn.run(
      `INSERT INTO sample_locality_override (sample_id, locality, observed_locality, set_by, reason)
       VALUES ($1, $2, $3, $4, $5)`,
      [sampleId, row.value, row.base_value === "" ? null : row.base_value, setBy, row.reason === "" ? null : row.reason] as never,
    );
    await conn.run(`UPDATE sample SET locality = $1 WHERE entity_id = $2 AND locality IS DISTINCT FROM $1`, [
      row.value,
      sampleId,
    ] as never);
    result.applied++;
  }
  await refreshWaivers(conn);
  return result;
}

/**
 * Settle whether each waiver still applies (schema/050): the flag fires on
 * the sample and says what it said when it was waived. Run after every
 * application of the overlay, which follows every promotion and every staff
 * decision, so a change to a sample's data that changes the flag lapses the
 * waiver. One pass over qc_finding, and only where a waiver exists.
 */
export async function refreshWaivers(conn: DuckDBConnection): Promise<void> {
  if ((await rows(conn, `SELECT 1 FROM sample_qc_waiver LIMIT 1`)).length === 0) return;
  await conn.run(
    `UPDATE sample_qc_waiver SET in_force = checked.in_force
     FROM (SELECT w.sample_id, w.rule_name,
                  EXISTS (SELECT 1 FROM qc_finding f
                          WHERE f.sample_id = w.sample_id
                            AND f.rule_name = w.rule_name
                            AND concat_ws(' ', f.details, f.detail_taxon_name) = w.finding) AS in_force
           FROM sample_qc_waiver w) checked
     WHERE sample_qc_waiver.sample_id = checked.sample_id
       AND sample_qc_waiver.rule_name = checked.rule_name
       AND sample_qc_waiver.in_force IS DISTINCT FROM checked.in_force`,
  );
}

// CLI: pnpm sample:apply [db] [overlay] — replay the overlay onto a store
// that already exists. Observation promotion does this on every pass; this
// is the same step on its own, for a store promoted before the file existed.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { openDuckDb } = await import("./db.js");
  const { readSampleOverlay } = await import("./sample-overlay.js");
  const dbPath = process.argv[2] ?? process.env.BEELINE_DB ?? "beeline.duckdb";
  const overlayPath = process.argv[3] ?? process.env.BEELINE_SAMPLE_OVERLAY ?? "data/sample-overlay.csv";
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  const result = await applySampleOverlay(conn, await readSampleOverlay(overlayPath), { transactional: true });
  await conn.run("CHECKPOINT");
  conn.closeSync();
  console.log(JSON.stringify(result, null, 2));
}
