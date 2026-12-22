/**
 * Reads a scientific name that a person wrote in a file into its parts (beeline-vgu9).
 *
 * This is the reader for names in files people upload. It looks at text only: it never touches the database, so it cannot say
 * whether the tree has the name. The caller resolves the parts to a node (and applies ingest/taxon-aliases.csv). The legacy
 * corpus is read by ingest/parse-names.sql instead; test/scientific-name-legacy.test.ts checks that the two agree where both read a name.
 *
 * It never drops text silently. What it cannot express as one name (a trailing "?", either-or epithets, a species group, a numbered
 * undescribed species, a hybrid, a word that is not a bee name) comes back as a hold with a code; the words a person reads for each code
 * live in src/app/messages/en.ts, the one place.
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
  | "sex_or_caste"
  | "unreadable";

export type NameReading =
  | { kind: "none" }
  | { kind: "name"; parts: NameParts }
  | { kind: "hold"; code: NameHoldCode; verbatim: string };

const hold = (code: NameHoldCode, verbatim: string): NameReading => ({ kind: "hold", code, verbatim });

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

const SP = /^(sp|spp|species)\.?$/i;
const SP_NUMBERED = /^(sp|spp)\.?\s*[0-9]+[a-z]?$/i;
const INFRA_MARKER = /^(ssp\.?|subsp\.?|subspecies)$/i;
/** A variety or a form: only these markers as written in lower case, and followed by a lower-case epithet (a capital "F." is an author's initial). */
const OTHER_MARKER = /^(var\.?|variety|f\.?|forma|form|morph|aberr\.?)$/;
const SEX_OR_CASTE = /^(females?|males?|workers?|queens?|gynes?|drones?)$/i;
/** Lower-case words that belong to an author's name: "de Geer", "van der Zanden", "d'Orbigny". */
const PARTICLE = /^(de|van|von|le|la|du|der|den|di|et|and|in|ex|d['’]\p{Lu}\p{L}*)$/u;
/** One word of authorship: a capitalised name or initials, a particle, "&", a year, with brackets and commas around it. */
const AUTHOR_WORD = /^(\p{Lu}[\p{L}.'’-]*|&|\[?[0-9]{4}[a-z]?\]?)$/u;
const WORD = /^\p{L}+(?:-\p{L}+)*$/u;

const capitalise = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
const isLowerWord = (w: string) => w === w.toLowerCase() && w !== w.toUpperCase();
const startsCapital = (w: string) => /^\p{Lu}/u.test(w);

/** Where a full stop belongs to the word before it: sp., spp., cf. and the others. */
const STOPS_KEPT = /(^|\s)(sp|spp|cf|c\.f|cfr|aff|nr|ssp|subsp)\.$/i;

/** Whether tokens, from the first, are authorship: "Say", "Say, 1837", "(Say, 1837)", "de Geer", "Smith & Jones", and nothing else. */
function isAuthorship(tokens: readonly string[]): boolean {
  const word = (t: string) => t.replace(/^\(+/, "").replace(/[),;]+$/, "");
  if (tokens.length === 0) return false;
  const first = word(tokens[0]!);
  // It starts with a capital, a bracket, or a particle that a name follows ("de Geer").
  if (!(startsCapital(first) || /^d['’]\p{Lu}/u.test(first) || (tokens.length > 1 && PARTICLE.test(first) && !/^(et|and|in|ex)$/.test(first)))) return false;
  return tokens.every((t) => {
    const w = word(t);
    return AUTHOR_WORD.test(w) || PARTICLE.test(w);
  });
}

/**
 * A word that means something to this reader, in any case, and so can be neither a subspecies nor part of an author's
 * name: a qualifier, a hybrid sign, an "or", or a sex or caste word. The hold it calls for, or null for any other word.
 */
function reservedWord(w: string): NameHoldCode | null {
  if (qualifierOf(w) !== null) return "qualifier_misplaced";
  if (/^(x|×)$/i.test(w)) return "hybrid";
  if (/^or$/i.test(w)) return "either_or";
  if (SEX_OR_CASTE.test(w)) return "sex_or_caste";
  return null;
}

/** Lower-case particles and then a capitalised word: "de Geer", "van der Zanden". */
function particleThenName(tokens: readonly string[]): boolean {
  let i = 0;
  while (i < tokens.length && PARTICLE.test(tokens[i]!)) i++;
  return i > 0 && i < tokens.length && startsCapital(tokens[i]!);
}

export function readScientificName(text: string): NameReading {
  const verbatim = text.trim();
  if (verbatim === "") return { kind: "none" };

  // Non-breaking spaces, tabs and runs of spaces are one space.
  let s = verbatim.replace(/[\s\u00a0]+/g, " ");
  // Text in capitals throughout says nothing by its case, and this reader tells an epithet from an author by case,
  // so it is read in lower case: "DIADASIA AUSTRALIS OR RINCONIS" is then held as either-or rather than read as
  // australis with an author "OR RINCONIS". A third word in such text could be a subspecies or an author, so it is held
  // unless a marker (ssp.) says which.
  const allCaps = !/\p{Ll}/u.test(s);
  if (allCaps) s = s.toLowerCase();

  if (s.includes("?")) return hold("uncertain", verbatim);
  if (s.endsWith(".") && !STOPS_KEPT.test(s)) s = s.slice(0, -1).trimEnd();
  if (NOT_A_BEE_PHRASE.test(s)) return hold("not_a_bee", verbatim);
  if (/×/.test(s)) return hold("hybrid", verbatim);
  if (/\bgroup\b/i.test(s) || /(^|\s)gr\.?(\s|$)/i.test(s) || /\bcomplex\b/i.test(s)) return hold("species_group", verbatim);

  // "Genus(Subgenus)" with no space, then "Genus (Subgenus)": the bracket straight after the genus is a subgenus.
  s = s.replace(/^(\S+?)\(/, "$1 (");
  const tokens = s.split(" ");
  const first = tokens.shift()!;

  if (!/^\p{L}+(?:-\p{L}+)*$/u.test(first)) return hold("unreadable", verbatim);
  const bare = tokens.length === 0;
  if (bare && NOT_A_BEE_WORDS.has(first.toLowerCase())) return hold("not_a_bee", verbatim);

  const genus = capitalise(first);
  const out = (rank: NameRank, extra: Partial<NameParts>): NameReading => ({
    kind: "name",
    parts: { family: null, genus, subgenus: null, epithet: null, infraspecificEpithet: null, rank, qualifier: null, verbatim, ...extra },
  });

  if (bare) {
    if (/idae$/i.test(first)) return { kind: "name", parts: { family: genus, genus: null, subgenus: null, epithet: null, infraspecificEpithet: null, rank: "family", qualifier: null, verbatim } };
    return out("genus", {});
  }

  // A genus or family and then its author ("Andrena Fabricius, 1775", "Apidae (Latreille, 1802)"): the genus or family, with the
  // authorship left in verbatim as for a species. A year is required: a capitalised word alone could as well be a misspelt subgenus.
  // Its first word is a capitalised name and a comma ("Fabricius," or "(Fabricius,"), so "Osmia Lignaria Say, 1837" is still a species
  // with a capitalised epithet, and "(Pyrobombus)" or "cf." still start a subgenus or a qualifier.
  if (tokens.length > 0 && /^\(?\p{Lu}[\p{L}.'’-]*,$/u.test(tokens[0]!) && tokens.some((t) => /[0-9]{4}/.test(t))) {
    for (const t of tokens) {
      const reserved = reservedWord(t.replace(/^\(+/, "").replace(/[),;]+$/, ""));
      if (reserved !== null) return hold(reserved, verbatim);
    }
    if (!isAuthorship(tokens)) return hold("unreadable", verbatim);
    tokens.length = 0;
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
      // "sp. 3", "sp. A", "sp. nov.": an undescribed entity. Anything else after sp. is text this reader doesn't understand.
      const one = more.length === 1 ? more[0]! : "";
      return /^([0-9]+[a-z]?|[A-Za-z]|nov)$/.test(one) ? hold("morphospecies", verbatim) : hold("unreadable", verbatim);
    }
    return subgenus === null ? out("genus", {}) : out("subgenus", { subgenus });
  }

  // Either-or and hybrid are tested within the name, before authorship starts, so "Smith and Jones" is not either-or.
  const second = tokens[1];
  if (/^[xX]$/.test(head) || (second !== undefined && /^[xX]$/.test(second) && !startsCapital(second))) return hold("hybrid", verbatim);
  if (head.includes("/") || (second !== undefined && (second === "/" || /^(or|and)$/i.test(second) || second.startsWith("/")))) return hold("either_or", verbatim);

  if (!WORD.test(head)) return hold("unreadable", verbatim);
  // A sex or caste word (or other reserved word) in the epithet's place: held for what it is, not looked up as a name.
  const reservedHead = reservedWord(head);
  if (reservedHead !== null) return hold(reservedHead, verbatim);
  const epithet = head.toLowerCase();
  let rest = tokens.slice(1);

  let infra: string | null = null;
  if (rest.length > 0) {
    const next = rest[0]!;
    if (qualifierOf(next) !== null) return hold("qualifier_misplaced", verbatim);
    if (OTHER_MARKER.test(next) && rest[1] !== undefined && isLowerWord(rest[1])) return hold("unsupported_marker", verbatim);
    if (INFRA_MARKER.test(next)) {
      const name = rest[1];
      if (name === undefined || !WORD.test(name)) return hold("unreadable", verbatim);
      const reserved = reservedWord(name);
      if (reserved !== null) return hold(reserved, verbatim);
      infra = name.toLowerCase();
      rest = rest.slice(2);
    } else if (SEX_OR_CASTE.test(next)) {
      return hold("sex_or_caste", verbatim);
    } else if (WORD.test(next) && isLowerWord(next) && !particleThenName(rest)) {
      if (allCaps) return hold("unreadable", verbatim);
      infra = next.toLowerCase();
      rest = rest.slice(1);
    }
  }

  // A qualifier, a hybrid sign, an "or", or a sex or caste word is never part of an author's name, in any case and wherever it
  // stands after the name: "Halictus ligatus X Poeyi", "Xylocopa californica arizonensis OR Californica",
  // "Osmia lignaria Say, 1837 Queen". Without this, a capitalised one would pass as authorship and be dropped.
  for (const t of rest) {
    const reserved = reservedWord(t.replace(/^\(+/, "").replace(/[),;]+$/, ""));
    if (reserved !== null) return hold(reserved, verbatim);
  }

  // Whatever is left must be authorship, all of it. Otherwise it is text we don't understand, and it is held, not dropped.
  if (rest.length > 0 && !isAuthorship(rest)) return hold("unreadable", verbatim);

  // A qualifier goes on a species only (determination.qualifier).
  if (qualifier !== null && infra !== null) return hold("qualifier_misplaced", verbatim);

  return out(infra === null ? "species" : "subspecies", { subgenus, epithet, infraspecificEpithet: infra, qualifier });
}
