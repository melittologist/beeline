import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { planUpload } from "../src/app/upload-plan.js";
import { determinationPlan } from "../src/app/upload-determinations.js";
import { CURRENT_SEASON, rows } from "./helpers.js";
import { UPLOAD_TODAY, edited, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * The scientificName cell of a staff member's specimens file is read as a written name (src/scientific-name.ts, beeline-vgu9),
 * then resolved to one node of the tree (src/app/staff-name.ts). The fixture's tree has Bombus and Bombus vosnesenskii.
 */
const describe = describeInOrder.concurrent;
const n = en.uploads.notes;
const IN = (month: string) => `${CURRENT_SEASON}-${month}`;

/** The tree, with the subgenus, the genus and the species these tests name added. */
async function withTree(f: UploadFixture) {
  await f.conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Lasioglossum')`);
  await f.conn.run(
    `INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'subgenus', 'Lasioglossum (Dialictus)', entity_id FROM animal WHERE scientific_name = 'Lasioglossum'`,
  );
  await f.conn.run(
    `INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Lasioglossum tenax', entity_id FROM animal WHERE scientific_name = 'Lasioglossum'`,
  );
  await f.conn.run(
    `INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Lasioglossum desertorum', entity_id FROM animal WHERE scientific_name = 'Lasioglossum'`,
  );
  return f;
}

/** a2 has no determination: a name, who gave it and when is what a new one needs. */
const nameA2 = async (f: UploadFixture, set: Record<string, string>) =>
  edited(await f.file(), [{ id: f.ids.a2, set: { identifiedBy: "Sam Staff", dateIdentified: IN("08"), ...set } }]);

async function planOf(f: UploadFixture, bytes: Uint8Array) {
  const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
  if (!parsed.ok) throw new Error("refused");
  return determinationPlan(f.db, parsed.plan);
}

/** What the name became: the node's name and the qualifier, or the hold's reason. */
async function outcome(f: UploadFixture, set: Record<string, string>) {
  const dets = await planOf(f, await nameA2(f, set));
  if (dets.lines.length === 1) {
    const [[name]] = (await rows(f.conn, `SELECT scientific_name FROM animal WHERE entity_id = ${dets.lines[0]!.animalId}`)) as [[string]];
    return { name, qualifier: dets.lines[0]!.qualifier, verbatim: dets.lines[0]!.verbatim };
  }
  return { held: dets.plan.held.map((h) => h.reason) };
}

describe("a staff member's written names", () => {
  it("records 'Genus sp.' as a genus determination", async () => {
    const f = await withTree(await uploadFixture());
    expect(await outcome(f, { scientificName: "Lasioglossum sp." })).toEqual({ name: "Lasioglossum", qualifier: null, verbatim: "Lasioglossum sp." });
  });

  it("reads a subgenus written in brackets, for a determination at the subgenus and for a species of it", async () => {
    const f = await withTree(await uploadFixture());
    expect(await outcome(f, { scientificName: "Lasioglossum (Dialictus) sp." })).toMatchObject({ name: "Lasioglossum (Dialictus)" });
    expect(await outcome(f, { scientificName: "Lasioglossum (Dialictus) tenax" })).toMatchObject({ name: "Lasioglossum tenax" });
  });

  it("fills the qualifier from one written inside the name, and folds the case of the epithet", async () => {
    const f = await withTree(await uploadFixture());
    expect(await outcome(f, { scientificName: "Lasioglossum nr. Desertorum" })).toEqual({
      name: "Lasioglossum desertorum",
      qualifier: "nr.",
      verbatim: "Lasioglossum nr. Desertorum",
    });
    expect(await outcome(f, { scientificName: "Bombus c.f. vosnesenskii" })).toMatchObject({ name: "Bombus vosnesenskii", qualifier: "cf." });
  });

  it("takes the qualifier column when it says the same, and holds when the two say different things", async () => {
    const f = await withTree(await uploadFixture());
    expect(await outcome(f, { scientificName: "Bombus cf. vosnesenskii", identificationQualifier: "cf." })).toMatchObject({ qualifier: "cf." });
    expect(await outcome(f, { scientificName: "Bombus cf. vosnesenskii", identificationQualifier: "aff." })).toEqual({ held: ["staff_qualifier_disagrees"] });
    // A blank cell leaves the name's qualifier to stand.
    expect(await outcome(f, { scientificName: "Bombus cf. vosnesenskii", identificationQualifier: "" })).toMatchObject({ qualifier: "cf." });
  });

  it("holds an either-or name, a species group and an uncertain name, each with its own words", async () => {
    const f = await withTree(await uploadFixture());
    expect(await outcome(f, { scientificName: "Bombus vosnesenskii / bifarius" })).toEqual({ held: ["staff_name_either_or"] });
    expect(await outcome(f, { scientificName: "Bombus vosnesenskii Group" })).toEqual({ held: ["staff_name_species_group"] });
    expect(await outcome(f, { scientificName: "Bombus vosnesenskii?" })).toEqual({ held: ["staff_name_uncertain"] });
    expect(await outcome(f, { scientificName: "Bombus sp. 3" })).toEqual({ held: ["staff_name_morphospecies"] });
    const f2 = await withTree(await uploadFixture());
    const dets = await planOf(f2, await nameA2(f2, { scientificName: "Bombus vosnesenskii or bifarius" }));
    expect(dets.plan.held.map((h) => h.reason)).toEqual(["staff_name_either_or"]);
    expect(en.uploads.notes.reason.staff_name_either_or).toMatch(/two epithets/);
  });

  it("holds a subspecies the tree lacks, and does not file it at its species", async () => {
    const f = await withTree(await uploadFixture());
    expect(await outcome(f, { scientificName: "Bombus vosnesenskii ssp. Pallidus" })).toEqual({ held: ["staff_subspecies_unknown"] });
    await f.conn.run(
      `INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'subspecies', 'Bombus vosnesenskii pallidus', entity_id FROM animal WHERE scientific_name = 'Bombus vosnesenskii'`,
    );
    expect(await outcome(f, { scientificName: "Bombus vosnesenskii ssp. Pallidus" })).toMatchObject({ name: "Bombus vosnesenskii pallidus" });
  });

  it("holds a name the tree lacks, and never guesses at a misspelt genus unless the alias file has it", async () => {
    const f = await withTree(await uploadFixture());
    expect(await outcome(f, { scientificName: "Meachile fidelis" })).toEqual({ held: ["staff_name_unknown"] });
    // taxon-aliases.csv has Lassioglossum for Lasioglossum.
    expect(await outcome(f, { scientificName: "Lassioglossum tenax" })).toMatchObject({ name: "Lasioglossum tenax" });
    expect(await outcome(f, { scientificName: "Lassioglossum (Dialictus) sp." })).toMatchObject({ name: "Lasioglossum (Dialictus)" });
  });

  it("still records a name the tree holds exactly as written, as before", async () => {
    const f = await withTree(await uploadFixture());
    expect(await outcome(f, { scientificName: "Bombus vosnesenskii" })).toEqual({ name: "Bombus vosnesenskii", qualifier: null, verbatim: "Bombus vosnesenskii" });
    expect(await outcome(f, { scientificName: "Lasioglossum (Dialictus)" })).toMatchObject({ name: "Lasioglossum (Dialictus)" });
  });

  it("says a held name's reason in the row's note, in words", async () => {
    const f = await withTree(await uploadFixture());
    expect(n.reason.staff_name_not_a_bee).toMatch(/isn't the scientific name of a bee/);
    expect(await outcome(f, { scientificName: "Wasp" })).toEqual({ held: ["staff_name_not_a_bee"] });
  });
});
