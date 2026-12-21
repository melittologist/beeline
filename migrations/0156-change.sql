-- Migration for schema/184 and schema/185 (beeline-bwhx, ADR 0009 step 3): the table change, one row for each act, its
-- rows for the acts already recorded, and the view change_fault.
--
-- The rows for acts already recorded: one for each distinct change_id of sample_change, each column taking the one
-- value the act's entries state, ignoring NULL and the empty string. Nothing is chosen between two values: if the
-- entries of any act state two different values for the instant, source, author, person, reason or job run, the
-- statement below raises an error before anything is written, and the runner (src/migrate.ts) rolls the migration back
-- and does not record it. On production's copy of 2026-12-20 every one of the 608 acts agrees. The same rule is in
-- src/change.ts (recordMissingChanges), which the job record-missing-changes runs for acts that have no row.
--
-- The guard's query can be run on a copy of the store before the deploy, to see that it returns no row: see
-- docs/runbooks/deploy-fly.md.

SELECT error(concat('migration 0156: the entries of change ', change_id, ' state two different values for ', what, ', so no row of change was written; see docs/runbooks/deploy-fly.md'))
FROM (
  SELECT change_id,
         concat_ws(', ',
           CASE WHEN count(DISTINCT changed_at) > 1 THEN 'the instant' END,
           CASE WHEN count(DISTINCT nullif(source, '')) > 1 THEN 'the source' END,
           CASE WHEN count(DISTINCT nullif(author, '')) > 1 THEN 'the author' END,
           CASE WHEN count(DISTINCT author_person_id) > 1 THEN 'the person' END,
           CASE WHEN count(DISTINCT nullif(reason, '')) > 1 THEN 'the reason' END,
           CASE WHEN count(DISTINCT job_run_id) > 1 THEN 'the job run' END) AS what
  FROM sample_change
  GROUP BY change_id
)
WHERE what <> '';

CREATE TABLE change (
  entity_id        INTEGER PRIMARY KEY,
  changed_at       TIMESTAMP NOT NULL,
  author_person_id INTEGER,
  author           TEXT,
  source           TEXT NOT NULL,
  reason           TEXT,
  job_run_id       INTEGER
);
COMMENT ON TABLE change IS 'One row for each act that wrote to the store''s history: the pass over the samples (src/sample-change.ts) is the only kind so far. Its entries in sample_change carry its entity_id as their change_id. Written in the same transaction as the entries, by commitAct in src/change.ts, which draws the id inside a turn that every kind of act will share. Append-only. A pass that writes no entry has no row. Nothing reads this table yet; the view change_fault lists the entries that disagree with it, and the app reports a row of that view when it starts. Rows for acts recorded before this table were written by migration 0156 from what the entries state.';
COMMENT ON COLUMN change.entity_id IS 'The act''s id, drawn from entity_id_seq inside the turn (commitAct in src/change.ts), with no default. It orders the acts of one store as they were recorded, and says nothing about when a thing was true. A store put back to a backup draws the numbers it had not reached again.';
COMMENT ON COLUMN change.changed_at IS 'The act''s instant, in UTC, to the millisecond. Every entry of the act has the same one.';
COMMENT ON COLUMN change.author_person_id IS 'The person (person.entity_id) who made the change, with no foreign key. Null where nobody did, or where the writer did not know them. Never an empty string.';
COMMENT ON COLUMN change.author IS 'The iNaturalist login of the person who made the change, as it was then. It is the act''s own, not read back from its entries: an act whose only entries are marker rows (a shared_reference or ids_restart row, which carry no author) still names its author. Null where nobody made the change; never an empty string.';
COMMENT ON COLUMN change.source IS 'Who noticed: for an act on a sample, one of SAMPLE_CHANGE_SOURCES (app, api, upload, legacy_promotion, observation_promotion, reconcile, coordinates). Plain text with no CHECK.';
COMMENT ON COLUMN change.reason IS 'Why, in the author''s words, where the change was made with a reason. Null where none was given; never an empty string.';
COMMENT ON COLUMN change.job_run_id IS 'The run of a job (job_run.entity_id) that made the act, with no foreign key. Null for an act made by a request or a command-line run.';

INSERT INTO change (entity_id, changed_at, author_person_id, author, source, reason, job_run_id)
SELECT change_id, min(changed_at), min(author_person_id), min(nullif(author, '')), coalesce(min(nullif(source, '')), ''),
       min(nullif(reason, '')), min(job_run_id)
FROM sample_change
GROUP BY change_id;

CREATE VIEW change_fault AS
SELECT e.change_id, e.seq, 'no_change_row' AS fault, CAST(NULL AS TEXT) AS differs
FROM sample_change e
WHERE NOT EXISTS (SELECT 1 FROM change c WHERE c.entity_id = e.change_id)
UNION ALL
SELECT e.change_id, e.seq, 'entry_differs' AS fault,
       concat_ws(', ',
         CASE WHEN e.changed_at IS DISTINCT FROM c.changed_at THEN 'changed_at' END,
         CASE WHEN nullif(e.source, '') IS NOT NULL AND e.source IS DISTINCT FROM c.source THEN 'source' END,
         CASE WHEN nullif(e.author, '') IS NOT NULL AND e.author IS DISTINCT FROM c.author THEN 'author' END,
         CASE WHEN e.author_person_id IS NOT NULL AND e.author_person_id IS DISTINCT FROM c.author_person_id THEN 'author_person_id' END,
         CASE WHEN nullif(e.reason, '') IS NOT NULL AND e.reason IS DISTINCT FROM c.reason THEN 'reason' END,
         CASE WHEN e.job_run_id IS NOT NULL AND e.job_run_id IS DISTINCT FROM c.job_run_id THEN 'job_run_id' END) AS differs
FROM sample_change e
JOIN change c ON c.entity_id = e.change_id
WHERE e.changed_at IS DISTINCT FROM c.changed_at
   OR (nullif(e.source, '') IS NOT NULL AND e.source IS DISTINCT FROM c.source)
   OR (nullif(e.author, '') IS NOT NULL AND e.author IS DISTINCT FROM c.author)
   OR (e.author_person_id IS NOT NULL AND e.author_person_id IS DISTINCT FROM c.author_person_id)
   OR (nullif(e.reason, '') IS NOT NULL AND e.reason IS DISTINCT FROM c.reason)
   OR (e.job_run_id IS NOT NULL AND e.job_run_id IS DISTINCT FROM c.job_run_id);
COMMENT ON VIEW change_fault IS 'The entries of sample_change that disagree with their act: fault no_change_row, an entry whose change_id has no row in change; or fault entry_differs, an entry that states an instant, source, author, person, reason or job run that differs from its act''s, with the names of the columns that differ in differs. An entry is compared only where it states a value (null or empty is no fault). A change row with no entry is not listed. Should be empty: the app reports a row of it when it starts, and the job record-missing-changes writes the rows of no_change_row faults.';

-- Comments that were true until this table: a sample entry's change_id names a row of change, and nothing is "not an
-- entity" or "refers to nothing" any more. A COMMENT ON needs a migration; a changed `--` note does not.
COMMENT ON TABLE sample_change IS 'What happened to a sample, one row for each field that changed in one pass, as src/sample-change.ts finds it by comparing the store with sample_state and writes it in the same transaction as the sample_state rows it restates. Append-only; it refers to nothing by a declared key, and each entry names its act by change_id, a row of the table change (schema/184), which restates the act''s instant, author, person, source, reason and job run (the view change_fault lists an entry that disagrees). Entries filed before this table are in data/sample-change.csv, which is frozen and read as the older part of a sample''s history. Two kinds of row are not about a sample (sample_id is null): a shared_reference row, which says that two samples stood on one reference, and an ids_restart row, which says that sample ids above one number are handed out again. A journal file, data/sample-journal.csv, is written from this table after each commit.';
COMMENT ON COLUMN sample_change.change_id IS 'One pass: every row one pass wrote has the same change_id, drawn from entity_id_seq just before the pass''s transaction (a pass that writes nothing draws none). It orders the passes of one store as they were recorded, and says nothing about when a thing was true. Names the act: it is the entity_id of a row of the table change. A store put back to a backup draws the numbers it had not reached again, so a journal can hold one twice, between restore lines.';
COMMENT ON COLUMN event_change.change_id IS 'One request to change an event: every row written by one call to changeEvent or cancelEvent has the same change_id, drawn from entity_id_seq when the request is made, so it also puts changes in the order they were made (sort by it, never by changed_at alone, which two changes can share). With field it is the key. Not yet an entity: the table `change` (schema/184) holds the acts of the sample passes and draws its ids from the same sequence, but this column does not refer to it, and an event change has no row there. An event change must take the turn in src/change.ts before it is given one.';
