import type { DuckDBConnection } from "@duckdb/node-api";
import type { Kysely } from "kysely";
import { resolver } from "./apply-person-overlay.js";
import type { Registrant, RegistrantRegion } from "./ideal-logic.js";
import { PROGRAM_MEMBERSHIP, type Database } from "./model.js";
import {
  type PersonChange,
  type PersonState,
  appendChanges,
  diffPerson,
  duckdbReader,
  knownPerson,
  lastKnown,
  readChanges,
  readPersonStates,
} from "./person-change.js";
import { CURATED_OVERLAY, mergeOverlays, readOverlay } from "./person-overlay.js";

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
 * **It only fills a gap, and never revises.** A person who has a
 * `person_membership` row, or any `home_atlas` row in either overlay file
 * (even an empty one, which staff use to clear), is never touched, and a
 * membership the job set is changed by nobody but staff afterwards.
 *
 * **It writes the store directly, not through the overlay.** Like the links to
 * registrations (schema/014), the job's decisions are not replayed onto a
 * rebuilt store (production is never rebuilt), the overlay cannot name a
 * person who shares a name and holds no account, the curated copy is public,
 * and an overlay row the job wrote would look to the job itself like a staff
 * decision. The row goes into `person_membership` and the change goes into the
 * person change log, with the job as author. It runs in a turn of the queue
 * of decisions about people, reading the links, the overlays and the
 * memberships inside it, so a staff decision cannot slip between its checks
 * and its writes.
 *
 * **The log is written first, then the store.** A person the log cannot name
 * (a shared name and no account) is left for staff. If the log cannot be
 * written no membership is set. If an insert fails after the log is written,
 * the log says more than the store, and the app's reconciliation at startup
 * (`recordPersonChanges` in src/app/main.ts) records the difference, since it
 * compares the store with what the log last said.
 *
 * Only the program is stored. An address or email address is read for its
 * state and atlas answer, and is not kept: nothing here puts one in a row, a
 * message or an error.
 */

export type MembershipFromRegistrationMode = "off" | "dry-run" | "on";

export function parseMembershipFromRegistrationMode(value: string | undefined): MembershipFromRegistrationMode {
  const text = value?.trim().toLowerCase();
  if (!text) return "off";
  if (text === "off" || text === "dry-run" || text === "on") return text;
  throw new Error("MEMBERSHIP_FROM_REGISTRATION must be off, dry-run or on");
}

/** Who the change log names as having decided. */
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

/** What the home address says: an atlas, a place no atlas covers, or nothing usable. */
export type AddressSays = { says: "atlas"; code: string } | { says: "no_atlas" } | { says: "unusable" };

export interface MembershipFromRegistrationResult {
  /** Fixed text and counts, for the job's detail. */
  detail: string;
  /** True where nothing could be written. */
  failed: boolean;
}

export interface MembershipPaths {
  overlay: string;
  /** The git-curated overlay, read to see what staff have already decided. */
  curatedOverlay?: string;
  changeLog: string;
}

/** The queue of decisions about people (src/app/decision-queue.ts). */
export type Turn = <T>(work: () => Promise<T>) => Promise<T>;

const regionOf = (r: Registrant): RegistrantRegion | null =>
  r.region !== undefined
    ? r.region
    : r.address === null
      ? null
      : { country: r.address.country, stateProvince: r.address.stateProvince, contradicted: false };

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
  turn: Turn = (work) => work(),
): Promise<MembershipFromRegistrationResult> {
  if (mode === "off") return { detail: "memberships: off", failed: false };

  // The atlas each state or province gives, by country as well as state.
  const regions = await db
    .selectFrom("atlas_region")
    .leftJoin("program", "program.entity_id", "atlas_region.atlas_id")
    .select(["atlas_region.state_province", "atlas_region.country", "program.code"])
    .execute();
  const atlasOf = new Map(regions.map((r) => [`${r.country}\u0000${r.state_province}`, r.code ?? null]));
  const addressSays = (r: Registrant): AddressSays => {
    const region = regionOf(r);
    if (region === null || region.contradicted || region.country === null || region.stateProvince === null) return { says: "unusable" };
    const key = `${region.country}\u0000${region.stateProvince.trim().toUpperCase()}`;
    if (!atlasOf.has(key)) return { says: "unusable" };
    const code = atlasOf.get(key) ?? null;
    return code === null ? { says: "no_atlas" } : { says: "atlas", code };
  };
  const byId = new Map(registrants.map((r) => [r.id, r]));

  interface Candidate { personId: number; program: string; why: "address" | "answer" | "no_atlas" | "unusable" }

  // One turn of the queue of decisions about people, so that a staff unlink,
  // a "none" or a relink queued ahead of the job is seen: the links, the
  // overlays and the memberships are all read inside it, and the decisions
  // are made from what was just read. The change log is written before the
  // store (below).
  const outcome = await turn(async () => {
    // People linked to a registration, with no membership. A person has one
    // linked registration (the latest decision, person_registration).
    const linked = await db
      .selectFrom("person_registration")
      .leftJoin("person_membership", "person_membership.person_id", "person_registration.person_id")
      .select(["person_registration.person_id", "person_registration.ideal_logic_id"])
      .where("person_membership.person_id", "is", null)
      .where("person_registration.ideal_logic_id", "is not", null)
      .execute();

    const overlay = mergeOverlays(
      await readOverlay(paths.curatedOverlay ?? CURATED_OVERLAY),
      await readOverlay(paths.overlay),
    );
    // Every home_atlas row, by the person it names now. The resolver knows
    // old names and accounts; a reference it cannot resolve names nobody here.
    const { resolve } = await resolver(conn, overlay);
    const staff = new Set<number>();
    for (const r of overlay) {
      if (r.field !== "home_atlas") continue;
      const found = resolve(r.person_ref);
      if (!("problem" in found)) staff.add(found.id);
    }

    // Deciding reads nothing that staff change.
    const candidates: Candidate[] = [];
    let disagree = 0;
    let ambiguous = 0;
    let decidedByStaff = 0;
    for (const row of linked) {
      // A registration this fetch no longer returns says nothing.
      const registrant = byId.get(row.ideal_logic_id as string);
      if (registrant === undefined) continue;
      const address = addressSays(registrant);
      const decision = decideFromRegistration(address.says === "atlas" ? address.code : null, registrant.atlases);
      if (decision.kind === "disagree") disagree++;
      else if (decision.kind === "ambiguous") ambiguous++;
      else if (staff.has(Number(row.person_id))) decidedByStaff++;
      else {
        const why = decision.program !== "MM" ? (address.says === "atlas" ? "address" : "answer") : address.says === "atlas" ? "address" : address.says;
        candidates.push({ personId: Number(row.person_id), program: decision.program, why });
      }
    }

    // Each person's entry for the change log, as the store would read once the
    // row is in. A person the log cannot name (a shared name and no account)
    // is not set: a membership with no entry would be a change nobody could
    // see.
    const read = duckdbReader(conn);
    const known = lastKnown(await readChanges(paths.changeLog));
    const todo: Candidate[] = [];
    const entries: PersonChange[] = [];
    let unnamed = 0;
    for (const c of candidates) {
      const states = await readPersonStates(read, `p.entity_id = ${c.personId}`);
      const before = [...states.states.values()][0];
      if (before === undefined) {
        unnamed++;
        continue;
      }
      const { states: _states, unreferenceable: _unreferenceable, ...store } = states;
      const after: PersonState = {
        ...before,
        fields: { ...before.fields, membership: c.program === "MM" ? PROGRAM_MEMBERSHIP : c.program },
      };
      const seen = knownPerson({ known, ...store }, before);
      entries.push(
        ...diffPerson(seen?.ref ?? before.ref, before, after, {
          source: "ideal_logic_registrants",
          author: MEMBERSHIP_JOB_AUTHOR,
          reason: MEMBERSHIP_JOB_REASON,
        }),
      );
      todo.push(c);
    }
    if (mode === "on") {
      // The log first, then the store. If the log cannot be written, no
      // membership is set. If an insert then fails, the log says more than
      // the store, and the app's reconciliation at startup (recordPersonChanges
      // in src/app/main.ts) records the difference, as a change from the
      // membership the log holds to none, since it compares the store with
      // what the log last said.
      await appendChanges(paths.changeLog, entries);
      for (const c of todo) {
        await conn.run(
          `INSERT INTO person_membership (person_id, program_id)
           SELECT $1, entity_id FROM program WHERE code = $2
           ON CONFLICT (person_id) DO NOTHING`,
          [c.personId, c.program] as never,
        );
      }
    }
    return { todo, decidedByStaff, unnamed, disagree, ambiguous };
  });
  const { disagree, ambiguous } = outcome;

  const set = new Map<string, number>();
  const mmWhy = { no_atlas: 0, unusable: 0 };
  for (const c of outcome.todo) {
    set.set(c.program, (set.get(c.program) ?? 0) + 1);
    if (c.program === "MM") {
      if (c.why === "no_atlas") mmWhy.no_atlas++;
      else mmWhy.unusable++;
    }
  }
  const total = outcome.todo.length;
  const byProgram = [...set]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, n]) =>
      code === "MM" && n > 0
        ? `MM ${n}: ${mmWhy.no_atlas} in a place with no atlas, ${mmWhy.unusable} with no usable address`
        : `${code} ${n}`,
    )
    .join(", ");
  const parts = [
    `memberships: ${total} ${mode === "on" ? "set" : "would be set"}${total > 0 ? ` (${byProgram})` : ""}`,
    `${disagree} left for staff (address and answer disagree)`,
    `${ambiguous} ambiguous`,
  ];
  if (outcome.unnamed > 0) parts.push(`${outcome.unnamed} left for staff (no name to log under)`);
  if (outcome.decidedByStaff > 0) parts.push(`${outcome.decidedByStaff} already decided by staff`);
  return { detail: parts.join(", "), failed: false };
}
