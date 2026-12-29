import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { createMemoryDb, currentSeasonDate, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The front page as a volunteer reads it (beeline-kkzd). The test app in test/qc-experience.test.ts runs in
 * development, where everyone is staff and the Samples table offers Edit and the pencil on every row, so what a
 * volunteer is offered, and what they are not, is held here.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const DAY = currentSeasonDate(7, 14);
const NEXT = currentSeasonDate(7, 15);

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const idOf = async (sql: string) => Number(((await rows(conn, sql)) as number[][])[0]![0]);
  const person = (name: string) => idOf(`INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`);
  const sam = await person("Sam Staff");
  const vera = await person("Vera Larkspur");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${sam})`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${vera}, 2, 'vera'), (${sam}, 3, 'sam')`);
  const observation = (id: number, user: number, login: string, extra = "") =>
    conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw, sample_number_field_attached)
       VALUES (${id}, DATE '${extra || DAY}', ${user}, '${login}', '${id}', '3', true)`,
    );
  const sample = (number: string, over: Record<string, string> = {}) =>
    insertCleanSample(conn, { collector_id: String(vera), sample_number: `'${number}'`, ...over });

  // Observed by Vera, and by somebody else, both missing a locality.
  const mine = await sample("OBS-1", { inat_observation_id: "7001", locality: "NULL" });
  await observation(7001, 2, "vera");
  const theirs = await sample("OBS-2", { inat_observation_id: "7002", locality: "NULL" });
  await observation(7002, 9, "other");
  // An old record with no observation.
  const old = await sample("OLD-1", { locality: "NULL" });
  // A trap she entered here, open to her, and one whose label is in a run that has not printed.
  const open = await sample("TRAP-1", { kind: "'trap'", locality: "NULL" });
  const inRun = await sample("TRAP-2", { kind: "'trap'", locality: "NULL" });
  await conn.run(`INSERT INTO sample_entry (sample_id, entered_by) VALUES (${open}, ${vera}), (${inRun}, ${vera})`);
  const specimen = await idOf(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${inRun}, 1, '26091202') RETURNING entity_id`);
  await conn.run(`INSERT INTO print_run (prepared_by) VALUES (${sam})`);
  await conn.run(
    `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text, method_text, number_text,
                                latitude, longitude, date_start, date_end)
     SELECT (SELECT max(entity_id) FROM print_run), ${specimen}, 1, 0, 'l', 'c', 'd', 'c', 'm', '26091202', 44.5, -123.2, s.date_start, s.date_end
     FROM sample s WHERE s.entity_id = ${inRun}`,
  );
  // Printed (its specimen has no label of a run: imported), with a locality that will not fit.
  const printed = await sample("PRT-1", { inat_observation_id: "7003", locality: "'5th St, Corvallis'" });
  await observation(7003, 2, "vera");
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${printed}, 1)`);
  // Two issues at once: no locality, and a state written out.
  const two = await sample("TWO-1", { inat_observation_id: "7004", locality: "NULL", state_province: "'Oregon'" });
  await observation(7004, 2, "vera");
  // No locality, and its observation says another day: a second blocking reason the page has no section for.
  const date = await sample("DATE-1", { inat_observation_id: "7005", locality: "NULL" });
  await observation(7005, 2, "vera", NEXT);

  const db = createKysely(instance);
  const paths = await scratchPaths();
  const appAs = (personId: number, login: string) =>
    createApp({
      ...paths,
      db,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      conn,
      resolveSession: async () => ({ personId, login, iconUrl: null }),
    });
  const text = async (app: ReturnType<typeof appAs>) => (await app.request("/")).text();
  return { conn, volunteer: appAs(vera, "vera"), staff: appAs(sam, "sam"), text, ids: { mine, theirs, old, open, inRun, printed, two, date } };
}

/** The part of the page under the heading that begins `heading`, up to the next heading. */
function section(body: string, heading: string): string {
  const start = body.indexOf(`<h2>${heading.replaceAll("'", "&#39;")} · `);
  expect(start, `a section headed "${heading}"`).toBeGreaterThanOrEqual(0);
  const next = body.indexOf("<h2>", start + 1);
  return body.slice(start, next === -1 ? undefined : next);
}

/** The `<tr>` of a section holding the sample number. */
function rowOf(html: string, number: string): string {
  const at = html.indexOf(`>${number}</a>`);
  expect(at, `${number} listed`).toBeGreaterThanOrEqual(0);
  return html.slice(html.lastIndexOf("<tr", at), html.indexOf("</tr>", at));
}

/** Tags removed until none is left: one pass could join "<scr<b>ipt>" into a tag (CodeQL). */
function stripTags(html: string): string {
  let text = html;
  for (let prev = ""; prev !== text; ) {
    prev = text;
    text = text.replace(/<[^>]*>/g, "");
  }
  return text;
}

describe("the front page for a volunteer", () => {
  it("links each sample number to the sample's own page", async () => {
    const { volunteer, text, ids } = await setup();
    const body = await text(volunteer);
    expect(body).toContain(`<a href="/samples/${ids.mine}" data-record-number="/samples/${ids.mine}">OBS-1</a>`);
    expect(body).toContain(`<a href="/samples/${ids.old}" data-record-number="/samples/${ids.old}">OLD-1</a>`);
  });

  it("opens the observation's edit page only for the person who made the observation", async () => {
    const { volunteer, text } = await setup();
    const missing = section(await text(volunteer), "No locality");
    expect(rowOf(missing, "OBS-1")).toContain('<a href="https://www.inaturalist.org/observations/7001/edit">iNaturalist</a>');
    // Vera collected OBS-2 but somebody else observed it, so the edit page is not hers to open.
    expect(rowOf(missing, "OBS-2")).toContain('<a href="https://www.inaturalist.org/observations/7002">iNaturalist</a>');
    expect(rowOf(missing, "OBS-2")).not.toContain("/edit");
  });

  it("shows the Edit button only where it would say Edit on /samples, never View", async () => {
    const { volunteer, text, ids } = await setup();
    const missing = section(await text(volunteer), "No locality");
    // An old record with no observation: her own form. A trap she entered with nothing on paper: the entry form.
    expect(rowOf(missing, "OLD-1")).toContain(`<a class="button tonal" href="/samples/${ids.old}/edit"`);
    expect(rowOf(missing, "TRAP-1")).toContain(`<a class="button tonal" href="/samples/${ids.open}/trap"`);
    // A trap whose label is in a run, one an observation backs, and one somebody else observed: no button, not View.
    for (const number of ["TRAP-2", "OBS-1", "OBS-2"]) {
      expect(rowOf(missing, number), number).toContain('<td class="actions at-actions" role="cell"></td>');
      expect(rowOf(missing, number), number).not.toContain(">View<");
    }
  });

  it("says to use the pencil only in a section where a row has one", async () => {
    const { volunteer, text } = await setup();
    const body = await text(volunteer);
    const missing = section(body, "No locality");
    expect(missing).toContain("in the Place column to choose a suggested one.");
    expect(rowOf(missing, "OBS-1")).toContain('aria-label="Change the place of sample OBS-1"');
    // The one sample in this section has printed, so nobody but staff has a pencil on it, and the sentence is left out.
    const wontFit = section(body, "Locality won't fit on the label");
    expect(wontFit).toContain("PRT-1");
    expect(wontFit).not.toContain("Change the place of sample");
    expect(wontFit).not.toContain("to choose a suggested locality");
  });

  it("gives a sample drawn in two sections each of its ids once", async () => {
    const { volunteer, text, ids } = await setup();
    const body = await text(volunteer);
    expect(body.match(/aria-label="Change the place of sample TWO-1"/g)?.length).toBeGreaterThanOrEqual(2);
    const idsOnPage = [...body.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!);
    expect(idsOnPage.filter((id) => id.startsWith(`place-${ids.two}`)).length).toBeGreaterThanOrEqual(4);
    expect(new Set(idsOnPage).size).toBe(idsOnPage.length);
  });

  it("leaves out of the held-back reasons the one the section is about, and keeps the others", async () => {
    const { volunteer, text } = await setup();
    const body = await text(volunteer);
    const heldBack = (html: string) => stripTags(html.replace(/ title="[^"]*"/g, "")).match(/held back \(([^)]*)\)/)?.[1] ?? "";
    // TWO-1 is in two sections, and each names the other's reason only.
    const noLocality = rowOf(section(body, "No locality"), "TWO-1");
    expect(heldBack(noLocality)).toContain("place abbreviation");
    expect(heldBack(noLocality)).not.toContain("missing field");
    const unabbreviated = rowOf(section(body, "Country or state not abbreviated"), "TWO-1");
    expect(heldBack(unabbreviated)).toContain("missing field");
    expect(heldBack(unabbreviated)).not.toContain("place abbreviation");
    // A reason the page has no section for is kept in every section.
    const dated = rowOf(section(body, "No locality"), "DATE-1");
    expect(heldBack(dated)).toContain("date differs");
    expect(heldBack(dated)).not.toContain("missing field");
  });
});
