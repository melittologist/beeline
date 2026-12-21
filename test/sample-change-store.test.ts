import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryDb, currentSeasonDate, insertCleanSample, rows, writeFrozenLog, writeOldSnapshot } from "./helpers.js";
import { duckdbReader, kyselyReader, type StateReader } from "../src/person-change.js";
import { createKysely } from "../src/db.js";
import { parseCsv } from "../src/corrections.js";
import {
  bootSampleHistory,
  bootStopReason,
  parseSampleChanges,
  readNewPart,
  readSampleHistory,
  readSampleLog,
  readStoreOrigin,
  recordSampleChanges,
  sampleLogFor,
  sampleHistory,
  syncJournal,
  SAMPLE_STATE_SQL,
  type SampleChange,
  STATE_COLUMNS,
  type SampleLogPaths,
} from "../src/sample-change.js";

// The sample change log's entries as rows of `sample_change` (ADR 0009, beeline-j5bd): written in the transaction of
// the `sample_state` rows, the old file frozen and read beside them, and a journal file that follows the store.

let conn: DuckDBConnection;
let instance: DuckDBInstance;
let dir: string;
/** The old snapshot file and the frozen log the release before this one left. The import reads them; nothing writes them. */
let file: { log: string; state: string };
/** A pass over the store: the table, the frozen file, the journal. */
let table: SampleLogPaths;
const AT = "2026-12-07T10:00:00.000Z";
const header = "at,collector,sample_number,date_start,field,old_value,new_value,author,source,reason,store,sample_id";

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
  await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
  dir = await mkdtemp(join(tmpdir(), "sample-change-store-"));
  file = { log: join(dir, "file-change.csv"), state: join(dir, "file-state.csv") };
  table = { log: join(dir, "table-change.csv"), journal: join(dir, "table-journal.csv"), state: join(dir, "table-state.csv") };
});

const read = (): StateReader => duckdbReader(conn);
const sample = (n: string, more: Record<string, string> = {}) => insertCleanSample(conn, { sample_number: `'${n}'`, ...more }, null);
const stateRows = async () => (await rows(conn, "SELECT count(*) FROM sample_state"))[0]![0] as bigint;
const changeRows = async () => (await rows(conn, "SELECT count(*) FROM sample_change"))[0]![0] as bigint;
const exists = (path: string) => stat(path).then(() => true, () => false);
const setLocality = (id: number, v: string) => conn.run(`UPDATE sample SET locality = '${v}' WHERE entity_id = ${id}`);
const deleteSample = async (id: number) => {
  for (const [t] of (await rows(conn, "SELECT table_name FROM information_schema.columns WHERE column_name = 'sample_id' AND table_name NOT IN ('sample_state', 'sample_change') AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE')")) as [string][]) {
    await conn.run(`DELETE FROM ${t} WHERE sample_id = ${id}`);
  }
  await conn.run(`DELETE FROM sample WHERE entity_id = ${id}`);
};

/**
 * What the release before this one left behind, made from this store as it stands: a snapshot file and a log file
 * (nothing in `src/` writes either any more, so the import has to be given them). It runs a pass on the table to find
 * the rows, writes them out in the old form, and leaves the table as it is; `clearTable` then makes it empty, as it was
 * when the file was the only record.
 */
const oldRelease = async (at: string, from: DuckDBConnection = conn, to: { log: string; state: string } = file) => {
  const scratch = { log: join(dir, `scratch-${from === conn ? "a" : "b"}-change.csv`), journal: join(dir, `scratch-${from === conn ? "a" : "b"}-journal.csv`), state: join(dir, `scratch-${from === conn ? "a" : "b"}-state.csv`) };
  await recordSampleChanges(duckdbReader(from), scratch, { source: "reconcile", at });
  const origin = await readStoreOrigin(duckdbReader(from));
  const states = (await rows(from, `SELECT CAST(sample_id AS VARCHAR), ${STATE_COLUMNS.join(", ")} FROM sample_state`)).map((r) => {
    const fields = Object.fromEntries(STATE_COLUMNS.map((c, i) => [c, String(r[i + 1] ?? "")])) as Record<string, string>;
    return { id: String(r[0]), collector: fields.collector!, sample_number: fields.sample_number!, date_start: fields.date_start!, fields } as never;
  });
  await writeOldSnapshot(to.state, states, origin);
  const entries: SampleChange[] = [];
  for (const list of (await readNewPart(duckdbReader(from))).byId.values()) entries.push(...list);
  await writeFrozenLog(to.log, entries.sort((x, y) => x.change_id! - y.change_id! || x.seq! - y.seq!));
};
const clearTable = async () => {
  await conn.run("DELETE FROM sample_state");
  await conn.run("DELETE FROM sample_change");
};
/** The first boot over an old file: the table is empty, as it was before this release. */
const bootOld = async (reader: StateReader, p: SampleLogPaths, opts: Parameters<typeof bootSampleHistory>[2]) => {
  await clearTable();
  return bootSampleHistory(reader, p, opts);
};

/** The table's entries in the shape of the file's, in the order written. */
const stored = async () =>
  [...(await readNewPart(read())).byId.values()]
    .flat()
    .sort((a, b) => a.change_id! - b.change_id! || a.seq! - b.seq!)
    .map(({ change_id: _c, seq: _s, author_person_id: _p, job_run_id: _j, store: _st, ...entry }) => entry);
const withoutStore = ({ store: _s, ...entry }: SampleChange) => entry;

/** A reader that remembers every statement it ran. */
const spy = () => {
  const ran: string[] = [];
  const reader: StateReader = async (sql) => {
    ran.push(sql);
    return read()(sql);
  };
  return { ran, reader };
};
const touches = (table: string) => (sql: string) => new RegExp(`(^|;\\n|\\n)\\s*(MERGE INTO|INSERT INTO|UPDATE|DELETE FROM)\\s+${table}\\b`).test(sql);

const journalRecords = async (path: string) => parseCsv(await readFile(path, "utf8")).slice(1);

describe("the table's passes", () => {
  /**
   * The import has to match samples to the file's rows the way a pass over the table matches them to its own. So the
   * same changes are made in two stores: one records in the table throughout, the other records its first half in the
   * old file's form, imports that, and records its second half in the table. The entries must come out the same.
   */
  it("give the same entries to a store that took over from the old file as to one that always used the table", async () => {
    const make = async () => {
      const made = await createMemoryDb();
      await made.conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
      await made.conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
      return made.conn;
    };
    const script = async (c: DuckDBConnection, pass: (where: string | undefined, source: "reconcile" | "app", extra?: { created?: boolean; author?: string }) => Promise<unknown>, handover: () => Promise<void>) => {
      const mk = (n: string) => insertCleanSample(c, { sample_number: `'${n}'` }, null);
      const locality = (id: number, v: string) => c.run(`UPDATE sample SET locality = '${v}' WHERE entity_id = ${id}`);
      const a = await mk("1");
      const b = await mk("2");
      await pass(undefined, "reconcile");
      await locality(a, "Alsea");
      await pass(`s.entity_id = ${a}`, "app", { author: "ada" });
      await c.run(`UPDATE sample SET sample_number = '9' WHERE entity_id = ${b}`);
      await pass(undefined, "reconcile");
      await handover();
      const d0 = await mk("3");
      await pass(`s.entity_id = ${d0}`, "app", { author: "ada", created: true });
      // Two samples on one reference, then one of them leaves it.
      const d = await mk("3");
      await pass(undefined, "reconcile");
      await c.run(`UPDATE sample SET sample_number = '4', specimen_count = 7 WHERE entity_id = ${d}`);
      await pass(`s.entity_id = ${d}`, "app", { author: "ada" });
      await locality(d0, "Adair");
      await pass(undefined, "reconcile");
      await pass(undefined, "reconcile");
    };
    const shape = (e: SampleChange) => [e.at, e.collector, e.sample_number, e.date_start, e.field, e.old_value, e.new_value, e.author, e.source, e.reason, e.sample_id];
    const entriesOf = async (c: DuckDBConnection) => {
      const out: SampleChange[] = [];
      for (const list of (await readNewPart(duckdbReader(c))).byId.values()) out.push(...list);
      return out.sort((x, y) => x.change_id! - y.change_id! || x.seq! - y.seq!);
    };

    const always = await make();
    const alwaysPaths = { log: join(dir, "always-change.csv"), journal: join(dir, "always-journal.csv"), state: join(dir, "always-state.csv") };
    await script(always, (where, source, extra = {}) => recordSampleChanges(duckdbReader(always), alwaysPaths, { source, at: AT, where, ...extra }), async () => {});

    const took = await make();
    const tookPaths = { log: file.log, journal: join(dir, "took-journal.csv"), state: file.state };
    const scratch = { log: join(dir, "took-scratch-change.csv"), journal: join(dir, "took-scratch-journal.csv"), state: join(dir, "took-scratch-state.csv") };
    await script(
      took,
      (where, source, extra = {}) => recordSampleChanges(duckdbReader(took), scratch, { source, at: AT, where, ...extra }),
      async () => {
        // What the first half left as files, and then the first boot of this release over them.
        await oldRelease(AT, took, file);
        await took.run("DELETE FROM sample_state");
        await took.run("DELETE FROM sample_change");
        const imported = await bootSampleHistory(duckdbReader(took), tookPaths, { source: "reconcile", at: AT });
        expect(imported.imported).toMatchObject({ imported: true, appended: 0, dropped: 0 });
      },
    );
    const old = parseSampleChanges(await readFile(file.log, "utf8")).changes;
    expect(old.length).toBeGreaterThanOrEqual(2);
    const was = (await entriesOf(always)).map(shape);
    expect(was.length).toBeGreaterThan(20);
    expect([...old.map(shape), ...(await entriesOf(took)).map(shape)]).toEqual(was);
    expect(Number((await rows(always, "SELECT count(*) FROM sample_state"))[0]![0])).toBe(4);
    expect(Number((await rows(took, "SELECT count(*) FROM sample_state"))[0]![0])).toBe(4);
    // The journal of the store that always used the table has one record for each of its rows, and nothing else.
    const records = await journalRecords(alwaysPaths.journal);
    expect(records).toHaveLength(Number((await rows(always, "SELECT count(*) FROM sample_change"))[0]![0]));
    expect(records.map((r) => r[8])).toEqual((await rows(always, "SELECT field FROM sample_change ORDER BY change_id, seq")).map((r) => r[0]));
    // And no pass ever wrote the old file.
    expect(await exists(alwaysPaths.log)).toBe(false);
  });

  it("round-trips an instant, an empty reason and a person, with the ids as integers", async () => {
    const a = await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea, with a \"quote\"\nand a line");
    await recordSampleChanges(read(), table, { source: "app", at: "2026-12-07T10:00:00.5Z", author: "ada", authorPersonId: 42, reason: "", where: `s.entity_id = ${a}` });
    await setLocality(a, "Adair");
    await recordSampleChanges(read(), table, { source: "app", at: "2026-12-07T10:00:01.123Z", author: "ada", reason: "a note, with a comma", jobRunId: 7, where: `s.entity_id = ${a}` });
    const log: SampleChange[] = [];
    for (const list of (await readNewPart(read())).byId.values()) log.push(...list);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ at: "2026-12-07T10:00:00.500Z", field: "locality", old_value: "Corvallis", new_value: "Alsea, with a \"quote\"\nand a line", author: "ada", reason: "", sample_id: String(a), author_person_id: 42, job_run_id: null });
    expect(log[1]).toMatchObject({ at: "2026-12-07T10:00:01.123Z", old_value: "Alsea, with a \"quote\"\nand a line", new_value: "Adair", reason: "a note, with a comma", author_person_id: null, job_run_id: 7 });
    // The empty cells are null in the store, and the journal says them empty.
    expect(await rows(conn, "SELECT author_person_id IS NULL, reason IS NULL FROM sample_change WHERE new_value = 'Adair'")).toEqual([[true, false]]);
    const records = await journalRecords(table.journal!);
    expect(records[0]![3]).toBe("2026-12-07T10:00:00.500Z");
    expect(records[0]![9]).toBe("Corvallis");
    expect(records[0]![10]).toBe("Alsea, with a \"quote\"\nand a line");
    expect(records[0]![12]).toBe("42");
    expect(records[1]![15]).toBe("7");
  });
});

describe("a pass writes its entries and its snapshot rows in one transaction", () => {
  it("a narrowed pass touches one snapshot row and one entry, in one statement string", async () => {
    const a = await sample("1");
    await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    const { ran, reader } = spy();
    const result = await recordSampleChanges(reader, table, { source: "app", author: "ada", where: `s.entity_id = ${a}`, at: AT });
    expect(result.appended).toBe(1);
    for (const sql of ran.filter((s) => /FROM sample_state\b/.test(s))) expect(sql).toMatch(/WHERE sample_id IN \(\d+\)|LIMIT 1/);
    const writes = ran.filter((s) => touches("sample_state")(s) || touches("sample_change")(s));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/^BEGIN TRANSACTION;[\s\S]*INSERT INTO sample_change[\s\S]*ON CONFLICT \(sample_id\) DO UPDATE[\s\S]*COMMIT$/);
    expect((await rows(conn, `SELECT locality FROM sample_state WHERE sample_id = ${a}`))[0]![0]).toBe("Alsea");
    expect(await changeRows()).toBe(1n);
  });

  it("a full pass writes only the difference, and draws no change id when there is none", async () => {
    await sample("1");
    await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const before = (await readStoreOrigin(read())).highestId;
    const { ran, reader } = spy();
    const result = await recordSampleChanges(reader, table, { source: "reconcile", at: AT });
    expect(result).toMatchObject({ appended: 0, baselined: false });
    expect(ran.filter((s) => touches("sample_state")(s) || touches("sample_change")(s))).toEqual([]);
    expect((await readStoreOrigin(read())).highestId).toBe(before);
    expect(await changeRows()).toBe(0n);
  });

  it("a full pass that finds changes draws one change id for the whole pass, and gives every entry the same instant", async () => {
    const ids = [await sample("1"), await sample("2"), await sample("3")];
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    for (const id of ids) await setLocality(id, `Place ${id}`);
    await recordSampleChanges(read(), table, { source: "reconcile", at: "2026-12-08T01:02:03.004Z" });
    expect(await rows(conn, "SELECT count(DISTINCT change_id), count(DISTINCT changed_at), min(seq), max(seq), count(*) FROM sample_change")).toEqual([[1n, 1n, 1, 3, 3n]]);
  });

  it("writes the row that changed with a MERGE, and deletes a sample that is gone, in the same transaction as its entries", async () => {
    const a = await sample("1");
    const b = await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    await deleteSample(b);
    const { ran, reader } = spy();
    await recordSampleChanges(reader, table, { source: "reconcile", at: AT });
    const writes = ran.filter((s) => touches("sample_state")(s) || touches("sample_change")(s));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/INSERT INTO sample_change/);
    expect(writes[0]).toMatch(/MERGE INTO sample_state/);
    expect(writes[0]).toMatch(new RegExp(`DELETE FROM sample_state WHERE sample_id IN \\(${b}\\)`));
    expect(await stateRows()).toBe(1n);
  });

  it("fills a cell the log has never stated without an entry", async () => {
    const a = await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await conn.run(`UPDATE sample_state SET waivers = NULL, atlas = NULL WHERE sample_id = ${a}`);
    const result = await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(result.appended).toBe(0);
    expect(await rows(conn, `SELECT waivers, atlas FROM sample_state WHERE sample_id = ${a}`)).toEqual([["", ""]]);
    expect(await changeRows()).toBe(0n);
  });

  it("a failure in the middle rolls the entries back with the rows: neither is written, and the next pass writes both", async () => {
    for (let i = 0; i < 1000; i++) await sample(String(i + 1));
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const ids = (await rows(conn, "SELECT entity_id FROM sample ORDER BY 1 LIMIT 900")).map((r) => r[0] as number);
    await conn.run(`UPDATE sample SET locality = 'Moved' WHERE entity_id IN (${ids.join(", ")})`);
    let merges = 0;
    const viaKysely = kyselyReader(createKysely(instance));
    const failing: StateReader = async (sql) => {
      if (!sql.startsWith("BEGIN TRANSACTION")) return viaKysely(sql);
      // The second chunk's statement names a table that is not there.
      const broken = sql.replace(/MERGE INTO sample_state/g, (m) => (++merges === 2 ? "MERGE INTO sample_state_missing" : m));
      return viaKysely(broken);
    };
    await expect(recordSampleChanges(failing, table, { source: "reconcile", at: AT })).rejects.toThrow();
    expect(merges).toBeGreaterThanOrEqual(3);
    // Neither the entries nor the rows that goes with them.
    expect(await changeRows()).toBe(0n);
    expect(await rows(conn, "SELECT count(*) FROM sample_state WHERE locality = 'Moved'")).toEqual([[0n]]);
    // The same reader, without the fault, writes both, and the table agrees with the entries.
    const result = await recordSampleChanges(viaKysely, table, { source: "reconcile", at: AT });
    expect(result.appended).toBe(900);
    expect(await changeRows()).toBe(900n);
    expect(await rows(conn, "SELECT count(*) FROM sample_state WHERE locality = 'Moved'")).toEqual([[900n]]);
  }, 120_000);

  it("a pass whose reading fails writes nothing, and the next pass finds the same changes", async () => {
    const a = await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    const failing: StateReader = async (sql) => {
      if (/FROM sample_state\b/.test(sql)) throw new Error("the disk is full");
      return read()(sql);
    };
    await expect(recordSampleChanges(failing, table, { source: "reconcile", at: AT })).rejects.toThrow(/disk is full/);
    expect(await changeRows()).toBe(0n);
    expect((await recordSampleChanges(read(), table, { source: "reconcile", at: AT })).appended).toBe(1);
  });

  it("goes through the app's own reader, which opens a connection for each call", async () => {
    const a = await sample("1");
    const viaKysely = kyselyReader(createKysely(instance));
    await recordSampleChanges(viaKysely, table, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    expect((await recordSampleChanges(viaKysely, table, { source: "app", author: "ada", where: `s.entity_id = ${a}`, at: AT })).appended).toBe(1);
    expect(await changeRows()).toBe(1n);
    expect(await journalRecords(table.journal!)).toHaveLength(1);
  });
});

describe("a pass narrowed to a sample just made", () => {
  it("enters it as arriving, with its author", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const made = await sample("2");
    const result = await recordSampleChanges(read(), table, { source: "app", author: "ada", authorPersonId: 5, where: `s.entity_id = ${made}`, created: true, at: AT });
    expect(result.appended).toBeGreaterThan(5);
    expect(await rows(conn, "SELECT DISTINCT old_value, author, author_person_id FROM sample_change WHERE field = 'collector'")).toEqual([["", "ada", 5]]);
    // The act has a row of `change` that names its author, and no entry disagrees with it.
    expect(await rows(conn, "SELECT count(*) FROM change WHERE author = 'ada' AND author_person_id = 5")).toEqual([[1n]]);
    expect(await rows(conn, "SELECT count(*) FROM change_fault")).toEqual([[0n]]);
  });

  it("puts off a sample it cannot match to the next full pass", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const b = await sample("2");
    const narrowed = await recordSampleChanges(read(), table, { source: "app", author: "ada", where: `s.entity_id = ${b}`, at: AT });
    expect(narrowed.appended).toBe(0);
    expect(await stateRows()).toBe(1n);
    const full = await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(full.appended).toBeGreaterThan(0);
    expect(await stateRows()).toBe(2n);
  });
});

describe("a cell the log has never stated", () => {
  it("is left alone for a live sample the pass has no state for", async () => {
    const a = await sample("1");
    await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await conn.run(`DELETE FROM sample_collector WHERE sample_id = ${a}`);
    await conn.run(`UPDATE sample_state SET waivers = NULL, hold = NULL WHERE sample_id = ${a}`);
    const result = await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(result.refused).toBeNull();
    expect(await rows(conn, `SELECT waivers, hold FROM sample_state WHERE sample_id = ${a}`)).toEqual([[null, null]]);
  });
});

describe("importing the snapshot file", () => {
  const believedFile = async () => {
    await sample("1");
    await sample("2");
    await oldRelease(AT);
    await clearTable();
  };
  const paths = () => ({ ...table, state: file.state, log: file.log });

  it("takes a believed file into the table, writes nothing for a store that has not moved, leaves the old log alone, and renames the file", async () => {
    await believedFile();
    const logBefore = await readFile(file.log, "utf8").catch(() => "");
    const boot = await bootOld(read(), paths(), { source: "reconcile", at: AT });
    expect(boot.imported).toMatchObject({ imported: true, rows: 2, appended: 0, dropped: 0, tableWasFilled: false });
    expect(await stateRows()).toBe(2n);
    expect(await exists(file.state)).toBe(false);
    expect(await exists(`${file.state}.imported`)).toBe(true);
    expect(boot.pass.appended).toBe(0);
    expect(await readFile(file.log, "utf8").catch(() => "")).toBe(logBefore);
    expect(await changeRows()).toBe(0n);
  });

  it("writes what changed while the file was the snapshot to sample_change, in the transaction of the rows, and not to the old log", async () => {
    await believedFile();
    const logBefore = await readFile(file.log, "utf8").catch(() => "");
    const [[id]] = (await rows(conn, "SELECT min(entity_id) FROM sample")) as [[number]];
    await setLocality(id, "Alsea");
    const { ran, reader } = spy();
    const boot = await bootOld(reader, paths(), { source: "reconcile", at: AT });
    expect(boot.imported.appended).toBe(1);
    expect(await stored()).toEqual([expect.objectContaining({ field: "locality", new_value: "Alsea", sample_id: String(id) })]);
    // The importer's pass is an act too: one row of `change`, and no entry disagrees with it.
    expect(await rows(conn, "SELECT count(*) FROM change")).toEqual([[1n]]);
    expect(await rows(conn, "SELECT count(*) FROM change_fault")).toEqual([[0n]]);
    expect((await rows(conn, `SELECT locality FROM sample_state WHERE sample_id = ${id}`))[0]![0]).toBe("Alsea");
    expect(await readFile(file.log, "utf8").catch(() => "")).toBe(logBefore);
    const writes = ran.filter((s) => touches("sample_state")(s) || touches("sample_change")(s));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/INSERT INTO sample_change[\s\S]*INSERT INTO sample_state/);
  });

  it("does not believe ids a file from another store holds, and still ends with a row for each sample", async () => {
    await believedFile();
    await conn.run("UPDATE schema_migration SET applied_at = applied_at + INTERVAL 1 DAY");
    const boot = await bootOld(read(), paths(), { source: "reconcile", at: AT });
    expect(boot.imported).toMatchObject({ imported: true, rows: 2, dropped: 0 });
    expect(boot.imported.appended).toBe(0);
    expect(await stateRows()).toBe(2n);
  });

  const foreignFile = async () => {
    const other = await createMemoryDb();
    await other.conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
    await other.conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    for (const n of ["a", "b", "c"]) await insertCleanSample(other.conn, { sample_number: `'${n}'` }, null);
    await oldRelease(AT, other.conn);
    await sample("1");
  };

  it("refuses a file that names samples this store does not hold: nothing imported, nothing renamed, no baseline", async () => {
    await foreignFile();
    const boot = await bootOld(read(), paths(), { source: "reconcile", at: AT });
    expect(boot.imported.refused).toMatch(/another store's snapshot/);
    expect(boot.pass.refused).toMatch(/another store's snapshot/);
    expect(await exists(file.state)).toBe(true);
    expect(await stateRows()).toBe(0n);
    expect((await recordSampleChanges(read(), paths(), { source: "reconcile", at: AT })).refused).toMatch(/another store's snapshot/);
    expect(await stateRows()).toBe(0n);
  });

  it("is tried again only when the file has changed", async () => {
    await foreignFile();
    expect((await recordSampleChanges(read(), paths(), { source: "reconcile", at: AT })).refused).toMatch(/another store's snapshot/);
    const { ran, reader } = spy();
    expect((await recordSampleChanges(reader, paths(), { source: "reconcile", at: AT })).refused).toMatch(/another store's snapshot/);
    expect(ran).toEqual([]);
    // Replaced by the right one: the next pass imports it.
    const good = { log: join(dir, "good-change.csv"), state: join(dir, "good-state.csv") };
    await oldRelease(AT, conn, good);
    await clearTable();
    await copyFile(good.state, file.state);
    expect((await recordSampleChanges(read(), paths(), { source: "reconcile", at: AT })).refused).toBeNull();
    expect(await stateRows()).toBe(1n);
    expect(await exists(`${file.state}.imported`)).toBe(true);
  });

  it("sets a file aside that appears beside a filled table, and imports nothing", async () => {
    await believedFile();
    await bootOld(read(), paths(), { source: "reconcile", at: AT });
    const before = await rows(conn, "SELECT * FROM sample_state ORDER BY sample_id");
    await copyFile(`${file.state}.imported`, file.state);
    const again = await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT });
    expect(again.imported).toMatchObject({ imported: false, tableWasFilled: true, appended: 0 });
    expect(await rows(conn, "SELECT * FROM sample_state ORDER BY sample_id")).toEqual(before);
    expect(await exists(file.state)).toBe(false);
    // The date in the name is the UTC day the boot ran on, which a run across midnight may not share with this test.
    expect((await readdir(dir)).some((f) => f.startsWith("file-state.csv.ignored-"))).toBe(true);
  });

  it("is also made by the first pass of a process that did not boot (a command-line run)", async () => {
    await believedFile();
    const result = await recordSampleChanges(read(), paths(), { source: "legacy_promotion", at: AT });
    expect(result).toMatchObject({ baselined: false, appended: 0 });
    expect(await stateRows()).toBe(2n);
    expect(await exists(`${file.state}.imported`)).toBe(true);
  });

  it("is all or nothing: a failure leaves no entry, no snapshot row, the file where it was, and is not tried again until the file changes", async () => {
    await sample("1");
    const id = (await rows(conn, "SELECT min(entity_id) FROM sample"))[0]![0] as number;
    await oldRelease(AT);
    await clearTable();
    await setLocality(id, "Alsea");
    const logBefore = await readFile(file.log, "utf8").catch(() => "");
    const failing: StateReader = async (sql) => {
      if (/(MERGE|INSERT) INTO sample_state\b/.test(sql)) throw new Error("the disk is full");
      return read()(sql);
    };
    const first = await recordSampleChanges(failing, paths(), { source: "reconcile", at: AT });
    expect(first.refused).toMatch(/could not be imported.*the disk is full/);
    expect(await changeRows()).toBe(0n);
    expect(await stateRows()).toBe(0n);
    expect(await exists(file.state)).toBe(true);
    expect(await readFile(file.log, "utf8").catch(() => "")).toBe(logBefore);
    // The next pass, with a reader that works, stops for the same reason and does not read the file again.
    expect((await recordSampleChanges(read(), paths(), { source: "reconcile", at: AT })).refused).toMatch(/could not be imported/);
    // A restart tries again, and the whole import goes in.
    const boot = await bootOld(read(), paths(), { source: "reconcile", at: AT });
    expect(boot.imported).toMatchObject({ imported: true, appended: 1 });
    expect(await changeRows()).toBe(1n);
  });
});

/** Whether this process can rename a file into a directory that has no write permission for it (it runs as root). */
const canRenameInto = async (dir_: string): Promise<boolean> => {
  const probe = join(dir, "probe");
  await writeFile(probe, "");
  try {
    await rename(probe, join(dir_, "probe"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(probe, { force: true });
    await rm(join(dir_, "probe"), { force: true }).catch(() => undefined);
  }
};

describe("the import's edges", () => {
  const paths = () => ({ ...table, state: file.state, log: file.log });
  const believed = async () => {
    await sample("1");
    await sample("2");
    await oldRelease(AT);
    await clearTable();
  };

  it("renames the file under a name no earlier one has, so a file already named .imported is not overwritten", async () => {
    await believed();
    await writeFile(`${file.state}.imported`, "an earlier file\n");
    const boot = await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT });
    expect(boot.imported.imported).toBe(true);
    expect(await readFile(`${file.state}.imported`, "utf8")).toBe("an earlier file\n");
    expect(await exists(`${file.state}.imported-1`)).toBe(true);
    expect(await exists(file.state)).toBe(false);
  });

  it("is not refused, and not tried again, when only the rename fails after the commit", async () => {
    await believed();
    const locked = join(dir, "locked");
    await mkdir(locked);
    const inside = { log: file.log, state: join(locked, "sample-state.csv") };
    await copyFile(file.state, inside.state);
    await chmod(locked, 0o555);
    try {
      // A process with privileges that ignore the directory's mode can rename anyway: nothing to test there.
      if (await canRenameInto(locked)) return;
      const first = await recordSampleChanges(read(), { ...table, ...inside }, { source: "reconcile", at: AT });
      expect(first.refused).toBeNull();
      expect(await stateRows()).toBe(2n);
      expect(await exists(inside.state)).toBe(true);
      // The next pass does not read the file again, or call the import a refusal.
      const { ran, reader } = spy();
      const second = await recordSampleChanges(reader, { ...table, ...inside }, { source: "reconcile", at: AT });
      expect(second.refused).toBeNull();
      expect(ran.some((q) => /sample_state_import/.test(q))).toBe(false);
    } finally {
      await chmod(locked, 0o755);
    }
  });

  it("is not refused when the name for the renamed file cannot be looked up after the commit", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await believed();
      // A name that loops back on itself: looking it up fails with something other than "not there".
      await symlink(`${file.state}.imported`, `${file.state}.imported`);
      const boot = await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT });
      expect(boot.imported).toMatchObject({ imported: true, refused: null });
      expect(bootStopReason(boot)).toBeNull();
      expect(await stateRows()).toBe(2n);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("is given distinct files for the journal, the frozen log and the snapshot file by the command-line runs too", () => {
    const env = (more: Record<string, string>) => ({ BEELINE_DB: "x.duckdb", ...more });
    expect(() => sampleLogFor("x.duckdb", env({ BEELINE_SAMPLE_JOURNAL: "data/sample-change.csv" }))).toThrow(/BEELINE_SAMPLE_CHANGES/);
    expect(() => sampleLogFor("x.duckdb", env({ BEELINE_SAMPLE_JOURNAL: "data/../data/sample-state.csv" }))).toThrow(/BEELINE_SAMPLE_STATE/);
    expect(sampleLogFor("x.duckdb", env({}))).not.toBeNull();
    expect(sampleLogFor("other.duckdb", env({ BEELINE_SAMPLE_JOURNAL: "data/sample-change.csv" }))).toBeNull();
  });

  it("refuses, rather than throws, for a file that cannot be examined (permissions), on every pass", async () => {
    await believed();
    const locked = join(dir, "locked-away");
    await mkdir(locked);
    const inside = { log: file.log, state: join(locked, "sample-state.csv") };
    await copyFile(file.state, inside.state);
    await chmod(locked, 0o000);
    try {
      if (await exists(inside.state)) return; // running with privileges that ignore the permission: nothing to test
      for (let i = 0; i < 2; i++) {
        const result = await recordSampleChanges(read(), { ...table, ...inside }, { source: "reconcile", at: AT });
        expect(result.refused).toMatch(/could not be imported/);
      }
      expect(await stateRows()).toBe(0n);
    } finally {
      await chmod(locked, 0o755);
    }
    // Once it can be read, the next pass imports it.
    expect((await recordSampleChanges(read(), { ...table, ...inside }, { source: "reconcile", at: AT })).refused).toBeNull();
    expect(await stateRows()).toBe(2n);
  });

  const someHistory = () =>
    writeFrozenLog(file.log, [
      { at: "2026-09-01T00:00:00.000Z", collector: "name:Ada Collector", sample_number: "1", date_start: currentSeasonDate(7, 14), field: "locality", old_value: "A", new_value: "B", author: "", source: "reconcile", reason: "", store: "", sample_id: "" },
    ]);
  const nothingWritten = async () => {
    expect(await stateRows()).toBe(0n);
    expect(await changeRows()).toBe(0n);
  };

  it("refuses a file with a header this code cannot read when the frozen log has entries: the boot stops, nothing is written, the file stays", async () => {
    await believed();
    await someHistory();
    await writeFile(file.state, "not,the,columns\n1,2,3\n");
    const boot = await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT });
    expect(boot.imported.refused).toMatch(/header this code cannot read/);
    expect(bootStopReason(boot)).not.toBeNull();
    await nothingWritten();
    expect(await readFile(file.state, "utf8")).toBe("not,the,columns\n1,2,3\n");
    expect((await readdir(dir)).some((f) => f.includes("unreadable"))).toBe(false);
  });

  it("takes a fresh baseline, with the file moved aside, for a store whose frozen log has no entries", async () => {
    await believed();
    await writeFile(file.state, "not,the,columns\n1,2,3\n");
    const boot = await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT });
    expect(bootStopReason(boot)).toBeNull();
    expect(await stateRows()).toBe(2n);
    expect((await readdir(dir)).some((f) => f.includes("unreadable"))).toBe(true);
  });

  it("refuses when the file is missing, the table is empty and the frozen log has entries, and takes a baseline when it has none", async () => {
    await sample("1");
    await someHistory();
    const boot = await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT });
    expect(boot.imported.refused).toMatch(/is missing/);
    expect(bootStopReason(boot)).not.toBeNull();
    await nothingWritten();
    await rm(file.log);
    expect(bootStopReason(await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT }))).toBeNull();
    expect(await stateRows()).toBe(1n);
  });

  it("refuses a file with a row that could not be read, so that the sample is not entered as arriving", async () => {
    await believed();
    await writeFile(file.state, `${await readFile(file.state, "utf8")}1,2\n`);
    const boot = await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT });
    expect(boot.imported.refused).toMatch(/1 row\(s\) that could not be read/);
    expect(bootStopReason(boot)).not.toBeNull();
    await nothingWritten();
    expect(await exists(file.state)).toBe(true);
  });

  it("says the app must not start after a refused or failed import, and not otherwise", async () => {
    await believed();
    expect(bootStopReason(await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT }))).toBeNull();
    // No file at all.
    expect(bootStopReason(await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT }))).toBeNull();
    // A file this store cannot take.
    await conn.run("DELETE FROM sample_state");
    await conn.run("DELETE FROM sample_change");
    const other = await createMemoryDb();
    await other.conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
    await other.conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
    for (const n of ["a", "b", "c"]) await insertCleanSample(other.conn, { sample_number: `'${n}'` }, null);
    await oldRelease(AT, other.conn);
    expect(bootStopReason(await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT }))).toMatch(/another store's snapshot/);
    // A failure in the transaction.
    const failing: StateReader = async (sql) => {
      if (/(MERGE|INSERT) INTO sample_state\b/.test(sql)) throw new Error("the disk is full");
      return read()(sql);
    };
    await rm(file.state, { force: true });
    await oldRelease(AT);
    await clearTable();
    expect(bootStopReason(await bootSampleHistory(failing, paths(), { source: "reconcile", at: AT }))).toMatch(/the disk is full/);
  });

  it("is given the journal path by main.ts, as every other path the app writes is", async () => {
    const main = await readFile(join(import.meta.dirname, "../src/app/main.ts"), "utf8");
    expect(main).toMatch(/createApp\(\{[\s\S]*sampleJournalPath: config\.sampleJournalPath/);
    expect(main).toMatch(/bootStopReason\(boot\)/);
    // An exception from the boot of the history stops the app as a refusal does.
    expect(main).toMatch(/catch \(err\) \{[^}]*stopSampleHistory\(err\)/);
  });
});

describe("the import's staging table", () => {
  const paths = () => ({ ...table, state: file.state, log: file.log });
  const tablesNamed = async () => (await rows(conn, "SELECT table_name FROM information_schema.tables WHERE table_name = 'sample_state_import'")).length;

  it("takes the rows in through an appender, leaves no staging table, and writes what the statement-only path writes", async () => {
    await sample("1");
    await sample("2");
    await oldRelease(AT);
    const { ran, reader } = spy();
    const viaAppender = Object.assign(reader, { append: read().append });
    const boot = await bootOld(viaAppender, paths(), { source: "reconcile", at: AT });
    expect(boot.imported).toMatchObject({ imported: true, rows: 2 });
    expect(ran.some((s) => /INSERT INTO sample_state \(.*SELECT .* FROM sample_state_import/s.test(s))).toBe(true);
    expect(await tablesNamed()).toBe(0);
    expect(await stateRows()).toBe(2n);
    // The skipped pass after the import leaves a second boot with nothing to do.
    expect(boot.pass).toMatchObject({ appended: 0, refused: null });
    expect((await bootSampleHistory(read(), paths(), { source: "reconcile", at: AT })).imported.imported).toBe(false);
  });

  it("a failure in the transaction leaves no rows, no entries and no staging table", async () => {
    await sample("1");
    const id = (await rows(conn, "SELECT min(entity_id) FROM sample"))[0]![0] as number;
    await oldRelease(AT);
    await setLocality(id, "Alsea");
    const failing = Object.assign(
      async (sql: string) => {
        if (/^\s*BEGIN TRANSACTION/.test(sql)) throw new Error("the disk is full");
        return read()(sql);
      },
      { append: read().append },
    ) as StateReader;
    const result = await bootOld(failing, paths(), { source: "reconcile", at: AT });
    expect(result.imported.refused).toMatch(/could not be imported.*the disk is full/);
    expect(await tablesNamed()).toBe(0);
    expect(await stateRows()).toBe(0n);
    expect(await changeRows()).toBe(0n);
    expect(await exists(file.state)).toBe(true);
  });
});

describe("the observation a snapshot row with no id is given to its sample by", () => {
  /** A snapshot of the version before ids: the header alone, with one row for each state given. */
  const oldFile = async (path: string, states: { number: string; observation: string; collector?: string }[]) => {
    const { STATE_COLUMNS } = await import("../src/sample-change.js");
    const line = (s: { number: string; observation: string; collector?: string }) =>
      STATE_COLUMNS.map((c) => (c === "collector" ? (s.collector ?? "name:Gone Collector") : c === "sample_number" ? s.number : c === "date_start" ? currentSeasonDate(7, 14) : c === "observation" ? s.observation : "")).join(",");
    await writeFile(path, `${STATE_COLUMNS.join(",")}\n${states.map(line).join("\n")}\n`);
  };

  /** A person whose display name another person shares and who has no iNat account: no collector reference names them. */
  const twinsWithoutReference = async (): Promise<number> => {
    await conn.run("INSERT INTO person (display_name) VALUES ('Twin Name'), ('Twin Name')");
    return Number((await rows(conn, "SELECT min(entity_id) FROM person WHERE display_name = 'Twin Name'"))[0]![0]);
  };

  it("counts every holder, the samples the pass cannot speak for included: a shared observation is not given to either", async () => {
    // Two samples with no collector reference hold observation 555, and a third with a reference holds none.
    await sample("1");
    const nameless = await twinsWithoutReference();
    const a = await sample("7", { inat_observation_id: "555", collector_id: String(nameless) });
    const b = await sample("8", { inat_observation_id: "555", collector_id: String(nameless) });
    expect([a, b]).toHaveLength(2);
    await oldFile(file.state, [{ number: "1", observation: "", collector: "name:Ada Collector" }, { number: "9", observation: "555" }]);
    const boot = await bootOld(read(), { ...table, state: file.state, log: file.log }, { source: "reconcile", at: AT });
    expect(boot.imported.refused).toMatch(/1 row\(s\)/);
    expect(boot.imported.refused).toMatch(/or more than one does/);
    expect(await stateRows()).toBe(0n);
    expect(await changeRows()).toBe(0n);
  });

  it("gives the row to the one sample that holds the observation, though the pass has no state for it", async () => {
    await sample("1");
    const a = await sample("7", { inat_observation_id: "555", collector_id: String(await twinsWithoutReference()) });
    await oldFile(file.state, [{ number: "1", observation: "", collector: "name:Ada Collector" }, { number: "9", observation: "555" }]);
    const boot = await bootOld(read(), { ...table, state: file.state, log: file.log }, { source: "reconcile", at: AT });
    expect(boot.imported.refused).toBeNull();
    expect(boot.imported.imported).toBe(true);
    expect(await rows(conn, `SELECT observation FROM sample_state WHERE sample_id = ${a}`)).toEqual([["555"]]);
  });
});

describe("a store put back to an earlier copy draws sample ids again", () => {
  const entry = (id: number, store: string, value = "x"): SampleChange => ({
    at: AT, collector: "name:Ada Collector", sample_number: "1", date_start: "2026-07-14", field: "locality", old_value: "", new_value: value,
    author: "", source: "reconcile", reason: "", store, sample_id: String(id),
  });
  const restartRows = async () => rows(conn, "SELECT new_value, source FROM sample_change WHERE field = 'ids_restart' ORDER BY change_id");

  it("writes an ids_restart row when the old file holds ids the store has not drawn, once", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const store = await readStoreOrigin(read());
    await writeFile(table.log, `${header}\n${[entry(store.highestId + 40, store.identity)].map((e) => Object.values(e).join(",")).join("\n")}\n`);
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const [[lastId]] = (await restartRows()) as [[string]];
    expect(Number(lastId)).toBeLessThanOrEqual(store.highestId);
    expect(Number(lastId)).toBeGreaterThan(0);
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(await restartRows()).toHaveLength(1);
  });

  it("does not write one for ids a rolled-back transaction drew", async () => {
    await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    for (let i = 0; i < 5; i++) {
      await conn.run("BEGIN");
      await conn.run("SELECT nextval('entity_id_seq')");
      await conn.run("ROLLBACK");
    }
    await setLocality((await rows(conn, "SELECT min(entity_id) FROM sample"))[0]![0] as number, "Alsea");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(await restartRows()).toEqual([]);
  });

  it("deleting the newest sample writes none: no live sample holds an id the file files above the highest row", async () => {
    const kept = await sample("1");
    const newest = await sample("2");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const store = await readStoreOrigin(read());
    await writeFile(
      table.log,
      `${header}\n${[entry(kept, store.identity, "kept"), entry(newest, store.identity, "gone")].map((e) => Object.values(e).join(",")).join("\n")}\n`,
    );
    await deleteSample(newest);
    for (let i = 0; i < 3; i++) await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(Number((await rows(conn, "SELECT max(sample_id) FROM sample_state"))[0]![0])).toBe(kept);
    expect(await restartRows()).toEqual([]);
    const asked = (id: number, number: string) =>
      readSampleHistory(read(), table.log, { store: store.identity, id: String(id), collector: "name:Ada Collector", sample_number: number, date_start: currentSeasonDate(7, 14) });
    expect((await asked(kept, "1")).map((c) => c.new_value)).toEqual(["kept"]);
  });

  it("does not hide the history of a live sample with no row, whose collector no reference names, above the highest row", async () => {
    const kept = await sample("1");
    await conn.run("INSERT INTO person (display_name) VALUES ('Twin Name'), ('Twin Name')");
    const nameless = Number((await rows(conn, "SELECT min(entity_id) FROM person WHERE display_name = 'Twin Name'"))[0]![0]);
    const orphan = await sample("2", { collector_id: String(nameless) });
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(await rows(conn, `SELECT 1 FROM sample_state WHERE sample_id = ${orphan}`)).toEqual([]);
    const store = await readStoreOrigin(read());
    await writeFile(table.log, `${header}\n${[entry(kept, store.identity, "kept"), entry(orphan, store.identity, "its own")].map((e) => Object.values(e).join(",")).join("\n")}\n`);
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    expect(await restartRows()).toEqual([]);
    const shown = await readSampleHistory(read(), table.log, { store: store.identity, id: String(orphan), collector: null, sample_number: "2", date_start: currentSeasonDate(7, 14) });
    expect(shown.map((c) => c.new_value)).toEqual(["its own"]);
  });

  it("names an id below the samples made since: a pass run after new samples drew ids does not leave their ids unprotected", async () => {
    const first = await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    const store = await readStoreOrigin(read());
    // The old file has an entry under an id the store will draw again, for a sample that is gone.
    const reused = store.highestId + 1;
    await writeFile(table.log, `${header}\n${[entry(reused, store.identity)].map((e) => Object.values(e).join(",")).join("\n")}\n`);
    // A command-line run makes a sample (it draws the reused id), and only then runs its first pass.
    const made = await sample("2");
    expect(made).toBeGreaterThanOrEqual(reused);
    await recordSampleChanges(read(), table, { source: "legacy_promotion", at: AT });
    const [[lastId]] = (await restartRows()) as [[string]];
    expect(Number(lastId)).toBeLessThan(made);
    expect(Number(lastId)).toBeGreaterThanOrEqual(first);
    // The new sample is shown nothing of what the file holds under its id.
    const shown = await readSampleHistory(read(), table.log, { store: store.identity, id: String(made), collector: "name:Ada Collector", sample_number: "2", date_start: "2026-07-14" });
    expect(shown.every((c) => c.new_value !== "x" && c.sample_id === String(made))).toBe(true);
    expect(shown.length).toBeGreaterThan(0);
  });
});

describe("the history across the old file and the table", () => {
  const ada = "name:Ada Collector";
  /** The old part: passes over a snapshot file, so that the log file holds entries. Then the table takes over by import. */
  const boot = () => bootOld(read(), { ...table, state: file.state, log: file.log }, { source: "reconcile", at: AT });
  const live = () => ({ ...table, state: file.state, log: file.log });
  const asked = async (id: number, shared = false) => {
    const [row] = await read()(`SELECT collector, sample_number, CAST(date_start AS VARCHAR) AS date_start FROM (${SAMPLE_STATE_SQL}) t WHERE t.sample_id = '${id}'`);
    const store = (await readStoreOrigin(read())).identity;
    return readSampleHistory(read(), file.log, { store, id: String(id), collector: row ? String(row.collector) : null, sample_number: String(row?.sample_number), date_start: String(row?.date_start) }, shared);
  };
  const bulk = async (id: number, shared = false) => {
    const [row] = await read()(`SELECT collector, sample_number, CAST(date_start AS VARCHAR) AS date_start FROM (${SAMPLE_STATE_SQL}) t WHERE t.sample_id = '${id}'`);
    const store = (await readStoreOrigin(read())).identity;
    return sampleHistory(await readSampleLog(file.log), { store, id: String(id), collector: row ? String(row.collector) : null, sample_number: String(row?.sample_number), date_start: String(row?.date_start) }, shared, await readNewPart(read()));
  };

  /** One entry filed before entries carried ids, under Ada's reference for sample 1, in the old file (which has a header only once something was written to it). */
  const filedByReference = async () => {
    const line = `2026-09-01T00:00:00.000Z,${ada},1,${currentSeasonDate(7, 14)},locality,Alsea,Older,,reconcile,\n`;
    if (await exists(file.log)) await appendFile(file.log, line);
    else await writeFile(file.log, `${header}\n${line}`);
  };

  it("shows a sample's old entries and then its new ones, newest first", async () => {
    const a = await sample("1");
    await oldRelease("2026-11-20T00:00:00.000Z");
    await setLocality(a, "Alsea");
    await oldRelease("2026-11-21T00:00:00.000Z");
    await boot();
    await setLocality(a, "Adair");
    await recordSampleChanges(read(), live(), { source: "app", author: "ada", at: "2026-12-08T00:00:00.000Z", where: `s.entity_id = ${a}` });
    const history = await asked(a);
    expect(history.map((c) => [c.field, c.new_value])).toEqual([["locality", "Adair"], ["locality", "Alsea"]]);
    expect(await bulk(a)).toEqual(history);
  });

  it("applies an arrival in the table across both parts: what the file holds under the id before it is not shown", async () => {
    const a = await sample("1");
    await sample("2");
    await oldRelease("2026-11-20T00:00:00.000Z");
    await setLocality(a, "Alsea");
    await oldRelease("2026-11-21T00:00:00.000Z");
    await boot();
    // The sample is entered again as arriving: its row was lost from the table.
    await conn.run(`DELETE FROM sample_state WHERE sample_id = ${a}`);
    await recordSampleChanges(read(), live(), { source: "reconcile", at: "2026-12-08T00:00:00.000Z" });
    const history = await asked(a);
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((c) => c.at === "2026-12-08T00:00:00.000Z")).toBe(true);
    expect(await bulk(a)).toEqual(history);
  });

  it("counts a sample whose first entry is in the table as joining at its reference, so it is shown what was filed by reference", async () => {
    // Entries filed before ids, under Ada's reference for sample 1.
    const a = await sample("1");
    await oldRelease("2026-11-20T00:00:00.000Z");
    await boot();
    await filedByReference();
    // Only after the freeze does the sample have an entry of its own.
    await setLocality(a, "Adair");
    await recordSampleChanges(read(), live(), { source: "app", author: "ada", at: "2026-12-08T00:00:00.000Z", where: `s.entity_id = ${a}` });
    const history = await asked(a);
    expect(history.map((c) => c.new_value)).toEqual(["Adair", "Older"]);
    expect(await bulk(a)).toEqual(history);
  });

  it("shows nothing older to two samples whose first entries name one reference, once they stand on different ones, and the older entries to one that is alone there", async () => {
    // The joining count is what decides this: neither sample is shared (shared=false), and no shared_reference row says so.
    const a = await sample("6");
    const e = await sample("7");
    const store = (await readStoreOrigin(read())).identity;
    const day = currentSeasonDate(7, 14);
    const base = { at: "2026-09-01T00:00:00.000Z", collector: ada, date_start: day, field: "locality" as const, author: "", source: "reconcile" as const, reason: "" };
    const older: SampleChange = { ...base, sample_number: "1", old_value: "Alsea", new_value: "Older", store: "", sample_id: "" };
    const own = (id: number): SampleChange => ({ ...base, at: "2026-09-02T00:00:00.000Z", sample_number: "1", old_value: "Older", new_value: `own ${id}`, store, sample_id: String(id) });
    // One sample alone at the reference is shown what was filed by reference there, as a control.
    await writeFrozenLog(file.log, [older, own(a)]);
    expect((await asked(a)).map((c) => c.new_value)).toEqual(["own " + a, "Older"]);
    expect(await bulk(a)).toEqual(await asked(a));
    // Two whose first entries name the reference: it is not theirs alone, so neither inherits it.
    await writeFrozenLog(file.log, [older, own(a), own(e)]);
    for (const id of [a, e]) {
      const h = await asked(id);
      expect(h.map((c) => c.new_value), String(id)).toEqual([`own ${id}`]);
      expect(await bulk(id), String(id)).toEqual(h);
    }
  });

  it("a shared_reference row hides what was filed by reference from every sample on it", async () => {
    const a = await sample("1");
    await oldRelease("2026-11-20T00:00:00.000Z");
    await boot();
    await filedByReference();
    await setLocality(a, "Adair");
    await recordSampleChanges(read(), live(), { source: "app", author: "ada", at: "2026-12-08T00:00:00.000Z", where: `s.entity_id = ${a}` });
    expect((await asked(a)).map((c) => c.new_value)).toEqual(["Adair", "Older"]);
    // Another sample stands on the reference: the pass says it was shared.
    const b = await sample("1");
    await recordSampleChanges(read(), live(), { source: "reconcile", at: "2026-12-09T00:00:00.000Z" });
    expect(await rows(conn, "SELECT count(*) FROM sample_change WHERE field = 'shared_reference'")).toEqual([[1n]]);
    // Said once, however many passes follow.
    await recordSampleChanges(read(), live(), { source: "reconcile", at: "2026-12-10T00:00:00.000Z" });
    expect(await rows(conn, "SELECT count(*) FROM sample_change WHERE field = 'shared_reference'")).toEqual([[1n]]);
    for (const id of [a, b]) {
      const h = await asked(id);
      expect(h.every((c) => c.new_value !== "Older")).toBe(true);
      expect(await bulk(id)).toEqual(h);
    }
  });

  it("reads the same for the panel (a few queries) as for the whole table, for a history with joining, a shared reference and a restart", async () => {
    const a = await sample("1");
    const c = await sample("3");
    await oldRelease("2026-11-20T00:00:00.000Z");
    await boot();
    await filedByReference();
    await setLocality(a, "Adair");
    await setLocality(c, "Linn");
    await recordSampleChanges(read(), live(), { source: "reconcile", at: "2026-12-08T00:00:00.000Z" });
    // A second sample arrives on a's reference, and a third joins it by being renumbered onto it: the reference is shared.
    const b = await sample("1");
    await recordSampleChanges(read(), live(), { source: "reconcile", at: "2026-12-09T00:00:00.000Z" });
    const d = await sample("4");
    await recordSampleChanges(read(), live(), { source: "reconcile", at: "2026-12-10T00:00:00.000Z" });
    await conn.run(`UPDATE sample SET sample_number = '1', locality = 'Lane' WHERE entity_id = ${d}`);
    await recordSampleChanges(read(), live(), { source: "reconcile", at: "2026-12-11T00:00:00.000Z" });
    await conn.run(`UPDATE sample SET sample_number = '3' WHERE entity_id = ${d}`);
    await recordSampleChanges(read(), live(), { source: "reconcile", at: "2026-12-12T00:00:00.000Z" });
    expect(Number((await rows(conn, "SELECT count(*) FROM sample_change WHERE field = 'shared_reference'"))[0]![0])).toBeGreaterThanOrEqual(1);
    let nonEmpty = 0;
    for (const id of [a, b, c, d]) {
      for (const shared of [false, true]) {
        const narrow = await asked(id, shared);
        expect(await bulk(id, shared), `sample ${id}, shared ${shared}`).toEqual(narrow);
        if (narrow.length > 0) nonEmpty++;
      }
    }
    expect(nonEmpty).toBeGreaterThan(3);
    // A restart row over what the file holds above the first sample, and the same must hold again.
    await conn.run(`INSERT INTO sample_change (change_id, seq, changed_at, sample_id, collector, sample_number, date_start, field, old_value, new_value, source)
                    VALUES (nextval('entity_id_seq'), 1, TIMESTAMP '2026-12-13 00:00:00', NULL, '', '', '', 'ids_restart', '', '${c}', 'reconcile')`);
    for (const id of [a, b, c, d]) {
      for (const shared of [false, true]) expect(await bulk(id, shared), `after a restart, sample ${id}, shared ${shared}`).toEqual(await asked(id, shared));
    }
  });

  it("an ids_restart row hides what the file holds under higher ids, and what the table held before it", async () => {
    const a = await sample("1");
    const b = await sample("2");
    await oldRelease("2026-11-20T00:00:00.000Z");
    await setLocality(b, "Alsea");
    await oldRelease("2026-11-21T00:00:00.000Z");
    await boot();
    await setLocality(b, "Adair");
    await recordSampleChanges(read(), live(), { source: "app", author: "ada", at: "2026-12-08T00:00:00.000Z", where: `s.entity_id = ${b}` });
    expect((await asked(b)).map((c) => c.new_value)).toEqual(["Adair", "Alsea"]);
    // The store was put back to before sample b: ids from b up are drawn again.
    await conn.run(`INSERT INTO sample_change (change_id, seq, changed_at, sample_id, collector, sample_number, date_start, field, old_value, new_value, source)
                    VALUES (nextval('entity_id_seq'), 1, TIMESTAMP '2026-12-09 00:00:00', NULL, '', '', '', 'ids_restart', '', '${a}', 'reconcile')`);
    expect(await asked(b)).toEqual([]);
    expect(await bulk(b)).toEqual([]);
    // Entries written after the restart row stand.
    await conn.run(`INSERT INTO sample_change (change_id, seq, changed_at, sample_id, collector, sample_number, date_start, field, old_value, new_value, source)
                    VALUES (nextval('entity_id_seq'), 1, TIMESTAMP '2026-12-10 00:00:00', ${b}, '${ada}', '2', '2026-07-14', 'locality', '', 'Linn', 'app')`);
    expect((await asked(b)).map((c) => c.new_value)).toEqual(["Linn"]);
    expect(await bulk(b)).toEqual(await asked(b));
  });

  it("reads one sample by a few queries, however many entries the table holds", async () => {
    const a = await sample("1");
    await recordSampleChanges(read(), table, { source: "reconcile", at: AT });
    for (let i = 0; i < 30; i++) {
      await setLocality(a, `Place ${i}`);
      await recordSampleChanges(read(), table, { source: "app", author: "ada", at: AT, where: `s.entity_id = ${a}` });
    }
    const { ran, reader } = spy();
    const store = (await readStoreOrigin(read())).identity;
    const history = await readSampleHistory(reader, table.log, { store, id: String(a), collector: ada, sample_number: "1", date_start: "2026-07-14" });
    expect(history).toHaveLength(30);
    expect(ran.length).toBeLessThanOrEqual(5);
    expect(ran.every((s) => /sample_change/.test(s) || /schema_migration/.test(s))).toBe(true);
  });
});

describe("the journal", () => {
  const pass = (more: Partial<Parameters<typeof recordSampleChanges>[2]> = {}) => recordSampleChanges(read(), table, { source: "reconcile", at: AT, ...more });
  const logged = async () => (await journalRecords(table.journal!)).map((r) => [r[1], r[2], r[8]]);
  const stamped = async () => (await rows(conn, "SELECT CAST(change_id AS VARCHAR), CAST(seq AS VARCHAR), field FROM sample_change ORDER BY 1, 2"));

  it("appends each pass after its commit, and says nothing more at the next boot", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    const records = await journalRecords(table.journal!);
    expect(records).toHaveLength(1);
    expect(records[0]![0]).toBe((await readStoreOrigin(read())).identity);
    const text = await readFile(table.journal!, "utf8");
    // A second boot appends nothing.
    const sync = await syncJournal(read(), table.journal!);
    expect(sync).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
    expect(await readFile(table.journal!, "utf8")).toBe(text);
  });

  it("a process that stopped between the commit and the append is caught up at the next boot", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    // The commit, with no journal to append to: as if the process had ended just after it.
    await recordSampleChanges(read(), { ...table, journal: undefined }, { source: "app", author: "ada", at: AT, where: `s.entity_id = ${a}` });
    expect(await journalRecords(table.journal!).catch(() => [])).toHaveLength(0);
    const sync = await syncJournal(read(), table.journal!);
    expect(sync).toMatchObject({ appended: 1, restored: false });
    expect(await logged()).toEqual(await stamped().then((r) => r.map(([c, s, f]) => [c, s, f])));
  });

  it("cuts a half-written last record back to the last whole one, and completes the pass from the pair it stopped at", async () => {
    const ids = [await sample("1"), await sample("2"), await sample("3")];
    await pass();
    for (const id of ids) await setLocality(id, `a "quoted"\nplace ${id}`);
    await pass();
    const whole = await readFile(table.journal!, "utf8");
    // The append stopped inside the second record's quoted reason: a newline in a value is not the end of a record.
    const cut = whole.indexOf('"quoted"', whole.indexOf('"quoted"') + 1) + 4;
    await writeFile(table.journal!, whole.slice(0, cut));
    const sync = await syncJournal(read(), table.journal!);
    expect(sync.cutOff).toBeGreaterThan(0);
    expect(sync.appended).toBe(2);
    expect(await readFile(table.journal!, "utf8")).toBe(whole);
  });

  it("resumes from the last (change_id, seq) pair, so that a pass whose append stopped half way is completed", async () => {
    const ids = [await sample("1"), await sample("2")];
    await pass();
    for (const id of ids) await setLocality(id, `Place ${id}`);
    await pass();
    const whole = await readFile(table.journal!, "utf8");
    // Keep the header and the first record of the pass only: cut at a record boundary.
    const lines = whole.split("\n");
    await writeFile(table.journal!, `${lines.slice(0, 2).join("\n")}\n`);
    const sync = await syncJournal(read(), table.journal!);
    expect(sync).toMatchObject({ cutOff: 0, appended: 1, restored: false });
    expect(await readFile(table.journal!, "utf8")).toBe(whole);
  });

  it("finds by content that the store was put back, appends a restore record, and follows the store from there", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    await setLocality(a, "Adair");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    expect(await journalRecords(table.journal!)).toHaveLength(2);
    // The store goes back to before the last pass: its rows are gone, and the sequence is where it was.
    await conn.run("DELETE FROM sample_change WHERE new_value = 'Adair'");
    await setLocality(a, "Linn");
    const sync = await syncJournal(read(), table.journal!);
    expect(sync).toMatchObject({ restored: true, appended: 0 });
    const records = await journalRecords(table.journal!);
    expect(records.map((r) => r[8])).toEqual(["locality", "locality", "store_restored"]);
    expect(records[2]![10]).toBe(String(records[0]![1]));
    // From here the journal follows the store: the next pass is appended, and a second check finds nothing wrong.
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    expect((await journalRecords(table.journal!)).map((r) => r[8])).toEqual(["locality", "locality", "store_restored", "locality"]);
    expect(await syncJournal(read(), table.journal!)).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
  });

  it("two checks after a restore record, with the store unchanged between them, add nothing more", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    await setLocality(a, "Adair");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    await conn.run("DELETE FROM sample_change WHERE new_value = 'Adair'");
    expect(await syncJournal(read(), table.journal!)).toMatchObject({ restored: true });
    const after = await readFile(table.journal!, "utf8");
    // The last record is now the restore record. It names a row the store holds, so the journal is level with it.
    for (let i = 0; i < 2; i++) {
      expect(await syncJournal(read(), table.journal!)).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
    }
    expect(await readFile(table.journal!, "utf8")).toBe(after);
  });

  it("resumes after a restore from the last row the journal and the store share, so the store's later rows are written behind the record", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    await setLocality(a, "Adair");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    // The store goes back to after the first change, and makes two more that the journal never hears of.
    await conn.run("DELETE FROM sample_change WHERE new_value = 'Adair'");
    for (const place of ["Linn", "Lane"]) {
      await setLocality(a, place);
      await recordSampleChanges(read(), { ...table, journal: undefined }, { source: "app", author: "ada", at: AT, where: `s.entity_id = ${a}` });
    }
    const sync = await syncJournal(read(), table.journal!);
    expect(sync).toMatchObject({ restored: true, appended: 2 });
    const records = await journalRecords(table.journal!);
    expect(records.map((r) => [r[8], r[10]])).toEqual([
      ["locality", "Alsea"],
      ["locality", "Adair"],
      ["store_restored", String(records[0]![1])],
      ["locality", "Linn"],
      ["locality", "Lane"],
    ]);
    expect(await syncJournal(read(), table.journal!)).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
  });

  it("cuts a half-written record back by bytes, with multibyte letters before it, and leaves everything before it as it was", async () => {
    const ids = [await sample("1"), await sample("2")];
    await pass();
    for (const id of ids) await setLocality(id, `Café ☕ ${id}`);
    await pass();
    const whole = await readFile(table.journal!);
    await writeFile(table.journal!, Buffer.concat([whole, Buffer.from('store-x,9,9,"half a rec')]));
    const sync = await syncJournal(read(), table.journal!);
    expect(sync.cutOff).toBe(Buffer.byteLength('store-x,9,9,"half a rec'));
    expect(Buffer.compare(await readFile(table.journal!), whole)).toBe(0);
  });

  it("reads the cells by the names in its own header, so a journal with its columns in another order is read as what it says", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    const records = parseCsv(await readFile(table.journal!, "utf8"));
    const order = [...records[0]!.keys()].reverse();
    const q = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
    await writeFile(table.journal!, `${records.map((r) => order.map((i) => q(r[i]!)).join(",")).join("\n")}\n`);
    expect(await syncJournal(read(), table.journal!)).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
    // What it appends next follows its own order too.
    await setLocality(a, "Adair");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    const lines = (await readFile(table.journal!, "utf8")).trimEnd().split("\n");
    expect(lines[0]).toBe(order.map((i) => records[0]![i]).join(","));
    expect(lines).toHaveLength(3);
    const named = parseCsv(`${lines[0]}\n${lines[2]}`);
    expect(named[1]![named[0]!.indexOf("new_value")]).toBe("Adair");
    expect(await syncJournal(read(), table.journal!)).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
  });

  it("finds a store that went back and drew the same place for another edit, though the pair and the instant agree", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    await setLocality(a, "Adair");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    // The restored store drew the same change id and instant (a pinned `at`) for a different edit.
    await conn.run("UPDATE sample_change SET new_value = 'Linn' WHERE new_value = 'Adair'");
    const sync = await syncJournal(read(), table.journal!);
    expect(sync).toMatchObject({ restored: true, appended: 1 });
    const records = await journalRecords(table.journal!);
    expect(records.map((r) => [r[8], r[10]])).toEqual([["locality", "Alsea"], ["locality", "Adair"], ["store_restored", String(records[0]![1])], ["locality", "Linn"]]);
    expect(await syncJournal(read(), table.journal!)).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
  });

  it("does not skip an edit recorded under a place the journal already holds: the pass notices, and the next pass sets the journal right", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const a = await sample("1");
      await pass();
      await setLocality(a, "Alsea");
      await pass({ where: `s.entity_id = ${a}`, author: "ada" });
      await conn.run("UPDATE sample_change SET new_value = 'Linn' WHERE new_value = 'Alsea'");
      await setLocality(a, "Lane");
      await pass({ where: `s.entity_id = ${a}`, author: "ada" });
      expect((await journalRecords(table.journal!)).map((r) => r[10])).toEqual(["Alsea"]);
      expect(warn).toHaveBeenCalled();
      await pass();
      expect((await journalRecords(table.journal!)).map((r) => [r[8], r[10]])).toEqual([["locality", "Alsea"], ["store_restored", "0"], ["locality", "Linn"], ["locality", "Lane"]]);
    } finally {
      warn.mockRestore();
    }
  });

  it("writes a journal that replaces another store's, which had its columns in another order, in the usual order", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const a = await sample("1");
      await pass();
      await setLocality(a, "Alsea");
      await pass({ where: `s.entity_id = ${a}`, author: "ada" });
      const records = parseCsv(await readFile(table.journal!, "utf8"));
      const order = [...records[0]!.keys()].reverse();
      const q = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
      records.slice(1).forEach((r) => (r[0] = "999"));
      await writeFile(table.journal!, `${records.map((r) => order.map((i) => q(r[i]!)).join(",")).join("\n")}\n`);
      const sync = await syncJournal(read(), table.journal!);
      expect(sync.setAside).not.toBeNull();
      const fresh = parseCsv(await readFile(table.journal!, "utf8"));
      expect(fresh[0]).toEqual(records[0]);
      expect(fresh[1]![fresh[0]!.indexOf("new_value")]).toBe("Alsea");
      expect(fresh[1]![fresh[0]!.indexOf("store")]).toBe((await readStoreOrigin(read())).identity);
    } finally {
      warn.mockRestore();
    }
  });

  it("a store restored to the copy made before the migration (an empty table) is found as well", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    await conn.run("DELETE FROM sample_change");
    expect(await syncJournal(read(), table.journal!)).toMatchObject({ restored: true });
    const records = await journalRecords(table.journal!);
    expect(records.at(-1)![8]).toBe("store_restored");
    expect(await syncJournal(read(), table.journal!)).toMatchObject({ restored: false, appended: 0 });
  });

  it("sets aside another store's journal under a name no earlier set-aside has, and writes this store's rows again", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    const first = await readFile(table.journal!, "utf8");
    const another = first.replace(/^[^,\n]+,/gm, (m, offset) => (offset === 0 ? m : "999,"));
    await writeFile(table.journal!, another);
    const aside = `${table.journal}.other-store`;
    await writeFile(aside, "an earlier journal, set aside once already\n");
    const sync = await syncJournal(read(), table.journal!);
    expect(sync.setAside).toBe(`${aside}-1`);
    expect(await readFile(aside, "utf8")).toBe("an earlier journal, set aside once already\n");
    expect(await readFile(`${aside}-1`, "utf8")).toBe(another);
    expect(await readFile(table.journal!, "utf8")).toBe(first);
  });

  it("is checked by the first pass of a process that did not boot, so a command-line run finds a restore", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    await pass({ where: `s.entity_id = ${a}`, author: "ada" });
    await conn.run("DELETE FROM sample_change");
    // A fresh process knows nothing of what an earlier one checked: load the module again.
    vi.resetModules();
    const fresh = await import("../src/sample-change.js");
    await setLocality(a, "Linn");
    await fresh.recordSampleChanges(read(), table, { source: "legacy_promotion", at: AT, where: `s.entity_id = ${a}` });
    expect((await journalRecords(table.journal!)).map((r) => r[8])).toEqual(["locality", "store_restored", "locality"]);
  });

  it("is not made without a path: a scratch store has none", async () => {
    const a = await sample("1");
    await recordSampleChanges(read(), { ...table, journal: undefined }, { source: "reconcile", at: AT });
    await setLocality(a, "Alsea");
    await recordSampleChanges(read(), { ...table, journal: undefined }, { source: "reconcile", at: AT });
    expect((await readdir(dir)).some((f) => f.includes("journal"))).toBe(false);
  });

  it("a journal that cannot be written does not stop the pass, and is brought up to the store at the next one", async () => {
    const a = await sample("1");
    await pass();
    await setLocality(a, "Alsea");
    // A path under a file: the journal cannot be made there.
    await writeFile(`${dir}/not-a-dir`, "");
    const broken = { ...table, journal: join(dir, "not-a-dir", "journal.csv") };
    const result = await recordSampleChanges(read(), broken, { source: "app", author: "ada", at: AT, where: `s.entity_id = ${a}` });
    expect(result.appended).toBe(1);
    expect(await changeRows()).toBe(1n);
  });
});

describe("the journal check reads the end of the file", () => {
  const pass = (more: Partial<Parameters<typeof recordSampleChanges>[2]> = {}) => recordSampleChanges(read(), table, { source: "reconcile", at: AT, ...more });
  const TAIL = 300;

  /** A journal of about forty records, some with a newline and quotes in a value and some with multibyte letters. */
  const longJournal = async () => {
    const ids: number[] = [];
    for (let n = 1; n <= 14; n++) ids.push(await sample(String(n)));
    await pass();
    for (const id of ids) await setLocality(id, id % 3 === 0 ? `a "quoted"\nplace ${id}` : id % 3 === 1 ? `Café ☕ ${id}` : `Place ${id}`);
    await pass();
    for (const id of ids) await setLocality(id, `Again ${id}`);
    await pass();
  };

  /** The text with its restore records' instants (the time of the check) blanked, so two checks can be compared. */
  const steady = (text: string) => text.replace(/^(.*store_restored.*)$/gm, (l) => l.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "T"));

  /**
   * Check a copy of the journal the way it was always checked (the whole file) and another copy from its end, against
   * the same store, and require the same result, the same journal and the same set-aside file.
   */
  const bothWays = async (tailBytes = TAIL) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const a = `${table.journal}.whole`;
      const b = `${table.journal}.tail`;
      await copyFile(table.journal!, a);
      await copyFile(table.journal!, b);
      const slow = { bytesRead: 0, wholeFile: false };
      const fast = { bytesRead: 0, wholeFile: false };
      const viaWhole = await syncJournal(read(), a, { whole: true, stats: slow });
      const viaTail = await syncJournal(read(), b, { tailBytes, stats: fast });
      expect({ ...viaTail, setAside: viaTail.setAside === null ? null : "set aside" }).toEqual({ ...viaWhole, setAside: viaWhole.setAside === null ? null : "set aside" });
      expect(steady(await readFile(b, "utf8"))).toBe(steady(await readFile(a, "utf8")));
      if (viaWhole.setAside !== null) expect(await readFile(viaTail.setAside!, "utf8")).toBe(await readFile(viaWhole.setAside, "utf8"));
      return { viaTail, fast };
    } finally {
      warn.mockRestore();
    }
  };

  it("reads only the end of a journal that is level with the store, and leaves it as it was", async () => {
    await longJournal();
    const before = await readFile(table.journal!, "utf8");
    expect(Buffer.byteLength(before)).toBeGreaterThan(TAIL * 10);
    const { viaTail, fast } = await bothWays();
    expect(viaTail).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
    expect(fast.wholeFile).toBe(false);
    // The header block and the end block, and nothing of the middle.
    expect(fast.bytesRead).toBeLessThanOrEqual(TAIL * 2);
  });

  it("finds the same start of a record wherever the end block is cut, among values with newlines, quotes and multibyte letters", async () => {
    await longJournal();
    let tailOnly = 0;
    for (let tail = 200; tail < 1500; tail += 13) {
      const { fast } = await bothWays(tail);
      if (!fast.wholeFile) tailOnly++;
    }
    expect(tailOnly).toBeGreaterThan(50);
  });

  it("reaches the same end where the journal is behind the store", async () => {
    await longJournal();
    const lines = (await readFile(table.journal!, "utf8")).split("\n");
    // Dropping the last records: it ends at a record the store holds, and the rest is appended.
    await writeFile(table.journal!, `${lines.slice(0, lines.length - 1 - 5).join("\n")}\n`);
    const { viaTail, fast } = await bothWays();
    expect(viaTail.appended).toBeGreaterThan(0);
    expect(fast.wholeFile).toBe(false);
  });

  it("reaches the same end where the last record is cut off, in a long journal", async () => {
    await longJournal();
    const whole = await readFile(table.journal!);
    await writeFile(table.journal!, Buffer.concat([whole, Buffer.from('store-x,9,9,"half a Café rec\nord')]));
    const { viaTail, fast } = await bothWays();
    expect(viaTail.cutOff).toBe(Buffer.byteLength('store-x,9,9,"half a Café rec\nord'));
    // A cut-off end is never acted on from the tail alone.
    expect(fast.wholeFile).toBe(true);
  });

  it("reaches the same end where the last whole record is itself followed by a cut-off quoted value with a newline", async () => {
    await longJournal();
    const text = await readFile(table.journal!, "utf8");
    // Cut inside the last record that holds a newline, which leaves a torn record at the end.
    const at = text.lastIndexOf('"quoted"');
    await writeFile(table.journal!, text.slice(0, at + 4));
    const { viaTail } = await bothWays();
    expect(viaTail.cutOff).toBeGreaterThan(0);
  });

  it("reads the whole file where the store was put back to a copy older than the end block", async () => {
    await longJournal();
    const total = (await changeRows()) as bigint;
    // The store lost its last twenty rows: the journal's end is not in it, and the shared row is far before the end block.
    await conn.run("DELETE FROM sample_change WHERE (change_id, seq) IN (SELECT change_id, seq FROM sample_change ORDER BY change_id DESC, seq DESC LIMIT 20)");
    expect(await changeRows()).toBe(total - 20n);
    const { viaTail, fast } = await bothWays();
    expect(viaTail.restored).toBe(true);
    expect(fast.wholeFile).toBe(true);
  });

  it("reads the whole file where only the last row was lost", async () => {
    await longJournal();
    await conn.run("DELETE FROM sample_change WHERE (change_id, seq) IN (SELECT change_id, seq FROM sample_change ORDER BY change_id DESC, seq DESC LIMIT 1)");
    const { viaTail, fast } = await bothWays();
    expect(viaTail.restored).toBe(true);
    expect(fast.wholeFile).toBe(true);
  });

  it("reaches the same end for another store's journal, with a set-aside, by reading the whole file", async () => {
    await longJournal();
    const text = await readFile(table.journal!, "utf8");
    const q = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
    const records = parseCsv(text);
    records.slice(1).forEach((r) => (r[0] = "999"));
    await writeFile(table.journal!, `${records.map((r) => r.map(q).join(",")).join("\n")}\n`);
    const { viaTail, fast } = await bothWays();
    expect(viaTail.setAside).not.toBeNull();
    expect(fast.wholeFile).toBe(true);
  });

  it("reads the whole file for a header it cannot read, and for a journal no longer than the end block", async () => {
    await longJournal();
    const text = await readFile(table.journal!, "utf8");
    await writeFile(table.journal!, text.replace("store,", "shop,"));
    const unreadable = await bothWays();
    expect(unreadable.viaTail.setAside).not.toBeNull();
    expect(unreadable.fast.wholeFile).toBe(true);
    await writeFile(table.journal!, text);
    const small = await bothWays(1_000_000);
    expect(small.fast.wholeFile).toBe(true);
    expect(small.viaTail.appended).toBe(0);
  });

  it("reaches the same end where the journal is empty or holds only its header", async () => {
    await longJournal();
    const first = (await readFile(table.journal!, "utf8")).split("\n")[0];
    await writeFile(table.journal!, "");
    expect((await bothWays()).viaTail.appended).toBeGreaterThan(0);
    await writeFile(table.journal!, `${first}\n`);
    const headerOnly = await bothWays();
    expect(headerOnly.viaTail.appended).toBeGreaterThan(0);
  });

  it("is not fooled by lines shaped like records inside a quoted value, wherever the end block is cut", async () => {
    const ids: number[] = [];
    for (let n = 1; n <= 10; n++) ids.push(await sample(String(n)));
    await pass();
    const fake = "999,1,0,t,1,c,1,d,locality,,x,,,app,,";
    // One value holds two lines shaped like records, with text before and after them.
    await setLocality(ids[3]!, `before\n${fake}\n${fake}\nafter "quoted"`);
    for (const id of ids) if (id !== ids[3]) await setLocality(id, `Place ${id}`);
    await pass();
    for (const id of ids) await setLocality(id, `Again ${id}`);
    await pass();
    const original = await readFile(table.journal!, "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      let fooled = 0;
      for (let tail = 150; tail < 2000; tail += 7) {
        await writeFile(table.journal!, original);
        const { viaTail } = await bothWays(tail);
        // Nothing is set aside or cut, and the journal is as it was.
        expect(viaTail).toEqual({ cutOff: 0, appended: 0, restored: false, setAside: null });
        expect(await readFile(`${table.journal}.tail`, "utf8")).toBe(original);
        fooled++;
      }
      expect(fooled).toBeGreaterThan(200);
    } finally {
      warn.mockRestore();
    }
  });

  it("measures a cut-off end in bytes: a file that stops inside a multibyte letter loses nothing of its last whole record", async () => {
    await longJournal();
    const whole = await readFile(table.journal!);
    // The first two bytes of a three-byte letter: decoded and encoded again they would count as three.
    const torn = Buffer.concat([whole, Buffer.from('store-x,9,9,"half a ', "utf8"), Buffer.from([0xe2, 0x98])]);
    for (const tailBytes of [300, 1_000_000]) {
      await writeFile(table.journal!, torn);
      const { viaTail } = await bothWays(tailBytes);
      expect(viaTail.cutOff).toBe(torn.length - whole.length);
    }
    const sync = await syncJournal(read(), table.journal!, { whole: true });
    expect(sync.cutOff).toBe(torn.length - whole.length);
    expect(Buffer.compare(await readFile(table.journal!), whole)).toBe(0);
  });
});
