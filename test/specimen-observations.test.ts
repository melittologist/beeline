import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import { createMemoryDb, currentSeasonDate, insertCleanSample, rows } from "./helpers.js";
import { lastSyncStart, refreshSpecimenObservations } from "../src/app/jobs/registry.js";
import { pruneSightings, syncINat } from "../src/sync-inat.js";
import {
  cleanSpecimenNumber,
  listSpecimenNumberFields,
  looksLikeOurNumber,
  specimenFieldSource,
  syncSpecimenField,
  type SpecimenNumberField,
} from "../src/sync-specimen-observations.js";

let conn: DuckDBConnection;
let instance: Awaited<ReturnType<typeof createMemoryDb>>["instance"];

const WABA: SpecimenNumberField = { fieldId: 18116, fieldName: "WABA", atlasCode: "WaBA" };
const CATALOG: SpecimenNumberField = { fieldId: 2876, fieldName: "Catalog Number", atlasCode: null };

// iNaturalist user ids of the three observers.
const ADA = 100, BEA = 200, CLEO = 300;

/** An observation as the API's projection returns it: the field's value, the observer and one photo. */
function photoObs(id: number, field: SpecimenNumberField, value: string, userId = ADA, extra: Record<string, unknown> = {}) {
  return {
    id,
    uuid: `uuid-${id}`,
    observed_on: currentSeasonDate(7, 20),
    updated_at: "2026-07-21T10:00:00-07:00",
    user: { id: userId, login: `user${userId}` },
    ofvs: [{ field_id: field.fieldId, name: field.fieldName, value }],
    photos: [{ id: id * 10, url: `https://example.test/${id}/square.jpg`, license_code: "cc-by", attribution: `(c) user${userId}` }],
    ...extra,
  };
}

/** Serves fixed pages and records each request's URL. */
function fakeApi(pages: Array<Array<Record<string, unknown>>>, asked: URL[] = []): typeof fetch {
  let call = 0;
  return (async (input: string | URL | Request) => {
    asked.push(new URL(String(input)));
    const page = pages[Math.min(call, pages.length - 1)] ?? [];
    call += 1;
    return new Response(JSON.stringify({ results: page }), { status: 200 });
  }) as typeof fetch;
}

const run = (field: SpecimenNumberField, pages: Array<Array<Record<string, unknown>>>, asked?: URL[], perPage = 50) =>
  syncSpecimenField(conn, field, { token: "test-jwt", perPage, pageDelayMs: 0, fetchImpl: fakeApi(pages, asked) });

async function person(name: string, inatUserId: number): Promise<number> {
  const [[id]] = (await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]];
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${id}, ${inatUserId}, 'user${inatUserId}')`);
  return id;
}

/** A sample of the person's, in the atlas by program code, with one specimen wearing the number. */
async function specimenOf(collector: number, atlasCode: string | null, fieldNumber: string): Promise<number> {
  const atlas = atlasCode === null ? "NULL" : `(SELECT entity_id FROM program WHERE code = '${atlasCode}')`;
  const sample = await insertCleanSample(conn, { collector_id: String(collector), atlas_id: atlas, sample_number: `'${fieldNumber}'` });
  const [[id]] = (await rows(
    conn,
    `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '${fieldNumber}') RETURNING entity_id`,
  )) as [[number]];
  return id;
}

const links = () =>
  rows(conn, `SELECT inat_id, specimen_id, field_id, matched_by FROM specimen_observation_link ORDER BY inat_id, field_id`);
const unlinked = () => rows(conn, `SELECT inat_id, reason FROM specimen_observation_unlinked ORDER BY inat_id`);

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
});

describe("the list of fields", () => {
  test("is seeded with WABA, which belongs to Washington, and Catalog Number, which is shared", async () => {
    expect(await listSpecimenNumberFields(conn)).toEqual([CATALOG, WABA]);
    expect(
      await rows(conn, `SELECT field_id, museum_prefix, bare_number_links_in_atlas FROM specimen_number_field ORDER BY field_id`),
    ).toEqual([[2876n, null, false], [18116n, "WSDA_", true]]);
    // The atlas the list names exists, so the test for it can ever pass.
    expect(await rows(conn, `SELECT count(*) FROM program WHERE code = 'WaBA'`)).toEqual([[1n]]);
  });

  test("refuses a field whose bare numbers link in an atlas it does not have", async () => {
    await expect(
      conn.run(`INSERT INTO specimen_number_field VALUES (1, 'x', NULL, NULL, true)`),
    ).rejects.toThrow();
  });
});

describe("what is kept", () => {
  test("a value is trimmed, and nothing else, so the E stays", () => {
    expect(cleanSpecimenNumber("  E2000123 \n")).toBe("E2000123");
    expect(cleanSpecimenNumber(null)).toBe("");
  });

  test("a value shaped like a museum number or a field number is ours; free text is not", () => {
    for (const ours of [
      "WSDA_2303966", "BCBA_2459707", "26000001", "2300000", "E2000123",
      "Andony_Melathopoulos:18.001.001", "Lincoln_Best_19-1.26", "Lincoln_Best_19S-1.03",
    ]) expect(looksLikeOurNumber(ours), ours).toBe(true);
    for (const other of ["", "hello", "123", "USNM 1234567", "WSDA_", "2303966x", "see notes 26000001", "E"]) {
      expect(looksLikeOurNumber(other), other).toBe(false);
    }
  });

  test("a shared field keeps only values shaped like ours, and an atlas's field keeps every value", async () => {
    const result = await run(CATALOG, [[
      photoObs(1, CATALOG, "BCBA_2459707"),
      photoObs(2, CATALOG, "my backyard bee"),
      photoObs(3, CATALOG, "  E2000123 "),
    ]]);
    expect(result).toMatchObject({ fetched: 3, kept: 2, newLoads: 2 });
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [3n]]);
    expect(await rows(conn, `SELECT value FROM specimen_observation WHERE inat_id = 3`)).toEqual([["E2000123"]]);

    const waba = await run(WABA, [[photoObs(4, WABA, "free text, but this field holds only numbers")]]);
    expect(waba.kept).toBe(1);
  });

  test("what is kept does not depend on what the store holds", async () => {
    // A number no specimen has is kept, since the store may learn of the specimen tomorrow.
    await run(CATALOG, [[photoObs(1, CATALOG, "26000001")]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_load`)).toEqual([[1n]]);
  });
});

describe("the fetch", () => {
  test("asks for the field by name, in id order, with the projection and no coordinates or taxon", async () => {
    const asked: URL[] = [];
    await run(CATALOG, [[photoObs(1, CATALOG, "BCBA_1")]], asked);
    const url = asked[0]!;
    expect(url.pathname).toBe("/v2/observations");
    expect(url.searchParams.has("field:Catalog Number")).toBe(true);
    expect(url.searchParams.get("order_by")).toBe("id");
    expect(url.searchParams.get("id_above")).toBe("0");
    const fields = url.searchParams.get("fields")!.split(",");
    expect(fields).toEqual(expect.arrayContaining([
      "id", "uuid", "observed_on", "updated_at", "user.id", "user.login", "ofvs.field_id", "ofvs.name", "ofvs.value",
      "photos.id", "photos.url", "photos.license_code", "photos.attribution",
    ]));
    expect(fields.filter((f) => /geojson|taxon|place|private/.test(f))).toEqual([]);
  });

  test("refuses to run silently anonymous", async () => {
    await expect(syncSpecimenField(conn, WABA, { token: null, fetchImpl: fakeApi([[]]) })).rejects.toThrow(/anonymous/);
  });

  test("pages by id and keeps every page", async () => {
    const asked: URL[] = [];
    const r = await run(WABA, [
      [photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")],
      [photoObs(3, WABA, "26000003")],
    ], asked, 2);
    expect(r.fetched).toBe(3);
    expect(asked.map((u) => u.searchParams.get("id_above"))).toEqual(["0", "2"]);
  });

  test("aborts, and persists nothing, when a result lacks the field it was asked for", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001")]]);
    const wrong = { ...photoObs(2, WABA, "26000002"), ofvs: [{ field_id: 999, name: "other", value: "26000002" }] };
    await expect(run(WABA, [[photoObs(1, WABA, "26000001"), wrong]])).rejects.toThrow(/renamed or the wrong one/);
    // The failed run left no run, and the earlier one still says what is current.
    expect(await rows(conn, `SELECT count(*) FROM sync_run WHERE source = '${specimenFieldSource(18116)}'`)).toEqual([[1n]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation`)).toEqual([[1n]]);
  });

  test("refuses a run that ends short of the API's own count", async () => {
    const short = (async () =>
      new Response(JSON.stringify({ results: [photoObs(1, WABA, "26000001")], total_results: 5 }), { status: 200 })) as typeof fetch;
    await expect(syncSpecimenField(conn, WABA, { token: "t", pageDelayMs: 0, fetchImpl: short })).rejects.toThrow(/refusing to record a truncated run/);
  });

  test("an unchanged observation writes no load, and a changed one writes a new one", async () => {
    const first = await run(WABA, [[photoObs(1, WABA, "26000001")]]);
    expect(first).toMatchObject({ newLoads: 1, unchanged: 0 });
    const again = await run(WABA, [[photoObs(1, WABA, "26000001")]]);
    expect(again).toMatchObject({ newLoads: 0, unchanged: 1 });
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_load`)).toEqual([[1n]]);
    // Still current, though the second run wrote no load.
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation`)).toEqual([[1n]]);
    await run(WABA, [[photoObs(1, WABA, "26000009")]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_load`)).toEqual([[2n]]);
    expect(await rows(conn, `SELECT value FROM specimen_observation`)).toEqual([["26000009"]]);
  });

  test("an observation the next run does not return, or that no longer carries the field, drops out", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [2n]]);
    await run(WABA, [[photoObs(1, WABA, "26000001")]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation`)).toEqual([[1n]]);
    // The earlier run's presence rows are gone, so the table holds one row for each current observation.
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_seen`)).toEqual([[1n]]);
    // It comes back when iNaturalist returns it again, with the load it already had.
    await run(WABA, [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [2n]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_load`)).toEqual([[2n]]);
  });

  test("one field's run does not make another field's observations drop out", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001")]]);
    await run(CATALOG, [[photoObs(2, CATALOG, "BCBA_1")]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [2n]]);
    await run(CATALOG, [[]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation`)).toEqual([[1n]]);
  });

  test("exposes the observer, the date and the photos with their licence and credit", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001", BEA)]]);
    expect(await rows(conn, `SELECT observer_inat_id, observer_login, uuid, len(photos), photos[1].license_code, photos[1].attribution FROM specimen_observation`)).toEqual([
      [200n, "user200", "uuid-1", 1n, "cc-by", "(c) user200"],
    ]);
  });
});

describe("matching an observation to its specimen", () => {
  let ada: number, bea: number;
  beforeEach(async () => {
    ada = await person("Ada Collector", ADA);
    bea = await person("Bea Collector", BEA);
    await person("Cleo Photographer", CLEO);
  });

  test("a value that is a museum catalog number links to that specimen, whoever posted it", async () => {
    const specimen = await specimenOf(bea, "WaBA", "26000003");
    await conn.run(`INSERT INTO specimen_catalog_number (specimen_id, catalog_number) VALUES (${specimen}, 'WSDA_2303966')`);
    await run(CATALOG, [[photoObs(5, CATALOG, "WSDA_2303966", CLEO)]]);
    expect(await links()).toEqual([[5n, specimen, 2876n, "catalog number"]]);
    expect(await unlinked()).toEqual([]);
  });

  test("a field number links when the observer collected the specimen's sample", async () => {
    const specimen = await specimenOf(ada, "WaBA", "26000001");
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA)]]);
    await run(CATALOG, [[photoObs(7, CATALOG, "26000001", ADA)]]);
    expect(await links()).toEqual([[1n, specimen, 18116n, "collector"], [7n, specimen, 2876n, "collector"]]);
  });

  test("in an atlas's field, a Washington specimen posted by someone else links", async () => {
    const specimen = await specimenOf(bea, "WaBA", "26000003");
    await run(WABA, [[photoObs(2, WABA, "26000003", CLEO)]]);
    expect(await links()).toEqual([[2n, specimen, 18116n, "atlas"]]);
  });

  test("in an atlas's field, a specimen outside the atlas posted by a non-collector does not link", async () => {
    await specimenOf(ada, "OBA", "26000002");
    await specimenOf(ada, null, "26000004");
    await run(WABA, [[photoObs(3, WABA, "26000002", CLEO), photoObs(4, WABA, "26000004", CLEO)]]);
    expect(await links()).toEqual([]);
    expect(await unlinked()).toEqual([[3n, "matches without passing the tests"], [4n, "matches without passing the tests"]]);
  });

  test("in the shared field, a bare number needs the collector test, even for a Washington specimen", async () => {
    await specimenOf(bea, "WaBA", "26000003");
    await run(CATALOG, [[photoObs(6, CATALOG, "26000003", CLEO)]]);
    expect(await links()).toEqual([]);
    expect(await unlinked()).toEqual([[6n, "matches without passing the tests"]]);
  });

  test("a number that names nothing is listed as matching no specimen", async () => {
    await run(WABA, [[photoObs(4, WABA, "99999999", ADA), photoObs(5, WABA, "no number yet", ADA)]]);
    expect(await unlinked()).toEqual([[4n, "matches no specimen"], [5n, "matches no specimen"]]);
  });

  test("in an atlas's field, the museum's prefix is taken off a number that is no catalog number", async () => {
    const specimen = await specimenOf(bea, "WaBA", "26000003");
    await run(WABA, [[photoObs(8, WABA, "WSDA_26000003", CLEO)]]);
    expect(await links()).toEqual([[8n, specimen, 18116n, "atlas"]]);
    // Not in a shared field, which has no atlas to say whose prefix it is.
    await run(CATALOG, [[photoObs(9, CATALOG, "WSDA_26000003", BEA)]]);
    expect((await unlinked()).map((r) => r[0])).toEqual([9n]);
  });

  test("the catalog number wins, and the prefix is not removed from a value that is one", async () => {
    const real = await specimenOf(bea, "WaBA", "26000003");
    const other = await specimenOf(ada, "WaBA", "26000005");
    // The catalog number WSDA_26000005 belongs to the first specimen, though 26000005 is the second's field number.
    await conn.run(`INSERT INTO specimen_catalog_number (specimen_id, catalog_number) VALUES (${real}, 'WSDA_26000005')`);
    await run(WABA, [[photoObs(1, WABA, "WSDA_26000005", CLEO)]]);
    expect(await links()).toEqual([[1n, real, 18116n, "catalog number"]]);
    expect(other).not.toBe(real);
  });

  test("a number several specimens carry links only when exactly one passes", async () => {
    const adas = await specimenOf(ada, "WaBA", "27000000");
    // Bea's specimen wears the same number, in no atlas, so only Ada's can pass for Ada.
    await specimenOf(bea, null, "27000000");
    await run(WABA, [[photoObs(1, WABA, "27000000", ADA)]]);
    expect(await links()).toEqual([[1n, adas, 18116n, "collector"]]);
  });

  test("a number several specimens carry, more than one passing, links to none", async () => {
    await specimenOf(ada, "WaBA", "27000000");
    await specimenOf(bea, "WaBA", "27000000");
    await run(WABA, [[photoObs(1, WABA, "27000000", CLEO), photoObs(2, WABA, "27000000", ADA)]]);
    // Cleo passes for both through the atlas; Ada for one through collecting, and for the other through the atlas.
    expect(await links()).toEqual([]);
    expect(await unlinked()).toEqual([
      [1n, "matches several specimens with no way to choose"],
      [2n, "matches several specimens with no way to choose"],
    ]);
  });

  test("one specimen can have several observations", async () => {
    const specimen = await specimenOf(ada, "WaBA", "26000001");
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA), photoObs(2, WABA, "26000001", ADA)]]);
    expect(await links()).toEqual([[1n, specimen, 18116n, "collector"], [2n, specimen, 18116n, "collector"]]);
  });

  test("an observation that links through one field is not listed for the other", async () => {
    await specimenOf(ada, "WaBA", "26000001");
    const both = (field: SpecimenNumberField, value: string) => ({
      ...photoObs(1, WABA, "26000001", ADA),
      ofvs: [
        { field_id: WABA.fieldId, name: "WABA", value: "26000001" },
        { field_id: field.fieldId, name: field.fieldName, value },
      ],
    });
    await run(WABA, [[both(CATALOG, "BCBA_1")]]);
    await run(CATALOG, [[both(CATALOG, "BCBA_1")]]);
    expect(await links()).toEqual([[1n, expect.any(Number), 18116n, "collector"]]);
    expect(await unlinked()).toEqual([]);
  });

  test("an observation the next run no longer returns stops linking", async () => {
    await specimenOf(ada, "WaBA", "26000001");
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA)]]);
    expect(await links()).toHaveLength(1);
    await run(WABA, [[]]);
    expect(await links()).toEqual([]);
    expect(await unlinked()).toEqual([]);
  });
});

describe("what a specimen-field run leaves alone", () => {
  test("the project watermark, the repeated sightings and the deletion rule read nothing of it", async () => {
    await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
    const sample = await insertCleanSample(conn, { inat_observation_id: "42" });
    const projectObs = {
      id: 42, uuid: "u42", observed_on: currentSeasonDate(7, 14), user: { id: ADA, login: "user100" },
      ofvs: [{ name: "sampleId", value: "1" }],
    };
    await syncINat(conn, { projectId: 99706, token: "t", pageDelayMs: 0, fetchImpl: fakeApi([[projectObs]]) });
    const db = createKysely(instance);
    const watermark = await lastSyncStart(db, "99706");
    const sightings = await rows(conn, `SELECT count(*) FROM observation_seen`);

    // The same observation, returned by a run for a specimen field, and then
    // not returned by a later one: neither is a project run.
    await run(WABA, [[photoObs(42, WABA, "26000001")]]);
    await run(WABA, [[]]);
    await run(CATALOG, [[]]);

    expect(await lastSyncStart(db, "99706")).toEqual(watermark);
    expect(await lastSyncStart(db, specimenFieldSource(18116))).not.toBeNull();
    expect(await pruneSightings(conn)).toBe(0);
    expect(await rows(conn, `SELECT count(*) FROM observation_seen`)).toEqual(sightings);
    expect(await rows(conn, `SELECT count(*) FROM observation_load`)).toEqual([[1n]]);
    expect(
      await rows(conn, `SELECT rule_name FROM qc_finding WHERE sample_id = ${sample} AND rule_name = 'observation_missing_upstream'`),
    ).toEqual([]);
    // And no observation field was shredded from a photo observation.
    expect(await rows(conn, `SELECT count(*) FROM observation_field`)).toEqual([[1n]]);
  });

  test("a store that has only fetched photos has still never synced a project", async () => {
    await run(WABA, [[]]);
    expect(await rows(conn, `SELECT count(*) FROM sync_run WHERE source NOT LIKE 'specimen-field:%'`)).toEqual([[0n]]);
  });
});

describe("the nightly step", () => {
  test("fetches each listed field and says what it kept", async () => {
    const asked: URL[] = [];
    // Each field is asked for by name, and answered with observations that carry it.
    const byField = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      asked.push(url);
      const field = url.searchParams.has("field:WABA") ? WABA : CATALOG;
      const results = field === WABA ? [] : [photoObs(1, CATALOG, "BCBA_1"), photoObs(2, CATALOG, "chatter")];
      return new Response(JSON.stringify({ results }), { status: 200 });
    }) as typeof fetch;
    const detail = await refreshSpecimenObservations(conn, { token: "t", pageDelayMs: 0, fetchImpl: byField });
    expect(detail).toBe("specimen photos on iNaturalist, Catalog Number: 1 of 2 observations kept (1 new); WABA: 0 of 0 observations kept (0 new)");
    expect(asked).toHaveLength(2);
  });

  test("never throws: a failure is reported and the failure callback called, and the other field still runs", async () => {
    let failed = 0;
    let call = 0;
    const flaky = (async () => {
      call += 1;
      return call === 1 ? new Response("no", { status: 503 }) : new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as typeof fetch;
    const detail = await refreshSpecimenObservations(conn, { token: "t", pageDelayMs: 0, fetchImpl: flaky, onFailure: () => (failed += 1) });
    expect(detail).toMatch(/Catalog Number: not read \(iNat API 503/);
    expect(detail).toMatch(/WABA: 0 of 0 observations kept/);
    expect(failed).toBe(1);
  });
});
