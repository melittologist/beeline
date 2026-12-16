-- After 170, whose sample_elevation_pending a queued reprint waits on; the views a
-- person's print queue is built from are in 155.

-- A person's print queue, built from the queueing events and left-joined to
-- what can print, so a queued reprint that cannot print yet still shows, and
-- why. status: withdrawn (the request was taken back), answered (a run that
-- is not canceled already prepared its label), held (waiting, but a flag no
-- waiver can set aside, or a missing number, stops it: not in printable_reprint,
-- or its sample is waiting for an elevation, which the freeze holds out of a
-- run, sample_elevation_pending) and waiting (a run of the person's can take
-- it now).
-- The tests of absence read a column the join does not equate (specimen_id, person_id),
-- not the joined key: DuckDB answered `pt.reprint_request_id IS NULL` false on a
-- row the join had not matched, because it replaces the key with the other side's.
CREATE VIEW print_queue AS
SELECT q.person_id, q.reprint_request_id, rq.specimen_id, sp.sample_id, sp.field_number,
       rq.requested_by, rq.requested_at, rq.reason, rq.note, rq.send_to_person_id,
       q.decided_by, q.decided_at,
       CASE WHEN rq.withdrawn_at IS NOT NULL THEN 'withdrawn'
            WHEN pr.specimen_id IS NULL THEN 'answered'
            WHEN pt.specimen_id IS NULL THEN 'held'
            WHEN EXISTS (SELECT 1 FROM sample_elevation_pending e WHERE e.sample_id = sp.sample_id) THEN 'held'
            ELSE 'waiting' END AS status
FROM reprint_queue_person q
JOIN reprint_request rq ON rq.entity_id = q.reprint_request_id
JOIN specimen sp ON sp.entity_id = rq.specimen_id
LEFT JOIN pending_reprint pr ON pr.reprint_request_id = q.reprint_request_id
LEFT JOIN printable_reprint pt ON pt.reprint_request_id = q.reprint_request_id;
COMMENT ON VIEW print_queue IS 'One row per reprint request in a person''s print queue (reprint_queue_person), with a status: waiting (their next run takes it), held (waiting, but a flag that blocks printing, a missing field number, or an elevation its sample is still waiting for stops it), answered (a run already prepared its label, which may be unprinted) or withdrawn (the request was taken back). The queue is built from the events, not from what can print, so a reprint that cannot print yet still shows with its reason.';

-- A person's queued samples (beeline-h35m, part 2): the queueing events left-joined
-- to what can print, so a queued sample that cannot print yet still shows. status:
-- waiting (their next run takes its labels: it is in pending_print_sample and no
-- elevation is being read again), held (it has labels waiting but a flag, its
-- place, its release or its elevation stops them) and empty (it has no labels
-- waiting any more: the count was lowered, the request taken back). Not asked
-- of the run: preparing a run is the freeze, which reads pending_print_sample.
-- The tests of absence read a column the join does not equate (waiting,
-- pending_count), not the joined key.
CREATE VIEW print_queue_sample AS
SELECT q.person_id, q.sample_id, s.sample_number, q.decided_by, q.decided_at, q.note,
       CAST(coalesce(w.waiting, 0) AS INTEGER) AS labels,
       CASE WHEN w.waiting IS NULL THEN 'empty'
            WHEN pp.pending_count IS NULL THEN 'held'
            WHEN EXISTS (SELECT 1 FROM sample_elevation_pending e WHERE e.sample_id = q.sample_id) THEN 'held'
            ELSE 'waiting' END AS status
FROM sample_queue_person q
JOIN sample s ON s.entity_id = q.sample_id
LEFT JOIN sample_labels_waiting w ON w.sample_id = q.sample_id
LEFT JOIN pending_print_sample pp ON pp.sample_id = q.sample_id;
COMMENT ON VIEW print_queue_sample IS 'One row per sample in a person''s print queue (sample_queue_person), with how many labels it has waiting (labels, as sample_labels_waiting counts them) and a status: waiting (their next run freezes it: it is in pending_print_sample and its elevation is not being read again), held (it has labels waiting but a flag that blocks printing, its place not yet worked out, a settled season with no release, or an elevation being read again stops them) or empty (no labels are waiting for it any more). The queue is built from the events, not from what can print, so a sample that cannot print yet still shows.';
