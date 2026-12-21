import { timeStep } from "./step-timing.js";
import { commitAct, nullableInt, nullableText, runAtomically, sqlText, timestampLiteral } from "./change.js";
import { mkdir, readFile, rename, stat, writeFile, appendFile, open, truncate } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseCsv } from "./corrections.js";
import type { StateReader } from "./person-change.js";
import { DEFAULT_DB } from "./person-change.js";

/**
 * What happened to a sample, in order (beeline-ewl).
 *
 * The second instance of ADR 0007, beside `src/person-change.ts`, and a
 * deliberate variation on it: the person log carries its own baseline —
 * 2,590 entries for 580 people, read and folded on every request — and the
 * same trick over 67,887 samples × twenty fields is a million rows in a file
 * the record page reads. So the baseline lives in a SNAPSHOT beside the log
 * (`data/sample-state.csv`): one current row per sample, restated wholesale
 * by every recording pass, exactly the shape the overlays already have. The
 * log gets only differences. "What the log last said" is the snapshot; the
 * ADR's semantics are unchanged, and its "no snapshot" line was about
 * snapshots living in the store, which a rebuild erases — this one is a file
 * and survives `pnpm db:build` the same way the log does.
 *
 * The reference is derived, never stored (Peter, 2026-08-29): the collector
 * named the way the person overlay names them, the sample number, and the
 * start date — the same facts promotion's reconcile re-identifies a sample
 * by on every run, measured unique and total across all 67,887 samples.
 * Three columns in both files rather than an encoded key, because a sample
 * number is free text and no separator survives it.
 *
 * Since production's ids became permanent, the reference is no longer how a
 * sample is told from another. The snapshot carries each sample's id
 * (beeline-7r0g), and so does every entry, with the identity of the store
 * that filed it; a sample's history is the entries with its id
 * (beeline-zytd, ADR 0007's addenda of 2026-11-13 and 2026-11-14). The
 * reference is still filed on every entry: it joins a sample to the entries
 * from before they carried ids, and the file stays legible.
 *
 * Two samples one reference names (a live duplicate_sample_number) are
 * recorded by their ids alone (beeline-vdd3, ADR 0007's addendum of
 * 2026-12-02): each has a row in the snapshot and is compared with it, and
 * neither is ever matched to a row by reference.
 *
 * Every writer is covered the ADR's way: entries are produced by comparing
 * the store against the snapshot, through one function reading one query, so
 * a writer that forgets is caught by the next pass and attributed to that
 * pass — which is what `source` says and `author` deliberately does not.
 */

/**
 * The fields a change can be about: the sample's STATE, as the store says it.
 * Elevation is deliberately absent — it is derived, carries its own
 * provenance (elevation_source), and self-heals on a moved coordinate
 * (beeline-x5c); logging it would record the derive job doing its job.
 *
 * `kind` stays in the snapshot and in the field type so that the log and the snapshot read as they always have, but
 * no pass logs it from stage three of beeline-ni5m.15 (see the diff loop in recordSampleChanges).
 *
 * The last three are the components of the reference itself (MOVERS). They
 * are filed last, and the reader relies on the collector not being the first
 * entry of an arrival (sinceArrival).
 */
export const SAMPLE_FIELDS = [
  "kind",
  "date_end",
  "specimen_count",
  "observation",
  "location",
  "location_source",
  "geoprivacy",
  "taxon_geoprivacy",
  "country",
  "state_province",
  "county",
  "locality",
  "protocol",
  "sampling_effort",
  "method",
  "trap_count",
  "host",
  "atlas",
  "atlas_assigned_by",
  "co_collectors",
  "hold",
  "waivers",
  "collector",
  "sample_number",
  "date_start",
] as const;
export type SampleField = (typeof SAMPLE_FIELDS)[number];

/**
 * The fields that ARE the reference. Among the entries filed before entries
 * carried ids, a change to one moves the reference, and the reader of those
 * entries follows — forward only, in file order, never onto a triple it
 * already knows a sample by (ADR 0007's rename rule, ported; see
 * foldSampleChanges). An entry that carries an id is not read that way, and
 * a change to one of these is then a change like any other.
 */
export const MOVERS: readonly SampleField[] = ["collector", "sample_number", "date_start"];

const NON_MOVERS: readonly SampleField[] = SAMPLE_FIELDS.filter((f) => !MOVERS.includes(f));

/** The value a field has when there is nothing to say. */
const ABSENT = "";

export interface SampleChange {
  /** ISO-8601 UTC, so the file sorts by string as well as by time. */
  at: string;
  /** The reference: the person overlay's vocabulary for the primary collector. */
  collector: string;
  sample_number: string;
  date_start: string;
  field: SampleField;
  old_value: string;
  new_value: string;
  /** iNat login of whoever decided, or empty where nobody did. */
  author: string;
  source: SampleChangeSource;
  reason: string;
  /**
   * Which store's sample the entry is about: the store's identity
   * (SnapshotOrigin.identity) and the sample's id in it. Both are empty on an
   * entry filed before entries carried ids (ADR 0007's addendum of
   * 2026-11-14), and such an entry is read by its reference. An id is read
   * only by the store that filed it.
   */
  store: string;
  sample_id: string;
  /**
   * Set on an entry read from the `sample_change` table (never on one from the old file): the pass it was written by
   * and its place in that pass. Together they order the table's entries, and say where a restart line stands
   * among them.
   */
  change_id?: number;
  seq?: number;
  /** Set on an entry read from the `sample_change` table: the person's id and the job run, where known. */
  author_person_id?: number | null;
  job_run_id?: number | null;
}

/**
 * A line in the log that is not about a sample: from here on, the ids above
 * `lastId` in `store` are being handed out again. A store put back to an
 * earlier copy keeps its identity and draws the same ids a second time, so
 * the entries filed before this line under those ids are about samples that
 * are gone, and the reader leaves them out (sampleHistory).
 */
export interface IdsRestart {
  /** How many entries precede it in the file. */
  before: number;
  store: string;
  lastId: number;
}

/** What the `field` cell of such a line says. Never a sample's field. */
const IDS_RESTART = "ids_restart";

/**
 * A line in the log that says a reference was shared: two or more samples
 * stood on it at once, so what was filed by reference before entries carried
 * ids, under it, cannot be told to be any one sample's (beeline-vdd3). Filed
 * once for a reference, the first time a pass sees it shared, and only for a
 * reference that really has two or more samples. The reference is in the
 * collector, number and date cells, bare as everywhere else; there is no
 * sample id.
 */
export interface SharedReference {
  store: string;
  collector: string;
  sample_number: string;
  date_start: string;
}

/** What the `field` cell of a shared-reference line says. Never a sample's field. */
const SHARED_REFERENCE = "shared_reference";

const sharedKey = (store: string, r: { collector: string; sample_number: string; date_start: string }) =>
  `${store}${SEP}${keyOf(r.collector, r.sample_number, r.date_start)}`;

export interface SampleLog {
  changes: SampleChange[];
  restarts: IdsRestart[];
  /** The references some pass saw shared. An older release skips the lines as an unknown field. */
  shared?: SharedReference[];
}

/**
 * Who noticed, for a sample. The person log's list (CHANGE_SOURCES) minus
 * the writers that never touch a sample — the account backfill binds people
 * and nothing else — so the record page's label map is pinned to exactly the
 * sources that can appear here, and a person-only source cannot be recorded
 * against a sample by a typo. `api` is a correction made through the API
 * (beeline-pnqr.6): it has an author, like `app`, and says only which door the
 * change came through. `upload` is a change made by applying a file staff
 * uploaded (beeline-kgyd.4.10): its author is the staff member who applied it,
 * and its reason names the upload.
 */
export const SAMPLE_CHANGE_SOURCES = ["app", "api", "upload", "legacy_promotion", "observation_promotion", "reconcile", "coordinates"] as const;
export type SampleChangeSource = (typeof SAMPLE_CHANGE_SOURCES)[number];

const LOG_COLUMNS = [
  "at",
  "collector",
  "sample_number",
  "date_start",
  "field",
  "old_value",
  "new_value",
  "author",
  "source",
  "reason",
  "store",
  "sample_id",
] as const;
const LOG_HEADER = LOG_COLUMNS.join(",");
/**
 * An entry filed before entries carried ids has the first ten cells and no
 * more. The file such entries are in is never rewritten, so both widths are
 * read for good, and that file keeps the ten-column header it was made with.
 */
const LOG_WIDTH_WITHOUT_IDS = LOG_COLUMNS.length - 2;

/** Snapshot columns: the reference, then every field the log can speak about. */
export const STATE_COLUMNS = ["collector", "sample_number", "date_start", ...NON_MOVERS] as const;
/** The header before the snapshot carried ids: still read, never written. */
const STATE_HEADER_WITHOUT_IDS = STATE_COLUMNS.join(",");
const STATE_HEADER = `sample_id,${STATE_HEADER_WITHOUT_IDS}`;
/** First cell of the line ahead of the header, which says which store wrote the snapshot. */
const ORIGIN_MARK = "store";

/**
 * The old file of entries, frozen by the release that moved them into the store (ADR 0009): nothing writes it any
 * more, and it is read as the older part of every sample's history. New entries are rows of `sample_change`.
 */
export const SAMPLE_CHANGE_LOG = "data/sample-change.csv";
export const SAMPLE_STATE_SNAPSHOT = "data/sample-state.csv";
/** The journal: what the store's `sample_change` rows say, written to a file outside the store after each commit. */
export const SAMPLE_JOURNAL = "data/sample-journal.csv";

export interface SampleLogPaths {
  /** The old, frozen file of entries (SAMPLE_CHANGE_LOG). It is read, and nothing writes it. */
  log: string;
  /**
   * The journal file the table's entries are copied to after each commit (SAMPLE_JOURNAL). Not set: no journal is
   * written, which is what the tests of the matching rules and a scratch store want.
   */
  journal?: string;
  /**
   * The snapshot file the release before this one wrote. The snapshot is the table `sample_state`; this is only the
   * file it is imported from, once (`importFile`), and nothing writes it.
   */
  state: string;
}

/**
 * The log a CLI run should write, given the database it was pointed at, or
 * null for a database whose history this environment does not keep — the
 * same rule, for the same reason, as changeLogFor (person-change.ts):
 * promoting a scratch copy must not diff one corpus against another's
 * history.
 */
export function sampleLogFor(dbPath: string, env: Record<string, string | undefined>): SampleLogPaths | null {
  if (resolve(dbPath) !== resolve(env.BEELINE_DB ?? DEFAULT_DB)) return null;
  const paths = {
    log: env.BEELINE_SAMPLE_CHANGES ?? SAMPLE_CHANGE_LOG,
    journal: env.BEELINE_SAMPLE_JOURNAL ?? SAMPLE_JOURNAL,
    state: env.BEELINE_SAMPLE_STATE ?? SAMPLE_STATE_SNAPSHOT,
  };
  // The journal is written to and may be truncated, so it must not be the frozen log or the snapshot file; every
  // consumer of these paths (the app, the command-line runs) gets the same check.
  const named: [string, string][] = [["BEELINE_SAMPLE_CHANGES", paths.log], ["BEELINE_SAMPLE_STATE", paths.state]];
  for (const [name, other] of named) {
    if (resolve(paths.journal) === resolve(other)) throw new Error(`BEELINE_SAMPLE_JOURNAL (${paths.journal}) is the same file as ${name}: the journal needs a file of its own`);
  }
  if (resolve(paths.log) === resolve(paths.state)) throw new Error(`BEELINE_SAMPLE_CHANGES and BEELINE_SAMPLE_STATE are the same file (${paths.log})`);
  return paths;
}

const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

/** Internal composite key for a triple; U+001F cannot survive a CSV cell
 * written by this codebase, so it cannot collide with field content. */
const SEP = "\u001f";
const keyOf = (collector: string, number: string, date: string) =>
  `${collector}${SEP}${number}${SEP}${date}`;

export interface SampleState {
  /**
   * The store's own id for the sample (`sample.entity_id`), or empty where it
   * is not known or not to be believed: a snapshot row written before the
   * snapshot carried ids, or one read from a snapshot another store wrote
   * (SnapshotOrigin). Never a logged field. Each entry filed for the sample
   * carries it (SampleChange.sample_id), taken from the store and not from
   * the snapshot.
   */
  id: string;
  collector: string;
  sample_number: string;
  date_start: string;
  fields: Record<SampleField, string>;
}

const stateKey = (s: { collector: string; sample_number: string; date_start: string }) =>
  keyOf(s.collector, s.sample_number, s.date_start);

/**
 * The sample's state, one row per sample, every value a string. One query,
 * every producer — a difference in the log is a difference in the store,
 * never in how two writers spelled the same fact (ADR 0007).
 *
 * The collector reference is computed the way the person overlay names a
 * person: their display name where it is theirs alone, their iNat account
 * otherwise, nothing where neither serves — an `entity_id` is a per-store
 * sequence draw a rebuild redraws (beeline-ten).
 */
/**
 * The CTE that names each person the way the person overlay does: the one
 * definition of a collector reference, for the state query and for the page's
 * count of samples on a reference. `only` narrows it to the persons a
 * sub-select names, so a caller that needs a few references does not name
 * every person. The name's uniqueness is still the whole store's, but is
 * counted only for the display names of the persons named.
 */
export const personRefSql = (only?: string): string =>
  only === undefined
    ? `person_ref AS (
    SELECT p.entity_id,
           CASE WHEN (SELECT count(*) FROM person q WHERE q.display_name = p.display_name) = 1
                THEN concat('name:', p.display_name)
                WHEN a.inat_user_id IS NOT NULL
                THEN concat('inat:', CAST(a.inat_user_id AS VARCHAR))
                ELSE NULL END AS ref
    FROM person p
    LEFT JOIN inat_account a ON a.person_id = p.entity_id
  )`
    : `person_ref AS (
    SELECT p.entity_id,
           CASE WHEN u.persons = 1
                THEN concat('name:', p.display_name)
                WHEN a.inat_user_id IS NOT NULL
                THEN concat('inat:', CAST(a.inat_user_id AS VARCHAR))
                ELSE NULL END AS ref
    FROM person p
    LEFT JOIN inat_account a ON a.person_id = p.entity_id
    LEFT JOIN (
      SELECT q.display_name, count(*) AS persons FROM person q
      WHERE q.display_name IN (SELECT n.display_name FROM person n WHERE n.entity_id IN (${only}))
      GROUP BY q.display_name
    ) u ON u.display_name = p.display_name
    WHERE p.entity_id IN (${only})
  )`;
export const PERSON_REF_SQL = personRefSql();

export const SAMPLE_STATE_SQL = `
  WITH ${PERSON_REF_SQL}
  SELECT CAST(s.entity_id AS VARCHAR) AS sample_id,
         pr.ref AS collector,
         s.sample_number,
         CAST(s.date_start AS VARCHAR) AS date_start,
         CAST(s.date_end AS VARCHAR) AS date_end,
         s.kind,
         CAST(s.specimen_count AS VARCHAR) AS specimen_count,
         coalesce(CAST(s.inat_observation_id AS VARCHAR), '') AS observation,
         CASE WHEN loc.sample_id IS NULL THEN ''
              ELSE concat(CAST(loc.latitude AS VARCHAR), ',', CAST(loc.longitude AS VARCHAR),
                          CASE WHEN loc.coordinate_uncertainty_m IS NULL THEN ''
                               ELSE concat(' ±', CAST(loc.coordinate_uncertainty_m AS VARCHAR), ' m') END)
         END AS location,
         coalesce(loc.source, '') AS location_source,
         coalesce(s.geoprivacy, '') AS geoprivacy,
         coalesce(s.taxon_geoprivacy, '') AS taxon_geoprivacy,
         coalesce(s.country, '') AS country,
         coalesce(s.state_province, '') AS state_province,
         coalesce(s.county, '') AS county,
         coalesce(s.locality, '') AS locality,
         coalesce(s.protocol, '') AS protocol,
         coalesce(s.sampling_effort, '') AS sampling_effort,
         coalesce(sm.method_code, '') AS method,
         coalesce(CAST(sm.trap_count AS VARCHAR), '') AS trap_count,
         CASE WHEN sa.sample_id IS NULL THEN ''
              WHEN sa.atlas_id IS NULL THEN 'none'
              ELSE coalesce(atl.code, '') END AS atlas,
         coalesce(apr.ref, '') AS atlas_assigned_by,
         coalesce((SELECT string_agg(coalesce(cpr.ref, '?'), ';' ORDER BY sc.position)
                   FROM sample_collector sc
                   LEFT JOIN person_ref cpr ON cpr.entity_id = sc.person_id
                   WHERE sc.sample_id = s.entity_id AND sc.position > 1), '') AS co_collectors,
         concat_ws(' ', CAST(s.host_inat_taxon_id AS VARCHAR), s.host_name_as_observed) AS host,
         coalesce((SELECT h.reason FROM sample_hold h WHERE h.sample_id = s.entity_id), '') AS hold,
         coalesce((SELECT string_agg(concat(w.rule_name, ' (', w.reason, CASE WHEN w.in_force THEN '' ELSE ', lapsed' END, ')'),
                                     '; ' ORDER BY w.rule_name)
                   FROM sample_qc_waiver w WHERE w.sample_id = s.entity_id), '') AS waivers
  FROM sample s
  JOIN sample_primary_collector pc ON pc.sample_id = s.entity_id
  JOIN person_ref pr ON pr.entity_id = pc.person_id
  LEFT JOIN sample_location loc ON loc.sample_id = s.entity_id
  LEFT JOIN sample_method sm ON sm.sample_id = s.entity_id
  LEFT JOIN sample_atlas sa ON sa.sample_id = s.entity_id
  LEFT JOIN program atl ON atl.entity_id = sa.atlas_id
  LEFT JOIN person_ref apr ON apr.entity_id = sa.assigned_by`;

/**
 * How many samples the store derives one triple for. A pass narrowed to one
 * sample sees one row and cannot tell a live duplicate_sample_number from an
 * ordinary sample, so it asks this of the whole store before matching; a
 * sample on a triple another sample stands on is recorded by its id alone
 * (SampleStates.collidingStates).
 */
export const tripleCountSql = (t: { collector: string; sample_number: string; date_start: string }): string => {
  const quoted = (v: string) => `'${v.replaceAll("'", "''")}'`;
  return (
    `SELECT count(*) AS n FROM (${SAMPLE_STATE_SQL}) t\n` +
    `  WHERE t.collector = ${quoted(t.collector)} AND t.sample_number = ${quoted(t.sample_number)} AND t.date_start = ${quoted(t.date_start)}`
  );
};

export interface SampleStates {
  /** Keyed by triple: the samples that are alone on theirs. */
  states: Map<string, SampleState>;
  /**
   * The samples that share a triple with another (a live
   * duplicate_sample_number), keyed by sample id. A reference cannot tell
   * them apart, so they are never matched to a row by it: each is compared
   * with the snapshot row that carries its id, and with no other (beeline-vdd3).
   */
  collidingStates: Map<string, SampleState>;
  /**
   * The triples of the colliding samples. No row is carried for them any
   * more: each colliding sample has a row of its own, by id. The set serves
   * the refusal count, which must still see a snapshot row under such a
   * triple as one this store holds.
   */
  suppressedKeys: Set<string>;
  /**
   * The observation link of every sample the weak matching tiers must treat as
   * somebody else's: the colliding samples' and those with no collector
   * reference. It is evidence that a sample is not the row its link was
   * recorded under, and keeps the row from being granted to another claimant.
   */
  suppressedObservations: Set<string>;
  /**
   * The observation links of the samples with no collector reference only:
   * what the pass cannot speak for, so the snapshot keeps saying what it last
   * said about the rows that carry them. Without it a full restatement drops
   * the row, and the pass after the sample gains a collector enters it as a
   * spurious arrival. A colliding sample's link is not in this set: its row
   * is restated by id.
   *
   * Deliberately NOT carried: rows reached only by a (number, date) pair.
   * An earlier revision kept them for unlinked unreferenceable samples, and
   * that kept a vanished collector's row alive for exactly the claim the
   * matcher's liveness gate cannot refuse — the collector being gone is the
   * gate's pass condition — so an unrelated sample sharing the pair could
   * inherit the row's history permanently (CodeRabbit on PR #33). The cost
   * of not carrying is a spurious re-arrival when an UNLINKED
   * unreferenceable sample is resolved: noise, filed under the right
   * sample, against a fabricated inheritance filed under the wrong one.
   */
  carriedObservations: Set<string>;
  /**
   * Every collector reference the store answers to — the colliding samples'
   * included, which `states` leaves out. A collector on a shared triple is
   * still here, and their rows are no more somebody else's to claim on a
   * number-and-date coincidence than a collector the pass can speak for.
   */
  liveCollectors: Set<string>;
  /** Samples whose collector no reference names: unrecordable, so counted. */
  unreferenceable: number;
  /**
   * The id of every sample the query returned, the ones `states` leaves out
   * included. A snapshot row carrying one of these is that sample's row and
   * nobody else's, whether or not the pass can record the sample.
   */
  liveIds: Set<string>;
  /**
   * How many samples share a triple with another: the size of
   * `collidingStates`. Before beeline-vdd3 these were recorded as nothing;
   * now each is recorded by its id, and the count says how many the pass
   * could not have told apart by reference.
   */
  colliding: number;
}

export async function readSampleStates(read: StateReader, where = ""): Promise<SampleStates> {
  const rows = await read(where === "" ? SAMPLE_STATE_SQL : `${SAMPLE_STATE_SQL}\n  WHERE ${where}`);
  const byTriple = new Map<string, SampleState[]>();
  const collidingStates = new Map<string, SampleState>();
  const suppressedKeys = new Set<string>();
  const suppressedObservations = new Set<string>();
  const carriedObservations = new Set<string>();
  const liveCollectors = new Set<string>();
  const liveIds = new Set<string>();
  const seen = new Set<string>();
  let unreferenceable = 0;
  for (const row of rows) {
    const text = (k: string) => String(row[k] ?? "");
    const id = text("sample_id");
    if (id !== "") {
      // One row per sample is the query's own promise; two with one id would
      // be recorded as one sample, so say so and take the first.
      if (seen.has(id)) {
        console.warn(`the store's state query returned sample ${id} twice; the second row is ignored`);
        continue;
      }
      seen.add(id);
      liveIds.add(id);
    }
    const collector = row.collector == null ? "" : String(row.collector);
    if (collector === "") {
      unreferenceable++;
      if (text("observation") !== "") {
        suppressedObservations.add(text("observation"));
        carriedObservations.add(text("observation"));
      }
      continue;
    }
    liveCollectors.add(collector);
    const state: SampleState = {
      id,
      collector,
      sample_number: text("sample_number"),
      date_start: text("date_start"),
      fields: Object.fromEntries(SAMPLE_FIELDS.map((f) => [f, text(f)])) as Record<SampleField, string>,
    };
    state.fields.collector = collector;
    const key = stateKey(state);
    const group = byTriple.get(key);
    if (group === undefined) byTriple.set(key, [state]);
    else group.push(state);
  }
  const states = new Map<string, SampleState>();
  for (const [key, group] of byTriple) {
    if (group.length === 1) {
      states.set(key, group[0]!);
      continue;
    }
    suppressedKeys.add(key);
    for (const state of group) {
      // The observations of colliding samples mark the rows each may have
      // moved OFF of: evidence for the weak tiers, which must not grant one
      // of those rows to a stranger.
      if (state.fields.observation !== "") suppressedObservations.add(state.fields.observation);
      collidingStates.set(state.id, state);
    }
  }
  // A sample with no primary collector is not in the query above at all,
  // and is still in the store: its row stays until the sample is gone
  // (CodeRabbit on this branch). Only a full pass uses the set.
  if (where === "") {
    for (const row of await read("SELECT CAST(entity_id AS VARCHAR) AS sample_id FROM sample")) {
      liveIds.add(String(row.sample_id));
    }
  }
  return {
    states,
    collidingStates,
    suppressedKeys,
    suppressedObservations,
    carriedObservations,
    liveCollectors,
    liveIds,
    unreferenceable,
    colliding: collidingStates.size,
  };
}

// ── The snapshot ─────────────────────────────────────────────────────────

/**
 * Read the snapshot; missing reads as "first pass" (null, not empty).
 *
 * A header this code did not write reads as first pass TOO, and loudly:
 * STATE_COLUMNS is derived from SAMPLE_FIELDS, so the pass after a field is
 * added would find every existing row the wrong width, count all 67,887
 * malformed behind one warning, and — with an empty-but-non-null map — append
 * a million spurious arrivals to a file that cannot be un-appended
 * (adversarial review of PR #32). Re-baselining costs the changes made since
 * the last pass, which is bounded and visible; the arrivals are neither.
 */
export async function readSnapshot(path: string): Promise<SampleState[] | null> {
  return (await readSnapshotFile(path))?.rows ?? null;
}

/**
 * Which store wrote a snapshot, and the last id that store had handed out.
 *
 * The ids in a snapshot are one store's (ADR 0007's addendum of 2026-11-13).
 * A dev store is still rebuilt, and a scratch store has been pointed at the
 * real files by mistake (beeline-hrw), so a pass believes the ids only where
 * `identity` is its own store's. `highestId` catches the store that keeps
 * its identity and draws the same ids again: one restored from an earlier
 * copy, with the snapshot left as it was. The last id it handed out is below
 * the one written here, and the sample it enters next would take an id the
 * snapshot already gives to a sample that is gone.
 *
 * It is the last value of `entity_id_seq`, which every entity draws from,
 * and not the highest sample id: that falls when the newest sample is
 * deleted, which is no restore, and stands still while people, specimens
 * and print runs go on drawing ids (CodeRabbit on this branch). Nothing
 * deletes a sample today.
 */
export interface SnapshotOrigin {
  /** Empty where the store has none, or the snapshot does not say. Never believed when empty. */
  identity: string;
  highestId: number;
  /**
   * Whether the pass that wrote the snapshot also wrote a row for every
   * colliding sample (beeline-vdd3): a fourth cell of the first line, `colliding_by_id`.
   * Where it is set, a colliding sample with no row is new and arrives. Where
   * it is not, the snapshot is older than the rule: the missing rows are
   * seeded from the store as it stands, and nothing is logged, since an arrival
   * would say that samples created years ago had just been made. It is a
   * statement about the file, so a pass writes it as it finds it, except the
   * ones that change what it says: a full pass and a baseline write it, and a
   * narrowed pass that does not believe the file's ids clears it.
   */
  collidingById: boolean;
}

const NO_ORIGIN: SnapshotOrigin = { identity: "", highestId: 0, collidingById: false };
/** The fourth cell of the snapshot's first line, where the file holds a row for every colliding sample. */
const COLLIDING_MARK = "colliding_by_id";

/**
 * The same two facts about the store a pass is reading. The identity is the
 * instant its first migration was recorded: `pnpm db:build` and `db:reseed`
 * stamp every migration as they make a store, so a rebuilt store has a new
 * one, and a backup carries it. Cast in SQL because the two readers hand a
 * TIMESTAMPTZ back as different objects, and the app's passes use one and
 * the nightly's the other.
 *
 * `duckdb_sequences()` is DuckDB's own; a port asks its engine for the
 * sequence's last value instead (`pg_sequences.last_value` in Postgres).
 * Limited to the store's own catalog, since an attached database may carry
 * a sequence of the same name.
 */
export const STORE_IDENTITY_SQL = `
  SELECT coalesce((SELECT CAST(epoch_us(min(applied_at)) AS VARCHAR) FROM schema_migration), '') AS identity`;

export const STORE_ORIGIN_SQL = `
  SELECT (${STORE_IDENTITY_SQL}) AS identity,
         (SELECT CAST(coalesce(max(last_value), 0) AS VARCHAR) FROM duckdb_sequences()
          WHERE database_name = current_database() AND sequence_name = 'entity_id_seq') AS highest_id`;

export async function readStoreOrigin(read: StateReader): Promise<SnapshotOrigin> {
  const [row] = await read(STORE_ORIGIN_SQL);
  return { identity: String(row?.identity ?? ""), highestId: Number(row?.highest_id ?? 0), collidingById: false };
}

/** Whether a pass over the store may believe the ids in a snapshot. */
export const idsBelong = (snapshot: SnapshotOrigin, store: SnapshotOrigin): boolean =>
  store.identity !== "" && snapshot.identity === store.identity && store.highestId >= snapshot.highestId;

export interface SnapshotFile {
  /**
   * One row per sample last recorded, the colliding samples' included, each
   * with its id. Two rows may be under one reference: two colliding samples,
   * or a sample the last pass recorded there and the row of another that had
   * moved off it and that the pass could not record.
   */
  rows: SampleState[];
  origin: SnapshotOrigin;
  /** The rows as the file has them, to tell whether a restatement would differ. */
  body: string;
  /** Rows of the file that could not be parsed and were left out. */
  malformed: number;
}

export async function readSnapshotFile(path: string): Promise<SnapshotFile | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  // Two shapes are read. The one this code writes: a line saying which store
  // wrote it, then the header with `sample_id` first. And the one from before
  // the snapshot carried ids: the header alone, with no ids. That one is
  // read as it stands, so the pass after the deploy records what was pending
  // and writes the ids, where re-baselining would have lost the differences.
  const records = parseCsv(text);
  const first = records[0] ?? [];
  // Three cells, or four where the fourth is the mark; any other fourth cell
  // is a header from a release this code does not know. The import decides
  // what follows: it refuses beside entries in the frozen log, and otherwise
  // sets the file aside and takes a new baseline.
  const withIds = first[0] === ORIGIN_MARK && (first.length === 3 || (first.length === 4 && first[3] === COLLIDING_MARK));
  const header = (withIds ? records[1] ?? [] : first).join(",");
  if (header !== (withIds ? STATE_HEADER : STATE_HEADER_WITHOUT_IDS)) {
    console.warn(
      `${path}: snapshot header does not match this code's columns, so the file cannot be read`,
    );
    return null;
  }
  const origin: SnapshotOrigin = withIds
    ? { identity: first[1]!, highestId: Number(first[2]) || 0, collidingById: first.length === 4 }
    : NO_ORIGIN;
  const columns: readonly string[] = withIds ? ["sample_id", ...STATE_COLUMNS] : STATE_COLUMNS;
  const states: SampleState[] = [];
  let malformed = 0;
  for (const r of records.slice(withIds ? 2 : 1)) {
    if (r.length !== columns.length) {
      malformed++;
      continue;
    }
    const row = Object.fromEntries(columns.map((c, j) => [c, r[j]!])) as Record<string, string>;
    const fields = Object.fromEntries(SAMPLE_FIELDS.map((f) => [f, row[f] ?? ""])) as Record<SampleField, string>;
    fields.collector = row.collector!;
    fields.sample_number = row.sample_number!;
    fields.date_start = row.date_start!;
    const state: SampleState = {
      id: row.sample_id ?? "",
      collector: row.collector!,
      sample_number: row.sample_number!,
      date_start: row.date_start!,
      fields,
    };
    states.push(state);
  }
  // Lenient like the log: the snapshot is restated by every pass, so a
  // dropped row costs one sample one spurious arrival, not its history.
  if (malformed > 0) console.warn(`${path}: skipped ${malformed} unreadable snapshot row(s)`);
  // What follows the header line, where the file is one this code writes.
  const body = withIds ? text.slice(text.indexOf("\n", text.indexOf("\n") + 1) + 1) : "";
  return { rows: states, origin, body, malformed };
}

/** The snapshot's rows as text: sorted by triple and then id, so that two
 * identical states produce byte-identical files. */
function snapshotBody(states: Iterable<SampleState>): string {
  const rows = [...states].sort((a, b) => {
    const ka = stateKey(a);
    const kb = stateKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return rows
    .map((s) => `${[cell(s.id), ...STATE_COLUMNS.map((c) => cell(s.fields[c as SampleField] ?? ""))].join(",")}\n`)
    .join("");
}

// ── The log ──────────────────────────────────────────────────────────────

export function formatSampleChanges(rows: readonly SampleChange[]): string {
  return rows.map((r) => LOG_COLUMNS.map((c) => cell(r[c])).join(",")).join("\n");
}

const formatRestart = (at: string, store: string, lastId: number, source: SampleChangeSource): string =>
  [at, "", "", "", IDS_RESTART, "", String(lastId), "", source, "", store, ""].map(cell).join(",");

const formatSharedReference = (at: string, r: SharedReference, source: SampleChangeSource): string =>
  [at, r.collector, r.sample_number, r.date_start, SHARED_REFERENCE, "", "", "", source, "", r.store, ""].map(cell).join(",");

/**
 * A marker line for each reference in `sharing` that the log does not already
 * say is shared. The caller passes only references that really have two or
 * more samples standing on them. What the log already says is the old file's
 * lines and, where the entries are in the store, the table's own
 * (`knownSharedReferences`).
 */
function sharedMarkers(known: ReadonlySet<string>, store: string, sharing: Iterable<SampleState>): Marker[] {
  const refs = [...sharing];
  if (store === "" || refs.length === 0) return [];
  const fresh = new Map<string, Marker>();
  for (const s of refs) {
    const ref = { store, collector: s.collector, sample_number: s.sample_number, date_start: s.date_start };
    const k = sharedKey(store, ref);
    if (!known.has(k) && !fresh.has(k)) fresh.set(k, { kind: "shared", ref });
  }
  return [...fresh.values()];
}

/**
 * A line a pass writes that is not about a sample: ids began again (`restart`, with the last id before them), or a
 * reference was seen shared. In the old file these are lines; in the store they are rows with no sample_id.
 */
type Marker = { kind: "restart"; lastId: number } | { kind: "shared"; ref: SharedReference };

/** Lenient, like the person log and for its reason: appending cannot erase,
 * so a bad row can only cost itself, and refusing would take the record page
 * down with it. */
export function parseSampleChanges(text: string): SampleLog & { malformed: number } {
  const records = parseCsv(text);
  const changes: SampleChange[] = [];
  const restarts: IdsRestart[] = [];
  const shared: SharedReference[] = [];
  let malformed = 0;
  for (const r of records.slice(1)) {
    if (r.length !== LOG_COLUMNS.length && r.length !== LOG_WIDTH_WITHOUT_IDS) {
      malformed++;
      continue;
    }
    const row = Object.fromEntries(LOG_COLUMNS.map((c, j) => [c, r[j] ?? ""])) as unknown as SampleChange;
    if ((row.field as string) === IDS_RESTART && /^\d+$/.test(row.new_value)) {
      restarts.push({ before: changes.length, store: row.store, lastId: Number(row.new_value) });
      continue;
    }
    if ((row.field as string) === SHARED_REFERENCE && row.collector !== "" && row.store !== "") {
      shared.push({ store: row.store, collector: row.collector, sample_number: row.sample_number, date_start: row.date_start });
      continue;
    }
    if (!(SAMPLE_FIELDS as readonly string[]).includes(row.field)) {
      malformed++;
      continue;
    }
    changes.push(row);
  }
  return { changes, restarts, shared, malformed };
}

// The record page folds the whole log per request, and the log is 17 MB: parse it once and cache the parse on the
// file's identity. The file is frozen (nothing in this code writes it), so the entry lasts until the file changes.
const readCache = new Map<string, { mtimeMs: number; size: number; log: SampleLog }>();

const NO_LOG: SampleLog = { changes: [], restarts: [], shared: [] };

/** The log's entries, in file order. */
export async function readSampleChanges(path: string): Promise<SampleChange[]> {
  return (await readSampleLog(path)).changes;
}

/** The whole log: its entries, and the lines that say ids began again. */
export async function readSampleLog(path: string): Promise<SampleLog> {
  try {
    const s = await stat(path);
    const hit = readCache.get(path);
    if (hit !== undefined && hit.mtimeMs === s.mtimeMs && hit.size === s.size) return hit.log;
    const log = await readSampleLogUncached(path);
    // Cached only if nothing changed the file while it was read.
    const after = await stat(path);
    if (after.mtimeMs === s.mtimeMs && after.size === s.size) readCache.set(path, { mtimeMs: s.mtimeMs, size: s.size, log });
    return log;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return NO_LOG;
    throw err;
  }
}

async function readSampleLogUncached(path: string): Promise<SampleLog> {
  const text = await readFile(path, "utf8");
  const { changes, restarts, shared, malformed } = parseSampleChanges(text);
  if (malformed > 0) console.warn(`${path}: skipped ${malformed} unreadable row(s)`);
  return { changes, restarts, shared };
}

// ── Matching a store sample to a snapshot row ────────────────────────────

/** value → the one row last recorded carrying it, or null where two did. */
function valueIndex(rows: Iterable<SampleState>, value: (s: SampleState) => string): Map<string, SampleState | null> {
  const by = new Map<string, SampleState | null>();
  for (const row of rows) {
    const v = value(row);
    if (v === "") continue;
    by.set(v, by.has(v) ? null : row);
  }
  return by;
}

export interface SampleMatching {
  /** store triple key → the snapshot row that is the same sample. */
  matched: Map<string, SampleState>;
  /** Store samples reaching a history the pass could not attribute: recorded
   * as nothing, and counted (ADR 0007). */
  contested: Set<string>;
  /** The snapshot rows those samples were reaching for. The restatement must
   * carry these unchanged: writing the claimants' CURRENT state instead
   * buries the contest — the next pass direct-matches the fresh rows, finds
   * no difference, and the unattributable transition is never recorded by
   * any pass (adversarial review of PR #32). */
  contestedRows: Set<SampleState>;
}

/**
 * Which snapshot row each store sample is, where the evidence says: the row
 * the pass compares the sample with, to find what changed.
 *
 * First, where the snapshot's ids are this store's (the caller blanks them
 * otherwise): **a row that carries the id of a sample in the store is that
 * sample's row**, wherever its reference has moved to, and no other sample
 * may claim it by any tier below. That is what recognises a sample with no
 * observation after its number or start date is corrected, which is every
 * trap sample entered in Beeline (beeline-7r0g).
 *
 * A row with no id is matched in order of how much the evidence is worth, every claim proposed before any
 * is granted (ADR 0007 — deciding one at a time is a different, wrong
 * problem):
 *
 *   the triple itself      the ordinary case — nothing moved. Refused when
 *                          this sample carries a different observation from
 *                          the row's and another sample now carries the
 *                          row's: the link outranks the triple there. And
 *                          nobody's where two such rows are under one triple.
 *   the observation link   the reference moved around a stable link: a staff
 *                          correction to the number or date, a collector
 *                          whose person_ref changed when an account was
 *                          bound or a namesake arrived. The link is the
 *                          identity once made (beeline-oyq), which is what
 *                          licenses this tier.
 *   number and date        an unlinked sample whose collector reference
 *                          moved. Weakest, so it is refused outright when
 *                          the snapshot row records an observation link some
 *                          OTHER store sample now carries — that sample is
 *                          the better heir, and granting the weaker claim
 *                          would hand it a history the link disputes.
 *
 * Two claimants on one row, and neither claims: iteration order deciding who
 * inherits a history is not an answer.
 *
 * The matching decides only which row a sample is compared with. How an
 * entry is read does not depend on it: every entry carries its sample's id
 * (ADR 0007's addendum of 2026-11-14), so two samples that swapped numbers
 * are two samples that each changed number, and a sample may stand on a
 * reference another sample's row is still under. Until entries carried ids
 * the reader followed references, and this function held such samples back.
 */
export function matchSamples(
  snapshot: readonly SampleState[],
  states: ReadonlyMap<string, SampleState>,
  {
    directOnly = false,
    suppressedObservations = new Set<string>(),
    liveCollectors: alsoLive = new Set<string>(),
    liveIds = new Set<string>(),
  }: {
    directOnly?: boolean;
    suppressedObservations?: ReadonlySet<string>;
    liveCollectors?: ReadonlySet<string>;
    /** The id of every sample in the store. A one-sample pass has only its own. */
    liveIds?: ReadonlySet<string>;
  } = {},
): SampleMatching {
  const byId = new Map<string, SampleState>();
  for (const row of snapshot) if (row.id !== "") byId.set(row.id, row);
  if (directOnly) return matchOneSample(snapshot, states, byId);
  // Rows that are a live sample's own, and so nobody else's to claim.
  const owned = new Set<SampleState>();
  for (const row of byId.values()) if (liveIds.has(row.id)) owned.add(row);
  // What is left for the evidence below is the rows with no id. A row that
  // carries the id of a sample that is gone is nobody's: an id that is
  // believed is one sample's for good, so a newcomer on that sample's
  // reference is not it (CodeRabbit on this branch).
  const rows = snapshot.filter((row) => row.id === "");
  const byTriple = valueIndex(rows, stateKey);
  const byObservation = valueIndex(rows, (s) => s.fields.observation);
  const byNumberDate = valueIndex(rows, (s) => `${s.sample_number}${SEP}${s.date_start}`);
  // Which store sample holds each observation now — the store's answer, not
  // the snapshot's, because the snapshot keeps whatever a sample last held.
  const holder = new Map<string, SampleState>();
  // The collectors the store answers to: these states' and, from the caller,
  // the colliding samples' that `states` cannot carry.
  const liveCollectors = new Set<string>(alsoLive);
  for (const state of states.values()) {
    if (state.fields.observation !== "") holder.set(state.fields.observation, state);
    liveCollectors.add(state.collector);
  }

  const proposed = new Map<SampleState, SampleState>();
  // Samples whose own triple's row was left to the sample holding its link.
  const displaced = new Map<SampleState, SampleState>();
  // Samples that can neither take their triple's row nor be told they are not
  // its sample: recorded as nothing, with the row carried, like a contest.
  const held = new Map<SampleState, SampleState>();
  // By id first. A sample's own row is proposed wherever it sits.
  for (const state of states.values()) {
    const own = state.id === "" ? undefined : byId.get(state.id);
    if (own !== undefined) proposed.set(state, own);
  }
  for (const state of states.values()) {
    if (proposed.has(state)) continue;
    const direct = byTriple.get(stateKey(state)) ?? undefined;
    // Even the triple yields to the link, but only where the link says
    // plainly that this is another sample: this one carries a DIFFERENT
    // observation from the row's, and another store sample now carries the
    // row's. That is a renumbered sample and a newcomer on its old number —
    // what splitting two observations that shared a number leaves behind —
    // and granting the triple made both claim the row, so neither was ever
    // recorded again. A sample that merely lost its link is a different
    // case and stays contested (the test of two claimants says why).
    const relinked =
      direct !== undefined &&
      state.fields.observation !== "" &&
      direct.fields.observation !== "" &&
      direct.fields.observation !== state.fields.observation;
    // The row's observation belongs to a sample this pass cannot speak for —
    // one on a shared triple, or with no collector reference. It is still
    // evidence that this sample is not the row's, so the row is held for it
    // rather than granted to the triple (Fable's review of PR #157).
    if (relinked && suppressedObservations.has(direct.fields.observation)) {
      held.set(state, direct);
      continue;
    }
    if (direct !== undefined && !(relinked && holder.has(direct.fields.observation))) {
      proposed.set(state, direct);
      continue;
    }
    if (direct !== undefined) displaced.set(state, direct);
    const byObs = state.fields.observation === "" ? null : byObservation.get(state.fields.observation);
    if (byObs != null) {
      proposed.set(state, byObs);
      continue;
    }
    const byPair = byNumberDate.get(`${state.sample_number}${SEP}${state.date_start}`);
    if (byPair == null) continue;
    // The refusal described above: the row's own link points at somebody
    // else — a sample this pass can speak for, or one it cannot (on a shared
    // triple, or with no collector reference), which is still evidence that
    // this sample is not the row's.
    const linkedTo = byPair.fields.observation === "" ? undefined : holder.get(byPair.fields.observation);
    if (linkedTo !== undefined && linkedTo !== state) continue;
    if (byPair.fields.observation !== "" && suppressedObservations.has(byPair.fields.observation)) continue;
    // The person log's gate, ported: a collector reference the store still
    // answers to means that collector is still here, and their row is not
    // somebody else's to claim on a number-and-date coincidence — however
    // unique the pair happens to be. Only a row whose collector nobody
    // answers to any more can be recognised this way, which is the
    // ref-moved case this tier exists for (CodeRabbit on PR #33).
    if (byPair.collector !== state.collector && liveCollectors.has(byPair.collector)) continue;
    proposed.set(state, byPair);
  }

  // A displacement stands only where the sample holding the row's
  // observation took that row and nobody else claims it. Where that holder
  // settled on another row, the row's history has no other heir and the
  // sample goes back to its triple. But where that holder's own claim is
  // contested, it may yet be the row's sample, so this one is held and the
  // row carried until that is settled (Fable's review of PR #157). Each
  // change can unsettle another displacement, so this repeats until nothing
  // changes.
  for (let changed = displaced.size > 0; changed; ) {
    changed = false;
    const claims = new Map<SampleState, number>();
    for (const row of proposed.values()) claims.set(row, (claims.get(row) ?? 0) + 1);
    for (const [state, row] of displaced) {
      const heir = holder.get(row.fields.observation)!;
      const heirRow = proposed.get(heir);
      if (heirRow === row && claims.get(row) === 1) continue;
      displaced.delete(state);
      changed = true;
      if (held.has(heir) || (heirRow !== undefined && (claims.get(heirRow) ?? 0) > 1)) {
        proposed.delete(state);
        held.set(state, row);
      } else proposed.set(state, row);
    }
  }

  const claimants = new Map<SampleState, number>();
  for (const row of proposed.values()) claimants.set(row, (claimants.get(row) ?? 0) + 1);
  const matched = new Map<string, SampleState>();
  const contested = new Set<string>();
  const contestedRows = new Set<SampleState>();
  for (const [state, row] of proposed) {
    if ((claimants.get(row) ?? 0) > 1) {
      contested.add(stateKey(state));
      contestedRows.add(row);
    } else matched.set(stateKey(state), row);
  }
  for (const [state, row] of held) {
    contested.add(stateKey(state));
    contestedRows.add(row);
  }
  return { matched, contested, contestedRows };
}

/**
 * The matching a pass narrowed to one sample may make. It cannot see the
 * rest of the store, so it grants only what needs no second opinion, and
 * leaves the rest to the next full pass by matching nothing:
 *
 *   its own row, by id      wherever the row sits.
 *   a row with no id        the only such row under its reference, as before
 *                           ids: unless the observation links differ, which
 *                           a one-sample pass cannot judge.
 */
function matchOneSample(
  snapshot: readonly SampleState[],
  states: ReadonlyMap<string, SampleState>,
  byId: ReadonlyMap<string, SampleState>,
): SampleMatching {
  const matched = new Map<string, SampleState>();
  for (const [key, state] of states) {
    const own = state.id === "" ? undefined : byId.get(state.id);
    if (own !== undefined) {
      matched.set(key, own);
      continue;
    }
    const under = snapshot.filter((row) => stateKey(row) === key);
    if (under.length !== 1 || under[0]!.id !== "") continue;
    const direct = under[0]!;
    const relinked =
      state.fields.observation !== "" &&
      direct.fields.observation !== "" &&
      direct.fields.observation !== state.fields.observation;
    if (!relinked) matched.set(key, direct);
  }
  return { matched, contested: new Set(), contestedRows: new Set() };
}

// ── Where the snapshot is kept ───────────────────────────────────────────

/**
 * What a pass reads of the snapshot: the file's contents, plus whether the
 * snapshot as a whole has no rows (a narrowed pass over the table reads only
 * its own samples' rows, and an empty answer would otherwise look like no
 * snapshot at all), and which rows had a cell the log had never stated.
 */
interface PassSnapshot extends SnapshotFile {
  /** The snapshot holds no row at all: the pass is the baseline. */
  empty: boolean;
  /** The ids of rows that had a NULL cell, filled from the store for the comparison and still to be written. */
  filled: ReadonlySet<string>;
}

/**
 * Where a pass keeps the snapshot it compares the store against. Two
 * implementations (ADR 0009, beeline-j5bd): the file the snapshot was until
 * the table existed, which the importer and the tests of the matching rules
 * still use, and the `sample_state` table, which the app uses. The comparing
 * logic in recordPass is the same for both.
 */
interface SnapshotBackend {
  readonly kind: "file" | "table";
  /**
   * The rows to compare with: every row where `ids` is null, otherwise those
   * of the samples named. `current` is what the store says of each sample, to
   * fill a cell the table has never stated.
   */
  read(ids: readonly string[] | null, current: ReadonlyMap<string, SampleState>): Promise<PassSnapshot | null>;
  /** Whether the store has been put back behind what the snapshot file says. Only the file has one: the table goes back with the store. */
  wentBack?(file: PassSnapshot | null, store: SnapshotOrigin): Promise<boolean>;
  /**
   * The three writes below return the statements that make them where the snapshot is the table, to be run in the
   * transaction that also writes the pass's entries; the file writes at once and returns none.
   *
   * The first pass: the whole store as it stands. */
  baseline(all: readonly SampleState[], origin: SnapshotOrigin): Promise<string[]>;
  /**
   * A full pass's restatement. `rewrite` is the file's own judgement of
   * whether what it holds differs from `next`; the table compares row by row.
   */
  restateFull(next: readonly SampleState[], origin: SnapshotOrigin, file: PassSnapshot, rewrite: boolean): Promise<string[]>;
  /**
   * A narrowed pass's patch. `next` is the whole file as it would now stand
   * (the file implementation writes it); `touched` are the samples' own rows
   * with their real ids (the table implementation writes only those).
   */
  patch(next: readonly SampleState[], touched: readonly SampleState[], origin: SnapshotOrigin, file: PassSnapshot): Promise<string[]>;
}

/**
 * The old snapshot file, for the importer to read. It is never written: a pass over it is run only with its writes
 * handed back (the importer overrides all three below), and `settle` refuses any other.
 */
const fileBackend = (path: string): SnapshotBackend => ({
  kind: "file",
  async read() {
    const file = await readSnapshotFile(path);
    return file === null ? null : { ...file, empty: file.rows.length === 0, filled: new Set() };
  },
  async wentBack(file, store) {
    return file !== null && store.identity !== "" && file.origin.identity === store.identity && store.highestId < file.origin.highestId;
  },
  async baseline() {
    throw new Error("the snapshot file is read-only");
  },
  async restateFull() {
    throw new Error("the snapshot file is read-only");
  },
  async patch() {
    throw new Error("the snapshot file is read-only");
  },
});

/** The table's column names, in the order the statements below name them. Never written by position. */
const TABLE_COLUMNS = ["sample_id", ...STATE_COLUMNS] as const;

const valuesRow = (s: SampleState): string =>
  `(${[s.id, ...STATE_COLUMNS.map((c) => sqlText(s.fields[c as SampleField] ?? ""))].join(", ")})`;

const sameCells = (a: SampleState, b: SampleState): boolean =>
  STATE_COLUMNS.every((c) => (a.fields[c as SampleField] ?? "") === (b.fields[c as SampleField] ?? ""));

/** Rows per statement: a statement of a few thousand literals is parsed in milliseconds. */
const WRITE_CHUNK = 400;

/**
 * Insert rows that are not there and change those that are, in `sample_state`
 * only where a cell differs. MERGE, and not a delete followed by an insert:
 * deleting every row and inserting them again while a reader holds a
 * transaction open leaves space no checkpoint frees (beeline-kh13,
 * src/refresh-observation-fields.ts says so).
 */
const mergeStatement = (rows: readonly SampleState[]): string =>
  `MERGE INTO sample_state AS t
   USING (VALUES ${rows.map(valuesRow).join(",\n  ")}) AS s(${TABLE_COLUMNS.join(", ")})
   ON t.sample_id = s.sample_id
   WHEN MATCHED AND (${STATE_COLUMNS.map((c) => `t.${c} IS DISTINCT FROM s.${c}`).join(" OR ")})
     THEN UPDATE SET ${STATE_COLUMNS.map((c) => `${c} = s.${c}`).join(", ")}
   WHEN NOT MATCHED THEN INSERT (${TABLE_COLUMNS.join(", ")}) VALUES (${TABLE_COLUMNS.map((c) => `s.${c}`).join(", ")})`;

/** Rows into `sample_state` that are known not to be there (the import into an empty table). */
const stateInsertStatement = (rows: readonly SampleState[]): string =>
  `INSERT INTO sample_state (${TABLE_COLUMNS.join(", ")}) VALUES ${rows.map(valuesRow).join(",\n  ")}`;

const upsertStatement = (rows: readonly SampleState[]): string =>
  `INSERT INTO sample_state (${TABLE_COLUMNS.join(", ")}) VALUES ${rows.map(valuesRow).join(", ")}
   ON CONFLICT (sample_id) DO UPDATE SET ${STATE_COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ")}`;

const deleteStatement = (ids: readonly string[]): string => `DELETE FROM sample_state WHERE sample_id IN (${ids.join(", ")})`;

const chunks = <T>(list: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

const numericIds = (ids: Iterable<string>): string[] => [...ids].filter((id) => /^\d+$/.test(id));

const READ_COLUMNS = `CAST(sample_id AS VARCHAR) AS sample_id, ${STATE_COLUMNS.join(", ")}`;

/** The snapshot as the `sample_state` table, read and written through the store's own reader. */
const tableBackend = (read: StateReader): SnapshotBackend => ({
  kind: "table",
  async read(ids, current) {
    const wanted = ids === null ? null : numericIds(ids);
    const where = wanted === null ? "" : wanted.length === 0 ? "WHERE false" : `WHERE sample_id IN (${wanted.join(", ")})`;
    // As one JSON text, parsed here: 71,000 rows handed back as objects by the driver took four times as long to read
    // at 12% of a core as the same rows as text (measured on the backup of 2026-12-07).
    const [packed] = await read(`SELECT to_json(list(t)) AS rows FROM (SELECT ${READ_COLUMNS} FROM sample_state ${where}) t`);
    const raw: Record<string, unknown>[] = packed?.rows == null ? [] : JSON.parse(String(packed.rows));
    // A narrowed pass reads only its own samples' rows; none found is not the same as an empty snapshot.
    const empty = raw.length > 0 ? false : wanted === null ? true : (await read("SELECT 1 AS present FROM sample_state LIMIT 1")).length === 0;
    const filled = new Set<string>();
    const rows: SampleState[] = [];
    for (const row of raw) {
      const id = String(row.sample_id);
      const now = current.get(id);
      const fields = {} as Record<SampleField, string>;
      for (const f of SAMPLE_FIELDS) {
        const v = row[f];
        if (v == null) {
          // The log has never stated this field of the sample. It takes what the store says, so nothing is entered
          // for it, and the row is written so that it is stated from here on (the table's comment promises this).
          // A sample the pass has no state for (a live one with no primary collector) keeps its row as it was,
          // NULLs included: the pass cannot speak for it.
          if (now !== undefined) filled.add(id);
          fields[f] = now?.fields[f] ?? ABSENT;
        } else fields[f] = String(v);
      }
      rows.push({ id, collector: fields.collector, sample_number: fields.sample_number, date_start: fields.date_start, fields });
    }
    return { rows, origin: NO_ORIGIN, body: "", malformed: 0, empty, filled };
  },
  async baseline(all) {
    const rows = all.filter((s) => s.id !== "");
    return chunks(rows, WRITE_CHUNK).map(mergeStatement);
  },
  async restateFull(next, _origin, file) {
    const old = new Map(file.rows.map((r) => [r.id, r]));
    const keep = new Map<string, SampleState>();
    for (const s of next) if (s.id !== "" && !keep.has(s.id)) keep.set(s.id, s);
    const changed: SampleState[] = [];
    for (const s of keep.values()) {
      const was = old.get(s.id);
      if (was === undefined || file.filled.has(s.id) || !sameCells(was, s)) changed.push(s);
    }
    const gone = [...old.keys()].filter((id) => !keep.has(id));
    return [...chunks(changed, WRITE_CHUNK).map(mergeStatement), ...chunks(gone, 1000).map(deleteStatement)];
  },
  async patch(_next, touched) {
    const rows = touched.filter((s) => s.id !== "");
    return chunks(rows, WRITE_CHUNK).map(upsertStatement);
  },
});

// ── The entries in the store ─────────────────────────────────────────────

/** What a pass hands back for the importer to write in its own transaction. */
interface PassOutput {
  markers: Marker[];
  rows: SampleChange[];
}

/** What a commit needs to know of the pass besides its rows. */
interface CommitContext {
  at: string;
  source: SampleChangeSource;
  /** The act's author, person and reason are the pass's own, never read back from its rows: a marker row carries none. */
  author?: string;
  authorPersonId?: number;
  reason?: string;
  jobRunId?: number;
}

/** The instant as text the way the history reads it back: `new Date().toISOString()`'s form. */
const AT_TEXT_SQL = `strftime(changed_at, '%Y-%m-%dT%H:%M:%S.%g') || 'Z'`;


/** The marker as the row of an entry about nothing: a restart or a shared reference. */
const markerRow = (m: Marker, store: string, source: SampleChangeSource): SampleChange =>
  m.kind === "restart"
    ? { at: "", collector: "", sample_number: "", date_start: "", field: IDS_RESTART as SampleField, old_value: "", new_value: String(m.lastId), author: "", source, reason: "", store, sample_id: "" }
    : {
        at: "",
        collector: m.ref.collector,
        sample_number: m.ref.sample_number,
        date_start: m.ref.date_start,
        field: SHARED_REFERENCE as SampleField,
        old_value: "",
        new_value: "",
        author: "",
        source,
        reason: "",
        store,
        sample_id: "",
      };

const insertStatement = (changeId: number, firstSeq: number, rows: readonly SampleChange[], ctx: CommitContext): string =>
  `INSERT INTO sample_change (change_id, seq, changed_at, sample_id, collector, sample_number, date_start, field, old_value, new_value, author, author_person_id, source, reason, job_run_id)
   VALUES ${rows
     .map((r, i) => {
       const about = r.sample_id !== "" && (SAMPLE_FIELDS as readonly string[]).includes(r.field);
       return `(${changeId}, ${firstSeq + i}, ${timestampLiteral(ctx.at)}, ${about ? nullableInt(r.sample_id) : "NULL"}, ${sqlText(r.collector)}, ${sqlText(r.sample_number)}, ${sqlText(r.date_start)}, ${sqlText(r.field)}, ${sqlText(r.old_value)}, ${sqlText(r.new_value)}, ${nullableText(r.author)}, ${about ? nullableInt(ctx.authorPersonId) : "NULL"}, ${sqlText(r.source)}, ${nullableText(r.reason)}, ${nullableInt(ctx.jobRunId)})`;
     })
     .join(",\n  ")}`;

/**
 * Write a pass: the act's row in `change`, its entries and the `sample_state` statements it goes with, in one
 * transaction, so that they cannot disagree (ADR 0009). A pass that writes no entry draws no change id and writes no
 * row in `change`. The id is drawn inside the turn that `commitAct` (src/change.ts) holds, which the pass takes inside
 * its own queue, and the journal is appended after the commit and outside the turn. A failed pass leaves a gap in the
 * ids, which is harmless.
 */
async function commitPass(
  read: StateReader,
  paths: SampleLogPaths,
  ctx: CommitContext,
  store: string,
  markers: readonly Marker[],
  rows: readonly SampleChange[],
  statements: readonly string[],
): Promise<void> {
  const entries = [...markers.map((m) => markerRow(m, store, ctx.source)), ...rows];
  if (entries.length === 0) {
    await runAtomically(read, statements);
    return;
  }
  await commitAct(
    read,
    { at: ctx.at, source: ctx.source, author: ctx.author, authorPersonId: ctx.authorPersonId, reason: ctx.reason, jobRunId: ctx.jobRunId },
    (changeId) => {
      let seq = 1;
      const inserts = chunks(entries, WRITE_CHUNK).map((chunk) => {
        const statement = insertStatement(changeId, seq, chunk, ctx);
        seq += chunk.length;
        return statement;
      });
      return [...inserts, ...statements];
    },
  );
  await journalCommitted(read, paths);
}

/**
 * The references the log already says were shared: the old file's lines and, in the table, its `shared_reference`
 * rows, as `sharedKey`s.
 */
async function knownSharedReferences(read: StateReader, paths: SampleLogPaths, backend: SnapshotBackend): Promise<Set<string>> {
  const known = new Set(((await readSampleLog(paths.log)).shared ?? []).map((r) => sharedKey(r.store, r)));
  if (backend.kind === "table") {
    const store = String((await read(STORE_IDENTITY_SQL))[0]?.identity ?? "");
    for (const r of await read(`SELECT collector, sample_number, date_start FROM sample_change WHERE field = '${SHARED_REFERENCE}'`)) {
      known.add(sharedKey(store, { collector: String(r.collector), sample_number: String(r.sample_number), date_start: String(r.date_start) }));
    }
  }
  return known;
}

/**
 * Whether sample ids above the store's own last one are filed in the old file, which a store put back to an earlier
 * copy would draw again (ADR 0009, After a store is put back): if so, the id the restart row names, the last one that
 * is the store's own; otherwise null. The ids that count are those the old file's restart lines and the table's
 * `ids_restart` rows have not hidden. A row written for this is itself a hiding one, so the next pass finds nothing.
 *
 * The id named is the lowest of: the store's last drawn id, `cap` (a pass for a sample just made names the id before
 * it), and the highest sample id `sample_state` holds. A pass run after the store drew ids for new samples would
 * otherwise name an id above theirs, and leave the old entries under those ids to be shown.
 *
 * Deleting the newest sample lowers the highest id in `sample_state`, and if the old file files entries under the
 * deleted sample's id, a row is written that names the id below it. That is harmless: a row that names too low an id
 * hides more, never less, and what it hides is what the file and the table hold under ids above it. Every sample the
 * store has is either in `sample_state` (so at or below the id named) or made since (so above every id the file
 * holds), so the only entries hidden are the deleted sample's own, which no page or export reads. It is written
 * once, and the next pass finds nothing above it.
 */
/** Whether the samples that would have drawn the filed ids again were found, by the highest filed id and the highest row. */
const reuseSeen = new Map<string, boolean>();

async function restartRow(read: StateReader, paths: SampleLogPaths, store: SnapshotOrigin, cap: number): Promise<number | null> {
  if (store.identity === "") return null;
  const filed = filedIds(await readSampleLog(paths.log), store.identity);
  if (filed.length === 0) return null;
  // The id the row would name: below any sample the store has drawn an id for since the table last recorded one.
  const [state] = await read("SELECT CAST(max(sample_id) AS BIGINT) AS top FROM sample_state");
  const top0 = state?.top == null ? 0 : Number(state.top);
  const bound = Math.min(store.highestId, cap, state?.top == null ? Infinity : top0);
  let limit = Infinity;
  for (const r of await read(`SELECT new_value FROM sample_change WHERE field = '${IDS_RESTART}'`)) {
    if (/^\d+$/.test(String(r.new_value))) limit = Math.min(limit, Number(r.new_value));
  }
  let highest = 0;
  for (const id of filed) {
    if (id > limit) break;
    highest = id;
  }
  if (highest <= bound) return null;
  // The file files an id above the bound. That is a store put back only if the ids were drawn again. The sequence is
  // below an id the file files only after a restore (every id it filed was drawn from it).
  if (highest > store.highestId) return bound;
  // The sequence has drawn past it since, so look for the samples that drew the filed ids again: samples between the
  // highest row and the highest filed id that have a reference (so a pass would give them a row) and have none. A live
  // sample with older history and no row, whose collector no reference names, is not one of them.
  // Asked again only when something it depends on has changed: a sample that draws an id moves the sequence.
  const key = `${store.identity}:${highest}:${top0}:${store.highestId}:${cap}`;
  let reused = reuseSeen.get(key);
  if (reused === undefined) {
    const [n] = await read(
      `SELECT count(*) AS n FROM (${SAMPLE_STATE_SQL}) t
       WHERE t.collector IS NOT NULL AND CAST(t.sample_id AS BIGINT) > ${top0} AND CAST(t.sample_id AS BIGINT) <= ${highest}
         AND t.sample_id NOT IN (SELECT CAST(sample_id AS VARCHAR) FROM sample_state)`,
    );
    reused = Number(n?.n ?? 0) > 0;
    reuseSeen.set(key, reused);
  }
  return reused ? bound : null;
}

// ── The journal ──────────────────────────────────────────────────────────

/**
 * A file outside the store that says what `sample_change` says, written after each commit and never read for the
 * app's own work (ADR 0009). It exists so that what a restore or a damaged store loses is still on disk: the file
 * survives the store.
 *
 * Its first line is a header; every other record has these cells, and a `store_restored` record is one that says the
 * store was put back to an earlier copy.
 */
const JOURNAL_COLUMNS = [
  "store",
  "change_id",
  "seq",
  "at",
  "sample_id",
  "collector",
  "sample_number",
  "date_start",
  "field",
  "old_value",
  "new_value",
  "author",
  "author_person_id",
  "source",
  "reason",
  "job_run_id",
] as const;
const JOURNAL_HEADER = JOURNAL_COLUMNS.join(",");
const STORE_RESTORED = "store_restored";

/**
 * What a row says, apart from where it stands: change ids come from `entity_id_seq`, which goes back with a restored
 * store, so the same `(change_id, seq)` and instant can name a different edit after a restore. The journal and the
 * store are compared by this as well as by place.
 */
const rowPrint = (r: Record<string, unknown>): string =>
  [r.at, r.sample_id ?? "", r.collector, r.sample_number, r.date_start, r.field, r.old_value, r.new_value, r.source].map((v) => String(v ?? "")).join("\u001f");

interface JournalRecord {
  /** `rowPrint` of the row it copies; for a restore record, of the row it names (kept in its `reason` cell). */
  print: string;
  store: string;
  change_id: number;
  seq: number;
  at: string;
  field: string;
  old_value: string;
}

/**
 * The columns `sample_change` is read with, for the journal and for the history: the instant as text, and the
 * optional cells as empty text rather than null.
 */
const ENTRY_COLUMNS = `change_id, seq, ${AT_TEXT_SQL} AS at, CAST(sample_id AS BIGINT) AS sample_id, collector, sample_number, date_start, field, old_value, new_value,
         coalesce(author, '') AS author, CAST(author_person_id AS BIGINT) AS author_person_id, source, coalesce(reason, '') AS reason, CAST(job_run_id AS BIGINT) AS job_run_id`;

/** One record, with its cells in the order of `columns` (the journal's own header, which is read, not assumed). */
const journalLine = (store: string, r: Record<string, unknown>, columns: readonly string[] = JOURNAL_COLUMNS): string => {
  const values: Record<string, unknown> = {
    store,
    change_id: r.change_id,
    seq: r.seq,
    at: r.at,
    sample_id: r.sample_id ?? "",
    collector: r.collector,
    sample_number: r.sample_number,
    date_start: r.date_start,
    field: r.field,
    old_value: r.old_value,
    new_value: r.new_value,
    author: r.author,
    author_person_id: r.author_person_id ?? "",
    source: r.source,
    reason: r.reason,
    job_run_id: r.job_run_id ?? "",
  };
  return columns.map((c) => cell(String(values[c] ?? ""))).join(",");
};

/**
 * The end, in bytes, of the last whole record of `bytes`: after a newline that is outside any quoted value. A record cut off
 * mid-way, or in a quoted value that holds a newline, ends before it.
 */
function wholeLength(bytes: Uint8Array): number {
  // Counted in bytes: a quote and a newline are single bytes that no longer UTF-8 sequence contains, and a file that
  // stops inside a multibyte letter must not have that letter decoded (it would grow to three bytes) before it is measured.
  let inQuotes = false;
  let end = 0;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 0x22) inQuotes = !inQuotes;
    else if (c === 0x0a && !inQuotes) end = i + 1;
  }
  return end;
}

interface JournalState {
  /** This process has checked the journal against the store. */
  verified: boolean;
  /** The cells of each record, in the order of the journal's header. */
  columns: readonly string[];
  /** The last (change_id, seq) the journal holds, or null where it holds none. */
  last: [number, number] | null;
  /** `rowPrint` of the row at `last`, to tell that the store still has that row and not another under its place. */
  lastPrint: string | null;
}
const journals = new Map<string, JournalState>();

const sqlRowAfter = (c: number, s: number) => `(change_id, seq) > (${c}, ${s})`;

export interface JournalSync {
  /** Records the journal had after its last whole one that were cut off, in bytes. */
  cutOff: number;
  /** Rows of the store appended to the journal. */
  appended: number;
  /** The store was found put back to an earlier copy, and a restore record says so. */
  restored: boolean;
  /** The journal was another store's, and was set aside under this name. */
  setAside: string | null;
}

/** How much of the journal's end is read first, to check it against the store. */
const JOURNAL_TAIL_BYTES = 64 * 1024;

export interface JournalReadOptions {
  /** Read the whole file, as every case the end of it cannot settle does. For tests that compare the two ways. */
  whole?: boolean;
  /** How many bytes of the end to read first (tests make it small). */
  tailBytes?: number;
  /** Filled in: the bytes read from the file, and whether the whole file had to be read. */
  stats?: { bytesRead: number; wholeFile: boolean };
}

/** The records of a journal's rows, found by the names in its header; a row of the wrong width is not a record. */
function journalRecordsOf(rows: readonly string[][], header: readonly string[]): JournalRecord[] {
  const at = (name: string) => header.indexOf(name);
  const parsed: JournalRecord[] = [];
  for (const r of rows) {
    if (r.length !== header.length) continue;
    const field = r[at("field")]!;
    const cellOf = (name: string) => (at(name) === -1 ? "" : r[at(name)]!);
    parsed.push({
      store: r[at("store")]!,
      change_id: Number(r[at("change_id")]),
      seq: Number(r[at("seq")]),
      at: r[at("at")]!,
      field,
      old_value: r[at("old_value")]!,
      // A restore record keeps the print of the row it names in its reason cell; any other record is a copy of its row.
      print:
        field === STORE_RESTORED
          ? cellOf("reason")
          : rowPrint({ at: r[at("at")], sample_id: cellOf("sample_id"), collector: cellOf("collector"), sample_number: cellOf("sample_number"), date_start: cellOf("date_start"), field, old_value: r[at("old_value")], new_value: cellOf("new_value"), source: cellOf("source") }),
    });
  }
  return parsed;
}

/**
 * The header and the last whole records of a journal, read from the end of the file without reading the rest. Null
 * where the end cannot settle what the file says, and the caller reads the whole file: a file no longer than the end
 * block, a header that is quoted or lacks a column the check needs, or an end in which no start of a record can be
 * proved.
 *
 * A quoted value can hold a newline, so a newline in the middle of the file does not show a record begins after it,
 * and the file's quotes before that point are not counted. A start is taken as proved when the text from it, parsed
 * with the quotes closed at that point, gives at least two whole records, each as wide as the header with whole
 * numbers for `change_id` and `seq`. A newline inside a quoted value would need the rest of that value to look like
 * such records, with its quotes doubled, which the writer of the journal never makes. If none of the newlines in the
 * block proves a start, the block is made four times longer, until it reaches the header.
 */
async function readJournalTail(
  path: string,
  tailBytes: number,
  stats: { bytesRead: number },
): Promise<{ header: string[]; rows: string[][]; cutOffBytes: number; size: number } | null> {
  let fh;
  try {
    fh = await open(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const size = (await fh.stat()).size;
    if (size <= tailBytes) return null;
    const read = async (from: number, to: number): Promise<Buffer> => {
      const buf = Buffer.alloc(to - from);
      const { bytesRead } = await fh.read(buf, 0, buf.length, from);
      stats.bytesRead += bytesRead;
      return buf.subarray(0, bytesRead);
    };
    const head = await read(0, tailBytes);
    const newline = head.indexOf(10);
    if (newline === -1) return null;
    const headerText = head.subarray(0, newline).toString("utf8");
    if (headerText.includes('"')) return null;
    const header = parseCsv(`${headerText}\n`)[0] ?? [];
    for (const n of ["store", "change_id", "seq", "at", "field", "old_value"]) if (!header.includes(n)) return null;
    const ids = [header.indexOf("change_id"), header.indexOf("seq")];
    for (let want = tailBytes; ; want *= 4) {
      const start = size - want;
      // The block must begin after the header, and the newline that ends the header is not a candidate.
      if (start <= newline) return null;
      const buf = await read(start, size);
      let nl = buf.indexOf(10);
      for (let tries = 0; nl !== -1 && tries < 50; tries++, nl = buf.indexOf(10, nl + 1)) {
        const rest = buf.subarray(nl + 1);
        const whole = wholeLength(rest);
        if (whole === 0) continue;
        const rows = parseCsv(rest.subarray(0, whole).toString("utf8"));
        if (rows.length < 2 || !rows.every((r) => r.length === header.length && ids.every((i) => /^\d+$/.test(r[i]!)))) continue;
        return { header, rows, cutOffBytes: rest.length - whole, size };
      }
    }
  } finally {
    await fh.close();
  }
}

/**
 * The last record of the journal that the store also holds, with the same instant. `end` says it is the journal's
 * last record, which is the ordinary case (the journal is level with the store or behind it). Otherwise the store was
 * put back, and the place is the last row they share, looked for backwards from the end in steps of a few hundred
 * records so that a store put back by one pass costs one query. A restore record stands for the row it names. Null
 * where they share none.
 */
async function lastShared(read: StateReader, records: readonly JournalRecord[]): Promise<{ place: [number, number]; end: boolean; print: string } | null> {
  const STEP = 400;
  const newest = records[records.length - 1];
  for (let hi = records.length; hi > 0; hi -= STEP) {
    const chunk = records.slice(Math.max(0, hi - STEP), hi);
    const wanted = chunk.filter((r) => r.change_id > 0);
    const found =
      wanted.length === 0
        ? []
        : await read(`SELECT ${ENTRY_COLUMNS} FROM sample_change WHERE (change_id, seq) IN (${wanted.map((r) => `(${r.change_id}, ${r.seq})`).join(", ")})`);
    const prints = new Map(found.map((f) => [`${f.change_id}:${f.seq}`, rowPrint(f)]));
    for (const r of [...chunk].reverse()) {
      // A restore record that names no row stands for the empty store.
      if (r.field === STORE_RESTORED && r.change_id === 0) return { place: [0, 0], end: r === newest, print: "" };
      if (prints.get(`${r.change_id}:${r.seq}`) === r.print) return { place: [r.change_id, r.seq], end: r === newest, print: r.print };
    }
  }
  return null;
}

/**
 * Check the journal against the store, then make it say everything the store says. Run before the first pass of
 * each process (the app's boot and every command-line run), and again after a failed append.
 *
 * - A last record that is cut off is cut back to the last whole record (a quoted value can hold a newline, so a
 *   newline is not the test).
 * - A journal whose last record names another store is set aside and written again from this one.
 * - The journal's last (change_id, seq) is looked for in the store, with the same instant. Found: the journal is
 *   behind or level, and the rows after it are appended, which completes a pass whose append stopped half way.
 *   Not found, or found with another instant: the store was put back to an earlier copy, and a `store_restored`
 *   record names the highest (change_id, seq) the store has; from there the journal follows the store.
 */
export async function syncJournal(read: StateReader, journal: string, options: JournalReadOptions = {}): Promise<JournalSync> {
  const result: JournalSync = { cutOff: 0, appended: 0, restored: false, setAside: null };
  const state: JournalState = { verified: false, columns: JOURNAL_COLUMNS, last: null, lastPrint: null };
  journals.set(journal, state);
  const stats = options.stats ?? { bytesRead: 0, wholeFile: false };
  const store = String((await read(STORE_IDENTITY_SQL))[0]?.identity ?? "");
  await mkdir(dirname(journal), { recursive: true });
  let present = false;
  let header: string[] = [];
  let parsed: JournalRecord[] = [];
  // The ordinary case reads only the end of the file: where its last record is in the store, the journal is level
  // with the store or behind it, and nothing before the end matters. Anything else is read from the start.
  let settled: Awaited<ReturnType<typeof lastShared>> | undefined;
  let cutOffBytes = 0;
  let keepBytes = -1;
  if (options.whole !== true) {
    const tail = await readJournalTail(journal, options.tailBytes ?? JOURNAL_TAIL_BYTES, stats);
    // The end settles the check by itself in one case only: its last record is whole and the store holds that record,
    // with the same content. The store's word is what makes the proved start safe to rely on. A journal of another
    // store, an end that looks cut off and anything that looks like a restore are all read from the start of the file,
    // since a wrong start must never set a journal aside or cut a record off.
    if (tail !== null && tail.cutOffBytes === 0) {
      const tailRecords = journalRecordsOf(tail.rows, tail.header);
      const newest = tailRecords[tailRecords.length - 1];
      const found = newest === undefined || newest.store !== store ? null : await lastShared(read, tailRecords);
      if (found !== null && found.end) {
        present = true;
        header = tail.header;
        parsed = tailRecords;
        settled = found;
      }
    }
  }
  if (!present) {
    stats.wholeFile = true;
    let bytes: Buffer = Buffer.alloc(0);
    try {
      bytes = await readFile(journal);
      stats.bytesRead += bytes.length;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const whole = wholeLength(bytes);
    if (whole < bytes.length) {
      // Cut the file back to the end of the last whole record, by its length in bytes: nothing before it is rewritten.
      cutOffBytes = bytes.length - whole;
      keepBytes = whole;
    }
    const text = bytes.subarray(0, whole).toString("utf8");
    present = text !== "";
    const table = text === "" ? [] : parseCsv(text);
    header = table[0] ?? [];
    parsed = journalRecordsOf(table.slice(1), header);
  }
  if (keepBytes >= 0 && cutOffBytes > 0) {
    result.cutOff = cutOffBytes;
    await truncate(journal, keepBytes);
  }
  // The cells are found by the names in the file's own header, so a journal with its columns in another order, or
  // with one more, is still read as what it says.
  const needed = ["store", "change_id", "seq", "at", "field", "old_value"];
  if (present && needed.some((n) => !header.includes(n))) {
    result.setAside = await asideName(journal, "unreadable");
    await rename(journal, result.setAside);
    console.warn(`${journal} has a header this code cannot read: set aside as ${result.setAside}, and written again from this store`);
    present = false;
    parsed = [];
  } else if (present) state.columns = header;
  const last = parsed[parsed.length - 1];
  let from: [number, number] = [0, 0];
  if (last !== undefined && last.store !== store && store !== "") {
    // Another store's journal. It is kept, under a name no earlier one has, and this store's is written from its rows.
    result.setAside = await asideName(journal, "other-store");
    await rename(journal, result.setAside);
    console.warn(`${journal} is another store's journal: set aside as ${result.setAside}, and written again from this store`);
    present = false;
    state.columns = JOURNAL_COLUMNS;
  } else if (last !== undefined) {
    const sharedPlace = settled !== undefined ? settled : await lastShared(read, parsed);
    if (sharedPlace !== null && sharedPlace.end) {
      from = sharedPlace.place;
      state.lastPrint = sharedPlace.print;
    }
    else {
      // The journal's last record is not in the store as it says (or no longer is): the store was put back. The record
      // names the last row the journal and the store still share, and the store's rows after it are written behind it.
      const shared = sharedPlace === null ? null : sharedPlace.place;
      const [c, sq] = shared ?? [0, 0];
      const [row] = c > 0 ? await read(`SELECT ${ENTRY_COLUMNS} FROM sample_change WHERE change_id = ${c} AND seq = ${sq}`) : [];
      const lines = journalLine(
        store,
        {
          change_id: c,
          seq: sq,
          at: new Date().toISOString(),
          sample_id: "",
          collector: "",
          sample_number: "",
          date_start: "",
          field: STORE_RESTORED,
          old_value: row === undefined ? "" : row.at,
          new_value: String(c),
          author: "",
          author_person_id: "",
          source: "reconcile",
          reason: row === undefined ? "" : rowPrint(row),
          job_run_id: "",
        },
        state.columns,
      );
      await appendFile(journal, `${lines}\n`);
      console.warn(
        `${journal} ends at change ${last.change_id}, seq ${last.seq}, which this store does not have as the journal says: the store was ` +
          `put back to an earlier copy. A restore record was appended, and the journal follows the store from change ${c}, seq ${sq}, the last row they share.`,
      );
      result.restored = true;
      from = [c, sq];
      state.lastPrint = row === undefined ? "" : rowPrint(row);
    }
  }
  // No journal at all, an empty one, or another store's that was just set aside: it begins with the header.
  if (!present) await writeFile(journal, `${JOURNAL_HEADER}\n`);
  state.last = from;
  state.verified = true;
  result.appended = await appendMissing(read, journal, store);
  return result;
}

/** Append the store's rows after the journal's last, in order. */
async function appendMissing(read: StateReader, journal: string, store?: string): Promise<number> {
  const state = journals.get(journal)!;
  const identity = store ?? String((await read(STORE_IDENTITY_SQL))[0]?.identity ?? "");
  const [c, s] = state.last ?? [0, 0];
  // The row the journal ends at is read again, so that a store that has gone back and drawn the same place for another
  // edit is found now and not skipped: the check at the next pass sets it right.
  if (c > 0 && state.lastPrint !== null) {
    const [held] = await read(`SELECT ${ENTRY_COLUMNS} FROM sample_change WHERE change_id = ${c} AND seq = ${s}`);
    if (held === undefined || rowPrint(held) !== state.lastPrint) throw new Error(`the store no longer has the row the journal ends at (change ${c}, seq ${s})`);
  }
  const missing = await read(`SELECT ${ENTRY_COLUMNS} FROM sample_change WHERE ${sqlRowAfter(c, s)} ORDER BY change_id, seq`);
  if (missing.length === 0) return 0;
  await appendFile(journal, `${missing.map((r) => journalLine(identity, r, state.columns)).join("\n")}\n`);
  const end = missing[missing.length - 1]!;
  state.last = [Number(end.change_id), Number(end.seq)];
  state.lastPrint = rowPrint(end);
  return missing.length;
}

/** Before a process's first pass: make the journal match the store. A failure is reported and the pass goes on. */
async function journalBeforePass(read: StateReader, paths: SampleLogPaths): Promise<void> {
  if (paths.journal === undefined) return;
  if (journals.get(paths.journal)?.verified === true) return;
  try {
    await syncJournal(read, paths.journal);
  } catch (err) {
    journals.delete(paths.journal);
    console.warn(`the sample journal ${paths.journal} could not be brought up to the store (${(err as Error).message}); it is tried again with the next pass`);
  }
}

/** After a commit: the pass's rows to the journal. A failure leaves the journal behind, and the next pass checks it again. */
async function journalCommitted(read: StateReader, paths: SampleLogPaths): Promise<void> {
  if (paths.journal === undefined) return;
  const state = journals.get(paths.journal);
  if (state === undefined || !state.verified) return;
  try {
    await appendMissing(read, paths.journal);
  } catch (err) {
    state.verified = false;
    console.warn(`the sample journal ${paths.journal} could not be appended to (${(err as Error).message}); it is brought up to the store with the next pass`);
  }
}

// ── Recording ────────────────────────────────────────────────────────────

export interface SampleRecordOptions {
  source: SampleChangeSource;
  author?: string;
  reason?: string;
  /** The instant recorded on every entry; defaulted so tests can pin it. */
  at?: string;
  /**
   * Narrow the pass to some samples — `s.entity_id = 42` from the edit
   * screen, so its author is credited with its edit and nothing else. The
   * snapshot is then patched for those samples and restated; everything else
   * keeps what the last full pass said.
   */
  where?: string;
  /**
   * For a pass narrowed to one sample: the caller has just made it. A
   * one-sample pass otherwise leaves a sample with no snapshot row to the
   * next full pass, which enters it under nobody's name; a trap sample
   * entered in Beeline has no corrections file to hold who entered it
   * (beeline-7r0g). Entered as arriving unless a row already carries its
   * id, and never compared with a row that does not: a sample just made is
   * no earlier row's sample, whatever sits under its reference.
   */
  created?: boolean;
  /** The person (`person.entity_id`) the entries are credited to, written beside the login in `author`. */
  authorPersonId?: number;
  /** The run of the job (`job_run.entity_id`) that made the pass. */
  jobRunId?: number;
}

export interface SampleRecordResult {
  appended: number;
  /** Samples sharing one reference with another this pass — see SampleStates.colliding. */
  colliding: number;
  /**
   * Colliding samples that had no row in the snapshot, and were given one from
   * the store as it stands, with nothing recorded (the first full pass after a
   * snapshot that predates recording them). The number that shows the pass
   * that followed the deploy did its work; a log that grew by thousands in
   * its place means the seeding failed.
   */
  seeded: number;
  /**
   * True on the pass that found no snapshot and wrote one: the whole corpus
   * as it stands, recorded as zero entries. The person log writes its
   * baseline INTO the log and reads it forever; a million-row baseline is
   * why this one lives beside it instead (ADR 0007, beeline-ewl).
   */
  baselined: boolean;
  unreferenceable: number;
  contested: number;
  /**
   * Set when a full pass found a snapshot that mostly names samples this
   * store does not hold, and so appended nothing and restated nothing: the
   * snapshot is another store's statement, and the difference between two
   * stores is not a history of either (beeline-hrw). Says what to do.
   */
  refused: string | null;
}

/**
 * Reconcile the log with the store: append an entry for every field whose
 * value differs from what the snapshot last said, then restate the snapshot.
 * Idempotent — a second pass appends nothing — which is what lets every
 * producer call it without coordinating, and what catches the writer that
 * forgot.
 *
 * A triple falling silent is recorded as nothing (ADR 0007): it is equally a
 * deleted sample, a reference that moved beyond the evidence above, and a
 * store promoted from a smaller corpus. Its history simply stops, and the
 * snapshot restatement drops the row.
 *
 * A sample that shares its triple with another is not that: it is recorded
 * by its id alone (beeline-vdd3). Its row is found by id and by nothing
 * else, since the reference cannot say which of the two it is.
 */
export async function recordSampleChanges(
  read: StateReader,
  paths: SampleLogPaths,
  opts: SampleRecordOptions,
): Promise<SampleRecordResult> {
  // One pass at a time per snapshot: the app records an authored edit per
  // request and the nightly reconciles in the same process, and two passes
  // interleaving their read-diff-restate would re-derive each other's
  // differences into the append-only log (CodeRabbit on PR #32). The same
  // queue shape appendSampleChanges uses.
  return queuedPass(paths, async () => {
    // The first pass of a process over a store whose snapshot may still be a
    // file: the CLIs and the jobs come here without the boot having run.
    await timeStep("record: journalBeforePass", () => journalBeforePass(read, paths));
    const gate = await timeStep("record: settleImport", () => settleImport(read, paths, opts.source));
    if (gate.refused !== null) return refusedResult(gate.refused);
    return timeStep("record: recordPass", () => recordPass(read, paths, opts, tableBackend(read)));
  });
}

const recordQueues = new Map<string, Promise<unknown>>();

function queuedPass<T>(paths: SampleLogPaths, run: () => Promise<T>): Promise<T> {
  const queued = (recordQueues.get(paths.state) ?? Promise.resolve()).then(run);
  recordQueues.set(
    paths.state,
    queued.then(
      () => {},
      () => {},
    ),
  );
  return queued;
}

const refusedResult = (refused: string): SampleRecordResult => ({
  appended: 0,
  baselined: false,
  unreferenceable: 0,
  colliding: 0,
  seeded: 0,
  contested: 0,
  refused,
});

async function recordPass(
  read: StateReader,
  paths: SampleLogPaths,
  opts: SampleRecordOptions,
  backend: SnapshotBackend,
  /** The importer's: the entries are handed back, to be written in its own transaction. */
  collect?: PassOutput,
): Promise<SampleRecordResult> {
  const found = await timeStep("record: readSampleStates", () => readSampleStates(read, opts.where ?? ""));
  const { states, collidingStates, suppressedKeys, suppressedObservations, carriedObservations, liveCollectors, liveIds, unreferenceable } = found;
  const store = await timeStep("record: readStoreOrigin", () => readStoreOrigin(read));
  const at = opts.at ?? new Date().toISOString();
  const markers: Marker[] = [];
  let { colliding } = found;
  // The samples this pass was narrowed to, by id, with the triple each stands
  // on (never the key a colliding sample is kept under below: the check on a
  // row that carries a made sample's id compares triples).
  const narrowedTo = new Map<string, string>();
  for (const [key, state] of states) narrowedTo.set(state.id, key);
  for (const state of collidingStates.values()) narrowedTo.set(state.id, stateKey(state));
  // A narrowed pass holds one sample and cannot see a second one on the same
  // triple, so ask the store, and treat the sample as a full pass would:
  // recorded by its id alone.
  if (opts.where != null) {
    for (const [key, state] of [...states]) {
      const [row] = await read(tripleCountSql(state));
      const n = Number(row?.n ?? 1);
      if (n <= 1) continue;
      states.delete(key);
      collidingStates.set(state.id, state);
      suppressedKeys.add(key);
      if (state.fields.observation !== "") suppressedObservations.add(state.fields.observation);
      colliding += n;
    }
  }
  // The references some samples share now, one sample of each, for the log to
  // say so (SharedReference). A full pass has every sample of a reference
  // among the colliding ones; a narrowed pass has only the ones the store
  // said share theirs.
  const sharedNow = (): SampleState[] => {
    const per = new Map<string, SampleState[]>();
    for (const c of collidingStates.values()) per.set(stateKey(c), [...(per.get(stateKey(c)) ?? []), c]);
    return [...per.values()].filter((list) => opts.where != null || list.length > 1).map((list) => list[0]!);
  };
  // The colliding samples go through the diff and the restatement beside the
  // others, under a key that cannot be a triple's (a triple's begins `name:`
  // or `inat:`).
  const collidingKey = (state: SampleState) => `#${state.id}`;
  // The lowest id among samples the caller has just made, less one: the last
  // id that was handed out before them. Taken from every sample the narrowed
  // query returned (`liveIds`), not from `states`, which has just lost a new
  // sample that shares its number with another (CodeRabbit on this branch).
  const beforeMade = (): number => {
    const ids = [...liveIds].map(Number).filter((n) => n > 0);
    return opts.where != null && opts.created === true && ids.length > 0 ? Math.min(...ids) - 1 : store.highestId;
  };
  // Where the pass's entries go. The snapshot file's entries are appended to the old log, then the file is written
  // (a duplicate in a log is legible where a lost row is not). The table's go into the store with the statements
  // that restate it, in one transaction. The importer's are handed back, to be written in its own.
  const settle = async (rows: SampleChange[], build: () => Promise<string[]>): Promise<void> => {
    if (collect !== undefined) {
      collect.markers.push(...markers);
      collect.rows.push(...rows);
      await build();
      return;
    }
    // Only the importer runs a pass over the snapshot file, and it passes `collect`: nothing here writes that file or
    // the old log.
    if (backend.kind === "file") throw new Error("a pass over the snapshot file may only hand its entries back to the importer");
    await commitPass(read, paths, { at, source: opts.source, author: opts.author, authorPersonId: opts.authorPersonId, reason: opts.reason, jobRunId: opts.jobRunId }, store.identity, markers, rows, await build());
  };
  // A store put back to an earlier copy draws again the ids of samples the old file has entries under; a restart row
  // says so, ahead of anything else this pass writes.
  if (backend.kind === "table" && collect === undefined) {
    const lastId = await restartRow(read, paths, store, beforeMade());
    if (lastId !== null) markers.push({ kind: "restart", lastId });
  }
  // What the store says of each sample, by id: the table fills a cell it has never stated from it.
  const current = new Map<string, SampleState>();
  for (const state of [...states.values(), ...collidingStates.values()]) current.set(state.id, state);
  // A narrowed pass over the table reads only its own samples' rows, by id.
  const file = await backend.read(opts.where == null ? null : numericIds(liveIds), current);
  // The table's rows belong to this store, and say so as a file's first line does.
  if (file !== null && backend.kind === "table") file.origin = { ...store, collidingById: true };
  const snapshot = file?.rows ?? null;
  // The ids in a snapshot file are believed only where this store wrote it and
  // has not gone back to an earlier copy since (SnapshotOrigin). Otherwise
  // they are blanked, and each sample is matched as it was before ids. Rows in
  // the store's own table belong to it, and are believed wherever there are any.
  let believed = file !== null && (backend.kind === "table" ? !file.empty : idsBelong(file.origin, store));
  // Where the store has gone back, its ids above the last one it now has
  // will be drawn again, and the log says so once (IdsRestart). Only a full
  // pass writes the store's own first line afterwards, so only a full pass
  // says it, below, once it knows it will. Asked where it is needed: for the
  // table it reads the log, which a pass has no other use for here.
  const wentBack = async () => backend.wentBack !== undefined && (await backend.wentBack(file, store));
  // And not where a sample the caller has just made already has a row by its
  // id. That row is a sample that is gone, in a store put back to an earlier
  // copy whose ids have since caught up with the snapshot's; believing it
  // would enter the new sample as the old one, renumbered. The pass the app
  // makes as it starts sees the lower id and corrects the file first, so
  // this is for the start where that pass failed (Fable's review of
  // beeline-7r0g).
  //
  // A row with its id under the new sample's OWN reference is something
  // else, and ordinary: a full pass that was already waiting its turn read
  // the store after the sample was written and entered it first. The ids
  // stand, and this pass finds nothing left to say (CodeRabbit on that
  // branch: disbelieving there blanked every id in the file).
  let staleId = false;
  // Only for a snapshot file. The table goes back with the store, so no row of it can stand for a sample that is gone,
  // and the ids a store put back to an earlier copy draws again are handled by the restart row (restartRow).
  if (backend.kind === "file") {
    if (believed && snapshot !== null && opts.where != null && opts.created === true) {
      const made = narrowedTo;
      if (snapshot.some((row) => row.id !== "" && made.has(row.id) && made.get(row.id) !== stateKey(row))) {
        believed = false;
        staleId = true;
        // The entries already filed under the new sample's id are that gone
        // sample's too.
        markers.push({ kind: "restart", lastId: beforeMade() });
      }
    }
    // A sample made in a store that has gone back, before any full pass has
    // said so: its id may be one the log already has entries under.
    else if (opts.where != null && opts.created === true && (await wentBack())) {
      markers.push({ kind: "restart", lastId: beforeMade() });
    }
  }
  if (snapshot !== null && !believed) for (const row of snapshot) row.id = "";

  // First pass: the store as it stands is the baseline, and nothing is an
  // event. (A narrowed first pass must not write a one-sample snapshot that
  // erases the baseline's purpose — it baselines the whole store instead.)
  // A snapshot with no rows is the same thing: a store that held nothing has
  // no history for this one to continue, and diffing a corpus against it
  // would write the whole corpus into the log as arrivals — the baseline's
  // business, which is why the baseline lives beside the log and not in it.
  if (snapshot === null || file!.empty) {
    // A narrowed first pass reads the whole store for it, the colliding samples
    // included: the file says it holds a row for each, and a narrowed read
    // has only the one sample's.
    const everything = opts.where == null ? found : await readSampleStates(read);
    const all = [...everything.states.values(), ...everything.collidingStates.values()];
    // A baseline over a snapshot file's log that already has entries does not know what the store was when they were
    // filed. If it was put back to an earlier copy and its snapshot deleted, the ids above its last one will be drawn
    // again (Fable's review of this plan). Where the snapshot is the table, the restart row below says it.
    if (backend.kind === "file" && (await readSampleLog(paths.log)).changes.length > 0) {
      markers.push({ kind: "restart", lastId: beforeMade() });
    }
    const everyone = new Map<string, SampleState[]>();
    for (const c of everything.collidingStates.values()) everyone.set(stateKey(c), [...(everyone.get(stateKey(c)) ?? []), c]);
    markers.push(
      ...sharedMarkers(await knownSharedReferences(read, paths, backend), store.identity, [...everyone.values()].filter((l) => l.length > 1).map((l) => l[0]!)),
    );
    await settle([], () => backend.baseline(all, { ...store, collidingById: true }));
    return { appended: 0, baselined: true, unreferenceable, colliding, seeded: 0, contested: 0, refused: null };
  }

  const { matched, contested, contestedRows } = matchSamples(snapshot, states, {
    directOnly: opts.where != null,
    suppressedObservations,
    liveCollectors,
    liveIds,
  });
  // A colliding sample is matched by its id and by nothing else. Where the
  // ids are not believed there is no row to find: snapshot ids are blanked.
  const byId = new Map<string, SampleState>();
  for (const row of snapshot) if (row.id !== "") byId.set(row.id, row);
  for (const state of collidingStates.values()) {
    const own = byId.get(state.id);
    if (own !== undefined) matched.set(collidingKey(state), own);
  }
  // Every sample the pass records, the colliding ones beside the others.
  const recordable = new Map<string, SampleState>(states);
  for (const state of collidingStates.values()) recordable.set(collidingKey(state), state);
  // A sample the caller says it just made (SampleRecordOptions.created). It
  // is nobody's row but one that carries its id, and no row does by now:
  // where one did under another reference, the ids were not believed. Over
  // a snapshot whose ids are not believed, a row under its reference is a
  // sample that is gone, or one that has moved off it; compared with that
  // row, the new sample would be entered as its author's edits to it
  // (Fable's review of this branch).
  const arrivals = new Set<string>();
  if (opts.where != null && opts.created === true) {
    for (const [key, state] of recordable) {
      const row = matched.get(key);
      if (row !== undefined && row.id !== "" && row.id === state.id) continue;
      matched.delete(key);
      arrivals.add(key);
    }
  }

  // A snapshot this store does not answer to is another store's statement,
  // and a full pass refuses it whole: no entries, no restatement. On
  // 2026-09-21 the screenshot fixture app — a scratch store with thirty
  // samples, pointed at the shared data/ paths — booted, restated the
  // snapshot with its own samples, and the real store's 68,000 rows fell
  // silent, which the vanishing rule records as nothing. The next real pass
  // then found no row for any sample it held and appended 1,085,665
  // arrivals, plus 33 fabricated inheritances where number-and-date matched
  // a real sample to a fixture row whose collector was no longer live
  // (beeline-hrw). Between two passes over one store a few samples vanish;
  // more of the snapshot vanishing than surviving is a different store —
  // and refusing rather than re-baselining is what keeps the FIXTURE's
  // pass from destroying the real snapshot, so the mistake costs nothing
  // in either direction. A store that has genuinely replaced the
  // snapshot's re-baselines by deleting the file, which the message says.
  // A narrowed pass cannot judge this: it holds one sample. And the table is the store's own, never another
  // store's snapshot, so only a snapshot file is judged.
  if (opts.where == null && backend.kind === "file") {
    const claimed = new Set<SampleState>(matched.values());
    for (const row of contestedRows) claimed.add(row);
    for (const row of snapshot) {
      if (
        suppressedKeys.has(stateKey(row)) ||
        (row.id !== "" && liveIds.has(row.id)) ||
        // Every colliding sample's link, not only the carried ones: on a snapshot with no ids a row may be
        // reached only through the link of a sample the matching cannot grant it to, and it names a sample this
        // store holds all the same. Only the restatement below is limited to the carried links.
        (row.fields.observation !== "" && suppressedObservations.has(row.fields.observation))
      ) {
        claimed.add(row);
      }
    }
    const unclaimed = snapshot.length - claimed.size;
    if (unclaimed > claimed.size) {
      return {
        appended: 0,
        baselined: false,
        unreferenceable,
        colliding,
        seeded: 0,
        contested: contested.size,
        refused:
          `${paths.state} is another store's snapshot: ${unclaimed} of its ${snapshot.length} rows name samples ` +
          `this store does not hold, against ${claimed.size} it does. Nothing was recorded and the snapshot ` +
          `was left as it was. ` +
          `This file is being imported into the store: replace it with the right one. Moving it aside makes the next pass take ` +
          `the store as its baseline, which loses what was not yet recorded, so on production that is not done.`,
      };
    }
    if (await wentBack()) markers.push({ kind: "restart", lastId: store.highestId });
  }
  // A full pass over a snapshot written before colliding samples had rows:
  // the ones with no row take the store as it stands, and nothing is said,
  // since an arrival would say that samples created years ago had just been
  // made (the failure of beeline-hrw, in miniature). So too where the ids are
  // not believed, which leaves no row to find for any sample. Decided only
  // here, after the refusal: a refused pass seeds nothing. Not on a narrowed
  // pass, which defers a sample it cannot match.
  const seeding =
    opts.where == null && (!file!.origin.collidingById || !believed || snapshot.every((row) => row.id === ""));
  let seeded = 0;
  const rows: SampleChange[] = [];
  for (const [key, state] of recordable) {
    if (contested.has(key)) continue;
    const before = matched.get(key);
    if (seeding && before === undefined && key.startsWith("#")) {
      seeded++;
      continue;
    }
    // A narrowed pass that cannot match its sample defers whole: recording
    // it as an arrival would enter a sample the next full pass will
    // recognise through the weak tiers as arriving a second time. The full
    // pass records it then, attributed to itself; only the author's name is
    // lost to the log, and the corrections overlay holds that durably.
    // The one exception is a sample the caller has just made.
    if (opts.where != null && before === undefined && !arrivals.has(key)) continue;
    // Every entry says which sample it is about (`store`, `sample_id`), and
    // that is how it is read. The reference beside them is the one the
    // sample had before this pass. It joins a sample's first entry here to
    // what was filed by reference before entries carried ids (sampleHistory),
    // and keeps the file legible.
    const ref = before ?? state;
    for (const field of SAMPLE_FIELDS) {
      // The kind is the method's, which is logged, and a change of kind is no act of anyone's (beeline-ni5m.15,
      // stage three): the snapshot still holds it, so it is restated and nothing re-baselines, and the old Kind lines
      // stay in the log. Nothing is logged for it.
      if (field === "kind") continue;
      const was = before?.fields[field] ?? ABSENT;
      if (was === state.fields[field]) continue;
      rows.push({
        at,
        collector: ref.collector,
        sample_number: ref.sample_number,
        date_start: ref.date_start,
        field,
        old_value: was,
        new_value: state.fields[field],
        author: opts.author ?? "",
        source: opts.source,
        reason: opts.reason ?? "",
        store: store.identity,
        sample_id: state.id,
      });
    }
  }

  markers.push(...sharedMarkers(await knownSharedReferences(read, paths, backend), store.identity, sharedNow()));

  // Restate the snapshot. The rule is: **a pass may only restate what it
  // recorded.** A full pass writes the state of every sample it recorded, the
  // colliding ones included (each by its id), and carries forward, unchanged,
  // the rows of everything it could not speak for — the observation links of
  // samples with no collector reference, the rows contested claimants were
  // reaching for, and the row of any sample still in the store. A row with no
  // id under a colliding triple is not carried: the colliding samples have
  // rows of their own, and carrying it duplicated the rows each time a pass
  // did not believe the ids. Restating a contested sample's current state would bury
  // the contest: the next pass direct-matches the fresh row, finds no
  // difference, and the transition is never recorded by any pass. A truly
  // vanished sample is in none of those sets and loses its row. A carried
  // row may sit under the reference a recorded sample now stands on, and
  // both are kept. A narrowed pass patches: a matched row is replaced by its
  // sample's state, new samples arrive, and everything outside the narrowing
  // keeps its row.
  if (opts.where == null) {
    const next: SampleState[] = [];
    const recorded = new Set<SampleState>();
    for (const [key, state] of recordable) {
      if (contested.has(key)) continue;
      next.push(state);
      const before = matched.get(key);
      if (before !== undefined) recorded.add(before);
    }
    for (const row of snapshot) {
      if (recorded.has(row)) continue;
      if (
        (row.id !== "" && liveIds.has(row.id)) ||
        contestedRows.has(row) ||
        (row.fields.observation !== "" && carriedObservations.has(row.fields.observation))
      ) {
        next.push(row);
      }
    }
    // Nothing to say that the file does not already say: leave it alone.
    // The restatement is byte-deterministic, so rewriting 11 MB to say the
    // same thing again is pure cost — and it is the steady case (adversarial
    // review of PR #32). A file whose first line is not this store's is
    // rewritten even so: it has no ids, or another store's. The table writes
    // only the rows that differ, and nothing where none does.
    const body = backend.kind === "file" ? snapshotBody(next) : "";
    // And one that does not say it holds the colliding rows, which this pass
    // has now written.
    const rewrite = (store.identity !== "" && !believed) || body !== file!.body || !file!.origin.collidingById;
    await settle(rows, () => backend.restateFull(next, { ...store, collidingById: true }, file!, rewrite));
  } else {
    let next = snapshot;
    // A file found to give a new sample's id to another is written without
    // its ids even where this pass records nothing, or a later pass would
    // believe them and follow that id to the other sample's row.
    let touched = staleId;
    // The samples' own rows, with the store's ids, for the table: it patches those and nothing else.
    const patched: SampleState[] = [];
    for (const [key, state] of recordable) {
      if (contested.has(key)) continue;
      const before = matched.get(key);
      // The same deferral as the entries above: an unmatched sample is the
      // next full pass's to place, and patching it in here would pre-empt
      // that.
      if (before === undefined && !arrivals.has(key)) continue;
      // A colliding sample's row on a file whose ids are not believed would be a second row with no id under a
      // reference another sample's row is under, which makes the full pass's indexes ambiguous. The entry is
      // filed; the full pass, which does not believe the ids either, gives the sample its row (beeline-vdd3).
      // The table's rows are the store's own, each with its id, so there is nothing to confuse.
      if (key.startsWith("#") && !believed && backend.kind === "file") continue;
      // Where the file's ids are not this store's, a one-sample pass adds
      // none of its own under the other store's name.
      // Nor does it leave a second row with no id under its sample's
      // reference: the full pass could then tell neither from the other,
      // and would enter the sample again. A row there with an observation
      // of its own stays: it is another sample's, which the full pass can
      // still follow by that observation if the sample has moved, and whose
      // history it would otherwise begin again (CodeRabbit on this branch).
      const anothers = (row: SampleState) =>
        row.fields.observation !== "" && row.fields.observation !== state.fields.observation;
      // A colliding sample stands on a reference another sample stands on, so it
      // never takes a row there that is not its own.
      const replaced = (row: SampleState) =>
        row === before || (!believed && !key.startsWith("#") && stateKey(row) === key && !anothers(row));
      next = [...next.filter((row) => !replaced(row)), believed ? state : { ...state, id: "" }];
      patched.push(state);
      touched = true;
    }
    // The line saying which store wrote the file is the full pass's to
    // change. A one-sample pass only raises the highest id, for a sample it
    // has just entered.
    const origin = file!.origin;
    await settle(rows, async () =>
      touched
        ? backend.patch(
            next,
            patched,
            // A file written without its ids no longer says its colliding samples have rows by id: the next full pass
            // seeds them rather than recording each as an arrival.
            believed ? { ...origin, highestId: Math.max(origin.highestId, store.highestId) } : { ...origin, collidingById: false },
            file!,
          )
        : [],
    );
  }
  return { appended: rows.length, baselined: false, unreferenceable, colliding, seeded, contested: contested.size, refused: null };
}

// ── Moving the snapshot file into the table ──────────────────────────────

export interface SnapshotImport {
  /** A file was found and its rows are now in the table. */
  imported: boolean;
  /** Rows written to the table (changed, new, or never stated). */
  rows: number;
  /** Entries the pass over the file found, and wrote to `sample_change` in the import's transaction. */
  appended: number;
  seeded: number;
  /** Rows of the file that had no id once the pass was done with them, which a table cannot hold. */
  dropped: number;
  /** The pass over the file that the import ran, when it imported: what a full pass over the table would find straight after is nothing. */
  pass: SampleRecordResult | null;
  /** The table already held rows, so the file was set aside as `<file>.ignored-<date>` and nothing was imported. */
  tableWasFilled: boolean;
  refused: string | null;
}

const NOT_IMPORTED: SnapshotImport = { imported: false, pass: null, rows: 0, appended: 0, seeded: 0, dropped: 0, tableWasFilled: false, refused: null };

/**
 * Per snapshot file: what the process decided about it, and the file's size and modification time when it did. An
 * import that went through is not repeated by a later pass. One that was refused is not tried again either, since the
 * pass over the file that decides it is not cheap: it is tried again only when the file has changed.
 */
const importSettled = new Map<string, { refused: string | null; signature: string }>();

async function fileSignature(path: string): Promise<string> {
  try {
    const s = await stat(path);
    return `${s.size}:${s.mtimeMs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "none";
    // A file that cannot be examined (permissions) has no size to compare. The import itself meets the same error and
    // refuses with it, so the cause is reported once and the file is tried again when it can be examined.
    return `unreadable:${(err as NodeJS.ErrnoException).code ?? "unknown"}`;
  }
}

/** The import, with a failure turned into a refusal that says what happened. Nothing was written: the transaction rolled back. */
async function tryImport(read: StateReader, paths: SampleLogPaths, source: SampleChangeSource, at?: string): Promise<SnapshotImport> {
  const signature = await fileSignature(paths.state);
  let result: SnapshotImport;
  try {
    result = await importFile(read, paths, source, at);
  } catch (err) {
    result = {
      ...NOT_IMPORTED,
      refused:
        `${paths.state} could not be imported into the store (${(err as Error).message}). Nothing was written, so nothing more is ` +
        `recorded until the file is replaced or the app is restarted.`,
    };
  }
  importSettled.set(paths.state, { refused: result.refused, signature });
  return result;
}

async function settleImport(read: StateReader, paths: SampleLogPaths, source: SampleChangeSource): Promise<{ refused: string | null }> {
  const held = importSettled.get(paths.state);
  if (held !== undefined) {
    if (held.refused === null) return { refused: null };
    if (held.signature === (await fileSignature(paths.state))) return { refused: held.refused };
  }
  return { refused: (await tryImport(read, paths, source)).refused };
}

/** Set a file whose contents are already in the store aside under a free name; a failure at either step is a warning. */
async function setAsideOrWarn(path: string, suffix: string): Promise<void> {
  try {
    await rename(path, await asideName(path, suffix));
  } catch (err) {
    console.warn(`${path} could not be set aside as .${suffix} (${(err as Error).message}); its contents are in the store already`);
  }
}

/** Whether the frozen log holds any entry: the history a snapshot has to be reconciled with. */
async function frozenLogHasEntries(paths: SampleLogPaths): Promise<boolean> {
  return (await readSampleLog(paths.log)).changes.length > 0;
}

/** Rename a file whose contents are already in the store. A failure is reported and does not undo or refuse anything. */
async function renameOrWarn(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    console.warn(`${from} could not be renamed to ${to} (${(err as Error).message}); its contents are in the store already`);
  }
}

/** A name beside `path` for a file being set aside, that no earlier file already has: a counter is added where it does. */
async function asideName(path: string, suffix: string): Promise<string> {
  const base = `${path}.${suffix}`;
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? base : `${base}-${n}`;
    try {
      await stat(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return candidate;
      throw err;
    }
  }
}

/**
 * Take the snapshot file into the table, if there is one at the live path
 * (ADR 0009, beeline-j5bd). It runs today's full pass against the file, exactly
 * as before: its belief rules, its first line, its refusal of another store's
 * snapshot. Whatever entries that pass finds go to `sample_change`, in the same
 * transaction as the rows it ends with; only then is the file renamed to
 * `<file>.imported`. The old log file is not written: it is frozen.
 *
 * A crash between the commit and the rename leaves the file beside a filled table
 * at the next boot, which sets it aside like any such file.
 *
 * A file at the live path beside a table that already has rows is one an older
 * release wrote after an import, or one an operator put back. It does not win:
 * it is renamed to `<file>.ignored-<date>` and nothing is imported from it.
 *
 * A row of the file that the pass left with no id (a sample it suppressed as
 * colliding, or whose collector cannot be referenced) is given the id of the one
 * live sample that has its observation, counting every sample that has it; where
 * there is no such sample, or two have it, the import is refused, since a table
 * cannot hold the row and dropping it would lose that sample's history.
 */
async function importFile(read: StateReader, paths: SampleLogPaths, source: SampleChangeSource, at?: string): Promise<SnapshotImport> {
  try {
    await stat(paths.state);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      // No file, an empty table and a frozen log that has entries: the snapshot was lost (a new volume, a file moved
      // away). A fresh baseline would take the store as it stands and record nothing for what changed since.
      if ((await read("SELECT 1 AS present FROM sample_state LIMIT 1")).length === 0 && (await frozenLogHasEntries(paths))) {
        return { ...NOT_IMPORTED, refused: `${paths.state} is missing, sample_state is empty and ${paths.log} holds entries: put the snapshot file back (the archive's, or ${paths.state}.imported), or the changes made since would be recorded as nothing` };
      }
      return NOT_IMPORTED;
    }
    throw err;
  }
  const tableWasFilled = (await read("SELECT 1 AS present FROM sample_state LIMIT 1")).length > 0;
  if (tableWasFilled) {
    console.warn(
      `${paths.state} is a snapshot file beside a sample_state table that already has rows: an older release wrote it, ` +
        `or someone put it back. It is ignored and set aside`,
    );
    await setAsideOrWarn(paths.state, `ignored-${new Date().toISOString().slice(0, 10)}`);
    return { ...NOT_IMPORTED, tableWasFilled };
  }
  let held: PassSnapshot | null = null;
  let captured: SampleState[] | null = null;
  const files = fileBackend(paths.state);
  const backend: SnapshotBackend = {
    ...files,
    async read(ids, current) {
      held = await files.read(ids, current);
      return held;
    },
    async baseline(all) {
      captured = [...all];
      return [];
    },
    async restateFull(next, _origin, _file, rewrite) {
      if (rewrite) captured = [...next];
      return [];
    },
    async patch() {
      return [];
    },
  };
  const out: PassOutput = { markers: [], rows: [] };
  const pass = await recordPass(read, paths, { source, at }, backend, out);
  if (pass.refused !== null) return { ...NOT_IMPORTED, tableWasFilled, refused: pass.refused };
  if (held === null) {
    // The file's header is not one this code wrote (readSnapshotFile said so). Where the frozen log has entries, a
    // fresh baseline would record nothing for what changed since: refuse, and leave the file where it is. A store with
    // no history (a development one) takes the baseline, with the file moved out of the way.
    if (await frozenLogHasEntries(paths)) {
      return { ...NOT_IMPORTED, tableWasFilled, refused: `${paths.state} has a header this code cannot read, sample_state is empty and ${paths.log} holds entries: nothing was imported` };
    }
    await rename(paths.state, await asideName(paths.state, "unreadable"));
    return { ...NOT_IMPORTED, tableWasFilled };
  }
  if ((held as PassSnapshot).malformed > 0) {
    // A skipped row's sample would be entered as newly arriving, and what the file said of it lost.
    return { ...NOT_IMPORTED, tableWasFilled, refused: `${paths.state} has ${(held as PassSnapshot).malformed} row(s) that could not be read: nothing was imported` };
  }
  const final = captured ?? (held as PassSnapshot).rows;
  const byId = new Map<string, SampleState>();
  const idless: SampleState[] = [];
  for (const s of final) {
    if (s.id === "") idless.push(s);
    else if (!byId.has(s.id)) byId.set(s.id, s);
  }
  let unplaced = 0;
  if (idless.length > 0) {
    // Every sample of the store and the observation it links, whether or not the pass could record it, and every
    // holder of an observation counted, so that a shared observation is not given to the wrong sample.
    const byObservation = new Map<string, string[]>();
    for (const r of await read("SELECT CAST(entity_id AS VARCHAR) AS sample_id, CAST(inat_observation_id AS VARCHAR) AS observation FROM sample WHERE inat_observation_id IS NOT NULL")) {
      const o = String(r.observation);
      byObservation.set(o, [...(byObservation.get(o) ?? []), String(r.sample_id)]);
    }
    for (const row of idless) {
      const ids = byObservation.get(row.fields.observation) ?? [];
      if (row.fields.observation !== "" && ids.length === 1 && !byId.has(ids[0]!)) byId.set(ids[0]!, { ...row, id: ids[0]! });
      else unplaced++;
    }
  }
  if (unplaced > 0) {
    return {
      ...NOT_IMPORTED,
      tableWasFilled,
      refused:
        `${unplaced} row(s) of ${paths.state} stand for samples the pass could not give an id (a sample suppressed because it ` +
        `shares its reference with another, or whose collector cannot be referenced) and no one live sample has their observation, ` +
        `or more than one does, so a table cannot hold them and nothing was imported. Nothing was written. ` +
        `Move the file aside and the next pass takes the store as its baseline.`,
    };
  }
  // The entries the pass found and the rows it ends with, in one transaction. The rows go in through a staging table
  // that an appender fills, where the reader has one: 71,000 rows as SQL text took 20 s to parse at full speed
  // and about six minutes at 12% of a core (measured on the backup of 2026-12-07).
  const imported = [...byId.values()];
  const staging = "sample_state_import";
  const staged = read.append !== undefined;
  if (staged) {
    await read(`DROP TABLE IF EXISTS ${staging}`);
    await read(`CREATE TABLE ${staging} AS SELECT ${TABLE_COLUMNS.join(", ")} FROM sample_state LIMIT 0`);
  }
  try {
    if (staged) await read.append!(staging, imported.map((s) => [Number(s.id), ...STATE_COLUMNS.map((c) => s.fields[c as SampleField] ?? "")]));
    await commitPass(
      read,
      paths,
      { at: at ?? new Date().toISOString(), source },
      (await readStoreOrigin(read)).identity,
      out.markers,
      out.rows,
      staged
        ? [`INSERT INTO sample_state (${TABLE_COLUMNS.join(", ")}) SELECT ${TABLE_COLUMNS.join(", ")} FROM ${staging}`, `DROP TABLE ${staging}`]
        : chunks(imported, WRITE_CHUNK).map(stateInsertStatement),
    );
  } finally {
    if (staged) await read(`DROP TABLE IF EXISTS ${staging}`).catch(() => {});
  }
  // The rows are in the store. A rename that fails now is a warning, not a refusal: the import is done, and the file
  // beside a filled table is set aside at the next boot.
  await setAsideOrWarn(paths.state, "imported");
  return { imported: true, pass, rows: byId.size, appended: out.rows.length, seeded: pass.seeded, dropped: 0, tableWasFilled, refused: null };
}

export interface BootSampleHistory {
  imported: SnapshotImport;
  pass: SampleRecordResult;
}

/**
 * Why the app must not start after `bootSampleHistory`, or null when it may. A snapshot file that was refused or could
 * not be imported leaves the store with no recorded history behind it, and an app that went on would record the next
 * edits against nothing. The reason is what the app prints and reports before it exits (ADR 0009).
 */
export const bootStopReason = (boot: BootSampleHistory): string | null => boot.imported.refused ?? boot.pass.refused;

/**
 * What the app does at boot for a store whose snapshot is the table: bring the journal up to the store (which finds a
 * store that was put back), import the snapshot file if there is one, then make the full pass (skipped after an
 * import that has just made it, unless the store needs a restart row).
 */
export function bootSampleHistory(read: StateReader, paths: SampleLogPaths, opts: SampleRecordOptions): Promise<BootSampleHistory> {
  return queuedPass(paths, async () => {
    if (paths.journal !== undefined) journals.delete(paths.journal);
    await journalBeforePass(read, paths);
    const imported = await tryImport(read, paths, opts.source, opts.at);
    if (imported.refused !== null) return { imported, pass: refusedResult(imported.refused) };
    // The import's own pass has just compared the store with the file and written the result, so a pass over the table
    // would find nothing: it is skipped, since it costs as much again as the import. The one thing that pass would
    // add is a restart row, for a store put back to before the file's last ids, and that is asked for here.
    if (imported.imported && imported.pass !== null) {
      const origin = await readStoreOrigin(read);
      if ((await restartRow(read, paths, origin, origin.highestId)) === null) return { imported, pass: { ...imported.pass, appended: 0, seeded: 0 } };
    }
    return { imported, pass: await recordPass(read, paths, opts, tableBackend(read)) };
  });
}

// ── Reading one sample's history ─────────────────────────────────────────

/**
 * Fold the entries filed before entries carried ids, in file order,
 * following moved references — the person log's lastKnown. The writer of
 * that time filed each mover under the reference as moved by the movers
 * before it, so one lookup per entry serves three moving fields. Never onto
 * a triple already known: two samples whose keys swap must not merge
 * (ADR 0007). Nothing new is filed this way, so what this reads is fixed.
 */
export function foldSampleChanges(changes: readonly SampleChange[]): Map<string, SampleChange[]> {
  const byKey = new Map<string, SampleChange[]>();
  for (const c of changes) {
    const key = keyOf(c.collector, c.sample_number, c.date_start);
    const entries = byKey.get(key) ?? [];
    entries.push(c);
    byKey.set(key, entries);
    if (!MOVERS.includes(c.field) || c.new_value === "" || c.old_value === c.new_value) continue;
    const moved = {
      collector: c.collector,
      sample_number: c.sample_number,
      date_start: c.date_start,
      [c.field]: c.new_value,
    };
    const movedKey = keyOf(moved.collector, moved.sample_number, moved.date_start);
    if (byKey.has(movedKey)) continue;
    byKey.delete(key);
    byKey.set(movedKey, entries);
  }
  return byKey;
}

/**
 * A sample's entries from where it last arrived. A pass enters a sample it
 * has no row for as arriving: every field from nothing, the collector among
 * them, which no other entry does. The entries before that pass under the
 * same id are not known to be this sample's: either the writer could not
 * recognise it and entered it again, which leaves a gap, or the id was
 * handed out twice and they are about a sample that is gone.
 */
function sinceArrival(entries: readonly SampleChange[]): { entries: readonly SampleChange[]; arrived: boolean } {
  let arrival = -1;
  entries.forEach((e, i) => {
    if (e.field === "collector" && e.old_value === "") arrival = i;
  });
  if (arrival === -1) return { entries, arrived: false };
  // The collector is not the first field a pass files for a sample, so the
  // arrival begins with the first entry of that pass, which shares its instant.
  while (arrival > 0 && entries[arrival - 1]!.at === entries[arrival]!.at) arrival--;
  return { entries: entries.slice(arrival), arrived: true };
}

/**
 * The old part of the history: the frozen file, indexed once. It never changes after the release that froze it, so
 * the index is built once per parse of the file and every read after is a lookup.
 */
interface HistoryIndex {
  /** The entries with no id, folded by reference. */
  older: Map<string, SampleChange[]>;
  /** store → sample id → that sample's entries, in file order, after the file's own restart lines. */
  byId: Map<string, Map<string, SampleChange[]>>;
  /**
   * store → reference → the ids of the samples whose first entry names it, among samples not entered as arriving.
   * Such a sample's snapshot row was under that reference when its first entry was filed, so what was filed by
   * reference before then is its own, unless a second sample says the same. Counting is done by the caller
   * (`joiningCount`), because entries in the table can add to a sample's, or hide them.
   */
  joining: Map<string, Map<string, string[]>>;
  /** The references some pass saw shared (SharedReference), as store and reference. */
  sharedRefs: Set<string>;
  /** store → the sample ids the file files entries under, ascending: what a restart row has to be compared with. */
  filed: Map<string, number[]>;
}

// One index per parse of the old file (readSampleLog hands out the same object while the file is the same).
const indexes = new WeakMap<SampleLog, HistoryIndex>();

function historyIndex(log: SampleLog): HistoryIndex {
  const hit = indexes.get(log);
  if (hit !== undefined) return hit;
  const byId = new Map<string, Map<string, SampleChange[]>>();
  const withoutIds: SampleChange[] = [];
  // From a restart on, the ids above its last one are other samples.
  const restart = ({ store, lastId }: IdsRestart) => {
    const ids = byId.get(store);
    if (ids === undefined) return;
    for (const id of [...ids.keys()]) if (Number(id) > lastId) ids.delete(id);
  };
  let next = 0;
  log.changes.forEach((c, i) => {
    while (next < log.restarts.length && log.restarts[next]!.before <= i) restart(log.restarts[next++]!);
    if (c.sample_id === "") {
      withoutIds.push(c);
      return;
    }
    let ids = byId.get(c.store);
    if (ids === undefined) byId.set(c.store, (ids = new Map()));
    const entries = ids.get(c.sample_id);
    if (entries === undefined) ids.set(c.sample_id, [c]);
    else entries.push(c);
  });
  while (next < log.restarts.length) restart(log.restarts[next++]!);
  const sharedRefs = new Set((log.shared ?? []).map((r) => sharedKey(r.store, r)));
  const joining = new Map<string, Map<string, string[]>>();
  const filed = new Map<string, number[]>();
  for (const [store, ids] of byId) {
    const refs = new Map<string, string[]>();
    for (const [id, entries] of ids) {
      if (sinceArrival(entries).arrived) continue;
      const key = stateKey(entries[0]!);
      // An entry under a reference that was shared is no claim on what was filed under it.
      if (sharedRefs.has(`${store}${SEP}${key}`)) continue;
      const list = refs.get(key);
      if (list === undefined) refs.set(key, [id]);
      else list.push(id);
    }
    joining.set(store, refs);
    filed.set(store, [...ids.keys()].map(Number).filter((n) => Number.isInteger(n)).sort((a, b) => a - b));
  }
  const index = { older: foldSampleChanges(withoutIds), byId, joining, sharedRefs, filed };
  indexes.set(log, index);
  return index;
}

/** The sample ids the old file files entries under in `store`, ascending, after its restart lines. */
const filedIds = (log: SampleLog, store: string): number[] => historyIndex(log).filed.get(store) ?? [];

/**
 * The new part of the history: what `sample_change` holds. In a bulk read it holds every entry; in the History
 * panel's read, only the ones the one sample's history needs (readNewPartFor).
 */
export interface NewPart {
  /** sample id → its entries, in the order the passes wrote them. */
  byId: Map<string, SampleChange[]>;
  /** reference key → the ids of the samples with an entry naming it. */
  byKey: Map<string, Set<string>>;
  /** The `ids_restart` rows: from each, ids above `lastId` are other samples, in what was written before it. */
  restarts: { lastId: number; change_id: number; seq: number }[];
  /** The `shared_reference` rows, as `sharedKey`s. */
  shared: Set<string>;
}

const emptyNewPart = (): NewPart => ({ byId: new Map(), byKey: new Map(), restarts: [], shared: new Set() });

/** Whether `part` holds no entry and no marker. */
export const newPartIsEmpty = (part: NewPart): boolean => part.byId.size === 0 && part.restarts.length === 0 && part.shared.size === 0;

/** Where a row stands in the order written: its change id and then its sequence number, compared as a pair. */
type Place = readonly [number, number];
const placeOf = (e: { change_id?: number; seq?: number }): Place => [e.change_id ?? 0, e.seq ?? 0];
const placeAfter = (a: Place, b: Place): boolean => (a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1]);

function addToNewPart(part: NewPart, store: string, r: Record<string, unknown>): void {
  const field = String(r.field);
  const change_id = Number(r.change_id);
  const seq = Number(r.seq);
  if (field === IDS_RESTART) {
    if (/^\d+$/.test(String(r.new_value))) part.restarts.push({ lastId: Number(r.new_value), change_id, seq });
    return;
  }
  if (field === SHARED_REFERENCE) {
    part.shared.add(sharedKey(store, { collector: String(r.collector), sample_number: String(r.sample_number), date_start: String(r.date_start) }));
    return;
  }
  if (!(SAMPLE_FIELDS as readonly string[]).includes(field) || r.sample_id == null) return;
  const entry: SampleChange = {
    at: String(r.at),
    collector: String(r.collector),
    sample_number: String(r.sample_number),
    date_start: String(r.date_start),
    field: field as SampleField,
    old_value: String(r.old_value),
    new_value: String(r.new_value),
    author: String(r.author ?? ""),
    source: String(r.source) as SampleChangeSource,
    reason: String(r.reason ?? ""),
    store,
    sample_id: String(r.sample_id),
    change_id,
    seq,
    author_person_id: r.author_person_id == null ? null : Number(r.author_person_id),
    job_run_id: r.job_run_id == null ? null : Number(r.job_run_id),
  };
  const list = part.byId.get(entry.sample_id);
  if (list === undefined) part.byId.set(entry.sample_id, [entry]);
  else list.push(entry);
  const key = stateKey(entry);
  const ids = part.byKey.get(key);
  if (ids === undefined) part.byKey.set(key, new Set([entry.sample_id]));
  else ids.add(entry.sample_id);
}

/** Every entry of the table, for a caller that goes through every sample (the occurrences file, the comparison). */
export async function readNewPart(read: StateReader): Promise<NewPart> {
  const store = String((await read(STORE_IDENTITY_SQL))[0]?.identity ?? "");
  const part = emptyNewPart();
  for (const r of await read(`SELECT ${ENTRY_COLUMNS} FROM sample_change ORDER BY change_id, seq`)) addToNewPart(part, store, r);
  return part;
}

/**
 * What one sample's history needs of the table, read by SQL: the table's marker rows, the sample's entries, and,
 * for the reference its older part joins at, the entries of the samples that might also join there (`joiningCount`).
 * A few small queries, however many entries the table holds.
 */
async function readNewPartFor(
  read: StateReader,
  log: SampleLog,
  sample: { store: string; id: string; collector: string | null; sample_number: string; date_start: string },
  shared: boolean,
): Promise<NewPart> {
  const index = historyIndex(log);
  const part = emptyNewPart();
  const add = (rows: Record<string, unknown>[]) => rows.forEach((r) => addToNewPart(part, sample.store, r));
  add(await read(`SELECT ${ENTRY_COLUMNS} FROM sample_change WHERE sample_id IS NULL ORDER BY change_id, seq`));
  add(await read(`SELECT ${ENTRY_COLUMNS} FROM sample_change WHERE sample_id = ${Math.trunc(Number(sample.id))} ORDER BY change_id, seq`));
  if (shared) return part;
  const { entries: own, arrived } = sinceArrival(entriesOf(index, part, sample.store, sample.id));
  if (arrived) return part;
  const first = own[0];
  const reference =
    first !== undefined
      ? { collector: first.collector, sample_number: first.sample_number, date_start: first.date_start }
      : sample.collector !== null
        ? { collector: sample.collector, sample_number: sample.sample_number, date_start: sample.date_start }
        : null;
  if (reference === null) return part;
  const key = stateKey(reference);
  // The samples that may join at this reference: the old file's, and those the table has an entry under it for.
  const wanted = new Set(index.joining.get(sample.store)?.get(key) ?? []);
  const named = await read(
    `SELECT DISTINCT CAST(sample_id AS BIGINT) AS sample_id FROM sample_change
     WHERE sample_id IS NOT NULL AND collector = ${sqlText(reference.collector)} AND sample_number = ${sqlText(reference.sample_number)} AND date_start = ${sqlText(reference.date_start)}`,
  );
  for (const r of named) wanted.add(String(r.sample_id));
  wanted.delete(sample.id);
  const ids = numericIds(wanted);
  if (ids.length > 0) add(await read(`SELECT ${ENTRY_COLUMNS} FROM sample_change WHERE sample_id IN (${ids.join(", ")}) ORDER BY change_id, seq`));
  return part;
}

/**
 * One sample's entries across both parts, in the order they were written: the old file's, after its own restart
 * lines, and then the table's. A table restart row hides the file's entries under ids above its last one, and the
 * table's own entries written before it.
 */
function entriesOf(index: HistoryIndex, fresh: NewPart, store: string, id: string): SampleChange[] {
  const old = index.byId.get(store)?.get(id) ?? [];
  const added = fresh.byId.get(id) ?? [];
  if (fresh.restarts.length === 0) return added.length === 0 ? old : [...old, ...added];
  const number = Number(id);
  let after: Place | null = null;
  for (const r of fresh.restarts) if (number > r.lastId && (after === null || placeAfter(placeOf(r), after))) after = placeOf(r);
  if (after === null) return added.length === 0 ? old : [...old, ...added];
  const from = after;
  return added.filter((e) => placeAfter(placeOf(e), from));
}

/** How many samples join at `key` (HistoryIndex.joining), across both parts. */
function joiningCount(index: HistoryIndex, fresh: NewPart, store: string, key: string): number {
  const candidates = new Set([...(index.joining.get(store)?.get(key) ?? []), ...(fresh.byKey.get(key) ?? [])]);
  let n = 0;
  for (const id of candidates) {
    const entries = entriesOf(index, fresh, store, id);
    if (entries.length === 0 || sinceArrival(entries).arrived) continue;
    if (stateKey(entries[0]!) === key) n++;
  }
  return n;
}

/**
 * One sample's history, newest first: the entries filed with its id in this
 * store, after whatever was filed by reference before entries carried ids.
 *
 * The history has two parts: the old file (`log`, frozen) and the entries the store holds (`fresh`, the table's).
 * Nothing in the rules below is different for the second part: a sample's entries are the file's followed by the
 * table's, and `sinceArrival`, `joining` and the restart cutoffs are worked out across both.
 *
 * The older part is joined at one reference. For a sample with entries of
 * its own, that is the reference on the first of them, which is where its
 * snapshot row sat when entries began carrying ids. For a sample with none,
 * nothing about it has been recorded since, and the reference is the one the
 * store derives for it now. Two samples that join at one reference are both
 * shown nothing older, since it is one history and cannot be both theirs. A
 * sample with no entries of its own is shown nothing older where another
 * sample's first entry names its reference, which proves that sample was
 * there. And a sample is shown nothing older at all where the caller says
 * another sample stands on its reference (`shared`), whether or not it has
 * entries of its own: what was filed by reference under a reference two
 * samples stand on cannot be told to be either's, and showing both pages the
 * older history would show one sample the other's provenance on the very
 * screen staff would use to untangle them (adversarial review of PR #32).
 * Its entries filed with its id are shown whatever it stands on. Since
 * beeline-vdd3 a sample sharing its reference is recorded by its id, and the
 * log says which references were ever seen shared (SharedReference). No
 * sample is shown the older entries under such a reference, even after the
 * other sample has left or been deleted: the line says the reference was
 * shared, not whose the older entries were. A reference no pass saw shared
 * has its older entries shown as before.
 *
 * A sample entered as arriving is shown nothing from before that
 * (sinceArrival), and entries under ids another store filed are not shown
 * at all.
 */
export function sampleHistory(
  log: SampleLog,
  sample: {
    store: string;
    id: string;
    /** Null where no reference names the sample's collector. */
    collector: string | null;
    sample_number: string;
    date_start: string;
  },
  shared = false,
  fresh: NewPart = emptyNewPart(),
): SampleChange[] {
  const index = historyIndex(log);
  const { entries: own, arrived } = sinceArrival(entriesOf(index, fresh, sample.store, sample.id));
  let older: readonly SampleChange[] = [];
  // A sample on a reference another sample stands on is shown nothing from
  // before ids, whether or not it has entries of its own (beeline-vdd3).
  if (!arrived && !shared) {
    const first = own[0];
    const joining = (key: string) => joiningCount(index, fresh, sample.store, key);
    const sharedRef = (key: string) => index.sharedRefs.has(`${sample.store}${SEP}${key}`) || fresh.shared.has(`${sample.store}${SEP}${key}`);
    if (first !== undefined) {
      const key = stateKey(first);
      if (joining(key) === 1 && !sharedRef(key)) older = index.older.get(key) ?? [];
    } else if (sample.collector !== null) {
      const key = keyOf(sample.collector, sample.sample_number, sample.date_start);
      if (joining(key) === 0 && !sharedRef(key)) older = index.older.get(key) ?? [];
    }
  }
  // Stable, so entries of one instant keep the order they were filed in.
  return [...older, ...own].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/**
 * One sample's history as the History panel reads it: the old file, indexed once, and the table by a few queries.
 * `path` is the old file; `read` reads the store.
 */
export async function readSampleHistory(
  read: StateReader,
  path: string,
  sample: { store: string; id: string; collector: string | null; sample_number: string; date_start: string },
  shared = false,
): Promise<SampleChange[]> {
  const log = await readSampleLog(path);
  return sampleHistory(log, sample, shared, await readNewPartFor(read, log, sample, shared));
}

/** The whole history a caller that goes through every sample reads: the old file and every entry of the table. */
export interface SampleHistoryParts {
  log: SampleLog;
  fresh: NewPart;
}

export async function readSampleHistoryParts(read: StateReader, path: string | null): Promise<SampleHistoryParts> {
  return { log: path === null ? NO_LOG : await readSampleLog(path), fresh: await readNewPart(read) };
}

/** Whether there is any history to show. */
export const historyIsEmpty = (parts: SampleHistoryParts): boolean => parts.log.changes.length === 0 && newPartIsEmpty(parts.fresh);
