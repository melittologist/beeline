-- Migration for schema/179_specimen_gbif_occurrence.sql (beeline-t1ua): the specimens GBIF holds.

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
