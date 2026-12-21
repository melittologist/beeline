import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as describeInOrder, expect, it } from "vitest";
import { writeLegacyExport } from "../src/legacy-export.js";
import { legacyName, nameOfParts } from "../src/app/legacy-upload.js";
import { en } from "../src/app/messages/en.js";
import { determinationPlan } from "../src/app/upload-determinations.js";
import { staffNotes } from "../src/app/upload-notes.js";
import { LEGACY_HOLDS, LEGACY_LAYOUT, NOTE_COLUMN, comparePlan, parseAnyUpload, type HeldItem, type UploadPlan } from "../src/app/upload-plan.js";
import { readCsvHere } from "../src/app/xlsx-reader.js";
import { CURRENT_SEASON, SETTLED_SEASON, rows } from "./helpers.js";
import { UPLOAD_TODAY, uploadFixture, type UploadFixture } from "./upload-fixture.js";
import { csvOf } from "./csv.js";

/**
 * A file in old Beeline's format, which staff download from `/exports/occurrences.csv` and a program's Data tab, edited and
 * uploaded again (beeline-e9pl). A row is found by its field number, never by its specimenId, which is the old
 * specimen number; what it was edited against is beelineModified; the identification is the whole name or the parts.
 * The fixture (test/upload-fixture.ts): a1 (OBA10001, UP-1) has an expert's determination of Bombus vosnesenskii by
 * Dee Determiner, female, dated in 2024; a2 (OBA10002) has none; a3 has no field number; b1 (OBA10004) is in a settled season.
 */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const n = en.uploads.notes;
const A1 = "OBA10001";
const A2 = "OBA10002";

/** What the export writes now, as the CSV a person downloads, as a matrix with its header row first. */
async function exportMatrix(f: UploadFixture): Promise<string[][]> {
  const path = join(await mkdtemp(join(tmpdir(), "legacy-upload-")), "occurrences.csv");
  await writeLegacyExport(f.conn, path, {});
  const read = readCsvHere(new Uint8Array(await readFile(path)));
  if (!read.ok) throw new Error(read.refusal);
  const width = Math.max(...read.sheet.rows.flatMap((r) => [...r.cells.keys()])) + 1;
  return read.sheet.rows.map((r) => Array.from({ length: width }, (_, at) => r.cells.get(at)?.text ?? ""));
}

/** The matrix with cells of the row whose fieldNumber is given set, by heading. `drop` leaves columns out. */
function edit(matrix: string[][], edits: Record<string, Record<string, string>> = {}, drop: string[] = []): string[][] {
  const head = matrix[0]!;
  const keep = head.map((h, at) => ({ h, at })).filter(({ h }) => !drop.includes(h));
  const field = head.indexOf("fieldNumber");
  return matrix.map((row, i) =>
    keep.map(({ h, at }) => (i === 0 ? row[at]! : (edits[row[field]!]?.[h] ?? row[at]!))),
  );
}

const rowOf = (matrix: string[][], field: string) => matrix.findIndex((r, i) => i > 0 && r[matrix[0]!.indexOf("fieldNumber")] === field) + 1;

async function plan(f: UploadFixture, matrix: string[][]): Promise<UploadPlan> {
  const parsed = await parseAnyUpload(csvOf(matrix), { inThread: true });
  if (!parsed.ok) throw new Error(`refused: ${parsed.refusal}`);
  expect(parsed.upload.layout).toBe(LEGACY_LAYOUT);
  return comparePlan(f.db, parsed.upload, { today: UPLOAD_TODAY, legacy: { conn: f.conn, sampleChangesPath: null } });
}
const heldOf = (p: UploadPlan, reason: string): HeldItem[] => p.held.filter((h) => h.reason === reason);
const reasonsOf = (p: UploadPlan) => p.held.map((h) => [h.row, h.reason]);

describe("recognising and reading a file in old Beeline's format", () => {
  it("is told by its columns and not its name, and is read as the format's layout in a CSV and in a workbook", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const parsed = await parseAnyUpload(csvOf(matrix), { inThread: true });
    expect(parsed.ok && parsed.upload.layout).toBe(LEGACY_LAYOUT);
    expect(parsed.ok && parsed.upload.columns.get("fieldNumber")).toBe(matrix[0]!.indexOf("fieldNumber"));
    // The volunteer columns, and every other column the format has, are named as not read.
    const unread = parsed.ok ? parsed.upload.unrecognised.map((u) => u.header) : [];
    for (const c of ["familyVolDet", "genusVolDet", "speciesVolDet", "sexVolDet", "casteVolDet", "locality", "taxonRank"]) expect(unread).toContain(c);
    for (const c of ["fieldNumber", "specimenId", "scientificName", "genus", "identifiedBy", "beelineModified"]) expect(unread).not.toContain(c);
    // The specimens file's own columns do not make a file this format.
    const specimens = await parseAnyUpload(await f.file(), { inThread: true });
    expect(specimens.ok && specimens.upload.layout.legacy).toBeUndefined();
  });

  it("finds a row by its field number, and an unedited file differs from nothing", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const p = await plan(f, matrix);
    expect(p.legacyFormat).toBe(true);
    expect(p.differences).toEqual([]);
    expect(p.notApplied).toEqual([]);
    // The one specimen without a field number cannot be found, and is held for it; the others are matched.
    expect(reasonsOf(p)).toEqual([[rowOf(matrix, ""), "no_field_number"]]);
    expect(p.matched).toHaveLength(3);
  });

  it("never reads the old specimenId as the new id: a row whose old number is another specimen's new id is still its own", async () => {
    const f = await uploadFixture();
    // A specimen whose old specimen number is a2's id in the new Beeline, which a wrong reading would match to a2.
    const [[other]] = (await rows(f.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${f.ids.sampleA}, ${f.ids.a2}, 'OBA20001') RETURNING entity_id`)) as [[number]];
    const matrix = await exportMatrix(f);
    expect(matrix[rowOf(matrix, "OBA20001") - 1]![matrix[0]!.indexOf("specimenId")]).toBe(String(f.ids.a2));
    const p = await plan(f, edit(matrix, { OBA20001: { sex: "male", scientificName: "Bombus" }, [A2]: { sex: "female" } }));
    expect(p.differences.map((d) => d.specimenId)).toEqual([other]);
    expect(p.matched).toContain(other);
    expect(p.held.filter((h) => h.reason !== "no_field_number" && h.row !== rowOf(matrix, A2))).toEqual([]);
  });
});

describe("the identification, from the whole name or the parts", () => {
  it("reads an edited scientificName, with the parts as they were", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const p = await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus" } }));
    expect(p.differences).toHaveLength(1);
    const d = p.differences[0]!;
    expect(d.unit).toBe("determination");
    expect(d.cells.filter((c) => c.differs).map((c) => [c.column, c.was, c.fileSays])).toEqual([["scientificName", "Bombus vosnesenskii", "Bombus"]]);
  });

  it("builds the name from the parts when only the parts were edited: genus and epithet, else genus, else family", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const only = async (set: Record<string, string>) => (await plan(f, edit(matrix, { [A1]: set }))).differences[0]?.cells.find((c) => c.column === "scientificName");
    expect(await only({ specificEpithet: "" })).toMatchObject({ fileSays: "Bombus", differs: true });
    expect(await only({ genus: "", specificEpithet: "", family: "Apidae" })).toMatchObject({ fileSays: "Apidae", differs: true });
    // The subgenus is not in the name.
    expect(await only({ subgenus: "Pyrobombus" })).toBeUndefined();
    expect(nameOfParts({ family: "Apidae", genus: "Bombus", specificEpithet: "mixtus" })).toBe("Bombus mixtus");
    expect(nameOfParts({ family: "Apidae", genus: "Bombus", specificEpithet: "" })).toBe("Bombus");
    expect(nameOfParts({ family: "Apidae", genus: "", specificEpithet: "" })).toBe("Apidae");
  });

  it("reads the name when the parts and the name were both edited and agree, and holds the row when they name different taxa", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const agree = await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus", specificEpithet: "" } }));
    expect(agree.differences.map((d) => d.cells.find((c) => c.column === "scientificName")!.fileSays)).toEqual(["Bombus"]);
    expect(heldOf(agree, "name_columns_disagree")).toEqual([]);

    const disagree = await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus", specificEpithet: "mixtus" } }));
    expect(disagree.differences).toEqual([]);
    const [held] = heldOf(disagree, "name_columns_disagree");
    expect(held).toMatchObject({ row: rowOf(matrix, A1), unit: "determination", detail: "Bombus mixtus\nBombus" });
    // The note says both names.
    const parsed = await parseAnyUpload(csvOf(edit(matrix, { [A1]: { scientificName: "Bombus", specificEpithet: "mixtus" } })), { inThread: true });
    if (!parsed.ok) throw new Error("refused");
    const note = staffNotes(en, parsed.upload, disagree).notes.get(rowOf(matrix, A1))!;
    expect(note).toBe(n.cantUse("the name columns say Bombus mixtus and scientificName says Bombus, which are different names. Change one so they agree, or put one back as it was."));
  });

  it("says the same of a name with a subgenus in brackets, and of case and spacing", () => {
    const now = new Map([["scientificName", "Bombus (Pyrobombus) mixtus"], ["genus", "Bombus"], ["specificEpithet", "mixtus"], ["family", "Apidae"]]);
    const file = (set: Record<string, string>) => new Map<string, string | null>([["scientificName", now.get("scientificName")!], ["family", "Apidae"], ["genus", "Bombus"], ["subgenus", null], ["specificEpithet", "mixtus"], ...Object.entries(set)]);
    expect(legacyName(file({ scientificName: "bombus  mixtus", specificEpithet: "mixtus " }), now)).toEqual({ ok: true, name: "bombus  mixtus" });
    expect(legacyName(file({}), now)).toEqual({ ok: true, name: "Bombus (Pyrobombus) mixtus" });
    expect(legacyName(file({ scientificName: "Bombus vosnesenskii", specificEpithet: "bifarius" }), now)).toEqual({ ok: false, kind: "disagree", fromParts: "Bombus bifarius", fromName: "Bombus vosnesenskii" });
  });

  it("reads identifiedBy, sex, caste and occurrenceRemarks as the specimens file does, and never the volunteer columns", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const p = await plan(f, edit(matrix, {
      [A1]: { sex: "male", identifiedBy: "Dee Determiner", occurrenceRemarks: "Lost in the mail", caste: "drone" },
      [A2]: { familyVolDet: "Apidae", genusVolDet: "Bombus", speciesVolDet: "mixtus", sexVolDet: "male", casteVolDet: "worker" },
    }));
    expect(p.differences.map((d) => [d.unit, d.row, d.cells.filter((c) => c.differs).map((c) => c.column)])).toEqual([
      ["determination", rowOf(matrix, A1), ["sex", "caste"]],
      ["disposition", rowOf(matrix, A1), ["occurrenceRemarks"]],
    ]);
    // Nothing was said of the volunteer columns' row: they are not read.
    expect(p.differences.some((d) => d.row === rowOf(matrix, A2))).toBe(false);
    expect(p.held.filter((h) => h.row === rowOf(matrix, A2))).toEqual([]);
  });

  it("is read in a workbook the same as in a CSV", async () => {
    const f = await uploadFixture();
    const matrix = edit(await exportMatrix(f), { [A1]: { scientificName: "Bombus" } });
    const { writeXlsx } = await import("../src/app/xlsx.js");
    const book = writeXlsx({ sheetName: "occurrences", header: matrix[0]! }, matrix.slice(1).map((r) => r.map((t) => (t === "" ? null : t))));
    const parsed = await parseAnyUpload(book, { inThread: true });
    if (!parsed.ok) throw new Error(parsed.refusal);
    expect(parsed.upload.layout).toBe(LEGACY_LAYOUT);
    const fromBook = await comparePlan(f.db, parsed.upload, { today: UPLOAD_TODAY, legacy: { conn: f.conn, sampleChangesPath: null } });
    expect(fromBook.differences).toEqual((await plan(f, matrix)).differences);
  });
});

describe("what the file was edited against: beelineModified", () => {
  it("holds an edited row whose beelineModified is not the specimen's now, and not an unedited one", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const stale = `${SETTLED_SEASON}-01-01T00:00:00Z`;
    const p = await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus", beelineModified: stale }, [A2]: { beelineModified: stale } }));
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "specimen_changed_since").map((h) => [h.row, h.unit, h.column])).toEqual([[rowOf(matrix, A1), "determination", "scientificName"]]);
    const parsed = await parseAnyUpload(csvOf(matrix), { inThread: true });
    if (!parsed.ok) throw new Error("refused");
    expect(staffNotes(en, parsed.upload, p).notes.get(rowOf(matrix, A1))).toContain(n.reason.specimen_changed_since);
  });

  it("holds an edited row as changed when the specimen changed after the download, to the second", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    // A determination recorded later than the second the download was made in: its time is now the row's.
    await f.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name, verbatim_identification, recorded_at)
       SELECT ${f.ids.a1}, entity_id, false, 'in_app', 'A Volunteer', 'Bombus', timezone('UTC', now()) + INTERVAL 1 HOUR FROM animal WHERE scientific_name = 'Bombus'`,
    );
    const p = await plan(f, edit(matrix, { [A1]: { sex: "male" } }));
    expect(heldOf(p, "specimen_changed_since").map((h) => h.row)).toEqual([rowOf(matrix, A1)]);
  });

  it("holds every edited row of a file with no beelineModified column, as the column missing", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const p = await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus" }, [A2]: { occurrenceRemarks: "x" } }, ["beelineModified"]));
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "column_missing").map((h) => [h.row, h.detail])).toEqual([
      [rowOf(matrix, A1), "beelineModified"],
      [rowOf(matrix, A2), "beelineModified"],
    ]);
  });
});

describe("a file a spreadsheet rewrote on the way through", () => {
  it("holds a beelineModified it turned into a date, with a note that says so", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const p = await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus", beelineModified: `12/15/${CURRENT_SEASON} 0:21` } }));
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "modified_unreadable").map((h) => [h.row, h.detail])).toEqual([[rowOf(matrix, A1), `12/15/${CURRENT_SEASON} 0:21`]]);
    const parsed = await parseAnyUpload(csvOf(matrix), { inThread: true });
    if (!parsed.ok) throw new Error("refused");
    expect(staffNotes(en, parsed.upload, p).notes.get(rowOf(matrix, A1))).toBe(n.cantUse(n.reason.modified_unreadable!));
  });

  it("holds a field number written in scientific notation, and matches it to no specimen", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE specimen SET field_number = '123456789012345678' WHERE entity_id = ${f.ids.a2}`);
    const matrix = await exportMatrix(f);
    const p = await plan(f, edit(matrix, { "123456789012345678": { fieldNumber: "1.23457E+17", sex: "male" } }));
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "field_number_unknown").map((h) => [h.row, h.detail, h.specimenId])).toEqual([[rowOf(matrix, "123456789012345678"), "1.23457E+17", null]]);
    expect(p.matched).not.toContain(f.ids.a2);
    const parsed = await parseAnyUpload(csvOf(matrix), { inThread: true });
    if (!parsed.ok) throw new Error("refused");
    expect(staffNotes(en, parsed.upload, p).notes.get(rowOf(matrix, "123456789012345678"))).toBe(
      n.cantUse(n.reason.field_number_unknown!.replace("{name}", "1.23457E+17")),
    );
  });

  it("does not match a field number that lost its leading zeros to another specimen's, since the old specimen number disagrees", async () => {
    const f = await uploadFixture();
    // Two specimens whose numbers differ only in leading zeros: a spreadsheet turns the first into the second.
    await rows(f.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${f.ids.sampleA}, 71, '0012345') RETURNING entity_id`);
    const [[second]] = (await rows(f.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${f.ids.sampleA}, 72, '12345') RETURNING entity_id`)) as [[number]];
    const matrix = await exportMatrix(f);
    // The file has only the first, now numbered 12345, which is the second's number.
    const only = matrix.filter((r, i) => i === 0 || r[matrix[0]!.indexOf("fieldNumber")] !== "12345");
    const p = await plan(f, edit(only, { "0012345": { fieldNumber: "12345", sex: "male", scientificName: "Bombus" } }));
    expect(p.differences).toEqual([]);
    expect(p.matched).not.toContain(second);
    expect(heldOf(p, "number_disagrees").map((h) => [h.row, h.detail])).toEqual([[rowOf(only, "0012345"), "71"]]);
    // Clear to the person: the old note for a field number that is not this specimen's.
    const parsed = await parseAnyUpload(csvOf(only), { inThread: true });
    if (!parsed.ok) throw new Error("refused");
    expect(staffNotes(en, parsed.upload, p).notes.get(rowOf(only, "0012345"))).toBe(n.cantUse(n.reason.number_disagrees!));
  });

  it("holds a row for a field number that names more than one specimen, and one that is blank", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE specimen SET field_number = '${A1}' WHERE entity_id = ${f.ids.a2}`);
    const matrix = await exportMatrix(f);
    const p = await plan(f, matrix);
    expect(heldOf(p, "field_number_shared").map((h) => h.detail)).toEqual([A1, A1]);
    expect(heldOf(p, "no_field_number")).toHaveLength(1);
    for (const h of [...heldOf(p, "field_number_shared"), ...heldOf(p, "no_field_number")]) expect(h.specimenId).toBeNull();
  });

  it("holds a row for a field number that is on the file twice", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const doubled = [...matrix, matrix[rowOf(matrix, A1) - 1]!];
    const p = await plan(f, doubled);
    expect(heldOf(p, "repeated").map((h) => h.row)).toEqual([rowOf(matrix, A1), matrix.length + 1]);
  });
});

describe("a changed identification is recorded with no date", () => {
  it("records a new name with no date identified, never the earlier determination's", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const compared = await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus" } }));
    const dets = await determinationPlan(f.db, compared);
    expect(dets.plan.held.filter((h) => h.reason !== "no_field_number")).toEqual([]);
    expect(dets.lines.map((l) => [l.name, l.determinedOn, l.precision, l.determinerName])).toEqual([["Bombus", null, null, "Dee Determiner"]]);
  });

  it("takes the readings of src/determination-fields.ts: a sex of f with a caste of queen is recorded as female and gyne", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const compared = await plan(f, edit(matrix, { [A1]: { sex: "f", caste: "queen" } }));
    expect(compared.held.filter((h) => h.reason === "sex_unknown" || h.reason === "caste_unknown")).toEqual([]);
    const dets = await determinationPlan(f.db, compared);
    expect(dets.lines.map((l) => [l.specimenId, l.sex, l.caste])).toEqual([[f.ids.a1, "female", "gyne"]]);
  });

  it("records nothing for a row that only spells the standing sex or caste another way, though the standing determination is dated", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET caste = 'gyne' WHERE specimen_id = ${f.ids.a1}`);
    const matrix = await exportMatrix(f);
    for (const cells of [{ sex: "f" }, { caste: "queen" }, { sex: "f", caste: "queen" }] as Array<Record<string, string>>) {
      const compared = await plan(f, edit(matrix, { [A1]: cells }));
      const dets = await determinationPlan(f.db, compared);
      expect(dets.lines, JSON.stringify(cells)).toEqual([]);
      expect(dets.plan.held.filter((h) => h.row === rowOf(matrix, A1)), JSON.stringify(cells)).toEqual([]);
      expect(dets.plan.counts.withDifferences.active + dets.plan.counts.withDifferences.settled, JSON.stringify(cells)).toBe(0);
    }
  });

  it("is recorded through the app, from the CSV, as a new determination with no date", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const body = new FormData();
    body.set("file", new File([csvOf(edit(matrix, { [A1]: { specificEpithet: "" } })) as BlobPart], "occurrences.csv", { type: "text/csv" }));
    const res = await f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN }, body });
    expect(res.status).toBe(303);
    const href = res.headers.get("location")!;
    const html = await (await f.app.request(href)).text();
    const digest = /name="digest" value="([0-9a-f]+)"/.exec(html)?.[1];
    expect(digest).toBeDefined();
    // The page says the file's own columns are mostly unread, and does not tell a CSV's owner it was copied.
    expect(html).toContain("This file is in the old Beeline&#39;s format.");
    const apply = new FormData();
    apply.set("digest", digest!);
    expect((await f.app.request(`${href}/apply-determinations`, { method: "POST", headers: { origin: ORIGIN }, body: apply })).status).toBe(303);
    const made = await rows(f.conn, `SELECT d.determined_on, d.determined_on_precision, a.scientific_name, d.channel FROM determination d JOIN animal a ON a.entity_id = d.animal_id WHERE d.specimen_id = ${f.ids.a1} ORDER BY d.entity_id DESC LIMIT 1`);
    expect(made[0]!.map(String)).toEqual(["null", "null", "Bombus", "worksheet_import"]);
    const notes = readCsvHere(new Uint8Array(await (await f.app.request(`${href}/notes`)).arrayBuffer()));
    if (!notes.ok) throw new Error(notes.refusal);
    const head = [...notes.sheet.rows[0]!.cells.values()].map((c) => c.text);
    expect(head.at(-1)).toBe(NOTE_COLUMN);
  });
});

describe("who may upload it", () => {
  it("refuses a volunteer's file in this format whole, and keeps nothing", async () => {
    const f = await uploadFixture("volunteer");
    const matrix = await exportMatrix(f);
    const body = new FormData();
    body.set("file", new File([csvOf(matrix) as BlobPart], "occurrences.csv", { type: "text/csv" }));
    const res = await f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN }, body });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(en.uploads.refused.staff_only_legacy!.replaceAll("'", "&#39;"));
    expect(Number((await rows(f.conn, `SELECT count(*) FROM upload`))[0]![0])).toBe(0);
  });
});

describe("the upload page says what this format can and cannot change", () => {
  const esc = (t: string) => t.replaceAll("'", "&#39;");
  it("describes it on the specimens page for staff, in the catalog's words, and not for a volunteer or on the samples page", async () => {
    const staff = await uploadFixture();
    const w = en.uploads.what;
    const html = await (await staff.app.request("/specimens/upload")).text();
    expect(html).toContain(esc(w.legacyHeading));
    expect(html).toContain(esc(w.legacyIntro));
    for (const line of w.legacy) expect(html).toContain(esc(line.columns));
    expect(html).toContain(esc(en.uploads.form.fileHint));
    expect(en.uploads.form.fileHint).toMatch(/A file may have only the rows you changed/);
    expect(await (await staff.app.request("/samples/upload")).text()).not.toContain(esc(w.legacyHeading));
    const volunteer = await uploadFixture("volunteer");
    expect(await (await volunteer.app.request("/specimens/upload")).text()).not.toContain(esc(w.legacyHeading));
  });
});

describe("every reason of this format is shown", () => {
  it("has a note in the catalog for each, in plain words", () => {
    for (const reason of LEGACY_HOLDS) expect(en.uploads.notes.reason[reason], reason).toMatch(/[a-z]/);
  });
});
