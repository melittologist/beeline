import { describe, expect, it } from "vitest";
import { PROGRAM_MEMBERSHIP } from "../src/model.js";
import { en } from "../src/app/messages/en.js";
import { EMPTY_QUERY, LISTING, listingHref, listingParams, parseListingQuery, type FilterKey, type ListingQuery } from "../src/app/listings.js";

const OPTIONS = { atlasCodes: ["OBA", "WaBA"], programCodes: ["NWR"] };

/** A value that is not the filter's empty one, for every filter. Adding a filter without one fails the first test. */
const NON_DEFAULT: { [K in FilterKey]: ListingQuery[K] } = {
  q: "bombus",
  from: "2026-03-01",
  to: "2026-08-31",
  place: "Benton County, OR",
  placeKind: "county",
  area: "county:41003",
  sample: "12",
  collector: "rainhead",
  member: PROGRAM_MEMBERSHIP,
  taxon: "Andrena",
  taxonRank: "genus",
  host: "Salix",
  hostRank: "genus",
  genus: "disagreed",
  protectedPlant: true,
  det: "from_genus",
  year: 2025,
  labels: "waiting",
  ecdysis: "expected",
  gbif: "in",
  kind: "trap",
  qc: "warning",
  flag: "staff_hold",
};

const view = { homeAtlasCode: "OBA", grain: "sample" as const, atlasName: (code: string) => code, taxonPicked: false, placePicked: false, area: { kind: "county" as const, name: "Benton" } };

describe("the listing definitions", () => {
  it("have a representative value for every filter, which differs from its empty one", () => {
    expect(Object.keys(NON_DEFAULT).sort()).toEqual(Object.keys(LISTING.filters).sort());
    for (const key of Object.keys(NON_DEFAULT) as FilterKey[]) expect(NON_DEFAULT[key], key).not.toEqual(EMPTY_QUERY[key]);
  });

  it("round-trip each filter's value through the URL", () => {
    for (const key of Object.keys(NON_DEFAULT) as FilterKey[]) {
      // The kind is read beside a place only, the rank beside a name only.
      const query = { ...EMPTY_QUERY, [key]: NON_DEFAULT[key], ...(key === "placeKind" ? { place: NON_DEFAULT.place } : {}), ...(key === "taxonRank" ? { taxon: NON_DEFAULT.taxon } : {}) };
      expect(parseListingQuery(listingParams(query), OPTIONS), key).toEqual(query);
    }
  });

  it("round-trip every filter, the scope, the sort, the page and the action at once", () => {
    const query: ListingQuery = { ...EMPTY_QUERY, ...NON_DEFAULT, scope: "NWR", sort: "host", dir: "desc", page: 3, act: "reprint" };
    expect(parseListingQuery(listingParams(query), OPTIONS)).toEqual(query);
  });

  it("read place_kind beside a place only, and treat what is no kind as no pick", () => {
    const read = (search: string) => parseListingQuery(new URLSearchParams(search), OPTIONS);
    expect(read("place=King+County%2C+WA&place_kind=county")).toMatchObject({ place: "King County, WA", placeKind: "county" });
    expect(read("place=King")).toMatchObject({ placeKind: "" });
    expect(read("place_kind=county")).toMatchObject({ place: "", placeKind: "" });
    const problems: string[] = [];
    expect(parseListingQuery(new URLSearchParams("place=King&place_kind=area"), OPTIONS, (p) => problems.push(p))).toMatchObject({ place: "King", placeKind: "" });
    expect(problems).toEqual(['"area" is not a place_kind. Use one of: state, county, locality, or leave it out.']);
  });

  it("word the place pill with the text, and clear the kind with it", () => {
    const [pick] = LISTING.pills({ ...EMPTY_QUERY, place: "King County, WA", placeKind: "county" }, en, { ...view, placePicked: true });
    expect(pick).toMatchObject({ key: "place", label: "Place", value: "King County, WA", clear: { place: "", placeKind: "" } });
    const [typed] = LISTING.pills({ ...EMPTY_QUERY, place: "king" }, en, view);
    expect(typed).toMatchObject({ key: "place", label: "Place containing", value: "king", clear: { place: "", placeKind: "" } });
  });

  it("read taxon_rank beside a name only, and treat what is no rank as no pick", () => {
    const read = (search: string) => parseListingQuery(new URLSearchParams(search), OPTIONS);
    expect(read("taxon=Nomada&taxon_rank=genus")).toMatchObject({ taxon: "Nomada", taxonRank: "genus" });
    expect(read("taxon=Nomada")).toMatchObject({ taxon: "Nomada", taxonRank: "" });
    // A rank with no name means nothing.
    expect(read("taxon_rank=genus")).toMatchObject({ taxon: "", taxonRank: "" });
    // Not shaped like a rank: the text stands alone as a prefix, and a program is told why.
    const problems: string[] = [];
    expect(parseListingQuery(new URLSearchParams("taxon=Nomada&taxon_rank=Genus%201"), OPTIONS, (p) => problems.push(p))).toMatchObject({ taxon: "Nomada", taxonRank: "" });
    expect(problems).toEqual(['"Genus 1" is not a taxon_rank. Use a rank of the taxonomy, such as genus, or leave it out.']);
  });

  it("word the taxon pill with the text, and clear the rank with it", () => {
    const [pick] = LISTING.pills({ ...EMPTY_QUERY, taxon: "Nomada", taxonRank: "genus" }, en, { ...view, taxonPicked: true });
    expect(pick).toMatchObject({ key: "taxon", label: "Taxon", value: "Nomada", clear: { taxon: "", taxonRank: "" } });
    const [typed] = LISTING.pills({ ...EMPTY_QUERY, taxon: "Nom" }, en, view);
    expect(typed).toMatchObject({ key: "taxon", label: "Taxon starting with", value: "Nom", clear: { taxon: "", taxonRank: "" } });
  });

  it("keep the plain listing out of the URL, and the sort's own direction with it", () => {
    expect(listingHref("/samples", EMPTY_QUERY)).toBe("/samples");
    expect(listingHref("/samples", { ...EMPTY_QUERY, sort: "host", dir: "asc" })).toBe("/samples?sort=host");
    expect(listingHref("/samples", { ...EMPTY_QUERY, sort: "date", dir: "asc" })).toBe("/samples?dir=asc");
  });

  it("write a scope named in the overrides even when it is the default", () => {
    expect(listingHref("/samples", EMPTY_QUERY, { scope: "mine" })).toBe("/samples?scope=mine");
  });

  it("count a filter as filtering, and the scope as not", () => {
    expect(LISTING.isFiltered(EMPTY_QUERY)).toBe(false);
    expect(LISTING.isFiltered({ ...EMPTY_QUERY, scope: "all", sort: "host", page: 2 })).toBe(false);
    for (const key of Object.keys(NON_DEFAULT) as FilterKey[]) {
      expect(LISTING.isFiltered({ ...EMPTY_QUERY, [key]: NON_DEFAULT[key] }), key).toBe(true);
    }
  });

  it("have Clear switch off every filter and nothing else", () => {
    const query: ListingQuery = { ...EMPTY_QUERY, ...NON_DEFAULT, scope: "OBA", sort: "host", page: 3 };
    const cleared = { ...query, ...LISTING.clearFilters };
    expect(cleared).toEqual({ ...EMPTY_QUERY, scope: "OBA", sort: "host", page: 3 });
  });

  it("show a pill for each filter in use, and clearing it switches that filter off", () => {
    for (const key of Object.keys(NON_DEFAULT) as FilterKey[]) {
      // Neither the kind nor the rank has a pill of its own: the place's and the taxon's pill is the pick's, and clears both.
      if (key === "placeKind" || key === "taxonRank") continue;
      const query = { ...EMPTY_QUERY, [key]: NON_DEFAULT[key] };
      const pills = LISTING.pills(query, en, view);
      expect(pills.map((p) => p.key), key).toEqual([key]);
      expect(pills[0]!.label.length + pills[0]!.value.length, key).toBeGreaterThan(0);
      expect({ ...query, ...pills[0]!.clear }, key).toEqual(EMPTY_QUERY);
    }
    expect(LISTING.pills(EMPTY_QUERY, en, view)).toEqual([]);
  });

  it("show the scope as a pill only where the toggle has no position for it", () => {
    const pills = (scope: string) => LISTING.pills({ ...EMPTY_QUERY, scope }, en, view).map((p) => p.key);
    expect(pills("mine")).toEqual([]);
    expect(pills("all")).toEqual([]);
    expect(pills("OBA")).toEqual([]);
    expect(pills("WaBA")).toEqual(["scope"]);
    expect(LISTING.inUse({ ...EMPTY_QUERY, scope: "WaBA" }, "scope", { homeAtlasCode: "OBA" })).toBe(true);
    expect(LISTING.inUse({ ...EMPTY_QUERY, scope: "OBA" }, "scope", { homeAtlasCode: "OBA" })).toBe(false);
    // Clearing the scope's pill goes back to everything, not to mine.
    expect({ ...EMPTY_QUERY, ...LISTING.pills({ ...EMPTY_QUERY, scope: "WaBA" }, en, view)[0]!.clear }.scope).toBe("all");
  });
});
