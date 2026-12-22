/**
 * Reads the date identified, the sex and the caste that a person wrote into a determination (beeline-ps3d).
 *
 * This is the reader for those fields in files people upload. It looks at text only: it never touches the database or a file,
 * and it does not know whether a taxon has castes. Like src/scientific-name.ts, it never drops text silently: what it cannot
 * read comes back as a hold with a code, and the words a person reads for each code live in src/app/messages/en.ts, the one place.
 *
 * So far the staff specimens upload uses it (src/app/upload-plan.ts and src/app/upload-determinations.ts), with the file in old
 * Beeline's format, which goes through the same code, and so does the expert sheet loader (src/load-determination-sheet.ts). The other
 * channels still read these fields by their own rules: the Ecdysis loader, the volunteers' worksheets, the volunteer's own upload and
 * legacy promotion. The determiner's name is read by
 * src/determiner-name.ts. test/determination-fields.test.ts checks the sex and caste reading against legacy promotion's macros
 * (ingest/promote-determinations.sql).
 */
import { DETERMINATION_CASTES, DETERMINATION_SEXES } from "./model.js";

// --- A written date ---

export type DatePrecision = "day" | "month" | "year";

export type DateReading =
  | { kind: "none" }
  /** `first` and `last` are the first and last day the text can mean, as YYYY-MM-DD. */
  | { kind: "date"; first: string; last: string; precision: DatePrecision }
  | { kind: "hold"; code: "date_unreadable" };

const DATE_HOLD: DateReading = { kind: "hold", code: "date_unreadable" };

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/**
 * The last day of a month, worked out in UTC so that the machine's time zone cannot move it. Date.UTC reads the years 0 to 99 as 1900 to 1999,
 * so the year is set afterwards.
 */
const lastDayOfMonth = (year: number, month: number): number => {
  const d = new Date(Date.UTC(2000, month, 0));
  d.setUTCFullYear(year, month, 0);
  return d.getUTCDate();
};

const ROMAN_MONTHS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];

/** A real day as YYYY-MM-DD, or null where the month lacks the day. */
function realDay(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > lastDayOfMonth(year, month)) return null;
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

const day = (iso: string | null): DateReading => (iso === null ? DATE_HOLD : { kind: "date", first: iso, last: iso, precision: "day" });

/**
 * What a written date can mean. YYYY, YYYY-MM and YYYY-MM-DD are always read. With `sheetForms`, the forms a spreadsheet
 * brings with it are read too: a five-digit Excel day number (day 0 is 1899-12-30), m/d/yyyy, and a Roman-numeral month (VIII/25/2024).
 * Typed text in those forms is ambiguous, so the staff upload does not turn them on.
 */
export function readWrittenDate(text: string | null | undefined, options: { sheetForms: boolean }): DateReading {
  const t = (text ?? "").trim();
  if (t === "") return { kind: "none" };
  let m = /^(\d{4})$/.exec(t);
  if (m !== null) return { kind: "date", first: `${m[1]}-01-01`, last: `${m[1]}-12-31`, precision: "year" };
  m = /^(\d{4})-(\d{2})$/.exec(t);
  if (m !== null) {
    const [year, month] = [Number(m[1]), Number(m[2])];
    if (month < 1 || month > 12) return DATE_HOLD;
    return { kind: "date", first: `${m[1]}-${m[2]}-01`, last: `${m[1]}-${m[2]}-${pad(lastDayOfMonth(year, month))}`, precision: "month" };
  }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m !== null) return day(realDay(Number(m[1]), Number(m[2]), Number(m[3])));
  if (!options.sheetForms) return DATE_HOLD;
  if (/^\d{5}$/.test(t)) return day(new Date(Date.UTC(1899, 11, 30) + Number(t) * 86_400_000).toISOString().slice(0, 10));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (m !== null) return day(realDay(Number(m[3]), Number(m[1]), Number(m[2])));
  m = /^([IVX]+)\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (m !== null) {
    const month = ROMAN_MONTHS.indexOf(m[1]!) + 1;
    return month === 0 ? DATE_HOLD : day(realDay(Number(m[3]), month, Number(m[2])));
  }
  return DATE_HOLD;
}

// --- Sex and caste ---

type Sex = (typeof DETERMINATION_SEXES)[number];
type Caste = (typeof DETERMINATION_CASTES)[number];

export type SexAndCasteHoldCode = "sex_unknown" | "caste_unknown" | "caste_sex";

export type SexAndCasteReading =
  | { kind: "read"; sex: Sex | null; caste: Caste | null }
  | { kind: "hold"; code: SexAndCasteHoldCode };

const SEX_WORDS: Readonly<Record<string, Sex>> = { female: "female", f: "female", male: "male", m: "male", gynandromorph: "gynandromorph" };
const CASTE_WORDS: Readonly<Record<string, Caste>> = { gyne: "gyne", queen: "gyne", worker: "worker", drone: "drone" };
/** What a caste says about the sex where no sex is said. */
const SEX_OF_CASTE: Readonly<Record<Caste, Sex>> = { gyne: "female", worker: "female", drone: "male" };

const wordOf = (text: string | null | undefined): string | null => {
  const w = (text ?? "").trim().toLowerCase();
  return w === "" ? null : w;
};
const own = <T>(table: Readonly<Record<string, T>>, word: string): T | undefined => (Object.hasOwn(table, word) ? table[word] : undefined);

/**
 * What the sex and caste cells say together. A caste word in the sex column is that caste when the caste column is blank or says
 * the same one; where no sex is said, the caste gives it; where both are said they must agree as the CHECK on determination does
 * (schema/040): a drone is male and a male is a drone. Whether the taxon has castes is not decided here.
 */
export function readSexAndCaste(sexText: string | null | undefined, casteText: string | null | undefined): SexAndCasteReading {
  const sexWord = wordOf(sexText);
  const casteWord = wordOf(casteText);
  let caste: Caste | null = null;
  if (casteWord !== null) {
    caste = own(CASTE_WORDS, casteWord) ?? null;
    if (caste === null) return { kind: "hold", code: "caste_unknown" };
  }
  let sex: Sex | null = null;
  if (sexWord !== null) {
    sex = own(SEX_WORDS, sexWord) ?? null;
    if (sex === null) {
      const casteInSex = own(CASTE_WORDS, sexWord);
      if (casteInSex === undefined || (caste !== null && caste !== casteInSex)) return { kind: "hold", code: "sex_unknown" };
      caste = casteInSex;
    }
  }
  if (sex === null && caste !== null) sex = SEX_OF_CASTE[caste];
  else if (sex !== null && caste !== null && (caste === "drone") !== (sex === "male")) return { kind: "hold", code: "caste_sex" };
  return { kind: "read", sex, caste };
}
