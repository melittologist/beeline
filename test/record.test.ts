import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { ACTING_COOKIE } from "../src/app/acting.js";
import { determinationHistory, visibleFindings, visibleHistory, type RecordFinding, type SampleDetail } from "../src/app/record.js";
import type { SampleChange } from "../src/sample-change.js";
import { refreshPlantCommonNames } from "../src/plant-common-names.js";
import { createMemoryDb, insertCleanSample, scratchPaths, setMethodText } from "./helpers.js";
import { en } from "../src/app/messages/en.js";

/**
 * The record pages (beeline-2c3.34).
 *
 * `determination` is append-only and `determination_of_record` is a view, so
 * the thing worth testing is not that a name renders — the listing already
 * did that — but that the *history* survives the trip to the screen: three
 * events all present, the record marked, and the record marked correctly
 * when it is not the newest, which is the case the flattened read cannot
 * express and the one a volunteer will actually meet.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const person = async (conn: Awaited<ReturnType<typeof createMemoryDb>>["conn"], name: string) => {
  const [given, family] = name.split(" ");
  const [[id]] = (await (
    await conn.run(
      `INSERT INTO person (display_name, given_name, family_name)
       VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`,
    )
  ).getRows()) as [[number]];
  return id;
};

const firstId = async (conn: Awaited<ReturnType<typeof createMemoryDb>>["conn"], sql: string) => {
  const [[id]] = (await (await conn.run(sql)).getRows()) as [[number]];
  return id;
};

/**
 * One specimen with an argument behind it: a volunteer's genus, an expert's
 * species two years later, and a volunteer's third opinion after that. The
 * record is the middle one — latest expert, else latest of any kind — which
 * is exactly the state a single determination cell cannot show.
 */
async function recordApp(signedInAs: "alice" | "bob" | "staffer" = "alice") {
  const { instance, conn } = await createMemoryDb();
  const alice = await person(conn, "Alice Adams");
  const bob = await person(conn, "Bob Barnes");
  const staffer = await person(conn, "Sam Staff");
  const ellen = await person(conn, "Ellen Expert");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staffer})`);

  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('genus', 'Bombus'), ('genus', 'Andrena')`);
  await conn.run(
    `INSERT INTO animal (rank, scientific_name, parent_id, authorship)
     SELECT 'species', 'Bombus vosnesenskii', entity_id, 'Radoszkowski, 1862'
     FROM animal WHERE scientific_name = 'Bombus'`,
  );

  // Alice's sample: iNat-backed, taxon-obscured upstream but with true
  // coordinates here, and an elevation that knows which tile it came from.
  const aliceSample = await insertCleanSample(conn, {
    collector_id: String(alice),
    atlas_id: `(SELECT entity_id FROM program WHERE code = 'OBA')`,
    sample_number: "'A-1'",
    specimen_count: "2",
    inat_observation_id: "998877",
    taxon_geoprivacy: "'obscured'",
    protocol: "'net'",
  });
  // Bob's, with nothing of Alice's in it: somebody else's record, to her.
  const bobSample = await insertCleanSample(conn, {
    collector_id: String(bob),
    sample_number: "'B-1'",
    locality: "'Bellingham'",
    state_province: "'WA'",
  });

  await conn.run(
    `INSERT INTO specimen (sample_id, specimen_number, field_number)
     VALUES (${aliceSample}, 1, 'OBA00001'), (${aliceSample}, 2, NULL)`,
  );
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${bobSample}, 1, 'WABA0001')`);
  const specimen = await firstId(conn, `SELECT entity_id FROM specimen WHERE field_number = 'OBA00001'`);
  const unnumbered = await firstId(
    conn,
    `SELECT entity_id FROM specimen WHERE sample_id = ${aliceSample} AND specimen_number = 2`,
  );
  const bobSpecimen = await firstId(conn, `SELECT entity_id FROM specimen WHERE field_number = 'WABA0001'`);

  const animal = (name: string) => `(SELECT entity_id FROM animal WHERE scientific_name = '${name}')`;
  await conn.run(
    `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id,
                                verbatim_identification, recorded_at, determined_on, sex)
     VALUES (${specimen}, ${animal("Bombus")}, false, 'legacy_import', ${alice},
             'Bombus sp.', TIMESTAMPTZ '2024-03-11 09:00:00Z', DATE '2024-03-10', 'female')`,
  );
  await conn.run(
    `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_id,
                                qualifier, verbatim_identification, recorded_at, determined_on, notes)
     VALUES (${specimen}, ${animal("Bombus vosnesenskii")}, true, 'ecdysis_import', ${ellen},
             'cf.', 'Bombus cf. vosnesenskii', TIMESTAMPTZ '2025-05-02 09:00:00Z', DATE '2025-04-28',
             'Wing venation checked under scope.')`,
  );
  // Newest, and deliberately not the record: an expert stands until another
  // expert revises. This is the pair the specimen listing cannot show.
  await conn.run(
    `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name,
                                verbatim_identification, recorded_at)
     VALUES (${specimen}, ${animal("Andrena")}, false, 'in_app', 'A Volunteer',
             'Andrena', TIMESTAMPTZ '2026-08-01 09:00:00Z')`,
  );

  const people = { alice, bob, staffer };
  const db = createKysely(instance);
  const app = createApp({
    ...(await scratchPaths()),
    db,
    // Sandbox, not development: development makes everyone an admin, and the
    // reach gate is half of what these tests are about.
    // With a feedback address, as deployed: the header then carries a mailto
    // that names the page and the time, which the not-found test must see past.
    config: { environment: "sandbox" as const, origin: "http://localhost:3054", feedbackEmail: "staff@example.org" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: people[signedInAs], login: signedInAs, iconUrl: null }),
  });
  return { app, db, conn, aliceSample, bobSample, specimen, unnumbered, bobSpecimen, ...people };
}

const get = async (app: Awaited<ReturnType<typeof recordApp>>["app"], path: string, init?: RequestInit) => {
  const res = await app.request(path, init);
  expect(res.status, path).toBe(200);
  return res.text();
};

describe("the determination history", () => {
  it("keeps every event, newest first, rather than the name in use", async () => {
    const { db, specimen } = await recordApp();
    const events = await determinationHistory(db, specimen);
    expect(events.map((e) => e.scientific_name)).toEqual(["Andrena", "Bombus vosnesenskii", "Bombus"]);
    // The record is the expert's, two years old and one event down.
    expect(events.map((e) => e.of_record)).toEqual([false, true, false]);
    expect(events[1]!.channel).toBe("ecdysis_import");
  });

  it("renders all three on the specimen page, with the record marked", async () => {
    const { app, specimen } = await recordApp();
    const body = await get(app, `/specimens/${specimen}`);
    // TaxonName sets the parts, so the binomial is not one string in the
    // markup — the epithet and its qualifier are.
    expect(body).toContain("<i>vosnesenskii</i>");
    expect(body).toContain("<i>Andrena</i>");
    expect(body).toContain(`>${en.record.determinations.ofRecord}<`);
    // Who, and through which channel — none of which reaches the listing.
    expect(body).toContain("Ellen Expert");
    expect(body).toContain("imported from Ecdysis");
    expect(body).toContain("entered here");
    expect(body).toContain("Wing venation checked under scope.");
  });

  it("shows a determination dated only to the year as the year (beeline-9ut)", async () => {
    const { app, conn, specimen } = await recordApp();
    await conn.run(`UPDATE determination SET determined_on = DATE '2025-01-01', determined_on_precision = 'year' WHERE specimen_id = ${specimen} AND is_expert`);
    const body = await get(app, `/specimens/${specimen}`);
    expect(body).toContain(`<td class="align-date">2025</td>`);
    expect(body).not.toContain("Jan 1, 2025");
  });

  it("says why the record is not the newest entry", async () => {
    const { app, specimen } = await recordApp();
    const body = await get(app, `/specimens/${specimen}`);
    expect(body).toContain("stays current until another expert revises it");
  });

  it("keeps that explanation off a specimen whose newest entry is the record", async () => {
    const { app, conn, specimen } = await recordApp();
    // Retire the third opinion; the expert's is then both newest and record.
    await conn.run(`DELETE FROM determination WHERE specimen_id = ${specimen} AND is_expert = false AND channel = 'in_app'`);
    const body = await get(app, `/specimens/${specimen}`);
    expect(body).toContain(`>${en.record.determinations.ofRecord}<`);
    expect(body).not.toContain("does not replace it");
  });

  it("says why the record is not the newest entry when the newest one is the old Beeline's outranked volunteer name", async () => {
    const { app, conn, aliceSample } = await recordApp();
    const [[spec]] = (await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${aliceSample}, 77, 'OBA00077') RETURNING entity_id`).then((r) => r.getRows())) as [[number]];
    const add = (name: string, expert: boolean, at: string) =>
      conn.run(
        `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, verbatim_identification, recorded_at)
         SELECT ${spec}, entity_id, ${expert}, 'legacy_import', '${name}', TIMESTAMPTZ '${at}' FROM animal WHERE scientific_name = '${name}'`,
      );
    // The old Beeline's expert-field name, then its volunteer-field name, recorded later only because of the import order.
    await add("Bombus", true, "2024-01-01 09:00:00Z");
    await add("Andrena", false, "2024-01-02 09:00:00Z");
    const body = await get(app, `/specimens/${spec}`);
    expect(body).toContain("stays current until another expert revises it");
  });

  it("says what became of the pin where a staff inventory has said, and nothing where none has (beeline-fud5)", async () => {
    const { app, conn, specimen } = await recordApp();
    expect(await get(app, `/specimens/${specimen}`)).not.toContain("Stated by");
    await conn.run(
      `INSERT INTO specimen_disposition (specimen_id, disposition, remarks, stated_by, stated_on, source)
       VALUES (${specimen}, 'missing', 'LOST SPECIMEN: No specimen in complete OR inventory.', 'Inez Inventory', DATE '2026-11-03', 'inventory.xlsx')`,
    );
    const body = await get(app, `/specimens/${specimen}`);
    expect(body).toContain("Missing: no pin with this label was found");
    expect(body).toContain("LOST SPECIMEN: No specimen in complete OR inventory.");
    expect(body).toContain("Stated by Inez Inventory, Nov 3, 2026.");
    // A remark that says nothing about the pin has no state to show.
    await conn.run(`UPDATE specimen_disposition SET disposition = NULL, remarks = 'PRINT REQUIRED: Generate label.' WHERE specimen_id = ${specimen}`);
    const later = await get(app, `/specimens/${specimen}`);
    expect(later).toContain("PRINT REQUIRED: Generate label.");
    expect(later).not.toContain("Where it is");
  });

  it("shows the name as the source wrote it, which reached no screen before", async () => {
    const { app, specimen } = await recordApp();
    const body = await get(app, `/specimens/${specimen}`);
    // 'Bombus sp.' resolved to the bare genus; the string is the only record
    // of what was actually said once staging is frozen (schema/040).
    expect(body).toContain("Bombus sp.");
  });

  it("says so plainly when nobody has identified the specimen", async () => {
    const { app, unnumbered } = await recordApp();
    const body = await get(app, `/specimens/${unnumbered}`);
    expect(body).toContain("Nobody has identified this specimen yet");
    // And it is still addressable, by its place in the sample.
    expect(body).toContain("Specimen 2 of sample A-1");
  });
});

describe("the sample page", () => {
  it("carries the coordinates with their provenance and the observation's geoprivacy", async () => {
    const { app, aliceSample } = await recordApp();
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain("44.5646, -123.262");
    expect(body).toContain("which shows them publicly as they are");
    // Taxon-driven obscuring is not something the observer did, and the copy
    // has to say which it is.
    expect(body).toContain("because its host plant is rare");
    // ...and not as something the observer chose, which is the other reason
    // coordinates get obscured and a different thing to tell someone.
    expect(body).not.toContain("You set this observation");
  });

  it("says what the public sees only where that differs from the true coordinates", async () => {
    // The row used to render on every sample, with an "open" line saying
    // nothing was obscured. Redundant beside Source, which already says
    // iNaturalist publishes them as they are — and nonsense on the 6,365
    // samples that carry coordinates and no observation at all, which were
    // told that nothing about "this observation" was obscured.
    const { app, conn, aliceSample } = await recordApp();
    await conn.run(
      `UPDATE sample SET geoprivacy = NULL, taxon_geoprivacy = NULL WHERE entity_id = ${aliceSample}`,
    );
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).not.toContain("Public coordinates");
    // The coordinates and where they came from stay: those are facts about
    // the sample rather than about what iNaturalist shows.
    expect(body).toContain("44.5646, -123.262");
    expect(body).toContain("Source");

    // A sample with no observation cannot carry geoprivacy either, so it
    // takes the same path — which is the case that prompted this.
    const { app: legacy, conn: conn2, aliceSample: a2 } = await recordApp();
    await conn2.run(
      `UPDATE sample SET inat_observation_id = NULL, geoprivacy = NULL, taxon_geoprivacy = NULL
       WHERE entity_id = ${a2}`,
    );
    expect(await get(legacy, `/samples/${a2}`)).not.toContain("this observation");
  });

  it("shows what the observation says about the place, since nothing else does", async () => {
    // The observation is not listed anywhere on the site, so the string a
    // record was derived from is otherwise invisible — and where a locality
    // was refused for being too coarse, it is exactly the string the
    // volunteer has to go and fix upstream (Peter, 2026-08-29).
    const { app, conn, aliceSample } = await recordApp();
    await conn.run(
      `INSERT INTO observation_field (inat_id, place_guess) VALUES (998877, 'Verlot, WA, US')`,
    );
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain("Recorded in iNaturalist as");
    expect(body).toContain("Verlot, WA, US");

    // A sample with no observation has no verbatim to show, and says nothing
    // rather than showing an empty row.
    const { app: legacy, conn: c2, aliceSample: a2 } = await recordApp();
    await conn.run.call(c2, `UPDATE sample SET inat_observation_id = NULL WHERE entity_id = ${a2}`);
    expect(await get(legacy, `/samples/${a2}`)).not.toContain("Recorded in iNaturalist as");
  });

  it("changes the place from a pencil on its row, offering the names from the coordinates and why (beeline-8w8n)", async () => {
    const { app, conn, alice } = await recordApp();
    // Nothing printed yet: no specimen rows. With an observation, so its
    // collector has iNaturalist's name to go back to as well.
    const unprinted = await insertCleanSample(conn, { collector_id: String(alice), sample_number: "'A-2'", inat_observation_id: "554433" });
    await conn.run(
      `INSERT INTO sample_locality_candidate (sample_id, rank, locality, basis, latitude, longitude, gazetteer_build, rule_version, derived_at)
       SELECT sample_id, 1, 'Finley NWR', 'refuge', latitude, longitude, 'test', 1, current_timestamp
       FROM sample_location WHERE sample_id = ${unprinted}`,
    );
    const body = await get(app, `/samples/${unprinted}`);
    const t = en.listings.samples.placeEdit;
    expect(body).toContain(`aria-label="${t.open("A-2")}"`);
    expect(body).toContain(`action="/samples/${unprinted}/place"`);
    expect(body).toContain(`<input type="hidden" name="back" value="/samples/${unprinted}"/>`);
    expect(body).toContain(`<option value="Finley NWR" label="${t.noteBasis.refuge}"`);
    // A collector chooses among the names offered; only staff write one in.
    expect(body).not.toContain(`<beeline-combobox free="">`);
    // The suggestion is no longer a line of its own under the place.
    expect(body).not.toContain(en.suggestedLocality.lead);
    // Named for a point the sample no longer has: not offered.
    await conn.run(`UPDATE sample_location SET latitude = latitude + 0.01 WHERE sample_id = ${unprinted}`);
    expect(await get(app, `/samples/${unprinted}`)).not.toContain("Finley NWR");
  });

  it("offers staff a box to write any locality in, and nobody else's sample to anyone else", async () => {
    for (const [reader, offered] of [["staffer", true], ["bob", false]] as const) {
      const { app, conn, alice } = await recordApp(reader);
      const unprinted = await insertCleanSample(conn, { collector_id: String(alice), sample_number: "'A-2'", inat_observation_id: "554433" });
      const body = await get(app, `/samples/${unprinted}`);
      expect(body.includes(`/samples/${unprinted}/place`), reader).toBe(offered);
      expect(body.includes(`<beeline-combobox free="">`), reader).toBe(offered);
    }
  });

  it("offers the collector no pencil on a printed sample, and staff one that says the labels keep the old name", async () => {
    // A-1 has specimen rows from the legacy import, so its labels are on paper
    // and its locality no longer follows iNaturalist.
    const { app, aliceSample } = await recordApp("alice");
    expect(await get(app, `/samples/${aliceSample}`)).not.toContain(`/samples/${aliceSample}/place`);
    // Staff correct the record before a reprint, as the staff locality form let them.
    const { app: staff, aliceSample: a2 } = await recordApp("staffer");
    const page = await get(staff, `/samples/${a2}`);
    expect(page).toContain(`/samples/${a2}/place`);
    expect(page).toContain(en.listings.samples.placeEdit.printed.replaceAll("'", "&#39;"));
  });

  it("tells staff and the collector alike that a specimen's waiting reprint is going to someone else", async () => {
    for (const [reader, told] of [["staffer", true], ["alice", true]] as const) {
      const { app, conn, aliceSample, specimen, alice, bob, staffer } = await recordApp(reader);
      const ask = (to: number) =>
        conn.run(`INSERT INTO reprint_request (specimen_id, requested_by, send_to_person_id) VALUES (${specimen}, ${staffer}, ${to})`);
      await ask(bob);
      const going = await get(app, `/samples/${aliceSample}`);
      expect(going.includes(en.record.sample.specimens.label.reprintGoingTo("Bob Barnes")), reader).toBe(told);
      // It is not called a reprint requested, which would suggest it is coming to the collector.
      expect(going.includes(en.record.sample.specimens.label.reprintRequested), reader).toBe(false);
      // Sent to the collector, it is a reprint requested, as ever.
      await conn.run(`DELETE FROM reprint_request`);
      await ask(alice);
      const ours = await get(app, `/samples/${aliceSample}`);
      expect(ours).toContain(en.record.sample.specimens.label.reprintRequested);
      expect(ours).not.toContain("reprint going to");
    }
  });

  it("names the recipient of the waiting reprint, not of an older label going elsewhere, when the waiting one goes to the collector", async () => {
    const { app, conn, aliceSample, specimen, alice, bob, staffer } = await recordApp("alice");
    // A label going to Bob has printed but not been mailed.
    await conn.run(`INSERT INTO reprint_request (specimen_id, requested_by, send_to_person_id) VALUES (${specimen}, ${staffer}, ${bob})`);
    await conn.run(`INSERT INTO print_run (prepared_by) VALUES (${staffer})`);
    await conn.run(
      `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text,
                                  method_text, number_text, latitude, longitude, date_start, date_end, reprint_request_id)
       SELECT (SELECT max(entity_id) FROM print_run), ${specimen}, 1, 0, 'l', 'c', 'd', 'c', 'm', 'OBA00001', 46.0646, -118.343, s.date_start, s.date_end,
              (SELECT max(entity_id) FROM reprint_request)
       FROM sample s WHERE s.entity_id = ${aliceSample}`,
    );
    expect(await get(app, `/samples/${aliceSample}`)).toContain(en.record.sample.specimens.label.reprintGoingTo("Bob Barnes"));
    // A new reprint, for the collector, is now the one waiting: the page no longer says it goes to Bob.
    await conn.run(`INSERT INTO reprint_request (specimen_id, requested_by, send_to_person_id) VALUES (${specimen}, ${staffer}, ${alice})`);
    const page = await get(app, `/samples/${aliceSample}`);
    expect(page).toContain(en.record.sample.specimens.label.reprintRequested);
    expect(page).not.toContain("reprint going to");
  });

  it("says Method once, adding the protocol only where it says more than the kind", async () => {
    const { app, conn, aliceSample } = await recordApp();
    await conn.run(`UPDATE sample SET protocol = 'aerial net' WHERE entity_id = ${aliceSample}`);
    const net = await get(app, `/samples/${aliceSample}`);
    expect(net).toContain(en.record.sample.methodNet);
    expect(net).not.toContain("aerial net");
    await conn.run(`UPDATE sample SET kind = 'trap', protocol = 'blue vane trap' WHERE entity_id = ${aliceSample}`);
    expect(await get(app, `/samples/${aliceSample}`)).toContain(" · blue vane trap");
  });

  it("names the program, an atlas's mark at the top, and Master Melittology outside every atlas", async () => {
    const { app, aliceSample, bobSample } = await recordApp();
    const oba = await get(app, `/samples/${aliceSample}`);
    expect(oba).toContain(`<a href="/programs/OBA">Oregon Bee Atlas</a>`);
    expect(oba).toContain(`class="atlas-mark"`);
    // B-1 has no atlas: it was collected for the program itself, which has no mark.
    const mm = await get(app, `/samples/${bobSample}`);
    expect(mm).toContain(`<a href="/programs/MM">Master Melittology</a>`);
    expect(mm).not.toContain(`class="atlas-mark"`);
  });

  it("shows the observer's own notes, as text and never as markup", async () => {
    // Where no observation field held what the collector had to say: the
    // plant's condition, the weather, why a count is odd (beeline-hza). The
    // text is whatever they typed, and iNaturalist lets them type markdown
    // and HTML — so what is shown is the characters, escaped, rather than a
    // bold word and a live link on a page the record is read from.
    const { app, conn, aliceSample } = await recordApp();
    await conn.run(
      `INSERT INTO observation_field (inat_id, notes)
       VALUES (998877, 'Two queens on <b>Salvia</b>; second net pass & short of light.')`,
    );
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain("Notes");
    expect(body).toContain("Two queens on &lt;b&gt;Salvia&lt;/b&gt;; second net pass &amp; short of light.");
    expect(body).not.toContain("<b>Salvia</b>");
  });

  it("gives an observation with no notes no row at all, since most have none", async () => {
    // An absence is worth words only where it tells the reader something
    // (components/text.tsx), and "this volunteer typed nothing" does not.
    const { app, conn, aliceSample } = await recordApp();
    await conn.run(`INSERT INTO observation_field (inat_id, notes) VALUES (998877, NULL)`);
    expect(await get(app, `/samples/${aliceSample}`)).not.toContain("Notes");
  });

  it("prints the floral host as a scientific name, italicised from its rank", async () => {
    // Names are derived, never typed: TaxonName reads the RANK because the
    // string cannot be read for it. 'Onagraceae' (family) and 'Chamaenerion'
    // (genus) are both one word and only the second is italic, and ~1,500 of
    // the corpus's 60,196 hosts sit at tribe, family, subfamily or subtribe.
    const { app, conn, aliceSample } = await recordApp();
    await conn.run(
      `UPDATE sample SET host_name_as_observed = 'Chamaenerion angustifolium', host_rank = 'species'
       WHERE entity_id = ${aliceSample}`,
    );
    // Each word is wrapped on its own, which is how TaxonName renders.
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain("<i>Chamaenerion</i>");
    expect(body).toContain("<i>angustifolium</i>");

    // A rank above genus is upright, which is the case a word count gets
    // wrong: this name is one word, exactly like a genus.
    const { app: fam, conn: c2, aliceSample: a2 } = await recordApp();
    await conn.run.call(c2, `UPDATE sample SET host_name_as_observed = 'Onagraceae', host_rank = 'family'
       WHERE entity_id = ${a2}`);
    const famBody = await get(fam, `/samples/${a2}`);
    expect(famBody).toContain("Onagraceae");
    expect(famBody).not.toContain("<i>Onagraceae</i>");

    // 4,186 hosts have no rank the store can know — the legacy import, and
    // observations no longer in the corpus. Upright is the honest answer.
    const { app: bare, conn: c3, aliceSample: a3 } = await recordApp();
    await conn.run.call(c3, `UPDATE sample SET host_name_as_observed = 'Grindelia hirsutula', host_rank = NULL
       WHERE entity_id = ${a3}`);
    const bareBody = await get(bare, `/samples/${a3}`);
    expect(bareBody).toContain("Grindelia hirsutula");
    expect(bareBody).not.toContain("<i>Grindelia hirsutula</i>");
  });

  it("names the tile an elevation was read from", async () => {
    const { app, aliceSample } = await recordApp();
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain("72 m");
    expect(body).toContain("N44_W124_1arc_v3.tif");
  });

  it("lists its specimens and links each one to its own page", async () => {
    const { app, aliceSample, specimen } = await recordApp();
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain("OBA00001");
    expect(body).toContain(`/specimens/${specimen}`);
    // The working count and the printed rows agree here; when they do, the
    // page does not explain a discrepancy it does not have.
    expect(body).not.toContain("printed labels so far");
  });

  it("says when the count and the printed specimens disagree", async () => {
    const { app, conn, aliceSample } = await recordApp();
    await conn.run(`UPDATE sample SET specimen_count = 9 WHERE entity_id = ${aliceSample}`);
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain("printed labels so far");
  });

  it("answers 'why will this not print' with the same words the QC home uses", async () => {
    const { app, conn, aliceSample } = await recordApp();
    await conn.run(`UPDATE sample SET locality = NULL WHERE entity_id = ${aliceSample}`);
    const sampleBody = await get(app, `/samples/${aliceSample}`);
    expect(sampleBody).toContain("A field the label needs is empty");
    // The specimen page carries its sample's flags as the listing's chips,
    // after the sample's name, and no Flags card of the sample's own: a
    // determiner asked to name an insect should see that its record cannot
    // print, and the sample page says the rest (beeline-8w8n).
    const { app: unflagged, specimen } = await recordApp();
    const clean = await get(unflagged, `/specimens/${specimen}`);
    expect(clean).not.toContain(`class="flag-chips"`);
    expect(clean).not.toContain(en.record.sample.flags.heading);
    const { app: flagged, conn: conn2, aliceSample: a2, specimen: s2 } = await recordApp();
    await conn2.run(`UPDATE sample SET locality = NULL WHERE entity_id = ${a2}`);
    const chips = await get(flagged, `/specimens/${s2}`);
    expect(chips).toContain(`<summary class="chip blocking"`);
    expect(chips).toContain(en.listings.status.flagMissing.locality);
    expect(chips).not.toContain(`<h2>${en.record.sample.flags.heading}</h2>`);
  });
});

/**
 * The floral host as iNaturalist knows it now (schema/113, schema/068, schema/116,
 * beeline-rfkj.3). The sample stores the taxon id it was given and the name
 * as observed; the page reads what iNaturalist calls that taxon today. The
 * taxa are synthetic, with the ids of the real cases where there is one
 * (322554 replaced by 79294, 1588297 split in three).
 */
describe("the floral host on the sample page", () => {
  type Taxon = { id: number; name: string; rank: string; active: boolean; parent?: number; replacedBy?: number[]; oregon?: string | null };

  async function withHost(
    host: { id: number | null; name: string; rank: string },
    taxa: Taxon[],
    listed: Array<[scientific: string, common: string, id: number]> = [],
    /** Lookups of a host's name, as the plant names job stores iNaturalist's answer: the normalised name came to the hit, by its own name. */
    lookups: Array<[nameKey: string, id: number, hitName: string]> = [],
    /** The sample's method, where the test needs one. */
    protocol?: string,
    /** Which page to read; the specimen's prints the common name, the sample's keeps it in the tooltip. */
    page: "sample" | "specimen" = "sample",
  ) {
    const t = await recordApp();
    if (protocol !== undefined) await setMethodText(t.conn, `entity_id = ${t.aliceSample}`, protocol);
    for (const [key, id, hitName] of lookups) {
      await t.conn.run("INSERT INTO plant_name_lookup (name_key, expected_rank, total_results, read_in_full) VALUES ($1, 'species', 1, true)", [key]);
      await t.conn.run("INSERT INTO plant_name_lookup_hit VALUES ($1, 'species', $2, $3, 'species', true, $3)", [key, id, hitName]);
    }
    const byId = new Map(taxa.map((x) => [x.id, x]));
    for (const x of taxa) {
      await t.conn.run(
        `INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, parent_id, is_active, preferred_common_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [x.id, x.name, x.rank, x.rank === "genus" ? 20 : x.rank === "family" ? 30 : 10, x.parent ?? null, x.active, x.oregon ?? null],
      );
      for (const r of x.replacedBy ?? []) await t.conn.run("INSERT INTO inat_taxon_replacement VALUES ($1, $2)", [x.id, r]);
      let depth = 0;
      for (let at: Taxon | undefined = x; at; at = at.parent === undefined ? undefined : byId.get(at.parent)) {
        await t.conn.run("INSERT INTO inat_taxon_ancestor VALUES ($1, $2, $3)", [x.id, at.id, depth++]);
      }
    }
    for (const [scientific, common, id] of listed) {
      await t.conn.run("INSERT INTO plant_list_entry (list_key, scientific_name, rank, common_name) VALUES ('old-beeline', $1, 'Species', $2)", [scientific, common]);
      await t.conn.run("INSERT INTO plant_name_lookup (name_key, expected_rank, total_results, read_in_full) VALUES ($1, 'species', 1, true)", [scientific.toLowerCase()]);
      await t.conn.run("INSERT INTO plant_name_lookup_hit VALUES ($1, 'species', $2, $3, 'species', true, $3)", [scientific.toLowerCase(), id, scientific]);
    }
    await t.conn.run(
      `UPDATE sample SET host_inat_taxon_id = ${host.id === null ? "NULL" : host.id}, host_name_as_observed = '${host.name}', host_rank = '${host.rank}'
       WHERE entity_id = ${t.aliceSample}`,
    );
    // After the host is set: a host with a name and no id is read through the copy of the taxon its name
    // comes to, which the refresh fills from the samples' host names as they stand (beeline-rfkj.5).
    await refreshPlantCommonNames(t.conn);
    return get(t.app, page === "sample" ? `/samples/${t.aliceSample}` : `/specimens/${t.specimen}`);
  }

  const family: Taxon = { id: 100, name: "Familia alpha", rank: "family", active: true };
  const alpha: Taxon = { id: 110, name: "Alpha", rank: "genus", active: true, parent: 100 };
  const beta: Taxon = { id: 111, name: "Beta", rank: "genus", active: true, parent: 100 };
  const species = (id: number, name: string, parent: Taxon, over: Partial<Taxon> = {}): Taxon => ({ id, name, rank: "species", active: true, parent: parent.id, ...over });
  const lineage = [family, alpha, beta];
  /** The row of the page that holds the host, up to the next row. */
  const hostRow = (body: string) => body.slice(body.indexOf("Floral host"), body.indexOf("iNaturalist observation", body.indexOf("Floral host")));
  /** What the host says under its scientific name, one entry for each line, as markup. */
  const lines = (row: string) => [...row.matchAll(/<p class="meta">(.*?)<\/p>/g)].map((m) => m[1]);
  /** The host's own line: everything in its value before the first line under it. */
  const firstLine = (row: string) => row.match(/<dd[^>]*>(.*?)(?=<p class="meta">|<\/dd>)/)?.[1];
  /** A scientific name, as TaxonName sets it, with no common name. */
  const NAME = (inner: string) => `<span class="taxon">${inner}</span>`;
  /**
   * A scientific name with its common name in the title of the name and on a quiet line under it. There is no
   * hidden copy, so a screen reader reads the common name once (beeline-h0hs).
   */
  const NAMED = (inner: string, common: string) =>
    `<span class="taxon" title="${common}">${inner}</span><p class="quiet">${common}</p>`;
  const NOW = (name: string) => `now <span class="taxon">${name}</span> on iNaturalist`;

  it("calls a trap's plant a plant near the trap, never a floral host (beeline-vjqy)", async () => {
    const taxa = [...lineage, species(1, "Alpha one", alpha)];
    const trapped = await withHost({ id: 1, name: "Alpha one", rank: "species" }, taxa, [], [], "pan traps");
    expect(trapped).toContain(en.record.sample.plantNearTrap);
    expect(trapped).not.toContain(en.record.sample.host);
    const netted = await withHost({ id: 1, name: "Alpha one", rank: "species" }, taxa, [], [], "aerial net");
    expect(netted).toContain(en.record.sample.host);
    expect(netted).not.toContain(en.record.sample.plantNearTrap);
  });

  it("puts the list's common name in the tooltip and on a quiet line, and shows nothing else", async () => {
    const row = hostRow(await withHost({ id: 1, name: "Alpha one", rank: "species" }, [...lineage, species(1, "Alpha one", alpha, { oregon: "iNaturalist's name" })], [["Alpha one", "listed one, other name", 1]]));
    expect(firstLine(row)).toBe(NAMED("<i>Alpha</i> <i>one</i>", "listed one"));
    expect(row).not.toContain("other name");
    expect(lines(row)).toEqual([]);
  });

  it("prints the common name once on the sample and the specimen page, and no line where there is none (beeline-h0hs)", async () => {
    const taxa = [...lineage, species(1, "Alpha one", alpha, { oregon: "alpha plant" })];
    for (const page of ["sample", "specimen"] as const) {
      const row = hostRow(await withHost({ id: 1, name: "Alpha one", rank: "species" }, taxa, [], [], undefined, page));
      // The title stays; the hidden copy goes, since the text is on the screen.
      expect(row, page).toContain(`<span class="taxon" title="alpha plant"><i>Alpha</i> <i>one</i></span><p class="quiet">alpha plant</p>`);
      expect(row, page).not.toContain("visually-hidden");
      expect(row.split("alpha plant").length - 1, page).toBe(2);
      const none = hostRow(await withHost({ id: 1, name: "Alpha one", rank: "species" }, [...lineage, species(1, "Alpha one", alpha)], [], [], undefined, page));
      expect(none, page).not.toContain(`class="quiet"`);
      expect(none, page).not.toContain("title=");
    }
  });

  it("shows iNaturalist's name for Oregon where the list has none", async () => {
    const row = hostRow(await withHost({ id: 1, name: "Alpha one", rank: "species" }, [...lineage, species(1, "Alpha one", alpha, { oregon: "alpha plant" })]));
    expect(firstLine(row)).toBe(NAMED("<i>Alpha</i> <i>one</i>", "alpha plant"));
    expect(row).not.toContain("visually-hidden");
    expect(lines(row)).toEqual([]);
  });

  it("shows the scientific name alone, with no tooltip, for a host with no common name at all", async () => {
    const row = hostRow(await withHost({ id: 1, name: "Alpha one", rank: "species" }, [...lineage, species(1, "Alpha one", alpha)]));
    expect(firstLine(row)).toBe(NAME("<i>Alpha</i> <i>one</i>"));
    expect(row).not.toContain("title=");
    expect(row).not.toContain("visually-hidden");
    expect(lines(row)).toEqual([]);
  });

  it("says what iNaturalist calls a replaced host now, directly under its name, whose tooltip is the common name, the current taxon's", async () => {
    // The stored host is the retired subspecies 322554 and the observer's name for it. Its own Oregon name is
    // not shown: the common name is the current taxon's.
    const row = hostRow(
      await withHost(
        { id: 322554, name: "Alpha oldname", rank: "subspecies" },
        [...lineage, species(79294, "Beta ascendens", beta, { oregon: "western beta" }), species(322554, "Alpha oldname", alpha, { active: false, replacedBy: [79294], oregon: "old alpha" })],
        [["Beta ascendens", "listed beta", 79294]],
      ),
    );
    expect(firstLine(row)).toBe(NAMED("<i>Alpha</i> <i>oldname</i>", "listed beta"));
    expect(row).not.toContain("visually-hidden");
    expect(lines(row)).toEqual([NOW("<i>Beta</i> <i>ascendens</i>")]);
  });

  describe("a host with a name and no id, read through the taxon its name comes to (beeline-rfkj.5)", () => {
    it("has its common name in the tooltip, like a host with an id", async () => {
      const row = hostRow(
        await withHost({ id: null, name: "Alpha one", rank: "species" }, [...lineage, species(1, "Alpha one", alpha, { oregon: "alpha plant" })], [], [["alpha one", 1, "Alpha one"]]),
      );
      expect(firstLine(row)).toBe(NAMED("<i>Alpha</i> <i>one</i>", "alpha plant"));
      expect(lines(row)).toEqual([]);
    });

    it("is not renamed by iNaturalist's spelling of the same name: a hybrid sign, a line break, a case", async () => {
      // Old Beeline writes a hybrid without its sign, as its plant list does (Mentha piperita for Mentha × piperita).
      const taxa = [...lineage, species(2, "Alpha × hybrida", alpha, { oregon: "hybrid alpha" })];
      const row = hostRow(await withHost({ id: null, name: "alpha  Hybrida", rank: "species" }, taxa, [], [["alpha hybrida", 2, "Alpha × hybrida"]]));
      expect(firstLine(row)).toBe(NAMED("<i>alpha</i> <i>Hybrida</i>", "hybrid alpha"));
      expect(lines(row)).toEqual([]);
    });

    it("says what iNaturalist calls it now when the taxon its name came to has since been replaced", async () => {
      const taxa = [...lineage, species(79294, "Beta ascendens", beta), species(322554, "Alpha oldname", alpha, { active: false, replacedBy: [79294] })];
      const row = hostRow(await withHost({ id: null, name: "Alpha oldname", rank: "species" }, taxa, [], [["alpha oldname", 322554, "Alpha oldname"]]));
      expect(lines(row)).toEqual([NOW("<i>Beta</i> <i>ascendens</i>")]);
    });

    it("shows the name alone where the name matched no taxon", async () => {
      const row = hostRow(await withHost({ id: null, name: "Alpha unknown", rank: "species" }, [...lineage], [], [["alpha unknown", 999, "Alpha other"]]));
      expect(firstLine(row)).toBe(NAME("<i>Alpha</i> <i>unknown</i>"));
      expect(lines(row)).toEqual([]);
    });
  });

  it("sets the current name by the current taxon's rank, not the stored one's", async () => {
    // A species replaced by a family-rank taxon is set upright.
    const row = hostRow(await withHost({ id: 5, name: "Alpha five", rank: "species" }, [...lineage, species(5, "Alpha five", alpha, { active: false, replacedBy: [100] })]));
    expect(lines(row)).toEqual([NOW("Familia alpha")]);
  });

  it("follows a chain of replacements to the end, and names the plant at its end", async () => {
    const row = hostRow(
      await withHost({ id: 1, name: "Alpha one", rank: "species" }, [...lineage, species(1, "Alpha one", alpha, { active: false, replacedBy: [2] }), species(2, "Alpha two", alpha, { active: false, replacedBy: [3] }), species(3, "Beta three", beta, { oregon: "three" })]),
    );
    expect(firstLine(row)).toBe(NAMED("<i>Alpha</i> <i>one</i>", "three"));
    expect(lines(row)).toEqual([NOW("<i>Beta</i> <i>three</i>")]);
  });

  it("says nothing about a name where the replacement has the same name, in any case", async () => {
    // A taxon replaced by another that carries the same name (a retired duplicate): "now Alpha one" under
    // "Alpha one" says nothing, so only the common name is shown.
    const same = hostRow(await withHost({ id: 1, name: "Alpha one", rank: "species" }, [...lineage, species(1, "Alpha one", alpha, { active: false, replacedBy: [2] }), species(2, "alpha one", alpha, { oregon: "alpha plant" })]));
    expect(firstLine(same)).toBe(NAMED("<i>Alpha</i> <i>one</i>", "alpha plant"));
    expect(lines(same)).toEqual([]);
    // Nor where the observed name differs from the current name only in case.
    const upper = hostRow(await withHost({ id: 3, name: "ALPHA THREE", rank: "species" }, [...lineage, species(3, "Alpha three", alpha)]));
    expect(lines(upper)).toEqual([]);
  });

  it("says what iNaturalist calls the host now when the taxon was renamed under the same id", async () => {
    // Current, not replaced: the cache has read the new name for the id the sample stores.
    const row = hostRow(await withHost({ id: 4, name: "Alpha oldspelling", rank: "species" }, [...lineage, species(4, "Beta newname", beta, { oregon: "newname plant" })]));
    expect(firstLine(row)).toBe(NAMED("<i>Alpha</i> <i>oldspelling</i>", "newname plant"));
    expect(lines(row)).toEqual([NOW("<i>Beta</i> <i>newname</i>")]);
  });

  it("says a host was split, into which genus when they share one, and sets the genus as a genus", async () => {
    const taxa = [...lineage, species(1588297, "Alpha whole", alpha, { active: false, replacedBy: [11, 12] }), species(11, "Alpha a", alpha), species(12, "Alpha b", alpha)];
    const row = hostRow(await withHost({ id: 1588297, name: "Alpha whole", rank: "species" }, taxa));
    expect(lines(row)).toEqual([`split into several names on iNaturalist, all in the genus <span class="taxon"><i>Alpha</i></span>`]);
  });

  it("says a host was split into several names in one family, and sets the family upright", async () => {
    // The two names are in different genera of one family, so the family is what they share.
    const taxa = [...lineage, species(1, "Alpha whole", alpha, { active: false, replacedBy: [11, 12] }), species(11, "Alpha a", alpha), species(12, "Beta b", beta)];
    const row = hostRow(await withHost({ id: 1, name: "Alpha whole", rank: "species" }, taxa));
    expect(lines(row)).toEqual([`split into several names on iNaturalist, all in the family <span class="taxon">Familia alpha</span>`]);
  });

  it("says a host was split without naming a genus or family when they share none", async () => {
    const other: Taxon = { id: 101, name: "Familia beta", rank: "family", active: true };
    const gamma: Taxon = { id: 112, name: "Gamma", rank: "genus", active: true, parent: 101 };
    const taxa = [...lineage, other, gamma, species(1, "Alpha whole", alpha, { active: false, replacedBy: [11, 12] }), species(11, "Alpha a", alpha), species(12, "Gamma b", gamma)];
    const row = hostRow(await withHost({ id: 1, name: "Alpha whole", rank: "species" }, taxa));
    expect(lines(row)).toEqual(["split into several names on iNaturalist"]);
  });

  it("does not call one replacement beside a dead end a split", async () => {
    const taxa = [...lineage, species(1, "Alpha whole", alpha, { active: false, replacedBy: [11, 12] }), species(11, "Alpha a", alpha), species(12, "Alpha b", alpha, { active: false })];
    const row = hostRow(await withHost({ id: 1, name: "Alpha whole", rank: "species" }, taxa));
    expect(lines(row)).toEqual(["no longer used on iNaturalist"]);
  });

  it("says a host is no longer used where nothing replaces it", async () => {
    const row = hostRow(await withHost({ id: 1, name: "Alpha gone", rank: "species" }, [...lineage, species(1, "Alpha gone", alpha, { active: false })]));
    expect(lines(row)).toEqual(["no longer used on iNaturalist"]);
  });

  it("adds nothing while a replacement has not been read yet, or where iNaturalist no longer has the taxon", async () => {
    // Pending: replaced by a taxon the cache has not read. Whatever it will come to is not known.
    const pending = hostRow(await withHost({ id: 1, name: "Alpha pending", rank: "species" }, [...lineage, species(1, "Alpha pending", alpha, { active: false, replacedBy: [999] })]));
    expect(firstLine(pending)).toBe(NAME("<i>Alpha</i> <i>pending</i>"));
    expect(lines(pending)).toEqual([]);
    // Absent: iNaturalist was asked for the taxon and did not return it, though its row says it is active.
    const t = await recordApp();
    await t.conn.run("INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, is_active, preferred_common_name) VALUES (2, 'Alpha absent', 'species', 10, true, 'must not appear')");
    await t.conn.run("INSERT INTO inat_taxon_ancestor VALUES (2, 2, 0)");
    await t.conn.run("INSERT INTO inat_taxon_absent (inat_taxon_id) VALUES (2)");
    await refreshPlantCommonNames(t.conn);
    await t.conn.run(`UPDATE sample SET host_inat_taxon_id = 2, host_name_as_observed = 'Alpha absent', host_rank = 'species' WHERE entity_id = ${t.aliceSample}`);
    const absent = hostRow(await get(t.app, `/samples/${t.aliceSample}`));
    expect(firstLine(absent)).toBe(NAME("<i>Alpha</i> <i>absent</i>"));
    expect(lines(absent)).toEqual([]);
  });

  it("falls back to the name as observed while the taxon is not in the cache", async () => {
    const row = hostRow(await withHost({ id: 999, name: "Alpha elsewhere", rank: "species" }, lineage));
    expect(firstLine(row)).toBe(NAME("<i>Alpha</i> <i>elsewhere</i>"));
    expect(lines(row)).toEqual([]);
  });

  it("shows only the name for a host that has a name and no id", async () => {
    const row = hostRow(await withHost({ id: null, name: "Alpha namedonly", rank: "species" }, [...lineage, species(1, "Alpha namedonly", alpha, { oregon: "must not appear" })]));
    expect(firstLine(row)).toBe(NAME("<i>Alpha</i> <i>namedonly</i>"));
    expect(lines(row)).toEqual([]);
  });

  it("shows the same on the specimen page", async () => {
    const t = await recordApp();
    await t.conn.run("INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, parent_id, is_active, preferred_common_name) VALUES (1, 'Alpha one', 'species', 10, NULL, true, 'alpha plant')");
    await t.conn.run("INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, parent_id, is_active, preferred_common_name) VALUES (2, 'Alpha old', 'species', 10, NULL, false, NULL)");
    await t.conn.run("INSERT INTO inat_taxon_ancestor VALUES (1, 1, 0)");
    await t.conn.run("INSERT INTO inat_taxon_replacement VALUES (2, 1)");
    await refreshPlantCommonNames(t.conn);
    await t.conn.run(`UPDATE sample SET host_inat_taxon_id = 2, host_name_as_observed = 'Alpha old', host_rank = 'species' WHERE entity_id = ${t.aliceSample}`);
    const [[specimenId]] = (await (await t.conn.run(`SELECT min(entity_id) FROM specimen WHERE sample_id = ${t.aliceSample}`)).getRows()) as [[number]];
    const row = hostRow(await get(t.app, `/specimens/${specimenId}`));
    // The specimen page prints the common name (beeline-h0hs): the title stays, the hidden copy goes.
    expect(firstLine(row)).toBe(`<span class="taxon" title="alpha plant"><i>Alpha</i> <i>old</i></span><p class="quiet">alpha plant</p>`);
    expect(lines(row)).toEqual([NOW("<i>Alpha</i> <i>one</i>")]);
  });
});

describe("the collectors' names (beeline-3ugg)", () => {
  // Alice collected with Bob; she has an iNaturalist account and he has none,
  // so her page is addressed by her login and his by his id.
  async function pairApp(signedInAs: "alice" | "staffer") {
    const made = await recordApp(signedInAs);
    await made.conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${made.alice}, 4401, 'alice_a')`);
    await made.conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${made.aliceSample}, ${made.bob}, 2)`);
    return made;
  }

  it("link each collector to their person page for staff, on the sample and the specimen", async () => {
    const { app, aliceSample, specimen, bob } = await pairApp("staffer");
    for (const path of [`/samples/${aliceSample}`, `/specimens/${specimen}`]) {
      const body = await get(app, path);
      expect(body, path).toContain(`<a href="/people/alice_a">Alice Adams</a> and <a href="/people/${bob}">Bob Barnes</a>`);
    }
  });

  it("are plain names to a volunteer, whom the person page would turn away", async () => {
    const { app, aliceSample, specimen } = await pairApp("alice");
    for (const path of [`/samples/${aliceSample}`, `/specimens/${specimen}`]) {
      const body = await get(app, path);
      expect(body, path).toContain("Alice Adams and Bob Barnes");
      expect(body, path).not.toContain(`href="/people/`);
    }
  });
});

describe("reaching a record", () => {
  it("lets a volunteer open their own, at either grain", async () => {
    const { app, aliceSample, specimen } = await recordApp();
    expect(await get(app, `/samples/${aliceSample}`)).toContain("Sample A-1");
    expect(await get(app, `/specimens/${specimen}`)).toContain("Specimen OBA00001");
  });

  it("lets a volunteer open somebody else's, and says whose it is not", async () => {
    // Every record is open to everyone signed in (beeline-20w3).
    const { app, bobSample, bobSpecimen } = await recordApp();
    const body = await get(app, `/samples/${bobSample}`);
    expect(body).toContain("Sample B-1");
    expect(body).toContain(en.record.notYours);
    expect(await get(app, `/specimens/${bobSpecimen}`)).toContain("Specimen WABA0001");
  });

  it("gives one answer for a record that does not exist, however it is asked", async () => {
    const { app } = await recordApp();
    // Identical but for the feedback link and the page details beside it,
    // which record the address asked for and the minute: the requester's own
    // input.
    const bodies = new Set<string>();
    for (const path of ["/samples/999999", "/specimens/999999", "/specimens/abc"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      const body = await res.text();
      expect(body).toContain("mailto:staff@example.org");
      bodies.add(
        body
          .replace(/href="mailto:[^"]*"/g, 'href="mailto:…"')
          .replace(/(<textarea id="feedback-details"[^>]*>)[^<]*/, "$1…"),
      );
    }
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).toContain(en.errorPage.notFound.heading.replaceAll("'", "&#39;"));
  });

  it("lets staff reach any record, and says whose it is not", async () => {
    const { app, bobSample } = await recordApp("staffer");
    const body = await get(app, `/samples/${bobSample}`);
    expect(body).toContain("Sample B-1");
    expect(body).toContain(en.record.notYours);
  });

  it("does not say that to the person who collected it", async () => {
    const { app, aliceSample } = await recordApp();
    expect(await get(app, `/samples/${aliceSample}`)).not.toContain(en.record.notYours);
  });
});

describe("a location iNaturalist keeps from everyone but its observer", () => {
  // Alice's A-1 is taxon-obscured upstream: a rare host plant.
  const COORDINATES = "44.5646";

  it("is shown to the sample's own collector", async () => {
    const { app, aliceSample } = await recordApp("alice");
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain(COORDINATES);
    expect(body).toContain("Corvallis");
  });

  it("is shown to staff", async () => {
    const { app, aliceSample } = await recordApp("staffer");
    expect(await get(app, `/samples/${aliceSample}`)).toContain(COORDINATES);
  });

  it("is withheld from another volunteer, at either grain, with why", async () => {
    const { app, aliceSample, specimen } = await recordApp("bob");
    for (const path of [`/samples/${aliceSample}`, `/specimens/${specimen}`]) {
      const body = await get(app, path);
      expect(body, path).not.toContain(COORDINATES);
      expect(body, path).not.toContain("Corvallis");
      // The county stays, as iNaturalist's public view keeps it.
      expect(body, path).toContain("BentonCo");
      expect(body, path).toContain(
        en.record.sample.where.withheld({ geoprivacy: null, taxonGeoprivacy: "obscured" }).replaceAll("'", "&#39;"),
      );
    }
  });

  it("withholds the locality named from the coordinates, which says where too", async () => {
    const { app, conn, aliceSample } = await recordApp("bob");
    await conn.run(
      `INSERT INTO sample_locality_candidate (sample_id, rank, locality, basis, latitude, longitude, gazetteer_build, rule_version, derived_at)
       SELECT sample_id, 1, 'Finley NWR', 'refuge', latitude, longitude, 'test', 1, current_timestamp
       FROM sample_location WHERE sample_id = ${aliceSample}`,
    );
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).not.toContain("Finley NWR");
    expect(body).not.toContain(en.suggestedLocality.lead);
  });

  it("still shows the observer's notes, as iNaturalist does", async () => {
    const { app, conn, aliceSample } = await recordApp("bob");
    await conn.run(`INSERT INTO observation_field (inat_id, notes) VALUES (998877, 'along Gumboot Creek')`);
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).toContain("Gumboot");
    // ...while the location itself stays withheld.
    expect(body).not.toContain(COORDINATES);
  });

  it("is shown where Beeline has never read the observation (Peter, 2026-11-23, beeline-gab9)", async () => {
    // A-1 cites observation 998877 and carries no setting of its own.
    const { app, conn, aliceSample } = await recordApp("bob");
    await conn.run(`UPDATE sample SET taxon_geoprivacy = NULL WHERE entity_id = ${aliceSample}`);
    expect(await get(app, `/samples/${aliceSample}`)).toContain(COORDINATES);
    // A setting Beeline has stored still withholds it, read or not.
    await conn.run(`UPDATE sample SET geoprivacy = 'obscured' WHERE entity_id = ${aliceSample}`);
    expect(await get(app, `/samples/${aliceSample}`)).not.toContain(COORDINATES);
  });

  it("says an observation iNaturalist no longer has is gone, links nowhere, and stops promising a read (beeline-wcc6)", async () => {
    // A-1 cites 998877, which no sync has read and iNaturalist, asked by id,
    // answered without on 24 October.
    const gone = async (who: "alice" | "bob") => {
      const { app, conn, aliceSample } = await recordApp(who);
      await conn.run(`UPDATE sample SET taxon_geoprivacy = NULL WHERE entity_id = ${aliceSample}`);
      await conn.run(
        `INSERT INTO observation_absent (inat_id, absent_since, asked_at)
         VALUES (998877, TIMESTAMPTZ '2026-10-24 09:00:00+00', TIMESTAMPTZ '2026-11-01 09:00:00+00')`,
      );
      return { app, conn, aliceSample, body: await get(app, `/samples/${aliceSample}`) };
    };
    const link = "inaturalist.org/observations/998877";
    const goneLine = en.record.sample.observationGone("Oct 24, 2026");

    // Somebody else's sample: its location is shown, with the line saying the observation is gone.
    const bob = await gone("bob");
    expect(bob.body).toContain(COORDINATES);

    // Her own: the location is hers to see, and the id stays, unlinked.
    const alice = await gone("alice");
    expect(alice.body).toContain(COORDINATES);
    for (const { body } of [alice, bob]) {
      expect(body).toContain(goneLine);
      expect(body).toContain("998877");
      expect(body).not.toContain(link);
      expect(body).not.toContain(en.record.sample.viewOnInat);
    }

    // Once a sync reads it after all, it is an observation like any other.
    await alice.conn.run(`INSERT INTO observation_field (inat_id, place_guess) VALUES (998877, 'Verlot, WA, US')`);
    const back = await get(alice.app, `/samples/${alice.aliceSample}`);
    expect(back).toContain(link);
    expect(back).not.toContain("Not found on iNaturalist");
  });

  it("withholds the observation's own place guess", async () => {
    for (const [who, shown] of [["bob", false], ["alice", true]] as const) {
      const { app, conn, aliceSample } = await recordApp(who);
      await conn.run(`INSERT INTO observation_field (inat_id, place_guess) VALUES (998877, 'Gumboot Creek trailhead')`);
      expect((await get(app, `/samples/${aliceSample}`)).includes("Gumboot"), who).toBe(shown);
    }
  });

  it("hides the county where iNaturalist itself keeps the observation private for a rare plant", async () => {
    const { app, conn, aliceSample } = await recordApp("bob");
    await conn.run(`UPDATE sample SET taxon_geoprivacy = 'private' WHERE entity_id = ${aliceSample}`);
    expect(await get(app, `/samples/${aliceSample}`)).not.toContain("BentonCo");
  });

  it("hides the county too where the observation is private", async () => {
    const { app, conn, aliceSample } = await recordApp("bob");
    await conn.run(`UPDATE sample SET geoprivacy = 'private', taxon_geoprivacy = NULL WHERE entity_id = ${aliceSample}`);
    const body = await get(app, `/samples/${aliceSample}`);
    expect(body).not.toContain("BentonCo");
    expect(body).toContain(en.record.sample.where.withheld({ geoprivacy: "private", taxonGeoprivacy: null }).replaceAll("'", "&#39;"));
  });

  it("leaves out the history of where it was, and what its flags quote", () => {
    const change = (field: string) => ({ field, old_value: "a", new_value: "b" }) as unknown as SampleChange;
    const history = ["location", "location_source", "locality", "county", "specimen_count"].map(change);
    const sample = (geoprivacy: string | null, withheld: boolean) =>
      ({ location_withheld: withheld, geoprivacy, taxon_geoprivacy: null }) as unknown as SampleDetail;
    const fields = (s: SampleDetail) => visibleHistory(history, s).map((c) => c.field);
    expect(fields(sample("obscured", false))).toHaveLength(5);
    expect(fields(sample("obscured", true))).toEqual(["county", "specimen_count"]);
    expect(fields(sample("private", true))).toEqual(["specimen_count"]);
    const finding = { rule_name: "locality_format", details: "Gumboot Creek trailhead" } as RecordFinding;
    expect(visibleFindings([finding], sample("obscured", true))[0]).toMatchObject({ rule_name: "locality_format", details: null });
    expect(visibleFindings([finding], sample("obscured", false))[0]!.details).toBe("Gumboot Creek trailhead");
  });

  it("follows the acting-for switch: a delegate reads the household's records as the household does", async () => {
    const { app, conn, alice, bob, aliceSample } = await recordApp("bob");
    // Alice cannot sign in — a household shares one login (beeline-oyl) — so
    // Bob is granted reach over her records.
    await conn.run(`INSERT INTO person_delegate (person_id, acts_for_id) VALUES (${bob}, ${alice})`);
    const acting = { headers: { cookie: `${ACTING_COOKIE}=${encodeURIComponent("Alice Adams")}` } };
    expect(await get(app, `/samples/${aliceSample}`)).not.toContain(COORDINATES);
    expect(await get(app, `/samples/${aliceSample}`, acting)).toContain(COORDINATES);
  });
});
