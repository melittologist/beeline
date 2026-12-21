import { beforeAll, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { readFile } from "node:fs/promises";
import { createMemoryDb, rows } from "./helpers.js";
import { CORPUS, OTHER_FIELDS, SYNTHETIC_QUALIFIERS, SYNTHETIC_TYPOS } from "./fixtures/legacy-name-corpus.js";
import { readScientificName } from "../src/scientific-name.js";

/**
 * The reader for uploaded files (src/scientific-name.ts) against the legacy parser (ingest/parse-names.sql), over the strings
 * test/legacy-name-parse.test.ts uses. Where both read a name they must agree on genus, subgenus and epithet; the differences
 * are listed here, each with its reason, so a new one fails the test.
 */

let conn: DuckDBConnection;
beforeAll(async () => {
  ({ conn } = await createMemoryDb());
  await conn.run(`CREATE TABLE legacy_promotable (
    _id TEXT, "order" TEXT, family TEXT, genus TEXT, subgenus TEXT,
    specificEpithet TEXT, scientificName TEXT, taxonRank TEXT,
    recordedBy TEXT, month TEXT, url TEXT,
    identifiedBy TEXT, verbatimEventDate TEXT,
    familyVolDet TEXT, genusVolDet TEXT, speciesVolDet TEXT)`);
  await conn.run(`CREATE VIEW legacy_promotion_finding AS SELECT '' AS _id, '' AS rule WHERE false`);
  for (const [i, r] of [...CORPUS, ...SYNTHETIC_QUALIFIERS, ...SYNTHETIC_TYPOS, ...OTHER_FIELDS].entries()) {
    await conn.run(
      `INSERT INTO legacy_promotable (_id, "order", family, genus, subgenus, specificEpithet, scientificName, taxonRank, recordedBy, month, url, identifiedBy, verbatimEventDate)
       VALUES ($1, '', '', $2, $3, $4, $5, $6, $7, $8, $9, 'Lincoln Best', '')`,
      [String(i), r.genus ?? "", r.subgenus ?? "", r.epithet ?? "", r.sci, r.rank ?? "", "Ada Collector", "7", ""] as never,
    );
  }
  await conn.run((await readFile("ingest/parse-names.sql", "utf8")).replaceAll("{{TAXON_ALIASES}}", "test/fixtures/no-taxon-aliases.csv"));
});

/** Names the two readers read differently, and why. */
const KNOWN_DIFFERENCES: Record<string, string> = {
  "Lasioglossum  sp.1": "legacy reads the genus of a numbered morphospecies; the new reader holds it, since the tree has no node for it (beeline-8g7)",
  "Melissodes sp.1": "same: a morphospecies is held by the new reader",
  "Stelis sp.7": "same: a morphospecies is held by the new reader",
  "Bombus cf. occidentalis Greene, 1858":
    "legacy declines a qualified name with authorship and files it at the genus; the new reader drops the authorship from the parts (it stays in verbatim) and reads cf. occidentalis",
  "Osmia tenax": "legacy takes the subgenus from the epithet column's '(Dialictus)'; the new reader sees only the name 'Osmia tenax'",
};

describe("the uploaded-file reader against the legacy parser", () => {
  test("agree on genus, subgenus, epithet and rank wherever both read a name", async () => {
    const legacy = await rows(conn, "SELECT sci, base_genus, sub, epithet, qualifier, trinomial FROM legacy_det_taxa");
    expect(legacy.length).toBeGreaterThan(10);
    const disagreements: string[] = [];
    let compared = 0;
    for (const [sci, genus, sub, epithet, qualifier, trinomial] of legacy as Array<[string, string | null, string | null, string | null, string | null, string | null]>) {
      if (genus === null) continue; // legacy does not read it
      if (qualifier !== null) continue; // legacy leaves the epithet of a qualified name to qualified_epithet: checked below
      const r = readScientificName(sci);
      if (r.kind !== "name") {
        disagreements.push(sci);
        continue;
      }
      const p = r.parts;
      // legacy base_genus for a name with a subgenus in the genus column is the genus alone
      // legacy has no rank column: a trinomial is a subspecies, an epithet a species, a bare subgenus a subgenus
      const rank = trinomial !== null ? "subspecies" : epithet !== null ? "species" : sub !== null ? "subgenus" : "genus";
      const same = p.genus === genus && (p.subgenus ?? null) === (sub ?? null) && (p.epithet ?? null) === (epithet ?? null) && p.rank === rank;
      compared++;
      if (!same) disagreements.push(sci);
    }
    expect(compared).toBeGreaterThan(10);
    expect(disagreements.sort()).toEqual(Object.keys(KNOWN_DIFFERENCES).sort());
  });

  test("where legacy reads no name, the new reader holds it or reads only what the text says", async () => {
    // 'Not a bee' is no name to legacy and a held non-bee word to the new reader; the typo 'vosneSenskii' is folded to vosnesenskii.
    const hold = readScientificName("Not a bee");
    expect(hold.kind === "hold" && hold.code).toBe("not_a_bee");
    const typo = readScientificName("Bombus vosneSenskii");
    expect(typo.kind === "name" && typo.parts.epithet).toBe("vosnesenskii");
  });

  test("the qualified names carry the qualifier on the species, as legacy does", async () => {
    const legacy = await rows(conn, "SELECT sci, qualifier, qualified_epithet FROM legacy_det_taxa WHERE qualifier IS NOT NULL ORDER BY sci");
    expect(legacy.length).toBeGreaterThan(0);
    for (const [sci, qualifier, epithet] of legacy as Array<[string, string, string]>) {
      const r = readScientificName(sci);
      expect(r.kind).toBe("name");
      if (r.kind !== "name") continue;
      expect(r.parts.qualifier).toBe(qualifier.endsWith(".") ? qualifier : `${qualifier}.`);
      expect(r.parts.epithet).toBe(epithet);
    }
  });

  test("the five trinomials are subspecies, as legacy reads them", async () => {
    for (const sci of ["Colletes consors pascoensis", "Bembix americana comata", "Eucera frater frater", "Osmia montana montana", "Bembix americana spinolae"]) {
      const r = readScientificName(sci);
      expect(r.kind === "name" && r.parts.rank).toBe("subspecies");
    }
  });
});
