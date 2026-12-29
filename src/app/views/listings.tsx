import type { Child } from "hono/jsx";
import { PROGRAM_MEMBERSHIP } from "../../model.js";
import { personHandle } from "../roster.js";
import { areaDisplayName } from "../../area-name.js";
import {
  ALL,
  EMPTY_QUERY,
  MEMBER_ANY,
  MEMBER_UNRECORDED,
  MINE,
  CATCH_ALL,
  OUTSIDE,
  PAGE_SIZE,
  QC_RULE_NAMES,
  defaultDirection,
  LISTING,
  isFiltered,
  listingHref,
  listingParams,
  type AtlasOption,
  type ListedArea,
  type ListedFlag,
  type ListingQuery,
  type Page,
  type SampleRow,
  type SampleStages,
  type SortKey,
  type SortKind,
  SORTS,
  type ListedDetermination,
  type SpecimenRow,
  type ListedCollector,
  sampleName,
} from "../listings.js";
import { sampleHref, specimenHref, type LocalitySuggestion } from "../record.js";
import { ArrowDownTrayIcon, ArrowUpTrayIcon, ChevronDownIcon } from "./icons.js";
import { MAX_SAMPLES_ROWS, MAX_SPECIMENS_ROWS } from "../upload-plan.js";
import { inatObservationEditUrl, inatObservationUrl } from "../inat-link.js";
import type { Messages } from "../messages/index.js";
import {
  Absent,
  Button,
  Callout,
  DataTable,
  type CellColumn,
  LinkButton,
  EmptyState,
  Field,
  FilterPills,
  HiddenParams,
  FindingDetail,
  Meta,
  Quiet,
  OrAbsent,
  PageHeader,
  Pager,
  PanelRow,
  CheckboxField,
  SearchForm,
  SegmentedField,
  SelectField,
  TaxonName,
  TextField,
  Combobox,
  PlaceFilterField,
  TaxonFilterField,
  type FilterPill,
  type ColumnFilter,
  type TableColumn,
  PlaceEdit,
} from "./components/index.js";

/**
 * Browsing the collection: the sample and specimen listings.
 *
 * Both screens are the same shape — header, a toolbar (whose records, and a
 * search box), the filters in force as pills, the table with a menu in each
 * column heading, a pager — because they answer the same question at two
 * grains. What differs is the columns, so that is all these two components
 * hold; everything else is shared here.
 *
 * Reshaped with Peter and Nora on the sandbox (2026-09-16): the filter bar
 * was ten boxes above the table and a person filtering a table looks at the
 * column, so each column's heading now opens a menu with its own sort and
 * its own filter, and what is in force is read off the pills rather than
 * off ten controls' states.
 */

/**
 * A row's place, and where its locality is somebody else's to see, a word
 * saying so — so a county standing alone reads as hidden, not as all that
 * was recorded.
 */
function PlaceCell({ m, row }: { m: Messages; row: SampleRow | SpecimenRow }) {
  const place = m.format.place([row.locality, row.county, row.state_province]);
  if (!row.location_withheld) return <OrAbsent value={place} label={m.absence.notRecorded} />;
  if (place === "") return <Absent label={m.listings.locationHidden} spelled />;
  return (
    <>
      {place} · <Meta>{m.listings.locationHidden}</Meta>
    </>
  );
}

/**
 * A row's host plant, or a dash: a bee off no flower has no host, and that is
 * complete rather than missing. The common name, where the plant has one,
 * sits on a quiet line under the scientific name (beeline-h0hs; the name's
 * `title` stays, and its hidden copy goes, as the text is now on the screen).
 * On a trap sample, a note says the plant is only the one nearest the trap.
 */
function HostCell({ m, row }: { m: Messages; row: SampleRow | SpecimenRow }) {
  if (row.host_name === null) {
    // iNaturalist gave the host an id Beeline has no name for (gh-250): say which taxon, linked, rather than "none".
    if (row.host_inat_taxon_id === null) return <Absent label={m.absence.none} />;
    return (
      <>
        <a href={`https://www.inaturalist.org/taxa/${row.host_inat_taxon_id}`}>
          {row.host_current_name ?? m.qc.hostUnnamed(Number(row.host_inat_taxon_id))}
        </a>
        {row.near_trap && <Meta block>{m.listings.filters.nearTrap}</Meta>}
      </>
    );
  }
  return (
    <>
      <TaxonName rank={row.host_rank ?? ""} scientificName={row.host_name} vernacular={row.host_common_name} vernacularShown />
      {row.host_common_name !== null && row.host_common_name !== "" && <Quiet block>{row.host_common_name}</Quiet>}
      {row.near_trap && <Meta block>{m.listings.filters.nearTrap}</Meta>}
    </>
  );
}

/** The listing's 'name<TAB>basis' lines (`locality_choices`), best first. */
function parseLocalityChoices(lines: string | null): LocalitySuggestion[] {
  if (lines === null) return [];
  return lines.split("\n").map((line) => {
    const [locality, basis] = line.split("\t") as [string, LocalitySuggestion["basis"]];
    return { locality, basis };
  });
}

/**
 * Whether the Place cell offers the pencil that changes a sample's locality
 * (beeline-7ywr, Peter 2026-11-04; the editor is `PlaceEdit`), by the sample
 * page's rule (`samplePlaceEdit`). To staff, on a printed sample too, to
 * correct the record before a reprint, except one entered in Beeline, whose
 * own form refuses that. To whoever may edit a sample entered in Beeline,
 * until it prints. To its collector, until it prints, where they have
 * something to choose from and nobody else's locality stands on it.
 */
export function placeEditable(row: SampleRow, admin: boolean): boolean {
  if (row.location_withheld) return false;
  // An entered sample's own form lets its collectors and its enterer write any locality.
  if (row.entered) return !row.printed && (admin || row.entered_by_me || (row.mine && !row.entered_settled));
  if (admin) return true;
  if (row.printed) return false;
  return row.mine && !row.locality_set_by_other && (row.locality_choices !== null || row.inat_observation_id !== null);
}

/** The words a listing's line under its heading is made from, in the listing's own catalog. */
type LedeCopy = {
  ledeMine: string;
  ledeAtlas: (atlas: string) => string;
  ledeAll: string;
  narrowedMine: string;
  narrowedAtlas: (atlas: string) => string;
  narrowedAll: string;
  narrowedProgram: string;
};

/**
 * The line under a listing's heading (beeline-wpqm.4, beeline-f2q4). Whether anything narrows the list is decided by
 * whether there is a pill, not by `isFiltered`: a program chosen in a column menu is the scope, which `isFiltered`
 * does not count, and it has a pill. With no pill the line says whose records, as it always did. With any, it drops
 * "Every" and runs on into the pills, then "Clear all". A program that is itself the scope is in the pills, so the
 * sentence does not name it a second time, and "Clear all" is left out when it is the only pill, since it clears
 * the filters and not the scope. Under "My records" the link to Identify specimens goes with the unnarrowed line only.
 */
function Lede({
  m,
  path,
  copy,
  query,
  atlases,
  pills,
  identify,
}: {
  m: Messages;
  path: string;
  copy: LedeCopy;
  query: ListingQuery;
  atlases: readonly AtlasOption[];
  pills: readonly ScopedPill[];
  /** The words of the link to Identify specimens that follows the unnarrowed "My records" line, on the specimens listing. */
  identify?: string;
}) {
  const atlasName = (): string => atlases.find((a) => a.code === query.scope)?.name ?? query.scope;
  if (pills.length === 0) {
    if (query.scope === MINE) {
      return (
        <>
          {copy.ledeMine}
          {identify !== undefined && (
            <>
              {" "}
              <a href="/determinations">{identify}</a>
            </>
          )}
        </>
      );
    }
    return <>{query.scope === ALL ? copy.ledeAll : copy.ledeAtlas(atlasName())}</>;
  }
  const sentence = pills.some((p) => p.key === "scope")
    ? copy.narrowedProgram
    : query.scope === MINE
      ? copy.narrowedMine
      : query.scope === ALL
        ? copy.narrowedAll
        : copy.narrowedAtlas(atlasName());
  return (
    <>
      {sentence}{" "}
      <FilterPills
        inline
        filters={pills}
        clearAllHref={pills.some((p) => p.key !== "scope") ? listingHref(path, query, { ...LISTING.clearFilters, page: 1 }) : null}
        clearAllLabel={m.listings.filters.clear}
        groupLabel={m.listings.filters.inForce}
        removeLabel={m.listings.filters.remove}
      />
    </>
  );
}

/**
 * Whose records: mine, my atlas's, everybody's — for everyone, and two-way
 * for somebody who belongs to no atlas. Other atlases, and the ground
 * outside all of them, are reached through the Atlas column's menu; a scope
 * chosen that way shows as a pill instead of a position here.
 */
function ScopeToggle({
  m,
  path,
  query,
  homeAtlas,
}: {
  m: Messages;
  path: string;
  query: ListingQuery;
  homeAtlas: AtlasOption | null;
}) {
  const options: Array<[string, string]> = [[MINE, m.listings.scope.mine]];
  if (homeAtlas !== null) options.push([homeAtlas.code, m.listings.scope.atlasRecords(homeAtlas.name)]);
  options.push([ALL, m.listings.scope.all]);
  return (
    <nav class="segmented" aria-label={m.listings.scope.label}>
      {options.map(([scope, label]) =>
        query.scope === scope ? (
          <a href={listingHref(path, query, { scope, page: 1 })} aria-current="page">
            {label}
          </a>
        ) : (
          <a href={listingHref(path, query, { scope, page: 1 })}>{label}</a>
        ),
      )}
    </nav>
  );
}

/**
 * Above other people's records, for anyone but staff: why some of them say
 * where less precisely than their own do. The lede already says whose.
 */
function ScopeNote({ m, query, admin }: { m: Messages; query: ListingQuery; admin: boolean }) {
  if (query.scope === MINE || admin) return null;
  return <Meta block>{m.listings.scope.withheldNote}</Meta>;
}

/**
 * The pills for what is in force: one for each filter in use, worded by the filter's own definition
 * (`LISTING` in src/app/listings.ts), each linking to the listing without it. The scope comes first, as a pill
 * only where the toggle has no position for it.
 */
type ScopedPill = FilterPill & { key: string };

function activeFilters(
  m: Messages,
  path: string,
  query: ListingQuery,
  atlases: readonly AtlasOption[],
  homeAtlas: AtlasOption | null,
  area: ListedArea | null | undefined,
  sample: Page<unknown>["sample"] = undefined,
): ScopedPill[] {
  return LISTING.pills(query, m, {
    homeAtlasCode: homeAtlas?.code,
    grain: path === "/specimens" ? "specimen" : "sample",
    atlasName: (code) => atlases.find((a) => a.code === code)?.name ?? code,
    area,
    taxonPicked: query.taxonRank !== "",
    placePicked: query.placeKind !== "",
    sampleName: sample == null ? sample : sampleName(sample),
  })
    // The sample filter selects nothing on Samples, so no pill claims it does.
    .filter((pill) => pill.key !== "sample" || path === "/specimens")
    .map((pill) => ({
    key: pill.key,
    label: pill.label,
    value: pill.value,
    clearHref: listingHref(path, query, { ...pill.clear, page: 1 }),
  }));
}

/**
 * A date input. Not a TextField with type=date bolted on: the value format
 * here is the wire format (ISO), which is exactly what the browser's date
 * control speaks, so no parsing lives on either side.
 */
function DateField({ id, name, label, value }: { id: string; name: string; label: Child; value: string | null }) {
  return (
    <Field id={id} label={label}>
      <input id={id} name={name} type="date" value={value ?? ""} />
    </Field>
  );
}

/** What a column's values are, which decides how its two sort orders are named (set by the sort, `SORTS` in listings.ts). */
export type { SortKind };

/**
 * The words a column's menu needs, from the catalog: its two orders named for
 * what the values are, and an accessible name that says what the menu holds
 * and no more. Shared with the People page, whose columns are the same shape.
 */
export function columnCopy(m: Messages, label: string, kind: SortKind, hasSort: boolean, hasFilter: boolean) {
  const s = m.listings.sort;
  const names: Record<SortKind, [string, string]> = {
    text: [s.textAsc, s.textDesc],
    date: [s.dateAsc, s.dateDesc],
    number: [s.numberAsc, s.numberDesc],
  };
  const c = m.listings.columnMenu;
  return {
    ascLabel: names[kind][0],
    descLabel: names[kind][1],
    menuLabel: (!hasSort ? c.filter : !hasFilter ? c.sort : c.both)(label),
  };
}

/**
 * A column's heading with its menu: the one column builder the record
 * listings and the People page share. A column with neither an order nor a
 * filter is a plain heading. `filtered` marks a column whose filter is
 * narrowing the list; a page that does not say so (People) draws no mark.
 */
export function menuColumn({
  m,
  label,
  kind,
  sort,
  filter,
  filtered,
  onlyOrder,
  also,
}: {
  m: Messages;
  label: string;
  kind: SortKind;
  /** A second order for the same column (Place and program): each order is then named, "Place, A to Z". */
  also?: { first: string; second: string; kind: SortKind; sort: { current: "asc" | "desc" | null; href(dir: "asc" | "desc"): string } };
  /** A column with one useful order, the descending one: its name and a hint saying what it puts first. */
  onlyOrder?: { label: string; hint: string };
  /** The order this column sets: its direction now (null when the table is ordered by another column) and the link to each. */
  sort: { current: "asc" | "desc" | null; href(dir: "asc" | "desc"): string } | null;
  filter: ColumnFilter | null;
  filtered?: boolean;
}): TableColumn {
  if (sort === null && filter === null) return { label };
  const copy = columnCopy(m, label, kind, sort !== null, filter !== null);
  const named = also === undefined ? undefined : (what: string, from: SortKind) => {
    const c = columnCopy(m, label, from, true, false);
    return [m.listings.sort.named(what, c.ascLabel), m.listings.sort.named(what, c.descLabel)] as const;
  };
  const first = named?.(also!.first, kind);
  const second = named?.(also!.second, also!.kind);
  return {
    label,
    menu: {
      menuLabel: filtered ? m.listings.columnMenu.inUse(copy.menuLabel) : copy.menuLabel,
      ...(filtered === undefined ? {} : { filtered }),
      sort:
        sort === null
          ? undefined
          : {
              current: sort.current,
              ascHref: sort.href("asc"),
              descHref: sort.href("desc"),
              ascLabel: first?.[0] ?? copy.ascLabel,
              descLabel: onlyOrder?.label ?? first?.[1] ?? copy.descLabel,
              ...(onlyOrder === undefined ? {} : { onlyDesc: { hint: onlyOrder.hint } }),
            },
      ...(also === undefined || second === undefined
        ? {}
        : {
            moreSorts: [
              {
                current: also.sort.current,
                ascHref: also.sort.href("asc"),
                descHref: also.sort.href("desc"),
                ascLabel: second[0],
                descLabel: second[1],
              },
            ],
          }),
      filter: filter === null ? undefined : filter,
    },
  };
}

/** What a listing says about one of its columns; the table draws it. */
interface ColumnOptions {
  m: Messages;
  path: string;
  query: ListingQuery;
  label: string;
  /** The key this column orders by; null for a column with no order. */
  sort: SortKey | null;
  /** The query fields this column's filter sets; the form keeps the rest. */
  fields?: ReadonlyArray<keyof ListingQuery>;
  /** The filter's controls. */
  controls?: Child;
  /** The reader's own atlas, a position of the scope toggle rather than a filter. */
  homeAtlasCode?: string;
  /** A column whose only useful order is the descending one: the row's name and a hint under it. */
  onlyOrder?: { label: string; hint: string };
  /** A second order, with the names of both ("Place", "Program"): see `menuColumn`. */
  also?: { key: SortKey; first: string; second: string };
}

function column({ m, path, query, label, sort, fields = [], controls, homeAtlasCode, onlyOrder, also }: ColumnOptions): TableColumn {
  // A column is filtered while any of its fields is narrowing the list, by that field's own rule (the scope's,
  // for instance, counts only a program chosen in the Atlas column's menu).
  const filtered = fields.some((field) => LISTING.inUse(query, field, { homeAtlasCode }));
  return menuColumn({
    m,
    label,
    kind: sort === null ? "text" : SORTS[sort].kind,
    ...(onlyOrder === undefined ? {} : { onlyOrder }),
    ...(also === undefined
      ? {}
      : {
          also: {
            first: also.first,
            second: also.second,
            kind: SORTS[also.key].kind,
            sort: {
              current: query.sort === also.key ? query.dir : null,
              href: (dir: "asc" | "desc") => listingHref(path, query, { sort: also.key, dir, page: 1 }),
            },
          },
        }),
    filtered,
    sort:
      sort === null
        ? null
        : {
            current: query.sort === sort ? query.dir : null,
            href: (dir) => listingHref(path, query, { sort, dir, page: 1 }),
          },
    filter:
      fields.length === 0
        ? null
        : { action: path, params: listingParams(query), fields: fields.map((key) => LISTING.fields[key].param), applyLabel: m.listings.filters.apply, controls: controls ?? null },
  });
}

/**
 * The Specimens cell: the sample's total, linking to its specimens once one has a label on paper, and under it one quiet
 * line per stage a specimen is at now, each only above zero (sample_specimen_stage, schema/156, beeline-8jj2.4). The
 * held-back line ends with the sample's blocking flags, as plain text with each one's explanation on hover; under a flag
 * filter a flagged sample with nothing held back gets a "flagged: …" line instead. The sample's
 * heads-up flags (severity "warning") show nowhere in the cell until each is a warning icon in the cell it concerns
 * (beeline-oxqm).
 */
function SpecimensCell({
  m,
  row,
  stages,
  flags,
  query,
  leaveOut = [],
}: {
  m: Messages;
  row: SampleRow;
  stages: SampleStages | undefined;
  flags: readonly ListedFlag[];
  query: ListingQuery;
  /** Rules the held-back line leaves out, because the page already says them (the front page's section for that rule). */
  leaveOut?: readonly string[];
}) {
  const f = m.listings.filters;
  const lines: Child[] = [];
  const blocking = flags.filter((x) => x.severity === "blocking");
  /** Short flag names, each with its explanation on hover. */
  const flagNames = (list: readonly ListedFlag[]) =>
    m.format.listParts(list.map((x) => m.listings.status.flag[x.rule])).map((part, i) => {
      if (part.type === "literal") return part.value;
      return <span title={m.qcInstructions[list[Math.floor(i / 2)]!.rule]}>{part.value}</span>;
    });
  if (stages !== undefined) {
    const line = (count: number, text: (count: number) => string, title?: string) =>
      count > 0 && lines.push(<span class="nowrap" title={title}>{text(count)}</span>);
    line(stages.expert, f.identifiedByExpertCount);
    line(stages.volunteer, f.identifiedByVolunteerCount);
    line(stages.printed, f.printedNotIdentifiedCount);
    line(stages.ready, f.labelsReadyCount);
    line(stages.awaiting_place, f.labelsAwaitingPlaceCount, m.record.sample.printRelease.awaitingPlace);
    if (stages.held_back > 0) {
      lines.push(
        <>
          <span class="nowrap">{f.labelsHeldBackCount(stages.held_back)}</span>
          {blocking.some((x) => !leaveOut.includes(x.rule)) && (
            <>
              {" "}
              <Quiet>({flagNames(blocking.filter((x) => !leaveOut.includes(x.rule)))})</Quiet>
            </>
          )}
        </>,
      );
    }
    line(stages.never_printed, f.neverPrintedCount);
  }
  // While a flag filter is in force, a flagged sample says why it matched in one quiet line. Without a filter nothing is
  // said. A sample with places held back already names its blocking flags on that line, so the line is then only for a
  // heads-up flag the `flag` filter is for. A heads-up flag stays hidden (beeline-oxqm) unless the filter is for that kind.
  const filtering = query.qc !== "any" || query.flag !== "";
  const heldBack = stages !== undefined && stages.held_back > 0;
  const shown = flags.filter(
    (x) => (x.severity === "blocking" && !heldBack) || (query.flag !== "" && x.rule === query.flag && x.severity === "warning"),
  );
  if (filtering && shown.length > 0) {
    lines.push(
      <Quiet>
        {f.flaggedNames}: {flagNames(shown)}
      </Quiet>,
    );
  }
  return (
    <>
      <div>
        {/* Specimens are records only once a label is on paper (`printed`), so before that the link would open an empty list. */}
        {row.printed ? (
          <a class="nowrap" href={listingHref("/specimens", EMPTY_QUERY, { scope: ALL, sample: String(row.sample_id) })}>
            {f.specimensCount(row.specimen_total)}
          </a>
        ) : (
          <span class="nowrap">{f.specimensCount(row.specimen_total)}</span>
        )}
        {/* "+ 3 pending" says the places of a request for additional specimens are not yet printed (beeline-3vs.10), which the stages do not say. */}
        {row.specimens_pending > 0 && <> {f.specimensPending(row.specimens_pending)}</>}
      </div>
      {lines.map((line) => (
        <div>{line}</div>
      ))}
    </>
  );
}

/** The words a listing's row of actions needs, in the listing's own catalog. */
type ActionsCopy = { count: (total: number) => string; downloadCount: (total: number) => string };

/**
 * The row directly above the table (beeline-wpqm.4, Peter 2026-12-04), as wide as the table with its ends in line with
 * the first and last columns. At the left the actions on a selection of rows (the specimens listing's bulk actions, or
 * while one is chosen its note); at the right the actions on the whole list: one button, "Download N specimens", that
 * holds the listing's own count and opens the panel of files, then Upload, which is its own button. An empty result
 * shows its count as plain text where the download button would be, and so does the listing while it is marking, with
 * the two buttons left out.
 *
 * The count is also written as text a screen reader meets in reading order (a visually hidden paragraph): inside the
 * button's label it is read only where the button is. It is hidden text rather than a live region because nothing on
 * the page changes it; a new count is a new page.
 */
function ListingActions({
  m,
  copy,
  path,
  query,
  total,
  staff,
  marking = false,
  upload,
  children,
}: {
  m: Messages;
  copy: ActionsCopy;
  path: string;
  query: ListingQuery;
  total: number;
  /** Staff's file carries the identification of record; anyone else's their own (beeline-kgyd.7). */
  staff: boolean;
  /** An action is chosen, so the row is that action's: the count is plain text and the buttons are left out. */
  marking?: boolean;
  /** Whether the Upload button is offered. */
  upload: boolean;
  /** What acts on a selection of rows, at the left. */
  children?: Child;
}) {
  const download = total > 0 && !marking;
  return (
    <div class="table-bar">
      <div class="table-bar-left">{children}</div>
      <div class="table-bar-right">
        {download ? (
          <>
            <p class="visually-hidden">{copy.count(total)}</p>
            <DownloadMenu m={m} path={path} query={query} staff={staff} total={total} label={copy.downloadCount(total)} />
          </>
        ) : (
          <p class="table-count">{copy.count(total)}</p>
        )}
        {upload && !marking && (
          <LinkButton href={`${path}/upload`} variant="tonal" label={m.uploads.linkFromSpecimens}>
            <ArrowUpTrayIcon /> {m.listings.csv.upload}
          </LinkButton>
        )}
      </div>
    </div>
  );
}

/**
 * Download: a button holding the listing's count that opens a panel (the header's <details class="menu">, so the menus
 * island closes it on a click elsewhere or Escape, and it works without scripting), with a row for each file and its
 * hints under it in the quiet style, as a column menu's rows are drawn. The specimens listing has one file, the Excel
 * file for editing specimens (beeline-kgyd.5), and says in words that fit who is asking: staff's carries the name of
 * record, a volunteer's their own. The samples listing has the CSV for all, and for staff the Excel file for editing
 * samples (beeline-kgyd.4.9). The upload reads at most MAX_SPECIMENS_ROWS specimens or MAX_SAMPLES_ROWS samples, so where the filters select more the panel says so.
 */
function DownloadMenu({
  m,
  path,
  query,
  staff,
  total,
  label,
}: {
  m: Messages;
  path: string;
  query: ListingQuery;
  staff: boolean;
  total: number;
  label: string;
}) {
  const d = m.listings.csv;
  const file = (extension: "csv" | "xlsx") => listingHref(`${path}.${extension}`, query, { page: 1 });
  const rows: Array<{ href: string; name: string; hints: string[] }> = [];
  if (path === "/specimens") {
    rows.push({
      href: file("xlsx"),
      name: d.edit,
      hints: [staff ? d.editNote : d.editNoteVolunteer, ...(total > MAX_SPECIMENS_ROWS ? [d.editSpecimensCut(total, MAX_SPECIMENS_ROWS)] : [])],
    });
  } else {
    rows.push({ href: file("csv"), name: d.download, hints: [d.note] });
    // Staff's Excel file for editing samples, which stops at the rows an upload reads.
    if (path === "/samples" && staff) {
      rows.push({
        href: file("xlsx"),
        name: d.editSamples,
        hints: [d.editSamplesNote, ...(total > MAX_SAMPLES_ROWS ? [d.editSamplesCut(total, MAX_SAMPLES_ROWS)] : [])],
      });
    }
  }
  return (
    <details class="menu download-menu">
      <summary class="button tonal">
        <ArrowDownTrayIcon /> {label} <ChevronDownIcon />
      </summary>
      <div class="menu-panel floating-panel">
        <div class="menu-section">
          {rows.map((row) => (
            <PanelRow href={row.href} icon={<ArrowDownTrayIcon />} hints={row.hints}>
              {row.name}
            </PanelRow>
          ))}
        </div>
      </div>
    </details>
  );
}

function ListingPager({ m, path, query, total }: { m: Messages; path: string; query: ListingQuery; total: number }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return (
    <Pager
      summary={m.listings.paging.page(Math.min(query.page, pages), pages)}
      previousHref={query.page > 1 ? listingHref(path, query, { page: query.page - 1 }) : null}
      nextHref={query.page < pages ? listingHref(path, query, { page: query.page + 1 }) : null}
      previousLabel={m.listings.paging.previous}
      nextLabel={m.listings.paging.next}
    />
  );
}

export interface ListingProps<Row> {
  m: Messages;
  query: ListingQuery;
  page: Page<Row>;
  atlases: readonly AtlasOption[];
  /** Every program the Atlas column's menu can scope to; the atlases when a caller gives no more. */
  programs?: readonly AtlasOption[];
  /** Whether a staff member is looking: staff see every location, so the note about hidden ones is not theirs. */
  admin: boolean;
  /** The atlas the viewer belongs to, for the scope toggle; null when none is recorded. */
  homeAtlas?: AtlasOption | null;
  /** The collection years there are samples from, newest first, for the year menu. */
  years: readonly number[];
  /** The current collection year as Oregon reads today, for "this collection year". */
  currentYear: number;
}

/**
 * One collection year, where it can be seen (beeline-kgyd.8): the date range
 * under the Date heading's menu was not found. A plain GET form like the
 * search box, so it works without script and the URL says what it chose.
 */
function YearForm({ m, path, query, years }: { m: Messages; path: string; query: ListingQuery; years: readonly number[] }) {
  const f = m.listings.filters;
  // A year in the URL the store has no samples from still shows as chosen.
  const offered = query.year !== null && !years.includes(query.year) ? [query.year, ...years].sort((a, b) => b - a) : years;
  return (
    <form class="year-form" method="get" action={path}>
      <HiddenParams params={listingParams(query)} except={["year"]} />
      <label for="year">{f.year}</label>
      <select id="year" name="year">
        <option value="">{f.yearAny}</option>
        {offered.map((y) => (
          <option value={String(y)} selected={y === query.year}>
            {y}
          </option>
        ))}
      </select>
      <button type="submit" class="outlined compact-button">
        {f.yearGo}
      </button>
    </form>
  );
}

/**
 * Links that set the filters people reach for most (beeline-hkd4). Each
 * layers on what is already chosen, and one in force is a link that takes it
 * away again.
 */
function QuickFilters({ m, path, query, currentYear }: { m: Messages; path: string; query: ListingQuery; currentYear: number }) {
  const q = m.listings.filters.quick;
  const links: Array<[string, Partial<ListingQuery>, Partial<ListingQuery>, boolean]> = [
    [q.thisYear(currentYear), { year: currentYear }, { year: null }, query.year === currentYear],
    [q.notNamed, { det: "undetermined" }, { det: "any" }, query.det === "undetermined"],
    [q.coarse, { det: "coarse" }, { det: "any" }, query.det === "coarse"],
  ];
  return (
    <nav class="quick-filters" aria-label={q.label}>
      {links.map(([label, on, off, inForce]) =>
        inForce ? (
          <a href={listingHref(path, query, { ...off, page: 1 })} aria-current="true">
            {label}
          </a>
        ) : (
          <a href={listingHref(path, query, { ...on, page: 1 })}>{label}</a>
        ),
      )}
    </nav>
  );
}

/**
 * The part above the table that both listings share: the search box on a line of its own, wide enough for its whole
 * placeholder, then whose records and the collection year. The filters in force are not here but in the line under the
 * heading (`Lede`).
 */
function Toolbar<Row>({
  path,
  props,
  quick = false,
}: {
  path: string;
  props: ListingProps<Row>;
  /** Whether the one-click filters are offered (the specimens listing's). */
  quick?: boolean;
}) {
  const { m, query, admin } = props;
  const homeAtlas = props.homeAtlas ?? null;
  return (
    <>
      <ScopeNote m={m} query={query} admin={admin} />
      <div class="search-line">
        <SearchForm
          action={path}
          params={listingParams(query)}
          value={query.q}
          label={m.listings.filters.search}
          placeholder={m.listings.filters.searchHint}
        />
        {/* On a phone the box is too narrow for its placeholder, so the same words are drawn under it instead
            (components.css). Hidden from a screen reader, which reads the placeholder. */}
        <p class="field-hint search-hint" aria-hidden="true">{m.listings.filters.searchHint}</p>
      </div>
      <div class="listing-toolbar">
        <ScopeToggle m={m} path={path} query={query} homeAtlas={homeAtlas} />
        <YearForm m={m} path={path} query={query} years={props.years} />
      </div>
      {quick && <QuickFilters m={m} path={path} query={query} currentYear={props.currentYear} />}
    </>
  );
}

/** The column menus both listings share: date, collectors, place, atlas. */
type Shared = {
  m: Messages;
  path: string;
  query: ListingQuery;
  label: string;
  homeAtlasCode?: string;
  /** The area the address names, as the page names it (what the Place box shows for an area pick). */
  area?: ListedArea | null;
  /** The column has no order in its menu (Specimens: collectors, place and program, host plant; beeline-wpqm.5). */
  noOrder?: boolean;
};

function dateColumn({ m, path, query, label }: Shared): TableColumn {
  const f = m.listings.filters;
  return column({
    m,
    path,
    query,
    label,
    sort: "date",
    fields: ["from", "to"],
    controls: (
      <>
        <DateField id="from" name="from" label={f.from} value={query.from} />
        <DateField id="to" name="to" label={f.to} value={query.to} />
      </>
    ),
  });
}

type WithAtlases = Shared & { atlases: readonly AtlasOption[] };
type WithPrograms = Shared & { programs: readonly AtlasOption[] };

function collectorsColumn({ m, path, query, label, atlases, noOrder }: WithAtlases): TableColumn {
  const f = m.listings.filters;
  return column({
    m,
    path,
    query,
    label,
    sort: noOrder === true ? null : "collector",
    fields: ["collector", "member"],
    controls: (
      <>
        <Combobox id="collector" name="collector" label={f.collector} value={query.collector} src="/suggestions/collectors.json" free hint={f.collectorHint} />
        {/* The axis scope cannot answer: whose records, not whose ground. */}
        <SelectField
          id="member"
          name="member"
          label={f.member}
          hint={f.memberHint}
          value={query.member}
          options={[
            [MEMBER_ANY, f.memberAny] as const,
            ...atlases.map((a) => [a.code, a.name] as const),
            [PROGRAM_MEMBERSHIP, f.memberProgram] as const,
            [MEMBER_UNRECORDED, f.memberUnrecorded] as const,
          ]}
        />
      </>
    ),
  });
}

/** What the Place box shows: the name of the area the address holds where the page may name it, else the place text. */
function placeBoxText(query: ListingQuery, area: ListedArea | null | undefined): string {
  return placeShowsArea(query, area) ? areaDisplayName(area!.name) : query.place;
}

/** Whether the box shows an area's name: the address holds an area and the page may name it to this reader. */
function placeShowsArea(query: ListingQuery, area: ListedArea | null | undefined): boolean {
  return query.area !== "" && area != null;
}

function hostColumn({ m, path, query, label, noOrder }: Shared): TableColumn {
  const f = m.listings.filters;
  return column({
    m,
    path,
    query,
    label,
    sort: noOrder === true ? null : "host",
    fields: ["host", "hostRank", "protectedPlant"],
    controls: (
      <>
        <Combobox id="host" name="host" label={f.host} value={query.host} src="/suggestions/host-plants.json" free hint={f.hostHint} />
        <SelectField
          id="host-rank"
          name="host_rank"
          label={f.hostRank}
          value={query.hostRank}
          hint={f.hostRankHint}
          options={[
            ["any", f.hostRankAny],
            ["none", f.hostRankNone],
            ["species", f.hostRankSpecies],
            ["genus", f.hostRankGenus],
          ]}
        />
        <CheckboxField id="protected-plant" name="protected_plant" label={f.protectedPlant} checked={query.protectedPlant} hint={f.protectedPlantHint} />
      </>
    ),
  });
}

/** The program menu's one select: any program, or "at large", the ground outside every atlas (beeline-t0rh). */
function ProgramSelect({ m, query, programs }: { m: Messages; query: ListingQuery; programs: readonly AtlasOption[] }) {
  return (
    <SelectField
      id="scope"
      name="scope"
      label={m.listings.scope.program}
      // MM is shown as At large, which finds the same samples; and while
      // the listing is "my records" the menu says so rather than showing
      // All programs, which applying it would widen the listing to.
      value={query.scope === CATCH_ALL ? OUTSIDE : query.scope}
      options={[
        ...(query.scope === MINE ? [[MINE, m.listings.scope.chooseProgram] as const] : []),
        [ALL, m.listings.scope.allPrograms],
        ...programs.map((a) => [a.code, a.name] as const),
        [OUTSIDE, m.listings.scope.outside],
      ]}
    />
  );
}

/**
 * Specimens' Place and program column (beeline-wpqm.5): no order, the place filter, and the program filter below it
 * (the Atlas column's menu moved here, so the choice still sets the scope and shows as a pill).
 */
function placeAndProgramColumn({ m, path, query, label, programs, homeAtlasCode, area, withOrders }: WithPrograms & { withOrders?: boolean }): TableColumn {
  const f = m.listings.filters;
  return column({
    homeAtlasCode,
    m,
    path,
    query,
    label,
    // Samples keeps both orders the two columns had, the place's and the program's (beeline-8jj2.2); Specimens has none.
    sort: withOrders === true ? "place" : null,
    ...(withOrders === true ? { also: { key: "atlas" as const, first: m.listings.sort.place, second: m.listings.sort.program } } : {}),
    fields: ["place", "placeKind", "area", "scope"],
    controls: (
      <>
        <PlaceFilterField id="place" name="place" label={f.place} text={placeBoxText(query, area)} pickedKind={query.placeKind} pickedArea={query.area} areaShown={placeShowsArea(query, area)} alsoText={query.place} hint={f.placeHint} />
        <ProgramSelect m={m} query={query} programs={programs} />
      </>
    ),
  });
}

/** Whether Ecdysis holds the specimen (beeline-8dx9.11); on samples, a specimen of the sample. */
function EcdysisSelect({ m, query }: { m: Messages; query: ListingQuery }) {
  const f = m.listings.filters;
  return (
    <SelectField
      id="ecdysis"
      name="ecdysis"
      label={f.ecdysis}
      value={query.ecdysis}
      hint={f.ecdysisHint}
      options={[
        ["any", f.ecdysisAny],
        ["in", f.ecdysisIn],
        ["not", f.ecdysisNot],
        ["expected", f.ecdysisExpected],
      ]}
    />
  );
}

function DetSelect({ m, query }: { m: Messages; query: ListingQuery }) {
  const f = m.listings.filters;
  return (
    <SelectField
      id="det"
      name="det"
      label={f.det}
      value={query.det}
      hint={f.detHint}
      options={[
        ["any", f.detAny],
        ["undetermined", f.detUndetermined],
        ["determined", f.detDetermined],
        ["coarse", f.detCoarse],
        ["genus", f.detGenus],
        ["species", f.detSpecies],
        ["from_genus", f.detFromGenus],
      ]}
    />
  );
}

/** What the listing lists, with the other listing as a link. */
function Intro({ copy, href }: { copy: { before: string; link: string; after: string }; href: string }) {
  return (
    <>
      {copy.before} <a href={href}>{copy.link}</a>
      {copy.after}
    </>
  );
}

/**
 * The Sample cell: the sample number as stored, plain text, and under it where the sample came from, by name:
 * iNaturalist linking to the observation, or the same word struck through where the observation is gone
 * (beeline-wcc6: a link would open a page that is not there). Only the source, upstream; where the sample's records
 * went downstream is another question (beeline-8jj2).
 */
function SampleCell({
  m,
  row,
  inatEdit = false,
  collectedWith = [],
  detail,
  numberHref,
}: {
  m: Messages;
  row: SampleRow;
  /** Link to the observation's edit page on iNaturalist, where the row is there to be fixed. */
  inatEdit?: boolean;
  /** The other collectors, named under the number where the page has no Collectors column. */
  collectedWith?: readonly string[];
  /** What the finding the page's section is about says of this sample, where the section's heading does not. */
  detail?: Child;
  /** Where the number links to, the sample's own page, where the page has no other way to it. */
  numberHref?: string;
}) {
  const name = m.listings.samples.sourceInaturalist;
  const observationUrl = inatEdit ? inatObservationEditUrl : inatObservationUrl;
  return (
    <>
      {/* data-record-number: the number that moves into the record's heading (islands/record-transition.ts), where the record is /samples/<id> as the View button links to it. */}
      {numberHref === undefined ? (
        <span data-record-number={sampleHref(row.sample_id)}>{row.sample_number}</span>
      ) : (
        <a href={numberHref} data-record-number={sampleHref(row.sample_id)}>
          {row.sample_number}
        </a>
      )}
      {row.inat_observation_id !== null && (
        <p class="fn-label links-out">
          {row.observation_gone ? <s>{name}</s> : <a href={observationUrl(row.inat_observation_id)}>{name}</a>}
        </p>
      )}
      {detail != null && detail !== false && <Meta block>{detail}</Meta>}
      {collectedWith.length > 0 && <p class="fn-label">{m.qc.collectedWith(m.format.list([...collectedWith]))}</p>}
    </>
  );
}

/** Text with its last word and `after` held together, so a pencil never wraps onto a line of its own. */
function GlueToLastWord({ text, after }: { text: string; after: Child }) {
  const cut = text.lastIndexOf(" ");
  return (
    <>
      {cut >= 0 && <span class="inline-edit-text">{text.slice(0, cut + 1)}</span>}
      <span class="nowrap">
        <span class="inline-edit-text">{text.slice(cut + 1)}</span>
        {after}
      </span>
    </>
  );
}

/**
 * The place on the Place and program cell's first line, and the pencil (when there is one) after it, glued to the
 * place's last word so it never wraps onto a line of its own. Where the location is withheld, the place is followed
 * by "location hidden", and the pencil goes after that.
 */
function PlaceLine({ m, row, pencil }: { m: Messages; row: SampleRow; pencil: Child }) {
  if (pencil === null) return <PlaceCell m={m} row={row} />;
  const place = m.format.place([row.locality, row.county, row.state_province]);
  const hidden = m.listings.locationHidden;
  if (!row.location_withheld) {
    return place === "" ? (
      <span class="nowrap">
        <span class="inline-edit-text">
          <PlaceCell m={m} row={row} />
        </span>
        {pencil}
      </span>
    ) : (
      <GlueToLastWord text={place} after={pencil} />
    );
  }
  return place === "" ? (
    <span class="nowrap">
      <span class="inline-edit-text">
        <Absent label={hidden} spelled />
      </span>
      {pencil}
    </span>
  ) : (
    <>
      <span class="inline-edit-text">{place} · </span>
      <Meta>
        <GlueToLastWord text={hidden} after={pencil} />
      </Meta>
    </>
  );
}

/**
 * The first cell of a Samples row: Edit where the viewer may edit the sample, View otherwise (Peter, 2026-12-06).
 * Staff always see Edit: to the entry form where a sample entered in Beeline has no label on paper, else to the sample
 * page, where staff edit. Anyone else sees Edit by the rules the old links had: the entry form for staff, a
 * sample's collectors and its enterer (beeline-3vs.5), whatever an observation linked to it later says, and for an old
 * Beeline record with no observation to fix upstream, its collectors' own form (ADR 0004, beeline-2c3.8).
 */
function editTarget(row: SampleRow, admin: boolean): string | null {
  return row.entered && !row.printed && !row.labels_in_run && (admin || row.entered_by_me || (row.mine && !row.entered_settled))
    ? `/samples/${row.sample_id}/trap`
    : admin
      ? sampleHref(row.sample_id)
      : row.inat_observation_id === null && !row.entered && row.mine
        ? `/samples/${row.sample_id}/edit`
        : null;
}

function SampleAction({ m, row, admin }: { m: Messages; row: SampleRow; admin: boolean }) {
  const copy = m.listings.samples;
  const edit = editTarget(row, admin);
  return edit !== null ? (
    <LinkButton href={edit} variant="tonal" label={copy.editSample(row.sample_number)}>
      {copy.edit}
    </LinkButton>
  ) : (
    <LinkButton href={sampleHref(row.sample_id)} variant="outlined" label={copy.viewSample(row.sample_number)}>
      {copy.view}
    </LinkButton>
  );
}

/**
 * The Samples table: the one set of columns and cells the Samples listing and the front page both draw
 * (beeline-kkzd). `plainHeaders` draws the headings without their sort and filter menus, for a list that is fixed (a
 * menu there would act on /samples); `back` is where saving a place edit returns.
 */
export function SampleTable(props: {
  m: Messages;
  query: ListingQuery;
  page: Page<SampleRow>;
  atlases: readonly AtlasOption[];
  programs?: readonly AtlasOption[];
  admin: boolean;
  homeAtlas?: AtlasOption | null;
  path?: string;
  back?: string;
  plainHeaders?: boolean;
  /** Link an observation to its edit page on iNaturalist where this says so: the rows are there to be fixed, but only by the observer. */
  inatEdit?: (row: SampleRow) => boolean;
  /** The front page's: no Collectors column (the others are named under the number), the Edit button only where the collector may correct the sample, a finding's detail under the number, after "held back" not the reason the section is about. */
  dashboard?: {
    collectedWith: ReadonlyMap<number, readonly string[]>;
    /** What the section's finding says of one sample, drawn under its number. */
    detail: (sampleId: number) => Child;
    /** The rules the section is about: the held-back line does not name them again. */
    leaveOut: readonly string[];
    /** Added to the place editor's element ids, so a sample in two sections has each id once. */
    idSuffix: string;
  };
}) {
  const { m, query, page, atlases, admin, back } = props;
  const copy = m.listings.samples;
  const f = m.listings.filters;
  const path = props.path ?? "/samples";
  const col = { m, path, query, homeAtlasCode: props.homeAtlas?.code, area: page.area };
  const dashboard = props.dashboard;
  // The front page names the other collectors under the number, and has the button only for a sample its collector
  // may correct, by SampleAction's rule: where it would say View, the cell is empty instead.
  const hasButton = (r: SampleRow) => editTarget(r, admin) !== null;
  const shown = (c: CellColumn<SampleRow>) =>
    dashboard === undefined ||
    (c.label !== copy.colCollectors && (c.label !== copy.colActions || page.rows.some(hasButton)));
  const withHeaders = (columns: CellColumn<SampleRow>[]): CellColumn<SampleRow>[] =>
    (props.plainHeaders === true ? columns.map(({ menu: _menu, ...rest }) => rest) : columns).filter(shown);
  return (
    <DataTable
      stacked="samples"
      rows={page.rows}
      columns={withHeaders([
        // Read aloud, never drawn: the Edit or View button, first so a table wider than the window does not hide it.
        {
          label: copy.colActions,
          hidden: true,
          area: "actions",
          cellClass: "actions",
          cell: (row) => (dashboard !== undefined && !hasButton(row) ? null : <SampleAction m={m} row={row} admin={admin} />),
        },
        {
          ...column({ ...col, label: copy.colSample, sort: "number" }),
          // Text such as OBAS-00657, not a number, whatever the sort menu calls it.
          align: "code",
          area: "sample",
          cell: (row) => (
            <SampleCell m={m} row={row} inatEdit={props.inatEdit?.(row) ?? false} collectedWith={dashboard?.collectedWith.get(row.sample_id)} detail={dashboard?.detail(row.sample_id)} numberHref={dashboard === undefined ? undefined : sampleHref(row.sample_id)} />
          ),
        },
        {
          ...dateColumn({ ...col, label: copy.colDate }),
          align: "date",
          area: "date",
          cell: (row) => m.format.dateRange(row.date_start, row.date_end),
        },
        {
          ...collectorsColumn({ ...col, label: copy.colCollectors, atlases }),
          area: "collectors",
          cell: (row) => <CollectorNames m={m} collectors={page.collectors.get(row.sample_id) ?? []} link={admin} />,
        },
        {
          ...placeAndProgramColumn({ ...col, label: copy.colPlaceAndProgram, programs: props.programs ?? atlases, withOrders: true }),
          area: "place",
          cell: (row) => {
            // The route asks for the names (withTableCells); without them every program line would read "At large",
            // a claim about the sample, so absence is a programming error, not a cell.
            if (page.programNames === undefined) throw new Error("SampleListing needs page.programNames (listSamples withTableCells)");
            const pencil = placeEditable(row, admin) ? (
              <PlaceEdit
                m={m}
                sampleId={row.sample_id}
                sampleNumber={row.sample_number}
                locality={row.locality}
                county={row.county}
                stateProvince={row.state_province}
                observed={row.inat_observation_id === null ? null : row.observed_locality}
                suggestions={parseLocalityChoices(row.locality_choices)}
                free={admin || row.entered}
                printed={row.printed}
                back={back ?? listingHref(path, query)}
                popover
                idSuffix={dashboard?.idSuffix}
              />
            ) : null;
            return (
              <>
                <div>
                  <PlaceLine m={m} row={row} pencil={pencil} />
                </div>
                <div>{page.programNames.get(row.sample_id) ?? m.listings.scope.outside}</div>
              </>
            );
          },
        },
        { ...hostColumn({ ...col, label: copy.colHost }), area: "host", cell: (row) => <HostCell m={m} row={row} /> },
        // Two values, so a filter and no order: sorting would only
        // put one kind first, which the filter does better.
        {
          ...column({
            ...col,
            label: copy.colMethod,
            sort: null,
            fields: ["kind"],
            controls: (
              <SegmentedField
                name="kind"
                label={f.method}
                value={query.kind}
                options={[
                  ["any", f.methodAny],
                  ["net", f.methodNet],
                  ["trap", f.methodTrap],
                ]}
              />
            ),
          }),
          area: "method",
          cell: (row) => (row.kind === "trap" ? f.methodTrap : f.methodNet),
        },
        // A taxon name only ever matches something already determined,
        // so the gap needs its own control rather than a magic word in
        // the box. On samples both are about the sample's specimens.
        {
          ...column({
            ...col,
            label: copy.colSpecimens,
            sort: "specimens",
            fields: ["taxon", "taxonRank", "det", "labels", "ecdysis", "qc", "flag"],
            controls: (
              <>
                <TaxonFilterField id="taxon" name="taxon" rankName="taxon_rank" label={f.taxon} text={query.taxon} pickedRank={query.taxonRank} hint={f.taxonHint} />
                <DetSelect m={m} query={query} />
                <SegmentedField
                  name="labels"
                  label={f.labels}
                  value={query.labels}
                  hint={f.labelsWaitingHint}
                  options={[
                    ["any", f.labelsAny],
                    ["waiting", f.labelsWaiting],
                    ["printed", f.labelsPrinted],
                  ]}
                />
                <EcdysisSelect m={m} query={query} />
                <SelectField
                  id="qc"
                  name="qc"
                  label={f.qc}
                  value={query.qc}
                  options={[
                    ["any", f.qcAny],
                    ["flagged", f.qcFlagged],
                    ["blocking", f.qcBlocking],
                    ["warning", f.qcWarning],
                    ["clean", f.qcClean],
                    ["locality", f.qcLocality],
                  ]}
                />
                {/* One kind of flag, named as the flag's short name is on the sample page (beeline-ik0d). */}
                <SelectField
                  id="flag"
                  name="flag"
                  label={f.flagKind}
                  value={query.flag}
                  options={[
                    ["", f.flagKindAny],
                    ...QC_RULE_NAMES.map((rule) => [rule, m.listings.status.flag[rule]] as const).sort(([, a], [, b]) =>
                      a.localeCompare(b),
                    ),
                  ]}
                />
              </>
            ),
          }),
          // "N specimens" first, against the right edge, linking to those specimens once one has a label on paper,
          // then one line per stage (SpecimensCell). The flags' two filters are in this menu, since the cell
          // says what holds labels back and the Flags column is gone (beeline-8jj2.4).
          align: "number",
          area: "specimens",
          cell: (row) => (
            <SpecimensCell
              m={m}
              row={row}
              stages={page.stages?.get(row.sample_id)}
              flags={page.findings?.get(row.sample_id) ?? []}
              query={query}
              leaveOut={dashboard?.leaveOut}
            />
          ),
        },
      ])}
    />
  );
}

export function SampleListing(props: ListingProps<SampleRow> & { mayEnterTrapSamples?: boolean }) {
  const { m, query, page, atlases, admin } = props;
  const copy = m.listings.samples;
  const f = m.listings.filters;
  const path = "/samples";
  const col = { m, path, query, homeAtlasCode: props.homeAtlas?.code, area: page.area };
  const pills = activeFilters(m, path, query, props.programs ?? atlases, props.homeAtlas ?? null, page.area, page.sample);
  return (
    <>
      <PageHeader
        title={copy.heading}
        intro={<Intro copy={copy.intro} href="/specimens" />}
        lede={<Lede m={m} path={path} copy={copy} query={query} atlases={props.programs ?? atlases} pills={pills} />}
      />
      <Toolbar path={path} props={props} />
      {/* Staff alone upload an edited samples file for now (staff_only_samples). */}
      <ListingActions m={m} copy={copy} path={path} query={query} total={page.total} staff={admin} upload={admin}>
        {props.mayEnterTrapSamples && (
          <LinkButton href="/trap-samples/new" variant="tonal">
            {m.trapSample.enterLink}
          </LinkButton>
        )}
      </ListingActions>
      {page.rows.length === 0 ? (
        <EmptyState heading={copy.emptyHeading}>{isFiltered(query) ? copy.emptyFiltered : copy.emptyMine}</EmptyState>
      ) : (
        <>
          <SampleTable m={m} query={query} page={page} atlases={atlases} programs={props.programs} admin={admin} homeAtlas={props.homeAtlas} />
          <ListingPager m={m} path={path} query={query} total={page.total} />
        </>
      )}
    </>
  );
}

/** The form the specimens listing's tick boxes belong to (beeline-1kb.23). */
const BULK_FORM = "reprint-bulk";

/**
 * What a reader can do to many rows at once, offered before any row is
 * ticked (beeline-1kb.23, Peter 2026-10-31: bulk actions are chosen first).
 * Each is a button naming the action; pressing it puts the listing in that
 * action's mode, in the URL. Only staff have one so far: marking labels for
 * reprint. A volunteer's counterpart is a ticket (beeline-l7ui) and will
 * join this row when tickets exist.
 */
function BulkActions({ m, path, query }: { m: Messages; path: string; query: ListingQuery }) {
  const b = m.listings.specimens.bulk;
  return (
    <LinkButton href={listingHref(path, query, { act: "reprint" })} variant="tonal">
      {b.start}
    </LinkButton>
  );
}

/**
 * The reprint action's mode, above the table: what it is for, and the way
 * out. Leaving keeps the ticks for this tab, so coming back resumes; the bar
 * below has Untick all.
 */
function BulkModeNote({ m, path, query }: { m: Messages; path: string; query: ListingQuery }) {
  const b = m.listings.specimens.bulk;
  return (
    <Callout>
      <strong>{b.modeHeading}</strong> {b.modeIntro}{" "}
      <a href={listingHref(path, query, { act: "" })}>{b.leave}</a>
    </Callout>
  );
}

/**
 * Marking the ticked specimens for reprint: the bar under the table, held at
 * the foot of the window, which the tick boxes in the rows belong to by their
 * `form` attribute. Shown for as long as the mode is on, so what ticking is
 * for is said before anything is ticked. Without scripting it marks what is
 * ticked on this page; the bulk-select island keeps ticks across pages and
 * filters, counts them, and holds the button until something is ticked.
 */
function BulkReprint({ m, back, owner }: { m: Messages; back: string; owner: string }) {
  const b = m.listings.specimens.bulk;
  return (
    <form
      id={BULK_FORM}
      method="post"
      action="/specimens/reprint/decide"
      class="card bulk-bar"
      data-bulk="reprint"
      data-bulk-owner={owner}
      data-count-none={b.countNone}
      data-count-one={b.countOne}
      data-count-other={b.countOther}
    >
      <input type="hidden" name="back" value={back} />
      {/* One row, so the bar covers as few of the rows being ticked as it can. */}
      <div class="bulk-fields">
        <strong data-bulk-count=""></strong>
        <Button>{b.continue}</Button>
        <button type="button" class="outlined" data-bulk-clear="" hidden>
          {b.clear}
        </button>
      </div>
      <Meta block>{b.hint}</Meta>
    </form>
  );
}

/**
 * One line of the Determination cell: the name, then the determiner and the date in parentheses in the quiet style,
 * or the words saying there is none. A prefix only a screen reader (and a test) sees says which line it is. A date
 * known to the month or the year is written as the specimen page writes it (`datePrecise`).
 */
function DeterminationLine({ m, det, prefix, missing }: { m: Messages; det: ListedDetermination | null; prefix: string; missing: string }) {
  if (det === null) {
    return (
      <div>
        <span class="visually-hidden">{prefix}</span> <Absent label={missing} spelled quiet />
      </div>
    );
  }
  const when = det.determined_on === null ? null : m.format.datePrecise(det.determined_on, det.determined_on_precision);
  const who = [det.determiner, when].filter((x): x is string => x !== null && x !== "");
  return (
    <div>
      <span class="visually-hidden">{prefix}</span> <TaxonName rank={det.rank} scientificName={det.scientific_name} qualifier={det.qualifier ?? undefined} />
      {who.length > 0 && (
        <>
          {" "}
          <Quiet>({who.join(", ")})</Quiet>
        </>
      )}
    </div>
  );
}

/**
 * The collectors of one sample as short names in the catalog's list punctuation. Each carries the full name and the
 * program the person belongs to as hover text (`collectorTitle`); a name is a link to the person's page only for
 * staff (`link`, the listing's `admin`, which is off while staff view as a volunteer), since that page is staff's.
 * The address is the person's id, which /people takes as it takes a login: the listing does not read logins.
 */
function CollectorNames({ m, collectors, link }: { m: Messages; collectors: readonly ListedCollector[]; link: boolean }) {
  // The parts are the catalog's own list punctuation (literals) and one element per name, in order, as the record page does.
  let i = 0;
  return (
    <>
      {m.format.listParts(collectors.map((c) => c.label)).map((part) => {
        if (part.type === "literal") return part.value;
        const who = collectors[i++]!;
        const title = m.listings.specimens.collectorTitle(who.display, who.program_abbreviation ?? null);
        return link && who.person_id !== undefined ? (
          <a href={`/people/${encodeURIComponent(personHandle({ person_id: who.person_id, login: null }))}`} title={title}>
            {part.value}
          </a>
        ) : (
          <span title={title}>{part.value}</span>
        );
      })}
    </>
  );
}

/**
 * The Field number cell (beeline-wpqm.5): the number as a link to the specimen, and under it the label's own date
 * line as a link to the sample, with "reprint requested" after it. A specimen with no number says why in words.
 */
function FieldNumberCell({ m, row, line, marking }: { m: Messages; row: SpecimenRow; line: string | undefined; marking: boolean }) {
  const copy = m.listings.specimens;
  // The route always asks for the lines (withTableCells); a page without them would print empty links, so absence is
  // a programming error, not a cell.
  if (line === undefined) throw new Error("SpecimenListing needs page.labelLines (listSpecimens withTableCells)");
  return (
    <>
      {row.field_number !== null ? (
        <a href={specimenHref(row.specimen_id)} data-record-number={specimenHref(row.specimen_id)}>
          {row.field_number}
        </a>
      ) : (
        <a href={specimenHref(row.specimen_id)} class="fn-words" data-record-number={specimenHref(row.specimen_id)}>
          {row.awaiting_number ? copy.awaitingNumber : copy.noFieldNumber}
        </a>
      )}
      <p class="fn-label">
        <a href={sampleHref(row.sample_id)}>
          <span class="visually-hidden">{copy.sampleLabelPrefix}</span>
          {line}
        </a>
        {/* While marking, the tick column already says so. */}
        {row.reprint_requested && !marking && (
          <>
            {" "}
            <span class="fn-note">· {copy.reprintRequested}</span>
          </>
        )}
      </p>
    </>
  );
}

export function SpecimenListing(
  props: ListingProps<SpecimenRow> & {
    /** Who is signed in, which keys the island's stored ticks: a tab outlives a sign-out. */
    bulkOwner?: string;
  },
) {
  const { m, query, page, atlases, admin, bulkOwner = "" } = props;
  const copy = m.listings.specimens;
  const f = m.listings.filters;
  const path = "/specimens";
  const col = { m, path, query, homeAtlasCode: props.homeAtlas?.code, area: page.area };
  const pills = activeFilters(m, path, query, props.programs ?? atlases, props.homeAtlas ?? null, page.area, page.sample);
  // The reprint action's mode (query.act, cleared by the route for anyone
  // but staff): a tick column, whose heading box ticks every row on the page
  // that can be marked and is drawn hidden for the island to reveal.
  const marking = query.act === "reprint";
  const tickColumn = (
    <input type="checkbox" data-bulk-page="" aria-label={copy.bulk.tickPage} hidden />
  );
  return (
    <>
      <PageHeader
        title={copy.heading}
        intro={<Intro copy={copy.intro} href="/samples" />}
        lede={<Lede m={m} path={path} copy={copy} query={query} atlases={props.programs ?? atlases} pills={pills} identify={copy.identify} />}
      />
      <Toolbar path={path} props={props} quick />
      {/* Immediately above the table, since they act on its rows (Peter, 2026-10-31). While an action is chosen its
          note takes the Mark button's place. */}
      <ListingActions m={m} copy={copy} path={path} query={query} total={page.total} staff={admin} marking={marking} upload>
        {marking ? <BulkModeNote m={m} path={path} query={query} /> : admin && <BulkActions m={m} path={path} query={query} />}
      </ListingActions>
      {page.rows.length === 0 ? (
        <EmptyState heading={copy.emptyHeading}>{isFiltered(query) ? copy.emptyFiltered : copy.emptyMine}</EmptyState>
      ) : (
        <>
          <DataTable
            stacked="specimens"
            rows={page.rows}
            columns={[
              ...(marking
                ? [
                    {
                      label: copy.bulk.tickPage,
                      heading: tickColumn,
                      area: "tick",
                      cell: (row: SpecimenRow) =>
                        // A row the action cannot take says why, instead of a
                        // box that would only be refused after pressing.
                        row.reprint_blocker === null ? (
                          <input
                            type="checkbox"
                            name="specimen"
                            value={String(row.specimen_id)}
                            form={BULK_FORM}
                            data-bulk-row=""
                            aria-label={copy.bulk.tickOne(row.field_number ?? String(row.specimen_number))}
                          />
                        ) : (
                          <Meta>{copy.bulk.blocker[row.reprint_blocker]}</Meta>
                        ),
                    },
                  ]
                : []),
              // The number is what the label carries, so whether it is on
              // paper yet is asked here (beeline-3v33).
              {
                ...column({
                  ...col,
                  label: copy.colFieldNumber,
                  sort: "field",
                  fields: ["labels", "ecdysis"],
                  controls: (
                    <>
                      <SegmentedField
                        name="labels"
                        label={f.labels}
                        value={query.labels}
                        options={[
                          ["any", f.labelsAny],
                          ["waiting", f.labelWaiting],
                          ["printed", f.labelPrinted],
                        ]}
                      />
                      <EcdysisSelect m={m} query={query} />
                    </>
                  ),
                }),
                align: "code",
                area: "number",
                cell: (row) => <FieldNumberCell m={m} row={row} line={page.labelLines?.get(row.specimen_id)} marking={marking} />,
              },
              {
                ...dateColumn({ ...col, label: copy.colDate }),
                align: "date",
                area: "date",
                cell: (row) => m.format.date(row.date_start),
              },
              {
                ...collectorsColumn({ ...col, label: copy.colCollectors, atlases, noOrder: true }),
                area: "collectors",
                cell: (row) => <CollectorNames m={m} collectors={page.collectors.get(row.sample_id) ?? []} link={admin} />,
              },
              {
                ...placeAndProgramColumn({ ...col, label: copy.colPlaceAndProgram, programs: props.programs ?? atlases }),
                area: "place",
                cell: (row) => {
                  // The route always asks for the names (withTableCells); without them every program line would read
                  // "At large", a claim about the sample, so absence is a programming error, not a cell.
                  if (page.programNames === undefined) throw new Error("SpecimenListing needs page.programNames (listSpecimens withTableCells)");
                  return (
                    <>
                      <div>
                        <PlaceCell m={m} row={row} />
                      </div>
                      <div>{page.programNames.get(row.sample_id) ?? m.listings.scope.outside}</div>
                    </>
                  );
                },
              },
              { ...hostColumn({ ...col, label: copy.colHost, noOrder: true }), area: "host", cell: (row) => <HostCell m={m} row={row} /> },
              // One column for the specimen's two lines, the newest volunteer determination and the newest
              // expert one (beeline-wpqm.7). The taxon filter is about *this* specimen's name of record, not its
              // sample's, which is the expert's where there is one (schema/110). The order is how recently the
              // expert determination changed: what came back from the taxonomist this winter.
              {
                ...column({
                  ...col,
                  label: copy.colDetermination,
                  sort: "determined",
                  onlyOrder: { label: copy.sortRecentlyDetermined, hint: copy.sortRecentlyDeterminedHint },
                  fields: ["taxon", "taxonRank", "det", "genus"],
                  controls: (
                    <>
                      <TaxonFilterField id="taxon" name="taxon" rankName="taxon_rank" label={f.taxon} text={query.taxon} pickedRank={query.taxonRank} hint={f.taxonHint} />
                      <DetSelect m={m} query={query} />
                      <SegmentedField
                        name="genus_agreement"
                        label={f.genus}
                        value={query.genus}
                        hint={f.genusHint}
                        options={[
                          ["any", f.genusAny],
                          ["agreed", f.genusAgreed],
                          ["disagreed", f.genusDisagreed],
                        ]}
                      />
                    </>
                  ),
                }),
                area: "determination",
                cell: (row) => {
                  // The route always asks for them (withDeterminations); a page without them would claim every
                  // specimen has no determination, so absence is a programming error, not a cell.
                  if (page.determinations === undefined) throw new Error("SpecimenListing needs page.determinations (listSpecimens withDeterminations)");
                  const lines = page.determinations.get(row.specimen_id);
                  return (
                    <>
                      <DeterminationLine m={m} det={lines?.volunteer ?? null} prefix={copy.volunteerPrefix} missing={copy.noVolunteerDetermination} />
                      <DeterminationLine m={m} det={lines?.expert ?? null} prefix={copy.expertPrefix} missing={copy.noExpertDetermination} />
                    </>
                  );
                },
              },
            ]}
          />
          <ListingPager m={m} path={path} query={query} total={page.total} />
        </>
      )}
      {/* Drawn on an empty listing too: ticks kept from other pages can
          still be marked or cleared from a filter that matches nothing. */}
      {marking && <BulkReprint m={m} back={listingHref(path, query)} owner={bulkOwner} />}
    </>
  );
}
