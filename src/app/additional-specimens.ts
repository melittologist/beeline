import { sql, type Kysely } from "kysely";
import {
  additionalRequestBlocker,
  changeAdditionalSpecimens,
  requestAdditionalSpecimens,
  withdrawAdditionalSpecimens,
} from "../additional-specimens.js";
import type { AdditionalSpecimenRequestState, Database } from "../model.js";
import { mayEnterTrapSamples } from "../trap-sample.js";
import type { Messages } from "./messages/index.js";
import { withPromotionLock } from "./promotion-lock.js";
import type { Actor, CorrectionDeps } from "./sample-corrections.js";
import { onSample, queueOwnerName } from "./sample-queue.js";

/**
 * Additional specimens from the sample page and the API (beeline-3vs.10): who
 * may ask, and the answers the pages and the API give. The rules about the
 * sample and the store are in src/additional-specimens.ts; this module adds
 * the person. Anyone who may enter trap samples may ask (Peter, 2026-12-03:
 * staff, program leads and trappers, `mayEnterTrapSamples`), never while
 * impersonating. The person is the one acted for, as entering a trap sample
 * reads it; the author recorded is the signed-in person.
 *
 * Each write takes the sample's turn in its queue (src/app/sample-queue.ts),
 * then the print runs' lock inside the writer, the order every correction
 * uses.
 */

type Refused<Why extends string> = Why extends string ? { ok: false; refusal: Why } : never;
type Invalid = Refused<"invalid"> & { problem: string };

/** Ways a request is refused that the person cannot fix by typing: who they are, or a sample that has moved on. */
export type AdditionalRefusal =
  | Refused<"impersonating" | "not_found" | "may_not_enter" | "already_asked" | "request_printing" | "request_in_run" | "request_closed" | "busy">
  | (Refused<"count_changed"> & { now: number })
  | Invalid;

export type AdditionalAnswer =
  | {
      ok: true;
      outcome: "saved" | "removed";
      sample_id: number;
      /** The request made, or null for a withdrawal. */
      request_id: number | null;
      /** How many labels the next print run would print for this sample. */
      pending: number;
      /** Whose print queue the labels are in, when one has them (their own run prints them); null: the regular run. */
      queue: string | null;
    }
  | AdditionalRefusal;

/** The catalog's sentence for each refusal a person can act on, for the API's 422 and the page's answer. */
export type AdditionalProblem = "quantity" | "not_trap" | "no_count" | "unnumbered" | "past_count";

export interface AskInput {
  /** A whole number of 1 or more, as text or a number. */
  quantity: string | number;
  /** The sample's number of specimens the form showed (sample_specimen_total). */
  seen: string | number;
  /** Null when the form carried no note, which on a change keeps the request's note. */
  note: string | null;
  problemFor: (problem: AdditionalProblem) => string;
}

const refused = <Why extends string>(refusal: Why): Refused<Why> => ({ ok: false, refusal }) as Refused<Why>;

/** Whole numbers a number input may send: digits, nothing else. */
const whole = (v: string | number): number | null => {
  const s = String(v).trim();
  return /^\d{1,7}$/.test(s) ? Number(s) : null;
};

async function pendingNow(db: Kysely<Database>, sampleId: number): Promise<number> {
  const found = await sql<{ pending_count: number }>`SELECT pending_count FROM pending_print_sample WHERE sample_id = ${sampleId}`.execute(db);
  return found.rows[0] === undefined ? 0 : Number(found.rows[0].pending_count);
}

/**
 * The connection for reads: the app's own, never the print writer, which a
 * freeze holds a transaction open on (the writers below take that one).
 */
const readConn = (deps: CorrectionDeps) => deps.conn ?? deps.printWriter;

/** The person gates every write shares: not impersonating, may enter trap samples. */
async function mayAsk(deps: CorrectionDeps, actor: Actor): Promise<Refused<"impersonating" | "may_not_enter"> | null> {
  if (actor.impersonating) return refused("impersonating");
  const conn = readConn(deps);
  if (conn === undefined || !(await mayEnterTrapSamples(conn, actor.personId, actor.staff))) return refused("may_not_enter");
  return null;
}

/** Ask for labels for additional specimens of a sample, or change an open request (`replaces`). */
export async function askForAdditionalSpecimens(
  deps: CorrectionDeps,
  actor: Actor,
  sampleId: number,
  input: AskInput & { replaces?: number },
): Promise<AdditionalAnswer> {
  const gate = await mayAsk(deps, actor);
  if (gate !== null) return gate;
  // While the nightly or the weekly sweep rewrites samples, nothing is
  // taken, from the page as from the API.
  if (deps.syncJobRunning()) return refused("busy");
  const conn = deps.printWriter ?? deps.conn!;
  const quantity = whole(input.quantity);
  return onSample(sampleId, async (): Promise<AdditionalAnswer> => {
    // Asked again once the sample's turn in its queue comes, since the nightly
    // may have started during that wait. Not again after the waits on the
    // promotion and print-run locks below: the nightly takes neither.
    if (deps.syncJobRunning()) return refused("busy");
    const invalid = (p: AdditionalProblem): Invalid => ({ ok: false, refusal: "invalid", problem: input.problemFor(p) });
    let result;
    if (input.replaces !== undefined) {
      if (quantity === null) return invalid("quantity");
      // The request changed must be this sample's.
      const of = await sql<{ sample_id: number; note: string | null }>`SELECT sample_id, note FROM additional_specimen_request WHERE entity_id = ${input.replaces}`.execute(deps.db);
      if (of.rows[0] === undefined || Number(of.rows[0].sample_id) !== sampleId) return refused("not_found");
      // No note sent keeps the one there: a reader the location is withheld
      // from is not shown it, so their form carries none (CodeRabbit).
      const note = input.note ?? of.rows[0].note;
      result = await withPromotionLock(() =>
        changeAdditionalSpecimens(conn, { requestId: input.replaces!, quantity, note, personId: actor.signedInPersonId }),
      );
    } else {
      const seen = whole(input.seen);
      if (seen === null) return refused("not_found");
      if (quantity === null) {
        // A sample that cannot take a request says why, before what was typed.
        const { blocker } = await additionalRequestBlocker(readConn(deps)!, sampleId);
        if (blocker === "not_found" || blocker === "already_asked") return refused(blocker);
        if (blocker === "printing") return refused("request_printing");
        if (blocker !== null) return invalid(blocker);
        return invalid("quantity");
      }
      // Behind the promotion lock, then the print runs' lock inside the
      // writer, as setSpecimenCount is: a promotion changing the count cannot
      // land between the writer's check of the count and its insert.
      result = await withPromotionLock(() =>
        requestAdditionalSpecimens(conn, { sampleId, quantity, seen, note: input.note, personId: actor.signedInPersonId }),
      );
    }
    if (!result.ok) {
      switch (result.refusal) {
        case "not_found":
        case "already_asked":
          return refused(result.refusal);
        case "count_changed":
          return { ok: false, refusal: "count_changed", now: result.now };
        case "printing":
          return refused("request_printing");
        case "in_run":
          return refused("request_in_run");
        case "closed":
          return refused("request_closed");
        default:
          return invalid(result.refusal);
      }
    }
    return { ok: true, outcome: "saved", sample_id: sampleId, request_id: result.requestId, pending: await pendingNow(deps.db, sampleId), queue: await queueOwnerName(deps.db, sampleId) };
  });
}

/** Take back an open request. One a live print run holds is refused: cancel the run first. */
export async function withdrawAdditionalRequest(deps: CorrectionDeps, actor: Actor, requestId: number): Promise<AdditionalAnswer> {
  const gate = await mayAsk(deps, actor);
  if (gate !== null) return gate;
  if (deps.syncJobRunning()) return refused("busy");
  const of = await sql<{ sample_id: number }>`SELECT sample_id FROM additional_specimen_request WHERE entity_id = ${requestId}`.execute(deps.db);
  if (of.rows[0] === undefined) return refused("not_found");
  const sampleId = Number(of.rows[0].sample_id);
  const conn = deps.printWriter ?? deps.conn!;
  return onSample(sampleId, async (): Promise<AdditionalAnswer> => {
    if (deps.syncJobRunning()) return refused("busy");
    const result = await withdrawAdditionalSpecimens(conn, { requestId, personId: actor.signedInPersonId });
    if (!result.ok) {
      if (result.refusal === "in_run") return refused("request_in_run");
      if (result.refusal === "closed") return refused("request_closed");
      return refused("not_found");
    }
    return { ok: true, outcome: "removed", sample_id: sampleId, request_id: null, pending: await pendingNow(deps.db, sampleId), queue: await queueOwnerName(deps.db, sampleId) };
  });
}

/** The catalog's sentence for a refusal, for a page to show. */
export function additionalRefusalText(m: Messages, refusal: AdditionalRefusal): string {
  const t = m.record.sample.additionalSpecimens.problems;
  switch (refusal.refusal) {
    case "invalid":
      return refusal.problem;
    case "impersonating":
      return m.errors.readOnlyImpersonating;
    case "not_found":
      return t.notFound;
    case "may_not_enter":
      return t.mayNot;
    case "already_asked":
      return t.alreadyAsked;
    case "request_printing":
      return t.printing;
    case "busy":
      return t.busy;
    case "count_changed":
      return t.countChanged(refusal.now);
    case "request_in_run":
      return t.inRun;
    case "request_closed":
      return t.closed;
  }
}

/** The page's problems, by the catalog. */
export const additionalProblemFor =
  (m: Messages) =>
  (p: AdditionalProblem): string =>
    m.record.sample.additionalSpecimens.problems[p];

/** One request as the sample page and the API read it. */
export interface AdditionalRequestRow {
  request_id: number;
  quantity: number;
  count_seen: number;
  through_place: number;
  state: AdditionalSpecimenRequestState;
  requested_by: string | null;
  requested_at: Date;
  note: string | null;
  /** The quantity of the request this one changed, for "changed from 4 to 6". */
  replaced_quantity: number | null;
  withdrawn_by: string | null;
  withdrawn_at: Date | null;
  print_run_id: number | null;
  /** When the run that answered it was prepared, and printed. */
  prepared_at: Date | null;
  printed_at: Date | null;
}

/** What every reader of a sample is told about additional specimens. */
export interface SampleAdditionalRecord {
  /** Newest first. */
  requests: AdditionalRequestRow[];
  /** The sample's number of specimens as shown (sample_specimen_total). */
  total: number;
  /** Labels the next run will print for the open request (its `outstanding`): the "+ 3 pending". */
  pending: number;
  /** An open request waits on a flag that blocks printing, or on the nightly placing the sample. */
  held: boolean;
}

/** What the sample page shows and offers: the record, and what this reader may do. */
export interface SampleAdditional extends SampleAdditionalRecord {
  /** Whether this reader is offered the open request's Take back and Change. */
  mayAsk: boolean;
  /** Whether the sample can take a new request now and this reader may ask: the button. */
  offered: boolean;
}

/** Every request for a sample, newest first, with the names the page shows. */
export async function loadAdditionalRequests(db: Kysely<Database>, sampleId: number): Promise<AdditionalRequestRow[]> {
  const found = await sql<AdditionalRequestRow>`
    SELECT q.request_id, q.quantity, q.count_seen, q.through_place, q.state,
           rb.display_name AS requested_by, q.requested_at, q.note,
           earlier.quantity AS replaced_quantity,
           wb.display_name AS withdrawn_by, q.withdrawn_at, q.print_run_id, r.prepared_at, r.printed_at
    FROM additional_specimen_request_state q
    LEFT JOIN print_run r ON r.entity_id = q.print_run_id
    LEFT JOIN person rb ON rb.entity_id = q.requested_by
    LEFT JOIN person wb ON wb.entity_id = q.withdrawn_by
    LEFT JOIN additional_specimen_request earlier ON earlier.entity_id = q.replaces_id
    WHERE q.sample_id = ${sampleId}
    ORDER BY q.requested_at DESC, q.request_id DESC`.execute(db);
  return found.rows.map((r) => ({
    ...r,
    request_id: Number(r.request_id),
    quantity: Number(r.quantity),
    count_seen: Number(r.count_seen),
    through_place: Number(r.through_place),
    replaced_quantity: r.replaced_quantity === null ? null : Number(r.replaced_quantity),
    print_run_id: r.print_run_id === null ? null : Number(r.print_run_id),
  }));
}

/**
 * A sample's total, and what the next print run will print for its open
 * request (`outstanding`, which is pending_print_sample's additional_count
 * while the sample is printable): the "+ 3 pending".
 */
export async function specimenTotal(db: Kysely<Database>, sampleId: number): Promise<{ total: number; pending: number }> {
  const found = await sql<{ total: number; pending: number }>`
    SELECT t.specimen_total AS total,
           coalesce((SELECT sum(q.outstanding) FROM additional_specimen_request_state q
                      WHERE q.sample_id = t.sample_id AND q.state = 'open'), 0) AS pending
    FROM sample_specimen_total t WHERE t.sample_id = ${sampleId}`.execute(db);
  const row = found.rows[0];
  return { total: Number(row?.total ?? 0), pending: Math.max(0, Number(row?.pending ?? 0)) };
}

/** The requests and the number of specimens shown, for every reader (the sample page and the API's sample). */
export async function loadSampleAdditional(
  db: Kysely<Database>,
  sampleId: number,
  /** The sample's total and pending when the caller has read them already (the sample page's SampleDetail). */
  known?: { total: number; pending: number },
): Promise<SampleAdditionalRecord> {
  const [requests, counted] = await Promise.all([loadAdditionalRequests(db, sampleId), known ?? specimenTotal(db, sampleId)]);
  // Asked only while a request is open, so a sample with none never reads printability for this.
  const held =
    requests.some((r) => r.state === "open") &&
    Boolean(
      (
        await sql<{ held: boolean }>`
          SELECT NOT EXISTS (SELECT 1 FROM printable_sample p WHERE p.sample_id = ${sampleId})
                 OR EXISTS (SELECT 1 FROM sample_awaiting_place w WHERE w.sample_id = ${sampleId}) AS held`.execute(db)
      ).rows[0]?.held,
    );
  return { requests, ...counted, held };
}

/** What this reader may do about additional specimens on the sample page. */
export async function sampleAdditional(deps: CorrectionDeps, actor: Actor, sampleId: number, record: SampleAdditionalRecord): Promise<SampleAdditional> {
  const conn = readConn(deps);
  const mayAskHere = conn !== undefined && (await mayAsk(deps, actor)) === null;
  const offered = mayAskHere && (await additionalRequestBlocker(conn!, sampleId)).blocker === null;
  return { ...record, mayAsk: mayAskHere, offered };
}
