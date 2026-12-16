-- Migration for schema/109_expert_marks.sql, schema/110, schema/111_view_expert_identification.sql, schema/156,
-- schema/181_expert_coverage.sql and schema/040 (beeline-jwjf): a staff mark covers a node of the tree, or every name;
-- whether a determination counts as an expert's is judged from the marks (determination_judged); the table of the nodes
-- the marks cover is filled here and kept level by src/expert-coverage.ts. Nothing in determination is changed or written.
-- The ten marks made on 2026-12-15 keep their meaning: they have no node, so they cover every name.

ALTER TABLE person_expert_event ADD COLUMN animal_id INTEGER;

-- The link from a nomenclatural adjustment to the determination it renames (schema/040), written by the Ecdysis loader
-- from now on and backfilled here by the same rule: the nearest earlier determination of the same specimen and channel
-- from an identification of the same occurrence that is not an adjustment; no link where an occurrence id is missing.
ALTER TABLE ecdysis_identification ADD COLUMN renames_determination_id INTEGER;
COMMENT ON COLUMN ecdysis_identification.renames_determination_id IS 'For a nomenclatural adjustment with an occurrence_id: the determination whose name Symbiota renamed, the nearest earlier determination of the same specimen that came from an identification of the same occurrence and is not itself an adjustment (beeline-jwjf). Written by the Ecdysis loader once an adjustment is recorded, and by migration 0151 for those recorded before. NULL where there is none, or where the occurrence_id is missing: a missing id never matches another missing id. determination_judged counts an adjustment as an expert''s exactly when this determination counts.';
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
  WHERE n.record_id = e.record_id AND e.renames_determination_id IS DISTINCT FROM n.target;

COMMENT ON TABLE person_expert_event IS 'Each time staff marked a person as an expert determiner for a node of the tree, or for every name, (is_expert true) or took that mark away (false). Append-only: nothing is updated or deleted. For each person and node, or for each person and every name, the latest row decides, which expert_determiner reads. A person with no live mark is not an expert determiner.';

COMMENT ON COLUMN person_expert_event.is_expert IS 'true: staff say this person is an expert determiner for the node (or for every name). false: staff take that mark away.';

COMMENT ON COLUMN person_expert_event.animal_id IS 'The node of the tree (animal.entity_id) the mark covers, with every node filed under it; NULL where it covers every name, as the marks made on 2026-12-15 do. Only a species or a node of an anchor rank (a genus, a family or above) may be named, because a subfamily, tribe, subtribe or subgenus can be refiled and the mark would then cover other bees (src/expert-determiners.ts holds the rule).';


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


-- Who is an expert determiner, and for what (Peter, 2026-12-14 and 2026-12-15). One row for each person and node whose
-- latest mark says the person is one; a mark for a node and a later mark for every name are separate pairs, and taking a
-- mark away names the pair it ends.
CREATE OR REPLACE VIEW expert_determiner AS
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

-- schema/040: the column's comment.
COMMENT ON COLUMN determination.is_expert IS 'What the source or channel said: true for an Ecdysis identification, an expert''s own sheet, the old Beeline''s expert field and a staff upload by a determiner staff had marked, false for a volunteer''s own entry. It is not whether the determiner is competent in the name: that is determination_judged.counts_as_expert, judged from staff''s marks (schema/109, beeline-jwjf). Only the loaders'' own checks and the comparison with the old Beeline''s export read this column; every other reader reads the view.';


-- The determination of record for each specimen (beeline-jwjf rewrote the order; Peter, 2026-12-15). Read
-- determination_judged (schema/109), which says whether each determination counts as an expert's.
-- The order, first to last:
--   1. one that counts as an expert's, or an Ecdysis identification that Ecdysis called expert: for a specimen Ecdysis
--      holds, Ecdysis's current name stays the record even when its determiner is not marked as competent in it
--      (Peter, 2026-12-01, the rule in src/load-ecdysis.ts). The marks decide which identification is shown as the
--      expert's, not which name is the record;
--   2. not outranked (determination_judged.outranked: the old Beeline's volunteer-field name, only where the specimen also has an expert-field name; a later volunteer name that the nightly import records stands): where the old Beeline recorded an expert field and a volunteer field
--      together, the expert field's name wins (Peter). Their recorded_at cannot decide it, since 730 settled specimens
--      on production have the volunteer-field row recorded later only because of the order they were imported in;
--   3. the latest recorded_at, so a later determination that counts supersedes an earlier one, and a late import of an
--      old determination still supersedes, matching append-only intent;
--   4. the higher entity_id.
-- Ecdysis's superseded identifications are recorded at the moment Ecdysis entered them, in the past (schema/040), so
-- among its identifications the current one is the latest and wins step 3.
CREATE OR REPLACE VIEW determination_of_record AS
SELECT entity_id, specimen_id, animal_id, qualifier, verbatim_identification,
       sex, caste, determiner_id, determiner_name,
       counts_as_expert, source_said_expert, outranked, channel, determined_on, determined_on_precision, recorded_at, notes
FROM (
  SELECT j.*,
         row_number() OVER (
           PARTITION BY specimen_id
           ORDER BY (counts_as_expert OR (channel = 'ecdysis_import' AND source_said_expert)) DESC,
                    outranked ASC, recorded_at DESC, entity_id DESC
         ) AS rn
  FROM determination_judged j
) ranked
WHERE rn = 1;
COMMENT ON VIEW determination_of_record IS 'The determination each specimen is known by, one row per specimen: first one that counts as an expert''s (determination_judged.counts_as_expert) or that Ecdysis recorded and called expert, then anything not outranked by the old Beeline''s expert-field name, then the latest recorded, then the highest id. For a specimen Ecdysis holds, its current identification stays the record whoever made it. counts_as_expert and source_said_expert are as in determination_judged.';

-- What experts have said each specimen is, as a story rather than as rows
-- (beeline-xegx): one row for each stretch of a specimen's expert
-- determinations that agree on the name, so a volunteer can be shown when
-- their bee was identified, and when an expert changed their mind.
--
-- Not one row per determination, because a new determination is not always
-- news. The Ecdysis loader records the identification Ecdysis calls current
-- as a new event even when it repeats the name the old Beeline already held
-- for the specimen (src/load-ecdysis.ts), and on production the first load
-- recorded 36,359 in one night (2026-11-04), most of them names volunteers
-- had already been shown. Consecutive determinations with the same node and
-- qualifier are therefore one identification; a different node or qualifier
-- starts the next, and so does a different person giving the same name where
-- both are people Beeline knows: an expert confirming a name, most often a
-- volunteer's own that Washington's staff uploaded to Ecdysis (514 on the store
-- of 2026-11-11, 469 of them the collector's). Two determinations naming nobody,
-- or one, stay one stretch, so the old Beeline's unattributed copy of a name
-- and Ecdysis's repeat of it are still one. Expert determinations only, which
-- are those that count as an expert's (determination_judged, schema/109;
-- beeline-jwjf): a volunteer's own name for their bee is not news to them, and
-- an expert's stays the record whatever a volunteer says after it, and a later one that counts supersedes an earlier one (schema/110).
-- An Ecdysis identification by somebody staff have not marked as competent in
-- its name is left out, though Ecdysis's current name stays the record.
--
-- WHEN IT WAS IDENTIFIED, which is what the front page orders by, is the
-- earliest evidence any of the stretch's determinations carries:
--   - a day the determiner stated (determined_on with no precision);
--   - the moment it was entered in Ecdysis (ecdysis_identification.entered_at),
--     which Symbiota exports as wall-clock time with no zone. It is Pacific
--     time, the collection's (WSUC, in Pullman): the archive of 2026-11-04
--     enters nothing before 09:00 or after 21:00. Read as UTC it would put an
--     entry at 06:30 on the day before;
--   - the moment the expert's sheet was sent (worksheet_determination.file_modified_at),
--     used where the sheet stated less than a day. That is only the latest the
--     identification could have been made, and identified_at_is_bound says so:
--     none of the 1,832 determinations on the Idaho sheet states a date, and
--     the page says "on or before" rather than presenting the day the sheet
--     arrived as the day each bee was identified;
--   - for one made in Beeline, the moment Beeline recorded it;
--   - for one read from Ecdysis without an entry time, the moment Beeline
--     recorded it, which is only a bound, like a sheet's.
-- Not recorded_at in general: the 4 November load's identifications were
-- entered in Ecdysis between February and November 2026, and dated by the
-- load they would all read as that one night. A stated day is placed at noon
-- UTC, which is the same calendar day in Oregon, since the page shows the
-- day an instant fell on in Pacific time.
--
-- The old Beeline's expert determinations carry no date at all (none of
-- 187,743 on the store of 2026-11-11), so a stretch with one of them in it
-- has identified_at NULL: the old Beeline knew the name at a time it never
-- recorded, so a later Ecdysis entry or sheet repeating the name dates only
-- the repeat, not the identification. It is history that cannot be placed,
-- and is no news (Peter, 2026-11-12). On that store 20,902 of the 208,645
-- stretches are dated, against 45,120 if a later repeat dated the old
-- Beeline's names; an expert confirming such a name, being a different known
-- person, still starts a stretch of its own and is dated.
-- The order of a specimen's determinations, oldest to newest, is determination_judged's: its rows outranked first (the old
-- Beeline's volunteer-field name where the specimen also has an expert-field one), then recorded_at, then entity_id, so the
-- latest stretch is the determination of record's (schema/110) wherever that determination counts.
CREATE OR REPLACE VIEW expert_identification AS
WITH evidence AS (
  SELECT d.entity_id, d.specimen_id, d.animal_id, d.qualifier,
         d.determiner_id, d.determiner_name, d.determiner_person_id AS person_id, d.recorded_at, d.outranked,
         coalesce(ei.nomenclatural_adjustment, false) AS is_adjustment,
         CASE
           WHEN d.determined_on IS NOT NULL AND d.determined_on_precision IS NULL
             THEN CAST(d.determined_on AS TIMESTAMPTZ) + INTERVAL '12 hours'
           WHEN ei.entered_at IS NOT NULL THEN ei.entered_at AT TIME ZONE 'America/Los_Angeles'
           WHEN wd.file_modified_at IS NOT NULL THEN wd.file_modified_at
           WHEN d.channel IN ('in_app', 'ecdysis_import') THEN d.recorded_at
         END AS evidence_at,
         -- A sheet's sending time, and Beeline's own record of an Ecdysis
         -- identification with no entry time, are bounds rather than the moment.
         CASE
           WHEN d.determined_on IS NOT NULL AND d.determined_on_precision IS NULL THEN 0
           WHEN ei.entered_at IS NOT NULL THEN 0
           WHEN wd.file_modified_at IS NOT NULL THEN 1
           WHEN d.channel = 'ecdysis_import' THEN 1
           ELSE 0
         END AS evidence_is_bound
  FROM determination_judged d
  -- One row per determination: several recordIDs can point at one event (a
  -- history row linked to the record's event carries no entry time), and a
  -- row each would date it by recorded_at as well as by its entry time.
  LEFT JOIN (SELECT determination_id, min(entered_at) AS entered_at, bool_or(nomenclatural_adjustment) AS nomenclatural_adjustment
             FROM ecdysis_identification GROUP BY determination_id) ei ON ei.determination_id = d.entity_id
  LEFT JOIN worksheet_determination wd ON wd.determination_id = d.entity_id
  WHERE d.counts_as_expert
),
-- Runs of one name and qualifier, before people are considered.
name_marked AS (
  SELECT e.*,
         CASE WHEN lag(e.entity_id) OVER w IS NOT NULL
                AND lag(e.animal_id) OVER w IS NOT DISTINCT FROM e.animal_id
                AND lag(e.qualifier) OVER w IS NOT DISTINCT FROM e.qualifier
              THEN 0 ELSE 1 END AS new_name
  FROM evidence e
  WINDOW w AS (PARTITION BY e.specimen_id ORDER BY e.outranked DESC, e.recorded_at, e.entity_id)
),
name_runs AS (
  SELECT n.*,
         sum(n.new_name) OVER (
           PARTITION BY n.specimen_id ORDER BY n.outranked DESC, n.recorded_at, n.entity_id
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS name_run
  FROM name_marked n
),
-- The last person Beeline knows to have given this name, at or before each
-- determination, within the run of that name: so a repeat naming nobody
-- between a volunteer's name and an expert's confirmation of it does not hide
-- the change of person, and a person who gave an earlier name is never
-- compared with one who gives the next. People are compared as persons: a determination whose determiner is a name
-- the alias table binds to a person is that person's (determination_judged.determiner_person_id), so the same person
-- written two ways stays in one stretch. Portable without IGNORE NULLS: a
-- running count of determinations that name somebody groups each with the
-- last one that did, which heads its group.
known_run AS (
  SELECT r.*,
         count(r.person_id) OVER (
           PARTITION BY r.specimen_id, r.name_run ORDER BY r.outranked DESC, r.recorded_at, r.entity_id
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS known_seq
  FROM name_runs r
),
known AS (
  SELECT k.*,
         first_value(k.person_id) OVER (
           PARTITION BY k.specimen_id, k.name_run, k.known_seq ORDER BY k.outranked DESC, k.recorded_at, k.entity_id
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS last_known_id
  FROM known_run k
),
marked AS (
  SELECT e.*,
         CASE WHEN lag(e.entity_id) OVER w IS NOT NULL
                AND lag(e.animal_id) OVER w IS NOT DISTINCT FROM e.animal_id
                AND lag(e.qualifier) OVER w IS NOT DISTINCT FROM e.qualifier
                AND (lag(e.last_known_id) OVER w IS NULL OR e.person_id IS NULL
                     OR lag(e.last_known_id) OVER w = e.person_id)
              THEN 0 ELSE 1 END AS starts_stretch
  FROM known e
  WINDOW w AS (PARTITION BY e.specimen_id ORDER BY e.outranked DESC, e.recorded_at, e.entity_id)
),
numbered AS (
  SELECT m.*,
         sum(m.starts_stretch) OVER (
           PARTITION BY m.specimen_id ORDER BY m.outranked DESC, m.recorded_at, m.entity_id
           ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS stretch
  FROM marked m
),
credited AS (
  -- Who to credit: the first determination in the stretch that names
  -- anybody, since the old Beeline's copy of an identification often names
  -- nobody and Ecdysis's repeat of it does. One determination supplies both
  -- the person and the name, so the two can never belong to different people.
  SELECT n.*,
         first_value(n.entity_id) OVER (
           PARTITION BY n.specimen_id, n.stretch
           ORDER BY CASE WHEN n.determiner_id IS NULL AND n.determiner_name IS NULL THEN 1 ELSE 0 END,
                    n.outranked DESC, n.recorded_at, n.entity_id
           ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
         ) AS credited_entity_id,
         -- Whether the stretch's earliest evidence is only a bound. An
         -- adjustment is left out of the dating where a person's
         -- identification of the same name shares its stretch: Symbiota
         -- renamed the record, and the name was identified later. Where
         -- two moments tie, the exact one says when, and the bound only agrees.
         first_value(n.evidence_is_bound) OVER (
           PARTITION BY n.specimen_id, n.stretch
           ORDER BY CASE WHEN n.is_adjustment AND NOT n.stretch_is_all_adjustment THEN 1 ELSE 0 END,
                    CASE WHEN n.evidence_at IS NULL THEN 1 ELSE 0 END, n.evidence_at, n.evidence_is_bound, n.entity_id
           ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
         ) AS earliest_is_bound
  FROM (
    SELECT m.*, bool_and(m.is_adjustment) OVER (PARTITION BY m.specimen_id, m.stretch) AS stretch_is_all_adjustment
    FROM numbered m
  ) n
),
stretches AS (
  SELECT specimen_id, stretch, animal_id, qualifier,
         max(CASE WHEN entity_id = credited_entity_id THEN determiner_id END) AS determiner_id,
         max(CASE WHEN entity_id = credited_entity_id THEN determiner_name END) AS determiner_name,
         -- Dated by the determinations that count: all of them, or, in a stretch
         -- that mixes Symbiota's renaming with a person's identification of the
         -- same name, the person's alone. Undated where any of those is: the
         -- old Beeline's.
         CASE WHEN max(CASE WHEN evidence_at IS NULL AND (NOT is_adjustment OR stretch_is_all_adjustment) THEN 1 ELSE 0 END) = 1 THEN NULL
              ELSE min(CASE WHEN NOT is_adjustment OR stretch_is_all_adjustment THEN evidence_at END) END AS identified_at,
         -- Only a dated identification can be a bound; an undated one is neither.
         max(CASE WHEN evidence_at IS NULL AND (NOT is_adjustment OR stretch_is_all_adjustment) THEN 1 ELSE 0 END) = 0
           AND max(earliest_is_bound) = 1 AS identified_at_is_bound,
         min(recorded_at) AS first_recorded_at,
         max(recorded_at) AS last_recorded_at,
         -- Every determination in the stretch is Symbiota renaming the record.
         bool_and(is_adjustment) AS is_nomenclatural_adjustment
  FROM credited
  GROUP BY specimen_id, stretch, animal_id, qualifier
)
SELECT s.specimen_id, CAST(s.stretch AS INTEGER) AS stretch, s.animal_id, s.qualifier,
       s.determiner_id, s.determiner_name,
       s.identified_at, s.identified_at_is_bound, s.first_recorded_at, s.last_recorded_at,
       lag(s.animal_id) OVER w AS previous_animal_id,
       lag(s.qualifier) OVER w AS previous_qualifier,
       lag(s.determiner_id) OVER w AS previous_determiner_id,
       lag(s.determiner_name) OVER w AS previous_determiner_name,
       s.stretch = max(s.stretch) OVER (PARTITION BY s.specimen_id) AS is_latest,
       s.is_nomenclatural_adjustment
FROM stretches s
WINDOW w AS (PARTITION BY s.specimen_id ORDER BY s.stretch);

COMMENT ON VIEW expert_identification IS 'One row per stretch of a specimen''s determinations that count as an expert''s (determination_judged) and agree on the name (node and qualifier), in the order Beeline recorded them: when an expert first named the bee, each time an expert changed the name, and each time a different known person confirmed it (beeline-xegx). A repeat of the same name, such as Ecdysis re-recording what the old Beeline held, is not a new row.';
COMMENT ON COLUMN expert_identification.stretch IS 'The stretch''s place in the specimen''s history, from 1.';
COMMENT ON COLUMN expert_identification.determiner_id IS 'The person Beeline knows, from the first determination in the stretch that names anybody.';
COMMENT ON COLUMN expert_identification.determiner_name IS 'The name as written, from the same determination as determiner_id.';
COMMENT ON COLUMN expert_identification.identified_at IS 'The earliest evidence of when the name was given: a stated day (at noon UTC), Ecdysis''s entry time, the time an expert''s sheet was sent, or, made in Beeline, when it was recorded. NULL when the old Beeline, which kept no dates, held the name in the stretch: whatever repeated it later dates only the repeat.';
COMMENT ON COLUMN expert_identification.identified_at_is_bound IS 'True when identified_at is only the latest the name could have been given: the time an expert''s sheet was sent, the sheet stating no day, or Beeline''s record of an Ecdysis identification that came with no entry time.';
COMMENT ON COLUMN expert_identification.first_recorded_at IS 'When Beeline first recorded this name for the specimen.';
COMMENT ON COLUMN expert_identification.previous_animal_id IS 'The name the stretch before said, if any: what an expert changed it from.';
COMMENT ON COLUMN expert_identification.previous_determiner_id IS 'Who gave the name the stretch before, if Beeline knows them. Always somebody who counts as an expert for that name or somebody whose source called the identification expert and whom Beeline cannot tell from an expert; a volunteer whose identification Washington''s staff uploaded to Ecdysis is left out of the stretches unless staff marked them as competent in the name.';
COMMENT ON COLUMN expert_identification.previous_determiner_name IS 'Who gave the name the stretch before, as written there.';
COMMENT ON COLUMN expert_identification.is_latest IS 'Whether this is the latest expert name the specimen has, the last stretch of those that count as an expert''s (determination_judged). It is the determination of record (schema/110), except where Ecdysis holds the specimen and its current identification is by somebody who does not count for the name, in which case the record follows Ecdysis.';
COMMENT ON COLUMN expert_identification.is_nomenclatural_adjustment IS 'True when every determination in the stretch is Symbiota''s taxonomy update renaming the record, with no determiner (ecdysis_identification.nomenclatural_adjustment, beeline-uhx1). Nobody identified the bee, so the front page and Your bees leave the stretch out; it stays here because it is the name the specimen has.';

-- schema/156: specimen_stage reads determination_judged.
CREATE OR REPLACE VIEW specimen_stage AS
SELECT o.specimen_id,
       o.sample_id,
       CASE WHEN EXISTS (SELECT 1 FROM determination_judged d WHERE d.specimen_id = o.specimen_id AND d.counts_as_expert) THEN 'expert'
            WHEN EXISTS (SELECT 1 FROM determination d WHERE d.specimen_id = o.specimen_id) THEN 'volunteer'
            ELSE 'printed'
       END AS stage
FROM specimen_on_paper o;
COMMENT ON VIEW specimen_stage IS 'One row per specimen whose label is on paper (specimen_on_paper), with the furthest stage it is at now: expert (any determination that counts as an expert''s, determination_judged.counts_as_expert, a collector''s own and a nomenclatural adjustment included), else volunteer (any other determination), else printed (none). A precedence among three stages, not progress: say where the specimen is now. A specimen not on paper has no row; its place is in sample_specimen_stage (beeline-mkvh).';

-- The definition of expert_coverage (schema/109) and the check that the table agrees with it (beeline-jwjf). They sit
-- here because they walk animal_tree (schema/117), which is created after the views that read the table.

-- Every node each live node mark covers, by the tree as it stands: the marked node, then every node filed under it
-- (animal_tree.filed_under_id, the tree as it is filed now). The depth stops the walk at 32, as animal_anchor does.
CREATE VIEW expert_coverage_rule AS
WITH RECURSIVE below(person_id, animal_id, depth) AS (
  SELECT person_id, animal_id, 1 FROM expert_determiner WHERE animal_id IS NOT NULL
  UNION ALL
  SELECT b.person_id, t.entity_id, b.depth + 1
  FROM below b
  JOIN animal_tree t ON t.filed_under_id = b.animal_id
  WHERE b.depth < 32
)
SELECT DISTINCT person_id, animal_id FROM below;
COMMENT ON VIEW expert_coverage_rule IS 'The definition of the stored table expert_coverage: for each live node mark (expert_determiner), the marked node and every node filed under it by the tree as it stands. Read the table, not this view.';
COMMENT ON COLUMN expert_coverage_rule.person_id IS 'The person marked.';
COMMENT ON COLUMN expert_coverage_rule.animal_id IS 'A node the person''s marks cover.';

-- Where the table and its definition differ: a row missing from the table, or one it should not have. Empty after
-- src/expert-coverage.ts runs. The nightly job runs this, and where it finds a row, rebuilds the table and says so; a
-- test holds it empty after each writer of the tree and of the marks.
CREATE VIEW expert_coverage_stale AS
SELECT person_id, animal_id, 'missing' AS problem FROM (
  SELECT person_id, animal_id FROM expert_coverage_rule
  EXCEPT
  SELECT person_id, animal_id FROM expert_coverage
) missing
UNION ALL
SELECT person_id, animal_id, 'extra' AS problem FROM (
  SELECT person_id, animal_id FROM expert_coverage
  EXCEPT
  SELECT person_id, animal_id FROM expert_coverage_rule
) extra;
COMMENT ON VIEW expert_coverage_stale IS 'The rows of expert_coverage that differ from expert_coverage_rule: missing (the table lacks it) or extra (the table has one it should not). Empty after every rebuild; not empty when a mark or the tree changed and nothing rebuilt the table.';
COMMENT ON COLUMN expert_coverage_stale.person_id IS 'The person marked.';
COMMENT ON COLUMN expert_coverage_stale.animal_id IS 'The node.';
COMMENT ON COLUMN expert_coverage_stale.problem IS 'missing or extra.';

-- The first fill: every node each live node mark covers. The marks of 2026-12-15 cover every name, so a store holding only those fills nothing.
INSERT INTO expert_coverage SELECT person_id, animal_id FROM expert_coverage_rule;
