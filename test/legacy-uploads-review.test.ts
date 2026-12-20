import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as describeInOrder, expect, it } from "vitest";
import { writeLegacyExport } from "../src/legacy-export.js";
import { legacyName } from "../src/app/legacy-upload.js";
import { determinationPlan } from "../src/app/upload-determinations.js";
import { csvWithNotes } from "../src/app/upload-notes.js";
import { LEGACY_LAYOUT, NOTE_COLUMN, comparePlan, parseAnyUpload, type HeldItem, type UploadPlan } from "../src/app/upload-plan.js";
import { STORE_IDENTITY_SQL, formatSampleChanges, type SampleChange } from "../src/sample-change.js";
import { csvText, readCsvHere } from "../src/app/xlsx-reader.js";
import { rows } from "./helpers.js";
import { UPLOAD_TODAY, uploadFixture, type UploadFixture } from "./upload-fixture.js";
import { buildWorkbook } from "./workbook.js";
import { csvOf } from "./csv.js";

/**
 * Review round 1 of beeline-e9pl: each case is a way a file in old Beeline's format could record, or hold, the wrong thing.
 * The fixture is the one test/legacy-uploads.test.ts describes: a1 (OBA10001) has an expert's determination by "Dee Determiner"
 * (a name, not a person), a2 none, b1 (OBA10004, a settled season) only a volunteer's.
 */
const describe = describeInOrder.concurrent;
const LOG_HEADER = "at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason,store,sample_id";
const A1 = "OBA10001";
const A2 = "OBA10002";
const B1 = "OBA10004";

async function exportMatrix(f: UploadFixture): Promise<string[][]> {
  const path = join(await mkdtemp(join(tmpdir(), "legacy-review-")), "occurrences.csv");
  await writeLegacyExport(f.conn, path, {});
  const read = readCsvHere(new Uint8Array(await readFile(path)));
  if (!read.ok) throw new Error(read.refusal);
  const width = Math.max(...read.sheet.rows.flatMap((r) => [...r.cells.keys()])) + 1;
  return read.sheet.rows.map((r) => Array.from({ length: width }, (_, at) => r.cells.get(at)?.text ?? ""));
}
function edit(matrix: string[][], edits: Record<string, Record<string, string>> = {}, drop: string[] = []): string[][] {
  const head = matrix[0]!;
  const keep = head.map((h, at) => ({ h, at })).filter(({ h }) => !drop.includes(h));
  const field = head.indexOf("fieldNumber");
  return matrix.map((row, i) => keep.map(({ h, at }) => (i === 0 ? row[at]! : (edits[row[field]!]?.[h] ?? row[at]!))));
}
const rowOf = (matrix: string[][], field: string) => matrix.findIndex((r, i) => i > 0 && r[matrix[0]!.indexOf("fieldNumber")] === field) + 1;
async function plan(f: UploadFixture, matrix: string[][], sampleChangesPath: string | null = null): Promise<UploadPlan> {
  const parsed = await parseAnyUpload(csvOf(matrix), { inThread: true });
  if (!parsed.ok) throw new Error(`refused: ${parsed.refusal}`);
  expect(parsed.upload.layout).toBe(LEGACY_LAYOUT);
  return comparePlan(f.db, parsed.upload, { today: UPLOAD_TODAY, legacy: { conn: f.conn, sampleChangesPath } });
}
const heldOf = (p: UploadPlan, reason: string): HeldItem[] => p.held.filter((h) => h.reason === reason);
const lateDetermination = (f: UploadFixture, specimen: number, channel: string, hours: number) =>
  f.conn.run(
    `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name, verbatim_identification, recorded_at)
     SELECT ${specimen}, entity_id, true, '${channel}', 'Ecdysis Determiner', 'Bombus', timezone('UTC', now()) ${hours < 0 ? "-" : "+"} INTERVAL ${Math.abs(hours)} HOUR FROM animal WHERE scientific_name = 'Bombus'`,
  );

describe("item 2: a determination is never credited to someone who did not make it", () => {
  it("holds a blank name edited to a name, with identifiedBy left blank, rather than recording the volunteer as its determiner", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    // b1 has only a volunteer's determination, which the old format shows in its volunteer columns and not in scientificName or identifiedBy.
    expect(matrix[rowOf(matrix, B1) - 1]![matrix[0]!.indexOf("scientificName")]).toBe("");
    const dets = await determinationPlan(f.db, await plan(f, edit(matrix, { [B1]: { scientificName: "Bombus" } })));
    expect(dets.lines).toEqual([]);
    expect(dets.plan.held.filter((h) => h.row === rowOf(matrix, B1)).map((h) => h.reason)).toEqual(["determiner_unknown"]);
  });

  it("records a name with its identifier from a row that showed none, as the file says them", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const dets = await determinationPlan(f.db, await plan(f, edit(matrix, { [B1]: { scientificName: "Bombus", identifiedBy: "Sam Staff" } })));
    expect(dets.lines.map((l) => [l.name, l.determinerName])).toEqual([["Bombus", "Sam Staff"]]);
  });

  it("does not record the volunteer's taxon as the expert's when only identifiedBy was edited on a row that showed no determination", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const dets = await determinationPlan(f.db, await plan(f, edit(matrix, { [B1]: { identifiedBy: "Sam Staff" } })));
    expect(dets.lines).toEqual([]);
    // The name cell is as blank as the export wrote it: the volunteer's taxon is not carried over from the determination of record.
    expect(dets.plan.held.filter((h) => h.row === rowOf(matrix, B1)).map((h) => h.reason)).toEqual(["name_blank"]);
  });

  it("keeps the expert's taxon where only identifiedBy changed on a row that showed the expert's determination", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const dets = await determinationPlan(f.db, await plan(f, edit(matrix, { [A1]: { identifiedBy: "Sam Staff" } })));
    expect(dets.lines.map((l) => [l.name, l.determinerName, l.sex])).toEqual([["Bombus vosnesenskii", "Sam Staff", "female"]]);
  });
});

describe("item 3: a row is not taken as edited when the store changed under it", () => {
  it("(a) holds an edited row when Ecdysis identified the specimen after the file's latest time, though beelineModified did not move", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    await lateDetermination(f, f.ids.a1, "ecdysis_import", 1);
    const p = await plan(f, edit(matrix, { [A1]: { sex: "male" } }));
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "specimen_changed_since").map((h) => h.row)).toEqual([rowOf(matrix, A1)]);
  });

  it("(a) does not hold a row Ecdysis identified before the file was downloaded", async () => {
    const f = await uploadFixture();
    await lateDetermination(f, f.ids.a1, "ecdysis_import", -1);
    const matrix = await exportMatrix(f);
    const p = await plan(f, edit(matrix, { [A1]: { sex: "male" } }));
    expect(heldOf(p, "specimen_changed_since")).toEqual([]);
    expect(p.differences).toHaveLength(1);
  });

  it("(b) records nothing for a name that does not resolve now, as when a taxon was renamed after the download", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    // The taxon is renamed: the node the determinations hold has a new name, and the old one is no longer in the tree.
    await f.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Bombus vosnesenski', parent_id FROM animal WHERE scientific_name = 'Bombus vosnesenskii'`);
    await f.conn.run(`UPDATE determination SET animal_id = (SELECT entity_id FROM animal WHERE scientific_name = 'Bombus vosnesenski')`);
    await f.conn.run(`DELETE FROM animal WHERE scientific_name = 'Bombus vosnesenskii'`);
    const dets = await determinationPlan(f.db, await plan(f, matrix));
    expect(dets.lines).toEqual([]);
    expect(dets.plan.held.filter((h) => h.row === rowOf(matrix, A1)).map((h) => h.reason)).toEqual(["staff_name_unknown"]);
  });

  it("(b) says nothing changed when the cells resolve to the same animal and person as the determination the export shows", async () => {
    const f = await uploadFixture();
    // The determination names a person, so the export writes that person's display name; the file has it written another way.
    await f.conn.run(`UPDATE determination SET determiner_id = (SELECT entity_id FROM person WHERE display_name = 'Sam Staff'), determiner_name = NULL WHERE specimen_id = ${f.ids.a1}`);
    const matrix = await exportMatrix(f);
    expect(matrix[rowOf(matrix, A1) - 1]![matrix[0]!.indexOf("identifiedBy")]).toBe("Sam Staff");
    const compared = await plan(f, edit(matrix, { [A1]: { identifiedBy: "sam staff." } }));
    expect(compared.differences).toHaveLength(1);
    const dets = await determinationPlan(f.db, compared);
    expect(dets.lines).toEqual([]);
    expect(dets.plan.differences).toEqual([]);
    expect(dets.plan.held.filter((h) => h.row === rowOf(matrix, A1))).toEqual([]);
    expect(dets.plan.counts.unchanged.active + dets.plan.counts.unchanged.settled).toBe(compared.counts.unchanged.active + compared.counts.unchanged.settled + 1);
  });
});

describe("item 4: edits to the separate name columns", () => {
  const now = (set: Record<string, string> = {}) => new Map(Object.entries({ scientificName: "Lasioglossum nr. tenax", family: "Halictidae", genus: "Lasioglossum", subgenus: "", specificEpithet: "tenax", ...set }));
  const file = (set: Record<string, string | null> = {}) => new Map<string, string | null>(Object.entries({ scientificName: "Lasioglossum nr. tenax", family: "Halictidae", genus: "Lasioglossum", subgenus: "", specificEpithet: "tenax", ...set }));

  it("never coarsens or strips a qualified name when the parts make the same name", () => {
    expect(legacyName(file({ subgenus: "Dialictus" }), now())).toEqual({ ok: false, kind: "parts_alone" });
    expect(legacyName(file({ genus: "Lasioglossum", specificEpithet: "tenax" }), now())).toEqual({ ok: true, name: "Lasioglossum nr. tenax" });
    expect(legacyName(file({ family: "Apidae" }), now())).toEqual({ ok: false, kind: "parts_alone" });
  });

  it("keeps a subgenus-rank name and a subspecies when only an unrelated part was edited", () => {
    const sub = now({ scientificName: "Lasioglossum (Dialictus)", subgenus: "Dialictus", specificEpithet: "" });
    expect(legacyName(file({ scientificName: "Lasioglossum (Dialictus)", subgenus: "Dialictus", specificEpithet: "", family: "Halictidae " }), sub)).toEqual({ ok: false, kind: "parts_alone" });
    const sp = now({ scientificName: "Bombus mixtus mixtus", genus: "Bombus", specificEpithet: "mixtus" });
    expect(legacyName(file({ scientificName: "Bombus mixtus mixtus", genus: "Bombus", specificEpithet: "mixtus" }), sp)).toEqual({ ok: true, name: "Bombus mixtus mixtus" });
  });

  it("holds an epithet with no genus", () => {
    expect(legacyName(file({ genus: "" }), now())).toEqual({ ok: false, kind: "epithet_without_genus" });
  });

  it("builds a new name from parts that make a different name, and reads both forms edited to one qualified name as agreeing", () => {
    expect(legacyName(file({ specificEpithet: "pacificum" }), now())).toEqual({ ok: true, name: "Lasioglossum pacificum" });
    expect(legacyName(file({ scientificName: "Lasioglossum cf. pacificum", specificEpithet: "pacificum" }), now())).toEqual({ ok: true, name: "Lasioglossum cf. pacificum" });
  });

  it("holds an edit to the subgenus alone, with its own reason, and records nothing", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const p = await plan(f, edit(matrix, { [A1]: { subgenus: "Pyrobombus" } }));
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "name_parts_alone").map((h) => h.row)).toEqual([rowOf(matrix, A1)]);
    const q = await plan(f, edit(matrix, { [A1]: { genus: "", specificEpithet: "mixtus" } }));
    expect(heldOf(q, "name_parts_without_genus").map((h) => h.row)).toEqual([rowOf(matrix, A1)]);
  });
});

describe("item 5: the old sample number is checked too", () => {
  it("holds a row whose sampleId is not the one found by its field number", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const p = await plan(f, edit(matrix, { [A1]: { sampleId: "9999", sex: "male" } }));
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "number_disagrees").map((h) => [h.row, h.detail])).toEqual([[rowOf(matrix, A1), "9999"]]);
  });
});

describe("item 6: a change of sex or caste alone has no date either", () => {
  it("records a changed sex with no date identified, though the determination it came from had one", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const dets = await determinationPlan(f.db, await plan(f, edit(matrix, { [A1]: { sex: "male" } })));
    expect(dets.lines.map((l) => [l.sex, l.determinedOn, l.precision])).toEqual([["male", null, null]]);
  });
});

describe("item 7: a history that cannot be read holds every edited row", () => {
  it("holds with its own reason, and leaves an unedited row alone", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    // A folder where the log should be: reading it fails, which is not the same as there being no log.
    const unreadable = await mkdtemp(join(tmpdir(), "legacy-review-log-"));
    const p = await plan(f, edit(matrix, { [A1]: { sex: "male" } }), unreadable);
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "history_unreadable").map((h) => h.row)).toEqual([rowOf(matrix, A1)]);
    expect(heldOf(await plan(f, matrix, unreadable), "history_unreadable")).toEqual([]);
  });
});

describe("item 8: the lookup reads one snapshot and leaves nothing behind", () => {
  it("leaves the connection outside any transaction and without its temporary tables", async () => {
    const f = await uploadFixture();
    await plan(f, await exportMatrix(f));
    await f.conn.run("BEGIN TRANSACTION");
    await f.conn.run("COMMIT");
    const left = await rows(f.conn, `SELECT table_name FROM duckdb_tables() WHERE temporary AND table_name LIKE 'legacy_upload%'`);
    expect(left).toEqual([]);
  });
});

describe("item 9: reading a CSV", () => {
  it("does not drop the end of a file that has many blank lines", () => {
    const text = `a,b\n${"\n".repeat(30)}1,2\n3,4\n`;
    const read = readCsvHere(new TextEncoder().encode(text), { maxRows: 5 });
    expect(read.ok && read.sheet.rows.map((r) => r.row)).toEqual([1, 32, 33]);
  });

  it("refuses a row with a value at column 100,000", () => {
    const text = `a,b\n${",".repeat(100_000)}x\n`;
    const read = readCsvHere(new TextEncoder().encode(text));
    expect(read).toMatchObject({ ok: false, refusal: "too_wide" });
  });

  it("still refuses a file with more populated rows than the limit", () => {
    const read = readCsvHere(new TextEncoder().encode(`a\n1\n2\n3\n4\n`), { maxRows: 3 });
    expect(read).toMatchObject({ ok: false, refusal: "too_many_rows" });
  });
});

describe("item 10: a formula in scientificName", () => {
  it("is held as a formula and not read as the text it shows", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const body = matrix.slice(1).map((r) => r.map((t) => (t === "" ? null : t)));
    const at = matrix[0]!.indexOf("scientificName");
    const own = body.findIndex((r) => r[matrix[0]!.indexOf("fieldNumber")] === A1);
    const cells: Array<Array<string | null | { formula: string; cached: string }>> = [matrix[0]!, ...body];
    cells[own + 1]![at] = { formula: `"Bombus"&""`, cached: "Bombus" };
    const parsed = await parseAnyUpload(buildWorkbook(cells), { inThread: true });
    if (!parsed.ok) throw new Error(parsed.refusal);
    const p = await comparePlan(f.db, parsed.upload, { today: UPLOAD_TODAY, legacy: { conn: f.conn, sampleChangesPath: null } });
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "holds_formula").map((h) => h.row)).toEqual([rowOf(matrix, A1)]);
  });
});

describe("item 11: a file with the volunteer columns deleted", () => {
  it("is still old Beeline's format, told by the columns only it has", async () => {
    const f = await uploadFixture();
    const matrix = edit(await exportMatrix(f), {}, ["familyVolDet", "genusVolDet", "speciesVolDet", "sexVolDet", "casteVolDet"]);
    const parsed = await parseAnyUpload(csvOf(matrix), { inThread: true });
    expect(parsed.ok && parsed.upload.layout).toBe(LEGACY_LAYOUT);
    // The specimens file is never taken for it.
    const specimens = await parseAnyUpload(await f.file(), { inThread: true });
    expect(specimens.ok && specimens.upload.layout.legacy).toBeUndefined();
  });
});

describe("item 12: the notes file is the person's file with only the note cell added", () => {
  it("keeps the heading's spacing, the rows above the header and the blank lines, and writes the mark without a copy of every byte", async () => {
    const raw = new TextEncoder().encode("﻿A title row\n specimenId , identifiedBy \n\n1,x\n\n2,\"y,z\"\n");
    const read = readCsvHere(raw);
    if (!read.ok) throw new Error(read.refusal);
    const upload = { format: "csv" as const, header: ["specimenId", "identifiedBy"], headerRow: 2, rows: read.sheet.rows.filter((r) => r.row > 2) };
    const out = csvWithNotes(raw, upload as never, new Map([[4, "note one"], [6, "note two"]]));
    expect([...out.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(csvText(out).text.replace(/^﻿/, "")).toBe(`A title row\n" specimenId "," identifiedBy ",${NOTE_COLUMN}\n\n1,x,note one\n\n2,"y,z",note two\n`);
  });
});

describe("review round 2", () => {
  it("holds an edited row when a change in the sample history has a time that cannot be read", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const identity = String(((await rows(f.conn, STORE_IDENTITY_SQL)) as [[string]])[0]![0]);
    const log = [
      { at: "not a time", collector: "name:Casey Collector", sample_number: "UP-1", date_start: "2026-07-14", field: "locality", old_value: "a", new_value: "b", author: "", source: "observation_promotion", reason: "", store: identity, sample_id: String(f.ids.sampleA) },
    ] as SampleChange[];
    const path = join(await mkdtemp(join(tmpdir(), "legacy-review-log-")), "sample-changes.csv");
    await writeFile(path, `${LOG_HEADER}\n${formatSampleChanges(log)}\n`);
    const p = await plan(f, edit(matrix, { [A1]: { sex: "male" } }), path);
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "history_unreadable").map((h) => h.row)).toEqual([rowOf(matrix, A1)]);
  });

  it("counts a row whose determination resolves to the same as still differing when another of its cells differs", async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET determiner_id = (SELECT entity_id FROM person WHERE display_name = 'Sam Staff'), determiner_name = NULL WHERE specimen_id = ${f.ids.a1}`);
    const matrix = await exportMatrix(f);
    const compared = await plan(f, edit(matrix, { [A1]: { identifiedBy: "sam staff.", occurrenceRemarks: "Lost in the mail" } }));
    const dets = await determinationPlan(f.db, compared);
    expect(dets.lines).toEqual([]);
    expect(dets.plan.differences.map((d) => d.unit)).toEqual(["disposition"]);
    expect(dets.plan.counts).toEqual(compared.counts);
  });
});

describe("review round 3", () => {
  it("does not let the lookup's transaction take in, or undo, a write another request makes on the shared connection", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const body = new FormData();
    body.set("file", new File([csvOf(edit(matrix, { [A1]: { sex: "male" } })) as BlobPart], "occurrences.csv", { type: "text/csv" }));
    const res = await f.app.request("/specimens/upload", { method: "POST", headers: { origin: "http://localhost:3054" }, body });
    const href = res.headers.get("location")!;
    // The preview looks the file up while the shared connection saves people, as another request would.
    let done = false;
    const preview = Promise.resolve(f.app.request(href)).then((r: Response) => r.text()).finally(() => (done = true));
    let written = 0;
    while (!done) {
      await f.conn.run(`INSERT INTO person (display_name) VALUES ('Racer ${written}')`);
      written++;
    }
    await preview;
    expect(written).toBeGreaterThan(0);
    expect(Number((await rows(f.conn, `SELECT count(*) FROM person WHERE display_name LIKE 'Racer %'`))[0]![0])).toBe(written);
  });

  const qualified = async () => {
    const f = await uploadFixture();
    await f.conn.run(`UPDATE determination SET qualifier = 'nr.' WHERE specimen_id = ${f.ids.a1}`);
    const matrix = await exportMatrix(f);
    expect(matrix[rowOf(matrix, A1) - 1]![matrix[0]!.indexOf("scientificName")]).toBe("Bombus nr. vosnesenskii");
    return { f, matrix };
  };

  it("holds a row whose name was written without the qualifier, and does not record the qualifier back", async () => {
    const { f, matrix } = await qualified();
    const compared = await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus vosnesenskii" } }));
    const dets = await determinationPlan(f.db, compared);
    expect(dets.lines).toEqual([]);
    expect(dets.plan.held.filter((h) => h.row === rowOf(matrix, A1)).map((h) => h.reason)).toEqual(["qualifier_unclear"]);
    // Held, not counted as the same as Beeline has.
    expect(dets.plan.counts).toEqual(compared.counts);
  });

  it("holds the same row when its sex was changed too, rather than recording a determination that carries the qualifier", async () => {
    const { f, matrix } = await qualified();
    const dets = await determinationPlan(f.db, await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus vosnesenskii", sex: "male" } })));
    expect(dets.lines).toEqual([]);
    expect(dets.plan.held.filter((h) => h.row === rowOf(matrix, A1)).map((h) => h.reason)).toEqual(["qualifier_unclear"]);
  });

  it("records a qualifier the file adds to a name Beeline holds without one, as a new determination (and does not count it as the same)", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    const dets = await determinationPlan(f.db, await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus cf. vosnesenskii" } })));
    expect(dets.plan.held.filter((h) => h.row === rowOf(matrix, A1))).toEqual([]);
    expect(dets.lines.map((l) => [l.specimenId, l.name, l.qualifier])).toEqual([[f.ids.a1, "Bombus vosnesenskii", "cf."]]);
  });

  it("counts the name as the same when the file writes the qualifier Beeline holds, and records another one as a new determination", async () => {
    const { f, matrix } = await qualified();
    const same = await determinationPlan(f.db, await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus nr. vosnesenskii" } })));
    expect(same.lines).toEqual([]);
    expect(same.plan.held.filter((h) => h.row === rowOf(matrix, A1))).toEqual([]);
    const other = await determinationPlan(f.db, await plan(f, edit(matrix, { [A1]: { scientificName: "Bombus aff. vosnesenskii" } })));
    expect(other.lines.map((l) => [l.specimenId, l.qualifier])).toEqual([[f.ids.a1, "aff."]]);
  });

  it("holds a row Ecdysis identified before the download but loaded after the file's latest time", async () => {
    const f = await uploadFixture();
    const matrix = await exportMatrix(f);
    // Entered long ago (recorded_at is in the past), loaded after the file was made.
    await lateDetermination(f, f.ids.a1, "ecdysis_import", -5);
    await f.conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, loaded_at)
       SELECT 'late-1', max(entity_id), timezone('UTC', now()) + INTERVAL 1 HOUR FROM determination WHERE specimen_id = ${f.ids.a1}`,
    );
    const p = await plan(f, edit(matrix, { [A1]: { sex: "male" } }));
    expect(p.differences).toEqual([]);
    expect(heldOf(p, "specimen_changed_since").map((h) => h.row)).toEqual([rowOf(matrix, A1)]);
  });
});
