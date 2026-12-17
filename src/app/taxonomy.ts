import { sql, type Kysely } from "kysely";
import type { AnimalEcdysisStanding, Database, CurationKind } from "../model.js";
import { ALL, toCsv } from "./listings.js";

/**
 * The curated taxonomy, as a page anyone signed in can read (beeline-45v.5).
 *
 * `animal` is the tree every determination points into, and animal_ecdysis
 * (schema/118) says how each node stands against Ecdysis's thesaurus
 * (beeline-7gob; ITIS until 2026-10-23). Two screens read them:
 * one node — where it is filed, how it stands, what is filed below it — and a
 * flat list of the nodes matching a name or a standing, which is the worklist
 * the curation layer (beeline-45v.1) grows into.
 *
 * A node is addressed by rank and name, never by entity_id: that is a
 * per-store sequence draw a rebuild redraws, and (rank, scientific_name) is
 * the table's own unique key. The name alone is not a key — the dev store
 * holds Lasioglossum (Lasioglossum) as both a subgenus and a species.
 */

export const PAGE_SIZE = 50;

/** The standings a list can be narrowed to. `not loaded` is a state of the store, not something to filter on. */
export const STANDING_FILTERS = ["any", "accepted", "synonym", "homonym", "absent"] as const;
export type StandingFilter = (typeof STANDING_FILTERS)[number];

/**
 * The taxonomists' decisions a list can be narrowed to (beeline-45v.1):
 * every name somebody has decided about, or only those the thesaurus now
 * loaded has moved from under — which is the curation worklist.
 */
export const DECIDED_FILTERS = ["any", "decided", "moved"] as const;
export type DecidedFilter = (typeof DECIDED_FILTERS)[number];

/**
 * The states a list can be narrowed to by what Discover Life says
 * (beeline-sf58). `bycatch` is a name outside the bee families at any rank,
 * which Discover Life does not cover.
 */
export const DISCOVERLIFE_FILTERS = ["any", "accepted", "synonym", "absent", "elsewhere", "bycatch"] as const;
export type DiscoverLifeFilter = (typeof DISCOVERLIFE_FILTERS)[number];

export interface TaxonomyQuery {
  /** Part of a scientific name, any case. */
  search: string;
  standing: StandingFilter;
  discoverlife: DiscoverLifeFilter;
  decided: DecidedFilter;
  page: number;
}

export function parseTaxonomyQuery(params: URLSearchParams): TaxonomyQuery {
  const page = Number(params.get("page") ?? "1");
  const standing = params.get("standing") ?? "any";
  const decided = params.get("decided") ?? "any";
  const discoverlife = params.get("discoverlife") ?? "any";
  return {
    search: (params.get("q") ?? "").trim(),
    standing: (STANDING_FILTERS as readonly string[]).includes(standing) ? (standing as StandingFilter) : "any",
    discoverlife: (DISCOVERLIFE_FILTERS as readonly string[]).includes(discoverlife) ? (discoverlife as DiscoverLifeFilter) : "any",
    decided: (DECIDED_FILTERS as readonly string[]).includes(decided) ? (decided as DecidedFilter) : "any",
    page: Number.isInteger(page) && page >= 1 ? page : 1,
  };
}

/** Whether the index answers with a list rather than with the top of the tree. */
export const isFiltering = (query: TaxonomyQuery): boolean =>
  query.search !== "" || query.standing !== "any" || query.discoverlife !== "any" || query.decided !== "any";

/**
 * Where the animal names live: the Nomenclature page's Animals tab, called
 * Taxonomy and served at /taxonomy until beeline-j5x1, whose addresses
 * redirect here (src/app/server.tsx).
 */
export const NOMENCLATURE = "/nomenclature";

export function taxonomyHref(query: TaxonomyQuery, overrides: Partial<TaxonomyQuery> = {}): string {
  const q = { ...query, ...overrides };
  const params = new URLSearchParams();
  if (q.search !== "") params.set("q", q.search);
  if (q.standing !== "any") params.set("standing", q.standing);
  if (q.discoverlife !== "any") params.set("discoverlife", q.discoverlife);
  if (q.decided !== "any") params.set("decided", q.decided);
  if (q.page > 1) params.set("page", String(q.page));
  const s = params.toString();
  return s === "" ? NOMENCLATURE : `${NOMENCLATURE}?${s}`;
}

export interface TaxonRef {
  rank: string;
  scientific_name: string;
}

/** One node's page. */
export const taxonHref = (taxon: TaxonRef): string =>
  `${NOMENCLATURE}/${encodeURIComponent(taxon.rank)}/${encodeURIComponent(taxon.scientific_name)}`;

/**
 * The specimens under a node, on the specimen listing. It names every
 * record, as the count beside it does: left to itself the listing falls back
 * to the scope its reader last chose, so a link from a count of everyone's
 * specimens could land on "my records" and show a different number.
 */
export const taxonSpecimensHref = (taxon: TaxonRef): string =>
  `/specimens?${new URLSearchParams({ taxon: taxon.scientific_name, scope: ALL }).toString()}`;

/** Ecdysis's own page for a taxon id. */
export const ecdysisTaxonHref = (tid: bigint | number): string => `https://ecdysis.org/taxa/index.php?taxon=${String(tid)}`;

/**
 * Discover Life's page for a name: the address its checklist gives each
 * name (providedExternalId in the Zenodo copy). A subgenus is searched by
 * its bare epithet, as Discover Life writes it.
 */
export const discoverLifeHref = (name: string): string => {
  const bare = /^\S+ \((\S+)\)$/.exec(name)?.[1] ?? name;
  return `https://www.discoverlife.org/mp/20q?guide=Apoidea_species&search=${encodeURIComponent(bare).replaceAll("%20", "+")}`;
};

/** The accepted Ecdysis name a synonym is filed under. */
export interface AcceptedName extends TaxonRef {
  /** Whether the tree holds it too, so the page can link to it. */
  held: boolean;
}

/**
 * What Discover Life's bee checklist says about a name (beeline-sf58). Null
 * for a rank it is read for no further than species, genus and subgenus. A
 * name outside the seven bee families is `not a bee`: Discover Life does not
 * cover it, so it never lacks it.
 */
export interface DiscoverLifeSays {
  /** `accepted` also covers a name Discover Life has under another genus, which `filedUnder` then names. */
  standing: "accepted" | "synonym" | "absent" | "not loaded" | "not a bee";
  /** For a synonym, the name Discover Life uses; several are joined with a comma. */
  acceptedName: string | null;
  /** Where Discover Life files a species, only when that is not where the tree files it: a genus, or `Genus (Subgenus)`. */
  filedUnder: string | null;
  /** Discover Life's rows for a species disagree about its subgenus, so it places the species nowhere. */
  ambiguous: boolean;
}

/** The families Discover Life covers. A name outside them reaches the tree as bycatch. */
export const DISCOVERLIFE_FAMILIES = ["Andrenidae", "Apidae", "Colletidae", "Halictidae", "Megachilidae", "Melittidae", "Stenotritidae"] as const;

export interface TaxonRow extends TaxonRef {
  entity_id: number;
  authorship: string | null;
  ecdysis_tid: bigint | null;
  standing: AnimalEcdysisStanding;
  /** The name Ecdysis files a synonym under; null unless the standing is `synonym`. */
  accepted: AcceptedName | null;
  /** The name is in a bee family (or is one), so Discover Life covers it. */
  beeName: boolean;
  /** What Discover Life says about the name; null where it has nothing to say. */
  discoverlife: DiscoverLifeSays | null;
  /** Specimens whose determination of record is this node or anything filed below it. */
  specimens: number;
  /** Where it is filed; null at a root. */
  parent: TaxonRef | null;
  /** A taxonomist's decision about this name against Ecdysis, where there is one (animal_curation). */
  decision: { kind: CurationKind; taxonomist: string } | null;
}

/** The whole of a decision, for the name's own page. */
export interface TaxonDecision {
  kind: CurationKind;
  taxonomist: string;
  decided_on: Date;
  ecdysis_fetched_on: Date;
  reason: string;
  reference: string | null;
  /** For a homonym resolution, the author of the name chosen, which is what tells the two apart. */
  author: string | null;
}

export interface TaxonNode extends TaxonRow {
  /** Whether the Discover Life checklist is loaded, which no row says of a name above its genus. */
  discoverlifeLoaded: boolean;
  /** Everything it is filed under, the root first. */
  lineage: TaxonRef[];
  /** Specimens determined to this node and no finer. */
  determinedHere: number;
  /** For a homonym: the accepted Ecdysis names that share its spelling, which nothing on the node can choose between. */
  homonyms: { tid: bigint; author: string | null }[];
  decision: TaxonDecision | null;
  /** How the thesaurus now loaded has moved from under the decision (animal_curation_stale), or null. */
  moved: string | null;
  children: TaxonRow[];
}

const rows = (db: Kysely<Database>) =>
  db
    .selectFrom("animal_tree as a")
    .innerJoin("animal_ecdysis as i", "i.entity_id", "a.entity_id")
    .innerJoin("animal_rank as r", "r.rank", "a.rank")
    .leftJoin("animal_tree as p", "p.entity_id", "a.filed_under_id")
    .leftJoin("animal_curation as c", "c.animal_id", "a.entity_id")
    .select([
      "a.entity_id",
      "a.rank",
      "a.scientific_name",
      "a.authorship",
      "a.ecdysis_tid",
      "i.standing",
      "p.rank as parent_rank",
      "p.scientific_name as parent_name",
      "c.kind as decision_kind",
      "c.taxonomist as decision_by",
    ]);

type BaseRow = Awaited<ReturnType<ReturnType<typeof rows>["execute"]>>[number];

/**
 * Specimens at or below each node, by determination of record. One closure
 * over the whole tree costs ~40 ms on the dev store, so it is computed per
 * request rather than kept.
 */
async function specimensUnder(db: Kysely<Database>, ids: readonly number[]): Promise<Map<number, number>> {
  if (ids.length === 0) return new Map();
  const result = await sql<{ entity_id: number; specimens: number | bigint }>`
    WITH RECURSIVE below(ancestor, descendant) AS (
      SELECT entity_id, entity_id FROM animal WHERE entity_id IN (${sql.join(ids)})
      UNION
      SELECT below.ancestor, a.entity_id FROM below JOIN animal_tree a ON a.filed_under_id = below.descendant
    )
    SELECT below.ancestor AS entity_id, count(d.entity_id) AS specimens
    FROM below
    LEFT JOIN determination_of_record d ON d.animal_id = below.descendant
    GROUP BY below.ancestor
  `.execute(db);
  return new Map(result.rows.map((row) => [Number(row.entity_id), Number(row.specimens)]));
}

/** The accepted name each synonym's id is filed under, keyed by the id as a string. */
async function acceptedNames(db: Kysely<Database>, tids: readonly bigint[]): Promise<Map<string, AcceptedName>> {
  const byTid = new Map<string, AcceptedName>();
  if (tids.length === 0) return byTid;
  const result = await sql<{ tid: number | bigint; rank: string; name: string; held: boolean }>`
    SELECT t.tid, acc.rank, acc.name,
           EXISTS (SELECT 1 FROM animal a WHERE a.rank = acc.rank AND a.scientific_name = acc.name) AS held
    FROM ecdysis_taxon t
    JOIN ecdysis_taxon acc ON acc.tid = t.accepted_tid
    WHERE t.tid IN (${sql.join(tids.map(Number))}) AND t.status = 'synonym'
  `.execute(db);
  for (const row of result.rows) {
    byTid.set(String(row.tid), { rank: row.rank, scientific_name: row.name, held: Boolean(row.held) });
  }
  return byTid;
}

/** The marker Discover Life puts on a name it is unsure of; the same rule as schema/119, which a TypeScript query cannot share. */
const DL_SUFFIX = "(_sensu_lato| sl)$";

/** A name's state for the filter and the counts, or null where Discover Life is not loaded. */
export function discoverLifeState(says: DiscoverLifeSays | null): Exclude<DiscoverLifeFilter, "any"> | null {
  if (says === null || says.standing === "not loaded") return null;
  if (says.standing === "not a bee") return "bycatch";
  if (says.standing === "absent") return "absent";
  if (says.standing === "synonym") return "synonym";
  return says.filedUnder !== null || says.ambiguous ? "elsewhere" : "accepted";
}

/** Every name's state, across the whole tree: the filter and the counts cannot be asked of SQL. */
async function discoverLifeStates(db: Kysely<Database>): Promise<Map<number, Exclude<DiscoverLifeFilter, "any">>> {
  const states = new Map<number, Exclude<DiscoverLifeFilter, "any">>();
  const base = await rows(db).execute();
  for (const [id, says] of await discoverLifeSays(db, base, await beeNames(db, base.map((r) => r.entity_id)))) {
    const state = discoverLifeState(says);
    if (state !== null) states.set(id, state);
  }
  return states;
}

const discoverLifeLoaded = async (db: Kysely<Database>): Promise<boolean> =>
  Number((await sql<{ n: number | bigint }>`SELECT count(*) AS n FROM discoverlife_name`.execute(db)).rows[0]!.n) > 0;

/**
 * The names in a bee family, or the family itself, among these ids
 * (beeline-sf58): the ones Discover Life covers, found by climbing the tree
 * to each name's family.
 */
async function beeNames(db: Kysely<Database>, ids: readonly number[]): Promise<Set<number>> {
  const bees = new Set<number>();
  if (ids.length === 0) return bees;
  const climbed = await sql<{ id: number; family: string }>`
    WITH RECURSIVE up(id, cur, depth) AS (
      SELECT entity_id, entity_id, 0 FROM animal_tree WHERE entity_id IN (${sql.join(ids)})
      UNION ALL
      SELECT up.id, t.filed_under_id, up.depth + 1
      FROM up JOIN animal_tree t ON t.entity_id = up.cur
      WHERE t.filed_under_id IS NOT NULL AND up.depth < 32
    )
    SELECT up.id, f.scientific_name AS family
    FROM up JOIN animal_tree f ON f.entity_id = up.cur AND f.rank = 'family'
  `.execute(db);
  for (const row of climbed.rows) if ((DISCOVERLIFE_FAMILIES as readonly string[]).includes(row.family)) bees.add(Number(row.id));
  return bees;
}

/**
 * What Discover Life says about each name that is a species, genus or
 * subgenus in a bee family (beeline-sf58), keyed by entity id; a name
 * missing from the map has nothing to say. A species is read from
 * animal_discoverlife_subgenus (schema/119), which says where Discover Life
 * would file it and whether it matched by an accepted name or a synonym. A
 * species Discover Life files where the tree already does says nothing
 * beyond its standing. A genus or subgenus is there or it is not.
 */
async function discoverLifeSays(db: Kysely<Database>, base: readonly BaseRow[], beeIds: ReadonlySet<number>): Promise<Map<number, DiscoverLifeSays>> {
  const says = new Map<number, DiscoverLifeSays>();
  // A name outside the bee families is not a bee at any rank, but what is above a bee family (Hymenoptera) holds bees.
  const above = await sql<{ id: number }>`
    WITH RECURSIVE up(id) AS (
      SELECT filed_under_id FROM animal_tree WHERE rank = 'family' AND scientific_name IN (${sql.join([...DISCOVERLIFE_FAMILIES])}) AND filed_under_id IS NOT NULL
      UNION
      SELECT t.filed_under_id FROM animal_tree t JOIN up ON t.entity_id = up.id WHERE t.filed_under_id IS NOT NULL
    )
    SELECT id FROM up`.execute(db);
  const ancestors = new Set(above.rows.map((r) => Number(r.id)));
  for (const row of base) {
    if (!beeIds.has(row.entity_id) && !ancestors.has(row.entity_id)) says.set(row.entity_id, { standing: "not a bee", acceptedName: null, filedUnder: null, ambiguous: false });
  }
  // Discover Life is read only for species, genera and subgenera in a bee family.
  const named = base.filter((row) => beeIds.has(row.entity_id) && (row.rank === "species" || row.rank === "genus" || row.rank === "subgenus"));
  if (named.length === 0) return says;

  const loaded = (await sql<{ n: number | bigint }>`SELECT count(*) AS n FROM discoverlife_name`.execute(db)).rows[0]!.n;
  const isBee = (row: BaseRow) => beeIds.has(row.entity_id);
  const bee = named.filter(isBee);
  if (Number(loaded) === 0) {
    for (const row of bee) says.set(row.entity_id, { standing: "not loaded", acceptedName: null, filedUnder: null, ambiguous: false });
    return says;
  }

  const genera = new Set(
    (await sql<{ name: string }>`SELECT DISTINCT regexp_replace(name, ${DL_SUFFIX}, '') AS name FROM discoverlife_name WHERE rank = 'genus' AND relation = 'accepted'`.execute(db)).rows.map((r) => r.name),
  );
  const subgenera = new Set(
    (
      await sql<{ genus: string; name: string }>`
        SELECT DISTINCT regexp_replace(genus, ${DL_SUFFIX}, '') AS genus, regexp_replace(name, ${DL_SUFFIX}, '') AS name
        FROM discoverlife_name WHERE rank = 'subgenus' AND relation = 'accepted'`.execute(db)
    ).rows.map((r) => `${r.genus}|${r.name}`),
  );
  for (const row of bee.filter((r) => r.rank !== "species")) {
    const parts = /^(\S+) \((\S+)\)$/.exec(row.scientific_name);
    const has = parts !== null ? subgenera.has(`${parts[1]}|${parts[2]}`) : genera.has(row.scientific_name);
    says.set(row.entity_id, { standing: has ? "accepted" : "absent", acceptedName: null, filedUnder: null, ambiguous: false });
  }

  const species = bee.filter((r) => r.rank === "species");
  if (species.length > 0) {
    const read = await sql<{
      species_id: number;
      outcome: string;
      matched_by: string | null;
      target_name: string | null;
      genus_name: string | null;
      synonym_of: string | null;
      dl_genus: string | null;
    }>`
      SELECT v.species_id, v.outcome, v.matched_by, v.target_name, v.genus_name,
             (SELECT string_agg(DISTINCT d.accepted_name, ', ' ORDER BY d.accepted_name) FROM discoverlife_name d
               WHERE d.name = v.species_name AND d.relation = 'synonym' AND d.rank = 'species' AND d.accepted_name <> d.name) AS synonym_of,
             (SELECT min(regexp_replace(d.genus, ${DL_SUFFIX}, '')) FROM discoverlife_name d
               WHERE d.name = v.species_name AND d.relation = v.matched_by AND d.rank = 'species') AS dl_genus
      FROM animal_discoverlife_subgenus v
      WHERE v.species_id IN (${sql.join(species.map((r) => r.entity_id))})
    `.execute(db);
    const parentOf = new Map(species.map((r) => [r.entity_id, r.parent_name]));
    for (const row of read.rows) {
      const id = Number(row.species_id);
      const synonym = row.matched_by === "synonym" && row.synonym_of !== null;
      const parent = parentOf.get(id) ?? null;
      const underSubgenus = parent !== null && parent !== row.genus_name;
      let filedUnder: string | null = null;
      if (row.outcome === "other_genus" && !synonym) filedUnder = row.dl_genus;
      else if (row.outcome === "placed" && parent !== row.target_name) filedUnder = row.target_name;
      else if (row.outcome === "no_subgenus" && underSubgenus) filedUnder = row.genus_name;
      says.set(id, {
        standing: row.outcome === "absent" ? "absent" : synonym ? "synonym" : "accepted",
        acceptedName: synonym ? row.synonym_of : null,
        filedUnder,
        ambiguous: row.outcome === "ambiguous",
      });
    }
  }
  return says;
}

/** Base rows → rows with their counts and accepted names, in two queries however many rows there are. */
async function decorate(db: Kysely<Database>, base: readonly BaseRow[]): Promise<TaxonRow[]> {
  const counts = await specimensUnder(
    db,
    base.map((row) => row.entity_id),
  );
  const accepted = await acceptedNames(
    db,
    base.filter((row) => row.standing === "synonym" && row.ecdysis_tid !== null).map((row) => row.ecdysis_tid!),
  );
  const bees = await beeNames(db, base.map((row) => row.entity_id));
  const discoverlife = await discoverLifeSays(db, base, bees);
  return base.map((row) => ({
    entity_id: row.entity_id,
    beeName: bees.has(row.entity_id),
    discoverlife: discoverlife.get(row.entity_id) ?? null,
    rank: row.rank,
    scientific_name: row.scientific_name,
    authorship: row.authorship,
    ecdysis_tid: row.ecdysis_tid === null ? null : BigInt(row.ecdysis_tid),
    standing: row.standing,
    accepted: row.ecdysis_tid === null ? null : (accepted.get(String(row.ecdysis_tid)) ?? null),
    specimens: counts.get(row.entity_id) ?? 0,
    decision:
      row.decision_kind === null || row.decision_by === null ? null : { kind: row.decision_kind, taxonomist: row.decision_by },
    parent:
      row.parent_rank === null || row.parent_name === null
        ? null
        : { rank: row.parent_rank, scientific_name: row.parent_name },
  }));
}

/** The node with this rank and name, with everything its page shows; null when the tree has no such node. */
export async function loadTaxon(db: Kysely<Database>, rank: string, name: string): Promise<TaxonNode | null> {
  const found = await rows(db).where("a.rank", "=", rank).where("a.scientific_name", "=", name).executeTakeFirst();
  if (found === undefined) return null;
  const id = found.entity_id;

  const children = await rows(db)
    .where("a.filed_under_id", "=", id)
    .orderBy("r.ordinal")
    .orderBy("a.scientific_name")
    .execute();
  const [self, ...decorated] = await decorate(db, [found, ...children]);

  // Guarded by depth: the tree is not constrained against a cycle, and a
  // page that never returns is a worse answer than a truncated lineage.
  const lineage = await sql<TaxonRef & { depth: number }>`
    WITH RECURSIVE up(entity_id, filed_under_id, rank, scientific_name, depth) AS (
      SELECT entity_id, filed_under_id, rank, scientific_name, 0 FROM animal_tree WHERE entity_id = ${id}
      UNION ALL
      SELECT a.entity_id, a.filed_under_id, a.rank, a.scientific_name, up.depth + 1
      FROM animal_tree a JOIN up ON a.entity_id = up.filed_under_id
      WHERE up.depth < 32
    )
    SELECT rank, scientific_name, depth FROM up WHERE depth > 0 ORDER BY depth DESC
  `.execute(db);

  const here = await db
    .selectFrom("determination_of_record")
    .select((eb) => eb.fn.countAll<number | bigint>().as("n"))
    .where("animal_id", "=", id)
    .executeTakeFirst();

  const homonyms =
    found.standing === "homonym"
      ? await db
          .selectFrom("ecdysis_taxon")
          .select(["tid", "author"])
          .where("rank", "=", rank)
          .where("name", "=", name)
          .where("status", "=", "accepted")
          .orderBy("tid")
          .execute()
      : [];

  const curation = await db
    .selectFrom("animal_curation as c")
    .leftJoin("ecdysis_taxon as t", "t.tid", "c.ecdysis_tid")
    .select(["c.kind", "c.taxonomist", "c.decided_on", "c.ecdysis_fetched_on", "c.reason", "c.reference", "t.author"])
    .where("c.animal_id", "=", id)
    .executeTakeFirst();
  const moved =
    curation === undefined
      ? undefined
      : await db.selectFrom("animal_curation_stale").select("problem").where("animal_id", "=", id).executeTakeFirst();

  return {
    ...self!,
    discoverlifeLoaded: await discoverLifeLoaded(db),
    lineage: lineage.rows.map(({ rank, scientific_name }) => ({ rank, scientific_name })),
    determinedHere: Number(here?.n ?? 0),
    homonyms: homonyms.map((h) => ({ tid: BigInt(h.tid), author: h.author })),
    decision:
      curation === undefined
        ? null
        : {
            kind: curation.kind,
            taxonomist: curation.taxonomist,
            decided_on: new Date(curation.decided_on),
            ecdysis_fetched_on: new Date(curation.ecdysis_fetched_on),
            reason: curation.reason,
            reference: curation.reference,
            author: curation.kind === "homonym" ? curation.author : null,
          },
    moved: moved?.problem ?? null,
    children: decorated,
  };
}

/**
 * Where browsing starts: the first node below the root with more than one
 * thing filed under it. The top of the tree is a chain — Animalia, Arthropoda,
 * Insecta — and three pages with one row each is not a way in. A tree with
 * several roots, or none, has no single place to start, so its roots are the
 * answer instead.
 */
export async function browseStart(db: Kysely<Database>): Promise<{ node: TaxonNode | null; roots: TaxonRow[] }> {
  const roots = await rows(db).where("a.filed_under_id", "is", null).orderBy("r.ordinal").orderBy("a.scientific_name").execute();
  if (roots.length !== 1) return { node: null, roots: await decorate(db, roots) };
  let current = roots[0]!;
  for (let depth = 0; depth < 32; depth++) {
    const below = await rows(db).where("a.filed_under_id", "=", current.entity_id).limit(2).execute();
    if (below.length !== 1) break;
    current = below[0]!;
  }
  return { node: await loadTaxon(db, current.rank, current.scientific_name), roots: [] };
}

export interface TaxonList {
  rows: TaxonRow[];
  total: number;
  page: number;
  pages: number;
}

/** The nodes matching a name and a standing, alphabetically. */
export async function searchTaxa(db: Kysely<Database>, query: TaxonomyQuery): Promise<TaxonList> {
  let matching = rows(db);
  if (query.search !== "") {
    // position() rather than LIKE, so a name is never read as a pattern.
    matching = matching.where(sql<boolean>`position(${query.search.toLowerCase()} IN lower(a.scientific_name)) > 0`);
  }
  if (query.standing !== "any") matching = matching.where("i.standing", "=", query.standing);
  if (query.discoverlife !== "any") {
    const wanted = [...(await discoverLifeStates(db))].filter(([, state]) => state === query.discoverlife).map(([id]) => id);
    matching = matching.where(wanted.length === 0 ? sql<boolean>`false` : sql<boolean>`a.entity_id IN (${sql.join(wanted)})`);
  }
  if (query.decided === "decided") matching = matching.where("c.kind", "is not", null);
  if (query.decided === "moved") {
    matching = matching.where(sql<boolean>`EXISTS (SELECT 1 FROM animal_curation_stale st WHERE st.animal_id = a.entity_id)`);
  }

  const counted = await db
    .selectFrom(matching.as("m"))
    .select((eb) => eb.fn.countAll<number | bigint>().as("n"))
    .executeTakeFirst();
  const total = Number(counted?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(query.page, pages);
  const found = await matching
    .orderBy("a.scientific_name")
    .orderBy("r.ordinal")
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE)
    .execute();
  return { rows: await decorate(db, found), total, page, pages };
}

export interface TaxonomySummary {
  /** The day the loaded thesaurus was fetched from Ecdysis; null when none is loaded. */
  ecdysisFetchedOn: Date | null;
  /** The day the loaded Discover Life checklist was fetched; null when none is loaded. */
  discoverlifeFetchedOn: Date | null;
  /** The release of the loaded Discover Life checklist; null when none is loaded. */
  discoverlifeRelease: string | null;
  /** How many names stand each way in Discover Life. */
  discoverlifeStates: Record<Exclude<DiscoverLifeFilter, "any" | "bycatch">, number>;
  /** How many nodes stand each way. */
  standings: Record<Exclude<AnimalEcdysisStanding, "not loaded">, number>;
  /** Names a taxonomist has decided about, and how many of those the loaded thesaurus has moved from under. */
  decided: number;
  moved: number;
}

export async function taxonomySummary(db: Kysely<Database>): Promise<TaxonomySummary> {
  const counted = await db
    .selectFrom("animal_ecdysis")
    .select((eb) => ["standing", eb.fn.countAll<number | bigint>().as("n")])
    .groupBy("standing")
    .execute();
  const standings = { accepted: 0, synonym: 0, homonym: 0, absent: 0 };
  for (const row of counted) {
    if (row.standing !== "not loaded") standings[row.standing] = Number(row.n);
  }
  const fetch = await db
    .selectFrom("ecdysis_taxon")
    .select((eb) => eb.fn.max("fetched_on").as("fetched_on"))
    .executeTakeFirst();
  const fetchedOn = fetch?.fetched_on ?? null;
  const discoverlife = await db
    .selectFrom("discoverlife_name")
    .select((eb) => [eb.fn.max("fetched_on").as("fetched_on"), eb.fn.max("release").as("release")])
    .executeTakeFirst();
  const dlStates = { accepted: 0, synonym: 0, absent: 0, elsewhere: 0 };
  if (discoverlife?.fetched_on != null) {
    for (const state of (await discoverLifeStates(db)).values()) if (state !== "bycatch") dlStates[state] += 1;
  }
  const decided = await db
    .selectFrom("animal_curation")
    .select((eb) => eb.fn.countAll<number | bigint>().as("n"))
    .executeTakeFirst();
  const moved = await db
    .selectFrom("animal_curation_stale")
    .select((eb) => eb.fn.countAll<number | bigint>().as("n"))
    .executeTakeFirst();
  return {
    ecdysisFetchedOn: fetchedOn === null ? null : new Date(fetchedOn),
    discoverlifeFetchedOn: discoverlife?.fetched_on == null ? null : new Date(discoverlife.fetched_on),
    discoverlifeRelease: discoverlife?.release ?? null,
    discoverlifeStates: dlStates,
    standings,
    decided: Number(decided?.n ?? 0),
    moved: Number(moved?.n ?? 0),
  };
}

/** The ranks a row names its ancestor at, Darwin Core's higher classification. A subgenus is written 'Genus (Subgenus)', as Darwin Core asks. */
export const CLASSIFICATION = ["kingdom", "phylum", "class", "order", "family", "subfamily", "tribe", "subtribe", "genus", "subgenus"] as const;

/** A name in tree order, with its parent's id and its ancestors at the main ranks. */
export interface PlacedTaxon extends TaxonRow {
  /** The node it is filed under (animal_tree). */
  filed_under_id: number | null;
  classification: Record<(typeof CLASSIFICATION)[number], string | null>;
}

/**
 * Every name in the order the pages browse it — each name followed by what is
 * filed below it, ranks before names among siblings, as a name's page lists
 * its children — with its ancestors at the main ranks spelled out, so a
 * spreadsheet can sort or filter by family without walking parents. Read by
 * the taxonomy CSV and the program checklists. A name the walk down from a
 * root never reaches — only a cycle, which nothing constrains against — is
 * left out rather than looping.
 */
export async function treeInOrder(db: Kysely<Database>): Promise<PlacedTaxon[]> {
  const placed = await sql<{ entity_id: number; filed_under_id: number | null; path: string } & Record<(typeof CLASSIFICATION)[number], string | null>>`
    WITH RECURSIVE down(entity_id, filed_under_id, path, depth, ${sql.join(CLASSIFICATION.map((rank) => sql.id(rank)))}) AS (
      SELECT a.entity_id, a.filed_under_id, concat(lpad(CAST(r.ordinal AS TEXT), 3, '0'), ' ', a.scientific_name), 0,
             ${sql.join(CLASSIFICATION.map((rank) => sql`CASE WHEN a.rank = ${rank} THEN a.scientific_name END`))}
      FROM animal_tree a JOIN animal_rank r ON r.rank = a.rank
      WHERE a.filed_under_id IS NULL
      UNION ALL
      -- chr(1) sorts below every character a name holds, so a name's children
      -- follow it before a sibling that merely starts with the same letters.
      SELECT a.entity_id, a.filed_under_id, concat(down.path, chr(1), lpad(CAST(r.ordinal AS TEXT), 3, '0'), ' ', a.scientific_name), down.depth + 1,
             ${sql.join(CLASSIFICATION.map((rank) => sql`CASE WHEN a.rank = ${rank} THEN a.scientific_name ELSE down.${sql.id(rank)} END`))}
      FROM animal_tree a JOIN animal_rank r ON r.rank = a.rank JOIN down ON a.filed_under_id = down.entity_id
      WHERE down.depth < 32
    )
    SELECT entity_id, filed_under_id, path, ${sql.join(CLASSIFICATION.map((rank) => sql.id(rank)))} FROM down
  `.execute(db);
  const decorated = new Map((await decorate(db, await rows(db).execute())).map((row) => [row.entity_id, row]));
  return [...placed.rows]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .flatMap((place) => {
      const row = decorated.get(place.entity_id);
      if (row === undefined) return [];
      const classification = Object.fromEntries(CLASSIFICATION.map((rank) => [rank, place[rank]])) as PlacedTaxon["classification"];
      return [{ ...row, filed_under_id: place.filed_under_id === null ? null : Number(place.filed_under_id), classification }];
    });
}

/** A name's Discover Life standing in the CSV, in the column's own words; blank for a name Discover Life does not cover. */
const csvStanding = (says: DiscoverLifeSays | null): string | null =>
  says === null || says.standing === "not a bee" ? null : says.standing === "synonym" ? "junior synonym" : says.standing;

/**
 * The whole tree as CSV (beeline-7dve), for reading in a spreadsheet: one row
 * per name, in tree order. Darwin Core's Taxon terms where one fits, and
 * Beeline's own columns after them.
 */
export async function taxonomyCsv(db: Kysely<Database>): Promise<string> {
  return toCsv(
    [
      "taxonRank",
      "scientificName",
      "scientificNameAuthorship",
      "parentNameUsage",
      ...CLASSIFICATION,
      "acceptedNameUsage",
      "ecdysisTaxonID",
      "ecdysisStanding",
      "discoverLifeStanding",
      "discoverLifeAcceptedName",
      "discoverLifeFiledUnder",
      "specimens",
      "decision",
      "decidedBy",
    ],
    (await treeInOrder(db)).map((row) => [
      row.rank,
      row.scientific_name,
      row.authorship,
      row.parent?.scientific_name ?? null,
      ...CLASSIFICATION.map((rank) => row.classification[rank]),
      row.accepted?.scientific_name ?? null,
      row.ecdysis_tid,
      row.standing,
      csvStanding(row.discoverlife),
      row.discoverlife?.acceptedName ?? null,
      row.discoverlife?.filedUnder ?? null,
      row.specimens,
      row.decision?.kind ?? null,
      row.decision?.taxonomist ?? null,
    ]),
  );
}
