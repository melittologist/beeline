/**
 * The countries Beeline's records name, in one table, with each form a country
 * is written in. The store keeps a sample's country as three letters (ISO
 * 3166-1 alpha-3). Darwin Core's `countryCode`, in the downloads and the
 * samples file, is the ISO two letters. Old Beeline's records wrote a short
 * name its places file gave: USA, but CA, MX and NZ.
 *
 * Every conversion between those forms reads this table, in TypeScript and in
 * the SQL that .ts files send to DuckDB. ingest/promote-legacy.sql is a plain
 * SQL file that cannot read it, so it keeps its own CASE, and
 * test/country-codes.test.ts fails when that CASE and this table disagree.
 *
 * The full name Ecdysis wants (`COUNTRY_NAMES` in src/app/ecdysis-upload.ts) is
 * not here: it covers only the United States and Canada, and a country with no
 * name is reported on the upload page, which a name for every row here would
 * stop doing for Mexico and New Zealand.
 */
export interface Country {
  /** What the store keeps in `sample.country`. */
  alpha3: string;
  /** ISO 3166-1 alpha-2, which Darwin Core's countryCode wants. */
  alpha2: string;
  /** How old Beeline's records write it. */
  legacy: string;
}

export const COUNTRIES: readonly Country[] = [
  { alpha3: "USA", alpha2: "US", legacy: "USA" },
  { alpha3: "CAN", alpha2: "CA", legacy: "CA" },
  { alpha3: "MEX", alpha2: "MX", legacy: "MX" },
  { alpha3: "NZL", alpha2: "NZ", legacy: "NZ" },
];

/** The store's three letters for a code in old Beeline's form; a code not in the table is returned as it is. */
export const alpha3FromLegacy = (code: string): string => COUNTRIES.find((c) => c.legacy === code)?.alpha3 ?? code;

/** Old Beeline's form for the store's three letters; a code not in the table is returned as it is. */
export const legacyFromAlpha3 = (code: string): string => COUNTRIES.find((c) => c.alpha3 === code)?.legacy ?? code;

/** The ISO two letters for the store's three; a code not in the table is returned as it is. */
export const alpha2FromAlpha3 = (code: string): string => COUNTRIES.find((c) => c.alpha3 === code)?.alpha2 ?? code;

/** The store's three letters for ISO two letters, or undefined for a code the table does not hold. */
export const alpha3FromAlpha2 = (code: string): string | undefined => COUNTRIES.find((c) => c.alpha2 === code)?.alpha3;

/** A CASE over `expr` that turns old Beeline's form into the store's three letters and leaves any other value as it is. */
export function alpha3FromLegacySql(expr: string): string {
  const whens = COUNTRIES.filter((c) => c.legacy !== c.alpha3).map((c) => `WHEN '${c.legacy}' THEN '${c.alpha3}'`);
  return `CASE ${expr} ${whens.join(" ")} ELSE ${expr} END`;
}

/** A CASE over `expr` that turns the store's three letters into old Beeline's form and leaves any other value as it is. */
export function legacyFromAlpha3Sql(expr: string): string {
  const whens = COUNTRIES.filter((c) => c.legacy !== c.alpha3).map((c) => `WHEN '${c.alpha3}' THEN '${c.legacy}'`);
  return `CASE ${expr} ${whens.join(" ")} ELSE ${expr} END`;
}
