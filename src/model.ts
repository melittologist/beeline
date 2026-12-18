/**
 * Hand-written Kysely types mirroring schema/*.sql — the schema is the .sql
 * files; this file follows them. Tables first, then the derived views
 * (read-only: never insert into a view type).
 */
import type { ColumnType, Generated } from "kysely";
import type { LocalityBasis } from "./locality-rule.js";

/** BIGINT columns: DuckDB returns bigint; number is accepted on write. */
type BigIntCol = ColumnType<bigint, bigint | number, bigint | number>;
/** TIMESTAMPTZ with DEFAULT now(). */
type Timestamped = ColumnType<Date, Date | string | undefined, Date | string>;
/** A timestamp the writer must give: the column has no default (schema/178's `changed_at`). */
type RequiredTimestamp = ColumnType<Date, Date | string, Date | string>;

// schema/010_people_atlases.sql

/** A member atlas, or the umbrella program itself with no atlas (beeline-lcl). */
export type MembershipKind = "atlas" | "program";
/**
 * The program-itself answer, wherever it is spelled rather than typed: the
 * overlay's `home_atlas` value, the roster's select, the listings' member
 * filter. One constant because those three have to agree.
 */
export const PROGRAM_MEMBERSHIP: MembershipKind = "program";

export interface PersonTable {
  entity_id: Generated<number>;
  display_name: string;
  given_name: string | null;
  family_name: string | null;
  label_name: string | null;
}

export interface InatAccountTable {
  person_id: number;
  inat_user_id: BigIntCol;
  login: string;
}

export interface PersonOrcidTable {
  person_id: number;
  orcid: string;
}

/** What iNaturalist reports an account has connected (beeline-yaaj). */
export interface InatUserOrcidTable {
  inat_user_id: BigIntCol;
  orcid: string;
  fetched_at: Generated<Date>;
}

export type OrcidSource = "inaturalist" | "staff";

/** schema/103: the iD that credits a person downstream — iNaturalist's, else staff's. */
export interface PersonOrcidOfRecordView {
  person_id: number;
  orcid: string;
  source: OrcidSource;
}

export interface PersonOrcidSharedView {
  orcid: string;
  person_id: number;
  source: OrcidSource;
}

/** Absent = never asked; 'program' = asked, and no member atlas applies. */
/** schema/010: the program a person belongs to — an atlas, or Master Melittology (MM). Absent = nobody has asked. */
export interface PersonMembershipTable {
  person_id: number;
  program_id: number;
}

export interface PersonAdminTable {
  person_id: number;
  granted_at: Generated<Date>;
  granted_by: string | null;
}

/** schema/014: a registration in Ideal Logic as the nightly job last saw it. No email address, no home address: those are never stored. */
export interface IdealLogicRegistrantTable {
  ideal_logic_id: string;
  given_name: string;
  family_name: string;
  /** Program codes joined with semicolons, or null where the registrant named none. */
  atlases: string | null;
  inat_handle: string | null;
  first_seen_at: Generated<Date>;
  last_seen_at: Generated<Date>;
}

/** schema/014: a keyed fingerprint of a registration's email address, never the address. */
export interface IdealLogicEmailFingerprintTable {
  ideal_logic_id: string;
  fingerprint: string;
}

/** schema/182: the registrations that existed when the announcements step first ran. */
export interface AnnouncementBaselineTable {
  ideal_logic_id: string;
  fingerprint: string;
}

/** schema/182: each registration the announcements step has acted on. */
export interface AnnouncementAdditionTable {
  ideal_logic_id: string;
  fingerprint: string;
  outcome: "added" | "refused";
  decided_at: Generated<Date>;
}

/** schema/184: one sheet of labels old Beeline saved as a PDF. */
export interface OldLabelSheetTable {
  sha256: string;
  file_name: string;
  drive_file_id: string | null;
  made_at: Date;
  kind: "labels" | "regenerated" | "warnings" | "uploaded" | "pulled" | "unknown";
  layout: "location_with_coordinates" | "six_fields";
  source_file_id: string;
  loaded_at: Generated<Date>;
  reference: string | null;
}

/** schema/184: one label on such a sheet, as printed. */
export interface OldPrintedLabelTable {
  sheet_sha256: string;
  page: number;
  cell: number;
  location_text: string;
  coordinates_text: string;
  date_text: string;
  collector_text: string;
  method_text: string;
  number_text: string;
}

/** schema/184: which old record a label was printed for. Append-only. */
export interface OldPrintedLabelLinkTable {
  sheet_sha256: string;
  page: number;
  cell: number;
  linked_at: Generated<Date>;
  legacy_id: string | null;
  matched_by: string;
  inat_user_id: BigIntCol | null;
  matched_value: "raw" | "correction_base" | "correction_new" | "printed_file" | null;
}

/** schema/184: one extraction loaded. */
export interface OldLabelBatchTable {
  labels_file_id: string;
  sheets_file_id: string | null;
  extraction_id: string;
  sheets_in_file: number;
  sheets_loaded: number;
  loaded_at: Generated<Date>;
  reference: string | null;
}

/** schema/184: the row each label is read by. */
export interface OldLabelLinkCurrentView {
  sheet_sha256: string;
  page: number;
  cell: number;
  legacy_id: string | null;
  matched_by: string;
  inat_user_id: BigIntCol | null;
  matched_value: "raw" | "correction_base" | "correction_new" | "printed_file" | null;
  linked_at: Date;
}

/** ingest/promote-legacy.sql: a label with a link to an old record, reached to the specimen. */
export interface OldLabelSpecimenView {
  sheet_sha256: string;
  page: number;
  cell: number;
  legacy_id: string;
  matched_by: string;
  matched_value: "raw" | "correction_base" | "correction_new" | "printed_file" | null;
  printed_number: string;
  specimen_id: number;
  second_print: boolean;
  current_number: string | null;
  number_differs: boolean;
}

export type RegistrationEvidence = "register_email" | "handle" | "sign_in_email" | "staff";

/** schema/014: a decision about which registration is a person's; the latest per person is the answer. */
export interface PersonRegistrationEventTable {
  entity_id: Generated<number>;
  person_id: number;
  /** Null unlinks the person. */
  ideal_logic_id: string | null;
  evidence: RegistrationEvidence;
  decided_by: string;
  decided_at: Generated<Date>;
  reference: string | null;
}

/** schema/104: the registration each person is linked to now. */
export interface PersonRegistrationView {
  person_id: number;
  ideal_logic_id: string;
  evidence: RegistrationEvidence;
  decided_by: string;
  decided_at: Date;
}

/** What is done with a person's printed labels: mailed (the default) or kept in the lab. */
export type MailingInstruction = "mail" | "keep_in_lab";

/** schema/014: a decision about whether a person's labels are mailed; the latest per person is the answer. */
export interface PersonMailingEventTable {
  entity_id: Generated<number>;
  person_id: number;
  instruction: MailingInstruction;
  decided_by: string;
  decided_at: Generated<Date>;
  reference: string | null;
}

/** schema/109: staff marking a person as an expert determiner for a node of the tree or for every name, or taking the mark away; for each person and node the latest decides. */
export interface PersonExpertEventTable {
  entity_id: Generated<number>;
  person_id: number;
  is_expert: boolean;
  decided_by: string;
  decided_at: Generated<Date>;
  reason: string | null;
  reference: string | null;
  /** The node the mark covers with everything filed under it; null covers every name. */
  animal_id: number | null;
}

/** schema/109: the live expert marks, one per person and node (animal_id null for every name). */
export interface ExpertDeterminerView {
  person_id: number;
  animal_id: number | null;
  decided_by: string;
  decided_at: Date;
  reason: string | null;
  reference: string | null;
}

/** schema/109: every node each live node mark covers; kept level with expert_coverage_rule by src/expert-coverage.ts. */
export interface ExpertCoverageTable {
  person_id: number;
  animal_id: number;
}

/** schema/181: the definition of expert_coverage. */
export interface ExpertCoverageRuleView {
  person_id: number;
  animal_id: number;
}

/** schema/181: where expert_coverage and its definition differ. */
export interface ExpertCoverageStaleView {
  person_id: number;
  animal_id: number;
  problem: "missing" | "extra";
}

/** schema/109: the names a determiner is written under, copied from ingest/determiner-aliases.csv (src/determiner-aliases.ts). */
export interface DeterminerAliasTable {
  alias_key: string;
  alias: string;
  person: string;
  person_id: number | null;
  released: boolean;
}

/** schema/109: determination with is_expert under the name source_said_expert and nothing judged. */
export interface DeterminationBySourceView extends Omit<DeterminationTable, "is_expert" | "entity_id"> {
  entity_id: number;
  source_said_expert: boolean;
}

/**
 * schema/109: a determination with both readings of "expert" and no column named is_expert, so a reader chooses:
 * counts_as_expert (staff's marks, beeline-jwjf) or source_said_expert (determination.is_expert as stored).
 */
export interface DeterminationJudgedView extends Omit<DeterminationTable, "is_expert" | "entity_id"> {
  entity_id: number;
  source_said_expert: boolean;
  /** determiner_id, or the person the alias table binds the written name to (schema/109). */
  determiner_person_id: number | null;
  counts_as_expert: boolean;
  /** The old Beeline's volunteer-field name beside an expert-field one: first in the one order of a specimen's determinations (schema/109). */
  outranked: boolean;
}

/** schema/105: the people whose labels are not mailed, from their latest decision. */
export interface PersonMailingInstructionView {
  person_id: number;
  instruction: MailingInstruction;
  decided_by: string;
  decided_at: Date;
}

export interface PersonDelegateTable {
  person_id: number;
  acts_for_id: number;
  granted_at: Generated<Date>;
  granted_by: string | null;
}

/** schema/010: the numbers of a shared iNaturalist login that belong to one person (GitHub #472). */
export interface SharedLoginNumberRangeTable {
  person_id: number;
  inat_user_id: BigIntCol;
  number_from: number;
  number_to: number | null;
  granted_by: string | null;
}

/** schema/010: a program — each atlas, Master Melittology, the BLM surveys (beeline-7c1). */
/** schema/010: a program people take part in. The ones atlas_region assigns states to are the atlases; nothing names that as a kind. */
export interface ProgramTable {
  entity_id: Generated<number>;
  code: string;
  name: string;
}

/** schema/010: how a program is abbreviated wherever a person reads it; its code where they agree (beeline-uiar). */
export interface ProgramAbbreviationTable {
  program_id: number;
  abbreviation: string;
}

/** schema/010: who leads a program — responsibility, never access (beeline-7c1). */
export interface ProgramLeadTable {
  program_id: number;
  person_id: number;
  granted_at: Generated<Date>;
  granted_by: string | null;
}

/** Atlases that print their own labels; a row is the flag. Empty today. */
export interface AtlasPrintingTable {
  atlas_id: number;
}

/** Null atlas_id = a region no member atlas covers, which is an answer. */
export interface AtlasRegionTable {
  state_province: string;
  country: string;
  atlas_id: number | null;
  /** The region's iNat place — the only route from an observation to a state. */
  inat_place_id: BigIntCol | null;
}

// schema/065_places.sql

export interface InatPlaceTable {
  inat_place_id: BigIntCol;
  name: string;
  /** 0 country, 10 state/province, 20 county; null for the ecoregions and
   *  user-drawn places that make up most of an observation's place_ids. */
  admin_level: number | null;
  ancestor_place_ids: BigIntCol[] | null;
  fetched_at: Generated<Date>;
}

/** Place ids iNat was asked for and did not return: merged or deleted
 *  upstream while an observation still names them. Subtracted from
 *  inat_place_uncached so the fetcher stops re-asking (beeline-0oj). */
export interface InatPlaceAbsentTable {
  inat_place_id: BigIntCol;
  asked_at: Generated<Date>;
}

// schema/066_inat_taxa.sql, schema/112_views_inat_taxon.sql (beeline-rfkj.1)

/** An iNaturalist taxon the store has referred to, as last read from the API. */
export interface InatTaxonTable {
  inat_taxon_id: BigIntCol;
  name: string;
  /** As iNaturalist writes it: species, subspecies, variety, genus, section... */
  rank: string;
  rank_level: number;
  /** Stale on a retired taxon; null only for Life. */
  parent_id: BigIntCol | null;
  is_active: boolean;
  /** iNaturalist's preferred English name for Oregon. */
  preferred_common_name: string | null;
  fetched_at: Generated<Date>;
}

/** A taxon's lineage, itself included at depth 0. */
export interface InatTaxonAncestorTable {
  inat_taxon_id: BigIntCol;
  ancestor_id: BigIntCol;
  depth: number;
}

/** What replaced a retired taxon; a split is several rows. */
export interface InatTaxonReplacementTable {
  retired_taxon_id: BigIntCol;
  replacement_taxon_id: BigIntCol;
}

/** Taxon ids iNaturalist was asked for and did not return. */
export interface InatTaxonAbsentTable {
  inat_taxon_id: BigIntCol;
  asked_at: Generated<Date>;
}

/** Taxa that, as an observation's taxon, mean it names no floral host (Homo sapiens, a user's flag; beeline-rfkj.11). */
export interface InatTaxonNotAHostTable {
  inat_taxon_id: BigIntCol;
  name: string;
  reason: string;
}

/** Absent verdicts from the last 30 days, the ones that still count. */
export interface InatTaxonKnownAbsentView {
  inat_taxon_id: BigIntCol;
}

/** Taxa something refers to that the cache has not read and iNaturalist has not refused. */
export interface InatTaxonUncachedView {
  inat_taxon_id: BigIntCol;
}

/** Stored replacements of retired taxa that are due to be read again. */
export interface InatTaxonRecheckView {
  inat_taxon_id: BigIntCol;
}

/** The stalest thirtieth of the stored taxa, due to be read again. */
export interface InatTaxonStalestView {
  inat_taxon_id: BigIntCol;
}

// schema/067_plant_list.sql, schema/111_views_plant_list.sql (beeline-rfkj.2)

/** A plant list kept in git and loaded into the store. */
export interface PlantListTable {
  list_key: string;
  source_file: string;
  content_hash: string;
  loaded_at: Generated<Date>;
}

/** One row of a plant list as the file wrote it; an empty cell is null. */
export interface PlantListEntryTable {
  list_key: string;
  scientific_name: string;
  rank: string | null;
  family: string | null;
  synonym: string | null;
  common_name: string | null;
}

/** A word or phrase that keeps a capital, or a possessive that loses it, when common names are set in sentence case (ingest/plant-proper-nouns.csv). */
export interface PlantProperNounTable {
  word: string;
  treatment: "keep" | "lower";
  reason: string;
}

/** A common name that is set in sentence case: iNaturalist's, and the plant list's. */
export interface PlantNameToSetView {
  name: string;
}

/** A common name of plant_name_to_set in sentence case, proper nouns kept. */
export interface PlantNameSentenceCaseView {
  name: string;
  common_name: string;
}

/** iNaturalist's preferred common name of a taxon in sentence case, proper nouns kept. */
export interface PlantInatCommonNameView {
  inat_taxon_id: BigIntCol;
  common_name: string;
}

/** A question put to iNaturalist's taxa search for a normalised name at an expected rank. */
export interface PlantNameLookupTable {
  name_key: string;
  expected_rank: string;
  total_results: number;
  /** Whether every page was read; false when the page cap stopped the reading with results left. */
  read_in_full: boolean;
  /** False when iNaturalist refused the query (a 400, 414 or 422); asked again after 30 days. */
  answered: Generated<boolean>;
  looked_up_at: Generated<Date>;
}

/** A taxon iNaturalist returned for a lookup, as returned. */
export interface PlantNameLookupHitTable {
  name_key: string;
  expected_rank: string;
  inat_taxon_id: BigIntCol;
  name: string;
  rank: string;
  is_active: boolean;
  matched_term: string;
}

/** What a retired hit was replaced by, as the lookup's answer said. */
export interface PlantNameLookupHitReplacementTable {
  name_key: string;
  expected_rank: string;
  inat_taxon_id: BigIntCol;
  replacement_taxon_id: BigIntCol;
}

/** A name to match to an iNaturalist taxon: a plant list entry's, or the host of a sample with no host id (beeline-rfkj.5). */
export interface PlantNameWantedView {
  raw_name: string;
  source: "list" | "host";
}

/** Every plant name to match or that iNaturalist matched, normalised. */
export interface PlantNameNormalView {
  raw_name: string;
  name_key: string;
}

/** Each name to match with its normalised name and the rank its shape implies: the one rule for list and host names. */
export interface PlantNameShapeView {
  raw_name: string;
  name_key: string;
  expected_rank: string;
}

export interface PlantExpectedRankView {
  expected_rank: string;
  inat_rank: string;
  /** Counts only where the name has no hit at the expected rank's own ranks. */
  fallback: boolean;
}

export interface PlantListEntryNameView {
  list_key: string;
  scientific_name: string;
  name_key: string;
  expected_rank: string;
}

export interface PlantNameUnlookedView {
  name_key: string;
  expected_rank: string;
}

export interface PlantNameHitCurrentView {
  name_key: string;
  expected_rank: string;
  hit_taxon_id: BigIntCol;
  hit_is_active: boolean;
  /** The hit's own name is the name asked for, and not only an older name of it that matched. */
  own_name: boolean;
  /** Where the hit stands for a taxon: itself, its replacements, or NULL for a retired taxon with none. */
  current_taxon_id: BigIntCol | null;
}

export type PlantNameOutcome = "not looked up" | "could not be asked" | "too many results" | "no match" | "retired, no replacement" | "matched" | "ambiguous";

export interface PlantNameResolutionView {
  name_key: string;
  expected_rank: string;
  outcome: PlantNameOutcome;
  inat_taxon_id: BigIntCol | null;
  /** For a matched name: a hit's own name gave the taxon (true), or only its matched_term did (false: an older name, or a common name). */
  by_own_name: boolean | null;
}

export interface PlantListEntryTaxonView {
  list_key: string;
  scientific_name: string;
  name_key: string;
  expected_rank: string;
  outcome: PlantNameOutcome;
  inat_taxon_id: BigIntCol | null;
}

export interface PlantListEntryUnmatchedView {
  list_key: string;
  scientific_name: string;
  listed_rank: string | null;
  expected_rank: string | null;
  outcome: PlantNameOutcome | "no name";
  synonym: string | null;
  common_name: string | null;
}

export interface PlantListTaxonSharedView {
  list_key: string;
  inat_taxon_id: BigIntCol;
  entries: BigIntCol;
  scientific_names: string;
}

/** Entries at genus rank or above whose common-name cell holds several names; they give no common name. */
export interface PlantListEntrySeveralNamesView {
  list_key: string;
  scientific_name: string;
  common_name: string;
}

export interface PlantListEntryCommonNameView {
  list_key: string;
  scientific_name: string;
  common_name: string;
}

/** A cached taxon's common name: its own list entry's, else iNaturalist's for Oregon, else the nearest coarser list entry's. */
export interface PlantTaxonCommonNameView {
  inat_taxon_id: BigIntCol;
  common_name: string;
  source: "list" | "inaturalist";
  list_entry: string | null;
  list_entry_depth: number | null;
}

/** A copy of plant_taxon_common_name, refreshed after what changes it (schema/068). */
export interface PlantCommonNameCacheTable {
  inat_taxon_id: BigIntCol;
  common_name: string;
  source: "list" | "inaturalist";
  list_entry: string | null;
  list_entry_depth: number | null;
  refreshed_at: Generated<Date>;
}

/** Taxa where the copy and the view disagree (schema/115_view_plant_common_name_stale). */
export interface PlantCommonNameStaleView {
  inat_taxon_id: BigIntCol;
}

/** A cached taxon with what iNaturalist calls it today and that taxon's common name (schema/116). */
export interface InatTaxonCurrentNamedView extends InatTaxonCurrentView {
  common_name: string | null;
  common_name_source: "list" | "inaturalist" | null;
}

/** A sample's host (inat_taxon_id is the stored id), resolved to its current taxon when read (schema/116); one row for each sample whose host id is cached. */
export interface SampleHostView extends InatTaxonCurrentNamedView {
  sample_id: BigIntCol;
  /** id: the sample's own host id; name: no id, found through its host name's lookup (beeline-rfkj.5). */
  resolved_by: "id" | "name";
}

/** schema/068: the taxon each host name of a sample with no host id resolves to, copied from host_name_taxon. */
export interface HostNameTaxonCacheTable {
  host_name: string;
  inat_taxon_id: BigIntCol;
  refreshed_at: Generated<Date>;
}

/** schema/116: the definition host_name_taxon_cache copies. */
export interface HostNameTaxonView {
  host_name: string;
  inat_taxon_id: BigIntCol;
}

/** schema/116: host names where the copy and its definition part. */
export interface HostNameTaxonStaleView {
  host_name: string;
}

/** schema/116: samples with a host name and no id that a page does not read through a current vascular plant, or should be looked at, and why. */
export interface SampleHostUnresolvedView {
  sample_id: BigIntCol;
  host_name: string;
  name_key: string | null;
  expected_rank: string | null;
  /** A page reads the host through a taxon that has a current taxon. */
  read: boolean;
  /** Null only for a sample not read for a reason no rule names. */
  outcome:
    | PlantNameOutcome
    | "no name"
    | "matched by another name"
    | "not copied yet"
    | "taxon not read yet"
    | "taxon no longer current"
    | "lineage not read"
    | "not a vascular plant"
    | "other taxa had this name"
    | null;
  candidate_taxon_id: BigIntCol | null;
  /** The taxa the lookup's other exact hits stand for today, separated by '; '. */
  other_taxa: string | null;
  season: number;
  settled: boolean;
}

/** What iNaturalist has done with a stored taxon (schema/113): see inat_taxon_current. */
export type HostStanding = "current" | "replaced" | "split" | "retired" | "pending" | "absent";

/** The end of each retired taxon's chain of replacements (schema/113). */
export interface InatTaxonReplacementEndView {
  retired_taxon_id: BigIntCol;
  end_taxon_id: BigIntCol;
  end_kind: "active" | "retired" | "absent" | "unread";
}

/** A cached taxon and what iNaturalist calls it today (schema/113); resolved when read, never stored. */
export interface InatTaxonCurrentView {
  inat_taxon_id: BigIntCol;
  standing: HostStanding;
  name: string;
  rank: string;
  current_taxon_id: BigIntCol | null;
  current_name: string | null;
  current_rank: string | null;
  genus_taxon_id: BigIntCol | null;
  genus_name: string | null;
  family_taxon_id: BigIntCol | null;
  family_name: string | null;
  /** Whether the current taxon's lineage reaches Plantae (47126) and Tracheophyta (211194); null with no current taxon or no lineage. */
  is_plant: boolean | null;
  is_vascular: boolean | null;
}

// schema/012_sign_in.sql — signing in, and who has been here (beeline-4tdh)

export interface InatSignInTable {
  inat_user_id: BigIntCol;
  login: string;
  icon_url: string | null;
  created_at: Generated<Date>;
  last_login_at: Generated<Date>;
}

export interface SessionTable {
  /** SHA-256 of the cookie's value, lowercase hex; never the value (beeline-5l84). */
  id_sha256: string;
  /** Who signed in — stable across a rebuild, unlike an entity_id (beeline-ten). */
  inat_user_id: BigIntCol;
  created_at: Generated<Date>;
  last_seen_at: Generated<Date>;
}

/** A personal API key (schema/012, beeline-pnqr.1). */
/** Why an API key was revoked (schema/012); a deployed store has no CHECK, so this type is the guard. */
export type RevokedReason = "owner" | "staff" | "account_changed" | "account_gone";

export interface ApiKeyTable {
  /** SHA-256 of the key, lowercase hex; never the key. */
  key_sha256: string;
  inat_user_id: BigIntCol;
  name: string;
  /** The most the key may do; a staff key still needs its person's person_admin row. */
  scope: "read" | "edit" | "staff";
  created_at: Generated<Date>;
  expires_at: Timestamped;
  last_used_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  revoked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** Login of whoever revoked it; NULL while it works, after the nightly job, and for keys revoked before the column. */
  revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
  /** Why; NULL while it works and for keys revoked before the column. */
  revoked_reason: ColumnType<RevokedReason | null, RevokedReason | null | undefined, RevokedReason | null>;
  /** Stamped on every key of an account when it is unlinked or moved to someone else; NULL while it stays with its person. */
  account_changed_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** One request under /api/v1/ that was not a read (schema/012, beeline-pnqr.6). */
export interface ApiKeyUseTable {
  used_at: Generated<Date>;
  /** The key that made it, by api_key.key_sha256. */
  key_sha256: string;
  method: string;
  /** The route pattern, never the path. */
  route: string;
  /** The sample's id or the job's name, where the route names one. */
  subject: string | null;
  /** What the handler answered; null where none said. */
  outcome: string | null;
  /** The caller's pointer to the request behind the change; null when none was given. */
  reference: string | null;
  status: number;
}

/**
 * When somebody was last here, outliving the session that observed it —
 * destroying sessions is a normal part of auth and used to age the roster's
 * "Last seen" silently (beeline-dji).
 */
export interface PersonActivityTable {
  inat_user_id: BigIntCol;
  last_seen_at: Generated<Date>;
}

/**
 * Each time a staff member viewed Beeline as somebody
 * else (beeline-jjt). Append-only; an audit line, never a credential.
 */
export interface ImpersonationTable {
  admin_login: string;
  person_name: string;
  started_at: Generated<Date>;
}

// schema/020_animal.sql

/** schema/020: the ranks animal.rank may take, in order. */
export interface AnimalRankTable {
  rank: string;
  /** Deeper is larger, gapped by 10. Compare, never display. */
  ordinal: number;
  italic: boolean;
}

/**
 * schema/116: a sample whose primary collector is not well-defined — no
 * position-1 row in its collector list (0), or more than one (2+). The
 * middle arm of the old mismatch view died with sample.collector_id
 * (beeline-6e9): the fact is written once now, so nothing is left to
 * disagree.
 */
export interface SamplePrimaryCollectorInvalidView {
  sample_id: number;
  at_position_1: number;
}

/** schema/100: the head of each sample's collector list — whose sample
 *  numbering it is. The one definition of "primary collector" since
 *  sample.collector_id was dropped (beeline-6e9). */
export interface SamplePrimaryCollectorView {
  sample_id: number;
  person_id: number;
}

/** schema/115: a qualifier on a determination too coarse to carry one. */
export interface DeterminationMisplacedQualifierView {
  entity_id: number;
  specimen_id: number;
  qualifier: DeterminationQualifier;
  rank: string;
  scientific_name: string;
}

/**
 * schema/111: one row per stretch of a specimen's expert determinations that
 * agree on the name — when an expert first named the bee, and each time one
 * changed the name (beeline-xegx). identified_at is null when only the old
 * Beeline, which kept no dates, ever held the name.
 */
export interface ExpertIdentificationView {
  specimen_id: number;
  stretch: number;
  animal_id: number;
  qualifier: DeterminationQualifier | null;
  determiner_id: number | null;
  determiner_name: string | null;
  identified_at: Date | null;
  /** True when identified_at is only the latest it could have been: the time an expert's sheet was sent. */
  identified_at_is_bound: boolean;
  first_recorded_at: Date;
  last_recorded_at: Date;
  previous_animal_id: number | null;
  previous_qualifier: DeterminationQualifier | null;
  previous_determiner_id: number | null;
  previous_determiner_name: string | null;
  is_latest: boolean;
  is_nomenclatural_adjustment: boolean;
}

export interface AnimalTable {
  entity_id: Generated<number>;
  // No parent_id on purpose (beeline-stoi). The column holds a node's parent at creation and is
  // never updated, so a read of it is wrong the day a node is filed elsewhere. Read the parent in
  // effect from animal_tree (AnimalTreeView.filed_under_id). Rows are inserted with raw SQL.
  rank: string;
  scientific_name: string;
  authorship: string | null;
  /** The Ecdysis taxon id of the name this node matches, or null (animal_ecdysis says why). Derived by ingest/match-ecdysis.sql. */
  ecdysis_tid: BigIntCol | null;
}

/** A node filed under a parent other than the one it was created under (schema/020, src/file-animals.ts). */
export interface AnimalFilingTable {
  animal_id: number;
  parent_id: number;
  ecdysis_fetched_on: ColumnType<Date | null, Date | string | null, Date | string | null>;
  filed_at: Generated<Date>;
  source: Generated<string>;
  discoverlife_release: string | null;
}

// schema/022_animal_curation.sql

export type CurationKind = "addition" | "departure" | "homonym";

/** The program's stated departures from Ecdysis's thesaurus, one per node, each on a taxonomist's word (beeline-45v.1). Replayed from ingest/taxon-curation.csv. */
export interface AnimalCurationTable {
  animal_id: number;
  kind: CurationKind;
  /** Departure: Ecdysis's id for the program's name. Homonym: the id chosen. Null for an addition. */
  ecdysis_tid: BigIntCol | null;
  /** Departure only: what Ecdysis accepted instead when the decision was made. */
  ecdysis_accepted_name: string | null;
  ecdysis_fetched_on: ColumnType<Date, Date | string, Date | string>;
  taxonomist: string;
  decided_on: ColumnType<Date, Date | string, Date | string>;
  reference: string | null;
  reason: string;
}

// schema/025_ecdysis_taxonomy.sql

/** Ecdysis's thesaurus for the insects, at the ranks animal_rank admits, from one fetch (beeline-7gob). */
export interface EcdysisTaxonTable {
  tid: BigIntCol;
  rank: string;
  name: string;
  author: string | null;
  /** accepted is a current name in Ecdysis; synonym one filed under accepted_tid. */
  status: "accepted" | "synonym";
  /** The row itself for an accepted name. */
  accepted_tid: BigIntCol;
  parent_tid: BigIntCol | null;
  /** An accepted name's nearest ancestor at an admitted rank; what adopting a name walks. */
  admitted_parent_tid: BigIntCol | null;
  fetched_on: ColumnType<Date, Date | string, Date | string>;
}

/** Ecdysis names the tree could adopt, for the determination picker; derived from ecdysis_taxon (beeline-4wx3). */
export interface EcdysisAdoptableTable {
  tid: BigIntCol;
  rank: string;
  name: string;
  family: string | null;
  superfamily: string | null;
  insect_order: string | null;
  /** The name in lower case, for prefix search. */
  name_key: string;
}

// schema/026_discoverlife.sql

/** A name in Discover Life's checklist of the world's bees (beeline-pcno). */
export interface DiscoverlifeNameTable {
  /** The line of the data in the file; the row's key. */
  line_number: number;
  name: string;
  authorship: string | null;
  rank: string | null;
  relation: "accepted" | "synonym" | "homonym";
  accepted_name: string | null;
  accepted_authorship: string | null;
  family: string | null;
  subfamily: string | null;
  tribe: string | null;
  subtribe: string | null;
  genus: string | null;
  /** As Discover Life writes it: with its _sensu_lato suffix, or Uncertain. */
  subgenus: string | null;
  release: string;
  fetched_on: ColumnType<Date, Date | string, Date | string>;
}

// schema/030_samples_specimens.sql

export type SampleKind = "net" | "trap";
export type Geoprivacy = "obscured" | "private";
export type LocationSource = "inat_trusted" | "inat_public" | "legacy_import" | "staff_entry";

export interface SampleTable {
  entity_id: Generated<number>;
  kind: SampleKind;
  sample_number: string;
  date_start: ColumnType<Date, Date | string, Date | string>;
  date_end: ColumnType<Date, Date | string, Date | string>;
  specimen_count: Generated<number>;
  inat_observation_id: BigIntCol | null;
  host_inat_taxon_id: BigIntCol | null;
  host_name_as_observed: string | null;
  /** Decides whether the name is italicised; the string cannot be read for it. */
  host_rank: string | null;
  geoprivacy: Geoprivacy | null;
  taxon_geoprivacy: Geoprivacy | null;
  country: string | null;
  state_province: string | null;
  county: string | null;
  locality: string | null;
  protocol: string | null;
  sampling_effort: string | null;
}

export interface ElevationSourceTable {
  entity_id: Generated<number>;
  description: string;
  file_name: string | null;
  file_hash: string | null;
}

export interface SampleLocationTable {
  sample_id: number;
  latitude: number;
  longitude: number;
  coordinate_uncertainty_m: number | null;
  elevation_m: number | null;
  elevation_source_id: number | null;
  /** The coordinates the elevation was read at; CHECK-paired with it. */
  elevation_latitude: number | null;
  elevation_longitude: number | null;
  source: LocationSource;
}

/** schema/170: an elevation no longer about the point it sits beside. */
export interface SampleElevationStaleView {
  sample_id: number;
  latitude: number;
  longitude: number;
  elevation_m: number;
  elevation_latitude: number;
  elevation_longitude: number;
}

/** schema/105: an observation's floral host as a sample takes it, none where the taxon means no host. */
export interface ObservationHostView {
  inat_id: BigIntCol;
  host_taxon_id: BigIntCol | null;
  host_taxon_name: string | null;
  host_taxon_rank: string | null;
  host_is_tracheophyte: boolean | null;
}

/** schema/105: a linked sample whose geoprivacy flags no longer say what its observation does. */
export interface SampleGeoprivacyStaleView {
  sample_id: number;
  geoprivacy: Geoprivacy | null;
  taxon_geoprivacy: Geoprivacy | null;
  observation_geoprivacy: string | null;
  observation_taxon_geoprivacy: string | null;
}

/** schema/170: how vague a coordinate may be and still deserve an elevation. */
/** schema/120: the coordinate precision a label may carry, and from when (#22). */
export interface CoordinatePrecisionRuleView {
  uncertainty_m: number;
  grandfathered_uncertainty_m: number;
  effective_from: Date;
}

/** schema/120: the limit that applies to one sample, which depends on when it was collected. */
export interface SampleCoordinateLimitView {
  sample_id: number;
  uncertainty_m: number;
}

export interface ElevationDerivationLimitView {
  coordinate_uncertainty_m: number;
}

/** schema/170: an elevation the coordinate beside it cannot support. */
export interface SampleElevationUnsupportableView {
  sample_id: number;
  coordinate_uncertainty_m: number;
  elevation_m: number;
  elevation_source_id: number;
}

/** schema/170: what the derive job looks at — never derived, or stale. */
export interface SampleElevationPendingView {
  sample_id: number;
  latitude: number;
  longitude: number;
}

/** schema/037: the localities named for the sample's coordinates (beeline-7i6, beeline-4hxe), best first; proposals never written into the sample. */
export interface SampleLocalityCandidateTable {
  sample_id: number;
  /** 1 is the best (the suggestion), 2 to 4 the alternatives. */
  rank: number;
  locality: string;
  basis: LocalityBasis;
  /** The point it was named at. */
  latitude: number;
  longitude: number;
  gazetteer_build: string;
  /** LOCALITY_RULE_VERSION when it was named; an older one is named again. */
  rule_version: number;
  derived_at: Date;
}

/** schema/172: every candidate still about the sample's point. */
export interface SampleLocalityCandidateCurrentView {
  sample_id: number;
  rank: number;
  locality: string;
  basis: LocalityBasis;
  gazetteer_build: string;
  derived_at: Date;
}

/** schema/172: the best candidate (rank 1), where it is still about the sample's point. */
export interface SampleLocalitySuggestionCurrentView {
  sample_id: number;
  locality: string;
  basis: LocalityBasis;
  gazetteer_build: string;
  derived_at: Date;
}

/**
 * schema/038: what kind of area (beeline-9jd4). Which of them the Areas
 * pages list, and under which tab, is TAB_KINDS in src/app/areas.ts. A county includes a BC regional district; an ecoregion is an
 * EPA Level III one (beeline-l5so); a wildlife_area is a unit of a WDFW
 * wildlife area; a state_park includes BC's provincial parks and reserves; a
 * city_park is a city's or a county's park, as OpenStreetMap maps it; a park
 * is any other park or reserve OpenStreetMap outlines.
 */
export const AREA_KINDS = [
  "refuge",
  "wildlife_area",
  "nps_unit",
  "state_park",
  "city_park",
  "park",
  "island",
  "wilderness",
  "county",
  "ecoregion",
] as const;
export type AreaKind = (typeof AREA_KINDS)[number];

/** schema/038: whose layer an area's outline comes from. */
export type AreaSource =
  | "wilderness.net"
  | "census"
  | "bc-abms"
  | "epa-cec"
  | "usfws"
  | "wdfw"
  | "nps"
  | "wa-parks"
  | "bc-parks"
  | "osm";

/**
 * schema/038: a named place with an outline, keyed by its source's own id.
 * Reference data, not an entity. Its geometry is left out: nothing in the app
 * reads it, and the driver has no type for it without the spatial extension.
 */
export interface AreaTable {
  source: AreaSource;
  source_id: string;
  kind: AreaKind;
  name: string;
  gazetteer_build: string;
}

/** schema/038: the point and build a sample's areas were worked out at. */
export interface SampleAreaDerivationTable {
  sample_id: number;
  latitude: number;
  longitude: number;
  gazetteer_build: string;
  /** AREA_RULE_VERSION in src/derive-area.ts when the areas were found. */
  rule_version: number;
  /** What the point says the country is, from its one county (beeline-rax1); null in no county or two. */
  country: string | null;
  /** What the point says the state or province is, from the same county. */
  state_province: string | null;
  /** True inside the county's outline; false where it took the nearest on the shore; null with no county. */
  county_inside: boolean | null;
  /** True where the point is at least 100 m inside that county (a 200 m square around it lies inside). */
  county_inside_100m: boolean | null;
  derived_at: Date;
}

/** schema/038: an area a sample's point lies inside. */
export interface SampleAreaTable {
  sample_id: number;
  area_source: string;
  area_source_id: string;
}

/** schema/173: a located sample no ecoregion was found for; settled says its season has settled (schema/102). */
export interface SampleEcoregionMissingView {
  sample_id: number;
  settled: boolean;
}

/** schema/173: a sample whose recorded state or country is not what its point says (beeline-rax1). */
export interface SamplePlaceDisagreementView {
  sample_id: number;
  country: string | null;
  state_province: string | null;
  point_country: string | null;
  point_state_province: string;
  county_inside: boolean;
  county_inside_100m: boolean;
  printed: boolean;
  settled: boolean;
}

/** schema/173: the areas, where they were found at the point the sample has now. */
export interface SampleAreaCurrentView {
  sample_id: number;
  source: string;
  source_id: string;
  kind: AreaKind;
  name: string;
}

export interface SampleCollectorTable {
  sample_id: number;
  person_id: number;
  /** 1-based; position 1 IS the primary collector (beeline-6e9). */
  position: number;
}

/** The atlas a sample files under, as a writable satellite (beeline-6e9).
 *  No row ⇒ outside every member atlas. atlas_id NULL only with assigned_by
 *  set: a human stating "belongs to none". */
export interface SampleAtlasTable {
  sample_id: number;
  atlas_id: number | null;
  assigned_by: number | null;
}

/** schema/031: the controlled list of ways a sample's bees are caught (beeline-ni5m.15). */
export interface MethodTable {
  code: string;
  /** One to six plain ASCII characters, what a label prints. */
  label_word: string;
  /** Set out and collected later: the plant is near the trap, the sample may span days. */
  is_trap: boolean;
}

/** schema/031: a sample's method, one per sample, and the one place its trap count is kept. No row ⇒ no method yet (sample_without_method). */
export interface SampleMethodTable {
  sample_id: number;
  method_code: string;
  trap_count: number | null;
}

/** schema/031: which method each wording of sample.protocol means, matched on the exact text. */
export interface MethodTextTable {
  text: string;
  method_code: string;
  trap_count: number | null;
}

/** schema/121: a sample with no method. */
export interface SampleWithoutMethodView {
  sample_id: number;
  sample_number: string;
  protocol: string | null;
}

/**
 * schema/121: a sample whose method, trap count or old effort column is out of step. Always empty. `clause` is the first
 * clause the row fails: method, count or effort. The joins to the method's row and to `method_text` are LEFT joins, so
 * every column read through them can be null.
 */
export interface SampleMethodOutOfStepView {
  sample_id: number;
  protocol: string | null;
  sampling_effort: string | null;
  stored_method_code: string | null;
  text_method_code: string | null;
  stored_trap_count: number | null;
  expected_effort: string | null;
  clause: "method" | "count" | "effort";
}

/** schema/121: a sample whose kind disagrees with its method's is_trap. */
export interface SampleKindMethodMismatchView {
  sample_id: number;
  kind: SampleKind;
  method_code: string;
  is_trap: boolean;
}

/** A sample entered in Beeline rather than imported (beeline-3vs.2). */
export interface SampleEntryTable {
  sample_id: number;
  entered_by: number | null;
  entered_at: Generated<Date>;
}

/** A sample whose dates staff set, which promotion never moves (beeline-qu2c). */
export interface SampleDateOverrideTable {
  sample_id: number;
  set_by: number | null;
  set_at: Generated<Date>;
  reason: string | null;
}

/** A locality staff set, which promotion never overwrites (beeline-649). */
export interface SampleLocalityOverrideTable {
  sample_id: number;
  locality: string;
  /** The merge base: what the observation yielded when this was written. */
  observed_locality: string | null;
  set_by: number | null;
  reason: string | null;
}

/** Coordinates staff set, which promotion never overwrites (beeline-942). */
export interface SampleLocationOverrideTable {
  sample_id: number;
  latitude: number;
  longitude: number;
  coordinate_uncertainty_m: number | null;
  /** The sample_location row as it stood when this was written: the merge base, and what removal restores. */
  observed_latitude: number | null;
  observed_longitude: number | null;
  observed_uncertainty_m: number | null;
  observed_source: LocationSource | null;
  set_by: number | null;
  reason: string | null;
}

/** A floral host staff set, or their statement that there is none, which promotion never overwrites (beeline-hlay). */
export interface SampleHostOverrideTable {
  sample_id: number;
  /** Null, with the name and rank, where staff say the sample has no floral host. */
  host_inat_taxon_id: BigIntCol | null;
  host_name: string | null;
  host_rank: string | null;
  /** What the sample held as its host when this was written: the merge base, and what removal restores. */
  observed_host_inat_taxon_id: BigIntCol | null;
  observed_host_name: string | null;
  observed_host_rank: string | null;
  set_by: number | null;
  reason: string;
}

export interface SampleHostOverrideStaleView {
  sample_id: number;
  override_host_inat_taxon_id: BigIntCol | null;
  override_host_name: string | null;
  override_host_rank: string | null;
  sample_host_inat_taxon_id: BigIntCol | null;
  sample_host_name: string | null;
  sample_host_rank: string | null;
}

export interface SampleHostOverrideDivergedView {
  sample_id: number;
  override_host_inat_taxon_id: BigIntCol | null;
  observed_host_inat_taxon_id: BigIntCol | null;
  observation_host_inat_taxon_id: BigIntCol;
  observation_host_name: string | null;
  observation_host_rank: string | null;
}

/** Where an observation says it was, believed true (schema/105). */
export interface ObservationLocationView {
  inat_id: BigIntCol;
  source: "inat_trusted" | "inat_public";
  latitude: number;
  longitude: number;
  coordinate_uncertainty_m: number | null;
}

export interface SampleLocationOverrideStaleView {
  sample_id: number;
  override_latitude: number;
  override_longitude: number;
  sample_latitude: number | null;
  sample_longitude: number | null;
  source: LocationSource | null;
}

export interface SampleLocationOverrideDivergedView {
  sample_id: number;
  override_latitude: number;
  override_longitude: number;
  observed_latitude: number | null;
  observed_longitude: number | null;
  observation_latitude: number;
  observation_longitude: number;
  observation_uncertainty_m: number | null;
}

export interface SampleLocalityOverrideStaleView {
  sample_id: number;
  override_locality: string;
  sample_locality: string | null;
}

export interface SampleLocalityOverrideDivergedView {
  sample_id: number;
  override_locality: string;
  observed_locality: string | null;
  observation_locality: string | null;
}

export interface SpecimenTable {
  entity_id: Generated<number>;
  sample_id: number;
  specimen_number: number;
  field_number: string | null;
  created_at: Timestamped;
}

// schema/035_print_runs.sql

export interface PrintRunTable {
  entity_id: Generated<number>;
  /** Null = every atlas not in atlas_printing, plus samples outside any atlas. */
  atlas_id: number | null;
  prepared_by: number;
  prepared_at: Timestamped;
  /** The *_by columns after prepared_by are person ids without a foreign key: see schema/035. */
  approved_by: number | null;
  approved_at: Date | null;
  printed_by: number | null;
  printed_at: Date | null;
  mailed_by: number | null;
  mailed_at: Date | null;
  canceled_by: number | null;
  canceled_at: Date | null;
  pdf_sha256: string | null;
  note: string | null;
}

/** The runs that print one person's print queue and nobody else's (schema/035, beeline-h35m). A plain person id, no foreign key. */
export interface PrintRunPersonTable {
  print_run_id: number;
  person_id: number;
}

/**
 * One decision about whose print run prints a label (schema/035, beeline-h35m): only ever added. A reprint
 * request's queue is its latest event, the highest entity_id; no event means the program's run. Exactly one of
 * reprint_request_id and sample_id is set. A sample's queue is its latest event too, until a run makes its first labels.
 */
export interface PrintQueueEventTable {
  entity_id: Generated<number>;
  /** Whose queue it is now in, or NULL for back in the program's run. */
  person_id: number | null;
  reprint_request_id: number | null;
  sample_id: number | null;
  decided_by: number;
  decided_at: Generated<Date>;
  note: string | null;
}

/** One row per number Beeline has minted; the PRIMARY KEY is the guarantee. */
export interface MintedFieldNumberTable {
  field_number: string;
  entity_id: Generated<number>;
  print_run_id: number;
  /** Null = burned: minted for a run that was then canceled. */
  specimen_id: number | null;
  minted_at: Timestamped;
}

/** What went on paper for one specimen in one run: the six rendered strings and the values behind them. */
export interface PrintedLabelTable {
  print_run_id: number;
  specimen_id: number;
  sheet: number;
  cell: number;
  location_text: string;
  coordinates_text: string;
  date_text: string;
  collector_text: string;
  method_text: string;
  number_text: string;
  latitude: number;
  longitude: number;
  elevation_m: number | null;
  date_start: ColumnType<Date, Date | string, Date | string>;
  date_end: ColumnType<Date, Date | string, Date | string>;
  locality: string | null;
  county: string | null;
  state_province: string | null;
  country: string | null;
  warnings: string | null;
  /** The reprint_request this label answered; NULL for a first print and for a reprint made before requests named a recipient. A plain INTEGER, not a foreign key. */
  reprint_request_id: number | null;
}

export type ReprintReason = "never_received" | "damaged" | "data_corrected";

/** A label to print again under its existing number (gh-218). Answered is derived: pending_reprint. */
export interface ReprintRequestTable {
  entity_id: Generated<number>;
  specimen_id: number;
  requested_by: number;
  requested_at: Timestamped;
  /** Optional (Peter, 2026-10-30): a quick choice, or nothing. */
  reason: ReprintReason | null;
  note: string | null;
  /** The person the label goes to, or NULL for the sample's primary collector. A person id without a foreign key. */
  send_to_person_id: number | null;
  /** A person id without a foreign key, as on print_run. */
  withdrawn_by: number | null;
  withdrawn_at: Date | null;
}

/** A request for labels for additional specimens of a trap sample (beeline-3vs.10, schema/035). */
export interface AdditionalSpecimenRequestTable {
  entity_id: Generated<number>;
  sample_id: number;
  quantity: number;
  /** The sample's number of specimens as the page showed it (sample_specimen_total); labels through count_seen + quantity. */
  count_seen: number;
  requested_by: number;
  requested_at: Timestamped;
  note: string | null;
  /** The request this one changed. A plain id, not a foreign key. */
  replaces_id: number | null;
  /** A person id without a foreign key, as on print_run. */
  withdrawn_by: number | null;
  withdrawn_at: Date | null;
}

/** Which specimens a print run made for a request for additional specimens (schema/035). */
export interface AdditionalSpecimenLabelTable {
  request_id: number;
  print_run_id: number;
  specimen_id: number;
}

/** What a request for additional specimens has come to (additional_specimen_request_state, schema/117). */
export type AdditionalSpecimenRequestState = "open" | "covered" | "printing" | "printed" | "withdrawn";

export interface AdditionalSpecimenRequestStateView {
  request_id: number;
  sample_id: number;
  quantity: number;
  count_seen: number;
  through_place: number;
  requested_by: number;
  requested_at: Date;
  note: string | null;
  replaces_id: number | null;
  withdrawn_by: number | null;
  withdrawn_at: Date | null;
  /** The live run that answered it, if one has. */
  print_run_id: number | null;
  state: AdditionalSpecimenRequestState;
  /** Its places nothing numbers yet: what the next run prints for it (0 unless open). */
  outstanding: number;
}

/** Specimens a request for additional specimens made, in a live run (schema/117). */
export interface SpecimenFromRequestView {
  specimen_id: number;
  sample_id: number;
  specimen_number: number;
  request_id: number;
  print_run_id: number;
}

/** A sample's number of specimens as pages show it: the larger of the declared count and the highest place a specimen a request made holds (schema/117). */
export interface SampleSpecimenTotalView {
  sample_id: number;
  specimen_total: number;
}

/** A specimen whose label is on paper and the furthest stage it is at now: expert, volunteer or printed (schema/156, beeline-mkvh). */
export interface SpecimenStageView {
  specimen_id: number;
  sample_id: number;
  stage: "expert" | "volunteer" | "printed";
}

/** sample_specimen_stage without the part that reads blocking flags: what a listing page applies its own flags to (schema/156, beeline-8jj2.4). */
export interface SampleSpecimenStagePartView {
  sample_id: number;
  expert: number;
  volunteer: number;
  printed: number;
  /** Every specimen in a run not yet printed. */
  run_ready: number;
  /** The waiting places no run holds yet, of a sample not awaiting its place: ready or held back by the flags. */
  unrun: number;
  awaiting_place: number;
  never_printed: number;
  /** The sample's count is above 0. */
  count_positive: boolean;
}

/** One row per sample: its specimens at each stage, each counted once, zeros where none (schema/156, beeline-mkvh). */
export interface SampleSpecimenStageView {
  sample_id: number;
  expert: number;
  volunteer: number;
  printed: number;
  ready: number;
  awaiting_place: number;
  held_back: number;
  never_printed: number;
}

/** A printed specimen as last copied into the old Beeline (beeline-83b8.18, src/legacy-copy.ts). */
export interface LegacyCopyTable {
  specimen_id: number;
  field_number: string;
  content_sha256: string;
  first_copied_at: Timestamped;
  last_copied_at: Timestamped;
}

// schema/040_determinations.sql

export type DeterminationChannel = "in_app" | "ecdysis_import" | "legacy_import" | "worksheet_import";

/** Open nomenclature: how sure the determiner was. Never sp./spp., which a
 * genus-rank determination already says. */
export const DETERMINATION_QUALIFIERS = ["cf.", "aff.", "nr."] as const;
export type DeterminationQualifier = (typeof DETERMINATION_QUALIFIERS)[number];

/** The words the CHECKs on determination.sex and determination.caste allow (schema/040); test/upload-plan.test.ts reads the schema to keep these in step. */
export const DETERMINATION_SEXES = ["female", "male", "gynandromorph"] as const;
export const DETERMINATION_CASTES = ["gyne", "worker", "drone"] as const;

export interface DeterminationTable {
  entity_id: Generated<number>;
  specimen_id: number;
  animal_id: number;
  qualifier: DeterminationQualifier | null;
  verbatim_identification: string | null;
  sex: string | null;
  caste: string | null;
  determiner_id: number | null;
  determiner_name: string | null;
  is_expert: boolean;
  channel: DeterminationChannel;
  determined_on: ColumnType<Date | null, Date | string | null, Date | string | null>;
  /** How much of determined_on the source stated; null is the day (beeline-9ut). */
  determined_on_precision: DeterminedOnPrecision | null;
  recorded_at: Timestamped;
  notes: string | null;
}

/** schema/110: the determination each specimen is known by; counts_as_expert and source_said_expert as in determination_judged. */
export type DeterminationOfRecordView = Omit<DeterminationJudgedView, "determiner_person_id">;

export type DeterminedOnPrecision = "month" | "year";

/** The Ecdysis identification an imported determination came from (beeline-9ut). */
export interface EcdysisIdentificationTable {
  record_id: string;
  determination_id: number;
  occurrence_id: string | null;
  entered_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
  loaded_at: Timestamped;
  /** 'history' or 'occurrence': which rule recorded the event (beeline-uhx1). */
  source: "history" | "occurrence" | null;
  /** Symbiota's taxonomy update renamed the record; no person identified it. */
  nomenclatural_adjustment: ColumnType<boolean | null, boolean | undefined, boolean | null>;
  occurrence_modified: ColumnType<Date | null, Date | string | null, Date | string | null>;
  date_identified: string | null;
  /** The determination a nomenclatural adjustment renames, where the loader found one (schema/040, beeline-jwjf). */
  renames_determination_id: ColumnType<number | null, number | null | undefined, number | null>;
}

/** A determination deleted as the same Ecdysis identification recorded twice, kept in full (schema/040, beeline-f4qy). */
export interface DeterminationMergedTable {
  removed_id: number;
  kept_id: number;
  record_id: string;
  specimen_id: number;
  animal_id: number;
  qualifier: DeterminationQualifier | null;
  verbatim_identification: string | null;
  sex: string | null;
  caste: string | null;
  determiner_id: number | null;
  determiner_name: string | null;
  is_expert: boolean;
  channel: DeterminationChannel;
  determined_on: ColumnType<Date | null, Date | string | null, Date | string | null>;
  determined_on_precision: DeterminedOnPrecision | null;
  recorded_at: Timestamped;
  notes: string | null;
  merged_at: Timestamped;
}

/** The museum's catalog number for a specimen, as Ecdysis reports it (gh-98). */
export interface SpecimenCatalogNumberTable {
  specimen_id: number;
  catalog_number: string;
  occurrence_id: string | null;
  loaded_at: Timestamped;
}

/** A record GBIF holds for a specimen (beeline-t1ua): one row per GBIF record, written only by the weekly gbif job. */
export interface SpecimenGbifOccurrenceTable {
  gbif_id: BigIntCol;
  specimen_id: number;
  dataset_key: string;
  occurrence_id: string | null;
  matched_value: string;
  first_seen_at: Timestamped;
}

/** What became of the pin, as a staff inventory stated it (beeline-fud5): dwc:disposition and dwc:occurrenceRemarks. */
export interface SpecimenDispositionTable {
  specimen_id: number;
  disposition: "in collection" | "missing" | null;
  remarks: string;
  stated_by: string;
  stated_on: ColumnType<Date, Date | string, Date | string>;
  source: string;
  recorded_at: Timestamped;
}

/** The worksheet row an imported volunteer determination came from (beeline-pbk). */
export interface WorksheetDeterminationTable {
  determination_id: number;
  file_id: string;
  file_name: string;
  file_modified_at: ColumnType<Date, Date | string, Date | string>;
  sheet: string;
  row_number: number;
  loaded_at: Timestamped;
}

/** A file somebody uploaded to be compared with what Beeline says (schema/047, beeline-kgyd). The bytes are on disk, and a copy in Drive. */
export interface UploadTable {
  entity_id: Generated<number>;
  uploaded_by: number;
  uploaded_at: Timestamped;
  file_name: string;
  sha256: string;
  byte_size: number;
  row_count: number;
  reference: string | null;
  /** The copy in the Drive folder of received files (beeline-kgyd.1); null where the app keeps none. */
  drive_file_id: string | null;
}

/** An upload whose changes were taken up: a volunteer's identifications written as drafts, or the rows of a samples file queued (schema/047, beeline-kgyd.7, beeline-kgyd.4.10). */
export interface UploadAppliedTable {
  upload_id: number;
  applied_by: number;
  applied_at: Timestamped;
  draft_count: number;
  stopped_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  stopped_row: number | null;
}

/** Who staff said a collector name in a samples file means (schema/183, beeline-kgyd.4.13). */
export interface UploadCollectorTable {
  upload_id: number;
  /** The name folded to letters and digits (`foldName`). */
  name_key: string;
  /** Counts the rows of one name in one upload from 1; the highest counts. */
  seq: number;
  /** The first spelling of the name in the file. */
  name: string;
  /** The person the name means; null for a removal. */
  person_id: number | null;
  /** The upload's preview added the person; false for a person who was already here, and for a removal. */
  created: boolean;
  decided_by: number;
  decided_at: Timestamped;
}

/** A trap sample staff deleted (schema/048, beeline-kgyd.4.10). */
export interface SampleDeletionTable {
  entity_id: Generated<number>;
  sample_id: number;
  sample_number: string;
  deleted_by: number;
  deleted_at: ColumnType<Date, Date | string, Date | string>;
  reason: string | null;
}

/** What applying a samples file did to each row it queued (schema/047, beeline-kgyd.4.10). */
export interface UploadSampleOutcomeTable {
  upload_id: number;
  row_number: number;
  unit: string;
  outcome: "pending" | "created" | "applied" | "unchanged" | "refused" | "skipped";
  sample_id: number | null;
  sample_number: string | null;
  payload: string | null;
  detail: string | null;
  recorded_at: ColumnType<Date, Date | string, Date | string>;
}

/** An old-Beeline record promotion set aside as a second print, tied to its specimen (beeline-iuva). */
export interface LegacyDuplicateRecordTable {
  _id: string;
  specimen_id: number;
  recorded_at: Timestamped;
}

// schema/045_determination_entry.sql, schema/119 (beeline-bcq)

/** Which taxa record a caste (gyne, worker or drone); the nearest stated ancestor decides. */
export interface AnimalCasteTable {
  rank: string;
  scientific_name: string;
  has_castes: boolean;
}

export type DraftSex = "female" | "male";
export type DraftCaste = "gyne" | "worker" | "drone";

/** A volunteer's entry, changeable until the overnight commit makes it a determination. */
export interface DeterminationDraftTable {
  specimen_id: number;
  determiner_id: number;
  animal_id: number | null;
  sex: DraftSex | null;
  caste: DraftCaste | null;
  updated_at: Timestamped;
  /** A name chosen from Ecdysis that the tree lacks, in place of animal_id; adopted at the overnight commit. */
  ecdysis_tid: BigIntCol | null;
}

/** Specimens a person has gathered to name together, in the order added. */
export interface DeterminationBatchTable {
  person_id: number;
  specimen_id: number;
  position: number;
}

export interface SampleSeasonView {
  sample_id: number;
  season: number;
}

export interface AnimalCastesView {
  animal_id: number;
  has_castes: boolean;
}

// schema/050_qc.sql

export type QcSeverity = "blocking" | "warning";

/** Rule metadata; the copy shown with a finding is `qcInstructions` in the message catalog. */
export interface QcRuleTable {
  name: string;
  severity: QcSeverity;
}

export interface SamplePromotionFindingTable {
  sample_id: number;
  rule_name: string;
  details: string;
}

/** A sample staff are holding back from printing (beeline-plu); applied from the sample overlay. */
export interface SampleHoldTable {
  sample_id: number;
  reason: string;
  held_by: number | null;
}

/**
 * schema/178: the sample change log's entries from the release that kept them in the store (beeline-j5bd), written by
 * the passes in src/sample-change.ts in the transaction of the `sample_state` rows. Append-only, no foreign keys. A row
 * with a null `sample_id` is a `shared_reference` or `ids_restart` line, not an entry about a sample.
 */
export interface SampleChangeTable {
  change_id: number;
  seq: number;
  changed_at: RequiredTimestamp;
  sample_id: number | null;
  collector: string;
  sample_number: string;
  date_start: string;
  field: string;
  old_value: string;
  new_value: string;
  author: string | null;
  author_person_id: number | null;
  source: string;
  reason: string | null;
  job_run_id: number | null;
}

/**
 * What the sample change log last said about a sample (beeline-j5bd), as text. Read and written by the passes in
 * src/sample-change.ts. No foreign key to sample; null means the log has never stated the field, and a value that is
 * empty is an empty string. The columns after sample_id are STATE_COLUMNS (src/sample-change.ts), in order.
 */
export interface SampleStateTable {
  sample_id: number;
  collector: string | null;
  sample_number: string | null;
  date_start: string | null;
  kind: string | null;
  date_end: string | null;
  specimen_count: string | null;
  observation: string | null;
  location: string | null;
  location_source: string | null;
  geoprivacy: string | null;
  taxon_geoprivacy: string | null;
  country: string | null;
  state_province: string | null;
  county: string | null;
  locality: string | null;
  protocol: string | null;
  sampling_effort: string | null;
  method: string | null;
  trap_count: string | null;
  host: string | null;
  atlas: string | null;
  atlas_assigned_by: string | null;
  co_collectors: string | null;
  hold: string | null;
  waivers: string | null;
}

/** A staff decision that a settled season's sample may print, or may not (beeline-3vs.7): a row of its own, kept as written. */
export interface SamplePrintReleaseEventTable {
  entity_id: Generated<number>;
  sample_id: number;
  action: "release" | "withdraw";
  person_id: number | null;
  /** Defaults to the time of writing. */
  decided_at: Generated<Date>;
  reason: string | null;
}

/** What the county stamp has looked at, for a settled sample staff released (schema/038, beeline-3vs.7). */
export interface SamplePlaceStampedTable {
  sample_id: number;
  latitude: number;
  longitude: number;
  stamped_at: Generated<Date>;
}

/** Samples whose latest release or withdrawal is a release (schema/102). */
export interface SamplePrintReleaseView {
  sample_id: number;
  released_by: number | null;
  released_at: Date;
  reason: string | null;
}

/** Samples whose county, state and country follow their point (schema/150). */
export interface SampleFollowsPointView {
  sample_id: number;
}

/** BC samples whose county follows the regional district their point lies in (schema/173). */
export interface SampleCountyFollowsDistrictView {
  sample_id: number;
}

/** Samples whose point is inside one BC district, with every condition of the above but the province (schema/173). */
export interface SampleDistrictPointView {
  sample_id: number;
}

/** Released settled samples waiting for the county stamp (schema/150). */
export interface SampleAwaitingPlaceView {
  sample_id: number;
}

/** The blocking rules no waiver can set aside (beeline-1kb.9). */
export interface QcRuleUnwaivableTable {
  name: string;
}

/** A blocking flag staff judged fine on one sample, in force while the flag still says `finding` (beeline-1kb.9). */
export interface SampleQcWaiverTable {
  sample_id: number;
  rule_name: string;
  finding: string;
  reason: string;
  waived_by: number | null;
  /** Whether the flag still says `finding`, as of the last time the overlay was applied. */
  in_force: boolean;
}

// schema/030_samples_specimens.sql — written by legacy promotion (beeline-0199)
export interface SampleLegacyObservationTable {
  sample_id: number;
  inat_observation_id: BigIntCol;
}

// schema/060_sync.sql

/** An observation field in which a volunteer writes a specimen's number (schema/061, beeline-l58q). */
export interface SpecimenNumberFieldTable {
  field_id: BigIntCol;
  field_name: string;
  atlas_code: string | null;
  bare_number_links_in_atlas: boolean;
}

/** A museum's catalog number prefix and the atlas it catalogs for (schema/061). */
export interface MuseumCatalogPrefixTable {
  prefix: string;
  atlas_code: string;
}

/** An iNaturalist observation of a pinned specimen, as the API returned it (schema/061). */
export interface SpecimenObservationLoadTable {
  entity_id: Generated<number>;
  inat_id: BigIntCol;
  sync_run_id: number;
  fetched_at: Timestamped;
  content: unknown;
  content_hash: string;
  /** The observation's own taxon as iNaturalist gave it (beeline-l58q.5); null where it has none. */
  inat_taxon_id: bigint | null;
  taxon_name: string | null;
  taxon_rank: string | null;
  taxon_common_name: string | null;
}

/** What a specimen-field run returned and kept (schema/061). */
export interface SpecimenObservationSeenTable {
  sync_run_id: number;
  inat_id: BigIntCol;
  /** The specimen_observation_load row the run read for the observation. */
  load_id: number;
}

/** A photo of an iNaturalist observation of a pinned specimen (schema/180). */
export interface SpecimenObservationPhoto {
  id: bigint | number;
  url: string | null;
  license_code: string | null;
  attribution: string | null;
}

/** The current observations of pinned specimens, one per field they carry: stored (schema/061), defined by specimen_observation_definition (schema/180). */
export interface SpecimenObservationTable {
  inat_id: bigint;
  field_id: bigint;
  field_name: string;
  atlas_code: string | null;
  bare_number_links_in_atlas: boolean;
  value: string;
  observer_inat_id: bigint | null;
  observer_login: string | null;
  observed_on: Date | null;
  uuid: string | null;
  photos: SpecimenObservationPhoto[] | null;
  /** The taxon iNaturalist gave the observation (beeline-l58q.5): not a determination. */
  inat_taxon_id: bigint | null;
  taxon_name: string | null;
  taxon_rank: string | null;
  taxon_common_name: string | null;
}

/** Each specimen an observation's value could name, and the test it passed, if any (schema/180). */
export interface SpecimenObservationCandidateView {
  inat_id: bigint;
  field_id: bigint;
  specimen_id: number;
  matched_by: "catalog number" | "collector" | "atlas" | null;
}

/** The specimen each field of each current observation names (schema/180). */
export interface SpecimenObservationFieldLinkView {
  specimen_id: number;
  inat_id: bigint;
  field_id: bigint;
  matched_by: "catalog number" | "collector" | "atlas";
}

/** The specimen each current observation shows, one row for each observation and specimen: stored (schema/061). */
export interface SpecimenObservationLinkTable {
  specimen_id: number;
  inat_id: bigint;
  field_id: bigint;
  matched_by: "catalog number" | "collector" | "atlas";
}

/** The current observations that link to no specimen, with the reason: stored (schema/061). */
export interface SpecimenObservationUnlinkedTable {
  inat_id: bigint;
  field_id: bigint;
  field_name: string;
  value: string;
  observer_inat_id: bigint | null;
  observer_login: string | null;
  observed_on: Date | null;
  reason: "matches no specimen" | "matches without passing the tests" | "matches several specimens with no way to choose" | "its fields name different specimens";
}

export interface SyncRunTable {
  entity_id: Generated<number>;
  source: string;
  authenticated: boolean;
  window_start: ColumnType<Date, Date | string, Date | string> | null;
  window_end: ColumnType<Date, Date | string, Date | string> | null;
  updated_since: ColumnType<Date, Date | string, Date | string> | null;
  started_at: Timestamped;
  completed_at: ColumnType<Date, Date | string, Date | string> | null;
  /** One observer's observations only: the dashboard's check (beeline-yso). */
  observer_user_id: BigIntCol | null;
  /** Particular observations by id, covering nothing for deletion detection (beeline-7vsw). */
  fetched_by_id: ColumnType<boolean | null, boolean | undefined, boolean>;
}

/** schema/060: an observation a by-id run asked for and did not get back (beeline-wcc6). */
export interface ObservationAbsentTable {
  inat_id: BigIntCol;
  absent_since: Generated<Date>;
  asked_at: Generated<Date>;
}

/**
 * schema/060: the stored form of the projection observation_current_fields
 * defines. Read this rather than the view — the view costs ~200 ms a scan
 * and three QC rules go through it (beeline-2c3.36). Refreshed whole inside
 * the sync run that writes observation_load, and never otherwise.
 */
export interface ObservationFieldTable {
  inat_id: BigIntCol;
  observed_on: ColumnType<Date, Date | string, Date | string> | null;
  latitude: number | null;
  longitude: number | null;
  private_latitude: number | null;
  private_longitude: number | null;
  positional_accuracy: number | null;
  public_positional_accuracy: number | null;
  geoprivacy: string | null;
  taxon_geoprivacy: string | null;
  viewer_trusted: boolean | null;
  user_id: BigIntCol | null;
  user_login: string | null;
  place_guess: string | null;
  host_taxon_id: BigIntCol | null;
  host_taxon_name: string | null;
  /** Null = no taxon, or a load predating ancestor_ids — not "not a plant". */
  host_is_tracheophyte: boolean | null;
  quality_grade: string | null;
  sample_number_raw: string | null;
  specimen_count_raw: string | null;
  /** 'OBA Collection Method': net, pan trap, vane trap, nest block. New
   *  columns go LAST — the refresh inserts positionally (schema/060). */
  collection_method_raw: string | null;
  /** The locality text iNat withholds on a private observation and delivers
   *  to a trusted reader. Preferred over place_guess wherever a locality is
   *  derived; empty across the dev corpus, synced without trust. LAST — the
   *  refresh inserts positionally (schema/060). */
  private_place_guess: string | null;
  /** iNaturalist's rank for the floral host — what italics are derived from. */
  host_taxon_rank: string | null;
  /** The observer's free text (iNat's `description`), verbatim and possibly
   *  containing markup — escaped where it is rendered, never here. Null on
   *  every load synced before beeline-hza: the sync's whitelist is the
   *  projection and never asked for it. LAST — positional (schema/060). */
  notes: string | null;
  /** Whether a sample-number field is attached at all, blank or not — what a
   *  blank sample_number_raw cannot say (beeline-a04). LAST — positional. */
  sample_number_field_attached: boolean | null;
}

/** schema/105: observation_field disagreeing with a fresh shred of the loads. */
export interface ObservationFieldStaleView {
  inat_id: BigIntCol;
}

/** schema/105: an observation whose two sample-number fields disagree. */
export interface ObservationSampleNumberConflictView {
  inat_id: BigIntCol;
  sample_id_value: string | null;
  sample_id_2018_value: string | null;
}

// schema/107_views_place.sql

/** An observation's place_ids resolved to country / state / county, stored
 *  (schema/065) from the definition observation_current_place (schema/107). */
export interface ObservationPlaceTable {
  inat_id: BigIntCol;
  country_place_id: BigIntCol | null;
  country_name: string | null;
  state_place_id: BigIntCol | null;
  state_name: string | null;
  /** The two-letter code a sample carries; null when atlas_region has no row. */
  state_province: string | null;
  country_code: string | null;
  county_place_id: BigIntCol | null;
  county_name: string | null;
}

/** The definition observation_place stores: the same columns. */
export type ObservationCurrentPlaceView = ObservationPlaceTable;

/** The observations whose stored place disagrees with that definition. */
export interface ObservationPlaceStaleView {
  inat_id: BigIntCol;
}

/** Two places at one administrative level — the tie observation_place breaks. */
export interface ObservationPlaceAmbiguousView {
  inat_id: BigIntCol;
  admin_level: number;
  places: number;
  names: string;
}

/** The locality a sample minted from an observation carries: the first
 *  comma-separated component of its place_guess that reads like a place name.
 *  Absent for an observation with no such component — the sample it mints
 *  blocks as missing_required_field, which the volunteer fixes upstream. */
export interface ObservationLocalityTable {
  inat_id: BigIntCol;
  locality: string;
  /** Which comma-separated component it came from, 1-based. */
  component: BigIntCol;
}

/** The definition observation_locality stores (schema/108): the same columns. */
export type ObservationCurrentLocalityView = ObservationLocalityTable;

/** The observations whose stored locality disagrees with that definition. */
export interface ObservationLocalityStaleView {
  inat_id: BigIntCol;
}

/** An observation the project's own fields say is a collection record: a
 *  sample number, a positive specimen count, a date. The single definition,
 *  shared by minting and by the unclaimed screen (beeline-e85). */
export interface ObservationSampleCandidateView {
  inat_id: BigIntCol;
  user_id: BigIntCol | null;
  user_login: string | null;
  sample_number: string;
  specimen_count: number;
  observed_on: ColumnType<Date, Date | string, Date | string>;
}

/** An observation naming a sample number that cannot become a sample. */
export interface ObservationSampleUnusableView {
  inat_id: BigIntCol;
  user_id: BigIntCol | null;
  user_login: string | null;
  observed_on: ColumnType<Date, Date | string, Date | string> | null;
  sample_number_raw: string | null;
  specimen_count_raw: string | null;
  reason: string;
}

/** A collection record whose observer the store holds no account for.
 *  Nothing mints it; beeline-e85's unclaimed screen reads this. */
export interface ObservationSampleUnresolvedView {
  inat_id: BigIntCol;
  user_id: BigIntCol | null;
  user_login: string | null;
  sample_number: string;
  specimen_count: number;
  observed_on: ColumnType<Date, Date | string, Date | string>;
}

/** An unresolved record with the program whose region it fell in (beeline-e85). */
export interface UnclaimedRecordView extends ObservationSampleUnresolvedView {
  state_province: string | null;
  county_name: string | null;
  program_id: number;
  program_code: string;
}

/** Unlinked collection records grouped into the sample each belongs to. */
export interface SampleMintGroupView {
  person_id: number;
  user_id: BigIntCol;
  sample_number: string;
  observed_on: ColumnType<Date, Date | string, Date | string>;
  observations: number;
  lead_inat_id: BigIntCol;
  specimen_count: number;
}

/** The iNaturalist accounts through which a sample's observations are found. */
export interface SampleMatchAccountView {
  sample_id: number;
  user_id: BigIntCol;
}

/** A group against the existing sample it is already recorded as. */
export interface SampleMintMatchView {
  person_id: number;
  sample_number: string;
  observed_on: ColumnType<Date, Date | string, Date | string>;
  lead_inat_id: BigIntCol;
  sample_id: number;
  inat_observation_id: BigIntCol | null;
}

/** A group matching two or more existing samples: neither linked nor minted.
 *  The alarm on the reconcile, in observation_place_ambiguous's idiom. */
export interface SampleMintAmbiguousView {
  person_id: number;
  sample_number: string;
  observed_on: ColumnType<Date, Date | string, Date | string>;
  lead_inat_id: BigIntCol;
  samples: number;
  sample_ids: string;
}

/** An existing sample that cites no observation and matches one. */
export interface SampleMintFreeLinkView {
  sample_id: number;
  lead_inat_id: BigIntCol;
  person_id: number;
  sample_number: string;
  observed_on: ColumnType<Date, Date | string, Date | string>;
}

/** What the next mint will create. */
export interface SampleMintPendingView {
  person_id: number;
  user_id: BigIntCol;
  sample_number: string;
  observed_on: ColumnType<Date, Date | string, Date | string>;
  observations: number;
  lead_inat_id: BigIntCol;
  specimen_count: number;
}

/** A sample in a member atlas's region with no sample_atlas row: the
 *  worklist the fill-only atlas refresh drains on every promotion
 *  (beeline-6e9 made the assignment writable). */
export interface SampleAtlasUnfilledView {
  sample_id: number;
  state_province: string;
  should_be: number;
}

/** A sample iNaturalist records in several observations. It cites one; this
 *  is what explains a count_mismatch on a printed sample whose count is
 *  right. An unprinted sample's count follows the observation it cites. */
export interface SampleMultiObservationView {
  sample_id: number;
  cited_inat_id: BigIntCol;
  other_observations: number;
  other_specimen_count: number;
}

/** A sample whose cited observation another sample also cites (beeline-15k); shape is the group's. */
export interface SampleSharedObservationView {
  sample_id: number;
  inat_observation_id: BigIntCol;
  samples_sharing: number;
  shape: "different_collectors" | "collector_unknown" | "same_date" | "same_number" | "duplicate" | "other";
}

// schema/109_views_sample_numbering.sql

/** An observation in a sampling project with its sample number left blank, not a sample (beeline-a04). */
export interface ObservationUnnumberedView {
  inat_id: BigIntCol;
  person_id: number;
  user_id: BigIntCol;
  user_login: string | null;
  observed_on: ColumnType<Date, Date | string, Date | string>;
  notes: string | null;
}

/** A number missing from a daily-numbering collector's run on one day (beeline-virz). */
export interface SampleNumberGapView {
  person_id: number;
  collected_on: ColumnType<Date, Date | string, Date | string>;
  season: number;
  sample_number: number;
}

/** A sample whose cited observation now reports a different number or date —
 *  the cost of never rewriting an existing sample, made visible. */
export interface SampleObservationNumberMismatchView {
  sample_id: number;
  inat_observation_id: BigIntCol;
  sample_number: string;
  observation_sample_number: string | null;
  date_start: ColumnType<Date, Date | string, Date | string>;
  date_end: ColumnType<Date, Date | string, Date | string>;
  observed_on: ColumnType<Date, Date | string, Date | string> | null;
  details: string;
}

/** Places an observation names that the cache has never been asked about —
 *  neither cached nor recorded as gone. */
export interface InatPlaceUncachedView {
  inat_place_id: BigIntCol;
}

// schema/070_jobs.sql

export type JobOutcome = "succeeded" | "failed";

export interface JobRunTable {
  entity_id: Generated<number>;
  job_name: string;
  started_at: Timestamped;
  completed_at: ColumnType<Date, Date | string, Date | string> | null;
  outcome: JobOutcome | null;
  detail: string | null;
  sla_breaches: Generated<number>;
}

/** The start of a download of an archive for upload to Ecdysis (beeline-8dx9.12, schema/177). */
export interface EcdysisUploadDownloadTable {
  entity_id: Generated<number>;
  collection: string;
  year: number;
  include_taxon_obscured: boolean;
  include_observer_obscured: boolean;
  planned_specimens: number;
  read_at: Timestamped;
  person_id: number | null;
  started_at: Timestamped;
}

/** The end of such a download. */
export interface EcdysisUploadDownloadCompletedTable {
  download_id: number;
  specimens: number;
  completed_at: Timestamped;
}

/** A specimen such a download held. */
export interface EcdysisUploadDownloadSpecimenTable {
  download_id: number;
  specimen_id: number;
  catalog_number: string;
}

/** One step of a night job's run (beeline-e1xg). */
export interface JobStepTable {
  job_run_id: number;
  step_number: number;
  label: string;
  /** Written as an ISO string: kysely-duckdb cannot bind a Date. */
  started_at: ColumnType<Date, string, string>;
  duration_ms: number;
  cpu_ms: number;
  stolen_ms: number | null;
  failed: boolean;
  rss_mb: number;
  peak_mb: number | null;
  duckdb_mb: number | null;
  duckdb_spilled_mb: number | null;
  heap_mb: number;
}

// schema/000_schema_migration.sql
export interface SchemaMigrationTable {
  name: string;
  applied_at: Generated<Date>;
}

// Derived views (schema/1xx) — read-only.

export interface QcFindingView {
  sample_id: number | null;
  specimen_id: number | null;
  rule_name: string;
  details: string | null;
  /**
   * Set only by the one rule whose detail is a scientific name rather than
   * prose about one, so the view can render it through TaxonName instead of
   * as a machine value (beeline-dys). Rank travels with it because that is
   * what decides italics.
   */
  detail_taxon_name: string | null;
  detail_taxon_rank: string | null;
}

/**
 * Every finding keyed to the sample it belongs to, whether it arrived on the
 * sample or on one of its specimens. The one roll-up both printability and the
 * listings' flag chips read (beeline-2c3.29).
 */
export interface SampleQcFindingView {
  sample_id: number | null;
  specimen_id: number | null;
  rule_name: string;
  details: string | null;
  detail_taxon_name: string | null;
  detail_taxon_rank: string | null;
}

/**
 * One row, about today in Oregon: the current season (this calendar year), and
 * the first day of the oldest active season — last season stays active until
 * 1 March.
 */
export interface SeasonView {
  current_season: number;
  active_since: Date;
}

/** Samples from a settled season — still flagged and still editable, just not asking. */
export interface SettledSampleView {
  sample_id: number;
}

/** Settled samples staff have not released for printing: the ones that never print (beeline-3vs.7). */
export interface SettledUnreleasedSampleView {
  sample_id: number;
}

/** Samples carrying a blocking finding, by either route it can arrive on. */
export interface BlockingSampleView {
  sample_id: number;
}

export interface PrintableSampleView {
  sample_id: number;
}

export interface PendingPrintSampleView {
  sample_id: number;
  /** Labels still to come: the free declared places, plus the free places up to an open request's place. */
  pending_count: number;
  /** Of pending_count, the labels for additional specimens (beeline-3vs.10). */
  additional_count: number;
}

/** A sample waiting for the nightly to place it, and the labels it will print once placed, counted as pending_print_sample counts (schema/150). */
export interface SampleAwaitingPlacePendingView {
  sample_id: number;
  pending_count: number;
}

// schema/155_views_print_run.sql

export type PrintRunState = "prepared" | "approved" | "printed" | "mailed" | "canceled";

export interface PrintRunStateView {
  print_run_id: number;
  state: PrintRunState;
  label_count: number;
  sheet_count: number;
  sample_count: number;
  collector_count: number;
  /** Of label_count, how many are reprints (printed_label_reprint). */
  reprint_count: number;
}

/** Labels whose run did not mint the number they carry: reprints. */
export interface PrintedLabelReprintView {
  print_run_id: number;
  specimen_id: number;
}

/** A field a label in an unprinted run shows differently from its sample now (printed_label_out_of_date). */
export type OutOfDateField = "locality" | "county" | "state_province" | "country" | "coordinates" | "elevation" | "dates" | "method";

export interface PrintedLabelOutOfDateView {
  print_run_id: number;
  specimen_id: number;
  sample_id: number;
  field: OutOfDateField;
  on_label: string | null;
  now: string | null;
}

/** Reprint requests not withdrawn and not yet taken by an uncanceled run; printable_reprint and print_scope_reprint narrow it. */
export interface PendingReprintView {
  reprint_request_id: number;
  specimen_id: number;
  sample_id: number;
  requested_by: number;
  requested_at: Date;
  reason: ReprintReason | null;
  note: string | null;
  send_to_person_id: number | null;
}

/** Reprint requests whose latest queue event names a person (schema/155). */
export interface ReprintQueuePersonView {
  reprint_request_id: number;
  person_id: number;
  decided_by: number;
  decided_at: Date;
  note: string | null;
}

/** Samples whose latest queue event names a person and that no run has answered yet (schema/155). */
export interface SampleQueuePersonView {
  sample_id: number;
  person_id: number;
  decided_by: number;
  decided_at: Date;
  note: string | null;
}

/** What a queued sample has come to: its labels can print (waiting) or cannot yet (held) (schema/171). */
export type PrintQueueSampleStatus = "waiting" | "held";

/** One sample in a person's print queue, with how many labels it has waiting and its status. */
export interface PrintQueueSampleView {
  person_id: number;
  sample_id: number;
  sample_number: string;
  decided_by: number;
  decided_at: Date;
  note: string | null;
  labels: number;
  status: PrintQueueSampleStatus;
}

/** Each pending reprint that is in a person's print queue. */
export interface PendingReprintQueueView {
  reprint_request_id: number;
  specimen_id: number;
  sample_id: number;
  queue_person_id: number;
}

/** What a queued reprint has come to: waiting, held, answered or withdrawn (schema/155). */
export type PrintQueueStatus = "waiting" | "held" | "answered" | "withdrawn";

/** One reprint request in a person's print queue, with its status. */
export interface PrintQueueView {
  person_id: number;
  reprint_request_id: number;
  specimen_id: number;
  sample_id: number;
  field_number: string | null;
  requested_by: number;
  requested_at: Date;
  reason: ReprintReason | null;
  note: string | null;
  send_to_person_id: number | null;
  decided_by: number;
  decided_at: Date;
  status: PrintQueueStatus;
}

/** A label that goes to someone other than its sample's collector, and who. */
export interface PrintedLabelRecipientView {
  print_run_id: number;
  specimen_id: number;
  reprint_request_id: number;
  recipient_person_id: number;
}

/** The pending samples an unscoped run freezes. */
export interface PrintScopeSampleView {
  sample_id: number;
  pending_count: number;
  additional_count: number;
}

/** Samples with a label on paper: locked against upstream date, locality and coordinates. */
export interface PrintedSampleView {
  sample_id: number;
}

/** Per sample with labels in a live, unmailed run: still printing, or printed and not yet mailed. */
export interface SampleLabelInProgressView {
  sample_id: number;
  printing_count: number;
  printed_count: number;
  printed_at: Date | null;
  /** The same counts for the labels going to the sample's collector alone: what the front page reads. */
  collector_printing_count: number;
  collector_printed_count: number;
  collector_printed_at: Date | null;
}

export interface SpecimenLabelView {
  specimen_id: number;
  print_run_id: number;
  sheet: number;
  cell: number;
  number_text: string;
  state: PrintRunState;
  prepared_at: Date;
  approved_at: Date | null;
  printed_at: Date | null;
  mailed_at: Date | null;
  canceled_at: Date | null;
  /** The run did not mint this number: a reprint. */
  reprint: boolean;
  /** The run finished at printing because its printer kept every label: mailed_at is the printing time, nothing was posted. */
  kept_by_printer: boolean;
}

export interface PrintRunAllToPersonView {
  print_run_id: number;
  person_id: number;
}

export interface PrintRunKeptByPrinterView {
  print_run_id: number;
  person_id: number;
}

export interface SpecimenMintedFieldNumberView {
  specimen_id: number;
  field_number: string;
  print_run_id: number;
  minted_at: Date;
}

export interface SpecimenFieldNumberStaleView {
  specimen_id: number;
  carried: string | null;
  minted: string;
}

export interface MintedFieldNumberCollisionView {
  field_number: string;
  minted_for: number | null;
  also_on: number;
}

// schema/117_views_animal_tree.sql

/** animal with the parent it is filed under now. The only way to read a node's parent. */
export interface AnimalTreeView {
  entity_id: number;
  filed_under_id: number | null;
  rank: string;
  scientific_name: string;
  authorship: string | null;
  ecdysis_tid: BigIntCol | null;
}

export interface AnimalAnchorView {
  entity_id: number;
  anchor_id: number;
  anchor_tid: BigIntCol | null;
}

export interface AnimalFilingChainView {
  node_id: number;
  anchor_id: number;
  tid: BigIntCol;
  pos: number;
}

export interface AnimalFilingRuleView {
  entity_id: number;
  filed_under_tid: BigIntCol;
  target_id: number | null;
  filed_under_id: number | null;
  created_under_id: number | null;
  source: string;
}

export interface AnimalFilingStaleView {
  entity_id: number;
  rank: string;
  scientific_name: string;
  source: string;
  filed_under_tid: BigIntCol;
  should_be_under_id: number | null;
  target_id: number | null;
  is_under_id: number | null;
}

// schema/118_views_animal_ecdysis.sql

export type AnimalEcdysisStanding = "accepted" | "synonym" | "homonym" | "absent" | "not loaded";

export interface AnimalEcdysisMatchView {
  entity_id: number;
  status: "accepted" | "synonym";
  candidates: bigint;
  tid: bigint | null;
}

export interface AnimalEcdysisView {
  entity_id: number;
  rank: string;
  scientific_name: string;
  ecdysis_tid: bigint | null;
  standing: AnimalEcdysisStanding;
  /** For a synonym, the name Ecdysis files it under. */
  accepted_name: string | null;
}

/** Curation rows the loaded thesaurus has moved from under (schema/118). */
export interface AnimalCurationStaleView {
  animal_id: number;
  rank: string;
  scientific_name: string;
  kind: CurationKind;
  ecdysis_fetched_on: Date;
  fetched_on: Date;
  problem: string;
}

export interface AnimalEcdysisStaleView {
  entity_id: number;
  rank: string;
  scientific_name: string;
  ecdysis_tid: bigint | null;
  matched_tid: bigint | null;
}

/** schema/119: where Discover Life would file each species among the subgenera (beeline-pcno). */
export type DiscoverlifeOutcome = "placed" | "no_subgenus" | "ambiguous" | "other_genus" | "absent" | "not_loaded";
export interface AnimalDiscoverlifeSubgenusView {
  species_id: number;
  species_name: string;
  genus_id: number | null;
  genus_name: string | null;
  outcome: DiscoverlifeOutcome;
  matched_by: "accepted" | "synonym" | null;
  subgenus: string | null;
  target_name: string | null;
  target_animal_id: number | null;
  target_ecdysis_standing: "accepted" | "synonym" | "absent" | null;
  target_ecdysis_tid: bigint | null;
  ecdysis_subgenus: string | null;
}

// schema/075_events.sql, schema/176_view_event_kind_unlisted.sql (src/event.ts is the only writer)

/**
 * One thing on a program's calendar (beeline-2zej.1.4). A DATE or TIME is written as a string ('2027-06-12',
 * '18:00:00'), and kysely-duckdb reads a DATE as a Date in the machine's zone and a TIME as a DuckDB value object,
 * so src/event.ts reads them with CAST(... AS TEXT) and nothing else should select them through Kysely.
 */
export interface EventTable {
  entity_id: Generated<number>;
  program_id: number;
  /** An event_kind code; plain text, checked by the view event_kind_unlisted. */
  kind: string;
  collecting: boolean;
  name: string;
  series: string | null;
  details: string | null;
  date_start: string;
  date_end: string;
  /** Wall clock in time_zone, 'HH:MM:SS'. A time needs a zone; a zone may stand without a time. */
  time_start: string | null;
  time_end: string | null;
  time_zone: string | null;
  cancelled_at: Date | null;
  created_by: number;
  created_at: Generated<Date>;
}

export interface EventKindTable {
  code: string;
  name: string;
}

export interface EventPlaceTable {
  event_id: number;
  name: string;
  /** Both or neither. */
  latitude: number | null;
  longitude: number | null;
}

export interface EventOnlineTable {
  event_id: number;
  url: string;
}

export interface EventRegistrationTable {
  event_id: number;
  url: string;
  register_by: string | null;
}

/** One row per field changed after an event was created; append-only. */
export interface EventChangeTable {
  /** Shared by the rows of one request; drawn from entity_id_seq, so it orders changes. With field, the key. */
  change_id: number;
  event_id: number;
  changed_at: Date | string;
  /** Null: made outside Beeline and loaded afterwards, by someone not known. */
  author_id: number | null;
  /** form, api or load (src/event.ts); plain text, no CHECK. */
  source: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  reason: string | null;
}

export interface EventKindUnlistedView {
  event_id: number;
  kind: string;
}

// schema/080_newsletters.sql (src/app/newsletters.ts and src/app/api-newsletters.ts are the only writers)

/** A newsletter a program emails, such as Master Melittology's communique (beeline-2zej.7). Configuration, not an entity. */
export interface NewsletterTable {
  slug: string;
  program_id: number;
  name: string;
  /** The mailing list's List-Id, for the program that reads the mailbox; null until recorded. */
  list_id: string | null;
  /** Who may read it, as mayReadNewsletter understands it: signed_in. */
  readers: string;
}

/** An address whose messages count as an issue; lower case. */
export interface NewsletterSenderTable {
  newsletter: string;
  address: string;
  added_at: Generated<Date>;
}

/**
 * One emailed issue; never updated. issue_date is a DATE, which kysely-duckdb reads as a Date in the machine's zone,
 * so the code that reads it uses CAST(issue_date AS TEXT) and nothing else should select it through Kysely.
 */
export interface NewsletterIssueTable {
  entity_id: Generated<number>;
  newsletter: string;
  message_id: string;
  sent_at: Date | string;
  /** The Pacific calendar day of sent_at, 'YYYY-MM-DD'. */
  issue_date: string;
  subject: string;
  /** The HTML as received: cleaned when a page is drawn, and in no API answer. */
  source_html: string;
  source_text: string;
  received_at: Generated<Date>;
}

export interface NewsletterIssueImageTable {
  issue_id: number;
  cid: string;
  /** Lower-case hex SHA-256 of the bytes, and the name of the file. */
  sha256: string;
  /** From the first bytes: image/png, image/jpeg, image/gif or image/webp. */
  content_type: string;
}

export interface NewsletterIssueWithdrawalTable {
  issue_id: number;
  withdrawn_by: number;
  withdrawn_at: Generated<Date>;
}

export interface Database {
  schema_migration: SchemaMigrationTable;
  person: PersonTable;
  inat_account: InatAccountTable;
  person_orcid: PersonOrcidTable;
  inat_user_orcid: InatUserOrcidTable;
  person_orcid_of_record: PersonOrcidOfRecordView;
  person_orcid_shared: PersonOrcidSharedView;
  person_membership: PersonMembershipTable;
  person_admin: PersonAdminTable;
  person_delegate: PersonDelegateTable;
  shared_login_number_range: SharedLoginNumberRangeTable;
  ideal_logic_registrant: IdealLogicRegistrantTable;
  ideal_logic_email_fingerprint: IdealLogicEmailFingerprintTable;
  announcement_baseline: AnnouncementBaselineTable;
  announcement_addition: AnnouncementAdditionTable;
  old_label_sheet: OldLabelSheetTable;
  old_printed_label: OldPrintedLabelTable;
  old_printed_label_link: OldPrintedLabelLinkTable;
  old_label_batch: OldLabelBatchTable;
  old_label_link_current: OldLabelLinkCurrentView;
  old_label_specimen: OldLabelSpecimenView;
  person_registration_event: PersonRegistrationEventTable;
  person_registration: PersonRegistrationView;
  person_mailing_event: PersonMailingEventTable;
  person_mailing_instruction: PersonMailingInstructionView;
  person_expert_event: PersonExpertEventTable;
  expert_determiner: ExpertDeterminerView;
  expert_coverage: ExpertCoverageTable;
  expert_coverage_rule: ExpertCoverageRuleView;
  expert_coverage_stale: ExpertCoverageStaleView;
  determiner_alias: DeterminerAliasTable;
  determination_by_source: DeterminationBySourceView;
  determination_judged: DeterminationJudgedView;
  program: ProgramTable;
  program_abbreviation: ProgramAbbreviationTable;
  program_lead: ProgramLeadTable;
  atlas_printing: AtlasPrintingTable;
  atlas_region: AtlasRegionTable;
  animal: AnimalTable;
  animal_curation: AnimalCurationTable;
  animal_filing: AnimalFilingTable;
  ecdysis_taxon: EcdysisTaxonTable;
  ecdysis_adoptable: EcdysisAdoptableTable;
  discoverlife_name: DiscoverlifeNameTable;
  sample: SampleTable;
  elevation_source: ElevationSourceTable;
  sample_location: SampleLocationTable;
  sample_locality_candidate: SampleLocalityCandidateTable;
  area: AreaTable;
  sample_area_derivation: SampleAreaDerivationTable;
  sample_area: SampleAreaTable;
  sample_collector: SampleCollectorTable;
  specimen: SpecimenTable;
  determination: DeterminationTable;
  ecdysis_identification: EcdysisIdentificationTable;
  determination_merged: DeterminationMergedTable;
  specimen_catalog_number: SpecimenCatalogNumberTable;
  specimen_gbif_occurrence: SpecimenGbifOccurrenceTable;
  specimen_disposition: SpecimenDispositionTable;
  worksheet_determination: WorksheetDeterminationTable;
  legacy_duplicate_record: LegacyDuplicateRecordTable;
  upload: UploadTable;
  upload_applied: UploadAppliedTable;
  upload_collector: UploadCollectorTable;
  upload_sample_outcome: UploadSampleOutcomeTable;
  sample_deletion: SampleDeletionTable;
  animal_caste: AnimalCasteTable;
  determination_draft: DeterminationDraftTable;
  determination_batch: DeterminationBatchTable;
  animal_castes: AnimalCastesView;
  sample_season: SampleSeasonView;
  qc_rule: QcRuleTable;
  sample_promotion_finding: SamplePromotionFindingTable;
  sample_hold: SampleHoldTable;
  sample_state: SampleStateTable;
  sample_change: SampleChangeTable;
  sample_print_release_event: SamplePrintReleaseEventTable;
  sample_place_stamped: SamplePlaceStampedTable;
  sample_print_release: SamplePrintReleaseView;
  sample_follows_point: SampleFollowsPointView;
  sample_county_follows_district: SampleCountyFollowsDistrictView;
  sample_district_point: SampleDistrictPointView;
  sample_awaiting_place: SampleAwaitingPlaceView;
  qc_rule_unwaivable: QcRuleUnwaivableTable;
  sample_qc_waiver: SampleQcWaiverTable;
  sample_legacy_observation: SampleLegacyObservationTable;
  sync_run: SyncRunTable;
  specimen_number_field: SpecimenNumberFieldTable;
  museum_catalog_prefix: MuseumCatalogPrefixTable;
  specimen_observation_load: SpecimenObservationLoadTable;
  specimen_observation_seen: SpecimenObservationSeenTable;
  specimen_observation: SpecimenObservationTable;
  specimen_observation_candidate: SpecimenObservationCandidateView;
  specimen_observation_field_link: SpecimenObservationFieldLinkView;
  specimen_observation_link: SpecimenObservationLinkTable;
  specimen_observation_unlinked: SpecimenObservationUnlinkedTable;
  specimen_observation_stale: { inat_id: bigint };
  specimen_observation_link_stale: { inat_id: bigint };
  specimen_observation_unlinked_stale: { inat_id: bigint };
  observation_field: ObservationFieldTable;
  job_run: JobRunTable;
  ecdysis_upload_download: EcdysisUploadDownloadTable;
  ecdysis_upload_download_completed: EcdysisUploadDownloadCompletedTable;
  ecdysis_upload_download_specimen: EcdysisUploadDownloadSpecimenTable;
  job_step: JobStepTable;
  determination_of_record: DeterminationOfRecordView;
  qc_finding: QcFindingView;
  sample_qc_finding: SampleQcFindingView;
  blocking_sample: BlockingSampleView;
  season: SeasonView;
  settled_sample: SettledSampleView;
  settled_unreleased_sample: SettledUnreleasedSampleView;
  animal_rank: AnimalRankTable;
  determination_misplaced_qualifier: DeterminationMisplacedQualifierView;
  expert_identification: ExpertIdentificationView;
  sample_primary_collector: SamplePrimaryCollectorView;
  sample_primary_collector_invalid: SamplePrimaryCollectorInvalidView;
  sample_atlas: SampleAtlasTable;
  sample_entry: SampleEntryTable;
  method: MethodTable;
  sample_method: SampleMethodTable;
  method_text: MethodTextTable;
  sample_without_method: SampleWithoutMethodView;
  sample_method_out_of_step: SampleMethodOutOfStepView;
  sample_kind_method_mismatch: SampleKindMethodMismatchView;
  sample_date_override: SampleDateOverrideTable;
  sample_locality_override: SampleLocalityOverrideTable;
  sample_locality_override_stale: SampleLocalityOverrideStaleView;
  sample_locality_override_diverged: SampleLocalityOverrideDivergedView;
  sample_host_override: SampleHostOverrideTable;
  sample_host_override_stale: SampleHostOverrideStaleView;
  sample_host_override_diverged: SampleHostOverrideDivergedView;
  sample_location_override: SampleLocationOverrideTable;
  sample_location_override_stale: SampleLocationOverrideStaleView;
  sample_location_override_diverged: SampleLocationOverrideDivergedView;
  observation_location: ObservationLocationView;
  elevation_derivation_limit: ElevationDerivationLimitView;
  coordinate_precision_rule: CoordinatePrecisionRuleView;
  sample_coordinate_limit: SampleCoordinateLimitView;
  observation_locality: ObservationLocalityTable;
  observation_current_locality: ObservationCurrentLocalityView;
  observation_locality_stale: ObservationLocalityStaleView;
  observation_sample_candidate: ObservationSampleCandidateView;
  observation_sample_unusable: ObservationSampleUnusableView;
  observation_sample_unresolved: ObservationSampleUnresolvedView;
  unclaimed_record: UnclaimedRecordView;
  sample_match_account: SampleMatchAccountView;
  sample_mint_group: SampleMintGroupView;
  sample_mint_match: SampleMintMatchView;
  sample_mint_ambiguous: SampleMintAmbiguousView;
  sample_mint_free_link: SampleMintFreeLinkView;
  sample_mint_pending: SampleMintPendingView;
  sample_atlas_unfilled: SampleAtlasUnfilledView;
  sample_multi_observation: SampleMultiObservationView;
  sample_shared_observation: SampleSharedObservationView;
  sample_observation_number_mismatch: SampleObservationNumberMismatchView;
  observation_unnumbered: ObservationUnnumberedView;
  sample_number_gap: SampleNumberGapView;
  sample_elevation_unsupportable: SampleElevationUnsupportableView;
  sample_elevation_stale: SampleElevationStaleView;
  observation_host: ObservationHostView;
  sample_geoprivacy_stale: SampleGeoprivacyStaleView;
  sample_elevation_pending: SampleElevationPendingView;
  sample_locality_candidate_current: SampleLocalityCandidateCurrentView;
  sample_locality_suggestion_current: SampleLocalitySuggestionCurrentView;
  sample_area_current: SampleAreaCurrentView;
  sample_ecoregion_missing: SampleEcoregionMissingView;
  sample_place_disagreement: SamplePlaceDisagreementView;
  printable_sample: PrintableSampleView;
  pending_print_sample: PendingPrintSampleView;
  sample_awaiting_place_pending: SampleAwaitingPlacePendingView;
  print_run: PrintRunTable;
  print_run_person: PrintRunPersonTable;
  print_run_all_to_person: PrintRunAllToPersonView;
  print_run_kept_by_printer: PrintRunKeptByPrinterView;
  print_queue_event: PrintQueueEventTable;
  minted_field_number: MintedFieldNumberTable;
  printed_label: PrintedLabelTable;
  reprint_request: ReprintRequestTable;
  additional_specimen_request: AdditionalSpecimenRequestTable;
  additional_specimen_label: AdditionalSpecimenLabelTable;
  additional_specimen_request_state: AdditionalSpecimenRequestStateView;
  specimen_from_request: SpecimenFromRequestView;
  sample_specimen_total: SampleSpecimenTotalView;
  specimen_stage: SpecimenStageView;
  sample_specimen_stage_part: SampleSpecimenStagePartView;
  sample_specimen_stage: SampleSpecimenStageView;
  legacy_copy: LegacyCopyTable;
  printed_label_reprint: PrintedLabelReprintView;
  printed_label_out_of_date: PrintedLabelOutOfDateView;
  pending_reprint: PendingReprintView;
  printed_label_recipient: PrintedLabelRecipientView;
  printable_reprint: PendingReprintView;
  print_scope_reprint: PendingReprintView;
  reprint_queue_person: ReprintQueuePersonView;
  sample_queue_person: SampleQueuePersonView;
  print_queue_sample: PrintQueueSampleView;
  pending_reprint_queue: PendingReprintQueueView;
  print_queue: PrintQueueView;
  print_run_state: PrintRunStateView;
  print_scope_sample: PrintScopeSampleView;
  printed_sample: PrintedSampleView;
  specimen_label: SpecimenLabelView;
  sample_label_in_progress: SampleLabelInProgressView;
  specimen_minted_field_number: SpecimenMintedFieldNumberView;
  specimen_field_number_stale: SpecimenFieldNumberStaleView;
  minted_field_number_collision: MintedFieldNumberCollisionView;
  observation_field_stale: ObservationFieldStaleView;
  observation_sample_number_conflict: ObservationSampleNumberConflictView;
  inat_place: InatPlaceTable;
  inat_place_absent: InatPlaceAbsentTable;
  observation_absent: ObservationAbsentTable;
  observation_place: ObservationPlaceTable;
  observation_current_place: ObservationCurrentPlaceView;
  observation_place_stale: ObservationPlaceStaleView;
  observation_place_ambiguous: ObservationPlaceAmbiguousView;
  inat_place_uncached: InatPlaceUncachedView;
  inat_taxon: InatTaxonTable;
  inat_taxon_ancestor: InatTaxonAncestorTable;
  inat_taxon_replacement: InatTaxonReplacementTable;
  inat_taxon_absent: InatTaxonAbsentTable;
  inat_taxon_not_a_host: InatTaxonNotAHostTable;
  inat_taxon_known_absent: InatTaxonKnownAbsentView;
  inat_taxon_uncached: InatTaxonUncachedView;
  plant_list: PlantListTable;
  plant_list_entry: PlantListEntryTable;
  plant_proper_noun: PlantProperNounTable;
  plant_name_to_set: PlantNameToSetView;
  plant_name_sentence_case: PlantNameSentenceCaseView;
  plant_inat_common_name: PlantInatCommonNameView;
  plant_name_lookup: PlantNameLookupTable;
  plant_name_lookup_hit: PlantNameLookupHitTable;
  plant_name_lookup_hit_replacement: PlantNameLookupHitReplacementTable;
  plant_name_wanted: PlantNameWantedView;
  plant_name_normal: PlantNameNormalView;
  plant_name_shape: PlantNameShapeView;
  plant_expected_rank: PlantExpectedRankView;
  plant_list_entry_name: PlantListEntryNameView;
  plant_name_unlooked: PlantNameUnlookedView;
  plant_name_hit_current: PlantNameHitCurrentView;
  plant_name_resolution: PlantNameResolutionView;
  plant_list_entry_taxon: PlantListEntryTaxonView;
  plant_list_entry_unmatched: PlantListEntryUnmatchedView;
  plant_list_taxon_shared: PlantListTaxonSharedView;
  plant_list_entry_several_names: PlantListEntrySeveralNamesView;
  plant_list_entry_common_name: PlantListEntryCommonNameView;
  plant_taxon_common_name: PlantTaxonCommonNameView;
  inat_taxon_replacement_end: InatTaxonReplacementEndView;
  inat_taxon_current: InatTaxonCurrentView;
  plant_common_name_cache: PlantCommonNameCacheTable;
  plant_common_name_stale: PlantCommonNameStaleView;
  inat_taxon_current_named: InatTaxonCurrentNamedView;
  sample_host: SampleHostView;
  host_name_taxon_cache: HostNameTaxonCacheTable;
  host_name_taxon: HostNameTaxonView;
  host_name_taxon_stale: HostNameTaxonStaleView;
  sample_host_unresolved: SampleHostUnresolvedView;
  inat_taxon_recheck: InatTaxonRecheckView;
  inat_taxon_stalest: InatTaxonStalestView;
  animal_ecdysis: AnimalEcdysisView;
  animal_tree: AnimalTreeView;
  animal_anchor: AnimalAnchorView;
  animal_filing_chain: AnimalFilingChainView;
  animal_filing_rule: AnimalFilingRuleView;
  animal_filing_stale: AnimalFilingStaleView;
  animal_ecdysis_match: AnimalEcdysisMatchView;
  animal_ecdysis_stale: AnimalEcdysisStaleView;
  animal_curation_stale: AnimalCurationStaleView;
  animal_discoverlife_subgenus: AnimalDiscoverlifeSubgenusView;
  inat_sign_in: InatSignInTable;
  session: SessionTable;
  api_key: ApiKeyTable;
  api_key_use: ApiKeyUseTable;
  person_activity: PersonActivityTable;
  impersonation: ImpersonationTable;
  event: EventTable;
  event_kind: EventKindTable;
  event_place: EventPlaceTable;
  event_online: EventOnlineTable;
  event_registration: EventRegistrationTable;
  event_change: EventChangeTable;
  event_kind_unlisted: EventKindUnlistedView;
  newsletter: NewsletterTable;
  newsletter_sender: NewsletterSenderTable;
  newsletter_issue: NewsletterIssueTable;
  newsletter_issue_image: NewsletterIssueImageTable;
  newsletter_issue_withdrawal: NewsletterIssueWithdrawalTable;
}
