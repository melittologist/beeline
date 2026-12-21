-- The sample change log's entries from the release that kept them in the store (beeline-j5bd, ADR 0009).
--
-- Until then the entries were lines in data/sample-change.csv, found by comparing the store with a snapshot
-- (sample_state, schema/077) and appended after the snapshot was restated. The two writes were in no common
-- transaction, so a crash between them, or a restore of one without the other, left the log and the snapshot saying
-- different things, and a pass could not tell which was right. Now a pass writes its entries here in the same
-- transaction as the sample_state rows it restates, and the file is frozen: it is read as the old part of every
-- sample's history and nothing writes it again. A journal file outside the store (data/sample-journal.csv) is
-- written from this table after each commit, so that what a restore loses is still on disk.
--
-- A sample-only table, not the first piece of ADR 0009's `change` and `entity_change`: those commit to columns (the
-- request reference, the act that caused another act) that belong to the person log's step, reviewed with it. Sample
-- entries also need things `entity_change` will not hold: the reference before the pass, and the lines that are not
-- about a sample (shared_reference, ids_restart). Folding this table in later is mechanical, because change_id is
-- already an act's id: one `change` row for each distinct change_id, one `entity_change` row for each entry, and the
-- two kinds of marker line to a table of their own, with no id drawn again.
--
-- No foreign keys: an entry outlives a deleted sample and a merged person. No CHECK constraints, which departs from
-- the habit of TEXT plus CHECK for a list of values: a CHECK on a permanent table can be changed only by rebuilding
-- the table, and this one is never rebuilt. The values are held by SAMPLE_FIELDS and SAMPLE_CHANGE_SOURCES in
-- src/sample-change.ts, and a test reads the table to see that nothing else is in it. Code names the columns and
-- never writes by position.

CREATE TABLE sample_change (
  change_id        INTEGER NOT NULL,
  seq              INTEGER NOT NULL,
  changed_at       TIMESTAMP NOT NULL,
  sample_id        INTEGER,
  collector        TEXT NOT NULL,
  sample_number    TEXT NOT NULL,
  date_start       TEXT NOT NULL,
  field            TEXT NOT NULL,
  old_value        TEXT NOT NULL,
  new_value        TEXT NOT NULL,
  author           TEXT,
  author_person_id INTEGER,
  source           TEXT NOT NULL,
  reason           TEXT,
  job_run_id       INTEGER,
  PRIMARY KEY (change_id, seq)
);
COMMENT ON TABLE sample_change IS 'What happened to a sample, one row for each field that changed in one pass, as src/sample-change.ts finds it by comparing the store with sample_state and writes it in the same transaction as the sample_state rows it restates. Append-only; it refers to nothing by a declared key, and each entry names its act by change_id, a row of the table change (schema/184), which restates the act''s instant, author, person, source, reason and job run (the view change_fault lists an entry that disagrees). Entries filed before this table are in data/sample-change.csv, which is frozen and read as the older part of a sample''s history. Two kinds of row are not about a sample (sample_id is null): a shared_reference row, which says that two samples stood on one reference, and an ids_restart row, which says that sample ids above one number are handed out again. A journal file, data/sample-journal.csv, is written from this table after each commit.';
COMMENT ON COLUMN sample_change.change_id IS 'One pass: every row one pass wrote has the same change_id, drawn from entity_id_seq just before the pass''s transaction (a pass that writes nothing draws none). It orders the passes of one store as they were recorded, and says nothing about when a thing was true. Names the act: it is the entity_id of a row of the table change. A store put back to a backup draws the numbers it had not reached again, so a journal can hold one twice, between restore lines.';
COMMENT ON COLUMN sample_change.seq IS 'The order of the rows inside one pass, from 1: marker rows first, then one row for each sample and field in the order the pass found them. With change_id it is the key.';
COMMENT ON COLUMN sample_change.changed_at IS 'The pass''s instant, in UTC, to the millisecond. Every row of a pass has the same one.';
COMMENT ON COLUMN sample_change.sample_id IS 'The sample (sample.entity_id) the row is about, with no foreign key. Null on a shared_reference or ids_restart row.';
COMMENT ON COLUMN sample_change.collector IS 'The reference the sample had before the pass, part one: the primary collector as the person overlay names them (name: or inat:), as in the old file. It joins a sample to what was filed by reference before entries carried ids. Empty on an ids_restart row.';
COMMENT ON COLUMN sample_change.sample_number IS 'The reference the sample had before the pass, part two: the sample number. Empty on an ids_restart row.';
COMMENT ON COLUMN sample_change.date_start IS 'The reference the sample had before the pass, part three: the start date as text (2026-06-12). Empty on an ids_restart row.';
COMMENT ON COLUMN sample_change.field IS 'What changed: a name in SAMPLE_FIELDS (src/sample-change.ts), or shared_reference, or ids_restart. Plain text with no CHECK, because a CHECK on this table could never be changed.';
COMMENT ON COLUMN sample_change.old_value IS 'What the field said before, as text; the empty string means nothing, as in the old file. On an ids_restart row, empty.';
COMMENT ON COLUMN sample_change.new_value IS 'What the field says now, as text; the empty string means nothing. On an ids_restart row, the last sample id that was drawn before ids began to be handed out again: the entries filed before the row under higher ids are about samples that are gone.';
COMMENT ON COLUMN sample_change.author IS 'The iNaturalist login of the person who made the change, as it was then. Null or empty where nobody did: a pass found it.';
COMMENT ON COLUMN sample_change.author_person_id IS 'The person (person.entity_id) who made the change, with no foreign key. Null where the pass found the change and nobody made it, or where the writer did not know them.';
COMMENT ON COLUMN sample_change.source IS 'Who noticed: one of SAMPLE_CHANGE_SOURCES (app, api, upload, legacy_promotion, observation_promotion, reconcile, coordinates). Plain text with no CHECK.';
COMMENT ON COLUMN sample_change.reason IS 'Why, in the author''s words, where the change was made with a reason. Null or empty where none was given.';
COMMENT ON COLUMN sample_change.job_run_id IS 'The run of a job (job_run.entity_id) that made the pass, with no foreign key. Null for a pass made by a request or a command-line run.';
