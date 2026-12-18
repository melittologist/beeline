-- needs: legacy_specimen_number
--
-- Migration for ingest/promote-legacy.sql (beeline-pmze.3): the view that reaches each old Beeline label's specimen.
-- Separate from 0156 because a store without legacy_specimen_number records a migration with a `needs` line without
-- running it, and the tables of 0156 must exist whatever the store holds.

CREATE OR REPLACE VIEW old_label_specimen AS
SELECT c.sheet_sha256, c.page, c.cell, c.legacy_id, c.matched_by, c.matched_value,
       l.number_text AS printed_number,
       t.specimen_id,
       t.second_print,
       sp.field_number AS current_number,
       (l.number_text IS DISTINCT FROM sp.field_number) AS number_differs
FROM old_label_link_current c
JOIN old_printed_label l
  ON l.sheet_sha256 = c.sheet_sha256 AND l.page = c.page AND l.cell = c.cell
JOIN (
  SELECT n._id, s.entity_id AS specimen_id, false AS second_print
  FROM legacy_specimen_number n
  JOIN specimen s ON s.sample_id = n.sample_id AND s.specimen_number = n.specimen_number
  UNION ALL
  SELECT d._id, d.specimen_id, true AS second_print
  FROM legacy_duplicate_record d
) t ON t._id = c.legacy_id
JOIN specimen sp ON sp.entity_id = t.specimen_id
WHERE c.legacy_id IS NOT NULL;
COMMENT ON VIEW old_label_specimen IS 'Each old Beeline label whose current link names an old record, with the specimen that record became (beeline-pmze.3): the number printed, the specimen''s current field number, and whether they differ (old Beeline printed some numbers that it later gave to other bees, so a differing number is a label printed under an earlier number, not an error). second_print marks a record promotion set aside as a second print of the specimen. A label with no link, or a person''s answer that it belongs to no record, is not here; the labels of an unlinked sheet kind are shown to staff only.';
