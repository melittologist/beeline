import { sql, type Kysely } from "kysely";
import type { Database } from "../model.js";
/**
 * One save at a time for a sample, from reading it to recording the change
 * (beeline-p8y1). A save writes the corrections file, the live sample and the
 * sample change log; two saves of one sample interleaving could leave the
 * file holding one's value and the sample the other's, which a rebuild would
 * then act on, or record both under the first author (CodeRabbit and the
 * independent review on PR #314). The app is the one process that writes
 * any of them (ADR 0005), so a promise chain per sample is the whole lock.
 * Everything that corrects a sample goes through it: all seven corrections
 * in src/app/sample-corrections.ts (beeline-4ksk; until then only the
 * collector's edit and the place editor did), the Method pencil, and the
 * edit form of a sample entered in Beeline. What does not: the nightly
 * promotion and "Check iNaturalist now", which rewrite many samples in one
 * transaction and record their own history. The
 * queue does not nest: work running in a sample's turn must not ask for a
 * turn for the same sample, or it waits for itself.
 */
const queues = new Map<number, Promise<unknown>>();

export function onSample<T>(sampleId: number, work: () => Promise<T>): Promise<T> {
  const run = (queues.get(sampleId) ?? Promise.resolve()).catch(() => {}).then(work);
  queues.set(sampleId, run);
  void run
    .catch(() => {})
    .finally(() => {
      if (queues.get(sampleId) === run) queues.delete(sampleId);
    });
  return run;
}

/**
 * The name of the person whose print queue holds a sample's labels, or null when they are in the regular run
 * (sample_queue_person). The corrections that change what a sample has waiting answer with it, so the caller
 * can say whose run will print them (beeline-h35m).
 */
export async function queueOwnerName(db: Kysely<Database>, sampleId: number): Promise<string | null> {
  const found = await sql<{ name: string }>`
    SELECT p.display_name AS name FROM sample_queue_person q JOIN person p ON p.entity_id = q.person_id
    WHERE q.sample_id = ${sampleId}`.execute(db);
  return found.rows[0]?.name ?? null;
}
