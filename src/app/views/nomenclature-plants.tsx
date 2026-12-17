import type { Messages } from "../messages/index.js";
import { ALL, EMPTY_QUERY, listingHref } from "../listings.js";
import { PLANTS_TAB, plantsHref, type PlantList, type PlantsQuery } from "../nomenclature-plants.js";
import { Absent, Button, DataTable, EmptyState, FilterBar, Meta, PageHeader, Pager, Quiet, TaxonName, TextField } from "./components/index.js";
import { NomenclatureTabs } from "./nomenclature-tabs.js";

/**
 * Nomenclature's Plants tab (beeline-dha8.1; src/app/nomenclature-plants.ts
 * says what a row is). Names and counts only, for everyone signed in.
 */
export function PlantsIndex({ m, query, list }: { m: Messages; query: PlantsQuery; list: PlantList }) {
  const t = m.taxonomy.plants;
  return (
    <>
      <PageHeader title={m.taxonomy.title} lede={t.lede} />
      <NomenclatureTabs m={m} current="plants" />
      <FilterBar
        action={PLANTS_TAB}
        actions={
          <>
            <Button>{m.taxonomy.apply}</Button>
            <a class="button outlined" href={PLANTS_TAB}>
              {m.taxonomy.clear}
            </a>
          </>
        }
      >
        <TextField id="q" name="q" label={t.search} value={query.search} hint={t.searchHint} />
      </FilterBar>
      <Meta block>{t.found(list.total)}</Meta>
      {list.rows.length === 0 ? (
        <EmptyState>{query.search === "" ? t.empty : t.nothingFound}</EmptyState>
      ) : (
        <DataTable
          rows={list.rows}
          columns={[
            {
              label: t.colName,
              cell: (row) => (
                <>
                  <TaxonName rank={row.rank} scientificName={row.scientificName} vernacular={row.commonName} vernacularShown />
                  {row.commonName !== null && row.commonName !== "" && <Quiet block>{row.commonName}</Quiet>}
                </>
              ),
            },
            { label: t.colRank, cell: (row) => row.rank },
            { label: t.colFamily, cell: (row) => (row.family === null ? <Absent label={m.absence.notRecorded} /> : row.family) },
            {
              label: t.colSamples,
              align: "number",
              cell: (row) => (
                // The listing's host filter matches part of a name, so a
                // genus's link also finds the samples hosted on its species;
                // and it has no filter that leaves out trap samples, so the
                // link also finds samples whose trap was near this plant,
                // which the count leaves out.
                <a href={listingHref("/samples", EMPTY_QUERY, { scope: ALL, host: row.scientificName })} aria-label={t.samplesOf(row.scientificName)}>
                  {m.format.number(row.samples)}
                </a>
              ),
            },
            {
              label: t.colList,
              cell: (row) =>
                row.list === null ? (
                  <Absent label={m.absence.notRecorded} />
                ) : row.list.depth === 0 ? (
                  t.listed
                ) : (
                  <>
                    {t.under} <TaxonName rank={row.list.rank} scientificName={row.list.entry} />
                  </>
                ),
            },
          ]}
        />
      )}
      <Pager
        summary={m.taxonomy.pageOf(list.page, list.pages)}
        previousHref={list.page > 1 ? plantsHref(query, { page: list.page - 1 }) : null}
        nextHref={list.page < list.pages ? plantsHref(query, { page: list.page + 1 }) : null}
        previousLabel={m.taxonomy.previous}
        nextLabel={m.taxonomy.next}
      />
      {list.leftOut > 0 && <Meta block>{t.leftOut(list.leftOut)}</Meta>}
    </>
  );
}
