-- Promote current observation state onto linked samples: geoprivacy flags
-- and believed-true locations. A pure function of observation_field and the
-- existing model — idempotent, meant to re-run after every sync.
--
-- THIRD of three steps, and the order is the point (beeline-oyq).
-- ingest/harvest-inat-accounts.sql runs first, so that minting can resolve an
-- observer to a person; ingest/mint-samples.sql runs second and sets
-- inat_observation_id on the samples it creates and free-links; and this file
-- keys on that column, so a sample minted on this pass gets its coordinates
-- on this pass. src/promote-observations.ts runs all three in one
-- transaction.

-- ── Geoprivacy flags ─────────────────────────────────────────────────────
-- The observation is the source of truth for its own privacy state, in both
-- directions: newly obscured samples gain a flag, un-obscured ones lose it.
-- iNat sends taxon_geoprivacy as the explicit string 'open' (not only null);
-- the sample vocabulary is obscured/private/NULL.
--
-- Only rows whose flags actually differ: rewriting all ~63k linked samples
-- every pass cost 3.6 s of a 6.3 s promotion on the dev store, and every row
-- written is a row a concurrent small writer can lose a conflict on
-- (beeline-lpx) — which matters now that binding an observer on the
-- unclaimed screen runs this file from a request (beeline-e85). Which rows
-- differ is sample_geoprivacy_stale (schema/105), stated once there and
-- asserted empty after this runs, as the elevation statement below reads
-- sample_elevation_stale (beeline-ni5m.8).
UPDATE sample SET
  geoprivacy       = st.observation_geoprivacy,
  taxon_geoprivacy = st.observation_taxon_geoprivacy
FROM sample_geoprivacy_stale st
WHERE sample.entity_id = st.sample_id;

-- ── Location candidates ──────────────────────────────────────────────────
-- Trust is evidenced by the PRESENCE of private coordinates in the
-- projection: viewer_trusted_by_observer signals only personal trust, and
-- project-level trust delivers private_geojson with that flag false. An
-- unobscured observation's public coordinates are true by definition.
-- Obscured without private coordinates yields no candidate — deliberately
-- shifted pairs never enter the sample layer, so existing believed-true
-- rows (legacy private-preferred ingestion) are left untouched.
-- The rule itself is observation_location (schema/105), so the sample page
-- and the override's diverged view read what promotion writes.
CREATE OR REPLACE TEMP TABLE observation_location_candidate AS
SELECT s.entity_id AS sample_id, ol.source, ol.latitude, ol.longitude, ol.coordinate_uncertainty_m
FROM sample s
JOIN observation_location ol ON ol.inat_id = s.inat_observation_id;

-- Upgrade in place. positional_accuracy describes the true location even on
-- obscured records, so it accompanies both sources. Coordinates move here
-- and the elevation stays where it was — which is exactly what makes the row
-- stale, and the next statement is what notices.
--
-- Not on a sample whose labels are on paper (printed_sample, schema/101):
-- once printed, the coordinates are what the label says about where the
-- bees were collected, and an iNaturalist edit to them is a divergence from
-- the label to show a person (beeline-1kb.17), not a value to take (Andony,
-- 2026-09-11; Peter, 2026-09-14). The uncertainty and source hold with them,
-- since they describe the same point. That covers every legacy sample too,
-- which is deliberate: 46 of the 55 coordinate edits measured on printed
-- samples in a fortnight were iNaturalist's full-precision copy of the same
-- point replacing the import's rounded one, none moving more than 58 m, and
-- nothing is lost by keeping the rounded one that printed. The INSERT below
-- for a sample with no location row at all is not guarded: a label that
-- printed no coordinates is contradicted by none. And not on a sample whose
-- coordinates a staff member has set (sample_location_override,
-- beeline-942): the person outranks the observation, and the override is
-- re-applied after this file runs, as the locality one is.
--
-- The one exception to the printed rule: an imported point that is a
-- stand-in iNaturalist published to hide the real one
-- (sample_location_standin, schema/106). Its label is wrong and stays
-- wrong, but the record takes the true point (Arthur, 2026-10-14,
-- beeline-b34). Once it has, the sample is printed like any other and stops
-- following the observation.
UPDATE sample_location SET
  latitude = c.latitude,
  longitude = c.longitude,
  coordinate_uncertainty_m = c.coordinate_uncertainty_m,
  source = c.source
FROM observation_location_candidate c
WHERE sample_location.sample_id = c.sample_id
  AND (NOT EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = c.sample_id)
       OR EXISTS (SELECT 1 FROM sample_location_standin st WHERE st.sample_id = c.sample_id))
  AND NOT EXISTS (SELECT 1 FROM sample_location_override o WHERE o.sample_id = c.sample_id);

-- Drop every elevation the move left behind, so the row says "unknown"
-- rather than something confident about a place it was not read at, and
-- awaits re-derivation (beeline-bqz). The predicate is sample_elevation_stale
-- itself (schema/170) — the tolerance is stated once, there, and this and the
-- derive job read the same definition of "moved enough to matter". A writer
-- that skips this statement is not silently wrong any more, only late: the
-- derive job's pending set is the same view (beeline-x5c).
UPDATE sample_location SET
  elevation_m = NULL, elevation_source_id = NULL,
  elevation_latitude = NULL, elevation_longitude = NULL
WHERE sample_id IN (SELECT sample_id FROM sample_elevation_stale);

INSERT INTO sample_location (sample_id, latitude, longitude,
                             coordinate_uncertainty_m, source)
SELECT c.sample_id, c.latitude, c.longitude, c.coordinate_uncertainty_m, c.source
FROM observation_location_candidate c
LEFT JOIN sample_location loc ON loc.sample_id = c.sample_id
WHERE loc.sample_id IS NULL;

-- A sample carrying the name Beeline gave its old point loses it as the point
-- moves (sample_locality_from_point, schema/174, beeline-pimo): minting gave
-- it that name before the coordinates above changed. It has no locality, so
-- cannot print, until src/derive-locality.ts names the new point, which the
-- nightly and "Check iNaturalist now" both do next.
UPDATE sample SET locality = point.locality
FROM sample_locality_from_point point
WHERE sample.entity_id = point.sample_id
  AND sample.locality IS DISTINCT FROM point.locality;
