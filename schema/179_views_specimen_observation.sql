-- Matching the iNaturalist photos of pinned specimens to their specimens
-- (beeline-l58q). Pure transforms over what the nightly fetched into
-- specimen_observation_load (schema/061): nothing here is stored, so a change
-- to a rule changes every link at once and a deleted observation drops out by
-- not being returned.
--
-- Like observation_current_fields (schema/105), the first view is the
-- accepted DuckDB-flavoured seam (ADR 0001): json_transform and the typed
-- struct lists it returns would be spelled differently on Postgres.

-- The observations that are current, one row for each field of the list that
-- an observation carries. An observation is current when the latest completed
-- run for its field returned it: every run is a full fetch of one field, so an
-- observation that is no longer returned has been deleted, or no longer
-- carries the field. The value is trimmed, never otherwise changed: a leading
-- E is part of a field number (docs/field-number-history.md).
CREATE VIEW specimen_observation AS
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
latest_load AS (
  SELECT inat_id,
         json_transform(content, '{
           "uuid": "VARCHAR",
           "observed_on": "VARCHAR",
           "user": {"id": "JSON", "login": "VARCHAR"},
           "ofvs": [{"field_id": "BIGINT", "value": "VARCHAR"}],
           "photos": [{"id": "BIGINT", "url": "VARCHAR", "license_code": "VARCHAR", "attribution": "VARCHAR"}]
         }') AS j
  FROM (
    SELECT l.*, row_number() OVER (PARTITION BY inat_id ORDER BY fetched_at DESC, entity_id DESC) AS rn
    FROM specimen_observation_load l
    WHERE l.inat_id IN (SELECT inat_id FROM specimen_observation_seen)
  ) ranked
  WHERE rn = 1
),
valued AS (
  SELECT inat_id, j, unnest(j.ofvs) AS ofv FROM latest_load
)
SELECT v.inat_id,
       f.field_id,
       f.field_name,
       f.atlas_code,
       f.museum_prefix,
       f.bare_number_links_in_atlas,
       regexp_replace(coalesce(v.ofv.value, ''), '^[\s\x{00A0}]+|[\s\x{00A0}]+$', '', 'g') AS value,
       CAST(v.j.user.id AS BIGINT)                                                       AS observer_inat_id,
       v.j.user.login                                                                    AS observer_login,
       CAST(v.j.observed_on AS DATE)                                                     AS observed_on,
       v.j.uuid                                                                          AS uuid,
       v.j.photos                                                                        AS photos
FROM valued v
JOIN specimen_number_field f ON f.field_id = v.ofv.field_id
JOIN latest_run lr ON lr.field_id = f.field_id
JOIN specimen_observation_seen s ON s.sync_run_id = lr.run_id AND s.inat_id = v.inat_id;

-- Every specimen an observation's value could be, and whether the observation
-- passes the tests that let it link. The rules, in order:
--   1. A value that equals a museum catalog number is that specimen's. No
--      other rule is tried for it.
--   2. Otherwise a value that equals a specimen's field number links when the
--      observer is a collector of the specimen's sample, or when the field
--      has an atlas, bare numbers link in it, and the specimen's sample is in
--      that atlas. Where the field names an atlas, its museum's prefix is
--      taken off first, so WSDA_2303966 is tried as 2303966.
-- matched_by says which test passed, and is NULL where none did. The several
-- specimens a number can name are settled in specimen_observation_link.
CREATE VIEW specimen_observation_candidate AS
WITH o AS (
  SELECT *,
         CASE WHEN museum_prefix IS NOT NULL AND starts_with(value, museum_prefix) AND length(value) > length(museum_prefix)
              THEN substr(value, length(museum_prefix) + 1)
              ELSE value END AS number_tried
  FROM specimen_observation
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
WHERE NOT EXISTS (SELECT 1 FROM specimen_catalog_number c WHERE c.catalog_number = o.value);

-- The links: each observation to the specimen it shows. A number that names
-- several specimens links only when exactly one of them passes the tests. One
-- specimen can have many observations.
CREATE VIEW specimen_observation_link AS
SELECT specimen_id, inat_id, field_id, matched_by
FROM (
  SELECT c.*, count(*) OVER (PARTITION BY c.inat_id, c.field_id) AS passing
  FROM specimen_observation_candidate c
  WHERE c.matched_by IS NOT NULL
) passed
WHERE passing = 1;

-- The observations that link to no specimen, each with the reason, so that
-- staff can tell the volunteer what to correct on iNaturalist.
CREATE VIEW specimen_observation_unlinked AS
SELECT o.inat_id, o.field_id, o.field_name, o.value, o.observer_inat_id, o.observer_login, o.observed_on,
       CASE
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
WHERE NOT EXISTS (SELECT 1 FROM specimen_observation_link l WHERE l.inat_id = o.inat_id);

COMMENT ON VIEW specimen_observation IS 'The iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date and the photos with their licences and credits. Current means the latest completed run for the field returned it. One row per observation and field.';
COMMENT ON VIEW specimen_observation_candidate IS 'Each specimen an observation''s value could name, and which test it passed: catalog number (the value is the museum''s number), collector (the observer collected the specimen''s sample) or atlas (the field''s atlas holds the specimen''s sample and bare numbers link there), NULL where it passed none. specimen_observation_link settles the cases with several.';
COMMENT ON VIEW specimen_observation_link IS 'The specimen each current observation shows, and how it matched. A number that names several specimens links only when exactly one passes. One specimen can have several observations.';
COMMENT ON VIEW specimen_observation_unlinked IS 'The current observations that link to no specimen, with the reason: matches no specimen, matches without passing the tests, or matches several specimens with no way to choose. The fix is to correct the number on iNaturalist; nothing in Beeline overrides a match.';
