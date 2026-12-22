import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DETERMINER_ALIASES_PATH } from "../src/determiner-aliases.js";
import { determinerKey, readDeterminer, shortNameFits, type DeterminerAlias, type KnownPerson } from "../src/determiner-name.js";

const olivia = { display_name: "Olivia Messinger Carril", given_name: "Olivia", family_name: "Messinger Carril" };
const donald = { display_name: "Donald Graves", given_name: "Donald", family_name: "Graves" };
const alicia = { display_name: "Alicia Graves", given_name: "Alicia", family_name: "Graves" };

describe("shortNameFits", () => {
  it("fits an initial and a surname to a person whose family name is or ends in that surname", () => {
    expect(shortNameFits("O. Carril", olivia)).toBe(true);
    expect(shortNameFits("O. Messinger Carril", olivia)).toBe(true);
    expect(shortNameFits("o carril", olivia)).toBe(true);
    expect(shortNameFits("D. Graves", donald)).toBe(true);
    expect(shortNameFits("D. Graves", alicia)).toBe(false);
  });

  it("fits a whole given name, and initials run together or with a middle initial", () => {
    expect(shortNameFits("Olivia Carril", olivia)).toBe(true);
    expect(shortNameFits("Oliver Carril", olivia)).toBe(false);
    expect(shortNameFits("L.R.Best", { display_name: "Lincoln Best", given_name: "Lincoln", family_name: "Best" })).toBe(true);
    expect(shortNameFits("L. R. Best", { display_name: "Lincoln Best", given_name: "Lincoln", family_name: "Best" })).toBe(true);
  });

  it("does not fit a surname alone, the first part of a two-part family name, or a different surname", () => {
    expect(shortNameFits("Carril", olivia)).toBe(false);
    expect(shortNameFits("O. Messinger", olivia)).toBe(false);
    expect(shortNameFits("O. Carrill", olivia)).toBe(false);
  });

  it("ignores accents and reads an unparted name from the display name", () => {
    expect(shortNameFits("J. Benitez", { display_name: "José Benítez" })).toBe(true);
    expect(shortNameFits("J. Benitez", { display_name: "Benítez" })).toBe(false);
  });

  it("fits a one-letter family name", () => {
    expect(shortNameFits("A. O", { display_name: "Ana O", given_name: "Ana", family_name: "O" })).toBe(true);
    expect(shortNameFits("A. O", olivia)).toBe(false);
  });
});

const lincoln: KnownPerson = { id: 1, name: "Lincoln Best", given: "Lincoln", family: "Best" };
const carril: KnownPerson = { id: 2, name: "Olivia Messinger Carril", given: "Olivia", family: "Messinger Carril" };
const aliases: DeterminerAlias[] = [
  { alias: "L.R. Best", person: "Lincoln Best" },
  { alias: "Pat", person: "Pat One" },
  { alias: "Pat", person: "Pat Two" },
  { alias: "Ghost", person: "Gone Person" },
];
const both = { matchDisplayNames: true, shortNames: true };

describe("readDeterminer", () => {
  it("reads blank text as nobody", () => {
    expect(readDeterminer("  ", aliases, [lincoln], both)).toEqual({ kind: "none" });
  });

  it("reads an alias as the one person it was written for, ignoring capitals, stops and spacing", () => {
    expect(readDeterminer("l.r.  best", aliases, [lincoln, carril], both)).toEqual({ kind: "person", person: { id: 1, name: "Lincoln Best" } });
  });

  it("reads a display name written with other capitals and stops only when display names are matched", () => {
    expect(readDeterminer("lincoln BEST", [], [lincoln], both)).toEqual({ kind: "person", person: { id: 1, name: "Lincoln Best" } });
    expect(readDeterminer("lincoln BEST", [], [lincoln], { matchDisplayNames: false, shortNames: false })).toEqual({ kind: "unknown", aliasPeople: [] });
  });

  it("says unknown, with the people the alias gives, when nobody has that display name", () => {
    expect(readDeterminer("Ghost", aliases, [lincoln], both)).toEqual({ kind: "unknown", aliasPeople: ["Gone Person"] });
  });

  it("says ambiguous when two people share a display name", () => {
    const r = readDeterminer("Twin Name", [], [{ id: 5, name: "Twin Name" }, { id: 6, name: "twin name" }], both);
    expect(r).toEqual({ kind: "ambiguous", people: [{ id: 5, name: "Twin Name" }, { id: 6, name: "twin name" }] });
  });

  it("says ambiguous when alias lines with one key give two people, even if only one of them exists", () => {
    expect(readDeterminer("pat", aliases, [{ id: 7, name: "Pat One" }], both)).toEqual({ kind: "ambiguous", people: [{ id: 7, name: "Pat One" }] });
    expect(readDeterminer("pat", aliases, [], both)).toEqual({ kind: "ambiguous", people: [] });
  });

  it("reads a short name only when asked, and only when no alias or display name matched", () => {
    expect(readDeterminer("O. Carril", [], [lincoln, carril], both)).toEqual({ kind: "person", person: { id: 2, name: "Olivia Messinger Carril" } });
    expect(readDeterminer("O. Carril", [], [lincoln, carril], { matchDisplayNames: true, shortNames: false })).toEqual({ kind: "unknown", aliasPeople: [] });
    // "L. Best" fits Lincoln and the other Best, but the alias names Lincoln alone, so the short step is not reached.
    const other: KnownPerson = { id: 3, name: "Lena Best", given: "Lena", family: "Best" };
    expect(readDeterminer("L.R. Best", aliases, [lincoln, other], both)).toEqual({ kind: "person", person: { id: 1, name: "Lincoln Best" } });
    expect(readDeterminer("L. Best", [], [lincoln, other], both).kind).toBe("ambiguous");
  });
});

describe("ingest/determiner-aliases.csv", () => {
  it("gives no two lines with one key to two different people", () => {
    const [, ...lines] = readFileSync(DETERMINER_ALIASES_PATH, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "");
    const byKey = new Map<string, Set<string>>();
    for (const line of lines) {
      const [alias, person] = line.split(",").map((c) => c.trim());
      if (!alias || !person) continue;
      const k = determinerKey(alias);
      (byKey.get(k) ?? byKey.set(k, new Set()).get(k)!).add(determinerKey(person));
    }
    expect([...byKey].filter(([, people]) => people.size > 1).map(([k]) => k)).toEqual([]);
  });
});
