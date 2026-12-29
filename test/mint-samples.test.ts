import { beforeEach, describe, expect, test } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySampleOverlay } from "../src/apply-sample-overlay.js";
import { deriveLocalities } from "../src/derive-locality.js";
import type { DuckDBConnection } from "@duckdb/node-api";
import { buildTestGazetteer, createMemoryDb, currentSeasonDate, insertCleanSample, rows, SETTLED_SEASON, storedSampleChanges } from "./helpers.js";
import { canonicalJson } from "../src/sync-inat.js";
import { promoteObservations } from "../src/promote-observations.js";
import { refreshObservationFields } from "../src/refresh-observation-fields.js";
import { refreshPlantCommonNames } from "../src/plant-common-names.js";

/**
 * Minting samples from observations (beeline-oyq).
 *
 * Until this existed, observation promotion could only upgrade records the
 * legacy dump had already supplied. At cutover the legacy import freezes and
 * iNaturalist becomes the only entry point, so this is the path every future
 * season arrives by.
 *
 * The place ids and admin levels are the real ones (Oregon 10, Benton County
 * 484, United States 1), for the reason test/observation-place.test.ts gives:
 * the claim under test is what admin_level means, and invented levels would
 * only test themselves. The place_guess strings are lifted from the dev
 * corpus rather than written here, because the locality rule is a pile of
 * assumptions about strings nobody in this repo typed.
 */

let conn: DuckDBConnection;
let instance: Awaited<ReturnType<typeof createMemoryDb>>["instance"];
let ada: number;

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
  [[ada]] = (await rows(conn, "SELECT min(entity_id) FROM person")) as [[number]];
  await conn.run(
    `INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${ada}, 100, 'adacollects')`,
  );
  for (const [id, name, level] of [
    [1, "United States", 0],
    [10, "Oregon", 10],
    [484, "Benton", 20],
  ] as const) {
    await conn.run(
      `INSERT INTO inat_place (inat_place_id, name, admin_level) VALUES (${id}, '${name}', ${level})`,
    );
  }
});

/** An observation that is a collection record: number, count, date, observer. */
function obs(id: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    uuid: `uuid-${id}`,
    observed_on: currentSeasonDate(7, 14),
    geojson: { coordinates: [-123.262, 44.5646], type: "Point" },
    positional_accuracy: 30,
    public_positional_accuracy: 30,
    geoprivacy: null,
    taxon_geoprivacy: null,
    place_ids: [1, 10, 484],
    place_guess: "Corvallis, OR, US",
    user: { id: 100, login: "adacollects", name: "Ada Collector" },
    taxon: { id: 47604, name: "Rubus", ancestor_ids: [48460, 47126, 211194, 47604] },
    ofvs: [
      { name: "sampleId", value: "7" },
      { name: "numberOfSpecimens", value: "3" },
    ],
    ...extra,
  };
}

/** The ofvs array for a given sample number and count; null omits the field. */
function ofvs(sampleNumber: string | null, count: string | null): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  if (sampleNumber !== null) out.push({ name: "sampleId", value: sampleNumber });
  if (count !== null) out.push({ name: "numberOfSpecimens", value: count });
  return out;
}

async function stage(o: Record<string, unknown>): Promise<void> {
  await conn.run("INSERT INTO sync_run (source, authenticated, completed_at) VALUES ('test', true, now())");
  await conn.run(
    `INSERT INTO observation_load (inat_id, sync_run_id, content, content_hash)
     VALUES ($1, (SELECT max(entity_id) FROM sync_run), $2, $3)`,
    [Number(o.id), canonicalJson(o), `hash-${o.id}`] as never,
  );
}

const count = async (sql: string) => Number(((await rows(conn, sql))[0] ?? [0])[0]);
const one = async (sql: string) => (await rows(conn, sql))[0];

describe("minting a sample from an observation", () => {
  test("promotion refreshes the stored place and locality, which minting reads (beeline-amdt.8)", async () => {
    await stage(obs(7));
    // Staged by hand, so nothing has refreshed them yet: the head of promotion must.
    expect(await count("SELECT count(*) FROM observation_place")).toBe(0);
    await promoteObservations(conn);
    expect(await rows(conn, "SELECT inat_id, state_province, county_name FROM observation_place")).toEqual([[7n, "OR", "Benton"]]);
    expect(await rows(conn, "SELECT inat_id, locality FROM observation_locality")).toEqual([[7n, "Corvallis"]]);
    expect(await count("SELECT count(*) FROM observation_place_stale")).toBe(0);
    expect(await count("SELECT count(*) FROM observation_locality_stale")).toBe(0);
  });

  test("an observation the store has no sample for becomes one, with everything the observation can say", async () => {
    await stage(obs(7));
    const counts = await promoteObservations(conn);
    expect(counts).toMatchObject({ samplesMinted: 1, freeLinks: 0, unresolvedObservers: 0 });

    expect(
      await one(`SELECT s.kind, pc.person_id, s.sample_number, CAST(s.date_start AS VARCHAR), CAST(s.date_end AS VARCHAR), s.specimen_count,
                        s.inat_observation_id, s.protocol, s.country, s.state_province, s.county, s.locality,
                        s.host_inat_taxon_id, s.host_name_as_observed
                 FROM sample s JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id`),
    ).toEqual([
      "net",
      ada,
      "7",
      currentSeasonDate(7, 14),
      currentSeasonDate(7, 14),
      3,
      7n,
      // Constant, never derived from OBA Collection Method: an iNat-backed
      // sample is an aerial-net sample, and an observation carries one date
      // so it cannot evidence a trap range.
      "aerial net",
      "USA",
      "OR",
      "Benton",
      "Corvallis",
      47604n,
      "Rubus",
    ]);
  });

  test("the observer is the primary collector, so the invariant view stays empty", async () => {
    await stage(obs(7));
    await promoteObservations(conn);
    expect(await one("SELECT person_id, position FROM sample_collector")).toEqual([ada, 1]);
    expect(await count("SELECT count(*) FROM sample_primary_collector_invalid")).toBe(0);
  });

  test("the location and geoprivacy statements reach a sample minted on the same pass", async () => {
    // The whole reason minting runs before them rather than after: a sample
    // minted at the tail of promotion would wait a full night for its
    // coordinates.
    await stage(obs(7));
    await promoteObservations(conn);
    expect(
      await one("SELECT source, latitude, longitude, coordinate_uncertainty_m FROM sample_location"),
    ).toEqual(["inat_public", 44.5646, -123.262, 30]);
  });

  test("promoting twice mints once", async () => {
    await stage(obs(7));
    expect((await promoteObservations(conn)).samplesMinted).toBe(1);
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    expect(await count("SELECT count(*) FROM sample")).toBe(1);
  });

  test("an account harvested on this pass mints on this pass", async () => {
    // The harvest runs first for exactly this: minting resolves an observer
    // through inat_account, so minting first would leave the sample for the
    // next run and "twice mints the same count" would be a property of the
    // fixture rather than of the design.
    await conn.run("INSERT INTO person (display_name) VALUES ('Bo Newcomer')");
    const [[bo]] = (await rows(conn, "SELECT max(entity_id) FROM person")) as [[number]];
    // Bo holds no inat_account; the harvest can only learn one from a sample
    // that already cites an observation of theirs.
    await insertCleanSample(conn, { collector_id: String(bo), inat_observation_id: "8", sample_number: "'1'" });
    await stage(obs(8, { user: { id: 200, login: "bonew" }, ofvs: ofvs("1", "3") }));
    await stage(obs(9, { user: { id: 200, login: "bonew" }, observed_on: currentSeasonDate(7, 20), ofvs: ofvs("2", "5") }));

    const counts = await promoteObservations(conn);
    expect(counts.accountsLinked).toBe(1);
    expect(counts.samplesMinted).toBe(1);
    expect(
      await one(`SELECT s.sample_number, pc.person_id FROM sample s
                 JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id
                 WHERE s.inat_observation_id = 9`),
    ).toEqual(["2", bo]);
  });
});

describe("a minted sample's method (beeline-ni5m.15)", () => {
  test("is aerial net, written with the sample, and the stored method agrees with the text", async () => {
    await stage(obs(7));
    await stage(obs(8, { ofvs: ofvs("8", "2") }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(2);
    expect(await rows(conn, "SELECT s.protocol, m.method_code, m.trap_count FROM sample s JOIN sample_method m ON m.sample_id = s.entity_id ORDER BY s.sample_number")).toEqual([
      ["aerial net", "aerial net", null],
      ["aerial net", "aerial net", null],
    ]);
    expect(await count("SELECT count(*) FROM sample_method_out_of_step")).toBe(0);
    expect(await count("SELECT count(*) FROM sample_without_method")).toBe(0);
  });

  test("a pass that mints nothing writes no method, and does not fail", async () => {
    await stage(obs(7));
    await promoteObservations(conn);
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    expect(await count("SELECT count(*) FROM sample_method")).toBe(1);
  });

  test("a pass that only links an existing sample to its observation leaves that sample's method alone", async () => {
    const sampleId = await insertCleanSample(conn, { sample_number: "'7'", protocol: "'pantrap'" });
    await stage(obs(7));
    expect(await promoteObservations(conn)).toMatchObject({ samplesMinted: 0, freeLinks: 1 });
    expect(await rows(conn, `SELECT method_code FROM sample_method WHERE sample_id = ${sampleId}`)).toEqual([["pan trap"]]);
    expect(await count("SELECT count(*) FROM sample_method")).toBe(1);
    expect(await count("SELECT count(*) FROM sample_method_out_of_step")).toBe(0);
  });
});

describe("what is not minted", () => {
  test("an observer the store holds no account for is staged, not minted", async () => {
    await stage(obs(7, { user: { id: 999, login: "stranger" } }));
    const counts = await promoteObservations(conn);
    expect(counts).toMatchObject({ samplesMinted: 0, unresolvedObservers: 1 });
    expect(await count("SELECT count(*) FROM sample")).toBe(0);
    expect(await one("SELECT user_login, sample_number FROM observation_sample_unresolved")).toEqual(["stranger", "7"]);
  });

  test.each([
    ["a count of zero — the project's own signal that nothing was collected", ofvs("7", "0"), "specimen count is zero"],
    ["no count at all", ofvs("7", null), "no specimen count"],
    ["a count that is not a number", ofvs("7", "a few"), "specimen count 'a few' is not a number"],
  ])("%s is unusable, not minted", async (_label, fields, reason) => {
    await stage(obs(7, { ofvs: fields }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    expect(await one("SELECT reason FROM observation_sample_unusable")).toEqual([reason]);
  });

  test("a negative count says so, rather than arriving with an empty reason", async () => {
    // Six on the dev store. They fall out of the candidate set correctly
    // either way; the bug was that every CASE arm missed them, so the
    // unclaimed screen got a record with nothing said about it.
    await stage(obs(7, { ofvs: ofvs("7", "-1") }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    expect(await one("SELECT reason FROM observation_sample_unusable")).toEqual([
      "specimen count -1 is negative",
    ]);
  });

  test("no date is unusable", async () => {
    await stage(obs(7, { observed_on: null }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    expect(await one("SELECT reason FROM observation_sample_unusable")).toEqual(["no observed date"]);
  });

  test("an observation with no sample number is not a collection record at all", async () => {
    await stage(obs(7, { ofvs: ofvs(null, "3") }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    // Not unusable either: nothing about it claims to be a sample.
    expect(await count("SELECT count(*) FROM observation_sample_unusable")).toBe(0);
  });
});

describe("reconciling against samples the store already holds", () => {
  test("a trap sample's observation is dated on the END of its range, and the link is free", async () => {
    // The finding that made the key a date RANGE rather than date_start. All
    // 20 samples this reaches on the dev store cite no observation, so keying
    // on date_start turned free links into duplicate collecting events —
    // invisible, because duplicate_sample_number also groups on
    // date_start.
    const sampleId = await insertCleanSample(conn, {
      kind: "'trap'",
      sample_number: "'7'",
      date_start: `DATE '${currentSeasonDate(7, 10)}'`,
      date_end: `DATE '${currentSeasonDate(7, 14)}'`,
    });
    await stage(obs(7));
    const counts = await promoteObservations(conn);
    expect(counts).toMatchObject({ samplesMinted: 0, freeLinks: 1 });
    expect(await count("SELECT count(*) FROM sample")).toBe(1);
    expect(await one(`SELECT inat_observation_id, kind, CAST(date_start AS VARCHAR), CAST(date_end AS VARCHAR)
                      FROM sample WHERE entity_id = ${sampleId}`))
      .toEqual([7n, "trap", currentSeasonDate(7, 10), currentSeasonDate(7, 14)]);
  });

  test("a free link never rewrites the sample's dates; once linked and unprinted, its count follows like its number", async () => {
    // The dates are the sample's own: an observation carries one day and a
    // trap spans a range. The count is the observation's from the moment the
    // link is made (beeline-ni5m.1), on the same terms as the number
    // (beeline-0199): until labels print, the observation the collector put
    // this sample's number on is the record. A printed sample keeps both.
    const sampleId = await insertCleanSample(conn, {
      kind: "'trap'",
      sample_number: "'7'",
      date_start: `DATE '${currentSeasonDate(7, 10)}'`,
      date_end: `DATE '${currentSeasonDate(7, 14)}'`,
      specimen_count: "11",
    });
    await stage(obs(7));
    await promoteObservations(conn);
    expect(await one(`SELECT sample_number, CAST(date_start AS VARCHAR), CAST(date_end AS VARCHAR), specimen_count
                      FROM sample WHERE entity_id = ${sampleId}`))
      .toEqual(["7", currentSeasonDate(7, 10), currentSeasonDate(7, 14), 3]);
  });

  test("a sample entered in Beeline is not linked to a matching observation, keeps its count, and no duplicate is minted", async () => {
    // Beeline is an entered sample's only record: an observation linked to it
    // would make its number, count and place follow iNaturalist and undo what
    // staff typed or released (beeline-3vs.7). It still matches, so the
    // observation is not minted as a second sample beside it.
    const entered = await insertCleanSample(conn, {
      kind: "'trap'",
      sample_number: "'7'",
      date_start: `DATE '${currentSeasonDate(7, 10)}'`,
      date_end: `DATE '${currentSeasonDate(7, 14)}'`,
      specimen_count: "11",
    });
    const released = await insertCleanSample(conn, {
      kind: "'trap'",
      sample_number: "'8'",
      date_start: `DATE '${currentSeasonDate(7, 10)}'`,
      date_end: `DATE '${currentSeasonDate(7, 14)}'`,
      specimen_count: "12",
    });
    await conn.run(`INSERT INTO sample_entry (sample_id) VALUES (${entered}), (${released})`);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${released}, 'release')`);
    await stage(obs(7));
    await stage(obs(8, { ofvs: ofvs("8", "3") }));
    expect(await count("SELECT count(*) FROM sample_mint_free_link")).toBe(0);
    expect(await count("SELECT count(*) FROM sample_mint_pending")).toBe(0);
    const counts = await promoteObservations(conn);
    expect(counts).toMatchObject({ samplesMinted: 0, freeLinks: 0 });
    expect(await count("SELECT count(*) FROM sample")).toBe(2);
    expect(await rows(conn, `SELECT entity_id, inat_observation_id, specimen_count FROM sample ORDER BY entity_id`)).toEqual([
      [entered, null, 11],
      [released, null, 12],
    ]);
  });

  test("an old-records sample staff released is not linked to a matching observation either", async () => {
    // A sample citing no observation that staff released has had its count and place vouched for: linking an
    // observation would make its number, count and locality follow iNaturalist.
    const sampleId = await insertCleanSample(conn, {
      kind: "'trap'",
      sample_number: "'7'",
      date_start: `DATE '${currentSeasonDate(7, 10)}'`,
      date_end: `DATE '${currentSeasonDate(7, 14)}'`,
      specimen_count: "11",
    });
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${sampleId}, 'release')`);
    await stage(obs(7));
    expect(await count("SELECT count(*) FROM sample_mint_free_link")).toBe(0);
    expect(await count("SELECT count(*) FROM sample_mint_pending")).toBe(0);
    expect(await promoteObservations(conn)).toMatchObject({ samplesMinted: 0, freeLinks: 0 });
    expect(await rows(conn, `SELECT inat_observation_id, specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([[null, 11]]);
    // Withdrawn, it is a free link again.
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${sampleId}, 'withdraw')`);
    expect(await count("SELECT count(*) FROM sample_mint_free_link")).toBe(1);
  });

  test("a count that staff released is not rewritten from the observation, but an unreleased linked sample's is", async () => {
    const linked = await insertCleanSample(conn, { sample_number: "'7'", inat_observation_id: "7", specimen_count: "11" });
    const staffs = await insertCleanSample(conn, { sample_number: "'8'", inat_observation_id: "8", specimen_count: "12" });
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${staffs}, 'release')`);
    await stage(obs(7));
    await stage(obs(8, { ofvs: ofvs("8", "3") }));
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT entity_id, specimen_count FROM sample ORDER BY entity_id`)).toEqual([
      [linked, 3],
      [staffs, 12],
    ]);
    // A withdrawn release no longer protects the count.
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${staffs}, 'withdraw')`);
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT specimen_count FROM sample WHERE entity_id = ${staffs}`)).toEqual([[3]]);
  });

  test("a group matching two existing samples is neither linked nor minted", async () => {
    // Three of these on the dev store, all one collector, all trap samples of
    // the same number with overlapping ranges: duplicate collecting events
    // the store already held. Picking one silently would be worse than saying
    // so, and minting a third would manufacture the duplicate.
    const a = await insertCleanSample(conn, {
      kind: "'trap'", sample_number: "'7'", date_start: `DATE '${currentSeasonDate(7, 13)}'`, date_end: `DATE '${currentSeasonDate(7, 14)}'`,
    });
    const b = await insertCleanSample(conn, {
      kind: "'trap'", sample_number: "'7'", date_start: `DATE '${currentSeasonDate(7, 14)}'`, date_end: `DATE '${currentSeasonDate(7, 16)}'`,
    });
    await stage(obs(7));
    const counts = await promoteObservations(conn);
    expect(counts).toMatchObject({ samplesMinted: 0, freeLinks: 0, ambiguousGroups: 1 });
    expect(await count("SELECT count(*) FROM sample")).toBe(2);
    expect(await count(`SELECT count(*) FROM sample WHERE inat_observation_id IS NOT NULL`)).toBe(0);
    expect(await one("SELECT samples, sample_ids FROM sample_mint_ambiguous")).toEqual([2, `${a} | ${b}`]);
  });

  test("once linked, the link is the identity: an upstream edit to the sample number mints nothing", async () => {
    // The reference implementation's sha256-primary-key bug, avoided: a
    // volunteer correcting a sampleId upstream must not produce a second
    // collecting event.
    await stage(obs(7));
    await promoteObservations(conn);
    await stage(obs(7, { ofvs: ofvs("8", "3") }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    expect(await count("SELECT count(*) FROM sample")).toBe(1);
    // Until labels print, the sample's number follows its observation, as its
    // locality does — which is how renumbering on iNaturalist clears a
    // duplicate number (beeline-0199).
    expect(await one("SELECT sample_number FROM sample")).toEqual(["8"]);
    expect(await count("SELECT count(*) FROM sample_observation_number_mismatch")).toBe(0);
    // Once a label is on paper it is the label's, and the disagreement is
    // named rather than silent.
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) SELECT entity_id, 1, '26000001' FROM sample`);
    await stage(obs(7, { ofvs: ofvs("9", "3") }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    expect(await one("SELECT sample_number, observation_sample_number FROM sample_observation_number_mismatch"))
      .toEqual(["8", "9"]);
  });

  test("a trap sample matched on two of its days links once, to the lowest observation id", async () => {
    // sample_mint_group groups by observed_on, so a sample spanning several
    // days matches one group per day its observations fall on — a trap set on
    // one day and collected on another. Two on the dev store. Both belong to
    // the sample and inat_observation_id holds one, and `UPDATE ... FROM` with
    // several source rows for one target picks an arbitrary one, so without a
    // tie-break the sample's coordinates would be decided by whatever the join
    // emitted and could differ on a re-promotion.
    const sampleId = await insertCleanSample(conn, {
      kind: "'trap'",
      sample_number: "'7'",
      date_start: `DATE '${currentSeasonDate(7, 10)}'`,
      date_end: `DATE '${currentSeasonDate(7, 14)}'`,
    });
    // Printed, as the dev store's two are: imported, their labels on pins.
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, 1, '19000001')`);
    await stage(obs(30587701, { observed_on: currentSeasonDate(7, 14) }));
    await stage(obs(30494816, { observed_on: currentSeasonDate(7, 10) }));

    // One row, not two — the count is samples linked, not matches found.
    // (Refreshed by hand because the view reads the stored projection, which
    // promotion is otherwise the first thing to fill.)
    await refreshObservationFields(conn);
    expect(await count("SELECT count(*) FROM sample_mint_match")).toBe(2);
    expect(await count("SELECT count(*) FROM sample_mint_free_link")).toBe(1);
    const counts = await promoteObservations(conn);
    expect(counts).toMatchObject({ samplesMinted: 0, freeLinks: 1 });
    expect(await count("SELECT count(*) FROM sample")).toBe(1);
    expect(await one(`SELECT inat_observation_id FROM sample WHERE entity_id = ${sampleId}`))
      .toEqual([30494816n]);
    // The day it did not take is not lost, and not minted into a second
    // sample either: the sample is printed, so its specimens may be on pins
    // already, and minting beside it could label them twice (beeline-0199).
    // It is named, and since the pins carry the number for good nothing asks.
    expect(await one("SELECT sample_id, cited_inat_id, other_observations FROM sample_multi_observation"))
      .toEqual([sampleId, 30494816n, 1]);
    expect(await one(`SELECT details FROM sample_number_conflict WHERE sample_id = ${sampleId}`))
      .toEqual(["sample number 7 is on 2 observations: 30494816, 30587701"]);
    expect(await count(`SELECT count(*) FROM qc_finding WHERE sample_id = ${sampleId} AND rule_name = 'duplicate_sample_number'`)).toBe(0);
    // And a second pass changes nothing, rather than swapping the citation.
    expect((await promoteObservations(conn)).freeLinks).toBe(0);
    expect(await one(`SELECT inat_observation_id FROM sample WHERE entity_id = ${sampleId}`))
      .toEqual([30494816n]);
  });

  test("two observations claiming one sample number are two samples, the collector is told, and renumbering either clears it", async () => {
    // One observation is one sample (Peter, 2026-10-04, beeline-0199): two
    // carrying one number are two samples with that number — the collector's
    // error, shown rather than merged into one sample counting both.
    await stage(obs(12, { ofvs: ofvs("7", "3") }));
    await stage(obs(9, { ofvs: ofvs("7", "5") }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(2);
    expect(await rows(conn, `SELECT inat_observation_id, sample_number, specimen_count FROM sample ORDER BY 1`))
      .toEqual([[9n, "7", 5], [12n, "7", 3]]);
    // Nothing is printed yet, so both are blocked until the volunteer fixes it.
    const held = `SELECT s.inat_observation_id, f.details FROM qc_finding f JOIN sample s ON s.entity_id = f.sample_id
                  WHERE f.rule_name = 'duplicate_sample_number' ORDER BY 1`;
    expect(await rows(conn, held)).toEqual([
      [9n, expect.stringContaining("sample number 7 used 2 times")],
      [12n, expect.stringContaining("sample number 7 used 2 times")],
    ]);
    // Each count is its own observation's, so nothing disagrees about counts.
    expect(await count("SELECT count(*) FROM qc_finding WHERE rule_name = 'count_mismatch'")).toBe(0);
    // The volunteer renumbers one on iNaturalist; until labels print, its
    // sample follows, and the next promotion clears both. Either one works:
    // each observation has a sample of its own.
    await stage(obs(9, { ofvs: ofvs("8", "5") }));
    expect((await promoteObservations(conn)).samplesMinted).toBe(0);
    expect(await rows(conn, `SELECT inat_observation_id, sample_number FROM sample ORDER BY 1`)).toEqual([[9n, "8"], [12n, "7"]]);
    expect(await rows(conn, held)).toEqual([]);
  });

  test("an observation another sample cites is not a claim on this one", async () => {
    // Fable's review of beeline-0199: a trap whose range takes in a day on
    // which the same collector numbered a net sample the same. The link is
    // the identity, so these are two samples, not one claimed twice.
    const trap = await insertCleanSample(conn, {
      kind: "'trap'", sample_number: "'9'", date_start: `DATE '${currentSeasonDate(7, 15)}'`, date_end: `DATE '${currentSeasonDate(7, 25)}'`,
      inat_observation_id: "21",
    });
    await insertCleanSample(conn, { sample_number: "'9'", date_start: `DATE '${currentSeasonDate(7, 20)}'`, date_end: `DATE '${currentSeasonDate(7, 20)}'`, inat_observation_id: "20" });
    await stage(obs(21, { observed_on: currentSeasonDate(7, 25), ofvs: ofvs("9", "3") }));
    await stage(obs(20, { observed_on: currentSeasonDate(7, 20), ofvs: ofvs("9", "2") }));
    await refreshObservationFields(conn);
    expect(await rows(conn, `SELECT rule_name FROM qc_finding WHERE rule_name LIKE '%sample_number%'`)).toEqual([]);
    expect(await rows(conn, `SELECT inat_id FROM sample_claiming_observation WHERE sample_id = ${trap}`)).toEqual([[21n]]);
  });
});

describe("one observation cited by several samples", () => {
  // beeline-15k. The legacy import carries it (the Label Czar's records share
  // one observation URL across sampleIDs); minting cannot make it. The two
  // same-collector shapes are the bead's own examples from the dev store.
  const shapes = async () =>
    rows(conn, "SELECT sample_id, inat_observation_id, samples_sharing, shape FROM sample_shared_observation ORDER BY sample_id");

  test("one collector, one day, two numbers", async () => {
    const a = await insertCleanSample(conn, {
      inat_observation_id: "129100300", sample_number: "'147'",
      date_start: "DATE '2022-07-31'", date_end: "DATE '2022-07-31'",
    });
    const b = await insertCleanSample(conn, {
      inat_observation_id: "129100300", sample_number: "'148'",
      date_start: "DATE '2022-07-31'", date_end: "DATE '2022-07-31'",
    });
    expect(await shapes()).toEqual([
      [a, 129100300n, 2, "same_date"],
      [b, 129100300n, 2, "same_date"],
    ]);
  });

  test("one collector, one number, two dates — and a different collector outranks both", async () => {
    const a = await insertCleanSample(conn, {
      inat_observation_id: "201443458", sample_number: "'1'",
      date_start: "DATE '2021-07-29'", date_end: "DATE '2021-07-29'",
    });
    const b = await insertCleanSample(conn, {
      inat_observation_id: "201443458", sample_number: "'1'",
      date_start: "DATE '2021-08-01'", date_end: "DATE '2021-08-01'",
    });
    expect((await shapes()).map((r) => r[3])).toEqual(["same_number", "same_number"]);

    await conn.run("INSERT INTO person (display_name) VALUES ('Bea Other')");
    const c = await insertCleanSample(conn, {
      inat_observation_id: "201443458", sample_number: "'9'",
      collector_id: "(SELECT max(entity_id) FROM person)",
    });
    expect(await shapes()).toEqual([
      [a, 201443458n, 3, "different_collectors"],
      [b, 201443458n, 3, "different_collectors"],
      [c, 201443458n, 3, "different_collectors"],
    ]);
  });

  test("a sample with no single primary collector makes the collector unknown, and is counted once", async () => {
    // count(DISTINCT person_id) ignores NULL, so a headless sample beside one
    // with a collector used to read as "one collector" (CodeRabbit on #123);
    // and two heads at position 1 would have been two member rows.
    const a = await insertCleanSample(conn, { inat_observation_id: "163515852", sample_number: "'12'" });
    const b = await insertCleanSample(conn, { inat_observation_id: "163515852", sample_number: "'13'" });
    await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${b}`);
    expect(await shapes()).toEqual([
      [a, 163515852n, 2, "collector_unknown"],
      [b, 163515852n, 2, "collector_unknown"],
    ]);

    await conn.run("INSERT INTO person (display_name) VALUES ('Bea Other')");
    await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position)
                    VALUES (${b}, (SELECT min(entity_id) FROM person), 1),
                           (${b}, (SELECT max(entity_id) FROM person), 1)`);
    expect(await shapes()).toEqual([
      [a, 163515852n, 2, "collector_unknown"],
      [b, 163515852n, 2, "collector_unknown"],
    ]);
  });

  test("a sample alone on its observation, or with none, is not named", async () => {
    await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'" });
    await insertCleanSample(conn, { sample_number: "'8'" });
    await insertCleanSample(conn, { sample_number: "'9'" });
    expect(await shapes()).toEqual([]);
  });
});

describe("descriptive fields are a fill-only refresh", () => {
  test("a gap is filled from the observation", async () => {
    // Why fill rather than write-once: inat_place is network-fetched, so a
    // reseeded store promotes before pnpm inat:fetch-places has run and mints
    // samples with no geography that no later fetch could repair.
    const sampleId = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'", locality: "NULL", county: "NULL",
    });
    await stage(obs(7));
    await promoteObservations(conn);
    expect(await one(`SELECT locality, county FROM sample WHERE entity_id = ${sampleId}`)).toEqual([
      "Corvallis",
      "Benton",
    ]);
  });

  test("a value a printed sample already holds is never overwritten", async () => {
    // Verified on the real corpus too: across 66,293 existing samples the
    // refresh changed 26 localities and 2 counties, all of them from NULL,
    // and overwrote nothing on any field. Printed, because an unprinted
    // sample's locality follows its observation instead (next test).
    const sampleId = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'", locality: "'Bald Hill'", county: "'Linn'",
    });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sampleId}, 1)`);
    await stage(obs(7));
    await promoteObservations(conn);
    expect(await one(`SELECT locality, county FROM sample WHERE entity_id = ${sampleId}`)).toEqual([
      "Bald Hill",
      "Linn",
    ]);
  });

  test("an unprinted sample's locality follows the observation, and nothing else does", async () => {
    // Only the locality is the volunteer's to correct upstream before print
    // (beeline-kza); the county keeps the fill-only terms.
    const sampleId = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'", locality: "'Bald Hill'", county: "'Linn'",
    });
    await stage(obs(7));
    await promoteObservations(conn);
    expect(await one(`SELECT locality, county FROM sample WHERE entity_id = ${sampleId}`)).toEqual([
      "Corvallis",
      "Linn",
    ]);
  });

  test("a sample frozen into a run that has not printed still follows; one whose run printed does not", async () => {
    // The lock is a fact about paper, not about the freeze (Peter,
    // 2026-09-14): printed_sample is what promotion reads, and a prepared
    // run's snapshot is what will print, so the record keeps following until
    // the run is printed or canceled.
    const { prepareRun, approveRun, markPrinted } = await import("../src/print-run.js");
    const sampleId = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'", locality: "'Bald Hill'", county: "'Linn'",
    });
    const person = Number((await one(`SELECT min(entity_id) FROM person`))?.[0]);
    const now = new Date("2026-09-21T16:00:00Z");
    const run = (await prepareRun(conn, { atlasId: null, personId: person, now }))!;
    await stage(obs(7));
    await promoteObservations(conn);
    expect(await one(`SELECT locality FROM sample WHERE entity_id = ${sampleId}`)).toEqual(["Corvallis"]);

    await conn.run(`UPDATE sample SET locality = 'Bald Hill' WHERE entity_id = ${sampleId}`);
    const later = new Date("2026-09-21T17:00:00Z");
    await approveRun(conn, run.printRunId, { personId: person, now: later });
    await markPrinted(conn, run.printRunId, { personId: person, now: later });
    await promoteObservations(conn);
    expect(await one(`SELECT locality FROM sample WHERE entity_id = ${sampleId}`)).toEqual(["Bald Hill"]);
  });

  test("a sample's count follows its observation, printed or not; zero or junk is not followed (beeline-ni5m.1, beeline-ni5m.18)", async () => {
    // The count is the declared count, what the volunteer says on iNaturalist;
    // what is on paper is a separate fact. Only a count that still makes the
    // observation a collection record is taken: zero and junk are
    // count_mismatch's to name.
    const unprinted = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "3" });
    const zeroed = await insertCleanSample(conn, { inat_observation_id: "8", sample_number: "'8'", specimen_count: "3" });
    const junk = await insertCleanSample(conn, { inat_observation_id: "9", sample_number: "'9'", specimen_count: "3" });
    const printed = await insertCleanSample(conn, { inat_observation_id: "10", sample_number: "'10'", specimen_count: "3" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${printed}, 1)`);
    await stage(obs(7, { ofvs: ofvs("7", "5") }));
    await stage(obs(8, { ofvs: ofvs("8", "0") }));
    await stage(obs(9, { ofvs: ofvs("9", "lots") }));
    await stage(obs(10, { ofvs: ofvs("10", "5") }));
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT entity_id, specimen_count FROM sample ORDER BY entity_id`)).toEqual([
      [unprinted, 5],
      [zeroed, 3],
      [junk, 3],
      [printed, 5],
    ]);
    // The followed samples agree with their observations, so nothing is
    // flagged there; zero and junk are named, since a sample left on its old
    // count because the observation's is not a number would otherwise print
    // that count without a word.
    expect(await rows(conn, `SELECT sample_id, details FROM qc_finding WHERE rule_name = 'count_mismatch' ORDER BY sample_id`)).toEqual([
      [zeroed, "observation says 0 but sample count is 3"],
      [junk, "observation says 'lots', which is not a count, but sample count is 3"],
    ]);
    // And the labels follow the count: five pending for the unprinted one, and
    // for the printed one only the four places nothing holds.
    expect(await one(`SELECT pending_count FROM pending_print_sample WHERE sample_id = ${unprinted}`)).toEqual([5]);
    expect(await one(`SELECT pending_count FROM pending_print_sample WHERE sample_id = ${printed}`)).toEqual([4]);
    // Promoting again changes nothing.
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT entity_id, specimen_count FROM sample ORDER BY entity_id`)).toEqual([
      [unprinted, 5], [zeroed, 3], [junk, 3], [printed, 5],
    ]);
  });

  test("two unprinted samples from two observations of one number each follow their own observation's count", async () => {
    // Neither is claimed by several observations once the observation another sample cites is not counted.
    const a = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "3" });
    const b = await insertCleanSample(conn, { inat_observation_id: "8", sample_number: "'7'", specimen_count: "3" });
    await stage(obs(7, { ofvs: ofvs("7", "5") }));
    await stage(obs(8, { ofvs: ofvs("7", "6") }));
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT entity_id, specimen_count FROM sample ORDER BY entity_id`)).toEqual([[a, 5], [b, 6]]);
  });

  test("a sample several observations claim keeps its own count", async () => {
    const sampleId = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "3" });
    await conn.run(`INSERT INTO sample_legacy_observation (sample_id, inat_observation_id) VALUES (${sampleId}, 7), (${sampleId}, 8)`);
    await stage(obs(7, { ofvs: ofvs("7", "5") }));
    await promoteObservations(conn);
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([3]);
  });

  test("a printed sample whose count rises prints only the new places; the freeze numbers them and the count is in its history", async () => {
    // GitHub #464: a volunteer raised the count after the labels printed.
    const { prepareRun, approveRun, markPrinted } = await import("../src/print-run.js");
    const { recordSampleChanges } = await import("../src/sample-change.js");
    const { duckdbReader } = await import("../src/person-change.js");
    const { scratchPaths } = await import("./helpers.js");
    const sampleId = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "3" });
    const person = Number((await one(`SELECT min(entity_id) FROM person`))?.[0]);
    // Print its three labels through a real run.
    const first = (await prepareRun(conn, { atlasId: null, personId: person, now: new Date("2026-09-21T16:00:00Z") }))!;
    const t1 = new Date("2026-09-21T17:00:00Z");
    await approveRun(conn, first.printRunId, { personId: person, now: t1 });
    await markPrinted(conn, first.printRunId, { personId: person, now: t1 });
    expect(await rows(conn, `SELECT specimen_number FROM specimen_on_paper WHERE sample_id = ${sampleId} ORDER BY 1`)).toEqual([[1], [2], [3]]);
    expect(await rows(conn, `SELECT 1 FROM printed_sample WHERE sample_id = ${sampleId}`)).toHaveLength(1);

    const paths = await scratchPaths();
    const samplePaths = { log: paths.sampleChangesPath, state: paths.sampleStatePath };
    await recordSampleChanges(duckdbReader(conn), samplePaths, { source: "observation_promotion" });

    await stage(obs(7, { ofvs: ofvs("7", "5") }));
    await promoteObservations(conn);
    await recordSampleChanges(duckdbReader(conn), samplePaths, { source: "observation_promotion" });
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([5]);
    expect(await rows(conn, `SELECT 1 FROM qc_finding WHERE rule_name IN ('count_mismatch', 'count_below_printed')`)).toEqual([]);
    expect(await one(`SELECT pending_count FROM pending_print_sample WHERE sample_id = ${sampleId}`)).toEqual([2]);
    const changes = (await storedSampleChanges(conn)).filter((c) => c.field === "specimen_count");
    expect(changes.map((c) => [c.new_value, c.source])).toEqual([["5", "observation_promotion"]]);

    const second = (await prepareRun(conn, { atlasId: null, personId: person, now: new Date("2026-09-22T16:00:00Z") }))!;
    expect(await rows(conn, `SELECT s.specimen_number FROM printed_label pl JOIN specimen s ON s.entity_id = pl.specimen_id WHERE pl.print_run_id = ${second.printRunId} ORDER BY 1`)).toEqual([[4], [5]]);
    expect(await rows(conn, `SELECT 1 FROM pending_print_sample WHERE sample_id = ${sampleId} AND pending_count > 0`)).toEqual([]);

    // Promoting again, with a run holding the new labels, changes nothing.
    await promoteObservations(conn);
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([5]);
  });

  test("a printed sample whose count falls below what is on paper follows it down; count_below_printed names it and nothing is pending", async () => {
    const sampleId = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "3" });
    for (const n of [1, 2, 3]) await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sampleId}, ${n})`);
    await stage(obs(7, { ofvs: ofvs("7", "2") }));
    await promoteObservations(conn);
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([2]);
    expect(await rows(conn, `SELECT details FROM qc_finding WHERE rule_name = 'count_below_printed'`)).toEqual([["3 specimens printed but count is 2"]]);
    expect(await rows(conn, `SELECT 1 FROM pending_print_sample WHERE sample_id = ${sampleId} AND pending_count > 0`)).toEqual([]);
  });

  test("a printed settled sample whose count rises waits for a release before anything is pending", async () => {
    const { SETTLED_SEASON } = await import("./helpers.js");
    const sampleId = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'", specimen_count: "3",
      date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'`,
    });
    for (const n of [1, 2, 3]) await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sampleId}, ${n})`);
    await stage(obs(7, { observed_on: `${SETTLED_SEASON}-07-14`, ofvs: ofvs("7", "5") }));
    await promoteObservations(conn);
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([5]);
    expect(await rows(conn, `SELECT 1 FROM pending_print_sample WHERE sample_id = ${sampleId}`)).toEqual([]);
  });

  test("two samples citing one observation keep their own counts, and count_mismatch names the difference", async () => {
    // Old Beeline printed pairs of samples against one observation (such as
    // 366102324: 10 specimens and 7); one count cannot be right for both.
    const big = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "10" });
    const small = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7b'", specimen_count: "7" });
    await stage(obs(7, { ofvs: ofvs("7", "10") }));
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT entity_id, specimen_count FROM sample WHERE entity_id IN (${big}, ${small}) ORDER BY entity_id`)).toEqual([[big, 10], [small, 7]]);
    expect(await rows(conn, `SELECT sample_id, details FROM qc_finding WHERE rule_name = 'count_mismatch'`)).toEqual([
      [small, "observation says 10 but sample count is 7"],
    ]);
  });

  test("a printed sample that several observations claim does not follow the one it cites", async () => {
    // sample_multi_observation: observation 8 also claims sample 7 (same collector,
    // number and day), so observation 7's count is not the sample's.
    const sampleId = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "13" });
    for (const n of [1, 2, 3]) await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sampleId}, ${n})`);
    await stage(obs(7, { ofvs: ofvs("7", "19") }));
    await stage(obs(8, { ofvs: ofvs("7", "6") }));
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT 1 FROM sample_multi_observation WHERE sample_id = ${sampleId}`)).toHaveLength(1);
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([13]);
  });

  test("a printed sample whose observation was renumbered or redated does not follow; an unprinted one does", async () => {
    const renumbered = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "3" });
    const redated = await insertCleanSample(conn, { inat_observation_id: "8", sample_number: "'8'", specimen_count: "3" });
    const unprinted = await insertCleanSample(conn, { inat_observation_id: "9", sample_number: "'9'", specimen_count: "3" });
    for (const id of [renumbered, redated]) await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${id}, 1)`);
    await stage(obs(7, { ofvs: ofvs("70", "5") }));
    await stage(obs(8, { observed_on: currentSeasonDate(8, 20), ofvs: ofvs("8", "5") }));
    await stage(obs(9, { ofvs: ofvs("9", "5") }));
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT entity_id, specimen_count FROM sample WHERE entity_id IN (${renumbered}, ${redated}, ${unprinted}) ORDER BY entity_id`)).toEqual([
      [renumbered, 3], [redated, 3], [unprinted, 5],
    ]);
  });

  test("a released printed sample keeps the count it was released at", async () => {
    const sampleId = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "3" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sampleId}, 1)`);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${sampleId}, 'release')`);
    await stage(obs(7, { ofvs: ofvs("7", "5") }));
    await promoteObservations(conn);
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([3]);
  });

  test("a count staff set on a printed trap sample with its own observation stays through promotion", async () => {
    const { setSpecimenCount } = await import("../src/app/sample-corrections.js");
    const { createKysely } = await import("../src/db.js");
    const { scratchPaths } = await import("./helpers.js");
    const sam = Number(((await rows(conn, `INSERT INTO person (display_name) VALUES ('Sam Staff') RETURNING entity_id`))[0] as number[])[0]);
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${sam}, 3, 'samstaff')`);
    const sampleId = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'", kind: "'trap'", protocol: "'vane trap'", specimen_count: "3",
    });
    for (const n of [1, 2, 3]) await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sampleId}, ${n})`);
    const paths = await scratchPaths();
    const deps = {
      db: createKysely(instance), conn,
      correctionsPath: paths.correctionsPath, sampleOverlayPath: paths.sampleOverlayPath,
      samplePaths: { log: paths.sampleChangesPath, state: paths.sampleStatePath },
      syncJobRunning: () => false,
    };
    const staff = { personId: sam, signedInPersonId: sam, login: "samstaff", staff: true, impersonating: false };
    const saved = await setSpecimenCount(deps, staff, sampleId, { count: "6", note: "", problemFor: (p: string) => p } as never);
    expect(saved).toMatchObject({ ok: true, outcome: "saved", specimen_count: 6 });
    await stage(obs(7, { ofvs: ofvs("7", "3") }));
    await promoteObservations(conn);
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${sampleId}`)).toEqual([6]);
  });

  test("once one of a pair stops sharing the observation, the other follows it on the next promotion", async () => {
    // Accepted: sharing is judged afresh each promotion, and relinking is a deliberate staff repair.
    const a = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7'", specimen_count: "4" });
    const b = await insertCleanSample(conn, { inat_observation_id: "7", sample_number: "'7b'", specimen_count: "7" });
    await stage(obs(7, { ofvs: ofvs("7", "10") }));
    await promoteObservations(conn);
    expect(await rows(conn, `SELECT entity_id, specimen_count FROM sample WHERE entity_id IN (${a}, ${b}) ORDER BY 1`)).toEqual([[a, 4], [b, 7]]);
    await conn.run(`UPDATE sample SET inat_observation_id = NULL WHERE entity_id = ${b}`);
    await promoteObservations(conn);
    expect(await one(`SELECT specimen_count FROM sample WHERE entity_id = ${a}`)).toEqual([10]);
  });

  test("the floral host follows the observation, printed or not: id, name and rank together", async () => {
    // Peter, 2026-10-31 (beeline-ni5m.7): a host identification corrected on
    // iNaturalist years later is wanted, and no label carries the host, so
    // printing does not stop it. The legacy name typed apart from the
    // observation (beeline-z9j) is replaced along with the id it lacked.
    const imported = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'",
      host_name_as_observed: "'Ericameria nauseosa'", host_inat_taxon_id: "NULL", host_rank: "NULL",
    });
    const printed = await insertCleanSample(conn, {
      inat_observation_id: "8", sample_number: "'8'",
      host_name_as_observed: "'Rubus'", host_inat_taxon_id: "12345", host_rank: "'genus'",
    });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${printed}, 1)`);
    await stage(obs(7, { taxon: { id: 47604, name: "Rubus", rank: "genus", ancestor_ids: [48460, 47126, 211194, 47604] } }));
    await stage(obs(8, { ofvs: ofvs("8", "3"), taxon: { id: 54321, name: "Rubus ursinus", rank: "species", ancestor_ids: [48460, 47126, 211194, 47604, 54321] } }));
    await promoteObservations(conn);
    expect(await one(`SELECT host_inat_taxon_id, host_name_as_observed, host_rank FROM sample WHERE entity_id = ${imported}`))
      .toEqual([47604n, "Rubus", "genus"]);
    expect(await one(`SELECT host_inat_taxon_id, host_name_as_observed, host_rank FROM sample WHERE entity_id = ${printed}`))
      .toEqual([54321n, "Rubus ursinus", "species"]);
  });

  test("an observation with no taxon leaves the sample's host as it is", async () => {
    // Bees off no flower, or an identification withdrawn while the
    // community's is pending: the sample keeps what it has until the
    // observation names a plant again.
    const kept = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'",
      host_name_as_observed: "'Ericameria nauseosa'", host_inat_taxon_id: "NULL",
    });
    await stage(obs(7, { taxon: null }));
    await promoteObservations(conn);
    expect(await one(`SELECT host_inat_taxon_id, host_name_as_observed FROM sample WHERE entity_id = ${kept}`))
      .toEqual([null, "Ericameria nauseosa"]);
  });

  // Homo sapiens is how an iNaturalist user flags an observation as not one of anything (Peter,
  // 2026-11-15, beeline-rfkj.11): no host, not a host that is not a plant. 43584 is its real id;
  // the ancestry is shortened, keeping what matters, that Tracheophyta (211194) is not in it.
  const human = { id: 43584, name: "Homo sapiens", rank: "species", ancestor_ids: [48460, 1, 2, 40151, 43583, 43584] };
  const bee = { id: 57669, name: "Andrena", rank: "genus", ancestor_ids: [48460, 1, 47120, 47158, 57669] };
  const hostFinding = (sampleId: number) =>
    count(`SELECT count(*) FROM qc_finding WHERE rule_name = 'non_tracheophyte_host' AND sample_id = ${sampleId}`);

  test("an observation identified as Homo sapiens mints a sample with no host, and the host rule is silent", async () => {
    await stage(obs(7, { taxon: human }));
    await promoteObservations(conn);
    const [[minted]] = (await rows(conn, "SELECT entity_id FROM sample")) as [[number]];
    expect(await one(`SELECT host_inat_taxon_id, host_name_as_observed, host_rank FROM sample WHERE entity_id = ${minted}`))
      .toEqual([null, null, null]);
    expect(await hostFinding(minted)).toBe(0);
    // The projection still says what iNaturalist said: only the sample's reading of it changes.
    expect(await one("SELECT host_taxon_id, host_taxon_name FROM observation_field WHERE inat_id = 7")).toEqual([43584n, "Homo sapiens"]);
  });

  test("an observation that turns Homo sapiens leaves a plant host as it is", async () => {
    const kept = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'",
      host_name_as_observed: "'Rubus'", host_inat_taxon_id: "47604", host_rank: "'genus'",
    });
    await stage(obs(7, { taxon: human }));
    await promoteObservations(conn);
    expect(await one(`SELECT host_inat_taxon_id, host_name_as_observed, host_rank FROM sample WHERE entity_id = ${kept}`))
      .toEqual([47604n, "Rubus", "genus"]);
    expect(await hostFinding(kept)).toBe(0);
  });

  test("an observation that turns Homo sapiens clears a host the taxon cache knows is no plant, and keeps one it knows is", async () => {
    // The bee identified as the subject, then the flag: kept, the sample would print with the bee
    // as its host and the rule, which reads the flagged observation, would no longer say so.
    const lineage = async (id: number, ancestors: number[]) => {
      for (const [depth, a] of [id, ...ancestors].entries()) {
        await conn.run(`INSERT INTO inat_taxon_ancestor VALUES (${id}, ${a}, ${depth})`);
      }
    };
    await lineage(57669, [47158, 47120, 1, 48460]);
    await lineage(47604, [211194, 47126, 48460]);
    const wasBee = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'",
      host_name_as_observed: "'Andrena'", host_inat_taxon_id: "57669", host_rank: "'genus'",
    });
    const wasPlant = await insertCleanSample(conn, {
      inat_observation_id: "8", sample_number: "'8'",
      host_name_as_observed: "'Rubus'", host_inat_taxon_id: "47604", host_rank: "'genus'",
    });
    // A bee the cache has not read: nothing says it is no plant, so it stays.
    const unread = await insertCleanSample(conn, {
      inat_observation_id: "9", sample_number: "'9'",
      host_name_as_observed: "'Apis mellifera'", host_inat_taxon_id: "47219", host_rank: "'species'",
    });
    await stage(obs(7, { taxon: human }));
    await stage(obs(8, { ofvs: ofvs("8", "3"), taxon: human }));
    await stage(obs(9, { ofvs: ofvs("9", "3"), taxon: human }));
    await promoteObservations(conn);
    const host = (id: number) => one(`SELECT host_inat_taxon_id, host_name_as_observed, host_rank FROM sample WHERE entity_id = ${id}`);
    expect(await host(wasBee)).toEqual([null, null, null]);
    expect(await host(wasPlant)).toEqual([47604n, "Rubus", "genus"]);
    expect(await host(unread)).toEqual([47219n, "Apis mellifera", "species"]);
  });

  test("the bee identified as the observation's subject is still a host that is not a plant", async () => {
    await stage(obs(7, { taxon: bee }));
    await promoteObservations(conn);
    const [[minted]] = (await rows(conn, "SELECT entity_id FROM sample")) as [[number]];
    expect(await one(`SELECT host_inat_taxon_id, host_name_as_observed FROM sample WHERE entity_id = ${minted}`)).toEqual([57669n, "Andrena"]);
    expect(await hostFinding(minted)).toBe(1);
  });

  test("a host read by its name that its observation then gives an id is read by the id, once (beeline-rfkj.5)", async () => {
    for (const id of [47604, 54321]) {
      await conn.run(`INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, is_active) VALUES (${id}, '${id === 47604 ? "Rubus" : "Rubus ursinus"}', '${id === 47604 ? "genus" : "species"}', ${id === 47604 ? 20 : 10}, true)`);
      await conn.run(`INSERT INTO inat_taxon_ancestor VALUES (${id}, ${id}, 0)`);
    }
    await conn.run("INSERT INTO plant_name_lookup (name_key, expected_rank, total_results, read_in_full) VALUES ('rubus', 'genus', 1, true)");
    await conn.run("INSERT INTO plant_name_lookup_hit VALUES ('rubus', 'genus', 47604, 'Rubus', 'genus', true, 'Rubus')");
    const named = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'", host_name_as_observed: "'Rubus'", host_inat_taxon_id: "NULL", host_rank: "'genus'",
    });
    await refreshPlantCommonNames(conn);
    const read = () => rows(conn, `SELECT inat_taxon_id, resolved_by FROM sample_host WHERE sample_id = ${named}`);
    expect(await read()).toEqual([[47604n, "name"]]);
    await stage(obs(7, { taxon: { id: 54321, name: "Rubus ursinus", rank: "species", ancestor_ids: [48460, 47126, 211194, 47604, 54321] } }));
    await promoteObservations(conn);
    // No refresh since: the copy still holds the name, which nothing reads for a sample with an id.
    expect(await read()).toEqual([[54321n, "id"]]);
  });

  test("an atlas a human assigned is not moved by the lookup", async () => {
    // A row with a NULL atlas and assigned_by set is a person stating
    // "belongs to none" — the one state the CHECK admits a NULL atlas for —
    // and the refresh reads a worklist that excludes every human assignment.
    const sampleId = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'",
    });
    await conn.run(
      `INSERT INTO sample_atlas (sample_id, atlas_id, assigned_by)
       VALUES (${sampleId}, NULL, (SELECT min(entity_id) FROM person))`,
    );
    await stage(obs(7));
    await promoteObservations(conn);
    expect(await one(`SELECT atlas_id FROM sample_atlas WHERE sample_id = ${sampleId}`)).toEqual([null]);
  });

  test("a sample minted before its geography was cached gets its atlas on the next pass", async () => {
    // The gap the column version made permanent (beeline-6e9): the atlas was
    // set at INSERT or never, so the reseed recipe's fetch-places-first
    // ordering was load-bearing. Now the refresh drains sample_atlas_unfilled.
    const sampleId = await insertCleanSample(conn, {
      inat_observation_id: "7", sample_number: "'7'",
    });
    expect(await count("SELECT count(*) FROM sample_atlas_unfilled")).toBe(1);
    await stage(obs(7));
    await promoteObservations(conn);
    expect(await one(`SELECT a.code FROM sample_atlas sa JOIN program a ON a.entity_id = sa.atlas_id
                      WHERE sa.sample_id = ${sampleId}`)).toEqual(["OBA"]);
    expect(await count("SELECT count(*) FROM sample_atlas_unfilled")).toBe(0);
  });
});

describe("the locality a minted sample carries", () => {
  /** Every guess here is a real place_guess from the dev corpus. */
  test.each([
    ["Corvallis, OR, US", "Corvallis"],
    // Not three parts, which the reference rule refuses outright.
    ["Steigerwald NWR", "Steigerwald NWR"],
    // Four parts whose SECOND component is the town.
    ["Peckham Rd, Wilder, ID, US", "Wilder"],
    ["USA, OR, SilverLake, NF road 2916", "SilverLake"],
    // A street number carries no listed suffix and fits in 18 characters.
    ["3334 NW Covey Run, Corvallis, OR 97330, USA", "Corvallis"],
    // A plus code is not a place name, however short (beeline-kza).
    ["MGF8+RH, Minidoka, ID 83350, USA", "Minidoka"],
    ["QXV6+PF6, Suthep, Mueang Chiang Mai District, Chiang Mai 50200, Thailand", "Suthep"],
    // Synthetic: a plus code shortened to two characters before the '+', the
    // form that starts with a letter and so escapes the house-number clause.
    ["CF+6X, Minidoka, ID 83350, USA", "Minidoka"],
    // Coarse: the volunteer's to fix upstream on iNaturalist, which is SOP.
    ["Oregon, US", null],
    ["Wheeler County, US-OR, US", null],
    ["United States", null],
    // Too long for a label, and taken as written anyway: the locality rule
    // flags it and the volunteer shortens it upstream (beeline-kza).
    ["Leach Botanical Garden", "Leach Botanical Garden"],
    // Used to skip to Skykomish, 12.3 km from the trail.
    ["Deception Creek Trail, Skykomish, WA, US", "Deception Creek Trail"],
    // Used to take the postcode.
    ["Okanagan-Similkameen, BC V0H 1T5, Canada", "Okanagan-Similkameen"],
  ])("%s -> %s", async (guess, expected) => {
    await stage(obs(7, { place_guess: guess, place_ids: [1, 10, 484] }));
    await promoteObservations(conn);
    expect(await one("SELECT locality FROM sample")).toEqual([expected]);
  });

  test("a place name too long for a label is flagged, and shortening it upstream clears the flag", async () => {
    // Minting used to skip such a name for the town behind it and raise no
    // finding at all — Skykomish, 12.3 km from this trail (beeline-kza). Now
    // the name is kept and flagged, and the flag has to be clearable: nobody
    // can edit an iNat-linked sample in the app, so the fix is the
    // volunteer's on iNaturalist and an unprinted sample follows it. The
    // first guess is real; the shortened one is synthetic, the fix a
    // volunteer would make.
    await stage(obs(7, { place_guess: "Deception Creek Trail, Skykomish, WA, US" }));
    await promoteObservations(conn);
    expect(await one("SELECT locality FROM sample")).toEqual(["Deception Creek Trail"]);
    expect(await count("SELECT count(*) FROM qc_finding WHERE rule_name = 'locality_format'")).toBe(1);

    await stage(obs(7, { place_guess: "Deception Creek Tr, Skykomish, WA, US" }));
    await promoteObservations(conn);
    expect(await one("SELECT locality FROM sample")).toEqual(["Deception Creek Tr"]);
    expect(await count("SELECT count(*) FROM qc_finding WHERE rule_name = 'locality_format'")).toBe(0);
  });

  test("once its labels print, a sample's locality stops following the observation", async () => {
    // A specimen row is what printing leaves behind, and after it the
    // locality is what the label says (CONTEXT.md, Upstream).
    await stage(obs(7, { place_guess: "Corvallis, OR, US" }));
    await promoteObservations(conn);
    await conn.run("INSERT INTO specimen (sample_id, specimen_number) SELECT entity_id, 1 FROM sample");
    await stage(obs(7, { place_guess: "Philomath, OR, US" }));
    await promoteObservations(conn);
    expect(await one("SELECT locality FROM sample")).toEqual(["Corvallis"]);
  });

  test("the private place guess wins, as the private coordinates and place ids do", async () => {
    await stage(obs(7, { place_guess: "Corvallis, OR, US", private_place_guess: "Bald Hill, OR, US" }));
    await promoteObservations(conn);
    expect(await one("SELECT locality FROM sample")).toEqual(["Bald Hill"]);
  });

  test("the street-suffix predicate takes Saint for a place name", async () => {
    // observation_locality picks a locality from the place guess, skipping a
    // street. beeline-4dt: 'st' is Saint here, so the component is a place
    // name and the sample gets a locality it used to be refused, and the
    // locality check raises nothing about it.
    const [[pattern]] = (await rows(conn, "SELECT locality_street_suffix_pattern()")) as [[string]];
    expect(pattern).toContain("boulevard");
    await stage(obs(7, { place_guess: "St Helens, OR, US", ofvs: ofvs("7", "1") }));
    await promoteObservations(conn);
    expect(await one("SELECT locality FROM sample")).toEqual(["St Helens"]);
    expect(await count("SELECT count(*) FROM qc_finding WHERE rule_name = 'locality_format'")).toBe(0);
  });

  // The county is its own label field, so a locality restating it prints
  // nothing — and since the rule takes the FIRST usable component, and these
  // guesses put the county first, it beat the town sitting right behind it.
  // Only the long spelling was ever refused, and only by the accident of
  // `lane` and `county` being street suffixes; beeline-4dt's anchor takes
  // the accident away, so the administrative clause states it (beeline-bev).
  test.each([
    ["Benton Co., Bald Hill, OR, US", "Bald Hill"],
    ["Benton Co, Bald Hill, OR, US", "Bald Hill"],
    ["Benton County, Bald Hill, OR, US", "Bald Hill"],
    // A bare county and nothing else is a guess too coarse to use, which is
    // the volunteer's to fix upstream on iNaturalist.
    ["Benton Co., OR, US", null],
    // But NEVER the bare name: a county is routinely named after its own
    // seat and iNaturalist writes plain 'City, State, Country', so this is
    // the city of Benton and not Benton County. Matching bare would take
    // the locality off 1,304 observations in the corpus — Hood River,
    // Yakima, Nanaimo, Walla Walla, Spokane — to catch the ~200 that are
    // genuinely coarse. The state clause beside it can afford an exact
    // match because a state's name is not a town in that same state.
    ["Benton, OR, US", "Benton"],
  ])("the observation's own county is not a locality: %s -> %s", async (guess, expected) => {
    await stage(obs(7, { place_guess: guess }));
    await promoteObservations(conn);
    expect(await one("SELECT locality FROM sample")).toEqual([expected]);
  });
});

/**
 * Two members of a household share one iNaturalist login (beeline-v0j): the
 * login is Gretchen's, and Robert, who has no account, may be named the
 * sample's first collector. A sample is found through its first collector's
 * account and through the account that posted the observation it cites, so
 * the household's other observations keep matching it after the change.
 */
describe("a sample found through the observer of the observation it cites", () => {
  const PANDG = 200;
  let gretchen: number;
  let robert: number;

  const newPerson = async (name: string) =>
    Number(((await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]])[0][0]);
  const household = (id: number) => obs(id, { user: { id: PANDG, login: "pandg", name: "Gretchen" } });
  const setFirstCollector = (sampleId: number, personId: number) =>
    conn.run(`UPDATE sample_collector SET person_id = ${personId} WHERE sample_id = ${sampleId} AND position = 1`);

  /** A printed sample citing observation 7 of the household login, first collector Gretchen. */
  async function printedSample(): Promise<number> {
    gretchen = await newPerson("Gretchen Household");
    robert = await newPerson("Robert Household");
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${gretchen}, ${PANDG}, 'pandg')`);
    const sampleId = await insertCleanSample(conn, { sample_number: "'7'", inat_observation_id: "7", collector_id: String(gretchen) });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, 1, '26000001')`);
    await stage(household(7));
    await refreshObservationFields(conn);
    return sampleId;
  }

  test("the accounts of a sample are its first collector's and its cited observation's observer, one row each", async () => {
    const sampleId = await printedSample();
    const accounts = async () => await rows(conn, `SELECT sample_id, user_id FROM sample_match_account WHERE sample_id = ${sampleId} ORDER BY user_id`);
    // The observer is the first collector, so one row.
    expect(await accounts()).toEqual([[sampleId, BigInt(PANDG)]]);
    await setFirstCollector(sampleId, robert);
    // Robert has no account, and the cited observation's observer is still found.
    expect(await accounts()).toEqual([[sampleId, BigInt(PANDG)]]);
    // Both accounts when the first collector holds another login.
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${robert}, 300, 'robert')`);
    expect(await accounts()).toEqual([[sampleId, BigInt(PANDG)], [sampleId, 300n]]);
  });

  test("a second observation of one number and day is still matched to a reassigned printed sample, and minted beside nothing", async () => {
    const sampleId = await printedSample();
    await setFirstCollector(sampleId, robert);
    await stage(household(8));
    await refreshObservationFields(conn);
    expect(await rows(conn, `SELECT sample_id, lead_inat_id, person_id FROM sample_mint_match`)).toEqual([[sampleId, 8n, gretchen]]);
    expect(await count("SELECT count(*) FROM sample_mint_pending")).toBe(0);
    const counts = await promoteObservations(conn);
    expect(counts).toMatchObject({ samplesMinted: 0 });
    expect(await count("SELECT count(*) FROM sample")).toBe(1);
    // It claims the sample beside the cited one, and is named as another observation of it.
    expect(await rows(conn, `SELECT inat_id FROM sample_claiming_observation WHERE sample_id = ${sampleId} ORDER BY inat_id`)).toEqual([[7n], [8n]]);
    expect(await rows(conn, `SELECT sample_id, cited_inat_id, other_observations FROM sample_multi_observation`)).toEqual([[sampleId, 7n, 1]]);
    // Promotion binds no account to anybody: the login stays Gretchen's.
    expect(await rows(conn, `SELECT person_id, inat_user_id, login FROM inat_account WHERE inat_user_id = ${PANDG}`)).toEqual([[gretchen, BigInt(PANDG), "pandg"]]);
    expect(await count(`SELECT count(*) FROM inat_account WHERE person_id = ${robert}`)).toBe(0);
    expect(counts.accountConflicts).toBe(1);
  });

  test("two samples of a household with one number on one day stay two, each citing its own observation", async () => {
    const first = await printedSample();
    const second = await insertCleanSample(conn, { sample_number: "'7'", inat_observation_id: "8", collector_id: String(robert) });
    await stage(household(8));
    await refreshObservationFields(conn);
    expect(await count("SELECT count(*) FROM sample_mint_match")).toBe(0);
    expect(await rows(conn, `SELECT sample_id, inat_id FROM sample_claiming_observation ORDER BY sample_id`)).toEqual([[first, 7n], [second, 8n]]);
  });

  test("a login nobody holds is bound to the one person whose samples cite it, and an unheld one reassigned to an accountless first collector is bound to them", async () => {
    // Recorded as it is, not endorsed (beeline-v0j): when every sample citing
    // an unheld login has the same accountless first collector, the harvest
    // cannot tell whose login it is and binds it to them. Where another
    // person's sample cites it too, the pairs are ambiguous and nothing is bound.
    const robertOnly = await newPerson("Robert Only");
    const lone = await insertCleanSample(conn, { sample_number: "'9'", inat_observation_id: "9", collector_id: String(robertOnly) });
    await stage(household(9));
    expect(await promoteObservations(conn)).toMatchObject({ accountsLinked: 1, accountConflicts: 0 });
    expect(await rows(conn, `SELECT person_id, login FROM inat_account WHERE inat_user_id = ${PANDG}`)).toEqual([[robertOnly, "pandg"]]);
    // The reverse: a second person's sample citing the same login makes it ambiguous.
    await conn.run(`DELETE FROM inat_account WHERE inat_user_id = ${PANDG}`);
    const other = await newPerson("Gretchen Other");
    await insertCleanSample(conn, { sample_number: "'10'", inat_observation_id: "10", collector_id: String(other) });
    await stage(household(10));
    expect(lone).toBeGreaterThan(0);
    expect(await promoteObservations(conn)).toMatchObject({ accountsLinked: 0, accountConflicts: 2 });
    expect(await count(`SELECT count(*) FROM inat_account WHERE inat_user_id = ${PANDG}`)).toBe(0);
  });

  test("a sample citing nothing, and one whose first collector is the observer, are found as before", async () => {
    const free = await insertCleanSample(conn, { sample_number: "'7'", collector_id: String(ada) });
    const nobody = await newPerson("No Account");
    const unlinked = await insertCleanSample(conn, { sample_number: "'8'", collector_id: String(nobody) });
    const citing = await insertCleanSample(conn, { sample_number: "'9'", inat_observation_id: "9", collector_id: String(ada) });
    await stage(obs(7));
    await stage(obs(9, { ofvs: ofvs("9", "3") }));
    await refreshObservationFields(conn);
    // Only Ada's account, where a sample has one at all.
    expect(await rows(conn, `SELECT sample_id, user_id FROM sample_match_account ORDER BY sample_id`)).toEqual([[free, 100n], [citing, 100n]]);
    expect(unlinked).toBeGreaterThan(0);
    expect(await rows(conn, `SELECT sample_id, lead_inat_id FROM sample_mint_free_link`)).toEqual([[free, 7n]]);
    expect(await count("SELECT count(*) FROM sample_mint_ambiguous")).toBe(0);
    expect(await count("SELECT count(*) FROM sample_mint_pending")).toBe(0);
  });
});

/**
 * A household that shares one login divides its sample numbers (GitHub #472,
 * beeline-nfw2): the person whose range holds an observation's number becomes
 * the first collector of the sample minted from it. Production's pandg login is
 * Gretchen's, with Robert holding numbers 1 to 100; tom_julie is Tom's, with
 * Julie holding 101 and up.
 */
describe("a sample minted from a shared login goes to the person whose numbers hold its number", () => {
  const PANDG = 200;
  const TOM_JULIE = 300;
  let gretchen: number;
  let robert: number;
  let tom: number;
  let julie: number;

  const newPerson = async (name: string) =>
    Number(((await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]])[0][0]);
  const posted = (id: number, user: number, login: string, sampleNumber: string) =>
    obs(id, { user: { id: user, login, name: login }, ofvs: ofvs(sampleNumber, "3") });
  const firstCollector = async (inatId: number) =>
    (
      await one(`SELECT pc.person_id FROM sample s JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id WHERE s.inat_observation_id = ${inatId}`)
    )?.[0];

  beforeEach(async () => {
    gretchen = await newPerson("Gretchen Household");
    robert = await newPerson("Robert Household");
    tom = await newPerson("Tom Household");
    julie = await newPerson("Julie Household");
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${gretchen}, ${PANDG}, 'pandg')`);
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${tom}, ${TOM_JULIE}, 'tom_julie')`);
    await conn.run(
      `INSERT INTO shared_login_number_range (person_id, inat_user_id, number_from, number_to) VALUES (${robert}, ${PANDG}, 1, 100), (${julie}, ${TOM_JULIE}, 101, NULL)`,
    );
  });

  test("a number inside the range mints with that person first, and one outside with the account's holder", async () => {
    await stage(posted(41, PANDG, "pandg", "5"));
    await stage(posted(42, PANDG, "pandg", "105"));
    await stage(posted(43, TOM_JULIE, "tom_julie", "102"));
    await stage(posted(44, TOM_JULIE, "tom_julie", "3"));
    await stage(posted(45, PANDG, "pandg", "100"));
    await stage(posted(46, PANDG, "pandg", "101"));
    expect(await promoteObservations(conn)).toMatchObject({ samplesMinted: 6 });
    expect(await firstCollector(41)).toBe(robert);
    expect(await firstCollector(42)).toBe(gretchen);
    expect(await firstCollector(43)).toBe(julie);
    expect(await firstCollector(44)).toBe(tom);
    // The ends of the range belong to it.
    expect(await firstCollector(45)).toBe(robert);
    expect(await firstCollector(46)).toBe(gretchen);
  });

  test("a number that is not wholly digits goes to the account's holder", async () => {
    await stage(posted(51, PANDG, "pandg", "A5"));
    await stage(posted(52, PANDG, "pandg", "05x"));
    await stage(posted(53, PANDG, "pandg", "05"));
    await promoteObservations(conn);
    expect(await firstCollector(51)).toBe(gretchen);
    expect(await firstCollector(52)).toBe(gretchen);
    // "05" is a whole number written with a leading zero.
    expect(await firstCollector(53)).toBe(robert);
  });

  test("an observer outside any range, and a login with no range at all, are unchanged", async () => {
    await stage(obs(61));
    await promoteObservations(conn);
    expect(await firstCollector(61)).toBe(ada);
  });

  test("the pending view names the person the sample will go to, and the observer's account stays the one it is matched by", async () => {
    await stage(posted(71, PANDG, "pandg", "5"));
    await refreshObservationFields(conn);
    expect(await rows(conn, `SELECT person_id, user_id FROM sample_mint_pending`)).toEqual([[robert, BigInt(PANDG)]]);
  });

  test("an existing sample is not changed, and the household's later observation is matched to it", async () => {
    const existing = await insertCleanSample(conn, { sample_number: "'5'", collector_id: String(gretchen) });
    await stage(posted(81, PANDG, "pandg", "5"));
    const counts = await promoteObservations(conn);
    expect(counts).toMatchObject({ samplesMinted: 0 });
    expect(await rows(conn, `SELECT person_id FROM sample_collector WHERE sample_id = ${existing}`)).toEqual([[gretchen]]);
    expect(await count("SELECT count(*) FROM sample")).toBe(1);
  });

  test("a minted sample renumbered on iNaturalist afterwards keeps its collector", async () => {
    await stage(posted(91, PANDG, "pandg", "5"));
    await promoteObservations(conn);
    expect(await firstCollector(91)).toBe(robert);
    await stage(posted(91, PANDG, "pandg", "105"));
    await promoteObservations(conn);
    expect(await firstCollector(91)).toBe(robert);
  });

  test("minting changes no account: Robert and Julie gain none, and Gretchen and Tom keep theirs", async () => {
    await stage(posted(101, PANDG, "pandg", "5"));
    await stage(posted(102, TOM_JULIE, "tom_julie", "102"));
    expect(await promoteObservations(conn)).toMatchObject({ samplesMinted: 2 });
    expect(await rows(conn, `SELECT person_id, inat_user_id, login FROM inat_account WHERE inat_user_id IN (${PANDG}, ${TOM_JULIE}) ORDER BY inat_user_id`)).toEqual([
      [gretchen, BigInt(PANDG), "pandg"],
      [tom, BigInt(TOM_JULIE), "tom_julie"],
    ]);
    expect(await count(`SELECT count(*) FROM inat_account WHERE person_id IN (${robert}, ${julie})`)).toBe(0);
  });
});

/**
 * An observation that names no usable place leaves its sample the name
 * Beeline gives the coordinates (Peter, 2026-11-04, beeline-pimo). "Wheeler
 * County, US-OR, US" is sample 796399's place_guess on production.
 */
describe("a sample whose observation names no place", () => {
  const COARSE = "Wheeler County, US-OR, US";
  const locality = () => one("SELECT locality FROM sample");
  /** A name for the point obs() puts the sample at, as the nightly would have written it. */
  const suggest = async (name: string) => {
    await conn.run("DELETE FROM sample_locality_candidate");
    await conn.run(
      `INSERT INTO sample_locality_candidate (sample_id, rank, locality, basis, latitude, longitude, gazetteer_build, rule_version, derived_at)
       SELECT entity_id, 1, $1, 'town', 44.5646, -123.262, 'test', 1, current_timestamp FROM sample`,
      [name] as never,
    );
  };
  const promoteWith = async (observation: Record<string, unknown>, name: string) => {
    await stage(observation);
    await promoteObservations(conn);
    await suggest(name);
    await promoteObservations(conn);
  };

  test("takes the suggestion, keeps it, and no longer blocks printing", async () => {
    await stage(obs(7, { place_guess: COARSE }));
    await promoteObservations(conn);
    expect(await locality()).toEqual([null]);
    const missing = "SELECT count(*) FROM qc_finding WHERE rule_name = 'missing_required_field' AND details LIKE '%locality%'";
    expect(await count(missing)).toBe(1);
    await suggest("Clarno");
    await promoteObservations(conn);
    await promoteObservations(conn);
    expect(await locality()).toEqual(["Clarno"]);
    expect(await count(missing)).toBe(0);
  });

  test("goes back to the volunteer's name when iNaturalist gives one", async () => {
    await promoteWith(obs(7, { place_guess: COARSE }), "Clarno");
    await stage(obs(7, { place_guess: "Bald Hill, OR, US" }));
    await promoteObservations(conn);
    expect(await locality()).toEqual(["Bald Hill"]);
  });

  test("a name too long for a label is still the volunteer's, and is flagged", async () => {
    await promoteWith(obs(7, { place_guess: "Deception Creek Trail, Skykomish, WA, US" }), "Skykomish");
    expect(await locality()).toEqual(["Deception Creek Trail"]);
    expect(await count("SELECT count(*) FROM qc_finding WHERE rule_name = 'locality_format'")).toBe(1);
  });

  test("a sample from a settled season is given no name, but one that has its name keeps it", async () => {
    await promoteWith(obs(7, { place_guess: COARSE, observed_on: `${SETTLED_SEASON}-07-14` }), "Clarno");
    expect(await count("SELECT count(*) FROM settled_sample")).toBe(1);
    expect(await locality()).toEqual([null]);
    // As the night its season settled would find it.
    await conn.run("UPDATE sample SET locality = 'Clarno'");
    await promoteObservations(conn);
    expect(await locality()).toEqual(["Clarno"]);
  });

  test("an observation set back to a count of zero is being reworked, and its sample is given no name", async () => {
    await promoteWith(obs(7, { place_guess: COARSE }), "Clarno");
    await stage(obs(7, { place_guess: COARSE, ofvs: ofvs("7", "0") }));
    await promoteObservations(conn);
    expect(await locality()).toEqual([null]);
  });

  test("a printed sample keeps what its labels say", async () => {
    await promoteWith(obs(7, { place_guess: COARSE }), "Clarno");
    await conn.run("INSERT INTO specimen (sample_id, specimen_number) SELECT entity_id, 1 FROM sample");
    expect(await count("SELECT count(*) FROM printed_sample")).toBe(1);
    await suggest("Fossil");
    await promoteObservations(conn);
    expect(await locality()).toEqual(["Clarno"]);
  });

  test("a locality a person set stands, and taking it away brings the suggestion back at once", async () => {
    await promoteWith(obs(7, { place_guess: COARSE }), "Clarno");
    const row = { sample_ref: "inat:7", field: "locality", base_value: "", author: "samstaff", decided_at: "2026-12-29T12:00:00.000Z", reason: "" };
    await applySampleOverlay(conn, [{ ...row, value: "Painted Hills" }] as never);
    await suggest("Fossil");
    await promoteObservations(conn);
    expect(await locality()).toEqual(["Painted Hills"]);
    expect((await applySampleOverlay(conn, [{ ...row, value: "" }] as never)).unresolved).toEqual([]);
    expect(await locality()).toEqual(["Fossil"]);
  });

  test("one made tonight is named in the same run, and a moved point renames it: its old name is not one its collector used", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "beeline-from-point-")), "g.duckdb");
    await buildTestGazetteer(path, "build-point");
    // The points test/derive-locality.test.ts uses: near Philomath, then inside Finley NWR.
    await stage(obs(7, { place_guess: COARSE, geojson: { coordinates: [-123.38, 44.55], type: "Point" } }));
    await promoteObservations(conn);
    expect(await deriveLocalities(conn, path)).toMatchObject({ named: 1, given: 1 });
    expect(await locality()).toEqual(["Philomath"]);
    // A new build names every point again. The sample's own Philomath must not be offered back as a name already used here.
    await conn.run("UPDATE sample_locality_candidate SET gazetteer_build = 'older'");
    expect(await deriveLocalities(conn, path)).toMatchObject({ named: 1, given: 0 });
    expect(await one("SELECT basis FROM sample_locality_suggestion_current")).toEqual(["town"]);
    await stage(obs(7, { place_guess: COARSE, geojson: { coordinates: [-123.3, 44.41], type: "Point" } }));
    await promoteObservations(conn);
    // Not the old place's name beside the new coordinates, even if naming then fails.
    expect(await locality()).toEqual([null]);
    expect(await deriveLocalities(conn, path)).toMatchObject({ named: 1, given: 1 });
    expect(await locality()).toEqual(["Finley NWR"]);
  });

  test("names Beeline gave do not make a landmark one that volunteers use", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "beeline-from-point-")), "g.duckdb");
    await buildTestGazetteer(path, "build-lake");
    await conn.run("INSERT INTO person (display_name) VALUES ('Bo Netter')");
    await conn.run("INSERT INTO inat_account (person_id, inat_user_id, login) SELECT entity_id, 200, 'bonets' FROM person WHERE display_name = 'Bo Netter'");
    // Two collectors beside the lake, as test/derive-locality.test.ts has them, but neither wrote its name.
    await stage(obs(7, { place_guess: COARSE, geojson: { coordinates: [-123.601, 44.701], type: "Point" } }));
    await stage(obs(8, { place_guess: COARSE, geojson: { coordinates: [-123.599, 44.699], type: "Point" }, user: { id: 200, login: "bonets", name: "Bo Netter" } }));
    await promoteObservations(conn);
    await conn.run(
      `INSERT INTO sample_locality_candidate (sample_id, rank, locality, basis, latitude, longitude, gazetteer_build, rule_version, derived_at)
       SELECT sample_id, 1, 'Marys Peak Lake', 'feature', latitude, longitude, 'test', 1, current_timestamp FROM sample_location`,
    );
    await promoteObservations(conn);
    expect(await rows(conn, "SELECT locality FROM sample")).toEqual([["Marys Peak Lake"], ["Marys Peak Lake"]]);
    const away = await insertCleanSample(conn, { sample_number: "'3'" }, { latitude: "44.727", longitude: "-123.600" });
    await deriveLocalities(conn, path);
    expect(await rows(conn, `SELECT locality FROM sample_locality_candidate_current WHERE sample_id = ${away}`)).not.toContainEqual(["Marys Peak Lake"]);
  });

  test("the view can be joined to printed_sample, which once made DuckDB fail with an internal error", async () => {
    await promoteWith(obs(7, { place_guess: COARSE }), "Clarno");
    expect(await count("SELECT count(*) FROM sample_locality_from_point JOIN printed_sample USING (sample_id)")).toBe(0);
  });
});
