import { DuckDBConnection } from "@duckdb/node-api";
import { describe, expect, it, vi } from "vitest";
import { createKysely, loadSpatial } from "../src/db.js";
import { readPeople } from "../src/collector-match.js";
import { readStartMoveHolders, startMoveHolder } from "../src/trap-sample.js";
import { en } from "../src/app/messages/en.js";
import { setStaffCollectors } from "../src/app/sample-collectors.js";
import { readCollectorReads, readRefusalReads } from "../src/app/samples-upload-batch.js";
import { predictRefusals, type ChangeUnit, type SampleFacts, type UnitChange } from "../src/app/samples-upload-change.js";
import { CURRENT_SEASON, createMemoryDb, insertCleanSample, rows } from "./helpers.js";

/**
 * The preview reads the store once for the rows of a file that differ, and not once for each (beeline-kgyd.20). The
 * answers must be the ones the corrections' own questions give, one sample at a time. Every sample of a store that
 * has each state a refusal is made of is asked each kind of change, the per-sample way and the batched way, and the
 * predictions are compared whole: the sentence of each refusal and what the collectors' dry run says besides.
 */

const day = (n: number) => `${CURRENT_SEASON}-07-${String(n).padStart(2, "0")}`;
const date = (n: number) => `DATE '${day(n)}'`;

async function world() {
  const { instance, conn } = await createMemoryDb();
  const person = async (name: string, inatUser: number) => {
    const [[id]] = (await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]];
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${id}, ${inatUser}, '${name.toLowerCase()}')`);
    return id;
  };
  const ann = await person("Ann", 101);
  const bo = await person("Bo", 102);
  const cy = await person("Cy", 103);
  const staff = await person("Sam", 104);
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  const at = { latitude: "44.5", longitude: "-123.2" };
  const make = (over: Record<string, string>, location: Record<string, string> | null = at) => insertCleanSample(conn, { collector_id: String(ann), ...over }, location);
  const observation = (id: number, user: number, number: string, on: string) =>
    conn.run(`INSERT INTO observation_field (inat_id, user_id, user_login, sample_number_raw, specimen_count_raw, observed_on) VALUES (${id}, ${user}, 'u${user}', '${number}', '1', DATE '${on}')`);
  const ids: Record<string, number> = {};

  // Samples from the old records, with each other's numbers in the way.
  await conn.run(`CREATE TABLE legacy_specimen_number (_id VARCHAR, sample_id INTEGER)`);
  await conn.run(`CREATE TABLE legacy_occurrence (_id VARCHAR, "recordedBy" VARCHAR)`);
  const old = async (name: string, over: Record<string, string>) => {
    ids[name] = await make(over);
    await conn.run(`INSERT INTO legacy_specimen_number VALUES ('rec-${name}', ${ids[name]}); INSERT INTO legacy_occurrence VALUES ('rec-${name}', 'Ann')`);
  };
  await old("oldA", { sample_number: "'7'", date_start: date(10), date_end: date(10) });
  await old("oldMulti", { sample_number: "'8'", date_start: date(10), date_end: date(14) });
  ids.sameNumberLater = await make({ sample_number: "'7'", date_start: date(11), date_end: date(11) });
  ids.boHasSeven = await insertCleanSample(conn, { collector_id: String(bo), sample_number: "'7'", date_start: date(10), date_end: date(10) }, at);
  await old("series", { sample_number: "'OBAS-00700'", kind: "'trap'", date_start: date(10), date_end: date(12) });
  ids.seriesTwin = await make({ sample_number: "'OBAS-00700'", kind: "'trap'", date_start: date(20), date_end: date(21) });
  ids.noRecords = await make({ sample_number: "'N-1'" }, null);

  // Trap samples entered in Beeline: one frozen into a print run that has not printed, one on paper, one with numbered specimens.
  const entered = async (name: string, over: Record<string, string>) => {
    ids[name] = await make({ kind: "'trap'", protocol: "'vane trap'", ...over });
    await conn.run(`INSERT INTO sample_entry (sample_id, entered_by) VALUES (${ids[name]}, ${staff})`);
  };
  await entered("trapInRun", { sample_number: "'T-1'", date_start: date(1), date_end: date(8) });
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${ids.trapInRun}, 1)`);
  await conn.run(`INSERT INTO print_run (prepared_by) VALUES (${staff})`);
  await conn.run(
    `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text, method_text, number_text, latitude, longitude, date_start, date_end)
     SELECT (SELECT max(entity_id) FROM print_run), sp.entity_id, 1, 0, 'x', 'x', 'd', 'c', 'm', 'n', 44.5, -123.2, s.date_start, s.date_end
     FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id WHERE sp.sample_id = ${ids.trapInRun}`,
  );
  await entered("trapOnPaper", { sample_number: "'T-2'", date_start: date(2), date_end: date(9), inat_observation_id: "9001" });
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${ids.trapOnPaper}, 1), (${ids.trapOnPaper}, 2)`);
  await entered("trapNumbered", { sample_number: "'T-3'", date_start: date(3), date_end: date(9), specimen_count: "3" });
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${ids.trapNumbered}, 1), (${ids.trapNumbered}, 2), (${ids.trapNumbered}, 3)`);
  await entered("trapPlain", { sample_number: "'T-4'", date_start: date(4), date_end: date(9) });
  // Two collectors, one label on paper.
  ids.pair = await make({ sample_number: "'P-1'", date_start: date(5), date_end: date(5) });
  await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${ids.pair}, ${bo}, 2)`);
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${ids.pair}, 1)`);

  // Samples an observation holds: the observer's own, another account's, one Beeline has not read, an observation that finds the sample through another account, and one by the person who would be first.
  await observation(9001, 101, "T-2", day(2));
  ids.citesOther = await make({ sample_number: "'C-1'", date_start: date(12), date_end: date(12), inat_observation_id: "9100" });
  await observation(9100, 555, "C-1", day(12));
  ids.citesUnread = await make({ sample_number: "'C-2'", date_start: date(12), date_end: date(12), inat_observation_id: "9200" });
  ids.citesAndClaimed = await make({ sample_number: "'C-3'", date_start: date(12), date_end: date(12), inat_observation_id: "9300" });
  await observation(9300, 555, "C-3", day(12));
  await observation(9301, 101, "C-3", day(12));
  ids.citesAndBo = await make({ sample_number: "'C-4'", date_start: date(13), date_end: date(13), inat_observation_id: "9400" });
  await observation(9400, 101, "C-4", day(13));
  await observation(9401, 102, "C-4", day(13));
  ids.cleanCite = await make({ sample_number: "'C-5'", date_start: date(14), date_end: date(14), inat_observation_id: "9500" });
  await observation(9500, 555, "C-5", day(14));
  ids.citesNothingMatched = await make({ sample_number: "'C-6'", date_start: date(15), date_end: date(15) });
  await observation(9600, 101, "C-6", day(15));

  // A BC sample whose county follows its regional district, and a sample whose place follows its point.
  await loadSpatial(conn);
  await conn.run(
    `INSERT INTO area (source, source_id, kind, name, geom, gazetteer_build)
     VALUES ('bc-abms', '2', 'county', 'Cowichan Valley Regional District', ST_MakeEnvelope(-124, 48.5, -123.5, 49), 'test')`,
  );
  ids.bc = await make({ sample_number: "'B-1'", country: "'CAN'", state_province: "'BC'", county: "'RDN'", date_start: date(16), date_end: date(16) }, { latitude: "48.75", longitude: "-123.7" });
  await conn.run(`INSERT INTO sample_area (sample_id, area_source, area_source_id) VALUES (${ids.bc}, 'bc-abms', '2')`);
  await conn.run(
    `INSERT INTO sample_area_derivation (sample_id, latitude, longitude, gazetteer_build, rule_version, country, state_province, county_inside, derived_at)
     SELECT sample_id, latitude, longitude, 'test', 1, 'CAN', 'BC', TRUE, now() FROM sample_location WHERE sample_id = ${ids.bc}`,
  );
  ids.followsPoint = await make({ sample_number: "'F-1'", inat_observation_id: "9700", date_start: date(17), date_end: date(17) });
  await observation(9700, 555, "F-1", day(17));
  ids.entry = await make({ sample_number: "'E-1'", date_start: date(18), date_end: date(18) });
  await conn.run(`INSERT INTO sample_entry (sample_id, entered_by) VALUES (${ids.entry}, ${staff})`);

  const facts = async (id: number): Promise<SampleFacts> => {
    const [r] = (await rows(
      conn,
      `SELECT s.sample_number, s.kind, s.protocol, s.inat_observation_id IS NOT NULL, EXISTS (SELECT 1 FROM sample_entry e WHERE e.sample_id = s.entity_id), m.method_code
       FROM sample s LEFT JOIN sample_method m ON m.sample_id = s.entity_id WHERE s.entity_id = ${id}`,
    )) as [[string, "net" | "trap", string, boolean, boolean, string | null]];
    return { id, number: r[0], kind: r[1], protocol: r[2], hasObservation: r[3], entered: r[4], methodCode: r[5] };
  };
  return { conn, db: createKysely(instance), ids, people: { ann, bo, cy, staff }, facts };
}

const method = (over: Partial<Extract<UnitChange, { unit: "method_dates" }>>): UnitChange => ({
  unit: "method_dates",
  protocol: "",
  start: "",
  end: "",
  single: true,
  protocolDiffers: false,
  startDiffers: false,
  wasProtocol: "",
  bases: { protocol: "", start: "", end: "" },
  ...over,
});

/** Each kind of change in several forms, as a row of a file would queue it; one change of one kind each. */
const variants = (p: { ann: number; bo: number; cy: number }): UnitChange[][] => [
  [method({ protocol: "pan trap", protocolDiffers: true })],
  [method({ protocol: "aerial net", protocolDiffers: true })],
  [method({ protocol: "vane trap", protocolDiffers: true })],
  [method({ protocol: "no such method", protocolDiffers: true })],
  [method({ protocol: "", protocolDiffers: true })],
  [method({ protocol: "pan trap", protocolDiffers: true, start: day(11), end: day(11), startDiffers: true })],
  [method({ start: day(10), end: day(10), startDiffers: true })],
  [method({ start: day(11), end: day(11), startDiffers: true })],
  [method({ start: day(25), end: day(25), startDiffers: true })],
  [method({ start: day(21), end: day(22), startDiffers: true })],
  [method({ start: "not a day", end: "x", startDiffers: true })],
  [{ unit: "trap_count", count: "" }],
  [{ unit: "trap_count", count: "6" }],
  [{ unit: "specimen_count", count: "0" }],
  [{ unit: "specimen_count", count: "2" }],
  [{ unit: "specimen_count", count: "40" }],
  [{ unit: "collectors", ids: [p.bo] }],
  [{ unit: "collectors", ids: [p.cy] }],
  [{ unit: "collectors", ids: [p.ann] }],
  [{ unit: "collectors", ids: [p.ann, p.bo] }],
  [{ unit: "collectors", ids: [p.bo, p.ann] }],
  [{ unit: "collectors", ids: [p.ann, p.cy] }],
  [{ unit: "collectors", ids: [999_999] }],
  [{ unit: "coordinates", latitude: "44.6", longitude: "-123.3", uncertainty: "5", remove: false }],
  [{ unit: "coordinates", latitude: "", longitude: "", uncertainty: "", remove: true }],
  [{ unit: "area", values: { county: "Capital" }, file: { country: "CAN", state_province: "BC", county: "Capital" } }],
  [{ unit: "area", values: { county: "Linn" }, file: { country: "USA", state_province: "OR", county: "Linn" } }],
  [{ unit: "area", values: { state_province: "WA", country: "USA" }, file: { country: "USA", state_province: "WA", county: "" } }],
  [{ unit: "area", values: { state_province: "bc", county: "Capital" }, file: { country: "CAN", state_province: "BC", county: "Capital" } }],
  [{ unit: "area", values: { state_province: "BC" }, file: { country: "CAN", state_province: "BC", county: "" } }],
  [{ unit: "place", locality: "Albany" }],
  // The kinds of one row together, as a file queues them.
  [
    method({ protocol: "pan trap", protocolDiffers: true, start: day(11), end: day(11), startDiffers: true }),
    { unit: "trap_count", count: "6" },
    { unit: "specimen_count", count: "1" },
    { unit: "collectors", ids: [p.bo, p.ann] },
    { unit: "coordinates", latitude: "44.6", longitude: "-123.3", uncertainty: "5", remove: false },
    { unit: "area", values: { county: "Linn" }, file: { country: "USA", state_province: "OR", county: "Linn" } },
    { unit: "place", locality: "Albany" },
  ],
  [{ unit: "trap_count", count: "6" }, method({ protocol: "aerial net", protocolDiffers: true })],
];

describe("what the preview reads for the rows that differ, read once for the file", () => {
  it("predicts every refusal as the corrections' own questions do, sample by sample", { timeout: 120_000 }, async () => {
    const w = await world();
    const people = await readPeople(w.conn);
    const env = { db: w.db, conn: w.conn, messages: en };
    const everyone = await Promise.all(Object.values(w.ids).map((id) => w.facts(id)));
    const seen = new Set<string>();
    for (const chosen of [(_u: ChangeUnit) => true, (u: ChangeUnit) => u !== "coordinates" && u !== "method_dates"]) {
      // The rows of a file: every sample with every variant of change.
      const pending = everyone.flatMap((facts) => variants(w.people).map((changes) => ({ facts, changes })));
      const reads = await readRefusalReads({ db: w.db, conn: w.conn }, pending, chosen, people);
      for (const { facts, changes } of pending) {
        const one = await predictRefusals(env, facts, changes, chosen);
        const batched = await predictRefusals({ ...env, reads }, facts, changes, chosen);
        expect(batched, `${facts.number} ${JSON.stringify(changes.map((c) => c.unit))}`).toEqual(one);
        for (const p of one.values()) {
          if (p.refusal !== null) seen.add(p.refusal);
          if (p.collectors !== undefined) seen.add(`collectors: first changed ${p.collectors.firstChanged}, ${p.collectors.reprint} to reprint, ${p.collectors.warnings.length} warnings`);
        }
      }
    }
    // The comparison is not two lists of nothing: every kind of refusal and note the cases were made for was predicted.
    const m = en.record.sample.methodEdit;
    const wanted = [
      m.inPrintRun,
      m.numberTaken("7"),
      m.noOldRecords,
      m.unlistedMethod("x").slice(0, 10),
      en.record.sample.specimenCount.problems.numbered(3),
      en.record.sample.countyFollowsDistrict,
      "collectors: first changed true, 1 to reprint, 3 warnings",
      "has no trap count",
      "no point to take away",
      "An iNaturalist observation is tied to this sample",
      "follow its coordinates",
      "its labels are printed or about to be",
      "follows its iNaturalist observation until labels are printed",
    ];
    const text = [...seen].join("\n");
    for (const sentence of wanted) expect(text, sentence).toContain(sentence);
    // What the collectors' dry run refuses on: a print run, a number the new first collector has, an observation that holds the sample.
    expect(seen.size).toBeGreaterThan(15);
  });

  it("makes no query once the file is read: every answer comes from what was read, whether the sample was asked about or not", { timeout: 120_000 }, async () => {
    const w = await world();
    const people = await readPeople(w.conn);
    const everyone = await Promise.all(Object.values(w.ids).map((id) => w.facts(id)));
    const pending = everyone.flatMap((facts) => variants(w.people).map((changes) => ({ facts, changes })));
    const reads = await readRefusalReads({ db: w.db, conn: w.conn }, pending, () => true, people);
    const run = vi.spyOn(DuckDBConnection.prototype, "run");
    try {
      const before = run.mock.calls.length;
      for (const { facts, changes } of pending) await predictRefusals({ db: w.db, conn: w.conn, messages: en, reads }, facts, changes, () => true);
      expect(run.mock.calls.length - before).toBe(0);
    } finally {
      run.mockRestore();
    }
  });

  it("answers for a sample it was not asked about as the store does, by reading it", async () => {
    const w = await world();
    const people = await readPeople(w.conn);
    const asked = await w.facts(w.ids.trapPlain!);
    const unasked = await w.facts(w.ids.trapInRun!);
    const changes: UnitChange[] = [method({ protocol: "pan trap", protocolDiffers: true }), { unit: "collectors", ids: [w.people.bo] }];
    const reads = await readRefusalReads({ db: w.db, conn: w.conn }, [{ facts: asked, changes }], () => true, people);
    const env = { db: w.db, conn: w.conn, messages: en };
    expect(await predictRefusals({ ...env, reads }, unasked, changes, () => true)).toEqual(await predictRefusals(env, unasked, changes, () => true));
    expect((await predictRefusals({ ...env, reads }, unasked, changes, () => true)).get("method_dates")?.refusal).toBe(en.record.sample.methodEdit.inPrintRun);
  });
});

describe("the collectors' dry run, with its reads made once", () => {
  it("answers as it does reading each sample, for every sample and list of people", { timeout: 120_000 }, async () => {
    const w = await world();
    const people = await readPeople(w.conn);
    const lists = [[w.people.bo], [w.people.cy], [w.people.ann], [w.people.ann, w.people.bo], [w.people.bo, w.people.ann], [w.people.cy, w.people.bo, w.people.ann], [999_999], [w.people.ann, w.people.ann]];
    const probes = Object.values(w.ids).flatMap((sampleId) => lists.map((ids) => ({ sampleId, ids })));
    const batched = await readCollectorReads(w.conn, probes);
    const outcomes = new Set<string>();
    for (const { sampleId, ids } of probes) {
      const input = { collectors: ids.map(String), note: "", author: "", dryRun: true };
      const alone = await setStaffCollectors({ conn: w.conn, correctionsPath: "" }, sampleId, input);
      const once = await setStaffCollectors({ conn: w.conn, correctionsPath: "" }, sampleId, input, { reads: batched, people });
      expect(once, `sample ${sampleId} for ${ids}`).toEqual(alone);
      outcomes.add(alone.outcome);
    }
    expect([...outcomes].sort()).toEqual(["in_print_run", "invalid", "number_taken", "observation_tied", "planned", "unchanged"]);
  });
});

describe("who holds the number a sample would have if its start day moved", () => {
  it("is answered once for many samples as it is for one", async () => {
    const w = await world();
    const days = [day(10), day(11), day(12), day(25), day(20), day(1)];
    const probes = Object.values(w.ids).flatMap((sampleId) => days.map((dateStart) => ({ sampleId, dateStart })));
    const once = await readStartMoveHolders(w.conn, probes);
    let held = 0;
    for (const { sampleId, dateStart } of probes) {
      const alone = await startMoveHolder(w.conn, sampleId, dateStart);
      expect(once.holder(sampleId, dateStart), `sample ${sampleId} to ${dateStart}`).toEqual(alone);
      if (alone !== null) held++;
    }
    // The cases hold: a plain number onto a day its collector has it, and a program's series number, which moves freely.
    expect(held).toBeGreaterThan(0);
    expect(once.holder(w.ids.oldA!, day(11))).toEqual({ sampleId: w.ids.sameNumberLater, kind: "net" });
    expect(once.holder(w.ids.series!, day(20))).toBeNull();
    expect(once.has(999)).toBe(false);
  });
});
