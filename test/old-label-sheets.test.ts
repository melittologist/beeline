import { describe, expect, it } from "vitest";
import {
  type PlacedLabel,
  checkOrder,
  csvField,
  kindFor,
  classifySheet,
  moveSpilledElevation,
  reclassifyExtraction,
  readSheet,
  labelProblems,
  unreadableSheet,
  layoutFor,
  parseBboxPages,
  parseSheetName,
  readPage,
  readTaskOptions,
} from "../src/old-label-sheets.js";

/*
 * pdftotext -bbox-layout, written by hand in its shape. The words stand where
 * old Beeline's label code put them on a Letter page: label (row, col) starts at
 * x = 18 + col × 58.672, y (from the top) = 36 + row × 29.067. Invented texts
 * only: real labels carry collectors' names and coordinates.
 */
const PITCH_X = 58.672;
const PITCH_Y = 29.067;

function word(x: number, y: number, text: string, width = 20, height = 3.9): string {
  return `<word xMin="${x.toFixed(3)}" yMin="${y.toFixed(3)}" xMax="${(x + width).toFixed(3)}" yMax="${(y + height).toFixed(3)}">${text}</word>`;
}

interface Drawn {
  row: number;
  col: number;
  location: string[]; // wrapped lines
  coordinates?: string;
  date: string;
  collector: string[];
  method: string;
  number: string;
}

function drawLabel(d: Drawn): string[] {
  const x0 = 18 + d.col * PITCH_X;
  const top = 36 + d.row * PITCH_Y;
  const words: string[] = [];
  d.location.forEach((line, i) =>
    line.split(" ").forEach((w, j) => words.push(word(x0 + 0.4 + j * 9, top - 0.3 + i * 3, w, 8))),
  );
  if (d.coordinates) {
    d.coordinates.split(" ").forEach((w, j) => words.push(word(x0 + 0.4 + j * 9, top + 8.4, w, 8)));
  }
  words.push(word(x0 + 0.4, top + 13.2, d.date, 33, 2.8));
  d.collector.forEach((line, i) => words.push(word(x0 + 0.4, top + 17.1 + i * 2, line, 15, 2.5)));
  words.push(word(x0 + 26, top + 17.7, d.method, 7, 4));
  // The number runs up the right edge: pdftotext gives it one tall, narrow box
  words.push(
    `<word xMin="${(x0 + 42.4).toFixed(3)}" yMin="${top.toFixed(3)}" xMax="${(x0 + 48.4).toFixed(3)}" yMax="${(top + 22).toFixed(3)}">${d.number}</word>`,
  );
  return words;
}

function bbox(pages: Drawn[][]): string {
  const body = pages
    .map(
      (labels) =>
        `<page width="612.000000" height="792.000000"><flow><block><line>${labels.flatMap(drawLabel).join("\n")}</line></block></flow></page>`,
    )
    .join("\n");
  return `<?xml version="1.0"?><html><body><doc>${body}</doc></body></html>`;
}

const base = (row: number, col: number, number: string, extra: Partial<Drawn> = {}): Drawn => ({
  row,
  col,
  location: ["USA:OR:LaneCo", "Test Meadow"],
  coordinates: "44.123 -123.456",
  date: "1.VI-2.VI2025-OBAS0001.1",
  collector: ["JTestcollector"],
  method: "net",
  number,
  ...extra,
});

describe("reading a page by position", () => {
  it("assigns each word to its label and its box, and numbers cells row-major from the top left", () => {
    const html = bbox([[base(0, 0, "25000001"), base(0, 9, "25000002"), base(24, 9, "25000003", { method: "trap" })]]);
    const pages = parseBboxPages(html);
    expect(pages).toHaveLength(1);
    const labels = readPage(pages[0]!, "six_fields", 0);
    expect(labels.map((l) => l.cell)).toEqual([0, 9, 249]);
    expect(labels[0]).toMatchObject({
      page: 0,
      location_text: "USA:OR:LaneCo Test Meadow",
      coordinates_text: "44.123 -123.456",
      date_text: "1.VI-2.VI2025-OBAS0001.1",
      collector_text: "JTestcollector",
      method_text: "net",
      number_text: "25000001",
    });
    expect(labels[2]?.method_text).toBe("trap");
  });

  it("joins wrapped lines of a long location and a collector name", () => {
    const html = bbox([
      [
        base(3, 4, "25000010", {
          location: ["USA:OR:LaneCo", "A long place", "name here"],
          collector: ["M. | D.", "Testname"],
        }),
      ],
    ]);
    const label = readPage(parseBboxPages(html)[0]!, "six_fields", 0)[0]!;
    expect(label.cell).toBe(3 * 10 + 4);
    expect(label.location_text).toBe("USA:OR:LaneCo A long place name here");
    expect(label.collector_text).toBe("M. | D. Testname");
  });

  it("leaves the coordinates inside the location on a sheet of the old layout", () => {
    const html = bbox([[base(0, 1, "24000001", { location: ["USA:OR:LaneCo", "Test Meadow 44.123 -123.456"], coordinates: undefined })]]);
    const label = readPage(parseBboxPages(html)[0]!, "location_with_coordinates", 0)[0]!;
    expect(label.coordinates_text).toBe("");
    expect(label.location_text).toBe("USA:OR:LaneCo Test Meadow 44.123 -123.456");
  });

  it("keeps an elevation with the coordinates", () => {
    const html = bbox([[base(0, 0, "25000011", { coordinates: "44.123 -123.456 1201m" })]]);
    const label = readPage(parseBboxPages(html)[0]!, "six_fields", 0)[0]!;
    expect(label.coordinates_text).toBe("44.123 -123.456 1201m");
  });

  it("decodes entities and counts pages from zero", () => {
    const html = bbox([[], [base(0, 2, "25000012", { collector: ["D.O&apos;Test"] })]]);
    const pages = parseBboxPages(html);
    expect(pages).toHaveLength(2);
    const label = readPage(pages[1]!, "six_fields", 1)[0]!;
    expect(label.page).toBe(1);
    expect(label.collector_text).toBe("D.O'Test");
  });
});

describe("naming a sheet", () => {
  it("reads the tag, pads it and picks the layout by the date old Beeline changed it", () => {
    expect(parseSheetName("labels_2025-8-25T22.27.44.pdf")).toEqual({ prefix: "labels", pulled: false, tag: "2025-8-25T22.27.44", madeAt: "2025-08-25T22:27:44" });
    expect(layoutFor("2025-06-29T23:59:59")).toBe("location_with_coordinates");
    expect(layoutFor("2025-06-30T00:00:00")).toBe("six_fields");
    expect(layoutFor(null)).toBe("six_fields");
  });

  it("tells warnings sheets and unrecognised names apart, and finds the date in a renamed copy", () => {
    expect(parseSheetName("labels_warnings_2026-10-04T03.26.37.pdf").prefix).toBe("warnings");
    // Old Beeline's own sheets of 2025-08-01 to 2025-10-20 are named from a tag that begins with the observation sources
    expect(parseSheetName("labels_OBA_MM_WaBA_2025-10-13T15.48.4.pdf")).toMatchObject({ prefix: "labels", pulled: true, madeAt: "2025-10-13T15:48:04" });
    expect(parseSheetName("labels_99706_OBA_2025-09-02T01.02.03.pdf").prefix).toBe("labels");
    // Outside those dates a source string is unexplained
    expect(parseSheetName("labels_OBA_MM_WaBA_2025-07-13T15.48.4.pdf").prefix).toBe("other");
    expect(parseSheetName("labels_OBA_MM_WaBA_2025-11-13T15.48.4.pdf").prefix).toBe("other");
    expect(parseSheetName("FINAL_labels_2025-5-5T2.42.40.pdf")).toMatchObject({ prefix: "labels", madeAt: "2025-05-05T02:42:40" });
    expect(parseSheetName("April 28_Test_Hunt_labels_2025-4-28T21.29.28.pdf").prefix).toBe("labels");
    expect(parseSheetName("FINAL_labels_2025-5-12T4.44.6 copy.pdf")).toMatchObject({ prefix: "labels", tag: "2025-5-12T4.44.6" });
    expect(parseSheetName("something.pdf")).toEqual({ prefix: "other", tag: null, madeAt: null });
  });

  it("takes uploaded and regenerated from the task's options before the file name", () => {
    const tasks = readTaskOptions(
      [
        JSON.stringify({ tag: "2026-03-12T10.00.00", subtasks: [{ type: "labels", excludeOutput: true }] }),
        JSON.stringify({ tag: "2026-03-13T10.00.00", subtasks: [{ type: "labels", ignoreDateLabelPrint: true }] }),
        JSON.stringify({ tag: "2026-03-14T10.00.00", subtasks: [{ type: "observations" }, { type: "labels" }] }),
      ].join("\n"),
    );
    const kind = (f: string) => kindFor(parseSheetName(f), tasks);
    expect(kind("labels_2026-03-12T10.00.00.pdf")).toBe("uploaded");
    expect(kind("labels_warnings_2026-03-12T10.00.00.pdf")).toBe("uploaded");
    expect(kind("labels_2026-03-13T10.00.00.pdf")).toBe("regenerated");
    expect(kind("labels_2026-03-14T10.00.00.pdf")).toBe("labels");
    expect(kind("labels_warnings_2026-03-14T10.00.00.pdf")).toBe("warnings");
    expect(kind("labels_warnings_2026-03-13T10.00.00.pdf")).toBe("warnings");
    expect(kind("labels_2025-8-25T22.27.44.pdf")).toBe("labels");
    // Made after tasks were recorded and not among them: not silently labels
    expect(kind("labels_2026-03-15T10.00.00.pdf")).toBe("unknown");
    expect(kindFor(parseSheetName("labels_2026-03-15T10.00.00.pdf"), new Map())).toBe("unknown");
    expect(kindFor(parseSheetName("labels_2026-02-04T10.00.00.pdf"), new Map())).toBe("labels");
    expect(kind("labels_OBA_MM_WaBA_2025-10-13T15.48.4.pdf")).toBe("pulled");
    expect(kind("labels_OBA_MM_WaBA_2025-11-13T15.48.4.pdf")).toBe("unknown");
  });
});

describe("an elevation that wrapped into the date band", () => {
  it("goes back to the location, and nothing else is moved", () => {
    expect(moveSpilledElevation("USA:XX:Invented Co Place 47.000 -122.000", "1522m 19.IV2025-8.1")).toEqual({
      location: "USA:XX:Invented Co Place 47.000 -122.000 1522m",
      date: "19.IV2025-8.1",
    });
    expect(moveSpilledElevation("loc", "19.IV2025-8.1")).toEqual({ location: "loc", date: "19.IV2025-8.1" });
    expect(moveSpilledElevation("loc", "somewhere else 19.IV2025-8.1")).toEqual({ location: "loc", date: "somewhere else 19.IV2025-8.1" });
  });
});

describe("deciding a sheet from every name it was seen under", () => {
  const none = new Map();
  it("takes the ordinary name over a staff copy's, and gives OBA_MM_WaBA sheets of the time old Beeline named them so the kind pulled", () => {
    expect(classifySheet(["FINAL_labels_2025-5-5T2.31.0.pdf", "labels_2025-5-5T2.31.0.pdf"], none)).toEqual({
      fileName: "labels_2025-5-5T2.31.0.pdf",
      madeAt: "2025-05-05T02:31:00",
      kind: "labels",
      layout: "location_with_coordinates",
    });
    // A staff copy alone is still a labels sheet, by the tag in its name; so is one that differs from the original's tag
    expect(classifySheet(["April 28_Invented_Hunt_labels_2025-4-28T21.29.28.pdf"], none)).toMatchObject({ kind: "labels", madeAt: "2025-04-28T21:29:28" });
    expect(classifySheet(["Hunt_labels_2025-4-28T21.29.28.pdf", "labels_2025-4-28T19.43.34.pdf"], none)).toMatchObject({ fileName: "labels_2025-4-28T19.43.34.pdf", kind: "labels" });
    expect(classifySheet(["labels_OBA_MM_WaBA_2025-9-23T2.49.48.pdf"], none)).toMatchObject({ kind: "pulled", madeAt: "2025-09-23T02:49:48", layout: "six_fields" });
    expect(classifySheet(["labels_OBA_MM_WaBA_2025-12-23T2.49.48.pdf"], none).kind).toBe("unknown");
    expect(classifySheet(["mystery.pdf"], none).kind).toBe("unknown");
  });

  it("reclassifies the two CSVs of an extraction already made", () => {
    const sheets = [
      "source_file,source_container,source_sha256,drive_file_id,made_at,kind,layout,status,pages,labels,problems,also_seen_as,found_in",
      "FINAL_labels_2025-5-5T2.31.0.pdf,,aaa,d1,2025-05-05T02:31:00,unknown,location_with_coordinates,ok,1,1,,labels_2025-5-5T2.31.0.pdf,x",
      "labels_OBA_MM_WaBA_2025-9-23T2.49.48.pdf,z.zip,bbb,,2025-09-23T02:49:48,unknown,six_fields,ok,1,1,,,x",
    ].join("\n");
    const labels = [
      "source_file,source_container,source_sha256,drive_file_id,made_at,kind,layout,page,cell,location_text,coordinates_text,date_text,collector_text,method_text,number_text",
      "FINAL_labels_2025-5-5T2.31.0.pdf,,aaa,d1,2025-05-05T02:31:00,unknown,location_with_coordinates,1,0,\"Place, Invented\",,d,c,net,25000001",
    ].join("\n");
    const r = reclassifyExtraction(sheets, labels, new Map());
    expect(r.changed).toEqual([
      { from: "FINAL_labels_2025-5-5T2.31.0.pdf", to: "labels_2025-5-5T2.31.0.pdf", kind: "labels" },
      { from: "labels_OBA_MM_WaBA_2025-9-23T2.49.48.pdf", to: "labels_OBA_MM_WaBA_2025-9-23T2.49.48.pdf", kind: "pulled" },
    ]);
    expect(r.sheets).toContain("labels_2025-5-5T2.31.0.pdf,,aaa,d1,2025-05-05T02:31:00,labels,");
    expect(r.sheets).toContain("labels_2025-5-5T2.31.0.pdf; FINAL_labels_2025-5-5T2.31.0.pdf");
    expect(r.sheets).toContain("labels_OBA_MM_WaBA_2025-9-23T2.49.48.pdf,z.zip,bbb,,2025-09-23T02:49:48,pulled,");
    // An extraction from before the id was written gets one, the same in both files
    const idOf = (csv: string) => new Set(csv.trim().split("\n").slice(1).map((l) => l.split(",").at(-1)));
    expect(r.sheets.split("\n")[0]).toMatch(/,extraction_id$/);
    expect([...idOf(r.sheets), ...idOf(r.labels)].filter((id, i, all) => all.indexOf(id) === i)).toHaveLength(1);
    expect(r.labels).toContain('labels_2025-5-5T2.31.0.pdf,,aaa,d1,2025-05-05T02:31:00,labels,location_with_coordinates,1,0,"Place, Invented"');
  });
});

describe("reclassifying checks the labels again for the new kind", () => {
  const sheetsHead = "source_file,source_container,source_sha256,drive_file_id,made_at,kind,layout,status,pages,labels,problems,also_seen_as,found_in,extraction_id";
  const labelsHead = "source_file,source_container,source_sha256,drive_file_id,made_at,kind,layout,page,cell,location_text,coordinates_text,date_text,collector_text,method_text,number_text,extraction_id";
  const tagged = (kind: string) => `labels_2025-5-5T2.31.0.pdf,,aaa,,2025-05-05T02:31:00,${kind},location_with_coordinates,ok,1,1,,,x,ex`;
  const label = "labels_2025-5-5T2.31.0.pdf,,aaa,,2025-05-05T02:31:00,uploaded,location_with_coordinates,1,0,Place,,not a date,A.Test,net,25000001,ex";

  it("finds the date line of a sheet that was uploaded and is now ordinary labels", () => {
    // `uploaded` skips the date check; the task options now say it is not uploaded
    const r = reclassifyExtraction([sheetsHead, tagged("uploaded")].join("\n"), [labelsHead, label].join("\n"), new Map());
    expect(r.sheets).toContain("1 labels have a date line that is not a date");
    expect(r.sheets).toContain(",labels,location_with_coordinates,ok,");
  });

  it("refuses an extraction with the id in the header of only one file", () => {
    expect(() => reclassifyExtraction([sheetsHead, tagged("labels")].join("\n"), [labelsHead.replace(",extraction_id", ""), label.replace(",ex", "")].join("\n"), new Map())).toThrow(/only one of the two files/);
  });

  it("checks labels alone, for a kind that skips the date line", () => {
    const one: PlacedLabel = { page: 0, cell: 0, location_text: "", coordinates_text: "", date_text: "x", collector_text: "A", method_text: "", number_text: "1" };
    expect(labelProblems([one], "uploaded", "location_with_coordinates", "2025-05-05T02:31:00")).toEqual([]);
    expect(labelProblems([one], "labels", "location_with_coordinates", "2025-05-05T02:31:00")).toHaveLength(1);
  });

  it("makes a failed sheet of a PDF that could not be opened", () => {
    const failed = unreadableSheet({ fileName: "labels_2025-5-5T2.31.0.pdf", container: "z.zip", input: "in", load: async () => Buffer.alloc(0) }, new Map(), new Error("bad zip\nmore"));
    expect(failed).toMatchObject({ status: "failed", fileName: "labels_2025-5-5T2.31.0.pdf", problems: ["could not be read: bad zip"] });
  });
});

describe("the Drive id of a sheet", () => {
  it("goes to a sheet read from the Drive folder, not to a server copy that has the same name", async () => {
    const driveIds = new Map([["drive", new Map([["labels_2025-5-5T2.31.0.pdf", "DRIVE-ID"]])]]);
    const source = (input: string) => ({ fileName: "labels_2025-5-5T2.31.0.pdf", container: null, input, load: async () => Buffer.from("not a pdf") });
    expect((await readSheet(source("drive"), { tasks: new Map(), driveIds })).driveFileId).toBe("DRIVE-ID");
    expect((await readSheet(source("server"), { tasks: new Map(), driveIds })).driveFileId).toBe("");
  });
});

describe("checking the order old Beeline wrote", () => {
  const at = (page: number, cell: number, collector: string, number: string): PlacedLabel => ({
    page,
    cell,
    location_text: "",
    coordinates_text: "",
    date_text: "d",
    collector_text: collector,
    method_text: "net",
    number_text: number,
  });

  it("accepts runs of one collector with rising numbers and a single blank between collectors, across pages", () => {
    const labels = [at(0, 248, "A", "25000001"), at(0, 249, "A", "25000002"), at(1, 0, "A", "25000003"), at(1, 2, "B", "25000001")];
    expect(checkOrder(labels, { checkBlanks: true, checkNumbers: true }).problems).toEqual([]);
  });

  it("reports a number that falls, a collector change with no blank and a gap that is not one cell", () => {
    const labels = [at(0, 0, "A", "25000005"), at(0, 1, "A", "25000004"), at(0, 2, "B", "25000009"), at(0, 6, "B", "25000010")];
    const problems = checkOrder(labels, { checkBlanks: true, checkNumbers: true }).problems;
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/number 25000004 after 25000005/);
    expect(problems[1]).toMatch(/collector changes with no blank cell/);
    expect(problems[2]).toMatch(/3 empty cells in a row/);
  });

  it("accepts a blank between two collectors whose printed lines differ and reports one inside a single printed line (OBP-Server partitions by the printed name)", () => {
    // Two different people who print alike, as A.Smith, are one run to old Beeline, so a blank between them is a misread
    const labels = [at(0, 0, "A.Smith", "25000001"), at(0, 2, "A.Smith", "25000002")];
    expect(checkOrder(labels, { checkBlanks: true, checkNumbers: true }).problems).toEqual([expect.stringMatching(/blank cell inside one collector's labels/)]);
  });

  it("does not look for blanks in a sheet made before old Beeline left them", () => {
    const labels = [at(0, 0, "A", "25000005"), at(0, 1, "B", "25000006")];
    expect(checkOrder(labels, { checkBlanks: false, checkNumbers: true }).problems).toEqual([]);
  });

  it("does not hold an older sheet to the number order, which it was not sorted by", () => {
    expect(checkOrder([at(0, 0, "A", "25000005"), at(0, 1, "A", "25000004")], { checkBlanks: true, checkNumbers: false }).problems).toEqual([]);
  });
});

describe("writing CSV", () => {
  it("quotes a field with a comma, a quote or a line break", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField('a,"b"')).toBe('"a,""b"""');
  });
});
