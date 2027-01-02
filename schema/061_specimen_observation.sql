-- Photos of pinned specimens on iNaturalist (beeline-l58q). A volunteer
-- photographs a pinned bee and writes the number from its label in an
-- observation field. Beeline fetches those observations each night and
-- matches each to its specimen (schema/180). These tables hold what was
-- fetched, and, further down, what is matched from it: the matching is
-- defined by views (schema/180) and its results are stored in tables.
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
  bare_number_links_in_atlas BOOLEAN NOT NULL,
  CHECK (NOT bare_number_links_in_atlas OR atlas_code IS NOT NULL)
);
COMMENT ON TABLE specimen_number_field IS 'The iNaturalist observation fields in which a volunteer writes the number from a pinned specimen''s label, and what to read into each. The nightly fetch asks iNaturalist for every observation that carries one of these fields (src/sync-specimen-observations.ts), and schema/180 matches the values to specimens. Adding a field is a migration that inserts a row.';
COMMENT ON COLUMN specimen_number_field.field_id IS 'iNaturalist''s id for the observation field, which is what an observation''s values name. The fetch aborts if a result lacks it, which catches an observation returned for some other field. It does not catch a field that was renamed: iNaturalist answers a filter on a name it does not know with no observations at all, so the fetch also refuses a run that returned nothing.';
COMMENT ON COLUMN specimen_number_field.field_name IS 'The field''s name, which the API filter field:<name>= takes. It is not a key, since iNaturalist lets a name change.';
COMMENT ON COLUMN specimen_number_field.atlas_code IS 'The program.code of the atlas whose volunteers use the field (WaBA for Washington), or NULL for a field every collection shares. A field with an atlas holds only specimen numbers, so the fetch keeps every value of it. A shared field also holds other collections'' numbers and notes, so the fetch keeps only values shaped like a museum catalog number or a Beeline field number.';
COMMENT ON COLUMN specimen_number_field.bare_number_links_in_atlas IS 'True where a number that equals a specimen''s field number links to that specimen when the specimen''s sample is in the field''s atlas, whoever posted the observation. False where only a collector of the specimen''s sample may link a bare number: the shared Catalog Number field, in which other collections write their own numbers.';
INSERT INTO specimen_number_field (field_id, field_name, atlas_code, bare_number_links_in_atlas) VALUES
  (18116, 'WABA', 'WaBA', true),
  (2876, 'Catalog Number', NULL, false);

-- The prefixes museums put before a field number to make a catalog number
-- (WSDA_2303966), each with the atlas whose specimens carry it. A volunteer
-- may write the catalog number in any field, and Ecdysis reports it only
-- some time after the specimen is loaded, so a value that starts with a
-- known prefix and equals no catalog number yet is also tried as a field
-- number with the prefix taken off (schema/180). Not an entity (ADR 0002).
CREATE TABLE museum_catalog_prefix (
  prefix     TEXT PRIMARY KEY,
  atlas_code TEXT NOT NULL
);
COMMENT ON TABLE museum_catalog_prefix IS 'The prefixes of museum catalog numbers, each with the program.code of the atlas whose specimens carry it. The catalog number is the prefix and the specimen''s field number (WSDA_2303966 for field number 2303966); src/fetch-ecdysis.ts holds the same prefixes for the Ecdysis collections it reads. Adding a collection is a migration that inserts a row.';
COMMENT ON COLUMN museum_catalog_prefix.prefix IS 'Letters and the underscore that ends them, as the catalog number begins: WSDA_, BCBA_.';
COMMENT ON COLUMN museum_catalog_prefix.atlas_code IS 'The program.code of the atlas the museum catalogs for: WaBA for WSDA_, BC for BCBA_. A program''s code, not its abbreviation, which is BCBA for British Columbia.';
INSERT INTO museum_catalog_prefix (prefix, atlas_code) VALUES
  ('WSDA_', 'WaBA'),
  ('BCBA_', 'BC');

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
  content_hash TEXT NOT NULL,
  -- Read from the observation's own taxon at fetch time (beeline-l58q.5). Last, so a store that gains them by
  -- migration has the same column order as a fresh build.
  inat_taxon_id     BIGINT,
  taxon_name        TEXT,
  taxon_rank        TEXT,
  taxon_common_name TEXT
);
COMMENT ON TABLE specimen_observation_load IS 'An iNaturalist observation that carries a specimen-number field, as the API returned it: id, uuid, date, observer, observation fields, photos with their licences and credits, the taxon iNaturalist gives the observation, and where it puts it, as the public saw it when fetched: the point of an obscured observation is not the true one, and private coordinates are not asked for. An earlier row keeps the point an observation showed before it was obscured. Append-only; a new row only when the projection''s hash changes, which a changed taxon or a moved point does. Not observation_load, which feeds sample promotion.';
COMMENT ON COLUMN specimen_observation_load.content IS 'The projection the v2 fields parameter asks for (src/sync-specimen-observations.ts), as the API returned it.';
COMMENT ON COLUMN specimen_observation_load.content_hash IS 'sha256 of the canonical (recursively key-sorted) JSON projection.';
COMMENT ON COLUMN specimen_observation_load.inat_taxon_id IS 'The id of the taxon iNaturalist gives the observation (the observation''s own taxon field, not the community taxon and not Beeline''s inat_taxon cache), or NULL where it has no identification. Often the poster''s own answer: about half of these observations have no other. Not a determination; nothing that feeds the determination of record reads it. Loads from before migration 0148 have NULL here and in the other three taxon columns, the same as an observation with no identification, because the old fetch did not ask for the taxon; so the history of an observation''s taxon starts at the first fetch after 0148.';
COMMENT ON COLUMN specimen_observation_load.taxon_name IS 'The scientific name of that taxon, as iNaturalist gave it with the observation. NULL where the observation has no taxon.';
COMMENT ON COLUMN specimen_observation_load.taxon_rank IS 'The rank of that taxon (species, genus, family), as iNaturalist gave it. NULL where the observation has no taxon.';
COMMENT ON COLUMN specimen_observation_load.taxon_common_name IS 'The English name iNaturalist prefers for that taxon, stored and not shown. The fetch asks with locale=en and preferred_place_id=10, as the taxa fetch does (src/fetch-inat-taxa.ts), so the choice does not depend on the token''s account settings. NULL where the taxon has none, or the observation has no taxon, or the load is from before migration 0148.';

-- Not an entity (ADR 0002): bookkeeping keyed by what it witnesses, as
-- observation_seen is. Every run is a full fetch of one field, so only the
-- latest completed run of a field says which of its observations iNaturalist
-- still returns, and each run removes the rows of the earlier runs of its
-- source before it commits.
CREATE TABLE specimen_observation_seen (
  sync_run_id INTEGER NOT NULL REFERENCES sync_run(entity_id),
  inat_id     BIGINT NOT NULL,
  load_id     INTEGER NOT NULL,
  PRIMARY KEY (sync_run_id, inat_id)
);
COMMENT ON TABLE specimen_observation_seen IS 'The observations a specimen-number field''s run returned and kept, changed or not, since an unchanged observation writes no load. An observation is current when the latest completed run of its field returned it (specimen_observation, schema/180). The run deletes the rows of the field''s earlier runs when it commits.';
COMMENT ON COLUMN specimen_observation_seen.load_id IS 'The specimen_observation_load row the run read for the observation: the one it wrote, or the observation''s latest where the hash had not changed. A field''s value is read from this load, not from the observation''s latest, since another field''s run may have stored a later load with a value this field''s run would not have kept. No foreign key, because loads are never removed and DuckDB would then refuse to alter either table.';

-- The matching results, stored. The views of schema/180 that define them
-- cost too much to read on every request: measured on production's store of
-- 2026-12-12 with two threads, the current observations took 18 ms, the links
-- 48 ms even for one specimen (matching against every specimen costs 16 ms on
-- its own) and the unlinked observations 107 ms, and the specimen page, Your
-- bees and the front page would each pay that. So each result is a table, and
-- the definition stays a view, as observation_field is of
-- observation_current_fields (schema/060, schema/105): the three
-- *_definition views in schema/180 are the definitions, the three *_stale
-- views there list where a table disagrees with its definition, and
-- src/refresh-specimen-observations.ts refreshes the tables whole by MERGE.
--
-- They are refreshed inside every specimen-field run's transaction and once
-- more at the end of the nightly and the weekly sweep, after promotion, which
-- makes specimens, and the steps that change collectors, atlases and
-- iNaturalist accounts. The Ecdysis fetch, which writes catalog numbers, runs
-- at 3am, after the 2am nightly, so a catalog number Ecdysis reports reaches
-- the links the next night. A link can also lag a day behind a change made in
-- the app during the day, a staff edit to a sample's collectors for one. That is
-- acceptable here: these are photos, and nothing printed or exported depends
-- on them yet. Where something does, refresh at that point.
--
-- Not entities (ADR 0002): nothing anchors on a derived row. Column order is
-- the definition's, and load-bearing: the refresh compares whole rows by
-- position, so a new column goes last in both.
CREATE TABLE specimen_observation (
  inat_id                    BIGINT NOT NULL,
  field_id                   BIGINT NOT NULL,
  field_name                 TEXT NOT NULL,
  atlas_code                 TEXT,
  bare_number_links_in_atlas BOOLEAN NOT NULL,
  value                      TEXT NOT NULL,
  observer_inat_id           BIGINT,
  observer_login             TEXT,
  observed_on                DATE,
  uuid                       TEXT,
  -- DuckDB's typed list of structs, the accepted seam of ADR 0001: a port would make it a JSON column.
  photos                     STRUCT(id BIGINT, url VARCHAR, license_code VARCHAR, attribution VARCHAR)[],
  inat_taxon_id              BIGINT,
  taxon_name                 TEXT,
  taxon_rank                 TEXT,
  taxon_common_name          TEXT,
  latitude                   DOUBLE,
  longitude                  DOUBLE,
  positional_accuracy        INTEGER,
  PRIMARY KEY (inat_id, field_id)
);
COMMENT ON TABLE specimen_observation IS 'The iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date, the photos with their licences and credits, the taxon iNaturalist gave the observation and, where it is not obscured, its point. One row per observation and field. The stored form of specimen_observation_definition (schema/180), refreshed by every specimen-field run and at the end of the nightly; specimen_observation_stale lists any disagreement. Current means the latest completed run for the field returned it.';
COMMENT ON COLUMN specimen_observation.value IS 'What the volunteer wrote in the field, trimmed of a space, tab, newline, return, form feed and the no-break space and otherwise as written: a leading E is part of a field number.';
COMMENT ON COLUMN specimen_observation.inat_taxon_id IS 'The id of the taxon iNaturalist gave the observation in the load this field''s run read (specimen_observation_load.inat_taxon_id), or NULL where it had none or the load is from before migration 0148, which did not ask for it. What iNaturalist gave the observation, often only its poster''s identification; not a determination.';
COMMENT ON COLUMN specimen_observation.taxon_name IS 'The scientific name of that taxon. NULL where the observation has no taxon.';
COMMENT ON COLUMN specimen_observation.taxon_rank IS 'The rank of that taxon. NULL where the observation has no taxon.';
COMMENT ON COLUMN specimen_observation.taxon_common_name IS 'The English name iNaturalist prefers for that taxon, stored and not shown. NULL where it has none.';
COMMENT ON COLUMN specimen_observation.latitude IS 'The latitude iNaturalist gives the observation, set by its poster. NULL where the observation is obscured or private, since its public point is then deliberately not the true one; where it has no point; and where the load is from before migration 0159, which did not ask for it. Compared with the sample''s point on the specimen page (beeline-l58q.6) and read for nothing else: it is never the sample''s location.';
COMMENT ON COLUMN specimen_observation.longitude IS 'The longitude, NULL exactly where the latitude is.';
COMMENT ON COLUMN specimen_observation.positional_accuracy IS 'The radius in metres its poster gave the point on iNaturalist. NULL where they gave none, or where there is no latitude.';
COMMENT ON COLUMN specimen_observation.photos IS 'The observation''s photos as iNaturalist gave them: id, url of the square size, licence code (NULL for all rights reserved) and the credit line.';

CREATE TABLE specimen_observation_link (
  specimen_id INTEGER NOT NULL,
  inat_id     BIGINT NOT NULL,
  field_id    BIGINT NOT NULL,
  matched_by  TEXT NOT NULL,
  PRIMARY KEY (inat_id, specimen_id)
);
COMMENT ON TABLE specimen_observation_link IS 'The specimen each current observation shows, and how it matched: one row for each observation and specimen. An observation whose fields name different specimens has none. One specimen can have several observations. The stored form of specimen_observation_link_definition (schema/180), refreshed with specimen_observation. It can lag a day behind a change made in the app during the day, a staff edit to a sample''s collectors for one, because the nightly refreshes it: nothing printed or exported depends on it yet.';
COMMENT ON COLUMN specimen_observation_link.field_id IS 'The field the match was made through: the lowest id of the fields that name this specimen.';
COMMENT ON COLUMN specimen_observation_link.matched_by IS 'catalog number (the value is the museum''s number), collector (the observer collected the specimen''s sample) or atlas (the field''s atlas holds the specimen''s sample and bare numbers link there).';

CREATE TABLE specimen_observation_unlinked (
  inat_id          BIGINT NOT NULL,
  field_id         BIGINT NOT NULL,
  field_name       TEXT NOT NULL,
  value            TEXT NOT NULL,
  observer_inat_id BIGINT,
  observer_login   TEXT,
  observed_on      DATE,
  reason           TEXT NOT NULL,
  PRIMARY KEY (inat_id, field_id)
);
COMMENT ON TABLE specimen_observation_unlinked IS 'The current observations that link to no specimen, with the reason: matches no specimen, matches without passing the tests, matches several specimens with no way to choose, or its fields name different specimens. Observations from the shared Catalog Number field are listed only when the observer has an inat_account. The fix is to correct the number on iNaturalist; nothing in Beeline overrides a match. The stored form of specimen_observation_unlinked_definition (schema/180); like the links it can lag a day behind a change made in the app.';
