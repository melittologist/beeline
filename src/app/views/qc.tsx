import type { Child } from "hono/jsx";
import { EMPTY_QUERY, listingHref, MINE, type AtlasOption, type Page, type SampleRow } from "../listings.js";
import { placeEditable, SampleTable } from "./listings.js";
import { PencilIcon } from "./icons.js";
import type { Batches } from "../your-bees.js";
import { BatchList } from "./your-bees.js";
import { determineHref } from "./determine.js";
import type { Geoprivacy, QcSeverity } from "../../model.js";
import { inatObservationEditUrl } from "../inat-link.js";
import type { Messages } from "../messages/index.js";
import { dayHref, type IssueSummary, type Newsletter } from "../newsletters.js";
import { dayText } from "./newsletters.js";
import {
  Absent,
  AtlasMark,
  Button,
  Callout,
  Chip,
  DataTable,
  type CellColumn,
  EmptyState,
  FindingDetail,
  Meta,
  OrAbsent,
  PageHeader,
  TaxonName,
} from "./components/index.js";

/**
 * The front page: the person's samples from the active seasons that want something, grouped by what is wrong
 * (beeline-kkzd). Each issue is a section with its count, what to do about it once, and the Samples listing's own
 * table of the samples that have it (`SampleTable`), so a volunteer sees the same columns here as on /samples. After
 * the issues come the samples only waiting on labels, then the observations that are not samples yet. Reshaped from
 * one table with the flag under each row (Peter and Nora, 2026-09-16, and again 2026-12-08).
 *
 * Findings are derived views: fixing the observation makes one vanish on
 * the next nightly read, so the page states the schedule instead of
 * tracking any "fixed" state. It never says "sync" — volunteers do not
 * know the word — and offers "Check iNaturalist now" for the impatient
 * (beeline-yso, src/app/inat-check.ts).
 */

/**
 * The rules a volunteer sees here, in the order their sections come within a severity. A rule absent from this set
 * is not a volunteer's problem on this page — a count that fell after labels printed just means labels to discard,
 * a legacy disagreement is staff residue, a recommended field is not worth a section — and beeline-69t is the review
 * of where each of those belongs instead. A required field is split into a section for each missing field.
 */
export const DASHBOARD_RULES: ReadonlySet<string> = new Set([
  "duplicate_sample_number",
  "locality_format",
  "place_unabbreviated",
  "place_unrecognised",
  "obscured_no_true_coordinates",
  "coordinate_uncertainty",
  "coordinate_out_of_region",
  "non_tracheophyte_host",
  "missing_required_field",
  "observation_missing_upstream",
  "staff_hold",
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
  /** The person the page is for made the observation, so its edit page on iNaturalist is theirs to open; samples only. */
  observed_by_person: boolean;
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
  printed_at: Date | null;
  findings: Finding[];
}

/**
 * One of the person's own iNaturalist observations of a pinned specimen whose number does not match a specimen they
 * could mean (specimen_observation_unlinked, beeline-l58q.1). `reason` is the view's own wording.
 */
export interface PhotoObservation {
  inat_id: number;
  /** The observation field the number was written in. */
  field_name: string;
  /** What they wrote, trimmed and otherwise as written. */
  value: string;
  /** Null where iNaturalist gave the observation no date. */
  observed_on: Date | null;
  reason:
    | "matches no specimen"
    | "matches without passing the tests"
    | "matches several specimens with no way to choose"
    | "its fields name different specimens";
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

/** The Samples listing's table with what it needs, drawn once for each section (beeline-kkzd). */
export interface SampleTableData {
  page: Page<SampleRow>;
  atlases: readonly AtlasOption[];
  programs: readonly AtlasOption[];
  admin: boolean;
}

interface Section {
  key: string;
  rule: string;
  heading: string;
  severity: QcSeverity;
  ids: Set<number>;
  /** The missing field a section is for, null for the rule's other sections. */
  field: string | null;
  /** What each sample's finding says of it, where that is more than the heading does. */
  findings: Map<number, Finding>;
}

/** The rule's words in the Flags filter, or the rule's own name where the catalog has none. */
function ruleName(m: Messages, rule: string): string {
  return (m.listings.status.flag as Readonly<Record<string, string>>)[rule] ?? rule;
}

/**
 * The sections the samples fall into: one for each rule, a missing required field split by the field, so a sample
 * with two issues is in both. Blocking sections first, then heads-ups, each in the order of `DASHBOARD_RULES`. Also
 * the samples with no issue, which are only waiting on labels.
 */
function groupByIssue(m: Messages, rows: DashboardRow[]): { sections: Section[]; waiting: Set<number> } {
  const sections = new Map<string, Section>();
  const waiting = new Set<number>();
  for (const row of rows) {
    if (row.sample_id === null) continue;
    if (row.findings.length === 0) waiting.add(row.sample_id);
    for (const f of row.findings) {
      const missing = f.rule_name === "missing_required_field" ? (f.details ?? "").split(", ").filter((x) => x !== "") : [];
      for (const field of missing.length === 0 ? [null] : missing) {
        const key = field === null ? f.rule_name : `${f.rule_name}:${field}`;
        const heading = field === null ? ruleName(m, f.rule_name) : (m.listings.status.flagMissing[field] ?? field);
        const section = sections.get(key) ?? { key, rule: f.rule_name, heading, severity: f.severity, ids: new Set<number>(), field, findings: new Map<number, Finding>() };
        section.ids.add(row.sample_id);
        section.findings.set(row.sample_id, f);
        sections.set(key, section);
      }
    }
  }
  const ruleOrder = [...DASHBOARD_RULES];
  const severityRank = (s: Section) => (s.severity === "blocking" ? 0 : 1);
  // Within a rule, the sections for a missing field keep the catalog's order of the fields, not the order the
  // samples were met in, which follows whichever is newest.
  const fieldOrder = Object.keys(m.listings.status.flagMissing);
  const fieldRank = (s: Section) => (s.field === null ? -1 : fieldOrder.indexOf(s.field));
  const ordered = [...sections.values()].sort(
    (a, b) =>
      severityRank(a) - severityRank(b) || ruleOrder.indexOf(a.rule) - ruleOrder.indexOf(b.rule) || fieldRank(a) - fieldRank(b),
  );
  return { sections: ordered, waiting };
}

/**
 * The samples grouped by issue (beeline-kkzd): a heading with the count and how serious it is, what the issue is and
 * what to do about it once, then the Samples listing's table of the samples that have it. Then the samples that wait
 * only on labels, which are listed until the labels are mailed.
 */
function IssueSections({
  m,
  rows,
  sampleTable,
  withOthers,
  children,
}: {
  m: Messages;
  rows: DashboardRow[];
  sampleTable: SampleTableData;
  withOthers: CoCollectors;
  children?: Child;
}) {
  const { sections, waiting } = groupByIssue(m, rows);
  // The waiting section's heading names labels, so its number counts labels: those ready to print and the
  // collector's in a run not yet mailed. A count of samples read as a count of labels (beeline-wep0).
  const waitingLabels = rows.reduce(
    (sum, r) => (r.sample_id !== null && waiting.has(r.sample_id) ? sum + r.pending_count + r.printing_count + r.printed_count : sum),
    0,
  );
  // Each row is there to be fixed, so its observation opens on iNaturalist's edit page, except where the fix is
  // identifying the host plant, which is done on the observation's own page.
  // Only the observer can open it, so a collector who did not make the observation is sent to its page instead.
  const observer = new Set(rows.flatMap((r) => (r.sample_id !== null && r.observed_by_person ? [r.sample_id] : [])));
  const table = (
    ids: Set<number>,
    how: { inatEdit: boolean; detail?: (sampleId: number) => Child; leaveOut?: readonly string[]; idSuffix: string },
  ) => (
    <SampleTable
      m={m}
      query={EMPTY_QUERY}
      {...sampleTable}
      page={{ ...sampleTable.page, rows: sampleTable.page.rows.filter((r) => ids.has(r.sample_id)) }}
      back="/"
      plainHeaders
      inatEdit={how.inatEdit ? (r) => observer.has(r.sample_id) : undefined}
      dashboard={{ collectedWith: withOthers, detail: how.detail ?? (() => null), leaveOut: how.leaveOut ?? [], idSuffix: how.idSuffix }}
    />
  );
  // A required field's heading names the field already, so nothing is added; any other finding's own words go under the number.
  const detailOf = (section: Section) => (sampleId: number) => {
    const f = section.findings.get(sampleId);
    if (f === undefined || section.rule === "missing_required_field") return null;
    if (!f.details && !f.detail_taxon_name) return null;
    return (
      <FindingDetail
        details={f.details}
        taxonName={f.detail_taxon_name}
        taxonRank={f.detail_taxon_rank}
        taxonLead={m.qc.identifiedAs}
        ruleName={f.rule_name}
      />
    );
  };
  const pencil = (
    <>
      <PencilIcon />
      <span class="visually-hidden">{m.qc.pencilName}</span>
    </>
  );
  return (
    <>
      {sections.map((section, i) => {
        // The sentence sends the reader to a pencil, so it is said only where a row in the section has one.
        const pencilShown = sampleTable.page.rows.some((r) => section.ids.has(r.sample_id) && placeEditable(r, sampleTable.admin));
        const fix = pencilShown ? (m.qc.sectionFix[section.key] ?? m.qc.sectionFix[section.rule]) : undefined;
        return (
          <>
            <h2>
              {m.qc.sectionHeading[section.key] ?? section.heading} · {m.format.number(section.ids.size)}{" "}
              <Chip tone={section.severity === "blocking" ? "blocking" : "warning"}>
                {section.severity === "blocking" ? m.qc.blocksPrinting : m.qc.headsUp}
              </Chip>
            </h2>
            <p>
              {m.qc.sectionInstruction[section.key] ??
                m.qc.sectionInstruction[section.rule] ??
                m.qcInstructions[section.rule] ??
                section.rule}
              {fix !== undefined && <> {fix(pencil)}</>}
            </p>
            {table(section.ids, {
              inatEdit: section.rule !== "non_tracheophyte_host",
              detail: detailOf(section),
              leaveOut: [section.rule],
              idSuffix: `-s${i}`,
            })}
          </>
        );
      })}
      {waiting.size > 0 && (
        <>
          <h2>
            {m.qc.waitingHeading} · {m.format.number(waitingLabels)}
          </h2>
          <p>{m.qc.waitingNote}</p>
          {table(waiting, { inatEdit: false, idSuffix: "-waiting" })}
        </>
      )}
      {children}
    </>
  );
}

/**
 * Observations that are not samples yet (still 0 specimens, or no sample number), as a section like an issue's: the
 * heading with its count, the note said once, then a table with the Samples listing's column names, drawn plainly
 * since there is no sample row for its cells to read (beeline-kkzd).
 */
function ObservationSection({ m, rows, kind }: { m: Messages; rows: DashboardRow[]; kind: "stillZero" | "noNumber" }) {
  if (rows.length === 0) return null;
  const c = m.listings.samples;
  const columns: CellColumn<DashboardRow>[] = [
    {
      label: c.colSample,
      align: "code",
      cell: (row) => (
        <>
          {row.sample_number ?? <Absent label={m.qc.unnumberedTitle(row.date_start)} />}
          {row.inat_observation_id !== null && (
            <p class="fn-label links-out">
              {row.observation_gone ? (
                <s>{c.sourceInaturalist}</s>
              ) : (
                <a href={inatObservationEditUrl(row.inat_observation_id)}>{c.sourceInaturalist}</a>
              )}
            </p>
          )}
          {row.notes != null && <Meta block>{m.qc.unnumbered.notesSay(excerpt(row.notes))}</Meta>}
        </>
      ),
    },
    { label: c.colDate, align: "date", cell: (row) => m.format.dateRange(row.date_start, row.date_start) },
    {
      label: m.qc.col.place,
      cell: (row) => <OrAbsent value={m.format.place([row.locality, row.county, row.state_province])} label={m.absence.notRecorded} />,
    },
    {
      label: m.qc.col.coordinates,
      cell: (row) =>
        row.latitude !== null && row.longitude !== null ? (
          <>
            <div>{m.qc.coordinates(row.latitude.toFixed(4), row.longitude.toFixed(4))}</div>
            {row.coordinate_uncertainty_m !== null && <Meta block>{m.qc.accuracy(row.coordinate_uncertainty_m)}</Meta>}
          </>
        ) : (
          <Coordinates m={m} row={row} />
        ),
    },
    {
      label: c.colHost,
      cell: (row) =>
        row.host_name !== null ? (
          <TaxonName rank={row.host_rank ?? ""} scientificName={row.host_name} />
        ) : row.host_taxon_id !== null ? (
          <a href={`https://www.inaturalist.org/taxa/${row.host_taxon_id}`}>{m.qc.hostUnnamed(row.host_taxon_id)}</a>
        ) : (
          <Absent label={m.qc.hostNone} />
        ),
    },
    // Always 0 for an observation still at 0, so only the other section says it.
    ...(kind === "stillZero"
      ? []
      : [
          {
            label: c.colSpecimens,
            align: "number" as const,
            cell: (row: DashboardRow) => (
              <OrAbsent value={row.specimen_count === null ? null : m.format.number(row.specimen_count)} label={m.absence.notRecorded} />
            ),
          },
        ]),
  ];
  return (
    <>
      <h2>
        {m.qc.observationsHeading[kind]} · {m.format.number(rows.length)} <Chip tone="warning">{m.qc.headsUp}</Chip>
      </h2>
      <p>{m.qc.observationsNote[kind]}</p>
      <DataTable rows={rows} columns={columns} />
    </>
  );
}

/** The reasons a photo's number does not match, in the order their sections come, with the catalog's key for each. */
const PHOTO_REASONS = [
  ["matches no specimen", "noSpecimen"],
  ["matches without passing the tests", "notYours"],
  ["matches several specimens with no way to choose", "several"],
  ["its fields name different specimens", "different"],
] as const;

/**
 * The person's photos of pinned specimens whose number matches no specimen they could mean, as sections like the
 * observations': what is wrong said once, then a table, each row linking to the observation on iNaturalist, where
 * the number is corrected.
 */
function PhotoSections({ m, observations }: { m: Messages; observations: readonly PhotoObservation[] }) {
  const c = m.qc.photoObservations;
  return (
    <>
      {PHOTO_REASONS.map(([reason, key]) => {
        const rows = observations.filter((o) => o.reason === reason);
        if (rows.length === 0) return null;
        const columns: CellColumn<PhotoObservation>[] = [
          { label: c.colNumber, align: "code", cell: (o) => <a href={inatObservationEditUrl(o.inat_id)}>{o.value === "" ? <Absent label={c.noNumber} /> : o.value}</a> },
          { label: c.colField, cell: (o) => o.field_name },
          { label: m.listings.samples.colDate, align: "date", cell: (o) => (o.observed_on === null ? <Absent label={m.absence.notRecorded} /> : m.format.dateRange(o.observed_on, o.observed_on)) },
        ];
        return (
          <>
            <h2>
              {c.heading[key]} · {m.format.number(rows.length)} <Chip tone="warning">{m.qc.headsUp}</Chip>
            </h2>
            <p>{c.note[key]}</p>
            <DataTable rows={rows} columns={columns} />
          </>
        );
      })}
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
  /** What the Samples listing's table needs to draw the rows that are samples (beeline-kkzd). */
  sampleTable: SampleTableData;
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
  /** The person's photos of pinned specimens with a number that matches no specimen they could mean (beeline-l58q.1); absent on proofing surfaces. */
  photoObservations?: readonly PhotoObservation[];
  /** The latest issue of each newsletter this person may read (beeline-2zej.7); absent on proofing surfaces and where there is none. */
  newsletters?: { newsletter: Newsletter; issue: IssueSummary }[];
  /**
   * "Check iNaturalist now" (beeline-yso): absent where the instance cannot
   * check, as on proofing surfaces; otherwise whether the person has an
   * account to check, when it was last checked, and what a check just did.
   */
  check?: { hasAccount: boolean; lastChecked: Date | null; notice?: CheckNotice };
}) {
  const { m, rows } = props;
  const withOthers: CoCollectors = props.withOthers ?? new Map();
  const skipped = props.skipped ?? [];
  const settledFlagged = props.settledFlagged ?? 0;
  const photoObservations = props.photoObservations ?? [];

  // The note about when the data is read sits under the sections, where the issues it explains are.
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
      {(props.newsletters ?? []).map(({ newsletter, issue }) => {
        const line = m.newsletters.front(newsletter.programName, newsletter.name, dayText(m, issue.date));
        return (
          <Callout>
            <Meta block>
              {line.before}
              <a href={dayHref(newsletter, issue.date)}>{line.link}</a>
              {line.after}
            </Meta>
          </Callout>
        );
      })}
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
        photoObservations.length === 0 && <EmptyState>{m.qc.allClear}</EmptyState>
      ) : (
        <IssueSections m={m} rows={rows} sampleTable={props.sampleTable} withOthers={withOthers}>
          <ObservationSection m={m} rows={rows.filter(isPlaceholder)} kind="stillZero" />
          <ObservationSection m={m} rows={rows.filter(isUnnumbered)} kind="noNumber" />
        </IssueSections>
      )}
      <PhotoSections m={m} observations={photoObservations} />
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
