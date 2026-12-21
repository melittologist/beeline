import { readScientificName, type NameHoldCode, type NameParts, type NameQualifier } from "../scientific-name.js";
import type { HoldReason } from "./upload-plan.js";

/**
 * Turns the scientificName cell of a staff member's file into the names to look up in the tree, and then, with what the tree holds, into one
 * node (beeline-vgu9). The written text is read by src/scientific-name.ts; this adds the alias file and the tree's own names ('Lasioglossum
 * (Dialictus)' for a subgenus, 'Genus epithet infra' for a subspecies). A name the tree holds exactly as written is resolved first, as it
 * always was, so only names that did not resolve before are read as parts.
 */

export interface NameAliases {
  genus: Map<string, string>;
  species: Map<string, string>;
}

/** Why a name is held, in the words of HoldReason: one reason for each thing the reader can refuse. */
const HOLD_FOR: Record<NameHoldCode, HoldReason> = {
  uncertain: "staff_name_uncertain",
  either_or: "staff_name_either_or",
  species_group: "staff_name_species_group",
  morphospecies: "staff_name_morphospecies",
  hybrid: "staff_name_hybrid",
  not_a_bee: "staff_name_not_a_bee",
  qualifier_alone: "staff_name_qualifier_alone",
  qualifier_misplaced: "staff_name_qualifier_misplaced",
  unsupported_marker: "staff_name_unsupported_marker",
  sex_or_caste: "staff_name_sex_or_caste",
  unreadable: "staff_name_unreadable",
};

/** The tree's names for what the parts say, in the order tried: the genus as the alias file spells it, and a species the alias file renames. */
function treeNames(p: NameParts, a: NameAliases): string[] {
  if (p.rank === "family") return [p.family!];
  const genus = a.genus.get(p.genus!) ?? p.genus!;
  switch (p.rank) {
    case "genus":
      return [genus];
    case "subgenus":
      return [`${genus} (${p.subgenus})`];
    case "species": {
      const binomial = `${genus} ${p.epithet}`;
      return [binomial, a.species.get(`${p.genus} ${p.epithet}`), a.species.get(binomial)].filter((n): n is string => n !== undefined);
    }
    case "subspecies":
      return [`${genus} ${p.epithet} ${p.infraspecificEpithet}`];
  }
}

/** Every name the tree must be asked for to resolve this text: the exact candidates, then what the reader makes of it. */
export function namesToLookUp(text: string, exact: readonly string[], a: NameAliases): string[] {
  const r = readScientificName(text);
  return r.kind === "name" ? [...exact, ...treeNames(r.parts, a)] : [...exact];
}

/**
 * The spellings of a file's text that Ecdysis could supply a node for, read into the tree's spelling: the binomial of a species and the
 * genus of a genus, as the alias file spells them. Nothing for a subspecies (never adopted), a subgenus or a family, or for text the
 * reader holds.
 */
export function adoptionCandidates(text: string, a: NameAliases): string[] {
  const r = readScientificName(text);
  if (r.kind !== "name" || (r.parts.rank !== "species" && r.parts.rank !== "genus")) return [];
  return treeNames(r.parts, a);
}

export type NameResolution =
  | { ok: true; animalId: number; qualifier: NameQualifier | null }
  /** The tree lacks the name, and Ecdysis supplies it: the caller adds it when it records. */
  | { ok: true; adopt: { name: string; tid: number; rank: string; under: number }; qualifier: NameQualifier | null }
  | { ok: false; reason: HoldReason; detail: string };

type Nodes = Map<string, Array<{ id: number; name: string }>>;

/**
 * `adoptable` is the names, among those adoptionCandidates gives, that Ecdysis would supply (adoptableNames in src/adopt-ecdysis.ts). A
 * caller that passes it is one whose name a taxonomist makes; one that does not (the volunteer's columns) has a name the tree lacks held.
 */
export function resolveStaffName(text: string, exact: readonly string[], a: NameAliases, nodes: Nodes, adoptable?: ReadonlyMap<string, { tid: number; rank: string; under: number }>): NameResolution {
  const pick = (names: readonly string[], qualifier: NameQualifier | null, none: HoldReason): NameResolution => {
    const seen = new Map<number, string>();
    for (const name of names) for (const n of nodes.get(name) ?? []) seen.set(n.id, n.name);
    if (seen.size === 0) return { ok: false, reason: none, detail: text };
    if (seen.size > 1) return { ok: false, reason: "staff_name_ambiguous", detail: text };
    return { ok: true, animalId: [...seen.keys()][0]!, qualifier };
  };
  // A name the tree holds as written (or through the alias file, whole) is what it was before the reader existed.
  const first = pick(exact, null, "staff_name_unknown");
  if (first.ok || first.reason !== "staff_name_unknown") return first;

  const r = readScientificName(text);
  if (r.kind === "none") return first;
  if (r.kind === "hold") return { ok: false, reason: HOLD_FOR[r.code], detail: text };
  // A subspecies the tree lacks is held: filing it at its species would change what the file said.
  const found = pick(treeNames(r.parts, a), r.parts.qualifier, r.parts.rank === "subspecies" ? "staff_subspecies_unknown" : "staff_name_unknown");
  if (found.ok || found.reason !== "staff_name_unknown" || adoptable === undefined) return found;
  // A name the tree lacks that Ecdysis accepts: exactly one spelling the file can mean, or it stays held.
  const supplied = adoptionCandidates(text, a).filter((n) => adoptable.has(n));
  if (new Set(supplied).size !== 1) return found;
  const name = supplied[0]!;
  return { ok: true, adopt: { name, ...adoptable.get(name)! }, qualifier: r.parts.qualifier };
}
