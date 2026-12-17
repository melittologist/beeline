import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { applyPending } from "../src/app/samples-upload-apply.js";
import { nameResolver, readLinks, splitName } from "../src/app/samples-upload-collectors.js";
import { planSamples, type SamplesPlan } from "../src/app/samples-upload-plan.js";
import { SAMPLES_LAYOUT, parseUpload } from "../src/app/upload-plan.js";
import { findName, readPeople } from "../src/collector-match.js";
import { recordSampleChanges } from "../src/sample-change.js";
import { duckdbReader } from "../src/person-change.js";
import { upsertOverlay } from "../src/person-overlay.js";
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

type Choices = {
  add?: Array<[key: string, given: string, family: string]>;
  /** A person picked from the candidates: the radio value carries the id. */
  existing?: Array<[key: string, id: string]>;
  /** A name typed under Someone else. */
  other?: Array<[key: string, name: string]>;
  /** A name left as it is, as the page's default does. */
  leave?: string[];
};
const addPeople = (f: UploadFixture, location: string, choices: Choices) => {
  const body = new FormData();
  for (const [key, given, family] of choices.add ?? []) {
    body.set(`choice:${key}`, "add");
    body.set(`given:${key}`, given);
    body.set(`family:${key}`, family);
  }
  for (const [key, id] of choices.existing ?? []) body.set(`choice:${key}`, `person:${id}`);
  for (const [key, name] of choices.other ?? []) {
    body.set(`choice:${key}`, "other");
    body.set(`other:${key}`, name);
  }
  for (const key of choices.leave ?? []) body.set(`choice:${key}`, "leave");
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
const links = async (f: UploadFixture) => (await rows(f.conn, `SELECT name_key, person_id, created FROM upload_collector l WHERE seq = (SELECT max(seq) FROM upload_collector m WHERE m.upload_id = l.upload_id AND m.name_key = l.name_key) AND person_id IS NOT NULL ORDER BY name_key`));
const history = (f: UploadFixture) => rows(f.conn, `SELECT name_key, seq, person_id, created FROM upload_collector ORDER BY name_key, seq`);
const changeLink = (f: UploadFixture, location: string, key: string, action: "change" | "remove", existing = "", other = "") => {
  const body = new FormData();
  body.set("key", key);
  body.set("action", action);
  if (other !== "") {
    body.set(`choice:${key}`, "other");
    body.set(`other:${key}`, other);
  } else if (existing !== "") body.set(`choice:${key}`, `person:${existing}`);
  return f.app.request(`${location}/collector-link`, { method: "POST", headers: { origin: ORIGIN }, body });
};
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
  it("shows each name once for every spelling that folds to it, with the people of that family name, each with a note", async () => {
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
      candidates: [{ person_id: Number(zora), display_name: "Zora Zebra", note: en.uploads.page.collectorPersonNote(null, null) }],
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

  it("offers the form to the staff member who uploaded it: the choices for each name, the names filled in, and no box for an id", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    const html = await pageOf(f, location);
    expect(html).toContain(`action="${location}/add-collectors"`);
    expect(html).toContain('name="choice:zedzebra" value="add"');
    expect(html).toContain('name="choice:zedzebra" value="other"');
    expect(html).toMatch(/name="choice:zedzebra" value="leave" checked/);
    expect(html).toContain('name="other:zedzebra"');
    expect(html).toContain('name="given:zedzebra" type="text" value="Zed"');
    expect(html).toContain('name="family:zedzebra" type="text" value="Zebra"');
    expect(html).not.toContain('name="existing');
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
      ],
      existing: [["badid", "999999"]],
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
    ]) {
      expect(html).toContain(esc(line));
    }
    // The name that was fine is not blamed.
    expect(html).not.toContain(esc(p.collectorRefusedTaken("Zed Zebra", "Zed Zebra")));
    // The choices stay: ticked boxes and what was typed.
    expect(html).toMatch(/name="choice:zedzebra" value="add" checked/);
    expect(html).toContain('name="family:blankpart" type="text" value=""');
    expect(html).toContain('name="given:twintwo" type="text" value="Tim"');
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

describe("a person made but not linked (bug 1)", () => {
  it("is found by the reason the overlay rows carry and linked on the retry, not refused as taken", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    // What a failed try leaves: the person, added under other words than the file's, with this decision's reason, and no link.
    const reason = en.uploads.page.collectorAddedReason(id, "samples.xlsx", "jzebra");
    await f.conn.run(`INSERT INTO person (display_name, given_name, family_name) VALUES ('Zedediah Zebra', 'Zedediah', 'Zebra')`);
    await upsertOverlay(f.paths.personOverlayPath, [
      { person_ref: "name:Zedediah Zebra", field: "create", value: "yes", author: "staffer", reason },
      { person_ref: "name:Zedediah Zebra", field: "given_name", value: "Zedediah", author: "staffer", reason },
    ]);
    const before = await countPeople(f);
    expect((await addPeople(f, location, { add: [["jzebra", "Zedediah", "Zebra"]] })).status).toBe(303);
    expect(await countPeople(f)).toBe(before);
    const zed = (await personNamed(f, "Zedediah Zebra"))[0]![0];
    expect(await links(f)).toEqual([["jzebra", zed, true]]);
  });

  it("still refuses a person of that name whom no try of this decision made", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('Zedediah Zebra')`);
    await upsertOverlay(f.paths.personOverlayPath, [{ person_ref: "name:Zedediah Zebra", field: "create", value: "yes", author: "staffer", reason: "Added by hand" }]);
    expect((await addPeople(f, location, { add: [["jzebra", "Zedediah", "Zebra"]] })).status).toBe(409);
    expect(await links(f)).toEqual([]);
  });
});

describe("a person made but not linked, added exactly as the file spells the name", () => {
  it("is found by the reason and linked on the retry, though the name now resolves as known", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "Ada Collector" })]);
    const reason = en.uploads.page.collectorAddedReason(id, "samples.xlsx", "adacollector");
    await f.conn.run(`INSERT INTO person (display_name, given_name, family_name) VALUES ('Ada Collector', 'Ada', 'Collector')`);
    await upsertOverlay(f.paths.personOverlayPath, [
      { person_ref: "name:Ada Collector", field: "create", value: "yes", author: "staffer", reason },
      { person_ref: "name:Ada Collector", field: "given_name", value: "Ada", author: "staffer", reason },
    ]);
    const before = await countPeople(f);
    expect((await addPeople(f, location, { add: [["adacollector", "Ada", "Collector"]] })).status).toBe(303);
    expect(await countPeople(f)).toBe(before);
    const ada = (await personNamed(f, "Ada Collector"))[0]![0];
    expect(await links(f)).toEqual([["adacollector", ada, true]]);
    const page = await pageOf(f, location);
    expect(page).toContain(esc(en.uploads.page.collectorLinkedAdded));
    expect(page).toContain('name="action" value="remove"');
  });

  it("does not link a person of that name whom no try of this decision made", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Ada Collector" })]);
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('Ada Collector')`);
    await addPeople(f, location, { add: [["adacollector", "Ada", "Collector"]] });
    expect(await links(f)).toEqual([]);
  });
});

describe("a link outranks an exact display name (bug 1)", () => {
  it("keeps the linked person when somebody is later added with exactly the file's spelling, so the page and the rows agree", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    expect((await addPeople(f, location, { add: [["jzebra", "Zedediah", "Zebra"]] })).status).toBe(303);
    const zed = (await personNamed(f, "Zedediah Zebra"))[0]![0] as number;
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('J Zebra')`);
    const p = await plan(f, [newRow(1, { recordedBy: "J Zebra" })], { uploadId: id });
    expect(newRows(p)[0]!.create!.form.collectors).toEqual([String(zed)]);
    const other = (await personNamed(f, "J Zebra"))[0]![0] as number;
    expect(newRows(await plan(f, [newRow(1, { recordedBy: "J Zebra" })]))[0]!.create!.form.collectors).toEqual([String(other)]);
  });

  it("reads the link before an exact name in findName, and as before where there is no link", async () => {
    const f = await uploadFixture();
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('J Zebra')`);
    const people = await readPeople(f.conn);
    const linked = people.find((x) => x.person_id === f.volunteer)!;
    expect(await findName(f.conn, "J Zebra", people, true, (key) => (key === "jzebra" ? linked : undefined))).toMatchObject({ person: { person_id: f.volunteer }, viaLink: true });
    expect(await findName(f.conn, "J Zebra", people, true)).toMatchObject({ person: { display_name: "J Zebra" } });
    expect(await findName(f.conn, String(f.volunteer), people, true, () => people.find((x) => x.display_name === "J Zebra"))).toMatchObject({ person: { person_id: f.volunteer } });
  });
});

describe("the add action plans outside the queue (bug 2)", () => {
  it("refuses as changed when a link was written between the plan and the turn, and writes nothing", async () => {
    let written = false;
    let at: (() => Promise<void>) | null = null;
    const f = await uploadFixture("staffer", { applyPause: async () => (await at?.(), void 0) });
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" }), newRow(2, { recordedBy: "Yara Yak" })]);
    at = async () => {
      if (written) return;
      written = true;
      await f.conn.run(`INSERT INTO upload_collector VALUES (${id}, 'yarayak', 1, 'Yara Yak', ${f.volunteer}, false, ${f.staffer}, current_timestamp)`);
    };
    const before = await countPeople(f);
    const res = await addPeople(f, location, { add: [["zedzebra", "Zed", "Zebra"]] });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(esc(en.uploads.page.samplesChangedSince));
    expect(await countPeople(f)).toBe(before);
    expect(await links(f)).toEqual([["yarayak", f.volunteer, false]]);
  });

  it("refuses as changed when a person was added meanwhile", async () => {
    let written = false;
    const f = await uploadFixture("staffer", {
      applyPause: async () => {
        if (written) return;
        written = true;
        await f.conn.run(`INSERT INTO person (display_name) VALUES ('Somebody Else')`);
      },
    });
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    const res = await addPeople(f, location, { add: [["zedzebra", "Zed", "Zebra"]] });
    expect(res.status).toBe(409);
    expect(await personNamed(f, "Zed Zebra")).toEqual([]);
  });
});

describe("Apply and the add action in one queue (bug 2)", () => {
  it("refuses an Apply whose page was drawn before a link was written, because the link changes the plan", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" }), newRow(2)]);
    const stale = digestOf(await pageOf(f, location));
    expect((await addPeople(f, location, { add: [["zedzebra", "Zedediah", "Zebra"]] })).status).toBe(303);
    const res = await apply(f, location, stale);
    expect(res.status).toBe(409);
    expect(await rows(f.conn, `SELECT count(*) FROM upload_applied`)).toEqual([[0n]]);
  });

  it("writes nothing once the file is claimed, whichever form arrives afterwards", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1), newRow(2, { recordedBy: "Zed Zebra" })]);
    expect((await apply(f, location, digestOf(await pageOf(f, location)))).status).toBe(303);
    const before = await countPeople(f);
    expect((await addPeople(f, location, { add: [["zedzebra", "Zed", "Zebra"]] })).status).toBe(303);
    expect((await changeLink(f, location, "zedzebra", "remove")).status).toBe(303);
    expect(await countPeople(f)).toBe(before);
    expect(await history(f)).toEqual([]);
  });

  it("never records a link after the claim when the two requests overlap", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1), newRow(2, { recordedBy: "Zed Zebra" })]);
    const digest = digestOf(await pageOf(f, location));
    await Promise.all([addPeople(f, location, { add: [["zedzebra", "Zed", "Zebra"]] }), apply(f, location, digest)]);
    const late = (await rows(f.conn, `SELECT count(*) FROM upload_collector l JOIN upload_applied a ON a.upload_id = l.upload_id WHERE l.decided_at > a.applied_at`))[0]![0];
    expect(late).toBe(0n);
  });
});

describe("a link outranks a loose match (bug 3)", () => {
  it("keeps the linked person when somebody is later added whose name folds to the file's spelling", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    expect((await addPeople(f, location, { add: [["jzebra", "Zedediah", "Zebra"]] })).status).toBe(303);
    const zed = (await personNamed(f, "Zedediah Zebra"))[0]![0] as number;
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('J-Zebra')`);
    const p = await plan(f, [newRow(1, { recordedBy: "J Zebra" })], { uploadId: id });
    expect(newRows(p)[0]!.create!.form.collectors).toEqual([String(zed)]);
    // Without the link the same name is this other person's.
    const bare = await plan(f, [newRow(1, { recordedBy: "J Zebra" })]);
    expect(newRows(bare)[0]!.create!.form.collectors).not.toEqual([String(zed)]);
  });

  it("lets a link settle a name two people answer to", async () => {
    const f = await uploadFixture();
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('Zed Zebra'), ('Zed-Zebra')`);
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "ZED zebra" })]);
    const html = await pageOf(f, location);
    // Both people it could be are offered, by name and linked to their pages; a new person is not.
    expect(html).toContain(">Zed Zebra</a>");
    expect(html).toContain(">Zed-Zebra</a>");
    expect(html).not.toContain('name="choice:zedzebra" value="add"');
    expect((await addPeople(f, location, { existing: [["zedzebra", String(f.volunteer)]] })).status).toBe(303);
    const p = await plan(f, [newRow(1, { recordedBy: "ZED zebra" })], { uploadId: id });
    expect(newRows(p)[0]!.create!.form.collectors).toEqual([String(f.volunteer)]);
  });

  it("offers the two people an old spelling was recorded for, and a link settles it", async () => {
    const f = await uploadFixture();
    await legacyTable(f, [["V. Volunteer", f.volunteer], ["V. Volunteer", f.staffer]]);
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "v volunteer" })]);
    const offered = await pageOf(f, location);
    expect(offered).toContain(`name="choice:vvolunteer" value="person:${f.volunteer}"`);
    expect(offered).toContain(`name="choice:vvolunteer" value="person:${f.staffer}"`);
    expect((await addPeople(f, location, { existing: [["vvolunteer", String(f.staffer)]] })).status).toBe(303);
    const p = await plan(f, [newRow(1, { recordedBy: "v volunteer" })], { uploadId: id });
    expect(newRows(p)[0]!.create!.form.collectors).toEqual([String(f.staffer)]);
  });
});

describe("what is offered for each spelling (bug 4)", () => {
  it("offers Add only for the name where a group mixes digits with a real name, whichever row comes first", async () => {
    for (const order of [["1234", "12-34"], ["12-34", "1234"]]) {
      const f = await uploadFixture();
      const p = await plan(f, order.map((recordedBy, i) => newRow(i + 1, { recordedBy })));
      const byName = Object.fromEntries(p.unknownCollectors.map((u) => [u.name, u]));
      expect(byName["1234"]).toMatchObject({ key: "raw:1234", addable: false, linkable: false });
      expect(byName["12-34"]).toMatchObject({ key: "1234", addable: true, linkable: true });
    }
  });

  it("offers no choices for an id nobody has, an inat: entry or something that is not a name", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "999999" }), newRow(2, { recordedBy: "?!" }), newRow(3, { recordedBy: "inat:nobodyhere" })]);
    const html = await pageOf(f, location);
    expect(html).not.toContain('name="choice:');
    expect(html).not.toContain('name="add"');
    expect(html).toContain(esc(en.uploads.page.collectorCannotPlace));
  });
});

describe("a person renamed in the app (bug 5)", () => {
  it("is not added again under the name they had", async () => {
    const f = await uploadFixture();
    await f.conn.run(`INSERT INTO person (display_name) VALUES ('Mary Jo Mosby')`);
    await f.conn.run(`UPDATE person SET display_name = 'Mary Mosby' WHERE display_name = 'Mary Jo Mosby'`);
    await upsertOverlay(f.paths.personOverlayPath, [{ person_ref: "name:Mary Jo Mosby", field: "display_name", value: "Mary Mosby", author: "staffer", reason: "renamed" }]);
    const { location } = await upload(f, [newRow(1, { recordedBy: "M Mosby" })]);
    const before = await countPeople(f);
    const res = await addPeople(f, location, { add: [["mmosby", "Mary Jo", "Mosby"]] });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(esc(en.uploads.page.collectorRefusedTaken("M Mosby", "Mary Jo Mosby")));
    expect(await countPeople(f)).toBe(before);
  });
});

describe("the file's spelling, suggestions and what the page shows", () => {
  it("stores the first spelling and says it on the applied page", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "J Zebra" }), newRow(2, { recordedBy: "j  zebra" })]);
    expect((await addPeople(f, location, { add: [["jzebra", "Zedediah", "Zebra"]] })).status).toBe(303);
    expect((await rows(f.conn, `SELECT name FROM upload_collector`))).toEqual([["J Zebra"]]);
    expect((await apply(f, location, digestOf(await pageOf(f, location)))).status).toBe(303);
    const html = await pageOf(f, location);
    expect(html).toContain(esc(en.uploads.page.collectorLinkedName("J Zebra")));
    expect(html).toContain("Zedediah Zebra");
    expect(html).toContain(esc(en.uploads.page.collectorLinkedAdded));
    expect(html).not.toContain("collector-link");
  });

  it("fills in the id from the newest earlier link that was not removed, and says where it came from", async () => {
    const f = await uploadFixture();
    const first = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    await addPeople(f, first.location, { existing: [["jzebra", String(f.staffer)]] });
    await changeLink(f, first.location, "jzebra", "change", String(f.volunteer));
    const second = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    const html = await pageOf(f, second.location);
    expect(html).toMatch(new RegExp(`name="choice:jzebra" value="person:${f.volunteer}" checked`));
    expect(html).toContain(esc(en.uploads.page.collectorSuggested(first.id, "samples.xlsx")));
    // Only a suggestion: nothing is linked until it is submitted.
    expect(await readLinks(f.conn, second.id)).toEqual(new Map());
    // A link taken back is not suggested.
    await changeLink(f, first.location, "jzebra", "remove");
    expect(await pageOf(f, second.location)).not.toContain(`value="person:${f.volunteer}" checked`);
  });

  it("lists a name added exactly as the file wrote it, which now resolves as known", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    expect((await addPeople(f, location, { add: [["zedzebra", "Zed", "Zebra"]] })).status).toBe(303);
    const p = await plan(f, [newRow(1, { recordedBy: "Zed Zebra" })], { uploadId: id });
    expect(p.unknownCollectors).toEqual([]);
    expect(p.linkedCollectors).toMatchObject([{ key: "zedzebra", name: "Zed Zebra", spellings: ["Zed Zebra"], rows: 1, display_name: "Zed Zebra" }]);
    expect(await pageOf(f, location)).toContain(esc(en.uploads.page.collectorsLinkedHeading));
  });

  it("words the note of an unknown collector so that it reads right in the file with notes as well as on the page", () => {
    const note = en.uploads.notes.collectorNotKnown("Zed Zebra");
    expect(note).not.toContain("this page");
    expect(note).toContain("preview");
  });

  it("says in one paragraph what happens to a row that names an unknown collector", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    const html = await pageOf(f, location);
    expect(html).toContain(esc(en.uploads.page.collectorsLede));
    expect(en.uploads.page.collectorsLede.length).toBeLessThan(260);
  });
});

describe("changing or removing a link until the file is applied", () => {
  it("records each change as a row of its own and the newest counts; a removal is a row with no person; nothing is deleted", async () => {
    const f = await uploadFixture();
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    await addPeople(f, location, { add: [["jzebra", "Zedediah", "Zebra"]] });
    const zed = (await personNamed(f, "Zedediah Zebra"))[0]![0] as number;
    expect((await changeLink(f, location, "jzebra", "change", String(f.volunteer))).status).toBe(303);
    expect(await links(f)).toEqual([["jzebra", f.volunteer, false]]);
    const p = await plan(f, [newRow(1, { recordedBy: "J Zebra" })], { uploadId: id });
    expect(newRows(p)[0]!.create!.form.collectors).toEqual([String(f.volunteer)]);
    expect((await changeLink(f, location, "jzebra", "remove")).status).toBe(303);
    expect(await links(f)).toEqual([]);
    expect(await history(f)).toEqual([["jzebra", 1, zed, true], ["jzebra", 2, f.volunteer, false], ["jzebra", 3, null, false]]);
    // The name is unknown again, and the person the upload made stays.
    const after = await plan(f, [newRow(1, { recordedBy: "J Zebra" })], { uploadId: id });
    expect(after.unknownCollectors).toMatchObject([{ key: "jzebra", addable: true }]);
    expect(await personNamed(f, "Zedediah Zebra")).toHaveLength(1);
    // Putting the same name back with a different id is a fourth row.
    expect((await addPeople(f, location, { existing: [["jzebra", String(f.staffer)]] })).status).toBe(303);
    expect((await history(f)).at(-1)).toEqual(["jzebra", 4, f.staffer, false]);
  });

  it("shows change and remove beside each link, and says the person the upload added stays", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    await addPeople(f, location, { add: [["jzebra", "Zedediah", "Zebra"]] });
    const html = await pageOf(f, location);
    expect(html).toContain(`action="${location}/collector-link"`);
    expect(html).toContain(esc(en.uploads.page.collectorChange));
    expect(html).toContain(esc(en.uploads.page.collectorRemove));
    expect(html).toContain(esc(en.uploads.page.collectorsLinkedLede));
  });

  it("refuses an id that is nobody's, changes nothing for a stale form, and is not for another staff member or an applied file", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    await addPeople(f, location, { existing: [["jzebra", String(f.volunteer)]] });
    const bad = await changeLink(f, location, "jzebra", "change", "999999");
    expect(bad.status).toBe(409);
    expect(await bad.text()).toContain(esc(en.uploads.page.collectorRefusedNotPerson("J Zebra", "999999")));
    expect((await changeLink(f, location, "nosuchname", "remove")).status).toBe(303);
    expect(await history(f)).toHaveLength(1);
    const body = new FormData();
    body.set("key", "jzebra");
    body.set("action", "remove");
    expect((await f.appAs("volunteer").request(`${location}/collector-link`, { method: "POST", headers: { origin: ORIGIN }, body })).status).toBe(404);
    expect(await history(f)).toHaveLength(1);
  });
});

describe("names that are not real names, and spaces (item 10)", () => {
  it("refuses a display name that starts inat: or has no letter or digit, and collapses runs of spaces", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" }), newRow(2, { recordedBy: "Yan Yak" }), newRow(3, { recordedBy: "Xia Xu" })]);
    const res = await addPeople(f, location, { add: [["zedzebra", "inat:zed", "Zebra"], ["yanyak", "?", "!"], ["xiaxu", "Xia  Q", "Xu"]] });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain(esc(en.uploads.page.collectorRefusedNotName("Zed Zebra", "inat:zed Zebra")));
    expect(html).toContain(esc(en.uploads.page.collectorRefusedNotName("Yan Yak", "? !")));
    expect(await links(f)).toEqual([]);
    expect((await addPeople(f, location, { add: [["xiaxu", "Xia  Q", "Xu"]] })).status).toBe(303);
    expect(await personNamed(f, "Xia Q Xu")).toHaveLength(1);
  });
});

describe("choosing who a name is, without typing an id (Peter, 2026-12-17)", () => {
  const twins = async (f: UploadFixture) => {
    await f.conn.run(`INSERT INTO person (display_name, family_name) VALUES ('Pat Twin', 'Twin'), ('Pat Twin', 'Twin')`);
    return (await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Pat Twin' ORDER BY entity_id`)).map((r) => Number(r[0]));
  };

  it("links the candidate that is picked, and offers each candidate with a note, not a box for an id", async () => {
    const f = await uploadFixture();
    await f.conn.run(`INSERT INTO person (display_name, family_name) VALUES ('Zora Zebra', 'Zebra')`);
    const zora = Number((await rows(f.conn, `SELECT entity_id FROM person WHERE display_name = 'Zora Zebra'`))[0]![0]);
    const { location, id } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    const html = await pageOf(f, location);
    expect(html).toContain(`name="choice:zedzebra" value="person:${zora}"`);
    expect(html).toContain(esc(en.uploads.page.collectorPersonNote(null, null)));
    expect(html).not.toContain('type="text" name="existing');
    expect((await addPeople(f, location, { existing: [["zedzebra", String(zora)]] })).status).toBe(303);
    expect(await links(f)).toEqual([["zedzebra", zora, false]]);
    const p = await plan(f, [newRow(1, { recordedBy: "Zed Zebra" })], { uploadId: id });
    expect(newRows(p)[0]!.create!.form.collectors).toEqual([String(zora)]);
  });

  it("tells look-alikes apart by iNaturalist login and program, in the note", async () => {
    const f = await uploadFixture();
    const [first] = await twins(f);
    await f.conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${first}, 424242, 'pat_one')`);
    const { location } = await upload(f, [newRow(1, { recordedBy: "pat twin" })]);
    const html = await pageOf(f, location);
    expect(html).toContain(esc(en.uploads.page.collectorPersonNote("pat_one", null)));
    expect(html).toContain(esc(en.uploads.page.collectorPersonNote(null, null)));
  });

  it("links the person whose name is typed under Someone else, by the rule the collectors page uses", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" })]);
    expect((await addPeople(f, location, { other: [["zedzebra", "Vera Volunteer"]] })).status).toBe(303);
    expect(await links(f)).toEqual([["zedzebra", f.volunteer, false]]);
  });

  it("refuses a name under Someone else that fits nobody, and one that fits two people, writing nothing and offering the two", async () => {
    const f = await uploadFixture();
    const [one, two] = await twins(f);
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" }), newRow(2, { recordedBy: "Yan Yak" }), newRow(3, { recordedBy: "Xia Xu" })]);
    const before = await countPeople(f);
    const res = await addPeople(f, location, { other: [["zedzebra", "Nobody At All"], ["yanyak", "Pat Twin"], ["xiaxu", ""]] });
    expect(res.status).toBe(409);
    const html = await res.text();
    const p = en.uploads.page;
    expect(html).toContain(esc(p.collectorRefusedOtherNobody("Zed Zebra", "Nobody At All")));
    expect(html).toContain(esc(p.collectorRefusedOtherMany("Yan Yak", "Pat Twin")));
    expect(html).toContain(esc(p.collectorRefusedOtherEmpty("Xia Xu")));
    // The two people it could be are choices under that name, and what was typed stays.
    expect(html).toContain(`name="choice:yanyak" value="person:${one}"`);
    expect(html).toContain(`name="choice:yanyak" value="person:${two}"`);
    expect(html).toMatch(/name="choice:yanyak" value="other" checked/);
    expect(html).toContain('name="other:yanyak" type="text" value="Pat Twin"');
    expect(await links(f)).toEqual([]);
    expect(await history(f)).toEqual([]);
    expect(await countPeople(f)).toBe(before);
    // Picking one of the two now links them.
    expect((await addPeople(f, location, { existing: [["yanyak", String(two)]] })).status).toBe(303);
    expect(await links(f)).toEqual([["yanyak", two, false]]);
  });

  it("does nothing for a name left for now, whether chosen or not sent, and still adds a name beside it", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "Zed Zebra" }), newRow(2, { recordedBy: "Yan Yak" }), newRow(3, { recordedBy: "Xia Xu" })]);
    const before = await countPeople(f);
    const res = await addPeople(f, location, { leave: ["zedzebra"], existing: [["xiaxu", String(f.volunteer)]] });
    expect(res.status).toBe(303);
    expect(await links(f)).toEqual([["xiaxu", f.volunteer, false]]);
    expect(await countPeople(f)).toBe(before);
    expect((await addPeople(f, location, { leave: ["zedzebra", "yanyak"] })).status).toBe(303);
    expect(await history(f)).toHaveLength(1);
  });

  it("changes a link through the same choices, a candidate or a name, and refuses a name that fits nobody", async () => {
    const f = await uploadFixture();
    const { location } = await upload(f, [newRow(1, { recordedBy: "J Zebra" })]);
    await addPeople(f, location, { existing: [["jzebra", String(f.volunteer)]] });
    const html = await pageOf(f, location);
    expect(html).toContain('<details class="collector-change"');
    expect(html).toContain('name="choice:jzebra" value="other"');
    expect(html).not.toContain('name="choice:jzebra" value="leave"');
    expect(html).not.toContain('name="choice:jzebra" value="add"');
    const refused = await changeLink(f, location, "jzebra", "change", "", "Nobody At All");
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain(esc(en.uploads.page.collectorRefusedOtherNobody("J Zebra", "Nobody At All")));
    expect(await history(f)).toHaveLength(1);
    expect((await changeLink(f, location, "jzebra", "change", "", "Sam Staff")).status).toBe(303);
    expect(await links(f)).toEqual([["jzebra", f.staffer, false]]);
    expect((await changeLink(f, location, "jzebra", "change", String(f.volunteer))).status).toBe(303);
    expect(await links(f)).toEqual([["jzebra", f.volunteer, false]]);
    // Nothing chosen is nothing asked.
    expect((await changeLink(f, location, "jzebra", "change")).status).toBe(303);
    expect(await history(f)).toHaveLength(3);
  });
});

describe("a spelling no link can place is never added (item 11)", () => {
  it("is not addable, whatever the matcher said of it", async () => {
    const f = await uploadFixture();
    const resolver = await nameResolver(f.conn, await readPeople(f.conn), null);
    for (const name of ["1234", "?!", "inat:nobodyhere", "999999"]) {
      const r = await resolver.resolve(name);
      expect(r).toMatchObject({ kind: "unknown", addable: false, linkable: false });
    }
  });
});
