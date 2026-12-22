import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { NOTE_COLUMN, SPECIMENS_LAYOUT, planUpload } from "../src/app/upload-plan.js";
import { determinationPlan, recordDeterminations } from "../src/app/upload-determinations.js";
import { ALL, EMPTY_QUERY, SPECIMEN_CSV_HEADER, STAFF_READER, STAFF_VOLUNTEER_COLUMNS, hostNamesOnce, listSpecimens, specimenVersion } from "../src/app/listings.js";
import { CURRENT_SEASON, markEveryName, rows } from "./helpers.js";
import { UPLOAD_TODAY, edited, matrixOf, uploadFixture, type UploadFixture } from "./upload-fixture.js";

/**
 * The staff specimens file shows two determinations for each specimen, the expert's in the Darwin Core block and the volunteer's
 * in columns that begin with `volunteer`, and its upload reads both (beeline-rzpu). The fixture (test/upload-fixture.ts): a1 holds an
 * Ecdysis identification by a name staff have no person for, which counts as an expert's; a2 holds none; a3 and b1 hold a determination that does not.
 */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const p = en.uploads.page;
const n = en.uploads.notes;
const IN = (month: string) => `${CURRENT_SEASON}-${month}`;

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

/** A determination straight into the store, for a fixture specimen. */
async function determine(
  f: UploadFixture,
  specimen: number,
  d: { name?: string; channel: string; expert: boolean; by: string; person?: number; sex?: string; at?: string; on?: string; qualifier?: string },
): Promise<number> {
  const [[id]] = (await rows(
    f.conn,
    `INSERT INTO determination (specimen_id, animal_id, qualifier, is_expert, channel, determiner_id, determiner_name, verbatim_identification, sex, determined_on, recorded_at)
     SELECT ${specimen}, entity_id, ${d.qualifier === undefined ? "NULL" : `'${d.qualifier}'`}, ${d.expert}, '${d.channel}', ${d.person ?? "NULL"}, '${d.by}', '${d.name ?? "Bombus vosnesenskii"}',
            ${d.sex === undefined ? "'female'" : `'${d.sex}'`}, DATE '${d.on ?? "2024-05-03"}', TIMESTAMPTZ '${d.at ?? "2026-01-01 00:00:00Z"}'
     FROM animal WHERE scientific_name = '${d.name ?? "Bombus vosnesenskii"}' RETURNING entity_id`,
  )) as [[number]];
  return id;
}

/** Another specimen in the fixture's current sample, with the next field number. */
async function specimen(f: UploadFixture, number: number): Promise<number> {
  const [[id]] = (await rows(f.conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${f.ids.sampleA}, ${number}, 'OBA1${number}') RETURNING entity_id`)) as [[number]];
  return id;
}

/** The staff file as a table: heading to cell, for each specimen id. */
async function table(f: UploadFixture): Promise<Map<string, Record<string, string>>> {
  const m = matrixOf(await f.file());
  const head = m[0]!;
  return new Map(m.slice(1).map((r) => [r[head.indexOf("specimenId")]!, Object.fromEntries(head.map((h, i) => [h, r[i]!]))]));
}

const written = async (f: UploadFixture) =>
  (await rows(f.conn, `SELECT specimen_id, is_expert, determiner_name, sex, caste, qualifier FROM determination WHERE channel = 'worksheet_import' ORDER BY entity_id`)).map((r) => r.map(String));

describe("the download", () => {
  it("has the volunteer's columns after the expert's block, and the CSV does not", async () => {
    const f = await uploadFixture();
    const head = matrixOf(await f.file())[0]!;
    const at = head.indexOf("dateIdentified");
    expect(head.slice(at + 1, at + 6)).toEqual([...STAFF_VOLUNTEER_COLUMNS]);
    expect(head.at(-1)).toBe("volunteerVersion");
    expect(head).not.toContain("identifiedByExpert");
    // The CSV listing, the API and the Darwin Core archive share this header, which has none of them.
    expect(SPECIMEN_CSV_HEADER.filter((c) => c.startsWith("volunteer"))).toEqual([]);
    expect(SPECIMEN_CSV_HEADER).not.toContain("volunteerVersion");
    expect(SPECIMENS_LAYOUT.read).toEqual(expect.arrayContaining([...STAFF_VOLUNTEER_COLUMNS]));
  });

  it("shows an expert's name only, a volunteer's only, both, and neither, each in its own block", async () => {
    const f = await uploadFixture();
    // a1: expert only (the fixture). a3: volunteer only (the fixture). a2: both. A fourth: none.
    await determine(f, f.ids.a2, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", name: "Bombus", sex: "male", on: IN("05-01"), at: "2026-02-01 00:00:00Z" });
    const ed = await person(f, "Ed Expert", true);
    await determine(f, f.ids.a2, { channel: "worksheet_import", expert: true, by: "Ed Expert", person: ed, sex: "female", on: IN("06-01"), at: "2026-01-01 00:00:00Z" });
    const t = await table(f);
    const a1 = t.get(String(f.ids.a1))!;
    expect([a1.scientificName, a1.identifiedBy, a1.volunteerScientificName, a1.volunteerIdentifiedBy]).toEqual(["Bombus vosnesenskii", "Dee Determiner", "", ""]);
    const a3 = t.get(String(f.ids.a3))!;
    expect([a3.scientificName, a3.identifiedBy, a3.volunteerScientificName, a3.volunteerIdentifiedBy, a3.volunteerSex, a3.volunteerDateIdentified]).toEqual(["", "", "Bombus vosnesenskii", "A Volunteer", "female", "2024-05-03"]);
    const a2 = t.get(String(f.ids.a2))!;
    // The expert is older than the volunteer, and still the expert block: the record is an expert's, so the block is the record.
    expect([a2.scientificName, a2.identifiedBy, a2.sex, a2.dateIdentified]).toEqual(["Bombus vosnesenskii", "Ed Expert", "female", IN("06-01")]);
    expect([a2.volunteerScientificName, a2.volunteerIdentifiedBy, a2.volunteerSex, a2.volunteerDateIdentified]).toEqual(["Bombus", "Vi Volunteer", "male", IN("05-01")]);
    const none = await specimen(f, 7);
    const again = (await table(f)).get(String(none))!;
    expect([again.scientificName, again.volunteerScientificName]).toEqual(["", ""]);
  });

  it("puts an Ecdysis identification that Ecdysis called an expert's by an unmarked person in the expert block, as the record", async () => {
    const f = await uploadFixture();
    const pat = await person(f, "Pat Plain");
    const s = await specimen(f, 8);
    await determine(f, s, { channel: "ecdysis_import", expert: true, by: "Pat Plain", person: pat, name: "Bombus" });
    await determine(f, s, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", at: "2026-03-01 00:00:00Z" });
    const row = (await table(f)).get(String(s))!;
    expect([row.scientificName, row.identifiedBy]).toEqual(["Bombus", "Pat Plain"]);
    expect([row.volunteerScientificName, row.volunteerIdentifiedBy]).toEqual(["Bombus vosnesenskii", "Vi Volunteer"]);
    const [[record]] = (await rows(f.conn, `SELECT determiner_name FROM determination_of_record WHERE specimen_id = ${s}`)) as [[string]];
    expect(record).toBe("Pat Plain");
  });

  it("orders the volunteer's names as the Determination cell does: a name the old Beeline's expert field outranks is last", async () => {
    const f = await uploadFixture();
    const s = await specimen(f, 9);
    // The old Beeline's expert field, its volunteer field (recorded later, so outranked), and an earlier worksheet name.
    await determine(f, s, { channel: "legacy_import", expert: true, by: "Old Expert", name: "Bombus", at: "2026-01-01 00:00:00Z" });
    await determine(f, s, { channel: "legacy_import", expert: false, by: "Old Volunteer", name: "Bombus vosnesenskii", at: "2026-06-01 00:00:00Z" });
    await determine(f, s, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", name: "Bombus", at: "2026-02-01 00:00:00Z" });
    const row = (await table(f)).get(String(s))!;
    expect([row.scientificName, row.identifiedBy]).toEqual(["Bombus", "Old Expert"]);
    expect([row.volunteerScientificName, row.volunteerIdentifiedBy]).toEqual(["Bombus", "Vi Volunteer"]);
  });
});

describe("the volunteer's columns", () => {
  it("record a new determination that does not count as an expert's, credited to the person named", async () => {
    const f = await uploadFixture();
    await person(f, "Pat Plain");
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { volunteerScientificName: "Bombus", volunteerSex: "male", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("08") } }]);
    const { href, digest, html } = await preview(f, bytes);
    expect(html).toContain(p.determinationsBy(1, "Pat Plain", false));
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a2))).toContain(n.willRecord("Bombus", n.detail("Pat Plain", false, IN("08"))));
    // Not an edit of the expert's: nothing is said about it counting as a volunteer's.
    expect(notes.get(String(f.ids.a2))).not.toContain(n.willCountAsVolunteers("Pat Plain"));
    await record(f, href, digest!);
    expect(await written(f)).toEqual([[String(f.ids.a2), "false", "Pat Plain", "male", "null", "null"]]);
    // The expert's columns still show nothing, and the volunteer's show what was typed.
    const row = (await table(f)).get(String(f.ids.a2))!;
    expect([row.scientificName, row.volunteerScientificName, row.volunteerIdentifiedBy]).toEqual(["", "Bombus", "Pat Plain"]);
  });

  it("change a volunteer's determination without touching the expert's", async () => {
    const f = await uploadFixture();
    // a3's volunteer determination is by a name; correct its sex and keep the rest.
    const bytes = edited(await f.file(), [{ id: f.ids.a3, set: { volunteerSex: "male" } }]);
    const { href, digest } = await preview(f, bytes);
    await record(f, href, digest!);
    expect(await written(f)).toEqual([[String(f.ids.a3), "false", "A Volunteer", "male", "null", "null"]]);
    const row = (await table(f)).get(String(f.ids.a3))!;
    expect([row.volunteerSex, row.scientificName]).toEqual(["male", ""]);
  });

  it("are held, in words, where the person named is marked as an expert for the name", async () => {
    const f = await uploadFixture();
    await person(f, "Ed Expert", true);
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { volunteerScientificName: "Bombus", volunteerIdentifiedBy: "Ed Expert", volunteerDateIdentified: IN("08") } }]);
    const { href, digest, html } = await preview(f, bytes);
    expect(digest).toBeNull();
    expect(html).not.toContain(p.determinationsRecord(1));
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a2))).toContain(n.cantUse(n.reason.volunteer_named_expert!.replace("{name}", "Ed Expert")));
    expect(await written(f)).toEqual([]);
  });
});

describe("the expert's columns", () => {
  it("record as today, an expert's where the determiner is marked, and the preview says where one is not", async () => {
    const f = await uploadFixture();
    await person(f, "Ed Expert", true);
    await person(f, "Pat Plain");
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Ed Expert", dateIdentified: IN("08") } },
      { id: f.ids.a3, set: { scientificName: "Bombus", identifiedBy: "Pat Plain", dateIdentified: IN("08") } },
    ]);
    const { href, digest, html } = await preview(f, bytes);
    expect(html).toContain(p.determinationsBy(1, "Ed Expert", true));
    expect(html).toContain(p.determinationsBy(1, "Pat Plain", false));
    const notes = await notesOf(f, href);
    expect(notes.get(String(f.ids.a2))).not.toContain(n.willCountAsVolunteers("Ed Expert"));
    expect(notes.get(String(f.ids.a3))).toContain(n.willCountAsVolunteers("Pat Plain"));
    await record(f, href, digest!);
    expect((await written(f)).map((r) => [r[0], r[1], r[2]])).toEqual([
      [String(f.ids.a2), "true", "Ed Expert"],
      [String(f.ids.a3), "false", "Pat Plain"],
    ]);
  });
});

describe("a file loaded again", () => {
  it("records nothing, whichever block was edited and wherever the determination landed", async () => {
    const f = await uploadFixture();
    await person(f, "Pat Plain");
    const bytes = edited(await f.file(), [
      // A volunteer's name, and an expert-block edit by a person who is not marked, which lands in the volunteer block.
      { id: f.ids.a2, set: { volunteerScientificName: "Bombus", volunteerIdentifiedBy: "Pat Plain", volunteerDateIdentified: IN("08") } },
      { id: f.ids.a1, set: { sex: "male", identifiedBy: "Pat Plain", dateIdentified: IN("09") } },
    ]);
    const first = await preview(f, bytes);
    expect(first.digest).not.toBeNull();
    await record(f, first.href, first.digest!);
    expect(await written(f)).toHaveLength(2);
    const again = await preview(f, bytes);
    // Held neither: the file is stale for a1's volunteer cells, and says nothing a determination does not already say.
    expect(again.digest).toBeNull();
    expect(again.html).not.toContain(p.determinationsRecord(1));
    expect(await written(f)).toHaveLength(2);
    const notes = await notesOf(f, again.href);
    expect(notes.get(String(f.ids.a2))).not.toContain(n.cantUse(""));
  });
});

describe("each block is checked against its own determination", () => {
  it("takes a stale volunteer row that still says what a determination says, even where its date is before the collecting (beeline-ll0i)", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [{ id: f.ids.a3, set: { volunteerIdentifiedBy: "Sam Staff", volunteerDateIdentified: "2024-05-04" } }]);
    const [[sam]] = (await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Sam Staff'`)) as [[number]];
    await determine(f, f.ids.a3, { channel: "worksheet_import", expert: false, by: "Sam Staff", person: sam, on: "2024-05-04", at: "2030-01-01 00:00:00Z" });
    await determine(f, f.ids.a3, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", name: "Bombus", on: "2024-06-01", at: "2031-01-01 00:00:00Z" });
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    expect(parsed.plan.held.map((h) => h.reason)).toEqual(["specimen_changed_since"]);
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines).toEqual([]);
    expect(plan.plan.held).toEqual([]);
  });

  it("takes a stale volunteer row that still says what a determination says, even where its date is left as downloaded (beeline-ll0i)", async () => {
    const f = await uploadFixture();
    // The editor gives a3 a new identifier and leaves the date as it was, which on its own is held as date_unsaid.
    const bytes = edited(await f.file(), [{ id: f.ids.a3, set: { volunteerIdentifiedBy: "Sam Staff" } }]);
    // Then the same determination reaches Beeline another way (the file was loaded once before, say), and another follows it.
    const [[sam]] = (await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Sam Staff'`)) as [[number]];
    await determine(f, f.ids.a3, { channel: "worksheet_import", expert: false, by: "Sam Staff", person: sam, on: "2024-05-03", at: "2030-01-01 00:00:00Z" });
    // A later one by someone else is what the volunteer block shows now, so the file's cells differ from it as well as from the version.
    await determine(f, f.ids.a3, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", name: "Bombus", on: "2024-06-01", at: "2031-01-01 00:00:00Z" });
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    expect(parsed.plan.held.map((h) => h.reason)).toEqual(["specimen_changed_since"]);
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines).toEqual([]);
    expect(plan.plan.held).toEqual([]);
  });

  it("does not hold an expert edit because a volunteer's name arrived after the download", async () => {
    const f = await uploadFixture();
    await person(f, "Ed Expert", true);
    const file = await f.file();
    // After the file was downloaded, a new volunteer name for a1, whose expert block is unchanged.
    await determine(f, f.ids.a1, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", name: "Bombus", at: "2030-01-01 00:00:00Z" });
    // An edit that counts as an expert's replaces nothing in the volunteer block.
    const bytes = edited(file, [{ id: f.ids.a1, set: { sex: "male", identifiedBy: "Ed Expert", dateIdentified: IN("08") } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines.map((l) => [l.specimenId, l.block, l.sex, l.isExpert])).toEqual([[f.ids.a1, "expert", "male", true]]);
    expect(plan.plan.held.filter((h) => h.reason === "specimen_changed_since" && h.unit === "determination")).toEqual([]);
  });

  it("holds an expert-column edit that will count as a volunteer's when a volunteer name arrived after the download, and records it when none did", async () => {
    const f = await uploadFixture();
    const file = await f.file();
    await determine(f, f.ids.a1, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", name: "Bombus", at: "2030-01-01 00:00:00Z" });
    // a1's expert block is by Dee, who is not marked: a sex correction would be recorded as a volunteer's and replace Vi's name.
    const bytes = edited(file, [{ id: f.ids.a1, set: { sex: "male" } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines).toEqual([]);
    expect(plan.plan.held.map((h) => [h.reason, h.unit])).toEqual([["determination_changed_since", "determination"]]);
    // The same edit of a file downloaded after Vi's name is recorded.
    const fresh = edited(await f.file(), [{ id: f.ids.a1, set: { sex: "male" } }]);
    const again = await planUpload(f.db, fresh, { today: UPLOAD_TODAY });
    if (!again.ok) throw new Error("refused");
    expect((await determinationPlan(f.db, again.plan)).lines.map((l) => l.specimenId)).toEqual([f.ids.a1]);
  });

  it("refuses to record such a line, in the transaction, when the volunteer block moved after the plan", async () => {
    const f = await uploadFixture();
    const parsed = await planUpload(f.db, edited(await f.file(), [{ id: f.ids.a1, set: { sex: "male" } }]), { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines).toHaveLength(1);
    await determine(f, f.ids.a1, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", name: "Bombus", at: "2030-01-01 00:00:00Z" });
    const rec = { fileName: "x.xlsx", uploadedAt: new Date(), sheet: "specimens", now: new Date(), uploadId: 1 };
    expect(await f.db.transaction().execute((trx) => recordDeterminations(trx, plan.lines, rec))).toBe(false);
  });

  it("does not hold a volunteer edit because an expert's name arrived after the download", async () => {
    const f = await uploadFixture();
    const file = await f.file();
    const ed = await person(f, "Ed Expert", true);
    await determine(f, f.ids.a3, { channel: "worksheet_import", expert: true, by: "Ed Expert", person: ed, name: "Bombus", at: "2026-12-01 00:00:00Z" });
    const bytes = edited(file, [{ id: f.ids.a3, set: { volunteerSex: "male" } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines.map((l) => [l.specimenId, l.block, l.sex])).toEqual([[f.ids.a3, "volunteer", "male"]]);
  });

  it("holds an edit to a block whose own determination changed since the download", async () => {
    const f = await uploadFixture();
    const file = await f.file();
    await determine(f, f.ids.a3, { channel: "worksheet_import", expert: false, by: "Vi Volunteer", name: "Bombus", at: "2030-01-01 00:00:00Z" });
    const bytes = edited(file, [{ id: f.ids.a3, set: { volunteerSex: "male" } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines).toEqual([]);
    expect(plan.plan.held.map((h) => [h.reason, h.unit])).toEqual([["specimen_changed_since", "volunteer_determination"]]);
  });

  it("holds a file downloaded before the volunteer columns existed, whose version was made from the determination of record", async () => {
    const f = await uploadFixture();
    // a3's record is a volunteer's, which the expert block no longer shows: the old file's version is not the one the file would write now.
    const page = await listSpecimens(f.db, { ...EMPTY_QUERY, scope: ALL }, 0, STAFF_READER, { limit: 100, offset: 0, withTotal: false, hostNames: await hostNamesOnce(f.db)() });
    const oldVersion = specimenVersion(page.rows.find((r) => r.specimen_id === f.ids.a3)!);
    const old = edited(await f.file(), [{ id: f.ids.a3, set: { scientificName: "Bombus", specimenVersion: oldVersion } }], { dropColumns: [...STAFF_VOLUNTEER_COLUMNS, "volunteerVersion"] });
    const parsed = await planUpload(f.db, old, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    expect(parsed.plan.held.map((h) => [h.reason, h.unit])).toEqual([["specimen_changed_since", "determination"]]);
  });
});

describe("one row, two blocks", () => {
  it("records the same determination typed in both blocks once", async () => {
    const f = await uploadFixture();
    await person(f, "Pat Plain");
    const typed = { Name: "Bombus", By: "Pat Plain", Date: IN("08") };
    const bytes = edited(await f.file(), [
      {
        id: f.ids.a2,
        set: {
          scientificName: typed.Name, identifiedBy: typed.By, dateIdentified: typed.Date,
          volunteerScientificName: typed.Name, volunteerIdentifiedBy: typed.By, volunteerDateIdentified: typed.Date,
        },
      },
    ]);
    const { href, digest } = await preview(f, bytes);
    expect(digest).not.toBeNull();
    await record(f, href, digest!);
    expect(await written(f)).toEqual([[String(f.ids.a2), "false", "Pat Plain", "null", "null", "null"]]);
  });

  it("names the volunteer's columns in a hold on the volunteer's cells", async () => {
    const f = await uploadFixture();
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { volunteerScientificName: "Bombus", volunteerDateIdentified: IN("08") } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.plan.held.map((h) => [h.reason, h.unit, h.column])).toEqual([["determiner_unknown", "volunteer_determination", "volunteerIdentifiedBy"]]);
    const { href } = await preview(f, bytes);
    const note = (await notesOf(f, href)).get(String(f.ids.a2))!;
    expect(note).toContain("volunteerIdentifiedBy");
    expect(note).not.toMatch(/\bidentifiedBy\b/);
  });

  it("says, after applying, that the block that was held was not recorded, and counts the row as one that cannot be used", async () => {
    const f = await uploadFixture();
    await person(f, "Ed Expert", true);
    const bytes = edited(await f.file(), [
      { id: f.ids.a2, set: { scientificName: "Bombus", identifiedBy: "Ed Expert", dateIdentified: IN("08"), volunteerScientificName: "Bombus", volunteerIdentifiedBy: "Nobody Known", volunteerDateIdentified: IN("08") } },
    ]);
    const { href, digest } = await preview(f, bytes);
    await record(f, href, digest!);
    const note = (await notesOf(f, href)).get(String(f.ids.a2))!;
    expect(note).toContain("Recorded:");
    expect(note).toContain(n.notRecorded(n.determinerUnknown("Nobody Known").replace("identifiedBy", "volunteerIdentifiedBy")));
    expect(await written(f)).toHaveLength(1);
  });
});

describe("a block that was empty when the file was downloaded", () => {
  it("is not an edit when an expert's determination arrives after the download, and only the volunteer's sex is changed", async () => {
    const f = await uploadFixture();
    const ed = await person(f, "Ed Expert", true);
    const file = await f.file();
    await determine(f, f.ids.a3, { channel: "worksheet_import", expert: true, by: "Ed Expert", person: ed, name: "Bombus", at: "2030-01-01 00:00:00Z" });
    const bytes = edited(file, [{ id: f.ids.a3, set: { volunteerSex: "male" } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    expect(parsed.plan.held).toEqual([]);
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines.map((l) => [l.specimenId, l.block, l.sex])).toEqual([[f.ids.a3, "volunteer", "male"]]);
  });

  it("is still not an edit when the disposition changed too since the download", async () => {
    const f = await uploadFixture();
    const ed = await person(f, "Ed Expert", true);
    const file = await f.file();
    await determine(f, f.ids.a3, { channel: "worksheet_import", expert: true, by: "Ed Expert", person: ed, name: "Bombus", at: "2030-01-01 00:00:00Z" });
    await f.conn.run(
      `INSERT INTO specimen_disposition (specimen_id, disposition, remarks, stated_by, stated_on, source) VALUES (${f.ids.a3}, 'in collection', 'Pin in box 7.', 'Inez Inventory', DATE '2026-11-03', 'inventory.xlsx')`,
    );
    const bytes = edited(file, [{ id: f.ids.a3, set: { volunteerSex: "male" } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    expect(parsed.plan.held.map((h) => h.reason)).not.toContain("name_blank");
    const plan = await determinationPlan(f.db, parsed.plan);
    expect(plan.lines.map((l) => [l.specimenId, l.block, l.sex])).toEqual([[f.ids.a3, "volunteer", "male"]]);
  });

  it("still holds a file that clears a block that had a name", async () => {
    const f = await uploadFixture();
    const cleared = { scientificName: "", sex: "", identifiedBy: "", dateIdentified: "" };
    const parsed = await planUpload(f.db, edited(await f.file(), [{ id: f.ids.a1, set: cleared }]), { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    expect(parsed.plan.held.map((h) => [h.reason, h.unit])).toEqual([["name_blank", "determination"]]);
  });
});

describe("names written in the volunteer's column", () => {
  const withTree = async (f: UploadFixture) => {
    await f.conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Lasioglossum')`);
    await f.conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'subgenus', 'Lasioglossum (Dialictus)', entity_id FROM animal WHERE scientific_name = 'Lasioglossum'`);
    return f;
  };
  const planOf = async (f: UploadFixture, set: Record<string, string>) => {
    const bytes = edited(await f.file(), [{ id: f.ids.a2, set: { volunteerIdentifiedBy: "Sam Staff", volunteerDateIdentified: IN("08"), ...set } }]);
    const parsed = await planUpload(f.db, bytes, { today: UPLOAD_TODAY });
    if (!parsed.ok) throw new Error("refused");
    return determinationPlan(f.db, parsed.plan);
  };

  it("holds a name written with a qualifier, since a volunteer's determination has none", async () => {
    const f = await withTree(await uploadFixture());
    const dets = await planOf(f, { volunteerScientificName: "Bombus cf. vosnesenskii" });
    expect(dets.lines).toEqual([]);
    expect(dets.plan.held.map((h) => [h.reason, h.unit, h.column])).toEqual([["volunteer_name_qualifier", "volunteer_determination", "volunteerScientificName"]]);
  });

  it("records 'Genus (Subgenus) sp.' at the subgenus", async () => {
    const f = await withTree(await uploadFixture());
    const dets = await planOf(f, { volunteerScientificName: "Lasioglossum (Dialictus) sp." });
    expect(dets.plan.held).toEqual([]);
    expect(dets.lines.map((l) => [l.name, l.qualifier, l.block])).toEqual([["Lasioglossum (Dialictus)", null, "volunteer"]]);
  });
});
