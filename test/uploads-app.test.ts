import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import { describe as describeInOrder, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";
import { HOLD_REASONS, MAX_FILE_BYTES, NOTE_COLUMN, SPECIMENS_LAYOUT, UNIT_COLUMNS, type Layout } from "../src/app/upload-plan.js";
import { IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { rows } from "./helpers.js";
import { CURRENT_SEASON } from "./helpers.js";
import { bytesOf, edited, matrixOf, uploadFixture, type UploadFixture } from "./upload-fixture.js";
import { buildWorkbook, serialOf } from "./workbook.js";
import { driveUploadArchive, serverUploadArchive, type KeptFile, type UploadArchive } from "../src/app/upload-archive.js";

/**
 * This file tests how the page shows every kind of unit, though the specimens file reads only a specimen's two: a
 * sample's dates, place and coordinates wait for the samples upload (beeline-kgyd.4). So the app these tests make is
 * given a layout in which every column that belongs to a unit is read. The comparison's own tests do the same by
 * giving it a parsed upload (test/upload-plan.test.ts); here it is the app's route that is given the wider layout.
 */
const WIDE: Layout = { ...SPECIMENS_LAYOUT, read: UNIT_COLUMNS };
const wideFixture = (signedInAs?: Parameters<typeof uploadFixture>[0], options: Parameters<typeof uploadFixture>[1] = {}) =>
  uploadFixture(signedInAs, { layout: WIDE, ...options });

/**
 * The groups run their tests at the same time: each has a store and an app of its own, and DuckDB does its work on
 * threads of its own. The group about the worker runs in order, since it tests a time limit and a memory limit.
 */
const describe = describeInOrder.concurrent;

const ORIGIN = "http://localhost:3054";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const esc = (text: string) => text.replaceAll("'", "&#39;");

const upload = (f: UploadFixture, file: Uint8Array | string, fileName = "edited.xlsx", fields: Record<string, string> = {}, cookie?: string) => {
  const body = new FormData();
  body.set("file", new File([file as BlobPart], fileName, { type: XLSX }));
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN, ...(cookie === undefined ? {} : { cookie }) }, body });
};

/** Every row a later slice would change, as text, so a before and an after can be compared. */
const records = async (f: UploadFixture) =>
  JSON.stringify(
    await Promise.all(
      ["determination", "sample", "specimen", "specimen_disposition", "sample_location"].map((t) =>
        rows(f.conn, `SELECT * FROM ${t} ORDER BY 1`).then((r) => r.map((row) => row.map(String))),
      ),
    ),
  );

const uploadCount = async (f: UploadFixture) => Number((await rows(f.conn, `SELECT count(*) FROM upload`))[0]![0]);
const kept = async (f: UploadFixture) => {
  try {
    return await readdir(f.paths.uploadsDir);
  } catch {
    return [];
  }
};

describe("uploads: who may use them", () => {
  it("lets a volunteer upload their own file, and offers them the link (beeline-kgyd.7; test/volunteer-uploads.test.ts)", async () => {
    const f = await wideFixture("volunteer");
    expect((await f.app.request("/specimens/upload")).status).toBe(200);
    const page = await (await f.app.request("/specimens?scope=all")).text();
    expect(page).toContain(`href="/specimens/upload"`);
    expect(page).toContain("/specimens.xlsx?");
    expect((await f.app.request("/specimens.xlsx?scope=all")).status).toBe(200);
  });

  it("refuses staff who are viewing Beeline as somebody else", async () => {
    const f = await wideFixture();
    const cookie = `${IMPERSONATING_COOKIE}=${encodeURIComponent("Vera Volunteer")}`;
    const get = await f.app.request("/specimens/upload", { headers: { cookie } });
    expect(get.status).toBe(403);
    const post = await upload(f, await f.download(), "edited.xlsx", {}, cookie);
    expect(post.status).toBe(403);
    expect(await post.text()).toBe(en.errors.readOnlyImpersonating);
    expect(await uploadCount(f)).toBe(0);
    expect(await kept(f)).toEqual([]);
  });

  it("links staff to it from the specimens listing, beside the Excel file, and from the exports", async () => {
    const f = await wideFixture();
    const page = await (await f.app.request("/specimens?scope=all")).text();
    expect(page).toContain(`href="/specimens/upload"`);
    expect(page).toContain(en.uploads.linkFromSpecimens);
    expect(page).toContain(en.listings.csv.edit);
    expect(await (await f.app.request("/exports")).text()).toContain(`href="/specimens/upload"`);
  });
});

describe("uploading a file", () => {
  it("shows the form, which takes an Excel file, with the example in the hint and not as a placeholder", async () => {
    const f = await wideFixture();
    const body = await (await f.app.request("/specimens/upload")).text();
    expect(body).toContain(`enctype="multipart/form-data"`);
    expect(body).toContain(`type="file"`);
    expect(body).toContain(`accept=".xlsx,.csv,${XLSX},text/csv"`);
    expect(body).toContain(en.uploads.form.fileLabel);
    expect(body).toContain(en.uploads.none);
    expect(body).not.toContain("placeholder=");
    expect(body).toContain("an email&#39;s message id");
  });

  it("stores nothing for a file it cannot read, and says why", async () => {
    const f = await wideFixture();
    const refused = async (file: Uint8Array | string, says: string) => {
      const res = await upload(f, file);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(esc(says));
    };
    await refused(buildWorkbook([["fieldNumber", "locality"], ["OBA10001", "Corvallis"]]), en.uploads.refused.no_specimen_id_column!);
    await refused(buildWorkbook([["specimenId", "locality", "locality"], ["1", "a", "b"]]), en.uploads.refusedRepeatedColumn("locality"));
    await refused(buildWorkbook([["specimenId", "locality"]]), en.uploads.refused.no_rows!);
    await refused(buildWorkbook([["specimen Id", "locality"], ["1", "a"]]), en.uploads.refusedNearMiss("specimenId"));
    await refused(zipSync({ "hello.txt": strToU8("hi") }), en.uploads.refused.unreadable!);
    // An encrypted or labelled workbook is an old Office file, not a zip.
    await refused(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]), en.uploads.refused.protected_file!);
    // Several tabs, none of them specimens: they are named, and the person is told what to do.
    const tabs = edited(await f.download(), [], { sheets: { name: "Sheet1", others: ["Notes"] } });
    await refused(tabs, en.uploads.refusedNoSuchSheet("Sheet1, Notes"));
    expect(en.uploads.refusedNoSuchSheet("Sheet1, Notes")).toMatch(/Keep the edited rows on a tab named specimens/);
    expect(await uploadCount(f)).toBe(0);
    expect(await kept(f)).toEqual([]);
    const none = await f.app.request("/specimens/upload", { method: "POST", headers: { origin: ORIGIN }, body: new FormData() });
    expect(none.status).toBe(400);
    expect(await none.text()).toContain(en.uploads.refused.noFile);
  });

  it("refuses a file that is neither an Excel file nor text, and a text file that is not one of Beeline's", async () => {
    const f = await wideFixture();
    // Bytes with a zero in them are no CSV, and are no zip either.
    const binary = await upload(f, Uint8Array.from([1, 2, 3, 0, 5, 6, 7, 8, 9]), "edited.csv");
    expect(binary.status).toBe(400);
    expect(await binary.text()).toContain(esc(en.uploads.refused.not_a_zip!));
    // Text is read as a CSV, under any name, and has to have Beeline's columns.
    const text = await upload(f, "locality,county\nCorvallis,Benton\n", "edited.xlsx");
    expect(text.status).toBe(400);
    expect(await text.text()).toContain(esc(en.uploads.refused.no_specimen_id_column!));
    expect(await uploadCount(f)).toBe(0);
    expect(await kept(f)).toEqual([]);
  });

  it("keeps an accepted file on disk and in upload, byte for byte, and sends the person to its page", async () => {
    const f = await wideFixture();
    const bytes = edited(await f.download(), [{ id: f.ids.a1, set: { disposition: "missing", occurrenceRemarks: "Lost" } }]);
    const res = await upload(f, bytes, "C:\\Users\\x\\my edited file.xlsx", { reference: " https://github.com/example/example/issues/7 " });
    expect(res.status).toBe(303);
    const [id, by, name, sha, size, count, reference] = (
      await rows(f.conn, `SELECT entity_id, uploaded_by, file_name, sha256, byte_size, row_count, reference FROM upload`)
    )[0]!;
    expect(res.headers.get("location")).toBe(`/uploads/${id}`);
    expect(by).toBe(f.staffer);
    expect(name).toBe("C:\\Users\\x\\my edited file.xlsx");
    expect(count).toBe(4);
    expect(size).toBe(bytes.byteLength);
    expect(sha).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(reference).toBe("https://github.com/example/example/issues/7");
    // On disk under the upload's id, with a safe name, byte for byte.
    expect(await kept(f)).toEqual([String(id)]);
    expect(await readdir(join(f.paths.uploadsDir, String(id)))).toEqual(["upload.xlsx"]);
    expect(Buffer.compare(await readFile(join(f.paths.uploadsDir, String(id), "upload.xlsx")), Buffer.from(bytes))).toBe(0);
    // And in the person's list, as a link.
    expect(await (await f.app.request("/specimens/upload")).text()).toContain(`<a href="/uploads/${id}">C:\\Users\\x\\my edited file.xlsx</a>`);
  });
});

/** An archive that keeps nothing anywhere: it records what it was asked to keep, and fails where a test says. */
function fakeArchive(behaviour: { keep?: (file: KeptFile) => Promise<void> } = {}) {
  const kept: KeptFile[] = [];
  const discarded: string[] = [];
  const archive: UploadArchive = {
    async keep(file) {
      await behaviour.keep?.(file);
      kept.push(file);
      return `drive-${kept.length}`;
    },
    async discard(id) {
      discarded.push(id);
    },
  };
  return { archive, kept, discarded };
}

describe("keeping the file in Drive (beeline-kgyd.1)", () => {
  it("keeps an accepted file in Drive, named so a person can find it, and records where", async () => {
    const fake = fakeArchive();
    const f = await wideFixture("staffer", { archive: fake.archive });
    const res = await upload(f, await f.download(), "my bees.xlsx");
    expect(res.status).toBe(303);
    const [[id, driveId]] = (await rows(f.conn, `SELECT entity_id, drive_file_id FROM upload`)) as [[number, string]];
    expect(driveId).toBe("drive-1");
    expect(fake.kept).toHaveLength(1);
    const file = fake.kept[0]!;
    // The file it sent is the one on disk, under its own folder.
    expect(file.path).toBe(join(f.paths.uploadsDir, String(id), "upload.xlsx"));
    expect(file.name).toMatch(/^upload \d+ staffer \d{4}-\d{2}-\d{2} my bees\.xlsx$/);
    expect(file.name.startsWith(`upload ${id} `)).toBe(true);
    expect(file.description).toBe(en.uploads.keptDescription(id, "staffer"));
    expect(file.properties).toEqual({ uploadId: String(id), uploadedBy: "staffer" });
    // The preview links staff to the copy.
    expect(await (await f.app.request(`/uploads/${id}`)).text()).toContain(`href="https://drive.google.com/file/d/drive-1/view"`);
  });

  it("never sends a refused file to Drive", async () => {
    const fake = fakeArchive();
    const f = await wideFixture("staffer", { archive: fake.archive });
    expect((await upload(f, buildWorkbook([["fieldNumber"], ["OBA10001"]]))).status).toBe(400);
    expect(fake.kept).toEqual([]);
    expect(await uploadCount(f)).toBe(0);
  });

  it("refuses the upload when Drive does not keep the file, and keeps nothing at all", async () => {
    const fake = fakeArchive({ keep: () => Promise.reject(new Error("Drive answered 503")) });
    const f = await wideFixture("staffer", { archive: fake.archive });
    const res = await upload(f, await f.download());
    expect(res.status).toBe(503);
    expect(await res.text()).toContain(esc(en.uploads.refused.not_kept!));
    expect(await uploadCount(f)).toBe(0);
    expect(await kept(f)).toEqual([]);
  });

  it("bins the copy in Drive when the upload's row cannot be written after it", async () => {
    // The fake writes a row with the upload's own id while Drive "stores" the file, so the app's insert then fails.
    let f: UploadFixture | undefined;
    const fake = fakeArchive({
      keep: async (file) => {
        const id = Number(/^upload (\d+) /.exec(file.name)![1]);
        await f!.conn.run(
          `INSERT INTO upload (entity_id, uploaded_by, uploaded_at, file_name, sha256, byte_size, row_count) VALUES (${id}, ${f!.staffer}, now(), 'other.xlsx', '${"a".repeat(64)}', 1, 1)`,
        );
      },
    });
    f = await wideFixture("staffer", { archive: fake.archive });
    const res = await upload(f, await f.download());
    expect(res.status).toBe(500);
    expect(fake.discarded).toEqual(["drive-1"]);
    expect(await kept(f)).toEqual([]);
    expect(await rows(f.conn, `SELECT file_name, drive_file_id FROM upload`)).toEqual([["other.xlsx", null]]);
  });

  it("keeps the file on disk only, and links to nothing, where the app has no key, as in every test", async () => {
    const f = await wideFixture();
    const res = await upload(f, await f.download());
    expect(res.status).toBe(303);
    expect(await rows(f.conn, `SELECT drive_file_id FROM upload`)).toEqual([[null]]);
    expect(await (await f.app.request(res.headers.get("location")!)).text()).not.toContain("drive.google.com");
  });

  it("will not make a Drive archive under Vitest, so no test can write to the real folder", () => {
    expect(() => driveUploadArchive({ client_email: "x@example.com", private_key: "k", token_uri: "https://example.com" }, "folder")).toThrow(/Vitest/);
    const key = { client_email: "x@example.com", private_key: "k", token_uri: "https://example.com" };
    expect(() => serverUploadArchive(key, "production")).toThrow(/Vitest/);
    expect(serverUploadArchive(null, "production")).toBeNull();
  });

  it("keeps nothing in Drive outside production, even with the key: the folder is production's", () => {
    const key = { client_email: "x@example.com", private_key: "k", token_uri: "https://example.com" };
    // Not made at all, so not even the Vitest guard is reached.
    expect(serverUploadArchive(key, "development")).toBeNull();
    expect(serverUploadArchive(key, "sandbox")).toBeNull();
  });
});

describe("the upload table", () => {
  it("refuses an empty file, a file with no rows and a hash that is not 64 characters, since a deployed store cannot gain a CHECK later", async () => {
    const f = await wideFixture();
    const insert = (sha: string, size: number, count: number) =>
      f.conn.run(
        `INSERT INTO upload (uploaded_by, uploaded_at, file_name, sha256, byte_size, row_count) VALUES (${f.staffer}, now(), 'x.xlsx', '${sha}', ${size}, ${count})`,
      );
    const good = "a".repeat(64);
    await expect(insert(good, 0, 1)).rejects.toThrow();
    await expect(insert(good, 1, 0)).rejects.toThrow();
    await expect(insert("abc", 1, 1)).rejects.toThrow();
    await insert(good, 1, 1);
  });
});

describe("the page and the file with notes", () => {
  const onSample = (f: UploadFixture, set: Record<string, string>) => [f.ids.a1, f.ids.a2, f.ids.a3].map((id) => ({ id, set }));
  const pageOf = async (f: UploadFixture, bytes: Uint8Array) => (await f.app.request((await upload(f, bytes)).headers.get("location")!)).text();
  const p = en.uploads.page;
  const n = en.uploads.notes;

  it("counts what differs, says nothing was changed, notes each row in the file, and changes no record", async () => {
    const f = await wideFixture();
    const { a1, a2, b1 } = f.ids;
    const before = await records(f);
    const bytes = edited(await f.download(), [
      { id: a1, set: { disposition: "missing", occurrenceRemarks: "Lost", county: "Linn" } },
      ...onSample(f, { locality: "Albany" }),
      { id: b1, set: { specimenId: "987654" } },
    ]);
    const res = await upload(f, bytes);
    const location = res.headers.get("location")!;
    const page = await f.app.request(location);
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain(esc(p.staffOnlyDeterminations));
    expect(body).toContain(p.rows(4));
    expect(body).toContain(p.differ(3));
    expect(body).toContain(esc(p.cantUse(1)));
    expect(body).toContain(`href="${location}/notes"`);
    expect(body).not.toMatch(/offered|held/i);
    // No list of rows on the page: the notes are in the file.
    expect(body).not.toContain("Albany");
    const notes = await notesOf(f, location);
    expect(notes.get(String(a1))).toContain(n.cell("disposition", n.nothing, '"missing"'));
    expect(notes.get(String(a1))).toContain(n.cell("locality", '"Corvallis"', '"Albany"'));
    expect(notes.get(String(a1))).toContain(n.notRead(n.cell("county", '"BentonCo"', '"Linn"')));
    expect(notes.get(String(a2))).toBe(n.differs(n.cell("locality", '"Corvallis"', '"Albany"')));
    expect(notes.get("987654")).toBe(n.cantUse(n.reason.no_specimen!));
    expect(await records(f)).toBe(before);
    expect(await uploadCount(f)).toBe(1);
  });

  it("names the columns that were not read, and the one that was probably meant", async () => {
    const f = await wideFixture();
    const body = await pageOf(f, edited(await f.download(), [{ id: f.ids.a1, set: { county: "Linn" } }], { renameColumns: { sex: " sex " }, addColumns: { "My notes": "see me" } }));
    expect(body).toContain(esc(p.unrecognised("My notes")));
    const renamed = await pageOf(f, edited(await f.download(), [], { renameColumns: { sex: "SEX" } }));
    expect(renamed).toContain(esc(p.unrecognised(p.probably("SEX", "sex"))));
    expect(await pageOf(f, edited(await f.download()))).not.toContain("didn&#39;t read these columns");
  });

  it("says which tabs were not read", async () => {
    const f = await wideFixture();
    const body = await pageOf(f, edited(await f.download(), [{ id: f.ids.a1, set: { county: "Linn" } }], { sheets: { others: ["Notes"], before: true } }));
    expect(body).toContain(p.otherSheets("Notes"));
    expect(await pageOf(f, edited(await f.download()))).not.toContain("Beeline read only the tab");
  });

  it("tells the reader what to do about a number, which has a minus sign where an Oregon longitude has one", () => {
    expect(n.reason.number_unreadable).toMatch(/minus sign|-123\.262/);
  });

  it("notes a sample for either reason its details may not match, and says both", async () => {
    const f = await wideFixture();
    const download = await f.download();
    await f.conn.run(`UPDATE sample SET protocol = 'blue vane trap' WHERE entity_id = ${f.ids.sampleA}`);
    const location = (await upload(f, edited(download, onSample(f, { locality: "Elsewhere" })))).headers.get("location")!;
    expect((await notesOf(f, location)).get(String(f.ids.a2))).toBe(n.cantUse(n.reason.sample_changed_since!));
    expect(n.reason.sample_changed_since).toMatch(/it changed, or the file was downloaded by someone who isn't shown its location/);
  });

  it("notes a date with a time of day, with what to do", async () => {
    const f = await wideFixture();
    const location = (await upload(f, edited(await f.download(), [{ id: f.ids.a1, set: { scientificName: "Bombus", dateIdentified: { date: serialOf("2025-07-01") + 0.5 } } }]))).headers.get("location")!;
    expect((await notesOf(f, location)).get(String(f.ids.a1))).toBe(n.cantUse(n.reason.holds_time!));
    expect(n.reason.holds_time).toMatch(/Format it as text/);
  });

  it("says in plain words what is wrong and what to do, for every reason, without Beeline's own words for it", () => {
    const words = /\b(parse|schema|normali[sz]e|unit|cell type|null|held|hold|plan|reader|layout|draft)\b/i;
    for (const reason of HOLD_REASONS) {
      expect(n.reason[reason], reason).toBeTruthy();
      expect(n.reason[reason], reason).not.toMatch(words);
    }
    for (const [key, text] of Object.entries(p)) {
      const said = String(typeof text === "function" ? (text as (...a: unknown[]) => string)(2, 3) : text);
      expect(said, key).not.toMatch(words);
    }
    expect(n.grey).not.toMatch(words);
  });

  it("shows another member of staff's upload to an admin, and its notes", async () => {
    const f = await wideFixture();
    const bytes = edited(await f.download(), [{ id: f.ids.a2, set: { disposition: "missing", occurrenceRemarks: "Lost" } }]);
    // Another member of staff's: a volunteer's file is not staff's, and is compared as theirs (test/volunteer-uploads.test.ts).
    await f.conn.run(`INSERT INTO person_admin (person_id) VALUES (${f.delegate})`);
    await f.conn.run(
      `INSERT INTO upload (uploaded_by, uploaded_at, file_name, sha256, byte_size, row_count)
       VALUES (${f.delegate}, now(), 'theirs.xlsx', '${createHash("sha256").update(bytes).digest("hex")}', ${bytes.byteLength}, 4)`,
    );
    const id = (await rows(f.conn, `SELECT entity_id FROM upload`))[0]![0];
    await mkdir(join(f.paths.uploadsDir, String(id)), { recursive: true });
    await writeFile(join(f.paths.uploadsDir, String(id), "upload.xlsx"), bytes);
    const res = await f.app.request(`/uploads/${id}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Dana Delegate");
    expect(body).toContain(p.differ(1));
    expect((await notesOf(f, `/uploads/${id}`)).get(String(f.ids.a2))).toContain('file says "missing"');
    // Not in the staff member's own list.
    expect(await (await f.app.request("/specimens/upload")).text()).not.toContain("theirs.xlsx");
  });

  it("says when the kept file is gone, and refuses one whose bytes are not what arrived", async () => {
    const f = await wideFixture();
    const bytes = edited(await f.download());
    const res = await upload(f, bytes);
    const location = res.headers.get("location")!;
    const id = location.split("/").pop()!;
    const keptFile = join(f.paths.uploadsDir, id, "upload.xlsx");
    expect((await f.app.request(location)).status).toBe(200);
    // Altered after it arrived, even by a byte.
    await writeFile(keptFile, Buffer.concat([Buffer.from(bytes), Buffer.from(" ")]));
    const altered = await f.app.request(location);
    expect(altered.status).toBe(500);
    expect(await altered.text()).toContain(p.fileAltered);
    expect((await f.app.request(`${location}/notes`)).status).toBe(500);
    // Gone.
    await rm(join(f.paths.uploadsDir, id), { recursive: true });
    const gone = await f.app.request(location);
    expect(gone.status).toBe(500);
    expect(await gone.text()).toContain(p.fileMissing);
    expect((await f.app.request("/uploads/999999")).status).toBe(404);
    expect((await f.app.request("/uploads/999999/notes")).status).toBe(404);
  });

  it("refuses a body over the limit however it is sent, and stores nothing", async () => {
    const f = await wideFixture();
    const big = new Uint8Array(MAX_FILE_BYTES + 64 * 1024 + 4096);
    // A body with no declared length: a stream, which is what a lying or chunked client sends.
    const form = new FormData();
    form.set("file", new File([big], "big.xlsx", { type: XLSX }));
    const encoded = new Response(form);
    const contentType = encoded.headers.get("content-type")!;
    const asBytes = new Uint8Array(await encoded.arrayBuffer());
    const streamed = await f.app.request("/specimens/upload", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": contentType },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(asBytes);
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(400);
    expect(await streamed.text()).toContain(esc(en.uploads.refused.too_large!));
    // And one that does declare its length.
    const declared = await upload(f, big);
    expect(declared.status).toBe(400);
    expect(await declared.text()).toContain(esc(en.uploads.refused.too_large!));
    expect(await uploadCount(f)).toBe(0);
    expect(await kept(f)).toEqual([]);
  });

  it("notes an identification that is not complete, or a cell it cannot read", async () => {
    const f = await wideFixture();
    const location = (await upload(f, edited(await f.download(), [
      { id: f.ids.a1, set: { scientificName: "Bombus", sex: "male", dateIdentified: "garbage" } },
      { id: f.ids.a2, set: { sex: "queen" } },
    ]))).headers.get("location")!;
    const notes = await notesOf(f, location);
    expect(notes.get(String(f.ids.a1))).toBe(n.cantUse(n.reason.date_unreadable!));
    expect(notes.get(String(f.ids.a2))).toBe(n.cantUse(n.reason.name_blank!));
  });

  it("notes a name the specimen's record changed under since, and shows no version code", async () => {
    const f = await wideFixture();
    const download = await f.download();
    await f.conn.run(`UPDATE determination SET sex = 'male' WHERE specimen_id = ${f.ids.a1}`);
    const location = (await upload(f, edited(download, [{ id: f.ids.a1, set: { scientificName: "Andrena" } }]))).headers.get("location")!;
    expect((await notesOf(f, location)).get(String(f.ids.a1))).toBe(n.cantUse(n.reason.specimen_changed_since!));
    expect(await (await f.app.request(location)).text()).not.toMatch(/\bs[0-9a-f]{12}\b/);
  });

  it("counts only what is not zero: columns not read, nothing different, and rows not matched", async () => {
    const f = await wideFixture();
    const download = await f.download();
    const other = await pageOf(f, edited(download, [{ id: f.ids.a1, set: { county: "Linn" } }]));
    expect(other).toContain(esc(p.staffGrey(1)));
    expect(other).toContain(p.same(3));
    expect(other).not.toContain(p.differ(0));
    const none = await pageOf(f, edited(download));
    expect(none).toContain(p.same(4));
    // Nothing to note, so nothing to download.
    expect(none).not.toContain("/notes");
    const unmatched = await pageOf(f, edited(download, [{ id: f.ids.a1, set: { specimenId: "987654" } }]));
    expect(unmatched).toContain(esc(p.cantUse(1)));
  });

  it("heads the page with the file's name and its rows", async () => {
    const f = await wideFixture();
    const res = await upload(f, edited(await f.download()), "edited specimens.xlsx");
    const body = await (await f.app.request(res.headers.get("location")!)).text();
    expect(body).toContain("<h1>edited specimens.xlsx</h1>");
    expect(body).toContain(p.rows(4));
  });

  it("will not write into a folder an earlier upload already used, and writes no row", async () => {
    const f = await wideFixture();
    // The id the next upload will draw, as a store restored to an earlier copy could draw it again.
    const next = Number((await rows(f.conn, `SELECT nextval('entity_id_seq')`))[0]![0]) + 1;
    const folder = join(f.paths.uploadsDir, String(next));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "upload.xlsx"), "earlier upload");
    const res = await upload(f, await f.download());
    expect(res.status).toBe(500);
    expect(await readFile(join(folder, "upload.xlsx"), "utf8")).toBe("earlier upload");
    expect(await readdir(folder)).toEqual(["upload.xlsx"]);
    expect(await uploadCount(f)).toBe(0);
  });

  it("hands back the file with a note on every row, its cells and headings as they were, and it uploads again", async () => {
    const f = await wideFixture();
    const bytes = edited(await f.download(), [{ id: f.ids.a1, set: { disposition: "missing", occurrenceRemarks: "Lost" } }], { addColumns: { "My notes": "see me" } });
    const location = (await upload(f, bytes)).headers.get("location")!;
    const res = await f.app.request(`${location}/notes`);
    expect(res.headers.get("content-type")).toBe(XLSX);
    const noted = new Uint8Array(await res.arrayBuffer());
    const sent = matrixOf(bytes);
    const back = matrixOf(noted);
    // The same file, its tabs, and one column after its last.
    expect(back[0]).toEqual([...sent[0]!, NOTE_COLUMN]);
    back.slice(1).forEach((row, i) => expect(row.slice(0, -1)).toEqual(sent[i + 1]));
    const parts = (b: Uint8Array) => Object.keys(unzipSync(b)).sort();
    expect(parts(noted)).toEqual(parts(bytes));
    // Uploaded again, the note column is neither read nor reported, and the page says what the first one did.
    const again = await pageOf(f, noted);
    expect(again).not.toContain(esc(p.unrecognised(NOTE_COLUMN)));
    expect(again).toContain(p.differ(1));
    // And a second time: the old notes are replaced, not repeated.
    const twice = matrixOf(new Uint8Array(await (await f.app.request(`${(await upload(f, noted)).headers.get("location")!}/notes`)).arrayBuffer()));
    expect(twice[0]!.filter((h) => h === NOTE_COLUMN)).toHaveLength(1);
  });

  it("notes every row of one specimen named many times", async () => {
    const f = await wideFixture();
    const matrix = matrixOf(await f.download());
    const row = matrix.find((r) => r.includes("OBA10001"))!;
    const location = (await upload(f, buildWorkbook([matrix[0]!, ...Array.from({ length: 250 }, () => row)]))).headers.get("location")!;
    const back = matrixOf(new Uint8Array(await (await f.app.request(`${location}/notes`)).arrayBuffer()));
    const at = back[0]!.indexOf(NOTE_COLUMN);
    expect(back.slice(1).every((r) => r[at] === n.cantUse(n.reason.repeated!))).toBe(true);
    expect(back).toHaveLength(251);
  });
});

/** The notes in an upload's file with notes, by the row's specimenId cell. */
async function notesOf(f: UploadFixture, location: string): Promise<Map<string, string>> {
  const m = matrixOf(new Uint8Array(await (await f.app.request(`${location}/notes`)).arrayBuffer()));
  const at = m[0]!.indexOf("specimenId");
  const note = m[0]!.indexOf(NOTE_COLUMN);
  return new Map(m.slice(1).map((r) => [r[at]!, r[note] ?? ""]));
}

describeInOrder("reading an upload in a worker", () => {
  const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

  it("shows two previews of one upload at once", async () => {
    const f = await wideFixture();
    const res = await upload(f, edited(await f.download(), [{ id: f.ids.a1, set: { disposition: "missing", occurrenceRemarks: "Lost" } }]));
    const location = res.headers.get("location")!;
    const pages = await Promise.all([f.app.request(location), f.app.request(location), f.app.request(location)]);
    expect(pages.map((p) => p.status)).toEqual([200, 200, 200]);
    for (const p of pages) expect(await p.text()).toContain(en.uploads.page.differ(1));
  });

  it("refuses a file that takes longer than the limit, says so in plain words, and stores nothing", async () => {
    const f = await wideFixture("staffer", { readLimits: { timeMs: 1, inThread: false } });
    const res = await upload(f, await f.download());
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(esc(en.uploads.refused.took_too_long!));
    expect(await uploadCount(f)).toBe(0);
    expect(await kept(f)).toEqual([]);
  });

  it("refuses a workbook that needs more memory than the reader has, and the app goes on answering", async () => {
    const f = await wideFixture("staffer", { readLimits: { memoryMb: 24, inThread: false } });
    const rows = Array.from({ length: 50_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${"x".repeat(400)}</t></is></c></row>`).join("");
    const bomb = zipSync({ ...unzipSync(buildWorkbook([["specimenId"]])), "xl/worksheets/sheet1.xml": strToU8(`<worksheet xmlns="${MAIN}"><sheetData>${rows}</sheetData></worksheet>`) });
    const res = await upload(f, bomb);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(esc(en.uploads.refused.too_large_unpacked!));
    expect(await uploadCount(f)).toBe(0);
    expect((await f.app.request("/specimens/upload")).status).toBe(200);
    expect((await f.app.request("/specimens?scope=all")).status).toBe(200);
  }, 60_000);

  it("keeps the page small for a file of thousands of rows of one specimen, and for a sample of thousands of specimens", async () => {
    const f = await wideFixture();
    const matrix = matrixOf(await f.download());
    const row = matrix.find((r) => r.includes("OBA10001"))!;
    const repeated = await pageOf(f, buildWorkbook([matrix[0]!, ...Array.from({ length: 5_000 }, () => row)]));
    expect(repeated).toContain(esc(en.uploads.page.cantUse(5_000)));
    expect(repeated.length).toBeLessThan(60_000);
    // A sample with 1,500 more specimens, one row of it edited: every row of the sample noted, and the page no bigger.
    await f.conn.run(`INSERT INTO specimen (sample_id, specimen_number) SELECT ${f.ids.sampleA}, 100 + i FROM range(0, 1500) t(i)`);
    const res = await upload(f, edited(await f.download(), [{ id: f.ids.a1, set: { locality: "Elsewhere" } }]));
    const big = await (await f.app.request(res.headers.get("location")!)).text();
    expect(big).toContain(esc(en.uploads.page.cantUse(1_503)));
    expect(big.length).toBeLessThan(60_000);
  }, 90_000);

  const pageOf = async (f: UploadFixture, bytes: Uint8Array) => (await f.app.request((await upload(f, bytes)).headers.get("location")!)).text();
});
