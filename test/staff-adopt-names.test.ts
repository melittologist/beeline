import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { NOTE_COLUMN, planUpload } from "../src/app/upload-plan.js";
import { determinationPlan, recordWithAdoptions } from "../src/app/upload-determinations.js";
import { CURRENT_SEASON, markEveryName, rows } from "./helpers.js";
import { UPLOAD_TODAY, edited, matrixOf, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * A name the tree lacks and Ecdysis accepts, in the expert columns of the staff file, is added to the tree when the file is applied,
 * and the determination is recorded against it (beeline-gfyv). In the volunteer's columns it is still held.
 *
 * The Ecdysis rows are made up, in the shape of the real thesaurus: Apidae (a node the fixture adds), Bombus (the fixture's genus,
 * which the thesaurus files under Apidae), and the names each test asks for.
 */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const p = en.uploads.page;
const n = en.uploads.notes;
const IN = (month: string) => `${CURRENT_SEASON}-${month}`;

/** [tid, rank, name, status, accepted tid, parent tid] */
const THESAURUS: Array<[number, string, string, "accepted" | "synonym", number, number | null]> = [
  [1000, "family", "Apidae", "accepted", 1000, null],
  [1001, "genus", "Bombus", "accepted", 1001, 1000],
  [1002, "species", "Bombus sonorus", "accepted", 1002, 1001],
  [1003, "genus", "Exomalopsis", "accepted", 1003, 1000],
  [1004, "species", "Exomalopsis solidaginis", "accepted", 1004, 1003],
  [1005, "species", "Bombus oldname", "synonym", 1002, 1001],
  [1006, "subspecies", "Bombus sonorus alba", "accepted", 1006, 1002],
  [1007, "species", "Bombus dupe", "accepted", 1007, 1001],
  [1008, "species", "Bombus dupe", "accepted", 1008, 1001],
];

async function withEcdysis(): Promise<UploadFixture> {
  const f = await uploadFixture();
  await f.conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
  for (const [tid, rank, name, status, accepted, parent] of THESAURUS) {
    await f.conn.run(
      `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, parent_tid, admitted_parent_tid, fetched_on)
       VALUES (${tid}, '${rank}', '${name}', '${status}', ${accepted}, ${parent ?? "NULL"}, ${status === "accepted" ? (parent ?? "NULL") : "NULL"}, DATE '2026-12-01')`,
    );
  }
  return f;
}

const upload = (f: UploadFixture, file: Uint8Array) => {
  const body = new FormData();
  body.set("file", new File([file as BlobPart], "determinations.xlsx", { type: XLSX }));
  return f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN }, body });
};

async function preview(f: UploadFixture, bytes: Uint8Array) {
  const res = await upload(f, bytes);
  expect(res.status).toBe(303);
  const href = res.headers.get("location")!;
  const html = await (await f.app.request(href)).text();
  return { href, html, digest: /name="digest" value="([0-9a-f]+)"/.exec(html)?.[1] ?? null };
}

const record = (f: UploadFixture, href: string, digest: string) => {
  const body = new FormData();
  body.set("digest", digest);
  return f.app.request(`${href}/apply-determinations`, { method: "POST", headers: { origin: ORIGIN }, body });
};

async function notesOf(f: UploadFixture, href: string): Promise<Map<string, string>> {
  const m = matrixOf(new Uint8Array(await (await f.app.request(`${href}/notes`)).arrayBuffer()));
  const note = m[0]!.indexOf(NOTE_COLUMN);
  const at = m[0]!.indexOf("specimenId");
  return new Map(m.slice(1).map((r) => [r[at]!, r[note] ?? ""]));
}

async function person(f: UploadFixture, name: string, expert = false): Promise<number> {
  const [given, family] = name.split(" ");
  const [[id]] = (await rows(f.conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`)) as [[number]];
  if (expert) await markEveryName(f.conn, id);
  return id;
}

async function specimen(f: UploadFixture, number: number): Promise<number> {
  const [[id]] = (await rows(f.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${f.ids.sampleA}, ${number}, 'OBA1${number}') RETURNING entity_id`)) as [[number]];
  return id;
}

const planOf = async (f: UploadFixture, bytes: Uint8Array) => {
  const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
  if (!parsed.ok) throw new Error("refused");
  return determinationPlan(f.db, parsed.plan);
};

const animalCount = async (f: UploadFixture) => Number((await rows(f.conn, "SELECT count(*) FROM animal"))[0]![0]);
const written = async (f: UploadFixture) =>
  (await rows(f.conn, `SELECT d.specimen_id, a.scientific_name, d.is_expert FROM determination d JOIN animal a ON a.entity_id = d.animal_id WHERE d.channel = 'worksheet_import' ORDER BY d.entity_id`)).map((r) => r.map(String));

/** The expert's columns for a2, which has no determination. */
const expertSays = (f: UploadFixture, name: string, by = "Ed Expert") => ({ id: f.ids.a2, set: { scientificName: name, identifiedBy: by, dateIdentified: IN("08") } });

describe("a name the tree lacks and Ecdysis accepts, in the expert's columns", () => {
  it("is ready in the preview, which says it will be added, and planning writes nothing", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const before = await animalCount(f);
    const { href, digest, html } = await preview(f, edited(await f.file(), [expertSays(f, "Bombus sonorus")]));
    expect(digest).not.toBeNull();
    expect(html).toContain(p.determinationsRecord(1));
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a2))).toContain(n.willRecordNewName("Bombus sonorus", n.detail("Ed Expert", true, IN("08"))));
    expect(await animalCount(f)).toBe(before);
    expect(await rows(f.conn, "SELECT count(*) FROM determination WHERE channel = 'worksheet_import'")).toEqual([[0n]]);
  });

  it("is added when applied, under the genus, with its Ecdysis id, and the determination is recorded against it", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const { href, digest } = await preview(f, edited(await f.file(), [expertSays(f, "Bombus sonorus")]));
    const res = await record(f, href, digest!);
    expect(res.status).toBe(303);
    expect(await rows(f.conn, `SELECT s.rank, CAST(s.ecdysis_tid AS INTEGER), g.scientific_name FROM animal s JOIN animal g ON g.entity_id = s.parent_id WHERE s.scientific_name = 'Bombus sonorus'`)).toEqual([["species", 1002, "Bombus"]]);
    expect(await written(f)).toEqual([[String(f.ids.a2), "Bombus sonorus", "true"]]);
    expect(await rows(f.conn, "SELECT count(*) FROM upload_applied")).toEqual([[1n]]);
    expect(await rows(f.conn, "SELECT count(*) FROM animal_ecdysis_stale")).toEqual([[0n]]);
  });

  it("brings in a genus the tree lacks with the species, and two rows with one new name add it once", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const a4 = await specimen(f, 7);
    const bytes = edited(await f.file(), [
      expertSays(f, "Exomalopsis solidaginis"),
      { id: a4, set: { scientificName: "Exomalopsis solidaginis", identifiedBy: "Ed Expert", dateIdentified: IN("08") } },
    ]);
    const { href, digest } = await preview(f, bytes);
    expect(digest).not.toBeNull();
    expect((await record(f, href, digest!)).status).toBe(303);
    expect(await rows(f.conn, `SELECT rank, scientific_name FROM animal WHERE scientific_name LIKE 'Exomalopsis%' ORDER BY rank DESC`)).toEqual([["species", "Exomalopsis solidaginis"], ["genus", "Exomalopsis"]]);
    expect((await written(f)).map((r) => r[1])).toEqual(["Exomalopsis solidaginis", "Exomalopsis solidaginis"]);
  });

  it("is added as a genus, when the file names only the genus", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const { href, digest } = await preview(f, edited(await f.file(), [expertSays(f, "Exomalopsis")]));
    expect((await record(f, href, digest!)).status).toBe(303);
    expect(await written(f)).toEqual([[String(f.ids.a2), "Exomalopsis", "true"]]);
  });

  it("changes the plan's digest when the set of names to add changes", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const bytes = edited(await f.file(), [expertSays(f, "Bombus sonorus")]);
    const one = await planOf(f, bytes);
    await f.conn.run("UPDATE ecdysis_taxon SET tid = 2002, accepted_tid = 2002 WHERE tid = 1002");
    const other = await planOf(f, bytes);
    expect(one.lines).toHaveLength(1);
    expect(other.lines).toHaveLength(1);
    expect(other.digest).not.toBe(one.digest);
  });
});

describe("the same name in the volunteer's columns, when the file's expert columns add it", () => {
  it("is recorded as the volunteer's on the expert's row, and the name is added once", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    await person(f, "Pat Plain");
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus sonorus", identifiedBy: "Ed Expert", dateIdentified: IN("08"), volunteerScientificName: "Bombus sonorus", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("07") } },
    ]);
    const { href, digest } = await preview(f, bytes);
    expect((await record(f, href, digest!)).status).toBe(303);
    expect(await rows(f.conn, "SELECT count(*) FROM animal WHERE scientific_name = 'Bombus sonorus'")).toEqual([[1n]]);
    expect((await written(f)).map((r) => [r[1], r[2]]).sort()).toEqual([["Bombus sonorus", "false"], ["Bombus sonorus", "true"]]);
  });

  it("is recorded on another row of the file", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    await person(f, "Pat Plain");
    const a4 = await specimen(f, 7);
    const plan = await planOf(f, edited(await f.file(), [expertSays(f, "Bombus sonorus"), { id: a4, set: { volunteerScientificName: "Bombus sonorus", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("08") } }]));
    expect(plan.lines.map((l) => [l.specimenId, l.block, l.adopt?.name])).toEqual([
      [f.ids.a2, "expert", "Bombus sonorus"],
      [a4, "volunteer", "Bombus sonorus"],
    ]);
    expect(plan.plan.held).toEqual([]);
  });

  it("is held when the expert's row that gives the name is held", async () => {
    const f = await withEcdysis();
    await person(f, "Pat Plain");
    const a4 = await specimen(f, 7);
    const plan = await planOf(f, edited(await f.file(), [expertSays(f, "Bombus sonorus", "Nobody Known"), { id: a4, set: { volunteerScientificName: "Bombus sonorus", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("08") } }]));
    expect(plan.lines).toEqual([]);
    expect(plan.plan.held.map((h) => h.reason).sort()).toEqual(["determiner_unknown", "staff_name_unknown"]);
  });
});

describe("what stays held", () => {
  it("the same name in the volunteer's columns", async () => {
    const f = await withEcdysis();
    await person(f, "Pat Plain");
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { volunteerScientificName: "Bombus sonorus", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("08") } }]);
    const plan = await planOf(f, bytes);
    expect(plan.lines).toEqual([]);
    expect(plan.plan.held.map((h) => h.reason)).toEqual(["staff_name_unknown"]);
  });

  it.each([
    ["a subspecies", "Bombus sonorus alba", "staff_subspecies_unknown"],
    ["a synonym in Ecdysis", "Bombus oldname", "staff_name_unknown"],
    ["a name with two accepted entries", "Bombus dupe", "staff_name_unknown"],
    ["a name Ecdysis does not hold", "Bombus nonesuch", "staff_name_unknown"],
    ["a name the reader holds", "Bombus sonorus group", "staff_name_species_group"],
  ])("%s", async (_what, name, reason) => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const plan = await planOf(f, edited(await f.file(), [expertSays(f, name)]));
    expect(plan.lines).toEqual([]);
    expect(plan.plan.held.map((h) => h.reason)).toEqual([reason]);
  });
});

describe("the preview and the apply use one rule", () => {
  it("holds a name whose parent the tree holds in another family than Ecdysis's, which the adoption refuses", async () => {
    // Ecdysis files the tribe Osmiini, and the genus Hoplitis in it, in Megachilidae. The tree spells Osmiini too, filed in one
    // family or the other: only under Megachilidae may Hoplitis hang from it.
    const plan = async (family: string) => {
      const f = await withEcdysis();
      await person(f, "Ed Expert", true);
      await f.conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Megachilidae')`);
      await f.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'tribe', 'Osmiini', entity_id FROM animal WHERE scientific_name = '${family}'`);
      for (const [tid, rank, name, parent] of [[2000, "family", "Megachilidae", null], [2001, "tribe", "Osmiini", 2000], [2002, "genus", "Hoplitis", 2001]] as const) {
        await f.conn.run(
          `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, parent_tid, admitted_parent_tid, fetched_on)
           VALUES (${tid}, '${rank}', '${name}', 'accepted', ${tid}, ${parent ?? "NULL"}, ${parent ?? "NULL"}, DATE '2026-12-01')`,
        );
      }
      const before = await animalCount(f);
      const planned = await planOf(f, edited(await f.file(), [expertSays(f, "Hoplitis")]));
      expect(await animalCount(f)).toBe(before);
      return { ready: planned.lines.map((l) => l.adopt?.name), held: planned.plan.held.map((h) => h.reason) };
    };
    expect(await plan("Megachilidae")).toEqual({ ready: ["Hoplitis"], held: [] });
    expect(await plan("Apidae")).toEqual({ ready: [], held: ["staff_name_unknown"] });
  });

  it("judges the identifier on the node where the filing puts the new name, as recording does", async () => {
    // Discover Life files Bombus sonorus in the subgenus Thoracobombus, which the tree holds, and the identifier is marked for that
    // subgenus alone. Added under Bombus, the species is filed under the subgenus, so the identification is an expert's; judged on
    // the genus the name would hang from, it would not be, and applying would then refuse what the preview showed.
    const f = await withEcdysis();
    const ed = await person(f, "Ed Expert");
    await f.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'subgenus', 'Bombus (Thoracobombus)', entity_id FROM animal WHERE scientific_name = 'Bombus'`);
    await f.conn.run(
      `INSERT INTO discoverlife_name (line_number, name, rank, relation, accepted_name, family, genus, subgenus, release, fetched_on)
       VALUES (1, 'Bombus sonorus', 'species', 'accepted', 'Bombus sonorus', 'Apidae', 'Bombus', 'Thoracobombus', 'test', DATE '2026-12-01')`,
    );
    await f.conn.run(
      `INSERT INTO person_expert_event (person_id, is_expert, decided_by, animal_id)
       SELECT ${ed}, true, 'test', entity_id FROM animal WHERE scientific_name = 'Bombus (Thoracobombus)'`,
    );
    await f.conn.run("DELETE FROM expert_coverage");
    await f.conn.run("INSERT INTO expert_coverage SELECT * FROM expert_coverage_rule");
    const { href, digest } = await preview(f, edited(await f.file(), [expertSays(f, "Bombus sonorus")]));
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a2))).toContain(n.willRecordNewName("Bombus sonorus", n.detail("Ed Expert", true, IN("08"))));
    expect((await record(f, href, digest!)).status).toBe(303);
    expect(await written(f)).toEqual([[String(f.ids.a2), "Bombus sonorus", "true"]]);
    expect(await rows(f.conn, `SELECT p.scientific_name FROM animal_tree s JOIN animal p ON p.entity_id = s.filed_under_id WHERE s.scientific_name = 'Bombus sonorus'`)).toEqual([["Bombus (Thoracobombus)"]]);
  });

  it("writes nothing, and shows the preview again, when the name stopped being one Ecdysis accepts after the preview", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const { href, digest } = await preview(f, edited(await f.file(), [expertSays(f, "Bombus sonorus")]));
    await f.conn.run("UPDATE ecdysis_taxon SET status = 'synonym', accepted_tid = 1001, admitted_parent_tid = NULL WHERE tid = 1002");
    const before = await animalCount(f);
    const res = await record(f, href, digest!);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(p.determinationsChanged);
    expect(await animalCount(f)).toBe(before);
    expect(await written(f)).toEqual([]);
    expect(await rows(f.conn, "SELECT count(*) FROM upload_applied")).toEqual([[0n]]);
  });

  it("credits a volunteer's row that names the genus added as the parent of the expert's new species", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    await person(f, "Pat Plain");
    const a4 = await specimen(f, 7);
    const bytes = edited(await f.file(), [
      expertSays(f, "Exomalopsis solidaginis"),
      { id: a4, set: { volunteerScientificName: "Exomalopsis", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("08") } },
    ]);
    const plan = await planOf(f, bytes);
    expect(plan.lines.map((l) => [l.specimenId, l.block, l.animalId, l.adopt?.name])).toEqual([
      [f.ids.a2, "expert", null, "Exomalopsis solidaginis"],
      [a4, "volunteer", null, "Exomalopsis"],
    ]);
    expect(plan.plan.held).toEqual([]);
    const { href, digest } = await preview(f, bytes);
    expect((await record(f, href, digest!)).status).toBe(303);
    expect(await rows(f.conn, `SELECT rank, count(*) FROM animal WHERE scientific_name LIKE 'Exomalopsis%' GROUP BY rank ORDER BY rank`)).toEqual([["genus", 1n], ["species", 1n]]);
    expect((await written(f)).map((r) => [r[0], r[1]])).toEqual([
      [String(f.ids.a2), "Exomalopsis solidaginis"],
      [String(a4), "Exomalopsis"],
    ]);
  });

  it("credits that genus when the file also asks for the genus on an expert's row that is held", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    await person(f, "Pat Plain");
    const a4 = await specimen(f, 7);
    const a5 = await specimen(f, 8);
    const plan = await planOf(
      f,
      edited(await f.file(), [
        expertSays(f, "Exomalopsis solidaginis"),
        { id: a5, set: { scientificName: "Exomalopsis", identifiedBy: "Nobody Known", dateIdentified: IN("08") } },
        { id: a4, set: { volunteerScientificName: "Exomalopsis", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("08") } },
      ]),
    );
    expect(plan.lines.map((l) => [l.specimenId, l.adopt?.name])).toEqual([
      [f.ids.a2, "Exomalopsis solidaginis"],
      [a4, "Exomalopsis"],
    ]);
    expect(plan.plan.held.map((h) => h.reason)).toEqual(["determiner_unknown"]);
  });

  it("holds that genus in the volunteer's columns when the expert's row that adds the species is held", async () => {
    const f = await withEcdysis();
    await person(f, "Pat Plain");
    const a4 = await specimen(f, 7);
    const plan = await planOf(
      f,
      edited(await f.file(), [
        expertSays(f, "Exomalopsis solidaginis", "Nobody Known"),
        { id: a4, set: { volunteerScientificName: "Exomalopsis", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("08") } },
      ]),
    );
    expect(plan.lines).toEqual([]);
    expect(plan.plan.held.map((h) => h.reason).sort()).toEqual(["determiner_unknown", "staff_name_unknown"]);
  });

  it("resolves a name another upload added between the first pass and the trial", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const parsed = await planUpload(f.db, edited(await f.file(), [expertSays(f, "Bombus sonorus")]), { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    // The turn is where the other upload gets in first.
    const turn = async <T,>(work: () => Promise<T>): Promise<T> => {
      await f.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id, ecdysis_tid) SELECT 'species', 'Bombus sonorus', entity_id, 1002 FROM animal WHERE scientific_name = 'Bombus'`);
      return work();
    };
    const plan = await determinationPlan(f.db, parsed.plan, { turn });
    const [[node]] = (await rows(f.conn, "SELECT entity_id FROM animal WHERE scientific_name = 'Bombus sonorus'")) as [[number]];
    expect(plan.lines.map((l) => [l.animalId, l.adopt])).toEqual([[node, undefined]]);
    expect(plan.plan.held).toEqual([]);
  });

  it("does not try a name that resolves through the alias file, even when Ecdysis accepts its other spelling", async () => {
    // ingest/taxon-aliases.csv maps Coelioxys moesta to the tree's Coelioxys moestus. Ecdysis accepting moesta too must not add a
    // second node, which would leave the name meaning two.
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    await f.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Coelioxys', entity_id FROM animal WHERE scientific_name = 'Apidae'`);
    await f.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Coelioxys moestus', entity_id FROM animal WHERE scientific_name = 'Coelioxys'`);
    for (const [tid, rank, name, parent] of [[4001, "genus", "Coelioxys", 1000], [4002, "species", "Coelioxys moesta", 4001]] as const) {
      await f.conn.run(
        `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, parent_tid, admitted_parent_tid, fetched_on)
         VALUES (${tid}, '${rank}', '${name}', 'accepted', ${tid}, ${parent}, ${parent}, DATE '2026-12-01')`,
      );
    }
    const before = await animalCount(f);
    const plan = await planOf(f, edited(await f.file(), [expertSays(f, "Coelioxys moesta")]));
    const [[moestus]] = (await rows(f.conn, "SELECT entity_id FROM animal WHERE scientific_name = 'Coelioxys moestus'")) as [[number]];
    expect(plan.lines.map((l) => [l.animalId, l.adopt])).toEqual([[moestus, undefined]]);
    expect(plan.plan.held).toEqual([]);
    expect(await animalCount(f)).toBe(before);
  });

  it("writes nothing when Ecdysis replaced the name's entry after the preview", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const plan = await planOf(f, edited(await f.file(), [expertSays(f, "Bombus sonorus")]));
    expect(plan.lines.map((l) => l.adopt)).toEqual([{ name: "Bombus sonorus", tid: 1002 }]);
    // A later fetch: the entry the preview showed is now a synonym of another accepted entry at the same spelling.
    await f.conn.run(`UPDATE ecdysis_taxon SET status = 'synonym', accepted_tid = 3002, admitted_parent_tid = NULL WHERE tid = 1002`);
    await f.conn.run(
      `INSERT INTO ecdysis_taxon (tid, rank, name, status, accepted_tid, parent_tid, admitted_parent_tid, fetched_on)
       VALUES (3002, 'species', 'Bombus sonorus', 'accepted', 3002, 1001, 1001, DATE '2026-12-08')`,
    );
    const before = await animalCount(f);
    const rec = { fileName: "x.xlsx", uploadedAt: new Date(), sheet: "specimens", now: new Date(), uploadId: 1 };
    await expect(
      f.db.transaction().execute(async (trx) => {
        if (!(await recordWithAdoptions(trx, plan.lines, rec))) throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await animalCount(f)).toBe(before);
    expect(await written(f)).toEqual([]);
  });

  it("uses the node someone else added in the meantime, when exactly one spells the name", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const parsed = await planUpload(f.db, edited(await f.file(), [expertSays(f, "Bombus sonorus")]), { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    await f.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Bombus sonorus', entity_id FROM animal WHERE scientific_name = 'Bombus'`);
    const rec = { fileName: "x.xlsx", uploadedAt: new Date(), sheet: "specimens", now: new Date(), uploadId: 1 };
    expect(await f.db.transaction().execute((trx) => recordWithAdoptions(trx, plan.lines, rec))).toBe(true);
    expect(await rows(f.conn, "SELECT count(*) FROM animal WHERE scientific_name = 'Bombus sonorus'")).toEqual([[1n]]);
    expect(await written(f)).toEqual([[String(f.ids.a2), "Bombus sonorus", "true"]]);
  });

  it("rolls the new nodes back with the rest when recording is refused", async () => {
    const f = await withEcdysis();
    await person(f, "Ed Expert", true);
    const parsed = await planUpload(f.db, edited(await f.file(), [expertSays(f, "Bombus sonorus")]), { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    // An expert's determination arrives on the specimen after the plan, so the expert's columns the plan was worked out against have changed.
    await f.conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id, determiner_name, verbatim_identification, sex, determined_on)
       SELECT ${f.ids.a2}, a.entity_id, true, 'worksheet_import', p.entity_id, 'Ed Expert', 'Bombus', 'female', DATE '2024-05-03'
       FROM animal a, person p WHERE a.scientific_name = 'Bombus' AND p.display_name = 'Ed Expert'`,
    );
    const before = await animalCount(f);
    const rec = { fileName: "x.xlsx", uploadedAt: new Date(), sheet: "specimens", now: new Date(), uploadId: 1 };
    await expect(
      f.db.transaction().execute(async (trx) => {
        const done = await recordWithAdoptions(trx, plan.lines, rec);
        if (!done) throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(await animalCount(f)).toBe(before);
  });
});
