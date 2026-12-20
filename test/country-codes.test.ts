import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COUNTRIES, alpha2FromAlpha3, alpha3FromAlpha2, alpha3FromLegacy, alpha3FromLegacySql, legacyFromAlpha3, legacyFromAlpha3Sql } from "../src/country-codes.js";
import { createMemoryDb, rows } from "./helpers.js";

describe("the country table", () => {
  it("holds each country once, in three forms", () => {
    for (const key of ["alpha3", "alpha2", "legacy"] as const) expect(new Set(COUNTRIES.map((c) => c[key])).size).toBe(COUNTRIES.length);
    for (const c of COUNTRIES) {
      expect(c.alpha3).toMatch(/^[A-Z]{3}$/);
      expect(c.alpha2).toMatch(/^[A-Z]{2}$/);
    }
  });

  it("turns each form into the others, and leaves a code it does not hold alone", () => {
    expect(alpha2FromAlpha3("USA")).toBe("US");
    expect(alpha2FromAlpha3("MEX")).toBe("MX");
    expect(alpha2FromAlpha3("XXX")).toBe("XXX");
    expect(alpha3FromAlpha2("NZ")).toBe("NZL");
    expect(alpha3FromAlpha2("XX")).toBeUndefined();
    expect(alpha3FromLegacy("CA")).toBe("CAN");
    expect(alpha3FromLegacy("MX")).toBe("MEX");
    expect(alpha3FromLegacy("USA")).toBe("USA");
    expect(alpha3FromLegacy("Narnia")).toBe("Narnia");
    expect(legacyFromAlpha3("NZL")).toBe("NZ");
    expect(legacyFromAlpha3("MEX")).toBe("MX");
  });

  it("keeps old Beeline's USA as USA, though the downloads write US", () => {
    expect(legacyFromAlpha3("USA")).toBe("USA");
    expect(alpha2FromAlpha3("USA")).toBe("US");
  });

  it("makes SQL that agrees with the functions, NULL included", async () => {
    const { conn } = await createMemoryDb();
    const values = [...COUNTRIES.flatMap((c) => [c.alpha3, c.legacy]), "XXX", ""];
    for (const v of values) {
      const [[out]] = (await rows(conn, `SELECT ${legacyFromAlpha3Sql(`'${v}'`)}`)) as [[string]];
      expect(out).toBe(legacyFromAlpha3(v));
      const [[back]] = (await rows(conn, `SELECT ${alpha3FromLegacySql(`'${v}'`)}`)) as [[string]];
      expect(back).toBe(alpha3FromLegacy(v));
    }
    expect(await rows(conn, `SELECT ${legacyFromAlpha3Sql("CAST(NULL AS TEXT)")}`)).toEqual([[null]]);
    expect(await rows(conn, `SELECT ${alpha3FromLegacySql("CAST(NULL AS TEXT)")}`)).toEqual([[null]]);
  });

  it("agrees with the CASE in ingest/promote-legacy.sql, which cannot read the table", () => {
    const sql = readFileSync(join(import.meta.dirname, "..", "ingest", "promote-legacy.sql"), "utf8");
    const found = [...sql.matchAll(/CASE nullif\(s\.country, ''\)((?:\s+WHEN '[A-Z]+' THEN '[A-Z]+')+)/g)];
    expect(found).toHaveLength(1);
    const pairs = [...found[0]![1]!.matchAll(/WHEN '([A-Z]+)' THEN '([A-Z]+)'/g)].map(([, from, to]) => [from, to]);
    const wanted = COUNTRIES.filter((c) => c.legacy !== c.alpha3).map((c) => [c.legacy, c.alpha3]);
    expect(pairs.sort()).toEqual(wanted.sort());
  });
});
