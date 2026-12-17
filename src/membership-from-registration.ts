import type { DuckDBConnection } from "@duckdb/node-api";
import type { Kysely } from "kysely";
import { applyPersonOverlay } from "./apply-person-overlay.js";
import type { Registrant } from "./ideal-logic.js";
import { PROGRAM_MEMBERSHIP, type Database } from "./model.js";
import {
  appendChanges,
  diffPerson,
  duckdbReader,
  knownPerson,
  lastKnown,
  readChanges,
  readPersonStates,
} from "./person-change.js";
import {
  CURATED_OVERLAY,
  readOverlay,
  removeOverlayKeys,
  rowKey,
  upsertOverlay,
  type PersonOverlayRow,
} from "./person-overlay.js";

/**
 * Setting a person's membership from their Ideal Logic registration
 * (beeline-w8ab.11).
 *
 * Peter decided on 2026-12-17 that everyone Ideal Logic returns is enrolled in
 * Master Melittology (`MM`). What the registration adds is which atlas: the
 * home address says it (through `atlas_region`, the same lookup a sample's
 * state uses), and so does the answer to the atlas question. Neither is
 * reliable alone, so the step acts where one of them points at an atlas and
 * the other does not disagree, and leaves the rest for staff.
 *
 * **It only fills a gap.** A person who has a `person_membership` row, or any
 * `home_atlas` row in either overlay file (even an empty one, which staff use
 * to clear), is never touched. Staff's answer wins.
 *
 * **It writes what staff write**, through the same functions: the overlay row
 * first (the durable record), then the store, then the change log, with the
 * job as author. Only the program is stored. An address or email address is
 * read here for its state, country and atlas answer, and is not kept: nothing
 * here puts one in a row, a message or an error.
 */

export type MembershipFromRegistrationMode = "off" | "dry-run" | "on";

export function parseMembershipFromRegistrationMode(value: string | undefined): MembershipFromRegistrationMode {
  const text = value?.trim().toLowerCase();
  if (!text) return "off";
  if (text === "off" || text === "dry-run" || text === "on") return text;
  throw new Error("MEMBERSHIP_FROM_REGISTRATION must be off, dry-run or on");
}

/** Who the overlay and the change log name as having decided. */
export const MEMBERSHIP_JOB_AUTHOR = "Beeline nightly (Ideal Logic)";
export const MEMBERSHIP_JOB_REASON = "home address and atlas answer";

export type RegistrationDecision =
  | { kind: "set"; program: string }
  /** The address and the answer name different atlases. */
  | { kind: "disagree" }
  /** The answer names several atlases and the address names none. */
  | { kind: "ambiguous" };

/**
 * What one registration says, given the atlas its address falls in (or null)
 * and its answers. `MM` among the answers is "No Atlas Affiliation" and means
 * no atlas, so it is set aside.
 */
export function decideFromRegistration(addressAtlas: string | null, answers: readonly string[]): RegistrationDecision {
  const answered = [...new Set(answers.filter((code) => code !== "MM"))];
  if (addressAtlas !== null) {
    if (answered.length === 0 || answered.includes(addressAtlas)) return { kind: "set", program: addressAtlas };
    return { kind: "disagree" };
  }
  if (answered.length === 0) return { kind: "set", program: "MM" };
  if (answered.length === 1) return { kind: "set", program: answered[0]! };
  return { kind: "ambiguous" };
}

/** One person's registrations settled to one answer: they must all say the same thing. */
export function combineDecisions(decisions: readonly RegistrationDecision[]): RegistrationDecision {
  const first = decisions[0];
  if (first === undefined) return { kind: "ambiguous" };
  if (decisions.every((d) => d.kind === first.kind && (d.kind !== "set" || (first.kind === "set" && d.program === first.program)))) {
    return first;
  }
  return { kind: "ambiguous" };
}

export interface MembershipFromRegistrationResult {
  /** Fixed text and counts, for the job's detail. */
  detail: string;
  /** True where a decision could not be written. */
  failed: boolean;
}

export interface MembershipPaths {
  overlay: string;
  /** The git-curated overlay, read to see what staff have already decided. */
  curatedOverlay?: string;
  changeLog: string;
}

/**
 * One night's work. `registrants` is the night's single fetch. Writes nothing
 * in dry-run; returns text that holds counts and program codes only.
 */
export async function runMembershipFromRegistration(
  db: Kysely<Database>,
  conn: DuckDBConnection,
  registrants: readonly Registrant[],
  mode: MembershipFromRegistrationMode,
  paths: MembershipPaths,
): Promise<MembershipFromRegistrationResult> {
  if (mode === "off") return { detail: "memberships: off", failed: false };

  // The atlas each state or province gives, by country as well as state.
  const regions = await db
    .selectFrom("atlas_region")
    .leftJoin("program", "program.entity_id", "atlas_region.atlas_id")
    .select(["atlas_region.state_province", "atlas_region.country", "program.code"])
    .execute();
  const atlasOf = new Map(regions.map((r) => [`${r.country}\u0000${r.state_province}`, r.code ?? null]));
  const byId = new Map(registrants.map((r) => [r.id, r]));
  const decide = (r: Registrant): RegistrationDecision => {
    const a = r.address;
    const addressAtlas =
      a === null || a.country === null || a.stateProvince === null ? null : (atlasOf.get(`${a.country}\u0000${a.stateProvince.trim().toUpperCase()}`) ?? null);
    return decideFromRegistration(addressAtlas, r.atlases);
  };

  // People linked to a registration, with no membership.
  const linked = await db
    .selectFrom("person_registration")
    .leftJoin("person_membership", "person_membership.person_id", "person_registration.person_id")
    .select(["person_registration.person_id", "person_registration.ideal_logic_id"])
    .where("person_membership.person_id", "is", null)
    .where("person_registration.ideal_logic_id", "is not", null)
    .execute();
  const registrationsOf = new Map<number, string[]>();
  for (const row of linked) {
    const at = registrationsOf.get(Number(row.person_id));
    if (at) at.push(row.ideal_logic_id as string);
    else registrationsOf.set(Number(row.person_id), [row.ideal_logic_id as string]);
  }

  const set = new Map<string, number>();
  let disagree = 0;
  let ambiguous = 0;
  let unnamed = 0;
  let decidedByStaff = 0;
  let refused = 0;

  const staffRows = new Set(
    [...(await readOverlay(paths.curatedOverlay ?? CURATED_OVERLAY)), ...(await readOverlay(paths.overlay))]
      .filter((r) => r.field === "home_atlas")
      .map((r) => r.person_ref),
  );

  for (const [personId, ids] of registrationsOf) {
    // A registration this fetch no longer returns says nothing; a person with
    // none left in it is left alone.
    const seen = ids.map((id) => byId.get(id)).filter((r): r is Registrant => r !== undefined);
    if (seen.length === 0) continue;
    const decision = combineDecisions(seen.map(decide));
    if (decision.kind === "disagree") {
      disagree++;
      continue;
    }
    if (decision.kind === "ambiguous") {
      ambiguous++;
      continue;
    }

    const read = duckdbReader(conn);
    const first = await readPersonStates(read, `p.entity_id = ${personId}`);
    const before = [...first.states.values()][0];
    if (before === undefined) {
      unnamed++;
      continue;
    }
    if (staffRows.has(before.ref) || (before.altRef !== null && staffRows.has(before.altRef))) {
      decidedByStaff++;
      continue;
    }
    if (mode === "on") {
      const row: PersonOverlayRow = {
        person_ref: before.ref,
        field: "home_atlas",
        // The overlay spells Master Melittology with no atlas `program`.
        value: decision.program === "MM" ? PROGRAM_MEMBERSHIP : decision.program,
        author: MEMBERSHIP_JOB_AUTHOR,
        reason: MEMBERSHIP_JOB_REASON,
      };
      // Staff may have set it since the list above was read.
      const [now] = await (await conn.run(`SELECT count(*) FROM person_membership WHERE person_id = $1`, [personId] as never)).getRows();
      if (Number(now![0]) > 0) {
        decidedByStaff++;
        continue;
      }
      await upsertOverlay(paths.overlay, [row]);
      const applied = await applyPersonOverlay(conn, [row]);
      if (applied.unresolved.length > 0) {
        // A refused row left in the file would be replayed and refused at every rebuild.
        await removeOverlayKeys(paths.overlay, [rowKey(row)]);
        refused++;
        continue;
      }
      const afterStates = await readPersonStates(read, `p.entity_id = ${personId}`);
      const after = [...afterStates.states.values()][0];
      if (after !== undefined) {
        const { states: _states, unreferenceable: _u, ...store } = afterStates;
        const known = knownPerson({ known: lastKnown(await readChanges(paths.changeLog)), ...store }, before);
        await appendChanges(
          paths.changeLog,
          diffPerson(known?.ref ?? before.ref, before, after, {
            source: "ideal_logic_registrants",
            author: MEMBERSHIP_JOB_AUTHOR,
            reason: MEMBERSHIP_JOB_REASON,
          }),
        );
      }
    }
    set.set(decision.program, (set.get(decision.program) ?? 0) + 1);
  }

  const total = [...set.values()].reduce((a, b) => a + b, 0);
  const byProgram = [...set].sort(([a], [b]) => a.localeCompare(b)).map(([code, n]) => `${code} ${n}`).join(", ");
  const parts = [
    `memberships: ${total} ${mode === "on" ? "set" : "would be set"}${total > 0 ? ` (${byProgram})` : ""}`,
    `${disagree} left for staff (address and answer disagree)`,
    `${ambiguous} ambiguous`,
  ];
  if (unnamed > 0) parts.push(`${unnamed} with no name to file under`);
  if (decidedByStaff > 0) parts.push(`${decidedByStaff} already decided by staff`);
  if (refused > 0) parts.push(`${refused} refused by the store`);
  return { detail: parts.join(", "), failed: refused > 0 };
}
