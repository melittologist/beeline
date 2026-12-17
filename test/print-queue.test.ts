import type { DuckDBConnection } from "@duckdb/node-api";
import { beforeEach, describe, expect, it } from "vitest";
import {
  approveRun,
  cancelRun,
  markMailed,
  markPrinted,
  moveReprintsToQueue,
  prepareRun,
  PrintRunRefused,
  requestReprint,
  requestReprints,
  runKeptByPrinter,
  withdrawReprint,
} from "../src/print-run.js";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";
import { createKysely } from "../src/db.js";
import { personQueue, queueSummaries, readPrintableReprints } from "../src/app/print-runs.js";

// Print queues (beeline-h35m, part 1): a person's reprints print in a run of
// their own. The clock is reprint.test.ts's.
const NOW = new Date("2026-09-21T16:00:00Z");
const LATER = new Date("2026-09-21T17:00:00Z");
const NEXT_DAY = new Date("2026-09-22T16:00:00Z");
const DAY_AFTER = new Date("2026-09-23T16:00:00Z");
const LATE = new Date("2026-09-24T16:00:00Z");

let conn: DuckDBConnection;
let instance: Awaited<ReturnType<typeof createMemoryDb>>["instance"];
let ash: number;
let birch: number;
let cora: number;
let ashSample: number;
let birchSample: number;

async function person(display: string, given: string, family: string): Promise<number> {
  const [[id]] = (await rows(
    conn,
    `INSERT INTO person (display_name, given_name, family_name) VALUES ('${display}', '${given}', '${family}') RETURNING entity_id`,
  )) as [[number]];
  return id;
}
const count = async (sql: string): Promise<number> => Number(((await rows(conn, sql)) as [[bigint]])[0][0]);
const specimenOf = async (sampleId: number, n: number): Promise<number> =>
  ((await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${sampleId} AND specimen_number = ${n}`)) as [[number]])[0][0];
const requestOf = async (specimenId: number): Promise<number> =>
  ((await rows(conn, `SELECT entity_id FROM reprint_request WHERE specimen_id = ${specimenId} ORDER BY entity_id DESC LIMIT 1`)) as [[number]])[0][0];
const takenBy = async (runId: number): Promise<number[]> =>
  ((await rows(conn, `SELECT reprint_request_id FROM printed_label WHERE print_run_id = ${runId} AND reprint_request_id IS NOT NULL ORDER BY 1`)) as [number][]).map(
    ([id]) => Number(id),
  );
const by = (personId: number, now: Date) => ({ personId, now });
const queueOf = async (requestId: number) =>
  rows(conn, `SELECT person_id FROM reprint_queue_person WHERE reprint_request_id = ${requestId}`);

/** Ash's sample of two and Birch's of two, printed in one first run. */
beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
  ash = await person("Ada Ash", "Ada", "Ash");
  birch = await person("Bo Birch", "Bo", "Birch");
  cora = await person("Cy Cora", "Cy", "Cora");
  ashSample = await insertCleanSample(conn, { collector_id: String(ash), specimen_count: "2" });
  birchSample = await insertCleanSample(conn, { collector_id: String(birch), specimen_count: "2", sample_number: "'9'" });
  const first = (await prepareRun(conn, { atlasId: null, personId: ash, now: NOW }))!.printRunId;
  await approveRun(conn, first, by(ash, NOW));
  await markPrinted(conn, first, by(ash, LATER));
});

describe("marking a reprint to print myself", () => {
  it("sends it to the marker and queues it for them in the same write", async () => {
    const one = await specimenOf(birchSample, 1);
    expect(await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" })).toMatchObject({
      requested: 1,
      toSomeoneElse: 1,
    });
    const request = await requestOf(one);
    expect(await rows(conn, `SELECT send_to_person_id FROM reprint_request WHERE entity_id = ${request}`)).toEqual([[cora]]);
    expect(await queueOf(request)).toEqual([[cora]]);
    expect(await rows(conn, `SELECT person_id, reprint_request_id, decided_by, sample_id FROM print_queue_event`)).toEqual([[cora, request, cora, null]]);
    expect(await rows(conn, `SELECT queue_person_id FROM pending_reprint_queue`)).toEqual([[cora]]);
  });

  it("writes no queue event for the other choices", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: { personId: cora } });
    expect(await count("SELECT count(*) FROM print_queue_event")).toBe(0);
  });

  it("writes nothing for a specimen that cannot be marked", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(ash, NEXT_DAY) });
    const refused = await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PrintRunRefused);
    expect(await count("SELECT count(*) FROM print_queue_event")).toBe(0);
  });
});

describe("moving waiting reprints into a queue and back", () => {
  it("leaves the request as it was and puts it in the queue, then back in the program's run", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(ash, NEXT_DAY), reason: "damaged", note: "wet" });
    const request = await requestOf(one);
    const before = await rows(conn, `SELECT * FROM reprint_request WHERE entity_id = ${request}`);

    expect(await moveReprintsToQueue(conn, [request], { toPersonId: cora, decidedBy: cora, now: NEXT_DAY })).toEqual({ moved: 1, taken: 0, alreadyThere: 0, inOthersQueue: 0, elsewhere: 0, samplesMoved: 0, noLabels: 0, notReleased: 0, inRun: 0 });
    expect(await queueOf(request)).toEqual([[cora]]);
    expect(await rows(conn, `SELECT * FROM reprint_request WHERE entity_id = ${request}`)).toEqual(before);
    // Moving it where it already is writes nothing.
    expect(await moveReprintsToQueue(conn, [request], { toPersonId: cora, decidedBy: cora, now: NEXT_DAY })).toEqual({ moved: 0, taken: 0, alreadyThere: 1, inOthersQueue: 0, elsewhere: 0, samplesMoved: 0, noLabels: 0, notReleased: 0, inRun: 0 });
    expect(await count("SELECT count(*) FROM print_queue_event")).toBe(1);
    // The program's run does not take it.
    expect(await count("SELECT count(*) FROM print_scope_reprint")).toBe(0);
    expect(await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER })).toBeNull();

    expect(await moveReprintsToQueue(conn, [request], { toPersonId: null, decidedBy: ash, now: DAY_AFTER })).toEqual({ moved: 1, taken: 0, alreadyThere: 0, inOthersQueue: 0, elsewhere: 0, samplesMoved: 0, noLabels: 0, notReleased: 0, inRun: 0 });
    expect(await queueOf(request)).toEqual([]);
    expect(await count("SELECT count(*) FROM print_scope_reprint")).toBe(1);
    expect(await rows(conn, `SELECT * FROM reprint_request WHERE entity_id = ${request}`)).toEqual(before);
    const run = (await prepareRun(conn, { atlasId: null, personId: ash, now: LATE }))!;
    expect(await takenBy(run.printRunId)).toEqual([request]);
    // Once a run has taken it, it is no longer waiting, and moving it writes nothing.
    expect(await moveReprintsToQueue(conn, [request], { toPersonId: null, decidedBy: ash })).toEqual({ moved: 0, taken: 1, alreadyThere: 0, inOthersQueue: 0, elsewhere: 0, samplesMoved: 0, noLabels: 0, notReleased: 0, inRun: 0 });
  });

  it("leaves alone a request a run has taken or that was withdrawn", async () => {
    const [one, two] = [await specimenOf(birchSample, 1), await specimenOf(birchSample, 2)];
    await requestReprint(conn, { specimenIds: [one, two] }, { ...by(ash, NEXT_DAY) });
    const [r1, r2] = [await requestOf(one), await requestOf(two)];
    await withdrawReprint(conn, { specimenId: two }, by(ash, NEXT_DAY));
    await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER });
    expect(await moveReprintsToQueue(conn, [r1, r2], { toPersonId: cora, decidedBy: cora, now: LATE })).toEqual({ moved: 0, taken: 2, alreadyThere: 0, inOthersQueue: 0, elsewhere: 0, samplesMoved: 0, noLabels: 0, notReleased: 0, inRun: 0 });
    expect(await count("SELECT count(*) FROM print_queue_event")).toBe(0);
  });

  it("does not take a reprint out of another person's queue, and says so", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(ash, NEXT_DAY) });
    const request = await requestOf(one);
    await moveReprintsToQueue(conn, [request], { toPersonId: ash, decidedBy: ash, now: NEXT_DAY });
    expect(await moveReprintsToQueue(conn, [request], { toPersonId: cora, decidedBy: cora, now: DAY_AFTER })).toEqual({ moved: 0, taken: 0, alreadyThere: 0, inOthersQueue: 1, elsewhere: 0, samplesMoved: 0, noLabels: 0, notReleased: 0, inRun: 0 });
    expect(await queueOf(request)).toEqual([[ash]]);
    expect(await count("SELECT count(*) FROM print_queue_event")).toBe(1);
    // Putting it back in the regular run is allowed from anyone's queue, as a hand-back is.
    expect(await moveReprintsToQueue(conn, [request], { toPersonId: null, decidedBy: cora, now: DAY_AFTER })).toMatchObject({ moved: 1 });
  });

  it("hands a queue back only while the reprints are still in it", async () => {
    const [one, two, three] = [await specimenOf(birchSample, 1), await specimenOf(birchSample, 2), await specimenOf(ashSample, 1)];
    for (const s of [one, two, three]) await requestReprint(conn, { specimenId: s }, { ...by(ash, NEXT_DAY), sendTo: "collector" });
    const [r1, r2, r3] = [await requestOf(one), await requestOf(two), await requestOf(three)];
    await moveReprintsToQueue(conn, [r1, r2, r3], { toPersonId: cora, decidedBy: cora, now: NEXT_DAY });
    // After the list was read: one was put back by Cora herself, one was taken over by Ash.
    await moveReprintsToQueue(conn, [r1], { toPersonId: null, decidedBy: cora, now: DAY_AFTER });
    await moveReprintsToQueue(conn, [r2], { toPersonId: null, decidedBy: cora, now: DAY_AFTER });
    await moveReprintsToQueue(conn, [r2], { toPersonId: ash, decidedBy: ash, now: LATE });
    const done = await moveReprintsToQueue(conn, [r1, r2, r3], { toPersonId: null, decidedBy: ash, fromPersonId: cora, now: LATE });
    expect(done).toEqual({ moved: 1, taken: 0, alreadyThere: 0, inOthersQueue: 0, elsewhere: 2, samplesMoved: 0, noLabels: 0, notReleased: 0, inRun: 0 });
    expect(await queueOf(r2)).toEqual([[ash]]);
    expect(await queueOf(r3)).toEqual([]);
  });

  it("refuses a person nobody knows, writing nothing", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(ash, NEXT_DAY) });
    const request = await requestOf(one);
    const unknown = await moveReprintsToQueue(conn, [request], { toPersonId: 999999, decidedBy: ash }).catch((e: unknown) => e);
    expect((unknown as PrintRunRefused).refusal).toEqual({ code: "queue_person_unknown", personId: 999999 });
    expect(await count("SELECT count(*) FROM print_queue_event")).toBe(0);
  });

  it("cannot put a sample in a queue: the table holds exactly one of a request and a sample", async () => {
    const both = conn.run(`INSERT INTO print_queue_event (person_id, reprint_request_id, sample_id, decided_by) VALUES (${cora}, 1, 2, ${ash})`);
    await expect(both).rejects.toThrow();
    await expect(conn.run(`INSERT INTO print_queue_event (person_id, decided_by) VALUES (${cora}, ${ash})`)).rejects.toThrow();
  });
});

describe("each reprint is in exactly one run", () => {
  it("shares the printable reprints between the program, an atlas and each person, taking each once", async () => {
    const [[waba]] = (await rows(conn, `SELECT entity_id FROM program WHERE code = 'WaBA'`)) as [[number]];
    await conn.run(`INSERT INTO atlas_printing (atlas_id) VALUES (${waba})`);
    const inWaba = await insertCleanSample(conn, { collector_id: String(birch), atlas_id: String(waba), specimen_count: "2", sample_number: "'8'" });
    const wabaRun = (await prepareRun(conn, { atlasId: waba, personId: ash, now: NOW }))!;
    await approveRun(conn, wabaRun.printRunId, by(ash, NOW));
    await markPrinted(conn, wabaRun.printRunId, by(ash, LATER));
    const dale = await person("Di Dale", "Di", "Dale");

    const spec = {
      program: await specimenOf(ashSample, 1),
      toCora: await specimenOf(ashSample, 2),
      toDale: await specimenOf(birchSample, 1),
      atlas: await specimenOf(inWaba, 1),
      atlasToCora: await specimenOf(inWaba, 2),
    };
    for (const id of Object.values(spec)) await requestReprint(conn, { specimenId: id }, by(ash, NEXT_DAY));
    const req = Object.fromEntries(await Promise.all(Object.entries(spec).map(async ([k, id]) => [k, await requestOf(id)] as const))) as Record<keyof typeof spec, number>;
    await moveReprintsToQueue(conn, [req.toCora, req.atlasToCora], { toPersonId: cora, decidedBy: cora, now: NEXT_DAY });
    await moveReprintsToQueue(conn, [req.toDale], { toPersonId: dale, decidedBy: dale, now: NEXT_DAY });

    const everything = ((await rows(conn, `SELECT reprint_request_id FROM printable_reprint ORDER BY 1`)) as [number][]).map(([id]) => Number(id));
    expect(everything).toHaveLength(5);

    // Each scope's own view and the run that scope prepares agree on what it takes.
    const program = (await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER }))!;
    const atlas = (await prepareRun(conn, { atlasId: waba, personId: ash, now: DAY_AFTER }))!;
    const coras = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: DAY_AFTER }))!;
    const dales = (await prepareRun(conn, { atlasId: null, queuePersonId: dale, personId: dale, now: DAY_AFTER }))!;
    expect(await takenBy(program.printRunId)).toEqual([req.program]);
    expect(await takenBy(atlas.printRunId)).toEqual([req.atlas]);
    expect(await takenBy(coras.printRunId)).toEqual([req.toCora, req.atlasToCora].sort((a, b) => a - b));
    expect(await takenBy(dales.printRunId)).toEqual([req.toDale]);
    const taken = (await Promise.all([program, atlas, coras, dales].map((r) => takenBy(r.printRunId)))).flat().sort((a, b) => a - b);
    expect(taken).toEqual(everything);
    // Nothing is left for any of them.
    expect(await count("SELECT count(*) FROM pending_reprint")).toBe(0);
    expect(await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: LATE })).toBeNull();
  });
});

describe("a run for one person", () => {
  it("freezes no samples and mints nothing, and says whose it is", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    // New work is pending in the program's scope; a person's run leaves it alone.
    const fresh = await insertCleanSample(conn, { collector_id: String(ash), specimen_count: "3", sample_number: "'20'" });
    const mintedBefore = await count("SELECT count(*) FROM minted_field_number");
    const specimensBefore = await count("SELECT count(*) FROM specimen");

    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: DAY_AFTER }))!;
    expect(run).toMatchObject({ labels: 1, reprints: 1, additional: 0, samples: 1 });
    expect(await count("SELECT count(*) FROM minted_field_number")).toBe(mintedBefore);
    expect(await count("SELECT count(*) FROM specimen")).toBe(specimensBefore);
    expect(await rows(conn, `SELECT person_id FROM print_run_person WHERE print_run_id = ${run.printRunId}`)).toEqual([[cora]]);
    expect(await rows(conn, `SELECT atlas_id FROM print_run WHERE entity_id = ${run.printRunId}`)).toEqual([[null]]);
    // The new sample still waits for the program's run.
    expect(await rows(conn, `SELECT sample_id FROM pending_print_sample`)).toEqual([[fresh]]);
    expect(await rows(conn, `SELECT 1 FROM print_run_state WHERE print_run_id = ${run.printRunId} AND label_count = 1 AND reprint_count = 1`)).toEqual([[1]]);
    // Ordinary runs have no such row.
    expect(await count("SELECT count(*) FROM print_run_person")).toBe(1);
  });

  it("takes nothing from another person's queue, and nothing when its own is empty", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    expect(await prepareRun(conn, { atlasId: null, queuePersonId: ash, personId: ash, now: DAY_AFTER })).toBeNull();
    expect(await count("SELECT count(*) FROM print_run")).toBe(1);
  });

  it("refuses an atlas and a person together, writing nothing", async () => {
    const [[waba]] = (await rows(conn, `SELECT entity_id FROM program WHERE code = 'WaBA'`)) as [[number]];
    const refused = await prepareRun(conn, { atlasId: waba, queuePersonId: cora, personId: cora, now: DAY_AFTER }).catch((e: unknown) => e);
    expect((refused as PrintRunRefused).refusal).toEqual({ code: "queue_and_atlas" });
    expect(await count("SELECT count(*) FROM print_run")).toBe(1);
  });

  it("puts the reprint back when the run is canceled, still in the same queue", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: DAY_AFTER }))!;
    await cancelRun(conn, run.printRunId, by(cora, DAY_AFTER));
    expect(await count("SELECT count(*) FROM print_scope_reprint")).toBe(0);
    const again = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: LATE }))!;
    expect(again.labels).toBe(1);
  });
});

describe("marking a run for one person printed", () => {
  const printed = async (runId: number) => {
    await approveRun(conn, runId, by(cora, DAY_AFTER));
    await markPrinted(conn, runId, by(cora, LATE));
    return (await rows(conn, `SELECT printed_by, printed_at = mailed_at, mailed_by FROM print_run WHERE entity_id = ${runId}`))[0];
  };

  it("also marks it mailed when every label goes to the person", async () => {
    const [mine, theirs] = [await specimenOf(birchSample, 1), await specimenOf(ashSample, 1)];
    // Goes to Cora, chosen at marking; and a label of Cora's own sample, going to its collector.
    await requestReprint(conn, { specimenId: mine }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    await conn.run(`UPDATE sample_collector SET person_id = ${cora} WHERE sample_id = ${ashSample}`);
    await requestReprint(conn, { specimenId: theirs }, { ...by(ash, NEXT_DAY), sendTo: "collector" });
    await moveReprintsToQueue(conn, [await requestOf(theirs)], { toPersonId: cora, decidedBy: cora, now: NEXT_DAY });
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: DAY_AFTER }))!;
    expect(await runKeptByPrinter(conn, run.printRunId)).toBe(true);
    expect(await printed(run.printRunId)).toEqual([cora, true, cora]);
    expect(await rows(conn, `SELECT state FROM print_run_state WHERE print_run_id = ${run.printRunId}`)).toEqual([["mailed"]]);
  });

  it("keeps the mailed step when any label goes to someone else", async () => {
    const [mine, birchs] = [await specimenOf(birchSample, 1), await specimenOf(birchSample, 2)];
    await requestReprint(conn, { specimenId: mine }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    // Cora prints this one, but it goes to Birch, its collector.
    await requestReprint(conn, { specimenId: birchs }, { ...by(ash, NEXT_DAY), sendTo: "collector" });
    await moveReprintsToQueue(conn, [await requestOf(birchs)], { toPersonId: cora, decidedBy: cora, now: NEXT_DAY });
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: DAY_AFTER }))!;
    expect(await runKeptByPrinter(conn, run.printRunId)).toBe(false);
    expect(await printed(run.printRunId)).toEqual([cora, null, null]);
    expect(await rows(conn, `SELECT state FROM print_run_state WHERE print_run_id = ${run.printRunId}`)).toEqual([["printed"]]);
    await markMailed(conn, run.printRunId, by(cora, LATE));
    expect(await rows(conn, `SELECT state FROM print_run_state WHERE print_run_id = ${run.printRunId}`)).toEqual([["mailed"]]);
  });

  it("keeps the mailed step when another admin marks a person's run printed", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: DAY_AFTER }))!;
    // Every label goes to Cora, but Ash prints it: the labels still have to reach her.
    expect(await runKeptByPrinter(conn, run.printRunId, ash)).toBe(false);
    expect(await runKeptByPrinter(conn, run.printRunId, cora)).toBe(true);
    await approveRun(conn, run.printRunId, by(ash, DAY_AFTER));
    await markPrinted(conn, run.printRunId, by(ash, LATE));
    expect(await rows(conn, `SELECT mailed_at FROM print_run WHERE entity_id = ${run.printRunId}`)).toEqual([[null]]);
    expect(await rows(conn, `SELECT count(*) FROM print_run_kept_by_printer`)).toEqual([[0n]]);
    expect(await rows(conn, `SELECT state FROM print_run_state WHERE print_run_id = ${run.printRunId}`)).toEqual([["printed"]]);
  });

  it("keeps the mailed step of a run with no person", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(ash, NEXT_DAY), sendTo: { personId: ash } });
    const run = (await prepareRun(conn, { atlasId: null, personId: ash, now: DAY_AFTER }))!;
    expect(await runKeptByPrinter(conn, run.printRunId)).toBe(false);
    await approveRun(conn, run.printRunId, by(ash, DAY_AFTER));
    await markPrinted(conn, run.printRunId, by(ash, LATE));
    expect(await rows(conn, `SELECT mailed_at FROM print_run WHERE entity_id = ${run.printRunId}`)).toEqual([[null]]);
  });
});

describe("the print queue shows what cannot print yet, and why", () => {
  it("lists a queued reprint that is held by a flag, withdrawn or already answered, beside one that is waiting", async () => {
    const [held, waiting, withdrawn] = [await specimenOf(ashSample, 1), await specimenOf(birchSample, 1), await specimenOf(birchSample, 2)];
    for (const id of [held, waiting, withdrawn]) await requestReprint(conn, { specimenId: id }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    const [heldRequest, waitingRequest, withdrawnRequest] = [await requestOf(held), await requestOf(waiting), await requestOf(withdrawn)];
    await conn.run(`INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${ashSample}, 'check the bottle', ${ash})`);
    await withdrawReprint(conn, { specimenId: withdrawn }, by(cora, NEXT_DAY));
    const status = async () =>
      Object.fromEntries(
        ((await rows(conn, `SELECT reprint_request_id, status FROM print_queue WHERE person_id = ${cora}`)) as [number, string][]).map(([id, s]) => [Number(id), s]),
      );
    expect(await status()).toEqual({ [heldRequest]: "held", [waitingRequest]: "waiting", [withdrawnRequest]: "withdrawn" });
    // The run takes the one that can print; the held one stays held, shown with its reason, and is not lost.
    const run = (await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: DAY_AFTER }))!;
    expect(run.labels).toBe(1);
    expect(await status()).toEqual({ [heldRequest]: "held", [waitingRequest]: "answered", [withdrawnRequest]: "withdrawn" });
    // Once the hold is lifted it prints in the next run.
    await conn.run(`DELETE FROM sample_hold`);
    expect(await status()).toEqual({ [heldRequest]: "waiting", [waitingRequest]: "answered", [withdrawnRequest]: "withdrawn" });
    expect((await prepareRun(conn, { atlasId: null, queuePersonId: cora, personId: cora, now: LATE }))!.labels).toBe(1);
  });

  it("holds a queued reprint whose sample is waiting for its elevation, and counts it as not ready", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    expect(await rows(conn, `SELECT status FROM print_queue`)).toEqual([["waiting"]]);
    // A moved point leaves the elevation empty until the nightly reads it again.
    await conn.run(`UPDATE sample_location SET elevation_m = NULL, elevation_source_id = NULL, elevation_latitude = NULL, elevation_longitude = NULL WHERE sample_id = ${birchSample}`);
    expect(await rows(conn, `SELECT count(*) FROM sample_elevation_pending WHERE sample_id = ${birchSample}`)).toEqual([[1n]]);
    expect(await rows(conn, `SELECT status FROM print_queue`)).toEqual([["held"]]);
  });

  it("derives each queue row's status from one read of the printable reprints, as the print_queue view does", async () => {
    const one = await specimenOf(birchSample, 1);
    const two = await specimenOf(birchSample, 2);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    await requestReprint(conn, { specimenId: two }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    await conn.run(`UPDATE sample_location SET elevation_m = NULL, elevation_source_id = NULL, elevation_latitude = NULL, elevation_longitude = NULL WHERE sample_id = ${birchSample}`);
    const db = createKysely(instance);
    const printable = await readPrintableReprints(db);
    const viaView = await rows(conn, `SELECT reprint_request_id, status FROM print_queue ORDER BY 1`);
    const derived = (await personQueue(db, cora, printable)).rows.map((r) => [r.reprint_request_id, r.status]).sort((a, b) => Number(a[0]) - Number(b[0]));
    expect(derived).toEqual(viaView.map(([id, status]) => [Number(id), status]));
    expect(derived.length).toBe(2);
    expect((await queueSummaries(db, printable))[0]).toMatchObject({ waiting: 0, held: 2 });
  });

  it("shows a label with no field number as held", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    await conn.run(`UPDATE specimen SET field_number = NULL WHERE entity_id = ${one}`);
    expect(await rows(conn, `SELECT status, field_number FROM print_queue`)).toEqual([["held", null]]);
  });

  it("builds a queue only from the events: a request moved away is in no queue", async () => {
    const one = await specimenOf(birchSample, 1);
    await requestReprint(conn, { specimenId: one }, { ...by(cora, NEXT_DAY), sendTo: "print_myself" });
    await moveReprintsToQueue(conn, [await requestOf(one)], { toPersonId: null, decidedBy: cora, now: DAY_AFTER });
    expect(await count("SELECT count(*) FROM print_queue")).toBe(0);
    // Several requests in one call.
    const [a, b] = [await specimenOf(ashSample, 1), await specimenOf(ashSample, 2)];
    await requestReprints(conn, [{ target: { specimenIds: [a, b] }, sendTo: "print_myself" }], { personId: cora, now: LATE });
    expect(await count(`SELECT count(*) FROM print_queue WHERE person_id = ${cora}`)).toBe(2);
  });
});
