import type { DuckDBConnection } from "@duckdb/node-api";
import { beforeEach, describe, expect, it } from "vitest";
import {
  approveRun,
  cancelRun,
  markPrinted,
  moveReprintsToQueue,
  prepareRun,
  requestReprint,
  runKeptByPrinter,
} from "../src/print-run.js";
import { createMemoryDb, insertCleanSample, rows, SETTLED_SEASON } from "./helpers.js";
import { createKysely } from "../src/db.js";
import {
  personQueueSamples,
  readPendingSamples,
  readQueuedSamples,
  sampleQueueState,
  scopeCounts,
  queueSummaries,
} from "../src/app/print-runs.js";

// Print queues, part 2 (beeline-h35m.2): a sample's own labels, its first
// prints and its open additional-specimen requests, go in a person's queue.
const HOUR = 3_600_000;
const T0 = Date.now() - 48 * HOUR;
const at = (hours: number) => new Date(T0 + hours * HOUR);

let conn: DuckDBConnection;
let instance: Awaited<ReturnType<typeof createMemoryDb>>["instance"];
let ash: number;
let birch: number;
let cora: number;

async function person(display: string, given: string, family: string): Promise<number> {
  const [[id]] = (await rows(
    conn,
    `INSERT INTO person (display_name, given_name, family_name) VALUES ('${display}', '${given}', '${family}') RETURNING entity_id`,
  )) as [[number]];
  return id;
}
const count = async (sql: string): Promise<number> => Number(((await rows(conn, sql)) as [[bigint]])[0][0]);
const ids = async (sql: string): Promise<number[]> => ((await rows(conn, sql)) as [number][]).map(([id]) => Number(id)).sort((a, b) => a - b);
const by = (personId: number, now: Date) => ({ personId, now });
const sample = (n: number, specimens: number, collector: number, extra: Record<string, string> = {}) =>
  insertCleanSample(conn, { collector_id: String(collector), specimen_count: String(specimens), sample_number: `'${n}'`, ...extra });
const queueTo = (personId: number, sampleIds: number[], hours: number, extra: { fromPersonId?: number } = {}) =>
  moveReprintsToQueue(conn, [], { toPersonId: personId, decidedBy: personId, sampleIds, now: at(hours), ...extra });
const queueBack = (sampleIds: number[], hours: number, extra: { fromPersonId?: number } = {}) =>
  moveReprintsToQueue(conn, [], { toPersonId: null, decidedBy: cora, sampleIds, now: at(hours), ...extra });
const queueOf = (sampleId: number) => rows(conn, `SELECT person_id FROM sample_queue_person WHERE sample_id = ${sampleId}`);

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
  ash = await person("Ada Ash", "Ada", "Ash");
  birch = await person("Bo Birch", "Bo", "Birch");
  cora = await person("Cy Cora", "Cy", "Cora");
});

describe("putting a sample's labels in a queue", () => {
  it("writes one event for the sample, leaves the sample alone, and takes it out of the program's run", async () => {
    const one = await sample(1, 3, ash);
    const two = await sample(2, 2, ash);
    expect(await ids(`SELECT sample_id FROM print_scope_sample`)).toEqual([one, two]);
    expect(await queueTo(cora, [one], 1)).toEqual({ moved: 0, samplesMoved: 1, taken: 0, alreadyThere: 0, inOthersQueue: 0, elsewhere: 0, noLabels: 0, notReleased: 0, inRun: 0 });
    expect(await rows(conn, `SELECT person_id, sample_id, reprint_request_id, decided_by FROM print_queue_event`)).toEqual([[cora, one, null, cora]]);
    expect(await queueOf(one)).toEqual([[cora]]);
    expect(await ids(`SELECT sample_id FROM print_scope_sample`)).toEqual([two]);
    expect(await ids(`SELECT sample_id FROM pending_print_sample`)).toEqual([one, two]);
    expect(await rows(conn, `SELECT person_id, labels, status FROM print_queue_sample`)).toEqual([[cora, 3, "waiting"]]);
    // Asking again is counted, not written.
    expect(await queueTo(cora, [one], 2)).toMatchObject({ samplesMoved: 0, alreadyThere: 1 });
    expect(await count(`SELECT count(*) FROM print_queue_event`)).toBe(1);
  });

  it("refuses a sample with no labels waiting, a settled one nobody released, and one in a prepared run, writing nothing", async () => {
    const printed = await sample(1, 2, ash);
    const inRun = await sample(2, 2, ash);
    const settled = await sample(3, 2, ash, { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` });
    // The first run prints sample 1 and freezes sample 2, which it leaves prepared.
    const first = (await prepareRun(conn, { atlasId: null, personId: ash, now: at(0) }))!;
    expect(first.samples).toBe(2);
    expect(await queueTo(cora, [printed, inRun, settled, 999999], 1)).toMatchObject({
      samplesMoved: 0,
      // Sample 1 and 2 are both in the prepared run; the number nobody has is no sample.
      inRun: 2,
      notReleased: 1,
      noLabels: 1,
    });
    await approveRun(conn, first.printRunId, by(ash, at(2)));
    await markPrinted(conn, first.printRunId, by(ash, at(3)));
    // Printed: nothing is waiting for either any more.
    expect(await queueTo(cora, [printed, inRun], 4)).toMatchObject({ samplesMoved: 0, noLabels: 2, inRun: 0 });
    expect(await count(`SELECT count(*) FROM print_queue_event`)).toBe(0);
    // Queueing never releases: the settled sample is still not released after the refusal.
    expect(await count(`SELECT count(*) FROM sample_print_release_event`)).toBe(0);
  });

  it("queues a settled sample once staff have released it", async () => {
    const settled = await sample(3, 2, ash, { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` });
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action, person_id) VALUES (${settled}, 'release', ${cora})`);
    expect(await queueTo(cora, [settled], 1)).toMatchObject({ samplesMoved: 1 });
    expect(await rows(conn, `SELECT labels, status FROM print_queue_sample`)).toEqual([[2, "waiting"]]);
  });

  it("does not take a sample out of another person's queue, and a hand-back moves it only from its owner", async () => {
    const one = await sample(1, 2, ash);
    await queueTo(cora, [one], 1);
    expect(await queueTo(birch, [one], 2)).toMatchObject({ samplesMoved: 0, inOthersQueue: 1 });
    expect(await queueOf(one)).toEqual([[cora]]);
    // A hand-back that names the wrong owner leaves it, and counts it.
    expect(await queueBack([one], 3, { fromPersonId: birch })).toMatchObject({ samplesMoved: 0, elsewhere: 1 });
    expect(await queueOf(one)).toEqual([[cora]]);
    expect(await queueBack([one], 4, { fromPersonId: cora })).toMatchObject({ samplesMoved: 1, elsewhere: 0 });
    expect(await queueOf(one)).toEqual([]);
    expect(await ids(`SELECT sample_id FROM print_scope_sample`)).toEqual([one]);
    // Putting back what is in no queue is counted as already there, and writes nothing.
    expect(await queueBack([one], 5)).toMatchObject({ samplesMoved: 0, alreadyThere: 1 });
    expect(await count(`SELECT count(*) FROM print_queue_event`)).toBe(2);
  });

  it("moves reprints and samples together in one call, each counted by itself", async () => {
    const one = await sample(1, 1, ash);
    const two = await sample(2, 1, ash);
    const first = (await prepareRun(conn, { atlasId: null, personId: ash, now: at(0) }))!;
    await approveRun(conn, first.printRunId, by(ash, at(0)));
    await markPrinted(conn, first.printRunId, by(ash, at(1)));
    const fresh = await sample(3, 2, ash);
    const specimen = (await ids(`SELECT entity_id FROM specimen WHERE sample_id = ${two}`))[0]!;
    await requestReprint(conn, { specimenId: specimen }, by(ash, at(2)));
    const request = (await ids(`SELECT entity_id FROM reprint_request`))[0]!;
    const done = await moveReprintsToQueue(conn, [request], { toPersonId: cora, decidedBy: cora, sampleIds: [fresh, one], now: at(3) });
    expect(done).toMatchObject({ moved: 1, samplesMoved: 1, noLabels: 1 });
    expect(await count(`SELECT count(*) FROM print_queue_event WHERE sample_id IS NOT NULL`)).toBe(1);
    expect(await count(`SELECT count(*) FROM print_queue_event WHERE reprint_request_id IS NOT NULL`)).toBe(1);
  });
});

describe("a run answers the queued sample", () => {
  it("freezes the queued sample and mints its numbers as the program's run does, and the queue then no longer holds it", async () => {
    const one = await sample(1, 3, ash);
    const two = await sample(2, 2, ash);
    await queueTo(cora, [one], 1);
    // The program's run takes only the other sample.
    const regular = (await prepareRun(conn, { atlasId: null, personId: ash, now: at(2) }))!;
    expect(regular).toMatchObject({ labels: 2, samples: 1 });
    expect(await ids(`SELECT DISTINCT sp.sample_id FROM printed_label pl JOIN specimen sp ON sp.entity_id = pl.specimen_id WHERE pl.print_run_id = ${regular.printRunId}`)).toEqual([two]);
    expect(await queueOf(one)).toEqual([[cora]]);
    // The person's run takes the queued sample, with fresh field numbers.
    const mintedBefore = await count(`SELECT count(*) FROM minted_field_number`);
    const mine = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(3) }))!;
    expect(mine).toMatchObject({ labels: 3, reprints: 0, samples: 1 });
    expect(await count(`SELECT count(*) FROM minted_field_number`)).toBe(mintedBefore + 3);
    expect(await count(`SELECT count(*) FROM specimen WHERE sample_id = ${one} AND field_number IS NOT NULL`)).toBe(3);
    expect(await rows(conn, `SELECT person_id FROM print_run_person WHERE print_run_id = ${mine.printRunId}`)).toEqual([[cora]]);
    // A run that printed its labels answers the request.
    expect(await queueOf(one)).toEqual([]);
    expect(await count(`SELECT count(*) FROM print_queue_sample`)).toBe(0);
    // Nothing is pending: the program's run and the person's have taken everything.
    expect(await count(`SELECT count(*) FROM pending_print_sample`)).toBe(0);
    expect(await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(4) })).toBeNull();
  });

  it("returns the sample to the queue when the run is canceled, writing nothing", async () => {
    const one = await sample(1, 2, ash);
    await queueTo(cora, [one], 1);
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(2) }))!;
    expect(await queueOf(one)).toEqual([]);
    const events = await count(`SELECT count(*) FROM print_queue_event`);
    await cancelRun(conn, run.printRunId, by(cora, at(3)));
    expect(await count(`SELECT count(*) FROM print_queue_event`)).toBe(events);
    expect(await queueOf(one)).toEqual([[cora]]);
    expect(await ids(`SELECT sample_id FROM print_scope_sample`)).toEqual([]);
    expect((await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(4) }))!.labels).toBe(2);
  });

  it("sends a later additional-specimen request to the regular run, and one made before queueing to the queue", async () => {
    const one = await sample(1, 2, ash, { kind: "'trap'" });
    // An earlier request, open when the sample is queued: the queue's run prints it with the sample's labels.
    const printed = (await prepareRun(conn, { atlasId: null, personId: ash, now: at(0) }))!;
    await approveRun(conn, printed.printRunId, by(ash, at(0)));
    await markPrinted(conn, printed.printRunId, by(ash, at(1)));
    await conn.run(`INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by) VALUES (${one}, 2, 2, ${ash})`);
    expect(await queueTo(cora, [one], 2)).toMatchObject({ samplesMoved: 1 });
    expect(await rows(conn, `SELECT labels, status FROM print_queue_sample`)).toEqual([[2, "waiting"]]);
    expect(await count(`SELECT count(*) FROM print_scope_sample`)).toBe(0);
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(3) }))!;
    expect(run).toMatchObject({ labels: 2, additional: 2 });
    await approveRun(conn, run.printRunId, by(cora, at(3)));
    await markPrinted(conn, run.printRunId, by(cora, at(4)));
    // Answered: a request made afterwards is in nobody's queue and goes to the regular run.
    expect(await queueOf(one)).toEqual([]);
    await conn.run(`INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by) VALUES (${one}, 1, 4, ${ash})`);
    expect(await ids(`SELECT sample_id FROM print_scope_sample`)).toEqual([one]);
    expect((await prepareRun(conn, { atlasId: null, personId: ash, now: at(5) }))).toMatchObject({ labels: 1, additional: 1 });
  });

  it("is not answered by a reprint in a later run, since its own labels still wait", async () => {
    const one = await sample(1, 1, ash);
    const first = (await prepareRun(conn, { atlasId: null, personId: ash, now: at(0) }))!;
    await approveRun(conn, first.printRunId, by(ash, at(0)));
    await markPrinted(conn, first.printRunId, by(ash, at(1)));
    // Sample 1 later gains a bee; it is queued; a reprint of its first specimen is printed in the program's run.
    await conn.run(`UPDATE sample SET specimen_count = 2 WHERE entity_id = ${one}`);
    await queueTo(cora, [one], 2);
    const specimen = (await ids(`SELECT entity_id FROM specimen WHERE sample_id = ${one}`))[0]!;
    await requestReprint(conn, { specimenId: specimen }, by(ash, at(3)));
    await prepareRun(conn, { atlasId: null, personId: ash, now: at(4) });
    expect(await queueOf(one)).toEqual([[cora]]);
  });
});

describe("the scopes never take the same sample", () => {
  it("gives every pending sample to exactly one of the program, an atlas and each person, and counts them as the views do", async () => {
    await conn.run(`INSERT INTO atlas_printing SELECT entity_id FROM program WHERE code = 'WaBA'`);
    const atlas = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;
    const oba = [await sample(1, 2, ash, { atlas_id: atlas("OBA") }), await sample(2, 3, ash, { atlas_id: atlas("OBA") })];
    const waba = [await sample(3, 2, ash, { atlas_id: atlas("WaBA") }), await sample(4, 1, ash, { atlas_id: atlas("WaBA") })];
    const none = await sample(5, 1, ash);
    await queueTo(cora, [oba[0]!, waba[0]!], 1);
    await queueTo(birch, [none], 1);
    const pending = await ids(`SELECT sample_id FROM pending_print_sample`);
    const program = await ids(`SELECT sample_id FROM print_scope_sample`);
    const own = await ids(`SELECT p.sample_id FROM pending_print_sample p JOIN sample_atlas sa USING (sample_id) JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
                           WHERE p.sample_id NOT IN (SELECT sample_id FROM sample_queue_person)`);
    const queued = async (who: number) => ids(`SELECT p.sample_id FROM pending_print_sample p JOIN sample_queue_person q USING (sample_id) WHERE q.person_id = ${who}`);
    const taken = [...program, ...own, ...(await queued(cora)), ...(await queued(birch))].sort((a, b) => a - b);
    expect(taken).toEqual(pending);
    expect(new Set(taken).size).toBe(taken.length);
    // The program's run takes the one Oregon sample nobody queued; Washington prints its own, and the rest are queued.
    expect(program).toEqual([oba[1]]);
    expect(own).toEqual([waba[1]]);
    expect(await queued(cora)).toEqual([oba[0], waba[0]].sort((a, b) => Number(a) - Number(b)));
  });

  it("freezes in each run only the samples of its own scope", async () => {
    await conn.run(`INSERT INTO atlas_printing SELECT entity_id FROM program WHERE code = 'WaBA'`);
    const atlas = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;
    const a = await sample(1, 2, ash, { atlas_id: atlas("OBA") });
    const b = await sample(2, 3, ash, { atlas_id: atlas("WaBA") });
    const c = await sample(3, 1, ash, { atlas_id: atlas("WaBA") });
    const d = await sample(4, 4, ash);
    await queueTo(cora, [a, b], 1);
    await queueTo(birch, [d], 1);
    const frozen = async (runId: number) =>
      ids(`SELECT DISTINCT sp.sample_id FROM printed_label pl JOIN specimen sp ON sp.entity_id = pl.specimen_id WHERE pl.print_run_id = ${runId}`);
    const waba = Number(((await rows(conn, `SELECT entity_id FROM program WHERE code = 'WaBA'`)) as [[number]])[0][0]);
    expect(await frozen((await prepareRun(conn, { atlasId: waba, personId: ash, now: at(2) }))!.printRunId)).toEqual([c]);
    // Nothing is left for the program's run: every other pending sample is in someone's queue.
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: at(3) })).toBeNull();
    expect(await frozen((await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(4) }))!.printRunId)).toEqual([a, b].sort((x, y) => x - y));
    expect(await frozen((await prepareRun(conn, { atlasId: null, queuePersonId: birch, personId: birch, now: at(5) }))!.printRunId)).toEqual([d]);
  });

  it("holds the Prepare screen's counts, worked out in TypeScript, equal to the views", async () => {
    await conn.run(`INSERT INTO atlas_printing SELECT entity_id FROM program WHERE code = 'WaBA'`);
    const atlas = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;
    await sample(1, 2, ash, { atlas_id: atlas("OBA") });
    const q1 = await sample(2, 3, ash, { atlas_id: atlas("OBA") });
    const q2 = await sample(3, 2, ash, { atlas_id: atlas("WaBA") });
    await sample(4, 1, ash, { atlas_id: atlas("WaBA") });
    await sample(5, 4, ash);
    await queueTo(cora, [q1, q2], 1);
    const db = createKysely(instance);
    const scope = await scopeCounts(db, cora);
    expect(scope.program.samples).toBe(await count(`SELECT count(*) FROM print_scope_sample`));
    expect(scope.program.labels).toBe(await count(`SELECT sum(pending_count) FROM print_scope_sample`));
    const waba = scope.atlases.find((x) => x.code === "WaBA")!;
    expect(waba.samples).toBe(
      await count(
        `SELECT count(*) FROM pending_print_sample p JOIN sample_atlas sa USING (sample_id) LEFT JOIN sample_queue_person q USING (sample_id)
         WHERE sa.atlas_id = ${waba.atlas_id} AND q.person_id IS NULL`,
      ),
    );
    expect(scope.my_queue_samples).toBe(await count(`SELECT count(*) FROM pending_print_sample p JOIN sample_queue_person q USING (sample_id) WHERE q.person_id = ${cora}`));
    expect(scope.my_queue).toBe(2);
    expect((await scopeCounts(db, birch)).my_queue).toBe(0);
    // One read of the pending samples gives the same counts.
    const pending = await readPendingSamples(db);
    expect(await scopeCounts(db, cora, undefined, pending)).toEqual(scope);
  });
});

describe("who receives the labels of a person's run", () => {
  const printed = async (runId: number, by_: number) => {
    await approveRun(conn, runId, by(by_, at(10)));
    await markPrinted(conn, runId, by(by_, at(11)));
    return (await rows(conn, `SELECT printed_at = mailed_at, mailed_by FROM print_run WHERE entity_id = ${runId}`))[0];
  };

  it("keeps the mailed step when the first labels go to a collector who is not the printer", async () => {
    const one = await sample(1, 2, birch);
    await queueTo(cora, [one], 1);
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(2) }))!;
    expect(await runKeptByPrinter(conn, run.printRunId, cora)).toBe(false);
    expect(await printed(run.printRunId, cora)).toEqual([null, null]);
    expect(await rows(conn, `SELECT state FROM print_run_state WHERE print_run_id = ${run.printRunId}`)).toEqual([["printed"]]);
  });

  it("finishes at printing when the printer is the sample's collector", async () => {
    const mine = await sample(1, 2, cora);
    await queueTo(cora, [mine], 1);
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(2) }))!;
    expect(await runKeptByPrinter(conn, run.printRunId, cora)).toBe(true);
    expect(await printed(run.printRunId, cora)).toEqual([true, cora]);
    expect(await rows(conn, `SELECT state FROM print_run_state WHERE print_run_id = ${run.printRunId}`)).toEqual([["mailed"]]);
    expect(await rows(conn, `SELECT kept_by_printer FROM specimen_label LIMIT 1`)).toEqual([[true]]);
  });

  it("keeps the mailed step when one of two queued samples is someone else's", async () => {
    const [mine, theirs] = [await sample(1, 1, cora), await sample(2, 1, birch)];
    await queueTo(cora, [mine, theirs], 1);
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(2) }))!;
    expect(run.labels).toBe(2);
    expect(await runKeptByPrinter(conn, run.printRunId, cora)).toBe(false);
  });
});

describe("the queue lists its samples, and why one cannot print", () => {
  it("derives each queued sample's status from one read of the pending samples, as print_queue_sample does", async () => {
    const [ready, flagged, gone, stale] = [await sample(1, 2, ash), await sample(2, 3, ash), await sample(3, 1, ash), await sample(4, 1, ash)];
    await queueTo(cora, [ready, flagged, gone, stale], 1);
    await conn.run(`INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${flagged}, 'check the bottle', ${ash})`);
    // Its count lowered to nothing: no label is waiting, so it is in no queue at all.
    await conn.run(`UPDATE sample SET specimen_count = 0 WHERE entity_id = ${gone}`);
    await conn.run(
      `UPDATE sample_location SET elevation_m = NULL, elevation_source_id = NULL, elevation_latitude = NULL, elevation_longitude = NULL WHERE sample_id = ${stale}`,
    );
    const db = createKysely(instance);
    const view = (await rows(conn, `SELECT sample_id, labels, status FROM print_queue_sample ORDER BY sample_id`)) as [number, number, string][];
    expect(view.map(([id, , status]) => [Number(id), status])).toEqual([
      [ready, "waiting"],
      [flagged, "held"],
      [stale, "held"],
    ]);
    const derived = await readQueuedSamples(db, await readPendingSamples(db));
    expect(derived.map((r) => [r.sample_id, r.labels, r.status]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual(
      view.map(([id, labels, status]) => [Number(id), Number(labels), status]),
    );
    const byId = new Map(derived.map((r) => [r.sample_id, r]));
    expect(byId.get(flagged)!.held_rules).toEqual(["staff_hold"]);
    expect(byId.get(stale)!.held_elevation).toBe(true);
    expect(byId.get(ready)).toMatchObject({ held_rules: [], held_elevation: false, collectors: ["A. Ash"] });
    expect((await personQueueSamples(db, cora)).length).toBe(3);
    expect(await queueOf(gone)).toEqual([]);
    expect(await personQueueSamples(db, birch)).toEqual([]);
    // The queue shows in everyone's line: one waiting, two held back.
    expect(await queueSummaries(db)).toMatchObject([{ person_id: cora, waiting: 1, held: 2 }]);
  });

  it("says whose queue holds a sample, and offers the button only where it would work", async () => {
    const one = await sample(1, 2, ash);
    const db = createKysely(instance);
    expect(await sampleQueueState(db, one, cora, true)).toEqual({ queue: null, blocker: null });
    expect(await sampleQueueState(db, one, cora, false)).toEqual({ queue: null, blocker: null });
    await queueTo(cora, [one], 1);
    expect(await sampleQueueState(db, one, cora, true)).toEqual({ queue: { name: "Cy Cora", mine: true }, blocker: null });
    expect(await sampleQueueState(db, one, birch, true)).toEqual({ queue: { name: "Cy Cora", mine: false }, blocker: null });
    const none = await sample(2, 0, ash);
    expect(await sampleQueueState(db, none, cora, true)).toEqual({ queue: null, blocker: "no_labels" });
    const settled = await sample(3, 2, ash, { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` });
    expect(await sampleQueueState(db, settled, cora, true)).toEqual({ queue: null, blocker: "not_released" });
  });
});

describe("a queued sample with nothing left to print is out of the queue until labels wait again", () => {
  const inQueue = (id: number) => ids(`SELECT sample_id FROM sample_queue_person WHERE sample_id = ${id} AND person_id = ${cora}`);
  const inRegular = (id: number) => ids(`SELECT sample_id FROM print_scope_sample WHERE sample_id = ${id}`);
  /** The two scopes never take the same sample, whatever state it is in. */
  const disjoint = async () => expect(await count(`SELECT count(*) FROM print_scope_sample p JOIN sample_queue_person q ON q.sample_id = p.sample_id`)).toBe(0);
  const settle = (id: number) =>
    conn.run(`UPDATE sample SET date_start = DATE '${SETTLED_SEASON}-07-14', date_end = DATE '${SETTLED_SEASON}-07-14' WHERE entity_id = ${id}`);

  it("count lowered to nothing: out of the queue and not in the regular run; raised again: back in the same person's queue, not the regular run", async () => {
    const one = await sample(1, 2, ash);
    await queueTo(cora, [one], 1);
    expect(await inQueue(one)).toEqual([one]);
    await conn.run(`UPDATE sample SET specimen_count = 0 WHERE entity_id = ${one}`);
    expect(await inQueue(one)).toEqual([]);
    expect(await inRegular(one)).toEqual([]);
    expect(await count(`SELECT count(*) FROM print_queue_sample`)).toBe(0);
    expect(await readQueuedSamples(createKysely(instance))).toEqual([]);
    await disjoint();
    await conn.run(`UPDATE sample SET specimen_count = 3 WHERE entity_id = ${one}`);
    expect(await inQueue(one)).toEqual([one]);
    expect(await inRegular(one)).toEqual([]);
    expect(await rows(conn, `SELECT labels, status FROM print_queue_sample`)).toEqual([[3, "waiting"]]);
    await disjoint();
    // The regular run takes nothing for it; the person's own run takes all three.
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: at(2) })).toBeNull();
    expect(await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(3) })).toMatchObject({ labels: 3, samples: 1 });
  });

  it("season settles unreleased: out of the queue; released: back in the same person's queue", async () => {
    const one = await sample(1, 2, ash);
    await queueTo(cora, [one], 1);
    await settle(one);
    expect(await inQueue(one)).toEqual([]);
    expect(await inRegular(one)).toEqual([]);
    expect(await count(`SELECT count(*) FROM print_queue_sample`)).toBe(0);
    await disjoint();
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: at(2) })).toBeNull();
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action, person_id) VALUES (${one}, 'release', ${cora})`);
    expect(await inQueue(one)).toEqual([one]);
    expect(await inRegular(one)).toEqual([]);
    await disjoint();
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: at(3) })).toBeNull();
    expect(await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(4) })).toMatchObject({ labels: 2, samples: 1 });
  });

  it("an additional-specimen request on a sample with nothing else waiting puts it back in the person's queue", async () => {
    const one = await sample(1, 2, ash, { kind: "'trap'" });
    const first = (await prepareRun(conn, { atlasId: null, personId: ash, now: at(0) }))!;
    await approveRun(conn, first.printRunId, by(ash, at(0)));
    await markPrinted(conn, first.printRunId, by(ash, at(1)));
    // Nothing waits now, so queueing is refused; queue it by writing the event, as it was queued while labels waited.
    await conn.run(`UPDATE sample SET specimen_count = 3 WHERE entity_id = ${one}`);
    await queueTo(cora, [one], 2);
    await conn.run(`UPDATE sample SET specimen_count = 2 WHERE entity_id = ${one}`);
    expect(await inQueue(one)).toEqual([]);
    expect(await inRegular(one)).toEqual([]);
    await disjoint();
    await conn.run(`INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by) VALUES (${one}, 2, 2, ${ash})`);
    expect(await inQueue(one)).toEqual([one]);
    expect(await inRegular(one)).toEqual([]);
    await disjoint();
    expect(await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: at(4) })).toMatchObject({ labels: 2, additional: 2 });
  });
});

describe("deleting a queued sample", () => {
  it("deletes the queue events that name it and leaves those that name a reprint request", async () => {
    const { DELETED_WITH_SAMPLE_WITHOUT_KEY } = await import("../src/trap-sample.js");
    expect(DELETED_WITH_SAMPLE_WITHOUT_KEY).toContain("print_queue_event");
    const one = await sample(1, 2, ash);
    const two = await sample(2, 1, ash);
    await queueTo(cora, [one, two], 1);
    await conn.run(`INSERT INTO print_queue_event (person_id, reprint_request_id, decided_by) VALUES (${cora}, 424242, ${cora})`);
    for (const table of DELETED_WITH_SAMPLE_WITHOUT_KEY) await conn.run(`DELETE FROM ${table} WHERE sample_id = ${one}`);
    expect(await count(`SELECT count(*) FROM print_queue_event WHERE sample_id = ${one}`)).toBe(0);
    expect(await count(`SELECT count(*) FROM print_queue_event WHERE sample_id = ${two}`)).toBe(1);
    expect(await count(`SELECT count(*) FROM print_queue_event WHERE reprint_request_id = 424242`)).toBe(1);
  });
});
