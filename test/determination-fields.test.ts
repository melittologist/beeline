import { beforeAll, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { readFile } from "node:fs/promises";
import { createMemoryDb, rows } from "./helpers.js";
import { readSexAndCaste, readWrittenDate } from "../src/determination-fields.js";

const DATE_HOLD = { kind: "hold", code: "date_unreadable" };
const day = (iso: string) => ({ kind: "date", first: iso, last: iso, precision: "day" });

describe("readWrittenDate", () => {
  test.each([
    ["", { kind: "none" }],
    ["   ", { kind: "none" }],
    ["2024", { kind: "date", first: "2024-01-01", last: "2024-12-31", precision: "year" }],
    ["2024-02", { kind: "date", first: "2024-02-01", last: "2024-02-29", precision: "month" }],
    ["2023-02", { kind: "date", first: "2023-02-01", last: "2023-02-28", precision: "month" }],
    ["2024-12", { kind: "date", first: "2024-12-01", last: "2024-12-31", precision: "month" }],
    ["2024-04", { kind: "date", first: "2024-04-01", last: "2024-04-30", precision: "month" }],
    ["0000-02", { kind: "date", first: "0000-02-01", last: "0000-02-29", precision: "month" }],
    ["0000-02-29", day("0000-02-29")],
    ["0004-02-29", day("0004-02-29")],
    ["0100-02-29", DATE_HOLD],
    ["2024-00", DATE_HOLD],
    ["2024-13", DATE_HOLD],
    ["2024-02-29", day("2024-02-29")],
    ["2023-02-29", DATE_HOLD],
    ["2026-02-30", DATE_HOLD],
    ["2024-04-31", DATE_HOLD],
    ["2024-05-03", day("2024-05-03")],
    [" 2024-05-03 ", day("2024-05-03")],
    ["2024-5-3", DATE_HOLD],
    ["24", DATE_HOLD],
    ["45000", DATE_HOLD],
    ["8/25/2024", DATE_HOLD],
    ["VIII/25/2024", DATE_HOLD],
    ["spring", DATE_HOLD],
  ])("without sheet forms, %j", (text, expected) => {
    expect(readWrittenDate(text, { sheetForms: false })).toEqual(expected);
  });

  test("blank text is none, whatever the options and whether null or undefined", () => {
    expect(readWrittenDate(null, { sheetForms: true })).toEqual({ kind: "none" });
    expect(readWrittenDate(undefined, { sheetForms: false })).toEqual({ kind: "none" });
  });

  test.each([
    ["2024", { kind: "date", first: "2024-01-01", last: "2024-12-31", precision: "year" }],
    ["2024-02", { kind: "date", first: "2024-02-01", last: "2024-02-29", precision: "month" }],
    ["2024-05-03", day("2024-05-03")],
    // The Excel day number: day 0 is 1899-12-30, as the expert sheet loader reads it (src/load-determination-sheet.ts).
    ["00000", day("1899-12-30")],
    ["00001", day("1899-12-31")],
    ["45000", day("2023-03-15")],
    ["45292", day("2024-01-01")],
    ["45351", day("2024-02-29")],
    ["8/25/2024", day("2024-08-25")],
    ["08/05/2024", day("2024-08-05")],
    ["2/29/2024", day("2024-02-29")],
    ["2/29/2023", DATE_HOLD],
    ["4/31/2024", DATE_HOLD],
    ["13/1/2024", DATE_HOLD],
    ["0/1/2024", DATE_HOLD],
    ["VIII/25/2024", day("2024-08-25")],
    ["I/1/2024", day("2024-01-01")],
    ["XII/31/2024", day("2024-12-31")],
    ["IX/31/2024", DATE_HOLD],
    ["IIX/1/2024", DATE_HOLD],
    ["XIII/1/2024", DATE_HOLD],
    ["4500", { kind: "date", first: "4500-01-01", last: "4500-12-31", precision: "year" }],
    ["450000", DATE_HOLD],
    ["2024-5-3", DATE_HOLD],
  ])("with sheet forms, %j", (text, expected) => {
    expect(readWrittenDate(text, { sheetForms: true })).toEqual(expected);
  });

  test("works the same in any time zone", () => {
    const was = process.env.TZ;
    try {
      for (const tz of ["Pacific/Auckland", "America/Los_Angeles", "UTC"]) {
        process.env.TZ = tz;
        expect(readWrittenDate("45000", { sheetForms: true })).toEqual(day("2023-03-15"));
        expect(readWrittenDate("2024-02", { sheetForms: false })).toMatchObject({ last: "2024-02-29" });
      }
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  });
});

const read = (sex: string | null, caste: string | null) => ({ kind: "read", sex, caste });
const held = (code: string) => ({ kind: "hold", code });

describe("readSexAndCaste", () => {
  test.each([
    // Nothing said.
    [null, null, read(null, null)],
    [undefined, undefined, read(null, null)],
    ["", "  ", read(null, null)],
    // A sex alone, with its spellings and case.
    ["female", "", read("female", null)],
    ["F", null, read("female", null)],
    [" Male ", null, read("male", null)],
    ["m", null, read("male", null)],
    ["gynandromorph", null, read("gynandromorph", null)],
    // A caste alone gives the sex.
    ["", "gyne", read("female", "gyne")],
    ["", "Queen", read("female", "gyne")],
    ["", "worker", read("female", "worker")],
    ["", "drone", read("male", "drone")],
    // A caste word in the sex column is the caste, where the caste column is blank or the same.
    ["queen", "", read("female", "gyne")],
    ["gyne", null, read("female", "gyne")],
    ["worker", "worker", read("female", "worker")],
    ["queen", "gyne", read("female", "gyne")],
    ["drone", "", read("male", "drone")],
    ["drone", "drone", read("male", "drone")],
    // A caste word in the sex column against another caste in the caste column.
    ["worker", "gyne", held("sex_unknown")],
    ["drone", "worker", held("sex_unknown")],
    // Both said, and agreeing as the CHECK on determination wants.
    ["female", "gyne", read("female", "gyne")],
    ["f", "queen", read("female", "gyne")],
    ["female", "worker", read("female", "worker")],
    ["male", "drone", read("male", "drone")],
    ["m", "drone", read("male", "drone")],
    ["gynandromorph", "worker", read("gynandromorph", "worker")],
    ["gynandromorph", "gyne", read("gynandromorph", "gyne")],
    // Both said, and disagreeing.
    ["female", "drone", held("caste_sex")],
    ["gynandromorph", "drone", held("caste_sex")],
    ["male", "worker", held("caste_sex")],
    ["male", "queen", held("caste_sex")],
    // Words that are neither.
    ["unknown", "", held("sex_unknown")],
    ["fem", "gyne", held("sex_unknown")],
    ["", "king", held("caste_unknown")],
    ["female", "w", held("caste_unknown")],
    // The caste column is judged first, so an unknown caste is reported even beside an unknown sex.
    ["unknown", "king", held("caste_unknown")],
    // Words of the language's own object: not in the tables.
    ["constructor", "", held("sex_unknown")],
    ["", "__proto__", held("caste_unknown")],
  ])("sex %j and caste %j", (sex, caste, expected) => {
    expect(readSexAndCaste(sex, caste)).toEqual(expected);
  });
});

describe("readSexAndCaste against legacy promotion's macros", () => {
  let conn: DuckDBConnection;
  beforeAll(async () => {
    ({ conn } = await createMemoryDb());
    // Only the macros: the file's other statements need the legacy tables.
    const text = await readFile("ingest/promote-determinations.sql", "utf8");
    const macros = text.match(/CREATE OR REPLACE MACRO legacy_(?:caste_word|sex_word|caste_of|sex_of)\([\s\S]*?;/g);
    expect(macros).toHaveLength(4);
    for (const macro of macros!) await conn.run(macro);
  });

  const WORDS = ["", "female", "f", "male", "m", "gynandromorph", "gyne", "queen", "worker", "drone", "Female", " QUEEN "];

  test("read the same sex and caste for every pair of the words both read, leaving out the pairs the reader holds and a gynandromorph's caste", async () => {
    let compared = 0;
    const left: string[] = [];
    for (const sexText of WORDS) {
      for (const casteText of WORDS) {
        // The caste column takes a caste word only; legacy takes a sex word there as no caste, and the reader holds it.
        if (casteText.trim() !== "" && !["gyne", "queen", "worker", "drone"].includes(casteText.trim().toLowerCase())) continue;
        const [[legacySex, legacyCaste]] = (await rows(conn, `SELECT legacy_sex_of('${sexText}', '${casteText}'), legacy_caste_of('${casteText}', '${sexText}')`)) as [[string | null, string | null]];
        const reading = readSexAndCaste(sexText, casteText);
        const bothSaid = sexText.trim() !== "" && casteText.trim() !== "";
        if (reading.kind === "hold") {
          // Where a sex and a caste are both said and disagree, legacy lets the caste decide and the reader holds.
          expect(bothSaid, `${JSON.stringify([sexText, casteText])} held as ${reading.code}`).toBe(true);
          left.push(`${sexText}|${casteText}`);
          continue;
        }
        if (reading.sex === "gynandromorph") {
          // Legacy lets a worker or gyne decide the sex (female); the reader keeps the gynandromorph the person wrote.
          expect(legacySex).toBe(casteText.trim() === "" ? "gynandromorph" : "female");
          expect(reading.caste).toBe(legacyCaste);
          left.push(`${sexText}|${casteText}`);
          continue;
        }
        expect([reading.sex, reading.caste], JSON.stringify([sexText, casteText])).toEqual([legacySex, legacyCaste]);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(30);
    expect(left.length).toBeGreaterThan(0);
  });
});
