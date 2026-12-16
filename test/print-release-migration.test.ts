import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { createMemoryDb, insertCleanSample, rows, SETTLED_SEASON } from "./helpers.js";

/**
 * migrations/0111 brings a deployed store to the schema's release for
 * printing (beeline-3vs.7): the event table and the record of what the county
 * stamp has looked at, the views over them, and the views that read those.
 * Checked by making the store as it was and migrating it.
 */

const FILE = "0111-settled-samples-print-once-released.sql";
const VIEWS = [
  "settled_sample",
  "settled_unreleased_sample",
  "sample_print_release",
  "sample_follows_point",
  "sample_awaiting_place",
  "pending_print_sample",
  "sample_labels_waiting",
  "sample_coordinate_limit",
  "sample_mint_free_link",
  "sample_place_disagreement",
];
const TABLES = ["sample_print_release_event", "sample_place_stamped"];

// Migration 0133 (beeline-glt4) restates the comments of two of these views, so a store migrated by 0111 alone no
// longer equals the schema: the two run together, as a deployed store ran them.
const LATER = "0133-a-bc-samples-county-follows-its-regional-district.sql";

// Migration 0136 (beeline-3vs.10) restates pending_print_sample and sample_labels_waiting again. Its tables are
// in this store already (asBefore leaves them), so only its views run, last.
const LAST = "0136-additional-specimens.sql";

// Migration 0153 (beeline-h35m) restates print_scope_sample, which 0111's text restates too, so its view runs after
// them: the store here has its new views already, so only that statement is taken.
const PRINT_QUEUE = "0153-print-queue-samples.sql";

async function onlyThisMigration(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "migration-0111-"));
  await copyFile(join(MIGRATIONS_DIR, FILE), join(dir, "9997-under-test.sql"));
  await copyFile(join(MIGRATIONS_DIR, LATER), join(dir, "9998-under-test-later.sql"));
  const last = await readFile(join(MIGRATIONS_DIR, LAST), "utf8");
  await writeFile(join(dir, "9999-under-test-last.sql"), last.slice(last.indexOf("CREATE OR REPLACE VIEW")));
  const queue = await readFile(join(MIGRATIONS_DIR, PRINT_QUEUE), "utf8");
  await writeFile(
    join(dir, "99999-under-test-queue.sql"),
    queue.slice(queue.indexOf("CREATE OR REPLACE VIEW print_scope_sample"), queue.indexOf("-- A person's queued samples")),
  );
  return dir;
}

// The definition and the comment of each view; the columns and comments of each table.
const definitions = async (conn: DuckDBConnection) =>
  rows(conn, `SELECT view_name, sql, comment FROM duckdb_views() WHERE view_name IN (${VIEWS.map((v) => `'${v}'`).join(", ")}) ORDER BY 1`);
const columns = async (conn: DuckDBConnection) =>
  rows(
    conn,
    `SELECT c.table_name, c.column_name, c.data_type, c.is_nullable, d.comment
     FROM information_schema.columns c
     LEFT JOIN duckdb_columns() d ON d.table_name = c.table_name AND d.column_name = c.column_name
     WHERE c.table_name IN (${TABLES.map((t) => `'${t}'`).join(", ")}) ORDER BY c.table_name, c.ordinal_position`,
  );
const tableComments = async (conn: DuckDBConnection) =>
  rows(conn, `SELECT table_name, comment FROM duckdb_tables() WHERE table_name IN (${TABLES.map((t) => `'${t}'`).join(", ")}) ORDER BY 1`);

/**
 * The store as a deployed one was before the migration: the views read
 * `settled_sample`, a sample entered in Beeline or released is offered to an
 * observation, and the tables and the new views do not exist.
 */
async function asBefore(conn: DuckDBConnection): Promise<void> {
  const migration = await readFile(join(MIGRATIONS_DIR, FILE), "utf8");
  const views = migration
    .slice(migration.indexOf("CREATE OR REPLACE VIEW pending_print_sample"))
    .replaceAll("settled_unreleased_sample", "settled_sample")
    .replace(/\n\s*AND NOT EXISTS \(SELECT 1 FROM sample_awaiting_place w WHERE w\.sample_id = s\.entity_id\)/, "")
    .replace(/\n\s*AND NOT EXISTS \(SELECT 1 FROM sample_entry e WHERE e\.sample_id = m\.sample_id\)/, "")
    .replace(/\n\s*AND NOT EXISTS \(SELECT 1 FROM sample_print_release r WHERE r\.sample_id = m\.sample_id\)/, "");
  await conn.run(views);
  await conn.run(`COMMENT ON VIEW settled_sample IS 'Samples from a settled season; nothing of theirs is printed.'`);
  // 0133's view did not exist either.
  await conn.run(`DROP VIEW sample_county_follows_district`);
  await conn.run(`DROP VIEW sample_district_point`);
  // 0136's new view did not exist either.
  await conn.run(`DROP VIEW sample_awaiting_place_pending`);
  for (const view of ["sample_awaiting_place", "sample_follows_point", "settled_unreleased_sample", "sample_print_release"]) await conn.run(`DROP VIEW ${view}`);
  for (const table of ["sample_place_stamped", "sample_print_release_event"]) await conn.run(`DROP TABLE ${table}`);
}

describe("migration 0111: a settled sample prints once staff have released it", () => {
  it("leaves a deployed store as the schema makes it, comments included, and a released sample then prints", async () => {
    const { conn } = await createMemoryDb();
    const built = { views: await definitions(conn), columns: await columns(conn), tables: await tableComments(conn) };
    await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Ash')`);
    const sample = await insertCleanSample(conn, {
      kind: "'trap'",
      date_start: `DATE '${SETTLED_SEASON}-07-14'`,
      date_end: `DATE '${SETTLED_SEASON}-07-14'`,
    });

    await asBefore(conn);
    expect(await definitions(conn)).not.toEqual(built.views);
    expect(await rows(conn, "SELECT sample_id FROM pending_print_sample")).toEqual([]);

    expect(await migrate(conn, { dir: await onlyThisMigration() })).toEqual(["9997-under-test.sql", "9998-under-test-later.sql", "9999-under-test-last.sql", "99999-under-test-queue.sql"]);
    expect(await definitions(conn)).toEqual(built.views);
    expect(await columns(conn)).toEqual(built.columns);
    expect(await tableComments(conn)).toEqual(built.tables);
    expect(await schemaDrift(conn)).toEqual([]);
    // Nothing is released by the migration itself.
    expect(await rows(conn, "SELECT count(*) FROM sample_print_release_event")).toEqual([[0n]]);
    expect(await rows(conn, "SELECT sample_id FROM pending_print_sample")).toEqual([]);
    // A settled sample with an observation, and an entered settled sample with no release, wait for a release and are not pending.
    const observed = await insertCleanSample(conn, {
      sample_number: "'7'",
      kind: "'trap'",
      inat_observation_id: "910011",
      date_start: `DATE '${SETTLED_SEASON}-07-14'`,
      date_end: `DATE '${SETTLED_SEASON}-07-14'`,
    });
    const entered = await insertCleanSample(conn, {
      sample_number: "'8'",
      kind: "'trap'",
      date_start: `DATE '${SETTLED_SEASON}-07-14'`,
      date_end: `DATE '${SETTLED_SEASON}-07-14'`,
    });
    await conn.run(`INSERT INTO sample_entry (sample_id) VALUES (${entered})`);
    const pendingIds = async () => (await rows(conn, "SELECT sample_id FROM pending_print_sample ORDER BY sample_id")).map(([id]) => id);
    expect(await pendingIds()).not.toContain(observed);
    expect(await pendingIds()).not.toContain(entered);
    // A release prints at once for a sample that does not follow its point (no observation, not entered).
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${sample}, 'release')`);
    expect(await rows(conn, "SELECT sample_id, pending_count FROM pending_print_sample")).toEqual([[sample, 3]]);
    // And a later withdrawal takes it back.
    await conn.run(`INSERT INTO sample_print_release_event (sample_id, action) VALUES (${sample}, 'withdraw')`);
    expect(await rows(conn, "SELECT sample_id FROM pending_print_sample")).toEqual([]);
  });
});
