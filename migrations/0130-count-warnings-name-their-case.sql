-- Migration for schema/120_views_qc_rules.sql (beeline-n4tb): the details of
-- two warnings say which case applies to the sample. count_mismatch names why
-- the sample keeps its own count (zero or non-numeric observation count,
-- another sample citing the observation, several observations claiming the
-- sample, a printed sample's observation now renumbered or redated, staff's
-- release); count_below_printed gives the observation's count where the sample
-- follows it, and the labels printed.
--
-- A staff waiver is tied to a finding's exact details text (schema/050), so a
-- changed text would orphan one. Production had none when this was written:
-- sample_qc_waiver was empty on 2026-11-26, so nothing carries over or is lost.
-- qc_finding reads these two views as they stand and needs no restating
-- (migrations/README.md).

-- The sample's evidencing observation asserts a different specimen count
-- than the sample carries, or one that is not a count at all. Warning. A
-- sample's count follows its observation, printed or not, while the
-- observation still carries a positive whole number, a sample number and a
-- date, and no other sample cites it (ingest/mint-samples.sql,
-- beeline-ni5m.1 and beeline-ni5m.18). So this fires only where the count
-- did not follow, or has not yet: one of the five cases below, or the
-- fallback. A count the observation does not carry at all is not a
-- disagreement.
--
-- The details name which case it is, one sentence each (beeline-n4tb),
-- because the collector reads the same words under an explanation that cannot
-- know the case. The cases are judged in this order, one per sample, and each
-- matches a reason in the count-follow statement of ingest/mint-samples.sql
-- for the count not following:
--   a. the observation's count is zero, negative or not a number (it is then
--      no collection record, observation_sample_candidate, schema/108);
--   b. another sample cites the same observation (named by date and number,
--      the first of them if several, and whether it has the same primary
--      collector as this sample, another, or neither is known);
--   c. several observations claim the sample (as sample_several_observations
--      counts them);
--   d. a printed sample whose observation now carries another number or a
--      date outside the sample's dates;
--   e. staff released the sample (sample_print_release), so its count is theirs.
-- Fallbacks: an observation with a positive count but no sample number or no
-- date (it is then no collection record, so the count cannot follow: one
-- settled sample on production, 2026-11-26), which says what is missing; and
-- otherwise a count the next nightly will copy, which gets the two numbers and
-- no reason. A staff waiver is tied to the details' exact text (schema/050),
-- so changing the text carries a waiver over to nothing; production had none
-- when it was changed (sample_qc_waiver empty on 2026-11-26).
--
-- The mismatching samples are found first and everything else is joined to
-- that small set, so a page asking about a few samples reads little of the
-- rest (beeline-poon).
CREATE OR REPLACE VIEW qc_rule_count_mismatch AS
WITH m AS NOT MATERIALIZED (
  SELECT s.entity_id AS sample_id, s.inat_observation_id, s.sample_number, s.date_start, s.date_end,
         s.specimen_count,
         trim(f.specimen_count_raw) AS raw,
         try_cast(f.specimen_count_raw AS INTEGER) AS n,
         c.sample_number AS obs_number, c.observed_on AS obs_date,
         nullif(trim(f.sample_number_raw), '') IS NULL AS no_number,
         f.observed_on IS NULL AS no_date,
         ps.sample_id IS NOT NULL AS printed,
         r.sample_id IS NOT NULL AS released
  FROM sample s
  JOIN observation_field f ON f.inat_id = s.inat_observation_id
  LEFT JOIN observation_sample_candidate c ON c.inat_id = s.inat_observation_id
  LEFT JOIN printed_sample ps ON ps.sample_id = s.entity_id
  LEFT JOIN sample_print_release r ON r.sample_id = s.entity_id
  WHERE nullif(trim(f.specimen_count_raw), '') IS NOT NULL
    AND try_cast(f.specimen_count_raw AS INTEGER) IS DISTINCT FROM s.specimen_count
), claims AS (
  -- The observations that claim each of these samples, counted as sample_claiming_observation (schema/108)
  -- counts them but asked only of these samples. Joining sample_several_observations here instead made the
  -- planner build it over every sample (52 ms, for a view that is 8 ms without it), whatever filter the caller
  -- gave (beeline-n4tb).
  SELECT sample_id, CAST(count(*) AS INTEGER) AS observations
  FROM (
    SELECT m.sample_id, c2.inat_id
    FROM m
    JOIN sample_primary_collector pc ON pc.sample_id = m.sample_id
    JOIN inat_account a ON a.person_id = pc.person_id
    JOIN observation_sample_candidate c2 ON c2.user_id = a.inat_user_id
                                        AND c2.sample_number = m.sample_number
                                        AND c2.observed_on BETWEEN m.date_start AND m.date_end
    WHERE NOT EXISTS (SELECT 1 FROM sample o WHERE o.inat_observation_id = c2.inat_id AND o.entity_id <> m.sample_id)
    UNION
    SELECT m.sample_id, lo.inat_observation_id
    FROM m JOIN sample_legacy_observation lo ON lo.sample_id = m.sample_id
  ) claim
  GROUP BY sample_id HAVING count(*) > 1
), cited AS (
  -- The other samples citing the observation: the first by date and number,
  -- and how many.
  SELECT m.sample_id, x.sample_number, x.date_start,
         pa.person_id = pb.person_id AS same_collector,
         CAST(count(*) OVER (PARTITION BY m.sample_id) AS INTEGER) AS cites,
         row_number() OVER (PARTITION BY m.sample_id ORDER BY x.date_start, x.sample_number, x.entity_id) AS rk
  FROM m
  JOIN sample x ON x.inat_observation_id = m.inat_observation_id AND x.entity_id <> m.sample_id
  -- Joined, not asked with EXISTS per pair: that took 2.9 s on a copy of production's store (2026-11-16)
  -- against 11 ms. One person per sample, or none where the collector list has no head or two
  -- (sample_primary_collector_invalid): then neither is known, and same_collector is NULL.
  LEFT JOIN (SELECT sample_id, CASE WHEN count(*) = 1 THEN min(person_id) END AS person_id
             FROM sample_primary_collector GROUP BY sample_id) pa
    ON pa.sample_id = m.sample_id
  LEFT JOIN (SELECT sample_id, CASE WHEN count(*) = 1 THEN min(person_id) END AS person_id
             FROM sample_primary_collector GROUP BY sample_id) pb
    ON pb.sample_id = x.entity_id
)
SELECT m.sample_id,
       CAST(NULL AS INTEGER) AS specimen_id,
       'count_mismatch' AS rule_name,
       CASE
         -- a
         WHEN m.n IS NULL OR m.n <= 0 THEN
           CASE WHEN m.n = 0
                THEN concat('The observation says 0 specimens, but this sample has ', m.specimen_count,
                            CASE WHEN m.printed THEN ' and its labels are printed' ELSE '' END,
                            '. If that''s not right, please put the number back on the observation.')
                ELSE concat('The observation''s count is ''', m.raw, ''', which isn''t ',
                            CASE WHEN try_cast(m.raw AS DOUBLE) IS NULL THEN 'a number' ELSE 'a count of specimens' END,
                            ', but this sample has ', m.specimen_count,
                            CASE WHEN m.printed THEN ' and its labels are printed' ELSE '' END,
                            '. Please put the number of specimens on the observation.') END
         -- b
         WHEN o.sample_id IS NOT NULL THEN
           concat('Sample ', o.sample_number, ' of ', strftime(o.date_start, '%-d %B %Y'),
                  CASE WHEN o.same_collector IS NULL THEN ''
                       WHEN o.same_collector THEN ', by the same collector,'
                       ELSE ', by another collector,' END,
                  CASE WHEN o.cites = 1 THEN ' also cites'
                       ELSE concat(' and ', o.cites - 1, CASE WHEN o.cites = 2 THEN ' other' ELSE ' others' END, ' also cite') END,
                  ' this observation, so each keeps its own count. The observation says ', m.n,
                  '; this sample has ', m.specimen_count, '.')
         -- c
         WHEN v.sample_id IS NOT NULL THEN
           concat(CASE v.observations
                    WHEN 2 THEN 'Two' WHEN 3 THEN 'Three' WHEN 4 THEN 'Four' WHEN 5 THEN 'Five' WHEN 6 THEN 'Six'
                    WHEN 7 THEN 'Seven' WHEN 8 THEN 'Eight' WHEN 9 THEN 'Nine' WHEN 10 THEN 'Ten'
                    ELSE CAST(v.observations AS TEXT) END,
                  ' observations say they are this sample, so it keeps its own count of ', m.specimen_count, '.')
         -- d
         WHEN m.printed AND m.obs_number IS NOT NULL
              AND (m.obs_number <> m.sample_number OR m.obs_date NOT BETWEEN m.date_start AND m.date_end) THEN
           concat('The observation now says ',
                  CASE WHEN m.obs_number <> m.sample_number AND m.obs_date NOT BETWEEN m.date_start AND m.date_end
                       THEN concat('sample ', m.obs_number, ' of ', strftime(m.obs_date, '%-d %B %Y'))
                       WHEN m.obs_number <> m.sample_number THEN concat('sample ', m.obs_number)
                       ELSE strftime(m.obs_date, '%-d %B %Y') END,
                  ', so this sample keeps its count of ', m.specimen_count, '.')
         -- e
         WHEN m.released THEN
           concat('Staff released this sample for printing, so it keeps its count of ', m.specimen_count, '.')
         -- fallback: no number or date on the observation
         WHEN m.obs_number IS NULL THEN
           concat('The observation no longer has a ',
                  CASE WHEN m.no_number AND m.no_date THEN 'sample number or date'
                       WHEN m.no_number THEN 'sample number' ELSE 'date' END,
                  ', so this sample keeps its count of ', m.specimen_count, '.')
         ELSE concat('The observation says ', m.n, CASE WHEN m.n = 1 THEN ' specimen' ELSE ' specimens' END,
                     ', but this sample has ', m.specimen_count, '.')
       END AS details
FROM m
LEFT JOIN cited o ON o.sample_id = m.sample_id AND o.rk = 1
LEFT JOIN claims v ON v.sample_id = m.sample_id;
COMMENT ON VIEW qc_rule_count_mismatch IS 'The observation''s specimen count is not the sample''s. The sample follows the observation (ingest/mint-samples.sql) except where it cannot, so this names which case: the count is zero, negative or not a number; another sample cites the observation; several observations claim the sample; a printed sample''s observation now says another number or date; or staff released the sample. Warning (beeline-n4tb).';

-- Post-print trouble: count fell below the number of specimens already frozen
-- — individuated ones (schema/117), so a canceled run's leftovers do not
-- raise it; a prepared run's do, which is the proofer's signal. The details
-- say how many of them are on paper (specimen_on_paper) and how many are in a
-- print run that has not printed, since the second are not "printed" and the
-- remedy differs (cancel the run and prepare it again), and where the count is
-- from (beeline-n4tb): the observation's, when the sample's count is the one
-- the observation gives (which it is wherever the sample follows its
-- observation, ingest/mint-samples.sql); otherwise the sample's own, which is
-- what a sample with no observation has (a trap sample whose count staff set,
-- one lowered under a prepared run) and what a sample that keeps a count of
-- its own has. The observation's count is read through observation_field, on
-- the few samples whose labels outnumber the count.
CREATE OR REPLACE VIEW qc_rule_count_below_printed AS
SELECT s.entity_id AS sample_id,
       CAST(NULL AS INTEGER) AS specimen_id,
       'count_below_printed' AS rule_name,
       concat(CASE WHEN try_cast(f.specimen_count_raw AS INTEGER) = s.specimen_count
                   THEN concat('observation: ', s.specimen_count, CASE WHEN s.specimen_count = 1 THEN ' specimen' ELSE ' specimens' END)
                   ELSE concat('count: ', s.specimen_count) END,
              CASE WHEN printed.on_paper > 0 THEN concat(' · labels printed: ', printed.on_paper) ELSE '' END,
              CASE WHEN printed.n > printed.on_paper
                   THEN concat(' · labels in a print run not yet printed: ', printed.n - printed.on_paper) ELSE '' END) AS details
FROM sample s
JOIN (
  SELECT i.sample_id, count(*) AS n, count(p.specimen_id) AS on_paper
  FROM individuated_specimen i
  LEFT JOIN specimen_on_paper p ON p.specimen_id = i.specimen_id
  GROUP BY i.sample_id
) printed ON printed.sample_id = s.entity_id
LEFT JOIN observation_field f ON f.inat_id = s.inat_observation_id
WHERE printed.n > s.specimen_count;
COMMENT ON VIEW qc_rule_count_below_printed IS 'The sample''s count is lower than the specimens whose labels were individuated for it. Details: the count, from the observation where the sample follows it, then how many labels are printed and how many are in a print run that has not printed. Warning (beeline-n4tb).';
