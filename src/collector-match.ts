import type { DuckDBConnection } from "@duckdb/node-api";

/**
 * Naming the collectors of a sample, as the trap form, the samples upload and
 * staff's collector correction name them (beeline-kgyd.4.5): one rule, so a
 * name that reaches a person in one place reaches the same person in the
 * others. Each entry is tried in this order:
 *
 *  1. A person's id, all digits, as their page is at `/people/<id>`; or
 *     `inat:` and their iNaturalist login (any case) or user id.
 *  2. A person's display name exactly as Beeline writes it.
 *  3. The name folded to its letters and digits, without case or accents,
 *     against every display name folded the same way, so typography does not
 *     stop a match ("Mary-Jo Mosby" names Mary Jo Mosby).
 *
 * A name two people answer to, exactly or folded, is refused rather than
 * guessed between, and so is a name with no letter or digit in it. Nobody is
 * ever created here: a collector Beeline does not know is added first, on
 * /unclaimed or /people, or, for a name in a samples file, from that file's
 * preview. Those pages are staff's, so a collector at the trap form is told
 * to ask staff instead (`staff: false`).
 *
 * This is deliberately narrower than the person overlay's resolver
 * (src/apply-person-overlay.ts), which also knows every spelling legacy
 * promotion recorded for a person. The trap form and staff's collector
 * correction use only these three rules. The samples file reads two more where
 * these find nobody, in src/app/samples-upload-collectors.ts: the person
 * staff linked the name to from that upload's preview (read after an id and an
 * `inat:` entry, and before any display-name match, so a
 * person added or renamed later cannot take the name from the person staff
 * chose), then the spellings legacy promotion recorded, folded as below. It is also wider than promotion's own key
 * (`legacy_name_key`, ingest/promote-legacy.sql), which keeps only a to z and
 * so drops an accented letter rather than reading it as its base letter. It
 * reads display names alone because they are what staff and collectors see
 * on screen. On production's store of 18 November 2026 no display name holds
 * a letter outside a to z and no two people's names fold together, so the
 * three rules give the same answers there today.
 */

export interface MatchedCollector {
  person_id: number;
  display_name: string;
}

export type CollectorMatch = { collectors: MatchedCollector[] } | { problem: string };

/** A name folded to its letters and digits, lower case, accents taken off their letters. */
export const foldName = (s: string): string => s.normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

async function rows<T>(conn: DuckDBConnection, sql: string, params: unknown[] = []): Promise<T[]> {
  const reader = await conn.runAndReadAll(sql, params as never);
  return reader.getRowObjectsJS() as T[];
}

/**
 * Who one entry names, or why it names nobody. `people` is every person, as
 * display names; read once for a whole list.
 */
export async function matchName(conn: DuckDBConnection, entry: string, people: readonly MatchedCollector[], staff: boolean): Promise<MatchedCollector | string> {
  const found = await findName(conn, entry, people, staff);
  return "person" in found ? found.person : found.problem;
}

/**
 * {@link matchName} with the reason structured: `nobody` is true where no one is called this and it is a name, so
 * that a caller which can do more than refuse (the samples file's preview) can tell it from a name two people answer
 * to, an id that is nobody's, or something that is not a name.
 */
export async function findName(
  conn: DuckDBConnection,
  entry: string,
  people: readonly MatchedCollector[],
  staff: boolean,
  /**
   * The person a folded name was linked to, for a caller that has links (the samples file's preview). Read after an
   * id and an `inat:` entry, before any display-name match, so the link and the rows name the same person even where someone is
   * later added or renamed to exactly the linked name; a link also settles a name that
   * two people answer to. Absent: the three rules above, as every other caller reads them.
   */
  linked?: (key: string) => MatchedCollector | undefined,
): Promise<{ person: MatchedCollector; viaLink?: true } | { problem: string; nobody: boolean }> {
  const refused = (problem: string, nobody = false) => ({ problem, nobody });
  // Staff can tell people apart by id and add them on /unclaimed or /people; a collector cannot reach either.
  const tellApart = staff ? "name one by their id or iNaturalist login" : "ask staff to tell them apart";
  if (/^\d+$/.test(entry)) {
    const found = people.find((p) => p.person_id === Number(entry));
    return found === undefined ? refused(`Beeline has nobody whose id is ${entry}`) : { person: found };
  }
  const account = /^inat:\s*(.+)$/i.exec(entry);
  if (account !== null) {
    const handle = account[1]!.trim();
    const byId = /^\d+$/.test(handle);
    // TRY_CAST: a number too long for a user id names nobody, as an unknown one does (CodeRabbit).
    const found = await rows<{ person_id: number }>(
      conn,
      byId
        ? `SELECT DISTINCT person_id FROM inat_account WHERE inat_user_id = TRY_CAST($1 AS BIGINT)`
        : `SELECT DISTINCT person_id FROM inat_account WHERE lower(login) = lower($1)`,
      [handle],
    );
    // Logins are cached, so two accounts can briefly answer to one login in different case: refused, never guessed.
    if (found.length > 1) return refused(`${found.length} people answer to the iNaturalist login ${handle}; name one by their id`);
    const person = found[0] === undefined ? undefined : people.find((p) => p.person_id === Number(found[0]!.person_id));
    return person === undefined ? refused(`Beeline knows nobody by the iNaturalist ${byId ? "user id" : "login"} ${handle}`) : { person };
  }
  const key = foldName(entry);
  const viaLink = key === "" ? undefined : linked?.(key);
  if (viaLink !== undefined) return { person: viaLink, viaLink: true };
  const exact = people.filter((p) => p.display_name === entry);
  if (exact.length === 1) return { person: exact[0]! };
  if (exact.length > 1) return refused(`${exact.length} people are called ${entry}; ${tellApart}`);
  if (key === "") return refused(`${JSON.stringify(entry)} is not a name`);
  const folded = people.filter((p) => foldName(p.display_name) === key);
  if (folded.length === 1) return { person: folded[0]! };
  if (folded.length > 1) {
    return refused(`${entry} could be any of ${folded.map((p) => p.display_name).join(", ")}; ${tellApart}`);
  }
  return refused(`Beeline has nobody called ${entry}; ${staff ? "add them on /unclaimed or /people first" : "ask staff to add them"}`, true);
}

/** Every person, as display names: what a name is matched against. A caller matching many lists reads it once and passes it to each. */
export async function readPeople(conn: DuckDBConnection): Promise<MatchedCollector[]> {
  return (await rows<{ person_id: number; display_name: string }>(conn, `SELECT entity_id AS person_id, display_name FROM person`)).map(
    (p) => ({ person_id: Number(p.person_id), display_name: p.display_name }),
  );
}

/**
 * The people a list of entries names, in its order, the first being the
 * primary collector. Blank entries are left out. Refused: a list naming
 * nobody, an entry that names nobody or several people, and one person named
 * twice. The problem is a sentence for whoever wrote the list. `people` is
 * {@link readPeople}, which a caller with many lists reads once for all of them.
 */
export async function matchCollectors(
  conn: DuckDBConnection,
  entries: readonly string[],
  { staff, people: known }: { staff: boolean; people?: readonly MatchedCollector[] },
): Promise<CollectorMatch> {
  const given = entries.map((e) => e.trim()).filter((e) => e !== "");
  if (given.length === 0) return { problem: "At least one collector is needed." };
  const people = known ?? (await readPeople(conn));
  const collectors: MatchedCollector[] = [];
  for (const entry of given) {
    const found = await matchName(conn, entry, people, staff);
    if (typeof found === "string") return { problem: `${found}.` };
    if (collectors.some((c) => c.person_id === found.person_id)) return { problem: `${found.display_name} is named twice.` };
    collectors.push(found);
  }
  return { collectors };
}
