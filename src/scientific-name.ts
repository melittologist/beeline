/**
 * Reads a scientific name that a person wrote in a file into its parts (beeline-vgu9).
 *
 * This is the reader for names in files people upload. It looks at text only: it never touches the database, so it cannot say
 * whether the tree has the name. The caller resolves the parts to a node (and applies ingest/taxon-aliases.csv). The legacy
 * corpus is read by ingest/parse-names.sql instead; test/scientific-name.test.ts checks that the two agree where both read a name.
 *
 * It never drops text silently. What it cannot express as one name (a trailing "?", either-or epithets, a species group, a numbered
 * undescribed species, a hybrid, a word that is not a bee name) comes back as a hold, with words a person can act on.
 * Authorship after a name is not part of the name: it is left out of the parts and stays in `verbatim`.
 */

export type NameRank = "family" | "genus" | "subgenus" | "species" | "subspecies";
export type NameQualifier = "cf." | "aff." | "nr.";

export interface NameParts {
  /** The family, only when the whole name is one (rank 'family'); otherwise null. */
  family: string | null;
  genus: string | null;
  subgenus: string | null;
  epithet: string | null;
  infraspecificEpithet: string | null;
  rank: NameRank;
  qualifier: NameQualifier | null;
  /** The text, trimmed and otherwise as written, authorship included. */
  verbatim: string;
}

export type NameHoldCode =
  | "uncertain"
  | "either_or"
  | "species_group"
  | "morphospecies"
  | "hybrid"
  | "not_a_bee"
  | "qualifier_alone"
  | "qualifier_misplaced"
  | "unsupported_marker"
  | "unreadable";

export type NameReading =
  | { kind: "none" }
  | { kind: "name"; parts: NameParts }
  | { kind: "hold"; code: NameHoldCode; words: string; verbatim: string };

const WORDS: Record<NameHoldCode, string> = {
  uncertain: "the name has a question mark, so it doesn't say which animal. Write the name you are sure of, such as the genus, and put the doubt in a note.",
  either_or: "the name gives two epithets, so it doesn't say which animal. Write the genus alone, or the one name you are sure of.",
  species_group: "a species group isn't a name Beeline can record. Write the genus, or one species of the group.",
  morphospecies: "an undescribed species with a number or letter isn't a name Beeline can record yet. Write the genus alone, such as Andrena sp.",
  hybrid: "a hybrid isn't a name Beeline can record. Write the genus alone.",
  not_a_bee: "that isn't the scientific name of a bee. Leave the name blank, or write a bee's name.",
  qualifier_alone: "cf., aff. or nr. needs a species after it, such as Bombus cf. vosnesenskii. Write the species, or remove the qualifier.",
  qualifier_misplaced: "cf., aff. or nr. goes just before the species epithet, such as Bombus cf. vosnesenskii.",
  unsupported_marker: "Beeline records a subspecies, not a variety or a form. Write the species, or the subspecies with ssp.",
  unreadable: "Beeline can't read this as a scientific name. Write a name as the names tab does, such as Bombus vosnesenskii.",
};

const hold = (code: NameHoldCode, verbatim: string): NameReading => ({ kind: "hold", code, words: WORDS[code], verbatim });

/** Words that are plainly not a bee's name: capitalised, so the single-word rule would take them for a genus. */
const NOT_A_BEE_WORDS = new Set([
  "wasp", "fly", "bug", "beetle", "ant", "moth", "spider", "butterfly", "hoverfly", "unknown", "unidentified", "other", "none", "bee", "insect",
]);
const NOT_A_BEE_PHRASE = /^(not\s+a\s+bee|not\s+bee|no\s+bee)$/i;

const QUALIFIERS: ReadonlyArray<[RegExp, NameQualifier]> = [
  [/^(c\.?f\.?|cfr\.?)$/i, "cf."],
  [/^aff\.?$/i, "aff."],
  [/^(nr\.?|near)$/i, "nr."],
];
const qualifierOf = (token: string): NameQualifier | null => QUALIFIERS.find(([re]) => re.test(token))?.[1] ?? null;

const SP = /^(sp|spp)\.?$/i;
const SP_NUMBERED = /^(sp|spp)\.?\s*[0-9]+[a-z]?$/i;
const INFRA_MARKER = /^(ssp\.?|subsp\.?|subspecies)$/i;
const OTHER_MARKER = /^(var\.?|variety|f\.?|forma|form|morph|aberr\.?)$/i;
const WORD = /^\p{L}+(?:-\p{L}+)*$/u;

const capitalise = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
const isLowerWord = (w: string) => w === w.toLowerCase() && w !== w.toUpperCase();
const startsCapital = (w: string) => /^\p{Lu}/u.test(w);

/** Where a full stop belongs to the word before it: sp., spp., cf. and the others. */
const STOPS_KEPT = /(^|\s)(sp|spp|cf|c\.f|cfr|aff|nr|ssp|subsp)\.$/i;

export function readScientificName(text: string): NameReading {
  const verbatim = text.trim();
  if (verbatim === "") return { kind: "none" };

  // Non-breaking spaces, tabs and runs of spaces are one space.
  let s = verbatim.replace(/[\s\u00a0]+/g, " ");

  if (s.includes("?")) return hold("uncertain", verbatim);
  if (NOT_A_BEE_PHRASE.test(s)) return hold("not_a_bee", verbatim);
  if (/×/.test(s) || /\s[xX]\s/.test(s)) return hold("hybrid", verbatim);
  if (/\//.test(s) || /\s(or|and)\s/i.test(s)) return hold("either_or", verbatim);
  if (/\bgroup\b/i.test(s) || /(^|\s)gr\.?(\s|$)/i.test(s) || /\bcomplex\b/i.test(s)) return hold("species_group", verbatim);

  if (s.endsWith(".") && !STOPS_KEPT.test(s)) s = s.slice(0, -1).trimEnd();

  // "Genus(Subgenus)" with no space, then "Genus (Subgenus)": the bracket straight after the genus is a subgenus.
  s = s.replace(/^(\S+?)\(/, "$1 (");
  const tokens = s.split(" ");
  const first = tokens.shift()!;

  if (!WORD.test(first)) return hold("unreadable", verbatim);
  const bare = tokens.length === 0;
  if (bare && (isLowerWord(first) || NOT_A_BEE_WORDS.has(first.toLowerCase()))) return hold("not_a_bee", verbatim);

  const genus = capitalise(first);
  const out = (rank: NameRank, extra: Partial<NameParts>): NameReading => ({
    kind: "name",
    parts: { family: null, genus, subgenus: null, epithet: null, infraspecificEpithet: null, rank, qualifier: null, verbatim, ...extra },
  });

  if (bare) {
    if (/idae$/i.test(first)) return { kind: "name", parts: { family: genus, genus: null, subgenus: null, epithet: null, infraspecificEpithet: null, rank: "family", qualifier: null, verbatim } };
    return out("genus", {});
  }

  let subgenus: string | null = null;
  const bracket = /^\((\p{L}+(?:-\p{L}+)*)\)$/u.exec(tokens[0]!);
  if (bracket !== null) {
    subgenus = capitalise(bracket[1]!);
    tokens.shift();
  }

  // Nothing after the subgenus: the subgenus itself.
  if (tokens.length === 0) return out("subgenus", { subgenus });

  let qualifier: NameQualifier | null = null;
  const q = qualifierOf(tokens[0]!);
  if (q !== null) {
    qualifier = q;
    tokens.shift();
    if (tokens.length === 0 || SP.test(tokens[0]!)) return hold("qualifier_alone", verbatim);
  }

  const head = tokens[0]!;
  if (SP_NUMBERED.test(head)) return hold("morphospecies", verbatim);
  if (SP.test(head)) {
    const more = tokens.slice(1);
    if (more.length > 0) {
      // "sp. 3", "sp. A": an undescribed entity. Anything else after sp. is text this reader doesn't understand.
      return /^([0-9]+[a-z]?|[A-Za-z])$/.test(more[0]!) && more.length === 1 ? hold("morphospecies", verbatim) : hold("unreadable", verbatim);
    }
    return subgenus === null ? out("genus", {}) : out("subgenus", { subgenus });
  }

  if (!WORD.test(head)) return hold("unreadable", verbatim);
  if (OTHER_MARKER.test(head)) return hold("unsupported_marker", verbatim);
  const epithet = head.toLowerCase();
  let rest = tokens.slice(1);

  let infra: string | null = null;
  if (rest.length > 0) {
    if (qualifierOf(rest[0]!) !== null) return hold("qualifier_misplaced", verbatim);
    if (OTHER_MARKER.test(rest[0]!)) return hold("unsupported_marker", verbatim);
    if (INFRA_MARKER.test(rest[0]!)) {
      const name = rest[1];
      if (name === undefined || !WORD.test(name)) return hold("unreadable", verbatim);
      infra = name.toLowerCase();
      rest = rest.slice(2);
    } else if (WORD.test(rest[0]!) && isLowerWord(rest[0]!)) {
      infra = rest[0]!.toLowerCase();
      rest = rest.slice(1);
    }
  }

  // Whatever is left must look like authorship: it starts with a capital or a bracket. Otherwise it is text we don't understand.
  if (rest.length > 0 && !(startsCapital(rest[0]!) || rest[0]!.startsWith("("))) return hold("unreadable", verbatim);

  // A qualifier goes on a species only (determination.qualifier).
  if (qualifier !== null && infra !== null) return hold("qualifier_misplaced", verbatim);

  return out(infra === null ? "species" : "subspecies", { subgenus, epithet, infraspecificEpithet: infra, qualifier });
}
