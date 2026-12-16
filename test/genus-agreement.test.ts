import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { createKysely } from "../src/db.js";
import { sql } from "kysely";
import {
  ALL,
  EMPTY_QUERY,
  STAFF_READER,
  genusAgreement,
  listSamples,
  listSpecimens,
  parseListingQuery,
  type ListingQuery,
} from "../src/app/listings.js";
import { readXlsxHere } from "../src/app/xlsx-reader.js";
import { LINK_ADJUSTMENTS_SQL } from "../src/load-ecdysis.js";
import { SETTLED_SEASON, createMemoryDb, insertCleanSample, rows, scratchPaths, markEveryName } from "./helpers.js";

/**
 * Whether the expert's genus is the volunteer's (beeline-d0tl): the rule in `genusAgreement` (src/app/listings.ts),
 * then the filter on both listings. Each specimen is the only one of its sample, so a sample number names it.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const f = en.listings.filters;

type Det = {
  animal: string;
  expert: boolean;
  /** Minutes after a fixed instant; the order of two determinations is the order of these. */
  at: number;
  channel?: "in_app" | "ecdysis_import" | "legacy_import" | "worksheet_import";
  /** A person key, or null for a determination that names nobody. */
  by?: string | null;
  adjustment?: boolean;
  /** Also give the determination a second, unflagged ecdysis_identification row. */
  alsoPlain?: boolean;
  /** Gives the determination an ecdysis_identification row with this occurrence id, so a later adjustment of it is linked. */
  occurrence?: string;
};

const BASE = "TIMESTAMPTZ '2026-01-01 00:00:00+00'";

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const person = async (name: string) => {
    const [[id]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${name} Test', '${name}', 'Test') RETURNING entity_id`)) as [[number]];
    return id!;
  };
  const people: Record<string, number> = {};
  for (const name of ["Staff", "Vol", "Expert", "Collector", "Second", "Other"]) people[name] = await person(name);
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${people.Staff})`);

  const node = async (rank: string, name: string, parent: string | null) => {
    await conn.run(
      `INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('${rank}', '${name}', ${parent === null ? "NULL" : `(SELECT entity_id FROM animal WHERE scientific_name = '${parent}')`})`,
    );
  };
  await node("family", "Apidae", null);
  await node("genus", "Andrena", "Apidae");
  await node("genus", "Bombus", "Apidae");
  await node("subgenus", "Andrena (Melandrena)", "Andrena");
  await node("species", "Andrena prunorum", "Andrena");
  await node("species", "Andrena nigrae", "Andrena (Melandrena)");
  await node("subspecies", "Andrena prunorum insularis", "Andrena prunorum");
  await node("species", "Andrena cineraria", "Andrena");
  await node("species", "Bombus vosnesenskii", "Bombus");
  await node("species", "Bombus mixtus", "Bombus");
  // A genus inside a genus, with a species of its own, and two species filed under each other.
  await node("genus", "Nested", "Andrena");
  await node("species", "Nested one", "Nested");
  await node("species", "Cycle A", "Andrena");
  await node("species", "Cycle B", "Andrena");
  // Created under Bombus, filed under Andrena since: filed_under_id and the creation parent name different genera.
  await node("species", "Moved species", "Bombus");
  await conn.run(`INSERT INTO animal_filing (animal_id, parent_id) SELECT m.entity_id, a.entity_id FROM animal m, animal a WHERE m.scientific_name = 'Moved species' AND a.scientific_name = 'Andrena'`);
  const animal = async (name: string) => ((await rows(conn, `SELECT entity_id FROM animal WHERE scientific_name = '${name}'`)) as [[number]])[0]![0];

  const specimens = new Map<string, number>();
  /** One sample, one specimen, with these collectors (person keys, first is primary) and these determinations in the order given. */
  const specimen = async (label: string, collectors: string[], dets: Det[]) => {
    const sampleId = await insertCleanSample(conn, {
      sample_number: `'${label}'`,
      specimen_count: "1",
      collector_id: String(people[collectors[0]!]),
      date_start: `DATE '${SETTLED_SEASON}-07-14'`,
      date_end: `DATE '${SETTLED_SEASON}-07-14'`,
    });
    for (const [i, c] of collectors.slice(1).entries()) {
      await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${sampleId}, ${people[c]}, ${i + 2})`);
    }
    const [[spId]] = (await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, 1, '9${String(sampleId).padStart(7, "0")}') RETURNING entity_id`)) as [[number]];
    specimens.set(label, spId!);
    for (const d of dets) {
      const by = d.by === undefined ? (d.expert ? "Expert" : "Vol") : d.by;
      const [[detId]] = (await rows(
        conn,
        `INSERT INTO determination (specimen_id, animal_id, determiner_id, determiner_name, is_expert, channel, recorded_at, verbatim_identification)
         VALUES (${spId}, ${await animal(d.animal)}, ${by === null ? "NULL" : people[by]}, ${by === null ? "'Somebody'" : "NULL"}, ${d.expert},
                 '${d.channel ?? (d.expert ? "ecdysis_import" : "in_app")}', ${BASE} + INTERVAL '${d.at} minutes', 'x') RETURNING entity_id`,
      )) as [[number]];
      if (d.expert && by !== null) await markEveryName(conn, people[by]!);
      if (d.occurrence !== undefined) {
        await conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id, nomenclatural_adjustment) VALUES ('occ-${detId}', ${detId}, '${d.occurrence}', ${d.adjustment === true})`);
        await conn.run(LINK_ADJUSTMENTS_SQL);
      } else if (d.adjustment === true) {
        await conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, nomenclatural_adjustment) VALUES ('rec-${detId}', ${detId}, true)`);
        if (d.alsoPlain === true) {
          await conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, nomenclatural_adjustment) VALUES ('plain-${detId}', ${detId}, false)`);
        }
      }
    }
    return spId!;
  };

  const db = createKysely(instance);
  const agreement = async () => {
    const found = await sql<{ specimen_id: number; agreement: string }>`SELECT specimen_id, agreement FROM (${genusAgreement()}) ORDER BY specimen_id`.execute(db);
    const byId = new Map(found.rows.map((r) => [Number(r.specimen_id), r.agreement] as const));
    return Object.fromEntries([...specimens].map(([label, id]) => [label, byId.get(id) ?? null]));
  };
  return { conn, db, people, specimen, agreement, specimens, instance, animal };
}

const E = (animal: string, at: number, over: Partial<Det> = {}): Det => ({ animal, expert: true, at, ...over });
const V = (animal: string, at: number, over: Partial<Det> = {}): Det => ({ animal, expert: false, at, ...over });

describe("the genus comparison, per specimen", () => {
  it("agrees on the same species, and on another species of the same genus", async () => {
    const w = await setup();
    await w.specimen("SAME", ["Collector"], [V("Andrena prunorum", 1), E("Andrena prunorum", 2)]);
    await w.specimen("SAMEGENUS", ["Collector"], [V("Andrena prunorum", 1), E("Andrena cineraria", 2)]);
    expect(await w.agreement()).toEqual({ SAME: "agreed", SAMEGENUS: "agreed" });
  });

  it("agrees where the expert gives the genus of the volunteer's species, and the other way about", async () => {
    const w = await setup();
    await w.specimen("EXPERTGENUS", ["Collector"], [V("Andrena prunorum", 1), E("Andrena", 2)]);
    await w.specimen("VOLGENUS", ["Collector"], [V("Andrena", 1), E("Andrena prunorum", 2)]);
    expect(await w.agreement()).toEqual({ EXPERTGENUS: "agreed", VOLGENUS: "agreed" });
  });

  it("disagrees across genera", async () => {
    const w = await setup();
    await w.specimen("DIFF", ["Collector"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2)]);
    await w.specimen("DIFFGENERA", ["Collector"], [V("Andrena", 1), E("Bombus", 2)]);
    expect(await w.agreement()).toEqual({ DIFF: "disagreed", DIFFGENERA: "disagreed" });
  });

  it("has no value where either name stops above genus, or either determination is missing", async () => {
    const w = await setup();
    await w.specimen("VOLFAMILY", ["Collector"], [V("Apidae", 1), E("Andrena prunorum", 2)]);
    await w.specimen("EXPERTFAMILY", ["Collector"], [V("Andrena prunorum", 1), E("Apidae", 2)]);
    await w.specimen("VOLONLY", ["Collector"], [V("Andrena prunorum", 1)]);
    await w.specimen("EXPERTONLY", ["Collector"], [E("Andrena prunorum", 1)]);
    await w.specimen("NEITHER", ["Collector"], []);
    expect(await w.agreement()).toEqual({ VOLFAMILY: null, EXPERTFAMILY: null, VOLONLY: null, EXPERTONLY: null, NEITHER: null });
  });

  it("has no value where the expert is the sample's collector, first or second, and counts another person's as the expert", async () => {
    const w = await setup();
    await w.specimen("FIRST", ["Expert"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2)]);
    await w.specimen("SECOND", ["Collector", "Expert"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2)]);
    await w.specimen("OTHER", ["Collector", "Second"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2)]);
    expect(await w.agreement()).toEqual({ FIRST: null, SECOND: null, OTHER: "disagreed" });
  });

  it("compares an expert row that names nobody and is the newest, with that row's animal, not an older row by the collector", async () => {
    const w = await setup();
    // The newest expert row has no determiner_id (arg_max would skip its NULL and fall back to the collector's older row).
    await w.specimen("NULLNEWEST", ["Expert"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2, { by: "Expert" }), E("Andrena cineraria", 3, { by: null })]);
    expect(await w.agreement()).toEqual({ NULLNEWEST: "agreed" });
  });

  it("skips a nomenclatural adjustment as the newest expert event, and has no value when that leaves none", async () => {
    const w = await setup();
    await w.specimen("ADJUSTED", ["Collector"], [V("Andrena prunorum", 1), E("Andrena cineraria", 2), E("Bombus mixtus", 3, { by: null, adjustment: true })]);
    await w.specimen("ONLYADJ", ["Collector"], [V("Andrena prunorum", 1), E("Bombus mixtus", 3, { by: null, adjustment: true })]);
    expect(await w.agreement()).toEqual({ ADJUSTED: "agreed", ONLYADJ: null });
  });

  it("ignores an in-app volunteer determination recorded after the expert's, and compares the earlier one", async () => {
    const w = await setup();
    await w.specimen("AFTER", ["Collector"], [V("Bombus mixtus", 1), E("Andrena prunorum", 2), V("Andrena cineraria", 3)]);
    await w.specimen("AFTERONLY", ["Collector"], [E("Andrena prunorum", 2), V("Andrena cineraria", 3)]);
    expect(await w.agreement()).toEqual({ AFTER: "disagreed", AFTERONLY: null });
  });

  it("measures 'after' against the first expert determination, so a second expert event does not make a later volunteer count", async () => {
    const w = await setup();
    // The volunteer's second name (3) came after the first expert row (2) and stays set aside when another expert row (4) arrives.
    await w.specimen("BETWEEN", ["Collector"], [V("Bombus mixtus", 1), E("Andrena prunorum", 2), V("Andrena cineraria", 3), E("Andrena cineraria", 4)]);
    await w.specimen("BETWEENONLY", ["Collector"], [E("Andrena prunorum", 2), V("Andrena cineraria", 3), E("Andrena cineraria", 4)]);
    await w.specimen("BEFOREFIRST", ["Collector"], [V("Bombus mixtus", 1), V("Andrena cineraria", 2), E("Andrena prunorum", 3), E("Bombus mixtus", 4)]);
    // An adjustment is not an expert determination, so it does not move the first one.
    await w.specimen("ADJFIRST", ["Collector"], [E("Bombus mixtus", 1, { by: null, adjustment: true }), V("Bombus mixtus", 2), E("Andrena prunorum", 3)]);
    expect(await w.agreement()).toEqual({ BETWEEN: "disagreed", BETWEENONLY: null, BEFOREFIRST: "disagreed", ADJFIRST: "disagreed" });
  });

  it("keeps an in-app volunteer determination recorded at the same instant as the first expert one (the comparison is strict)", async () => {
    const w = await setup();
    await w.specimen("SAMEINSTANT", ["Collector"], [V("Andrena cineraria", 2), E("Bombus mixtus", 2)]);
    expect(await w.agreement()).toEqual({ SAMEINSTANT: "disagreed" });
  });

  it("trusts a worksheet volunteer determination recorded after the expert's, as the old Beeline's", async () => {
    const w = await setup();
    await w.specimen("WORKSHEET", ["Collector"], [V("Bombus mixtus", 1), E("Andrena prunorum", 2), V("Andrena cineraria", 3, { channel: "worksheet_import" })]);
    expect(await w.agreement()).toEqual({ WORKSHEET: "agreed" });
  });

  it("uses the newest expert row for the collector rule, never an older one", async () => {
    const w = await setup();
    await w.specimen("COLLECTORNEWEST", ["Collector"], [V("Andrena prunorum", 1), E("Andrena cineraria", 2, { by: "Second" }), E("Bombus mixtus", 3, { by: "Collector" })]);
    await w.specimen("COLLECTOROLDER", ["Collector"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2, { by: "Collector" }), E("Andrena cineraria", 3, { by: "Second" })]);
    expect(await w.agreement()).toEqual({ COLLECTORNEWEST: null, COLLECTOROLDER: "agreed" });
  });

  it("skips a determination that has two ecdysis_identification rows when one is an adjustment", async () => {
    const w = await setup();
    await w.specimen("TWOROWS", ["Collector"], [V("Andrena prunorum", 1), E("Andrena cineraria", 2), E("Bombus mixtus", 3, { by: null, adjustment: true, alsoPlain: true })]);
    expect(await w.agreement()).toEqual({ TWOROWS: "agreed" });
  });

  it("skips an adjustment on the volunteer's side too, where it renames a volunteer's identification", async () => {
    const w = await setup();
    // The volunteer's Bombus identification came through Ecdysis, and Symbiota later renamed that record to an Andrena name:
    // nobody identified the bee as Andrena, so the volunteer's name is still Bombus, the expert's genus.
    await w.specimen("RENAMED", ["Collector"], [
      V("Bombus mixtus", 1, { channel: "ecdysis_import", occurrence: "occ-r" }),
      E("Andrena cineraria", 2, { by: null, adjustment: true, occurrence: "occ-r" }),
      E("Bombus vosnesenskii", 3),
    ]);
    expect(await w.agreement()).toEqual({ RENAMED: "agreed" });
  });

  it("uses an in-app volunteer determination recorded before the expert's", async () => {
    const w = await setup();
    await w.specimen("BEFORE", ["Collector"], [V("Bombus mixtus", 1), V("Andrena cineraria", 2), E("Andrena prunorum", 3)]);
    expect(await w.agreement()).toEqual({ BEFORE: "agreed" });
  });

  it("uses an old-Beeline volunteer determination recorded after the expert's", async () => {
    const w = await setup();
    await w.specimen("OLDLATER", ["Collector"], [V("Bombus mixtus", 1), E("Andrena prunorum", 2), V("Andrena cineraria", 3, { channel: "legacy_import" })]);
    expect(await w.agreement()).toEqual({ OLDLATER: "agreed" });
  });

  it("decides two rows with the same recorded_at by entity_id, the later row winning", async () => {
    const w = await setup();
    await w.specimen("TIEEXPERT", ["Collector"], [V("Andrena prunorum", 1), E("Andrena cineraria", 2), E("Bombus mixtus", 2)]);
    await w.specimen("TIEEXPERT2", ["Collector"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2), E("Andrena cineraria", 2)]);
    await w.specimen("TIEVOL", ["Collector"], [V("Bombus mixtus", 1, { channel: "legacy_import" }), V("Andrena cineraria", 1, { channel: "legacy_import" }), E("Andrena prunorum", 2)]);
    expect(await w.agreement()).toEqual({ TIEEXPERT: "disagreed", TIEEXPERT2: "agreed", TIEVOL: "agreed" });
  });

  it("walks the tree by where a node is filed now, not where it was created", async () => {
    const w = await setup();
    await w.specimen("MOVEDAGREE", ["Collector"], [V("Andrena prunorum", 1), E("Moved species", 2)]);
    await w.specimen("MOVEDDIFF", ["Collector"], [V("Bombus mixtus", 1), E("Moved species", 2)]);
    expect(await w.agreement()).toEqual({ MOVEDAGREE: "agreed", MOVEDDIFF: "disagreed" });
  });

  it("ends on a cycle in the filing, and keeps a genus filed under a genus as its own genus", async () => {
    const w = await setup();
    // Two species filed under each other are reachable from no genus: no genus, and the query returns.
    await w.conn.run(`INSERT INTO animal_filing (animal_id, parent_id) SELECT a.entity_id, b.entity_id FROM animal a, animal b WHERE (a.scientific_name, b.scientific_name) IN (('Cycle A', 'Cycle B'), ('Cycle B', 'Cycle A'))`);
    await w.specimen("CYCLE", ["Collector"], [V("Andrena prunorum", 1), E("Cycle A", 2)]);
    // Andrena filed under its own species closes a loop through a genus.
    await w.conn.run(`INSERT INTO animal_filing (animal_id, parent_id) SELECT g.entity_id, s.entity_id FROM animal g, animal s WHERE g.scientific_name = 'Andrena' AND s.scientific_name = 'Andrena prunorum'`);
    await w.specimen("LOOP", ["Collector"], [V("Andrena cineraria", 1), E("Andrena prunorum", 2)]);
    // Nested is a genus under Andrena: it is its own genus, and its species belong to it, not to Andrena.
    await w.specimen("NESTEDSPECIES", ["Collector"], [V("Andrena prunorum", 1), E("Nested one", 2)]);
    await w.specimen("NESTEDSAME", ["Collector"], [V("Nested", 1), E("Nested one", 2)]);
    await w.specimen("NESTEDGENUS", ["Collector"], [V("Andrena", 1), E("Nested", 2)]);
    expect(await w.agreement()).toEqual({ CYCLE: null, LOOP: "agreed", NESTEDSPECIES: "disagreed", NESTEDSAME: "agreed", NESTEDGENUS: "disagreed" });
  });

  it("resolves a subgenus and a subspecies to their genus", async () => {
    const w = await setup();
    await w.specimen("SUBGENUS", ["Collector"], [V("Andrena (Melandrena)", 1), E("Andrena nigrae", 2)]);
    await w.specimen("SUBSPECIES", ["Collector"], [V("Andrena prunorum insularis", 1), E("Andrena", 2)]);
    await w.specimen("SUBGENUSDIFF", ["Collector"], [V("Andrena nigrae", 1), E("Bombus", 2)]);
    expect(await w.agreement()).toEqual({ SUBGENUS: "agreed", SUBSPECIES: "agreed", SUBGENUSDIFF: "disagreed" });
  });
});

/** Specimens for the listings: one of each kind of answer, in a settled season. */
async function listingWorld() {
  const w = await setup();
  await w.specimen("AGREED", ["Collector"], [V("Andrena prunorum", 1), E("Andrena cineraria", 2)]);
  await w.specimen("DISAGREED", ["Collector"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2)]);
  await w.specimen("COARSE", ["Collector"], [V("Apidae", 1), E("Bombus mixtus", 2)]);
  await w.specimen("OWN", ["Expert"], [V("Andrena prunorum", 1), E("Bombus mixtus", 2)]);
  await w.specimen("PLAIN", ["Collector"], []);
  // One sample with an agreed and a disagreed specimen.
  const sampleId = await insertCleanSample(w.conn, { sample_number: "'BOTH'", specimen_count: "2", collector_id: String(w.people.Collector), date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` });
  for (const [n, expert] of [[1, "Andrena cineraria"], [2, "Bombus mixtus"]] as const) {
    const [[spId]] = (await rows(w.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, ${n}, '8${String(sampleId).padStart(6, "0")}${n}') RETURNING entity_id`)) as [[number]];
    for (const [animal, isExpert, at] of [["Andrena prunorum", false, 1], [expert, true, 2]] as const) {
      await w.conn.run(
        `INSERT INTO determination (specimen_id, animal_id, determiner_id, is_expert, channel, recorded_at, verbatim_identification)
         VALUES (${spId}, ${await w.animal(animal)}, ${isExpert ? w.people.Expert : w.people.Vol}, ${isExpert}, '${isExpert ? "ecdysis_import" : "in_app"}', ${BASE} + INTERVAL '${at} minutes', 'x')`,
      );
    }
  }
  await markEveryName(w.conn, w.people.Expert!);
  const query = (over: Partial<ListingQuery>): ListingQuery => ({ ...EMPTY_QUERY, scope: ALL, ...over });
  const samples = async (over: Partial<ListingQuery>) => (await listSamples(w.db, query(over), w.people.Staff!, STAFF_READER)).rows.map((r) => r.sample_number).sort();
  const specimens = async (over: Partial<ListingQuery>) => (await listSpecimens(w.db, query(over), w.people.Staff!, STAFF_READER)).rows.map((r) => r.sample_number).sort();
  const app = async (personId: number) =>
    createApp({
      ...(await scratchPaths()),
      db: w.db,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId, login: "who", iconUrl: null }),
    });
  return { ...w, specimenIds: w.specimens, query, samples, specimens, staffApp: await app(w.people.Staff!), volApp: await app(w.people.Vol!) };
}

describe("the genus filter on both listings", () => {
  it("lists the specimens by each value, and the samples that have at least one", async () => {
    const { samples, specimens } = await listingWorld();
    expect(await specimens({ genus: "agreed" })).toEqual(["AGREED", "BOTH"]);
    expect(await specimens({ genus: "disagreed" })).toEqual(["BOTH", "DISAGREED"]);
    expect(await samples({ genus: "agreed" })).toEqual(["AGREED", "BOTH"]);
    // A sample with one specimen of each is under both values.
    expect(await samples({ genus: "disagreed" })).toEqual(["BOTH", "DISAGREED"]);
    expect(await specimens({ genus: "any" })).toContain("PLAIN");
  });

  it("counts the same rows as it lists", async () => {
    const { db, query } = await listingWorld();
    const page = await listSpecimens(db, query({ genus: "disagreed" }), 0, STAFF_READER);
    expect(page.total).toBe(2);
    const samplePage = await listSamples(db, query({ genus: "agreed" }), 0, STAFF_READER);
    expect(samplePage.total).toBe(2);
  });

  it("combines with taxon, each how-far-named value, the Recently determined order, scope mine and the collector filter, without DuckDB's internal error", async () => {
    const { samples, specimens, people, db, query } = await listingWorld();
    const states = ["any", "determined", "undetermined", "coarse", "genus", "species", "from_genus"] as const;
    for (const genus of ["agreed", "disagreed"] as const) {
      expect(await specimens({ genus, taxon: "Andrena" }), `specimens taxon ${genus}`).toEqual(genus === "agreed" ? ["AGREED", "BOTH"] : []);
      expect(await samples({ genus, taxon: "Bombus" }), `samples taxon ${genus}`).toEqual(genus === "agreed" ? ["BOTH"] : ["BOTH", "DISAGREED"]);
      for (const det of states) {
        await specimens({ genus, det });
        await samples({ genus, det });
        await specimens({ genus, det, taxon: "Bombus" });
        await samples({ genus, det, taxon: "Bombus" });
      }
      await specimens({ genus, sort: "determined", dir: "desc" });
      await specimens({ genus, sort: "determined", dir: "asc", det: "species", taxon: "Andrena" });
      await specimens({ genus, collector: "Collector" });
      await samples({ genus, collector: "Collector" });
      for (const scope of ["mine"]) {
        await listSpecimens(db, query({ genus, scope }), people.Collector!, { staff: false, personIds: [people.Collector!] });
        await listSamples(db, query({ genus, scope }), people.Collector!, { staff: false, personIds: [people.Collector!] });
      }
    }
    expect(await specimens({ genus: "disagreed", collector: "Collector" })).toEqual(["BOTH", "DISAGREED"]);
    expect(await specimens({ genus: "disagreed", det: "from_genus", taxon: "Bombus" })).toEqual(["BOTH", "DISAGREED"]);
  });
});

describe("the address, the pills and the page", () => {
  it("reads and writes the parameter, and refuses a bad value as the API does", () => {
    expect(parseListingQuery(new URLSearchParams("genus_agreement=disagreed"), { atlasCodes: [] }).genus).toBe("disagreed");
    expect(parseListingQuery(new URLSearchParams("genus_agreement=nope"), { atlasCodes: [] }).genus).toBe("any");
    const said: string[] = [];
    parseListingQuery(new URLSearchParams("genus_agreement=nope"), { atlasCodes: [] }, (p) => said.push(p));
    expect(said).toEqual(['"nope" is not a genus_agreement. Use one of: any, agreed, disagreed.']);
  });

  it("/specimens: shows the pill and the rows, clears it, and keeps it across a sort and a page", async () => {
    const { staffApp, specimenIds: ids, conn } = await listingWorld();
    const fieldNumber = new Map<string, string>();
    for (const [label, id] of ids) fieldNumber.set(label, String(((await rows(conn, `SELECT field_number FROM specimen WHERE entity_id = ${id}`)) as [[string]])[0]![0]));
    const html = await (await staffApp.request("/specimens?scope=all&genus_agreement=disagreed")).text();
    expect(html).toContain(`${f.genus}: ${f.genusDisagreed}`);
    // The rows read: the disagreed specimens' field numbers are on the page, the agreed one's and the undetermined one's are not.
    const shown = (html: string, label: string) => html.includes(fieldNumber.get(label)!);
    expect(shown(html, "DISAGREED")).toBe(true);
    expect(shown(html, "OWN")).toBe(false);
    expect(shown(html, "AGREED")).toBe(false);
    expect(shown(html, "PLAIN")).toBe(false);
    const agreedHtml = await (await staffApp.request("/specimens?scope=all&genus_agreement=agreed")).text();
    expect(shown(agreedHtml, "AGREED")).toBe(true);
    expect(shown(agreedHtml, "DISAGREED")).toBe(false);
    expect(html).toContain(f.clear);
    expect(html).toMatch(/href="[^"]*genus_agreement=disagreed/);
    const clear = new RegExp(`<a[^>]*href="([^"]*)"[^>]*>${f.clear}`).exec(html)?.[1];
    expect(clear).toBeDefined();
    expect(clear).not.toContain("genus_agreement=");
    // The Determination menu holds the control, and its form carries no second hidden genus.
    expect(html).toMatch(/<input[^>]*type="radio"[^>]*name="genus_agreement"/);
    const forms = html.match(/<form[^>]*>(?:(?!<\/form>)[\s\S])*<\/form>/g) ?? [];
    const own = forms.find((form) => /<input[^>]*type="radio"[^>]*name="genus_agreement"/.test(form));
    expect(own, "the Determination menu's form").toBeDefined();
    expect(own).not.toMatch(/<input[^>]*type="hidden"[^>]*name="genus_agreement"/);
    expect(own).not.toMatch(/<input[^>]*name="genus_agreement"[^>]*type="hidden"/);
    expect(forms.some((form) => form !== own && /<input[^>]*type="hidden"[^>]*name="genus_agreement"|<input[^>]*name="genus_agreement"[^>]*type="hidden"/.test(form))).toBe(true);
    const sorted = await (await staffApp.request("/specimens?scope=all&genus_agreement=disagreed&sort=determined&page=1")).text();
    expect(sorted).toContain(`${f.genus}: ${f.genusDisagreed}`);
  });

  it("/samples: accepts the parameter with no control, and its pill says a specimen's", async () => {
    const { staffApp } = await listingWorld();
    const html = await (await staffApp.request("/samples?scope=all&genus_agreement=agreed")).text();
    expect(html.replaceAll("&#39;", "'")).toContain(`${f.genusOfASpecimen}: ${f.genusAgreedOfASpecimen}`);
    expect(html).toContain("BOTH");
    expect(html).not.toContain("PLAIN");
    // No control is added to a Samples menu.
    expect(html).not.toMatch(/<input[^>]*type="radio"[^>]*name="genus_agreement"/);
    expect(await (await staffApp.request("/samples?scope=all&genus_agreement=disagreed")).text()).toContain("BOTH");
  });

  it("carries the filter into the downloads", async () => {
    const { staffApp } = await listingWorld();
    const csv = await (await staffApp.request("/samples.csv?scope=all&genus_agreement=agreed")).text();
    expect(csv).toContain("AGREED");
    expect(csv).toContain("BOTH");
    expect(csv).not.toContain("DISAGREED");
    expect(csv).not.toContain("PLAIN");
    const read = async (query: string) => {
      const res = await staffApp.request(`/specimens.xlsx?${query}`);
      expect(res.status).toBe(200);
      const parsed = readXlsxHere(new Uint8Array(await res.arrayBuffer()));
      if (!parsed.ok) throw new Error(parsed.refusal);
      return parsed.sheet.rows.length - 1;
    };
    expect(await read("scope=all")).toBe(7);
    expect(await read("scope=all&genus_agreement=agreed")).toBe(2);
    expect(await read("scope=all&genus_agreement=disagreed")).toBe(2);
  });

  it("is open to a reader who is not staff", async () => {
    const { volApp, specimenIds: ids, conn } = await listingWorld();
    // The page shows a specimen by its field number, never by the sample's number, so read the field numbers.
    const fieldNumberOf = async (label: string) =>
      String(((await rows(conn, `SELECT field_number FROM specimen WHERE entity_id = ${ids.get(label)}`)) as [[string]])[0]![0]);
    const html = await (await volApp.request("/specimens?scope=all&genus_agreement=disagreed")).text();
    expect(html).toContain(await fieldNumberOf("DISAGREED"));
    expect(html).not.toContain(await fieldNumberOf("AGREED"));
    expect(html).not.toContain(await fieldNumberOf("PLAIN"));
  });
});
