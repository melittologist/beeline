import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { en } from "../src/app/messages/en.js";
import { determinationPlan, recordDeterminations } from "../src/app/upload-determinations.js";
import { planUpload } from "../src/app/upload-plan.js";
import { decideExpert, expertsAmong, expertStanding } from "../src/expert-determiners.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { CURRENT_SEASON, createMemoryDb, insertCleanSample, rows } from "./helpers.js";
import { UPLOAD_TODAY, edited, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * Who is an expert determiner (beeline-kgyd.16, Peter, 2026-12-14): only the latest mark staff made decides; a person
 * with no mark is not one, whatever determinations they have. Everyone is invented.
 */

const ORIGIN = "http://localhost:3054";
const p = en.people;

/** A person, and with `history` a specimen in the settled sample holding an expert determination of theirs. */
async function person(f: UploadFixture, name: string, history = false): Promise<number> {
  const [given, family] = name.split(" ");
  const [[id]] = (await rows(f.conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`)) as [[number]];
  if (history) {
    const [[spare]] = (await rows(f.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${f.ids.sampleB}, 9, 'OBA10099') RETURNING entity_id`)) as [[number]];
    await f.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id, determiner_name, verbatim_identification, determined_on)
       SELECT ${spare}, entity_id, true, 'ecdysis_import', ${id}, '${name}', 'Bombus vosnesenskii', DATE '2024-05-03' FROM animal WHERE scientific_name = 'Bombus vosnesenskii'`,
    );
  }
  return id;
}

const isExpert = async (f: UploadFixture, id: number) => (await expertsAmong(f.db, [id])).has(id);
const marks = (f: UploadFixture) => rows(f.conn, `SELECT person_id, is_expert, decided_by, reason FROM person_expert_event ORDER BY entity_id`);

describe("the rule: only the latest staff mark decides", () => {
  it("makes nobody an expert without a mark, even with expert determinations", async () => {
    const f = await uploadFixture();
    const old = await person(f, "Ed Expert", true);
    const plain = await person(f, "Pat Plain");
    expect(await isExpert(f, old)).toBe(false);
    expect(await isExpert(f, plain)).toBe(false);
    expect((await expertStanding(f.db, old)).live).toEqual([]);
    expect((await expertStanding(f.db, old)).isExpert).toBe(false);
  });

  it("makes a person marked true an expert, with or without a history, and one marked false not one", async () => {
    const f = await uploadFixture();
    const newcomer = await person(f, "Nia Newcomer");
    const old = await person(f, "Ed Expert", true);
    expect(await decideExpert(f.db, { personId: newcomer, isExpert: true, decidedBy: "staffer", reason: "Joel's word" })).toEqual({ ok: true, outcome: "saved", was: false });
    expect(await decideExpert(f.db, { personId: old, isExpert: true, decidedBy: "staffer" })).toEqual({ ok: true, outcome: "saved", was: false });
    expect(await decideExpert(f.db, { personId: old, isExpert: false, decidedBy: "staffer" })).toEqual({ ok: true, outcome: "saved", was: true });
    expect(await isExpert(f, newcomer)).toBe(true);
    expect(await isExpert(f, old)).toBe(false);
    expect(await marks(f)).toEqual([[newcomer, true, "staffer", "Joel's word"], [old, true, "staffer", null], [old, false, "staffer", null]]);
    const standing = await expertStanding(f.db, newcomer);
    expect([standing.isExpert, standing.live.map((x) => [x.animalId, x.decidedBy])]).toEqual([true, [[null, "staffer"]]]);
  });

  it("lets the latest mark win in both directions, keeps every mark, and records nothing for a repeat", async () => {
    const f = await uploadFixture();
    const id = await person(f, "Nia Newcomer");
    // No marks: saying "not an expert" repeats what is so and records nothing; saying "expert" always records.
    expect(await decideExpert(f.db, { personId: id, isExpert: false, decidedBy: "staffer" })).toEqual({ ok: true, outcome: "unchanged", was: false });
    expect(await marks(f)).toEqual([]);
    await decideExpert(f.db, { personId: id, isExpert: true, decidedBy: "staffer" });
    expect(await decideExpert(f.db, { personId: id, isExpert: true, decidedBy: "staffer" })).toEqual({ ok: true, outcome: "unchanged", was: true });
    await decideExpert(f.db, { personId: id, isExpert: false, decidedBy: "staffer" });
    expect(await isExpert(f, id)).toBe(false);
    expect(await decideExpert(f.db, { personId: id, isExpert: false, decidedBy: "staffer" })).toEqual({ ok: true, outcome: "unchanged", was: false });
    await decideExpert(f.db, { personId: id, isExpert: true, decidedBy: "staffer" });
    expect(await isExpert(f, id)).toBe(true);
    expect((await marks(f)).map((r) => r[1])).toEqual([true, false, true]);
    expect((await expertStanding(f.db, id)).marks.map((x) => x.isExpert)).toEqual([true, false, true]);
    expect(await decideExpert(f.db, { personId: 999999, isExpert: true, decidedBy: "staffer" })).toEqual({ ok: false, refusal: "unknown_person" });
  });
});

describe("a staff upload", () => {
  const IN = (month: string) => `${CURRENT_SEASON}-${month}`;
  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  it("records a determination by a marked person as expert, and by an unmarked one with expert determinations as not", async () => {
    const f = await uploadFixture();
    await person(f, "Nia Newcomer");
    await person(f, "Ed Expert", true);
    const nia = (await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Nia Newcomer'`))[0]![0] as number;
    const ed = (await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Ed Expert'`))[0]![0] as number;
    await decideExpert(f.db, { personId: nia, isExpert: true, decidedBy: "staffer" });
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Nia Newcomer", dateIdentified: IN("08") } },
      { id: f.ids.a3, set: { scientificName: "Bombus", identifiedBy: "Ed Expert", dateIdentified: IN("08") } },
    ]);
    const body = new FormData();
    body.set("file", new File([bytes as BlobPart], "determinations.xlsx", { type: XLSX }));
    const res = await f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN }, body });
    expect(res.status).toBe(303);
    const href = res.headers.get("location")!;
    const html = await (await f.app.request(href)).text();
    expect(html).toContain(en.uploads.page.determinationsBy(1, "Nia Newcomer", true));
    expect(html).toContain(en.uploads.page.determinationsBy(1, "Ed Expert", false));
    const apply = new FormData();
    apply.set("digest", /name="digest" value="([0-9a-f]+)"/.exec(html)![1]!);
    expect((await f.app.request(`${href}/apply-determinations`, { method: "POST", headers: { origin: ORIGIN }, body: apply })).status).toBe(303);
    expect(await rows(f.conn, `SELECT determiner_name, is_expert FROM determination WHERE channel = 'worksheet_import' ORDER BY entity_id`)).toEqual([
      ["Nia Newcomer", true],
      ["Ed Expert", false],
    ]);
  });

  async function upload(f: UploadFixture, bytes: Uint8Array) {
    const body = new FormData();
    body.set("file", new File([bytes as BlobPart], "determinations.xlsx", { type: XLSX }));
    const res = await f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN }, body });
    expect(res.status).toBe(303);
    const href = res.headers.get("location")!;
    const html = await (await f.app.request(href)).text();
    return { href, html, digest: /name="digest" value="([0-9a-f]+)"/.exec(html)?.[1] ?? null };
  }
  const recordVia = (f: UploadFixture, href: string, digest: string) => {
    const apply = new FormData();
    apply.set("digest", digest);
    return f.app.request(`${href}/apply-determinations`, { method: "POST", headers: { origin: ORIGIN }, body: apply });
  };
  const written = (f: UploadFixture) => rows(f.conn, `SELECT determiner_name, is_expert FROM determination WHERE channel = 'worksheet_import' ORDER BY entity_id`);

  it("records a person with expert determinations but no mark as not expert", async () => {
    const f = await uploadFixture();
    await person(f, "Ed Expert", true);
    const { href, html, digest } = await upload(f, edited(await f.file(), [{ id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Ed Expert", dateIdentified: IN("08") } }]));
    expect(html).toContain(en.uploads.page.determinationsBy(1, "Ed Expert", false));
    expect((await recordVia(f, href, digest!)).status).toBe(303);
    expect(await written(f)).toEqual([["Ed Expert", false]]);
  });

  it("does not record a row again once the person is marked, because it matches their earlier non-expert determination", async () => {
    const f = await uploadFixture();
    const nia = await person(f, "Nia Newcomer");
    // a1's determination of record is an expert's, so the non-expert row never becomes the record and the file keeps differing from it.
    const bytes = edited(await f.file(), [{ id: f.ids.a1, set: { sex: "male", identifiedBy: "Nia Newcomer", dateIdentified: IN("08") } }]);
    const first = await upload(f, bytes);
    expect(first.digest).not.toBeNull();
    expect((await recordVia(f, first.href, first.digest!)).status).toBe(303);
    expect(await written(f)).toEqual([["Nia Newcomer", false]]);
    await decideExpert(f.db, { personId: nia, isExpert: true, decidedBy: "staffer" });
    const again = await upload(f, bytes);
    expect(again.digest).toBeNull();
    expect(await written(f)).toEqual([["Nia Newcomer", false]]);
  });

  it("records nothing when the person's mark changed after the plan was worked out", async () => {
    const f = await uploadFixture();
    const nia = await person(f, "Nia Newcomer");
    await decideExpert(f.db, { personId: nia, isExpert: true, decidedBy: "staffer" });
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Nia Newcomer", dateIdentified: IN("08") } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines.map((l) => l.isExpert)).toEqual([true]);
    await decideExpert(f.db, { personId: nia, isExpert: false, decidedBy: "staffer" });
    const rec = { uploadId: 1, fileName: "x.xlsx", uploadedAt: new Date(), sheet: "specimens", now: new Date() };
    expect(await f.db.transaction().execute((trx) => recordDeterminations(trx, plan.lines, rec))).toBe(false);
    expect(await written(f)).toEqual([]);
  });

  it("shows the preview again, and records nothing, when a mark changes between the preview and Record", async () => {
    const f = await uploadFixture();
    const nia = await person(f, "Nia Newcomer");
    await decideExpert(f.db, { personId: nia, isExpert: true, decidedBy: "staffer" });
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Nia Newcomer", dateIdentified: IN("08") } }]);
    const { href, digest, html } = await upload(f, bytes);
    expect(html).toContain(en.uploads.page.determinationsBy(1, "Nia Newcomer", true));
    await decideExpert(f.db, { personId: nia, isExpert: false, decidedBy: "staffer" });
    const res = await recordVia(f, href, digest!);
    expect(res.status).toBe(200);
    const again = await res.text();
    expect(again).toContain(en.uploads.page.determinationsBy(1, "Nia Newcomer", false));
    expect(/name="digest" value="([0-9a-f]+)"/.exec(again)![1]).not.toBe(digest);
    expect(await written(f)).toEqual([]);
  });
});

describe("the Expert determiner card on a person's page", () => {
  const post = (f: UploadFixture, who: "staffer" | "volunteer", path: string, body: Record<string, string>, extra: Record<string, string> = {}) =>
    f.appAs(who).request(path, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...extra },
      body: new URLSearchParams(body),
    });

  it("offers both adds in one form, so the reason typed goes with either, and keeps it for every name", async () => {
    const f = await uploadFixture();
    const nia = await person(f, "Nia Newcomer");
    const html = await (await f.app.request(`/people/${nia}`)).text();
    const form = /<form[^>]*id="expert-add"[\s\S]*?<\/form>/.exec(html)![0];
    expect(form).toContain('name="scope" value="taxon"');
    expect(form).toContain('name="scope" value="all"');
    expect(form).toContain('name="reason"');
    expect(html).not.toContain('id="expert-add-all"');
    await post(f, "staffer", `/people/${nia}/expert`, { expert: "yes", scope: "all", reason: "Trained at the lab" });
    expect(await rows(f.conn, `SELECT reason FROM person_expert_event WHERE person_id = ${nia}`)).toEqual([["Trained at the lab"]]);
  });

  it("lists the live marks, adds one for a taxon or every name, and removes one", async () => {
    const f = await uploadFixture();
    const old = await person(f, "Ed Expert", true);
    const newcomer = await person(f, "Nia Newcomer");
    const at = (id: number) => `/people/${id}`;
    expect(await (await f.app.request(at(old))).text()).toContain(p.expertNone);

    const saved = await post(f, "staffer", `${at(newcomer)}/expert`, { expert: "yes", scope: "taxon", taxon: "Bombus", taxon_rank: "genus", reason: "Joel vouches" });
    expect(saved.status).toBe(200);
    expect(await saved.text()).toContain(p.expertSavedMark("Bombus (genus)"));
    const body = await (await f.app.request(at(newcomer))).text();
    expect(body).toContain("Bombus (genus)");
    expect(body).toContain("Joel vouches");
    expect(body).toContain(p.expertRemoveLabel("Bombus (genus)"));
    expect(body).toContain(p.expertMarkEveryName);
    const [[bombus]] = (await rows(f.conn, `SELECT entity_id FROM animal WHERE scientific_name = 'Bombus'`)) as [[number]];
    expect(await marks(f)).toEqual([[newcomer, true, "staffer", "Joel vouches"]]);
    expect(await rows(f.conn, `SELECT animal_id FROM person_expert_event`)).toEqual([[bombus]]);

    expect(await (await post(f, "staffer", `${at(newcomer)}/expert`, { expert: "yes", scope: "taxon", taxon: "Bombus", taxon_rank: "genus" })).text()).toContain(p.expertUnchanged);
    const all = await post(f, "staffer", `${at(newcomer)}/expert`, { expert: "yes", scope: "all" });
    expect(await all.text()).toContain(p.expertSavedMark(p.expertEveryName));
    expect(await (await f.app.request(at(newcomer))).text()).not.toContain(p.expertMarkEveryName);

    expect(await (await post(f, "staffer", `${at(newcomer)}/expert`, { expert: "no", scope: "taxon", taxon: "Bombus", taxon_rank: "genus" })).text()).toContain(
      p.expertSavedRemoved("Bombus (genus)"),
    );
    expect((await expertStanding(f.db, newcomer)).live.map((x) => x.animalId)).toEqual([null]);
    // A person with no mark: removing one changes nothing.
    // A mark whose node has left the tree is not read as "every name", and its remove button names it by id.
    await f.conn.run(`INSERT INTO person_expert_event (person_id, is_expert, decided_by, animal_id) VALUES (${old}, true, 'staffer', 987654)`);
    const gone = await (await f.app.request(at(old))).text();
    expect(gone).toContain(p.expertNodeGone);
    expect(gone).toContain(`name="animal_id" value="987654"`);
    expect(await (await post(f, "staffer", `${at(old)}/expert`, { expert: "no", scope: "node", animal_id: "987654" })).text()).toContain(p.expertSavedRemoved(p.expertNodeGone));
    expect((await expertStanding(f.db, old)).live).toEqual([]);
    expect(await (await post(f, "staffer", `${at(old)}/expert`, { expert: "no", scope: "all" })).text()).toContain(p.expertUnchanged);
    expect(await (await post(f, "staffer", `${at(old)}/expert`, { expert: "maybe", scope: "all" })).text()).toContain(p.expertBadChoice);
    expect(await (await post(f, "staffer", `${at(old)}/expert`, { expert: "yes", scope: "taxon" })).text()).toContain(p.expertTaxonMissing);
    expect(await (await post(f, "staffer", `${at(old)}/expert`, { expert: "yes", scope: "taxon", taxon: "Nowhere", taxon_rank: "genus" })).text()).toContain(
      p.expertTaxonUnknown("genus", "Nowhere"),
    );
    expect((await post(f, "staffer", `/people/999999/expert`, { expert: "yes", scope: "all" })).status).toBe(404);
  });

  it("is refused for somebody who is not staff, while viewing as somebody else, and from another origin", async () => {
    const f = await uploadFixture();
    const newcomer = await person(f, "Nia Newcomer");
    const path = `/people/${newcomer}/expert`;
    expect((await post(f, "volunteer", path, { expert: "yes", scope: "all" })).status).toBe(403);

    const as = `${IMPERSONATING_COOKIE}=${encodeURIComponent("Nia Newcomer")}`;
    const impersonating = await post(f, "staffer", path, { expert: "yes", scope: "all" }, { cookie: as });
    expect(impersonating.status).toBe(403);
    expect(await impersonating.text()).toContain(en.errors.readOnlyImpersonating);

    const across = await post(f, "staffer", path, { expert: "yes", scope: "all" }, { origin: "http://evil.example" });
    expect(across.status).toBe(403);
    expect(await marks(f)).toEqual([]);
  });
});

/** Drops what migrations 0149 to 0151 make, so a test can run them in order on a store built from the schema. */
async function dropExpertObjects(conn: Awaited<ReturnType<typeof createMemoryDb>>["conn"]) {
  for (const view of ["expert_coverage_stale", "expert_coverage_rule", "determination_judged", "determination_by_source", "expert_determiner"]) {
    await conn.run(`DROP VIEW ${view}`);
  }
  await conn.run("DROP TABLE expert_coverage");
  await conn.run("DROP TABLE determiner_alias");
  await conn.run("ALTER TABLE ecdysis_identification DROP COLUMN renames_determination_id");
  await conn.run("DROP TABLE person_expert_event");
}

describe("migrations 0149 to 0151: the expert marks", () => {
  const describeAll = async (conn: Awaited<ReturnType<typeof createMemoryDb>>["conn"]) => ({
    columns: await rows(conn, `SELECT table_name, column_name, data_type, is_nullable, comment FROM duckdb_columns() WHERE table_name IN ('person_expert_event', 'expert_coverage', 'determiner_alias') ORDER BY table_name, column_index`),
    comments: await rows(conn, `SELECT table_name, comment FROM duckdb_tables() WHERE table_name IN ('person_expert_event', 'expert_coverage', 'determiner_alias') ORDER BY table_name`),
    views: await rows(
      conn,
      `SELECT view_name, comment FROM duckdb_views() WHERE view_name IN ('expert_determiner', 'determination_judged', 'determination_by_source', 'expert_coverage_rule', 'expert_coverage_stale', 'determination_of_record', 'expert_identification', 'specimen_stage') ORDER BY view_name`,
    ),
  });
  const copyAll = async (names: string[]) => {
    const dir = await mkdtemp(join(tmpdir(), "migration-0151-"));
    for (const [i, name] of names.entries()) await copyFile(join(MIGRATIONS_DIR, name), join(dir, `999${i}-under-test.sql`));
    return dir;
  };

  it("brings a deployed store to the schema's tables and views, with their comments", async () => {
    const { conn } = await createMemoryDb();
    const built = await describeAll(conn);
    expect(built.columns.filter((c) => c[0] === "person_expert_event")).toHaveLength(8);
    await dropExpertObjects(conn);
    const dir = await copyAll(["0149-person-expert-event.sql", "0150-person-expert-event-reference.sql", "0151-expert-marks-cover-nodes.sql"]);
    expect(await migrate(conn, { dir })).toEqual(["9990-under-test.sql", "9991-under-test.sql", "9992-under-test.sql"]);
    expect(await describeAll(conn)).toEqual(built);
    await conn.run(`INSERT INTO person (entity_id, display_name) VALUES (1, 'Nia Newcomer')`);
    await conn.run(`INSERT INTO person_expert_event (person_id, is_expert, decided_by) VALUES (1, true, 'staffer')`);
    expect(await rows(conn, `SELECT person_id, animal_id, decided_by FROM expert_determiner`)).toEqual([[1, null, "staffer"]]);
  });

  it("keeps the marks a store already holds as marks for every name, and fills the table of covered nodes from the node marks it has", async () => {
    const { conn } = await createMemoryDb();
    await dropExpertObjects(conn);
    const first = await copyAll(["0149-person-expert-event.sql", "0150-person-expert-event-reference.sql"]);
    await migrate(conn, { dir: first });
    await conn.run(`INSERT INTO person (entity_id, display_name) VALUES (1, 'Nia Newcomer')`);
    await conn.run(`INSERT INTO person_expert_event (person_id, is_expert, decided_by) VALUES (1, true, 'staffer')`);
    const dir = await mkdtemp(join(tmpdir(), "migration-0151-b-"));
    await copyFile(join(MIGRATIONS_DIR, "0151-expert-marks-cover-nodes.sql"), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9999-under-test.sql"]);
    expect(await rows(conn, `SELECT person_id, animal_id FROM expert_determiner`)).toEqual([[1, null]]);
    expect(await rows(conn, `SELECT count(*) FROM expert_coverage`)).toEqual([[0n]]);
    expect(await rows(conn, `SELECT count(*) FROM expert_coverage_stale`)).toEqual([[0n]]);
  });

  it("links the adjustments a store already holds, to the nearest earlier identification of the same occurrence", async () => {
    const { conn } = await createMemoryDb();
    await dropExpertObjects(conn);
    const first = await copyAll(["0149-person-expert-event.sql", "0150-person-expert-event-reference.sql"]);
    await migrate(conn, { dir: first });
    const one = async (sql: string) => Number(((await rows(conn, sql)) as [[number]])[0][0]);
    const collector = await one(`INSERT INTO person (display_name) VALUES ('Cleo Collector') RETURNING entity_id`);
    const sample = await insertCleanSample(conn, { collector_id: String(collector) });
    const specimen = await one(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, 'OBA1') RETURNING entity_id`);
    const bombus = await one(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus') RETURNING entity_id`);
    const det = (at: string, channel = "ecdysis_import") =>
      one(`INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, recorded_at)
           VALUES (${specimen}, ${bombus}, true, '${channel}', 'x', TIMESTAMPTZ '${at}+00') RETURNING entity_id`);
    const ident = (id: number, occurrence: string | null, adjustment: boolean) =>
      conn.run(`INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id, nomenclatural_adjustment) VALUES ('r${id}', ${id}, ${occurrence === null ? "NULL" : `'${occurrence}'`}, ${adjustment})`);
    const older = await det("2026-01-01 00:00:00");
    const nearer = await det("2026-02-01 00:00:00");
    const elsewhere = await det("2026-02-15 00:00:00");
    const adjustment = await det("2026-03-01 00:00:00");
    const unnumbered = await det("2026-03-02 00:00:00");
    await ident(older, "occ-1", false);
    await ident(nearer, "occ-1", false);
    await ident(elsewhere, "occ-2", false);
    await ident(adjustment, "occ-1", true);
    await ident(unnumbered, null, true);
    // The column is not there yet in a store from before the migration: the helper dropped it with the objects above.
    const dir = await mkdtemp(join(tmpdir(), "migration-0151-c-"));
    await copyFile(join(MIGRATIONS_DIR, "0151-expert-marks-cover-nodes.sql"), join(dir, "9999-under-test.sql"));
    await migrate(conn, { dir });
    expect(await rows(conn, "SELECT determination_id, renames_determination_id FROM ecdysis_identification WHERE renames_determination_id IS NOT NULL")).toEqual([[adjustment, nearer]]);
  });
});
