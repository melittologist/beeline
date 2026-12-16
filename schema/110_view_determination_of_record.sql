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
CREATE VIEW determination_of_record AS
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
