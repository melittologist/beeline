import type { Messages } from "../messages/index.js";
import { newsletterHref, type Newsletter } from "../newsletters.js";
import { PROGRAM_PHOTOS } from "../program-photos.js";
import { programDataHref, programHref, type ProgramDetail, type ProgramLead, type ProgramSummary } from "../programs.js";
import { EMPTY_ROSTER_QUERY, rosterHref } from "../roster.js";
import { ATLAS_IDENTITY } from "../theme/atlas.js";
import { TRAP_SAMPLERS_HREF } from "./trap-samplers.js";
import {
  Absent,
  AtlasMark,
  Breadcrumbs,
  Button,
  DataTable,
  DetailList,
  EmptyState,
  Meta,
  PageHeader,
  PhotoCarousel,
  Tabs,
  TextField,
} from "./components/index.js";

/**
 * The programs (beeline-rrit): a listing, and one page per program saying
 * what Beeline knows about it. Read by everyone signed in, so every word comes
 * from the catalog; the links into the listings and the roster are drawn only
 * for staff, who are the only ones those pages would show everybody's to.
 */

/** A records listing scoped to the program, as staff reach it. */
const scopedHref = (path: "/samples" | "/specimens", scope: string) => `${path}?${new URLSearchParams({ scope }).toString()}`;

function Leads({ m, leads, admin }: { m: Messages; leads: ProgramLead[]; admin: boolean }) {
  if (leads.length === 0) return <Absent label={m.programs.noLeads} spelled />;
  return (
    <>
      {leads.map((lead, i) => (
        <>
          {i > 0 && ", "}
          {admin ? <a href={`/people/${encodeURIComponent(lead.handle)}`}>{lead.name}</a> : lead.name}
        </>
      ))}
    </>
  );
}

function Members({ m, program, admin }: { m: Messages; program: ProgramSummary; admin: boolean }) {
  if (program.members === null) return <Absent label={m.programs.notMembership} spelled />;
  const text = m.programs.membersLink(program.members);
  return admin && program.memberFilter !== null ? (
    <a href={rosterHref(EMPTY_ROSTER_QUERY, { member: program.memberFilter })}>{text}</a>
  ) : (
    <>{text}</>
  );
}

export function ProgramIndex({ m, programs, admin }: { m: Messages; programs: ProgramSummary[]; admin: boolean }) {
  const p = m.programs;
  const season = programs[0]?.currentSeason.season ?? new Date().getFullYear();
  return (
    <>
      <PageHeader title={p.title} lede={p.intro} />
      <DataTable
        rows={programs}
        columns={[
          { label: p.colProgram, cell: (program) => <a href={programHref(program.code)}>{program.name}</a> },
          { label: p.colLeads, cell: (program) => <Leads m={m} leads={program.leads} admin={admin} /> },
          { label: p.colMembers, cell: (program) => <Members m={m} program={program} admin={admin} /> },
          {
            label: p.colSamples(season),
            align: "number",
            cell: (program) =>
              program.scope === null ? <Absent label={p.notMembership} /> : m.format.number(program.currentSeason.samples),
          },
          {
            label: p.colSpecimens,
            align: "number",
            cell: (program) =>
              program.scope === null ? <Absent label={p.notMembership} /> : m.format.number(program.specimens),
          },
        ]}
      />
    </>
  );
}

/**
 * How to reach the program: its leads, the address it gives people for
 * questions, and an atlas's own website (ATLAS_IDENTITY, beside its mark).
 * Staff set the address here; the admin flag is off while impersonating, so
 * a staffer viewing as a volunteer sees no form.
 */
function Contact({ m, program, admin }: { m: Messages; program: ProgramDetail; admin: boolean }) {
  const p = m.programs;
  const website = program.atlasCode === null ? undefined : ATLAS_IDENTITY[program.atlasCode]?.url;
  return (
    <>
      <h2>{p.contact}</h2>
      <DetailList
        items={[
          { term: p.leads, value: <Leads m={m} leads={program.leads} admin={admin} /> },
          {
            term: p.email,
            value:
              program.email === null ? (
                <Absent label={p.emailNone} spelled />
              ) : (
                <a href={`mailto:${program.email.value}`}>{program.email.value}</a>
              ),
          },
          // The host alone: Washington's page is a long path on a department's site.
          website === undefined ? null : { term: p.website, value: <a href={website}>{new URL(website).host.replace(/^www\./, "")}</a> },
        ]}
      />
      {admin && (
        <form method="post" action={`${programHref(program.code)}/contact`} class="form-column">
          <TextField
            id="program-email"
            name="email"
            label={p.emailField}
            value={program.email?.value ?? ""}
            hint={
              program.email === null
                ? p.emailHint
                : `${p.emailHint} ${p.emailSet(program.email.author, m.format.dateTime(program.email.recordedAt))}`
            }
          />
          <p class="row">
            <Button>{p.emailSave}</Button>
          </p>
        </form>
      )}
    </>
  );
}

function Labels({ m, program }: { m: Messages; program: ProgramDetail }) {
  const p = m.programs;
  if (program.printing === null) return null;
  return (
    <>
      <h2>{p.labels}</h2>
      <p>{program.printing === "own" ? p.printsOwn : p.printedByProgram}</p>
    </>
  );
}

function Seasons({ m, program, admin }: { m: Messages; program: ProgramDetail; admin: boolean }) {
  const p = m.programs;
  return (
    <>
      <h2>{p.seasons}</h2>
      {program.scope === null ? (
        <p>{p.noGround(program.code)}</p>
      ) : program.seasons.length === 0 ? (
        <EmptyState>{p.noRecords}</EmptyState>
      ) : (
        <>
          <DataTable
            rows={program.seasons}
            columns={[
              { label: p.colSeason, cell: (s) => p.season(s.season) },
              { label: p.colSeasonSamples, align: "number", cell: (s) => m.format.number(s.samples) },
              { label: p.colSeasonSpecimens, align: "number", cell: (s) => m.format.number(s.specimens) },
              { label: p.colSeasonCollectors, align: "number", cell: (s) => m.format.number(s.collectors) },
            ]}
          />
          {admin && (
            <p>
              <a href={scopedHref("/samples", program.scope)}>{p.seeSamples}</a> ·{" "}
              <a href={scopedHref("/specimens", program.scope)}>{p.seeSpecimens}</a>
            </p>
          )}
        </>
      )}
    </>
  );
}

/**
 * The program's page and its Data tab, as two links in a row. Drawn only for
 * a person who may open the Data tab (`programDataAccess`); everybody else
 * sees the page with no tabs, and is not told the tab exists.
 */
export function ProgramTabs({ m, code, current }: { m: Messages; code: string; current: "about" | "data" }) {
  return (
    <Tabs
      label={m.programData.tabsLabel}
      tabs={[
        { href: programHref(code), label: m.programData.aboutTab, current: current === "about" },
        { href: programDataHref(code), label: m.programData.tab, current: current === "data" },
      ]}
    />
  );
}

export function ProgramPage({
  m,
  program,
  admin,
  dataTab,
  trapSamplers = false,
  newsletters = [],
}: {
  m: Messages;
  program: ProgramDetail;
  admin: boolean;
  dataTab: boolean;
  /** Whether the reader decides who may enter trap samples (src/trap-sampling.ts), and so is given the link. */
  trapSamplers?: boolean;
  /** The newsletters the reader may read (src/app/newsletters.ts); the page links to each. */
  newsletters?: Newsletter[];
}) {
  const p = m.programs;
  const season = program.currentSeason.season;
  return (
    <>
      <Breadcrumbs label={p.title} trail={[{ href: "/programs", label: p.title }]} />
      <PageHeader
        title={program.name}
        meta={p.meta(program.abbreviation, program.atlasCode !== null)}
        mark={program.atlasCode === null ? undefined : <AtlasMark code={program.atlasCode} name={program.name} href={null} />}
      />
      {dataTab && <ProgramTabs m={m} code={program.code} current="about" />}
      <PhotoCarousel m={m} photos={PROGRAM_PHOTOS[program.code] ?? []} />
      <h2>{p.summary}</h2>
      <DetailList
        items={[
          { term: p.members, value: <Members m={m} program={program} admin={admin} /> },
          ...(program.scope === null
            ? []
            : [
                { term: p.collectors(season), value: m.format.number(program.currentSeason.collectors) },
                { term: p.samples(season), value: m.format.number(program.currentSeason.samples) },
                { term: p.specimens(season), value: m.format.number(program.currentSeason.specimens) },
                { term: p.specimensEver, value: m.format.number(program.specimens) },
              ]),
        ]}
      />
      {newsletters.length > 0 && (
        <>
          <h2>{m.newsletters.programHeading}</h2>
          {newsletters.map((newsletter) => (
            <p>
              <a href={newsletterHref(newsletter)}>{newsletter.name}</a>. {m.newsletters.programNote}
            </p>
          ))}
        </>
      )}
      <Contact m={m} program={program} admin={admin} />
      {trapSamplers && (
        <>
          <h2>{m.trapSamplers.cardHeading}</h2>
          <p>
            <a href={TRAP_SAMPLERS_HREF}>{m.trapSamplers.link}</a>
          </p>
        </>
      )}
      <Labels m={m} program={program} />
      <Seasons m={m} program={program} admin={admin} />
      {program.ecdysis.length > 0 && (
        <>
          <h2>{p.ecdysis}</h2>
          {program.ecdysis.map((c) => (
            <p>{p.ecdysisDataset(c)}</p>
          ))}
        </>
      )}
    </>
  );
}
