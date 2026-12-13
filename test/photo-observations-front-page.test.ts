import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { loadDashboard } from "../src/app/dashboard.js";
import { syncSpecimenField, type SpecimenNumberField } from "../src/sync-specimen-observations.js";
import { en } from "../src/app/messages/en.js";
import { createMemoryDb, currentSeasonDate, insertCleanSample, scratchPaths, SETTLED_SEASON } from "./helpers.js";

/**
 * The front page's section of the person's own iNaturalist photos of pinned specimens whose number matches no
 * specimen they could mean (beeline-l58q.1).
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const CATALOG: SpecimenNumberField = { fieldId: 2876, fieldName: "Catalog Number", atlasCode: null };
const WABA: SpecimenNumberField = { fieldId: 18116, fieldName: "WABA", atlasCode: "WaBA" };
const ADA_INAT = 100, BEA_INAT = 200, OTHER_COLLECTION_INAT = 900;

let conn: DuckDBConnection;
let instance: Awaited<ReturnType<typeof createMemoryDb>>["instance"];

const obs = (id: number, value: string, userId: number, observedOn = currentSeasonDate(7, 20)) => ({
  id,
  uuid: `uuid-${id}`,
  observed_on: observedOn,
  user: { id: userId, login: `user${userId}` },
  ofvs: [{ field_id: CATALOG.fieldId, name: CATALOG.fieldName, value }],
  photos: [],
});

const fetchAll = (results: unknown[]) =>
  syncSpecimenField(conn, CATALOG, {
    token: "test-jwt",
    perPage: 50,
    pageDelayMs: 0,
    fetchImpl: (async () => new Response(JSON.stringify({ results, total_results: results.length }), { status: 200 })) as unknown as typeof fetch,
  });

async function people() {
  const make = async (name: string, inatUserId: number | null, admin = false) => {
    const [[id]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)).getRows()) as [[number]];
    if (inatUserId !== null) await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${id}, ${inatUserId}, 'user${inatUserId}')`);
    if (admin) await conn.run(`INSERT INTO person_admin (person_id) VALUES (${id})`);
    return id;
  };
  const ada = await make("Ada Adams", ADA_INAT);
  const bea = await make("Bea Barnes", BEA_INAT);
  const staff = await make("Sam Staff", 300, true);
  // Bea's specimen, whose number Ada writes: it matches a specimen Ada did not collect.
  const sample = await insertCleanSample(conn, { collector_id: String(bea), sample_number: "'25012345'" });
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '25012345')`);
  return { ada, bea, staff };
}

const frontPage = async (personId: number) => {
  const app = createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId, login: "someone", iconUrl: null }),
  });
  const res = await app.request("/");
  expect(res.status).toBe(200);
  return res.text();
};

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
});

test("an observation whose two number fields name different specimens has a section of its own", async () => {
  const { ada } = await people();
  const sample = await insertCleanSample(conn, { collector_id: String(ada), sample_number: "'25012390'" });
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '25012390'), (${sample}, 2, '25012391')`);
  const both = {
    id: 800010,
    uuid: "uuid-800010",
    observed_on: currentSeasonDate(7, 20),
    user: { id: ADA_INAT, login: "user100" },
    ofvs: [
      { field_id: CATALOG.fieldId, name: CATALOG.fieldName, value: "25012390" },
      { field_id: WABA.fieldId, name: WABA.fieldName, value: "25012391" },
    ],
    photos: [],
  };
  const respond = (results: unknown[]) => (async () => new Response(JSON.stringify({ results, total_results: results.length }), { status: 200 })) as unknown as typeof fetch;
  for (const field of [CATALOG, WABA]) {
    await syncSpecimenField(conn, field, { token: "test-jwt", perPage: 50, pageDelayMs: 0, fetchImpl: respond([both]) });
  }
  const found = await loadDashboard(createKysely(instance), ada);
  expect(new Set(found.photoObservations.map((o) => o.reason))).toEqual(new Set(["its fields name different specimens"]));
  const body = await frontPage(ada);
  expect(body).toContain(en.qc.photoObservations.heading.different);
  expect(body).toContain(en.qc.photoObservations.note.different);
});

describe("the front page's photos with a number that does not match", () => {
  test("lists the person's own, by reason, each linked to its observation with the number they wrote", async () => {
    const { ada } = await people();
    await fetchAll([obs(800001, "26000999", ADA_INAT), obs(800002, "25012345", ADA_INAT)]);
    const found = await loadDashboard(createKysely(instance), ada);
    expect(found.photoObservations.map((o) => [o.inat_id, o.value, o.reason])).toEqual([
      [800002, "25012345", "matches without passing the tests"],
      [800001, "26000999", "matches no specimen"],
    ]);
    const body = await frontPage(ada);
    expect(body).toContain(en.qc.photoObservations.heading.noSpecimen);
    expect(body).toContain(en.qc.photoObservations.heading.notYours);
    expect(body).toContain(en.qc.photoObservations.note.noSpecimen);
    expect(body).toContain('href="https://www.inaturalist.org/observations/800001/edit"');
    expect(body).toContain("26000999");
    // The page is not "all clear" while photos wait to be fixed.
    expect(body).not.toContain(en.qc.allClear);
  });

  test("lists a photo of any date, undated ones too, and leaves out one that links and everyone else's", async () => {
    const { ada, bea, staff } = await people();
    await fetchAll([
      // Bea's own number, observed by her: it links.
      obs(800003, "25012345", BEA_INAT),
      // Ada's, from a settled season, and one with no date at all: both still wrong.
      obs(800004, "26000999", ADA_INAT, `${SETTLED_SEASON}-07-20`),
      { ...obs(800007, "26000996", ADA_INAT), observed_on: null },
      // Bea's, which does not link, and an observer who is no Beeline person.
      obs(800005, "26000998", BEA_INAT),
      obs(800006, "26000997", OTHER_COLLECTION_INAT),
    ]);
    const db = createKysely(instance);
    expect((await loadDashboard(db, ada)).photoObservations.map((o) => o.inat_id)).toEqual([800004, 800007]);
    expect((await loadDashboard(db, bea)).photoObservations.map((o) => o.inat_id)).toEqual([800005]);
    // Staff see the front page of the person they are, not everyone's, and never a stranger's observation.
    expect((await loadDashboard(db, staff)).photoObservations).toEqual([]);
    const body = await frontPage(staff);
    for (const id of ["800003", "800004", "800005", "800006", "800007"]) expect(body).not.toContain(id);
    expect(body).not.toContain(en.qc.photoObservations.heading.noSpecimen);
  });

  test("lists a link made only through the atlas, among the numbers that match a specimen someone else collected", async () => {
    const { ada, bea } = await people();
    // Bea's specimen is in the Washington atlas, so Ada's WABA number links to it though she did not collect it.
    await conn.run(`INSERT INTO sample_atlas (sample_id, atlas_id) SELECT sample_id, (SELECT entity_id FROM program WHERE code = 'WaBA') FROM specimen WHERE field_number = '25012345'`);
    await syncSpecimenField(conn, WABA, {
      token: "test-jwt", perPage: 50, pageDelayMs: 0,
      fetchImpl: (async () => new Response(JSON.stringify({ results: [{ ...obs(800020, "25012345", ADA_INAT), ofvs: [{ field_id: WABA.fieldId, name: WABA.fieldName, value: "25012345" }] }], total_results: 1 }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(await (await conn.run(`SELECT matched_by FROM specimen_observation_link WHERE inat_id = 800020`)).getRows()).toEqual([["atlas"]]);
    const found = await loadDashboard(createKysely(instance), ada);
    expect(found.photoObservations.map((o) => [o.inat_id, o.reason])).toEqual([[800020, "matches without passing the tests"]]);
    // The collector of the specimen has nothing to correct.
    expect((await loadDashboard(createKysely(instance), bea)).photoObservations).toEqual([]);
    const body = await frontPage(ada);
    expect(body).toContain(en.qc.photoObservations.heading.notYours);
    expect(body).toContain("ask staff to add you");
  });
});
