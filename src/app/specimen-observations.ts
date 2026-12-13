import { sql, type Kysely } from "kysely";
import type { Database } from "../model.js";

/**
 * Which iNaturalist observations show which specimens (specimen_observation_link, beeline-l58q), asked for a few
 * specimens at a time. The views cover every observation the nightly fetched, and a filter on `specimen_id` cannot
 * be pushed below the window function that settles a number naming several specimens. So the question is narrowed
 * first: the observations whose value could name one of these specimens (a catalog number it has, its field number,
 * or that number with a museum's prefix) are found, and only those are matched, by `inat_id`, which the views
 * partition by.
 */
export async function linkedObservations(
  db: Kysely<Database>,
  specimenIds: readonly number[],
): Promise<Array<{ specimen_id: number; inat_id: number }>> {
  if (specimenIds.length === 0) return [];
  const ids = sql.join(specimenIds);
  const found = await sql<{ specimen_id: number; inat_id: bigint }>`
    WITH named AS (
      SELECT catalog_number AS value FROM specimen_catalog_number WHERE specimen_id IN (${ids})
      UNION
      SELECT field_number FROM specimen WHERE entity_id IN (${ids}) AND field_number IS NOT NULL
      UNION
      SELECT concat(f.museum_prefix, sp.field_number)
      FROM specimen sp CROSS JOIN specimen_number_field f
      WHERE sp.entity_id IN (${ids}) AND sp.field_number IS NOT NULL AND f.museum_prefix IS NOT NULL
    ),
    near AS (
      SELECT DISTINCT inat_id FROM specimen_observation WHERE value IN (SELECT value FROM named)
    )
    SELECT DISTINCT specimen_id, inat_id
    FROM specimen_observation_link
    WHERE inat_id IN (SELECT inat_id FROM near) AND specimen_id IN (${ids})
    ORDER BY specimen_id, inat_id`.execute(db);
  return found.rows.map((r) => ({ specimen_id: Number(r.specimen_id), inat_id: Number(r.inat_id) }));
}
