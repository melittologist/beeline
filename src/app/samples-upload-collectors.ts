import type { DuckDBConnection } from "@duckdb/node-api";
import { resolver } from "../apply-person-overlay.js";
import { findName, foldName, type MatchedCollector } from "../collector-match.js";
import type { PersonOverlayRow } from "../person-overlay.js";
import type { LinkedCollector } from "./samples-upload-plan.js";

/**
 * The collectors of a samples file (beeline-kgyd.4.13).
 *
 * One rule names a collector for the preview and for applying, because applying plans the file again with the same
 * function. Each name is tried in this order:
 *
 *  1. The rule the trap form and staff's collector correction use (`matchName`, src/collector-match.ts).
 *  2. Where that finds nobody called that: the people staff linked to the name from this upload's preview
 *     (`upload_collector`, schema/182), by the name folded to letters and digits.
 *  3. Where that finds nobody too: the spellings old Beeline recorded for a person (`legacy_person_name`), folded the
 *     same way. If exactly one person has one, that is who is meant, and the page says so.
 *  4. Otherwise the name is unknown, and a row naming it is held. A name nobody is called may be added from the
 *     preview; a name two people answer to, and one that is not a name, may not.
 *
 * Nobody is made here. Staff add people from the preview as an action of its own, which writes the links.
 */

/** What staff decided for one name in the add action. */
export interface CollectorChoice {
  /** The name folded to letters and digits (`foldName`): the key of a group of spellings. */
  key: string;
  /** Add a new person with these names; or `existing`, a person already here. */
  add?: { given: string; family: string };
  existing?: number;
}

/** The display name a person added from a choice has: the given and family names, as labels print them. */
export const displayNameOf = (a: { given: string; family: string }): string => `${a.given.trim()} ${a.family.trim()}`;

/**
 * The given and family names a name is pre-filled with: the last word is the family name, as in "Ada Collector". A
 * name written "Collector, Ada" has its parts the other way round.
 */
export function splitName(name: string): { given: string; family: string } {
  const trimmed = name.trim().replace(/\s+/g, " ");
  const comma = /^([^,]+),\s*(.+)$/.exec(trimmed);
  if (comma !== null) return { given: comma[2]!.trim(), family: comma[1]!.trim() };
  const at = trimmed.lastIndexOf(" ");
  return at < 0 ? { given: "", family: trimmed } : { given: trimmed.slice(0, at), family: trimmed.slice(at + 1) };
}

/** A row of `upload_collector`. */
export interface CollectorLink {
  key: string;
  person_id: number;
  created: boolean;
}

/** What staff linked names of this upload to, by the folded name. */
export async function readLinks(conn: DuckDBConnection, uploadId: number): Promise<Map<string, CollectorLink>> {
  const reader = await conn.runAndReadAll(`SELECT name_key, person_id, created FROM upload_collector WHERE upload_id = $1`, [uploadId] as never);
  const out = new Map<string, CollectorLink>();
  for (const r of reader.getRowObjectsJS() as Array<{ name_key: string; person_id: number | bigint; created: boolean }>) {
    out.set(r.name_key, { key: r.name_key, person_id: Number(r.person_id), created: r.created });
  }
  return out;
}

/** The people each spelling old Beeline recorded belongs to, by the spelling folded as the matcher folds. Empty where the store has none. */
export async function readLegacySpellings(conn: DuckDBConnection): Promise<Map<string, Set<number>>> {
  const out = new Map<string, Set<number>>();
  const exists = await conn.runAndReadAll(`SELECT count(*) AS n FROM information_schema.tables WHERE table_name = 'legacy_person_name'`);
  if (Number((exists.getRowObjectsJS() as Array<{ n: number | bigint }>)[0]!.n) === 0) return out;
  const reader = await conn.runAndReadAll(`SELECT name, person_id FROM legacy_person_name`);
  for (const r of reader.getRowObjectsJS() as Array<{ name: string; person_id: number | bigint }>) {
    const key = foldName(String(r.name));
    if (key === "") continue;
    (out.get(key) ?? out.set(key, new Set()).get(key)!).add(Number(r.person_id));
  }
  return out;
}

/** How one name in the file came out. */
export type NameResolution =
  | { kind: "known"; person: MatchedCollector }
  /** Linked to a person from this upload's preview. */
  | { kind: "linked"; person: MatchedCollector; created: boolean; key: string }
  /** Found through a spelling old Beeline recorded. */
  | { kind: "old_spelling"; person: MatchedCollector }
  /** `addable` is true for a name nobody is called, which staff may add or link; false for one that cannot be placed any better. */
  | { kind: "unknown"; problem: string; addable: boolean; key: string };

export interface NameResolver {
  resolve(name: string): Promise<NameResolution>;
  /**
   * The names of a list as the matcher is to read them: a name that is found through its upload's links or an old
   * spelling is replaced by its person's id, which the matcher reads before anything else.
   */
  substitute(items: readonly string[]): Promise<string[]>;
}

/** `people` is everyone Beeline knows. `uploadId` is the upload whose links are read; null for none. The resolver is made once for a file. */
export async function nameResolver(conn: DuckDBConnection, people: readonly MatchedCollector[], uploadId: number | null): Promise<NameResolver> {
  const links = uploadId === null ? new Map<string, CollectorLink>() : await readLinks(conn, uploadId);
  // Read when first wanted: most files have no name it is needed for.
  let legacy: Map<string, Set<number>> | null = null;
  const cache = new Map<string, NameResolution>();
  const resolve = async (name: string): Promise<NameResolution> => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;
    const done = async (): Promise<NameResolution> => {
      const key = foldName(name);
      const found = await findName(conn, name, people, true);
      if ("person" in found) return { kind: "known", person: found.person };
      // Anything but a name nobody answers to cannot be placed better by looking further.
      if (!found.nobody) return { kind: "unknown", problem: found.problem, addable: false, key };
      const link = links.get(key);
      const linked = link === undefined ? undefined : people.find((p) => p.person_id === link.person_id);
      if (link !== undefined && linked !== undefined) return { kind: "linked", person: linked, created: link.created, key };
      legacy ??= await readLegacySpellings(conn);
      const ids = [...(legacy.get(key) ?? [])].filter((id) => people.some((p) => p.person_id === id));
      if (ids.length === 1) return { kind: "old_spelling", person: people.find((p) => p.person_id === ids[0])! };
      if (ids.length > 1) return { kind: "unknown", problem: `${name} was recorded for more than one person in old Beeline`, addable: false, key };
      return { kind: "unknown", problem: found.problem, addable: true, key };
    };
    const result = await done();
    cache.set(name, result);
    return result;
  };
  return {
    resolve,
    async substitute(items) {
      const out: string[] = [];
      for (const item of items) {
        const r = await resolve(item);
        out.push(r.kind === "old_spelling" || r.kind === "linked" ? String(r.person.person_id) : item);
      }
      return out;
    },
  };
}

/** The people whose family name folds to each of these, by that folded name. A family name is the person's own where they have one, else the last word of their display name. At most ten each. */
export async function peopleOfFamily(conn: DuckDBConnection, families: readonly string[]): Promise<Map<string, Array<{ person_id: number; display_name: string }>>> {
  const wanted = new Set(families.map(foldName).filter((f) => f !== ""));
  const out = new Map<string, Array<{ person_id: number; display_name: string }>>();
  if (wanted.size === 0) return out;
  const reader = await conn.runAndReadAll(`SELECT entity_id, display_name, family_name FROM person ORDER BY display_name`);
  for (const r of reader.getRowObjectsJS() as Array<{ entity_id: number | bigint; display_name: string; family_name: string | null }>) {
    const family = foldName(r.family_name ?? splitName(r.display_name).family);
    if (!wanted.has(family)) continue;
    const list = out.get(family) ?? out.set(family, []).get(family)!;
    if (list.length < 10) list.push({ person_id: Number(r.entity_id), display_name: r.display_name });
  }
  return out;
}

/** The overlay rows that make a person: what /people/new writes, less the iNaturalist account, which a collector may not have. */
export function newPersonRows(a: { given: string; family: string }, author: string, reason: string): PersonOverlayRow[] {
  const ref = `name:${displayNameOf(a)}`;
  return (
    [
      ["create", "yes"],
      ["given_name", a.given.trim()],
      ["family_name", a.family.trim()],
    ] as const
  ).map(([field, value]) => ({ person_ref: ref, field, value, author, reason }));
}

/** Why one name's choice cannot be made. `reason` picks the sentence. */
export type CollectorRefusal =
  | { key: string; reason: "both" }
  | { key: string; reason: "name_part" }
  | { key: string; reason: "not_a_person"; id: string }
  | { key: string; reason: "twice"; name: string }
  | { key: string; reason: "taken"; name: string };

/**
 * Every choice checked before anything is written. A new person needs both parts of their name; their display name
 * must be distinct from the other new ones, in the exact words and folded; and not taken: by a person here, exactly
 * or folded, by a spelling old Beeline recorded, exactly (the person overlay's resolver) or folded. An existing
 * person must be a person. Returns the refusals, none when the choices are good.
 */
export async function checkChoices(conn: DuckDBConnection, people: readonly MatchedCollector[], choices: readonly CollectorChoice[]): Promise<CollectorRefusal[]> {
  const refusals: CollectorRefusal[] = [];
  const legacy = choices.some((c) => c.add !== undefined) ? await readLegacySpellings(conn) : new Map<string, Set<number>>();
  const seen = new Map<string, string>();
  const overlay = await resolver(conn);
  for (const c of choices) {
    if (c.add !== undefined && c.existing !== undefined) {
      refusals.push({ key: c.key, reason: "both" });
      continue;
    }
    if (c.existing !== undefined) {
      if (!people.some((p) => p.person_id === c.existing)) refusals.push({ key: c.key, reason: "not_a_person", id: String(c.existing) });
      continue;
    }
    if (c.add === undefined) continue;
    if (c.add.given.trim() === "" || c.add.family.trim() === "") {
      refusals.push({ key: c.key, reason: "name_part" });
      continue;
    }
    const name = displayNameOf(c.add);
    const folded = foldName(name);
    if (seen.has(name) || seen.has(folded)) {
      refusals.push({ key: c.key, reason: "twice", name });
      continue;
    }
    seen.set(name, c.key);
    seen.set(folded, c.key);
    const found = overlay.resolve(`name:${name}`);
    const missing = "missing" in found && found.missing === true;
    const taken = people.some((p) => p.display_name === name || foldName(p.display_name) === folded) || !missing || (legacy.get(folded)?.size ?? 0) > 0;
    if (taken) refusals.push({ key: c.key, reason: "taken", name });
  }
  return refusals;
}

/** Every name this upload linked, with the person's name now, for the page of an upload that was applied (the file is not read again). */
export async function readLinkedCollectors(conn: DuckDBConnection, uploadId: number): Promise<LinkedCollector[]> {
  const reader = await conn.runAndReadAll(
    `SELECT l.name_key, l.person_id, l.created, p.display_name
       FROM upload_collector l JOIN person p ON p.entity_id = l.person_id
      WHERE l.upload_id = $1 ORDER BY p.display_name`,
    [uploadId] as never,
  );
  return (reader.getRowObjectsJS() as Array<{ name_key: string; person_id: number | bigint; created: boolean; display_name: string }>).map((r) => ({
    key: r.name_key,
    spellings: [],
    rows: 0,
    person_id: Number(r.person_id),
    display_name: r.display_name,
    created: r.created,
  }));
}
