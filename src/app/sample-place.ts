import { sql, type Kysely } from "kysely";
import { AREA_RULE_VERSION, followsPointSql } from "../derive-area.js";
import type { Database } from "../model.js";
import { withPrintRunLock } from "../print-run.js";
import { isWriteConflict } from "../write-conflict.js";
import { applySampleEdit } from "./sample-edit.js";
import { fromOldRecords } from "./sample-method.js";
import { countyFollowsDistrict } from "../county-follows-district.js";
import { placeCode, placeCounty, problemWithPlace } from "../place-rules.js";

/**
 * Staff correcting the country, state and county a sample was collected in
 * (beeline-kgyd.4.3), for the samples upload (beeline-kgyd.4) and the API. No
 * page offers it yet (Peter, 2026-11-18).
 *
 * Where the correction is kept depends on what the sample was built from, as
 * for the method (src/app/sample-method.ts):
 *
 * - A sample built from the old Beeline's records, with an iNaturalist
 *   observation or without: one event per record and field in the
 *   corrections file, mirrored into the store's correction tables, then the
 *   sample. That is the collector's own edit (src/app/sample-edit.ts), so the
 *   legacy-format export and `legacy:compare-export` read the records as
 *   corrected, and a development store rebuilt from the file makes the same
 *   sample.
 * - Any other sample, entered in Beeline or minted from an observation: the
 *   sample directly, since there is no record outside the store to name.
 *
 * What it refuses, besides a value that would print wrong:
 *
 * - A sample whose place follows its point (src/derive-area.ts,
 *   `followsPointSql`): a staff point, or a sample still to print with an
 *   observation or entered in Beeline. The nightly writes those from the
 *   point, so a correction would be undone by morning; staff correct the
 *   point instead. A sample whose point the areas step found in no county,
 *   or in two, is not refused, since the nightly then writes nothing.
 * - A county change on a BC sample whose county follows its regional district
 *   (`countyFollowsDistrict`, beeline-glt4): the nightly writes it, printed or
 *   not. Its state and country can still be corrected.
 * - A sample whose labels are in a print run that has not printed: the run
 *   froze the place its labels carry, as it froze the point.
 * - A blank county on a sample with an observation: minting fills an empty
 *   county from iNaturalist on every promotion (ingest/mint-samples.sql), so
 *   a blank would come back by morning.
 *
 * A changed state moves the atlas where geography had assigned it, as the
 * nightly's stamp does; an atlas a person assigned stays.
 *
 * Everything from the reads to the write is behind the print runs' lock, as
 * the stamp and the trap form are, so a run cannot be prepared between the
 * check and the write, and the stamp cannot write a county between them. The
 * store write is one transaction through Kysely, which takes a connection of
 * its own for it (kysely-duckdb connects afresh for each), so it shares
 * nothing with the app's connection. Callers run it inside the sample's
 * queue turn (src/app/sample-queue.ts) and record the history after it.
 */

export type PlaceField = "country" | "state_province" | "county";
export const PLACE_FIELDS: readonly PlaceField[] = ["country", "state_province", "county"];

export interface PlaceInput {
  /** Absent fields stay as they are; a county may be blank, the other two may not. */
  values: Partial<Record<PlaceField, string>>;
  note: string;
  /** iNat login of whoever is acting: the events' author. */
  author: string;
}

/** One value the correction changed: the field, what it was and what it is. The atlas is the program's code. */
export interface PlaceChange {
  field: PlaceField | "atlas";
  from: string | null;
  to: string | null;
}

export type PlaceResult =
  | { outcome: "saved"; changes: PlaceChange[] }
  | { outcome: "unchanged" }
  | { outcome: "not_found" }
  | { outcome: "invalid"; problem: string }
  | { outcome: "follows_point" }
  | { outcome: "county_follows_district" }
  | { outcome: "in_print_run" }
  /** The store write lost a write conflict and nothing was recorded anywhere. */
  | { outcome: "conflict" }
  /** The corrections file holds the change, but the store write lost a write conflict. */
  | { outcome: "not_applied" };

/** The value a field will hold, from the input or the sample as it is. A blank county is none. */
function nextValues(current: Record<PlaceField, string | null>, values: PlaceInput["values"]): Record<PlaceField, string | null> {
  const given = (f: PlaceField) => values[f];
  const country = given("country");
  const state = given("state_province");
  const county = given("county");
  return {
    country: country === undefined ? current.country : placeCode(country),
    state_province: state === undefined ? current.state_province : placeCode(state),
    county: county === undefined ? current.county : placeCounty(county),
  };
}

/** Why these values would be wrong on a label, or null. The rules are shared with the trap-sample form (src/place-rules.ts). */
async function problemWith(db: Kysely<Database>, next: Record<PlaceField, string | null>, observed: boolean): Promise<string | null> {
  const wrong = await problemWithPlace(next, async (state) => (await sql<{ country: string }>`SELECT country FROM atlas_region WHERE state_province = ${state}`.execute(db)).rows.map((r) => r.country));
  if (wrong !== null) return wrong.problem;
  if (next.county === null && observed) {
    return "A sample with an iNaturalist observation takes its county from the observation whenever it has none, so a blank county would be filled again tonight. Give the county.";
  }
  return null;
}

/**
 * Whether the nightly writes this sample's place from its point: it follows
 * the point, and has one, and the areas step has not found that point to be
 * in no county or in two. A point not yet tested may be in one, and so may
 * one tested under an older rule or against an older gazetteer, which the
 * next nightly tests again (CodeRabbit): only a derivation under the current
 * rule and the newest build any derivation used counts. The store does not
 * hold which gazetteer is current, so the newest build in use stands for it.
 */
export async function followsItsPoint(db: Kysely<Database>, sampleId: number): Promise<boolean> {
  const found = await sql<{ follows: boolean }>`
    SELECT ${sql.raw(followsPointSql("s"))}
           AND EXISTS (
             SELECT 1 FROM sample_location l
             WHERE l.sample_id = s.entity_id
               AND NOT EXISTS (SELECT 1 FROM sample_area_derivation d
                               WHERE d.sample_id = s.entity_id
                                 AND abs(d.latitude - l.latitude) <= 5e-5
                                 AND abs(d.longitude - l.longitude) <= 5e-5
                                 AND d.rule_version = ${AREA_RULE_VERSION}
                                 AND d.gazetteer_build = (SELECT arg_max(gazetteer_build, derived_at) FROM sample_area_derivation)
                                 AND d.country IS NULL)) AS follows
    FROM sample s WHERE s.entity_id = ${sampleId}`.execute(db);
  return Boolean(found.rows[0]?.follows);
}

/** Whether labels for this sample are in a print run that has not printed (as setStaffCoordinates asks). */
export async function heldByUnprintedRun(db: Kysely<Database>, sampleId: number): Promise<boolean> {
  const found = await sql<{ e: boolean }>`
    SELECT EXISTS (SELECT 1 FROM sample_label_in_progress WHERE sample_id = ${sampleId} AND printing_count > 0) AS e`.execute(db);
  return Boolean(found.rows[0]?.e);
}

/**
 * The nightly's stamp has not looked at a place that was just rewritten
 * (sample_place_stamped, schema/038), so a released sample waits for it again.
 */
async function forgetPlaceStamp(trx: Kysely<Database>, sampleId: number): Promise<void> {
  await sql`DELETE FROM sample_place_stamped WHERE sample_id = ${sampleId}`.execute(trx);
}

async function atlasOf(db: Kysely<Database>, sampleId: number): Promise<string | null> {
  const found = await sql<{ code: string | null }>`
    SELECT p.code FROM sample_atlas sa LEFT JOIN program p ON p.entity_id = sa.atlas_id WHERE sa.sample_id = ${sampleId}`.execute(db);
  return found.rows[0]?.code ?? null;
}

/**
 * The atlas follows a changed state or country where geography assigned it:
 * the nightly's stamp in src/derive-area.ts, for one sample. An atlas a person
 * assigned, a "none" included, stays. The region must be the sample's country
 * as well as its state, where sample_atlas_unfilled (schema/108) matches by
 * state alone: Western Australia is WA too, and is in no atlas.
 */
async function reassignAtlas(trx: Kysely<Database>, sampleId: number): Promise<void> {
  await sql`DELETE FROM sample_atlas WHERE sample_id = ${sampleId} AND assigned_by IS NULL`.execute(trx);
  await sql`INSERT INTO sample_atlas (sample_id, atlas_id)
            SELECT s.entity_id, r.atlas_id FROM sample s
            JOIN atlas_region r ON r.state_province = s.state_province AND r.country = s.country
            WHERE s.entity_id = ${sampleId} AND r.atlas_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM sample_atlas sa WHERE sa.sample_id = s.entity_id)`.execute(trx);
}

export function setStaffPlace(db: Kysely<Database>, correctionsPath: string, sampleId: number, input: PlaceInput): Promise<PlaceResult> {
  return withPrintRunLock(async (): Promise<PlaceResult> => {
    const sample = await db
      .selectFrom("sample")
      .where("entity_id", "=", sampleId)
      .select(["entity_id", "sample_number", "date_start", "locality", "country", "state_province", "county", "protocol", "inat_observation_id"])
      .executeTakeFirst();
    if (sample === undefined) return { outcome: "not_found" };
    const current = { country: sample.country, state_province: sample.state_province, county: sample.county };
    const next = nextValues(current, input.values);
    const changed = PLACE_FIELDS.filter((f) => next[f] !== (current[f] ?? null));
    if (changed.length === 0) return { outcome: "unchanged" };
    const problem = await problemWith(db, next, sample.inat_observation_id !== null);
    if (problem !== null) return { outcome: "invalid", problem };
    if (await heldByUnprintedRun(db, sampleId)) return { outcome: "in_print_run" };
    if (await followsItsPoint(db, sampleId)) return { outcome: "follows_point" };
    // Only the county: a BC sample's state and country stay editable (beeline-glt4). Asked for the state the save writes.
    if (changed.includes("county") && (await countyFollowsDistrict(db, sampleId, next.state_province))) return { outcome: "county_follows_district" };

    const atlasBefore = await atlasOf(db, sampleId);
    const regionChanged = changed.includes("state_province") || changed.includes("country");
    const oldRecords = await fromOldRecords(db, sampleId);
    try {
      if (oldRecords) {
        const values = Object.fromEntries(changed.map((f) => [f, next[f] ?? ""]));
        const written = await applySampleEdit(
          db,
          correctionsPath,
          sample,
          { values, bases: {}, note: input.note, author: input.author },
          // applySampleEdit forgets the stamp record, as it does for any edit of the place.
          { inTransaction: async (trx) => (regionChanged ? reassignAtlas(trx, sampleId) : undefined) },
        );
        // fromOldRecords found the records the plan reads, so neither can happen; said rather than assumed.
        if (written.outcome !== "saved") return { outcome: "unchanged" };
      } else {
        await db.transaction().execute(async (trx) => {
          await forgetPlaceStamp(trx, sampleId);
          await trx
            .updateTable("sample")
            .set(Object.fromEntries(changed.map((f) => [f, next[f]])))
            .where("entity_id", "=", sampleId)
            .execute();
          if (regionChanged) await reassignAtlas(trx, sampleId);
        });
      }
    } catch (err) {
      // The old records' events are in the file by now; nothing else is recorded anywhere.
      if (isWriteConflict(err)) return { outcome: oldRecords ? "not_applied" : "conflict" };
      throw err;
    }
    const changes: PlaceChange[] = changed.map((f) => ({ field: f, from: current[f] ?? null, to: next[f] }));
    const atlasAfter = await atlasOf(db, sampleId);
    if (atlasAfter !== atlasBefore) changes.push({ field: "atlas", from: atlasBefore, to: atlasAfter });
    return { outcome: "saved", changes };
  });
}
