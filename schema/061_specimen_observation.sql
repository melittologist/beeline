-- Photos of pinned specimens on iNaturalist (beeline-l58q). A volunteer
-- photographs a pinned bee and writes the number from its label in an
-- observation field. Beeline fetches those observations each night and
-- matches each to its specimen (schema/179). These tables hold what was
-- fetched; the matching is views over them and stores nothing.
--
-- They are not observation_load and observation_seen (above) on purpose.
-- observation_field, built from observation_load, feeds sample promotion and
-- the flag for observations that carry no sample number, and a photo of a
-- pinned bee is not a sample.

-- The observation fields in which a volunteer writes a specimen's number. The
-- nightly fetch reads this list to know what to ask iNaturalist for, so a
-- field is added with a migration that inserts a row, and nothing else. Not
-- an entity (ADR 0002): nothing anchors on a field.
CREATE TABLE specimen_number_field (
  field_id                   BIGINT PRIMARY KEY,
  field_name                 TEXT NOT NULL,
  atlas_code                 TEXT,
  museum_prefix              TEXT,
  bare_number_links_in_atlas BOOLEAN NOT NULL,
  CHECK (NOT bare_number_links_in_atlas OR atlas_code IS NOT NULL)
);
COMMENT ON TABLE specimen_number_field IS 'The iNaturalist observation fields in which a volunteer writes the number from a pinned specimen''s label, and what to read into each. The nightly fetch asks iNaturalist for every observation that carries one of these fields (src/sync-specimen-observations.ts), and schema/179 matches the values to specimens. Adding a field is a migration that inserts a row.';
COMMENT ON COLUMN specimen_number_field.field_id IS 'iNaturalist''s id for the observation field, which is what an observation''s values name. The fetch aborts if a result lacks it, since that means the field was renamed or the wrong one was asked for.';
COMMENT ON COLUMN specimen_number_field.field_name IS 'The field''s name, which the API filter field:<name>= takes. It is not a key, since iNaturalist lets a name change.';
COMMENT ON COLUMN specimen_number_field.atlas_code IS 'The program.code of the atlas whose volunteers use the field (WaBA for Washington), or NULL for a field every collection shares. A field with an atlas holds only specimen numbers, so the fetch keeps every value of it. A shared field also holds other collections'' numbers and notes, so the fetch keeps only values shaped like a museum catalog number or a Beeline field number.';
COMMENT ON COLUMN specimen_number_field.museum_prefix IS 'What the atlas''s museum puts before the field number in its catalog numbers (WSDA_ for Washington), so that a volunteer who writes WSDA_2303966 in the atlas''s field is read as having written 2303966 when no catalog number matches it. NULL where the field has no atlas.';
COMMENT ON COLUMN specimen_number_field.bare_number_links_in_atlas IS 'True where a number that equals a specimen''s field number links to that specimen when the specimen''s sample is in the field''s atlas, whoever posted the observation. False where only a collector of the specimen''s sample may link a bare number: the shared Catalog Number field, in which other collections write their own numbers.';
INSERT INTO specimen_number_field (field_id, field_name, atlas_code, museum_prefix, bare_number_links_in_atlas) VALUES
  (18116, 'WABA', 'WaBA', 'WSDA_', true),
  (2876, 'Catalog Number', NULL, NULL, false);

-- One row each time a field's observation, as the API projects it, changes;
-- the sync_run is a run with source specimen-field:<field id>. Append-only
-- and hash-deduplicated like observation_load: a row is written only when the
-- canonical JSON differs from the observation's latest row, so an unchanged
-- observation writes nothing and specimen_observation_seen says it was
-- returned. An entity (ADR 0002), as observation_load is.
CREATE TABLE specimen_observation_load (
  entity_id    INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  inat_id      BIGINT NOT NULL,
  sync_run_id  INTEGER NOT NULL REFERENCES sync_run(entity_id),
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  content      JSON NOT NULL,
  content_hash TEXT NOT NULL
);
COMMENT ON TABLE specimen_observation_load IS 'An iNaturalist observation that carries a specimen-number field, as the API returned it: id, uuid, date, observer, observation fields and photos with their licences and credits. No coordinates and no taxon. Append-only; a new row only when the projection''s hash changes. Not observation_load, which feeds sample promotion.';
COMMENT ON COLUMN specimen_observation_load.content IS 'The projection the v2 fields parameter asks for (src/sync-specimen-observations.ts), as the API returned it.';
COMMENT ON COLUMN specimen_observation_load.content_hash IS 'sha256 of the canonical (recursively key-sorted) JSON projection.';

-- Not an entity (ADR 0002): bookkeeping keyed by what it witnesses, as
-- observation_seen is. Every run is a full fetch of one field, so only the
-- latest completed run of a field says which of its observations iNaturalist
-- still returns, and each run removes the rows of the earlier runs of its
-- source before it commits.
CREATE TABLE specimen_observation_seen (
  sync_run_id INTEGER NOT NULL REFERENCES sync_run(entity_id),
  inat_id     BIGINT NOT NULL,
  PRIMARY KEY (sync_run_id, inat_id)
);
COMMENT ON TABLE specimen_observation_seen IS 'The observations a specimen-number field''s run returned and kept, changed or not, since an unchanged observation writes no load. An observation is current when the latest completed run of its field returned it (specimen_observation, schema/179). The run deletes the rows of the field''s earlier runs when it commits.';
