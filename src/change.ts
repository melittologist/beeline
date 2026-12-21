import type { StateReader } from "./person-change.js";
import { timeStep } from "./step-timing.js";

/**
 * Acts: one row of `change` for each thing that wrote to the store's history (ADR 0009, step 3, beeline-bwhx).
 *
 * The table is `schema/184_change.sql`. Today the only kind of act is a pass over the samples
 * (`recordSampleChanges` in src/sample-change.ts), whose entries in `sample_change` carry the act's id as their
 * `change_id`. This file holds what every kind of act will share: the turn in which an act draws its id and commits,
 * and the statements that write its row.
 */

/** SQL text for a string: quoted, with its quotes doubled. */
export const sqlText = (v: string): string => `'${v.replaceAll("'", "''")}'`;

/** NULL for no text and for the empty string, which `change` never holds. */
export const nullableText = (v: string | undefined | null): string => (v === undefined || v === null || v === "" ? "NULL" : sqlText(v));

/** NULL for no number, for the empty string and for anything that is not a whole number. */
export const nullableInt = (v: number | string | null | undefined): string => {
  if (v === undefined || v === null || v === "") return "NULL";
  const n = Number(v);
  return Number.isInteger(n) ? String(n) : "NULL";
};

/**
 * An instant as a `TIMESTAMP` column takes it: UTC, to the millisecond. Text that is not an instant is an error, not
 * the present time: the act's row and each chunk of its entries are written by separate calls, and a fallback to the
 * clock would give them different instants.
 */
export const timestampLiteral = (at: string): string => {
  const ms = new Date(at).getTime();
  if (Number.isNaN(ms)) throw new Error(`not an instant: ${JSON.stringify(at)}`);
  const iso = new Date(ms).toISOString();
  return `CAST('${iso.slice(0, 10)} ${iso.slice(11, 23)}' AS TIMESTAMP)`;
};

/**
 * Several statements as one transaction, in one call: through the Kysely reader each call is a connection of its own,
 * so BEGIN in one call and COMMIT in another would not be a transaction. A failure rolls back.
 */
export async function runAtomically(read: StateReader, statements: readonly string[]): Promise<void> {
  if (statements.length === 0) return;
  if (statements.length === 1) {
    await read(statements[0]!);
    return;
  }
  try {
    await read(`BEGIN TRANSACTION;\n${statements.join(";\n")};\nCOMMIT`);
  } catch (err) {
    // A connection that is kept (the nightly's) is left in an aborted transaction; one that is not has already let it go.
    await read("ROLLBACK").catch(() => {});
    throw err;
  }
}

/** What an act says of itself, as `change` holds it. Empty text and no number are stored as NULL. */
export interface Act {
  /** ISO-8601 UTC. */
  at: string;
  source: string;
  /** The iNaturalist login of whoever decided; empty or absent where nobody did. */
  author?: string;
  authorPersonId?: number;
  reason?: string;
  jobRunId?: number;
}

const insertActStatement = (id: number, act: Act, at: string): string =>
  `INSERT INTO change (entity_id, changed_at, author_person_id, author, source, reason, job_run_id)
   VALUES (${id}, ${at}, ${nullableInt(act.authorPersonId)}, ${nullableText(act.author)}, ${sqlText(act.source)}, ${nullableText(act.reason)}, ${nullableInt(act.jobRunId)})`;

/**
 * The turn: one chain of promises for the process, so that acts draw their ids and commit one at a time, in the order
 * they asked. DuckDB draws a sequence outside transactions, so without it two overlapping acts could commit in the
 * other order of their ids, and a reader that takes the highest id it has seen as a cursor would skip the one that
 * committed late. One chain is enough because one process owns the store. A run that fails does not break the chain:
 * the next one starts when it has settled either way.
 */
let turn: Promise<unknown> = Promise.resolve();

export function changeTurn<T>(run: () => Promise<T>): Promise<T> {
  const held = turn.then(run);
  turn = held.then(
    () => {},
    () => {},
  );
  return held;
}

/**
 * Write an act: inside the turn, draw its id from `entity_id_seq`, then in one transaction insert its row in `change`
 * followed by the statements `statementsFor` returns for that id, and return the id. A failure rolls the whole
 * transaction back and leaves a gap in the numbers, which is harmless.
 *
 * `statementsFor` is synchronous, from an id to SQL text, so that its type keeps to the ADR's rule: inside the turn
 * there is the draw, the inserts and the commit, and nothing else. An act works out what it will write before it takes
 * the turn. The time the turn is held is measured (`timeStep`, with BEELINE_TIME_STEPS=1) as "change: turn held".
 */
export function commitAct(read: StateReader, act: Act, statementsFor: (changeId: number) => readonly string[]): Promise<number> {
  // An instant that cannot be read is refused here, before the turn is taken and before an id is drawn.
  let at: string;
  try {
    at = timestampLiteral(act.at);
  } catch (err) {
    return Promise.reject(err);
  }
  return changeTurn(() =>
    timeStep("change: turn held", async () => {
      const [drawn] = await read("SELECT CAST(nextval('entity_id_seq') AS INTEGER) AS id");
      const id = Number(drawn!.id);
      await runAtomically(read, [insertActStatement(id, act, at), ...statementsFor(id)]);
      return id;
    }),
  );
}

// ── Faults ───────────────────────────────────────────────────────────────

/** How many entries of `sample_change` disagree with their act (the view `change_fault`). */
export async function countChangeFaults(read: StateReader): Promise<number> {
  const [row] = await read("SELECT CAST(count(*) AS INTEGER) AS n FROM change_fault");
  return Number(row?.n ?? 0);
}

/**
 * At boot, after the sample history is in order: count the rows of `change_fault` and, if there are any, say so in the
 * log and hand an error to `report` (the app's Sentry reporter). It never throws and never stops the boot: a fault here
 * means an act has no row or an entry disagrees with its act, and nothing reads `change` yet. Returns the count.
 */
export async function reportChangeFaults(
  read: StateReader,
  report: (err: Error) => void,
  warn: (message: string) => void = console.warn,
): Promise<number> {
  let n: number;
  try {
    n = await countChangeFaults(read);
  } catch (err) {
    warn(`could not count the faults in the change table: ${(err as Error).message}`);
    return 0;
  }
  if (n > 0) {
    const message =
      `${n} entr${n === 1 ? "y" : "ies"} of sample_change ${n === 1 ? "has" : "have"} no row in change or disagree${n === 1 ? "s" : ""} with the act's row ` +
      `(the view change_fault lists them; the job ${RECORD_MISSING_CHANGES_JOB} writes the missing rows)`;
    warn(message);
    report(new Error(message));
  }
  return n;
}

// ── The repair ───────────────────────────────────────────────────────────

/** The administrator's job that writes the rows of `change` that acts lack. */
export const RECORD_MISSING_CHANGES_JOB = "record-missing-changes";

/**
 * The rule by which an act takes what its entries state, which migration 0156 uses too: for each column, the one value
 * its entries state, ignoring NULL and the empty string. The migration refuses to run when an act's entries state two.
 */
const ACT_FROM_ENTRIES_SQL = `SELECT change_id AS entity_id, min(changed_at) AS changed_at, min(author_person_id) AS author_person_id,
         min(nullif(author, '')) AS author, coalesce(min(nullif(source, '')), '') AS source,
         min(nullif(reason, '')) AS reason, min(job_run_id) AS job_run_id
  FROM sample_change
  WHERE change_id NOT IN (SELECT entity_id FROM change)
  GROUP BY change_id`;

/** The acts that lack a row and whose entries state two different values for something. */
const DISAGREEING_ACTS_SQL = `SELECT change_id FROM sample_change
  WHERE change_id NOT IN (SELECT entity_id FROM change)
  GROUP BY change_id
  HAVING count(DISTINCT changed_at) > 1 OR count(DISTINCT nullif(source, '')) > 1 OR count(DISTINCT nullif(author, '')) > 1
      OR count(DISTINCT author_person_id) > 1 OR count(DISTINCT nullif(reason, '')) > 1 OR count(DISTINCT job_run_id) > 1
  ORDER BY change_id`;

const MISSING_ACTS_SQL = "SELECT CAST(count(DISTINCT change_id) AS INTEGER) AS n FROM sample_change WHERE change_id NOT IN (SELECT entity_id FROM change)";

/**
 * Write a row of `change` for each act that has entries in `sample_change` and no row, by the migration's rule, and
 * return how many it wrote. A second run writes none. It inserts rows under ids that already exist, so it draws no id;
 * it takes the turn all the same, so that it does not read the table while an act is half written. If the entries of
 * some act state two different values for the same thing it writes nothing and says which acts.
 *
 * Needed after going back to a release older than this table and forward again (such a release writes entries
 * with no act), which the migration cannot do because the ledger records it as applied.
 */
export function recordMissingChanges(read: StateReader): Promise<number> {
  return changeTurn(async () => {
    const disagree = await read(DISAGREEING_ACTS_SQL);
    if (disagree.length > 0) {
      const ids = disagree.map((r) => String(r.change_id)).join(", ");
      throw new Error(`the entries of change ${ids} state two different values for the same thing, so no row of change was written for any act`);
    }
    const [before] = await read(MISSING_ACTS_SQL);
    const missing = Number(before?.n ?? 0);
    if (missing === 0) return 0;
    await read(
      `INSERT INTO change (entity_id, changed_at, author_person_id, author, source, reason, job_run_id)\n  SELECT entity_id, changed_at, author_person_id, author, source, reason, job_run_id FROM (${ACT_FROM_ENTRIES_SQL})`,
    );
    return missing;
  });
}

/** What the job says in its run's detail. */
export const describeMissingChanges = (n: number): string =>
  n === 0 ? "every act already has a row in change; nothing written" : `wrote ${n} row${n === 1 ? "" : "s"} of change for acts that had none`;
