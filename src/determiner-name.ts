/**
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
  if (surname.length < 2 || surname !== familyWords[familyWords.length - 1]) return false;
  return given.length === 1 ? givenWords[0]!.startsWith(given) : givenWords[0] === given;
}
