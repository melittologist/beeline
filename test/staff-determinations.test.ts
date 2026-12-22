import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { NOTE_COLUMN } from "../src/app/upload-plan.js";
import { determinationPlan, recordDeterminations } from "../src/app/upload-determinations.js";
import { planUpload } from "../src/app/upload-plan.js";
import { IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { CURRENT_SEASON, markEveryName, rows } from "./helpers.js";
import { UPLOAD_TODAY, edited, matrixOf, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * A staff member's specimens file records its changed determinations as new determinations (beeline-kgyd.14). The
 * fixture (test/upload-fixture.ts): UP-1 holds a1 (an expert's determination by Dee Determiner, who is a name and not a
 * person), a2 (none) and a3 (a volunteer's); UP-2, a settled season, holds b1 (a volunteer's). Sam Staff is the staff
 * member signed in, and a person. A determiner is an expert if and only if expert_determiner says so (Peter, 2026-12-14; test/expert-determiners.test.ts).
 */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const p = en.uploads.page;
const n = en.uploads.notes;

const upload = (f: UploadFixture, file: Uint8Array, cookie?: string) => {
  const body = new FormData();
  body.set("file", new File([file as BlobPart], "determinations.xlsx", { type: XLSX }));
  return f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN, ...(cookie === undefined ? {} : { cookie }) }, body });
};

async function preview(f: UploadFixture, bytes: Uint8Array) {
  const res = await upload(f, bytes);
  expect(res.status).toBe(303);
  const href = res.headers.get("location")!;
  const html = await (await f.app.request(href)).text();
  return { href, html, digest: /name="digest" value="([0-9a-f]+)"/.exec(html)?.[1] ?? null };
}

const record = (f: UploadFixture, href: string, digest: string) => {
  const body = new FormData();
  body.set("digest", digest);
  return f.app.request(`${href}/apply-determinations`, { method: "POST", headers: { origin: ORIGIN }, body });
};

async function notesOf(f: UploadFixture, href: string): Promise<Map<string, string>> {
  const res = await f.app.request(`${href}/notes`);
  expect(res.status).toBe(200);
  const m = matrixOf(new Uint8Array(await res.arrayBuffer()));
  const note = m[0]!.indexOf(NOTE_COLUMN);
  const at = m[0]!.indexOf("specimenId");
  return new Map(m.slice(1).map((r) => [r[at]!, r[note] ?? ""]));
}

const determinations = async (f: UploadFixture) =>
  (await rows(f.conn, `SELECT specimen_id, channel, is_expert, determiner_name, sex, caste, qualifier FROM determination ORDER BY entity_id`)).map((r) => r.map(String));

const IN = (month: string) => `${CURRENT_SEASON}-${month}`;

/**
 * The same cells in the volunteer's columns. a3 and b1 hold a determination that does not count as an expert's, so the file shows
 * it there and not in the Darwin Core block (beeline-rzpu).
 */
const VOLUNTEER_HEADING: Record<string, string> = { scientificName: "volunteerScientificName", sex: "volunteerSex", caste: "volunteerCaste", identifiedBy: "volunteerIdentifiedBy", dateIdentified: "volunteerDateIdentified" };
const vol = <T>(set: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(set).map(([k, v]) => [VOLUNTEER_HEADING[k] ?? k, v]));

/** A person, and with `expert` a specimen of their own (in the settled sample) holding an expert determination of theirs. */
async function person(f: UploadFixture, name: string, expert = false): Promise<number> {
  const [given, family] = name.split(" ");
  const [[id]] = (await rows(f.conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`)) as [[number]];
  if (expert) {
    const [[spare]] = (await rows(f.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${f.ids.sampleB}, 9, 'OBA10099') RETURNING entity_id`)) as [[number]];
    await f.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id, determiner_name, verbatim_identification, determined_on)
       SELECT ${spare}, entity_id, true, 'ecdysis_import', ${id}, '${name}', 'Bombus vosnesenskii', DATE '2024-05-03' FROM animal WHERE scientific_name = 'Bombus vosnesenskii'`,
    );
  }
  return id;
}

/** A file that changes a1's name and date, names a determination for a2, and has two rows Beeline cannot use. */
const aFile = async (f: UploadFixture) =>
  edited(await f.file(), [
    { id: f.ids.a1, set: { scientificName: "Bombus", dateIdentified: IN("08-01") } },
    { id: f.ids.a2, set: { scientificName: "Bombus vosnesenskii", sex: "male", identifiedBy: "Sam Staff", dateIdentified: IN("08") } },
    { id: f.ids.a3, set: vol({ scientificName: "Not a bee" }) },
    { id: f.ids.b1, set: vol({ identifiedBy: "Nobody Known" }) },
  ]);

const written = async (f: UploadFixture) =>
  (await rows(f.conn, `SELECT specimen_id, is_expert, determiner_name, sex, caste, qualifier, determined_on, determined_on_precision FROM determination WHERE channel = 'worksheet_import' ORDER BY entity_id`)).map((r) => r.map(String));

describe("a staff member's determinations", () => {
  it("shows what would be recorded and as whom, and what could not be, before anything changes", async () => {
    const f = await uploadFixture();
    const before = await determinations(f);
    const { html, digest, href } = await preview(f, await aFile(f));
    expect(digest).not.toBeNull();
    expect(html).toContain(p.determinationsRecord(2));
    expect(html).toContain(p.staffOnlyDeterminations.replaceAll("'", "&#39;"));
    expect(html).toContain("ready to record");
    // Who they will be recorded as: Dee carried over from the earlier determination, Sam from the file; neither is an expert.
    expect(html).toContain(p.determinationsBy(1, "Dee Determiner", false));
    expect(html).toContain(p.determinationsBy(1, "Sam Staff", false));
    expect(await determinations(f)).toEqual(before);
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a1))).toContain(n.willRecord("Bombus", n.detail("Dee Determiner", false, IN("08-01"))));
    expect(notes.get(String(f.ids.a2))).toContain(n.willRecord("Bombus vosnesenskii", n.detail("Sam Staff", false, IN("08"))));
    expect(notes.get(String(f.ids.a3))).toContain(n.cantUse(n.reason.staff_name_not_a_bee!));
    expect(notes.get(String(f.ids.b1))).toContain(n.cantUse(n.determinerUnknown("Nobody Known")));
  });

  it("records one new determination for each ready row, leaves the earlier ones alone, and says what became of each row", async () => {
    const f = await uploadFixture();
    const { href, digest } = await preview(f, await aFile(f));
    const res = await record(f, href, digest!);
    expect(res.status).toBe(303);
    const after = await determinations(f);
    // Three were there; two are new, by the worksheet channel; nothing was edited.
    expect(after).toHaveLength(5);
    expect(after.slice(0, 3).map((r) => r[1])).toEqual(["ecdysis_import", "ecdysis_import", "ecdysis_import"]);
    expect(after.slice(3)).toEqual([
      [String(f.ids.a1), "worksheet_import", "false", "Dee Determiner", "female", "null", "null"],
      [String(f.ids.a2), "worksheet_import", "false", "Sam Staff", "male", "null", "null"],
    ]);
    const provenance = await rows(f.conn, `SELECT file_id, sheet, row_number FROM worksheet_determination ORDER BY row_number`);
    const id = href.split("/").pop();
    expect(provenance.map((r) => r.map(String))).toEqual([
      [`upload:${id}`, "specimens", "2"],
      [`upload:${id}`, "specimens", "3"],
    ]);
    const page = await (await f.app.request(href)).text();
    expect(page).not.toContain("/apply-determinations");
    // Said by season: both rows are in the current season.
    expect(page).toContain("recorded 2 determinations");
    expect(page).toContain("from this file");
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a1))).toBe(n.recorded("Bombus", n.detail("Dee Determiner", false, IN("08-01"))));
    expect(notes.get(String(f.ids.a2))).toBe(n.recorded("Bombus vosnesenskii", n.detail("Sam Staff", false, IN("08"))));
    expect(notes.get(String(f.ids.a3))).toContain(n.notRecorded(n.reason.staff_name_not_a_bee!));
    expect(notes.get(String(f.ids.b1))).toContain(n.notRecorded(n.determinerUnknown("Nobody Known")));
    // A second submission of the same page records nothing more.
    expect((await record(f, href, digest!)).status).toBe(303);
    expect(await determinations(f)).toHaveLength(5);
  });

  it("says in the notes of an applied file that a row's other problem is not a determination left unrecorded", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Sam Staff", dateIdentified: IN("08"), disposition: "missing" } },
    ]);
    const { href, digest } = await preview(f, bytes);
    await record(f, href, digest!);
    const note = (await notesOf(f, href)).get(String(f.ids.a2))!;
    expect(note).toContain("Recorded:");
    expect(note).not.toContain("Not recorded");
    expect(note).not.toContain("Will be recorded");
  });

  it("records nothing when the same file is loaded again", async () => {
    const f = await uploadFixture();
    const bytes = await aFile(f);
    const first = await preview(f, bytes);
    await record(f, first.href, first.digest!);
    const again = await preview(f, bytes);
    expect(again.digest).toBeNull();
    expect(again.html).not.toContain(p.determinationsRecord(2));
    // The rows the filter dropped count as the same as Beeline has, not as differing.
    expect(again.html).not.toMatch(/[1-9]\d* rows? differs?\b/);
    expect(await determinations(f)).toHaveLength(5);
  });

  it("records a non-expert row under an expert determination of record once, and not again on the next upload of the file", async () => {
    const f = await uploadFixture();
    // a1's determination of record is an expert's, so a non-expert determination never becomes the record, and the file keeps differing from it.
    const bytes = edited(await f.file(), [{ id: f.ids.a1, set: { sex: "male" } }]);
    const first = await preview(f, bytes);
    expect(first.digest).not.toBeNull();
    await record(f, first.href, first.digest!);
    expect(await written(f)).toEqual([[String(f.ids.a1), "false", "Dee Determiner", "male", "null", "null", `2024-05-03`, "null"]]);
    const again = await preview(f, bytes);
    expect(again.digest).toBeNull();
    expect(await written(f)).toHaveLength(1);
  });

  it("records nothing when another upload already recorded the same determination without changing the record", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [{ id: f.ids.a1, set: { sex: "male" } }]);
    const plan = async () => {
      const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
      if (!parsed.ok) throw new Error("refused");
      return determinationPlan(f.db, parsed.plan);
    };
    const first = await plan();
    const second = await plan();
    expect(first.lines).toHaveLength(1);
    expect(second.lines).toHaveLength(1);
    const rec = { fileName: "x.xlsx", uploadedAt: new Date(), sheet: "specimens", now: new Date() };
    expect(await f.db.transaction().execute((trx) => recordDeterminations(trx, first.lines, { ...rec, uploadId: 1 }))).toBe(true);
    expect(await written(f)).toHaveLength(1);
    expect(await f.db.transaction().execute((trx) => recordDeterminations(trx, second.lines, { ...rec, uploadId: 2 }))).toBe(false);
    expect(await written(f)).toHaveLength(1);
  });

  it("decides the expert flag by the staff mark on the determiner, never by the file", async () => {
    const f = await uploadFixture();
    const ed = await person(f, "Ed Expert");
    await f.conn.run(`INSERT INTO person_expert_event (person_id, is_expert, decided_by) VALUES (${ed}, true, 'staffer')`);
    await person(f, "Pat Plain");
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Ed Expert", dateIdentified: IN("08") } },
      { id: f.ids.a3, set: { scientificName: "Bombus", identifiedBy: "Pat Plain", dateIdentified: IN("08") } },
    ]);
    const { href, digest, html } = await preview(f, bytes);
    expect(html).toContain(p.determinationsBy(1, "Ed Expert", true));
    expect(html).toContain(p.determinationsBy(1, "Pat Plain", false));
    await record(f, href, digest!);
    expect((await written(f)).map((r) => [r[0], r[1], r[2]])).toEqual([
      [String(f.ids.a2), "true", "Ed Expert"],
      [String(f.ids.a3), "false", "Pat Plain"],
    ]);
  });

  it("judges a carried-over name with no linked person as the person the alias table gives it, in the preview and as saved", async () => {
    const f = await uploadFixture();
    const ed = await person(f, "Ed Expert");
    await markEveryName(f.conn, ed);
    const bytes = edited(await f.file(), [{ id: f.ids.a1, set: { scientificName: "Bombus", dateIdentified: IN("08-01") } }]);
    // Dee Determiner is only a name on a1's determination, so the line is not expert while the table does not know the name.
    const plain = await preview(f, bytes);
    expect(plain.html).toContain(p.determinationsBy(1, "Dee Determiner", false));
    await f.conn.run(`INSERT INTO determiner_alias (alias_key, alias, person, person_id) VALUES ('dee determiner', 'Dee Determiner', 'Ed Expert', ${ed})`);
    const { href, digest, html } = await preview(f, bytes);
    expect(html).toContain(p.determinationsBy(1, "Dee Determiner", true));
    await record(f, href, digest!);
    expect((await written(f)).map((r) => [r[0], r[1], r[2]])).toEqual([[String(f.ids.a1), "true", "Dee Determiner"]]);
  });

  it("loads a file from before the expert column was dropped, and ignores that column if a file has it", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Sam Staff", dateIdentified: IN("08") } }], { addColumns: { identifiedByExpert: "true" } });
    const { href, digest } = await preview(f, bytes);
    await record(f, href, digest!);
    expect((await written(f)).map((r) => [r[1], r[2]])).toEqual([["false", "Sam Staff"]]);
  });

  it("holds a changed name or identifier whose date is left as downloaded, and records no date for a cleared one", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [
      { id: f.ids.a1, set: { scientificName: "Bombus" } },
      { id: f.ids.a3, set: vol({ identifiedBy: "Sam Staff" }) },
      { id: f.ids.b1, set: vol({ scientificName: "Bombus", dateIdentified: "" }) },
    ]);
    const { href, digest, html } = await preview(f, bytes);
    expect(html).toContain(p.determinationsRecord(1));
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a1))).toContain(n.cantUse(n.reason.date_unsaid!));
    expect(notes.get(String(f.ids.a3))).toContain(n.cantUse(n.reason.date_unsaid!));
    await record(f, href, digest!);
    expect(await written(f)).toEqual([[String(f.ids.b1), "false", "A Volunteer", "female", "null", "null", "null", "null"]]);
  });

  it("holds a date before the specimen was collected, and one a month early, but not the month it was collected in", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [
      { id: f.ids.a1, set: { dateIdentified: IN("05-01") } },
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Sam Staff", dateIdentified: IN("07") } },
    ]);
    const { href } = await preview(f, bytes);
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a1))).toContain(n.reason.date_before_collection!.replace("{name}", IN("05-01")));
    expect(notes.get(String(f.ids.a2))).toContain(n.willRecord("Bombus", n.detail("Sam Staff", false, IN("07"))));
  });

  it("holds a changed name when the standing determination has nobody to say who identified it", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET determiner_name = NULL WHERE specimen_id = ${f.ids.a3}`);
    const bytes = edited(await f.file(), [{ id: f.ids.a3, set: vol({ scientificName: "Bombus", dateIdentified: IN("08") }) }]);
    const { href } = await preview(f, bytes);
    expect((await notesOf(f, href)).get(String(f.ids.a3))).toContain(n.reason.determiner_unsaid!.replace("identifiedBy", "volunteerIdentifiedBy"));
  });

  it("carries an untouched identifier that names no person over as written", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [{ id: f.ids.a3, set: vol({ scientificName: "Bombus", dateIdentified: IN("08") }) }]);
    const { href, digest } = await preview(f, bytes);
    await record(f, href, digest!);
    expect((await written(f)).map((r) => r[2])).toEqual(["A Volunteer"]);
  });

  it("keeps the standing value of a column the file lacks, and records a blank for one it has", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET caste = 'worker', qualifier = 'cf.' WHERE specimen_id = ${f.ids.a3}`);
    // Without a dateIdentified column, a new identifier would take the standing date, so the row is held.
    const undated = edited(await f.file(), [{ id: f.ids.a3, set: vol({ identifiedBy: "Sam Staff" }) }], { dropColumns: ["volunteerDateIdentified"] });
    const held = await preview(f, undated);
    expect((await notesOf(f, held.href)).get(String(f.ids.a3))).toContain(n.cantUse(n.reason.date_unsaid!));
    const lacking = edited(await f.file(), [{ id: f.ids.a3, set: vol({ identifiedBy: "Sam Staff", dateIdentified: IN("08-01") }) }], { dropColumns: ["volunteerSex", "volunteerCaste"] });
    const first = await preview(f, lacking);
    await record(f, first.href, first.digest!);
    expect(await written(f)).toEqual([[String(f.ids.a3), "false", "Sam Staff", "female", "worker", "cf.", IN("08-01"), "null"]]);
    const f2 = await uploadFixture();
    // The expert's block has a qualifier column, so a blank one there is a qualifier taken away.
    await f2.conn.run(`UPDATE determination SET qualifier = 'cf.' WHERE specimen_id = ${f2.ids.a1}`);
    const blank = edited(await f2.file(), [{ id: f2.ids.a1, set: { identificationQualifier: "", sex: "" } }]);
    const second = await preview(f2, blank);
    await record(f2, second.href, second.digest!);
    expect(await written(f2)).toEqual([[String(f2.ids.a1), "false", "Dee Determiner", "null", "null", "null", "2024-05-03", "null"]]);
  });

  it("never gives a new name the earlier determination's date, when the file's dateIdentified column was deleted (beeline-e9pl)", async () => {
    const f = await uploadFixture();
    // a1's standing determination is dated 2024-05-03. A new name from a file with no dateIdentified column is held, and
    // is not recorded with that date; a file that gives a date of its own records it.
    const undated = edited(await f.file(), [{ id: f.ids.a1, set: { scientificName: "Bombus" } }], { dropColumns: ["dateIdentified"] });
    const held = await preview(f, undated);
    expect((await notesOf(f, held.href)).get(String(f.ids.a1))).toContain(n.cantUse(n.reason.date_unsaid!));
    expect(held.digest).toBeNull();
    expect(await rows(f.conn, `SELECT count(*) FROM determination WHERE specimen_id = ${f.ids.a1} AND channel = 'worksheet_import'`)).toEqual([[0n]]);
    const dated = edited(await f.file(), [{ id: f.ids.a1, set: { scientificName: "Bombus", dateIdentified: IN("08-01") } }]);
    const given = await preview(f, dated);
    await record(f, given.href, given.digest!);
    expect((await rows(f.conn, `SELECT CAST(determined_on AS VARCHAR) FROM determination WHERE specimen_id = ${f.ids.a1} AND channel = 'worksheet_import'`))).toEqual([[IN("08-01")]]);
  });

  it("takes the caste from the file's cell when it has the column, and carries the standing one over only when it lacks it", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET caste = 'worker' WHERE specimen_id IN (${f.ids.a3}, ${f.ids.b1})`);
    // a3 changes its name and leaves caste alone; b1 changes its name and drops the caste column below, in another file.
    const has = edited(await f.file(), [{ id: f.ids.a3, set: vol({ scientificName: "Bombus", dateIdentified: IN("08") }) }]);
    const first = await preview(f, has);
    await record(f, first.href, first.digest!);
    expect((await written(f)).map((r) => r[4])).toEqual(["worker"]);
    const f2 = await uploadFixture();
    await f2.conn.run(`UPDATE determination SET caste = 'worker' WHERE specimen_id = ${f2.ids.a3}`);
    const lacks = edited(await f2.file(), [{ id: f2.ids.a3, set: vol({ scientificName: "Bombus", dateIdentified: IN("08") }) }], { dropColumns: ["volunteerCaste"] });
    const second = await preview(f2, lacks);
    await record(f2, second.href, second.digest!);
    expect((await written(f2)).map((r) => r[4])).toEqual(["null"]);
  });

  it("matches an identifier written as an alias to the person Beeline names, and holds a name two people share", async () => {
    const f = await uploadFixture();
    await person(f, "Lincoln Best");
    await person(f, "Twin Name");
    await person(f, "Twin Name");
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "L.R. Best", dateIdentified: IN("08") } },
      { id: f.ids.a3, set: { scientificName: "Bombus", identifiedBy: "Twin Name", dateIdentified: IN("08") } },
    ]);
    const { href, digest } = await preview(f, bytes);
    expect((await notesOf(f, href)).get(String(f.ids.a3))).toContain(n.reason.determiner_ambiguous!.replace("{name}", "Twin Name"));
    await record(f, href, digest!);
    expect((await written(f)).map((r) => [r[0], r[2]])).toEqual([[String(f.ids.a2), "Lincoln Best"]]);
  });

  it("reads aliases from the store's table, not from the file, and leaves out a released one", async () => {
    const f = await uploadFixture();
    await person(f, "Tabletop Person");
    await person(f, "Released Person");
    // The file has A.S.Jackson for August Jackson, whose given name "Gus" no short name of A.S.Jackson fits; the table lacks the row.
    const gus = await person(f, "August Jackson");
    await f.conn.run(`UPDATE person SET given_name = 'Gus' WHERE entity_id = ${gus}`);
    await f.conn.run(`DELETE FROM determiner_alias WHERE alias_key = 'a.s.jackson'`);
    await f.conn.run(`INSERT INTO determiner_alias (alias_key, alias, person, released) VALUES ('tt', 'TT', 'Tabletop Person', FALSE), ('rel', 'Rel', 'Released Person', TRUE)`);
    const bytes = edited(await f.file(), [
      { id: f.ids.a1, set: { scientificName: "Bombus", identifiedBy: "TT", dateIdentified: IN("08") } },
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "A.S.Jackson", dateIdentified: IN("08") } },
      { id: f.ids.a3, set: { scientificName: "Bombus", identifiedBy: "Rel", dateIdentified: IN("08") } },
    ]);
    const { href, digest } = await preview(f, bytes);
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a2))).toContain("doesn't know a person named A.S.Jackson");
    expect(notes.get(String(f.ids.a3))).toContain("doesn't know a person named Rel");
    await record(f, href, digest!);
    expect((await written(f)).map((r) => [r[0], r[2]])).toEqual([[String(f.ids.a1), "Tabletop Person"]]);
  });

  it("matches a determiner ignoring capitals, full stops and spacing, and holds two people whose names differ only in capitals", async () => {
    const f = await uploadFixture();
    await person(f, "Lincoln Best");
    await person(f, "Mae Twin");
    await person(f, "mae twin");
    const bytes = edited(await f.file(), [
      { id: f.ids.a1, set: { scientificName: "Bombus", identifiedBy: "lincoln best", dateIdentified: IN("08") } },
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "LR  Best", dateIdentified: IN("08") } },
      { id: f.ids.a3, set: { scientificName: "Bombus", identifiedBy: "  Lincoln   Best ", dateIdentified: IN("08") } },
      { id: f.ids.b1, set: vol({ identifiedBy: "Mae Twin" }) },
    ]);
    const { href, digest } = await preview(f, bytes);
    expect((await notesOf(f, href)).get(String(f.ids.b1))).toContain(n.reason.determiner_ambiguous!.replace("{name}", "Mae Twin"));
    await record(f, href, digest!);
    expect((await written(f)).map((r) => r[2])).toEqual(["Lincoln Best", "Lincoln Best", "Lincoln Best"]);
  });

  it("reads a determiner written as an initial and a surname as the one person it fits, and holds one that fits two", async () => {
    const f = await uploadFixture();
    const olivia = await person(f, "Olivia Carril");
    await f.conn.run(`UPDATE person SET display_name = 'Olivia Messinger Carril', family_name = 'Messinger Carril' WHERE entity_id = ${olivia}`);
    await person(f, "Donald Graves");
    await person(f, "Dana Graves");
    await person(f, "Alicia Graves");
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "O. Carril", dateIdentified: IN("08") } },
      { id: f.ids.a3, set: { scientificName: "Bombus", identifiedBy: "D. Graves", dateIdentified: IN("08") } },
      { id: f.ids.b1, set: { scientificName: "Bombus", identifiedBy: "A. Graves", dateIdentified: IN("08") } },
    ]);
    const { href, digest } = await preview(f, bytes);
    expect((await notesOf(f, href)).get(String(f.ids.a3))).toContain(n.reason.determiner_ambiguous!.replace("{name}", "D. Graves"));
    await record(f, href, digest!);
    expect((await written(f)).map((r) => [r[0], r[2]])).toEqual([
      [String(f.ids.a2), "Olivia Messinger Carril"],
      [String(f.ids.b1), "Alicia Graves"],
    ]);
  });

  it("does not record a boolean cell where a person's name belongs", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: { boolean: true } } }]);
    const res = await upload(f, bytes);
    const html = await (await f.app.request(res.headers.get("location")!)).text();
    expect(html).not.toContain("/apply-determinations");
    expect(await written(f)).toEqual([]);
  });

  it("refuses a page whose plan went stale, and anyone but the staff member who uploaded", async () => {
    const f = await uploadFixture();
    const { href } = await preview(f, await aFile(f));
    const stale = await record(f, href, "0".repeat(32));
    expect(stale.status).toBe(200);
    expect(await stale.text()).toContain(p.determinationsChanged);
    expect(await determinations(f)).toHaveLength(3);
    const other = f.appAs("volunteer");
    const body = new FormData();
    body.set("digest", "x");
    expect((await other.request(`${href}/apply-determinations`, { method: "POST", headers: { origin: ORIGIN }, body })).status).toBe(404);
  });

  it("refuses another staff member, and refuses while viewing as somebody else", async () => {
    const f = await uploadFixture();
    await f.conn.run(`INSERT INTO person_admin (person_id) VALUES (${f.delegate})`);
    const { href, digest } = await preview(f, await aFile(f));
    const body = () => {
      const b = new FormData();
      b.set("digest", digest!);
      return b;
    };
    const other = await f.appAs("delegate").request(`${href}/apply-determinations`, { method: "POST", headers: { origin: ORIGIN }, body: body() });
    expect(other.status).toBe(404);
    const viewing = await f.app.request(`${href}/apply-determinations`, { method: "POST", headers: { origin: ORIGIN, cookie: `${IMPERSONATING_COOKIE}=${encodeURIComponent("Vera Volunteer")}` }, body: body() });
    expect(viewing.status).toBe(403);
    expect(await determinations(f)).toHaveLength(3);
  });

  it("records nothing, and says so, when a specimen was identified again between the page and the recording", async () => {
    const f = await uploadFixture();
    const parsed = await planUpload(f.db, await aFile(f), { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const dets = await determinationPlan(f.db, parsed.plan);
    expect(dets.lines).toHaveLength(2);
    // An expert's determination arrives on a2 after the plan was worked out: it is the determination of record now.
    await f.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name, verbatim_identification, determined_on)
       SELECT ${f.ids.a2}, entity_id, true, 'ecdysis_import', 'Late Expert', 'Bombus', DATE '2025-01-01' FROM animal WHERE scientific_name = 'Bombus'`,
    );
    const done = await f.db.transaction().execute((trx) =>
      recordDeterminations(trx, dets.lines, { uploadId: 1, fileName: "x.xlsx", uploadedAt: new Date(), sheet: "specimens", now: new Date() }),
    );
    expect(done).toBe(false);
    // Worked out again from the comparison it was made from, the row is held with its own reason, and the other still goes ahead.
    const again = await determinationPlan(f.db, parsed.plan);
    expect(again.plan.held.map((h) => h.reason)).toContain("determination_changed_since");
    expect(again.lines.map((l) => l.specimenId)).toEqual([f.ids.a1]);
  });

  it("names, on the specimen page, the uploaded file a determination came from, with a link for staff only", async () => {
    const f = await uploadFixture();
    const { href, digest } = await preview(f, await aFile(f));
    await record(f, href, digest!);
    const staff = await (await f.app.request(`/specimens/${f.ids.a2}`)).text();
    expect(staff).toContain(en.record.determinations.channels.uploaded_file);
    expect(staff).toContain(`href="${href}"`);
    expect(staff).not.toContain("imported from a determination worksheet");
    const volunteer = await (await f.appAs("volunteer").request(`/specimens/${f.ids.a2}`)).text();
    expect(volunteer).not.toContain(`href="${href}"`);
  });
});
