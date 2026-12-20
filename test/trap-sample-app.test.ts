import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { deriveAreas } from "../src/derive-area.js";
import { createKysely } from "../src/db.js";
import { duckdbReader } from "../src/person-change.js";
import { recordSampleChanges } from "../src/sample-change.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTestGazetteer, createMemoryDb, CURRENT_SEASON, insertCleanSample, rows, scratchPaths, SETTLED_SEASON, storedSampleChanges, useLateInSeason } from "./helpers.js";

// The trap form refuses a day after today, and these fixtures date samples in the middle of the season (beeline-3vs.13).
useLateInSeason();

/**
 * Entering and editing a trap sample through the app (beeline-3vs.2): who
 * reaches the form, a refused save keeping what was typed, and the sample
 * page offering the edit.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const ORIGIN = "http://localhost:3054";

async function trapApp() {
  const { instance, conn } = await createMemoryDb();
  const person = async (name: string) =>
    ((await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`))[0]![0] as number);
  const people = {
    trapper: await person("Tess Trapper"),
    otherTrapper: await person("Otto Other"),
    netter: await person("Ned Netter"),
    staffer: await person("Sam Staff"),
  };
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${people.staffer})`);
  await insertCleanSample(conn, { kind: "'trap'", protocol: "'vane trap'", sample_number: "'OBAS-00657'", collector_id: String(people.trapper), atlas_id: "(SELECT entity_id FROM program WHERE code = 'OBA')" });
  await insertCleanSample(conn, { kind: "'net'", collector_id: String(people.netter) });
  await insertCleanSample(conn, { kind: "'trap'", protocol: "'pan trap'", sample_number: "'OBAS-00600'", collector_id: String(people.otherTrapper) });
  const db = createKysely(instance);
  const paths = await scratchPaths();
  // What the nightly does: find the areas against a gazetteer and stamp each sample's place from its point.
  const gazetteerPath = join(await mkdtemp(join(tmpdir(), "trap-sample-gazetteer-")), "gazetteer.duckdb");
  const stamp = async () => {
    await buildTestGazetteer(gazetteerPath, "build-trap");
    await deriveAreas(conn, gazetteerPath, { stampCounties: true });
  };
  const as = (who: keyof typeof people) => {
    const app = createApp({
      ...paths,
      db,
      config: { environment: "sandbox" as const, origin: ORIGIN },
      inat: unusedInat,
      resolveSession: async () => ({ personId: people[who], login: who, iconUrl: null }),
      conn,
      printConn: conn,
    });
    const post = (path: string, body: URLSearchParams) => app.request(path, { method: "POST", headers: { origin: ORIGIN }, body });
    return { app, post };
  };
  return { conn, as, paths, stamp };
}

const entry = (over: Record<string, string> = {}) => {
  const body = new URLSearchParams({
    sample_number: "OBAS-00658",
    date_start: `${CURRENT_SEASON}-06-16`,
    date_end: `${CURRENT_SEASON}-07-12`,
    method: "vane trap",
    trap_count: "6",
    specimen_count: "0",
    latitude: "42.005",
    longitude: "-118.592",
    uncertainty: "5",
    country: "USA",
    state_province: "OR",
    county: "Malheur",
    locality: "Fields-Denio N",
    program: "OBA",
    ...over,
  });
  body.append("collector", "Tess Trapper");
  body.append("collector", "");
  body.append("collector", "");
  return body;
};

describe("entering a trap sample", () => {
  it("is offered to staff and to people who have collected trap samples, and nobody else", async () => {
    const { as } = await trapApp();
    for (const who of ["staffer", "trapper"] as const) {
      const listing = await (await as(who).app.request("/samples")).text();
      expect(listing, who).toContain(`href="/trap-samples/new"`);
      const form = await as(who).app.request("/trap-samples/new");
      expect(form.status, who).toBe(200);
      // The next number in Oregon's series is filled in.
      expect(await form.text(), who).toContain(`value="OBAS-00658"`);
    }
    const netter = as("netter");
    expect(await (await netter.app.request("/samples")).text()).not.toContain(`href="/trap-samples/new"`);
    expect((await netter.app.request("/trap-samples/new")).status).toBe(404);
    expect((await netter.post("/trap-samples/new", entry())).status).toBe(404);
  });

  it("writes the sample and goes to its page, which offers the edit", async () => {
    const { as, conn } = await trapApp();
    const trapper = as("trapper");
    const res = await trapper.post("/trap-samples/new", entry());
    expect(res.status).toBe(302);
    const location = res.headers.get("location")!;
    expect(location).toMatch(/^\/samples\/\d+$/);
    const id = Number(location.split("/")[2]);
    expect(await rows(conn, `SELECT sample_number, kind, sampling_effort FROM sample WHERE entity_id = ${id}`)).toEqual([
      ["OBAS-00658", "trap", "6 vane traps"],
    ]);
    const page = await (await trapper.app.request(location)).text();
    expect(page).toContain(`href="/samples/${id}/trap"`);
    // Staff edit its locality on that form, not the correction form for old Beeline records.
    expect(await (await as("staffer").app.request(location)).text()).not.toContain(`action="/samples/${id}/locality"`);
    // Somebody who may not enter trap samples is not offered the edit.
    expect(await (await as("netter").app.request(location)).text()).not.toContain(`/samples/${id}/trap`);
  });

  const old = { date_start: `${SETTLED_SEASON}-06-16`, date_end: `${SETTLED_SEASON}-07-12`, specimen_count: "4", latitude: "44.50", longitude: "-123.60" };
  const idOf = (res: Response) => Number(res.headers.get("location")!.split("/")[2]);

  it("releases a settled season's sample when staff enter it, which prints once the nightly has placed it, and not when a trapper does", async () => {
    const { as, conn, stamp } = await trapApp();
    const byStaff = idOf(await as("staffer").post("/trap-samples/new", entry({ ...old })));
    const byTrapper = idOf(await as("trapper").post("/trap-samples/new", entry({ ...old, sample_number: "OBAS-00659" })));
    // An active season's sample prints without one, but staff entering it write one all the
    // same, so it still prints if it settles on 1 March before a run takes it.
    const active = idOf(await as("staffer").post("/trap-samples/new", entry({ sample_number: "OBAS-00661", specimen_count: "4" })));
    expect(await rows(conn, `SELECT sample_id, action FROM sample_print_release_event ORDER BY sample_id`)).toEqual([
      [byStaff, "release"],
      [active, "release"],
    ]);
    // The entered sample follows its point for county and state, so it waits for the nightly's stamp.
    const pendingIds = async () =>
      (await rows(conn, `SELECT sample_id FROM pending_print_sample WHERE sample_id IN (${byStaff}, ${byTrapper}, ${active})`)).map(([id]) => id as number).sort((x, y) => x - y);
    expect(await pendingIds()).toEqual([active]);
    expect(await rows(conn, `SELECT county FROM sample WHERE entity_id = ${byStaff}`)).toEqual([["Malheur"]]);
    // The nightly finds the areas and stamps: the point is in Benton County, and the sample prints.
    await stamp();
    expect(await rows(conn, `SELECT county FROM sample WHERE entity_id IN (${byStaff}, ${byTrapper}) ORDER BY entity_id`)).toEqual([["Benton"], ["Malheur"]]);
    expect(await pendingIds()).toEqual([byStaff, active].sort((x, y) => x - y));
  });

  it("shows staff a note on the form that saving a settled season's sample releases its labels, an edit's note only about a new count, and shows it to nobody else", async () => {
    const { as } = await trapApp();
    const entering = en.trapSample.releasesLabelsNew;
    // The blank form shows staff the note from the start, before any dates are typed,
    // since a first save that succeeds goes straight to the sample.
    const blank = async (who: "staffer" | "trapper") => (await as(who).app.request("/trap-samples/new")).text();
    expect(await blank("staffer")).toContain(entering);
    expect(await blank("trapper")).not.toContain(entering);
    // A save with no latitude comes back to the form, still with the note, whatever its season.
    const posted = async (who: "staffer" | "trapper", over: Record<string, string>) =>
      (await as(who).post("/trap-samples/new", entry({ ...over, latitude: "" }))).text();
    expect(await posted("staffer", old)).toContain(entering);
    expect(await posted("staffer", { date_start: `${CURRENT_SEASON}-06-16` })).toContain(entering);
    expect(await posted("trapper", old)).not.toContain(entering);
    // The edit form promises a release only for a new count, never for any save.
    const id = idOf(await as("trapper").post("/trap-samples/new", entry({ ...old, sample_number: "OBAS-00662" })));
    const editing = en.trapSample.releasesLabelsEdit.replaceAll("'", "&#39;");
    const form = async (who: "staffer" | "trapper") => (await as(who).app.request(`/samples/${id}/trap`)).text();
    expect(await form("staffer")).toContain(editing);
    expect(await form("staffer")).not.toContain(entering);
    expect(await form("trapper")).not.toContain(editing);
  });

  it("releases a settled season's sample when staff change its count on the form, and not when they leave it", async () => {
    const { as, conn } = await trapApp();
    const staff = as("staffer");
    const events = async (id: number) => rows(conn, `SELECT count(*) FROM sample_print_release_event WHERE sample_id = ${id}`);
    // Entered by a trapper: held back until staff say otherwise.
    const id = idOf(await as("trapper").post("/trap-samples/new", entry({ ...old })));
    expect(await events(id)).toEqual([[0n]]);
    // A staff save that leaves the count alone writes nothing, whatever else it changes.
    expect((await staff.post(`/samples/${id}/trap`, entry({ ...old, locality: "Elsewhere" }))).status).toBe(302);
    expect(await events(id)).toEqual([[0n]]);
    expect((await staff.post(`/samples/${id}/trap`, entry({ ...old, specimen_count: "9" }))).status).toBe(302);
    expect(await events(id)).toEqual([[1n]]);
    // A trapper editing their own sample's count releases nothing.
    const other = idOf(await as("trapper").post("/trap-samples/new", entry({ ...old, sample_number: "OBAS-00660" })));
    expect((await as("trapper").post(`/samples/${other}/trap`, entry({ ...old, sample_number: "OBAS-00660", specimen_count: "9" }))).status).toBe(302);
    expect(await events(other)).toEqual([[0n]]);
  });

  it("refuses a save with what was wrong, keeping what was typed", async () => {
    const { as, conn } = await trapApp();
    const res = await as("staffer").post("/trap-samples/new", entry({ sample_number: "OBAS-00657", latitude: "" }));
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("Sample number OBAS-00657 is already used by another sample in Oregon Bee Atlas.");
    expect(body).toContain("A latitude in decimal degrees is needed.");
    expect(body).toContain(`value="Fields-Denio N"`);
    expect(await rows(conn, `SELECT count(*)::INTEGER FROM sample_entry`)).toEqual([[0]]);
  });

  it("edits an entered sample from the same form", async () => {
    const { as, conn } = await trapApp();
    const staff = as("staffer");
    const id = Number((await staff.post("/trap-samples/new", entry())).headers.get("location")!.split("/")[2]);
    const form = await (await staff.app.request(`/samples/${id}/trap`)).text();
    expect(form).toContain(`value="Tess Trapper"`);
    const saved = await staff.post(`/samples/${id}/trap`, entry({ specimen_count: "42" }));
    expect(saved.status).toBe(302);
    expect(await rows(conn, `SELECT specimen_count FROM sample WHERE entity_id = ${id}`)).toEqual([[42]]);
  });

  it("lets another trapper enter samples but not edit this one", async () => {
    const { as } = await trapApp();
    const id = Number((await as("trapper").post("/trap-samples/new", entry())).headers.get("location")!.split("/")[2]);
    const other = as("otherTrapper");
    expect((await other.app.request("/trap-samples/new")).status).toBe(200);
    expect(await (await other.app.request(`/samples/${id}`)).text()).not.toContain(`/samples/${id}/trap`);
    expect((await other.app.request(`/samples/${id}/trap`)).status).toBe(404);
    expect((await other.post(`/samples/${id}/trap`, entry({ specimen_count: "9" }))).status).toBe(404);
  });

  it("does not open an imported sample in the trap form", async () => {
    const { as, conn } = await trapApp();
    const [[imported]] = (await rows(conn, `SELECT entity_id FROM sample WHERE sample_number = 'OBAS-00657'`)) as [[number]];
    expect((await as("staffer").app.request(`/samples/${imported}/trap`)).status).toBe(404);
  });

  // beeline-3vs.5: the listing's Edit link and Place pencil used to go to the
  // correction form for old Beeline records, which an entered sample cannot use.
  it("lets whoever entered a sample edit it, even once they no longer qualify to enter new ones", async () => {
    const { as, conn } = await trapApp();
    const id = Number((await as("trapper").post("/trap-samples/new", entry())).headers.get("location")!.split("/")[2]);
    // Tess is no longer on any trap sample, this one included; she entered it.
    await conn.run(`DELETE FROM sample_collector WHERE person_id = (SELECT entity_id FROM person WHERE display_name = 'Tess Trapper') AND sample_id <> ${id}`);
    const otto = new URLSearchParams(entry());
    otto.delete("collector");
    otto.append("collector", "Otto Other");
    expect((await as("staffer").post(`/samples/${id}/trap`, otto)).status).toBe(302);
    const tess = as("trapper");
    expect((await tess.app.request("/trap-samples/new")).status).toBe(404);
    expect((await tess.app.request(`/samples/${id}/trap`)).status).toBe(200);
  });

  it("keeps the form's link on an entered sample an observation was later linked to", async () => {
    const { as, conn } = await trapApp();
    const staff = as("staffer");
    const id = Number((await staff.post("/trap-samples/new", entry())).headers.get("location")!.split("/")[2]);
    await conn.run(`UPDATE sample SET inat_observation_id = 4242 WHERE entity_id = ${id}`);
    const listing = await (await staff.app.request("/samples?scope=all")).text();
    expect(listing).toContain("inaturalist.org/observations/4242");
    expect(listing).toContain(`href="/samples/${id}/trap"`);
  });

  it("enters the sample in its history under whoever entered it, and a renumbering under whoever renumbered it", async () => {
    // Until beeline-7r0g neither was recorded: the next nightly entered the
    // new sample under nobody's name, and a renumbered one as a second
    // sample arriving, cut off from what was recorded under its old number.
    const { as, conn, paths } = await trapApp();
    const trapper = as("trapper");
    // A store that was built, as production's was, so the history believes
    // the ids it keeps (the store's identity is its first migration's instant).
    await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    // The pass the app makes when it starts, which a test's app does not.
    await recordSampleChanges(duckdbReader(conn), { log: paths.sampleChangesPath, state: paths.sampleStatePath }, { source: "reconcile" });
    const id = Number((await trapper.post("/trap-samples/new", entry())).headers.get("location")!.split("/")[2]);
    const made = await storedSampleChanges(conn);
    expect(made.length).toBeGreaterThan(0);
    expect(made.every((e) => e.author === "trapper" && e.old_value === "" && e.sample_number === "OBAS-00658")).toBe(true);

    const saved = await as("staffer").post(`/samples/${id}/trap`, entry({ sample_number: "OBAS-00659", trap_count: "8" }));
    expect(saved.status).toBe(302);
    const after = (await storedSampleChanges(conn)).slice(made.length);
    expect(after.map((e) => [e.sample_number, e.field, e.old_value, e.new_value, e.author])).toEqual([
      ["OBAS-00658", "sampling_effort", "6 vane traps", "8 vane traps", "staffer"],
      ["OBAS-00658", "trap_count", "6", "8", "staffer"],
      ["OBAS-00658", "sample_number", "OBAS-00658", "OBAS-00659", "staffer"],
    ]);
  });

  it("credits the entry and a later save to the person who typed them, by id as well as by login (beeline-3vs.13)", async () => {
    const { as, conn, paths } = await trapApp();
    await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    await recordSampleChanges(duckdbReader(conn), { log: paths.sampleChangesPath, state: paths.sampleStatePath }, { source: "reconcile" });
    const made = await as("trapper").post("/trap-samples/new", entry());
    const id = Number(made.headers.get("location")!.split("/")[2]);
    const [trapper, staffer] = (await rows(conn, `SELECT entity_id FROM person WHERE display_name IN ('Tess Trapper', 'Sam Staff') ORDER BY display_name DESC`)).map((r) => r[0] as number);
    const entered = await storedSampleChanges(conn);
    expect(entered.length).toBeGreaterThan(0);
    expect(entered.every((e) => e.author === "trapper" && e.author_person_id === trapper)).toBe(true);
    expect((await as("staffer").post(`/samples/${id}/trap`, entry({ trap_count: "8" }))).status).toBe(302);
    const saved = (await storedSampleChanges(conn)).slice(entered.length);
    expect(saved.length).toBeGreaterThan(0);
    expect(saved.every((e) => e.author === "staffer" && e.author_person_id === staffer)).toBe(true);
  });

  it("refuses a day after today on the form and keeps what was typed (beeline-3vs.13)", async () => {
    const { as, conn } = await trapApp();
    const sooner = await as("trapper").post("/trap-samples/new", entry({ sample_number: "OBAS-00700", date_start: "2999-06-16", date_end: "2999-07-12" }));
    expect(sooner.status).toBe(400);
    const html = await sooner.text();
    expect(html).toContain("The traps cannot have been set after today.");
    expect(html).toContain("The traps cannot have been collected after today.");
    expect(html).toContain(`value="OBAS-00700"`);
    expect(await rows(conn, `SELECT count(*)::INTEGER FROM sample WHERE sample_number = 'OBAS-00700'`)).toEqual([[0]]);
  });

  it("links an entered sample's row to its own form, and changes its place directly", async () => {
    const { as, conn } = await trapApp();
    const staff = as("staffer");
    const id = Number((await staff.post("/trap-samples/new", entry())).headers.get("location")!.split("/")[2]);
    const listing = await (await staff.app.request("/samples?scope=all")).text();
    expect(listing).toContain(`href="/samples/${id}/trap"`);
    expect(listing).not.toContain(`href="/samples/${id}/edit"`);
    expect(listing).toContain(`action="/samples/${id}/place"`);
    // A collector writes any name, as on the form.
    const moved = await as("trapper").post(`/samples/${id}/place`, new URLSearchParams({ locality: "Denio Junction", back: "/samples" }));
    expect(moved.status).toBe(302);
    expect(await rows(conn, `SELECT locality FROM sample WHERE entity_id = ${id}`)).toEqual([["Denio Junction"]]);
    // Blank clears it.
    await as("trapper").post(`/samples/${id}/place`, new URLSearchParams({ locality: "", back: "/samples" }));
    expect(await rows(conn, `SELECT locality FROM sample WHERE entity_id = ${id}`)).toEqual([[null]]);
    await as("trapper").post(`/samples/${id}/place`, new URLSearchParams({ locality: "Denio Junction", back: "/samples" }));
    // Somebody who is neither staff, its collector nor its enterer cannot.
    const refused = await as("otherTrapper").post(`/samples/${id}/place`, new URLSearchParams({ locality: "Elsewhere", back: "/samples" }));
    expect(refused.status).toBe(404);
    expect(await rows(conn, `SELECT locality FROM sample WHERE entity_id = ${id}`)).toEqual([["Denio Junction"]]);
  });
});

// beeline-3vs.12: Andony asked for the program on the form (GitHub #174). Peter, 2026-12-17: every program offered to
// everyone, blank until the person has chosen one and then their last choice, and the choice stands whatever the state.
describe("the program a trap sample is collected for", () => {
  const programOf = (conn: Awaited<ReturnType<typeof trapApp>>["conn"], id: number) =>
    rows(conn, `SELECT p.code, pe.display_name FROM sample_atlas sa JOIN program p ON p.entity_id = sa.atlas_id LEFT JOIN person pe ON pe.entity_id = sa.assigned_by WHERE sa.sample_id = ${id}`);
  const selected = (code: string) => `<option value="${code}" selected="">`;
  const idOf = (res: Response) => Number(res.headers.get("location")!.split("/")[2]);

  it("is blank on a first entry and refused blank, then starts at the person's last choice", async () => {
    const { as } = await trapApp();
    const trapper = as("trapper");
    const first = await (await trapper.app.request("/trap-samples/new")).text();
    expect(first).toContain(selected(""));
    expect(first).toContain(`<option value="BLM">BLM surveys</option>`);
    const refused = await trapper.post("/trap-samples/new", entry({ program: "" }));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("Choose the program this sample was collected for.");
    expect((await trapper.post("/trap-samples/new", entry({ program: "BLM" }))).status).toBe(302);
    expect(await (await trapper.app.request("/trap-samples/new")).text()).toContain(selected("BLM"));
    // Someone else's choice is not theirs.
    expect(await (await as("staffer").app.request("/trap-samples/new")).text()).toContain(selected(""));
  });

  it("refuses a program that is not listed", async () => {
    const { as } = await trapApp();
    const res = await as("trapper").post("/trap-samples/new", entry({ program: "XYZ" }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Choose one of the listed programs.");
  });

  it("is written as assigned by whoever chose it, and stays when the state changes", async () => {
    const { as, conn } = await trapApp();
    const id = idOf(await as("trapper").post("/trap-samples/new", entry({ program: "BLM" })));
    expect(await programOf(conn, id)).toEqual([["BLM", "Tess Trapper"]]);
    // A Washington point keeps the program chosen; the form shows it.
    expect((await as("staffer").post(`/samples/${id}/trap`, entry({ program: "BLM", state_province: "WA" }))).status).toBe(302);
    expect(await programOf(conn, id)).toEqual([["BLM", "Tess Trapper"]]);
    expect(await (await as("trapper").app.request(`/samples/${id}/trap`)).text()).toContain(selected("BLM"));
  });

  it("is changed on the edit form, assigned then by whoever changed it", async () => {
    const { as, conn } = await trapApp();
    const id = idOf(await as("trapper").post("/trap-samples/new", entry()));
    expect(await programOf(conn, id)).toEqual([["OBA", "Tess Trapper"]]);
    expect((await as("staffer").post(`/samples/${id}/trap`, entry({ program: "NWR" }))).status).toBe(302);
    expect(await programOf(conn, id)).toEqual([["NWR", "Sam Staff"]]);
  });

  it("holds a series number to the program chosen, not the state's", async () => {
    const { as } = await trapApp();
    // OBAS-00657 is the Oregon Bee Atlas's; under the BLM surveys the series is another one.
    expect((await as("staffer").post("/trap-samples/new", entry({ sample_number: "OBAS-00657" }))).status).toBe(400);
    expect((await as("staffer").post("/trap-samples/new", entry({ sample_number: "OBAS-00657", program: "BLM" }))).status).toBe(302);
  });
});
