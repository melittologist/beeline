import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKysely } from "../src/db.js";
import { identificationBatches } from "../src/app/your-bees.js";
import { identificationsOf } from "../src/app/dwc-archive.js";
import { loadEcdysis } from "../src/load-ecdysis.js";
import { createMemoryDb, insertCleanSample, rows, markEveryName } from "./helpers.js";

/**
 * The name Ecdysis shows on a specimen's record is the name Beeline holds
 * (beeline-uhx1, Peter 2026-12-01): each load compares the record with the
 * newest event Ecdysis gave the specimen and records a new one where it
 * differs, whatever the identification history says.
 */

const ALIASES = fileURLToPath(new URL("./fixtures/ecdysis/determiner-aliases.csv", import.meta.url));

type Instance = Awaited<ReturnType<typeof createMemoryDb>>["instance"];
let instance: Instance;
let conn: DuckDBConnection;
let a: number;
let b: number;
let ada: number;

beforeEach(async () => {
  ({ instance, conn } = await createMemoryDb());
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Megachilidae'), ('family', 'Andrenidae'), ('family', 'Apidae')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Osmia', entity_id FROM animal WHERE scientific_name = 'Megachilidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Andrena', entity_id FROM animal WHERE scientific_name = 'Andrenidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Panurginus', entity_id FROM animal WHERE scientific_name = 'Andrenidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Bombus', entity_id FROM animal WHERE scientific_name = 'Apidae'`);
  for (const [genus, species] of [["Osmia", "Osmia tristella"], ["Osmia", "Osmia lignaria"], ["Andrena", "Andrena sladeni"], ["Bombus", "Bombus vosnesenskii"]]) {
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', '${species}', entity_id FROM animal WHERE scientific_name = '${genus}'`);
  }
  ada = Number(((await rows(conn, `INSERT INTO person (display_name) VALUES ('Ada Collector') RETURNING entity_id`)) as [[number]])[0][0]);
  const sample = await insertCleanSample(conn, { specimen_count: "2", collector_id: String(ada) });
  const specimen = async (n: number, fieldNumber: string) =>
    Number(((await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, ${n}, '${fieldNumber}') RETURNING entity_id`)) as [[number]])[0][0]);
  a = await specimen(1, "2303966");
  b = await specimen(2, "2303967");
});

/** One occurrence of the fixture's: [catalog number, recordID, name, identifiedBy, dateIdentified, qualifier, sex, caste, family, remarks]. */
type Occ = [string, string, string, string, string, string?, string?, string?, string?, string?];
const header = "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,sex,reproductiveCondition,identificationRemarks,family,modified\n";
const occurrenceLine = (o: Occ, n: number, modified: string) =>
  `${n},${o[0]},${o[1]},${o[2]},${o[3]},${o[4]},${o[5] ?? ""},${o[6] ?? ""},${o[7] ?? ""},${o[9] ?? ""},${o[8] ?? ""},${modified}`;

/** A flat export: the records alone. */
async function flat(occurrences: Occ[], modified = "2026-11-20 10:00:00"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ecdysis-record-flat-"));
  const path = join(dir, "export.csv");
  await writeFile(path, header + occurrences.map((o, i) => occurrenceLine(o, 100 + i, modified)).join("\n") + "\n");
  return path;
}

/**
 * One row of an occurrence's identification history: [recordID, name,
 * identifiedBy, dateIdentified, enteredAt, flagged current, qualifier]. The
 * flag is 0 unless given; the loader decides nothing by it.
 */
type HistoryRow = [string, string, string, string, string, (0 | 1)?, string?];

/** An archive: the records, and each occurrence's history. */
async function archive(occurrences: Occ[], history: Record<string, HistoryRow[]>, modified = "2026-11-20 10:00:00"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ecdysis-record-archive-"));
  await writeFile(join(dir, "occurrences.csv"), header + occurrences.map((o, i) => occurrenceLine(o, 100 + i, modified)).join("\n") + "\n");
  const lines = occurrences.flatMap((o, i) =>
    (history[o[1]] ?? []).map(([id, name, by, date, entered, current, qualifier]) => `${100 + i},${by},${date},${qualifier ?? ""},${name},${current ?? 0},,${id},${entered}`),
  );
  await writeFile(join(dir, "identifications.csv"), "coreid,identifiedBy,dateIdentified,identificationQualifier,scientificName,identificationIsCurrent,identificationRemarks,recordID,modified\n" + lines.join("\n") + "\n");
  return dir;
}

const load = (path: string, now?: string) =>
  loadEcdysis(conn, { path, catalogPrefix: "WSDA_", determinerAliases: ALIASES, ...(now === undefined ? {} : { now: new Date(now) }) });
const names = async (specimenId: number) =>
  (await rows(conn, `SELECT an.scientific_name, d.verbatim_identification FROM determination d JOIN animal an ON an.entity_id = d.animal_id WHERE d.specimen_id = ${specimenId} AND d.channel = 'ecdysis_import' ORDER BY d.recorded_at, d.entity_id`)) as string[][];
const shown = async (specimenId: number) =>
  (await rows(conn, `SELECT an.scientific_name FROM determination_of_record r JOIN animal an ON an.entity_id = r.animal_id WHERE r.specimen_id = ${specimenId}`))[0]?.[0];

const A = "WSDA_2303966";
const B = "WSDA_2303967";

describe("the record's name against the history", () => {
  test("a record finer than its history is the name Beeline holds, and a reload records nothing", async () => {
    // Record Osmia tristella; the history, flagged current, says Osmia.
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Osmia", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] });
    const first = await load(dir, "2026-12-02T10:00:00Z");
    expect(first).toMatchObject({ loaded: 2, fromRecord: 1 });
    expect(await names(a)).toEqual([["Osmia", "Osmia"], ["Osmia tristella", "Osmia tristella"]]);
    expect(await shown(a)).toBe("Osmia tristella");
    expect(await rows(conn, `SELECT source FROM ecdysis_identification WHERE occurrence_id = 'occ-a' ORDER BY source`)).toEqual([["history"], ["occurrence"]]);
    expect(await load(dir, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0, alreadyLoaded: 2 });
    expect(await names(a)).toHaveLength(2);
  });

  test("a record that names another taxon beside its history is the name Beeline holds", async () => {
    const dir = await archive([[A, "occ-a", "Bombus vosnesenskii", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Andrena sladeni", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] });
    await load(dir);
    expect(await shown(a)).toBe("Bombus vosnesenskii");
    expect(await names(a)).toEqual([["Andrena sladeni", "Andrena sladeni"], ["Bombus vosnesenskii", "Bombus vosnesenskii"]]);
  });

  test("a record named where the history says undetermined is recorded", async () => {
    const dir = await archive([[A, "occ-a", "Andrena", "Ellen Expert", "2026-08-11"]], { "occ-a": [["h1", "undetermined", "Ellen Expert", "2026-08-11", "2026-08-11 10:00:00"]] });
    const result = await load(dir);
    expect(result).toMatchObject({ loaded: 1, fromRecord: 1, placeholders: 1 });
    expect(await shown(a)).toBe("Andrena");
  });

  test("an empty or undetermined record says nothing: the name stays, and the emptying is counted", async () => {
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"], [B, "occ-b", "Andrena sladeni", "Ellen Expert", "2026"]]));
    const emptied = await load(await flat([[A, "occ-a", "", "Ellen Expert", "2026"], [B, "occ-b", "undetermined", "Ellen Expert", "2026"]], "2026-11-21 10:00:00"));
    expect(emptied).toMatchObject({ loaded: 0, fromRecord: 0, emptied: 2 });
    expect(await shown(a)).toBe("Osmia tristella");
    expect(await shown(b)).toBe("Andrena sladeni");
  });

  test("two occurrences with no recordID on two specimens are each recorded, under keys of their own", async () => {
    const result = await load(await flat([[A, "", "Osmia tristella", "Ellen Expert", "2026"], [B, "", "Osmia tristella", "Ellen Expert", "2026"]]));
    expect(result).toMatchObject({ loaded: 2, fromRecord: 2 });
    expect(await rows(conn, `SELECT count(DISTINCT record_id) FROM ecdysis_identification`)).toEqual([[2n]]);
  });

  test("an occurrence that moves to another specimen records its name there too", async () => {
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-20 10:00:00"));
    // The museum renumbers the occurrence onto B, and a new one, with A's old fields, appears for A.
    await conn.run(`DELETE FROM specimen_catalog_number`);
    const moved = await flat([[B, "occ-a", "Osmia tristella", "Ellen Expert", "2026"], [A, "occ-z", "Andrena sladeni", "Ellen Expert", "2026"]], "2026-11-21 10:00:00");
    expect(await load(moved)).toMatchObject({ fromRecord: 2 });
    expect(await shown(b)).toBe("Osmia tristella");
  });

  test("a date that goes from s.d. to May 2025 is a new event: dates are compared as Ecdysis wrote them", async () => {
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "s.d."]], "2026-11-20 10:00:00"));
    const dated = await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "May 2025"]], "2026-11-21 10:00:00");
    expect(await load(dated)).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await load(dated)).toMatchObject({ loaded: 0 });
  });

  test("a record that goes from A to B and back to A is three events", async () => {
    // A flat export of the record alone: the third load restates the first
    // event's name, which adoption of an unclaimed event used to swallow.
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-20 10:00:00"));
    await load(await flat([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"]], "2026-11-21 10:00:00"));
    const third = await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-22 10:00:00"));
    expect(third).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect((await names(a)).map((n) => n[0])).toEqual(["Osmia tristella", "Andrena sladeni", "Osmia tristella"]);
    expect(await shown(a)).toBe("Osmia tristella");
    expect(await rows(conn, `SELECT count(DISTINCT record_id) FROM ecdysis_identification WHERE occurrence_id = 'occ-a'`)).toEqual([[3n]]);
    expect(await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-22 10:00:00"))).toMatchObject({ loaded: 0 });
  });

  test("a later identification in the history that the record states keys the event and carries its entry time", async () => {
    await load(await archive([[A, "occ-a", "Osmia", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Osmia", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }), "2026-11-25T10:00:00Z");
    // Ecdysis then gets a finer identification entered on 28 November, and the record follows.
    const later = await archive(
      [[A, "occ-a", "Osmia tristella", "Bea Bee", "2026-11-28"]],
      { "occ-a": [["h1", "Osmia", "Ellen Expert", "2026", "2026-05-01 10:00:00"], ["h2", "Osmia tristella", "Bea Bee", "2026-11-28", "2026-11-28 09:30:00"]] },
      "2026-11-28 09:30:00",
    );
    const result = await load(later, "2026-12-02T10:00:00Z");
    expect(result).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await rows(conn, `SELECT record_id, source, CAST(entered_at AS VARCHAR) FROM ecdysis_identification WHERE record_id = 'h2'`)).toEqual([["h2", "occurrence", "2026-11-28 09:30:00"]]);
    expect(await shown(a)).toBe("Osmia tristella");
    // Recorded at load time, not at the moment Ecdysis entered it.
    expect(await rows(conn, `SELECT strftime(d.recorded_at, '%Y-%m-%d') FROM determination d JOIN ecdysis_identification e ON e.determination_id = d.entity_id WHERE e.record_id = 'h2'`)).toEqual([["2026-12-02"]]);
    expect(await load(later, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0 });
  });

  test("a history row that states something else than the record is past, and the record is recorded after it", async () => {
    // Ecdysis entered Osmia lignaria afterwards but the record still says Osmia tristella.
    const dir = await archive(
      [[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]],
      // Ecdysis flags it current, as it would the newest row; the flag decides nothing.
      { "occ-a": [["h1", "Osmia lignaria", "Bea Bee", "2026-11-01", "2026-11-01 09:00:00", 1]] },
    );
    await load(dir, "2026-12-02T10:00:00Z");
    expect((await names(a)).map((n) => n[0])).toEqual(["Osmia lignaria", "Osmia tristella"]);
    expect(await shown(a)).toBe("Osmia tristella");
  });

  test("a record family and order name bycatch under the occurrence's own family when the tree lacks the name", async () => {
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Vespidae')`);
    const dir = await mkdtemp(join(tmpdir(), "ecdysis-record-bycatch-"));
    await writeFile(
      join(dir, "export.csv"),
      "id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,family,modified\n" +
        `100,${A},occ-a,Eumeninae,Ellen Expert,2026,,,Vespidae,2026-11-20 10:00:00\n`,
    );
    const result = await load(join(dir, "export.csv"));
    expect(result).toMatchObject({ loaded: 1, fromRecord: 1, filedUnder: [{ name: "Eumeninae", under: "Vespidae", rows: 1 }] });
    expect(await names(a)).toEqual([["Vespidae", "Eumeninae"]]);
  });
});

describe("which history rows state the record", () => {
  const tristella = (id: string, entered: string): HistoryRow => [id, "Osmia tristella", "Ellen Expert", "2026", entered];
  const recordEvents = () =>
    rows(conn, `SELECT e.record_id, e.source, CAST(e.entered_at AS VARCHAR) FROM ecdysis_identification e JOIN determination d ON d.entity_id = e.determination_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id`);

  test("a qualifier that is empty on one side and missing on the other still states the same identification", async () => {
    // A single space is trimmed to '' for the record; the history's empty field is NULL.
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026", " "]], { "occ-a": [tristella("h1", "2026-05-01 10:00:00")] });
    expect(await load(dir, "2026-12-02T10:00:00Z")).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await recordEvents()).toEqual([["h1", "occurrence", "2026-05-01 10:00:00"]]);
    expect(await load(dir, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0 });
  });

  test("a record with no date and a history row that says s.d. state the same identification, and a reload records nothing", async () => {
    // Ecdysis writes a record's empty dateIdentified as 's.d.' in its history (407 such pairs in Washington's archive of 2026-12-04).
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", ""]], { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "s.d.", "2026-05-01 10:00:00", 1]] });
    expect(await load(dir, "2026-12-02T10:00:00Z")).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await recordEvents()).toEqual([["h1", "occurrence", "2026-05-01 10:00:00"]]);
    expect(await load(dir, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0 });
    // And a flat export of the same record, which has no history, records nothing either.
    expect(await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", ""]], "2026-11-21 10:00:00"), "2026-12-04T10:00:00Z")).toMatchObject({ loaded: 0 });
  });

  test("of several rows that state the record, the newest by entry time keys the event, with its own entry time", async () => {
    // Symbiota recordIDs are UUIDs, so their order says nothing: the newest row's id sorts between the two older rows' ids.
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], {
      "occ-a": [tristella("a-old", "2025-12-31 10:00:00"), tristella("m-new", "2026-01-02 08:00:00"), tristella("z-old", "2026-01-01 09:00:00")],
    });
    await load(dir, "2026-12-02T10:00:00Z");
    expect(await recordEvents()).toEqual([
      ["a-old", "history", "2025-12-31 10:00:00"],
      ["z-old", "history", "2026-01-01 09:00:00"],
      ["m-new", "occurrence", "2026-01-02 08:00:00"],
    ]);
  });

  test("two identical rows entered at different times are two events: the older is a past identification", async () => {
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], { "occ-a": [tristella("id-old", "2025-12-31 10:00:00"), tristella("id-new", "2026-01-02 08:00:00")] });
    expect(await load(dir, "2026-12-02T10:00:00Z")).toMatchObject({ loaded: 2, fromRecord: 1 });
    expect(await recordEvents()).toEqual([["id-old", "history", "2025-12-31 10:00:00"], ["id-new", "occurrence", "2026-01-02 08:00:00"]]);
    expect(await load(dir, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0 });
    expect(await names(a)).toHaveLength(2);
  });

  test("A in January, B in February and a record that says A again keeps January as its own event", async () => {
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], {
      "occ-a": [tristella("id-jan", "2026-01-10 09:00:00"), ["id-feb", "Andrena sladeni", "Ellen Expert", "2026", "2026-02-10 09:00:00"]],
    });
    expect(await load(dir, "2026-12-02T10:00:00Z")).toMatchObject({ loaded: 3, fromRecord: 1 });
    expect((await names(a)).map((n) => n[0])).toEqual(["Osmia tristella", "Andrena sladeni", "Osmia tristella"]);
    const events = await recordEvents();
    expect(events[0]).toEqual(["id-jan", "history", "2026-01-10 09:00:00"]);
    expect(events[2]![1]).toBe("occurrence");
    expect(String(events[2]![0])).toMatch(/^occ:/);
    expect(await load(dir, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0 });
  });

  test("A, B, A in the history with the record saying A: the last A keys the record's event and the first stays its own", async () => {
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], {
      "occ-a": [tristella("id-a1", "2026-01-10 09:00:00"), ["id-b", "Andrena sladeni", "Ellen Expert", "2026", "2026-02-10 09:00:00"], tristella("id-a2", "2026-03-10 09:00:00")],
    });
    expect(await load(dir, "2026-12-02T10:00:00Z")).toMatchObject({ loaded: 3, fromRecord: 1 });
    expect(await recordEvents()).toEqual([
      ["id-a1", "history", "2026-01-10 09:00:00"],
      ["id-b", "history", "2026-02-10 09:00:00"],
      ["id-a2", "occurrence", "2026-03-10 09:00:00"],
    ]);
    expect(await load(dir, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0 });
  });

  test("Ecdysis's Pacific wall time is compared with instants as Pacific: 11:00 in November is after 18:00 UTC", async () => {
    await load(await flat([[A, "occ-a", "Osmia", "Ellen Expert", "2026"]], "2026-11-01 10:00:00"), "2026-11-10T18:00:00Z");
    const later = await archive(
      [[A, "occ-a", "Osmia tristella", "Bea Bee", "2026-11-10"]],
      { "occ-a": [["h2", "Osmia tristella", "Bea Bee", "2026-11-10", "2026-11-10 11:00:00"]] },
      "2026-11-10 11:00:00",
    );
    await load(later, "2026-11-11T10:00:00Z");
    expect(await rows(conn, `SELECT record_id, source FROM ecdysis_identification WHERE record_id = 'h2'`)).toEqual([["h2", "occurrence"]]);
  });
});

describe("Nomenclatural Adjustment", () => {
  const panurginus = (): Occ => [A, "occ-a", "Panurginus", "Nomenclatural Adjustment", "2026-01-05"];

  test("names no determiner, is marked, and stays in expert_identification", async () => {
    await load(await archive([[A, "occ-a", "Andrena", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Andrena", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }));
    await load(await flat([panurginus()], "2026-11-21 10:00:00"));
    expect(await rows(conn, `SELECT d.determiner_id, d.determiner_name, d.is_expert FROM determination d WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id`)).toEqual([
      [null, "Ellen Expert", true],
      [null, null, true],
    ]);
    expect(await rows(conn, `SELECT e.nomenclatural_adjustment FROM ecdysis_identification e JOIN determination d ON d.entity_id = e.determination_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id`)).toEqual([[false], [true]]);
    expect(await rows(conn, `SELECT an.scientific_name, ei.is_nomenclatural_adjustment FROM expert_identification ei JOIN animal an ON an.entity_id = ei.animal_id WHERE ei.specimen_id = ${a} ORDER BY ei.stretch`)).toEqual([
      ["Andrena", false],
      ["Panurginus", true],
    ]);
  });

  test("is not an identification in Your bees, and leaves identifiedBy empty in the archives' identification rows", async () => {
    await load(await archive([[A, "occ-a", "Andrena", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Andrena", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }), "2026-11-21T10:00:00Z");
    await load(await flat([panurginus()], "2026-11-22 10:00:00"), "2026-12-02T10:00:00Z");
    const db = createKysely(instance);
    const { batches, undated } = await identificationBatches(db, ada);
    // Ellen Expert's Andrena is news to Ada; the renaming is not.
    expect(batches.flatMap((x) => x.names.map((n) => n.scientific_name))).toEqual(["Andrena"]);
    expect(undated).toBe(0);
    const archiveRows = await identificationsOf(db, [a]);
    expect(archiveRows.map((r) => [r.scientific_name, r.determiner])).toEqual([["Andrena", "Ellen Expert"], ["Panurginus", null]]);
  });

  test("a record that changes between a blank determiner and the adjustment is a new event, and a replay is not", async () => {
    await load(await flat([[A, "occ-a", "Panurginus", "", "2026-01-05"]], "2026-11-20 10:00:00"));
    const adjusted = await flat([panurginus()], "2026-11-21 10:00:00");
    expect(await load(adjusted)).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await rows(conn, `SELECT e.nomenclatural_adjustment FROM ecdysis_identification e JOIN determination d ON d.entity_id = e.determination_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id`)).toEqual([[false], [true]]);
    expect(await load(adjusted)).toMatchObject({ loaded: 0, fromRecord: 0 });
    // And back to a blank determiner.
    const blank = await flat([[A, "occ-a", "Panurginus", "", "2026-01-05"]], "2026-11-22 10:00:00");
    expect(await load(blank)).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await rows(conn, `SELECT e.nomenclatural_adjustment FROM ecdysis_identification e JOIN determination d ON d.entity_id = e.determination_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id`)).toEqual([[false], [true], [false]]);
    expect(await load(blank)).toMatchObject({ loaded: 0, fromRecord: 0 });
  });

  test("a stretch of an adjustment and a later person's identification of the same name is dated from the person's", async () => {
    const dir = await archive([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"]], {
      "occ-a": [
        ["h1", "Andrena sladeni", "Nomenclatural Adjustment", "2026-01-05", "2026-01-05 10:00:00"],
        ["h2", "Andrena sladeni", "Ellen Expert", "2026", "2026-03-05 10:00:00"],
      ],
    });
    await load(dir, "2026-12-02T10:00:00Z");
    expect(await rows(conn, `SELECT CAST(identified_at AS VARCHAR), identified_at_is_bound, is_nomenclatural_adjustment FROM expert_identification WHERE specimen_id = ${a}`)).toEqual([
      // 10:00 Pacific on 5 March is 18:00 UTC.
      ["2026-03-05 18:00:00+00", false, false],
    ]);
  });

  test("a blank or unknown determiner is not marked", async () => {
    await load(await flat([[A, "occ-a", "Andrena sladeni", "unknown", "s.d."], [B, "occ-b", "Osmia", "", "s.d."]]));
    expect(await rows(conn, `SELECT coalesce(nomenclatural_adjustment, false) FROM ecdysis_identification`)).toEqual([[false], [false]]);
  });
});

describe("the migration's backfill", () => {
  test("adds the columns and backfills them together, in one transaction, on rows keyed the old way", async () => {
    const { readFileSync } = await import("node:fs");
    const { DuckDBInstance } = await import("@duckdb/node-api");
    // The two tables as a deployed store had them before this change.
    const old = await (await DuckDBInstance.create(":memory:")).connect();
    await old.run(`CREATE TABLE determination (entity_id INTEGER PRIMARY KEY, determiner_name TEXT, channel TEXT)`);
    await old.run(`CREATE TABLE ecdysis_identification (record_id TEXT PRIMARY KEY, determination_id INTEGER, occurrence_id TEXT, entered_at TIMESTAMP, loaded_at TIMESTAMPTZ DEFAULT now())`);
    await old.run(`INSERT INTO determination VALUES (1, 'Nomenclatural Adjustment', 'ecdysis_import'), (2, 'Ellen Expert', 'ecdysis_import'), (3, NULL, 'ecdysis_import'),
      (4, 'Nomenclatural Adjustment', 'worksheet_import'), (5, 'nomenclatural adjustment', 'legacy_import')`);
    await old.run(`INSERT INTO ecdysis_identification (record_id, determination_id) VALUES ('occ:occ-a:abc', 1), ('id-b', 2), ('occ:occ-c:def', 3)`);
    const sql = readFileSync(new URL("../migrations/0137-ecdysis-record-name-and-its-source.sql", import.meta.url), "utf8");
    // Everything up to the view, which needs the rest of the schema and is run by the migrate test.
    const statements = sql.slice(0, sql.indexOf("CREATE OR REPLACE VIEW")).split(/;\s*\n/).map((x) => x.replace(/^(--.*\n)+/gm, "").trim()).filter((x) => x !== "" && !x.startsWith("COMMENT ON TABLE expert"));
    await old.run("BEGIN TRANSACTION");
    for (const st of statements) await old.run(st);
    await old.run("COMMIT");
    const got = (q: string) => old.runAndReadAll(q).then((r) => r.getRows().map((x) => x.map((v) => (typeof v === "bigint" ? Number(v) : v))));
    expect(await got(`SELECT record_id, source, nomenclatural_adjustment FROM ecdysis_identification ORDER BY record_id`)).toEqual([
      ["id-b", "history", false],
      ["occ:occ-a:abc", "occurrence", true],
      ["occ:occ-c:def", "occurrence", false],
    ]);
    // Only the Ecdysis events the migration flagged lose the name; a worksheet's or the legacy import's keeps it.
    expect(await got(`SELECT entity_id, determiner_name FROM determination ORDER BY 1`)).toEqual([
      [1, null], [2, "Ellen Expert"], [3, null], [4, "Nomenclatural Adjustment"], [5, "nomenclatural adjustment"],
    ]);
  });
});

describe("a confirmation, a qualifier and inherited sex", () => {
  test("the record naming the same taxon by another determiner is a new event, keyed by the history row that states it", async () => {
    await load(await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026-05-01"]], { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026-05-01", "2026-05-01 10:00:00"]] }), "2026-11-25T10:00:00Z");
    // Bea Bee confirms the name on 28 November; the record now says her.
    const later = await archive(
      [[A, "occ-a", "Osmia tristella", "Bea Bee", "2026-11-28"]],
      { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026-05-01", "2026-05-01 10:00:00"], ["h2", "Osmia tristella", "Bea Bee", "2026-11-28", "2026-11-28 09:30:00"]] },
      "2026-11-28 09:30:00",
    );
    expect(await load(later, "2026-12-02T10:00:00Z")).toMatchObject({ fromRecord: 1, loaded: 1 });
    expect(await rows(conn, `SELECT record_id, CAST(entered_at AS VARCHAR) FROM ecdysis_identification WHERE source = 'occurrence' ORDER BY 1`)).toEqual([
      ["h1", "2026-05-01 10:00:00"],
      ["h2", "2026-11-28 09:30:00"],
    ]);
    expect(await load(later, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0 });
  });

  test("a confirmation whose history row is older than the event it follows is recorded under the record's own key, once", async () => {
    // A, then B, then A again by the same person: the history row for A is the first event's.
    const hist = (rec: string): Record<string, HistoryRow[]> => ({ "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026-05-01", "2026-05-01 10:00:00"], ...(rec === "B" ? [["h2", "Andrena sladeni", "Ellen Expert", "2026-06-01", "2026-06-01 10:00:00"] as HistoryRow] : [])] });
    await load(await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026-05-01"]], hist("A")), "2026-11-20T10:00:00Z");
    await load(await archive([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026-06-01"]], hist("B")), "2026-11-21T10:00:00Z");
    const third = await load(await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026-05-01"]], hist("B")), "2026-11-22T10:00:00Z");
    expect(third).toMatchObject({ fromRecord: 1, loaded: 1 });
    expect((await names(a)).map((n) => n[0])).toEqual(["Osmia tristella", "Andrena sladeni", "Osmia tristella"]);
    // The third event keeps no entry time older than the second event's.
    expect(await rows(conn, `SELECT count(*) FROM ecdysis_identification WHERE entered_at < TIMESTAMP '2026-06-01 10:00:00'`)).toEqual([[1n]]);
    expect(await load(await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026-05-01"]], hist("B")), "2026-11-23T10:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0 });
  });

  test("sex and caste carry over only a finer or coarser name of an export with no such column, never across genera", async () => {
    const noColumns = async (name: string, modified: string) => {
      const dir = await mkdtemp(join(tmpdir(), "ecdysis-record-nosex-"));
      await writeFile(join(dir, "export.csv"), `id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n100,${A},occ-a,${name},Ellen Expert,2026,,,${modified}\n`);
      return join(dir, "export.csv");
    };
    await load(await noColumns("Osmia", "2026-11-20 10:00:00"));
    await conn.run(`UPDATE determination SET sex = 'female'`);
    await load(await noColumns("Osmia tristella", "2026-11-21 10:00:00"));
    await load(await noColumns("Bombus vosnesenskii", "2026-11-22 10:00:00"));
    expect(await rows(conn, `SELECT an.scientific_name, d.sex FROM determination d JOIN animal an ON an.entity_id = d.animal_id ORDER BY d.recorded_at`)).toEqual([
      ["Osmia", "female"],
      ["Osmia tristella", "female"],
      ["Bombus vosnesenskii", null],
    ]);
    // An export that has the column and states none gives none.
    await load(await flat([[A, "occ-a", "Osmia lignaria", "Ellen Expert", "2026"]], "2026-11-23 10:00:00"));
    expect((await rows(conn, `SELECT d.sex FROM determination d ORDER BY d.recorded_at DESC LIMIT 1`))[0]![0]).toBeNull();
  });

  test("a finer name of the same genus from an export whose sex column is present but empty keeps no sex", async () => {
    await load(await flat([[A, "occ-a", "Osmia", "Ellen Expert", "2026", "", "female"]], "2026-11-20 10:00:00"));
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-21 10:00:00"));
    expect(await rows(conn, `SELECT an.scientific_name, d.sex FROM determination d JOIN animal an ON an.entity_id = d.animal_id WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id`)).toEqual([
      ["Osmia", "female"],
      ["Osmia tristella", null],
    ]);
  });
});

describe("a qualifier or remarks change", () => {
  const tristella = (qualifier = "", remarks = ""): Occ => [A, "occ-a", "Osmia tristella", "Ellen Expert", "2026-05-01", qualifier, "", "", "", remarks];
  /** Specimen A's Ecdysis events in order: qualifier and notes. */
  const said = () => rows(conn, `SELECT qualifier, notes FROM determination WHERE specimen_id = ${a} AND channel = 'ecdysis_import' ORDER BY recorded_at, entity_id`);

  test("a qualifier added is a new event, and a reload records nothing", async () => {
    await load(await flat([tristella()], "2026-11-20 10:00:00"));
    const cf = await flat([tristella("cf. tristella")], "2026-11-21 10:00:00");
    expect(await load(cf)).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await said()).toEqual([[null, null], ["cf.", null]]);
    expect(await load(cf)).toMatchObject({ loaded: 0, fromRecord: 0 });
  });

  test("a qualifier dropped is a new event", async () => {
    await load(await flat([tristella("cf. tristella")], "2026-11-20 10:00:00"));
    expect(await load(await flat([tristella()], "2026-11-21 10:00:00"))).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await said()).toEqual([["cf.", null], [null, null]]);
  });

  test("cf. to aff. and back is three events", async () => {
    await load(await flat([tristella("cf. tristella")], "2026-11-20 10:00:00"));
    await load(await flat([tristella("aff. tristella")], "2026-11-21 10:00:00"));
    const back = await flat([tristella("cf. tristella")], "2026-11-22 10:00:00");
    expect(await load(back)).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await said()).toEqual([["cf.", null], ["aff.", null], ["cf.", null]]);
    expect(await load(back)).toMatchObject({ loaded: 0 });
  });

  test("qualifier text the loader keeps in the notes is compared too: c.f. dropped is a new event", async () => {
    await load(await flat([tristella("c.f. tristella")], "2026-11-20 10:00:00"));
    const dropped = await flat([tristella()], "2026-11-21 10:00:00");
    expect(await load(dropped)).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await said()).toEqual([[null, "c.f. tristella"], [null, null]]);
    expect(await load(dropped)).toMatchObject({ loaded: 0 });
  });

  test("remarks alone are a new event", async () => {
    await load(await flat([tristella()], "2026-11-20 10:00:00"));
    const remarked = await flat([tristella("", "light hairs on T4")], "2026-11-21 10:00:00");
    expect(await load(remarked)).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await said()).toEqual([[null, null], [null, "light hairs on T4"]]);
    expect(await load(remarked)).toMatchObject({ loaded: 0 });
  });

  test("a history row that states the new qualifier keys the event, with its entry time", async () => {
    const h1: HistoryRow = ["h1", "Osmia tristella", "Ellen Expert", "2026-05-01", "2026-05-01 10:00:00"];
    await load(await archive([tristella()], { "occ-a": [h1] }), "2026-11-25T10:00:00Z");
    const later = await archive(
      [tristella("cf. tristella")],
      { "occ-a": [h1, ["h2", "Osmia tristella", "Ellen Expert", "2026-05-01", "2026-11-28 09:30:00", 1, "cf. tristella"]] },
      "2026-11-28 09:30:00",
    );
    expect(await load(later, "2026-12-02T10:00:00Z")).toMatchObject({ loaded: 1, fromRecord: 1 });
    expect(await rows(conn, `SELECT e.record_id, e.source, CAST(e.entered_at AS VARCHAR), d.qualifier FROM ecdysis_identification e JOIN determination d ON d.entity_id = e.determination_id ORDER BY d.recorded_at`)).toEqual([
      ["h1", "occurrence", "2026-05-01 10:00:00", null],
      ["h2", "occurrence", "2026-11-28 09:30:00", "cf."],
    ]);
    expect(await load(later, "2026-12-03T10:00:00Z")).toMatchObject({ loaded: 0 });
  });

  test("an export with no sex column keeps the sex of the event a qualifier change follows", async () => {
    const noSex = async (qualifier: string, modified: string) => {
      const dir = await mkdtemp(join(tmpdir(), "ecdysis-record-qualifier-"));
      await writeFile(join(dir, "export.csv"), `id,catalogNumber,recordID,scientificName,identifiedBy,dateIdentified,identificationQualifier,identificationRemarks,modified\n100,${A},occ-a,Osmia tristella,Ellen Expert,2026,${qualifier},,${modified}\n`);
      return join(dir, "export.csv");
    };
    await load(await noSex("", "2026-11-20 10:00:00"));
    await conn.run(`UPDATE determination SET sex = 'female'`);
    expect(await load(await noSex("cf. tristella", "2026-11-21 10:00:00"))).toMatchObject({ fromRecord: 1 });
    expect(await rows(conn, `SELECT qualifier, sex FROM determination ORDER BY recorded_at`)).toEqual([[null, "female"], ["cf.", "female"]]);
  });

  test("a newer expert determination made in Beeline keeps winning over a qualifier change", async () => {
    await load(await flat([tristella()], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_id, recorded_at)
       SELECT ${a}, entity_id, false, 'in_app', 'Osmia lignaria', ${ada}, TIMESTAMPTZ '2026-11-21 00:00:00Z' FROM animal WHERE scientific_name = 'Osmia lignaria'`,
    );
    await markEveryName(conn, ada);
    expect(await load(await flat([tristella("cf. tristella")], "2026-11-21 10:00:00"), "2026-11-22T10:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0 });
    expect(await shown(a)).toBe("Osmia lignaria");
    // The determination in Beeline is not said to be an expert's, but its determiner is marked, so it counts, the guard holds
    // and it is the determination of record, not Ecdysis's name.
    expect(await rows(conn, `SELECT channel, counts_as_expert, source_said_expert FROM determination_of_record WHERE specimen_id = ${a}`)).toEqual([["in_app", true, false]]);
  });
});

describe("a record never displaces a later expert determination made outside Ecdysis", () => {
  const tristella: Occ = [A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"];
  const sladeni: Occ = [A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"];
  /** An expert determination made in Beeline, at the given instant: Osmia lignaria by Ada. */
  const inBeeline = (at: string) =>
    conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_id, recorded_at)
       SELECT ${a}, entity_id, false, 'in_app', 'Osmia lignaria', ${ada}, TIMESTAMPTZ '${at}' FROM animal WHERE scientific_name = 'Osmia lignaria'`,
    ).then(() => markEveryName(conn, ada));
  const ofRecord = () => rows(conn, `SELECT r.channel, an.scientific_name FROM determination_of_record r JOIN animal an ON an.entity_id = r.animal_id WHERE r.specimen_id = ${a}`);
  const fates = () => rows(conn, `SELECT record_id, fate FROM ecd_fate ORDER BY record_id`);

  test("a flat export's new name is held, counted, and held again next load", async () => {
    await load(await flat([tristella], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    await inBeeline("2026-11-21 00:00:00Z");
    const changed = await flat([sladeni], "2026-11-22 10:00:00");
    const written = () => rows(conn, `SELECT (SELECT count(*) FROM determination), (SELECT count(*) FROM ecdysis_identification)`);
    const before = await written();
    const why = "an expert determination made in Beeline or on a worksheet";
    expect(await load(changed, "2026-11-22T20:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0, held: 1, heldSample: [{ catalogNumber: A, why }] });
    expect(await ofRecord()).toEqual([["in_app", "Osmia lignaria"]]);
    // Night after night: nothing written, the same one held.
    expect(await load(changed, "2026-11-23T20:00:00Z")).toMatchObject({ loaded: 0, held: 1, heldSample: [{ catalogNumber: A, why }] });
    expect(await written()).toEqual(before);
    expect(await ofRecord()).toEqual([["in_app", "Osmia lignaria"]]);
  });

  test("an expert sheet row by a person staff have not marked does not hold a changed Ecdysis name (beeline-jwjf)", async () => {
    await load(await flat([tristella], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    // The sheet called it expert, and Ada is a known person, but no mark covers her: it does not count.
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_id, recorded_at)
       SELECT ${a}, entity_id, true, 'worksheet_import', 'Osmia lignaria', ${ada}, TIMESTAMPTZ '2026-11-21 00:00:00Z' FROM animal WHERE scientific_name = 'Osmia lignaria'`,
    );
    const changed = await flat([sladeni], "2026-11-22 10:00:00");
    expect(await load(changed, "2026-11-22T20:00:00Z")).toMatchObject({ held: 0, fromRecord: 1 });
    expect(await ofRecord()).toEqual([["ecdysis_import", "Andrena sladeni"]]);
    // Marked, the same kind of row holds the next change.
    await markEveryName(conn, ada);
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_id, recorded_at)
       SELECT ${a}, entity_id, true, 'worksheet_import', 'Osmia lignaria', ${ada}, TIMESTAMPTZ '2026-11-23 00:00:00Z' FROM animal WHERE scientific_name = 'Osmia lignaria'`,
    );
    expect(await load(await flat([tristella], "2026-11-24 10:00:00"), "2026-11-24T20:00:00Z")).toMatchObject({ held: 1 });
  });

  test("a held specimen follows Ecdysis again once staff record Ecdysis's name in Beeline", async () => {
    await load(await flat([tristella], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    await inBeeline("2026-11-21 00:00:00Z");
    const changed = await flat([sladeni], "2026-11-22 10:00:00");
    expect(await load(changed, "2026-11-22T20:00:00Z")).toMatchObject({ held: 1 });
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_id, recorded_at)
       SELECT ${a}, entity_id, false, 'in_app', 'Andrena sladeni', ${ada}, TIMESTAMPTZ '2026-11-23 00:00:00Z' FROM animal WHERE scientific_name = 'Andrena sladeni'`,
    );
    await markEveryName(conn, ada);
    expect(await load(changed, "2026-11-23T20:00:00Z")).toMatchObject({ held: 0, fromRecord: 1 });
    expect(await ofRecord()).toEqual([["ecdysis_import", "Andrena sladeni"]]);
    // And a later change in Ecdysis is followed.
    expect(await load(await flat([tristella], "2026-11-24 10:00:00"), "2026-11-24T20:00:00Z")).toMatchObject({ held: 0, fromRecord: 1 });
    expect(await ofRecord()).toEqual([["ecdysis_import", "Osmia tristella"]]);
  });

  test("an archive's new name is held, and the history row that states it, entered after, is held like it", async () => {
    await load(await archive([tristella], { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }), "2026-11-20T20:00:00Z");
    await inBeeline("2026-11-21 00:00:00Z");
    const changed = await archive([sladeni], {
      "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-05-01 10:00:00"], ["h2", "Andrena sladeni", "Ellen Expert", "2026", "2026-11-21 12:00:00", 1]],
    }, "2026-11-21 12:00:00");
    expect(await load(changed, "2026-11-22T20:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0, held: 2 });
    expect(await fates()).toEqual([["h1", "already"], ["h2", "held"]]);
    expect(await ofRecord()).toEqual([["in_app", "Osmia lignaria"]]);
  });

  test("a history row that states a held record but was entered before the expert's is a past identification", async () => {
    await load(await archive([tristella], { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }), "2026-11-20T20:00:00Z");
    await inBeeline("2026-11-21 00:00:00Z");
    const changed = await archive([sladeni], {
      "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-05-01 10:00:00"], ["h2", "Andrena sladeni", "Ellen Expert", "2026", "2026-06-01 10:00:00", 1]],
    }, "2026-11-21 12:00:00");
    expect(await load(changed, "2026-11-22T20:00:00Z")).toMatchObject({ loaded: 1, fromRecord: 0, held: 1 });
    expect(await fates()).toEqual([["h1", "already"], ["h2", "insert"]]);
    expect(await ofRecord()).toEqual([["in_app", "Osmia lignaria"]]);
  });

  test("a past identification added in Ecdysis does not let the unchanged record be recorded again over the expert", async () => {
    await load(await archive([tristella], { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }), "2026-11-20T20:00:00Z");
    // h-b was entered at 21:00 Pacific on 20 November, which as a past identification lands between the record's event and the expert's.
    await inBeeline("2026-11-21 00:00:00Z");
    const added = await archive([tristella], {
      "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-05-01 10:00:00"], ["h-b", "Bombus vosnesenskii", "Bea Bee", "2026", "2026-11-20 21:00:00"]],
    }, "2026-11-20 21:00:00");
    expect(await load(added, "2026-11-22T20:00:00Z")).toMatchObject({ loaded: 1, fromRecord: 0, held: 1 });
    expect(await ofRecord()).toEqual([["in_app", "Osmia lignaria"]]);
  });

  test("a record filed under its family that reaches its own node, with an unseen history row, leaves the expert's determination of record", async () => {
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Vespidae')`);
    const eumeninae: Occ = [A, "occ-a", "Eumeninae", "Ellen Expert", "2026", "", "", "", "Vespidae"];
    await load(await flat([eumeninae], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name, recorded_at)
       SELECT ${a}, entity_id, true, 'worksheet_import', 'Vespidae', 'Sheet Expert', TIMESTAMPTZ '2026-11-21 00:00:00Z' FROM animal WHERE scientific_name = 'Vespidae'`,
    );
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'subfamily', 'Eumeninae', entity_id FROM animal WHERE scientific_name = 'Vespidae'`);
    // The next archive names Eumeninae by another expert on another date, beside a history row nobody had seen, entered after the sheet.
    const next = await archive([[A, "occ-a", "Eumeninae", "Bea Bee", "2026-11-25", "", "", "", "Vespidae"]], {
      "occ-a": [["h-b", "Vespidae", "Bea Bee", "2026-11-22", "2026-11-22 09:00:00"]],
    }, "2026-11-22 09:00:00");
    await load(next, "2026-11-26T20:00:00Z");
    expect(await ofRecord()).toEqual([["worksheet_import", "Vespidae"]]);
    expect(await rows(conn, `SELECT determiner_name FROM determination_of_record WHERE specimen_id = ${a}`)).toEqual([["Sheet Expert"]]);
  });

  test("the filing report counts only rows that wrote an event: a held row filed under its genus is not counted", async () => {
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Vespidae')`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Euodynerus', entity_id FROM animal WHERE scientific_name = 'Vespidae'`);
    await load(await archive([tristella], { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-05-01 10:00:00"]] }), "2026-11-20T20:00:00Z");
    await inBeeline("2026-11-21 00:00:00Z");
    const next = await archive([tristella], {
      "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-05-01 10:00:00"], ["h-e", "Euodynerus foraminatus", "Bea Bee", "2026", "2026-11-21 12:00:00"]],
    }, "2026-11-21 12:00:00");
    expect(await load(next, "2026-11-22T20:00:00Z")).toMatchObject({ loaded: 0, held: 1, filedUnder: [] });
    expect(await fates()).toEqual([["h-e", "held"], ["h1", "already"]]);
  });

  test("a first Ecdysis record on a specimen an expert named in Beeline is held", async () => {
    await inBeeline("2026-11-21 00:00:00Z");
    const first = await flat([tristella], "2026-11-22 10:00:00");
    const why = "an expert determination made in Beeline or on a worksheet";
    expect(await load(first, "2026-11-22T20:00:00Z")).toMatchObject({ loaded: 0, held: 1, heldSample: [{ catalogNumber: A, why }] });
    expect(await rows(conn, `SELECT count(*) FROM ecdysis_identification`)).toEqual([[0n]]);
    expect(await load(first, "2026-11-23T20:00:00Z")).toMatchObject({ loaded: 0, held: 1 });
    expect(await rows(conn, `SELECT count(*) FROM ecdysis_identification`)).toEqual([[0n]]);
    expect(await ofRecord()).toEqual([["in_app", "Osmia lignaria"]]);
  });

  test("an emptied record's unseen history row whose entry time does not parse is held, not recorded a second before the load", async () => {
    const dir = await archive([[A, "occ-a", "", "Ellen Expert", "2026"]], { "occ-a": [["h-x", "Osmia tristella", "Ellen Expert", "2026", "not a time"]] });
    expect(await load(dir, "2026-11-22T20:00:00Z")).toMatchObject({ loaded: 0, held: 1 });
    expect(await fates()).toEqual([["h-x", "held"]]);
    expect(await load(dir, "2026-11-23T20:00:00Z")).toMatchObject({
      loaded: 0, held: 1, heldSample: [{ catalogNumber: A, why: "a past identification with no entry time on a record that names nothing" }],
    });
    expect(await rows(conn, `SELECT count(*) FROM ecdysis_identification WHERE record_id = 'h-x'`)).toEqual([[0n]]);
    expect(await ofRecord()).toEqual([]);
  });

  test("old Beeline's copy recorded after the newest Ecdysis event does not hold the record", async () => {
    await load(await flat([tristella], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, recorded_at)
       SELECT ${a}, entity_id, true, 'legacy_import', TIMESTAMPTZ '2026-11-21 00:00:00Z' FROM animal WHERE scientific_name = 'Osmia tristella'`,
    );
    expect(await load(await flat([sladeni], "2026-11-22 10:00:00"), "2026-11-22T20:00:00Z")).toMatchObject({ fromRecord: 1, held: 0 });
    expect(await ofRecord()).toEqual([["ecdysis_import", "Andrena sladeni"]]);
  });
});

describe("each history row's fate", () => {
  /** Vespidae in the tree, and the record of specimen A naming Eumeninae, which only its family places. */
  const vespidae = () => conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Vespidae')`);
  const eumeninaeArrives = () =>
    conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'subfamily', 'Eumeninae', entity_id FROM animal WHERE scientific_name = 'Vespidae'`);
  const eumeninae = (sex = ""): Occ => [A, "occ-a", "Eumeninae", "Ellen Expert", "2026", "", sex, "", "Vespidae"];
  const fates = () => rows(conn, `SELECT record_id, fate FROM ecd_fate ORDER BY record_id`);
  /** Specimen A's Ecdysis provenance in event order: key (an occ: key shortened to its prefix), source, name, entry time, and how many keys share the event. */
  const provenance = () =>
    rows(
      conn,
      `SELECT CASE WHEN e.record_id LIKE 'occ:%' THEN 'occ:' ELSE e.record_id END, e.source, an.scientific_name, CAST(e.entered_at AS VARCHAR),
              (SELECT count(*) FROM ecdysis_identification x WHERE x.determination_id = d.entity_id)
       FROM ecdysis_identification e JOIN determination d ON d.entity_id = e.determination_id JOIN animal an ON an.entity_id = d.animal_id
       WHERE d.specimen_id = ${a} ORDER BY d.recorded_at, d.entity_id, e.record_id`,
    );

  test("every history row of a load gets exactly one fate, decided in one table", async () => {
    const c = Number(((await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) SELECT sample_id, 3, '2303968' FROM specimen WHERE entity_id = ${a} RETURNING entity_id`)) as [[number]])[0][0]);
    const C = "WSDA_2303968";
    const occs: Occ[] = [
      [A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"],
      [B, "occ-b", "Andrena sladeni", "Ellen Expert", "2026"],
      [C, "occ-c", "Bombus vosnesenskii", "Ellen Expert", "2026"],
    ];
    // First: A's history row keys its record's event; C has no history yet, so its record's event has the occurrence's own key.
    await load(await archive([occs[0]!, occs[2]!], { "occ-a": [["h-a1", "Osmia tristella", "Ellen Expert", "2026", "2026-01-10 09:00:00"]] }), "2026-11-20T20:00:00Z");
    const second = await archive(
      occs,
      {
        "occ-a": [
          ["h-a0", "undetermined", "Ellen Expert", "2026", "2026-01-01 09:00:00"],
          ["h-a1", "Osmia tristella", "Ellen Expert", "2026", "2026-01-10 09:00:00"],
          // A re-entry of the same identification: the record agreed already, so it points at the record's event.
          ["h-a2", "Osmia tristella", "Ellen Expert", "2026", "2026-03-10 09:00:00", 1],
        ],
        "occ-b": [
          ["h-b3", "Nomada", "Ellen Expert", "2026", "2026-01-05 09:00:00"],
          ["h-b1", "Osmia lignaria", "Ellen Expert", "2026", "2026-02-10 09:00:00"],
          ["h-b2", "Andrena sladeni", "Ellen Expert", "2026", "2026-03-10 09:00:00", 1],
        ],
        "occ-c": [["h-c1", "Bombus vosnesenskii", "Ellen Expert", "2026", "2026-02-10 09:00:00", 1]],
      },
      "2026-11-21 10:00:00",
    );
    await load(second, "2026-11-22T10:00:00Z");
    expect(await rows(conn, `SELECT (SELECT count(*) FROM ecd_candidate WHERE kind = 'history'), count(*), count(DISTINCT record_id) FROM ecd_fate`)).toEqual([[7n, 7n, 7n]]);
    expect(await fates()).toEqual([
      ["h-a0", "placeholder"],
      ["h-a1", "already"],
      ["h-a2", "link"],
      ["h-b1", "insert"],
      ["h-b2", "key_record"],
      ["h-b3", "unresolved"],
      ["h-c1", "adopt"],
    ]);
    // C's record event, made under the occurrence's key, now carries the history row too.
    expect(await rows(conn, `SELECT count(DISTINCT e.determination_id), count(*) FROM ecdysis_identification e JOIN determination d ON d.entity_id = e.determination_id WHERE d.specimen_id = ${c}`)).toEqual([[1n, 2n]]);
    await load(second, "2026-11-23T10:00:00Z");
    expect(await fates()).toEqual([
      ["h-a0", "placeholder"],
      ["h-a1", "already"],
      ["h-a2", "already"],
      ["h-b1", "already"],
      ["h-b2", "already"],
      ["h-b3", "unresolved"],
      ["h-c1", "already"],
    ]);
  });

  test("adoption needs the same adjustment status: a person's blank determiner is not Symbiota's renaming", async () => {
    await load(await flat([[A, "occ-a", "Panurginus", "", "2026-01-05"]], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    const [[flatEvent]] = (await rows(conn, `SELECT entity_id FROM determination WHERE specimen_id = ${a}`)) as [[number]];
    const adjusted = await archive([[A, "occ-a", "Panurginus", "Nomenclatural Adjustment", "2026-01-05"]], {
      "occ-a": [["h1", "Panurginus", "Nomenclatural Adjustment", "2026-01-05", "2026-11-21 09:00:00", 1]],
    }, "2026-11-21 09:00:00");
    expect(await load(adjusted, "2026-11-22T10:00:00Z")).toMatchObject({ fromRecord: 1, loaded: 1 });
    expect(await rows(conn, `SELECT record_id LIKE 'occ:%', nomenclatural_adjustment, determination_id = ${flatEvent} FROM ecdysis_identification ORDER BY record_id`)).toEqual([
      [false, true, false],
      [true, false, true],
    ]);
  });

  test("a history row adopts only an event recorded from its own occurrence", async () => {
    // A flat export of another occurrence, occ-x, on the same specimen.
    await load(await flat([[A, "occ-x", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    const dir = await archive([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"]], {
      "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-01-10 09:00:00"], ["h2", "Andrena sladeni", "Ellen Expert", "2026", "2026-02-10 09:00:00", 1]],
    }, "2026-11-21 10:00:00");
    await load(dir, "2026-11-22T10:00:00Z");
    // h2 states the record but is older than the event it follows, so it is linked to the record's new event.
    expect(await fates()).toEqual([["h1", "insert"], ["h2", "link"]]);
  });

  test("a history row adopts only an event of the same identification date", async () => {
    await load(await flat([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026-06-01"]], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    const dir = await archive([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026-06-01"]], {
      "occ-a": [["h-may", "Andrena sladeni", "Ellen Expert", "2026-05-01", "2026-05-01 09:00:00"]],
    }, "2026-11-21 10:00:00");
    await load(dir, "2026-11-22T10:00:00Z");
    expect(await fates()).toEqual([["h-may", "insert"]]);
    expect(await rows(conn, `SELECT CAST(d.determined_on AS VARCHAR) FROM determination d WHERE d.specimen_id = ${a} ORDER BY d.recorded_at`)).toEqual([["2026-05-01"], ["2026-06-01"]]);
  });

  test("a history row adopts only an event whose date as written is its own: s.d. and blank alike", async () => {
    // Neither 'May 2025' nor 'June 2025' parses, so only the text tells them apart.
    await load(await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "May 2025"]], { "occ-a": [["h-may", "Osmia tristella", "Ellen Expert", "May 2025", "2026-05-01 09:00:00"]] }), "2026-11-20T20:00:00Z");
    await conn.run(`DELETE FROM ecdysis_identification WHERE record_id = 'h-may'`);
    await conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id, source, date_identified) SELECT 'occ:occ-a:x', entity_id, 'occ-a', 'occurrence', 'May 2025' FROM determination WHERE specimen_id = ${a}`);
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "May 2025"]], {
      "occ-a": [["h-june", "Osmia tristella", "Ellen Expert", "June 2025", "2026-06-01 09:00:00"]],
    }, "2026-11-21 10:00:00");
    await load(dir, "2026-11-22T10:00:00Z");
    expect(await fates()).toEqual([["h-june", "insert"]]);
  });

  test("a history row adopts only an event with the same notes, though its name has one node", async () => {
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026", "", "", "", "", "worn"]], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026", "", "", "", "", "worn"]], {
      "occ-a": [["h-plain", "Osmia tristella", "Ellen Expert", "2026", "2026-01-10 09:00:00"]],
    }, "2026-11-21 10:00:00");
    await load(dir, "2026-11-22T10:00:00Z");
    expect(await fates()).toEqual([["h-plain", "insert"]]);
  });

  test("a history row does not adopt an event that a later Ecdysis event has followed", async () => {
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    await load(await flat([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"]], "2026-11-21 10:00:00"), "2026-11-21T20:00:00Z");
    const dir = await archive([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"]], {
      "occ-a": [["h-a", "Osmia tristella", "Ellen Expert", "2026", "2026-01-10 09:00:00"]],
    }, "2026-11-22 10:00:00");
    await load(dir, "2026-11-23T10:00:00Z");
    expect(await fates()).toEqual([["h-a", "insert"]]);
  });

  test("at most one history row adopts an event: the newest, and an earlier entry of it is a past identification", async () => {
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    const [[flatEvent]] = (await rows(conn, `SELECT entity_id FROM determination WHERE specimen_id = ${a}`)) as [[number]];
    const dir = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], {
      "occ-a": [
        ["h-jan", "Osmia tristella", "Ellen Expert", "2026", "2026-01-10 09:00:00"],
        ["h-feb", "Andrena sladeni", "Ellen Expert", "2026", "2026-02-10 09:00:00"],
        ["h-mar", "Osmia tristella", "Ellen Expert", "2026", "2026-03-10 09:00:00", 1],
      ],
    }, "2026-11-21 10:00:00");
    expect(await load(dir, "2026-11-22T10:00:00Z")).toMatchObject({ loaded: 2, fromRecord: 0 });
    expect(await fates()).toEqual([["h-feb", "insert"], ["h-jan", "insert"], ["h-mar", "adopt"]]);
    expect(await provenance()).toEqual([
      ["h-jan", "history", "Osmia tristella", "2026-01-10 09:00:00", 1n],
      ["h-feb", "history", "Andrena sladeni", "2026-02-10 09:00:00", 1n],
      // The flat export's event, under its occurrence key, now carries h-mar too.
      ["h-mar", "history", "Osmia tristella", "2026-03-10 09:00:00", 2n],
      ["occ:", "occurrence", "Osmia tristella", null, 2n],
    ]);
    expect(await rows(conn, `SELECT determination_id FROM ecdysis_identification WHERE record_id = 'h-mar'`)).toEqual([[flatEvent]]);
    expect(await shown(a)).toBe("Osmia tristella");
    expect(await load(dir, "2026-11-23T10:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0 });
  });

  test("an earlier row the tree cannot name is not linked to the record's event, and is recorded once the tree can", async () => {
    await vespidae();
    // Only the record is placed by the occurrence's family: both rows state it, the newer keys its event, the older waits for its name.
    const dir = await archive([eumeninae()], {
      "occ-a": [
        ["h-old", "Eumeninae", "Ellen Expert", "2026", "2026-01-10 09:00:00"],
        ["h-new", "Eumeninae", "Ellen Expert", "2026", "2026-03-10 09:00:00", 1],
      ],
    });
    await load(dir, "2026-11-21T10:00:00Z");
    expect(await fates()).toEqual([["h-new", "key_record"], ["h-old", "unresolved"]]);
    expect(await rows(conn, `SELECT record_id FROM ecdysis_identification ORDER BY record_id`)).toEqual([["h-new"]]);
    await eumeninaeArrives();
    expect(await load(dir, "2026-11-22T10:00:00Z")).toMatchObject({ loaded: 2, fromRecord: 1 });
    // h-new is already recorded and is still the newest row that states the
    // record, so h-old is an earlier entry: its own past identification, not
    // a link to the record's new event.
    expect(await fates()).toEqual([["h-new", "already"], ["h-old", "insert"]]);
    expect(await provenance()).toEqual([
      ["h-old", "history", "Eumeninae", "2026-01-10 09:00:00", 1n],
      ["h-new", "occurrence", "Vespidae", "2026-03-10 09:00:00", 1n],
      // The record now resolves to its own node: a new event, keeping h-new's entry time.
      ["occ:", "occurrence", "Eumeninae", "2026-03-10 09:00:00", 1n],
    ]);
    expect(await load(dir, "2026-11-23T10:00:00Z")).toMatchObject({ loaded: 0, fromRecord: 0 });
  });

  test("the unresolved names reported are the rows whose fate is unresolved, and a record no such row names", async () => {
    await vespidae();
    // h-old states the record, which only the occurrence's family places, so h-old waits; B's record and history both name Nomada, which the tree lacks.
    const result = await load(
      await archive([eumeninae(), [B, "occ-b", "Nomada", "Ellen Expert", "2026"]], {
        "occ-a": [
          ["h-old", "Eumeninae", "Ellen Expert", "2026", "2026-01-10 09:00:00"],
          ["h-new", "Eumeninae", "Ellen Expert", "2026", "2026-03-10 09:00:00", 1],
        ],
        "occ-b": [["h-b1", "Nomada", "Ellen Expert", "2026", "2026-02-10 09:00:00", 1]],
      }),
      "2026-11-21T10:00:00Z",
    );
    expect(await fates()).toEqual([["h-b1", "unresolved"], ["h-new", "key_record"], ["h-old", "unresolved"]]);
    // Each unresolved history row once, and B's record not again, since h-b1 names it.
    expect(result.unresolvedNames).toEqual([{ name: "Eumeninae", rows: 1 }, { name: "Nomada", rows: 1 }]);
  });

  test("an already recorded row that is the newest to state the record leaves an older one a past identification", async () => {
    const tristella = (id: string, entered: string): HistoryRow => [id, "Osmia tristella", "Ellen Expert", "2026", entered];
    const record: Occ = [A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"];
    await load(await archive([record], { "occ-a": [tristella("h-new", "2026-03-10 09:00:00")] }), "2026-11-21T10:00:00Z");
    // An earlier entry of the same identification appears in a later archive.
    const later = await archive([record], { "occ-a": [tristella("h-old", "2026-01-10 09:00:00"), tristella("h-new", "2026-03-10 09:00:00")] }, "2026-11-21 10:00:00");
    expect(await load(later, "2026-11-22T10:00:00Z")).toMatchObject({ loaded: 1, fromRecord: 0 });
    expect(await fates()).toEqual([["h-new", "already"], ["h-old", "insert"]]);
    expect(await provenance()).toEqual([
      ["h-old", "history", "Osmia tristella", "2026-01-10 09:00:00", 1n],
      ["h-new", "occurrence", "Osmia tristella", "2026-03-10 09:00:00", 1n],
    ]);
    expect(await load(later, "2026-11-23T10:00:00Z")).toMatchObject({ loaded: 0 });
  });

  test("where the record is blocked, the row that states it is a past identification, and the superseded event gains no sex", async () => {
    await vespidae();
    await load(await flat([eumeninae()], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    // A later expert determination made outside Ecdysis is the determination of record.
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name, recorded_at)
       SELECT ${a}, entity_id, true, 'worksheet_import', 'Vespidae', 'Sheet Expert', TIMESTAMPTZ '2026-11-21 00:00:00Z' FROM animal WHERE scientific_name = 'Vespidae'`,
    );
    await eumeninaeArrives();
    const dir = await archive([eumeninae("female")], { "occ-a": [["h1", "Eumeninae", "Ellen Expert", "2026", "2026-11-20 08:00:00", 1]] }, "2026-11-20 08:00:00");
    // --force: the archive was taken before the flat export, which is beside the point here.
    expect(await loadEcdysis(conn, { path: dir, catalogPrefix: "WSDA_", determinerAliases: ALIASES, now: new Date("2026-11-22T10:00:00Z"), force: true })).toMatchObject({ fromRecord: 0, loaded: 1 });
    expect(await fates()).toEqual([["h1", "insert"]]);
    expect(await rows(conn, `SELECT an.scientific_name, d.sex, e.source FROM determination d JOIN animal an ON an.entity_id = d.animal_id JOIN ecdysis_identification e ON e.determination_id = d.entity_id WHERE d.specimen_id = ${a} ORDER BY e.record_id`)).toEqual([
      ["Eumeninae", null, "history"],
      ["Vespidae", null, "occurrence"],
    ]);
  });

  test("a specimen two occurrences reach: the rows of the one whose record is not recorded are past identifications", async () => {
    const dir = await archive(
      [[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"], [A, "occ-a2", "Osmia lignaria", "Ellen Expert", "2026"]],
      {
        "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-01-10 09:00:00", 1]],
        "occ-a2": [["h2", "Osmia lignaria", "Ellen Expert", "2026", "2026-02-10 09:00:00", 1]],
      },
    );
    await load(dir, "2026-11-21T10:00:00Z");
    expect(await fates()).toEqual([["h1", "key_record"], ["h2", "insert"]]);
    expect(await rows(conn, `SELECT record_id, source FROM ecdysis_identification ORDER BY record_id`)).toEqual([["h1", "occurrence"], ["h2", "history"]]);
    expect(await load(dir, "2026-11-22T10:00:00Z")).toMatchObject({ loaded: 0 });
  });
});

describe("Ecdysis's times, as instants", () => {
  test("the occurrence's modified stamp is stored as a UTC instant: 10:00 Pacific in November is 18:00 UTC", async () => {
    await load(await flat([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    expect(await rows(conn, `SELECT CAST(occurrence_modified AS VARCHAR) FROM ecdysis_identification`)).toEqual([["2026-11-20 18:00:00"]]);
  });

  test("an export taken two hours after a flat one loads: its Pacific times are compared as instants", async () => {
    await load(await flat([[A, "occ-a", "Osmia", "Ellen Expert", "2026"]], "2026-11-20 10:00:00"), "2026-11-20T20:00:00Z");
    const later = await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-11-20 12:00:00", 1]] }, "2026-11-20 12:00:00");
    expect(await load(later, "2026-11-21T10:00:00Z")).toMatchObject({ fromRecord: 1 });
  });

  test("an export taken before an identification already loaded was entered is refused, comparing the entry time as an instant", async () => {
    // The history row was entered at noon Pacific (20:00 UTC); the occurrence's stamp says 08:00 Pacific.
    await load(await archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], { "occ-a": [["h1", "Osmia tristella", "Ellen Expert", "2026", "2026-11-20 12:00:00", 1]] }, "2026-11-20 08:00:00"), "2026-11-21T10:00:00Z");
    // Taken at 11:00 Pacific, before the entry: refused.
    await expect(load(await flat([[A, "occ-a", "Osmia lignaria", "Ellen Expert", "2026"]], "2026-11-20 11:00:00"), "2026-11-22T10:00:00Z")).rejects.toThrow(/load exports in the order they were taken/);
  });
});

describe("replaying an older archive", () => {
  const jan: HistoryRow = ["h-jan", "Osmia tristella", "Ellen Expert", "2026", "2026-01-10 09:00:00", 1];
  const feb: HistoryRow = ["h-feb", "Andrena sladeni", "Ellen Expert", "2026", "2026-02-10 09:00:00", 1];
  /** The same row, no longer flagged current. */
  const unflag = (r: HistoryRow): HistoryRow => [r[0], r[1], r[2], r[3], r[4], 0];
  const january = () => archive([[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]], { "occ-a": [jan] }, "2026-01-10 09:00:00");

  test("January's archive loaded after February's does not make January's name current again", async () => {
    await load(await january(), "2026-01-11T10:00:00Z");
    await load(await archive([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"]], { "occ-a": [unflag(jan), feb] }, "2026-02-10 09:00:00"), "2026-02-11T10:00:00Z");
    expect(await shown(a)).toBe("Andrena sladeni");
    await expect(load(await january(), "2026-02-12T10:00:00Z")).rejects.toThrow(/load exports in the order they were taken/);
    expect(await shown(a)).toBe("Andrena sladeni");
  });

  test("a March archive that genuinely goes back to January's name records it again", async () => {
    await load(await january(), "2026-01-11T10:00:00Z");
    await load(await archive([[A, "occ-a", "Andrena sladeni", "Ellen Expert", "2026"]], { "occ-a": [unflag(jan), feb] }, "2026-02-10 09:00:00"), "2026-02-11T10:00:00Z");
    const march = await archive(
      [[A, "occ-a", "Osmia tristella", "Ellen Expert", "2026"]],
      { "occ-a": [unflag(jan), unflag(feb), ["h-mar", "Osmia tristella", "Ellen Expert", "2026", "2026-03-10 09:00:00", 1]] },
      "2026-03-10 09:00:00",
    );
    expect(await load(march, "2026-03-11T10:00:00Z")).toMatchObject({ fromRecord: 1, loaded: 1 });
    expect((await names(a)).map((n) => n[0])).toEqual(["Osmia tristella", "Andrena sladeni", "Osmia tristella"]);
    expect(await shown(a)).toBe("Osmia tristella");
  });
});
