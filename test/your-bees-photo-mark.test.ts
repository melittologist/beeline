import { describe, expect, test } from "vitest";
import { createKysely } from "../src/db.js";
import { identificationBatches } from "../src/app/your-bees.js";
import { createApp } from "../src/app/server.js";
import type { InatClient } from "../src/app/auth.js";
import { en } from "../src/app/messages/en.js";
import { syncSpecimenField, type SpecimenNumberField } from "../src/sync-specimen-observations.js";
import { createMemoryDb, currentSeasonDate, insertCleanSample, scratchPaths } from "./helpers.js";

/** The mark in words on a specimen of Your bees that has a photo observation on iNaturalist (beeline-l58q.2). */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const CATALOG: SpecimenNumberField = { fieldId: 2876, fieldName: "Catalog Number", atlasCode: null };
const ADA_INAT = 100;

async function scene() {
  const { instance, conn } = await createMemoryDb();
  const one = async (query: string): Promise<number> => ((await (await conn.run(query)).getRows()) as [[number]])[0]![0];
  const ada = await one(`INSERT INTO person (display_name) VALUES ('Ada Adams') RETURNING entity_id`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${ada}, ${ADA_INAT}, 'ada')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
  const apidae = await one(`SELECT entity_id FROM animal WHERE scientific_name = 'Apidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('genus', 'Bombus', ${apidae})`);
  const bombus = await one(`SELECT entity_id FROM animal WHERE scientific_name = 'Bombus'`);
  const sample = await insertCleanSample(conn, { collector_id: String(ada), sample_number: "'25012345'" });
  await conn.run(
    `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '25012345'), (${sample}, 2, '25012346')`,
  );
  // An expert named both, so both are in a batch.
  for (const n of ["25012345", "25012346"]) {
    const specimen = await one(`SELECT entity_id FROM specimen WHERE field_number = '${n}'`);
    const id = await one(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name, recorded_at)
       VALUES (${specimen}, ${bombus}, true, 'ecdysis_import', 'Bombus', 'Ellen Expert', TIMESTAMPTZ '${currentSeasonDate(8, 1)} 09:00:00Z') RETURNING entity_id`,
    );
    await conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, entered_at) VALUES ('r${n}', ${id}, TIMESTAMP '${currentSeasonDate(8, 1)} 09:00:00')`);
  }
  return { db: createKysely(instance), conn, instance, ada };
}

const observation = (id: number, value: string) => ({
  id,
  uuid: `uuid-${id}`,
  observed_on: currentSeasonDate(7, 20),
  user: { id: ADA_INAT, login: "ada" },
  ofvs: [{ field_id: CATALOG.fieldId, name: CATALOG.fieldName, value }],
  photos: [{ id: 1, url: "https://static.inaturalist.org/photos/1/square.jpg", license_code: null, attribution: "(c) Ada Adams" }],
});

describe("a specimen with a photo on iNaturalist in Your bees", () => {
  test("carries the first observation's number, and a specimen with none carries null", async () => {
    const { db, conn, ada } = await scene();
    await syncSpecimenField(conn, CATALOG, {
      token: "test-jwt",
      perPage: 50,
      pageDelayMs: 0,
      // Two observations of one specimen, the later id first.
      fetchImpl: (async () => new Response(JSON.stringify({ results: [observation(900002, "25012345"), observation(900001, "25012345")], total_results: 2 }), { status: 200 })) as unknown as typeof fetch,
    });
    const { batches } = await identificationBatches(db, ada);
    const specimens = batches.flatMap((b) => b.names.flatMap((n) => n.specimens));
    expect(specimens.map((s) => [s.field_number, s.observation_id]).sort()).toEqual([
      ["25012345", 900001],
      ["25012346", null],
    ]);
  });

  test("carries no mark for an observation whose photos have no address", async () => {
    const { db, conn, ada } = await scene();
    await syncSpecimenField(conn, CATALOG, {
      token: "test-jwt",
      perPage: 50,
      pageDelayMs: 0,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            results: [
              { ...observation(900003, "25012345"), photos: [{ id: 1, url: null, license_code: null, attribution: "(c) x" }] },
              { ...observation(900004, "25012346"), photos: [{ id: 2, url: "https://static.inaturalist.org/photos/2/square.jpg", license_code: null, attribution: "(c) x" }] },
            ],
            total_results: 2,
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    const { batches } = await identificationBatches(db, ada);
    const specimens = batches.flatMap((b) => b.names.flatMap((n) => n.specimens));
    expect(specimens.map((s) => [s.field_number, s.observation_id]).sort()).toEqual([
      ["25012345", null],
      ["25012346", 900004],
    ]);
  });

  test("shows a mark in words, linked to the observation, on the front page", async () => {
    const { conn, instance, ada } = await scene();
    await syncSpecimenField(conn, CATALOG, {
      token: "test-jwt",
      perPage: 50,
      pageDelayMs: 0,
      fetchImpl: (async () => new Response(JSON.stringify({ results: [observation(900001, "25012345")], total_results: 1 }), { status: 200 })) as unknown as typeof fetch,
    });
    const app = createApp({
      ...(await scratchPaths()),
      db: createKysely(instance),
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId: ada, login: "ada", iconUrl: null }),
    });
    const body = await (await app.request("/")).text();
    expect(body).toContain(en.yourBees.batches.photo);
    expect(body).toContain('href="https://www.inaturalist.org/observations/900001"');
    // One mark, for the one specimen that has a photo.
    expect(body.split(en.yourBees.batches.photo).length - 1).toBe(1);
  });
});
