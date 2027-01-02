-- Migration for schema/061_specimen_observation.sql and schema/180_views_specimen_observation.sql (beeline-l58q.6): where
-- iNaturalist puts each observation of a pinned specimen, so the specimen page can say when that disagrees with the
-- sample's coordinates. Three columns are added to the stored table specimen_observation, last so the column order
-- matches a fresh build, and specimen_observation_definition is restated to fill them from the load's content. The loads
-- already stored do not have the point: the fetch now asks for it, so the hash of every observation changes and the first
-- nightly after this deploys writes a new load for each of them (about 2,400 on 2027-01-02). Until then the page
-- compares only the dates.

ALTER TABLE specimen_observation ADD COLUMN latitude DOUBLE;
ALTER TABLE specimen_observation ADD COLUMN longitude DOUBLE;
ALTER TABLE specimen_observation ADD COLUMN positional_accuracy INTEGER;

COMMENT ON TABLE specimen_observation_load IS 'An iNaturalist observation that carries a specimen-number field, as the API returned it: id, uuid, date, observer, observation fields, photos with their licences and credits, the taxon iNaturalist gives the observation, and where it puts it, as the public saw it when fetched: the point of an obscured observation is not the true one, and private coordinates are not asked for. An earlier row keeps the point an observation showed before it was obscured. Append-only; a new row only when the projection''s hash changes, which a changed taxon or a moved point does. Not observation_load, which feeds sample promotion.';
COMMENT ON TABLE specimen_observation IS 'The iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date, the photos with their licences and credits, the taxon iNaturalist gave the observation and, where it is not obscured, its point. One row per observation and field. The stored form of specimen_observation_definition (schema/180), refreshed by every specimen-field run and at the end of the nightly; specimen_observation_stale lists any disagreement. Current means the latest completed run for the field returned it.';
COMMENT ON COLUMN specimen_observation.latitude IS 'The latitude iNaturalist gives the observation, set by its poster. NULL where the observation is obscured or private, since its public point is then deliberately not the true one; where it has no point; and where the load is from before migration 0159, which did not ask for it. Compared with the sample''s point on the specimen page (beeline-l58q.6) and read for nothing else: it is never the sample''s location.';
COMMENT ON COLUMN specimen_observation.longitude IS 'The longitude, NULL exactly where the latitude is.';
COMMENT ON COLUMN specimen_observation.positional_accuracy IS 'The radius in metres its poster gave the point on iNaturalist. NULL where they gave none, or where there is no latitude.';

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
           "photos": [{"id": "BIGINT", "url": "VARCHAR", "license_code": "VARCHAR", "attribution": "VARCHAR"}],
           "geojson": {"coordinates": "JSON[]"},
           "positional_accuracy": "JSON",
           "geoprivacy": "VARCHAR",
           "taxon_geoprivacy": "VARCHAR",
           "obscured": "BOOLEAN"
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
       observed_on, uuid, photos, inat_taxon_id, taxon_name, taxon_rank, taxon_common_name,
       CASE WHEN point_is_true THEN latitude END            AS latitude,
       CASE WHEN point_is_true THEN longitude END           AS longitude,
       CASE WHEN point_is_true THEN positional_accuracy END AS positional_accuracy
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
         -- A GeoJSON point is [longitude, latitude], and a list counts from 1.
         TRY_CAST(v.j.geojson.coordinates[2] AS DOUBLE)                                    AS latitude,
         TRY_CAST(v.j.geojson.coordinates[1] AS DOUBLE)                                    AS longitude,
         TRY_CAST(v.j.positional_accuracy AS INTEGER)                                      AS positional_accuracy,
         -- The point an obscured observation publishes is deliberately not the
         -- true one, so it never leaves this view, and one that does not say
         -- whether it is obscured is treated as if it were. A whole point or none.
         (v.j.obscured IS NOT DISTINCT FROM false
          AND nullif(v.j.geoprivacy, 'open') IS NULL
          AND nullif(v.j.taxon_geoprivacy, 'open') IS NULL
          AND TRY_CAST(v.j.geojson.coordinates[1] AS DOUBLE) IS NOT NULL
          AND TRY_CAST(v.j.geojson.coordinates[2] AS DOUBLE) IS NOT NULL)                  AS point_is_true,
         -- An observation that carried one field twice would break the stored
         -- table's key, so the lowest value stands for it.
         row_number() OVER (PARTITION BY v.inat_id, f.field_id ORDER BY coalesce(v.ofv.value, '')) AS rn
  FROM valued v
  JOIN specimen_number_field f ON f.field_id = v.ofv.field_id AND f.field_id = v.run_field_id
) one
WHERE rn = 1;
COMMENT ON VIEW specimen_observation_definition IS 'The definition of the stored table specimen_observation: the iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date, the photos, the taxon iNaturalist gave the observation and, where it is not obscured, its point. Current means the latest completed run for the field returned it, and each field reads the load its own run recorded. Read the table, not this view.';
