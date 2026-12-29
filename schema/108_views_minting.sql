-- Turning an observation into a sample (beeline-oyq).
--
-- Until this file existed, ingest/promote-observations.sql started every join
-- from a sample that already existed, so observation promotion was a
-- provenance UPGRADE on records the legacy Mongo dump had already supplied
-- and never a source of records. An observation with no matching legacy row
-- was synced, shredded into observation_field, and stopped there — 6,105 of
-- them on the dev store, 1,625 of those in the open season against 4,480 in
-- settled ones, the newest five days old. At cutover the legacy
-- import freezes and iNaturalist becomes the only entry point, so a season
-- collected after the freeze would have been invisible end to end rather
-- than visibly broken.
--
-- Everything here is a view because the reconcile has several readers that
-- must agree: ingest/mint-samples.sql writes from it, beeline-e85's unclaimed
-- screen reads the residue, and the alarms below are how "the tie-break never
-- had to fire" stays checkable rather than assumed.

-- ── The street-suffix predicate, stated once ─────────────────────────────
-- observation_current_locality below uses it to pick a locality that does not exist
-- yet. Until 2026-10-31 qc_rule_locality_format (schema/120) also judged a
-- locality a sample already carries by it, and it was put here so the two
-- would not drift apart; that rule no longer treats a volunteer's street
-- address as a fault (Andony, relayed by Peter), so this is the one reader.
--
-- A MACRO rather than the one-row view elevation_derivation_limit uses
-- (schema/170), and the difference is that this constant is a REGEX. DuckDB
-- compiles a regex once when the pattern is a literal and once PER ROW when
-- it is anything else, and a scalar subquery over a one-row view is anything
-- else: reading the pattern that way cost 1.1 s over the dev store's 67,304
-- localities against 17 ms for the same predicate spelled inline — 60x, on
-- the query ADR 0001 already calls the dominant cost of every QC read in the
-- app. A threshold does not care (nothing is compiled), which is why the
-- view is right there and wrong here. So this is ADR 0001's third named
-- exception, on the same predicate as the second and measured the same way
-- (beeline-5bm); the Postgres port is one IMMUTABLE SQL function, written
-- beside the regexp_matches rewrite that predicate already needs.
--
-- COMMENT ON does not reach a macro, so the documentation is this block.
--
-- WHERE the word sits is half the predicate (beeline-4dt). Standing alone
-- between spaces is not enough: `st` is also Saint and the abbreviation for
-- State, so the inherited rule told 168 samples that "St Helens" — a town in
-- Columbia County — looked like a street address, and told another ~70 the
-- same about "Cottonwood Canyon St Prk". That is the one kind of QC finding
-- that actively damages data: the only way to satisfy it is to write the
-- locality wrongly. `lane` and `county` collide the same way ("Lane Creek",
-- "Mike Miller County Park").
--
-- A Saint or a State precedes the rest of the name; a Street ENDS it. So the
-- word must be the last one in its comma-separated phrase, give or take a
-- trailing directional ("Vista Ave SE") or road number ("BLM Rd 39-6-36") —
-- which is a fact about English addresses rather than a word list, and so
-- cannot rot the way a list of exemptions would. Measured over all 67,304
-- localities in the dev store: 310 samples lose the street flag, 283 of them
-- correctly (Saint 198, State ~70, Lane/County the rest) and 27 wrongly, all
-- of them backcountry road references with the number in the middle
-- ("Summit Rd NF 2630") rather than a residential address; 210 samples go
-- entirely clean, of which 12 are those road references. Every one of those
-- counts is in the settled seasons — the open season has 6 locality findings
-- and no street ones at all, so this is residue rather than live practice.
--
-- This is a deliberate divergence from the reference implementation, which
-- has the same false positive and has had it for years
-- (docs/reference-implementation.md).
--
-- The pattern requires each word to stand alone between spaces, and its
-- reader is expected to have normalised the text the way qc_rule_locality_format
-- does — lowercased, periods to spaces, commas isolated as their own token,
-- wrapped in spaces. The comma is kept because it ends a phrase the way the
-- end of the string does: "NW Harrison Blvd, Corvallis" is an address, and
-- the reference's own unit test says so.
-- regexp_matches is one of ADR 0001's two named dialect exceptions.
CREATE MACRO locality_street_suffix_pattern() AS
  concat(' (road|rd|street|str|st|avenue|ave|av|drive|dr|boulevard|blvd|court|ct|lane|ln|county)',
         '( +((ne|nw|se|sw|n|s|e|w)|[^ ]*[0-9][^ ]*))* *(,|$)');

-- ── The locality a minted sample carries ─────────────────────────────────
-- place_guess is not raw geocoder output to be discarded: shaping it is part
-- of the volunteer's collecting workflow, and the reference implementation
-- reads it as the designed input to locality
-- (OccurrenceService.parseLocalityFromPlaceGuess). That rule produced the
-- corpus we have — of 45,906 linked samples whose place_guess has three
-- parts, 38,212 carry exactly its first component.
--
-- This is NOT that rule. The reference takes component 1 only when there are
-- EXACTLY three and otherwise wraps the whole string in quotes, which refuses
-- two shapes that are not dirty data at all: a hand-typed place name with no
-- commas ('Steigerwald NWR'), and a four-part guess whose second component is
-- the town ('Peckham Rd, Wilder, ID, US' -> 'Wilder'). Measured over the
-- samples a first minting pass creates, split at the 1 March line schema/102
-- drew at the time: the reference rule yields a usable locality for 24% of
-- the settled seasons and 68% of the open one; this rule yields 66% (596 of 903)
-- and 86% (445 of 518).
--
-- So: the FIRST comma-separated component that reads like a place name.
-- Each clause was measured against the corpus rather than supposed —
--
--   2+ characters      and no upper bound, which there used to be (18, the
--                      label's). A place name too long for a label
--                      ('Deception Creek Trail', 21) is now minted as written
--                      and flagged by qc_rule_locality_format, where the cap
--                      made the rule skip to whatever came next: for 113
--                      observations that was a postal town, 12.3 km from the
--                      trail in the Deception Creek case and outside the
--                      national forest or park in others (beeline-kza). The
--                      flag is clearable only because an unprinted sample's
--                      locality follows its observation (ingest/mint-samples.
--                      sql): the volunteer shortens the name on iNaturalist
--                      and the next promotion carries it. The cost is the
--                      urban cases, where the substitute town was right —
--                      9 of the 10 minted samples that had one ('Linn Haven
--                      Apartments' became Sweet Home) — which now ask the
--                      volunteer too.
--   no street suffix   the shared pattern above, applied to the component
--                      rather than to the whole guess — which is what the
--                      pattern's comma anchor already means, so the two
--                      readers ask the same question at their own grain.
--   no postcode        a run of five digits, a Canadian postcode
--                      ('BC V0H 1T5') or a Google plus code ('MGF8+RH'), none
--                      of which names a place a person can read.
--   no house number    a component starting with a digit: '3334 NW Covey
--                      Run' carries no listed suffix and would otherwise
--                      pass at 17 characters.
--   not administrative a component naming a state, a country or the county
--                      it sits in is not a locality. Data-driven off
--                      atlas_region plus the country spellings place_guess
--                      actually writes, and off the observation's OWN
--                      country, state and county names — which is what lets
--                      'Oregon' be a locality in Wisconsin and not in
--                      Oregon. The county half is stated here rather than
--                      left to `county` in the word list, which only ever
--                      caught the long spelling (beeline-bev): 'Deschutes
--                      Co.' walked straight through, and since the rule
--                      takes the FIRST usable component it beat the town
--                      sitting right behind it — 583 observations read
--                      'Deschutes Co.' where the guess also said 'Bend'.
--                      116 more carry a bare county and nothing else and so
--                      now get no locality at all, which is the documented
--                      outcome for a guess too coarse to use. The immediate
--                      cause was beeline-4dt: 'Lane Co.' had been refused by
--                      the accident of `lane` being a street suffix, and the
--                      anchor takes that accident away.
--
--                      The county is matched ONLY with 'County', 'Co' or
--                      'Co.' after it, and never bare — which is the one
--                      place this clause is deliberately weaker than the
--                      state and country clauses beside it. A county is
--                      routinely named after its own seat, and iNaturalist
--                      writes plain 'City, State, Country', so a bare
--                      component equal to the county name is nearly always
--                      the CITY: over the corpus 1,304 observations have
--                      one, and they are Hood River (258), Yakima (249),
--                      Nanaimo (128), Walla Walla (53), Spokane (41),
--                      Tillamook, Boise, Union, Toronto, Los Angeles. About
--                      200 are genuinely coarse — the BC regional districts
--                      ('Cariboo', 'Capital'), which is all their guess
--                      offers anyway. Matching bare would take the locality
--                      off all 1,304 to reach those 200. A state's name is
--                      not a town in that same state, which is why the
--                      clause above it can afford the exact match.
--
-- The administrative clause is why this is not a pure string function: 1,620
-- of the 1,624 two- and three-letter components in the corpus are state or
-- country codes ('US' 615, 'OR' 362, 'USA' 250). The three that are not are
-- real ('Bly', 'TFO', 'Mae'), which is the argument for a lookup rather than
-- a blanket length floor that would refuse them.
--
-- What it refuses is genuinely coarse and belongs to the volunteer, who fixes
-- it upstream on iNaturalist where the next sync collects it: over the 2026
-- mint set the refusals are state-only ('Oregon, US', 25), county-only
-- ('Linn County, US-OR, US', 8) and country-only ('United States', 2). It
-- used to refuse 'St Helens, OR, US' as well — beeline-4dt's inherited
-- defect and never this rule's — which cost six of the 1,421 minted samples
-- a locality they should have had. The anchored pattern gives it back, and
-- to 114 observations in all; the descriptive fields are a fill-only refresh
-- (ingest/mint-samples.sql) rather than written once, so a sample that has
-- been sitting there with no locality gets one on the next promotion without
-- a backfill.
--
-- The same anchor lets eight observations through that the old predicate
-- refused, and they were counted rather than waved past: five are road or
-- highway references where the guess offered nothing else ('NF Road - 16',
-- 'Sparta Road Vista', 'County Hwy 5-13B'), which in that country is the
-- only place name there is; two trade a town for a road-derived place name
-- ('Bend' for 'Haul Road Trail', 'Salem' for 'Center Street Brg'); and one,
-- 'Smith Ln Corvallis', is a residential street the old rule caught by luck.
-- That is the trade, and it runs the right way: 114 against 8.
CREATE VIEW observation_current_locality AS
WITH guess AS (
  -- Private first, exactly as observation_place and the coordinate rule do.
  SELECT f.inat_id,
         coalesce(nullif(trim(f.private_place_guess), ''),
                  nullif(trim(f.place_guess), '')) AS text
  FROM observation_field f
),
component AS (
  SELECT g.inat_id, c.position, trim(c.part) AS part
  FROM guess g,
  LATERAL (SELECT unnest(str_split_regex(g.text, ',\s*'))                  AS part,
                  generate_subscripts(str_split_regex(g.text, ',\s*'), 1)  AS position) c
  WHERE g.text IS NOT NULL
),
usable AS (
  SELECT c.inat_id, c.position, c.part
  FROM component c
  WHERE length(c.part) >= 2
    AND NOT regexp_matches(
          concat(' ', replace(replace(lower(c.part), '.', ' '), ',', ' , '), ' '),
          locality_street_suffix_pattern())
    AND NOT regexp_matches(c.part, '[0-9]{5}')
    -- A Canadian postcode ('BC V0H 1T5') and a Google plus code ('MGF8+RH')
    -- name no place a person can read, and neither has five digits in a row
    -- for the ZIP clause above to catch (beeline-kza).
    AND NOT regexp_matches(upper(c.part), '\b[A-Z][0-9][A-Z] ?[0-9][A-Z][0-9]\b')
    AND NOT regexp_matches(upper(c.part), '[23456789CFGHJMPQRVWX]{2,8}\+[23456789CFGHJMPQRVWX]{2,3}')
    AND NOT regexp_matches(c.part, '^[0-9]')
    AND upper(c.part) NOT IN (SELECT state_province FROM atlas_region)
    AND upper(c.part) NOT IN (SELECT country FROM atlas_region)
    AND upper(c.part) NOT IN ('US', 'CA', 'MX', 'UNITED STATES', 'CANADA', 'MEXICO')
    AND NOT regexp_full_match(upper(c.part), '(US|CA)-[A-Z]{2}')
    AND NOT EXISTS (SELECT 1 FROM observation_place p
                    WHERE p.inat_id = c.inat_id
                      AND (upper(c.part) = upper(p.country_name)
                        OR upper(c.part) = upper(p.state_name)
                        OR upper(c.part) IN (concat(upper(p.county_name), ' COUNTY'),
                                             concat(upper(p.county_name), ' CO'),
                                             concat(upper(p.county_name), ' CO.'))))
)
SELECT inat_id, part AS locality, position AS component
FROM (SELECT u.*, row_number() OVER (PARTITION BY u.inat_id ORDER BY u.position) AS rn FROM usable u) ranked
WHERE rn = 1;
COMMENT ON VIEW observation_current_locality IS 'The definition of observation_locality (schema/065), which stores its result, so read that, not this: the locality a sample minted from an observation carries: the first comma-separated component of its (private-preferred) place_guess that reads like a place name, however long. A component too long for a label is taken as written and flagged by qc_rule_locality_format; an observation with no usable component is absent here, and the unprinted sample it mints takes, in an active season, the name Beeline gives its coordinates (sample_locality_from_point, beeline-pimo), or blocks as missing_required_field until there is one. Either is the volunteer''s to fix upstream on iNaturalist, as SOP, and an unprinted sample follows its observation, so the fix arrives on the next promotion (beeline-kza).';

-- Observations whose stored locality disagrees with the definition
-- (beeline-amdt.8), as observation_place_stale (schema/107) does for the
-- place. observation_current_locality reads the stored observation_place, so
-- a stale place shows there first and is repaired before this is refreshed.
CREATE VIEW observation_locality_stale AS
SELECT inat_id FROM (
  SELECT * FROM observation_current_locality
  EXCEPT
  SELECT * FROM observation_locality
) missing
UNION
SELECT inat_id FROM (
  SELECT * FROM observation_locality
  EXCEPT
  SELECT * FROM observation_current_locality
) extra;
COMMENT ON VIEW observation_locality_stale IS 'Observations whose stored locality (observation_locality) disagrees with what observation_current_locality gives now: a row worked out differently, an observation with no row, or a row whose observation is gone. Empty after every refresh; the nightly fails the run when it is not, checking before promotion refreshes the copy (beeline-amdt.8).';

-- ── Which observations are samples ───────────────────────────────────────
-- A sample number and a positive specimen count and a date. Count zero is
-- the project's own signal that nothing was collected — the reference
-- implementation's fan-out yields no rows for those either — so it is not a
-- gap to be flagged but an observation that is not a collection record.
--
-- Shared with beeline-e85's unclaimed screen deliberately, so that "which
-- observations are samples" has one answer rather than two that drift.
CREATE VIEW observation_sample_candidate AS
SELECT f.inat_id,
       f.user_id,
       f.user_login,
       trim(f.sample_number_raw)                  AS sample_number,
       try_cast(f.specimen_count_raw AS INTEGER)  AS specimen_count,
       f.observed_on
FROM observation_field f
WHERE nullif(trim(f.sample_number_raw), '') IS NOT NULL
  AND try_cast(f.specimen_count_raw AS INTEGER) > 0
  AND f.observed_on IS NOT NULL;
COMMENT ON VIEW observation_sample_candidate IS 'An observation the project''s own fields say is a collection record: a non-blank sample number, a positive specimen count, and a date. The single definition of "which observations are samples", read by minting and by the unclaimed screen.';

-- An observation carrying a sample number that fails the rest of the test.
-- Not a QC rule: a finding is keyed to a sample (schema/050) and these have
-- none, which is the whole point of them.
CREATE VIEW observation_sample_unusable AS
SELECT f.inat_id, f.user_id, f.user_login, f.observed_on,
       f.sample_number_raw, f.specimen_count_raw,
       concat_ws('; ',
         CASE WHEN f.specimen_count_raw IS NULL THEN 'no specimen count' END,
         CASE WHEN f.specimen_count_raw IS NOT NULL
               AND try_cast(f.specimen_count_raw AS INTEGER) IS NULL
              THEN concat('specimen count ''', f.specimen_count_raw, ''' is not a number') END,
         CASE WHEN try_cast(f.specimen_count_raw AS INTEGER) = 0 THEN 'specimen count is zero' END,
         -- Six on the dev store, 1 open-season and 5 settled. Without an arm
         -- of their own they
         -- fall out of the candidate set correctly and arrive here with an
         -- EMPTY reason, which is worse than either answer: the unclaimed
         -- screen shows a record with nothing said about it.
         CASE WHEN try_cast(f.specimen_count_raw AS INTEGER) < 0
              THEN concat('specimen count ', f.specimen_count_raw, ' is negative') END,
         CASE WHEN f.observed_on IS NULL THEN 'no observed date' END
       ) AS reason
FROM observation_field f
WHERE nullif(trim(f.sample_number_raw), '') IS NOT NULL
  -- coalesce, not a bare NOT: with no count at all the comparison is NULL,
  -- `NULL AND true` is NULL, and NOT NULL is NULL — so the row an absent
  -- count should put here would have been dropped from both this view and
  -- the candidate set, and gone missing entirely. Three-valued logic, and
  -- the same shape of mistake the blank-sampleId coalesce made in
  -- schema/105.
  AND NOT coalesce(try_cast(f.specimen_count_raw AS INTEGER) > 0
                   AND f.observed_on IS NOT NULL, false);
COMMENT ON VIEW observation_sample_unusable IS 'An observation that names a sample number and cannot become a sample: no specimen count, an unparseable one, a count of zero (nothing was collected), or no date.';

-- A collection record whose observer the store cannot resolve to a person.
-- These are NOT minted: every sample has a primary collector, and a placeholder
-- person would be a person the roster then has to explain. They are staged
-- here instead, which is what beeline-e85's per-atlas unclaimed screen reads.
CREATE VIEW observation_sample_unresolved AS
SELECT c.*
FROM observation_sample_candidate c
WHERE NOT EXISTS (SELECT 1 FROM inat_account a WHERE a.inat_user_id = c.user_id)
  AND NOT EXISTS (SELECT 1 FROM sample s WHERE s.inat_observation_id = c.inat_id);
COMMENT ON VIEW observation_sample_unresolved IS 'A collection record from an iNaturalist user the store holds no account for: nothing mints it, because every sample has a primary collector and a placeholder person is worse than a queue. The unclaimed-samples screen (beeline-e85) reads this.';

-- Whose an unresolved record is to look into: the program whose region it
-- fell in. Nobody can say who collected it — that is the question — but
-- where it was collected is on the observation, and atlas assignment is
-- geographic (CONTEXT.md), so the record is routed exactly as minting would
-- assign its atlas: observation_place's state through atlas_region. Outside
-- every atlas is Master Melittology's, the program itself (beeline-lcl), and
-- so is a record with no state at all — today a private observation whose
-- place ids iNaturalist withholds (beeline-rpni) — since an unrouted record
-- would otherwise be nobody's and shown to nobody. The region's atlas is a
-- program (schema/010, the fold of 2026-10-31), so the join is direct,
-- falling back to Master Melittology where the region names no atlas.
CREATE VIEW unclaimed_record AS
SELECT u.inat_id, u.user_id, u.user_login, u.sample_number, u.specimen_count, u.observed_on,
       pl.state_province, pl.county_name,
       pr.entity_id AS program_id,
       pr.code      AS program_code
FROM observation_sample_unresolved u
LEFT JOIN observation_place pl ON pl.inat_id = u.inat_id
LEFT JOIN atlas_region reg ON reg.state_province = pl.state_province
JOIN program pr ON pr.entity_id = coalesce(reg.atlas_id, (SELECT entity_id FROM program WHERE code = 'MM'));
COMMENT ON VIEW unclaimed_record IS 'An unresolved collection record (observation_sample_unresolved) with the program whose region it fell in: the atlas covering its state, or Master Melittology outside every atlas and where the state is unknown. Read by the unclaimed screen (beeline-e85), which groups observers by it.';

-- ── Whose observations find a sample ─────────────────────────────────────
-- Matching, claiming and the several-observations check find a sample's
-- observations through an iNaturalist account. A sample's first collector
-- used to be the only way to one, which tied the sample to its first
-- collector for good: change the first collector and the old observer's
-- other observations carrying the same number would match no sample, so they
-- would be minted beside a printed one (beeline-v0j). Two households share
-- one login (one person holds it, both collect), so staff must be able to
-- name the other member as first collector.
--
-- So a sample is found through two accounts: its first collector's, and the
-- account that posted the observation the sample cites. For every sample
-- whose first collector is the observer, and for every sample citing
-- nothing, the second account is the first or absent, so nothing changes
-- there; on production's copy of 2026-12-01 no existing sample gained a claim.
-- One row per sample and account, so a sample whose first collector is the
-- observer is not matched twice.
CREATE VIEW sample_match_account AS
SELECT pc.sample_id, a.inat_user_id AS user_id
FROM sample_primary_collector pc
JOIN inat_account a ON a.person_id = pc.person_id
UNION
SELECT s.entity_id AS sample_id, f.user_id
FROM sample s
JOIN observation_field f ON f.inat_id = s.inat_observation_id
WHERE f.user_id IS NOT NULL;
COMMENT ON VIEW sample_match_account IS 'The iNaturalist accounts through which a sample''s observations are found: its first collector''s account, and the account that posted the observation the sample cites. One row per sample and account; minting, claims and the several-observations check read it in place of the first collector''s account alone (beeline-v0j).';

-- ── The reconcile ────────────────────────────────────────────────────────
-- Every unlinked candidate whose observer resolves, one row per observation:
-- one observation is one sample (Peter, 2026-10-04, beeline-0199), so two
-- observations that share a collector, number and date are two samples with
-- the same number — a collector's error duplicate_sample_number (schema/120)
-- asks them to fix — and never one sample counting both. An observation
-- already named by some sample's inat_observation_id is excluded: once
-- linked, THE LINK IS THE IDENTITY, which is what stops an upstream edit to a
-- sampleId minting a second sample for a collecting event that already exists
-- (the reference implementation's sha256-primary-key bug). So is one an
-- imported sample's legacy records came from (sample_legacy_observation):
-- those specimens are already on pins, under that sample.
CREATE VIEW sample_mint_group AS
SELECT coalesce(r.person_id, a.person_id) AS person_id,
       c.user_id,
       c.sample_number,
       c.observed_on,
       CAST(1 AS INTEGER)               AS observations,
       c.inat_id                        AS lead_inat_id,
       c.specimen_count
FROM observation_sample_candidate c
JOIN inat_account a ON a.inat_user_id = c.user_id
-- A household that shares a login divides its numbers (shared_login_number_range):
-- a whole number inside a person's range makes that person the first collector.
-- Only a number written wholly in digits counts, so "A5" and "05x" belong to
-- no range and go to the observer. The ranges for one login do not overlap
-- (the overlay refuses that), so the join adds at most one row.
LEFT JOIN shared_login_number_range r
  ON r.inat_user_id = c.user_id
 AND regexp_full_match(c.sample_number, '[0-9]+')
 AND try_cast(c.sample_number AS INTEGER) BETWEEN r.number_from AND coalesce(r.number_to, 2147483647)
WHERE NOT EXISTS (SELECT 1 FROM sample s WHERE s.inat_observation_id = c.inat_id)
  AND NOT EXISTS (SELECT 1 FROM sample_legacy_observation lo WHERE lo.inat_observation_id = c.inat_id);
COMMENT ON VIEW sample_mint_group IS 'Unlinked collection records, one per observation, each the sample it will become: one observation is one sample (beeline-0199). person_id is the person who becomes the new sample''s first collector: the one whose range of a shared login''s numbers holds the sample number (shared_login_number_range), otherwise the observer''s person. user_id is the observer''s iNaturalist account, by which an existing sample is matched (sample_match_account). lead_inat_id is the observation; an observation an imported sample''s legacy records came from is excluded, since those specimens are on pins already.';

-- Which existing sample, if any, a group is already recorded as.
--
-- THE KEY IS A DATE RANGE, NOT date_start. A sample from old records whose method
-- is a trap usually spans a range and its observation is dated on the END. Keying on date_start misses
-- 20 samples whose observed_on falls strictly inside [date_start, date_end],
-- and all 20 cite no observation — so they are free links that would instead
-- have become duplicate collecting events, invisible because
-- duplicate_sample_number (schema/120) also groups on date_start.
-- "Cannot manufacture a duplicate finding" is not a safety property when the
-- finding is blind to the failure mode.
CREATE VIEW sample_mint_match AS
SELECT g.person_id, g.sample_number, g.observed_on, g.lead_inat_id,
       s.entity_id AS sample_id,
       s.inat_observation_id
FROM sample_mint_group g
JOIN sample_match_account ma ON ma.user_id = g.user_id
JOIN sample s ON s.entity_id = ma.sample_id
             AND s.sample_number = g.sample_number
             AND g.observed_on BETWEEN s.date_start AND s.date_end;
COMMENT ON VIEW sample_mint_match IS 'A group of unlinked observations against the existing sample it is already recorded as, keyed on the observer''s account (the sample''s first collector''s, or that of the observation it cites: sample_match_account), the sample number, and the observed date falling inside the sample''s date range.';

-- A group matching more than one existing sample.
--
-- In observation_place_ambiguous's idiom (schema/107) and for the same
-- reason: the reconcile has to do something definite here, and what it does
-- is refuse — neither linking nor minting — because attaching an observation
-- to the wrong collecting event is silent, and minting a third sample for a
-- number two samples already carry manufactures the duplicate it was trying
-- to avoid.
--
-- Three on the dev store, none in the open season: all one collector, all
-- trap samples of the same number with overlapping ranges — pre-existing
-- duplicate collecting events
-- that duplicate_sample_number cannot see because it groups on
-- date_start. Refusing names them; a test asserts nothing more than that the
-- refusal is what happens. Only samples that cite nothing take part: a
-- sample citing another observation is that observation's, and this one is
-- another collecting event under the same number (beeline-0199).
CREATE VIEW sample_mint_ambiguous AS
SELECT person_id, sample_number, observed_on, lead_inat_id,
       CAST(count(*) AS INTEGER) AS samples,
       array_to_string(list_sort(list(sample_id)), ' | ') AS sample_ids
FROM sample_mint_match
WHERE inat_observation_id IS NULL
GROUP BY person_id, sample_number, observed_on, lead_inat_id
HAVING count(*) > 1;
COMMENT ON VIEW sample_mint_ambiguous IS 'An unlinked observation matching two or more existing samples that cite none: neither linked nor minted, since picking one silently would be worse than saying so. Samples already citing another observation do not count — they are other collecting events, and the observation is minted beside them (beeline-0199).';

-- A group whose sample exists and cites no observation yet: free evidence.
--
-- ONE ROW PER SAMPLE, and the tie-break is not a formality. sample_mint_group
-- groups by observed_on, so a trap sample spanning several days matches one
-- group per day its observations fall on: two on the dev store, both settled,
-- both trap samples running 2019-08-08 to 2019-08-10 with an observation when the trap
-- went in and another when it came out. Both belong to the sample and
-- inat_observation_id can hold one, so something has to choose — and
-- `UPDATE ... FROM` with several source rows for one target does not: DuckDB
-- deduplicates to an arbitrary match, unspecified as in Postgres and SQLite.
-- Left alone, which observation a sample cites — and therefore its
-- coordinates, its geoprivacy and its host taxon — would be settled by
-- whatever the join happened to emit, differently on a re-promotion or a
-- db:reseed, with nothing to show for the change. That is the same objection
-- observation_place's tie-break comment makes (schema/107).
--
-- Lowest inat_id, as everywhere else here and as legacy_sample_map's arg_min
-- does: arbitrary, but STABLE, which is the property that matters. (Preferring
-- the observation dated on date_end — a trap's retrieval, the one that
-- actually carries the catch — is arguable and is a domain claim nobody has
-- made; noted here so choosing the id stays a choice rather than an oversight.)
-- The observation not chosen is not minted, since the sample it matched cited
-- nothing and may well hold its specimens on pins already (a legacy sample
-- whose records name no observation): it is left alone, and
-- sample_multi_observation and duplicate_sample_number name it.
CREATE VIEW sample_mint_free_link AS
SELECT sample_id, lead_inat_id, person_id, sample_number, observed_on
FROM (
  SELECT m.sample_id, m.lead_inat_id, m.person_id, m.sample_number, m.observed_on,
         row_number() OVER (PARTITION BY m.sample_id ORDER BY m.lead_inat_id) AS rn
  FROM sample_mint_match m
  WHERE m.inat_observation_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM sample_mint_ambiguous a WHERE a.lead_inat_id = m.lead_inat_id)
    -- A sample entered in Beeline is its own record (Beeline is its only one),
    -- and one staff released for printing has had its count and place vouched
    -- for: linking an observation would make its number, count and locality
    -- follow iNaturalist and undo that (beeline-3vs.7). Both stay in
    -- sample_mint_match, so sample_mint_pending still refuses to mint a second
    -- sample beside them.
    AND NOT EXISTS (SELECT 1 FROM sample_entry e WHERE e.sample_id = m.sample_id)
    AND NOT EXISTS (SELECT 1 FROM sample_print_release r WHERE r.sample_id = m.sample_id)
) ranked
WHERE rn = 1;
COMMENT ON VIEW sample_mint_free_link IS 'An existing sample, neither one entered in Beeline nor one staff released for printing, that cites no observation and whose collector, number and date range an unlinked observation matches: the link is free, and it is what carries believed-true coordinates and geoprivacy onto a record the legacy dump supplied without them.';

-- What minting actually creates: an observation that matches no existing
-- sample, or matches only unprinted ones citing other observations. Those
-- are the second collecting event under one number, minted so the collision
-- shows and the volunteer renumbers before anything prints (beeline-0199).
-- A match against a sample citing nothing stops it — free-linking or the
-- ambiguity view decides that one — and so does a match against a PRINTED
-- sample, whatever it cites: its specimens may be on pins already under
-- that sample (a legacy one whose records name no observation, or a trap
-- whose second observation free-linking passed over), and minting beside it
-- could label them twice, which is the one outcome nothing can undo. That
-- observation is left unminted and sample_multi_observation names it.
CREATE VIEW sample_mint_pending AS
SELECT g.*
FROM sample_mint_group g
WHERE NOT EXISTS (SELECT 1 FROM sample_mint_match m
                  WHERE m.lead_inat_id = g.lead_inat_id
                    AND (m.inat_observation_id IS NULL
                         OR EXISTS (SELECT 1 FROM printed_sample p WHERE p.sample_id = m.sample_id)));
COMMENT ON VIEW sample_mint_pending IS 'The samples ingest/mint-samples.sql will create on its next run, one per observation: an observation matching no existing sample, or only unprinted ones citing other observations (beeline-0199). One matching a sample citing nothing, or a printed sample, is not minted.';

-- A sample whose state names an atlas and which carries none, with no human
-- having placed it deliberately.
--
-- This used to name permanent damage: with the atlas a column on sample, the
-- engine limitation beeline-6e9 measured meant it was set at INSERT or never,
-- and a sample minted before pnpm inat:fetch-places had run kept a null
-- atlas nothing could repair. The atlas now lives in sample_atlas, a
-- satellite nothing references, so this view is the WORKLIST the fill-only
-- refresh in ingest/mint-samples.sql reads and drains on every promotion —
-- fetching places before promoting is still the tidy order, but no longer
-- load-bearing. A row a human placed (assigned_by set) is excluded even when
-- its atlas is NULL: that is somebody stating "belongs to none", and the
-- refresh must not argue.
CREATE VIEW sample_atlas_unfilled AS
SELECT s.entity_id AS sample_id, s.state_province, reg.atlas_id AS should_be
FROM sample s
JOIN atlas_region reg ON reg.state_province = s.state_province
LEFT JOIN sample_atlas sa ON sa.sample_id = s.entity_id
WHERE sa.sample_id IS NULL
  AND reg.atlas_id IS NOT NULL;
COMMENT ON VIEW sample_atlas_unfilled IS 'A sample in a member atlas''s region with no sample_atlas row: the worklist the fill-only atlas refresh (ingest/mint-samples.sql) drains on every promotion. A human assignment — any sample_atlas row with assigned_by set, atlas or none — never reappears here.';

-- ── What the scalar link cannot say ──────────────────────────────────────
-- sample.inat_observation_id stays scalar (no sample_observation list), which
-- is what makes minting never rewrite an existing sample and so what protects
-- a staff edit to any field minting writes. These two views are the cost of
-- that decision, made visible rather than argued away.

-- A sample evidenced by more than one observation. That is a collector error,
-- not a collecting event recorded twice: several observations claiming one
-- sample number is one (Peter, 2026-10-04, beeline-0199), and
-- duplicate_sample_number now says so through sample_several_observations
-- below. What this view explains is still true of a PRINTED sample: it cites
-- one of them, and its specimen_count is the total over all of them, so
-- qc_rule_count_mismatch — which compares against the ONE cited observation
-- — reports a disagreement in which both sides are right. The finding is a
-- warning, not a block, and this is what explains it; teaching the rule to
-- sum would have taken count_mismatch from 1,121 findings to 1,959 across
-- the corpus as it stood before beeline-0199, which is a change to a live
-- rule and not this step's to make. An unprinted sample cannot be born this
-- way any more: minting makes one sample per observation. A sample in this
-- view keeps its own count: promotion does not make it follow the one
-- observation it cites, because that observation's count is not the sample's
-- (ingest/mint-samples.sql, beeline-ni5m.18), so count_mismatch stays on it.
CREATE VIEW sample_multi_observation AS
SELECT s.entity_id AS sample_id, s.inat_observation_id AS cited_inat_id,
       CAST(count(*) AS INTEGER) AS other_observations,
       CAST(sum(c.specimen_count) AS INTEGER) AS other_specimen_count
FROM sample s
JOIN sample_match_account ma ON ma.sample_id = s.entity_id
JOIN observation_sample_candidate c ON c.user_id = ma.user_id
                                   AND c.sample_number = s.sample_number
                                   AND c.observed_on BETWEEN s.date_start AND s.date_end
WHERE s.inat_observation_id IS NOT NULL
  AND c.inat_id <> s.inat_observation_id
GROUP BY s.entity_id, s.inat_observation_id;
COMMENT ON VIEW sample_multi_observation IS 'A sample more than one observation claims, which is a collector error (beeline-0199). It cites one; a scalar link cannot say more. This is what explains a count_mismatch finding on a sample whose count is the total over all of them.';

-- Every observation that claims a sample: any observation by its first
-- collector, or by the observer of the observation it cites, carrying its number on its dates now, and the ones its legacy records came
-- from. One is the rule; several is a collector's error that both minting and
-- legacy promotion merge into one sample, which is why
-- duplicate_sample_number, counting samples, never saw it (beeline-0199).
-- The observation a sample cites counts only while it still carries the
-- number: once the volunteer renumbers it, which is the fix asked of them,
-- it claims this sample no longer, and sample_observation_number_mismatch is
-- what names the stale link (CodeRabbit on beeline-0199). And an observation
-- another sample cites is that sample's, not a claim on this one — the link
-- is the identity: a household sharing one login, or a trap whose range
-- takes in another day's same-numbered net sample, are two samples, not one
-- claimed twice (Fable's review of beeline-0199).
--
-- The two shapes of sample are matched apart for speed: the QC findings read
-- this on every sample, specimen and listing page (qc_rule_sample_number,
-- schema/120; beeline-poon). A sample collected on one day, which is all but
-- 980 of 70,818 on production's store of 2026-11-17, matches its observations
-- on the date itself. Matched on a range, as a trap's must be, a prolific
-- collector's observation numbered "1" met every sample that collector ever
-- numbered "1" before the dates were compared: 38 ms for the whole view
-- against 22.
CREATE VIEW sample_claiming_observation AS
SELECT now_claims.sample_id, now_claims.inat_id
FROM (
  SELECT s.entity_id AS sample_id, c.inat_id
  FROM sample s
  JOIN sample_match_account ma ON ma.sample_id = s.entity_id
  JOIN observation_sample_candidate c ON c.user_id = ma.user_id
                                     AND c.sample_number = s.sample_number
                                     AND c.observed_on = s.date_start
  WHERE s.date_end = s.date_start
  UNION ALL
  SELECT s.entity_id AS sample_id, c.inat_id
  FROM sample s
  JOIN sample_match_account ma ON ma.sample_id = s.entity_id
  JOIN observation_sample_candidate c ON c.user_id = ma.user_id
                                     AND c.sample_number = s.sample_number
                                     AND c.observed_on BETWEEN s.date_start AND s.date_end
  WHERE s.date_end > s.date_start
) now_claims
WHERE NOT EXISTS (SELECT 1 FROM sample other
                  WHERE other.inat_observation_id = now_claims.inat_id
                    AND other.entity_id <> now_claims.sample_id)
UNION
SELECT sample_id, inat_observation_id FROM sample_legacy_observation;
COMMENT ON VIEW sample_claiming_observation IS 'Each iNaturalist observation that claims a sample: the observations of its first collector''s account and of the account that posted the observation it cites (sample_match_account) carrying its number on its dates now, and those its legacy records came from (sample_legacy_observation). A cited observation since renumbered claims it no longer.';

-- The claims are counted before they are listed. Listing them in order for
-- every sample, and then keeping the 216 with more than one, sorted 64,000
-- lists of one: 57 ms for this view against 25 on production's store of
-- 2026-11-17, the claims' own saving included (beeline-poon).
CREATE VIEW sample_several_observations AS
SELECT sample_id,
       CAST(count(*) AS INTEGER) AS observations,
       string_agg(CAST(inat_id AS TEXT), ', ' ORDER BY inat_id) AS inat_ids
FROM (SELECT sample_id, inat_id, count(*) OVER (PARTITION BY sample_id) AS claims
      FROM sample_claiming_observation) claim
WHERE claims > 1
GROUP BY sample_id;
COMMENT ON VIEW sample_several_observations IS 'A sample more than one observation claims: a collector error (Peter, 2026-10-04), and one of the two shapes of sample_number_conflict (schema/120).';

-- The other direction, and not an expected one: one observation cited by
-- several samples (beeline-15k). sample.inat_observation_id carries no UNIQUE
-- constraint, and the legacy import uses that — the Label Czar's records
-- share one observation URL across several sampleIDs, and promotion copied
-- it through. Minting cannot produce it: it never links an observation some
-- sample already cites. It matters because observation promotion keys on the
-- link, so every sample in a group receives that one observation's
-- coordinates, geoprivacy, host and count comparison, and at least all but
-- one of them are being described by another collecting event's evidence.
--
-- Named rather than constrained, because a UNIQUE constraint would make
-- legacy promotion fail on real data instead of describing it, and because
-- the right repair differs by shape: two numbers on one day may be one
-- collecting event split in two, while one number on two dates is two
-- events sharing a pasted URL. The shape is the group's, so every sample in
-- it reads the same answer:
--   different_collectors  — the primary collectors differ (look here first)
--   collector_unknown     — a sample in the group has no single primary
--                           collector, so "one collector" cannot be claimed
--   same_date             — one collector, one start date, numbers differ
--   same_number           — one collector, one number, dates differ
--   duplicate             — one collector, one number, one date
--   other                 — one collector, numbers and dates both differ
CREATE VIEW sample_shared_observation AS
WITH member AS (
  -- One row per sample, whatever its collector list holds: with no single
  -- head (none, or two at position 1 — sample_primary_collector_invalid) the
  -- collector is unknown rather than a second row that inflates the counts.
  SELECT s.entity_id AS sample_id, s.inat_observation_id, s.sample_number,
         s.date_start,
         CASE WHEN count(pc.person_id) = 1 THEN min(pc.person_id) END AS person_id
  FROM sample s
  LEFT JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id
  WHERE s.inat_observation_id IS NOT NULL
  GROUP BY s.entity_id, s.inat_observation_id, s.sample_number, s.date_start
),
grp AS (
  SELECT inat_observation_id,
         CAST(count(*) AS INTEGER) AS samples_sharing,
         count(DISTINCT person_id) AS collectors,
         sum(CASE WHEN person_id IS NULL THEN 1 ELSE 0 END) AS unknown_collectors,
         count(DISTINCT sample_number) AS numbers,
         count(DISTINCT date_start) AS dates
  FROM member
  GROUP BY inat_observation_id
  HAVING count(*) > 1
)
SELECT m.sample_id, m.inat_observation_id, g.samples_sharing,
       CASE WHEN g.collectors > 1 THEN 'different_collectors'
            WHEN g.unknown_collectors > 0 THEN 'collector_unknown'
            WHEN g.numbers > 1 AND g.dates = 1 THEN 'same_date'
            WHEN g.numbers = 1 AND g.dates > 1 THEN 'same_number'
            WHEN g.numbers = 1 AND g.dates = 1 THEN 'duplicate'
            ELSE 'other' END AS shape
FROM member m
JOIN grp g ON g.inat_observation_id = m.inat_observation_id;
COMMENT ON VIEW sample_shared_observation IS 'A sample whose cited observation another sample also cites (beeline-15k). Promotion keys on that link, so every sample in the group is given one observation''s coordinates, geoprivacy, host and count comparison. shape is the group''s: different_collectors, collector_unknown (a sample with no single primary collector), same_date (numbers differ), same_number (dates differ), duplicate, or other. Not a constraint: legacy data carries it, and the repair depends on the shape.';

-- A sample whose cited observation no longer says what the sample does.
-- Promotion makes a sample's number and one-day date follow its observation
-- only until a label is on paper (ingest/mint-samples.sql, beeline-0199,
-- beeline-qu2c), so an upstream edit after printing, or one promotion
-- declined to follow, is silent. This is that silence, named.
CREATE VIEW sample_observation_number_mismatch AS
SELECT s.entity_id AS sample_id, s.inat_observation_id,
       s.sample_number, trim(f.sample_number_raw) AS observation_sample_number,
       s.date_start, s.date_end, f.observed_on,
       concat_ws('; ',
         CASE WHEN trim(f.sample_number_raw) IS DISTINCT FROM s.sample_number
              THEN concat('observation says number ''', f.sample_number_raw,
                          ''', sample says ''', s.sample_number, '''') END,
         CASE WHEN f.observed_on NOT BETWEEN s.date_start AND s.date_end
              THEN concat('observation dated ', f.observed_on,
                          ', outside ', s.date_start, '..', s.date_end) END
       ) AS details
FROM sample s
JOIN observation_field f ON f.inat_id = s.inat_observation_id
WHERE nullif(trim(f.sample_number_raw), '') IS NOT NULL
  AND (trim(f.sample_number_raw) IS DISTINCT FROM s.sample_number
    OR f.observed_on NOT BETWEEN s.date_start AND s.date_end);
COMMENT ON VIEW sample_observation_number_mismatch IS 'A sample whose evidencing observation now reports a different sample number or a date outside its range — the cost of never rewriting an existing sample, made visible instead of silent. Descriptive, not a QC rule: which side is right is a staff judgement.';
