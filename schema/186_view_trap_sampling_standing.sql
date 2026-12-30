-- Who may enter trap samples, apart from staff, and why (beeline-3vs.1; Peter, 2026-11-24 and 2026-12-29). Leading a
-- program comes first; then the latest decision about the person; then having collected a trap sample. The decision
-- comes before having trapped because a person let in enters a trap sample soon after, and a removal has to work then
-- too. Staff are left out because the app, not the store, says whether a request is made as staff.
-- Outer joins and not EXISTS: DuckDB 2.0.1 closed the store with an internal error on a view that used EXISTS twice.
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
