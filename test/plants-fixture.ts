import type { DuckDBConnection } from "@duckdb/node-api";
import { refreshPlantCommonNames } from "../src/plant-common-names.js";
import { insertCleanSample } from "./helpers.js";

/**
 * A small store of host plants for Nomenclature's Plants tab (beeline-dha8.1):
 * real-shaped names, synthetic ids and no people's names. Taxa:
 *
 * - Salix scouleri (species, 1), its genus Salix (10) and family Salicaceae (20)
 * - Symphyotrichum chilense (species, 2), Symphyotrichum (11), Asteraceae (21)
 * - Eriogonum umbellatum (species, 3), Eriogonum (12), Polygonaceae (22)
 * - Aster chilensis (5), an old name iNaturalist retired in favour of taxon 2
 * - Plantae (47126, iNaturalist's own id), at the top of every lineage, which
 *   is how the store tells that a taxon is a plant (inat_taxon_current.is_plant)
 *
 * The old plant list holds entries for Salix (a genus, so it covers Salix
 * scouleri from above) and for Symphyotrichum chilense itself, and none for
 * Eriogonum.
 */
export async function seedPlants(conn: DuckDBConnection) {
  await conn.run("INSERT INTO person (display_name) VALUES ('Collector')");
  const taxa: Array<[number, string, string, number, boolean, string | null, number[]]> = [
    [1, "Salix scouleri", "species", 10, true, "Scouler's willow", [1, 10, 20, 47126]],
    [10, "Salix", "genus", 20, true, null, [10, 20, 47126]],
    [20, "Salicaceae", "family", 30, true, null, [20, 47126]],
    [2, "Symphyotrichum chilense", "species", 10, true, "Pacific aster", [2, 11, 21, 47126]],
    [11, "Symphyotrichum", "genus", 20, true, null, [11, 21, 47126]],
    [21, "Asteraceae", "family", 30, true, null, [21, 47126]],
    [3, "Eriogonum umbellatum", "species", 10, true, "Sulphur-flower buckwheat", [3, 12, 22, 47126]],
    [12, "Eriogonum", "genus", 20, true, null, [12, 22, 47126]],
    [22, "Polygonaceae", "family", 30, true, null, [22, 47126]],
    [5, "Aster chilensis", "species", 10, false, null, [5, 11, 21, 47126]],
    [47126, "Plantae", "kingdom", 70, true, null, [47126]],
  ];
  for (const [id, name, rank, level, active, common, lineage] of taxa) {
    await conn.run("INSERT INTO inat_taxon (inat_taxon_id, name, rank, rank_level, is_active, preferred_common_name) VALUES ($1, $2, $3, $4, $5, $6)", [
      id,
      name,
      rank,
      level,
      active,
      common,
    ]);
    for (const [depth, ancestor] of lineage.entries()) await conn.run("INSERT INTO inat_taxon_ancestor VALUES ($1, $2, $3)", [id, ancestor, depth]);
  }
  await conn.run("INSERT INTO inat_taxon_replacement VALUES (5, 2)");

  // The old list's entries, as the lookup of each name came to them.
  const entry = async (scientific: string, rank: string, common: string, taxonId: number) => {
    const key = scientific.toLowerCase();
    await conn.run("INSERT INTO plant_list_entry (list_key, scientific_name, rank, common_name) VALUES ('old-beeline', $1, $2, $3)", [scientific, rank, common]);
    await conn.run("INSERT INTO plant_name_lookup (name_key, expected_rank, total_results, read_in_full) VALUES ($1, $2, 1, true)", [key, rank]);
    await conn.run("INSERT INTO plant_name_lookup_hit VALUES ($1, $2, $3, $4, $2, true, $4)", [key, rank, taxonId, scientific]);
  };
  await entry("Salix", "genus", "willow", 10);
  await entry("Symphyotrichum chilense", "species", "Chilean aster", 2);
  // A host name with no id, which the plant names job matched to Salix scouleri.
  await conn.run("INSERT INTO plant_name_lookup (name_key, expected_rank, total_results, read_in_full) VALUES ('salix scouleri', 'species', 1, true)");
  await conn.run("INSERT INTO plant_name_lookup_hit VALUES ('salix scouleri', 'species', 1, 'Salix scouleri', 'species', true, 'Salix scouleri')");

  const ids: Record<string, number> = {};
  const sample = async (key: string, hostId: string, name: string, rank = "'species'") => {
    ids[key] = await insertCleanSample(conn, { sample_number: `'${key}'`, host_inat_taxon_id: hostId, host_name_as_observed: name, host_rank: rank });
  };
  await sample("BYID", "1", "'Salix scouleri'");
  await sample("BYNAME", "NULL", "'Salix scouleri'");
  await sample("GENUS", "10", "'Salix'", "'genus'");
  await sample("OLDNAME", "5", "'Aster chilensis'");
  await sample("CURRENT", "2", "'Symphyotrichum chilense'");
  await sample("UNLISTED", "3", "'Eriogonum umbellatum'");
  // Not in the taxon cache at all: counted nowhere but in the sentence about samples left out.
  await sample("UNREAD", "99", "'Mystery plant'");
  await insertCleanSample(conn, { sample_number: "'NOHOST'", host_inat_taxon_id: "NULL", host_name_as_observed: "NULL", host_rank: "NULL" });
  await refreshPlantCommonNames(conn);
  return ids;
}
