-- Migration for schema/035 and schema/155 (beeline-h35m): each person has a
-- print queue of reprints and prints it as a run of their own.
--
-- Two new tables (print_queue_event, print_run_person) and five new views.
-- Nothing is backfilled: a reprint request with no event is in the program's
-- run, which is where every one is today. print_scope_reprint is restated
-- whole, with its comment (the replacement drops it), so the program's run
-- leaves out the reprints in a person's queue, and specimen_label is restated
-- with a kept_by_printer column. pending_reprint and printable_reprint do not
-- change. Two comments on print_run are rewritten.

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

CREATE OR REPLACE VIEW specimen_label AS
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

COMMENT ON COLUMN print_run.atlas_id IS 'The run''s scope. NULL is the ordinary run today: every atlas that does not print its own labels (absent from atlas_printing), plus samples collected outside any atlas (print_scope_sample) — unless print_run_person has a row for the run, which makes it one person''s print queue instead. Set, the run covers that atlas only, whether or not it prints its own — which is how an atlas that does runs one. Never set together with a print_run_person row.';
COMMENT ON COLUMN print_run.mailed_by IS 'Who marked the envelopes as sent. Per run for now; per collector when mailing addresses exist (beeline-1kb.6, beeline-1kb.16). For a run its printer kept (every label goes to the person whose print queue it printed, print_run_kept_by_printer) nothing is posted, so it is set with printed_by, in the same UPDATE and with the same time.';
