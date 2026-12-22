import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { HELD_COLUMNS, loadDeterminationSheet } from "../src/load-determination-sheet.js";
import type { ReceivedFile } from "../src/received-files.js";
import { CURRENT_SEASON, createMemoryDb, currentSeasonDate, insertCleanSample, rows, markEveryName } from "./helpers.js";

/**
 * An expert's own sheet of determinations onto specimens (beeline-t8zv). The
 * columns and their values are the Idaho Bee Atlas's sheet of November 2026:
 * its headers, its determiners as it spells them (S.Burrows, A.S.Jackson),
 * its misspelling of Lasioglossum sisymbrii, its `spp`, and its dates, which
 * are Excel day numbers except where a collector wrote a Roman-numeral
 * month (VIII/25/2024). The people, numbers and samples are made up.
 */

let conn: DuckDBConnection;
let dir: string;

// "ID Date" is the header Idaho's second sheet gave the year of each determination (beeline-e5ao).
const COLUMNS = ["fieldNumber", "family", "genus", "specificEpithet", "sex", "identifiedBy", "ID Date", "lastName", "verbatimEventDate", "url"] as const;
type Row = Partial<Record<(typeof COLUMNS)[number], string | number>>;

/** 14 July of the current season as Excel numbers it, the way a date cell reads as text. */
const JULY_14 = (Date.UTC(CURRENT_SEASON, 6, 14) - Date.UTC(1899, 11, 30)) / 86_400_000;
const ROMAN_JULY_14 = `VII/14/${CURRENT_SEASON}`;

const FILE: ReceivedFile = {
  id: "1aIdahoSheetDriveId",
  name: "Idaho Bee Atlas determinations.xlsx",
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  modifiedTime: "2026-11-09T18:16:00.000Z",
  from: "Karleen Davis",
  description: null,
};

/** The received directory: the sheet, on a tab named as Idaho's is, and file.json beside it. */
async function received(rs: Row[], tab = "Determinations", file: ReceivedFile = FILE): Promise<void> {
  // A column is numeric where every value in it is a number, as a date
  // column of day numbers is; one that mixes in text is written as text,
  // which is how the loader reads every cell anyway.
  const numeric = new Set(COLUMNS.filter((c) => rs.every((r) => r[c] === undefined || typeof r[c] === "number")));
  const cell = (c: (typeof COLUMNS)[number], v: string | number | undefined) =>
    v === undefined ? (numeric.has(c) ? "NULL::INTEGER" : "NULL::VARCHAR")
    : numeric.has(c) ? `${v}::INTEGER`
    : `'${String(v).replaceAll("'", "''")}'`;
  const values = rs.map((r) => `(${COLUMNS.map((c) => cell(c, r[c])).join(", ")})`).join(", ");
  await conn.run("INSTALL excel; LOAD excel");
  await conn.run(
    `COPY (SELECT ${COLUMNS.map((c, i) => `col${i} AS "${c}"`).join(", ")} FROM (VALUES ${values}) t(${COLUMNS.map((_, i) => `col${i}`).join(", ")}))
     TO '${join(dir, file.name)}' (FORMAT xlsx, HEADER true, SHEET '${tab}')`,
  );
  await writeFile(join(dir, "file.json"), JSON.stringify(file));
}

const row = (fieldNumber: string, more: Row = {}): Row => ({
  fieldNumber,
  family: "Halictidae",
  genus: "Lasioglossum",
  specificEpithet: "sisymbrii",
  sex: "female",
  identifiedBy: "S.Burrows",
  lastName: "Collector",
  verbatimEventDate: JULY_14,
  url: "https://www.inaturalist.org/observations/1",
  ...more,
});

// In the fixtures' own season, so a determination dated this season is not after today.
const NOW = new Date(`${CURRENT_SEASON}-11-10T12:00:00Z`);
const load = (dryRun = false) => loadDeterminationSheet(conn, { dir, now: NOW, dryRun });
const SEASON = CURRENT_SEASON;

const determinations = () =>
  rows(
    conn,
    `SELECT sp.field_number, an.rank, an.scientific_name, d.verbatim_identification, d.sex, p.display_name, d.determiner_name,
            d.is_expert, d.channel, w.file_id, w.sheet, w.row_number
     FROM determination d JOIN specimen sp ON sp.entity_id = d.specimen_id JOIN animal an ON an.entity_id = d.animal_id
     LEFT JOIN person p ON p.entity_id = d.determiner_id
     LEFT JOIN worksheet_determination w ON w.determination_id = d.entity_id
     WHERE d.channel = 'worksheet_import' ORDER BY sp.field_number, d.recorded_at`,
  );

const heldRows = async () => {
  const [header, ...lines] = (await readFile(join(dir, "held.csv"), "utf8")).trim().split("\n");
  expect(header).toBe(HELD_COLUMNS.join(","));
  return lines.map((l) => l.split(",").slice(0, 3));
};

async function node(rank: string, name: string, parent: string | null): Promise<void> {
  await conn.run(
    `INSERT INTO animal (rank, scientific_name, parent_id)
     SELECT '${rank}', '${name}', ${parent === null ? "NULL" : `(SELECT entity_id FROM animal WHERE scientific_name = '${parent}')`}`,
  );
}

beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  dir = await mkdtemp(join(tmpdir(), "determination-sheet-"));
  await conn.run(`INSERT INTO person (display_name, given_name, family_name) VALUES ('Ada Collector', 'Ada', 'Collector')`);
  await node("family", "Halictidae", null);
  await node("genus", "Lasioglossum", "Halictidae");
  await node("species", "Lasioglossum sisymbrii", "Lasioglossum");
  await node("family", "Andrenidae", null);
  await node("genus", "Andrena", "Andrenidae");
  const sample = await insertCleanSample(conn);
  for (let n = 1; n <= 9; n++) {
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, ${n}, '2600000${n}')`);
  }
});

/** A person by display name, for marking the sheet's expert once the load has made them. */
const personId = async (name: string) => ((await rows(conn, `SELECT entity_id FROM person WHERE display_name = '${name}'`)) as [[number]])[0][0];

describe("loading an expert's sheet", () => {
  test("a row becomes an expert determination with the file, tab and row it came from", async () => {
    await received([row("26000001")]);
    const result = await load();
    expect(result).toMatchObject({ sheet: "Determinations", rows: 1, recorded: 1, createdPeople: ["Skyler Burrows"] });
    expect(await determinations()).toEqual([
      ["26000001", "species", "Lasioglossum sisymbrii", "Lasioglossum sisymbrii", "female", "Skyler Burrows", "S.Burrows", true, "worksheet_import", FILE.id, "Determinations", 2],
    ]);
  });

  test("a misspelt epithet resolves through the spelling aliases and is kept as written; spp is a genus", async () => {
    await received([
      row("26000001", { specificEpithet: "sisymbri" }),
      row("26000002", { family: "Andrenidae", genus: "Andrena", specificEpithet: "spp" }),
    ]);
    await load();
    expect((await determinations()).map((r) => r.slice(0, 4))).toEqual([
      ["26000001", "species", "Lasioglossum sisymbrii", "Lasioglossum sisymbri"],
      ["26000002", "genus", "Andrena", "Andrena spp"],
    ]);
  });

  test("a blank determiner is recorded with none, still expert", async () => {
    await received([row("26000001", { identifiedBy: undefined })]);
    await load();
    expect((await determinations()).map((r) => [r[5], r[6], r[7]])).toEqual([[null, null, true]]);
  });

  test("the collector, the date (as a day number or a Roman month) and the family confirm the number, or the row is held; an impossible date is held too", async () => {
    await received([
      row("26000001", { verbatimEventDate: ROMAN_JULY_14 }),
      row("26000002", { lastName: "Someone" }),
      row("26000003", { verbatimEventDate: JULY_14 + 1 }),
      row("26000004", { family: "Andrenidae" }),
      row("26000005", { verbatimEventDate: "sometime" }),
      row("26000006", { verbatimEventDate: `IX/31/${CURRENT_SEASON}` }),
      row("26000007", { verbatimEventDate: `XIII/14/${CURRENT_SEASON}` }),
    ]);
    const result = await load();
    expect(result.recorded).toBe(1);
    expect(await heldRows()).toEqual([
      ["3", "26000002", "collector_disagrees"],
      ["4", "26000003", "date_disagrees"],
      ["5", "26000004", "family_disagrees"],
      ["6", "26000005", "date_unreadable"],
      ["7", "26000006", "date_unreadable"],
      ["8", "26000007", "date_unreadable"],
    ]);
    expect(result.heldBySeason).toEqual({ active: 6, settled: 0, noSpecimen: 0 });
  });

  test("a number no specimen carries, a number twice in the sheet, a name nobody has and a determiner nobody named are held", async () => {
    await received([
      row("26000099"),
      row("26000001"),
      row("26000001", { sex: "male" }),
      row("26000002", { specificEpithet: "nonexistens" }),
      row("26000003", { identifiedBy: "Q.Nobody" }),
      row("26000004", { sex: "larva" }),
    ]);
    const result = await load();
    expect(result.recorded).toBe(0);
    expect(await heldRows()).toEqual([
      ["2", "26000099", "no_specimen"],
      ["3", "26000001", "repeated_number"],
      ["4", "26000001", "repeated_number"],
      ["5", "26000002", "name_unknown"],
      ["6", "26000003", "determiner_unknown"],
      ["7", "26000004", "sex_unreadable"],
    ]);
    expect(result.createdPeople).toEqual([]);
  });

  test("what the specimen already says is skipped; a different expert determination is superseded and listed", async () => {
    await conn.run(`INSERT INTO person (display_name) VALUES ('August Jackson')`);
    const [[sisymbrii], [andrena], [jackson]] = (await rows(
      conn,
      `SELECT entity_id FROM animal WHERE scientific_name = 'Lasioglossum sisymbrii'
       UNION ALL SELECT entity_id FROM animal WHERE scientific_name = 'Andrena'
       UNION ALL SELECT entity_id FROM person WHERE display_name = 'August Jackson'`,
    )) as [[number], [number], [number]];
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, sex, determiner_id, determiner_name, is_expert, channel, recorded_at)
       SELECT entity_id, ${sisymbrii}, 'female', ${jackson}, 'A.S.Jackson', true, 'legacy_import', TIMESTAMPTZ '2026-01-01 00:00:00+00'
       FROM specimen WHERE field_number IN ('26000001', '26000002')`,
    );
    await markEveryName(conn, jackson);
    await received([
      row("26000001", { identifiedBy: "A.S.Jackson" }),
      row("26000002", { family: "Andrenidae", genus: "Andrena", specificEpithet: undefined }),
    ]);
    const result = await load();
    expect(result).toMatchObject({ recorded: 1, alreadyRecorded: 1 });
    expect(result.supersededExpert).toEqual([
      { fieldNumber: "26000002", was: "Lasioglossum sisymbrii", wasBy: "A.S.Jackson", now: "Andrena", nowBy: "S.Burrows" },
    ]);
    // The sheet's expert (S.Burrows, a person the load made) is marked, as staff mark a taxonomist, so what was recorded counts.
    await markEveryName(conn, await personId("Skyler Burrows"));
    const ofRecord = await rows(
      conn,
      `SELECT sp.field_number, d.animal_id FROM determination_of_record d JOIN specimen sp ON sp.entity_id = d.specimen_id ORDER BY 1`,
    );
    expect(ofRecord).toEqual([["26000001", sisymbrii], ["26000002", andrena]]);
  });

  test("loading the file again records nothing; a dry run records nothing at all", async () => {
    await received([row("26000001"), row("26000002")]);
    expect((await load(true)).recorded).toBe(2);
    expect(await determinations()).toEqual([]);
    expect(await rows(conn, `SELECT count(*) FROM person WHERE display_name = 'Skyler Burrows'`)).toEqual([[0n]]);
    expect((await load()).recorded).toBe(2);
    expect(await load()).toMatchObject({ recorded: 0, alreadyLoaded: 2, createdPeople: [] });
    expect(await determinations()).toHaveLength(2);
  });

  test("a year or a day of determination is recorded as stated; one after today or before the bee was collected is held", async () => {
    await received([
      row("26000001", { "ID Date": String(CURRENT_SEASON) }),
      row("26000002", { "ID Date": `${CURRENT_SEASON}-08-02` }),
      row("26000003", { "ID Date": String(CURRENT_SEASON + 1) }),
      row("26000004", { "ID Date": String(CURRENT_SEASON - 1) }),
      row("26000005", { "ID Date": `${CURRENT_SEASON}-07-13` }),
      row("26000006", { "ID Date": "last winter" }),
    ]);
    const result = await load();
    const dates = await rows(
      conn,
      `SELECT sp.field_number, CAST(d.determined_on AS VARCHAR), d.determined_on_precision
       FROM determination d JOIN specimen sp ON sp.entity_id = d.specimen_id ORDER BY 1`,
    );
    expect(dates).toEqual([
      ["26000001", `${CURRENT_SEASON}-01-01`, "year"],
      ["26000002", `${CURRENT_SEASON}-08-02`, null],
    ]);
    expect(await heldRows()).toEqual([
      ["4", "26000003", "identified_disagrees"],
      ["5", "26000004", "identified_disagrees"],
      ["6", "26000005", "identified_disagrees"],
      ["7", "26000006", "identified_unreadable"],
    ]);
    expect(result.held).toMatchObject({ identified_disagrees: 3, identified_unreadable: 1 });
  });

  test("a later sheet dates the determinations that already stand, and keeps a date already there", async () => {
    // The first sheet, undated, as Idaho's of 9 November was.
    await received([row("26000001"), row("26000002")]);
    const first = await load();
    expect(first.recorded).toBe(2);
    // The sheet says expert, but nobody has marked its determiner, so the rows do not count and the load says whom.
    expect(first.notCounted).toEqual(["Skyler Burrows"]);
    // The sheet's expert is marked, as staff mark taxonomists, so what the sheet recorded counts as an expert's.
    await markEveryName(conn, await personId("Skyler Burrows"));
    // One specimen's determination of record came with a date of its own.
    await conn.run(`
      UPDATE determination SET determined_on = DATE '${CURRENT_SEASON}-09-01'
      WHERE specimen_id = (SELECT entity_id FROM specimen WHERE field_number = '26000002')`);
    const second: ReceivedFile = { ...FILE, id: "1aIdahoDatesDriveId", name: "Idaho Bee Atlas Determination Dates.xlsx" };
    dir = await mkdtemp(join(tmpdir(), "determination-sheet-"));
    await received(
      [row("26000001", { "ID Date": String(CURRENT_SEASON) }), row("26000002", { "ID Date": String(CURRENT_SEASON) })],
      "Determinations",
      second,
    );
    expect(await load(true)).toMatchObject({ recorded: 0, alreadyRecorded: 2, dated: 1 });
    expect(await rows(conn, `SELECT count(*) FROM determination WHERE determined_on_precision = 'year'`)).toEqual([[0n]]);
    const result = await load();
    expect(result).toMatchObject({ recorded: 0, alreadyRecorded: 2, dated: 1 });
    expect(result.dateKept).toEqual([{ fieldNumber: "26000002", stands: `${CURRENT_SEASON}-09-01`, sheet: String(CURRENT_SEASON) }]);
    const dates = await rows(
      conn,
      `SELECT sp.field_number, CAST(d.determined_on AS VARCHAR), d.determined_on_precision
       FROM determination d JOIN specimen sp ON sp.entity_id = d.specimen_id ORDER BY 1`,
    );
    expect(dates).toEqual([
      ["26000001", `${CURRENT_SEASON}-01-01`, "year"],
      ["26000002", `${CURRENT_SEASON}-09-01`, null],
    ]);
    expect(await load()).toMatchObject({ dated: 0 });
  });

  test("a re-sent sheet by a determiner nobody has marked is recognised as recorded even when another row has become the record", async () => {
    await received([row("26000001")]);
    expect((await load()).recorded).toBe(1);
    // Ecdysis's name for the specimen is recorded after the sheet's, and is the determination of record (Ecdysis's current name).
    await conn.run(`
      INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, recorded_at)
      SELECT sp.entity_id, d.animal_id, true, 'ecdysis_import', 'x', now() + INTERVAL 1 DAY
      FROM specimen sp JOIN determination d ON d.specimen_id = sp.entity_id WHERE sp.field_number = '26000001'`);
    const again: ReceivedFile = { ...FILE, id: "1aResentDriveId", name: "Idaho Bee Atlas Determinations, sent again.xlsx" };
    dir = await mkdtemp(join(tmpdir(), "determination-sheet-"));
    await received([row("26000001")], "Determinations", again);
    expect(await load()).toMatchObject({ recorded: 0, alreadyRecorded: 1 });
    expect(await rows(conn, `SELECT count(*) FROM determination WHERE channel = 'worksheet_import'`)).toEqual([[1n]]);
  });

  test("a re-sent sheet dates the determination it matched, never another person's that is the record", async () => {
    await received([row("26000001")]);
    expect((await load()).recorded).toBe(1);
    // Another marked person's undated determination of the same name is recorded later, so it is the record.
    const [[b]] = (await rows(conn, `INSERT INTO person (display_name) VALUES ('Bea Other') RETURNING entity_id`)) as [[number]];
    await markEveryName(conn, b);
    await conn.run(`
      INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id, verbatim_identification, recorded_at)
      SELECT sp.entity_id, d.animal_id, false, 'in_app', ${b}, 'x', now() + INTERVAL 1 DAY
      FROM specimen sp JOIN determination d ON d.specimen_id = sp.entity_id WHERE sp.field_number = '26000001' AND d.channel = 'worksheet_import'`);
    await markEveryName(conn, await personId("Skyler Burrows"));
    expect(await rows(conn, `SELECT determiner_id = ${b} FROM determination_of_record`)).toEqual([[true]]);
    const again: ReceivedFile = { ...FILE, id: "1aResentDatedDriveId", name: "Idaho Bee Atlas Determinations, dated.xlsx" };
    dir = await mkdtemp(join(tmpdir(), "determination-sheet-"));
    await received([row("26000001", { "ID Date": String(CURRENT_SEASON) })], "Determinations", again);
    expect(await load()).toMatchObject({ recorded: 0, alreadyRecorded: 1, dated: 1 });
    expect(await rows(conn, `SELECT channel, determined_on_precision FROM determination ORDER BY entity_id`)).toEqual([
      ["worksheet_import", "year"],
      ["in_app", null],
    ]);
  });

  test("every written form of the date identified is read; a month is read as a month and held only when it cannot be the date", async () => {
    await received([
      row("26000001", { "ID Date": String(JULY_14 + 30) }),
      row("26000002", { "ID Date": `${SEASON}-08-02` }),
      row("26000003", { "ID Date": `8/3/${SEASON}` }),
      row("26000004", { "ID Date": `VIII/4/${SEASON}` }),
      row("26000005", { "ID Date": String(SEASON) }),
      row("26000006", { "ID Date": `${SEASON}-08` }),
      row("26000007", { "ID Date": `${SEASON}-06` }),
      row("26000008", { "ID Date": `${SEASON}-12` }),
      row("26000009", { "ID Date": `${SEASON}-07` }),
    ]);
    const result = await load();
    expect(await rows(
      conn,
      `SELECT sp.field_number, CAST(d.determined_on AS VARCHAR), d.determined_on_precision
       FROM determination d JOIN specimen sp ON sp.entity_id = d.specimen_id ORDER BY 1`,
    )).toEqual([
      ["26000001", `${SEASON}-08-13`, null],
      ["26000002", `${SEASON}-08-02`, null],
      ["26000003", `${SEASON}-08-03`, null],
      ["26000004", `${SEASON}-08-04`, null],
      ["26000005", `${SEASON}-01-01`, "year"],
      ["26000006", `${SEASON}-08-01`, "month"],
      ["26000009", `${SEASON}-07-01`, "month"],
    ]);
    expect(await heldRows()).toEqual([
      ["8", "26000007", "identified_disagrees"],
      ["9", "26000008", "identified_disagrees"],
    ]);
    expect(result.held.identified_disagrees).toBe(2);
  });

  test("the event date that confirms the number counts only as a day: a year or a month of it is held as unreadable", async () => {
    await received([
      row("26000001", { verbatimEventDate: String(SEASON) }),
      row("26000002", { verbatimEventDate: `${SEASON}-07` }),
      row("26000003", { verbatimEventDate: `${SEASON}-07-14` }),
    ]);
    expect((await load()).recorded).toBe(1);
    expect(await heldRows()).toEqual([
      ["2", "26000001", "date_unreadable"],
      ["3", "26000002", "date_unreadable"],
    ]);
  });

  test("f and m are read, a caste word in the sex column is recorded as that caste, and an unknown word is held", async () => {
    await received([
      row("26000001", { sex: "f" }),
      row("26000002", { sex: "M" }),
      row("26000003", { sex: "queen" }),
      row("26000004", { sex: "worker" }),
      row("26000005", { sex: "drone" }),
      row("26000006", { sex: "larva" }),
    ]);
    const result = await load();
    expect(result.recorded).toBe(5);
    expect(await rows(
      conn,
      `SELECT sp.field_number, d.sex, d.caste FROM determination d JOIN specimen sp ON sp.entity_id = d.specimen_id ORDER BY 1`,
    )).toEqual([
      ["26000001", "female", null],
      ["26000002", "male", null],
      ["26000003", "female", "gyne"],
      ["26000004", "female", "worker"],
      ["26000005", "male", "drone"],
    ]);
    expect(await heldRows()).toEqual([["7", "26000006", "sex_unreadable"]]);
  });

  test("a row with a caste is recorded over a standing determination without it, and skipped where the standing one has it", async () => {
    await conn.run(`INSERT INTO person (display_name) VALUES ('Skyler Burrows')`);
    const burrows = await personId("Skyler Burrows");
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, sex, caste, determiner_id, determiner_name, is_expert, channel, recorded_at)
       SELECT sp.entity_id, (SELECT entity_id FROM animal WHERE scientific_name = 'Lasioglossum sisymbrii'), 'female',
              CASE sp.field_number WHEN '26000002' THEN 'worker' END, ${burrows}, 'S.Burrows', true, 'legacy_import', TIMESTAMPTZ '2026-01-01 00:00:00+00'
       FROM specimen sp WHERE sp.field_number IN ('26000001', '26000002')`,
    );
    await received([row("26000001", { sex: "worker" }), row("26000002", { sex: "worker" })]);
    expect(await load()).toMatchObject({ recorded: 1, alreadyRecorded: 1, createdPeople: [] });
    expect(await rows(
      conn,
      `SELECT sp.field_number, d.caste FROM determination d JOIN specimen sp ON sp.entity_id = d.specimen_id
       WHERE d.channel = 'worksheet_import'`,
    )).toEqual([["26000001", "worker"]]);
  });

  test("a determiner written with other capitals and full stops than the alias file's is the same person", async () => {
    await conn.run(`INSERT INTO person (display_name) VALUES ('Skyler Burrows')`);
    await received([row("26000001", { identifiedBy: "SBURROWS" }), row("26000002", { identifiedBy: "s.Burrows" })]);
    expect(await load()).toMatchObject({ recorded: 2, createdPeople: [] });
    expect((await determinations()).map((r) => [r[5], r[6]])).toEqual([
      ["Skyler Burrows", "SBURROWS"],
      ["Skyler Burrows", "s.Burrows"],
    ]);
  });

  test("two people whose display names differ only in capitals hold the row as ambiguous, naming each with their id, and nobody is created", async () => {
    await conn.run(`INSERT INTO person (display_name) VALUES ('Skyler Burrows'), ('skyler burrows')`);
    await received([row("26000001")]);
    const result = await load();
    expect(result).toMatchObject({ recorded: 0, createdPeople: [] });
    expect(result.held.determiner_ambiguous).toBe(1);
    expect(await heldRows()).toEqual([["2", "26000001", "determiner_ambiguous"]]);
    const csv = await readFile(join(dir, "held.csv"), "utf8");
    const [a, b] = ((await rows(conn, `SELECT entity_id FROM person WHERE lower(display_name) = 'skyler burrows' ORDER BY entity_id`)) as [[number]]).map((r) => r[0]);
    expect(csv).toContain(`2 people could be meant: Skyler Burrows (person ${a}), skyler burrows (person ${b})`);
    expect(await rows(conn, `SELECT count(*) FROM person WHERE lower(display_name) = 'skyler burrows'`)).toEqual([[2n]]);
  });

  test("a person the alias file names and the store lacks is created once, for rows no hold stopped", async () => {
    await received([row("26000001"), row("26000002"), row("26000003", { specificEpithet: "nonexistens" })]);
    const result = await load();
    expect(result).toMatchObject({ recorded: 2, createdPeople: ["Skyler Burrows"] });
    expect(await rows(conn, `SELECT given_name, family_name FROM person WHERE display_name = 'Skyler Burrows'`)).toEqual([["Skyler", "Burrows"]]);
    expect(new Set((await determinations()).map((r) => r[5]))).toEqual(new Set(["Skyler Burrows"]));
  });

  test("a date the sheet gives to the month is printed as a month where the standing date differs", async () => {
    await received([row("26000001"), row("26000002")]);
    await load();
    await conn.run(`UPDATE determination SET determined_on = DATE '${SEASON}-09-01', determined_on_precision = 'month'`);
    const second: ReceivedFile = { ...FILE, id: "1aIdahoMonthsDriveId", name: "Idaho Bee Atlas Determination Months.xlsx" };
    dir = await mkdtemp(join(tmpdir(), "determination-sheet-"));
    await received([row("26000001", { "ID Date": `${SEASON}-10` }), row("26000002", { "ID Date": `${SEASON}-09` })], "Determinations", second);
    const result = await load();
    expect(result).toMatchObject({ recorded: 0, alreadyRecorded: 2, dated: 0 });
    expect(result.dateKept).toEqual([{ fieldNumber: "26000001", stands: `${SEASON}-09`, sheet: `${SEASON}-10` }]);
  });

  test("two people both named exactly as the alias gives hold the row as ambiguous, told apart by id", async () => {
    await conn.run(`INSERT INTO person (display_name) VALUES ('Skyler Burrows'), ('Skyler Burrows')`);
    await received([row("26000001")]);
    expect(await load()).toMatchObject({ recorded: 0, createdPeople: [] });
    const ids = ((await rows(conn, `SELECT entity_id FROM person WHERE display_name = 'Skyler Burrows' ORDER BY entity_id`)) as [[number]]).map((r) => r[0]);
    expect(await readFile(join(dir, "held.csv"), "utf8")).toContain(`2 people could be meant: Skyler Burrows (person ${ids[0]}), Skyler Burrows (person ${ids[1]})`);
  });

  test("two alias lines giving one name to different people hold the row as ambiguous, naming both", async () => {
    const aliases = join(dir, "aliases.csv");
    await writeFile(aliases, "alias,person\nS.Burrows,Skyler Burrows\ns.burrows,Sam Burrows\n");
    await received([row("26000001")]);
    const result = await loadDeterminationSheet(conn, { dir, now: NOW, determinerAliases: aliases });
    expect(result).toMatchObject({ recorded: 0, createdPeople: [] });
    expect(result.held.determiner_ambiguous).toBe(1);
    const csv = await readFile(join(dir, "held.csv"), "utf8");
    expect(csv).toContain("different people: Skyler Burrows, Sam Burrows");
  });

  test("a written determiner that names nobody, such as a full stop, is held as unknown", async () => {
    await received([row("26000001", { identifiedBy: "." })]);
    const result = await load();
    expect(result.recorded).toBe(0);
    expect(await heldRows()).toEqual([["2", "26000001", "determiner_unknown"]]);
  });

  test("a person the alias file names in two spellings, and the store lacks, is created once and both rows name them", async () => {
    const aliases = join(dir, "aliases.csv");
    await writeFile(aliases, "alias,person\nS.Burrows,Skyler Burrows\nSky Burrows,skyler burrows\n");
    await received([row("26000001"), row("26000002", { identifiedBy: "Sky Burrows" })]);
    const result = await loadDeterminationSheet(conn, { dir, now: NOW, determinerAliases: aliases });
    expect(result).toMatchObject({ recorded: 2, createdPeople: ["Skyler Burrows"] });
    expect(await rows(conn, `SELECT count(*) FROM person WHERE lower(display_name) = 'skyler burrows'`)).toEqual([[1n]]);
    expect(new Set((await determinations()).map((r) => r[5]))).toEqual(new Set(["Skyler Burrows"]));
  });

  test("a person whose display name differs from the alias's only in capitals is used, and nobody is created", async () => {
    await conn.run(`INSERT INTO person (display_name) VALUES ('SKYLER BURROWS')`);
    await received([row("26000001")]);
    expect(await load()).toMatchObject({ recorded: 1, createdPeople: [] });
    expect((await determinations()).map((r) => r[5])).toEqual(["SKYLER BURROWS"]);
  });

  test("a cell is trimmed of every kind of white space: a trailing line break is read, a lone tab is blank", async () => {
    await received([
      row("26000001", { sex: "female\n", identifiedBy: "S.Burrows\n" }),
      row("26000002", { sex: "\t" }),
    ]);
    expect(await load()).toMatchObject({ recorded: 2 });
    expect((await determinations()).map((r) => [r[4], r[6]])).toEqual([["female", "S.Burrows"], [null, "S.Burrows"]]);
  });

  test("a row saying female is skipped as recorded where the standing determination is a female worker", async () => {
    await conn.run(`INSERT INTO person (display_name) VALUES ('Skyler Burrows')`);
    const burrows = await personId("Skyler Burrows");
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, sex, caste, determiner_id, determiner_name, is_expert, channel, recorded_at)
       SELECT sp.entity_id, (SELECT entity_id FROM animal WHERE scientific_name = 'Lasioglossum sisymbrii'), 'female', 'worker', ${burrows}, 'S.Burrows', true,
              'legacy_import', TIMESTAMPTZ '2026-01-01 00:00:00+00'
       FROM specimen sp WHERE sp.field_number = '26000001'`,
    );
    await received([row("26000001")]);
    expect(await load()).toMatchObject({ recorded: 0, alreadyRecorded: 1 });
  });

  test("a month-precision date fills a standing determination that has no date, with its precision", async () => {
    await received([row("26000001")]);
    await load();
    const second: ReceivedFile = { ...FILE, id: "1aIdahoMonthFillDriveId", name: "Idaho Bee Atlas Determination Month Fill.xlsx" };
    dir = await mkdtemp(join(tmpdir(), "determination-sheet-"));
    await received([row("26000001", { "ID Date": `${SEASON}-10` })], "Determinations", second);
    expect(await load()).toMatchObject({ recorded: 0, alreadyRecorded: 1, dated: 1 });
    expect(await rows(conn, `SELECT CAST(determined_on AS VARCHAR), determined_on_precision FROM determination`)).toEqual([[`${SEASON}-10-01`, "month"]]);
  });

  test("the tab is the workbook's first unless one is named", async () => {
    // The workbook stores the name escaped as XML (Bees &amp; Wasps), and read_xlsx wants it decoded.
    await received([row("26000001")], "Bees & Wasps");
    expect((await load()).sheet).toBe("Bees & Wasps");
    // JULY_14 is the clean sample's date; were the fixture to move, every date check above would hold for the wrong reason.
    expect(currentSeasonDate(7, 14)).toBe(`${CURRENT_SEASON}-07-14`);
  });
});
