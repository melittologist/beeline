-- Migration for schema/181_person_expert_event.sql (beeline-kgyd.16): staff mark a person as an expert determiner.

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
