// The strings test/legacy-name-parse.test.ts runs ingest/parse-names.sql over, shared with test/scientific-name-legacy.test.ts.

export interface Row {
  sci: string;
  genus?: string;
  subgenus?: string;
  epithet?: string;
  rank?: string;
  recordedBy?: string;
  month?: string;
  url?: string;
}

/** Verbatim, from production staging. Counts are that corpus's, 2026-08-27. */
export const CORPUS: Row[] = [
  { sci: "Bombus vosnesenskii", genus: "Bombus", epithet: "vosnesenskii" },
  { sci: "Bombus vosnesenskii Radoszkowski, 1862", genus: "Bombus", epithet: "vosnesenskii" },
  { sci: "Halictus rubicundus (Christ, 1791)", genus: "Halictus", epithet: "rubicundus" },
  { sci: "Ceratina pacifica H.S.Smith, 1907", genus: "Ceratina", epithet: "pacifica" },
  { sci: "Lasioglossum sandhousiellum Gibbs, 2010", genus: "Lasioglossum", epithet: "sandhousiellum" },
  // The genus column carries the subgenus in brackets; subgenus is its own column too.
  { sci: "Lasioglossum (Dialictus)", genus: "Lasioglossum (Dialictus)", rank: "Subgenus" },
  { sci: "Andrena (Andrena)", genus: "Andrena", subgenus: "Andrena", rank: "Subgenus" },
  // Trinomials. taxonRank is right about three of these and wrong about two.
  { sci: "Colletes consors pascoensis", genus: "Colletes", epithet: "consors", rank: "Subspecies" },
  { sci: "Bembix americana comata", genus: "Bembix", epithet: "americana", rank: "Subspecies" },
  { sci: "Eucera frater frater", genus: "Eucera", epithet: "frater", rank: "Subspecies" },
  { sci: "Osmia montana montana", genus: "Osmia", epithet: "montana", rank: "Species" },
  { sci: "Bembix americana spinolae", genus: "Bembix", epithet: "americana", rank: "Species" },
  // Distinguishable undescribed entities, and one with a doubled space.
  { sci: "Melissodes sp.1", genus: "Melissodes" },
  { sci: "Lasioglossum  sp.1", genus: "Lasioglossum" },
  { sci: "Stelis sp.7", genus: "Stelis" },
  // "near tenax": resembles it, is probably not it.
  { sci: "Lasioglossum nr. tenax", genus: "Lasioglossum" },
  // Uninomial, and a string that is not a name.
  { sci: "Andrenidae" },
  { sci: "Not a bee" },
];

/**
 * The qualifier branches the corpus does not attest. Only `nr.` appears in
 * production staging; `cf.`, `cfr.` and `aff.` are the same construction and
 * the glossary teaches two of them, so the parser takes them — which means
 * they need cover here, being the one part of this file not held down by a
 * real string. Marked synthetic so nobody reads them as evidence.
 */
export const SYNTHETIC_QUALIFIERS: Row[] = [
  { sci: "Bombus cf. occidentalis", genus: "Bombus" },
  { sci: "Bombus cfr. griseocollis", genus: "Bombus" },
  { sci: "Andrena aff. nivalis", genus: "Andrena" },
  // A qualifier needs a genus to hang on: with the genus column empty there
  // is no species to attach it to, and it must not ride along on whatever
  // coarser rank the row does resolve to.
  { sci: "Bombus nr. mixtus" },
  // A qualifier is attached to the species it names, so where the epithet is
  // not the whole of what follows it there is nothing to attach it to, and
  // it must not ride along on the genus determination the row falls to.
  { sci: "Bombus cf. occidentalis Greene, 1858", genus: "Bombus" },
];

/**
 * A capital letter inside the epithet, a shifted finger. Synthetic: the
 * corpus has none, and the parser must read nothing out of one rather than
 * an authorship.
 */
export const SYNTHETIC_TYPOS: Row[] = [
  { sci: "Bombus vosneSenskii", genus: "Bombus", epithet: "vosneSenskii" },
  // The subgenus written in brackets beside the epithet, in the epithet
  // column. The corpus writes it alone there ('(Lasioglossum)', 72 records).
  { sci: "Osmia tenax", genus: "Osmia", epithet: "tenax (Dialictus)" },
];

/** The other verbatim fields, in the shapes the corpus actually holds. */
export const OTHER_FIELDS: Row[] = [
  { sci: "Apis mellifera", genus: "Apis", epithet: "mellifera", recordedBy: "Bea Trapper | Ada Collector",
    month: "VII", url: "https://www.inaturalist.org/observations/41624031" },
  { sci: "Apis mellifera", genus: "Apis", epithet: "mellifera",
    month: "6", url: "http://www.inaturalist.org/observations/41624032" },
  { sci: "Apis mellifera", genus: "Apis", epithet: "mellifera",
    url: "https://www.inaturalist.org/taxa/52821-Achillea-millefolium" },
];

