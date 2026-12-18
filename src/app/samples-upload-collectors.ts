import type { DuckDBConnection } from "@duckdb/node-api";
import type { Kysely } from "kysely";
import { resolver } from "../apply-person-overlay.js";
import { findName, foldName, type MatchedCollector } from "../collector-match.js";
import type { Database } from "../model.js";
import type { PersonOverlayRow } from "../person-overlay.js";
import { en } from "./messages/en.js";
import type { LinkedCollector } from "./samples-upload-plan.js";

/**
 * The collectors of a samples file (beeline-kgyd.4.13).
 *
 * One rule names a collector for the preview and for applying, because applying plans the file again with the same
 * function. Each name is tried in this order:
 *
 *  1. The rule the trap form and staff's collector correction use (`matchName`, src/collector-match.ts): an id, an
 *     `inat:` entry, an exact display name, the folded name.
 *  2. Inside that rule, after an id or an `inat:` entry and before any display-name match: the person staff linked the
 *     name to from this upload's preview (`upload_collector`, schema/183), by the name folded to letters and digits.
 *     The link outranks both display-name matches, so a person added or renamed later to the same name, or to one that
 *     folds the same, cannot take the name from the person staff chose, and the rows always go to the person the page
 *     names. It also settles a name two people answer to.
 *  3. Where that finds nobody called that: the spellings old Beeline recorded for a person (`legacy_person_name`),
 *     folded the same way. If exactly one person has one, that is who is meant, and the page says so.
 *  4. Otherwise the name is unknown, and a row naming it is held. A name nobody is called may be added from the
 *     preview. A link by id can place any name that has a letter or digit in it and is not an id or an `inat:` entry,
 *     including a name two people answer to (`linkable`). A name that is not a name, an id that is nobody's and an
 *     `inat:` entry can only be corrected in the file, so each is a group of its own (key `raw:<spelling>`) and is
 *     never offered as a name, whatever other spellings the file has.
 *
 * Nobody is made here. Staff add people from the preview as an action of its own, which writes the links.
 */

/** A person a name might mean, as the preview offers them: their name, linked to their page, and a note that tells people of one name apart. */
export interface PersonChoice {
  person_id: number;
  display_name: string;
  note: string;
}

/**
 * The people with these ids as the preview offers them, in the order given, each with a note that tells look-alikes
 * apart by what they have collected: how many samples, in which years, for which programs, and the iNaturalist login
 * where there is one. A sample counts for every collector listed on it (`sample_collector`), as the roster counts them.
 * Everything is read in four queries however many people there are. An id that is nobody is left out.
 */
export async function describePeople(conn: DuckDBConnection, ids: readonly number[]): Promise<PersonChoice[]> {
  const wanted = [...new Set(ids)].filter((id) => Number.isSafeInteger(id));
  if (wanted.length === 0) return [];
  const list = wanted.join(", ");
  const all = async <T,>(sql: string): Promise<T[]> => (await conn.runAndReadAll(sql)).getRowObjectsJS() as unknown as T[];
  const people = await all<{ entity_id: number | bigint; display_name: string }>(`SELECT entity_id, display_name FROM person WHERE entity_id IN (${list})`);
  const logins = new Map(
    (await all<{ person_id: number | bigint; login: string }>(`SELECT person_id, login FROM inat_account WHERE person_id IN (${list})`)).map((r) => [Number(r.person_id), r.login]),
  );
  const programs = new Map<number, string[]>();
  for (const r of await all<{ person_id: number | bigint; code: string }>(
    `SELECT m.person_id, g.code FROM person_membership m JOIN program g ON g.entity_id = m.program_id WHERE m.person_id IN (${list}) ORDER BY g.code`,
  )) {
    const own = programs.get(Number(r.person_id)) ?? programs.set(Number(r.person_id), []).get(Number(r.person_id))!;
    if (!own.includes(r.code)) own.push(r.code);
  }
  const collected = new Map(
    (
      await all<{ person_id: number | bigint; samples: number | bigint; first: number | bigint | null; last: number | bigint | null }>(
        `SELECT c.person_id, count(*) AS samples, min(year(s.date_start)) AS first, max(year(s.date_start)) AS last
           FROM sample_collector c JOIN sample s ON s.entity_id = c.sample_id
          WHERE c.person_id IN (${list}) GROUP BY c.person_id`,
      )
    ).map((r) => [Number(r.person_id), { samples: Number(r.samples), first: r.first === null ? null : Number(r.first), last: r.last === null ? null : Number(r.last) }]),
  );
  const found = new Map(
    people.map((r): [number, PersonChoice] => {
      const id = Number(r.entity_id);
      const own = collected.get(id) ?? { samples: 0, first: null, last: null };
      return [id, { person_id: id, display_name: r.display_name, note: en.uploads.page.collectorPersonNote(own.samples, own.first, own.last, (programs.get(id) ?? []).join(" / "), logins.get(id) ?? "") }];
    }),
  );
  return wanted.flatMap((id) => found.get(id) ?? []);
}

/**
 * Who a name typed under Someone else means, by the rule the collectors page uses (`findName` without links): an id,
 * an `inat:` entry, an exact display name, the folded name. `many` carries the people it could be, for the page to
 * offer as choices.
 */
export async function resolveOther(
  conn: DuckDBConnection,
  people: readonly MatchedCollector[],
  typed: string,
): Promise<{ personId: number } | { reason: "empty" } | { reason: "nobody" } | { reason: "many"; more: number[] }> {
  const name = typed.trim();
  if (name === "") return { reason: "empty" };
  const found = await findName(conn, name, people, true);
  if ("person" in found) return { personId: found.person.person_id };
  const exact = people.filter((p) => p.display_name === name);
  const alike = exact.length > 1 ? exact : people.filter((p) => foldName(p.display_name) === foldName(name));
  return !found.nobody && alike.length > 1 ? { reason: "many", more: alike.map((p) => p.person_id) } : { reason: "nobody" };
}

/** What staff decided for one name in the add action. */
export interface CollectorChoice {
  /** The name folded to letters and digits (`foldName`): the key of a group of spellings. */
  key: string;
  /** Add a new person with these names; or `existing`, a person already here. */
  add?: { given: string; family: string };
  existing?: number;
}

/** A name part with the runs of spaces inside it made one. */
const tidy = (s: string): string => s.trim().replace(/\s+/g, " ");

/** The display name a person added from a choice has: the given and family names, as labels print them, one space between. */
export const displayNameOf = (a: { given: string; family: string }): string => `${tidy(a.given)} ${tidy(a.family)}`;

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

/** Whether a link by id can place a name: it is not an id and not an `inat:` entry, which the matcher reads first, and it has a letter or digit. */
export const isLinkable = (name: string): boolean => !/^\d+$/.test(name) && !/^inat:/i.test(name) && foldName(name) !== "";

/** The key of the group a spelling belongs to: its folded form where a link can place it, else the spelling itself, alone. */
export const groupKeyOf = (name: string): string => (isLinkable(name) ? foldName(name) : `raw:${name}`);

/** The link that counts for one name of an upload (the newest row, when it is not a removal). */
export interface CollectorLink {
  key: string;
  /** The first spelling the file had when it was linked. */
  name: string;
  person_id: number;
  created: boolean;
  /** The number of the row that makes this the link that counts: a form that shows the link carries it, so a change made meanwhile is seen. */
  seq: number;
}

interface LinkRow {
  name_key: string;
  seq: number | bigint;
  name: string;
  person_id: number | bigint | null;
  created: boolean;
}

/** What staff linked names of this upload to, by the folded name: for each name the newest row, left out where it is a removal. */
export async function readLinks(conn: DuckDBConnection, uploadId: number): Promise<Map<string, CollectorLink>> {
  const reader = await conn.runAndReadAll(
    `SELECT l.name_key, l.seq, l.name, l.person_id, l.created
       FROM upload_collector l
      WHERE l.upload_id = $1
        AND l.seq = (SELECT max(m.seq) FROM upload_collector m WHERE m.upload_id = l.upload_id AND m.name_key = l.name_key)`,
    [uploadId] as never,
  );
  const out = new Map<string, CollectorLink>();
  for (const r of reader.getRowObjectsJS() as unknown as LinkRow[]) {
    if (r.person_id === null) continue;
    out.set(r.name_key, { key: r.name_key, name: r.name, person_id: Number(r.person_id), created: r.created, seq: Number(r.seq) });
  }
  return out;
}

/**
 * Records a link, a replacement or a removal (`personId` null) as a row of its own: nothing is changed or deleted. The
 * caller holds the turn that serialises decisions about people, so the number it takes is not taken twice; the primary
 * key refuses it if it were.
 */
export async function writeLink(
  db: Kysely<Database>,
  l: { uploadId: number; key: string; name: string; personId: number | null; created: boolean; by: number },
): Promise<void> {
  const last = await db.selectFrom("upload_collector").select((eb) => eb.fn.max("seq").as("seq")).where("upload_id", "=", l.uploadId).where("name_key", "=", l.key).executeTakeFirst();
  await db
    .insertInto("upload_collector")
    .values({
      upload_id: l.uploadId,
      name_key: l.key,
      seq: Number(last?.seq ?? 0) + 1,
      name: l.name,
      person_id: l.personId,
      created: l.personId !== null && l.created,
      decided_by: l.by,
      decided_at: new Date().toISOString(),
    })
    .execute();
}

/** Where a name was linked in an earlier upload: offered as a suggestion for this one, never acted on. */
export interface LinkSuggestion {
  person_id: number;
  display_name: string;
  upload_id: number;
  file_name: string;
}

/** For each of these names, the person it was last linked to in another upload (the newest link that is not a removal, a link since replaced not counting), when that person is still here. */
export async function readSuggestions(conn: DuckDBConnection, uploadId: number, keys: readonly string[]): Promise<Map<string, LinkSuggestion>> {
  const out = new Map<string, LinkSuggestion>();
  if (keys.length === 0) return out;
  const marks = keys.map((_, i) => `$${i + 2}`).join(", ");
  const reader = await conn.runAndReadAll(
    `SELECT l.name_key, l.person_id, p.display_name, l.upload_id, u.file_name
       FROM upload_collector l
       JOIN person p ON p.entity_id = l.person_id
       JOIN upload u ON u.entity_id = l.upload_id
      WHERE l.upload_id <> $1 AND l.name_key IN (${marks})
        AND l.seq = (SELECT max(m.seq) FROM upload_collector m WHERE m.upload_id = l.upload_id AND m.name_key = l.name_key)
      ORDER BY l.decided_at DESC, l.upload_id DESC`,
    [uploadId, ...keys] as never,
  );
  for (const r of reader.getRowObjectsJS() as Array<{ name_key: string; person_id: number | bigint; display_name: string; upload_id: number | bigint; file_name: string }>) {
    if (out.has(r.name_key)) continue;
    out.set(r.name_key, { person_id: Number(r.person_id), display_name: r.display_name, upload_id: Number(r.upload_id), file_name: r.file_name });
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
  /**
   * `addable` is true for a name nobody is called, which staff may add. `linkable` is true where a link by id can place
   * the name (everything addable, a name two people answer to, a spelling recorded for two people); false for a name
   * that is not a name, an id that is nobody's and an `inat:` entry, which are corrected in the file.
   */
  | { kind: "unknown"; problem: string; addable: boolean; linkable: boolean; key: string; /** The people the name might mean, where two or more answer to it: those called it exactly or folded, or those old Beeline recorded it for. */ people: number[] };

export interface NameResolver {
  resolve(name: string): Promise<NameResolution>;
  /** The link of this upload that a spelling folds to, whatever the spelling now resolves to; undefined for a name no link can place. */
  linkOf(name: string): CollectorLink | undefined;
  /** Every link of this upload that counts, by folded name. */
  links: ReadonlyMap<string, CollectorLink>;
  /**
   * The names of a list as the matcher is to read them: a name that is found through its upload's links or an old
   * spelling is replaced by its person's id, which the matcher reads before anything else.
   */
  substitute(items: readonly string[]): Promise<string[]>;
}

/** `people` is everyone Beeline knows. `uploadId` is the upload whose links are read; null for none. The resolver is made once for a file. */
export async function nameResolver(conn: DuckDBConnection, people: readonly MatchedCollector[], uploadId: number | null): Promise<NameResolver> {
  const links = uploadId === null ? new Map<string, CollectorLink>() : await readLinks(conn, uploadId);
  const personOf = (key: string): MatchedCollector | undefined => {
    const link = links.get(key);
    return link === undefined ? undefined : people.find((p) => p.person_id === link.person_id);
  };
  // Read when first wanted: most files have no name it is needed for.
  let legacy: Map<string, Set<number>> | null = null;
  const cache = new Map<string, NameResolution>();
  const resolve = async (name: string): Promise<NameResolution> => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;
    const done = async (): Promise<NameResolution> => {
      const key = groupKeyOf(name);
      const linkable = isLinkable(name);
      const found = await findName(conn, name, people, true, linkable ? personOf : undefined);
      if ("person" in found) {
        const link = found.viaLink === true ? links.get(key) : undefined;
        return link === undefined ? { kind: "known", person: found.person } : { kind: "linked", person: found.person, created: link.created, key };
      }
      // Anything but a name nobody answers to cannot be placed better by looking further.
      if (!found.nobody) {
        const exact = people.filter((p) => p.display_name === name);
        const alike = exact.length > 1 ? exact : people.filter((p) => foldName(p.display_name) === key);
        return { kind: "unknown", problem: found.problem, addable: false, linkable, key, people: linkable && alike.length > 1 ? alike.map((p) => p.person_id) : [] };
      }
      legacy ??= await readLegacySpellings(conn);
      const ids = [...(legacy.get(key) ?? [])].filter((id) => people.some((p) => p.person_id === id));
      if (ids.length === 1) return { kind: "old_spelling", person: people.find((p) => p.person_id === ids[0])! };
      if (ids.length > 1) return { kind: "unknown", problem: `${name} was recorded for more than one person in old Beeline`, addable: false, linkable, key, people: ids.filter((id) => people.some((p) => p.person_id === id)) };
      // A spelling no link can place is never offered for adding, whatever the matcher said of it.
      return { kind: "unknown", problem: found.problem, addable: linkable, linkable, key, people: [] };
    };
    const result = await done();
    cache.set(name, result);
    return result;
  };
  return {
    resolve,
    links,
    linkOf: (name) => (isLinkable(name) ? links.get(foldName(name)) : undefined),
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
      ["given_name", tidy(a.given)],
      ["family_name", tidy(a.family)],
    ] as const
  ).map(([field, value]) => ({ person_ref: ref, field, value, author, reason }));
}

/** Why one name's choice cannot be made. `reason` picks the sentence. */
export type CollectorRefusal =
  | { key: string; reason: "name_part" }
  | { key: string; reason: "other_empty" }
  | { key: string; reason: "other_nobody"; typed: string }
  | { key: string; reason: "other_many"; typed: string }
  | { key: string; reason: "not_a_name"; name: string }
  | { key: string; reason: "not_a_person"; id: string }
  | { key: string; reason: "twice"; name: string }
  | { key: string; reason: "taken"; name: string };

/**
 * Every choice checked before anything is written. A new person needs both parts of their name, and a display name
 * that is a name: not one that starts `inat:` (which the matcher would read as an account) and not one with no
 * letter or digit. It must be distinct from the other new ones, in the exact words and folded; and not taken: by a
 * person here, exactly or folded, by a spelling old Beeline recorded, exactly (the person overlay's resolver) or
 * folded, or by a reference the overlay already has rows for (`name:<display name>`), which the new rows would
 * overwrite, as when somebody was renamed in the app and so no longer has the name. `overlayRows` is the curated
 * overlay and the app's merged. An existing person must be a person. Returns the refusals, none when the choices are good.
 */
export async function checkChoices(
  conn: DuckDBConnection,
  people: readonly MatchedCollector[],
  choices: readonly CollectorChoice[],
  overlayRows: readonly PersonOverlayRow[] = [],
): Promise<CollectorRefusal[]> {
  const refusals: CollectorRefusal[] = [];
  const legacy = choices.some((c) => c.add !== undefined) ? await readLegacySpellings(conn) : new Map<string, Set<number>>();
  const seen = new Map<string, string>();
  const overlay = await resolver(conn, overlayRows);
  const hasRows = new Set(overlayRows.map((r) => r.person_ref));
  for (const c of choices) {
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
    if (/^inat:/i.test(name) || folded === "") {
      refusals.push({ key: c.key, reason: "not_a_name", name });
      continue;
    }
    if (seen.has(name) || seen.has(folded)) {
      refusals.push({ key: c.key, reason: "twice", name });
      continue;
    }
    seen.set(name, c.key);
    seen.set(folded, c.key);
    const found = overlay.resolve(`name:${name}`);
    const missing = "missing" in found && found.missing === true;
    const taken = people.some((p) => p.display_name === name || foldName(p.display_name) === folded) || !missing || hasRows.has(`name:${name}`) || (legacy.get(folded)?.size ?? 0) > 0;
    if (taken) refusals.push({ key: c.key, reason: "taken", name });
  }
  return refusals;
}

/** Every name this upload linked that counts now, with the person's name now, for the page of an upload that was applied (the file is not read again). */
export async function readLinkedCollectors(conn: DuckDBConnection, uploadId: number): Promise<LinkedCollector[]> {
  const links = await readLinks(conn, uploadId);
  if (links.size === 0) return [];
  const reader = await conn.runAndReadAll(`SELECT entity_id, display_name FROM person WHERE entity_id IN (${[...links.values()].map((l) => l.person_id).join(", ")})`);
  const names = new Map((reader.getRowObjectsJS() as Array<{ entity_id: number | bigint; display_name: string }>).map((r) => [Number(r.entity_id), r.display_name]));
  return [...links.values()]
    .filter((l) => names.has(l.person_id))
    .map((l) => ({ key: l.key, seq: l.seq, name: l.name, spellings: [], rows: 0, person_id: l.person_id, display_name: names.get(l.person_id)!, created: l.created, note: "", candidates: [] }))
    .sort((a, b) => (a.display_name < b.display_name ? -1 : a.display_name > b.display_name ? 1 : 0));
}

/** A name staff chose something for, with the spellings the file has for it: what `changedNames` judges. */
export interface ChosenName {
  key: string;
  spellings: readonly string[];
  /** The choice is to add a new person, which only a name nobody is called can have. */
  add: boolean;
}

/**
 * The keys of chosen names that are no longer as the page showed them, judged against the store now: a link was
 * written for the name, or a spelling now reaches a person (somebody added, renamed, or given an old spelling), or an
 * addition is asked for a name that is no longer one nobody answers to. A name that still has no person, and could be
 * two, is as it was. Reads the links of the upload once and each spelling by the rule the preview plans with, which is
 * cheap: the whole file is not planned here.
 */
export async function changedNames(conn: DuckDBConnection, people: readonly MatchedCollector[], uploadId: number, chosen: readonly ChosenName[]): Promise<string[]> {
  if (chosen.length === 0) return [];
  const resolver = await nameResolver(conn, people, uploadId);
  const changed: string[] = [];
  for (const c of chosen) {
    let moved = resolver.links.has(c.key);
    for (const spelling of c.spellings) {
      const r = await resolver.resolve(spelling);
      if (r.kind !== "unknown" || (c.add && !r.addable)) moved = true;
    }
    if (moved) changed.push(c.key);
  }
  return changed;
}
