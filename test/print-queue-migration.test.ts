import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";

/**
 * migrations/0152 brings a deployed store to the print queue (beeline-h35m):
 * two tables, three views, and print_scope_reprint restated. Checked by
 * making the store as it was, with a reprint request waiting, and migrating it.
 */

const FILE = "0152-print-queue.sql";
// 0153 changes four of the comments 0152 wrote and restates print_scope_sample, so the store is only as the schema
// makes it once both have run (test/print-queue-samples-migration.test.ts holds 0153 on its own).
const AFTER = "0153-print-queue-samples.sql";
const VIEWS = ["reprint_queue_person", "pending_reprint_queue", "print_scope_reprint", "print_queue", "print_run_all_to_person", "print_run_kept_by_printer", "specimen_label"];
const TABLES = ["print_queue_event", "print_run_person"];

const definitions = async (conn: DuckDBConnection) =>
  rows(conn, `SELECT view_name, comment FROM duckdb_views() WHERE view_name IN (${VIEWS.map((v) => `'${v}'`).join(", ")}) ORDER BY 1`);
const columns = async (conn: DuckDBConnection) =>
  rows(
    conn,
    `SELECT c.table_name, c.column_name, c.data_type, c.is_nullable, d.comment
     FROM information_schema.columns c
     LEFT JOIN duckdb_columns() d ON d.table_name = c.table_name AND d.column_name = c.column_name
     WHERE c.table_name IN (${TABLES.map((t) => `'${t}'`).join(", ")}) ORDER BY c.table_name, c.ordinal_position`,
  );
const runComments = async (conn: DuckDBConnection) =>
  rows(conn, `SELECT column_name, comment FROM duckdb_columns() WHERE table_name = 'print_run' AND column_name IN ('atlas_id', 'mailed_by') ORDER BY 1`);
const tableComments = async (conn: DuckDBConnection) =>
  rows(conn, `SELECT table_name, comment FROM duckdb_tables() WHERE table_name IN (${TABLES.map((t) => `'${t}'`).join(", ")}) ORDER BY 1`);

describe("migration 0152: a person's print queue", () => {
  it("leaves a deployed store as the schema makes it, comments included, and every waiting reprint stays in the program's run", async () => {
    const { conn } = await createMemoryDb();
    const built = { runs: await runComments(conn), views: await definitions(conn), columns: await columns(conn), tables: await tableComments(conn) };
    await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Ash')`);
    const sample = await insertCleanSample(conn, { specimen_count: "1" });
    await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '25000001')`);
    await conn.run(
      `INSERT INTO reprint_request (specimen_id, requested_by, requested_at)
       SELECT sp.entity_id, (SELECT min(entity_id) FROM person), now() FROM specimen sp`,
    );

    // The store as it was: none of the new objects, and print_scope_reprint as the schema had it.
    await conn.run(`CREATE OR REPLACE VIEW specimen_label AS
      SELECT pl.specimen_id, pl.print_run_id, pl.sheet, pl.cell, pl.number_text, s.state, r.prepared_at, r.approved_at, r.printed_at,
             r.mailed_at, r.canceled_at, (rp.specimen_id IS NOT NULL) AS reprint
      FROM printed_label pl JOIN print_run r ON r.entity_id = pl.print_run_id JOIN print_run_state s ON s.print_run_id = r.entity_id
      LEFT JOIN printed_label_reprint rp ON rp.print_run_id = pl.print_run_id AND rp.specimen_id = pl.specimen_id`);
    await conn.run(`COMMENT ON VIEW specimen_label IS 'old'`);
    await conn.run(`COMMENT ON COLUMN print_run.atlas_id IS 'old'`);
    await conn.run(`COMMENT ON COLUMN print_run.mailed_by IS 'old'`);
    for (const view of ["print_queue_sample", "sample_queue_person", "print_run_all_to_person", "print_run_kept_by_printer", "print_queue", "pending_reprint_queue", "print_scope_reprint", "reprint_queue_person"]) await conn.run(`DROP VIEW ${view}`);
    for (const table of ["print_run_person", "print_queue_event"]) await conn.run(`DROP TABLE ${table}`);
    await conn.run(`CREATE VIEW print_scope_reprint AS
      SELECT p.* FROM printable_reprint p
      LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
      LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
      WHERE ap.atlas_id IS NULL`);
    await conn.run(`COMMENT ON VIEW print_scope_reprint IS 'old'`);
    await conn.run(`CREATE OR REPLACE VIEW print_scope_sample AS
      SELECT p.sample_id, p.pending_count, p.additional_count FROM pending_print_sample p
      LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
      LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
      WHERE ap.atlas_id IS NULL`);
    expect(await definitions(conn)).not.toEqual(built.views);
    expect(await rows(conn, "SELECT count(*) FROM print_scope_reprint")).toEqual([[1n]]);

    const dir = await mkdtemp(join(tmpdir(), "migration-0152-"));
    await copyFile(join(MIGRATIONS_DIR, FILE), join(dir, "9998-under-test.sql"));
    await copyFile(join(MIGRATIONS_DIR, AFTER), join(dir, "9999-under-test.sql"));
    expect(await migrate(conn, { dir })).toEqual(["9998-under-test.sql", "9999-under-test.sql"]);

    expect(await definitions(conn)).toEqual(built.views);
    expect(await runComments(conn)).toEqual(built.runs);
    expect(await columns(conn)).toEqual(built.columns);
    expect(await tableComments(conn)).toEqual(built.tables);
    expect(await schemaDrift(conn)).toEqual([]);
    // Nothing is backfilled: the waiting reprint is in no queue, so the program's run still takes it.
    expect(await rows(conn, "SELECT count(*) FROM print_queue_event")).toEqual([[0n]]);
    expect(await rows(conn, "SELECT count(*) FROM print_scope_reprint")).toEqual([[1n]]);
    expect(await rows(conn, "SELECT count(*) FROM print_queue")).toEqual([[0n]]);
    // And a person's run can be recorded.
    await conn.run(`INSERT INTO print_run (prepared_by) SELECT min(entity_id) FROM person`);
    await conn.run(`INSERT INTO print_run_person (print_run_id, person_id) SELECT max(entity_id), (SELECT min(entity_id) FROM person) FROM print_run`);
  });
});
