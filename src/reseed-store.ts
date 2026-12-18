import { DuckDBConnection } from "@duckdb/node-api";
import { openDuckDb } from "./db.js";
import { rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { applySchema } from "./schema.js";
import { rebuildExpertCoverage } from "./expert-coverage.js";
import { loadDeterminerAliases } from "./determiner-aliases.js";
import { loadPlantList } from "./load-plant-list.js";
import { rebuildEcdysisAdoptable } from "./load-ecdysis-taxonomy.js";
import { refreshPlantCommonNames } from "./plant-common-names.js";
import {
  refuseReseedOfPrintedFile,
  refuseReseedOfPrintedStore,
  refuseToReplacePrintedStore,
  StoreRefused,
} from "./registry-guard.js";

/**
 * Rebuild a deployed store's model from the staging it already holds.
 *
 * The blow-away stance (docs/roadmap.md) covers a change to the schema, which
 * reaches a store nobody rebuilds as a migration (ADR 0006). It does not cover
 * a change to PROMOTION — the rules that derive the model from staged rows.
 * Those leave a deployed store shaped correctly and derived wrongly, which
 * `db:migrate --check` cannot see, because nothing has drifted: the tables are
 * right and the rows in them are stale. beeline-eyk was the first of these
 * (person identity and who collected each sample), and there will be more
 * before cutover.
 *
 * Re-promoting is the answer, and re-fetching is not: the staged sources are
 * already in the file. So this builds a fresh database from `schema/*.sql`,
 * exactly as `db:build` does, and carries across only what nothing can
 * re-derive — the staged legacy dump, and the iNat sync history whose
 * presence rows are the proof deletion detection reads (beeline-3hj).
 * Everything else is a pure function of those, and promotion recomputes it.
 *
 * What does NOT come across, deliberately: every model table, since deriving
 * them again is the point, and every intermediate table promotion builds
 * (legacy_person_map and friends), since promotion CREATEs them and would
 * fail on a second run. The taxonomy CSV is an input, not state — pass its
 * path to promotion the way a fresh ingest does.
 *
 * Ids are NOT carried. This builds a new database, so entity_id_seq starts at
 * 1 and every person, sample and specimen is renumbered anyway — there is no
 * sense in which a sync run's id is more permanent than a person's. ADR 0002
 * says as much: an entity_id is a per-store sequence draw, which is why the
 * person overlay refuses to key on one. Carrying them verbatim only forced
 * the sequence past ~700k, and every later reseed past the one before, so a
 * store's ids climbed by a million each time for no reason (beeline-eyk).
 *
 * The one thing that has to survive is the ASSOCIATION between a sync run and
 * the loads and presence rows that point at it, and that is 18 rows to remap.
 * Anything anchoring on staged observations later must key on inat_id and
 * content_hash for the same reason the overlay keys on names.
 */

/**
 * What comes across: the staged legacy dump, the iNat sync history, the job
 * log, and the places and taxa caches. Everything else in the store is a pure function
 * of these, and promotion recomputes it.
 *
 * inat_place is here because it is the one carried table promotion CANNOT
 * recompute: it comes from an outbound HTTP fetch, not from anything in the
 * store (src/fetch-places.ts, beeline-2yt). Leaving it out would be silent —
 * a reseeded store would resolve no observation to a state, and so give
 * nothing an atlas, until somebody noticed and ran the fetch again.
 * inat_place_absent comes with it for the same reason: it records which ids
 * iNat has already said it does not have, and losing it only costs the next
 * fetch one request per dead id (beeline-0oj) — but a carried verdict is
 * still a verdict, and asking again is not free of consequence, since it is
 * what makes inat_place_uncached non-empty until the answer comes back.
 *
 * ecdysis_taxon comes across on the same terms as inat_place: Ecdysis's
 * thesaurus is loaded from a fetch of somebody else's server
 * (src/load-ecdysis-taxonomy.ts, beeline-7gob), keyed by Ecdysis's own id,
 * and nothing in the store could rebuild it — a reseed that dropped it would
 * leave every animal node reading "not loaded" until somebody fetched it
 * again. old_label_sheet and old_printed_label (beeline-pmze.3) are carried whole, and old_printed_label_link by a person's rows only, since a rule's
 * can be written again by `pnpm old-labels:link`. discoverlife_name (beeline-pcno) is carried on the same terms. A store from before beeline-7gob holds ITIS instead, which is not
 * carried: nothing reads it any more.
 *
 * This list is DECLARATIVE — carryStaging copies each table by hand, because
 * three of them need their ids or their sync_run reference rewritten and no
 * loop expresses that. So the list can say a table is carried while nothing
 * copies it, which is exactly what happened when inat_place was added to it
 * (CodeRabbit on PR #19). A test now asserts the two agree: every name here
 * must arrive in a reseeded store, so the list is a claim something checks
 * rather than a comment that reads like one.
 */
export const CARRIED_TABLES = [
  "legacy_occurrence",
  "sync_run",
  "observation_load",
  "observation_seen",
  "job_run",
  "inat_place",
  "inat_place_absent",
  "inat_taxon",
  "inat_taxon_ancestor",
  "inat_taxon_replacement",
  "inat_taxon_absent",
  "plant_name_lookup",
  "plant_name_lookup_hit",
  "plant_name_lookup_hit_replacement",
  "observation_absent",
  "inat_user_orcid",
  "ecdysis_taxon",
  "discoverlife_name",
  "inat_sign_in",
  "session",
  "api_key",
  "api_key_use",
  "person_activity",
  "impersonation",
  "old_label_sheet",
  "old_printed_label",
  "old_printed_label_link",
  "old_label_batch",
] as const;

export interface ReseedCounts {
  carried: Record<string, number>;
  /**
   * What the source held that a reseed does not carry and the target
   * therefore lacks. Print runs and minted field numbers are not here,
   * because a source holding either is refused before anything is built
   * (beeline-83b8.13, src/registry-guard.ts): every one of those rows hangs
   * off an entity_id a reseed redraws, and a reseeded store would mint again
   * from the imported ceiling, issuing numbers that are already on pins.
   */
  leftBehind: {
    /**
     * Volunteers' determinations entered in Beeline, and what they had not
     * committed yet (beeline-bcq). Same reason as print runs: every row hangs
     * off a specimen and a person a reseed redraws, and before cutover the
     * sandbox's entries are rehearsals.
     */
    in_app_determination: number;
    determination_draft: number;
    determination_batch: number;
  };
  /** The next id promotion will draw — where the carried rows left off. */
  sequenceAt: number;
}

const scalar = async (conn: DuckDBConnection, sql: string): Promise<number> => {
  const [[v]] = (await (await conn.run(sql)).getRows()) as [[bigint | number | null]];
  return Number(v ?? 0);
};

// duckdb_tables() rather than information_schema, which reports the attached
// catalog under table_catalog and would need the schema name as well.
const tableExists = async (conn: DuckDBConnection, database: string, name: string) =>
  (await scalar(
    conn,
    `SELECT count(*) FROM duckdb_tables()
     WHERE database_name = '${database}' AND table_name = '${name}'`,
  )) > 0;

/**
 * Copy staged and synced state from `sourcePath` into an open connection to a
 * freshly built store. Missing source tables are skipped rather than fatal: a
 * store that never synced has no observation_load, and that is not an error.
 */
export async function carryStaging(
  conn: DuckDBConnection,
  sourcePath: string,
): Promise<ReseedCounts> {
  // The target's catalog is named after its file, so ask rather than assume.
  const [[target]] = (await (await conn.run(`SELECT current_database()`)).getRows()) as [[string]];
  await conn.run(`ATTACH '${sourcePath.replaceAll("'", "''")}' AS old (READ_ONLY)`);
  try {
    // reseedStore has asked already, before building anything; this is for a
    // caller that holds its own connection.
    await refuseReseedOfPrintedStore(conn, "old", sourcePath);
    const carried: Record<string, number> = {};
    const has = (table: string) => tableExists(conn, "old", table);
    const count = async (table: string) => {
      carried[table] = await scalar(conn, `SELECT count(*) FROM ${table}`);
    };

    // Not a schema table — load-legacy makes it — so it arrives whole. It
    // carries no ids of its own.
    if (await has("legacy_occurrence")) {
      await conn.run(`CREATE TABLE legacy_occurrence AS SELECT * FROM old.legacy_occurrence`);
      await count("legacy_occurrence");
    }

    if (await has("sync_run")) {
      // Not the runs that fetched photos of pinned specimens (schema/061):
      // their loads and presence rows are not carried, so a carried run would
      // read as the latest and say that iNaturalist returned nothing. The
      // next nightly fetches them whole.
      // The one association worth keeping: loads and presence rows point at
      // their run. Eighteen rows on a real store, so remapping them is cheaper
      // than the id arithmetic that preserving them used to cost.
      await conn.run(`CREATE OR REPLACE TEMP TABLE sync_run_id_map AS
        SELECT entity_id AS old_id, nextval('entity_id_seq') AS new_id FROM old.sync_run
        WHERE source NOT LIKE 'specimen-field:%'`);
      await conn.run(`INSERT INTO sync_run BY NAME
        SELECT s.* REPLACE (m.new_id AS entity_id)
        FROM old.sync_run s JOIN sync_run_id_map m ON m.old_id = s.entity_id`);
      await count("sync_run");

      // BY NAME with entity_id excluded, so the column's own default draws it.
      if (await has("observation_load")) {
        await conn.run(`INSERT INTO observation_load BY NAME
          SELECT o.* EXCLUDE (entity_id) REPLACE (m.new_id AS sync_run_id)
          FROM old.observation_load o JOIN sync_run_id_map m ON m.old_id = o.sync_run_id`);
        await count("observation_load");
      }
      // Not an entity (ADR 0002): a presence row is keyed by what it witnesses,
      // so only the run it points at is rewritten.
      if (await has("observation_seen")) {
        await conn.run(`INSERT INTO observation_seen BY NAME
          SELECT o.* REPLACE (m.new_id AS sync_run_id)
          FROM old.observation_seen o JOIN sync_run_id_map m ON m.old_id = o.sync_run_id`);
        await count("observation_seen");
      }
      await conn.run(`DROP TABLE sync_run_id_map`);
    }

    // Nothing points at a job run, so it simply takes a new id.
    if (await has("job_run")) {
      await conn.run(`INSERT INTO job_run BY NAME SELECT * EXCLUDE (entity_id) FROM old.job_run`);
      await count("job_run");
    }

    // Whole, ids and all: inat_place is keyed by iNaturalist's own place id,
    // not by entity_id_seq, so there is nothing to renumber. fetched_at comes
    // across with it — the row's value is when iNat was actually asked, and
    // rewriting it to now() would claim a freshness the reseed did not earn.
    //
    // The only carried table promotion cannot recompute: it comes from an
    // outbound fetch (src/fetch-places.ts), so losing it would leave a
    // reseeded store able to resolve no observation to a state, and therefore
    // to give nothing an atlas, with nothing to say why.
    if (await has("inat_place")) {
      await conn.run(`INSERT INTO inat_place BY NAME SELECT * FROM old.inat_place`);
      await count("inat_place");
    }
    // Same terms: keyed by iNat's id, and asked_at is when iNat actually
    // answered, which the reseed did not do.
    if (await has("inat_place_absent")) {
      await conn.run(`INSERT INTO inat_place_absent BY NAME SELECT * FROM old.inat_place_absent`);
      await count("inat_place_absent");
    }
    // The iNaturalist taxon cache (schema/066, beeline-rfkj.1), on the same
    // terms as inat_place: keyed by iNat's own ids, filled by an outbound
    // fetch nothing in the store can recompute, and fetched_at says when iNat
    // was actually asked. Not carrying it would cost about 120 requests to
    // refill, and a gap in which no host has a name; carrying it is four
    // copies. (Reseeding serves dev stores only: production is never
    // reseeded, ADR 0006.)
    for (const table of ["inat_taxon", "inat_taxon_ancestor", "inat_taxon_replacement", "inat_taxon_absent"]) {
      if (await has(table)) {
        await conn.run(`INSERT INTO ${table} BY NAME SELECT * FROM old.${table}`);
        await count(table);
      }
    }
    // What iNaturalist said about the old plant list's names (schema/067,
    // beeline-rfkj.2): about 1,400 requests, 29 minutes, to ask again. The
    // list itself is not carried: reseedStore loads it from git.
    for (const table of ["plant_name_lookup", "plant_name_lookup_hit", "plant_name_lookup_hit_replacement"]) {
      if (await has(table)) {
        await conn.run(`INSERT INTO ${table} BY NAME SELECT * FROM old.${table}`);
        await count(table);
      }
    }
    // Same terms as the places' verdicts, for observations (beeline-wcc6):
    // keyed by iNat's id, and its instants are when iNat answered. Dropped,
    // the flag on every sample citing a deleted observation would vanish
    // until the next nightly, and come back dated that night.
    if (await has("observation_absent")) {
      await conn.run(`INSERT INTO observation_absent BY NAME SELECT * FROM old.observation_absent`);
      await count("observation_absent");
    }
    // Same terms again: keyed by the iNat user id, which a rebuild does not
    // redraw, and fetched rather than derived (beeline-yaaj).
    if (await has("inat_user_orcid")) {
      await conn.run(`INSERT INTO inat_user_orcid BY NAME SELECT * FROM old.inat_user_orcid`);
      await count("inat_user_orcid");
    }
    // Ecdysis's thesaurus, whole and on inat_place's terms: keyed by
    // Ecdysis's id, fetched from outside the store, and not something
    // promotion can recompute. Legacy promotion then matches the rebuilt tree
    // against it (beeline-7gob).
    if (await has("ecdysis_taxon")) {
      await conn.run(`INSERT INTO ecdysis_taxon BY NAME SELECT * FROM old.ecdysis_taxon`);
      await count("ecdysis_taxon");
      // Derived from it, so rebuilt rather than carried (beeline-4wx3).
      await rebuildEcdysisAdoptable(conn);
    }
    // Discover Life's checklist, on the same terms: fetched from Zenodo and
    // keyed by its own line number, so promotion cannot recompute it
    // (beeline-pcno).
    if (await has("discoverlife_name")) {
      await conn.run(`INSERT INTO discoverlife_name BY NAME SELECT * FROM old.discoverlife_name`);
      await count("discoverlife_name");
    }
    // Who has signed in, their sessions, API keys, when they were last here and
    // who viewed Beeline as them (schema/012). Keyed by iNat user id and by
    // name, never by an entity_id, so they come across as they are — and they
    // did survive a reseed while they lived in the private store, a file a
    // reseed never touched (beeline-4tdh).
    for (const table of ["inat_sign_in", "session", "api_key", "person_activity", "impersonation"]) {
      if (await has(table)) {
        await conn.run(`INSERT INTO ${table} BY NAME SELECT * FROM old.${table}`);
        await count(table);
      }
    }
    // What the API keys did comes across too, with one exception to that rule:
    // the subject of a request about a sample is the sample's entity_id, which
    // this reseed redraws, so it would name a different sample afterwards. It
    // is left empty there. A job's name is kept (beeline-pnqr.6).
    if (await has("api_key_use")) {
      await conn.run(
        `INSERT INTO api_key_use BY NAME
         SELECT * REPLACE (CASE WHEN route LIKE '/api/v1/samples/%' THEN NULL ELSE subject END AS subject) FROM old.api_key_use`,
      );
      await count("api_key_use");
    }

    // Old Beeline's printed labels (schema/184, beeline-pmze.3): the sheets and
    // what they say are facts read off files that cannot be read again from
    // the store, so they come across whole. Of the links, only a person's rows
    // do: they are judgements nothing can recompute, and name an old record by
    // its _id and their author by iNaturalist user id, neither of which a
    // reseed redraws (a person's entity_id it does). So is the list of loads. A rule's rows are written again by
    // `pnpm old-labels:link` once the staging is back.
    for (const [table, where] of [
      ["old_label_sheet", ""],
      ["old_printed_label", ""],
      ["old_printed_label_link", " WHERE matched_by = 'person'"],
      ["old_label_batch", ""],
    ] as const) {
      if (await has(table)) {
        await conn.run(`INSERT INTO ${table} BY NAME SELECT * FROM old.${table}${where}`);
        await count(table);
      }
    }

    const leftBehind = {
      in_app_determination: await scalar(conn, `SELECT count(*) FROM old.determination WHERE channel = 'in_app'`),
      determination_draft: (await has("determination_draft")) ? await scalar(conn, `SELECT count(*) FROM old.determination_draft`) : 0,
      determination_batch: (await has("determination_batch")) ? await scalar(conn, `SELECT count(*) FROM old.determination_batch`) : 0,
    };

    // Scoped to the target: both catalogs are attached and both have a
    // sequence by this name, and reading the source's reported a number seven
    // hundred thousand too high while the store itself was fine.
    const sequenceAt =
      (await scalar(
        conn,
        `SELECT coalesce(max(last_value), 0) FROM duckdb_sequences()
         WHERE database_name = '${target}' AND sequence_name = 'entity_id_seq'`,
      )) + 1;
    return { carried, leftBehind, sequenceAt };
  } finally {
    await conn.run(`DETACH old`);
  }
}

/**
 * Build `targetPath` from the schema and carry `sourcePath`'s staging into it.
 * The target is replaced if it exists; the source is only ever read. A source
 * that has printed is refused before the target is touched, and so is a
 * target that has printed, since replacing it deletes it.
 */
export async function reseedStore(sourcePath: string, targetPath: string): Promise<ReseedCounts> {
  if (sourcePath === targetPath) {
    throw new Error("reseed writes a new store beside the old one — give it a different target path");
  }
  await refuseReseedOfPrintedFile(sourcePath);
  await refuseToReplacePrintedStore(targetPath, "db:reseed");
  await rm(targetPath, { force: true });
  const instance = await openDuckDb(targetPath);
  const conn = await instance.connect();
  try {
    await applySchema(conn);
    // Built from the schema, so current by construction (ADR 0006): stamp the
    // migrations rather than run them, exactly as db:build does.
    const { baseline } = await import("./migrate.js");
    await baseline(conn);
    // The lookups are carried and the list they are about is not, so load it
    // here (offline, from git): the carried lookups read as answers at once.
    await loadPlantList(conn, { refresh: false });
    const carried = await carryStaging(conn, sourcePath);
    // The cache and the lookups arrived after the list was loaded.
    await refreshPlantCommonNames(conn);
    await loadDeterminerAliases(conn);
    await rebuildExpertCoverage(conn);
    return carried;
  } finally {
    conn.closeSync();
  }
}

// CLI: pnpm db:reseed <source.duckdb> <target.duckdb>
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [source, target] = process.argv.slice(2);
  if (!source || !target) {
    console.error("usage: pnpm db:reseed <source.duckdb> <target.duckdb>");
    console.error("The source must not be open — one process owns a store (ADR 0005).");
    process.exit(2);
  }
  const counts = await reseedStore(source, target).catch((err: unknown) => {
    if (!(err instanceof StoreRefused)) throw err;
    console.error(err.message);
    process.exit(1);
  });
  console.log(JSON.stringify(counts, null, 2));
  const { in_app_determination, determination_draft, determination_batch } = counts.leftBehind;
  if (in_app_determination + determination_draft + determination_batch > 0) {
    console.log(
      `\nLeft behind: ${in_app_determination} determination(s) entered in Beeline, ${determination_draft} uncommitted ` +
        `draft(s) and ${determination_batch} batch row(s). A reseed carries none of them.`,
    );
  }
  console.log(
    `\n${target} has the schema and ${source}'s staging, and no model.\n` +
      `Derive it: pnpm legacy:promote ${target} && pnpm inat:fetch-places ${target} && ` +
      `pnpm inat:promote ${target} && pnpm inat:backfill-accounts ${target} && ` +
      `pnpm elevation:derive ${target}\n` +
      `If the promote step says the thesaurus holds no subfamily or tribe, load them with: pnpm ecdysis:taxonomy ${target} --cached`,
  );
}
