import { describe, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { MAX_SAMPLES_ROWS, MAX_SPECIMENS_ROWS, SPECIMENS_LAYOUT, parseAnyUpload } from "../src/app/upload-plan.js";
import { buildWorkbook } from "./workbook.js";

/** A file of one id column and n rows. A file with 100,001 rows takes a few seconds to build and to read. */
const file = (idColumn: string, n: number) => buildWorkbook([[idColumn], ...Array.from({ length: n }, (_, i) => [String(i + 1)])]);
const parse = (bytes: Uint8Array) => parseAnyUpload(bytes, { inThread: true }, SPECIMENS_LAYOUT);

describe("how many rows a file may have, by its kind (beeline-kgyd.21)", { timeout: 120_000 }, () => {
  it("says 20,000 for a specimens file and 100,000 for a samples file", () => {
    expect([MAX_SPECIMENS_ROWS, MAX_SAMPLES_ROWS]).toEqual([20_000, 100_000]);
  });

  it("reads a specimens file at its limit and refuses one row more, with its own sentence", async () => {
    expect((await parse(file("specimenId", MAX_SPECIMENS_ROWS))).ok).toBe(true);
    const over = await parse(file("specimenId", MAX_SPECIMENS_ROWS + 1));
    expect(over).toMatchObject({ ok: false, refusal: "too_many_rows", detail: "20000" });
    expect(en.uploads.refusedTooManyRows(Number((over as { detail: string }).detail))).toContain("more than 20,000 rows");
  });

  it("reads a samples file past 20,000 rows, up to 100,000", async () => {
    const read = await parse(file("sampleId", MAX_SPECIMENS_ROWS + 1));
    expect(read.ok && read.upload.layout.kind).toBe("samples");
    expect(read.ok && read.upload.rows.length).toBe(MAX_SPECIMENS_ROWS + 1);
    const full = await parse(file("sampleId", MAX_SAMPLES_ROWS));
    expect(full.ok && full.upload.rows.length).toBe(MAX_SAMPLES_ROWS);
  });

  it("refuses a samples file of 100,001 rows with the samples sentence", async () => {
    const over = await parse(file("sampleId", MAX_SAMPLES_ROWS + 1));
    expect(over).toMatchObject({ ok: false, refusal: "too_many_rows", detail: "100000" });
    expect(en.uploads.refusedTooManyRows(Number((over as { detail: string }).detail))).toContain("more than 100,000 rows");
  });
});
