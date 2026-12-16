import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import { loadDeterminerAliases, releasedDeterminerAliases, unaliasedDeterminerNames } from "../src/determiner-aliases.js";
import { checkExpertCoverage, rebuildExpertCoverage } from "../src/expert-coverage.js";
import { applyExpertMarks, decideExpert, expertFor, expertKey, linesCountingAsExpert } from "../src/expert-determiners.js";
import { nameDeterminations } from "../src/app/listings.js";
import { LINK_ADJUSTMENTS_SQL } from "../src/load-ecdysis.js";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";

/**
 * Whether a determination counts as an expert's (beeline-jwjf, Peter, 2026-12-15): staff marks cover a node and
 * everything filed under it, or every name. Everyone and every bee is invented.
 */

async function store() {
  const { instance, conn } = await createMemoryDb();
  const db = createKysely(instance);
  const id = async (sql: string) => ((await rows(conn, sql))[0]![0]) as number;
  const person = (name: string) => id(`INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`);
  const animal = (rank: string, name: string, parent: number | null) =>
    id(`INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('${rank}', '${name}', ${parent ?? "NULL"}) RETURNING entity_id`);
  const family = await animal("family", "Apidae", null);
  const tribe = await animal("tribe", "Bombini", family);
  const bombus = await animal("genus", "Bombus", tribe);
  const subgenus = await animal("subgenus", "Pyrobombus", bombus);
  const impatiens = await animal("species", "Bombus impatiens", subgenus);
  const bimaculatus = await animal("species", "Bombus bimaculatus", bombus);
  const apis = await animal("genus", "Apis", family);
  const mellifera = await animal("species", "Apis mellifera", apis);
  await person("Sam Collector");
  const sample = await insertCleanSample(conn);
  let n = 0;
  const specimen = () => id(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, ${++n}, 'OBA${n}') RETURNING entity_id`);
  /** Records a determination and returns its id; the columns not given are a volunteer's own entry. */
  const determine = async (specimenId: number, animalId: number, o: { by?: number | null; name?: string | null; expert?: boolean; channel?: string; at?: string } = {}) =>
    id(`INSERT INTO determination (specimen_id, animal_id, determiner_id, determiner_name, is_expert, channel, verbatim_identification, recorded_at)
        VALUES (${specimenId}, ${animalId}, ${o.by ?? "NULL"}, ${o.name == null ? "NULL" : `'${o.name}'`}, ${o.expert ?? false}, '${o.channel ?? "in_app"}', 'x',
                CAST('${o.at ?? "2026-01-01 00:00:00"}' AS TIMESTAMPTZ)) RETURNING entity_id`);
  const counts = async (determinationId: number) =>
    (await rows(conn, `SELECT counts_as_expert FROM determination_judged WHERE entity_id = ${determinationId}`))[0]![0] as boolean;
  const record = async (specimenId: number) => (await rows(conn, `SELECT entity_id FROM determination_of_record WHERE specimen_id = ${specimenId}`))[0]![0] as number;
  const mark = (personId: number, animalId: number | null, isExpert = true) =>
    applyExpertMarks(db, { personId, changes: [{ animalId, isExpert }], decidedBy: "staffer" });
  return { conn, db, id, person, animal, ids: { family, tribe, bombus, subgenus, impatiens, bimaculatus, apis, mellifera }, specimen, determine, counts, record, mark };
}

const stale = (conn: DuckDBConnection) => rows(conn, "SELECT person_id, animal_id, problem FROM expert_coverage_stale ORDER BY 1, 2");

describe("a mark for a node", () => {
  it("covers the node and everything filed under it, and nothing else", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    const s = await t.specimen();
    const inside = [t.ids.bombus, t.ids.impatiens, t.ids.bimaculatus];
    for (const a of inside) expect(await t.counts(await t.determine(s, a, { by: ed })), String(a)).toBe(true);
    for (const a of [t.ids.apis, t.ids.mellifera, t.ids.family]) expect(await t.counts(await t.determine(s, a, { by: ed })), String(a)).toBe(false);
    expect(await rows(t.conn, "SELECT count(*) FROM expert_coverage")).toEqual([[4n]]);
    expect(await stale(t.conn)).toEqual([]);
  });

  it("covers a determination made before the mark, and one the person made of a bee they collected", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    const s = await t.specimen();
    const earlier = await t.determine(s, t.ids.impatiens, { by: ed, at: "2020-01-01 00:00:00" });
    expect(await t.counts(earlier)).toBe(false);
    await t.mark(ed, t.ids.bombus);
    expect(await t.counts(earlier)).toBe(true);
    await t.conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) SELECT sample_id, ${ed}, 5 FROM specimen WHERE entity_id = ${s}`);
    expect(await t.counts(await t.determine(s, t.ids.bimaculatus, { by: ed }))).toBe(true);
  });

  it("is taken away by the latest mark for that node, leaving the person's other marks", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    await t.mark(ed, t.ids.apis);
    const s = await t.specimen();
    const d = await t.determine(s, t.ids.impatiens, { by: ed });
    expect(await t.counts(d)).toBe(true);
    await t.mark(ed, t.ids.bombus, false);
    expect(await t.counts(d)).toBe(false);
    expect(await t.counts(await t.determine(s, t.ids.mellifera, { by: ed }))).toBe(true);
    expect(await stale(t.conn)).toEqual([]);
  });

  it("follows the tree when a node is refiled, because the filing rebuilds the table", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    expect((await rows(t.conn, `SELECT animal_id FROM expert_coverage WHERE animal_id = ${t.ids.mellifera}`))).toEqual([]);
    // Apis mellifera is filed under Bombus now.
    await t.conn.run(`INSERT INTO animal_filing (animal_id, parent_id, source) VALUES (${t.ids.mellifera}, ${t.ids.bombus}, 'ecdysis')`);
    expect(await stale(t.conn)).toEqual([[ed, t.ids.mellifera, "missing"]]);
    await rebuildExpertCoverage(t.conn);
    expect(await stale(t.conn)).toEqual([]);
    const d = await t.determine(await t.specimen(), t.ids.mellifera, { by: ed });
    expect(await t.counts(d)).toBe(true);
  });

  it("is found out and repaired by the nightly check when a writer of the tree forgot", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    expect(await checkExpertCoverage(t.conn)).toBeNull();
    await t.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('species', 'Bombus vosnesenskii', ${t.ids.bombus})`);
    expect(await stale(t.conn)).toHaveLength(1);
    expect(await checkExpertCoverage(t.conn)).toMatch(/1 row\(s\) and has been rebuilt/);
    expect(await stale(t.conn)).toEqual([]);
    expect(await checkExpertCoverage(t.conn)).toBeNull();
  });
});

describe("a mark for every name", () => {
  it("covers every name, and has no rows in the table of covered nodes", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, null);
    const s = await t.specimen();
    expect(await t.counts(await t.determine(s, t.ids.mellifera, { by: ed }))).toBe(true);
    expect(await rows(t.conn, "SELECT count(*) FROM expert_coverage")).toEqual([[0n]]);
    expect(await expertFor(t.db, [[ed, t.ids.apis], [ed + 1000, t.ids.apis]])).toEqual(new Set([expertKey(ed, t.ids.apis)]));
  });

  it("is a pair of its own: a mark for a node and one for every name are separate, and each is taken away alone", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    await t.mark(ed, null);
    await t.mark(ed, null, false);
    const d = await t.determine(await t.specimen(), t.ids.mellifera, { by: ed });
    expect(await t.counts(d)).toBe(false);
    expect(await t.counts(await t.determine(await t.specimen(), t.ids.impatiens, { by: ed }))).toBe(true);
  });

  it("narrows to nodes in one transaction through one function, and writes nothing if any node is refused", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, null);
    const narrowed = await applyExpertMarks(t.db, {
      personId: ed,
      decidedBy: "staffer",
      changes: [{ animalId: null, isExpert: false }, { animalId: t.ids.bombus, isExpert: true }, { animalId: t.ids.apis, isExpert: true }],
    });
    expect(narrowed).toEqual({ ok: true, outcome: "saved", written: 3 });
    expect(await rows(t.conn, `SELECT animal_id FROM expert_determiner WHERE person_id = ${ed} ORDER BY animal_id`)).toEqual([[t.ids.bombus], [t.ids.apis]]);
    expect(await stale(t.conn)).toEqual([]);
    const refused = await applyExpertMarks(t.db, {
      personId: ed,
      decidedBy: "staffer",
      changes: [{ animalId: t.ids.bombus, isExpert: false }, { animalId: t.ids.subgenus, isExpert: true }],
    });
    expect(refused).toEqual({ ok: false, refusal: "taxon_rank", animalId: t.ids.subgenus, rank: "subgenus", name: "Pyrobombus" });
    expect(await rows(t.conn, `SELECT count(*) FROM expert_determiner WHERE person_id = ${ed}`)).toEqual([[2n]]);
  });

  it("is allowed only on a species or an anchor rank, and only on a node that exists", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    for (const [rank, node] of [["tribe", t.ids.tribe], ["subgenus", t.ids.subgenus]] as const) {
      expect(await decideExpert(t.db, { personId: ed, isExpert: true, decidedBy: "staffer", animalId: node })).toMatchObject({ ok: false, refusal: "taxon_rank", rank });
    }
    for (const node of [t.ids.impatiens, t.ids.bombus, t.ids.family]) {
      expect(await decideExpert(t.db, { personId: ed, isExpert: true, decidedBy: "staffer", animalId: node })).toMatchObject({ ok: true, outcome: "saved" });
    }
    expect(await decideExpert(t.db, { personId: ed, isExpert: true, decidedBy: "staffer", animalId: 999999 })).toEqual({ ok: false, refusal: "unknown_taxon", animalId: 999999 });
    expect(await decideExpert(t.db, { personId: 999999, isExpert: true, decidedBy: "staffer", animalId: t.ids.bombus })).toEqual({ ok: false, refusal: "unknown_person" });
  });
});

describe("a determination whose determiner is unknown or unlinked", () => {
  it("is what the source said where the determiner is unknown", async () => {
    const t = await store();
    const s = await t.specimen();
    expect(await t.counts(await t.determine(s, t.ids.bombus, { expert: true, channel: "legacy_import" }))).toBe(true);
    expect(await t.counts(await t.determine(s, t.ids.bombus, { expert: false }))).toBe(false);
  });

  /** A curated alias file with these lines, loaded into the store as the app does. */
  const aliases = async (t: Awaited<ReturnType<typeof store>>, lines: string[]) => {
    const dir = await mkdtemp(join(tmpdir(), "aliases-"));
    const path = join(dir, "determiner-aliases.csv");
    await writeFile(path, ["alias,person", ...lines].join("\n") + "\n");
    await loadDeterminerAliases(t.conn, path);
  };

  it("is a person's only by a name in the alias table, ignoring case and the space around it, and is judged by their marks", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    const s = await t.specimen();
    const d = await t.determine(s, t.ids.impatiens, { name: " ed EXPERT ", expert: true, channel: "ecdysis_import" });
    // Not in the table: a person with the same display name changes nothing, the source's word stands.
    await t.mark(ed, t.ids.apis);
    expect(await t.counts(d)).toBe(true);
    await aliases(t, ["Ed Expert,Ed Expert"]);
    expect(await t.counts(d)).toBe(false);
    await t.mark(ed, t.ids.bombus);
    expect(await t.counts(d)).toBe(true);
    await t.mark(ed, t.ids.bombus, false);
    expect(await t.counts(d)).toBe(false);
    expect(await t.counts(await t.determine(s, t.ids.impatiens, { name: "Ed Expert", expert: false }))).toBe(false);
    // A second person with the display name makes it ambiguous: the alias is released, once the table is loaded again.
    await t.person("Ed Expert");
    await aliases(t, ["Ed Expert,Ed Expert"]);
    expect(await rows(t.conn, "SELECT person_id, released FROM determiner_alias")).toEqual([[null, true]]);
    expect(await t.counts(d)).toBe(true);
  });

  it("keeps the person a name was bound to: a renamed person releases it, a later holder of the name never gets it, and the file rebinds", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    const d = await t.determine(await t.specimen(), t.ids.impatiens, { name: "Ed Expert", expert: true, channel: "ecdysis_import" });
    await t.mark(ed, t.ids.bombus);
    await aliases(t, ["Ed Expert,Ed Expert"]);
    expect(await t.counts(d)).toBe(true);
    // The person is renamed: the next load releases the alias, and the name is judged on the source's word.
    await t.conn.run(`UPDATE person SET display_name = 'Edward Expert' WHERE entity_id = ${ed}`);
    await aliases(t, ["Ed Expert,Ed Expert"]);
    expect(await rows(t.conn, "SELECT person_id, released FROM determiner_alias")).toEqual([[null, true]]);
    expect(await releasedDeterminerAliases(t.conn)).toEqual(["Ed Expert (written for Ed Expert)"]);
    // A second person takes the old name, and is marked: they are not given the earlier person's determinations.
    const other = await t.person("Ed Expert");
    await t.mark(other, t.ids.apis);
    await aliases(t, ["Ed Expert,Ed Expert"]);
    expect(await rows(t.conn, "SELECT person_id, released FROM determiner_alias")).toEqual([[null, true]]);
    expect(await t.counts(d)).toBe(true);
    // The curator rebinds by changing the person in the file.
    await aliases(t, ["Ed Expert,Edward Expert"]);
    expect(await rows(t.conn, "SELECT person_id = " + ed + ", released FROM determiner_alias")).toEqual([[true, false]]);
    expect(await t.counts(d)).toBe(true);
    await t.mark(ed, t.ids.bombus, false);
    expect(await t.counts(d)).toBe(false);
  });

  it("refuses a file that gives one alias to two people, keeps what the table had, and names the alias", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.person("Eddie Expert");
    await aliases(t, ["E. Expert,Ed Expert"]);
    await expect(aliases(t, ["E. Expert,Ed Expert", "e. expert ,Eddie Expert"])).rejects.toThrow(/"E\. Expert" is given to Ed Expert and Eddie Expert/);
    expect(await rows(t.conn, "SELECT person, person_id, released FROM determiner_alias")).toEqual([["Ed Expert", ed, false]]);
    // The same line twice is not a conflict, and an unambiguous change of person still rebinds.
    await aliases(t, ["E. Expert,Ed Expert", "E. Expert,Ed Expert"]);
    await aliases(t, ["E. Expert,Eddie Expert"]);
    expect(await rows(t.conn, "SELECT person, released FROM determiner_alias")).toEqual([["Eddie Expert", false]]);
  });

  it("is loaded level with its file, and a later check lists a name that belongs to one person and is not in it", async () => {
    const t = await store();
    await t.person("Ed Expert");
    await t.person("Una Unlisted");
    const s = await t.specimen();
    await t.determine(s, t.ids.impatiens, { name: "Ed Expert", expert: true, channel: "ecdysis_import" });
    await t.determine(s, t.ids.impatiens, { name: "una unlisted ", expert: true, channel: "ecdysis_import" });
    await t.determine(s, t.ids.impatiens, { name: "Nobody Known", expert: true, channel: "ecdysis_import" });
    await t.determine(s, t.ids.impatiens, { name: "Una Unlisted", expert: false });
    await aliases(t, ["Ed Expert,Ed Expert", "E. Expert,Ed Expert"]);
    expect(await rows(t.conn, "SELECT alias_key, person_id IS NOT NULL FROM determiner_alias ORDER BY 1")).toEqual([["e. expert", true], ["ed expert", true]]);
    expect(await unaliasedDeterminerNames(t.conn)).toEqual(["una unlisted"]);
    // The file loses a line: the table follows it.
    await aliases(t, ["Ed Expert,Ed Expert"]);
    expect(await rows(t.conn, "SELECT count(*) FROM determiner_alias")).toEqual([[1n]]);
  });

  it("finds an alias for the upload by the key DuckDB makes, for a name whose case folding differs from JavaScript's", async () => {
    const t = await store();
    const ipek = await t.person("Ipek Expert");
    await t.mark(ipek, null);
    await t.conn.run(`INSERT INTO determiner_alias (alias_key, alias, person, person_id) VALUES (lower(trim('  İpek E. ')), 'İpek E.', 'Ipek Expert', ${ipek})`);
    const line = { determinerId: null, determinerName: "  İpek E. ", animalId: t.ids.bombus };
    expect([...(await linesCountingAsExpert(t.db, [line]))]).toEqual([0]);
    // The same name the loaders read, so the judgement of a saved row agrees with the preview.
    const s = await t.specimen();
    const d = await t.determine(s, t.ids.bombus, { name: "  İpek E. ", expert: false, channel: "in_app" });
    expect(await t.counts(d)).toBe(true);
  });

  it("never edits a determination to do it", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    const d = await t.determine(await t.specimen(), t.ids.impatiens, { name: "Ed Expert", expert: true, channel: "ecdysis_import" });
    await t.mark(ed, t.ids.bombus);
    await loadDeterminerAliases(t.conn);
    expect(await rows(t.conn, `SELECT determiner_id, is_expert FROM determination WHERE entity_id = ${d}`)).toEqual([[null, true]]);
  });
});

describe("a nomenclatural adjustment", () => {
  /** Records the identification behind a determination, then links the adjustments as the Ecdysis loader does. */
  const adjust = async (t: Awaited<ReturnType<typeof store>>, determinationId: number, occurrence: string | null, adjustment: boolean) => {
    await t.conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id, nomenclatural_adjustment) VALUES ('${occurrence ?? "none"}-${determinationId}', ${determinationId}, ${occurrence === null ? "NULL" : `'${occurrence}'`}, ${adjustment})`,
    );
    await t.conn.run(LINK_ADJUSTMENTS_SQL);
  };

  it("counts exactly when the identification it renames counted, and follows it when a mark changes", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    const s = await t.specimen();
    const first = await t.determine(s, t.ids.impatiens, { by: ed, expert: true, channel: "ecdysis_import", at: "2026-01-01 00:00:00" });
    const renamed = await t.determine(s, t.ids.bimaculatus, { expert: true, channel: "ecdysis_import", at: "2026-02-01 00:00:00" });
    await adjust(t, first, "occ-1", false);
    await adjust(t, renamed, "occ-1", true);
    expect(await t.counts(first)).toBe(false);
    expect(await t.counts(renamed)).toBe(false);
    await t.mark(ed, t.ids.bombus);
    expect(await t.counts(first)).toBe(true);
    expect(await t.counts(renamed)).toBe(true);
  });

  it("does not count where it renames an unmarked person's identification, though the source said expert, and a second adjustment follows the same one", async () => {
    const t = await store();
    const vol = await t.person("Vol Unteer");
    const s = await t.specimen();
    const first = await t.determine(s, t.ids.impatiens, { by: vol, expert: true, channel: "ecdysis_import", at: "2026-01-01 00:00:00" });
    const one = await t.determine(s, t.ids.bimaculatus, { expert: true, channel: "ecdysis_import", at: "2026-02-01 00:00:00" });
    const two = await t.determine(s, t.ids.bombus, { expert: true, channel: "ecdysis_import", at: "2026-03-01 00:00:00" });
    await adjust(t, first, "occ-2", false);
    await adjust(t, one, "occ-2", true);
    await adjust(t, two, "occ-2", true);
    expect([await t.counts(first), await t.counts(one), await t.counts(two)]).toEqual([false, false, false]);
  });

  it("takes the judgement of the several identifications it is linked to when they agree, and its own source's word when they do not", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    const vol = await t.person("Vol Unteer");
    await t.mark(ed, t.ids.bombus);
    const s = await t.specimen();
    const byEd = await t.determine(s, t.ids.impatiens, { by: ed, expert: true, channel: "ecdysis_import", at: "2026-01-01 00:00:00" });
    const byEd2 = await t.determine(s, t.ids.bimaculatus, { by: ed, expert: true, channel: "ecdysis_import", at: "2026-01-02 00:00:00" });
    const byVol = await t.determine(s, t.ids.impatiens, { by: vol, expert: true, channel: "ecdysis_import", at: "2026-01-03 00:00:00" });
    const link = (adjustment: number, ...renames: number[]) =>
      Promise.all(
        renames.map((r, i) =>
          t.conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, nomenclatural_adjustment, renames_determination_id) VALUES ('adj-${adjustment}-${i}', ${adjustment}, true, ${r})`),
        ),
      );
    // Both predecessors count: the adjustment counts, even where its own source said no.
    const agrees = await t.determine(s, t.ids.bombus, { expert: false, channel: "ecdysis_import", at: "2026-02-01 00:00:00" });
    await link(agrees, byEd, byEd2);
    // One counts and one does not: not the smaller id's judgement, but the adjustment's own source's word, either way.
    const splitYes = await t.determine(s, t.ids.bombus, { expert: true, channel: "ecdysis_import", at: "2026-02-02 00:00:00" });
    await link(splitYes, byEd, byVol);
    const splitNo = await t.determine(s, t.ids.bombus, { expert: false, channel: "ecdysis_import", at: "2026-02-03 00:00:00" });
    await link(splitNo, byVol, byEd);
    expect([await t.counts(agrees), await t.counts(splitYes), await t.counts(splitNo)]).toEqual([true, true, false]);
  });

  it("is judged on what the source said where nothing earlier is in Beeline", async () => {
    const t = await store();
    const s = await t.specimen();
    const only = await t.determine(s, t.ids.bimaculatus, { expert: true, channel: "ecdysis_import" });
    await adjust(t, only, "occ-3", true);
    expect(await t.counts(only)).toBe(true);
  });
});

describe("the link from an adjustment to the identification it renames", () => {
  const adjust = async (t: Awaited<ReturnType<typeof store>>, determinationId: number, occurrence: string | null, adjustment: boolean) => {
    await t.conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id, nomenclatural_adjustment) VALUES ('${occurrence ?? "none"}-${determinationId}', ${determinationId}, ${occurrence === null ? "NULL" : `'${occurrence}'`}, ${adjustment})`,
    );
    await t.conn.run(LINK_ADJUSTMENTS_SQL);
  };
  const links = (t: Awaited<ReturnType<typeof store>>) => rows(t.conn, "SELECT determination_id, renames_determination_id FROM ecdysis_identification WHERE renames_determination_id IS NOT NULL ORDER BY 1");

  it("goes to the nearest earlier identification of the same occurrence that is not an adjustment", async () => {
    const t = await store();
    const s = await t.specimen();
    const a = await t.determine(s, t.ids.impatiens, { expert: true, channel: "ecdysis_import", at: "2026-01-01 00:00:00" });
    const b = await t.determine(s, t.ids.bimaculatus, { expert: true, channel: "ecdysis_import", at: "2026-02-01 00:00:00" });
    const adj = await t.determine(s, t.ids.bombus, { expert: true, channel: "ecdysis_import", at: "2026-03-01 00:00:00" });
    await adjust(t, a, "occ-1", false);
    await adjust(t, b, "occ-1", false);
    await adjust(t, adj, "occ-1", true);
    expect(await links(t)).toEqual([[adj, b]]);
  });

  it("is worked out again at each load, so an identification that arrives later and sits nearer corrects an earlier link", async () => {
    const t = await store();
    const s = await t.specimen();
    const a = await t.determine(s, t.ids.impatiens, { expert: true, channel: "ecdysis_import", at: "2026-01-01 00:00:00" });
    const adj = await t.determine(s, t.ids.bombus, { expert: true, channel: "ecdysis_import", at: "2026-03-01 00:00:00" });
    await adjust(t, a, "occ-1", false);
    await adjust(t, adj, "occ-1", true);
    expect(await links(t)).toEqual([[adj, a]]);
    const b = await t.determine(s, t.ids.bimaculatus, { expert: true, channel: "ecdysis_import", at: "2026-02-01 00:00:00" });
    await adjust(t, b, "occ-1", false);
    expect(await links(t)).toEqual([[adj, b]]);
  });

  it("is not made to an identification on another channel, of another occurrence, or with no occurrence id on either side", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    const s = await t.specimen();
    // Marked Ed's names on other channels and occurrences: an adjustment must not take their standing.
    const other = await t.determine(s, t.ids.impatiens, { by: ed, channel: "legacy_import", at: "2026-01-01 00:00:00" });
    const elsewhere = await t.determine(s, t.ids.impatiens, { by: ed, expert: true, channel: "ecdysis_import", at: "2026-01-02 00:00:00" });
    const unnumbered = await t.determine(s, t.ids.impatiens, { by: ed, expert: true, channel: "ecdysis_import", at: "2026-01-03 00:00:00" });
    const adj = await t.determine(s, t.ids.bombus, { expert: false, channel: "ecdysis_import", at: "2026-02-01 00:00:00" });
    const adjUnnumbered = await t.determine(s, t.ids.bombus, { expert: false, channel: "ecdysis_import", at: "2026-02-02 00:00:00" });
    await adjust(t, other, "occ-9", false);
    await adjust(t, elsewhere, "occ-8", false);
    await adjust(t, unnumbered, null, false);
    await adjust(t, adj, "occ-9", true);
    await adjust(t, adjUnnumbered, null, true);
    expect(await links(t)).toEqual([]);
    // With no link an adjustment is judged on what the source said (here, volunteer's), not as Ed.
    expect(await t.counts(adj)).toBe(false);
    expect(await t.counts(adjUnnumbered)).toBe(false);
  });
});

describe("the determination of record", () => {
  it("is one that counts as an expert's, ahead of a later volunteer's", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    const s = await t.specimen();
    const expert = await t.determine(s, t.ids.impatiens, { by: ed, at: "2026-01-01 00:00:00" });
    await t.determine(s, t.ids.bimaculatus, { at: "2026-06-01 00:00:00" });
    expect(await t.record(s)).toBe(expert);
  });

  it("stays Ecdysis's current identification whoever made it, even when its determiner is not marked", async () => {
    const t = await store();
    const vol = await t.person("Vol Unteer");
    const s = await t.specimen();
    await t.determine(s, t.ids.impatiens, { by: vol, expert: true, channel: "ecdysis_import", at: "2026-01-01 00:00:00" });
    const current = await t.determine(s, t.ids.bimaculatus, { by: vol, expert: true, channel: "ecdysis_import", at: "2026-02-01 00:00:00" });
    await t.determine(s, t.ids.bombus, { expert: false, channel: "legacy_import", at: "2026-03-01 00:00:00" });
    expect(await t.record(s)).toBe(current);
    expect(await t.counts(current)).toBe(false);
  });

  it("prefers the name the source called expert to one it called volunteer's when both were recorded together", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    const s = await t.specimen();
    // The old Beeline's expert-field name and volunteer-field name, both by a marked person, recorded at the same moment,
    // with the volunteer field's row made later (the higher id).
    const expertField = await t.determine(s, t.ids.bimaculatus, { by: ed, expert: true, channel: "legacy_import", at: "2026-01-01 00:00:00" });
    const volunteerField = await t.determine(s, t.ids.impatiens, { by: ed, expert: false, channel: "legacy_import", at: "2026-01-01 00:00:00" });
    expect(volunteerField).toBeGreaterThan(expertField);
    expect(await t.counts(volunteerField)).toBe(true);
    expect(await t.record(s)).toBe(expertField);
    // With no mark for Bombus neither counts, and the expert-field name still ranks first, by what the source said.
    await t.mark(ed, t.ids.bombus, false);
    expect(await t.record(s)).toBe(expertField);
  });

  it("puts the old Beeline's volunteer-field name last even when it was recorded later, and a later name that counts first otherwise", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    // The volunteer field's row recorded after the expert field's only because of the import order.
    const s = await t.specimen();
    const expertField = await t.determine(s, t.ids.bimaculatus, { by: ed, expert: true, channel: "legacy_import", at: "2026-01-01 00:00:00" });
    await t.determine(s, t.ids.impatiens, { by: ed, expert: false, channel: "legacy_import", at: "2026-01-01 00:00:05" });
    expect(await t.record(s)).toBe(expertField);
    // The story of expert identifications (and so Your bees) and the listings' expert name agree with the record.
    expect(await rows(t.conn, `SELECT animal_id FROM expert_identification WHERE specimen_id = ${s} AND is_latest`)).toEqual([[t.ids.bimaculatus]]);
    expect((await nameDeterminations(t.db, [s])).get(s)?.expert?.scientific_name).toBe("Bombus bimaculatus");
    // An older expert sheet row, then a later in-app row by a marked person: the later one is the record, and is the latest
    // expert identification too.
    const s2 = await t.specimen();
    await t.determine(s2, t.ids.bimaculatus, { by: ed, expert: true, channel: "worksheet_import", at: "2026-01-01 00:00:00" });
    const later = await t.determine(s2, t.ids.impatiens, { by: ed, expert: false, channel: "in_app", at: "2026-02-01 00:00:00" });
    expect(await t.record(s2)).toBe(later);
    expect(await rows(t.conn, `SELECT animal_id FROM expert_identification WHERE specimen_id = ${s2} AND is_latest`)).toEqual([[t.ids.impatiens]]);
  });

  it("does not demote a later old-Beeline volunteer name where no expert-field name stands beside it", async () => {
    const t = await store();
    const ed = await t.person("Ed Expert");
    await t.mark(ed, t.ids.bombus);
    const s = await t.specimen();
    // The nightly import of old-Beeline volunteer determinations records a volunteer's newer name, which beats their older in-app one.
    await t.determine(s, t.ids.impatiens, { by: ed, channel: "in_app", at: "2026-01-01 00:00:00" });
    const later = await t.determine(s, t.ids.bimaculatus, { by: ed, expert: false, channel: "legacy_import", at: "2026-02-01 00:00:00" });
    expect(await t.record(s)).toBe(later);
    expect(await rows(t.conn, `SELECT animal_id FROM expert_identification WHERE specimen_id = ${s} AND is_latest`)).toEqual([[t.ids.bimaculatus]]);
  });

  it("is a volunteer's own name, newest first, where nothing counts as an expert's", async () => {
    const t = await store();
    const s = await t.specimen();
    await t.determine(s, t.ids.impatiens, { at: "2026-01-01 00:00:00" });
    const later = await t.determine(s, t.ids.bimaculatus, { at: "2026-02-01 00:00:00" });
    expect(await t.record(s)).toBe(later);
  });
});

describe("no view has a column named is_expert", () => {
  it("in the store", async () => {
    const { conn } = await createMemoryDb();
    expect(
      await rows(conn, `SELECT view_name FROM duckdb_views() WHERE NOT internal AND schema_name = 'main' AND regexp_matches(sql, 'AS is_expert|, is_expert,') ORDER BY 1`),
    ).toEqual([]);
    expect(await rows(conn, `SELECT table_name FROM duckdb_columns() WHERE column_name = 'is_expert' AND table_name IN (SELECT view_name FROM duckdb_views())`)).toEqual([]);
  });
});

/**
 * determination.is_expert says what the source or channel said. Only the loaders' own checks and the comparison with the
 * old Beeline's export read it; every other reader chooses between counts_as_expert and source_said_expert
 * (determination_judged and determination_by_source, schema/109), like the reads of animal.parent_id (test/animal-tree.test.ts).
 */
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ALLOWED: { file: string; why: string }[] = [
  { file: "schema/040_determinations.sql", why: "the column, and determination_merged's copy of it" },
  { file: "schema/109_expert_marks.sql", why: "the two views that rename it, and the mark table's own column of that name" },
  { file: "src/expert-determiners.ts", why: "the mark table's own is_expert column, which is not the determination's" },
  { file: "src/model.ts", why: "the types of the two tables" },
  { file: "ingest/promote-determinations.sql", why: "writes determinations" },
  { file: "src/load-ecdysis.ts", why: "writes Ecdysis determinations" },
  { file: "src/load-determination-sheet.ts", why: "writes an expert's sheet" },
  { file: "src/load-worksheets.ts", why: "writes volunteer worksheets and checks what it recorded before" },
  { file: "src/legacy-volunteer-import.ts", why: "writes and checks the old Beeline's volunteer field" },
  { file: "src/repair-legacy-skipped.ts", why: "repairs what the old Beeline's import skipped" },
  { file: "src/commit-determinations.ts", why: "writes a volunteer's in-app determination" },
  { file: "src/app/upload-determinations.ts", why: "writes a staff upload's determination" },
  { file: "src/legacy-export.ts", why: "mirrors the old Beeline's export, which has its own expert and volunteer fields" },
  { file: "src/compare-legacy-export.ts", why: "compares Beeline with that export" },
];

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if (/\.(ts|tsx|sql|mjs|js)$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe("determination.is_expert is read only where the source's word is meant", () => {
  it("outside the files that write determinations or mirror the old Beeline's export, nothing names it", async () => {
    const offenders: string[] = [];
    for (const dir of ["src", "schema", "ingest", "bench"]) {
      for (const path of await walk(join(ROOT, dir))) {
        const file = relative(ROOT, path);
        if (ALLOWED.some((a) => a.file === file)) continue;
        (await readFile(path, "utf8")).split("\n").forEach((line, i) => {
          if (/\bis_expert\b/.test(line)) offenders.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
      }
    }
    expect(offenders).toEqual([]);
  });
});
