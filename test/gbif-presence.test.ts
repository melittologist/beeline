import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { GBIF_DATASETS, gbifOccurrenceUrl } from "../src/fetch-gbif.js";
import { createKysely } from "../src/db.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * Which specimens GBIF holds (beeline-t1ua): the
 * card on the specimen page. The API's field is checked in test/api-read.test.ts.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const c = en.record.specimen.ecdysis;
const WSU = GBIF_DATASETS.find((d) => d.label.startsWith("WSU"))!.key;
const OSAC = GBIF_DATASETS.find((d) => d.viaOsac)!.key;

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const [[staff]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Sam Staff', 'Sam', 'Staff') RETURNING entity_id`)) as [[number]];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  const specimen = async (field: string, sampleNumber: string) => {
    const sample = await insertCleanSample(conn, { sample_number: `'${sampleNumber}'`, specimen_count: "1" });
    const [[id]] = (await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '${field}') RETURNING entity_id`)) as [[number]];
    return id;
  };
  const gbif = (id: number, gbifId: number, key: string) =>
    conn.run(`INSERT INTO specimen_gbif_occurrence (gbif_id, specimen_id, dataset_key, occurrence_id, matched_value) VALUES (${gbifId}, ${id}, '${key}', 'o', 'm')`);
  const washington = await specimen("W-BOTH", "S-W-BOTH");
  await conn.run(`INSERT INTO specimen_catalog_number (specimen_id, catalog_number, occurrence_id) VALUES (${washington}, 'WSDA_2303966', 'e849dc52-uuid')`);
  await gbif(washington, 5141278094, WSU);
  const oregon = await specimen("O-OSAC", "S-O-OSAC");
  await gbif(oregon, 1234567890, OSAC);
  const twice = await specimen("T-TWICE", "S-T-TWICE");
  await gbif(twice, 111, OSAC);
  await gbif(twice, 222, OSAC);
  const ecdysisOnly = await specimen("E-ECDYSIS", "S-E-ECDYSIS");
  await conn.run(`INSERT INTO specimen_catalog_number (specimen_id, catalog_number, occurrence_id) VALUES (${ecdysisOnly}, 'WSDA_1', 'u')`);
  const neither = await specimen("N-NEITHER", "S-N-NEITHER");

  const app = createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: staff, login: "staff", iconUrl: null }),
  });
  const get = async (path: string) => (await app.request(path)).text();
  return { get, ids: { washington, oregon, twice, ecdysisOnly, neither } };
}

const EVERYTHING = ["W-BOTH", "O-OSAC", "T-TWICE", "E-ECDYSIS", "N-NEITHER"];
const named = (page: string) => EVERYTHING.filter((n) => page.includes(`S${n.replaceAll("-", "")}`) || page.includes(n));

describe("the card of where a specimen is published", () => {
  it("links the Ecdysis catalog number and the GBIF record", async () => {
    const { get, ids } = await setup();
    const page = await get(`/specimens/${ids.washington}`);
    expect(page).toContain(`<h2>${c.heading}</h2>`);
    expect(page).toContain(`href="https://ecdysis.org/collections/individual/index.php?guid=e849dc52-uuid"`);
    expect(page).toContain(`href="${gbifOccurrenceUrl(5141278094)}"`);
    expect(gbifOccurrenceUrl(5141278094)).toBe("https://www.gbif.org/occurrence/5141278094");
    expect(page).toContain(c.gbifRecord(5141278094));
    expect(page).not.toContain(c.viaOsac);
  });

  it("says an Oregon record comes through OSAC", async () => {
    const { get, ids } = await setup();
    const page = await get(`/specimens/${ids.oregon}`);
    expect(page).toContain(`href="https://www.gbif.org/occurrence/1234567890"`);
    expect(page).toContain(c.viaOsac);
    expect(page).not.toContain("collections/individual");
  });

  it("has a row for each record where GBIF publishes the specimen twice", async () => {
    const { get, ids } = await setup();
    const page = await get(`/specimens/${ids.twice}`);
    expect(page).toContain("gbif.org/occurrence/111");
    expect(page).toContain("gbif.org/occurrence/222");
  });

  it("shows the Ecdysis row alone for a specimen GBIF does not hold", async () => {
    const { get, ids } = await setup();
    const page = await get(`/specimens/${ids.ecdysisOnly}`);
    expect(page).toContain("collections/individual");
    expect(page).not.toContain("gbif.org");
  });

  it("has no card for a specimen in neither", async () => {
    const { get, ids } = await setup();
    const page = await get(`/specimens/${ids.neither}`);
    expect(page).not.toContain(`<h2>${c.heading}</h2>`);
    expect(page).not.toContain("gbif.org");
    expect(page).not.toContain("collections/individual");
  });
});
