/**
 * The rules for a sample's country, state and county that the place setter (`setStaffPlace`, src/app/sample-place.ts)
 * and the trap-sample form (`checkTrapSample`) both hold, so a place is judged the same wherever it is typed
 * (beeline-3vs.13). The words are the ones staff already see from the setter.
 */

/** Countries whose states and provinces atlas_region lists in full, so a code it does not list is a mistake. */
const LISTED_COUNTRIES = new Set(["USA", "CAN"]);

/** A country or state as the store keeps it: trimmed, in capitals. */
export const placeCode = (typed: string): string => typed.trim().toUpperCase();

/** A county as the store keeps it: trimmed, and none when blank. */
export const placeCounty = (typed: string): string | null => (typed.trim() === "" ? null : typed.trim());

/** What is wrong with a place, and which of its three parts it is about. */
export interface PlaceProblem {
  field: "country" | "state_province" | "county";
  problem: string;
}

/**
 * Why a country, state and county would be wrong on a label, or null. The county may be none: whether a sample with an
 * iNaturalist observation may have none is for the caller to say. `countriesOfState` lists the countries that
 * atlas_region gives a state code to.
 */
export async function problemWithPlace(
  next: { country: string | null; state_province: string | null; county: string | null },
  countriesOfState: (state: string) => Promise<string[]>,
): Promise<PlaceProblem | null> {
  const country = next.country ?? "";
  const state = next.state_province ?? "";
  if (!/^[A-Z]{3}$/.test(country)) return { field: "country", problem: "The country is the three-letter code Beeline keeps, such as USA or CAN." };
  if (!/^[A-Z]{2,3}$/.test(state)) return { field: "state_province", problem: "The state or province is its two-letter code, such as OR, WA or BC." };
  // A state's code is unique within its country, not across countries: WA is
  // Washington in the USA and Western Australia in AUS (CodeRabbit). So the
  // code is checked only where atlas_region lists the country's states, which
  // it does in full for the USA and Canada.
  if (LISTED_COUNTRIES.has(country)) {
    const countries = await countriesOfState(state);
    if (!countries.includes(country)) {
      const elsewhere = countries.find((c) => LISTED_COUNTRIES.has(c));
      return { field: "state_province", problem: elsewhere === undefined ? `${state} is not a state or province of ${country}.` : `${state} is in ${elsewhere}, not ${country}.` };
    }
  }
  const county = next.county;
  if (county === null) return null;
  // A label prints the county as `USA:OR:BentonCo`, so a name with a comma or
  // its own "County" would print wrong (src/label-text.ts, locationText).
  if (county.includes(",")) return { field: "county", problem: "Write the county's name alone, with no state or country after it." };
  if (country === "USA" && /\scounty$/i.test(county)) return { field: "county", problem: `Write the county's name alone, as ${county.replace(/\s+county$/i, "")}: the label adds "Co".` };
  if (/[\u0000-\u001f\u007f]/.test(county) || county.length > 100) return { field: "county", problem: "The county is a name of at most 100 characters." };
  return null;
}
