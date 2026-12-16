import type { DuckDBConnection } from "@duckdb/node-api";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { adoptEcdysisNames, type AdoptedName } from "./adopt-ecdysis.js";
import { BEE_FAMILIES } from "./bee-families.js";
import { DEFAULT_DB } from "./person-change.js";

/**
 * Determinations from Ecdysis, the Symbiota deployment Washington's museum
 * (WSUC) keeps its bee records in and that other atlases use too
 * (beeline-9ut; CONTEXT.md, Ecosystem). This is the `ecdysis_import`
 * channel: expert determinations made in Ecdysis, brought back as events.
 *
 * Two shapes of input. A Symbiota Darwin Core archive, once unpacked, holds
 * `occurrences.*` and `identifications.*`: every identification an
 * occurrence has ever had, each with the moment it was entered, and, usually,
 * one flagged current. A flat occurrence export, which is what staff have
 * downloaded until now, carries only the occurrence rows. Either way the
 * name Ecdysis shows on the occurrence's record is the name Beeline holds
 * (beeline-uhx1, Peter 2026-12-01: relying on the history is risky): the
 * history's rows load as past identifications, and the record's name is
 * recorded as a new event whenever it differs from the newest event Ecdysis
 * gave the specimen. The flag in the history decides nothing.
 *
 * The join is the museum's catalog number: `WSDA_2303966` is Beeline's field
 * number `2303966` under the collection's prefix. Occurrences that match no
 * specimen are counted and sampled, never invented. Names resolve against the
 * curated taxonomy by spelling, after taking in any Ecdysis accepts. A name the
 * tree still lacks is a curation task (beeline-45v.1), never minted here,
 * and what happens to its record meanwhile depends on what it is. Bycatch
 * is recorded under the nearest name the tree does hold — the genus it
 * names, else the family, order or class its occurrence names — with what
 * Ecdysis wrote kept as the verbatim identification, because a question
 * about a wasp must not hold a record back (Peter, 2026-10-18, beeline-wqht).
 * A bee's record, or one whose name two nodes carry, waits and is reported:
 * there the exact name is the point of the determination. Determiners resolve
 * through the same alias file legacy promotion uses; the verbatim name is
 * kept beside whichever person it reached.
 *
 * Ordering is the point (Peter, 2026-09-26). `dateIdentified` is "s.d." on
 * two thirds of Ecdysis's identifications and a bare year on the rest, so it
 * orders nothing. Two moments do. A history row is recorded at the moment
 * Ecdysis entered it, which Symbiota exports as `modified`: it lands in the
 * past, so it can never be the record by its own time. The record's name is
 * recorded when it crosses into Beeline, like any event, so it supersedes
 * whatever stood before, the legacy import's undated copy of the same
 * assertion included. A microsecond per row keeps a specimen's rows in order
 * within one load. So determination_of_record (schema/110), which orders by
 * recorded_at, lands on the record's name. Loading is idempotent twice over:
 * each history row's Symbiota recordID is remembered, and a history row the
 * store holds under another key — the same node, qualifier and determiner on
 * the same specimen, recorded from a flat export that could not know the
 * recordID — is ADOPTED, its recordID linked to the event that already
 * exists; at most one row adopts an event. The record is compared with the
 * newest event instead, never adopted. Which of these happens to each history
 * row is decided once, in the temporary table ecd_fate, before anything is
 * written.
 * The one thing none of this survives is an older export loaded after a newer
 * one, whose since-revised names would supersede the revisions; the loader
 * refuses that unless forced.
 */

export interface LoadEcdysisOptions {
  /** An unpacked Darwin Core archive (a directory), or one flat occurrence export CSV. */
  path: string;
  /** What precedes the field number in catalogNumber — 'WSDA_' for Washington. */
  catalogPrefix: string;
  /** The determiner alias file; legacy promotion's by default. */
  determinerAliases?: string;
  /** The taxon alias file (species-rank rows are read here); `ingest/taxon-aliases.csv` by default. */
  taxonAliases?: string;
  /** For tests: the moment the load is recorded as. */
  now?: Date;
  /** Load an export older than one already loaded anyway. */
  force?: boolean;
}

export interface LoadEcdysisResult {
  input: "archive" | "flat";
  occurrences: number;
  /** Occurrences whose catalog number names a specimen in the store. */
  matched: number;
  /** Specimens whose catalog number this load recorded for the first time, or changed. */
  catalogNumbers: number;
  /** Occurrences whose field number two specimens carry, so neither was given the museum's number. */
  ambiguousCatalogNumbers: number;
  /**
   * Identifications held back because their occurrence's field number is on
   * two specimens and no catalog number recorded says which is the museum's
   * (beeline-n1sz): one expert's identification is not recorded on both.
   */
  ambiguousIdentifications: number;
  unmatched: number;
  unmatchedSample: string[];
  identifications: number;
  /** Rows that assert nothing: no name, or Symbiota's 'undetermined' placeholder. */
  placeholders: number;
  /** Rows already recorded: by recordID, or adopted as an event recorded under another key. */
  alreadyLoaded: number;
  /** Names the tree lacked and Ecdysis's thesaurus accepts, adopted into the tree with any ancestors it also lacked. */
  adopted: AdoptedName[];
  /** Rows held back: a bee name no node carries, or a name two do, and the thesaurus could not supply; each is a curation task. */
  unresolvedNames: Array<{ name: string; rows: number }>;
  /** Bycatch rows recorded under a broader name the tree holds, since their own is not there yet; each is a curation task too. */
  filedUnder: Array<{ name: string; under: string; rows: number }>;
  /** Records whose name Ecdysis emptied (none, or 'undetermined') on a specimen it had named: Beeline keeps the name, since a name is never withdrawn. */
  emptied: number;
  /** Events recorded because the record differed from the newest event Ecdysis gave the specimen, in its name, determiner, date, qualifier or remarks (beeline-uhx1); part of `loaded`. */
  fromRecord: number;
  /**
   * Records, and history rows, that would displace an expert determination
   * made outside Ecdysis (in Beeline, or on a worksheet) recorded after the
   * newest Ecdysis event: not recorded, and tried again at the next load.
   */
  held: number;
  /** The first of them by catalog number, with what held each. */
  heldSample: Array<{ catalogNumber: string; why: string }>;
  loaded: number;
  /** The determiners seen, and whether each reached a person. */
  determiners: Array<{ name: string; rows: number; resolved: boolean }>;
}

/**
 * Links each nomenclatural adjustment to the determination it renames (beeline-jwjf): the nearest earlier determination
 * of the same specimen that came from an identification of the same occurrence and is not itself an adjustment. A
 * missing occurrence id on either side links nothing, since two missing ids are not the same occurrence. The link is worked
 * out again for every adjustment on each load, and only a row whose link changes is written, so an identification that
 * arrives later and sits nearer corrects an earlier link. Migration 0151 backfills with the same rule.
 */
export const LINK_ADJUSTMENTS_SQL = `
  UPDATE ecdysis_identification e SET renames_determination_id = n.target
  FROM (
    SELECT a.record_id, (
      SELECT d2.entity_id
      FROM determination da, ecdysis_identification e2, determination d2
      WHERE da.entity_id = a.determination_id
        AND e2.occurrence_id = a.occurrence_id AND d2.entity_id = e2.determination_id
        AND d2.specimen_id = da.specimen_id AND d2.channel = da.channel
        AND NOT EXISTS (SELECT 1 FROM ecdysis_identification e3 WHERE e3.determination_id = d2.entity_id AND coalesce(e3.nomenclatural_adjustment, false))
        AND (d2.recorded_at < da.recorded_at OR (d2.recorded_at = da.recorded_at AND d2.entity_id < da.entity_id))
      ORDER BY d2.recorded_at DESC, d2.entity_id DESC
      LIMIT 1) AS target
    FROM ecdysis_identification a
    WHERE coalesce(a.nomenclatural_adjustment, false) AND a.occurrence_id IS NOT NULL
  ) n
  WHERE n.record_id = e.record_id AND e.renames_determination_id IS DISTINCT FROM n.target`;

export const DEFAULT_TAXON_ALIASES = fileURLToPath(new URL("../ingest/taxon-aliases.csv", import.meta.url));
export const DEFAULT_DETERMINER_ALIASES = fileURLToPath(new URL("../ingest/determiner-aliases.csv", import.meta.url));

const rows = async (conn: DuckDBConnection, sql: string, params: unknown[] = []) =>
  (await (await conn.run(sql, params as never)).getRows()) as unknown[][];
const scalar = async (conn: DuckDBConnection, sql: string, params: unknown[] = []) =>
  Number((await rows(conn, sql, params))[0]?.[0] ?? 0);

/** How many names a load's reports list; a list this long may be longer still. */
export const REPORTED_NAMES = 40;

const sqlString = (s: string) => `'${s.replaceAll("'", "''")}'`;

/**
 * A column an export may not carry, as text, or NULL where it is absent: the
 * archive's occurrences hold the higher classification, and a flat export or
 * an older file need not.
 */
async function optionalColumn(conn: DuckDBConnection, file: string, column: string): Promise<string> {
  const names = new Set(
    (await rows(conn, `DESCRIBE SELECT * FROM read_csv(${sqlString(file)}, header = true, all_varchar = true)`)).map((r) => String(r[0])),
  );
  return names.has(column) ? `trim("${column}")` : "CAST(NULL AS VARCHAR)";
}

/** The archive's two files, or the one flat CSV. */
function locate(path: string): { input: "archive"; occurrences: string; identifications: string } | { input: "flat"; occurrences: string } {
  if (statSync(path).isDirectory()) {
    const names = readdirSync(path);
    const find = (stem: string) => names.find((n) => /^(occurrences|identifications)\.(tab|csv|txt)$/i.test(n) && n.toLowerCase().startsWith(stem));
    const occurrences = find("occurrences");
    const identifications = find("identifications");
    if (occurrences === undefined) throw new Error(`${path}: no occurrences.{tab,csv,txt} — not an unpacked Darwin Core archive`);
    if (identifications === undefined) {
      throw new Error(`${path}: no identifications.{tab,csv,txt} — the archive was downloaded without its identification history`);
    }
    return { input: "archive", occurrences: join(path, occurrences), identifications: join(path, identifications) };
  }
  return { input: "flat", occurrences: path };
}

/**
 * An identification's date as Ecdysis wrote it, in one form for comparing:
 * trimmed, and empty for none. Ecdysis writes a record's empty dateIdentified
 * as 's.d.' (sine die) in its history (407 such pairs in Washington's archive
 * of 2026-12-04), so the two are the same.
 */
const dateText = (column: string) =>
  `(CASE WHEN lower(trim(coalesce(${column}, ''))) IN ('s.d.', 's.d', 'sd', 's. d.') THEN '' ELSE trim(coalesce(${column}, '')) END)`;

/**
 * Two identification rows state the same identification when name,
 * determiner, date, qualifier and remarks agree, an empty field and a missing
 * one counting as the same (the record's trimmed ' ' is '' and the history's
 * empty field is NULL). One definition for every place that matches a history
 * row to the occurrence's record, so they cannot drift apart.
 */
const sameStatement = (x: string, y: string) =>
  ["scientific_name", "identified_by", "qualifier_text", "remarks"]
    .map((f) => `coalesce(${x}.${f}, '') = coalesce(${y}.${f}, '')`)
    .concat([`${dateText(`${x}.date_identified`)} = ${dateText(`${y}.date_identified`)}`])
    .join(" AND ");

/**
 * Ecdysis writes the entry time as Pacific wall time with no zone (the
 * collection's, WSUC in Pullman; schema/111_view_expert_identification.sql
 * reads it the same way), so it is converted before it is compared with a
 * true instant such as a load time or a determination's recorded_at.
 */
const pacificInstant = (timestamp: string) => `(${timestamp} AT TIME ZONE 'America/Los_Angeles')`;

/**
 * The same Pacific wall time as a TIMESTAMP holding UTC, which is what a
 * TIMESTAMP column means in Beeline (AGENTS.md), for a column written as an
 * instant: `occurrence_modified`. A history row's `entered_at` is stored as
 * Ecdysis wrote it and converted where it is read.
 */
const pacificToUtc = (timestamp: string) => `(${pacificInstant(timestamp)} AT TIME ZONE 'UTC')`;

export async function loadEcdysis(conn: DuckDBConnection, opts: LoadEcdysisOptions): Promise<LoadEcdysisResult> {
  const files = locate(opts.path);
  const aliases = opts.determinerAliases ?? DEFAULT_DETERMINER_ALIASES;
  const now = opts.now ?? new Date();
  const prefix = opts.catalogPrefix;

  await conn.run("BEGIN TRANSACTION");
  try {
    // Everything as text: Symbiota's exports mix formats within a column
    // (a year, "s.d." and "female" in dateIdentified), and type sniffing
    // would fail the file on the first surprise.
    const occurrenceColumn = (column: string) => optionalColumn(conn, files.occurrences, column);
    // Whether the export carries sex or caste at all: where it does not, a
    // record that changes its name keeps what the event it follows stated.
    const occurrenceColumns = new Set(
      (await rows(conn, `DESCRIBE SELECT * FROM read_csv(${sqlString(files.occurrences)}, header = true, all_varchar = true)`)).map((r) => String(r[0])),
    );
    const hasSexColumns = occurrenceColumns.has("sex") || occurrenceColumns.has("reproductiveCondition");
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_occurrence AS
       SELECT "id" AS occ_id, trim("catalogNumber") AS catalog_number, "recordID" AS occurrence_record_id,
              ${await occurrenceColumn("family")} AS family, ${await occurrenceColumn("order")} AS order_name,
              ${await occurrenceColumn("class")} AS class_name,
              -- Sex, and the caste, which Symbiota keeps in Darwin Core's
              -- reproductiveCondition: worker, Gyne, drone in mixed case
              -- (beeline-ni5m.5). Both belong to the current identification.
              ${await occurrenceColumn("sex")} AS sex_text,
              ${await occurrenceColumn("reproductiveCondition")} AS caste_text
       FROM read_csv(${sqlString(files.occurrences)}, header = true, all_varchar = true)`,
    );
    // The name Ecdysis shows on each occurrence's record, read as an
    // identification of its own kind ('record'). The history's rows are kind
    // 'history', all of them past identifications: Symbiota flags one of them
    // current, but the flag and the record's name disagree often enough
    // (beeline-9ut.6, beeline-uhx1) that what Ecdysis shows and publishes is
    // the record's, and the history only says what came before. A flat export
    // has no history, so it is the record rows alone.
    const occurrenceAsRecord = `
         SELECT "id" AS occ_id,
                concat('occ:', "recordID") AS record_id,
                trim("identifiedBy") AS identified_by, trim("dateIdentified") AS date_identified,
                trim("identificationQualifier") AS qualifier_text, trim("scientificName") AS scientific_name,
                trim("identificationRemarks") AS remarks, "modified" AS entered_text,
                ${await occurrenceColumn("genus")} AS genus_text, 'record' AS kind
         FROM read_csv(${sqlString(files.occurrences)}, header = true, all_varchar = true)`;
    if (files.input === "archive") {
      await conn.run(
        `CREATE OR REPLACE TEMP TABLE ecd_identification AS
         SELECT "coreid" AS occ_id, "recordID" AS record_id,
                trim("identifiedBy") AS identified_by, trim("dateIdentified") AS date_identified,
                trim("identificationQualifier") AS qualifier_text, trim("scientificName") AS scientific_name,
                trim("identificationRemarks") AS remarks, "modified" AS entered_text,
                ${await optionalColumn(conn, files.identifications, "genus")} AS genus_text, 'history' AS kind
         FROM read_csv(${sqlString(files.identifications)}, header = true, all_varchar = true)`,
      );
      await conn.run(`INSERT INTO ecd_identification ${occurrenceAsRecord}`);
    } else {
      await conn.run(`CREATE OR REPLACE TEMP TABLE ecd_identification AS ${occurrenceAsRecord}`);
    }
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_taxon_alias AS
       SELECT lower(trim(alias)) AS alias_key, trim(name) AS name
       FROM read_csv(${sqlString(opts.taxonAliases ?? DEFAULT_TAXON_ALIASES)}, header = true, all_varchar = true)
       WHERE trim(rank) = 'species'`,
    );
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_alias AS
       SELECT trim(alias) AS alias, trim(person) AS person FROM read_csv(${sqlString(aliases)}, header = true, all_varchar = true)`,
    );

    // The occurrence → specimen join, and what it leaves out.
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_match AS
       SELECT o.occ_id, o.occurrence_record_id, o.catalog_number, sp.entity_id AS specimen_id
       FROM ecd_occurrence o
       LEFT JOIN specimen sp
         ON starts_with(o.catalog_number, $1)
        AND sp.field_number = substr(o.catalog_number, length($1) + 1)`,
      [prefix],
    );
    const occurrences = await scalar(conn, `SELECT count(*) FROM ecd_match`);
    const matched = await scalar(conn, `SELECT count(*) FROM ecd_match WHERE specimen_id IS NOT NULL`);
    const unmatchedSample = (
      await rows(conn, `SELECT catalog_number FROM ecd_match WHERE specimen_id IS NULL ORDER BY catalog_number LIMIT 5`)
    ).map((r) => String(r[0]));

    // The museum's number for each matched specimen, as Ecdysis writes it:
    // the catalog number is the museum's, so Beeline keeps what Ecdysis says
    // rather than deriving it from the field number (gh-98). An occurrence
    // already recorded is recognised by its Ecdysis id, so a number the
    // museum changes is followed even when it no longer spells the field
    // number; the field number is how an occurrence is first recognised. An
    // occurrence whose field number two specimens carry is a duplicate
    // (beeline-1kb.14) and gives neither of them a number, since at most one
    // of them is the museum's specimen, and the count says how many waited.
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_catalog AS
       WITH known AS (
         SELECT c.specimen_id, o.catalog_number, o.occurrence_record_id
         FROM ecd_occurrence o JOIN specimen_catalog_number c ON c.occurrence_id = o.occurrence_record_id
         -- An occurrence that comes back with no number has not been renumbered;
         -- it keeps the one recorded.
         WHERE nullif(o.catalog_number, '') IS NOT NULL
       ),
       first_seen AS (
         SELECT m.specimen_id, m.catalog_number, m.occurrence_record_id
         FROM ecd_match m
         WHERE m.specimen_id IS NOT NULL
           AND m.occ_id IN (SELECT occ_id FROM ecd_match WHERE specimen_id IS NOT NULL GROUP BY occ_id HAVING count(*) = 1)
           AND NOT EXISTS (SELECT 1 FROM known k WHERE k.specimen_id = m.specimen_id
                                                   OR k.occurrence_record_id = m.occurrence_record_id)
       )
       SELECT * FROM known UNION ALL SELECT * FROM first_seen
       QUALIFY row_number() OVER (PARTITION BY specimen_id ORDER BY catalog_number) = 1`,
    );
    const ambiguousCatalogNumbers = await scalar(
      conn,
      `SELECT count(DISTINCT occ_id) FROM ecd_match WHERE specimen_id IS NOT NULL
       AND occ_id IN (SELECT occ_id FROM ecd_match WHERE specimen_id IS NOT NULL GROUP BY occ_id HAVING count(*) > 1)
       AND occurrence_record_id NOT IN (SELECT occurrence_record_id FROM ecd_catalog WHERE occurrence_record_id IS NOT NULL)`,
    );
    // Counted before writing, so the count is what changed rather than what was seen.
    const catalogNumbers = await scalar(
      conn,
      `SELECT count(*) FROM ecd_catalog e
       LEFT JOIN specimen_catalog_number c ON c.specimen_id = e.specimen_id
       WHERE c.catalog_number IS DISTINCT FROM e.catalog_number`,
    );
    await conn.run(
      `INSERT INTO specimen_catalog_number (specimen_id, catalog_number, occurrence_id, loaded_at)
       SELECT specimen_id, catalog_number, occurrence_record_id, $1::TIMESTAMPTZ FROM ecd_catalog
       ON CONFLICT (specimen_id) DO UPDATE SET catalog_number = excluded.catalog_number,
         occurrence_id = excluded.occurrence_id, loaded_at = excluded.loaded_at`,
      [now.toISOString()],
    );

    // The one specimen each occurrence's identifications are about: the one
    // its catalog number is recorded against, by an earlier load or just
    // above, so an occurrence the museum renumbered keeps its specimen though
    // its number no longer spells the field number; else the only specimen
    // carrying its field number. An occurrence whose field number two
    // specimens carry, with no catalog number to say which is the museum's,
    // gets none, and its identifications wait as its catalog number does
    // (beeline-n1sz). Joining every match instead recorded one
    // identification on both specimens, which its Symbiota id refused, and
    // rolled the whole load back.
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_specimen AS
       SELECT o.occ_id,
              -- Each source only where it names one specimen: an occurrence id
              -- recorded against two would otherwise pick one arbitrarily.
              coalesce(CASE WHEN count(DISTINCT c.specimen_id) = 1 THEN any_value(c.specimen_id) END,
                       CASE WHEN count(DISTINCT m.specimen_id) = 1 THEN any_value(m.specimen_id) END) AS specimen_id,
              count(DISTINCT m.specimen_id) > 1 AS shared
       FROM ecd_occurrence o
       LEFT JOIN specimen_catalog_number c ON c.occurrence_id = o.occurrence_record_id
       LEFT JOIN ecd_match m ON m.occ_id = o.occ_id AND m.specimen_id IS NOT NULL
       GROUP BY o.occ_id`,
    );
    const ambiguousIdentifications = await scalar(
      conn,
      `SELECT count(*) FROM ecd_identification i JOIN ecd_specimen s ON s.occ_id = i.occ_id
       WHERE s.specimen_id IS NULL AND s.shared`,
    );

    // A name the tree does not spell, but that Ecdysis's thesaurus accepts,
    // comes in from it before anything resolves (beeline-45v.1.1); what is left is
    // reported below as before, for a taxonomist.
    const unplaced = (
      await rows(
        conn,
        `SELECT DISTINCT i.scientific_name FROM ecd_identification i JOIN ecd_specimen m ON m.occ_id = i.occ_id
         WHERE m.specimen_id IS NOT NULL AND coalesce(i.scientific_name, '') <> ''
           AND NOT EXISTS (SELECT 1 FROM animal a
                            WHERE lower(a.scientific_name) = lower(coalesce((SELECT t.name FROM ecd_taxon_alias t WHERE t.alias_key = lower(i.scientific_name)), i.scientific_name)))`,
      )
    ).map((r) => String(r[0]));
    const adoptedNames = await adoptEcdysisNames(conn, unplaced);

    // Each identification, resolved as far as it goes. Placeholders — no
    // name, or Symbiota's 'undetermined' — assert nothing and are not
    // determinations. A qualifier is kept only where it is one of the three
    // the store admits AND names the epithet of the name beside it; anything
    // else it said ('zonalis group', '?') goes to the notes with the remarks,
    // since it is what the determiner wrote and nowhere else would keep it.
    // 'af.' is a spelling of 'aff.' seen 55 times in one export.
    //
    // A name no node spells falls back, for bycatch only, to the nearest name
    // the tree holds: the genus the identification names, else — for the
    // current identification alone — the family, order or class of its
    // occurrence, the first that exactly one node carries. The occurrence's
    // classification is its current identification's, so a superseded row
    // that names a genus the tree lacks says nothing the occurrence can be
    // trusted to classify, and waits. Falling back takes evidence that the
    // record is not a bee's: a non-bee family above the node reached, or, for
    // the current identification, on the occurrence — a family the tree or
    // Ecdysis's thesaurus knows, so that 'unknown' in the column says nothing. A bee family on either
    // side, or no family anywhere, and the record waits for its name, as
    // before. A qualifier says something about a species epithet, so a record
    // filed above species keeps it in the notes instead.
    // Names from Ecdysis are matched to the tree without regard to case
    // (Ecdysis holds 'megachile' and 'perdita nevadensis' in lower case,
    // beeline-cude), so the bee families are compared as lower case too.
    const bees = BEE_FAMILIES.map((f) => sqlString(f.toLowerCase())).join(", ");
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_ancestry AS
       WITH RECURSIVE up(node_id, anc_id) AS (
         SELECT entity_id, entity_id FROM animal
         UNION ALL
         SELECT up.node_id, a.filed_under_id FROM up JOIN animal_tree a ON a.entity_id = up.anc_id WHERE a.filed_under_id IS NOT NULL
       ) SELECT * FROM up`,
    );
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_candidate AS
       WITH ident AS (
         SELECT i.*, i.kind = 'record' AS is_current, m.specimen_id, o.occurrence_record_id,
                o.family AS occ_family, o.order_name AS occ_order, o.class_name AS occ_class,
                -- The occurrence's sex and caste are its current
                -- identification's; a superseded one states neither. Mapped
                -- onto the model's vocabulary (schema/040): the caste decides
                -- the sex, and a word outside it is dropped.
                CASE WHEN i.kind = 'record' THEN
                  CASE lower(coalesce(o.caste_text, ''))
                    WHEN 'queen' THEN 'gyne' WHEN 'gyne' THEN 'gyne' WHEN 'worker' THEN 'worker' WHEN 'drone' THEN 'drone' END
                END AS caste,
                CASE WHEN i.kind = 'record' THEN
                  CASE lower(coalesce(o.caste_text, ''))
                    WHEN 'queen' THEN 'female' WHEN 'gyne' THEN 'female' WHEN 'worker' THEN 'female' WHEN 'drone' THEN 'male'
                    ELSE CASE lower(coalesce(o.sex_text, '')) WHEN 'female' THEN 'female' WHEN 'male' THEN 'male' WHEN 'gynandromorph' THEN 'gynandromorph' END END
                END AS sex,
                coalesce(lower(i.scientific_name) IN ('', 'undetermined', 'unidentified'), true) AS placeholder,
                -- Symbiota's taxonomy update renaming a record is not a
                -- person: no determiner, and the event is marked (beeline-uhx1).
                coalesce(lower(i.identified_by) = 'nomenclatural adjustment', false) AS is_adjustment,
                CASE WHEN lower(i.identified_by) = 'nomenclatural adjustment' THEN NULL ELSE nullif(lower(i.identified_by), 'unknown') END AS by_text,
                regexp_extract(i.qualifier_text, '^(cf|aff|af|nr)\\.?\\s+(\\S+)$', 1) AS q_word,
                regexp_extract(i.qualifier_text, '^(cf|aff|af|nr)\\.?\\s+(\\S+)$', 2) AS q_epithet,
                regexp_extract(i.scientific_name, '(\\S+)$', 1) AS last_word
         FROM ecd_identification i
         JOIN ecd_specimen m ON m.occ_id = i.occ_id
         JOIN ecd_occurrence o ON o.occ_id = i.occ_id
         WHERE m.specimen_id IS NOT NULL
       ),
       named AS (
         SELECT ident.*,
                -- The name looked up in the tree: Ecdysis's own spelling, or the
                -- spelling a species alias gives it (a gender ending,
                -- 'Coelioxys moesta' for 'moestus'). A spelling the tree has
                -- exactly wins; failing that, one that differs only in case.
                coalesce((SELECT t.name FROM ecd_taxon_alias t WHERE t.alias_key = lower(ident.scientific_name)), ident.scientific_name) AS tree_name
         FROM ident
       ),
       counted AS (
         SELECT named.*,
                CASE WHEN EXISTS (SELECT 1 FROM animal a WHERE a.scientific_name = tree_name) THEN
                       (SELECT count(*) FROM animal a WHERE a.scientific_name = tree_name)
                     ELSE (SELECT count(*) FROM animal a WHERE lower(a.scientific_name) = lower(tree_name)) END AS nodes,
                CASE WHEN EXISTS (SELECT 1 FROM animal a WHERE a.scientific_name = tree_name) THEN
                       (SELECT min(a.entity_id) FROM animal a WHERE a.scientific_name = tree_name)
                     ELSE (SELECT min(a.entity_id) FROM animal a WHERE lower(a.scientific_name) = lower(tree_name)) END AS exact_id,
                -- A qualifier says something about a species epithet, so one
                -- never lands on a node coarser than species: 'cf. Eumeninae'
                -- is a note on a record named for the subfamily.
                CASE WHEN q_word <> '' AND lower(q_epithet) = lower(last_word)
                          AND (SELECT min(r.ordinal) FROM animal a JOIN animal_rank r ON r.rank = a.rank WHERE lower(a.scientific_name) = lower(tree_name))
                              >= (SELECT ordinal FROM animal_rank WHERE rank = 'species')
                     THEN CASE q_word WHEN 'cf' THEN 'cf.' WHEN 'nr' THEN 'nr.' ELSE 'aff.' END END AS exact_qualifier,
                CASE WHEN regexp_matches(date_identified, '^\\d{4}$') THEN CAST(concat(date_identified, '-01-01') AS DATE)
                     WHEN regexp_matches(date_identified, '^\\d{4}-\\d{2}$') THEN CAST(concat(date_identified, '-01') AS DATE)
                     WHEN regexp_matches(date_identified, '^\\d{4}-\\d{2}-\\d{2}$') THEN try_cast(date_identified AS DATE) END AS determined_on,
                CASE WHEN regexp_matches(date_identified, '^\\d{4}$') THEN 'year'
                     WHEN regexp_matches(date_identified, '^\\d{4}-\\d{2}$') THEN 'month' END AS precision,
                coalesce(try_strptime(entered_text, '%Y-%m-%d %H:%M:%S'), try_strptime(entered_text, '%m/%d/%Y %H:%M'),
                         try_strptime(entered_text, '%Y-%m-%d')) AS entered_at,
                (SELECT min(p.entity_id) FROM ecd_alias al JOIN person p ON p.display_name = al.person
                  WHERE al.alias = named.identified_by AND NOT named.is_adjustment) AS determiner_id
         FROM named
       ),
       filed AS (
         SELECT counted.*,
                -- A subspecies the tree lacks (it stops at species, apart from
                -- five) is recorded under its species, which the name itself
                -- says is a bee: 'Bombus vancouverensis nearcticus' under
                -- 'Bombus vancouverensis' (beeline-0kj5). Only where exactly
                -- one species node carries the first two words.
                CASE WHEN nodes = 0 AND regexp_full_match(lower(scientific_name), '[a-z]+ [a-z]+ [a-z]+') THEN
                  (SELECT CASE WHEN count(*) = 1 THEN min(a.entity_id) END FROM animal a
                    WHERE a.rank = 'species'
                      AND lower(a.scientific_name) = lower(concat_ws(' ', split_part(counted.scientific_name, ' ', 1), split_part(counted.scientific_name, ' ', 2))))
                END AS species_id,
                CASE WHEN nodes = 0 THEN coalesce(
                  (SELECT CASE WHEN count(*) = 1 THEN min(a.entity_id) END FROM animal a
                    WHERE a.rank = 'genus'
                      AND lower(a.scientific_name) = lower(coalesce(nullif(counted.genus_text, ''), split_part(counted.scientific_name, ' ', 1)))),
                  CASE WHEN counted.is_current THEN coalesce(
                    (SELECT CASE WHEN count(*) = 1 THEN min(a.entity_id) END FROM animal a WHERE a.rank = 'family' AND lower(a.scientific_name) = lower(counted.occ_family)),
                    (SELECT CASE WHEN count(*) = 1 THEN min(a.entity_id) END FROM animal a WHERE a.rank = 'order' AND lower(a.scientific_name) = lower(counted.occ_order)),
                    (SELECT CASE WHEN count(*) = 1 THEN min(a.entity_id) END FROM animal a WHERE a.rank = 'class' AND lower(a.scientific_name) = lower(counted.occ_class))) END)
                END AS filed_id
         FROM counted
       ),
       judged AS (
         SELECT filed.*,
                (SELECT min(f.scientific_name) FROM ecd_ancestry u JOIN animal f ON f.entity_id = u.anc_id
                  WHERE u.node_id = filed.filed_id AND f.rank = 'family') AS filed_family
         FROM filed
       ),
       placed AS (
         SELECT judged.*,
                CASE WHEN nodes = 1 THEN exact_id
                     WHEN species_id IS NOT NULL THEN species_id
                     WHEN filed_id IS NOT NULL
                      AND lower(coalesce(filed_family, '')) NOT IN (${bees})
                      AND lower(coalesce(occ_family, '')) NOT IN (${bees})
                      AND (filed_family IS NOT NULL
                           OR (is_current AND (EXISTS (SELECT 1 FROM animal f WHERE f.rank = 'family' AND lower(f.scientific_name) = lower(occ_family))
                                               OR EXISTS (SELECT 1 FROM ecdysis_taxon t WHERE t.rank = 'family' AND lower(t.name) = lower(occ_family)))))
                     THEN filed_id END AS animal_id,
                CASE WHEN nodes = 1 THEN exact_qualifier END AS qualifier
         FROM judged
       ),
       resolved AS (
         SELECT placed.*,
                nullif(concat_ws('; ',
                  CASE WHEN qualifier IS NULL AND qualifier_text <> '' THEN qualifier_text END,
                  nullif(remarks, '')), '') AS notes
         FROM placed
       )
       SELECT *,
              kind = 'history' AND EXISTS (SELECT 1 FROM ecdysis_identification e WHERE e.record_id = resolved.record_id) AS already,
              -- The same identification under another key. An event recorded
              -- from the record (a flat export has no history) is keyed by
              -- the occurrence's fields, not by a Symbiota recordID, so an
              -- event on this specimen with this node, qualifier and
              -- determiner that no recordID has claimed yet is this history
              -- row, seen before its id was: the row adopts it. An event a
              -- recordID already claims is a different identification that
              -- happens to say the same thing — Ecdysis does re-enter one —
              -- and is left alone. The name as written is part of what it
              -- says, since two names filed under one broader node are not
              -- one identification, and so, for such a row, are the notes
              -- its qualifier moved to. So is whether it is Symbiota's
              -- taxonomy update: that and a blank determiner both leave the
              -- name NULL, and only the flag tells them apart. Only history
              -- rows adopt: the record rows are compared with the newest event
              -- below. This is the event a row could adopt; whether it does is
              -- decided with every other row's fate (ecd_fate), since at most
              -- one row adopts an event.
              CASE WHEN kind = 'history' THEN (SELECT min(d.entity_id) FROM determination d
                WHERE d.specimen_id = resolved.specimen_id AND d.channel = 'ecdysis_import'
                  AND d.animal_id = resolved.animal_id
                  AND d.qualifier IS NOT DISTINCT FROM resolved.qualifier
                  AND d.verbatim_identification IS NOT DISTINCT FROM resolved.scientific_name
                  AND d.notes IS NOT DISTINCT FROM resolved.notes
                  AND d.determiner_name IS NOT DISTINCT FROM CASE WHEN resolved.by_text IS NULL OR resolved.by_text = '' THEN NULL ELSE resolved.identified_by END
                  AND coalesce((SELECT bool_or(e.nomenclatural_adjustment) FROM ecdysis_identification e WHERE e.determination_id = d.entity_id), false) = resolved.is_adjustment
                  AND NOT EXISTS (SELECT 1 FROM ecdysis_identification e WHERE e.determination_id = d.entity_id AND e.record_id NOT LIKE 'occ:%')
                  -- The same identification date: one person can give one name
                  -- twice, on different days (beeline-plq3).
                  AND d.determined_on IS NOT DISTINCT FROM resolved.determined_on
                  -- and as written, where the event kept it: 'May 2025' parses to nothing.
                  AND coalesce((SELECT max(e.date_identified) FROM ecdysis_identification e WHERE e.determination_id = d.entity_id),
                               ${dateText("resolved.date_identified")}) = ${dateText("resolved.date_identified")}
                  AND d.determined_on_precision IS NOT DISTINCT FROM resolved.precision
                  -- Recorded from this row's own occurrence. An event a flat
                  -- export recorded carries the occurrence's recordID as its
                  -- provenance's occurrence_id, under its occ: key, so another
                  -- occurrence reaching the specimen is never taken for it.
                  AND EXISTS (SELECT 1 FROM ecdysis_identification e WHERE e.determination_id = d.entity_id
                                AND e.occurrence_id = resolved.occurrence_record_id)
                  -- Still the newest Ecdysis event: one a later Ecdysis event has
                  -- followed is not this row's to claim, since the row's own
                  -- moment would then put the old name back in order.
                  AND NOT EXISTS (SELECT 1 FROM determination x WHERE x.specimen_id = d.specimen_id AND x.channel = 'ecdysis_import'
                                    AND x.recorded_at > d.recorded_at)) END AS adoptable_id
       FROM resolved`,
    );
    // Exports must arrive in the order they were taken: an older one loaded
    // after a newer would record its since-revised identifications as new
    // events with a later recorded_at, and they would supersede the
    // revisions. The export's newest entry timestamp against the newest
    // already recorded from Ecdysis is the check; --force is the override,
    // for a first load of history behind a flat export somebody loaded first.
    const [[newestInExport, newestLoaded, older]] = (await rows(
      conn,
      // To the minute: a flat export stamps entries to the minute and the
      // archive to the second, and the same moment must not read as older.
      // Against what was loaded for this export's own occurrences only: each
      // atlas's archive is taken on its own schedule, so British Columbia's
      // newest entry being older than Washington's says nothing about the
      // order BC's exports were taken in, and compared across collections one
      // atlas would be refused every night. The occurrence's recordID, not
      // the catalog number, says which: a museum can renumber an occurrence,
      // and the number is replaced above, before this runs.
      // greatest() ignores a NULL argument in DuckDB and in Postgres, and is NULL
      // only where both are: an event with no entry time and no occurrence stamp
      // says nothing about order. Both sides are instants: the export's entry
      // times and a stored entry time are Pacific wall time and are converted,
      // and occurrence_modified was stored as an instant.
      `SELECT CAST(export_newest AS VARCHAR), CAST(loaded_newest AS VARCHAR), coalesce(export_newest < loaded_newest, false)
       FROM (SELECT date_trunc('minute', max(${pacificInstant("entered_at")})) AS export_newest,
                    (SELECT date_trunc('minute', max(greatest(${pacificInstant("e.entered_at")}, e.occurrence_modified AT TIME ZONE 'UTC')))
                       FROM ecdysis_identification e
                      WHERE e.occurrence_id IN (SELECT occurrence_record_id FROM ecd_occurrence)) AS loaded_newest
             FROM ecd_candidate)`,
    )) as [[string | null, string | null, boolean]];
    if (!opts.force && older) {
      throw new Error(
        `${opts.path}: this export's newest identification was entered ${String(newestInExport)}, ` +
          `before the newest already loaded (${String(newestLoaded)}); load exports in the order they were taken, or pass force`,
      );
    }
    const identifications = await scalar(conn, `SELECT count(*) FROM ecd_candidate`);
    const placeholders = await scalar(conn, `SELECT count(*) FROM ecd_candidate WHERE placeholder`);
    const determiners = (
      await rows(
        conn,
        `SELECT identified_by, count(*), bool_or(determiner_id IS NOT NULL) FROM ecd_candidate
         WHERE NOT placeholder AND by_text IS NOT NULL AND by_text <> '' GROUP BY 1 ORDER BY 2 DESC, 1`,
      )
    ).map((r) => ({ name: String(r[0]), rows: Number(r[1]), resolved: Boolean(r[2]) }));

    // Each history row's fate is decided once, in ecd_fate, before anything is
    // written, and the statements that write only read that table. Until
    // 2026-12-03 four steps each matched history rows to the record by rules of
    // their own (adoption, a row waiting to key the record's event, insertion
    // as a past identification, and a last step linking whatever matched), and
    // review kept finding cases where they disagreed (Peter, 2026-12-03). The
    // fates, in the order they are tested:
    //
    //   placeholder  no name, or 'undetermined': asserts nothing.
    //   already      its recordID is recorded.
    //   adopt        an event on the specimen states the same identification
    //                (adoptable_id above) and no recordID claims it: an event a
    //                flat export recorded before the recordID was known. At most
    //                one row adopts an event, the newest by entry time; the
    //                others take the rules below.
    //   key_record   the one row of its occurrence that states what the record
    //                states (name, determiner, date, qualifier and remarks,
    //                sameStatement), the newest such row by entry time, with no
    //                different statement entered after it (newest among all of
    //                them, so where that row is already recorded or adopts, no
    //                row is this one and the older ones are past
    //                identifications), where the record is
    //                recorded as a new event and the row was entered after the
    //                event it follows: its recordID and entry time go on the
    //                record's event.
    //   link         that same row, where the record already agreed with the
    //                newest event, or is recorded but the row is older than the
    //                event it follows: it points at the event that carries the
    //                record, with no entry time, so it is not tried every night.
    //   insert       anything else the tree can name: a past identification at
    //                the moment Ecdysis entered it. So is the row above where
    //                its record is not recorded at all (blocked below, or its
    //                specimen's record comes from another occurrence).
    //   unresolved   anything else: reported, and tried again next load. A row
    //                that states the record but is not the one above stays here
    //                even though the record resolved, since only the record is
    //                placed by the occurrence's family.
    //
    // The order of statements: ecd_history (which row adopts, which row is the
    // one that states the record, each row's recorded_at), then the record's
    // decision (ecd_newest, ecd_record), then ecd_fate, then the writes:
    // history events, adoptions, the record's events, links.
    //
    // A past identification is recorded at the moment Ecdysis entered it (a
    // second before now where that did not parse), so none of them can be the
    // record by its own time; a microsecond per row keeps a specimen's rows in
    // order within one load. (That moment is Ecdysis's Pacific wall time read
    // as UTC; only the comparisons convert it, since the stored time and the
    // order it gives are settled.)
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_history AS
       WITH h AS (SELECT * FROM ecd_candidate WHERE kind = 'history'),
       adopting AS (
         SELECT record_id FROM h
         WHERE NOT placeholder AND NOT already AND adoptable_id IS NOT NULL
         QUALIFY row_number() OVER (PARTITION BY adoptable_id ORDER BY entered_at DESC NULLS LAST, record_id DESC) = 1
       ),
       -- The newest row that states the record is chosen among all of them,
       -- and only then set aside if it is already recorded or adopts an
       -- event: an older row that states it too is an earlier entry of the
       -- same identification, a past identification of its own, and never
       -- stands in for the newest one (it would otherwise be linked to the
       -- record's event, or key it with an older entry time).
       newest_stating AS (
         SELECT x.record_id, x.already FROM h x
         JOIN ecd_candidate r ON r.kind = 'record' AND NOT r.placeholder AND r.animal_id IS NOT NULL AND r.occ_id = x.occ_id
                             AND ${sameStatement("x", "r")}
         WHERE NOT x.placeholder
           AND NOT EXISTS (SELECT 1 FROM h o
                           WHERE NOT o.placeholder AND o.occ_id = x.occ_id
                             AND NOT (${sameStatement("o", "r")}) AND o.entered_at > x.entered_at)
         QUALIFY row_number() OVER (PARTITION BY x.occ_id ORDER BY x.entered_at DESC NULLS LAST, x.record_id DESC) = 1
       ),
       stating AS (
         SELECT record_id FROM newest_stating
         WHERE NOT already AND record_id NOT IN (SELECT record_id FROM adopting)
       ),
       marked AS (
         SELECT h.*,
                h.record_id IN (SELECT record_id FROM adopting) AS adopts,
                h.record_id IN (SELECT record_id FROM stating) AS states_record,
                NOT h.placeholder AND NOT h.already AND h.animal_id IS NOT NULL AS insertable
         FROM h
       )
       ,
       timed AS (
         SELECT marked.*,
                CASE WHEN insertable THEN
                  coalesce(entered_at::TIMESTAMPTZ, $1::TIMESTAMPTZ - INTERVAL 1 SECOND)
                    + INTERVAL (row_number() OVER (PARTITION BY insertable ORDER BY specimen_id, entered_at NULLS FIRST, record_id)) MICROSECOND
                END AS recorded_at
         FROM marked
       )
       -- A row that would land after the specimen's determination of record
       -- where that is an expert's made outside Ecdysis (in Beeline, or on a
       -- worksheet) would take its place, and Ecdysis never displaces one
       -- (Peter, 2026-12-04): such a row is held, like a record that would.
       -- Old Beeline's copy does not count: it is recorded when the old
       -- system's records were promoted, after most of Ecdysis's backdated
       -- history, and is the name Ecdysis is meant to replace.
       -- Also held: a row with no entry time that parses, where its record
       -- names nothing. Recorded a second before the load it would become the
       -- name Beeline holds, though Ecdysis shows none (beeline-c8ou).
       SELECT timed.*,
              insertable AND (EXISTS (SELECT 1 FROM determination_of_record r
                                      WHERE r.specimen_id = timed.specimen_id AND r.counts_as_expert
                                        AND r.channel IN ('in_app', 'worksheet_import') AND r.recorded_at < timed.recorded_at)
                              OR (entered_at IS NULL AND EXISTS (SELECT 1 FROM ecd_candidate c WHERE c.kind = 'record' AND c.occ_id = timed.occ_id AND c.placeholder))) AS takes_over
       FROM timed`,
      [now.toISOString()],
    );

    // The record's decision. The name Ecdysis shows on the record is the name
    // Beeline holds (Peter, 2026-12-01: relying on the identification history
    // is risky). The record is compared with the newest event Ecdysis gave the
    // specimen once this load's past identifications are in, and recorded
    // again, at load time, as a new event where its name differs (the node or
    // the verbatim name), where it names another determiner or date (a
    // confirmation by somebody else is an event), or where its qualifier or
    // remarks differ, as the loader writes them into qualifier and notes. Nothing is written yet, so the
    // newest event is found among the events the store holds and the rows this
    // load will insert whatever the record does (every insertable row but the
    // one that states the record and those that adopt). One of those never
    // counts as agreeing, whatever it says: it is backdated to its entry time,
    // and a record taken for settled by it would leave an expert determination
    // from another channel, recorded since, as the specimen's determination of
    // record (beeline-9ut.6). A record that differs only in its qualifier or
    // remarks is recorded only where the event it follows is the specimen's
    // determination of record, as for a name that reaches the tree later
    // (Peter, 2026-12-04). An empty name or
    // 'undetermined' says nothing (a name is never withdrawn).
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_newest AS
       WITH events AS (
         SELECT specimen_id, entity_id, CAST(NULL AS VARCHAR) AS history_record_id, animal_id, verbatim_identification, recorded_at,
                determiner_name, determined_on, determined_on_precision, qualifier, notes,
                -- When the event's identification happened as far as Beeline can
                -- tell: Ecdysis's entry time where it has one, counting a row
                -- this load adopts it with, else the load.
                coalesce(${pacificInstant(`greatest((SELECT max(e.entered_at) FROM ecdysis_identification e WHERE e.determination_id = determination.entity_id),
                                                    (SELECT max(h.entered_at) FROM ecd_history h WHERE h.adopts AND h.adoptable_id = determination.entity_id))`)},
                         recorded_at) AS evidence_at,
                -- Symbiota's taxonomy update, not a person: part of what the record states.
                coalesce((SELECT bool_or(e.nomenclatural_adjustment) FROM ecdysis_identification e WHERE e.determination_id = determination.entity_id), false) AS is_adjustment,
                -- The date as Ecdysis wrote it: kept since beeline-uhx1, else read
                -- from this export's history row whose recordID the event holds;
                -- NULL where neither says, and the parsed date is compared then.
                coalesce((SELECT max(e.date_identified) FROM ecdysis_identification e WHERE e.determination_id = determination.entity_id),
                         (SELECT max(${dateText("c.date_identified")}) FROM ecdysis_identification e JOIN ecd_candidate c ON c.kind = 'history' AND c.record_id = e.record_id
                           WHERE e.determination_id = determination.entity_id),
                         (SELECT max(${dateText("h.date_identified")}) FROM ecd_history h WHERE h.adopts AND h.adoptable_id = determination.entity_id)) AS date_text
         FROM determination
         WHERE channel = 'ecdysis_import' AND specimen_id IN (SELECT specimen_id FROM ecd_candidate WHERE kind = 'record')
         UNION ALL
         -- A row this load inserts whatever the record does. It will be the
         -- determination of record if no expert determination is recorded
         -- after it (schema/110), since its id will be the greatest.
         SELECT h.specimen_id, NULL, h.record_id, h.animal_id, h.scientific_name, h.recorded_at,
                CASE WHEN h.by_text IS NULL OR h.by_text = '' THEN NULL ELSE h.identified_by END, h.determined_on, h.precision, h.qualifier, h.notes,
                coalesce(${pacificInstant("h.entered_at")}, h.recorded_at), h.is_adjustment, ${dateText("h.date_identified")}
         FROM ecd_history h
         WHERE h.insertable AND NOT h.adopts AND NOT h.states_record AND NOT h.takes_over
           AND h.specimen_id IN (SELECT specimen_id FROM ecd_candidate WHERE kind = 'record')
       )
       SELECT events.*,
              -- An expert determination made outside Ecdysis (in Beeline, or on
              -- a worksheet) recorded after the newest Ecdysis event: the
              -- determination of record, which no record displaces.
              EXISTS (SELECT 1 FROM determination_judged x
                      WHERE x.specimen_id = events.specimen_id AND x.counts_as_expert
                        AND x.channel IN ('in_app', 'worksheet_import') AND x.recorded_at > events.recorded_at) AS later_outside
       FROM events
       QUALIFY row_number() OVER (PARTITION BY specimen_id ORDER BY recorded_at DESC, entity_id IS NULL DESC, entity_id DESC) = 1`,
    );
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_record AS
       WITH compared AS (
         SELECT c.*, n.entity_id AS newest_id, n.history_record_id AS newest_history_id,
                n.recorded_at AS newest_at, n.evidence_at AS newest_evidence_at,
                -- With no Ecdysis event yet, any expert determination made in
                -- Beeline or on a worksheet comes first.
                CASE WHEN n.specimen_id IS NULL
                     THEN EXISTS (SELECT 1 FROM determination_judged x WHERE x.specimen_id = c.specimen_id AND x.counts_as_expert
                                    AND x.channel IN ('in_app', 'worksheet_import'))
                     ELSE n.later_outside END AS later_outside,
                coalesce(n.entity_id IS NOT NULL AND n.animal_id = c.animal_id
                         AND n.verbatim_identification IS NOT DISTINCT FROM c.scientific_name
                         AND n.determiner_name IS NOT DISTINCT FROM CASE WHEN c.by_text IS NULL OR c.by_text = '' THEN NULL ELSE c.identified_by END
                         -- The date as Ecdysis wrote it where the event has it, which
                         -- sees 's.d.' become 'May 2025' (neither parses); else parsed.
                         AND CASE WHEN n.date_text IS NOT NULL THEN n.date_text = ${dateText("c.date_identified")}
                                  ELSE n.determined_on IS NOT DISTINCT FROM c.determined_on
                                       AND n.determined_on_precision IS NOT DISTINCT FROM c.precision END
                         -- A blank determiner and the adjustment both leave the name NULL.
                         AND n.is_adjustment = c.is_adjustment, false) AS names_same,
                -- The qualifier and the notes as the loader writes them for the
                -- record: a qualifier it does not keep as one (c.f., near, a
                -- genus with a qualified epithet) and the remarks are in the
                -- notes, so a change to either is a change to what was said
                -- (Peter, 2026-12-04). Empty and missing alike.
                coalesce(n.qualifier IS NOT DISTINCT FROM c.qualifier
                         AND coalesce(n.notes, '') = coalesce(c.notes, ''), false) AS said_same,
                -- The history row that states what the record states (ecd_history),
                -- where it was entered after the event it follows: its recordID
                -- keys the record's event.
                (SELECT max(h.record_id) FROM ecd_history h
                  WHERE h.states_record AND h.occ_id = c.occ_id
                    AND (n.specimen_id IS NULL OR h.entered_at IS NULL OR ${pacificInstant("h.entered_at")} > n.evidence_at)) AS history_key
         FROM ecd_candidate c
         LEFT JOIN ecd_newest n ON n.specimen_id = c.specimen_id
         WHERE c.kind = 'record' AND NOT c.placeholder AND c.animal_id IS NOT NULL
         -- One record per specimen: where two occurrences reach it, the first.
         QUALIFY row_number() OVER (PARTITION BY c.specimen_id ORDER BY c.occ_id) = 1
       ),
       judged AS (
         SELECT compared.*, names_same AND said_same AS agrees,
                -- A record that differs from the newest Ecdysis event in
                -- anything is recorded only where no expert determination made
                -- outside Ecdysis has been recorded since that event: else it
                -- is held, counted, and tried again next load (Peter,
                -- 2026-12-04; until then only a change of node alone, beeline-
                -- stoi, or of qualifier or remarks alone was held).
                -- Not where staff have since recorded what the record says as the
                -- determination of record: then the record is recorded, which is how
                -- a held specimen comes back to following Ecdysis.
                NOT (names_same AND said_same) AND later_outside
                  AND NOT EXISTS (SELECT 1 FROM determination_of_record r WHERE r.specimen_id = compared.specimen_id
                                    AND r.animal_id = compared.animal_id AND r.qualifier IS NOT DISTINCT FROM compared.qualifier) AS blocked
         FROM compared
       )
       SELECT judged.*, agrees OR blocked AS unchanged,
              -- The key of the record's event: the history row's recordID where
              -- one keys it; else one made of the occurrence and what the record
              -- says, with the event it follows, so that going from A to B and
              -- back to A is three events and not two.
              -- The specimen is part of it, so two occurrences with no recordID,
              -- or one the museum moved to another specimen, never share a key.
              coalesce(history_key, concat('occ:', occurrence_record_id, ':',
                md5(concat_ws('|', CAST(specimen_id AS VARCHAR), coalesce(scientific_name, ''), coalesce(identified_by, ''), coalesce(date_identified, ''),
                                   coalesce(qualifier_text, ''),
                                   coalesce(CAST(newest_id AS VARCHAR), concat('h:', newest_history_id), ''), coalesce(remarks, ''))))) AS event_key
       FROM judged`,
    );
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_fate AS
       WITH decided AS (
         SELECT h.*, r.agrees AS record_agrees, r.newest_id AS record_newest_id, r.event_key AS record_event_key,
                CASE WHEN h.placeholder THEN 'placeholder'
                     WHEN h.already THEN 'already'
                     WHEN h.adopts THEN 'adopt'
                     WHEN h.states_record AND NOT r.unchanged AND r.history_key = h.record_id THEN 'key_record'
                     WHEN h.states_record AND (r.agrees OR (NOT r.unchanged AND r.history_key IS NULL)) THEN 'link'
                     WHEN h.takes_over THEN 'held'
                     WHEN h.animal_id IS NOT NULL THEN 'insert'
                     ELSE 'unresolved' END AS fate
         FROM ecd_history h
         LEFT JOIN ecd_record r ON r.occ_id = h.occ_id
       )
       SELECT decided.*,
              CASE WHEN fate = 'adopt' THEN adoptable_id
                   WHEN fate = 'link' AND record_agrees THEN record_newest_id END AS target_id,
              CASE WHEN fate = 'link' AND NOT record_agrees THEN record_event_key END AS target_key,
              CASE fate
                WHEN 'placeholder' THEN 'no name, or undetermined'
                WHEN 'already' THEN 'its recordID is recorded'
                WHEN 'adopt' THEN 'an event no recordID claims states the same identification'
                WHEN 'key_record' THEN 'the newest row that states the record, entered after the event the record follows'
                WHEN 'link' THEN CASE WHEN record_agrees THEN 'states the record, which agrees with the newest event'
                                      ELSE 'states the record, and is older than the event the record follows' END
                WHEN 'held' THEN 'would become the determination of record over an expert determination made outside Ecdysis'
                WHEN 'insert' THEN CASE WHEN states_record THEN 'states the record, which is not recorded from this occurrence'
                                        ELSE 'a past identification' END
                ELSE CASE WHEN states_record THEN 'states the record, which is not recorded from this occurrence, and the tree cannot name it'
                          ELSE 'the tree cannot name it' END
              END AS reason
       FROM decided`,
    );

    // The writes, each reading only the fates.
    await conn.run(`CREATE OR REPLACE TEMP TABLE ecd_insert AS SELECT * FROM ecd_fate WHERE fate = 'insert'`);
    // The rows this load inserts are the ones above the sequence's current
    // high-water mark, which is how the provenance rows below find them:
    // recorded_at is not an identity, since a later load can give another
    // superseded row the same entry time and offset (CodeRabbit on PR #101).
    const insertEvents = (table: string) => `INSERT INTO determination (specimen_id, animal_id, qualifier, verbatim_identification, sex, caste,
                                  determiner_id, determiner_name, is_expert, channel, determined_on, determined_on_precision,
                                  recorded_at, notes)
       SELECT specimen_id, animal_id, qualifier, scientific_name, sex, caste,
              determiner_id, CASE WHEN by_text IS NULL OR by_text = '' THEN NULL ELSE identified_by END,
              true, 'ecdysis_import', determined_on, precision, recorded_at, notes
       FROM ${table}`;
    const provenance = (table: string, key: string, entered: string, modified: string, source: string) => `INSERT INTO ecdysis_identification
         (record_id, determination_id, occurrence_id, entered_at, loaded_at, source, nomenclatural_adjustment, occurrence_modified, date_identified)
       SELECT i.${key}, d.entity_id, i.occurrence_record_id, ${entered}, $1::TIMESTAMPTZ, '${source}', i.is_adjustment, ${modified}, ${dateText("i.date_identified")}
       FROM ${table} i
       JOIN determination d ON d.specimen_id = i.specimen_id AND d.recorded_at = i.recorded_at
                            AND d.channel = 'ecdysis_import' AND d.entity_id > $2`;
    const historyBefore = await scalar(conn, `SELECT coalesce(max(entity_id), 0) FROM determination`);
    await conn.run(insertEvents("ecd_insert"));
    await conn.run(provenance("ecd_insert", "record_id", "i.entered_at", "CAST(NULL AS TIMESTAMP)", "history"), [now.toISOString(), historyBefore]);
    const loadedHistory = await scalar(conn, `SELECT count(*) FROM ecd_insert`);
    // Adoptions: the recordID is linked to the event that already stands.
    await conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id, entered_at, loaded_at, source, nomenclatural_adjustment, date_identified)
       SELECT record_id, target_id, occurrence_record_id, entered_at, $1::TIMESTAMPTZ, 'history', is_adjustment, ${dateText("date_identified")}
       FROM ecd_fate WHERE fate = 'adopt'`,
      [now.toISOString()],
    );

    const emptied = await scalar(
      conn,
      `SELECT count(*) FROM ecd_candidate c
       WHERE c.kind = 'record' AND c.placeholder
         AND EXISTS (SELECT 1 FROM determination d WHERE d.specimen_id = c.specimen_id AND d.channel = 'ecdysis_import')`,
    );
    // A record that restates the newest event says the sex and caste of it,
    // which an event recorded before they were read does not: each field is
    // filled where the event has none, and a value it states is left, since a
    // determination is an append-only event; a fill that would make the pair
    // contradict itself (a stated male, an exported worker) is left too, as
    // the CHECK would refuse it. Only where the record agrees with the event:
    // a blocked record names another node than the event, which is no longer
    // the determination of record, and its sex is not that event's to gain.
    await conn.run(
      `UPDATE determination SET sex = coalesce(determination.sex, r.sex), caste = coalesce(determination.caste, r.caste)
       FROM ecd_record r
       WHERE r.agrees AND determination.entity_id = r.newest_id AND (r.sex IS NOT NULL OR r.caste IS NOT NULL)
         AND (determination.sex IS NULL OR determination.caste IS NULL)
         AND coalesce(coalesce(determination.caste, r.caste) IS NULL
                      OR (coalesce(determination.caste, r.caste) = 'drone') = (coalesce(determination.sex, r.sex) = 'male'), true)`,
    );
    const inheritSex = hasSexColumns
      ? "false"
      : `EXISTS (SELECT 1 FROM ecd_ancestry u WHERE (u.node_id = r.animal_id AND u.anc_id = o.animal_id) OR (u.node_id = o.animal_id AND u.anc_id = r.animal_id))`;
    await conn.run(
      `CREATE OR REPLACE TEMP TABLE ecd_record_insert AS
       SELECT r.* REPLACE (
                -- A record keeps the sex and caste the event it follows stated
                -- only where the export has no sex or caste column at all, and
                -- the new name is the old one, finer or coarser (never another
                -- genus or a sideways step), unless the pair would break the CHECK.
                CASE WHEN ${inheritSex} AND coalesce(coalesce(r.caste, o.caste) IS NULL
                                   OR (coalesce(r.caste, o.caste) = 'drone') = (coalesce(r.sex, o.sex) = 'male'), true)
                     THEN coalesce(r.sex, o.sex) ELSE r.sex END AS sex,
                CASE WHEN ${inheritSex} AND coalesce(coalesce(r.caste, o.caste) IS NULL
                                   OR (coalesce(r.caste, o.caste) = 'drone') = (coalesce(r.sex, o.sex) = 'male'), true)
                     THEN coalesce(r.caste, o.caste) ELSE r.caste END AS caste),
              -- The entry time of the one history row that gives the event its
              -- key, which is that row's own: or, with no such row, of the newest
              -- row that states the record and is the newest event's own, which
              -- this record names again under another node (a subfamily that
              -- has reached the tree since): the same entry, and the evidence of
              -- when the name was given (Peter, 2026-11-23).
              CASE WHEN r.history_key IS NOT NULL
                   THEN (SELECT h.entered_at FROM ecd_candidate h WHERE h.record_id = r.history_key LIMIT 1)
                   ELSE (SELECT h.entered_at FROM ecd_candidate h
                           LEFT JOIN ecdysis_identification e ON e.record_id = h.record_id
                          WHERE h.kind = 'history' AND h.occ_id = r.occ_id AND ${sameStatement("h", "r")}
                            AND (e.determination_id = r.newest_id OR h.record_id = r.newest_history_id)
                          ORDER BY h.entered_at DESC NULLS LAST, h.record_id DESC LIMIT 1) END AS history_entered_at,
              -- Never before the event it replaces, whatever clock a test sets.
              greatest($1::TIMESTAMPTZ, coalesce(r.newest_at, $1::TIMESTAMPTZ))
                + INTERVAL (row_number() OVER (ORDER BY r.specimen_id)) MICROSECOND AS recorded_at
       FROM ecd_record r
       LEFT JOIN determination o ON o.entity_id = r.newest_id
       WHERE NOT r.unchanged`,
      [now.toISOString()],
    );
    const recordBefore = await scalar(conn, `SELECT coalesce(max(entity_id), 0) FROM determination`);
    await conn.run(insertEvents("ecd_record_insert"));
    // The occurrence's modified stamp, stored as an instant (pacificToUtc).
    await conn.run(
      provenance("ecd_record_insert", "event_key", "i.history_entered_at", pacificToUtc("i.entered_at"), "occurrence"),
      [now.toISOString(), recordBefore],
    );
    const fromRecord = await scalar(conn, `SELECT count(*) FROM ecd_record_insert`);
    // Links: the row that states the record and could not key its event points
    // at the event that carries the record, the newest event it agreed with or
    // the one just recorded, with no entry time.
    await conn.run(
      `INSERT INTO ecdysis_identification (record_id, determination_id, occurrence_id, entered_at, loaded_at, source, nomenclatural_adjustment, date_identified)
       SELECT f.record_id, coalesce(f.target_id, e.determination_id), f.occurrence_record_id, CAST(NULL AS TIMESTAMP), $1::TIMESTAMPTZ, 'history', f.is_adjustment, ${dateText("f.date_identified")}
       FROM ecd_fate f
       LEFT JOIN ecdysis_identification e ON e.record_id = f.target_key
       WHERE f.fate = 'link'`,
      [now.toISOString()],
    );
    await conn.run(LINK_ADJUSTMENTS_SQL);
    // Reported after the record step: a record that says what the newest
    // event does has nothing filed or waiting this time.
    const unresolvedNames = (
      await rows(
        conn,
        // The history rows whose fate is unresolved, read from ecd_fate so the
        // report and the fates cannot disagree, and a record whose name the
        // tree cannot place where no such row of its occurrence names it too,
        // so one name is reported once.
        `SELECT scientific_name, count(*) FROM (
           SELECT scientific_name FROM ecd_fate WHERE fate = 'unresolved'
           UNION ALL
           SELECT c.scientific_name FROM ecd_candidate c
           WHERE c.kind = 'record' AND NOT c.placeholder AND c.animal_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM ecd_fate f WHERE f.fate = 'unresolved' AND f.occ_id = c.occ_id
                               AND f.scientific_name IS NOT DISTINCT FROM c.scientific_name))
         GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ${REPORTED_NAMES}`,
      )
    ).map((r) => ({ name: String(r[0]), rows: Number(r[1]) }));
    // Only the rows that wrote an event under a fallback: a past
    // identification inserted, and a record recorded. A row adopted, linked,
    // held or already recorded wrote nothing.
    const filedUnder = (
      await rows(
        conn,
        `SELECT w.scientific_name, a.scientific_name, count(*) FROM (
           SELECT scientific_name, animal_id FROM ecd_insert WHERE nodes = 0
           UNION ALL SELECT scientific_name, animal_id FROM ecd_record_insert WHERE nodes = 0) w
         JOIN animal a ON a.entity_id = w.animal_id GROUP BY 1, 2 ORDER BY 3 DESC, 1 LIMIT ${REPORTED_NAMES}`,
      )
    ).map((r) => ({ name: String(r[0]), under: String(r[1]), rows: Number(r[2]) }));
    // Already recorded: a history row by its recordID or adopted, a record that
    // says what the newest event does.
    const alreadyLoaded =
      (await scalar(conn, `SELECT count(*) FROM ecd_fate WHERE fate IN ('already', 'adopt')`)) +
      (await scalar(conn, `SELECT count(*) FROM ecd_record WHERE agrees`));
    // What was held, and why, by catalog number: nothing held is written, so
    // the same rows are held, and listed, at every load until resolved.
    const heldRows = `SELECT o.catalog_number, 'an expert determination made in Beeline or on a worksheet' AS why
                      FROM ecd_record r JOIN ecd_occurrence o ON o.occ_id = r.occ_id WHERE r.blocked
                      UNION ALL
                      SELECT o.catalog_number, CASE WHEN f.entered_at IS NULL THEN 'a past identification with no entry time on a record that names nothing'
                                                    ELSE 'an expert determination made in Beeline or on a worksheet' END
                      FROM ecd_fate f JOIN ecd_occurrence o ON o.occ_id = f.occ_id WHERE f.fate = 'held'`;
    const held = await scalar(conn, `SELECT count(*) FROM (${heldRows})`);
    const heldSample = (await rows(conn, `SELECT * FROM (${heldRows}) ORDER BY 1, 2 LIMIT ${REPORTED_NAMES}`)).map((r) => ({
      catalogNumber: String(r[0]),
      why: String(r[1]),
    }));
    await conn.run("COMMIT");
    return {
      input: files.input,
      occurrences,
      matched,
      catalogNumbers,
      ambiguousCatalogNumbers,
      ambiguousIdentifications,
      unmatched: occurrences - matched,
      unmatchedSample,
      identifications,
      placeholders,
      alreadyLoaded,
      adopted: adoptedNames,
      unresolvedNames,
      filedUnder,
      emptied,
      held,
      heldSample,
      fromRecord,
      loaded: loadedHistory + fromRecord,
      determiners,
    };
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
}

/** The CLI's arguments: path, db, --prefix and --force in any order. */
export function parseArgs(args: readonly string[]): { path: string | undefined; db: string | undefined; catalogPrefix: string; force: boolean } {
  const prefixAt = args.indexOf("--prefix");
  const catalogPrefix = prefixAt >= 0 ? (args[prefixAt + 1] ?? "") : "WSDA_";
  const force = args.includes("--force");
  // The prefix's value is skipped only when --prefix is present: with it
  // absent, prefixAt + 1 is 0, which is the path (CodeRabbit on PR #101).
  const positional = args.filter((a, i) => a !== "--prefix" && a !== "--force" && (prefixAt < 0 || i !== prefixAt + 1));
  return { path: positional[0], db: positional[1], catalogPrefix, force };
}

// CLI: pnpm ecdysis:load <archive-dir-or-export.csv> [db] [--prefix WSDA_] [--force]
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { path, db, catalogPrefix, force } = parseArgs(process.argv.slice(2));
  if (path === undefined) {
    console.error("usage: pnpm ecdysis:load <archive-dir-or-export.csv> [db] [--prefix WSDA_] [--force]");
    process.exit(2);
  }
  const { openDuckDb } = await import("./db.js");
  const instance = await openDuckDb(db ?? process.env.BEELINE_DB ?? DEFAULT_DB);
  const conn = await instance.connect();
  const result = await loadEcdysis(conn, { path, catalogPrefix, force });
  await conn.run("CHECKPOINT");
  conn.closeSync();
  console.log(JSON.stringify(result, null, 2));
}
