import { beforeEach, describe, expect, it } from "vitest";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { ALL, EMPTY_QUERY, listingHref } from "../src/app/listings.js";
import { createMemoryDb, scratchPaths } from "./helpers.js";
import { seedPlants } from "./plants-fixture.js";

/**
 * Nomenclature's Plants tab (beeline-dha8.1): one row for each current plant
 * taxon that samples name as their host, and whether old Beeline's plant list
 * covers it. The fixture is in test/plants-fixture.ts.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const t = en.taxonomy;

let instance: DuckDBInstance;
let conn: DuckDBConnection;
let ids: Record<string, number>;
let app: Awaited<ReturnType<typeof makeApp>>;

async function makeApp() {
  return createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: 1, login: "reader", iconUrl: null }),
  });
}

const get = async (path: string) => {
  const res = await app.request(path);
  expect(res.status, path).toBe(200);
  return res.text();
};

/** The table row whose first cell holds this scientific name. */
const rowFor = (body: string, name: string) => body.split("<tr>").find((row) => row.includes(name) && row.includes("<td")) ?? "";

beforeEach(async () => {
  ({ instance, conn } = await createMemoryDb());
  ids = await seedPlants(conn);
  app = await makeApp();
});

describe("the tabs", () => {
  it("are on both pages, with the current one marked", async () => {
    const animals = await get("/nomenclature");
    const plants = await get("/nomenclature/plants");
    for (const body of [animals, plants]) {
      expect(body).toContain(`aria-label="${t.tabs.label}"`);
      expect(body).toContain(`<h1>${t.title}</h1>`);
    }
    expect(animals).toContain(`<a href="/nomenclature" aria-current="page">${t.tabs.animals}</a>`);
    expect(animals).toContain(`<a href="/nomenclature/plants">${t.tabs.plants}</a>`);
    expect(plants).toContain(`<a href="/nomenclature/plants" aria-current="page">${t.tabs.plants}</a>`);
    expect(plants).toContain(`<a href="/nomenclature">${t.tabs.animals}</a>`);
    expect(plants).toContain(t.plants.lede.replaceAll("'", "&#39;"));
  });

  it("are not on a name's own page, and /taxonomy still redirects", async () => {
    await conn.run("INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Nomada')");
    const node = await get("/nomenclature/genus/Nomada");
    expect(node).not.toContain(`aria-label="${t.tabs.label}"`);
    const old = await app.request("/taxonomy/genus/Nomada");
    expect(old.status).toBe(301);
    expect(old.headers.get("location")).toBe("/nomenclature/genus/Nomada");
  });
});

describe("the rows", () => {
  it("count a host by id and by name together, a replaced host under its replacement, and list names alphabetically", async () => {
    const body = await get("/nomenclature/plants");
    const names = ["Eriogonum umbellatum", "Salix scouleri", "Symphyotrichum chilense"];
    const order = names.map((name) => body.indexOf(name));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Salix scouleri: one sample by id and one by name. Symphyotrichum chilense: its own and one stored as a retired name.
    expect(rowFor(body, "Salix scouleri")).toContain(">2</a>");
    expect(rowFor(body, "Symphyotrichum chilense")).toContain(">2</a>");
    expect(rowFor(body, "Eriogonum umbellatum")).toContain(">1</a>");
    // The retired name has no row of its own.
    expect(body).not.toContain("Aster chilensis");
    expect(body).toContain(t.plants.found(4));
  });

  it("show the common name, the rank and the family", async () => {
    const row = rowFor(await get("/nomenclature/plants"), "Salix scouleri");
    expect(row).toContain("Scouler&#39;s willow");
    expect(row).toContain("Salicaceae");
    expect(row).toContain("species");
  });

  it("say whether the old plant list has the taxon, a coarser entry above it, or nothing", async () => {
    const body = await get("/nomenclature/plants");
    expect(rowFor(body, "Symphyotrichum chilense")).toContain(t.plants.listed);
    // The list has Salix, not Salix scouleri, although iNaturalist's own common name is shown for the species.
    expect(rowFor(body, "Salix scouleri")).toContain(`${t.plants.under} <span class="taxon"><i>Salix</i>`);
    expect(rowFor(body, "Eriogonum umbellatum")).toContain(en.absence.notRecorded);
    expect(rowFor(body, "Eriogonum umbellatum")).not.toContain(t.plants.listed);
    // The genus is itself the list's entry.
    const genus = rowFor(body, ">Salix</i>");
    expect(genus).toContain(t.plants.listed);
  });

  it("link each count to the Samples listing filtered to the plant", async () => {
    const body = await get("/nomenclature/plants");
    const href = listingHref("/samples", EMPTY_QUERY, { scope: ALL, host: "Salix scouleri" });
    expect(rowFor(body, "Salix scouleri")).toContain(`href="${href.replaceAll("&", "&amp;")}"`);
  });

  it("say how many samples were left out, in one sentence", async () => {
    const body = await get("/nomenclature/plants");
    // The sample whose host the taxon cache does not hold; a sample with no host is not a host left out.
    expect(body).toContain(t.plants.leftOut(1));
  });

  it("leave a sample out when its host has no current taxon", async () => {
    await conn.run("UPDATE inat_taxon SET is_active = false WHERE inat_taxon_id = 3");
    const body = await get("/nomenclature/plants");
    expect(body).not.toContain("Eriogonum umbellatum");
    expect(body).toContain(t.plants.leftOut(2));
  });

  it("count no trap sample, since its plant is near the trap and not a floral host (beeline-vjqy)", async () => {
    const before = rowFor(await get("/nomenclature/plants"), "Eriogonum umbellatum");
    expect(before).toContain(">1<");
    await conn.run(`DELETE FROM sample_method WHERE sample_id = ${ids.UNLISTED}`);
    await conn.run(`INSERT INTO sample_method (sample_id, method_code, trap_count) VALUES (${ids.UNLISTED}, 'vane trap', 1)`);
    const body = await get("/nomenclature/plants");
    expect(body).not.toContain("Eriogonum umbellatum");
    // Not a floral host at all, so not one left out either.
    expect(body).toContain(t.plants.leftOut(1));
  });

  it("leave a sample out when its host is not a plant", async () => {
    // Eriogonum umbellatum's lineage, made to miss Plantae.
    await conn.run("DELETE FROM inat_taxon_ancestor WHERE inat_taxon_id = 3 AND ancestor_id = 47126");
    const body = await get("/nomenclature/plants");
    expect(body).not.toContain("Eriogonum umbellatum");
    expect(body).toContain(t.plants.leftOut(2));
  });
});

describe("the search", () => {
  it("finds a plant by its common name (the list's, for a taxon it lists itself), ignoring case", async () => {
    const body = await get("/nomenclature/plants?q=CHILEAN");
    expect(body).toContain("Symphyotrichum chilense");
    expect(body).not.toContain("Salix scouleri");
    expect(body).toContain(t.plants.found(1));
  });

  it("finds plants by family, and takes a wildcard character as text", async () => {
    expect(await get("/nomenclature/plants?q=polygonaceae")).toContain("Eriogonum umbellatum");
    const body = await get("/nomenclature/plants?q=_");
    expect(body).toContain(t.plants.nothingFound);
  });

  it("keeps the text in the box", async () => {
    expect(await get("/nomenclature/plants?q=willow")).toContain('value="willow"');
  });
});
