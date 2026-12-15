import { sql, type Kysely } from "kysely";
import type { Database } from "./model.js";

/**
 * Who is an expert determiner (beeline-kgyd.16; the table is schema/181). The one definition (Peter, 2026-12-14) is the
 * view `expert_determiner`: a person is one only if their latest mark says so. Nobody else is, whatever determinations they
 * have (volunteers hold expert ones from the old system and Ecdysis). A staff upload records a determination as expert when its determiner is in that view.
 */

const CHUNK = 500;

/** The longest reason kept; the person's page stops typing there and the server cuts anything longer. */
export const EXPERT_REASON_MAX = 200;

/** The people, among these, who are expert determiners. */
export async function expertsAmong(db: Kysely<Database>, ids: readonly number[]): Promise<Set<number>> {
  const out = new Set<number>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await sql<{ id: number }>`
      SELECT person_id AS id FROM expert_determiner WHERE person_id IN (${sql.join(ids.slice(i, i + CHUNK))})`.execute(db);
    for (const d of r.rows) out.add(Number(d.id));
  }
  return out;
}

/** What the person's page says: whether they are an expert determiner, and why. */
export interface ExpertStanding {
  isExpert: boolean;
  /** marked: the latest mark says so (or says they are not). none: nobody has marked them, so they are not one. */
  basis: "marked" | "none";
  decidedBy: string | null;
  decidedAt: Date | null;
  /** Every mark, newest first. */
  marks: Array<{ isExpert: boolean; decidedBy: string; decidedAt: Date; reason: string | null }>;
}

export async function expertStanding(db: Kysely<Database>, personId: number): Promise<ExpertStanding> {
  const marks = await db
    .selectFrom("person_expert_event")
    .select(["is_expert", "decided_by", "decided_at", "reason"])
    .where("person_id", "=", personId)
    .orderBy("entity_id", "desc")
    .execute();
  const latest = marks[0];
  const isExpert = latest?.is_expert === true;
  return {
    isExpert,
    basis: latest !== undefined ? "marked" : "none",
    decidedBy: latest?.decided_by ?? null,
    decidedAt: latest?.decided_at ?? null,
    marks: marks.map((x) => ({ isExpert: x.is_expert, decidedBy: x.decided_by, decidedAt: x.decided_at, reason: x.reason })),
  };
}

export type ExpertDecision = { ok: true; outcome: "saved" | "unchanged"; was: boolean } | { ok: false; refusal: "unknown_person" };

/**
 * Record that staff mark a person as an expert determiner, or take the mark away. Saying what is already so records
 * nothing. Rows are only ever added.
 */
export async function decideExpert(
  db: Kysely<Database>,
  input: { personId: number; isExpert: boolean; decidedBy: string; reason?: string | null },
): Promise<ExpertDecision> {
  return db.transaction().execute(async (trx) => {
    const person = await trx.selectFrom("person").select("entity_id").where("entity_id", "=", input.personId).executeTakeFirst();
    if (person === undefined) return { ok: false, refusal: "unknown_person" } as const;
    const was = (await expertsAmong(trx, [input.personId])).has(input.personId);
    if (was === input.isExpert) return { ok: true, outcome: "unchanged", was } as const;
    const reason = input.reason?.trim().slice(0, EXPERT_REASON_MAX);
    await trx
      .insertInto("person_expert_event")
      .values({ person_id: input.personId, is_expert: input.isExpert, decided_by: input.decidedBy, reason: reason === undefined || reason === "" ? null : reason })
      .execute();
    return { ok: true, outcome: "saved", was } as const;
  });
}
