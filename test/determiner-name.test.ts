import { describe, expect, it } from "vitest";
import { shortNameFits } from "../src/determiner-name.js";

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
