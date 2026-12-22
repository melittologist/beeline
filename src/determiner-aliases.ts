import { fileURLToPath } from "node:url";
import type { DuckDBConnection } from "@duckdb/node-api";

const sqlString = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * The names a determiner is written under, kept in the store (beeline-jwjf, Peter, 2026-12-15). `ingest/determiner-aliases.csv`
 * is the curated list, as for the Ecdysis loader and legacy promotion, which read it at load time. The store keeps it as
 * well, in `determiner_alias`, because determination_judged reads a determination with no `determiner_id` as the person
 * its name belongs to, through that table and nothing else. Loaded as the plant list is: on `db:build`, on `db:reseed`,
 * at every boot (a deploy is what changes the file), and by the nightly check, which also catches a person created
 * after the alias was written.
 */
export const DETERMINER_ALIASES_PATH = fileURLToPath(new URL("../ingest/determiner-aliases.csv", import.meta.url));

/**
 * The SQL for the rows of the alias file: `alias` and `person`, both trimmed, leaving out a row where either is blank. The Ecdysis
 * loader and the expert sheet loader read the file through it, as `loadDeterminerAliases` does, so that every reader of the file reads
 * the same rows.
 */
export function determinerAliasRowsSql(path: string = DETERMINER_ALIASES_PATH): string {
  return `SELECT trim(alias) AS alias, trim(person) AS person
    FROM read_csv(${sqlString(path)}, header = true, all_varchar = true)
    WHERE trim(coalesce(alias, '')) <> '' AND trim(coalesce(person, '')) <> ''`;
}

/**
 * Brings `determiner_alias` level with the CSV. A row binds to the person whose display name it gives, when exactly one
 * person has that name, and keeps that person: a display name is reused (CONTEXT.md), and a name that later belongs to
 * someone else must not hand them the old person's determinations. When the person the row was bound to is no longer the one person
 * with the name (renamed, or shared with someone), the row is released: `person_id` becomes NULL, the names it covers are judged on the source's word, and it
 * is not bound again by this load. A curator rebinds by changing the `person` in the CSV, which resolves the new name
 * afresh. A row that was never bound (no one had the name yet) binds when someone does. Returns how many rows the table
 * held before.
 */
export async function loadDeterminerAliases(conn: DuckDBConnection, path: string = DETERMINER_ALIASES_PATH): Promise<number> {
  // One row for each name once case and surrounding space are ignored (a name given two people was refused above).
  const source = `
    SELECT g.alias_key, g.alias, g.person, g.person_id,
           o.person_id AS old_id
    FROM (
      SELECT a.alias_key, min(a.alias) AS alias, min(a.person) AS person,
             CASE WHEN count(DISTINCT a.person) = 1
                   AND (SELECT count(*) FROM person p WHERE p.display_name = min(a.person)) = 1
                  THEN (SELECT min(p.entity_id) FROM person p WHERE p.display_name = min(a.person)) END AS person_id
      FROM (SELECT lower(alias) AS alias_key, alias, person FROM (${determinerAliasRowsSql(path)})) a
      GROUP BY a.alias_key) g
    LEFT JOIN determiner_alias o ON o.alias_key = g.alias_key`;
  // One alias given two people is a conflict in the file, not a change of person: the load is refused and the table keeps
  // what it had, so nobody is bound (or rebound) by a guess.
  const conflicts = (await (await conn.run(`
    SELECT min(alias), string_agg(DISTINCT person, ' and ' ORDER BY person)
    FROM (${determinerAliasRowsSql(path)})
    GROUP BY lower(alias) HAVING count(DISTINCT person) > 1 ORDER BY 1`)).getRows()) as Array<[string, string]>;
  if (conflicts.length > 0) {
    throw new Error(`ingest/determiner-aliases.csv gives one alias to two people, so no alias was loaded: ${conflicts.map(([a, p]) => `"${a}" is given to ${p}`).join("; ")}`);
  }
  const before = Number(((await (await conn.run("SELECT count(*) FROM determiner_alias")).getRows()) as [[bigint]])[0][0]);
  await conn.run(`
    MERGE INTO determiner_alias t USING (${source}) s ON t.alias_key = s.alias_key
    WHEN MATCHED AND t.person IS DISTINCT FROM s.person
      THEN UPDATE SET alias = s.alias, person = s.person, person_id = s.person_id, released = FALSE
    WHEN MATCHED AND s.old_id IS NOT NULL AND s.person_id IS DISTINCT FROM s.old_id
      THEN UPDATE SET alias = s.alias, person_id = NULL, released = TRUE
    WHEN MATCHED AND s.old_id IS NULL AND NOT t.released AND s.person_id IS NOT NULL
      THEN UPDATE SET alias = s.alias, person_id = s.person_id
    WHEN MATCHED AND t.alias IS DISTINCT FROM s.alias
      THEN UPDATE SET alias = s.alias
    WHEN NOT MATCHED THEN INSERT (alias_key, alias, person, person_id, released) VALUES (s.alias_key, s.alias, s.person, s.person_id, FALSE)
    WHEN NOT MATCHED BY SOURCE THEN DELETE`);
  return before;
}

/** The aliases released because the person they were written for no longer has the name: "alias (written for person)". */
export async function releasedDeterminerAliases(conn: DuckDBConnection): Promise<string[]> {
  const r = await conn.run("SELECT alias, person FROM determiner_alias WHERE released ORDER BY alias_key");
  return ((await r.getRows()) as Array<[string, string]>).map((x) => `${x[0]} (written for ${x[1]})`);
}

/**
 * Names on expert determinations with no determiner_id that belong to exactly one person (display name, case and space
 * ignored) and are not in the alias table, so a future case is seen and added to the CSV. Reports only.
 */
export async function unaliasedDeterminerNames(conn: DuckDBConnection): Promise<string[]> {
  const r = await conn.run(`
    SELECT DISTINCT trim(d.determiner_name)
    FROM determination_by_source d
    WHERE d.source_said_expert AND d.determiner_id IS NULL AND d.determiner_name IS NOT NULL
      AND (SELECT count(*) FROM person p WHERE lower(trim(p.display_name)) = lower(trim(d.determiner_name))) = 1
      AND NOT EXISTS (SELECT 1 FROM determiner_alias a WHERE a.alias_key = lower(trim(d.determiner_name)))
    ORDER BY 1`);
  return ((await r.getRows()) as Array<[string]>).map((x) => String(x[0]));
}

/** The nightly's closing check: refreshes the table, and returns a message naming any unaliased names, or null. */
export async function checkDeterminerNames(conn: DuckDBConnection): Promise<string | null> {
  await loadDeterminerAliases(conn);
  const names = await unaliasedDeterminerNames(conn);
  const released = await releasedDeterminerAliases(conn);
  const said: string[] = [];
  if (names.length > 0) said.push(`expert determinations name people without an alias, so they are judged on the source's word: ${names.join(", ")} (add them to ingest/determiner-aliases.csv)`);
  if (released.length > 0) said.push(`these aliases no longer name the person they were written for, so they are judged on the source's word: ${released.join(", ")} (change the person in ingest/determiner-aliases.csv to bind them again)`);
  return said.length === 0 ? null : said.join("; ");
}

/** At boot: a list that cannot be read costs the judgement of those names, not the service, so it is reported and the boot goes on. */
export async function loadDeterminerAliasesAtBoot(connect: () => Promise<DuckDBConnection>, report: (err: unknown) => void = () => {}): Promise<void> {
  try {
    const conn = await connect();
    try {
      await loadDeterminerAliases(conn);
    } finally {
      conn.closeSync();
    }
  } catch (err) {
    report(err);
  }
}
