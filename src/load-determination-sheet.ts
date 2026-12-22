import type { DuckDBConnection } from "@duckdb/node-api";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { unzipSync, strFromU8 } from "fflate";
import { adoptEcdysisNames, type AdoptedName } from "./adopt-ecdysis.js";
import { csvCell } from "./app/listings.js";
import { determinerAliasRowsSql } from "./determiner-aliases.js";
import { readSexAndCaste, readWrittenDate } from "./determination-fields.js";
import { determinerKey, readDeterminer, type DeterminerAlias, type KnownPerson } from "./determiner-name.js";
import { DEFAULT_DB } from "./person-change.js";
import { readReceived } from "./received-files.js";

/**
 * A taxonomist's or an atlas lead's own sheet of expert determinations, one
 * row per specimen, onto the specimens it names (beeline-t8zv). The first was
 * the Idaho Bee Atlas's of November 2026: every Idaho bee a qualified
 * determiner had named to at least genus, 2,140 rows, sent by Karleen Davis.
 *
 * The file comes from `pnpm received:fetch` (src/received-files.ts), whose
 * directory says which Drive file it is and when it was sent; those are the
 * provenance kept in worksheet_determination, beside the tab and row. The
 * channel is `worksheet_import` with is_expert true: DuckDB cannot add a
 * channel value to a deployed store's CHECK (ADR 0006), and a sheet is what
 * the channel already names.
 *
 * Columns are Darwin Core terms, matched by header: `fieldNumber`, `genus`
 * and `identifiedBy` are required, `family`, `specificEpithet`, `sex` and
 * `dateIdentified` are read when present (`ID Date` is read as the last, the
 * header Idaho's second sheet gave it). `recordedBy` or `lastName`, and `eventDate` or
 * `verbatimEventDate`, are there to confirm the number: a row whose collector
 * is none of its specimen's collectors, or whose date falls outside its
 * sample's, is held, because a number typed into a sheet is the likeliest
 * thing in it to be wrong. Every cell is trimmed of white space of every kind
 * JavaScript's trim() removes (spaces, tabs, line breaks, no-break spaces), so
 * the SQL and the readers see one text: a field number or a name with a line
 * break after it is read, and a cell of only white space is blank.
 *
 * What is recorded is what the sheet says, and nothing is guessed:
 * - The name is the genus and the epithet, through ingest/taxon-aliases.csv
 *   for spelling, as written in `verbatim_identification`. `sp.` or `spp.` as
 *   an epithet is a determination to genus. A name the tree lacks and
 *   Ecdysis's thesaurus accepts is adopted from it (src/adopt-ecdysis.ts);
 *   any other is held, since a name is a taxonomist's decision.
 * - A family that is not the family the tree files the name under is held.
 * - The determiner goes through ingest/determiner-aliases.csv, as legacy
 *   promotion's do, and a person that file names who is not in the store yet
 *   is created, as promotion creates them. A spelling the file does not
 *   know is held: who determined a bee is a fact somebody has to state. A
 *   blank `identifiedBy` is recorded with no determiner, because the sheet's
 *   author vouches that its rows are an expert's. The name is read by
 *   readDeterminer (src/determiner-name.ts) and compared by determinerKey,
 *   which ignores capitals, full stops and runs of spaces, with the alias file
 *   as the only way to a person (a display name or a short form does not
 *   name one). Two people the name could mean, or two alias lines that give
 *   it to different people, hold the row as `determiner_ambiguous`. Two
 *   people count as one name when their display names differ only in
 *   capitals, full stops or spacing. The detail in held.csv names each
 *   person with their id. Two remedies: where two people match the name an
 *   alias gives, a display name has to change (the alias file cannot name a
 *   person by id) before the sheet is loaded again; where two alias lines
 *   give the written name to different people, ingest/determiner-aliases.csv
 *   has to be corrected. A person the file names in two spellings that
 *   differ so, and who is not in the store, is created once, under the first
 *   spelling in the order of alias and then person.
 * - The sex is read by readSexAndCaste (src/determination-fields.ts): female,
 *   male and gynandromorph, `f` and `m`, and a caste word in the sex column
 *   (queen, gyne, worker, drone), which is recorded as that caste with the sex
 *   it implies.
 * - A specimen whose determination of record already says the same — the
 *   same name, the same determiner, the same sex where the sheet gives
 *   one, and the same caste where it gives one — is skipped; anything else is
 *   recorded, now, and so supersedes what was there, an earlier expert's
 *   included. The result lists those.
 * - The date of a determination is read by readWrittenDate
 *   (src/determination-fields.ts) with the forms a spreadsheet brings: a day,
 *   a month (YYYY-MM) or a bare year, kept as a month or a year
 *   (determined_on_precision). A date the row cannot have — after
 *   today, or wholly before its sample was collected — is held. The date that
 *   confirms the number counts only as a day. A row that
 *   is skipped because its determination already stands gives that
 *   determination its date when it has none, as the Ecdysis loader fills sex
 *   and caste: the date is a missing fact about the same event, not a new
 *   assertion. A date already there is kept, and the result lists any the
 *   sheet disagrees with (beeline-e5ao).
 *
 * Loading the same file again records nothing it recorded before.
 */

export const HELD_REASONS = [
  "no_number",
  "repeated_number",
  "no_specimen",
  "ambiguous_number",
  "collector_disagrees",
  "date_unreadable",
  "date_disagrees",
  "name_unreadable",
  "name_unknown",
  "family_disagrees",
  "identified_unreadable",
  "identified_disagrees",
  "sex_unreadable",
  "determiner_unknown",
  "determiner_ambiguous",
] as const;
export type HeldReason = (typeof HELD_REASONS)[number];

export const HELD_COLUMNS = ["row", "field_number", "reason", "family", "genus", "specificEpithet", "sex", "identifiedBy", "detail"] as const;

export const DEFAULT_DETERMINER_ALIASES = new URL("../ingest/determiner-aliases.csv", import.meta.url).pathname;
export const DEFAULT_TAXON_ALIASES = new URL("../ingest/taxon-aliases.csv", import.meta.url).pathname;

export interface DeterminationSheetOptions {
  /** A directory written by `pnpm received:fetch`. */
  dir: string;
  /** The tab; the workbook's first by default. */
  sheet?: string;
  determinerAliases?: string;
  taxonAliases?: string;
  /** Where the held rows go; `held.csv` in the directory by default. */
  heldPath?: string;
  dryRun?: boolean;
  now?: Date;
}

export interface DeterminationSheetResult {
  file: string;
  driveId: string;
  sheet: string;
  rows: number;
  recorded: number;
  /** Recorded over an expert determination of record that said something else. */
  supersededExpert: Array<{ fieldNumber: string; was: string; wasBy: string | null; now: string; nowBy: string | null }>;
  alreadyRecorded: number;
  alreadyLoaded: number;
  /** Determinations that already stood, given the sheet's date where they had none. */
  dated: number;
  /** Determinations that already stood with a date other than the sheet's, which is kept. */
  dateKept: Array<{ fieldNumber: string; stands: string; sheet: string }>;
  held: Record<HeldReason, number>;
  /** Held rows by season: on a sample of an active season, or of a settled one. */
  heldBySeason: { active: number; settled: number; noSpecimen: number };
  adopted: AdoptedName[];
  createdPeople: string[];
  /**
   * People the sheet's recorded rows name whom staff have not marked for the names the rows give. The rows are stored as
   * the sheet said (an expert's), but do not count as an expert's until staff mark the person (beeline-jwjf).
   */
  notCounted: string[];
  byDeterminer: Array<{ identifiedBy: string | null; person: string | null; rows: number; recorded: number; held: number }>;
  heldPath: string;
}

const sqlString = (s: string) => `'${s.replaceAll("'", "''")}'`;

const all = async (conn: DuckDBConnection, sql: string, params: unknown[] = []) =>
  (await (await conn.run(sql, params as never)).getRows()) as unknown[][];
const one = async (conn: DuckDBConnection, sql: string) => Number((await all(conn, sql))[0]?.[0] ?? 0);

/** The first tab's name, from the workbook itself: read_xlsx reads the first tab without saying which. */
async function firstSheet(path: string): Promise<string> {
  const files = unzipSync(new Uint8Array(await readFile(path)), { filter: (f) => f.name === "xl/workbook.xml" });
  const xml = files["xl/workbook.xml"];
  const name = xml === undefined ? undefined : /<sheet\b[^>]*\bname="([^"]*)"/.exec(strFromU8(xml))?.[1];
  if (name === undefined) throw new Error(`${path}: no sheet named in xl/workbook.xml`);
  // One pass, so &amp;lt; becomes &lt; rather than being decoded twice into <.
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return name.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => entities[e]!);
}

/**
 * A cell without the white space around it, as JavaScript's trim() removes it, which is what the readers use. DuckDB's trim removes
 * spaces only, and RE2's \s is ASCII and leaves out the vertical tab, so the rest is spelled out: no-break space, byte order mark,
 * Ogham space mark, the en and em spaces, the line and paragraph separators, and the ideographic space.
 */
const TRIM_SQL = (col: string) => {
  const white = String.raw`[\s\x{000B}\x{00A0}\x{FEFF}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}]`;
  return `regexp_replace(${col}, '^${white}+|${white}+$', '', 'g')`;
};

/** A family name folded to letters, so O'Loughlin and OLoughlin are one. */
const FOLD = (col: string) => `lower(regexp_replace(${col}, '[^A-Za-z]', '', 'g'))`;

export async function loadDeterminationSheet(conn: DuckDBConnection, opts: DeterminationSheetOptions): Promise<DeterminationSheetResult> {
  const received = await readReceived(opts.dir);
  if (extname(received.path).toLowerCase() !== ".xlsx") throw new Error(`${received.path}: not a .xlsx`);
  const sheet = opts.sheet ?? (await firstSheet(received.path));
  const heldPath = opts.heldPath ?? join(opts.dir, "held.csv");
  const now = opts.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  await conn.run("INSTALL excel; LOAD excel");
  const source = `read_xlsx(${sqlString(received.path)}, sheet = ${sqlString(sheet)}, header = true, all_varchar = true, stop_at_empty = false)`;
  const present = new Set((await all(conn, `DESCRIBE SELECT * FROM ${source}`)).map((r) => String(r[0])));
  for (const required of ["fieldNumber", "genus", "identifiedBy"]) {
    if (!present.has(required)) throw new Error(`${received.name}, tab ${sheet}: no ${required} column`);
  }
  const col = (...names: string[]) => {
    const name = names.find((n) => present.has(n));
    return name === undefined ? "CAST(NULL AS VARCHAR)" : `nullif(${TRIM_SQL(`"${name}"`)}, '')`;
  };

  await conn.run("BEGIN TRANSACTION");
  try {
    // Every row with anything in it, numbered as the sheet numbers it: the
    // header is row 1.
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_row AS
      SELECT CAST(ordinality + 1 AS INTEGER) AS row_number,
             ${col("fieldNumber")} AS field_number, ${col("family")} AS family, ${col("genus")} AS genus,
             ${col("specificEpithet")} AS epithet, ${col("sex")} AS sex_text, ${col("identifiedBy")} AS identified_by,
             ${col("recordedBy", "lastName")} AS collector, ${col("eventDate", "verbatimEventDate")} AS date_text,
             ${col("dateIdentified", "ID Date")} AS identified_text
      FROM ${source} WITH ORDINALITY
      WHERE coalesce(${col("fieldNumber")}, ${col("genus")}, ${col("specificEpithet")}, ${col("identifiedBy")}) IS NOT NULL`);

    await conn.run(`CREATE OR REPLACE TEMP TABLE ds_taxon_alias AS
      SELECT trim(rank) AS rank, trim(alias) AS alias, trim(name) AS name
      FROM read_csv(${sqlString(opts.taxonAliases ?? DEFAULT_TAXON_ALIASES)}, header = true, all_varchar = true)`);
    await conn.run(`CREATE OR REPLACE TEMP TABLE ds_determiner_alias AS
      ${determinerAliasRowsSql(opts.determinerAliases ?? DEFAULT_DETERMINER_ALIASES)}`);

    // The shared readers are in TypeScript, so each distinct text a column holds is read once here and the reading is joined
    // below, in ds_parsed, where the SQL it replaces stood.
    const distinct = async (column: string) =>
      (await all(conn, `SELECT DISTINCT ${column} FROM ds_row WHERE ${column} IS NOT NULL ORDER BY 1`)).map((r) => String(r[0]));
    const fill = async (table: string, columns: string, tuples: string[]) => {
      await conn.run(`CREATE OR REPLACE TEMP TABLE ${table} (${columns})`);
      for (let i = 0; i < tuples.length; i += 500) await conn.run(`INSERT INTO ${table} VALUES ${tuples.slice(i, i + 500).join(", ")}`);
    };
    const dateOrNull = (d: string | null) => (d === null ? "NULL" : `DATE ${sqlString(d)}`);
    const textOrNull = (t: string | null) => (t === null ? "NULL" : sqlString(t));

    // The date identified and the event date: first and last day the text can mean, and how precisely it said it.
    const dateTexts = [...new Set([...(await distinct("identified_text")), ...(await distinct("date_text"))])];
    await fill(
      "ds_date_reading",
      "text VARCHAR, first_day DATE, last_day DATE, precision VARCHAR",
      dateTexts.map((t) => {
        const r = readWrittenDate(t, { sheetForms: true });
        return r.kind === "date"
          ? `(${sqlString(t)}, ${dateOrNull(r.first)}, ${dateOrNull(r.last)}, ${sqlString(r.precision)})`
          : `(${sqlString(t)}, NULL, NULL, NULL)`;
      }),
    );

    // The sex column: the sex and the caste it says, or not readable.
    await fill(
      "ds_sex_reading",
      "text VARCHAR, readable BOOLEAN, sex VARCHAR, caste VARCHAR",
      (await distinct("sex_text")).map((t) => {
        const r = readSexAndCaste(t, null);
        return r.kind === "read" ? `(${sqlString(t)}, true, ${textOrNull(r.sex)}, ${textOrNull(r.caste)})` : `(${sqlString(t)}, false, NULL, NULL)`;
      }),
    );

    // The determiner: the person each written name names, found through the alias file only.
    const aliasRows: DeterminerAlias[] = (await all(conn, `SELECT alias, person FROM ds_determiner_alias ORDER BY alias, person`)).map((r) => ({ alias: String(r[0]), person: String(r[1]) }));
    const people: KnownPerson[] = (
      await all(conn, `SELECT entity_id, display_name, given_name, family_name FROM person WHERE display_name IS NOT NULL ORDER BY entity_id`)
    ).map((r) => ({ id: Number(r[0]), name: String(r[1]), given: r[2] === null ? null : String(r[2]), family: r[3] === null ? null : String(r[3]) }));
    // One display name for each person the alias file names, whichever way it is spelled: the first in this fixed order.
    const spelledAs = new Map<string, string>();
    for (const a of aliasRows) if (!spelledAs.has(determinerKey(a.person))) spelledAs.set(determinerKey(a.person), a.person);
    const withId = (p: { id: number; name: string }) => `${p.name} (person ${p.id})`;
    await fill(
      "ds_determiner_reading",
      "text VARCHAR, kind VARCHAR, person_id INTEGER, create_name VARCHAR, detail VARCHAR",
      (await distinct("identified_by")).map((t) => {
        const r = readDeterminer(t, aliasRows, people, { matchDisplayNames: false, shortNames: false });
        if (r.kind === "person") return `(${sqlString(t)}, 'person', ${r.person.id}, NULL, NULL)`;
        if (r.kind === "unknown") return `(${sqlString(t)}, 'unknown', NULL, ${textOrNull(r.aliasPeople[0] === undefined ? null : (spelledAs.get(determinerKey(r.aliasPeople[0])) ?? null))}, NULL)`;
        if (r.kind === "ambiguous") {
          const key = determinerKey(t);
          const named = [...new Set(aliasRows.filter((a) => determinerKey(a.alias) === key).map((a) => a.person))];
          const found = r.people.map(withId).join(", ");
          const detail =
            new Set(named.map(determinerKey)).size > 1
              ? `the alias file gives ${t} to different people: ${named.join(", ")}${found === "" ? "" : `; the store holds ${found}`}`
              : `${r.people.length} people could be meant: ${found}`;
          return `(${sqlString(t)}, 'ambiguous', NULL, NULL, ${sqlString(detail)})`;
        }
        return `(${sqlString(t)}, 'none', NULL, NULL, NULL)`;
      }),
    );

    // What each row asserts, and what confirms its number.
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_parsed AS
      WITH r AS (
        SELECT *,
               CASE WHEN lower(epithet) IN ('sp', 'sp.', 'spp', 'spp.') THEN NULL ELSE epithet END AS species_epithet
        FROM ds_row
      ), g AS (
        SELECT r.*, coalesce(ga.name, r.genus) AS genus_name
        FROM r LEFT JOIN ds_taxon_alias ga ON ga.rank = 'genus' AND ga.alias = r.genus
      )
      SELECT g.*,
             concat_ws(' ', genus, epithet) AS verbatim,
             regexp_full_match(coalesce(genus, ''), '[A-Z][a-z]+')
               AND (species_epithet IS NULL OR regexp_full_match(species_epithet, '[a-z]+(-[a-z]+)?')) AS name_readable,
             CASE WHEN species_epithet IS NULL THEN 'genus' ELSE 'species' END AS rank,
             CASE WHEN species_epithet IS NULL THEN genus_name
                  ELSE coalesce(sa.name, concat(genus_name, ' ', species_epithet)) END AS name,
             sx.sex, sx.caste, coalesce(sx.readable, false) AS sex_readable,
             -- The date that confirms the number counts only as a day: a month or a year confirms nothing.
             CASE WHEN ev.precision = 'day' THEN ev.first_day END AS event_date,
             idr.first_day AS identified_on,
             -- The store's column takes 'month' and 'year' only; a day is NULL.
             CASE WHEN idr.precision IN ('month', 'year') THEN idr.precision END AS identified_precision,
             -- The last day the date can mean: a year's is its 31 December, a month's its last day.
             idr.last_day AS identified_by_end,
             dr.kind AS det_kind, dr.person_id AS det_person_id, dr.create_name AS det_create, dr.detail AS det_detail,
             (SELECT count(*) FROM ds_row x WHERE x.field_number = g.field_number) AS times_in_sheet
      FROM g
      LEFT JOIN ds_sex_reading sx ON sx.text = g.sex_text
      LEFT JOIN ds_date_reading ev ON ev.text = g.date_text
      LEFT JOIN ds_date_reading idr ON idr.text = g.identified_text
      LEFT JOIN ds_determiner_reading dr ON dr.text = g.identified_by
      LEFT JOIN ds_taxon_alias sa ON sa.rank = 'species' AND sa.alias = concat(g.genus, ' ', g.species_epithet)`);

    // The specimen each number names, when exactly one does, and what its sample says.
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_matched AS
      SELECT p.*,
             (SELECT count(*) FROM specimen s WHERE s.field_number = p.field_number) AS specimens,
             (SELECT min(s.entity_id) FROM specimen s WHERE s.field_number = p.field_number) AS specimen_id
      FROM ds_parsed p`);
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_sample AS
      SELECT m.row_number, sa.entity_id AS sample_id, sa.date_start, sa.date_end,
             sa.entity_id IN (SELECT sample_id FROM settled_sample) AS settled,
             EXISTS (SELECT 1 FROM sample_collector sc JOIN person pe ON pe.entity_id = sc.person_id
                     WHERE sc.sample_id = sa.entity_id
                       AND (${FOLD("pe.family_name")} = ${FOLD("m.collector")} OR ${FOLD("pe.display_name")} = ${FOLD("m.collector")})) AS collector_matches
      FROM ds_matched m JOIN specimen sp ON sp.entity_id = m.specimen_id JOIN sample sa ON sa.entity_id = sp.sample_id
      WHERE m.specimens = 1`);

    // Holding, in order: the first reason a row cannot be placed is its reason.
    // The name comes after the number, since adopting a name for a row that
    // would be held anyway would change the tree for nothing.
    const holdBeforeName = `
      CASE
        WHEN m.field_number IS NULL THEN 'no_number'
        WHEN m.times_in_sheet > 1 THEN 'repeated_number'
        WHEN m.specimens = 0 THEN 'no_specimen'
        WHEN m.specimens > 1 THEN 'ambiguous_number'
        WHEN m.collector IS NOT NULL AND NOT s.collector_matches THEN 'collector_disagrees'
        WHEN m.date_text IS NOT NULL AND m.event_date IS NULL THEN 'date_unreadable'
        WHEN m.event_date IS NOT NULL AND NOT (m.event_date BETWEEN s.date_start AND s.date_end) THEN 'date_disagrees'
        WHEN m.identified_text IS NOT NULL AND m.identified_on IS NULL THEN 'identified_unreadable'
        WHEN m.identified_on > DATE ${sqlString(today)} OR m.identified_by_end < s.date_start THEN 'identified_disagrees'
        WHEN NOT m.name_readable THEN 'name_unreadable'
        WHEN m.sex_text IS NOT NULL AND NOT m.sex_readable THEN 'sex_unreadable'
        WHEN m.det_kind = 'ambiguous' THEN 'determiner_ambiguous'
        -- Text that names nobody (only full stops) is not a blank cell, so it is held like a name the file lacks.
        -- Fails closed: any name that is neither a person nor one to create is held, whatever its reading (or lack of one).
        WHEN m.identified_by IS NOT NULL
             AND NOT coalesce(m.det_kind = 'person' OR (m.det_kind = 'unknown' AND m.det_create IS NOT NULL), false) THEN 'determiner_unknown'
      END`;
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_outcome AS
      SELECT m.*, s.settled, ${holdBeforeName} AS outcome, CAST(NULL AS INTEGER) AS animal_id, CAST(NULL AS VARCHAR) AS detail
      FROM ds_matched m LEFT JOIN ds_sample s USING (row_number)`);
    await conn.run(`UPDATE ds_outcome SET detail = det_detail WHERE outcome = 'determiner_ambiguous'`);

    const unplaced = (
      await all(
        conn,
        `SELECT DISTINCT o.name FROM ds_outcome o
         WHERE o.outcome IS NULL AND NOT EXISTS (SELECT 1 FROM animal a WHERE a.rank = o.rank AND a.scientific_name = o.name)`,
      )
    ).map((r) => String(r[0]));
    const adopted = await adoptEcdysisNames(conn, unplaced);

    await conn.run(`
      UPDATE ds_outcome o SET animal_id = (SELECT min(a.entity_id) FROM animal a WHERE a.rank = o.rank AND a.scientific_name = o.name)
      WHERE o.outcome IS NULL`);
    await conn.run(`UPDATE ds_outcome SET outcome = 'name_unknown', detail = name WHERE outcome IS NULL AND animal_id IS NULL`);
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_family AS
      WITH RECURSIVE up(node_id, anc_id) AS (
        SELECT DISTINCT animal_id, animal_id FROM ds_outcome WHERE animal_id IS NOT NULL
        UNION ALL
        SELECT up.node_id, a.filed_under_id FROM up JOIN animal_tree a ON a.entity_id = up.anc_id WHERE a.filed_under_id IS NOT NULL
      )
      SELECT up.node_id, a.scientific_name AS family FROM up JOIN animal a ON a.entity_id = up.anc_id WHERE a.rank = 'family'`);
    await conn.run(`
      UPDATE ds_outcome o SET outcome = 'family_disagrees',
             detail = concat('filed under ', coalesce((SELECT f.family FROM ds_family f WHERE f.node_id = o.animal_id), 'no family'))
      WHERE o.outcome IS NULL AND o.family IS NOT NULL
        AND o.family IS DISTINCT FROM (SELECT f.family FROM ds_family f WHERE f.node_id = o.animal_id)`);

    // The determiners the rows to record name, created where the alias file
    // names a person the store does not hold — as legacy promotion does.
    const toCreate = (
      await all(
        conn,
        `SELECT DISTINCT det_create FROM ds_outcome WHERE outcome IS NULL AND det_create IS NOT NULL ORDER BY 1`,
      )
    ).map((r) => String(r[0]));
    for (const name of toCreate) {
      const parts = name.split(" ");
      const [given, family] = parts.length === 2 ? parts : [null, null];
      await conn.run(`INSERT INTO person (display_name, given_name, family_name) VALUES ($1, $2, $3)`, [name, given, family] as never);
    }
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_candidate AS
      SELECT o.*, coalesce(o.det_person_id, (SELECT min(p.entity_id) FROM person p WHERE p.display_name = o.det_create)) AS determiner_id
      FROM ds_outcome o`);

    // Recorded before, from this file; or already what the specimen says. The second is idempotence, so it reads what
    // the source said (source_said_expert), and compares with that determiner's own newest such row for the specimen, not the
    // record (which another row can hold): a re-sent sheet by an unmarked person is still recognised as recorded.
    await conn.run(`
      UPDATE ds_candidate c SET outcome = 'already_loaded'
      WHERE c.outcome IS NULL AND EXISTS (
        SELECT 1 FROM worksheet_determination w JOIN determination d ON d.entity_id = w.determination_id
        WHERE w.file_id = ${sqlString(received.id)} AND w.sheet = ${sqlString(sheet)} AND w.row_number = c.row_number
          AND d.specimen_id = c.specimen_id)`);
    // The matched determination is carried with the row (matched_id), so the sheet's date goes onto exactly that determination
    // and never onto whichever determination is the record, which can be another person's.
    await conn.run(`ALTER TABLE ds_candidate ADD COLUMN matched_id INTEGER`);
    await conn.run(`
      UPDATE ds_candidate c SET outcome = 'already_recorded', matched_id = m.determination_id
      FROM (
        SELECT c2.row_number, d.entity_id AS determination_id
        FROM ds_candidate c2
        JOIN determination_by_source d ON d.entity_id = (
                SELECT x.entity_id FROM determination_by_source x
                WHERE x.specimen_id = c2.specimen_id AND x.source_said_expert AND x.determiner_id IS NOT DISTINCT FROM c2.determiner_id
                ORDER BY x.recorded_at DESC, x.entity_id DESC LIMIT 1)
        WHERE c2.outcome IS NULL AND d.animal_id = c2.animal_id AND d.qualifier IS NULL
          AND (c2.sex IS NULL OR d.sex IS NOT DISTINCT FROM c2.sex)
          AND (c2.caste IS NULL OR d.caste IS NOT DISTINCT FROM c2.caste)
      ) m
      WHERE c.row_number = m.row_number AND c.outcome IS NULL`);
    await conn.run(`UPDATE ds_candidate SET outcome = 'recorded' WHERE outcome IS NULL`);

    const supersededExpert = (
      await all(
        conn,
        `SELECT c.field_number, wa.scientific_name, d.determiner_name, c.verbatim, c.identified_by
         FROM ds_candidate c
         JOIN determination_of_record d ON d.specimen_id = c.specimen_id AND d.counts_as_expert
         JOIN animal wa ON wa.entity_id = d.animal_id
         WHERE c.outcome = 'recorded' ORDER BY c.row_number`,
      )
    ).map(([fieldNumber, was, wasBy, nowName, nowBy]) => ({
      fieldNumber: String(fieldNumber),
      was: String(was),
      wasBy: wasBy === null ? null : String(wasBy),
      now: String(nowName),
      nowBy: nowBy === null ? null : String(nowBy),
    }));

    // Each determination gets its id here, so its provenance row can name it.
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_insert AS
      SELECT nextval('entity_id_seq') AS determination_id, c.*
      FROM (SELECT * FROM ds_candidate WHERE outcome = 'recorded' ORDER BY row_number) c`);
    await conn.run(
      `INSERT INTO determination (entity_id, specimen_id, animal_id, verbatim_identification, sex, caste, determiner_id, determiner_name,
                                  is_expert, channel, determined_on, determined_on_precision, recorded_at)
       SELECT determination_id, specimen_id, animal_id, verbatim, sex, caste, determiner_id, identified_by,
              true, 'worksheet_import', identified_on, identified_precision, $1::TIMESTAMPTZ
       FROM ds_insert`,
      [now.toISOString()] as never,
    );
    await conn.run(
      `INSERT INTO worksheet_determination (determination_id, file_id, file_name, file_modified_at, sheet, row_number, loaded_at)
       SELECT determination_id, $1, $2, $3::TIMESTAMPTZ, $4, row_number, $5::TIMESTAMPTZ FROM ds_insert`,
      [received.id, received.name, received.modifiedTime, sheet, now.toISOString()] as never,
    );

    // A row skipped because its determination stands: the one it matched (or, for a row loaded before, the one it made),
    // and the date it has, to be given the sheet's where it has none.
    await conn.run(`
      CREATE OR REPLACE TEMP TABLE ds_dated AS
      SELECT c.row_number, c.field_number, c.identified_on, c.identified_precision, c.identified_text,
             d.entity_id AS determination_id, d.determined_on AS stands_on, d.determined_on_precision AS stands_precision
      FROM ds_candidate c
      LEFT JOIN (
        SELECT w.row_number, wd.specimen_id, min(w.determination_id) AS determination_id
        FROM worksheet_determination w JOIN determination wd ON wd.entity_id = w.determination_id
        WHERE w.file_id = ${sqlString(received.id)} AND w.sheet = ${sqlString(sheet)}
        GROUP BY ALL
      ) l ON c.outcome = 'already_loaded' AND l.row_number = c.row_number AND l.specimen_id = c.specimen_id
      JOIN determination d ON d.entity_id = CASE WHEN c.outcome = 'already_recorded' THEN c.matched_id ELSE l.determination_id END
      WHERE c.identified_on IS NOT NULL`);
    const dated = await one(conn, "SELECT count(*) FROM ds_dated WHERE stands_on IS NULL");
    const dateKept = (
      await all(
        conn,
        `SELECT field_number,
                CASE WHEN stands_precision = 'year' THEN CAST(year(stands_on) AS VARCHAR)
                     WHEN stands_precision = 'month' THEN strftime(stands_on, '%Y-%m') ELSE CAST(stands_on AS VARCHAR) END,
                identified_text
         FROM ds_dated
         WHERE stands_on IS NOT NULL
           AND (stands_on, stands_precision) IS DISTINCT FROM (identified_on, identified_precision)
         ORDER BY row_number`,
      )
    ).map(([fieldNumber, stands, sheetSays]) => ({ fieldNumber: String(fieldNumber), stands: String(stands), sheet: String(sheetSays) }));
    await conn.run(`
      UPDATE determination SET determined_on = x.identified_on, determined_on_precision = x.identified_precision
      FROM ds_dated x
      WHERE determination.entity_id = x.determination_id AND determination.determined_on IS NULL`);

    const held = Object.fromEntries(HELD_REASONS.map((r) => [r, 0])) as Record<HeldReason, number>;
    for (const [reason, n] of await all(conn, `SELECT outcome, count(*) FROM ds_candidate GROUP BY outcome`)) {
      if ((HELD_REASONS as readonly string[]).includes(String(reason))) held[reason as HeldReason] = Number(n);
    }
    const isHeld = `outcome IN (${HELD_REASONS.map(sqlString).join(", ")})`;
    const heldRows = await all(
      conn,
      `SELECT row_number, field_number, outcome, family, genus, epithet, sex_text, identified_by,
              coalesce(detail, CASE outcome
                WHEN 'collector_disagrees' THEN concat('the sheet says ', collector)
                WHEN 'date_disagrees' THEN concat('the sheet says ', CAST(event_date AS VARCHAR))
                WHEN 'date_unreadable' THEN date_text
                WHEN 'identified_unreadable' THEN identified_text
                WHEN 'identified_disagrees' THEN concat('determined ', identified_text,
                  CASE WHEN identified_on > DATE ${sqlString(today)} THEN ', after today'
                       ELSE concat(', before the sample was collected on ', CAST((SELECT s.date_start FROM ds_sample s WHERE s.row_number = ds_candidate.row_number) AS VARCHAR)) END) END)
       FROM ds_candidate WHERE ${isHeld} ORDER BY row_number`,
    );
    const byDeterminer = (
      await all(
        conn,
        `SELECT c.identified_by, p.display_name, count(*), count(*) FILTER (WHERE outcome = 'recorded'), count(*) FILTER (WHERE ${isHeld})
         FROM ds_candidate c LEFT JOIN person p ON p.entity_id = c.determiner_id
         GROUP BY ALL ORDER BY 3 DESC, 1`,
      )
    ).map(([identifiedBy, person, n, rec, h]) => ({
      identifiedBy: identifiedBy === null ? null : String(identifiedBy),
      person: person === null ? null : String(person),
      rows: Number(n),
      recorded: Number(rec),
      held: Number(h),
    }));

    const notCounted = (
      await all(
        conn,
        `SELECT DISTINCT p.display_name
         FROM ds_candidate c JOIN person p ON p.entity_id = c.determiner_id
         WHERE c.outcome = 'recorded'
           AND NOT EXISTS (SELECT 1 FROM expert_determiner m WHERE m.person_id = c.determiner_id AND m.animal_id IS NULL)
           AND NOT EXISTS (SELECT 1 FROM expert_coverage v WHERE v.person_id = c.determiner_id AND v.animal_id = c.animal_id)
         ORDER BY 1`,
      )
    ).map((r) => String(r[0]));

    const result: DeterminationSheetResult = {
      file: received.name,
      driveId: received.id,
      sheet,
      rows: await one(conn, "SELECT count(*) FROM ds_candidate"),
      recorded: await one(conn, "SELECT count(*) FROM ds_candidate WHERE outcome = 'recorded'"),
      supersededExpert,
      alreadyRecorded: await one(conn, "SELECT count(*) FROM ds_candidate WHERE outcome = 'already_recorded'"),
      alreadyLoaded: await one(conn, "SELECT count(*) FROM ds_candidate WHERE outcome = 'already_loaded'"),
      dated,
      dateKept,
      held,
      heldBySeason: {
        active: await one(conn, `SELECT count(*) FROM ds_candidate WHERE ${isHeld} AND settled = false`),
        settled: await one(conn, `SELECT count(*) FROM ds_candidate WHERE ${isHeld} AND settled = true`),
        noSpecimen: await one(conn, `SELECT count(*) FROM ds_candidate WHERE ${isHeld} AND settled IS NULL`),
      },
      adopted,
      createdPeople: toCreate,
      notCounted,
      byDeterminer,
      heldPath,
    };
    await conn.run(opts.dryRun ? "ROLLBACK" : "COMMIT");
    const heldCsv = [
      HELD_COLUMNS.join(","),
      ...heldRows.map((r) => [Number(r[0]), ...r.slice(1)].map(csvCell).join(",")),
    ].join("\n");
    await writeFile(heldPath, `${heldCsv}\n`);
    return result;
  } catch (err) {
    await conn.run("ROLLBACK").catch(() => {});
    throw err;
  }
}

// CLI: pnpm determinations:load <received-dir> [db] [--sheet <name>] [--held <path>] [--dry-run]
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const option = (name: string): string | undefined => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const valued = ["--sheet", "--held"];
  const positional = args.filter((a, i) => !a.startsWith("--") && !valued.includes(args[i - 1] ?? ""));
  const dir = positional[0];
  if (dir === undefined) {
    console.error("usage: pnpm determinations:load <received-dir> [db] [--sheet <name>] [--held <path>] [--dry-run]");
    process.exit(2);
  }
  const { openDuckDb } = await import("./db.js");
  const instance = await openDuckDb(positional[1] ?? process.env.BEELINE_DB ?? DEFAULT_DB);
  const conn = await instance.connect();
  try {
    const result = await loadDeterminationSheet(conn, {
      dir,
      sheet: option("--sheet"),
      heldPath: option("--held"),
      dryRun: args.includes("--dry-run"),
    });
    await conn.run("CHECKPOINT");
    console.log(JSON.stringify(result, null, 2));
    if (result.notCounted.length > 0) console.log(`Recorded as expert by the sheet but not counted: ${result.notCounted.join(", ")}. Mark them on their pages (or POST /api/v1/people/<id>/expert) for the names they identify.`);
  } finally {
    conn.closeSync();
  }
}
