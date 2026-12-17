import type { Messages } from "../messages/index.js";
import {
  applyRegistrationsQuery,
  belongsAtlases,
  registrationsHref,
  registrationsParams,
  type RegistrantSuggestion,
  type RegistrationReason,
  type RegistrationsListing,
  type RegistrationsQuery,
  type UndecidedCollector,
  type UnplacedRegistrant,
} from "../registrations.js";
import {
  Absent,
  Button,
  type CellColumn,
  Callout,
  Chip,
  DataTable,
  EmptyState,
  FilterPills,
  Meta,
  PageHeader,
  SelectField,
  TextField,
} from "./components/index.js";
import { PeopleTabs } from "./people-tabs.js";
import { menuColumn } from "./listings.js";

/**
 * Registrations in Ideal Logic (beeline-w8ab.2): the collectors nobody has
 * said a registration for, with the registrants that might be theirs, and the
 * registrants nobody is linked to. Nothing here is an address or an email
 * address; Beeline holds neither.
 */

const reasonText = (m: Messages, r: RegistrationReason) =>
  r === "full_name"
    ? m.registrations.reasonFullName
    : r === "family_name"
      ? m.registrations.reasonFamilyName
      : m.registrations.reasonHandle;

function Atlases({ m, atlases }: { m: Messages; atlases: readonly string[] }) {
  return atlases.length === 0 ? <Absent label={m.registrations.noAtlas} /> : <>{atlases.join(", ")}</>;
}

function Handle({ m, handle }: { m: Messages; handle: string | null }) {
  return handle === null ? <Absent label={m.registrations.noHandle} /> : <code>{handle}</code>;
}

function Program({ m, c }: { m: Messages; c: UndecidedCollector }) {
  if (c.membership === null) return <Absent label={m.registrations.notRecorded} />;
  if (c.membership === "program") return <>{m.registrations.programShort}</>;
  return <>{c.atlas_abbreviation}</>;
}

/** What the page is showing, carried by every decision's form so the view is still there after it. */
function View({ query }: { query: RegistrationsQuery }) {
  const qs = registrationsParams(query).toString();
  return qs === "" ? null : <input type="hidden" name="view" value={qs} />;
}

function Suggestion({ m, c, s, query }: { m: Messages; c: UndecidedCollector; s: RegistrantSuggestion; query: RegistrationsQuery }) {
  const r = m.registrations;
  const registrant = `${s.given_name} ${s.family_name}`;
  return (
    <div class="suggestion">
      <form method="post" action={`/registrations/${c.person_id}/link`} class="row">
        <input type="hidden" name="ideal_logic_id" value={s.ideal_logic_id} />
        <View query={query} />
        <strong>{registrant}</strong>
        <Button variant="tonal">
          {r.link}
          <span class="visually-hidden"> {r.linkTo(c.display_name, registrant)}</span>
        </Button>
      </form>
      <Meta block>
        {r.colAtlases}: <Atlases m={m} atlases={s.atlases} /> · {r.colHandle}: <Handle m={m} handle={s.inat_handle} /> ·{" "}
        <small>
          {r.idealLogicId} <code>{s.ideal_logic_id}</code>
        </small>
      </Meta>
      {s.reasons.map((x) => (
        <Meta block>{reasonText(m, x)}</Meta>
      ))}
      {s.linked_to.length > 0 && <Chip tone="warning">{r.alsoLinkedTo(m.format.list(s.linked_to))}</Chip>}
    </div>
  );
}

/** The Belongs to filter's choices, from the people on the unfiltered list. */
function belongsOptions(m: Messages, all: readonly UndecidedCollector[]): Array<readonly [string, string]> {
  const r = m.registrations;
  return [
    ["", r.belongsAll],
    ...belongsAtlases(all).map((a) => [`atlas:${a}`, a] as const),
    ["program", r.belongsProgram],
    ["none", r.belongsNone],
  ];
}

function belongsName(m: Messages, key: string): string {
  const r = m.registrations;
  return key === "program" ? r.belongsProgram : key === "none" ? r.belongsNone : key.replace(/^atlas:/, "");
}

function collectorColumns(m: Messages, query: RegistrationsQuery, all: readonly UndecidedCollector[]): CellColumn<UndecidedCollector>[] {
  const r = m.registrations;
  return [
    {
      label: r.colPerson,
      cell: (c) => (
        <>
          <a href={`/people/${c.person_id}`}>{c.display_name}</a>
          {c.waiting > 0 && (
            <>
              {" "}
              <Chip tone="warning">{r.labelsWaiting}</Chip>
            </>
          )}
          {c.waiting === 0 && c.in_unmailed_run > 0 && (
            <>
              {" "}
              <Chip>{r.labelsInRun}</Chip>
            </>
          )}
        </>
      ),
    },
    { label: r.colLogin, cell: (c) => (c.login === null ? <Absent label={r.noLogin} /> : <code>@{c.login}</code>) },
    {
      ...menuColumn({
        m,
        label: r.colProgram,
        kind: "text",
        sort: null,
        filtered: query.belongs !== null,
        filter: {
          action: "/registrations",
          params: registrationsParams(query),
          fields: ["belongs"],
          applyLabel: m.listings.filters.apply,
          controls: (
            <SelectField id="belongs" name="belongs" label={r.belongsLabel} value={query.belongs ?? ""} options={belongsOptions(m, all)} />
          ),
        },
      }),
      cell: (c) => <Program m={m} c={c} />,
    },
    { label: r.colSamples, align: "number", cell: (c) => m.format.number(c.samples) },
    {
      ...menuColumn({
        m,
        label: r.colLastCollected,
        kind: "date",
        sort: {
          current: query.sort === "last" ? query.dir : null,
          href: (dir) => registrationsHref(query, { sort: "last", dir }),
        },
        filter: null,
      }),
      align: "date",
      cell: (c) => (c.last_collected === null ? <Absent label={r.noDate} /> : m.format.date(c.last_collected)),
    },
    {
      label: r.colSuggested,
      cell: (c) => (
        <>
          {c.suggestions.length === 0 ? (
            <Absent label={r.noSuggestion} />
          ) : (
            c.suggestions.map((s) => <Suggestion m={m} c={c} s={s} query={query} />)
          )}
          <details>
            <summary>{r.byId}</summary>
            <form method="post" action={`/registrations/${c.person_id}/link`} class="form-column">
              <View query={query} />
              <TextField
                id={`id-${c.person_id}`}
                name="ideal_logic_id"
                label={r.byIdLabel(c.display_name)}
                hint={r.byIdHint}
              />
              <p class="row">
                <Button variant="outlined">{r.link}</Button>
              </p>
            </form>
          </details>
        </>
      ),
    },
    {
      label: "",
      cellClass: "actions",
      cell: (c) => (
        <form method="post" action={`/registrations/${c.person_id}/none`}>
          <View query={query} />
          <Button variant="outlined">
            {r.none}
            <span class="visually-hidden"> {r.noneFor(c.display_name)}</span>
          </Button>
        </form>
      ),
    },
  ];
}

function registrantColumns(m: Messages): CellColumn<UnplacedRegistrant>[] {
  const r = m.registrations;
  return [
    {
      label: r.colName,
      cell: (x) => (
        <>
          {x.given_name} {x.family_name} <Meta>{r.idealLogicId} </Meta>
          <small>
            <code>{x.ideal_logic_id}</code>
          </small>
        </>
      ),
    },
    { label: r.colAtlases, cell: (x) => <Atlases m={m} atlases={x.atlases} /> },
    {
      label: r.colHandle,
      cell: (x) =>
        x.inat_handle === null ? (
          <Handle m={m} handle={null} />
        ) : x.unclaimed_user_id === null ? (
          <code>{x.inat_handle}</code>
        ) : (
          <a href={`/unclaimed/${x.unclaimed_user_id}`} title={r.openObserver(x.inat_handle)}>
            <code>{x.inat_handle}</code>
          </a>
        ),
    },
    { label: r.colFirstSeen, align: "date", cell: (x) => m.format.date(x.first_seen_at) },
  ];
}

export function RegistrationsPage({
  m,
  listing,
  notice,
  problem,
  query,
}: {
  m: Messages;
  listing: RegistrationsListing;
  /** The filter and order in the address. */
  query: RegistrationsQuery;
  /** What the last decision did, as a sentence. */
  notice?: string;
  /** Why a decision was refused. */
  problem?: string;
}) {
  const r = m.registrations;
  const shown = applyRegistrationsQuery(listing.collectors, query);
  const filtered = query.belongs !== null;
  // Fragments, not sections: only a table that is a direct child of the page
  // gets the full-bleed width (main > .table-scroll), as on /specimens.
  return (
    <>
      <PageHeader title={r.heading} lede={r.intro} />
      <PeopleTabs m={m} current="registrations" />
      {problem !== undefined && <Callout tone="blocking">{r.problem(problem)}</Callout>}
      {notice !== undefined && <Callout tone="success">{notice}</Callout>}

      <h2 id="collectors">
        {filtered ? r.collectorsHeadingFiltered(shown.length, listing.collectors.length) : r.collectorsHeading(listing.collectors.length)}
      </h2>
      <Meta block>{r.collectorsHint}</Meta>
      <Meta block>{r.noneHint}</Meta>
      <FilterPills
        filters={
          query.belongs === null
            ? []
            : [{ label: r.colProgram, value: belongsName(m, query.belongs), clearHref: registrationsHref(query, { belongs: null }) }]
        }
        clearAllHref={null}
        clearAllLabel={r.clearFilter}
        groupLabel={r.filtersInForce}
        removeLabel={r.removeFilter}
      />
      {listing.collectors.length === 0 ? (
        <EmptyState heading={r.collectorsEmptyHeading}>{r.collectorsEmpty}</EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState heading={r.filteredEmptyHeading}>
          {r.filteredEmpty} <a href={registrationsHref(query, { belongs: null })}>{r.clearFilter}</a>
        </EmptyState>
      ) : (
        <DataTable rows={shown} columns={collectorColumns(m, query, listing.collectors)} />
      )}

      <h2 id="registrants">{r.registrantsHeading(listing.registrants.length)}</h2>
      <Meta block>{r.registrantsHint}</Meta>
      {listing.registrants.length === 0 ? (
        <EmptyState heading={r.registrantsEmptyHeading}>{r.registrantsEmpty}</EmptyState>
      ) : (
        <DataTable rows={listing.registrants} columns={registrantColumns(m)} />
      )}
    </>
  );
}
