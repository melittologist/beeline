/**
 * Reads a determiner's name as a file writes it, and says which person it names (beeline-ps3d). This is the reader for the
 * determiner, as src/scientific-name.ts is for a scientific name and src/determination-fields.ts for a date, a sex and a caste. It
 * looks at text and rows handed to it, never at the database or a file. So far the staff specimens upload
 * (src/app/upload-determinations.ts) and the expert sheet loader (src/load-determination-sheet.ts) use it; the other channels still match
 * the alias file in SQL.
 *
 * `readDeterminer` compares by `determinerKey` on both sides. Whether the alias lines for the text name one person or two, and
 * which people could be meant, is described on the function. `shortNameFits` is its last step:
 *
 * Whether a determiner's name, as a file writes it, can be a shortened form of a person's name: "O. Carril" for Olivia Messinger Carril,
 * "D. Graves" for Donald Graves, "L.R.Best" for Lincoln Best (beeline-pndx; Peter, 2026-12-21: a rule for any name, not an alias line
 * for each person). The written name is a given part and a surname. The surname is its last word, and fits when it is the person's
 * family name or the family name's last word, so a surname written without its first part ("Carril" for "Messinger Carril") or
 * particle ("Otterloo" for "Van Otterloo") still fits. The given part is its first word, an initial or a whole given name, and fits
 * when the person's given name begins with that initial or its first word is that name. Words between the two, such as a middle
 * initial, are not checked: Beeline rarely holds a middle name, and a person it does not know would be matched by them no better.
 *
 * It says only whether the name could be this person's: a caller uses it when nothing names the person exactly, and treats two people
 * who fit as ambiguous. Capitals, accents and full stops are ignored. A person with no parted name is read from the display name:
 * its first word as the given name and its last as the family name.
 */
export interface NamedPerson {
  display_name: string;
  given_name?: string | null;
  family_name?: string | null;
}

/** Lower case, with accents and every character but letters, apostrophes and hyphens taken out, split into words. */
const words = (text: string): string[] =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}'-]+/u)
    .filter((w) => w !== "");

export function shortNameFits(written: string, person: NamedPerson): boolean {
  const w = words(written);
  if (w.length < 2) return false;
  const surname = w[w.length - 1]!;
  const given = w[0]!;
  const display = words(person.display_name);
  const family = words(person.family_name ?? "");
  const givens = words(person.given_name ?? "");
  const familyWords = family.length > 0 ? family : display.slice(-1);
  const givenWords = givens.length > 0 ? givens : display.length > 1 ? display.slice(0, 1) : [];
  if (familyWords.length === 0 || givenWords.length === 0) return false;
  if (surname !== familyWords[familyWords.length - 1]) return false;
  return given.length === 1 ? givenWords[0]!.startsWith(given) : givenWords[0] === given;
}

/** A determiner's name as compared: lower case, full stops removed, runs of whitespace made one space, trimmed. */
export const determinerKey = (text: string): string => text.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();

/** One line of the alias list: a written name, and the display name of the person it was written for. */
export interface DeterminerAlias {
  alias: string;
  person: string;
}

/** A person Beeline holds. `name` is the display name; `given` and `family` are the parted name, where there is one. */
export interface KnownPerson {
  id: number;
  name: string;
  given?: string | null;
  family?: string | null;
}

export type DeterminerReading =
  | { kind: "none" }
  | { kind: "person"; person: { id: number; name: string } }
  | { kind: "ambiguous"; people: Array<{ id: number; name: string }> }
  | { kind: "unknown"; aliasPeople: string[] };

/**
 * Says who a determiner's written name names. Blank text names nobody ("none").
 *
 * The alias lines whose alias has the text's key give display names. If they give two or more different people, the reading is
 * ambiguous whichever of them exist; `people` then lists those who do. Otherwise the people who could be meant are those whose
 * display name has the key of a name an alias line gives and, when `matchDisplayNames` is true, those whose own display name has
 * the text's key. Only when that finds nobody, and `shortNames` is true, are the people `shortNameFits` says the text can shorten
 * the ones meant. One person is that person, two or more are ambiguous, and nobody is unknown, with `aliasPeople` the display
 * names the alias lines gave (none of whom Beeline holds).
 */
export function readDeterminer(
  text: string,
  aliases: readonly DeterminerAlias[],
  people: readonly KnownPerson[],
  options: { matchDisplayNames: boolean; shortNames: boolean },
): DeterminerReading {
  const key = determinerKey(text);
  if (key === "") return { kind: "none" };
  const aliasPeople = [...new Set(aliases.filter((a) => determinerKey(a.alias) === key).map((a) => a.person))];
  const keys = new Set(aliasPeople.map(determinerKey));
  const wanted = new Set(keys);
  if (options.matchDisplayNames) wanted.add(key);
  const found = new Map<number, { id: number; name: string }>();
  for (const p of people) if (wanted.has(determinerKey(p.name))) found.set(p.id, { id: p.id, name: p.name });
  if (keys.size > 1) return { kind: "ambiguous", people: [...found.values()] };
  if (found.size === 0 && options.shortNames) {
    for (const p of people) {
      if (shortNameFits(text, { display_name: p.name, given_name: p.given, family_name: p.family })) found.set(p.id, { id: p.id, name: p.name });
    }
  }
  if (found.size === 1) return { kind: "person", person: [...found.values()][0]! };
  if (found.size > 1) return { kind: "ambiguous", people: [...found.values()] };
  return { kind: "unknown", aliasPeople };
}
