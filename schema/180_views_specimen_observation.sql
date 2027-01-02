-- Matching the iNaturalist photos of pinned specimens to their specimens
-- (beeline-l58q). Pure transforms over what the nightly fetched into
-- specimen_observation_load (schema/061). Three of the views are definitions
-- of tables stored in schema/061 (specimen_observation_definition,
-- specimen_observation_link_definition and
-- specimen_observation_unlinked_definition), with a *_stale view each that
-- lists where a table disagrees with its definition. Pages read the tables;
-- src/refresh-specimen-observations.ts keeps them level. The views between
-- them (candidate, field_link) read the stored observations, as
-- observation_current_locality reads the stored place (schema/108).
--
-- Like observation_current_fields (schema/105), the first view is the
-- accepted DuckDB-flavoured seam (ADR 0001): json_transform and the typed
-- struct lists it returns would be spelled differently on Postgres.

-- The observations that are current, one row for each field of the list that
-- an observation carries. An observation is current when the latest completed
-- run for its field returned it: every run is a full fetch of one field, so an
-- observation that is no longer returned has been deleted, or no longer
-- carries the field. The value is trimmed, never otherwise changed: a leading
-- E is part of a field number (docs/field-number-history.md). The characters
-- trimmed are a space, tab, newline, return, form feed and the no-break space,
-- the same as cleanSpecimenNumber (src/sync-specimen-observations.ts).
CREATE VIEW specimen_observation_definition AS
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

-- Every specimen an observation's value could be, and whether the observation
-- passes the tests that let it link. The rules, in order:
--   1. A value that equals a museum catalog number is that specimen's. No
--      other rule is tried for it.
--   2. Otherwise a value that equals a specimen's field number links when the
--      observer is a collector of the specimen's sample, or when the field
--      has an atlas, bare numbers link in it, and the specimen's sample is in
--      that atlas. A value that starts with a known museum prefix
--      (museum_catalog_prefix), in any field, is tried with the prefix taken
--      off, so BCBA_2459707 is tried as 2459707 before Ecdysis has reported
--      the catalog number; only a specimen of that prefix's atlas counts
--      (museum_catalog_prefix.atlas_code), and the tests then apply within it.
-- matched_by says which test passed, and is NULL where none did. The several
-- specimens a number can name are settled in specimen_observation_field_link.
CREATE VIEW specimen_observation_candidate AS
WITH o AS (
  SELECT so.*,
         CASE WHEN p.prefix IS NOT NULL THEN substr(so.value, length(p.prefix) + 1) ELSE so.value END AS number_tried,
         p.atlas_code AS prefix_atlas_code
  FROM specimen_observation so
  LEFT JOIN museum_catalog_prefix p
    ON starts_with(so.value, p.prefix) AND length(so.value) > length(p.prefix)
)
SELECT o.inat_id, o.field_id, scn.specimen_id, 'catalog number' AS matched_by
FROM o
JOIN specimen_catalog_number scn ON scn.catalog_number = o.value
UNION ALL
SELECT o.inat_id, o.field_id, sp.entity_id AS specimen_id,
       CASE
         WHEN EXISTS (
           SELECT 1
           FROM sample_collector sc
           JOIN inat_account ia ON ia.person_id = sc.person_id
           WHERE sc.sample_id = sp.sample_id AND ia.inat_user_id = o.observer_inat_id)
           THEN 'collector'
         WHEN o.bare_number_links_in_atlas AND EXISTS (
           SELECT 1
           FROM sample_atlas sa
           JOIN program pr ON pr.entity_id = sa.atlas_id
           WHERE sa.sample_id = sp.sample_id AND pr.code = o.atlas_code)
           THEN 'atlas'
       END AS matched_by
FROM o
JOIN specimen sp ON sp.field_number = o.number_tried
-- A prefix names its museum's atlas, and the number is only that atlas's: BC
-- and Washington can both have a specimen numbered 2459707, and BCBA_2459707
-- is the first.
 AND (o.prefix_atlas_code IS NULL OR EXISTS (
        SELECT 1
        FROM sample_atlas sa
        JOIN program pr ON pr.entity_id = sa.atlas_id
        WHERE sa.sample_id = sp.sample_id AND pr.code = o.prefix_atlas_code))
WHERE NOT EXISTS (SELECT 1 FROM specimen_catalog_number c WHERE c.catalog_number = o.value);

-- What each field of an observation says: the specimen its value names, where
-- exactly one of the specimens that value could be passes the tests. A number
-- that names several specimens links only when exactly one passes.
CREATE VIEW specimen_observation_field_link AS
SELECT specimen_id, inat_id, field_id, matched_by
FROM (
  SELECT c.*, count(*) OVER (PARTITION BY c.inat_id, c.field_id) AS passing
  FROM specimen_observation_candidate c
  WHERE c.matched_by IS NOT NULL
) passed
WHERE passing = 1;

-- The links: each observation to the specimen it shows, one row for each
-- observation and specimen. An observation with two fields that name the same
-- specimen is one link, through the field with the lowest id. One whose fields
-- name different specimens links to none: nothing says which is right, and
-- specimen_observation_unlinked lists it. One specimen can have many
-- observations.
CREATE VIEW specimen_observation_link_definition AS
SELECT specimen_id, inat_id, field_id, matched_by
FROM (
  SELECT f.*,
         row_number() OVER (PARTITION BY f.inat_id, f.specimen_id ORDER BY f.field_id) AS rn
  FROM specimen_observation_field_link f
  JOIN (
    SELECT inat_id, count(DISTINCT specimen_id) AS specimens
    FROM specimen_observation_field_link
    GROUP BY inat_id
  ) n ON n.inat_id = f.inat_id
  WHERE n.specimens = 1
) ranked
WHERE rn = 1;

-- The observations that link to no specimen, each with the reason, so that
-- staff can tell the volunteer what to correct on iNaturalist. An observation
-- from a field with no atlas is listed only when its observer has an
-- inat_account: other collections use that field too, and their observations
-- are not ours to list.
CREATE VIEW specimen_observation_unlinked_definition AS
SELECT o.inat_id, o.field_id, o.field_name, o.value, o.observer_inat_id, o.observer_login, o.observed_on,
       CASE
         WHEN (SELECT count(DISTINCT fl.specimen_id) FROM specimen_observation_field_link fl WHERE fl.inat_id = o.inat_id) > 1
           THEN 'its fields name different specimens'
         WHEN coalesce(c.candidates, 0) = 0 THEN 'matches no specimen'
         WHEN c.passing = 0 THEN 'matches without passing the tests'
         ELSE 'matches several specimens with no way to choose'
       END AS reason
FROM specimen_observation o
LEFT JOIN (
  SELECT inat_id, field_id, count(*) AS candidates, count(matched_by) AS passing
  FROM specimen_observation_candidate
  GROUP BY inat_id, field_id
) c ON c.inat_id = o.inat_id AND c.field_id = o.field_id
WHERE NOT EXISTS (SELECT 1 FROM specimen_observation_link l WHERE l.inat_id = o.inat_id)
  AND (o.atlas_code IS NOT NULL
       OR EXISTS (SELECT 1 FROM inat_account ia WHERE ia.inat_user_id = o.observer_inat_id));

-- Where each stored table disagrees with its definition (beeline-l58q.1), as
-- observation_field_stale does (schema/105): the ids of the observations whose
-- rows are missing, extra or different. Compared with EXCEPT, so column order
-- matters. Empty after every refresh; the tests assert it after a fetch and
-- after the nightly's refresh, and it is not empty when an input changes and
-- nothing has refreshed.
CREATE VIEW specimen_observation_stale AS
SELECT inat_id FROM (
  SELECT * FROM specimen_observation_definition
  EXCEPT
  SELECT * FROM specimen_observation
) missing
UNION
SELECT inat_id FROM (
  SELECT * FROM specimen_observation
  EXCEPT
  SELECT * FROM specimen_observation_definition
) extra;

CREATE VIEW specimen_observation_link_stale AS
SELECT inat_id FROM (
  SELECT * FROM specimen_observation_link_definition
  EXCEPT
  SELECT * FROM specimen_observation_link
) missing
UNION
SELECT inat_id FROM (
  SELECT * FROM specimen_observation_link
  EXCEPT
  SELECT * FROM specimen_observation_link_definition
) extra;

CREATE VIEW specimen_observation_unlinked_stale AS
SELECT inat_id FROM (
  SELECT * FROM specimen_observation_unlinked_definition
  EXCEPT
  SELECT * FROM specimen_observation_unlinked
) missing
UNION
SELECT inat_id FROM (
  SELECT * FROM specimen_observation_unlinked
  EXCEPT
  SELECT * FROM specimen_observation_unlinked_definition
) extra;

COMMENT ON VIEW specimen_observation_definition IS 'The definition of the stored table specimen_observation: the iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date, the photos, the taxon iNaturalist gave the observation and, where it is not obscured, its point. Current means the latest completed run for the field returned it, and each field reads the load its own run recorded. Read the table, not this view.';
COMMENT ON VIEW specimen_observation_candidate IS 'Each specimen an observation''s value could name, and which test it passed: catalog number (the value is the museum''s number), collector (the observer collected the specimen''s sample) or atlas (the field''s atlas holds the specimen''s sample and bare numbers link there), NULL where it passed none. A value with a known museum prefix and no catalog number yet is tried without the prefix, against the specimens of that prefix''s atlas only. Reads the stored specimen_observation. specimen_observation_field_link settles the cases with several.';
COMMENT ON VIEW specimen_observation_field_link IS 'The specimen each field of each current observation names: where a number names several specimens, only when exactly one passes the tests. specimen_observation_link_definition joins an observation''s fields.';
COMMENT ON VIEW specimen_observation_link_definition IS 'The definition of the stored table specimen_observation_link: the specimen each current observation shows, one row for each observation and specimen. An observation whose fields name different specimens has none. Read the table, not this view.';
COMMENT ON VIEW specimen_observation_unlinked_definition IS 'The definition of the stored table specimen_observation_unlinked: the current observations that link to no specimen, with the reason. Observations from the shared Catalog Number field are listed only when the observer has an inat_account. Reads the stored links. Read the table, not this view.';
COMMENT ON VIEW specimen_observation_stale IS 'The observations whose row in specimen_observation is missing, extra or different from specimen_observation_definition: the table was not refreshed after an input changed. Empty after every refresh.';
COMMENT ON VIEW specimen_observation_link_stale IS 'The observations whose rows in specimen_observation_link differ from specimen_observation_link_definition. Empty after every refresh; not empty when a collector, catalog number, atlas or account changed since.';
COMMENT ON VIEW specimen_observation_unlinked_stale IS 'The observations whose rows in specimen_observation_unlinked differ from specimen_observation_unlinked_definition. Empty after every refresh.';
