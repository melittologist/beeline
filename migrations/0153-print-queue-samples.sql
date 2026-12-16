-- Migration for schema/035, schema/155 and schema/171 (beeline-h35m, part 2):
-- a sample's own labels go in a person's print queue too.
--
-- Two new views (sample_queue_person, print_queue_sample) and print_scope_sample
-- restated whole, with its comment (the replacement drops it), so the program's
-- run leaves out the samples in a person's queue. print_queue_event already has
-- its sample_id column (migration 0152); only four comments change, which say
-- what the column and the person's run now hold. Nothing is backfilled: a sample
-- with no event is in the program's run, which is where every one is today.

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
CREATE OR REPLACE VIEW print_scope_sample AS
SELECT p.sample_id, p.pending_count, p.additional_count
FROM pending_print_sample p
LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
LEFT JOIN sample_queue_person qp ON qp.sample_id = p.sample_id
WHERE ap.atlas_id IS NULL
  AND qp.person_id IS NULL;
COMMENT ON VIEW print_scope_sample IS 'The pending samples an unscoped print run freezes: those filed under an atlas that does not print its own labels (absent from atlas_printing), or under no atlas at all, and not in a person''s print queue (sample_queue_person). A run scoped to one atlas reads pending_print_sample joined to sample_atlas instead, and leaves out the queued ones too.';

-- A person's queued samples (beeline-h35m, part 2): the queued samples left-joined
-- to what can print, so a queued sample that cannot print yet still shows. status:
-- waiting (their next run takes its labels: it is in pending_print_sample and no
-- elevation is being read again) and held (it has labels waiting but a flag that
-- blocks printing, its place not yet worked out, or its elevation stops them). A
-- sample with no labels waiting is not queued at all (sample_queue_person).
-- The test of absence reads a column the join does not equate (pending_count),
-- not the joined key.
CREATE VIEW print_queue_sample AS
SELECT q.person_id, q.sample_id, s.sample_number, q.decided_by, q.decided_at, q.note,
       CAST(w.waiting AS INTEGER) AS labels,
       CASE WHEN pp.pending_count IS NULL THEN 'held'
            WHEN EXISTS (SELECT 1 FROM sample_elevation_pending e WHERE e.sample_id = q.sample_id) THEN 'held'
            ELSE 'waiting' END AS status
FROM sample_queue_person q
JOIN sample s ON s.entity_id = q.sample_id
JOIN sample_labels_waiting w ON w.sample_id = q.sample_id
LEFT JOIN pending_print_sample pp ON pp.sample_id = q.sample_id;
COMMENT ON VIEW print_queue_sample IS 'One row per sample in a person''s print queue (sample_queue_person), with how many labels it has waiting (labels, as sample_labels_waiting counts them) and a status: waiting (their next run freezes it: it is in pending_print_sample and its elevation is not being read again) or held (it has labels waiting but a flag that blocks printing, its place not worked out yet, or an elevation being read again stops them). The queue is built from the events, not from what can print, so a sample that cannot print yet still shows.';

COMMENT ON TABLE print_run_person IS 'The runs that print one person''s print queue (print_queue_event) and nobody else''s: a run has a row here when the person who prepared it took only what is queued for them: the first labels and additional specimens of the samples in their queue, which it freezes and numbers as the program''s run does, and the reprints in their queue. A run with no row is the program''s run or one atlas''s. Never changed after the run is prepared.';
COMMENT ON COLUMN print_run_person.print_run_id IS 'The run, which holds only labels from this person''s queue.';
COMMENT ON TABLE print_queue_event IS 'One decision about whose print run prints a label: a reprint request, or a sample''s own labels, put in a person''s print queue or put back in the program''s run. Rows are only ever added, never changed (beeline-h35m). A request''s or a sample''s queue is its latest event, the one with the highest entity_id; one with no event is in the program''s run, so nothing needs backfilling. A sample stays in the queue only until a run makes its first labels (sample_queue_person). The request or sample itself is not changed by a move.';
COMMENT ON COLUMN print_queue_event.sample_id IS 'The sample whose own labels the decision is about: its first labels and its open additional-specimens requests, which the freeze takes per sample. Exactly one of this and reprint_request_id is set. A plain INTEGER, not a foreign key.';
