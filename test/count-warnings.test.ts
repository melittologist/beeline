import { beforeEach, describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createMemoryDb, insertCleanSample, rows, CURRENT_SEASON } from "./helpers.js";
import { prepareRun } from "../src/print-run.js";

/**
 * What the two count warnings say (beeline-n4tb): count_mismatch names the case
 * that applies to the sample, one sentence each, and count_below_printed gives
 * the observation's count where the sample follows it. The texts are the ones
 * Peter approved on 2026-11-26.
 */

let conn: DuckDBConnection;
let ada: number;
let bo: number;

beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  const person = async (name: string) =>
    ((await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]])[0][0];
  ada = await person("Ada Ash");
  bo = await person("Bo Birch");
});

const day = (d: number) => `${CURRENT_SEASON}-07-${String(d).padStart(2, "0")}`;

/** An observation as the sync leaves it: number, count and date as the volunteer wrote them. */
async function observation(id: number, sampleNumber: string | null, count: string | null, observedOn = day(14), userId = 900) {
  await conn.run(
    `INSERT INTO observation_field (inat_id, observed_on, user_id, sample_number_raw, specimen_count_raw)
     VALUES (${id}, DATE '${observedOn}', ${userId}, ${sampleNumber === null ? "NULL" : `'${sampleNumber}'`}, ${count === null ? "NULL" : `'${count}'`})`,
  );
}

async function sample(id: number, number: string, count: number, o: { collector?: number; date?: string } = {}) {
  const date = o.date ?? day(14);
  return insertCleanSample(conn, {
    inat_observation_id: String(id),
    sample_number: `'${number}'`,
    specimen_count: String(count),
    date_start: `DATE '${date}'`,
    date_end: `DATE '${date}'`,
    collector_id: String(o.collector ?? ada),
  });
}

const print = (sampleId: number) => conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sampleId}, 1)`);
const details = async (sampleId: number, rule = "count_mismatch") =>
  (await rows(conn, `SELECT details FROM qc_finding WHERE sample_id = ${sampleId} AND rule_name = '${rule}'`)).map((r) => r[0]);

describe("count_mismatch names the case", () => {
  it("a: an observation count of zero asks for the number to be put back", async () => {
    await observation(100, "1", "0");
    const id = await sample(100, "1", 5);
    expect(await details(id)).toEqual(["The observation says 0 specimens, but this sample has 5. If that's not right, please put the number back on the observation."]);
  });

  it("a: a printed sample says so, and a negative or non-numeric count is quoted", async () => {
    await observation(100, "1", "0");
    await observation(101, "2", "lots");
    await observation(102, "3", "-2");
    const zero = await sample(100, "1", 5);
    const lots = await sample(101, "2", 5);
    const negative = await sample(102, "3", 5);
    for (const id of [zero, lots, negative]) await print(id);
    expect(await details(zero)).toEqual(["The observation says 0 specimens, but this sample has 5 and its labels are printed. If that's not right, please put the number back on the observation."]);
    expect(await details(lots)).toEqual(["The observation's count is 'lots', which isn't a number, but this sample has 5 and its labels are printed. Please put the number of specimens on the observation."]);
    expect(await details(negative)).toEqual(["The observation's count is '-2', which isn't a count of specimens, but this sample has 5 and its labels are printed. Please put the number of specimens on the observation."]);
  });

  it("a: a count that is not a number, or is negative, is quoted", async () => {
    await observation(100, "1", "lots");
    await observation(101, "2", "-2");
    const lots = await sample(100, "1", 5);
    const negative = await sample(101, "2", 5);
    expect(await details(lots)).toEqual(["The observation's count is 'lots', which isn't a number, but this sample has 5. Please put the number of specimens on the observation."]);
    expect(await details(negative)).toEqual(["The observation's count is '-2', which isn't a count of specimens, but this sample has 5. Please put the number of specimens on the observation."]);
  });

  it("b: another sample of the same collector cites the observation", async () => {
    await observation(100, "1", "1");
    const id = await sample(100, "1", 7);
    await sample(100, "3", 1, { date: day(12) });
    expect(await details(id)).toEqual([
      `Sample 3 of 12 July ${CURRENT_SEASON}, by the same collector, also cites this observation, so each keeps its own count. The observation says 1; this sample has 7.`,
    ]);
  });

  it("b: another collector's sample, and several others, are named by the first by date", async () => {
    await observation(100, "1", "2");
    const id = await sample(100, "1", 7);
    await sample(100, "4", 2, { collector: ada, date: day(13) });
    await sample(100, "3", 2, { collector: bo, date: day(12) });
    expect(await details(id)).toEqual([
      `Sample 3 of 12 July ${CURRENT_SEASON}, by another collector, and 1 other also cite this observation, so each keeps its own count. The observation says 2; this sample has 7.`,
    ]);
  });

  it("b: where either sample has no single primary collector, neither is said; and 'and 2 others'", async () => {
    await observation(100, "1", "2");
    const id = await sample(100, "1", 7);
    const other = await sample(100, "3", 2, { date: day(12) });
    await sample(100, "4", 2, { date: day(13) });
    await sample(100, "5", 2, { date: day(14) });
    await conn.run(`UPDATE sample_collector SET position = 2 WHERE sample_id = ${other}`);
    expect(await details(id)).toEqual([
      `Sample 3 of 12 July ${CURRENT_SEASON} and 2 others also cite this observation, so each keeps its own count. The observation says 2; this sample has 7.`,
    ]);
  });

  it("c: several observations claim the sample", async () => {
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${ada}, 900, 'ada')`);
    await observation(100, "1", "19");
    await observation(101, "1", "6");
    const id = await sample(100, "1", 13);
    expect(await details(id)).toEqual(["Two observations say they are this sample, so it keeps its own count of 13."]);
  });

  it("d: a printed sample whose observation now says another number and date", async () => {
    await observation(100, "2", "7", day(12));
    const id = await sample(100, "1", 5);
    await print(id);
    expect(await details(id)).toEqual([`The observation now says sample 2 of 12 July ${CURRENT_SEASON}, so this sample keeps its count of 5.`]);
  });

  it("d: only the date, or only the number, differs", async () => {
    await observation(100, "1", "7", day(15));
    await observation(101, "2", "7", day(14));
    const redated = await sample(100, "1", 5);
    const renumbered = await sample(101, "1", 5);
    await print(redated);
    await print(renumbered);
    expect(await details(redated)).toEqual([`The observation now says 15 July ${CURRENT_SEASON}, so this sample keeps its count of 5.`]);
    expect(await details(renumbered)).toEqual(["The observation now says sample 2, so this sample keeps its count of 5."]);
  });

  it("c takes priority over d: a printed sample whose cited observation was renumbered, and two others claim it", async () => {
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${ada}, 900, 'ada')`);
    await observation(100, "9", "19");
    await observation(101, "1", "6");
    await observation(102, "1", "4");
    const id = await sample(100, "1", 13);
    await print(id);
    expect(await details(id)).toEqual(["Two observations say they are this sample, so it keeps its own count of 13."]);
  });

  it("e: a sample staff released keeps its count", async () => {
    await observation(100, "1", "7");
    const id = await sample(100, "1", 5);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${id}, 'release')`);
    expect(await details(id)).toEqual(["Staff released this sample for printing, so it keeps its count of 5."]);
  });

  it("a positive count on an observation with no sample number, or no date, says which is missing", async () => {
    await conn.run(`INSERT INTO observation_field (inat_id, user_id, sample_number_raw, specimen_count_raw, observed_on) VALUES (100, 900, NULL, '7', DATE '${day(14)}'), (101, 900, '2', '7', NULL), (102, 900, ' ', '7', NULL)`);
    const noNumber = await sample(100, "1", 5);
    const noDate = await sample(101, "2", 5);
    const neither = await sample(102, "3", 5);
    expect(await details(noNumber)).toEqual(["The observation no longer has a sample number, so this sample keeps its count of 5."]);
    expect(await details(noDate)).toEqual(["The observation no longer has a date, so this sample keeps its count of 5."]);
    expect(await details(neither)).toEqual(["The observation no longer has a sample number or date, so this sample keeps its count of 5."]);
  });

  it("an unprinted sample the nightly has not caught up with gets the two numbers, with no reason", async () => {
    await observation(100, "1", "1");
    await observation(101, "2", "6");
    const one = await sample(100, "1", 5);
    const six = await sample(101, "2", 5);
    expect(await details(one)).toEqual(["The observation says 1 specimen, but this sample has 5."]);
    expect(await details(six)).toEqual(["The observation says 6 specimens, but this sample has 5."]);
  });

  it("picks one case per sample, in the order a, b, c, d, e", async () => {
    // Shared and zero: a comes first. Shared, printed and renumbered: b comes first.
    await observation(100, "1", "0");
    await observation(101, "2", "7", day(12));
    const zeroShared = await sample(100, "1", 5);
    await sample(100, "9", 5, { date: day(10) });
    const sharedRenumbered = await sample(101, "1", 5);
    await sample(101, "8", 5, { date: day(11) });
    await print(sharedRenumbered);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${sharedRenumbered}, 'release')`);
    expect((await details(zeroShared))[0]).toMatch(/^The observation says 0 specimens/);
    expect((await details(sharedRenumbered))[0]).toMatch(/^Sample 8 of 11 July/);
  });
});

describe("count_below_printed", () => {
  it("gives the observation's count where the sample follows it", async () => {
    await observation(100, "1", "1");
    const id = await sample(100, "1", 1);
    for (const n of [1, 2, 3, 4, 5, 6]) await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${id}, ${n})`);
    expect(await details(id, "count_below_printed")).toEqual(["observation: 1 specimen · labels printed: 6"]);
  });

  it("says when the labels are in a print run that has not printed, or both", async () => {
    const prepared = await insertCleanSample(conn, { specimen_count: "3", sample_number: "'P'" });
    await prepareRun(conn, { atlasId: null, personId: ada, now: new Date("2026-09-21T16:00:00Z") });
    await conn.run(`UPDATE sample SET specimen_count = 1 WHERE entity_id = ${prepared}`);
    expect(await details(prepared, "count_below_printed")).toEqual(["count: 1 · labels in a print run not yet printed: 3"]);
    // One specimen on paper (imported), two in a run that has not printed.
    const both = await insertCleanSample(conn, { specimen_count: "1", sample_number: "'B'" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${both}, 1)`);
    await conn.run(`UPDATE sample SET specimen_count = 3 WHERE entity_id = ${both}`);
    await prepareRun(conn, { atlasId: null, personId: ada, now: new Date("2026-09-22T16:00:00Z") });
    await conn.run(`UPDATE sample SET specimen_count = 1 WHERE entity_id = ${both}`);
    expect(await details(both, "count_below_printed")).toEqual(["count: 1 · labels printed: 1 · labels in a print run not yet printed: 2"]);
  });

  it("gives the sample's own count where it has no observation, or does not follow it", async () => {
    const trap = await insertCleanSample(conn, { specimen_count: "2" });
    for (const n of [1, 2, 3]) await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${trap}, ${n})`);
    expect(await details(trap, "count_below_printed")).toEqual(["count: 2 · labels printed: 3"]);
    await observation(100, "1", "8");
    const released = await sample(100, "1", 2);
    for (const n of [1, 2, 3]) await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${released}, ${n})`);
    expect(await details(released, "count_below_printed")).toEqual(["count: 2 · labels printed: 3"]);
  });
});
