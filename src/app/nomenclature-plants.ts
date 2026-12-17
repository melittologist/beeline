import { sql, type Kysely } from "kysely";
import type { Database } from "../model.js";
import { nearTrapSql } from "../trap-method.js";
import { likeContains } from "./like-pattern.js";
import { NOMENCLATURE, PAGE_SIZE } from "./taxonomy.js";

/**
 * Nomenclature's Plants tab (beeline-dha8.1): every plant taxon that samples
 * name as their floral host, one row each, and whether old Beeline's plant
 * list covers it. Read by everyone signed in, like the Animals tab: it shows
 * names and counts, never a place or a person.
 *
 * A sample's host is read through `sample_host` (schema/116), which resolves
 * the host by its id or, with no id, by its name, and follows a retired taxon
 * to the one that replaced it (docs/architecture/plant-taxa.md, "What a host
 * is today"). The rows are grouped by that current taxon, so a host stored as
 * a retired id counts under its replacement. A sample whose host has no
 * current taxon (split, retired, pending, absent), or that `sample_host` has
 * no row for, has no row here and is counted in `leftOut`.
 */

export const PLANTS_TAB = `${NOMENCLATURE}/plants`;

export interface PlantsQuery {
  /** Part of a scientific name, family or common name, any case. */
  search: string;
  page: number;
}

export function parsePlantsQuery(params: URLSearchParams): PlantsQuery {
  const page = Number(params.get("page") ?? "1");
  return { search: (params.get("q") ?? "").trim(), page: Number.isInteger(page) && page >= 1 ? page : 1 };
}

export function plantsHref(query: PlantsQuery, overrides: Partial<PlantsQuery> = {}): string {
  const q = { ...query, ...overrides };
  const params = new URLSearchParams();
  if (q.search !== "") params.set("q", q.search);
  if (q.page > 1) params.set("page", String(q.page));
  const s = params.toString();
  return s === "" ? PLANTS_TAB : `${PLANTS_TAB}?${s}`;
}

/** How the old plant list stands against a taxon: its own entry (depth 0), or a coarser entry above it. */
/** `rank` is the rank iNaturalist gives the entry's current taxon, which says whether the entry's name is set in italics. */
export type ListCover = { entry: string; rank: string; depth: number } | null;

export interface PlantRow {
  taxonId: number;
  scientificName: string;
  rank: string;
  family: string | null;
  commonName: string | null;
  samples: number;
  list: ListCover;
}

export interface PlantList {
  rows: PlantRow[];
  /** Rows matching the search. */
  total: number;
  page: number;
  pages: number;
  /** Samples with a floral host that no row counts: the host has no current taxon, the cache does not hold it, or it is not a plant. */
  leftOut: number;
}

/**
 * Whether a `sample_host` row is counted: its host has a current taxon that
 * is a plant, and the sample was not collected with a trap, whose plant is a
 * plant near the trap and never a floral host (src/trap-method.ts,
 * beeline-vjqy).
 */
const countedHost = sql<boolean>`h.current_taxon_id IS NOT NULL AND n.is_plant AND NOT ${sql.raw(nearTrapSql("h.sample_id"))}`;

/** The samples of each current host taxon, with the name the page shows it by. */
function hosted(db: Kysely<Database>, search: string) {
  let q = db
    .selectFrom("sample_host as h")
    .innerJoin("inat_taxon_current_named as n", "n.inat_taxon_id", "h.current_taxon_id")
    .select(["n.inat_taxon_id", "n.name", "n.rank", "n.family_name", "n.common_name"])
    .select(sql<number | bigint>`count(*)`.as("samples"))
    .where(countedHost)
    .groupBy(["n.inat_taxon_id", "n.name", "n.rank", "n.family_name", "n.common_name"]);
  if (search !== "") {
    q = q.where(
      sql<boolean>`(${likeContains(sql`lower(n.name)`, search)}
        OR ${likeContains(sql`lower(coalesce(n.family_name, ''))`, search)}
        OR ${likeContains(sql`lower(coalesce(n.common_name, ''))`, search)})`,
    );
  }
  return q;
}

/**
 * The nearest old-list entry for each taxon given: the taxon's own, or one
 * above it in its lineage. An entry is found as the common-name view finds it
 * (schema/114): through the entry's current taxon, so an entry written with a
 * name iNaturalist has since replaced still covers the replacement. It is not
 * `plant_common_name_cache.list_entry`, which says only where a *name* came
 * from: iNaturalist's name wins over a coarser entry's, so that column is
 * empty for a species the list covers through its genus.
 */
async function listCover(db: Kysely<Database>, ids: number[]): Promise<Map<number, NonNullable<ListCover>>> {
  const cover = new Map<number, NonNullable<ListCover>>();
  if (ids.length === 0) return cover;
  const result = await sql<{ taxon_id: number | bigint; entry: string; rank: string | null; depth: number | bigint }>`
    SELECT taxon_id, entry, rank, depth FROM (
      SELECT a.inat_taxon_id AS taxon_id, t.scientific_name AS entry, entry_taxon.rank, a.depth,
             row_number() OVER (PARTITION BY a.inat_taxon_id
                                ORDER BY a.depth, t.stored_taxon_id IS DISTINCT FROM t.current_taxon_id, t.list_key, t.scientific_name) AS place
      FROM inat_taxon_ancestor a
      LEFT JOIN inat_taxon_current ancestor_now ON ancestor_now.inat_taxon_id = a.ancestor_id
      JOIN (SELECT l.list_key, l.scientific_name, l.inat_taxon_id AS stored_taxon_id,
                   CASE WHEN e.inat_taxon_id IS NULL THEN l.inat_taxon_id ELSE e.current_taxon_id END AS current_taxon_id
            FROM plant_list_entry_taxon l
            LEFT JOIN inat_taxon_current e ON e.inat_taxon_id = l.inat_taxon_id
            WHERE l.inat_taxon_id IS NOT NULL) t
        ON t.current_taxon_id = CASE WHEN ancestor_now.inat_taxon_id IS NULL THEN a.ancestor_id ELSE ancestor_now.current_taxon_id END
      LEFT JOIN inat_taxon entry_taxon ON entry_taxon.inat_taxon_id = t.current_taxon_id
      WHERE a.inat_taxon_id IN (${sql.join(ids.map((id) => sql`${id}`))})
    ) WHERE place = 1`.execute(db);
  for (const r of result.rows) cover.set(Number(r.taxon_id), { entry: r.entry, rank: r.rank ?? "", depth: Number(r.depth) });
  return cover;
}

export async function listPlants(db: Kysely<Database>, query: PlantsQuery): Promise<PlantList> {
  const counted = await db
    .selectFrom(hosted(db, query.search).as("m"))
    .select((eb) => eb.fn.countAll<number | bigint>().as("n"))
    .executeTakeFirst();
  const total = Number(counted?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(query.page, pages);
  const found = await hosted(db, query.search)
    .orderBy("n.name")
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE)
    .execute();
  const cover = await listCover(db, found.map((r) => Number(r.inat_taxon_id)));

  const withHost = await sql<{ n: number | bigint }>`
    SELECT count(*) AS n FROM sample s
    WHERE (s.host_inat_taxon_id IS NOT NULL OR trim(coalesce(s.host_name_as_observed, '')) <> '')
      AND NOT ${sql.raw(nearTrapSql("s.entity_id"))}`.execute(db);
  const read = await db
    .selectFrom("sample_host as h")
    .innerJoin("inat_taxon_current_named as n", "n.inat_taxon_id", "h.current_taxon_id")
    .select((eb) => eb.fn.countAll<number | bigint>().as("n"))
    .where(countedHost)
    .executeTakeFirst();
  const leftOut = Number(withHost.rows[0]?.n ?? 0) - Number(read?.n ?? 0);

  return {
    rows: found.map((r) => ({
      taxonId: Number(r.inat_taxon_id),
      scientificName: r.name,
      rank: r.rank,
      family: r.family_name,
      commonName: r.common_name,
      samples: Number(r.samples),
      list: cover.get(Number(r.inat_taxon_id)) ?? null,
    })),
    total,
    page,
    pages,
    leftOut: Math.max(0, leftOut),
  };
}
