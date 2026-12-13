-- Migration for schema/061_specimen_observation.sql and schema/180_views_specimen_observation.sql (beeline-l58q.1): the
-- list of iNaturalist observation fields in which a volunteer writes a specimen's number, the museum catalog prefixes,
-- the tables the nightly fetches those observations into, the tables that store what is matched from them, and the views
-- that define the matching. The tables are new and empty until the nightly fills them. The comment on sync_run.source is
-- corrected to name the new kind of run.

COMMENT ON COLUMN sync_run.source IS 'What the run fetched: an iNat project id (provenance only, never atlas assignment, which is geographic), observation-ids for a run that asked for particular observations (fetched_by_id), or specimen-field:<field id> for the nightly fetch of the observations carrying one of the specimen-number fields (specimen_number_field, schema/061). A specimen-field run covers no project: its observations are not samples, deletion detection (qc_rule_observation_missing_upstream) never reads them, and no project watermark is read from them.';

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
  PRIMARY KEY (inat_id, field_id)
);
COMMENT ON TABLE specimen_observation IS 'The iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date and the photos with their licences and credits. One row per observation and field. The stored form of specimen_observation_definition (schema/180), refreshed by every specimen-field run and at the end of the nightly; specimen_observation_stale lists any disagreement. Current means the latest completed run for the field returned it.';
COMMENT ON COLUMN specimen_observation.value IS 'What the volunteer wrote in the field, trimmed of a space, tab, newline, return, form feed and the no-break space and otherwise as written: a leading E is part of a field number.';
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
           "photos": [{"id": "BIGINT", "url": "VARCHAR", "license_code": "VARCHAR", "attribution": "VARCHAR"}]
         }') AS j,
         lr.field_id AS run_field_id
  FROM latest_run lr
  JOIN specimen_observation_seen s ON s.sync_run_id = lr.run_id
  JOIN specimen_observation_load l ON l.entity_id = s.load_id
),
valued AS (
  SELECT inat_id, j, run_field_id, unnest(j.ofvs) AS ofv FROM read
)
SELECT inat_id, field_id, field_name, atlas_code, bare_number_links_in_atlas, value, observer_inat_id, observer_login,
       observed_on, uuid, photos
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

COMMENT ON VIEW specimen_observation_definition IS 'The definition of the stored table specimen_observation: the iNaturalist observations of pinned specimens that are current, with the cleaned value of each specimen-number field they carry (specimen_number_field), the observer, the date and the photos. Current means the latest completed run for the field returned it, and each field reads the load its own run recorded. Read the table, not this view.';
COMMENT ON VIEW specimen_observation_candidate IS 'Each specimen an observation''s value could name, and which test it passed: catalog number (the value is the museum''s number), collector (the observer collected the specimen''s sample) or atlas (the field''s atlas holds the specimen''s sample and bare numbers link there), NULL where it passed none. A value with a known museum prefix and no catalog number yet is tried without the prefix, against the specimens of that prefix''s atlas only. Reads the stored specimen_observation. specimen_observation_field_link settles the cases with several.';
COMMENT ON VIEW specimen_observation_field_link IS 'The specimen each field of each current observation names: where a number names several specimens, only when exactly one passes the tests. specimen_observation_link_definition joins an observation''s fields.';
COMMENT ON VIEW specimen_observation_link_definition IS 'The definition of the stored table specimen_observation_link: the specimen each current observation shows, one row for each observation and specimen. An observation whose fields name different specimens has none. Read the table, not this view.';
COMMENT ON VIEW specimen_observation_unlinked_definition IS 'The definition of the stored table specimen_observation_unlinked: the current observations that link to no specimen, with the reason. Observations from the shared Catalog Number field are listed only when the observer has an inat_account. Reads the stored links. Read the table, not this view.';
COMMENT ON VIEW specimen_observation_stale IS 'The observations whose row in specimen_observation is missing, extra or different from specimen_observation_definition: the table was not refreshed after an input changed. Empty after every refresh.';
COMMENT ON VIEW specimen_observation_link_stale IS 'The observations whose rows in specimen_observation_link differ from specimen_observation_link_definition. Empty after every refresh; not empty when a collector, catalog number, atlas or account changed since.';
COMMENT ON VIEW specimen_observation_unlinked_stale IS 'The observations whose rows in specimen_observation_unlinked differ from specimen_observation_unlinked_definition. Empty after every refresh.';
