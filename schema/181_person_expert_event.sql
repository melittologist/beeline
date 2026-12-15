-- Staff marking a person as an expert determiner, or taking the mark away (beeline-kgyd.16, Peter, 2026-12-14).
--
-- A staff member's upload of the specimens file records each changed determination as expert when its determiner is an
-- expert (src/app/upload-determinations.ts). Only this table says who is one: a person's own determinations do not
-- count, because volunteers hold expert determinations from the old system and Ecdysis. Append-only, like
-- person_mailing_event (schema/014): the latest row for a person decides, so a second row replaces the first without
-- erasing it. expert_determiner is the one definition of who is an expert; the upload reads it.
CREATE TABLE person_expert_event (
  entity_id  INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  person_id  INTEGER NOT NULL REFERENCES person(entity_id),
  is_expert  BOOLEAN NOT NULL,
  decided_by TEXT NOT NULL,
  decided_at TIMESTAMP NOT NULL DEFAULT current_timestamp,
  reason     TEXT,
  reference  TEXT
);
COMMENT ON TABLE person_expert_event IS 'Each time staff marked a person as an expert determiner (is_expert true) or took the mark away (false). Append-only: nothing is updated or deleted, and the latest row for a person decides, which expert_determiner reads. A person with no row is not an expert determiner.';
COMMENT ON COLUMN person_expert_event.entity_id IS 'Drawn from the one sequence, so a later decision has a higher id: the order decisions are read in, since two made in one transaction share a decided_at.';
COMMENT ON COLUMN person_expert_event.person_id IS 'The person marked or unmarked.';
COMMENT ON COLUMN person_expert_event.is_expert IS 'true: staff say this person is an expert determiner. false: staff say they are not, whatever determinations they have.';
COMMENT ON COLUMN person_expert_event.decided_by IS 'The iNaturalist login of the member of staff who decided.';
COMMENT ON COLUMN person_expert_event.decided_at IS 'When, in UTC.';
COMMENT ON COLUMN person_expert_event.reason IS 'Why, in the staff member''s words, or NULL where none was given.';
COMMENT ON COLUMN person_expert_event.reference IS 'The request behind the mark, as the person who made it gave it (an email message id, an issue link), or NULL where none was given. Only the API takes one; the person''s page passes none.';

-- Who is an expert determiner (Peter, 2026-12-14): only staff marks decide, and the latest mark wins. A person with no
-- mark is not one, whatever determinations they have: volunteers hold expert determinations from the old system and
-- Ecdysis. (The first rule, in #577, counted a person's expert determinations; it was replaced the same day.)
-- One row for each person whose latest mark says they are one; decided_by and decided_at are that mark's.
CREATE VIEW expert_determiner AS
SELECT person_id, decided_by, decided_at
FROM (
  SELECT e.*, row_number() OVER (PARTITION BY person_id ORDER BY entity_id DESC) AS recency
  FROM person_expert_event e
) latest
WHERE recency = 1 AND is_expert;
COMMENT ON VIEW expert_determiner IS 'The people who are expert determiners, one row each: those whose latest row of person_expert_event says is_expert. A person with no mark is not one, whatever determinations they have. decided_by and decided_at are the latest mark''s. A determination in a staff upload is recorded as expert when its determiner is in this view.';
