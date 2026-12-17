import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";

/**
 * migrations/0153 brings a store that has run 0152 to the print queue for
 * samples (beeline-h35m, part 2): two views, print_scope_sample restated,
 * four comments. Checked by making the store as 0152 left it, with a pending
 * sample in it, and migrating it.
 */

const FILE = "0153-print-queue-samples.sql";
const VIEWS = ["sample_queue_person", "print_queue_sample", "print_scope_sample"];

const definitions = async (conn: DuckDBConnection) =>
  rows(conn, `SELECT view_name, comment FROM duckdb_views() WHERE view_name IN (${VIEWS.map((v) => `'${v}'`).join(", ")}) ORDER BY 1`);
const comments = async (conn: DuckDBConnection) =>
  rows(
    conn,
    `SELECT 'column' AS kind, table_name, column_name, comment FROM duckdb_columns()
       WHERE (table_name, column_name) IN (('print_run_person', 'print_run_id'), ('print_queue_event', 'sample_id'))
     UNION ALL SELECT 'table', table_name, '', comment FROM duckdb_tables() WHERE table_name IN ('print_run_person', 'print_queue_event')
     ORDER BY 1, 2, 3`,
  );

describe("migration 0153: a sample's labels in a print queue", () => {
  it("leaves a store as the schema makes it, and a pending sample stays in the program's run", async () => {
    const { conn } = await createMemoryDb();
    const built = { views: await definitions(conn), comments: await comments(conn) };
    await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Ash')`);
    await insertCleanSample(conn, { specimen_count: "2" });

    // The store as 0152 left it.
    await conn.run(`DROP VIEW print_queue_sample`);
    await conn.run(`CREATE OR REPLACE VIEW print_scope_sample AS
      SELECT p.sample_id, p.pending_count, p.additional_count FROM pending_print_sample p
      LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
      LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
      WHERE ap.atlas_id IS NULL`);
    await conn.run(`COMMENT ON VIEW print_scope_sample IS 'old'`);
    await conn.run(`DROP VIEW sample_queue_person`);
    await conn.run(`COMMENT ON TABLE print_run_person IS 'old'`);
    await conn.run(`COMMENT ON COLUMN print_run_person.print_run_id IS 'old'`);
    await conn.run(`COMMENT ON TABLE print_queue_event IS 'old'`);
    await conn.run(`COMMENT ON COLUMN print_queue_event.sample_id IS 'old'`);
    expect(await definitions(conn)).not.toEqual(built.views);
    expect(await comments(conn)).not.toEqual(built.comments);
    expect(await rows(conn, "SELECT count(*) FROM print_scope_sample")).toEqual([[1n]]);

    const dir = await mkdtemp(join(tmpdir(), "migration-0153-"));
    await copyFile(join(MIGRATIONS_DIR, FILE), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9999-under-test.sql"]);

    expect(await definitions(conn)).toEqual(built.views);
    expect(await comments(conn)).toEqual(built.comments);
    expect(await schemaDrift(conn)).toEqual([]);
    // Nothing is backfilled: the pending sample is in no queue, so the program's run still takes it.
    expect(await rows(conn, "SELECT count(*) FROM print_queue_event")).toEqual([[0n]]);
    expect(await rows(conn, "SELECT count(*) FROM sample_queue_person")).toEqual([[0n]]);
    expect(await rows(conn, "SELECT count(*) FROM print_scope_sample")).toEqual([[1n]]);
    expect(await rows(conn, "SELECT count(*) FROM print_queue_sample")).toEqual([[0n]]);
  });
});
