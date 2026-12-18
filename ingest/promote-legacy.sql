-- Promote legacy_occurrence staging rows into the model. Pipeline SQL, not
-- schema: DuckDB-specific constructs (macros, arg_min, try_cast) are fine
-- here per ADR 0001. Runs once against a freshly built + staged database
-- (src/promote-legacy.ts guards that the model is empty).
--
-- Person grain is the recordedBy NAME, not the iNat login (surveyed
-- 2026-08-20): 68,566 rows have no login at all (CSV-era), several logins are
-- shared accounts spanning multiple people (pandg, molfamily), and 67 name
-- pairs span multiple logins. Logins attach as inat_account only when the
-- mapping is unambiguous in both directions. The name is folded to its
-- letters and digits first, so typography does not split a person in two
-- (beeline-eyk); a difference of an actual letter still does, and is
-- curation, not a wider fold.
--
-- kind: the method's (src/sample-method-row.ts): trap where the method the sample's text maps to is a
-- trap, net otherwise (beeline-ni5m.15, stage three).
-- sampleId prefixes also occur on net data (G/R/…).

-- ── Corrections over staging (ADR 0004, frozen-upstream case) ───────────
-- Staff fixes for rows whose upstream is frozen or wrong forever, keyed by
-- Mongo _id + staging column name, curated in git (the CSV survives the
-- blow-away era the way determiner-aliases.csv does). Three-way per ADR
-- 0004 with the staged row as "theirs": staged = base or staged = new →
-- applies; staged moved anywhere else → the correction stands and a finding
-- opens. Staged = new is either upstream agreeing with the correction or an
-- in-app revert (beeline-eef), whose event has base = new = staged; both
-- apply as a no-op, and nothing retires a correction but a person replacing
-- it (beeline-9z4). The correctable vocabulary
-- is the identity/parse/label columns promotion reads — extend the three
-- lists below together when widening it, and recreate the three views on a
-- deployed store with a migration, since production is never promoted again
-- (migrations/0109 did it for recordedBy). recordedBy is staff's correction of
-- a sample's collectors (src/app/sample-collectors.ts, beeline-kgyd.4.5): who
-- collected, in order, the first being the primary. Its firstName and
-- lastName are left alone, because promotion groups records into samples by
-- them, and so do the tools that still read the old records on production
-- (carry-over, the held-back page, the repair of what promotion set aside).
-- So a development store rebuilt from a correction that changes the first
-- collector can make the old first collector the sample's primary again, with
-- the new one beside them; production is never rebuilt.
-- Two correction files share one vocabulary and one merge rule: the
-- git-curated CSV (staff, reviewed in PRs) and the app-written store
-- (data/corrections.csv — volunteers' in-app sample edits, beeline-2c3.8,
-- outside the blow-away path so they survive rebuilds). The app keeps one
-- current row per (_id, field) (src/corrections.ts), and where both files
-- correct the same field the app row wins — it is newer by construction;
-- staff graduate app rows into the git CSV when curating.
CREATE TABLE legacy_app_correction AS
SELECT * FROM read_csv('{{APP_CORRECTIONS}}', header = true, columns = {
  '_id': 'VARCHAR', 'field': 'VARCHAR', 'base_value': 'VARCHAR',
  'new_value': 'VARCHAR', 'author': 'VARCHAR', 'reason': 'VARCHAR'});

CREATE TABLE legacy_correction AS
SELECT * FROM legacy_app_correction
UNION ALL
SELECT g.*
FROM read_csv('{{LEGACY_CORRECTIONS}}', header = true, columns = {
  '_id': 'VARCHAR', 'field': 'VARCHAR', 'base_value': 'VARCHAR',
  'new_value': 'VARCHAR', 'author': 'VARCHAR', 'reason': 'VARCHAR'}) g
WHERE NOT EXISTS (
  SELECT 1 FROM legacy_app_correction a
  WHERE a._id = g._id AND a.field = g.field
);

-- Staged columns coalesce to '' here: a key absent from the source document
-- stages as NULL, and both CSVs anchor fixes to such fields on base_value ''
-- (the app writes member[field] ?? ''). NULL staged_value therefore means
-- exactly "field name outside the correctable vocabulary" (beeline-qeu).
CREATE OR REPLACE VIEW legacy_correction_state AS
SELECT c.*,
  CASE c.field
    WHEN 'firstName' THEN coalesce(r.firstName, '') WHEN 'lastName' THEN coalesce(r.lastName, '')
    WHEN 'sampleId' THEN coalesce(r.sampleId, '') WHEN 'specimenId' THEN coalesce(r.specimenId, '')
    WHEN 'day' THEN coalesce(r.day, '') WHEN 'month' THEN coalesce(r.month, '') WHEN 'year' THEN coalesce(r.year, '')
    WHEN 'day2' THEN coalesce(r.day2, '') WHEN 'month2' THEN coalesce(r.month2, '') WHEN 'year2' THEN coalesce(r.year2, '')
    WHEN 'decimalLatitude' THEN coalesce(r.decimalLatitude, '')
    WHEN 'decimalLongitude' THEN coalesce(r.decimalLongitude, '')
    WHEN 'coordinateUncertaintyInMeters' THEN coalesce(r.coordinateUncertaintyInMeters, '')
    WHEN 'verbatimElevation' THEN coalesce(r.verbatimElevation, '')
    WHEN 'country' THEN coalesce(r.country, '') WHEN 'stateProvince' THEN coalesce(r.stateProvince, '')
    WHEN 'county' THEN coalesce(r.county, '') WHEN 'locality' THEN coalesce(r.locality, '')
    WHEN 'samplingProtocol' THEN coalesce(r.samplingProtocol, '')
    WHEN 'fieldNumber' THEN coalesce(r.fieldNumber, '')
    WHEN 'recordedBy' THEN coalesce(r.recordedBy, '')
  END AS staged_value,
  CASE
    WHEN r._id IS NULL THEN 'orphaned'
    WHEN staged_value IS NULL THEN 'invalid_field'
    WHEN staged_value = coalesce(c.base_value, '')
      OR staged_value = coalesce(c.new_value, '') THEN 'applies'
    ELSE 'conflict'
  END AS status
FROM legacy_correction c
LEFT JOIN legacy_occurrence r ON r._id = c._id;

-- One row per corrected record; a correction TO empty pivots as '' (never
-- NULL), so coalesce in the overlay cannot mistake it for "no correction".
CREATE OR REPLACE VIEW legacy_correction_pivot AS
SELECT _id,
  max(CASE WHEN field = 'firstName' THEN coalesce(new_value, '') END) AS firstName,
  max(CASE WHEN field = 'lastName' THEN coalesce(new_value, '') END) AS lastName,
  max(CASE WHEN field = 'sampleId' THEN coalesce(new_value, '') END) AS sampleId,
  max(CASE WHEN field = 'specimenId' THEN coalesce(new_value, '') END) AS specimenId,
  max(CASE WHEN field = 'day' THEN coalesce(new_value, '') END) AS day,
  max(CASE WHEN field = 'month' THEN coalesce(new_value, '') END) AS month,
  max(CASE WHEN field = 'year' THEN coalesce(new_value, '') END) AS year,
  max(CASE WHEN field = 'day2' THEN coalesce(new_value, '') END) AS day2,
  max(CASE WHEN field = 'month2' THEN coalesce(new_value, '') END) AS month2,
  max(CASE WHEN field = 'year2' THEN coalesce(new_value, '') END) AS year2,
  max(CASE WHEN field = 'decimalLatitude' THEN coalesce(new_value, '') END) AS decimalLatitude,
  max(CASE WHEN field = 'decimalLongitude' THEN coalesce(new_value, '') END) AS decimalLongitude,
  max(CASE WHEN field = 'coordinateUncertaintyInMeters' THEN coalesce(new_value, '') END) AS coordinateUncertaintyInMeters,
  max(CASE WHEN field = 'verbatimElevation' THEN coalesce(new_value, '') END) AS verbatimElevation,
  max(CASE WHEN field = 'country' THEN coalesce(new_value, '') END) AS country,
  max(CASE WHEN field = 'stateProvince' THEN coalesce(new_value, '') END) AS stateProvince,
  max(CASE WHEN field = 'county' THEN coalesce(new_value, '') END) AS county,
  max(CASE WHEN field = 'locality' THEN coalesce(new_value, '') END) AS locality,
  max(CASE WHEN field = 'samplingProtocol' THEN coalesce(new_value, '') END) AS samplingProtocol,
  max(CASE WHEN field = 'fieldNumber' THEN coalesce(new_value, '') END) AS fieldNumber,
  max(CASE WHEN field = 'recordedBy' THEN coalesce(new_value, '') END) AS recordedBy
FROM legacy_correction_state
WHERE status IN ('applies', 'conflict')
GROUP BY _id;

CREATE OR REPLACE VIEW legacy_occurrence_corrected AS
SELECT r.* REPLACE (
  coalesce(o.firstName, r.firstName) AS firstName,
  coalesce(o.lastName, r.lastName) AS lastName,
  coalesce(o.sampleId, r.sampleId) AS sampleId,
  coalesce(o.specimenId, r.specimenId) AS specimenId,
  coalesce(o.day, r.day) AS day,
  coalesce(o.month, r.month) AS month,
  coalesce(o.year, r.year) AS year,
  coalesce(o.day2, r.day2) AS day2,
  coalesce(o.month2, r.month2) AS month2,
  coalesce(o.year2, r.year2) AS year2,
  coalesce(o.decimalLatitude, r.decimalLatitude) AS decimalLatitude,
  coalesce(o.decimalLongitude, r.decimalLongitude) AS decimalLongitude,
  coalesce(o.coordinateUncertaintyInMeters, r.coordinateUncertaintyInMeters) AS coordinateUncertaintyInMeters,
  coalesce(o.verbatimElevation, r.verbatimElevation) AS verbatimElevation,
  coalesce(o.country, r.country) AS country,
  coalesce(o.stateProvince, r.stateProvince) AS stateProvince,
  coalesce(o.county, r.county) AS county,
  coalesce(o.locality, r.locality) AS locality,
  coalesce(o.samplingProtocol, r.samplingProtocol) AS samplingProtocol,
  coalesce(o.fieldNumber, r.fieldNumber) AS fieldNumber,
  coalesce(o.recordedBy, r.recordedBy) AS recordedBy
)
FROM legacy_occurrence r
LEFT JOIN legacy_correction_pivot o ON o._id = r._id;

-- ── Parsing ─────────────────────────────────────────────────────────────
-- Months arrive mostly numeric with a roman-numeral minority.
CREATE OR REPLACE MACRO legacy_month(m) AS coalesce(
  try_cast(m AS INTEGER),
  CASE upper(trim(m))
    WHEN 'I' THEN 1 WHEN 'II' THEN 2 WHEN 'III' THEN 3 WHEN 'IV' THEN 4
    WHEN 'V' THEN 5 WHEN 'VI' THEN 6 WHEN 'VII' THEN 7 WHEN 'VIII' THEN 8
    WHEN 'IX' THEN 9 WHEN 'X' THEN 10 WHEN 'XI' THEN 11 WHEN 'XII' THEN 12
  END);

CREATE OR REPLACE MACRO legacy_date(d, m, y) AS
  CAST(try_strptime(y || '-' || legacy_month(m) || '-' || d, '%Y-%m-%d') AS DATE);

-- '30' and '30.5' both count; garbage does not.
CREATE OR REPLACE MACRO legacy_int(s) AS
  coalesce(try_cast(s AS INTEGER), CAST(try_cast(s AS DOUBLE) AS INTEGER));

CREATE OR REPLACE VIEW legacy_parsed AS
SELECT *,
  nullif(trim(firstName), '')  AS fn,
  nullif(trim(lastName), '')   AS ln,
  nullif(trim(sampleId), '')   AS sid,
  legacy_date(day, month, year)                                  AS p_date_start,
  CASE WHEN year2 <> '' THEN legacy_date(day2, month2, year2) END AS p_date_end,
  try_cast(specimenId AS INTEGER)          AS p_specimen_number,
  try_cast(decimalLatitude AS DOUBLE)      AS p_lat,
  try_cast(decimalLongitude AS DOUBLE)     AS p_lon,
  legacy_int(coordinateUncertaintyInMeters) AS p_uncertainty,
  legacy_int(verbatimElevation)            AS p_elevation,
  try_cast(regexp_extract(url, '([0-9]+)$', 1) AS BIGINT) AS p_inat_obs_id
FROM legacy_occurrence_corrected;

-- ── Deduplication ───────────────────────────────────────────────────────
-- The hash-id bug duplicated specimens: same (person, date, sample,
-- specimen) printed under two fieldNumbers on two dates. Keep the latest
-- print, deterministically; losers become findings.
--
-- Except across observations. Where a (person, date, sample) group names
-- more than one observation, each observation is its own sample
-- (legacy_row_observation, below) numbering its own specimens from 1, so
-- specimen 1 of one and specimen 1 of the other are two pins, not one pin
-- printed twice. Ranking them together refused 2,467 real specimens on the
-- 2026-10-04 corpus, 701 of them from the open season (beeline-bib1); the
-- 435 it still refuses all date from before 2025. The key is the
-- observation only in such a group, as legacy_row_observation keys samples,
-- so a group with one observation and some unlinked rows — the 2019–2021
-- reprints whose older copy carries no link — still ranks as one specimen.
-- A window rather than a join to the groups that split: promotion reads this
-- view a dozen times over, and the join made each read six times slower,
-- enough to spill 6.4 GiB on the sandbox's machine (2026-10-04).
CREATE OR REPLACE VIEW legacy_ranked AS
SELECT * EXCLUDE (obs_link, split),
  row_number() OVER (
    PARTITION BY fn, ln, sid, p_date_start, p_specimen_number,
                 CASE WHEN split THEN obs_link END
    ORDER BY try_strptime(dateLabelPrint, '%d-%b-%y') DESC NULLS LAST,
             fieldNumber DESC, _id
  ) AS dup_rank
FROM (
  SELECT *, min(obs_link) OVER g <> max(obs_link) OVER g AS split
  FROM (
    SELECT *, CASE WHEN regexp_matches(url, '/observations/[0-9]+$') THEN p_inat_obs_id END AS obs_link
    FROM legacy_parsed
  ) linked
  WINDOW g AS (PARTITION BY fn, ln, sid, p_date_start)
) grouped;

-- ── Findings over staging ───────────────────────────────────────────────
-- Keyed by Mongo _id: this is where problems live for rows that never
-- become samples (beeline-42y). severity 'blocking' rows do not promote.
CREATE OR REPLACE VIEW legacy_promotion_finding AS
SELECT _id, 'missing_person' AS rule, 'blocking' AS severity,
       'no first or last name' AS details
FROM legacy_parsed WHERE fn IS NULL AND ln IS NULL
UNION ALL
SELECT _id, 'missing_sample_number', 'blocking', 'sampleId is empty'
FROM legacy_parsed WHERE sid IS NULL
UNION ALL
SELECT _id, 'bad_date', 'blocking',
       concat('unparseable date ', day, '/', month, '/', year)
FROM legacy_parsed WHERE p_date_start IS NULL
UNION ALL
SELECT _id, 'bad_date', 'blocking',
       concat('end date ', day2, '/', month2, '/', year2, ' precedes start or is unparseable')
FROM legacy_parsed WHERE year2 <> '' AND (p_date_end IS NULL OR p_date_end < p_date_start)
UNION ALL
SELECT _id, 'bad_specimen_number', 'blocking',
       concat('specimenId ''', specimenId, '''')
FROM legacy_parsed WHERE p_specimen_number IS NULL OR p_specimen_number <= 0
UNION ALL
SELECT _id, 'duplicate_specimen', 'blocking',
       concat('same specimen as a later print; fieldNumber ', fieldNumber)
FROM legacy_ranked WHERE dup_rank > 1
UNION ALL
SELECT _id, 'bad_coordinates', 'warning',
       concat('unparseable: ', decimalLatitude, ', ', decimalLongitude)
FROM legacy_parsed
WHERE (decimalLatitude <> '' OR decimalLongitude <> '')
  AND (p_lat IS NULL OR p_lon IS NULL)
UNION ALL
SELECT _id, 'bad_elevation', 'warning',
       concat('unparseable: ''', verbatimElevation, '''')
FROM legacy_parsed WHERE verbatimElevation <> '' AND p_elevation IS NULL
UNION ALL
SELECT _id, 'bad_uncertainty', 'warning',
       concat('unparseable: ''', coordinateUncertaintyInMeters, '''')
FROM legacy_parsed
WHERE coordinateUncertaintyInMeters <> '' AND p_uncertainty IS NULL
UNION ALL
-- Correction housekeeping (ADR 0004): a conflicted correction stands but
-- staff re-review; orphaned/invalid corrections are CSV mistakes to fix.
SELECT _id, 'correction_conflict', 'warning',
       concat(field, ': correction ''', coalesce(new_value, ''),
              ''' stands, but upstream moved from ''', coalesce(base_value, ''),
              ''' to ''', staged_value, '''')
FROM legacy_correction_state WHERE status = 'conflict'
UNION ALL
SELECT _id, 'correction_orphaned', 'warning',
       concat(field, ': no staging row with this _id')
FROM legacy_correction_state WHERE status = 'orphaned'
UNION ALL
SELECT _id, 'correction_invalid_field', 'warning',
       concat('''', field, ''' is not a correctable column')
FROM legacy_correction_state WHERE status = 'invalid_field'
UNION ALL
SELECT _id, 'correction_duplicate', 'warning',
       concat(field, ': ', count(*), ' corrections for one field — the max new_value wins')
FROM legacy_correction_state
GROUP BY _id, field HAVING count(*) > 1;

CREATE OR REPLACE VIEW legacy_promotable AS
SELECT * FROM legacy_ranked r
WHERE dup_rank = 1
  AND NOT EXISTS (
    SELECT 1 FROM legacy_promotion_finding f
    WHERE f._id = r._id AND f.severity = 'blocking'
  );

-- ── People ──────────────────────────────────────────────────────────────
-- Identity is the recordedBy string folded to its letters and digits, not the
-- string itself: 'Amy GRotta' and 'Amy Grotta' are one human, and so are
-- 'MaryJo Mosby' / 'Mary Jo Mosby', 'AC Quinn' / 'Ac Quinn', and 'Jackson
-- MacPherson' / 'Jackson Macpherson' — four splits in 383k rows, every one of
-- them a person duplicated into two records (beeline-eyk). The fold only ever
-- merges typography, and it is deliberately narrow: accented names fold to
-- fewer letters than their unaccented twin, so it misses that merge rather
-- than inventing one.
CREATE OR REPLACE MACRO legacy_name_key(n) AS
  regexp_replace(lower(n), '[^a-z0-9]', '', 'g');

-- A joint row's name columns, as the list they are in recordedBy order. The
-- entry form let a pair be written any way: 'Ada | Bea', 'Ada and Bea',
-- 'Ada/Bea', 'Collector&Trapper', 'Ada/ Bea'. 'and' only as a word, in
-- any case, so no name is cut inside ('Alexander', 'Anderson').
CREATE OR REPLACE MACRO legacy_name_list(s) AS
  list_transform(regexp_split_to_array(s, '\s*(\||/|&|\b(?i:and)\b)\s*'), lambda x: trim(x));

-- Two spellings that differ by an actual letter are still two people to the
-- fold — 'Emma Hoskins' / 'Emily Hoskins', 'Barrett Barrett' / 'Mary Barrett'
-- — and no wider fold can tell those from two siblings. They are curation, in
-- the same shape determiner-aliases.csv already uses: one line per spelling,
-- naming the person it belongs to, replayed on every rebuild. Matched through
-- the fold, so a line does not need repeating per capitalisation, and the
-- curation surface below lists the duplicates no line covers yet.
-- One row per folded alias, because two lines claiming one spelling would
-- fan the spelling's rows out across both people. Two such lines are a CSV
-- mistake for review to catch, not a merge to attempt.
--
-- `basis` is what the decision rests on, and it is a column rather than a
-- commit message because the bases differ in kind. 'iNat profile' is
-- evidence, checkable by anyone. 'arbitrary' is a coin flip that will print
-- on labels and reach Ecdysis and GBIF looking exactly as settled as the
-- rest — which is the shape of the wrong binding this whole area exists to
-- make visible (beeline-eft, beeline-eyk). Promotion does not read it; the
-- reader does.
CREATE TABLE legacy_collector_alias AS
SELECT alias, person, basis FROM (
  SELECT trim(alias) AS alias, trim(person) AS person, trim(basis) AS basis,
         row_number() OVER (PARTITION BY legacy_name_key(trim(alias))
                            ORDER BY trim(person)) AS rn
  FROM read_csv('{{COLLECTOR_ALIASES}}', header = true,
                columns = {'alias': 'VARCHAR', 'person': 'VARCHAR', 'basis': 'VARCHAR'})
) deduped
WHERE rn = 1;

-- Who collected is recordedBy, not firstName/lastName. Two thirds of trap
-- specimens were collected by a pair, and only recordedBy holds them as a
-- Darwin Core list — 'Michael O''Loughlin | Dan O''Loughlin' — while the name
-- columns hold whatever the entry form allowed that year ('Michael and Dan',
-- 'Michael | Dan', surnames doubled or not). Keying identity on the list's
-- members is what stops one couple becoming three fake people, and it merges
-- their joint rows with the samples each of them collected alone.
--
-- Row grain, because collecting is a fact about a sample and not about a
-- person: a (fn, ln) pair can name one collector on one row and a different
-- one on the next, and rolling that up to the pair puts both on every sample
-- the pair ever produced. One stray 'Pam Arion' row among 7,569 'Mark Gorman'
-- rows used to make Pam a co-collector on 1,675 samples (beeline-eyk).
CREATE TABLE legacy_row_collector AS
WITH named AS (
  SELECT _id, fn, ln,
    CASE WHEN nullif(trim(recordedBy), '') IS NULL
         THEN [concat_ws(' ', fn, ln)]  -- 4 rows in 383k; the name columns are the fallback
         ELSE list_transform(string_split(recordedBy, '|'), lambda x: trim(x))
    END AS names
  FROM legacy_promotable
),
exploded AS (
  SELECT n._id, n.fn, n.ln, g.i AS pos, n.names[g.i] AS recorded_name
  FROM named n, range(1, len(n.names) + 1) g(i)
  WHERE nullif(trim(n.names[g.i]), '') IS NOT NULL
)
SELECT e._id, e.fn, e.ln, e.pos, e.recorded_name,
       coalesce(a.person, e.recorded_name) AS name
FROM exploded e
LEFT JOIN legacy_collector_alias a
  ON legacy_name_key(a.alias) = legacy_name_key(e.recorded_name);

-- Pair grain: every name the pair ever recorded, in recordedBy position. What
-- the pair *is* — its parts, its login, which person it resolves to — is read
-- from here; who collected any one sample is read from the row grain above.
CREATE OR REPLACE VIEW legacy_collector_name AS
SELECT DISTINCT fn, ln, pos, recorded_name, name FROM legacy_row_collector;

-- A pair that names exactly one collector. Name parts and iNat accounts are
-- believed only from these: on a joint row, firstName/lastName describe the
-- group, and userLogin belongs to whoever happened to file it.
CREATE OR REPLACE VIEW legacy_solo_pair AS
SELECT fn, ln FROM legacy_collector_name GROUP BY fn, ln HAVING max(pos) = 1;

--
-- One row per SPELLING, all of a person's mapping to the one id — not just
-- the canonical one. ingest/person-overlay.csv names people by the name a
-- rebuild reproduces (src/apply-person-overlay.ts), and an alias line does
-- not stop 'Shaw Steinmetz' being a name the records reproduce. Keying only
-- on canonical spellings orphaned four staff decisions the moment the alias
-- CSV was filled in, silently reassigning nobody and losing four home
-- atlases. Downstream joins are unaffected: every one of them joins on
-- legacy_row_collector.name, which is canonical by construction.
CREATE TABLE legacy_person_name AS
WITH canonical AS (SELECT DISTINCT name FROM legacy_row_collector),
ids AS (
  SELECT name_key, nextval('entity_id_seq') AS person_id
  FROM (SELECT DISTINCT legacy_name_key(name) AS name_key FROM canonical)
),
spelling AS (
  SELECT name, legacy_name_key(name) AS name_key, 0 AS rank FROM canonical
  UNION ALL
  SELECT DISTINCT recorded_name, legacy_name_key(name), 1 FROM legacy_row_collector
),
-- One row per name, or a canonical spelling that is also somebody else's
-- recorded one would fan every downstream join out.
picked AS (
  SELECT name, name_key,
         row_number() OVER (PARTITION BY name ORDER BY rank, name_key) AS rn
  FROM spelling
)
SELECT p.name, p.name_key, i.person_id
FROM picked p JOIN ids i ON i.name_key = p.name_key
WHERE p.rn = 1;

-- Of the spellings that fold together, the one in use LAST — because a name
-- changes over time only when somebody corrects it, so the newest spelling is
-- the settled one, however few seasons it has had to accumulate rows. Three of
-- the four folds in 383k rows are that shape and none of them overlap: 'MaryJo
-- Mosby' through 2023 then 'Mary Jo Mosby' from 2025, 'AC Quinn' through 2024
-- then 'Ac Quinn', 'Jackson MacPherson' in 2024 then 'Jackson Macpherson'.
--
-- But only where the later spelling SUCCEEDS the earlier — first used after
-- the other was last used. 'Amy GRotta' is one row inside a 1,549-row run of
-- 'Amy Grotta', which is a keystroke and not a change of name, and under a
-- plain last-used rule one such stray in a final season would rename someone.
-- Interleaved spellings fall back to the one most rows carry.
--
-- Recency is the collection date, which is the only ordering the dump has:
-- the staged _ids are content hashes with no timestamp in them, and
-- dateLabelPrint is a batch print date in mixed formats. The catalogue
-- sequence (fieldNumber) orders all four groups the same way, so the two
-- available proxies agree. ingest/person-overlay.csv is where a display_name
-- row overrides the result — 'Ac Quinn' is a form title-casing initials
-- rather than anybody correcting anything, and that is a judgement about one
-- name, not a rule promotion can carry.
CREATE TABLE legacy_person_display AS
WITH spelling AS (
  SELECT n.person_id, c.name, count(*) AS rows_,
         min(r.p_date_start) AS first_used, max(r.p_date_start) AS last_used
  FROM legacy_row_collector c
  JOIN legacy_promotable r ON r._id = c._id
  JOIN legacy_person_name n ON n.name = c.name
  GROUP BY n.person_id, c.name
),
-- Only the spelling used latest can be the successor — its first use is after
-- everything else's last use, so its last use is the latest too. lead() over
-- that order therefore hands row 1 the runner-up's last use to clear.
ranked AS (
  SELECT s.*,
         row_number() OVER (PARTITION BY person_id
                            ORDER BY last_used DESC, rows_ DESC, name) AS by_recency,
         row_number() OVER (PARTITION BY person_id
                            ORDER BY rows_ DESC, name) AS by_count,
         lead(last_used) OVER (PARTITION BY person_id
                               ORDER BY last_used DESC, rows_ DESC, name) AS runner_up_last_used
  FROM spelling s
)
SELECT person_id,
       coalesce(
         max(name) FILTER (WHERE by_recency = 1
                             AND (runner_up_last_used IS NULL
                                  OR first_used > runner_up_last_used)),
         max(name) FILTER (WHERE by_count = 1)
       ) AS display_name
FROM ranked
GROUP BY person_id;

-- Name parts survive promotion: a label prints the initial and the whole
-- family name, which cannot be recovered from a joined display name
-- (Van Otterloo, Benitez Alvarez). See src/person-name.ts.
-- A joint row parts its names too, its columns being a list in recordedBy
-- order however the pair was written (legacy_name_list) — 'Ada | Bea' /
-- 'Collector | Trapper', 'Ada/ Bea' / 'Collector/ Trapper', or one shared
-- family name, 'Ada and Bea' / 'Collector' — read by position, behind
-- any solo row. Only solo rows used to count, so 9 of the 10 people who only
-- ever collected beside somebody had NULL parts, and the legacy export
-- blanked their half of the name columns on the 691 records they collected.
-- Columns that do not split into one name per collector part nobody, and
-- someone with only such rows keeps NULL parts: their label falls back to the
-- full name.
-- ...and only where that one name is the row's own: a pair whose recordedBy
-- names somebody else ('Mark Gorman' rows recorded by 'Pam Arion') would
-- otherwise hand Pam the name parts off Mark's columns. The comparison is
-- against what the row RECORDED, before aliasing — the alias says who the
-- name belongs to, not how that person's columns were filled in.
--
-- Where several pairs now feed one person, the parts come from the pair whose
-- columns spell the display name, so /people cannot show 'Jackson Macpherson'
-- and print 'J. MacPherson', and 'Barrett Barrett' aliased to Mary does not
-- part her as B. Barrett. A person the alias merged whose columns never spell
-- the surviving name keeps the other spelling's parts — same initial, same
-- family name, and ingest/person-overlay.csv for the rest.
CREATE TABLE legacy_person_parts AS
WITH listed AS (
  SELECT c.*, legacy_name_list(c.fn) AS fns, legacy_name_list(c.ln) AS lns,
         max(c.pos) OVER (PARTITION BY c.fn, c.ln) AS names_in_pair
  FROM legacy_collector_name c
),
parted AS (
  SELECT name, recorded_name, fn, ln, 0 AS joint
  FROM listed WHERE names_in_pair = 1
  UNION ALL
  SELECT name, recorded_name, trim(fns[pos]), trim(CASE WHEN len(lns) = 1 THEN lns[1] ELSE lns[pos] END), 1
  FROM listed
  WHERE names_in_pair > 1 AND len(fns) = names_in_pair AND len(lns) IN (1, names_in_pair)
)
SELECT person_id, fn, ln FROM (
  SELECT n.person_id, c.fn, c.ln,
         row_number() OVER (
           PARTITION BY n.person_id
           ORDER BY c.joint,
                    CASE WHEN legacy_name_key(concat_ws(' ', c.fn, c.ln))
                            = legacy_name_key(d.display_name) THEN 0 ELSE 1 END,
                    CASE WHEN c.name = d.display_name THEN 0 ELSE 1 END,
                    concat(c.fn, ' ', c.ln)
         ) AS rn
  FROM parted c
  JOIN legacy_person_name n ON n.name = c.name
  JOIN legacy_person_display d ON d.person_id = n.person_id
  WHERE legacy_name_key(c.recorded_name) = legacy_name_key(concat_ws(' ', c.fn, c.ln))
) ranked
WHERE rn = 1;

INSERT INTO person (entity_id, display_name, given_name, family_name)
SELECT d.person_id, d.display_name, nullif(p.fn, ''), nullif(p.ln, '')
FROM legacy_person_display d
LEFT JOIN legacy_person_parts p ON p.person_id = d.person_id;

-- Curation surfaces for the alias CSV, in the shape promote-determinations.sql
-- uses for determiner strings: what the file claims that matches nothing, and
-- what it has not covered yet.
--
-- The detector is the legacy iNat login. A login lands on a record because
-- somebody typed that record in, so two names filing under one login are
-- either one human spelled twice — 'Ed'/'Edward Lisowski', 'Shaw'/'Shawn
-- Steinmetz' — or a genuinely shared account, which several of these are and
-- which no rule can tell apart from the outside (pandg is the Pedersons,
-- molfamily the O'Loughlins, tom_julie two people). So it is a worklist for a
-- human, not a merge rule; an alias line drops its pair out by construction.
CREATE OR REPLACE VIEW legacy_collector_alias_unused AS
SELECT a.alias, a.person, a.basis
FROM legacy_collector_alias a
WHERE NOT EXISTS (
  SELECT 1 FROM legacy_row_collector c
  WHERE legacy_name_key(c.recorded_name) = legacy_name_key(a.alias)
);

CREATE OR REPLACE VIEW legacy_collector_duplicate_candidate AS
WITH person_row AS (
  SELECT c._id, n.person_id
  FROM legacy_row_collector c
  JOIN legacy_person_name n ON n.name = c.name
),
filed AS (
  SELECT r.userLogin AS login, pr.person_id, count(*) AS records
  FROM legacy_promotable r
  JOIN person_row pr ON pr._id = r._id
  WHERE r.userLogin <> ''
  GROUP BY 1, 2
),
-- Two names on one row collected together, so they are a pair and not a
-- person spelled twice, however much of a login they share. Dropping them is
-- what keeps the worklist to names a human might actually merge: the couples
-- who share an account are most of the raw signal and none of the work.
joint AS (
  SELECT DISTINCT a.person_id AS p1, b.person_id AS p2
  FROM person_row a
  JOIN person_row b ON b._id = a._id AND b.person_id <> a.person_id
),
standalone AS (
  SELECT f.* FROM filed f
  WHERE NOT EXISTS (
    SELECT 1 FROM filed g
    JOIN joint j ON j.p1 = f.person_id AND j.p2 = g.person_id
    WHERE g.login = f.login
  )
)
SELECT s.login, s.person_id, d.display_name, s.records
FROM standalone s
JOIN legacy_person_display d ON d.person_id = s.person_id
WHERE s.login IN (SELECT login FROM standalone GROUP BY login HAVING count(*) > 1);

-- Every (fn, ln) pair resolves to the person named first in its recordedBy —
-- the primary collector, whose sample numbering the rows carry. Downstream
-- joins still key on the raw pair; the joint pairs now land on a real person.
--
-- Exactly one row per pair, or every downstream join fans out (a pair mapped
-- to two people duplicates its samples, and with them its specimens). Five
-- pairs in 383k rows disagree with themselves about who was listed first —
-- 'Mark Gorman' rows whose recordedBy starts 'Pam Arion', 'Amy Grotta' rows
-- spelled 'Amy GRotta'. The pair's own name columns break the tie, and plain
-- name order breaks it when none matches, so the choice is deterministic;
-- the person not chosen still exists and still lands in sample_collector.
-- On a joint row the columns name both, 'Ada | Bea' / 'Collector', so
-- it is the first name in them that breaks the tie. Matching the whole
-- columns never matched a joint pair, so name order made Dan the primary of
-- 71 samples whose every row lists the other first, and the export wrote their
-- 1,934 records in the reverse order to the legacy file's.
CREATE TABLE legacy_person_map AS
SELECT fn, ln, person_id FROM (
  SELECT c.fn, c.ln, n.person_id,
         row_number() OVER (
           PARTITION BY c.fn, c.ln
           ORDER BY CASE WHEN lower(c.name) = lower(concat_ws(' ', c.fn, c.ln)) THEN 0 ELSE 1 END,
                    CASE WHEN lower(c.name) = lower(concat_ws(' ', legacy_name_list(c.fn)[1],
                                                                   legacy_name_list(c.ln)[1])) THEN 0 ELSE 1 END,
                    c.name
         ) AS rn
  FROM legacy_collector_name c
  JOIN legacy_person_name n ON n.name = c.name
  WHERE c.pos = 1
) ranked
WHERE rn = 1;

-- iNat accounts: the account a person actually files under, measured by how
-- many of their records carry it (beeline-eft).
--
-- A login is not a name. It appears on a record because someone typed that
-- record in, so an active volunteer's login also lands on records they
-- entered for other people: 'amelathopoulos' sits on 3,019 of Andony's rows
-- and 151 of Emily Carlson's. Treating that spread as ambiguity discarded the
-- busiest — most trustworthy — logins and left the person bound to whatever
-- stray survived, so one typo'd row beat three thousand good ones. Weight
-- decides both directions instead: the account belongs to whoever files most
-- under it, and a person is bound to the login most of their records carry.
INSERT INTO inat_account (person_id, inat_user_id, login)
WITH login_person AS (
  SELECT r.userLogin AS login, try_cast(r.userId AS BIGINT) AS uid,
         m.person_id, count(*) AS records
  FROM legacy_promotable r
  JOIN legacy_solo_pair sp ON sp.fn IS NOT DISTINCT FROM r.fn AND sp.ln IS NOT DISTINCT FROM r.ln
  JOIN legacy_person_map m ON m.fn IS NOT DISTINCT FROM r.fn AND m.ln IS NOT DISTINCT FROM r.ln
  WHERE r.userLogin <> '' AND try_cast(r.userId AS BIGINT) IS NOT NULL
  GROUP BY 1, 2, 3
),
-- Whose account it is. Keyed on uid, not the login string: the same account
-- can appear under an old and a new name, and inat_user_id is what is
-- actually unique. A tie names nobody — two people with equal claim on one
-- account is a person-split to investigate, not a coin to flip.
owned AS (
  SELECT * FROM login_person
  QUALIFY row_number() OVER (PARTITION BY uid ORDER BY records DESC, person_id) = 1
      AND records > coalesce(lead(records) OVER (PARTITION BY uid ORDER BY records DESC, person_id), 0)
)
-- One row per person: of the accounts they own, the one they file under.
SELECT person_id, uid, login FROM owned
QUALIFY row_number() OVER (PARTITION BY person_id ORDER BY records DESC, login) = 1;

-- ── Samples ─────────────────────────────────────────────────────────────
-- One sample per (person, start date, sample number) — and per observation,
-- where the rows of one such group name more than one. One observation is
-- one sample: several claiming one number is the collector's error, which
-- the legacy system kept by merging them and which this keeps by NOT merging
-- them, so each is the sample its pins describe, with its own place, and the
-- duplicate number shows as what it is (Peter, 2026-10-04, beeline-0199).
-- obs_key is NULL for every other row, so a group naming one observation, or
-- none, or one plus rows with no link at all, stays one sample as before. On
-- the 2026-10-04 corpus 434 groups split, every row of them carrying a link.
-- Each observation numbers its own specimens from 1, which is why
-- legacy_ranked keys reprints on the observation in exactly these groups.
CREATE TABLE legacy_row_observation AS
WITH linked AS (
  SELECT r._id, m.person_id, r.sid, r.p_date_start,
         CASE WHEN regexp_matches(r.url, '/observations/[0-9]+$') THEN r.p_inat_obs_id END AS obs
  FROM legacy_promotable r
  JOIN legacy_person_map m ON m.fn IS NOT DISTINCT FROM r.fn AND m.ln IS NOT DISTINCT FROM r.ln
), several AS (
  SELECT person_id, sid, p_date_start
  FROM linked
  GROUP BY person_id, sid, p_date_start
  HAVING count(DISTINCT obs) > 1
)
SELECT l._id,
       CASE WHEN sv.person_id IS NOT NULL THEN l.obs END AS obs_key
FROM linked l
LEFT JOIN several sv
  ON sv.person_id = l.person_id AND sv.sid IS NOT DISTINCT FROM l.sid
 AND sv.p_date_start IS NOT DISTINCT FROM l.p_date_start;

-- Descriptive fields take the representative row (min _id); within-group
-- disagreement becomes a sample_promotion_finding below.
CREATE TABLE legacy_sample_map AS
SELECT
  m.person_id,
  r.sid, r.p_date_start, k.obs_key,
  coalesce(max(r.p_date_end), r.p_date_start)      AS date_end,
  count(*)                                          AS specimen_count,
  arg_min(r.country, r._id)                         AS country,
  arg_min(r.stateProvince, r._id)                   AS state_province,
  arg_min(r.county, r._id)                          AS county,
  arg_min(r.locality, r._id)                        AS locality,
  arg_min(r.samplingProtocol, r._id)                AS protocol,
  arg_min(r.p_inat_obs_id, r._id)                   AS inat_obs_id,
  -- The host is named from the first of the five plant columns that has
  -- anything in it, and its rank is WHICH COLUMN supplied it (italics are
  -- derived from rank and a name cannot be read for it, schema/030) — except
  -- in the two hand-typed shapes below, where the column is not the rank.
  -- Same arg_min key for name and rank, so both come off the same row.
  -- Facts about botanical names, surveyed on the 2026-11-13 production store
  -- (beeline-32ow): the old Beeline's own plant screens, and iNaturalist
  -- through it, fill speciesPlant with the whole binomial, "Solidago
  -- canadensis"; 354 of the 396,877 rows were typed by hand instead, with the
  -- genus in genusPlant and only the epithet, "canadensis", in speciesPlant.
  -- Taken as it stands that stored "canadensis" at rank species, which is not
  -- a name anybody can look up and prints without its genus. And 230 rows
  -- have the whole binomial in genusPlant and nothing in speciesPlant, which
  -- stored a two-word name at rank genus, which prints in the wrong style.
  --   epithet only: speciesPlant is one lower-case word and genusPlant one
  --                 capitalised word  ->  "Genus epithet", rank species.
  --   binomial in genusPlant: genusPlant is a capitalised word and a
  --                 lower-case one, speciesPlant empty  ->  as written, species.
  -- Everything else is left as it was, including a trinomial, a hybrid and a
  -- name with stray whitespace in speciesPlant: those are written whole and
  -- the rules above do not claim to recognise them. Repeated, with the same
  -- patterns, by migrations/0091-host-name-from-genus-and-epithet.sql, which
  -- repairs stores that will never be promoted again.
  arg_min(CASE
    WHEN regexp_full_match(coalesce(r.speciesPlant, ''), '[a-z][a-z-]*')
     AND regexp_full_match(coalesce(r.genusPlant, ''), '[A-Z][a-z-]+')
      THEN concat(r.genusPlant, ' ', r.speciesPlant)
    ELSE coalesce(
      nullif(r.speciesPlant, ''), nullif(r.genusPlant, ''), nullif(r.familyPlant, ''),
      nullif(r.orderPlant, ''), nullif(r.phylumPlant, ''))
  END, r._id)                                       AS host_name,
  arg_min(CASE
    WHEN regexp_full_match(coalesce(r.speciesPlant, ''), '[a-z][a-z-]*')
     AND regexp_full_match(coalesce(r.genusPlant, ''), '[A-Z][a-z-]+')                THEN 'species'
    WHEN nullif(r.speciesPlant, '') IS NULL
     AND regexp_full_match(coalesce(r.genusPlant, ''), '[A-Z][a-z-]+ [a-z][a-z-]*')   THEN 'species'
    WHEN nullif(r.speciesPlant, '') IS NOT NULL THEN 'species'
    WHEN nullif(r.genusPlant, '')   IS NOT NULL THEN 'genus'
    WHEN nullif(r.familyPlant, '')  IS NOT NULL THEN 'family'
    WHEN nullif(r.orderPlant, '')   IS NOT NULL THEN 'order'
    WHEN nullif(r.phylumPlant, '')  IS NOT NULL THEN 'phylum'
  END, r._id)                                       AS host_rank,
  arg_min(r.p_lat, r._id)                           AS lat,
  arg_min(r.p_lon, r._id)                           AS lon,
  arg_min(r.p_uncertainty, r._id)                   AS uncertainty,
  arg_min(r.p_elevation, r._id)                     AS elevation,
  nextval('entity_id_seq')                          AS sample_id
FROM legacy_promotable r
JOIN legacy_person_map m ON m.fn IS NOT DISTINCT FROM r.fn AND m.ln IS NOT DISTINCT FROM r.ln
JOIN legacy_row_observation k ON k._id = r._id
GROUP BY m.person_id, r.sid, r.p_date_start, k.obs_key;

INSERT INTO sample (entity_id, kind, sample_number,
                    date_start, date_end, specimen_count, inat_observation_id,
                    host_name_as_observed, host_rank, country, state_province, county,
                    locality, protocol)
-- kind is the method's: trap where the method the text maps to is a trap, net otherwise (a text method_text
-- does not list, or none, gives net). setSampleMethodRow keeps it so afterwards (beeline-ni5m.15, stage three).
SELECT s.sample_id, CASE WHEN d.is_trap THEN 'trap' ELSE 'net' END,
       s.sid, s.p_date_start, s.date_end, s.specimen_count, s.inat_obs_id,
       -- No host where the name is a taxon that means none: old Beeline copied
       -- iNaturalist's taxon into its plant columns, Homo sapiens (a user's
       -- flag) included, on 1,360 rows of the 2026-11-15 production store
       -- (inat_taxon_not_a_host, beeline-rfkj.11).
       CASE WHEN x.name IS NULL THEN s.host_name END,
       CASE WHEN x.name IS NULL THEN s.host_rank END,
       -- Country to ISO 3166-1 alpha-3, matching the 'USA' that most records
       -- already carry. Canada arrived spelled both ways, splitting British
       -- Columbia's records as well as the Yukon's. MX is in no old record;
       -- it is here because a staff correction writes Mexico's as the
       -- export does (legacyCountry, src/app/sample-edit.ts), and a rebuild
       -- must read it back.
       CASE nullif(s.country, '') WHEN 'CA' THEN 'CAN' WHEN 'NZ' THEN 'NZL' WHEN 'MX' THEN 'MEX'
                                  ELSE nullif(s.country, '') END,
       nullif(s.state_province, ''),
       nullif(s.county, ''), nullif(s.locality, ''), nullif(s.protocol, '')
FROM legacy_sample_map s
LEFT JOIN inat_taxon_not_a_host x ON x.name = s.host_name
LEFT JOIN method_text mt ON mt.text = s.protocol
LEFT JOIN method d ON d.code = mt.method_code;

-- Each sample's method, from the method as written through method_text
-- (beeline-ni5m.15): what the migration that introduced sample_method does to
-- a deployed store. A text method_text does not list gives no row, and the
-- sample is on sample_without_method. The text stays in sample.protocol as
-- the old records wrote it.
INSERT INTO sample_method (sample_id, method_code, trap_count)
SELECT s.entity_id, t.method_code, CASE WHEN d.is_trap THEN t.trap_count END
FROM sample s
JOIN legacy_sample_map m ON m.sample_id = s.entity_id
JOIN method_text t ON t.text = s.protocol
JOIN method d ON d.code = t.method_code;

-- Geography assigns the atlas, through the lookup that also knows the
-- regions no atlas covers (schema/010). No row here means one thing —
-- outside the six — and qc_rule_place_unrecognised is what fires when the
-- place did not resolve at all (beeline-lcl). A satellite row rather than a
-- column on sample so it stays writable (beeline-6e9).
INSERT INTO sample_atlas (sample_id, atlas_id)
SELECT s.sample_id, reg.atlas_id
FROM legacy_sample_map s
JOIN atlas_region reg ON reg.state_province = nullif(s.state_province, '')
WHERE reg.atlas_id IS NOT NULL;

-- Everyone who collected each sample, primary first. A sample can gather rows
-- recorded both jointly and solo, and the O'Loughlins wrote their pair in both
-- orders, so a person is taken once at their earliest position and the whole
-- list is renumbered with the primary pinned to 1.
--
-- Read from the rows the sample is made of (legacy_row_collector, keyed by
-- _id), never from everything the (fn, ln) pair ever recorded: a name that
-- appears on one row belongs on that row's sample and nowhere else. The pair
-- rollup put Pam Arion, named once, on all 1,675 of Mark Gorman's samples,
-- and each of them then printed a two-person collecting pair (beeline-eyk).
--
-- The primary is unioned in unconditionally, because the sample carries their
-- numbering by definition (legacy_sample_map keys on them) — a sample all of
-- whose rows name somebody else is still theirs, with that somebody else
-- beside them. Position 1 IS the primary collector (beeline-6e9 dropped the
-- collector_id column this used to have to agree with), so without this a
-- sample could have no head at all — sample_primary_collector_invalid names
-- that state.
INSERT INTO sample_collector (sample_id, person_id, position)
SELECT sample_id, person_id,
       row_number() OVER (PARTITION BY sample_id ORDER BY is_primary DESC, first_pos, person_id)
FROM (
  SELECT sample_id, person_id, min(pos) AS first_pos, max(is_primary) AS is_primary
  FROM (
    SELECT s.sample_id, n.person_id, c.pos,
           CASE WHEN n.person_id = s.person_id THEN 1 ELSE 0 END AS is_primary
    FROM legacy_promotable r
    JOIN legacy_person_map m ON m.fn IS NOT DISTINCT FROM r.fn AND m.ln IS NOT DISTINCT FROM r.ln
    JOIN legacy_row_observation k ON k._id = r._id
    JOIN legacy_sample_map s
      ON s.person_id = m.person_id AND s.sid IS NOT DISTINCT FROM r.sid AND s.p_date_start = r.p_date_start
     AND s.obs_key IS NOT DISTINCT FROM k.obs_key
    JOIN legacy_row_collector c ON c._id = r._id
    JOIN legacy_person_name n ON n.name = c.name
    UNION ALL
    SELECT s.sample_id, s.person_id, 1, 1 FROM legacy_sample_map s
  ) named
  GROUP BY sample_id, person_id
) g;

-- ── Locations ───────────────────────────────────────────────────────────
-- Production Mongo has no coordinate provenance (nothing obscured-marked
-- either), so everything lands as source 'legacy_import'; phase-3 sync can
-- upgrade. Elevations were derived by OBP-Server from SRTM tiles — one
-- shared source row, since per-record tile identity is unrecoverable.
INSERT INTO elevation_source (description)
VALUES ('legacy verbatimElevation: OBP-Server SRTM 1-arc-second lookup, tile unrecorded');

-- The legacy elevation's derived-from point is the sample's own coordinates:
-- OBP-Server read the DEM at the coordinates it stored, and those are the
-- ones arriving here. Recording them says so, and means a later coordinate
-- upgrade makes the inherited elevation visibly stale (schema/170) rather
-- than silently wrong.
INSERT INTO sample_location (sample_id, latitude, longitude,
                             coordinate_uncertainty_m, elevation_m,
                             elevation_source_id,
                             elevation_latitude, elevation_longitude, source)
SELECT s.sample_id, s.lat, s.lon, s.uncertainty, s.elevation,
       CASE WHEN s.elevation IS NOT NULL
            THEN (SELECT entity_id FROM elevation_source
                  WHERE description LIKE 'legacy verbatimElevation%') END,
       CASE WHEN s.elevation IS NOT NULL THEN s.lat END,
       CASE WHEN s.elevation IS NOT NULL THEN s.lon END,
       'legacy_import'
FROM legacy_sample_map s
WHERE s.lat IS NOT NULL AND s.lon IS NOT NULL;

-- ── Specimens ───────────────────────────────────────────────────────────
-- specimen_number is 1..N *within the sample* (schema/030), and a sample can
-- now gather staged rows that legacy numbered in separate series: the
-- O'Loughlins' trap line was recorded both as "Michael and Dan O'Loughlin"
-- and as "Michael O'Loughlin", each numbered from 1, and both spellings
-- resolve to one person and therefore one sample (beeline-77j). Copying the
-- legacy number would collide on (sample_id, specimen_number) for 20 samples,
-- so the number is assigned here, per sample, ordered by the legacy number
-- and then by _id so a re-run assigns the same numbers.
--
-- Every staged row keeps its own specimen: the two series may or may not be
-- the same physical bees (same print date, different fieldNumber batches,
-- determinations on only one side — beeline-vyq), and ingestion does not get
-- to decide that by dropping rows. fieldNumber, the identity that is
-- physically on the label, rides along untouched.
CREATE TABLE legacy_specimen_number AS
SELECT r._id,
       s.sample_id,
       CAST(row_number() OVER (PARTITION BY s.sample_id
                               ORDER BY r.p_specimen_number, r._id) AS INTEGER) AS specimen_number
FROM legacy_promotable r
JOIN legacy_person_map m ON m.fn IS NOT DISTINCT FROM r.fn AND m.ln IS NOT DISTINCT FROM r.ln
JOIN legacy_row_observation k ON k._id = r._id
JOIN legacy_sample_map s
  ON s.person_id = m.person_id AND s.sid = r.sid
 AND s.p_date_start IS NOT DISTINCT FROM r.p_date_start
 AND s.obs_key IS NOT DISTINCT FROM k.obs_key;

INSERT INTO specimen (sample_id, specimen_number, field_number)
SELECT n.sample_id, n.specimen_number, nullif(r.fieldNumber, '')
FROM legacy_specimen_number n
JOIN legacy_promotable r ON r._id = n._id;

-- ── Within-sample disagreement (beeline-o8g) ────────────────────────────
-- The rows behind one sample can disagree on a descriptive field; the
-- representative (min _id) value was kept above, and the disagreement is
-- persisted as a sample-keyed finding — once staging is gone the model
-- alone cannot re-derive it. An empty value is "no opinion", not a
-- disagreement (a kept blank already surfaces through the missing_* rules).
-- This is also the entire residual of the errorFlags reconciliation:
-- legacy flagged per row, we flag per sample.
INSERT INTO sample_promotion_finding (sample_id, rule_name, details)
WITH member AS (
  SELECT s.sample_id, r.country, r.stateProvince, r.county, r.locality,
         r.samplingProtocol, r.p_lat, r.p_lon
  FROM legacy_promotable r
  JOIN legacy_person_map m ON m.fn IS NOT DISTINCT FROM r.fn AND m.ln IS NOT DISTINCT FROM r.ln
  JOIN legacy_row_observation k ON k._id = r._id
  JOIN legacy_sample_map s
    ON s.person_id = m.person_id AND s.sid = r.sid
   AND s.p_date_start IS NOT DISTINCT FROM r.p_date_start
   AND s.obs_key IS NOT DISTINCT FROM k.obs_key
), field_value AS (
  SELECT sample_id, 'country' AS field, nullif(country, '') AS value FROM member
  UNION ALL SELECT sample_id, 'state_province', nullif(stateProvince, '') FROM member
  UNION ALL SELECT sample_id, 'county', nullif(county, '') FROM member
  UNION ALL SELECT sample_id, 'locality', nullif(locality, '') FROM member
  UNION ALL SELECT sample_id, 'protocol', nullif(samplingProtocol, '') FROM member
  UNION ALL SELECT sample_id, 'coordinates',
    CASE WHEN p_lat IS NOT NULL AND p_lon IS NOT NULL
         THEN concat(p_lat, ' ', p_lon) END FROM member
)
SELECT sample_id, 'within_sample_disagreement',
       concat(field, ': ', array_to_string(list_sort(list(DISTINCT value)), ' | '))
FROM field_value
WHERE value IS NOT NULL
GROUP BY sample_id, field
HAVING count(DISTINCT value) > 1;

-- ── The observations behind each sample (beeline-0199) ──────────────────
-- A legacy record names its observation in its URL, and the merge above can
-- put records from several observations into one sample: the reference
-- system's way of keeping a collector's error, since several observations
-- claiming one sample number is one (Peter, 2026-10-04). Only staging can see
-- it, so it is written down here; sample_claiming_observation (schema/108)
-- reads it. A URL pointing anywhere but an observation names none.
INSERT INTO sample_legacy_observation (sample_id, inat_observation_id)
SELECT DISTINCT s.sample_id, r.p_inat_obs_id
FROM legacy_promotable r
JOIN legacy_person_map m ON m.fn IS NOT DISTINCT FROM r.fn AND m.ln IS NOT DISTINCT FROM r.ln
JOIN legacy_row_observation k ON k._id = r._id
JOIN legacy_sample_map s
  ON s.person_id = m.person_id AND s.sid = r.sid
 AND s.p_date_start IS NOT DISTINCT FROM r.p_date_start
 AND s.obs_key IS NOT DISTINCT FROM k.obs_key
WHERE r.p_inat_obs_id IS NOT NULL
  AND regexp_matches(r.url, '/observations/[0-9]+$');

-- ── Where iNaturalist and the import disagree about the coordinates ──────
--
-- A sample whose coordinates came from iNaturalist, against the pair the
-- legacy dump staged for the same observation. Promotion resolves this
-- silently today: ingest/promote-observations.sql overwrites sample_location
-- unconditionally, `source` included, so iNaturalist wins and the imported
-- pair is gone with no record that it ever differed. Those imported
-- coordinates are the ones already printed on labels (CONTEXT.md), so the
-- disagreement is a label and a record saying different things.
--
-- 200 METRES, and the threshold is doing real work rather than filtering
-- noise. Every staged coordinate carries exactly four decimal places, so the
-- export can only account for about 6 m — but the corpus disagrees far more
-- widely than that: 23,284 samples differ by 20-200 m, which is genuine
-- movement and far too many for anyone to look at. Above 200 m there are 310,
-- and split at the 1 March line schema/102 drew at the time only SIX are in
-- the open season.
-- That is a worklist; the 304 settled ones are the wild west and nobody is
-- going to work through them (Peter, 2026-08-29).
--
-- The extremes are not drift at all. The worst is a SIGN FLIP — one sample
-- staged at -120.701 and now carrying +120.701, Oregon against central Asia —
-- and others move a clean 3° of latitude, which is a typo somewhere rather
-- than an observer refining a pin.
--
-- A REPORT, NOT A QC RULE, and explicitly a stopgap. Which side is right is a
-- staff judgement, and sometimes it is plainly the import. The real answer is
-- that overwriting a sample's coordinates is a CHANGE and should be recorded
-- as an event the way ADR 0007 records changes to a person — this view only
-- describes the symptom, and it can only do so while the staging that holds
-- the original is still here.
CREATE OR REPLACE VIEW legacy_location_conflict AS
SELECT sample_id, date_end, source, legacy_latitude, legacy_longitude,
       latitude, longitude, CAST(round(metres) AS INTEGER) AS metres_apart
FROM (
  SELECT s.entity_id AS sample_id, s.date_end, l.source,
         l.latitude, l.longitude,
         min(try_cast(o.decimalLatitude AS DOUBLE))  AS legacy_latitude,
         min(try_cast(o.decimalLongitude AS DOUBLE)) AS legacy_longitude
  FROM sample s
  JOIN sample_location l ON l.sample_id = s.entity_id
  JOIN legacy_occurrence o
    ON try_cast(regexp_extract(o.url, '([0-9]+)$', 1) AS BIGINT) = s.inat_observation_id
  -- Only where iNaturalist answered: a row still carrying legacy_import
  -- coordinates has nothing to disagree with.
  WHERE l.source IN ('inat_public', 'inat_trusted')
  GROUP BY 1, 2, 3, 4, 5
) paired,
-- Degrees to metres, roughly and deliberately: 1° of latitude is ~111,320 m
-- and a longitude degree is shorter by cos(latitude), ~0.71 at 45°N. Taking
-- the larger axis rather than the true distance is enough for a threshold
-- this coarse, and keeps the view free of trigonometry a port would rewrite.
LATERAL (SELECT 111320 * greatest(abs(paired.latitude - paired.legacy_latitude),
                                  abs(paired.longitude - paired.legacy_longitude) * 0.71) AS metres) d
WHERE paired.legacy_latitude IS NOT NULL AND d.metres > 200;
COMMENT ON VIEW legacy_location_conflict IS 'Samples whose iNaturalist coordinates disagree with the pair the legacy dump staged for the same observation by more than 200 m — 310 on the dev store, of which only 6 are in the open season. A report rather than a worklist or a QC rule: which side is right is a staff judgement, and the worst case is a sign flip in the import. Lives only while the legacy staging does; the durable answer is recording the overwrite as an event (ADR 0007).';

-- Old Beeline's printed labels, reached to the specimen they were printed for
-- (beeline-pmze.3, schema/184). The label's link names an old record by _id,
-- which survives a rebuild; the specimen is found through the records
-- promotion numbered (legacy_specimen_number) or, for a second print it set
-- aside, through legacy_duplicate_record. Lives here, not in schema/, because
-- legacy_specimen_number is made by this file.
CREATE OR REPLACE VIEW old_label_specimen AS
SELECT c.sheet_sha256, c.page, c.cell, c.legacy_id, c.matched_by, c.matched_value,
       l.number_text AS printed_number,
       t.specimen_id,
       t.second_print,
       sp.field_number AS current_number,
       (l.number_text IS DISTINCT FROM sp.field_number) AS number_differs
FROM old_label_link_current c
JOIN old_printed_label l
  ON l.sheet_sha256 = c.sheet_sha256 AND l.page = c.page AND l.cell = c.cell
JOIN (
  SELECT n._id, s.entity_id AS specimen_id, false AS second_print
  FROM legacy_specimen_number n
  JOIN specimen s ON s.sample_id = n.sample_id AND s.specimen_number = n.specimen_number
  UNION ALL
  SELECT d._id, d.specimen_id, true AS second_print
  FROM legacy_duplicate_record d
) t ON t._id = c.legacy_id
JOIN specimen sp ON sp.entity_id = t.specimen_id
WHERE c.legacy_id IS NOT NULL;
COMMENT ON VIEW old_label_specimen IS 'Each old Beeline label whose current link names an old record, with the specimen that record became (beeline-pmze.3): the number printed, the specimen''s current field number, and whether they differ (old Beeline printed some numbers that it later gave to other bees, so a differing number is a label printed under an earlier number, not an error). second_print marks a record promotion set aside as a second print of the specimen. A label with no link, or a person''s answer that it belongs to no record, is not here; the labels of an unlinked sheet kind are shown to staff only.';
