import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { createApp } from "../src/app/server.js";
import { AT_LARGE, NO_STATE_WRITTEN, programGroups } from "../src/legacy-program.js";
import { changesDir, LINES, lineFile, lineProgramFile, lineUnownedFile, summaryFor, type ChangesSummary } from "../src/legacy-changes.js";
import { legacyExportPath, legacyProgramExportDir, legacyProgramExportName, legacyProgramExportPath, writeLegacyExport } from "../src/legacy-export.js";
import { en } from "../src/app/messages/en.js";
import { writeProgramArchives } from "../src/app/program-archives.js";
import { UPLOAD_CONSTANTS } from "../src/app/ecdysis-upload.js";
import { CURRENT_SEASON, SETTLED_SEASON, rows, scratchPaths } from "./helpers.js";
import { BC, fixture } from "./ecdysis-upload-fixture.js";

/**
 * A program's own old Beeline files on its Data tab (beeline-xazg): the
 * occurrences file in the legacy format, and the changes and held-back pages,
 * each holding that program's records only and open to the program's leads
 * and to admins, on the same rule as the tab (programDataAccess).
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const GENERATION = "2026-11-30T04-00-00-000Z";
const LINE = LINES.find((l) => l.download === undefined)!;
/** The names the old-Beeline pages count programs by: British Columbia's code is BC and its name there BCBA. */
const LABEL: Record<string, string> = { BC: "BCBA", OBA: "OBA" };

/** A summary with a record of each of BC, OBA and At large on one line, each with its own example and files. */
function summary(): ChangesSummary {
  const example = (program: string, fieldNumber: string) => ({
    program,
    fieldNumber,
    specimenId: null,
    values: [{ column: "locality", kind: "tidied", old: `${program} before`, new: `${program} after` }],
  });
  return {
    writtenAt: "2026-11-30T12:00:00.000Z",
    programs: ["BCBA", "OBA", "MM", AT_LARGE, NO_STATE_WRITTEN],
    reference: { rows: 3, fingerprint: "x" },
    matched: { BCBA: 5, OBA: 7, [AT_LARGE]: 11, [NO_STATE_WRITTEN]: 2 },
    duplicated: 6,
    duplicatedByProgram: { BCBA: 1, OBA: 2, [AT_LARGE]: 3 },
    exportWrittenAt: "2026-11-30T11:00:00.000Z",
    generation: GENERATION,
    lines: [
      {
        line: LINE.id,
        records: { BCBA: 1, OBA: 2, [AT_LARGE]: 3, [NO_STATE_WRITTEN]: 1 },
        values: 13,
        valuesByProgram: { BCBA: 1, OBA: 4, [AT_LARGE]: 7, [NO_STATE_WRITTEN]: 1 },
        outcomes: [{ outcome: "unexplained", records: { BCBA: 1, OBA: 2, [AT_LARGE]: 3, [NO_STATE_WRITTEN]: 1 } }],
        examples: [example("BCBA", "BCFIELD1"), example("OBA", "OBAFIELD1"), example(AT_LARGE, "LARGEFIELD1"), example(NO_STATE_WRITTEN, "NOSTATE1")],
        file: lineFile(LINE.id),
        bytes: 100,
        programFiles: { BCBA: 10, OBA: 20, MM: 30 },
        unownedBytes: 9,
      },
    ],
  };
}

async function setup() {
  const f = await fixture();
  const person = async (name: string) => ((await rows(f.conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]])[0][0];
  const who = { noRole: f.vic, bcLead: await person("Lena Lead"), obaLead: f.casey, admin: await person("Sam Staff") };
  const program = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;
  await f.conn.run(`INSERT INTO program_lead (program_id, person_id) VALUES (${program("OBA")}, ${who.obaLead}), (${program("BC")}, ${who.bcLead})`);
  await f.conn.run(`INSERT INTO person_admin (person_id) VALUES (${who.admin})`);
  await f.specimen({ field: "BC000001" });
  await f.specimen({ field: "BC000002", year: SETTLED_SEASON });
  await f.specimen({ field: "OBA00001", program: "OBA" });
  await f.specimen({ field: "WABA0001", program: "WaBA" });
  // A specimen whose sample files under no atlas belongs to Master Melittology.
  const outside = await f.specimen({ field: "MM000001" });
  await f.conn.run(`DELETE FROM sample_atlas WHERE sample_id = ${outside.sample}`);
  await writeLegacyExport(f.conn, legacyExportPath(f.dir), { byProgramYear: true });
  // The changes job's night, written by hand: one summary, one whole file and one file for each of two programs.
  const night = join(changesDir(f.dir), GENERATION);
  await mkdir(night, { recursive: true });
  await writeFile(join(changesDir(f.dir), "summary.json"), JSON.stringify(summary()));
  await writeFile(join(night, lineFile(LINE.id)), "EVERYONE\n");
  await writeFile(join(night, lineProgramFile(LINE.id, "BCBA")), "BC ROWS\n");
  await writeFile(join(night, lineProgramFile(LINE.id, "OBA")), "OBA ROWS\n");
  await writeFile(join(night, lineUnownedFile(LINE.id)), "NO STATE ROWS\n");
  const appFor = async (personId: number | null) =>
    createApp({
      ...(await scratchPaths()),
      ecdysisDir: f.dir,
      db: f.db,
      config: { environment: "sandbox" as const, origin: "http://localhost:3054", exportsDir: f.dir },
      inat: unusedInat,
      resolveSession: async () => (personId === null ? null : { personId, login: "someone", iconUrl: null }),
    });
  return { f, who, appFor };
}

/** The fixture's field numbers in a file, in the order the file gives them. */
const fieldNumbers = (csv: string) => csv.match(/\b(?:BC|OBA|WABA|MM)0+\d\b/g) ?? [];

describe("a program's own occurrences files, one for each collection year", () => {
  const part = (dir: string, code: string, year: number) => readFile(legacyProgramExportPath(dir, code, year), "utf8");

  it("hold that program's specimens of that year only, which together are the whole file's rows", async () => {
    const { f } = await setup();
    const whole = await readFile(legacyExportPath(f.dir), "utf8");
    const all = fieldNumbers(whole);
    expect(all).toHaveLength(5);
    const parts: Record<string, string[]> = {};
    for (const [code, year] of [["BC", CURRENT_SEASON], ["BC", SETTLED_SEASON], ["OBA", CURRENT_SEASON], ["WaBA", CURRENT_SEASON], ["MM", CURRENT_SEASON]] as const) {
      parts[`${code}-${year}`] = fieldNumbers(await part(f.dir, code, year));
    }
    expect(parts[`BC-${CURRENT_SEASON}`]).toEqual(["BC000001"]);
    expect(parts[`BC-${SETTLED_SEASON}`]).toEqual(["BC000002"]);
    expect(parts[`OBA-${CURRENT_SEASON}`]).toEqual(["OBA00001"]);
    expect(parts[`WaBA-${CURRENT_SEASON}`]).toEqual(["WABA0001"]);
    // The specimen filed under no atlas is Master Melittology's, and nobody else's.
    expect(parts[`MM-${CURRENT_SEASON}`]).toEqual(["MM000001"]);
    // Every row of the whole file is in exactly one file.
    expect(Object.values(parts).flat().sort()).toEqual([...all].sort());
    // The same header as the whole file.
    const header = whole.split("\n")[0];
    for (const [code, year] of [["BC", SETTLED_SEASON], ["OBA", CURRENT_SEASON]] as const) expect((await part(f.dir, code, year)).split("\n")[0]).toBe(header);
    // No file of a program's every year is written.
    await expect(readFile(`${legacyProgramExportDir(f.dir)}/BC.csv`, "utf8")).rejects.toThrow();
  });

  it("is written only where the caller asks, and fails the night if the files would not hold every row of the whole file", async () => {
    const { f } = await setup();
    const quiet = join(f.dir, "quiet");
    await writeLegacyExport(f.conn, join(quiet, "occurrences.csv"));
    await expect(readFile(legacyProgramExportPath(quiet, "BC", CURRENT_SEASON), "utf8")).rejects.toThrow();
    // A program whose code cannot name a file leaves its rows out of the files, so the night fails rather than publishing short files.
    await f.conn.run(`INSERT INTO program (code, name) VALUES ('Odd Code', 'Odd program')`);
    await f.conn.run(`INSERT INTO sample_atlas (sample_id, atlas_id) SELECT sample_id, (SELECT entity_id FROM program WHERE code = 'Odd Code') FROM specimen WHERE field_number = 'BC000001' ON CONFLICT DO NOTHING`);
    await f.conn.run(`UPDATE sample_atlas SET atlas_id = (SELECT entity_id FROM program WHERE code = 'Odd Code') WHERE sample_id = (SELECT sample_id FROM specimen WHERE field_number = 'BC000001')`);
    await expect(writeLegacyExport(f.conn, legacyExportPath(f.dir), { byProgramYear: true })).rejects.toThrow(/Odd Code/);
  });

  it("has one file of every year together for each program, with that program's specimens of every year and no one else's", async () => {
    const { f } = await setup();
    const all = (code: string) => readFile(`${legacyProgramExportDir(f.dir)}/${code}-all.csv`, "utf8");
    const bc = await all("BC");
    expect(bc).toContain("BC000001");
    expect(bc).toContain("BC000002");
    expect(bc).not.toMatch(/OBA00001|WABA0001|MM000001/);
    expect(bc.split("\n")[0]).toBe((await readFile(legacyExportPath(f.dir), "utf8")).split("\n")[0]);
    expect(await all("OBA")).toContain("OBA00001");
    expect(await all("MM")).toContain("MM000001");
    // It is the program's year files together, so the rows are the same ones.
    const rowsOf = (t: string) => t.split("\n").slice(1).filter((l) => l !== "").sort();
    expect(rowsOf(bc)).toEqual([...rowsOf(await part(f.dir, "BC", CURRENT_SEASON)), ...rowsOf(await part(f.dir, "BC", SETTLED_SEASON))].sort());
    // The lister of a program's years does not mistake it for a year.
    expect(legacyProgramExportName("BC-all.csv")).toBeNull();
  });

  it("is removed on the night a program-year has no specimen left, with an older file of the program's every year", async () => {
    const { f } = await setup();
    await writeFile(`${legacyProgramExportDir(f.dir)}/OBA.csv`, "old kind");
    await f.conn.run(`DELETE FROM specimen WHERE field_number = 'OBA00001'`);
    await writeLegacyExport(f.conn, legacyExportPath(f.dir), { byProgramYear: true });
    await expect(part(f.dir, "OBA", CURRENT_SEASON)).rejects.toThrow();
    await expect(readFile(`${legacyProgramExportDir(f.dir)}/OBA.csv`, "utf8")).rejects.toThrow();
    expect(await part(f.dir, "BC", SETTLED_SEASON)).toContain("BC000002");
    // Nor does a program with no specimen left keep its file of every year.
    await expect(readFile(`${legacyProgramExportDir(f.dir)}/OBA-all.csv`, "utf8")).rejects.toThrow();
  });
});

describe("who may open a program's old Beeline files", () => {
  const paths = (code: string) => [
    `/programs/${code}/data/occurrences/${CURRENT_SEASON}.csv`,
    `/programs/${code}/data/changes`,
    `/programs/${code}/data/changes/${GENERATION}/${lineProgramFile(LINE.id, LABEL[code]!)}`,
    `/programs/${code}/data/held-back`,
    `/programs/${code}/data/held-back.csv`,
  ];

  it("serves a lead of BC BC's files and pages, and a not-found answer for OBA's", async () => {
    const { who, appFor } = await setup();
    const app = await appFor(who.bcLead);
    for (const path of paths("BC")) {
      const res = await app.request(path);
      // The held-back page and file need old Beeline's staging, which this store has none of: the page says so, the file is not found.
      expect(res.status, path).toBe(path.endsWith("held-back.csv") ? 404 : 200);
      if (res.status === 200) expect(res.headers.get("cache-control"), path).toBe("no-store");
      await res.arrayBuffer();
    }
    for (const path of paths("OBA")) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-disposition"), path).toBeNull();
      await res.arrayBuffer();
    }
    // Another program's file by BC's address is no file of BC's.
    const mixed = await app.request(`/programs/BC/data/changes/${GENERATION}/${lineProgramFile(LINE.id, "OBA")}`);
    expect(mixed.status).toBe(404);
    expect(await mixed.text()).not.toContain("OBA ROWS");
  });

  it("serves an admin every program's, nobody else's, and a volunteer or signed-out person none", async () => {
    const { who, appFor } = await setup();
    const admin = await appFor(who.admin);
    for (const code of ["BC", "OBA"]) {
      for (const path of paths(code).filter((p) => !p.endsWith("held-back.csv"))) {
        const res = await admin.request(path);
        expect(res.status, path).toBe(200);
        await res.arrayBuffer();
      }
    }
    for (const [name, id, status] of [["volunteer", who.noRole, 404], ["signed out", null, 401]] as const) {
      const app = await appFor(id);
      for (const path of paths("BC")) {
        const res = await app.request(path);
        expect(res.status, `${name}: ${path}`).toBe(status);
        expect(res.headers.get("content-disposition")).toBeNull();
        await res.arrayBuffer();
      }
    }
  });

  it("sends a download nothing while an admin is impersonating, and shows the pages as the lead sees them", async () => {
    const { who, appFor } = await setup();
    const app = await appFor(who.admin);
    const cookie = `${IMPERSONATING_COOKIE}=${encodeURIComponent("Lena Lead")}`;
    expect((await app.request("/programs/BC/data/changes", { headers: { cookie } })).status).toBe(200);
    const file = await app.request(`/programs/BC/data/occurrences/${CURRENT_SEASON}.csv`, { headers: { cookie } });
    expect(file.status).toBe(403);
    await file.arrayBuffer();
  });

  it("downloads this program's file from the occurrences address and this program's rows from a changes line", async () => {
    const { who, appFor } = await setup();
    const app = await appFor(who.bcLead);
    const occurrences = await app.request(`/programs/BC/data/occurrences/${CURRENT_SEASON}.csv`);
    expect(occurrences.headers.get("content-disposition")).toMatch(new RegExp(`^attachment; filename="occurrences_BC_${CURRENT_SEASON}_`));
    expect(occurrences.headers.get("cache-control")).toBe("no-store");
    const text = await occurrences.text();
    expect(text).toContain("BC000001");
    expect(text).not.toContain("OBA00001");
    const changes = await app.request(`/programs/BC/data/changes/${GENERATION}/${lineProgramFile(LINE.id, "BCBA")}`);
    expect(await changes.text()).toBe("BC ROWS\n");
  });

  it("keeps /exports to admins, with the all-programs file, the links to each tab and the pages for records in no program", async () => {
    const { who, appFor } = await setup();
    expect((await (await appFor(who.bcLead)).request("/exports")).status).toBe(403);
    const page = await (await (await appFor(who.admin)).request("/exports")).text();
    expect(page).toContain('href="/programs/BC/data"');
    expect(page).toContain('href="/programs/OBA/data"');
    expect(page).toContain('href="/exports/occurrences.csv"');
    expect(page).toContain('href="/exports/changes"');
    expect(page).toContain('href="/exports/held-back"');
    // The menu offers Uploads now; the page itself does not.
    expect(page.slice(page.indexOf("<main>"))).not.toContain('href="/specimens/upload"');
  });
});

describe("the Data tab as production shows it", () => {
  it("offers BC no specimens-file upload, with each year's associations file and the old Beeline section", async () => {
    const { f, who, appFor } = await setup();
    await f.cacheArchive(BC, ["BCBA_9999999"], { readHoursAgo: 1 });
    await f.specimen({ field: "2600001", sample: { inat_observation_id: "111", host_name_as_observed: "'Salvia officinalis'", host_rank: "'species'" } });
    // The fixture offers BC two years for other tests' sake; production offers none.
    const saved = [...UPLOAD_CONSTANTS.BC!.years];
    UPLOAD_CONSTANTS.BC!.years = [];
    try {
      const html = await (await (await appFor(who.bcLead)).request("/programs/BC/data")).text();
      for (const absent of ["Upload to Ecdysis", "Check Ecdysis now", "Ecdysis specimens file"]) expect(html).not.toContain(absent);
      expect(html).toContain(en.programData.ecdysis.yearAssociations.downloadLabel(CURRENT_SEASON));
      expect(html).toContain(`href="/programs/BC/data/occurrences/${CURRENT_SEASON}.csv"`);
      expect(html).toContain(`href="/programs/BC/data/occurrences/${SETTLED_SEASON}.csv"`);
      expect(html).toContain('href="/programs/BC/data/changes"');
      expect(html).toContain('href="/programs/BC/data/held-back"');
      // A year whose only labelled specimens are trap samples has no row in the associations file, so none is offered.
      await f.specimen({ field: "2300001", year: SETTLED_SEASON - 1, sample: { kind: "'trap'", protocol: "'blue vane trap'", inat_observation_id: "222", host_name_as_observed: "'Ceanothus'", host_rank: "'genus'" } });
      const app = await appFor(who.bcLead);
      const again = await (await app.request("/programs/BC/data")).text();
      expect(again).not.toContain(`/ecdysis/${SETTLED_SEASON - 1}-hosts.csv`);
      expect((await app.request(`/programs/BC/data/ecdysis/${SETTLED_SEASON - 1}-hosts.csv`)).status).toBe(404);
      // Washington is read as a dataset: no yearly associations files, so no column and no instructions for them.
      const waba = await (await (await appFor(who.admin)).request("/programs/WaBA/data")).text();
      expect(waba).not.toContain(en.programData.ecdysis.colAssociationsFile);
      expect(waba).not.toContain(en.programData.ecdysis.yearAssociations.heading);
    } finally {
      UPLOAD_CONSTANTS.BC!.years = saved;
    }
  });
});

describe("the files by year, as each reader sees them", () => {
  it("shows each occurrences file's written time beside its size, and sets the instructions as one ordered list of steps like the other pages", async () => {
    const { who, appFor } = await setup();
    const app = await appFor(who.bcLead);
    const html = await (await app.request("/programs/BC/data")).text();
    expect(html).toMatch(/<td><a href="\/programs\/BC\/data\/occurrences\/\d{4}\.csv"[^>]*>Download \(\d+ KB\)<\/a><p class="meta">Written /);
    // The steps are the shared component's markup: an ordered list with class steps, numbered by the list, one item for each step.
    const list = /<ol class="steps">([^]*?)<\/ol>/.exec(html)![1]!;
    expect(list.match(/<li>/g)).toHaveLength(4);
    expect(list).not.toMatch(/<p>\s*(Step )?\d+[.:)]/);
    for (const page of ["/how-it-works", "/design/components"]) expect(await (await app.request(page)).text(), page).toContain('<ol class="steps">');
  });

  it("names each download link starting with its visible text, and writes Download with a size or a count in every column", async () => {
    const { f, who, appFor } = await setup();
    await f.cacheArchive(BC, ["BCBA_9999999"], { readHoursAgo: 1 });
    await f.specimen({ field: "2600003", sample: { inat_observation_id: "333", host_name_as_observed: "'Salvia officinalis'", host_rank: "'species'" } });
    await writeProgramArchives(f.db, f.dir);
    const html = await (await (await appFor(who.admin)).request("/programs/BC/data")).text();
    const links = [...html.matchAll(/<a href="([^"]*)" aria-label="([^"]*)">([^<]*)<\/a>/g)];
    expect(links.length).toBeGreaterThan(3);
    for (const [, href, label, text] of links) {
      expect(label!.startsWith(text!), href).toBe(true);
      expect(text, href).toMatch(/^Download( \(\d+(\.\d)? (KB|MB)\))?$/);
    }
  });

  it("tells a Washington lead of no archives, and of no yearly associations files, and says there are no files yet rather than no labelled specimens", async () => {
    const { f, appFor } = await setup();
    const person = ((await rows(f.conn, `INSERT INTO person (display_name) VALUES ('Wanda Lead') RETURNING entity_id`)) as [[number]])[0][0];
    await f.conn.run(`INSERT INTO program_lead (program_id, person_id) VALUES ((SELECT entity_id FROM program WHERE code = 'WaBA'), ${person})`);
    await rm(legacyProgramExportDir(f.dir), { recursive: true, force: true });
    const html = await (await (await appFor(person)).request("/programs/WaBA/data")).text();
    expect(html).toContain(en.programData.noFiles);
    for (const absent of ["Darwin Core", "archive", "labelled specimens", en.programData.ecdysis.colAssociationsFile]) expect(html, absent).not.toContain(absent);
  });
});

describe("a program's changes page", () => {
  it("shows that program's counts, examples and download, and nothing of another program", async () => {
    const { who, appFor } = await setup();
    const page = await (await (await appFor(who.bcLead)).request("/programs/BC/data/changes")).text();
    expect(page).toContain("BCFIELD1");
    expect(page).toContain(`/programs/BC/data/changes/${GENERATION}/${lineProgramFile(LINE.id, "BCBA")}`);
    for (const other of ["OBAFIELD1", "LARGEFIELD1", "NOSTATE1", "OBA before", "/exports/changes/", lineProgramFile(LINE.id, "OBA")]) expect(page).not.toContain(other);
  });

  it("shows staff on /exports only the records no program owns: none of a program's, and none At large", async () => {
    const { who, appFor } = await setup();
    const page = await (await (await appFor(who.admin)).request("/exports/changes")).text();
    expect(page).toContain("NOSTATE1");
    for (const other of ["BCFIELD1", "OBAFIELD1", "LARGEFIELD1"]) expect(page).not.toContain(other);
    // Its download is the file of those records only.
    expect(page).toContain(`/exports/changes/${GENERATION}/${lineUnownedFile(LINE.id)}`);
    // Beside it, the line's file of every program together, which the route still serves.
    expect(page).toContain(`/exports/changes/${GENERATION}/${lineFile(LINE.id)}"`);
    const file = await (await appFor(who.admin)).request(`/exports/changes/${GENERATION}/${lineUnownedFile(LINE.id)}`);
    expect(await file.text()).toBe("NO STATE ROWS\n");
  });

  it("shows Master Melittology's page the records At large, and no other program's page them", async () => {
    const { who, appFor } = await setup();
    const app = await appFor(who.admin);
    const mm = await (await app.request("/programs/MM/data/changes")).text();
    expect(mm).toContain("LARGEFIELD1");
    expect(mm).toContain(`/programs/MM/data/changes/${GENERATION}/${lineProgramFile(LINE.id, "MM")}`);
    for (const other of ["BCFIELD1", "OBAFIELD1", "NOSTATE1"]) expect(mm).not.toContain(other);
    expect(await (await app.request("/programs/BC/data/changes")).text()).not.toContain("LARGEFIELD1");
  });

  it("cuts a summary to the named programs, and refuses one written before counts were kept for each program", () => {
    const only = summaryFor(summary(), ["BCBA"])!;
    expect(only.programs).toEqual(["BCBA"]);
    expect(only.matched).toEqual({ BCBA: 5 });
    // Only the program's own duplicated field numbers, not the whole summary's.
    expect(only.duplicated).toBe(1);
    expect(summary().duplicated).toBe(6);
    expect(only.lines[0]).toMatchObject({ records: { BCBA: 1 }, values: 1, programFiles: { BCBA: 10 } });
    expect(only.lines[0]!.examples.map((e) => e.fieldNumber)).toEqual(["BCFIELD1"]);
    expect(summaryFor(summary(), ["NONE"])!.lines).toEqual([]);
    expect(summaryFor(summary(), [NO_STATE_WRITTEN])!.lines[0]!.records).toEqual({ [NO_STATE_WRITTEN]: 1 });
    expect(programGroups("MM", "MM")).toEqual(["MM", AT_LARGE]);
    expect(programGroups("BC", "BCBA")).toEqual(["BCBA"]);
    const old = summary();
    delete old.duplicatedByProgram;
    expect(summaryFor(old, ["BCBA"])).toBeNull();
    old.duplicatedByProgram = { BCBA: 1 };
    delete old.lines[0]!.valuesByProgram;
    expect(summaryFor(old, ["BCBA"])).toBeNull();
  });
});
