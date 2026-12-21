-- One row for each act that wrote to the store's history (ADR 0009, step 3, beeline-bwhx).
--
-- Today the only acts that have a row here are the passes over the samples (src/sample-change.ts), which write their
-- entries to sample_change under the act's id. Nothing reads this table yet. It exists so that the person log (step 4)
-- and a correction made as an act of its own (step 6) add only their own tables and writers, and so that the table and
-- the migration that fills it are proven on production first.
--
-- An act is an entity (ADR 0002), because other rows will refer to it, so the key is entity_id and a column that
-- refers to an act is named change_id. There is no DEFAULT on the key: the writer draws the id from entity_id_seq inside
-- the turn that src/change.ts holds, and uses it in the rows that refer to the act; a default would let an insert take
-- a number outside the turn.
--
-- No foreign keys and no CHECK, for the reasons schema/178_sample_change.sql gives: a row outlives a deleted sample and
-- a merged person, and a CHECK on a permanent table could never be changed. The request reference and the act that
-- caused another act, which the ADR lists on this table, are left out: nothing can fill the cause before step 6, and
-- the request reference needs a decision first. A nullable column can be added by a migration later.
--
-- `author` holds a login. `author_login` would say so; the name matches sample_change, and can be changed until the
-- first foreign key refers to this table.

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
