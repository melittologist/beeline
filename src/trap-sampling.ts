import type { Kysely } from "kysely";
import type { Database, TrapSamplingStandingView } from "./model.js";

/**
 * Deciding who may enter trap samples (beeline-3vs.1; the table is schema/016,
 * the view schema/186). Staff and program leads decide, with the same power:
 * either may let anyone in, stop anyone, and change what the other decided
 * (Peter, 2026-12-29). Whether a person may enter is asked through
 * `mayEnterTrapSamples` (src/trap-sample.ts).
 */

/** Why a person may or may not enter trap samples; `none` where nothing lets them. */
export type TrapSamplingStanding =
  | { basis: "staff" | "leads" | "trapped" | "none" }
  | { basis: "granted" | "removed"; decidedBy: string; decidedAt: Date };

const standing = (row: Pick<TrapSamplingStandingView, "basis" | "decided_by" | "decided_at"> | undefined, staff: boolean): TrapSamplingStanding => {
  if (staff) return { basis: "staff" };
  if (row === undefined) return { basis: "none" };
  return row.basis === "granted" || row.basis === "removed"
    ? { basis: row.basis, decidedBy: row.decided_by!, decidedAt: row.decided_at! }
    : { basis: row.basis };
};

/** One person's standing, as their page shows it. */
export async function trapSamplingStanding(db: Kysely<Database>, personId: number): Promise<TrapSamplingStanding> {
  const staff = await db.selectFrom("person_admin").select("person_id").where("person_id", "=", personId).executeTakeFirst();
  const row = await db.selectFrom("trap_sampling_standing").selectAll().where("person_id", "=", personId).executeTakeFirst();
  return standing(row, staff !== undefined);
}

export type TrapSamplingDecision =
  | { ok: true; outcome: "saved" | "unchanged" }
  /** `always`: they are staff or lead a program, so there is nothing to decide. */
  | { ok: false; refusal: "unknown_person" | "always" };

/**
 * Let a person enter trap samples, or stop them. Records nothing where that
 * is already so. The caller takes its turn in the queue of decisions about
 * people, since two inserts at once would both pass the check here.
 */
export async function decideTrapSampling(
  db: Kysely<Database>,
  input: { personId: number; granted: boolean; decidedBy: string },
): Promise<TrapSamplingDecision> {
  return db.transaction().execute(async (trx) => {
    const person = await trx.selectFrom("person").select("entity_id").where("entity_id", "=", input.personId).executeTakeFirst();
    if (person === undefined) return { ok: false, refusal: "unknown_person" } as const;
    const { basis } = await trapSamplingStanding(trx, input.personId);
    if (basis === "staff" || basis === "leads") return { ok: false, refusal: "always" } as const;
    const may = basis === "granted" || basis === "trapped";
    if (may === input.granted) return { ok: true, outcome: "unchanged" } as const;
    await trx
      .insertInto("person_trap_sampling_change")
      .values({ person_id: input.personId, granted: input.granted, decided_by: input.decidedBy })
      .execute();
    return { ok: true, outcome: "saved" } as const;
  });
}
