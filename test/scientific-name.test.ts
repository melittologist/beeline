import { describe, expect, test } from "vitest";
import { readScientificName, type NameHoldCode } from "../src/scientific-name.js";

/** The parts of a name that reads, as [genus, subgenus, epithet, infraspecific, rank, qualifier]. */
const read = (text: string) => {
  const r = readScientificName(text);
  if (r.kind !== "name") throw new Error(`${JSON.stringify(text)} did not read: ${JSON.stringify(r)}`);
  const p = r.parts;
  return [p.family ?? p.genus, p.subgenus, p.epithet, p.infraspecificEpithet, p.rank, p.qualifier];
};
const held = (text: string): NameHoldCode | string => {
  const r = readScientificName(text);
  return r.kind === "hold" ? r.code : r.kind;
};

describe("reading a written scientific name", () => {
  test("an ordinary binomial, whatever the case", () => {
    expect(read("Bombus vosnesenskii")).toEqual(["Bombus", null, "vosnesenskii", null, "species", null]);
    expect(read("ANDRENA PRUNORUM")).toEqual(["Andrena", null, "prunorum", null, "species", null]);
    expect(read("andrena prunorum")).toEqual(["Andrena", null, "prunorum", null, "species", null]);
  });

  test("spaces: non-breaking, tab, doubled, and a trailing full stop", () => {
    expect(read("Bombus\u00a0vosnesenskii")).toEqual(["Bombus", null, "vosnesenskii", null, "species", null]);
    expect(read("Bombus\tvosnesenskii")).toEqual(["Bombus", null, "vosnesenskii", null, "species", null]);
    expect(read("  Bombus   vosnesenskii ")).toEqual(["Bombus", null, "vosnesenskii", null, "species", null]);
    expect(read("Bombus vosnesenskii.")).toEqual(["Bombus", null, "vosnesenskii", null, "species", null]);
    // verbatim is the trimmed text, otherwise as written
    const r = readScientificName("  Bombus\u00a0 vosnesenskii. ");
    expect(r.kind === "name" && r.parts.verbatim).toBe("Bombus\u00a0 vosnesenskii.");
  });

  test("sp. and spp. give a genus, with or without the stop", () => {
    for (const t of ["Lasioglossum sp", "Lasioglossum sp.", "Lasioglossum spp", "Lasioglossum spp.", "Lasioglossum"]) {
      expect(read(t)).toEqual(["Lasioglossum", null, null, null, "genus", null]);
    }
  });

  test("a subgenus: alone, with sp., or before an epithet", () => {
    expect(read("Lasioglossum (Dialictus) sp.")).toEqual(["Lasioglossum", "Dialictus", null, null, "subgenus", null]);
    expect(read("Lasioglossum (Dialictus)")).toEqual(["Lasioglossum", "Dialictus", null, null, "subgenus", null]);
    expect(read("Lasioglossum (Dialictus) tenax")).toEqual(["Lasioglossum", "Dialictus", "tenax", null, "species", null]);
  });

  test("a qualifier before the epithet is on the species, in every spelling, and folds the case after it", () => {
    for (const t of ["Bombus cf. vosnesenskii", "Bombus cf vosnesenskii", "Bombus c.f. vosnesenskii", "Bombus cfr. vosnesenskii"]) {
      expect(read(t)).toEqual(["Bombus", null, "vosnesenskii", null, "species", "cf."]);
    }
    expect(read("Bombus aff. vosnesenskii")).toEqual(["Bombus", null, "vosnesenskii", null, "species", "aff."]);
    expect(read("Bombus aff vosnesenskii")[5]).toBe("aff.");
    expect(read("Dianthidium nr. Desertorum")).toEqual(["Dianthidium", null, "desertorum", null, "species", "nr."]);
    expect(read("Dianthidium nr desertorum")[5]).toBe("nr.");
    expect(read("Dianthidium near desertorum")[5]).toBe("nr.");
  });

  test("a qualifier with no species, or on a genus, is held", () => {
    expect(held("Bombus cf.")).toBe("qualifier_alone");
    expect(held("Bombus cf")).toBe("qualifier_alone");
    expect(held("Bombus cf. sp.")).toBe("qualifier_alone");
    expect(held("Bombus (Pyrobombus) aff.")).toBe("qualifier_alone");
    // after the epithet, or on a subspecies, it is out of place
    expect(held("Bombus vosnesenskii cf.")).toBe("qualifier_misplaced");
    expect(held("Xylocopa cf. californica arizonensis")).toBe("qualifier_misplaced");
  });

  test("a subspecies: ssp., subsp., subspecies or a bare third word, case folded", () => {
    const want = ["Xylocopa", null, "californica", "arizonensis", "subspecies", null];
    expect(read("Xylocopa californica ssp. Arizonensis")).toEqual(want);
    expect(read("Xylocopa californica subsp. arizonensis")).toEqual(want);
    expect(read("Xylocopa californica subspecies arizonensis")).toEqual(want);
    expect(read("Xylocopa californica arizonensis")).toEqual(want);
    expect(read("Osmia montana montana Cresson")).toEqual(["Osmia", null, "montana", "montana", "subspecies", null]);
    expect(held("Xylocopa californica var. arizonensis")).toBe("unsupported_marker");
  });

  test("a word ending -idae alone is a family", () => {
    expect(read("Andrenidae")).toEqual(["Andrenidae", null, null, null, "family", null]);
    expect(read("ANDRENIDAE")[0]).toBe("Andrenidae");
  });

  test("authorship is dropped from the parts and kept in verbatim", () => {
    for (const t of ["Osmia lignaria Say", "Osmia lignaria Say, 1837", "Osmia lignaria (Say, 1837)", "Osmia lignaria Say."]) {
      expect(read(t)).toEqual(["Osmia", null, "lignaria", null, "species", null]);
    }
    const r = readScientificName("Osmia lignaria Say, 1837");
    expect(r.kind === "name" && r.parts.verbatim).toBe("Osmia lignaria Say, 1837");
    expect(read("Bombus vosnesenskii Radoszkowski, 1862")).toEqual(["Bombus", null, "vosnesenskii", null, "species", null]);
  });

  test("a misspelt genus parses as written: the parser never fuzzy-matches", () => {
    expect(read("Meachile fidelis")).toEqual(["Meachile", null, "fidelis", null, "species", null]);
  });

  test("a blank cell has no name", () => {
    expect(readScientificName("")).toEqual({ kind: "none" });
    expect(readScientificName(" \u00a0\t ")).toEqual({ kind: "none" });
  });

  test("a question mark anywhere is held", () => {
    for (const t of ["Coelioxys edita?", "Coelioxys edita ?", "Coelioxys? edita", "Coelioxys ? edita"]) expect(held(t)).toBe("uncertain");
  });

  test("either-or epithets are held", () => {
    for (const t of ["Diadasia australis/rinconis", "Diadasia australis / rinconis", "Diadasia australis or rinconis"]) {
      expect(held(t)).toBe("either_or");
    }
  });

  test("a species group is held", () => {
    for (const t of ["Perdita sphaeralcea Group", "Perdita sphaeralcea group", "Perdita sphaeralcea gr.", "Perdita sphaeralcea species group"]) {
      expect(held(t)).toBe("species_group");
    }
  });

  test("a numbered or lettered undescribed species is held", () => {
    for (const t of ["Andrena sp. 3", "Andrena sp. A", "Andrena sp.3", "Melissodes sp.1", "Andrena sp 3"]) expect(held(t)).toBe("morphospecies");
  });

  test("a hybrid sign is held", () => {
    expect(held("Halictus × ligatus")).toBe("hybrid");
    expect(held("Halictus x ligatus")).toBe("hybrid");
    // an x inside a word is just a letter
    expect(read("Halictus xanthopus")[2]).toBe("xanthopus");
  });

  test("words that are not a bee's name are held, a lone capitalised word is a genus", () => {
    for (const t of ["Wasp", "wasp", "Fly", "fly", "Not a bee", "not a bee", "unknown", "Not a bee."]) expect(held(t)).toBe("not_a_bee");
    expect(read("Andrena")).toEqual(["Andrena", null, null, null, "genus", null]);
  });

  test("text it cannot read is held, never dropped", () => {
    expect(held("Osmia lignaria say but also")).toBe("unreadable");
    expect(held("Osmia 12")).toBe("unreadable");
    expect(held("3 Osmia")).toBe("unreadable");
    expect(held("Osmia lignaria ssp.")).toBe("unreadable");
  });

  test("a hold carries a code and no words: the words are in src/app/messages/en.ts", () => {
    const r = readScientificName("Coelioxys edita?");
    expect(r).toEqual({ kind: "hold", code: "uncertain", verbatim: "Coelioxys edita?" });
  });

  test("a single word of any case is a genus, or a family ending -idae; only the listed words and phrases are not bee names", () => {
    expect(read("andrena")).toEqual(["Andrena", null, null, null, "genus", null]);
    expect(read("ANDRENA")).toEqual(["Andrena", null, null, null, "genus", null]);
    expect(read("apidae")).toEqual(["Apidae", null, null, null, "family", null]);
    expect(held("Not a bee.")).toBe("not_a_bee");
    expect(held("wasp.")).toBe("not_a_bee");
  });

  test("either-or is tested only within the name, so authorship with 'and' is authorship", () => {
    expect(read("Lasioglossum zephyrum Smith and Jones")).toEqual(["Lasioglossum", null, "zephyrum", null, "species", null]);
    expect(read("Lasioglossum zephyrum Smith & Jones, 1920")[2]).toBe("zephyrum");
    expect(held("Lasioglossum zephyrum or sisymbrii")).toBe("either_or");
    expect(held("DIADASIA AUSTRALIS OR RINCONIS")).toBe("either_or");
    expect(held("Diadasia australis Or rinconis")).toBe("either_or");
    expect(held("Xylocopa californica arizonensis OR Californica")).toBe("either_or");
    expect(held("Xylocopa californica arizonensis or californica")).toBe("either_or");
  });

  test("a word the reader knows is never taken for a subspecies after ssp.", () => {
    expect(held("Xylocopa californica subsp. female")).toBe("sex_or_caste");
    expect(held("Xylocopa californica subsp. cf")).toBe("qualifier_misplaced");
    expect(held("Xylocopa californica ssp. or")).toBe("either_or");
    expect(read("Xylocopa californica subsp. arizonensis")[3]).toBe("arizonensis");
  });

  test("a hybrid sign after the name is never an author's name, in either case", () => {
    expect(held("Halictus ligatus X Poeyi")).toBe("hybrid");
    expect(held("Halictus ligatus x poeyi")).toBe("hybrid");
    expect(read("Halictus ligatus X. Smith")[2]).toBe("ligatus");
  });

  test("text in capitals throughout is read in lower case, so its authorship is held rather than dropped", () => {
    expect(read("BOMBUS VOSNESENSKII")).toEqual(["Bombus", null, "vosnesenskii", null, "species", null]);
    expect(held("BOMBUS VOSNESENSKII FEMALE")).toBe("sex_or_caste");
    // A third word in capitals could be a subspecies or an author, so it is held unless a marker says which.
    expect(held("BOMBUS VOSNESENSKII RADOSZKOWSKI")).toBe("unreadable");
    expect(read("XYLOCOPA CALIFORNICA SSP. ARIZONENSIS")).toEqual(["Xylocopa", null, "californica", "arizonensis", "subspecies", null]);
  });

  test("a capital F. after the epithet is authorship; a form marker is lower case and followed by a lower-case epithet", () => {
    expect(read("Bombus terrestris F.")).toEqual(["Bombus", null, "terrestris", null, "species", null]);
    expect(held("Bombus terrestris f. alba")).toBe("unsupported_marker");
    expect(held("Bombus terrestris forma alba")).toBe("unsupported_marker");
  });

  test("a sex or caste word is held with its own code, pointing at the sex and caste columns", () => {
    for (const w of ["female", "male", "worker", "queen", "gyne", "drone", "females", "males", "workers", "queens", "gynes", "drones"]) {
      expect(held(`Bombus vosnesenskii ${w}`)).toBe("sex_or_caste");
    }
    expect(held("Bombus vosnesenskii Queen")).toBe("sex_or_caste");
    expect(held("Osmia lignaria Say, 1837 Queen")).toBe("sex_or_caste");
    expect(held("Osmia lignaria (Say, 1837) female")).toBe("sex_or_caste");
    expect(held("Bombus vosnesenskii FEMALE")).toBe("sex_or_caste");
  });

  test("a sex or caste word where the epithet goes is held as one, not read as an epithet (beeline-3lea)", () => {
    expect(held("Bombus queen")).toBe("sex_or_caste");
    expect(held("Bombus Queen")).toBe("sex_or_caste");
    expect(held("Bombus cf. female")).toBe("sex_or_caste");
    expect(held("Bombus (Pyrobombus) workers")).toBe("sex_or_caste");
  });

  test("a genus or family followed by its author is the genus or family, authorship left in verbatim (beeline-3lea)", () => {
    expect(read("Andrena Fabricius, 1775")).toEqual(["Andrena", null, null, null, "genus", null]);
    expect(read("Andrena (Fabricius, 1775)")).toEqual(["Andrena", null, null, null, "genus", null]);
    expect(read("Apidae Latreille, 1802")).toEqual(["Apidae", null, null, null, "family", null]);
    const r = readScientificName("Apidae Latreille, 1802");
    expect(r.kind === "name" && r.parts.verbatim).toBe("Apidae Latreille, 1802");
    expect(read("Osmia cf. lignaria Say, 1837")).toEqual(["Osmia", null, "lignaria", null, "species", "cf."]);
    expect(read("Bombus (Pyrobombus) vosnesenskii Radoszkowski, 1862")).toEqual(["Bombus", "Pyrobombus", "vosnesenskii", null, "species", null]);
    // a species with a capitalised epithet and its author is still a species, not the genus
    expect(read("Osmia Lignaria Say, 1837")).toEqual(["Osmia", null, "lignaria", null, "species", null]);
    expect(held("Andrena Fabricius, 1775 queen")).toBe("sex_or_caste");
    expect(held("Andrena Fabricius, 1775 cf.")).toBe("qualifier_misplaced");
  });

  test("a lower-case particle before a capitalised word is authorship", () => {
    expect(read("Osmia lignaria de Geer")).toEqual(["Osmia", null, "lignaria", null, "species", null]);
    expect(read("Osmia lignaria van der Zanden, 1990")[4]).toBe("species");
    expect(read("Osmia lignaria d'Orbigny")[4]).toBe("species");
  });

  test("'species' reads as sp., and 'sp. nov.' is a morphospecies", () => {
    expect(read("Andrena species")).toEqual(["Andrena", null, null, null, "genus", null]);
    expect(held("Andrena sp. nov.")).toBe("morphospecies");
    expect(held("Andrena sp. nov")).toBe("morphospecies");
  });

  test("the whole remainder must be authorship: a qualifier or other word after it is held, not dropped", () => {
    expect(held("Osmia lignaria (Say, 1837) cf.")).toBe("qualifier_misplaced");
    expect(held("Osmia lignaria Say, 1837 CF.")).toBe("qualifier_misplaced");
    expect(held("Osmia lignaria Say, 1837 Aff.")).toBe("qualifier_misplaced");
    expect(read("Osmia lignaria H.S.Smith, 1907")[2]).toBe("lignaria");
    expect(held("Osmia lignaria Say, 1837 queen")).toBe("sex_or_caste");
    expect(held("Osmia lignaria Say, 1837 sensu lato")).toBe("unreadable");
    expect(read("Osmia lignaria (Say, 1837)")[4]).toBe("species");
    expect(read("Osmia lignaria H.S.Smith, 1907")[4]).toBe("species");
  });
});
