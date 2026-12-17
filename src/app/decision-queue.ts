/**
 * The queue that lets one decision about a person run at a time. The web app
 * and the nightly jobs share one, since both read what has been decided and
 * then write (src/app/server.tsx, src/membership-from-registration.ts). In
 * process is enough, since one process owns the store (ADR 0005); what matters
 * is that the checks are read inside the turn, not before it.
 */
export type DecisionQueue = <T>(work: () => Promise<T>) => Promise<T>;

export function createDecisionQueue(): DecisionQueue {
  let queue: Promise<unknown> = Promise.resolve();
  return <T,>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => {});
    return run;
  };
}
