import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { createMemoryDb, insertCleanSample, CURRENT_SEASON, currentSeasonDate, rows, scratchPaths, SETTLED_SEASON } from "./helpers.js";
import { en } from "../src/app/messages/en.js";

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

async function qcApp() {
  const { instance, conn } = await createMemoryDb();
  const [[alice]] = (await (
    await conn.run(`INSERT INTO person (display_name) VALUES ('Alice') RETURNING entity_id`)
  ).getRows()) as [[number]];
  const [[bob]] = (await (
    await conn.run(`INSERT INTO person (display_name) VALUES ('Bob') RETURNING entity_id`)
  ).getRows()) as [[number]];

  // Alice: one sample missing its locality (blocking) and county (warning).
  await insertCleanSample(conn, {
    collector_id: String(alice),
    sample_number: "'A-7'",
    locality: "NULL",
    county: "NULL",
    inat_observation_id: "123456",
  });
  // Alice again: clean, four specimens, never printed — waiting on labels.
  await insertCleanSample(conn, {
    collector_id: String(alice),
    sample_number: "'A-8'",
    specimen_count: "4",
    locality: "'Finley NWR'",
  });
  // Bob: his own problem sample, invisible to Alice.
  await insertCleanSample(conn, { collector_id: String(bob), sample_number: "'B-9'", locality: "NULL" });
  // Bob again: clean and waiting, and equally invisible to Alice.
  await insertCleanSample(conn, { collector_id: String(bob), sample_number: "'B-10'" });
  // Alice, two seasons ago: flagged, but settled — the dashboard has stopped
  // asking about it (beeline-2c3.24).
  await insertCleanSample(conn, {
    collector_id: String(alice),
    sample_number: "'A-2'",
    locality: "NULL",
    date_start: `DATE '${CURRENT_SEASON - 2}-07-14'`,
    date_end: `DATE '${CURRENT_SEASON - 2}-07-14'`,
  });
  // Bob's trap line, which Alice ran with him: his numbering, her sample too
  // (beeline-77j). One clean, one with a finding.
  const together = await insertCleanSample(conn, {
    collector_id: String(bob),
    sample_number: "'B-11'",
    specimen_count: "2",
  });
  const togetherBroken = await insertCleanSample(conn, {
    collector_id: String(bob),
    sample_number: "'B-12'",
    locality: "NULL",
  });
  for (const id of [together, togetherBroken]) {
    await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${id}, ${alice}, 2)`);
  }
  await conn.run(
    `INSERT INTO sync_run (source, authenticated, started_at, completed_at)
     VALUES ('18521', true, TIMESTAMP '2026-08-20 03:00:00', TIMESTAMP '2026-08-20 03:10:00')`,
  );

  const db = createKysely(instance);
  const app = createApp({
    ...(await scratchPaths()),
    db,
    config: { environment: "development" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: alice, login: "alice", iconUrl: null }),
  });
  return { app, conn, alice, bob };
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

/** The page's section headings, as text, each with its count and level: "No locality · 2 blocks printing". */
function headings(body: string): string[] {
  return [...body.matchAll(/<h2>(.*?)<\/h2>/g)]
    .map((h) => stripTags(h[1]!).replaceAll("&#39;", "'"))
    .filter((h) => h.includes(" · "));
}

/** The part of the page under the heading that begins `heading`, up to the next heading. */
function section(body: string, heading: string): string {
  const start = body.indexOf(`<h2>${heading.replaceAll("'", "&#39;")} · `);
  expect(start, `a section headed "${heading}"`).toBeGreaterThanOrEqual(0);
  const next = body.indexOf("<h2>", start + 1);
  return body.slice(start, next === -1 ? undefined : next);
}

/** The sample numbers a part of the page lists, in order: the first cell of each row. */
function listed(html: string): string[] {
  return [...html.matchAll(/<td class="align-code[^>]*>(?:<a href="[^"]*"[^>]*>|<span[^>]*>)?([^<]+)/g)].map((m) => m[1]!);
}

/** Every sample number on the page, whatever its section. */
const allListed = (body: string): string[] => listed(body);

describe("the front page", () => {
  it("opens with the brand and what the site is, not a worklist title", async () => {
    const { app } = await qcApp();
    const body = await (await app.request("/")).text();
    expect(body).toContain("<h1>Beeline</h1>");
    expect(body).toContain("Beeline tracks the bees you collect");
    expect(body).not.toContain("Samples needing attention");
  });

  it("carries the mark of the atlas the person belongs to, and none without one", async () => {
    const { app, conn, alice } = await qcApp();
    // Nobody has asked where Alice belongs: the program acts as itself.
    expect(await (await app.request("/")).text()).not.toContain('class="atlas-mark"');
    await conn.run(
      `INSERT INTO person_membership (person_id, program_id)
       SELECT ${alice}, entity_id FROM program WHERE code = 'WaBA'`,
    );
    // Belonging is what counts, not where her samples fell (they are in Oregon).
    const body = await (await app.request("/")).text();
    // It links to her program's page (beeline-8n7r).
    expect(body).toContain(
      '<a class="atlas-mark-link" href="/programs/WaBA"><img class="atlas-mark" src="/static/atlas/WaBA.jpg" alt="Washington Bee Atlas"',
    );
    await conn.run(
      `UPDATE person_membership SET program_id = (SELECT entity_id FROM program WHERE code = 'MM') WHERE person_id = ${alice}`,
    );
    expect(await (await app.request("/")).text()).not.toContain('class="atlas-mark"');
  });

  it("groups the signed-in collector's samples by issue, blocking first, each with its count", async () => {
    const { app } = await qcApp();
    const body = await (await app.request("/")).text();
    // One heading says what is wrong, how many samples, and that it blocks printing; the instruction follows once.
    // Labels on their way counts labels, since that is what it names (beeline-wep0): A-8's 4 and B-11's 2.
    expect(headings(body)).toEqual(["No locality · 2 blocks printing", "Labels on their way · 6"]);
    // The summary line is gone: the headings are the counts.
    expect(body).not.toMatch(/\d samples? needs? attention/);
    const missing = section(body, "No locality");
    expect(missing).toContain("The label needs a locality.");
    // A-7 and Alice's share of Bob's trap line (B-12), listed once each.
    expect(listed(missing).sort()).toEqual(["A-7", "B-12"]);
    // The same table as /samples draws, so with its columns and the held-back count.
    expect(missing).toContain('<th class="at-place" role="columnheader">Place and program</th>');
    expect(missing).toContain("3 held back");
    // The reasons after "held back" are the section's heading now, not repeated in every row.
    expect(missing).not.toContain("quiet");
  });

  it("puts a sample with two issues in both sections, and splits a missing field for each field", async () => {
    const { app, conn } = await qcApp();
    // A-7 is missing its locality; it also has no state and no country. A-8 has a locality that will not fit a label
    // and no country either.
    await conn.run(`UPDATE sample SET state_province = NULL, country = NULL WHERE sample_number = 'A-7'`);
    await conn.run(`UPDATE sample SET locality = '5th St, Corvallis', country = NULL WHERE sample_number = 'A-8'`);
    const body = await (await app.request("/")).text();
    expect(listed(section(body, "No locality")).sort()).toEqual(["A-7", "B-12"]);
    expect(listed(section(body, "No state"))).toEqual(["A-7"]);
    expect(listed(section(body, "No country")).sort()).toEqual(["A-7", "A-8"]);
    expect(listed(section(body, "Locality won't fit on the label"))).toEqual(["A-8"]);
    // Each count in a heading is the number of samples in that table.
    expect(headings(body).filter((h) => /^No (country|locality|state) /.test(h)).sort()).toEqual([
      "No country · 2 blocks printing",
      "No locality · 2 blocks printing",
      "No state · 1 blocks printing",
    ]);
    // A-8 has an issue now, so it no longer only waits on labels.
    expect(headings(body).some((h) => h.startsWith("Labels on their way"))).toBe(true);
    expect(listed(section(body, "Labels on their way"))).not.toContain("A-8");
  });

  it("says each issue's instruction once, from the rule, and the way to fix it from the table", async () => {
    const { app, conn } = await qcApp();
    // A-8 is clean; give it a locality the label cannot carry.
    await conn.run(`UPDATE sample SET locality = '5th St, Corvallis' WHERE sample_number = 'A-8'`);
    const body = await (await app.request("/")).text();
    const wontFit = section(body, "Locality won't fit on the label");
    expect(listed(wontFit)).toEqual(["A-8"]);
    expect(wontFit).toContain("The locality must be short (18 characters or fewer)");
    // The Place column's pencil is how to fix it, said in a sentence with the icon in it.
    expect(wontFit).toContain("in the Place column to choose a suggested locality.");
    expect(wontFit).toContain("5th St, Corvallis");
    expect(body.match(/The locality must be short/g)?.length).toBe(1);
  });

  it("orders sections: blocking, then heads-up, then labels on their way, then observations that are not samples yet", async () => {
    const { app, conn, alice } = await qcApp();
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${alice}, 501, 'alice')`);
    // A heads-up: a state code that is no state.
    await insertCleanSample(conn, { collector_id: String(alice), sample_number: "'A-20'", state_province: "'ZZ'" });
    // An observation still at 0, and one with its sample number left blank.
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw)
       VALUES (777001, DATE '${currentSeasonDate(8, 30)}', 501, 'alice', '12', '0')`,
    );
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_field_attached)
       VALUES (778001, DATE '${currentSeasonDate(5, 23)}', 501, 'alice', true)`,
    );
    // A second blocking issue, which sorts after the first.
    await conn.run(`UPDATE sample SET state_province = NULL WHERE sample_number = 'A-8'`);
    const body = await (await app.request("/")).text();
    expect(headings(body).map((h) => h.replace(/ · \d+/, ""))).toEqual([
      "No state blocks printing",
      "No locality blocks printing",
      "Unknown state heads-up",
      "Labels on their way",
      "Still at 0 specimens heads-up",
      "No sample number heads-up",
    ]);
  });

  it("links to the observation's edit page on iNaturalist, except to identify a host plant", async () => {
    const { app, conn, alice } = await qcApp();
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${alice}, 501, 'alice')`);
    await insertCleanSample(conn, { collector_id: String(alice), sample_number: "'A-30'", inat_observation_id: "123999" });
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw,
                                      host_taxon_id, host_taxon_name, host_taxon_rank, host_is_tracheophyte)
       VALUES (123999, DATE '${currentSeasonDate(7, 14)}', 501, 'alice', '30', '3', 47219, 'Apis mellifera', 'species', false)`,
    );
    await conn.run(`UPDATE sample SET inat_observation_id = 123400 WHERE sample_number = 'A-8'`);
    // Alice made the observation behind A-7, so its edit page is hers to open (the volunteer who did not: test/front-page-reader.test.ts).
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw)
       VALUES (123456, DATE '${currentSeasonDate(7, 14)}', 501, 'alice', '7', '3')`,
    );
    const body = await (await app.request("/")).text();
    // To fix the sample's place, the edit page.
    expect(section(body, "No locality")).toContain('<a href="https://www.inaturalist.org/observations/123456/edit">iNaturalist</a>');
    expect(body).not.toContain("Fix on iNaturalist");
    // To name the host, the observation's own page, which is where the plant is identified.
    const host = section(body, "Host isn't a vascular plant");
    expect(listed(host)).toEqual(["A-30"]);
    expect(host).toContain('<a href="https://www.inaturalist.org/observations/123999">iNaturalist</a>');
    expect(host).not.toContain("/edit");
    // Samples that only wait on labels are not there to be fixed: the plain link.
    expect(section(body, "Labels on their way")).toContain('<a href="https://www.inaturalist.org/observations/123400">iNaturalist</a>');
  });

  it("offers no link to an observation iNaturalist no longer has, only the section that says so (beeline-wcc6)", async () => {
    const { app, conn } = await qcApp();
    await conn.run(`INSERT INTO observation_absent (inat_id) VALUES (123456)`);
    const body = await (await app.request("/")).text();
    const gone = section(body, "Observation gone from iNaturalist");
    expect(gone).toContain(en.qcInstructions.observation_missing_upstream);
    expect(listed(gone)).toEqual(["A-7"]);
    // The source is struck through rather than linked: a link would open a page that is not there.
    expect(gone).toContain("<s>iNaturalist</s>");
    expect(body).not.toContain("https://www.inaturalist.org/observations/123456");
  });

  it("shows the Edit button on samples entered in Beeline and on old records the collector may correct", async () => {
    const { app, conn, alice } = await qcApp();
    const before = await (await app.request("/")).text();
    // B-12 is Bob's with no observation: Alice's to correct too. Who may use which button is in test/front-page-reader.test.ts.
    const rowOf = (html: string, n: string) => {
      const at = html.indexOf(`>${n}<`);
      return html.slice(html.lastIndexOf("<tr", at), html.indexOf("</tr>", at));
    };
    const missing = section(before, "No locality");
    // (The test app is in development, where everyone is staff, so the button goes to the sample page.)
    expect(rowOf(missing, "B-12")).toContain('aria-label="Edit sample B-12"');
    // A trap sample Alice entered herself, with no observation behind it, and a flaw in it.
    const entered = await insertCleanSample(conn, {
      collector_id: String(alice),
      sample_number: "'T-1'",
      kind: "'trap'",
      locality: "NULL",
    });
    await conn.run(`INSERT INTO sample_entry (sample_id, entered_by) VALUES (${entered}, ${alice})`);
    const after = section(await (await app.request("/")).text(), "No locality");
    expect(rowOf(after, "T-1")).toContain(`<a class="button tonal" href="/samples/${entered}/trap" aria-label="Edit sample T-1">Edit</a>`);
  });

  it("says under the number what a finding says of that sample: the accuracy and the host taxon (a staff hold's note is in test/holds-and-waivers.test.ts)", async () => {
    const { app, conn, alice } = await qcApp();
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${alice}, 501, 'alice')`);
    await conn.run(`UPDATE sample_location SET coordinate_uncertainty_m = 3200 WHERE sample_id = (SELECT entity_id FROM sample WHERE sample_number = 'A-8')`);
    await insertCleanSample(conn, { collector_id: String(alice), sample_number: "'A-30'", inat_observation_id: "123999" });
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw,
                                      host_taxon_id, host_taxon_name, host_taxon_rank, host_is_tracheophyte)
       VALUES (123999, DATE '${currentSeasonDate(7, 14)}', 501, 'alice', '30', '3', 47219, 'Apis mellifera', 'species', false)`,
    );
    const body = await (await app.request("/")).text();
    expect(section(body, "Host isn't a vascular plant")).toMatch(/A-30<[^]*<p class="meta">It is currently identified as <span class="taxon"><i>Apis<\/i> <i>mellifera<\/i><\/span>\.<\/p>/);
    // A missing field's heading names it already, so no detail repeats it.
    expect(section(body, "No locality")).not.toContain("<code>");
    expect(section(body, "No locality")).not.toContain("<p class=\"meta\"");
    // The accuracy is the section's own detail, not its heading.
    const accuracy = headings(body).find((h) => h.startsWith("Location not precise enough"));
    expect(accuracy, "a section for the accuracy").toBeDefined();
    const accuracyRow = section(body, "Location not precise enough");
    expect(accuracyRow.slice(accuracyRow.indexOf("A-8"))).toContain("3200");
  });

  it("names the other collectors under the number, in place of the Collectors column", async () => {
    const { app } = await qcApp();
    const body = await (await app.request("/")).text();
    expect(body).not.toContain("Collectors</th>");
    // Bob's trap line, which Alice ran with him: one sample needs fixing, one only waits on labels.
    expect(section(body, "No locality")).toContain('B-12</a><p class="fn-label">collected with Bob</p>');
    expect(section(body, "Labels on their way")).toContain('B-11</a><p class="fn-label">collected with Bob</p>');
    // Her own samples say nothing of the kind.
    expect(body.match(/collected with/g)?.length).toBe(2);
  });

  it("offers the locality named from the coordinates in the Place column's pencil (beeline-7i6)", async () => {
    const { app, conn } = await qcApp();
    await conn.run(`UPDATE sample SET locality = '5th St, Corvallis' WHERE sample_number = 'A-8'`);
    await conn.run(
      `INSERT INTO sample_locality_candidate (sample_id, rank, locality, basis, latitude, longitude, gazetteer_build, rule_version, derived_at)
       SELECT l.sample_id, 1, 'Corvallis', 'town_limits', l.latitude, l.longitude, 'test', 1, current_timestamp
       FROM sample_location l JOIN sample s ON s.entity_id = l.sample_id WHERE s.sample_number = 'A-8'`,
    );
    const offered = section(await (await app.request("/")).text(), "Locality won't fit on the label");
    expect(offered).toMatch(/<datalist id="place-\d+[-\w]*-choices">.*<option value="Corvallis" label="town"/);
    // That a printed sample's pencil goes is the Samples table's rule, held in samples-table-columns.test.ts.
  });

  it("never leaves a value cell empty", async () => {
    const { app, conn } = await qcApp();
    await conn.run(`UPDATE sample SET locality = NULL, county = NULL, state_province = NULL`);
    const body = await (await app.request("/")).text();
    // The Edit column is read aloud, never drawn, and is empty where there is no button.
    expect(body).not.toMatch(/<td( class="(?!actions)[^"]*")?><\/td>/);
    expect(body).toContain(`<span class="visually-hidden">none</span>`);
  });

  it("never says sync, and states the schedule instead of a timestamp", async () => {
    const { app } = await qcApp();
    const body = await (await app.request("/")).text();
    expect(body).toContain("every morning at 2am Pacific");
    expect(body).not.toContain("Data last synced");
    expect(body).not.toMatch(/\bsync\b/i);
  });

  it("stops asking about seasons that have settled, but says they are there", async () => {
    const { app, conn } = await qcApp();
    const body = await (await app.request("/")).text();
    // A-2 is Alice's, flagged, and from two seasons ago: settled (beeline-2c3.24).
    expect(allListed(body)).not.toContain("A-2");
    // Settled is not silent — the count is on the page, with a way to them.
    expect(body).toContain("1 older sample of yours still carries a flag");
    // Exactly what settling removed: this person's own, earlier seasons,
    // flagged — not every flagged sample, and not a remembered staff scope.
    // scope=mine is named rather than left implicit: it is the default only
    // for a volunteer, and for staff parseListingQuery falls back to the
    // remembered scope cookie, so leaving it out sent this link to everyone's
    // flagged samples while the sentence above it said "of yours"
    // (beeline-3kl).
    // A date rather than a season, since the listing has no season control
    // (Peter, 2026-09-16): the last day of the newest settled season.
    const [[through]] = (await rows(conn, "SELECT CAST(active_since - 1 AS TEXT) FROM season")) as [[string]];
    expect(through).toBe(`${SETTLED_SEASON}-12-31`);
    expect(body).toContain(`href="/samples?scope=mine&amp;to=${through}&amp;qc=flagged"`);
    // And the current season is untouched.
    expect(allListed(body)).toContain("A-7");
  });

  it("does not ask for labels from a settled season", async () => {
    // Clean, three specimens, none pinned, from two seasons ago: what a full sync mints
    // from an old observation the old system never recorded. Nothing from a
    // settled season is printed unless staff released it (Peter, 2026-10-14, 2026-11-19), so it is not on the page.
    const { app, conn, alice } = await qcApp();
    await insertCleanSample(conn, {
      collector_id: String(alice),
      sample_number: "'A-3'",
      specimen_count: "3",
      date_start: `DATE '${CURRENT_SEASON - 2}-07-14'`,
      date_end: `DATE '${CURRENT_SEASON - 2}-07-14'`,
    });
    const body = await (await app.request("/")).text();
    expect(allListed(body)).not.toContain("A-3");
    // This season's sample waiting on labels is still there.
    expect(allListed(body)).toContain("A-8");
  });

  it("never shows another collector's findings", async () => {
    const { app } = await qcApp();
    const body = await (await app.request("/")).text();
    expect(body).not.toContain("B-9");
  });

  it("lists the collector's clean samples under Labels on their way, until the labels are mailed", async () => {
    const { app } = await qcApp();
    const body = await (await app.request("/")).text();
    const waiting = section(body, "Labels on their way");
    expect(waiting).toContain("Labels usually print every one to two weeks, and are then mailed to you.");
    expect(listed(waiting).sort()).toEqual(["A-8", "B-11"]);
    expect(waiting).toContain("Finley NWR");
    expect(waiting).toContain("4 ready to print");
    // A-7 is blocked (no locality), so it is in the section for that; B-10 is Bob's.
    expect(allListed(body)).not.toContain("B-10");
    expect(allListed(waiting)).not.toContain("A-7");
  });

  it("counts a printed sample out of the table", async () => {
    const { app, conn, alice } = await qcApp();
    const [[id]] = (await rows(
      conn,
      `SELECT s.entity_id FROM sample s
       JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id
       WHERE pc.person_id = ${alice} AND s.sample_number = 'A-8'`,
    )) as [[number]];
    await conn.run(
      `INSERT INTO specimen (sample_id, specimen_number) VALUES (${id}, 1), (${id}, 2), (${id}, 3), (${id}, 4)`,
    );
    const body = await (await app.request("/")).text();
    expect(allListed(body)).not.toContain("A-8");
  });

  it("keeps a count that fell below the printed labels off the page", async () => {
    const { app, conn, alice } = await qcApp();
    const [[id]] = (await rows(
      conn,
      `SELECT s.entity_id FROM sample s
       JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id
       WHERE pc.person_id = ${alice} AND s.sample_number = 'A-8'`,
    )) as [[number]];
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number) VALUES (${id}, 1), (${id}, 2), (${id}, 3), (${id}, 4)`);
    await conn.run(`UPDATE sample SET specimen_count = 2 WHERE entity_id = ${id}`);
    expect(await rows(conn, `SELECT 1 FROM qc_finding WHERE sample_id = ${id} AND rule_name = 'count_below_printed'`)).toHaveLength(1);
    const body = await (await app.request("/")).text();
    // The volunteer gets two labels to discard, which is not a job (Peter, 2026-09-16).
    expect(allListed(body)).not.toContain("A-8");
  });

  it("shows samples someone else numbered but you also collected", async () => {
    const { app } = await qcApp();
    const body = await (await app.request("/")).text();
    // The clean one is waiting on labels; the broken one needs attention.
    expect(listed(section(body, "Labels on their way"))).toContain("B-11");
    expect(listed(section(body, "No locality"))).toContain("B-12");
    // Bob's solo samples stay his.
    expect(allListed(body)).not.toContain("B-9");
    expect(allListed(body)).not.toContain("B-10");
  });

  it("shows an observation numbered and left at zero as a placeholder", async () => {
    const { app, conn, alice } = await qcApp();
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${alice}, 501, 'alice')`);
    // Alice's, this season, numbered, still 0 — not a sample, and on the page for that reason.
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, latitude, longitude, positional_accuracy, user_id, user_login,
                                      place_guess, sample_number_raw, specimen_count_raw)
       VALUES (777001, DATE '${currentSeasonDate(8, 30)}', 44.5646, -123.262, 8, 501, 'alice', 'Finley NWR, Benton County, OR', '12', '0')`,
    );
    // Somebody else's zero stays theirs.
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw)
       VALUES (777002, DATE '${currentSeasonDate(8, 30)}', 502, 'bob', '99', '0')`,
    );
    // A settled season's zero is not asked about.
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw)
       VALUES (777003, DATE '${SETTLED_SEASON}-08-30', 501, 'alice', '4', '0')`,
    );
    const body = await (await app.request("/")).text();
    const zero = section(body, "Still at 0 specimens");
    expect(headings(body)).toContain("Still at 0 specimens · 1 heads-up");
    expect(listed(zero)).toEqual(["12"]);
    // The note is said once, over the table, of them all.
    expect(zero).toContain("These observations still say 0 specimens");
    // Opens on the observation's edit page, where the count is entered.
    expect(zero).toContain("https://www.inaturalist.org/observations/777001/edit");
    // Its coordinates are true (nothing obscures them), so they show.
    expect(zero).toContain("44.5646, -123.2620");
    // Always 0, so the section has no Specimens column to say so.
    expect(zero).not.toContain("Specimens</th>");
    expect(allListed(body)).not.toContain("99");
    expect(allListed(body)).not.toContain("4");
  });

  it("shows no host for an observation identified as Homo sapiens, as the sample it becomes will have none", async () => {
    // A user's flag on iNaturalist, not a host (beeline-rfkj.11); 43584 is its real id.
    const { app, conn, alice } = await qcApp();
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${alice}, 501, 'alice')`);
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw,
                                      host_taxon_id, host_taxon_name, host_taxon_rank, host_is_tracheophyte)
       VALUES (777001, DATE '${currentSeasonDate(8, 30)}', 501, 'alice', '12', '0', 43584, 'Homo sapiens', 'species', false),
              (777004, DATE '${currentSeasonDate(8, 31)}', 501, 'alice', '13', '0', 47604, 'Rubus', 'genus', true)`,
    );
    const body = await (await app.request("/")).text();
    expect(listed(section(body, "Still at 0 specimens")).sort()).toEqual(["12", "13"]);
    expect(body).not.toContain("Homo sapiens");
    expect(body).toContain("Rubus");
  });

  it("asks about an observation in the project with its sample number left blank", async () => {
    const { app, conn, alice } = await qcApp();
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${alice}, 501, 'alice')`);
    // The shape beeline-a04 found: the field attached and empty, the count
    // blank too, and the number in the notes in the collector's own words.
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, notes, sample_number_field_attached)
       VALUES (778001, DATE '${currentSeasonDate(5, 23)}', 501, 'alice', '1C red cuckoo', true)`,
    );
    // No sample-number field at all: not a collection record, not asked about.
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, notes, sample_number_field_attached)
       VALUES (778002, DATE '${currentSeasonDate(5, 23)}', 501, 'alice', 'Sample 9', false)`,
    );
    // A settled season's is not asked about, like every other row here.
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_field_attached)
       VALUES (778003, DATE '${SETTLED_SEASON}-05-23', 501, 'alice', true)`,
    );
    const body = await (await app.request("/")).text();
    const blank = section(body, "No sample number");
    expect(headings(body)).toContain("No sample number · 1 heads-up");
    expect(blank).toContain(`No number · May 23, ${CURRENT_SEASON}`);
    expect(blank).toContain("https://www.inaturalist.org/observations/778001/edit");
    expect(blank).toContain("with their sample numbers left blank");
    expect(blank).toContain("Your notes say: “1C red cuckoo”.");
    // A blank count is not a zero: the cell says it is not recorded.
    expect(blank).toContain(`<span class="visually-hidden">not recorded</span>`);
    expect(body).not.toContain("observations/778002");
    expect(body).not.toContain("observations/778003");
    // Never parsed: "1C" is not a sample number anybody recorded.
    expect(body).not.toContain("Sample 1C");
  });

  it("says which numbers a day skipped, below the table, and links to that day on iNaturalist", async () => {
    const { app, conn, alice } = await qcApp();
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${alice}, 501, 'alice')`);
    // 1, 2 and 6 on one day: 3 to 5 skipped. A day of 1 and 2 is whole.
    let id = 779000;
    for (const [on, n] of [
      [currentSeasonDate(6, 10), "1"],
      [currentSeasonDate(6, 10), "2"],
      [currentSeasonDate(6, 10), "6"],
      [currentSeasonDate(6, 11), "1"],
      [currentSeasonDate(6, 11), "2"],
    ]) {
      await conn.run(
        `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw,
                                        sample_number_field_attached)
         VALUES (${id++}, DATE '${on}', 501, 'alice', '${n}', '1', true)`,
      );
    }
    const body = await (await app.request("/")).text();
    expect(body).toContain("Some recent days skip a sample number");
    expect(body).toContain(`Jun 10, ${CURRENT_SEASON}: no samples 3–5`);
    // Everything observed that day, wherever: without place_id=any,
    // iNaturalist narrows the list to the viewer's home place.
    expect(body).toContain(
      `https://www.inaturalist.org/observations?user_id=alice&amp;on=${currentSeasonDate(6, 10)}&amp;place_id=any&amp;verifiable=any`,
    );
    expect(body).not.toContain(`Jun 11, ${CURRENT_SEASON}: no`);
  });

  it("thanks a clean record and still links onward", async () => {
    const { app, conn, alice, bob } = await qcApp();
    // Repair Alice's sample; Bob's stays broken and must not spoil her all-clear.
    await conn.run(`UPDATE sample SET locality = 'Corvallis', county = 'BentonCo'
                    WHERE entity_id IN (SELECT sample_id FROM sample_collector WHERE person_id = ${alice})`);
    expect(await rows(conn, `SELECT * FROM qc_finding f
                             JOIN sample_primary_collector pc ON pc.sample_id = f.sample_id
                             WHERE pc.person_id = ${alice}`)).toHaveLength(0);
    void bob;
    const body = await (await app.request("/")).text();
    // Nothing flagged — but the repaired sample is now waiting, so its section stays.
    // Four samples' labels: A-8's 4, B-11's 2, and 3 each for A-7 and B-12.
    expect(headings(body)).toEqual(["Labels on their way · 12"]);
    expect(allListed(body)).toContain("A-7");
    // Print everything and the table goes, with thanks.
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number)
                    SELECT s.entity_id, 1 FROM sample s JOIN sample_collector c ON c.sample_id = s.entity_id WHERE c.person_id = ${alice}`);
    await conn.run(`UPDATE sample SET specimen_count = 1 WHERE entity_id IN (SELECT sample_id FROM sample_collector WHERE person_id = ${alice})`);
    const clean = await (await app.request("/")).text();
    expect(clean).toContain("None of your recent samples need attention");
    expect(clean).not.toContain("<table");
  });
});
