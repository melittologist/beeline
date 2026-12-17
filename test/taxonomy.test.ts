import { beforeEach, describe, expect, it } from "vitest";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { loadEcdysisTaxonomy } from "../src/load-ecdysis-taxonomy.js";
import { applyTaxonCuration, type TaxonCurationRow } from "../src/taxon-curation.js";
import { discoverLifeHref, ecdysisTaxonHref, parseTaxonomyQuery, taxonHref, taxonomyHref } from "../src/app/taxonomy.js";
import { parseCsv } from "../src/corrections.js";
import { CURRENT_SEASON, createMemoryDb, insertCleanSample, scratchPaths, setMethodText } from "./helpers.js";

/**
 * The taxonomy pages (beeline-45v.5).
 *
 * The tree is a slice of the dev store's — the real chain down from Animalia,
 * and a name for each standing animal_ecdysis distinguishes — and the
 * thesaurus rows are the real ones in test/fixtures/ecdysis-taxonomy/ (fetched
 * 2026-10-24). Andrenidae is absent only because that fixture is small;
 * Lasioglossum aspilurum is absent from Ecdysis itself. The point is the
 * answer the page gives, not the fact about Ecdysis.
 *
 * Sandbox rather than development, because development makes everyone an
 * admin and this page is for people who are not.
 */

const ECDYSIS_TAXONOMY = new URL("./fixtures/ecdysis-taxonomy/", import.meta.url).pathname;

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

let instance: DuckDBInstance;
let conn: DuckDBConnection;
const ids = new Map<string, number>();

async function node(rank: string, name: string, parent?: string): Promise<void> {
  const parentId = parent === undefined ? "NULL" : String(ids.get(parent));
  const result = await conn.run(
    `INSERT INTO animal (parent_id, rank, scientific_name) VALUES (${parentId}, '${rank}', '${name}') RETURNING entity_id`,
  );
  const [[id]] = (await result.getRows()) as [[number]];
  ids.set(name, id);
}

async function determine(specimen: number, name: string, recordedAt: string, expert = false): Promise<void> {
  await conn.run(`INSERT INTO determination (specimen_id, animal_id, is_expert, channel, recorded_at)
                  VALUES (${specimen}, ${ids.get(name)}, ${expert}, 'legacy_import', TIMESTAMPTZ '${recordedAt}')`);
}

beforeEach(async () => {
  ({ instance, conn } = await createMemoryDb());
  ids.clear();
  await node("kingdom", "Animalia");
  await node("phylum", "Arthropoda", "Animalia");
  await node("class", "Insecta", "Arthropoda");
  await node("order", "Hymenoptera", "Insecta");
  await node("family", "Halictidae", "Hymenoptera");
  await node("family", "Apidae", "Hymenoptera");
  await node("family", "Andrenidae", "Hymenoptera");
  await node("family", "Eurytomidae", "Hymenoptera");
  await node("genus", "Lasioglossum", "Halictidae");
  await node("subgenus", "Lasioglossum (Dialictus)", "Lasioglossum");
  await node("species", "Lasioglossum tenax", "Lasioglossum");
  await node("species", "Lasioglossum zonulum", "Lasioglossum");
  await node("species", "Lasioglossum aspilurum", "Lasioglossum");
  await node("genus", "Bombus", "Apidae");
  await node("species", "Bombus vosnesenskii", "Bombus");
  await node("genus", "Brachymelecta", "Apidae");
  await node("species", "Brachymelecta californica", "Brachymelecta");
  await node("genus", "Xeromelecta", "Apidae");
  await node("species", "Xeromelecta californica", "Xeromelecta");
  await node("genus", "Rileya", "Eurytomidae");

  await conn.run(`INSERT INTO person (entity_id, display_name) VALUES (1, 'Ada Collector')`);
  const sample = await insertCleanSample(conn);
  const specimens = (await (
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${sample}, 1), (${sample}, 2), (${sample}, 3)
                    RETURNING entity_id`)
  ).getRows()) as [number][];
  const [one, two, three] = specimens.map(([id]) => id);
  // A volunteer said tenax; an expert later said zonulum, and the expert's is
  // the determination of record — so tenax counts nothing.
  await determine(one!, "Lasioglossum tenax", "2024-07-01 12:00:00+00");
  await determine(one!, "Lasioglossum zonulum", "2025-01-10 12:00:00+00", true);
  await determine(two!, "Lasioglossum", "2024-07-01 12:00:00+00");
  await determine(three!, "Bombus vosnesenskii", "2024-07-01 12:00:00+00");
});

async function taxonomyApp({ thesaurus = true, admin = false } = {}) {
  if (thesaurus) await loadEcdysisTaxonomy(conn, ECDYSIS_TAXONOMY);
  if (admin) await conn.run(`INSERT INTO person_admin (person_id) VALUES (1)`);
  return createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: 1, login: "adacollects", iconUrl: null }),
  });
}

const page = async (app: Awaited<ReturnType<typeof taxonomyApp>>, path: string) => {
  const res = await app.request(path);
  expect(res.status, path).toBe(200);
  return res.text();
};

/** The table row linking to this name. */
const rowFor = (body: string, rank: string, name: string) =>
  body.split("<tr>").find((row) => row.includes(`href="${taxonHref({ rank, scientific_name: name })}"`)) ?? "";

const between = (body: string, start: string, end: string) => {
  const from = body.indexOf(start);
  return from < 0 ? "" : body.slice(from, body.indexOf(end, from));
};

const html = (url: string) => url.replaceAll("&", "&amp;");

describe("the taxonomy pages", () => {
  it("anyone signed in reads them, and finds them in the menu beside the brand with the glossary", async () => {
    const app = await taxonomyApp();
    const body = await page(app, "/nomenclature");
    const menu = between(body, 'class="menu nav-menu"', "</details>");
    const account = between(body, 'class="menu account-menu"', "</details>");
    const header = between(body, 'class="nav-inline"', "</nav>");
    expect(menu).toContain(`href="/nomenclature"`);
    expect(menu).toContain(`href="/glossary"`);
    // Grouped by purpose, shown by access: the staff tools are not offered.
    for (const staff of ["/people", "/beeline-admin", "/jobs", "/design"]) expect(menu).not.toContain(`href="${staff}"`);
    // The account menu is about the person signed in, not a place to find pages.
    for (const path of ["/glossary", "/nomenclature"]) expect(account).not.toContain(`href="${path}"`);
    // The header keeps the records people work through, and only those; the
    // menu carries them too, for a phone, where the header nav is hidden.
    expect(header).toContain(`href="/samples"`);
    expect(header).toContain(`href="/specimens"`);
    expect(header).not.toContain(`href="/glossary"`);
    expect(header).not.toContain(`href="/nomenclature"`);
    expect(menu).toContain(`href="/samples"`);
  });

  it("offers an admin the staff tools in the same menu, and keeps them out of the account menu", async () => {
    const app = await taxonomyApp({ admin: true });
    const body = await page(app, "/nomenclature");
    const menu = between(body, 'class="menu nav-menu"', "</details>");
    const account = between(body, 'class="menu account-menu"', "</details>");
    for (const path of ["/glossary", "/nomenclature", "/people", "/beeline-admin", "/print-runs"]) {
      expect(menu).toContain(`href="${path}"`);
      expect(account).not.toContain(`href="${path}"`);
    }
    // Jobs and Design are reached through the admin page, and Registrations
    // and Unknown collectors through People's tabs (beeline-dha8).
    for (const path of ["/jobs", "/design", "/registrations", "/unclaimed"]) expect(menu).not.toContain(`href="${path}"`);
    // "How Beeline works" is in the header bar, first (gh-262), so it is
    // not among the menu's reference pages; a narrow screen brings the bar's
    // links into the menu, where it heads them.
    const bar = between(body, 'class="nav-inline"', "</nav>");
    expect(bar.match(/href="([^"]+)"/)?.[1]).toBe("/how-it-works");
    const records = between(menu, 'class="menu-section nav-records"', "</nav>");
    expect(records.match(/href="([^"]+)"/)?.[1]).toBe("/how-it-works");
    // Identifying is in the bar too, beside Specimens, and so not repeated
    // among the reference pages.
    expect(bar).toContain(`href="/determinations"`);
    // The rest alphabetical, by the labels a person reads.
    const group = between(menu, `aria-label="${en.layout.more}"`, "</nav>");
    expect([...group.matchAll(/href="([^"]+)"/g)].map((match) => match[1])).toEqual([
      "/beeline-admin",
      "/areas",
      "/calendar",
      "/exports",
      "/glossary",
      "/nomenclature",
      "/people",
      "/print-runs",
      "/programs",
      "/specimens/upload",
    ]);
  });

  it("sends the old /taxonomy addresses to Nomenclature's, query and all (beeline-j5x1)", async () => {
    const app = await taxonomyApp();
    for (const [from, to] of [
      ["/taxonomy", "/nomenclature"],
      ["/taxonomy?q=Lasioglossum&page=2", "/nomenclature?q=Lasioglossum&page=2"],
      ["/taxonomy.csv", "/nomenclature.csv"],
      ["/taxonomy/subgenus/Lasioglossum%20(Dialictus)", "/nomenclature/subgenus/Lasioglossum%20(Dialictus)"],
    ]) {
      const res = await app.request(from!);
      expect(res.status, from).toBe(301);
      expect(res.headers.get("location"), from).toBe(to);
    }
  });

  it("starts browsing where the tree first branches, counting specimens by determination of record", async () => {
    const app = await taxonomyApp();
    const body = await page(app, "/nomenclature");
    // Animalia, Arthropoda, Insecta and Hymenoptera each hold one thing; the
    // families below Hymenoptera are the first real choice.
    for (const [rank, name] of [["kingdom", "Animalia"], ["class", "Insecta"], ["order", "Hymenoptera"]] as const) {
      expect(between(body, 'class="breadcrumbs"', "</nav>")).toContain(`href="${taxonHref({ rank, scientific_name: name })}"`);
    }
    expect(rowFor(body, "family", "Halictidae")).toContain(">2</a></td>");
    expect(rowFor(body, "family", "Apidae")).toContain(">1</a></td>");
    // Accepted in Ecdysis is quiet — no chip — but quiet is not blank: the
    // cell draws a dash that says what it means, since an empty one could as
    // well have failed to load (Nora, 2026-09-17). Absent says so outright.
    expect(rowFor(body, "family", "Halictidae")).not.toContain(`class="chip`);
    expect(rowFor(body, "family", "Halictidae")).toContain(`<span class="visually-hidden">${en.taxonomy.standingOptions.accepted}</span>`);
    expect(body).not.toMatch(/<td><\/td>/);
    expect(rowFor(body, "family", "Andrenidae")).toContain(en.taxonomy.chip.absent);
    // Xeromelecta and Xeromelecta californica, both filed under Brachymelecta's names.
    expect(body).toContain(en.taxonomy.summary.synonym(2));
  });

  it("links staff from a count to every record it counts, whatever scope they last browsed", async () => {
    const app = await taxonomyApp({ admin: true });
    const all = (name: string) => html(`/specimens?taxon=${encodeURIComponent(name).replaceAll("%20", "+")}&scope=all`);
    // A remembered "my records" must not decide where a count of everyone's lands.
    const index = await (await app.request("/nomenclature", { headers: { cookie: "beeline_scope=mine" } })).text();
    expect(rowFor(index, "family", "Halictidae")).toContain(`<a href="${all("Halictidae")}">2</a>`);
    expect(rowFor(index, "family", "Apidae")).toContain(`<a href="${all("Apidae")}">1</a>`);
    // Nothing to open behind a zero.
    expect(rowFor(index, "family", "Andrenidae")).toContain(`<td class="align-number">0</td>`);

    const genus = await page(app, taxonHref({ rank: "genus", scientific_name: "Lasioglossum" }));
    expect(genus).toContain(`href="${all("Lasioglossum")}"`);
    expect(genus).toContain(en.taxonomy.seeSpecimens);
    expect(rowFor(genus, "species", "Lasioglossum zonulum")).toContain(`<a href="${all("Lasioglossum zonulum")}">1</a>`);

    // And the listing it opens shows them all, though the cookie said mine.
    const listing = await app.request("/specimens?taxon=Lasioglossum&scope=all", { headers: { cookie: "beeline_scope=mine" } });
    expect(listing.status).toBe(200);
  });

  it("links a volunteer's counts to every record counted, since they can see them all", async () => {
    const app = await taxonomyApp();
    const index = await page(app, "/nomenclature");
    expect(rowFor(index, "family", "Halictidae")).toContain(`href="/specimens?taxon=Halictidae&amp;scope=all"`);
  });

  it("shows a name where it is filed, what is filed below it, and what is determined to it alone", async () => {
    const app = await taxonomyApp();
    const body = await page(app, taxonHref({ rank: "genus", scientific_name: "Lasioglossum" }));
    const trail = between(body, 'class="breadcrumbs"', "</nav>");
    expect(trail).toContain(`href="/nomenclature"`);
    expect(trail).toContain(`href="${taxonHref({ rank: "family", scientific_name: "Halictidae" })}"`);
    expect(body).toContain(en.taxonomy.specimens(2));
    expect(body).toContain(en.taxonomy.determinedHere(1, "genus"));
    expect(body).toContain(`href="/specimens?taxon=Lasioglossum&amp;scope=all"`);
    expect(body).toContain(en.taxonomy.seeSpecimens);
    // The superseded volunteer determination counts for nothing.
    expect(rowFor(body, "species", "Lasioglossum tenax")).toContain(`<td class="align-number">0</td>`);
    expect(rowFor(body, "species", "Lasioglossum zonulum")).toContain(">1</a></td>");
    // A subgenus is bracketed by construction, not by its stored spelling.
    expect(rowFor(body, "subgenus", "Lasioglossum (Dialictus)")).toContain("<i>Lasioglossum</i> (<i>Dialictus</i>)");
  });

  it("says how a name stands in Ecdysis, in full on its own page and briefly in a row", async () => {
    const app = await taxonomyApp();

    const accepted = await page(app, taxonHref({ rank: "species", scientific_name: "Lasioglossum tenax" }));
    expect(accepted).toContain(en.taxonomy.standing.accepted);
    expect(accepted).toContain(html(ecdysisTaxonHref(248008)));

    // Outdated, and the name Ecdysis files it under is in the tree too, so it links there.
    const synonym = await page(app, taxonHref({ rank: "species", scientific_name: "Xeromelecta californica" }));
    expect(synonym).toContain(en.taxonomy.standing.synonym);
    expect(synonym).toContain(`href="${taxonHref({ rank: "species", scientific_name: "Brachymelecta californica" })}"`);
    expect(synonym).toContain(html(ecdysisTaxonHref(1645055)));

    // Two accepted Ecdysis names share the spelling, and the page shows both rather than choosing.
    const homonym = await page(app, taxonHref({ rank: "genus", scientific_name: "Rileya" }));
    expect(homonym).toContain(en.taxonomy.standing.homonym);
    expect(homonym).toContain("Ashmead, 1888");
    expect(homonym).toContain("Brauer and Bergenstamm, 1893");
    expect(homonym).toContain(html(ecdysisTaxonHref(1645743)));
    expect(homonym).toContain(html(ecdysisTaxonHref(95505)));

    const absent = await page(app, taxonHref({ rank: "species", scientific_name: "Lasioglossum aspilurum" }));
    expect(absent).toContain(en.taxonomy.standing.absent("species"));

    const genus = await page(app, taxonHref({ rank: "genus", scientific_name: "Xeromelecta" }));
    expect(rowFor(genus, "species", "Xeromelecta californica")).toContain(en.taxonomy.chip.synonym);
    const lasioglossum = await page(app, taxonHref({ rank: "genus", scientific_name: "Lasioglossum" }));
    expect(rowFor(lasioglossum, "species", "Lasioglossum tenax")).not.toContain(`class="chip`);
  });

  it("says what a taxonomist decided about a name, on its page, in its row, and as a list", async () => {
    const decided = (over: Partial<TaxonCurationRow>): TaxonCurationRow => ({
      kind: "addition", rank: "species", name: "Lasioglossum aspilurum", parent_rank: "", parent_name: "",
      ecdysis_tid: "", ecdysis_accepted_name: "", ecdysis_fetched_on: "2026-10-24", taxonomist: "L. Best", decided_on: "2026-10-09",
      reference: "", reason: "Ecdysis does not have it yet", ...over,
    });
    await loadEcdysisTaxonomy(conn, ECDYSIS_TAXONOMY);
    await applyTaxonCuration(conn, [
      decided({}),
      decided({ kind: "departure", name: "Xeromelecta californica", ecdysis_tid: "1645055", ecdysis_accepted_name: "Brachymelecta californica", reference: "https://doi.org/10.0000/xeromelecta", reason: "kept pending a review of the move" }),
      decided({ kind: "homonym", rank: "genus", name: "Rileya", ecdysis_tid: "1645743", reason: "the chalcid wasp" }),
    ]);
    const app = await taxonomyApp({ thesaurus: false });

    // The departure: the decision in words, who and when, the reason, the paper, and Ecdysis's view kept beneath.
    const departure = await page(app, taxonHref({ rank: "species", scientific_name: "Xeromelecta californica" }));
    expect(departure).toContain(en.taxonomy.decision.departure);
    // Local midnights, as a DATE column arrives; a UTC midnight would read as the day before west of Greenwich.
    expect(departure).toContain(en.taxonomy.decision.by("L. Best", new Date(2026, 9, 9), new Date(2026, 9, 24)).replaceAll("'", "&#39;"));
    expect(departure).toContain("kept pending a review of the move");
    expect(departure).toContain('href="https://doi.org/10.0000/xeromelecta"');

    expect(departure).toContain(en.taxonomy.standing.synonym);
    expect(departure).not.toContain(en.taxonomy.decision.moved);

    // The resolved homonym now reads as accepted, and names the author chosen.
    const homonym = await page(app, taxonHref({ rank: "genus", scientific_name: "Rileya" }));
    expect(homonym).toContain(en.taxonomy.standing.accepted);
    expect(homonym).toContain(en.taxonomy.decision.homonym("Ashmead, 1888").replaceAll("'", "&#39;"));
    expect(homonym).toContain(html(ecdysisTaxonHref(1645743)));

    // In a row, the chip speaks in the decision's words rather than as a warning.
    const genus = await page(app, taxonHref({ rank: "genus", scientific_name: "Xeromelecta" }));
    expect(rowFor(genus, "species", "Xeromelecta californica")).toContain(en.taxonomy.chip.decided.departure);
    expect(rowFor(genus, "species", "Xeromelecta californica")).not.toContain(en.taxonomy.chip.synonym);
    expect(rowFor(genus, "species", "Xeromelecta californica")).toContain(en.taxonomy.nowCalled);

    // The index counts them and lists them; nothing has moved yet.
    const index = await page(app, "/nomenclature");
    expect(index).toContain(en.taxonomy.summary.decided(3));
    expect(index).toContain(en.taxonomy.summary.moved(0));
    const list = await page(app, "/nomenclature?decided=decided");
    expect(list).toContain(en.taxonomy.found(3));
    expect(await page(app, "/nomenclature?decided=moved")).toContain(en.taxonomy.found(0));

    // A later fetch accepts Xeromelecta californica again: the page says so where the decision is, and the worklist has it.
    await conn.run("UPDATE ecdysis_taxon SET status = 'accepted', accepted_tid = tid WHERE tid = 1645055");
    const moved = await page(app, taxonHref({ rank: "species", scientific_name: "Xeromelecta californica" }));
    expect(moved).toContain(en.taxonomy.decision.moved);
    expect(moved).toContain("the departure can be retired");
    expect(await page(app, "/nomenclature?decided=moved")).toContain(en.taxonomy.found(1));

    // Restated wholesale, so this comes last. A bare DOI links through doi.org; anything that is not http(s) or a DOI is text, not a link.
    await applyTaxonCuration(conn, [
      decided({ reference: "10.11646/zootaxa.3073.1.1" }),
      decided({ kind: "homonym", rank: "genus", name: "Rileya", ecdysis_tid: "1645743", reference: "javascript:alert(1)", reason: "the chalcid wasp" }),
    ]);
    expect(await page(app, taxonHref({ rank: "species", scientific_name: "Lasioglossum aspilurum" }))).toContain(
      'href="https://doi.org/10.11646/zootaxa.3073.1.1"',
    );
    const unsafe = await page(app, taxonHref({ rank: "genus", scientific_name: "Rileya" }));
    expect(unsafe).toContain("javascript:alert(1)");
    expect(unsafe).not.toContain('href="javascript:');
  });

  it("says the thesaurus is not loaded rather than calling every name absent", async () => {
    const app = await taxonomyApp({ thesaurus: false });
    const body = await page(app, "/nomenclature");
    expect(body).toContain(en.taxonomy.notLoaded.replaceAll("'", "&#39;"));
    expect(body).not.toContain(en.taxonomy.chip.absent);
    expect(body).not.toContain(`name="standing"`);
    const genus = await page(app, taxonHref({ rank: "genus", scientific_name: "Lasioglossum" }));
    expect(genus).toContain(en.taxonomy.notLoaded.replaceAll("'", "&#39;"));
  });

  it("turns the index into a list when a name or a standing is asked for", async () => {
    const app = await taxonomyApp();

    const outdated = await page(app, "/nomenclature?standing=synonym");
    expect(outdated).toContain(en.taxonomy.found(2));
    expect(rowFor(outdated, "species", "Xeromelecta californica")).toContain(
      `href="${taxonHref({ rank: "genus", scientific_name: "Xeromelecta" })}"`,
    );
    expect(outdated).not.toContain(`href="${taxonHref({ rank: "species", scientific_name: "Lasioglossum tenax" })}"`);

    const named = await page(app, "/nomenclature?q=TENAX");
    expect(named).toContain(en.taxonomy.found(1));
    expect(named).toContain(`href="${taxonHref({ rank: "species", scientific_name: "Lasioglossum tenax" })}"`);

    // A name is never read as a pattern.
    expect(await page(app, "/nomenclature?q=%25")).toContain(en.taxonomy.found(0));
  });

  it("addresses a name by rank and name, which a rebuild does not redraw", async () => {
    const app = await taxonomyApp();
    expect(taxonHref({ rank: "subgenus", scientific_name: "Lasioglossum (Dialictus)" })).toBe(
      "/nomenclature/subgenus/Lasioglossum%20(Dialictus)",
    );
    await page(app, "/nomenclature/subgenus/Lasioglossum%20(Dialictus)");
    expect((await app.request("/nomenclature/genus/Nomada")).status).toBe(404);
    // The right name at the wrong rank is not that name.
    expect((await app.request("/nomenclature/species/Lasioglossum")).status).toBe(404);
  });

  it("downloads the whole tree as CSV, in the order the pages browse it (beeline-7dve)", async () => {
    // An authorship with a comma in it, as most have, so the row is quoted.
    await conn.run(`UPDATE animal SET authorship = 'Radoszkowski, 1862' WHERE scientific_name = 'Bombus vosnesenskii'`);
    const app = await taxonomyApp();
    expect(await page(app, "/nomenclature")).toContain(`<a href="/nomenclature.csv">${en.taxonomy.csv}</a>`);
    const res = await app.request("/nomenclature.csv");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toMatch(/filename="beeline-taxonomy/);
    const [columns, ...lines] = parseCsv((await res.text()).replace(/^﻿/, "")).filter((r) => !(r.length === 1 && r[0] === ""));
    expect(columns).toEqual([
      "taxonRank", "scientificName", "scientificNameAuthorship", "parentNameUsage",
      "kingdom", "phylum", "class", "order", "family", "subfamily", "tribe", "subtribe", "genus", "subgenus",
      "acceptedNameUsage", "ecdysisTaxonID", "ecdysisStanding",
      "discoverLifeStanding", "discoverLifeAcceptedName", "discoverLifeFiledUnder",
      "specimens", "decision", "decidedBy",
    ]);
    const records = lines.map((line) => Object.fromEntries(line.map((value, i) => [columns![i], value])));
    // Every name, once, each followed by what is filed below it: ranks before
    // names among siblings (the subgenus before the species), names A to Z.
    expect(records.map((r) => r.scientificName)).toEqual([
      "Animalia", "Arthropoda", "Insecta", "Hymenoptera",
      "Andrenidae",
      // Filed by Ecdysis's subfamilies and tribes when the thesaurus loaded (beeline-stoi): a
      // synonym such as Xeromelecta is left where the tree had it.
      "Apidae", "Apinae", "Bombini", "Bombus", "Bombus vosnesenskii",
      "Nomadinae", "Melectini", "Brachymelecta", "Brachymelecta californica", "Xeromelecta", "Xeromelecta californica",
      "Eurytomidae", "Rileya",
      "Halictidae", "Halictinae", "Halictini", "Lasioglossum", "Lasioglossum (Dialictus)", "Lasioglossum aspilurum", "Lasioglossum tenax", "Lasioglossum zonulum",
    ]);
    const byName = new Map(records.map((r) => [r.scientificName, r]));
    // The ancestors at the main ranks, spelled out on the row.
    expect(byName.get("Lasioglossum tenax")).toMatchObject({
      taxonRank: "species",
      parentNameUsage: "Lasioglossum",
      kingdom: "Animalia",
      order: "Hymenoptera",
      family: "Halictidae",
      genus: "Lasioglossum",
      ecdysisTaxonID: "248008",
      ecdysisStanding: "accepted",
      // The volunteer's tenax was overruled, so nothing is determined to it.
      specimens: "0",
    });
    // Counted at and below, by determination of record, as the pages count.
    expect(byName.get("Lasioglossum")!.specimens).toBe("2");
    expect(byName.get("Animalia")!.specimens).toBe("3");
    expect(byName.get("Animalia")!.parentNameUsage).toBe("");
    expect(byName.get("Bombus vosnesenskii")).toMatchObject({
      scientificNameAuthorship: "Radoszkowski, 1862", family: "Apidae", subfamily: "Apinae", tribe: "Bombini", subtribe: "", genus: "Bombus",
    });
    expect(byName.get("Bombus")).toMatchObject({ parentNameUsage: "Bombini", tribe: "Bombini" });
    expect(byName.get("Bombini")).toMatchObject({ taxonRank: "tribe", parentNameUsage: "Apinae", subfamily: "Apinae", genus: "" });
    // A synonym names what Ecdysis files it under.
    expect(byName.get("Xeromelecta californica")).toMatchObject({
      ecdysisStanding: "synonym",
      acceptedNameUsage: "Brachymelecta californica",
    });
    expect(byName.get("Lasioglossum aspilurum")!.ecdysisStanding).toBe("absent");
  });

  it("keeps its filters in the URL", () => {
    const query = { search: "zon", standing: "synonym", discoverlife: "elsewhere", decided: "moved", page: 2 } as const;
    expect(parseTaxonomyQuery(new URL(taxonomyHref(query), "http://x").searchParams)).toEqual(query);
    expect(taxonomyHref({ search: "", standing: "any", discoverlife: "any", decided: "any", page: 1 })).toBe("/nomenclature");
    expect(parseTaxonomyQuery(new URLSearchParams("standing=octarine&decided=maybe&page=0"))).toEqual({
      search: "",
      standing: "any",
      discoverlife: "any",
      decided: "any",
      page: 1,
    });
  });
});

/**
 * The Discover Life column (beeline-sf58). The checklist rows are written
 * out here rather than loaded, one for each case the column tells apart.
 */
describe("the Discover Life column", () => {
  let line = 0;
  async function dl(name: string, rank: string, relation: string, acceptedName: string | null, genus: string, subgenus: string | null, family = "Halictidae") {
    const q = (v: string | null) => (v === null ? "NULL" : `'${v}'`);
    await conn.run(
      `INSERT INTO discoverlife_name (line_number, name, rank, relation, accepted_name, family, genus, subgenus, release, fetched_on)
       VALUES (${++line}, '${name}', '${rank}', '${relation}', ${q(acceptedName)}, '${family}', '${genus}', ${q(subgenus)}, 'v57.0', DATE '2026-12-08')`,
    );
  }
  async function checklist() {
    line = 0;
    await dl("Lasioglossum", "genus", "accepted", "Lasioglossum", "Lasioglossum", null);
    await dl("Dialictus", "subgenus", "accepted", "Dialictus", "Lasioglossum", "Dialictus");
    // Discover Life puts tenax in Dialictus, where the tree has it in Evylaeus (from Ecdysis).
    await dl("Lasioglossum tenax", "species", "accepted", "Lasioglossum tenax", "Lasioglossum", "Dialictus");
    // And zonulum under its genus, as the tree has it.
    await dl("Lasioglossum zonulum", "species", "accepted", "Lasioglossum zonulum", "Lasioglossum", null);
    // Bombus the genus is not in Discover Life's list, and its species is in another genus.
    await dl("Bombus vosnesenskii", "species", "accepted", "Bombus vosnesenskii", "Andrena", null, "Andrenidae");
    await dl("Brachymelecta californica", "species", "accepted", "Brachymelecta californica", "Brachymelecta", null, "Apidae");
    await dl("Xeromelecta californica", "species", "synonym", "Brachymelecta californica", "Brachymelecta", null, "Apidae");
  }
  const refile = (name: string, under: string) =>
    conn.run(`INSERT OR REPLACE INTO animal_filing (animal_id, parent_id) VALUES (${ids.get(name)}, ${ids.get(under)})`);
  const cell = (body: string, rank: string, name: string) => {
    const cells = rowFor(body, rank, name).split("<td");
    return cells[cells.length - 2] ?? "";
  };
  const plain = (html: string) => html.replace(/^>/, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").replace(/ ,/g, ",").trim();

  it("says a species is outdated and what Discover Life uses instead", async () => {
    await checklist();
    const body = await page(await taxonomyApp(), "/nomenclature?q=Xeromelecta");
    expect(plain(cell(body, "species", "Xeromelecta californica"))).toBe(`${en.taxonomy.discoverLife.synonym} ${en.taxonomy.discoverLife.nowCalled} Brachymelecta californica`);
    expect(en.taxonomy.discoverLife.synonym).toBe("Junior synonym");
    // The accepted name links to its page in Discover Life.
    expect(cell(body, "species", "Xeromelecta californica")).toContain(`href="${html(discoverLifeHref("Brachymelecta californica"))}"`);
  });

  it("says a species is not in Discover Life, and says nothing of one it accepts where the tree files it", async () => {
    await checklist();
    const body = await page(await taxonomyApp(), "/nomenclature?q=Lasioglossum");
    expect(plain(cell(body, "species", "Lasioglossum aspilurum"))).toBe(en.taxonomy.discoverLife.absent);
    expect(plain(cell(body, "species", "Lasioglossum zonulum"))).not.toContain(en.taxonomy.discoverLife.filedUnder);
    expect(cell(body, "species", "Lasioglossum zonulum")).not.toContain("chip");
  });

  it("says where Discover Life files a species when the tree files it elsewhere", async () => {
    await checklist();
    const app = await taxonomyApp();
    const body = await page(app, "/nomenclature?q=Lasioglossum");
    // Another subgenus: the app files tenax where Discover Life does as it starts, so move it back.
    await refile("Lasioglossum tenax", "Lasioglossum");
    const moved = await page(app, "/nomenclature?q=Lasioglossum");
    expect(plain(cell(moved, "species", "Lasioglossum tenax"))).toBe(`${en.taxonomy.discoverLife.filedUnder} Lasioglossum (Dialictus)`);
    // Where Discover Life files it, a species needs nothing said.
    expect(cell(body, "species", "Lasioglossum tenax")).not.toContain("chip");
    expect(plain(cell(body, "species", "Lasioglossum tenax"))).not.toContain(en.taxonomy.discoverLife.filedUnder);
    // Another genus.
    const bombus = await page(app, "/nomenclature?q=Bombus");
    expect(plain(cell(bombus, "species", "Bombus vosnesenskii"))).toBe(`${en.taxonomy.discoverLife.filedUnder} Andrena`);
    // No subgenus, though the tree has filed it under one.
    await refile("Lasioglossum zonulum", "Lasioglossum (Dialictus)");
    const under = await page(app, "/nomenclature?q=Lasioglossum");
    expect(plain(cell(under, "species", "Lasioglossum zonulum"))).toBe(`${en.taxonomy.discoverLife.filedUnder} Lasioglossum`);
  });

  it("says whether Discover Life has a genus or a subgenus", async () => {
    await checklist();
    const app = await taxonomyApp();
    const halictidae = await page(app, "/nomenclature?q=Lasioglossum");
    expect(cell(halictidae, "genus", "Lasioglossum")).not.toContain("chip");
    const apidae = await page(app, "/nomenclature?q=Bombus");
    expect(plain(cell(apidae, "genus", "Bombus"))).toBe(en.taxonomy.discoverLife.absent);
    const genus = await page(app, "/nomenclature?q=Lasioglossum");
    expect(cell(genus, "subgenus", "Lasioglossum (Dialictus)")).not.toContain("chip");
    await conn.run(`UPDATE animal SET scientific_name = 'Lasioglossum (Nowhere)' WHERE scientific_name = 'Lasioglossum (Dialictus)'`);
    const lost = await page(app, "/nomenclature?q=Lasioglossum");
    expect(plain(cell(lost, "subgenus", "Lasioglossum (Nowhere)"))).toBe(en.taxonomy.discoverLife.absent);
  });

  it("says nothing of a name outside the bee families, absent or not", async () => {
    await checklist();
    const body = await page(await taxonomyApp(), "/nomenclature?q=Rileya");
    expect(cell(body, "genus", "Rileya")).not.toContain("chip");
    expect(plain(cell(body, "genus", "Rileya"))).not.toContain(en.taxonomy.discoverLife.absent);
  });

  it("says plainly that the checklist is not loaded, and calls no name absent", async () => {
    const app = await taxonomyApp();
    const body = await page(app, "/nomenclature");
    expect(body).toContain(en.taxonomy.discoverLife.notLoaded.replaceAll("'", "&#39;"));
    const genus = await page(app, "/nomenclature?q=Lasioglossum");
    expect(genus).not.toContain(en.taxonomy.discoverLife.absent);
    const csv = await (await app.request("/nomenclature.csv")).text();
    const [columns, ...lines] = parseCsv(csv.replace(/^﻿/, "")).filter((r) => !(r.length === 1 && r[0] === ""));
    const at = columns!.indexOf("discoverLifeStanding");
    const lasioglossum = lines.find((r) => r[1] === "Lasioglossum tenax")!;
    expect(lasioglossum[at]).toBe("not loaded");
    expect(lines.find((r) => r[1] === "Rileya")![at]).toBe("");
  });

  it("builds Discover Life's page address from a name, in one place", () => {
    expect(discoverLifeHref("Bombus impatiens")).toBe("https://www.discoverlife.org/mp/20q?guide=Apoidea_species&search=Bombus+impatiens");
    expect(discoverLifeHref("Lasioglossum (Dialictus)")).toBe("https://www.discoverlife.org/mp/20q?guide=Apoidea_species&search=Dialictus");
    expect(discoverLifeHref("Bombus")).toContain("search=Bombus");
  });

  it("links a name's own page to Discover Life, and says what the intro and release are", async () => {
    await checklist();
    const app = await taxonomyApp();
    const page1 = await page(app, taxonHref({ rank: "species", scientific_name: "Lasioglossum zonulum" }));
    expect(page1).toContain(`href="${html(discoverLifeHref("Lasioglossum zonulum"))}"`);
    const syn = await page(app, taxonHref({ rank: "species", scientific_name: "Xeromelecta californica" }));
    expect(syn).toContain(`href="${html(discoverLifeHref("Brachymelecta californica"))}"`);
    const index = await page(app, "/nomenclature");
    expect(index).toContain(en.taxonomy.aboutDiscoverLife.replaceAll("'", "&#39;"));
    expect(index).toContain('href="/glossary#discover-life"');
    expect(index).toContain(en.taxonomy.discoverLife.fetched("v57.0").replaceAll("'", "&#39;"));
    expect(index).toContain(`href="${html(taxonomyHref({ ...parseTaxonomyQuery(new URLSearchParams()), discoverlife: "synonym" }))}"`);
  });

  it("says on a name's own page that the checklist is not loaded, but nothing for a name that is not a bee", async () => {
    const app = await taxonomyApp();
    const bee = await page(app, taxonHref({ rank: "species", scientific_name: "Lasioglossum zonulum" }));
    expect(bee).toContain(en.taxonomy.discoverLife.notLoaded.replaceAll("'", "&#39;"));
    const other = await page(app, taxonHref({ rank: "genus", scientific_name: "Rileya" }));
    expect(other).not.toContain(en.taxonomy.discoverLife.notLoaded.replaceAll("'", "&#39;"));
  });

  it("says on a name's own page that Discover Life gives a species more than one subgenus", async () => {
    await checklist();
    await dl("Lasioglossum zonulum", "species", "accepted", "Lasioglossum zonulum", "Lasioglossum", "Evylaeus");
    const body = await page(await taxonomyApp(), taxonHref({ rank: "species", scientific_name: "Lasioglossum zonulum" }));
    expect(body).toContain(en.taxonomy.discoverLife.ambiguous);
  });

  it("reads a genus Discover Life writes with its unsure marker as present", async () => {
    await checklist();
    await conn.run(`UPDATE discoverlife_name SET name = 'Lasioglossum_sensu_lato' WHERE name = 'Lasioglossum' AND rank = 'genus'`);
    const body = await page(await taxonomyApp(), "/nomenclature?q=Lasioglossum");
    expect(cell(body, "genus", "Lasioglossum")).not.toContain("chip");
  });

  it("links each name a synonym is of, and keeps them joined in the CSV", async () => {
    await checklist();
    await dl("Xeromelecta californica", "species", "synonym", "Apis mellifera", "Apis", null, "Apidae");
    const app = await taxonomyApp();
    const row = cell(await page(app, "/nomenclature?q=Xeromelecta"), "species", "Xeromelecta californica");
    expect(plain(row)).toBe(`${en.taxonomy.discoverLife.synonym} ${en.taxonomy.discoverLife.nowCalled} Apis mellifera, Brachymelecta californica`);
    for (const name of ["Apis mellifera", "Brachymelecta californica"]) expect(row).toContain(`href="${html(discoverLifeHref(name))}"`);
    expect(row).not.toContain("Apis+mellifera%2C");
    const own = await page(app, taxonHref({ rank: "species", scientific_name: "Xeromelecta californica" }));
    for (const name of ["Apis mellifera", "Brachymelecta californica"]) expect(own).toContain(`href="${html(discoverLifeHref(name))}"`);
    const [columns, ...lines] = parseCsv((await (await app.request("/nomenclature.csv")).text()).replace(/^﻿/, "")).filter((r) => !(r.length === 1 && r[0] === ""));
    expect(lines.find((r) => r[1] === "Xeromelecta californica")![columns!.indexOf("discoverLifeAcceptedName")]).toBe("Apis mellifera, Brachymelecta californica");
  });

  it("says the checklist is not loaded on a page above the genera, only where a bee name is shown", async () => {
    const app = await taxonomyApp();
    const notice = en.taxonomy.discoverLife.notLoaded.replaceAll("'", "&#39;");
    expect(await page(app, taxonHref({ rank: "tribe", scientific_name: "Halictini" }))).toContain(notice);
    expect(await page(app, taxonHref({ rank: "family", scientific_name: "Eurytomidae" }))).not.toContain(notice);
  });

  it("counts a name above the genera outside the bee families as not a bee", async () => {
    await checklist();
    const body = await page(await taxonomyApp(), "/nomenclature?discoverlife=bycatch");
    expect(body).toContain(`<tr><td><a href="${taxonHref({ rank: "family", scientific_name: "Eurytomidae" })}"`);
    expect(body).not.toContain(`<tr><td><a href="${taxonHref({ rank: "family", scientific_name: "Halictidae" })}"`);
    // What is above a bee family holds bees, so it is neither.
    for (const above of [["order", "Hymenoptera"], ["class", "Insecta"]]) {
      expect(body).not.toContain(`<tr><td><a href="${taxonHref({ rank: above[0]!, scientific_name: above[1]! })}"`);
    }
  });

  it("says the checklist is not loaded when a Discover Life filter is chosen, even with no row shown", async () => {
    const body = await page(await taxonomyApp(), "/nomenclature?discoverlife=absent");
    expect(body).toContain(en.taxonomy.discoverLife.notLoaded.replaceAll("'", "&#39;"));
    expect(body).toContain(en.taxonomy.nothingFound);
  });

  it("filters the list by what Discover Life says, in the address", async () => {
    await checklist();
    const app = await taxonomyApp();
    const names = async (state: string) => {
      const body = await page(app, `/nomenclature?discoverlife=${state}`);
      return [...body.matchAll(/href="\/nomenclature\/[a-z]+\/([^"]+)"/g)].map((m) => decodeURIComponent(m[1]!));
    };
    expect(await page(app, "/nomenclature")).toContain('<select id="discoverlife" name="discoverlife">');
    expect(await names("synonym")).toContain("Xeromelecta californica");
    expect(await names("synonym")).not.toContain("Lasioglossum zonulum");
    expect(await names("absent")).toContain("Lasioglossum aspilurum");
    expect(await names("elsewhere")).toContain("Bombus vosnesenskii");
    expect(await names("bycatch")).toContain("Rileya");
    expect(await names("bycatch")).not.toContain("Bombus");
    expect(await names("accepted")).toContain("Lasioglossum zonulum");
    const select = between(await page(app, "/nomenclature"), '<select id="discoverlife"', "</select>");
    expect(plain(select)).toBe(
      ["Any", "Accepted", "Junior synonym", "Not in Discover Life", "Filed elsewhere", "Not a bee"].join(" "),
    );
  });

  it("offers no Discover Life filter while the checklist is not loaded", async () => {
    expect(await page(await taxonomyApp(), "/nomenclature")).not.toContain('name="discoverlife"');
  });

  it("writes it to the CSV beside the Ecdysis columns", async () => {
    await checklist();
    const app = await taxonomyApp();
    const [columns, ...lines] = parseCsv((await (await app.request("/nomenclature.csv")).text()).replace(/^﻿/, "")).filter((r) => !(r.length === 1 && r[0] === ""));
    const rec = (name: string) => Object.fromEntries(lines.find((r) => r[1] === name)!.map((v, i) => [columns![i], v]));
    expect(rec("Xeromelecta californica")).toMatchObject({
      discoverLifeStanding: "junior synonym", discoverLifeAcceptedName: "Brachymelecta californica", discoverLifeFiledUnder: "",
    });
    expect(rec("Lasioglossum aspilurum")).toMatchObject({ discoverLifeStanding: "absent", discoverLifeAcceptedName: "", discoverLifeFiledUnder: "" });
    expect(rec("Lasioglossum tenax")).toMatchObject({ discoverLifeStanding: "accepted", discoverLifeFiledUnder: "" });
    expect(rec("Lasioglossum zonulum")).toMatchObject({ discoverLifeStanding: "accepted", discoverLifeFiledUnder: "" });
    expect(rec("Bombus vosnesenskii")).toMatchObject({ discoverLifeStanding: "accepted", discoverLifeFiledUnder: "Andrena" });
    expect(rec("Bombus")).toMatchObject({ discoverLifeStanding: "absent" });
    expect(rec("Lasioglossum")).toMatchObject({ discoverLifeStanding: "accepted" });
    expect(rec("Rileya")).toMatchObject({ discoverLifeStanding: "", discoverLifeAcceptedName: "" });
    expect(rec("Halictidae")).toMatchObject({ discoverLifeStanding: "" });
  });
});

describe("the reader's own specimens on a name's page (beeline-nstp)", () => {
  /**
   * Ada's own sample (Corvallis, the beforeEach's) holds a zonulum, a
   * Lasioglossum and a Bombus. Bo's sample at Bald Hill, off Rubus, has Ada as
   * second collector and holds a tenax; Bo's own at Philomath holds a
   * zonulum, which is not Ada's.
   */
  async function collectors() {
    await conn.run(`INSERT INTO person (entity_id, display_name) VALUES (2, 'Bo Barnes')`);
    const shared = await insertCleanSample(conn, {
      collector_id: "2",
      sample_number: "'2'",
      locality: "'Bald Hill'",
      host_name_as_observed: "'Rubus armeniacus'",
      host_rank: "'species'",
    });
    await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${shared}, 1, 2)`);
    const bos = await insertCleanSample(conn, { collector_id: "2", sample_number: "'3'", locality: "'Philomath'" });
    const [[tenax]] = (await (
      await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${shared}, 1, '26000201') RETURNING entity_id`)
    ).getRows()) as [[number]];
    const [[bosZonulum]] = (await (
      await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${bos}, 1, '26000301') RETURNING entity_id`)
    ).getRows()) as [[number]];
    await determine(tenax, "Lasioglossum tenax", "2025-01-10 12:00:00+00", true);
    await determine(bosZonulum, "Lasioglossum zonulum", "2025-01-10 12:00:00+00", true);
  }

  it("lists them by place and plant, a second collector's included and nobody else's", async () => {
    await collectors();
    const app = await taxonomyApp();
    const body = await page(app, taxonHref({ rank: "genus", scientific_name: "Lasioglossum" }));
    const yours = between(body, `<h2 id="yours">`, "</section>");
    const t = en.taxonomy.yours;
    expect(yours).toContain(`${t.collected} <a href="${html("/specimens?scope=mine&taxon=Lasioglossum")}">${t.ofThem(3)}</a>.`);
    // The most specimens first: Ada's own two at Corvallis, then the tenax off Rubus.
    const corvallis = yours.indexOf(t.from(2, "Corvallis, BentonCo, OR"));
    const baldHill = yours.indexOf(t.from(1, "Bald Hill, BentonCo, OR"));
    expect(corvallis).toBeGreaterThan(0);
    expect(baldHill).toBeGreaterThan(corvallis);
    // The plant set as a name, italic at species rank.
    expect(yours.slice(baldHill)).toContain(', off <span class="taxon"><i>Rubus</i> <i>armeniacus</i></span>, in ');
    expect(yours).toContain(t.inSeasons([String(CURRENT_SEASON)]));
    expect(yours).not.toContain("Philomath");
    // The count links to all of Ada's, and the listing agrees about which are hers.
    const all = await page(app, "/specimens?scope=mine&taxon=Lasioglossum");
    expect(all).toContain("26000201");
    expect(all).not.toContain("26000301");
    // Each line links to the listing narrowed to it: the name, Ada's, the place, the plant and the days.
    const linkTo = (text: string) => {
      const href = new RegExp(`<a href="([^"]+)">${text}</a>`).exec(yours)?.[1];
      expect(href, text).toBeDefined();
      return href!.replaceAll("&amp;", "&");
    };
    const baldHillHref = linkTo(t.from(1, "Bald Hill, BentonCo, OR"));
    const params = new URL(baldHillHref, "http://x").searchParams;
    expect(Object.fromEntries(params)).toMatchObject({ scope: "mine", taxon: "Lasioglossum", place: "Bald Hill, BentonCo, OR", host: "Rubus armeniacus" });
    expect(params.get("from")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(params.get("to")).toBe(params.get("from"));
    expect(await page(app, baldHillHref)).toContain("26000201");
    const corvallisListing = await page(app, linkTo(t.from(2, "Corvallis, BentonCo, OR")));
    expect(corvallisListing).not.toContain("26000201");
    expect(corvallisListing).not.toContain("26000301");
  });

  it("says a trap's plant was near the trap, and one group with both says both (beeline-vjqy)", async () => {
    await collectors();
    const app = await taxonomyApp();
    const yours = async () =>
      between(await page(app, taxonHref({ rank: "genus", scientific_name: "Lasioglossum" })), `<h2 id="yours">`, "</section>");
    const rubus = '<span class="taxon"><i>Rubus</i> <i>armeniacus</i></span>';
    const t = en.taxonomy.yours;
    await setMethodText(conn, "sample_number = '2'", "pan traps");
    expect(await yours()).toContain(`, ${t.nearTrap} ${rubus}, in `);
    // A second sample of Ada's at Bald Hill, netted off the same plant on the same day: still one line, which says both.
    const netted = await insertCleanSample(conn, {
      sample_number: "'4'",
      locality: "'Bald Hill'",
      host_name_as_observed: "'Rubus armeniacus'",
      host_rank: "'species'",
    });
    const [[bee]] = (await (
      await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${netted}, 1, '26000401') RETURNING entity_id`)
    ).getRows()) as [[number]];
    await determine(bee, "Lasioglossum tenax", "2025-01-10 12:00:00+00", true);
    const both = await yours();
    expect(both).toContain(`, ${t.offOrNearTrap} ${rubus}, in `);
    expect(both).toContain(t.from(2, "Bald Hill, BentonCo, OR"));
  });

  it("follows the name down, so a species shows only its own", async () => {
    await collectors();
    const body = await page(await taxonomyApp(), taxonHref({ rank: "species", scientific_name: "Lasioglossum zonulum" }));
    const yours = between(body, `<h2 id="yours">`, "</section>");
    expect(yours).toContain(en.taxonomy.yours.ofThem(1));
    expect(yours).toContain(en.taxonomy.yours.from(1, "Corvallis, BentonCo, OR"));
  });

  it("folds away all but the ten places with the most, and leaves past a hundred to the listing", async () => {
    // 104 more of Ada's samples, each at its own place with one Bombus, and
    // one more Bombus at Corvallis so that it leads: 105 places in all.
    await conn.run(`INSERT INTO sample (kind, sample_number, date_start, date_end, specimen_count, country, state_province, county, locality, protocol)
                    SELECT 'net', CAST(10 + i AS VARCHAR), date_start, date_end, 1, 'USA', 'OR', 'BentonCo', concat('Place ', lpad(CAST(i AS VARCHAR), 3, '0')), 'net'
                    FROM range(104) t(i), (SELECT date_start, date_end FROM sample LIMIT 1)`);
    await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) SELECT entity_id, 1, 1 FROM sample WHERE locality LIKE 'Place %'`);
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) SELECT entity_id, 1 FROM sample WHERE locality LIKE 'Place %'`);
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) SELECT entity_id, 4 FROM sample WHERE locality = 'Corvallis'`);
    await conn.run(`INSERT INTO determination (specimen_id, animal_id, is_expert, channel, recorded_at)
                    SELECT sp.entity_id, ${ids.get("Bombus vosnesenskii")}, true, 'legacy_import', TIMESTAMPTZ '2025-01-10 12:00:00+00'
                    FROM specimen sp JOIN sample s ON s.entity_id = sp.sample_id WHERE s.locality LIKE 'Place %' OR sp.specimen_number = 4`);
    const body = await page(await taxonomyApp(), taxonHref({ rank: "genus", scientific_name: "Bombus" }));
    const yours = between(body, `<h2 id="yours">`, "</section>");
    const t = en.taxonomy.yours;
    expect(yours).toContain(t.ofThem(106));
    const open = yours.slice(0, yours.indexOf("<details"));
    expect(open.indexOf(t.from(2, "Corvallis, BentonCo, OR"))).toBeGreaterThan(0);
    expect(open).toContain(t.from(1, "Place 008, BentonCo, OR"));
    expect(open).not.toContain("Place 009");
    expect(yours).toContain(t.more(90));
    expect(yours).toContain(t.from(1, "Place 098, BentonCo, OR"));
    expect(yours).not.toContain("Place 099");
    expect(yours).toContain(t.notListed(5));
  });

  it("says nothing of the reader's on a name they have none of", async () => {
    await collectors();
    const body = await page(await taxonomyApp(), taxonHref({ rank: "genus", scientific_name: "Xeromelecta" }));
    expect(body).not.toContain(`id="yours"`);
  });
});
