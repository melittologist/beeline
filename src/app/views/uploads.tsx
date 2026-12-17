import type { Messages } from "../messages/index.js";
import { driveFileHref } from "../upload-archive.js";
import type { PersonChoice } from "../samples-upload-collectors.js";
import type { UnknownCollector } from "../samples-upload-plan.js";
import type { SamplesSummary, StaffSummary, VolunteerSummary } from "../upload-notes.js";
import type { SeasonSplit, UnrecognisedColumn } from "../upload-plan.js";
import { Button, Callout, Card, DataTable, EmptyState, Field, LinkButton, Meta, PageHeader, Quiet, TextField } from "./components/index.js";
import { Combobox } from "./components/combobox.js";

/**
 * An edited copy of the specimens download (beeline-kgyd): the form and the
 * person's earlier uploads, and one upload's page. The page is a few counts
 * and two actions, never a list of rows: what is wrong with a row is a note on
 * that row of the file handed back (src/app/upload-notes.ts; Peter,
 * 2026-11-18). A staff member's upload records changed determinations (beeline-kgyd.14); a volunteer's saves their own
 * identifications to Identify specimens (beeline-kgyd.7).
 */

export const uploadHref = (id: number) => `/uploads/${id}`;

export interface UploadListRow {
  entity_id: number;
  file_name: string;
  uploaded_at: Date;
  row_count: number;
}

export interface UploadDetail extends UploadListRow {
  uploader: string;
  reference: string | null;
  /** The copy in the Drive folder of received files, if one was kept. */
  drive_file_id: string | null;
}

/** The kind of file an upload page takes: its address is /<kind>/upload. */
export type UploadKind = "samples" | "specimens";

/** The address of the page that takes a file of this kind. */
export const uploadPageHref = (kind: UploadKind) => `/${kind}/upload`;

/** Why the last file was refused, and where a file of the other kind belongs, when that is why. */
export interface UploadRefusal {
  text: string;
  link?: { href: string; label: string };
}

const capitalised = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** What applying a file changes, line by line, and what it never changes. */
function WhatApplyingChanges({ m, kind, staff }: { m: Messages; kind: UploadKind; staff: boolean }) {
  const w = m.uploads.what;
  const never = !staff ? w.volunteerNever : kind === "samples" ? w.samplesNever : w.specimensNever;
  return (
    <>
      <h2>{w.heading}</h2>
      <ul>
        {!staff
          ? w.volunteer.map((line) => (
              <li>
                <strong>{line.columns}.</strong> {line.text}
              </li>
            ))
          : kind === "samples"
            ? w.samples.map((line) => (
                <li>
                  <strong>{capitalised(m.uploads.page.changeKinds[line.kind] ?? line.kind)}</strong> ({line.columns}). {line.text}
                </li>
              ))
            : w.specimens.map((line) => (
                <li>
                  <strong>{line.columns}.</strong> {line.text}
                </li>
              ))}
      </ul>
      {staff && kind === "samples" && (
        <>
          <p>{w.samplesChoose}</p>
          <p>{w.samplesNew}</p>
        </>
      )}
      <h2>{w.neverHeading}</h2>
      <ul>
        {never.map((line) => (
          <li>{line}</li>
        ))}
      </ul>
      {staff && kind === "specimens" && (
        <>
          <h2>{w.legacyHeading}</h2>
          <p>{w.legacyIntro}</p>
          <ul>
            {w.legacy.map((line) => (
              <li>
                <strong>{line.columns}.</strong> {line.text}
              </li>
            ))}
          </ul>
          <p>
            <a href={uploadPageHref("samples")}>{w.samplesFileLink}</a>
          </p>
        </>
      )}
    </>
  );
}

export function Uploads({
  m,
  uploads,
  kind,
  refusal = null,
  staff = true,
}: {
  m: Messages;
  uploads: UploadListRow[];
  /** Which page: the samples file's (staff's alone) or the specimens file's. */
  kind: UploadKind;
  /** Why the last file was refused, as the catalog's words. */
  refusal?: UploadRefusal | null;
  /** Staff's page, or a volunteer's, whose file becomes drafts and whose form does not ask for a request. */
  staff?: boolean;
}) {
  const u = m.uploads;
  const samples = kind === "samples";
  return (
    <>
      <PageHeader
        title={!staff ? u.headingVolunteer : samples ? u.headingSamples : u.headingSpecimens}
        lede={!staff ? u.introVolunteer : samples ? u.ledeSamples : u.ledeSpecimens}
      />
      {refusal !== null && (
        <Callout tone="warning">
          {refusal.text}
          {refusal.link !== undefined && (
            <>
              {" "}
              <a href={refusal.link.href}>{refusal.link.label}</a>
            </>
          )}
        </Callout>
      )}
      <Card>
        <h2>{u.form.heading}</h2>
        <form method="post" action={uploadPageHref(kind)} enctype="multipart/form-data" class="form-column">
          <Field id="file" label={u.form.fileLabel} hint={!staff ? u.form.fileHintVolunteer : samples ? u.form.fileHintSamples : u.form.fileHint}>
            <input id="file" name="file" type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" required />
          </Field>
          {staff && <TextField id="reference" name="reference" label={u.form.referenceLabel} hint={u.form.referenceHint} />}
          <p class="row">
            <Button>{u.form.button}</Button>
          </p>
        </form>
      </Card>
      <WhatApplyingChanges m={m} kind={kind} staff={staff} />
      <h2>{u.earlier}</h2>
      {uploads.length === 0 ? (
        <EmptyState>{u.none}</EmptyState>
      ) : (
        <DataTable
          rows={uploads}
          columns={[
            { label: u.colFile, cell: (row) => <a href={uploadHref(row.entity_id)}>{row.file_name}</a> },
            { label: u.colWhen, align: "date", cell: (row) => m.format.dateTime(row.uploaded_at) },
            { label: u.colRows, align: "number", cell: (row) => m.format.number(row.row_count) },
          ]}
        />
      )}
    </>
  );
}

/** Where the file with a note on each row is downloaded. */
export const notesHref = (id: number) => `${uploadHref(id)}/notes`;

/** What a volunteer's page shows beyond the counts: whether there is something to save, and whether it was saved. */
export interface VolunteerPreview {
  summary: VolunteerSummary;
  /** What saving would write, carried by the form so that saving refuses a page that went stale. */
  digest: string;
  /** The person looking is the uploader, and there is something not yet saved. */
  canSave: boolean;
  /** When the identifications were saved, and how many. */
  applied: { at: Date; count: number } | null;
  /** Saving was asked for, but something had changed since the page was shown, so this is how things stand now. */
  changedSince: boolean;
}

/** What a staff member's specimens file shows beyond the counts: the form that records its determinations, and whether it did. */
export interface DeterminationsPreview {
  /** What recording would write, carried by the form so that recording refuses a page that went stale. */
  digest: string;
  /** The person looking is the staff member who uploaded the file, it is not applied yet, and there is something to record. */
  canApply: boolean;
  /** How many will be recorded. */
  ready: number;
  /** Who they will be recorded as, with how many each. */
  by: Array<{ name: string; expert: boolean; count: number }>;
  /** When the determinations were recorded, by whom, how many and in which seasons, once they were. */
  applied: { at: Date; by: string; count: number; split: SeasonSplit } | null;
  /** Recording was asked for while something else was writing, so nothing was recorded and trying again will do. */
  busy: boolean;
  /** Recording was asked for, but something had changed since the page was shown, so this is how things stand now. */
  changedSince: boolean;
}

/** What the samples file's page shows beyond the counts: the form that applies it, and what applying has done. */
export interface SamplesPreview {
  /** What applying would do, carried by the form so that applying refuses a page that went stale. */
  digest: string;
  /** The person looking is the staff member who uploaded the file, it is not applied yet, and there are rows to apply. */
  canApply: boolean;
  /** When it was applied and by whom, once it was. */
  applied: { at: Date; by: string } | null;
  /** Applying was asked for, and why nothing was applied. */
  notice: "changed" | "nothing_ticked" | "confirm_elsewhere" | null;
  /** The job stopped at this row of the file because something went wrong; the rest wait. */
  stoppedRow: number | null;
  /** Staff may choose Try again for a stopped upload. */
  canRetry: boolean;
  /** What the change the job stopped at says, such as that the corrections file already holds it. */
  stoppedNote: string | null;
  /** Staff may delete the samples this upload made (the job is not working on it, and it made some that still exist). */
  canUndo: boolean;
  /** The person looking is the staff member who uploaded the file and it is not applied: the collectors it names that Beeline doesn't know can be added. */
  canAddPeople: boolean;
  /** What was asked of the add action that was refused, so the form shows it again: by the name's key. */
  collectorForm: Map<string, CollectorFormState>;
  /** People a name typed under Someone else could be, where more than one fit it: offered as choices on the page that refused it, by the name's key. */
  collectorMore: Map<string, PersonChoice[]>;
  /** Why the add action added nobody, or stopped part way: a lead-in where there is one, and a sentence for each name. */
  collectorRefusals: { lead: string | null; lines: string[] } | null;
}

/** What was chosen for one name: `person:<id>`, `other`, `add` or `leave`, with the name typed under Someone else and the names to add with. */
export interface CollectorFormState {
  choice: string;
  other: string;
  given: string;
  family: string;
}

/**
 * The choices for who one name in the file is, as radio buttons of one group named `choice:<key>`: each person it
 * might mean, then Someone else (a combobox of names; the route finds the person by the name typed), and, for a name
 * not yet linked, a new person and leaving it for now. Nobody types an id: the values of the people carry them.
 */
function WhoChoices({
  m,
  fieldKey,
  candidates,
  state,
  fallback,
  newPerson,
  leave,
}: {
  m: Messages;
  fieldKey: string;
  candidates: readonly PersonChoice[];
  state: CollectorFormState;
  /** What the group has chosen when the page has no form state for it. */
  fallback: string;
  /** The names a new person is added with, where adding is offered; null where it is not (a name already linked, or one that cannot be added). */
  newPerson: { given: string; family: string } | null;
  /** Whether leaving the name for now is offered: for a name not yet linked. */
  leave: boolean;
}) {
  const p = m.uploads.page;
  const group = `choice:${fieldKey}`;
  const choice = state.choice === "" ? fallback : state.choice;
  const radio = (value: string, label: unknown, note?: unknown, extra?: unknown) => (
    <div class="who-choice">
      <label>
        <input type="radio" name={group} value={value} checked={choice === value} /> {label}
      </label>
      {note !== undefined && <Meta block>{note as never}</Meta>}
      {extra as never}
    </div>
  );
  return (
    <fieldset class="collector-who">
      <legend class="visually-hidden">{p.collectorChoicesLegend(fieldKey)}</legend>
      {candidates.map((c) => radio(`person:${c.person_id}`, <a href={`/people/${c.person_id}`}>{c.display_name}</a>, c.note))}
      {radio(
        "other",
        p.collectorChoiceOther,
        undefined,
        <div class="collector-other">
          <Combobox id={`collector-other-${fieldKey}`} name={`other:${fieldKey}`} label={p.collectorOtherLabel} hint={p.collectorChoiceOtherHint} value={state.other} src="/suggestions/collectors.json" free />
        </div>,
      )}
      {newPerson !== null &&
        radio(
          "add",
          p.collectorChoiceNew,
          undefined,
          <div class="collector-names">
            <TextField id={`collector-given-${fieldKey}`} name={`given:${fieldKey}`} label={p.collectorGivenLabel} value={newPerson.given} />
            <TextField id={`collector-family-${fieldKey}`} name={`family:${fieldKey}`} label={p.collectorFamilyLabel} value={newPerson.family} />
          </div>,
        )}
      {leave && radio("leave", p.collectorChoiceLeave)}
    </fieldset>
  );
}

/**
 * The collectors the file names that Beeline cannot place, for everyone who sees the upload; the form to say who they
 * are is the staff member's who uploaded it, and its own action: it does not apply the file.
 */
function CollectorsUnknown({ m, upload, collectors, samples }: { m: Messages; upload: number; collectors: UnknownCollector[]; samples: SamplesPreview | null }) {
  const p = m.uploads.page;
  const form = samples?.canAddPeople === true;
  const table = (
    <DataTable
      rows={collectors}
      columns={[
        { label: p.collectorsColumns.name, cell: (c) => p.collectorSpellings(m.format.list(c.spellings), c.rows) },
        {
          label: p.collectorsColumns.who,
          cell: (c) => {
            if (!c.linkable) return `${c.problem} ${p.collectorCannotPlace}`;
            if (!form) return c.addable ? p.collectorNotAdded : p.collectorSeveral;
            const kept = samples!.collectorForm.get(c.key);
            const suggested = kept === undefined && c.suggestion !== null;
            // Where a refusal found several people for a typed name, they are offered too.
            const more = (samples!.collectorMore.get(c.key) ?? []).filter((x) => !c.candidates.some((y) => y.person_id === x.person_id));
            return (
              <>
                {!c.addable && <div>{p.collectorSeveral}</div>}
                <WhoChoices
                  m={m}
                  fieldKey={c.key}
                  candidates={[...more, ...c.candidates]}
                  state={kept ?? { choice: suggested ? `person:${c.suggestion!.person_id}` : "", other: "", given: "", family: "" }}
                  fallback="leave"
                  newPerson={c.addable ? { given: kept?.given ?? c.given, family: kept?.family ?? c.family } : null}
                  leave
                />
                {suggested && <Meta block>{p.collectorSuggested(c.suggestion!.upload_id, c.suggestion!.file_name)}</Meta>}
              </>
            );
          },
        },
      ]}
    />
  );
  return (
    <>
      <h2>{p.collectorsHeading}</h2>
      <p>{p.collectorsLede}</p>
      {form ? (
        <form method="post" action={`${uploadHref(upload)}/add-collectors`}>
          {table}
          <Button>{p.collectorsAddButton}</Button>
        </form>
      ) : (
        table
      )}
    </>
  );
}

/** Columns the file has that Beeline did not read, and tabs it did not read: a line each, only where there are any. */
function NotRead({ m, unrecognised, otherSheets, read, legacy = false }: { m: Messages; unrecognised: UnrecognisedColumn[]; otherSheets: string[]; read?: string; legacy?: boolean }) {
  const p = m.uploads.page;
  return (
    <>
      {unrecognised.length > 0 && legacy && <p>{p.unrecognisedLegacy(m.format.list(unrecognised.map((c) => c.header)))}</p>}
      {unrecognised.length > 0 && !legacy && (
        <p>{p.unrecognised(m.format.list(unrecognised.map((c) => (c.probably === null ? c.header : p.probably(c.header, c.probably)))))}</p>
      )}
      {otherSheets.length > 0 && <p>{p.otherSheets(m.format.list(otherSheets), read)}</p>}
    </>
  );
}

export function UploadPreview({
  m,
  upload,
  unrecognised,
  otherSheets,
  volunteer = null,
  staffSummary = null,
  samplesSummary = null,
  samples = null,
  determinations = null,
  staff = true,
  notesCopy = false,
  legacyFormat = false,
}: {
  m: Messages;
  upload: UploadDetail;
  unrecognised: UnrecognisedColumn[];
  otherSheets: string[];
  /** A volunteer's file. */
  volunteer?: VolunteerPreview | null;
  /** Staff's file, which changes nothing. */
  staffSummary?: StaffSummary | null;
  /** The samples file. */
  samplesSummary?: SamplesSummary | null;
  /** The samples file's form and state. */
  samples?: SamplesPreview | null;
  /** The staff member's specimens file's form and state. */
  determinations?: DeterminationsPreview | null;
  /** Whether the reader is staff, who alone can open the copy kept in the program's shared drive. */
  staff?: boolean;
  /** The file with notes is a copy Beeline makes, since the person's own file cannot have a column added safely. */
  notesCopy?: boolean;
  /** The file is in old Beeline's format, whose unread columns are the most of it. */
  legacyFormat?: boolean;
}) {
  const p = m.uploads.page;
  const total = (of: SeasonSplit) => of.active + of.settled + of.unplaced;
  // Each count says how many of its rows are in the active seasons and how many in settled ones.
  const split = (of: SeasonSplit) => p.split(of.active, of.settled, of.unplaced);
  const rows = volunteer?.summary.rows ?? staffSummary?.rows ?? samplesSummary?.rows ?? upload.row_count;
  // Only the counts that are not zero: a line that says nothing is left off.
  const lines: string[] = [];
  if (volunteer !== null) {
    const s = volunteer.summary;
    if (s.ready > 0 && volunteer.applied === null) lines.push(p.ready(s.ready));
    if (s.notSaved > 0) lines.push(p.notSaved(s.notSaved));
    if (s.same > 0) lines.push(p.same(s.same));
    if (s.grey > 0) lines.push(p.grey(s.grey));
  } else if (staffSummary !== null) {
    const s = staffSummary;
    if (total(s.ready) > 0 && determinations?.applied == null) lines.push(p.determinationsReady(total(s.ready), split(s.ready)));
    if (s.differ > 0) lines.push(p.differ(s.differ));
    if (s.cantUse > 0) lines.push(p.cantUse(s.cantUse));
    if (s.same > 0) lines.push(p.same(s.same));
    if (s.grey > 0) lines.push(p.staffGrey(s.grey));
  }
  if (samplesSummary !== null) {
    const c = samplesSummary.counts;
    const o = samplesSummary.outcomes;
    if (o !== null) {
      if (o.pending > 0) lines.push(p.samplesApplying(o.total - o.pending, o.total));
      if (o.created > 0) lines.push(p.samplesCreated(o.created, o.deleted));
      if (o.notCreated > 0) lines.push(p.samplesNotCreated(o.notCreated));
      const c = o.changes;
      if (total(c.applied) > 0) lines.push(p.samplesChangedCount(total(c.samples), total(c.applied), split(c.samples)));
      if (total(c.unchanged) > 0) lines.push(p.changesUnchanged(total(c.unchanged), split(c.unchanged)));
      if (total(c.notApplied) > 0) lines.push(p.changesNotApplied(total(c.notApplied), split(c.notApplied)));
      if (total(c.notChosen) > 0) lines.push(p.changesNotChosen(total(c.notChosen), split(c.notChosen)));
      // Once applied, the page counts only what applying did; what the file says of its other rows is in its notes.
      lines.push(p.samplesOthersInNotes);
    }
    if (total(c.newReady) > 0) lines.push(p.samplesNew(total(c.newReady), split(c.newReady)));
    if (total(c.newHeld) > 0) lines.push(p.samplesHeld(total(c.newHeld), split(c.newHeld)));
    if (total(c.cantUse) > 0) lines.push(p.samplesCantUse(total(c.cantUse), split(c.cantUse)));
    if (total(c.differ) > 0) lines.push(p.samplesDiffer(total(c.differ), split(c.differ)));
    if (total(c.same) > 0) lines.push(p.samplesSame(total(c.same), split(c.same)));
  }
  const notes =
    volunteer !== null
      ? volunteer.summary.notSaved + volunteer.summary.grey > 0
      : staffSummary !== null
        ? staffSummary.same < staffSummary.rows || staffSummary.recorded > 0
        : samplesSummary !== null && samplesSummary.counts.same.active + samplesSummary.counts.same.settled + samplesSummary.counts.same.unplaced < samplesSummary.rows;
  return (
    <>
      <PageHeader title={p.title(upload.file_name)} lede={p.rows(rows)} meta={p.uploaded(m.format.dateTime(upload.uploaded_at), upload.uploader)} />
      <p>
        <a href={uploadPageHref(samplesSummary !== null ? "samples" : "specimens")}>{p.back}</a>
      </p>
      {upload.reference !== null && <Meta block>{p.reference(upload.reference)}</Meta>}
      {staff && upload.drive_file_id !== null && (
        <Meta block>
          <a href={driveFileHref(upload.drive_file_id)}>{p.keptInDrive}</a>
        </Meta>
      )}
      {volunteer?.applied != null && (
        <Callout tone="success">
          {p.saved(m.format.dateTime(volunteer.applied.at), volunteer.applied.count)} <a href="/determinations">{p.identifyLink}</a>
        </Callout>
      )}
      {volunteer !== null && volunteer.changedSince && <Callout tone="warning">{p.changedSince}</Callout>}
      {determinations?.applied != null && (
        <Callout tone="success">{p.determinationsRecorded(determinations.applied.count, split(determinations.applied.split), m.format.dateTime(determinations.applied.at), determinations.applied.by)}</Callout>
      )}
      {determinations !== null && determinations.changedSince && <Callout tone="warning">{p.determinationsChanged}</Callout>}
      {determinations !== null && determinations.busy && <Callout tone="warning">{p.determinationsConflict}</Callout>}
      {staffSummary !== null && <Callout>{p.staffOnlyDeterminations}</Callout>}
      {staffSummary !== null && staffSummary.otherPrograms.length > 0 && (
        <>
          <p>{p.staffOtherPrograms}</p>
          <ul>
            {staffSummary.otherPrograms.map((o) => (
              <li>{p.otherProgramSpecimens(o.abbreviation, total(o.records), split(o.records))}</li>
            ))}
          </ul>
        </>
      )}
      {samplesSummary !== null && samples?.notice === "changed" && <Callout tone="warning">{p.samplesChangedSince}</Callout>}
      {samplesSummary !== null && samples?.notice === "nothing_ticked" && <Callout tone="warning">{p.samplesNothingTicked}</Callout>}
      {samplesSummary !== null && samples?.notice === "confirm_elsewhere" && <Callout tone="warning">{p.samplesOtherProgramsNotConfirmed}</Callout>}
      {samplesSummary !== null && samples?.stoppedRow != null && (
        <Callout tone="warning">
          {p.samplesStopped(samples.stoppedRow)}
          {samples.stoppedNote !== null && <p>{samples.stoppedNote}</p>}
          {samples.canRetry && (
            <form method="post" action={`${uploadHref(upload.entity_id)}/apply-samples/retry`}>
              <Button>{p.samplesTryAgain}</Button>
            </form>
          )}
        </Callout>
      )}
      {samplesSummary !== null && samples?.applied == null && <Callout>{p.samplesNothingChanged}</Callout>}
      {/* Applied only when nothing is waiting and the job has not stopped: until then the file is queued, and says how far it has got. */}
      {samplesSummary !== null && samples?.applied != null && samples.stoppedRow === null && (samplesSummary.outcomes?.pending ?? 0) > 0 && (
        <Callout>{p.samplesQueued(m.format.dateTime(samples.applied.at), samples.applied.by)}</Callout>
      )}
      {samplesSummary !== null && samples?.applied != null && samples.stoppedRow === null && (samplesSummary.outcomes?.pending ?? 0) === 0 && (
        <Callout tone="success">
          {p.samplesApplied(m.format.dateTime(samples.applied.at), samples.applied.by)}
        </Callout>
      )}
      {lines.map((line) => (
        <p>{line}</p>
      ))}
      {samplesSummary !== null && samples?.canApply === true && samplesSummary.labelsReady > 0 && <Callout tone="warning">{p.labelsReady(samplesSummary.labelsReady)}</Callout>}
      {samplesSummary !== null && samples !== null && samples.collectorRefusals !== null && (
        <Callout tone="warning">
          {samples.collectorRefusals.lead}
          <ul>
            {samples.collectorRefusals.lines.map((line) => (
              <li>{line}</li>
            ))}
          </ul>
        </Callout>
      )}
      {samplesSummary !== null && samplesSummary.foundCollectors.length > 0 && (
        <>
          <h2>{p.collectorFoundHeading}</h2>
          <ul>
            {samplesSummary.foundCollectors.map((f) => (
              <li>
                {p.collectorFoundBefore(f.name, f.rows)} <a href={`/people/${f.person_id}`}>{f.display_name}</a>
                {p.collectorFoundAfter(f.rows)}
              </li>
            ))}
          </ul>
        </>
      )}
      {samplesSummary !== null && samplesSummary.linkedCollectors.length > 0 && (
        <>
          <h2>{p.collectorsLinkedHeading}</h2>
          {samples?.canAddPeople === true && <p>{p.collectorsLinkedLede}</p>}
          <ul>
            {samplesSummary.linkedCollectors.map((l) => (
              <li>
                {l.spellings.length > 0 ? p.collectorLinkedFile(m.format.list(l.spellings)) : p.collectorLinkedName(l.name)}
                <a href={`/people/${l.person_id}`}>{l.display_name}</a>
                {l.created ? p.collectorLinkedAdded : p.collectorLinkedExisting}
                {l.note !== "" && <Quiet block>{l.note}</Quiet>}
                {samples?.canAddPeople === true && (
                  <form method="post" action={`${uploadHref(upload.entity_id)}/collector-link`}>
                    <input type="hidden" name="key" value={l.key} />
                    <input type="hidden" name="seq" value={String(l.seq)} />
                    <div class="collector-link-actions">
                      <details class="collector-change" open={samples.collectorForm.has(l.key)}>
                        <summary>{p.collectorChangeSummary(l.name)}</summary>
                        <WhoChoices
                          m={m}
                          fieldKey={l.key}
                          candidates={[...(samples.collectorMore.get(l.key) ?? []).filter((x) => x.person_id !== l.person_id && !l.candidates.some((y) => y.person_id === x.person_id)), ...l.candidates]}
                          state={samples.collectorForm.get(l.key) ?? { choice: "", other: "", given: "", family: "" }}
                          fallback=""
                          newPerson={null}
                          leave={false}
                        />
                        <Button variant="outlined" name="action" value="change">
                          {p.collectorChange}
                        </Button>
                      </details>
                      <Button variant="outlined" name="action" value="remove">
                        {p.collectorRemove}
                      </Button>
                    </div>
                  </form>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {samplesSummary !== null && samplesSummary.unknownCollectors.length > 0 && (
        <CollectorsUnknown m={m} upload={upload.entity_id} collectors={samplesSummary.unknownCollectors} samples={samples} />
      )}
      <NotRead m={m} unrecognised={unrecognised} otherSheets={otherSheets} read={samplesSummary !== null ? "samples" : undefined} legacy={legacyFormat} />
      {samples !== null && samples.canApply && samplesSummary !== null && (
        <form method="post" action={`${uploadHref(upload.entity_id)}/apply-samples`}>
          <input type="hidden" name="digest" value={samples.digest} />
          {samplesSummary.held.length > 0 && (
            <>
              <h2>{p.heldHeading}</h2>
              <p>{p.heldRule}</p>
              <DataTable
                rows={samplesSummary.held}
                columns={[
                  { label: p.heldColumns.row, align: "number", cell: (h) => m.format.number(h.row) },
                  { label: p.heldColumns.number, align: "code", cell: (h) => h.sampleNumber },
                  {
                    label: p.heldColumns.like,
                    cell: (h) =>
                      h.likeRow !== null ? p.heldRowOfFile(h.likeRow, h.likeNumber) : <a href={`/samples/${h.likeId}`}>{h.likeNumber}</a>,
                  },
                  {
                    label: p.heldColumns.anyway,
                    cell: (h) => (
                      <input type="checkbox" name="anyway" value={String(h.row)} checked={h.ticked} aria-label={p.heldAnyway(h.row)} />
                    ),
                  },
                ]}
              />
            </>
          )}
          {samplesSummary.changes !== null && (
            <>
              <h2>{p.changesHeading}</h2>
              <p>{p.changesLine(total(samplesSummary.changes.samples), split(samplesSummary.changes.samples))}</p>
              {total(samplesSummary.changes.points.moving) > 0 && (
                <p>
                  {p.pointsLine(
                    total(samplesSummary.changes.points.moving),
                    total(samplesSummary.changes.points.far),
                    m.uploads.notes.distance(samplesSummary.changes.points.largest),
                    split(samplesSummary.changes.points.moving),
                    split(samplesSummary.changes.points.far),
                  )}
                </p>
              )}
              {total(samplesSummary.changes.firstCollector) > 0 && (
                <p>{p.firstCollectorLine(total(samplesSummary.changes.firstCollector), split(samplesSummary.changes.firstCollector), samplesSummary.changes.reprint)}</p>
              )}
              {total(samplesSummary.changes.mayNot) > 0 && <p>{p.mayNotLine(total(samplesSummary.changes.mayNot), split(samplesSummary.changes.mayNot))}</p>}
              <p>{p.changesChoose}</p>
              {/* Posted with the button, so that the kinds left unticked are told apart from a form that sent none. */}
              <input type="hidden" name="kinds_shown" value="1" />
              <ul>
                {samplesSummary.changes.kinds.map((k) => (
                  <li>
                    <label>
                      <input type="checkbox" name="kind" value={k.unit} checked={k.chosen} /> {p.changeKind(p.changeKinds[k.unit] ?? k.unit, total(k.samples), split(k.samples))}
                    </label>
                  </li>
                ))}
              </ul>
              {samplesSummary.changes.kinds.some((k) => k.unit === "coordinates") && <Meta block>{p.changeCoordinatesNote}</Meta>}
            </>
          )}
          {samplesSummary.otherPrograms.length > 0 && (
            <Callout tone="warning">
              <p>{p.samplesOtherPrograms(samplesSummary.otherPrograms.length)}</p>
              <ul>
                {samplesSummary.otherPrograms.map((o) => (
                  <li>{p.otherProgramSamples(o.abbreviation, total(o.records), split(o.records))}</li>
                ))}
              </ul>
              <label>
                {/* The box names the programs it was shown with: a program that comes in later (a look-alike ticked to be made anyway, a lead given up) asks again. */}
                <input type="checkbox" name="confirm_elsewhere" value={samplesSummary.otherPrograms.map((o) => o.code).join(";")} /> {p.samplesOtherProgramsBox}
              </label>
            </Callout>
          )}
          {samplesSummary.obas !== null && (
            <p>
              {p.obasLine(samplesSummary.obas.rows, samplesSummary.obas.lowest, samplesSummary.obas.highest, samplesSummary.obas.blank, samplesSummary.obas.from, samplesSummary.obas.to)}
              <br />
              <label>
                <input type="checkbox" name="obas" value="1" checked={samplesSummary.obas.checked} /> {p.obasBox}
              </label>
            </p>
          )}
          <p class="row">
            <Button>{p.samplesApply}</Button>
          </p>
          <Meta block>{p.samplesApplyNote}</Meta>
        </form>
      )}
      {samples !== null && samples.canUndo && (
        <p class="row">
          <LinkButton href={`${uploadHref(upload.entity_id)}/delete-samples`} variant="tonal">
            {p.undoButton}
          </LinkButton>
        </p>
      )}
      {determinations !== null && determinations.canApply && (
        <>
          <p>{p.determinationsByHeading}</p>
          <ul>
            {determinations.by.map((b) => (
              <li>{p.determinationsBy(b.count, b.name, b.expert)}</li>
            ))}
          </ul>
        </>
      )}
      <div class="row">
        {volunteer !== null && volunteer.canSave && (
          <form method="post" action={`${uploadHref(upload.entity_id)}/apply`}>
            <input type="hidden" name="digest" value={volunteer.digest} />
            <Button>{p.save(volunteer.summary.ready)}</Button>
          </form>
        )}
        {determinations !== null && determinations.canApply && (
          <form method="post" action={`${uploadHref(upload.entity_id)}/apply-determinations`}>
            <input type="hidden" name="digest" value={determinations.digest} />
            <Button>{p.determinationsRecord(determinations.ready)}</Button>
          </form>
        )}
        {notes && (
          <LinkButton href={notesHref(upload.entity_id)} variant="tonal">
            {volunteer !== null ? p.download : p.downloadStaff}
          </LinkButton>
        )}
      </div>
      {(staffSummary !== null || samplesSummary !== null) && notes && <Meta block>{p.staffNotes}</Meta>}
      {notes && notesCopy && <Meta block>{p.notesCopy}</Meta>}
    </>
  );
}

/** Deleting the samples an upload made: a page that says what goes and a form, or what was done afterwards. */
export function UploadUndo({
  m,
  uploadId,
  fileName,
  result,
  working,
}: {
  m: Messages;
  uploadId: number;
  fileName: string;
  /** After the delete: how many went, and the ones that could not, with why. */
  result: { deleted: number; couldNot: Array<{ number: string; why: string }> } | null;
  working: boolean;
}) {
  const u = m.uploads.page.undo;
  return (
    <>
      <PageHeader title={u.heading(fileName)} />
      {working && <Callout tone="warning">{u.working}</Callout>}
      {result !== null ? (
        <>
          <p>{u.done(result.deleted, result.couldNot.length)}</p>
          {result.couldNot.length > 0 && (
            <ul>
              {result.couldNot.map((r) => (
                <li>{u.row(r.number, r.why)}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        !working && (
          <>
            <p>{u.explain}</p>
            <form method="post" action={`${uploadHref(uploadId)}/delete-samples`} class="form-column">
              <p class="row">
                <Button>{u.confirm}</Button>
                <a href={uploadHref(uploadId)}>{u.cancel}</a>
              </p>
            </form>
          </>
        )
      )}
      <p>
        <a href={uploadHref(uploadId)}>{m.uploads.page.title(fileName)}</a>
      </p>
    </>
  );
}

/** An upload whose kept file cannot be read again. */
export function UploadProblem({ m, message }: { m: Messages; message: string }) {
  return (
    <>
      <PageHeader title={m.uploads.title} />
      <Callout tone="warning">{message}</Callout>
      <p>
        <a href={uploadPageHref("specimens")}>{m.uploads.page.back}</a>
      </p>
    </>
  );
}
