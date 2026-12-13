-- Observation history (restored from the sketch now that phase 3 builds it).
-- sync_run and observation_load are append-only; the pipeline is a pure
-- transform over these rows — that's what makes it re-runnable. Both are entities (ADR 0002): findings and
-- corrections about staged observations anchor on load rows.

CREATE TABLE sync_run (
  entity_id     INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  source        TEXT NOT NULL,
  authenticated BOOLEAN NOT NULL,
  window_start  DATE,
  window_end    DATE,
  updated_since TIMESTAMPTZ,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at  TIMESTAMPTZ,
  observer_user_id BIGINT,
  fetched_by_id BOOLEAN DEFAULT false
);
COMMENT ON TABLE sync_run IS 'One execution of a fetch over one source+window. Runs are transactional: an incomplete run persists nothing, so a present row with null completed_at cannot occur — the column survives for the day that invariant needs loosening.';
COMMENT ON COLUMN sync_run.source IS 'What the run fetched: an iNat project id (provenance only, never atlas assignment, which is geographic), observation-ids for a run that asked for particular observations (fetched_by_id), or specimen-field:<field id> for the nightly fetch of the observations carrying one of the specimen-number fields (specimen_number_field, schema/061). A specimen-field run covers no project: its observations are not samples, deletion detection (qc_rule_observation_missing_upstream) never reads them, and no project watermark is read from them.';
COMMENT ON COLUMN sync_run.authenticated IS 'Unauthenticated runs abort unless explicitly requested (dev only) — never silently anonymous: an anonymous fetch sees no private coordinates and must not masquerade as a trusted read.';
COMMENT ON COLUMN sync_run.updated_since IS 'Non-null = an incremental run: only observations updated at/after this instant were requested. Such a run proves nothing about absence (not-updated is not gone), so deletion detection (qc_rule_observation_missing_upstream) ignores it as a covering run; presence rows it writes still count.';
COMMENT ON COLUMN sync_run.observer_user_id IS 'Set on a run that asked for one iNaturalist user''s observations, as the dashboard''s "Check iNaturalist now" does (beeline-yso). Such a run covers that observer and nobody else: deletion detection counts it only for their observations, and it never sets the nightly''s incremental watermark.';
COMMENT ON COLUMN sync_run.fetched_by_id IS 'True on a run that asked for particular observations by id rather than for a project: the observations samples cite that no sync had read (beeline-7vsw), source ''observation-ids''. It proves nothing about any observation it did not ask for, so deletion detection never counts it as a covering run; it names no project, so no project''s watermark reads it.';

CREATE TABLE observation_load (
  entity_id    INTEGER PRIMARY KEY DEFAULT nextval('entity_id_seq'),
  inat_id      BIGINT NOT NULL,
  sync_run_id  INTEGER NOT NULL REFERENCES sync_run(entity_id),
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  content      JSON NOT NULL,
  content_hash TEXT NOT NULL
);
COMMENT ON TABLE observation_load IS 'Append-only: a new row only when the whitelisted projection''s hash changes. The projection is the v2 fields parameter itself — the API returns only what we whitelist.';
COMMENT ON COLUMN observation_load.content_hash IS 'sha256 of the canonical (recursively key-sorted) JSON projection.';

-- Not an entity (ADR 0002): nothing anchors on a presence fact — it is pure
-- bookkeeping for deletion detection, keyed by what it witnesses.
--
-- A run writes a row for every observation it returns. The nightly and the
-- weekly sweep then delete each row that a later run of the same source has
-- repeated (pruneSightings, src/sync-inat.ts, beeline-amdt): deletion
-- detection asks which sources have returned an observation and when any
-- last did, and the latest sighting by each source answers both. So the
-- table holds about one row per observation and source, not one per run.
CREATE TABLE observation_seen (
  sync_run_id INTEGER NOT NULL REFERENCES sync_run(entity_id),
  inat_id     BIGINT NOT NULL,
  PRIMARY KEY (sync_run_id, inat_id)
);
COMMENT ON TABLE observation_seen IS 'The observations each run returned, changed or not, kept until a later run of the same source has returned them again and the nightly has removed the earlier row: after a nightly, the latest sighting of each observation by each source. Loads are hash-deduped, so a missing load row cannot distinguish unchanged from gone — deletion detection (qc_rule_observation_missing_upstream) reads presence from here instead.';

-- The other half of what a by-id run learns (beeline-wcc6). A sample can cite
-- an observation no sync ever returned: the legacy records link 474 that were
-- deleted before Beeline's first sync. observation_seen cannot say so, since
-- it records only what came back, and a by-id run proves nothing about an
-- observation it did not ask for. What it does prove is that iNaturalist
-- answered without the ones it did ask for, and that is kept here, keyed by
-- the id it is about, as inat_place_absent keeps the same verdict on a place.
--
-- A row is removed when a by-id run gets the observation back. A project
-- sweep that returns it leaves the row, and needs no DELETE per observation
-- to be right: every reader asks for an id here AND no observation_field row,
-- which is "iNaturalist has never given Beeline this observation, and said
-- so". The nightly keeps asking for those (src/app/jobs/registry.ts
-- refreshCitedObservations), which is what would notice one returning.
--
-- Not an entity (ADR 0002): nothing anchors on an absence.
CREATE TABLE observation_absent (
  inat_id      BIGINT PRIMARY KEY,
  absent_since TIMESTAMPTZ NOT NULL DEFAULT now(),
  asked_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE observation_absent IS 'Observation ids a by-id run asked iNaturalist for and did not get back: deleted upstream (or hidden from the token that asked) while a sample still cites them. Removed when a later by-id run returns the observation. A sample whose observation is here and not in observation_field is flagged observation_missing_upstream, and its page says the observation is no longer on iNaturalist.';
COMMENT ON COLUMN observation_absent.absent_since IS 'The first time iNaturalist answered without it. Stays put while it stays absent, because the flag quotes it and a waiver is tied to what the flag says (schema/050).';
COMMENT ON COLUMN observation_absent.asked_at IS 'The last time iNaturalist was asked and answered without it: how old the verdict is.';

-- The shredded form of each observation's current load, stored rather than
-- derived. With observation_place and observation_locality (schema/065), it is one of three places where the output of a view is kept.
--
-- observation_current_fields (schema/105) is the definition and stays the
-- definition; this is its materialisation, and everything downstream reads
-- this. The reason is cost: shredding 63k JSON projections takes ~200 ms,
-- almost all of it in the two correlated `$.ofvs` subqueries, and three QC
-- rules read it — so the whole qc_finding union cost ~670 ms and the
-- flagship page, both listings, printability and the record pages each paid
-- it. Reading this instead takes the union to ~205 ms (beeline-2c3.36).
--
-- Storing derived data is exactly what schema/050 forbids for findings, and
-- the exception is licensed by a property findings do not have: this table's
-- only input is observation_load, which nothing but a sync writes. A finding
-- also depends on `sample` (the in-app editor writes it and promises the
-- flags update immediately) and on `specimen` (printing), so a stored
-- finding would need invalidating from three directions; this needs it from
-- one. `refreshObservationFields` (src/refresh-observation-fields.ts) runs
-- inside the sync run's own transaction, so loads and their shredded form
-- agree at every commit boundary, and again at the head of promotion, which
-- is how a reseeded or hand-staged store gets one at all. Disagreement has a
-- name: observation_field_stale (schema/105).
--
-- Not an entity (ADR 0002): nothing anchors on a shredded field — it is the
-- load row it came from that things anchor on, and this is keyed by what it
-- describes.
CREATE TABLE observation_field (
  inat_id                    BIGINT PRIMARY KEY,
  observed_on                DATE,
  latitude                   DOUBLE,
  longitude                  DOUBLE,
  private_latitude           DOUBLE,
  private_longitude          DOUBLE,
  positional_accuracy        INTEGER,
  public_positional_accuracy INTEGER,
  geoprivacy                 TEXT,
  taxon_geoprivacy           TEXT,
  viewer_trusted             BOOLEAN,
  user_id                    BIGINT,
  user_login                 TEXT,
  place_guess                TEXT,
  host_taxon_id              BIGINT,
  host_taxon_name            TEXT,
  host_is_tracheophyte       BOOLEAN,
  quality_grade              TEXT,
  sample_number_raw          TEXT,
  specimen_count_raw         TEXT,
  -- Append only. The refresh matches columns by name but decides whether a row
  -- changed by comparing whole rows by position, and observation_field_stale
  -- compares with EXCEPT, so column ORDER here is load-bearing and must match
  -- observation_current_fields exactly (schema/105 says the same thing there).
  collection_method_raw      TEXT,
  private_place_guess        TEXT,
  host_taxon_rank            TEXT,
  notes                      TEXT,
  sample_number_field_attached BOOLEAN
);
COMMENT ON TABLE observation_field IS 'The materialisation of observation_current_fields (schema/105), which remains its definition. Refreshed whole inside the sync run that changes observation_load — its only input — and never written by anything else. Read this, not the view: the view costs ~200 ms per scan and three QC rules go through it.';
COMMENT ON COLUMN observation_field.inat_id IS 'One row per observation, so the PRIMARY KEY is the observation itself — the constraint says out loud what the "current load" definition already guarantees.';
COMMENT ON COLUMN observation_field.host_is_tracheophyte IS 'NULL when the taxon is absent or the load predates ancestor_ids in the projection — the distinction qc_rule_non_tracheophyte_host relies on, so it is carried rather than defaulted.';
COMMENT ON COLUMN observation_field.sample_number_raw IS 'The volunteer''s own sample number, from whichever of the two observation fields carries it — ''sampleId'' from 2019, ''sample id'' in 2018 (schema/105). Verbatim: values include junk (''ID 1'') and prefixed series (''dto41''), and findings judge validity.';
COMMENT ON COLUMN observation_field.host_taxon_rank IS 'The floral host''s rank, as iNaturalist gives it. Carried because italics are derived from rank and cannot be read off the name — ''Onagraceae'' and ''Chamaenerion'' are both one word and only one of them is italic (src/app/views/components/taxon.tsx).';
COMMENT ON COLUMN observation_field.private_place_guess IS 'The locality text iNaturalist withholds on a private observation and delivers to a trusted reader, preferred over place_guess wherever a locality is derived (observation_locality, schema/108) — the same private-first rule the coordinate and place-id rules apply. Empty across the whole dev corpus, which was synced without trust.';
COMMENT ON COLUMN observation_field.notes IS 'The observer''s free text on the iNaturalist observation (its `description`), where a collector writes what no observation field holds — the plant''s condition, the weather, who they were with, why a count is odd. Verbatim and possibly containing markdown or HTML, which is the renderer''s problem: nothing here rewrites what the collector said. Whitespace included: blank or all-whitespace is stored as NULL, and anything else is stored exactly as it arrived — trim() tests for blankness here and is never the stored value. Absent from every load synced before beeline-hza, because the sync''s field whitelist IS the projection and did not ask for it.';
COMMENT ON COLUMN observation_field.sample_number_field_attached IS 'Whether the observation carries a sample-number field at all (''sampleId'', or 2018''s ''sample id''), blank or not. sample_number_raw cannot say this, because it reads a blank value as absent: a field attached and left empty is how an observation joins a project that requires the field without a number (beeline-a04), and it is the evidence observation_unnumbered (schema/109) asks the volunteer about.';
COMMENT ON COLUMN observation_field.collection_method_raw IS '''OBA Collection Method'': net, pan trap, vane trap, or nest block. The only controlled vocabulary the source offers for how a bee was caught, and evidence for the open protocol-vocabulary question (docs/questions.md, Trap sampling q3). DO NOT drive sample.protocol from it: an iNat-backed sample is an aerial-net sample (Peter, 2026-08-29), which the corpus bears out — 56,937 of 57,278 linked samples carry ''aerial net'' whatever this field says, its 83 non-net values disagree with the record about a third of the time (''pan trap'' here against ''aerial net'' there, 12 of 52), and an observation carries one date so it cannot evidence a trap''s range anyway.';
