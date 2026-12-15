import type { DuckDBConnection } from "@duckdb/node-api";
import type { MatchedCollector } from "../collector-match.js";
import { followsPointSql, AREA_RULE_VERSION } from "../derive-area.js";
import { readStartMoveHolders } from "../trap-sample.js";
import { sqlCollectorReads, type CollectorReads, type SampleRow } from "./sample-collectors.js";
import { sqlRefusalReads, type ChangeUnit, type PredictEnv, type RefusalReads, type SampleFacts, type UnitChange } from "./samples-upload-change.js";

/**
 * What the samples upload's preview asks the store about the existing samples whose rows differ, read once for the
 * file and not once for each row (beeline-kgyd.20). Before this, each such row cost about 40 to 57 ms on a copy of
 * production's store, so a file of 2,000 corrections took 90 seconds to preview. See
 * docs/architecture/loading-an-edited-download.md.
 *
 * The decision stays where it was: `predictRefusals` and the collectors' dry run (`setStaffCollectors`) make it, from
 * `RefusalReads` and `CollectorReads`. These are the same reads, made for many samples with one query for each
 * question and judged in code by the rule the per-sample query has. A sample or a question the batch was not asked
 * about is read from the store one at a time, as before, so a gap here makes the preview slower and never different.
 * test/samples-upload-batch.test.ts runs the same cases through both and compares.
 */

/** What the preview will ask about one sample: what the store said of it, and the changes of its row. */
export interface RowToPredict {
  facts: SampleFacts;
  changes: readonly UnitChange[];
}

type Conn = DuckDBConnection;

async function rows<T>(conn: Conn, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await conn.runAndReadAll(sql, params as never)).getRowObjectsJS() as T[];
}

const jsonList = (items: readonly (string | number)[]) => JSON.stringify([...new Set(items)]);
const IN_BIGINTS = (at: number) => `(SELECT unnest(from_json($${at}::JSON, '["BIGINT"]')))`;
const IN_TEXTS = (at: number) => `(SELECT unnest(from_json($${at}::JSON, '["VARCHAR"]')))`;
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** The ids of the samples among `ids` that `table` has a row for, where `where` also holds. */
async function idsWith(conn: Conn, table: string, ids: readonly number[], where = "TRUE"): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const found = await rows<{ sample_id: number }>(conn, `SELECT DISTINCT sample_id FROM ${table} WHERE sample_id IN ${IN_BIGINTS(1)} AND ${where}`, [jsonList(ids)]);
  return new Set(found.map((r) => Number(r.sample_id)));
}

/**
 * The collectors' dry run's reads for the samples of a file's rows whose collectors change, made at once. `probes` are
 * the samples and the people their rows name (the first of them the first collector).
 */
export async function readCollectorReads(conn: Conn, probes: readonly { sampleId: number; ids: readonly number[] }[]): Promise<CollectorReads> {
  const fallback = sqlCollectorReads(conn);
  const asked = new Set(probes.map((p) => p.sampleId));
  const ids = [...asked];
  const sampleRows = new Map<number, SampleRow>();
  const lists = new Map<number, MatchedCollector[]>();
  const reprints = new Map<number, number>();
  let inRun = new Set<number>();
  if (ids.length > 0) {
    for (const r of await rows<{ entity_id: number; sample_number: string; date_start: string; date_end: string; inat_observation_id: bigint | null }>(
      conn,
      `SELECT entity_id, sample_number, strftime(date_start, '%Y-%m-%d') AS date_start, strftime(date_end, '%Y-%m-%d') AS date_end, inat_observation_id
       FROM sample WHERE entity_id IN ${IN_BIGINTS(1)}`,
      [jsonList(ids)],
    )) {
      sampleRows.set(Number(r.entity_id), { sample_number: r.sample_number, date_start: r.date_start, date_end: r.date_end, inat_observation_id: r.inat_observation_id });
    }
    for (const r of await rows<{ sample_id: number; person_id: number; display_name: string }>(
      conn,
      `SELECT c.sample_id, c.person_id, p.display_name FROM sample_collector c JOIN person p ON p.entity_id = c.person_id
       WHERE c.sample_id IN ${IN_BIGINTS(1)} ORDER BY c.sample_id, c.position`,
      [jsonList(ids)],
    )) {
      const own = lists.get(Number(r.sample_id)) ?? lists.set(Number(r.sample_id), []).get(Number(r.sample_id))!;
      own.push({ person_id: Number(r.person_id), display_name: r.display_name });
    }
    for (const r of await rows<{ sample_id: number; n: number }>(
      conn,
      `SELECT sample_id, count(*)::INTEGER AS n FROM specimen_on_paper WHERE sample_id IN ${IN_BIGINTS(1)} GROUP BY sample_id`,
      [jsonList(ids)],
    )) reprints.set(Number(r.sample_id), Number(r.n));
    inRun = await idsWith(conn, "sample_label_in_progress", ids, "printing_count > 0");
  }

  // The checks that a changed first collector makes: for each sample and the person who would be first.
  const tied = new Set<string>();
  const taken = new Set<string>();
  const key = (sampleId: number, person: number) => `${sampleId}:${person}`;
  const asks = probes
    .map((p) => ({ sampleId: p.sampleId, first: p.ids[0], sample: sampleRows.get(p.sampleId), before: lists.get(p.sampleId) ?? [] }))
    .filter((p): p is typeof p & { first: number; sample: SampleRow } => p.first !== undefined && p.sample !== undefined && (p.before.length === 0 || p.before[0]!.person_id !== p.first));
  if (asks.length > 0) {
    const asked = [...new Set(asks.map((a) => a.sampleId))];
    const cited = [...new Set(asks.flatMap((a) => (a.sample.inat_observation_id === null ? [] : [Number(a.sample.inat_observation_id)])))];
    // The account that posted each cited observation; absent where Beeline has not read it, as the scalar subquery in the check is null there.
    const observer = new Map<number, number | null>();
    if (cited.length > 0) {
      for (const r of await rows<{ inat_id: number; user_id: number | null }>(conn, `SELECT inat_id, user_id FROM observation_field WHERE inat_id IN ${IN_BIGINTS(1)}`, [jsonList(cited)])) observer.set(Number(r.inat_id), num(r.user_id));
    }
    const claims = new Map<number, Array<{ inat: number | null; user: number | null }>>();
    for (const r of await rows<{ sample_id: number; inat_id: number | null; user_id: number | null }>(
      conn,
      `SELECT c.sample_id, c.inat_id, f.user_id FROM sample_claiming_observation c LEFT JOIN observation_field f ON f.inat_id = c.inat_id WHERE c.sample_id IN ${IN_BIGINTS(1)}`,
      [jsonList(asked)],
    )) (claims.get(Number(r.sample_id)) ?? claims.set(Number(r.sample_id), []).get(Number(r.sample_id))!).push({ inat: num(r.inat_id), user: num(r.user_id) });
    const matches = new Map<number, Array<number | null>>();
    for (const r of await rows<{ sample_id: number; user_id: number | null }>(
      conn,
      `SELECT m.sample_id, f.user_id FROM sample_mint_match m LEFT JOIN observation_field f ON f.inat_id = m.lead_inat_id WHERE m.sample_id IN ${IN_BIGINTS(1)}`,
      [jsonList(asked)],
    )) (matches.get(Number(r.sample_id)) ?? matches.set(Number(r.sample_id), []).get(Number(r.sample_id))!).push(num(r.user_id));
    // Unlinked observations that carry one of the samples' numbers, and the accounts of the people who would be first.
    const numbers = [...new Set(asks.map((a) => a.sample.sample_number))];
    const groups = new Map<string, Array<{ person: number | null; user: number | null; on: string | null }>>();
    for (const r of await rows<{ person_id: number | null; user_id: number | null; sample_number: string; observed_on: string | null }>(
      conn,
      `SELECT g.person_id, g.user_id, g.sample_number, strftime(g.observed_on, '%Y-%m-%d') AS observed_on FROM sample_mint_group g WHERE g.sample_number IN ${IN_TEXTS(1)}`,
      [jsonList(numbers)],
    )) (groups.get(r.sample_number) ?? groups.set(r.sample_number, []).get(r.sample_number)!).push({ person: num(r.person_id), user: num(r.user_id), on: r.observed_on });
    const people = [...new Set(asks.map((a) => a.first))];
    const accounts = new Map<number, Set<number>>();
    for (const r of await rows<{ person_id: number; inat_user_id: number }>(conn, `SELECT person_id, inat_user_id FROM inat_account WHERE person_id IN ${IN_BIGINTS(1)}`, [jsonList(people)])) {
      (accounts.get(Number(r.person_id)) ?? accounts.set(Number(r.person_id), new Set()).get(Number(r.person_id))!).add(Number(r.inat_user_id));
    }
    // Samples that the new first collector already numbers on the same day.
    const sameNumber = new Map<string, Array<{ sampleId: number; person: number; day: string | null }>>();
    for (const r of await rows<{ entity_id: number; sample_number: string; date_start: string | null; person_id: number }>(
      conn,
      `SELECT s.entity_id, s.sample_number, strftime(s.date_start, '%Y-%m-%d') AS date_start, pc.person_id
       FROM sample s JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id
       WHERE pc.person_id IN ${IN_BIGINTS(1)} AND s.sample_number IN ${IN_TEXTS(2)}`,
      [jsonList(people), jsonList(numbers)],
    )) (sameNumber.get(r.sample_number) ?? sameNumber.set(r.sample_number, []).get(r.sample_number)!).push({ sampleId: Number(r.entity_id), person: Number(r.person_id), day: r.date_start });

    for (const a of asks) {
      const citedId = a.sample.inat_observation_id === null ? null : Number(a.sample.inat_observation_id);
      const citedUser = citedId === null ? null : (observer.get(citedId) ?? null);
      // As observationTied (src/app/sample-collectors.ts), in its order: every comparison there is between two coalesced values, so none is unknown.
      const differs = (user: number | null) => (user ?? -2) !== (citedUser ?? -1);
      let isTied = citedId !== null && !(observer.get(citedId) !== undefined && observer.get(citedId) !== null);
      if (!isTied) isTied = (claims.get(a.sampleId) ?? []).some((c) => c.inat !== null && c.inat !== (citedId ?? -1) && differs(c.user));
      if (!isTied) isTied = (matches.get(a.sampleId) ?? []).some((user) => differs(user));
      if (!isTied && a.sample.date_start !== null && a.sample.date_end !== null) {
        const mine = accounts.get(a.first) ?? new Set<number>();
        isTied = (groups.get(a.sample.sample_number) ?? []).some(
          (g) => (g.person === a.first || (g.user !== null && mine.has(g.user))) && g.on !== null && g.on >= a.sample.date_start && g.on <= a.sample.date_end && differs(g.user),
        );
      }
      if (isTied) tied.add(key(a.sampleId, a.first));
      if ((sameNumber.get(a.sample.sample_number) ?? []).some((s) => s.person === a.first && a.sample.date_start !== null && s.day === a.sample.date_start && s.sampleId !== a.sampleId)) taken.add(key(a.sampleId, a.first));
    }
  }
  const askedAbout = new Set(asks.map((a) => key(a.sampleId, a.first)));

  return {
    sampleRow: async (id) => (asked.has(id) ? sampleRows.get(id) : fallback.sampleRow(id)),
    currentList: async (id) => (asked.has(id) ? [...(lists.get(id) ?? [])] : fallback.currentList(id)),
    heldByUnprintedRun: async (id) => (asked.has(id) ? inRun.has(id) : fallback.heldByUnprintedRun(id)),
    reprints: async (id) => (asked.has(id) ? (reprints.get(id) ?? 0) : fallback.reprints(id)),
    observationTied: async (id, sample, newFirst) => (askedAbout.has(key(id, newFirst)) ? tied.has(key(id, newFirst)) : fallback.observationTied(id, sample, newFirst)),
    numberTaken: async (id, sample, newFirst) => (askedAbout.has(key(id, newFirst)) ? taken.has(key(id, newFirst)) : fallback.numberTaken(id, sample, newFirst)),
  };
}

/**
 * The reads `predictRefusals` makes for the rows of a file, once for the file. `chosen` is the kinds ticked: a kind that
 * was not ticked is not predicted, so nothing is read for it.
 */
export async function readRefusalReads(
  env: Pick<PredictEnv, "db" | "conn">,
  pending: readonly RowToPredict[],
  chosen: (unit: ChangeUnit) => boolean,
  people: readonly MatchedCollector[],
): Promise<RefusalReads> {
  const { conn } = env;
  const fallback = sqlRefusalReads(env, sqlCollectorReads(conn), people);
  const wanted = (units: readonly ChangeUnit[]) => [
    ...new Set(pending.filter((p) => p.changes.some((c) => units.includes(c.unit) && chosen(c.unit))).map((p) => p.facts.id)),
  ];
  const changesOf = <U extends ChangeUnit>(unit: U) =>
    chosen(unit) ? pending.flatMap((p) => p.changes.filter((c): c is Extract<UnitChange, { unit: U }> => c.unit === unit).map((change) => ({ facts: p.facts, change }))) : [];

  // Methods: the listed codes, and which are traps.
  const codes = new Map<boolean, string[]>();
  const trapOf = new Map<string, boolean>();
  if (changesOf("method_dates").length + changesOf("trap_count").length > 0) {
    for (const r of await rows<{ code: string; is_trap: boolean }>(conn, `SELECT code, is_trap FROM method ORDER BY code`)) trapOf.set(r.code, r.is_trap === true);
    codes.set(false, [...trapOf.keys()]);
    codes.set(true, [...trapOf].filter(([, trap]) => trap).map(([code]) => code));
  }
  const inRunIds = wanted(["method_dates", "coordinates", "area", "place"]);
  const inRun = await idsWith(conn, "sample_label_in_progress", inRunIds, "printing_count > 0");
  const printedIds = [...new Set([...changesOf("specimen_count").map((c) => c.facts.id), ...changesOf("place").map((c) => c.facts.id)])];
  const printed = await idsWith(conn, "printed_sample", printedIds);
  const oldIds = [...new Set([...changesOf("method_dates"), ...changesOf("coordinates")].map((c) => c.facts.id))];
  const hasLegacy = oldIds.length > 0 && Number((await rows<{ n: bigint }>(conn, `SELECT count(*) AS n FROM duckdb_tables() WHERE table_name = 'legacy_specimen_number' AND NOT temporary`))[0]?.n ?? 0) > 0;
  const oldRecords = hasLegacy ? await idsWith(conn, "legacy_specimen_number", oldIds) : new Set<number>();

  // A start day that moves a plain number onto a day its collector already has it.
  const moves = changesOf("method_dates")
    .filter((c) => c.change.startDiffers && /^\d{4}-\d{2}-\d{2}$/.test(c.change.start.trim()))
    .map((c) => ({ sampleId: c.facts.id, dateStart: c.change.start.trim() }));
  const moveHolders = await readStartMoveHolders(conn, moves);
  const movesAsked = new Set(moves.map((m) => `${m.sampleId}:${m.dateStart}`));

  // Counts: the highest number a specimen of the sample has.
  const highestIds = changesOf("specimen_count").map((c) => c.facts.id);
  const highest = new Map<number, number>();
  if (highestIds.length > 0) {
    for (const r of await rows<{ sample_id: number; h: number | null }>(
      conn,
      `SELECT i.sample_id, max(i.specimen_number) AS h FROM individuated_specimen i
       WHERE i.sample_id IN ${IN_BIGINTS(1)} AND NOT EXISTS (SELECT 1 FROM specimen_from_request r WHERE r.specimen_id = i.specimen_id)
       GROUP BY i.sample_id`,
      [jsonList(highestIds)],
    )) highest.set(Number(r.sample_id), Number(r.h ?? 0));
  }

  // The place: whether it follows the point, and whether the county follows the regional district.
  const areaIds = [...new Set(changesOf("area").map((c) => c.facts.id))];
  const follows = new Set<number>();
  if (areaIds.length > 0) {
    for (const r of await rows<{ entity_id: number }>(
      conn,
      `SELECT s.entity_id FROM sample s
       WHERE s.entity_id IN ${IN_BIGINTS(1)}
         AND (${followsPointSql("s")}
           AND EXISTS (
             SELECT 1 FROM sample_location l
             WHERE l.sample_id = s.entity_id
               AND NOT EXISTS (SELECT 1 FROM sample_area_derivation d
                               WHERE d.sample_id = s.entity_id
                                 AND abs(d.latitude - l.latitude) <= 5e-5
                                 AND abs(d.longitude - l.longitude) <= 5e-5
                                 AND d.rule_version = ${AREA_RULE_VERSION}
                                 AND d.gazetteer_build = (SELECT arg_max(gazetteer_build, derived_at) FROM sample_area_derivation)
                                 AND d.country IS NULL)))`,
      [jsonList(areaIds)],
    )) follows.add(Number(r.entity_id));
  }
  const countyIds = [...new Set(changesOf("area").filter((c) => c.change.values.county !== undefined).map((c) => c.facts.id))];
  const followsDistrict = await idsWith(conn, "sample_county_follows_district", countyIds);
  const onDistrictPoint = await idsWith(conn, "sample_district_point", countyIds);

  const collectors = await readCollectorReads(conn, changesOf("collectors").map((c) => ({ sampleId: c.facts.id, ids: c.change.ids })));
  const withCollectors = sqlRefusalReads(env, collectors, people);
  const readIds = new Set(inRunIds);
  const printedAsked = new Set(printedIds);
  const oldAsked = new Set(oldIds);
  const highestAsked = new Set(highestIds);
  const areaAsked = new Set(areaIds);
  const countyAsked = new Set(countyIds);

  return {
    methodCodes: async (trapOnly) => codes.get(trapOnly) ?? fallback.methodCodes(trapOnly),
    trapOfMethod: async (code) => (trapOf.size > 0 ? (trapOf.get(code) ?? null) : fallback.trapOfMethod(code)),
    fromOldRecords: async (id) => (oldAsked.has(id) ? oldRecords.has(id) : fallback.fromOldRecords(id)),
    heldByUnprintedRun: async (id) => (readIds.has(id) ? inRun.has(id) : fallback.heldByUnprintedRun(id)),
    isPrinted: async (id) => (printedAsked.has(id) ? printed.has(id) : fallback.isPrinted(id)),
    startMoveHeld: async (id, start) => (movesAsked.has(`${id}:${start}`) && moveHolders.has(id) ? moveHolders.holder(id, start) !== null : fallback.startMoveHeld(id, start)),
    highestSpecimenNumber: async (id) => (highestAsked.has(id) ? (highest.get(id) ?? 0) : fallback.highestSpecimenNumber(id)),
    followsItsPoint: async (id) => (areaAsked.has(id) ? follows.has(id) : fallback.followsItsPoint(id)),
    // As `countyFollowsDistrict` (src/county-follows-district.ts): a province other than BC never follows a district; none given asks the view of stored provinces.
    countyFollowsDistrict: async (id, province) => {
      if (!countyAsked.has(id)) return fallback.countyFollowsDistrict(id, province);
      if (province !== undefined && province !== "BC") return false;
      return province === undefined ? followsDistrict.has(id) : onDistrictPoint.has(id);
    },
    collectorsDryRun: (id, ids) => withCollectors.collectorsDryRun(id, ids),
  };
}
