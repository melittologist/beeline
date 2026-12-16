-- What the print-run tables (schema/035) mean, as views. After 150 because
-- print_scope_sample reads pending_print_sample.

-- A run's state, read off its timestamps. The CHECKs on print_run order
-- them; this is the one place the ordering is turned into a word.
CREATE VIEW print_run_state AS
SELECT r.entity_id AS print_run_id,
       CASE WHEN r.canceled_at IS NOT NULL THEN 'canceled'
            WHEN r.mailed_at   IS NOT NULL THEN 'mailed'
            WHEN r.printed_at  IS NOT NULL THEN 'printed'
            WHEN r.approved_at IS NOT NULL THEN 'approved'
            ELSE 'prepared' END AS state,
       -- CAST because count() is 64-bit, as pending_print_sample does.
       CAST(coalesce(l.label_count, 0)     AS INTEGER) AS label_count,
       CAST(coalesce(l.sheet_count, 0)     AS INTEGER) AS sheet_count,
       CAST(coalesce(l.sample_count, 0)    AS INTEGER) AS sample_count,
       CAST(coalesce(l.collector_count, 0) AS INTEGER) AS collector_count,
       CAST(coalesce(l.reprint_count, 0)   AS INTEGER) AS reprint_count
FROM print_run r
LEFT JOIN (
  SELECT pl.print_run_id,
         count(*)                      AS label_count,
         max(pl.sheet)                 AS sheet_count,
         count(DISTINCT sp.sample_id)  AS sample_count,
         count(DISTINCT pc.person_id)  AS collector_count,
         count(rp.specimen_id)         AS reprint_count
  FROM printed_label pl
  JOIN specimen sp ON sp.entity_id = pl.specimen_id
  JOIN sample_primary_collector pc ON pc.sample_id = sp.sample_id
  LEFT JOIN printed_label_reprint rp ON rp.print_run_id = pl.print_run_id AND rp.specimen_id = pl.specimen_id
  GROUP BY pl.print_run_id
) l ON l.print_run_id = r.entity_id;
COMMENT ON VIEW print_run_state IS 'Per print run: its state (prepared, approved, printed, mailed, canceled) derived from which timestamps are set, and how many labels, sheets, samples and collectors it holds, and how many of the labels are reprints. A canceled run keeps its counts: its labels stay as the record of what was prepared and never printed.';


-- A label that goes to someone other than the sample's collector (the design
-- is in docs/architecture/printing.md, Reprints): a reprint whose request
-- named a person to send it to, when that person is not the sample's
-- primary collector. Someone who sends a reprint of their own sample to
-- themselves is its collector and gets no row. The one definition, read by
-- the sheet layout, the address file, the front page and the pages that
-- name a label's recipient; a label with no row goes to the collector,
-- which is every first print and every label printed before requests named
-- a recipient. A person who is any one of the sample's primary collectors
-- counts as the collector; the join below is an anti-join on the person (not
-- NOT EXISTS, which DuckDB fails to plan inside this view), so a sample with
-- two primary collectors still gives a label at most one row.
CREATE VIEW printed_label_recipient AS
SELECT pl.print_run_id, pl.specimen_id, q.entity_id AS reprint_request_id, q.send_to_person_id AS recipient_person_id
FROM printed_label pl
JOIN reprint_request q ON q.entity_id = pl.reprint_request_id
JOIN specimen sp ON sp.entity_id = pl.specimen_id
LEFT JOIN sample_primary_collector pc ON pc.sample_id = sp.sample_id AND pc.person_id = q.send_to_person_id
WHERE q.send_to_person_id IS NOT NULL
  AND pc.person_id IS NULL;
COMMENT ON VIEW printed_label_recipient IS 'The labels that go to someone other than their sample''s collector: those that answered a reprint request naming a person (send_to_person_id) who is not the sample''s primary collector. recipient_person_id is that person. Every other label, including every first print, goes to the collector and has no row.';

-- Whether every label of a run for one person goes to that person (beeline-h35m):
-- a label's recipient is the person its request names, else its sample's
-- primary collector. The one statement of the rule: markPrinted reads it to
-- decide whether printing also finishes the run, and the run page reads it to
-- leave out the addresses download. A run with no print_run_person row, or
-- with any label for someone else, has no row here.
CREATE VIEW print_run_all_to_person AS
SELECT rp.print_run_id, rp.person_id
FROM print_run_person rp
JOIN printed_label pl ON pl.print_run_id = rp.print_run_id
JOIN specimen sp ON sp.entity_id = pl.specimen_id
LEFT JOIN reprint_request q ON q.entity_id = pl.reprint_request_id
GROUP BY rp.print_run_id, rp.person_id
HAVING count(*) FILTER (WHERE NOT coalesce(
         q.send_to_person_id = rp.person_id
         OR (q.send_to_person_id IS NULL AND EXISTS (
               SELECT 1 FROM sample_primary_collector pc WHERE pc.sample_id = sp.sample_id AND pc.person_id = rp.person_id)),
         false)) = 0;
COMMENT ON VIEW print_run_all_to_person IS 'The runs for one person (print_run_person) every label of which goes to that person: the person its request names, or else its sample''s primary collector. Nothing is posted for such a run, so marking it printed also marks it mailed, and it has no addresses to download. A run with any label for someone else is not here.';

-- A run its printer kept: a run for one person that the same person marked
-- printed and mailed at the same moment, which is what markPrinted writes when
-- every label goes to that person and that person is the one printing. Read from the stored times, so a later change
-- of a recipient cannot reopen a run that finished. person_id is selected
-- so that a LEFT JOIN to this view can test it for NULL (the joined key
-- cannot be tested: DuckDB replaces it with the other side's).
CREATE VIEW print_run_kept_by_printer AS
SELECT r.entity_id AS print_run_id, rp.person_id
FROM print_run r
JOIN print_run_person rp ON rp.print_run_id = r.entity_id
WHERE r.mailed_at IS NOT NULL AND r.mailed_at = r.printed_at AND r.printed_by = rp.person_id;
COMMENT ON VIEW print_run_kept_by_printer IS 'The runs for one person that finished at printing, because every label went to the person who printed it, and that person marked it printed (printed_by is the run''s person): mailed_at equals printed_at. The run page says the printer kept it, and the specimen page and the API say so beside the mailed time.';

-- Labels on their way: per sample, how many are in a live print run that has
-- not been mailed — still being printed (the run is prepared or approved),
-- or on paper and not yet in the post. This exists because the freeze takes
-- a sample out of pending_print_sample the moment it happens, and the
-- collector's front page listed only what was pending: a sample vanished
-- from it when its run was prepared, days before an envelope went anywhere,
-- which read as the labels having been dealt with (Peter, demonstrating the
-- first run, 2026-09-18). Waiting on labels ends when they are mailed, not
-- when somebody presses Prepare. A canceled run counts for nothing here; its
-- samples are pending again.
CREATE VIEW sample_label_in_progress AS
SELECT sp.sample_id,
       CAST(count(*) FILTER (WHERE r.printed_at IS NULL)     AS INTEGER) AS printing_count,
       CAST(count(*) FILTER (WHERE r.printed_at IS NOT NULL) AS INTEGER) AS printed_count,
       max(r.printed_at) AS printed_at,
       CAST(count(*) FILTER (WHERE r.printed_at IS NULL     AND lr.specimen_id IS NULL) AS INTEGER) AS collector_printing_count,
       CAST(count(*) FILTER (WHERE r.printed_at IS NOT NULL AND lr.specimen_id IS NULL) AS INTEGER) AS collector_printed_count,
       max(r.printed_at) FILTER (WHERE lr.specimen_id IS NULL) AS collector_printed_at
FROM printed_label pl
JOIN print_run r ON r.entity_id = pl.print_run_id
JOIN specimen sp ON sp.entity_id = pl.specimen_id
LEFT JOIN printed_label_recipient lr ON lr.print_run_id = pl.print_run_id AND lr.specimen_id = pl.specimen_id
WHERE r.canceled_at IS NULL AND r.mailed_at IS NULL
GROUP BY sp.sample_id;
COMMENT ON VIEW sample_label_in_progress IS 'Per sample with labels in a live, unmailed print run: how many are still being printed and how many are printed but not yet mailed, whoever they go to. The guards that refuse or skip a write to a sample while its labels are about to print read this. The collector_ columns count only the labels going to the sample''s collector (a label going to someone else is in printed_label_recipient), and are what the collector''s front page reads, since an envelope to the collector is coming only for those.';

-- A specimen's labels, with the state of the run each came from: what the
-- specimen page shows and what the proofing lookup reads beside a number
-- (reference-implementation.md, requirement 6). An imported specimen has no
-- rows here, which the page spells out rather than leaving blank.
CREATE VIEW specimen_label AS
SELECT pl.specimen_id, pl.print_run_id, pl.sheet, pl.cell, pl.number_text,
       s.state, r.prepared_at, r.approved_at, r.printed_at, r.mailed_at, r.canceled_at,
       (rp.specimen_id IS NOT NULL) AS reprint,
       (kp.person_id IS NOT NULL) AS kept_by_printer
FROM printed_label pl
JOIN print_run r ON r.entity_id = pl.print_run_id
JOIN print_run_state s ON s.print_run_id = r.entity_id
LEFT JOIN printed_label_reprint rp ON rp.print_run_id = pl.print_run_id AND rp.specimen_id = pl.specimen_id
LEFT JOIN print_run_kept_by_printer kp ON kp.print_run_id = pl.print_run_id;
COMMENT ON VIEW specimen_label IS 'One row per label a specimen has had: which run, where on which sheet, how far that run got, and whether it was a reprint (printed_label_reprint). kept_by_printer says the run finished at printing because its printer kept every label (print_run_kept_by_printer): its mailed_at is then the printing time and nothing was posted. None is an imported specimen that has never been reprinted.';

-- Reprint requests not yet answered (gh-218, schema/035): not withdrawn, and
-- no uncanceled run prepared at or after the request holds a label for the
-- specimen. A request is answered the moment a run freezes it, as a sample
-- stops being pending at the freeze, and a cancel brings it back here by
-- itself. This is everything asked for, blocked or not; what a run can take
-- is printable_reprint.
CREATE VIEW pending_reprint AS
SELECT q.entity_id AS reprint_request_id, q.specimen_id, sp.sample_id,
       q.requested_by, q.requested_at, q.reason, q.note, q.send_to_person_id
FROM reprint_request q
JOIN specimen sp ON sp.entity_id = q.specimen_id
WHERE q.withdrawn_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM printed_label pl
    JOIN print_run r ON r.entity_id = pl.print_run_id
    WHERE pl.specimen_id = q.specimen_id
      AND r.canceled_at IS NULL
      AND r.prepared_at >= q.requested_at);
COMMENT ON VIEW pending_reprint IS 'Reprint requests waiting for a run: neither withdrawn nor taken by an uncanceled print run prepared since. Includes those a flag is holding back; printable_reprint is what a run takes. send_to_person_id says who the reprint goes to (reprint_request.send_to_person_id), NULL for the collector.';

-- What a run can take of them. A reprint is a person asking for one label,
-- so it is not held to printability: an imported sample can carry flags that
-- were never anybody's to fix, and the reprint of a label already on a pin
-- should not wait on them. It waits only on the flags no waiver can set
-- aside (qc_rule_unwaivable, schema/050), because those are the ones that
-- would print something false or a label with a gap: a
-- staff hold, a field the label cannot be printed without, an obscured point
-- with no true one behind it. Nothing from a settled season is excluded, unlike
-- pending_print_sample, which leaves out a settled sample staff have not
-- released: a person asked for this label. And a reprint needs a
-- number to print: a request is refused for a specimen without one, so this
-- only matters if its number is taken away after it was asked for.
CREATE VIEW printable_reprint AS
SELECT p.*
FROM pending_reprint p
JOIN specimen sp ON sp.entity_id = p.specimen_id
WHERE sp.field_number IS NOT NULL
  AND NOT EXISTS (
  SELECT 1 FROM sample_qc_finding f
  JOIN qc_rule_unwaivable u ON u.name = f.rule_name
  WHERE f.sample_id = p.sample_id);
COMMENT ON VIEW printable_reprint IS 'The pending reprints a print run can take: those of a specimen with a field number whose sample has no finding from qc_rule_unwaivable (a staff hold, a missing required field, an obscured point without a true one). The rest wait in pending_reprint.';

-- Whose print queue each reprint request is in (beeline-h35m): the latest
-- event for the request, by entity_id, as sample_print_release is for a
-- sample, and only when it names a person. A request with no event, or whose
-- latest event puts it back (person_id NULL), has no row: it is in the
-- program's run. The one definition every scope reads, so the program's run,
-- an atlas's and a person's cannot take the same reprint.
CREATE VIEW reprint_queue_person AS
SELECT reprint_request_id, person_id, decided_by, decided_at, note
FROM (
  SELECT e.reprint_request_id, e.person_id, e.decided_by, e.decided_at, e.note,
         row_number() OVER (PARTITION BY e.reprint_request_id ORDER BY e.entity_id DESC) AS recency
  FROM print_queue_event e
  WHERE e.reprint_request_id IS NOT NULL
) latest
WHERE recency = 1 AND person_id IS NOT NULL;
COMMENT ON VIEW reprint_queue_person IS 'The reprint requests whose latest print_queue_event puts them in a person''s print queue, with that person (person_id) and who decided it. A request with no event, or whose latest event puts it back in the program''s run, is not here. Includes requests since withdrawn or answered: print_queue says which, and pending_reprint_queue is the waiting ones.';

-- Each pending reprint with the person whose queue it is in, if any.
CREATE VIEW pending_reprint_queue AS
SELECT p.reprint_request_id, p.specimen_id, p.sample_id, q.person_id AS queue_person_id
FROM pending_reprint p
JOIN reprint_queue_person q ON q.reprint_request_id = p.reprint_request_id;
COMMENT ON VIEW pending_reprint_queue IS 'The pending reprints that are in a person''s print queue, with that person as queue_person_id. A pending reprint not here is in the program''s run (or an atlas''s). Includes those a flag is holding back, as pending_reprint does.';

-- The reprints an unscoped run takes, by the same rule as print_scope_sample,
-- except those in a person's print queue: the program's run never takes one.
CREATE VIEW print_scope_reprint AS
SELECT p.*
FROM printable_reprint p
LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
LEFT JOIN reprint_queue_person qp ON qp.reprint_request_id = p.reprint_request_id
WHERE ap.atlas_id IS NULL
  AND qp.person_id IS NULL;
COMMENT ON VIEW print_scope_reprint IS 'The printable reprints an unscoped print run takes: those of samples filed under an atlas that does not print its own labels, or under none, and not in a person''s print queue (reprint_queue_person). A run scoped to one atlas reads printable_reprint joined to sample_atlas instead, and leaves out the queued ones too.';

-- The current number a minted specimen carries, derived exactly as
-- determination_of_record derives the determination (schema/110): the latest
-- registry row, ordered by minted_at then entity_id, since after a duplicate
-- repair the replacement number is not reliably the larger (ADR 0008 §6).
CREATE VIEW specimen_minted_field_number AS
SELECT specimen_id, field_number, print_run_id, minted_at
FROM (
  SELECT m.*,
         row_number() OVER (
           PARTITION BY specimen_id
           ORDER BY minted_at DESC, entity_id DESC
         ) AS rn
  FROM minted_field_number m
  WHERE specimen_id IS NOT NULL
) ranked
WHERE rn = 1;
COMMENT ON VIEW specimen_minted_field_number IS 'Per specimen Beeline has minted a number for: the number it currently carries, the latest registry row. Its earlier rows are its superseded numbers — dwc:otherCatalogNumbers, when the export needs them.';

-- Two checks the engine cannot hold, asserted empty by test, the shape of
-- sample_elevation_stale. The first: specimen.field_number is the column
-- every read uses, and the registry is the guarantee, so the two must agree
-- on every minted specimen. The second is ADR 0008 §7: the registry's key
-- cannot see the imported numbers, so a mint that lands on a number some
-- imported specimen already wears is only ever caught here.
CREATE VIEW specimen_field_number_stale AS
SELECT c.specimen_id, sp.field_number AS carried, c.field_number AS minted
FROM specimen_minted_field_number c
JOIN specimen sp ON sp.entity_id = c.specimen_id
WHERE sp.field_number IS DISTINCT FROM c.field_number;
COMMENT ON VIEW specimen_field_number_stale IS 'Minted specimens whose specimen.field_number is not the number the registry says is current. Expected empty; a row means a writer touched one and not the other.';

CREATE VIEW minted_field_number_collision AS
SELECT m.field_number, m.specimen_id AS minted_for, sp.entity_id AS also_on
FROM minted_field_number m
JOIN specimen sp ON sp.field_number = m.field_number
WHERE sp.entity_id IS DISTINCT FROM m.specimen_id;
COMMENT ON VIEW minted_field_number_collision IS 'Minted numbers that some other specimen also carries — an imported one, since two minted rows cannot share a number. Expected empty: the seed reads the imported ceiling as well as the registry (ADR 0008 §7).';

-- Labels in a run that has not printed, whose sample no longer has the
-- values they were made from (beeline-fq3j). A run's labels are fixed when
-- it is prepared, but its samples are not printed yet, so they still follow
-- iNaturalist and the nightly jobs, and staff can still edit them: on the
-- first production run (2026-11-04) localities were being corrected during
-- proofing, and the run page said nothing about which labels those edits had
-- left behind. printed_label keeps the values each label was rendered from
-- (src/print-run.ts, inputFor), so the comparison is with those, never with
-- the label text. One row per label and field that differs, the field named
-- in a fixed vocabulary so the run page can word it.
--
-- The collector line is not compared: a label keeps its text, not the list
-- of collectors it was made from.
--
-- The method is compared as the word the label prints (beeline-5rqm):
-- printed_label.method_text against what methodText (src/label-text.ts)
-- would say for the sample now. That word is the label_word of the sample's
-- method (beeline-ni5m.15), or the sample's kind where it has no method row.
-- Production holds no sample whose word differs from what the text said
-- before, so moving to the method listed no label. So a change of kind or
-- protocol that leaves the word alone does not list a label, whose printed
-- text would be identical.
CREATE VIEW printed_label_out_of_date AS
WITH open_label AS (
  SELECT pl.print_run_id, pl.specimen_id, sp.sample_id,
         pl.locality, pl.county, pl.state_province, pl.country,
         pl.latitude, pl.longitude, pl.elevation_m, pl.date_start, pl.date_end,
         pl.method_text
  FROM printed_label pl
  JOIN print_run r ON r.entity_id = pl.print_run_id
  JOIN specimen sp ON sp.entity_id = pl.specimen_id
  WHERE r.printed_at IS NULL AND r.canceled_at IS NULL
),
joined AS (
  SELECT l.*,
         s.locality AS now_locality, s.county AS now_county,
         s.state_province AS now_state_province, s.country AS now_country,
         loc.latitude AS now_latitude, loc.longitude AS now_longitude, loc.elevation_m AS now_elevation_m,
         s.date_start AS now_date_start, s.date_end AS now_date_end,
         coalesce(md.label_word, s.kind) AS now_method
  FROM open_label l
  JOIN sample s ON s.entity_id = l.sample_id
  LEFT JOIN sample_method sm ON sm.sample_id = s.entity_id
  LEFT JOIN method md ON md.code = sm.method_code
  LEFT JOIN sample_location loc ON loc.sample_id = l.sample_id
)
SELECT print_run_id, specimen_id, sample_id, 'locality' AS field,
       locality AS on_label, now_locality AS now
FROM joined WHERE locality IS DISTINCT FROM now_locality
UNION ALL
SELECT print_run_id, specimen_id, sample_id, 'county', county, now_county
FROM joined WHERE county IS DISTINCT FROM now_county
UNION ALL
SELECT print_run_id, specimen_id, sample_id, 'state_province', state_province, now_state_province
FROM joined WHERE state_province IS DISTINCT FROM now_state_province
UNION ALL
SELECT print_run_id, specimen_id, sample_id, 'country', country, now_country
FROM joined WHERE country IS DISTINCT FROM now_country
UNION ALL
SELECT print_run_id, specimen_id, sample_id, 'coordinates',
       concat(CAST(latitude AS TEXT), ' ', CAST(longitude AS TEXT)),
       CASE WHEN now_latitude IS NOT NULL THEN concat(CAST(now_latitude AS TEXT), ' ', CAST(now_longitude AS TEXT)) END
FROM joined WHERE latitude IS DISTINCT FROM now_latitude OR longitude IS DISTINCT FROM now_longitude
UNION ALL
SELECT print_run_id, specimen_id, sample_id, 'elevation',
       CAST(elevation_m AS TEXT), CAST(now_elevation_m AS TEXT)
FROM joined WHERE elevation_m IS DISTINCT FROM now_elevation_m
UNION ALL
SELECT print_run_id, specimen_id, sample_id, 'dates',
       concat(CAST(date_start AS TEXT), ' – ', CAST(date_end AS TEXT)),
       concat(CAST(now_date_start AS TEXT), ' – ', CAST(now_date_end AS TEXT))
FROM joined WHERE date_start IS DISTINCT FROM now_date_start OR date_end IS DISTINCT FROM now_date_end
UNION ALL
SELECT print_run_id, specimen_id, sample_id, 'method', method_text, now_method
FROM joined WHERE method_text IS DISTINCT FROM now_method;
COMMENT ON VIEW printed_label_out_of_date IS 'Labels in a run not yet printed (and not canceled) whose sample has changed since the run was prepared: one row per label and changed field (locality, county, state_province, country, coordinates, elevation, dates, method), with the value on the label and the value now. The method is the word the label prints (the label word of the sample''s method, or its kind where it has no method), so a change of kind or method that leaves the word alone is not a change. The run page lists these so the printer can cancel and prepare again, or print and reprint (beeline-fq3j). The collector line is not compared.';

-- How many of each sample's specimens have no label on paper yet
-- (beeline-3v33), for the listings: "waiting on labels" as a filter, and the
-- count beside the sample's specimens. Unlike pending_print_sample it does not
-- ask whether the sample can print, so a sample held back by a flag is here,
-- which is the question staff ask of it: what still needs labels, and (with
-- the Flags filter) what is stopping it. A specimen in a run that has not
-- printed is still waiting. A settled sample is left out unless staff have
-- released it, as it is from printing (schema/102, sample_print_release): what
-- never prints is not waiting.
-- Specimens numbered above the count do not count against it, as in
-- pending_print_sample (qc_rule_count_below_printed names them), except up
-- to the place of a request for additional specimens that is open or in a
-- run that has not printed (beeline-3vs.10): those labels are waiting too,
-- in any season.
CREATE VIEW sample_labels_waiting AS
WITH request AS (
  -- At most one open or printing request per sample (src/additional-specimens.ts).
  SELECT sample_id, min(count_seen) AS req_from, max(through_place) AS req_through
  FROM additional_specimen_request_state
  WHERE state IN ('open', 'printing')
  GROUP BY sample_id
),
base AS (
  SELECT s.entity_id AS sample_id,
         CASE WHEN st.sample_id IS NULL THEN s.specimen_count ELSE 0 END AS declared_through,
         coalesce(rq.req_from, 0) AS req_from,
         coalesce(rq.req_through, 0) AS req_through
  FROM sample s
  LEFT JOIN settled_unreleased_sample st ON st.sample_id = s.entity_id
  LEFT JOIN request rq ON rq.sample_id = s.entity_id
  WHERE st.sample_id IS NULL OR rq.sample_id IS NOT NULL
),
paper AS (
  SELECT o.sample_id,
         count(*) FILTER (WHERE o.specimen_number <= b.declared_through
                            AND NOT (o.specimen_number > b.req_from AND o.specimen_number <= b.req_through)) AS declared,
         count(*) FILTER (WHERE o.specimen_number > b.req_from AND o.specimen_number <= b.req_through) AS additional
  FROM specimen_on_paper o
  JOIN base b ON b.sample_id = o.sample_id
  GROUP BY o.sample_id
),
counted AS (
  SELECT b.sample_id,
         b.declared_through
           - greatest(least(b.declared_through, b.req_through) - least(b.declared_through, b.req_from), 0)
           - coalesce(p.declared, 0)
           + b.req_through - b.req_from - coalesce(p.additional, 0) AS waiting
  FROM base b
  LEFT JOIN paper p ON p.sample_id = b.sample_id
)
SELECT sample_id, CAST(waiting AS INTEGER) AS waiting
FROM counted
WHERE waiting > 0;
COMMENT ON VIEW sample_labels_waiting IS 'Samples with specimens whose labels are not on paper yet, and how many: the declared ones in an active season or a settled one staff have released for printing, and in any season the additional specimens of a request that is open or in a run that has not printed. Printable or held back by a flag, and including specimens in a run that has not printed. The listings'' "waiting on labels" filter (beeline-3v33).';

-- Whose print queue each sample is in (beeline-h35m, part 2): the sample's
-- latest print_queue_event by entity_id, only when it names a person, only
-- while no run has answered it, and only while the sample has labels waiting
-- (sample_labels_waiting). A run answers it by making the sample's first
-- labels (or an additional-specimens request's) after the event: an
-- uncanceled run that minted a number for one of the sample's specimens, which
-- is the registry row a first print has (schema/101). Both ids come from
-- entity_id_seq, so "after" is "a higher entity_id". A canceled run answers
-- nothing, so cancelling returns the sample to the queue with nothing written,
-- as a canceled run makes a request open again in additional_specimen_request_state
-- (schema/117). A reprint in a later run does not answer it: the sample's own
-- labels are still waiting. A sample with nothing waiting (its count lowered, or
-- its season settled without a release) is out of the queue for as long as
-- nothing waits, and the regular run takes nothing for it; when labels wait
-- again it is back in the same person's queue, until a run makes its labels or
-- someone puts it back. Nothing is written when it leaves or returns.
-- The anti-join is a LEFT JOIN tested on a column it does not equate
-- (print_run_id), as DuckDB replaces a joined key with the other side's.
CREATE VIEW sample_queue_person AS
SELECT l.sample_id, l.person_id, l.decided_by, l.decided_at, l.note
FROM (
  SELECT e.entity_id, e.sample_id, e.person_id, e.decided_by, e.decided_at, e.note,
         row_number() OVER (PARTITION BY e.sample_id ORDER BY e.entity_id DESC) AS recency
  FROM print_queue_event e
  WHERE e.sample_id IS NOT NULL
) l
LEFT JOIN (
  SELECT DISTINCT sp.sample_id, m.print_run_id
  FROM minted_field_number m
  JOIN specimen sp ON sp.entity_id = m.specimen_id
  JOIN print_run r ON r.entity_id = m.print_run_id
  WHERE r.canceled_at IS NULL
) answered ON answered.sample_id = l.sample_id AND answered.print_run_id > l.entity_id
JOIN sample_labels_waiting w ON w.sample_id = l.sample_id
WHERE l.recency = 1 AND l.person_id IS NOT NULL AND answered.print_run_id IS NULL;
COMMENT ON VIEW sample_queue_person IS 'The samples whose labels are in a person''s print queue (person_id): the sample''s latest print_queue_event names that person, no uncanceled print run has made the sample''s first labels since (a run that did has answered the request, and a canceled run returns the sample here with nothing written), and it has labels waiting (sample_labels_waiting). A sample with nothing waiting is out of the queue for as long as nothing waits, so the regular run takes nothing for it either; when labels wait again (a raised count, a release, an additional-specimens request) it is back in the same person''s queue, until a run makes its labels or someone puts it back. Nothing is written when it leaves or returns. A sample with no event, or whose latest event puts it back in the program''s run, is not here. Includes samples whose labels cannot print yet (a flag, waiting for its place, an elevation being read again); print_queue_sample says which.';

-- What a run with no atlas covers: every pending sample whose atlas does not
-- print its own labels (no atlas_printing row, schema/010), and every pending
-- sample outside the atlases (either no sample_atlas row, or a row a human
-- set to no atlas), except the samples in a person's print queue
-- (sample_queue_person), which only that person's run takes. Oregon prints for
-- the whole program today, so with atlas_printing empty and no queue this is
-- simply pending_print_sample; the table is what
-- lets one atlas take over its own printing without a code change. The
-- Prepare screen's counts and the freeze itself both read this view, so they
-- cannot disagree.
CREATE VIEW print_scope_sample AS
SELECT p.sample_id, p.pending_count, p.additional_count
FROM pending_print_sample p
LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
LEFT JOIN sample_queue_person qp ON qp.sample_id = p.sample_id
WHERE ap.atlas_id IS NULL
  AND qp.person_id IS NULL;
COMMENT ON VIEW print_scope_sample IS 'The pending samples an unscoped print run freezes: those filed under an atlas that does not print its own labels (absent from atlas_printing), or under no atlas at all, and not in a person''s print queue (sample_queue_person). A run scoped to one atlas reads pending_print_sample joined to sample_atlas instead, and leaves out the queued ones too.';
