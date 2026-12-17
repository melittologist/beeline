import { en } from "../src/app/messages/en.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import { afterEach, describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { loadDashboard } from "../src/app/dashboard.js";
import { createKysely } from "../src/db.js";
import { sha256 } from "../src/label-pdf.js";
import { reprintResult, runPdf, specimenLabels } from "../src/app/print-runs.js";
import { withPrintRunLock } from "../src/print-run.js";
import { tinyTiff } from "./tiff.js";
import { createMemoryDb, insertCleanSample, CURRENT_SEASON, rows, scratchPaths, SETTLED_SEASON } from "./helpers.js";

/**
 * The print-run screens end to end (beeline-1kb.2, beeline-1kb.4): prepare
 * from the form, proof the run page, download the sheets, walk the states,
 * and see the result on a volunteer's sample and specimen pages.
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

async function printApp(signedInAs: "ash" | "staffer" = "staffer") {
  const { instance, conn } = await createMemoryDb();
  const person = async (name: string) => {
    const [given, family] = name.split(" ");
    const [[id]] = (await rows(
      conn,
      `INSERT INTO person (display_name, given_name, family_name) VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`,
    )) as [[number]];
    return id;
  };
  const ash = await person("Ada Ash");
  const birch = await person("Bo Birch");
  const staffer = await person("Sam Staff");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staffer})`);
  // The fixture's default county is the literal 'BentonCo'; a real one is bare.
  const ashSample = await insertCleanSample(conn, {
    collector_id: String(ash),
    specimen_count: "3",
    county: "'Benton'",
    atlas_id: `(SELECT entity_id FROM program WHERE code = 'OBA')`,
  });
  const birchSample = await insertCleanSample(conn, {
    collector_id: String(birch),
    specimen_count: "1",
    sample_number: "'2'",
    county: "NULL",
  });
  const dir = await mkdtemp(join(tmpdir(), "beeline-print-runs-"));
  dirs.push(dir);
  const people = { ash, staffer };
  const db = createKysely(instance);
  const paths = await scratchPaths();
  /** The same store, seen by somebody else. */
  const appFor = (who: "ash" | "staffer", extra: Partial<Parameters<typeof createApp>[0]> = {}) =>
    createApp({
      ...paths,
      db,
      config: { environment: "sandbox" as const, origin: ORIGIN },
      inat: unusedInat,
      resolveSession: async () => ({ personId: people[who], login: who, iconUrl: null }),
      printConn: conn,
      printRunsDir: dir,
      ...extra,
    });
  const app = appFor(signedInAs);
  const post = (path: string, body: Record<string, string> = {}) =>
    app.request(path, { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams(body) });
  return { app, appFor, conn, instance, db, post, dir, paths, ash, birch, ashSample, birchSample };
}

/**
 * The first number the store's first run minted, which must be the floor of
 * the year that run was prepared in. The app numbers by its own clock, so that
 * is 26000001 in 2026 and 27000001 in 2027; the year is read off the run's
 * prepared_at, in Pacific time as nextFieldNumber reads it, rather than off
 * the test's clock, which could cross New Year between the two.
 */
async function firstFieldNumber(conn: DuckDBConnection): Promise<string> {
  const [[first, preparedAt]] = (await rows(
    conn,
    `SELECT (SELECT min(field_number) FROM minted_field_number), (SELECT min(prepared_at) FROM print_run)`,
  )) as [[string, { micros: bigint }]];
  const year = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "2-digit" }).format(
    new Date(Number(preparedAt.micros / 1000n)),
  );
  expect(first).toBe(`${year}000001`);
  return first;
}

/** The texts of the buttons that submit the form posting to /specimens/reprint, however its attributes are ordered. */
function submitButtons(html: string): string[] {
  const form = html.match(/<form\b[^>]*\baction="\/specimens\/reprint"[^>]*>[\s\S]*?<\/form>/);
  expect(form, "the form posting to /specimens/reprint").not.toBeNull();
  const buttons = [...form![0].matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
    .filter((b) => !/\btype="(?!submit")/.test(b[1]!))
    .map((b) => b[2]!.trim());
  const inputs = [...form![0].matchAll(/<input\b[^>]*\btype="submit"[^>]*>/g)].map((i) => i[0]);
  return [...buttons, ...inputs];
}

describe("the print-run screens", () => {
  it("are staff tools: gated, and in the menu only for an admin", async () => {
    const volunteer = await printApp("ash");
    expect((await volunteer.app.request("/print-runs")).status).toBe(403);
    expect((await volunteer.post("/print-runs")).status).toBe(403);
    const staff = await printApp();
    const body = await (await staff.app.request("/print-runs")).text();
    expect(body).toContain(`href="/print-runs"`);
    expect(body).toContain("No print runs yet.");
    // The Prepare form says what it will take before anyone presses it.
    expect(body).toContain("Everyone Oregon prints for — 4 labels for 2 samples waiting");
    // No atlas prints its own labels, so no atlas is a scope of its own.
    expect(body).not.toContain("Oregon Bee Atlas —");
    expect(body).not.toContain("Washington Bee Atlas —");
    // The hint names the atlases Oregon prints for as people write them: WABA, not the code WaBA (beeline-uiar).
    expect(body).toContain(en.printRuns.prepare.programCovers(["OBA", "WABA", "BCBA", "ID", "NM"]).replaceAll("'", "&#39;"));
    await staff.conn.run(`INSERT INTO atlas_printing SELECT entity_id FROM program WHERE code = 'WaBA'`);
    const flagged = await (await staff.app.request("/print-runs")).text();
    expect(flagged).toContain("Washington Bee Atlas — nothing waiting");
    expect(flagged).not.toContain("Oregon Bee Atlas —");
  });

  // beeline-l3w7: the boot refuses a store holding fewer numbers than the
  // mark, so every run that mints has to raise it.
  it("raises the registry mark when a run is prepared", async () => {
    const { post, paths } = await printApp();
    await expect(readFile(paths.registryMarkPath, "utf8")).rejects.toThrow();
    expect((await post("/print-runs")).status).toBe(302);
    const mark = JSON.parse(await readFile(paths.registryMarkPath, "utf8"));
    expect(mark).toMatchObject({ print_run: 1, minted_field_number: 4 });
    expect(String(mark.highest_field_number)).toMatch(/^\d{2}000004$/);
  });

  // Raised before the commit, so a mark that cannot be written refuses the
  // run instead of letting it commit with the mark behind it.
  it("refuses to prepare a run when the registry mark cannot be written", async () => {
    const { post, paths, conn } = await printApp();
    await mkdir(paths.registryMarkPath);
    expect((await post("/print-runs")).status).toBe(500);
    expect(await rows(conn, `SELECT count(*) FROM print_run`)).toEqual([[0n]]);
    expect(await rows(conn, `SELECT count(*) FROM minted_field_number`)).toEqual([[0n]]);
  });

  it("refuses a run scoped to an atlas that does not print its own labels, in words", async () => {
    const { conn, post } = await printApp();
    const [[oba]] = (await rows(conn, `SELECT entity_id FROM program WHERE code = 'OBA'`)) as [[number]];
    const refused = await post("/print-runs", { atlas_id: String(oba) });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("that atlas does not print its own labels");
    expect(Number(((await rows(conn, "SELECT count(*) FROM print_run")) as [[bigint]])[0][0])).toBe(0);
  });

  it("prepares, proofs, downloads, and walks prepared → approved → printed → mailed", async () => {
    const { app, conn, post, dir, ashSample, birchSample } = await printApp();

    const prepared = await post("/print-runs", { atlas_id: "" });
    expect(prepared.status).toBe(302);
    const runPath = prepared.headers.get("location")!;
    expect(runPath).toMatch(/^\/print-runs\/\d+$/);

    let page = await (await app.request(runPath)).text();
    expect(page).toContain("4 labels for 2 samples from 2 collectors, on 1 sheet.");
    expect(page).toContain("Prepared</span>");
    // The proofing table: the six strings, in sheet order, with the blank
    // cell between collectors visible as cell 4 following cell 2.
    expect(page).toContain("USA:OR:BentonCo Corvallis");
    expect(page).toContain(`14.VII${CURRENT_SEASON}-1.1`);
    const table = page.slice(page.indexOf("Labels</h2>"));
    expect(table).toContain("A.Ash");
    expect(table).toContain("B.Birch");
    expect(table.indexOf("A.Ash")).toBeLessThan(table.indexOf("B.Birch"));
    // Bo's sample has no county: one label to look at, said at the top.
    expect(page).toContain("1 label to look at");
    expect(page).toContain("county missing");
    expect(page).not.toMatch(/<td><\/td>/);
    expect(page).toContain("Approve</button>");
    expect(page).toContain("Cancel run</button>");
    // One form, two destinations: the note typed goes with whichever button
    // is pressed, so Cancel is not an empty form of its own.
    expect(page).toContain(`formaction="${runPath}/cancel"`);
    expect(page).not.toContain("cancel-form");

    // A file already sitting where the cache goes is not this run's until the
    // run vouches for it: a reseed restarts ids while the directory survives.
    await writeFile(join(dir, `run-${runPath.split("/").pop()}.pdf`), "somebody else's labels");

    // The sheets: rendered once, kept, and hashed on the run.
    const pdf = await app.request(`${runPath}/labels.pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    const bytes = new Uint8Array(await pdf.arrayBuffer());
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const [[recorded]] = (await rows(conn, `SELECT pdf_sha256 FROM print_run`)) as [[string]];
    expect(recorded).toBe(sha256(bytes));
    const cached = await readFile(join(dir, `run-${runPath.split("/").pop()}.pdf`));
    expect(sha256(cached)).toBe(recorded);
    const again = new Uint8Array(await (await app.request(`${runPath}/labels.pdf`)).arrayBuffer());
    expect(sha256(again)).toBe(recorded);
    // And a cached file that stops matching the recorded hash is re-rendered,
    // not served.
    await writeFile(join(dir, `run-${runPath.split("/").pop()}.pdf`), "tampered");
    const repaired = new Uint8Array(await (await app.request(`${runPath}/labels.pdf`)).arrayBuffer());
    expect(sha256(repaired)).toBe(recorded);

    // Out of order is refused with the state it is in.
    const early = await post(`${runPath}/printed`);
    expect(early.status).toBe(409);
    expect(await early.text()).toContain("prepared");

    expect((await post(`${runPath}/approve`, { note: "proofed two labels" })).status).toBe(302);
    page = await (await app.request(runPath)).text();
    expect(page).toContain("Approved</span>");
    expect(page).toContain("Mark printed</button>");
    expect(page).toContain(`value="proofed two labels"`);

    // Not printed yet: nothing is locked.
    expect(await rows(conn, `SELECT sample_id FROM printed_sample`)).toEqual([]);
    expect((await post(`${runPath}/printed`)).status).toBe(302);
    expect(await rows(conn, `SELECT count(*) FROM printed_sample`)).toEqual([[2n]]);
    page = await (await app.request(runPath)).text();
    expect(page).toContain("Mark mailed</button>");
    expect(page).not.toContain("Cancel run</button>");
    expect((await post(`${runPath}/cancel`)).status).toBe(409);

    expect((await post(`${runPath}/mailed`)).status).toBe(302);
    page = await (await app.request(runPath)).text();
    expect(page).toContain("Mailed</span>");
    expect(page).toContain("This run is finished.");

    // The list shows it, with every date that has arrived and none blank.
    const list = await (await app.request("/print-runs")).text();
    expect(list).toContain("Sam Staff");
    expect(list).not.toMatch(/<td><\/td>/);
    expect(list).toContain("Everyone Oregon prints for — nothing waiting");

    // And the records say where the labels are, in a volunteer's words.
    const sample = await (await app.request(`/samples/${ashSample}`)).text();
    expect(sample).toContain("Mailed ");
    const first = await firstFieldNumber(conn);
    expect(sample).toContain(first);
    const [[specimenId]] = (await rows(conn, `SELECT entity_id FROM specimen WHERE field_number = '${first}'`)) as [
      [number],
    ];
    const specimen = await (await app.request(`/specimens/${specimenId}`)).text();
    expect(specimen).toContain("Label</h2>");
    expect(specimen).toContain(`href="${runPath}"`);
    expect(specimen).toContain("Mailed");
    expect(specimen).not.toMatch(/<td><\/td>/);
  });

  // The first production run (2026-11-04): localities were corrected during
  // proofing, after the labels were fixed, and the run page said nothing.
  it("names the samples that changed after the run was prepared, until it prints (beeline-fq3j)", async () => {
    const { app, conn, post, ashSample } = await printApp();
    const runPath = (await post("/print-runs", { atlas_id: "" })).headers.get("location")!;
    const warning = "changed since it was prepared";
    expect(await (await app.request(runPath)).text()).not.toContain(warning);

    await conn.run(`UPDATE sample SET locality = 'Philomath' WHERE entity_id = ${ashSample}`);
    await conn.run(`UPDATE sample_location SET elevation_m = 81 WHERE sample_id = ${ashSample}`);
    let page = await (await app.request(runPath)).text();
    expect(page).toContain(`A sample in this run has changed since it was prepared`);
    expect(page).toContain(`<a href="/samples/${ashSample}">Ada Ash&#39;s sample 1 (3 labels)</a>`);
    expect(page).toContain("elevation 72 on the labels, 81 now");
    expect(page).toContain("locality Corvallis on the labels, Philomath now");

    await post(`${runPath}/approve`);
    expect(await (await app.request(runPath)).text()).toContain(warning);
    // Once printed, the labels are what is on the pins: a later edit is a
    // reprint's business, not this run's.
    await post(`${runPath}/printed`);
    page = await (await app.request(runPath)).text();
    expect(page).not.toContain(warning);
  });

  it("says when nothing was waiting, and shows a canceled run's leftovers honestly", async () => {
    const { app, conn, post, ashSample } = await printApp();
    const first = await post("/print-runs", { atlas_id: "" });
    const runPath = first.headers.get("location")!;
    const empty = await post("/print-runs", { atlas_id: "" });
    expect(empty.headers.get("location")).toBe("/print-runs?prepared=nothing");
    const list = await (await app.request("/print-runs?prepared=nothing")).text();
    expect(list).toContain("Nothing was waiting to print in that scope, so no run was prepared.");

    expect((await post(`${runPath}/cancel`, { note: "wrong week" })).status).toBe(302);
    const page = await (await app.request(runPath)).text();
    expect(page).toContain("Canceled</span>");
    expect(page).toContain("wrong week");
    // The labels stay on the page as the record of what was prepared — but
    // there are no sheets to print: the numbers are burned.
    const burned = await firstFieldNumber(conn);
    expect(page).toContain(burned);
    expect(page).not.toContain("labels.pdf");
    const sheets = await app.request(`${runPath}/labels.pdf`);
    expect(sheets.status).toBe(409);
    expect(await sheets.text()).toContain("canceled");
    // The volunteer's specimen rows say what happened rather than going blank
    // — and say it as a number taken back, not as a label from before
    // numbering, which is what "not numbered" means elsewhere (beeline-1kb.21).
    const sample = await (await app.request(`/samples/${ashSample}`)).text();
    expect(sample).toContain("run canceled; it will be numbered again in the next run");
    expect(sample).toContain("awaiting a number");
    expect(sample).not.toContain("not numbered");
    expect(sample).not.toMatch(/<td><\/td>/);
    // The specimen page tells the same story, names the burned number, and
    // keeps it in the Labels table, where a proof sheet from the canceled
    // run can still be matched to its specimen.
    const [[specimenId]] = (await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${ashSample} ORDER BY specimen_number LIMIT 1`)) as [[number]];
    const specimen = await (await app.request(`/specimens/${specimenId}`)).text();
    expect(specimen).toContain(`${burned} was taken back when`);
    expect(specimen).toContain("was canceled; the next run will number this specimen again.");
    expect(specimen).not.toContain("predates field numbering");
    expect(specimen).toContain(`<td class="align-code">${burned}</td>`);
    // And the listing, which cannot see the Label column, says the same.
    const listing = await (await app.request("/specimens?scope=all")).text();
    expect(listing).toContain("awaiting a number");
    expect(await rows(conn, `SELECT count(*) FROM pending_print_sample`)).toEqual([[2n]]);
  });

  it("keeps a sample on its collector's front page until the labels are mailed", async () => {
    // The freeze takes a sample out of pending at once, and the front page
    // listed only what was pending — so a sample vanished from it when its run
    // was prepared, days before an envelope went anywhere (seen in the first
    // demonstration, 2026-09-18).
    const { appFor, post } = await printApp();
    const home = async () => (await appFor("ash").request("/")).text();
    const waiting = (page: string) => /<h2>Labels on their way · 1<\/h2>/.test(page);
    expect(await home()).toContain("3 ready to print");
    expect(waiting(await home())).toBe(true);

    const runPath = (await post("/print-runs", { atlas_id: "" })).headers.get("location")!;
    expect(waiting(await home())).toBe(true);

    await post(`${runPath}/approve`);
    expect(waiting(await home())).toBe(true);

    // On paper, and still listed: the labels are not in the collector's hands yet.
    await post(`${runPath}/printed`);
    let page = await home();
    expect(waiting(page)).toBe(true);
    expect(page).toContain("3 printed, not identified");

    await post(`${runPath}/mailed`);
    page = await home();
    expect(waiting(page)).toBe(false);
    expect(page).not.toContain("Labels on their way");
    expect(page).toContain("none are waiting on labels");
  });

  it("answers a refusal with its reason, not a bare failure", async () => {
    const { app, conn, post } = await printApp();
    const runPath = (await post("/print-runs", { atlas_id: "" })).headers.get("location")!;
    // Somebody identifies a specimen before the run prints: cancel is refused.
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus')`);
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification)
       SELECT min(sp.entity_id), (SELECT min(entity_id) FROM animal), false, 'in_app', 'Bombus' FROM specimen sp`,
    );
    const refused = await post(`${runPath}/cancel`, { note: "wrong week" });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("1 of its specimens has already been identified");
    expect(await (await app.request(runPath)).text()).toContain("Prepared</span>");

    // A run that is not there is a 404 in words, not "the run is null".
    const missing = await post("/print-runs/999999/approve");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("<p>No such print run.</p>");

    // And a pending sample that is not fit to freeze stops Prepare, by name.
    const broken = await printApp();
    await broken.conn.run(`UPDATE sample_collector SET position = 2 WHERE sample_id = ${broken.ashSample}`);
    const stopped = await broken.post("/print-runs", { atlas_id: "" });
    expect(stopped.status).toBe(409);
    expect(await stopped.text()).toContain(`sample ${broken.ashSample} is waiting to print`);
    expect(await rows(broken.conn, `SELECT count(*) FROM print_run`)).toEqual([[0n]]);
  });

  it("never serves a canceled run's sheets when the cancel reached the lock first", async () => {
    const { app, post } = await printApp();
    const runPath = (await post("/print-runs", { atlas_id: "" })).headers.get("location")!;
    // Hold the print-run lock, queue the cancel behind it, then the download
    // behind that. The download reads the run's state inside the lock, so it
    // sees the cancel that went first — before the lock covered the read, it
    // checked the state early and served the burned numbers anyway.
    let release!: () => void;
    const held = withPrintRunLock(() => new Promise<void>((resolve) => (release = resolve)));
    const canceling = post(`${runPath}/cancel`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const downloading = app.request(`${runPath}/labels.pdf`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await held;
    expect((await canceling).status).toBe(302);
    expect((await downloading).status).toBe(409);
  });

  /**
   * The render moved to a worker thread (beeline-1kb.19), which makes two
   * people opening the same unrendered run at once a real possibility rather
   * than a theoretical one: in process the second request queued behind the
   * first on the one thread, and now it would start a second worker on
   * identical input and write the file twice.
   */
  it("renders a run's sheets once when two people ask at the same time", async () => {
    const { conn, db, dir, post } = await printApp();
    expect((await post("/print-runs", { scope: "" })).status).toBe(302);
    // Through epoch_ms because the raw driver hands back its own timestamp
    // value, and pdf-lib stamps the document with a real Date.
    const [[runId, ms]] = (await rows(conn, `SELECT entity_id, epoch_ms(prepared_at) FROM print_run`)) as [
      [number, bigint],
    ];
    const preparedAt = new Date(Number(ms));

    const first = runPdf(db, runId, preparedAt, null, dir);
    const second = runPdf(db, runId, preparedAt, null, dir);
    // The same promise, which is the whole of the claim: one render, not two.
    expect(second).toBe(first);
    const [a, b] = await Promise.all([first, second]);
    expect(a.sha256).toBe(b.sha256);
    expect(a.cached).toBe(false);

    // And the coalescing is only for the render in flight: once it settles
    // the entry goes, so the next request is a fresh call that finds the file.
    const later = runPdf(db, runId, preparedAt, a.sha256, dir);
    expect(later).not.toBe(first);
    expect((await later).cached).toBe(true);
  });

  it("shows an imported specimen's label as printed before Beeline, never blank", async () => {
    const { app, conn, ashSample } = await printApp("ash");
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${ashSample}, 1, '25000001')`);
    const sample = await (await app.request(`/samples/${ashSample}`)).text();
    expect(sample).toContain("printed before Beeline");
    const [[specimenId]] = (await rows(conn, `SELECT entity_id FROM specimen WHERE field_number = '25000001'`)) as [
      [number],
    ];
    const specimen = await (await app.request(`/specimens/${specimenId}`)).text();
    expect(specimen).toContain("Printed by old Beeline");
    // Never draw what new Beeline would print: people would take it for the label in the drawer.
    expect(specimen).not.toContain("label-image");
    // A volunteer sees the labels block without a link into the staff tool.
    expect(specimen).not.toContain(`href="/print-runs`);
  });

});

describe("reprints (gh-218)", () => {
  /** A staffer's app over a store whose first run has printed. */
  async function printed() {
    const env = await printApp();
    const prepared = await env.post("/print-runs");
    const runPath = prepared.headers.get("location")!;
    expect((await env.post(`${runPath}/approve`)).status).toBe(302);
    expect((await env.post(`${runPath}/printed`)).status).toBe(302);
    const [[specimenId]] = (await rows(
      env.conn,
      `SELECT entity_id FROM specimen WHERE sample_id = ${env.ashSample} AND specimen_number = 2`,
    )) as [[number]];
    return { ...env, specimenId };
  }

  it("draws the label as printed on the specimen page, and says nothing about printing once it has", async () => {
    const { app, conn, specimenId } = await printed();
    const [[numberText]] = (await rows(conn, `SELECT number_text FROM printed_label WHERE specimen_id = ${specimenId}`)) as [[string]];
    const page = await (await app.request(`/specimens/${specimenId}`)).text();
    expect(page).toContain("<h2>Label</h2>");
    expect(page).toContain('class="label-image"');
    expect(page).toContain('role="img"');
    expect(page).toContain(`aria-label="The label as printed: `);
    expect(page).toContain(numberText);
    expect(page).not.toContain("has not been printed yet");
  });

  it("draws no label for a reader the sample's location is withheld from, since the label prints it", async () => {
    const { appFor, conn, specimenId, ashSample, birch } = await printed();
    await conn.run(`UPDATE sample SET taxon_geoprivacy = 'obscured' WHERE entity_id = ${ashSample}`);
    const [[coordinates]] = (await rows(conn, `SELECT coordinates_text FROM printed_label WHERE specimen_id = ${specimenId}`)) as [[string]];
    // Bo Birch is neither staff nor one of the sample's collectors.
    const bo = appFor("ash", { resolveSession: async () => ({ personId: birch, login: "birch", iconUrl: null }) });
    const page = await (await bo.request(`/specimens/${specimenId}`)).text();
    expect(page).toContain("<h2>Label</h2>");
    expect(page).not.toContain("label-image");
    expect(page).not.toContain(coordinates);
    expect(page).toContain("The label is not shown, because it prints where the sample was collected.");
    // Its collector still sees it.
    const own = await (await appFor("ash").request(`/specimens/${specimenId}`)).text();
    expect(own).toContain('class="label-image"');
  });

  it("draws a prepared label and says it has not printed, and draws none from a canceled run", async () => {
    const env = await printApp();
    const prepared = await env.post("/print-runs");
    const runPath = prepared.headers.get("location")!;
    const [[specimenId]] = (await rows(env.conn, `SELECT entity_id FROM specimen WHERE sample_id = ${env.ashSample} AND specimen_number = 2`)) as [[number]];
    const page = await (await env.app.request(`/specimens/${specimenId}`)).text();
    expect(page).toContain('class="label-image"');
    expect(page).toContain("This label has not been printed yet.");
    expect((await env.post(`${runPath}/cancel`, { note: "wrong week" })).status).toBe(302);
    const canceled = await (await env.app.request(`/specimens/${specimenId}`)).text();
    expect(canceled).not.toContain("label-image");
  });

  /** Prints a first run, changes the sample's locality, and prepares (not yet prints) a reprint run: two labels, the newer with new text. */
  async function withReprintRun(locality: string) {
    const env = await printed();
    await env.conn.run(`UPDATE sample SET locality = '${locality}' WHERE entity_id = ${env.ashSample}`);
    expect((await env.post(`/specimens/${env.specimenId}/reprint`, {})).status).toBe(302);
    const prepared = await env.post("/print-runs");
    return { ...env, runPath: prepared.headers.get("location")! };
  }

  it("draws every label the specimen got, the newest marked current, each captioned by its run", async () => {
    const env = await withReprintRun("Marys Peak meadow");
    expect((await env.post(`${env.runPath}/approve`)).status).toBe(302);
    expect((await env.post(`${env.runPath}/printed`)).status).toBe(302);
    const labels = await specimenLabels(env.db, env.specimenId);
    expect(labels).toHaveLength(2);
    const page = await (await env.app.request(`/specimens/${env.specimenId}`)).text();
    expect(page.match(/class="label-image"/g)).toHaveLength(2);
    expect(page.match(/<figure class="label-figure/g)).toHaveLength(2);
    expect(page.match(/<figure class="label-figure current"/g)).toHaveLength(1);
    expect(page.match(/<figcaption>/g)).toHaveLength(2);
    expect(page.match(/>current</g)).toHaveLength(1);
    // The pictures are the slides of one carousel, with its buttons drawn hidden for the islands bundle.
    expect(page).toContain('<section class="carousel label-carousel" aria-label="Labels printed for this specimen">');
    expect(page.match(/<li><figure class="label-figure/g)).toHaveLength(2);
    expect(page).toContain('data-carousel="previous">Newer label<');
    expect(page).toContain('data-carousel="next">Older label<');
    // The page also names the sample's locality elsewhere, so read the labels' own text.
    const drawn = [...page.matchAll(/aria-label="The label as printed: ([^"]*)"/g)].map((m) => m[1]);
    expect(drawn).toHaveLength(2);
    // The newer label comes first, and is the one marked current.
    expect(drawn[0]).toContain("Marys Peak meadow");
    expect(drawn[1]).toContain("Corvallis");
    const figures = page.split("<figure ").slice(1, 3);
    expect(figures[0]).toContain("label-figure current");
    expect(figures[1]).not.toContain("label-figure current");
    expect(figures[0]).toContain("<figcaption><span");
    expect(page).not.toContain("has not been printed yet");
  });

  it("draws a canceled reprint's label nowhere, and the earlier printed label is then the current one and the only one", async () => {
    const env = await withReprintRun("Marys Peak meadow");
    expect((await env.post(`${env.runPath}/cancel`, { note: "wrong week" })).status).toBe(302);
    const page = await (await env.app.request(`/specimens/${env.specimenId}`)).text();
    expect(page.match(/class="label-image"/g)).toHaveLength(1);
    expect(page).toContain("USA:OR:BentonCo Corvallis");
    expect(page).not.toContain("USA:OR:BentonCo Marys Peak meadow");
    expect(page).not.toContain("<figcaption>");
    expect(page).not.toContain("label-figure current");
    expect(page).not.toContain("carousel-controls");
    // The canceled run is still in the table.
    expect(page).toContain("Canceled");
  });

  it("captions only when there are several, and says under a not-yet-printed one that it has not printed", async () => {
    const env = await withReprintRun("Marys Peak meadow");
    const page = await (await env.app.request(`/specimens/${env.specimenId}`)).text();
    expect(page.match(/<figcaption>/g)).toHaveLength(2);
    expect(page.match(/This label has not been printed yet\./g)).toHaveLength(1);
    const single = await printed();
    const singlePage = await (await single.app.request(`/specimens/${single.specimenId}`)).text();
    expect(singlePage).not.toContain("<figcaption>");
    expect(singlePage).not.toContain("carousel-controls");
  });

  it("asks for one label from the specimen page, which says so to staff and collector alike", async () => {
    const { app, appFor, post, specimenId } = await printed();
    const before = await (await app.request(`/specimens/${specimenId}`)).text();
    expect(before).toContain("Reprint this label");
    const asked = await post(`/specimens/${specimenId}/reprint`, { reason: "damaged", note: "pin bent" });
    expect(asked.status).toBe(302);
    expect(asked.headers.get("location")).toBe(`/specimens/${specimenId}`);

    const staffPage = await (await app.request(`/specimens/${specimenId}`)).text();
    expect(staffPage).toContain("Sam Staff asked on");
    expect(staffPage).toContain("Reason: Damaged or lost.");
    expect(staffPage).toContain("Note: pin bent");
    expect(staffPage).toContain("Take back the reprint");
    expect(staffPage).not.toContain("Reprint this label");
    // Asking twice is refused in words, not a fault.
    const twice = await post(`/specimens/${specimenId}/reprint`, {});
    expect(twice.status).toBe(409);
    expect(await twice.text()).toContain("already been asked for");

    // The collector sees the label coming, and has no form and no write.
    const volunteer = appFor("ash");
    const theirs = await (await volunteer.request(`/specimens/${specimenId}`)).text();
    expect(theirs).toContain("Sam Staff asked on");
    expect(theirs).not.toContain("Take back the reprint");
    const refused = await volunteer.request(`/specimens/${specimenId}/reprint`, {
      method: "POST",
      headers: { origin: ORIGIN },
      body: new URLSearchParams({ withdraw: "1" }),
    });
    expect(refused.status).toBe(403);
  });

  it("takes who the label goes to: me, a named person, the collector or the season's default, and refuses what it cannot read", async () => {
    const { conn, post, specimenId, ashSample } = await printed();
    const sent = async () => (await rows(conn, "SELECT send_to_person_id FROM reprint_request")) as [number | null][];
    const [[sam]] = (await rows(conn, "SELECT entity_id FROM person WHERE display_name = 'Sam Staff'")) as [[number]];
    const [[other]] = (await rows(conn, `SELECT person_id FROM sample_collector WHERE sample_id = ${ashSample} AND position = 1`)) as [[number]];
    const bad: Record<string, string>[] = [
      { send_to: "everyone" },
      { send_to: "person" },
      { send_to: "person", send_to_person: "999999" },
      { send_to: "person", send_to_person: "abc" },
    ];
    for (const body of bad) {
      const refused = await post(`/specimens/${specimenId}/reprint`, body);
      expect(refused.status).toBe(400);
    }
    expect(await sent()).toEqual([]);

    expect((await post(`/specimens/${specimenId}/reprint`, { send_to: "me" })).status).toBe(302);
    expect(await sent()).toEqual([[sam]]);
    await conn.run("DELETE FROM reprint_request");
    expect((await post(`/specimens/${specimenId}/reprint`, { send_to: "person", send_to_person: String(other) })).status).toBe(302);
    expect(await sent()).toEqual([[other]]);
    await conn.run("DELETE FROM reprint_request");
    expect((await post(`/specimens/${specimenId}/reprint`, { send_to: "collector" })).status).toBe(302);
    expect(await sent()).toEqual([[null]]);
    await conn.run("DELETE FROM reprint_request");
    // Left out, the season decides: this sample's is active, so its collector.
    expect((await post(`/specimens/${specimenId}/reprint`, {})).status).toBe(302);
    expect(await sent()).toEqual([[null]]);
  });

  it("leads from the specimen page to the deciding page, with no Send to on the page itself", async () => {
    const { app, appFor, specimenId } = await printed();
    const page = await (await app.request(`/specimens/${specimenId}`)).text();
    // The page has a button that goes on, not the choice of who receives the label.
    expect(page).toContain(`action="/specimens/reprint/decide"`);
    expect(page).toContain(`method="get"`);
    expect(page).toContain(`<input type="hidden" name="specimen" value="${specimenId}"`);
    expect(page).not.toContain(`name="send_to`);
    expect(page).not.toContain(`<option value="Bo Birch"`);

    // The deciding page for that one specimen: an active season, so one group, to its collector.
    const decide = await (await app.request(`/specimens/reprint/decide?specimen=${specimenId}&back=/specimens/${specimenId}`)).text();
    expect(decide).toContain("Reprint this label");
    expect(decide).toContain(`1 label from ${CURRENT_SEASON}<`);
    expect(decide).not.toContain("settled");
    expect(decide).toContain(`<input type="radio" name="send_to_active" value="collector" checked=""/>`);
    expect(decide).toContain(`href="/specimens/${specimenId}">Back to the specimen`);
    // From a specimen's page nothing was chosen: two steps, the first marked, in the singular.
    expect(decide).toContain(`<li aria-current="step">Decide where it goes</li>`);
    expect(decide).toContain(`<li class="ahead">Done</li>`);
    expect(decide).not.toContain("Choose specimens");
    expect(decide).toContain("Its collector");
    expect(decide).toContain("Show the label<");
    expect(decide).not.toContain("Their collectors");
    // The name box offers everyone by name, no placeholder.
    expect(decide).toContain(`name="send_to_person_name_active"`);
    expect(decide).toContain(`<option value="Bo Birch"`);
    expect(decide).not.toContain("placeholder=");

    // A volunteer gets no form on the page, and no deciding page.
    const volunteer = await (await appFor("ash").request(`/specimens/${specimenId}`)).text();
    expect(volunteer).not.toContain("/specimens/reprint/decide");
    expect((await appFor("ash").request(`/specimens/reprint/decide?specimen=${specimenId}`)).status).toBe(403);
  });

  it("takes the person by the name typed in the box, and refuses a name nobody has or two people share", async () => {
    const { conn, post, birch, specimenId } = await printed();
    const sent = async () => (await rows(conn, "SELECT send_to_person_id FROM reprint_request")) as [number | null][];
    for (const body of [
      { send_to: "person", send_to_person_name: "Nobody Atall" },
      { send_to: "person", send_to_person_name: "" },
    ]) {
      expect((await post(`/specimens/${specimenId}/reprint`, body)).status).toBe(400);
    }
    expect(await sent()).toEqual([]);
    expect((await post(`/specimens/${specimenId}/reprint`, { send_to: "person", send_to_person_name: " Bo Birch " })).status).toBe(302);
    expect(await sent()).toEqual([[birch]]);
    await conn.run("DELETE FROM reprint_request");
    await conn.run(`INSERT INTO person (display_name) VALUES ('Bo Birch')`);
    const shared = await post(`/specimens/${specimenId}/reprint`, { send_to: "person", send_to_person_name: "Bo Birch" });
    expect(shared.status).toBe(400);
    expect(await shared.text()).toContain("More than one person is called Bo Birch");
    expect(await sent()).toEqual([]);
  });

  it("says where a reprint goes: on the specimen page, the run page and the labels, and not to the collector as a mailing", async () => {
    const { app, appFor, conn, db, ash, post, birch, ashSample, specimenId } = await printed();
    await post(`/specimens/${specimenId}/reprint`, { send_to: "person", send_to_person_name: "Bo Birch" });
    expect(await rows(conn, `SELECT send_to_person_id FROM pending_reprint`)).toEqual([[birch]]);

    // Waiting: named on the page, to staff and to the collector alike.
    expect(await (await app.request(`/specimens/${specimenId}`)).text()).toContain("It goes to Bo Birch instead of the collector.");
    const collectorSees = await (await appFor("ash").request(`/specimens/${specimenId}`)).text();
    expect(collectorSees).toContain("It goes to Bo Birch instead of the collector.");
    // On the sample page staff and the collector are both told where it is going.
    expect(await (await app.request(`/samples/${ashSample}`)).text()).toContain("reprint going to Bo Birch");
    const collectorSample = await (await appFor("ash").request(`/samples/${ashSample}`)).text();
    expect(collectorSample).toContain("reprint going to Bo Birch");
    expect(collectorSample).not.toContain("reprint requested");

    // In a run that has not printed: the proof list names the recipient, and the
    // collector's Label column still shows the first label's state, not "Printing".
    const prepared = await post("/print-runs");
    const runPath = prepared.headers.get("location")!;
    const run = await (await app.request(runPath)).text();
    expect(run).toContain("goes to Bo Birch");
    const labels = await (await app.request(`/specimens/${specimenId}`)).text();
    expect(labels).toContain("Goes to Bo Birch instead of the collector.");
    expect(labels).toContain("Asked for by Sam Staff");
    const sampleNow = await (await appFor("ash").request(`/samples/${ashSample}`)).text();
    // The collector is told where the reprint goes, but the front page does not count it as labels on their way.
    expect(sampleNow).toContain("reprint going to Bo Birch");
    const dash = (await loadDashboard(db, ash)).rows.find((r) => r.sample_id === ashSample);
    expect(dash).toMatchObject({ printing_count: 0 });
    expect(sampleNow).not.toContain("Printing — prepared");
    expect(sampleNow).toContain("Printed ");
    expect(await (await app.request(`/samples/${ashSample}`)).text()).toContain("reprint going to Bo Birch");
  });

  it("names the request a label answered by the id the label holds, and by the old timing rule for a label that holds none", async () => {
    const { conn, db, post, birch, specimenId } = await printed();
    // Two requests before the run: the freeze answers the later one.
    await post(`/specimens/${specimenId}/reprint`, { send_to: "collector", note: "the first" });
    await conn.run(`UPDATE reprint_request SET requested_at = requested_at - INTERVAL 1 HOUR`);
    await conn.run(
      `INSERT INTO reprint_request (specimen_id, requested_by, note, send_to_person_id)
       SELECT specimen_id, requested_by, 'the second', ${birch} FROM reprint_request`,
    );
    await post("/print-runs");
    const [answered] = await specimenLabels(db, specimenId);
    expect(answered!.request).toMatchObject({ note: "the second", send_to: "Bo Birch" });
    expect(answered!.recipient).toBe("Bo Birch");
    // Point the label at the earlier request: the label's own id wins over the timestamps.
    await conn.run(
      `UPDATE printed_label SET reprint_request_id = (SELECT entity_id FROM reprint_request WHERE note = 'the first')
       WHERE reprint_request_id IS NOT NULL`,
    );
    const [byId] = await specimenLabels(db, specimenId);
    expect(byId!.request).toMatchObject({ note: "the first", send_to: null });
    expect(byId!.recipient).toBeNull();
    // A label printed before labels held a request id: the latest request before its run, and no recipient.
    await conn.run(`UPDATE printed_label SET reprint_request_id = NULL WHERE reprint_request_id IS NOT NULL`);
    const [old] = await specimenLabels(db, specimenId);
    expect(old!.request).toMatchObject({ note: "the second", send_to: null });
    expect(old!.recipient).toBeNull();
  });

  it("takes each group's recipient from the deciding page and says how many labels go to someone other than their collector", async () => {
    const { app, appFor, conn, post, ashSample } = await printed();
    const ids = ((await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${ashSample} ORDER BY specimen_number`)) as [
      number,
    ][]).map(([id]) => id);
    // The bar has a count, Untick all and one button that goes on, and none of the choices.
    const bar = await (await app.request("/specimens?scope=all&act=reprint")).text();
    expect(bar).toContain(`action="/specimens/reprint/decide"`);
    expect(bar).toContain("Continue");
    expect(bar).toContain("Untick all");
    expect(bar).not.toContain(`name="send_to`);
    expect(bar).not.toContain(`name="reason"`);
    expect(await (await appFor("ash").request("/specimens?scope=all&act=reprint")).text()).not.toContain("/specimens/reprint/decide");

    // Marked with one group's answer, the plain form still reads: two for Bo Birch.
    const body = new URLSearchParams({ back: "/specimens?scope=all", send_to: "person", send_to_person_name: "Bo Birch" });
    for (const id of ids.slice(0, 2)) body.append("specimen", String(id));
    const marked = await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN }, body });
    const after = await (await app.request(marked.headers.get("location")!)).text();
    expect(after).toContain("Marked 2 labels for reprint");
    expect(after).toContain("2 go to Bo Birch.");
    // One for me (the admin), who is not its collector.
    const one = await post("/specimens/reprint", { back: "/specimens?scope=all", send_to: "me", specimen: String(ids[2]) });
    const oneDone = await (await app.request(one.headers.get("location")!)).text();
    expect(oneDone).toContain("Marked 1 label for reprint");
    expect(oneDone).toContain("It goes to you.");
    // The listing no longer says anything of its own about a marking.
    expect(await (await app.request("/specimens?scope=all&of=1&elsewhere=5")).text()).not.toContain("for reprint.</");
  });

  describe("the deciding page", () => {
    /** An active-season specimen (Ada Ash's, one already waiting so it is blocked), and a settled-season one for Bo Birch. */
    async function ticked() {
      const env = await printed();
      const { conn, post, birch, ashSample } = env;
      const ash = ((await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${ashSample} ORDER BY specimen_number`)) as [number][]).map(([id]) => id);
      const old = await insertCleanSample(conn, {
        collector_id: String(birch),
        specimen_count: "1",
        sample_number: "'7'",
        date_start: `DATE '${SETTLED_SEASON}-06-02'`,
        date_end: `DATE '${SETTLED_SEASON}-06-02'`,
      });
      await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${old}, 1, '25000001')`);
      const [[settled]] = (await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${old}`)) as [[number]];
      // The first active specimen is already waiting: it cannot be marked again.
      await post(`/specimens/${ash[0]}/reprint`, {});
      const decide = (specimens: number[]) => {
        const body = new URLSearchParams({ back: "/specimens?scope=all&act=reprint" });
        for (const id of specimens) body.append("specimen", String(id));
        return env.app.request("/specimens/reprint/decide", { method: "POST", headers: { origin: ORIGIN }, body });
      };
      return { ...env, ash, settled, decide };
    }

    it("groups the labels by season, sets the unmarkable apart with the listing's reason, and shows the name box only for another person", async () => {
      const { ash, settled, decide } = await ticked();
      const html = await (await decide([ash[0]!, ash[1]!, ash[2]!, settled])).text();
      expect(html).toContain("Reprint 3 labels");
      expect(html).toContain(`2 labels from ${CURRENT_SEASON}<`);
      expect(html).toContain(`1 label from ${SETTLED_SEASON}<`);
      // Defaults: collectors for the active season, me for the settled one.
      expect(html).toContain(`name="send_to_active" value="collector" checked=""`);
      expect(html).toContain(`name="send_to_settled" value="me" checked=""`);
      // Each group's ids travel as hidden fields of their own, and the blocked one is carried only to be counted.
      expect(html).toContain(`name="specimen_active" value="${ash[1]}"`);
      expect(html).toContain(`name="specimen_settled" value="${settled}"`);
      expect(html).toContain(`name="specimen_blocked" value="${ash[0]}"`);
      expect(html).not.toContain(`name="specimen_active" value="${ash[0]}"`);
      // The blocked specimen is listed with the reason the listing gives.
      expect(html).toContain("1 specimen cannot be marked");
      expect(html).toContain("already waiting");
      // Something can be marked: the form has its button.
      expect(submitButtons(html)).toEqual(["Mark for reprint"]);
      // The name box is in the page for each group, hidden by the stylesheet unless another person is chosen.
      expect(html).toContain(`name="send_to_person_name_active"`);
      expect(html).toContain(`name="send_to_person_name_settled"`);
      expect(html).toContain(`class="send-to-person"`);
      expect(html).toContain(`<li aria-current="step">Decide where they go</li>`);
      expect(html).toContain(`href="/specimens?scope=all&amp;act=reprint">Back to the specimens`);
      // A group with nothing in it is not shown.
      const onlyActive = await (await decide([ash[1]!])).text();
      expect(onlyActive).not.toContain(`from ${SETTLED_SEASON}`);
      expect(onlyActive).not.toContain("send_to_settled");
      // Nothing that can be marked: no button to mark, and the way back.
      const none = await (await decide([ash[0]!])).text();
      expect(none).toContain("None of the ticked specimens can be marked.");
      expect(submitButtons(none)).toEqual([]);
    });

    it("heads a group with the year its labels were collected, or the earliest and the latest", async () => {
      const { conn, settled, ash, birch, decide } = await ticked();
      // A second settled sample, a year earlier: the settled group now spans two years, joined by an en dash.
      const older = await insertCleanSample(conn, {
        collector_id: String(birch),
        specimen_count: "1",
        sample_number: "'8'",
        date_start: `DATE '${SETTLED_SEASON - 1}-06-02'`,
        date_end: `DATE '${SETTLED_SEASON - 1}-06-02'`,
      });
      await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${older}, 1, '24000001')`);
      const [[olderSpecimen]] = (await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${older}`)) as [[number]];
      const html = await (await decide([ash[1]!, settled, olderSpecimen])).text();
      expect(html).toContain(`1 label from ${CURRENT_SEASON}<`);
      expect(html).toContain(`2 labels from ${SETTLED_SEASON - 1}\u2013${SETTLED_SEASON}<`);
      expect(html).not.toContain("an active season");
    });

    it("lists the first eight labels of a group and counts the rest", async () => {
      const { conn, ash, ashSample, decide } = await ticked();
      for (let n = 4; n <= 12; n++) {
        await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${ashSample}, ${n}, '260001${String(n).padStart(2, "0")}')`);
      }
      const all = ((await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${ashSample} ORDER BY specimen_number`)) as [number][]).map(([id]) => id);
      const html = await (await decide(all.filter((id) => id !== ash[0]))).text();
      // Eleven labels can be marked (the first is already waiting): eight are listed, three are counted.
      expect(html).toContain(`11 labels from ${CURRENT_SEASON}<`);
      expect(html.match(/<li><span class="mono">/g)?.length).toBe(8);
      expect(html).toContain("<li>and 3 more</li>");
      // All eleven still travel to the confirm.
      expect(html.match(/name="specimen_active"/g)?.length).toBe(11);
      // A short group says nothing of the kind.
      expect(await (await decide([ash[1]!])).text()).not.toContain(" more</li>");
    });

    it("ends on a result page that reads the request back by its instant, writes nothing, and survives a reload", async () => {
      const { app, conn, ash, settled } = await ticked();
      const body = new URLSearchParams({ back: "/specimens?scope=all&act=reprint", send_to_active: "collector", send_to_settled: "person", send_to_person_name_settled: "Bo Birch" });
      body.append("specimen_active", String(ash[1]));
      body.append("specimen_active", String(ash[2]));
      body.append("specimen_settled", String(settled));
      body.append("specimen_blocked", String(ash[0]));
      const marked = await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN }, body });
      expect(marked.status).toBe(302);
      const location = marked.headers.get("location")!;
      expect(location).toMatch(/^\/specimens\/reprint\/done\?at=/);
      // One instant for both groups.
      expect(await rows(conn, "SELECT count(DISTINCT requested_at) FROM reprint_request WHERE specimen_id <> " + ash[0])).toEqual([[1n]]);
      const before = await rows(conn, "SELECT entity_id, requested_at FROM reprint_request ORDER BY entity_id");
      const html = await (await app.request(location)).text();
      expect(html).toContain("Marked 3 labels for reprint");
      // The third step is the one marked; the earlier two are done.
      expect(html).toContain(`<li class="done">Choose specimens</li><li class="done">Decide where they go</li><li aria-current="step">Done</li>`);
      // Bo Birch collected the settled specimen, and it is still counted under Bo Birch, since the request named them.
      expect(html).toContain("2 go to their collectors.");
      expect(html).toContain("1 goes to Bo Birch.");
      expect(html).toContain("1 label was not marked");
      expect(html).toContain("1 was already waiting.");
      // Back to the listing with its filters but out of the reprint mode; the page clears the stored ticks itself, under the key the island stores them by (the admin's login).
      expect(html).toMatch(/<span hidden(="")? data-clear-ticks="beeline:ticks:reprint:[^"]+"><\/span>/);
      expect(html).toContain(`href="/specimens?scope=all">Back to the specimens`);
      // A second question mark in the query survives.
      const withMark = (await app.request(location.replace(/back=[^&]*/, `back=${encodeURIComponent("/specimens?act=reprint&q=what?&scope=all")}`))).text();
      expect(await withMark).toContain(`href="/specimens?q=what%3F&amp;scope=all">Back to the specimens`);
      expect(html).not.toContain("Open the specimen");
      // Reloading shows the same page and writes nothing; so does a visit with a made-up instant.
      expect(await (await app.request(location)).text()).toBe(html);
      expect(await rows(conn, "SELECT entity_id, requested_at FROM reprint_request ORDER BY entity_id")).toEqual(before);
      expect((await app.request("/specimens/reprint/done?at=nonsense&back=/specimens")).headers.get("location")).toBe("/specimens");
      expect((await app.request(`/specimens/reprint/done?at=2020-01-01T00:00:00.000Z&back=/specimens`)).headers.get("location")).toBe("/specimens");
    });

    it("walks a single label from its page through two steps to a result page that goes back to the specimen", async () => {
      const { app, conn, post, ash, birch } = await ticked();
      const done = await post("/specimens/reprint", { back: `/specimens/${ash[1]}`, send_to_active: "person", send_to_person_name_active: "Bo Birch", specimen_active: String(ash[1]) });
      const html = await (await app.request(done.headers.get("location")!)).text();
      expect(html).toContain("Marked this label for reprint");
      expect(html).toContain(`<li class="done">Decide where it goes</li><li aria-current="step">Done</li>`);
      expect(html).not.toContain("Choose specimens");
      // No ticks were used, so the page must not clear the listing's stored ticks.
      expect(html).not.toContain("data-clear-ticks");
      expect(html).toContain("It goes to Bo Birch.");
      expect(html).toContain(`href="/specimens/${ash[1]}">Back to the specimen`);
      expect(await rows(conn, `SELECT send_to_person_id FROM reprint_request WHERE specimen_id = ${ash[1]}`)).toEqual([[birch]]);
      // From the listing, one label also links to its specimen.
      const fromListing = await post("/specimens/reprint", { back: "/specimens?scope=all", send_to_active: "collector", specimen_active: String(ash[2]) });
      const listed = await (await app.request(fromListing.headers.get("location")!)).text();
      expect(listed).toContain("It goes to its collector.");
      expect(listed).toContain(`href="/specimens/${ash[2]}">Open the specimen`);
    });

    it("writes what the page said: collectors for one group, another person for the other, and counts both in the outcome", async () => {
      const { app, conn, ash, settled, birch, post } = await ticked();
      const body = new URLSearchParams({
        back: "/specimens?scope=all&act=reprint",
        reason: "damaged",
        note: "asked by email",
        send_to_active: "collector",
        send_to_settled: "person",
        send_to_person_name_settled: "Bo Birch",
      });
      body.append("specimen_active", String(ash[1]));
      body.append("specimen_active", String(ash[2]));
      body.append("specimen_settled", String(settled));
      body.append("specimen_blocked", String(ash[0]));
      const marked = await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN }, body });
      // Bo Birch collected the settled specimen, but the request named them, so that label is counted under their name.
      const doneHtml = await (await app.request(marked.headers.get("location")!)).text();
      expect(doneHtml).toContain("Marked 3 labels for reprint");
      expect(doneHtml).toContain("2 go to their collectors.");
      expect(doneHtml).toContain("1 goes to Bo Birch.");
      // The one set apart on the deciding page is named, with its reason, among those not marked.
      expect(doneHtml).toContain("1 label was not marked");
      expect(doneHtml).toContain("1 was already waiting.");
      const written = (await rows(
        conn,
        `SELECT specimen_id, send_to_person_id, reason, note FROM reprint_request WHERE specimen_id <> ${ash[0]}`,
      )) as [number, number | null, string, string][];
      expect(new Map(written.map(([id, to]) => [id, to]))).toEqual(new Map([[ash[1]!, null], [ash[2]!, null], [settled, birch]]));
      expect(written.every(([, , reason, note]) => reason === "damaged" && note === "asked by email")).toBe(true);

      // A settled group sent to me, and a name nobody has for the active one: refused, and nothing at all is written.
      await conn.run("DELETE FROM reprint_request");
      const bad = new URLSearchParams({ back: "/specimens", send_to_active: "person", send_to_person_name_active: "Nobody Atall", send_to_settled: "me" });
      bad.append("specimen_active", String(ash[1]));
      bad.append("specimen_settled", String(settled));
      const refused = await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN }, body: bad });
      expect(refused.status).toBe(400);
      expect(await rows(conn, "SELECT count(*) FROM reprint_request")).toEqual([[0n]]);

      // Both groups to me, the admin, who collected neither: the result page says both go to me.
      const both = await post("/specimens/reprint", { back: "/specimens", send_to_active: "me", send_to_settled: "me", specimen_active: String(ash[1]), specimen_settled: String(settled) });
      expect(await (await app.request(both.headers.get("location")!)).text()).toContain("2 go to you.");
    });

    it("counts a named person's own specimens under their name, and the admin's own under \"you\"", async () => {
      const { app, conn, db, settled, post } = await ticked();
      // Bo Birch collected the settled specimen and is named for it: "It goes to Bo Birch", not "its collector".
      const named = await post("/specimens/reprint", { back: "/specimens", send_to_settled: "person", send_to_person_name_settled: "Bo Birch", specimen_settled: String(settled) });
      const html = await (await app.request(named.headers.get("location")!)).text();
      expect(html).toContain("It goes to Bo Birch.");
      expect(html).not.toContain("its collector");
      // The sheets still treat Bo Birch as the collector of that label: only the result page changed.
      // An admin who collected a sample and sends its label to themselves reads "you".
      const [[sam]] = (await rows(conn, `SELECT entity_id FROM person WHERE display_name = 'Sam Staff'`)) as [[number]];
      const own = await insertCleanSample(conn, { collector_id: String(sam), specimen_count: "1", sample_number: "'S-1'" });
      await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${own}, 1, '26009999')`);
      const [[ownSpecimen]] = (await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${own}`)) as [[number]];
      const at = "2026-12-01T10:00:00.000Z";
      await conn.run(`INSERT INTO reprint_request (specimen_id, requested_by, send_to_person_id, requested_at) VALUES (${ownSpecimen}, ${sam}, ${sam}, TIMESTAMPTZ '${at}')`);
      expect(await reprintResult(db, sam, at)).toMatchObject({ toCollectors: 0, toMe: 1, toPeople: [] });
    });

    it("refuses an admin who is viewing as somebody else: the deciding page, the marking and the result", async () => {
      const { app, ash, decide, conn } = await ticked();
      const cookie = `${IMPERSONATING_COOKIE}=${encodeURIComponent("Ada Ash")}`;
      const before = await rows(conn, "SELECT entity_id FROM reprint_request ORDER BY entity_id");
      const getDecide = await app.request(`/specimens/reprint/decide?specimen=${ash[1]}&back=/specimens`, { headers: { cookie } });
      expect(getDecide.status).toBe(403);
      const body = new URLSearchParams({ back: "/specimens" });
      body.append("specimen", String(ash[1]));
      const postDecide = await app.request("/specimens/reprint/decide", { method: "POST", headers: { origin: ORIGIN, cookie }, body });
      expect(postDecide.status).toBe(403);
      const mark = new URLSearchParams({ back: "/specimens", send_to_active: "collector" });
      mark.append("specimen_active", String(ash[1]));
      const marked = await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN, cookie }, body: mark });
      expect(marked.status).toBe(403);
      // Nothing was written, and the same requests without the cookie are not refused.
      expect(await rows(conn, "SELECT entity_id FROM reprint_request ORDER BY entity_id")).toEqual(before);
      expect((await decide([ash[1]!])).status).toBe(200);
      // The result page of a marking made without the cookie is refused with it.
      const done = await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN }, body: mark });
      const location = done.headers.get("location")!;
      expect((await app.request(location)).status).toBe(200);
      expect((await app.request(location, { headers: { cookie } })).status).toBe(403);
    });
  });

  it("asks specimen by specimen, never for a whole sample from its page, and the next run prints the reprints after the new labels", async () => {
    const { app, conn, post, ashSample, specimenId } = await printed();
    // Reprinting is per specimen (Peter, 2026-11-06): the sample page offers none, and its route is gone.
    expect(await (await app.request(`/samples/${ashSample}`)).text()).not.toContain(`/samples/${ashSample}/reprint`);
    expect((await post(`/samples/${ashSample}/reprint`, {})).status).toBe(404);
    const ids = (await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${ashSample} ORDER BY specimen_number`)) as [number][];
    const body = new URLSearchParams({ back: "/specimens", reason: "never_received" });
    for (const [id] of ids) body.append("specimen", String(id));
    expect((await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN }, body })).status).toBe(302);
    const after = await (await app.request(`/samples/${ashSample}`)).text();
    expect(after.match(/reprint requested/g)?.length).toBe(3);

    // A new sample, so the run holds both series.
    await insertCleanSample(conn, {
      collector_id: "(SELECT min(entity_id) FROM person)",
      specimen_count: "1",
      sample_number: "'8'",
      county: "'Benton'",
    });
    const list = await (await app.request("/print-runs")).text();
    expect(list).toContain("1 label for 1 sample and 3 reprints waiting");
    const prepared = await post("/print-runs");
    const run = await (await app.request(prepared.headers.get("location")!)).text();
    expect(run).toContain("3 of the labels are reprints, after the new ones.");
    // A reprint goes out in its own envelope; it does not split its sample's first mailing.
    expect(run).not.toContain("will arrive in two envelopes");
    expect(
      await rows(
        conn,
        `SELECT pl.cell, rp.specimen_id IS NOT NULL FROM printed_label pl
         LEFT JOIN printed_label_reprint rp USING (print_run_id, specimen_id)
         WHERE pl.print_run_id = (SELECT max(entity_id) FROM print_run) ORDER BY pl.cell`,
      ),
    ).toEqual([
      [0, false],
      // Cell 1 is the blank between the new labels and the reprints.
      [2, true],
      [3, true],
      [4, true],
    ]);

    const specimenPage = await (await app.request(`/specimens/${specimenId}`)).text();
    expect(specimenPage).toContain("Asked for by Sam Staff: never received.");
    // Taken by the run: nothing is waiting, and while the run is unprinted there is no form either.
    expect(specimenPage).not.toContain("Take back the reprint");
    expect(specimenPage).toContain("To change that label, cancel the run.");
  });

  it("offers marking for reprint as an action first, then ticks only the rows it can take (beeline-1kb.23)", async () => {
    const { app, appFor, conn, post, ashSample } = await printed();
    const ids = ((await rows(conn, `SELECT entity_id FROM specimen WHERE sample_id = ${ashSample} ORDER BY specimen_number`)) as [
      number,
    ][]).map(([id]) => id);
    await post(`/specimens/${ids[0]}/reprint`, {});

    // The plain listing names the action and has no tick boxes.
    const plain = await (await app.request("/specimens?scope=all")).text();
    expect(plain).toContain(`href="/specimens?scope=all&amp;act=reprint"`);
    expect(plain).toContain("Mark labels for reprint…");
    expect(plain).not.toContain(`form="reprint-bulk"`);

    // In the mode: the bar is there before anything is ticked, a box on each
    // row that can be marked, and the reason on the one that cannot.
    const marking = await (await app.request("/specimens?scope=all&act=reprint")).text();
    expect(marking).toContain("Marking labels for reprint.");
    expect(marking).toContain(`href="/specimens?scope=all">Stop marking`);
    expect(marking).toContain("Continue");
    expect(marking).toContain(`value="${ids[1]}" form="reprint-bulk"`);
    expect(marking).not.toContain(`value="${ids[0]}" form="reprint-bulk"`);
    expect(marking).toContain("already waiting");
    // The island keys its stored ticks by the action and who is signed in.
    expect(marking).toContain(`data-bulk="reprint"`);
    expect(marking).toContain(`data-bulk-owner="staffer"`);
    // Paging keeps the mode, and clearing filters does too.
    expect(await (await app.request("/specimens?scope=all&act=reprint&taxon=Bombus")).text()).toContain(
      `href="/specimens?scope=all&amp;act=reprint">`,
    );
    await post(`/specimens/${ids[0]}/reprint`, { withdraw: "1" });

    // Nothing ticked goes back to the listing, unchanged.
    const empty = await post("/specimens/reprint", { back: "/specimens?scope=all&act=reprint" });
    expect(empty.headers.get("location")).toBe("/specimens?scope=all&act=reprint");

    // Two ticked, one of them twice: once on this page, once carried from another.
    const body = new URLSearchParams({ back: "/specimens?scope=all", reason: "never_received" });
    body.append("specimen", String(ids[0]));
    body.append("specimen", String(ids[1]));
    body.append("specimen", String(ids[1]));
    const marked = await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN }, body });
    expect(marked.status).toBe(302);
    const after = await (await app.request(marked.headers.get("location")!)).text();
    expect(after).toContain("Marked 2 labels for reprint");
    expect((await (await app.request("/specimens?scope=all")).text()).match(/reprint requested/g)?.length).toBe(2);
    expect(await rows(conn, `SELECT reason FROM pending_reprint ORDER BY specimen_id`)).toEqual([
      ["never_received"],
      ["never_received"],
    ]);

    // Partly marked: one already waiting.
    const again = await post("/specimens/reprint", { specimen: String(ids[1]), back: "https://elsewhere.example/" });
    expect(again.status).toBe(409);
    const some = new URLSearchParams({ back: "https://elsewhere.example/" });
    some.append("specimen", String(ids[1]));
    some.append("specimen", String(ids[2]));
    const partly = await app.request("/specimens/reprint", { method: "POST", headers: { origin: ORIGIN }, body: some });
    // Somewhere else is not a listing, so the way back is the listing itself.
    const partlyDone = await (await app.request(partly.headers.get("location")!)).text();
    expect(partlyDone).toContain("Marked 1 label for reprint");
    expect(partlyDone).toContain("1 label was not marked");
    expect(partlyDone).toContain("1 was already waiting.");
    expect(partlyDone).toContain(`href="/specimens">Back to the specimens`);

    // A volunteer sees the state, not the action, even by asking for its mode, and cannot post.
    const volunteer = appFor("ash");
    const theirs = await (await volunteer.request("/specimens?act=reprint")).text();
    expect(theirs).toContain("reprint requested");
    expect(theirs).not.toContain("Mark labels for reprint…");
    expect(theirs).not.toContain(`form="reprint-bulk"`);
    const refused = await volunteer.request("/specimens/reprint", {
      method: "POST",
      headers: { origin: ORIGIN },
      body: new URLSearchParams({ specimen: String(ids[0]) }),
    });
    expect(refused.status).toBe(403);
  });

  it("takes back what no run has taken yet", async () => {
    const { app, post, ashSample, specimenId } = await printed();
    await post(`/specimens/${specimenId}/reprint`, {});
    expect((await post(`/specimens/${specimenId}/reprint`, { withdraw: "1" })).status).toBe(302);
    expect(await (await app.request(`/samples/${ashSample}`)).text()).not.toContain("reprint requested");
    expect(await (await app.request(`/specimens/${specimenId}`)).text()).toContain("Reprint this label");
  });
});

describe("an elevation read at another point (beeline-trl9)", () => {
  it("is said on the list, and on the run's page when a Prepare left samples out", async () => {
    const { app, conn, post, ashSample, birchSample } = await printApp();
    // Both samples moved from where their elevations were read; no tiles on this server.
    await conn.run(`UPDATE sample_location SET latitude = 40.5, longitude = -120.5 WHERE sample_id IN (${ashSample}, ${birchSample})`);
    expect(await (await app.request("/print-runs")).text()).toContain(en.printRuns.prepare.staleElevation(2));
    // Nothing else to print: the run is refused, in words.
    const refused = await post("/print-runs", { atlas_id: "" });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain(en.printRuns.refused({ code: "awaiting_elevation", samples: 2 }));
    // One of them is fresh again; the other stays out, and the run's page says so.
    await conn.run(`UPDATE sample_location SET latitude = 44.5646, longitude = -123.262 WHERE sample_id = ${birchSample}`);
    const prepared = await post("/print-runs", { atlas_id: "" });
    const location = prepared.headers.get("location")!;
    expect(location).toMatch(/^\/print-runs\/\d+\?held=1$/);
    expect(await (await app.request(location)).text()).toContain(en.printRuns.run.heldForElevation(1));
  });

  /** A tile folder with one tile covering 44.x, -123.x (every cell 555 m). */
  const tileDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), "beeline-print-dem-"));
    dirs.push(dir);
    await writeFile(join(dir, "n44_w124_1arc_v3.tif"), tinyTiff(new Int16Array(100).fill(555), 10, 10));
    return dir;
  };

  it("reads a moved sample's elevation again through the route's tile folder", async () => {
    const dem = await tileDir();
    const { appFor, conn, instance, ashSample } = await printApp();
    await conn.run(`UPDATE sample_location SET latitude = 44.6, longitude = -123.2 WHERE sample_id = ${ashSample}`);
    const app = appFor("staffer", { derivePaths: { demDir: dem }, mintConn: await instance.connect() });
    const res = await app.request("/print-runs", { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams({ atlas_id: "" }) });
    expect(res.headers.get("location")).toMatch(/^\/print-runs\/\d+$/);
    expect(await rows(conn, `SELECT elevation_m FROM sample_location WHERE sample_id = ${ashSample}`)).toEqual([[555]]);
  });

  it("reads nothing while the nightly runs, and holds the moved sample", async () => {
    const dem = await tileDir();
    const { appFor, conn, instance, ashSample } = await printApp();
    await conn.run(`UPDATE sample_location SET latitude = 44.6, longitude = -123.2 WHERE sample_id = ${ashSample}`);
    const app = appFor("staffer", {
      derivePaths: { demDir: dem },
      mintConn: await instance.connect(),
      jobs: { list: [], start: async () => false, running: () => "nightly-pipeline" },
    });
    const res = await app.request("/print-runs", { method: "POST", headers: { origin: ORIGIN }, body: new URLSearchParams({ atlas_id: "" }) });
    expect(res.headers.get("location")).toMatch(/^\/print-runs\/\d+\?held=1$/);
    expect(await rows(conn, `SELECT elevation_m FROM sample_location WHERE sample_id = ${ashSample}`)).toEqual([[72]]);
    expect(await rows(conn, `SELECT sample_id FROM pending_print_sample`)).toEqual([[ashSample]]);
  });

  it("does not call a label out of date for lacking an elevation its vague point never had", async () => {
    const { app, conn, post, ashSample } = await printApp();
    const first = (await post("/print-runs", { atlas_id: "" })).headers.get("location")!;
    await post(`${first}/approve`);
    await post(`${first}/printed`);
    const [[specimen]] = (await rows(conn, `SELECT min(entity_id) FROM specimen WHERE sample_id = ${ashSample}`)) as [[number]];
    await conn.run(`UPDATE sample_location SET latitude = 40.5, longitude = -120.5, coordinate_uncertainty_m = 5000 WHERE sample_id = ${ashSample}`);
    await post(`/specimens/${specimen}/reprint`, { reason: "damaged" });
    const second = (await post("/print-runs", { atlas_id: "" })).headers.get("location")!;
    expect(second).toMatch(/^\/print-runs\/\d+$/);
    const page = await (await app.request(second)).text();
    expect(page).not.toContain(en.printRuns.run.outOfDate(1));
    expect(await rows(conn, `SELECT elevation_m FROM printed_label WHERE print_run_id = ${second.split("/")[2]}`)).toEqual([[null]]);
  });
});
