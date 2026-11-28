import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { QC_RULE_NAMES } from "../src/app/listings.js";
import { createKysely } from "../src/db.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The samples listing's Flags column (beeline-ik0d, Peter 2026-11-04): one
 * chip per kind of flag, named for the problem, and a filter for one kind.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const s = en.listings.status;

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const [[staff]] = (await rows(
    conn,
    `INSERT INTO person (display_name, given_name, family_name) VALUES ('Sam Staff', 'Sam', 'Staff') RETURNING entity_id`,
  )) as [[number]];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  // A locality too long for a label, and held by staff with a reason.
  const held = await insertCleanSample(conn, { sample_number: "'H'", locality: "'Finley National Wildlife Refuge'" });
  await conn.run(
    `INSERT INTO sample_hold (sample_id, reason, held_by)
     VALUES (${held}, 'Pin is in the river; asked the collector to move it', ${staff})`,
  );
  // Five kinds of flag at once (accuracy, no locality, place abbreviation,
  // and two more): more than a cell shows.
  const many = await insertCleanSample(
    conn,
    { sample_number: "'M'", locality: "NULL", county: "NULL", country: "'United States'" },
    { coordinate_uncertainty_m: "500" },
  );
  const clean = await insertCleanSample(conn, { sample_number: "'C'" });
  // One specimen each for the held and the clean sample, for /specimens.
  await conn.run(
    `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${held}, 1, '25000901'), (${clean}, 1, '25000902')`,
  );
  // Staff's own sample, obscured on iNaturalist and held with a note that
  // says where: a volunteer browsing every record is not shown the location,
  // so not the note either.
  const obscured = await insertCleanSample(conn, { sample_number: "'O'", geoprivacy: "'obscured'" });
  await conn.run(
    `INSERT INTO sample_hold (sample_id, reason, held_by) VALUES (${obscured}, 'Behind 1234 Elm St', ${staff})`,
  );
  const [[volunteer]] = (await rows(
    conn,
    `INSERT INTO person (display_name, given_name, family_name) VALUES ('Vi Volunteer', 'Vi', 'Volunteer') RETURNING entity_id`,
  )) as [[number]];
  const paths = await scratchPaths();
  const appAs = (personId: number) =>
    createApp({
      ...paths,
      db: createKysely(instance),
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId, login: "someone", iconUrl: null }),
    });
  const app = appAs(staff);
  const get = async (path: string) => (await app.request(path)).text();
  const getAsVolunteer = async (path: string) => (await appAs(volunteer).request(path)).text();
  return { get, getAsVolunteer, conn, ids: { held, many, clean, obscured } };
}

const link = (id: number) => `href="/samples/${id}"`;

describe("the Flags column", () => {
  it("shows a hold by its reason, cut short, with the whole reason in its panel", async () => {
    const { get } = await setup();
    const page = await get("/samples?scope=all");
    // The held sample has a specimen, so its labels are on paper: the hold blocks only more labels (beeline-n4tb).
    expect(page).toContain(`Pin is in the river; as…<span class="visually-hidden">: ${s.flagSeverityPrinted}</span>`);
    expect(page).toContain("<q>Pin is in the river; asked the collector to move it</q>");
    expect(page).toContain(`${s.flag.locality_format}<span class="visually-hidden">`);
  });

  it("keeps a hold's note from a reader the location is withheld from, as the sample page does", async () => {
    const { get, getAsVolunteer } = await setup();
    expect(await get("/samples?scope=all")).toContain("Behind 1234 Elm St");
    const page = await getAsVolunteer("/samples?scope=all");
    expect(page).not.toContain("Elm St");
    expect(page).toContain(`${s.flag.staff_hold}<span class="visually-hidden">`);
  });

  it("shows three kinds of flag and links to the sample for the rest", async () => {
    const { get, ids } = await setup();
    const page = await get("/samples?scope=all");
    expect(page).toContain(`<a href="/samples/${ids.many}">${s.flagMore(2)}</a>`);
    // Blocking first: the county is only a heads-up, so it is among those
    // left over, and its chip is not drawn.
    expect(page).not.toContain(`${s.flag.missing_recommended_field}<span class="visually-hidden">`);
    // Unless it is the kind the listing is filtered to, which comes first.
    const filtered = await get("/samples?scope=all&flag=missing_recommended_field");
    expect(filtered).toContain(`${s.flag.missing_recommended_field}<span class="visually-hidden">`);
    expect(filtered).toContain(`<a href="/samples/${ids.many}">${s.flagMore(2)}</a>`);
  });

  it("filters to one kind of flag", async () => {
    const { get, ids } = await setup();
    const page = await get("/samples?scope=all&flag=staff_hold");
    expect(page).toContain(link(ids.held));
    expect(page).not.toContain(link(ids.many));
    expect(page).not.toContain(link(ids.clean));
    expect(page).toContain(`${en.listings.filters.flagKind}: ${s.flag.staff_hold}`);
    // On specimens it narrows by their sample, as the severity filter does,
    // rather than naming a filter it does not apply (CodeRabbit).
    const specimens = await get("/specimens?scope=all&flag=staff_hold");
    expect(specimens).toContain(`${en.listings.filters.flagKind}: ${s.flag.staff_hold}`);
    expect(specimens).toContain("25000901");
    expect(specimens).not.toContain("25000902");
    // Not a rule: ignored, as any other unknown value is.
    const unknown = await get("/samples?scope=all&flag=nonsense");
    for (const id of [ids.held, ids.many, ids.clean]) expect(unknown).toContain(link(id));
  });

  it("names exactly the rules the schema declares", async () => {
    const { conn } = await createMemoryDb();
    const ruleNames = (await rows(conn, "SELECT name FROM qc_rule ORDER BY name")).map(([name]) => name as string);
    expect([...QC_RULE_NAMES].sort()).toEqual(ruleNames);
    expect(Object.keys(s.flag).sort()).toEqual(ruleNames);
  });
});
