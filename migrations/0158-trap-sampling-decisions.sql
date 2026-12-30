-- Migration for schema/016 and schema/186: staff and program leads decide who may enter trap samples (beeline-3vs.1).
-- Nobody's right changes when this runs, since nothing has been decided about anybody yet. The comment on program_lead
-- (schema/010) says what follows from leading, which is now one thing more.
CREATE TABLE person_trap_sampling_change (
  entity_id  INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  person_id  INTEGER NOT NULL REFERENCES person(entity_id),
  granted    BOOLEAN NOT NULL,
  decided_by TEXT NOT NULL,
  decided_at TIMESTAMP NOT NULL DEFAULT current_timestamp
);
COMMENT ON TABLE person_trap_sampling_change IS 'Each time staff or a program lead let a person enter trap samples (granted true) or stopped them (false). Append-only: nothing is updated or deleted, and the latest row for each person decides. Staff and leads have the same power over each other''s decisions, so a row does not say which of the two made it.';
COMMENT ON COLUMN person_trap_sampling_change.entity_id IS 'Drawn from the one sequence, so a later decision has a higher id: the order decisions are read in, since two made in one transaction share a decided_at.';
COMMENT ON COLUMN person_trap_sampling_change.person_id IS 'The person the decision is about.';
COMMENT ON COLUMN person_trap_sampling_change.granted IS 'true: they may enter trap samples. false: they may not, even if they have collected trap samples before.';
COMMENT ON COLUMN person_trap_sampling_change.decided_by IS 'The iNaturalist login of the member of staff or the program lead who decided.';
COMMENT ON COLUMN person_trap_sampling_change.decided_at IS 'When, in UTC.';

CREATE VIEW trap_sampling_standing AS
SELECT
  p.entity_id AS person_id,
  CASE
    WHEN l.person_id IS NOT NULL THEN 'leads'
    WHEN d.granted THEN 'granted'
    WHEN NOT d.granted THEN 'removed'
    ELSE 'trapped'
  END AS basis,
  l.person_id IS NOT NULL OR coalesce(d.granted, true) AS may_enter,
  d.decided_by,
  d.decided_at
FROM person p
LEFT JOIN (SELECT DISTINCT person_id FROM program_lead) l ON l.person_id = p.entity_id
LEFT JOIN (
  SELECT person_id, granted, decided_by, decided_at
  FROM (
    SELECT e.*, row_number() OVER (PARTITION BY person_id ORDER BY entity_id DESC) AS recency
    FROM person_trap_sampling_change e
  ) latest
  WHERE recency = 1
) d ON d.person_id = p.entity_id
LEFT JOIN (
  SELECT DISTINCT c.person_id
  FROM sample_collector c
  JOIN sample_method sm ON sm.sample_id = c.sample_id
  JOIN method m ON m.code = sm.method_code
  WHERE m.is_trap
) t ON t.person_id = p.entity_id
WHERE l.person_id IS NOT NULL OR d.person_id IS NOT NULL OR t.person_id IS NOT NULL;
COMMENT ON VIEW trap_sampling_standing IS 'Whether each person may enter trap samples, and why. A person with no row may not, unless they are staff, who always may and whom this view does not consider.';
COMMENT ON COLUMN trap_sampling_standing.person_id IS 'The person.';
COMMENT ON COLUMN trap_sampling_standing.basis IS 'leads: they lead a program. granted or removed: the latest decision about them (person_trap_sampling_change). trapped: nothing has been decided, and they are a collector on a sample whose method is a trap. The first that applies.';
COMMENT ON COLUMN trap_sampling_standing.may_enter IS 'true for every basis but removed.';
COMMENT ON COLUMN trap_sampling_standing.decided_by IS 'The iNaturalist login of whoever made the latest decision, or NULL where there is none.';
COMMENT ON COLUMN trap_sampling_standing.decided_at IS 'When that was, in UTC, or NULL.';

COMMENT ON TABLE program_lead IS 'person_id leads program_id: the program''s work is theirs to take up, and its questions theirs to answer. Set from /people through the person overlay (field leads). A lead may open the program''s Data tab, whose files hold collectors'' names and true coordinates, may enter samples directly rather than through iNaturalist, and may open people''s pages and decide there who else enters trap samples (person_trap_sampling_change); nothing else follows from leading.';
