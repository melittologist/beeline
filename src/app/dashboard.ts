import { sql, type Kysely } from "kysely";
import type { Database, Geoprivacy, QcSeverity } from "../model.js";
import type { ListedFlag, QcRuleName } from "./listings.js";
import { identificationBatches, type Batches } from "./your-bees.js";
import { entrySeasons } from "./determine.js";
import { DASHBOARD_RULES, type CoCollectors, type DashboardRow, type Finding, type PhotoObservation, type SkippedDay } from "./views/qc.js";

/**
 * What the front page reads: the person's samples from the active seasons
 * that want something, the observations they numbered but left at zero, the ones they put
 * in the project with no number at all, and the days their numbers skip one. The queries
 * are here rather than in the route so the page's membership rule can be
 * tested as a function of the store, the way the listings' are.
 *
 * "Mine" is any sample the person collected, not only the ones numbered
 * under their name: a second collector is not a spectator (beeline-77j).
 * The caller passes the *effective* person — while acting for somebody,
 * theirs (beeline-oyl).
 */
export interface Dashboard {
  rows: DashboardRow[];
  /** Every flag on the person's samples, of any rule, in the Samples listing's terms, so the table need not read them again. */
  flags: ReadonlyMap<number, ListedFlag[]>;
  withOthers: CoCollectors;
  /** This person's flagged samples from settled seasons that staff have not released for printing, kept off the table and counted (beeline-2c3.24). */
  settledFlagged: number;
  /**
   * The last day of the settled seasons, ISO — what the listing's "collected
   * to" filter is set to for the link to them, since the listing has no
   * season control of its own (Peter, 2026-09-16).
   */
  settledThrough: string;
  everSynced: boolean;
  /**
   * The atlas this person belongs to (person_membership), whose mark the page
   * carries. Null for program-only membership and for nobody having asked:
   * with no atlas to act on behalf of, the program acts as itself.
   */
  atlas: { code: string; name: string } | null;
  /** The active seasons' days whose run of sample numbers skips one (sample_number_gap, beeline-virz). */
  skipped: SkippedDay[];
  /**
   * Specimens from the newest active season that has any which no volunteer
   * has named and the determiner has no draft name for: what /determinations
   * calls "to name". Null when there are none, so the page says nothing.
   */
  toName: { season: number; unnamed: number } | null;
  /** The newest days experts identified this person's bees (beeline-xegx); the rest are on /bees. */
  identifications: Batches;
  /**
   * The person's own iNaturalist photos of pinned specimens whose number matches no specimen they could mean
   * (specimen_observation_unlinked, beeline-l58q.1), of any date, newest first.
   */
  photoObservations: PhotoObservation[];
}

/** How many days of identifications the front page shows before pointing to /bees. */
export const BATCHES_ON_FRONT_PAGE = 3;

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/**
 * A sample on the page, as far as the page decides anything from it: which samples are listed, in what order, whether
 * they wait on labels, and whether the person is the one who observed it. What the table shows of the sample the
 * Samples listing reads, by id (beeline-kkzd).
 */
interface RawSampleRow {
  sample_id: number;
  inat_observation_id: bigint | null;
  observed_by_person: boolean;
  sample_number: string;
  date_start: Date;
  pending_count: unknown;
  printing_count: unknown;
  printed_count: unknown;
  settled: boolean;
}

/** An observation row on the page, before its locality and place are looked up. */
interface RawObservationRow {
  inat_observation_id: bigint | null;
  date_start: Date;
  latitude: unknown;
  longitude: unknown;
  coordinate_uncertainty_m: unknown;
  geoprivacy: Geoprivacy | null;
  taxon_geoprivacy: Geoprivacy | null;
  host_name: string | null;
  host_rank: string | null;
  host_taxon_id: unknown;
}

export async function loadDashboard(db: Kysely<Database>, personId: number, determinerId: number = personId): Promise<Dashboard> {
  // Each question is asked of the store once. The page took 2.9 s on the
  // sandbox (beeline-m8qa) because it asked the flag views three or four
  // times — sample_qc_finding is a union over every QC rule, computed whole
  // for a person's samples as for everyone's, and pending_print_sample computes it
  // again through printable_sample — and because the locality and place of
  // every observation in the store were derived to label the few that were
  // this person's. So the findings come back once, settled seasons included,
  // and the samples are joined to them in memory; and an observation's
  // locality and place are looked up only for the rows that need one.
  const mine = (col: string) =>
    sql`EXISTS (SELECT 1 FROM sample_collector mine WHERE mine.sample_id = ${sql.ref(col)} AND mine.person_id = ${personId})`;
  const [samples, findings, placeholders, unnumbered, skipped, partners, sync, season, atlas, seasons, identifications, photoObservations] = await Promise.all([
    // Every sample of theirs from an active season, a settled one staff have
    // released for printing (sample_print_release; its labels are on their
    // way, so it is asked about like an active one), or a settled one whose
    // labels a run already holds; which of them the page shows is decided
    // below, against the findings. Labels are the one other question.
    // `settled` here is a settled season's sample that was not released.
    sql<RawSampleRow>`
      SELECT s.entity_id AS sample_id, s.inat_observation_id,
             -- Whether the person is the one who made the observation: only then is its edit page theirs to open.
             EXISTS (SELECT 1 FROM observation_field o JOIN inat_account ia ON ia.inat_user_id = o.user_id
                     WHERE o.inat_id = s.inat_observation_id AND ia.person_id = ${personId}) AS observed_by_person,
             s.sample_number, s.date_start,
             -- A released settled sample waiting for the nightly to place it
             -- (sample_awaiting_place, schema/150) is not pending yet, but its
             -- labels are on their way, so the page counts them as waiting.
             -- Counted as pending_print_sample counts (sample_awaiting_place_pending), an
             -- open request for additional specimens included, so a label in a run, a reprint
             -- included, is not taken off twice.
             coalesce(p.pending_count, aw.pending_count, 0) AS pending_count,
             -- Only the labels going to the collector: a reprint going to someone
             -- else is no envelope on its way to them (sample_label_in_progress).
             coalesce(lp.collector_printing_count, 0) AS printing_count,
             coalesce(lp.collector_printed_count, 0) AS printed_count,
             st.sample_id IS NOT NULL AS settled
      FROM sample s
      LEFT JOIN pending_print_sample p ON p.sample_id = s.entity_id
      LEFT JOIN sample_awaiting_place_pending aw ON aw.sample_id = s.entity_id
      LEFT JOIN sample_label_in_progress lp ON lp.sample_id = s.entity_id
        AND lp.collector_printing_count + lp.collector_printed_count > 0
      LEFT JOIN settled_unreleased_sample st ON st.sample_id = s.entity_id
      WHERE ${mine("s.entity_id")}
        AND (st.sample_id IS NULL OR lp.sample_id IS NOT NULL)
      ORDER BY s.date_start DESC, length(s.sample_number) DESC, s.sample_number DESC, s.entity_id`.execute(db),
    // The findings the page shows, on every sample of theirs, settled or not:
    // an unreleased settled sample's are counted rather than shown
    // (beeline-2c3.24); a released one's are shown, since a flag on it blocks
    // labels its collector is waiting for. Read
    // from sample_qc_finding, not qc_finding, as the listings and
    // printability do (beeline-2c3.29): it leaves out what staff have waived.
    sql<Finding & { sample_id: number; settled: boolean }>`
      SELECT f.sample_id, f.rule_name, f.details, f.detail_taxon_name, f.detail_taxon_rank, r.severity,
             EXISTS (SELECT 1 FROM settled_unreleased_sample st WHERE st.sample_id = f.sample_id) AS settled
      FROM sample_qc_finding f
      JOIN qc_rule r ON r.name = f.rule_name
      WHERE ${mine("f.sample_id")}
      ORDER BY f.sample_id, f.rule_name`.execute(db),
    // The placeholders: numbered, dated in an active season, still at 0, and not a
    // sample — minting refuses them (observation_sample_candidate) precisely
    // because 0 is the project's own signal that the catch is not counted
    // yet. Coordinates by the rule promotion applies: the private pair when
    // trust delivers one, the public pair when nothing obscures it, and
    // otherwise none — a shifted pair is not a reading. Locality and place
    // are looked up afterwards, for these rows alone. The host is the one a
    // sample would take (observation_host): none where the taxon is a user's
    // flag such as Homo sapiens (beeline-rfkj.11), here and in the next query.
    sql<RawObservationRow & { sample_number: string }>`
      SELECT f.inat_id AS inat_observation_id,
             trim(f.sample_number_raw) AS sample_number,
             f.observed_on AS date_start,
             CASE WHEN f.private_latitude IS NOT NULL AND f.private_longitude IS NOT NULL THEN f.private_latitude
                  WHEN nullif(f.geoprivacy, 'open') IS NULL AND nullif(f.taxon_geoprivacy, 'open') IS NULL THEN f.latitude
             END AS latitude,
             CASE WHEN f.private_latitude IS NOT NULL AND f.private_longitude IS NOT NULL THEN f.private_longitude
                  WHEN nullif(f.geoprivacy, 'open') IS NULL AND nullif(f.taxon_geoprivacy, 'open') IS NULL THEN f.longitude
             END AS longitude,
             f.positional_accuracy AS coordinate_uncertainty_m,
             nullif(f.geoprivacy, 'open') AS geoprivacy,
             nullif(f.taxon_geoprivacy, 'open') AS taxon_geoprivacy,
             h.host_taxon_name AS host_name, h.host_taxon_rank AS host_rank, h.host_taxon_id
      FROM observation_field f
      JOIN observation_host h ON h.inat_id = f.inat_id
      JOIN inat_account a ON a.inat_user_id = f.user_id AND a.person_id = ${personId}
      CROSS JOIN season
      WHERE try_cast(f.specimen_count_raw AS INTEGER) = 0
        AND nullif(trim(f.sample_number_raw), '') IS NOT NULL
        AND f.observed_on >= season.active_since
        AND NOT EXISTS (SELECT 1 FROM sample s WHERE s.inat_observation_id = f.inat_id)
      ORDER BY f.observed_on DESC, length(trim(f.sample_number_raw)) DESC, trim(f.sample_number_raw) DESC`.execute(db),
    // In the project with the sample number left blank (observation_unnumbered,
    // schema/109): not a sample, and never going to be one until it is
    // numbered, so the page asks. The same coordinate rule as the placeholders.
    sql<RawObservationRow & { specimen_count: unknown; notes: string | null }>`
      SELECT f.inat_id AS inat_observation_id,
             f.observed_on AS date_start,
             CASE WHEN f.private_latitude IS NOT NULL AND f.private_longitude IS NOT NULL THEN f.private_latitude
                  WHEN nullif(f.geoprivacy, 'open') IS NULL AND nullif(f.taxon_geoprivacy, 'open') IS NULL THEN f.latitude
             END AS latitude,
             CASE WHEN f.private_latitude IS NOT NULL AND f.private_longitude IS NOT NULL THEN f.private_longitude
                  WHEN nullif(f.geoprivacy, 'open') IS NULL AND nullif(f.taxon_geoprivacy, 'open') IS NULL THEN f.longitude
             END AS longitude,
             f.positional_accuracy AS coordinate_uncertainty_m,
             nullif(f.geoprivacy, 'open') AS geoprivacy,
             nullif(f.taxon_geoprivacy, 'open') AS taxon_geoprivacy,
             h.host_taxon_name AS host_name, h.host_taxon_rank AS host_rank, h.host_taxon_id,
             try_cast(f.specimen_count_raw AS INTEGER) AS specimen_count,
             u.notes
      FROM observation_unnumbered u
      JOIN observation_field f ON f.inat_id = u.inat_id
      JOIN observation_host h ON h.inat_id = f.inat_id
      CROSS JOIN season
      WHERE u.person_id = ${personId}
        AND u.observed_on >= season.active_since
      ORDER BY f.observed_on DESC, f.inat_id DESC`.execute(db),
    // The days in an active season whose run skips a number. A season is a
    // calendar year, so the oldest active one is the year of active_since.
    sql<{ collected_on: Date; sample_number: number; login: string | null }>`
      SELECT g.collected_on, g.sample_number, a.login
      FROM sample_number_gap g
      CROSS JOIN season
      LEFT JOIN inat_account a ON a.person_id = g.person_id
      WHERE g.person_id = ${personId}
        AND g.season >= EXTRACT(YEAR FROM season.active_since)
      ORDER BY g.collected_on DESC, g.sample_number`.execute(db),
    // Who else collected those samples, so a row can say whose numbering
    // it is you are looking at.
    db
      .selectFrom("sample_collector as mine")
      .innerJoin("sample_collector as theirs", "theirs.sample_id", "mine.sample_id")
      .innerJoin("person", "person.entity_id", "theirs.person_id")
      .where("mine.person_id", "=", personId)
      .where("theirs.person_id", "!=", personId)
      .select(["mine.sample_id as sample_id", "person.display_name as display_name"])
      .orderBy("theirs.position")
      .execute(),
    db
      .selectFrom("sync_run")
      // Not the nightly fetch of specimen photos, which is no project's sync.
      .where("source", "not like", "specimen-field:%")
      .select(({ fn }) => fn.max("completed_at").as("at"))
      .executeTakeFirst(),
    // Date minus an integer is a date in both engines (ADR 0001).
    sql<{ through: string; oldest_active: unknown }>`
      SELECT CAST(active_since - 1 AS TEXT) AS through, EXTRACT(YEAR FROM active_since) AS oldest_active FROM season`.execute(db),
    db
      .selectFrom("person_membership as pm")
      .innerJoin("program as a", "a.entity_id", "pm.program_id")
      // Only a program with states assigned is a listing scope; Master
      // Melittology's members get the two-way toggle.
      .where(({ exists, selectFrom }) => exists(selectFrom("atlas_region").select("atlas_region.atlas_id").whereRef("atlas_region.atlas_id", "=", "pm.program_id")))
      .where("pm.person_id", "=", personId)
      .select(["a.code", "a.name"])
      .executeTakeFirst(),
    entrySeasons(db, personId, determinerId),
    identificationBatches(db, personId, { maxBatches: BATCHES_ON_FRONT_PAGE, countUndated: false }),
    // The observer is the person, through their iNaturalist account, as every section here is the person's: a staff
    // member sees their own and no other observer's, and the shared Catalog Number field's observers who are not
    // Beeline people never match an account.
    // Of any date: a wrong number does not stop being wrong when its season settles, and an observation with no date
    // would never show otherwise. A link made only because the specimen is in the field's atlas, though the person
    // did not collect it (matched_by = 'atlas'), is listed with the numbers that match a specimen they did not
    // collect: linked or not, the advice is to correct the number if they mistyped it.
    sql<{ inat_id: bigint; field_name: string; value: string; observed_on: Date | null; reason: PhotoObservation["reason"] }>`
      SELECT u.inat_id, u.field_name, u.value, u.observed_on, u.reason
      FROM specimen_observation_unlinked u
      WHERE u.observer_inat_id IN (SELECT inat_user_id FROM inat_account WHERE person_id = ${personId})
      UNION ALL
      SELECT o.inat_id, o.field_name, o.value, o.observed_on, 'matches without passing the tests' AS reason
      FROM specimen_observation_link l
      JOIN specimen_observation o ON o.inat_id = l.inat_id AND o.field_id = l.field_id
      WHERE l.matched_by = 'atlas'
        AND o.observer_inat_id IN (SELECT inat_user_id FROM inat_account WHERE person_id = ${personId})
      ORDER BY observed_on DESC NULLS LAST, inat_id DESC`.execute(db),
  ]);

  // Where the observations on the page are. The two are stored tables
  // (schema/065, beeline-amdt.8), read by inat_id in a few milliseconds; they
  // were views that derived every observation's place however they were
  // asked, which is why they are still read only when the page has such rows.
  const observationIds = [...placeholders.rows, ...unnumbered.rows].map((r) => BigInt(r.inat_observation_id as bigint));
  const places = new Map<string, { locality: string | null; county: string | null; state_province: string | null }>();
  if (observationIds.length > 0) {
    const found = await sql<{ inat_id: bigint; locality: string | null; county: string | null; state_province: string | null }>`
      SELECT op.inat_id, ol.locality, op.county_name AS county, op.state_province
      FROM observation_place op
      LEFT JOIN observation_locality ol ON ol.inat_id = op.inat_id
      WHERE op.inat_id IN (${sql.join(observationIds)})`.execute(db);
    for (const p of found.rows) places.set(String(p.inat_id), { locality: p.locality, county: p.county, state_province: p.state_province });
  }
  const placeOf = (id: unknown) => places.get(String(id)) ?? { locality: null, county: null, state_province: null };

  const findingsBySample = new Map<number, Finding[]>();
  const settledFlaggedIds = new Set<number>();
  // Every rule's findings are read, so that the Samples table's stages and held-back reasons need not read them
  // again (`flags`); only the page's own rules are sections.
  const flags = new Map<number, ListedFlag[]>();
  for (const f of findings.rows) {
    const id = Number(f.sample_id);
    flags.set(id, [...(flags.get(id) ?? []), { rule: f.rule_name as QcRuleName, severity: f.severity as QcSeverity, details: [] }]);
    if (!DASHBOARD_RULES.has(f.rule_name)) continue;
    // A settled sample staff have not released asks nothing: its flags are counted, not shown.
    if (f.settled) {
      settledFlaggedIds.add(id);
      continue;
    }
    const list = findingsBySample.get(id) ?? [];
    list.push({
      rule_name: f.rule_name,
      details: f.details,
      detail_taxon_name: f.detail_taxon_name,
      detail_taxon_rank: f.detail_taxon_rank,
      severity: f.severity as QcSeverity,
    });
    findingsBySample.set(id, list);
  }

  const rows: DashboardRow[] = [];
  const settledFlagged = settledFlaggedIds.size;
  for (const s of samples.rows) {
    const sampleId = Number(s.sample_id);
    const pending = Number(s.pending_count);
    const printing = Number(s.printing_count);
    const printed = Number(s.printed_count);
    const findingsHere = s.settled ? [] : (findingsBySample.get(sampleId) ?? []);
    // On the page when a rule the page shows fires on it, or when labels are
    // waiting for it, frozen into a run included: the labels are still on
    // their way until the run is mailed (schema/155). A settled sample that was
    // not released stays only while a run holds its labels; it is never
    // pending (schema/102), but a run prepared before its season settled
    // still goes out. A released one shows its flags like an active one, and
    // its labels count as waiting from the release, including while it waits
    // for the nightly to place it, before it is pending (pending_count above).
    if (findingsHere.length === 0 && pending === 0 && printing === 0 && printed === 0) continue;
    rows.push({
      sample_id: sampleId,
      inat_observation_id: s.inat_observation_id,
      observed_by_person: Boolean(s.observed_by_person),
      observation_gone: false,
      sample_number: s.sample_number,
      date_start: s.date_start,
      // The table draws the sample from the Samples listing's read of it, so none of these is read here.
      locality: null,
      county: null,
      state_province: null,
      latitude: null,
      longitude: null,
      coordinate_uncertainty_m: null,
      geoprivacy: null,
      taxon_geoprivacy: null,
      host_name: null,
      host_rank: null,
      host_taxon_id: null,
      specimen_count: null,
      pending_count: pending,
      printing_count: printing,
      printed_count: printed,
      printed_at: null,
      findings: findingsHere,
    });
  }
  for (const u of unnumbered.rows) {
    rows.push({
      sample_id: null,
      inat_observation_id: u.inat_observation_id,
      // An observation iNaturalist just returned: not gone by construction.
      observation_gone: false,
      observed_by_person: false,
      sample_number: null,
      date_start: u.date_start,
      ...placeOf(u.inat_observation_id),
      latitude: num(u.latitude),
      longitude: num(u.longitude),
      coordinate_uncertainty_m: num(u.coordinate_uncertainty_m),
      geoprivacy: u.geoprivacy,
      taxon_geoprivacy: u.taxon_geoprivacy,
      host_name: u.host_name,
      host_rank: u.host_rank,
      host_taxon_id: num(u.host_taxon_id),
      specimen_count: num(u.specimen_count),
      notes: u.notes,
      pending_count: 0,
      printing_count: 0,
      printed_count: 0,
      printed_at: null,
      findings: [],
    });
  }
  for (const p of placeholders.rows) {
    rows.push({
      sample_id: null,
      inat_observation_id: p.inat_observation_id,
      // An observation iNaturalist just returned: not gone by construction.
      observation_gone: false,
      observed_by_person: false,
      sample_number: p.sample_number,
      date_start: p.date_start,
      ...placeOf(p.inat_observation_id),
      latitude: num(p.latitude),
      longitude: num(p.longitude),
      coordinate_uncertainty_m: num(p.coordinate_uncertainty_m),
      geoprivacy: p.geoprivacy,
      taxon_geoprivacy: p.taxon_geoprivacy,
      host_name: p.host_name,
      host_rank: p.host_rank,
      host_taxon_id: num(p.host_taxon_id),
      specimen_count: 0,
      pending_count: 0,
      printing_count: 0,
      printed_count: 0,
      printed_at: null,
      findings: [],
    });
  }
  // One order for every kind: newest first, then by number as the listings
  // sort it, an observation with no number after the day's numbered ones.
  rows.sort((a, b) => {
    const an = a.sample_number ?? "";
    const bn = b.sample_number ?? "";
    return b.date_start.getTime() - a.date_start.getTime() || bn.length - an.length || (bn < an ? -1 : bn > an ? 1 : 0);
  });

  // One entry per day, its numbers in order. The link is iNaturalist's list
  // of everything the person observed that day, in the project or not, which
  // is where a sample left out of the project would turn up. Everything, and
  // not only observations with the sample number field set: Peter's missing
  // sample 1 of 6 April 2026 was a host plant outside the project with
  // "sample 1 (scrubbed)" in its notes and no field at all. place_id=any
  // because iNaturalist otherwise narrows the list to the viewer's home place:
  // Peter's, set to Washington, emptied that day, which he spent in Arizona.
  const skippedDays = new Map<string, SkippedDay>();
  for (const g of skipped.rows) {
    const day = new Date(g.collected_on);
    const key = day.toISOString().slice(0, 10);
    let entry = skippedDays.get(key);
    if (entry === undefined) {
      const query =
        g.login === null
          ? null
          : new URLSearchParams({ user_id: g.login, on: key, place_id: "any", verifiable: "any" });
      entry = {
        collected_on: day,
        numbers: [],
        observationsHref: query === null ? null : `https://www.inaturalist.org/observations?${query}`,
      };
      skippedDays.set(key, entry);
    }
    entry.numbers.push(Number(g.sample_number));
  }

  const withOthers = new Map<number, string[]>();
  for (const row of partners as Array<{ sample_id: number; display_name: string }>) {
    const names = withOthers.get(Number(row.sample_id)) ?? [];
    names.push(row.display_name);
    withOthers.set(Number(row.sample_id), names);
  }

  return {
    rows,
    flags,
    withOthers,
    settledFlagged,
    settledThrough: season.rows[0]?.through ?? "",
    everSynced: (sync?.at ?? null) !== null,
    atlas: atlas ?? null,
    skipped: [...skippedDays.values()],
    toName: seasonToName(seasons, Number(season.rows[0]?.oldest_active)),
    identifications,
    photoObservations: photoObservations.rows.map((r) => ({
      inat_id: Number(r.inat_id),
      field_name: r.field_name,
      value: r.value,
      observed_on: r.observed_on,
      reason: r.reason,
    })),
  };
}

/**
 * Which season the front page's "to name" note is about: the newest active
 * one with specimens still to name. In January and February that is usually
 * last season, the current one being empty. Apart from the store so that the
 * January rule can be tested in any month.
 */
export function seasonToName(
  seasons: ReadonlyArray<{ season: number; unnamed: number }>,
  oldestActive: number,
): { season: number; unnamed: number } | null {
  const found = seasons.filter((s) => s.season >= oldestActive && s.unnamed > 0).sort((a, b) => b.season - a.season)[0];
  return found === undefined ? null : { season: found.season, unnamed: found.unnamed };
}
