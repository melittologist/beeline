-- Which specimens GBIF holds, and under which record number (beeline-t1ua).
-- Peter chose to store GBIF's own record number (gbifID) rather than link to
-- a search, because part of the point is knowing which specimens are in which
-- downstream systems. The weekly gbif job (src/fetch-gbif.ts, src/load-gbif.ts)
-- asks GBIF's search for the records of three datasets and writes a row for
-- each record it can tie to exactly one specimen. It reads and stores nothing
-- about identifications (beeline-wjwa removed the loader that did).
--
-- A row is one GBIF record, not an entity: it has no entity_id and nothing
-- refers to it (compare legacy_duplicate_record, schema/040). A specimen that
-- GBIF publishes twice has two rows, which is right for presence.
--
-- The table has no loaded_at: a run changes only the rows that differ, and
-- rewriting about 120,000 rows each week to move a timestamp is churn.
CREATE TABLE specimen_gbif_occurrence (
  gbif_id       BIGINT PRIMARY KEY,
  specimen_id   INTEGER NOT NULL REFERENCES specimen(entity_id),
  dataset_key   TEXT NOT NULL,
  occurrence_id TEXT,
  matched_value TEXT NOT NULL,
  first_seen_at TIMESTAMP NOT NULL DEFAULT current_timestamp
);
CREATE INDEX specimen_gbif_occurrence_specimen ON specimen_gbif_occurrence (specimen_id);
COMMENT ON TABLE specimen_gbif_occurrence IS 'A record GBIF holds for a specimen, tied to it by the catalog number (Washington, British Columbia) or the field number (Oregon, through OSAC''s dataset). One row per GBIF record; a specimen GBIF publishes twice has two rows. Written only by the weekly gbif job, which reads nothing about identifications (beeline-t1ua).';
COMMENT ON COLUMN specimen_gbif_occurrence.gbif_id IS 'GBIF''s record number (gbifID), which opens the record at https://www.gbif.org/occurrence/<gbif_id>. GBIF can renumber a dataset''s records wholesale; the job then replaces the rows, and a specimen keeps a row.';
COMMENT ON COLUMN specimen_gbif_occurrence.dataset_key IS 'The GBIF dataset the record is in (a UUID): WSU''s collection for Washington, the Native Bee Society of BC''s Bee Atlas collection, or OSAC''s Oregon Bee Atlas dataset, which is how the specimen page says a record comes through OSAC.';
COMMENT ON COLUMN specimen_gbif_occurrence.occurrence_id IS 'The record''s occurrenceID as GBIF gave it, kept so a row can be audited. For Washington it equals specimen_catalog_number.occurrence_id.';
COMMENT ON COLUMN specimen_gbif_occurrence.matched_value IS 'The catalog number or field number, as GBIF wrote it, that tied the record to the specimen.';
COMMENT ON COLUMN specimen_gbif_occurrence.first_seen_at IS 'When a run first stored this record number, in UTC.';
