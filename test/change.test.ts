import { readFile, mkdtemp, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import {
  changeTurn,
  commitAct,
  countChangeFaults,
  describeMissingChanges,
  RECORD_MISSING_CHANGES_JOB,
  recordMissingChanges,
  reportChangeFaults,
} from "../src/change.js";
import { buildJobs } from "../src/app/jobs/registry.js";
import { configFromEnv } from "../src/app/config.js";
import { runJob } from "../src/app/jobs/framework.js";
import { createKysely } from "../src/db.js";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { duckdbReader, type StateReader } from "../src/person-change.js";
import { bootSampleHistory, recordSampleChanges, type SampleLogPaths } from "../src/sample-change.js";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";

// `change`, one row for each act (ADR 0009, step 3, beeline-bwhx): the table, the turn that draws an act's id and
// commits, what a pass writes, the view of faults, the boot's report, the repair job and the migration.

let conn: DuckDBConnection;
let instance: DuckDBInstance;
let dir: string;
let paths: SampleLogPaths;
const read = (): StateReader => duckdbReader(conn);
const sample = (n: string) => insertCleanSample(conn, { sample_number: `'${n}'` }, null);
const setLocality = (id: number, v: string) => conn.run(`UPDATE sample SET locality = '${v}' WHERE entity_id = ${id}`);
const acts = () =>
  rows(conn, "SELECT entity_id, strftime(changed_at, '%Y-%m-%dT%H:%M:%S.%g') AS at, author_person_id, author, source, reason, job_run_id FROM change ORDER BY entity_id");
const faults = () => rows(conn, "SELECT change_id, seq, fault, differs FROM change_fault ORDER BY change_id, seq");
const AT = "2026-12-08T10:00:00.000Z";
const AT_TEXT = "2026-12-08T10:00:00.000";

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Collector')");
  await conn.run("INSERT INTO schema_migration (name) VALUES ('0001-a-store-that-was-built.sql')");
  dir = await mkdtemp(join(tmpdir(), "change-"));
  paths = { log: join(dir, "change.csv"), journal: join(dir, "journal.csv"), state: join(dir, "state.csv") };
});
afterEach(() => vi.restoreAllMocks());

/** The first pass, which takes the store as its baseline and writes no entry. */
const baseline = () => recordSampleChanges(read(), paths, { source: "reconcile", at: "2026-12-07T10:00:00.000Z" });

describe("the table", () => {
  it("has the columns of the plan, a comment on each and on the table, and no default on the key", async () => {
    const columns = await rows(
      conn,
      `SELECT c.column_name, c.data_type, c.is_nullable, c.column_default, d.comment
       FROM information_schema.columns c
       LEFT JOIN duckdb_columns() d ON d.table_name = c.table_name AND d.column_name = c.column_name
       WHERE c.table_name = 'change' ORDER BY c.ordinal_position`,
    );
    expect(columns.map((c) => [c[0], c[1], c[2], c[3]])).toEqual([
      ["entity_id", "INTEGER", "NO", null],
      ["changed_at", "TIMESTAMP", "NO", null],
      ["author_person_id", "INTEGER", "YES", null],
      ["author", "VARCHAR", "YES", null],
      ["source", "VARCHAR", "NO", null],
      ["reason", "VARCHAR", "YES", null],
      ["job_run_id", "INTEGER", "YES", null],
    ]);
    for (const c of columns) expect(typeof c[4], `comment on ${String(c[0])}`).toBe("string");
    expect(await rows(conn, "SELECT comment IS NOT NULL FROM duckdb_tables() WHERE table_name = 'change'")).toEqual([[true]]);
    expect(await rows(conn, "SELECT comment IS NOT NULL FROM duckdb_views() WHERE view_name = 'change_fault'")).toEqual([[true]]);
    // No foreign key and no CHECK: a row outlives a deleted sample and a merged person.
    expect(await rows(conn, "SELECT constraint_type FROM duckdb_constraints() WHERE table_name = 'change' AND constraint_type <> 'NOT NULL' ORDER BY 1")).toEqual([["PRIMARY KEY"]]);
  });

  it("is typed in src/model.ts with the same columns, in the same order", async () => {
    const model = await readFile(new URL("../src/model.ts", import.meta.url), "utf8");
    const fieldsOf = (name: string) =>
      [...model.match(new RegExp(`export interface ${name} \\{([^}]*)\\}`))![1]!.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
    const names = async (table: string) =>
      (await rows(conn, `SELECT column_name FROM information_schema.columns WHERE table_name = '${table}' ORDER BY ordinal_position`)).map((r) => r[0]);
    expect(fieldsOf("ChangeTable")).toEqual(await names("change"));
    expect(fieldsOf("ChangeFaultView")).toEqual(await names("change_fault"));
    expect(model).toMatch(/change: ChangeTable;/);
    expect(model).toMatch(/change_fault: ChangeFaultView;/);
  });

  it("refuses an insert with no id, since the key has no default", async () => {
    await expect(conn.run("INSERT INTO change (changed_at, source) VALUES (current_timestamp, 'app')")).rejects.toThrow();
  });
});

describe("commitAct", () => {
  it("writes the act's row and its statements in one transaction, and returns the id it drew", async () => {
    const seen: number[] = [];
    const id = await commitAct(read(), { at: AT, source: "app", author: "ada", authorPersonId: 1, reason: "a reason", jobRunId: 7 }, (changeId) => {
      seen.push(changeId);
      return [`UPDATE change SET reason = concat(reason, ' and a statement') WHERE entity_id = ${changeId}`];
    });
    expect(seen).toEqual([id]);
    expect(await acts()).toEqual([[id, AT_TEXT, 1, "ada", "app", "a reason and a statement", 7]]);
  });

  it("stores empty text and a missing person as NULL", async () => {
    const id = await commitAct(read(), { at: AT, source: "reconcile", author: "", reason: "" }, () => []);
    expect(await acts()).toEqual([[id, AT_TEXT, null, null, "reconcile", null, null]]);
  });

  it("leaves no row of change when one of its statements fails", async () => {
    await expect(commitAct(read(), { at: AT, source: "app" }, () => ["SELECT error('the statement failed')"])).rejects.toThrow(/the statement failed/);
    expect(await acts()).toEqual([]);
    // The failed attempt drew an id and left a gap; the next act is not troubled by it.
    const id = await commitAct(read(), { at: AT, source: "app" }, () => []);
    expect(await acts()).toEqual([[id, AT_TEXT, null, null, "app", null, null]]);
  });

  it("commits two acts started together in the order of their ids, though the first one's transaction is slow", async () => {
    const base = read();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let delayed = false;
    const committed: number[] = [];
    const slowFirst: StateReader = async (sql) => {
      const id = /INSERT INTO change \([^)]*\)\s+VALUES \((\d+),/.exec(sql)?.[1];
      if (sql.startsWith("BEGIN TRANSACTION") && !delayed) {
        delayed = true;
        await gate;
      }
      const out = await base(sql);
      if (sql.startsWith("BEGIN TRANSACTION") && id !== undefined) committed.push(Number(id));
      return out;
    };
    const touch = (id: number) => [`UPDATE change SET reason = 'x' WHERE entity_id = ${id}`];
    const first = commitAct(slowFirst, { at: AT, source: "app" }, touch);
    const second = commitAct(slowFirst, { at: AT, source: "app" }, touch);
    try {
      // Give the second every chance to overtake the first before the first's transaction is let go.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(committed).toEqual([]);
    } finally {
      // Always let the first go, or the turn stays held and every later test in the file waits for it.
      open();
    }
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBeLessThan(b);
    expect(committed).toEqual([a, b]);
  });

  it("refuses an instant that cannot be read before it takes the turn, with nothing written and no id drawn", async () => {
    const [before] = await rows(conn, "SELECT nextval('entity_id_seq')");
    let asked = false;
    await expect(commitAct(read(), { at: "not a time", source: "app" }, () => ((asked = true), []))).rejects.toThrow(/not an instant: "not a time"/);
    expect(asked).toBe(false);
    expect(await acts()).toEqual([]);
    const [after] = await rows(conn, "SELECT nextval('entity_id_seq')");
    expect(Number(after![0])).toBe(Number(before![0]) + 1);
    // The turn is free.
    await expect(commitAct(read(), { at: AT, source: "app" }, () => [])).resolves.toBeGreaterThan(0);
    // And a pass given such an instant writes no entry, no snapshot row and no act.
    const a = await sample("1");
    await baseline();
    await setLocality(a, "Adair");
    await expect(recordSampleChanges(read(), paths, { source: "app", at: "garbage" })).rejects.toThrow(/not an instant/);
    expect(await rows(conn, "SELECT count(*) FROM sample_change")).toEqual([[0n]]);
    expect(await acts()).toHaveLength(1);
  });

  it("does not let a rejected act block the next", async () => {
    const failing = commitAct(read(), { at: AT, source: "app" }, () => ["SELECT error('this one fails')"]);
    const next = commitAct(read(), { at: AT, source: "app" }, () => []);
    await expect(failing).rejects.toThrow(/this one fails/);
    await expect(next).resolves.toBeGreaterThan(0);
    await expect(changeTurn(async () => "later")).resolves.toBe("later");
  });
});

describe("a pass over the samples", () => {
  it("writes exactly one row of change, with the pass's own facts, and its entries name it", async () => {
    const a = await sample("1");
    const b = await sample("2");
    await baseline();
    expect(await acts()).toEqual([]);
    await setLocality(a, "Adair");
    await setLocality(b, "Linn");
    await recordSampleChanges(read(), paths, { source: "app", author: "ada", reason: "a correction", authorPersonId: 1, at: AT });
    const written = await acts();
    expect(written).toHaveLength(1);
    expect(written[0]!.slice(1)).toEqual([AT_TEXT, 1, "ada", "app", "a correction", null]);
    expect(await rows(conn, `SELECT DISTINCT change_id FROM sample_change`)).toEqual([[written[0]![0]]]);
    expect(Number((await rows(conn, "SELECT count(*) FROM sample_change"))[0]![0])).toBeGreaterThanOrEqual(2);
    expect(await faults()).toEqual([]);
  });

  it("writes no row of change, and draws no id, when it writes no entry", async () => {
    await sample("1");
    await baseline();
    const [before] = await rows(conn, "SELECT nextval('entity_id_seq')");
    await recordSampleChanges(read(), paths, { source: "reconcile", at: AT });
    const [after] = await rows(conn, "SELECT nextval('entity_id_seq')");
    expect(Number(after![0])).toBe(Number(before![0]) + 1);
    expect(await acts()).toEqual([]);
    expect(await faults()).toEqual([]);
  });

  it("carries the job run id of a job's pass, and nothing else of an unauthored pass", async () => {
    const a = await sample("1");
    await baseline();
    await setLocality(a, "Adair");
    await recordSampleChanges(read(), paths, { source: "coordinates", at: AT, jobRunId: 41 });
    expect((await acts())[0]!.slice(1)).toEqual([AT_TEXT, null, null, "coordinates", null, 41]);
    expect(await faults()).toEqual([]);
  });

  it("names the author of an authored pass that writes only a marker row, though the row carries none", async () => {
    await sample("1");
    await baseline();
    // Another sample arrives on the same reference, and a pass narrowed to it says the reference is shared.
    const b = await sample("1");
    await recordSampleChanges(read(), paths, { source: "app", author: "ada", reason: "looked at it", authorPersonId: 1, at: AT, where: `s.entity_id = ${b}` });
    expect(await rows(conn, "SELECT field, author, sample_id FROM sample_change ORDER BY change_id, seq")).toEqual([["shared_reference", null, null]]);
    const written = await acts();
    expect(written).toHaveLength(1);
    expect(written[0]!.slice(1)).toEqual([AT_TEXT, 1, "ada", "app", "looked at it", null]);
    expect(await faults()).toEqual([]);
  });

  it("appends the journal after the commit and outside the turn", async () => {
    const a = await sample("1");
    await baseline();
    await setLocality(a, "Adair");
    // Hold the journal's append (its read of the store's new rows) and show that the turn is free meanwhile.
    const base = read();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let held = false;
    const reader: StateReader = async (sql) => {
      if (!held && /FROM sample_change WHERE \(change_id, seq\) >/.test(sql)) {
        held = true;
        await gate;
      }
      return base(sql);
    };
    const pass = recordSampleChanges(reader, paths, { source: "app", author: "ada", at: AT });
    try {
      for (let i = 0; !held && i < 400; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(held).toBe(true);
      // The act is committed, yet another act can take the turn, and the journal has not been written.
      expect(await acts()).toHaveLength(1);
      await expect(changeTurn(async () => "free")).resolves.toBe("free");
      expect(await readFile(paths.journal!, "utf8")).not.toContain("Adair");
    } finally {
      open();
    }
    await pass;
    expect(await readFile(paths.journal!, "utf8")).toContain("Adair");
  });

  it("leaves the view empty after the boot's pass, which records what changed while the app was down", async () => {
    const a = await sample("1");
    await baseline();
    await setLocality(a, "Adair");
    const boot = await bootSampleHistory(read(), paths, { source: "reconcile", at: AT });
    expect(boot.pass.appended).toBeGreaterThan(0);
    expect(await acts()).toHaveLength(1);
    expect(await faults()).toEqual([]);
  });
});

describe("the view of faults", () => {
  const plant = (fields: Record<string, string>) =>
    conn.run(
      `INSERT INTO sample_change (change_id, seq, changed_at, collector, sample_number, date_start, field, old_value, new_value, source, ${Object.keys(fields).join(", ")})
       VALUES (9001, 1, TIMESTAMP '2026-12-08 10:00:00', 'c', '1', '2026-07-14', 'locality', '', 'x', 'app', ${Object.values(fields).join(", ")})`,
    );

  it("lists an entry whose act has no row", async () => {
    await plant({ author: "'ada'" });
    expect(await faults()).toEqual([[9001, 1, "no_change_row", null]]);
  });

  it("lists an entry that states a different instant, source, author, person, reason or job run, and names which", async () => {
    await conn.run("INSERT INTO change (entity_id, changed_at, author_person_id, author, source, reason, job_run_id) VALUES (9001, TIMESTAMP '2026-12-08 10:00:00', 1, 'ada', 'app', 'why', 5)");
    await plant({ author: "'bob'", author_person_id: "2", reason: "'other'", job_run_id: "6" });
    await conn.run(
      `INSERT INTO sample_change (change_id, seq, changed_at, collector, sample_number, date_start, field, old_value, new_value, source)
       VALUES (9001, 2, TIMESTAMP '2026-12-08 10:00:01', 'c', '1', '2026-07-14', 'locality', '', 'x', 'api')`,
    );
    expect(await faults()).toEqual([
      [9001, 1, "entry_differs", "author, author_person_id, reason, job_run_id"],
      [9001, 2, "entry_differs", "changed_at, source"],
    ]);
  });

  it("compares only where the entry states a value, and does not list a row of change with no entry", async () => {
    await conn.run("INSERT INTO change (entity_id, changed_at, author_person_id, author, source, reason, job_run_id) VALUES (9001, TIMESTAMP '2026-12-08 10:00:00', 1, 'ada', 'app', 'why', 5)");
    await conn.run("INSERT INTO change (entity_id, changed_at, source) VALUES (9002, TIMESTAMP '2026-12-08 10:00:00', 'app')");
    // An entry that states nothing of the optional columns (NULL or empty) is no fault.
    await plant({ author: "''", reason: "''" });
    expect(await faults()).toEqual([]);
  });
});

describe("the boot's report", () => {
  it("says nothing when the view is empty", async () => {
    const warn = vi.fn();
    const report = vi.fn();
    expect(await reportChangeFaults(read(), report, warn)).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("says how many entries are at fault, in the log and to the reporter, and does not throw", async () => {
    await conn.run(
      `INSERT INTO sample_change (change_id, seq, changed_at, collector, sample_number, date_start, field, old_value, new_value, source)
       VALUES (9001, 1, TIMESTAMP '2026-12-08 10:00:00', 'c', '1', '2026-07-14', 'locality', '', 'x', 'app'),
              (9001, 2, TIMESTAMP '2026-12-08 10:00:00', 'c', '1', '2026-07-14', 'county', '', 'y', 'app')`,
    );
    const warn = vi.fn();
    const report = vi.fn();
    expect(await reportChangeFaults(read(), report, warn)).toBe(2);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toMatch(/^2 entries of sample_change have no row in change/);
    expect(report).toHaveBeenCalledOnce();
    expect((report.mock.calls[0]![0] as Error).message).toBe(warn.mock.calls[0]![0]);
    // The message names no value from a row, which could name a person or a place.
    expect(warn.mock.calls[0]![0]).not.toMatch(/ada|Adair/i);
  });

  it("does not stop the boot when the view cannot be read", async () => {
    await conn.run("DROP VIEW change_fault");
    const warn = vi.fn();
    expect(await reportChangeFaults(read(), vi.fn(), warn)).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("is called by the app's boot after the sample history, with the Sentry reporter", async () => {
    const main = await readFile(new URL("../src/app/main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/await reportChangeFaults\(kyselyReader\(db\), \(err\) => reportError\(err, \{/);
    expect(main.indexOf("reportChangeFaults(")).toBeGreaterThan(main.indexOf("await bootSampleHistory("));
  });
});

describe("the repair job", () => {
  const entry = (changeId: number, seq: number, extra = "") =>
    conn.run(
      `INSERT INTO sample_change (change_id, seq, changed_at, collector, sample_number, date_start, field, old_value, new_value, author, author_person_id, source, reason, job_run_id)
       VALUES (${changeId}, ${seq}, TIMESTAMP '2026-12-08 10:00:00', 'c', '1', '2026-07-14', 'locality', '', 'x', ${extra || "'ada', 1, 'app', 'why', NULL"})`,
    );

  it("writes a row for each act that has none, by the rule of the migration, and a second run writes none", async () => {
    await entry(9001, 1);
    await entry(9001, 2, "NULL, NULL, 'app', '', NULL");
    await entry(9002, 1, "'', NULL, 'reconcile', NULL, 12");
    const id = await commitAct(read(), { at: AT, source: "app", author: "bob" }, () => []);
    expect(await recordMissingChanges(read())).toBe(2);
    expect(await acts()).toEqual([
      [9001, "2026-12-08T10:00:00.000", 1, "ada", "app", "why", null],
      [9002, "2026-12-08T10:00:00.000", null, null, "reconcile", null, 12],
      [id, AT_TEXT, null, "bob", "app", null, null],
    ].sort((x, y) => Number(x[0]) - Number(y[0])));
    expect(await faults()).toEqual([]);
    expect(await recordMissingChanges(read())).toBe(0);
    expect((await acts()).length).toBe(3);
  });

  it("writes nothing and says which acts when the entries of one state two values", async () => {
    await entry(9001, 1);
    await entry(9002, 1);
    await entry(9002, 2, "'bob', 1, 'app', 'why', NULL");
    await expect(recordMissingChanges(read())).rejects.toThrow(/change 9002 state two different values.*no row of change was written/);
    expect(await acts()).toEqual([]);
  });

  it("is an on-demand job, registered for an administrator, that reports how many it wrote", async () => {
    const config = configFromEnv({ BEELINE_ORIGIN: "https://melittologist.org" });
    const job = buildJobs(config).find((j) => j.name === RECORD_MISSING_CHANGES_JOB)!;
    expect(job.schedule).toEqual({ kind: "onDemand" });
    expect(job.waiting).toBeUndefined();
    await entry(9001, 1);
    const db = createKysely(instance);
    const detail = async () =>
      String((await rows(conn, "SELECT detail FROM job_run WHERE job_name = 'record-missing-changes' ORDER BY entity_id DESC LIMIT 1"))[0]![0]);
    await runJob({ db, conn }, job);
    expect(await detail()).toBe(describeMissingChanges(1));
    expect(await acts()).toHaveLength(1);
    await runJob({ db, conn }, job);
    expect(await detail()).toBe(describeMissingChanges(0));
    expect(await countChangeFaults(read())).toBe(0);
  });
});

describe("migration 0156, on a store as it was deployed before it", () => {
  const FILE = "0156-change.sql";
  const OLD_TABLE_COMMENT = "What happened to a sample. Append-only; nothing refers to it and it refers to nothing.";
  const OLD_COLUMN_COMMENT = "One pass. Not an entity.";
  const OLD_EVENT_COMMENT = "One request. Not an entity: nothing refers to a change.";
  const entry = (changeId: number, seq: number, at: string, source: string, extra: Record<string, string> = {}) => {
    const cols = { author: "NULL", author_person_id: "NULL", reason: "NULL", job_run_id: "NULL", ...extra };
    return conn.run(
      `INSERT INTO sample_change (change_id, seq, changed_at, collector, sample_number, date_start, field, old_value, new_value, source, ${Object.keys(cols).join(", ")})
       VALUES (${changeId}, ${seq}, TIMESTAMP '${at}', 'c', '1', '2026-07-14', 'locality', '', 'x', '${source}', ${Object.values(cols).join(", ")})`,
    );
  };
  const comments = () =>
    rows(
      conn,
      `SELECT (SELECT comment FROM duckdb_tables() WHERE table_name = 'sample_change'),
              (SELECT comment FROM duckdb_columns() WHERE table_name = 'sample_change' AND column_name = 'change_id'),
              (SELECT comment FROM duckdb_columns() WHERE table_name = 'event_change' AND column_name = 'change_id')`,
    );
  const objects = () =>
    rows(conn, "SELECT (SELECT count(*) FROM duckdb_tables() WHERE table_name = 'change'), (SELECT count(*) FROM duckdb_views() WHERE view_name = 'change_fault')");

  /** The store as it stood before the migration: no table, no view, the old comments. */
  async function before() {
    const built = await comments();
    await conn.run("DROP VIEW change_fault");
    await conn.run("DROP TABLE change");
    await conn.run(`COMMENT ON TABLE sample_change IS '${OLD_TABLE_COMMENT}'`);
    await conn.run(`COMMENT ON COLUMN sample_change.change_id IS '${OLD_COLUMN_COMMENT}'`);
    await conn.run(`COMMENT ON COLUMN event_change.change_id IS '${OLD_EVENT_COMMENT}'`);
    return built;
  }
  const run = async () => {
    const d = await mkdtemp(join(tmpdir(), "migration-0156-"));
    await copyFile(join(MIGRATIONS_DIR, FILE), join(d, "9999-under-test.sql"));
    return migrate(conn, { dir: d });
  };

  it("fills a row for each distinct act, from what its entries state, and leaves the store as the schema makes it", async () => {
    const built = await before();
    expect(await objects()).toEqual([[0n, 0n]]);
    // An act of a job with several entries, one of which (a marker row) carries no author; an authored act; an act that
    // states nothing optional; an act whose entries state a value on only some of them.
    await entry(9001, 1, "2026-12-08 10:00:00.123", "coordinates", { job_run_id: "41" });
    await entry(9001, 2, "2026-12-08 10:00:00.123", "coordinates", { job_run_id: "41" });
    await entry(9002, 1, "2026-12-09 11:00:00", "app", { author: "'ada'", author_person_id: "1", reason: "'a correction'" });
    await entry(9002, 2, "2026-12-09 11:00:00", "app", { author: "'ada'", author_person_id: "NULL", reason: "''" });
    await entry(9003, 1, "2026-12-10 12:00:00", "reconcile");
    await entry(9004, 1, "2026-12-11 13:00:00", "shared_reference_marker", { author: "''" });
    expect(await run()).toEqual(["9999-under-test.sql"]);
    expect(await acts()).toEqual([
      [9001, "2026-12-08T10:00:00.123", null, null, "coordinates", null, 41],
      [9002, "2026-12-09T11:00:00.000", 1, "ada", "app", "a correction", null],
      [9003, "2026-12-10T12:00:00.000", null, null, "reconcile", null, null],
      [9004, "2026-12-11T13:00:00.000", null, null, "shared_reference_marker", null, null],
    ]);
    expect(await faults()).toEqual([]);
    expect(await comments()).toEqual(built);
    expect(await schemaDrift(conn)).toEqual([]);
  });

  it("makes no row for a store with no entries,", async () => {
    await before();
    expect(await run()).toEqual(["9999-under-test.sql"]);
    expect(await acts()).toEqual([]);
    expect(await objects()).toEqual([[1n, 1n]]);
  });

  it("fails, with nothing written, when the entries of an act state two different values", async () => {
    await before();
    await entry(9001, 1, "2026-12-08 10:00:00", "app");
    await entry(9002, 1, "2026-12-08 10:00:00", "app", { author: "'ada'" });
    await entry(9002, 2, "2026-12-08 10:00:00", "app", { author: "'bob'" });
    const old = await comments();
    await expect(run()).rejects.toThrow(/migration 9999-under-test.sql: .*change 9002 state two different values for the author, so no row of change was written/);
    // The runner rolled it back: no table, no view, no row, the old comments, and the migration not recorded.
    expect(await objects()).toEqual([[0n, 0n]]);
    expect(await comments()).toEqual(old);
    expect(await rows(conn, "SELECT count(*) FROM schema_migration WHERE name = '9999-under-test.sql'")).toEqual([[0n]]);
    await expect(conn.run("SELECT count(*) FROM change")).rejects.toThrow();
  });

  it("fails for two instants, two sources, two persons, two reasons and two job runs alike, naming each", async () => {
    await before();
    await entry(9001, 1, "2026-12-08 10:00:00", "app", { author_person_id: "1", reason: "'a'", job_run_id: "1" });
    await entry(9001, 2, "2026-12-08 10:00:01", "api", { author_person_id: "2", reason: "'b'", job_run_id: "2" });
    await expect(run()).rejects.toThrow(/the instant, the source, the person, the reason, the job run/);
    expect(await objects()).toEqual([[0n, 0n]]);
  });
});
