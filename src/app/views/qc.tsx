import { EMPTY_QUERY, listingHref, MINE } from "../listings.js";
import { sampleHref, suggestedLocalityHref } from "../record.js";
import type { Batches } from "../your-bees.js";
import { BatchList } from "./your-bees.js";
import { determineHref } from "./determine.js";
import type { Geoprivacy, QcSeverity } from "../../model.js";
import type { LocalityBasis } from "../../locality-rule.js";
import type { Messages } from "../messages/index.js";
import {
  Absent,
  AtlasMark,
  Button,
  Callout,
  Chip,
  DataTable,
  EmptyState,
  FindingDetail,
  Meta,
  OrAbsent,
  PageHeader,
  SuggestedLocality,
  TaxonName,
  flagWords,
} from "./components/index.js";

/**
 * The front page: one table of the active seasons' samples that want something —
 * a flag to fix, labels still to print, or a count still at zero — and a
 * link to the rest. Reimagined as a table with Peter and Nora on the sandbox
 * (2026-09-16): the cards said the same things at three times the length,
 * and a volunteer reading down a column can see at once *where* a sample
 * is wrong. So a flag names a column — place, coordinates, host plant,
 * specimens, or the sample itself — and that cell is marked, with the
 * flag's own words on a full-width line under the row.
 *
 * Findings are derived views: fixing the observation makes one vanish on
 * the next nightly read, so the page states the schedule instead of
 * tracking any "fixed" state. It never says "sync" — volunteers do not
 * know the word — and offers "Check iNaturalist now" for the impatient
 * (beeline-yso, src/app/inat-check.ts).
 */

/** Which column a rule is about, so the table can mark the cell. */
export type FlagColumn = "sample" | "place" | "coordinates" | "host" | "specimens";

/**
 * The rules a volunteer sees here, and the column each is about. A rule
 * absent from this map is not a volunteer's problem on this page — a count
 * that fell after labels printed just means labels to discard, a legacy
 * disagreement is staff residue, a recommended field is not worth a row —
 * and beeline-69t is the review of where each of those belongs instead.
 * Two rules block printing and name no single column: a required field
 * marks whichever column the missing field belongs to (columnsOf), and an
 * observation gone missing upstream is about the record as a whole.
 */
export const DASHBOARD_RULES: ReadonlyMap<string, FlagColumn | null> = new Map([
  ["duplicate_sample_number", "sample"],
  ["locality_format", "place"],
  ["place_unabbreviated", "place"],
  ["place_unrecognised", "place"],
  ["obscured_no_true_coordinates", "coordinates"],
  ["coordinate_uncertainty", "coordinates"],
  ["coordinate_out_of_region", "coordinates"],
  ["non_tracheophyte_host", "host"],
  ["missing_required_field", null],
  ["observation_missing_upstream", null],
  // A staff hold names no column: its note says what is wrong (beeline-plu).
  ["staff_hold", null],
]);

export interface Finding {
  rule_name: string;
  details: string | null;
  /** Set only where the detail is a taxon rather than prose (beeline-dys). */
  detail_taxon_name: string | null;
  detail_taxon_rank: string | null;
  severity: QcSeverity;
}

/**
 * One row of the table. A sample, or — when `sample_id` is null — an
 * observation that is not one yet: either numbered and left at zero
 * specimens, a placeholder made before the catch was counted (Peter,
 * 2026-09-16), or in the project with its sample number left blank, which
 * Beeline cannot make a sample at all (beeline-a04). Both are on this page
 * precisely because the volunteer may have forgotten them.
 */
export interface DashboardRow {
  sample_id: number | null;
  inat_observation_id: bigint | null;
  /**
   * iNaturalist no longer has the sample's observation (`observationGone`,
   * beeline-wcc6): no page to fix it on, and no edit form either, since the
   * form corrects only a sample that cites no observation.
   */
  observation_gone: boolean;
  /** Null only for an observation whose sample number was left blank. */
  sample_number: string | null;
  date_start: Date;
  locality: string | null;
  county: string | null;
  state_province: string | null;
  /** Believed-true coordinates only: an obscured pair is not a weaker reading, it is no reading. */
  latitude: number | null;
  longitude: number | null;
  coordinate_uncertainty_m: number | null;
  geoprivacy: Geoprivacy | null;
  taxon_geoprivacy: Geoprivacy | null;
  host_name: string | null;
  host_rank: string | null;
  /** The iNaturalist taxon the host was identified as, where there is one: shown when Beeline has no name for it (gh-250). */
  host_taxon_id: number | null;
  /** Null only where an unnumbered observation's count was left blank too. */
  specimen_count: number | null;
  /** An unnumbered observation's own notes, where the number sometimes is. */
  notes?: string | null;
  /** Labels still to print; 0 when nothing is waiting or nothing can print. */
  pending_count: number;
  /** Labels frozen into a run that has not printed yet, and printed but not yet mailed (schema/155). */
  printing_count: number;
  printed_count: number;
  /** A label of the sample is on paper (printed_sample), which changes what a blocking flag says (beeline-n4tb). */
  printed?: boolean;
  printed_at: Date | null;
  findings: Finding[];
  /** A locality named from the coordinates (beeline-7i6), offered on the row's locality flags; samples only. */
  locality_suggestion?: { locality: string; basis: LocalityBasis } | null;
}

/** Whether a finding is about the locality, so the row's suggested locality belongs on its line. */
function aboutLocality(f: Finding): boolean {
  return (
    f.rule_name === "locality_format" ||
    (f.rule_name === "missing_required_field" && (f.details ?? "").split(", ").includes("locality"))
  );
}

/** sample_id → the other people who collected it, in recordedBy order. */
export type CoCollectors = ReadonlyMap<number, string[]>;

export function isPlaceholder(row: DashboardRow): boolean {
  return row.sample_id === null && row.sample_number !== null;
}

export function isUnnumbered(row: DashboardRow): boolean {
  return row.sample_number === null;
}

/**
 * The days in the active seasons whose run of sample numbers skips one (beeline-virz),
 * with where on iNaturalist that day's observations are.
 */
export interface SkippedDay {
  collected_on: Date;
  numbers: number[];
  /** iNaturalist's list of the volunteer's observations that day, every one — in the project or not. */
  observationsHref: string | null;
}

/**
 * The required-field rule names the fields it found empty (schema/120), and
 * most of them are a column here: the place fields mark the place, and
 * "location" — no believed-true coordinates on an unobscured sample — marks
 * the coordinates. Protocol has no column and marks nothing.
 */
const REQUIRED_FIELD_COLUMN: ReadonlyMap<string, FlagColumn> = new Map([
  ["country", "place"],
  ["state_province", "place"],
  ["locality", "place"],
  ["location", "coordinates"],
]);

function columnsOf(f: Finding): FlagColumn[] {
  if (f.rule_name === "missing_required_field") {
    const columns = new Set<FlagColumn>();
    for (const field of (f.details ?? "").split(", ")) {
      const column = REQUIRED_FIELD_COLUMN.get(field);
      if (column !== undefined) columns.add(column);
    }
    return [...columns];
  }
  const column = DASHBOARD_RULES.get(f.rule_name);
  return column === undefined || column === null ? [] : [column];
}

/** The columns a row's flags mark, with the strongest severity for each. */
export function flaggedColumns(row: DashboardRow): Map<FlagColumn, QcSeverity> {
  const out = new Map<FlagColumn, QcSeverity>();
  for (const f of row.findings) {
    for (const column of columnsOf(f)) {
      if (out.get(column) !== "blocking") out.set(column, f.severity);
    }
  }
  if (isPlaceholder(row)) out.set("specimens", "warning");
  if (isUnnumbered(row) && out.get("sample") !== "blocking") out.set("sample", "warning");
  return out;
}

/** Blocking first, then in the order the rules were reported. */
export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1));
}

function cellClass(marks: Map<FlagColumn, QcSeverity>, column: FlagColumn): string | undefined {
  const severity = marks.get(column);
  return severity === undefined ? undefined : `flagged ${severity}`;
}

function Coordinates({ m, row }: { m: Messages; row: DashboardRow }) {
  if (row.latitude !== null && row.longitude !== null) {
    return (
      <>
        <span class="mono">{m.qc.coordinates(row.latitude.toFixed(4), row.longitude.toFixed(4))}</span>
        {row.coordinate_uncertainty_m !== null && <Meta block>{m.qc.accuracy(row.coordinate_uncertainty_m)}</Meta>}
      </>
    );
  }
  // No believed-true pair. Say why, where the observation says why.
  const hidden = row.geoprivacy !== null || row.taxon_geoprivacy !== null;
  // Obscured is the exception and tells the reader why, so it is spelled
  // out; plain "none" is an em dash with its meaning read aloud.
  return hidden ? <Absent label={m.qc.coordinatesObscured} spelled /> : <Absent label={m.qc.coordinatesNone} />;
}

/**
 * Notes run from one word to a paragraph about a crushed bee; the number,
 * when it is there, is at the start. Cut on a word, whitespace folded.
 */
const NOTES_EXCERPT = 120;
function excerpt(notes: string): string {
  const flat = notes.replace(/\s+/g, " ").trim();
  if (flat.length <= NOTES_EXCERPT) return flat;
  const cut = flat.slice(0, NOTES_EXCERPT);
  const space = cut.lastIndexOf(" ");
  return `${space > NOTES_EXCERPT / 2 ? cut.slice(0, space) : cut}…`;
}

/**
 * The days a run skips a number, as runs of numbers: "3", "3 and 7",
 * "5–7". Below the table and outside it, because it is advisory — it asks
 * about samples that may never have existed — and a row in the table is
 * something wrong with a record.
 */
function Skipped({ m, days }: { m: Messages; days: SkippedDay[] }) {
  return (
    <Callout>
      <Meta block>{m.qc.skipped.note}</Meta>
      <ul>
        {days.map((d) => (
          <li>
            {m.qc.skipped.day(d.collected_on, numberRuns(d.numbers), d.numbers.length)}
            {d.observationsHref !== null && (
              <>
                {" · "}
                <a href={d.observationsHref}>{m.qc.skipped.link}</a>
              </>
            )}
          </li>
        ))}
      </ul>
    </Callout>
  );
}

/**
 * The newest days experts identified the person's bees (beeline-xegx), as
 * /bees shows them. Below everything that wants doing, since it asks nothing
 * of the volunteer. It does not link to /bees yet: nothing does until the
 * front page is redesigned (docs/architecture/your-bees.md).
 */
function Identifications({ m, batches }: { m: Messages; batches: Batches }) {
  const t = m.qc.identifications;
  return (
    <>
      <h2>{t.heading}</h2>
      <Meta block>{t.intro}</Meta>
      {batches.batches.length === 0 ? <EmptyState>{t.empty}</EmptyState> : <BatchList m={m} batches={batches.batches} />}
    </>
  );
}

/** [3, 5, 6, 7] → ["3", "5–7"]; [3, 4] → ["3", "4"]. */
export function numberRuns(numbers: readonly number[]): string[] {
  const sorted = [...numbers].sort((a, b) => a - b);
  const runs: string[] = [];
  let start = sorted[0];
  for (let i = 1; i <= sorted.length; i++) {
    if (i < sorted.length && sorted[i] === sorted[i - 1]! + 1) continue;
    const end = sorted[i - 1]!;
    if (start === undefined) break;
    // Two in a row read better as two numbers than as a range of two.
    if (end - start >= 2) runs.push(`${start}–${end}`);
    else for (let k = start; k <= end; k++) runs.push(String(k));
    start = sorted[i];
  }
  return runs;
}

function Row({ m, row, others }: { m: Messages; row: DashboardRow; others: string[] }) {
  const marks = flaggedColumns(row);
  const placeholder = isPlaceholder(row);
  const unnumbered = isUnnumbered(row);
  const title =
    row.sample_number === null ? m.qc.unnumberedTitle(row.date_start) : m.qc.sampleTitle(row.sample_number, row.date_start);
  const observationHref =
    row.inat_observation_id === null ? null : `https://www.inaturalist.org/observations/${row.inat_observation_id}`;
  const fixHref = row.observation_gone
    ? null
    : (observationHref ?? (row.sample_id === null ? null : `/samples/${row.sample_id}/edit`));
  const fixLabel = observationHref !== null ? m.qc.fixOnInat : m.qc.editSample;
  const findings = sortFindings(row.findings);
  return (
    <>
      <tr>
        <td class={cellClass(marks, "sample")}>
          {/* A sample links to its record; a placeholder has none yet and
              links to the observation it will be made from. */}
          {row.sample_id !== null ? (
            <a href={sampleHref(row.sample_id)}>{title}</a>
          ) : (
            <a href={observationHref ?? "#"}>{title}</a>
          )}
          {others.length > 0 && <Meta block>{m.qc.collectedWith(m.format.list(others))}</Meta>}
        </td>
        <td class={cellClass(marks, "place")}>
          <OrAbsent value={m.format.place([row.locality, row.county, row.state_province])} label={m.absence.notRecorded} />
        </td>
        <td class={cellClass(marks, "coordinates")}>
          <Coordinates m={m} row={row} />
        </td>
        <td class={cellClass(marks, "host")}>
          {row.host_name !== null ? (
            <TaxonName rank={row.host_rank ?? ""} scientificName={row.host_name} />
          ) : row.host_taxon_id !== null ? (
            // Identified, to a taxon Beeline has no name for: say so, rather
            // than "none" beside a flag about the host (gh-250).
            <a href={`https://www.inaturalist.org/taxa/${row.host_taxon_id}`}>{m.qc.hostUnnamed(row.host_taxon_id)}</a>
          ) : (
            <Absent label={m.qc.hostNone} />
          )}
        </td>
        <td class={cellClass(marks, "specimens")}>
          <OrAbsent
            value={row.specimen_count === null ? null : m.format.number(row.specimen_count)}
            label={m.absence.notRecorded}
          />
          {row.pending_count > 0 && <Meta block>{m.qc.labelsWaiting(row.pending_count)}</Meta>}
          {row.printing_count > 0 && <Meta block>{m.qc.labelsPrinting(row.printing_count)}</Meta>}
          {row.printed_count > 0 && row.printed_at !== null && (
            <Meta block>{m.qc.labelsPrinted(row.printed_count, m.format.day(row.printed_at))}</Meta>
          )}
        </td>
      </tr>
      {placeholder && (
        <tr class="flag">
          <td colspan={5}>
            <div class="flag-body">
              <Chip tone="warning">{m.qc.placeholder.chip}</Chip> {m.qc.placeholder.note}
              {observationHref !== null && (
                <>
                  {" "}
                  <a href={observationHref}>{m.qc.fixOnInat}</a>
                </>
              )}
            </div>
          </td>
        </tr>
      )}
      {unnumbered && (
        <tr class="flag">
          <td colspan={5}>
            <div class="flag-body">
              <Chip tone="warning">{m.qc.unnumbered.chip}</Chip> {m.qc.unnumbered.note}
              {row.notes != null && <> {m.qc.unnumbered.notesSay(excerpt(row.notes))}</>}
              {observationHref !== null && (
                <>
                  {" "}
                  <a href={observationHref}>{m.qc.fixOnInat}</a>
                </>
              )}
            </div>
          </td>
        </tr>
      )}
      {findings.map((f) => (
        <tr class="flag">
          <td colspan={5}>
            <div class="flag-body">
              <Chip tone={f.severity === "blocking" ? "blocking" : "warning"}>
                {f.severity !== "blocking" ? m.qc.headsUp : row.printed === true ? m.qc.blocksMoreLabels : m.qc.blocksPrinting}
              </Chip>{" "}
              {flagWords(m, f.rule_name, f.severity, row.printed === true).instruction}
              {(f.details || f.detail_taxon_name) && (
                <>
                  {" "}
                  <FindingDetail
                    details={f.details}
                    taxonName={f.detail_taxon_name}
                    taxonRank={f.detail_taxon_rank}
                    taxonLead={m.qc.identifiedAs}
                    ruleName={f.rule_name}
                  />
                </>
              )}
              {row.locality_suggestion != null && aboutLocality(f) && (
                <>
                  {" "}
                  <SuggestedLocality
                    m={m}
                    locality={row.locality_suggestion.locality}
                    basis={row.locality_suggestion.basis}
                    action={
                      row.sample_id === null
                        ? { kind: "none" }
                        : { kind: "use", action: suggestedLocalityHref(row.sample_id), returnTo: "home" }
                    }
                  />
                </>
              )}
              {fixHref !== null && (
                <>
                  {" "}
                  <a href={fixHref}>{fixLabel}</a>
                </>
              )}
            </div>
          </td>
        </tr>
      ))}
    </>
  );
}

/** What "Check iNaturalist now" did, said at the top of the page it answers with (beeline-yso). */
export type CheckNotice =
  | { kind: "done"; fetched: number; changed: number }
  | { kind: "tooSoon"; next: Date }
  | { kind: "busy" | "failed" | "noAccount" | "unavailable" };

function checkNoticeText(m: Messages, notice: CheckNotice): string {
  const c = m.qc.check;
  switch (notice.kind) {
    case "done":
      return c.done(notice.fetched, notice.changed);
    case "tooSoon":
      return c.tooSoon(Math.max(1, Math.ceil((notice.next.getTime() - Date.now()) / 1000)));
    default:
      return c[notice.kind];
  }
}

export function QcHome(props: {
  m: Messages;
  rows: DashboardRow[];
  /** Absent on proofing surfaces that render no shared samples. */
  withOthers?: CoCollectors;
  /** Whether this store has ever read from iNaturalist — a fresh instance says so instead of promising a schedule it has never kept. */
  everSynced: boolean;
  /**
   * How many of this person's samples from settled seasons still carry flags.
   * They are deliberately not in `rows` — settling is what keeps the list
   * about the active seasons — so the page says the number out loud instead of
   * letting them vanish (beeline-2c3.24).
   */
  settledFlagged?: number;
  /** The last day of the settled seasons, ISO: where the link to them points the listing's date filter. */
  settledThrough?: string;
  /** The atlas whose mark the page carries; absent or null, the program acts as itself. */
  atlas?: { code: string; name: string } | null;
  /** The active seasons' days whose run of sample numbers skips one; advisory, below the table. */
  skipped?: SkippedDay[];
  /** The newest active season's specimens still to be named, with the season the identify screen should open on. */
  toName?: { season: number; unnamed: number } | null;
  /** The newest days experts identified the person's bees; absent on proofing surfaces. */
  identifications?: Batches;
  /**
   * "Check iNaturalist now" (beeline-yso): absent where the instance cannot
   * check, as on proofing surfaces; otherwise whether the person has an
   * account to check, when it was last checked, and what a check just did.
   */
  check?: { hasAccount: boolean; lastChecked: Date | null; notice?: CheckNotice };
}) {
  const { m, rows } = props;
  const withOthers: CoCollectors = props.withOthers ?? new Map();
  const flagged = rows.filter((r) => r.findings.length > 0).length;
  const blocking = rows.filter((r) => r.findings.some((f) => f.severity === "blocking")).length;
  // Waiting on labels lasts until they are mailed, not until a run is prepared.
  const waiting = rows.filter((r) => r.pending_count + r.printing_count + r.printed_count > 0).length;
  const placeholders = rows.filter(isPlaceholder).length;
  const unnumbered = rows.filter(isUnnumbered).length;
  const skipped = props.skipped ?? [];
  const settledFlagged = props.settledFlagged ?? 0;

  // The summary is the page's second heading, not a meta line: "2 samples
  // need attention" is the thing a volunteer came for, and it was carrying
  // less weight than the note about when the data is read (Peter on #66).
  // That note now sits under the table, where the flags it explains are.
  return (
    <>
      <PageHeader
        title={m.qc.heading}
        lede={
          <>
            {m.qc.lede} <a href="/how-it-works">{m.qc.howItWorksLink}</a>
          </>
        }
        mark={props.atlas ? <AtlasMark code={props.atlas.code} name={props.atlas.name} /> : undefined}
      />
      {props.check?.notice !== undefined && (
        <Callout tone={props.check.notice.kind === "done" ? "success" : props.check.notice.kind === "failed" ? "warning" : "neutral"}>
          <Meta block>{checkNoticeText(m, props.check.notice)}</Meta>
        </Callout>
      )}
      {props.toName != null && (
        <Callout>
          <Meta block>
            {m.qc.identify.note(props.toName.unnamed, props.toName.season)} <a href={determineHref("sample", props.toName.season)}>{m.qc.identify.link}</a>
          </Meta>
        </Callout>
      )}
      {settledFlagged > 0 && (
        <Callout>
          <Meta block>
            {m.qc.settled.note(settledFlagged)}{" "}
            {/* Exactly what settling took off this page: earlier seasons, this
                person's own, flagged. Built through listingHref so the URL cannot
                drift from what the listing parses — and with the scope named, so
                a staff member's remembered scope does not answer instead. */}
            <a href={listingHref("/samples", EMPTY_QUERY, { scope: MINE, qc: "flagged", to: props.settledThrough ?? null })}>
              {m.qc.settled.link}
            </a>
          </Meta>
        </Callout>
      )}
      {rows.length === 0 ? (
        <EmptyState>{m.qc.allClear}</EmptyState>
      ) : (
        <>
          <h2>{m.qc.summary(flagged, blocking, waiting, placeholders, unnumbered)}</h2>
          <DataTable columns={[m.qc.col.sample, m.qc.col.place, m.qc.col.coordinates, m.qc.col.host, m.qc.col.specimens]}>
            {rows.map((row) => (
              <Row m={m} row={row} others={row.sample_id === null ? [] : (withOthers.get(row.sample_id) ?? [])} />
            ))}
          </DataTable>
        </>
      )}
      {skipped.length > 0 && <Skipped m={m} days={skipped} />}
      <Meta block>{props.everSynced ? m.qc.refreshNote : m.qc.neverSynced}</Meta>
      {props.check?.hasAccount && (
        <form method="post" action="/inaturalist/check">
          <Meta block>
            {m.qc.check.why}
            {props.check.lastChecked !== null && <> {m.qc.check.lastChecked(props.check.lastChecked)}</>}
          </Meta>
          <Button variant="tonal">{m.qc.check.button}</Button>
        </form>
      )}
      {props.identifications !== undefined && <Identifications m={m} batches={props.identifications} />}
    </>
  );
}
