import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { createKysely } from "../src/db.js";
import { ALL, EMPTY_QUERY, type Page } from "../src/app/listings.js";
import { SampleListing, SpecimenListing } from "../src/app/views/listings.js";
import { MAX_SAMPLES_ROWS, MAX_SPECIMENS_ROWS } from "../src/app/upload-plan.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths, CURRENT_SEASON } from "./helpers.js";

/**
 * Everything between a listing's heading and its table (beeline-wpqm.4, beeline-f2q4): the line under the heading with
 * the filters in force run on from it, the search box on a line of its own, and one row above the table holding the
 * actions on a selection of rows and the download and upload buttons, with the listing's count in the download button.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const s = en.listings.specimens;
const m = en.listings.samples;
const d = en.listings.csv;

/** Staff and a volunteer who belongs to the Oregon Bee Atlas, three specimens of the volunteer's samples. */
async function setup(signedInAs: "staff" | "volunteer") {
  const { instance, conn } = await createMemoryDb();
  const person = async (given: string, family: string) =>
    ((await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${given} ${family}', '${given}', '${family}') RETURNING entity_id`)) as [[number]])[0][0];
  const staff = await person("Sam", "Staffer");
  const volunteer = await person("Vera", "Volunteer");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  const atlas = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;
  await conn.run(`INSERT INTO person_membership (person_id, program_id) VALUES (${volunteer}, ${atlas("OBA")})`);
  const sample = await insertCleanSample(conn, {
    collector_id: String(volunteer),
    atlas_id: atlas("OBA"),
    sample_number: "'V-1'",
    specimen_count: "3",
    locality: "'Corvallis'",
  });
  await conn.run(
    `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '26091219'), (${sample}, 2, '26091220'), (${sample}, 3, '26091221')`,
  );
  const people = { staff, volunteer };
  const app = createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: people[signedInAs], login: signedInAs, iconUrl: null }),
  });
  const get = async (path: string) => {
    const res = await app.request(path);
    expect(res.status, path).toBe(200);
    return res.text();
  };
  return { get, conn };
}

/** The line under the heading: the heading block's paragraph. */
const lede = (html: string) => /<div class="page-header"><h1>[^<]*<\/h1>(?:<p class="intro">.*?<\/p>)?<p>(.*?)<\/p><\/div>/s.exec(html)?.[1] ?? "";
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const groups = (html: string) => html.match(/role="group" aria-label="Filters in force"/g) ?? [];
const bar = (html: string) => /<div class="table-bar">(.*?)<table|<div class="table-bar">(.*)/s.exec(html)?.[0] ?? "";

describe("the line under the heading", () => {
  it("says every record where nothing narrows the list, as it did", async () => {
    const { get } = await setup("staff");
    const page = await get("/specimens?scope=all");
    expect(text(lede(page))).toBe(s.ledeAll);
    expect(groups(page)).toHaveLength(0);
    expect(page).not.toContain(en.listings.filters.clear);
    expect(text(lede(await get("/samples?scope=all")))).toBe(m.ledeAll);
  });

  it("drops 'Every' and runs on into the pill and Clear all for a filter, search and the collection year", async () => {
    const { get } = await setup("staff");
    const filtered = await get("/specimens?scope=all&place=Corvallis");
    expect(text(lede(filtered))).toBe(`${s.narrowedAll} Place containing: Corvallis × ${en.listings.filters.clear}`);
    expect(filtered).not.toContain("Every specimen");
    // The pills are in the line and nowhere else.
    expect(groups(filtered)).toHaveLength(1);
    expect(lede(filtered)).toContain(`role="group" aria-label="Filters in force"`);
    expect(filtered.match(/Place containing: Corvallis/g)).toHaveLength(1);

    const several = await get(`/samples?scope=all&q=Vera&year=${CURRENT_SEASON}&place=Corvallis`);
    expect(text(lede(several))).toContain(`${m.narrowedAll} `);
    for (const pill of [`${en.listings.filters.search}: Vera`, `${en.listings.filters.year}: ${CURRENT_SEASON}`, "Place containing: Corvallis"]) {
      expect(lede(several)).toContain(pill);
    }
    expect(groups(several)).toHaveLength(1);
    expect(lede(several)).toContain(`>${en.listings.filters.clear}</a>`);
  });

  it("names the atlas of a volunteer's own toggle, and 'your samples' under My records", async () => {
    const { get } = await setup("volunteer");
    expect(text(lede(await get("/specimens?scope=OBA&place=Corvallis")))).toContain(s.narrowedAtlas("Oregon Bee Atlas"));
    expect(text(lede(await get("/samples?place=Corvallis")))).toContain(m.narrowedMine);
  });

  it("does not name a program chosen from a column menu, which is the scope and is one of the pills", async () => {
    const { get } = await setup("staff");
    const alone = await get("/specimens?scope=WaBA");
    expect(text(lede(alone))).toBe(`${s.narrowedProgram} ${en.listings.scope.program}: Washington Bee Atlas ×`);
    // Clear all clears filters, not the scope, so it is not offered for the program alone.
    expect(lede(alone)).not.toContain(en.listings.filters.clear);
    expect(alone).not.toContain("Every specimen");

    const withFilter = await get("/specimens?scope=WaBA&place=Corvallis");
    expect(text(lede(withFilter))).toBe(
      `${s.narrowedProgram} ${en.listings.scope.program}: Washington Bee Atlas × Place containing: Corvallis × ${en.listings.filters.clear}`,
    );
    // It clears the filter and leaves the program.
    const clear = /href="([^"]*)">Clear all</.exec(lede(withFilter))?.[1] ?? "";
    expect(clear).toContain("scope=WaBA");
    expect(clear).not.toContain("place=");
    expect(text(lede(await get("/samples?scope=WaBA")))).toBe(`${m.narrowedProgram} ${en.listings.scope.program}: Washington Bee Atlas ×`);
  });

  it("shows the link to Identify specimens under My records only while nothing narrows the list", async () => {
    const { get } = await setup("volunteer");
    const plain = lede(await get("/specimens"));
    expect(text(plain)).toBe(`${s.ledeMine} ${s.identify}`);
    expect(plain).toContain(`<a href="/determinations">${s.identify}</a>`);
    const narrowed = lede(await get("/specimens?place=Corvallis"));
    expect(narrowed).not.toContain("/determinations");
    expect(narrowed).not.toContain(s.identify);
  });
});

describe("the search box", () => {
  it("has a line of its own, above the scope toggle and the year menu", async () => {
    const { get } = await setup("staff");
    for (const path of ["/specimens?scope=all", "/samples?scope=all"]) {
      const page = await get(path);
      const line = /<div class="search-line">(.*?)<\/div>/s.exec(page)?.[1] ?? "";
      expect(line, path).toContain(`<form class="search" role="search"`);
      expect(page.indexOf("search-line"), path).toBeLessThan(page.indexOf(`<div class="listing-toolbar">`));
      expect((/<div class="listing-toolbar">(.*?)<\/div>/s.exec(page)?.[1] ?? ""), path).not.toContain(`role="search"`);
    }
  });
});

describe("the row above the table", () => {
  it("holds the count in the download button, Upload beside it, and no separate count line", async () => {
    const { get } = await setup("staff");
    const page = await get("/specimens?scope=all");
    const row = bar(page);
    expect(row).toContain(`<summary class="button tonal">`);
    expect(text(row)).toContain(s.downloadCount(3));
    expect(page).not.toContain("results-count");
    expect(page).not.toContain("results-header");
    // Reachable as text in reading order, not only through the button.
    expect(row).toContain(`<p class="visually-hidden">${s.count(3)}</p>`);
    expect(row).toContain(`href="/specimens/upload"`);
    expect(row).toContain(` ${d.upload}</a>`);
    expect(row).toContain(`aria-label="${en.uploads.linkFromSpecimens}"`);
    // Ahead of the table, which comes after it.
    expect(page.indexOf("table-bar")).toBeLessThan(page.indexOf("<table"));
    // Staff's bulk action is at its left.
    expect(row.indexOf(en.listings.specimens.bulk.start)).toBeGreaterThan(0);
    expect(row.indexOf(en.listings.specimens.bulk.start)).toBeLessThan(row.indexOf("download-menu"));
  });

  it("shows an empty result's count as plain text where the download button would be", async () => {
    const { get } = await setup("staff");
    const page = await get("/specimens?scope=all&place=Nowhere");
    const row = bar(page);
    expect(row).toContain(`<p class="table-count">${s.count(0)}</p>`);
    expect(row).not.toContain("download-menu");
    expect(row).not.toContain("visually-hidden");
    expect(row).toContain(`href="/specimens/upload"`);
  });

  it("while marking shows the mode's note and the count as plain text, and no buttons", async () => {
    const { get } = await setup("staff");
    const marking = bar(await get("/specimens?scope=all&act=reprint"));
    expect(marking).toContain(s.bulk.modeHeading);
    expect(marking).toContain(s.bulk.leave);
    expect(marking).toContain(`<p class="table-count">${s.count(3)}</p>`);
    expect(marking).not.toContain("download-menu");
    expect(marking).not.toContain(`href="/specimens/upload"`);
    expect(marking).not.toContain(s.bulk.start);
  });

  it("opens a panel with its row and a hint under it, in the staff's words and the volunteer's", async () => {
    const staff = await (await setup("staff")).get("/specimens?scope=all");
    const panel = /<details class="menu download-menu">(.*?)<\/details>/s.exec(staff)?.[1] ?? "";
    expect(panel).toContain(`<span class="row-icon">`);
    expect(panel).toContain(`</span>${d.edit}</a><p class="quiet">${d.editNote}</p>`);
    expect(panel).toContain(`href="/specimens.xlsx?`);
    expect(panel).not.toContain(d.editNoteVolunteer);
    expect(staff).not.toContain(".csv");

    const volunteer = await (await setup("volunteer")).get("/specimens?scope=OBA");
    expect(volunteer).toContain(`<p class="quiet">${d.editNoteVolunteer}</p>`);
    expect(volunteer).not.toContain(d.editNote);
    // The volunteer has no bulk action, and has Upload.
    expect(volunteer).not.toContain(s.bulk.start);
    expect(bar(volunteer)).toContain(`href="/specimens/upload"`);
  });

  it("says in the panel when the filters select more rows than an upload reads, and not otherwise", () => {
    const page = (total: number): Page<never> => ({ rows: [], total, collectors: new Map(), determinations: new Map() });
    const props = { m: en, query: { ...EMPTY_QUERY, scope: ALL }, years: [], currentYear: 2026, atlases: [], programs: [], admin: true, homeAtlas: null };
    const html = (total: number, admin: boolean) =>
      String(SpecimenListing({ ...props, admin, page: page(total) } as never));
    expect(html(MAX_SPECIMENS_ROWS, true)).not.toContain(d.editSpecimensCut(MAX_SPECIMENS_ROWS, MAX_SPECIMENS_ROWS).slice(0, 40));
    expect(html(MAX_SPECIMENS_ROWS, true)).not.toContain("an upload reads at most");
    for (const admin of [true, false]) {
      expect(html(MAX_SPECIMENS_ROWS + 1, admin)).toContain(inPage(d.editSpecimensCut(MAX_SPECIMENS_ROWS + 1, MAX_SPECIMENS_ROWS)));
    }
    const samples = (total: number) => String(SampleListing({ ...props, page: page(total) } as never));
    expect(samples(MAX_SAMPLES_ROWS + 1)).toContain(inPage(d.editSamplesCut(MAX_SAMPLES_ROWS + 1, MAX_SAMPLES_ROWS)));
    // A samples listing that a specimens upload would cut short is whole for the samples file.
    expect(samples(MAX_SPECIMENS_ROWS + 1)).not.toContain("holds only the first");
    expect(samples(MAX_SAMPLES_ROWS)).not.toContain("holds only the first");
  });
});

/** Catalog text as the page's markup spells it: an apostrophe is found by its escaped form. */
const inPage = (words: string) => words.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

describe("the samples listing keeps every download, upload and note it had", () => {
  it("offers staff the CSV and the Excel file in one panel, with their notes, and Upload", async () => {
    const { get } = await setup("staff");
    const page = await get("/samples?scope=all");
    const row = bar(page);
    expect(text(row)).toContain(m.downloadCount(1));
    const panel = /<details class="menu download-menu">(.*?)<\/details>/s.exec(page)?.[1] ?? "";
    expect(panel).toContain(`href="/samples.csv?`);
    expect(panel).toContain(`</span>${d.download}</a><p class="quiet">${inPage(d.note)}</p>`);
    expect(panel).toContain(`href="/samples.xlsx?`);
    expect(panel).toContain(`</span>${d.editSamples}</a><p class="quiet">${inPage(d.editSamplesNote)}</p>`);
    expect(row).toContain(`href="/samples/upload"`);
    expect(d.editSamplesNote).toContain("100,000");
    expect(d.editSamplesNote).not.toContain("beside this button");
  });

  it("offers a volunteer the CSV alone, and no Upload", async () => {
    const { get } = await setup("volunteer");
    const page = await get("/samples");
    const row = bar(page);
    expect(row).toContain(`href="/samples.csv"`);
    expect(row).not.toContain(".xlsx");
    expect(row).not.toContain(`href="/samples/upload"`);
    expect(row).toContain(m.downloadCount(1));
  });
});
