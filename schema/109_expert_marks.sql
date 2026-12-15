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

-- People whose name is the same as a determiner's name when case and the space around it are ignored, where exactly one
-- person has it. The Ecdysis loader gives a determination a determiner_id only where a name is in the alias file
-- (ingest/determiner-aliases.csv); 350 expert determinations on production's backup of 2026-12-15 name a person by the
-- name Beeline holds for them and no alias (Peter, 2026-12-15: judge them as that person).
CREATE VIEW determiner_name_person AS
SELECT lower(trim(display_name)) AS name_key, min(entity_id) AS person_id
FROM person
GROUP BY lower(trim(display_name))
HAVING count(*) = 1;
COMMENT ON VIEW determiner_name_person IS 'The person each name belongs to, where exactly one person has it once case and the space around it are ignored. name_key is lower(trim(display_name)). determination_judged judges a determination whose determiner_id is NULL as the person its determiner_name belongs to here.';
COMMENT ON COLUMN determiner_name_person.name_key IS 'The person''s display_name, trimmed and in lower case.';
COMMENT ON COLUMN determiner_name_person.person_id IS 'The one person with that name.';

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
--   - Its determiner is a known person, by determiner_id or, where that is NULL, by a name only one person has
--     (determiner_name_person): it counts when one of that person's live marks covers the node the determination names,
--     or the person is marked for every name. A person's identification of a bee they collected counts like any other.
--   - Its determiner is unknown: what the source said decides (source_said_expert), as it always did.
--   - It is Symbiota's taxonomy update renaming a record (ecdysis_identification.nomenclatural_adjustment), which names
--     nobody: it counts exactly when the identification it renames counted. That is the nearest earlier identification
--     of the same Ecdysis occurrence that is not an adjustment; with none in Beeline, what the source said.
-- Marks apply to determinations made before them: the judgement is made when a view is read, not when a determination
-- is recorded, so a later mark changes it. The column is_expert of determination, kept as stored, is what the source or
-- channel said, and is read only by the loaders and the comparison with the old Beeline's export (a test holds the list
-- of files). No view has a column named is_expert, so every reader chooses between the two meanings.
CREATE VIEW determination_judged AS
WITH named AS (
  SELECT d.entity_id, d.specimen_id, d.animal_id, d.qualifier, d.verbatim_identification, d.sex, d.caste, d.determiner_id,
         d.determiner_name, d.source_said_expert, d.channel, d.determined_on, d.determined_on_precision, d.recorded_at, d.notes,
         coalesce(d.determiner_id, np.person_id) AS judged_id
  FROM determination_by_source d
  LEFT JOIN determiner_name_person np ON d.determiner_id IS NULL AND np.name_key = lower(trim(d.determiner_name))
),
direct AS (
  SELECT n.*,
         CASE WHEN n.judged_id IS NULL THEN n.source_said_expert
              ELSE u.person_id IS NOT NULL OR c.person_id IS NOT NULL END AS direct_counts
  FROM named n
  LEFT JOIN (SELECT DISTINCT person_id FROM expert_determiner WHERE animal_id IS NULL) u ON u.person_id = n.judged_id
  LEFT JOIN expert_coverage c ON c.person_id = n.judged_id AND c.animal_id = n.animal_id
),
-- The Ecdysis identification behind each determination, one row each. Only the adjustments, a few hundred rows, are
-- looked at below, so nothing here costs a read of the whole determination table.
ecdysis AS (
  SELECT determination_id, bool_or(coalesce(nomenclatural_adjustment, false)) AS is_adjustment, min(occurrence_id) AS occurrence_id
  FROM ecdysis_identification GROUP BY determination_id
),
adjustment AS (
  SELECT x.entity_id, x.specimen_id, x.channel, x.recorded_at, x.direct_counts, coalesce(e.occurrence_id, '') AS occurrence_key
  FROM direct x
  JOIN ecdysis e ON e.determination_id = x.entity_id AND e.is_adjustment
),
-- For each adjustment, the nearest earlier determination of the same specimen, channel and occurrence that is not itself
-- an adjustment: the identification it renames.
renamed AS (
  SELECT a.entity_id AS adjustment_id, c.direct_counts,
         row_number() OVER (PARTITION BY a.entity_id ORDER BY c.recorded_at DESC, c.entity_id DESC) AS nearness
  FROM adjustment a
  JOIN direct c ON c.specimen_id = a.specimen_id AND c.channel = a.channel
               AND (c.recorded_at < a.recorded_at OR (c.recorded_at = a.recorded_at AND c.entity_id < a.entity_id))
  LEFT JOIN ecdysis ce ON ce.determination_id = c.entity_id
  WHERE coalesce(ce.is_adjustment, false) = false AND coalesce(ce.occurrence_id, '') = a.occurrence_key
),
-- With no earlier identification in Beeline, an adjustment follows the first adjustment of its occurrence, which is
-- itself, so it counts as the source said or its determiner's marks decide.
adjusted AS (
  SELECT a.entity_id, a.specimen_id,
         coalesce(r.direct_counts,
                  first_value(a.direct_counts) OVER (PARTITION BY a.specimen_id, a.channel, a.occurrence_key ORDER BY a.recorded_at, a.entity_id)) AS counts_as_expert
  FROM adjustment a
  LEFT JOIN renamed r ON r.adjustment_id = a.entity_id AND r.nearness = 1
)
SELECT d.entity_id, d.specimen_id, d.animal_id, d.qualifier, d.verbatim_identification, d.sex, d.caste, d.determiner_id,
       d.determiner_name, d.channel, d.determined_on, d.determined_on_precision, d.recorded_at, d.notes,
       d.source_said_expert,
       coalesce(j.counts_as_expert, d.direct_counts) AS counts_as_expert
FROM direct d
LEFT JOIN adjusted j ON j.entity_id = d.entity_id AND j.specimen_id = d.specimen_id;
COMMENT ON VIEW determination_judged IS 'Every determination with two readings of "expert". counts_as_expert: staff marked its determiner (by id, or by a name only one person has) as competent in the name it gives, or for every name; with an unknown determiner, what the source said; a nomenclatural adjustment counts exactly when the identification it renames did. source_said_expert: determination.is_expert as stored, what the source or channel said. Marks apply to determinations made before them. No column is named is_expert, so a reader has to choose.';
COMMENT ON COLUMN determination_judged.entity_id IS 'The determination, determination.entity_id.';
COMMENT ON COLUMN determination_judged.specimen_id IS 'As determination.specimen_id.';
COMMENT ON COLUMN determination_judged.animal_id IS 'As determination.animal_id.';
COMMENT ON COLUMN determination_judged.qualifier IS 'As determination.qualifier.';
COMMENT ON COLUMN determination_judged.verbatim_identification IS 'As determination.verbatim_identification.';
COMMENT ON COLUMN determination_judged.sex IS 'As determination.sex.';
COMMENT ON COLUMN determination_judged.caste IS 'As determination.caste.';
COMMENT ON COLUMN determination_judged.determiner_id IS 'As determination.determiner_id: NULL where Beeline did not link a person, even where a name only one person has makes it judge the determination as theirs.';
COMMENT ON COLUMN determination_judged.determiner_name IS 'As determination.determiner_name.';
COMMENT ON COLUMN determination_judged.channel IS 'As determination.channel.';
COMMENT ON COLUMN determination_judged.determined_on IS 'As determination.determined_on.';
COMMENT ON COLUMN determination_judged.determined_on_precision IS 'As determination.determined_on_precision.';
COMMENT ON COLUMN determination_judged.recorded_at IS 'As determination.recorded_at.';
COMMENT ON COLUMN determination_judged.notes IS 'As determination.notes.';
COMMENT ON COLUMN determination_judged.source_said_expert IS 'determination.is_expert as stored: whether the source or channel called the determination an expert''s (an Ecdysis identification, an expert''s sheet, the old Beeline''s expert field, a staff upload by a determiner staff had marked at the time). Not a statement of competence.';
COMMENT ON COLUMN determination_judged.counts_as_expert IS 'Whether the determination counts as an expert''s: its determiner is marked as competent in the name it gives; where the determiner is unknown, what the source said; a nomenclatural adjustment counts when the identification it renames did.';
