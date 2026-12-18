import type { Messages } from "../messages/index.js";
import {
  DECIDED_FILTERS,
  DISCOVERLIFE_FILTERS,
  NOMENCLATURE,
  STANDING_FILTERS,
  discoverLifeHref,
  ecdysisTaxonHref,
  taxonHref,
  taxonomyHref,
  taxonSpecimensHref,
  type AcceptedName,
  type TaxonDecision,
  type TaxonList,
  type TaxonNode,
  type TaxonRef,
  type TaxonRow,
  type TaxonomyQuery,
  type TaxonomySummary,
} from "../taxonomy.js";
import {
  Absent,
  Breadcrumbs,
  Button,
  Callout,
  Chip,
  DataTable,
  EmptyState,
  FilterBar,
  Meta,
  PageHeader,
  Pager,
  SelectField,
  TaxonName,
  Term,
  TextField,
} from "./components/index.js";
import { NomenclatureTabs } from "./nomenclature-tabs.js";
import { EMPTY_QUERY, MINE, listingHref } from "../listings.js";
import type { Collected, CollectedGroup } from "../your-bees.js";

/**
 * The taxonomy (beeline-45v.5): an index that is both a way into the tree and
 * a list of names by standing, and one page per name.
 *
 * Read by everyone, like the glossary, so every word comes from the catalog.
 * A row says something about Ecdysis only when the name is not simply
 * accepted there: a chip reading "accepted" down 3,476 rows is a column about the
 * checking rather than about the names — the roster's reasoning, for the same
 * reason.
 */

const EMPTY_TAXONOMY_QUERY: TaxonomyQuery = { search: "", standing: "any", discoverlife: "any", decided: "any", page: 1 };

/**
 * A node's name, set by TaxonName. A subgenus is stored as `Genus (Subgenus)`
 * (schema/025), which TaxonName brackets correctly only when handed the parts.
 */
function Name({ taxon, authorship }: { taxon: TaxonRef; authorship?: string | null }) {
  const parts = taxon.rank === "subgenus" ? /^(\S+) \((\S+)\)$/.exec(taxon.scientific_name) : null;
  return parts !== null ? (
    <TaxonName rank={taxon.rank} scientificName={parts[1]!} subgenus={parts[2]!} authorship={authorship} />
  ) : (
    <TaxonName rank={taxon.rank} scientificName={taxon.scientific_name} authorship={authorship} />
  );
}

function LinkedName({ taxon }: { taxon: TaxonRef }) {
  return (
    <a href={taxonHref(taxon)}>
      <Name taxon={taxon} />
    </a>
  );
}

/** The name Ecdysis files an outdated one under, linked where the tree holds that name too. */
function AcceptedNameOf({ name }: { name: AcceptedName }) {
  return name.held ? <LinkedName taxon={name} /> : <Name taxon={name} />;
}

/**
 * A row's Ecdysis cell: nothing, unless there is something to say. A name a
 * taxonomist has decided about says that first, in the decision's words, and
 * keeps the Ecdysis fact beneath it — the warning tone is for a disagreement
 * nobody has ruled on.
 */
function StandingCell({ m, row }: { m: Messages; row: TaxonRow }) {
  const t = m.taxonomy;
  if (row.decision !== null) {
    return (
      <>
        <Chip>{t.chip.decided[row.decision.kind]}</Chip>
        {row.standing === "synonym" && row.accepted !== null && (
          <Meta block>
            {t.nowCalled} <AcceptedNameOf name={row.accepted} />
          </Meta>
        )}
      </>
    );
  }
  switch (row.standing) {
    case "synonym":
      return (
        <>
          <Chip tone="warning">{t.chip.synonym}</Chip>
          {row.accepted !== null && (
            <Meta block>
              {t.nowCalled} <AcceptedNameOf name={row.accepted} />
            </Meta>
          )}
        </>
      );
    case "homonym":
      return <Chip tone="warning">{t.chip.homonym}</Chip>;
    case "absent":
      return <Chip>{t.chip.absent}</Chip>;
    case "accepted":
      // A row speaks about Ecdysis only when the name is not simply
      // accepted there — which is most rows, so a dash rather than a column
      // of "Accepted". Quiet to the eye is not blank: the dash still says
      // what it means, where an empty cell could as well have failed to load.
      return <Absent label={t.standingOptions.accepted} />;
    default:
      // A store without the thesaurus says so once, above the table; the cell says
      // only that there is nothing here.
      return <Absent label={m.absence.none} />;
  }
}

/** The name Discover Life files a species under, which the tree may not hold. */
function PlainName({ name, rank }: { name: string; rank: string }) {
  const parts = /^(\S+) \((\S+)\)$/.exec(name);
  return (
    <a href={discoverLifeHref(name)}>
      {parts !== null ? (
        <TaxonName rank="subgenus" scientificName={parts[1]!} subgenus={parts[2]!} />
      ) : (
        <TaxonName rank={rank} scientificName={name} />
      )}
    </a>
  );
}

/** The names a synonym is of, one link each; TaxonName's own spacing is kept for a single name. */
function PlainNames({ names, rank }: { names: string; rank: string }) {
  const each = names.split(", ");
  return (
    <>
      {each.map((name, i) => (
        <>
          {i > 0 && ", "}
          <PlainName name={name} rank={rank} />
        </>
      ))}
    </>
  );
}

/** Whether to say the checklist is not loaded: only on a page that shows a bee name. */
const showsBee = (rows: readonly TaxonRow[]): boolean => rows.some((row) => row.beeName);

/**
 * A row's Discover Life cell (beeline-sf58): nothing, unless there is
 * something to say, as the Ecdysis cell. Discover Life lists bees only, so a
 * name outside the bee families has no cell content at all, never "absent".
 */
function DiscoverLifeCell({ m, row }: { m: Messages; row: TaxonRow }) {
  const t = m.taxonomy;
  const says = row.discoverlife;
  if (says === null || says.standing === "not loaded" || says.standing === "not a bee") return <Absent label={m.absence.none} />;
  const filed = says.filedUnder !== null && (
    <Meta block>
      {t.discoverLife.filedUnder} <PlainName name={says.filedUnder} rank={says.filedUnder.includes("(") ? "subgenus" : "genus"} />
    </Meta>
  );
  const unsure = says.ambiguous && <Meta block>{t.discoverLife.ambiguous}</Meta>;
  switch (says.standing) {
    case "absent":
      return <Chip>{t.discoverLife.absent}</Chip>;
    case "synonym":
      return (
        <>
          <Chip tone="warning">{t.discoverLife.synonym}</Chip>
          {says.acceptedName !== null && (
            <Meta block>
              {t.discoverLife.nowCalled} <PlainNames names={says.acceptedName} rank="species" />
            </Meta>
          )}
          {filed}
          {unsure}
        </>
      );
    default:
      return says.filedUnder === null && !says.ambiguous ? (
        <Absent label={t.standingOptions.accepted} />
      ) : (
        <>
          {filed}
          {unsure}
        </>
      );
  }
}

function TaxonTable({
  m,
  rows,
  admin,
  filedUnder = false,
}: {
  m: Messages;
  rows: readonly TaxonRow[];
  admin: boolean;
  filedUnder?: boolean;
}) {
  const t = m.taxonomy;
  return (
    <DataTable
      rows={rows}
      columns={[
        { label: t.colName, cell: (row) => <LinkedName taxon={row} /> },
        { label: t.colRank, cell: (row) => row.rank },
        ...(filedUnder
          ? [
              {
                label: t.colFiledUnder,
                cell: (row: TaxonRow) =>
                  row.parent === null ? <Absent label={m.absence.none} /> : <LinkedName taxon={row.parent} />,
              },
            ]
          : []),
        { label: t.colEcdysis, cell: (row) => <StandingCell m={m} row={row} /> },
        { label: t.colDiscoverLife, cell: (row) => <DiscoverLifeCell m={m} row={row} /> },
        {
          label: t.colSpecimens,
          align: "number",
          // Everyone's specimens, counted, and a link to exactly those.
          cell: (row) =>
            row.specimens > 0 ? (
              <a href={taxonSpecimensHref(row)}>{m.format.number(row.specimens)}</a>
            ) : (
              m.format.number(row.specimens)
            ),
        },
      ]}
    />
  );
}

const trailTo = (taxa: readonly TaxonRef[]) => taxa.map((taxon) => ({ href: taxonHref(taxon), label: <Name taxon={taxon} /> }));

export function TaxonomyIndex({
  m,
  query,
  summary,
  list,
  start,
  admin,
}: {
  m: Messages;
  query: TaxonomyQuery;
  summary: TaxonomySummary;
  /** The matching names, when a name or a standing was asked for. */
  list: TaxonList | null;
  /** Where browsing starts, when nothing was. */
  start: { node: TaxonNode | null; roots: TaxonRow[] } | null;
  /** Staff, whose specimen counts link to every record they count. */
  admin: boolean;
}) {
  const t = m.taxonomy;
  const loaded = summary.ecdysisFetchedOn !== null;
  return (
    <>
      <PageHeader
        title={t.title}
        lede={
          <>
            {t.intro}{" "}
            <Term m={m} slug="ecdysis">
              {t.aboutEcdysis}
            </Term>{" "}
            {t.aboutDiscoverLife}{" "}
            <Term m={m} slug="discover-life">
              {t.aboutDiscoverLifeLink}
            </Term>
          </>
        }
        meta={
          <>
            {summary.ecdysisFetchedOn !== null && t.fetched(summary.ecdysisFetchedOn)}
            {summary.ecdysisFetchedOn !== null && summary.discoverlifeRelease !== null && " "}
            {summary.discoverlifeRelease !== null && t.discoverLife.fetched(summary.discoverlifeRelease)}
          </>
        }
      />
      <NomenclatureTabs m={m} current="animals" />
      {!loaded && <Callout>{t.notLoaded}</Callout>}
      {summary.discoverlifeFetchedOn === null &&
        (query.discoverlife !== "any" ||
          showsBee(list !== null ? list.rows : start?.node ? [start.node, ...start.node.children] : (start?.roots ?? []))) && (
        <Callout>{t.discoverLife.notLoaded}</Callout>
      )}
      {loaded && (
        <Meta block>
          {(["accepted", "synonym", "homonym", "absent"] as const).map((standing, i) => (
            <>
              {i > 0 && " · "}
              <a href={taxonomyHref({ ...EMPTY_TAXONOMY_QUERY, standing })}>{t.summary[standing](summary.standings[standing])}</a>
            </>
          ))}
          {/* Said only once somebody has decided something: a program with no
              decisions yet is not one with zero to worry about. */}
          {summary.decided > 0 && (
            <>
              {" · "}
              <a href={taxonomyHref({ ...EMPTY_TAXONOMY_QUERY, decided: "decided" })}>{t.summary.decided(summary.decided)}</a>
              {", "}
              <a href={taxonomyHref({ ...EMPTY_TAXONOMY_QUERY, decided: "moved" })}>{t.summary.moved(summary.moved)}</a>
            </>
          )}
        </Meta>
      )}
      {summary.discoverlifeRelease !== null && (
        <Meta block>
          {(["accepted", "synonym", "absent", "elsewhere"] as const).map((state, i) => (
            <>
              {i > 0 && " · "}
              <a href={taxonomyHref({ ...EMPTY_TAXONOMY_QUERY, discoverlife: state })}>
                {t.discoverLife.summary[state](summary.discoverlifeStates[state])}
              </a>
            </>
          ))}
        </Meta>
      )}
      <Meta block>
        <a href={`${NOMENCLATURE}.csv`}>{t.csv}</a>
      </Meta>

      <FilterBar
        action={NOMENCLATURE}
        actions={
          <>
            <Button>{t.apply}</Button>
            <a class="button outlined" href={NOMENCLATURE}>
              {t.clear}
            </a>
          </>
        }
      >
        <TextField id="q" name="q" label={t.search} value={query.search} hint={t.searchHint} />
        {/* Standing means nothing until the thesaurus is loaded, so there is nothing to filter by. */}
        {loaded && (
          <SelectField
            id="standing"
            name="standing"
            label={t.standingLabel}
            value={query.standing}
            options={STANDING_FILTERS.map((standing) => [standing, t.standingOptions[standing]] as const)}
          />
        )}
        {summary.discoverlifeRelease !== null && (
          <SelectField
            id="discoverlife"
            name="discoverlife"
            label={t.discoverLife.label}
            value={query.discoverlife}
            options={DISCOVERLIFE_FILTERS.map((state) => [state, t.discoverLife.options[state]] as const)}
          />
        )}
        {loaded && (
          <SelectField
            id="decided"
            name="decided"
            label={t.decidedLabel}
            value={query.decided}
            options={DECIDED_FILTERS.map((decided) => [decided, t.decidedOptions[decided]] as const)}
          />
        )}
      </FilterBar>

      {list !== null ? (
        <>
          <Meta block>{t.found(list.total)}</Meta>
          {list.rows.length === 0 ? <EmptyState>{t.nothingFound}</EmptyState> : <TaxonTable m={m} rows={list.rows} admin={admin} filedUnder />}
          <Pager
            summary={t.pageOf(list.page, list.pages)}
            previousHref={list.page > 1 ? taxonomyHref(query, { page: list.page - 1 }) : null}
            nextHref={list.page < list.pages ? taxonomyHref(query, { page: list.page + 1 }) : null}
            previousLabel={t.previous}
            nextLabel={t.next}
          />
        </>
      ) : start?.node ? (
        <>
          <h2>{t.browse}</h2>
          <Breadcrumbs label={t.filedUnder} trail={trailTo([...start.node.lineage, start.node])} />
          <TaxonTable m={m} rows={start.node.children} admin={admin} />
        </>
      ) : start !== null && start.roots.length > 0 ? (
        <>
          <h2>{t.browse}</h2>
          <TaxonTable m={m} rows={start.roots} admin={admin} />
        </>
      ) : (
        <EmptyState>{t.empty}</EmptyState>
      )}
    </>
  );
}

/** What Discover Life says about this one name, said once and in full, with a link to its page there where it has one. */
function DiscoverLifeStanding({ m, node }: { m: Messages; node: TaxonNode }) {
  const s = m.taxonomy.discoverLife.standing;
  const says = node.discoverlife;
  if (!node.discoverlifeLoaded) {
    return showsBee([node, ...node.children]) ? <Callout>{m.taxonomy.discoverLife.notLoaded}</Callout> : null;
  }
  if (says === null || says.standing === "not a bee" || says.standing === "not loaded") return null;
  const unsure = says.ambiguous && <p>{m.taxonomy.discoverLife.ambiguous}</p>;
  const page = (name: string) => <a href={discoverLifeHref(name)}>{s.page(name)}</a>;
  switch (says.standing) {
    case "absent":
      return <Callout>{s.absent(node.rank)}</Callout>;
    case "synonym":
      return (
        <Callout tone="warning">
          <p>
            {s.synonym} {says.acceptedName !== null && <PlainNames names={says.acceptedName} rank={node.rank} />}
          </p>
          {says.filedUnder !== null && (
            <p>
              {s.filedUnder} <PlainName name={says.filedUnder} rank={says.filedUnder.includes("(") ? "subgenus" : "genus"} />
            </p>
          )}
          {unsure}
        </Callout>
      );
    default:
      return (
        <Meta block>
          {s.accepted} {page(node.scientific_name)}
          {says.filedUnder !== null && (
            <>
              {" "}
              {s.filedUnder} <PlainName name={says.filedUnder} rank={says.filedUnder.includes("(") ? "subgenus" : "genus"} />
            </>
          )}
          {says.ambiguous && <> {m.taxonomy.discoverLife.ambiguous}</>}
        </Meta>
      );
  }
}

/** What Ecdysis says about this one name, said once and in full. */
function EcdysisStanding({ m, node }: { m: Messages; node: TaxonNode }) {
  const s = m.taxonomy.standing;
  const report = (tid: bigint) => <a href={ecdysisTaxonHref(tid)}>{s.report(String(tid))}</a>;
  switch (node.standing) {
    case "not loaded":
      return <Callout>{m.taxonomy.notLoaded}</Callout>;
    case "accepted":
      return (
        <Meta block>
          {s.accepted} {node.ecdysis_tid !== null && report(node.ecdysis_tid)}
        </Meta>
      );
    case "synonym":
      return (
        <Callout tone="warning">
          <p>
            {s.synonym} {node.accepted !== null && <AcceptedNameOf name={node.accepted} />}
          </p>
          {node.ecdysis_tid !== null && <p>{report(node.ecdysis_tid)}</p>}
        </Callout>
      );
    case "homonym":
      return (
        <Callout tone="warning">
          <p>{s.homonym}</p>
          <ul>
            {node.homonyms.map((h) => (
              <li>
                <Name taxon={node} authorship={h.author} /> · {report(h.tid)}
              </li>
            ))}
          </ul>
        </Callout>
      );
    case "absent":
      return <Callout>{s.absent(node.rank)}</Callout>;
  }
}

/**
 * What the program has decided about this name against Ecdysis, and on whose
 * word (beeline-45v.1): the kind of decision in words, who and when, the
 * reason, the paper where there is one, and — when the thesaurus now loaded
 * has moved since — what moved, so the page is also where a taxonomist
 * sees that a decision wants another look.
 */
function Decision({ m, node, decision }: { m: Messages; node: TaxonNode; decision: TaxonDecision }) {
  const d = m.taxonomy.decision;
  return (
    <Callout>
      <p>
        {decision.kind === "addition" && d.addition}
        {decision.kind === "departure" && (
          <>
            {d.departure} {node.accepted !== null && <AcceptedNameOf name={node.accepted} />}
          </>
        )}
        {decision.kind === "homonym" && d.homonym(decision.author)}
      </p>
      <p>{d.by(decision.taxonomist, decision.decided_on, decision.ecdysis_fetched_on)}</p>
      <p>{decision.reason}</p>
      {decision.reference !== null && (
        <p>
          {d.reference} <Reference value={decision.reference} />
        </p>
      )}
      {node.moved !== null && (
        <p>
          <strong>{d.moved}</strong> {node.moved}
        </p>
      )}
    </Callout>
  );
}

/**
 * The paper behind a decision, as a link where it can safely be one: an
 * http(s) URL as written, a bare DOI through doi.org, and anything else as
 * text — the value arrives from a taxonomist's sheet, and escaping does not
 * stop a `javascript:` scheme from being a scheme (CodeRabbit, #124).
 */
function Reference({ value }: { value: string }) {
  if (/^https?:\/\//i.test(value)) return <a href={value}>{value}</a>;
  if (/^10\.\d{4,}\/\S+$/.test(value)) return <a href={`https://doi.org/${value}`}>{value}</a>;
  return <>{value}</>;
}

/**
 * How many places and plants are shown open, and how many in all before the
 * rest are left to the listing. A volunteer's specimens of one genus are at
 * three places and plants at the median and 31 at the 90th percentile, but
 * the busiest collector's of a family are at over a thousand (production,
 * 2026-11-12), more than a page should carry.
 */
const GROUPS_OPEN = 10;
const GROUPS_LISTED = 100;

/**
 * Each group links to the specimen listing narrowed as far as its filters
 * go: the name, My records, the place and plant, and the first and last
 * collecting days. The listing matches a place or a plant as words in it
 * rather than exactly, and has no filter for "no plant", so a link can show
 * more than its count: a place whose name is part of another's within those
 * days, or, for a line with no plant, the same place's other plants.
 */
function CollectedList({ m, node, groups }: { m: Messages; node: TaxonNode; groups: readonly CollectedGroup[] }) {
  const t = m.taxonomy.yours;
  return (
    <ul class="collected">
      {groups.map((g) => {
        const where = m.format.place([g.locality, g.county, g.state_province]);
        const href = listingHref("/specimens", EMPTY_QUERY, {
          scope: MINE,
          taxon: node.scientific_name,
          place: where,
          host: g.host_name ?? "",
          from: g.from,
          to: g.to,
        });
        return (
          <li>
            <a href={href}>{where === "" ? t.nowhere(g.specimens) : t.from(g.specimens, where)}</a>
            {g.host_name !== null && (
              <>
                , {g.plant === "trap" ? t.nearTrap : g.plant === "both" ? t.offOrNearTrap : t.off} <TaxonName rank={g.host_rank ?? ""} scientificName={g.host_name} />
              </>
            )}
            , {t.inSeasons(g.seasons.map(String))}.
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The reader's own specimens of the name or anything below it, by place and
 * host plant (beeline-nstp): where a volunteer arriving from What you found
 * sees what of theirs the name covers. The count links to them all on the
 * specimen listing, at My records, and each group to its own part of it.
 */
function Yours({ m, node, collected }: { m: Messages; node: TaxonNode; collected: Collected }) {
  const t = m.taxonomy.yours;
  const { groups } = collected;
  return (
    <section aria-labelledby="yours">
      <h2 id="yours">{t.heading}</h2>
      <p>
        {t.collected} <a href={listingHref("/specimens", EMPTY_QUERY, { scope: MINE, taxon: node.scientific_name })}>{t.ofThem(collected.total)}</a>.
      </p>
      <CollectedList m={m} node={node} groups={groups.slice(0, GROUPS_OPEN)} />
      {groups.length > GROUPS_OPEN && (
        <details class="collected-more">
          <summary>{t.more(Math.min(groups.length, GROUPS_LISTED) - GROUPS_OPEN)}</summary>
          <CollectedList m={m} node={node} groups={groups.slice(GROUPS_OPEN, GROUPS_LISTED)} />
          {groups.length > GROUPS_LISTED && <Meta block>{t.notListed(groups.length - GROUPS_LISTED)}</Meta>}
        </details>
      )}
    </section>
  );
}

export function TaxonPage({ m, node, admin, collected }: { m: Messages; node: TaxonNode; admin: boolean; collected: Collected }) {
  const t = m.taxonomy;
  return (
    <>
      <Breadcrumbs label={t.filedUnder} trail={[{ href: NOMENCLATURE, label: t.title }, ...trailTo(node.lineage)]} />
      <PageHeader
        title={<Name taxon={node} authorship={node.authorship} />}
        meta={
          <>
            {node.rank} · {t.specimens(node.specimens)}
          </>
        }
      />
      <EcdysisStanding m={m} node={node} />
      <DiscoverLifeStanding m={m} node={node} />
      {node.decision !== null && <Decision m={m} node={node} decision={node.decision} />}
      {node.specimens > 0 && (
        <p>
          {/* Said only when something below was counted: on a name with nothing
              below it, both halves are the same number. */}
          {node.determinedHere < node.specimens ? t.determinedHere(node.determinedHere, node.rank) : t.counted}{" "}
          <a href={taxonSpecimensHref(node)}>{t.seeSpecimens}</a>
        </p>
      )}
      {collected.total > 0 && <Yours m={m} node={node} collected={collected} />}
      <h2>{t.below}</h2>
      {node.children.length === 0 ? <EmptyState>{t.nothingBelow}</EmptyState> : <TaxonTable m={m} rows={node.children} admin={admin} />}
    </>
  );
}
