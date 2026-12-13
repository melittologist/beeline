-- Migration for schema/061_specimen_observation.sql and schema/180_views_specimen_observation.sql (beeline-l58q.5): the
-- taxon iNaturalist gives each observation of a pinned specimen. Four columns, the id, name, rank and preferred common
-- name, are added to specimen_observation_load (read from the observation's own taxon at fetch time) and to the stored
-- table specimen_observation, last in both so the column order matches a fresh build, and specimen_observation_definition
-- is restated to carry them. The loads already stored have NULL in them: the fetch's projection now asks for the taxon,
-- so the hash of every observation changes and the first nightly after this deploys writes a new load for each of them
-- (about 2,155 on 2026-12-13), which fills the columns. Until then the specimen page shows no taxon line.

ALTER TABLE specimen_observation_load ADD COLUMN inat_taxon_id BIGINT;
ALTER TABLE specimen_observation_load ADD COLUMN taxon_name TEXT;
ALTER TABLE specimen_observation_load ADD COLUMN taxon_rank TEXT;
ALTER TABLE specimen_observation_load ADD COLUMN taxon_common_name TEXT;
ALTER TABLE specimen_observation ADD COLUMN inat_taxon_id BIGINT;
ALTER TABLE specimen_observation ADD COLUMN taxon_name TEXT;
ALTER TABLE specimen_observation ADD COLUMN taxon_rank TEXT;
ALTER TABLE specimen_observation ADD COLUMN taxon_common_name TEXT;

COMMENT ON TABLE specimen_observation_load IS 'An iNaturalist observation that carries a specimen-number field, as the API returned it: id, uuid, date, observer, observation fields, photos with their licences and credits, and the taxon iNaturalist gives the observation. No coordinates. Append-only; a new row only when the projection''s hash changes, which a changed taxon does. Not observation_load, which feeds sample promotion.';
COMMENT ON TABLE specimen_observation IS 'The iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date, the photos with their licences and credits and the taxon iNaturalist gave the observation. One row per observation and field. The stored form of specimen_observation_definition (schema/180), refreshed by every specimen-field run and at the end of the nightly; specimen_observation_stale lists any disagreement. Current means the latest completed run for the field returned it.';
COMMENT ON COLUMN specimen_observation_load.inat_taxon_id IS 'The id of the taxon iNaturalist gives the observation (the observation''s own taxon field, not the community taxon and not Beeline''s inat_taxon cache), or NULL where it has no identification. Often the poster''s own answer: about half of these observations have no other. Not a determination; nothing that feeds the determination of record reads it. Loads from before migration 0148 have NULL here and in the other three taxon columns, the same as an observation with no identification, because the old fetch did not ask for the taxon; so the history of an observation''s taxon starts at the first fetch after 0148.';
COMMENT ON COLUMN specimen_observation_load.taxon_name IS 'The scientific name of that taxon, as iNaturalist gave it with the observation. NULL where the observation has no taxon.';
COMMENT ON COLUMN specimen_observation_load.taxon_rank IS 'The rank of that taxon (species, genus, family), as iNaturalist gave it. NULL where the observation has no taxon.';
COMMENT ON COLUMN specimen_observation_load.taxon_common_name IS 'The English name iNaturalist prefers for that taxon, stored and not shown. The fetch asks with locale=en and preferred_place_id=10, as the taxa fetch does (src/fetch-inat-taxa.ts), so the choice does not depend on the token''s account settings. NULL where the taxon has none, or the observation has no taxon, or the load is from before migration 0148.';
COMMENT ON COLUMN specimen_observation.inat_taxon_id IS 'The id of the taxon iNaturalist gave the observation in the load this field''s run read (specimen_observation_load.inat_taxon_id), or NULL where it had none or the load is from before migration 0148, which did not ask for it. What iNaturalist gave the observation, often only its poster''s identification; not a determination.';
COMMENT ON COLUMN specimen_observation.taxon_name IS 'The scientific name of that taxon. NULL where the observation has no taxon.';
COMMENT ON COLUMN specimen_observation.taxon_rank IS 'The rank of that taxon. NULL where the observation has no taxon.';
COMMENT ON COLUMN specimen_observation.taxon_common_name IS 'The English name iNaturalist prefers for that taxon, stored and not shown. NULL where it has none.';

CREATE OR REPLACE VIEW specimen_observation_definition AS
WITH latest_run AS (
  SELECT field_id, run_id
  FROM (
    SELECT f.field_id, r.entity_id AS run_id,
           row_number() OVER (PARTITION BY f.field_id ORDER BY r.started_at DESC, r.entity_id DESC) AS rn
    FROM specimen_number_field f
    JOIN sync_run r
      ON r.source = concat('specimen-field:', CAST(f.field_id AS VARCHAR))
     AND r.completed_at IS NOT NULL
  ) ranked
  WHERE rn = 1
),
-- Each field reads the load its own latest run recorded (specimen_observation_seen
-- .load_id), not the observation's latest load: another field's run may have
-- stored a newer one, with a value this field's run would not have kept.
read AS (
  SELECT s.inat_id,
         json_transform(l.content, '{
           "uuid": "VARCHAR",
           "observed_on": "VARCHAR",
           "user": {"id": "JSON", "login": "VARCHAR"},
           "ofvs": [{"field_id": "BIGINT", "value": "VARCHAR"}],
           "photos": [{"id": "BIGINT", "url": "VARCHAR", "license_code": "VARCHAR", "attribution": "VARCHAR"}]
         }') AS j,
         lr.field_id AS run_field_id,
         l.inat_taxon_id, l.taxon_name, l.taxon_rank, l.taxon_common_name
  FROM latest_run lr
  JOIN specimen_observation_seen s ON s.sync_run_id = lr.run_id
  JOIN specimen_observation_load l ON l.entity_id = s.load_id
),
valued AS (
  SELECT inat_id, j, run_field_id, inat_taxon_id, taxon_name, taxon_rank, taxon_common_name, unnest(j.ofvs) AS ofv FROM read
)
SELECT inat_id, field_id, field_name, atlas_code, bare_number_links_in_atlas, value, observer_inat_id, observer_login,
       observed_on, uuid, photos, inat_taxon_id, taxon_name, taxon_rank, taxon_common_name
FROM (
  SELECT v.inat_id,
         f.field_id,
         f.field_name,
         f.atlas_code,
         f.bare_number_links_in_atlas,
         regexp_replace(coalesce(v.ofv.value, ''), '^[ \t\n\r\f\x{00A0}]+|[ \t\n\r\f\x{00A0}]+$', '', 'g') AS value,
         CAST(v.j.user.id AS BIGINT)                                                       AS observer_inat_id,
         v.j.user.login                                                                    AS observer_login,
         TRY_CAST(v.j.observed_on AS DATE)                                                 AS observed_on,
         v.j.uuid                                                                          AS uuid,
         v.j.photos                                                                        AS photos,
         v.inat_taxon_id, v.taxon_name, v.taxon_rank, v.taxon_common_name,
         -- An observation that carried one field twice would break the stored
         -- table's key, so the lowest value stands for it.
         row_number() OVER (PARTITION BY v.inat_id, f.field_id ORDER BY coalesce(v.ofv.value, '')) AS rn
  FROM valued v
  JOIN specimen_number_field f ON f.field_id = v.ofv.field_id AND f.field_id = v.run_field_id
) one
WHERE rn = 1;
COMMENT ON VIEW specimen_observation_definition IS 'The definition of the stored table specimen_observation: the iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date, the photos and the taxon iNaturalist gave the observation. Current means the latest completed run for the field returned it, and each field reads the load its own run recorded. Read the table, not this view.';
