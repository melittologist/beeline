import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { createKysely } from "../src/db.js";
import { approveRun, markPrinted } from "../src/print-run.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * Print queues end to end (beeline-h35m): marking a reprint to print
 * yourself, moving waiting reprints into and out of a queue, preparing a run
 * from one, and the state of that run once it has printed.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const ORIGIN = "http://localhost:3054";
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function queueApp() {
  const { instance, conn } = await createMemoryDb();
  const person = async (name: string, admin = false) => {
    const [given, family] = name.split(" ");
    const [[id]] = (await rows(
      conn,
      `INSERT INTO person (display_name, given_name, family_name) VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`,
    )) as [[number]];
    if (admin) await conn.run(`INSERT INTO person_admin (person_id) VALUES (${id})`);
    return id;
  };
  const ash = await person("Ada Ash");
  const lead = await person("Lee Lead", true);
  const other = await person("Sam Staff", true);
  const sample = await insertCleanSample(conn, { collector_id: String(ash), specimen_count: "3", county: "'Benton'" });
  const dir = await mkdtemp(join(tmpdir(), "beeline-print-queue-"));
  dirs.push(dir);
  const db = createKysely(instance);
  const paths = await scratchPaths();
  const people = { lead, other, ash };
  const appFor = (who: keyof typeof people) =>
    createApp({
      ...paths,
      db,
      // A client that is never asked: only whether Beeline holds a key decides if the run page offers the addresses.
      config: { environment: "sandbox" as const, origin: ORIGIN, idealLogic: {} as never },
      inat: unusedInat,
      resolveSession: async () => ({ personId: people[who], login: who, iconUrl: null }),
      printConn: conn,
      printRunsDir: dir,
    });
  const post = (app: ReturnType<typeof appFor>, path: string, body: Record<string, string> = {}) =>
    app.request(path, { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams(body) });
  // The sample's labels print in the program's run first, so its specimens can be reprinted.
  const first = await post(appFor("lead"), "/print-runs", { atlas_id: "" });
  expect(first.status).toBe(302);
  const runId = Number(first.headers.get("location")!.split("/").pop());
  await approveRun(conn, runId, { personId: lead });
  await markPrinted(conn, runId, { personId: lead });
  const specimens = ((await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${sample} ORDER BY specimen_number`)) as [number][]).map(([id]) => Number(id));
  return { appFor, post, conn, db, lead, other, ash, specimens, sample, firstRun: runId };
}

describe("print queues in the app", () => {
  it("offers printing the labels yourself on the decide page, and queues them for you", async () => {
    const { appFor, post, conn, lead, specimens, sample } = await queueApp();
    const app = appFor("lead");
    const decide = await (await app.request(`/specimens/reprint/decide?specimen=${specimens[0]}&back=/specimens/${specimens[0]}`)).text();
    expect(decide).toContain(`<input type="radio" name="send_to_active" value="print"/>`);
    expect(decide).toContain("Me, and I will print them myself");

    const done = await post(app, "/specimens/reprint", { back: `/specimens/${specimens[0]}`, send_to_active: "print", specimen_active: String(specimens[0]) });
    expect(done.status).toBe(302);
    expect(await rows(conn, `SELECT send_to_person_id FROM reprint_request`)).toEqual([[lead]]);
    expect(await rows(conn, `SELECT person_id FROM reprint_queue_person`)).toEqual([[lead]]);
    const result = await (await app.request(done.headers.get("location")!)).text();
    expect(result).toContain("It is in your print queue, for you to print.");
    expect(result).toContain(`href="/print-runs"`);
    // Everyone who can see the sample is told whose run prints it, not "the next print run".
    expect(await (await appFor("ash").request(`/samples/${sample}`)).text()).toContain("reprint in Lee Lead&#39;s print queue");
  });

  it("shows the queue on /print-runs, a queued reprint that cannot print with its reason, and everyone's queue", async () => {
    const { appFor, post, conn, specimens, sample } = await queueApp();
    const app = appFor("lead");
    await post(app, "/specimens/reprint", { back: "/specimens", send_to_active: "print", specimen_active: String(specimens[0]) });
    await post(appFor("other"), "/specimens/reprint", { back: "/specimens", send_to_active: "print", specimen_active: String(specimens[1]) });
    await conn.run(`INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${sample}, 'check the bottle', NULL)`);
    const body = await (await app.request("/print-runs")).text();
    expect(body).toContain("Your print queue");
    expect(body).toContain("Held back");
    expect(body).toContain("Cannot print: held by staff.");
    expect(body).not.toContain("Prepare a run of my print queue");
    // Only the lead's own reprint is in the lead's list; the other admin's queue is in the count of everyone's.
    expect(body).toContain("Everyone&#39;s print queues");
    const everyone = body.slice(body.indexOf("Everyone&#39;s print queues"));
    expect(everyone).toContain("Lee Lead");
    expect(everyone).toContain("Sam Staff");
    // The Prepare form offers the lead's own queue, with nothing printable now.
    expect(body).toContain("Nothing in your print queue can print yet.");
    await conn.run(`UPDATE specimen SET field_number = NULL WHERE entity_id = ${specimens[0]}`);
    expect(await (await app.request("/print-runs")).text()).toContain("Cannot print: held by staff and no field number.");
    await conn.run(`UPDATE specimen SET field_number = '26999999' WHERE entity_id = ${specimens[0]}`);
    await conn.run(`DELETE FROM sample_hold`);
    expect(await (await app.request("/print-runs")).text()).toContain("1 reprint is ready to print.");
  });

  it("leaves a withdrawn reprint out of the queue's list", async () => {
    const { appFor, post, conn, specimens } = await queueApp();
    const app = appFor("lead");
    await post(app, "/specimens/reprint", { back: "/specimens", send_to_active: "print", specimen_active: String(specimens[0]) });
    expect(await (await app.request("/print-runs")).text()).toContain(`/specimens/${specimens[0]}`);
    await conn.run(`UPDATE reprint_request SET withdrawn_at = current_timestamp, withdrawn_by = requested_by`);
    const body = await (await app.request("/print-runs")).text();
    const mine = body.slice(body.indexOf("Your print queue"), body.indexOf("Everyone&#39;s print queues"));
    expect(mine).not.toContain(`/specimens/${specimens[0]}`);
    expect(mine).not.toContain("Request taken back");
  });

  it("says a queued reprint waiting for its elevation is held until the run reads it, and still offers the run", async () => {
    const { appFor, post, conn, specimens } = await queueApp();
    const app = appFor("lead");
    await post(app, "/specimens/reprint", { back: "/specimens", send_to_active: "print", specimen_active: String(specimens[0]) });
    await conn.run(`DELETE FROM sample_hold`);
    expect(await (await app.request("/print-runs")).text()).toContain("1 reprint is ready to print.");
    await conn.run(`UPDATE sample_location SET elevation_m = NULL, elevation_source_id = NULL, elevation_latitude = NULL, elevation_longitude = NULL`);
    expect(await rows(conn, `SELECT count(*) > 0 FROM sample_elevation_pending`)).toEqual([[true]]);
    const body = await (await app.request("/print-runs")).text();
    expect(body).toContain("Held for now: its elevation is read when the run is prepared.");
    expect(body).toContain("Prepare a run of my print queue");
    expect(body).toContain("1 reprint is ready to print.");
  });

  it("moves a waiting reprint into your queue and back, from the specimen page and from the list", async () => {
    const { appFor, post, conn, lead, specimens } = await queueApp();
    const app = appFor("lead");
    await post(app, "/specimens/reprint", { back: "/specimens", send_to_active: "collector", specimen_active: String(specimens[0]) });
    const [[request]] = (await rows(conn, `SELECT entity_id FROM reprint_request`)) as [[number]];

    const page = await (await app.request(`/specimens/${specimens[0]}`)).text();
    expect(page).toContain("Print it myself");
    expect(page).not.toContain("Put it back in the program");
    const moved = await post(app, "/print-queue/move", { request: String(request), to: "me", back: `/specimens/${specimens[0]}` });
    expect(moved.headers.get("location")).toBe(`/specimens/${specimens[0]}`);
    expect(await rows(conn, `SELECT person_id FROM reprint_queue_person`)).toEqual([[lead]]);
    const queued = await (await app.request(`/specimens/${specimens[0]}`)).text();
    expect(queued).toContain("It is in your print queue, so you print it in your own print run");
    expect(queued).toContain("Put it back in the regular print run");
    // The request is as it was: still going to the collector.
    expect(await rows(conn, `SELECT send_to_person_id FROM reprint_request`)).toEqual([[null]]);

    const back = await post(app, "/print-queue/move", { request: String(request), to: "program", back: "/print-runs" });
    expect(back.headers.get("location")).toBe("/print-runs?moved=1&taken=0&there=0&others=0&elsewhere=0");
    expect(await rows(conn, `SELECT count(*) FROM reprint_queue_person`)).toEqual([[0n]]);
    const list = await (await app.request(back.headers.get("location")!)).text();
    expect(list).toContain("1 reprint was moved.");
    expect(list).toContain("Reprints waiting for the regular print run");
    // Moving to the same place again is counted, not an error.
    const again = await post(app, "/print-queue/move", { request: String(request), to: "program", back: "/print-runs" });
    expect(again.headers.get("location")).toBe("/print-runs?moved=0&taken=0&there=1&others=0&elsewhere=0");
    // A volunteer cannot move one.
    expect((await post(appFor("ash"), "/print-queue/move", { request: String(request), to: "me" })).status).toBe(403);
  });

  it("does not take a reprint out of another admin's queue, and the specimen page says whose it is", async () => {
    const { appFor, post, conn, specimens } = await queueApp();
    await post(appFor("other"), "/specimens/reprint", { back: "/specimens", send_to_active: "print", specimen_active: `${specimens[0]}` });
    const [[request]] = (await rows(conn, `SELECT entity_id FROM reprint_request`)) as [[number]];
    const page = await (await appFor("lead").request(`/specimens/${specimens[0]}`)).text();
    expect(page).toContain("Sam Staff&#39;s print queue");
    expect(page).not.toContain("Print it myself");
    expect(page).toContain("Put it back in the regular print run");
    const refused = await post(appFor("lead"), "/print-queue/move", { request: String(request), to: "me", back: "/print-runs" });
    expect(refused.headers.get("location")).toBe("/print-runs?moved=0&taken=0&there=0&others=1&elsewhere=0");
    expect(await (await appFor("lead").request(refused.headers.get("location")!)).text()).toContain("in another person&#39;s print queue");
    expect(await rows(conn, `SELECT count(*) FROM print_queue_event`)).toEqual([[1n]]);
  });

  it("hands another admin's abandoned queue back to the program's run", async () => {
    const { appFor, post, conn, specimens } = await queueApp();
    await post(appFor("other"), "/specimens/reprint", { back: "/specimens", send_to_active: "print", specimen_active: `${specimens[0]}` });
    expect(await rows(conn, `SELECT count(*) FROM print_scope_reprint`)).toEqual([[0n]]);
    const [[person]] = (await rows(conn, `SELECT person_id FROM reprint_queue_person`)) as [[number]];
    const handed = await post(appFor("lead"), "/print-queue/hand-back", { person_id: String(person) });
    expect(handed.headers.get("location")).toBe("/print-runs?moved=1&taken=0&there=0&others=0&elsewhere=0");
    expect(await rows(conn, `SELECT count(*) FROM print_scope_reprint`)).toEqual([[1n]]);
  });

  it("prepares a run from your own queue, which is kept by the printer once printed", async () => {
    const { appFor, post, conn, lead, specimens, firstRun } = await queueApp();
    const app = appFor("lead");
    await post(app, "/specimens/reprint", { back: "/specimens", send_to_active: "print", specimen_active: String(specimens[0]) });
    const mintedBefore = await rows(conn, `SELECT count(*) FROM minted_field_number`);
    const before = await (await app.request("/print-runs")).text();
    expect(before).toContain("Prepare a run of my print queue");
    expect(before).not.toContain("My print queue");
    const prepared = await post(app, "/print-runs", { atlas_id: "queue" });
    expect(prepared.status).toBe(302);
    const runId = Number(prepared.headers.get("location")!.split("/").pop());
    expect(await rows(conn, `SELECT person_id FROM print_run_person WHERE print_run_id = ${runId}`)).toEqual([[lead]]);
    expect(await rows(conn, `SELECT count(*) FROM minted_field_number`)).toEqual(mintedBefore);
    const run = await (await app.request(`/print-runs/${runId}`)).text();
    expect(run).toContain("Lee Lead&#39;s print queue.");
    expect(run).toContain("1 reprint for 1 sample");
    expect(run).not.toContain("after the new ones");

    // The program's run offers the addresses; this one, whose every label goes to its printer, does not.
    expect(await (await app.request(`/print-runs/${firstRun}`)).text()).toContain("Download the mailing addresses (CSV)");
    expect(run).not.toContain("Download the mailing addresses (CSV)");
    expect(run).toContain("there are no addresses to download and nothing to mail");
    await post(app, `/print-runs/${runId}/approve`);
    await post(app, `/print-runs/${runId}/printed`);
    const kept = await (await app.request(`/print-runs/${runId}`)).text();
    expect(kept).toContain("Printed, kept by the printer");
    expect(kept).toContain("Every label in this run goes to the person who printed it, so nothing was posted.");
    expect(kept).not.toContain("Mark mailed");
    expect(kept).not.toContain("This run is finished.");
    const list = await (await app.request("/print-runs")).text();
    expect(list).toContain("Printed, kept by the printer");
    // The specimen page and the labels the API publishes say the printer kept it, though the run counts as mailed.
    expect(await rows(conn, `SELECT state, kept_by_printer FROM specimen_label WHERE print_run_id = ${runId}`)).toEqual([["mailed", true]]);
    expect(await rows(conn, `SELECT DISTINCT kept_by_printer FROM specimen_label WHERE print_run_id = ${firstRun}`)).toEqual([[false]]);
    const specimenPage = await (await app.request(`/specimens/${specimens[0]}`)).text();
    expect(specimenPage).toContain("Printed, kept by the printer");
    expect(specimenPage).toContain("kept by the printer");
    // Nothing waits any more.
    expect(await (await app.request("/print-runs")).text()).toContain("Nothing in your print queue can print yet.");
    expect((await post(app, "/print-runs", { atlas_id: "queue" })).headers.get("location")).toBe("/print-runs?prepared=nothing");
  });
});
