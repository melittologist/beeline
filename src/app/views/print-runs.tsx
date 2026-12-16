import type { Child } from "hono/jsx";
import type { PrintRunState } from "../../model.js";
import type { Messages } from "../messages/index.js";
import type { ProgramReprintRow, QueuedSample, QueueRow, QueueSummary, RunDetail, RunLabelRow, RunListRow, ScopeCounts } from "../print-runs.js";
import { sampleHref, specimenHref } from "../record.js";
import {
  Absent,
  Button,
  Callout,
  Card,
  Chip,
  DataTable,
  EmptyState,
  LinkButton,
  Meta,
  OrAbsent,
  PageHeader,
  SelectField,
  TextField,
} from "./components/index.js";

/**
 * Print runs (beeline-1kb.2): the list with its Prepare form, and one run
 * — the proofing surface and the four buttons. Staff pages, read from the
 * catalog like everything else.
 */

export const printRunHref = (id: number) => `/print-runs/${id}`;

const TONE: Record<PrintRunState, "neutral" | "success" | "warning" | "blocking"> = {
  prepared: "neutral",
  approved: "warning",
  printed: "success",
  mailed: "success",
  canceled: "blocking",
};

/** A run for one person that needed no mailing is said to be kept by the printer, not mailed. */
export function StateChip({ m, state, kept = false }: { m: Messages; state: PrintRunState; kept?: boolean }) {
  return <Chip tone={TONE[state]}>{kept ? m.printRuns.stateKept : (m.printRuns.state[state] ?? state)}</Chip>;
}

function Scope({ m, run }: { m: Messages; run: Pick<RunListRow, "atlas_abbreviation" | "for_person"> }) {
  return run.for_person !== null ? (
    <>{m.printRuns.run.scopePerson(run.for_person)}</>
  ) : run.atlas_abbreviation === null ? (
    <Meta>{m.printRuns.scopeProgram}</Meta>
  ) : (
    <>{run.atlas_abbreviation}</>
  );
}

/** A date the run has not reached yet is said, never left blank. */
function When({ m, at }: { m: Messages; at: Date | null }) {
  return at === null ? <Absent label={m.printRuns.notYet} /> : <>{m.format.day(at)}</>;
}

/** The signed-in admin's print queue, with a way to put reprints back in the program's run. */
function MyQueue({
  m,
  queue,
  samples,
  ready,
  readySamples,
}: {
  m: Messages;
  queue: { rows: QueueRow[]; answered: number };
  samples: QueuedSample[];
  ready: number;
  /** Of `ready`, how many are samples. */
  readySamples: number;
}) {
  const q = m.printRuns.queue;
  const both = samples.length > 0 && queue.rows.length > 0;
  return (
    <Card>
      <h2>{q.heading}</h2>
      <Meta block>{q.intro}</Meta>
      {ready > 0 ? (
        <form method="post" action="/print-runs" class="form-column">
          <input type="hidden" name="atlas_id" value="queue" />
          <Meta block>{q.prepareCount(ready - readySamples, readySamples)}</Meta>
          <p class="row">
            <Button>{q.prepare}</Button>
          </p>
        </form>
      ) : (
        <Meta block>{q.nothingReady}</Meta>
      )}
      {queue.rows.length === 0 && samples.length === 0 && <EmptyState>{q.empty}</EmptyState>}
      {samples.length > 0 && (
        <>
          {both && <h3>{q.samplesHeading}</h3>}
          <DataTable
            rows={samples}
            columns={[
              {
                label: q.backHeading,
                hidden: true,
                cell: (r) => (
                  <input type="checkbox" name="sample" value={String(r.sample_id)} form="queue-back" aria-label={q.waiting.tick(r.sample_number)} />
                ),
              },
              { label: q.colSample, align: "code", cell: (r) => <a href={sampleHref(r.sample_id)}>{r.sample_number}</a> },
              { label: q.colCollector, cell: (r) => m.format.list(r.collectors) },
              { label: q.colLabels, align: "number", cell: (r) => m.format.number(r.labels) },
              {
                label: q.colStatus,
                cell: (r) => (
                  <>
                    <Chip tone={r.status === "waiting" ? "success" : r.status === "held" ? "warning" : "neutral"}>{q.status[r.status] ?? r.status}</Chip>
                    {r.status !== "waiting" && (
                      <Meta block>
                        {q.sampleHeldBy(
                          r.held_rules.map((x) => m.listings.status.flag[x as keyof typeof m.listings.status.flag] ?? x),
                          r.held_place,
                          r.held_not_released,
                          r.held_elevation,
                          r.status === "empty",
                        )}
                      </Meta>
                    )}
                  </>
                ),
              },
            ]}
          />
        </>
      )}
      {queue.rows.length === 0 && samples.length > 0 && (
        <QueueBackForm m={m} />
      )}
      {queue.rows.length > 0 && (
        <>
          {both && <h3>{q.reprintsHeading}</h3>}
          <DataTable
            rows={queue.rows}
            columns={[
              {
                label: q.backHeading,
                hidden: true,
                cell: (r) => (
                  <input
                    type="checkbox"
                    name="request"
                    value={String(r.reprint_request_id)}
                    form="queue-back"
                    disabled={r.status === "withdrawn"}
                    aria-label={m.printRuns.queue.waiting.tick(r.field_number ?? String(r.specimen_id))}
                  />
                ),
              },
              {
                label: q.colSpecimen,
                align: "code",
                cell: (r) => <a href={specimenHref(r.specimen_id)}>{r.field_number ?? m.listings.specimens.noFieldNumber}</a>,
              },
              { label: q.colCollector, cell: (r) => m.format.list(r.collectors) },
              {
                label: q.colAsked,
                cell: (r) => (
                  <>
                    {m.format.day(r.requested_at)}
                    <Meta block>{r.requested_by}</Meta>
                    {r.reason !== null && <Meta block>{m.printRuns.reprintReason[r.reason] ?? r.reason}</Meta>}
                  </>
                ),
              },
              { label: q.colGoesTo, cell: (r) => r.goes_to ?? <Meta>{q.goesToCollector}</Meta> },
              {
                label: q.colStatus,
                cell: (r) => (
                  <>
                    <Chip tone={r.status === "waiting" ? "success" : r.status === "held" ? "warning" : "neutral"}>
                      {q.status[r.status] ?? r.status}
                    </Chip>
                    {r.status === "held" && <Meta block>{q.heldBy(r.held_rules.map((x) => m.listings.status.flag[x as keyof typeof m.listings.status.flag] ?? x), r.held_no_number, r.held_elevation)}</Meta>}
                  </>
                ),
              },
            ]}
          />
          <QueueBackForm m={m} />
        </>
      )}
      {queue.answered > 0 && <Meta block>{q.answered(queue.answered)}</Meta>}
    </Card>
  );
}

/** The one form that puts every ticked reprint and sample of the queue back in the regular print run. */
function QueueBackForm({ m }: { m: Messages }) {
  const q = m.printRuns.queue;
  return (
    <form id="queue-back" method="post" action="/print-queue/move" class="form-column">
      <input type="hidden" name="to" value="program" />
      <input type="hidden" name="back" value="/print-runs" />
      <Meta block>{q.backHint}</Meta>
      <p class="row">
        <Button variant="outlined">{q.backButton}</Button>
      </p>
    </form>
  );
}

/** Every person's queue with its counts, so an abandoned one is seen and can be put back. */
function EveryQueue({ m, queues }: { m: Messages; queues: QueueSummary[] }) {
  const e = m.printRuns.queue.everyone;
  return (
    <Card>
      <h2>{e.heading}</h2>
      <Meta block>{e.intro}</Meta>
      {queues.length === 0 ? (
        <EmptyState>{e.none}</EmptyState>
      ) : (
        <DataTable
          rows={queues}
          columns={[
            { label: e.colPerson, cell: (r) => r.name },
            { label: e.colWaiting, align: "number", cell: (r) => m.format.number(r.waiting) },
            { label: e.colHeld, align: "number", cell: (r) => m.format.number(r.held) },
            { label: e.colSince, align: "date", cell: (r) => (r.since === null ? null : m.format.day(r.since)) },
            {
              label: e.handBack,
              hidden: true,
              cell: (r) => (
                <form method="post" action="/print-queue/hand-back">
                  <input type="hidden" name="person_id" value={String(r.person_id)} />
                  <Button variant="outlined">{e.handBack}</Button>
                </form>
              ),
            },
          ]}
        />
      )}
      {queues.length > 0 && <Meta block>{e.handBackHint}</Meta>}
    </Card>
  );
}

/** Reprints waiting for the program's run, which an admin can move into their own print queue. */
function WaitingReprints({ m, waiting }: { m: Messages; waiting: { rows: ProgramReprintRow[]; total: number } }) {
  const w = m.printRuns.queue.waiting;
  return (
    <Card>
      <h2>{w.heading}</h2>
      <Meta block>{w.intro}</Meta>
      {waiting.rows.length === 0 ? (
        <EmptyState>{w.none}</EmptyState>
      ) : (
        <>
          <DataTable
            rows={waiting.rows}
            columns={[
              {
                label: w.move,
                hidden: true,
                cell: (r) => (
                  <input
                    type="checkbox"
                    name="request"
                    value={String(r.reprint_request_id)}
                    form="queue-move"
                    aria-label={w.tick(r.field_number ?? String(r.specimen_id))}
                  />
                ),
              },
              {
                label: m.printRuns.queue.colSpecimen,
                align: "code",
                cell: (r) => <a href={specimenHref(r.specimen_id)}>{r.field_number ?? m.listings.specimens.noFieldNumber}</a>,
              },
              { label: m.printRuns.queue.colCollector, cell: (r) => m.format.list(r.collectors) },
              {
                label: w.colAsked,
                cell: (r) => (
                  <>
                    {r.requested_by}
                    <Meta block>{m.format.day(r.requested_at)}</Meta>
                  </>
                ),
              },
              { label: w.colReason, cell: (r) => (r.reason === null ? null : (m.printRuns.reprintReason[r.reason] ?? r.reason)) },
              { label: m.printRuns.queue.colGoesTo, cell: (r) => r.goes_to ?? <Meta>{m.printRuns.queue.goesToCollector}</Meta> },
              { label: w.colPrintable, cell: (r) => (r.printable ? w.yes : w.held) },
            ]}
          />
          {waiting.total > waiting.rows.length && <Meta block>{w.more(waiting.total - waiting.rows.length)}</Meta>}
          <form id="queue-move" method="post" action="/print-queue/move" class="form-column">
            <input type="hidden" name="to" value="me" />
            <input type="hidden" name="back" value="/print-runs" />
            <p class="row">
              <Button variant="tonal">{w.move}</Button>
            </p>
          </form>
        </>
      )}
    </Card>
  );
}

export function PrintRuns({
  m,
  runs,
  scope,
  nothingPrepared = false,
  queue = { rows: [], answered: 0 },
  queueSamples = [],
  queues = [],
  waiting = { rows: [], total: 0 },
  moved = null,
}: {
  m: Messages;
  runs: RunListRow[];
  scope: ScopeCounts;
  /** The last Prepare found nothing pending in its scope. */
  nothingPrepared?: boolean;
  /** The signed-in admin's print queue (beeline-h35m). */
  queue?: { rows: QueueRow[]; answered: number };
  /** The samples in the signed-in admin's print queue. */
  queueSamples?: QueuedSample[];
  /** Every person's queue with counts. */
  queues?: QueueSummary[];
  /** Reprints waiting for the program's run. */
  waiting?: { rows: ProgramReprintRow[]; total: number };
  /** What the last move did, shown once above the queue. */
  moved?: {
    moved: number;
    taken: number;
    alreadyThere: number;
    inOthersQueue: number;
    elsewhere: number;
    samplesMoved: number;
    noLabels: number;
    notReleased: number;
    inRun: number;
  } | null;
}) {
  const p = m.printRuns;
  const covered = scope.atlases.filter((a) => !a.own).map((a) => a.abbreviation);
  const waiting_ = (labels: number, samples: number, reprints: number) =>
    labels === 0 && reprints === 0 ? p.prepare.nothingWaiting : p.prepare.waiting(labels, samples, reprints);
  const options: ReadonlyArray<readonly [string, Child]> = [
    ["", `${p.prepare.program} — ${waiting_(scope.program.labels, scope.program.samples, scope.program.reprints)}`],
    // Only an atlas that prints its own labels can be a run of its own; the
    // rest are the program's run, which the hint names (src/print-run.ts
    // refuses the others too, so this list is not the guard).
    ...scope.atlases
      .filter((a) => a.own)
      .map((a) => [String(a.atlas_id), `${a.name} — ${waiting_(a.labels, a.samples, a.reprints)}`] as const),
  ];
  return (
    <>
      <PageHeader title={p.heading} lede={p.intro} />
      {nothingPrepared && <Callout>{p.prepare.nothingToPrepare}</Callout>}
      {scope.awaiting_place > 0 && <Callout>{p.prepare.awaitingPlace(scope.awaiting_place)}</Callout>}
      {scope.stale_elevation > 0 && <Callout>{p.prepare.staleElevation(scope.stale_elevation)}</Callout>}

      <Card>
        <h2>{p.prepare.heading}</h2>
        <form method="post" action="/print-runs" class="form-column">
          <SelectField
            id="atlas_id"
            name="atlas_id"
            label={p.prepare.scopeLabel}
            value=""
            options={options}
            hint={p.prepare.programCovers(covered)}
          />
          <Meta block>{p.prepare.hint}</Meta>
          <p class="row">
            <Button>{p.prepare.button}</Button>
          </p>
        </form>
      </Card>

      {moved !== null && <Callout>{p.queue.moved(moved.moved, moved.taken, moved.alreadyThere, moved.inOthersQueue, moved.elsewhere, moved.samplesMoved, moved.noLabels, moved.notReleased, moved.inRun)}</Callout>}
      <MyQueue m={m} queue={queue} samples={queueSamples} ready={scope.my_queue} readySamples={scope.my_queue_samples} />
      <WaitingReprints m={m} waiting={waiting} />
      <EveryQueue m={m} queues={queues} />

      <h2>{p.title}</h2>
      {runs.length === 0 ? (
        <EmptyState>{p.none}</EmptyState>
      ) : (
        <DataTable
          rows={runs}
          columns={[
            {
              label: p.colRun,
              cell: (run) => (
                <a href={printRunHref(run.print_run_id)}>{p.run.title(run.prepared_at, run.for_person === null ? run.atlas_abbreviation : p.run.titleScope(run.for_person))}</a>
              ),
            },
            { label: p.colScope, cell: (run) => <Scope m={m} run={run} /> },
            { label: p.colState, cell: (run) => <StateChip m={m} state={run.state} kept={run.kept_by_printer} /> },
            {
              label: p.colPrepared,
              align: "date",
              cell: (run) => (
                <>
                  {m.format.day(run.prepared_at)}
                  <Meta block>{run.prepared_by}</Meta>
                </>
              ),
            },
            { label: p.colLabels, align: "number", cell: (run) => m.format.number(run.label_count) },
            { label: p.colSamples, align: "number", cell: (run) => m.format.number(run.sample_count) },
            { label: p.colCollectors, align: "number", cell: (run) => m.format.number(run.collector_count) },
            { label: p.colSheets, align: "number", cell: (run) => m.format.number(run.sheet_count) },
            { label: p.colPrinted, align: "date", cell: (run) => <When m={m} at={run.printed_at} /> },
            { label: p.colMailed, align: "date", cell: (run) => <When m={m} at={run.mailed_at} /> },
          ]}
        />
      )}
    </>
  );
}

/** The one action the run's state allows next, with the note it may carry. */
function NextAction({ m, run }: { m: Messages; run: RunDetail }) {
  const r = m.printRuns.run;
  const action = printRunHref(run.print_run_id);
  const next =
    run.state === "prepared"
      ? { path: "approve", label: r.approve, hint: r.approveHint }
      : run.state === "approved"
        ? { path: "printed", label: r.markPrinted, hint: r.markPrintedHint }
        : run.state === "printed"
          ? { path: "mailed", label: r.markMailed, hint: r.markMailedHint }
          : null;
  if (next === null) {
    return (
      <Meta block>
        {run.state === "canceled" ? r.canceledAt(m.format.dateTime(run.canceled_at!), run.note) : run.kept_by_printer ? r.keptByPrinter : r.done}
      </Meta>
    );
  }
  const canCancel = run.state === "prepared" || run.state === "approved";
  return (
    <>
      <form id="next-form" method="post" action={`${action}/${next.path}`} class="form-column">
        <TextField id="note" name="note" label={r.note} hint={r.noteHint} value={run.note} />
        <Meta block>{next.hint}</Meta>
      </form>
      {/* One form, two destinations: the note belongs to whichever button is
          pressed, so Cancel submits the same fields to its own action rather
          than an empty form of its own, which lost the reason typed for it. */}
      <p class="row">
        <Button form="next-form">{next.label}</Button>
        {canCancel && (
          <Button form="next-form" formaction={`${action}/cancel`} variant="outlined">
            {r.cancel}
          </Button>
        )}
      </p>
      {canCancel && <Meta block>{r.cancelHint}</Meta>}
    </>
  );
}

export function PrintRun({
  m,
  run,
  labels,
  canDownloadAddresses = false,
  heldForElevation = 0,
}: {
  m: Messages;
  run: RunDetail;
  labels: RunLabelRow[];
  /** Samples this run's Prepare left out for an elevation read at another point (beeline-trl9); shown only on the page the Prepare lands on. */
  heldForElevation?: number;
  /** Whether Beeline holds a key for Ideal Logic, which is where the addresses come from. */
  canDownloadAddresses?: boolean;
}) {
  const r = m.printRuns.run;
  const warned = labels.filter((l) => l.warnings !== null);
  return (
    <>
      <p>
        <a href="/print-runs">{r.back}</a>
      </p>
      <PageHeader
        title={r.title(run.prepared_at, run.for_person === null ? run.atlas_abbreviation : r.titleScope(run.for_person))}
        lede={
          <>
            {run.for_person !== null ? r.scopePerson(run.for_person) : run.atlas_name === null ? r.scopeProgram : r.scopeAtlas(run.atlas_name)}{" "}
            {r.counts(run.label_count, run.sample_count, run.collector_count, run.sheet_count, run.reprint_count)}
          </>
        }
        meta={
          <>
            <StateChip m={m} state={run.state} kept={run.kept_by_printer} /> {r.preparedBy(run.prepared_by, m.format.dateTime(run.prepared_at))}
          </>
        }
      />

      {heldForElevation > 0 && <Callout tone="warning">{r.heldForElevation(heldForElevation)}</Callout>}

      {/* Above the actions: the printer reads it before approving. */}
      {run.held.length > 0 && (
        <Callout tone="warning">
          {r.held(run.held.length)}
          <ul>
            {run.held.map((h) => (
              <li>
                <a href={`/samples/${h.sample_id}`}>{r.heldSample(h.collector, h.sample_number)}</a>: {h.reason}
              </li>
            ))}
          </ul>
        </Callout>
      )}
      {run.outOfDate.length > 0 && (
        <Callout tone="warning">
          {r.outOfDate(run.outOfDate.length)}
          <ul>
            {run.outOfDate.map((o) => (
              <li>
                <a href={`/samples/${o.sample_id}`}>{r.outOfDateSample(o.collector, o.sample_number, o.labels)}</a>:{" "}
                {o.changes.map((c) => r.outOfDateChange(r.outOfDateField[c.field], c.on_label, c.now)).join("; ")}
              </li>
            ))}
          </ul>
        </Callout>
      )}

      <Card>
        {/* A canceled run's labels were never printed and never will be:
            their numbers are burned and its samples are waiting again, so
            there are no sheets to offer. The table below stays, as history. */}
        {run.state !== "canceled" && (
          <p class="row">
            <LinkButton href={`${printRunHref(run.print_run_id)}/labels.pdf`} variant="tonal">
              {r.download}
            </LinkButton>
          </p>
        )}
        {/* A POST, so that nothing prefetches it: each download spends one of
            Ideal Logic's requests for the day. */}
        {run.state !== "canceled" && canDownloadAddresses && !run.all_to_printer && (
          <form method="post" action={`${printRunHref(run.print_run_id)}/addresses.csv`} class="row">
            <Button variant="tonal">{r.addresses.button}</Button>
            <Meta>{r.addresses.hint}</Meta>
          </form>
        )}
        {run.all_to_printer && !run.kept_by_printer && <Meta block>{r.allToPrinter}</Meta>}
        <NextAction m={m} run={run} />
      </Card>

      {run.split_samples > 0 && <Callout tone="warning">{r.splitSamples(run.split_samples)}</Callout>}


      {/* Not in a card: only a table that is a direct child of the page gets
          the full-bleed width, and a card boxed this one in beside a
          full-width table of the same columns just below it (Peter,
          2026-09-18). */}
      <h2>{warned.length === 0 ? r.warningsNone : r.warnings(warned.length)}</h2>
      {warned.length > 0 && (
        <>
          <Meta block>{r.warningsIntro}</Meta>
          <LabelTable m={m} labels={warned} />
        </>
      )}

      <h2>{r.labels}</h2>
      {labels.length === 0 ? <EmptyState>{r.noLabels}</EmptyState> : <LabelTable m={m} labels={labels} />}
    </>
  );
}

/** The six strings as they will print, one row per label, in sheet order. */
function LabelTable({ m, labels }: { m: Messages; labels: RunLabelRow[] }) {
  const r = m.printRuns.run;
  return (
    <DataTable
      rows={labels}
      columns={[
        { label: r.colSheet, align: "number", cell: (l) => m.format.number(l.sheet) },
        { label: r.colCell, align: "number", cell: (l) => m.format.number(l.cell) },
        {
          label: r.colNumber,
          align: "code",
          cell: (l) => (
            <>
              <a href={specimenHref(l.specimen_id)}>{l.number_text}</a>
              {l.reprint && (
                <>
                  {" "}
                  <Chip>{r.reprint}</Chip>
                </>
              )}
              {l.sent_to !== null && <Meta block>{r.goesTo(l.sent_to)}</Meta>}
            </>
          ),
        },
        { label: r.colCollector, cell: (l) => l.collector_text },
        { label: r.colDate, align: "date", cell: (l) => l.date_text },
        { label: r.colLocation, cell: (l) => l.location_text },
        { label: r.colCoordinates, align: "code", cell: (l) => l.coordinates_text },
        { label: r.colMethod, cell: (l) => l.method_text },
        { label: r.colSample, align: "code", cell: (l) => <a href={sampleHref(l.sample_id)}>{l.sample_number}</a> },
        { label: r.colWarnings, cell: (l) => <OrAbsent value={l.warnings} label={m.absence.none} /> },
      ]}
    />
  );
}
