-- Staff marking a person as an expert determiner for part of the tree, or for all of it, and taking the mark away
-- (beeline-kgyd.16, beeline-jwjf; Peter, 2026-12-14 and 2026-12-15).
--
-- A determination counts as an expert's when staff marked its determiner as competent in the name it gives. Only staff
-- marks decide: volunteers hold determinations that the old system and Ecdysis called expert, and those say what the
-- source said, not whether the determiner is competent. A mark names a person and either a node of the tree, which covers
-- that node and every node filed under it, or no node, which covers every name (the taxonomists). Append-only, like
-- person_mailing_event (schema/014): for each person and node, the latest row decides, so a second row replaces the
-- first without erasing it. This file sits before schema/110 because determination_judged, below, is read by the views
-- from there on.
CREATE TABLE person_expert_event (
  entity_id  INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  person_id  INTEGER NOT NULL REFERENCES person(entity_id),
  is_expert  BOOLEAN NOT NULL,
  decided_by TEXT NOT NULL,
  decided_at TIMESTAMP NOT NULL DEFAULT current_timestamp,
  reason     TEXT,
  reference  TEXT,
  -- No REFERENCES: DuckDB cannot add a constraint to a column of a deployed table (migrations/0151), and a reference
  -- would stop an update of the node it names.
  animal_id  INTEGER
);
COMMENT ON TABLE person_expert_event IS 'Each time staff marked a person as an expert determiner for a node of the tree, or for every name, (is_expert true) or took that mark away (false). Append-only: nothing is updated or deleted. For each person and node, or for each person and every name, the latest row decides, which expert_determiner reads. A person with no live mark is not an expert determiner.';
COMMENT ON COLUMN person_expert_event.entity_id IS 'Drawn from the one sequence, so a later decision has a higher id: the order decisions are read in, since two made in one transaction share a decided_at.';
COMMENT ON COLUMN person_expert_event.person_id IS 'The person marked or unmarked.';
COMMENT ON COLUMN person_expert_event.is_expert IS 'true: staff say this person is an expert determiner for the node (or for every name). false: staff take that mark away.';
COMMENT ON COLUMN person_expert_event.decided_by IS 'The iNaturalist login of the member of staff who decided.';
COMMENT ON COLUMN person_expert_event.decided_at IS 'When, in UTC.';
COMMENT ON COLUMN person_expert_event.reason IS 'Why, in the staff member''s words, or NULL where none was given.';
COMMENT ON COLUMN person_expert_event.reference IS 'The request behind the mark, as the person who made it gave it (an email message id, an issue link), or NULL where none was given. Only the API takes one; the person''s page passes none.';
COMMENT ON COLUMN person_expert_event.animal_id IS 'The node of the tree (animal.entity_id) the mark covers, with every node filed under it; NULL where it covers every name, as the marks made on 2026-12-15 do. Only a species or a node of an anchor rank (a genus, a family or above) may be named, because a subfamily, tribe, subtribe or subgenus can be refiled and the mark would then cover other bees (src/expert-determiners.ts holds the rule).';

-- Who is an expert determiner, and for what (Peter, 2026-12-14 and 2026-12-15). One row for each person and node whose
-- latest mark says the person is one; a mark for a node and a later mark for every name are separate pairs, and taking a
-- mark away names the pair it ends.
CREATE VIEW expert_determiner AS
SELECT person_id, animal_id, decided_by, decided_at, reason, reference
FROM (
  SELECT e.*, row_number() OVER (PARTITION BY person_id, animal_id ORDER BY entity_id DESC) AS recency
  FROM person_expert_event e
) latest
WHERE recency = 1 AND is_expert;
COMMENT ON VIEW expert_determiner IS 'The live expert marks, one row each: a person and the node they are marked for (animal_id; NULL for every name), where the latest row of person_expert_event for that pair says is_expert. A person with no live mark is not an expert determiner, whatever determinations they have. decided_by, decided_at, reason and reference are that mark''s.';
COMMENT ON COLUMN expert_determiner.person_id IS 'The person marked.';
COMMENT ON COLUMN expert_determiner.animal_id IS 'The node the mark covers, with every node filed under it; NULL where it covers every name.';
COMMENT ON COLUMN expert_determiner.decided_by IS 'Who made the mark, as person_expert_event.decided_by.';
COMMENT ON COLUMN expert_determiner.decided_at IS 'When, in UTC.';
COMMENT ON COLUMN expert_determiner.reason IS 'Why, or NULL.';
COMMENT ON COLUMN expert_determiner.reference IS 'The request behind the mark, or NULL.';

-- Every node each live node mark covers: the mark's node and every node filed under it. A table, because walking the
-- tree down from the marks costs the same whatever a page asks for (52 ms for one collector's specimens, against 14 ms
-- with the table, on production's backup of 2026-12-15). The view holding the definition is expert_coverage_rule and the
-- check that the two agree is expert_coverage_stale (schema/181); src/expert-coverage.ts keeps them level, by MERGE and
-- not by deleting every row and inserting them again, which leaves space no checkpoint frees under an open reader.
-- Not an entity (ADR 0002): nothing anchors on a derived row. A mark for every name has no rows here.
CREATE TABLE expert_coverage (
  person_id INTEGER NOT NULL,
  animal_id INTEGER NOT NULL,
  PRIMARY KEY (person_id, animal_id)
);
COMMENT ON TABLE expert_coverage IS 'Every node each live node mark covers, one row for each person and node: the marked node and every node filed under it (animal_tree.filed_under_id). A mark for every name has no rows. Derived from expert_coverage_rule and kept equal to it by src/expert-coverage.ts, which every writer of animal and animal_filing calls; expert_coverage_stale lists where the two differ. Read the table, not the view.';
COMMENT ON COLUMN expert_coverage.person_id IS 'The person marked, person.entity_id.';
COMMENT ON COLUMN expert_coverage.animal_id IS 'A node a mark of that person covers, animal.entity_id.';

-- The names a determiner is written under, curated in ingest/determiner-aliases.csv and kept in the store by
-- src/determiner-aliases.ts (loaded on db:build, db:reseed, every boot and in the nightly check, as the plant list is).
-- determination_judged reads a determination with no determiner_id as the person its name belongs to through this table and
-- nothing else, so a name never becomes a person's merely because someone with that display name appears. The file names
-- the person by display name; a row binds to the person who has that name when it is first resolved and keeps that person.
-- If that person is renamed, or someone else takes the name, the row is released (person_id NULL, released TRUE) and not
-- bound again by a load, so the names are judged on the source's word and a later holder of the display name is not
-- given the earlier person's determinations (CONTEXT.md: name-keyed logic falls silent when a name is reused). The nightly
-- check lists released rows; a curator binds one again by changing the person in the file. Five names on production
-- (350 expert Ecdysis determinations, 2026-12-15) were loaded before the person existed in Beeline: they are in the file
-- so they are judged as that person (Peter, 2026-12-15). The loaders' own resolution of a name at load time is unchanged.
CREATE TABLE determiner_alias (
  alias_key TEXT PRIMARY KEY,
  alias     TEXT NOT NULL,
  person    TEXT NOT NULL,
  person_id INTEGER,
  released  BOOLEAN NOT NULL DEFAULT FALSE
);
COMMENT ON TABLE determiner_alias IS 'The names a determiner is written under, one row for each name once case and the space around it are ignored, copied from ingest/determiner-aliases.csv by src/determiner-aliases.ts. determination_judged judges a determination whose determiner_id is NULL as the person its determiner_name has here. Not an entity (ADR 0002): a copy of a curated file, level with it after every load.';
COMMENT ON COLUMN determiner_alias.alias_key IS 'The name, trimmed and in lower case: what a determination''s determiner_name is matched against.';
COMMENT ON COLUMN determiner_alias.alias IS 'The name as the file spells it.';
COMMENT ON COLUMN determiner_alias.person IS 'The display name of the person it belongs to, as the file gives it.';
COMMENT ON COLUMN determiner_alias.person_id IS 'The person (person.entity_id) the name was first resolved to, when exactly one person had the display name. Kept: a display name can be reused, so a later person who takes the name is not given the earlier person''s determinations. NULL when no one had the name yet, or when released; then the name judges nothing.';
COMMENT ON COLUMN determiner_alias.released IS 'True when the person the row was bound to no longer has the display name the file gives: person_id was set to NULL and is not bound again by a load. A curator binds it again by changing person in the file (the nightly check lists released rows).';

-- Every determination with what its source said about expertise, and nothing judged (beeline-jwjf): determination with
-- is_expert under the name source_said_expert, so no view has a column named is_expert. For the readers that mean "the
-- collector's own entry", which is by what the source said (a volunteer's entry stays one when staff mark its
-- determiner), and cheap to read, since nothing here depends on the marks or the tree.
CREATE VIEW determination_by_source AS
SELECT entity_id, specimen_id, animal_id, qualifier, verbatim_identification, sex, caste, determiner_id, determiner_name,
       is_expert AS source_said_expert, channel, determined_on, determined_on_precision, recorded_at, notes
FROM determination;
COMMENT ON VIEW determination_by_source IS 'Every determination, as determination, with is_expert under the name source_said_expert: what the source or channel said (an Ecdysis identification, an expert''s sheet, the old Beeline''s expert field, a staff upload by a determiner marked at the time), which is not whether the determiner is competent in the name (determination_judged.counts_as_expert). For a reader that means a volunteer''s own entry. Nothing is judged here, so it is as cheap to read as determination.';
COMMENT ON COLUMN determination_by_source.entity_id IS 'The determination, determination.entity_id.';
COMMENT ON COLUMN determination_by_source.specimen_id IS 'As determination.specimen_id.';
COMMENT ON COLUMN determination_by_source.animal_id IS 'As determination.animal_id.';
COMMENT ON COLUMN determination_by_source.qualifier IS 'As determination.qualifier.';
COMMENT ON COLUMN determination_by_source.verbatim_identification IS 'As determination.verbatim_identification.';
COMMENT ON COLUMN determination_by_source.sex IS 'As determination.sex.';
COMMENT ON COLUMN determination_by_source.caste IS 'As determination.caste.';
COMMENT ON COLUMN determination_by_source.determiner_id IS 'As determination.determiner_id.';
COMMENT ON COLUMN determination_by_source.determiner_name IS 'As determination.determiner_name.';
COMMENT ON COLUMN determination_by_source.determined_on IS 'As determination.determined_on.';
COMMENT ON COLUMN determination_by_source.determined_on_precision IS 'As determination.determined_on_precision.';
COMMENT ON COLUMN determination_by_source.recorded_at IS 'As determination.recorded_at.';
COMMENT ON COLUMN determination_by_source.notes IS 'As determination.notes.';
COMMENT ON COLUMN determination_by_source.channel IS 'As determination.channel.';
COMMENT ON COLUMN determination_by_source.source_said_expert IS 'As determination.is_expert, what the source or channel said.';

-- Every determination, with whether it counts as an expert's (Peter, 2026-12-15, beeline-jwjf). THE RULE:
--   - Its determiner is a known person, by determiner_id or, where that is NULL, by a name in the curated alias table
--     (determiner_alias): it counts when one of that person's live marks covers the node the determination names,
--     or the person is marked for every name. A person's identification of a bee they collected counts like any other.
--   - Its determiner is unknown: what the source said decides (source_said_expert), as it always did.
--   - It is Symbiota's taxonomy update renaming a record (ecdysis_identification.nomenclatural_adjustment), which names
--     nobody: it counts exactly when the determination it renames counts (ecdysis_identification.renames_determination_id,
--     a stored fact), by the same rule applied to that determination; with no such link, what the source said.
-- Marks apply to determinations made before them: the judgement is made when a view is read, not when a determination
-- is recorded, so a later mark changes it. The column is_expert of determination, kept as stored, is what the source or
-- channel said, and is read only by the loaders and the comparison with the old Beeline's export (a test holds the list
-- of files). No view has a column named is_expert, so every reader chooses between the two meanings.
-- (That test is an IN rather than a join: it builds its side once without the distinct step, which saved 10 ms of the
-- view's 32 on production's store, 2026-12-15.)
-- Each determination is judged in one pass: the subject of the rule is the determination itself, or for an adjustment
-- the determination it renames (or the determinations, when they agree), and no part of the view is read twice.
CREATE VIEW determination_judged AS
SELECT s.entity_id, s.specimen_id, s.animal_id, s.qualifier, s.verbatim_identification, s.sex, s.caste, s.determiner_id,
       s.determiner_name, s.channel, s.determined_on, s.determined_on_precision, s.recorded_at, s.notes,
       s.source_said_expert,
       -- The person the determination's determiner is: determiner_id, or where that is NULL the person the alias table binds the
       -- written name to. For a reader that compares people (a collector's own identification, a change of person).
       s.determiner_person_id,
       -- The old Beeline's volunteer-field name, on a specimen that also has its expert-field name: the second is the name
       -- the old Beeline knew the specimen by, whatever order the two rows were imported in (Peter). Only that, so a volunteer's
       -- later old-Beeline name, which the nightly import still records until 31 December, is not demoted where no expert-field
       -- row stands beside it. THE ORDER OF A SPECIMEN'S DETERMINATIONS, oldest to newest, is defined here once: outranked
       -- first, then recorded_at, then entity_id; every reader of "the newest" orders by those three, newest first reversed.
       (s.channel = 'legacy_import' AND NOT s.source_said_expert
        AND s.specimen_id IN (SELECT specimen_id FROM determination_by_source WHERE channel = 'legacy_import' AND source_said_expert)) AS outranked,
       CASE WHEN s.linked_counts IS NOT NULL THEN s.linked_counts
            WHEN s.determiner_person_id IS NULL THEN s.source_said_expert
            ELSE u.person_id IS NOT NULL OR c.person_id IS NOT NULL END AS counts_as_expert
FROM (
  SELECT d.entity_id, d.specimen_id, d.animal_id, d.qualifier, d.verbatim_identification, d.sex, d.caste, d.determiner_id,
         d.determiner_name, d.channel, d.determined_on, d.determined_on_precision, d.recorded_at, d.notes,
         d.source_said_expert, coalesce(d.determiner_id, nd.person_id) AS determiner_person_id, r.linked_counts
  FROM determination_by_source d
  -- The few adjustments (Symbiota's renaming of a record), each judged as the determination or determinations it renames:
  -- a small side to join, so the whole table is not hashed. Several ecdysis_identification rows can link one adjustment to
  -- different determinations; it takes their judgement when they all agree, and otherwise none (linked_counts NULL), so it
  -- is judged by what its own source said.
  LEFT JOIN (
    SELECT l.determination_id,
           CASE WHEN bool_and(p.counts) = bool_or(p.counts) THEN bool_and(p.counts) END AS linked_counts
    FROM (SELECT DISTINCT determination_id, renames_determination_id AS renames_id
          FROM ecdysis_identification WHERE renames_determination_id IS NOT NULL) l
    JOIN (
      SELECT t.entity_id,
             CASE WHEN coalesce(t.determiner_id, nt.person_id) IS NULL THEN t.source_said_expert
                  ELSE u2.person_id IS NOT NULL OR c2.person_id IS NOT NULL END AS counts
      FROM determination_by_source t
      LEFT JOIN determiner_alias nt ON t.determiner_id IS NULL AND nt.alias_key = lower(trim(t.determiner_name))
      LEFT JOIN (SELECT DISTINCT person_id FROM expert_determiner WHERE animal_id IS NULL) u2 ON u2.person_id = coalesce(t.determiner_id, nt.person_id)
      LEFT JOIN expert_coverage c2 ON c2.person_id = coalesce(t.determiner_id, nt.person_id) AND c2.animal_id = t.animal_id
      WHERE t.entity_id IN (SELECT renames_determination_id FROM ecdysis_identification WHERE renames_determination_id IS NOT NULL)
    ) p ON p.entity_id = l.renames_id
    GROUP BY l.determination_id
  ) r ON r.determination_id = d.entity_id
  LEFT JOIN determiner_alias nd ON d.determiner_id IS NULL AND nd.alias_key = lower(trim(d.determiner_name))
) s
LEFT JOIN (SELECT DISTINCT person_id FROM expert_determiner WHERE animal_id IS NULL) u ON u.person_id = s.determiner_person_id
LEFT JOIN expert_coverage c ON c.person_id = s.determiner_person_id AND c.animal_id = s.animal_id;
COMMENT ON VIEW determination_judged IS 'Every determination with two readings of "expert". counts_as_expert: staff marked its determiner (by id, or by a name in the alias table, determiner_alias) as competent in the name it gives, or for every name; with an unknown determiner, what the source said; a nomenclatural adjustment counts exactly when the identification it renames did (an adjustment that renames several determinations judged differently counts as its own source said). source_said_expert: determination.is_expert as stored, what the source or channel said. Marks apply to determinations made before them. No column is named is_expert, so a reader has to choose.';
COMMENT ON COLUMN determination_judged.entity_id IS 'The determination, determination.entity_id.';
COMMENT ON COLUMN determination_judged.specimen_id IS 'As determination.specimen_id.';
COMMENT ON COLUMN determination_judged.animal_id IS 'As determination.animal_id.';
COMMENT ON COLUMN determination_judged.qualifier IS 'As determination.qualifier.';
COMMENT ON COLUMN determination_judged.verbatim_identification IS 'As determination.verbatim_identification.';
COMMENT ON COLUMN determination_judged.sex IS 'As determination.sex.';
COMMENT ON COLUMN determination_judged.caste IS 'As determination.caste.';
COMMENT ON COLUMN determination_judged.determiner_id IS 'As determination.determiner_id: NULL where Beeline did not link a person, even where a name in determiner_alias makes it judge the determination as theirs.';
COMMENT ON COLUMN determination_judged.determiner_person_id IS 'The person the determiner is: determiner_id, or where that is NULL the person determiner_alias binds determiner_name to; NULL where neither names a person.';
COMMENT ON COLUMN determination_judged.determiner_name IS 'As determination.determiner_name.';
COMMENT ON COLUMN determination_judged.channel IS 'As determination.channel.';
COMMENT ON COLUMN determination_judged.determined_on IS 'As determination.determined_on.';
COMMENT ON COLUMN determination_judged.determined_on_precision IS 'As determination.determined_on_precision.';
COMMENT ON COLUMN determination_judged.recorded_at IS 'As determination.recorded_at.';
COMMENT ON COLUMN determination_judged.notes IS 'As determination.notes.';
COMMENT ON COLUMN determination_judged.source_said_expert IS 'determination.is_expert as stored: whether the source or channel called the determination an expert''s (an Ecdysis identification, an expert''s sheet, the old Beeline''s expert field, a staff upload by a determiner staff had marked at the time). Not a statement of competence.';
COMMENT ON COLUMN determination_judged.outranked IS 'True for the old Beeline''s volunteer-field name (channel legacy_import, not said to be expert) on a specimen that also has an old-Beeline expert-field name. Part of the one order of a specimen''s determinations: outranked rows come first, then recorded_at, then entity_id, oldest to newest; the determination of record, expert_identification, the listings'' expert name and the genus comparison all order by it.';
COMMENT ON COLUMN determination_judged.counts_as_expert IS 'Whether the determination counts as an expert''s: its determiner is marked as competent in the name it gives; where the determiner is unknown, what the source said; a nomenclatural adjustment counts when the identification it renames did.';
