-- Where iNaturalist names no place, an unprinted sample takes the name Beeline
-- gives its coordinates (Peter, 2026-11-04, beeline-pimo).
--
-- An unprinted sample's locality follows its observation (ingest/mint-samples.sql):
-- the first usable part of place_guess. "Wheeler County, US-OR, US" has none, so
-- the sample had no locality and was held from printing, with a name for its
-- point (schema/172) already waiting for somebody to click. Now it takes that
-- name, here Clarno. Nothing a volunteer wrote is replaced. A place_guess whose
-- name is too long for a label is a different case, since there the volunteer
-- did name the place: it is still minted as written and flagged, until Andony
-- says what should happen to it.
--
-- The volunteer keeps both ways to change it: a place_guess with a usable name
-- wins on the next promotion, and choosing another name in the place editor
-- writes the sample overlay, which stands over both. A printed sample is not
-- here, since its locality is what its labels say. Neither is one whose
-- observation is no longer a collection record (observation_sample_candidate,
-- schema/108): a volunteer who sets the count back to zero is reworking it.
-- A sample with no locality is given one only while its season is active
-- (Peter, 2026-12-29): the point is to let it print, and a settled sample
-- prints only when staff release it. A sample given its name in time is still
-- here after its season settles, since it has a locality, and so keeps it.
--
-- The locality is NULL where Beeline has no name for the point yet: a sample
-- made tonight, or one whose point has just moved. Those rows are kept because
-- src/derive-locality.ts must know that such a sample's locality is Beeline's
-- own or nothing, never a name a person used for the place.
--
-- The exclusions are outer joins, not NOT EXISTS. With NOT EXISTS, DuckDB
-- 2.0.1 failed with an internal error, which closes the store for the whole
-- process, on any query that joined this view to printed_sample.
CREATE VIEW sample_locality_from_point AS
SELECT s.entity_id AS sample_id, sug.locality
FROM sample s
JOIN observation_sample_candidate c ON c.inat_id = s.inat_observation_id
LEFT JOIN observation_locality ol ON ol.inat_id = s.inat_observation_id
LEFT JOIN sample_locality_suggestion_current sug ON sug.sample_id = s.entity_id
LEFT JOIN printed_sample ps ON ps.sample_id = s.entity_id
LEFT JOIN sample_locality_override o ON o.sample_id = s.entity_id
LEFT JOIN settled_sample settled ON settled.sample_id = s.entity_id
WHERE ol.locality IS NULL AND ps.sample_id IS NULL AND o.sample_id IS NULL
  AND (settled.sample_id IS NULL OR s.locality IS NOT NULL);
COMMENT ON VIEW sample_locality_from_point IS 'Unprinted samples whose observation is a collection record but names no usable place, and whose locality no person set, except a sample of a settled season that has no locality, beside the name Beeline gives their coordinates (NULL until the point is named), which is the locality they carry (beeline-pimo). Read by the rule that makes a locality follow its observation (ingest/mint-samples.sql), and applied again once localities are named (src/derive-locality.ts).';
