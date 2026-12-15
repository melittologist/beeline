import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { en } from "../src/app/messages/en.js";
import { decideExpert, expertsAmong, expertStanding } from "../src/expert-determiners.js";
import { migrate, MIGRATIONS_DIR } from "../src/migrate.js";
import { CURRENT_SEASON, createMemoryDb, rows } from "./helpers.js";
import { edited, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * Who is an expert determiner (beeline-kgyd.16, Peter, 2026-12-14): the latest mark staff made decides, and with no
 * mark a person is one if they already have an expert determination. Everyone is invented.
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

describe("the rule: the latest mark decides, and with none, expert determinations do", () => {
  it("makes a person with an expert determination and no mark an expert, and one without not", async () => {
    const f = await uploadFixture();
    const old = await person(f, "Ed Expert", true);
    const plain = await person(f, "Pat Plain");
    expect(await isExpert(f, old)).toBe(true);
    expect(await isExpert(f, plain)).toBe(false);
    expect((await expertStanding(f.db, old)).basis).toBe("determinations");
    expect((await expertStanding(f.db, plain)).basis).toBe("none");
  });

  it("makes a person marked true an expert without a history, and one marked false not an expert with one", async () => {
    const f = await uploadFixture();
    const newcomer = await person(f, "Nia Newcomer");
    const old = await person(f, "Ed Expert", true);
    expect(await decideExpert(f.db, { personId: newcomer, isExpert: true, decidedBy: "staffer", reason: "Joel's word" })).toEqual({ ok: true, outcome: "saved", was: false });
    expect(await decideExpert(f.db, { personId: old, isExpert: false, decidedBy: "staffer" })).toEqual({ ok: true, outcome: "saved", was: true });
    expect(await isExpert(f, newcomer)).toBe(true);
    expect(await isExpert(f, old)).toBe(false);
    expect(await marks(f)).toEqual([[newcomer, true, "staffer", "Joel's word"], [old, false, "staffer", null]]);
    const standing = await expertStanding(f.db, newcomer);
    expect([standing.isExpert, standing.basis, standing.decidedBy]).toEqual([true, "marked", "staffer"]);
  });

  it("lets the latest mark win, keeps every earlier one, and records nothing for what is already so", async () => {
    const f = await uploadFixture();
    const old = await person(f, "Ed Expert", true);
    await decideExpert(f.db, { personId: old, isExpert: false, decidedBy: "staffer" });
    expect(await decideExpert(f.db, { personId: old, isExpert: false, decidedBy: "staffer" })).toEqual({ ok: true, outcome: "unchanged", was: false });
    await decideExpert(f.db, { personId: old, isExpert: true, decidedBy: "staffer" });
    expect(await isExpert(f, old)).toBe(true);
    expect((await marks(f)).map((r) => r[1])).toEqual([false, true]);
    expect((await expertStanding(f.db, old)).marks.map((x) => x.isExpert)).toEqual([true, false]);
    expect(await decideExpert(f.db, { personId: 999999, isExpert: true, decidedBy: "staffer" })).toEqual({ ok: false, refusal: "unknown_person" });
  });
});

describe("a staff upload", () => {
  const IN = (month: string) => `${CURRENT_SEASON}-${month}`;
  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  it("records a determination by a newly marked person as expert, and by an unmarked one with history as not", async () => {
    const f = await uploadFixture();
    await person(f, "Nia Newcomer");
    await person(f, "Ed Expert", true);
    const nia = (await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Nia Newcomer'`))[0]![0] as number;
    const ed = (await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Ed Expert'`))[0]![0] as number;
    await decideExpert(f.db, { personId: nia, isExpert: true, decidedBy: "staffer" });
    await decideExpert(f.db, { personId: ed, isExpert: false, decidedBy: "staffer" });
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Nia Newcomer", dateIdentified: IN("08") } },
      { id: f.ids.a3, set: { scientificName: "Bombus", identifiedBy: "Ed Expert", dateIdentified: IN("08") } },
    ]);
    const body = new FormData();
    body.set("file", new File([bytes as BlobPart], "determinations.xlsx", { type: XLSX }));
    const res = await f.app.request("/uploads", { method: "POST", headers: { origin: ORIGIN }, body });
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
});

describe("the Expert determiner card on a person's page", () => {
  const post = (f: UploadFixture, who: "staffer" | "volunteer", path: string, body: Record<string, string>, extra: Record<string, string> = {}) =>
    f.appAs(who).request(path, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...extra },
      body: new URLSearchParams(body),
    });

  it("says why somebody is or is not an expert, and marks and unmarks them", async () => {
    const f = await uploadFixture();
    const old = await person(f, "Ed Expert", true);
    const newcomer = await person(f, "Nia Newcomer");
    const at = (id: number) => `/people/${id}`;
    expect(await (await f.app.request(at(old))).text()).toContain(p.expertNowHistory);
    expect(await (await f.app.request(at(newcomer))).text()).toContain(p.expertNowNone);

    const saved = await post(f, "staffer", `${at(newcomer)}/expert`, { expert: "yes", reason: "Joel vouches" });
    expect(saved.status).toBe(200);
    expect(await saved.text()).toContain(p.expertSavedYes);
    const body = await (await f.app.request(at(newcomer))).text();
    expect(body).toContain("An expert determiner. Marked by staffer on");
    expect(body).toContain("Joel vouches");
    expect(body).toContain(p.expertUnmark);
    expect(await marks(f)).toEqual([[newcomer, true, "staffer", "Joel vouches"]]);

    expect(await (await post(f, "staffer", `${at(newcomer)}/expert`, { expert: "yes" })).text()).toContain(p.expertUnchanged);
    expect(await (await post(f, "staffer", `${at(old)}/expert`, { expert: "no" })).text()).toContain(p.expertSavedNo);
    expect(await (await f.app.request(at(old))).text()).toContain("Not an expert determiner. Marked as not by staffer on");
    expect(await isExpert(f, old)).toBe(false);
    expect(await (await post(f, "staffer", `${at(old)}/expert`, { expert: "maybe" })).text()).toContain(p.expertBadChoice);
    expect((await post(f, "staffer", `/people/999999/expert`, { expert: "yes" })).status).toBe(404);
  });

  it("is refused for somebody who is not staff, while viewing as somebody else, and from another origin", async () => {
    const f = await uploadFixture();
    const newcomer = await person(f, "Nia Newcomer");
    const path = `/people/${newcomer}/expert`;
    expect((await post(f, "volunteer", path, { expert: "yes" })).status).toBe(403);

    const as = `${IMPERSONATING_COOKIE}=${encodeURIComponent("Nia Newcomer")}`;
    const impersonating = await post(f, "staffer", path, { expert: "yes" }, { cookie: as });
    expect(impersonating.status).toBe(403);
    expect(await impersonating.text()).toContain(en.errors.readOnlyImpersonating);

    const across = await post(f, "staffer", path, { expert: "yes" }, { origin: "http://evil.example" });
    expect(across.status).toBe(403);
    expect(await marks(f)).toEqual([]);
  });
});

describe("migration 0149: the expert marks", () => {
  it("brings a deployed store to the schema's table and view, with their comments", async () => {
    const { conn } = await createMemoryDb();
    const describeBoth = async () => ({
      columns: await rows(conn, `SELECT column_name, data_type, is_nullable, comment FROM duckdb_columns() WHERE table_name = 'person_expert_event' ORDER BY column_index`),
      table: await rows(conn, `SELECT comment FROM duckdb_tables() WHERE table_name = 'person_expert_event'`),
      view: await rows(conn, `SELECT comment FROM duckdb_views() WHERE view_name = 'expert_determiner'`),
    });
    const built = await describeBoth();
    expect(built.columns).toHaveLength(6);
    await conn.run("DROP VIEW expert_determiner");
    await conn.run("DROP TABLE person_expert_event");
    const dir = await mkdtemp(join(tmpdir(), "migration-0149-"));
    await copyFile(join(MIGRATIONS_DIR, "0149-person-expert-event.sql"), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9999-under-test.sql"]);
    expect(await describeBoth()).toEqual(built);
    await conn.run(`INSERT INTO person (entity_id, display_name) VALUES (1, 'Nia Newcomer')`);
    await conn.run(`INSERT INTO person_expert_event (person_id, is_expert, decided_by) VALUES (1, true, 'staffer')`);
    expect(await rows(conn, `SELECT person_id, basis, decided_by FROM expert_determiner`)).toEqual([[1, "marked", "staffer"]]);
  });
});
