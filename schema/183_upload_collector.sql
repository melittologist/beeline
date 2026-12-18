-- Collectors a samples file names that Beeline did not know, and who staff said they are (beeline-kgyd.4.13).
--
-- On the preview of a samples file, staff add the people the file names that Beeline has no record of, or say that a
-- name in the file means a person who is already here. This table keeps that answer for the upload, so that a name
-- added under different words ("J Smith", added as John Smith) keeps reaching that person each time the file is
-- compared, and so that doing it twice cannot add the person twice.
--
-- Staff may change or remove a link until the upload is applied (Peter, 2026-12-17), and nothing is changed or deleted
-- in place: each change or removal is a row of its own, and the newest row (the highest seq) for a name in an upload
-- is the one that counts. A removal is a row with no person.
--
-- Foreign keys: person_id and decided_by refer to person, as upload.uploaded_by does. DuckDB refuses an UPDATE that
-- writes an indexed column of a row a foreign key refers to (duckdb/duckdb#20246, pinned in test/schema.test.ts), but
-- the only index on person is its primary key, which is never updated, and the overlay writes only the other columns.
-- This table's own rows are never updated at all.

CREATE TABLE upload_collector (
  upload_id  INTEGER NOT NULL REFERENCES upload(entity_id),
  name_key   TEXT NOT NULL CHECK (length(name_key) > 0),
  seq        INTEGER NOT NULL CHECK (seq > 0),
  name       TEXT NOT NULL,
  person_id  INTEGER REFERENCES person(entity_id),
  created    BOOLEAN NOT NULL,
  decided_by INTEGER NOT NULL REFERENCES person(entity_id),
  decided_at TIMESTAMPTZ NOT NULL,
  CHECK (person_id IS NOT NULL OR NOT created),
  PRIMARY KEY (upload_id, name_key, seq)
);
COMMENT ON TABLE upload_collector IS 'Who staff said a collector name in a samples file means: a person added from the upload''s preview, or a person already in Beeline named by their id, or nobody (a link taken back). Staff may change or remove a link until the upload is applied, so each change is a row of its own and the row with the highest seq for a name in an upload is the one that counts; a row with no person is a removal. Rows are only added, never changed or deleted. Deleting the samples an upload made, or removing a link, does not remove the people the upload added. The CHECKs are here because a deployed store can never gain one (ADR 0006).';
COMMENT ON COLUMN upload_collector.upload_id IS 'The samples file the name was in.';
COMMENT ON COLUMN upload_collector.name_key IS 'The name as the file wrote it, folded to its letters and digits without case or accents (foldName in src/collector-match.ts), so every spelling of the name that folds the same way is one name.';
COMMENT ON COLUMN upload_collector.seq IS 'Counts the rows of one name in one upload from 1; the highest is the link that counts. Written inside the turn that serialises decisions about people, and the primary key refuses a second row with the same number.';
COMMENT ON COLUMN upload_collector.name IS 'The first spelling of the name in the file, as the file wrote it, so that the page can say "J Smith: John Smith, id 28, added from this upload" after the file is no longer read.';
COMMENT ON COLUMN upload_collector.person_id IS 'The person the name means; NULL for a removal.';
COMMENT ON COLUMN upload_collector.created IS 'True when this upload''s preview added the person; false when staff named a person who was already in Beeline, and for a removal.';
COMMENT ON COLUMN upload_collector.decided_by IS 'The person signed in who decided it.';
COMMENT ON COLUMN upload_collector.decided_at IS 'When it was decided, UTC.';
