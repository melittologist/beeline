import type { DuckDBConnection } from "@duckdb/node-api";
import { CompiledQuery, sql, type Kysely, type Transaction } from "kysely";
import type { Database } from "./model.js";
import { rebuildExpertCoverage } from "./expert-coverage.js";
import { matchAndFileAnimals } from "./load-ecdysis-taxonomy.js";

/**
 * Adopt accepted Ecdysis names into the curated taxonomy (beeline-45v.1.1,
 * from ITIS until beeline-7gob).
 *
 * Ecdysis's thesaurus is the program's default, but the tree only ever held
 * the names the legacy records happened to use, plus the curation file's
 * additions — so a name Ecdysis accepts and the legacy data never used had
 * no way in. The Ecdysis archive of 2026-09-24 held back 446 specimens'
 * records that way, nearly all bycatch: Chrysididae, Ichneumonoidea,
 * Lepidoptera. Adopting such a name is not a taxonomic claim, which is why it
 * is not a kind in ingest/taxon-curation.csv: it takes Ecdysis's word, as
 * every matched node already does.
 *
 * A name is adopted only when Ecdysis has exactly one accepted insect name at
 * that spelling — two accepted names are a homonym, which is a taxonomist's
 * choice (the curation file's `homonym`) — never at subspecies rank, since
 * whether the program records subspecies is undecided (beeline-45v.1.2), and
 * never where the name holds anything but ASCII: the Code allows no
 * diacritics in a scientific name, and the ones Ecdysis holds are
 * double-encoded text (`hÃÂ¶nei`), not names. The name comes in with whatever
 * ancestors the tree lacks, walking ecdysis_taxon.admitted_parent_tid up to
 * the nearest node the tree already holds, matched by id or by rank and
 * spelling, and each new node carries its id and Ecdysis's authorship. A name
 * whose chain reaches nothing the tree holds is left unadopted, as is one the
 * tree already spells at any rank.
 *
 * Runs inside the caller's transaction, and restates animal.ecdysis_tid
 * after, as every writer of the tree does.
 */


/**
 * The rules for which names are adopted, as SQL that both adoptEcdysisNames (which writes) and adoptableNames (which only reads, so the
 * staff upload's preview can say what applying will add) are built from: the two cannot disagree about a name. Each reads a relation
 * `adopt_request(name)`: a temp table in one, a CTE in the other.
 *
 * The names to adopt: one accepted Ecdysis insect name at the spelling, no node spelled so at any rank, not a subspecies, nothing but
 * ASCII, and not one of the genera Ecdysis spells like a subgenus (src/load-ecdysis-taxonomy.ts).
 */
const ADOPT_START_SELECT = `
    SELECT t.tid, t.name
    FROM adopt_request q
    JOIN ecdysis_taxon t ON t.name = q.name AND t.status = 'accepted'
    WHERE t.rank <> 'subspecies'
      AND t.name = regexp_replace(t.name, '[^ -~]', '', 'g')
      AND NOT (t.rank = 'genus' AND t.name LIKE '%(%')
      AND NOT EXISTS (SELECT 1 FROM animal a WHERE a.scientific_name = q.name)
      AND (SELECT count(*) FROM ecdysis_taxon u WHERE u.name = q.name AND u.status = 'accepted') = 1`;

/**
 * Each one's chain up to the nearest node the tree holds: the CTEs `held` and `up`, reading `adopt_start`. The walk stops at a held
 * node, so the anchor is the last step and everything below it is to be created.
 */
const ADOPT_CHAIN_CTES = `
    held AS (
      SELECT a.ecdysis_tid AS tid, a.entity_id FROM animal a WHERE a.ecdysis_tid IS NOT NULL
      UNION ALL
      SELECT t.tid, a.entity_id
      FROM ecdysis_taxon t JOIN animal a ON a.rank = t.rank AND a.scientific_name = t.name
      WHERE t.status = 'accepted'
    ),
    up AS (
      SELECT s.name AS start, s.tid, 0 AS depth, (SELECT min(h.entity_id) FROM held h WHERE h.tid = s.tid) AS node
      FROM adopt_start s
      UNION ALL
      SELECT up.start, t.admitted_parent_tid, up.depth + 1, (SELECT min(h.entity_id) FROM held h WHERE h.tid = t.admitted_parent_tid)
      FROM up JOIN ecdysis_taxon t ON t.tid = up.tid
      WHERE up.node IS NULL AND t.admitted_parent_tid IS NOT NULL
    )`;
const ADOPT_CHAIN_SELECT = `
    SELECT up.*, t.rank, t.name, t.author, r.ordinal
    FROM up JOIN ecdysis_taxon t ON t.tid = up.tid JOIN animal_rank r ON r.rank = t.rank`;

const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
const valuesOf = (names: readonly string[]) => `(VALUES ${names.map((n) => `(${literal(n)})`).join(", ")}) v(name)`;

/** A name the tree lacks and adoptEcdysisNames would add: its Ecdysis id, and the node of the tree it would hang from. */
export interface AdoptableName {
  tid: number;
  rank: string;
  /** The nearest node the tree already holds on the way up from the name, which any mark covering that node covers the name under. */
  under: number;
}

/**
 * Which of these names adoptEcdysisNames would adopt, worked out without writing anything: the names that pass its rules and whose
 * chain of ancestors reaches a node the tree holds, under a parent in the family Ecdysis files it in (the check adoptEcdysisNames
 * makes before each insert, made here for the one node of each chain that hangs from a node the tree already holds). A name it would
 * not adopt is not in the result, so the preview holds it rather than offering a plan that applying could never carry out.
 */
export async function adoptableNames(db: Kysely<Database> | Transaction<Database>, names: readonly string[]): Promise<Map<string, AdoptableName>> {
  const out = new Map<string, AdoptableName>();
  const CHUNK = 500;
  const distinct = [...new Set(names)];
  for (let i = 0; i < distinct.length; i += CHUNK) {
    const r = await sql<{ name: string; tid: bigint | number; rank: string; under: bigint | number }>`${sql.raw(`
      WITH RECURSIVE adopt_request AS (SELECT name FROM ${valuesOf(distinct.slice(i, i + CHUNK))}),
      adopt_start AS (${ADOPT_START_SELECT}),
      ${ADOPT_CHAIN_CTES},
      chain AS (${ADOPT_CHAIN_SELECT}),
      -- The node the tree holds that each name's chain reaches, and the highest node the name would create, which hangs from it. The
      -- nodes below that one hang from nodes made in the same adoption, so it is the one whose parent adoptEcdysisNames can refuse.
      reached AS (
        SELECT start, node AS under FROM (
          SELECT c.start, c.node, row_number() OVER (PARTITION BY c.start ORDER BY c.depth) AS k FROM chain c WHERE c.node IS NOT NULL
        ) z WHERE k = 1
      ),
      top AS (
        SELECT start, tid FROM (
          SELECT c.start, c.tid, row_number() OVER (PARTITION BY c.start ORDER BY c.depth DESC) AS k FROM chain c WHERE c.node IS NULL
        ) z WHERE k = 1
      ),
      -- That node's Ecdysis anchor: up from it past subfamilies, tribes and subtribes, as adoptEcdysisNames walks it.
      anchor_up AS (
        SELECT top.start, t.admitted_parent_tid AS tid, 1 AS depth FROM top JOIN ecdysis_taxon t ON t.tid = top.tid
        UNION ALL
        SELECT a.start, t.admitted_parent_tid, a.depth + 1 FROM anchor_up a JOIN ecdysis_taxon t ON t.tid = a.tid
        WHERE t.rank IN ('subfamily', 'tribe', 'subtribe') AND a.depth < 8
      ),
      anchor_tid AS (
        SELECT start, tid FROM (
          SELECT u.start, u.tid, row_number() OVER (PARTITION BY u.start ORDER BY u.depth) AS k
          FROM anchor_up u JOIN ecdysis_taxon t ON t.tid = u.tid WHERE t.rank NOT IN ('subfamily', 'tribe', 'subtribe')
        ) z WHERE k = 1
      ),
      -- The tree's node for the anchor, matched as adoptEcdysisNames matches it: by Ecdysis id, or by rank and spelling. Two joins
      -- rather than one join on an OR, which would compare every node with every name in the thesaurus.
      anchor_node AS (
        SELECT f.start, min(m.entity_id) AS node
        FROM anchor_tid f
        JOIN (SELECT a.entity_id, a.ecdysis_tid AS tid FROM animal a WHERE a.ecdysis_tid IN (SELECT tid FROM anchor_tid)
              UNION ALL
              SELECT a.entity_id, x.tid FROM ecdysis_taxon x JOIN animal a ON a.rank = x.rank AND a.scientific_name = x.name
              WHERE x.tid IN (SELECT tid FROM anchor_tid)) m ON m.tid = f.tid
        GROUP BY f.start
      )
      SELECT s.name, s.tid, t.rank, r.under
      FROM adopt_start s
      JOIN ecdysis_taxon t ON t.tid = s.tid
      -- Only a name whose chain reaches the tree.
      JOIN reached r ON r.start = s.name
      -- The parent the tree holds sits in the family Ecdysis files the new node in, as adoptEcdysisNames requires before it inserts
      -- (beeline-stoi): the parent is the anchor, or the anchor is the parent's own anchor in the tree.
      JOIN anchor_node an ON an.start = s.name
      LEFT JOIN animal_anchor x ON x.entity_id = r.under
      WHERE (r.under = an.node OR x.anchor_id = an.node)
        -- A name whose Ecdysis id a node already holds under another spelling is not one to add.
        AND NOT EXISTS (SELECT 1 FROM chain c WHERE c.start = s.name AND c.depth = 0 AND c.node IS NOT NULL)`)}`.execute(db);
    for (const x of r.rows) out.set(x.name, { tid: Number(x.tid), rank: x.rank, under: Number(x.under) });
  }
  return out;
}

/**
 * adoptEcdysisNames inside a Kysely transaction, which is how the web app writes. The adoption is raw SQL over several statements and
 * temp tables (and runs the tree's filing, src/load-ecdysis-taxonomy.ts), written for a DuckDB connection, and Kysely's transaction
 * holds a connection of its own that it does not hand out. Rather than port that SQL, this gives it an object with the one method it
 * uses, `run`, which sends each statement through the transaction (`executeQuery` with a raw query goes to the driver's own
 * `connection.run`, parameters and all), so everything lands in that transaction and rolls back with it. Temp tables belong to the
 * transaction's connection, so they go with it too. The rows come back as arrays, which is what the caller reads.
 */
export function adoptEcdysisNamesIn(trx: Transaction<Database>, names: readonly string[]): Promise<AdoptedName[]> {
  const asConnection = {
    run: async (statement: string, params?: unknown[]) => {
      const result = await trx.executeQuery(CompiledQuery.raw(statement, params ?? []));
      const rows = result.rows.map((row) => Object.values(row as Record<string, unknown>));
      return { getRows: async () => rows };
    },
  };
  return adoptEcdysisNames(asConnection as unknown as DuckDBConnection, names);
}

export interface AdoptedName {
  name: string;
  rank: string;
  tid: number;
  /** Ancestors created on the way up, nearest first. */
  ancestors: string[];
}

export async function adoptEcdysisNames(conn: DuckDBConnection, names: readonly string[]): Promise<AdoptedName[]> {
  if (names.length === 0) return [];
  await conn.run(`CREATE OR REPLACE TEMP TABLE adopt_request AS SELECT DISTINCT name FROM ${valuesOf(names)}`);
  await conn.run(`CREATE OR REPLACE TEMP TABLE adopt_start AS ${ADOPT_START_SELECT}`);
  await conn.run(`CREATE OR REPLACE TEMP TABLE adopt_chain AS WITH RECURSIVE ${ADOPT_CHAIN_CTES} ${ADOPT_CHAIN_SELECT}`);
  // Only chains that reached the tree are adopted.
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE adopt_reached AS
    SELECT DISTINCT start FROM adopt_chain WHERE node IS NOT NULL`);

  // Create the missing nodes from the top down, so each parent exists first.
  // A node two chains share is created once.
  const toCreate = (await (
    await conn.run(`
      SELECT DISTINCT c.tid, c.rank, c.name, c.author, c.ordinal,
             (SELECT x.admitted_parent_tid FROM ecdysis_taxon x WHERE x.tid = c.tid) AS parent_tid
      FROM adopt_chain c
      WHERE c.node IS NULL AND c.start IN (SELECT start FROM adopt_reached)
      ORDER BY c.ordinal, c.name`)
  ).getRows()) as [bigint, string, string, string | null, number, bigint][];
  for (const [tid, rank, name, author, , parentTid] of toCreate) {
    // A node is made only under a parent that exists and sits in the family
    // Ecdysis files the node in: the parent is the node's Ecdysis anchor, or a
    // subfamily, tribe or subtribe whose own anchor in the tree is it. A
    // parent found by spelling in another family would put the node there
    // for good, and a missing parent would make it a root (beeline-stoi).
    const anchorRow = (await (
      await conn.run(
        `WITH RECURSIVE up(tid, depth) AS (
           SELECT admitted_parent_tid, 1 FROM ecdysis_taxon WHERE tid = $1
           UNION ALL
           SELECT t.admitted_parent_tid, up.depth + 1 FROM up JOIN ecdysis_taxon t ON t.tid = up.tid
           WHERE t.rank IN ('subfamily', 'tribe', 'subtribe') AND up.depth < 8
         )
         SELECT up.tid FROM up JOIN ecdysis_taxon t ON t.tid = up.tid
         WHERE t.rank NOT IN ('subfamily', 'tribe', 'subtribe') ORDER BY up.depth LIMIT 1`,
        [tid] as never,
      )
    ).getRows()) as [bigint | null][];
    // No anchor outside the three ranks: nothing to check the parent against, so the name is not adopted.
    const anchorTid = anchorRow[0]?.[0] ?? null;
    if (anchorTid === null) continue;
    await conn.run(
      `INSERT INTO animal (parent_id, rank, scientific_name, authorship, ecdysis_tid)
       WITH p AS (
         SELECT min(a.entity_id) AS entity_id FROM animal a, ecdysis_taxon pt
          WHERE pt.tid = $1 AND (a.ecdysis_tid = pt.tid OR (a.rank = pt.rank AND a.scientific_name = pt.name))
       ), anchor AS (
         SELECT min(a.entity_id) AS entity_id FROM animal a, ecdysis_taxon xt
          WHERE xt.tid = $6 AND (a.ecdysis_tid = xt.tid OR (a.rank = xt.rank AND a.scientific_name = xt.name))
       )
       SELECT p.entity_id, $2, $3, $4, $5
       FROM p, anchor
       WHERE p.entity_id IS NOT NULL AND anchor.entity_id IS NOT NULL
         AND (p.entity_id = anchor.entity_id
              OR (SELECT x.anchor_id FROM animal_anchor x WHERE x.entity_id = p.entity_id) = anchor.entity_id)
         AND NOT EXISTS (SELECT 1 FROM animal a WHERE a.rank = $2 AND a.scientific_name = $3)`,
      [parentTid, rank, name, author, tid, anchorTid] as never,
    );
  }
  await matchAndFileAnimals(conn);
  // A node adopted under a marked node is covered by the mark (matchAndFileAnimals rebuilds it too; this one is kept so the
  // rule does not depend on what that function does).
  await rebuildExpertCoverage(conn);

  const adopted = (await (
    await conn.run(`
      SELECT s.name, t.rank, s.tid,
             coalesce(string_agg(c.name, '|' ORDER BY c.depth) FILTER (WHERE c.depth > 0 AND c.node IS NULL), '') AS ancestors
      FROM adopt_start s
      JOIN ecdysis_taxon t ON t.tid = s.tid
      JOIN adopt_chain c ON c.start = s.name
      WHERE s.name IN (SELECT start FROM adopt_reached)
        AND EXISTS (SELECT 1 FROM animal a WHERE a.ecdysis_tid = s.tid)
      GROUP BY s.name, t.rank, s.tid
      ORDER BY s.name`)
  ).getRows()) as [string, string, bigint, string][];
  return adopted.map(([name, rank, tid, ancestors]) => ({
    name,
    rank,
    tid: Number(tid),
    ancestors: ancestors === "" ? [] : ancestors.split("|"),
  }));
}
