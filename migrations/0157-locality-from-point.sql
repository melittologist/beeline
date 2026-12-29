-- Migration for schema/174_view_locality_from_point.sql (beeline-pimo): an unprinted sample of an active season whose
-- observation names no usable place takes the name Beeline gives its coordinates. Only the view, and the comment on the view that said such
-- a sample stays without a locality. No sample is changed here: the first nightly after the deploy, or a check of
-- iNaturalist before it, gives the names and records each in the sample's history.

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

COMMENT ON VIEW observation_current_locality IS 'The definition of observation_locality (schema/065), which stores its result, so read that, not this: the locality a sample minted from an observation carries: the first comma-separated component of its (private-preferred) place_guess that reads like a place name, however long. A component too long for a label is taken as written and flagged by qc_rule_locality_format; an observation with no usable component is absent here, and the unprinted sample it mints takes, in an active season, the name Beeline gives its coordinates (sample_locality_from_point, beeline-pimo), or blocks as missing_required_field until there is one. Either is the volunteer''s to fix upstream on iNaturalist, as SOP, and an unprinted sample follows its observation, so the fix arrives on the next promotion (beeline-kza).';
