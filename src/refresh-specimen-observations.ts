import type { DuckDBConnection } from "@duckdb/node-api";

/**
 * Refreshing the stored matching of photos of pinned specimens
 * (beeline-l58q.1): `specimen_observation`, `specimen_observation_link` and
 * `specimen_observation_unlinked` (schema/061) from the views that define them
 * (`*_definition`, schema/180). The same arrangement as `observation_field`
 * and `observation_current_fields` (src/refresh-observation-fields.ts), for
 * the same reason: the definitions cost 18, 48 and 107 ms on production's
 * store of 2026-12-12 with two threads, and the specimen page, Your bees and
 * the front page would each pay that on every request.
 *
 * Each table is brought level by MERGE and not by deleting every row and
 * inserting them again: in DuckDB a rewrite made while a read transaction is
 * open leaves space that no checkpoint frees (beeline-pw1q.1, and the account
 * in refreshObservationFields). Only rows that differ are written, compared
 * as whole rows by position, so a column added to a definition goes last in
 * its table as well.
 *
 * The order matters: the link definition reads the stored observations, and
 * the unlinked definition reads the stored links.
 *
 * Called inside every specimen-field run's transaction, before it commits,
 * and once at the end of the nightly and the weekly sweep, after promotion,
 * which makes specimens, and the steps that change collectors, atlases and
 * iNaturalist accounts. The Ecdysis fetch, which writes catalog numbers, runs
 * at 3am, after the 2am nightly, so a catalog number Ecdysis reports reaches
 * the links the next night. So does a change made in the app during the day (a
 * staff edit to a sample's collectors, say). That is acceptable while only photos depend on them:
 * nothing printed or exported does yet.
 */
export async function refreshSpecimenObservationMatches(
  conn: DuckDBConnection,
  opts: { transaction?: boolean } = {},
): Promise<{ observations: number; links: number; unlinked: number; unlinkedObservations: number }> {
  if (!opts.transaction) return refreshTables(conn);
  // The three statements are one change: a page that read between them could
  // see a link gone and its unlinked reason not yet written, and a failure
  // halfway would leave it so until the next refresh. A caller already in a
  // transaction (a specimen-field run) leaves this off and commits with its
  // own, never nested.
  await conn.run("BEGIN TRANSACTION");
  try {
    const counts = await refreshTables(conn);
    await conn.run("COMMIT");
    return counts;
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
}

async function refreshTables(conn: DuckDBConnection): Promise<{ observations: number; links: number; unlinked: number; unlinkedObservations: number }> {
  await conn.run(
    `MERGE INTO specimen_observation t USING specimen_observation_definition s
       ON t.inat_id = s.inat_id AND t.field_id = s.field_id
     WHEN MATCHED AND t IS DISTINCT FROM s THEN UPDATE SET *
     WHEN NOT MATCHED THEN INSERT *
     WHEN NOT MATCHED BY SOURCE THEN DELETE`,
  );
  await conn.run(
    `MERGE INTO specimen_observation_link t USING specimen_observation_link_definition s
       ON t.inat_id = s.inat_id AND t.specimen_id = s.specimen_id
     WHEN MATCHED AND t IS DISTINCT FROM s THEN UPDATE SET *
     WHEN NOT MATCHED THEN INSERT *
     WHEN NOT MATCHED BY SOURCE THEN DELETE`,
  );
  await conn.run(
    `MERGE INTO specimen_observation_unlinked t USING specimen_observation_unlinked_definition s
       ON t.inat_id = s.inat_id AND t.field_id = s.field_id
     WHEN MATCHED AND t IS DISTINCT FROM s THEN UPDATE SET *
     WHEN NOT MATCHED THEN INSERT *
     WHEN NOT MATCHED BY SOURCE THEN DELETE`,
  );
  const count = async (table: string) =>
    Number(((await (await conn.run(`SELECT count(*) FROM ${table}`)).getRows()) as [[bigint | number]])[0][0]);
  return {
    observations: await count("specimen_observation"),
    links: await count("specimen_observation_link"),
    unlinked: await count("specimen_observation_unlinked"),
    // An observation whose two fields name different specimens has a row for each field.
    unlinkedObservations: Number(
      ((await (await conn.run(`SELECT count(DISTINCT inat_id) FROM specimen_observation_unlinked`)).getRows()) as [[bigint | number]])[0][0],
    ),
  };
}
