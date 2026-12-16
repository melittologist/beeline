-- Migration for schema/035 and schema/155 (beeline-h35m): each person has a
-- print queue of reprints and prints it as a run of their own.
--
-- Two new tables (print_queue_event, print_run_person) and three new views.
-- Nothing is backfilled: a reprint request with no event is in the program's
-- run, which is where every one is today. print_scope_reprint is restated
-- whole, with its comment (the replacement drops it), so the program's run
-- leaves out the reprints in a person's queue. pending_reprint and
-- printable_reprint do not change.

CREATE TABLE print_run_person (
  print_run_id INTEGER PRIMARY KEY REFERENCES print_run(entity_id),
  person_id    INTEGER NOT NULL
);
COMMENT ON TABLE print_run_person IS 'The runs that print one person''s print queue (print_queue_event) and nobody else''s: a run has a row here when the person who prepared it took only the reprints queued for them, and then it freezes no samples and mints no numbers. A run with no row is the program''s run or one atlas''s. Never changed after the run is prepared.';
COMMENT ON COLUMN print_run_person.print_run_id IS 'The run, which holds only reprints from this person''s queue.';
COMMENT ON COLUMN print_run_person.person_id IS 'The person whose queue the run printed, and who prints it. A person entity_id, not a foreign key, as the author columns of print_run are not. When every label in the run goes to this person, marking it printed also marks it mailed, since nothing is posted.';

CREATE TABLE print_queue_event (
  entity_id          INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  person_id          INTEGER,
  reprint_request_id INTEGER,
  sample_id          INTEGER,
  decided_by         INTEGER NOT NULL,
  decided_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  note               TEXT,
  CHECK ((reprint_request_id IS NULL) <> (sample_id IS NULL))
);
COMMENT ON TABLE print_queue_event IS 'One decision about whose print run prints a label: a reprint request put in a person''s print queue, or put back in the program''s run. Rows are only ever added, never changed (beeline-h35m). A request''s queue is its latest event, the one with the highest entity_id; a request with no event is in the program''s run, so nothing needs backfilling. The request itself is not changed by a move.';
COMMENT ON COLUMN print_queue_event.entity_id IS 'A draw from entity_id_seq, not an identity anyone refers to: the order the rows were written in, which makes a request''s latest event the one with the highest. decided_at is for people and is not compared.';
COMMENT ON COLUMN print_queue_event.person_id IS 'Whose print queue the label is now in, or NULL for back in the program''s run. A person entity_id, not a foreign key.';
COMMENT ON COLUMN print_queue_event.reprint_request_id IS 'The reprint request the decision is about. Exactly one of this and sample_id is set. A plain INTEGER, not a foreign key.';
COMMENT ON COLUMN print_queue_event.sample_id IS 'Reserved for queueing a sample''s own labels, which is not built yet: exactly one of this and reprint_request_id is set, and the writers refuse a sample for now. A plain INTEGER, not a foreign key.';
COMMENT ON COLUMN print_queue_event.decided_by IS 'The person who made the move, who may be someone other than the queue''s person (an admin handing an abandoned queue back to the program). A person entity_id, not a foreign key.';
COMMENT ON COLUMN print_queue_event.decided_at IS 'When the decision was written, UTC.';
COMMENT ON COLUMN print_queue_event.note IS 'What the person said, or NULL when they said nothing.';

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
CREATE OR REPLACE VIEW print_scope_reprint AS
SELECT p.*
FROM printable_reprint p
LEFT JOIN sample_atlas sa ON sa.sample_id = p.sample_id
LEFT JOIN atlas_printing ap ON ap.atlas_id = sa.atlas_id
LEFT JOIN reprint_queue_person qp ON qp.reprint_request_id = p.reprint_request_id
WHERE ap.atlas_id IS NULL
  AND qp.person_id IS NULL;
COMMENT ON VIEW print_scope_reprint IS 'The printable reprints an unscoped print run takes: those of samples filed under an atlas that does not print its own labels, or under none, and not in a person''s print queue (reprint_queue_person). A run scoped to one atlas reads printable_reprint joined to sample_atlas instead, and leaves out the queued ones too.';

-- A person's print queue, built from the queueing events and left-joined to
-- what can print, so a queued reprint that cannot print yet still shows, and
-- why. status: withdrawn (the request was taken back), answered (a run that
-- is not canceled already prepared its label), held (waiting, but a flag no
-- waiver can set aside, or a missing number, stops it: not in printable_reprint)
-- and waiting (a run of the person's can take it now).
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
            ELSE 'waiting' END AS status
FROM reprint_queue_person q
JOIN reprint_request rq ON rq.entity_id = q.reprint_request_id
JOIN specimen sp ON sp.entity_id = rq.specimen_id
LEFT JOIN pending_reprint pr ON pr.reprint_request_id = q.reprint_request_id
LEFT JOIN printable_reprint pt ON pt.reprint_request_id = q.reprint_request_id;
COMMENT ON VIEW print_queue IS 'One row per reprint request in a person''s print queue (reprint_queue_person), with a status: waiting (their next run takes it), held (waiting, but a flag that blocks printing or a missing field number stops it), answered (a run already prepared its label, which may be unprinted) or withdrawn (the request was taken back). The queue is built from the events, not from what can print, so a reprint that cannot print yet still shows with its reason.';
