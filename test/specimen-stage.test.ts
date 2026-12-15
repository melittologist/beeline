import type { DuckDBConnection } from "@duckdb/node-api";
import { beforeEach, describe, expect, it } from "vitest";
import { requestAdditionalSpecimens, withdrawAdditionalSpecimens } from "../src/additional-specimens.js";
import { approveRun, cancelRun, markPrinted, prepareRun, requestReprint } from "../src/print-run.js";
import { ALL, EMPTY_QUERY, STAFF_READER, listSamples } from "../src/app/listings.js";
import { createKysely } from "../src/db.js";
import type { Kysely } from "kysely";
import type { Database } from "../src/model.js";
import { createMemoryDb, insertCleanSample, rows, SETTLED_SEASON, markStoredExperts } from "./helpers.js";

// The stage views (beeline-mkvh): where each specimen is now, counted once.
// The clock is print-run.test.ts's, fixed in 2026 so field numbers start at 26000001.
const T1 = new Date("2026-09-21T16:00:00Z");
const T2 = new Date("2026-09-21T17:00:00Z");
const T3 = new Date("2026-09-22T16:00:00Z");

let conn: DuckDBConnection;
let db: Kysely<Database>;
let ash: number;
let seq = 0;

const settled = { date_start: `DATE '${SETTLED_SEASON}-07-14'`, date_end: `DATE '${SETTLED_SEASON}-07-14'` };
const by = (now: Date) => ({ personId: ash, now });

beforeEach(async () => {
  let instance;
  ({ instance, conn } = await createMemoryDb());
  db = createKysely(instance);
  const [[id]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Ada Ash', 'Ada', 'Ash') RETURNING entity_id`)) as [[number]];
  ash = id;
  seq = 0;
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus')`);
});

/** A sample of the given count, trap kind so that a request may be made; a sample of its own number each time. */
const sample = (count: number, over: Record<string, string> = {}) =>
  insertCleanSample(conn, { collector_id: String(ash), kind: "'trap'", specimen_count: String(count), sample_number: `'S${++seq}'`, ...over });

/** Specimens as the old system left them: a row each, no label, so on paper. */
async function imported(sampleId: number, numbers: number[]): Promise<number[]> {
  const ids: number[] = [];
  for (const n of numbers) {
    const [[id]] = (await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, ${n}, 'OLD-${sampleId}-${n}') RETURNING entity_id`)) as [[number]];
    ids.push(id);
  }
  return ids;
}

const determine = async (specimenId: number, expert: boolean, name: string | null = "Ada Ash") => {
  await conn.run(
    `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, determiner_name)
     SELECT ${specimenId}, entity_id, ${expert}, 'worksheet_import', 'Bombus', ${name === null ? "NULL" : `'${name}'`} FROM animal WHERE scientific_name = 'Bombus'`,
  );
  await markStoredExperts(conn);
};

const STAGES = ["expert", "volunteer", "printed", "ready", "awaiting_place", "held_back", "never_printed"] as const;
type Stages = Record<(typeof STAGES)[number], number>;

/**
 * One sample's row of sample_specimen_stage, with only the stages that are not zero. It also holds the Samples listing's
 * read of the same sample equal to the view (beeline-8jj2.4): the page reads sample_specimen_stage_part for its samples
 * and applies the flags it has already read, which saves the view's own read of blocking_sample, and every fixture that
 * asks for a sample's stages here checks the two agree.
 */
async function stages(sampleId: number): Promise<Partial<Stages>> {
  const found = (await rows(conn, `SELECT ${STAGES.join(", ")} FROM sample_specimen_stage WHERE sample_id = ${sampleId}`)) as number[][];
  expect(found).toHaveLength(1);
  const page = await listSamples(db, { ...EMPTY_QUERY, scope: ALL }, ash, STAFF_READER, { ids: [sampleId], withStages: true, withTotal: false });
  const read = page.stages?.get(sampleId);
  expect(read, "the page's read has the sample").toBeDefined();
  expect(STAGES.map((st) => read![st]), "the page's read equals sample_specimen_stage").toEqual(found[0]!.map(Number));
  return Object.fromEntries(STAGES.map((s, i) => [s, Number(found[0]![i])]).filter(([, n]) => n !== 0));
}

/** Specimens in a live run not yet printed with no label on paper: what a run holds that is about to print. */
const IN_RUN = (sampleId: string) => `
  SELECT DISTINCT pl.specimen_id, sp.specimen_number
  FROM printed_label pl
  JOIN print_run r ON r.entity_id = pl.print_run_id AND r.printed_at IS NULL AND r.canceled_at IS NULL
  JOIN specimen sp ON sp.entity_id = pl.specimen_id
  WHERE sp.sample_id = ${sampleId} AND NOT EXISTS (SELECT 1 FROM specimen_on_paper o WHERE o.specimen_id = pl.specimen_id)`;

/**
 * The sum of the stages is the sample's total, plus the outstanding places of an open request (less any the count was
 * raised over, which are in both), plus individuated specimens above the count that no request made. Ready, awaiting_place and held_back make up what waits, except that
 * ready also holds the specimens of a run not yet printed that are not among the places waiting counts (above a count
 * lowered since the run was prepared, or in a season that settled since). And ready is what pending_print_sample counts
 * plus every specimen in a run not yet printed.
 */
async function invariant(sampleId: number) {
  const [[sum, expected, waiting, waits, outside, ready, viaPending]] = (await rows(
    conn,
    `SELECT t.expert + t.volunteer + t.printed + t.ready + t.awaiting_place + t.held_back + t.never_printed,
            (SELECT specimen_total FROM sample_specimen_total WHERE sample_id = s.entity_id)
              + coalesce((SELECT sum(outstanding) FROM additional_specimen_request_state WHERE sample_id = s.entity_id AND state = 'open'), 0)
              + (SELECT count(*) FROM individuated_specimen i
                 WHERE i.sample_id = s.entity_id AND i.specimen_number > s.specimen_count
                   AND NOT EXISTS (SELECT 1 FROM specimen_from_request r WHERE r.specimen_id = i.specimen_id))
              -- A count raised over an open request's places counts them twice, as declared and as the request's.
              - (SELECT count(*) FROM additional_specimen_request_state q, range(q.count_seen + 1, least(s.specimen_count, q.through_place) + 1) AS g(p)
                 WHERE q.sample_id = s.entity_id AND q.state = 'open'
                   AND NOT EXISTS (SELECT 1 FROM individuated_specimen i WHERE i.sample_id = s.entity_id AND i.specimen_number = g.p)),
            coalesce((SELECT waiting FROM sample_labels_waiting WHERE sample_id = s.entity_id), 0),
            t.ready + t.awaiting_place + t.held_back,
            (SELECT count(*) FROM (${IN_RUN("s.entity_id")}) x
             LEFT JOIN (SELECT min(count_seen) AS f, max(through_place) AS th FROM additional_specimen_request_state
                        WHERE sample_id = s.entity_id AND state IN ('open', 'printing')) q ON true
             WHERE NOT ((x.specimen_number <= CASE WHEN EXISTS (SELECT 1 FROM settled_unreleased_sample u WHERE u.sample_id = s.entity_id) THEN 0 ELSE s.specimen_count END
                         AND NOT (x.specimen_number > coalesce(q.f, 0) AND x.specimen_number <= coalesce(q.th, 0)))
                        OR (x.specimen_number > coalesce(q.f, 0) AND x.specimen_number <= coalesce(q.th, 0)))),
            t.ready,
            coalesce((SELECT pending_count FROM pending_print_sample WHERE sample_id = s.entity_id), 0)
              + (SELECT count(*) FROM (${IN_RUN("s.entity_id")}) y)
     FROM sample s JOIN sample_specimen_stage t ON t.sample_id = s.entity_id WHERE s.entity_id = ${sampleId}`,
  )) as [[bigint | number, bigint | number, number, number, bigint | number, number, bigint | number]];
  expect(Number(sum)).toBe(Number(expected));
  expect(Number(waits)).toBe(Number(waiting) + Number(outside));
  expect(Number(ready)).toBe(Number(viaPending));
}

const printAll = async (now = T1, later = T2) => {
  const run = await prepareRun(conn, { atlasId: null, personId: ash, now });
  await approveRun(conn, run!.printRunId, by(now));
  await markPrinted(conn, run!.printRunId, by(later));
  return run!.printRunId;
};

describe("the stages of a specimen on paper", () => {
  it("printed: on paper with no determination", async () => {
    const id = await sample(2);
    await imported(id, [1, 2]);
    expect(await stages(id)).toEqual({ printed: 2 });
    expect(await rows(conn, `SELECT stage FROM specimen_stage WHERE sample_id = ${id}`)).toEqual([["printed"], ["printed"]]);
    await invariant(id);
  });

  it("volunteer: any determination that is not an expert's", async () => {
    const id = await sample(1);
    const [sp] = await imported(id, [1]);
    await determine(sp!, false);
    expect(await stages(id)).toEqual({ volunteer: 1 });
    await invariant(id);
  });

  it("expert: any expert determination", async () => {
    const id = await sample(1);
    const [sp] = await imported(id, [1]);
    await determine(sp!, true);
    expect(await stages(id)).toEqual({ expert: 1 });
    await invariant(id);
  });

  it("a specimen with an expert and a volunteer determination is expert, once", async () => {
    const id = await sample(1);
    const [sp] = await imported(id, [1]);
    await determine(sp!, false);
    await determine(sp!, true);
    await determine(sp!, false);
    expect(await stages(id)).toEqual({ expert: 1 });
    expect(await rows(conn, `SELECT count(*) FROM specimen_stage WHERE sample_id = ${id}`)).toEqual([[1n]]);
    await invariant(id);
  });

  it("a specimen named only by a nomenclatural adjustment is expert, and so is a collector's own", async () => {
    const id = await sample(2);
    const [adjusted, own] = await imported(id, [1, 2]);
    await determine(adjusted!, true, null);
    await conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, nomenclatural_adjustment)
       SELECT 'adj-1', entity_id, true FROM determination WHERE specimen_id = ${adjusted}`,
    );
    await determine(own!, true, "Ada Ash");
    await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${id}, ${ash}, 2) ON CONFLICT DO NOTHING`);
    expect(await stages(id)).toEqual({ expert: 2 });
    await invariant(id);
  });

  it("a determination on a specimen that is not on paper makes no stage", async () => {
    const id = await sample(2);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    const specimens = (await rows(conn, `SELECT specimen_id FROM printed_label WHERE print_run_id = ${run!.printRunId}`)) as [number][];
    expect(specimens).toHaveLength(2);
    await determine(specimens[0]![0], true);
    // A different person, so that Ada Ash's mark does not make this determination an expert's too.
    await conn.run(`INSERT INTO person (display_name) VALUES ('Vera Volunteer')`);
    await determine(specimens[1]![0], false, "Vera Volunteer");
    expect(await rows(conn, `SELECT * FROM specimen_stage WHERE sample_id = ${id}`)).toEqual([]);
    expect(await stages(id)).toEqual({ ready: 2 });
    await invariant(id);
    // Once the run prints, the same two determinations make them expert and volunteer.
    await approveRun(conn, run!.printRunId, by(T1));
    await markPrinted(conn, run!.printRunId, by(T2));
    expect(await stages(id)).toEqual({ expert: 1, volunteer: 1 });
    await invariant(id);
  });
});

describe("the places with no label on paper", () => {
  it("ready: an active sample nothing has printed", async () => {
    const id = await sample(3);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("ready: part of a sample is on paper, the rest waits", async () => {
    const id = await sample(3);
    await imported(id, [1]);
    expect(await stages(id)).toEqual({ printed: 1, ready: 2 });
    await invariant(id);
  });

  it("held_back: a blocking flag holds the labels waiting", async () => {
    const id = await sample(3, { locality: "NULL" });
    expect(await rows(conn, `SELECT count(*) FROM blocking_sample WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ held_back: 3 });
    await invariant(id);
  });

  it("a waived flag does not hold the sample back", async () => {
    const id = await sample(3, { locality: "NULL" });
    const [[rule]] = (await rows(conn, `SELECT rule_name FROM sample_qc_finding WHERE sample_id = ${id}`)) as [[string]];
    // missing_required_field cannot be waived; any waivable blocking rule does the job, so give the sample one.
    expect(rule).toBe("missing_required_field");
    await conn.run(`UPDATE sample SET locality = 'Corvallis' WHERE entity_id = ${id}`);
    await conn.run(`UPDATE sample_location SET coordinate_uncertainty_m = 5000 WHERE sample_id = ${id}`);
    const blocking = (await rows(conn, `SELECT rule_name FROM sample_qc_finding f JOIN qc_rule r ON r.name = f.rule_name AND r.severity = 'blocking' WHERE f.sample_id = ${id}`)) as [string][];
    expect(blocking).toHaveLength(1);
    expect(await stages(id)).toEqual({ held_back: 3 });
    await conn.run(`INSERT INTO sample_qc_waiver (sample_id, rule_name, finding, reason, in_force) VALUES (${id}, '${blocking[0]![0]}', 'x', 'fine', true)`);
    expect(await rows(conn, `SELECT count(*) FROM blocking_sample WHERE sample_id = ${id}`)).toEqual([[0n]]);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("a blocked sample whose labels are already in a prepared run keeps them ready: those print whatever a flag says", async () => {
    const id = await sample(3);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    await conn.run(`UPDATE sample SET locality = NULL WHERE entity_id = ${id}`);
    expect(await rows(conn, `SELECT count(*) FROM blocking_sample WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("a blocked sample with some labels in a prepared run is part ready, part held back", async () => {
    const id = await sample(2);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    await conn.run(`UPDATE sample SET specimen_count = 5, locality = NULL WHERE entity_id = ${id}`);
    expect(await stages(id)).toEqual({ ready: 2, held_back: 3 });
    await invariant(id);
  });

  it("a canceled run's labels are waiting again, counted once", async () => {
    const id = await sample(3);
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    expect(await stages(id)).toEqual({ ready: 3 });
    await cancelRun(conn, run!.printRunId, { personId: ash, now: T2, note: "wrong week" });
    expect(await stages(id)).toEqual({ ready: 3 });
    expect(await rows(conn, `SELECT * FROM specimen_stage WHERE sample_id = ${id}`)).toEqual([]);
    await invariant(id);
    // And a canceled run leaves the sample held back once a flag lands on it.
    await conn.run(`UPDATE sample SET locality = NULL WHERE entity_id = ${id}`);
    expect(await stages(id)).toEqual({ held_back: 3 });
    await invariant(id);
  });

  it("a reprint of a specimen on paper, in a run not yet printed, is not ready", async () => {
    const id = await sample(1);
    await printAll();
    const [[sp]] = (await rows(conn, `SELECT specimen_id FROM specimen_on_paper WHERE sample_id = ${id}`)) as [[number]];
    await requestReprint(conn, { specimenId: sp }, { ...by(T3), reason: "damaged" });
    const run = await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(run).toMatchObject({ reprints: 1 });
    expect(await rows(conn, `SELECT count(*) FROM sample_label_in_progress WHERE sample_id = ${id} AND printing_count = 1`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ printed: 1 });
    await invariant(id);
  });

  it("awaiting_place: a released settled sample the nightly has not placed", async () => {
    const id = await sample(3, settled);
    await conn.run(`INSERT INTO sample_entry (sample_id) VALUES (${id})`);
    expect(await stages(id)).toEqual({ never_printed: 3 });
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${id}, 'release')`);
    expect(await rows(conn, `SELECT count(*) FROM sample_awaiting_place WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ awaiting_place: 3 });
    await invariant(id);
  });

  it("a released settled sample the nightly has placed is ready", async () => {
    const id = await sample(3, settled);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${id}, 'release')`);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });
});

describe("never printed", () => {
  it("a settled sample nobody released: its declared places with no label on paper", async () => {
    const none = await sample(3, settled);
    const some = await sample(3, settled);
    await imported(some, [1]);
    expect(await stages(none)).toEqual({ never_printed: 3 });
    expect(await stages(some)).toEqual({ printed: 1, never_printed: 2 });
    await invariant(none);
    await invariant(some);
  });

  it("a settled sample with every specimen on paper has none", async () => {
    const id = await sample(2, settled);
    await imported(id, [1, 2]);
    expect(await stages(id)).toEqual({ printed: 2 });
    await invariant(id);
  });
});

describe("requests for additional specimens", () => {
  it("an open request on an active sample adds its places as ready", async () => {
    const id = await sample(2);
    await printAll();
    expect(await requestAdditionalSpecimens(conn, { sampleId: id, quantity: 3, seen: 2, note: null, ...by(T3) })).toMatchObject({ ok: true });
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await invariant(id);
    // Once its run is prepared and then printed, the places are specimens on paper.
    await printAll(T3, T3);
    expect(await stages(id)).toEqual({ printed: 5 });
    await invariant(id);
  });

  it("an open request on a settled sample nobody released: its places are ready, and the declared places not on paper are never printed", async () => {
    const id = await sample(2, settled);
    await imported(id, [1]);
    // Raised by hand: asking is refused while a declared place has no specimen.
    await conn.run(`INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by) VALUES (${id}, 3, 2, ${ash})`);
    expect(await rows(conn, `SELECT waiting FROM sample_labels_waiting WHERE sample_id = ${id}`)).toEqual([[3]]);
    expect(await stages(id)).toEqual({ printed: 1, ready: 3, never_printed: 1 });
    await invariant(id);
  });

  it("an open request on a settled sample with every declared place on paper", async () => {
    const id = await sample(2, settled);
    await imported(id, [1, 2]);
    await conn.run(`INSERT INTO additional_specimen_request (sample_id, quantity, count_seen, requested_by) VALUES (${id}, 3, 2, ${ash})`);
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await invariant(id);
  });
});

describe("specimens numbered above the count", () => {
  it("are on paper and add to the sum, which the residual says", async () => {
    const id = await sample(2);
    await imported(id, [1, 2, 3, 4]);
    expect(await stages(id)).toEqual({ printed: 4 });
    await invariant(id);
  });

  it("do not stand in for places of the count not on paper", async () => {
    const id = await sample(3);
    await imported(id, [4, 5]);
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await invariant(id);
  });
});

describe("the view as a whole", () => {
  it("has a row for every sample, zeros and not NULLs, and one stage per specimen on paper", async () => {
    const a = await sample(0);
    const b = await sample(2);
    await imported(b, [1, 2]);
    expect(await stages(a)).toEqual({});
    expect(await rows(conn, `SELECT count(*) FROM sample_specimen_stage`)).toEqual([[2n]]);
    expect(await rows(conn, `SELECT count(*) FROM specimen_stage`)).toEqual([[2n]]);
  });
});

describe("labels in a run not yet printed, whatever has changed since", () => {
  it("a season that settles under a prepared run: its labels are ready, not never printed", async () => {
    const id = await sample(3);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    expect(await stages(id)).toEqual({ ready: 3 });
    // 1 March comes before the run prints.
    await conn.run(`UPDATE sample SET date_start = DATE '${SETTLED_SEASON}-07-14', date_end = DATE '${SETTLED_SEASON}-07-14' WHERE entity_id = ${id}`);
    expect(await rows(conn, `SELECT count(*) FROM settled_unreleased_sample WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("a release withdrawn under a prepared run: its labels are ready, not never printed", async () => {
    const id = await sample(3, settled);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${id}, 'release')`);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${id}, 'withdraw')`);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("a count lowered under a prepared run: every label in the run is ready, the specimens above the count included", async () => {
    const id = await sample(3);
    await prepareRun(conn, { atlasId: null, personId: ash, now: T1 });
    await conn.run(`UPDATE sample SET specimen_count = 1 WHERE entity_id = ${id}`);
    expect(await rows(conn, `SELECT waiting FROM sample_labels_waiting WHERE sample_id = ${id}`)).toEqual([[1]]);
    expect(await stages(id)).toEqual({ ready: 3 });
    await invariant(id);
  });

  it("a sample both awaiting its place and blocked shows its places as awaiting a place", async () => {
    const id = await sample(3, { ...settled, locality: "NULL" });
    await conn.run(`INSERT INTO sample_entry (sample_id) VALUES (${id})`);
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${id}, 'release')`);
    expect(await rows(conn, `SELECT count(*) FROM sample_awaiting_place WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await rows(conn, `SELECT count(*) FROM blocking_sample WHERE sample_id = ${id}`)).toEqual([[1n]]);
    expect(await stages(id)).toEqual({ awaiting_place: 3 });
    await invariant(id);
  });
});

describe("more requests for additional specimens", () => {
  it("a request whose run is prepared, on a settled sample nobody released: its places are ready, none is never printed", async () => {
    const id = await sample(2, settled);
    await imported(id, [1, 2]);
    expect((await requestAdditionalSpecimens(conn, { sampleId: id, quantity: 3, seen: 2, note: null, ...by(T3) })).ok).toBe(true);
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await prepareRun(conn, { atlasId: null, personId: ash, now: T3 });
    expect(await rows(conn, `SELECT state FROM additional_specimen_request_state WHERE sample_id = ${id}`)).toEqual([["printing"]]);
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await invariant(id);
  });

  it("a count raised over an open request's places leaves those places the request's", async () => {
    const id = await sample(2);
    await printAll();
    await requestAdditionalSpecimens(conn, { sampleId: id, quantity: 3, seen: 2, note: null, ...by(T3) });
    await conn.run(`UPDATE sample SET specimen_count = 4 WHERE entity_id = ${id}`);
    expect(await stages(id)).toEqual({ printed: 2, ready: 3 });
    await invariant(id);
  });

  it("a count set to 0 under an open request holds the request's places back: the sample will not print them", async () => {
    const id = await sample(2);
    await printAll();
    await requestAdditionalSpecimens(conn, { sampleId: id, quantity: 3, seen: 2, note: null, ...by(T3) });
    await conn.run(`UPDATE sample SET specimen_count = 0 WHERE entity_id = ${id}`);
    expect(await rows(conn, `SELECT waiting FROM sample_labels_waiting WHERE sample_id = ${id}`)).toEqual([[3]]);
    expect(await stages(id)).toEqual({ printed: 2, held_back: 3 });
    await invariant(id);
  });

  it("a withdrawn request leaves no places", async () => {
    const id = await sample(2);
    await printAll();
    const asked = (await requestAdditionalSpecimens(conn, { sampleId: id, quantity: 3, seen: 2, note: null, ...by(T3) })) as { requestId: number };
    expect(await withdrawAdditionalSpecimens(conn, { requestId: asked.requestId, ...by(T3) })).toMatchObject({ ok: true });
    expect(await stages(id)).toEqual({ printed: 2 });
    await invariant(id);
  });

  it("a covered request, its places numbered by something other than a run for it, leaves no places", async () => {
    const id = await sample(2);
    await printAll();
    const asked = (await requestAdditionalSpecimens(conn, { sampleId: id, quantity: 2, seen: 2, note: null, ...by(T3) })) as { requestId: number };
    await imported(id, [3, 4]);
    expect(await rows(conn, `SELECT state FROM additional_specimen_request_state WHERE request_id = ${asked.requestId}`)).toEqual([["covered"]]);
    expect(await stages(id)).toEqual({ printed: 4 });
    await invariant(id);
  });
});
