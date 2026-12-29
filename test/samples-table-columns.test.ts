import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { createKysely } from "../src/db.js";
import { createApp } from "../src/app/server.js";
import { en } from "../src/app/messages/en.js";
import { inatObservationUrl } from "../src/app/inat-link.js";
import { CURRENT_SEASON, createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * The Samples table (beeline-8jj2.2): Edit or View first, the sample number and its source, Place and program in one
 * cell, linked collectors, a segmented Method filter and the trap button in the actions row.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const copy = en.listings.samples;

const idOf = async (conn: Parameters<typeof rows>[0], sql: string) => ((await rows(conn, sql)) as [[number]])[0][0];

/**
 * Staff (Sam), a volunteer (Vera, in the Oregon Bee Atlas) and Wren (no membership).
 *  - NET-1: Vera's, from observation 7001; Wren is the second collector (Oregon Bee Atlas)
 *  - GONE-1: Vera's, from observation 7002, which iNaturalist no longer has
 *  - OLD-1: Vera's, an old Beeline record with no observation
 *  - OBAS-00682: a trap Vera entered in Beeline, nothing printed
 *  - OBAS-00683: a trap Vera entered in Beeline, a label on paper
 *  - OBAS-00685: a trap Vera entered in Beeline whose label is in a run that has not printed yet
 *  - WREN-1: Wren's, from observation 7003 (no atlas), the place withheld
 */
async function setup() {
  const { instance, conn } = await createMemoryDb();
  const person = (given: string, family: string) =>
    idOf(conn, `INSERT INTO person (display_name, given_name, family_name) VALUES ('${given} ${family}', '${given}', '${family}') RETURNING entity_id`);
  const sam = await person("Sam", "Staffer");
  const vera = await person("Vera", "Larkspur");
  const wren = await person("Wren", "Hollowell");
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${sam})`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${sam}, 1, 'sam'), (${vera}, 2, 'vera')`);
  const oba = `(SELECT entity_id FROM program WHERE code = 'OBA')`;
  await conn.run(`INSERT INTO person_membership (person_id, program_id) VALUES (${vera}, ${oba})`);

  const sample = async (number: string, collector: number, over: Record<string, string> = {}) =>
    insertCleanSample(conn, { collector_id: String(collector), sample_number: `'${number}'`, ...over });
  const net = await sample("NET-1", vera, { atlas_id: oba, locality: "'Corvallis'" });
  await conn.run(`INSERT INTO sample_collector (sample_id, person_id, position) VALUES (${net}, ${wren}, 2)`);
  const gone = await sample("GONE-1", vera);
  const old = await sample("OLD-1", vera);
  const trap = await sample("OBAS-00682", vera, { kind: "'trap'" });
  const printedTrap = await sample("OBAS-00683", vera, { kind: "'trap'" });
  const inRun = await sample("OBAS-00685", vera, { kind: "'trap'" });
  const wrens = await sample("WREN-1", wren, { geoprivacy: "'private'", locality: "'Secret Hollow'" });
  await conn.run(`UPDATE sample SET inat_observation_id = 7001 WHERE entity_id = ${net}`);
  await conn.run(`UPDATE sample SET inat_observation_id = 7002 WHERE entity_id = ${gone}`);
  await conn.run(`UPDATE sample SET inat_observation_id = 7003 WHERE entity_id = ${wrens}`);
  await conn.run(`INSERT INTO observation_absent (inat_id) VALUES (7002)`);
  await conn.run(`INSERT INTO sample_entry (sample_id, entered_by) VALUES (${trap}, ${vera}), (${printedTrap}, ${vera}), (${inRun}, ${vera})`);
  // A label on paper for the second trap: its sample is printed, so its entry form is closed.
  const specimen = await idOf(
    conn,
    `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${printedTrap}, 1, '26091201') RETURNING entity_id`,
  );
  await conn.run(`INSERT INTO print_run (prepared_by) VALUES (${sam})`);
  await conn.run(
    `UPDATE print_run SET approved_by = ${sam}, approved_at = now(), printed_by = ${sam}, printed_at = now() WHERE entity_id = (SELECT max(entity_id) FROM print_run)`,
  );
  await conn.run(
    `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text, method_text, number_text,
                                latitude, longitude, date_start, date_end)
     SELECT (SELECT max(entity_id) FROM print_run), ${specimen}, 1, 0, 'l', 'c', '14.VII${CURRENT_SEASON}-OBAS00683.1', 'c', 'm', '26091201', 44.5, -123.2, s.date_start, s.date_end
     FROM sample s WHERE s.entity_id = ${printedTrap}`,
  );

  // A run prepared but not printed holds the label: the sample is not printed, yet its entry form refuses an edit.
  const waiting = await idOf(conn, `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${inRun}, 1, '26091202') RETURNING entity_id`);
  await conn.run(`INSERT INTO print_run (prepared_by) VALUES (${sam})`);
  await conn.run(
    `INSERT INTO printed_label (print_run_id, specimen_id, sheet, cell, location_text, coordinates_text, date_text, collector_text, method_text, number_text,
                                latitude, longitude, date_start, date_end)
     SELECT (SELECT max(entity_id) FROM print_run), ${waiting}, 1, 0, 'l', 'c', '14.VII${CURRENT_SEASON}-OBAS00685.1', 'c', 'm', '26091202', 44.5, -123.2, s.date_start, s.date_end
     FROM sample s WHERE s.entity_id = ${inRun}`,
  );

  const db = createKysely(instance);
  const paths = await scratchPaths();
  const appAs = (personId: number, login: string) =>
    createApp({
      ...paths,
      db,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      conn,
      printConn: conn,
      resolveSession: async () => ({ personId, login, iconUrl: null }),
    });
  const staff = appAs(sam, "sam");
  const volunteer = appAs(vera, "vera");
  const wrenApp = appAs(wren, "wren");
  const text = async (app: ReturnType<typeof appAs>, path: string) => {
    const res = await app.request(path);
    expect(res.status, path).toBe(200);
    return res.text();
  };
  return { conn, staff, volunteer, wrenApp, text, ids: { sam, vera, wren, net, gone, old, trap, printedTrap, inRun, wrens } };
}

/** The `<tr>` of the body holding a marker. */
function rowOf(html: string, marker: string): string {
  const row = html.split("<tbody")[1]!.split("<tr").find((r) => r.includes(marker));
  if (row === undefined) throw new Error(`no row holding ${marker}`);
  return row;
}
/** The cells of a row, in order, as the HTML between each `<td` and its `</td>`. */
const cellsOf = (row: string) => [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((m) => m[1]!);
/** Text with the tags dropped by splitting on them; this compares text in a test and is not a sanitizer. */
const plain = (html: string) => html.split(/<[^>]+>/).join(" ").replace(/\s+/g, " ").trim();
const headOf = (html: string, label: string) =>
  html.split("<thead")[1]!.split("</thead>")[0]!.split(/<th[ >]/).find((h) => h.includes(label))!;

describe("the iNaturalist address", () => {
  it("is one function's", () => {
    expect(inatObservationUrl(7001)).toBe("https://www.inaturalist.org/observations/7001");
    expect(inatObservationUrl(123456789012n)).toBe("https://www.inaturalist.org/observations/123456789012");
  });
});

describe("the Samples table's columns", () => {
  it("has the button's column and seven more: the button first, and no Atlas, links or Flags column", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/samples?scope=all");
    const heads = [...html.split("<thead")[1]!.split("</thead>")[0]!.matchAll(/<th[ >].*?<\/th>/gs)].map((m) => plain(m[0]));
    const labels = ["Sample", "Date", "Collectors", "Place and program", "Host plant", "Method", "Specimens"];
    expect(heads).toHaveLength(labels.length + 1);
    // The button's column is named for a screen reader and has no visible heading.
    expect(html).toContain(`<th class="at-actions" role="columnheader" aria-label="${copy.colActions}"></th>`);
    labels.forEach((label, i) => expect(heads[i + 1]!.startsWith(label), label).toBe(true));
    expect(html).not.toContain("inat-logo.png");
    expect(rowOf(html, "NET-1").match(/<td/g)).toHaveLength(labels.length + 1);
  });
});

describe("the Edit or View button", () => {
  const button = (html: string, marker: string) => cellsOf(rowOf(html, marker))[0]!;

  it("is Edit for staff on every row: the entry form of an entered sample with nothing on paper, else the sample page", async () => {
    const { staff, text, ids } = await setup();
    const html = await text(staff, "/samples?scope=all");
    expect(button(html, "OBAS-00682")).toContain(`href="/samples/${ids.trap}/trap"`);
    for (const [marker, id] of [["NET-1", ids.net], ["GONE-1", ids.gone], ["OLD-1", ids.old], ["OBAS-00683", ids.printedTrap]] as const) {
      const cell = button(html, marker);
      expect(cell, marker).toContain(`href="/samples/${id}"`);
      expect(cell, marker).toContain(`>${copy.edit}<`);
      expect(cell, marker).not.toContain(copy.view);
    }
    expect(button(html, "NET-1")).toContain(`aria-label="${copy.editSample("NET-1")}"`);
  });

  it("is Edit for a volunteer only where the old rule let them, and View everywhere else", async () => {
    const { volunteer, text, ids } = await setup();
    const html = await text(volunteer, "/samples?scope=all");
    // Her own trap, entered in Beeline with nothing printed: its entry form.
    expect(button(html, "OBAS-00682")).toContain(`href="/samples/${ids.trap}/trap"`);
    expect(button(html, "OBAS-00682")).toContain(`>${copy.edit}<`);
    // An old Beeline record with no observation: her own correction form.
    expect(button(html, "OLD-1")).toContain(`href="/samples/${ids.old}/edit"`);
    expect(button(html, "OLD-1")).toContain(`>${copy.edit}<`);
    // An observation to fix upstream, a label on paper, or somebody else's sample: View, as an outlined button.
    for (const [marker, id] of [["NET-1", ids.net], ["GONE-1", ids.gone], ["OBAS-00683", ids.printedTrap], ["WREN-1", ids.wrens]] as const) {
      const cell = button(html, marker);
      expect(cell, marker).toContain(`href="/samples/${id}"`);
      expect(cell, marker).toContain(`>${copy.view}<`);
      expect(cell, marker).toContain("outlined");
      expect(cell, marker).not.toContain(`>${copy.edit}<`);
    }
    expect(button(html, "WREN-1")).toContain(`aria-label="${copy.viewSample("WREN-1")}"`);
  });

  it("leads a sample whose labels are in a run that has not printed to where the entry form is not: the sample page for staff, View for its collector", async () => {
    const { staff, volunteer, text, ids } = await setup();
    const staffCell = button(await text(staff, "/samples?scope=all"), "OBAS-00685");
    expect(staffCell).toContain(`href="/samples/${ids.inRun}"`);
    expect(staffCell).not.toContain("/trap");
    const own = button(await text(volunteer, "/samples?scope=all"), "OBAS-00685");
    expect(own).toContain(`href="/samples/${ids.inRun}"`);
    expect(own).toContain(`>${copy.view}<`);
    // The trap route itself refuses the same sample, so the two agree.
    expect((await staff.request(`/samples/${ids.inRun}/trap`)).status).toBe(404);
  });

  it("no longer has a trailing Edit link", async () => {
    const { staff, text } = await setup();
    const cells = cellsOf(rowOf(await text(staff, "/samples?scope=all"), "OBAS-00682"));
    expect(cells.slice(1).join("")).not.toContain(`>${copy.edit}<`);
  });
});

describe("the Sample cell", () => {
  it("is the number as stored in plain text, and under it iNaturalist as a link to the observation", async () => {
    const { staff, text } = await setup();
    const cell = cellsOf(rowOf(await text(staff, "/samples?scope=all"), "NET-1"))[1]!;
    expect(cell).toMatch(/^<span data-record-number="\/samples\/\d+">NET-1<\/span>\s*<p class="fn-label links-out"><a href="https:\/\/www\.inaturalist\.org\/observations\/7001">iNaturalist<\/a><\/p>$/);
    expect(cell).not.toContain("pill");
  });

  it("strikes the word through, with no link, where iNaturalist no longer has the observation", async () => {
    const { staff, text } = await setup();
    const cell = cellsOf(rowOf(await text(staff, "/samples?scope=all"), "GONE-1"))[1]!;
    expect(cell).toContain("<s>iNaturalist</s>");
    expect(cell).not.toContain("<a");
  });

  it("has one line where the sample has no observation", async () => {
    const { staff, text } = await setup();
    const cell = cellsOf(rowOf(await text(staff, "/samples?scope=all"), "OLD-1"))[1]!;
    expect(cell.trim()).toMatch(/^<span data-record-number="\/samples\/\d+">OLD-1<\/span>$/);
  });
});

describe("the Collectors cell", () => {
  it("links each name to the person's page for staff, keeping the column's menu", async () => {
    const { staff, text, ids } = await setup();
    const html = await text(staff, "/samples?scope=all");
    const cell = cellsOf(rowOf(html, "NET-1"))[3]!;
    expect(cell).toContain(`href="/people/`);
    expect((cell.match(/<a /g) ?? []).length).toBe(2);
    expect(plain(cell)).toBe("V. Larkspur and W. Hollowell");
    void ids;
    expect(headOf(html, "Collectors")).toContain("<details");
  });

  it("is names with no link for a volunteer", async () => {
    const { volunteer, text } = await setup();
    const cell = cellsOf(rowOf(await text(volunteer, "/samples?scope=all"), "NET-1"))[3]!;
    expect(cell).not.toContain("<a ");
    expect(plain(cell)).toBe("V. Larkspur and W. Hollowell");
  });
});

describe("the Place and program cell", () => {
  it("is the place, then the full name of the program, or At large", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/samples?scope=all");
    expect(plain(cellsOf(rowOf(html, "NET-1"))[4]!)).toContain("Corvallis, BentonCo, OR");
    expect(plain(cellsOf(rowOf(html, "NET-1"))[4]!)).toContain("Oregon Bee Atlas");
    expect(plain(cellsOf(rowOf(html, "OLD-1"))[4]!)).toContain(en.listings.scope.outside);
    expect(headOf(html, "Place and program")).toContain('name="place"');
    expect(headOf(html, "Place and program")).toContain('name="scope"');
  });

  it("offers both orders the Place and Atlas columns had, each named, and marks the column whichever is in force", async () => {
    const { staff, text } = await setup();
    const rows = (head: string) => [...head.matchAll(/<a href="([^"]*)"[^>]*><span class="row-icon">.*?<\/span>([^<]*)<\/a>/gs)].map((m) => [m[2], m[1]]);
    const html = await text(staff, "/samples?scope=all");
    const links = rows(headOf(html, "Place and program"));
    expect(links.map((l) => l[0])).toEqual(["Place, A to Z", "Place, Z to A", "Program, A to Z", "Program, Z to A"]);
    expect(links.map((l) => new URL(l[1]!.replaceAll("&amp;", "&"), "http://x").searchParams.get("sort"))).toEqual(["place", "place", "atlas", "atlas"]);
    expect(links.map((l) => new URL(l[1]!.replaceAll("&amp;", "&"), "http://x").searchParams.get("dir") ?? "asc")).toEqual(["asc", "desc", "asc", "desc"]);
    // Neither order in force: no order on this heading.
    expect(headOf(html, "Place and program")).not.toContain("aria-sort");
    for (const [sort, dir, current] of [["place", "desc", "Place, Z to A"], ["atlas", "asc", "Program, A to Z"]] as const) {
      const sorted = await text(staff, `/samples?scope=all&sort=${sort}&dir=${dir}`);
      expect(sorted).toMatch(/<th[^>]*aria-sort="(?:ascending|descending)"[^>]*><details[^>]*><summary aria-label="Place and program/);
      expect(sorted.match(/aria-sort=/g)).toHaveLength(1);
      expect(headOf(sorted, "Place and program")).toMatch(new RegExp(`aria-current="true"><span class="row-icon">.*?</span>${current}<`, "s"));
    }
  });

  it("holds the pencil with the place's last word, so it never wraps onto a line alone", async () => {
    const { staff, text } = await setup();
    const cell = cellsOf(rowOf(await text(staff, "/samples?scope=all"), "NET-1"))[4]!;
    expect(cell).toMatch(/<span class="nowrap"><span class="inline-edit-text">OR<\/span><details class="inline-edit inline-popover"/);
    // The words before it may wrap.
    expect(cell).toContain('<span class="inline-edit-text">Corvallis, BentonCo, </span>');
  });

  it("holds the pencil with the last word of 'location hidden' where the place is withheld", async () => {
    const { staff, volunteer, text } = await setup();
    // Staff see the place; a volunteer sees a hidden location on a sample that is not theirs, and no pencil.
    const hidden = cellsOf(rowOf(await text(volunteer, "/samples?scope=all"), "WREN-1"))[4]!;
    expect(hidden).not.toContain("<details");
    expect(plain(hidden)).toContain(en.listings.locationHidden);
    expect(cellsOf(rowOf(await text(staff, "/samples?scope=all"), "WREN-1"))[4]!).toContain("Secret Hollow");
  });

  it("offers no pencil where the viewer may not change the place", async () => {
    const { volunteer, text } = await setup();
    const cell = cellsOf(rowOf(await text(volunteer, "/samples?scope=all"), "OBAS-00683"))[4]!;
    expect(cell).not.toContain("<details");
  });
});

describe("the Method column", () => {
  it("keeps its column and its filter is a segmented control: Any, Net, Trap", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/samples?scope=all&kind=trap");
    const head = headOf(html, "Method");
    const radios = [...head.matchAll(/<input type="radio" name="kind" value="([a-z]+)"( checked="")?\/>/g)].map((m) => [m[1], m[2] !== undefined]);
    expect(radios).toEqual([["any", false], ["net", false], ["trap", true]]);
    expect(head).not.toContain("<select");
    const f = en.listings.filters;
    expect(plain(head)).toContain(`${f.methodAny} ${f.methodNet} ${f.methodTrap}`);
    expect(plain(cellsOf(rowOf(html, "OBAS-00682"))[6]!)).toBe(f.methodTrap);
  });
});

describe("the row of actions above the table", () => {
  it("holds the trap button at its left, with Download and Upload at its right", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/samples?scope=all");
    const bar = html.split('<div class="table-bar">')[1]!;
    const left = bar.split('<div class="table-bar-left">')[1]!.split('<div class="table-bar-right">')[0]!;
    expect(left).toContain('href="/trap-samples/new"');
    expect(left).toContain(en.trapSample.enterLink);
    // It is no longer a paragraph of its own above the toolbar.
    expect(html.split('<div class="table-bar">')[0]).not.toContain("/trap-samples/new");
    expect(bar.split('<div class="table-bar-right">')[1]).toContain("Download");
  });

  it("is offered to a volunteer who collects trap samples, and left out for one who does not", async () => {
    const { volunteer, wrenApp, text } = await setup();
    const leftOf = (html: string) => html.split('<div class="table-bar-left">')[1]!.split('<div class="table-bar-right">')[0]!;
    expect(leftOf(await text(volunteer, "/samples?scope=all"))).toContain('href="/trap-samples/new"');
    const wrens = await text(wrenApp, "/samples?scope=all");
    expect(leftOf(wrens)).not.toContain("/trap-samples/new");
    expect(wrens).not.toContain("/trap-samples/new");
  });
});

describe("the listings' tables on a phone (beeline-3gn1, beeline-srfz)", () => {
  /** The place each heading or cell of a row is given, in order. */
  const placesIn = (row: string, tag: "th" | "td") => row.split(`<${tag} `).slice(1).map((cell) => /\bat-([a-z]+)/.exec(cell.split(">")[0]!)?.[1]);

  it.each([
    ["samples", "/samples?scope=all", ["actions", "sample", "date", "collectors", "place", "host", "method", "specimens"]],
    ["specimens", "/specimens?scope=all", ["number", "date", "collectors", "place", "host", "determination"]],
    ["specimens", "/specimens?scope=all&act=reprint", ["tick", "number", "date", "collectors", "place", "host", "determination"]],
  ])("give every heading and cell of %s a place in the stacked row, and every place a rule (%s)", async (table, url, areas) => {
    const { staff, text } = await setup();
    const html = (await text(staff, url)).split(`<table class="stacked-table ${table}-table" role="table">`)[1]!.split("</table>")[0]!;
    const [head, body] = html.split("</thead>") as [string, string];
    expect(placesIn(head, "th")).toEqual(areas);
    expect(placesIn(body.split("</tr>")[0]!, "td")).toEqual(areas);
    const css = await readFile("src/app/static/components.css", "utf8");
    for (const area of areas) expect(css).toContain(`.stacked-table .at-${area} { grid-area: ${area}; }`);
  });

  it("state the roles a browser may drop when CSS changes how a table is displayed", async () => {
    const { staff, text } = await setup();
    const table = (await text(staff, "/samples?scope=all")).split('role="table">')[1]!.split("</table>")[0]!;
    for (const [tag, role] of [["thead", "rowgroup"], ["tbody", "rowgroup"], ["tr", "row"], ["th", "columnheader"], ["td", "cell"]]) {
      const tags = table.match(new RegExp(`<${tag}(?: [^>]*)?>`, "g"))!;
      expect(tags.filter((t) => !t.includes(`role="${role}"`)), tag).toEqual([]);
    }
  });

  it("writes what can be searched under the box, for where the placeholder does not fit (beeline-p2p0)", async () => {
    const { staff, text } = await setup();
    const html = await text(staff, "/samples?scope=all");
    expect(html).toContain(`<p class="field-hint search-hint" aria-hidden="true">${en.listings.filters.searchHint}</p>`);
  });
});
