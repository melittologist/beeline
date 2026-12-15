import type { DuckDBConnection } from "@duckdb/node-api";
import { duckdbReader } from "./person-change.js";
import { historyIsEmpty, sampleHistory, SAMPLE_STATE_SQL, STORE_IDENTITY_SQL, type SampleChange, type SampleHistoryParts } from "./sample-change.js";
import { en } from "./app/messages/en.js";

/**
 * The sample history as the occurrences file reads it (GitHub #478): the
 * entries of the sample change log, one row for each, in a temporary table the
 * file's query joins. The query turns them into `beelineModified`, the time
 * anything a specimen's row is written from last changed, and into the
 * `beelineChanges` of the "changed since" download.
 *
 * The history is read through `sampleHistory`, the reader the History panel on a
 * sample's page uses, and never by SQL over the old file: its header has ten
 * columns and its newer rows twelve, and the entries filed before 15 November
 * 2026 are filed under a sample's reference (collector, number and start date),
 * which only that reader follows to the sample. The entries in the store
 * (`sample_change`) are read beside it.
 */

/**
 * The first day the history can answer for, as Pacific time reads it: 4 November 2026, the day after the load of the
 * old Beeline's records. That load finished on 3 November Pacific and made every imported specimen, its determinations
 * and its sample's first entries at one instant (22:24 UTC); counting it would make every row of every program a
 * change, each one "new". It is not a change, so the days from the load on are left out. A row last changed in the
 * load may still read 3 November in `beelineModified`.
 */
export const CHANGES_FROM_DAY = "2026-11-04";

/**
 * The sample fields the occurrences file shows, so a change to one is a change
 * to the row. The `observation` field is left out on purpose (Peter,
 * 2026-12-01): a new observation that brings another host or other coordinates
 * is reported by those entries. The fields the file does not show are left out
 * too: the kind, the specimen count, the sampling effort, the number of traps,
 * the hold, the waivers, and who assigned the atlas. Elevation is not a field
 * of the history at all (beeline-x5c).
 */
export const FIELDS_THE_FILE_SHOWS = [
  "location",
  "location_source",
  "geoprivacy",
  "taxon_geoprivacy",
  "country",
  "state_province",
  "county",
  "locality",
  "protocol",
  "method",
  "host",
  "atlas",
  "co_collectors",
  "collector",
  "sample_number",
  "date_start",
  "date_end",
] as const;
const SHOWN = new Set<string>(FIELDS_THE_FILE_SHOWS);

/** A time as the file writes it: ISO 8601 in UTC, to the second. */
export const isoSeconds = (at: string | Date): string => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * The instant a Pacific-time day begins, as the file writes a time. Tried at
 * both of the offsets Pacific time has, so a day on which the clocks change is
 * still right: the one whose local reading is midnight of that day is the start.
 */
export function pacificDayStart(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const reads = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  for (const offsetHours of [8, 7]) {
    const candidate = new Date(Date.UTC(y, m - 1, d, offsetHours));
    const parts = Object.fromEntries(reads.formatToParts(candidate).map((p) => [p.type, p.value]));
    if (`${parts.year}-${parts.month}-${parts.day}` === day && parts.hour === "00") return isoSeconds(candidate);
  }
  throw new Error(`no start of the Pacific-time day ${day}`);
}

/** A day written year-month-day that is a real calendar day, or null. */
export function parseDay(text: string | undefined): string | null {
  if (text === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text ? null : text;
}

/** How a person's reference in the log reads: `name:Ada Lovelace` is Ada Lovelace. */
const person = (ref: string): string => {
  const m = en.legacyExportChanges;
  if (ref.startsWith("name:")) return ref.slice(5);
  if (ref.startsWith("inat:")) return m.inatUser(ref.slice(5));
  return ref;
};

/** What a value of a field reads like in the list of changes. */
function say(field: string, value: string, programs: ReadonlyMap<string, string>): string {
  const m = en.legacyExportChanges;
  if (value === "") return m.nothing;
  switch (field) {
    case "location":
      // The log writes "49.1021,-123.4 ±30 m".
      return value.replace(",", ", ");
    case "host": {
      // The log writes the iNaturalist taxon's number and then its name.
      const name = value.replace(/^\d+\s*/, "");
      return name === "" ? m.nothing : name;
    }
    case "atlas":
      return value === "none" ? m.noAtlas : (programs.get(value) ?? value);
    case "collector":
      return person(value);
    case "co_collectors":
      return value.split(";").map(person).join(", ");
    default:
      return value;
  }
}

/**
 * The program an atlas value of the log names, as a program code. The export files a sample under no atlas row
 * (the log writes it blank) and under an atlas row with no atlas (`none`) alike under Master Melittology
 * (`SPECIMEN_EXPORT_PROGRAM`), so both are Master Melittology's here. A sample's arrival, every field from nothing,
 * is not read as leaving it: those entries are marked `arrival` and never listed.
 */
const programOf = (value: string): string => (value === "" || value === "none" ? "MM" : value);

/** One entry as a line of the list of changes. */
export function describeEntry(c: SampleChange, programs: ReadonlyMap<string, string>): { text: string; leftProgram: string | null; textLeft: string | null } {
  const m = en.legacyExportChanges;
  const source = (en.record.history.source as Record<string, string>)[c.source];
  const who = c.author !== "" ? c.author : (source ?? null);
  const why = c.reason.trim();
  const text = m.change(m.field[c.field] ?? c.field, say(c.field, c.old_value, programs), say(c.field, c.new_value, programs), who === null && why === "" ? null : [who, why].filter((x) => x !== null && x !== "").join(": "));
  const left = c.field === "atlas" && programOf(c.old_value) !== programOf(c.new_value) ? programOf(c.old_value) : null;
  // Where the sample went, by the program the export files it under (a sample with no atlas is Master Melittology's),
  // named as the other programs are, by abbreviation.
  const destination = programOf(c.new_value);
  const arrivedIn = c.field === "atlas" ? (programs.get(destination) ?? destination) : "";
  return { text, leftProgram: left, textLeft: left === null ? null : `${text}; ${m.movedTo(arrivedIn)}` };
}

/** The columns of the table the file's query reads. One row for each entry of a sample's history that the file shows. */
export const SAMPLE_HISTORY_TABLE = "legacy_sample_history";

/**
 * Put the sample history into a temporary table named {@link SAMPLE_HISTORY_TABLE}, empty where no log is given or
 * the log is not there. The caller reads the history (`readSampleHistoryParts`) before it begins its transaction on the store. `arrival` marks an entry of the pass that first entered the sample: it counts as a time but
 * is not listed, since the sample's specimens say `new` for it.
 */
export async function loadSampleHistory(
  conn: DuckDBConnection,
  parts: SampleHistoryParts | null,
  /**
   * `table`: another name than {@link SAMPLE_HISTORY_TABLE}, for a caller on a connection the nightly export may be using at the
   * same time. `samples`: only these samples' entries, for a caller that asks about a few specimens.
   */
  options: { table?: string; samples?: ReadonlySet<number> | null } = {},
): Promise<{ entries: number; unreadable: number }> {
  const table = options.table ?? SAMPLE_HISTORY_TABLE;
  const only = options.samples ?? null;
  await conn.run(`DROP TABLE IF EXISTS temp.${table}`);
  await conn.run(`CREATE TEMP TABLE ${table} (
    sample_id INTEGER, happened_at VARCHAR, sort_at VARCHAR, field VARCHAR, text VARCHAR, arrival BOOLEAN, left_program VARCHAR, text_left VARCHAR)`);
  if (parts === null || historyIsEmpty(parts)) return { entries: 0, unreadable: 0 };
  const read = duckdbReader(conn);
  const store = String((await read(STORE_IDENTITY_SQL))[0]?.identity ?? "");
  // Each sample as the History panel finds it: the reference it is known by, and whether another sample stands on it
  // (counted by the query, with only the four columns read, so the heap holds no map of references and no wide rows).
  const states = await read(`
    SELECT sample_id, collector, sample_number, date_start,
           CASE WHEN collector IS NULL THEN 1 ELSE count(*) OVER (PARTITION BY collector, sample_number, date_start) END AS stands
    FROM (${SAMPLE_STATE_SQL}) t`);
  const without = await read(`
    SELECT CAST(s.entity_id AS VARCHAR) AS sample_id, s.sample_number, CAST(s.date_start AS VARCHAR) AS date_start
    FROM sample s WHERE NOT EXISTS (SELECT 1 FROM sample_primary_collector pc WHERE pc.sample_id = s.entity_id)`);
  // Whether another sample stands on a reference is counted over every sample, so the few asked for are cut out after.
  const wanted = <T extends Record<string, unknown>>(rows: T[]): T[] => (only === null ? rows : rows.filter((r) => only.has(Number(r.sample_id))));
  const programs = new Map(
    (await read(`SELECT p.code, coalesce(a.abbreviation, p.code) AS abbreviation FROM program p LEFT JOIN program_abbreviation a ON a.program_id = p.entity_id`)).map((r) => [String(r.code), String(r.abbreviation)] as const),
  );
  const appender = await conn.createAppender(table, "main", "temp");
  let entries = 0;
  // Entries whose time cannot be read: skipped and counted, so one bad line of the log does not stop the export.
  let unreadable = 0;
  const add = (sample: Record<string, unknown>, collector: string | null, shared: boolean) => {
    const history = sampleHistory(parts.log, { store, id: String(sample.sample_id), collector, sample_number: String(sample.sample_number), date_start: String(sample.date_start) }, shared, parts.fresh);
    // The pass that entered the sample files its collector from nothing; the entries made at that instant are its arrival.
    const arrivedAt = new Set(history.filter((c) => c.field === "collector" && c.old_value === "").map((c) => c.at));
    for (const c of history) {
      if (!SHOWN.has(c.field) || c.old_value === c.new_value) continue;
      if (Number.isNaN(new Date(c.at).getTime())) {
        unreadable++;
        continue;
      }
      const said = describeEntry(c, programs);
      appender.appendInteger(Number(sample.sample_id));
      appender.appendVarchar(isoSeconds(c.at));
      // The time to the millisecond, which two entries within one second are ordered by.
      appender.appendVarchar(new Date(c.at).toISOString());
      appender.appendVarchar(c.field);
      appender.appendVarchar(said.text);
      appender.appendBoolean(c.old_value === "" && arrivedAt.has(c.at));
      if (said.leftProgram === null) appender.appendNull();
      else appender.appendVarchar(said.leftProgram);
      if (said.textLeft === null) appender.appendNull();
      else appender.appendVarchar(said.textLeft);
      appender.endRow();
      entries++;
    }
  };
  try {
    for (const s of wanted(states)) add(s, s.collector == null ? null : String(s.collector), Number(s.stands) > 1);
    for (const s of wanted(without)) add(s, null, false);
  } finally {
    appender.closeSync();
  }
  return { entries, unreadable };
}
