-- Where each specimen is now, counted once (beeline-mkvh; Peter, 2026-12-06:
-- "stages should be a state machine, so every specimen is counted once").
-- The facts behind it were separate (labels waiting, held back, on paper,
-- determined, never released), and every page read them its own way.
--
-- THE STAGES. Three are counted per specimen, among specimens whose label is
-- on paper (specimen_on_paper, schema/101), furthest first:
--   expert     the specimen has any determination that counts as an expert's
--              (determination_judged.counts_as_expert, schema/109: its determiner
--              is marked as competent in the name it gives, or the source said
--              expert where the determiner is unknown), whatever a volunteer
--              said, and a collector's own or a nomenclatural adjustment
--              included (Peter, 2026-12-06 and 2026-12-15, beeline-jwjf);
--   volunteer  any other determination;
--   printed    no determination at all.
-- Four are counted per sample, as places with no label on paper, because a
-- specimen becomes a record only when a print run freezes it (schema/035):
--   ready           every specimen in a run that has not printed (those print
--                   whatever a flag says, a season settling or a count
--                   lowered since included; a reprint of a specimen already on
--                   paper is not one), plus the waiting places no run holds
--                   yet where the sample can print: it has a count, no
--                   blocking flag and is not awaiting its place. The second
--                   part is what pending_print_sample counts (schema/150),
--                   stated again here because reading that view as well made
--                   this one cost twice as much; the real-corpus test holds
--                   the two equal;
--   awaiting_place  the waiting places no run holds yet of a released settled
--                   sample the nightly's county stamp has not placed
--                   (sample_awaiting_place, schema/150). It comes before
--                   held_back: a sample both awaiting its place and blocked
--                   shows them here;
--   held_back       the waiting places no run holds yet that will not print as
--                   things stand: a blocking flag holds the sample
--                   (blocking_sample, schema/140: a waived flag does not), or
--                   its count is 0 and an open request's places wait;
--   never_printed   a settled sample staff have not released (or whose release
--                   they withdrew): its declared places with no specimen on
--                   paper and none in a run that has not printed. Counted as
--                   sample_labels_waiting counts places (schema/155), so an
--                   open request's places are its own (waiting counts them,
--                   not this) and a specimen numbered above the count is not
--                   one of the declared places.
-- Not stages: a specimen in Ecdysis is a separate fact, and a missing
-- specimen is counted at its stage as if it were not missing (Peter,
-- 2026-12-06, to be thought about later).
--
-- READ IT AS WHERE A SPECIMEN IS NOW, not as progress. The order among the
-- printed stages is a precedence, so the furthest wins. Places move: a release
-- turns never_printed into ready, a flag moves places between ready and
-- held_back, a release's place stamp moves awaiting_place to ready, and on 1
-- March a season's unprinted places become never_printed.
--
-- THE SUM. The seven counts add up to sample_specimen_total (schema/117), plus
-- the outstanding places of an open request for additional specimens (one in
-- a run not yet printed already has its specimens; less the places a count
-- raised over the request's counts twice), plus individuated
-- specimens numbered above the count that no request made
-- (qc_rule_count_below_printed names those). Ready, awaiting_place and
-- held_back add up to the waiting count of sample_labels_waiting, except that
-- ready also holds the specimens of a run not yet printed that waiting does
-- not count: a specimen numbered above a count lowered since the run was
-- prepared, or a settled season's. Nothing else should make them differ; it
-- was checked against every sample of production's backup of 2026-12-06.
--
-- THE SHAPE. A page reads the view for its own 50 samples, so each part is
-- gathered per sample and stacked with UNION ALL, then summed by sample:
-- DuckDB carries a filter on sample_id into each branch of a stack, and does
-- not carry it through a LEFT JOIN to a view that groups the whole store.
-- It is two views, sample_specimen_stage_part and, over it, sample_specimen_stage, which adds the one part that reads
-- blocking_sample: that view is dear however few samples are asked for (beeline-vwbd), and a listing page, which
-- already reads its samples' flags, reads the part and applies the flag rule itself (beeline-8jj2.4).
CREATE VIEW specimen_stage AS
SELECT o.specimen_id,
       o.sample_id,
       CASE WHEN EXISTS (SELECT 1 FROM determination_judged d WHERE d.specimen_id = o.specimen_id AND d.counts_as_expert) THEN 'expert'
            WHEN EXISTS (SELECT 1 FROM determination d WHERE d.specimen_id = o.specimen_id) THEN 'volunteer'
            ELSE 'printed'
       END AS stage
FROM specimen_on_paper o;
COMMENT ON VIEW specimen_stage IS 'One row per specimen whose label is on paper (specimen_on_paper), with the furthest stage it is at now: expert (any determination that counts as an expert''s, determination_judged.counts_as_expert, a collector''s own and a nomenclatural adjustment included), else volunteer (any other determination), else printed (none). A precedence among three stages, not progress: say where the specimen is now. A specimen not on paper has no row; its place is in sample_specimen_stage (beeline-mkvh).';

CREATE VIEW sample_specimen_stage_part AS
WITH request AS (
  -- sample_labels_waiting's request: at most one open or printing request per sample.
  SELECT sample_id, min(count_seen) AS req_from, max(through_place) AS req_through
  FROM additional_specimen_request_state
  WHERE state IN ('open', 'printing')
  GROUP BY sample_id
),
facts AS (
  SELECT sample_id,
         CAST(sum(expert) AS INTEGER) AS expert,
         CAST(sum(volunteer) AS INTEGER) AS volunteer,
         CAST(sum(printed) AS INTEGER) AS printed,
         CAST(sum(waiting) AS INTEGER) AS waiting,
         CAST(sum(run_all) AS INTEGER) AS run_all,
         CAST(sum(run_in_waiting) AS INTEGER) AS run_in_waiting,
         CAST(sum(run_declared) AS INTEGER) AS run_declared,
         CAST(sum(paper_declared) AS INTEGER) AS paper_declared
  FROM (
    -- Every sample has a row.
    SELECT entity_id AS sample_id, 0 AS expert, 0 AS volunteer, 0 AS printed, 0 AS waiting,
           0 AS run_all, 0 AS run_in_waiting, 0 AS run_declared, 0 AS paper_declared
    FROM sample
    UNION ALL
    SELECT sample_id,
           count(*) FILTER (WHERE stage = 'expert'), count(*) FILTER (WHERE stage = 'volunteer'), count(*) FILTER (WHERE stage = 'printed'),
           0, 0, 0, 0, 0
    FROM specimen_stage
    GROUP BY sample_id
    UNION ALL
    SELECT sample_id, 0, 0, 0, waiting, 0, 0, 0, 0
    FROM sample_labels_waiting
    UNION ALL
    -- Specimens in a live run that has not printed and have no label on paper (a reprint of one that does is not
    -- waiting): all of them, those among the places waiting counts, and those among the declared places.
    SELECT sp.sample_id, 0, 0, 0, 0,
           count(*),
           count(*) FILTER (WHERE (sp.specimen_number <= CASE WHEN u.sample_id IS NULL THEN s.specimen_count ELSE 0 END
                                   AND NOT (sp.specimen_number > coalesce(rq.req_from, 0) AND sp.specimen_number <= coalesce(rq.req_through, 0)))
                                  OR (sp.specimen_number > coalesce(rq.req_from, 0) AND sp.specimen_number <= coalesce(rq.req_through, 0))),
           count(*) FILTER (WHERE sp.specimen_number <= s.specimen_count
                              AND NOT (sp.specimen_number > coalesce(rq.req_from, 0) AND sp.specimen_number <= coalesce(rq.req_through, 0))),
           0
    FROM (
      SELECT DISTINCT pl.specimen_id
      FROM printed_label pl
      JOIN print_run r ON r.entity_id = pl.print_run_id AND r.printed_at IS NULL AND r.canceled_at IS NULL
      WHERE NOT EXISTS (SELECT 1 FROM specimen_on_paper o WHERE o.specimen_id = pl.specimen_id)
    ) x
    JOIN specimen sp ON sp.entity_id = x.specimen_id
    JOIN sample s ON s.entity_id = sp.sample_id
    LEFT JOIN settled_unreleased_sample u ON u.sample_id = s.entity_id
    LEFT JOIN request rq ON rq.sample_id = s.entity_id
    GROUP BY sp.sample_id
    UNION ALL
    -- Specimens on paper among the declared places (for never_printed).
    SELECT o.sample_id, 0, 0, 0, 0, 0, 0, 0, count(*)
    FROM specimen_on_paper o
    JOIN sample s ON s.entity_id = o.sample_id
    LEFT JOIN request rq ON rq.sample_id = o.sample_id
    WHERE o.specimen_number <= s.specimen_count
      AND NOT (o.specimen_number > coalesce(rq.req_from, 0) AND o.specimen_number <= coalesce(rq.req_through, 0))
    GROUP BY o.sample_id
  ) parts
  GROUP BY sample_id
)
SELECT f.sample_id,
       f.expert,
       f.volunteer,
       f.printed,
       -- Every specimen in a run that has not printed: ready whatever a flag says.
       f.run_all AS run_ready,
       -- The waiting places no run holds yet, of a sample not awaiting its place: they print (ready) where the sample
       -- can print, and otherwise are held back. Which it is depends on blocking_sample alone, and on a sample with
       -- a count above 0 (count_positive), so that is all the second view adds.
       CAST(CASE WHEN ap.sample_id IS NULL THEN f.waiting - f.run_in_waiting ELSE 0 END AS INTEGER) AS unrun,
       CAST(CASE WHEN ap.sample_id IS NOT NULL THEN f.waiting - f.run_in_waiting ELSE 0 END AS INTEGER) AS awaiting_place,
       CAST(CASE WHEN u.sample_id IS NOT NULL
                 THEN s.specimen_count
                        - greatest(least(s.specimen_count, coalesce(rq.req_through, 0)) - least(s.specimen_count, coalesce(rq.req_from, 0)), 0)
                        - f.paper_declared - f.run_declared
                 ELSE 0 END AS INTEGER) AS never_printed,
       s.specimen_count > 0 AS count_positive
FROM facts f
JOIN sample s ON s.entity_id = f.sample_id
LEFT JOIN settled_unreleased_sample u ON u.sample_id = f.sample_id
LEFT JOIN request rq ON rq.sample_id = f.sample_id
LEFT JOIN sample_awaiting_place ap ON ap.sample_id = f.sample_id;
COMMENT ON VIEW sample_specimen_stage_part IS 'Everything sample_specimen_stage says except which waiting places a blocking flag holds back (beeline-8jj2.4): one row per sample with expert, volunteer, printed, awaiting_place and never_printed as that view counts them, run_ready (every specimen in a run not yet printed), unrun (the waiting places no run holds yet, of a sample not awaiting its place) and count_positive (the sample''s count is above 0). A sample that can print has ready = run_ready + unrun and held_back = 0; one a blocking flag holds, or whose count is 0, has ready = run_ready and held_back = unrun. The view exists because blocking_sample costs about 300 ms however few samples are asked for (beeline-vwbd), and a listing page already reads each of its samples'' flags: it reads this view for its samples and applies the rule itself, and test/specimen-stage.test.ts holds the page''s read equal to sample_specimen_stage.';

CREATE VIEW sample_specimen_stage AS
SELECT p.sample_id,
       p.expert,
       p.volunteer,
       p.printed,
       CAST(p.run_ready + CASE WHEN p.count_positive AND b.sample_id IS NULL THEN p.unrun ELSE 0 END AS INTEGER) AS ready,
       p.awaiting_place,
       CAST(CASE WHEN p.count_positive AND b.sample_id IS NULL THEN 0 ELSE p.unrun END AS INTEGER) AS held_back,
       p.never_printed
FROM sample_specimen_stage_part p
LEFT JOIN blocking_sample b ON b.sample_id = p.sample_id;
COMMENT ON VIEW sample_specimen_stage IS 'One row per sample: how many of its specimens are at each stage, each counted once, zeros where none (beeline-mkvh). expert, volunteer and printed count specimens with a label on paper (specimen_stage). ready, awaiting_place, held_back and never_printed count places with no label on paper. ready is every specimen in a run not yet printed, whatever a flag, the season or a lowered count says since, plus the waiting places no run holds yet where the sample can print; awaiting_place is those places of a released settled sample the nightly has not placed (it wins over held_back); held_back is those places where a blocking flag holds the sample (a waived flag does not) or its count is 0; never_printed is a settled sample staff have not released, or whose release they withdrew: its declared places with no label on paper and none in a run not yet printed. They say where each specimen is now, not where it goes next: a release, a flag or the season settling moves places between them. Their sum is sample_specimen_total plus the places of an open request for additional specimens (less any a raised count already counts), plus individuated specimens numbered above the count that no request made.';
