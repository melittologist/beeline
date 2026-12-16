import { describe, expect, it } from "vitest";
import { Kysely } from "kysely";
import { DuckDbDialect } from "kysely-duckdb";
import type { Dialect } from "kysely";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { ALL, EMPTY_QUERY, STAFF_READER, SPECIMEN_SORT_KEYS, listSpecimens, nameDeterminations, specimenPageQuery, type ListingQuery } from "../src/app/listings.js";
import type { Database } from "../src/model.js";
import { SETTLED_SEASON, createMemoryDb, insertCleanSample, rows, scratchPaths, markStoredExperts, unmarkEveryName } from "./helpers.js";

/**
 * The Determination column of the Specimens listing (beeline-wpqm.7): one cell, two lines, the specimen's newest
 * volunteer determination and its newest expert determination, read by the page alone.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const copy = en.listings.specimens;

/** The statement that reads the two determinations, recognised by its window. */
const READS_DETERMINATIONS = "PARTITION BY x.specimen_id, x.counts_as_expert";

const day = (month: number, dayOfMonth: number) => new Date(`${SETTLED_SEASON}-${String(month).padStart(2, "0")}-${String(dayOfMonth).padStart(2, "0")}T12:00:00`);
const dayText = (month: number, dayOfMonth: number) => en.format.date(day(month, dayOfMonth));

/**
 * One sample with five specimens, field numbers 26000001 to 26000005:
 *  1. a volunteer and an expert, each with a determiner and a day; the volunteer's is the newest thing recorded
 *  2. a volunteer only, with no determiner and no date
 *  3. an expert only, known to the year, with a qualifier, recorded most recently of the experts'
 *  4. neither
 *  5. two volunteers and two experts: the newer of each is shown
 * Expert determinations were recorded at 1: five days ago, 3: one day ago, 5: two days ago (and ten days ago).
 */
async function setup(readAs: "staff" | "volunteer" = "staff") {
  const { instance, conn } = await createMemoryDb();
  const events: string[] = [];
  const db = new Kysely<Database>({
    dialect: new DuckDbDialect({ database: instance, tableMappings: {} }) as unknown as Dialect,
    log: (event) => {
      if (event.level === "query") events.push(event.query.sql);
    },
  });
  const person = async (given: string, family: string) =>
    ((await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${given} ${family}', '${given}', '${family}') RETURNING entity_id`))[0] as [number])[0];
  const staff = await person("Sam", "Staff");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  const vera = await person("Vera", "Quillfeather");
  const ed = await person("Ed", "Marlowe");
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Bombus', entity_id FROM animal WHERE scientific_name = 'Apidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Bombus vosnesenskii', entity_id FROM animal WHERE scientific_name = 'Bombus'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Andrena')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Osmia')`);

  const sampleId = await insertCleanSample(conn, { collector_id: String(vera), sample_number: "'A-1'", specimen_count: "5", locality: "'Corvallis'" });
  // An older sample, so that the date order runs one way and the other (specimen 6, no determinations).
  const olderId = await insertCleanSample(conn, {
    collector_id: String(vera),
    sample_number: "'A-0'",
    specimen_count: "1",
    date_start: `DATE '${SETTLED_SEASON}-01-05'`,
    date_end: `DATE '${SETTLED_SEASON}-01-05'`,
  });
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${olderId}, 1, '26000006')`);
  const specimen: number[] = [];
  for (let n = 1; n <= 5; n++) {
    specimen.push(
      ((await rows(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, ${n}, '2600000${n}') RETURNING entity_id`))[0] as [number])[0],
    );
  }
  const determine = (
    n: number,
    over: { name: string; expert: boolean; by?: number | string | null; on?: string | null; precision?: "month" | "year"; qualifier?: "cf."; ago: string },
  ) =>
    conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id, determiner_name, determined_on, determined_on_precision, qualifier, recorded_at)
       SELECT ${specimen[n - 1]}, entity_id, ${over.expert}, 'legacy_import',
              ${typeof over.by === "number" ? over.by : "NULL"}, ${typeof over.by === "string" ? `'${over.by}'` : "NULL"},
              ${over.on ? `DATE '${over.on}'` : "NULL"}, ${over.precision ? `'${over.precision}'` : "NULL"},
              ${over.qualifier ? `'${over.qualifier}'` : "NULL"}, now() - INTERVAL ${over.ago}
       FROM animal WHERE scientific_name = '${over.name}'`,
    );
  await determine(1, { name: "Andrena", expert: false, by: vera, on: `${SETTLED_SEASON}-05-02`, ago: "'-1 hours'" });
  await determine(1, { name: "Bombus vosnesenskii", expert: true, by: ed, on: `${SETTLED_SEASON}-06-03`, ago: "'5 days'" });
  await determine(2, { name: "Andrena", expert: false, ago: "'0 hours'" });
  await determine(3, { name: "Bombus vosnesenskii", expert: true, by: "Ed Marlowe", on: `${SETTLED_SEASON}-01-01`, precision: "year", qualifier: "cf.", ago: "'1 days'" });
  await determine(5, { name: "Andrena", expert: false, by: vera, on: `${SETTLED_SEASON}-04-01`, ago: "'30 days'" });
  await determine(5, { name: "Osmia", expert: false, by: vera, on: `${SETTLED_SEASON}-04-09`, ago: "'20 days'" });
  await determine(5, { name: "Andrena", expert: true, by: ed, on: `${SETTLED_SEASON}-03-01`, ago: "'10 days'" });
  await determine(5, { name: "Bombus", expert: true, by: ed, on: `${SETTLED_SEASON}-03-02`, ago: "'2 days'" });

  await markStoredExperts(conn);
  const app = createApp({
    ...(await scratchPaths()),
    db,
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => (readAs === "staff" ? { personId: staff, login: "staff", iconUrl: null } : { personId: vera, login: "vera", iconUrl: null }),
  });
  const get = async (path: string) => {
    const res = await app.request(path);
    expect(res.status, path).toBe(200);
    return res;
  };
  return { app, db, conn, events, specimen, staff, vera, get, getText: async (path: string) => (await get(path)).text() };
}

/**
 * What a person reads in the Determination cell of one row: the hidden prefixes are read aloud, so they are kept.
 * The tags are dropped by splitting on them; this compares text in a test and is not a sanitizer.
 */
function cellOf(html: string, fieldNumber: string): string[] {
  const row = html.split("<tr").find((r) => r.includes(`>${fieldNumber}<`));
  if (row === undefined) throw new Error(`no row for ${fieldNumber}`);
  const lines = [...row.matchAll(/<div><span class="visually-hidden">(Volunteer:|Expert:)<\/span>(.*?)<\/div>/gs)];
  return lines.map((m) => `${m[1]} ${m[2]!.split(/<[^>]+>/).join("").replace(/\s+/g, " ").trim()}`);
}

const fieldOrder = (html: string) => [...html.matchAll(/>(2600000\d)</g)].map((m) => m[1]!).filter((v, i, all) => all.indexOf(v) === i);

describe("the Determination cell", () => {
  it("shows the volunteer's line, then the expert's, each with its determiner and date", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000001")).toEqual([
      `Volunteer: Andrena (Vera Quillfeather, ${dayText(5, 2)})`,
      `Expert: Bombus vosnesenskii (Ed Marlowe, ${dayText(6, 3)})`,
    ]);
  });

  it("shows a determination the source called expert on the volunteer line when staff have not marked its determiner (beeline-jwjf)", async () => {
    const { getText, conn } = await setup();
    const [[ed]] = (await rows(conn, `SELECT entity_id FROM person WHERE display_name = 'Ed Marlowe'`)) as [[number]];
    await unmarkEveryName(conn, ed);
    const html = await getText("/specimens?scope=all");
    // Specimen 1's Bombus vosnesenskii was Ed's, and no longer counts as an expert's: the expert line is empty. It is
    // now the newest of the volunteer line, since the old system's volunteer-field name is outranked by an expert-field one.
    expect(cellOf(html, "26000001")).toEqual([`Volunteer: Bombus vosnesenskii (Ed Marlowe, ${dayText(6, 3)})`, `Expert: ${copy.noExpertDetermination}`]);
    // Specimen 3 names Ed only as written, with no person to judge, so the source's word stands.
    expect(cellOf(html, "26000003")[1]).toContain("Ed Marlowe");
  });

  it("writes a name with its rank styling and a qualifier before the epithet, as the listing always has", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(html).toContain("<i>Bombus</i> <i>vosnesenskii</i>");
    expect(html).toContain("<i>Bombus</i> cf. <i>vosnesenskii</i>");
  });

  it("shows a volunteer's line alone, with no parentheses when it has neither a determiner nor a date", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000002")).toEqual(["Volunteer: Andrena", `Expert: ${copy.noExpertDetermination}`]);
  });

  it("shows an expert's line alone, with a year-only date as the year", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000003")).toEqual([`Volunteer: ${copy.noVolunteerDetermination}`, `Expert: Bombus cf. vosnesenskii (Ed Marlowe, ${SETTLED_SEASON})`]);
  });

  it("shows both absences for a specimen nobody has determined, in the quiet style through Absent", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000004")).toEqual([`Volunteer: ${copy.noVolunteerDetermination}`, `Expert: ${copy.noExpertDetermination}`]);
    expect(html).toContain(`<span class="quiet absent">${copy.noExpertDetermination}</span>`);
    expect(html).not.toContain(">not determined<");
  });

  it("shows the newest of each kind when a specimen has several, by recorded_at", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000005")).toEqual([
      `Volunteer: Osmia (Vera Quillfeather, ${dayText(4, 9)})`,
      `Expert: Bombus (Ed Marlowe, ${dayText(3, 2)})`,
    ]);
  });

  it("says each line apart for a screen reader, with a prefix from the message catalog", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(html).toContain(`<span class="visually-hidden">${copy.volunteerPrefix}</span>`);
    expect(html).toContain(`<span class="visually-hidden">${copy.expertPrefix}</span>`);
    expect(copy.volunteerPrefix).toBe("Volunteer:");
    expect(copy.expertPrefix).toBe("Expert:");
  });

  it("replaces the Determined by and Determined columns, and has no expert chip", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    expect(html).not.toContain("Determined by");
    expect(html).not.toContain("<span>Determined</span>");
    expect(html).toContain("<span>Determination</span>");
    expect(html).not.toContain('class="chip"');
  });
});

describe("the Determination column's menu", () => {
  it("holds one order, Recently determined, with a hint, and today's two filters", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all");
    const menu = html.slice(html.indexOf(`aria-label="Determination: sort and filter"`));
    const panel = menu.slice(0, menu.indexOf("</details>"));
    expect(panel).toContain(`>${copy.sortRecentlyDetermined}</a>`);
    expect(panel).toContain(copy.sortRecentlyDeterminedHint);
    expect(panel).not.toContain("A to Z");
    expect(panel).not.toContain("Newest first");
    expect(panel).toContain('name="taxon"');
    expect(panel).toContain('name="det"');
    expect(panel.match(/<a href=/g)).toHaveLength(1);
  });

  it("orders by when the expert determination was recorded, newest first, and the rest last in the listing's own order", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all&sort=determined&dir=desc");
    // 3 (a day ago), 5 (two), 1 (five); then 2 (a volunteer's, though recorded last of all) and 4, which have none.
    expect(fieldOrder(html)).toEqual(["26000003", "26000005", "26000001", "26000002", "26000004", "26000006"]);
    expect(html).toContain('aria-sort="descending"');
  });

  it("puts the specimens with no expert determination last in the other direction too", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all&sort=determined&dir=asc");
    expect(fieldOrder(html)).toEqual(["26000001", "26000005", "26000003", "26000002", "26000004", "26000006"]);
  });
});

describe("an order the page no longer has a column for", () => {
  it("gives what /specimens gives with no sort, whatever direction the address carries", async () => {
    const { getText } = await setup();
    const plain = await getText("/specimens?scope=all");
    // Newest sample first: the default date order, so 26000006 (the older sample) is last.
    expect(fieldOrder(plain).at(-1)).toBe("26000006");
    for (const key of ["determiner", "determination"]) {
      for (const dir of ["", "&dir=asc", "&dir=desc"]) {
        const html = await getText(`/specimens?scope=all&sort=${key}${dir}`);
        expect(fieldOrder(html), key + dir).toEqual(fieldOrder(plain));
        expect(html.match(/<th[^>]* aria-sort="descending"/g), key + dir).toHaveLength(1);
        expect(html.match(/<th[^>]* aria-sort="ascending"/g), key + dir).toBeNull();
      }
    }
  });

  it("writes paging links in the order in force, not the retired key", async () => {
    const { getText } = await setup();
    const html = await getText("/specimens?scope=all&sort=determiner");
    expect(html).not.toContain("sort=determiner");
  });

  it("is rewritten by the page's query alone: the keys stay valid for the API", () => {
    const query = (sort: ListingQuery["sort"], dir: ListingQuery["dir"] = "asc"): ListingQuery => ({ ...EMPTY_QUERY, scope: ALL, sort, dir });
    expect(specimenPageQuery(query("determiner"))).toMatchObject({ sort: "date", dir: "desc" });
    expect(specimenPageQuery(query("determination"))).toMatchObject({ sort: "date", dir: "desc" });
    expect(specimenPageQuery(query("determined")).sort).toBe("determined");
    expect(specimenPageQuery(query("field")).sort).toBe("field");
    expect(SPECIMEN_SORT_KEYS).toContain("determiner");
    expect(SPECIMEN_SORT_KEYS).toContain("determination");
  });

  it("still orders by the name and by the determiner where the API asks, which does not go through the page's rewrite", async () => {
    const { db } = await setup();
    const fields = async (sort: "determination" | "determiner", dir: "asc" | "desc") =>
      (await listSpecimens(db, { ...EMPTY_QUERY, scope: ALL, sort, dir }, 0, STAFF_READER, { hostNames: new Map() })).rows.map((r) => r.field_number);
    // Names of record: 1, 3 and 5 are Bombus, 2 is Andrena, 4 and 6 have none (last either way).
    const byName = await fields("determination", "asc");
    expect(byName[0]).toBe("26000002");
    expect(byName.slice(-2).sort()).toEqual(["26000004", "26000006"]);
    const byNameDesc = await fields("determination", "desc");
    expect(byNameDesc.slice(0, 3).sort()).toEqual(["26000001", "26000003", "26000005"]);
    expect(byNameDesc.slice(-2).sort()).toEqual(["26000004", "26000006"]);
    // Determiners of record: Ed Marlowe on 1, 3 and 5; 2 has none (last, with 4 and 6).
    const byDeterminer = await fields("determiner", "asc");
    expect(byDeterminer.slice(0, 3).sort()).toEqual(["26000001", "26000003", "26000005"]);
    expect(byDeterminer.slice(-3).sort()).toEqual(["26000002", "26000004", "26000006"]);
  });

  it("shows the one order as in force only in the direction its row and hint describe", async () => {
    const { getText } = await setup();
    const menuOf = async (dir: string) => {
      const html = await getText(`/specimens?scope=all&sort=determined&dir=${dir}`);
      const menu = html.slice(html.indexOf(`aria-label="Determination: sort and filter"`));
      return menu.slice(0, menu.indexOf("</details>"));
    };
    const inForce = new RegExp(`aria-current="true"><span class="row-icon">.*</span>${copy.sortRecentlyDetermined}</a>`);
    expect(await menuOf("desc")).toMatch(inForce);
    // Typed by hand, oldest first is honoured and the heading says ascending, but the row says newest first, so it is not marked.
    expect(await menuOf("asc")).not.toMatch(inForce);
  });
});

describe("the cell's parts and readers", () => {
  it("writes a month-only date as the month and year", async () => {
    const { getText, conn } = await setup();
    await conn.run(`UPDATE determination SET determined_on_precision = 'month' WHERE determined_on = DATE '${SETTLED_SEASON}-06-03'`);
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000001")[1]).toBe(`Expert: Bombus vosnesenskii (Ed Marlowe, ${en.format.datePrecise(day(6, 3), "month")})`);
  });

  it("writes a determiner with no date, and a date with no determiner, each alone in the parentheses", async () => {
    const { getText, conn } = await setup();
    await conn.run(`UPDATE determination SET determined_on = NULL WHERE is_expert = false AND determined_on = DATE '${SETTLED_SEASON}-05-02'`);
    await conn.run(`UPDATE determination SET determiner_id = NULL, determiner_name = NULL WHERE is_expert AND determined_on = DATE '${SETTLED_SEASON}-06-03'`);
    const html = await getText("/specimens?scope=all");
    expect(cellOf(html, "26000001")).toEqual([`Volunteer: Andrena (Vera Quillfeather)`, `Expert: Bombus vosnesenskii (${dayText(6, 3)})`]);
  });

  it("is the same for a reader who is not staff", async () => {
    const { getText } = await setup("volunteer");
    const html = await getText("/specimens");
    expect(cellOf(html, "26000001")).toEqual([
      `Volunteer: Andrena (Vera Quillfeather, ${dayText(5, 2)})`,
      `Expert: Bombus vosnesenskii (Ed Marlowe, ${dayText(6, 3)})`,
    ]);
    expect(cellOf(html, "26000004")).toEqual([`Volunteer: ${copy.noVolunteerDetermination}`, `Expert: ${copy.noExpertDetermination}`]);
  });

  it("refuses to draw the cell without the page's determinations, rather than claiming there are none", async () => {
    const { SpecimenListing } = await import("../src/app/views/listings.js");
    const { db } = await setup();
    const page = await listSpecimens(db, { ...EMPTY_QUERY, scope: ALL }, 0, STAFF_READER, { hostNames: new Map(), withTableCells: true });
    expect(() =>
      String(SpecimenListing({ m: en, query: { ...EMPTY_QUERY, scope: ALL }, page, years: [], currentYear: 2026, atlases: [], programs: [], admin: true, homeAtlas: null } as never)),
    ).toThrow(/determinations/);
  });
});

describe("who asks for the determinations", () => {
  const ASK: ListingQuery = { ...EMPTY_QUERY, scope: ALL };

  it("the page reads them once, by its specimen ids", async () => {
    const { get, events } = await setup();
    events.length = 0;
    await get("/specimens?scope=all");
    expect(events.filter((e) => e.includes(READS_DETERMINATIONS))).toHaveLength(1);
  });

  it("the download does not read them", async () => {
    const { get, events } = await setup();
    events.length = 0;
    await (await get("/specimens.xlsx?scope=all")).arrayBuffer();
    expect(events.filter((e) => e.includes(READS_DETERMINATIONS))).toHaveLength(0);
  });

  it("listSpecimens reads them only when asked, which is what the API's rows and the upload's comparison rely on", async () => {
    const { db, events } = await setup();
    const plain = await listSpecimens(db, ASK, 0, STAFF_READER, { hostNames: new Map() });
    expect(plain.determinations).toBeUndefined();
    expect(events.filter((e) => e.includes(READS_DETERMINATIONS))).toHaveLength(0);
    const asked = await listSpecimens(db, ASK, 0, STAFF_READER, { hostNames: new Map(), withDeterminations: true });
    expect(asked.determinations?.size).toBe(4);
    expect(events.filter((e) => e.includes(READS_DETERMINATIONS))).toHaveLength(1);
  });

  it("reads nothing for no ids, and gives a specimen with neither kind no entry", async () => {
    const { db, specimen } = await setup();
    expect((await nameDeterminations(db, [])).size).toBe(0);
    const found = await nameDeterminations(db, specimen);
    expect(found.has(specimen[3]!)).toBe(false);
    expect(found.get(specimen[1]!)).toMatchObject({ volunteer: { scientific_name: "Andrena", determiner: null, determined_on: null }, expert: null });
  });
});
