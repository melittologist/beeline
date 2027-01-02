import { loadSampleAdditional, specimenTotal, type SampleAdditionalRecord } from "./additional-specimens.js";
import { sql, type Kysely } from "kysely";
import { isViaOsac } from "../fetch-gbif.js";
import type { DeterminedOnPrecision,
  PrintRunState,
  Database,
  DeterminationChannel,
  DeterminationQualifier,
  Geoprivacy,
  HostStanding,
  LocationSource,
  QcSeverity,
  SampleKind,
} from "../model.js";
import { labelName } from "../person-name.js";
import type { LocalityBasis } from "../locality-rule.js";
import { observationGone, ownSamplesSql, placeColumns, withheld, type ListedCollector, type Reader } from "./listings.js";
import { kyselyReader } from "../person-change.js";
import { distanceMetres } from "./samples-upload-change.js";
import { readSampleHistory, STORE_IDENTITY_SQL, personRefSql, tripleCountSql, type SampleChange } from "../sample-change.js";
import { fromOldRecords } from "./sample-method.js";
import { personHandle } from "./roster.js";
import { specimenLabels, specimenReprint, type SpecimenLabelRow, type SpecimenReprint } from "./print-runs.js";

/**
 * One record: the query layer behind /samples/:id and /specimens/:id.
 *
 * The listings answer "what is there" across many rows; these two pages
 * answer everything about one. That is not a nicety — `determination` is
 * append-only and `determination_of_record` is a view, so a correction is a
 * newer event and an expert never overwrites a volunteer (schema/040). The
 * specimen listing gives that history one cell, which shows the conclusion
 * and none of the argument: not that an expert overrode a volunteer, not
 * when, not through which channel, not what the volunteer had said
 * (beeline-2c3.34). This is where the events are readable.
 *
 * The two grains split the way the data does. QC findings are keyed to the
 * sample, so "why will this not print" is a question about a sample and is
 * answered on the sample's page; a determination is an assertion about one
 * insect, so the history is on the specimen's. Each page carries enough of
 * the other to be read alone — a specimen without where and when it was
 * collected is not a record of anything.
 *
 * Everyone signed in reaches every record (Peter, 2026-10-23, beeline-20w3),
 * and what a page leaves out is the listings' rule: where a sample's
 * observation is obscured or private on iNaturalist and the reader is neither
 * staff nor one of its collectors, its location is withheld — coordinates,
 * elevation, locality, what the observation's place guess says, any staff
 * override of them, and for a private observation the county; not the
 * observer's notes, which iNaturalist shows to everyone
 * (src/app/listings.ts `withheld`). "One of its collectors" follows the
 * acting-for switch because the caller passes the reader (src/app/acting.ts).
 */

/**
 * Addressing. A record is named by its `entity_id`, which the blow-away era
 * redraws on every rebuild — the same objection `personHandle` answers with
 * a login (src/app/roster.ts). There is no better handle here: a field
 * number is nullable and, across the four historical identifier eras, not
 * unique either (schema/030), so it cannot be the key. A pasted record URL
 * is therefore stable only until the next rebuild, and permanently from
 * cutover, which is also when the numbers it names stop moving.
 *
 * Cost. `recordFindings` reads `sample_qc_finding` for one sample, and the
 * filter on the sample is handed down to each rule's own tables, so the page
 * pays for its sample's findings and not every sample's: 23 ms on
 * production's store of 2026-11-17 at two threads, most of it planning. It
 * was 177 ms until beeline-poon, while the view found a finding's sample
 * through its specimen and the filter stopped there (schema/130). Reading
 * anything other than this view would be a second definition of "what is
 * wrong with this sample", which is what beeline-2c3.29 collapsed into one.
 */

/** Rows of the sample page's specimen list. The largest trap sample in the
 * corpus holds 2,252, so this page is paged like a listing. */
export const SPECIMEN_PAGE_SIZE = 50;

/** A person on a determination or a collector list, in both name forms. */
export type { ListedCollector };

/**
 * A collector on a record page: as a listing names them, and where their own
 * page is (`personHandle`), which the page links for staff (beeline-3ugg). The
 * API leaves the handle out: a login is iNaturalist's to publish, and an
 * entity_id is redrawn by a rebuild, so neither is a name for a program to keep.
 */
export interface RecordCollector extends ListedCollector {
  handle: string;
}

export interface SampleDetail {
  sample_id: number;
  kind: SampleKind;
  sample_number: string;
  date_start: Date;
  date_end: Date;
  /** The declared count: what a collector, a samples file or staff said. */
  specimen_count: number;
  /** The number of specimens as pages show it: the declared count, or the highest place a specimen a request for additional specimens made holds where higher (sample_specimen_total, beeline-3vs.10). */
  specimen_total: number;
  /** Labels the next print run will print for the open request for additional specimens (its `outstanding`): the "+ 3 pending". */
  specimens_pending: number;
  locality: string | null;
  county: string | null;
  state_province: string | null;
  country: string | null;
  protocol: string | null;
  sampling_effort: string | null;
  /** The code of the sample's method from the list, null where its method as written is none of them (beeline-ni5m.15). */
  method: string | null;
  trap_count: number | null;
  /** The sample's method is a trap (`method.is_trap`; false where it has no method): its plant is near the trap, not a host. */
  near_trap: boolean;
  inat_observation_id: bigint | null;
  /**
   * The day iNaturalist first answered without the observation, where it has
   * never given Beeline it (`observationGone`, beeline-wcc6): the id is shown
   * unlinked, with no button to iNaturalist, and the page says why. Null
   * wherever there is an observation to link to, or none cited.
   */
  observation_gone_since: Date | null;
  host_inat_taxon_id: bigint | null;
  host_name_as_observed: string | null;
  host_rank: string | null;
  /**
   * What iNaturalist calls the host now (schema/113, beeline-rfkj.3), read
   * when the page is built and never stored. All null while the host's taxon
   * is not in the cache (or the sample names none by id): the page then shows
   * the name as observed, as it did before.
   */
  host_standing: HostStanding | null;
  host_current_name: string | null;
  host_current_rank: string | null;
  /**
   * For a split host only: the genus every taxon it came to shares, else
   * the family they share, with its rank so the page sets it as a name.
   */
  host_split_within_name: string | null;
  host_split_within_rank: "genus" | "family" | null;
  /** The family of the host's current taxon, as the listings' hostFamily column gives it. */
  host_family: string | null;
  /** The common name of the host's current taxon, and where it came from. */
  host_common_name: string | null;
  host_common_name_source: "list" | "inaturalist" | null;
  /** place_guess as the observation carries it — private-preferred. */
  observation_place_guess: string | null;
  /**
   * The observer's free text on the observation, verbatim (beeline-hza).
   * Rendered as text and never as markup — it can contain markdown and HTML,
   * and hono/jsx escaping it is what keeps that a display detail.
   */
  observation_notes: string | null;
  geoprivacy: Geoprivacy | null;
  taxon_geoprivacy: Geoprivacy | null;
  atlas_code: string | null;
  atlas_name: string | null;
  /** The program the sample was collected for: its atlas's, else Master Melittology's (`MM`). */
  program_code: string;
  program_name: string;
  /** Believed-true coordinates; null together when there is no location row. */
  latitude: number | null;
  longitude: number | null;
  coordinate_uncertainty_m: number | null;
  location_source: LocationSource | null;
  elevation_m: number | null;
  /** Provenance of the elevation: which DEM tile, or the legacy import. */
  elevation_source: string | null;
  elevation_file: string | null;
  /** Whether the elevation still describes the coordinates (schema/170). */
  elevation_stale: boolean;
  /** Whether the viewer is one of this sample's collectors. */
  mine: boolean;
  /**
   * The location is somebody else's to see, so everything that says where it
   * was collected below the county (or, for a private observation, the
   * state) is null here, whatever the store holds. The observer's notes
   * are not: iNaturalist shows them to everyone.
   */
  location_withheld: boolean;
  /** At least one label on paper (schema/155): the locality no longer follows upstream. */
  printed: boolean;
  /** Staff set its dates in Beeline, so they no longer follow its observation (`sample_date_override`). */
  date_set_by_staff: boolean;
  /** Built from the old Beeline's records, which a staff correction of its method names (beeline-p8y1). */
  from_old_records: boolean;
  /** From a settled season (schema/102): its labels print only once staff have released it. */
  settled: boolean;
  /** Staff's latest release or withdrawal for this sample (sample_print_release_event, beeline-3vs.7): which, by whom, when and why. Null when there never was one. */
  print_release: PrintRelease | null;
  /**
   * How many labels the next print run would print for this sample if it were
   * released: its count less the specimens already individuated, as
   * pending_print_sample counts them. Worked out only for a sample with no
   * standing release, in any season, whose page offers staff the release when
   * it is above 0; 0 for any other.
   */
  labels_to_print: number;
  /** Whether the sample has a point (sample_location), withheld from the reader or not. */
  has_point: boolean;
  /** Whether its county, state and country follow its point once it prints: a staff point, or an observation or an entry in Beeline with no label on paper. */
  follows_point_when_released: boolean;
  /**
   * A released settled sample that follows its point and waits for the
   * nightly's county stamp (sample_awaiting_place, schema/150): its labels
   * print after it.
   */
  awaiting_place: boolean;
  /**
   * A locality staff set over the observation's (beeline-649), with its
   * provenance: who, why, and — where the observation has since moved to a
   * third value — what it yields now, so the page can say the override
   * stands against something rather than silently.
   */
  locality_override: LocalityOverride | null;
  /** The locality the observation yields, or null where it names no usable place; withheld where the location is. */
  observation_locality: string | null;
  /**
   * Whether the sample carries Beeline's name for its point, because its observation names no usable place
   * (sample_locality_from_point, beeline-pimo). False where the location is withheld.
   */
  locality_from_point: boolean;
  /** Coordinates staff set over the observation's (beeline-942), same shape. */
  location_override: LocationOverride | null;
  /** A floral host staff set over the observation's, or said there is none (beeline-hlay), same shape. */
  host_override: HostOverride | null;
  /**
   * Where the observation now puts a sample with labels on paper (printed_sample), when that is
   * more than 100 m from where the sample and its labels say
   * (sample_location_label_diverged, beeline-1kb.17.1). Null otherwise, and
   * where the location is withheld.
   */
  label_diverged: LabelDiverged | null;
  /**
   * A locality named from the coordinates (beeline-7i6), offered beside the
   * sample's own and never written into it. Null where there is none for the
   * point the sample has now, or where the location is withheld.
   */
  locality_suggestion: LocalitySuggestion | null;
  /**
   * The other names offered for the point, best first (beeline-4hxe): up to
   * three, any of which a person may choose instead. Empty where there are
   * none, or where the location is withheld.
   */
  locality_alternatives: LocalitySuggestion[];
  /**
   * The federal wildernesses the point lies inside (beeline-zdfz), by name.
   * Collecting there is forbidden but for a permit, so the page notes it,
   * though it blocks nothing (Peter, 2026-10-26). Empty where the location is
   * withheld: the name says where the point is.
   */
  wildernesses: string[];
  /**
   * The EPA Level III ecoregion the point lies in (beeline-l5so), by name, or
   * null where it lies in none. Null where the location is withheld, as
   * the wilderness is: the name says where the point is.
   */
  ecoregion: string | null;
  /**
   * Where the record's state or country is not what its point says
   * (sample_place_disagreement, beeline-rax1): the point's, and whether the
   * point is inside that county or only nearest it on the shore. Null
   * otherwise, and where the location is withheld: it says where the point is.
   */
  place_disagreement: PlaceDisagreement | null;
  /** Everyone who collected it, in recordedBy order (beeline-77j). */
  collectors: RecordCollector[];
}

export interface PrintRelease {
  action: "release" | "withdraw";
  /** The person's name; null when it was written by a staff login that is no person. */
  by: string | null;
  at: Date;
  reason: string | null;
}

export interface LocalitySuggestion {
  locality: string;
  /** Which step of the rule named it (src/locality-rule.ts); the page says it in words. */
  basis: LocalityBasis;
}

export interface LocationOverride {
  set_by: string | null;
  reason: string | null;
  /** Where the observation now puts it, when that is neither the base nor the override. */
  observation_now: { latitude: number; longitude: number } | null;
}

export interface HostOverride {
  set_by: string | null;
  reason: string;
  /** Where the observation now names a plant that is neither what the sample held when this was set nor what was set. */
  observation_now: { name: string; rank: string } | null;
}

export interface PlaceDisagreement {
  point_country: string | null;
  point_state_province: string;
  county_inside: boolean;
}

export interface LabelDiverged {
  latitude: number;
  longitude: number;
  country: string | null;
  state_province: string | null;
  county: string | null;
  distance_m: number;
}

export interface LocalityOverride {
  locality: string;
  observed_locality: string | null;
  set_by: string | null;
  reason: string | null;
  /** Null unless the observation now yields neither the base nor the override. */
  observation_now: string | null;
}

/** A QC finding on a sample, with the copy that says what to do about it. */
export interface RecordFinding {
  rule_name: string;
  details: string | null;
  /** Set only where the detail is a taxon rather than prose (beeline-dys). */
  detail_taxon_name: string | null;
  detail_taxon_rank: string | null;
  severity: QcSeverity;
  /** Set when the finding is about one specimen rather than the sample. */
  specimen_id: number | null;
  field_number: string | null;
  /** A blocking flag staff may waive: not one of qc_rule_unwaivable (beeline-1kb.9). */
  waivable: boolean;
}

/** A sample's hold, if staff are holding it back from printing (beeline-plu). */
export interface RecordHold {
  reason: string;
  /** Null where the author's login no longer resolves to a person. */
  held_by: string | null;
}

/** A blocking flag staff waived on this sample (beeline-1kb.9). */
export interface RecordWaiver {
  rule_name: string;
  /** What the flag said when it was waived. */
  finding: string;
  reason: string;
  waived_by: string | null;
  /**
   * Whether the waiver still applies: the flag still fires and says what it
   * said. A waiver that no longer applies is shown, so staff can remove it.
   */
  in_force: boolean;
}

/** One determination event, as recorded — never a flattened current state. */
export interface DeterminationEvent {
  entity_id: number;
  rank: string;
  scientific_name: string;
  authorship: string | null;
  qualifier: DeterminationQualifier | null;
  verbatim_identification: string | null;
  sex: string | null;
  caste: string | null;
  /** The determiner's name, resolved to a person where we could resolve it. */
  determiner: string | null;
  /** Whether it counts as an expert's: staff marked its determiner for the name it gives (determination_judged, schema/109). */
  counts_as_expert: boolean;
  /** What the source said: false for a volunteer's own entry, whoever staff have marked since. Not published. */
  source_said_expert: boolean;
  channel: DeterminationChannel;
  determined_on: Date | null;
  /** How much of determined_on the source stated; null is the day (beeline-9ut). */
  determined_on_precision: DeterminedOnPrecision | null;
  recorded_at: Date;
  notes: string | null;
  /** Whether determination_of_record picks this event out of the history. */
  of_record: boolean;
  /** The upload of a staff member's specimens file this determination was recorded from, if it was (beeline-kgyd.14). */
  upload_id: number | null;
}

export interface SpecimenDetail {
  specimen_id: number;
  specimen_number: number;
  field_number: string | null;
  /** What became of the pin, where a staff inventory has said (specimen_disposition, beeline-fud5); all null otherwise. */
  disposition: "in collection" | "missing" | null;
  remarks: string | null;
  remarks_by: string | null;
  remarks_on: Date | null;
  /** The catalog number Ecdysis reported for the specimen (specimen_catalog_number); null where it has reported none. */
  catalog_number: string | null;
  /** The Ecdysis record the number was read from, which the page links to; null where Ecdysis gave none. */
  ecdysis_record_id: string | null;
  /** The records GBIF holds for the specimen (specimen_gbif_occurrence, beeline-t1ua); empty where it holds none we know of. */
  gbif: SpecimenGbifRecord[];
  sample: SampleDetail;
}

/** A record GBIF holds for a specimen, with whether it reaches Beeline through OSAC's dataset (Oregon's). */
export interface SpecimenGbifRecord {
  gbif_id: number;
  dataset_key: string;
  via_osac: boolean;
}

/** One iNaturalist observation that shows the pinned specimen, with its photos (beeline-xydp). */
export interface SpecimenObservationPhotos {
  inat_id: number;
  /** Each photo's address as iNaturalist gives it (its square size). */
  photos: string[];
  /** The observation was linked only because the specimen is in the field's atlas: its poster did not collect the specimen (matched_by = 'atlas'). */
  by_other: boolean;
  /** iNaturalist's credit lines for the photos, as given, each once: a line names the photographer and the licence. Empty where it gave none. */
  credits: string[];
  /** The taxon iNaturalist gives the observation (beeline-l58q.5), or null where it has none. Not a determination. */
  taxon: { name: string; rank: string } | null;
  /** The observation's date, where it falls outside the sample's dates (beeline-l58q.6); null where they agree or it has none. */
  other_date: Date | null;
  /** Where iNaturalist puts the observation, where that disagrees with the sample's point ({@link pointsDisagree}); null otherwise. */
  other_point: { latitude: number; longitude: number; distance_m: number } | null;
}

/** A row of the sample page's specimen list: its number and its conclusion. */
export interface SampleSpecimenRow {
  specimen_id: number;
  specimen_number: number;
  field_number: string | null;
  /** The state of the latest print run holding a label for it; null on an imported specimen. */
  label_state: PrintRunState | null;
  /** The date that state was reached: mailed, printed, or prepared. */
  label_at: Date | null;
  /** Someone has asked for this label again and no run has taken it yet (gh-218). */
  reprint_requested: boolean;
  /**
   * Who a reprint of this label is going to, when that is someone other than
   * the sample's collector: the person a waiting request names, else the one
   * named by the latest label in a print run not yet mailed. Null otherwise.
   * `label_state` and `label_at` never count such a label.
   */
  reprint_to: string | null;
  /** Whose print queue a waiting reprint of this label is in (beeline-h35m), when it is in one; null when it waits in the program's run. */
  reprint_queue: string | null;
  /** Its first label was made for a request for additional specimens (specimen_from_request, beeline-3vs.10). */
  from_request: boolean;
  rank: string | null;
  scientific_name: string | null;
  authorship: string | null;
  qualifier: DeterminationQualifier | null;
  sex: string | null;
  determiner: string | null;
  /** Whether the determination of record counts as an expert's; null for a specimen nobody has determined. */
  counts_as_expert: boolean | null;
}

/** Whether the viewer collected it — the gate for editing, asked separately
 * because an admin reaches a sample without being on it. */
const isMine = (personId: number) => sql<boolean>`EXISTS (
  SELECT 1 FROM sample_collector mine
  WHERE mine.sample_id = s.entity_id AND mine.person_id = ${personId})`;

/** The columns every sample block shows, at either grain. */
const sampleColumns = (personId: number, reader: Reader) => sql`
  s.entity_id AS sample_id,
  s.kind, s.sample_number, s.date_start, s.date_end, s.specimen_count,
  ${placeColumns(reader).locality} AS locality, ${placeColumns(reader).county} AS county,
  s.state_province, s.country,
  s.protocol, s.sampling_effort, smeth.method_code AS method, smeth.trap_count, coalesce(mdef.is_trap, false) AS near_trap,
  s.inat_observation_id, s.host_inat_taxon_id, s.host_name_as_observed, s.host_rank,
  sh.standing AS host_standing, sh.current_name AS host_current_name, sh.current_rank AS host_current_rank,
  CASE WHEN sh.standing = 'split' THEN coalesce(sh.genus_name, sh.family_name) END AS host_split_within_name,
  CASE WHEN sh.standing <> 'split' THEN NULL WHEN sh.genus_name IS NOT NULL THEN 'genus' WHEN sh.family_name IS NOT NULL THEN 'family' END AS host_split_within_rank,
  sh.family_name AS host_family,
  sh.common_name AS host_common_name, sh.common_name_source AS host_common_name_source,
  CASE WHEN ${observationGone}
       THEN (SELECT CAST(ab.absent_since AS DATE) FROM observation_absent ab WHERE ab.inat_id = s.inat_observation_id)
       END AS observation_gone_since,
  s.geoprivacy, s.taxon_geoprivacy,
  a.code AS atlas_code, a.name AS atlas_name,
  -- The program it was collected for: its atlas, else Master Melittology
  -- itself (CONTEXT.md, Program). A program that is neither, the BLM
  -- surveys, is stated on the sample when one is collected for it.
  coalesce(a.code, mm.code) AS program_code, coalesce(a.name, mm.name) AS program_name,
  loc.latitude, loc.longitude, loc.coordinate_uncertainty_m,
  loc.source AS location_source, loc.elevation_m,
  es.description AS elevation_source, es.file_name AS elevation_file,
  -- What the observation itself says, verbatim, beside what the model made of
  -- it. The observation is not listed anywhere on the site (Peter,
  -- 2026-08-29), so this is the only place a volunteer can see the string
  -- their record was derived from — and where a locality was refused for
  -- being too coarse, it is the string they have to go and fix. Private
  -- first, as everything that reads a place_guess does.
  CASE WHEN ${withheld(reader)} THEN NULL
       ELSE coalesce(nullif(trim(f.private_place_guess), ''), nullif(trim(f.place_guess), '')) END AS observation_place_guess,
  -- The observer's own notes, where no observation field held what they had
  -- to say. Read through the observation link rather than copied onto the
  -- sample: they are not on a label, so the post-print lock has nothing to
  -- say about them, and a column on sample would need a rule about whether
  -- it follows upstream when nothing would ever want it not to.
  f.notes AS observation_notes,
  -- A locality named from the coordinates (beeline-7i6): it says where the
  -- point is, so it is withheld wherever the point is (hydrate).
  lsg.locality AS suggested_locality, lsg.basis AS suggested_basis,
  -- The alternatives (beeline-4hxe), best first, one 'name<TAB>basis' a line;
  -- withheld with the suggestion.
  (SELECT string_agg(concat(lc.locality, chr(9), lc.basis), chr(10) ORDER BY lc.rank) FROM sample_locality_candidate_current lc
    WHERE lc.sample_id = s.entity_id AND lc.rank > 1) AS alternative_localities,
  -- The wildernesses the point lies inside (beeline-zdfz), one name a line;
  -- withheld where the point is, as the suggestion is (hydrate).
  (SELECT string_agg(sac.name, chr(10) ORDER BY sac.name) FROM sample_area_current sac
    WHERE sac.sample_id = s.entity_id AND sac.kind = 'wilderness') AS wilderness_names,
  -- The ecoregion the point lies in (beeline-l5so); withheld with the wildernesses.
  (SELECT min(sac.name) FROM sample_area_current sac
    WHERE sac.sample_id = s.entity_id AND sac.kind = 'ecoregion') AS ecoregion_name,
  EXISTS (SELECT 1 FROM sample_elevation_stale st WHERE st.sample_id = s.entity_id) AS elevation_stale,
  EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = s.entity_id) AS printed,
  o.locality AS override_locality, o.observed_locality AS override_observed,
  ob.display_name AS override_set_by, o.reason AS override_reason,
  ho.sample_id IS NOT NULL AS host_overridden, hob.display_name AS host_set_by, ho.reason AS host_reason,
  lo.sample_id IS NOT NULL AS location_overridden,
  lob.display_name AS location_set_by, lo.reason AS location_reason,
  ldv.observation_latitude AS location_observation_latitude, ldv.observation_longitude AS location_observation_longitude,
  ${isMine(personId)} AS mine,
  ${withheld(reader)} AS location_withheld`;

/**
 * Joins `own` for the location rule. The location row is joined whole and
 * blanked in `hydrate`: a condition in its ON that reads `own` made the
 * specimen page take 8.6 s on the dev store.
 */
const sampleJoins = (reader: Reader) => sql`
  FROM sample s
  LEFT JOIN sample_atlas sa ON sa.sample_id = s.entity_id
  LEFT JOIN sample_host sh ON sh.sample_id = s.entity_id
  LEFT JOIN sample_method smeth ON smeth.sample_id = s.entity_id
  LEFT JOIN method mdef ON mdef.code = smeth.method_code
  LEFT JOIN program a ON a.entity_id = sa.atlas_id
  LEFT JOIN program mm ON mm.code = 'MM'
  LEFT JOIN ${ownSamplesSql(reader)} own ON own.sample_id = s.entity_id
  LEFT JOIN sample_location loc ON loc.sample_id = s.entity_id
  LEFT JOIN elevation_source es ON es.entity_id = loc.elevation_source_id
  LEFT JOIN sample_locality_suggestion_current lsg ON lsg.sample_id = s.entity_id
  LEFT JOIN observation_field f ON f.inat_id = s.inat_observation_id
  LEFT JOIN sample_locality_override o ON o.sample_id = s.entity_id
  LEFT JOIN person ob ON ob.entity_id = o.set_by
  LEFT JOIN sample_location_override lo ON lo.sample_id = s.entity_id
  LEFT JOIN person lob ON lob.entity_id = lo.set_by
  LEFT JOIN sample_location_override_diverged ldv ON ldv.sample_id = s.entity_id
  LEFT JOIN sample_host_override ho ON ho.sample_id = s.entity_id
  LEFT JOIN person hob ON hob.entity_id = ho.set_by`;

/** Numbers arrive from DuckDB as bigint or string depending on the column. */
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

type RawSample = Omit<
  SampleDetail,
  | "collectors"
  | "locality_override"
  | "observation_locality"
  | "locality_from_point"
  | "location_override"
  | "host_override"
  | "label_diverged"
  | "locality_suggestion"
  | "locality_alternatives"
  | "wildernesses"
  | "ecoregion"
  | "place_disagreement"
> & {
  suggested_locality: string | null;
  alternative_localities: string | null;
  wilderness_names: string | null;
  ecoregion_name: string | null;
  suggested_basis: LocalityBasis | null;
  override_locality: string | null;
  override_observed: string | null;
  override_set_by: string | null;
  override_reason: string | null;
  host_overridden: boolean;
  host_set_by: string | null;
  host_reason: string | null;
  location_overridden: boolean;
  location_set_by: string | null;
  location_reason: string | null;
  location_observation_latitude: number | null;
  location_observation_longitude: number | null;
};

/**
 * What the observation now says, where it has moved on from both the override
 * and what it said when the override was set. Asked only of a sample that has
 * an override, because most samples have none and the page needs no answer
 * for them. `observation_locality` is a stored table (schema/065), so the
 * question is cheap; before beeline-amdt.8 it was a view that worked out
 * every observation's locality, ~250 ms of every sample page.
 */
async function localityObservationNow(db: Kysely<Database>, sampleId: number): Promise<string | null> {
  const found = await sql<{ observation_locality: string | null }>`
    SELECT observation_locality FROM sample_locality_override_diverged
    WHERE sample_id = ${sampleId}`.execute(db);
  return found.rows[0]?.observation_locality ?? null;
}

/** What the observation yields as a locality, and, where it yields none, whether the sample carries the name of its point instead. */
async function localityOrigin(db: Kysely<Database>, sampleId: number): Promise<{ observation_locality: string | null; locality_from_point: boolean }> {
  const observed = await sql<{ locality: string | null }>`
    SELECT ol.locality FROM sample s JOIN observation_locality ol ON ol.inat_id = s.inat_observation_id
    WHERE s.entity_id = ${sampleId}`.execute(db);
  const observation_locality = observed.rows[0]?.locality ?? null;
  if (observation_locality !== null) return { observation_locality, locality_from_point: false };
  const point = await sql`
    SELECT 1 FROM sample_locality_from_point p JOIN sample s ON s.entity_id = p.sample_id
    WHERE p.sample_id = ${sampleId} AND p.locality = s.locality`.execute(db);
  return { observation_locality, locality_from_point: point.rows.length > 0 };
}

/** What the observation now names as the host, where it has moved on from both what the sample held and what staff set; asked only of a sample with a host set in Beeline. */
async function hostObservationNow(db: Kysely<Database>, sampleId: number): Promise<{ name: string; rank: string } | null> {
  const found = await sql<{ observation_host_name: string | null; observation_host_rank: string | null; observation_host_inat_taxon_id: bigint }>`
    SELECT observation_host_name, observation_host_rank, observation_host_inat_taxon_id
    FROM sample_host_override_diverged WHERE sample_id = ${sampleId}`.execute(db);
  const d = found.rows[0];
  if (d === undefined) return null;
  return { name: d.observation_host_name ?? `taxon ${d.observation_host_inat_taxon_id}`, rank: d.observation_host_rank ?? "" };
}

/**
 * Where the observation now puts a sample Beeline printed, if it has moved.
 * Asked only of a printed sample. The place is a second query, made only
 * when the first finds something, because most printed samples have not
 * moved. (It was kept apart when observation_place was a view that cost about
 * 140 ms; it is a stored table now, beeline-amdt.8, so the two could become
 * one query.)
 */
async function labelDiverged(db: Kysely<Database>, sampleId: number): Promise<LabelDiverged | null> {
  const found = await sql<{ observation_latitude: number; observation_longitude: number; distance_m: number }>`
    SELECT observation_latitude, observation_longitude, distance_m
    FROM sample_location_label_diverged WHERE sample_id = ${sampleId}`.execute(db);
  const d = found.rows[0];
  if (d === undefined) return null;
  const place = await observationPlaceOf(db, sampleId);
  return {
    latitude: Number(d.observation_latitude),
    longitude: Number(d.observation_longitude),
    ...place,
    distance_m: Number(d.distance_m),
  };
}

/** What the point says the place is, where the record says otherwise. */
async function placeDisagreement(db: Kysely<Database>, sampleId: number): Promise<PlaceDisagreement | null> {
  const found = await sql<PlaceDisagreement>`
    SELECT point_country, point_state_province, county_inside
    FROM sample_place_disagreement WHERE sample_id = ${sampleId}`.execute(db);
  const d = found.rows[0];
  return d === undefined ? null : { ...d, county_inside: Boolean(d.county_inside) };
}

/** The country, state and county iNaturalist gives this sample's observation now; nulls where it gives none. */
export async function observationPlaceOf(
  db: Kysely<Database>,
  sampleId: number,
): Promise<{ country: string | null; state_province: string | null; county: string | null }> {
  const found = await sql<{ country_code: string | null; state_province: string | null; county_name: string | null }>`
    SELECT pl.country_code, pl.state_province, pl.county_name
    FROM sample s JOIN observation_place pl ON pl.inat_id = s.inat_observation_id
    WHERE s.entity_id = ${sampleId}`.execute(db);
  const p = found.rows[0];
  return { country: p?.country_code ?? null, state_province: p?.state_province ?? null, county: p?.county_name ?? null };
}

async function hydrate(db: Kysely<Database>, raw: RawSample): Promise<SampleDetail> {
  const hidden = Boolean(raw.location_withheld);
  const {
    suggested_locality,
    alternative_localities,
    suggested_basis,
    wilderness_names,
    ecoregion_name,
    override_locality,
    override_observed,
    override_set_by,
    override_reason,
    host_overridden,
    host_set_by,
    host_reason,
    location_overridden,
    location_set_by,
    location_reason,
    location_observation_latitude,
    location_observation_longitude,
    ...row
  } = raw;
  return {
    ...row,
    locality_suggestion:
      hidden || suggested_locality === null || suggested_basis === null
        ? null
        : { locality: suggested_locality, basis: suggested_basis },
    locality_alternatives:
      hidden || alternative_localities === null
        ? []
        : alternative_localities.split("\n").map((line) => {
            const [locality, basis] = line.split("\t") as [string, LocalityBasis];
            return { locality, basis };
          }),
    wildernesses: hidden || wilderness_names === null ? [] : wilderness_names.split("\n"),
    ecoregion: hidden ? null : ecoregion_name,
    // The overrides say where too: staff set them to a point or a place name.
    location_override: hidden || !location_overridden
      ? null
      : {
          set_by: location_set_by,
          reason: location_reason,
          observation_now:
            location_observation_latitude === null || location_observation_longitude === null
              ? null
              : { latitude: Number(location_observation_latitude), longitude: Number(location_observation_longitude) },
        },
    locality_override:
      hidden || override_locality === null
        ? null
        : {
            locality: override_locality,
            observed_locality: override_observed,
            set_by: override_set_by,
            reason: override_reason,
            observation_now: await localityObservationNow(db, Number(row.sample_id)),
          },
    ...(hidden ? { observation_locality: null, locality_from_point: false } : await localityOrigin(db, Number(row.sample_id))),
    // As the locality's is: a reason is free text and can say where the plant was.
    host_override: hidden || !host_overridden
      ? null
      : {
          set_by: host_set_by,
          reason: host_reason ?? "",
          observation_now: await hostObservationNow(db, Number(row.sample_id)),
        },
    label_diverged: hidden || !row.printed ? null : await labelDiverged(db, Number(row.sample_id)),
    place_disagreement: hidden ? null : await placeDisagreement(db, Number(row.sample_id)),
    printed: Boolean(row.printed),
    date_set_by_staff: Boolean((await sql<{ e: boolean }>`SELECT EXISTS (SELECT 1 FROM sample_date_override WHERE sample_id = ${Number(row.sample_id)}) AS e`.execute(db)).rows[0]?.e),
    from_old_records: await fromOldRecords(db, Number(row.sample_id)),
    ...(await printReleaseOf(db, Number(row.sample_id), Number(row.specimen_count))),
    sample_id: Number(row.sample_id),
    specimen_count: Number(row.specimen_count),
    ...(await specimenTotal(db, Number(row.sample_id)).then(({ total, pending }) => ({ specimen_total: total, specimens_pending: pending }))),
    ...(hidden
      ? {
          latitude: null,
          longitude: null,
          coordinate_uncertainty_m: null,
          location_source: null,
          elevation_m: null,
          elevation_source: null,
          elevation_file: null,
          elevation_stale: false,
          // Not the observer's notes: iNaturalist shows the description to
          // everyone, and though it is where a volunteer writes the spot
          // `place_guess` never had, nobody has a better rule (Peter,
          // 2026-10-23).
        }
      : {
          latitude: num(row.latitude),
          longitude: num(row.longitude),
          coordinate_uncertainty_m: num(row.coordinate_uncertainty_m),
          elevation_m: num(row.elevation_m),
          elevation_stale: Boolean(row.elevation_stale),
        }),
    mine: Boolean(row.mine),
    location_withheld: hidden,
    collectors: await collectorsOfSample(db, Number(row.sample_id)),
  };
}

/**
 * Whether the sample is from a settled season, staff's latest release or
 * withdrawal for it, whether a release is waiting for the county stamp, and,
 * only where the page may offer the release, how many labels the next run
 * would print. One row by primary key, and the count only for a sample with
 * no standing release, in any season.
 */
async function printReleaseOf(
  db: Kysely<Database>,
  sampleId: number,
  specimenCount: number,
): Promise<{
  settled: boolean;
  print_release: PrintRelease | null;
  labels_to_print: number;
  awaiting_place: boolean;
  has_point: boolean;
  follows_point_when_released: boolean;
}> {
  const state = await sql<{ settled: boolean; released: boolean; awaiting: boolean; has_point: boolean; follows: boolean }>`
    SELECT EXISTS (SELECT 1 FROM settled_sample st WHERE st.sample_id = s.entity_id) AS settled,
           EXISTS (SELECT 1 FROM sample_print_release r WHERE r.sample_id = s.entity_id) AS released,
           EXISTS (SELECT 1 FROM sample_awaiting_place w WHERE w.sample_id = s.entity_id) AS awaiting,
           EXISTS (SELECT 1 FROM sample_location l WHERE l.sample_id = s.entity_id) AS has_point,
           (EXISTS (SELECT 1 FROM sample_location_override o WHERE o.sample_id = s.entity_id)
            OR ((s.inat_observation_id IS NOT NULL OR EXISTS (SELECT 1 FROM sample_entry e WHERE e.sample_id = s.entity_id))
                AND NOT EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = s.entity_id))) AS follows
    FROM sample s WHERE s.entity_id = ${sampleId}`.execute(db);
  const latest = await sql<{ action: "release" | "withdraw"; at: Date; reason: string | null; by: string | null }>`
    SELECT e.action, e.decided_at AS at, e.reason, p.display_name AS by
    FROM sample_print_release_event e LEFT JOIN person p ON p.entity_id = e.person_id
    WHERE e.sample_id = ${sampleId}
    ORDER BY e.entity_id DESC LIMIT 1`.execute(db);
  const settled = Boolean(state.rows[0]?.settled);
  const released = Boolean(state.rows[0]?.released);
  const row = latest.rows[0];
  const release: PrintRelease | null = row === undefined ? null : { action: row.action, by: row.by, at: row.at, reason: row.reason };
  let toPrint = 0;
  if (!released && specimenCount > 0) {
    const held = await sql<{ n: number }>`
      SELECT CAST(count(*) AS INTEGER) AS n FROM individuated_specimen i
      WHERE i.sample_id = ${sampleId} AND i.specimen_number <= ${specimenCount}`.execute(db);
    toPrint = Math.max(0, specimenCount - Number(held.rows[0]?.n ?? 0));
  }
  return {
    settled,
    print_release: release,
    labels_to_print: toPrint,
    awaiting_place: settled && Boolean(state.rows[0]?.awaiting),
    has_point: Boolean(state.rows[0]?.has_point),
    follows_point_when_released: Boolean(state.rows[0]?.follows),
  };
}

/** Everyone who collected one sample, in recordedBy order. */
async function collectorsOfSample(db: Kysely<Database>, sampleId: number): Promise<RecordCollector[]> {
  const rows = await db
    .selectFrom("sample_collector as c")
    .innerJoin("person as p", "p.entity_id", "c.person_id")
    .leftJoin("person_orcid_of_record as o", "o.person_id", "c.person_id")
    .leftJoin("inat_account as a", "a.person_id", "c.person_id")
    .where("c.sample_id", "=", sampleId)
    .select(["c.person_id", "p.display_name", "p.given_name", "p.family_name", "p.label_name", "o.orcid", "a.login"])
    .orderBy("c.position")
    .execute();
  return rows.map((r) => ({
    display: r.display_name,
    label: labelName(r),
    orcid: r.orcid,
    handle: personHandle({ person_id: Number(r.person_id), login: r.login }),
  }));
}

/** One sample, as this reader may see it, or null when there is no such sample. */
export async function loadSample(
  db: Kysely<Database>,
  sampleId: number,
  personId: number,
  reader: Reader,
): Promise<SampleDetail | null> {
  if (!Number.isSafeInteger(sampleId) || sampleId <= 0) return null;
  const found = await sql<RawSample>`
    SELECT ${sampleColumns(personId, reader)} ${sampleJoins(reader)}
    WHERE s.entity_id = ${sampleId}`.execute(db);
  const row = found.rows[0];
  return row === undefined ? null : hydrate(db, row);
}

/** One specimen and the sample it came out of, under the same rule. */
export async function loadSpecimen(
  db: Kysely<Database>,
  specimenId: number,
  personId: number,
  reader: Reader,
): Promise<SpecimenDetail | null> {
  if (!Number.isSafeInteger(specimenId) || specimenId <= 0) return null;
  const found = await sql<
    RawSample & {
      specimen_id: number;
      specimen_number: number;
      field_number: string | null;
      disposition: "in collection" | "missing" | null;
      remarks: string | null;
      remarks_by: string | null;
      remarks_on: Date | null;
      catalog_number: string | null;
      ecdysis_record_id: string | null;
    }
  >`
    SELECT sp.entity_id AS specimen_id, sp.specimen_number, sp.field_number,
           sd.disposition, sd.remarks, sd.stated_by AS remarks_by, sd.stated_on AS remarks_on,
           scn.catalog_number, scn.occurrence_id AS ecdysis_record_id,
           ${sampleColumns(personId, reader)}
    ${sampleJoins(reader)}
    JOIN specimen sp ON sp.sample_id = s.entity_id
    LEFT JOIN specimen_disposition sd ON sd.specimen_id = sp.entity_id
    LEFT JOIN specimen_catalog_number scn ON scn.specimen_id = sp.entity_id
    WHERE sp.entity_id = ${specimenId}`.execute(db);
  const row = found.rows[0];
  if (row === undefined) return null;
  return {
    specimen_id: Number(row.specimen_id),
    specimen_number: Number(row.specimen_number),
    field_number: row.field_number,
    disposition: row.disposition,
    remarks: row.remarks,
    remarks_by: row.remarks_by,
    remarks_on: row.remarks_on,
    catalog_number: row.catalog_number,
    ecdysis_record_id: row.ecdysis_record_id,
    gbif: (
      await sql<{ gbif_id: bigint | number; dataset_key: string }>`
        SELECT gbif_id, dataset_key FROM specimen_gbif_occurrence WHERE specimen_id = ${specimenId} ORDER BY gbif_id`.execute(db)
    ).rows.map((g) => ({ gbif_id: Number(g.gbif_id), dataset_key: g.dataset_key, via_osac: isViaOsac(g.dataset_key) })),
    sample: await hydrate(db, row),
  };
}

/**
 * Every determination ever recorded for a specimen, newest event first, with
 * the one `determination_of_record` picks marked.
 *
 * Newest first and *not* record first: the page is a history, and putting the
 * conclusion at the top would restate the flattened read this exists to
 * replace. The record is frequently not the newest — the rule is latest
 * expert, else latest volunteer — so it is marked rather than positioned, and
 * the view says out loud when the two differ.
 */
export async function determinationHistory(
  db: Kysely<Database>,
  specimenId: number,
): Promise<DeterminationEvent[]> {
  const found = await sql<DeterminationEvent>`
    SELECT d.entity_id, an.rank, an.scientific_name, an.authorship,
           d.qualifier, d.verbatim_identification, d.sex, d.caste,
           coalesce(p.display_name, d.determiner_name) AS determiner,
           d.counts_as_expert, d.source_said_expert, d.channel, d.determined_on, d.determined_on_precision, d.recorded_at, d.notes,
           (dor.entity_id IS NOT NULL) AS of_record,
           (SELECT CAST(substr(w.file_id, 8) AS INTEGER) FROM worksheet_determination w
             WHERE w.determination_id = d.entity_id AND w.file_id LIKE 'upload:%' LIMIT 1) AS upload_id
    FROM determination_judged d
    JOIN animal an ON an.entity_id = d.animal_id
    LEFT JOIN person p ON p.entity_id = d.determiner_id
    LEFT JOIN determination_of_record dor ON dor.entity_id = d.entity_id
    WHERE d.specimen_id = ${specimenId}
    ORDER BY d.outranked ASC, d.recorded_at DESC, d.entity_id DESC`.execute(db);
  return found.rows.map((r) => ({
    ...r,
    entity_id: Number(r.entity_id),
    counts_as_expert: Boolean(r.counts_as_expert),
    source_said_expert: Boolean(r.source_said_expert),
    of_record: Boolean(r.of_record),
    upload_id: r.upload_id === null ? null : Number(r.upload_id),
  }));
}

/**
 * What is wrong with this sample, in the words a volunteer can act on.
 *
 * Read through `sample_qc_finding`, the roll-up the listings' chips and
 * printability both read (schema/130, beeline-2c3.29), so this page cannot
 * disagree with the chip that sent someone here. A finding keyed to one
 * specimen keeps its specimen, because "which of my 2,252 is it" is the first
 * question that finding raises.
 */
export async function recordFindings(db: Kysely<Database>, sampleId: number): Promise<RecordFinding[]> {
  const found = await sql<RecordFinding>`
    SELECT f.rule_name, f.details, f.detail_taxon_name, f.detail_taxon_rank, r.severity, f.specimen_id, sp.field_number,
           r.severity = 'blocking' AND NOT EXISTS (SELECT 1 FROM qc_rule_unwaivable u WHERE u.name = r.name) AS waivable
    FROM sample_qc_finding f
    JOIN qc_rule r ON r.name = f.rule_name
    LEFT JOIN specimen sp ON sp.entity_id = f.specimen_id
    WHERE f.sample_id = ${sampleId}
    ORDER BY r.severity, f.rule_name`.execute(db);
  return found.rows.map((r) => ({ ...r, specimen_id: num(r.specimen_id), waivable: r.waivable === true }));
}

/**
 * The staff decisions over this sample's flags: the hold that stands, if
 * any, and every waiver, with whether each still applies. A waived finding
 * is not among recordFindings, so this is where the page shows it.
 */
export async function recordQcDecisions(
  db: Kysely<Database>,
  sampleId: number,
): Promise<{ hold: RecordHold | null; waivers: RecordWaiver[] }> {
  const [hold, waivers] = await Promise.all([
    sql<RecordHold>`
      SELECT h.reason, p.display_name AS held_by
      FROM sample_hold h LEFT JOIN person p ON p.entity_id = h.held_by
      WHERE h.sample_id = ${sampleId}`.execute(db),
    // In force exactly when sample_qc_finding leaves the finding out
    // (schema/130): the applier found the flag saying what was waived, and
    // the flag is waivable.
    sql<RecordWaiver>`
      SELECT w.rule_name, w.finding, w.reason, p.display_name AS waived_by,
             w.in_force AND NOT EXISTS (SELECT 1 FROM qc_rule_unwaivable u WHERE u.name = w.rule_name) AS in_force
      FROM sample_qc_waiver w LEFT JOIN person p ON p.entity_id = w.waived_by
      WHERE w.sample_id = ${sampleId}
      ORDER BY w.rule_name`.execute(db),
  ]);
  return {
    hold: hold.rows[0] ?? null,
    waivers: waivers.rows.map((w) => ({ ...w, in_force: w.in_force === true })),
  };
}

export interface SampleSpecimenPage {
  rows: SampleSpecimenRow[];
  total: number;
  page: number;
  pages: number;
}

/**
 * The sample's specimens, with each one's determination of record — the
 * conclusion here, because the argument is on the specimen's own page.
 * Paged: the flagship trap sample holds 2,252.
 */
export async function listSampleSpecimens(
  db: Kysely<Database>,
  sampleId: number,
  page: number,
): Promise<SampleSpecimenPage> {
  const counted = await db
    .selectFrom("specimen")
    .where("sample_id", "=", sampleId)
    .select(({ fn }) => fn.countAll().as("n"))
    .executeTakeFirst();
  const total = Number(counted?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / SPECIMEN_PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pages);
  const rows = await db
    .selectFrom("specimen as sp")
    .leftJoin("determination_of_record as d", "d.specimen_id", "sp.entity_id")
    .leftJoin("animal as an", "an.entity_id", "d.animal_id")
    .leftJoin("person as det", "det.entity_id", "d.determiner_id")
    .where("sp.sample_id", "=", sampleId)
    .leftJoin(
      (eb) =>
        eb
          .selectFrom("specimen_label")
          // A canceled reprint says nothing about the label on the pin: the
          // request it took is waiting again, and the label before it stands.
          .where((w) => w.not(w.and([w("reprint", "=", true), w("state", "=", "canceled")])))
          // A label going to someone other than the collector is on its way to
          // that person, so it says nothing about the collector's envelope.
          .where(
            sql<boolean>`NOT EXISTS (SELECT 1 FROM printed_label_recipient lr WHERE lr.specimen_id = specimen_label.specimen_id AND lr.print_run_id = specimen_label.print_run_id)`,
          )
          .select(["specimen_id", "state", "prepared_at", "printed_at", "mailed_at"])
          .select(sql<number>`row_number() OVER (PARTITION BY specimen_id ORDER BY prepared_at DESC, print_run_id DESC)`.as("rn"))
          .as("lbl"),
      (join) => join.onRef("lbl.specimen_id", "=", "sp.entity_id").on("lbl.rn", "=", 1),
    )
    .select([
      "sp.entity_id as specimen_id",
      "sp.specimen_number",
      "sp.field_number",
      "lbl.state as label_state",
      // The date the volunteer is told: mailed, else printed, else prepared.
      // Deliberately not approved_at or canceled_at — approval is the
      // printer's step and means nothing to someone waiting on an envelope,
      // so a prepared or approved run both read "Printing — prepared <date>",
      // and a canceled one carries no date at all (views/record.tsx).
      sql<Date | null>`coalesce(lbl.mailed_at, lbl.printed_at, lbl.prepared_at)`.as("label_at"),
      sql<boolean>`EXISTS (SELECT 1 FROM pending_reprint pr WHERE pr.specimen_id = sp.entity_id)`.as("reprint_requested"),
      // The latest waiting request decides, whoever it goes to: one to the
      // collector gives '' (turned back into NULL), which stops the older
      // label's recipient being named. Only without a waiting request does
      // the latest label of an unmailed run name its recipient.
      sql<string | null>`nullif(coalesce(
        (SELECT CASE WHEN EXISTS (SELECT 1 FROM sample_primary_collector pc WHERE pc.sample_id = sp.sample_id AND pc.person_id = pr.send_to_person_id)
                     THEN '' ELSE rcp.display_name END
         FROM pending_reprint pr
         JOIN person rcp ON rcp.entity_id = pr.send_to_person_id
         WHERE pr.specimen_id = sp.entity_id
         ORDER BY pr.requested_at DESC, pr.reprint_request_id DESC LIMIT 1),
        (SELECT rcp.display_name
         FROM printed_label_recipient lr
         JOIN print_run lrr ON lrr.entity_id = lr.print_run_id
         JOIN person rcp ON rcp.entity_id = lr.recipient_person_id
         WHERE lr.specimen_id = sp.entity_id AND lrr.canceled_at IS NULL AND lrr.mailed_at IS NULL
         ORDER BY lrr.prepared_at DESC, lr.print_run_id DESC LIMIT 1)), '')`.as("reprint_to"),
      sql<string | null>`(SELECT qp.display_name FROM pending_reprint_queue pq JOIN person qp ON qp.entity_id = pq.queue_person_id
                         WHERE pq.specimen_id = sp.entity_id LIMIT 1)`.as("reprint_queue"),
      sql<boolean>`EXISTS (SELECT 1 FROM specimen_from_request fr WHERE fr.specimen_id = sp.entity_id)`.as("from_request"),
      "an.rank",
      "an.scientific_name",
      "an.authorship",
      "d.qualifier",
      "d.sex",
      "d.counts_as_expert",
      sql<string | null>`coalesce(det.display_name, d.determiner_name)`.as("determiner"),
    ])
    .orderBy("sp.specimen_number")
    .limit(SPECIMEN_PAGE_SIZE)
    .offset((current - 1) * SPECIMEN_PAGE_SIZE)
    .execute();
  return {
    rows: (rows as unknown as SampleSpecimenRow[]).map((r) => ({
      ...r,
      specimen_id: Number(r.specimen_id),
      specimen_number: Number(r.specimen_number),
      reprint_requested: Boolean(r.reprint_requested),
      from_request: Boolean(r.from_request),
      counts_as_expert: r.counts_as_expert === null ? null : Boolean(r.counts_as_expert),
    })),
    total,
    page: current,
    pages,
  };
}

/** `?page=` on a record page — the same bounded parse the listings make. */
export function parsePage(raw: string | undefined): number {
  const page = Number.parseInt(raw ?? "1", 10);
  return Number.isFinite(page) && page >= 1 ? Math.min(page, 10_000) : 1;
}

/** The canonical URLs. Written once so nothing composes them by hand. */
export const sampleHref = (sampleId: number, page = 1) =>
  page > 1 ? `/samples/${sampleId}?page=${page}` : `/samples/${sampleId}`;
export const specimenHref = (specimenId: number) => `/specimens/${specimenId}`;

/**
 * A sample's reference and how many samples stand on it now (a reference is the
 * state query's, so the recorder and the page cannot disagree), or undefined
 * where the sample has no primary collector. See the comments in the statement.
 */
export async function sampleReference(
  db: Kysely<Database>,
  sampleId: number,
): Promise<{ collector: string | null; sample_number: string; date_start: string; n: number } | undefined> {
  // The sample's reference and how many samples stand on it, in one statement, so that a concurrent edit cannot
  // move the reference between a read of it and a count of it. The reference is the recorder's own definition
  // (personRefSql, the one the state query and tripleCountSql use). The store narrows to the samples with this
  // sample's number and start date first, then names only their collectors and counts name uniqueness only for
  // theirs, so a page does not name every person (17.8 ms, then 14.1 ms, against 2.6 ms for a plain join,
  // measured on the backup of 2 December 2026).
  const found = await sql<{ collector: string | null; sample_number: string; date_start: string; n: number }>`
      WITH same AS (
        SELECT o.entity_id, o.sample_number, o.date_start
        FROM sample o
        JOIN sample m ON m.sample_number = o.sample_number AND m.date_start = o.date_start
        WHERE m.entity_id = ${sql.lit(Math.trunc(sampleId))}),
      ${sql.raw(personRefSql("SELECT pc.person_id FROM same JOIN sample_primary_collector pc ON pc.sample_id = same.entity_id"))},
      refs AS (
        SELECT same.entity_id, same.sample_number, same.date_start, pr.ref
        FROM same
        JOIN sample_primary_collector pc ON pc.sample_id = same.entity_id
        JOIN person_ref pr ON pr.entity_id = pc.person_id)
      SELECT me.ref AS collector, me.sample_number, CAST(me.date_start AS VARCHAR) AS date_start,
             CASE WHEN me.ref IS NULL THEN 1 ELSE (SELECT count(*) FROM refs o WHERE o.ref = me.ref) END AS n
      FROM refs me
      WHERE me.entity_id = ${sql.lit(Math.trunc(sampleId))}`.execute(db);
  return found.rows[0];
}

/**
 * What happened to this sample, newest first (beeline-ewl). Its entries are
 * found by its id in this store, and what was filed before entries carried
 * ids is joined to them by reference — collector as the overlay names them,
 * number, start date (sampleHistory, beeline-zytd). An unreadable log answers
 * empty rather than taking the page down: the log records the store, it does
 * not gate it.
 */
export async function sampleChangeHistory(
  db: Kysely<Database>,
  changesPath: string,
  sampleId: number,
): Promise<SampleChange[]> {
  try {
    const found = await sampleReference(db, sampleId);
    // A sample with no reference, or with no primary collector, is read by its id alone: what was filed with its id
    // is still its own, and nothing is shared that has no reference.
    const row =
      found !== undefined && found.collector !== null
        ? found
        : (
            await sql<{ collector: null; sample_number: string; date_start: string }>`
              SELECT NULL AS collector, s.sample_number, CAST(s.date_start AS VARCHAR) AS date_start
              FROM sample s WHERE s.entity_id = ${sql.lit(Math.trunc(sampleId))}`.execute(db)
          ).rows[0];
    if (row === undefined) return [];
    const origin = await sql<{ identity: string }>`${sql.raw(STORE_IDENTITY_SQL)}`.execute(db);
    const siblings = found !== undefined && found.collector !== null ? Number(found.n) : 1;
    return await readSampleHistory(
      kyselyReader(db),
      changesPath,
      {
        store: String(origin.rows[0]?.identity ?? ""),
        id: String(Math.trunc(sampleId)),
        collector: row.collector,
        sample_number: row.sample_number,
        date_start: String(row.date_start),
      },
      siblings > 1,
    );
  } catch (err) {
    console.warn(`could not read the sample change log: ${(err as Error).message}`);
    return [];
  }
}

/**
 * A finding's details quote the values it is about — a locality too long
 * for a label, a point outside its state — so on a sample whose location is
 * withheld the rule and its advice stay and the quotation goes.
 */
export function visibleFindings(findings: RecordFinding[], sample: SampleDetail): RecordFinding[] {
  return sample.location_withheld ? findings.map((f) => ({ ...f, details: null })) : findings;
}

/**
 * The history of where a sample was is part of where it was. Where the
 * location is withheld, the entries that say where go, and so does the reason
 * on every entry that stays: a note written for one change can say where the
 * sample was (staff's coordinate corrections record theirs on the county and
 * elevation entries too, and a change to the locality and the protocol made
 * together shares one reason). A blank reason is shown as no reason.
 */
export function visibleHistory(changes: SampleChange[], sample: SampleDetail): SampleChange[] {
  if (!sample.location_withheld) return changes;
  // A staff note on a hold or waiver can say where, as an override's can.
  const hidden = new Set<string>(["location", "location_source", "locality", "hold", "waivers"]);
  if (sample.geoprivacy === "private" || sample.taxon_geoprivacy === "private") hidden.add("county");
  return changes.filter((c) => !hidden.has(c.field)).map((c) => ({ ...c, reason: "" }));
}

/**
 * A note on a request for additional specimens is free text, which can say
 * where the bottle was set, so where the location is withheld it goes, as a
 * hold's note does (CodeRabbit on beeline-3vs.10).
 */
export function visibleAdditional(additional: SampleAdditionalRecord, sample: SampleDetail): SampleAdditionalRecord {
  if (!sample.location_withheld) return additional;
  return { ...additional, requests: additional.requests.map((r) => ({ ...r, note: null })) };
}

/** What a record page needs of the store: the database, and the log the history is read from. */
export interface RecordDeps {
  db: Kysely<Database>;
  /** The sample change log (`samplePaths.log`). */
  changesPath: string;
}

/** Everything the sample page shows about one sample to one reader. */
export interface SampleRecord {
  sample: SampleDetail;
  /** The sample's findings, their quoted details gone where the location is withheld. */
  findings: RecordFinding[];
  hold: RecordHold | null;
  waivers: RecordWaiver[];
  /** One page of the sample's specimens. */
  specimens: SampleSpecimenPage;
  /** The sample's history, without the entries that would say where it was where the location is withheld. */
  history: SampleChange[];
  /** Its requests for additional specimens and its number of specimens as shown (beeline-3vs.10), their notes gone where the location is withheld. */
  additional: SampleAdditionalRecord;
}

/**
 * The sample page's contents, gathered in one place so that the page and the
 * API show the same record and apply the same withholding: the sample as the
 * reader may see it, then its findings, hold, waivers, specimens and history
 * with `visibleFindings` and `visibleHistory` applied. Null when there is no
 * such sample; a sample is never withheld whole, only its location is.
 */
export async function gatherSample(
  deps: RecordDeps,
  sampleId: number,
  personId: number,
  reader: Reader,
  specimenPage: number,
): Promise<SampleRecord | null> {
  const sample = await loadSample(deps.db, sampleId, personId, reader);
  if (sample === null) return null;
  const [findings, decisions, specimens, history, additional] = await Promise.all([
    recordFindings(deps.db, sample.sample_id).then((f) => visibleFindings(f, sample)),
    recordQcDecisions(deps.db, sample.sample_id),
    listSampleSpecimens(deps.db, sample.sample_id, specimenPage),
    sampleChangeHistory(deps.db, deps.changesPath, sample.sample_id).then((h) => visibleHistory(h, sample)),
    loadSampleAdditional(deps.db, sample.sample_id, { total: sample.specimen_total, pending: sample.specimens_pending }).then((a) =>
      visibleAdditional(a, sample),
    ),
  ]);
  return { sample, findings, hold: decisions.hold, waivers: decisions.waivers, specimens, history, additional };
}

/** Everything the specimen page shows about one specimen to one reader. */
export interface SpecimenRecord {
  specimen: SpecimenDetail;
  /** The determination history, newest first. */
  events: DeterminationEvent[];
  /** The sample's findings, as {@link SampleRecord} has them. */
  findings: RecordFinding[];
  labels: SpecimenLabelRow[];
  reprint: SpecimenReprint;
  /** The photos on iNaturalist of observations that link to the specimen, oldest observation first. */
  photos: SpecimenObservationPhotos[];
}

/** A point and the radius in metres it is said to be good to, null where nobody said. */
interface StatedPoint {
  latitude: number;
  longitude: number;
  accuracy_m: number | null;
}

/**
 * The metres between an observation's point and the sample's where the two disagree, else null (beeline-l58q.6). They
 * disagree when they are more than 100 m apart, the distance sample_location_label_diverged (schema/175) uses, and
 * further apart than the two stated accuracies together. The second test matters: on 2027-01-02, 229 of the 434
 * comparable observations of active seasons were over 100 m away, and 178 of those stated a circle wide enough to hold
 * the sample's point.
 */
export function pointsDisagree(observation: StatedPoint, sample: StatedPoint): number | null {
  const metres = distanceMetres(observation, sample);
  return metres > 100 && metres > (observation.accuracy_m ?? 0) + (sample.accuracy_m ?? 0) ? metres : null;
}

/**
 * The observations that link to one specimen (specimen_observation_link, beeline-l58q) with their photos, oldest
 * observation first, shown whatever the photos' licence (Peter, 2026-12-12). The stored link table is read
 * for the one specimen; the matching is refreshed by the fetch and the nightly (src/refresh-specimen-observations.ts),
 * so a link can lag a day. Each says where its date or its point disagrees with the sample's (beeline-l58q.6).
 */
export async function specimenPhotos(
  db: Kysely<Database>,
  specimenId: number,
  sample: Pick<SampleDetail, "date_start" | "date_end" | "latitude" | "longitude" | "coordinate_uncertainty_m">,
): Promise<SpecimenObservationPhotos[]> {
  const found = await sql<{
    inat_id: bigint;
    url: string | null;
    attribution: string | null;
    matched_by: string;
    taxon_name: string | null;
    taxon_rank: string | null;
    observed_on: Date | null;
    latitude: number | null;
    longitude: number | null;
    positional_accuracy: number | null;
  }>`
    SELECT DISTINCT o.inat_id, p.url, p.attribution, l.matched_by, o.observed_on, p.id AS photo_id, o.taxon_name, o.taxon_rank,
           o.latitude, o.longitude, o.positional_accuracy
    FROM specimen_observation_link l
    JOIN specimen_observation o ON o.inat_id = l.inat_id AND o.field_id = l.field_id
    CROSS JOIN unnest(o.photos) AS u(p)
    WHERE l.specimen_id = ${specimenId}
    ORDER BY o.observed_on, o.inat_id, p.id`.execute(db);
  const byObservation = new Map<number, SpecimenObservationPhotos>();
  for (const r of found.rows) {
    const id = Number(r.inat_id);
    const group: SpecimenObservationPhotos = byObservation.get(id) ?? {
      inat_id: id,
      photos: [],
      credits: [],
      by_other: r.matched_by === "atlas",
      taxon: r.taxon_name === null ? null : { name: r.taxon_name, rank: r.taxon_rank ?? "" },
      other_date: r.observed_on !== null && (r.observed_on < sample.date_start || r.observed_on > sample.date_end) ? r.observed_on : null,
      other_point: otherPoint(r, sample),
    };
    // A photo with no address cannot be shown or linked, so it is skipped, and its credit with it.
    if (r.url === null || r.url === "") continue;
    group.photos.push(r.url);
    if (r.attribution !== null && r.attribution !== "" && !group.credits.includes(r.attribution)) group.credits.push(r.attribution);
    byObservation.set(id, group);
  }
  return [...byObservation.values()].filter((g) => g.photos.length > 0);
}

/** The observation's point where it disagrees with the sample's; null where they agree, or either has none. */
function otherPoint(
  observation: { latitude: number | null; longitude: number | null; positional_accuracy: number | null },
  sample: Pick<SampleDetail, "latitude" | "longitude" | "coordinate_uncertainty_m">,
): SpecimenObservationPhotos["other_point"] {
  if (observation.latitude === null || observation.longitude === null || sample.latitude === null || sample.longitude === null) return null;
  const at = { latitude: Number(observation.latitude), longitude: Number(observation.longitude) };
  const distance_m = pointsDisagree(
    { ...at, accuracy_m: observation.positional_accuracy },
    { latitude: sample.latitude, longitude: sample.longitude, accuracy_m: sample.coordinate_uncertainty_m },
  );
  return distance_m === null ? null : { ...at, distance_m };
}

/** One of the specimen's labels drawn as an SVG, with the label it was drawn from. */
export interface LabelPicture {
  svg: string;
  /** The label's own row, for the caption (its run's title) and for whether its run has printed yet. */
  label: SpecimenLabelRow;
  printed: boolean;
  /** This is the label {@link currentLabel} returns: the newest on a run that was not canceled. */
  current: boolean;
}

/** The most recent label on a run that was not canceled: `labels` is newest first. */
export function currentLabel(labels: readonly SpecimenLabelRow[]): SpecimenLabelRow | undefined {
  return labels.find((l) => l.state !== "canceled" && l.texts !== null);
}

/** The specimen page's contents, gathered as {@link gatherSample} gathers the sample's. */
export async function gatherSpecimen(
  deps: RecordDeps,
  specimenId: number,
  personId: number,
  reader: Reader,
): Promise<SpecimenRecord | null> {
  const specimen = await loadSpecimen(deps.db, specimenId, personId, reader);
  if (specimen === null) return null;
  const [events, findings, labels, reprint, photos] = await Promise.all([
    determinationHistory(deps.db, specimen.specimen_id),
    recordFindings(deps.db, specimen.sample.sample_id).then((f) => visibleFindings(f, specimen.sample)),
    specimenLabels(deps.db, specimen.specimen_id),
    specimenReprint(deps.db, specimen.specimen_id, personId),
    // A photo of a pinned bee often shows its label, which prints the coordinates and locality, so where the
    // sample's location is withheld from this reader the photos are not even read.
    specimen.sample.location_withheld ? Promise.resolve([]) : specimenPhotos(deps.db, specimen.specimen_id, specimen.sample),
  ]);
  return { specimen, events, findings, labels, reprint, photos };
}
