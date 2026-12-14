import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { NOTE_COLUMN } from "../src/app/upload-plan.js";
import { rows } from "./helpers.js";
import { edited, matrixOf, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * A staff member's specimens file records its changed determinations as new determinations (beeline-kgyd.14). The
 * fixture (test/upload-fixture.ts): UP-1 holds a1 (an expert's determination by Dee Determiner, who is a name and not a
 * person), a2 (none) and a3 (a volunteer's); UP-2, a settled season, holds b1 (a volunteer's). Sam Staff is the staff
 * member signed in, and a person.
 */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const p = en.uploads.page;
const n = en.uploads.notes;

const upload = (f: UploadFixture, file: Uint8Array, cookie?: string) => {
  const body = new FormData();
  body.set("file", new File([file as BlobPart], "determinations.xlsx", { type: XLSX }));
  return f.app.request("/uploads", { method: "POST", headers: { origin: ORIGIN, ...(cookie === undefined ? {} : { cookie }) }, body });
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

/** A file that changes a1's name, names a determination for a2, and has two rows Beeline cannot use. */
const aFile = async (f: UploadFixture) =>
  edited(await f.file(), [
    { id: f.ids.a1, set: { scientificName: "Bombus" } },
    { id: f.ids.a2, set: { scientificName: "Bombus vosnesenskii", sex: "male", identifiedBy: "Sam Staff", identifiedByExpert: "true", dateIdentified: "2026-03" } },
    { id: f.ids.a3, set: { scientificName: "Not a bee" } },
    { id: f.ids.b1, set: { identifiedBy: "Nobody Known" } },
  ]);

describe("a staff member's determinations", () => {
  it("shows what would be recorded and what could not be, before anything changes", async () => {
    const f = await uploadFixture();
    const before = await determinations(f);
    const { html, digest, href } = await preview(f, await aFile(f));
    expect(digest).not.toBeNull();
    expect(html).toContain(p.determinationsRecord(2));
    expect(html).toContain(p.staffOnlyDeterminations.replace("'", "&#39;"));
    expect(html).toContain("ready to record");
    expect(await determinations(f)).toEqual(before);
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a1))).toContain(n.willRecord("Bombus", "Dee Determiner"));
    expect(notes.get(String(f.ids.a2))).toContain(n.willRecord("Bombus vosnesenskii", "Sam Staff"));
    expect(notes.get(String(f.ids.a3))).toContain(n.cantUse(n.reason.staff_name_unknown!.replace("{name}", "Not a bee")));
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
      [String(f.ids.a1), "worksheet_import", "true", "Dee Determiner", "female", "null", "null"],
      [String(f.ids.a2), "worksheet_import", "true", "Sam Staff", "male", "null", "null"],
    ]);
    const provenance = await rows(f.conn, `SELECT file_id, sheet, row_number FROM worksheet_determination ORDER BY row_number`);
    const id = href.split("/").pop();
    expect(provenance.map((r) => r.map(String))).toEqual([
      [`upload:${id}`, "specimens", "2"],
      [`upload:${id}`, "specimens", "3"],
    ]);
    const page = await (await f.app.request(href)).text();
    expect(page).not.toContain("/apply-determinations");
    expect(page).toContain("recorded 2 determinations from this file");
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a1))).toBe(n.recorded("Bombus", "Dee Determiner"));
    expect(notes.get(String(f.ids.a2))).toBe(n.recorded("Bombus vosnesenskii", "Sam Staff"));
    expect(notes.get(String(f.ids.a3))).toContain(n.notRecorded(n.reason.staff_name_unknown!.replace("{name}", "Not a bee")));
    expect(notes.get(String(f.ids.b1))).toContain(n.notRecorded(n.determinerUnknown("Nobody Known")));
    // A second submission of the same page records nothing more.
    expect((await record(f, href, digest!)).status).toBe(303);
    expect(await determinations(f)).toHaveLength(5);
  });

  it("records nothing when the same file is loaded again", async () => {
    const f = await uploadFixture();
    const bytes = await aFile(f);
    const first = await preview(f, bytes);
    await record(f, first.href, first.digest!);
    const again = await preview(f, bytes);
    expect(again.digest).toBeNull();
    expect(again.html).not.toContain(p.determinationsRecord(2));
    expect(await determinations(f)).toHaveLength(5);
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

  it("holds a row whose expert answer is blank, and carries a caste over only while the name and sex stay", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET caste = 'worker' WHERE specimen_id = ${f.ids.a3}`);
    await f.conn.run(`UPDATE determination SET caste = 'worker' WHERE specimen_id = ${f.ids.b1}`);
    const bytes = edited(await f.file(), [
      { id: f.ids.a1, set: { identifiedByExpert: "" } },
      { id: f.ids.a3, set: { identificationQualifier: "cf." } },
      { id: f.ids.b1, set: { scientificName: "Bombus" } },
    ]);
    const { href, digest } = await preview(f, bytes);
    expect((await notesOf(f, href)).get(String(f.ids.a1))).toContain(n.reason.expert_unsaid!);
    await record(f, href, digest!);
    const after = (await rows(f.conn, `SELECT specimen_id, caste, qualifier FROM determination WHERE channel = 'worksheet_import' ORDER BY specimen_id`)).map((r) => r.map(String));
    expect(after).toEqual([
      [String(f.ids.a3), "worker", "cf."],
      [String(f.ids.b1), "null", "null"],
    ]);
  });
});
