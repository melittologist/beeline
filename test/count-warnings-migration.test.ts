import { copyFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { migrate, MIGRATIONS_DIR, schemaDrift } from "../src/migrate.js";
import { createMemoryDb, insertCleanSample, rows } from "./helpers.js";

/**
 * migrations/0130 brings a deployed store's two count warnings to the schema's
 * (beeline-n4tb). Checked by putting the two views back as the store had them,
 * migrating, and comparing with a store built from the schema.
 */

const stored = (conn: DuckDBConnection) =>
  rows(
    conn,
    `SELECT view_name, sql, comment FROM duckdb_views()
     WHERE view_name IN ('qc_rule_count_mismatch', 'qc_rule_count_below_printed') AND NOT internal ORDER BY view_name`,
  );

it("replaces the two views as the schema makes them, comments included, and they say the new things", async () => {
  const { conn: built } = await createMemoryDb();
  const want = await stored(built);
  expect(want).toHaveLength(2);

  const { conn } = await createMemoryDb();
  await conn.run(`CREATE OR REPLACE VIEW qc_rule_count_mismatch AS
    SELECT s.entity_id AS sample_id, CAST(NULL AS INTEGER) AS specimen_id, 'count_mismatch' AS rule_name,
           concat('observation says ', f.specimen_count_raw, ' but sample count is ', s.specimen_count) AS details
    FROM sample s JOIN observation_field f ON f.inat_id = s.inat_observation_id
    WHERE try_cast(f.specimen_count_raw AS INTEGER) IS DISTINCT FROM s.specimen_count`);
  await conn.run(`CREATE OR REPLACE VIEW qc_rule_count_below_printed AS
    SELECT s.entity_id AS sample_id, CAST(NULL AS INTEGER) AS specimen_id, 'count_below_printed' AS rule_name,
           concat(printed.n, ' specimens printed but count is ', s.specimen_count) AS details
    FROM sample s JOIN (SELECT sample_id, count(*) AS n FROM individuated_specimen GROUP BY sample_id) printed ON printed.sample_id = s.entity_id
    WHERE printed.n > s.specimen_count`);
  expect(await stored(conn)).not.toEqual(want);

  const dir = await mkdtemp(join(tmpdir(), "migration-0130-"));
  await copyFile(join(MIGRATIONS_DIR, "0130-count-warnings-name-their-case.sql"), join(dir, "9999-under-test.sql"));
  expect(await migrate(conn, { dir })).toEqual(["9999-under-test.sql"]);
  expect(await stored(conn)).toEqual(want);
  expect(await schemaDrift(conn)).toEqual([]);

  // And the migrated views work, through qc_finding, which reads them.
  await conn.run("INSERT INTO person (display_name) VALUES ('Ada Ash')");
  await conn.run(`INSERT INTO observation_field (inat_id, user_id, sample_number_raw, specimen_count_raw) VALUES (7, 1, '1', '0')`);
  const id = await insertCleanSample(conn, { inat_observation_id: "7", specimen_count: "3" });
  expect(await rows(conn, `SELECT details FROM qc_finding WHERE sample_id = ${id} AND rule_name = 'count_mismatch'`)).toEqual([
    ["The observation says 0 specimens, but this sample has 3. If that's not right, please put the number back on the observation."],
  ]);
});
