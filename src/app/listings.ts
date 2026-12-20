import { createHash } from "node:crypto";
import { sql, type Expression, type ExpressionBuilder, type Kysely, type RawBuilder, type SelectQueryBuilder, type SqlBool } from "kysely";
import { REPRINT_BLOCKER, type ReprintBlocker } from "../print-run.js";
import { reportError } from "./error-reporting.js";
import type { CsvTiming } from "./request-timing.js";
import { PROGRAM_MEMBERSHIP, type AreaKind, type Database, type DeterminationQualifier, type SampleKind } from "../model.js";
import { observationFromSearch } from "./observation-search.js";
import { likeContains, likePrefix } from "./like-pattern.js";
import { labelName } from "../person-name.js";
import { dateText } from "../label-text.js";
import { orcidUrl } from "../orcid.js";
import { ECDYSIS_COLLECTIONS } from "../fetch-ecdysis.js";
import { plantRelationship } from "../trap-method.js";
import { areaDisplayName } from "../area-name.js";
import { loadTaxonSpellings, spellingGroup, spellingPairs, type TaxonSpellingRow } from "../taxon-spellings.js";
import { defineListing, fieldOf, type ApiText, type QueryOf, type Reject } from "./listing-definition.js";
import type { Messages } from "./messages/index.js";
import { en } from "./messages/en.js";
import { labelsInRunSql } from "../labels-in-run.js";
import { xlsxWriter, type XlsxWriterOptions } from "./xlsx.js";

/**
 * Browsing the collection: the query layer behind /samples and /specimens.
 *
 * The QC home answers "what needs my attention"; these listings answer
 * "what is there" — their own collecting by default, and an atlas or the
 * whole program for anyone who asks, volunteers included: a volunteer can
 * see every record, at minimum what iNaturalist already shows them (Peter,
 * 2026-10-23, beeline-20w3). Scope, filters, and page all live in the query
 * string, so a filtered listing is a URL anyone can paste into an email
 * (beeline-2c3.21).
 *
 * Coordinates ride along, with one exception, which is what iNaturalist
 * itself withholds. Where a sample's observation is obscured or private
 * there — the observer's own geoprivacy, or a host plant iNaturalist treats
 * as rare — somebody who is neither staff nor one of its collectors gets no
 * location for it: no coordinates, uncertainty or elevation, no locality,
 * and for a private observation no county. iNaturalist's own shifted point
 * is not offered in their place; nobody has a use for it yet. The rule is
 * applied in the query (`withheld`), not in the view, so the place filter
 * and the place sort read the hidden values too and a search cannot find a
 * record by a locality it would not show. What a row carries otherwise
 * travels with it: a record whose coordinates are obscured upstream says so
 * in its own columns, so nothing is republished in ignorance.
 */

/** Rows per page. Big enough to scan, small enough to render fast. */
export const PAGE_SIZE = 50;
/**
 * The cap on the People download, which is built in one piece: a roster is
 * hundreds of rows, so this is a guard rather than a limit anyone meets. The
 * samples and specimens downloads stream the whole selection (csvStream).
 */
export const CSV_ROW_LIMIT = 20_000;

const exportStampParts = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZone: "America/Los_Angeles",
});

/**
 * A download's file name, stamped with when it was taken (GitHub #106):
 * `beeline-samples-2026-09-28-140507.csv`. Two exports of one listing are two
 * versions of it, and a browser saving both as `beeline-samples (1).csv`
 * leaves nobody able to say which is newer. Pacific time, as every instant
 * the app shows is, and to the second; year first so the names sort in the
 * order they were taken; no colons, which Windows refuses in a file name.
 */
export function exportFilename(base: string, at: Date, extension = "csv"): string {
  const p = Object.fromEntries(exportStampParts.formatToParts(at).map((x) => [x.type, x.value]));
  return `${base}-${p.year}-${p.month}-${p.day}-${p.hour}${p.minute}${p.second}.${extension}`;
}

/** The viewer's own collecting: where a listing starts. */
export const MINE = "mine";
/** Every atlas at once. */
export const ALL = "all";
/**
 * Collected somewhere no member atlas covers: Nevada, Kansas, the Yukon —
 * 632 samples that are real Master Melittologist records and were reachable
 * only through ALL (beeline-lcl). A scope, not a membership: most of them are
 * atlas members travelling, which is why `member` is a separate control.
 */
export const OUTSIDE = "outside";
/**
 * The National Wildlife Refuges program (beeline-t0rh). Not an atlas, so no
 * state assigns a sample to it: a sample is its program's when its true point
 * lies inside a refuge area (schema/038), the one fact that identifies it
 * until the program is linked to its refuges (beeline-8zlh). Also an atlas's
 * sample by state, and both choices find it.
 */
export const REFUGES = "NWR";
/** Master Melittology, the catch-all program: today exactly the samples no atlas covers, as OUTSIDE finds. */
export const CATCH_ALL = "MM";

/**
 * Whose records, by where their collector belongs — the other axis, and it
 * genuinely is a second one. Scope asks where a sample was collected; this
 * asks who collected it, and the two disagree for every OBA volunteer's
 * Nevada trip.
 */
export type MemberFilter = string;
/** Nobody has recorded where this collector belongs — not "no atlas applies". */
export const MEMBER_UNRECORDED = "unrecorded";
/** Any membership: the filter off. */
export const MEMBER_ANY = "";

/**
 * QC status as a filter: the three buckets a row's chip can show, and they
 * are disjoint. "warning" means warnings *and no blocking finding*, which
 * is the question a person actually asks ("what is only a heads-up?").
 */
export type QcStatus = "any" | "flagged" | "blocking" | "warning" | "clean" | "locality";

/**
 * Every QC rule, for the "kind of flag" filter in the Specimens column's menu (beeline-ik0d, beeline-8jj2.4).
 * The schema is the authority (qc_rule, schema/050); a test holds this list
 * to it, as it holds the message catalog's keys.
 */
export const QC_RULE_NAMES = [
  "missing_required_field",
  "missing_recommended_field",
  "obscured_no_true_coordinates",
  "locality_format",
  "place_unabbreviated",
  "place_unrecognised",
  "coordinate_uncertainty",
  "coordinate_out_of_region",
  "non_tracheophyte_host",
  "duplicate_sample_number",
  "count_mismatch",
  "count_below_printed",
  "within_sample_disagreement",
  "observation_missing_upstream",
  "observation_date_differs",
  "staff_hold",
] as const;
export type QcRuleName = (typeof QC_RULE_NAMES)[number];
export const QC_STATUSES = ["any", "flagged", "blocking", "warning", "clean", "locality"] as const;

/**
 * Whether a specimen has been determined. A taxon name only ever finds
 * determined specimens, so the gap — "what is still waiting for a name?" —
 * needs its own control (Peter, 2026-08-23).
 */
export type DeterminationState = (typeof DETERMINATION_STATES)[number];
/**
 * How far a specimen's determination of record goes (beeline-o9rd). `determined`
 * and `undetermined` are the original two and keep their meaning. The rest
 * split the determined by rank, read off `animal_rank.ordinal` (schema/020):
 * `coarse` is named only above genus (family, order, ...), `genus` is genus or
 * subgenus and nothing finer, `species` is species or subspecies, and
 * `from_genus` is genus or anything finer, which is what a volunteer means by
 * "named".
 */
export const DETERMINATION_STATES = ["any", "determined", "undetermined", "coarse", "genus", "species", "from_genus"] as const;

/** The ordinals the bands break at; the ranks themselves are in schema/020, and a test pins them. */
export const GENUS_ORDINAL = 180;
export const SPECIES_ORDINAL = 220;

/**
 * The ordinal test for a naming band, or null for a state that is not one.
 * Nothing lies between subgenus (190) and species (220) today; a rank put
 * there would read as genus level, the nearer reading of "genus or finer".
 */
export function rankBand(det: DeterminationState): string | null {
  switch (det) {
    case "coarse":
      return `ordinal < ${GENUS_ORDINAL}`;
    case "genus":
      return `ordinal >= ${GENUS_ORDINAL} AND ordinal < ${SPECIES_ORDINAL}`;
    case "species":
      return `ordinal >= ${SPECIES_ORDINAL}`;
    case "from_genus":
      return `ordinal >= ${GENUS_ORDINAL}`;
    default:
      return null;
  }
}

/** A predicate over a rank column: it is in the band. Null where the state is not a band. */
export function inRankBand(det: DeterminationState, rankColumn: string) {
  const band = rankBand(det);
  return band === null ? null : sql<boolean>`${sql.raw(rankColumn)} IN (SELECT rank FROM animal_rank WHERE ${sql.raw(band)})`;
}

/**
 * How far a sample's host plant is identified (beeline-wpqm.6, Peter, 2026-12-04), read from `sample.host_rank`,
 * the rank of the name as observed (iNaturalist's `taxon.rank`, or for an old record the legacy column that gave
 * the name: species, genus, family, order or phylum). `none` is a sample with no host plant at all, which includes
 * a trapped one, since a sample with no host is not missing anything; it tests the name, not the rank, because a
 * host whose rank is unknown has a name and no rank. `species` is species or finer, and `genus` is genus or
 * anything coarser. iNaturalist's "complex" rank sits just above species and counts with `genus` (Peter). A host
 * with a name and no rank is in none of the three choices, since nothing says which side it is on.
 */
export const HOST_RANK_FILTERS = ["any", "none", "species", "genus"] as const;
export type HostRankFilter = (typeof HOST_RANK_FILTERS)[number];

/**
 * The ranks that are species or finer, as iNaturalist writes them: species, the hybrid at species level, and what
 * lies under a species. Every other rank is genus or coarser: genus, genushybrid, subgenus, section, subsection,
 * complex, tribe, family, order and so on, so a rank iNaturalist adds later reads as coarser, the safer way to be
 * wrong about a plant. A test holds this list against a table of iNaturalist's rank levels written into the
 * test: every rank at level 10 or below is on the list, and no other.
 */
export const HOST_SPECIES_OR_FINER_RANKS = ["species", "hybrid", "subspecies", "variety", "form", "infrahybrid"] as const;

/**
 * A sample whose observation's taxon iNaturalist protects: the plant it was collected from is one it obscures
 * (`sample.taxon_geoprivacy` is only ever 'obscured' or 'private', schema/030). It is the test `withheld` uses
 * to hold back a location, and the collected-from-a-protected-plant filter uses this same text, so the two
 * cannot disagree.
 */
export const COLLECTED_FROM_PROTECTED_PLANT = sql<boolean>`s.taxon_geoprivacy IS NOT NULL`;

/**
 * Whether the expert's genus is the volunteer's (beeline-d0tl, Peter, 2026-12-05); the rule is
 * {@link genusAgreement}. `any` is no filter. The address parameter is `genus_agreement`; the query's key is `genus`.
 */
export const GENUS_AGREEMENTS = ["any", "agreed", "disagreed"] as const;
export type GenusAgreementFilter = (typeof GENUS_AGREEMENTS)[number];

/**
 * Whether labels are on paper (beeline-3v33, Peter 2026-11-04): what is still
 * waiting for labels, held back or not, against what has printed. On a
 * sample, "waiting" is any specimen of an active season without a label on
 * paper (sample_labels_waiting) and "printed" is all of them on paper; on a
 * specimen, its own label (specimen_on_paper).
 */
export type LabelFilter = "any" | "waiting" | "printed";
export const LABEL_FILTERS = ["any", "waiting", "printed"] as const;

/**
 * Whether Ecdysis holds the specimen (beeline-8dx9.11, Peter, 2026-11-20).
 * "in" is a specimen with a catalog number Ecdysis reported
 * (specimen_catalog_number) and "not" one without. "expected" is the part of
 * "not" that Ecdysis should hold by now: the specimen's label is on paper (specimen_on_paper, as the labels filter reads it: a number from a run not yet printed does not count, and an imported specimen printed before numbering does),
 * its program has a collection in ECDYSIS_COLLECTIONS, it is not marked
 * missing, and Ecdysis already holds a specimen of the same program collected
 * in the same year, which shows that year's upload has happened. "In Ecdysis"
 * means in what Beeline last read from it, which for Washington is dataset 44
 * and not the whole museum collection. On samples each means the sample has a
 * specimen that is so.
 */
export type EcdysisFilter = "any" | "in" | "not" | "expected";
export const ECDYSIS_FILTERS = ["any", "in", "not", "expected"] as const;

/**
 * The part of a specimen listing's query that asks about Ecdysis, for the
 * specimen aliased `spec`, its sample `samp` and its program's code
 * `programCode`. The programs and years Ecdysis already holds are one
 * uncorrelated subquery, a few pairs read once and hashed by the planner, so
 * no row costs a scan. A specimen's program is the one its sample's atlas
 * names (sample_atlas), as the listing's scope reads it.
 */
function ecdysisPredicate(choice: Exclude<EcdysisFilter, "any">, spec: string, samp: string, programCode: string): RawBuilder<boolean> {
  const sp = sql.raw(spec);
  const s = sql.raw(samp);
  const program = sql.raw(programCode);
  const absent = sql`NOT EXISTS (SELECT 1 FROM specimen_catalog_number ec WHERE ec.specimen_id = ${sp}.entity_id)`;
  if (choice === "in") return sql<boolean>`EXISTS (SELECT 1 FROM specimen_catalog_number ec WHERE ec.specimen_id = ${sp}.entity_id)`;
  if (choice === "not") return sql<boolean>`${absent}`;
  const programs = sql.join(ECDYSIS_COLLECTIONS.map((c) => sql`${c.program}`));
  return sql<boolean>`${absent}
    AND EXISTS (SELECT 1 FROM specimen_on_paper op WHERE op.specimen_id = ${sp}.entity_id)
    AND ${program} IN (${programs})
    AND NOT EXISTS (SELECT 1 FROM specimen_disposition ed WHERE ed.specimen_id = ${sp}.entity_id AND ed.disposition = 'missing')
    AND (${program}, CAST(extract(year FROM ${s}.date_start) AS INTEGER)) IN (
      SELECT ep.code, ess.season
      FROM specimen_catalog_number ec2
      JOIN specimen esp ON esp.entity_id = ec2.specimen_id
      JOIN sample_season ess ON ess.sample_id = esp.sample_id
      JOIN sample_atlas esa ON esa.sample_id = esp.sample_id
      JOIN program ep ON ep.entity_id = esa.atlas_id
      WHERE ep.code IN (${programs}))`;
}

/** How the sample was collected: netted, or the contents of a trap. */
export type KindFilter = "any" | SampleKind;
export const KIND_FILTERS = ["any", "net", "trap"] as const;

/**
 * An action the reader has chosen to take on rows of the specimens listing
 * (beeline-1kb.23): bulk actions are chosen first, and the listing then
 * shows which rows the action can take and holds its form at the foot of the
 * page. In the query, so paging, sorting and filtering keep the mode; ""
 * is the plain listing. Only staff have one so far, and the route clears it
 * for anyone else.
 */
export type ListingAction = "" | "reprint";
export const LISTING_ACTIONS = ["reprint"] as const;

/**
 * What a listing is ordered by. Every column that can be sorted names its
 * key here, and a key means the same thing on both listings where both have
 * the column. The default — newest first, then the collector's own numbering
 * — is `date` descending, and stays out of the URL.
 */
export type SortKey =
  | "date"
  | "number"
  | "field"
  | "collector"
  | "place"
  | "host"
  | "specimens"
  | "flags"
  | "atlas"
  | "determination"
  | "determiner"
  | "determined";
export const SORT_KEYS = [
  "date",
  "number",
  "field",
  "collector",
  "place",
  "host",
  "specimens",
  "flags",
  "atlas",
  "determination",
  "determiner",
  "determined",
] as const;
/**
 * The sorts each listing has a column for (`grains` in {@link SORTS}). A sort the listing lacks falls back to the default order on the
 * page, where a URL is sometimes typed by hand; the API refuses it, since a
 * program that asked for an order and silently got another has no way to
 * know.
 */
export const SAMPLE_SORT_KEYS = ["date", "number", "collector", "place", "host", "specimens", "flags", "atlas"] as const satisfies readonly SortKey[];
export const SPECIMEN_SORT_KEYS = [
  "date",
  "field",
  "number",
  "collector",
  "place",
  "host",
  "determination",
  "determiner",
  "determined",
  "atlas",
] as const satisfies readonly SortKey[];
export type SortDirection = "asc" | "desc";
export const DEFAULT_SORT: SortKey = "date";
/** What a sort's values are, which words its menu uses ("A to Z", "newest first") and which way it first runs. */
export type SortKind = "text" | "number" | "date";
/** Which listing a filter is read at: a sample's own, or one of its specimens'. */
export type Grain = "sample" | "specimen";

/**
 * How a sort is ordered. `order` is the sort's own ORDER BY expression in the direction asked; {@link listingOrder} appends a tie-breaker for equal
 * values in one place (the order is total once each caller adds its listing's unique key). Three endings exist, because
 * three behaviours are recorded in the stored statements and must not change:
 *   "full" (the default): `, s.date_start DESC, <sample number>`: equal values come newest first, then by number;
 *   "date": `, s.date_start DESC`, for a sort that already ends in the sample number;
 *   "none": the sort is its own ending (the date sort, which ends in the sample number, and the field number).
 */
export interface SortDef {
  kind: SortKind;
  /** The listings that have a column for this sort. A listing that lacks it orders by date instead. */
  grains: readonly Grain[];
  order(dir: SortDirection, p: PlaceColumns): RawBuilder<unknown>;
  tie?: "full" | "date" | "none";
  /** Joins the page's inner query must add for the order to read its columns. */
  needs?: readonly Join[];
}

const BOTH: readonly Grain[] = ["sample", "specimen"];
const dirSql = (dir: SortDirection) => (dir === "desc" ? sql`DESC` : sql`ASC`);
const NULLS_LAST = sql`NULLS LAST`;

/**
 * Every sort, once. A key means the same thing on both listings where both have the column. The default, newest
 * first and then the collector's own numbering, is `date` descending, and stays out of the URL. A new column that
 * sorts adds an entry here, its key to SortKey and SORT_KEYS, and to the listing's list of keys below.
 */
/** A sample's number of specimens as pages show it (sample_specimen_total, beeline-3vs.10), for the column and its sort. */
const SPECIMEN_TOTAL = sql<number>`(SELECT t.specimen_total FROM sample_specimen_total t WHERE t.sample_id = s.entity_id)`;

export const SORTS: { [K in SortKey]: SortDef } = {
  date: {
    kind: "date",
    grains: BOTH,
    tie: "none",
    order: (dir) => sql`s.date_start ${dirSql(dir)}, ${sampleNumber(dir)}`,
  },
  number: { kind: "number", grains: BOTH, tie: "date", order: (dir) => sampleNumber(dir) },
  field: {
    kind: "number",
    grains: ["specimen"],
    tie: "none",
    order: (dir) => sql`length(sp.field_number) ${dirSql(dir)} ${NULLS_LAST}, sp.field_number ${dirSql(dir)} ${NULLS_LAST}`,
  },
  collector: { kind: "text", grains: BOTH, order: (dir) => sql`${PRIMARY_COLLECTOR_SORT} ${dirSql(dir)} ${NULLS_LAST}` },
  place: {
    kind: "text",
    grains: BOTH,
    order: (dir, p) =>
      sql`lower(${p.locality}) ${dirSql(dir)} ${NULLS_LAST}, lower(${p.county}) ${dirSql(dir)} ${NULLS_LAST}, s.state_province ${dirSql(dir)} ${NULLS_LAST}`,
  },
  host: { kind: "text", grains: BOTH, order: (dir) => sql`lower(s.host_name_as_observed) ${dirSql(dir)} ${NULLS_LAST}` },
  // The number of specimens as pages show it (sample_specimen_total, beeline-3vs.10), not only the declared count.
  specimens: { kind: "number", grains: ["sample"], order: (dir) => sql`${SPECIMEN_TOTAL} ${dirSql(dir)}` },
  flags: {
    kind: "number",
    grains: ["sample"],
    needs: ["rollup"],
    // Blocking outranks a warning outranks clean, whichever way it runs.
    order: (dir) => sql`${blockingCount} ${dirSql(dir)}, ${warningCount} ${dirSql(dir)}`,
  },
  atlas: { kind: "text", grains: BOTH, order: (dir) => sql`coalesce(pab.abbreviation, a.code) ${dirSql(dir)} ${NULLS_LAST}` },
  determination: {
    kind: "text",
    grains: ["specimen"],
    needs: ["determination"],
    order: (dir) => sql`an.scientific_name ${dirSql(dir)} ${NULLS_LAST}`,
  },
  determiner: {
    kind: "text",
    grains: ["specimen"],
    needs: ["determination", "determiner"],
    order: (dir) => sql`lower(coalesce(det.display_name, d.determiner_name)) ${dirSql(dir)} ${NULLS_LAST}`,
  },
  // How recently the expert's determination arrived: `recorded_at` is when it crossed into Beeline, except that a
  // row from Ecdysis's identification history is recorded at the time Ecdysis entered it (src/load-ecdysis.ts,
  // beeline-9ut). The name of record from Ecdysis is always the record's own event, written at load time (on
  // production's backup of 2026-12-04 none of the 45,884 was recorded more than two days before its load), so in
  // practice this is arrival time; were a history row ever the name of record, it would sort by Ecdysis's entry
  // time. It is not the date identified, which most determinations lack. The name of record is an expert's whenever the specimen has one (schema/110), so the
  // expert's recorded_at is the name of record's where it is an expert's, and nothing where it is a volunteer's:
  // those specimens, and the undetermined, come last in either direction.
  determined: {
    kind: "date",
    grains: ["specimen"],
    needs: ["determination"],
    order: (dir) => sql`CASE WHEN d.counts_as_expert THEN d.recorded_at END ${dirSql(dir)} ${NULLS_LAST}`,
  },
};
/** Newest first is the default for dates; everything else reads A–Z or smallest first. */
export const defaultDirection = (key: SortKey): SortDirection => (SORTS[key].kind === "date" ? "desc" : "asc");

/** What reading a query string needs to know. */
export interface ListingParseOptions {
  atlasCodes: readonly string[];
  programCodes?: readonly string[];
  /** The scope this person last chose (remembered in a cookie), used only when the URL doesn't say. */
  preferred?: string | null;
}
/**
 * Whether a scope is a position of the toggle above the table: my records, all records, or the reader's own atlas
 * (`homeAtlasCode`, undefined for a reader with none). Any other scope, a program or another atlas, was picked from
 * a column menu and is a filter. Only a position is remembered between visits (the `beeline_scope` cookie), and
 * the scope's "in use" rule below is its complement.
 */
export const isToggleScope = (scope: string, homeAtlasCode?: string): boolean => scope === MINE || scope === ALL || (homeAtlasCode !== undefined && scope === homeAtlasCode);

/** What a field needs to know to say whether it is narrowing the listing. */
export interface ListingUseContext {
  /** The reader's own atlas, a position of the scope toggle rather than a choice in a menu. */
  homeAtlasCode?: string;
}
/** What a pill needs to know to be worded. */
export interface ListingViewContext {
  grain: Grain;
  /** A program's name from its code, or the code itself where the list lacks it. */
  atlasName(code: string): string;
  /** The area the `area` filter names, where it could be found. */
  area: ListedArea | null | undefined;
  /** Whether the taxon in force is a pick (`taxon_rank`), so its pill says exact rather than "starting with". */
  taxonPicked: boolean;
  /** Whether the place in force is a pick (`place_kind`), so its pill says the place and not "containing". */
  placePicked: boolean;
  /** What the `sample` filter's pill calls the sample (`sampleName`), where the store holds it; absent or null falls back to the id. */
  sampleName?: string | null;
}

const field = fieldOf<ListingParseOptions, ListingUseContext, ListingViewContext>();

const detLabel = (f: Messages["listings"]["filters"], det: DeterminationState): string =>
  ({
    any: f.detAny,
    determined: f.detDetermined,
    undetermined: f.detUndetermined,
    coarse: f.detCoarse,
    genus: f.detGenus,
    species: f.detSpecies,
    from_genus: f.detFromGenus,
  })[det];

/**
 * The fields of a listing's query string that are not filters, and so are not
 * cleared by Clear. The scope is written by hand: it has no single default
 * (see `emit`), two controls, and only some of its values count as in use.
 */
const LEAD_FIELDS = {
  /** MINE, ALL, or an atlas code. */
  scope: field<string>({
    param: "scope",
    empty: MINE,
    // Every scope is open to everyone; what a scope cannot show somebody is decided row by row, by `withheld`.
    parse(params, opts, _soFar, reject) {
      const requested = params.get("scope") ?? opts.preferred ?? MINE;
      const permitted =
        requested === MINE ||
        requested === ALL ||
        requested === OUTSIDE ||
        requested === CATCH_ALL ||
        opts.atlasCodes.includes(requested) ||
        (opts.programCodes ?? []).includes(requested);
      const named = params.get("scope") ?? "";
      if (named !== "" && !permitted) {
        reject(`${JSON.stringify(named)} is not a scope. Use one of: ${[MINE, ALL, OUTSIDE, CATCH_ALL, ...opts.atlasCodes, ...(opts.programCodes ?? [])].join(", ")}.`);
      }
      return permitted ? requested : MINE;
    },
    write: (v) => v,
    api: { meaning: `Whose samples. ${MINE} (the default) is the key holder's own collecting; ${ALL} is every sample; ${OUTSIDE} (shown as "At large" on the pages) is samples collected where no atlas covers, and MM names the same ones; an atlas code is the samples collected in that atlas; NWR is the National Wildlife Refuges program's, the samples whose true point lies inside a refuge, which are also their atlas's (a sample whose location is withheld from the reader is not found by it); BLM is the BLM surveys', which have no samples yet. Everyone may use every scope; what a scope cannot show someone is the withheld locations, row by row.`, values: [MINE, ALL, OUTSIDE] },
    // Defaults stay out of the URL, so the plain path is the plain listing, with one exception, because scope has
    // no single default. MINE is the default for somebody who has never chosen; after that, parsing falls back to
    // the remembered scope cookie, so a link that omits scope resolves to whatever that person last browsed.
    // Dropping an explicitly requested MINE therefore turned the QC home's "1 older sample of yours still carries
    // a flag / Show them" into a link to everybody's, the count and the destination disagreeing about whose
    // samples they were (beeline-3kl). So naming scope in `overrides` is a statement, and it is honoured even
    // when the value is the default. A caller that passes no scope keeps the old rule and stays out of the URL.
    emit: (v, { overrides }) => (overrides.scope !== undefined || v !== MINE ? v : null),
    // "mine", "all" and the reader's own atlas are positions of the toggle above the table, so only a program
    // chosen in the Atlas column's menu counts.
    inUse: (v, use) => !isToggleScope(v, use.homeAtlasCode),
    // A scope the toggle has no position for reads as a pill, and clearing it goes back to everything rather
    // than to mine: it was reached from there.
    pill: (v, m, view) => ({
      label: m.listings.scope.program,
      value: v === OUTSIDE || v === CATCH_ALL ? m.listings.scope.outside : view.atlasName(v),
      clear: { scope: ALL } satisfies Partial<{ scope: string }>,
    }),
  }),
};

/** The longest search text the pages keep; the API refuses a longer one. */
export const MAX_TEXT_CHARS = 100;

/** Free-text fields are trimmed and bounded: a filter is not an essay. */
const textField = (param: string, label: (m: Messages) => string, api?: ApiText) =>
  field<string>({
    param,
    empty: "",
    parse: (params, _opts, _soFar, reject) => {
      // The pages cut a long text and carry on. A program is told instead, since a cut search term finds something other than what it asked for.
      if ((params.get(param) ?? "").trim().length > MAX_TEXT_CHARS) reject(`${param} may be at most ${MAX_TEXT_CHARS} characters.`);
      return text(params.get(param));
    },
    write: (v) => v,
    pill: (v, m) => ({ label: label(m), value: v }),
    api,
  });

/**
 * A field that is one of a fixed list of words, "any" or another empty value
 * when the URL holds something else.
 */
function choiceField<V extends string>(
  param: string,
  empty: V,
  choices: readonly string[],
  pill?: (v: V, m: Messages, view: ListingViewContext) => { label: string; value: string },
  api?: ApiText,
) {
  return field<V>({
    param,
    empty,
    parse: (params, _opts, _soFar, reject) => {
      const raw = params.get(param) ?? "";
      if (raw !== "" && !choices.includes(raw)) reject(`${JSON.stringify(raw)} is not a ${param}. Use one of: ${choices.join(", ")}.`);
      return choices.includes(raw) ? (raw as V) : empty;
    },
    write: (v) => v,
    pill,
    api,
  });
}

const TAXON_TEXT = {
  ...textField("taxon", (m) => m.listings.filters.taxon, { meaning: "A taxon name. Anything below it in the taxonomy matches too, so a family name finds its genera." }),
  // A pick is the taxon itself; typed text finds names that start with it. The pill clears the rank with the name:
  // a rank alone means nothing.
  pill: (v: string, m: Messages, view: { taxonPicked: boolean }) => ({
    label: view.taxonPicked ? m.listings.filters.taxon : m.listings.filters.taxonStarting,
    value: v,
    clear: { taxon: "", taxonRank: "" },
  }),
};

/**
 * The filters, in the order the URL writes them and the pills show them. Each
 * is defined once, here; the SQL each means on a listing is in the tables
 * further down (SAMPLE_WHERE, SPECIMEN_WHERE), which have to name every one.
 * Words come from the message catalog, never from here.
 */
const FILTER_FIELDS = {
  /** Free text: sample number, collector name, field number. */
  q: textField("q", (m) => m.listings.filters.search, { meaning: "Free text, matched against part of a sample number, a collector's name or iNaturalist login, and (on samples) the field numbers of its specimens or (on specimens) the specimen's field number. It matches part of a value, so for one record use the exact lookups below." }),
  /** Inclusive ISO dates bounding the collecting window; null = unbounded. */
  from: field<string | null>({
    param: "from",
    empty: null,
    parse: (params, _opts, _soFar, reject) => {
      const raw = params.get("from") ?? "";
      const day = isoDay(raw);
      if (raw !== "" && day === null) reject("from must be a date as YYYY-MM-DD.");
      return day;
    },
    write: (v) => v as string,
    pill: (v, m) => ({ label: m.listings.filters.from, value: m.format.date(v as string) }),
    api: { meaning: "Earliest collecting day, as YYYY-MM-DD. A sample that was out across the day matches." },
  }),
  to: field<string | null>({
    param: "to",
    empty: null,
    parse: (params, _opts, _soFar, reject) => {
      const raw = params.get("to") ?? "";
      const day = isoDay(raw);
      if (raw !== "" && day === null) reject("to must be a date as YYYY-MM-DD.");
      return day;
    },
    write: (v) => v as string,
    pill: (v, m) => ({ label: m.listings.filters.to, value: m.format.date(v as string) }),
    api: { meaning: "Latest collecting day, as YYYY-MM-DD." },
  }),
  /** Matches any of locality, county, state/province, country, or an area the point lies inside (a wilderness, county or ecoregion). */
  place: {
    ...textField("place", (m) => m.listings.filters.place, { meaning: "Words that must each appear in the locality, county, state or province, country or a named area (wilderness, county, ecoregion) the point lies in. A location withheld from the reader is not searched." }),
    // A pick is kept whole (up to PLACE_PICK_MAX_CHARS) where typed text is cut at MAX_TEXT_CHARS.
    parse: (params: URLSearchParams, _opts: unknown, _soFar: unknown, reject: (problem: string) => void) => {
      const raw = (params.get("place") ?? "").trim();
      const max = (PLACE_KINDS as readonly string[]).includes(params.get("place_kind") ?? "") ? PLACE_PICK_MAX_CHARS : MAX_TEXT_CHARS;
      if (raw.length > max) reject(`place may be at most ${max} characters.`);
      return raw.slice(0, max);
    },
    // A pick is the place itself; typed text is words found anywhere in a place. The pill clears the kind with the text.
    pill: (v: string, m: Messages, view: { placePicked: boolean }) => ({
      label: view.placePicked ? m.listings.filters.place : m.listings.filters.placeContaining,
      value: v,
      clear: { place: "", placeKind: "" },
    }),
  },
  /**
   * What the one place picked from the box's suggestions is (beeline-y2ic): `state`, `county` or `locality`. With it,
   * `place` is that place's own text as the list filled it in (`OR`, `King County, WA`, `King, King County, WA`) and
   * the filter is an exact match on it (`placeExact`), read through what this reader may see of each sample's place;
   * without it `place` is the words typed. A place that matches no sample this reader may see is no pick, and the
   * text stands as typed (`placeKind` in FILTER_PREPARE). Read beside a place only. A named area is picked through
   * `area` instead. Not offered by the API: only the pages speak it.
   */
  placeKind: field<string>({
    param: "place_kind",
    empty: "",
    parse: (params, _opts, soFar, reject) => {
      const raw = params.get("place_kind") ?? "";
      const ok = (PLACE_KINDS as readonly string[]).includes(raw);
      if (raw !== "" && !ok) reject(`${JSON.stringify(raw)} is not a place_kind. Use one of: ${PLACE_KINDS.join(", ")}, or leave it out.`);
      return ok && soFar.place !== "" ? raw : "";
    },
    write: (v) => v,
    // The one pill is the place's, which clears both.
  }),
  /**
   * One area the sample's point lies inside, as `<source>:<source_id>` (areaKey): what the Areas page links a
   * count by (beeline-9jd4). Exact, where the place filter matches words. "" for none. It has no box of its own,
   * and its pill names the area.
   */
  area: field<string>({
    param: "area",
    empty: "",
    parse: (params) => (parseAreaKey(text(params.get("area"))) === null ? "" : text(params.get("area"))),
    write: (v) => v,
    pill: (v, m, view) => ({
      label: m.areas.filter,
      value: view.area == null ? m.areas.filterUnknown : areaDisplayName(view.area.name),
    }),
  }),
  /**
   * One sample, by its entity id: the Samples listing's Specimens cell links its total here (beeline-8jj2.3).
   * Specimens only; on Samples it selects nothing of its own. Digits only, anything else is ignored. It has no box
   * of its own, and its pill names the sample (`sampleName`). Not offered by the API: only the pages speak it.
   */
  sample: field<string>({
    param: "sample",
    empty: "",
    parse: (params) => (/^[0-9]{1,15}$/.test(params.get("sample") ?? "") ? (params.get("sample") as string) : ""),
    write: (v) => v,
    pill: (v, m, view) => ({ label: m.listings.filters.sample, value: view.sampleName ?? v }),
  }),
  /** A collector's name or iNat login. Matches anyone on the sample, not just its primary (beeline-77j). */
  collector: textField("collector", (m) => m.listings.filters.collector, { meaning: "A collector's name or iNaturalist login. Matches anyone on the sample, not only the primary collector." }),
  /** An atlas code, PROGRAM_MEMBERSHIP, MEMBER_UNRECORDED, or MEMBER_ANY, matching any collector on the sample, as the collector filter does. */
  member: field<MemberFilter>({
    param: "member",
    empty: MEMBER_ANY,
    parse: (params, opts, _soFar, reject) => {
      const member = params.get("member") ?? "";
      const permitted = member === PROGRAM_MEMBERSHIP || member === MEMBER_UNRECORDED || opts.atlasCodes.includes(member);
      if (member !== "" && !permitted) {
        reject(`${JSON.stringify(member)} is not a member. Use one of: ${[PROGRAM_MEMBERSHIP, MEMBER_UNRECORDED, ...opts.atlasCodes].join(", ")}.`);
      }
      return permitted ? member : MEMBER_ANY;
    },
    write: (v) => v,
    api: { meaning: `Whose collectors belong to which program: an atlas code, ${PROGRAM_MEMBERSHIP} (Master Melittology), or ${MEMBER_UNRECORDED}.`, values: [PROGRAM_MEMBERSHIP, MEMBER_UNRECORDED] },
    pill: (v, m, view) => {
      const f = m.listings.filters;
      return {
        label: f.member,
        value: v === PROGRAM_MEMBERSHIP ? f.memberProgram : v === MEMBER_UNRECORDED ? f.memberUnrecorded : view.atlasName(v),
      };
    },
  }),
  /** A taxon name; anything below it in the taxonomy matches too. With `taxon_rank` it is one taxon's exact name instead. */
  taxon: TAXON_TEXT,
  /**
   * The rank of the one taxon the box's suggestions offered (beeline-xngl.1). With it, `taxon` is that taxon's exact
   * scientific name, and the filter is the node the pair (rank, name) names, its twin spelling, and everything filed
   * under them (`taxonIdsUnder`); without it `taxon` is the typed prefix. A node is addressed by rank and name, never by
   * entity id, which a rebuild redraws (src/app/taxonomy.ts), so an address stays good across stores. Read only
   * beside a name (it is defined after `taxon` for that reason). A pair that names no node is no pick on the pages,
   * which then filter by the text as typed (`withoutUnknownTaxon`). It is not offered by the API for now: only the pages
   * speak it, and opening it later is an `api` text.
   */
  taxonRank: field<string>({
    param: "taxon_rank",
    empty: "",
    parse: (params, _opts, soFar, reject) => {
      const raw = params.get("taxon_rank") ?? "";
      const ok = /^[a-z]{1,20}$/.test(raw);
      if (raw !== "" && !ok) reject(`${JSON.stringify(raw)} is not a taxon_rank. Use a rank of the taxonomy, such as genus, or leave it out.`);
      return ok && soFar.taxon !== "" ? raw : "";
    },
    write: (v) => v,
    // The one pill is the taxon's, which clears both.
  }),
  /** The floral host, as the observation named it. */
  host: textField("host", (m) => m.listings.filters.host, { meaning: "Part of the floral host's name, in any case. It matches the name as the observation gave it, what iNaturalist calls the host now, or its common name, so a row can be found by a name it does not show." }),
  /** How far the host plant is identified (HostRankFilter), judged on the sample's host name and rank. */
  hostRank: choiceField<HostRankFilter>("host_rank", "any", HOST_RANK_FILTERS, (v, m) => {
    const f = m.listings.filters;
    return { label: f.hostRank, value: { any: "", none: f.hostRankNone, species: f.hostRankSpecies, genus: f.hostRankGenus }[v] };
  }, { meaning: "How far the host plant is identified. none is a sample with no host plant (a trapped sample has none by nature). species is a host named to species or finer; genus is a host named to genus or any coarser rank, including a complex. A host with a name and no known rank is in none of species, genus or none.", values: HOST_RANK_FILTERS }),
  /** Whether iNaturalist protects the plant the bee was collected from (the sample's taxon geoprivacy is set). */
  protectedPlant: field<boolean>({
    param: "protected_plant",
    empty: false,
    parse: (params, _opts, _soFar, reject) => {
      const raw = params.get("protected_plant") ?? "";
      if (raw !== "" && raw !== "1") reject(`${JSON.stringify(raw)} is not a protected_plant. Use 1, or leave it out.`);
      return raw === "1";
    },
    write: () => "1",
    pill: (_v, m) => ({ label: m.listings.filters.protectedPlant, value: m.listings.filters.protectedPlantOn }),
    api: { meaning: "1 for the samples collected from a plant iNaturalist protects (the observation's taxon is obscured or private there). Leave it out for all.", values: ["1"] },
  }),
  /**
   * On specimens, whether this specimen carries a determination of record. On samples, whether every specimen
   * does: "undetermined" is a sample with at least one specimen still waiting for a name.
   */
  det: choiceField<DeterminationState>("det", "any", DETERMINATION_STATES, (v, m) => ({
    label: m.listings.filters.det,
    value: detLabel(m.listings.filters, v),
  }), { meaning: "How far the determination of record goes. determined is any name, undetermined none. coarse is a name above genus only (family, order and so on), genus a genus or subgenus and no finer, species a species or subspecies, and from_genus a genus or anything finer. On samples, coarse, genus, species and from_genus need at least one specimen so named, undetermined means at least one is still waiting for a name, and determined means the sample has specimens and every one has a name.", values: DETERMINATION_STATES }),
  /**
   * Whether the expert's genus is the volunteer's (GenusAgreementFilter), by {@link genusAgreement}. On samples it means
   * at least one of the sample's specimens, so a sample can match both values.
   */
  genus: choiceField<GenusAgreementFilter>("genus_agreement", "any", GENUS_AGREEMENTS, (v, m, view) => {
    const f = m.listings.filters;
    return view.grain === "specimen"
      ? { label: f.genus, value: v === "agreed" ? f.genusAgreed : f.genusDisagreed }
      : { label: f.genusOfASpecimen, value: v === "agreed" ? f.genusAgreedOfASpecimen : f.genusDisagreedOfASpecimen };
  }, { meaning: "Whether the expert's genus is the volunteer's, per specimen: agreed when both names sit in the same genus, disagreed when in different genera. Left out of both are a specimen where either name stops above genus, where either determination is missing, or where the expert is one of the sample's collectors. On samples, at least one of the sample's specimens matches.", values: GENUS_AGREEMENTS }),
  /**
   * One collection year, the calendar year of a sample's first day (the season, as the Identify page says
   * "collection year"); null for any. Beside the from and to dates, which it does not replace.
   */
  year: field<number | null>({
    param: "year",
    empty: null,
    parse: (params, _opts, _soFar, reject) => {
      const year = params.get("year") ?? "";
      // The pages read any four digits from 1900. The API holds to the years the data has, 1900 to 2099.
      if (year !== "" && !/^(19|20)\d{2}$/.test(year)) reject("year must be a four-digit year, such as 2025.");
      return /^\d{4}$/.test(year) && Number(year) >= 1900 ? Number(year) : null;
    },
    write: (v) => String(v),
    pill: (v, m) => ({ label: m.listings.filters.year, value: String(v) }),
    api: { meaning: "One collection year, the calendar year of the sample's first day, as YYYY. Beside from and to, which narrow further." },
  }),
  /** Whether the labels are on paper yet (LabelFilter): a sample's labels, or a specimen's own, in each listing's words. */
  labels: choiceField<LabelFilter>("labels", "any", LABEL_FILTERS, (v, m, view) => {
    const f = m.listings.filters;
    const specimens = view.grain === "specimen";
    return {
      label: f.labels,
      value:
        v === "waiting" ? (specimens ? f.labelWaiting : f.labelsWaiting) : specimens ? f.labelPrinted : f.labelsPrinted,
    };
  }, { meaning: "Whether labels are on paper: waiting, or printed.", values: LABEL_FILTERS }),
  /** Whether Ecdysis holds the specimen (EcdysisFilter); on samples, a specimen of the sample. */
  ecdysis: choiceField<EcdysisFilter>("ecdysis", "any", ECDYSIS_FILTERS, (v, m) => {
    const f = m.listings.filters;
    return { label: f.ecdysis, value: { any: "", in: f.ecdysisIn, not: f.ecdysisNot, expected: f.ecdysisExpected }[v] };
  }, { meaning: "Whether Ecdysis holds the specimen: in, not, or expected. expected is a specimen not in Ecdysis that should be: its label is on paper (printed, or imported from before field numbering; a number from a run not yet printed does not count), its program has an Ecdysis collection, it is not marked missing, and Ecdysis already holds a specimen of that program collected in the same year. 'In Ecdysis' means in what Beeline last read from Ecdysis, which for Washington is the Washington Bee Atlas dataset (dataset 44) and not the whole museum collection. On samples: the samples that have such a specimen.", values: ECDYSIS_FILTERS }),
  /** Net or trap; on specimens, the kind of the sample each came from. */
  kind: choiceField<KindFilter>("kind", "any", KIND_FILTERS, (v, m) => ({
    label: m.listings.filters.method,
    value: v === "net" ? m.listings.filters.methodNet : m.listings.filters.methodTrap,
  }), { meaning: "net, or trap.", values: KIND_FILTERS }),
  qc: choiceField<QcStatus>("qc", "any", QC_STATUSES, (v, m) => {
    const f = m.listings.filters;
    return {
      label: f.qc,
      value: { any: "", flagged: f.qcFlagged, blocking: f.qcBlocking, warning: f.qcWarning, clean: f.qcClean, locality: f.qcLocality }[v],
    };
  }, { meaning: "The sample's quality-control status: flagged is any flag, blocking or warning, and locality is a locality that will not do for a label.", values: QC_STATUSES }),
  /** One kind of flag (a QC rule's name), or "" for any; on specimens, their sample's. */
  flag: field<QcRuleName | "">({
    param: "flag",
    empty: "",
    parse: (params, _opts, _soFar, reject) => {
      const flag = params.get("flag") ?? "";
      if (flag !== "" && !(QC_RULE_NAMES as readonly string[]).includes(flag)) {
        reject(`${JSON.stringify(flag)} is not a flag. Use one of: ${QC_RULE_NAMES.join(", ")}.`);
      }
      return (QC_RULE_NAMES as readonly string[]).includes(flag) ? (flag as QcRuleName) : "";
    },
    write: (v) => v,
    pill: (v, m) => ({ label: m.listings.filters.flagKind, value: m.listings.status.flag[v as QcRuleName] }),
    api: { meaning: "One kind of flag, by rule name. On specimens it is the sample's flag.", values: QC_RULE_NAMES },
  }),
};

const TAIL_FIELDS = {
  sort: field<SortKey>({
    param: "sort",
    empty: DEFAULT_SORT,
    // The sorts differ by listing, so the API checks a sort against its own listing's list (SAMPLE_SORT_KEYS, SPECIMEN_SORT_KEYS) and not here.
    parse: (params) => {
      const raw = params.get("sort") ?? "";
      return (SORT_KEYS as readonly string[]).includes(raw) ? (raw as SortKey) : DEFAULT_SORT;
    },
    write: (v) => v,
    api: { meaning: "The column to order by. The default is date, newest first, then the collector's own numbering.", values: SORT_KEYS },
  }),
  // In the URL only when it is not the sort's own default, so a link that sorts by date newest-first is the plain listing.
  dir: field<SortDirection>({
    param: "dir",
    empty: defaultDirection(DEFAULT_SORT),
    parse: (params, _opts, soFar, reject) => {
      const raw = params.get("dir");
      if (raw !== null && raw !== "" && raw !== "asc" && raw !== "desc") reject(`${JSON.stringify(raw)} is not a dir. Use one of: asc, desc.`);
      return raw === "asc" || raw === "desc" ? raw : defaultDirection(soFar.sort as SortKey);
    },
    write: (v) => v,
    api: { meaning: "asc or desc. Each sort has its own default direction: desc for date and determined, asc for the rest.", values: ["asc", "desc"] },
    emit: (v, { merged }) => (v !== defaultDirection(merged.sort as SortKey) ? v : null),
  }),
  /** 1-based. */
  page: field<number>({
    param: "page",
    empty: 1,
    parse: (params, _opts, _soFar, reject) => {
      const named = params.get("page");
      if (named !== null && !/^[1-9]\d{0,3}$|^10000$/.test(named)) reject("page must be a whole number from 1 to 10000.");
      const page = Number.parseInt(params.get("page") ?? "1", 10);
      return Number.isFinite(page) && page >= 1 ? Math.min(page, 10_000) : 1;
    },
    write: (v) => String(v),
    emit: (v) => (v > 1 ? String(v) : null),
    api: { meaning: "Which page of rows, from 1." },
  }),
  /** The bulk action being taken, if any (ListingAction). */
  act: choiceField<ListingAction>("act", "", LISTING_ACTIONS),
};

/** The Samples and Specimens listings' URL side: the one place its fields are defined. */
export const LISTING = defineListing<ListingParseOptions, ListingUseContext, ListingViewContext>()({
  lead: LEAD_FIELDS,
  filters: FILTER_FIELDS,
  tail: TAIL_FIELDS,
});

/** The query a listing is asked, computed from the fields above. */
export type ListingQuery = QueryOf<typeof LEAD_FIELDS, typeof FILTER_FIELDS, typeof TAIL_FIELDS>;
/** A filter's name: every field of the query that Clear clears. */
export type FilterKey = keyof typeof FILTER_FIELDS;

export const EMPTY_QUERY: ListingQuery = LISTING.EMPTY;

/** A real calendar date in ISO form: shape alone would admit 2026-13-99. */
function isoDay(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  // Round-tripping catches the impossible days a regex cannot: Feb 31st
  // parses to March, and month 13 does not parse at all.
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : value;
}
function text(value: string | null) {
  return (value ?? "").trim().slice(0, MAX_TEXT_CHARS);
}

/** Query string → a query; see {@link LISTING}. */
export function parseListingQuery(params: URLSearchParams, opts: ListingParseOptions, reject?: Reject): ListingQuery {
  return LISTING.parse(params, opts, reject);
}

/**
 * The query as URL parameters, with some parts changed (paging, scope, reset).
 * One function, because a column menu's form has to carry the rest of the
 * query as hidden inputs and a link has to carry it in its href, and the two
 * must agree about what a default looks like.
 */
export function listingParams(query: ListingQuery, overrides: Partial<ListingQuery> = {}): URLSearchParams {
  return LISTING.params(query, overrides);
}

/** The listing's own URL, with some parts changed: paging, scope, reset. */
export function listingHref(path: string, query: ListingQuery, overrides: Partial<ListingQuery> = {}): string {
  return LISTING.href(path, query, overrides);
}

/** Whether any filter (scope aside) is narrowing the listing. */
export const isFiltered = (q: ListingQuery) => LISTING.isFiltered(q);

export interface AtlasOption {
  code: string;
  name: string;
}

/**
 * Every program a listing can be scoped to: the atlases, and the programs
 * that are not one, the National Wildlife Refuges and the BLM surveys. Master
 * Melittology is left out: its samples are the ones the "At large" choice
 * finds.
 */
export async function scopePrograms(db: Kysely<Database>): Promise<AtlasOption[]> {
  const { rows } = await sql<AtlasOption>`
    SELECT p.code, p.name FROM program p WHERE p.code <> ${CATCH_ALL} ORDER BY p.name`.execute(db);
  return rows;
}

export async function atlasOptions(db: Kysely<Database>): Promise<AtlasOption[]> {
  // The programs a sample can be filed under by where it fell: those
  // atlas_region assigns states or provinces to (schema/010). That is what a
  // listing scope is, so this is a fact about atlas_region and not a named
  // kind of program.
  const { rows } = await sql<AtlasOption>`
    SELECT p.code, p.name FROM program p
    WHERE EXISTS (SELECT 1 FROM atlas_region r WHERE r.atlas_id = p.entity_id)
    ORDER BY p.name`.execute(db);
  return rows;
}

/**
 * The taxa a taxon filter names: everything whose name starts with the term,
 * plus everything below them. A subfamily, tribe or subtribe matches only on
 * its whole name, so 'Nomad' finds the genus Nomada and its species but not
 * Nomadinae (Peter, 2026-11-23). A taxon picked from the box's suggestions is exact
 * and needs no such rule (`taxonIdsUnder`). Resolved to ids in one small query rather than
 * a correlated recursive subquery, because `animal` is thousands of rows and
 * the listing is tens of thousands — the expansion belongs on the small side.
 * A genus term also matches its species directly (names are binomials), but
 * the descent is what makes a family or an order work.
 */
export async function taxonIds(db: Kysely<Database>, term: string): Promise<number[]> {
  const result = await sql<{ entity_id: number }>`
    WITH RECURSIVE matched(entity_id) AS (
      SELECT entity_id FROM animal_tree
      WHERE CASE WHEN rank IN ('subfamily', 'tribe', 'subtribe')
                 THEN lower(scientific_name) = ${term.toLowerCase()}
                 ELSE ${likePrefix(sql`lower(scientific_name)`, term)} END
      UNION
      SELECT child.entity_id FROM animal_tree child JOIN matched ON child.filed_under_id = matched.entity_id
    )
    SELECT entity_id FROM matched
  `.execute(db);
  // Sorted, so the ids, which become a query's parameters, come in the same order however DuckDB returned them.
  return result.rows.map((row) => Number(row.entity_id)).sort((a, b) => a - b);
}

/** The id of the node a rank and a scientific name name, the pair that is the tree's own unique key; null where there is none. */
export async function nodeIdOf(db: Kysely<Database>, rank: string, name: string): Promise<number | null> {
  const { rows } = await sql<{ entity_id: number }>`SELECT entity_id FROM animal_tree WHERE rank = ${rank} AND scientific_name = ${name}`.execute(db);
  return rows[0] === undefined ? null : Number(rows[0].entity_id);
}

/**
 * The taxa a picked taxon stands for (beeline-xngl.1): the node a rank and name name, every node filed under it, and
 * the same for its twin spelling where the tree holds a species under two (`spellingGroup`, src/taxon-spellings.ts: the
 * picker offers one, and a determination may name the other). Null where the tree has no such node. The descent is a
 * recursive query over the tree's own rows with UNION, so a cycle in the tree ends rather than loops (beeline-ik79),
 * resolved to ids before the listing's statement as `taxonIds` is. It is exact: Nomada never reaches Nomadinae, or a
 * genus whose name only begins like it. The twin of every node found below the pick is added too, with what is filed
 * under it: the spellings file holds each pair to one genus (`spellingProblem`) but not to one parent, since Discover
 * Life matches only one spelling of some pairs, so a subgenus can hold one spelling while the other stays under the genus.
 */
export async function taxonIdsUnder(
  db: Kysely<Database>,
  rank: string,
  name: string,
  spellings: readonly TaxonSpellingRow[] = loadTaxonSpellings(),
): Promise<number[] | null> {
  const names = [...new Set([name, ...spellings.flatMap((s) => [s.name, s.offered_name])])];
  const found = (
    await sql<{ id: number; rank: string; name: string }>`
      SELECT entity_id AS id, rank, scientific_name AS name FROM animal_tree WHERE scientific_name IN (${sql.join(names)})`.execute(db)
  ).rows.map((r) => ({ id: Number(r.id), rank: r.rank, name: r.name }));
  const picked = found.find((n) => n.rank === rank && n.name === name);
  if (picked === undefined) return null;
  const pairs = spellingPairs(found, spellings);
  const descend = async (roots: number[]): Promise<number[]> => {
    const result = await sql<{ entity_id: number }>`
      WITH RECURSIVE under(entity_id) AS (
        SELECT entity_id FROM animal_tree WHERE entity_id IN (${sql.join(roots)})
        UNION
        SELECT child.entity_id FROM animal_tree child JOIN under ON child.filed_under_id = under.entity_id
      )
      SELECT entity_id FROM under`.execute(db);
    return result.rows.map((row) => Number(row.entity_id));
  };
  // Twin spellings of a species need not sit under the same parent: Discover Life matches only one of them, so the
  // other stays under the genus while its twin is under a subgenus (beeline-2zst). A twin of any node found below the
  // pick is added, and the twin's own descendants with it, until nothing new turns up.
  const ids = new Set(await descend(spellingGroup(pairs, picked.id)));
  for (let grew = true; grew; ) {
    grew = false;
    const twins = [...new Set([...ids].flatMap((id) => (found.some((f) => f.id === id) ? spellingGroup(pairs, id) : [])))].filter((id) => !ids.has(id));
    if (twins.length > 0) {
      for (const id of await descend(twins)) ids.add(id);
      grew = true;
    }
  }
  return [...ids].sort((a, b) => a - b);
}

/**
 * The query as the pages read it: a `taxon_rank` whose rank and name name no node is no pick, so the text beside it
 * filters as typed, by prefix.
 */
export async function withoutUnknownTaxon(db: Kysely<Database>, query: ListingQuery): Promise<ListingQuery> {
  if (query.taxonRank === "" || (await nodeIdOf(db, query.taxonRank, query.taxon)) !== null) return query;
  return { ...query, taxonRank: "" };
}

/**
 * The query as the pages read it: a `place_kind` whose text finds no sample this reader may see is no pick (the text
 * filters as the words typed), so the pill and the box say so too.
 */
export async function withoutUnknownPlace(db: Kysely<Database>, query: ListingQuery, reader: Reader): Promise<ListingQuery> {
  if (query.placeKind === "") return query;
  const stands = (await prepareFilters(db, { ...EMPTY_QUERY, place: query.place, placeKind: query.placeKind }, {}, reader)).placeKind;
  // The query carries the decision (PLACE_DECIDED survives a spread), so nothing downstream of the page decides again:
  // the pill, the rows, the total, the links and the downloads all agree, whatever happens to the data meanwhile.
  // A pick that does not stand is typed text, which the page keeps to MAX_TEXT_CHARS as any typed place is.
  const fallsBack = stands !== query.placeKind;
  return {
    ...query,
    placeKind: fallsBack ? "" : query.placeKind,
    place: fallsBack ? query.place.slice(0, MAX_TEXT_CHARS) : query.place,
    [PLACE_DECIDED]: true,
  } as ListingQuery;
}

/** Marks a query whose place pick was already decided (`withoutUnknownPlace`): its `placeKind` is the answer. */
const PLACE_DECIDED = Symbol("placeDecided");

/** How many times a place pick was looked for in the store; a test reads it to see that a page decides once. */
export const placeProbes = { count: 0 };

export interface SampleRow {
  sample_id: number;
  sample_number: string;
  kind: SampleKind;
  date_start: Date;
  date_end: Date;
  locality: string | null;
  county: string | null;
  state_province: string | null;
  country: string | null;
  protocol: string | null;
  /** The sample's method is a trap (`method.is_trap`; false where it has no method): its plant is near the trap, not a host. */
  near_trap: boolean;
  /** How many traps (`sample_method.trap_count`); the samples file's trapCount column. */
  trap_count: number | null;
  /** The declared count: what the samples file's count column carries and an upload sets. */
  specimen_count: number;
  /** The number of specimens as pages show it: the declared count, or the highest place a specimen a request made holds where higher (sample_specimen_total, beeline-3vs.10). */
  specimen_total: number;
  /** Labels the next print run will print for the open request for additional specimens (its `outstanding`): the "+ 3 pending". */
  specimens_pending: number;
  inat_observation_id: bigint | null;
  /** iNaturalist no longer has the observation (`observationGone`): nothing to link to. */
  observation_gone: boolean;
  /** The atlas as people abbreviate it (program_abbreviation): WABA, OBA. Shown, never used as a key. */
  atlas_abbreviation: string | null;
  host_name: string | null;
  host_rank: string | null;
  host_inat_taxon_id: bigint | null;
  /** For a host with no id, the taxon its name comes to (host_name_taxon_cache); never published. */
  host_name_taxon_id: bigint | null;
  /** What iNaturalist calls the host now, its family and its common name (HostNames); null where it has none. */
  host_current_name: string | null;
  host_family: string | null;
  host_common_name: string | null;
  latitude: number | null;
  longitude: number | null;
  coordinate_uncertainty_m: number | null;
  elevation_m: number | null;
  location_source: string | null;
  geoprivacy: string | null;
  taxon_geoprivacy: string | null;
  /** The location is somebody else's to see (`withheld`): the place and coordinates here are what is left. */
  location_withheld: boolean;
  blocking: number;
  warning: number;
  /** Whether the viewer is one of this sample's collectors. */
  mine: boolean;
  /**
   * For the Place cell's editor (beeline-7ywr). Whether a label is on paper,
   * after which the locality no longer changes; the names Beeline offers for
   * the point, best first, one 'name<TAB>basis' per line (null where there are none or the
   * location is withheld); what the observation itself yields, for an
   * iNat-linked sample (likewise withheld); and whether a locality somebody
   * other than the viewer set stands on the sample, which a collector may
   * not replace.
   */
  printed: boolean;
  /** A print run that has not printed holds the sample's labels (`labelsInRunSql`): its entry form is closed, as for a printed one. */
  labels_in_run: boolean;
  locality_choices: string | null;
  observed_locality: string | null;
  locality_set_by_other: boolean;
  /**
   * Whether the sample was entered in Beeline (beeline-3vs.2), and whether
   * the viewer entered it: such a sample is edited on its own form and its
   * locality written directly, not as a correction to an old Beeline record.
   */
  entered: boolean;
  entered_by_me: boolean;
  /** An entered sample whose season has settled: its form closes to its collectors other than whoever entered it (Peter, 2026-11-19). */
  entered_settled: boolean;
}

export interface SpecimenRow {
  specimen_id: number;
  specimen_number: number;
  field_number: string | null;
  /**
   * No number, but a label: minted in a run that was then canceled, which
   * burned the number, and waiting for the next freeze to number it again.
   * Distinguishes that from an imported specimen whose label predates field
   * numbering, which the cell used to call both (beeline-1kb.21).
   */
  awaiting_number: boolean;
  /** Someone has asked for this label again and no run has taken it yet (gh-218). */
  reprint_requested: boolean;
  /**
   * While the reprint action is chosen (query.act), why this row cannot be
   * marked, or null when it can; always null otherwise, so the CSV and the
   * plain listing pay nothing for it (beeline-1kb.23).
   */
  reprint_blocker: ReprintBlocker | null;
  sample_id: number;
  sample_number: string;
  date_start: Date;
  date_end: Date;
  locality: string | null;
  county: string | null;
  state_province: string | null;
  country: string | null;
  protocol: string | null;
  /** The sample's method is a trap (`method.is_trap`; false where it has no method): its plant is near the trap, not a host. */
  near_trap: boolean;
  /** How the sample was collected, as the sample says: netted, or the contents of a trap. Unlike `protocol`, which is free text. */
  sample_kind: SampleKind;
  /** The museum's catalog number, as Ecdysis reports it; null where no museum has said (gh-98). */
  catalog_number: string | null;
  /** What became of the pin, where a staff inventory has said (specimen_disposition, beeline-fud5). */
  disposition: string | null;
  occurrence_remarks: string | null;
  /** The atlas as people abbreviate it (program_abbreviation): WABA, OBA. Shown, never used as a key. */
  atlas_abbreviation: string | null;
  /** The sample's floral host, as the observation named it — a column here as on the samples listing. */
  host_name: string | null;
  host_rank: string | null;
  host_inat_taxon_id: bigint | null;
  host_name_taxon_id: bigint | null;
  host_current_name: string | null;
  host_family: string | null;
  host_common_name: string | null;
  /** The animal the determination of record names; null for a specimen nobody has determined. */
  animal_id: number | null;
  taxon_rank: string | null;
  scientific_name: string | null;
  authorship: string | null;
  qualifier: DeterminationQualifier | null;
  verbatim_identification: string | null;
  sex: string | null;
  caste: string | null;
  /** The determination of record's own id; null for a specimen nobody has determined. */
  determination_id: number | null;
  /** Whether the determination of record counts as an expert's (determination_judged.counts_as_expert); null for a specimen nobody has determined. */
  counts_as_expert: boolean | null;
  determiner: string | null;
  /** The ORCID iD crediting the determiner, bare; null for one with none or known only by name. */
  determiner_orcid: string | null;
  /** When the determination of record was made; null where its source did not say. */
  determined_on: Date | null;
  /** How much of that date the source stated; null is the day (beeline-9ut). */
  determined_on_precision: "month" | "year" | null;
  latitude: number | null;
  longitude: number | null;
  coordinate_uncertainty_m: number | null;
  elevation_m: number | null;
  location_source: string | null;
  geoprivacy: string | null;
  taxon_geoprivacy: string | null;
  /** As on SampleRow. */
  location_withheld: boolean;
}

/**
 * A collector, in both forms the app needs: the full name a screen and a
 * Darwin Core export use, and the label form a 3pt label has room for
 * (src/person-name.ts). A listing shows the label form, because the question
 * a listing answers about a collector is whose name is going to be printed.
 */
export interface ListedCollector {
  display: string;
  label: string;
  /** The ORCID iD that credits them (person_orcid_of_record), bare; null for most people. */
  orcid: string | null;
  /** The person's own id, for a link to their page; only where `collectorsOf` was asked `withPrograms`. */
  person_id?: number;
  /** How the program the person belongs to is abbreviated (OBA, WABA, MM); null with no membership. Only with `withPrograms`. */
  program_abbreviation?: string | null;
}

/**
 * Exact lookups, which the API offers beside the filters because the search
 * box (`q`) matches part of a number: searching for "1" finds every sample
 * number and field number with a 1 in it. Each is a whole-value match, ignoring
 * case, and they combine with each other and with the filters. Not part of a
 * page's query string.
 */
export interface ExactLookup {
  sample_number?: string;
  /** A specimen's field number; on samples, the samples that have such a specimen. */
  field_number?: string;
  /** A specimen's catalogue number (Ecdysis's). */
  catalog_number?: string;
  inat_observation_id?: bigint;
}

export interface ListingPageOptions {
  /** Whole-value lookups (ExactLookup). */
  exact?: ExactLookup;
  limit?: number;
  offset?: number;
  /** False skips counting the whole selection; `total` is then 0. */
  withTotal?: boolean;
  /**
   * True reads where each of the page's samples' specimens are now (`Page.stages`, sampleStages) for its Specimens
   * cell. Only the Samples page shows it: a download, the API's rows and the samples upload's comparison do not.
   */
  withStages?: boolean;
  /**
   * True reads the names offered for each sample's point (`locality_choices`, nameLocalityChoices) for the page's
   * samples; they are null otherwise. Only the Samples page shows them, for the Place cell's editor: the downloads,
   * the API's rows and the samples upload's comparison never read the column, and asking costs a statement by up to
   * 5,000 ids a page.
   */
  withLocalityChoices?: boolean;
  /**
   * True reads each listed specimen's newest volunteer and newest expert determination (`nameDeterminations`) into
   * `Page.determinations`. Only the Specimens page shows them, in its Determination cell: the download, the API's
   * rows, the Darwin Core archive and the upload's comparison never read them, and asking costs a statement by the
   * page's ids (beeline-wpqm.7).
   */
  withDeterminations?: boolean;
  /**
   * True reads, for each listed specimen, the expert's determination and the volunteer's that the staff specimens file shows
   * side by side (`Page.staffBlocks`, `nameStaffBlocks`). Only that file and its upload's comparison ask: the CSV, the API and
   * the Darwin Core archive show the determination of record and never read them.
   */
  withStaffBlocks?: boolean;
  /**
   * True reads what the Specimens table shows beyond the rows (beeline-wpqm.5), each by the page's own ids and in
   * statements of their own, so the download, the API, the archive and the upload's comparison never pay for them:
   * the label's date line of each specimen (`Page.labelLines`, nameLabelLines), the full name of each sample's
   * program (`Page.programNames`, nameSamplePrograms), and, for each collector, their id and their own program's
   * abbreviation (`collectorsOf` `withPrograms`). The Samples table reads the last two (beeline-8jj2.2).
   */
  withTableCells?: boolean;
  /**
   * False skips reading each sample's collectors (`Page.collectors` is then empty), for a page whose table draws no
   * Collectors column: the front page names the other collectors from its own read (beeline-kkzd).
   */
  withCollectors?: boolean;
  /**
   * Each sample's flags, where the caller has read them already (the front page, beeline-kkzd). The page then does
   * not read the flag roll-up, which computes every rule over every sample in the store (about 150 ms on the
   * production store, whatever the page's size): `Page.findings` and the stages' blocked samples come from this, and
   * the rows' own `blocking` and `warning` counts are 0.
   */
  flags?: ReadonlyMap<number, readonly ListedFlag[]>;
  /**
   * How to read a host's names (nameHosts). `all`, the default, reads the
   * current name, family and common name of the hosts on the page from the
   * view; `common`, for the pages, only the common name, which is cheaper;
   * and a map from {@link readHostNames}, for a download, which reads the view
   * once for every page of the file.
   */
  hostNames?: "common" | "all" | HostNameMap;
  /**
   * Only samples collected in this calendar year, judged on their first day
   * (no sample on the dev store spans New Year). Not a listing filter — the
   * listings have none, by design — but the grain the program archives are
   * written at (src/app/program-archives.ts), which is the taxonomists' year
   * and, since beeline-rxn8, the season.
   */
  year?: number;
  /**
   * Only these specimens (or, for `listSamples`, these samples), by their entity ids. Not a listing filter either:
   * loading an edited copy of the download asks what the download would say
   * now about the specimens or samples a file names (src/app/upload-plan.ts,
   * src/app/samples-upload-plan.ts, beeline-kgyd). An empty list selects nothing.
   */
  ids?: readonly number[];
}

export interface Page<Row> {
  rows: Row[];
  /** Rows the filters select in total, not the page's length. */
  total: number;
  /** sample_id → everyone who collected it, in recordedBy order. */
  collectors: Map<number, ListedCollector[]>;
  /** sample_id → its flags, for the samples listing's Specimens cell; absent on specimens. */
  findings?: Map<number, ListedFlag[]>;
  /** sample_id → how many of its specimens are at each stage, for the samples listing's Specimens cell; present only where asked for (`withStages`). */
  stages?: Map<number, SampleStages>;
  /** The area the `area` filter names, for its pill; null where the reader is shown nothing in it or the store holds no such area, absent with no filter. */
  area?: ListedArea | null;
  /** The sample the `sample` filter names, for its pill; null where the store holds no such sample, absent with no filter. Specimens only. */
  sample?: { sample_number: string } | null;
  /** specimen_id → its newest volunteer and newest expert determination; present only where asked for (`withDeterminations`). */
  determinations?: Map<number, ListedDeterminations>;
  /** specimen_id → the two determinations the staff specimens file shows; present only where asked for (`withStaffBlocks`). */
  staffBlocks?: Map<number, StaffBlocks>;
  /** specimen_id → the label's own date line (`14.VII2025-3.2`); present only where asked for (`withTableCells`). */
  labelLines?: Map<number, string>;
  /** sample_id → the full name of the program it was collected in; a sample outside every atlas has no entry. Only with `withTableCells`. */
  programNames?: Map<number, string>;
}

/** One determination as the Determination cell writes it: a name, and who made it and when. */
export interface ListedDetermination {
  rank: string;
  scientific_name: string;
  qualifier: DeterminationQualifier | null;
  /** The determiner's display name, else the name as the source wrote it; null where there is none. */
  determiner: string | null;
  determined_on: Date | null;
  determined_on_precision: "month" | "year" | null;
}

/** A specimen's two lines: the newest determination by a volunteer and the newest by an expert; either may be missing. */
export interface ListedDeterminations {
  volunteer: ListedDetermination | null;
  expert: ListedDetermination | null;
}

/**
 * What a sample is called on screen, as the `sample` filter's pill names it: the sample number as stored.
 * What names a sample on screen is undecided (beeline-d0s5), so this is the one place that choice is made.
 */
export const sampleName = (sample: { sample_number: string }): string => sample.sample_number;

/** An area as a listing names it in a filter's pill. */
export interface ListedArea {
  kind: AreaKind;
  /** As the source writes it; a page shows it through areaDisplayName. */
  name: string;
}

/** How the `area` filter names an area: its source and the source's own id, which is the area's key (schema/038). */
export const areaKey = (source: string, sourceId: string) => `${source}:${sourceId}`;

/** The two halves of an area key, or null where the text is not one. A source has no colon; an id may. */
export function parseAreaKey(key: string): { source: string; sourceId: string } | null {
  const at = key.indexOf(":");
  if (at <= 0 || at === key.length - 1) return null;
  return { source: key.slice(0, at), sourceId: key.slice(at + 1) };
}

/**
 * The area an `area` filter names, for its pill, where the reader may be
 * told the store holds it. The store holds an area only once a sample lies
 * inside it, so naming one says that somebody collected there. Staff are
 * told; anyone else is told only when the filter showed them a sample
 * there, which already says so. Otherwise a volunteer could ask about any
 * park by its public id and learn of a sample whose location is withheld
 * from them (Fable's review of beeline-9jd4).
 */
async function listedArea(
  db: Kysely<Database>,
  key: string,
  reader: Reader,
  found: number,
): Promise<ListedArea | null | undefined> {
  if (key === "") return undefined;
  const parsed = parseAreaKey(key);
  if (parsed === null) return null;
  if (!reader.staff && found === 0) return null;
  const { rows } = await sql<ListedArea>`
    SELECT kind, name FROM area WHERE source = ${parsed.source} AND source_id = ${parsed.sourceId}`.execute(db);
  return rows[0] ?? null;
}

/**
 * Whether a sample's floral host answers to a name typed in the host box
 * (beeline-rfkj.4): the name as the observation gave it, which every sample
 * with a host has, or what iNaturalist calls the host now, or its common name,
 * each in part and in either case. The last two are read through
 * inat_taxon_current_named, once for the whole query, as the set of stored
 * taxon ids they belong to, so that a host that was replaced is found by the
 * name it has now and by its current taxon's common name. A split, retired or
 * pending host has neither, and so is found only by the name as observed,
 * which is why that one stays in the filter and is not replaced by them. A
 * host with a name and no id answers through the taxon its name comes to
 * (the host name join, below), as it does on the page.
 */
const hostMatches = (term: string) =>
  sql<boolean>`(${likeContains(sql`lower(s.host_name_as_observed)`, term)}
    OR coalesce(s.host_inat_taxon_id, hnt.inat_taxon_id) IN (SELECT h.inat_taxon_id FROM inat_taxon_current_named h
                                WHERE ${likeContains(sql`lower(h.current_name)`, term)} OR ${likeContains(sql`lower(h.common_name)`, term)}))`;

// THE HOST NAME JOIN (beeline-rfkj.5). For a sample with a host name and no
// host id, the taxon its name comes to: both listings' queries (listSamples,
// listSpecimens) join host_name_taxon_cache as `hnt` on the name exactly as
// the sample holds it, only for a sample with no id, whose id would otherwise
// be its host. A join on the copy's key, so it adds no row; written as a
// correlated subquery instead it cost the host filter 70 to 85 milliseconds
// (pnpm bench:pages, 2026-11-15). The taxon is carried beside the id
// (host_name_taxon_id), never in place of it: hostInatTaxonId in the
// downloads is the id the sample holds, its identification on iNaturalist,
// so a host found by name has none there, and only its current name, family
// and common name are filled.

/** What a listing says about a row's host beyond the name as observed. */
interface HostNames {
  host_inat_taxon_id: bigint | null;
  host_name_taxon_id: bigint | null;
  host_current_name: string | null;
  host_family: string | null;
  host_common_name: string | null;
}

/** What iNaturalist now calls a cached host taxon, its family and its common name; each null where it has none. */
interface NamedHost {
  name: string | null;
  family: string | null;
  common: string | null;
}

/**
 * Every cached taxon's current name, family and common name, read once.
 * A download reads this once and gives it to every page of the file
 * ({@link HostNameMap}), so the whole file is one snapshot of the names and
 * does not pay for the view again with each page.
 */
export type HostNameMap = Map<bigint, NamedHost>;
export async function readHostNames(db: Kysely<Database>): Promise<HostNameMap> {
  const found = await db
    .selectFrom("inat_taxon_current_named as h")
    .select(["h.inat_taxon_id", "h.current_name", "h.family_name", "h.common_name"])
    .execute();
  return new Map(found.map((h) => [BigInt(h.inat_taxon_id), { name: h.current_name, family: h.family_name, common: h.common_name }]));
}

/**
 * A function that reads the host names the first time it is called and gives
 * the same map afterwards: for a download, whose pages are separate calls.
 */
export const hostNamesOnce = (db: Kysely<Database>): (() => Promise<HostNameMap>) => {
  let names: Promise<HostNameMap> | undefined;
  return () => (names ??= readHostNames(db));
};

/**
 * Fill in each row's host current name, family and common name, in reads for
 * the hosts on the page, not in a join of the page's own query (which would
 * resolve the whole cache for every row it sorts). A host the cache has not
 * read has none of them and its row keeps only the name as observed.
 *
 * `common` is for the pages, which show only the common name. A host that
 * iNaturalist has not retired, and has not said is absent, is its own current
 * taxon (inat_taxon_current: standing `current` is exactly that), so its name
 * is one lookup in plant_common_name_cache, about 2 milliseconds for a page.
 * Only a host that is retired or absent goes through inat_taxon_current_named,
 * which resolves the whole cache whatever it is asked for (about 19
 * milliseconds); a page rarely has one. `all` is for the API, which also gives
 * the current name and family, and reads the view for the hosts on the page.
 * A host with no id is named through the taxon its name comes to
 * (host_name_taxon_id) in each case, as the record page names it.
 * A {@link HostNameMap} is for a download: no read at all, the names having
 * been read once for the whole file.
 */
/** The taxon a row's host is read through: its id, or, with none, the taxon its name comes to. */
const hostTaxon = (r: HostNames): bigint | null => {
  const id = r.host_inat_taxon_id ?? r.host_name_taxon_id;
  return id === null ? null : BigInt(id);
};

async function nameHosts(db: Kysely<Database>, rows: HostNames[], detail: "common" | "all" | HostNameMap): Promise<void> {
  let byId: HostNameMap;
  if (detail instanceof Map) {
    byId = detail;
  } else {
    byId = new Map();
    const ids = [...new Set(rows.flatMap((r) => (hostTaxon(r) === null ? [] : [hostTaxon(r)!])))];
    if (ids.length > 0) {
      let viaView = ids;
      if (detail === "common") {
        const direct = await db
          .selectFrom("inat_taxon as t")
          .leftJoin("plant_common_name_cache as n", "n.inat_taxon_id", "t.inat_taxon_id")
          .where("t.inat_taxon_id", "in", ids)
          .where("t.is_active", "=", true)
          .where(({ not, exists, selectFrom }) =>
            not(exists(selectFrom("inat_taxon_absent as a").select("a.inat_taxon_id").whereRef("a.inat_taxon_id", "=", "t.inat_taxon_id"))),
          )
          .select(["t.inat_taxon_id", "t.name", "n.common_name"])
          .execute();
        // Its own current taxon, so its name is the taxon's: the Host plant cell names a host Beeline holds no name for by it.
        for (const d of direct) byId.set(BigInt(d.inat_taxon_id), { name: d.name, family: null, common: d.common_name });
        // What is left is retired or absent, whose current taxon needs working out. A taxon the cache does not
        // hold has no row in the view, so asking for it finds nothing.
        viaView = ids.filter((id) => !byId.has(id));
      }
      if (viaView.length > 0) {
        const found = await db
          .selectFrom("inat_taxon_current_named as h")
          .where("h.inat_taxon_id", "in", viaView)
          .select(["h.inat_taxon_id", "h.current_name", "h.family_name", "h.common_name"])
          .execute();
        for (const h of found) byId.set(BigInt(h.inat_taxon_id), { name: h.current_name, family: h.family_name, common: h.common_name });
      }
    }
  }
  for (const r of rows) {
    const id = hostTaxon(r);
    const h = id === null ? undefined : byId.get(id);
    r.host_current_name = h?.name ?? null;
    r.host_family = h?.family ?? null;
    r.host_common_name = h?.common ?? null;
  }
}
/** An ISO date from the query string, compared as a DATE rather than text. */
const asDate = (iso: string) => sql<Date>`CAST(${iso} AS DATE)`;

/**
 * Newest first, and within a day the collector's own numbering — descending,
 * so the last sample of the day is the first one you see. Sample numbers are
 * text ('3', 'OBAS-00657'), so length comes first: for the digit strings a
 * collector actually types that is natural order (12 before 9, not after
 * it), and for a fixed-width trap series it changes nothing. Ordering by the
 * entity id instead would order by upload, and a day's samples reach
 * iNaturalist in whatever order they were photographed (Peter, 2026-08-23).
 */
export const BY_SAMPLE_NUMBER = sql`length(s.sample_number) DESC, s.sample_number DESC`;

/**
 * The same numbering rule in either direction: length first, then the
 * string, so digit strings read in natural order whichever way they run.
 */
const sampleNumber = (dir: SortDirection) =>
  dir === "desc" ? BY_SAMPLE_NUMBER : sql`length(s.sample_number) ASC, s.sample_number ASC`;

/** The primary collector's name as it sorts: family name, then given — whose series the number is. */
const PRIMARY_COLLECTOR_SORT = sql`(SELECT concat_ws(' ', p.family_name, p.given_name, p.display_name)
  FROM sample_primary_collector pc JOIN person p ON p.entity_id = pc.person_id
  WHERE pc.sample_id = s.entity_id)`;

/**
 * A listing's ORDER BY: the chosen sort, then a tie-breaker that orders equal values (newest first, then by sample
 * number). The order is total only once the caller appends the listing's own key (`s.entity_id`, or `sp.sample_id` and
 * `sp.specimen_number`), which it does after this. A sort the listing lacks falls back to the default order rather than erroring: the URL is typed by
 * hand sometimes.
 */
function listingOrder(query: ListingQuery, grain: Grain, p: PlaceColumns) {
  const chosen = SORTS[query.sort];
  const def = chosen.grains.includes(grain) ? chosen : SORTS.date;
  const body = def.order(query.dir, p);
  switch (def.tie ?? "full") {
    case "none":
      return body;
    case "date":
      return sql`${body}, s.date_start DESC`;
    default:
      return sql`${body}, s.date_start DESC, ${BY_SAMPLE_NUMBER}`;
  }
}

/** The joins the chosen sort reads, which the page's inner query adds to the filters' on top of (a count has no order). */
export function orderJoins(query: ListingQuery, grain: Grain): ReadonlySet<Join> {
  const sort = SORTS[query.sort];
  return new Set(sort.grains.includes(grain) ? (sort.needs ?? []) : []);
}

/**
 * Whoever ran this sample, by display name or iNat login. Anyone on the
 * collector list counts: asking "show me Michael's samples" and getting only
 * the ones he numbered would be the same mistake the list exists to fix.
 */
/**
 * The sample `s` cites this iNaturalist observation: the one it holds now, or
 * one the old Beeline's records named for it (`sample_legacy_observation`),
 * so a link to the second of two merged observations still finds it. An exact
 * match on the number, never LIKE (beeline-slkv).
 */
const citesObservation = (id: number) => sql<boolean>`(
  s.inat_observation_id = ${id}
  OR EXISTS (SELECT 1 FROM sample_legacy_observation lo WHERE lo.sample_id = s.entity_id AND lo.inat_observation_id = ${id})
)`;

const collectedBy = (term: string) => sql<boolean>`EXISTS (
  SELECT 1 FROM sample_collector c
  JOIN person p ON p.entity_id = c.person_id
  LEFT JOIN inat_account a ON a.person_id = p.entity_id
  WHERE c.sample_id = s.entity_id
    AND (${likeContains(sql`lower(p.display_name)`, term)} OR ${likeContains(sql`lower(a.login)`, term)})
)`;

/**
 * Samples one of whose collectors belongs where the filter says. Any collector
 * on the sample, not only the primary — the same reach as the collector box,
 * because a pair collects together (beeline-77j).
 *
 * MEMBER_UNRECORDED is the absence, and it has to be an anti-join over the
 * whole collector list rather than a NULL test: a sample collected by a WaBA
 * member and someone nobody has asked about is not an unrecorded sample.
 */
const collectedByMember = (member: MemberFilter) =>
  member === MEMBER_UNRECORDED
    ? sql<boolean>`NOT EXISTS (
        SELECT 1 FROM sample_collector mc
        JOIN person_membership mm ON mm.person_id = mc.person_id
        WHERE mc.sample_id = s.entity_id
      )`
    : member === PROGRAM_MEMBERSHIP
      ? sql<boolean>`EXISTS (
          SELECT 1 FROM sample_collector mc
          JOIN person_membership mm ON mm.person_id = mc.person_id
          JOIN program ma ON ma.entity_id = mm.program_id
          WHERE mc.sample_id = s.entity_id AND ma.code = 'MM'
        )`
      : sql<boolean>`EXISTS (
          SELECT 1 FROM sample_collector mc
          JOIN person_membership mm ON mm.person_id = mc.person_id
          JOIN program ma ON ma.entity_id = mm.program_id
          WHERE mc.sample_id = s.entity_id AND ma.code = ${member}
        )`;

/**
 * Blocking and warning counts per sample, joined in as one pass over
 * sample_qc_finding rather than an EXISTS per row. Reading the roll-up rather
 * than qc_finding directly is what keeps a chip and printability agreeing once
 * a specimen-level rule exists: a finding on a specimen is a flag on its
 * sample, and both sides now learn that from the same view (beeline-2c3.29).
 *
 * Spelled inline in both listings rather than hoisted: Kysely types a joined
 * subquery against the query it lands in, and the two listings have
 * different shapes.
 */
const QC_COUNT_SELECTIONS = [
  sql<number>`CAST(sum(CASE WHEN r.severity = 'blocking' THEN 1 ELSE 0 END) AS INTEGER)`.as("blocking"),
  sql<number>`CAST(sum(CASE WHEN r.severity = 'warning' THEN 1 ELSE 0 END) AS INTEGER)`.as("warning"),
] as const;

/**
 * Which kinds of flag each sample carries, for the Specimens cell's held-back
 * line and the filters in its menu (beeline-ik0d, beeline-8jj2.4), gathered in the pass that counts them: as rule names it
 * costs nothing more, measured on production's store. What the findings say
 * costs more than it is worth here. Gathered in this pass, it adds about a
 * third to every samples page, since every sample's details are built to be
 * aggregated; asked for afterwards by the page's ids, the union of rules is
 * built again over every sample, the ids not reaching inside it, which cost
 * the same. So the listing leaves what a finding says to the sample page.
 * "rule:severity", comma-separated.
 */
const FLAG_LIST = sql<string | null>`string_agg(DISTINCT concat(f.rule_name, ':', r.severity), ',')`.as("flag_list");

/** The sample (alias `s`) carries this kind of flag: the filter by one kind of flag. */
const flaggedWith = (rule: QcRuleName) =>
  sql<boolean>`EXISTS (SELECT 1 FROM sample_qc_finding kf WHERE kf.sample_id = s.entity_id AND kf.rule_name = ${rule})`;

/** The kinds of flag a sample carries, blocking first, then by rule. */
function parseFlags(list: string | null): ListedFlag[] {
  return (list ?? "")
    .split(",")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const [rule, severity] = entry.split(":") as [QcRuleName, "blocking" | "warning"];
      return { rule, severity, details: [] as string[] };
    })
    .sort((a, b) => (a.severity === b.severity ? a.rule.localeCompare(b.rule) : a.severity === "blocking" ? -1 : 1));
}

/** How many of a sample's specimens are at each stage, each counted once: the columns of sample_specimen_stage (schema/156). */
export interface SampleStages {
  expert: number;
  volunteer: number;
  printed: number;
  ready: number;
  awaiting_place: number;
  held_back: number;
  never_printed: number;
}

/**
 * Where each of the given samples' specimens are now, as sample_specimen_stage says, for a page of samples
 * (beeline-8jj2.4). That view reads blocking_sample, which costs about 300 ms however few samples are asked for
 * (beeline-vwbd) and which the page has already paid for in the flags it reads, so this reads the view under it,
 * sample_specimen_stage_part, for the ids, and takes `blocked` from those flags. The rule for a blocked sample is
 * the view's own, stated again: test/specimen-stage.test.ts holds the two equal on every fixture.
 */
export async function sampleStages(db: Kysely<Database>, blocked: ReadonlyMap<number, boolean>): Promise<Map<number, SampleStages>> {
  const stages = new Map<number, SampleStages>();
  if (blocked.size === 0) return stages;
  const parts = await db
    .selectFrom("sample_specimen_stage_part")
    .selectAll()
    .where("sample_id", "in", [...blocked.keys()])
    .execute();
  for (const p of parts) {
    // The places a flag holds back are the ones that would otherwise print, on a sample with a count.
    const prints = p.count_positive && blocked.get(p.sample_id) !== true;
    stages.set(p.sample_id, {
      expert: p.expert,
      volunteer: p.volunteer,
      printed: p.printed,
      ready: p.run_ready + (prints ? p.unrun : 0),
      awaiting_place: p.awaiting_place,
      held_back: prints ? 0 : p.unrun,
      never_printed: p.never_printed,
    });
  }
  return stages;
}

/** The place columns as one haystack: a person types a place, not a column. */
/**
 * Who is reading, as far as the location rule cares: staff, or whose
 * collecting is theirs — the signed-in person, and the person they act for
 * when the switch is on, since a delegate reads a household's records as the
 * household does. Impersonation passes only the person impersonated, so the
 * view stays theirs.
 */
export interface Reader {
  staff: boolean;
  personIds: readonly number[];
}

/** Staff: everything, every location. For the program archives and the jobs, which are staff's. */
export const STAFF_READER: Reader = { staff: true, personIds: [] };

/**
 * Whether this sample's location is not the reader's to see: iNaturalist
 * obscures or hides it from everyone but its observer, as the sample's stored
 * `geoprivacy` or `taxon_geoprivacy` says, and the reader is neither staff nor
 * one of its collectors. A sample whose observation Beeline has never read has
 * no setting stored, so its location is shown: Peter decided on 2026-11-23 not
 * to protect samples whose observation Beeline has never read (beeline-gab9).
 *
 * Reads `own`, the reader's own samples, which every query that uses it joins
 * first (`ownSamples`).
 */
export function withheld(reader: Reader) {
  return reader.staff
    ? sql<boolean>`FALSE`
    : sql<boolean>`((s.geoprivacy IS NOT NULL OR ${COLLECTED_FROM_PROTECTED_PLANT})
                    AND own.sample_id IS NULL)`;
}

/**
 * The sample cites an observation iNaturalist has never given Beeline and,
 * asked for it by id, answered without it (schema/060 observation_absent,
 * beeline-wcc6): deleted upstream, so there is no page to send anyone to and
 * nothing to read. Correlated on `s`, for a query that has `s` in scope. The
 * same two conditions as the missing-upstream flag's second branch
 * (schema/120).
 */
export const observationGone = sql<boolean>`EXISTS (
  SELECT 1 FROM observation_absent ab
  WHERE ab.inat_id = s.inat_observation_id
    AND NOT EXISTS (SELECT 1 FROM observation_field gf WHERE gf.inat_id = s.inat_observation_id))`;

/** The reader's own samples, as SQL to join as `own`, for a query written in SQL. */
export const ownSamplesSql = (reader: Reader) =>
  sql`(SELECT DISTINCT oc.sample_id FROM sample_collector oc
       WHERE oc.person_id IN (${sql.join((reader.personIds.length === 0 ? [-1] : reader.personIds).map((id) => sql`${id}`))}))`;

/** The reader's own samples, one row each, joined as `own`. */
const ownSamples = (db: Kysely<Database>, reader: Reader) =>
  db
    .selectFrom("sample_collector as oc")
    .where("oc.person_id", "in", reader.personIds.length === 0 ? [-1] : [...reader.personIds])
    .select("oc.sample_id")
    .distinct()
    .as("own");

/**
 * The place a reader may see: a withheld sample keeps its state and country,
 * as iNaturalist's public view of an obscured observation does, and its
 * county unless the observation is private, where iNaturalist shows nothing.
 */
export interface PlaceColumns {
  locality: RawBuilder<string | null>;
  county: RawBuilder<string | null>;
  /**
   * The names of the areas the point lies inside (beeline-9jd4), so the place
   * filter finds a sample by the wilderness it was collected in (Peter,
   * 2026-10-26). Withheld with the locality, since a name says where the
   * point is.
   */
  areas: RawBuilder<string | null>;
}

export function placeColumns(reader: Reader): PlaceColumns {
  const hidden = withheld(reader);
  return {
    locality: sql<string | null>`CASE WHEN ${hidden} THEN NULL ELSE s.locality END`,
    county: sql<string | null>`CASE WHEN ${hidden} AND (s.geoprivacy = 'private' OR s.taxon_geoprivacy = 'private')
                                    THEN NULL ELSE s.county END`,
    areas: sql<string | null>`CASE WHEN ${hidden} THEN NULL ELSE
      (SELECT string_agg(sac.name, ' ') FROM sample_area_current sac WHERE sac.sample_id = s.entity_id) END`,
  };
}

/** A location column as the reader may see it: nothing, where the location is withheld. */
const located = <T>(hidden: RawBuilder<boolean>, column: RawBuilder<T>) =>
  sql<T | null>`CASE WHEN ${hidden} THEN NULL ELSE ${column} END`;

const placeHaystack = (p: PlaceColumns) =>
  sql<string>`lower(concat_ws(' ', ${p.locality}, ${p.county}, s.state_province, s.country, ${p.areas}))`;

/**
 * Words that only say what kind of place the next one is. A county is stored
 * as its bare name (`countyName` strips iNaturalist's suffix), so "King county"
 * would otherwise find nothing. Bare "co" stays: it is also Colorado's code.
 */
const PLACE_KIND_WORDS = new Set(["county", "co."]);

/**
 * The place filter's words, each to be found somewhere in the haystack, so
 * "King, WA" matches a sample whose county is King and state WA though the
 * haystack never holds that string (beeline-ky5e). A search that is nothing
 * but kind words is kept whole rather than matching everything.
 */
export function placeWords(term: string): string[] {
  const words = term.toLowerCase().split(/[\s,]+/).filter((w) => w !== "");
  const named = words.filter((w) => !PLACE_KIND_WORDS.has(w));
  return named.length > 0 ? named : words;
}

function placeMatches(term: string, p: PlaceColumns) {
  const words = placeWords(term);
  // A search of only commas names no place; it narrows nothing.
  if (words.length === 0) return sql<boolean>`TRUE`;
  return sql<boolean>`(${sql.join(
    words.map((w) => likeContains(placeHaystack(p), w)),
    sql` AND `,
  )})`;
}

/** What a picked place can be (`place_kind`, beeline-y2ic). Areas are picked through `area`. */
export const PLACE_KINDS = ["state", "county", "locality"] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];

/**
 * One reading of a picked place's text: the locality (null where the kind has none), the county and the state. A
 * county or a state of null must be blank on the sample; a county is given as the names it may be stored as.
 */
interface PlaceReading {
  locality: string | null;
  county: readonly string[] | null | undefined;
  /** The state as the sample may store it (lower case): a code, or what a state's name resolves to. */
  state: readonly string[] | null | undefined;
}

/**
 * The longest text a picked place may have (`place` beside a `place_kind`), where a typed one is cut at
 * {@link MAX_TEXT_CHARS}. A pick is the text the list filled in (a locality, its county and its state), and one
 * cut short would never read back as the place; the list offers no row longer than this, so every row survives.
 */
export const PLACE_PICK_MAX_CHARS = 500;

/**
 * Whitespace for the place filter: the ASCII kinds and the no-break space, written out so that this function and the
 * SQL (`placeNorm`) mean the same set. JavaScript's own `trim()` and `\s` strip more kinds than DuckDB does.
 */
const PLACE_SPACE = "[ \\t\\n\\r\\f\\v\\x{a0}]+";
const PLACE_SPACE_JS = /[ \t\n\r\f\v\u00a0]+/g;

/** A stored or offered place part with runs of whitespace made one space and its edges trimmed; its case and commas stay. */
export const squashSpace = (value: string): string => value.replace(PLACE_SPACE_JS, " ").replace(/^ | $/g, "");

/**
 * How a picked place's text and a stored place part are compared, on both sides: whitespace squashed, no space
 * either side of a comma, lower case. So `A, B`, `A,B` and `A ,  B` are one place, and a stored value is never changed.
 */
export const normPlace = (value: string): string => squashSpace(value).replace(/ ?, ?/g, ",").toLowerCase();

/** The SQL twin of {@link normPlace}; a null is blank. */
const placeNorm = (column: RawBuilder<unknown>) =>
  sql<string>`lower(regexp_replace(regexp_replace(regexp_replace(coalesce(${column}, ''), ${PLACE_SPACE}, ' ', 'g'), ' ?, ?', ',', 'g'), '^ +| +$', '', 'g'))`;

const COUNTY_SUFFIX = / county$/;
/**
 * What a picked state's text can be stored as: the text itself (a code, or a name the store spells out), and the code
 * the catalog gives a state's name (the list offers `Washington`, the store holds `WA`). The names are the English
 * catalog's, the same map that writes them in the list. `text` is normalised.
 */
const stateStored = (text: string): string[] => {
  const code = Object.entries(en.combobox.regions).find(([, name]) => name.toLowerCase() === text)?.[0];
  return [...new Set([text, ...(code === undefined ? [] : [code.toLowerCase()])])];
};
/** A county as the list writes it, with "County" and without (a store may hold either), normalised. */
const countyNames = (text: string): string[] => [...new Set([text, text.replace(COUNTY_SUFFIX, "")])];

/**
 * The ways a picked place's text can be read, from the right: the state is the last part, then the county, and what is
 * left is the locality, which may itself hold commas, even empty parts. A locality with no county or no state has fewer
 * parts, so a text is read every way it could be (`King, King County, WA` as a locality in King County, and also as a
 * locality "King, King County" in no county), and a sample is found if any reading is exact. Matches the lists
 * (`placeSuggestions`): `Benton County, OR`, `Capital, BC`, `Corvallis, Benton County, OR`, `Corvallis, OR`, `Corvallis`.
 * The text is read after {@link normPlace}, as the stored columns are in SQL, so every part is lower case.
 */
export function placeReadings(kind: PlaceKind, text: string): PlaceReading[] {
  const norm = normPlace(text);
  if (norm === "") return [];
  const parts = norm.split(",");
  const n = parts.length;
  const head = (k: number) => parts.slice(0, k).join(",");
  const named = (k: number) => parts[k] !== "";
  if (kind === "state") return n === 1 ? [{ locality: null, county: undefined, state: stateStored(norm) }] : [];
  if (kind === "county") {
    return [
      ...(n >= 2 && named(n - 1) && head(n - 1) !== "" ? [{ locality: null, county: countyNames(head(n - 1)), state: [parts[n - 1]!] }] : []),
      ...(head(n) !== "" ? [{ locality: null, county: countyNames(head(n)), state: null }] : []),
    ];
  }
  return [
    ...(n >= 3 && named(n - 1) && named(n - 2) && head(n - 2) !== "" ? [{ locality: head(n - 2), county: countyNames(parts[n - 2]!), state: [parts[n - 1]!] }] : []),
    ...(n >= 2 && named(n - 1) && head(n - 1) !== "" ? [{ locality: head(n - 1), county: null, state: [parts[n - 1]!] }] : []),
    { locality: head(n), county: null, state: null },
    ...(n >= 2 && named(n - 1) && head(n - 1) !== "" ? [{ locality: head(n - 1), county: countyNames(parts[n - 1]!), state: null }] : []),
  ];
}

/**
 * The exact filter of a picked place (`place_kind`): equality on the parts its text names, compared as
 * {@link normPlace} (in SQL, `placeNorm`) on both sides, read as the reader's own Place cell reads them. The locality
 * and the county come through `placeColumns(reader)`, so a sample whose locality or county is blanked for this
 * reader is not found by it, and nothing about it can be learned from the result: the same as for a place that does
 * not exist. The state is the sample's own, which is never withheld. Null where the text is not read for its kind.
 */
export function placeExact(kind: PlaceKind, text: string, p: PlaceColumns): RawBuilder<boolean> | null {
  const readings = placeReadings(kind, text);
  if (readings.length === 0) return null;
  // A county iNaturalist stored with its state or district after a comma is read by its first part.
  // A US county is compared without its "County" on the stored side as on the picked text's (`countyNames`), so a county
  // stored as "Benton County" and one stored as "Benton" are the same, whichever way the pick spells it.
  const countyBase = placeNorm(sql`CASE WHEN ${p.county} LIKE '%,%' THEN split_part(${p.county}, ',', 1) ELSE ${p.county} END`);
  // The rule the list uses (`countyName`, then " County" added only in the USA): a county iNaturalist stored with a comma
  // loses its "County" in any country, one stored without a comma only in the USA, where the list writes it back.
  const countyNorm = sql`CASE WHEN ${p.county} LIKE '%,%' OR s.country = 'USA' THEN regexp_replace(${countyBase}, ' county$', '') ELSE ${countyBase} END`;
  const one = (r: PlaceReading) => {
    const parts: RawBuilder<boolean>[] = [];
    if (r.locality !== null) parts.push(sql<boolean>`${placeNorm(p.locality)} = ${r.locality}`);
    if (r.county === null) parts.push(sql<boolean>`${placeNorm(p.county)} = ''`);
    else if (r.county !== undefined) parts.push(sql<boolean>`${countyNorm} IN (${sql.join(r.county.map((c) => sql`${c}`))})`);
    if (r.state === null) parts.push(sql<boolean>`${placeNorm(sql`s.state_province`)} = ''`);
    else if (r.state !== undefined) parts.push(sql<boolean>`${placeNorm(sql`s.state_province`)} IN (${sql.join(r.state.map((c) => sql`${c}`))})`);
    return sql<boolean>`(${sql.join(parts, sql` AND `)})`;
  };
  return sql<boolean>`(${sql.join(readings.map(one), sql` OR `)})`;
}

/**
 * The place filter's condition: the exact match where the text is a pick that finds a sample this reader may see
 * (`prepared.placeKind`, resolved beforehand), else the words as typed.
 */
function placeCondition(text: string, c: { place: PlaceColumns; prepared: Prepared }) {
  const kind = c.prepared.placeKind as PlaceKind | null | undefined;
  return (kind == null || kind === ("" as PlaceKind) ? null : placeExact(kind, text, c.place)) ?? placeMatches(text, c.place);
}

/**
 * The sample (alias `s`) lies inside this one area, for a reader who may see
 * where it is: an area says where the point is, as its name in the place
 * filter does, so a sample whose location is withheld is never found by it.
 */
function insideArea(key: string, reader: Reader) {
  const parsed = parseAreaKey(key);
  if (parsed === null) return sql<boolean>`FALSE`;
  return sql<boolean>`(NOT ${withheld(reader)} AND EXISTS (
    SELECT 1 FROM sample_area_current sac
    WHERE sac.sample_id = s.entity_id AND sac.source = ${parsed.source} AND sac.source_id = ${parsed.sourceId}))`;
}

/**
 * The sample (alias `s`) lies inside a national wildlife refuge, for a reader
 * who may see where it is: as with `insideArea`, a withheld location is never
 * found by where it is.
 */
function inRefuge(reader: Reader) {
  return sql<boolean>`(NOT ${withheld(reader)} AND EXISTS (
    SELECT 1 FROM sample_area_current sac WHERE sac.sample_id = s.entity_id AND sac.kind = 'refuge'))`;
}

const blockingCount = sql<number>`coalesce(qc.blocking, 0)`;
const warningCount = sql<number>`coalesce(qc.warning, 0)`;

/**
 * The QC filter as a predicate over the joined counts — null for "any", so
 * the default listing adds no condition at all.
 */
function qcPredicate(status: QcStatus) {
  switch (status) {
    // Everything carrying a flag of either severity — where the dashboard
    // sends you for the seasons it has stopped asking about (beeline-2c3.24).
    // Bracketed: Kysely ANDs a raw predicate onto the other filters as it
    // stands, so a bare OR let any heads-up anywhere past scope and dates
    // (beeline-ryd2).
    case "flagged":
      return sql<boolean>`(${blockingCount} > 0 OR ${warningCount} > 0)`;
    case "blocking":
      return sql<boolean>`${blockingCount} > 0`;
    case "warning":
      return sql<boolean>`${blockingCount} = 0 AND ${warningCount} > 0`;
    case "clean":
      return sql<boolean>`${blockingCount} = 0 AND ${warningCount} = 0`;
    // A locality that will not do for a label, or none: what the Place
    // cell's editor fixes (beeline-7ywr). The same two findings the front
    // page offers a suggested locality on.
    case "locality":
      return sql<boolean>`EXISTS (
        SELECT 1 FROM sample_qc_finding lf
        WHERE lf.sample_id = s.entity_id
          AND (lf.rule_name = 'locality_format'
               OR (lf.rule_name = 'missing_required_field' AND lf.details LIKE '%locality%')))`;
    case "any":
      return null;
  }
}

/**
 * The joins of a sample selection: the sample, what the scope and the filters read, and the flag roll-up where a
 * caller selects it. A function of its own so that the type of the builder can be named by the conditions below.
 *
 * `sample_location` is not joined here: no filter or sort reads it. The page's rows join it in listSamples, whole
 * and blanked in the select (`located`): a condition in the ON that reads `own` cost a volunteer's listing 7.5 s
 * against 0.1 s.
 *
 * THE JOINS BELOW ARE WRITTEN TWICE: here, for what a filter or the order reads, and in listSamples, for the page's
 * rows. A change to a join's condition must be made in both.
 */
function sampleSelection(db: Kysely<Database>, reader: Reader, rollup: boolean) {
  return (
    db
      .selectFrom("sample as s")
      .leftJoin("host_name_taxon_cache as hnt", (join) =>
        join.onRef("hnt.host_name", "=", "s.host_name_as_observed").on("s.host_inat_taxon_id", "is", null),
      )
      .leftJoin("sample_atlas as sa", "sa.sample_id", "s.entity_id")
      .leftJoin("program as a", "a.entity_id", "sa.atlas_id")
      .leftJoin("program_abbreviation as pab", "pab.program_id", "a.entity_id")
      // Only `withheld` reads this, and for staff it reads nothing.
      .$if(!reader.staff, (qb) => qb.leftJoin(ownSamples(db, reader), (join) => join.onRef("own.sample_id", "=", "s.entity_id")))
      // The flag roll-up: the listing selects it, and a count needs it only for a status filter.
      .$if(rollup, (qb) =>
        qb.leftJoin(
          (eb) =>
            eb
              .selectFrom("sample_qc_finding as f")
              .innerJoin("qc_rule as r", "r.name", "f.rule_name")
              .where("f.sample_id", "is not", null)
              .groupBy("f.sample_id")
              .select(["f.sample_id as sample_id", ...QC_COUNT_SELECTIONS, FLAG_LIST])
              .as("qc"),
          (join) => join.onRef("qc.sample_id", "=", "s.entity_id"),
        ),
      )
  );
}
type SampleBase = ReturnType<typeof sampleSelection>;
type SampleCond = Cond<SampleBase>;

/** A sample is any of these: where the search box looks (an observation's address finds only by observation). */
const sampleSearch = (q: string): SampleCond => {
  const observation = observationFromSearch(q);
  return ({ or, exists, selectFrom }) =>
    or([
      ...(observation === null ? [] : [citesObservation(observation.id)]),
      // An observation's address is nothing else, so it skips the text matches.
      ...(observation?.fromUrl
        ? []
        : [
            likeContains(sql`lower(s.sample_number)`, q),
            // The same match the collector filter makes, so one name behaves the
            // same way in both boxes.
            collectedBy(q),
            exists(
              selectFrom("specimen as sp")
                .select("sp.entity_id")
                .whereRef("sp.sample_id", "=", "s.entity_id")
                .where(likeContains(sql`lower(sp.field_number)`, q)),
            ),
          ]),
    ]);
};

/**
 * What the host-plant "identified to" choices add (HostRankFilter), on `sample`, which both listings read. Only
 * `none` looks at the name: a host with a name and no rank is in none of the others. `genus` needs a rank, so a
 * null one never matches a `NOT IN`.
 */
function hostRankConditions(v: HostRankFilter): Array<Expression<SqlBool>> {
  const species = sql.join(HOST_SPECIES_OR_FINER_RANKS.map((rank) => sql`${rank}`));
  switch (v) {
    case "none":
      return [sql<boolean>`s.host_name_as_observed IS NULL`];
    case "species":
      return [sql<boolean>`s.host_rank IN (${species})`];
    case "genus":
      return [sql<boolean>`s.host_rank IS NOT NULL`, sql<boolean>`s.host_rank NOT IN (${species})`];
    default:
      return [];
  }
}

/** A sample at least one of whose specimens has one of these animals as its name of record. */
const sampleNamedIn =
  (animals: readonly number[]): SampleCond =>
  ({ exists, selectFrom }) =>
    exists(
      selectFrom("determination_of_record as d")
        .innerJoin("specimen as sp", "sp.entity_id", "d.specimen_id")
        .select("d.entity_id")
        .whereRef("sp.sample_id", "=", "s.entity_id")
        .where("d.animal_id", "in", animals.length === 0 ? [-1] : [...animals]),
    );

/** What each filter means on /samples. The type names every filter, so one cannot be forgotten. */
const SAMPLE_WHERE: WhereTable<SampleCond> = {
  // Overlap, not containment: a trap sample that was out across the window's start belongs in a window that names its end.
  from: (v) => [(eb) => eb("s.date_end", ">=", asDate(v as string))],
  to: (v) => [(eb) => eb("s.date_start", "<=", asDate(v as string))],
  place: (v, c) => [placeCondition(v, c)],
  placeKind: () => [],
  area: (v, c) => [insideArea(v, c.reader)],
  // Specimens only: a sample listing selects nothing of its own by it.
  sample: () => [],
  collector: (v) => [collectedBy(v)],
  member: (v) => [collectedByMember(v)],
  q: (v) => [sampleSearch(v)],
  // The picked taxon's ids where there is a pick (taxon_rank), else the typed prefix's.
  taxon: (_v, c) => [sampleNamedIn((c.prepared.taxonRank ?? c.prepared.taxon) as readonly number[])],
  taxonRank: () => [],
  // On a sample a naming band means at least one of its specimens is named that far, as the taxon filter finds a
  // sample by any one specimen (the part "band"). "Undetermined" means at least one of its specimens is still
  // waiting for a name; "determined" means none is, and there is something to determine; a sample with no
  // specimens yet is neither (the part "state"). The two parts are applied at different places in the order.
  det: (v, c, part) => {
    // DuckDB 2.0.1 stops with an internal error when a second subquery in the same statement reads
    // determination_of_record and the statement joins host_name_taxon_cache (every sample selection does), so with
    // a taxon, which reads it already, the determination join carries a condition that is always true. It keeps
    // the two reads from being treated as one (the SQL is in test/listings.test.ts, beeline-75b5).
    const apart = c.prepared.taxon != null || c.prepared.taxonRank != null;
    if (part === "band") {
      const band = inRankBand(v, "an.rank");
      if (band === null) return [];
      return [
        ({ exists, selectFrom }) =>
          exists(
            selectFrom("specimen as sp")
              .innerJoin("determination_of_record as d", (j) => (apart ? j.onRef("d.specimen_id", "=", "sp.entity_id").on("d.entity_id", "is not", null) : j.onRef("d.specimen_id", "=", "sp.entity_id")))
              .innerJoin("animal as an", "an.entity_id", "d.animal_id")
              .select("sp.entity_id")
              .whereRef("sp.sample_id", "=", "s.entity_id")
              .where(band),
          ),
      ];
    }
    if (v === "undetermined") {
      return [
        ({ exists, selectFrom }) =>
          exists(
            selectFrom("specimen as sp")
              .leftJoin("determination_of_record as d", (j) => (apart ? j.onRef("d.specimen_id", "=", "sp.entity_id").on("d.entity_id", "is not", null) : j.onRef("d.specimen_id", "=", "sp.entity_id")))
              .select("sp.entity_id")
              .whereRef("sp.sample_id", "=", "s.entity_id")
              .where("d.specimen_id", "is", null),
          ),
      ];
    }
    if (v === "determined") {
      return [
        ({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom("specimen as sp")
                .leftJoin("determination_of_record as d", (j) => (apart ? j.onRef("d.specimen_id", "=", "sp.entity_id").on("d.entity_id", "is not", null) : j.onRef("d.specimen_id", "=", "sp.entity_id")))
                .select("sp.entity_id")
                .whereRef("sp.sample_id", "=", "s.entity_id")
                .where("d.specimen_id", "is", null),
            ),
          ),
        // ...and something to have determined: an unprinted sample is neither.
        ({ exists, selectFrom }) =>
          exists(selectFrom("specimen as sp").select("sp.entity_id").whereRef("sp.sample_id", "=", "s.entity_id")),
      ];
    }
    return [];
  },
  year: (v) => [(eb) => eb(sql<number>`extract(year from s.date_start)`, "=", v as number)],
  host: (v) => [hostMatches(v)],
  hostRank: (v) => hostRankConditions(v as HostRankFilter),
  protectedPlant: () => [COLLECTED_FROM_PROTECTED_PLANT],
  // At least one of the sample's specimens, so a sample with one agreed and one disagreed specimen is under both.
  genus: (v) => [sql<boolean>`s.entity_id IN (SELECT gsp.sample_id FROM specimen gsp WHERE gsp.entity_id IN ${genusAgreementIs(v as GenusAgreementFilter)})`],
  kind: (v) => [(eb) => eb("s.kind", "=", v as SampleKind)],
  // "Printed" is every label on paper, counted against the specimen count in any season: a settled sample printed
  // only in part is not waiting unless staff released it, since a settled sample staff have not released never
  // prints, and is not all printed either (CodeRabbit). A settled sample that never printed and was not released is
  // neither. Nor is a sample whose request for additional specimens is open or in a run that has not printed
  // (beeline-3vs.10): those labels are waiting.
  labels: (v) =>
    v === "waiting"
      ? [sql<boolean>`EXISTS (SELECT 1 FROM sample_labels_waiting w WHERE w.sample_id = s.entity_id)`]
      : [
          sql<boolean>`s.specimen_count > 0
                   AND (SELECT count(*) FROM specimen_on_paper op
                        WHERE op.sample_id = s.entity_id AND op.specimen_number <= s.specimen_count) >= s.specimen_count
                   AND NOT EXISTS (SELECT 1 FROM additional_specimen_request_state q
                                   WHERE q.sample_id = s.entity_id AND q.state IN ('open', 'printing'))`,
        ],
  ecdysis: (v) => [
    sql<boolean>`EXISTS (SELECT 1 FROM specimen xsp WHERE xsp.sample_id = s.entity_id AND ${ecdysisPredicate(v as Exclude<EcdysisFilter, "any">, "xsp", "s", "a.code")})`,
  ],
  qc: (v) => [qcPredicate(v)!],
  flag: (v) => [flaggedWith(v as QcRuleName)],
};

/**
 * The order /samples applies its filters in, which is not the order of the URL (the determination filter is split
 * around the year, and the exact lookups of the API sit between the method and the labels). A change of order
 * changes the statement, and the recorded statements (test/listing-sql-recorded.test.ts) say so.
 */
const SAMPLE_STEPS: readonly Step[] = [
  "from", "to", "place", "placeKind", "area", "sample", "collector", "member", "q", "taxon", "taxonRank",
  ["det", "band"], "year", ["det", "state"], "genus", "host", "hostRank", "protectedPlant", "kind", "exact", "labels", "ecdysis", "qc", "flag",
];
checkSteps("samples", SAMPLE_STEPS);

/**
 * The samples a query selects, as this reader may see them: every filter and
 * the scope applied, nothing selected yet. One definition for the page, the
 * download, and the API's counts and groupings, so a count cannot be made
 * from a second copy of the filters and disagree with the listing.
 *
 * `rollup` says whether the caller selects the flag roll-up; a filter that reads it adds it
 * itself (`joinsNeeded`). `prepared` is what the filters looked up beforehand (`prepareFilters`).
 */
async function filteredSamples(
  db: Kysely<Database>,
  query: ListingQuery,
  personId: number,
  reader: Reader,
  exact: ExactLookup = {},
  rollup = true,
  ids?: readonly number[],
  prepared?: Prepared,
) {
  const ready = await prepareFilters(db, query, prepared ?? {}, reader);
  const place = placeColumns(reader);
  let base = sampleSelection(db, reader, rollup || joinsNeeded(query, "sample").has("rollup"));

  if (ids !== undefined) base = base.where("s.entity_id", "in", ids.length === 0 ? [-1] : [...ids]);
  if (query.scope === MINE) {
    base = base.where(({ exists, selectFrom }) =>
      exists(
        selectFrom("sample_collector as mine")
          .select("mine.sample_id")
          .whereRef("mine.sample_id", "=", "s.entity_id")
          .where("mine.person_id", "=", personId),
      ),
    );
  } else if (query.scope === OUTSIDE || query.scope === CATCH_ALL) {
    // Outside = no atlas, whether geography said so (no sample_atlas row —
    // the LEFT JOIN gives a NULL) or a human did (a row with a NULL atlas).
    base = base.where("sa.atlas_id", "is", null);
  } else if (query.scope === REFUGES) {
    base = base.where(inRefuge(reader));
  } else if (query.scope !== ALL) {
    base = base.where("a.code", "=", query.scope);
  }
  const context: WhereContext = { reader, place, prepared: ready };
  for (const step of SAMPLE_STEPS) {
    if (step === "exact") {
      if (exact.sample_number !== undefined) base = base.where(sql<boolean>`lower(s.sample_number) = ${exact.sample_number.toLowerCase()}`);
      if (exact.inat_observation_id !== undefined) base = base.where("s.inat_observation_id", "=", exact.inat_observation_id);
      if (exact.field_number !== undefined) {
        base = base.where(sql<boolean>`EXISTS (SELECT 1 FROM specimen xs WHERE xs.sample_id = s.entity_id AND lower(xs.field_number) = ${exact.field_number.toLowerCase()})`);
      }
      if (exact.catalog_number !== undefined) {
        base = base.where(sql<boolean>`EXISTS (SELECT 1 FROM specimen xs JOIN specimen_catalog_number xc ON xc.specimen_id = xs.entity_id
                                           WHERE xs.sample_id = s.entity_id AND lower(xc.catalog_number) = ${exact.catalog_number.toLowerCase()})`);
      }
      continue;
    }
    for (const cond of conditionsOf(step, SAMPLE_WHERE, query, context)) {
      base = typeof cond === "function" ? base.where(cond) : base.where(cond);
    }
  }

  return base;
}

/**
 * The names Beeline offers for each sample's point, for the page's samples alone: one 'name<TAB>basis' per line,
 * best first (`SampleRow.locality_choices`), and null where there are none or the location is withheld from this
 * reader. Asked for after the page is chosen, by the page's ids: as a column of the rows statement it was a
 * string_agg over every sample's candidates, 113 to 231 ms, against 6.5 ms for fifty ids (beeline-amdt.4).
 */
export async function nameLocalityChoices(db: Kysely<Database>, rows: Array<Pick<SampleRow, "sample_id" | "location_withheld" | "locality_choices">>) {
  // A row that does not say its location is withheld is treated as withheld: the rows are cast to their type, so a renamed column would not be noticed.
  const ids = rows.filter((r) => r.location_withheld === false).map((r) => r.sample_id);
  const found = new Map<number, string | null>();
  if (ids.length > 0) {
    const choices = await sql<{ sample_id: number; choices: string | null }>`
      SELECT g.sample_id, string_agg(concat(g.locality, chr(9), g.basis), chr(10) ORDER BY g.rank) AS choices
      FROM sample_locality_candidate_current g WHERE g.sample_id IN (${sql.join(ids)}) GROUP BY g.sample_id`.execute(db);
    for (const c of choices.rows) found.set(Number(c.sample_id), c.choices);
  }
  for (const r of rows) r.locality_choices = found.get(r.sample_id) ?? null;
}

/**
 * Each specimen's newest volunteer determination and newest expert determination (`counts_as_expert` false and true,
 * determination_judged, schema/109), newest by `recorded_at` and then by `entity_id`, which is not always the name of record (schema/110 puts the old Beeline's volunteer-field name last, and keeps Ecdysis's current name). Read by the
 * page's specimen ids and not as columns of the listing's statements, which the download, the API and the upload
 * also run (beeline-wpqm.7). The determiner is named as the Determination column always named it: the person's
 * display name, else the name as written. A specimen with neither has no entry.
 */
export async function nameDeterminations(db: Kysely<Database>, specimenIds: readonly number[]): Promise<Map<number, ListedDeterminations>> {
  const found = new Map<number, ListedDeterminations>();
  if (specimenIds.length === 0) return found;
  const read = await sql<ListedDetermination & { specimen_id: number; counts_as_expert: boolean }>`
    SELECT d.specimen_id, d.counts_as_expert, an.rank, an.scientific_name, d.qualifier,
           coalesce(p.display_name, d.determiner_name) AS determiner, d.determined_on, d.determined_on_precision
    FROM (
      SELECT x.*, row_number() OVER (PARTITION BY x.specimen_id, x.counts_as_expert ORDER BY x.outranked ASC, x.recorded_at DESC, x.entity_id DESC) AS rn
      FROM determination_judged x WHERE x.specimen_id IN (${sql.join(specimenIds)})
    ) d
    JOIN animal an ON an.entity_id = d.animal_id
    LEFT JOIN person p ON p.entity_id = d.determiner_id
    WHERE d.rn = 1`.execute(db);
  for (const r of read.rows) {
    const id = Number(r.specimen_id);
    const entry = found.get(id) ?? { volunteer: null, expert: null };
    const { specimen_id: _s, counts_as_expert, ...det } = r;
    entry[counts_as_expert ? "expert" : "volunteer"] = det;
    found.set(id, entry);
  }
  return found;
}

/**
 * One of the two determinations the staff specimens file shows for a specimen (`nameStaffBlocks`): the id it was read from,
 * so that an upload can tell whether it is still the one standing, and the cells the file writes for it.
 */
export interface StaffBlock {
  id: number;
  scientific_name: string;
  qualifier: DeterminationQualifier | null;
  sex: string | null;
  caste: string | null;
  /** The determiner as the CSV's identifiedBy writes them: the person's display name, else the name as written. */
  determiner: string | null;
  determined_on: Date | null;
  determined_on_precision: "month" | "year" | null;
}

/** What the staff specimens file shows of a specimen: its expert block and its volunteer block, each null where the specimen has none. */
export interface StaffBlocks {
  expert: StaffBlock | null;
  volunteer: StaffBlock | null;
}

/**
 * The two determinations the staff specimens file shows for each specimen (beeline-rzpu), read by the page's ids.
 *
 * THE EXPERT BLOCK is the determination of record's own first tier of schema/110: the best-ranked determination that counts as
 * an expert's (`counts_as_expert`) or that Ecdysis recorded and called expert (`channel = 'ecdysis_import' AND source_said_expert`),
 * ordered as the view orders it (outranked, `recorded_at`, `entity_id`). Whenever the specimen's record is an expert's, the block is
 * exactly the record. It is blank where the specimen has no determination in that tier.
 *
 * THE VOLUNTEER BLOCK is the best-ranked of the rest, ordered as `nameDeterminations` orders volunteer names. This is the one
 * meaning of "volunteer determination" in the staff file (CONTEXT.md, Determination): not in the expert tier, so a person staff have not
 * marked for the name, whatever the channel called them. A nomenclatural adjustment is not skipped, since it follows the
 * identification it renames and is judged as it is.
 *
 * Both are views on the day of download: a mark staff make later moves a determination from one block to the other.
 */
export async function nameStaffBlocks(db: Kysely<Database>, specimenIds: readonly number[]): Promise<Map<number, StaffBlocks>> {
  const found = new Map<number, StaffBlocks>();
  if (specimenIds.length === 0) return found;
  const read = await sql<StaffBlock & { specimen_id: number; first_tier: boolean }>`
    SELECT d.specimen_id, d.first_tier, d.entity_id AS id, an.scientific_name, d.qualifier, d.sex, d.caste,
           coalesce(p.display_name, d.determiner_name) AS determiner, d.determined_on, d.determined_on_precision
    FROM (
      SELECT x.*, (x.counts_as_expert OR (x.channel = 'ecdysis_import' AND x.source_said_expert)) AS first_tier,
             row_number() OVER (
               PARTITION BY x.specimen_id, (x.counts_as_expert OR (x.channel = 'ecdysis_import' AND x.source_said_expert))
               ORDER BY x.outranked ASC, x.recorded_at DESC, x.entity_id DESC) AS rn
      FROM determination_judged x WHERE x.specimen_id IN (${sql.join(specimenIds)})
    ) d
    JOIN animal an ON an.entity_id = d.animal_id
    LEFT JOIN person p ON p.entity_id = d.determiner_id
    WHERE d.rn = 1`.execute(db);
  for (const r of read.rows) {
    const id = Number(r.specimen_id);
    const entry = found.get(id) ?? { volunteer: null, expert: null };
    const { specimen_id: _s, first_tier, ...block } = r;
    entry[first_tier ? "expert" : "volunteer"] = { ...block, id: Number(block.id) };
    found.set(id, entry);
  }
  return found;
}

/**
 * Which specimens the expert and the volunteer name in the same genus, and which in different genera (beeline-d0tl,
 * Peter, 2026-12-05): a SELECT of `(specimen_id, agreement)`, `agreement` being 'agreed' or 'disagreed', for every
 * specimen that has a value. It is computed inside the listing's statement and only while the genus filter is in use,
 * as `sp.entity_id IN (SELECT specimen_id FROM (...) WHERE agreement = ?)`: no table keeps it.
 *
 * THE RULE. A specimen's expert name is its newest determination that counts as an expert's (`counts_as_expert`, determination_judged) by `recorded_at` then
 * `entity_id` that is not a nomenclatural adjustment (an `ecdysis_identification` row flagged so: Symbiota renaming
 * the record, as Your bees skips it). Its volunteer name is its newest volunteer determination by the same order,
 * not counting one entered in the new Beeline (`channel = 'in_app'`) and recorded after the FIRST expert
 * determination (the earliest `recorded_at` among the specimen's expert determinations that are not adjustments), so a
 * volunteer agreeing afterwards changes nothing, and does not start to count when a second expert event arrives. The
 * comparison is strict: an in-app row recorded at the very instant of the first expert row is kept. One from the old
 * Beeline or from a worksheet is trusted to have been made before the expert's, since its `recorded_at` is import
 * order. A name's genus is the node itself where its rank is genus,
 * else its ancestor of rank genus, walking `animal_tree.filed_under_id`. Agreed: both names have a genus and it is
 * the same one. Disagreed: both have a genus and they differ. No value: either name has no genus (it stops above
 * genus), either determination is missing, or the expert determination's `determiner_id` is one of the sample's
 * collectors (`sample_collector.person_id`).
 *
 * KNOWN LIMITS. An expert determination with no `determiner_id` (old Beeline imports, 2,629 pairs on the backup of
 * 2026-12-04) cannot be tested against the collectors, so it is compared; 10 pairs match a collector by name only.
 * The Determination cell shows the newest volunteer name, which can differ from the one compared here. Qualifiers
 * are ignored. A synonym is its own node in the tree, so a pair across a synonym and its accepted name in other
 * genera reads disagreed. The old Beeline takes volunteer determinations until 2026-12-31 and they are trusted as
 * earlier than the expert's.
 *
 * `arg_max` skips a NULL argument, so each newest row is carried as a struct, which is never NULL: a newest expert
 * row with a NULL `determiner_id` stays NULL and does not fall back to an older row's. The tree is walked down from
 * the genera with UNION, so a cycle ends; a genus filed under a genus keeps its own genus.
 */
export function genusAgreement(): RawBuilder<unknown> {
  return sql`
    WITH RECURSIVE genus_of(node_id, genus_id) AS (
      SELECT t.entity_id, t.entity_id FROM animal_tree t WHERE t.rank = 'genus'
      UNION
      SELECT t.entity_id, g.genus_id FROM animal_tree t JOIN genus_of g ON t.filed_under_id = g.node_id WHERE t.rank <> 'genus'
    ),
    newest AS (
      SELECT x.specimen_id, min(x.recorded_at) AS first_at,
             arg_max(struct_pack(recorded_at := x.recorded_at, animal_id := x.animal_id, determiner_id := x.determiner_person_id),
                     struct_pack(o := NOT x.outranked, r := x.recorded_at, i := x.entity_id)) AS expert
      FROM determination_judged x
      WHERE x.counts_as_expert AND x.entity_id NOT IN (SELECT i.determination_id FROM ecdysis_identification i WHERE i.nomenclatural_adjustment)
      GROUP BY x.specimen_id
    ),
    volunteer AS (
      SELECT v.specimen_id, arg_max(struct_pack(animal_id := v.animal_id), struct_pack(o := NOT v.outranked, r := v.recorded_at, i := v.entity_id)) AS name
      FROM determination_judged v JOIN newest n ON n.specimen_id = v.specimen_id
      WHERE NOT v.counts_as_expert AND NOT (v.channel = 'in_app' AND v.recorded_at > n.first_at)
        AND v.entity_id NOT IN (SELECT i.determination_id FROM ecdysis_identification i WHERE i.nomenclatural_adjustment)
      GROUP BY v.specimen_id
    )
    SELECT n.specimen_id,
           CASE WHEN ge.genus_id = gv.genus_id THEN 'agreed' ELSE 'disagreed' END AS agreement
    FROM newest n
    JOIN volunteer v ON v.specimen_id = n.specimen_id
    JOIN genus_of ge ON ge.node_id = n.expert.animal_id
    JOIN genus_of gv ON gv.node_id = v.name.animal_id
    WHERE NOT EXISTS (
      SELECT 1 FROM specimen xsp JOIN sample_collector sc ON sc.sample_id = xsp.sample_id
      WHERE xsp.entity_id = n.specimen_id AND sc.person_id = n.expert.determiner_id)`;
}

/** The specimens whose genus comparison has this value, as an uncorrelated `IN` list on a specimen's id. */
function genusAgreementIs(value: GenusAgreementFilter): RawBuilder<unknown> {
  return sql`(SELECT g.specimen_id FROM (${genusAgreement()}) g WHERE g.agreement = ${value})`;
}

/**
 * The line each specimen's label carries above its sample and specimen numbers, for the Field number cell
 * (beeline-wpqm.5). A specimen with a label in a printed run gets what that run froze (`printed_label.date_text` of
 * the newest printed run), never a recomputation: staff may correct a printed sample's dates and the labels keep the
 * old text (src/label-text.ts). Every other specimen's line is composed from the row now with `dateText`, which is
 * what a label would print from the record today; that includes every specimen the old Beeline printed, which have no
 * `printed_label` row. Read by the page's specimen ids, in a statement of its own.
 */
export async function nameLabelLines(
  db: Kysely<Database>,
  rows: ReadonlyArray<Pick<SpecimenRow, "specimen_id" | "specimen_number" | "sample_number" | "date_start" | "date_end">>,
): Promise<Map<number, string>> {
  const lines = new Map<number, string>();
  if (rows.length === 0) return lines;
  const frozen = await sql<{ specimen_id: number; date_text: string }>`
    SELECT l.specimen_id, l.date_text
    FROM (
      SELECT pl.specimen_id, pl.date_text,
             row_number() OVER (PARTITION BY pl.specimen_id ORDER BY r.printed_at DESC, r.entity_id DESC) AS rn
      FROM printed_label pl JOIN print_run r ON r.entity_id = pl.print_run_id
      WHERE r.printed_at IS NOT NULL AND pl.specimen_id IN (${sql.join(rows.map((r) => r.specimen_id))})
    ) l
    WHERE l.rn = 1`.execute(db);
  for (const f of frozen.rows) lines.set(Number(f.specimen_id), f.date_text);
  for (const r of rows) {
    if (lines.has(r.specimen_id)) continue;
    lines.set(
      r.specimen_id,
      dateText({ date_start: new Date(r.date_start), date_end: new Date(r.date_end), sample_number: r.sample_number, specimen_number: r.specimen_number }),
    );
  }
  return lines;
}

/** The full name of the program each of these samples was collected in (`sample_atlas`); a sample outside every atlas has none. */
export async function nameSamplePrograms(db: Kysely<Database>, sampleIds: readonly number[]): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  const ids = [...new Set(sampleIds)];
  if (ids.length === 0) return names;
  const read = await sql<{ sample_id: number; name: string }>`
    SELECT sa.sample_id, p.name FROM sample_atlas sa JOIN program p ON p.entity_id = sa.atlas_id
    WHERE sa.sample_id IN (${sql.join(ids)})`.execute(db);
  for (const r of read.rows) names.set(Number(r.sample_id), r.name);
  return names;
}

/**
 * The sorts the Specimens page has no column for since its heading menus dropped them (beeline-wpqm.7, .5). They stay
 * valid sort keys: the API accepts every one in SPECIMEN_SORT_KEYS, and a typed address that carries one still parses.
 * This list is the page's alone, so removing an order from a menu never removes it from the API.
 */
const DROPPED_SPECIMEN_PAGE_SORTS: readonly SortKey[] = ["determination", "determiner", "number", "collector", "place", "host", "atlas"];

/** The sorts the Specimens page offers in its menus: those of {@link SPECIMEN_SORT_KEYS} that are not dropped from the page. */
export const SPECIMEN_PAGE_SORT_KEYS: readonly SortKey[] = SPECIMEN_SORT_KEYS.filter((k) => !DROPPED_SPECIMEN_PAGE_SORTS.includes(k));

/**
 * The query the Specimens page runs. A sort the page's menus no longer offer (DROPPED_SPECIMEN_PAGE_SORTS) orders by
 * date, as every sort a listing lacks does, but is written out here so the heading shows the order really in force;
 * the API keeps its own list and is unchanged.
 */
export function specimenPageQuery(query: ListingQuery): ListingQuery {
  // The direction is reset too: it was resolved from the dropped key's kind (text, so ascending), and a bookmark of
  // "Determined by, A to Z" is exactly `?sort=determiner`. The page then shows what /specimens shows with no sort.
  return DROPPED_SPECIMEN_PAGE_SORTS.includes(query.sort) ? { ...query, sort: DEFAULT_SORT, dir: defaultDirection(DEFAULT_SORT) } : query;
}

/**
 * The sorts the Samples page has no column for since the Flags column folded into the Specimens cell (beeline-8jj2.4).
 * They stay valid sort keys: the API accepts every one in SAMPLE_SORT_KEYS. This list is the page's alone.
 */
const DROPPED_SAMPLE_PAGE_SORTS: readonly SortKey[] = ["flags"];

/** The query the Samples page runs: a sort its menus no longer offer orders by date, written out so the heading shows the order really in force. */
export function samplePageQuery(query: ListingQuery): ListingQuery {
  return DROPPED_SAMPLE_PAGE_SORTS.includes(query.sort) ? { ...query, sort: DEFAULT_SORT, dir: defaultDirection(DEFAULT_SORT) } : query;
}

export async function listSamples(
  db: Kysely<Database>,
  query: ListingQuery,
  personId: number,
  reader: Reader,
  opts: ListingPageOptions = {},
): Promise<Page<SampleRow>> {
  const hidden = withheld(reader);
  const place = placeColumns(reader);
  // The flag roll-up is read to choose the page only by a status filter and by the Flags sort. When it was, the page
  // carries the three columns it gave and the rows take them from there, rather than computing it a second time.
  const rolled = joinsNeeded(query, "sample").has("rollup") || orderJoins(query, "sample").has("rollup");
  // Whether a place pick stands is decided once, for the page and its total, so the two cannot disagree. (The taxon
  // lookups are left to each builder, as they always were.)
  const prepared: Prepared = { placeKind: await FILTER_PREPARE.placeKind!(query.placeKind, db, query, reader) };
  const base = await filteredSamples(db, query, personId, reader, opts.exact, rolled, opts.ids, prepared);
  const countQuery = opts.withTotal === false ? undefined : await samplesCountQuery(db, query, personId, reader, opts, base, prepared);

  const limit = opts.limit ?? PAGE_SIZE;
  const offset = opts.offset ?? (query.page - 1) * PAGE_SIZE;
  // The page is chosen first, from the samples' own keys and whatever the filters and the order read, and only then
  // are the rest of each row's columns looked up, for those rows alone: every per-row subquery and joined view was
  // computed for every sample in the store before the sort took its fifty (beeline-amdt.6). A new column goes in the
  // outer query below, unless a filter or a sort reads it, which puts it here.
  const pageKeys = base
    .select([
      "s.entity_id as sample_id",
      rolled ? sql<number | null>`qc.blocking`.as("blocking") : sql<number | null>`CAST(NULL AS INTEGER)`.as("blocking"),
      rolled ? sql<number | null>`qc.warning`.as("warning") : sql<number | null>`CAST(NULL AS INTEGER)`.as("warning"),
      rolled ? sql<string | null>`qc.flag_list`.as("flag_list") : sql<string | null>`CAST(NULL AS TEXT)`.as("flag_list"),
    ])
    .orderBy(listingOrder(query, "sample", place))
    .orderBy("s.entity_id")
    .limit(limit)
    .offset(offset);
  // Where the caller named the samples and said which are blocked, what the rows' cells read besides the rows
  // (stages, program names) needs nothing from the rows, so it is read while they are (beeline-kkzd).
  const early =
    opts.ids !== undefined && opts.flags !== undefined
      ? {
          stages: opts.withStages === true ? sampleStages(db, new Map(opts.ids.map((id) => [id, blockedBy(opts.flags!, id)] as const))) : undefined,
          programNames: opts.withTableCells === true ? nameSamplePrograms(db, opts.ids) : undefined,
        }
      : undefined;
  // Marked as handled at once: a read that fails while the rows are still being read would otherwise be an unhandled
  // rejection, which ends the process. Awaiting it below still throws its error into the request.
  early?.stages?.catch(() => {});
  early?.programNames?.catch(() => {});
  const [rows, count] = await Promise.all([
    db
      .with("pg", () => pageKeys)
      .selectFrom("pg")
      .innerJoin("sample as s", "s.entity_id", "pg.sample_id")
      // These joins repeat filteredSamples's: a change to a join's condition must be made in both.
      .leftJoin("host_name_taxon_cache as hnt", (join) =>
        join.onRef("hnt.host_name", "=", "s.host_name_as_observed").on("s.host_inat_taxon_id", "is", null),
      )
      .leftJoin("sample_atlas as sa", "sa.sample_id", "s.entity_id")
      .leftJoin("program as a", "a.entity_id", "sa.atlas_id")
      .leftJoin("program_abbreviation as pab", "pab.program_id", "a.entity_id")
      .$if(!reader.staff, (qb) =>
        qb
          .leftJoin(ownSamples(db, reader), (join) => join.onRef("own.sample_id", "=", "s.entity_id")),
      )
      .leftJoin("sample_location as loc", "loc.sample_id", "s.entity_id")
      .leftJoin("sample_method as smt", "smt.sample_id", "s.entity_id")
      .leftJoin("method as mth", "mth.code", "smt.method_code")
      // The flag roll-up, as `qc`: the page's own copy of it where the page was chosen by it, else computed here.
      .$if(rolled, (qb) => qb.leftJoin("pg as qc", "qc.sample_id", "s.entity_id"))
      .$if(!rolled && opts.flags === undefined, (qb) =>
        qb.leftJoin(
          (eb) =>
            eb
              .selectFrom("sample_qc_finding as f")
              .innerJoin("qc_rule as r", "r.name", "f.rule_name")
              .where("f.sample_id", "is not", null)
              .groupBy("f.sample_id")
              .select(["f.sample_id as sample_id", ...QC_COUNT_SELECTIONS, FLAG_LIST])
              .as("qc"),
          (join) => join.onRef("qc.sample_id", "=", "s.entity_id"),
        ),
      )
      .select([
        "s.entity_id as sample_id",
        "s.sample_number",
        "s.kind",
        "s.date_start",
        "s.date_end",
        place.locality.as("locality"),
        place.county.as("county"),
        "s.state_province",
        "s.country",
        "s.protocol",
        sql<boolean>`coalesce(mth.is_trap, false)`.as("near_trap"),
        "smt.trap_count as trap_count",
        "s.specimen_count",
        sql<number>`${SPECIMEN_TOTAL}`.as("specimen_total"),
        // What the next run will print for the open request, as the sample page says (specimenTotal).
        sql<number>`CAST(coalesce((SELECT sum(q.outstanding) FROM additional_specimen_request_state q
                                   WHERE q.sample_id = s.entity_id AND q.state = 'open'), 0) AS INTEGER)`.as(
          "specimens_pending",
        ),
        "s.inat_observation_id",
        observationGone.as("observation_gone"),
        sql<string | null>`coalesce(pab.abbreviation, a.code)`.as("atlas_abbreviation"),
        "s.host_name_as_observed as host_name",
        "s.host_rank",
        "s.host_inat_taxon_id",
        "hnt.inat_taxon_id as host_name_taxon_id",
        located(hidden, sql<number | null>`loc.latitude`).as("latitude"),
        located(hidden, sql<number | null>`loc.longitude`).as("longitude"),
        located(hidden, sql<number | null>`loc.coordinate_uncertainty_m`).as("coordinate_uncertainty_m"),
        located(hidden, sql<number | null>`loc.elevation_m`).as("elevation_m"),
        located(hidden, sql<string | null>`loc.source`).as("location_source"),
        "s.geoprivacy",
        "s.taxon_geoprivacy",
        hidden.as("location_withheld"),
        opts.flags !== undefined && !rolled ? sql<number>`0`.as("blocking") : blockingCount.as("blocking"),
        opts.flags !== undefined && !rolled ? sql<number>`0`.as("warning") : warningCount.as("warning"),
        opts.flags !== undefined && !rolled ? sql<string | null>`CAST(NULL AS TEXT)`.as("flag_list") : sql<string | null>`qc.flag_list`.as("flag_list"),
        sql<boolean>`EXISTS (SELECT 1 FROM sample_collector mine
                             WHERE mine.sample_id = s.entity_id AND mine.person_id = ${personId})`.as("mine"),
        sql<boolean>`EXISTS (SELECT 1 FROM printed_sample ps WHERE ps.sample_id = s.entity_id)`.as("printed"),
        sql<boolean>`${sql.raw(labelsInRunSql("s.entity_id"))}`.as("labels_in_run"),
        located(
          hidden,
          sql<string | null>`(SELECT ol.locality FROM observation_locality ol WHERE ol.inat_id = s.inat_observation_id)`,
        ).as("observed_locality"),
        sql<boolean>`EXISTS (SELECT 1 FROM sample_locality_override lo
                             WHERE lo.sample_id = s.entity_id AND lo.set_by IS DISTINCT FROM ${personId})`.as(
          "locality_set_by_other",
        ),
        sql<boolean>`EXISTS (SELECT 1 FROM sample_entry e WHERE e.sample_id = s.entity_id)`.as("entered"),
        sql<boolean>`EXISTS (SELECT 1 FROM sample_entry e WHERE e.sample_id = s.entity_id AND e.entered_by = ${personId})`.as(
          "entered_by_me",
        ),
        sql<boolean>`EXISTS (SELECT 1 FROM sample_entry e JOIN settled_sample ss ON ss.sample_id = e.sample_id WHERE e.sample_id = s.entity_id)`.as("entered_settled"),
      ])
      // The chosen rows in the order they were chosen in: the same total order, over fifty rows.
      .orderBy(listingOrder(query, "sample", place))
      .orderBy("s.entity_id")
      .execute(),
    // A streamed download pages through everything and never shows a total.
    countQuery === undefined ? Promise.resolve(undefined) : countQuery.executeTakeFirst(),
  ]);
  const sampleRows = rows as unknown as Array<SampleRow & { flag_list: string | null }>;
  await nameHosts(db, sampleRows, opts.hostNames ?? "all");
  const ids = sampleRows.map((r) => r.sample_id);
  if (opts.withLocalityChoices === true) await nameLocalityChoices(db, sampleRows);
  else for (const r of sampleRows) r.locality_choices = null;
  const findings = new Map(
    sampleRows.map((r) => [r.sample_id, opts.flags !== undefined ? [...(opts.flags.get(r.sample_id) ?? [])] : parseFlags(r.flag_list)] as const),
  );
  const cells = opts.withTableCells === true;
  const [collectors, stages, programNames] = await Promise.all([
    opts.withCollectors === false ? Promise.resolve(new Map<number, ListedCollector[]>()) : collectorsOf(db, ids, { withPrograms: cells }),
    // A sample is blocked where its flags, which this page has read already, include a blocking one.
    early?.stages ??
      (opts.withStages === true
        ? sampleStages(db, new Map(sampleRows.map((r) => [r.sample_id, opts.flags !== undefined ? blockedBy(opts.flags, r.sample_id) : Number(r.blocking) > 0] as const)))
        : undefined),
    early?.programNames ?? (cells ? nameSamplePrograms(db, ids) : Promise.resolve(undefined)),
  ]);
  return {
    rows: sampleRows,
    ...(programNames === undefined ? {} : { programNames }),
    total: Number(count?.n ?? 0),
    collectors,
    findings,
    ...(stages === undefined ? {} : { stages }),
    area: await listedArea(db, query.area, reader, Math.max(sampleRows.length, Number(count?.n ?? 0))),
  };
}

/**
 * The query for a samples page's total: the page's own filters ({@link filteredSamples}),
 * joined to the flag roll-up only when {@link joinsNeeded} says a filter reads it. The page's
 * rows select the roll-up for their Specimens cell, so they are given `rowsBase`, which has it;
 * when a status filter needs it the count reuses that base, and otherwise builds one without.
 */
export async function samplesCountQuery(
  db: Kysely<Database>,
  query: ListingQuery,
  personId: number,
  reader: Reader,
  opts: ListingPageOptions,
  rowsBase?: Awaited<ReturnType<typeof filteredSamples>>,
  /** What the filters looked up beforehand, where the page has done it already, so the total uses the same answers. */
  prepared?: Prepared,
) {
  const base =
    rowsBase !== undefined && joinsNeeded(query, "sample").has("rollup")
      ? rowsBase
      : await filteredSamples(db, query, personId, reader, opts.exact, false, opts.ids, prepared);
  return base.select(({ fn }) => fn.countAll().as("n"));
}

/**
 * One kind of flag on a sample (beeline-ik0d): the rule, whether it blocks
 * printing, and, on the sample page, what its findings say (the listing leaves
 * `details` empty).
 */
/** Whether a flag among these blocks the sample from printing. */
const blockedBy = (flags: ReadonlyMap<number, readonly ListedFlag[]>, id: number): boolean =>
  (flags.get(id) ?? []).some((f) => f.severity === "blocking");

export interface ListedFlag {
  rule: QcRuleName;
  severity: "blocking" | "warning";
  details: string[];
}

/**
 * Which of the given samples a listing scoped to `scope` finds: the listing's own
 * meaning of "this program's records" (an atlas by where the sample fell, Master
 * Melittology as the samples no atlas covers, the refuges by where the point
 * lies), asked of it rather than worked out a second time. Staff's reader by
 * default, since this is a fact about the store and shows nobody a location.
 */
export async function sampleIdsInScope(db: Kysely<Database>, scope: string, ids: readonly number[], reader: Reader = STAFF_READER): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const found = await (await filteredSamples(db, { ...EMPTY_QUERY, scope }, 0, reader, {}, false, ids)).select("s.entity_id as sample_id").execute();
  return new Set(found.map((r) => Number(r.sample_id)));
}

/** Which of the determination's joins a {@link filteredSpecimens} caller reads: the name (`d`, `an`), the determiner (`det`), the ORCID iD. */
export interface SpecimenJoins {
  name: boolean;
  determiner: boolean;
  orcid: boolean;
}
const ALL_SPECIMEN_JOINS: SpecimenJoins = { name: true, determiner: true, orcid: true };
const NO_SPECIMEN_JOINS: SpecimenJoins = { name: false, determiner: false, orcid: false };

/**
 * The joins of a specimen selection, from the plainest to the fullest: the specimen and its sample, then the name
 * of record (`d`, `an`), who gave it (`det`) and their ORCID iD. A function of its own so that the type of the
 * fullest builder can be named by the conditions below.
 *
 * `sample_location` is not joined here either: only the page's rows read it (listSpecimens).
 *
 * THE JOINS BELOW ARE WRITTEN TWICE: here, for what a filter or the order reads, and in listSpecimens, for the
 * page's rows. A change to a join's condition must be made in both.
 */
function specimenSelection(db: Kysely<Database>, reader: Reader, rollup: boolean) {
  const core = db
    .selectFrom("specimen as sp")
    .innerJoin("sample as s", "s.entity_id", "sp.sample_id")
    .leftJoin("host_name_taxon_cache as hnt", (join) =>
      join.onRef("hnt.host_name", "=", "s.host_name_as_observed").on("s.host_inat_taxon_id", "is", null),
    )
    .leftJoin("sample_atlas as sa", "sa.sample_id", "s.entity_id")
    .leftJoin("program as a", "a.entity_id", "sa.atlas_id")
    .leftJoin("program_abbreviation as pab", "pab.program_id", "a.entity_id")
    // Only `withheld` reads this, and for staff it reads nothing.
    .$if(!reader.staff, (qb) => qb.leftJoin(ownSamples(db, reader), (join) => join.onRef("own.sample_id", "=", "s.entity_id")))
    // The flag roll-up: the listing selects it, and a count needs it only for a status filter.
    .$if(rollup, (qb) =>
      qb.leftJoin(
        (eb) =>
          eb
            .selectFrom("sample_qc_finding as f")
            .innerJoin("qc_rule as r", "r.name", "f.rule_name")
            .where("f.sample_id", "is not", null)
            .groupBy("f.sample_id")
            .select(["f.sample_id as sample_id", ...QC_COUNT_SELECTIONS])
            .as("qc"),
        (join) => join.onRef("qc.sample_id", "=", "s.entity_id"),
      ),
    );
  const withName = core
    .leftJoin("determination_of_record as d", "d.specimen_id", "sp.entity_id")
    .leftJoin("animal as an", "an.entity_id", "d.animal_id");
  const withDeterminer = withName.leftJoin("person as det", "det.entity_id", "d.determiner_id");
  const withOrcid = withDeterminer.leftJoin("person_orcid_of_record as det_orcid", "det_orcid.person_id", "d.determiner_id");
  return { core, withName, withDeterminer, withOrcid };
}
type SpecimenBase = ReturnType<typeof specimenSelection>["withOrcid"];
type SpecimenCond = Cond<SpecimenBase>;

/** What each filter means on /specimens. The type names every filter, so one cannot be forgotten. */
const SPECIMEN_WHERE: WhereTable<SpecimenCond> = {
  from: (v) => [(eb) => eb("s.date_end", ">=", asDate(v as string))],
  to: (v) => [(eb) => eb("s.date_start", "<=", asDate(v as string))],
  place: (v, c) => [placeCondition(v, c)],
  placeKind: () => [],
  area: (v, c) => [insideArea(v, c.reader)],
  sample: (v) => [(eb) => eb("s.entity_id", "=", Number(v))],
  collector: (v) => [collectedBy(v)],
  member: (v) => [collectedByMember(v)],
  q: (v) => {
    const observation = observationFromSearch(v);
    return [
      ({ or }) =>
        or([
          // Every specimen of the sample the observation belongs to.
          ...(observation === null ? [] : [citesObservation(observation.id)]),
          ...(observation?.fromUrl
            ? []
            : [
                likeContains(sql`lower(sp.field_number)`, v),
                likeContains(sql`lower(s.sample_number)`, v),
                // The same match the collector filter makes, so one name behaves the
                // same way in both boxes.
                collectedBy(v),
              ]),
        ]),
    ];
  },
  // On a specimen listing the taxon filter is about *this* specimen's determination, not its sample's: two
  // specimens from one sample are routinely different bees.
  taxon: (_v, c) => [specimenNamedIn((c.prepared.taxonRank ?? c.prepared.taxon) as readonly number[])],
  taxonRank: () => [],
  det: (v) => {
    const out: SpecimenCond[] = [];
    if (v === "undetermined") out.push((eb) => eb("d.specimen_id", "is", null));
    if (v === "determined") out.push((eb) => eb("d.specimen_id", "is not", null));
    const band = inRankBand(v, "an.rank");
    if (band !== null) out.push(band);
    return out;
  },
  year: (v) => [(eb) => eb(sql<number>`extract(year from s.date_start)`, "=", v as number)],
  host: (v) => [hostMatches(v)],
  hostRank: (v) => hostRankConditions(v as HostRankFilter),
  protectedPlant: () => [COLLECTED_FROM_PROTECTED_PLANT],
  genus: (v) => [sql<boolean>`sp.entity_id IN ${genusAgreementIs(v as GenusAgreementFilter)}`],
  kind: (v) => [(eb) => eb("s.kind", "=", v as SampleKind)],
  // A specimen's own label: in a run not yet printed, or numbered by a run since canceled, it is waiting;
  // printed or imported, it is on paper.
  labels: (v) => [
    v === "waiting"
      ? sql<boolean>`NOT EXISTS (SELECT 1 FROM specimen_on_paper op WHERE op.specimen_id = sp.entity_id)`
      : sql<boolean>`EXISTS (SELECT 1 FROM specimen_on_paper op WHERE op.specimen_id = sp.entity_id)`,
  ],
  ecdysis: (v) => [ecdysisPredicate(v as Exclude<EcdysisFilter, "any">, "sp", "s", "a.code")],
  qc: (v) => [qcPredicate(v)!],
  // By the sample's flags, as the severity filter above narrows specimens: a link to /specimens?flag= must not
  // name a filter it does not apply.
  flag: (v) => [flaggedWith(v as QcRuleName)],
};

/** A specimen whose name of record is one of these animals. */
const specimenNamedIn =
  (animals: readonly number[]): SpecimenCond =>
  (eb) =>
    eb("d.animal_id", "in", animals.length === 0 ? [-1] : [...animals]);

/** The order /specimens applies its filters in; see {@link SAMPLE_STEPS}. */
const SPECIMEN_STEPS: readonly Step[] = [
  "from", "to", "place", "placeKind", "area", "sample", "collector", "member", "q", "taxon", "taxonRank", "det", "genus", "year", "host", "hostRank", "protectedPlant", "kind", "exact", "labels", "ecdysis", "qc", "flag",
];
checkSteps("specimens", SPECIMEN_STEPS);

/**
 * The specimens a query selects, as this reader may see them; see {@link filteredSamples}.
 * `joins` says which of the name's joins the caller selects; a filter that reads the name of record adds it
 * itself (`joinsNeeded`), so a caller cannot leave out one a filter needs.
 */
export async function filteredSpecimens(
  db: Kysely<Database>,
  query: ListingQuery,
  personId: number,
  reader: Reader,
  year?: number,
  exact: ExactLookup = {},
  rollup = true,
  ids?: readonly number[],
  joins: SpecimenJoins = ALL_SPECIMEN_JOINS,
  /** What the filters looked up beforehand, where the caller has done it already (listSpecimens calls this twice). */
  prepared?: Prepared,
) {
  const ready = await prepareFilters(db, query, prepared ?? {}, reader);
  const place = placeColumns(reader);
  // The name of record (`d`, `an`), who gave it (`det`) and their ORCID iD: the page's rows select them, and the
  // choice of the page needs only what a filter or the order reads, so a caller says which it selects and does
  // not pay for the window that finds each specimen's name of record when it selects none.
  const needs = joinsNeeded(query, "specimen");
  const { core, withName, withDeterminer, withOrcid } = specimenSelection(db, reader, rollup || needs.has("rollup"));
  const chosen = joins.orcid ? withOrcid : joins.determiner ? withDeterminer : joins.name || needs.has("determination") ? withName : core;
  let base = chosen as unknown as typeof withOrcid;

  if (query.scope === MINE) {
    base = base.where(({ exists, selectFrom }) =>
      exists(
        selectFrom("sample_collector as mine")
          .select("mine.sample_id")
          .whereRef("mine.sample_id", "=", "s.entity_id")
          .where("mine.person_id", "=", personId),
      ),
    );
  } else if (query.scope === OUTSIDE || query.scope === CATCH_ALL) {
    // Outside = no atlas, whether geography said so (no sample_atlas row —
    // the LEFT JOIN gives a NULL) or a human did (a row with a NULL atlas).
    base = base.where("sa.atlas_id", "is", null);
  } else if (query.scope === REFUGES) {
    base = base.where(inRefuge(reader));
  } else if (query.scope !== ALL) {
    base = base.where("a.code", "=", query.scope);
  }
  const context: WhereContext = { reader, place, prepared: ready };
  for (const step of SPECIMEN_STEPS) {
    if (step === "exact") {
      if (exact.sample_number !== undefined) base = base.where(sql<boolean>`lower(s.sample_number) = ${exact.sample_number.toLowerCase()}`);
      if (exact.inat_observation_id !== undefined) base = base.where("s.inat_observation_id", "=", exact.inat_observation_id);
      if (exact.field_number !== undefined) base = base.where(sql<boolean>`lower(sp.field_number) = ${exact.field_number.toLowerCase()}`);
      if (exact.catalog_number !== undefined) {
        base = base.where(sql<boolean>`EXISTS (SELECT 1 FROM specimen_catalog_number xc WHERE xc.specimen_id = sp.entity_id AND lower(xc.catalog_number) = ${exact.catalog_number.toLowerCase()})`);
      }
      continue;
    }
    for (const cond of conditionsOf(step, SPECIMEN_WHERE, query, context)) {
      base = typeof cond === "function" ? base.where(cond) : base.where(cond);
    }
  }
  if (year !== undefined) base = base.where(sql<number>`extract(year from s.date_start)`, "=", year);
  if (ids !== undefined) base = base.where("sp.entity_id", "in", ids.length === 0 ? [-1] : [...ids]);

  return base;
}

/**
 * The specimens a page and its total are both read from. The rows select nothing from the
 * flag roll-up, so it is joined only when a status filter reads it ({@link joinsNeeded}).
 */
export async function specimenListingBase(
  db: Kysely<Database>,
  query: ListingQuery,
  personId: number,
  reader: Reader,
  opts: ListingPageOptions,
  taxa?: readonly number[] | null,
  /** The animals a picked taxon stands for (`taxonIdsUnder`), looked up already. */
  picked?: readonly number[] | null,
  /** What the page looked up already (`prepareFilters`), beyond the taxa: whether a place pick stands. */
  known?: Prepared,
) {
  // The total reads no column of the name of record, only the filters that do (which join it themselves).
  return filteredSpecimens(db, query, personId, reader, opts.year, opts.exact, false, opts.ids, NO_SPECIMEN_JOINS, taxa == null && picked == null && known === undefined ? undefined : { ...(known ?? {}), taxon: taxa, taxonRank: picked });
}

export async function listSpecimens(
  db: Kysely<Database>,
  query: ListingQuery,
  personId: number,
  reader: Reader,
  opts: ListingPageOptions = {},
): Promise<Page<SpecimenRow>> {
  const hidden = withheld(reader);
  const place = placeColumns(reader);
  const prepared = await prepareFilters(db, query, {}, reader);
  const base = await specimenListingBase(db, query, personId, reader, opts, prepared.taxon as readonly number[] | null, prepared.taxonRank as readonly number[] | null, prepared);

  const limit = opts.limit ?? PAGE_SIZE;
  const offset = opts.offset ?? (query.page - 1) * PAGE_SIZE;
  // The page is chosen first, from the specimens' own keys and whatever the filters and the order read, and only
  // then are the rest of each row's columns looked up, for those rows alone: the five subqueries and the name
  // of record were computed for every specimen in the store before the sort took its fifty (beeline-amdt.5).
  // A new column goes in the outer query below, unless a filter or a sort reads it, which puts it here.
  const pageKeys = (
    await filteredSpecimens(
      db,
      query,
      personId,
      reader,
      opts.year,
      opts.exact,
      false,
      opts.ids,
      { name: orderJoins(query, "specimen").has("determination"), determiner: orderJoins(query, "specimen").has("determiner"), orcid: false },
      prepared,
    )
  )
    .select("sp.entity_id as specimen_id")
    .orderBy(listingOrder(query, "specimen", place))
    .orderBy("sp.sample_id")
    .orderBy("sp.specimen_number")
    .limit(limit)
    .offset(offset);
  // The page's keys first, then its rows by those keys. Where a filter reads the name of record, that view is worked out
  // for every specimen to choose the page, so the total is counted in the same statement (a window over the
  // filtered rows) rather than by a second one that works it out again; and the rows' own name of record is read for
  // the page's specimens alone, given as literal keys the view's window can be filtered by (beeline-jwjf).
  const countWithKeys = opts.withTotal !== false && joinsNeeded(query, "specimen").has("determination");
  const keyed = await (countWithKeys ? pageKeys.select(sql<number>`count(*) OVER ()`.as("total")) : pageKeys).execute();
  const pageIds = keyed.map((k) => Number(k.specimen_id));
  const [rows, count] = await Promise.all([
    pageIds.length === 0
      ? Promise.resolve([])
      : db
      .selectFrom("specimen as sp")
      .where("sp.entity_id", "in", pageIds)
      .innerJoin("sample as s", "s.entity_id", "sp.sample_id")
      // These joins repeat filteredSpecimens's: a change to a join's condition must be made in both.
      .leftJoin("host_name_taxon_cache as hnt", (join) =>
        join.onRef("hnt.host_name", "=", "s.host_name_as_observed").on("s.host_inat_taxon_id", "is", null),
      )
      .leftJoin("sample_atlas as sa", "sa.sample_id", "s.entity_id")
      .leftJoin("program as a", "a.entity_id", "sa.atlas_id")
      .leftJoin("program_abbreviation as pab", "pab.program_id", "a.entity_id")
      .$if(!reader.staff, (qb) =>
        qb
          .leftJoin(ownSamples(db, reader), (join) => join.onRef("own.sample_id", "=", "s.entity_id")),
      )
      .leftJoin("sample_location as loc", "loc.sample_id", "s.entity_id")
      .leftJoin("sample_method as smt", "smt.sample_id", "s.entity_id")
      .leftJoin("method as mth", "mth.code", "smt.method_code")
      .leftJoin(db.selectFrom("determination_of_record").selectAll().where("specimen_id", "in", pageIds).as("d"), (join) => join.onRef("d.specimen_id", "=", "sp.entity_id"))
      .leftJoin("animal as an", "an.entity_id", "d.animal_id")
      .leftJoin("person as det", "det.entity_id", "d.determiner_id")
      .leftJoin("person_orcid_of_record as det_orcid", "det_orcid.person_id", "d.determiner_id")
      .select([
        "sp.entity_id as specimen_id",
        "sp.specimen_number",
        "sp.field_number",
        sql<boolean>`sp.field_number IS NULL AND EXISTS (SELECT 1 FROM printed_label pl WHERE pl.specimen_id = sp.entity_id)`.as(
          "awaiting_number",
        ),
        sql<boolean>`EXISTS (SELECT 1 FROM pending_reprint pr WHERE pr.specimen_id = sp.entity_id)`.as("reprint_requested"),
        sql<ReprintBlocker | null>`${query.act === "reprint" ? sql.raw(REPRINT_BLOCKER) : sql`CAST(NULL AS TEXT)`}`.as(
          "reprint_blocker",
        ),
        "s.entity_id as sample_id",
        "s.sample_number",
        "s.date_start",
        "s.date_end",
        place.locality.as("locality"),
        place.county.as("county"),
        "s.state_province",
        "s.country",
        "s.protocol",
        sql<boolean>`coalesce(mth.is_trap, false)`.as("near_trap"),
        "s.kind as sample_kind",
        sql<string | null>`(SELECT c.catalog_number FROM specimen_catalog_number c WHERE c.specimen_id = sp.entity_id)`.as(
          "catalog_number",
        ),
        sql<string | null>`(SELECT sd.disposition FROM specimen_disposition sd WHERE sd.specimen_id = sp.entity_id)`.as("disposition"),
        sql<string | null>`(SELECT sd.remarks FROM specimen_disposition sd WHERE sd.specimen_id = sp.entity_id)`.as(
          "occurrence_remarks",
        ),
        sql<string | null>`coalesce(pab.abbreviation, a.code)`.as("atlas_abbreviation"),
        "s.host_name_as_observed as host_name",
        "s.host_rank",
        "s.host_inat_taxon_id",
        "hnt.inat_taxon_id as host_name_taxon_id",
        "an.entity_id as animal_id",
        "an.rank as taxon_rank",
        "an.scientific_name",
        "an.authorship",
        "d.qualifier",
        "d.verbatim_identification",
        "d.sex",
        "d.caste",
        "d.entity_id as determination_id",
        "d.counts_as_expert",
        "d.determined_on",
        "d.determined_on_precision",
        located(hidden, sql<number | null>`loc.latitude`).as("latitude"),
        located(hidden, sql<number | null>`loc.longitude`).as("longitude"),
        located(hidden, sql<number | null>`loc.coordinate_uncertainty_m`).as("coordinate_uncertainty_m"),
        located(hidden, sql<number | null>`loc.elevation_m`).as("elevation_m"),
        located(hidden, sql<string | null>`loc.source`).as("location_source"),
        "s.geoprivacy",
        "s.taxon_geoprivacy",
        hidden.as("location_withheld"),
        sql<string | null>`coalesce(det.display_name, d.determiner_name)`.as("determiner"),
        "det_orcid.orcid as determiner_orcid",
      ])
      // The chosen rows in the order they were chosen in: the same total order, over fifty rows.
      .orderBy(listingOrder(query, "specimen", place))
      .orderBy("sp.sample_id")
      .orderBy("sp.specimen_number")
      .execute(),
    // A streamed download pages through everything and never shows a total. A page past the end has no window to read it from.
    opts.withTotal === false
      ? Promise.resolve(undefined)
      : countWithKeys && keyed.length > 0
        ? Promise.resolve({ n: (keyed[0] as unknown as { total: number }).total })
        : base.select(({ fn }) => fn.countAll().as("n")).executeTakeFirst(),
  ]);
  const specimenRows = rows as unknown as SpecimenRow[];
  await nameHosts(db, specimenRows, opts.hostNames ?? "all");
  const determinations = opts.withDeterminations === true ? await nameDeterminations(db, specimenRows.map((r) => r.specimen_id)) : undefined;
  const staffBlocks = opts.withStaffBlocks === true ? await nameStaffBlocks(db, specimenRows.map((r) => r.specimen_id)) : undefined;
  const cells = opts.withTableCells === true;
  const labelLines = cells ? await nameLabelLines(db, specimenRows) : undefined;
  const programNames = cells ? await nameSamplePrograms(db, specimenRows.map((r) => r.sample_id)) : undefined;
  return {
    rows: specimenRows,
    ...(determinations === undefined ? {} : { determinations }),
    ...(staffBlocks === undefined ? {} : { staffBlocks }),
    ...(labelLines === undefined ? {} : { labelLines }),
    ...(programNames === undefined ? {} : { programNames }),
    total: Number(count?.n ?? 0),
    collectors: await collectorsOf(db, specimenRows.map((r) => r.sample_id), { withPrograms: cells }),
    area: await listedArea(db, query.area, reader, Math.max(specimenRows.length, Number(count?.n ?? 0))),
    ...(query.sample === ""
      ? {}
      : { sample: (await db.selectFrom("sample").select("sample_number").where("entity_id", "=", Number(query.sample)).executeTakeFirst()) ?? null }),
  };
}

/**
 * What a count may be grouped by: the same three for samples and specimens.
 * `season` is the calendar year of the sample's first day (CONTEXT.md,
 * Season; `sample_season`, schema/102), `atlas` the code of the atlas the
 * sample was collected in (none for a sample outside every atlas), and `kind`
 * net or trap. Each is a column of the sample that every row has or lacks
 * outright, so grouping by it reveals nothing a reader's withheld location
 * would.
 */
export const COUNT_GROUPS = ["season", "atlas", "kind"] as const;
export type CountGroup = (typeof COUNT_GROUPS)[number];

/** How many a query selects, and optionally how they divide, without fetching any rows. */
export interface Counted {
  total: number;
  groups: Array<{ key: string | number | null; total: number }>;
}

const groupExpression = (group: CountGroup): RawBuilder<string | number | null> =>
  group === "season"
    ? sql<number>`CAST(extract(year FROM s.date_start) AS INTEGER)`
    : group === "atlas"
      ? sql<string | null>`a.code`
      : sql<string>`s.kind`;

/** A join the inner query of a listing must add because a filter or the sort reads it. */
export type Join = "rollup" | "determination" | "determiner";

/**
 * The joins a filter needs, where it needs any. Each is paid for every sample or specimen in the store, so a
 * filter asks for one only while it is in force. The status filter reads the flag roll-up: a count joins it only
 * then, which was most of the 130 ms a count took on a 60,000-sample store against 1 ms for a bare count, and the
 * roll-up is one of two joins the page's rows need and a count does not. On a specimen a taxon, and any state of
 * being named, read the name of record, the window that finds each specimen's name of record being most of a
 * Specimens page's cost; on a sample they read the sample's own specimens in a subquery and join nothing.
 */
const FILTER_NEEDS: { [K in FilterKey]?: (v: ListingQuery[K], grain: Grain) => readonly Join[] } = {
  qc: (v) => (v !== "any" && v !== "locality" ? ["rollup"] : []),
  taxon: (v, grain) => (grain === "specimen" && v !== "" ? ["determination"] : []),
  det: (v, grain) => (grain === "specimen" && v !== "any" ? ["determination"] : []),
};

/** The joins the filters in force ask for, on one listing; a caller adds its own to these. */
export function joinsNeeded(query: ListingQuery, grain: Grain): ReadonlySet<Join> {
  const out = new Set<Join>();
  for (const key of Object.keys(FILTER_FIELDS) as FilterKey[]) {
    const needs = FILTER_NEEDS[key] as ((v: unknown, grain: Grain) => readonly Join[]) | undefined;
    for (const join of needs?.(query[key], grain) ?? []) out.add(join);
  }
  return out;
}

/** What the filters looked up before the statement is built, by filter. */
export type Prepared = { [K in FilterKey]?: unknown };

/**
 * The lookups a filter needs done first, since they are asynchronous and the conditions are not: a taxon's
 * animals, found in one small query rather than a correlated recursive subquery in every row's condition.
 */
const FILTER_PREPARE: { [K in FilterKey]?: (v: ListingQuery[K], db: Kysely<Database>, query: ListingQuery, reader?: Reader) => Promise<unknown> } = {
  // The typed prefix, unless a pick stands in for it (a pick whose rank and name name no node does not, and the prefix applies).
  taxon: async (v, db, query) => (v === "" || (query.taxonRank !== "" && (await nodeIdOf(db, query.taxonRank, v)) !== null) ? null : await taxonIds(db, v)),
  taxonRank: async (v, db, query) => (v === "" ? null : await taxonIdsUnder(db, v, query.taxon)),
  // The pick stands only if it finds a sample this reader may see; otherwise the text is the words as typed, never
  // everything and never an error. A reader is needed to judge: without one the pick is not resolved.
  placeKind: async (v, db, query, reader) => {
    // "" is a decision (no pick stands, the words apply) that callers pass along so the probe runs once; null is "not decided".
    if (v === "") return "";
    if ((query as { [PLACE_DECIDED]?: true })[PLACE_DECIDED] === true) return v;
    if (reader === undefined) return null;
    const exact = placeExact(v as PlaceKind, query.place, placeColumns(reader));
    if (exact === null) return "";
    const own = reader.staff ? sql`` : sql`LEFT JOIN ${ownSamplesSql(reader)} own ON own.sample_id = s.entity_id`;
    placeProbes.count += 1;
    const { rows } = await sql`SELECT 1 FROM sample s ${own} WHERE ${exact} LIMIT 1`.execute(db);
    return rows.length > 0 ? v : "";
  },
};

/**
 * Runs the lookups the filters in force need. `known` holds results the caller already has, which are not asked
 * again; a key that is missing or null is looked up (the lookup of an empty filter is null too).
 */
export async function prepareFilters(db: Kysely<Database>, query: ListingQuery, known: Prepared = {}, reader?: Reader): Promise<Prepared> {
  const out: Prepared = { ...known };
  for (const key of Object.keys(FILTER_PREPARE) as FilterKey[]) {
    if (out[key] != null) continue;
    const prepare = FILTER_PREPARE[key] as (v: unknown, db: Kysely<Database>, query: ListingQuery, reader?: Reader) => Promise<unknown>;
    out[key] = await prepare(query[key], db, query, reader);
  }
  return out;
}

/** What a filter's condition may read besides its own value. */
interface WhereContext {
  reader: Reader;
  place: PlaceColumns;
  prepared: Prepared;
}

/** A condition on one listing's builder: an expression, or a callback over the builder's own tables. */
type Cond<B> =
  B extends SelectQueryBuilder<infer DB, infer TB, infer _O>
    ? Expression<SqlBool> | ((eb: ExpressionBuilder<DB, TB>) => Expression<SqlBool>)
    : never;

/**
 * What each filter does to one listing's query: the conditions it adds, which are only asked for while the filter
 * is in force. A listing's table has to name every filter. A filter may add more than one condition, each its own
 * `where`, and `part` says which of a filter's two places in the order a call is for (see {@link Step}).
 */
type WhereTable<C> = {
  [K in FilterKey]: (value: ListingQuery[K], context: WhereContext, part?: DetPart) => readonly C[];
};

/**
 * One place in the order a listing applies its conditions: a filter, the API's exact lookups ("exact"), or one
 * part of a filter that is applied in two places.
 */
type Step = FilterKey | "exact" | readonly ["det", DetPart];
/** The two places the determination filter is applied on samples. */
type DetPart = "band" | "state";

/** A listing must apply every filter at least once, which a table cannot say. */
function checkSteps(name: string, steps: readonly Step[]) {
  const names = steps.map((step) => (typeof step === "string" ? step : `${step[0]}.${step[1]}`));
  const twice = names.filter((n, i) => names.indexOf(n) !== i);
  if (twice.length > 0) throw new Error(`The ${name} listing applies ${twice.join(", ")} twice.`);
  // A filter is applied whole (its bare name) or in parts, never both.
  const split = new Set(steps.filter((s) => typeof s !== "string").map((s) => (s as readonly [string, string])[0]));
  const both = [...split].filter((k) => names.includes(k));
  if (both.length > 0) throw new Error(`The ${name} listing applies ${both.join(", ")} whole and in parts.`);
  const seen = new Set(steps.map((step) => (typeof step === "string" ? step : step[0])));
  const missing = (Object.keys(FILTER_FIELDS) as FilterKey[]).filter((key) => !seen.has(key));
  if (missing.length > 0) throw new Error(`The ${name} listing never applies ${missing.join(", ")}.`);
}

/** The conditions a filter adds at this step; none while it is off. */
function conditionsOf<C>(step: Exclude<Step, "exact">, table: WhereTable<C>, query: ListingQuery, context: WhereContext): readonly C[] {
  const [key, part] = typeof step === "string" ? [step, undefined] : step;
  const value = query[key];
  if (value === EMPTY_QUERY[key]) return [];
  return (table[key] as (v: unknown, c: WhereContext, part?: DetPart) => readonly C[])(value, context, part);
}

// The two selections are different query builders over the same sample
// columns, which the grouping reads as `s` and `a`; the builder's own type
// cannot say that, so it is left open here and the callers are the check.
// A grouped count is one query: the selection's group key as a materialized
// common table expression, grouped outside it, and the total is the sum of the
// groups. Grouping the selection's own joins by an expression made DuckDB
// (2.0.0) fail to bind a column, and so did grouping a plain subquery once the
// selection held an IN (subquery), as the Ecdysis filter does: the planner
// pulled the grouping into the selection and lost `date_start`
// (beeline-zzeg). Materializing keeps the two apart.
async function countSelection(
  db: Kysely<Database>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  base: SelectQueryBuilder<any, any, any>,
  group: CountGroup | undefined,
): Promise<Counted> {
  if (group === undefined) {
    const total = await base.select(({ fn }) => fn.countAll().as("n")).executeTakeFirst();
    return { total: Number(total?.n ?? 0), groups: [] };
  }
  const rows = await db
    .with((cte) => cte("g").materialized(), () => base.select(groupExpression(group).as("group_key")))
    .selectFrom("g")
    .select(["g.group_key as key", sql<number>`count(*)`.as("n")])
    .groupBy("g.group_key")
    .orderBy("g.group_key")
    .execute();
  const groups = rows.map((r) => ({ key: r.key as string | number | null, total: Number(r.n) }));
  return { total: groups.reduce((n, g) => n + g.total, 0), groups };
}

/** How many samples a query selects, from the same filters as {@link listSamples}. */
export async function countSamples(
  db: Kysely<Database>,
  query: ListingQuery,
  personId: number,
  reader: Reader,
  group?: CountGroup,
  exact?: ExactLookup,
): Promise<Counted> {
  return countSelection(db, await filteredSamples(db, query, personId, reader, exact, false), group);
}

/** How many specimens a query selects, from the same filters as {@link listSpecimens}. */
export async function countSpecimens(
  db: Kysely<Database>,
  query: ListingQuery,
  personId: number,
  reader: Reader,
  group?: CountGroup,
  exact?: ExactLookup,
): Promise<Counted> {
  return countSelection(db, await filteredSpecimens(db, query, personId, reader, undefined, exact, false), group);
}

/**
 * Everyone who collected these samples, in recordedBy order. A second
 * collector is not a spectator (beeline-77j), so every listing names the
 * whole list, not sample.collector_id.
 */
export async function collectorsOf(
  db: Kysely<Database>,
  sampleIds: number[],
  opts: { withPrograms?: boolean } = {},
): Promise<Map<number, ListedCollector[]>> {
  const names = new Map<number, ListedCollector[]>();
  if (sampleIds.length === 0) return names;
  // `withPrograms` (the Specimens table, beeline-wpqm.5) also reads each collector's id and the abbreviation of the
  // program they belong to (person_membership; none where nobody has said). Without it the statement is as it was.
  const rows = await db
    .selectFrom("sample_collector as c")
    .innerJoin("person as p", "p.entity_id", "c.person_id")
    .leftJoin("person_orcid_of_record as o", "o.person_id", "c.person_id")
    .$if(opts.withPrograms === true, (qb) =>
      qb
        .leftJoin("person_membership as pm", "pm.person_id", "c.person_id")
        .leftJoin("program as pg", "pg.entity_id", "pm.program_id")
        .leftJoin("program_abbreviation as pab", "pab.program_id", "pm.program_id")
        .select(["c.person_id", sql<string | null>`coalesce(pab.abbreviation, pg.code)`.as("program_abbreviation")]),
    )
    .where("c.sample_id", "in", [...new Set(sampleIds)])
    .select(["c.sample_id", "p.display_name", "p.given_name", "p.family_name", "p.label_name", "c.position", "o.orcid"])
    .orderBy("c.position")
    .execute();
  for (const row of rows) {
    const list = names.get(row.sample_id) ?? [];
    list.push({
      display: row.display_name,
      label: labelName(row),
      orcid: row.orcid,
      ...(opts.withPrograms === true
        ? { person_id: Number((row as { person_id?: number }).person_id), program_abbreviation: (row as { program_abbreviation?: string | null }).program_abbreviation ?? null }
        : {}),
    });
    names.set(row.sample_id, list);
  }
  return names;
}

/**
 * CSV export.
 *
 * Headers are Darwin Core terms wherever one exists, because these files go
 * on to taxonomists, Ecdysis and GBIF, all of which read Darwin Core (Peter,
 * 2026-09-28: adherence to Darwin Core matters more here than matching the
 * legacy system, which has its own export, src/legacy-export.ts). The
 * numbers follow what the museums asked for (Andony, gh-98, 2026-10-21): the
 * field number printed on the pin is Beeline's, so it is `fieldNumber`, and
 * `catalogNumber` is the museum's, filled only where Ecdysis has told us one
 * and never derived from the field number. On the samples download, one
 * collecting event per row, `fieldNumber` is the sample number, which is what
 * Darwin Core means by it; on the specimens download that slot holds the
 * pin's number and the sample number is `sampleNumber`, a column of our own.
 * A column Darwin Core has no term for keeps a plain lowerCamelCase name of
 * our own.
 * Coordinates are in it, with their provenance and geoprivacy beside them,
 * so a row carries what a reader needs to judge it.
 *
 * The format is the plain one: UTF-8 with a byte order mark (without it
 * Excel reads an accented name as mojibake), "\n" after every record, a
 * field quoted only when it must be. The whole selection is written, a page
 * at a time, so there is no cap and no line in the file that is not a record.
 */

/** RFC 4180 quoting, plus the leading-punctuation guard spreadsheets need. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  // A number is data, and a negative one is most of our longitudes.
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  let cell = value instanceof Date ? isoDate(value) : String(value);
  // A text cell starting with =, +, -, @, a tab or a carriage return is a
  // formula to Excel and Sheets (OWASP's CSV-injection list); one that is only
  // a number written as text is data like any other.
  if (/^[=+\-@\t\r]/.test(cell) && !/^[+-]?\d+(\.\d+)?$/.test(cell)) cell = `'${cell}`;
  return /[",\n\r]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

/**
 * A cell as the text a program is to read exactly: RFC 4180 quoting and no
 * formula guard, since the guard writes an apostrophe into the value. For a
 * file that is loaded into another system and not opened in a spreadsheet
 * (the associations file for Ecdysis, src/app/ecdysis-upload.ts).
 */
export const csvExactLine = (row: readonly unknown[]) =>
  `${row
    .map((value) => {
      if (value === null || value === undefined) return "";
      const cell = String(value);
      return /[",\n\r]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
    })
    .join(",")}\n`;

/** One record, with its terminator. */
export const csvLine = (row: readonly unknown[]) => `${row.map(csvCell).join(",")}\n`;

/** UTF-8 byte order mark, first in every file. */
export const CSV_BOM = "﻿";

/** A whole file, for the small exports that are built in one piece. */
export function toCsv(header: readonly string[], rows: ReadonlyArray<readonly unknown[]>): string {
  return CSV_BOM + csvLine(header) + rows.map(csvLine).join("");
}

/** How many rows each round trip to the store fetches while a download streams. */
export const CSV_PAGE_SIZE = 5_000;

/** A listing as a CSV stream: the header, then every row the filters select. */
export function csvStream<Row>(
  header: readonly string[],
  fetch: (limit: number, offset: number) => Promise<Page<Row>>,
  toRow: (row: Row, page: Page<Row>) => readonly unknown[],
  timing?: CsvTiming,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return pagedStream(
    header[0] ?? "csv",
    fetch,
    {
      head: () => [encoder.encode(CSV_BOM + csvLine(header))],
      page: (page) => [encoder.encode(page.rows.map((r) => csvLine(toRow(r, page))).join(""))],
      tail: () => [],
    },
    timing,
  );
}

/**
 * A value as the text of a spreadsheet cell, or null for none. The same text
 * the CSV writes, without its formula guard: a text cell is never evaluated,
 * so a leading `=` is just a character, and the guard would change what the
 * person sees and what the upload compares (docs/architecture/loading-an-edited-download.md).
 */
export function textCell(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? isoDate(value) : String(value);
}

export const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** A listing as an Excel file, one sheet with the header in row 1 and every cell text: the same pages and rows as csvStream. */
export function xlsxStream<Row>(
  sheetName: string,
  header: readonly string[],
  fetch: (limit: number, offset: number) => Promise<Page<Row>>,
  toRow: (row: Row, page: Page<Row>) => readonly unknown[],
  timing?: CsvTiming,
  /** What the workbook offers beyond the rows: choices, extra sheets, shading (xlsxWriter's options). */
  options?: Pick<XlsxWriterOptions, "sheets" | "choices" | "shadedColumns" | "boldHeadings" | "widths" | "wrappedColumns">,
): ReadableStream<Uint8Array> {
  const writer = xlsxWriter({ sheetName, header, ...options });
  return pagedStream(
    header[0] ?? "xlsx",
    fetch,
    {
      head: () => writer.head(),
      page: (page) => writer.rows(page.rows.map((r) => toRow(r, page).map(textCell))),
      tail: () => writer.tail(),
    },
    timing,
  );
}

/** What a paged download writes: before the first page, for each page, and after the last. */
export interface PagedWriter<P> {
  head(): Uint8Array[];
  page(page: P): Uint8Array[];
  tail(): Uint8Array[];
}

/**
 * A whole selection as a stream: whatever the writer puts first, then page
 * after page until the store has none left, then whatever it puts last. The
 * listing queries end in a unique tie-breaker, so paging by offset neither
 * skips nor repeats a row.
 *
 * `timing`, when given, hears once how long the pages spent in the store and
 * how the download ended: the response has gone before any page is fetched,
 * so the request's own duration sees none of this (src/app/request-timing.ts).
 * `name` says which download failed, in the log and in Sentry.
 */
export function pagedStream<P extends { rows: readonly unknown[]; last?: boolean }>(
  name: string,
  fetch: (limit: number, offset: number) => Promise<P>,
  writer: PagedWriter<P>,
  timing?: CsvTiming,
): ReadableStream<Uint8Array> {
  let offset = 0;
  let started = false;
  let storeMs = 0;
  /** When the page being fetched now was asked for; null between fetches. */
  let fetchingSince: number | null = null;
  /** The client cancelled while a page was being fetched: report when it settles. */
  let cancelled = false;
  let reported = false;
  const report = (outcome: "complete" | "failed" | "cancelled") => {
    if (reported || timing === undefined) return;
    reported = true;
    timing(storeMs, offset, outcome);
  };
  /**
   * One step: the header, or one page. True when the stream was given
   * something, was closed, or ended; false when the page wrote nothing yet (a
   * compressor holds a short page's bytes back), in which case a stream that
   * simply returned would never be asked for the next page.
   */
  const step = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<boolean> => {
      if (!started) {
        started = true;
        let any = false;
        for (const chunk of writer.head()) {
          controller.enqueue(chunk);
          any = true;
        }
        return any;
      }
      let page: P;
      let chunks: Uint8Array[];
      const t0 = performance.now();
      fetchingSince = t0;
      let fetched = false;
      try {
        page = await fetch(CSV_PAGE_SIZE, offset);
        storeMs += performance.now() - t0;
        fetchingSince = null;
        fetched = true;
        chunks = writer.page(page);
        if (page.last ?? page.rows.length < CSV_PAGE_SIZE) chunks.push(...writer.tail());
      } catch (err) {
        if (!fetched) storeMs += performance.now() - t0;
        fetchingSince = null;
        // The 200 and the header went out with the first page, so the app's
        // error handler never sees this: the client gets a cut-off transfer
        // and nothing else would record why (Fable's review of #110). A row
        // that will not convert ends the download the same way.
        reportError(err, { download: name, rowsWritten: String(offset) });
        console.error(`Download of ${name} failed after ${offset} rows: ${(err as Error).stack ?? String(err)}`);
        if (cancelled) {
          report("cancelled"); // nobody is reading any more; there is no stream to fail
          return true;
        }
        report("failed");
        controller.error(err);
        return true;
      }
      if (cancelled) {
        report("cancelled");
        return true;
      }
      let any = false;
      for (const chunk of chunks) {
        if (chunk.byteLength > 0) {
          controller.enqueue(chunk);
          any = true;
        }
      }
      offset += page.rows.length;
      if (page.last ?? page.rows.length < CSV_PAGE_SIZE) {
        report("complete");
        controller.close();
        return true;
      }
      return any;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!(await step(controller))) {
        // Nothing was written: fetch the next page rather than wait to be asked.
      }
    },
    // The client went away before the end: what was fetched still cost what
    // it cost. A page still being fetched reports when it settles, so its
    // whole time is counted.
    cancel() {
      if (fetchingSince !== null) cancelled = true;
      else report("cancelled");
    },
  });
}

/** Dates go out as ISO, whatever shape the driver handed back. */
export function isoDate(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
}

/** dwc:eventDate: the day, or the ISO 8601 interval a trap sample spans. */
const eventDate = (start: Date | string, end: Date | string) => {
  const [a, b] = [isoDate(start), isoDate(end)];
  return a === b ? a : `${a}/${b}`;
};

/** dwc:countryCode is ISO 3166-1 alpha-2; the store keeps alpha-3. */
const ALPHA2: Record<string, string> = { USA: "US", CAN: "CA", MEX: "MX", NZL: "NZ" };
const countryCode = (country: string | null) => (country === null ? null : (ALPHA2[country] ?? country));
/** The store's alpha-3 for an alpha-2 code the download writes, the inverse of the table above; undefined for a code the download never writes. */
export const alpha3Of = (alpha2: string): string | undefined => Object.entries(ALPHA2).find(([, two]) => two === alpha2)?.[0];

/**
 * dwc:associatedTaxa: the floral host, in the term's own quoted form
 * ("host":"Quercus alba"), with the relationship the legacy records used; or,
 * where the sample's method is a trap, the plant near the trap ("near":"Ceanothus"),
 * since a trap does not say which flower its bees visited (beeline-vjqy).
 */
const associatedTaxa = (host: string | null, nearTrap: boolean) => associatedTaxaFor(host, plantRelationship(nearTrap));

/** The same term with the relationship given. */
export const associatedTaxaFor = (host: string | null, relationship: "near" | "visits flowers of") =>
  host === null || host === "" ? null : `"${relationship}":"${host.replaceAll('"', "'")}"`;

/**
 * dwc:geodeticDatum: WGS84 for every point there is. iNaturalist stores
 * nothing else, and the imported and staff-entered points came from
 * iNaturalist or a phone. Darwin Core also allows
 * "unknown", which this wrote for imported and staff-entered points until
 * beeline-8dx9.8, but GBIF's parser rejects it and assumes WGS84 in its
 * place, so saying so is no loss and spares every record a warning.
 */
const datum = (latitude: number | null) => (latitude === null ? null : "WGS84");

const qcLabel = (row: { blocking: number; warning: number }) =>
  row.blocking > 0 ? "blocking" : row.warning > 0 ? "warning" : "clean";

const recordedBy = <Row>(page: Page<Row>, sampleId: number) =>
  (page.collectors.get(sampleId) ?? []).map((c) => c.display).join(" | ");

/**
 * dwc:recordedByID: the ORCID iDs of whichever collectors have one, in
 * recordedBy order and separated as recordedBy is (beeline-0544). Darwin
 * Core gives the order of this list no meaning, so a collector with no iD is
 * simply absent from it rather than held open by a blank.
 */
const recordedByID = <Row>(page: Page<Row>, sampleId: number) =>
  (page.collectors.get(sampleId) ?? [])
    .flatMap((c) => (c.orcid === null ? [] : [orcidUrl(c.orcid)]))
    .join(" | ");

/** dwc:identifiedByID: the determiner's ORCID iD, where they have one. */
export const identifiedByID = (orcid: string | null) => (orcid === null ? null : orcidUrl(orcid));

/** The samples download: one collecting event per row. */
export const SAMPLE_CSV_HEADER = [
  "fieldNumber",
  "eventDate",
  "samplingProtocol",
  "recordedBy",
  "recordedByID",
  "countryCode",
  "stateProvince",
  "county",
  "locality",
  "decimalLatitude",
  "decimalLongitude",
  "geodeticDatum",
  "coordinateUncertaintyInMeters",
  "minimumElevationInMeters",
  "maximumElevationInMeters",
  "associatedTaxa",
  // Beeline's own, with no Darwin Core term.
  "kind",
  "specimenCount",
  "hostRank",
  "atlas",
  "locationSource",
  "geoprivacy",
  "taxonGeoprivacy",
  "qcStatus",
  "inatObservationId",
  // Added last, so a reader that finds the columns above by position still does (beeline-rfkj.4).
  "hostInatTaxonId",
  "hostCurrentName",
  "hostFamily",
  "hostCommonName",
] as const;

export const sampleCsvRow = (r: SampleRow, page: Page<SampleRow>): unknown[] => [
  r.sample_number,
  eventDate(r.date_start, r.date_end),
  r.protocol,
  recordedBy(page, r.sample_id),
  recordedByID(page, r.sample_id),
  countryCode(r.country),
  r.state_province,
  r.county,
  r.locality,
  r.latitude,
  r.longitude,
  datum(r.latitude),
  r.coordinate_uncertainty_m,
  r.elevation_m,
  r.elevation_m,
  associatedTaxa(r.host_name, r.near_trap),
  r.kind,
  r.specimen_count,
  r.host_rank,
  r.atlas_abbreviation,
  r.location_source,
  r.geoprivacy,
  r.taxon_geoprivacy,
  qcLabel(r),
  r.inat_observation_id,
  r.host_inat_taxon_id,
  r.host_current_name,
  r.host_family,
  r.host_common_name,
];

/** dwc:dateIdentified, as Darwin Core would have it: a year-only date is the year, not January 1st. */
export const dateIdentified = (on: Date | string | null, precision: "month" | "year" | null) =>
  on === null
    ? null
    : precision === "year"
      ? isoDate(on).slice(0, 4)
      : precision === "month"
        ? isoDate(on).slice(0, 7)
        : isoDate(on);

/**
 * The specimens download: one occurrence per row, a preserved specimen. The
 * Darwin Core columns come first and Beeline's own after them, kept apart
 * because the Darwin Core archive declares only the first.
 */
export const SPECIMEN_DWC_COLUMNS = [
  "occurrenceID",
  "basisOfRecord",
  "catalogNumber",
  "fieldNumber",
  "disposition",
  "occurrenceRemarks",
  "eventDate",
  "samplingProtocol",
  "recordedBy",
  "recordedByID",
  "countryCode",
  "stateProvince",
  "county",
  "locality",
  "decimalLatitude",
  "decimalLongitude",
  "geodeticDatum",
  "coordinateUncertaintyInMeters",
  "minimumElevationInMeters",
  "maximumElevationInMeters",
  "associatedTaxa",
  "scientificName",
  "scientificNameAuthorship",
  "taxonRank",
  "identificationQualifier",
  "verbatimIdentification",
  "sex",
  "identifiedBy",
  "identifiedByID",
  "dateIdentified",
] as const;

/** Beeline's own, with no Darwin Core term. */
export const SPECIMEN_OWN_COLUMNS = [
  "sampleNumber",
  "specimenNumber",
  "atlas",
  "hostRank",
  "locationSource",
  "geoprivacy",
  "taxonGeoprivacy",
  "identifiedByExpert",
  // Added last, so a reader that finds the columns above by position still does (beeline-rfkj.4).
  "hostInatTaxonId",
  "hostCurrentName",
  "hostFamily",
  "hostCommonName",
  // Added last again (beeline-kgyd): what loading an edited copy of this file
  // back into Beeline reads. See ROUND_TRIP_COLUMNS.
  "caste",
  "specimenId",
  "specimenVersion",
  "sampleVersion",
] as const;

/**
 * The columns that exist so that an edited copy of the download can be loaded
 * back (beeline-kgyd), and that say nothing about the bee to anyone else:
 * - `specimenId` is Beeline's own id for the specimen. A field number is not
 *   unique, may be absent, and is the cell a spreadsheet is likeliest to
 *   damage (a dropped leading zero), so the row is found by this.
 * - `specimenVersion` is a short name for what the specimen's own changeable
 *   cells said when the row was written: see `specimenVersion`. If it is not
 *   the specimen's now when the file comes back, the row was edited against
 *   something Beeline no longer says.
 * - `sampleVersion` does the same for the sample's cells that staff may
 *   change: see `sampleVersion`.
 */
export const ROUND_TRIP_COLUMNS = ["specimenId", "specimenVersion", "sampleVersion"] as const;

/**
 * A short name for what the sample's changeable cells said when the row was
 * written: the collecting dates, the method, the locality and the point, as
 * this reader was given them. Two rows with the same version read the same
 * values, so a file whose version is still the sample's was edited against
 * what Beeline says now. Made from the reader's own values, so that where the
 * location is withheld it says nothing about the true one. It starts with a
 * letter because a spreadsheet reads a run of digits, or digits around an
 * `e`, as a number and rewrites it.
 */
export const sampleVersion = (
  r: Pick<SpecimenRow, "sample_id" | "date_start" | "date_end" | "protocol" | "locality" | "latitude" | "longitude" | "coordinate_uncertainty_m">,
): string =>
  `v${createHash("sha256")
    .update(
      JSON.stringify([
        // The sample's own id, so two samples that say the same things do not share a version, and a file whose
        // rows were shifted onto other samples is seen to be about the wrong ones.
        r.sample_id,
        eventDate(r.date_start, r.date_end),
        r.protocol,
        r.locality,
        r.latitude,
        r.longitude,
        r.coordinate_uncertainty_m,
      ]),
    )
    .digest("hex")
    .slice(0, 12)}`;

/**
 * A short name for what the specimen's own changeable cells said when the row
 * was written: its name, qualifier, sex, caste, determiner and date
 * identified as the row writes them, its disposition and remarks, the id of
 * the determination they were read from, and the specimen's own id (so two
 * specimens that say the same things have different versions). It replaces the determination's
 * id alone, which says nothing when a loader updates a determination in
 * place or a person's or a taxon's name is corrected: the id stays and the
 * cells change. The `s` is there for the reason `sampleVersion` starts with
 * `v`.
 */
export const specimenVersion = (
  r: Pick<
    SpecimenRow,
    | "specimen_id"
    | "scientific_name"
    | "qualifier"
    | "sex"
    | "caste"
    | "determiner"
    | "determined_on"
    | "determined_on_precision"
    | "disposition"
    | "occurrence_remarks"
    | "determination_id"
  >,
): string =>
  `s${createHash("sha256")
    .update(
      JSON.stringify([
        // The specimen's own id: two specimens with no determination and no disposition say the same things, and
        // a file whose specimenId cells were shifted onto other rows must not look current.
        r.specimen_id,
        r.scientific_name,
        r.qualifier,
        r.sex,
        r.caste,
        r.determiner,
        dateIdentified(r.determined_on, r.determined_on_precision),
        r.disposition,
        r.occurrence_remarks,
        r.determination_id,
      ]),
    )
    .digest("hex")
    .slice(0, 12)}`;

export const SPECIMEN_CSV_HEADER = [...SPECIMEN_DWC_COLUMNS, ...SPECIMEN_OWN_COLUMNS] as const;

export const specimenCsvRow = (r: SpecimenRow, page: Page<SpecimenRow>): unknown[] => [
  // occurrenceID: blank. Beeline mints none; a specimen gets one from the
  // museum database its record reaches, and reading it back is optional
  // (ADR 0008, amended 2026-10-23; beeline-9ut.8).
  null,
  "PreservedSpecimen",
  r.catalog_number,
  r.field_number,
  r.disposition,
  r.occurrence_remarks,
  eventDate(r.date_start, r.date_end),
  r.protocol,
  recordedBy(page, r.sample_id),
  recordedByID(page, r.sample_id),
  countryCode(r.country),
  r.state_province,
  r.county,
  r.locality,
  r.latitude,
  r.longitude,
  datum(r.latitude),
  r.coordinate_uncertainty_m,
  r.elevation_m,
  r.elevation_m,
  associatedTaxa(r.host_name, r.near_trap),
  r.scientific_name,
  r.authorship,
  r.taxon_rank,
  r.qualifier,
  r.verbatim_identification,
  r.sex,
  r.determiner,
  identifiedByID(r.determiner_orcid),
  dateIdentified(r.determined_on, r.determined_on_precision),
  r.sample_number,
  r.specimen_number,
  r.atlas_abbreviation,
  r.host_rank,
  r.location_source,
  r.geoprivacy,
  r.taxon_geoprivacy,
  r.counts_as_expert === null ? null : String(r.counts_as_expert),
  r.host_inat_taxon_id,
  r.host_current_name,
  r.host_family,
  r.host_common_name,
  r.caste,
  r.specimen_id,
  specimenVersion(r),
  sampleVersion(r),
];

/**
 * The columns the staff specimens file has beyond the CSV's (beeline-rzpu): the volunteer's determination, written as the expert's
 * block is but without a qualifier (a volunteer's name has none to say), and the version that says what the block read.
 * The CSV, the API and the Darwin Core archive never have them: `SPECIMEN_CSV_HEADER` does not list them.
 */
export const STAFF_VOLUNTEER_COLUMNS = [
  "volunteerScientificName",
  "volunteerSex",
  "volunteerCaste",
  "volunteerIdentifiedBy",
  "volunteerDateIdentified",
] as const;
export const STAFF_VOLUNTEER_VERSION = "volunteerVersion";
/** Every heading the staff specimens file knows by name: the CSV's, and its own. */
export const STAFF_FILE_KNOWN: readonly string[] = [...SPECIMEN_CSV_HEADER, ...STAFF_VOLUNTEER_COLUMNS, STAFF_VOLUNTEER_VERSION];

/** `specimenVersion` for the staff file: of the expert block's determination, which is not always the one of record. */
export const staffSpecimenVersion = (r: SpecimenRow, blocks: StaffBlocks | undefined): string =>
  specimenVersion({
    specimen_id: r.specimen_id,
    scientific_name: blocks?.expert?.scientific_name ?? null,
    qualifier: blocks?.expert?.qualifier ?? null,
    sex: blocks?.expert?.sex ?? null,
    caste: blocks?.expert?.caste ?? null,
    determiner: blocks?.expert?.determiner ?? null,
    determined_on: blocks?.expert?.determined_on ?? null,
    determined_on_precision: blocks?.expert?.determined_on_precision ?? null,
    disposition: r.disposition,
    occurrence_remarks: r.occurrence_remarks,
    determination_id: blocks?.expert?.id ?? null,
  });

/**
 * A short name for what the volunteer block said when the row was written, as `specimenVersion` is for the rest of the
 * row: its cells, the id of the determination they were read from, and the specimen's own id. It starts with a letter,
 * as the other versions do, because a spreadsheet rewrites a run of digits.
 */
export const volunteerVersion = (specimenId: number, block: StaffBlock | null): string =>
  `w${createHash("sha256")
    .update(
      JSON.stringify([
        specimenId,
        block?.scientific_name ?? null,
        block?.sex ?? null,
        block?.caste ?? null,
        block?.determiner ?? null,
        dateIdentified(block?.determined_on ?? null, block?.determined_on_precision ?? null),
        block?.id ?? null,
      ]),
    )
    .digest("hex")
    .slice(0, 12)}`;

/**
 * The cells of one specimen in the staff specimens file, by heading: every CSV column as `specimenCsvRow` writes it, except that
 * the Darwin Core block of the determination (scientificName, identificationQualifier, sex, caste, identifiedBy, dateIdentified) is the
 * expert block's and not the record's, and the volunteer block and its version are added. Needs the page read with `withStaffBlocks`.
 * The download writes the columns of the layout from this, and the upload's comparison reads what the file would say now from it.
 */
export function specimensFileCells(r: SpecimenRow, page: Page<SpecimenRow>): Map<string, unknown> {
  const written = specimenCsvRow(r, page);
  const cells = new Map<string, unknown>(SPECIMEN_CSV_HEADER.map((name, i) => [name, written[i]]));
  const blocks = page.staffBlocks?.get(r.specimen_id);
  const expert = blocks?.expert ?? null;
  const volunteer = blocks?.volunteer ?? null;
  cells.set("scientificName", expert?.scientific_name ?? null);
  cells.set("identificationQualifier", expert?.qualifier ?? null);
  cells.set("sex", expert?.sex ?? null);
  cells.set("caste", expert?.caste ?? null);
  cells.set("identifiedBy", expert?.determiner ?? null);
  cells.set("dateIdentified", dateIdentified(expert?.determined_on ?? null, expert?.determined_on_precision ?? null));
  cells.set("specimenVersion", staffSpecimenVersion(r, blocks));
  cells.set("volunteerScientificName", volunteer?.scientific_name ?? null);
  cells.set("volunteerSex", volunteer?.sex ?? null);
  cells.set("volunteerCaste", volunteer?.caste ?? null);
  cells.set("volunteerIdentifiedBy", volunteer?.determiner ?? null);
  cells.set("volunteerDateIdentified", dateIdentified(volunteer?.determined_on ?? null, volunteer?.determined_on_precision ?? null));
  cells.set(STAFF_VOLUNTEER_VERSION, volunteerVersion(r.specimen_id, volunteer));
  return cells;
}

/**
 * The collection years there are samples from, newest first, for the listings'
 * year menu. The calendar year of a sample's first day, as `sample_season`
 * says (schema/102), so a year offered here and one filtered on are one thing.
 */
export async function listingYears(db: Kysely<Database>): Promise<number[]> {
  const result = await sql<{ y: number }>`
    SELECT DISTINCT CAST(extract(year FROM date_start) AS INTEGER) AS y FROM sample ORDER BY y DESC`.execute(db);
  return result.rows.map((r) => r.y);
}
