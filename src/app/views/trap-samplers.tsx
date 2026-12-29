import type { TrapSampler, TrapSamplingStanding } from "../../trap-sampling.js";
import type { Messages } from "../messages/index.js";
import { Breadcrumbs, Button, Callout, Card, Combobox, DataTable, EmptyState, Meta, PageHeader, type ComboboxChoice } from "./components/index.js";

/** Where staff and leads decide who may enter trap samples. */
export const TRAP_SAMPLERS_HREF = "/trap-samples/people";

/** Why a person may or may not enter trap samples, in a sentence. */
export const standingText = (m: Messages, standing: TrapSamplingStanding): string => {
  const t = m.trapSamplers.why;
  return standing.basis === "granted" || standing.basis === "removed"
    ? t[standing.basis](standing.decidedBy, m.format.date(standing.decidedAt))
    : t[standing.basis];
};

/**
 * Who may enter trap samples (beeline-3vs.1), for staff and program leads: a
 * box to let somebody in, everyone who may with a button to stop each, and
 * everyone stopped with a button to let them back. Staff and leads always may,
 * so the page says that rather than listing them.
 */
export function TrapSamplersPage({
  m,
  people,
  choices,
  typed = "",
  notice,
  problem,
}: {
  m: Messages;
  people: readonly TrapSampler[];
  choices: readonly ComboboxChoice[];
  /** What was typed in the box, given back where it named nobody. */
  typed?: string;
  notice?: string;
  problem?: string;
}) {
  const t = m.trapSamplers;
  const stopped = people.filter((p) => p.standing.basis === "removed");
  const may = people.filter((p) => p.standing.basis !== "removed");
  const table = (rows: readonly TrapSampler[], granted: boolean) => (
    <DataTable
      narrow
      rows={rows}
      columns={[
        {
          label: t.colPerson,
          cell: (p) => (
            <>
              {p.name}
              <Meta block>{standingText(m, p.standing)}</Meta>
            </>
          ),
        },
        {
          label: t.colChange,
          hidden: true,
          cellClass: "actions",
          cell: (p) => (
            <form method="post" action={TRAP_SAMPLERS_HREF}>
              <input type="hidden" name="person" value={String(p.personId)} />
              <input type="hidden" name="granted" value={granted ? "yes" : "no"} />
              <Button variant="outlined">
                {granted ? t.allow : t.stop}
                <span class="visually-hidden"> {p.name}</span>
              </Button>
            </form>
          ),
        },
      ]}
    />
  );
  return (
    <>
      <Breadcrumbs label={m.programs.title} trail={[{ href: "/programs", label: m.programs.title }]} />
      <PageHeader title={t.title} lede={t.intro} />
      {problem !== undefined && <Callout tone="blocking">{problem}</Callout>}
      {notice !== undefined && <Callout tone="success">{notice}</Callout>}
      <Card>
        <h2>{t.addHeading}</h2>
        <form method="post" action={TRAP_SAMPLERS_HREF} class="form-column">
          <input type="hidden" name="granted" value="yes" />
          <Combobox id="trap-sampler" name="person" label={t.addPerson} hint={t.addHint} value={typed} choices={[...choices]} />
          <p class="row">
            <Button>{t.allow}</Button>
          </p>
        </form>
      </Card>
      <h2>{t.mayHeading(may.length)}</h2>
      {may.length === 0 ? <EmptyState>{t.nobody}</EmptyState> : table(may, false)}
      {stopped.length > 0 && (
        <>
          <h2>{t.stoppedHeading(stopped.length)}</h2>
          {table(stopped, true)}
        </>
      )}
    </>
  );
}

/** The same decision on one person's page, which only staff open. Staff and leads always may, so theirs has no button. */
export function TrapSamplingCard({ m, standing, action }: { m: Messages; standing: TrapSamplingStanding; action: string }) {
  const t = m.trapSamplers;
  const always = standing.basis === "staff" || standing.basis === "leads";
  const may = standing.basis === "granted" || standing.basis === "trapped";
  return (
    <Card>
      <h2>{t.cardHeading}</h2>
      <Meta block>{t.cardHint}</Meta>
      <p id="trap-sampling-now">{standingText(m, standing)}</p>
      {!always && (
        <form method="post" action={`${action}/trap-sampling`}>
          <input type="hidden" name="granted" value={may ? "no" : "yes"} />
          <p class="row">
            <Button variant={may ? "outlined" : "tonal"}>{may ? t.stop : t.allow}</Button>
          </p>
        </form>
      )}
      <p>
        <a href={TRAP_SAMPLERS_HREF}>{t.link}</a>
      </p>
    </Card>
  );
}
