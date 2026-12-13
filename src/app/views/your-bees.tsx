import type { Messages } from "../messages/index.js";
import type { Batch, BatchKind, Batches, BatchSpecimen, GenusFound, TaxaFound, YearOfBees } from "../your-bees.js";
import { specimenHref } from "../record.js";
import { inatObservationUrl } from "../inat-link.js";
import { taxonHref } from "../taxonomy.js";
import { DataTable, EmptyState, Meta, PageHeader, Tabs, TaxonName } from "./components/index.js";

/**
 * "Your bees" (beeline-fiay, beeline-xegx): a volunteer's own bees, by the
 * year they were collected and by when experts identified them. The start of
 * the student report's replacement: about the volunteer's own bees, and always
 * current, where the old report was a 29-page PDF a season, mostly about the
 * whole atlas (docs/research/melittoflora.md).
 */
export function YourBeesPage({ m, years, batches }: { m: Messages; years: YearOfBees[]; batches: Batches }) {
  const t = m.yourBees;
  return (
    <>
      <PageHeader title={t.heading} lede={t.lede} />
      <YourBeesTabs m={m} current="identifications" />
      <h2>{t.byYear.heading}</h2>
      <Meta block>{t.byYear.intro}</Meta>
      {years.length === 0 ? <EmptyState>{t.byYear.empty}</EmptyState> : <YearChart m={m} years={years} />}
      <h2>{t.batches.heading}</h2>
      <Meta block>
        {t.batches.intro}
        {batches.undated !== null && batches.undated > 0 && <> {t.batches.undated(batches.undated)}</>}
      </Meta>
      {batches.batches.length === 0 ? <EmptyState>{t.batches.empty}</EmptyState> : <BatchList m={m} batches={batches.batches} />}
    </>
  );
}

/** The four parts of a year's bar, finest first, as the legend and the table list them. */
const PARTS = ["species", "genus", "coarser", "none"] as const;

/**
 * One stacked bar per collection year: how many bees, and how far each is
 * identified. Drawn on the server as SVG, so it needs no script and prints;
 * the same numbers are in the table below it, and each bar carries them as
 * its title for a pointer that rests on it. One blue ordinal ramp, finest
 * darkest, with grey for none (components.css), validated light and dark.
 */
export function YearChart({ m, years }: { m: Messages; years: YearOfBees[] }) {
  const t = m.yourBees.byYear;
  const W = 640;
  const H = 240;
  const left = 48;
  const bottom = 24;
  const top = 8;
  const max = Math.max(1, ...years.map((y) => y.collected));
  const step = niceStep(max);
  const ceiling = Math.ceil(max / step) * step;
  const slot = (W - left) / years.length;
  const barW = Math.min(40, slot * 0.6);
  const y = (v: number) => top + (H - top - bottom) * (1 - v / ceiling);
  const ticks: number[] = [];
  for (let v = 0; v <= ceiling; v += step) ticks.push(v);
  return (
    <figure class="bee-chart">
      <ul class="bee-chart-legend">
        {PARTS.map((p) => (
          <li class={`part-${p}`}>{t.legend[p]}</li>
        ))}
      </ul>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t.chartLabel}>
        <g class="grid">
          {ticks.map((v) => (
            <line x1={left} x2={W} y1={y(v)} y2={y(v)} />
          ))}
        </g>
        <g class="axis">
          {ticks.map((v) => (
            <text x={left - 8} y={y(v) + 4} text-anchor="end">
              {m.format.number(v)}
            </text>
          ))}
          {years.map((yr, i) => (
            <text x={left + slot * i + slot / 2} y={H - 6} text-anchor="middle">
              {String(yr.season)}
            </text>
          ))}
        </g>
        {years.map((yr, i) => {
          const x = left + slot * i + slot / 2 - barW / 2;
          const shown = PARTS.filter((p) => yr[p] > 0);
          let below = 0;
          return (
            <g>
              <title>{t.title(yr.season, yr.collected, yr.species, yr.genus, yr.coarser, yr.none)}</title>
              {shown.map((p, j) => {
                const y1 = y(below + yr[p]);
                const y2 = y(below);
                below += yr[p];
                const last = j === shown.length - 1;
                // A 2px gap of surface between parts, and a rounded end only
                // on the top of the bar, away from the baseline.
                const h = Math.max(0.5, y2 - y1 - (last ? 0 : 2));
                return last ? <path class={`part-${p}`} d={roundTop(x, y1, barW, h, 4)} /> : <rect class={`part-${p}`} x={x} y={y1 + 2} width={barW} height={h} />;
              })}
            </g>
          );
        })}
      </svg>
      <details>
        <summary>{t.asTable}</summary>
        <DataTable
          rows={years}
          columns={[
            { label: t.col.season, align: "date", cell: (yr) => String(yr.season) },
            { label: t.col.collected, align: "number", cell: (yr) => m.format.number(yr.collected) },
            ...PARTS.map((p) => ({
              label: t.legend[p],
              align: "number" as const,
              cell: (yr: (typeof years)[number]) => m.format.number(yr[p]),
            })),
          ]}
        />
      </details>
    </figure>
  );
}

/** A round number of steps that fits about four gridlines under the tallest bar. */
export function niceStep(max: number): number {
  const raw = max / 4;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  return [1, 2, 2.5, 5, 10].map((k) => k * magnitude).find((s) => s >= raw) ?? magnitude * 10;
}

function roundTop(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}

/**
 * The experts' identifications, a day at a time, newest first: how many of
 * each year's bees, then what kind of identification each was, who made
 * them, and the names, which open. Shared by the front page, which shows
 * the newest few, and /bees, which shows them all.
 */
export function BatchList({ m, batches }: { m: Messages; batches: Batch[] }) {
  const t = m.yourBees.batches;
  return (
    <ul class="batches">
      {batches.map((b) => (
        <li>
          <div class="batch-when">{b.on_or_before ? t.onOrBefore(m.format.day(b.identified_at)) : m.format.day(b.identified_at)}</div>
          <div>{t.identified(b.seasons.map((s) => t.ofSeason(s.count, s.season)), b.determiners.length)}</div>
          <Meta block>{t.kinds(b.kinds.map((k) => kindText(m, k)))}</Meta>
          {b.determiners.length > 0 && <Meta block>{t.by(b.determiners)}</Meta>}
          <details>
            <summary>{t.names(b.names.length)}</summary>
            <ul class="batch-names">
              {b.names.map((n) => (
                <li>
                  {n.previous !== null && (
                    <>
                      <TaxonName rank={n.previous.rank} scientificName={n.previous.scientific_name} qualifier={n.previous.qualifier ?? undefined} />
                      {" → "}
                    </>
                  )}
                  <TaxonName rank={n.rank} scientificName={n.scientific_name} qualifier={n.qualifier ?? undefined} />
                  {n.count > 1 && <> {t.times(n.count)}</>}
                  {/* The specimens themselves, so a volunteer can open the one
                      that changed and see its whole history. */}
                  <span class="batch-specimens">
                    {n.specimens.slice(0, SPECIMENS_LINKED).map((s) => (
                      <>
                        {" "}
                        <SpecimenLink m={m} specimen={s} />
                      </>
                    ))}
                    {n.specimens.length > SPECIMENS_LINKED && " "}
                    {n.specimens.length > SPECIMENS_LINKED && (
                      <details class="batch-more">
                        <summary>{t.andMore(n.specimens.length - SPECIMENS_LINKED)}</summary>
                        {n.specimens.slice(SPECIMENS_LINKED).map((s) => (
                          <>
                            {" "}
                            <SpecimenLink m={m} specimen={s} />
                          </>
                        ))}
                      </details>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        </li>
      ))}
    </ul>
  );
}

/** How many of a name's specimens are linked before the rest fold away. */
const SPECIMENS_LINKED = 10;

/**
 * The specimen's page, and where the specimen has an observation on iNaturalist (beeline-l58q.2), a mark in words
 * after it that goes there: no icon, which a volunteer would have to guess at.
 */
function SpecimenLink({ m, specimen }: { m: Messages; specimen: BatchSpecimen }) {
  const name = specimen.field_number ?? m.yourBees.batches.specimen(specimen.sample_number, specimen.specimen_number);
  return (
    <>
      <a href={specimenHref(specimen.specimen_id)}>{name}</a>
      {specimen.observation_id !== null && (
        <>
          {" "}
          <a class="batch-photo" href={inatObservationUrl(specimen.observation_id)} aria-label={m.yourBees.batches.photoOf(name)}>
            {m.yourBees.batches.photo}
          </a>
        </>
      )}
    </>
  );
}

function kindText(m: Messages, k: BatchKind): string {
  const t = m.yourBees.batches.kind;
  const text =
    k.kind === "finer"
      ? t.finer(k.count, k.from ?? "", k.to ?? "")
      : k.kind === "coarser"
        ? t.coarser(k.count, k.from ?? "", k.to ?? "")
        : t[k.kind](k.count);
  return k.own > 0 ? `${text} ${t.own(k.own, k.count)}` : text;
}

/** Where each tab goes; the pages of Your bees, in order. */
export const YOUR_BEES_TABS = [
  { key: "identifications", href: "/bees" },
  { key: "found", href: "/bees/taxa" },
] as const;

/**
 * The tabs between the pages of Your bees (beeline-fiay): each a view of the
 * volunteer's own bees. The student report's other sections join here as tabs
 * of their own.
 */
export function YourBeesTabs({ m, current }: { m: Messages; current: (typeof YOUR_BEES_TABS)[number]["key"] }) {
  const t = m.yourBees.tabs;
  return <Tabs label={t.label} tabs={YOUR_BEES_TABS.map((tab) => ({ href: tab.href, label: t[tab.key], current: tab.key === current }))} />;
}

/**
 * What the volunteer's bees are (beeline-fiay): every determination of
 * record rolled up to its genus and family, the families largest first. A
 * genus's species open, since a big collection has dozens in Lasioglossum.
 */
export function TaxaFoundPage({ m, found }: { m: Messages; found: TaxaFound }) {
  const t = m.yourBees.found;
  const notYet = found.collected - found.identified;
  // Every bar is against the biggest genus on the page, whichever family it is in.
  const biggest = Math.max(1, ...found.byFamily.flatMap((f) => f.genera.map((g) => g.bees)));
  return (
    <>
      <PageHeader title={m.yourBees.heading} lede={m.yourBees.lede} />
      <YourBeesTabs m={m} current="found" />
      <h2>{t.heading}</h2>
      {/* What can be said is said whether or not any table follows: a
          volunteer with nothing identified still sees what their atlas has. */}
      {found.identified === 0 ? (
        <EmptyState>
          {t.empty}
          {notYet > 0 && <> {t.waiting(notYet)}</>}
          {found.atlas !== null && found.atlas.families > 0 && (
            <> {t.atlasHas(found.atlas.families, found.atlas.genera, found.atlas.species, found.atlas.names)}</>
          )}
        </EmptyState>
      ) : (
        <p>
          {found.atlas === null
            ? t.summary(found.identified, found.species, found.genera, found.families)
            : t.summaryOf(
                found.identified,
                found.atlas.yours.families,
                found.atlas.families,
                found.atlas.yours.genera,
                found.atlas.genera,
                found.atlas.yours.species,
                found.atlas.species,
                found.atlas.names,
              )}
          {notYet > 0 && <> {t.notYet(notYet)}</>}
        </p>
      )}
      {found.notBees > 0 && <Meta block>{t.notBees(found.notBees)}</Meta>}
      {found.byFamily.length > 0 && (
        <>
          <Meta block>
            {t.intro}
            {found.atlas !== null && <> {t.introOthers(found.atlas.names)}</>}
          </Meta>
          {found.byFamily.map((family) => (
            <section class={family.bees === 0 ? "found-family found-none" : "found-family"}>
              <h3>
                {family.name === null ? t.noFamily : <TaxonName rank="family" scientificName={family.name} />}{" "}
                <span class="meta">{family.bees === 0 ? t.noneYet : t.bees(family.bees)}</span>
              </h3>
              {/* A family others named no genus in has no rows to show. */}
              {family.genera.length > 0 && (
                <DataTable columns={[t.col.genus, t.col.bees, t.col.species]}>
                  {family.genera.map((g) => (
                    <GenusRow m={m} genus={g} max={biggest} />
                  ))}
                </DataTable>
              )}
            </section>
          ))}
        </>
      )}
    </>
  );
}

/** How many species a genus row lists before folding them away. */
const SPECIES_SHOWN_OPEN = 4;

function GenusRow({ m, genus, max }: { m: Messages; genus: GenusFound; max: number }) {
  const t = m.yourBees.found;
  const species = (
    <ul class="found-species">
      {genus.species.map((s) => (
        <li>
          {/* The name's own page, where a volunteer can read what is filed under it. */}
          <a href={taxonHref(s)}>
            <TaxonName rank={s.rank} scientificName={s.scientific_name} qualifier={s.qualifier ?? undefined} />
          </a>
          {s.bees > 1 && <> {m.yourBees.batches.times(s.bees)}</>}
        </li>
      ))}
    </ul>
  );
  // Species others have found and the person has not: muted, with how many
  // others have, and folded away, since they are what is still out there
  // rather than what the person did.
  const byOthers =
    genus.byOthers.length === 0 ? null : (
      <details class="found-by-others">
        <summary>{genus.bees === 0 ? t.othersOnly(genus.byOthers.length) : t.othersMore(genus.byOthers.length)}</summary>
        <ul class="found-species">
          {genus.byOthers.map((o) => (
            <li>
              <a href={taxonHref({ rank: "species", scientific_name: o.scientific_name })}>
                <TaxonName rank="species" scientificName={o.scientific_name} />
              </a>{" "}
              <span class="meta">{t.byOthers(o.bees)}</span>
            </li>
          ))}
        </ul>
      </details>
    );
  return (
    <tr class={genus.bees === 0 ? "found-none" : undefined}>
      <td>{genus.name === null ? <Meta>{t.noGenus}</Meta> : <TaxonName rank="genus" scientificName={genus.name} />}</td>
      <td class="found-bees">
        {genus.bees === 0 ? (
          <Meta>{t.noneYet}</Meta>
        ) : (
          <>
            {m.format.number(genus.bees)}
            {/* A bar against the page's biggest genus, so the eye can compare down
                the column; the number beside it is the value. */}
            <span class="found-bar" style={`width: ${Math.max(2, Math.round((100 * genus.bees) / Math.max(1, max)))}%`} aria-hidden="true" />
          </>
        )}
      </td>
      <td>
        {genus.species.length === 0 ? null : genus.species.length <= SPECIES_SHOWN_OPEN ? (
          species
        ) : (
          <details>
            <summary>{t.names(genus.species.length)}</summary>
            {species}
          </details>
        )}
        {genus.toGenusOnly > 0 && genus.name !== null && <Meta block>{t.toGenusOnly(genus.toGenusOnly)}</Meta>}
        {byOthers}
      </td>
    </tr>
  );
}
