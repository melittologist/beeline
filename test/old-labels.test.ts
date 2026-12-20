import { access, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { dateLine, collectorLine } from "../src/old-label-text.js";
import { loadOldLabels } from "../src/load-old-labels.js";
import { carriesCoordinates, linkOldLabels } from "../src/link-old-labels.js";
import { describeBatches, loadPendingBatches } from "../src/old-label-batches.js";
import type { DriveFile } from "../src/drive-service-account.js";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { CURRENT_SEASON, createMemoryDb, insertCleanSample, rows, SETTLED_SEASON } from "./helpers.js";
import { promotedStore } from "./promoted-store.js";

/**
 * Old Beeline's printed labels (beeline-pmze.3): the loader, the linker, and the two views that read the links.
 * Every person is invented, and so is every place.
 */

const SHEETS_HEADER = "source_file,source_container,source_sha256,drive_file_id,made_at,kind,layout,status,pages,labels,problems,also_seen_as,found_in,extraction_id";
const LABELS_HEADER = "source_file,source_container,source_sha256,drive_file_id,made_at,kind,layout,page,cell,location_text,coordinates_text,date_text,collector_text,method_text,number_text,extraction_id";

const sha = (c: string) => c.repeat(64);

interface SheetFixture {
  hash: string;
  name?: string;
  madeAt: string;
  kind: string;
  status?: string;
  layout?: string;
  /** What the sheets file says the sheet holds, where that is not the count of labels. */
  claims?: number;
  problems?: string;
  labels?: { page?: number; cell: number; date: string; collector: string; number: string; location?: string; coordinates?: string }[];
}

async function writeExtraction(sheets: SheetFixture[], ids: { sheets?: string; labels?: string } = {}): Promise<{ labelsFile: string; sheetsFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), "old-labels-"));
  const sheetLines = [SHEETS_HEADER];
  const labelLines = [LABELS_HEADER];
  for (const s of sheets) {
    const name = s.name ?? `labels_${s.madeAt.replace(/T.*/, "")}.pdf`;
    const layout = s.layout ?? "six_fields";
    sheetLines.push([name, "", sha(s.hash), s.kind === "labels" ? `drive-${s.hash}` : "", s.madeAt, s.kind, layout, s.status ?? "ok", "1", String(s.claims ?? s.labels?.length ?? 0), s.problems ?? "", "", "x", ids.sheets ?? "ex-1"].join(","));
    for (const l of s.labels ?? []) {
      labelLines.push([name, "", sha(s.hash), "", s.madeAt, s.kind, layout, String(l.page ?? 1), String(l.cell), l.location ?? "USA:OR:BentonCo Testville", l.coordinates ?? "44.100 -123.100 50m", l.date, l.collector, "net", l.number, ids.labels ?? "ex-1"].join(","));
    }
  }
  const labelsFile = join(dir, "labels.csv");
  const sheetsFile = join(dir, "labels.sheets.csv");
  await writeFile(labelsFile, labelLines.join("\n") + "\n");
  await writeFile(sheetsFile, sheetLines.join("\n") + "\n");
  return { labelsFile, sheetsFile };
}

const load = (conn: DuckDBConnection, files: { labelsFile: string; sheetsFile: string }) =>
  loadOldLabels(conn, { ...files, sourceFileId: "stored-csv-id", reference: "test" });

describe("loading the sheets", () => {
  test("a sheet is loaded once, and the labels of a warnings or an uploaded sheet are not loaded", async () => {
    const { conn } = await createMemoryDb();
    const files = await writeExtraction([
      { hash: "a", madeAt: "2026-03-30T12:42:44", kind: "labels", labels: [{ cell: 0, date: "5.IV2026-1.1", collector: "A.Quillfeather", number: "26000001" }, { cell: 1, date: "5.IV2026-1.2", collector: "A.Quillfeather", number: "26000002" }] },
      { hash: "b", madeAt: "2026-03-30T12:42:44", kind: "warnings", labels: [{ cell: 0, date: "5.IV2026-1.1", collector: "A.Quillfeather", number: "26000001" }] },
      { hash: "c", madeAt: "2026-03-13T08:00:00", kind: "uploaded", labels: [{ cell: 0, date: "1.I2026-9", collector: "B.Reedwhistle", number: "UP-1" }] },
      { hash: "d", madeAt: "2025-05-01T08:00:00", kind: "unknown", layout: "location_with_coordinates", labels: [{ cell: 4, date: "1.V2025-2.1", collector: "C.Thistledown", number: "25000100", coordinates: "" }] },
      { hash: "e", madeAt: "2025-05-02T08:00:00", kind: "labels", status: "blank" },
      { hash: "g", madeAt: "2025-05-04T08:00:00", kind: "labels", status: "empty" },
      { hash: "h", madeAt: "2025-05-05T08:00:00", kind: "labels", problems: "3 labels have a date line that is not a date", labels: [{ cell: 0, date: "x", collector: "A.Quillfeather", number: "25000300" }] },
      { hash: "f", madeAt: "2025-05-03T08:00:00", kind: "labels", status: "failed" },
    ]);

    const first = await load(conn, files);
    expect(first.sheets).toEqual({ inFile: 8, loaded: 5, alreadyHeld: 0, refused: 3 });
    // Left out so that a later extraction can load them, each with its reason
    expect(first.refused.map((r) => [r.file.replace(/^labels_/, ""), r.why.split(":")[0]])).toEqual([
      ["2025-05-03.pdf", "failed in extraction"],
      ["2025-05-04.pdf", "no labels were read from a file that is not provably blank"],
      ["2025-05-05.pdf", "problems reading it"],
    ]);
    expect(first.loadedByKind).toEqual({ labels: 2, unknown: 1, uploaded: 1, warnings: 1 });
    expect(first.labels.stored).toBe(3);
    expect(first.labels.leftOutByKind).toEqual({ uploaded: 1, warnings: 1 });
    expect(first.storedByYear).toEqual({ "2025": 1, "2026": 2 });
    expect(first.storedByKind).toEqual({ labels: 2, unknown: 1 });

    // The sheet rows are all there, with where they came from; the labels only of the loaded kinds
    expect(await rows(conn, `SELECT kind, count(*) FROM old_label_sheet GROUP BY kind ORDER BY kind`)).toEqual([["labels", 2n], ["unknown", 1n], ["uploaded", 1n], ["warnings", 1n]]);
    expect(await rows(conn, `SELECT s.kind, count(*) FROM old_printed_label l JOIN old_label_sheet s ON s.sha256 = l.sheet_sha256 GROUP BY 1 ORDER BY 1`)).toEqual([["labels", 2n], ["unknown", 1n]]);
    expect(await rows(conn, `SELECT source_file_id, reference, strftime(made_at, '%Y-%m-%d %H:%M:%S'), drive_file_id FROM old_label_sheet WHERE sha256 = '${sha("a")}'`)).toEqual([
      ["stored-csv-id", "test", "2026-03-30 12:42:44", "drive-a"],
    ]);
    expect(await rows(conn, `SELECT drive_file_id FROM old_label_sheet WHERE sha256 = '${sha("b")}'`)).toEqual([[null]]);
    // The texts as extracted, with the empty coordinates kept empty
    expect(await rows(conn, `SELECT page, "cell", coordinates_text, date_text FROM old_printed_label WHERE sheet_sha256 = '${sha("d")}'`)).toEqual([[1, 4, "", "1.V2025-2.1"]]);

    // Loading the same extraction again skips every sheet and changes nothing
    const again = await load(conn, files);
    expect(again.sheets).toEqual({ inFile: 8, loaded: 0, alreadyHeld: 5, refused: 3 });
    expect(again.labels.stored).toBe(0);
    expect(await rows(conn, `SELECT (SELECT count(*) FROM old_label_sheet), (SELECT count(*) FROM old_printed_label)`)).toEqual([[5n, 3n]]);
    // The blank page is a sheet with no labels
    expect(await rows(conn, `SELECT file_name FROM old_label_sheet WHERE sha256 = '${sha("e")}'`)).toEqual([["labels_2025-05-02.pdf"]]);
    expect(await rows(conn, `SELECT labels_file_id, sheets_in_file, sheets_loaded, extraction_id FROM old_label_batch`)).toEqual([["stored-csv-id", 8, 5, "ex-1"]]);
  });

  test("refuses the whole batch when the files are two extractions, or the sheets claim labels the file lacks", async () => {
    const { conn } = await createMemoryDb();
    const sheet = { hash: "a", madeAt: "2026-03-30T12:42:44", kind: "labels", labels: [label(0, "5.IV2026-1.1", "A.Quillfeather", "26000001")] };
    await expect(load(conn, await writeExtraction([sheet], { sheets: "ex-2", labels: "ex-1" }))).rejects.toThrow(/not one extraction/);
    await expect(load(conn, await writeExtraction([{ ...sheet, claims: 2 }]))).rejects.toThrow(/claims labels the labels file does not hold/);
    // Labels on a sheet the sheets file does not list: build it by hand
    const files = await writeExtraction([sheet]);
    const other = await writeExtraction([{ ...sheet, hash: "b" }]);
    await expect(load(conn, { labelsFile: other.labelsFile, sheetsFile: files.sheetsFile })).rejects.toThrow(/does not list/);
    expect(await rows(conn, `SELECT (SELECT count(*) FROM old_label_sheet), (SELECT count(*) FROM old_printed_label), (SELECT count(*) FROM old_label_batch)`)).toEqual([[0n, 0n, 0n]]);
  });

  test("reports a held sheet whose kind, name or time differ from the batch's", async () => {
    const { conn } = await createMemoryDb();
    const labels = [label(0, "5.IV2026-1.1", "A.Quillfeather", "26000001")];
    await load(conn, await writeExtraction([{ hash: "a", madeAt: "2026-03-30T12:42:44", kind: "unknown", name: "labels_mystery_2026-3-30T12.42.44.pdf", labels }]));
    const second = await loadOldLabels(conn, { ...(await writeExtraction([{ hash: "a", madeAt: "2026-03-30T12:42:44", kind: "labels", labels }])), sourceFileId: "second-csv" });
    expect(second.sheets.alreadyHeld).toBe(1);
    expect(second.heldDiffer).toEqual(["labels_2026-03-30.pdf"]);
  });

  test("a later extraction adds only the sheets the store lacks", async () => {
    const { conn } = await createMemoryDb();
    const one = { hash: "a", madeAt: "2026-03-30T12:42:44", kind: "labels", labels: [{ cell: 0, date: "5.IV2026-1.1", collector: "A.Quillfeather", number: "26000001" }] };
    await load(conn, await writeExtraction([one]));
    const second = await load(conn, await writeExtraction([one, { hash: "b", madeAt: "2026-04-01T08:00:00", kind: "regenerated", labels: [{ cell: 0, date: "5.IV2026-1.1", collector: "A.Quillfeather", number: "26000001" }] }]));
    expect(second.sheets).toEqual({ inFile: 2, loaded: 1, alreadyHeld: 1, refused: 0 });
    expect(await rows(conn, `SELECT count(*) FROM old_printed_label`)).toEqual([[2n]]);
  });
});

describe("the lines of a label", () => {
  const record = { day: "5", month: "4", year: "2026", day2: "9", month2: "4", sampleId: "12-3", specimenId: "2", firstNameInitial: "A.", lastName: "Quillfeather" };
  test("are composed as old Beeline composed them, by the format in force when the sheet was made", () => {
    expect(dateLine(record, "2026-03-30T12:42:44")).toBe("5.IV-9.IV2026-123.2");
    expect(collectorLine(record)).toBe("A.Quillfeather");
    // Before 2025-08-14 the specimen id was always appended, even when the record had none
    expect(dateLine({ ...record, day2: "", specimenId: "" }, "2025-06-01T00:00:00")).toBe("5.IV2026-123.");
    expect(dateLine({ ...record, day2: "", specimenId: "" }, "2025-09-01T00:00:00")).toBe("5.IV2026-123");
  });
});

/** A store promoted from the fixture, with records of our own staged beside it and a specimen for each. */
async function setup(season: "active" | "settled" = "active") {
  const { conn } = await promotedStore("occurrences");
  const day = `DATE '${season === "active" ? CURRENT_SEASON : SETTLED_SEASON}-07-14'`;
  const sample = await insertCleanSample(conn, { sample_number: "'Q-1'", date_start: day, date_end: day });
  let n = 0;
  const record = async (id: string, fields: Record<string, string>, fieldNumber: string, opts: { specimen?: boolean } = {}) => {
    n++;
    const f = { day: "5", month: "4", year: String(CURRENT_SEASON), day2: "", month2: "", sampleId: "Q1", specimenId: String(n), firstName: "Ada", firstNameInitial: "A.", lastName: "Quillfeather", decimalLatitude: "44.1", decimalLongitude: "-123.1", ...fields };
    const keys = Object.keys(f);
    await conn.run(
      `INSERT INTO legacy_occurrence (_id, "fieldNumber", ${keys.map((k) => `"${k}"`).join(", ")}) VALUES ('${id}', '${fieldNumber}', ${keys.map((k) => `'${f[k as keyof typeof f]}'`).join(", ")})`,
    );
    if (opts.specimen !== false) {
      await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, ${n + 100}, '${fieldNumber}')`);
      await conn.run(`INSERT INTO legacy_specimen_number (_id, sample_id, specimen_number) VALUES ('${id}', ${sample}, ${n + 100})`);
    }
  };
  return { conn, sample, record };
}

const label = (cell: number, date: string, collector: string, number: string) => ({ cell, date, collector, number });
const loadLabels = async (conn: DuckDBConnection, sheets: SheetFixture[]) => load(conn, await writeExtraction(sheets));
const links = (conn: DuckDBConnection) =>
  rows(conn, `SELECT l.number_text, c.legacy_id, c.matched_by, c.matched_value FROM old_label_link_current c JOIN old_printed_label l USING (sheet_sha256, page, "cell") ORDER BY l.number_text, c.legacy_id`);

/** The year the staged records and their printed date lines carry: a season of the store, never a year written into the test. */
const YEAR = String(CURRENT_SEASON);

describe("linking labels to old records", () => {
  test("links by the date line and the collector, under a number that is now another bee's", async () => {
    const { conn, record } = await setup();
    // The bee now numbered 26017766 was printed as 26000035; the record numbered 26000035 is another bee (a different date)
    await record("rec-moved", { day: "25", month: "3", year: "2026", sampleId: "Q1", specimenId: "1" }, "26017766");
    await record("rec-holder", { day: "31", month: "1", year: "2026", sampleId: "Q9", specimenId: "1", lastName: "Reedwhistle", firstNameInitial: "B." }, "26000035");
    await loadLabels(conn, [{ hash: "a", madeAt: "2026-03-30T12:42:44", kind: "labels", labels: [label(0, "25.III2026-Q1.1", "A.Quillfeather", "26000035")] }]);

    const result = await linkOldLabels(conn);
    expect(result.bySeason.active).toMatchObject({ linked: 1, linkedUnderOtherNumber: 1, matchingSeveral: 0, matchingNone: 0 });
    expect(result.rowsWritten).toBe(1);
    expect(await links(conn)).toEqual([["26000035", "rec-moved", "rule:date-collector:1", "raw"]]);

    // The page can say so: the number printed, the specimen's number now, and that they differ
    expect(await rows(conn, `SELECT printed_number, current_number, number_differs, second_print FROM old_label_specimen`)).toEqual([["26000035", "26017766", true, false]]);
  });

  test("a label whose number is still the record's is linked and not marked as differing", async () => {
    const { conn, record } = await setup();
    await record("rec-same", { day: "7", month: "4", sampleId: "Q2", specimenId: "1" }, "26000077");
    await loadLabels(conn, [{ hash: "a", madeAt: "2026-04-08T08:00:00", kind: "labels", labels: [label(3, `7.IV${YEAR}-Q2.1`, "A.Quillfeather", "26000077")] }]);
    const result = await linkOldLabels(conn);
    expect(result.bySeason.active).toMatchObject({ linked: 1, linkedUnderOtherNumber: 0 });
    expect(await rows(conn, `SELECT number_differs FROM old_label_specimen`)).toEqual([[false]]);
  });

  test("a label matching two records is told apart by its number, and linked to neither where the number does not decide", async () => {
    const { conn, record } = await setup();
    // A collector who used one sample number twice in a day: two records, one date line and collector
    await record("twin-1", { day: "9", sampleId: "Q3", specimenId: "1" }, "25000010");
    await record("twin-2", { day: "9", sampleId: "Q3", specimenId: "1" }, "25000011");
    await loadLabels(conn, [
      {
        hash: "a",
        madeAt: "2025-09-01T08:00:00",
        kind: "labels",
        labels: [
          label(0, `9.IV${YEAR}-Q3.1`, "A.Quillfeather", "25000010"), // one record carries the number
          label(1, `9.IV${YEAR}-Q3.1`, "A.Quillfeather", "25000012"), // none does
          label(2, `1.I${YEAR}-Q8.1`, "A.Quillfeather", "25000013"), // no record has the lines at all
        ],
      },
    ]);
    const result = await linkOldLabels(conn);
    expect(result.bySeason.active).toMatchObject({ linked: 1, linkedByNumber: 1, linkedUnderOtherNumber: 0 });
    // The labels that link to no record have no sample to say which season they belong to
    expect(result.bySeason.noSpecimen).toMatchObject({ matchingSeveral: 1, matchingNone: 1 });
    expect(result.rowsWritten).toBe(1);
    expect(await rows(conn, `SELECT l.number_text, c.legacy_id, c.matched_by FROM old_label_link_current c JOIN old_printed_label l USING (sheet_sha256, page, "cell")`)).toEqual([
      ["25000010", "twin-1", "rule:date-collector-number:1"],
    ]);
    // A second run changes nothing
    expect((await linkOldLabels(conn)).rowsWritten).toBe(0);
  });

  test("a number carried by two of the records does not decide", async () => {
    const { conn, record } = await setup();
    await record("dup-1", { day: "10", sampleId: "Q3", specimenId: "1" }, "25000020");
    await record("dup-2", { day: "10", sampleId: "Q3", specimenId: "1" }, "25000020", { specimen: false });
    await loadLabels(conn, [{ hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `10.IV${YEAR}-Q3.1`, "A.Quillfeather", "25000020")] }]);
    const result = await linkOldLabels(conn);
    expect(result.bySeason.noSpecimen).toMatchObject({ matchingSeveral: 1 });
    expect(await rows(conn, `SELECT count(*) FROM old_printed_label_link`)).toEqual([[0n]]);
  });

  test("labels on an unknown sheet, a pulled sheet, a warnings sheet or an uploaded sheet are not linked", async () => {
    const { conn, record } = await setup();
    await record("rec-1", { day: "11", sampleId: "Q4", specimenId: "1" }, "25000020");
    const l = [label(0, `11.IV${YEAR}-Q4.1`, "A.Quillfeather", "25000020")];
    await loadLabels(conn, [
      { hash: "a", madeAt: "2025-10-20T08:00:00", kind: "pulled", name: "labels_OBA_MM_WaBA_2025-10-20T8.0.0.pdf", labels: l },
      { hash: "b", madeAt: "2025-10-21T08:00:00", kind: "warnings", labels: l },
      { hash: "c", madeAt: "2026-03-13T08:00:00", kind: "uploaded", labels: l },
      { hash: "d", madeAt: "2025-10-22T08:00:00", kind: "unknown", name: "labels_mystery_2025-10-22T8.0.0.pdf", labels: l },
    ]);
    const result = await linkOldLabels(conn);
    // Pulled and unknown sheets are stored; warnings and uploaded sheets keep only their row
    expect(result.notLinked).toBe(2);
    expect(result.notLinkedByKind).toEqual({ pulled: 1, unknown: 1 });
    expect(result.rowsWritten).toBe(0);
    expect(await rows(conn, `SELECT count(*) FROM old_printed_label_link`)).toEqual([[0n]]);
  });

  test("tries a correction's base value and its new value when the record as staged matches nothing", async () => {
    const { conn, record } = await setup();
    // Staged with the corrected day2 (10); one label was printed before the correction (9)
    await record("rec-corrected", { day: "5", month: "4", day2: "10", month2: "4", sampleId: "Q5", specimenId: "1" }, "25000030");
    // Staged with the original (9); one label was printed after the correction (10)
    await record("rec-original", { day: "6", month: "4", day2: "9", month2: "4", sampleId: "Q6", specimenId: "1" }, "25000031");
    await conn.run(`CREATE TABLE IF NOT EXISTS legacy_correction (_id VARCHAR, field VARCHAR, base_value VARCHAR, new_value VARCHAR, author VARCHAR, reason VARCHAR)`);
    await conn.run(`INSERT INTO legacy_correction VALUES ('rec-corrected', 'day2', '9', '10', 'staff', 'x'), ('rec-original', 'day2', '9', '10', 'staff', 'x')`);
    await loadLabels(conn, [
      {
        hash: "a",
        madeAt: "2025-09-01T08:00:00",
        kind: "labels",
        labels: [label(0, `5.IV-9.IV${YEAR}-Q5.1`, "A.Quillfeather", "25000030"), label(1, `6.IV-10.IV${YEAR}-Q6.1`, "A.Quillfeather", "25000031")],
      },
    ]);
    const result = await linkOldLabels(conn);
    expect(result.bySeason.active).toMatchObject({ linked: 2, linkedByCorrection: 2 });
    expect(await links(conn)).toEqual([
      ["25000030", "rec-corrected", "rule:date-collector:1", "correction_base"],
      ["25000031", "rec-original", "rule:date-collector:1", "correction_new"],
    ]);
  });

  test("never writes over a person's row, whichever was written first, and a second run writes nothing", async () => {
    const { conn, record } = await setup();
    await record("rec-a", { day: "12", sampleId: "Q7", specimenId: "1" }, "25000040");
    await record("rec-b", { day: "13", sampleId: "Q7", specimenId: "2" }, "25000041");
    await record("rec-c", { day: "14", sampleId: "Q7", specimenId: "3" }, "25000042");
    await loadLabels(conn, [
      {
        hash: "a",
        madeAt: "2025-09-01T08:00:00",
        kind: "labels",
        labels: [label(0, `12.IV${YEAR}-Q7.1`, "A.Quillfeather", "25000040"), label(1, `13.IV${YEAR}-Q7.2`, "A.Quillfeather", "25000041"), label(2, `14.IV${YEAR}-Q7.3`, "A.Quillfeather", "25000042")],
      },
    ]);
    // A person's answers, written before the first run: cell 0 is another record's, cell 1 is nobody's
    await conn.run(`INSERT INTO old_printed_label_link (sheet_sha256, page, "cell", linked_at, legacy_id, matched_by, inat_user_id) VALUES
      ('${sha("a")}', 1, 0, TIMESTAMP '2026-01-01 00:00:00', 'rec-c', 'person', 7),
      ('${sha("a")}', 1, 1, TIMESTAMP '2026-01-01 00:00:00', NULL, 'person', 7)`);

    const first = await linkOldLabels(conn);
    expect(first.heldByPerson).toBe(2);
    expect(first.rowsWritten).toBe(1);
    expect(await rows(conn, `SELECT "cell", legacy_id, matched_by FROM old_label_link_current ORDER BY "cell"`)).toEqual([
      [0, "rec-c", "person"],
      [1, null, "person"],
      [2, "rec-c", "rule:date-collector:1"],
    ]);

    // A person's row written after the rule's still wins, and one with a time before the rule's does too
    await conn.run(`INSERT INTO old_printed_label_link (sheet_sha256, page, "cell", linked_at, legacy_id, matched_by, inat_user_id) VALUES
      ('${sha("a")}', 1, 2, TIMESTAMP '2020-01-01 00:00:00', 'rec-a', 'person', 8)`);
    expect(await rows(conn, `SELECT legacy_id, matched_by FROM old_label_link_current WHERE "cell" = 2`)).toEqual([["rec-a", "person"]]);

    const second = await linkOldLabels(conn);
    expect(second.rowsWritten).toBe(0);
    expect(await rows(conn, `SELECT count(*) FROM old_printed_label_link`)).toEqual([[4n]]);
  });

  test("a second run on unchanged records appends nothing, and a changed answer appends a row that wins", async () => {
    const { conn, record } = await setup();
    await record("rec-a", { day: "12", sampleId: "Q7", specimenId: "1" }, "25000040");
    await loadLabels(conn, [{ hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `12.IV${YEAR}-Q7.1`, "A.Quillfeather", "25000040")] }]);
    expect((await linkOldLabels(conn)).rowsWritten).toBe(1);
    expect((await linkOldLabels(conn)).rowsWritten).toBe(0);
    // The record is corrected so the label now matches it by a correction's value instead
    await conn.run(`UPDATE legacy_occurrence SET day = '99' WHERE _id = 'rec-a'`);
    await conn.run(`CREATE TABLE IF NOT EXISTS legacy_correction (_id VARCHAR, field VARCHAR, base_value VARCHAR, new_value VARCHAR, author VARCHAR, reason VARCHAR)`);
    await conn.run(`INSERT INTO legacy_correction VALUES ('rec-a', 'day', '12', '99', 'staff', 'x')`);
    const third = await linkOldLabels(conn);
    expect(third.rowsWritten).toBe(1);
    expect(await rows(conn, `SELECT matched_value FROM old_label_link_current`)).toEqual([["correction_base"]]);
    expect(await rows(conn, `SELECT count(*) FROM old_printed_label_link`)).toEqual([[2n]]);
  });
  test("a link under another number must agree on the coordinates, or it is counted and left unlinked", async () => {
    const { conn, record } = await setup();
    // Printed 25000070, now numbered 25000071; the label's coordinates are the record's
    await record("moved-ok", { day: "22", sampleId: "Q10", specimenId: "1" }, "25000071");
    // The same lines, but the label shows other coordinates than the record's
    await record("moved-bad", { day: "23", sampleId: "Q10", specimenId: "2", decimalLatitude: "45.5", decimalLongitude: "-122.5" }, "25000073");
    await loadLabels(conn, [
      {
        hash: "a",
        madeAt: "2025-09-01T08:00:00",
        kind: "labels",
        labels: [label(0, `22.IV${YEAR}-Q10.1`, "A.Quillfeather", "25000070"), label(1, `23.IV${YEAR}-Q10.2`, "A.Quillfeather", "25000072")],
      },
      // The old layout holds the coordinates in the location text
      {
        hash: "b",
        madeAt: "2025-05-21T08:00:00",
        kind: "labels",
        layout: "location_with_coordinates",
        labels: [{ cell: 0, date: `22.IV${YEAR}-Q10.1`, collector: "A.Quillfeather", number: "25000074", location: "USA:OR:BentonCo Testville 44.100 -123.100 50m", coordinates: "" }],
      },
    ]);
    const result = await linkOldLabels(conn);
    expect(result.bySeason.active).toMatchObject({ linked: 2, linkedUnderOtherNumber: 2, coordinatesDisagree: 1 });
    expect(await links(conn)).toEqual([
      ["25000070", "moved-ok", "rule:date-collector:1", "raw"],
      ["25000074", "moved-ok", "rule:date-collector:1", "raw"],
    ]);
  });

  test("a rule withdraws a link it can no longer support, and a person's row still wins", async () => {
    const { conn, record } = await setup();
    await record("rec-w", { day: "24", sampleId: "Q11", specimenId: "1" }, "25000080");
    await record("rec-p", { day: "25", sampleId: "Q11", specimenId: "2" }, "25000081");
    await loadLabels(conn, [
      { hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `24.IV${YEAR}-Q11.1`, "A.Quillfeather", "25000080"), label(1, `25.IV${YEAR}-Q11.2`, "A.Quillfeather", "25000081")] },
    ]);
    await linkOldLabels(conn);
    // The person says cell 1 is rec-w's; the staged records then change so that neither label matches
    await conn.run(`INSERT INTO old_printed_label_link (sheet_sha256, page, "cell", linked_at, legacy_id, matched_by, inat_user_id) VALUES ('${sha("a")}', 1, 1, now() + INTERVAL 1 HOUR, 'rec-w', 'person', 7)`);
    await conn.run(`UPDATE legacy_occurrence SET lastName = 'Changed' WHERE _id IN ('rec-w', 'rec-p')`);
    const result = await linkOldLabels(conn);
    expect(result.withdrawn).toBe(1);
    expect(result.heldByPerson).toBe(1);
    expect(await rows(conn, `SELECT "cell", legacy_id, matched_by FROM old_label_link_current ORDER BY "cell"`)).toEqual([
      [0, null, "rule:date-collector:1"],
      [1, "rec-w", "person"],
    ]);
    expect(await rows(conn, `SELECT count(*) FROM old_label_specimen`)).toEqual([[1n]]);
    // And it stays withdrawn, with nothing more written
    expect((await linkOldLabels(conn)).rowsWritten).toBe(0);
  });

  test("says which of two candidates by a correction matched, when the number picks the one by the new value", async () => {
    const { conn, record } = await setup();
    // Staged 99, corrected from 5: its base value gives the label's date line
    await record("cand-base", { day: "99", month: "4", sampleId: "Q12", specimenId: "1" }, "25000090");
    // Staged 7, corrected to 5: its new value gives the same line
    await record("cand-new", { day: "7", month: "4", sampleId: "Q12", specimenId: "1" }, "25000091");
    await conn.run(`CREATE TABLE IF NOT EXISTS legacy_correction (_id VARCHAR, field VARCHAR, base_value VARCHAR, new_value VARCHAR, author VARCHAR, reason VARCHAR)`);
    await conn.run(`INSERT INTO legacy_correction VALUES ('cand-base', 'day', '5', '99', 's', 'x'), ('cand-new', 'day', '7', '5', 's', 'x')`);
    await loadLabels(conn, [{ hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `5.IV${YEAR}-Q12.1`, "A.Quillfeather", "25000091")] }]);
    const result = await linkOldLabels(conn);
    expect(result.bySeason.active).toMatchObject({ linked: 1, linkedByNumber: 1, linkedByCorrection: 1 });
    expect(await links(conn)).toEqual([["25000091", "cand-new", "rule:date-collector-number:1", "correction_new"]]);
  });

  test("a person's row written while the linker works is not written over", async () => {
    const { conn, record } = await setup();
    await record("rec-r", { day: "28", sampleId: "Q14", specimenId: "1" }, "25000120");
    await loadLabels(conn, [{ hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `28.IV${YEAR}-Q14.1`, "A.Quillfeather", "25000120")] }]);
    // The person's row arrives after the linker has read the links and before it writes
    const racing = Object.create(conn) as typeof conn;
    racing.run = async (sql: string, ...rest: unknown[]) => {
      if (sql.startsWith("BEGIN")) {
        await conn.run(`INSERT INTO old_printed_label_link (sheet_sha256, page, "cell", linked_at, legacy_id, matched_by, inat_user_id) VALUES ('${sha("a")}', 1, 0, now() + INTERVAL 1 HOUR, NULL, 'person', 7)`);
      }
      return (conn.run as (...a: unknown[]) => Promise<never>)(sql, ...rest);
    };
    const result = await linkOldLabels(racing);
    expect(result.rowsWritten).toBe(0);
    expect(result.heldByPerson).toBe(1);
    expect(await rows(conn, `SELECT matched_by, legacy_id FROM old_label_link_current`)).toEqual([["person", null]]);
  });

  test("splits the counts by the store's season line, through the specimen's sample, and apart for labels with no specimen", async () => {
    const settled = await setup("settled");
    await settled.record("rec-s", { day: "5", sampleId: "Q20", specimenId: "1" }, "25000130");
    await settled.record("rec-n", { day: "6", sampleId: "Q20", specimenId: "2" }, "25000131", { specimen: false });
    await loadLabels(settled.conn, [
      { hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `5.IV${YEAR}-Q20.1`, "A.Quillfeather", "25000130"), label(1, `6.IV${YEAR}-Q20.2`, "A.Quillfeather", "25000131")] },
    ]);
    const result = await linkOldLabels(settled.conn);
    expect(result.bySeason.settled).toMatchObject({ linked: 1 });
    expect(result.bySeason.active).toMatchObject({ linked: 0 });
    expect(result.bySeason.noSpecimen).toMatchObject({ linked: 1 });
  });

  test("refuses a sheet whose labels cell is blank", async () => {
    const { conn } = await createMemoryDb();
    const files = await writeExtraction([{ hash: "a", madeAt: "2026-03-30T12:42:44", kind: "labels", labels: [label(0, `5.IV${YEAR}-1.1`, "A.Quillfeather", "26000001")] }]);
    const text = await readFile(files.sheetsFile, "utf8");
    const lines = text.trimEnd().split("\n");
    const head = lines[0]!.split(",");
    const cells = lines[1]!.split(",");
    cells[head.indexOf("labels")] = "";
    await writeFile(files.sheetsFile, [lines[0], cells.join(",")].join("\n") + "\n");
    await expect(loadOldLabels(conn, { ...files, sourceFileId: "blank-cell" })).rejects.toThrow(/claims labels the labels file does not hold/);
  });

  test("a coordinate inside a longer one does not agree: 9.123 is not found in 49.123", async () => {
    const { conn, record } = await setup();
    await record("short", { day: "27", sampleId: "Q13", specimenId: "1", decimalLatitude: "9.123", decimalLongitude: "-83.456" }, "25000110");
    await loadLabels(conn, [
      {
        hash: "b",
        madeAt: "2025-05-21T08:00:00",
        kind: "labels",
        layout: "location_with_coordinates",
        labels: [{ cell: 0, date: `27.IV${YEAR}-Q13.1`, collector: "A.Quillfeather", number: "25000111", location: "Invented Place 49.123 -83.456 72m", coordinates: "" }],
      },
    ]);
    const result = await linkOldLabels(conn);
    expect(result.bySeason.active).toMatchObject({ linked: 0, coordinatesDisagree: 1 });
    expect(carriesCoordinates("location_with_coordinates", "", "Invented Place 9.123 -83.456 72m", "9.123", "-83.456")).toBe(true);
    expect(carriesCoordinates("six_fields", "9.123 -83.456", "", "9.123", "-83.456")).toBe(true);
    expect(carriesCoordinates("six_fields", "49.123 -83.456", "", "9.123", "-83.456")).toBe(false);
  });

  test("counts the lines that two records share because old Beeline removed only the first hyphen of a sample id", async () => {
    const { conn, record } = await setup();
    await record("sid-a", { day: "26", sampleId: "1-2", specimenId: "1" }, "25000100");
    await record("sid-b", { day: "26", sampleId: "12", specimenId: "1" }, "25000101");
    await loadLabels(conn, [{ hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `26.IV${YEAR}-12.1`, "A.Quillfeather", "25000100")] }]);
    const result = await linkOldLabels(conn);
    expect(result.sampleIdCollisions).toBeGreaterThanOrEqual(1);
    // The number tells them apart
    expect(await links(conn)).toEqual([["25000100", "sid-a", "rule:date-collector-number:1", "raw"]]);
  });
});

describe("the specimen of a label", () => {
  test("is reached through the record the winning link names, and a second print is marked", async () => {
    const { conn, sample, record } = await setup();
    await record("rec-first", { day: "20", sampleId: "Q8", specimenId: "1" }, "25000050");
    // A record promotion set aside as a second print of that specimen
    await record("rec-second", { day: "20", sampleId: "Q8", specimenId: "1" }, "25000051", { specimen: false });
    const [[specimenId]] = (await rows(conn, `SELECT entity_id FROM specimen WHERE field_number = '25000050'`)) as [[number]];
    await conn.run(`INSERT INTO legacy_duplicate_record (_id, specimen_id) VALUES ('rec-second', ${specimenId})`);
    await loadLabels(conn, [{ hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `20.IV${YEAR}-Q8.1`, "A.Quillfeather", "25000050"), label(1, `20.IV${YEAR}-Q8.1`, "A.Quillfeather", "25000051")] }]);
    // Both records compose the same lines, so the number printed tells them apart
    expect((await linkOldLabels(conn)).bySeason.active).toMatchObject({ linked: 2, linkedByNumber: 2, matchingSeveral: 0 });
    expect(await rows(conn, `SELECT "cell", printed_number, current_number, number_differs, second_print, specimen_id = ${specimenId} FROM old_label_specimen ORDER BY "cell"`)).toEqual([
      [0, "25000050", "25000050", false, false, true],
      [1, "25000051", "25000050", true, true, true],
    ]);
    expect(sample).toBeGreaterThan(0);
  });

  test("a person's answer that a label belongs to no record leaves it out of the specimen view", async () => {
    const { conn, record } = await setup();
    await record("rec-a", { day: "21", sampleId: "Q9", specimenId: "1" }, "25000060");
    await loadLabels(conn, [{ hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `21.IV${YEAR}-Q9.1`, "A.Quillfeather", "25000060")] }]);
    await linkOldLabels(conn);
    expect(await rows(conn, `SELECT count(*) FROM old_label_specimen`)).toEqual([[1n]]);
    await conn.run(`INSERT INTO old_printed_label_link (sheet_sha256, page, "cell", linked_at, legacy_id, matched_by, inat_user_id) VALUES ('${sha("a")}', 1, 0, now() + INTERVAL 1 HOUR, NULL, 'person', 7)`);
    expect(await rows(conn, `SELECT count(*) FROM old_label_specimen`)).toEqual([[0n]]);
  });

  test("the link table refuses a person's row with no person, a rule's row with one, and a label that is not on a sheet", async () => {
    const { conn, record } = await setup();
    await record("rec-a", { day: "21", sampleId: "Q9", specimenId: "1" }, "25000060");
    await loadLabels(conn, [{ hash: "a", madeAt: "2025-09-01T08:00:00", kind: "labels", labels: [label(0, `21.IV${YEAR}-Q9.1`, "A.Quillfeather", "25000060")] }]);
    const insert = (cols: string) => conn.run(`INSERT INTO old_printed_label_link (sheet_sha256, page, "cell", legacy_id, matched_by, inat_user_id, matched_value) VALUES ${cols}`);
    // A rule's row with no record is its withdrawal, and is allowed
    await insert(`('${sha("a")}', 1, 0, NULL, 'rule:date-collector:1', NULL, NULL)`);
    await expect(insert(`('${sha("a")}', 1, 0, 'rec-a', 'person', NULL, NULL)`)).rejects.toThrow();
    await expect(insert(`('${sha("a")}', 1, 0, 'rec-a', 'rule:date-collector:1', 7, 'raw')`)).rejects.toThrow();
    await expect(insert(`('${sha("a")}', 1, 99, 'rec-a', 'rule:date-collector:1', NULL, 'raw')`)).rejects.toThrow();
  });
});

describe("migrations 0156 and 0157", () => {
  const OBJECTS = ["old_label_sheet", "old_printed_label", "old_printed_label_link", "old_label_batch"];
  const columns = (conn: DuckDBConnection) =>
    rows(
      conn,
      `SELECT c.table_name, c.column_name, c.data_type, c.is_nullable, d.comment
       FROM information_schema.columns c LEFT JOIN duckdb_columns() d ON d.table_name = c.table_name AND d.column_name = c.column_name
       WHERE c.table_name IN (${OBJECTS.map((t) => `'${t}'`).join(", ")}) ORDER BY c.table_name, c.ordinal_position`,
    );
  const comments = (conn: DuckDBConnection) =>
    rows(conn, `SELECT table_name, comment FROM duckdb_tables() WHERE table_name IN (${OBJECTS.map((t) => `'${t}'`).join(", ")}) ORDER BY 1`);
  const viewComment = (conn: DuckDBConnection, name: string) => rows(conn, `SELECT comment FROM duckdb_views() WHERE view_name = '${name}'`);

  test("make the same tables, columns, comments and views as the schema, on a store that has the old records' tables", async () => {
    const { conn } = await promotedStore("occurrences");
    const built = { columns: await columns(conn), comments: await comments(conn), current: await viewComment(conn, "old_label_link_current"), specimen: await viewComment(conn, "old_label_specimen") };
    expect(built.columns.length).toBeGreaterThan(20);
    expect(built.specimen[0]![0]).toBeTruthy();
    await conn.run("DROP VIEW old_label_specimen");
    await conn.run("DROP VIEW old_label_link_current");
    for (const t of ["old_printed_label_link", "old_printed_label", "old_label_sheet", "old_label_batch"]) await conn.run(`DROP TABLE ${t}`);

    const dir = await mkdtemp(join(tmpdir(), "migration-0156-"));
    await copyFile(join(MIGRATIONS_DIR, "0156-old-labels.sql"), join(dir, "9998-under-test.sql"));
    await copyFile(join(MIGRATIONS_DIR, "0157-old-label-specimen.sql"), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9998-under-test.sql", "9999-under-test.sql"]);

    expect(await columns(conn)).toEqual(built.columns);
    expect(await comments(conn)).toEqual(built.comments);
    expect(await viewComment(conn, "old_label_link_current")).toEqual(built.current);
    expect(await viewComment(conn, "old_label_specimen")).toEqual(built.specimen);
    expect(await schemaDrift(conn)).toEqual([]);
    // And the view reads: a label, its link, its record
    const sample = await insertCleanSample(conn, { sample_number: "'M-1'" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '26000009')`);
    await conn.run(`INSERT INTO legacy_specimen_number (_id, sample_id, specimen_number) VALUES ('rec-m', ${sample}, 1)`);
    await conn.run(`INSERT INTO old_label_sheet (sha256, file_name, made_at, kind, layout, source_file_id) VALUES ('x', 'f.pdf', TIMESTAMP '2026-01-01 00:00:00', 'labels', 'six_fields', 'id')`);
    await conn.run(`INSERT INTO old_printed_label VALUES ('x', 1, 3, 'loc', '1.000 2.000', '1.I2026-M1.1', 'A.Test', 'net', '26000001')`);
    await conn.run(`INSERT INTO old_printed_label_link (sheet_sha256, page, "cell", legacy_id, matched_by, matched_value) VALUES ('x', 1, 3, 'rec-m', 'rule:date-collector:1', 'raw')`);
    expect(await rows(conn, `SELECT "cell", legacy_id, printed_number, current_number, number_differs, second_print FROM old_label_specimen`)).toEqual([[3, "rec-m", "26000001", "26000009", true, false]]);
  });

  test("0157 is recorded without running on a store that has no legacy_specimen_number, and 0156 still makes the tables", async () => {
    const { conn } = await createMemoryDb();
    await conn.run("DROP VIEW IF EXISTS old_label_specimen");
    await conn.run("DROP VIEW old_label_link_current");
    for (const t of ["old_printed_label_link", "old_printed_label", "old_label_sheet", "old_label_batch"]) await conn.run(`DROP TABLE ${t}`);
    const dir = await mkdtemp(join(tmpdir(), "migration-0157-"));
    await copyFile(join(MIGRATIONS_DIR, "0156-old-labels.sql"), join(dir, "9998-under-test.sql"));
    await copyFile(join(MIGRATIONS_DIR, "0157-old-label-specimen.sql"), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9998-under-test.sql", "9999-under-test.sql"]);
    expect(await rows(conn, `SELECT count(*) FROM duckdb_tables() WHERE table_name = 'old_label_sheet'`)).toEqual([[1n]]);
    expect(await rows(conn, `SELECT count(*) FROM duckdb_views() WHERE view_name = 'old_label_specimen'`)).toEqual([[0n]]);
  });
});

describe("the batches in the received-files folder", () => {
  const file = (id: string, name: string, createdTime = "2026-12-17T10:00:00Z"): DriveFile => ({ id, name, size: 1, md5Checksum: null, createdTime });

  /** A stubbed Drive holding the given files, each id's folder getting the file under its own name, as fetchReceived writes it. */
  const drive = (held: Record<string, { path: string; name: string }>, log: string[] = []) => async (id: string, to: string) => {
    log.push(id);
    const f = held[id]!;
    await mkdir(to, { recursive: true });
    await copyFile(f.path, join(to, f.name));
    await writeFile(join(to, "file.json"), JSON.stringify({ id, name: f.name, mimeType: "text/csv", modifiedTime: "2026-12-17T00:00:00Z", from: null, description: null }));
  };
  const sheet = (hash: string, collector: string) => ({
    hash,
    madeAt: "2026-03-30T12:42:44",
    kind: "labels",
    labels: [{ cell: 0, date: "5.IV2026-1.1", collector, number: "26000001" }],
  });

  const name = (day: string, sheets: boolean) => `old-label-sheets-${day}${sheets ? ".sheets" : ""}.csv`;

  test("loads every complete batch not yet loaded, oldest first, even two extractions of one day", async () => {
    const { conn } = await createMemoryDb();
    const dir = await mkdtemp(join(tmpdir(), "old-label-batches-"));
    const one = await writeExtraction([sheet("a", "A.Quillfeather")], { sheets: "ex-1", labels: "ex-1" });
    const two = await writeExtraction([sheet("b", "B.Thistlewood")], { sheets: "ex-2", labels: "ex-2" });
    const fetch = drive({
      L1: { path: one.labelsFile, name: name("2026-12-17", false) },
      S1: { path: one.sheetsFile, name: name("2026-12-17", true) },
      L2: { path: two.labelsFile, name: name("2026-12-17", false) },
      S2: { path: two.sheetsFile, name: name("2026-12-17", true) },
    });
    // The second extraction was stored later, on the same day: both names are the same
    const list = async () => [
      file("L2", name("2026-12-17", false), "2026-12-17T12:00:00Z"),
      file("S2", name("2026-12-17", true), "2026-12-17T12:00:01Z"),
      file("L1", name("2026-12-17", false), "2026-12-17T10:00:00Z"),
      file("S1", name("2026-12-17", true), "2026-12-17T10:00:01Z"),
    ];
    const r = await loadPendingBatches(conn, { dir, list, fetch });
    expect(r.failed).toEqual([]);
    expect(r.loaded.map((l) => l.result.extractionId)).toEqual(["ex-1", "ex-2"]);
    expect(await rows(conn, `SELECT labels_file_id, sheets_file_id FROM old_label_batch ORDER BY 1`)).toEqual([["L1", "S1"], ["L2", "S2"]]);
    expect(await rows(conn, `SELECT count(*) FROM old_printed_label`)).toEqual([[2n]]);
  });

  test("a file with no partner is reported and holds nothing up", async () => {
    const { conn } = await createMemoryDb();
    const dir = await mkdtemp(join(tmpdir(), "old-label-batches-"));
    const one = await writeExtraction([sheet("a", "A.Quillfeather")], { sheets: "ex-1", labels: "ex-1" });
    const lone = await writeExtraction([sheet("b", "B.Thistlewood")], { sheets: "ex-2", labels: "ex-2" });
    const fetch = drive({
      L1: { path: one.labelsFile, name: name("2026-12-17", false) },
      S1: { path: one.sheetsFile, name: name("2026-12-17", true) },
      S2: { path: lone.sheetsFile, name: name("2026-12-18", true) },
      L3: { path: lone.labelsFile, name: name("2026-12-19", false) },
    });
    const list = async () => [file("L1", name("2026-12-17", false)), file("S1", name("2026-12-17", true)), file("S2", name("2026-12-18", true)), file("L3", name("2026-12-19", false))];
    const r = await loadPendingBatches(conn, { dir, list, fetch });
    // The lone sheets file goes with the lone labels file here, by their id, whatever their days: they are one extraction
    expect(r.loaded.map((l) => l.result.extractionId)).toEqual(["ex-1", "ex-2"]);
    const alone = await loadPendingBatches((await createMemoryDb()).conn, {
      dir,
      list: async () => [file("S2", name("2026-12-18", true)), file("L1", name("2026-12-17", false)), file("S1", name("2026-12-17", true))],
      fetch,
    });
    expect(alone.loaded.map((l) => l.result.extractionId)).toEqual(["ex-1"]);
    expect(alone.unpaired).toEqual([name("2026-12-18", true)]);
    expect(alone.failed).toEqual([]);
  });

  test("a failing batch is reported and the next one still loads", async () => {
    const { conn } = await createMemoryDb();
    const dir = await mkdtemp(join(tmpdir(), "old-label-batches-"));
    const good = await writeExtraction([sheet("a", "A.Quillfeather")], { sheets: "ex-1", labels: "ex-1" });
    const bad = await writeExtraction([sheet("b", "B.Thistlewood")], { sheets: "ex-2", labels: "ex-2" });
    // The labels file claims nothing the sheets file lists: the load refuses it
    const other = await writeExtraction([sheet("c", "C.Marrowby")], { sheets: "ex-2", labels: "ex-2" });
    const real = drive({
      L1: { path: good.labelsFile, name: name("2026-12-17", false) },
      S1: { path: good.sheetsFile, name: name("2026-12-17", true) },
      L2: { path: other.labelsFile, name: name("2026-12-18", false) },
      S2: { path: bad.sheetsFile, name: name("2026-12-18", true) },
      L3: { path: good.labelsFile, name: name("2026-12-19", false) },
    });
    const list = async () => [
      file("S2", name("2026-12-18", true), "2026-12-18T10:00:00Z"),
      file("L2", name("2026-12-18", false), "2026-12-18T10:00:01Z"),
      file("L1", name("2026-12-17", false), "2026-12-19T10:00:00Z"),
      file("S1", name("2026-12-17", true), "2026-12-19T10:00:01Z"),
    ];
    const r = await loadPendingBatches(conn, { dir, list, fetch: real });
    expect(r.loaded.map((l) => l.result.extractionId)).toEqual(["ex-1"]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.why).toMatch(/the load of .* failed/);
    expect(describeBatches(r)).toMatch(/FAILED/);
    // Nothing of the failed batch was stored, and its files are gone from the machine
    expect(await rows(conn, `SELECT labels_file_id FROM old_label_batch`)).toEqual([["L1"]]);
    await expect(access(join(dir, "L2"))).rejects.toThrow();
  });

  test("a download that fails is that batch's failure, not the run's, and every fetched folder is removed", async () => {
    const { conn } = await createMemoryDb();
    const dir = await mkdtemp(join(tmpdir(), "old-label-batches-"));
    const files = await writeExtraction([sheet("a", "A.Quillfeather")]);
    const real = drive({ L: { path: files.labelsFile, name: "old-label-sheets-2026-12-17.csv" } });
    const fetch = async (id: string, to: string) => {
      if (id === "S") {
        await mkdir(to, { recursive: true });
        await writeFile(join(to, "partial"), "x");
        throw new Error("the download failed");
      }
      await real(id, to);
    };
    const list = async () => [file("L", "old-label-sheets-2026-12-17.csv"), file("S", "old-label-sheets-2026-12-17.sheets.csv")];
    const r = await loadPendingBatches(conn, { dir, list, fetch });
    expect(r.failed.map((f) => f.why)).toEqual([expect.stringMatching(/could not be fetched: the download failed/)]);
    await expect(access(join(dir, "S"))).rejects.toThrow();
  });

  test("a labels file without the extraction_id column is a failure; one with a header and no rows is not", async () => {
    const { conn } = await createMemoryDb();
    const dir = await mkdtemp(join(tmpdir(), "old-label-batches-"));
    const blank = await writeExtraction([{ hash: "a", madeAt: "2025-05-02T08:00:00", kind: "labels", status: "blank" }], { sheets: "ex-b", labels: "ex-b" });
    const old = join(await mkdtemp(join(tmpdir(), "old-labels-")), "labels.csv");
    await writeFile(old, "source_file,source_sha256,page,cell\nx.pdf,abc,1,0\n");
    const fetch = drive({
      LB: { path: blank.labelsFile, name: name("2026-12-17", false) },
      SB: { path: blank.sheetsFile, name: name("2026-12-17", true) },
      LX: { path: old, name: name("2026-12-18", false) },
    });
    const list = async () => [file("LB", name("2026-12-17", false)), file("SB", name("2026-12-17", true)), file("LX", name("2026-12-18", false))];
    const r = await loadPendingBatches(conn, { dir, list, fetch });
    expect(r.loaded.map((l) => l.result.extractionId)).toEqual(["ex-b"]);
    expect(r.failed.map((f) => f.files)).toEqual([[name("2026-12-18", false)]]);
    expect(r.failed[0]!.why).toMatch(/cannot be read/);
    expect(r.unpaired).toEqual([]);
  });

  test("two batches of blank sheets on one day are two batches, each with its sheets file alone", async () => {
    const { conn } = await createMemoryDb();
    const dir = await mkdtemp(join(tmpdir(), "old-label-batches-"));
    const a = await writeExtraction([{ hash: "a", madeAt: "2025-05-02T08:00:00", kind: "labels", status: "blank" }], { sheets: "ex-a", labels: "ex-a" });
    const b = await writeExtraction([{ hash: "b", madeAt: "2025-05-03T08:00:00", kind: "labels", status: "blank" }], { sheets: "ex-b", labels: "ex-b" });
    const fetch = drive({
      LA: { path: a.labelsFile, name: name("2026-12-17", false) },
      SA: { path: a.sheetsFile, name: name("2026-12-17", true) },
      LB: { path: b.labelsFile, name: name("2026-12-17", false) },
      SB: { path: b.sheetsFile, name: name("2026-12-17", true) },
    });
    const list = async () => [
      file("LA", name("2026-12-17", false), "2026-12-17T10:00:00Z"),
      file("SA", name("2026-12-17", true), "2026-12-17T10:00:01Z"),
      file("LB", name("2026-12-17", false), "2026-12-17T11:00:00Z"),
      file("SB", name("2026-12-17", true), "2026-12-17T11:00:01Z"),
    ];
    const r = await loadPendingBatches(conn, { dir, list, fetch });
    expect(r.failed).toEqual([]);
    expect(r.loaded.map((l) => l.result.extractionId)).toEqual(["ex-a", "ex-b"]);
    // Each is recorded under its sheets file's id, since an empty labels file has nothing to tell it from the other's
    expect(await rows(conn, `SELECT labels_file_id, sheets_file_id FROM old_label_batch ORDER BY 1`)).toEqual([["SA", "SA"], ["SB", "SB"]]);
    const again = await loadPendingBatches(conn, { dir, list, fetch });
    expect(again.loaded).toEqual([]);
    expect(again.alreadyLoaded).toHaveLength(2);
  });

  test("stops at the shutdown signal", async () => {
    const { conn } = await createMemoryDb();
    const dir = await mkdtemp(join(tmpdir(), "old-label-batches-"));
    const one = await writeExtraction([sheet("a", "A.Quillfeather")], { sheets: "ex-1", labels: "ex-1" });
    const fetch = drive({ L1: { path: one.labelsFile, name: name("2026-12-17", false) }, S1: { path: one.sheetsFile, name: name("2026-12-17", true) } });
    const list = async () => [file("L1", name("2026-12-17", false)), file("S1", name("2026-12-17", true))];
    await expect(loadPendingBatches(conn, { dir, list, fetch, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(await rows(conn, `SELECT count(*) FROM old_label_batch`)).toEqual([[0n]]);
  });

  test("a batch of only blank sheets loads with no labels file", async () => {
    const { conn } = await createMemoryDb();
    const files = await writeExtraction([{ hash: "a", madeAt: "2025-05-02T08:00:00", kind: "labels", status: "blank" }]);
    const result = await loadOldLabels(conn, { labelsFile: null, sheetsFile: files.sheetsFile, sourceFileId: "blank-only" });
    expect(result.sheets).toEqual({ inFile: 1, loaded: 1, alreadyHeld: 0, refused: 0 });
    // It still refuses a sheets file that claims labels nothing holds
    const claiming = await writeExtraction([{ hash: "b", madeAt: "2025-05-02T08:00:00", kind: "labels", status: "blank", claims: 2 }]);
    await expect(loadOldLabels(conn, { labelsFile: null, sheetsFile: claiming.sheetsFile, sourceFileId: "bad" })).rejects.toThrow(/not one extraction/);
  });

  test("the load refuses a label that names no sheet, and one that names a sheet the sheets file lacks", async () => {
    const { conn } = await createMemoryDb();
    const files = await writeExtraction([sheet("a", "A.Quillfeather")]);
    const text = await readFile(files.labelsFile, "utf8");
    const lines = text.trimEnd().split("\n");
    const head = lines[0]!.split(",");
    const cells = lines[1]!.split(",");
    cells[head.indexOf("source_sha256")] = "";
    await writeFile(files.labelsFile, [lines[0], cells.join(",")].join("\n") + "\n");
    await expect(loadOldLabels(conn, { ...files, sourceFileId: "no-sha" })).rejects.toThrow(/name no sheet/);
    expect(await rows(conn, `SELECT count(*) FROM old_label_sheet`)).toEqual([[0n]]);
  });

  test("a sheet with no time in its name is refused without aborting the batch", async () => {
    const { conn } = await createMemoryDb();
    const files = await writeExtraction([
      { hash: "a", madeAt: "", kind: "unknown", status: "failed", problems: "no time in its name" },
      sheet("b", "B.Thistlewood"),
    ]);
    const result = await loadOldLabels(conn, { ...files, sourceFileId: "no-time" });
    expect(result.sheets).toMatchObject({ inFile: 2, loaded: 1, refused: 1 });
  });

  test("loads a pair not yet loaded, with the Drive id as its source, and skips it the next time", async () => {
    const { conn } = await createMemoryDb();
    const files = await writeExtraction([
      { hash: "a", madeAt: "2026-03-30T12:42:44", kind: "labels", labels: [{ cell: 0, date: "5.IV2026-1.1", collector: "A.Quillfeather", number: "26000001" }] },
    ]);
    const dir = await mkdtemp(join(tmpdir(), "old-label-batches-"));
    const fetched: string[] = [];
    // The stubbed Drive: each id's directory gets the file under its own name, as fetchReceived writes it
    const fetch = async (id: string, to: string) => {
      fetched.push(id);
      const name = id === "L" ? "old-label-sheets-2026-12-17.csv" : "old-label-sheets-2026-12-17.sheets.csv";
      await mkdir(to, { recursive: true });
      await copyFile(id === "L" ? files.labelsFile : files.sheetsFile, join(to, name));
      await writeFile(join(to, "file.json"), JSON.stringify({ id, name, mimeType: "text/csv", modifiedTime: "2026-12-17T00:00:00Z", from: null, description: null }));
    };
    const list = async () => [file("L", "old-label-sheets-2026-12-17.csv"), file("S", "old-label-sheets-2026-12-17.sheets.csv"), file("Z", "other.csv")];

    const first = await loadPendingBatches(conn, { dir, list, fetch });
    expect(first.loaded.map((l) => l.date)).toEqual(["2026-12-17"]);
    expect(first.alreadyLoaded).toEqual([]);
    expect(fetched).toEqual(["S", "L"]);
    expect(await rows(conn, `SELECT source_file_id, reference FROM old_label_sheet`)).toEqual([["L", "loaded by the old-label-sheets job from the files of 2026-12-17"]]);
    expect(await rows(conn, `SELECT count(*) FROM old_printed_label`)).toEqual([[1n]]);

    const second = await loadPendingBatches(conn, { dir, list, fetch });
    expect(second.loaded).toEqual([]);
    expect(second.alreadyLoaded).toEqual(["old-label-sheets-2026-12-17.sheets.csv"]);
    expect(fetched).toEqual(["S", "L"]);
    // The fetched files hold names and coordinates: none is left on the machine
    await expect(access(join(dir, "L"))).rejects.toThrow();
    await expect(access(join(dir, "S"))).rejects.toThrow();

    // A later pair whose sheets are all held is recorded as seen, so it is not fetched again
    const list2 = async () => [...(await list()), file("L2", "old-label-sheets-2026-12-18.csv"), file("S2", "old-label-sheets-2026-12-18.sheets.csv")];
    const fetch2 = async (id: string, to: string) => fetch(id.endsWith("2") ? id.slice(0, 1) : id, to).then(async () => {
      const json = JSON.parse(await readFile(join(to, "file.json"), "utf8"));
      await writeFile(join(to, "file.json"), JSON.stringify({ ...json, id }));
    });
    const third = await loadPendingBatches(conn, { dir, list: list2, fetch: fetch2 });
    expect(third.loaded.map((l) => [l.date, l.result.sheets.loaded, l.result.sheets.alreadyHeld])).toEqual([["2026-12-18", 0, 1]]);
    const before = fetched.length;
    expect((await loadPendingBatches(conn, { dir, list: list2, fetch: fetch2 })).loaded).toEqual([]);
    expect(fetched.length).toBe(before);
  });
});
