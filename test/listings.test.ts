import { en } from "../src/app/messages/en.js";
import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import {
  exportFilename,
  CSV_PAGE_SIZE,
  csvCell,
  csvStream,
  EMPTY_QUERY,
  SPECIMEN_CSV_HEADER,
  STAFF_READER,
  hostNamesOnce,
  listSamples,
  listSpecimens,
  QC_RULE_NAMES,
  QC_STATUSES,
  joinsNeeded,
  SORT_KEYS,
  SORTS,
  SAMPLE_SORT_KEYS,
  SPECIMEN_SORT_KEYS,
  defaultDirection,
  samplesCountQuery,
  specimenListingBase,
  specimenCsvRow,
  textCell,
  listingHref,
  taxonIds,
  MINE,
  parseListingQuery,
  toCsv,
  type ListingQuery,
  type SpecimenRow,
} from "../src/app/listings.js";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { specimenArchiveStream, type IdentificationRow } from "../src/app/dwc-archive.js";
import { readXlsxHere as readXlsx } from "../src/app/xlsx-reader.js";
import { MAX_SHEET_ROWS, columnIndex, columnName, writeXlsx } from "../src/app/xlsx.js";
import * as XLSX from "xlsx";
import { specimenWorkbook } from "../src/app/specimen-workbook.js";
import { SPECIMEN_CHOICES, SPECIMENS_LAYOUT, columnRule } from "../src/app/upload-plan.js";
import { writeProgramArchives } from "../src/app/program-archives.js";
import { refreshPlantCommonNames } from "../src/plant-common-names.js";
import { GENUS_ORDINAL, SPECIES_ORDINAL, rankBand } from "../src/app/listings.js";
import { oregonToday } from "../src/oregon-today.js";
import { createMemoryDb, insertCleanSample, CURRENT_SEASON, rows, scratchPaths, setMethodText, markStoredExperts, unmarkEveryName } from "./helpers.js";

/** A sample's number on /samples: plain text in the cell after the button's, with its source on a line below (beeline-8jj2.2). */
const SAMPLE_CELL_A_TO_C = /<td class="align-code[^>]*>(?:<span[^>]*>)?([A-C]-\d)</g;
const SAMPLE_CELL_D = /<td class="align-code[^>]*>(?:<span[^>]*>)?(D-\d)</g;

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const person = async (conn: Awaited<ReturnType<typeof createMemoryDb>>["conn"], name: string) => {
  // Parted, because a label prints "A. Adams" and that is derived from the
  // parts, never re-split from the display name (src/person-name.ts).
  const [given, family] = name.split(" ");
  const [[id]] = (await (
    await conn.run(
      `INSERT INTO person (display_name, given_name, family_name)
       VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`,
    )
  ).getRows()) as [[number]];
  return id;
};

/**
 * Three collectors, two atlases, and the ground outside both — enough for
 * every scope, filter, and column the listings have.
 *
 * The membership rows are deliberately uneven, because the store's are
 * (beeline-lcl): Bob is a WaBA member who also collects in Nevada, Cleo
 * belongs to Master Melittology itself with no atlas, and nobody has recorded
 * where Alice belongs. Those are three different answers, and a listing has
 * to be able to ask for each of them separately from where a sample fell.
 */
async function listingApp(
  signedInAs: "alice" | "bob" | "staffer" = "alice",
  /** Where the program archives live; nowhere real unless a test says. */
  exports: { dir?: string } = {},
) {
  const { instance, conn } = await createMemoryDb();
  const alice = await person(conn, "Alice Adams");
  const bob = await person(conn, "Bob Barnes");
  const cleo = await person(conn, "Cleo Cortez");
  const staffer = await person(conn, "Sam Staff");

  // One of them has an iNat account, so search-by-login has something to find.
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${alice}, 4242, 'aadams')`);

  const atlas = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;

  // Alice, Oregon: clean, two printed specimens, both determined.
  const a1 = await insertCleanSample(conn, {
    collector_id: String(alice),
    atlas_id: atlas("OBA"),
    sample_number: "'A-1'",
    specimen_count: "2",
    date_start: "DATE '2026-07-14'",
    date_end: "DATE '2026-07-14'",
    locality: "'Corvallis'",
  });
  // A-1 fell inside Ankeny NWR: an Oregon Bee Atlas sample by state, and the
  // National Wildlife Refuges program's by where its point lies (beeline-t0rh).
  await conn.run(
    `INSERT INTO area (source, source_id, kind, name, geom, gazetteer_build)
     VALUES ('usfws', '13588', 'refuge', 'Ankeny NWR', 'POINT (0 0)'::GEOMETRY, 'test')`,
  );
  await conn.run(
    `INSERT INTO sample_area_derivation (sample_id, latitude, longitude, gazetteer_build, rule_version, derived_at)
     VALUES (${a1}, 44.5646, -123.2620, 'test', 1, current_timestamp)`,
  );
  await conn.run(`INSERT INTO sample_area (sample_id, area_source, area_source_id) VALUES (${a1}, 'usfws', '13588')`);
  // Alice, Oregon: no locality, so a blocking finding — and a different year.
  await insertCleanSample(conn, {
    collector_id: String(alice),
    atlas_id: atlas("OBA"),
    sample_number: "'A-2'",
    locality: "NULL",
    date_start: "DATE '2025-06-01'",
    date_end: "DATE '2025-06-01'",
  });
  // Bob, Washington: his numbering, and Alice was there too (beeline-77j).
  const b1 = await insertCleanSample(conn, {
    collector_id: String(bob),
    atlas_id: atlas("WaBA"),
    sample_number: "'B-1'",
    specimen_count: "1",
    county: "'Whatcom'",
    state_province: "'WA'",
    locality: "'Bellingham'",
  });
  await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${b1}, ${alice}, 2)`);
  // Bob alone, Washington: nothing of Alice's in it.
  await insertCleanSample(conn, {
    collector_id: String(bob),
    atlas_id: atlas("WaBA"),
    sample_number: "'B-2'",
    locality: "'Anacortes'",
    state_province: "'WA'",
  });
  // Bob again, Nevada: a member of an atlas, collecting where none reaches.
  await insertCleanSample(conn, {
    collector_id: String(bob),
    atlas_id: "NULL",
    sample_number: "'B-3'",
    locality: "'Gerlach'",
    county: "'Washoe'",
    state_province: "'NV'",
  });
  // Cleo, Nevada: no atlas to be a member of, and that is her answer.
  await insertCleanSample(conn, {
    collector_id: String(cleo),
    atlas_id: "NULL",
    sample_number: "'C-1'",
    locality: "'Fallon'",
    county: "'Churchill'",
    state_province: "'NV'",
  });

  await conn.run(
    `INSERT INTO person_membership (person_id, program_id)
     VALUES (${bob}, ${atlas("WaBA")}), (${cleo}, (SELECT entity_id FROM program WHERE code = 'MM'))`,
  );

  // A slice of taxonomy: family → genus → species, so a family filter has
  // something to descend through.
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
  await conn.run(
    `INSERT INTO animal (rank, scientific_name, parent_id)
     SELECT 'genus', 'Bombus', entity_id FROM animal WHERE scientific_name = 'Apidae'`,
  );
  await conn.run(
    `INSERT INTO animal (rank, scientific_name, parent_id, authorship)
     SELECT 'species', 'Bombus vosnesenskii', entity_id, 'Radoszkowski, 1862'
     FROM animal WHERE scientific_name = 'Bombus'`,
  );
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Andrena')`);

  await conn.run(
    `INSERT INTO specimen (sample_id, specimen_number, field_number)
     VALUES (${a1}, 1, 'OBA00001'), (${a1}, 2, 'OBA00002'), (${b1}, 1, 'WABA0001')`,
  );
  await conn.run(
    `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id,
                                qualifier, verbatim_identification)
     SELECT sp.entity_id, an.entity_id, true, 'legacy_import', ${bob},
            'cf.', 'Bombus cf. vosnesenskii'
     FROM specimen sp, animal an
     WHERE sp.field_number = 'OBA00001' AND an.scientific_name = 'Bombus vosnesenskii'`,
  );
  await markStoredExperts(conn);
  await conn.run(
    `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name)
     SELECT sp.entity_id, an.entity_id, false, 'legacy_import', 'A Volunteer'
     FROM specimen sp, animal an
     WHERE sp.field_number = 'WABA0001' AND an.scientific_name = 'Andrena'`,
  );

  // Admin is a person_admin row now, not a config list (beeline-eft).
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staffer})`);

  const people = { alice, bob, staffer };
  const db = createKysely(instance);
  const app = createApp({
    ...(await scratchPaths()),
    db,
    // Sandbox, not development: development makes everyone an admin, which
    // is exactly what these tests need to tell apart (beeline-6va).
    config: { environment: "sandbox" as const, origin: "http://localhost:3054", exportsDir: exports.dir },
    inat: unusedInat,
    resolveSession: async () => ({ personId: people[signedInAs], login: signedInAs, iconUrl: null }),
  });
  return { app, db, conn, ...people };
}

/** Catalog text as the page's markup spells it: a notice with an apostrophe in it is found by its escaped form, never its raw one. */
const inPage = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const get = async (app: Awaited<ReturnType<typeof listingApp>>["app"], path: string) => {
  const res = await app.request(path);
  expect(res.status, path).toBe(200);
  return res.text();
};

/**
 * The specimens a person is shown, as rows of text under every column heading, header first. The specimens listing
 * has no CSV any more (beeline-kgyd.5), and its Excel file holds only a few columns, so a test of what the listing
 * selects, withholds or says in a column the Excel file lacks reads it where the Excel file and the API's rows read it:
 * the listing's own query and reader, and the row mapper both use (`specimenCsvRow`), as the person's session would.
 */
async function specimenTable(
  fx: Pick<Awaited<ReturnType<typeof listingApp>>, "db" | "alice" | "bob" | "staffer">,
  search: string,
  as: "alice" | "bob" | "staffer" = "staffer",
): Promise<string[][]> {
  const personId = fx[as];
  const reader = as === "staffer" ? STAFF_READER : { staff: false, personIds: [personId] };
  const query = parseListingQuery(new URLSearchParams(search), { atlasCodes: ["OBA", "WaBA"] });
  const page = await listSpecimens(fx.db, query, personId, reader, {
    limit: 10_000,
    offset: 0,
    withTotal: false,
    hostNames: await hostNamesOnce(fx.db)(),
  });
  return [[...SPECIMEN_CSV_HEADER], ...page.rows.map((r) => specimenCsvRow(r, page).map((v) => textCell(v) ?? ""))];
}

describe("sample listing", () => {
  it("shows every sample the signed-in person collected, and nobody else's", async () => {
    const { app } = await listingApp();
    const body = await get(app, "/samples");
    expect(body).toContain("A-1");
    expect(body).toContain("A-2");
    // Bob's trap line, which Alice also collected: hers to see.
    expect(body).toContain("B-1");
    // The label form, because that is the name that will be printed.
    expect(body).toContain("B. Barnes");
    // Bob's full name is only the name's hover text (title), never the text shown.
    expect(body).not.toMatch(/>Bob Barnes</);
    // Bob's solo sample stays his.
    expect(body).not.toContain("B-2");
    expect(body).toContain("3 samples");
  });

  it("shows each row's Specimens cell by stage, and no Flags column (beeline-ik0d, beeline-8jj2.4)", async () => {
    const { app } = await listingApp();
    const body = await get(app, "/samples");
    // A-2 is from a settled season and nobody released it, so its places never print; the held-back line, with a blocking
    // flag's name and its explanation, is test/samples-specimens-cell.test.ts's.
    expect(body).toContain(en.listings.filters.neverPrintedCount(3));
    expect(body).not.toContain("flag-chips");
    expect(body).not.toContain("Flags</span>");
  });

  it("says what a sample and a specimen are under each heading, filtered or not", async () => {
    const { app } = await listingApp();
    const samples = en.listings.samples.intro;
    const specimens = en.listings.specimens.intro;
    for (const path of ["/samples", "/samples?scope=all&q=A-1"]) {
      const body = await get(app, path);
      expect(body).toContain(`${samples.before} <a href="/specimens">${samples.link}</a>${samples.after}`);
      expect(body.indexOf(samples.before)).toBeGreaterThan(body.indexOf("<h1>"));
    }
    for (const path of ["/specimens", "/specimens?scope=all&q=A-1"]) {
      const body = await get(app, path);
      expect(body).toContain(`${specimens.before} <a href="/samples">${specimens.link}</a>${specimens.after}`);
    }
  });

  it("links no row to an observation iNaturalist no longer has (beeline-wcc6)", async () => {
    const { app, conn } = await listingApp();
    await conn.run(`UPDATE sample SET inat_observation_id = 5551 WHERE sample_number = 'A-1'`);
    const link = "https://www.inaturalist.org/observations/5551";
    // Cited and not read yet: the link is worth following.
    expect(await get(app, "/samples")).toContain(link);
    // iNaturalist answered without it: there is no page there.
    await conn.run(`INSERT INTO observation_absent (inat_id) VALUES (5551)`);
    const body = await get(app, "/samples");
    expect(body).toContain("A-1");
    expect(body).not.toContain(link);
  });

  it("starts a volunteer at their own records, and lets them see everybody's", async () => {
    const { app } = await listingApp();
    const mine = await get(app, "/samples");
    expect(mine).toContain("3 samples");
    expect(mine).toContain(`name="scope"`);
    // Every record is open to everyone signed in (beeline-20w3).
    const all = await get(app, "/samples?scope=all");
    expect(all).toContain("6 samples");
    expect(all).toContain("B-2");
    // And they are told why some of them say less about where.
    expect(all).toContain(en.listings.scope.withheldNote);
  });

  it("lets staff scope to an atlas, or to all of them", async () => {
    const { app } = await listingApp("staffer");
    // Sam collects nothing: their own listing is empty, not everyone's.
    expect(await get(app, "/samples")).toContain("None of your collecting has reached Beeline yet");

    const wa = await get(app, "/samples?scope=WaBA");
    expect(wa).toContain("B-1");
    expect(wa).toContain("B-2");
    expect(wa).not.toContain("A-1");

    const all = await get(app, "/samples?scope=all");
    expect(all).toContain("6 samples");
    // Staff see every location, so the note about hidden ones is not theirs.
    expect(all).not.toContain(en.listings.scope.withheldNote);
  });

  // The two axes, and the point is that they disagree: B-3 is outside every
  // atlas AND collected by a WaBA member, so neither control alone finds
  // what the other one does (beeline-lcl).
  it("scopes to the ground outside every atlas, members travelling included", async () => {
    const { app } = await listingApp("staffer");
    const outside = await get(app, "/samples?scope=outside");
    expect(outside).toContain("2 samples");
    expect(outside).toContain("B-3");
    expect(outside).toContain("C-1");
    expect(outside).not.toContain("B-2");
  });

  // An atlas is a kind of program, so the one dropdown lists them all
  // (beeline-t0rh): choosing the refuge program finds A-1, and choosing OBA
  // still finds it too, since a refuge sample is both.
  it("scopes to the National Wildlife Refuges program, which is not an atlas, and its atlas still finds the sample", async () => {
    const { app } = await listingApp("staffer");
    const nwr = await get(app, "/samples?scope=NWR");
    expect(nwr).toContain("1 sample");
    expect(nwr).toContain("A-1");
    expect(nwr).not.toContain("A-2");
    expect(await get(app, "/samples?scope=OBA")).toContain("A-1");
    const specimens = await get(app, "/specimens?scope=NWR");
    expect(specimens).toContain("2 specimens");
  });

  it("offers every program in the Atlas menu, and At large in place of Outside the atlases, but not My records", async () => {
    const { app } = await listingApp("staffer");
    const page = await get(app, "/samples?scope=all");
    const menu = page.slice(page.indexOf('<select id="scope"'), page.indexOf("</select>", page.indexOf('<select id="scope"')));
    for (const name of ["Oregon Bee Atlas", "Washington Bee Atlas", "National Wildlife Refuges", "BLM surveys", en.listings.scope.outside]) {
      expect(menu).toContain(name);
    }
    expect(en.listings.scope.outside).toBe("At large");
    expect(menu).not.toContain(en.listings.scope.mine);
    // While the listing is My records the menu says so, and does not read All programs.
    const mine = await get((await listingApp("bob")).app, "/samples");
    expect(mine).toContain(en.listings.scope.chooseProgram);
    expect(page).not.toContain(en.listings.scope.chooseProgram);
    // The old value keeps working, and the people-facing words say At large.
    expect(await get(app, "/samples?scope=outside")).toContain("2 samples");
  });

  it("does not find a refuge sample whose location the reader may not see", async () => {
    const { app, conn } = await listingApp("bob");
    await conn.run(`UPDATE sample SET geoprivacy = 'obscured' WHERE sample_number = 'A-1'`);
    const page = await get(app, "/samples?scope=NWR");
    expect(page).toContain("Nothing here yet");
    expect(page).not.toContain("A-1");
  });

  it("filters by where the collector belongs, which is not where they collected", async () => {
    const { app } = await listingApp("staffer");

    // A WaBA member's records, wherever they fell — B-3 is in Nevada.
    const waba = await get(app, "/samples?scope=all&member=WaBA");
    expect(waba).toContain("3 samples");
    expect(waba).toContain("B-3");

    // Belonging to the program itself is an answer, and finds only Cleo.
    const program = await get(app, "/samples?scope=all&member=program");
    expect(program).toContain("1 sample");
    expect(program).toContain("C-1");

    // Unrecorded is the absence — and it is a fact about every collector on
    // the sample, so B-1 (Bob and Alice) is not unrecorded just because
    // nobody has asked about Alice.
    const unrecorded = await get(app, "/samples?scope=all&member=unrecorded");
    expect(unrecorded).toContain("2 samples");
    expect(unrecorded).toContain("A-1");
    expect(unrecorded).not.toContain("B-1");
  });

  it("clears the membership filter along with every other one", async () => {
    // Clear kept `member` while clearing the rest, because the Clear link's overrides
    // were spread over the query and the key was simply missing (CodeRabbit).
    const { app } = await listingApp("staffer");
    const body = await get(app, "/samples?scope=all&member=program&place=Fallon");
    const clear = /href="([^"]*)"[^>]*>Clear all</.exec(body)?.[1] ?? "";
    expect(clear).not.toContain("member=");
    expect(clear).not.toContain("place=");
    // Scope survives: clearing is not signing out of an atlas.
    expect(clear).toContain("scope=all");
  });

  it("gives a volunteer the same two axes staff have", async () => {
    const { app } = await listingApp();
    const body = await get(app, "/samples?scope=outside&member=program");
    expect(body).toContain(`name="member"`);
    // Collected outside every atlas, by somebody who belongs to the program.
    expect(body).toContain("1 sample");
    expect(body).toContain("C-1");
  });

  describe("the remembered scope (beeline-kny2)", () => {
    // Bob belongs to WaBA, so the toggle's middle position is WaBA for him. His own records are B-1, B-2 and B-3.
    const remembered = (res: Response) => res.headers.get("set-cookie") ?? "";
    const bare = async (app: Awaited<ReturnType<typeof listingApp>>["app"], cookie?: string) =>
      (await app.request("/samples", { headers: cookie === undefined ? {} : { cookie } })).text();

    it("remembers the toggle's positions: mine, all and the reader's own atlas", async () => {
      const { app } = await listingApp("bob");
      for (const scope of ["mine", "all", "WaBA"]) {
        expect(remembered(await app.request(`/samples?scope=${scope}`))).toContain(`beeline_scope=${scope}`);
      }
      const atHome = await bare(app, "beeline_scope=WaBA");
      expect(atHome).toContain("B-2");
      expect(atHome).not.toContain("B-3");
      expect(await bare(app, "beeline_scope=all")).toContain("A-1");
    });

    it("does not remember a program or an atlas that is not the reader's own", async () => {
      const { app } = await listingApp("bob");
      for (const scope of ["OBA", "outside", "NWR"]) {
        expect(remembered(await app.request(`/samples?scope=${scope}`))).not.toContain("beeline_scope");
      }
      // A reader with no atlas of their own has no middle position, so no atlas is remembered for them.
      const staff = await listingApp("staffer");
      expect(remembered(await staff.app.request("/samples?scope=WaBA"))).not.toContain("beeline_scope");
      expect(remembered(await staff.app.request("/samples?scope=all"))).toContain("beeline_scope=all");
    });

    it("ignores a cookie that holds a program, or an atlas that is not the reader's own", async () => {
      const { app } = await listingApp("bob");
      for (const stale of ["OBA", "NWR", "outside"]) {
        const body = await bare(app, `beeline_scope=${stale}`);
        // The default, my records: Bob's B-3, and none of Alice's.
        expect(body).toContain("B-3");
        expect(body).not.toContain("A-1");
      }
      const staff = await listingApp("staffer");
      expect(await bare(staff.app, "beeline_scope=WaBA")).not.toContain("B-2");
    });

    it("leaves the remembered position alone while a program is visited", async () => {
      const { app } = await listingApp("bob");
      const visit = await app.request("/samples?scope=OBA", { headers: { cookie: "beeline_scope=all" } });
      expect(await visit.text()).toContain("A-1");
      // No Set-Cookie, so the browser keeps "all", and the next bare visit lands there.
      expect(remembered(visit)).not.toContain("beeline_scope");
      expect(await bare(app, "beeline_scope=all")).toContain("A-1");
    });

    it("leaves the remembered position alone for a scope that does not exist", async () => {
      const { app } = await listingApp("bob");
      // An unknown scope is read as my records, which is a fallback and not a choice.
      const visit = await app.request("/samples?scope=nowhere", { headers: { cookie: "beeline_scope=all" } });
      expect(remembered(visit)).not.toContain("beeline_scope");
    });

    it("uses the home atlas of the person acted for, not the signed-in one", async () => {
      // Bob's atlas is WaBA; Sam Staff, signed in, has none. Viewing as Bob must therefore remember WaBA.
      const { app } = await listingApp("staffer");
      const viewAs = { cookie: `beeline_impersonating=${encodeURIComponent("Bob Barnes")}` };
      expect(remembered(await app.request("/samples?scope=WaBA", { headers: viewAs }))).toContain("beeline_scope=WaBA");
      expect(remembered(await app.request("/samples?scope=OBA", { headers: viewAs }))).not.toContain("beeline_scope");
    });
  });

  it("shows Washington as WABA, as the atlas writes it, while its scope stays WaBA (beeline-uiar)", async () => {
    const fx = await listingApp("staffer");
    const { app } = fx;
    const page = await get(app, "/samples?scope=WaBA");
    expect(page).toContain("B-2");
    // The Place and program cell names the program in full; the abbreviation is the archives' and the scope's.
    expect(page).toContain("<div>Washington Bee Atlas</div>");
    // Every row's atlas column in the samples CSV and the specimen columns, which the archives share.
    const [sampleHead, ...sampleLines] = (await (await app.request("/samples.csv?scope=WaBA")).text()).trim().split("\n");
    const [specimenHead, ...specimenRows] = await specimenTable(fx, "scope=WaBA");
    const atlases = {
      samples: { atlas: sampleHead!.split(",").indexOf("atlas"), rows: sampleLines.map((l) => l.split(",")) },
      specimens: { atlas: specimenHead!.indexOf("atlas"), rows: specimenRows },
    };
    for (const [name, { atlas, rows }] of Object.entries(atlases)) {
      expect(atlas, name).toBeGreaterThanOrEqual(0);
      expect(rows.length, name).toBeGreaterThan(0);
      expect(new Set(rows.map((l) => l[atlas])), name).toEqual(new Set(["WABA"]));
    }
    // Neither listing has an Atlas column or order any more (beeline-wpqm.5, beeline-8jj2.2); the program line is checked row by row in specimens-table-columns.test.ts and samples-table-columns.test.ts.
    expect(await get(app, "/programs/WaBA")).toContain(en.programs.meta("WABA", true));
  });

  it("searches sample numbers, collectors, and field numbers", async () => {
    const { app } = await listingApp("staffer");
    expect(await get(app, "/samples?scope=all&q=B-1")).toContain("1 sample");
    expect(await get(app, "/samples?scope=all&q=barnes")).toContain("3 samples");
    // An iNat login finds the same person the collector filter would.
    expect(await get(app, "/samples?scope=all&q=aadams")).toContain("3 samples");
    // A field number in hand: which sample is this specimen from?
    const byCatalog = await get(app, "/samples?scope=all&q=OBA00001");
    expect(byCatalog).toContain("1 sample");
    expect(byCatalog).toContain("A-1");
  });

  it("filters by date window, place, and QC state", async () => {
    const { app } = await listingApp("staffer");
    expect(await get(app, "/samples?scope=all&from=2026-01-01")).toContain("5 samples");
    expect(await get(app, "/samples?scope=all&to=2025-12-31")).toContain("1 sample");
    expect(await get(app, "/samples?scope=all&place=whatcom")).toContain("1 sample");
    // The county is stored bare and the state as its code, so a person's way
    // of writing a county must still find it (beeline-ky5e).
    for (const place of ["Whatcom, WA", "Whatcom county", "Whatcom Co.", "wa whatcom"]) {
      expect(await get(app, `/samples?scope=all&place=${encodeURIComponent(place)}`), place).toContain("1 sample");
      expect(await get(app, `/specimens?scope=all&place=${encodeURIComponent(place)}`), place).toContain("WABA0001");
    }
    // Every word must match: Whatcom is not in Nevada.
    expect(await get(app, "/samples?scope=all&place=Whatcom%2C%20NV")).toContain("No samples match");
    // A kind word alone is kept, not dropped into matching everything.
    expect(await get(app, "/samples?scope=all&place=county")).toContain("No samples match");
    expect(await get(app, "/samples?scope=all&qc=blocking")).toContain("1 sample");
    expect(await get(app, "/samples?scope=all&qc=clean")).toContain("5 samples");
  });

  // Every rule view emits NULL as specimen_id today, so nothing in the model
  // exercises a finding about one specimen. Standing in a definition that
  // names a specimen for one rule is the cheapest way to prove such a finding
  // counts against its sample before a real specimen-level rule lands
  // (beeline-2c3.29) — qc_finding unions the rule views by name, so replacing
  // one is enough. It names the sample too, as every finding must
  // (schema/130, beeline-poon).
  async function flagSpecimen(conn: Awaited<ReturnType<typeof listingApp>>["conn"], catalog: string) {
    await conn.run(
      `CREATE OR REPLACE VIEW qc_rule_observation_missing_upstream AS
       SELECT sp.sample_id,
              sp.entity_id AS specimen_id,
              'observation_missing_upstream' AS rule_name,
              'stood in for a specimen-level rule' AS details
       FROM specimen sp WHERE sp.field_number = '${catalog}'`,
    );
  }

  it("counts a finding on a specimen as a flag on its sample", async () => {
    const { app, conn } = await listingApp("staffer");
    // A-1 is the clean sample; OBA00001 is one of its two specimens.
    expect(await get(app, "/samples?scope=all&qc=clean")).toContain("A-1");
    await flagSpecimen(conn, "OBA00001");

    // The chip and printability are the same question asked twice: a sample
    // whose specimen blocks must not read clean while printing is refused.
    const blocking = await get(app, "/samples?scope=all&qc=blocking");
    expect(blocking).toContain("A-1");
    expect(await get(app, "/samples?scope=all&qc=clean")).not.toContain("A-1");
    const printable = await rows(conn, `SELECT sample_id FROM printable_sample`);
    const blocked = await rows(conn, `SELECT sample_id FROM blocking_sample`);
    expect(blocked.flat()).not.toEqual([]);
    expect(printable.flat()).not.toContain(blocked.flat()[0]);
  });

  it("gives staff a collector filter, matching anyone on the sample", async () => {
    const { app } = await listingApp("staffer");
    // Bob numbered B-1; Alice collected it with him, so it is hers to find too.
    const alice = await get(app, "/samples?scope=all&collector=alice");
    expect(alice).toContain("A-1");
    expect(alice).toContain("B-1");
    expect(alice).not.toContain("B-2");
    // By surname: Bob's own two, and not the ones only Alice collected.
    expect(await get(app, "/samples?scope=all&collector=barnes")).toContain("3 samples");
    // Specimens take the same filter.
    expect(await get(app, "/specimens?scope=all&collector=adams")).toContain("OBA00001");
  });

  it("gives a volunteer the collector filter too", async () => {
    const { app } = await listingApp();
    expect(await get(app, "/samples?scope=all&collector=barnes")).toContain("3 samples");
    // Within their own, it finds what they collected with somebody.
    const together = await get(app, "/samples?collector=barnes");
    expect(together).toContain("1 sample");
    expect(together).toContain("B-1");
    expect(together).toContain(`name="collector"`);
  });

  it("filters by taxon, descending the taxonomy", async () => {
    const { app } = await listingApp("staffer");
    // The species itself, its genus, and its family all find the sample.
    for (const taxon of ["Bombus vosnesenskii", "Bombus", "Apidae"]) {
      const body = await get(app, `/samples?scope=all&taxon=${encodeURIComponent(taxon)}`);
      expect(body, taxon).toContain("A-1");
      expect(body, taxon).toContain("1 sample");
    }
    // A taxon nothing was determined as selects nothing, rather than everything.
    expect(await get(app, "/samples?scope=all&taxon=Megachile")).toContain("No samples match");
  });

  it("matches a subfamily, tribe or subtribe only on its whole name (Peter, 2026-11-23)", async () => {
    // 'Nomad' must find the genus Nomada and its species, not the subfamily
    // Nomadinae and everything filed under it, which it would also start.
    const { instance, conn } = await createMemoryDb();
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
    const under = (parent: string) => `(SELECT entity_id FROM animal WHERE scientific_name = '${parent}')`;
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('subfamily', 'Nomadinae', ${under("Apidae")})`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('tribe', 'Nomadini', ${under("Nomadinae")})`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('genus', 'Nomada', ${under("Nomadini")}), ('genus', 'Epeolus', ${under("Nomadini")})`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) VALUES ('species', 'Nomada fervida', ${under("Nomada")})`);
    const db = createKysely(instance);
    const names = async (term: string) =>
      (
        await db
          .selectFrom("animal")
          .select("scientific_name")
          .where("entity_id", "in", await taxonIds(db, term))
          .orderBy("scientific_name")
          .execute()
      ).map((r) => r.scientific_name);
    expect(await names("Nomad")).toEqual(["Nomada", "Nomada fervida"]);
    expect(await names("nomadinae")).toEqual(["Epeolus", "Nomada", "Nomada fervida", "Nomadinae", "Nomadini"]);
    expect(await names("Nomadini")).toEqual(["Epeolus", "Nomada", "Nomada fervida", "Nomadini"]);
    // Other ranks still match by the start of the name, case apart.
    expect(await names("apid")).toEqual(["Apidae", "Epeolus", "Nomada", "Nomada fervida", "Nomadinae", "Nomadini"]);
  });

  it("reads in the collector's own numbering within a day, not upload order", async () => {
    // A day's samples reach iNaturalist in whatever order they were
    // photographed; the collector numbered them 1, 2, 3 (Peter, 2026-08-23).
    const { app, conn, alice } = await listingApp();
    for (const n of ["3", "12", "9"]) {
      await conn.run(
        `INSERT INTO sample (kind, sample_number, date_start, date_end, specimen_count, country, state_province, county, locality, protocol)
         VALUES ('net', '${n}', DATE '2026-08-01', DATE '2026-08-01', 1, 'USA', 'OR', 'Benton', 'Corvallis', 'net')`,
      );
      await conn.run(
        `INSERT INTO sample_collector (sample_id, person_id, position)
         SELECT entity_id, ${alice}, 1 FROM sample WHERE sample_number = '${n}' AND date_start = DATE '2026-08-01'`,
      );
    }
    const body = await get(app, "/samples");
    // The number is plain text in the Sample cell (beeline-8jj2.2).
    const order = ["12", "9", "3"].map((n) => body.search(new RegExp(`<td class="align-code[^>]*>(?:<span[^>]*>)?${n}<`)));
    expect(order.every((i) => i >= 0)).toBe(true);
    // Descending, and 12 above 9 — length before text, so digits read as numbers.
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("says what is missing rather than showing an empty table", async () => {
    const { app } = await listingApp();
    expect(await get(app, "/samples?q=nothing-matches-this")).toContain("No samples match these filters");
  });
});

describe("specimen listing", () => {
  it("lists specimens from the signed-in person's samples, with their determinations", async () => {
    const { app } = await listingApp();
    const body = await get(app, "/specimens");
    expect(body).toContain("OBA00001");
    expect(body).toContain("WABA0001");
    expect(body).toContain("3 specimens");
    // Set by the component, not by eye: a species is italic, and a qualifier
    // sits before the epithet rather than after the name (/design/names).
    expect(body).toContain("<i>Bombus</i> cf. <i>vosnesenskii</i>");
    expect(body).toContain("B. Barnes");
    expect(body).toContain("(Bob Barnes");
    expect(body).toContain("no expert determination");
  });

  it("scopes to an atlas for staff, and to your own samples otherwise", async () => {
    const { app } = await listingApp("staffer");
    expect(await get(app, "/specimens")).toContain("Nothing here yet");
    const or = await get(app, "/specimens?scope=OBA");
    expect(or).toContain("OBA00002");
    expect(or).not.toContain("WABA0001");
  });

  it("filters on this specimen's determination, not its sample's", async () => {
    const { app } = await listingApp("staffer");
    const body = await get(app, "/specimens?scope=all&taxon=Bombus");
    expect(body).toContain("OBA00001");
    // Same sample, undetermined specimen — the taxon filter excludes it.
    expect(body).not.toContain("OBA00002");
  });
});

describe("what is still waiting for a name", () => {
  it("finds undetermined specimens, which a taxon name never can", async () => {
    const { app } = await listingApp("staffer");
    const undetermined = await get(app, "/specimens?scope=all&det=undetermined");
    expect(undetermined).toContain("OBA00002");
    expect(undetermined).not.toContain("OBA00001");
    expect(undetermined).toContain("1 specimen");

    const determined = await get(app, "/specimens?scope=all&det=determined");
    expect(determined).toContain("OBA00001");
    expect(determined).not.toContain("OBA00002");
  });

  it("on samples, means a sample with a specimen still waiting", async () => {
    const { app } = await listingApp("staffer");
    // A-1 has two specimens, one of them undetermined; B-1's only specimen is
    // determined; A-2 has no specimens at all, so it is neither.
    const waiting = await get(app, "/samples?scope=all&det=undetermined");
    expect(waiting).toContain("A-1");
    expect(waiting).not.toContain("B-1");
    const done = await get(app, "/samples?scope=all&det=determined");
    expect(done).toContain("B-1");
    expect(done).not.toContain("A-1");
    expect(done).toContain("1 sample");
  });

  it("finds everything carrying a flag, either severity", async () => {
    const { app } = await listingApp("staffer");
    // Where the dashboard sends a volunteer for their settled seasons.
    const flagged = await get(app, "/samples?scope=all&qc=flagged");
    expect(flagged).toContain("A-2");
    expect(flagged).toContain("1 sample");
  });
});

describe("how far a specimen is named (beeline-o9rd)", () => {
  // OBA00001 is named to species (Bombus vosnesenskii), WABA0001 to genus
  // (Andrena), and OBA00002 has no name until a test gives it a family.
  const nameOBA2AsFamily = (conn: Awaited<ReturnType<typeof listingApp>>["conn"]) =>
    conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name)
       SELECT sp.entity_id, an.entity_id, false, 'legacy_import', 'A Volunteer'
       FROM specimen sp, animal an WHERE sp.field_number = 'OBA00002' AND an.scientific_name = 'Apidae'`,
    );

  it("splits the named by rank, and keeps the older states", async () => {
    const { app, conn } = await listingApp("staffer");
    await nameOBA2AsFamily(conn);
    const found = async (det: string) => {
      const body = await get(app, `/specimens?scope=all&det=${det}`);
      return ["OBA00001", "OBA00002", "WABA0001"].filter((n) => body.includes(n));
    };
    expect(await found("species")).toEqual(["OBA00001"]);
    expect(await found("genus")).toEqual(["WABA0001"]);
    expect(await found("coarse")).toEqual(["OBA00002"]);
    expect(await found("from_genus")).toEqual(["OBA00001", "WABA0001"]);
    expect(await found("determined")).toEqual(["OBA00001", "OBA00002", "WABA0001"]);
    // Named only coarsely is not "not named".
    expect(await found("undetermined")).toEqual([]);
  });

  it("on samples, finds a sample with at least one specimen named that far", async () => {
    const { app, conn } = await listingApp("staffer");
    await nameOBA2AsFamily(conn);
    const coarse = await get(app, "/samples?scope=all&det=coarse");
    expect(coarse).toContain("A-1");
    expect(coarse).not.toContain("B-1");
    const genus = await get(app, "/samples?scope=all&det=genus");
    expect(genus).toContain("B-1");
    expect(genus).not.toContain("A-1");
  });

  it("puts every rank in a band, with nothing between subgenus and species", async () => {
    const { conn } = await listingApp("staffer");
    const ranks = (await rows(conn, `SELECT rank, ordinal FROM animal_rank ORDER BY ordinal`)) as [string, number][];
    const band = (ordinal: number) => (ordinal < GENUS_ORDINAL ? "coarse" : ordinal < SPECIES_ORDINAL ? "genus" : "species");
    expect(Object.fromEntries(ranks.map(([r, o]) => [r, band(o)]))).toEqual({
      kingdom: "coarse",
      phylum: "coarse",
      class: "coarse",
      order: "coarse",
      suborder: "coarse",
      superfamily: "coarse",
      family: "coarse",
      subfamily: "coarse",
      tribe: "coarse",
      subtribe: "coarse",
      genus: "genus",
      subgenus: "genus",
      species: "species",
      subspecies: "species",
    });
    // The SQL says the same as the constants.
    expect(rankBand("genus")).toBe("ordinal >= 180 AND ordinal < 220");
  });
});

describe("one collection year (beeline-kgyd.8)", () => {
  it("narrows both listings to the samples whose first day is in that year", async () => {
    const { app } = await listingApp("staffer");
    const y25 = await get(app, "/samples?scope=all&year=2025");
    expect(y25).toContain("A-2");
    expect(y25).not.toContain("A-1");
    const y26 = await get(app, "/specimens?scope=all&year=2026");
    expect(y26).toContain("OBA00001");
    expect(await get(app, "/specimens?scope=all&year=2025")).not.toContain("OBA00001");
  });

  it("is offered as a menu above the table, and shows as a pill when chosen", async () => {
    const { app } = await listingApp("staffer");
    const body = await get(app, "/specimens?scope=all&year=2025");
    expect(body).toContain('<select id="year" name="year">');
    expect(body).toContain(en.listings.filters.year);
    // The menu keeps the other filters, so choosing a year does not drop them.
    expect(body).toContain('<input type="hidden" name="scope" value="all"');
  });
});

describe("one-click filters on the specimens listing (beeline-hkd4)", () => {
  it("are links that set the query, this collection year read in Oregon", async () => {
    const { app } = await listingApp("staffer");
    const body = await get(app, "/specimens?scope=all");
    const year = Number(oregonToday().slice(0, 4));
    expect(body).toContain(`href="/specimens?scope=all&amp;year=${year}"`);
    expect(body).toContain('href="/specimens?scope=all&amp;det=undetermined"');
    expect(body).toContain('href="/specimens?scope=all&amp;det=coarse"');
    // In force, a link takes its filter away again.
    const on = await get(app, "/specimens?scope=all&det=coarse");
    expect(on).toContain('<a href="/specimens?scope=all" aria-current="true">');
  });

  it("are not on the samples listing", async () => {
    const { app } = await listingApp("staffer");
    expect(await get(app, "/samples?scope=all")).not.toContain("quick-filters");
  });
});

describe("seasons", () => {
  it("is where the dashboard's settled link lands: a date, since there is no season control", async () => {
    // The dashboard promises "older samples of yours that still carry flags";
    // this is that set, and nothing wider. The listing has no season filter
    // (Peter, 2026-09-16), so the link names the last day of the settled
    // seasons — the day before the oldest active one began.
    const { app, conn } = await listingApp();
    const [[through]] = (await rows(conn, "SELECT CAST(active_since - 1 AS TEXT) FROM season")) as [[string]];
    const body = await get(app, `/samples?qc=flagged&to=${through}`);
    expect(body).toContain("A-2");
    expect(body).toContain("1 sample");
  });

  it("keeps every other filter when the flag filter is any flag", async () => {
    // "Any flag" is an OR of the two severities. Unbracketed, the other
    // filters bound only to its first half, so a heads-up flag on anybody's
    // sample, in any season, came through: Lincoln Best's 58 older flagged
    // samples listed as 2,195, led by someone else's from this season
    // (beeline-ryd2). B-4 is Bob's, current, and carries only a heads-up.
    const { app, conn, bob } = await listingApp();
    const b4 = await insertCleanSample(conn, { collector_id: String(bob), sample_number: "'B-4'", county: "NULL" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${b4}, 1, 'WABA0004')`);
    const [[through]] = (await rows(conn, "SELECT CAST(active_since - 1 AS TEXT) FROM season")) as [[string]];
    const everyone = await get(app, "/samples?scope=all&qc=warning");
    expect(everyone).toContain("B-4");
    const samples = await get(app, `/samples?scope=mine&qc=flagged&to=${through}`);
    expect(samples).toContain("A-2");
    expect(samples).not.toContain("B-4");
    expect(samples).toContain("1 sample");
    const specimens = await get(app, "/specimens?scope=mine&qc=flagged");
    expect(specimens).not.toContain("WABA0004");
  });
});

describe("sorting", () => {
  it("orders by a column in either direction, and says so in the heading", async () => {
    const { app } = await listingApp("staffer");
    const asc = await get(app, "/samples?scope=all&sort=place");
    // Anacortes, Bellingham, Corvallis, Fallon, Gerlach, then the one with no place.
    expect(asc.indexOf("Anacortes")).toBeLessThan(asc.indexOf("Corvallis"));
    expect(asc.indexOf("Gerlach")).toBeLessThan(asc.indexOf("A-2"));
    const desc = await get(app, "/samples?scope=all&sort=place&dir=desc");
    expect(desc.indexOf("Gerlach")).toBeLessThan(desc.indexOf("Anacortes"));
    // The heading's direction is checked on the Sample column; the Place and program column's two orders are in samples-table-columns.test.ts.
    const byNumber = await get(app, "/samples?scope=all&sort=number&dir=desc");
    const byNumberUp = await get(app, "/samples?scope=all&sort=number&dir=asc");
    // The heading says the direction, to a screen reader and to the eye.
    expect(byNumber).toMatch(/<th[^>]*aria-sort="descending"/);
    expect(byNumberUp).toMatch(/<th[^>]*aria-sort="ascending"/);
    // Exactly one column orders the table.
    expect(byNumber.match(/<th[^>]*aria-sort=/g)).toHaveLength(1);
  });

  // The Specimens page no longer has a column for the determination's name or its determiner: those keys fall back to
  // the date order there (test/determination-cell.test.ts), and stay valid for the API (test/api-read.test.ts).

  it("keeps the sort while a filter is applied, and leaves the default out of the URL", () => {
    const query: ListingQuery = { ...EMPTY_QUERY, sort: "place", dir: "desc" };
    expect(listingHref("/samples", query, { place: "Corvallis" })).toBe("/samples?place=Corvallis&sort=place&dir=desc");
    // A column's own default direction stays implicit.
    expect(listingHref("/samples", { ...EMPTY_QUERY, sort: "place", dir: "asc" })).toBe("/samples?sort=place");
    expect(listingHref("/samples", { ...EMPTY_QUERY, dir: "asc" })).toBe("/samples?dir=asc");
  });
});

describe("the host plant column", () => {
  it("shows the floral host and filters on it", async () => {
    const { app, conn } = await listingApp("staffer");
    await conn.run(`UPDATE sample SET host_name_as_observed = 'Phacelia', host_rank = 'genus' WHERE sample_number = 'A-1'`);
    const body = await get(app, "/samples?scope=all&host=phac");
    expect(body).toContain("<i>Phacelia</i>");
    expect(body).toContain("1 sample");
    expect(body).toContain("Host plant: phac");
  });

  it("is on the specimens listing too, with the same filter", async () => {
    const { app, conn } = await listingApp("staffer");
    await conn.run(`UPDATE sample SET host_name_as_observed = 'Phacelia', host_rank = 'genus' WHERE sample_number = 'A-1'`);
    const body = await get(app, "/specimens?scope=all&host=phac");
    expect(body).toContain("<i>Phacelia</i>");
    expect(body).toContain("2 specimens");
    expect(body).toContain("Host plant: phac");
    // A bee off no flower: the dash, since the absence repeats down the column.
    const all = await get(app, "/specimens?scope=all");
    expect(all).toContain("WABA0001");
    expect(all).not.toMatch(/<td(?! class="actions)[^>]*><\/td>/);
  });
});

describe("floral hosts by what iNaturalist calls them (beeline-rfkj.4)", () => {
  /** Stores one taxon with its lineage: itself at depth 0, then the parent's. */
  async function taxon(
    conn: Awaited<ReturnType<typeof createMemoryDb>>["conn"],
    t: { id: number; name: string; rank: string; active: boolean; parent?: number; oregon?: string; replacedBy?: number[] },
  ) {
    await conn.run(
      `INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, parent_id, is_active, preferred_common_name)
       VALUES (${t.id}, '${t.name}', '${t.rank}', ${t.rank === "family" ? 30 : t.rank === "genus" ? 20 : 10}, ${t.parent ?? "NULL"}, ${t.active}, ${t.oregon === undefined ? "NULL" : `'${t.oregon}'`})`,
    );
    await conn.run(`INSERT INTO inat_taxon_ancestor VALUES (${t.id}, ${t.id}, 0)`);
    if (t.parent !== undefined) {
      await conn.run(`INSERT INTO inat_taxon_ancestor SELECT ${t.id}, ancestor_id, depth + 1 FROM inat_taxon_ancestor WHERE inat_taxon_id = ${t.parent}`);
    }
    for (const r of t.replacedBy ?? []) await conn.run(`INSERT INTO inat_taxon_replacement VALUES (${t.id}, ${r})`);
  }

  /**
   * A-1 observed under an older name of taxon 1; B-1 under taxon 2, which iNaturalist
   * replaced with 3; B-2 under taxon 4, split into 5 and 6; C-1 under a name and no id;
   * A-2 under no host at all.
   */
  async function hostApp(exports: Parameters<typeof listingApp>[1] = {}) {
    const fx = await listingApp("staffer", exports);
    const { conn } = fx;
    await taxon(conn, { id: 100, name: "Familia alpha", rank: "family", active: true });
    await taxon(conn, { id: 110, name: "Alpha", rank: "genus", active: true, parent: 100 });
    await taxon(conn, { id: 1, name: "Alpha lanata", rank: "species", active: true, parent: 110, oregon: "woolly alpha" });
    await taxon(conn, { id: 3, name: "Alpha novus", rank: "species", active: true, parent: 110, oregon: "new alpha" });
    await taxon(conn, { id: 2, name: "Alpha vetus", rank: "species", active: false, parent: 110, replacedBy: [3] });
    await taxon(conn, { id: 5, name: "Alpha five", rank: "species", active: true, parent: 110 });
    await taxon(conn, { id: 6, name: "Alpha six", rank: "species", active: true, parent: 110 });
    await taxon(conn, { id: 4, name: "Splitus", rank: "species", active: false, parent: 110, replacedBy: [5, 6] });
    await refreshPlantCommonNames(conn);
    const host = (sample: string, id: number | null, name: string | null) =>
      conn.run(
        `UPDATE sample SET host_inat_taxon_id = ${id ?? "NULL"}, host_name_as_observed = ${name === null ? "NULL" : `'${name}'`},
                           host_rank = ${name === null ? "NULL" : "'species'"} WHERE sample_number = '${sample}'`,
      );
    await host("A-1", 1, "Alpha oldname");
    await host("B-1", 2, "Alpha vetus");
    await host("B-2", 4, "Splitus vetus");
    await host("C-1", null, "Plain name");
    return fx;
  }
  // A sample's number is plain text in its own cell on /samples (beeline-8jj2.2); on /specimens it is inside the label's date line, without its hyphen (beeline-wpqm.5).
  const numbers = (body: string) =>
    [
      ...new Set([
        ...[...body.matchAll(SAMPLE_CELL_A_TO_C)].map((m) => m[1]!),
        ...[...body.matchAll(/-([A-C])(\d)\.\d+</g)].map((m) => `${m[1]}-${m[2]}`),
      ]),
    ].sort();
  /** RFC 4180, enough for these files: quoted cells may hold commas and doubled quotes. */
  const parseCsv = (text: string) => {
    const out: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') (cell += '"', i++);
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ",") (row.push(cell), (cell = ""));
      else if (ch === "\n") (row.push(cell), out.push(row), (row = []), (cell = ""));
      else cell += ch;
    }
    if (cell !== "" || row.length > 0) (row.push(cell), out.push(row));
    return out;
  };

  it("shows the common name on a quiet line under the scientific name, once, and has none where there is none", async () => {
    const { app, conn } = await hostApp();
    const body = await get(app, "/samples?scope=all");
    // The name keeps its tooltip but not the hidden copy, because the text is on the screen now.
    expect(body).toContain(`<span class="taxon" title="woolly alpha"><i>Alpha</i> <i>oldname</i></span><p class="quiet">woolly alpha</p>`);
    // Named for the plant the host is now, though its row says Alpha vetus.
    expect(body).toContain(`<span class="taxon" title="new alpha"><i>Alpha</i> <i>vetus</i></span><p class="quiet">new alpha</p>`);
    // A split, and a name with no id, have no common name, no tooltip and no second line.
    expect(body).toMatch(/<span class="taxon"><i>Splitus<\/i> <i>vetus<\/i><\/span><\/td>/);
    expect(body).toMatch(/<span class="taxon"><i>Plain<\/i> <i>name<\/i><\/span><\/td>/);
    // Read out once: not as hidden text beside the visible line.
    expect(body).not.toContain(`<span class="visually-hidden">, woolly alpha</span>`);
    expect(body.split("woolly alpha").length - 1).toBe(2); // the title and the line
    const specimens = await get(app, "/specimens?scope=all");
    expect(specimens).toContain(`<span class="taxon" title="woolly alpha"><i>Alpha</i> <i>oldname</i></span><p class="quiet">woolly alpha</p>`);
    expect(specimens).not.toContain(`<span class="visually-hidden">, woolly alpha</span>`);
    // A plant with no common name gets no line.
    await conn.run(`UPDATE sample SET host_inat_taxon_id = 5 WHERE sample_number = 'A-1'`);
    expect(await get(app, "/samples?scope=all")).toMatch(/<span class="taxon"><i>Alpha<\/i> <i>oldname<\/i><\/span><\/td>/);
  });

  it("puts a trap's host in this order: scientific name, common name, then near the trap", async () => {
    const { app, conn } = await hostApp();
    await conn.run(`UPDATE sample SET host_inat_taxon_id = 1, host_name_as_observed = 'Alpha oldname' WHERE sample_number = 'C-1'`);
    await setMethodText(conn, "sample_number = 'C-1'", "pan traps");
    const body = await get(app, "/samples?scope=all&host=woolly");
    const at = (needle: string) => body.indexOf(needle, body.indexOf("C-1"));
    const name = at(`<i>oldname</i>`);
    const common = at(`<p class="quiet">woolly alpha</p>`);
    const trap = at(en.listings.filters.nearTrap);
    expect(name).toBeGreaterThan(-1);
    expect(common).toBeGreaterThan(name);
    expect(trap).toBeGreaterThan(common);
  });

  it("names a host as the view does, including one iNaturalist has said is absent, which has no current taxon", async () => {
    const { app, conn } = await hostApp();
    // Taxon 1 stays active in the cache but iNaturalist answered without it: standing absent, no name.
    await conn.run(`INSERT INTO inat_taxon_absent (inat_taxon_id) VALUES (1)`);
    const body = await get(app, "/samples?scope=all");
    expect(body).not.toContain("woolly alpha");
    expect(body).toContain("new alpha");
    // The download reads the view for every host, and agrees.
    const csv = await (await app.request("/samples.csv?scope=all")).text();
    expect(csv).not.toContain("woolly alpha");
  });

  it("finds a host by its common name, by what iNaturalist calls it now, or by the name as observed, in any case", async () => {
    const { app } = await hostApp();
    const find = async (term: string, listing = "samples") => numbers(await get(app, `/${listing}?scope=all&host=${encodeURIComponent(term)}`));
    expect(await find("WOOLLY")).toEqual(["A-1"]);
    expect(await find("lanata")).toEqual(["A-1"]);
    expect(await find("oldname")).toEqual(["A-1"]);
    // The replaced host answers to its current taxon's names and to its own.
    expect(await find("new alpha")).toEqual(["B-1"]);
    expect(await find("Alpha Novus")).toEqual(["B-1"]);
    expect(await find("alpha vetus")).toEqual(["B-1"]);
    // A split host has neither a current nor a common name: only the name as observed finds it.
    expect(await find("splitus")).toEqual(["B-2"]);
    expect(await find("plain")).toEqual(["C-1"]);
    expect(await find("woolly", "specimens")).toEqual(["A-1"]);
  });

  it("reads a typed % or _ as the character itself, not as a wildcard (beeline-2k2s)", async () => {
    const { app, conn } = await hostApp();
    await conn.run(`UPDATE sample SET host_name_as_observed = 'Snake_plant', host_inat_taxon_id = NULL WHERE sample_number = 'B-2'`);
    await conn.run(`UPDATE sample SET host_name_as_observed = '50% plant', host_inat_taxon_id = NULL WHERE sample_number = 'C-1'`);
    const find = async (term: string, listing = "samples") => numbers(await get(app, `/${listing}?scope=all&host=${encodeURIComponent(term)}`));
    // Underscore and percent each match only the name that holds them.
    expect(await find("_")).toEqual(["B-2"]);
    expect(await find("e_p")).toEqual(["B-2"]);
    expect(await find("%")).toEqual(["C-1"]);
    expect(await find("0% p")).toEqual(["C-1"]);
    // A wildcard in the middle of a term finds nothing: "s_ake" is not "snake".
    expect(await find("s_ake")).toEqual([]);
    expect(await find("p%t")).toEqual([]);
    // A backslash, the escape character, is literal too.
    expect(await find("\\")).toEqual([]);
    // The sample-number search is escaped the same way.
    await conn.run(`UPDATE sample SET sample_number = 'A_9' WHERE sample_number = 'A-1'`);
    const byNumber = async (q: string) => get(app, `/samples?scope=all&q=${encodeURIComponent(q)}`);
    expect(await byNumber("a_9")).toContain("1 sample");
    expect(await byNumber("a-9")).toContain("No samples match");
    expect(await byNumber("_")).toContain("1 sample");
  });

  it("gives a trap's plant as near the trap, not visited, and still finds it by name (beeline-vjqy)", async () => {
    const { app, conn } = await hostApp();
    await setMethodText(conn, "sample_number = 'C-1'", "pan traps");
    const csv = parseCsv(await (await app.request("/samples.csv?scope=all")).text());
    const taxa = (n: string) => csv.find((l) => l[0] === n)![csv[0]!.indexOf("associatedTaxa")];
    expect(taxa("C-1")).toBe(`"near":"Plain name"`);
    expect(taxa("A-1")).toBe(`"visits flowers of":"Alpha oldname"`);
    // The method decides, not the kind: a trap sample recorded as a net is still near a trap, and a net one recorded as a trap is not.
    await conn.run(`UPDATE sample SET kind = 'net' WHERE sample_number = 'C-1'`);
    await conn.run(`UPDATE sample SET kind = 'trap' WHERE sample_number = 'A-1'`);
    const again = parseCsv(await (await app.request("/samples.csv?scope=all")).text());
    const taxaAgain = (n: string) => again.find((l) => l[0] === n)![again[0]!.indexOf("associatedTaxa")];
    expect(taxaAgain("C-1")).toBe(`"near":"Plain name"`);
    expect(taxaAgain("A-1")).toBe(`"visits flowers of":"Alpha oldname"`);
    const page = await get(app, "/samples?scope=all&host=plain");
    expect(numbers(page)).toEqual(["C-1"]);
    expect(page).toContain(en.listings.filters.nearTrap);
    expect(await get(app, "/samples?scope=all&host=lanata")).not.toContain(en.listings.filters.nearTrap);
  });

  it("adds the host's id, current name, family and common name to the samples CSV and the specimen columns, beside the name as observed", async () => {
    const fx = await hostApp();
    const { app } = fx;
    const sampleCsv = parseCsv(await (await app.request("/samples.csv?scope=all")).text());
    const head = sampleCsv[0]!;
    for (const h of ["associatedTaxa", "hostRank", "hostInatTaxonId", "hostCurrentName", "hostFamily", "hostCommonName"]) expect(head).toContain(h);
    // They come after every column that was there before, so a spreadsheet or script reading those by position still works.
    expect(head.slice(-5)).toEqual(["inatObservationId", "hostInatTaxonId", "hostCurrentName", "hostFamily", "hostCommonName"]);
    expect(head.indexOf("hostRank")).toBe(18);
    const host = (n: string) => {
      const r = sampleCsv.find((l) => l[0] === n)!;
      return ["hostInatTaxonId", "hostCurrentName", "hostFamily", "hostCommonName"].map((h) => r[head.indexOf(h)]);
    };
    expect(host("A-1")).toEqual(["1", "Alpha lanata", "Familia alpha", "woolly alpha"]);
    // The name as observed is still where it was.
    expect(sampleCsv.find((l) => l[0] === "A-1")![head.indexOf("associatedTaxa")]).toContain("Alpha oldname");
    expect(host("B-1")).toEqual(["2", "Alpha novus", "Familia alpha", "new alpha"]);
    // A split has neither a current nor a common name, though its genus's family is known.
    expect(host("B-2")).toEqual(["4", "", "Familia alpha", ""]);
    expect(host("C-1")).toEqual(["", "", "", ""]);

    const specimenCsv = await specimenTable(fx, "scope=all");
    const shead = specimenCsv[0]!;
    expect(shead.slice(-9, -4)).toEqual(["identifiedByExpert", "hostInatTaxonId", "hostCurrentName", "hostFamily", "hostCommonName"]);
    const spec = specimenCsv.find((l) => l.includes("OBA00001"))!;
    expect(spec[shead.indexOf("hostCommonName")]).toBe("woolly alpha");
    expect(spec[shead.indexOf("hostFamily")]).toBe("Familia alpha");
  });

  it("ends the specimen columns with what loading an edited copy back needs: caste, the specimen, its version, the sample's version (beeline-kgyd)", async () => {
    const fx = await hostApp();
    const { conn } = fx;
    const read = async () => {
      const csv = await specimenTable(fx, "scope=all");
      const head = csv[0]!;
      const row = csv.find((l) => l.includes("OBA00001"))!;
      return { head, csv, cell: (h: string) => row[head.indexOf(h)]! };
    };
    const before = await read();
    // After every column that was there before, as the host columns were.
    expect(before.head.slice(-4)).toEqual(["caste", "specimenId", "specimenVersion", "sampleVersion"]);
    // The determination's id is not a column: it does not change when a row is updated in place.
    expect(before.head).not.toContain("determinationId");
    const ids = (await (await conn.run(`SELECT entity_id, sample_id FROM specimen WHERE field_number = 'OBA00001'`)).getRows())[0]!;
    expect(before.cell("specimenId")).toBe(String(ids[0]));
    // A code a spreadsheet will not take for a number.
    expect(before.cell("sampleVersion")).toMatch(/^v[0-9a-f]{12}$/);
    expect(before.cell("specimenVersion")).toMatch(/^s[0-9a-f]{12}$/);
    // Every specimen of a sample says the same, and another sample says something else.
    const versions = new Map<string, Set<string>>();
    for (const l of before.csv.slice(1)) {
      const sample = l[before.head.indexOf("sampleNumber")]!;
      versions.set(sample, (versions.get(sample) ?? new Set()).add(l[before.head.indexOf("sampleVersion")]!));
    }
    for (const seen of versions.values()) expect(seen.size).toBe(1);
    expect(new Set([...versions.values()].map((v) => [...v][0])).size).toBeGreaterThan(1);

    // A determination updated in place keeps its id and changes the specimen's version.
    await conn.run(`UPDATE determination SET sex = 'male' WHERE specimen_id = ${ids[0]}`);
    const updated = await read();
    expect(updated.cell("sex")).toBe("male");
    expect(updated.cell("specimenVersion")).not.toBe(before.cell("specimenVersion"));
    await conn.run(`UPDATE determination SET sex = NULL WHERE specimen_id = ${ids[0]}`);
    expect((await read()).cell("specimenVersion")).toBe(before.cell("specimenVersion"));

    // A new determination of record changes the specimen's version, and nothing about the sample.
    const animal = Number((await (await conn.run(`SELECT min(entity_id) FROM animal`)).getRows())[0]![0]);
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name, verbatim_identification, sex, caste)
       VALUES (${ids[0]}, ${animal}, true, 'worksheet_import', 'A. Determiner', 'A name', 'female', 'worker')`,
    );
    const determined = await read();
    expect(determined.cell("specimenVersion")).not.toBe(before.cell("specimenVersion"));
    expect(determined.cell("caste")).toBe("worker");
    expect(determined.cell("sampleVersion")).toBe(before.cell("sampleVersion"));

    // A change to what staff may correct on the sample changes its version.
    await conn.run(`UPDATE sample SET protocol = 'blue vane trap' WHERE entity_id = ${ids[1]}`);
    expect((await read()).cell("sampleVersion")).not.toBe(before.cell("sampleVersion"));
  });

  /**
   * What the plant names job stores when iNaturalist answers a name (src/fetch-plant-names.ts), so a host
   * with a name and no id resolves without asking: one lookup and its hits, by the hit's own name and the
   * term the search matched. Synthetic names, as the rest of this block's.
   */
  async function lookedUp(
    conn: Awaited<ReturnType<typeof createMemoryDb>>["conn"],
    nameKey: string,
    hits: Array<{ id: number; name: string; matched: string }>,
  ) {
    await conn.run(`INSERT INTO plant_name_lookup (name_key, expected_rank, total_results, read_in_full) VALUES ('${nameKey}', 'species', ${hits.length}, true)`);
    for (const h of hits) {
      await conn.run(`INSERT INTO plant_name_lookup_hit VALUES ('${nameKey}', 'species', ${h.id}, '${h.name}', 'species', true, '${h.matched}')`);
    }
    await refreshPlantCommonNames(conn);
  }

  it("reads a host with a name and no id through the taxon its name comes to, everywhere but hostInatTaxonId (beeline-rfkj.5)", async () => {
    const { app, conn } = await hostApp();
    // C-1's host is a name and no id; the lookup found the taxon of that name. The spacing and the case
    // differ from iNaturalist's spelling, as old Beeline's do (the record page's test covers a hybrid sign).
    await conn.run(`UPDATE sample SET host_name_as_observed = 'alpha  LANATA' WHERE sample_number = 'C-1'`);
    await lookedUp(conn, "alpha lanata", [{ id: 1, name: "Alpha lanata", matched: "Alpha lanata" }]);
    const body = await get(app, "/samples?scope=all");
    expect(body).toContain(`<span class="taxon" title="woolly alpha"><i>alpha</i> <i>LANATA</i></span><p class="quiet">woolly alpha</p>`);
    const find = async (term: string, listing = "samples") => numbers(await get(app, `/${listing}?scope=all&host=${encodeURIComponent(term)}`));
    expect(await find("woolly")).toEqual(["A-1", "C-1"]);
    expect(await find("Familia")).toEqual([]);
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number)
                    SELECT entity_id, 1, 'OBA00009' FROM sample WHERE sample_number = 'C-1'`);
    expect(await find("woolly", "specimens")).toEqual(["A-1", "C-1"]);
    const specimens = await get(app, "/specimens?scope=all");
    expect(specimens).toContain(`<span class="taxon" title="woolly alpha"><i>alpha</i> <i>LANATA</i>`);
    const csv = parseCsv(await (await app.request("/samples.csv?scope=all")).text());
    const head = csv[0]!;
    const row = csv.find((l) => l[0] === "C-1")!;
    // No id: it is the sample's identification on iNaturalist, and a name lookup is not one.
    expect(["hostInatTaxonId", "hostCurrentName", "hostFamily", "hostCommonName"].map((h) => row[head.indexOf(h)])).toEqual([
      "",
      "Alpha lanata",
      "Familia alpha",
      "woolly alpha",
    ]);
    expect(row[head.indexOf("associatedTaxa")]).toContain("alpha  LANATA");
    // The API's rows are the same mapper, and its record agrees with the listing.
    const [[id]] = (await rows(conn, "SELECT entity_id FROM sample WHERE sample_number = 'C-1'")) as [[number]];
    expect(await rows(conn, `SELECT resolved_by, current_name FROM sample_host WHERE sample_id = ${id}`)).toEqual([["name", "Alpha lanata"]]);
  });

  it("does not read a host whose name matched only through matched_term: it waits for a person", async () => {
    // The name is a common name a volunteer typed; iNaturalist matched it, capitalised, as a term of taxon 1.
    const { app, conn } = await hostApp();
    await lookedUp(conn, "plain name", [{ id: 1, name: "Alpha lanata", matched: "Plain name" }]);
    expect(await rows(conn, "SELECT by_own_name FROM plant_name_resolution WHERE name_key = 'plain name'")).toEqual([[false]]);
    expect(await rows(conn, "SELECT count(*) FROM host_name_taxon_cache")).toEqual([[0n]]);
    const body = await get(app, "/samples?scope=all");
    expect(body).toMatch(/<span class="taxon"><i>Plain<\/i> <i>name<\/i><\/span><\/td>/);
    expect(await rows(conn, "SELECT host_name, outcome, candidate_taxon_id FROM sample_host_unresolved")).toEqual([
      ["Plain name", "matched by another name", 1n],
    ]);
  });

  it("finds a host by a common name written with capitals, whatever case is typed", async () => {
    const { app, conn } = await hostApp();
    await taxon(conn, { id: 7, name: "Alpha capitalis", rank: "species", active: true, parent: 110, oregon: "Showy Alpha" });
    await refreshPlantCommonNames(conn);
    await conn.run(`UPDATE sample SET host_inat_taxon_id = 7, host_name_as_observed = 'Alpha showy', host_rank = 'species' WHERE sample_number = 'B-3'`);
    const find = async (term: string) => numbers(await get(app, `/samples?scope=all&host=${encodeURIComponent(term)}`));
    // The stored name has capitals and the search none: the filter must lower the stored one as well.
    expect(await find("showy alpha")).toEqual(["B-3"]);
    expect(await find("SHOWY")).toEqual(["B-3"]);
    expect(await find("wy alp")).toEqual(["B-3"]);
    // Neither the observed name ("Alpha showy") nor taxon 7's scientific name contains this, only the common name does.
    expect(await find("OWY AL")).toEqual(["B-3"]);
  });

  describe("a host with no current name", () => {
    /** D-1: a taxon iNaturalist is replacing with one not read yet (pending). D-2: retired with nothing. D-3: an id the cache never read. */
    async function noNameApp() {
      const fx = await hostApp();
      const { conn } = fx;
      // Each has an Oregon common name of its own, which must not leak into a host that has no current taxon.
      await taxon(conn, { id: 20, name: "Pendingus", rank: "species", active: false, parent: 110, replacedBy: [9999], oregon: "leaky pending" });
      await taxon(conn, { id: 21, name: "Retiredus", rank: "species", active: false, parent: 110, oregon: "leaky retired" });
      await refreshPlantCommonNames(conn);
      const make = async (n: string, id: number, name: string) => {
        const sample = await insertCleanSample(conn, { sample_number: `'${n}'`, host_inat_taxon_id: String(id), host_name_as_observed: `'${name}'`, host_rank: "'species'" });
        await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, 'F-${n}')`);
      };
      await make("D-1", 20, "Pending obs");
      await make("D-2", 21, "Retired obs");
      await make("D-3", 888, "Uncached obs");
      return fx;
    }
    // A sample's number is plain text in its own cell on /samples (beeline-8jj2.2); on /specimens it is inside the label's date line, without its hyphen (beeline-wpqm.5).
    const dnumbers = (body: string) =>
      [
        ...new Set([
          ...[...body.matchAll(SAMPLE_CELL_D)].map((m) => m[1]!),
          ...[...body.matchAll(/-(D)(\d)\.\d+</g)].map((m) => `${m[1]}-${m[2]}`),
        ]),
      ].sort();

    it("shows the name as observed alone on the pages", async () => {
      const { app } = await noNameApp();
      for (const listing of ["samples", "specimens"]) {
        const body = await get(app, `/${listing}?scope=all&host=obs`);
        expect(dnumbers(body)).toEqual(["D-1", "D-2", "D-3"]);
        expect(body).not.toContain("leaky");
        for (const name of ["Pending", "Retired", "Uncached"]) {
          expect(body).toMatch(new RegExp(`<i>${name}</i> <i>obs</i></span></td>`));
        }
      }
    });

    it("gives its id and nothing else in the samples CSV and the specimen columns", async () => {
      const fx = await noNameApp();
      const { app } = fx;
      for (const [file, key] of [["samples", "fieldNumber"], ["specimens", "sampleNumber"]] as const) {
        const csv = file === "samples" ? parseCsv(await (await app.request(`/${file}.csv?scope=all`)).text()) : await specimenTable(fx, "scope=all");
        const head = csv[0]!;
        for (const [n, id] of [["D-1", "20"], ["D-2", "21"], ["D-3", "888"]] as const) {
          const r = csv.find((l) => l[head.indexOf(key)] === n)!;
          expect(["hostInatTaxonId", "hostCurrentName", "hostFamily", "hostCommonName"].map((h) => r[head.indexOf(h)])).toEqual([id, "", "", ""]);
          expect(r.join(",")).not.toContain("leaky");
          expect(r[head.indexOf("associatedTaxa")]).toContain("obs");
        }
      }
    });

    it("is found by the name as observed, and by no name that only iNaturalist knows it by", async () => {
      const { app } = await noNameApp();
      for (const listing of ["samples", "specimens"]) {
        const find = async (term: string) => dnumbers(await get(app, `/${listing}?scope=all&host=${encodeURIComponent(term)}`));
        expect(await find("pending obs")).toEqual(["D-1"]);
        expect(await find("retired obs")).toEqual(["D-2"]);
        expect(await find("uncached")).toEqual(["D-3"]);
        // The taxon's own cached name is not a name it answers to once it has no current taxon.
        expect(await find("pendingus")).toEqual([]);
        expect(await find("retiredus")).toEqual([]);
        expect(await find("leaky")).toEqual([]);
      }
    });
  });

  it("puts id, current name and family in the Darwin Core archive as Beeline's own columns, and never the common name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "beeline-dwca-"));
    const { app, db } = await hostApp({ dir });
    await writeProgramArchives(db, dir);
    const res = await app.request("/programs/OBA/data/dwca/OBA-2026.zip");
    expect(res.status).toBe(200);
    const files = Object.fromEntries(
      Object.entries(unzipSync(new Uint8Array(await res.arrayBuffer()))).map(([n, d]) => [n, strFromU8(d)]),
    );
    const [header, ...rows] = files["occurrence.tsv"]!.split("\n").filter((l) => l !== "").map((l) => l.split("\t"));
    const cell = (name: string) => rows[0]![header!.indexOf(name)];
    expect(cell("associatedTaxa")).toContain("Alpha oldname");
    expect([cell("hostInatTaxonId"), cell("hostCurrentName"), cell("hostFamily")]).toEqual(["1", "Alpha lanata", "Familia alpha"]);
    // The archive goes to Ecdysis and GBIF and carries scientific names only (Peter, 2026-11-14).
    expect(header).not.toContain("hostCommonName");
    expect(files["meta.xml"]).not.toContain("hostCommonName");
    expect(rows[0]!.join("\t")).not.toContain("woolly alpha");
    expect(rows.every((r) => r.length === header!.length)).toBe(true);
    // The archive's existing columns keep their positions: the host's three come after all of them.
    expect(header!.slice(-4)).toEqual(["identifiedByExpert", "hostInatTaxonId", "hostCurrentName", "hostFamily"]);
    // Darwin Core's family and vernacularName describe the bee, so these are declared as nothing.
    for (const own of ["hostInatTaxonId", "hostCurrentName", "hostFamily"]) {
      expect(files["meta.xml"]).not.toContain(`terms/${own}`);
      expect(files["meta.xml"]).toContain(own);
    }
    expect(files["meta.xml"]).not.toContain("terms/vernacularName");
  });
});

describe("a column whose filter is in use is marked (beeline-5ei8)", () => {
  /** The heading cell holding a column's menu, found by the menu's accessible name. */
  const heading = (body: string, name: string) => {
    const cells = body.match(/<th\b[^>]*>(?:(?!<\/th>).)*<\/th>/gs) ?? [];
    const found = cells.filter((cell) => cell.includes(`aria-label="${name}`));
    expect(found, name).toHaveLength(1);
    return found[0]!;
  };

  it.each([
    ["/samples", "Method", "kind=trap"],
    ["/specimens", "Date", "from=2020-01-01"],
    ["/samples", "Place", "place=Corvallis"],
  ])("%s: marks the %s heading only while its filter narrows", async (path, column, query) => {
    const { app, conn } = await listingApp("staffer");
    await conn.run(`UPDATE sample SET kind = 'trap' WHERE sample_number = 'B-1'`);
    const plain = await get(app, `${path}?scope=all`);
    const narrowed = await get(app, `${path}?scope=all&${query}`);
    const name = column;
    expect(plain).not.toContain("data-filtered");
    expect(narrowed.match(/data-filtered/g)).toHaveLength(1);
    expect(heading(narrowed, name)).toContain('data-filtered="true"');
    // A screen reader hears it in the heading's name, not only from the colour.
    expect(heading(narrowed, name)).toContain("filter in use");
    expect(heading(plain, name)).not.toContain("filter in use");
  });

  it("keeps the sorted column's marker and the filtered column's apart", async () => {
    const { app, conn } = await listingApp("staffer");
    await conn.run(`UPDATE sample SET kind = 'trap' WHERE sample_number = 'B-1'`);
    const body = await get(app, "/samples?scope=all&kind=trap&sort=number");
    expect(body.match(/aria-sort=/g)).toHaveLength(1);
    expect(body.match(/data-filtered/g)).toHaveLength(1);
    expect(heading(body, "Method")).not.toContain("aria-sort");
    expect(heading(body, "Sample")).not.toContain("data-filtered");
  });

  it("does not mark the Place and program column for the scope toggle's own positions", async () => {
    const { app } = await listingApp("staffer");
    expect(await get(app, "/samples?scope=all")).not.toContain("data-filtered");
    expect(await get(app, "/samples")).not.toContain("data-filtered");
    // A program chosen in the Place and program column's menu does narrow, and is marked.
    expect(heading(await get(app, "/samples?scope=WaBA"), "Place and program")).toContain("data-filtered");
  });
});

describe("the method column", () => {
  it("says whether each sample was netted or trapped, and filters on it", async () => {
    const { app, conn } = await listingApp("staffer");
    await conn.run(`UPDATE sample SET kind = 'trap' WHERE sample_number = 'B-1'`);
    const all = await get(app, "/samples?scope=all");
    expect(all).toContain('<td class="at-method" role="cell">Trap</td>');
    expect(all).toContain('<td class="at-method" role="cell">Net</td>');
    const traps = await get(app, "/samples?scope=all&kind=trap");
    expect(traps).toContain("1 sample");
    expect(traps).toContain("B-1");
    expect(traps).toContain("Method: Trap");
    const nets = await get(app, "/samples?scope=all&kind=net");
    expect(nets).toContain("5 samples");
    expect(nets).not.toContain(">B-1<");
  });

  it("narrows specimens to the kind of sample they came from", async () => {
    const { app, conn } = await listingApp("staffer");
    await conn.run(`UPDATE sample SET kind = 'trap' WHERE sample_number = 'B-1'`);
    const body = await get(app, "/specimens?scope=all&kind=trap");
    expect(body).toContain("1 specimen");
    expect(body).toContain("WABA0001");
    expect(body).toContain("Method: Trap");
  });

  it("ignores a kind the store does not have", async () => {
    const { app } = await listingApp("staffer");
    expect(await get(app, "/samples?scope=all&kind=pan")).toContain("6 samples");
  });
});

describe("the date in the Determination cell", () => {
  it("shows when the determination was made, and the file carries the same date", async () => {
    const fx = await listingApp("staffer");
    const { app, conn } = fx;
    // The date the file carries, on the one specimen determined as Bombus cf. vosnesenskii.
    const dateIdentified = async () => {
      const [head, ...rows] = await specimenTable(fx, "scope=all");
      return rows.find((r) => r[head!.indexOf("fieldNumber")] === "OBA00001")![head!.indexOf("dateIdentified")];
    };
    await conn.run(`UPDATE determination SET determined_on = DATE '2025-04-28' WHERE verbatim_identification = 'Bombus cf. vosnesenskii'`);
    const body = await get(app, "/specimens?scope=all");
    expect(body).not.toContain("<span>Determined</span>");
    expect(body).toContain("Apr 28, 2025");
    // The order of that column no longer reads this date (test/determination-cell.test.ts).
    expect((await specimenTable(fx, "scope=all"))[0]!.join(",")).toContain("identifiedBy,identifiedByID,dateIdentified");
    expect(await dateIdentified()).toBe("2025-04-28");

    // A year-only date is the year, on the page and in the file (beeline-9ut).
    await conn.run(`UPDATE determination SET determined_on_precision = 'year' WHERE verbatim_identification = 'Bombus cf. vosnesenskii'`);
    const yearly = await get(app, "/specimens?scope=all");
    expect(yearly).toContain("Bob Barnes, 2025)");
    expect(yearly).not.toContain("Apr 28, 2025");
    expect(await dateIdentified()).toBe("2025");
  });
});

describe("missing values", () => {
  // Absence was drawn three ways — words, a bare em dash, an empty cell — and
  // an empty cell cannot be told from a value that failed to load (Nora,
  // 2026-09-17). Every value cell now draws something, through one component.
  // Any empty cell but the actions one, which holds a button or nothing and is not a value.
  const EMPTY_VALUE_CELL = /<td(?! class="actions)[^>]*><\/td>/;

  it("never leaves a value cell empty, on either listing", async () => {
    const { app, conn } = await listingApp("staffer");
    // Gaps everywhere they can be: no place at all, no host, no atlas.
    await conn.run(`UPDATE sample SET locality = NULL, county = NULL, state_province = NULL, country = NULL
                    WHERE sample_number = 'C-1'`);
    for (const path of ["/samples?scope=all", "/specimens?scope=all"]) {
      const body = await get(app, path);
      expect(body.match(EMPTY_VALUE_CELL)?.[0], path).toBeUndefined();
    }
  });

  it("spells out an absence that tells the reader something, and dashes one that repeats", async () => {
    const { app } = await listingApp("staffer");
    const samples = await get(app, "/samples?scope=all");
    // Outside every atlas is an answer, so it is written: the program line says At large.
    expect(samples).toContain("<div>At large</div>");
    // No floral host repeats down the column: a dash, with its meaning read aloud.
    expect(samples).toContain(
      `<span class="meta absent"><span aria-hidden="true">—</span><span class="visually-hidden">none</span></span>`,
    );
    const specimens = await get(app, "/specimens?scope=all");
    expect(specimens).toContain(`<span class="quiet absent">no expert determination</span>`);
  });
});

describe("the toolbar", () => {
  it("gives staff a three-way toggle: mine, my atlas, everything", async () => {
    const { app, conn, staffer } = await listingApp("staffer");
    await conn.run(
      `INSERT INTO person_membership (person_id, program_id)
       VALUES (${staffer}, (SELECT entity_id FROM program WHERE code = 'WaBA'))`,
    );
    const body = await get(app, "/samples?scope=WaBA");
    expect(body).toContain(">My records</a>");
    expect(body).toContain(`aria-current="page">Washington Bee Atlas records</a>`);
    expect(body).toContain(">All records</a>");
  });

  it("is two-way for somebody with no atlas, and three-way for a volunteer who belongs to one", async () => {
    const toggle = (body: string) => /<nav class="segmented"[^>]*>(.*?)<\/nav>/s.exec(body)?.[1] ?? "";
    const staff = await listingApp("staffer");
    const body = toggle(await get(staff.app, "/samples?scope=all"));
    expect(body).toContain(">My records</a>");
    expect(body.match(/<a /g)).toHaveLength(2);
    // Bob belongs to Washington.
    const volunteer = toggle(await get((await listingApp("bob")).app, "/samples"));
    expect(volunteer).toContain(">Washington Bee Atlas records</a>");
    expect(volunteer.match(/<a /g)).toHaveLength(3);
  });

  it("shows the filters in force as pills, each dismissable", async () => {
    const { app } = await listingApp("staffer");
    const body = await get(app, "/samples?scope=all&place=Fallon&qc=clean");
    expect(body).toContain("Place containing: Fallon");
    expect(body).toContain("Flags: Clean");
    // A named group, so assistive technology announces what the pills are.
    expect(body).toContain(`<span class="active-filters active-filters-inline" role="group" aria-label="Filters in force">`);
    // Dismissing one keeps the other.
    const remove = /href="([^"]*)"[^>]*aria-label="Remove the Place containing filter"/.exec(body)?.[1] ?? "";
    expect(remove).toContain("qc=clean");
    expect(remove).not.toContain("place=");
  });

  it("draws every column's menu the same way, through the one table component", async () => {
    // The menus had drifted: three different glyphs depending on sort state,
    // the commonest too small to read (Peter, 2026-09-17). Every menu now
    // wears the same chevron, and an order in force is a separate arrow.
    const CHEVRON = `d="m19.5 8.25-7.5 7.5-7.5-7.5"`;
    const { app, conn, staffer } = await listingApp("staffer");
    void conn;
    void staffer;
    for (const path of ["/samples?scope=all", "/specimens?scope=all", "/samples?scope=all&sort=place"]) {
      const body = await get(app, path);
      const menus = body.match(/<details class="menu col-menu">/g) ?? [];
      expect(menus.length, path).toBeGreaterThan(5);
      // The Download menu above the table wears the same mark (Peter, 2026-10-31), on both listings (beeline-wpqm.4).
      const download = body.match(/<details class="menu download-menu">/g) ?? [];
      const [listing, search] = path.split("?");
      expect(download, path).toHaveLength(1);
      if (listing === "/samples") {
        // It holds the CSV of exactly this listing, and what a download holds, as a hint under the row.
        const item = `href="${listing}.csv?${search!.replaceAll("&", "&amp;")}"><span class="row-icon">`;
        const at = body.indexOf(item, body.indexOf(`<details class="menu download-menu">`));
        expect(at, path).toBeGreaterThan(0);
        expect(body.indexOf(`</span>Download as CSV</a><p class="quiet">The CSV holds`, at), path).toBeGreaterThan(at);
      } else {
        expect(body, path).toContain(`href="/specimens.xlsx?${search!.replaceAll("&", "&amp;")}"`);
      }
      expect(body.match(new RegExp(CHEVRON.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")), path).toHaveLength(
        menus.length + download.length,
      );
      expect(body, path).not.toContain("▾");
      expect(body, path).not.toContain("col-sort");
    }
  });

  it("gives a column's filter a real Apply button, not a menu row", async () => {
    const { app } = await listingApp("staffer");
    const body = await get(app, "/samples?scope=all");
    // Filled, the default variant: inside a form with the class the menu
    // panel's row-flattening rule is scoped away from.
    expect(body).toMatch(/<form method="get" action="\/samples" class="col-filter">.*?<button type="submit">Apply<\/button><\/form>/s);
  });

  it("names each column's menu for what it holds", async () => {
    const { app } = await listingApp("staffer");
    const samples = await get(app, "/samples?scope=all");
    expect(samples).toContain(`aria-label="Sample: sort"`);
    expect(samples).toContain(`aria-label="Date: sort and filter"`);
    const specimens = await get(app, "/specimens?scope=all");
    expect(specimens).toContain(`aria-label="Determination: sort and filter"`);
    expect(specimens).not.toContain(`aria-label="Determined by: sort"`);
  });

  it("carries the rest of the query through a column's filter form", async () => {
    const { app } = await listingApp("staffer");
    const body = await get(app, "/samples?scope=all&place=Fallon&sort=place&dir=desc");
    // The date column's form keeps place, sort and direction as hidden inputs...
    expect(body).toContain(`<input type="hidden" name="place" value="Fallon"/>`);
    expect(body).toContain(`<input type="hidden" name="sort" value="place"/>`);
    // ...and the search form keeps everything but the search itself.
    expect(body).toContain(`<input type="search" name="q" value=""`);
  });
});

describe("CSV export", () => {
  it("names the file for when it was taken, in Pacific time, sortable and without colons (GitHub #106)", () => {
    expect(exportFilename("beeline-samples", new Date("2026-09-28T21:05:07Z"))).toBe("beeline-samples-2026-09-28-140507.csv");
    // A UTC morning that is still the evening before in Oregon, and midnight as 00.
    expect(exportFilename("beeline-people", new Date("2026-01-03T03:00:09Z"))).toBe("beeline-people-2026-01-02-190009.csv");
    expect(exportFilename("beeline-specimens", new Date("2026-09-28T07:00:00Z"))).toBe("beeline-specimens-2026-09-28-000000.csv");
  });

  it("downloads the filtered rows, coordinates and provenance included", async () => {
    const { app } = await listingApp("staffer");
    const res = await app.request("/samples.csv?scope=all&place=whatcom");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    // Stamped, so two exports of one listing save as two files (GitHub #106).
    expect(res.headers.get("content-disposition")).toMatch(/filename="beeline-samples-\d{4}-\d{2}-\d{2}-\d{6}\.csv"/);
    // A byte order mark so Excel reads names as UTF-8 (text() strips it, so
    // it is read from the bytes), and Unix line endings.
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const csv = new TextDecoder().decode(bytes);
    expect(csv).not.toContain("\r");
    const [header, ...lines] = csv.split("\n").filter((l) => l !== "");
    // Darwin Core terms wherever one exists: the sample is the collecting
    // event, so its number is dwc:fieldNumber.
    expect(header!.split(",").slice(0, 4)).toEqual(["fieldNumber", "eventDate", "samplingProtocol", "recordedBy"]);
    // A collector's own coordinates are the ones they recorded and the ones
    // their labels print; withholding them protected nobody (Peter, 2026-08-23).
    expect(header).toContain("decimalLatitude,decimalLongitude,geodeticDatum,coordinateUncertaintyInMeters");
    // And a reader can tell what they are looking at without asking us.
    expect(header).toContain("locationSource");
    expect(header).toContain("geoprivacy");
    expect(lines).toHaveLength(1);
    // A longitude is a number, never a defused "formula" with an apostrophe in front.
    expect(lines[0]).toContain(",-123.");
    expect(lines[0]).not.toContain("'-");
    expect(lines[0]).toContain("B-1");
    expect(lines[0]).toContain("44.5646");
    expect(lines[0]).toContain("inat_public");
    // The export keeps the full names: recordedBy means the whole name, not
    // the abbreviation a label has room for.
    expect(lines[0]).toContain("Bob Barnes | Alice Adams");
  });

  it("lists specimens with their determination in the specimen columns", async () => {
    const fx = await listingApp("staffer");
    const { conn } = fx;
    // The museum's number for one of them, as Ecdysis reported it.
    await conn.run(
      `INSERT INTO specimen_catalog_number (specimen_id, catalog_number)
       SELECT entity_id, 'OSAC_9001' FROM specimen WHERE field_number = 'OBA00002'`,
    );
    // And what became of one pin, as the inventory said (beeline-fud5).
    await conn.run(
      `INSERT INTO specimen_disposition (specimen_id, disposition, remarks, stated_by, stated_on, source)
       SELECT entity_id, 'missing', 'LOST SPECIMEN: No specimen in complete OR inventory.', 'Inez Inventory', DATE '2026-11-03', 'inventory.xlsx'
       FROM specimen WHERE field_number = 'OBA00002'`,
    );
    // The columns as lines of text, a comma between cells, as the API's rows and the old CSV carry them.
    const csv = (await specimenTable(fx, "scope=OBA")).map((r) => r.join(",")).join("\n");
    expect(csv).toContain("OBA00001");
    expect(csv).toContain("Bombus vosnesenskii");
    expect(csv).toContain("Radoszkowski, 1862");
    // How sure the determiner was, and the words they wrote — a downstream
    // consumer reading only scientific_name would read an assertion that was
    // never made (beeline-tgu).
    expect(csv.split("\n")[0]).toContain("identificationQualifier,verbatimIdentification");
    expect(csv).toContain("cf.,Bombus cf. vosnesenskii");
    // The pin's number is Beeline's, so it is fieldNumber; catalogNumber is
    // the museum's, empty until a museum has said, never derived (gh-98).
    // The sample number has a column of its own.
    const [header, ...records] = csv.split("\n");
    expect(header).toContain("occurrenceID,basisOfRecord,catalogNumber,fieldNumber,disposition,occurrenceRemarks");
    expect(header).toContain("dateIdentified,sampleNumber,specimenNumber,atlas");
    expect(csv).toContain("PreservedSpecimen,,OBA00001,,,");
    expect(csv).toContain("PreservedSpecimen,OSAC_9001,OBA00002,missing,LOST SPECIMEN: No specimen in complete OR inventory.,");
    expect(records.find((l) => l.includes(",OBA00001,"))).toContain(",A-1,1,OBA,");
  });

  it("writes the whole selection, a page at a time, with nothing in the file that is not a record", async () => {
    const offsets: number[] = [];
    const stream = csvStream(
      ["n"],
      async (limit, offset) => {
        offsets.push(offset);
        // A full page, then a short one: the short page is the last.
        const size = offset === 0 ? limit : 2;
        return { rows: Array.from({ length: size }, (_, i) => offset + i), total: limit + 2, collectors: new Map() };
      },
      (n: number) => [n],
    );
    const text = await new Response(stream).text();
    expect(offsets).toEqual([0, CSV_PAGE_SIZE]);
    const lines = text.split("\n"); // text() has already dropped the byte order mark
    expect(lines[0]).toBe("n");
    expect(lines.at(-1)).toBe(""); // every record ends in \n, the last included
    expect(lines).toHaveLength(1 + CSV_PAGE_SIZE + 2 + 1);
    expect(lines.at(-2)).toBe(String(CSV_PAGE_SIZE + 1));
  });

  it("ends a download that fails partway as an error, not as a quietly short file", async () => {
    const stream = csvStream(
      ["n"],
      async (limit, offset) => {
        if (offset > 0) throw new Error("store went away");
        return { rows: Array.from({ length: limit }, (_, i) => i), total: 0, collectors: new Map() };
      },
      (n: number) => [n],
    );
    await expect(new Response(stream).text()).rejects.toThrow();
  });

  it("reports once how long its pages spent in the store, and how the download ended", async () => {
    // The response has gone before any page is fetched, so this is the only
    // place a slow CSV can be seen (src/app/request-timing.ts).
    const heard: Array<[number, number, string]> = [];
    const timing = (ms: number, rows: number, outcome: string) => void heard.push([ms, rows, outcome]);
    const pages = (fail: boolean) => async (limit: number, offset: number) => {
      await new Promise((r) => setTimeout(r, 15));
      if (fail && offset > 0) throw new Error("store went away");
      return { rows: Array.from({ length: offset === 0 ? limit : 2 }, (_, i) => offset + i), total: 0, collectors: new Map() };
    };

    await new Response(csvStream(["n"], pages(false), (n: number) => [n], timing)).text();
    expect(heard).toHaveLength(1);
    expect(heard[0]![0]).toBeGreaterThanOrEqual(25); // two pages of at least 15ms each, less timer slack
    expect(heard[0]!.slice(1)).toEqual([CSV_PAGE_SIZE + 2, "complete"]);

    heard.length = 0;
    await expect(new Response(csvStream(["n"], pages(true), (n: number) => [n], timing)).text()).rejects.toThrow();
    expect(heard.map((h) => h.slice(1))).toEqual([[CSV_PAGE_SIZE, "failed"]]);

    // A row that will not convert ends the download as a failure too.
    heard.length = 0;
    const badRow = (n: number) => {
      if (n === 3) throw new Error("cannot write this row");
      return [n];
    };
    await expect(new Response(csvStream(["n"], pages(false), badRow, timing)).text()).rejects.toThrow();
    expect(heard.map((h) => h.slice(1))).toEqual([[0, "failed"]]);

    heard.length = 0;
    const reader = csvStream(["n"], pages(false), (n: number) => [n], timing).getReader();
    await reader.read(); // the header
    await reader.read(); // the first page
    await reader.cancel();
    expect(heard.map((h) => h.slice(1))).toEqual([[CSV_PAGE_SIZE, "cancelled"]]);

    // Cancelled while a page is still being fetched: reported once that page
    // settles, with its whole time counted.
    heard.length = 0;
    const slowPages = async (limit: number, offset: number) => {
      await new Promise((r) => setTimeout(r, 60));
      return { rows: Array.from({ length: limit }, (_, i) => offset + i), total: 0, collectors: new Map() };
    };
    const midway = csvStream(["n"], slowPages, (n: number) => [n], timing).getReader();
    await midway.read(); // the header
    const pending = midway.read(); // starts fetching the first page
    await new Promise((r) => setTimeout(r, 10));
    await midway.cancel();
    await pending.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 80));
    expect(heard).toHaveLength(1);
    expect(heard[0]![2]).toBe("cancelled");
    expect(heard[0]![0]).toBeGreaterThanOrEqual(50);
  });

  it("quotes what must be quoted and defuses formulas, but never a number", async () => {
    const csv = toCsv(["a", "b", "c", "d"], [[`say "hi", now`, "=SUM(A1:A2)", -123.262, "-45.1"]]);
    expect(csv).toBe(`\uFEFFa,b,c,d\n"say ""hi"", now",'=SUM(A1:A2),-123.262,-45.1\n`);
    expect(csvCell("-Ada")).toBe("'-Ada");
    // A tab or carriage return in front is a formula trigger too.
    expect(csvCell("\t=1+1")).toBe("'\t=1+1");
    expect(csvCell("\r=1+1")).toBe(`"'\r=1+1"`);
  });
});

describe("Darwin Core archives, by program and year", () => {
  /** The archive's files by name, as text. */
  const unpack = (bytes: Uint8Array) =>
    Object.fromEntries(Object.entries(unzipSync(bytes)).map(([name, data]) => [name, strFromU8(data)]));
  const table = (text: string) => text.split("\n").filter((l) => l !== "").map((l) => l.split("\t"));

  /** A scratch exports directory. */
  async function exportsFixture() {
    return { dir: await mkdtemp(join(tmpdir(), "beeline-dwca-")) };
  }

  it("writes a year, and every determination", async () => {
    const fx = await exportsFixture();
    const { app, db, conn } = await listingApp("staffer", { dir: fx.dir });
    // A later volunteer determination of OBA00001, beside the expert one the
    // CSV shows; a tab in what they wrote must not split the row.
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name,
                                  verbatim_identification, sex, recorded_at)
       SELECT sp.entity_id, an.entity_id, false, 'in_app', 'A Volunteer', 'Bombus\tsp.', 'female', now() + INTERVAL 1 DAY
       FROM specimen sp, animal an
       WHERE sp.field_number = 'OBA00001' AND an.scientific_name = 'Bombus'`,
    );
    const manifest = await writeProgramArchives(db, fx.dir);
    const oba = manifest.entries.find((e) => e.program === "OBA" && e.year === 2026)!;
    expect(oba).toMatchObject({ specimens: 2, file: "OBA-2026.zip" });
    expect(manifest.entries.find((e) => e.program === "WaBA")).toMatchObject({ file: `WaBA-${CURRENT_SEASON}.zip` });
    // Beeline records neither a licence nor a privacy policy (beeline-e2om).
    expect(Object.keys(oba).sort()).toEqual(["bytes", "file", "name", "program", "specimens", "year"]);

    const res = await app.request("/programs/OBA/data/dwca/OBA-2026.zip");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain(`filename="beeline-OBA-2026-dwca.zip"`);
    const files = unpack(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files)).toEqual(["meta.xml", "occurrence.tsv", "identification.tsv"]);

    // meta.xml declares a Darwin Core term for each Darwin Core column, at
    // the index the file holds it, and states no licence.
    const meta = files["meta.xml"]!;
    const [header, ...occurrences] = table(files["occurrence.tsv"]!);
    expect(meta).toContain(`rowType="http://rs.tdwg.org/dwc/terms/Occurrence"`);
    expect(meta).toContain(`rowType="http://rs.tdwg.org/dwc/terms/Identification"`);
    for (const term of ["occurrenceID", "catalogNumber", "fieldNumber", "disposition", "occurrenceRemarks", "decimalLatitude", "scientificName", "dateIdentified"]) {
      expect(meta).toContain(`<field index="${header!.indexOf(term)}" term="http://rs.tdwg.org/dwc/terms/${term}"/>`);
    }
    expect(meta).not.toContain("dc/terms/license");
    // Beeline's own columns are in the file and declared as nothing.
    expect(header).toContain("geoprivacy");
    expect(meta).not.toContain("terms/geoprivacy");

    // OBA's two specimens, and nothing of Washington's. Neither has a
    // museum's catalog number yet, so that column is empty (gh-98).
    // The archive's fieldNumber is the sample's number and recordNumber the specimen within it; the label
    // numbers (OBA00001) are in neither, and in the staff download only.
    const field = header!.indexOf("recordNumber");
    expect(occurrences.map((r) => r[header!.indexOf("fieldNumber")])).toEqual(["A-1", "A-1"]);
    expect(occurrences.map((r) => r[field]).sort()).toEqual(["A-1.1", "A-1.2"]);
    expect(occurrences.map((r) => r[header!.indexOf("catalogNumber")])).toEqual(["", ""]);
    // Nor an occurrenceID: Beeline mints none (ADR 0008, second amendment).
    expect(occurrences.map((r) => r[header!.indexOf("occurrenceID")])).toEqual(["", ""]);
    const oba1 = occurrences.find((r) => r[field] === "A-1.1")!;
    expect(oba1[header!.indexOf("scientificName")]).toBe("Bombus vosnesenskii");

    // Both determinations of OBA00001, oldest first, joined by the core's id;
    // OBA00002 has none and so no rows.
    const [identHeader, ...identifications] = table(files["identification.tsv"]!);
    expect(identHeader!.slice(0, 2)).toEqual(["coreid", "scientificName"]);
    expect(identifications.every((r) => r.length === identHeader!.length)).toBe(true);
    expect(identifications.map((r) => r[0])).toEqual([oba1[0], oba1[0]]);
    const col = (name: string) => identHeader!.indexOf(name);
    expect(identifications.map((r) => r[col("scientificName")])).toEqual(["Bombus vosnesenskii", "Bombus"]);
    expect(identifications.map((r) => r[col("verbatimIdentification")])).toEqual([
      "Bombus cf. vosnesenskii",
      "Bombus sp.",
    ]);
    // The expert's is current even though the volunteer's came later, said as
    // Symbiota reads it: its own term, 1 or 0.
    expect(identifications.map((r) => r[col("identificationIsCurrent")])).toEqual(["1", "0"]);
    expect(meta).toContain(
      `<field index="${col("identificationIsCurrent")}" term="https://symbiota.org/terms/identificationIsCurrent"/>`,
    );
    // Each determination keeps its own sex, which the core holds only for the record.
    expect(identifications.map((r) => r[col("sex")])).toEqual(["", "female"]);
    // Sex and caste are declared on the identification, where each determination keeps its own.
    expect(meta).toContain(`<field index="${col("sex")}" term="http://rs.tdwg.org/dwc/terms/sex"/>`);
    expect(meta).toContain(`<field index="${col("caste")}" term="http://rs.tdwg.org/dwc/terms/caste"/>`);
    expect(identHeader!.slice(-1)).toEqual(["identifiedByExpert"]);
  });

  it("numbers specimens by Darwin Core, and writes the caste and the classification from the store", async () => {
    const fx = await exportsFixture();
    const { app, db, conn } = await listingApp("staffer", { dir: fx.dir });
    await conn.run(`UPDATE determination SET caste = 'worker' WHERE verbatim_identification = 'Bombus cf. vosnesenskii'`);
    // Ecdysis has reported a number for one Oregon specimen, and for no other specimen.
    await conn.run(
      `INSERT INTO specimen_catalog_number (specimen_id, catalog_number)
       SELECT entity_id, 'MUSEUM_1' FROM specimen WHERE field_number = 'OBA00001'`,
    );
    await writeProgramArchives(db, fx.dir);
    const read = async (file: string) => {
      const files = unpack(new Uint8Array(await (await app.request(`/programs/${file.split("-")[0]}/data/dwca/${file}`)).arrayBuffer()));
      const [header, ...rows] = table(files["occurrence.tsv"]!);
      return { header: header!, rows, meta: files["meta.xml"]! };
    };

    // Washington's program has a catalog prefix, so a specimen without a catalog number gets it and the label number.
    const waba = await read(`WaBA-${CURRENT_SEASON}.zip`);
    const w = (name: string) => waba.rows[0]![waba.header.indexOf(name)];
    expect([w("fieldNumber"), w("recordNumber"), w("catalogNumber")]).toEqual(["B-1", "B-1.1", "WSDA_WABA0001"]);
    expect([w("genus"), w("scientificName")]).toEqual(["Andrena", "Andrena"]);
    // Oregon has no prefix, so only the number Ecdysis reported is written.
    const oba = await read("OBA-2026.zip");
    const catalogOf = (recordNumber: string) =>
      oba.rows.find((r) => r[oba.header.indexOf("recordNumber")] === recordNumber)![oba.header.indexOf("catalogNumber")];
    expect([catalogOf("A-1.1"), catalogOf("A-1.2")]).toEqual(["MUSEUM_1", ""]);

    const first = oba.rows.find((r) => r[oba.header.indexOf("recordNumber")] === "A-1.1")!;
    const cell = (name: string) => first[oba.header.indexOf(name)];
    expect([cell("caste"), cell("family"), cell("genus"), cell("scientificName")]).toEqual(["worker", "Apidae", "Bombus", "Bombus vosnesenskii"]);
    // The specimen nobody has identified has no classification, and keeps its numbers.
    const second = oba.rows.find((r) => r[oba.header.indexOf("recordNumber")] === "A-1.2")!;
    expect(["family", "genus", "kingdom", "caste"].map((n) => second[oba.header.indexOf(n)])).toEqual(["", "", "", ""]);
    expect(oba.meta).toContain(`<field index="${oba.header.indexOf("caste")}" term="http://rs.tdwg.org/dwc/terms/caste"/>`);
  });

  it("writes every year for review, and the Data tab shows no licence or privacy policy", async () => {
    const fx = await exportsFixture();
    const { app, db } = await listingApp("staffer", { dir: fx.dir });
    await writeProgramArchives(db, fx.dir);
    const page = await get(app, "/programs/OBA/data");
    expect(page).toContain(`href="/programs/OBA/data/dwca/OBA-2026.zip"`);
    expect(await get(app, "/programs/WaBA/data")).toContain(`href="/programs/WaBA/data/dwca/WaBA-${CURRENT_SEASON}.zip"`);
    // The footer credits outside data and its licences, so only the page's own content is read.
    expect(page.split("<main>")[1]!.split("</main>")[0]).not.toMatch(/licen[cs]e|privacy policy/i);
  });

  it("still draws the Data tab from a manifest written before the licence and policy were dropped", async () => {
    const fx = await exportsFixture();
    const { app, db } = await listingApp("staffer", { dir: fx.dir });
    const manifest = await writeProgramArchives(db, fx.dir);
    const old = {
      ...manifest,
      entries: manifest.entries.map((e) => ({ ...e, license: "CC-BY-NC-4.0", policy: true, policyUrl: "https://example.org/oba-privacy" })),
      allYears: manifest.allYears?.map((a) => ({ ...a, license: "CC-BY-NC-4.0" })),
    };
    await writeFile(join(fx.dir, "dwca", "manifest.json"), JSON.stringify(old));
    const page = await get(app, "/programs/OBA/data");
    expect(page).toContain(`href="/programs/OBA/data/dwca/OBA-2026.zip"`);
    expect(page).toContain(`href="/programs/OBA/data/dwca/OBA-all.zip"`);
    expect(page.split("<main>")[1]!.split("</main>")[0]).not.toMatch(/licen[cs]e|privacy policy|CC BY/i);
  });

  it("files a sample by the calendar year of its first day, which is its season", async () => {
    const fx = await exportsFixture();
    const { app, db, conn, alice } = await listingApp("staffer", { dir: fx.dir });
    // Collected in February 2026: 2026 to a taxonomist, and so to Beeline.
    // Until beeline-rxn8 Beeline's season ran from 1 March and called it 2025.
    const feb = await insertCleanSample(conn, {
      collector_id: String(alice),
      atlas_id: "(SELECT entity_id FROM program WHERE code = 'OBA')",
      sample_number: "'A-3'",
      specimen_count: "1",
      date_start: "DATE '2026-02-10'",
      date_end: "DATE '2026-02-10'",
    });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${feb}, 1, 'OBA00003')`);
    expect(await rows(conn, `SELECT season FROM sample_season WHERE sample_id = ${feb}`)).toEqual([[2026]]);

    const manifest = await writeProgramArchives(db, fx.dir);
    expect(manifest.entries.filter((e) => e.program === "OBA").map((e) => [e.year, e.specimens])).toEqual([[2026, 3]]);
    const files = unpack(new Uint8Array(await (await app.request("/programs/OBA/data/dwca/OBA-2026.zip")).arrayBuffer()));
    const [header, ...occurrences] = table(files["occurrence.tsv"]!);
    expect(occurrences.map((r) => r[header!.indexOf("recordNumber")]).sort()).toEqual(["A-1.1", "A-1.2", "A-3.1"]);
  });

  it("removes an archive whose year no longer has specimens, and never serves a file the manifest does not name", async () => {
    const fx = await exportsFixture();
    const { app, db } = await listingApp("staffer", { dir: fx.dir });
    await writeProgramArchives(db, fx.dir);
    // As a year whose specimens have all gone would leave it.
    await writeFile(join(fx.dir, "dwca", "OBA-2019.zip"), "stale");
    expect((await app.request("/programs/OBA/data/dwca/OBA-2019.zip")).status).toBe(404);
    await writeProgramArchives(db, fx.dir);
    expect(await readdir(join(fx.dir, "dwca"))).not.toContain("OBA-2019.zip");
  });

  it("lists every program by year on its own Data tab, Master Melittology's included, and none for the BLM surveys", async () => {
    const fx = await exportsFixture();
    const { app, db } = await listingApp("staffer", { dir: fx.dir });
    // Before the first run the tab says when they appear.
    expect(await get(app, "/programs/OBA/data")).toContain("Not written yet");
    await writeProgramArchives(db, fx.dir);
    const page = await get(app, "/programs/OBA/data");
    expect(page).toContain(`href="/programs/OBA/data/dwca/OBA-2026.zip"`);
    expect(page).toMatch(/aria-label="Download \(\d+ KB\): Oregon Bee Atlas Darwin Core archive for 2026"/);
    // The tab is this program's alone: the others' files are not on it.
    expect(page).not.toContain("WaBA-");
    expect(await get(app, "/programs/BLM/data")).toContain(inPage(en.programData.archiveNone("BLM")));
    // The refuge program has no ground either, in its own terms (beeline-8zlh).
    expect(await get(app, "/programs/NWR/data")).toContain(inPage(en.programData.archiveNone("NWR")));
    expect(await get(app, "/programs/MM/data")).toContain(en.programData.noSpecimens);
    // Exports lists every program by name, atlases and the rest together (Peter, 2026-10-26), each with the link to its tab.
    const exportsPage = await get(app, "/exports");
    const linked = [...exportsPage.matchAll(/<a href="\/programs\/([A-Za-z]+)\/data">([^<]+)<\/a>/g)].map(([, code, name]) => [code, name]);
    expect(linked).toEqual([
      ["BLM", "BLM surveys: Data"],
      ["BC", "British Columbia Bee Atlas: Data"],
      ["ID", "Idaho Bee Atlas: Data"],
      ["MM", "Master Melittology: Data"],
      ["NWR", "National Wildlife Refuges: Data"],
      ["NM", "New Mexico Bee Atlas: Data"],
      ["OBA", "Oregon Bee Atlas: Data"],
      ["WaBA", "Washington Bee Atlas: Data"],
    ]);
    // And the tab says what the archives are for, and what they are not.
    expect(page).toContain("Do not upload these to Ecdysis, GBIF or anywhere else");
    expect(await get(app, "/specimens?scope=OBA")).not.toContain(".zip");
  });

  it("counts the archive's determination and the checklist's specimen as an expert's only where staff have marked the determiner (beeline-jwjf)", async () => {
    const fx = await exportsFixture();
    const { app, db, conn } = await listingApp("staffer", { dir: fx.dir });
    const [[bob]] = (await rows(conn, `SELECT determiner_id FROM determination WHERE verbatim_identification = 'Bombus cf. vosnesenskii'`)) as [[number]];
    await unmarkEveryName(conn, bob);
    // What the source said is unchanged: the stored flag still reads expert.
    expect(await rows(conn, `SELECT is_expert FROM determination WHERE verbatim_identification = 'Bombus cf. vosnesenskii'`)).toEqual([[true]]);
    await writeProgramArchives(db, fx.dir);
    const archive = unpack(new Uint8Array(await (await app.request("/programs/OBA/data/dwca/OBA-2026.zip")).arrayBuffer()));
    const [header, ...ident] = table(archive["identification.tsv"]!);
    const named = ident.filter((r) => r[header!.indexOf("verbatimIdentification")] === "Bombus cf. vosnesenskii");
    expect(named.map((r) => r[header!.indexOf("identifiedByExpert")])).toEqual(["false"]);
    const checklist = table(unpack(new Uint8Array(await (await app.request("/programs/OBA/data/dwca/OBA-checklist.zip")).arrayBuffer()))["taxon.tsv"]!);
    const names = checklist[0]!;
    const species = checklist.slice(1).find((r) => r[names.indexOf("scientificName")] === "Bombus vosnesenskii")!;
    expect([species[names.indexOf("specimens")], species[names.indexOf("specimensByExperts")]]).toEqual(["1", "0"]);
  });

  it("writes each program a checklist of the names its specimens are identified to (beeline-024a)", async () => {
    const fx = await exportsFixture();
    const { app, db, conn } = await listingApp("staffer", { dir: fx.dir });
    // OBA00002 had no identification; a volunteer names it Andrena, so the
    // Oregon list holds a name no expert has given there.
    await conn.run(
      `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name, verbatim_identification)
       SELECT sp.entity_id, an.entity_id, false, 'in_app', 'A Volunteer', 'Andrena'
       FROM specimen sp, animal an
       WHERE sp.field_number = 'OBA00002' AND an.scientific_name = 'Andrena'`,
    );
    const manifest = await writeProgramArchives(db, fx.dir);
    expect(manifest.checklists).toContainEqual(expect.objectContaining({ program: "OBA", taxa: 4, file: "OBA-checklist.zip" }));
    // A program with no specimens — Master Melittology, here — has nothing to
    // list, and the surveys have no scope at all.
    expect(manifest.checklists!.map((c) => c.program).sort()).toEqual(["OBA", "WaBA"]);

    const res = await app.request("/programs/OBA/data/dwca/OBA-checklist.zip");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`filename="beeline-OBA-checklist-dwca.zip"`);
    const files = unpack(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files)).toEqual(["meta.xml", "taxon.tsv"]);
    const meta = files["meta.xml"]!;
    expect(meta).toContain(`rowType="http://rs.tdwg.org/dwc/terms/Taxon"`);
    expect(meta).not.toContain("terms/Occurrence");
    const [header, ...lines] = table(files["taxon.tsv"]!);
    for (const term of ["taxonID", "parentNameUsageID", "scientificName", "taxonRank", "family", "genus"]) {
      expect(meta).toContain(`<field index="${header!.indexOf(term)}" term="http://rs.tdwg.org/dwc/terms/${term}"/>`);
    }
    // Beeline's own columns are in the file and declared as nothing.
    expect(header).toContain("specimensByExperts");
    expect(meta).not.toContain("terms/specimensByExperts");

    const rows = lines.map((l) => Object.fromEntries(l.map((v, i) => [header![i], v])));
    // Each name with its ancestors, in tree order: Bombus vosnesenskii under
    // Apidae and Bombus, then Andrena, a root in this fixture and a genus,
    // which ranks after a family.
    expect(rows.map((r) => r.scientificName)).toEqual(["Apidae", "Bombus", "Bombus vosnesenskii", "Andrena"]);
    const byName = new Map(rows.map((r) => [r.scientificName, r]));
    // A parent is named by the id its own row carries.
    expect(byName.get("Bombus vosnesenskii")!.parentNameUsageID).toBe(byName.get("Bombus")!.taxonID);
    expect(byName.get("Apidae")!.parentNameUsageID).toBe("");
    expect(byName.get("Bombus vosnesenskii")).toMatchObject({
      scientificNameAuthorship: "Radoszkowski, 1862",
      taxonRank: "species",
      family: "Apidae",
      genus: "Bombus",
      specimens: "1",
      specimensByExperts: "1",
      firstYear: "2026",
      lastYear: "2026",
    });
    expect(byName.get("Andrena")).toMatchObject({ specimens: "1", specimensByExperts: "0" });
    // Washington's list is its own specimens' names, not Oregon's.
    const waba = table(unpack(new Uint8Array(await (await app.request("/programs/WaBA/data/dwca/WaBA-checklist.zip")).arrayBuffer()))["taxon.tsv"]!);
    expect(waba.slice(1).map((r) => r[header!.indexOf("scientificName")])).toEqual(["Andrena"]);

    // On the page, with each program's years.
    const page = await get(app, "/programs/OBA/data");
    expect(page).toContain(en.programData.checklist(4));
    expect(page).toContain(`href="/programs/OBA/data/dwca/OBA-checklist.zip"`);
    // Only a file the manifest names is served.
    expect((await app.request("/programs/BLM/data/dwca/BLM-checklist.zip")).status).toBe(404);
  });

  it("writes each program an archive of every year (beeline-9bnm)", async () => {
    const fx = await exportsFixture();
    const { app, db, conn, alice } = await listingApp("staffer", { dir: fx.dir });
    // A specimen from 2024 beside the fixture's two of 2026. Fixed years, as
    // the fixture's are, since this test asks about years and not seasons.
    const old = await insertCleanSample(conn, {
      collector_id: String(alice),
      atlas_id: "(SELECT entity_id FROM program WHERE code = 'OBA')",
      sample_number: "'A-9'",
      specimen_count: "1",
      date_start: "DATE '2024-06-01'",
      date_end: "DATE '2024-06-01'",
    });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${old}, 1, 'OBA00009')`);

    const manifest = await writeProgramArchives(db, fx.dir);
    expect(manifest.allYears).toContainEqual(
      expect.objectContaining({ program: "OBA", specimens: 3, firstYear: 2024, lastYear: 2026, file: "OBA-all.zip" }),
    );
    // Beside the years, which are still written one by one.
    expect(manifest.entries.filter((e) => e.program === "OBA").map((e) => e.year).sort()).toEqual([2024, 2026]);

    const res = await app.request("/programs/OBA/data/dwca/OBA-all.zip");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`filename="beeline-OBA-all-years-dwca.zip"`);
    const files = unpack(new Uint8Array(await res.arrayBuffer()));
    const [header, ...occurrences] = table(files["occurrence.tsv"]!);
    expect(occurrences.map((r) => r[header!.indexOf("recordNumber")]).sort()).toEqual(["A-1.1", "A-1.2", "A-9.1"]);
    expect(files["meta.xml"]).not.toContain("dc/terms/license");
    // Every identification of every year's specimens.
    expect(table(files["identification.tsv"]!).length).toBeGreaterThan(1);

    const page = await get(app, "/programs/OBA/data");
    expect(page).toContain(inPage(en.programData.allYears(3, 2024, 2026)));
    expect(page).toContain(`${en.programData.allYearsDownload("Oregon Bee Atlas")}"`);

    const after = manifest;
    // A program with no specimens has none, and only a file the manifest names is served.
    expect(after.allYears!.map((a) => a.program).sort()).toEqual(["OBA", "WaBA"]);
    expect((await app.request("/programs/MM/data/dwca/MM-all.zip")).status).toBe(404);
  });

  it("is refused to a volunteer, and an archive nobody wrote is not found", async () => {
    const fx = await exportsFixture();
    const { app: volunteer, db } = await listingApp("alice", { dir: fx.dir });
    await writeProgramArchives(db, fx.dir);
    // Not found rather than forbidden: a person who may not open the tab is not told it exists.
    expect((await volunteer.request("/programs/OBA/data/dwca/OBA-2026.zip")).status).toBe(404);
    const { app: staff } = await listingApp("staffer", { dir: fx.dir });
    expect((await staff.request("/programs/OBA/data/dwca/OBA-2025.zip")).status).toBe(404);
    expect((await staff.request("/programs/WaBA/data/dwca/WaBA-2019.zip")).status).toBe(404);
    expect((await staff.request("/programs/OBA/data/dwca/manifest.json")).status).toBe(404);
  });

  it("holds every page's identifications until the core is written", async () => {
    // Synthetic rows, a page and one more: the second file's data is written
    // while the first is still open, and must come out whole after it.
    const specimen = (i: number) =>
      ({ specimen_id: i, sample_id: 1, date_start: "2026-07-14", date_end: "2026-07-14", latitude: null, host_name: null }) as unknown as SpecimenRow;
    const pages = [
      Array.from({ length: CSV_PAGE_SIZE }, (_, i) => specimen(i + 1)),
      [specimen(CSV_PAGE_SIZE + 1)],
    ];
    const ident = (id: number): IdentificationRow => ({
      specimen_id: id,
      determination_id: id,
      scientific_name: "Bombus",
      authorship: null,
      rank: "genus",
      qualifier: null,
      verbatim_identification: null,
      determiner: null,
      determiner_orcid: null,
      determined_on: null,
      determined_on_precision: null,
      sex: null,
      caste: null,
      counts_as_expert: false,
      of_record: true,
    });
    const stream = specimenArchiveStream(async (_limit, offset) => {
      const rows = pages[offset === 0 ? 0 : 1]!;
      return { rows, total: 0, collectors: new Map(), identifications: rows.map((r) => ident(r.specimen_id)), classifications: new Map() };
    });
    const files = unpack(new Uint8Array(await new Response(stream).arrayBuffer()));
    expect(table(files["occurrence.tsv"]!)).toHaveLength(1 + CSV_PAGE_SIZE + 1);
    const identifications = table(files["identification.tsv"]!);
    expect(identifications).toHaveLength(1 + CSV_PAGE_SIZE + 1);
    expect(identifications.at(-1)![0]).toBe(String(CSV_PAGE_SIZE + 1));
  });
});

describe("a location iNaturalist keeps from everyone but its observer, on the listings", () => {
  /** Bob's B-2, Bob alone, made obscured (or private) on iNaturalist by Bob. */
  async function protectedApp(signedInAs: "alice" | "bob" | "staffer", geoprivacy = "obscured") {
    const fx = await listingApp(signedInAs);
    await fx.conn.run(`UPDATE sample SET geoprivacy = '${geoprivacy}' WHERE sample_number = 'B-2'`);
    return fx;
  }
  const rowOf = (body: string, sample: string) =>
    new RegExp(`<tr[^>]*>(?:(?!</tr>).)*?<td class="align-code[^>]*>(?:<span[^>]*>)?${sample}<.*?</tr>`, "s").exec(body)?.[0] ?? "";

  it("withholds another volunteer's locality, keeping the county and state, and says so", async () => {
    const { app } = await protectedApp("alice");
    const row = rowOf(await get(app, "/samples?scope=all"), "B-2");
    expect(row).not.toBe("");
    expect(row).not.toContain("Anacortes");
    expect(row).toContain("BentonCo, WA");
    expect(row).toContain(en.listings.locationHidden);
  });

  it("withholds the county too where the observation is private", async () => {
    const { app } = await protectedApp("alice", "private");
    const row = rowOf(await get(app, "/samples?scope=all"), "B-2");
    expect(row).not.toContain("BentonCo");
    expect(row).toContain("WA");
  });

  it("cannot be found by the place it withholds", async () => {
    // The filter reads what the row shows, or a search for the trailhead
    // would say which sample was collected there.
    const { app } = await protectedApp("alice");
    expect(await get(app, "/samples?scope=all&place=Anacortes")).not.toContain("B-2");
    expect(await get(app, "/specimens?scope=all&place=Anacortes")).not.toContain("B-2");
    const staff = await protectedApp("staffer");
    expect(await get(staff.app, "/samples?scope=all&place=Anacortes")).toContain("B-2");
  });

  it("is left out of the download, coordinates and all", async () => {
    const { app } = await protectedApp("alice");
    const csv = await (await app.request("/samples.csv?scope=all")).text();
    const lines = csv.replace(/^\uFEFF/, "").split("\n");
    const header = lines[0]!.split(",");
    const b2 = lines.find((l) => l.startsWith("B-2,"))!.split(",");
    expect(b2[header.indexOf("locality")]).toBe("");
    expect(b2[header.indexOf("decimalLatitude")]).toBe("");
    expect(b2[header.indexOf("decimalLongitude")]).toBe("");
    expect(b2[header.indexOf("geoprivacy")]).toBe("obscured");
    // Unprotected records keep theirs.
    const b1 = lines.find((l) => l.startsWith("B-1,"))!.split(",");
    expect(b1[header.indexOf("decimalLatitude")]).not.toBe("");
  });

  it("is left out of the specimens Excel file, the specimen columns and the listing too", async () => {
    const fx = await listingApp("bob");
    const { app, conn } = fx;
    // Alice's A-1, with its two specimens, made obscured by Alice.
    await conn.run(`UPDATE sample SET geoprivacy = 'obscured' WHERE sample_number = 'A-1'`);
    // The Excel file, as Bob's session asks for it: its locality column is empty for the obscured sample's specimen.
    const read = readXlsx(new Uint8Array(await (await app.request("/specimens.xlsx?scope=all")).arrayBuffer()));
    if (!read.ok) throw new Error(read.refusal);
    const sheetHead = [...read.sheet.rows[0]!.cells.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c.text);
    const sheetOba1 = read.sheet.rows.slice(1).find((r) => r.cells.get(sheetHead.indexOf("fieldNumber"))?.text === "OBA00001")!;
    expect(sheetOba1.cells.get(sheetHead.indexOf("locality"))?.text ?? "").toBe("");
    // The columns the Excel file does not carry, as the API's rows have them.
    const [header, ...rows] = await specimenTable(fx, "scope=all", "bob");
    const oba1 = rows.find((r) => r[header!.indexOf("fieldNumber")] === "OBA00001")!;
    expect(oba1[header!.indexOf("locality")]).toBe("");
    expect(oba1[header!.indexOf("decimalLatitude")]).toBe("");
    expect(oba1[header!.indexOf("minimumElevationInMeters")] ?? "").toBe("");
    const listing = await get(app, "/specimens?scope=all");
    expect(listing).not.toContain("Corvallis");
    expect(listing).toContain(en.listings.locationHidden);
  });

  it("is shown to its collector and to staff", async () => {
    for (const who of ["bob", "staffer"] as const) {
      const { app } = await protectedApp(who);
      const row = rowOf(await get(app, "/samples?scope=all"), "B-2");
      expect(row, who).toContain("Anacortes");
      expect(row, who).not.toContain(en.listings.locationHidden);
    }
  });

  it("is shown to a co-collector, who was there", async () => {
    // B-1 is Bob's numbering with Alice at position 2 (beeline-77j).
    const { app, conn } = await listingApp("alice");
    await conn.run(`UPDATE sample SET taxon_geoprivacy = 'obscured' WHERE sample_number = 'B-1'`);
    expect(rowOf(await get(app, "/samples?scope=all"), "B-1")).toContain("Bellingham");
  });
});

describe("listing queries", () => {
  const parse = (search: string) => parseListingQuery(new URLSearchParams(search), { atlasCodes: ["OBA", "WaBA"] });

  it("opens every scope to everyone, and starts at mine", () => {
    expect(parse("").scope).toBe("mine");
    expect(parse("scope=all").scope).toBe("all");
    expect(parse("scope=OBA").scope).toBe("OBA");
    expect(parse("scope=outside").scope).toBe("outside");
    expect(parse("collector=bob&member=WaBA")).toMatchObject({ collector: "bob", member: "WaBA" });
    // An atlas that doesn't exist is not a scope.
    expect(parse("scope=ZZ").scope).toBe("mine");
  });

  it("ignores junk rather than failing on it", () => {
    const q = parse("from=yesterday&to=2026-13-99&qc=whatever&page=-3");
    expect(q.from).toBeNull();
    expect(q.to).toBeNull();
    expect(q.qc).toBe("any");
    expect(q.page).toBe(1);
  });

  it("round-trips through the URL, leaving defaults out of it", () => {
    const query: ListingQuery = { ...EMPTY_QUERY, scope: "OBA", taxon: "Bombus", page: 3 };
    const href = listingHref("/samples", query);
    expect(href).toBe("/samples?scope=OBA&taxon=Bombus&page=3");
    expect(listingHref("/samples", EMPTY_QUERY)).toBe("/samples");
    const [, search] = href.split("?");
    expect(parse(search!)).toEqual(query);
  });

  it("names mine when a caller asks for it, because scope has no single default", () => {
    // MINE is the default for a volunteer and NOT for staff: parseListingQuery
    // falls back to the remembered scope cookie, so a link that leaves scope
    // out resolves to whatever that person last browsed. The QC home's "1
    // older sample of yours ... Show them" therefore went to everybody's
    // (beeline-3kl).
    expect(listingHref("/samples", EMPTY_QUERY, { scope: MINE, qc: "flagged", to: "2026-02-28" })).toBe(
      "/samples?scope=mine&to=2026-02-28&qc=flagged",
    );
    // The round trip is the property that actually matters: what the link
    // says has to survive a staff member whose cookie says otherwise.
    const preferred = parseListingQuery(new URLSearchParams("scope=mine&to=2026-02-28&qc=flagged"), {
      atlasCodes: ["OBA", "WaBA"],
      preferred: "all",
    });
    expect(preferred.scope).toBe(MINE);
    // Without the scope named, the same cookie wins — which is correct for a
    // bare listing and is exactly why the link has to name it.
    expect(
      parseListingQuery(new URLSearchParams("to=2026-02-28&qc=flagged"), {
        atlasCodes: ["OBA", "WaBA"],
        preferred: "all",
      }).scope,
    ).toBe("all");
  });

  it("counts everything the filters select, not just the page", async () => {
    const { db, alice } = await listingApp();
    const page = await listSamples(db, { ...EMPTY_QUERY }, alice, { staff: false, personIds: [alice] }, { limit: 2, offset: 0 });
    expect(page.rows).toHaveLength(2);
    expect(page.total).toBe(3);
    const second = await listSamples(db, { ...EMPTY_QUERY }, alice, { staff: false, personIds: [alice] }, { limit: 2, offset: 2 });
    expect(second.rows).toHaveLength(1);
  });
});

describe("the specimens Excel download (beeline-kgyd)", () => {
  const sheetOf = async (res: Response) => {
    const read = readXlsx(new Uint8Array(await res.arrayBuffer()));
    if (!read.ok) throw new Error(read.refusal);
    return read.sheet;
  };

  const IDENTIFYING = "/specimens.xlsx";

  it("has the layout's headings in its order, and for each specimen the specimen row's value for the same heading", async () => {
    const fx = await listingApp("staffer");
    const { app, conn } = fx;
    // A value a CSV would have to guard, which a text cell does not: the Excel file says it as it is.
    await conn.run(`UPDATE determination SET determiner_name = '=Dee Determiner' WHERE determiner_name IS NOT NULL AND determiner_id IS NULL`);
    for (const query of ["scope=all", "scope=OBA", "scope=WaBA", "scope=all&q=barnes", "scope=all&sort=atlas&dir=desc", "scope=all&from=2026-01-01"]) {
      // The same query read through the listing and the row mapper the file is made from, one row for each specimen.
      const csv = await specimenTable(fx, query);
      const res = await app.request(`${IDENTIFYING}?${query}`);
      expect(res.status, query).toBe(200);
      const sheet = await sheetOf(res);
      expect(sheet.name).toBe("specimens");
      expect(sheet.rows.length, query).toBe(csv.length);
      expect(csv.length, query).toBeGreaterThan(1);
      const heads = [...sheet.rows[0]!.cells.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c.text);
      // The headings and their order are the layout's own.
      expect(heads).toEqual([...SPECIMENS_LAYOUT.headings]);
      const csvAt = (heading: string) => csv[0]!.indexOf(heading);
      const idAt = csvAt("specimenId");
      const csvOf = new Map(csv.slice(1).map((r) => [r[idAt], r]));
      const tiered = await rows(
        conn,
        `SELECT specimen_id FROM determination_of_record WHERE counts_as_expert OR (channel = 'ecdysis_import' AND source_said_expert)`,
      );
      const firstTier = new Set(tiered.map((r) => String(r[0])));
      sheet.rows.slice(1).forEach((row, i) => {
        expect(row.row).toBe(i + 2);
        const specimenIdOf = row.cells.get(heads.indexOf("specimenId"))!.text;
        const mine = csvOf.get(specimenIdOf)!;
        expect(mine, `${query} row ${i + 2}`).toBeDefined();
        heads.forEach((heading, at) => {
          // The volunteer's columns and the versions are the staff file's own, and the expert's block is the record only where the
          // record is an expert's (test/staff-two-determinations.test.ts): the CSV has none of them to compare.
          if (heading.startsWith("volunteer") || heading === "specimenVersion") return;
          // The expert's block is blank where the specimen's record is not in the first tier (an expert's, or Ecdysis's own call); where it is,
          // every cell of the block is the record's, blanks included.
          if (["scientificName", "identificationQualifier", "sex", "caste", "identifiedBy", "dateIdentified"].includes(heading) && !firstTier.has(specimenIdOf)) return;
          // Null is a cell left out, and the row says it as nothing.
          expect(row.cells.get(at)?.text ?? "", `${query} row ${i + 2} ${heading}`).toBe(mine[csvAt(heading)]!);
        });
      });
    }
  });

  /** A specimen's row of the Excel file as its heading's text, the cells left out being nothing. */
  const fileRow = async (app: Awaited<ReturnType<typeof listingApp>>["app"], fieldNumber: string) => {
    const sheet = await sheetOf(await app.request(`${IDENTIFYING}?scope=all`));
    const heads = [...sheet.rows[0]!.cells.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c.text);
    const row = sheet.rows.slice(1).find((r) => r.cells.get(heads.indexOf("fieldNumber"))?.text === fieldNumber)!;
    return (heading: string) => {
      expect(heads, heading).toContain(heading);
      return row.cells.get(heads.indexOf(heading))?.text ?? "";
    };
  };
  const SAMPLE_CONTEXT = [
    "samplingProtocol",
    "decimalLatitude",
    "decimalLongitude",
    "coordinateUncertaintyInMeters",
    "minimumElevationInMeters",
    "maximumElevationInMeters",
    "hostFamily",
  ];
  const withHost = async (as: "alice" | "bob" | "staffer") => {
    const fx = await listingApp(as);
    await fx.conn.run(
      `INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, parent_id, is_active, preferred_common_name)
       VALUES (100, 'Familia alpha', 'family', 30, NULL, true, NULL), (110, 'Alpha', 'genus', 20, 100, true, NULL), (1, 'Alpha lanata', 'species', 10, 110, true, NULL)`,
    );
    await fx.conn.run(`INSERT INTO inat_taxon_ancestor VALUES (100, 100, 0), (110, 110, 0), (110, 100, 1), (1, 1, 0), (1, 110, 1), (1, 100, 2)`);
    await refreshPlantCommonNames(fx.conn);
    await fx.conn.run(`UPDATE sample SET host_inat_taxon_id = 1, host_name_as_observed = 'Alpha lanata', host_rank = 'species' WHERE sample_number = 'A-1'`);
    return fx;
  };

  it("carries the sample's method, coordinates, elevation and the host's family, as the specimens listing gives them (beeline-okn9)", async () => {
    const fx = await withHost("staffer");
    const [header, ...rows] = await specimenTable(fx, "scope=all");
    const mine = rows.find((r) => r[header!.indexOf("fieldNumber")] === "OBA00001")!;
    const cell = await fileRow(fx.app, "OBA00001");
    for (const heading of SAMPLE_CONTEXT) expect(cell(heading), heading).toBe(mine[header!.indexOf(heading)]);
    // Not blank by accident: the fixture's sample has all of them.
    expect(cell("samplingProtocol")).toBe("net");
    expect(cell("decimalLatitude")).toBe("44.5646");
    expect(cell("decimalLongitude")).toBe("-123.262");
    expect(cell("coordinateUncertaintyInMeters")).toBe("30");
    expect(cell("minimumElevationInMeters")).toBe("72");
    expect(cell("hostFamily")).toBe("Familia alpha");
  });

  it("leaves the coordinates, uncertainty and elevation blank for a reader who may not see the sample's location, with the host's family and method still there", async () => {
    const fx = await withHost("bob");
    // Alice's A-1, made obscured by Alice: Bob, who is not its collector, is not told where it is.
    await fx.conn.run(`UPDATE sample SET geoprivacy = 'obscured' WHERE sample_number = 'A-1'`);
    const cell = await fileRow(fx.app, "OBA00001");
    for (const heading of ["locality", "decimalLatitude", "decimalLongitude", "coordinateUncertaintyInMeters", "minimumElevationInMeters", "maximumElevationInMeters"]) {
      expect(cell(heading), heading).toBe("");
    }
    expect(cell("samplingProtocol")).toBe("net");
    expect(cell("hostFamily")).toBe("Familia alpha");
  });

  it("is a text cell everywhere, header included, and a leading = is only text", async () => {
    const { app, conn } = await listingApp("staffer");
    await conn.run(`UPDATE determination SET determiner_name = '=Dee Determiner' WHERE determiner_name IS NOT NULL AND determiner_id IS NULL`);
    const bytes = new Uint8Array(await (await app.request(`${IDENTIFYING}?scope=all`)).arrayBuffer());
    const read = readXlsx(bytes);
    if (!read.ok) throw new Error(read.refusal);
    for (const row of read.sheet.rows) for (const cell of row.cells.values()) expect(cell.type).toBe("text");
    expect(read.sheet.rows.flatMap((r) => [...r.cells.values()]).map((c) => c.text)).toContain("=Dee Determiner");
    const xml = new TextDecoder().decode(unzipSync(bytes)["xl/worksheets/sheet1.xml"]);
    expect(xml).not.toContain("<f>");
    // Every cell has the Text format.
    for (const m of xml.matchAll(/<c [^>]*>/g)) expect(m[0]).toMatch(/ s="[1-5]"/);
  });

  it("is stamped as an Excel file, and gives each person the rows they are shown", async () => {
    const { app } = await listingApp("staffer");
    const res = await app.request(`${IDENTIFYING}?scope=all`);
    expect(res.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="beeline-specimens-\d{4}-\d{2}-\d{2}-\d{6}\.xlsx"$/);
    // The location rule: what a volunteer may not see of a record is not in the file. The file has no coordinates,
    // so what is compared is the rows a volunteer is given.
    const alice = await listingApp("alice");
    const rows = await specimenTable(alice, "scope=all", "alice");
    const xlsx = await sheetOf(await alice.app.request(`${IDENTIFYING}?scope=all`));
    expect(xlsx.rows.length).toBe(rows.length);
    // Nobody signed in is not served.
    const anonymous = createApp({
      ...(await scratchPaths()),
      db: alice.db,
      conn: alice.conn,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => null,
    });
    expect((await anonymous.request(`${IDENTIFYING}?scope=all`)).status).toBe(401);
  });

  it("is the one download the specimens page offers, as the file to edit and upload back, and not on the samples page (beeline-kgyd.5)", async () => {
    const { app } = await listingApp("staffer");
    const specimens = await get(app, "/specimens?scope=all&q=barnes");
    expect(specimens).not.toContain(".csv");
    expect(specimens).not.toContain(en.listings.csv.download);
    // One row in the panel the download button opens (beeline-wpqm.4).
    expect(specimens.match(/<details class="menu download-menu">/g)).toHaveLength(1);
    expect(specimens.match(/href="\/specimens\.[a-z]+\?/g)).toEqual(['href="/specimens.xlsx?']);
    expect(specimens).toMatch(/href="\/specimens\.xlsx\?[^"]*q=barnes/);
    expect(specimens).toContain(en.listings.csv.edit);
    expect(specimens).toContain(en.listings.csv.editNote);
    const samples = await get(app, "/samples?scope=all");
    // Staff's samples page offers the Excel file for editing samples (beeline-kgyd.4.9), never the specimens one.
    expect(samples).not.toContain("/specimens.xlsx");
    expect(samples).toContain(`href="/samples.xlsx?`);
    expect(await get((await listingApp("alice")).app, "/samples?scope=all")).not.toContain(".xlsx");
    // The samples listing still offers its CSV.
    expect(samples).toContain(`href="/samples.csv?`);
    // Everyone may download it, a volunteer too.
    expect(await get((await listingApp("alice")).app, "/specimens?scope=all")).toContain(`/specimens.xlsx?`);
  });

  it("no longer serves /specimens.csv: it is an address like any unknown one, with no redirect (beeline-kgyd.5)", async () => {
    const { app } = await listingApp("staffer");
    const gone = await app.request("/specimens.csv?scope=all");
    const unknown = await app.request("/specimens.nothing?scope=all");
    expect(gone.status).toBe(unknown.status);
    expect(gone.status).toBe(404);
    expect(gone.headers.get("location")).toBeNull();
    expect(gone.headers.get("content-type")).not.toContain("text/csv");
    expect(gone.headers.get("content-disposition")).toBeNull();
    // The samples CSV is still served.
    expect((await app.request("/samples.csv?scope=all")).headers.get("content-type")).toContain("text/csv");
  });
});

describe("the specimens Excel file's tabs, shading and suggestions (beeline-kgyd.2)", () => {
  /** A fixed today, so that "the last five years" means the same on every day the suite runs. */
  const TODAY = `${CURRENT_SEASON}-09-30`;
  const year = (back: number, monthDay: string) => `${CURRENT_SEASON - back}-${monthDay}`;

  /** A store with a recent and an old identifier, and an identifier known only by a name text. */
  async function tabsFixture() {
    const { instance, conn } = await createMemoryDb();
    const who = (name: string) => person(conn, name);
    const [rita, ivan, ida, rex] = (await Promise.all(["Rita Recent", "Ivan Ancient", "Ida Identifier", "Rex Recorded"].map(who))) as [number, number, number, number];
    // A slice of the tree, with its scaffolding: the kingdom is not a name anyone gives a specimen.
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('kingdom', 'Animalia')`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'order', 'Hymenoptera', entity_id FROM animal WHERE scientific_name = 'Animalia'`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'family', 'Apidae', entity_id FROM animal WHERE scientific_name = 'Hymenoptera'`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Bombus', entity_id FROM animal WHERE scientific_name = 'Apidae'`);
    await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Bombus vosnesenskii', entity_id FROM animal WHERE scientific_name = 'Bombus'`);
    const sample = (collector: number, day: string, number: string) => insertCleanSample(conn, { collector_id: String(collector), sample_number: `'${number}'`, date_start: `DATE '${day}'`, date_end: `DATE '${day}'` });
    const recent = await sample(rita, year(0, "07-01"), "R-1");
    const ancient = await sample(ivan, year(8, "07-01"), "A-1");
    const specimen = async (sampleId: number, n: number) => {
      const [[id]] = (await rows(conn, `INSERT INTO specimen (sample_id, specimen_number) VALUES (${sampleId}, ${n}) RETURNING entity_id`)) as [[number]];
      return id;
    };
    const onRecent = await specimen(recent, 1);
    const onAncient = await Promise.all([1, 2, 3, 4, 5].map((n) => specimen(ancient, n)));
    const determine = (specimenId: number, by: { id?: number; name?: string }, extra: { channel: string; determinedOn?: string; recordedAt?: string }) =>
      conn.run(
        `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id, determiner_name, verbatim_identification, determined_on, recorded_at)
         SELECT ${specimenId}, entity_id, false, '${extra.channel}', ${by.id ?? "NULL"}, ${by.name === undefined ? "NULL" : `'${by.name}'`}, 'Bombus',
                ${extra.determinedOn === undefined ? "NULL" : `DATE '${extra.determinedOn}'`}, ${extra.recordedAt === undefined ? "now()" : `TIMESTAMPTZ '${extra.recordedAt} 12:00:00+00'`}
         FROM animal WHERE scientific_name = 'Bombus'`,
      );
    // Dated this year, of an old specimen; twice, so the name is listed once.
    await determine(onAncient[0]!, { id: ida }, { channel: "in_app", determinedOn: year(0, "06-01"), recordedAt: year(0, "06-02") });
    await determine(onAncient[0]!, { id: ida }, { channel: "in_app", determinedOn: year(1, "06-01"), recordedAt: year(1, "06-02") });
    // Dated and recorded eight years ago, of a specimen collected eight years ago.
    await determine(onAncient[1]!, { id: ivan }, { channel: "in_app", determinedOn: year(8, "08-01"), recordedAt: year(8, "08-02") });
    // Known only by a name text, of a specimen collected this year; the old system gave no date.
    await determine(onRecent, { name: "Nell Namey" }, { channel: "legacy_import" });
    // Old system, old specimen, recorded on the day it was imported: that day says nothing about when it was identified.
    await determine(onAncient[2]!, { name: "Legacy Lone" }, { channel: "legacy_import" });
    // No date of its own, an old specimen, recorded this year by a channel whose recording day means something.
    await determine(onAncient[3]!, { id: rex }, { channel: "in_app", recordedAt: year(0, "05-01") });
    // Not dated, an old specimen and recorded long ago: out.
    await determine(onAncient[4]!, { name: "Long Gone" }, { channel: "ecdysis_import", recordedAt: year(8, "05-01") });
    return { db: createKysely(instance), conn };
  }

  it("lists the names of the tree a person may give a specimen, sorted, with rank and family, and not its scaffolding", async () => {
    const { db } = await tabsFixture();
    const { options } = await specimenWorkbook(db, en, TODAY);
    const names = options.sheets!.find((s) => s.name === "names")!;
    expect(names.header).toEqual(["scientificName", "taxonRank", "family"]);
    expect(names.rows).toEqual([
      ["Apidae", "family", "Apidae"],
      ["Bombus", "genus", "Apidae"],
      ["Bombus vosnesenskii", "species", "Apidae"],
      ["Hymenoptera", "order", null],
    ]);
  });

  it("wraps the columns whose text can be long, so none is drawn over the empty cell beside it (beeline-kgyd.11)", async () => {
    const { db } = await tabsFixture();
    const { options, header } = await specimenWorkbook(db, en, TODAY);
    // The ones that spilled: a host, a determiner's name, a name with a subgenus.
    for (const h of ["associatedTaxa", "identifiedBy", "scientificName"]) {
      expect(options.wrappedColumns, h).toContain(h);
      expect(options.widths?.[h], h).toBeGreaterThan(16);
    }
    // Written, the cell of a long host in a row with nothing beside it carries the wrapping style.
    const longHost = `"visits flowers of":"Chrysothamnus viscidiflorus ssp. viscidiflorus"`;
    const row = header.map((h) => (h === "associatedTaxa" ? longHost : null));
    const files = unzipSync(writeXlsx({ sheetName: "specimens", header, ...options }, [row]));
    const xml = strFromU8(files["xl/worksheets/sheet1.xml"]!);
    const styles = strFromU8(files["xl/styles.xml"]!);
    const wrapStyles = [...styles.matchAll(/<xf [^>]*>(<alignment wrapText="1"\/>)?/g)].flatMap((m, at) => (m[1] === undefined ? [] : [at]));
    const hostAt = columnName(header.indexOf("associatedTaxa"));
    const hostCell = xml.match(new RegExp(`<c r="${hostAt}2" s="(\\d+)"`));
    expect(wrapStyles).toContain(Number(hostCell![1]));
    // The empty cell beside it is the one the text would have been drawn over.
    const nextAt = columnName(header.indexOf("associatedTaxa") + 1);
    expect(xml).toMatch(new RegExp(`<c r="${nextAt}2" s="\\d+"/>`));
  });

  it("lists people who identified a specimen in the last five years, as identifiedBy writes them, once each and sorted", async () => {
    const { db } = await tabsFixture();
    const { options } = await specimenWorkbook(db, en, TODAY);
    const identifiers = options.sheets!.find((s) => s.name === "identifiers")!;
    expect(identifiers.header).toEqual(["identifiedBy"]);
    // Ida by a date this year (listed once for two determinations), Nell by a name text on a specimen collected this year,
    // Rex by the day his determination was recorded. Not Ivan, not the old system's name on an old specimen, nor an old record.
    expect(identifiers.rows).toEqual([["Ida Identifier"], ["Nell Namey"], ["Rex Recorded"]]);
    // A later today moves the window: six years on, nothing dated or collected this year is in it.
    const later = await specimenWorkbook(db, en, `${CURRENT_SEASON + 6}-01-01`);
    expect(later.options.sheets!.find((s) => s.name === "identifiers")!.rows).toEqual([]);
  });

  it("has no collectors tab, since nothing in the file reads recordedBy", async () => {
    const { db } = await tabsFixture();
    const { options } = await specimenWorkbook(db, en, TODAY);
    expect(options.sheets!.map((s) => s.name)).toEqual(["names", "identifiers", "words", "about"]);
  });

  describe("in the download", () => {
    const download = async (as: "staffer" | "alice" = "staffer") => {
      const { app, conn } = await listingApp(as);
      // Dated now, so an identifier is always recent whatever day the suite runs.
      await conn.run(
        `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name, verbatim_identification, determined_on)
         SELECT sp.entity_id, an.entity_id, false, 'in_app', 'Fresh Face', 'Andrena', current_date
         FROM specimen sp, animal an WHERE sp.field_number = 'OBA00002' AND an.scientific_name = 'Andrena'`,
      );
      const bytes = new Uint8Array(await (await app.request("/specimens.xlsx?scope=all")).arrayBuffer());
      return { bytes, app };
    };
    const sheetXml = (bytes: Uint8Array) => strFromU8(unzipSync(bytes)["xl/worksheets/sheet1.xml"]!);
    const book = (bytes: Uint8Array) => XLSX.read(bytes, { type: "array", cellNF: true, dense: true });
    const rowsOf = (b: XLSX.WorkBook, name: string) => XLSX.utils.sheet_to_json<string[]>(b.Sheets[name]!, { header: 1, blankrows: false });

    it("holds the identifications tab and Beeline's three, in that order, every cell text in the Text format", async () => {
      const { bytes } = await download();
      const b = book(bytes);
      expect(b.SheetNames).toEqual(["specimens", "names", "identifiers", "words", "about"]);
      for (const name of b.SheetNames) {
        for (const row of b.Sheets[name]!["!data"] as Array<Array<XLSX.CellObject | undefined>>) {
          for (const cell of row) if (cell !== undefined && cell.t !== "z") expect([name, cell.t, cell.z]).toEqual([name, "s", "@"]);
        }
      }
      expect(rowsOf(b, "names")[0]).toEqual(["scientificName", "taxonRank", "family"]);
      expect(rowsOf(b, "identifiers").flat()).toContain("Fresh Face");
    });

    it("takes suggestions for scientificName from the names tab, refusing and warning of nothing, and gives identifiedBy no list at all", async () => {
      const { bytes } = await download();
      const b = book(bytes);
      const xml = sheetXml(bytes);
      const head = rowsOf(b, "specimens")[0]!;
      const letter = (column: string) => columnName(head.indexOf(column));
      const last = (name: string) => rowsOf(b, name).length;
      expect(last("names")).toBeGreaterThan(1);
      expect(xml).toContain(`<dataValidation type="list" allowBlank="1" showErrorMessage="0" sqref="${letter("scientificName")}2:${letter("scientificName")}${MAX_SHEET_ROWS}"><formula1>names!$A$2:$A$${last("names")}</formula1>`);
      // No list on identifiedBy: Google Sheets marks a name that is not on a list as invalid, and a new identifier is ordinary.
      expect(xml).not.toContain(`sqref="${letter("identifiedBy")}2:`);
      expect(xml).not.toContain("identifiers!");
      // The suggestions never warn: only the vocabularies this file reads do.
      expect([...xml.matchAll(/errorStyle="warning"/g)]).toHaveLength(6);
    });

    it("warns, and does not refuse, in the columns that take a few words that this file reads, naming the column", async () => {
      const { bytes } = await download();
      const xml = sheetXml(bytes);
      const head = rowsOf(book(bytes), "specimens")[0]!;
      for (const column of ["identificationQualifier", "sex", "caste", "disposition"]) {
        const l = columnName(head.indexOf(column));
        const validation = new RegExp(
          `<dataValidation type="list" errorStyle="warning" allowBlank="1" showErrorMessage="1" errorTitle="([^"]*)" error="([^"]*)" sqref="${l}2:${l}\\d+"><formula1>words!\\$([A-Z]+)\\$2:\\$[A-Z]+\\$(\\d+)</formula1>`,
        ).exec(xml);
        expect(validation, column).not.toBeNull();
        // The list is that column of the words tab, from its first word to its last and no further, and holds the
        // very words the upload takes. On a tab, since Gnumeric offers a list written into the check as one choice.
        const words = rowsOf(book(bytes), "words");
        const at = words[0]!.indexOf(column);
        expect(columnName(at), column).toBe(validation![3]);
        const listed = words.slice(1, Number(validation![4])).map((r) => r[at]);
        expect(listed, column).toEqual([...SPECIMEN_CHOICES[column as keyof typeof SPECIMEN_CHOICES]]);
        expect(words[Number(validation![4])]?.[at] ?? "", column).toBe("");
        expect(validation![1]).toBe(en.workbook.warning.title);
        expect(validation![2]).toBe(en.workbook.warning.message(column));
        expect(validation![1]!.length).toBeLessThanOrEqual(32);
        expect(validation![2]!.length).toBeLessThanOrEqual(255);
        expect(validation![2]).toContain(column);
      }
      // A column the file carries only for reference has no warning, though the CSV's has a vocabulary for it.
      expect(head).toContain("samplingProtocol");
      expect(xml).not.toContain(`sqref="${columnName(head.indexOf("samplingProtocol"))}2:`);
    });

    it("shades exactly the recognising and bookkeeping columns, and bolds the headings it reads", async () => {
      const { bytes } = await download();
      const xml = sheetXml(bytes);
      const head = rowsOf(book(bytes), "specimens")[0]!;
      const styleOf = (ref: string) => new RegExp(`<c r="${ref}" s="(\\d)"`).exec(xml)![1];
      // 3 is grey and 5 is grey with the text wrapped; 1 is plain and 4 plain wrapped.
      const grey = head.filter((c, at) => ["3", "5"].includes(styleOf(`${columnName(at)}1`)!));
      const bold = head.filter((c, at) => styleOf(`${columnName(at)}1`) === "2");
      expect(head).toEqual([
        "fieldNumber", "sampleNumber", "specimenNumber", "recordedBy", "eventDate", "samplingProtocol", "locality", "county", "stateProvince",
        "decimalLatitude", "decimalLongitude", "coordinateUncertaintyInMeters", "minimumElevationInMeters", "maximumElevationInMeters", "associatedTaxa", "hostFamily",
        "scientificName", "identificationQualifier", "sex", "caste", "identifiedBy", "dateIdentified",
        "volunteerScientificName", "volunteerSex", "volunteerCaste", "volunteerIdentifiedBy", "volunteerDateIdentified",
        "disposition", "occurrenceRemarks",
        "specimenId", "specimenVersion", "volunteerVersion",
      ]);
      expect(grey).toEqual([...SPECIMENS_LAYOUT.recognise, "specimenId", "specimenVersion", "volunteerVersion"]);
      expect(bold).toEqual([
        "scientificName", "identificationQualifier", "sex", "caste", "identifiedBy", "dateIdentified",
        "volunteerScientificName", "volunteerSex", "volunteerCaste", "volunteerIdentifiedBy", "volunteerDateIdentified",
        "disposition", "occurrenceRemarks",
      ]);
      // The shaded set is the complement of what the comparison reads from this file, worked out here from its own rules:
      // every column that belongs to a unit the layout reads is white, every other is grey.
      expect(grey).toEqual(head.filter((c) => !SPECIMENS_LAYOUT.read.includes(c)));
      for (const c of SPECIMENS_LAYOUT.read) expect(["determination", "volunteer_determination", "disposition"], c).toContain(columnRule(c)!.kind);
      // The whole of a grey column is grey, a white column's cells are plain, in the first data row too.
      head.forEach((c, at) => expect(["3", "5"].includes(styleOf(`${columnName(at)}2`)!), c).toBe(grey.includes(c)));
      // Nothing is locked, so a person may still sort and filter.
      expect(xml).not.toContain("sheetProtection");
      expect(strFromU8(unzipSync(bytes)["xl/workbook.xml"]!)).not.toContain("workbookProtection");
    });

    it("has an about tab that names every column Beeline reads and says what to leave alone and what the other tabs are", async () => {
      const { bytes } = await download();
      const about = rowsOf(book(bytes), "about");
      expect(about[0]).toEqual([en.workbook.about.headingTopic, en.workbook.about.headingText]);
      const first = about.map((r) => r[0]);
      for (const column of SPECIMENS_LAYOUT.read) expect(first, column).toContain(column);
      // The columns not read are not on it.
      expect(first).not.toContain("recordedBy");
      const text = (topic: string) => about.find((r) => r[0] === topic)![1]!;
      expect(text(en.workbook.about.purposeTopic)).toBe(en.workbook.about.purpose);
      expect(text(en.workbook.about.leaveTopic)).toBe(en.workbook.about.leave);
      for (const key of ["specimenId", "specimenVersion"]) expect(en.workbook.about.leaveTopic).toContain(key);
      // A person Beeline does not know is held, and the column says so.
      expect(text("identifiedBy")).toBe(en.workbook.about.identifiedBy);
      expect(en.workbook.about.identifiedBy).toMatch(/Beeline doesn't know is not recorded/);
      expect(text(en.workbook.about.lookupTopic)).toBe(en.workbook.about.lookup);
      // What a column takes is the vocabulary the comparison holds it to, and the page's own words for dates.
      expect(text("sex")).toBe(en.workbook.about.oneOf(["female", "male", "gynandromorph"].join(", ")));
      expect(text("identificationQualifier")).toBe(en.workbook.about.oneOf(["cf.", "aff.", "nr."].join(", ")));
      expect(text("dateIdentified")).toBe(en.workbook.about.momentRule);
      expect(text("disposition")).toBe(en.workbook.about.oneOf(["in collection", "missing"].join(", ")));
      expect(text("occurrenceRemarks")).toBe(en.workbook.about.occurrenceRemarks);
      // The file speaks only of specimens.
      for (const [, words] of about) expect(words).not.toMatch(/correct|collecting date|coordinates/i);
    });

    it("has no identifiers tab for a volunteer, whose file has no identifiedBy column (beeline-kgyd.7)", async () => {
      const volunteer = await download("alice");
      expect(book(volunteer.bytes).SheetNames).toEqual(["specimens", "names", "words", "about"]);
    });
  });
});

describe("a listing's total (beeline-amdt.1)", () => {
  // The count leaves the flag roll-up out unless a status filter reads it, so it is built apart from the
  // page's rows: these hold that its WHERE is still the page's, whatever filters are set.
  const queries: Array<[string, Partial<ListingQuery>]> = [
    ["no filter", {}],
    ...QC_STATUSES.map((qc): [string, Partial<ListingQuery>] => [`qc=${qc}`, { qc }]),
    ...QC_RULE_NAMES.map((flag): [string, Partial<ListingQuery>] => [`flag=${flag}`, { flag }]),
    ["flag with a status", { flag: "locality_format", qc: "blocking" }],
    ["collector", { collector: "bob" }],
    ["collector and clean", { collector: "bob", qc: "clean" }],
    ["place and flagged", { place: "WA", qc: "flagged" }],
    ["place and warning", { place: "NV", qc: "warning" }],
    ["collector and flag", { collector: "alice", flag: "locality_format" }],
  ];
  const pages = (fx: Awaited<ReturnType<typeof listingApp>>, patch: Partial<ListingQuery>, kind: "samples" | "specimens") => {
    const query = { ...EMPTY_QUERY, scope: "all", ...patch };
    const list = kind === "samples" ? listSamples : listSpecimens;
    return { query, list: (offset: number) => list(fx.db, query, fx.staffer, STAFF_READER, { limit: 1, offset }) };
  };

  for (const kind of ["samples", "specimens"] as const) {
    it(`shows as many ${kind} as the pages hold, for every filter`, async () => {
      const fx = await listingApp("staffer");
      for (const [name, patch] of queries) {
        const { list } = pages(fx, patch, kind);
        const first = await list(0);
        let held = first.rows.length;
        // One row a page, so the walk crosses every page boundary.
        while (held < first.total + 1 && (await list(held)).rows.length > 0) held += 1;
        expect(first.total, `${kind}, ${name}`).toBe(held);
      }
    });
  }

  it("lists each listing's sort keys as the sorts whose grains name it, and each sort's joins are ones its listing reads", () => {
    const has = (grain: "sample" | "specimen") => SORT_KEYS.filter((k) => SORTS[k].grains.includes(grain)).sort();
    expect([...SAMPLE_SORT_KEYS].sort()).toEqual(has("sample"));
    expect([...SPECIMEN_SORT_KEYS].sort()).toEqual(has("specimen"));
    // listSamples reads only the roll-up from a sort, and listSpecimens only the name of record and its determiner.
    for (const k of SORT_KEYS) {
      for (const j of SORTS[k].needs ?? []) {
        if (SORTS[k].grains.includes("sample")) expect(["rollup"], `${k} on samples`).toContain(j);
        if (SORTS[k].grains.includes("specimen")) expect(["determination", "determiner"], `${k} on specimens`).toContain(j);
      }
    }
    expect(defaultDirection("date")).toBe("desc");
    expect(defaultDirection("determined")).toBe("desc");
    expect(defaultDirection("host")).toBe("asc");
    expect(defaultDirection("specimens")).toBe("asc");
  });

  it("asks the samples count for the flag roll-up only when a status filter reads it", async () => {
    const fx = await listingApp("staffer");
    for (const [name, patch] of queries) {
      const query = { ...EMPTY_QUERY, scope: "all", ...patch };
      const sampleSql = (await samplesCountQuery(fx.db, query, fx.staffer, STAFF_READER, {})).compile().sql;
      const specimenSql = (await specimenListingBase(fx.db, query, fx.staffer, STAFF_READER, {})).select(({ fn }) => fn.countAll().as("n")).compile().sql;
      // Written out, not asked of joinsNeeded: the four statuses that count flags read the roll-up, "locality" reads
      // the findings itself, and nothing else does.
      const uses = patch.qc !== undefined && ["flagged", "blocking", "warning", "clean"].includes(patch.qc);
      // A flag-by-name or locality filter asks sample_qc_finding itself, in a subquery of its own, so look for the roll-up's join.
      expect(sampleSql.includes("qc_rule"), `samples, ${name}`).toBe(uses);
      expect(specimenSql.includes("qc_rule"), `specimens, ${name}`).toBe(uses);
    }
    for (const grain of ["sample", "specimen"] as const) {
      for (const qc of ["flagged", "blocking", "warning", "clean"] as const) {
        expect(joinsNeeded({ ...EMPTY_QUERY, qc }, grain).has("rollup"), `${grain} ${qc}`).toBe(true);
      }
      expect(joinsNeeded({ ...EMPTY_QUERY, qc: "locality" }, grain).has("rollup"), `${grain} locality`).toBe(false);
      expect(joinsNeeded(EMPTY_QUERY, grain).has("rollup"), `${grain} none`).toBe(false);
    }
  });
});

describe("searching by an iNaturalist observation (beeline-slkv)", () => {
  // A-1 (Alice's, specimens OBA00001 and OBA00002) cites 12345678; B-1 (Bob's, Alice second, specimen WABA0001)
  // cites 22222222 and, from the old Beeline's records, also 87654321; B-2 (Bob alone) cites 33333333.
  const withObservations = async (signedInAs: "alice" | "bob" | "staffer" = "alice") => {
    const fx = await listingApp(signedInAs);
    await fx.conn.run(`UPDATE sample SET inat_observation_id = 12345678 WHERE sample_number = 'A-1'`);
    await fx.conn.run(`UPDATE sample SET inat_observation_id = 22222222 WHERE sample_number = 'B-1'`);
    await fx.conn.run(`UPDATE sample SET inat_observation_id = 33333333 WHERE sample_number = 'B-2'`);
    await fx.conn.run(
      `INSERT INTO sample_legacy_observation (sample_id, inat_observation_id)
       SELECT entity_id, 87654321 FROM sample WHERE sample_number = 'B-1'`,
    );
    return fx;
  };
  const samplesFor = async (app: Awaited<ReturnType<typeof listingApp>>["app"], q: string, scope = "all") => {
    const body = await get(app, `/samples?scope=${scope}&q=${encodeURIComponent(q)}`);
    return [...new Set([...body.matchAll(SAMPLE_CELL_A_TO_C)].map((m) => m[1]!))].sort();
  };
  const specimensFor = async (app: Awaited<ReturnType<typeof listingApp>>["app"], q: string, scope = "all") => {
    const body = await get(app, `/specimens?scope=${scope}&q=${encodeURIComponent(q)}`);
    return [...new Set([...body.matchAll(/\b(OBA0000\d|WABA0001)\b/g)].map((m) => m[1]!))].sort();
  };
  const www = "https://www.inaturalist.org/observations/";

  it("finds the sample from the address of its observation, in every form", async () => {
    const { app } = await withObservations();
    for (const typed of [
      `${www}12345678`,
      `http://www.inaturalist.org/observations/12345678`,
      `https://inaturalist.org/observations/12345678/`,
      `${www}12345678?locale=fr#activity_comments`,
      `https://inaturalist.ca/observations/12345678`,
      `inaturalist.org/observations/12345678`,
    ]) {
      expect(await samplesFor(app, typed), typed).toEqual(["A-1"]);
    }
  });

  it("finds a sample by a bare observation number, exactly", async () => {
    const { app } = await withObservations();
    expect(await samplesFor(app, "12345678")).toEqual(["A-1"]);
    expect(await samplesFor(app, "33333333")).toEqual(["B-2"]);
    // A prefix or part of an observation number finds nothing: 1234 is not 12345678.
    expect(await samplesFor(app, "1234")).toEqual([]);
    expect(await samplesFor(app, "2345678")).toEqual([]);
    expect(await samplesFor(app, "123456789")).toEqual([]);
  });

  it("still matches a bare number against a sample number, a field number and a collector in part", async () => {
    const { app, conn } = await withObservations();
    await conn.run(`UPDATE sample SET sample_number = 'T-1234' WHERE sample_number = 'C-1'`);
    await conn.run(`UPDATE specimen SET field_number = 'X5678' WHERE field_number = 'WABA0001'`);
    // 1234 is part of a sample number (and of nobody's observation number exactly).
    expect(await samplesFor(app, "1234")).toEqual([]); // the pill pattern only reads A-C-n numbers
    expect(await get(app, "/samples?scope=all&q=1234")).toContain("T-1234");
    // 5678 is part of a field number, found through its sample, and no observation has that number.
    expect(await samplesFor(app, "5678")).toEqual(["B-1"]);
    // A number that is one observation's and part of a field number finds both.
    await conn.run(`UPDATE specimen SET field_number = 'F12345678' WHERE field_number = 'X5678'`);
    expect(await samplesFor(app, "12345678")).toEqual(["A-1", "B-1"]);
  });

  it("finds a sample by an observation the old Beeline's records named, as well as the one it cites now", async () => {
    const { app } = await withObservations();
    expect(await samplesFor(app, "22222222")).toEqual(["B-1"]);
    expect(await samplesFor(app, "87654321")).toEqual(["B-1"]);
    expect(await samplesFor(app, `${www}87654321`)).toEqual(["B-1"]);
  });

  it("finds each specimen of the sample on the specimens listing", async () => {
    const { app } = await withObservations();
    expect(await specimensFor(app, `${www}12345678`)).toEqual(["OBA00001", "OBA00002"]);
    expect(await specimensFor(app, "12345678")).toEqual(["OBA00001", "OBA00002"]);
    expect(await specimensFor(app, "87654321")).toEqual(["WABA0001"]);
    expect(await specimensFor(app, "1234")).toEqual([]);
  });

  it("does not read an address that is not an observation's as one", async () => {
    const { app } = await withObservations();
    for (const typed of [
      "https://www.example.org/observations/12345678",
      "https://inaturalist.org.evil.example/observations/12345678",
      `${www}12345678abc`,
      `${www}9b2c1a52-5d0f-4a0e-9c1b-0a0b0c0d0e0f`,
      `${www}1234567890123456789`,
      "https://www.inaturalist.org/taxa/12345678",
    ]) {
      expect(await samplesFor(app, typed), typed).toEqual([]);
      expect(await specimensFor(app, typed), typed).toEqual([]);
    }
  });

  it("finds nothing, without an error, for the longest number a search reads that no sample cites", async () => {
    const { app } = await withObservations();
    expect(await samplesFor(app, "999999999999999")).toEqual([]);
    expect(await specimensFor(app, `${www}999999999999999`)).toEqual([]);
  });

  it("finds nothing for an observation no sample cites", async () => {
    const { app } = await withObservations();
    expect(await samplesFor(app, `${www}99999999`)).toEqual([]);
    expect(await get(app, `/samples?scope=all&q=${encodeURIComponent(`${www}99999999`)}`)).toContain("No samples match");
  });

  it("shows a volunteer who pastes someone else's observation what their scope lists, and no more", async () => {
    const { app } = await withObservations("alice");
    const bobsAlone = `${www}33333333`;
    // B-2 is Bob's alone: it is outside Alice's own records, so the default listing has no row for it, as for its sample number.
    expect(await samplesFor(app, bobsAlone, "mine")).toEqual([]);
    expect(await specimensFor(app, bobsAlone, "mine")).toEqual([]);
    expect(await samplesFor(app, "B-2", "mine")).toEqual([]);
    // Under "everyone", which every volunteer may choose, it is there, exactly as it is by sample number.
    expect(await samplesFor(app, bobsAlone)).toEqual(["B-2"]);
    expect(await samplesFor(app, "B-2")).toEqual(["B-2"]);
    // A sample she shares with Bob is hers, and so found under her own records.
    expect(await samplesFor(app, `${www}22222222`, "mine")).toEqual(["B-1"]);
    // Narrowing by another program's scope stays narrowing: B-1 is in the Washington atlas, not Oregon's.
    expect(await samplesFor(app, `${www}22222222`, "OBA")).toEqual([]);
  });

  it("does not let the search find a sample by an observation of a location the reader may not see", async () => {
    const { app, conn } = await withObservations("alice");
    // B-2 is Bob's alone, with an obscured observation: Alice finds the row but its place stays withheld, as without the search.
    await conn.run(`UPDATE sample SET geoprivacy = 'obscured' WHERE sample_number = 'B-2'`);
    const body = await get(app, `/samples?scope=all&q=${encodeURIComponent(`${www}33333333`)}`);
    expect(body).toContain("B-2");
    expect(body).not.toContain("Anacortes");
  });
});

describe("a taxon and 'not named' together on /samples (beeline-75b5)", () => {
  // Three samples: S-BOTH has one specimen named Bombus and one still waiting for a name; S-NAMED has one specimen
  // named Bombus and nothing waiting; S-WAITING has one specimen waiting and none named. The taxon filter finds a
  // sample by any one specimen named under the taxon; "not named" finds a sample with any specimen waiting. Together
  // they find the samples with both, so only S-BOTH.
  async function fixture() {
    const { instance, conn } = await createMemoryDb();
    const who = await person(conn, "Alice Adams");
    const db = createKysely(instance);
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus')`);
    await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Osmia')`);
    const specimen = async (sampleId: number, n: number, name: string | null) => {
      const [[sp]] = (await (
        await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sampleId}, ${n}, 'F-${sampleId}-${n}') RETURNING entity_id`)
      ).getRows()) as [[number]];
      if (name !== null) {
        await conn.run(
          `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name)
           SELECT ${sp}, entity_id, false, 'legacy_import', 'Volunteer' FROM animal WHERE scientific_name = '${name}'`,
        );
      }
    };
    const sample = (number: string) =>
      insertCleanSample(conn, { collector_id: String(who), sample_number: `'${number}'`, specimen_count: "2", date_start: "DATE '2026-07-14'", date_end: "DATE '2026-07-14'" });
    const both = await sample("S-BOTH");
    await specimen(both, 1, "Bombus");
    await specimen(both, 2, null);
    const named = await sample("S-NAMED");
    await specimen(named, 1, "Bombus");
    await specimen(named, 2, "Bombus");
    const waiting = await sample("S-WAITING");
    await specimen(waiting, 1, null);
    await specimen(waiting, 2, null);
    const otherTaxon = await sample("S-OSMIA");
    await specimen(otherTaxon, 1, "Osmia");
    await specimen(otherTaxon, 2, null);
    return { db, who, both, named };
  }
  const reader = (who: number) => ({ staff: true, personIds: [who] });

  it("lists, counts and pages the samples that have both", async () => {
    const { db, who, both } = await fixture();
    const query: ListingQuery = { ...EMPTY_QUERY, scope: "all", taxon: "Bombus", det: "undetermined" };
    const page = await listSamples(db, query, who, reader(who), { limit: 50, offset: 0 });
    expect(page.rows.map((r) => r.sample_id)).toEqual([both]);
    expect(page.total).toBe(1);
    const count = await (await samplesCountQuery(db, query, who, reader(who), { limit: 50, offset: 0 })).executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(1);
  });

  it("answers every naming state beside a taxon", async () => {
    const { db, who, both, named } = await fixture();
    const expected = { determined: [named], undetermined: [both], coarse: [], genus: [both, named], species: [], from_genus: [both, named] } as const;
    for (const [det, ids] of Object.entries(expected)) {
      const query: ListingQuery = { ...EMPTY_QUERY, scope: "all", taxon: "Bombus", det: det as ListingQuery["det"] };
      const page = await listSamples(db, query, who, reader(who), { limit: 50, offset: 0 });
      expect(page.rows.map((r) => r.sample_id).sort(), det).toEqual([...ids].sort());
    }
  });
});

describe("the Labels filter as a segmented field (beeline-wpqm.3)", () => {
  /** The Labels fieldset in the page: its legend and the radios it holds. */
  const fieldset = (body: string) => /<fieldset class="field segmented-field"><legend>Labels<\/legend>(.*?)<\/fieldset>/s.exec(body)?.[1] ?? "";
  const radios = (html: string) => [...html.matchAll(/<input type="radio" name="labels" value="([a-z]+)"( checked="")?\/>/g)].map((m) => [m[1], m[2] !== undefined]);

  for (const page of ["/samples", "/specimens"]) {
    it(`sends the values the select sent, with Any chosen when there is no value, on ${page}`, async () => {
      const { app } = await listingApp();
      const body = await get(app, `${page}?scope=all`);
      expect(body).toContain("<legend>Labels</legend>");
      expect(radios(fieldset(body))).toEqual([["any", true], ["waiting", false], ["printed", false]]);
      // No <select> is left for it.
      expect(body).not.toContain('<select id="labels"');
    });

    // The fixture's specimens are all on paper, so waiting finds none there and the page shows its empty state, with no menu.
    for (const value of page === "/samples" ? ["waiting", "printed"] : ["printed"]) {
      it(`shows ${value} checked when the address says so, on ${page}`, async () => {
        const { app } = await listingApp();
        const body = await get(app, `${page}?scope=all&labels=${value}`);
        expect(radios(fieldset(body))).toEqual(
          ["any", "waiting", "printed"].map((v) => [v, v === value]),
        );
      });
    }
  }
});
