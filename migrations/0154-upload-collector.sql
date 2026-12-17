-- Migration for schema/182 (beeline-kgyd.4.13): the collectors staff added or named from a samples file's preview.
-- A new table, nothing to backfill.

CREATE TABLE upload_collector (
  upload_id  INTEGER NOT NULL REFERENCES upload(entity_id),
  name_key   TEXT NOT NULL CHECK (length(name_key) > 0),
  person_id  INTEGER NOT NULL,
  created    BOOLEAN NOT NULL,
  decided_by INTEGER NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (upload_id, name_key)
);
COMMENT ON TABLE upload_collector IS 'Who staff said a collector name in a samples file means: either a person added from the upload''s preview, or a person already in Beeline named by their id. At most one row for each name in each upload, so a second submission finds the first and adds nobody. Rows are only added, never changed. Deleting the samples an upload made does not remove these rows or the people they added. The CHECK is here because a deployed store can never gain one (ADR 0006).';
COMMENT ON COLUMN upload_collector.upload_id IS 'The samples file the name was in.';
COMMENT ON COLUMN upload_collector.name_key IS 'The name as the file wrote it, folded to its letters and digits without case or accents (foldName in src/collector-match.ts), so every spelling of the name that folds the same way is one name.';
COMMENT ON COLUMN upload_collector.person_id IS 'The person the name means. A person entity_id, not a foreign key.';
COMMENT ON COLUMN upload_collector.created IS 'True when this upload''s preview added the person; false when staff named a person who was already in Beeline.';
COMMENT ON COLUMN upload_collector.decided_by IS 'The person signed in who decided it. A person entity_id, not a foreign key.';
COMMENT ON COLUMN upload_collector.decided_at IS 'When it was decided, UTC.';
