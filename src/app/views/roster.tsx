import { PROGRAM_MEMBERSHIP } from "../../model.js";
import type { Messages } from "../messages/index.js";
import type { AtlasOption } from "../listings.js";
import {
  LEAD_OFF,
  LEAD_SOME,
  MEMBER_ANY,
  MEMBER_UNRECORDED,
  isRosterFiltered,
  personHandle,
  ROSTER,
  rosterHref,
  rosterParams,
  type BindingVerdict,
  type LinkedChange,
  type PersonDetail,
  type ProgramOption,
  type RosterPage,
  type RosterRow,
  type RosterQuery,
  type RosterSort,
  ROSTER_SORT_DEFS,
} from "../roster.js";
import type { PersonChange } from "../../person-change.js";
import { orcidUrl } from "../../orcid.js";
import type { Child } from "hono/jsx";
import type { KeyListing } from "../api-keys.js";
import type { PersonRegistration } from "../registrations.js";
import { EXPERT_REASON_MAX, type ExpertStanding } from "../../expert-determiners.js";
import type { TrapSamplingStanding } from "../../trap-sampling.js";
import { KeysTable } from "./keys.js";
import { PeopleTabs } from "./people-tabs.js";
import {
  Absent,
  AtlasMark,
  Button,
  Callout,
  Card,
  CheckboxField,
  Chip,
  DataTable,
  DetailList,
  EmptyState,
  FilterPills,
  Meta,
  OrAbsent,
  PageHeader,
  Pager,
  SearchForm,
  SelectField,
  TaxonFilterField,
  TextField,
  type FilterPill,
  type TableColumn,
} from "./components/index.js";
import { menuColumn } from "./listings.js";

/**
 * The roster. Two screens: everyone, and one person.
 *
 * A listing of people, so it reads as one: name, account, how much they
 * collected, where they belong. The account promotion picked can still be
 * wrong — that is what went unnoticed in beeline-eft — so a row that is wrong
 * says so, in the account cell, where the doubt actually is. A row that is
 * fine says nothing, because a column of reassurances is a column about the
 * checking rather than about the people, and the checking ends at cutover.
 *
 * The one person screen is where that work is done, so it explains itself
 * there at length.
 */

/**
 * What the "Belongs to" cell says. Three answers, not two: an atlas code, the
 * program itself for someone who belongs to no member atlas, and a dash for
 * the people nobody has been asked about yet (beeline-lcl). The column is
 * narrow and already says what it is asking, so the program's answer is one
 * word here and spelled out on the person's own page.
 */
const membershipCell = (m: Messages, row: { membership: string | null; atlas_abbreviation: string | null }) =>
  row.membership === null ? (
    // Most of the column, so a dash; read aloud in the words the filter
    // already uses for the same state.
    <Absent label={m.people.memberUnrecorded} />
  ) : row.membership === PROGRAM_MEMBERSHIP ? (
    <>{m.people.membershipProgramShort}</>
  ) : (
    <OrAbsent value={row.atlas_abbreviation} label={m.absence.notRecorded} />
  );

type Judged = {
  verdict: BindingVerdict;
  bound_records: number | null;
  top_login: string | null;
  top_records: number | null;
  top_holder: string | null;
};

/** What person_mailing_instruction says of a person whose labels are not mailed. */
export interface MailingNow {
  instruction: "mail" | "keep_in_lab";
  decided_by: string;
  decided_at: Date;
}

/** A date, or the dash that means it never happened. */
const when = (m: Messages, d: Date | string | null) =>
  d === null ? <Absent label={m.people.never} /> : <>{m.format.date(d)}</>;

/**
 * Last seen, printed as the kind of evidence it is. A visit is a request they
 * made; a sign-in is only that, and since iNat tokens never expire it can be
 * months behind somebody who has been here every week. The two used to print
 * as one date, so a person whose sessions had been destroyed read exactly like
 * one who had really stopped coming (beeline-dji). Said only when it is the
 * weak one — the strong answer needs no qualifier.
 */
const lastSeen = (m: Messages, row: Pick<RosterRow, "last_visit" | "last_login">) =>
  row.last_visit !== null ? (
    <>{m.format.day(row.last_visit)}</>
  ) : row.last_login !== null ? (
    <>
      {m.format.day(row.last_login)} <Meta>{m.people.lastSeenSignInOnly}</Meta>
    </>
  ) : (
    <Absent label={m.people.never} />
  );

/**
 * The short form, for a row: the two verdicts that mean something is wrong,
 * and nothing at all for the three that do not. 'unbound' is silent here
 * because the account cell already reads "No account", which says it.
 */
function wrongChip(m: Messages, verdict: BindingVerdict) {
  const p = m.people;
  if (verdict === "outweighed") return <Chip tone="blocking">{p.accountLooksWrong}</Chip>;
  if (verdict === "unattested") return <Chip tone="warning">{p.accountNotInRecords}</Chip>;
  return null;
}

/** The long form, for the one screen where somebody acts on it. */
function accountWhy(m: Messages, row: Judged): string | null {
  const w = m.people.accountWhy;
  switch (row.verdict) {
    case "supported":
      return w.supported(row.bound_records ?? 0);
    case "outweighed":
      return w.outweighed(row.bound_records ?? 0, row.top_login ?? "", row.top_records ?? 0);
    case "unattested":
      return w.unattested;
    case "unbound":
      // "No account" is the fact; whose account their records point at is the
      // reason, and without it the row reads as an oversight rather than as a
      // household sharing a login.
      return row.top_login !== null && row.top_holder !== null
        ? w.unboundHeldBy(row.top_records ?? 0, row.top_login, row.top_holder)
        : w.unbound;
    default:
      // Nothing to weigh, so nothing to say. Saying "no legacy records" told
      // the reader about our bookkeeping, not about the person.
      return null;
  }
}

/**
 * A value as the change log holds it — a string, empty for absent — in the
 * words this screen uses everywhere else. Only the three fields whose stored
 * form is a code rather than a name need translating; the rest are already
 * what a person typed.
 */
function changeValue(m: Messages, field: PersonChange["field"], value: string) {
  const h = m.people.history;
  if (value === "") return <Meta>{field === "membership" ? h.membershipNone : h.blank}</Meta>;
  if (field === "admin") return <>{value === "yes" ? h.admin.yes : h.admin.no}</>;
  if (field === "membership" && value === PROGRAM_MEMBERSHIP) return <>{m.people.membershipProgram}</>;
  return <code>{value}</code>;
}

/** What happened, in one cell (see the catalog's `set` on why three forms). */
function changeCell(m: Messages, row: PersonChange) {
  const h = m.people.history;
  const from = changeValue(m, row.field, row.old_value);
  const to = changeValue(m, row.field, row.new_value);
  if (row.old_value === "") return <>{h.set} {to}</>;
  if (row.new_value === "") return <>{h.cleared} {from}</>;
  return (
    <>
      {from} → {to}
    </>
  );
}

/**
 * Who did it. A login is a person; anything else is a pass over the store
 * that found a difference, and says so rather than borrowing a name.
 */
function whoCell(m: Messages, row: PersonChange) {
  const h = m.people.history;
  return (
    <>
      {row.author === "" ? <Meta>{h.source[row.source]}</Meta> : <code>{row.author}</code>}
      {row.reason !== "" && <Meta block>{row.reason}</Meta>}
    </>
  );
}

/**
 * The newest entries across everybody, on the roster. The count is small
 * because this answers "has anything happened lately"; one person's whole
 * story is on their own page.
 */
function RecentChanges({ m, changes }: { m: Messages; changes: readonly LinkedChange[] }) {
  const h = m.people.history;
  if (changes.length === 0) return null;
  return (
    <Card>
      <h2>{h.recentHeading}</h2>
      <Meta block>{h.recentHint}</Meta>
      <DataTable
        rows={changes}
        columns={[
          { label: h.colWhen, align: "date", cell: (row) => m.format.dateTime(new Date(row.at)) },
          {
            label: h.colPerson,
            cell: (row) =>
              row.handle === null ? (
                <>
                  {row.current_name ?? row.person_ref} <Meta block>{h.personGone}</Meta>
                </>
              ) : (
                <a href={`/people/${encodeURIComponent(row.handle)}`}>{row.current_name}</a>
              ),
          },
          { label: h.colWhat, cell: (row) => h.field[row.field] },
          { label: h.colChange, cell: (row) => changeCell(m, row) },
          { label: h.colWho, cell: (row) => whoCell(m, row) },
        ]}
      />
    </Card>
  );
}

/**
 * What the roster says about one of its columns; the table draws it. The
 * same shape as the record listings' columns (views/listings.tsx), through
 * the same library component, which is the point — this page used to be
 * unlike them (Peter, 2026-09-16).
 */
function column({
  m,
  query,
  label,
  sort,
  fields = [],
  controls,
}: {
  m: Messages;
  query: RosterQuery;
  label: string;
  sort: RosterSort | null;
  fields?: ReadonlyArray<keyof RosterQuery>;
  controls?: Child;
}): TableColumn {
  return menuColumn({
    m,
    label,
    kind: sort === null ? "text" : ROSTER_SORT_DEFS[sort].kind,
    sort:
      sort === null
        ? null
        : {
            current: query.sort === sort ? query.dir : null,
            href: (dir) => rosterHref(query, { sort, dir, page: 1 }),
          },
    filter:
      fields.length === 0
        ? null
        : { action: "/people", params: rosterParams(query), fields: fields.map((key) => ROSTER.fields[key].param), applyLabel: m.people.apply, controls: controls ?? null },
  });
}

/** The filters in force, as pills; scope and sort are not filters. */
function pills(
  m: Messages,
  query: RosterQuery,
  atlases: readonly AtlasOption[],
  programs: readonly ProgramOption[],
): FilterPill[] {
  return ROSTER.pills(query, m, { atlases, programs }).map((pill) => ({
    label: pill.label,
    value: pill.value,
    clearHref: rosterHref(query, { ...pill.clear, page: 1 }),
  }));
}

export function Roster({
  m,
  page,
  query,
  recent,
  atlases,
  programs,
  staff,
}: {
  m: Messages;
  page: RosterPage;
  query: RosterQuery;
  recent: readonly LinkedChange[];
  atlases: readonly AtlasOption[];
  programs: readonly ProgramOption[];
  /** False for a program's lead, who finds people here but has none of staff's tools: adding, matching accounts, the file and the other tabs. */
  staff: boolean;
}) {
  const p = m.people;
  // No staging to weigh an account against: the checking apparatus is not
  // dimmed or explained away, it is simply absent, and the page is a listing
  // of people. That is also what this screen becomes after cutover.
  const checking = staff && page.evidence;
  const col = { m, query };
  return (
    <>
      <PageHeader title={p.heading} lede={staff ? p.intro : undefined} meta={staff ? <a href="/people/new">{m.addPerson.link}</a> : undefined} />
      {staff && <PeopleTabs m={m} current="people" />}

      <div class="listing-toolbar">
        <SearchForm action="/people" params={rosterParams(query)} value={query.search} label={p.search} placeholder={p.searchHint} />
      </div>
      <FilterPills
        filters={pills(m, query, atlases, programs)}
        clearAllHref={isRosterFiltered(query) ? rosterHref(query, { ...ROSTER.clearFilters, page: 1 }) : null}
        clearAllLabel={p.clear}
        groupLabel={p.inForce}
        removeLabel={p.remove}
      />

      <div class="results-header">
        <p class="row baseline">
          <span class="results-count">{p.found(page.total)}</span>
          {staff && page.total > 0 && <a href={rosterHref(query, { page: 1 }, "/people.csv")}>{p.csv}</a>}
        </p>
      </div>

      {/* The listing no longer sorts the doubtful ones to the front, so this
          is how anyone learns there are some. Said once, above the table,
          rather than repeated down a column. */}
      {checking && !query.suspect && page.lookWrong > 0 && (
        <Callout tone="warning">
          {p.lookWrong(page.lookWrong)} <a href={rosterHref(query, { suspect: true, page: 1 })}>{p.showThem}</a>
        </Callout>
      )}

      {page.rows.length === 0 ? (
        <EmptyState>{p.noPeople}</EmptyState>
      ) : (
        <DataTable
          rows={page.rows}
          columns={[
            {
              ...column({ ...col, label: p.colPerson, sort: "name" }),
              cell: (row) => <a href={`/people/${encodeURIComponent(personHandle(row))}`}>{row.display_name}</a>,
            },
            // The account's filter is the one check this page still makes,
            // and only while there is anything to check against.
            {
              ...column({
                ...col,
                label: p.colAccount,
                sort: "login",
                fields: checking ? ["suspect"] : [],
                controls: checking && (
                  <CheckboxField id="suspect" name="suspect" label={p.onlySuspect} checked={query.suspect} />
                ),
              }),
              cell: (row) =>
                row.login === null ? (
                  <>
                    <Absent label={p.noAccount} spelled />
                    {checking && row.top_login !== null && row.top_holder !== null && (
                      <Meta block>{p.accountHeldBy(row.top_login, row.top_holder)}</Meta>
                    )}
                  </>
                ) : (
                  // The login only: the user id is what actually binds them,
                  // but it means nothing to a reader and made every row
                  // taller (Peter, 2026-09-16). It is on the person's page,
                  // and in the CSV.
                  <>
                    <code>{row.login}</code> {checking && wrongChip(m, row.verdict)}
                  </>
                ),
            },
            {
              ...column({ ...col, label: p.colSamples, sort: "samples" }),
              align: "number",
              cell: (row) => m.format.number(row.samples),
            },
            {
              ...column({
                ...col,
                label: p.colLastSample,
                sort: "lastSample",
                fields: ["active"],
                controls: (
                  <SelectField
                    id="active"
                    name="active"
                    label={p.activity}
                    hint={p.activityHint}
                    value={query.active}
                    options={[
                      ["any", p.activityAny],
                      ["active", p.activityActive],
                      ["inactive", p.activityInactive],
                    ]}
                  />
                ),
              }),
              align: "date",
              cell: (row) => when(m, row.last_sample),
            },
            {
              ...column({ ...col, label: p.colLastSeen, sort: "lastSeen" }),
              align: "date",
              cell: (row) => lastSeen(m, row),
            },
            {
              ...column({
                ...col,
                label: p.colMembership,
                sort: "membership",
                fields: ["member"],
                controls: (
                  <SelectField
                    id="member"
                    name="member"
                    label={p.colMembership}
                    value={query.member}
                    options={[
                      [MEMBER_ANY, p.memberAny] as const,
                      ...atlases.map((a) => [a.code, a.name] as const),
                      [PROGRAM_MEMBERSHIP, p.membershipProgram] as const,
                      [MEMBER_UNRECORDED, p.memberUnrecorded] as const,
                    ]}
                  />
                ),
              }),
              cell: (row) => membershipCell(m, row),
            },
            // A yes/no has no "A to Z": this one filters and does not sort.
            {
              ...column({
                ...col,
                label: p.colAdmin,
                sort: null,
                fields: ["admin"],
                controls: <CheckboxField id="admin" name="admin" label={p.onlyAdmins} checked={query.admin} />,
              }),
              cell: (row) => (row.is_admin ? <Chip tone="success">{p.colAdmin}</Chip> : <Absent label={p.notAdmin} />),
            },
            // Filters and does not sort, like Admin: a list of codes has no
            // order anybody would ask for.
            {
              ...column({
                ...col,
                label: p.colLeads,
                sort: null,
                fields: ["lead"],
                controls: (
                  <SelectField
                    id="lead"
                    name="lead"
                    label={p.colLeads}
                    value={query.lead}
                    options={[
                      [LEAD_OFF, p.leadAny] as const,
                      [LEAD_SOME, p.leadSome] as const,
                      ...programs.map((x) => [x.code, x.name] as const),
                    ]}
                  />
                ),
              }),
              cell: (row) => (row.leads.length === 0 ? <Absent label={p.notALead} /> : row.leads_shown),
            },
          ]}
        />
      )}

      <Pager
        summary={p.pageOf(page.page, page.pages)}
        previousHref={page.page > 1 ? rosterHref(query, { page: page.page - 1 }) : null}
        nextHref={page.page < page.pages ? rosterHref(query, { page: page.page + 1 }) : null}
        previousLabel={p.previous}
        nextLabel={p.next}
      />

      {/* Below the listing, not above it: this page is a roster, and what
          happened to somebody last week is not what anyone came here for. */}
      <RecentChanges m={m} changes={recent} />
    </>
  );
}

/** A hidden reason field, on every form that writes to the overlay. */
/**
 * The person's ORCID iD (beeline-0544, beeline-yaaj): the one that credits
 * them and where it came from, what to tell them if there is none, and the
 * iD staff recorded, which is the one used only while their iNaturalist
 * account has none (person_orcid_of_record).
 */
function OrcidCard({ m, person, action }: { m: Messages; person: PersonDetail; action: string }) {
  const p = m.people;
  const used = person.orcid_inat ?? person.orcid_staff;
  return (
    <Card>
      <h2>{p.orcid}</h2>
      <Meta block>{p.orcidHint}</Meta>
      <p class="row">
        {used === null ? (
          <Absent label={p.orcidNone} spelled />
        ) : (
          <>
            <a href={orcidUrl(used)}>{orcidUrl(used)}</a>
            <Chip>{person.orcid_inat !== null ? p.orcidFromInat : p.orcidFromStaff}</Chip>
          </>
        )}
      </p>
      {person.orcid_shared_with.length > 0 && (
        <Callout tone="warning">{p.orcidShared(person.orcid_shared_with.join(", "))}</Callout>
      )}
      {person.orcid_inat !== null && person.orcid_staff !== null && person.orcid_staff !== person.orcid_inat && (
        <Meta block>{p.orcidOverridden(person.orcid_staff)}</Meta>
      )}
      {/* Only for somebody who signs in: the note is about their own account. */}
      {person.orcid_inat === null && person.inat_user_id !== null && (
        <p>
          {p.orcidConnect}
          <a href="https://www.inaturalist.org/users/edit">{p.orcidConnectLink}</a>
          {p.orcidConnectAfter}
        </p>
      )}
      <form id="orcid-form" method="post" action={`${action}/orcid`} class="form-column">
        <TextField id="orcid" name="orcid" label={p.orcidField} value={person.orcid_staff} hint={p.orcidFieldHint} />
        <Reason m={m} id="orcid_reason" />
      </form>
      {person.orcid_staff !== null && (
        <form id="orcid-remove-form" method="post" action={`${action}/orcid`}>
          <input type="hidden" name="orcid" value="" />
          <input type="hidden" name="reason" value={p.removeOrcid} />
        </form>
      )}
      <p class="row">
        <Button form="orcid-form">{p.saveOrcid}</Button>
        {person.orcid_staff !== null && (
          <Button form="orcid-remove-form" variant="outlined">
            {p.removeOrcid}
          </Button>
        )}
      </p>
    </Card>
  );
}

/**
 * Whether the person's labels are mailed or kept in the lab (beeline-w8ab.4),
 * who decided and when. There is no note: free text could hold an address,
 * which Beeline never stores.
 */
function LabelsCard({
  m,
  person,
  mailing,
  action,
}: {
  m: Messages;
  person: PersonDetail;
  mailing: MailingNow | null;
  action: string;
}) {
  const p = m.people;
  return (
    <Card>
      <h2>{p.labelsHeading}</h2>
      <Meta block>{p.labelsHint}</Meta>
      <p id="labels-now">
        {mailing === null ? (
          p.labelsNowMail
        ) : (
          <>
            {p.labelsNowKeep(mailing.decided_by, m.format.date(mailing.decided_at))}
          </>
        )}
      </p>
      <form method="post" action={`${action}/mailing`} class="form-column">
        <SelectField
          id="instruction"
          name="instruction"
          label={p.labelsChoice}
          value={mailing === null ? "mail" : mailing.instruction}
          options={[
            ["mail", p.labelsMail] as const,
            ["keep_in_lab", p.labelsKeep] as const,
          ]}
        />
        <p class="row">
          <Button>{p.saveLabels}</Button>
        </p>
      </form>
    </Card>
  );
}

/**
 * The names the person is an expert determiner for (beeline-kgyd.16, beeline-jwjf): their live marks, each with a button
 * to remove it, then a form to mark a taxon picked from the list, and a button for every name. The earlier marks and
 * removals are listed under them.
 */
function ExpertCard({ m, expert, action }: { m: Messages; expert: ExpertStanding; action: string }) {
  const p = m.people;
  // Only a mark with no node covers every name; one whose node has left the tree is said to be so, never "every name".
  const what = (x: { animalId: number | null; rank: string | null; name: string | null }) =>
    x.animalId === null ? p.expertEveryName : x.name === null ? p.expertNodeGone : `${x.name} (${x.rank})`;
  const everyNameLive = expert.live.some((x) => x.animalId === null);
  return (
    <Card>
      <h2>{p.expertHeading}</h2>
      <Meta block>{p.expertHint}</Meta>
      {expert.live.length === 0 ? (
        <p id="expert-now">{p.expertNone}</p>
      ) : (
        <ul id="expert-now">
          {expert.live.map((x) => (
            <li>
              <form method="post" action={`${action}/expert`} class="row">
                <input type="hidden" name="expert" value="no" />
                <input type="hidden" name="scope" value={x.animalId === null ? "all" : "node"} />
                {x.animalId !== null && <input type="hidden" name="animal_id" value={String(x.animalId)} />}
                <span>
                  <strong>{what(x)}</strong> <Meta>{p.expertMarkLine(x.decidedBy, m.format.date(x.decidedAt), x.reason)}</Meta>
                </span>
                <Button variant="outlined">{p.expertRemoveLabel(what(x))}</Button>
              </form>
            </li>
          ))}
        </ul>
      )}
      <h3>{p.expertAddHeading}</h3>
      {/* One form, so the reason typed once goes with either button: the pressed button says which (scope). */}
      <form method="post" action={`${action}/expert`} class="form-column" id="expert-add">
        <input type="hidden" name="expert" value="yes" />
        <TaxonFilterField id="expert_taxon" name="taxon" rankName="taxon_rank" label={p.expertTaxon} text="" pickedRank="" hint={p.expertTaxonHint} />
        <TextField id="expert_reason" name="reason" label={p.expertReason} hint={p.expertReasonHint} maxLength={EXPERT_REASON_MAX} />
        <p class="row">
          <Button name="scope" value="taxon">{p.expertMarkTaxon}</Button>
          {!everyNameLive && (
            <Button variant="outlined" name="scope" value="all">{p.expertMarkEveryName}</Button>
          )}
        </p>
      </form>
      {expert.marks.length > 0 && (
        <>
          <h3>{p.expertMarksHeading}</h3>
          <ul id="expert-marks">
            {expert.marks.map((x) => (
              <li>{p.expertHistoryLine(x.isExpert, what(x), x.decidedBy, m.format.date(x.decidedAt), x.reason)}</li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

/**
 * Which registration in Ideal Logic is this person's: the registrant's name
 * and Ideal Logic's id, never an address, which Beeline does not hold.
 */
function RegistrationCard({
  m,
  person,
  registration: g,
}: {
  m: Messages;
  person: PersonDetail;
  registration: PersonRegistration;
}) {
  const p = m.people;
  const decided = g.decided_at === null || g.decided_by === null ? null : p.registrationDecided(g.decided_by, m.format.date(g.decided_at));
  return (
    <Card>
      <h2>{p.registration}</h2>
      <Meta block>{p.registrationHint}</Meta>
      {g.ideal_logic_id !== null ? (
        <>
          <p>
            {g.registrant !== null
              ? p.registrationOf(g.registrant)
              : g.registrant_pending
                ? p.registrationNamePending
                : p.registrationUnknown}
          </p>
          <Meta block>
            {p.registrationId}: <code>{g.ideal_logic_id}</code> · {p.registrationEvidence}:{" "}
            {p.registrationEvidenceKinds[g.evidence ?? ""] ?? g.evidence}
          </Meta>
          {decided !== null && <Meta block>{decided}</Meta>}
          <form method="post" action={`/registrations/${person.person_id}/unlink`}>
            <input type="hidden" name="return" value="person" />
            <p class="row">
              <Button variant="outlined">{p.unlinkRegistration}</Button>
            </p>
          </form>
        </>
      ) : (
        <>
          {g.decided && g.decided_by !== null && g.decided_at !== null ? (
            <p>{p.registrationDecidedNone(g.decided_by, m.format.date(g.decided_at))}</p>
          ) : (
            <p>{p.registrationNone}</p>
          )}
          <details open={g.decided}>
            <summary>{m.registrations.byId}</summary>
            <form method="post" action={`/registrations/${person.person_id}/link`} class="form-column">
              <input type="hidden" name="return" value="person" />
              <TextField
                id="registration-id"
                name="ideal_logic_id"
                label={m.registrations.byIdLabel(person.display_name)}
                hint={m.registrations.byIdHintPerson}
              />
              <p class="row">
                <Button variant="outlined">{m.registrations.link}</Button>
              </p>
            </form>
          </details>
        </>
      )}
      <p>
        <a href="/registrations">{p.openRegistrations}</a>
      </p>
    </Card>
  );
}

function Reason({ m, id }: { m: Messages; id: string }) {
  return <TextField id={id} name="reason" label={m.people.reason} hint={m.people.reasonHint} />;
}

const inatProfileHref = (login: string) => `https://www.inaturalist.org/people/${encodeURIComponent(login)}`;

/** Who the person is, at the top of their page, and what the last form on it did. */
function PersonHeading({
  m,
  person,
  specimens,
  atlases,
  notice,
  problem,
}: {
  m: Messages;
  person: PersonDetail;
  specimens: { count: number; href: string | null };
  atlases: readonly AtlasOption[];
  notice?: string;
  problem?: string;
}) {
  const p = m.people;
  const atlas = person.atlas_code === null ? undefined : atlases.find((a) => a.code === person.atlas_code);
  return (
    <>
      <p>
        <a href="/people">{p.backToRoster}</a>
      </p>
      <PageHeader
        title={person.display_name}
        lede={
          <>
            {specimens.href === null ? (
              p.specimensCollected(specimens.count)
            ) : (
              <a href={specimens.href}>{p.specimensCollected(specimens.count)}</a>
            )}
            , {p.samplesCollected(person.samples, person.primary_samples)}
            {person.login !== null && person.login !== "" && (
              <>
                {" · "}
                <a href={inatProfileHref(person.login)}>{p.inatProfile}</a>
              </>
            )}
          </>
        }
        mark={atlas === undefined ? undefined : <AtlasMark code={atlas.code} name={atlas.name} />}
      />
      <Meta block>
        {p.colLastSample}: {when(m, person.last_sample)} · {p.colLastSeen}: {lastSeen(m, person)}
      </Meta>
      {problem !== undefined && <Callout tone="blocking">{p.problem(problem)}</Callout>}
      {notice !== undefined && <Callout tone="success">{notice}</Callout>}
    </>
  );
}

/**
 * Whether the person may enter trap samples and why, with a button to change it (beeline-3vs.1). Staff and leads always
 * may, so theirs has no button.
 */
function TrapSamplingCard({ m, standing, action }: { m: Messages; standing: TrapSamplingStanding; action: string }) {
  const t = m.trapSampling;
  const always = standing.basis === "staff" || standing.basis === "leads";
  const may = standing.basis === "granted" || standing.basis === "trapped";
  return (
    <Card>
      <h2>{t.heading}</h2>
      <Meta block>{t.hint}</Meta>
      <p id="trap-sampling-now">
        {standing.basis === "granted" || standing.basis === "removed"
          ? t.why[standing.basis](standing.decidedBy, m.format.date(standing.decidedAt))
          : t.why[standing.basis]}
      </p>
      {!always && (
        <form method="post" action={`${action}/trap-sampling`}>
          <input type="hidden" name="granted" value={may ? "no" : "yes"} />
          <p class="row">
            <Button variant={may ? "outlined" : "tonal"}>{may ? t.stop : t.allow}</Button>
          </p>
        </form>
      )}
    </Card>
  );
}

/**
 * A person's page as a program's lead sees it: who they are, where they belong, and whether they may enter trap
 * samples, which a lead may change. Accounts, names, registrations, rights, keys and the history stay staff's
 * (`PersonPage`), and the route reads none of them for a lead.
 */
export function PersonPageForLead({
  m,
  person,
  specimens,
  atlases,
  trapSampling,
  notice,
  problem,
}: {
  m: Messages;
  person: PersonDetail;
  specimens: { count: number; href: string | null };
  atlases: readonly AtlasOption[];
  trapSampling: TrapSamplingStanding;
  notice?: string;
  problem?: string;
}) {
  const p = m.people;
  return (
    <>
      <PersonHeading m={m} person={person} specimens={specimens} atlases={atlases} notice={notice} problem={problem} />
      <DetailList
        items={[
          {
            term: p.colMembership,
            value:
              person.membership === null ? (
                <Absent label={p.memberUnrecorded} spelled />
              ) : person.membership === PROGRAM_MEMBERSHIP ? (
                p.membershipProgram
              ) : (
                (atlases.find((a) => a.code === person.atlas_code)?.name ?? person.atlas_code)
              ),
          },
          person.leads.length === 0 ? null : { term: p.colLeads, value: m.format.list(person.leads) },
        ]}
      />
      <TrapSamplingCard m={m} standing={trapSampling} action={`/people/${encodeURIComponent(personHandle(person))}`} />
    </>
  );
}

export function PersonPage({
  m,
  person,
  specimens,
  atlases,
  programs,
  history,
  keys,
  mailing = null,
  registration,
  expert,
  trapSampling,
  now,
  notice,
  problem,
}: {
  m: Messages;
  person: PersonDetail;
  /** What they collected, and the Specimens listing that shows it (null without a login to filter by). */
  specimens: { count: number; href: string | null };
  atlases: readonly AtlasOption[];
  programs: readonly ProgramOption[];
  /** Everything the change log holds about them, newest first (beeline-o22). */
  history: readonly PersonChange[];
  /** The person's API keys, newest first, including the ones that no longer work. */
  keys: KeyListing[];
  /** Set where the person's labels are kept in the lab; null where they are mailed. */
  mailing?: MailingNow | null;
  /** Which Ideal Logic registration is theirs (beeline-w8ab.2). */
  registration: PersonRegistration;
  /** Whether they are an expert determiner, and why (beeline-kgyd.16). */
  expert: ExpertStanding;
  /** Whether they may enter trap samples, and why (beeline-3vs.1). */
  trapSampling: TrapSamplingStanding;
  now: Date;
  notice?: string;
  problem?: string;
}) {
  const p = m.people;
  // Every form on this page posts back to the handle the URL was asked for,
  // so a login-addressed page stays login-addressed.
  const action = `/people/${encodeURIComponent(personHandle(person))}`;
  return (
    <>
      <PersonHeading m={m} person={person} specimens={specimens} atlases={atlases} notice={notice} problem={problem} />

      <Card>
        <h2>{p.account}</h2>
        {/* Here the doubt is the work, so it is stated in full — a chip when
            something is wrong, and the sentence either way. */}
        {wrongChip(m, person.verdict)}
        {accountWhy(m, person) !== null && <Meta block>{accountWhy(m, person)}</Meta>}
        <form id="account-form" method="post" action={`${action}/account`} class="form-column">
          <TextField
            id="inat_user_id"
            name="inat_user_id"
            label={p.inatUserId}
            value={person.inat_user_id === null ? "" : String(person.inat_user_id)}
            hint={p.accountHint}
          />
          <TextField id="login" name="login" label={p.inatLogin} value={person.login} />
          <Reason m={m} id="account_reason" />
        </form>
        {/* Unbinding needs its own form — it posts a blank id, not whatever is
            in the field — but it belongs beside Save rather than under it, so
            the buttons sit in one row and reach their forms by id. */}
        {person.inat_user_id !== null && (
          <form id="unbind-form" method="post" action={`${action}/account`}>
            <input type="hidden" name="inat_user_id" value="" />
            <input type="hidden" name="reason" value={p.unbind} />
          </form>
        )}
        <p class="row">
          <Button form="account-form">{p.bindAccount}</Button>
          {person.inat_user_id !== null && (
            <Button form="unbind-form" variant="outlined">
              {p.unbind}
            </Button>
          )}
        </p>

        {person.logins.length > 0 && (
          <>
            <h3>{p.loginsSeen}</h3>
            <Meta block>{p.loginsSeenHint}</Meta>
            {/* Status and action share the last column: 'bound' and 'Bind this
                one' answer the same question for a row, so they line up under
                one heading instead of straddling two. */}
            <DataTable
              rows={person.logins}
              columns={[
                {
                  label: p.inatLogin,
                  cell: (l) => (
                    <a href={inatProfileHref(l.login)}>
                      <code>{l.login}</code>
                    </a>
                  ),
                },
                {
                  label: p.inatUserId,
                  align: "code",
                  cell: (l) => <OrAbsent value={l.uid} label={m.absence.notRecorded} />,
                },
                // A count with its noun ("12 records"): a number first, so it lines up on the right.
                { label: p.colRecords, align: "number", cell: (l) => p.records(l.records) },
                {
                  label: "",
                  cell: (l) =>
                    l.bound ? (
                      <Chip tone="success">{p.boundMark}</Chip>
                    ) : l.uid === null ? null : (
                      <form method="post" action={`${action}/account`}>
                        <input type="hidden" name="inat_user_id" value={String(l.uid)} />
                        <input type="hidden" name="login" value={l.login} />
                        <input type="hidden" name="reason" value={p.records(l.records)} />
                        <Button variant="tonal">{p.useThis}</Button>
                      </form>
                    ),
                },
              ]}
            />
          </>
        )}
      </Card>

      <OrcidCard m={m} person={person} action={action} />

      <RegistrationCard m={m} person={person} registration={registration} />

      <Card>
        <h2>{p.identity}</h2>
        <form method="post" action={`${action}/names`} class="form-column">
          <TextField id="display_name" name="display_name" label={p.displayName} value={person.display_name} />
          <TextField id="given_name" name="given_name" label={p.givenName} value={person.given_name} />
          <TextField id="family_name" name="family_name" label={p.familyName} value={person.family_name} />
          <TextField
            id="label_name"
            name="label_name"
            label={p.labelName}
            value={person.label_name}
            hint={p.labelNameHint}
          />
          <Reason m={m} id="names_reason" />
          <p class="row">
            <Button>{p.saveNames}</Button>
          </p>
        </form>
      </Card>

      <Card>
        <h2>{p.membership}</h2>
        <form method="post" action={`${action}/membership`} class="form-column">
          <SelectField
            id="home_atlas"
            name="home_atlas"
            label={p.belongsTo}
            hint={p.belongsToHint}
            value={person.membership === PROGRAM_MEMBERSHIP ? PROGRAM_MEMBERSHIP : (person.atlas_code ?? "")}
            options={[
              ["", p.membershipUnrecorded] as const,
              ...atlases.map((a) => [a.code, a.name] as const),
              [PROGRAM_MEMBERSHIP, p.membershipProgram] as const,
            ]}
          />
          <Reason m={m} id="membership_reason" />
          <p class="row">
            <Button>{p.saveMembership}</Button>
          </p>
        </form>
      </Card>

      <LabelsCard m={m} person={person} mailing={mailing} action={action} />

      <ExpertCard m={m} expert={expert} action={action} />

      <TrapSamplingCard m={m} standing={trapSampling} action={action} />

      {/* Beside membership, which it is easily mistaken for and is not:
          where somebody belongs, against whose work they take up
          (beeline-7c1). What they lead as pills, each dismissable, and a
          dropdown to add one: a box per program would grow with every
          program there is, for a person who usually leads one (Peter,
          2026-10-09). Each form says one change; the route turns it into the
          whole set the overlay row states. A pill's × is a button, not the
          filter pills' link, because removing a lead is a write. */}
      <Card>
        <h2>{p.leadership}</h2>
        <Meta block>{p.leadershipHint}</Meta>
        <div class="active-filters" role="group" aria-label={p.leadership}>
          {person.leads.length === 0 ? (
            <Chip>{p.leadsNothing}</Chip>
          ) : (
            person.leads.map((code) => {
              const name = programs.find((x) => x.code === code)?.name ?? code;
              return (
                <form method="post" action={`${action}/leads`} class="chip">
                  <input type="hidden" name="change" value="remove" />
                  <input type="hidden" name="program" value={code} />
                  {name}{" "}
                  <button type="submit" class="chip-remove" aria-label={p.removeLead(name)}>
                    ×
                  </button>
                </form>
              );
            })
          )}
        </div>
        {programs.some((x) => !person.leads.includes(x.code)) && (
          <form method="post" action={`${action}/leads`} class="form-column">
            <input type="hidden" name="change" value="add" />
            <SelectField
              id="program"
              name="program"
              label={p.addLead}
              value=""
              options={[
                ["", p.chooseProgram] as const,
                ...programs.filter((x) => !person.leads.includes(x.code)).map((x) => [x.code, x.name] as const),
              ]}
            />
            <Reason m={m} id="leads_reason" />
            <p class="row">
              <Button variant="tonal">{p.saveLead}</Button>
            </p>
          </form>
        )}
      </Card>

      {/* Reach over somebody else's records (beeline-oyl). A text field of
          references rather than a picker, because the combobox that would
          make this pleasant does not exist yet (beeline-wn2) and the raw
          form is at least exactly what lands in the overlay file. */}
      <Card>
        <h2>{p.delegation}</h2>
        <Meta block>{p.delegationHint}</Meta>
        <form method="post" action={`${action}/delegate`} class="form-column">
          <TextField
            id="acts_for"
            name="acts_for"
            label={p.actsFor}
            hint={p.actsForHint}
            value={person.acts_for}
          />
          <Reason m={m} id="delegate_reason" />
          <p class="row">
            {person.acts_for === "" && <Chip>{p.actsForNobody}</Chip>}
            <Button>{p.saveDelegation}</Button>
          </p>
        </form>
      </Card>

      {/* Impersonation (beeline-jjt): looking, never acting — delegation is
          the card above for that. One button; the banner on the next page
          carries the way back. */}
      <Card>
        <h2>{p.viewAs}</h2>
        <Meta block>{p.viewAsHint}</Meta>
        <form method="post" action={`${action}/impersonate`}>
          <p class="row">
            <Button variant="tonal">{p.viewAsButton(person.display_name)}</Button>
          </p>
        </form>
      </Card>

      {/* Its own card, not a subsection of membership: which atlas someone
          belongs to and whether they may run ingestion are unrelated
          questions, and nesting the second under the first said otherwise. */}
      <Card>
        <h2>{p.adminRights}</h2>
        <Meta block>{p.adminHint}</Meta>
        <form method="post" action={`${action}/admin`} class="form-column">
          <input type="hidden" name="admin" value={person.is_admin ? "no" : "yes"} />
          <Reason m={m} id="admin_reason" />
          <p class="row">
            {person.is_admin ? <Chip tone="success">{p.isAdmin}</Chip> : <Chip>{p.notAdmin}</Chip>}
            <Button variant={person.is_admin ? "outlined" : "tonal"}>
              {person.is_admin ? p.revokeAdmin : p.grantAdmin}
            </Button>
          </p>
        </form>
      </Card>

      {/* Only for a person who has made a key (beeline-pnqr.9). Staff can end
          one here while its owner cannot be reached; the person's own page of
          keys is /keys. Never the key, which the store does not hold. */}
      {keys.length > 0 && (
        <Card>
          {keys.some((key) => key.accountChangedAt === null) && (
            <>
              <h2>{p.keys.heading}</h2>
              <Meta block>{p.keys.hint}</Meta>
              <KeysTable
                m={m}
                keys={keys.filter((key) => key.accountChangedAt === null)}
                revokeAction={(ref) => `${action}/keys/${ref}/revoke`}
                now={now}
                audience="staff"
              />
            </>
          )}
          {/* Made under the account before it changed hands: not this
              person's, all ended, so no button. Staff may need to trace one. */}
          {keys.some((key) => key.accountChangedAt !== null) && (
            <>
              <h2>{p.keys.earlierHeading}</h2>
              <Meta block>{p.keys.earlierHint}</Meta>
              <KeysTable
                m={m}
                keys={keys.filter((key) => key.accountChangedAt !== null)}
                revokeAction={() => null}
                now={now}
                audience="staff"
              />
            </>
          )}
        </Card>
      )}

      {/* Last, under the forms that write to it: history is what you read
          after asking "why is this like that", which is a question you have
          while looking at the field it is about. */}
      <Card>
        <h2>{p.history.heading}</h2>
        <Meta block>{p.history.hint}</Meta>
        {history.length === 0 ? (
          <EmptyState>{p.history.empty}</EmptyState>
        ) : (
          <DataTable
            rows={history}
            columns={[
              { label: p.history.colWhen, align: "date", cell: (row) => m.format.dateTime(new Date(row.at)) },
              { label: p.history.colWhat, cell: (row) => p.history.field[row.field] },
              { label: p.history.colChange, cell: (row) => changeCell(m, row) },
              { label: p.history.colWho, cell: (row) => whoCell(m, row) },
            ]}
          />
        )}
      </Card>
    </>
  );
}
