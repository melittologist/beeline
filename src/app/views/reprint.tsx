import type { Messages } from "../messages/index.js";
import type { ReprintCandidate, ReprintResult } from "../print-runs.js";
import { Button, Card, Combobox, Meta, PageHeader, Progress, SelectField, TextField } from "./components/index.js";

/**
 * The middle step of marking labels for reprint (beeline-k039): the ticked
 * specimens grouped by where their labels go by default, a choice for each
 * group, and the reason and note once for the whole request. Nothing is
 * kept on the server between the steps: the ids travel as hidden fields,
 * grouped by the field's name, and the confirm writes what this page said.
 *
 * "Another person" shows its name box with no script: the group's
 * `.send-to` container is styled with `:has()` on the checked radio
 * (components.css), so the box is drawn only while that radio is chosen.
 */

/** One group's fields are named by this key: `specimen_active`, `send_to_active`, `send_to_person_name_active`. */
type GroupKey = "active" | "settled";

function SendTo({ m, group, people, byDefault, single }: { m: Messages; group: GroupKey; people: readonly string[]; byDefault: "collector" | "me"; single: boolean }) {
  const t = m.listings.specimens.bulk.decide;
  const choices = [
    ["collector", single ? t.toCollector : t.toCollectors],
    ["me", t.toMe],
    ["print", t.toPrint],
    ["person", t.toPerson],
  ] as const;
  return (
    <div class="send-to">
      <fieldset>
        <legend>{t.sendTo}</legend>
        {choices.map(([value, label]) => (
          <label class="send-to-choice">
            <input type="radio" name={`send_to_${group}`} value={value} checked={value === byDefault} />
            {label}
          </label>
        ))}
      </fieldset>
      <div class="send-to-print-hint">
        <Meta block>{t.toPrintHint}</Meta>
      </div>
      <div class="send-to-person">
        <Combobox
          id={`send-to-person-${group}`}
          name={`send_to_person_name_${group}`}
          label={t.personName}
          choices={people.map((value) => ({ value }))}
        />
      </div>
    </div>
  );
}

/** How many labels of a group are listed; the rest are counted. */
const LISTED = 8;

/** The labels of one group, compactly: the field number and who collected it. Open only when short. */
function Labels({ m, rows, single }: { m: Messages; rows: readonly ReprintCandidate[]; single: boolean }) {
  return (
    <details open={rows.length <= LISTED}>
      <summary>{single ? m.listings.specimens.bulk.decide.showLabel : m.listings.specimens.bulk.decide.showLabels}</summary>
      <ul class="compact" role="list">
        {rows.slice(0, LISTED).map((r) => (
          <li>
            <span class="mono">{r.field_number ?? m.listings.specimens.noFieldNumber}</span> <Meta>{m.format.list(r.collectors)}</Meta>
          </li>
        ))}
        {rows.length > LISTED && <li>{m.listings.specimens.bulk.decide.andMore(rows.length - LISTED)}</li>}
      </ul>
    </details>
  );
}

export function ReprintDecide({
  m,
  active,
  settled,
  blocked,
  people,
  back,
  backTo,
}: {
  m: Messages;
  active: readonly ReprintCandidate[];
  settled: readonly ReprintCandidate[];
  blocked: readonly ReprintCandidate[];
  /** Everyone a label can be sent to, by name (reprintRecipientNames). */
  people: readonly string[];
  /** Where the way back goes, and what it is: the listing keeps its ticks in the tab; the specimen page has none. */
  back: string;
  backTo: "listing" | "specimen";
}) {
  const t = m.listings.specimens.bulk.decide;
  const b = m.listings.specimens.bulk;
  const markable = active.length + settled.length;
  const reasons = m.printRuns.reprintReason;
  const heading = (rows: readonly ReprintCandidate[]) => {
    const years = rows.map((r) => r.season);
    return t.group(rows.length, Math.min(...years), Math.max(...years));
  };
  const groups = [
    { key: "active" as const, rows: active, byDefault: "collector" as const },
    { key: "settled" as const, rows: settled, byDefault: "me" as const },
  ]
    .filter((g) => g.rows.length > 0)
    .map((g) => ({ ...g, heading: heading(g.rows) }));
  const backLink = <a href={back}>{backTo === "listing" ? t.backToListing : t.backToSpecimen}</a>;
  return (
    <>
      <Progress label={t.progress} steps={backTo === "specimen" ? t.stepsOne : t.steps} current={backTo === "specimen" ? 0 : 1} />
      <PageHeader title={backTo === "specimen" ? t.titleOne : t.title(markable)} />
      {markable === 0 && <p>{t.nothingToMark}</p>}
      <form method="post" action="/specimens/reprint" class="form-column">
        <input type="hidden" name="back" value={back} />
        {groups.map((g) => (
          <Card as="section">
            <h2>{g.heading}</h2>
            <SendTo m={m} group={g.key} people={people} byDefault={g.byDefault} single={backTo === "specimen"} />
            <Labels m={m} rows={g.rows} single={backTo === "specimen"} />
            {g.rows.map((r) => (
              <input type="hidden" name={`specimen_${g.key}`} value={String(r.specimen_id)} />
            ))}
          </Card>
        ))}
        {blocked.length > 0 && (
          <Card as="section">
            <h2>{t.blockedHeading(blocked.length)}</h2>
            <ul class="compact" role="list">
              {blocked.map((r) => (
                <li>
                  <span class="mono">{r.field_number ?? m.listings.specimens.noFieldNumber}</span>{" "}
                  <Meta>
                    {m.format.list(r.collectors)}: {b.blocker[r.blocker ?? ""]}
                  </Meta>
                </li>
              ))}
            </ul>
            {/* Carried so that the outcome counts them, as the one-step form's did. */}
            {blocked.map((r) => (
              <input type="hidden" name="specimen_blocked" value={String(r.specimen_id)} />
            ))}
          </Card>
        )}
        {markable > 0 && (
          <>
            <SelectField
              id="reprint-reason"
              name="reason"
              label={m.record.specimen.reprint.reason}
              value=""
              options={[["", m.record.specimen.reprint.noReason], ...Object.entries(reasons).map(([k, v]) => [k, v] as const)]}
            />
            <TextField id="reprint-note" name="note" label={m.record.specimen.reprint.note} />
          </>
        )}
        <p class="row">
          {markable > 0 && <Button>{b.button}</Button>}
          {backLink}
        </p>
      </form>
    </>
  );
}

/**
 * The last step: what a confirmed request did, read back from the store by
 * the instant it was written (reprintResult). Nothing here writes, so a
 * reload shows the same page.
 */
export function ReprintDone({
  m,
  result,
  notMarked,
  back,
  backTo,
  owner,
}: {
  m: Messages;
  result: ReprintResult;
  /** The labels asked for that were not marked, by reason, as the confirm counted them. */
  notMarked: { unnumbered: number; asked: number; printing: number };
  /** The listing or the specimen page the flow began on, ticks and all. */
  back: string;
  backTo: "listing" | "specimen";
  /** The login of the admin signed in, which the listing's stored ticks are keyed by. */
  owner: string;
}) {
  const t = m.listings.specimens.bulk.decide;
  const r = m.listings.specimens.bulk.result;
  const one = result.labels.length === 1;
  const single = backTo === "specimen";
  const skipped = notMarked.unnumbered + notMarked.asked + notMarked.printing;
  const [only] = result.labels;
  return (
    <>
      {/* The ticks this marking used up are cleared by the bulk-select script, under the key it stores them by.
          A flow that began on a specimen page used none, so the listing's ticks are left alone. */}
      {!single && <span hidden data-clear-ticks={`beeline:ticks:reprint:${owner}`}></span>}
      <Progress label={t.progress} steps={single ? t.stepsOne : t.steps} current={(single ? t.stepsOne : t.steps).length - 1} />
      <PageHeader title={single ? r.titleOne : r.title(result.labels.length)} />
      <ul class="compact" role="list">
        {result.toCollectors > 0 && <li>{one ? r.toCollectorOne : r.toCollectors(result.toCollectors)}</li>}
        {result.toMe > 0 && <li>{one ? r.toMeOne : r.toMe(result.toMe)}</li>}
        {result.inMyQueue > 0 && <li>{one ? r.inMyQueueOne : r.inMyQueue(result.inMyQueue)}</li>}
        {result.toPeople.map((p) => (
          <li>{one ? r.toPersonOne(p.name) : r.toPerson(p.labels, p.name)}</li>
        ))}
      </ul>
      {skipped > 0 && (
        <Card as="section">
          <h2>{r.notMarked(skipped)}</h2>
          <ul class="compact" role="list">
            {notMarked.unnumbered > 0 && <li>{r.unnumbered(notMarked.unnumbered)}</li>}
            {notMarked.asked > 0 && <li>{r.asked(notMarked.asked)}</li>}
            {notMarked.printing > 0 && <li>{r.printing(notMarked.printing)}</li>}
          </ul>
        </Card>
      )}
      <p class="row">
        <a href={back}>{backTo === "listing" ? t.backToListing : t.backToSpecimen}</a>
        {one && !single && only !== undefined && <a href={`/specimens/${only.specimen_id}`}>{r.viewSpecimen}</a>}
        {result.inMyQueue > 0 && <a href="/print-runs">{r.printQueueLink}</a>}
      </p>
    </>
  );
}
