import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { NOTE_COLUMN } from "../src/app/upload-plan.js";
import { CURRENT_SEASON, rows } from "./helpers.js";
import { edited, matrixOf, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * What the staff specimens file can say about sex and caste (beeline-ps3d): the reader in src/determination-fields.ts is what the
 * upload records, so "f" is female, "queen" is gyne, a caste word in the sex column is the caste, and a caste with no sex gives the sex.
 * The fixture is the one test/staff-determinations.test.ts describes: a1 holds a female's expert determination by Dee Determiner
 * with no caste, and a2 has none.
 */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const n = en.uploads.notes;
const IN = (month: string) => `${CURRENT_SEASON}-${month}`;

const upload = (f: UploadFixture, file: Uint8Array) => {
  const body = new FormData();
  body.set("file", new File([file as BlobPart], "determinations.xlsx", { type: XLSX }));
  return f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN }, body });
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
  const m = matrixOf(new Uint8Array(await (await f.app.request(`${href}/notes`)).arrayBuffer()));
  const note = m[0]!.indexOf(NOTE_COLUMN);
  const at = m[0]!.indexOf("specimenId");
  return new Map(m.slice(1).map((r) => [r[at]!, r[note] ?? ""]));
}

const written = async (f: UploadFixture) =>
  (await rows(f.conn, `SELECT specimen_id, sex, caste FROM determination WHERE channel = 'worksheet_import' ORDER BY entity_id`)).map((r) => r.map(String));

/** a2 named, by Sam Staff, with the sex and caste cells given. */
const naming = (f: UploadFixture, cells: { sex: string; caste: string }) => ({
  id: f.ids.a2,
  set: { scientificName: "Bombus vosnesenskii", identifiedBy: "Sam Staff", dateIdentified: IN("08"), ...cells },
});
const detail = n.detail("Sam Staff", false, IN("08"));

describe("what a staff file can say about sex and caste", () => {
  it.each([
    ["queen in the caste column is gyne, and gives the sex", { sex: "", caste: "queen" }, ["female", "gyne"]],
    ["f and m in the sex column are female and male", { sex: "f", caste: "" }, ["female", "null"]],
    ["m is male", { sex: "m", caste: "" }, ["male", "null"]],
    ["a caste word in the sex column is the caste, with the sex it implies", { sex: "worker", caste: "" }, ["female", "worker"]],
    ["the same caste in both columns is that caste", { sex: "queen", caste: "gyne" }, ["female", "gyne"]],
    ["a caste with a blank sex records the sex the caste implies", { sex: "", caste: "drone" }, ["male", "drone"]],
    ["a gynandromorph worker is taken, as before", { sex: "gynandromorph", caste: "worker" }, ["gynandromorph", "worker"]],
  ])("%s", async (_what, cells, [sex, caste]) => {
    const f = await uploadFixture();
    const { href, digest } = await preview(f, edited(await f.file(), [naming(f, cells)]));
    expect(digest).not.toBeNull();
    // The note says what will be recorded where that is not what the cells say.
    const said = (await notesOf(f, href)).get(String(f.ids.a2))!;
    const asCells = cells.sex === sex && cells.caste === (caste === "null" ? "" : caste);
    const as = n.recordedAs(sex ?? null, caste === "null" ? null : (caste ?? null));
    expect(said).toContain(n.willRecord("Bombus vosnesenskii", asCells ? detail : detail + as));
    if (asCells) expect(said).not.toContain(", sex ");
    await record(f, href, digest!);
    expect(await written(f)).toEqual([[String(f.ids.a2), sex, caste]]);
    // The same file again records nothing.
    const again = await preview(f, edited(await f.file(), [naming(f, cells)]));
    expect(again.digest).toBeNull();
  });

  it("words the note as the sex and caste that will be recorded", () => {
    expect(n.willRecord("Bombus", detail + n.recordedAs("female", "gyne"))).toBe(`Will be recorded as a new determination: Bombus, by ${detail}, sex female, caste gyne.`);
    expect(n.recordedAs("male", null)).toBe(", sex male");
    expect(n.recordedAs(null, "gyne")).toBe(", caste gyne");
  });

  it("holds a drone that is female, and a word that is no sex or caste", async () => {
    const f = await uploadFixture();
    const drone = await preview(f, edited(await f.file(), [naming(f, { sex: "female", caste: "drone" })]));
    expect((await notesOf(f, drone.href)).get(String(f.ids.a2))).toContain(n.cantUse(n.reason.caste_sex!));
    expect(drone.digest).toBeNull();
    const king = await preview(f, edited(await f.file(), [naming(f, { sex: "", caste: "king" })]));
    expect((await notesOf(f, king.href)).get(String(f.ids.a2))).toContain(n.cantUse(n.reason.caste_unknown!));
    const sex = await preview(f, edited(await f.file(), [naming(f, { sex: "unknown", caste: "" })]));
    expect((await notesOf(f, sex.href)).get(String(f.ids.a2))).toContain(n.cantUse(n.reason.sex_unknown!));
  });

  it("is no change for a row as Beeline has it, and for one that only spells the same sex or caste another way", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET caste = 'gyne' WHERE specimen_id = ${f.ids.a1}`);
    const untouched = await preview(f, await f.file());
    expect(untouched.digest).toBeNull();
    expect((await notesOf(f, untouched.href)).get(String(f.ids.a1))).toBe("");
    // a1 is a female gyne: "f" and "queen" are the same determination, so nothing is recorded and the row is not a difference.
    const spelled = await preview(f, edited(await f.file(), [{ id: f.ids.a1, set: { sex: "f", caste: "queen" } }]));
    expect(spelled.digest).toBeNull();
    expect((await notesOf(f, spelled.href)).get(String(f.ids.a1))).toBe("");
    expect(spelled.html).not.toMatch(/[1-9]\d* rows? differs?\b/);
  });

  it("carries the standing caste when the file has no caste column and the sex cell spells the standing sex another way", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET caste = 'worker' WHERE specimen_id = ${f.ids.a1}`);
    const same = await preview(f, edited(await f.file(), [{ id: f.ids.a1, set: { sex: "f" } }], { dropColumns: ["caste"] }));
    expect(same.digest).toBeNull();
    expect((await notesOf(f, same.href)).get(String(f.ids.a1))).toBe("");
    expect(same.html).not.toMatch(/[1-9]\d* rows? differs?\b/);
    // The caste word in the sex cell for the standing caste is no change either. For another caste it is held: a file that lacks the caste
    // column is completed with Beeline's own caste, which the sex cell then contradicts.
    const sameWord = await preview(f, edited(await f.file(), [{ id: f.ids.a1, set: { sex: "worker" } }], { dropColumns: ["caste"] }));
    expect(sameWord.digest).toBeNull();
    expect((await notesOf(f, sameWord.href)).get(String(f.ids.a1))).toBe("");
    const other = await preview(f, edited(await f.file(), [{ id: f.ids.a1, set: { sex: "queen" } }], { dropColumns: ["caste"] }));
    expect(other.digest).toBeNull();
    expect((await notesOf(f, other.href)).get(String(f.ids.a1))).toContain(n.cantUse(n.reason.sex_unknown!));
  });
});
