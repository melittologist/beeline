import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { applyPending } from "../src/app/samples-upload-apply.js";
import { splitName } from "../src/app/samples-upload-collectors.js";
import { planSamples, type SamplesPlan } from "../src/app/samples-upload-plan.js";
import { SAMPLES_LAYOUT, parseUpload } from "../src/app/upload-plan.js";
import { findName, readPeople } from "../src/collector-match.js";
import { recordSampleChanges } from "../src/sample-change.js";
import { duckdbReader } from "../src/person-change.js";
import { CURRENT_SEASON, rows } from "./helpers.js";
import { UPLOAD_TODAY, edited, everyProgramConfirmed, uploadFixture, type UploadFixture } from "./upload-fixture.js";
import type { TestCell } from "./workbook.js";

/** Collectors a samples file names that Beeline doesn't know, added from the preview (beeline-kgyd.4.13). Each test has a store of its own. */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ready = {
  fieldNumber: "OBAS-00011",
  recordedBy: "Vera Volunteer",
  eventDate: `${CURRENT_SEASON}-07-10`,
  samplingProtocol: "vane trap",
  trapCount: "6",
  specimenCount: "2",
  decimalLatitude: "44.5",
  decimalLongitude: "-123.2",
  coordinateUncertaintyInMeters: "50",
  countryCode: "US",
  stateProvince: "OR",
  county: "Benton",
  locality: "Fir Butte",
};
// A kilometre apart, so that rows of one file are not held as look-alikes of one another.
const newRow = (n: number, over: Record<string, TestCell> = {}) => ({ ...ready, fieldNumber: `OBAS-${String(10 + n).padStart(5, "0")}`, decimalLatitude: String(44.5 + n * 0.01), ...over });
const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const download = async (f: UploadFixture) => new Uint8Array(await (await f.app.request("/samples.xlsx?scope=all")).arrayBuffer());
const fileOf = async (f: UploadFixture, added: Array<Record<string, TestCell>>) => edited(await download(f), [], { idColumn: "sampleId", addRows: added });
const parsedOf = async (bytes: Uint8Array) => {
  const p = await parseUpload(bytes, { inThread: true }, SAMPLES_LAYOUT);
  if (!p.ok) throw new Error(`refused: ${p.refusal}`);
  return p.upload;
};
const plan = async (f: UploadFixture, added: Array<Record<string, TestCell>>, options: Parameters<typeof planSamples>[3] = {}): Promise<SamplesPlan> =>
  planSamples(f.db, f.conn, await parsedOf(await fileOf(f, added)), { today: UPLOAD_TODAY, obasChecked: true, ...options });
const newRows = (p: SamplesPlan) => p.rows.filter((r) => r.kind === "new");

const upload = async (f: UploadFixture, added: Array<Record<string, TestCell>>) => {
  const body = new FormData();
  body.set("file", new File([(await fileOf(f, added)) as BlobPart], "samples.xlsx", { type: XLSX }));
  const res = await f.app.request("/samples/upload", { method: "POST", headers: { origin: ORIGIN }, body });
  expect(res.status).toBe(303);
  const location = res.headers.get("location")!;
  return { location, id: Number(/\/uploads\/(\d+)/.exec(location)![1]) };
};
const pageOf = async (f: UploadFixture, location: string) => (await f.app.request(location)).text();
const digestOf = (html: string) => /name="digest" value="([0-9a-f]+)"/.exec(html)![1]!;

type Choices = { add?: Array<[key: string, given: string, family: string]>; existing?: Array<[key: string, id: string]> };
const addPeople = (f: UploadFixture, location: string, choices: Choices) => {
  const body = new FormData();
  for (const [key, given, family] of choices.add ?? []) {
    body.append("add", key);
    body.set(`given:${key}`, given);
    body.set(`family:${key}`, family);
  }
  for (const [key, id] of choices.existing ?? []) body.set(`existing:${key}`, id);
  return f.app.request(`${location}/add-collectors`, { method: "POST", headers: { origin: ORIGIN }, body });
};
const apply = async (f: UploadFixture, location: string, digest: string) => {
  const body = new FormData();
  body.set("confirm_elsewhere", await everyProgramConfirmed(f));
  body.set("digest", digest);
  body.set("obas", "1");
  return f.app.request(`${location}/apply-samples`, { method: "POST", headers: { origin: ORIGIN }, body });
};
const personNamed = (f: UploadFixture, name: string) => rows(f.conn, `SELECT entity_id, given_name, family_name FROM person WHERE display_name = '${name}'`);
const countPeople = async (f: UploadFixture) => Number((await rows(f.conn, `SELECT count(*) FROM person`))[0]![0]);
const links = (f: UploadFixture) => rows(f.conn, `SELECT name_key, person_id, created FROM upload_collector ORDER BY name_key`);
const legacyTable = (f: UploadFixture, names: Array<[string, number]>) =>
  f.conn.run(`CREATE TABLE legacy_person_name (name TEXT, name_key TEXT, person_id INTEGER); INSERT INTO legacy_person_name VALUES ${names.map(([n, id]) => `('${n}', '', ${id})`).join(", ")}`);

describe("splitting a name to fill in the form", () => {
  it("takes the last word as the family name, and reads Family, Given the other way round", () => {
    expect(splitName("Zed Zebra")).toEqual({ given: "Zed", family: "Zebra" });
    expect(splitName("Mary Jo  Zebra")).toEqual({ given: "Mary Jo", family: "Zebra" });
    expect(splitName("Zebra, Zed")).toEqual({ given: "Zed", family: "Zebra" });
    expect(splitName("Zebra")).toEqual({ given: "", family: "Zebra" });
  });
});

describe("why a name is nobody's", () => {
  it("says so apart from a name two people answer to and a name that is not one", async () => {
    const f = await uploadFixture();
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('Zed Zebra'), ('Zed-Zebra')`);
    const people = await readPeople(f.conn);
    expect(await findName(f.conn, "Nobody Known", people, true)).toMatchObject({ nobody: true });
    expect(await findName(f.conn, "ZED zebra", people, true)).toMatchObject({ nobody: false });
    expect(await findName(f.conn, "?!", people, true)).toMatchObject({ nobody: false });
    expect(await findName(f.conn, "999999", people, true)).toMatchObject({ nobody: false });
    expect(await findName(f.conn, "Vera Volunteer", people, true)).toMatchObject({ person: { person_id: f.volunteer } });
  });
});

describe("the collectors the preview cannot place", () => {
  it("shows each name once for every spelling that folds to it, with the people of that family name and their ids", async () => {
    const f = await uploadFixture();
    await f.conn.run(`INSERT INTO person (display_name, family_name) VALUES ('Zora Zebra', 'Zebra')`);
    const zora = (await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Zora Zebra'`))[0]![0];
    const p = await plan(f, [newRow(1, { recordedBy: "Zed Zebra" }), newRow(2, { recordedBy: "zed  zebra" }), newRow(3, { recordedBy: "Zed-Zebra | Vera Volunteer" })]);
    expect(p.unknownCollectors).toHaveLength(1);
    expect(p.unknownCollectors[0]).toMatchObject({
      key: "zedzebra",
      spellings: ["Zed Zebra", "zed  zebra", "Zed-Zebra"],
      rows: 3,
      addable: true,
      given: "Zed",
      family: "Zebra",
      sameFamily: [{ person_id: Number(zora), display_name: "Zora Zebra" }],
    });
    expect(newRows(p).every((r) => r.create === null)).toBe(true);
    // The row says to add them only because they can be added.
    expect(newRows(p)[0]!.problems[0]!.detail).toBe(en.uploads.notes.collectorNotKnown("Zed Zebra"));
  });

  it("does not offer to add a name two people answer to, or a name that is not one, and the row does not say to", async () => {
    const f = await uploadFixture();
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('Zed Zebra'), ('Zed-Zebra')`);
    const p = await plan(f, [newRow(1, { recordedBy: "ZED zebra" }), newRow(2, { recordedBy: "?!" })]);
    expect(p.unknownCollectors.map((u) => [u.name, u.addable])).toEqual([["?!", false], ["ZED zebra", false]]);
    const [first, second] = newRows(p);
    expect(first!.problems[0]!.detail).toContain("could be any of Zed Zebra, Zed-Zebra");
    expect(first!.problems[0]!.detail).not.toContain("Add them");
    expect(second!.problems[0]!.detail).not.toContain("Add them");
  });

  it("takes the person for a name old Beeline recorded under other capitals and spacing, and says so", async () => {
    const f = await uploadFixture();
    await legacyTable(f, [["Shaw Steinmetz", f.volunteer]]);
    const p = await plan(f, [newRow(1, { recordedBy: "shaw steinmetz" }), newRow(2, { recordedBy: "shaw  steinmetz | Sam Staff" })]);
    expect(p.unknownCollectors).toEqual([]);
    expect(p.foundCollectors.map((x) => [x.name, x.rows, x.person_id])).toEqual([["shaw  steinmetz", 1, f.volunteer], ["shaw steinmetz", 1, f.volunteer]]);
    expect(newRows(p).map((r) => r.problems)).toEqual([[], []]);
    expect(newRows(p).map((r) => r.create!.form.collectors)).toEqual([[String(f.volunteer)], [String(f.volunteer), String(f.staffer)]]);
  });

  it("does not guess when old Beeline recorded one spelling for two people", async () => {
    const f = await uploadFixture();
    await legacyTable(f, [["V. Volunteer", f.volunteer], ["V. Volunteer", f.staffer]]);
    const p = await plan(f, [newRow(1, { recordedBy: "v volunteer" })]);
    expect(p.foundCollectors).toEqual([]);
    expect(p.unknownCollectors).toMatchObject([{ name: "v volunteer", addable: false }]);
    expect(newRows(p)[0]!.create).toBeNull();
  });

  it("is listed on the page to someone who cannot add people, without the form", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    // The upload is another staff member's: this one reads it and cannot apply it.
    await f.conn.run(`UPDATE upload SET uploaded_by = ${f.volunteer} WHERE entity_id = ${id}`);
    const html = await pageOf(f, location);
    expect(html).toContain(esc(en.uploads.page.collectorsHeading));
    expect(html).toContain(esc(en.uploads.page.collectorSpellings("Zed Zebra", 1)));
    expect(html).toContain(esc(en.uploads.page.collectorNotAdded));
    expect(html).not.toContain("add-collectors");
    expect(html).not.toContain('name="add"');
    expect((await addPeople(f, location, { add: [["zedzebra", "Zed", "Zebra"]] })).status).toBe(404);
    expect(await personNamed(f, "Zed Zebra")).toEqual([]);
  });

  it("offers the form to the staff member who uploaded it, with the names filled in and an id box", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    const html = await pageOf(f, location);
    expect(html).toContain(`action="${location}/add-collectors"`);
    expect(html).toContain('name="add" value="zedzebra"');
    expect(html).toContain('name="given:zedzebra" value="Zed"');
    expect(html).toContain('name="family:zedzebra" value="Zebra"');
    expect(html).toContain('name="existing:zedzebra"');
    expect(html).toContain(esc(en.uploads.page.collectorsAddButton));
  });
});

describe("adding the people", () => {
  it("adds a ticked name as a person with the names given, links it, and returns to a preview that reaches them", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "J Zebra" }), newRow(2, { recordedBy: "j  zebra | Vera Volunteer" })]);
    const res = await addPeople(f, location, { add: [["jzebra", "Zedediah", "Zebra"]] });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(location);
    const [[zed, given, family]] = (await personNamed(f, "Zedediah Zebra")) as [[number, string, string]];
    expect([given, family]).toEqual(["Zedediah", "Zebra"]);
    expect(await links(f)).toEqual([["jzebra", zed, true]]);
    expect((await rows(f.conn, `SELECT upload_id, decided_by FROM upload_collector`))[0]).toEqual([id, f.staffer]);
    // The file's words are not the person's, and still reach them.
    const p = await plan(f, [newRow(1, { recordedBy: "J Zebra" }), newRow(2, { recordedBy: "j  zebra | Vera Volunteer" })], { uploadId: id });
    expect(p.unknownCollectors).toEqual([]);
    expect(newRows(p).map((r) => r.problems)).toEqual([[], []]);
    expect(newRows(p)[1]!.create!.form.collectors).toEqual([String(zed), String(f.volunteer)]);
    expect(p.linkedCollectors).toMatchObject([{ key: "jzebra", spellings: ["J Zebra", "j  zebra"], rows: 2, person_id: zed, display_name: "Zedediah Zebra", created: true }]);
    const html = await pageOf(f, location);
    expect(html).toContain(esc(en.uploads.page.collectorsLinkedHeading));
    expect(html).toContain("Zedediah Zebra");
    expect(html).toContain(esc(en.uploads.page.collectorLinkedAdded));
    expect(html).not.toContain('name="add"');
  });

  it("names an existing person by id, without adding anybody", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "V Volunteer" })]);
    const before = await countPeople(f);
    expect((await addPeople(f, location, { existing: [["vvolunteer", String(f.volunteer)]] })).status).toBe(303);
    expect(await countPeople(f)).toBe(before);
    expect(await links(f)).toEqual([["vvolunteer", f.volunteer, false]]);
    const p = await plan(f, [newRow(1, { recordedBy: "V Volunteer" })], { uploadId: id });
    expect(newRows(p)[0]!.create!.form.collectors).toEqual([String(f.volunteer)]);
    const html = await pageOf(f, location);
    expect(html).toContain(esc(en.uploads.page.collectorLinkedExisting));
    expect(html).toContain(esc(en.uploads.page.collectorLinkedId(f.volunteer)));
  });

  it("is safe to submit twice, and to retry after a refusal: each person is added once", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" }), newRow(2, { recordedBy: "Yan Yak" })]);
    // The second name is refused, so the first is not added either.
    const refused = await addPeople(f, location, { add: [["zedzebra", "Zed", "Zebra"], ["yanyak", "Yan", ""]] });
    expect(refused.status).toBe(409);
    expect(await personNamed(f, "Zed Zebra")).toEqual([]);
    expect(await links(f)).toEqual([]);
    const choices = { add: [["zedzebra", "Zed", "Zebra"], ["yanyak", "Yan", "Yak"]] as Array<[string, string, string]> };
    expect((await addPeople(f, location, choices)).status).toBe(303);
    const after = await countPeople(f);
    // The same form again, as a second click or a stale page would send it.
    expect((await addPeople(f, location, choices)).status).toBe(303);
    expect(await countPeople(f)).toBe(after);
    expect(await personNamed(f, "Zed Zebra")).toHaveLength(1);
    expect(await links(f)).toHaveLength(2);
  });

  it("writes nothing and shows which name and why, keeping the choices, when any choice is refused", async () => {
    const f = await uploadFixture();
    await legacyTable(f, [["Verra Volunteerr", f.volunteer]]);
    const { location } = await upload(f, [
      newRow(1, { recordedBy: "Zed Zebra" }),
      newRow(2, { recordedBy: "Blank Part" }),
      newRow(3, { recordedBy: "Twin One" }),
      newRow(4, { recordedBy: "Twin Two" }),
      newRow(5, { recordedBy: "M Mosby" }),
      newRow(6, { recordedBy: "Old Spelling" }),
      newRow(7, { recordedBy: "Bad Id" }),
      newRow(8, { recordedBy: "Both Ways" }),
    ]);
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('Mary Jo Mosby')`);
    const before = await countPeople(f);
    const res = await addPeople(f, location, {
      add: [
        ["zedzebra", "Zed", "Zebra"],
        ["blankpart", "Blank", " "],
        ["twinone", "Tim", "Twin"],
        ["twintwo", "Tim", "Twin"],
        ["mmosby", "MaryJo", "Mosby"],
        ["oldspelling", "Verra", "Volunteerr"],
        ["bothways", "Both", "Ways"],
      ],
      existing: [["badid", "999999"], ["bothways", String(f.volunteer)]],
    });
    expect(res.status).toBe(409);
    const html = await res.text();
    const p = en.uploads.page;
    for (const line of [
      p.collectorRefusedPart("Blank Part"),
      p.collectorRefusedTwice("Twin Two", "Tim Twin"),
      p.collectorRefusedTaken("M Mosby", "MaryJo Mosby"),
      p.collectorRefusedTaken("Old Spelling", "Verra Volunteerr"),
      p.collectorRefusedNotPerson("Bad Id", "999999"),
      p.collectorRefusedBoth("Both Ways"),
    ]) {
      expect(html).toContain(esc(line));
    }
    // The name that was fine is not blamed.
    expect(html).not.toContain(esc(p.collectorRefusedTaken("Zed Zebra", "Zed Zebra")));
    // The choices stay: ticked boxes and what was typed.
    expect(html).toMatch(/name="add" value="zedzebra" checked/);
    expect(html).toContain('name="family:blankpart" value=""');
    expect(html).toContain('name="given:twintwo" value="Tim"');
    expect(html).toContain('name="existing:badid" value="999999"');
    expect(await countPeople(f)).toBe(before + 0);
    expect(await links(f)).toEqual([]);
  });

  it("refuses a name that folds to a person who is here, and one that is not a number as an id", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" }), newRow(2, { recordedBy: "Yan Yak" })]);
    const res = await addPeople(f, location, { add: [["zedzebra", "Vera", "Vol-unteer"]], existing: [["yanyak", "abc"]] });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain(esc(en.uploads.page.collectorRefusedTaken("Zed Zebra", "Vera Vol-unteer")));
    expect(html).toContain(esc(en.uploads.page.collectorRefusedNotPerson("Yan Yak", "abc")));
    expect(await links(f)).toEqual([]);
  });

  it("refuses two new people whose display names fold to one, though the file's names are different", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Smith, John" }), newRow(2, { recordedBy: "John Smith" })]);
    const res = await addPeople(f, location, { add: [["smithjohn", "John", "Smith"], ["johnsmith", "John", "Smith"]] });
    expect(res.status).toBe(409);
    expect(await personNamed(f, "John Smith")).toEqual([]);
    expect(await links(f)).toEqual([]);
  });

  it("leaves a name that was not ticked, and adds nobody for a form that ticks nothing", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    const before = await countPeople(f);
    expect((await addPeople(f, location, {})).status).toBe(303);
    expect(await countPeople(f)).toBe(before);
    expect(await links(f)).toEqual([]);
  });
});

describe("applying a file after adding people", () => {
  const baseline = (f: UploadFixture) => recordSampleChanges(duckdbReader(f.conn), { log: f.paths.sampleChangesPath, state: f.paths.sampleStatePath }, { source: "reconcile" });
  const deps = (f: UploadFixture) => ({
    db: f.db,
    conn: f.conn,
    printWriter: f.conn,
    samplePaths: { log: f.paths.sampleChangesPath, state: f.paths.sampleStatePath },
    correctionsPath: f.paths.correctionsPath,
    sampleOverlayPath: f.paths.sampleOverlayPath,
    today: () => UPLOAD_TODAY,
  });

  it("shows the OBAS numbers apply makes, and the applied page says who it added", async () => {
    const f = await uploadFixture();
    await baseline(f);
    // Blank numbers: which rows can be made decides the numbers they are given.
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra", fieldNumber: "" }), newRow(2, { fieldNumber: "" }), newRow(3, { recordedBy: "Zed Zebra", fieldNumber: "" })]);
    const before = await pageOf(f, location);
    expect(before).toContain(esc(en.uploads.page.obasLine(1, null, null, 1, "OBAS-00001", "OBAS-00001")));
    expect((await addPeople(f, location, { add: [["zedzebra", "Zedediah", "Zebra"]] })).status).toBe(303);
    const html = await pageOf(f, location);
    // All three can be made now, and the page says the numbers they are given.
    expect(html).toContain(esc(en.uploads.page.obasLine(3, null, null, 3, "OBAS-00001", "OBAS-00003")));
    const res = await apply(f, location, digestOf(html));
    expect(res.status).toBe(303);
    expect(await applyPending(deps(f))).toMatchObject({ created: 3 });
    const made = await rows(f.conn, `SELECT sample_number FROM upload_sample_outcome WHERE unit = 'row' ORDER BY row_number`);
    expect(made.map((r) => r[0])).toEqual(["OBAS-00001", "OBAS-00002", "OBAS-00003"]);
    const zed = (await personNamed(f, "Zedediah Zebra"))[0]![0];
    expect(await rows(f.conn, `SELECT count(*) FROM sample_primary_collector WHERE person_id = ${zed}`)).toEqual([[2n]]);
    const applied = await pageOf(f, location);
    expect(applied).toContain(esc(en.uploads.page.collectorsLinkedHeading));
    expect(applied).toContain("Zedediah Zebra");
    expect(applied).toContain(esc(en.uploads.page.collectorLinkedAdded));
  });

  it("says in the undo that the people it added stay", async () => {
    expect(en.uploads.page.undo.explain).toContain("stay in Beeline");
  });
});
