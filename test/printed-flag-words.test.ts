import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { createKysely } from "../src/db.js";
import { FindingDetail } from "../src/app/views/components/finding.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths, CURRENT_SEASON } from "./helpers.js";

/**
 * A blocking flag on a sample whose labels are on paper says it blocks more
 * labels, and that it matters only if more are printed (beeline-n4tb); the
 * sample page and the listing both say so. A count_mismatch's details are a
 * sentence and are set in the body font.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const s = en.listings.status;
const late = en.qc.printedNote;

async function setup() {
  const { instance, conn } = await createMemoryDb();
  const [[staff]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Sam Staff', 'Sam', 'Staff') RETURNING entity_id`)) as [[number]];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  // Two samples with a locality too long for a label, a blocking flag; one has a label on paper.
  const unprinted = await insertCleanSample(conn, { sample_number: "'U'", locality: "'Finley National Wildlife Refuge'" });
  const printed = await insertCleanSample(conn, { sample_number: "'P'", locality: "'Finley National Wildlife Refuge'" });
  await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${printed}, 1, '25000901')`);
  // A printed sample whose observation says zero specimens: count_mismatch.
  await conn.run(`INSERT INTO observation_field (inat_id, observed_on, user_id, sample_number_raw, specimen_count_raw)
                  VALUES (500, DATE '${CURRENT_SEASON}-07-14', 900, 'M', '0')`);
  const mismatch = await insertCleanSample(conn, { sample_number: "'M'", inat_observation_id: "500", specimen_count: "4" });
  // A sample whose location is withheld from other readers (obscured on iNaturalist), with a count warning, and a
  // disagreement between old records.
  await conn.run(`INSERT INTO observation_field (inat_id, observed_on, user_id, sample_number_raw, specimen_count_raw)
                  VALUES (501, DATE '${CURRENT_SEASON}-07-14', 900, 'W', '0')`);
  const withheld = await insertCleanSample(conn, { sample_number: "'W'", inat_observation_id: "501", specimen_count: "4", geoprivacy: "'obscured'" });
  await conn.run(`INSERT INTO sample_promotion_finding (sample_id, rule_name, details) VALUES
    (${printed}, 'within_sample_disagreement', 'locality: Corvallis | Albany'),
    (${withheld}, 'within_sample_disagreement', 'locality: Hidden Creek | Secret Fen')`);
  const [[volunteer]] = (await rows(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('Vi Volunteer', 'Vi', 'Volunteer') RETURNING entity_id`)) as [[number]];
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
  return { get, getAsVolunteer, ids: { unprinted, printed, mismatch, withheld } };
}

describe("a blocking flag on a printed sample", () => {
  it("reads Blocks more labels on the sample page, with the extra sentence", async () => {
    const { get, ids } = await setup();
    const page = await get(`/samples/${ids.printed}`);
    expect(page).toContain(en.qc.blocksMoreLabels);
    expect(page).not.toContain(en.qc.blocksPrinting);
    expect(page).toContain(late);
  });

  it("reads Blocks printing on the page of an unprinted one", async () => {
    const { get, ids } = await setup();
    const page = await get(`/samples/${ids.unprinted}`);
    expect(page).toContain(en.qc.blocksPrinting);
    expect(page).not.toContain(en.qc.blocksMoreLabels);
    expect(page).not.toContain(late);
  });

  it("reads Blocks more labels in the listing's chip, and Blocks printing on the unprinted sample's", async () => {
    const { get, ids } = await setup();
    const page = await get("/samples?scope=all");
    const chip = (id: number) => {
      const at = page.indexOf(`href="/samples/${id}"`);
      const from = page.indexOf('<span class="flag-chips">', at);
      return page.slice(from, page.indexOf("</td>", from));
    };
    const instruction = en.qcInstructions.locality_format!;
    const printedChip = chip(ids.printed);
    expect(printedChip).toContain(`: ${s.flagSeverityPrinted}</span>`);
    expect(printedChip).toContain(`${instruction} ${late}`);
    expect(printedChip).not.toContain(s.flagSeverity.blocking);
    const unprintedChip = chip(ids.unprinted);
    expect(unprintedChip).toContain(`: ${s.flagSeverity.blocking}</span>`);
    expect(unprintedChip).not.toContain(late);
  });

  it("leaves a warning as a heads-up, printed or not", async () => {
    const { get, ids } = await setup();
    const page = await get(`/samples/${ids.mismatch}`);
    expect(page).toContain(en.qc.headsUp);
    expect(page).not.toContain(late);
  });
});

describe("count_mismatch's details", () => {
  it("are set as plain text, on the page and in the listing", async () => {
    const { get, ids } = await setup();
    // The page writes an apostrophe as &#39;.
    const sentence = "The observation says 0 specimens, but this sample has 4. If that&#39;s not right, please put the number back on the observation.";
    expect(await get(`/samples/${ids.mismatch}`)).toContain(sentence);
    expect(await get(`/samples/${ids.mismatch}`)).not.toContain(`<code>${sentence}`);
    const listing = await get("/samples?scope=all");
    expect(listing).toContain(sentence);
    expect(listing).not.toContain(`<code>${sentence}`);
  });
});

describe("count_mismatch's details for a reader the location is withheld from", () => {
  const sentence = "The observation says 0 specimens, but this sample has 4. If that&#39;s not right, please put the number back on the observation.";

  it("are still shown on the sample page and in the listing, with the hover text carrying them", async () => {
    const { getAsVolunteer, ids } = await setup();
    const page = await getAsVolunteer(`/samples/${ids.withheld}`);
    expect(page).toContain(sentence);
    const listing = await getAsVolunteer("/samples?scope=all");
    expect(listing).toContain(sentence);
    // The hover text says "below" in the explanation, so it carries what is below.
    expect(listing).toContain(`title="Heads-up: ${en.qcInstructions.count_mismatch!.replaceAll("'", "&#39;")} ${sentence}"`);
  });

  it("while another rule's quotation is still withheld", async () => {
    const { get, getAsVolunteer, ids } = await setup();
    // The withheld sample's old records disagree about its locality: staff see the values, the volunteer does not.
    expect(await get(`/samples/${ids.withheld}`)).toContain("locality: Hidden Creek | Secret Fen");
    const page = await getAsVolunteer(`/samples/${ids.withheld}`);
    expect(page).not.toContain("Hidden Creek");
    expect(page).toContain(en.qcInstructions.within_sample_disagreement!.replaceAll("'", "&#39;"));
  });
});

describe("within_sample_disagreement", () => {
  it("lists the values on the sample's page, which the explanation says", async () => {
    const { get, ids } = await setup();
    const page = await get(`/samples/${ids.printed}`);
    expect(page).toContain("locality: Corvallis | Albany");
    expect(page).toContain("the sample shows the one Beeline kept");
  });
});

describe("a sentence detail is set as plain text", () => {
  it("whichever page draws it, the QC page's FindingDetail included", () => {
    const html = String(FindingDetail({ details: "The observation says 0 specimens.", ruleName: "count_mismatch" }));
    expect(html).toBe("The observation says 0 specimens.");
    expect(String(FindingDetail({ details: "locality: A | B", ruleName: "within_sample_disagreement" }))).toBe("<code>locality: A | B</code>");
  });
});
