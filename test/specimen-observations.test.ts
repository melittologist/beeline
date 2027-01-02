import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import { createMemoryDb, currentSeasonDate, insertCleanSample, rows, SETTLED_SEASON } from "./helpers.js";
import { loadDashboard } from "../src/app/dashboard.js";
import { refreshSpecimenObservationMatches } from "../src/refresh-specimen-observations.js";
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
    // What iNaturalist says is left above the cursor: this page and every one after it.
    const left = pages.slice(call - 1).reduce((n, p) => n + p.length, 0) || page.length;
    return new Response(JSON.stringify({ results: page, total_results: left }), { status: 200 });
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

/** One observation carrying both fields. */
const withBoth = (id: number, wabaValue: string, catalogValue: string) => ({
  ...photoObs(id, WABA, wabaValue, ADA),
  ofvs: [
    { field_id: WABA.fieldId, name: "WABA", value: wabaValue },
    { field_id: CATALOG.fieldId, name: "Catalog Number", value: catalogValue },
  ],
});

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
      await rows(conn, `SELECT field_id, bare_number_links_in_atlas FROM specimen_number_field ORDER BY field_id`),
    ).toEqual([[2876n, false], [18116n, true]]);
    expect(await rows(conn, `SELECT prefix, atlas_code FROM museum_catalog_prefix ORDER BY prefix`)).toEqual([["BCBA_", "BC"], ["WSDA_", "WaBA"]]);
    // Both atlases exist, so the tests that name them can pass.
    expect(await rows(conn, `SELECT count(*) FROM program p JOIN museum_catalog_prefix m ON m.atlas_code = p.code`)).toEqual([[2n]]);
    // The atlas the list names exists, so the test for it can ever pass.
    expect(await rows(conn, `SELECT count(*) FROM program WHERE code = 'WaBA'`)).toEqual([[1n]]);
  });

  test("refuses a field whose bare numbers link in an atlas it does not have", async () => {
    await expect(
      conn.run(`INSERT INTO specimen_number_field VALUES (1, 'x', NULL, true)`),
    ).rejects.toThrow();
  });
});

describe("what is kept", () => {
  test("a value is trimmed, and nothing else, so the E stays", () => {
    expect(cleanSpecimenNumber("  E2000123 \n")).toBe("E2000123");
    expect(cleanSpecimenNumber("\u00a0 26000001\u00a0")).toBe("26000001");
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

  test("a known museum prefix typed with a space, a hyphen or nothing is kept as written, and listed as matching nothing", async () => {
    await person("Ada Collector", ADA);
    const result = await run(CATALOG, [[
      photoObs(1, CATALOG, "WSDA 2303966"),
      photoObs(2, CATALOG, "wsda-2303966"),
      photoObs(3, CATALOG, "WSDA2303966"),
      photoObs(4, CATALOG, "WSDA_ 2303966"),
      photoObs(5, CATALOG, "USNM 1234567"),
      photoObs(6, CATALOG, "WSDA"),
    ]]);
    expect(result).toMatchObject({ fetched: 6, kept: 4 });
    expect(await rows(conn, `SELECT inat_id, value FROM specimen_observation ORDER BY 1`)).toEqual([
      [1n, "WSDA 2303966"], [2n, "wsda-2303966"], [3n, "WSDA2303966"], [4n, "WSDA_ 2303966"],
    ]);
    // Not turned into a match: each shows to its poster as matching no specimen.
    expect(await unlinked()).toEqual([[1n, "matches no specimen"], [2n, "matches no specimen"], [3n, "matches no specimen"], [4n, "matches no specimen"]]);
  });

  test("what is kept does not depend on what the store holds", async () => {
    // A number no specimen has is kept, since the store may learn of the specimen tomorrow.
    await run(CATALOG, [[photoObs(1, CATALOG, "26000001")]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_load`)).toEqual([[1n]]);
  });
});

describe("the fetch", () => {
  test("asks for the field by name, in id order, with the projection: the observation's own taxon and its public point, never the private one", async () => {
    const asked: URL[] = [];
    await run(CATALOG, [[photoObs(1, CATALOG, "BCBA_1")]], asked);
    const url = asked[0]!;
    expect(url.pathname).toBe("/v2/observations");
    expect(url.searchParams.has("field:Catalog Number")).toBe(true);
    expect(url.searchParams.get("order_by")).toBe("id");
    expect(url.searchParams.get("id_above")).toBe("0");
    const fields = url.searchParams.get("fields")!.split(",");
    expect(fields).toEqual(expect.arrayContaining([
      "id", "uuid", "observed_on", "user.id", "user.login", "ofvs.field_id", "ofvs.name", "ofvs.value",
      "photos.id", "photos.url", "photos.license_code", "photos.attribution",
      "taxon.id", "taxon.name", "taxon.rank", "taxon.preferred_common_name",
      "geojson", "positional_accuracy", "geoprivacy", "taxon_geoprivacy", "obscured",
    ]));
    // Not the community's taxon, and nothing private about where the observation was made.
    expect(fields.filter((f) => /community|place|private/.test(f))).toEqual([]);
    // The common name must not depend on the token's account settings.
    expect(url.searchParams.get("locale")).toBe("en");
    expect(url.searchParams.get("preferred_place_id")).toBe("10");
    expect(fields.filter((f) => f.startsWith("taxon.")).sort()).toEqual(["taxon.id", "taxon.name", "taxon.preferred_common_name", "taxon.rank"]);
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
    await expect(run(WABA, [[photoObs(1, WABA, "26000001"), wrong]])).rejects.toThrow(/did not filter on the field/);
    // The failed run left no run, and the earlier one still says what is current.
    expect(await rows(conn, `SELECT count(*) FROM sync_run WHERE source = '${specimenFieldSource(18116)}'`)).toEqual([[1n]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation`)).toEqual([[1n]]);
  });

  /** Pages with the total_results each reports, as iNaturalist does: what is left above the cursor. */
  const withTotals = (pages: Array<[Array<Record<string, unknown>>, number | undefined]>): typeof fetch => {
    let call = 0;
    return (async () => {
      const [results, total] = pages[Math.min(call, pages.length - 1)]!;
      call += 1;
      return new Response(JSON.stringify({ results, total_results: total }), { status: 200 });
    }) as typeof fetch;
  };

  test("refuses a page that comes back short of what iNaturalist says is left above the cursor", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")]]);
    // total_results falls with the cursor: 3 at id_above 0, then 3 above id 2 of which one came back.
    const fetchImpl = withTotals([
      [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")], 5],
      [[photoObs(3, WABA, "26000003")], 3],
    ]);
    await expect(syncSpecimenField(conn, WABA, { token: "t", perPage: 2, pageDelayMs: 0, fetchImpl })).rejects.toThrow(/cut short/);
    // The earlier run still says what is current.
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [2n]]);
  });

  test("refuses a short page that does not say how many remain, rather than take it for the last", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")]]);
    const fetchImpl = withTotals([[[photoObs(1, WABA, "26000001")], undefined]]);
    await expect(syncSpecimenField(conn, WABA, { token: "t", perPage: 2, pageDelayMs: 0, fetchImpl })).rejects.toThrow(/no total_results/);
    // The run rolled back, so the earlier sightings stand.
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [2n]]);
  });

  test("a later page's smaller total_results is not a cut: only a short page is checked against it", async () => {
    const fetchImpl = withTotals([
      [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")], 3],
      [[photoObs(3, WABA, "26000003")], 1],
    ]);
    expect(await syncSpecimenField(conn, WABA, { token: "t", perPage: 2, pageDelayMs: 0, fetchImpl })).toMatchObject({ fetched: 3 });
  });

  test("refuses a run that fetched fewer than the first page said there were, and leaves the earlier sightings", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")]]);
    // Every page is full, so none is short; the run ends on an empty one.
    const fetchImpl = withTotals([
      [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")], 6],
      [[photoObs(3, WABA, "26000003"), photoObs(4, WABA, "26000004")], 4],
      [[], 0],
    ]);
    await expect(syncSpecimenField(conn, WABA, { token: "t", perPage: 2, pageDelayMs: 0, fetchImpl })).rejects.toThrow(/4 of the 6 observations it announced/);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [2n]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_seen`)).toEqual([[2n]]);
  });

  test("refuses a run that returned nothing, as a renamed field does, and keeps the earlier sightings", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001"), photoObs(2, WABA, "26000002")]]);
    await expect(run(WABA, [[]])).rejects.toThrow(/may have been renamed/);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [2n]]);
    // Not even a first run may complete with nothing.
    await expect(run(CATALOG, [[]])).rejects.toThrow(/may have been renamed/);
  });

  test("a field that shrinks a lot still completes, so a real shrinkage never leaves it refused every night", async () => {
    await run(WABA, [[1, 2, 3, 4].map((n) => photoObs(n, WABA, `2600000${n}`))]);
    await run(WABA, [[photoObs(1, WABA, "26000001")]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation`)).toEqual([[1n]]);
  });

  test("a field's value is read from the load its own run recorded, not a later one another field's run stored", async () => {
    const before = photoObs(42, CATALOG, "BCBA_1", ADA);
    before.ofvs = [{ field_id: 18116, name: "WABA", value: "26000042" }, { field_id: 2876, name: "Catalog Number", value: "BCBA_1" }];
    await run(CATALOG, [[before]]);
    // The volunteer edits the Catalog Number value, which the WABA run then reads.
    const after = { ...before, ofvs: [{ field_id: 18116, name: "WABA", value: "26000042" }, { field_id: 2876, name: "Catalog Number", value: "my backyard bee" }] };
    await run(WABA, [[after]]);
    expect(await rows(conn, `SELECT field_id, value FROM specimen_observation ORDER BY field_id`)).toEqual([[2876n, "BCBA_1"], [18116n, "26000042"]]);
    // The next Catalog Number run would not keep it, so it drops out of that field.
    await run(CATALOG, [[after, photoObs(43, CATALOG, "BCBA_2")]]);
    expect(await rows(conn, `SELECT field_id, inat_id FROM specimen_observation ORDER BY field_id, inat_id`)).toEqual([[2876n, 43n], [18116n, 42n]]);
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
    await run(CATALOG, [[photoObs(3, CATALOG, "BCBA_3")]]);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation ORDER BY 1`)).toEqual([[1n], [3n]]);
  });

  test("exposes the observer, the date and the photos with their licence and credit", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001", BEA)]]);
    expect(await rows(conn, `SELECT observer_inat_id, observer_login, uuid, len(photos), photos[1].license_code, photos[1].attribution FROM specimen_observation`)).toEqual([
      [200n, "user200", "uuid-1", 1n, "cc-by", "(c) user200"],
    ]);
  });
});

describe("the observation's own taxon (beeline-l58q.5)", () => {
  const bee = { id: 52775, name: "Bombus vosnesenskii", rank: "species", preferred_common_name: "Yellow-faced Bumble Bee" };
  const taxonRow = `SELECT inat_taxon_id, taxon_name, taxon_rank, taxon_common_name FROM specimen_observation`;

  test("is stored on the load and carried to the stored table", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA, { taxon: bee })]]);
    expect(await rows(conn, `SELECT inat_taxon_id, taxon_name, taxon_rank, taxon_common_name FROM specimen_observation_load`)).toEqual([
      [52775n, "Bombus vosnesenskii", "species", "Yellow-faced Bumble Bee"],
    ]);
    expect(await rows(conn, taxonRow)).toEqual([[52775n, "Bombus vosnesenskii", "species", "Yellow-faced Bumble Bee"]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_stale`)).toEqual([[0n]]);
  });

  test("a taxon without a common name stores a null one, and an observation with no taxon stores nulls", async () => {
    await run(WABA, [[
      photoObs(1, WABA, "26000001", ADA, { taxon: { id: 7, name: "Andrena", rank: "genus" } }),
      photoObs(2, WABA, "26000002", ADA, { taxon: null }),
      photoObs(3, WABA, "26000003"),
    ]]);
    expect(await rows(conn, `${taxonRow} ORDER BY inat_id`)).toEqual([
      [7n, "Andrena", "genus", null],
      [null, null, null, null],
      [null, null, null, null],
    ]);
  });

  test("a changed taxon makes a new load, the history stays, and the stored table follows", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA, { taxon: { id: 7, name: "Andrena", rank: "genus" } })]]);
    const again = await run(WABA, [[photoObs(1, WABA, "26000001", ADA, { taxon: { id: 7, name: "Andrena", rank: "genus" } })]]);
    expect(again).toMatchObject({ newLoads: 0, unchanged: 1 });
    const changed = await run(WABA, [[photoObs(1, WABA, "26000001", ADA, { taxon: bee })]]);
    expect(changed).toMatchObject({ newLoads: 1 });
    expect(await rows(conn, `SELECT taxon_name FROM specimen_observation_load ORDER BY entity_id`)).toEqual([["Andrena"], ["Bombus vosnesenskii"]]);
    expect(await rows(conn, `SELECT taxon_name FROM specimen_observation`)).toEqual([["Bombus vosnesenskii"]]);
    // An identification withdrawn is a change too.
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA, { taxon: null })]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_load`)).toEqual([[3n]]);
    expect(await rows(conn, taxonRow)).toEqual([[null, null, null, null]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_stale`)).toEqual([[0n]]);
  });

  test("is never written to a determination", async () => {
    const before = await rows(conn, `SELECT count(*) FROM determination`);
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA, { taxon: bee })]]);
    expect(await rows(conn, `SELECT count(*) FROM determination`)).toEqual(before);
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

  test("a known museum prefix is taken off a value that is no catalog number, in any field, and the usual tests follow", async () => {
    const specimen = await specimenOf(bea, "WaBA", "26000003");
    await run(WABA, [[photoObs(8, WABA, "WSDA_26000003", CLEO)]]);
    expect(await links()).toEqual([[8n, specimen, 18116n, "atlas"]]);
    // In the shared field there is no atlas to lean on: the observer must have collected it.
    await run(CATALOG, [[photoObs(9, CATALOG, "WSDA_26000003", CLEO), photoObs(10, CATALOG, "WSDA_26000003", BEA)]]);
    expect(await links()).toEqual([[8n, specimen, 18116n, "atlas"], [10n, specimen, 2876n, "collector"]]);
    expect(await unlinked()).toEqual([[9n, "matches without passing the tests"]]);
  });

  test("British Columbia's BCBA_ number in Catalog Number links to its collector before Ecdysis reports it", async () => {
    const specimen = await specimenOf(ada, "BC", "2459707");
    await run(CATALOG, [[photoObs(1, CATALOG, "BCBA_2459707", ADA)]]);
    expect(await links()).toEqual([[1n, specimen, 2876n, "collector"]]);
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

  test("an observation whose two fields name the same specimen is one link", async () => {
    const specimen = await specimenOf(ada, "WaBA", "26000001");
    await run(WABA, [[withBoth(1, "26000001", "26000001")]]);
    await run(CATALOG, [[withBoth(1, "26000001", "26000001")]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_observation_field_link`)).toEqual([[2n]]);
    // Through the field with the lowest id.
    expect(await links()).toEqual([[1n, specimen, 2876n, "collector"]]);
    expect(await unlinked()).toEqual([]);
  });

  test("an observation whose fields name different specimens links to none and is listed", async () => {
    await specimenOf(ada, "WaBA", "26000001");
    await specimenOf(ada, "WaBA", "26000002");
    await run(WABA, [[withBoth(1, "26000001", "26000002")]]);
    await run(CATALOG, [[withBoth(1, "26000001", "26000002")]]);
    expect(await links()).toEqual([]);
    expect(await unlinked()).toEqual([
      [1n, "its fields name different specimens"],
      [1n, "its fields name different specimens"],
    ]);
    // The nightly's summary counts the observation once, though the table has a row for each field.
    expect(await refreshSpecimenObservationMatches(conn)).toMatchObject({ unlinked: 2, unlinkedObservations: 1 });
  });

  test("an observation in the shared field is listed only when its observer is one of ours", async () => {
    await run(CATALOG, [[photoObs(1, CATALOG, "20170007", 999), photoObs(2, CATALOG, "20170007", CLEO)]]);
    expect(await unlinked()).toEqual([[2n, "matches no specimen"]]);
    // A stranger's observation in the atlas's own field is listed: that field is ours.
    await run(WABA, [[photoObs(3, WABA, "20170007", 999)]]);
    expect((await unlinked()).map((r) => r[0])).toEqual([2n, 3n]);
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
    await run(WABA, [[photoObs(2, WABA, "no number yet", ADA)]]);
    expect(await links()).toEqual([]);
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
    await run(WABA, [[photoObs(43, WABA, "26000001")]]);
    await run(CATALOG, [[photoObs(44, CATALOG, "BCBA_1")]]);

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

  test("a store that has only fetched photos has still never synced a project, by the front page's own loader", async () => {
    const [[ada]] = (await rows(conn, `INSERT INTO person (display_name) VALUES ('Ada Collector') RETURNING entity_id`)) as [[number]];
    const db = createKysely(instance);
    await run(WABA, [[photoObs(1, WABA, "26000001")]]);
    expect((await loadDashboard(db, ada)).everSynced).toBe(false);
    await syncINat(conn, { projectId: 99706, token: "t", pageDelayMs: 0, fetchImpl: fakeApi([[]]) });
    expect((await loadDashboard(db, ada)).everSynced).toBe(true);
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
      const results = field === WABA ? [photoObs(3, WABA, "26000003")] : [photoObs(1, CATALOG, "BCBA_1"), photoObs(2, CATALOG, "chatter")];
      return new Response(JSON.stringify({ results, total_results: results.length }), { status: 200 });
    }) as typeof fetch;
    const detail = await refreshSpecimenObservations(conn, { token: "t", pageDelayMs: 0, fetchImpl: byField });
    expect(detail).toBe("specimen photos on iNaturalist, Catalog Number: 1 of 2 observations kept (1 new); WABA: 1 of 1 observations kept (1 new); active seasons 0 linked, 1 not; settled 0 linked, 0 not");
    expect(asked).toHaveLength(2);
  });

  test("stops at its deadline without failing the night, and leaves the field's earlier sightings", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001")]]);
    let failed = 0;
    const hangs = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    const detail = await refreshSpecimenObservations(conn, { token: "t", pageDelayMs: 0, fetchImpl: hangs, deadlineMs: 30, onFailure: () => (failed += 1) });
    expect(detail).toMatch(/stopped at the \d+ minute limit/);
    expect(failed).toBe(0);
    expect(await rows(conn, `SELECT inat_id FROM specimen_observation`)).toEqual([[1n]]);
    expect(await rows(conn, `SELECT count(*) FROM sync_run WHERE source = '${specimenFieldSource(18116)}'`)).toEqual([[1n]]);
  });

  test("an HTTP error is a failure even when the deadline passes while it is handled, and no further field is fetched", async () => {
    let failed = 0;
    let asked = 0;
    // The deadline passes while iNaturalist is answering, at a moment the
    // test chooses rather than after a number of milliseconds that a busy
    // machine could spend before the first request.
    const deadline = new AbortController();
    const slow503 = (async () => {
      asked += 1;
      deadline.abort();
      return new Response("no", { status: 503 });
    }) as typeof fetch;
    const detail = await refreshSpecimenObservations(conn, { token: "t", pageDelayMs: 0, fetchImpl: slow503, deadline: deadline.signal, onFailure: () => (failed += 1) });
    expect(failed).toBe(1);
    expect(detail).toMatch(/not read \(iNat API 503/);
    expect(detail).not.toMatch(/stopped at the/);
    expect(asked).toBe(1);
  });

  test("a request's own timeout is a failure even when the deadline has also passed", async () => {
    let failed = 0;
    const deadline = new AbortController();
    const timesOut = (async () => {
      deadline.abort();
      // The request's own 60-second timer, not the deadline's reason.
      throw new DOMException("The operation timed out", "TimeoutError");
    }) as typeof fetch;
    const detail = await refreshSpecimenObservations(conn, { token: "t", pageDelayMs: 0, fetchImpl: timesOut, deadline: deadline.signal, onFailure: () => (failed += 1) });
    expect(failed).toBe(1);
    expect(detail).toMatch(/not read \(The operation timed out/);
    expect(detail).not.toMatch(/stopped at the/);
  });

  test("a stop caused by the deadline's own reason is not a failure", async () => {
    let failed = 0;
    const deadline = new AbortController();
    const stopped = (async () => {
      deadline.abort();
      throw new Error("the fetch stopped", { cause: deadline.signal.reason });
    }) as typeof fetch;
    const detail = await refreshSpecimenObservations(conn, { token: "t", pageDelayMs: 0, fetchImpl: stopped, deadline: deadline.signal, onFailure: () => (failed += 1) });
    expect(failed).toBe(0);
    expect(detail).toMatch(/stopped at the/);
  });

  test("never throws: a failure is reported and the failure callback called, and the other field still runs", async () => {
    let failed = 0;
    let call = 0;
    const flaky = (async () => {
      call += 1;
      return call === 1 ? new Response("no", { status: 503 }) : new Response(JSON.stringify({ results: [photoObs(3, WABA, "26000003")], total_results: 1 }), { status: 200 });
    }) as typeof fetch;
    const detail = await refreshSpecimenObservations(conn, { token: "t", pageDelayMs: 0, fetchImpl: flaky, onFailure: () => (failed += 1) });
    expect(detail).toMatch(/Catalog Number: not read \(iNat API 503/);
    expect(detail).toMatch(/WABA: 1 of 1 observations kept/);
    expect(failed).toBe(1);
  });
});

describe("the stored matching", () => {
  let ada: number;
  beforeEach(async () => {
    ada = await person("Ada Collector", ADA);
    await person("Cleo Photographer", CLEO);
  });

  const stale = async () => ({
    observations: await rows(conn, `SELECT inat_id FROM specimen_observation_stale`),
    links: await rows(conn, `SELECT inat_id FROM specimen_observation_link_stale`),
    unlinked: await rows(conn, `SELECT inat_id FROM specimen_observation_unlinked_stale`),
  });
  const none = { observations: [], links: [], unlinked: [] };

  test("agrees with its definitions after a fetch, and the pages' names are tables", async () => {
    await specimenOf(ada, "WaBA", "26000001");
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA), photoObs(2, WABA, "99999999", CLEO)]]);
    expect(await stale()).toEqual(none);
    expect(await rows(conn, `SELECT table_name FROM duckdb_tables() WHERE table_name LIKE 'specimen_observation%' ORDER BY 1`)).toEqual(
      expect.arrayContaining([["specimen_observation"], ["specimen_observation_link"], ["specimen_observation_unlinked"]]),
    );
    expect(await links()).toHaveLength(1);
    expect(await unlinked()).toEqual([[2n, "matches no specimen"]]);
  });

  test("is stale when an input changes and nothing has refreshed, and the nightly's refresh brings it level", async () => {
    const specimen = await specimenOf(ada, "WaBA", "26000001");
    await run(WABA, [[photoObs(1, WABA, "26000001", CLEO)]]);
    // Cleo is not a collector, and the sample is in the atlas, so it links by atlas.
    expect(await links()).toEqual([[1n, specimen, 18116n, "atlas"]]);
    // A staff edit in the app takes the sample out of the atlas.
    await conn.run(`DELETE FROM sample_atlas WHERE sample_id = (SELECT sample_id FROM specimen WHERE entity_id = ${specimen})`);
    expect(await stale()).toEqual({ observations: [], links: [[1n]], unlinked: [] });
    // (The unlinked definition reads the stored links, so it follows only once they are refreshed.)
    // The tables lag until the night's refresh, which is the step's.
    expect(await links()).toEqual([[1n, specimen, 18116n, "atlas"]]);
    const detail = await refreshSpecimenObservations(conn, {
      token: "t", pageDelayMs: 0,
      fetchImpl: (async (input: string | URL | Request) =>
        new Response(JSON.stringify({ results: new URL(String(input)).searchParams.has("field:WABA") ? [photoObs(1, WABA, "26000001", CLEO)] : [photoObs(5, CATALOG, "BCBA_5", CLEO)], total_results: 1 }), { status: 200 })) as typeof fetch,
    });
    expect(detail).toMatch(/active seasons 0 linked, 2 not; settled 0 linked, 0 not/);
    expect(await stale()).toEqual(none);
    expect(await links()).toEqual([]);
    expect(await unlinked()).toEqual([[1n, "matches without passing the tests"], [5n, "matches no specimen"]]);
  });

  test("the nightly's summary splits links by their sample's season and unlinked observations by their own date", async () => {
    // One link in a settled season, one in the active one, and an unlinked observation in each.
    const settledSample = await insertCleanSample(conn, { collector_id: String(ada), sample_number: "'26000010'", date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${settledSample}, 1, '26000010')`);
    await specimenOf(ada, "WaBA", "26000011");
    const settledDay = `${SETTLED_SEASON}-07-20`;
    const results = [
      photoObs(1, WABA, "26000010", ADA, { observed_on: settledDay }),
      photoObs(2, WABA, "26000011", ADA),
      photoObs(3, WABA, "99999991", ADA, { observed_on: settledDay }),
      photoObs(4, WABA, "99999992", ADA),
    ];
    const detail = await refreshSpecimenObservations(conn, {
      token: "t", pageDelayMs: 0,
      fetchImpl: (async (input: string | URL | Request) =>
        new Response(JSON.stringify({ results: new URL(String(input)).searchParams.has("field:WABA") ? results : [], total_results: new URL(String(input)).searchParams.has("field:WABA") ? 4 : 0 }), { status: 200 })) as typeof fetch,
    });
    expect(detail).toMatch(/active seasons 1 linked, 1 not; settled 1 linked, 1 not/);
  });

  test("is stale when the observations change under a link and nothing has refreshed", async () => {
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA)]]);
    await conn.run(`UPDATE specimen_observation SET value = 'tampered'`);
    expect(await stale()).toEqual({ ...none, observations: [[1n]], unlinked: [[1n]] });
    await refreshSpecimenObservationMatches(conn);
    expect(await stale()).toEqual(none);
  });

  test("the standalone refresh is one transaction: a failure in the second statement undoes the first", async () => {
    await specimenOf(ada, "WaBA", "26000001");
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA)]]);
    await conn.run(`UPDATE specimen_observation SET observer_login = 'tampered'`);
    await conn.run(`CREATE OR REPLACE VIEW specimen_observation_link_definition AS
      SELECT CAST(error('injected') AS INTEGER) AS specimen_id, CAST(1 AS BIGINT) AS inat_id, CAST(1 AS BIGINT) AS field_id, 'x' AS matched_by`);
    await expect(refreshSpecimenObservationMatches(conn, { transaction: true })).rejects.toThrow(/injected/);
    // The first statement had put the login back; the rollback took that back too.
    expect(await rows(conn, `SELECT observer_login FROM specimen_observation`)).toEqual([["tampered"]]);
    // And the connection is usable afterwards.
    expect(await rows(conn, `SELECT 1`)).toEqual([[1]]);
  });

  test("a refresh with nothing changed rewrites nothing", async () => {
    await specimenOf(ada, "WaBA", "26000001");
    await run(WABA, [[photoObs(1, WABA, "26000001", ADA)]]);
    await conn.run(`UPDATE specimen_observation SET observer_login = 'kept' WHERE inat_id = 1`);
    // The definition says user100, so the refresh puts it back, and only that row.
    await refreshSpecimenObservationMatches(conn);
    expect(await rows(conn, `SELECT observer_login FROM specimen_observation`)).toEqual([["user100"]]);
  });
});

describe("a prefix keeps a value within its atlas", () => {
  test("BCBA_2459707 in the Washington field does not link to the Washington specimen with that number", async () => {
    const ada = await person("Ada Collector", ADA);
    await person("Cleo Photographer", CLEO);
    const washington = await specimenOf(ada, "WaBA", "2459707");
    const bc = await specimenOf(ada, "BC", "2459707");
    // Cleo collected neither; the field's atlas is Washington's.
    await run(WABA, [[photoObs(1, WABA, "BCBA_2459707", CLEO)]]);
    expect(await links()).toEqual([]);
    expect(await unlinked()).toEqual([[1n, "matches without passing the tests"]]);
    expect(await rows(conn, `SELECT specimen_id FROM specimen_observation_candidate`)).toEqual([[bc]]);
    // The collector still links within the prefix's atlas.
    await run(WABA, [[photoObs(1, WABA, "BCBA_2459707", ADA)]]);
    expect(await links()).toEqual([[1n, bc, 18116n, "collector"]]);
    expect(washington).not.toBe(bc);
  });
});
