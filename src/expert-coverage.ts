import { sql, type Kysely } from "kysely";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Database } from "./model.js";

/**
 * Keeping expert_coverage level with its definition (beeline-jwjf; the table is schema/109, the definition
 * expert_coverage_rule and the check expert_coverage_stale schema/181). The table holds every node each live node mark
 * covers, so a page that asks whether a determination counts as an expert's does not walk the tree.
 *
 * Brought level by MERGE and not by deleting every row and inserting them again: in DuckDB a rewrite made while a read
 * transaction is open leaves space that no checkpoint frees (beeline-pw1q.1). Only the rows that differ are written.
 *
 * Call it in the same transaction as any change to a mark (src/expert-determiners.ts), and wherever the tree changes: a
 * node created, adopted or filed (src/file-animals.ts, src/adopt-ecdysis.ts, src/taxon-curation.ts) and the build and
 * reseed of a store. The nightly job checks the table against its definition and rebuilds it where they differ, so a
 * writer that forgets shows up there.
 */
export const REBUILD_EXPERT_COVERAGE_SQL = `MERGE INTO expert_coverage t USING expert_coverage_rule s
  ON t.person_id = s.person_id AND t.animal_id = s.animal_id
WHEN NOT MATCHED THEN INSERT (person_id, animal_id) VALUES (s.person_id, s.animal_id)
WHEN NOT MATCHED BY SOURCE THEN DELETE`;

/** Rebuild the table on a connection, inside whatever transaction the connection is in. */
export async function rebuildExpertCoverage(conn: DuckDBConnection): Promise<void> {
  await conn.run(REBUILD_EXPERT_COVERAGE_SQL);
}

/** The same, through Kysely, for the writer that holds a transaction of its own. */
export async function rebuildExpertCoverageIn(db: Kysely<Database>): Promise<void> {
  await sql.raw(REBUILD_EXPERT_COVERAGE_SQL).execute(db);
}

/** How many rows differ between the table and its definition. */
export async function expertCoverageStaleCount(conn: DuckDBConnection): Promise<number> {
  const [[n]] = (await (await conn.run("SELECT count(*) FROM expert_coverage_stale")).getRows()) as [[bigint | number]];
  return Number(n);
}

/**
 * The nightly check: where the table differs from its definition, say how many rows and rebuild it. Nothing fails: the
 * table is derived, and the rebuild repairs it; the message tells the person reading the run that a writer forgot.
 * Returns null where the table was level.
 */
export async function checkExpertCoverage(conn: DuckDBConnection): Promise<string | null> {
  const stale = await expertCoverageStaleCount(conn);
  if (stale === 0) return null;
  await rebuildExpertCoverage(conn);
  return `expert coverage was out of step in ${stale} row(s) and has been rebuilt`;
}
