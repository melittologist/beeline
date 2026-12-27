import { Zip, ZipDeflate } from "fflate";
import { sql, type Kysely } from "kysely";
import {
  dateIdentified,
  identifiedByID,
  OUTSIDE,
  pagedStream,
  ROUND_TRIP_COLUMNS,
  SPECIMEN_CSV_HEADER,
  SPECIMEN_DWC_COLUMNS,
  SPECIMEN_OWN_COLUMNS,
  specimenCsvRow,
  type Page,
  type SpecimenRow,
} from "./listings.js";
import type { CsvTiming } from "./request-timing.js";

/**
 * The specimens CSV's columns the archive leaves out. A host's common name is
 * for people reading Beeline's own downloads; the archive is what goes to
 * Ecdysis and GBIF, and it carries scientific names only (Peter, 2026-11-14:
 * the listings CSV and the API carry the common name, the archive and labels
 * do not). The columns that serve loading an edited download back into
 * Beeline (beeline-kgyd) are Beeline's bookkeeping and mean nothing to a
 * museum database. Caste is not here: the archive writes it under its Darwin
 * Core term, `caste`, beside `sex`, so it is a declared column and is kept out
 * of the undeclared ones by `ARCHIVE_DECLARED_OWN`.
 */
const NOT_IN_ARCHIVE = new Set<string>(["hostCommonName", ...ROUND_TRIP_COLUMNS]);

/** The CSV columns the archive writes under a Darwin Core term of its own list, so they are not also written undeclared. */
const ARCHIVE_DECLARED_OWN = new Set<string>(["caste"]);

/**
 * The higher classification the occurrence row carries, as the Darwin Core
 * terms, from the animal tree (beeline-t54r). GBIF places a name by its
 * classification where it does not know the name itself: a genus or a rank it
 * does not use falls all the way to "Animalia" without one.
 */
export const CLASSIFICATION_RANKS = ["kingdom", "phylum", "class", "order", "family", "subfamily", "tribe", "subtribe", "genus", "subgenus"] as const;
export type ClassificationRank = (typeof CLASSIFICATION_RANKS)[number];
/** One specimen's classification; a rank the tree has no ancestor at is absent. */
export type Classification = Partial<Record<ClassificationRank, string>>;

/**
 * The archives' Darwin Core columns, in the order they are written and
 * declared. They are the staff download's (`SPECIMEN_DWC_COLUMNS`) with
 * `recordNumber` after `fieldNumber`, `caste` after `sex`, and the higher
 * classification after the name. The download keeps its own list: an edited
 * copy of it is loaded back by position and name, so a change made for
 * Ecdysis and GBIF must not move a column there.
 */
export const ARCHIVE_DWC_COLUMNS = [
  ...SPECIMEN_DWC_COLUMNS.flatMap((c) =>
    c === "fieldNumber" ? [c, "recordNumber"] : c === "sex" ? [c, "caste"] : [c],
  ),
  ...CLASSIFICATION_RANKS,
] as const;

/** Beeline's own columns, which follow the declared ones undeclared. */
const ARCHIVE_OWN_COLUMNS = SPECIMEN_OWN_COLUMNS.filter((c) => !NOT_IN_ARCHIVE.has(c) && !ARCHIVE_DECLARED_OWN.has(c));

/** Where the staff download's row holds each column, so the archive reads the cells the download writes rather than copying their code. */
const CSV_AT = new Map<string, number>(SPECIMEN_CSV_HEADER.map((c, i) => [c, i]));

/**
 * The staff download's cells for one specimen, read by column name. Both
 * archives take most of their cells from here, so a cell the download changes
 * changes in each of them (the upload archive, src/app/ecdysis-upload.ts, is
 * the second user).
 */
export function csvCellsOf(r: SpecimenRow, page: Page<SpecimenRow>): (name: string) => unknown {
  const csv = specimenCsvRow(r, page);
  return (name) => {
    const at = CSV_AT.get(name);
    if (at === undefined) throw new Error(`the specimens download has no column ${name}`);
    return csv[at];
  };
}

/**
 * One occurrence row. Most cells are the staff download's, taken by name. The
 * numbers follow Darwin Core's definitions here and not in the download
 * (Peter, 2026-11-18):
 * - `fieldNumber` is the sample's number, the collecting event's;
 * - `recordNumber` is the specimen within the sample, `<sample>.<specimen>`,
 *   as Joel Gardner writes it in his uploads;
 * - `catalogNumber` is the one Ecdysis reported; failing that, for a program
 *   with a catalog prefix, the prefix and the label number; failing that,
 *   empty. A specimen with no label number gets no made-up catalog number.
 *   The fallback is the archive's guess at the number the museum will assign
 *   when it takes the record; it is not a fact. `specimen_catalog_number`
 *   still holds only what Ecdysis reported, and nothing here writes to it.
 */
export function archiveRow(r: SpecimenRow, page: Page<SpecimenRow>, ctx: { catalogPrefix: string | null; classification: Classification | undefined }): unknown[] {
  const csv = specimenCsvRow(r, page);
  const own: Record<string, unknown> = {
    fieldNumber: r.sample_number,
    recordNumber: `${r.sample_number}.${r.specimen_number}`,
    catalogNumber: r.catalog_number ?? (ctx.catalogPrefix !== null && r.field_number !== null ? `${ctx.catalogPrefix}${r.field_number}` : null),
    caste: r.caste,
    ...Object.fromEntries(CLASSIFICATION_RANKS.map((rank) => [rank, ctx.classification?.[rank] ?? null])),
  };
  return [...ARCHIVE_DWC_COLUMNS, ...ARCHIVE_OWN_COLUMNS].map((c) => (c in own ? own[c] : csv[CSV_AT.get(c)!]));
}
import type { Database, DeterminationQualifier } from "../model.js";

/**
 * One program's specimens for a calendar year as a Darwin Core archive
 * (https://dwc.tdwg.org/text/), written nightly and offered to admins on
 * /exports (src/app/program-archives.ts): the columns of the specimens CSV, zipped with
 * a `meta.xml` that maps each to its Darwin Core term, and with what a flat
 * file cannot carry — every determination of every specimen, in the
 * Identification extension. `determination` is append-only and the CSV holds
 * only the determination of record; Ecdysis (Symbiota) and GBIF both read an
 * archive's identification history.
 *
 * It is for operations and for validating against GBIF's and Symbiota's
 * readers, and the page says not to upload it anywhere: what each program
 * publishes is undecided — the dataset metadata, the identifiers and the
 * embargo. The archives carry true coordinates, a rare host plant's included,
 * as every export does until an atlas says otherwise (Peter, 2026-11-20).
 * Which volunteer determinations go downstream is the atlas staff's call after
 * downloading (beeline-pyr), so every determination is in the file.
 *
 * - `occurrence.tsv`, the core: one row per specimen behind an `id`, in the
 *   archive's own columns (`ARCHIVE_DWC_COLUMNS`). Most cells are the CSV's, but
 *   the list is not: the archive adds `recordNumber`, `caste` and the higher
 *   classification, and writes the numbers as Darwin Core defines them (see
 *   `archiveRow`). Only the Darwin Core columns are declared in `meta.xml`;
 *   Beeline's own (geoprivacy, coordinate provenance, the atlas) follow them
 *   undeclared, so a reader of the archive ignores them and a person opening
 *   the file still sees them.
 * - `identification.tsv`, the extension: one row per determination, oldest
 *   first, joined to the core by `coreid`, with Symbiota's flag for the
 *   current one, then the determination's own sex and caste, declared as
 *   Darwin Core terms; whether an expert made it follows undeclared.
 *
 * `id` is the specimen's `entity_id`, which joins the two files.
 * `occurrenceID` is blank: Beeline mints none, and a specimen gets one from
 * the museum database its record reaches (ADR 0008, amended 2026-10-23).
 * `fieldNumber` is the sample's number and `recordNumber` the specimen within
 * it; `catalogNumber` is the museum's where Ecdysis has reported one, else the
 * program's catalog prefix and the label number, else empty. Symbiota keeps
 * the `id` as the record's key in a collection, so it has to stay put between
 * uploads, and it does wherever an upload could come from:
 * a rebuild redraws it (ADR 0002), but only the sandbox is ever rebuilt, and no
 * archive the sandbox writes will be uploaded to GBIF or Ecdysis (Peter,
 * 2026-10-10). Production is migrated, never rebuilt (ADR 0006).
 *
 * Tab-separated with nothing quoted, as GBIF's IPT writes archives: a tab or a
 * line break inside a value becomes a space, and nothing is formula-guarded,
 * since an archive is read by programs rather than opened in a spreadsheet.
 * No `eml.xml` yet: the metadata names a publisher and a contact, which is
 * the program's to say.
 */

/**
 * A program as the archive sees it: the listing scope that selects its
 * specimens, or null where none can yet.
 *
 * A sample's program is stated, not derived (CONTEXT.md, Program): its
 * collecting event's program where it belongs to one, else the atlas it fell
 * in, else Master Melittology. No sample belongs to an event yet, so an
 * atlas's specimens are the ones collected on its ground and Master
 * Melittology's are those no atlas covers — the listing's `outside`. The BLM
 * surveys are the program that rule leaves out on purpose: their samples will
 * arrive through their own pipeline (field entry, and a collecting event that
 * says whose day it was), and a BLM sample taken in New Mexico is BLM's and
 * not the New Mexico Bee Atlas's, though it fell on that atlas's ground. Until
 * that pipeline exists Beeline holds none of them and offers no archive; when
 * it does, the archives must select by the sample's program, never by where it
 * fell, or BLM's samples land in the atlas archives.
 */
export interface ProgramArchive {
  code: string;
  name: string;
  scope: string | null;
}

/** Master Melittology: the program a sample belongs to when no atlas and no event claims it. */
const CATCH_ALL_PROGRAM = "MM";

/** Every program, by name (Peter, 2026-10-26), with the scope its archive reads. */
export async function programArchives(db: Kysely<Database>): Promise<ProgramArchive[]> {
  const rows = await db
    .selectFrom("program as p")
    // A program has records by geography where atlas_region assigns it states (schema/010).
    .leftJoin(
      (eb) => eb.selectFrom("atlas_region").select("atlas_region.atlas_id").distinct().where("atlas_region.atlas_id", "is not", null).as("g"),
      (join) => join.onRef("g.atlas_id", "=", "p.entity_id"),
    )
    .select(["p.code", "p.name", sql<string | null>`CASE WHEN g.atlas_id IS NOT NULL THEN p.code END`.as("atlas_code")])
    .orderBy("p.name")
    .execute();
  return rows.map((r) => ({
    code: r.code,
    name: r.name,
    scope: r.atlas_code ?? (r.code === CATCH_ALL_PROGRAM ? OUTSIDE : null),
  }));
}

export const DWC = "http://rs.tdwg.org/dwc/terms/";

/** One determination, as the Identification extension carries it. */
export interface IdentificationRow {
  specimen_id: number;
  /** The determination's own id (`determination.entity_id`). */
  determination_id: number;
  scientific_name: string;
  authorship: string | null;
  rank: string;
  qualifier: DeterminationQualifier | null;
  verbatim_identification: string | null;
  determiner: string | null;
  determiner_orcid: string | null;
  determined_on: Date | string | null;
  determined_on_precision: "month" | "year" | null;
  sex: string | null;
  caste: string | null;
  /** Whether it counts as an expert's (determination_judged); written as the archive's identifiedByExpert. */
  counts_as_expert: boolean;
  of_record: boolean;
}

export const SYMBIOTA = "https://symbiota.org/terms/";

/**
 * The identification columns meta.xml declares: the header each is written
 * under and the term it maps to. All Darwin Core but `identificationIsCurrent`. Darwin Core
 * cannot say which identification is current — GBIF reads the current one off
 * the occurrence — and Symbiota, which Ecdysis runs, marks it with its own
 * term, as 1 or 0, and imports every identification as not current without
 * it (SpecUploadBase.php, checked by importing an archive into Symbiota
 * 3.x on 2026-10-10).
 */
export const IDENTIFICATION_TERMS: readonly (readonly [header: string, term: string])[] = [
  ...(
    [
      "scientificName",
      "scientificNameAuthorship",
      "taxonRank",
      "identificationQualifier",
      "verbatimIdentification",
      "identifiedBy",
      "identifiedByID",
      "dateIdentified",
    ] as const
  ).map((t) => [t, `${DWC}${t}`] as const),
  ["identificationIsCurrent", `${SYMBIOTA}identificationIsCurrent`],
  // Sex and caste are part of an identification (Peter, 2026-11-20): an earlier determination may have said
  // something else than the one of record. They sit after the Symbiota flag because that is where the file
  // already held them, before they were declared.
  ...(["sex", "caste"] as const).map((t) => [t, `${DWC}${t}`] as const),
];

/**
 * Beeline's own, with no term on the identification: whether an expert made
 * the determination, which the core also carries undeclared.
 */
export const IDENTIFICATION_OWN_COLUMNS = ["identifiedByExpert"] as const;

/** Every determination of these specimens, each specimen's oldest first. */
export async function identificationsOf(db: Kysely<Database>, specimenIds: number[]): Promise<IdentificationRow[]> {
  if (specimenIds.length === 0) return [];
  const rows = await db
    .selectFrom("determination_judged as d")
    .innerJoin("animal as an", "an.entity_id", "d.animal_id")
    .leftJoin("person as p", "p.entity_id", "d.determiner_id")
    .leftJoin("person_orcid_of_record as po", "po.person_id", "d.determiner_id")
    .leftJoin("determination_of_record as dor", "dor.entity_id", "d.entity_id")
    .where("d.specimen_id", "in", specimenIds)
    .select((eb) => [
      "d.specimen_id",
      "d.entity_id as determination_id",
      "an.scientific_name",
      "an.authorship",
      "an.rank",
      "d.qualifier",
      "d.verbatim_identification",
      eb.fn.coalesce("p.display_name", "d.determiner_name").as("determiner"),
      "po.orcid as determiner_orcid",
      "d.determined_on",
      "d.determined_on_precision",
      "d.sex",
      "d.caste",
      "d.counts_as_expert",
      eb("dor.entity_id", "is not", null).as("of_record"),
    ])
    .orderBy("d.specimen_id")
    .orderBy("d.recorded_at")
    .orderBy("d.entity_id")
    .execute();
  return rows.map((r) => ({
    ...r,
    specimen_id: Number(r.specimen_id),
    determination_id: Number(r.determination_id),
    counts_as_expert: Boolean(r.counts_as_expert),
    of_record: Boolean(r.of_record),
  })) as IdentificationRow[];
}

/**
 * The higher classification of every animal in the tree, by animal id: the
 * ranks `CLASSIFICATION_RANKS` names that sit at or above it, found by walking
 * up the tree (`animal_tree`). A classification belongs to the animal and not to the
 * specimen, so it is built once for a whole run of archives from the tree alone
 * (a few thousand nodes) and each specimen's is looked up by the animal its
 * determination of record names. Asking per page of specimens instead scanned
 * every determination 190 times a night (beeline-8dx9.8). An animal with
 * no ancestor at a rank has none written for it.
 */
export async function classificationsByAnimal(db: Kysely<Database>): Promise<Map<number, Classification>> {
  const result = await sql<{ animal_id: number | bigint; rank: ClassificationRank; scientific_name: string }>`
    WITH RECURSIVE walk(animal_id, rank, scientific_name, filed_under_id) AS (
      SELECT entity_id, rank, scientific_name, filed_under_id FROM animal_tree
      UNION ALL
      SELECT w.animal_id, up.rank, up.scientific_name, up.filed_under_id
      FROM walk w
      JOIN animal_tree up ON up.entity_id = w.filed_under_id
    )
    SELECT animal_id, rank, scientific_name FROM walk
    WHERE rank IN (${sql.join([...CLASSIFICATION_RANKS])})`.execute(db);
  const found = new Map<number, Classification>();
  for (const r of result.rows) {
    const id = Number(r.animal_id);
    found.set(id, { ...found.get(id), [r.rank]: r.scientific_name });
  }
  return found;
}

const identificationRow = (r: IdentificationRow): unknown[] => [
  r.specimen_id,
  r.scientific_name,
  r.authorship,
  r.rank,
  r.qualifier,
  r.verbatim_identification,
  r.determiner,
  identifiedByID(r.determiner_orcid),
  dateIdentified(r.determined_on, r.determined_on_precision),
  r.of_record ? 1 : 0,
  r.sex,
  r.caste,
  String(r.counts_as_expert),
];

/** One cell: empty for nothing, and no tab or line break to end it early. */
export function tabCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
  return text.replace(/[\t\r\n]+/g, " ");
}

export const tabLine = (row: readonly unknown[]) => `${row.map(tabCell).join("\t")}\n`;

export const fields = (terms: readonly string[]) =>
  terms.map((term, i) => `    <field index="${i + 1}" term="${term}"/>`).join("\n");

/**
 * The descriptor: which file is which, and which column holds which term.
 * `coreTerms` and `identificationTerms` are the terms of the columns after
 * the id, in order; the comments say what follows them undeclared.
 */
export const archiveDescriptor = (
  coreTerms: readonly string[],
  identificationTerms: readonly string[],
  opts: { coreComment?: string; identificationComment?: string } = {},
) => `<?xml version="1.0" encoding="UTF-8"?>
<archive xmlns="http://rs.tdwg.org/dwc/text/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://rs.tdwg.org/dwc/text/ http://rs.tdwg.org/dwc/text/tdwg_dwc_text.xsd">
  <core encoding="UTF-8" fieldsTerminatedBy="\\t" linesTerminatedBy="\\n" fieldsEnclosedBy="" ignoreHeaderLines="1" rowType="${DWC}Occurrence">
    <files><location>occurrence.tsv</location></files>
    <id index="0"/>
${fields(coreTerms)}
${opts.coreComment === undefined ? "" : `    <!-- ${opts.coreComment} -->\n`}  </core>
  <extension encoding="UTF-8" fieldsTerminatedBy="\\t" linesTerminatedBy="\\n" fieldsEnclosedBy="" ignoreHeaderLines="1" rowType="${DWC}Identification">
    <files><location>identification.tsv</location></files>
    <coreid index="0"/>
${fields(identificationTerms)}
${opts.identificationComment === undefined ? "" : `    <!-- ${opts.identificationComment} -->\n`}  </extension>
</archive>
`;

/** The program archives' descriptor. */
export const metaXml = () =>
  archiveDescriptor(
    ARCHIVE_DWC_COLUMNS.map((t) => `${DWC}${t}`),
    IDENTIFICATION_TERMS.map(([, term]) => term),
    {
      coreComment: `Columns ${ARCHIVE_DWC_COLUMNS.length + 1} onwards are Beeline's own and have no Darwin Core term: ${ARCHIVE_OWN_COLUMNS.join(", ")}.`,
      identificationComment: `Columns ${IDENTIFICATION_TERMS.length + 1} onwards are Beeline's own and have no term: ${IDENTIFICATION_OWN_COLUMNS.join(", ")}.`,
    },
  );

/** A page of specimens with every determination of each. */
export interface ArchivePage extends Page<SpecimenRow> {
  identifications: IdentificationRow[];
  /** sample_id → the British Columbia regional district its point lies in; only the upload to Ecdysis reads it. */
  districts?: Map<number, string>;
}

/**
 * What differs between the archives this module streams: the `meta.xml`, the
 * header and the rows of each of the two files. The program archives' layout
 * is the default; the upload to Ecdysis has its own
 * (src/app/ecdysis-upload.ts). Both files' first cell is the id that joins
 * them.
 */
export interface ArchiveLayout {
  meta: string;
  occurrenceHeader: readonly string[];
  /** The occurrence rows of a page, each starting with the specimen's id. */
  occurrenceRows(page: ArchivePage): unknown[][];
  identificationHeader: readonly string[];
  /** The identification rows of a page, each starting with the id of the specimen it belongs to. */
  identificationRows(page: ArchivePage): unknown[][];
}

/** The program archives' layout: every column of `ARCHIVE_DWC_COLUMNS`, then Beeline's own, undeclared. */
export function programArchiveLayout(opts: {
  catalogPrefix: string | null;
  classifications: Map<number, Classification>;
}): ArchiveLayout {
  return {
    meta: metaXml(),
    occurrenceHeader: ["id", ...ARCHIVE_DWC_COLUMNS, ...ARCHIVE_OWN_COLUMNS],
    occurrenceRows: (page) =>
      page.rows.map((r) => [
        r.specimen_id,
        ...archiveRow(r, page, {
          catalogPrefix: opts.catalogPrefix,
          classification: r.animal_id === null ? undefined : opts.classifications.get(r.animal_id),
        }),
      ]),
    identificationHeader: ["coreid", ...IDENTIFICATION_TERMS.map(([header]) => header), ...IDENTIFICATION_OWN_COLUMNS],
    identificationRows: (page) => page.identifications.map(identificationRow),
  };
}

/**
 * The archive as a stream, a page of the listing at a time. A ZIP holds its
 * files one after another, so the core streams out as it is written while
 * the identifications wait, compressed, until the core is finished. That
 * wait is held in memory, and it is small: every determination in the dev
 * store (272,906 of them, all programs at once) compresses to 1.6 MB, where
 * a second pass over the listing to avoid it would cost the ~20 s the first
 * one does.
 */
export function specimenArchiveStream(
  fetch: (limit: number, offset: number) => Promise<ArchivePage>,
  opts: {
    timing?: CsvTiming;
    catalogPrefix?: string | null;
    classifications?: Map<number, Classification>;
    /** The files' columns; the program archives' where absent. */
    layout?: ArchiveLayout;
  } = {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const layout =
    opts.layout ??
    programArchiveLayout({
      catalogPrefix: opts.catalogPrefix ?? null,
      classifications: opts.classifications ?? new Map<number, Classification>(),
    });
  const out: Uint8Array[] = [];
  // The zip hands over a file that waited for another, and its own ending, after the call that finished them has
  // returned (fflate 0.8.4), so an error is kept for `take` rather than thrown where nothing would catch it.
  let failure: Error | null = null;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const zip = new Zip((err, chunk, final) => {
    if (err) failure = err;
    else out.push(chunk);
    if (err || final) finish();
  });
  const take = () => {
    if (failure !== null) throw failure;
    return out.splice(0);
  };
  let core: ZipDeflate;
  let identifications: ZipDeflate;
  const file = (name: string) => {
    const f = new ZipDeflate(name, { level: 6 });
    zip.add(f);
    return f;
  };
  return pagedStream(
    "specimens archive",
    fetch,
    {
      head: () => {
        file("meta.xml").push(encoder.encode(layout.meta), true);
        core = file("occurrence.tsv");
        core.push(encoder.encode(tabLine(layout.occurrenceHeader)));
        identifications = file("identification.tsv");
        identifications.push(encoder.encode(tabLine(layout.identificationHeader)));
        return take();
      },
      page: (page) => {
        core.push(encoder.encode(layout.occurrenceRows(page).map(tabLine).join("")));
        identifications.push(encoder.encode(layout.identificationRows(page).map(tabLine).join("")));
        return take();
      },
      tail: async () => {
        core.push(new Uint8Array(0), true);
        identifications.push(new Uint8Array(0), true);
        zip.end();
        await finished;
        return take();
      },
    },
    opts.timing,
  );
}
