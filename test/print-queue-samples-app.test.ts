import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { createKysely } from "../src/db.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * A sample's labels in a print queue, end to end (beeline-h35m.2): the sample
 * page's control, the queue on /print-runs, the run, and the hand-back.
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

const text = (s: string) => s.replaceAll("'", "&#39;");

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
  const flagged = await insertCleanSample(conn, { collector_id: String(ash), specimen_count: "2", sample_number: "'2'", county: "'Benton'" });
  const dir = await mkdtemp(join(tmpdir(), "beeline-print-queue-samples-"));
  dirs.push(dir);
  const paths = await scratchPaths();
  const people = { lead, other, ash };
  const appFor = (who: keyof typeof people) =>
    createApp({
      ...paths,
      db: createKysely(instance),
      config: { environment: "sandbox" as const, origin: ORIGIN, idealLogic: {} as never },
      inat: unusedInat,
      resolveSession: async () => ({ personId: people[who], login: who, iconUrl: null }),
      printConn: conn,
      printRunsDir: dir,
    });
  const post = (app: ReturnType<typeof appFor>, path: string, body: Record<string, string> = {}) =>
    app.request(path, { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams(body) });
  return { appFor, post, conn, lead, other, ash, sample, flagged };
}

describe("a sample's labels in a print queue, in the app", () => {
  it("offers the control to staff on the sample page, queues it, and says whose queue it is in to everyone", async () => {
    const { appFor, post, conn, lead, sample } = await queueApp();
    const t = en.record.sample.printQueue;
    const page = await (await appFor("lead").request(`/samples/${sample}`)).text();
    expect(page).toContain(text(t.hint));
    expect(page).toContain(t.button);
    // Not offered to a person who is not staff.
    const volunteer = await (await appFor("ash").request(`/samples/${sample}`)).text();
    expect(volunteer).not.toContain(t.button);
    expect(volunteer).not.toContain(text(t.hint));

    const done = await post(appFor("lead"), "/print-queue/move", { to: "me", sample: String(sample), back: `/samples/${sample}` });
    expect(done.status).toBe(302);
    // The page it comes back to carries what the move did, so a press that changes nothing says why.
    expect(done.headers.get("location")).toMatch(new RegExp(`^/samples/${sample}\\?moved=0&.*samples=1`));
    expect(await rows(conn, `SELECT person_id FROM sample_queue_person`)).toEqual([[lead]]);
    const queued = await (await appFor("lead").request(`/samples/${sample}`)).text();
    expect(queued).toContain(text(t.mine));
    expect(queued).toContain(t.back);
    expect(queued).not.toContain(t.button);
    // Another admin is told whose it is and offered nothing to take it.
    const others = await (await appFor("other").request(`/samples/${sample}`)).text();
    expect(others).toContain(text(t.others("Lee Lead")));
    expect(others).not.toContain(t.button);
    expect(others).not.toContain(t.back);
    // Everyone who can read the sample is told whose run prints it, with no button.
    const reader = await (await appFor("ash").request(`/samples/${sample}`)).text();
    expect(reader).toContain(text(t.readOnly("Lee Lead")));
    expect(reader).not.toContain(t.back);
    // A refused move from the other admin writes nothing, and the sample page says why.
    const refused = await post(appFor("other"), "/print-queue/move", { to: "me", sample: String(sample), back: `/samples/${sample}` });
    expect(await rows(conn, `SELECT person_id FROM sample_queue_person`)).toEqual([[lead]]);
    expect(await (await appFor("other").request(refused.headers.get("location")!)).text()).toContain("in another person");
    // And it goes back from the page.
    await post(appFor("lead"), "/print-queue/move", { to: "program", sample: String(sample), back: `/samples/${sample}` });
    expect(await rows(conn, `SELECT person_id FROM sample_queue_person`)).toEqual([]);
    // A way back that already carries sample counts loses them when this move moved no sample,
    // so the notice never reports a move that did not happen.
    const again = await post(appFor("lead"), "/print-queue/move", { to: "program", sample: String(sample), back: `/samples/${sample}?samples=5&inrun=2` });
    expect(again.headers.get("location")).not.toMatch(/[?&](samples|inrun)=/);
  });

  it("lists the queued sample on /print-runs with the labels waiting, and one that cannot print with its reason", async () => {
    const { appFor, post, conn, sample, flagged } = await queueApp();
    const app = appFor("lead");
    await post(app, "/print-queue/move", { to: "me", sample: String(sample), back: "/print-runs" });
    await post(app, "/print-queue/move", { to: "me", sample: String(flagged), back: "/print-runs" });
    await conn.run(`INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${flagged}, 'check the bottle', NULL)`);
    const body = await (await app.request("/print-runs")).text();
    expect(body).toContain(`href="/samples/${sample}"`);
    expect(body).toContain("Held back");
    expect(body).toContain("Cannot print: held by staff.");
    expect(body).toContain(en.printRuns.queue.prepareCount(0, 1));
    // The other admin's line in everyone's queues counts them.
    const everyone = (await (await appFor("other").request("/print-runs")).text()).split(text(en.printRuns.queue.everyone.heading))[1]!;
    expect(everyone).toContain("Lee Lead");
    // The program's run leaves the queued samples alone: both are queued, so nothing is waiting for it.
    expect((await post(appFor("other"), "/print-runs", { atlas_id: "" })).headers.get("location")).toBe("/print-runs?prepared=nothing");
  });

  it("prepares the person's run, which freezes the queued sample, and the queue is then empty", async () => {
    const { appFor, post, conn, sample } = await queueApp();
    const app = appFor("lead");
    await post(app, "/print-queue/move", { to: "me", sample: String(sample), back: "/print-runs" });
    const made = await post(app, "/print-runs", { atlas_id: "queue" });
    expect(made.status).toBe(302);
    const runId = Number(made.headers.get("location")!.split("/").pop());
    expect(await rows(conn, `SELECT count(*) FROM printed_label WHERE print_run_id = ${runId}`)).toEqual([[3n]]);
    expect(await rows(conn, `SELECT count(*) FROM sample_queue_person`)).toEqual([[0n]]);
    const run = await (await app.request(`/print-runs/${runId}`)).text();
    expect(run).toContain(text("Lee Lead's queue"));
    // The queue's section no longer lists it, and says nothing can print.
    const after = await (await app.request("/print-runs")).text();
    expect(after).toContain(en.printRuns.queue.nothingReady);
  });

  it("hands another admin's queue back whole, samples included, and says what moved", async () => {
    const { appFor, post, conn, lead, sample } = await queueApp();
    await post(appFor("lead"), "/print-queue/move", { to: "me", sample: String(sample), back: "/print-runs" });
    const back = await post(appFor("other"), "/print-queue/hand-back", { person_id: String(lead) });
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toContain("samples=1");
    expect(await rows(conn, `SELECT count(*) FROM sample_queue_person`)).toEqual([[0n]]);
    const shown = await (await appFor("other").request(back.headers.get("location")!)).text();
    expect(shown).toContain(text(en.printRuns.queue.moved(0, 0, 0, 0, 0, 1, 0, 0, 0)));
  });

  it("says which samples were not moved, and why", async () => {
    const { appFor, post, sample } = await queueApp();
    await post(appFor("other"), "/print-queue/move", { to: "me", sample: String(sample), back: "/print-runs" });
    const refused = await post(appFor("lead"), "/print-queue/move", { to: "me", sample: String(sample), back: "/print-runs" });
    expect(refused.headers.get("location")).toContain("others=1");
    const page = await (await appFor("lead").request(refused.headers.get("location")!)).text();
    expect(page).toContain("in another person");
    expect(en.printRuns.queue.moved(0, 0, 0, 0, 0, 0, 1, 1, 1)).toContain("no label waiting");
  });
});
