import { DuckDBInstance } from "@duckdb/node-api";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configFromEnv } from "../src/app/config.js";
import { authoredFiles, buildJobs } from "../src/app/jobs/registry.js";
import type { JobContext } from "../src/app/jobs/framework.js";
import type { DriveFile, ServiceAccountKey } from "../src/drive-service-account.js";
import {
  backUp,
  type BackupManifest,
  backupName,
  backupsToTrash,
  backupTakenAt,
  checkBackup,
  abortableSleep,
  confirmUpload,
  listUntilFound,
  writeArchive,
} from "../src/store-backup.js";
import { fillOrder, snapshotCatalog, verifySnapshot } from "../src/store-snapshot.js";
import { createMemoryDb, rows } from "./helpers.js";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const scratch = () => mkdtemp(join(tmpdir(), "beeline-backup-"));

/** A store from the real schema, with a taxonomy whose children sort ahead of their parents. */
async function storeWithData() {
  const { instance, conn } = await createMemoryDb();
  const dir = await scratch();
  // Ids chosen so the species is numbered below its genus and the genus
  // below its family: a copy that inserts the table in one statement, or in
  // id order, fails on the reference to a parent not yet copied.
  // One statement each: DuckDB will not take a row and its parent in one.
  await conn.run(`INSERT INTO animal (entity_id, parent_id, rank, scientific_name) VALUES (900, NULL, 'family', 'Apidae')`);
  await conn.run(`INSERT INTO animal (entity_id, parent_id, rank, scientific_name) VALUES (800, 900, 'genus', 'Bombus')`);
  await conn.run(`INSERT INTO animal (entity_id, parent_id, rank, scientific_name) VALUES (700, 800, 'species', 'Bombus vosnesenskii')`);
  await conn.run(`INSERT INTO person (display_name) VALUES ('A. Collector')`);
  await conn.run(`INSERT INTO session (id_sha256, inat_user_id, created_at, last_seen_at) VALUES (repeat('a', 64), 1, now(), now())`);
  const [[catalog]] = (await rows(conn, "SELECT current_database()")) as [[string]];
  return { instance, conn, dir, catalog };
}

describe("a copy of a store", () => {
  it("fills every table after the tables it refers to", () => {
    const refs = [
      { table: "main.child", columns: ["p"], referencedTable: "main.parent", referencedColumns: ["id"] },
      { table: "main.parent", columns: ["up"], referencedTable: "main.parent", referencedColumns: ["id"] },
    ];
    expect(fillOrder(["main.child", "main.parent", "main.alone"], refs)).toEqual(["main.parent", "main.alone", "main.child"]);
    const cycle = [
      { table: "main.a", columns: ["b"], referencedTable: "main.b", referencedColumns: ["id"] },
      { table: "main.b", columns: ["a"], referencedTable: "main.a", referencedColumns: ["id"] },
    ];
    expect(() => fillOrder(["main.a", "main.b"], cycle)).toThrow(/cycle/);
  });

  it("holds every row, keeps the sequence where it was, and still enforces the schema", async () => {
    const { conn, dir, catalog } = await storeWithData();
    const [[next]] = (await rows(conn, "SELECT nextval('entity_id_seq')")) as [[bigint]];
    const path = join(dir, "copy.duckdb");
    const snap = await snapshotCatalog(conn, catalog, path, null);
    expect(snap.tables["main.animal"]).toBe(3);
    expect(snap.tables["main.person"]).toBe(1);
    await verifySnapshot(path, null, snap);

    const copy = await (await DuckDBInstance.create(path)).connect();
    // A restored store must not hand out an entity_id it already used.
    expect(await rows(copy, "SELECT nextval('entity_id_seq')")).toEqual([[next + 1n]]);
    expect(await rows(copy, "SELECT scientific_name FROM animal WHERE parent_id = 800")).toEqual([["Bombus vosnesenskii"]]);
    await expect(copy.run("INSERT INTO animal (parent_id, rank, scientific_name) VALUES (12345, 'genus', 'Nowhere')")).rejects.toThrow(
      /foreign key/i,
    );
    // Views and comments come across with the tables.
    expect((await rows(copy, "SELECT count(*) FROM duckdb_views() WHERE NOT internal"))[0]![0]).toBeGreaterThan(50n);
    expect((await rows(copy, "SELECT comment FROM duckdb_tables() WHERE table_name = 'animal'"))[0]![0]).toMatch(/curated taxonomy/);
  });

  it("is encrypted when taken with a key, as the retired private store's copies were", async () => {
    const { conn, dir, catalog } = await storeWithData();
    const path = join(dir, "encrypted-copy.duckdb");
    const snap = await snapshotCatalog(conn, catalog, path, KEY);
    expect(snap.tables["main.session"]).toBe(1);
    await verifySnapshot(path, KEY, snap);
    await expect(verifySnapshot(path, null, snap)).rejects.toThrow();
    // Not a byte of it in the clear.
    expect((await readFile(path)).includes(Buffer.from("A. Collector"))).toBe(false);
  });

  it("is refused when it does not hold what was copied into it", async () => {
    const { conn, dir, catalog } = await storeWithData();
    const path = join(dir, "copy.duckdb");
    const snap = await snapshotCatalog(conn, catalog, path, null);
    await expect(verifySnapshot(path, null, { ...snap, tables: { ...snap.tables, "main.animal": 4 } })).rejects.toThrow(/animal holds 3 rows, 4 were copied/);
    // And a copy that lost part of its schema without losing a row.
    const constraints = snap.shape.constraints + 1;
    await expect(verifySnapshot(path, null, { ...snap, shape: { ...snap.shape, constraints } })).rejects.toThrow(
      new RegExp(`${constraints - 1} constraints where the store has ${constraints}`),
    );
  });
});

describe("which copies are kept", () => {
  const now = new Date("2026-10-12T10:00:00Z");
  const night = (iso: string) => ({ name: backupName(new Date(iso)) });

  it("names a backup by its instant and reads the instant back", () => {
    const at = new Date("2026-10-12T10:15:07.123Z");
    expect(backupName(at)).toBe("beeline-backup-20261012T101507Z.tar.gz");
    expect(backupTakenAt(backupName(at))).toEqual(new Date("2026-10-12T10:15:07Z"));
    expect(backupTakenAt("beeline-authored-20261012.tar.gz")).toBeNull();
  });

  it("keeps two weeks of nights and the first copy of each of the last twelve months", () => {
    const files = [
      night("2026-10-11T10:00:00Z"), // yesterday
      night("2026-09-29T10:00:00Z"), // 13 days: kept
      night("2026-09-27T10:00:00Z"), // 15 days, not September's first: goes
      night("2026-09-01T10:00:00Z"), // September's first
      night("2026-08-02T10:00:00Z"), // August's first, since the 1st failed
      night("2026-08-03T10:00:00Z"), // goes
      night("2025-11-01T10:00:00Z"), // eleven months back: kept
      night("2025-10-01T10:00:00Z"), // twelve months back: goes
      { name: "someone-elses-file.pdf" }, // never touched
    ];
    expect(backupsToTrash(files, now).map((f) => f.name)).toEqual([
      backupName(new Date("2026-09-27T10:00:00Z")),
      backupName(new Date("2026-08-03T10:00:00Z")),
      backupName(new Date("2025-10-01T10:00:00Z")),
    ]);
  });
});

describe("the archive", () => {
  it("is read by the system's tar, every member whole", async () => {
    const dir = await scratch();
    // An ordinary member, one whose size is a multiple of the block, and one that is empty.
    const members: [string, Buffer][] = [
      ["manifest.json", Buffer.from("{}\n")],
      ["authored/a.csv", Buffer.from("a,b\n1,2\n")],
      ["block.bin", Buffer.alloc(512, 7)],
      ["authored/empty.csv", Buffer.alloc(0)],
    ];
    const entries = [];
    for (const [i, [name, content]] of members.entries()) {
      await writeFile(join(dir, `m${i}`), content);
      entries.push({ name, path: join(dir, `m${i}`) });
    }
    const archive = join(dir, "x.tar.gz");
    await writeArchive(entries, archive);
    expect(execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim().split("\n")).toEqual(members.map(([n]) => n));
    await mkdir(join(dir, "out"));
    execFileSync("tar", ["-xzf", archive, "-C", join(dir, "out")]);
    for (const [name, content] of members) expect(await readFile(join(dir, "out", name))).toEqual(content);
  });
});

describe("the upload", () => {
  const uploaded: DriveFile = { id: "new", name: "b.tar.gz", size: 10, md5Checksum: "abc", createdTime: "" };

  it("must hold the bytes that were sent", () => {
    expect(() => confirmUpload(uploaded, { bytes: 10, md5: "abc" })).not.toThrow();
    expect(() => confirmUpload(uploaded, { bytes: 10, md5: "abd" })).toThrow(/MD5/);
    expect(() => confirmUpload(uploaded, { bytes: 11, md5: "abc" })).toThrow(/10 bytes/);
  });

  it("is listed again, after growing waits, until the folder holds it", async () => {
    const other = { ...uploaded, id: "old" };
    const sleeps: number[] = [];
    const sleep = async (ms: number) => void sleeps.push(ms);
    let calls = 0;
    const list = async () => (++calls < 3 ? [other] : [other, uploaded]);
    expect(await listUntilFound(list, uploaded, { sleep })).toEqual([other, uploaded]);
    expect(sleeps).toEqual([2000, 5000]);
  });

  it("gives up after the last listing and says how many there were and over how long", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const list = async () => (calls++, []);
    await expect(listUntilFound(list, uploaded, { sleep: async (ms) => void sleeps.push(ms) })).rejects.toThrow(
      /did not list it after 5 listings over 37 s/,
    );
    expect(calls).toBe(5);
    expect(sleeps).toEqual([2000, 5000, 10000, 20000]);
  });

  it("stops waiting at once when the run is aborted", async () => {
    const controller = new AbortController();
    const pending = listUntilFound(async () => [], uploaded, { sleep: abortableSleep, signal: controller.signal });
    controller.abort(new Error("stopped"));
    await expect(pending).rejects.toThrow("stopped");
    await expect(abortableSleep(60_000, controller.signal)).rejects.toThrow("stopped");
  });
});

/**
 * Drive as far as the backup uses it: the token endpoint, a resumable upload,
 * the folder listing and the bin. Files it holds are whatever it was sent, so
 * the MD5 it reports is computed, not assumed.
 */
function fakeDrive(folderId: string, existing: string[], opts: { corrupt?: boolean; unlistedFor?: number } = {}) {
  const files = existing.map((name, i) => ({
    id: `old${i}`,
    name,
    size: 1,
    md5Checksum: "x",
    createdTime: backupTakenAt(name)!.toISOString(),
    trashed: false,
    parent: folderId,
    bytes: Buffer.alloc(0),
  }));
  let uploading: { name: string; parent: string } | null = null;
  // The listings so far that leave the new file out, as Drive's search index does for a while.
  let unlisted = opts.unlistedFor ?? 0;
  let listings = 0;
  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    if (url.host === "oauth2.googleapis.com") return Response.json({ access_token: "token" });
    if (url.searchParams.get("uploadType") === "resumable") {
      const meta = JSON.parse(String(init.body)) as { name: string; parents: string[] };
      uploading = { name: meta.name, parent: meta.parents[0]! };
      return new Response(null, { status: 200, headers: { Location: "https://upload.example/session" } });
    }
    if (url.host === "upload.example" && method === "PUT") {
      const bytes = Buffer.from(await new Response(init.body as ReadableStream).arrayBuffer());
      const stored = opts.corrupt ? bytes.subarray(1) : bytes;
      const file = {
        id: "new",
        name: uploading!.name,
        size: stored.length,
        md5Checksum: createHash("md5").update(stored).digest("hex"),
        createdTime: new Date().toISOString(),
        trashed: false,
        parent: uploading!.parent,
        bytes: stored,
      };
      files.push(file);
      return Response.json({ id: file.id, name: file.name, md5Checksum: file.md5Checksum, createdTime: file.createdTime, size: String(file.size) });
    }
    if (method === "PATCH") {
      const id = url.pathname.split("/").pop()!;
      files.find((f) => f.id === id)!.trashed = true;
      return Response.json({});
    }
    if (method === "GET" && url.pathname === "/drive/v3/files") {
      listings++;
      const hide = unlisted > 0 && files.some((f) => f.id === "new");
      if (hide) unlisted--;
      const listed = files
        .filter((f) => !f.trashed && f.parent === folderId && !(hide && f.id === "new"))
        .sort((a, b) => b.createdTime.localeCompare(a.createdTime))
        .map((f) => ({ id: f.id, name: f.name, md5Checksum: f.md5Checksum, createdTime: f.createdTime, size: String(f.size) }));
      return Response.json({ files: listed });
    }
    return new Response("not faked", { status: 500 });
  };
  return { files, fetchImpl, listingCount: () => listings };
}

function testServiceAccount(): ServiceAccountKey {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    client_email: "backup@test.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    token_uri: "https://oauth2.googleapis.com/token",
  };
}

describe("a night's backup", () => {
  afterEach(() => vi.unstubAllGlobals());

  const run = async (
    drive: ReturnType<typeof fakeDrive>,
    now: Date,
    before?: (dir: string) => Promise<void>,
    queryCopy?: (dir: string) => string,
    authored?: (dir: string) => string[],
  ) => {
    vi.stubGlobal("fetch", drive.fetchImpl);
    const sleeps: number[] = [];
    const { conn, dir, catalog } = await storeWithData();
    await writeFile(join(dir, "person-change.csv"), "when,person_ref\n");
    await before?.(dir);
    const result = await backUp(conn, {
      workDir: join(dir, "work"),
      catalog,
      authored: authored?.(dir) ?? [join(dir, "person-change.csv"), join(dir, "corrections.csv")],
      release: "deployment-test",
      queryCopy: queryCopy?.(dir),
      drive: { key: testServiceAccount(), folderId: "folder" },
      step: (_label, fn) => fn(),
      now: () => now,
      sleep: async (ms) => void sleeps.push(ms),
    });
    return { result, dir, sleeps };
  };

  it("uploads one archive that restores, and moves what the retention rule lets go to the bin", async () => {
    const now = new Date("2026-10-12T10:00:00Z");
    const drive = fakeDrive("folder", [
      backupName(new Date("2026-10-11T10:00:00Z")),
      backupName(new Date("2026-09-20T10:00:00Z")),
      backupName(new Date("2026-09-01T10:00:00Z")),
    ]);
    // What a run the process did not survive leaves behind.
    const { result, dir } = await run(drive, now, async (d) => {
      await mkdir(join(d, "work", "run-killed"), { recursive: true });
      await writeFile(join(d, "work", "run-killed", "beeline.duckdb"), "half a copy");
    });

    expect(result.name).toBe("beeline-backup-20261012T100000Z.tar.gz");
    expect(result.staleRemoved).toBe(1);
    expect(result.absent).toEqual(["corrections.csv"]);
    expect(result.trashed).toEqual([backupName(new Date("2026-09-20T10:00:00Z"))]);
    expect(result.kept).toBe(3);

    // What Drive holds is a backup `pnpm backup:check` accepts, its store opened.
    const archive = join(dir, "downloaded.tar.gz");
    await writeFile(archive, drive.files.find((f) => f.id === "new")!.bytes);
    const checked = await checkBackup(archive, { dir: join(dir, "restored"), privateKey: null });
    expect(checked.storesOpened).toEqual(["beeline.duckdb"]);
    expect(checked.manifest.format).toBe(2);
    expect(Object.keys(checked.manifest.stores)).toEqual(["beeline.duckdb"]);
    expect(checked.manifest.release).toBe("deployment-test");
    expect(checked.manifest.absent).toEqual(["corrections.csv"]);
    expect(checked.manifest.duckdb).toMatch(/^v\d/);
    expect(await readFile(join(dir, "restored", "authored", "person-change.csv"), "utf8")).toBe("when,person_ref\n");
    // And the work directory is left empty.
    expect(await readdir(join(dir, "work"))).toEqual([]);
  });

  it("carries the sample snapshot file wherever it exists, live or imported, so a backup made while an import is refused holds it (beeline-j5bd)", async () => {
    for (const [name, other] of [["sample-state.csv", "sample-state.csv.imported"], ["sample-state.csv.imported", "sample-state.csv"]] as const) {
      const drive = fakeDrive("folder", []);
      const { result, dir } = await run(
        drive,
        new Date("2026-10-12T10:00:00Z"),
        async (d) => {
          await writeFile(join(d, name), "store,1,2\n");
        },
        undefined,
        (d) => authoredFiles({ personChangesPath: join(d, "person-change.csv"), sampleChangesPath: join(d, "sample-change.csv"), sampleStatePath: join(d, "sample-state.csv"), correctionsPath: join(d, "corrections.csv"), personOverlayPath: join(d, "po.csv"), sampleOverlayPath: join(d, "so.csv"), programContactsPath: join(d, "pc.csv") }),
      );
      const archive = join(dir, "downloaded.tar.gz");
      await writeFile(archive, drive.files.find((f) => f.id === "new")!.bytes);
      const checked = await checkBackup(archive, { dir: join(dir, "restored"), privateKey: null });
      expect(Object.keys(checked.manifest.files)).toContain(`authored/${name}`);
      expect(Object.keys(checked.manifest.files)).not.toContain(`authored/${other}`);
      expect(result.absent).toContain(other);
    }
  });

  it("leaves one plain copy of the store in a read-only folder, replacing the last night's whole", async () => {
    const drive = fakeDrive("folder", []);
    const target = (dir: string) => join(dir, "query-copy", "query-copy.duckdb");
    const { dir } = await run(
      drive,
      new Date("2026-10-12T10:00:00Z"),
      async (d) => {
        // Last night's copy, and the debris an older run could leave beside it.
        await mkdir(join(d, "query-copy"));
        await writeFile(target(d), "last night");
        await writeFile(`${target(d)}.wal`, "stale");
        await writeFile(`${target(d)}.partial`, "half");
      },
      target,
    );
    // An ordinary file the query module can open as it is, without a key.
    const copy = await (await DuckDBInstance.create(target(dir), { access_mode: "READ_ONLY" })).connect();
    expect(await rows(copy, "SELECT count(*) FROM animal")).toEqual([[3n]]);
    expect(await readdir(join(dir, "query-copy"))).toEqual(["query-copy.duckdb"]);
    // The work directory's own copy is still removed.
    expect(await readdir(join(dir, "work"))).toEqual([]);
  });

  it("leaves no query copy when none is asked for", async () => {
    const { dir } = await run(fakeDrive("folder", []), new Date("2026-10-12T10:00:00Z"));
    expect(await readdir(dir)).not.toContain("query-copy");
  });

  it("uploads the archive and then fails the run, naming the step, when the query copy cannot be kept", async () => {
    const drive = fakeDrive("folder", [backupName(new Date("2026-09-01T10:00:00Z")), backupName(new Date("2026-09-20T10:00:00Z"))]);
    const failing = run(
      drive,
      new Date("2026-10-12T10:00:00Z"),
      async (d) => writeFile(join(d, "blocked"), "a file, so nothing can be made inside it"),
      (d) => join(d, "blocked", "query-copy", "query-copy.duckdb"),
    );
    await expect(failing).rejects.toThrow(/keep a copy for queries/);
    await expect(failing).rejects.toThrow(/was uploaded/);
    // The backup, the purpose of the job, was taken and the retention rule ran.
    expect(drive.files.some((f) => f.id === "new" && f.name === "beeline-backup-20261012T100000Z.tar.gz")).toBe(true);
    expect(drive.files.find((f) => f.name === backupName(new Date("2026-09-20T10:00:00Z")))!.trashed).toBe(true);
  });

  it("refuses to replace the live store with its query copy, and still takes the backup", async () => {
    const drive = fakeDrive("folder", []);
    // The store in these tests is in memory, so the protected files are the authored ones.
    const failing = run(
      drive,
      new Date("2026-10-12T10:00:00Z"),
      undefined,
      (d) => join(d, "person-change.csv"),
    );
    await expect(failing).rejects.toThrow(/refusing to replace/);
    expect(drive.files.some((f) => f.id === "new")).toBe(true);
  });

  it("is refused by backup:check once its manifest or its files have been tampered with", async () => {
    const drive = fakeDrive("folder", []);
    const { dir } = await run(drive, new Date("2026-10-12T10:00:00Z"));
    const original = join(dir, "downloaded.tar.gz");
    await writeFile(original, drive.files.find((f) => f.id === "new")!.bytes);
    const unpacked = join(dir, "unpacked");
    await mkdir(unpacked);
    execFileSync("tar", ["-xzf", original, "-C", unpacked]);
    const manifest = JSON.parse(await readFile(join(unpacked, "manifest.json"), "utf8")) as BackupManifest;
    const members = ["manifest.json", ...Object.keys(manifest.files)];
    let n = 0;
    // Repack the night's files under an edited manifest, and check the result.
    const tampered = async (edit: (m: BackupManifest) => void, extra: string[] = []) => {
      const m = structuredClone(manifest);
      edit(m);
      await writeFile(join(unpacked, "manifest.json"), JSON.stringify(m));
      const out = join(dir, `tampered-${++n}.tar.gz`);
      await writeArchive([...members, ...extra].map((name) => ({ name, path: join(unpacked, name) })), out);
      return checkBackup(out, { dir: join(dir, `check-${n}`), privateKey: null });
    };

    // Repacked unchanged, it passes: what fails below fails for its edit.
    await expect(tampered(() => undefined)).resolves.toMatchObject({ storesOpened: ["beeline.duckdb"] });
    await expect(tampered((m) => (m.files["authored/person-change.csv"]!.sha256 = "0".repeat(64)))).rejects.toThrow(
      /person-change\.csv does not match/,
    );
    await expect(tampered((m) => (m.files["../person-change.csv"] = m.files["authored/person-change.csv"]!))).rejects.toThrow(
      /not a path inside the archive/,
    );
    await expect(tampered((m) => delete m.files["beeline.duckdb"])).rejects.toThrow(/gives no hash for beeline\.duckdb/);
    await expect(
      tampered((m) => {
        m.stores = {};
        m.files = {};
      }),
    ).rejects.toThrow(/describes no beeline\.duckdb/);
    await writeFile(join(unpacked, "stray.txt"), "not in the manifest");
    await expect(tampered(() => undefined, ["stray.txt"])).rejects.toThrow(/holds stray\.txt, which the manifest does not hash/);
  });

  it("an archive from before the private store was retired still checks, that store opened only with its key", async () => {
    // Retention keeps a year of monthly copies, so for a year some archives
    // hold private.duckdb beside the main store (beeline-4tdh). Built here as
    // the job used to build one: an encrypted second store, both hashed.
    const { conn, dir, catalog } = await storeWithData();
    const work = join(dir, "old");
    await mkdir(work);
    const main = await snapshotCatalog(conn, catalog, join(work, "beeline.duckdb"), null);
    const priv = await snapshotCatalog(conn, catalog, join(work, "private.duckdb"), KEY);
    const sha = async (f: string) => createHash("sha256").update(await readFile(join(work, f))).digest("hex");
    const size = async (f: string) => (await readFile(join(work, f))).length;
    const manifest: BackupManifest = {
      format: 1,
      // The night of the deploy, after midnight UTC: the format, not the
      // date, is what says an archive held the private store.
      takenAt: "2026-11-05T11:00:13.000Z",
      release: "before-4tdh",
      duckdb: "v1.5.5",
      stores: { "beeline.duckdb": { encrypted: false, ...main }, "private.duckdb": { encrypted: true, ...priv } },
      files: {
        "beeline.duckdb": { sha256: await sha("beeline.duckdb"), bytes: await size("beeline.duckdb") },
        "private.duckdb": { sha256: await sha("private.duckdb"), bytes: await size("private.duckdb") },
      },
      absent: [],
    };
    await writeFile(join(work, "manifest.json"), JSON.stringify(manifest));
    const archive = join(dir, "old.tar.gz");
    await writeArchive(["manifest.json", "beeline.duckdb", "private.duckdb"].map((name) => ({ name, path: join(work, name) })), archive);

    const withKey = await checkBackup(archive, { dir: join(dir, "with-key"), privateKey: KEY });
    expect(withKey.storesOpened).toEqual(["beeline.duckdb", "private.duckdb"]);
    const without = await checkBackup(archive, { dir: join(dir, "without"), privateKey: null });
    expect(without.storesOpened).toEqual(["beeline.duckdb"]);

    // And one that has lost its private store, from the manifest and the
    // archive both, is refused rather than passed for checking less.
    const { "private.duckdb": _store, ...stores } = manifest.stores;
    const { "private.duckdb": _file, ...files } = manifest.files;
    await writeFile(join(work, "manifest.json"), JSON.stringify({ ...manifest, stores, files }));
    const stripped = join(dir, "stripped.tar.gz");
    await writeArchive(["manifest.json", "beeline.duckdb"].map((name) => ({ name, path: join(work, name) })), stripped);
    await expect(checkBackup(stripped, { dir: join(dir, "stripped"), privateKey: KEY })).rejects.toThrow(/describes no private\.duckdb/);
  });

  it("fails, naming the step, when the file Drive holds is not the file that was sent, and bins that file", async () => {
    const old = backupName(new Date("2026-08-15T10:00:00Z"));
    const drive = fakeDrive("folder", [old], { corrupt: true });
    await expect(run(drive, new Date("2026-10-12T10:00:00Z"))).rejects.toThrow(/^confirm the upload: .*the archive sent was/);
    // The bad upload must not stay under a backup's name, where it could be
    // the month's copy kept for a year; and retention, which never ran, has
    // binned nothing else.
    expect(drive.files.filter((f) => f.trashed).map((f) => f.id)).toEqual(["new"]);
    // A wrong checksum is final: the folder was not listed again.
    expect(drive.listingCount()).toBe(0);
  });

  it("lists the folder again when Drive's index is behind, then goes on as usual", async () => {
    const drive = fakeDrive("folder", [backupName(new Date("2026-09-20T10:00:00Z")), backupName(new Date("2026-09-01T10:00:00Z"))], { unlistedFor: 2 });
    const { result, sleeps } = await run(drive, new Date("2026-10-12T10:00:00Z"));
    expect(sleeps).toEqual([2000, 5000]);
    expect(drive.listingCount()).toBe(3);
    expect(result.trashed).toEqual([backupName(new Date("2026-09-20T10:00:00Z"))]);
    expect(drive.files.filter((f) => f.trashed).map((f) => f.id)).not.toContain("new");
  });

  it("fails, and bins the upload, when the folder never lists it", async () => {
    const drive = fakeDrive("folder", [backupName(new Date("2026-08-15T10:00:00Z"))], { unlistedFor: 99 });
    await expect(run(drive, new Date("2026-10-12T10:00:00Z"))).rejects.toThrow(/^confirm the upload: .*did not list it after 5 listings over 37 s/);
    expect(drive.listingCount()).toBe(5);
    expect(drive.files.filter((f) => f.trashed).map((f) => f.id)).toEqual(["new"]);
  });
});

describe("the authored files of a backup", () => {
  const base = { personChangesPath: "/v/person-change.csv", sampleChangesPath: "/v/sample-change.csv", sampleStatePath: "/v/sample-state.csv", correctionsPath: "/v/c.csv", personOverlayPath: "/v/po.csv", sampleOverlayPath: "/v/so.csv", programContactsPath: "/v/pc.csv" };

  it("lists the frozen log, the journal and the snapshot file as it was renamed", () => {
    const files = authoredFiles({ ...base, sampleJournalPath: "/v/sample-journal.csv" });
    expect(files).toEqual(expect.arrayContaining(["/v/sample-change.csv", "/v/sample-journal.csv", "/v/sample-state.csv", "/v/sample-state.csv.imported"]));
  });

  it("refuses two files that would be one member of the archive, the renamed snapshot file included", () => {
    expect(() => authoredFiles({ ...base, sampleJournalPath: "/other/sample-change.csv" })).toThrow(/authored\/sample-change\.csv/);
    expect(() => authoredFiles({ ...base, sampleJournalPath: "/other/sample-state.csv.imported" })).toThrow(/sample-state\.csv\.imported/);
  });
});

describe("the job", () => {
  const ctx = { conn: {} as JobContext["conn"], step: (_: string, fn: () => Promise<unknown>) => fn() } as unknown as JobContext;
  const job = (
    environment: "development" | "sandbox" | "production",
    driveBackup: { key: ServiceAccountKey; folderId: string } | null = null,
  ) =>
    buildJobs({
      syncProjects: [],
      sweepDays: 365,
      personChangesPath: "unused.csv",
      sampleChangesPath: "unused.csv",
      sampleStatePath: "unused.csv",
      environment,
      driveBackup,
    }).find((j) => j.name === "store-backup")!;

  it("fails in production when it has nowhere to go, rather than succeeding at nothing", async () => {
    await expect(job("production").run(ctx)).rejects.toThrow(/nothing was backed up/);
  });

  it("stands down in the sandbox and in development when it has nowhere to go", async () => {
    // From cutover the sandbox is not the record, and it gives its backup
    // folder to production (beeline-83b8.8).
    await expect(job("sandbox").run(ctx)).resolves.toMatch(/nothing backed up/);
    await expect(job("development").run(ctx)).resolves.toMatch(/nothing backed up/);
  });

  it("runs ahead of the Sunday sweep, so a long sweep cannot push it past the night window", () => {
    const names = buildJobs({
      syncProjects: [],
      sweepDays: 365,
      personChangesPath: "unused.csv",
      sampleChangesPath: "unused.csv",
      sampleStatePath: "unused.csv",
    }).map((j) => j.name);
    expect(names.indexOf("store-backup")).toBeLessThan(names.indexOf("weekly-sweep"));
  });

  it("is configured from a key and a folder, set together", () => {
    const base = { BEELINE_ENV: "development" };
    const key = JSON.stringify({ type: "service_account", ...testServiceAccount() });
    expect(configFromEnv({ ...base, BEELINE_DRIVE_KEY: key, BEELINE_BACKUP_FOLDER: "f" }).driveBackup?.folderId).toBe("f");
    expect(configFromEnv(base).driveBackup).toBeNull();
    expect(() => configFromEnv({ ...base, BEELINE_DRIVE_KEY: key })).toThrow(/set together/);
    expect(() => configFromEnv({ ...base, BEELINE_BACKUP_FOLDER: "f" })).toThrow(/set together/);
    expect(() => configFromEnv({ ...base, BEELINE_DRIVE_KEY: "{}", BEELINE_BACKUP_FOLDER: "f" })).toThrow(/not a service account key/);
  });
});
