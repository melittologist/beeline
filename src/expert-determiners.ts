import { sql, type Kysely, type Transaction } from "kysely";
import { rebuildExpertCoverageIn } from "./expert-coverage.js";
import type { Database } from "./model.js";

/**
 * Who is an expert determiner, and in what (beeline-kgyd.16, beeline-jwjf; the table is schema/109). Staff marks decide,
 * and a mark names a person and either a node of the tree, which covers that node and every node filed under it, or no
 * node, which covers every name. For each person and node the latest mark decides; a mark for a node and one for every
 * name are separate pairs. Nobody without a live mark is an expert determiner, whatever determinations they have:
 * volunteers hold determinations that the old system and Ecdysis called expert.
 *
 * Whether a determination counts as an expert's is `determination_judged.counts_as_expert` (schema/109), which reads the
 * table of covered nodes (`expert_coverage`) that `applyExpertMarks` rebuilds in the same transaction as the mark.
 */

const CHUNK = 500;

/** The longest reason kept; the person's page stops typing there and the server cuts anything longer. */
export const EXPERT_REASON_MAX = 200;

/**
 * Ranks a mark may not name, because the filing rule can move a node among them (src/file-animals.ts) and the mark would
 * then cover other bees. A species or a node of an anchor rank (genus, family or above) is allowed (animal_anchor).
 */
export const UNMARKABLE_RANKS = ["subfamily", "tribe", "subtribe", "subgenus"] as const;

/** The people, among these, who have a live mark of any kind. */
export async function expertsAmong(db: Kysely<Database>, ids: readonly number[]): Promise<Set<number>> {
  const out = new Set<number>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await sql<{ id: number }>`
      SELECT DISTINCT person_id AS id FROM expert_determiner WHERE person_id IN (${sql.join(ids.slice(i, i + CHUNK))})`.execute(db);
    for (const d of r.rows) out.add(Number(d.id));
  }
  return out;
}

/** The key of one person and one name in the set `expertFor` returns. */
export const expertKey = (personId: number, animalId: number) => `${personId}:${animalId}`;

/**
 * Which of these (determiner, name) pairs count as an expert's: the determiner is marked for every name, or one of their
 * marks covers the name. The staff upload records a determination as expert on this (beeline-jwjf), and checks it again
 * when it applies.
 */
export async function expertFor(
  db: Kysely<Database> | Transaction<Database>,
  pairs: ReadonlyArray<readonly [personId: number, animalId: number]>,
): Promise<Set<string>> {
  const out = new Set<string>();
  const people = [...new Set(pairs.map(([p]) => p))];
  if (people.length === 0) return out;
  const everything = new Set<number>();
  for (let i = 0; i < people.length; i += CHUNK) {
    const r = await sql<{ id: number }>`
      SELECT person_id AS id FROM expert_determiner WHERE animal_id IS NULL AND person_id IN (${sql.join(people.slice(i, i + CHUNK))})`.execute(db);
    for (const d of r.rows) everything.add(Number(d.id));
  }
  const covered = new Set<string>();
  for (let i = 0; i < people.length; i += CHUNK) {
    const r = await sql<{ person_id: number; animal_id: number }>`
      SELECT person_id, animal_id FROM expert_coverage WHERE person_id IN (${sql.join(people.slice(i, i + CHUNK))})`.execute(db);
    for (const d of r.rows) covered.add(expertKey(Number(d.person_id), Number(d.animal_id)));
  }
  for (const [p, a] of pairs) if (everything.has(p) || covered.has(expertKey(p, a))) out.add(expertKey(p, a));
  return out;
}

/** One line to judge: the determination's determiner as stored, and the name it gives. */
export interface JudgedLine {
  determinerId: number | null;
  determinerName: string | null;
  animalId: number;
}

/**
 * Which of these lines would count as an expert's once saved: the same rule determination_judged applies. The determiner
 * is the person linked, or, where none is, the person the curated alias table (`determiner_alias`) binds the written name
 * to; that person must be marked for the name the line gives. A line with neither is not expert here (the staff upload
 * stores false for it). Returns the indexes of the lines that count.
 */
export async function linesCountingAsExpert(db: Kysely<Database> | Transaction<Database>, lines: readonly JudgedLine[]): Promise<Set<number>> {
  // The alias key is worked out in DuckDB, by the same lower(trim(...)) as the loader and determination_judged, so a name
  // whose case folding differs from JavaScript's (a dotted capital I) finds the same row they do.
  const names = [...new Set(lines.filter((l) => l.determinerId === null && l.determinerName !== null).map((l) => l.determinerName!))];
  const bound = new Map<string, number>();
  for (let i = 0; i < names.length; i += CHUNK) {
    const r = await sql<{ name: string; person_id: number }>`
      SELECT n.name, a.person_id
      FROM (VALUES ${sql.join(names.slice(i, i + CHUNK).map((n) => sql`(${n})`))}) n(name)
      JOIN determiner_alias a ON a.alias_key = lower(trim(n.name))
      WHERE a.person_id IS NOT NULL`.execute(db);
    for (const a of r.rows) bound.set(a.name, Number(a.person_id));
  }
  const who = lines.map((l) => l.determinerId ?? (l.determinerName === null ? null : (bound.get(l.determinerName) ?? null)));
  const experts = await expertFor(db, who.flatMap((p, i) => (p === null ? [] : [[p, lines[i]!.animalId] as const])));
  const out = new Set<number>();
  who.forEach((p, i) => {
    if (p !== null && experts.has(expertKey(p, lines[i]!.animalId))) out.add(i);
  });
  return out;
}

/** One live mark as the person's page and the API show it. */
export interface LiveMark {
  /** The node, or null where the mark covers every name. */
  animalId: number | null;
  rank: string | null;
  name: string | null;
  decidedBy: string;
  decidedAt: Date;
  reason: string | null;
  reference: string | null;
}

/** What the person's page says: the person's live marks, and every mark ever made. */
export interface ExpertStanding {
  /** Whether the person has any live mark. */
  isExpert: boolean;
  /** Every live mark, for every name first and then by name. */
  live: LiveMark[];
  /** Every mark and unmark, newest first. */
  marks: Array<{ animalId: number | null; isExpert: boolean; rank: string | null; name: string | null; decidedBy: string; decidedAt: Date; reason: string | null }>;
}

export async function expertStanding(db: Kysely<Database>, personId: number): Promise<ExpertStanding> {
  // One transaction, so the live marks and the history are read at the same moment, whatever is written between.
  return db.transaction().execute((trx) => readStanding(trx, personId));
}

async function readStanding(db: Kysely<Database>, personId: number): Promise<ExpertStanding> {
  const live = await sql<{ animal_id: number | null; rank: string | null; scientific_name: string | null; decided_by: string; decided_at: Date; reason: string | null; reference: string | null }>`
    SELECT m.animal_id, a.rank, a.scientific_name, m.decided_by, m.decided_at, m.reason, m.reference
    FROM expert_determiner m
    LEFT JOIN animal a ON a.entity_id = m.animal_id
    WHERE m.person_id = ${personId}
    ORDER BY m.animal_id IS NOT NULL, a.scientific_name, m.animal_id`.execute(db);
  const marks = await sql<{ animal_id: number | null; is_expert: boolean; rank: string | null; scientific_name: string | null; decided_by: string; decided_at: Date; reason: string | null }>`
    SELECT e.animal_id, e.is_expert, a.rank, a.scientific_name, e.decided_by, e.decided_at, e.reason
    FROM person_expert_event e
    LEFT JOIN animal a ON a.entity_id = e.animal_id
    WHERE e.person_id = ${personId}
    ORDER BY e.entity_id DESC`.execute(db);
  return {
    isExpert: live.rows.length > 0,
    live: live.rows.map((x) => ({
      animalId: x.animal_id === null ? null : Number(x.animal_id),
      rank: x.rank,
      name: x.scientific_name,
      decidedBy: x.decided_by,
      decidedAt: x.decided_at,
      reason: x.reason,
      reference: x.reference,
    })),
    marks: marks.rows.map((x) => ({ animalId: x.animal_id === null ? null : Number(x.animal_id), isExpert: x.is_expert, rank: x.rank, name: x.scientific_name, decidedBy: x.decided_by, decidedAt: x.decided_at, reason: x.reason })),
  };
}

/** What to do with one mark: add it (`isExpert` true) or take it away (false). A null node is the mark for every name. */
export interface MarkChange {
  animalId: number | null;
  isExpert: boolean;
}

export type MarkRefusal =
  | { ok: false; refusal: "unknown_person" }
  | { ok: false; refusal: "unknown_taxon"; animalId: number }
  | { ok: false; refusal: "taxon_rank"; animalId: number; rank: string; name: string };

export type MarkOutcome = { ok: true; outcome: "saved" | "unchanged"; written: number } | MarkRefusal;

/**
 * Apply several changes to one person's marks in one transaction, so narrowing a mark (take away the one for every name,
 * add several for nodes) is never seen half done. A change that says what is already so records nothing; rows are only
 * ever added. The table of covered nodes is rebuilt before the transaction commits. A node that does not exist, or whose
 * rank is one a mark may not name (UNMARKABLE_RANKS), refuses the whole set; taking a mark away is not refused for its
 * rank, because a mark may have been made before the rule.
 */
export async function applyExpertMarks(
  db: Kysely<Database>,
  input: { personId: number; changes: readonly MarkChange[]; decidedBy: string; reason?: string | null; reference?: string | null },
): Promise<MarkOutcome> {
  return db.transaction().execute(async (trx) => {
    const person = await trx.selectFrom("person").select("entity_id").where("entity_id", "=", input.personId).executeTakeFirst();
    if (person === undefined) return { ok: false, refusal: "unknown_person" } as const;
    const reason = input.reason?.trim().slice(0, EXPERT_REASON_MAX);
    // Every change is checked before any is written, so a refusal leaves nothing behind.
    for (const change of input.changes) {
      if (change.animalId === null || !change.isExpert) continue;
      const node = await sql<{ rank: string; scientific_name: string }>`SELECT rank, scientific_name FROM animal WHERE entity_id = ${change.animalId}`.execute(trx);
      const found = node.rows[0];
      if (found === undefined) return { ok: false, refusal: "unknown_taxon", animalId: change.animalId } as const;
      if ((UNMARKABLE_RANKS as readonly string[]).includes(found.rank)) {
        return { ok: false, refusal: "taxon_rank", animalId: change.animalId, rank: found.rank, name: found.scientific_name } as const;
      }
    }
    const live = await sql<{ animal_id: number | null }>`SELECT animal_id FROM expert_determiner WHERE person_id = ${input.personId}`.execute(trx);
    const state = new Map<number | null, boolean>(live.rows.map((r) => [r.animal_id === null ? null : Number(r.animal_id), true]));
    let written = 0;
    for (const change of input.changes) {
      if ((state.get(change.animalId) ?? false) === change.isExpert) continue;
      await trx
        .insertInto("person_expert_event")
        .values({
          person_id: input.personId,
          animal_id: change.animalId,
          is_expert: change.isExpert,
          decided_by: input.decidedBy,
          reason: reason === undefined || reason === "" ? null : reason,
          reference: input.reference ?? null,
        })
        .execute();
      state.set(change.animalId, change.isExpert);
      written += 1;
    }
    if (written > 0) await rebuildExpertCoverageIn(trx as unknown as Kysely<Database>);
    return { ok: true, outcome: written > 0 ? "saved" : "unchanged", written } as const;
  });
}

export type ExpertDecision = { ok: true; outcome: "saved" | "unchanged"; was: boolean } | MarkRefusal;

/**
 * Mark a person as an expert determiner for one node, or for every name (`animalId` null or left out), or take that mark
 * away. Saying what is already so records nothing.
 */
export async function decideExpert(
  db: Kysely<Database>,
  input: { personId: number; isExpert: boolean; decidedBy: string; animalId?: number | null; reason?: string | null; reference?: string | null },
): Promise<ExpertDecision> {
  const animalId = input.animalId ?? null;
  const was = (await sql<{ n: number }>`
    SELECT count(*) AS n FROM expert_determiner WHERE person_id = ${input.personId} AND animal_id IS NOT DISTINCT FROM ${animalId}`.execute(db)).rows[0];
  const result = await applyExpertMarks(db, { ...input, changes: [{ animalId, isExpert: input.isExpert }] });
  return result.ok ? { ok: true, outcome: result.outcome, was: Number(was?.n ?? 0) > 0 } : result;
}

/** The id of the node a rank and a scientific name name, the pair that is the tree's own key; null where there is none. */
export async function markableNode(db: Kysely<Database>, rank: string, name: string): Promise<number | null> {
  const r = await sql<{ entity_id: number }>`SELECT entity_id FROM animal_tree WHERE rank = ${rank} AND scientific_name = ${name}`.execute(db);
  return r.rows[0] === undefined ? null : Number(r.rows[0].entity_id);
}

/**
 * One live mark as the API lists it: the person, the node and who made it. `taxon` is null for a mark for every name
 * (`animal_id` is null too) and for a mark whose node has left the tree (`animal_id` is the old id, `taxon_gone` true).
 */
export interface ExpertListing {
  person_id: number;
  display_name: string;
  animal_id: number | null;
  taxon: { rank: string; name: string } | null;
  taxon_gone: boolean;
  decided_by: string;
  decided_at: string;
  reason: string | null;
  reference: string | null;
}

/** The live marks now, by person and then taxon, every name first. */
export async function listExperts(db: Kysely<Database>): Promise<ExpertListing[]> {
  const r = await sql<{ person_id: number; display_name: string; animal_id: number | null; rank: string | null; scientific_name: string | null; decided_by: string; decided_at: Date; reason: string | null; reference: string | null }>`
    SELECT m.person_id, p.display_name, m.animal_id, a.rank, a.scientific_name, m.decided_by, m.decided_at, m.reason, m.reference
    FROM expert_determiner m
    JOIN person p ON p.entity_id = m.person_id
    LEFT JOIN animal a ON a.entity_id = m.animal_id
    ORDER BY p.display_name, m.person_id, m.animal_id IS NOT NULL, a.scientific_name`.execute(db);
  return r.rows.map((x) => ({
    person_id: Number(x.person_id),
    display_name: x.display_name,
    animal_id: x.animal_id === null ? null : Number(x.animal_id),
    taxon: x.rank === null || x.scientific_name === null ? null : { rank: x.rank, name: x.scientific_name },
    taxon_gone: x.animal_id !== null && x.scientific_name === null,
    decided_by: x.decided_by,
    decided_at: x.decided_at.toISOString(),
    reason: x.reason,
    reference: x.reference,
  }));
}
