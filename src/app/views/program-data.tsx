import type { Child } from "hono/jsx";
import type { Messages } from "../messages/index.js";
import type { EcdysisCollection } from "../../fetch-ecdysis.js";
import { readsWholeCollection, yearAssociationsHref } from "../ecdysis-upload.js";
import { programDataHref, type ProgramDataAccess } from "../programs.js";
import { type AllYearsEntry, type ArchiveEntry, type ArchiveManifest, type ChecklistEntry } from "../program-archives.js";
import type { ExportFile } from "./exports.js";
import { CHANGES_FROM_DAY } from "../../legacy-export-history.js";
import { Button, Callout, DataTable, EmptyState, Field, FilterBar, Meta, PageHeader, Step, Steps } from "./components/index.js";

/**
 * The program's collection in Ecdysis, as far as the tab shows it: its host plant associations file for each year.
 * The tab no longer offers the specimens file for uploading to Ecdysis (Peter, 2026-11-30). The routes and the code
 * behind it remain (src/app/ecdysis-upload.ts) for Washington; bringing the file back means building that part of
 * the page again, with a separate form for each year so that a choice about hidden locations cannot carry over from
 * one year to another.
 */
export interface EcdysisUploadSection {
  collection: EcdysisCollection;
  /** The years with labelled specimens, newest first, each with a host plant associations file of its own; empty where the collection is not read whole. */
  associationYears: Array<{ year: number; specimens: number }>;
}

/** What the page knows about the program's nightly archives. */
export interface ProgramArchives {
  /** The program's ground: null where it has none, which has no archive. */
  scope: string | null;
  /** Null before the first night that wrote archives. */
  manifest: ArchiveManifest | null;
}

/**
 * A program's Data tab (beeline-q8di): the files that leave Beeline for it.
 * For the program's leads and for admins, since the files hold collectors'
 * names and true coordinates (`programDataAccess` states who and why). In
 * order: its old Beeline records; the files by year; and the instructions for
 * loading them into Ecdysis. Beeline records no licence or privacy policy: a
 * program's lead applies both after exporting (Peter, 2026-11-30, beeline-e2om).
 */
export function ProgramData({
  m,
  program,
  tabs,
  archives,
  ecdysis,
  occurrences,
  allYearsOccurrences,
  changedSince,
}: {
  m: Messages;
  program: ProgramDataAccess;
  /** The program page's tab bar, drawn above the heading's content. */
  tabs: Child;
  archives: ProgramArchives;
  ecdysis: EcdysisUploadSection | null;
  /** This program's occurrences files in the legacy system's format, by year; empty before a night has written them. */
  occurrences: Map<number, ExportFile>;
  /** The occurrences file of every year of this program together, in the legacy format, which admins download beside its every-year archive; null before a night has written it. */
  allYearsOccurrences: ExportFile | null;
  /** The file the night wrote of this program's rows changed since cutover, which the "changed since" download is cut from; null before the first night. */
  changedSince: ExportFile | null;
}) {
  const d = m.programData;
  const entries = archives.manifest?.entries.filter((a) => a.program === program.code) ?? [];
  return (
    <>
      <PageHeader title={d.title(program.name)} lede={d.intro} />
      {tabs}
      <OldBeelineFiles m={m} program={program} />
      <FilesByYear m={m} program={program} ecdysis={ecdysis} archives={archives} entries={entries} occurrences={occurrences} allYearsOccurrences={allYearsOccurrences} />
      {changedSince !== null && <ChangedSince m={m} program={program} file={changedSince} />}
      {ecdysis !== null && readsWholeCollection(ecdysis.collection) && <Instructions m={m} />}
    </>
  );
}

/** A refusal shown at the address of a request that was refused: the sentence, and the way back to the tab. */
export function ProgramDataRefusal({ m, code, text }: { m: Messages; code: string; text: string }) {
  return (
    <>
      <PageHeader title={m.programData.refusedHeading} />
      <Callout tone="warning">{text}</Callout>
      <p>
        <a href={programDataHref(code)}>{m.programData.backToTab}</a>
      </p>
    </>
  );
}

/** Where a program's archive file is downloaded from. */
const dwcaHref = (code: string, file: string) => `${programDataHref(code)}/dwca/${file}`;

/**
 * The program's pages about its old Beeline records (beeline-xazg). Its occurrences files, in the legacy system's
 * format, are one for each year and so are a column of the files by year, not here.
 */
function OldBeelineFiles({ m, program }: { m: Messages; program: ProgramDataAccess }) {
  const d = m.programData;
  const base = programDataHref(program.code);
  return (
    <>
      <h2>{d.legacyHeading}</h2>
      <p>{d.legacyIntro}</p>
      <p>
        <a href={`${base}/changes`}>{d.legacyChangesLink}</a>
        <br />
        <a href={`${base}/held-back`}>{d.legacyHeldBackLink}</a>
      </p>
    </>
  );
}

/**
 * Every file the tab offers, by year (beeline-8dx9.28): one row for each year that has any, newest first, and in it
 * each download available for that year, side by side as plain links: the host plant associations file (only for a
 * collection Beeline reads whole, so not Washington's), the occurrences file in the old Beeline's format, and, for
 * admins, the nightly Darwin Core archive. The introduction and the empty state are built from the columns this
 * reader sees. Below the table, for admins, the files for every year together.
 */
function FilesByYear({
  m,
  program,
  ecdysis,
  archives,
  entries,
  occurrences,
  allYearsOccurrences,
}: {
  m: Messages;
  program: ProgramDataAccess;
  ecdysis: EcdysisUploadSection | null;
  archives: ProgramArchives;
  entries: ArchiveEntry[];
  occurrences: Map<number, ExportFile>;
  allYearsOccurrences: ExportFile | null;
}) {
  const d = m.programData;
  const e = d.ecdysis;
  // Yearly associations files exist only for a collection Beeline reads whole; Washington is read as a dataset.
  const withAssociations = ecdysis !== null && readsWholeCollection(ecdysis.collection);
  // The nightly archives are for admins only (Peter, 2026-11-30).
  const showArchives = program.admin;
  const associations = new Map((ecdysis?.associationYears ?? []).map((y) => [y.year, y.specimens] as const));
  const archiveByYear = new Map(entries.map((a) => [a.year, a] as const));
  const archivesHere = showArchives && archives.manifest !== null && archives.scope !== null;
  const years = [...new Set([...associations.keys(), ...occurrences.keys(), ...(archivesHere ? archiveByYear.keys() : [])])].sort((a, b) => b - a);
  const allYears = archivesHere ? archives.manifest!.allYears?.find((a) => a.program === program.code) ?? null : null;
  const checklist = archivesHere ? archives.manifest!.checklists?.find((c) => c.program === program.code) ?? null : null;
  return (
    <>
      <h2>{d.filesHeading}</h2>
      <p>{d.filesIntro({ associations: withAssociations, archives: showArchives, occurrences: occurrences.size > 0 })}</p>
      {years.length === 0 ? (
        <EmptyState>
          {showArchives ? (archives.scope === null ? d.archiveNone(program.code) : archives.manifest === null ? d.archivesMissing : d.noSpecimens) : d.noFiles}
        </EmptyState>
      ) : (
        <DataTable
          rows={years}
          columns={[
            { label: d.colYear, align: "date", cell: (year) => year },
            ...(withAssociations && ecdysis !== null
              ? [
                  {
                    label: e.colAssociationsFile,
                    cell: (year: number) => {
                      const holds = associations.get(year);
                      return (
                        holds !== undefined && (
                          <>
                            <a href={yearAssociationsHref(ecdysis.collection, year)} aria-label={d.linkName(e.yearAssociations.download, e.yearAssociations.downloadLabel(year))}>
                              {e.yearAssociations.download}
                            </a>
                            <Meta block>{e.yearAssociations.count(holds)}</Meta>
                          </>
                        )
                      );
                    },
                  },
                ]
              : []),
            {
              label: d.colOccurrences,
              cell: (year) => {
                const own = occurrences.get(year);
                return (
                  <>
                    {own !== undefined && (
                      <a
                        href={`${programDataHref(program.code)}/occurrences/${year}.csv`}
                        aria-label={d.linkName(d.downloadSized(fileSize(own.bytes)), d.occurrencesLabel(program.name, year))}
                      >
                        {d.downloadSized(fileSize(own.bytes))}
                      </a>
                    )}
                    {own !== undefined && <Meta block>{d.written(m.format.dateTime(own.writtenAt))}</Meta>}
                  </>
                );
              },
            },
            ...(showArchives
              ? [
                  {
                    label: d.colArchive,
                    cell: (year: number) => {
                      const entry = archiveByYear.get(year);
                      return (
                        archivesHere &&
                        entry !== undefined && (
                          <>
                            <a href={dwcaHref(program.code, entry.file)} aria-label={d.linkName(d.downloadSized(fileSize(entry.bytes)), d.archiveDownload(program.name, year))}>
                              {d.downloadSized(fileSize(entry.bytes))}
                            </a>
                            <Meta block>{d.specimenCount(entry.specimens)}</Meta>
                          </>
                        )
                      );
                    },
                  },
                ]
              : []),
          ]}
        />
      )}
      {checklist !== null && (
        <p>
          {d.checklist(checklist.taxa)}{" "}
          <a href={dwcaHref(program.code, checklist.file)} aria-label={d.linkName(d.downloadSized(fileSize(checklist.bytes)), d.checklistDownload(program.name))}>
            {d.downloadSized(fileSize(checklist.bytes))}
          </a>
        </p>
      )}
      {allYears !== null && (
        <AllYears m={m} code={program.code} entry={allYears} name={program.name} />
      )}
      {allYearsOccurrences !== null && (
        <p>
          {allYears !== null ? d.allYearsOccurrences : d.allYearsOccurrencesAlone}{" "}
          <a href={`${programDataHref(program.code)}/occurrences/all.csv`} aria-label={d.linkName(d.downloadSized(fileSize(allYearsOccurrences.bytes)), d.allYearsOccurrencesLabel(program.name))}>
            {d.downloadSized(fileSize(allYearsOccurrences.bytes))}
          </a>
        </p>
      )}
      {showArchives && <Callout tone="warning">{d.archivesCaution}</Callout>}
    </>
  );
}

/**
 * The occurrences file's "changed since" download (GitHub #478): one file for every year of the program, holding the
 * rows that changed on or after a day, with what changed in a last column. A form that asks for the day, since a
 * link cannot; the answer is a download. It says the earliest day it can answer for, when the file it is cut from
 * was written, and what it does not report.
 */
function ChangedSince({ m, program, file }: { m: Messages; program: ProgramDataAccess; file: ExportFile }) {
  const d = m.programData.changedSince;
  return (
    <>
      <h2>{d.heading}</h2>
      <p>{d.intro}</p>
      <FilterBar
        action={`${programDataHref(program.code)}/occurrences/changed-since.csv`}
        actions={<Button variant="outlined">{d.download}</Button>}
      >
        <Field id="changed-since" label={d.label}>
          <input id="changed-since" name="since" type="date" min={CHANGES_FROM_DAY} required />
        </Field>
      </FilterBar>
      <Meta block>{d.earliest(m.format.date(new Date(`${CHANGES_FROM_DAY}T12:00:00Z`)))}</Meta>
      <Meta block>{d.written(m.format.dateTime(file.writtenAt))}</Meta>
      <p>{d.notReported}</p>
    </>
  );
}

/** How to load the host plant associations file into Ecdysis, below the list of files. */
function Instructions({ m }: { m: Messages }) {
  const e = m.programData.ecdysis;
  return (
    <>
      <h2>{e.instructionsHeading}</h2>
      <h3>{e.yearAssociations.heading}</h3>
      <p>{e.yearAssociations.intro}</p>
      <Steps>
        <Step>{e.yearAssociations.steps.download}</Step>
        <Step>{e.yearAssociations.steps.extendedImport}</Step>
        <Step>{e.yearAssociations.steps.hasHost}</Step>
        <Step>{e.yearAssociations.steps.again}</Step>
      </Steps>
    </>
  );
}

/** A file's size the way a person reads it: kilobytes until it is a megabyte. */
const fileSize = (bytes: number) =>
  bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;

/**
 * A program's archive of every year (beeline-9bnm), above its years.
 */
function AllYears({ m, code, entry, name }: { m: Messages; code: string; entry: AllYearsEntry; name: string }) {
  const d = m.programData;
  return (
    <>
      <p>
        {d.allYears(entry.specimens, entry.firstYear, entry.lastYear)}{" "}
        <a href={dwcaHref(code, entry.file)} aria-label={d.linkName(d.downloadSized(fileSize(entry.bytes)), d.allYearsDownload(name))}>
          {d.downloadSized(fileSize(entry.bytes))}
        </a>
      </p>
    </>
  );
}
