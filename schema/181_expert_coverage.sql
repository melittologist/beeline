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
