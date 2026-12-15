-- Staff marking a person as an expert determiner, or taking the mark away (beeline-kgyd.16, Peter, 2026-12-14).
--
-- A staff member's upload of the specimens file records each changed determination as expert when its determiner is an
-- expert (src/app/upload-determinations.ts). Until now that meant the person already had a determination with
-- is_expert, which only the Ecdysis load, the old Beeline import and the sheet loader write, so a new taxonomist could
-- never become one. This table is staff saying so. Append-only, like person_mailing_event (schema/014): the latest row
-- for a person decides, so a second row replaces the first without erasing it. expert_determiner is the one definition
-- of who is an expert; the upload reads it.
CREATE TABLE person_expert_event (
  entity_id  INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  person_id  INTEGER NOT NULL REFERENCES person(entity_id),
  is_expert  BOOLEAN NOT NULL,
  decided_by TEXT NOT NULL,
  decided_at TIMESTAMP NOT NULL DEFAULT current_timestamp,
  reason     TEXT
);
COMMENT ON TABLE person_expert_event IS 'Each time staff marked a person as an expert determiner (is_expert true) or took the mark away (false). Append-only: nothing is updated or deleted, and the latest row for a person decides, which expert_determiner reads. A person with no row is an expert if they already have a determination with is_expert.';
COMMENT ON COLUMN person_expert_event.entity_id IS 'Drawn from the one sequence, so a later decision has a higher id: the order decisions are read in, since two made in one transaction share a decided_at.';
COMMENT ON COLUMN person_expert_event.person_id IS 'The person marked or unmarked.';
COMMENT ON COLUMN person_expert_event.is_expert IS 'true: staff say this person is an expert determiner. false: staff say they are not, whatever determinations they have.';
COMMENT ON COLUMN person_expert_event.decided_by IS 'The iNaturalist login of the member of staff who decided.';
COMMENT ON COLUMN person_expert_event.decided_at IS 'When, in UTC.';
COMMENT ON COLUMN person_expert_event.reason IS 'Why, in the staff member''s words, or NULL where none was given.';

-- Who is an expert determiner (Peter, 2026-12-14): the latest mark decides; with no mark, a person who already has a
-- determination with is_expert is one. One row for each expert, none for anybody else. basis says which of the two
-- made them one, and decided_by and decided_at say who marked them and when, NULL where the basis is determinations.
CREATE VIEW expert_determiner AS
SELECT person_id, 'marked' AS basis, decided_by, decided_at
FROM (
  SELECT e.*, row_number() OVER (PARTITION BY person_id ORDER BY entity_id DESC) AS recency
  FROM person_expert_event e
) latest
WHERE recency = 1 AND is_expert
UNION ALL
SELECT DISTINCT d.determiner_id AS person_id, 'determinations' AS basis, NULL AS decided_by, NULL AS decided_at
FROM determination d
WHERE d.is_expert AND d.determiner_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM person_expert_event e WHERE e.person_id = d.determiner_id);
COMMENT ON VIEW expert_determiner IS 'The people who are expert determiners, one row each. The latest row of person_expert_event decides; a person with none is one when they have a determination with is_expert. basis is marked or determinations; decided_by and decided_at are the mark''s, NULL for determinations. A determination staff upload is recorded as expert when its determiner is in this view.';
