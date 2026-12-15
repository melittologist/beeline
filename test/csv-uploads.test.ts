import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { csvWithNotes } from "../src/app/upload-notes.js";
import { NOTE_COLUMN, SAMPLES_LAYOUT, parseAnyUpload, parseUpload, planUpload } from "../src/app/upload-plan.js";
import { csvText, formatOf, readCsvHere, readSpreadsheet } from "../src/app/xlsx-reader.js";
import { CURRENT_SEASON } from "./helpers.js";
import { UPLOAD_TODAY, edited, matrixOf, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * A CSV file is accepted as well as an Excel file (beeline-e9pl): the same columns by heading, the same plan, and the
 * result file comes back as the same CSV with the note column after the last column.
 */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const n = en.uploads.notes;
const bytes = (text: string) => new TextEncoder().encode(text);

/** A matrix of cells as a CSV, the way a spreadsheet saves one: quoted where it must be. */
export const csvOf = (matrix: readonly (readonly string[])[], options: { eol?: string; bom?: boolean } = {}): Uint8Array => {
  const field = (t: string) => (/[",\r\n]|^\s|\s$/.test(t) ? `"${t.replaceAll('"', '""')}"` : t);
  const text = matrix.map((r) => r.map(field).join(",")).join(options.eol ?? "\n") + (options.eol ?? "\n");
  return bytes((options.bom === true ? "﻿" : "") + text);
};

const upload = (f: UploadFixture, file: Uint8Array, fileName = "edited.csv") => {
  const body = new FormData();
  body.set("file", new File([file as BlobPart], fileName, { type: "text/csv" }));
  return f.app.request("/uploads", { method: "POST", headers: { origin: ORIGIN }, body });
};

/** The edited specimens file as a matrix, so a test can write it as a CSV or leave it a workbook. */
const specimensMatrix = async (f: UploadFixture, edits: Parameters<typeof edited>[1]) => matrixOf(edited(await f.file(), edits));

describe("reading a CSV", () => {
  it("takes a byte order mark off, and reads quoted commas, quoted line breaks, doubled quotes and CRLF", () => {
    const text = '﻿a,b,c\r\n"x, y","line one\r\nline two","say ""hi"""\r\n1,,3\r\n';
    const read = readCsvHere(bytes(text));
    if (!read.ok) throw new Error(read.refusal);
    const rows = read.sheet.rows.map((r) => [r.row, [...r.cells].map(([at, c]) => [at, c.text, c.type])]);
    expect(rows).toEqual([
      [1, [[0, "a", "text"], [1, "b", "text"], [2, "c", "text"]]],
      [2, [[0, "x, y", "text"], [1, "line one\r\nline two", "text"], [2, 'say "hi"', "text"]]],
      // The empty cell between is no cell.
      [3, [[0, "1", "text"], [2, "3", "text"]]],
    ]);
  });

  it("keeps every cell as it was written, whatever it looks like", () => {
    const read = readCsvHere(bytes("a,b,c,d\n007,1E+15,11/15/2026 3:00,TRUE\n"));
    if (!read.ok) throw new Error(read.refusal);
    expect([...read.sheet.rows[1]!.cells.values()].map((c) => [c.text, c.type])).toEqual([["007", "text"], ["1E+15", "text"], ["11/15/2026 3:00", "text"], ["TRUE", "text"]]);
  });

  it("reads the same bytes in a worker as in this thread, and tells a CSV from a workbook by its bytes", async () => {
    const csv = csvOf([["specimenId", "locality"], ["1", "Corvallis, OR"]]);
    expect(formatOf(csv)).toBe("csv");
    expect(formatOf(Uint8Array.from([0x50, 0x4b, 3, 4]))).toBe("xlsx");
    expect(formatOf(Uint8Array.from([1, 2, 0, 4]))).toBe("binary");
    const inWorker = await readSpreadsheet(csv);
    const here = await readSpreadsheet(csv, { inThread: true });
    expect(inWorker).toEqual(here);
    expect(inWorker.ok && inWorker.format).toBe("csv");
  });

  it("reads a file Excel saved as CSV (Comma delimited), which is Windows-1252, and says it was not UTF-8", () => {
    // "Müller" in Windows-1252: 0xFC is u-umlaut, and is not valid UTF-8 on its own.
    const raw = Uint8Array.from([...bytes("specimenId,identifiedBy\n1,M"), 0xfc, ...bytes("ller\n")]);
    const text = csvText(raw);
    expect(text.utf8).toBe(false);
    const read = readCsvHere(raw);
    if (!read.ok) throw new Error(read.refusal);
    expect(read.sheet.rows[1]!.cells.get(1)!.text).toBe("Müller");
    expect(csvText(bytes("﻿a")).bom).toBe(true);
  });
});

describe("a CSV and a workbook of the same content", () => {
  it("give the same plan, for the specimens file", async () => {
    const f = await uploadFixture();
    const { a1, a2 } = f.ids;
    const book = edited(await f.file(), [
      { id: a1, set: { scientificName: "Bombus", disposition: "missing", occurrenceRemarks: "Lost" } },
      { id: a2, set: { sex: "male", locality: "Albany" } },
    ]);
    const csv = csvOf(matrixOf(book));
    const planOf = async (file: Uint8Array) => {
      const result = await planUpload(f.db, file, { today: UPLOAD_TODAY, limits: { inThread: true } });
      if (!result.ok) throw new Error(result.refusal);
      return result;
    };
    const fromBook = await planOf(book);
    const fromCsv = await planOf(csv);
    expect(fromCsv).toEqual(fromBook);
    // And it is not an empty comparison.
    expect(fromCsv.plan.differences.length).toBeGreaterThan(0);
  });

  it("give the same plan, for the samples file", async () => {
    const f = await uploadFixture();
    const res = await f.app.request("/samples.xlsx?scope=all");
    const book = edited(new Uint8Array(await res.arrayBuffer()), [{ id: f.ids.sampleA, set: { locality: "Elsewhere" } }], { idColumn: "sampleId" });
    const csv = csvOf(matrixOf(book));
    const a = await parseAnyUpload(book, { inThread: true });
    const b = await parseAnyUpload(csv, { inThread: true });
    if (!a.ok || !b.ok) throw new Error("refused");
    expect(b.upload.layout).toBe(SAMPLES_LAYOUT);
    expect(b.upload.format).toBe("csv");
    expect(b.upload.rows.map((r) => [...r.cells])).toEqual(a.upload.rows.map((r) => [...r.cells].map(([at, c]) => [at, { ...c, type: "text" }])));
  });

  it("read a quoted locality with a comma and a line break the same way, with CRLF and a byte order mark", async () => {
    const f = await uploadFixture();
    const place = "Corvallis, OR\nnear the creek";
    const matrix = await specimensMatrix(f, [{ id: f.ids.a1, set: { locality: place } }]);
    const parsed = await parseUpload(csvOf(matrix, { eol: "\r\n", bom: true }), { inThread: true });
    if (!parsed.ok) throw new Error(parsed.refusal);
    const at = parsed.upload.columns.get("locality")!;
    expect(parsed.upload.rows.map((r) => r.cells.get(at)?.text.replace(/\r\n/g, "\n"))).toContain(place);
    // The byte order mark is not part of the first heading.
    expect(parsed.upload.header[0]).toBe("fieldNumber");
    const result = await planUpload(f.db, csvOf(matrix, { eol: "\r\n", bom: true }), { today: UPLOAD_TODAY, limits: { inThread: true } });
    expect(result.ok && result.plan.notApplied.map((c) => [c.column, c.fileSays])).toContainEqual(["locality", place]);
  });
});

describe("the result file for a CSV upload", () => {
  it("is the same CSV with the note column after the last column, in the same line ends and with the same cells", async () => {
    const f = await uploadFixture();
    const matrix = await specimensMatrix(f, [{ id: f.ids.a1, set: { locality: "Corvallis, OR\nby the creek", disposition: "missing", occurrenceRemarks: "Lost" } }]);
    const res = await upload(f, csvOf(matrix, { eol: "\r\n", bom: true }));
    expect(res.status).toBe(303);
    const href = res.headers.get("location")!;
    const page = await f.app.request(href);
    expect(page.status).toBe(200);
    const body = await page.text();
    // The page does not say the person's file was copied: it is their own CSV.
    expect(body).not.toContain(esc(en.uploads.page.notesCopy));
    const notes = await f.app.request(`${href}/notes`);
    expect(notes.status).toBe(200);
    expect(notes.headers.get("content-type")).toContain("text/csv");
    expect(notes.headers.get("content-disposition")).toMatch(/with-notes\.csv"$/);
    const out = new Uint8Array(await notes.arrayBuffer());
    // The byte order mark and the CRLF line ends the person's file had.
    expect([...out.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = csvText(out).text;
    expect(text).toContain("\r\n");
    const back = readCsvHere(out);
    if (!back.ok) throw new Error(back.refusal);
    const grid = back.sheet.rows.map((r) => Array.from({ length: matrix[0]!.length + 1 }, (_, at) => r.cells.get(at)?.text ?? ""));
    expect(grid[0]).toEqual([...matrix[0]!, NOTE_COLUMN]);
    expect(grid.length).toBe(matrix.length);
    // Every cell the person wrote is still there, line break and comma included.
    for (const [i, row] of matrix.entries()) expect(grid[i]!.slice(0, row.length).map((t) => t.replace(/\r\n/g, "\n"))).toEqual(row.map((t) => t.replace(/\r\n/g, "\n")));
    const noteAt = matrix[0]!.length;
    const idAt = matrix[0]!.indexOf("specimenId");
    const noteOf = (id: number) => grid.find((r) => r[idAt] === String(id))![noteAt]!;
    expect(noteOf(f.ids.a1)).toContain(n.cell("disposition", n.nothing, '"missing"'));
    expect(noteOf(f.ids.a2)).toBe("");
  });

  it("writes into the note column of an earlier result file instead of adding another", async () => {
    const f = await uploadFixture();
    const matrix = await specimensMatrix(f, [{ id: f.ids.a1, set: { locality: "Elsewhere" } }]);
    const first = await upload(f, csvOf(matrix));
    const href = first.headers.get("location")!;
    const out = new Uint8Array(await (await f.app.request(`${href}/notes`)).arrayBuffer());
    const again = await upload(f, out, "with-notes.csv");
    expect(again.status).toBe(303);
    const second = new Uint8Array(await (await f.app.request(`${again.headers.get("location")!}/notes`)).arrayBuffer());
    const back = readCsvHere(second);
    if (!back.ok) throw new Error(back.refusal);
    const header = [...back.sheet.rows[0]!.cells.values()].map((c) => c.text);
    expect(header.filter((h) => h === NOTE_COLUMN)).toHaveLength(1);
  });

  it("keeps a blank line, and a file that is not UTF-8 comes back in UTF-8 with the mark", () => {
    const raw = Uint8Array.from([...bytes("specimenId,identifiedBy\n1,M"), 0xfc, ...bytes("ller\n\n2,x\n")]);
    const read = readCsvHere(raw);
    if (!read.ok) throw new Error(read.refusal);
    const upload = {
      format: "csv" as const,
      header: ["specimenId", "identifiedBy"],
      headerRow: 1,
      rows: read.sheet.rows.slice(1),
    };
    const out = csvWithNotes(raw, upload as never, new Map([[2, "a note"], [4, ""]]));
    expect([...out.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(csvText(out).text.replace(/^﻿/, "")).toBe(`specimenId,identifiedBy,${NOTE_COLUMN}\n1,Müller,a note\n\n2,x,\n`);
  });
});

describe("what a spreadsheet does to a CSV on the way through", () => {
  it("holds a date it rewrote, and a field number it rewrote, with a note that says so, and matches no other specimen", async () => {
    const f = await uploadFixture();
    // Excel opens ISO dates as dates and saves them in the computer's own style; a long number becomes scientific notation.
    const matrix = await specimensMatrix(f, [
      { id: f.ids.a1, set: { scientificName: "Bombus", dateIdentified: `08/01/${CURRENT_SEASON}` } },
      { id: f.ids.a2, set: { fieldNumber: "1.00019E+4", locality: "Elsewhere" } },
    ]);
    const res = await upload(f, csvOf(matrix));
    const href = res.headers.get("location")!;
    expect(res.status).toBe(303);
    const out = new Uint8Array(await (await f.app.request(`${href}/notes`)).arrayBuffer());
    const back = readCsvHere(out);
    if (!back.ok) throw new Error(back.refusal);
    const grid = back.sheet.rows.map((r) => Array.from({ length: matrix[0]!.length + 1 }, (_, at) => r.cells.get(at)?.text ?? ""));
    const idAt = matrix[0]!.indexOf("specimenId");
    const noteOf = (id: number) => grid.find((r) => r[idAt] === String(id))![matrix[0]!.length]!;
    expect(noteOf(f.ids.a1)).toBe(n.cantUse(n.reason.date_unreadable!));
    expect(noteOf(f.ids.a2)).toBe(n.cantUse(n.reason.number_disagrees!));
  });
});

const esc = (text: string) => text.replaceAll("'", "&#39;");
