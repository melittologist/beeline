/**
 * Asking GBIF which records it holds for Beeline's specimens (beeline-t1ua).
 *
 * This file only talks to GBIF's public API (https://api.gbif.org/v1) and
 * checks that the answers are whole; src/load-gbif.ts ties the records to
 * specimens and writes them. Nothing here reads a name, a determiner or any
 * identification: of each record it keeps the numbers that name the specimen,
 * the collector and the day (the removed OSAC loader, beeline-wjwa, read
 * identifications, and this must not).
 *
 * Measured against the API on 2026-12-12:
 *  - Washington's records are in WSU's whole collection (111,251 records),
 *    which the search cannot page through (it stops at 100,000) and refuses a
 *    `catalogNumber=WSDA_*` wildcard for. So the specimens' numbers are asked
 *    for 100 at a time: `catalogNumber` repeated, with the `datasetKey`. 200
 *    numbers took 0.8 s and about 2,800 characters of address.
 *  - British Columbia's collection (9,452 records) is asked the same way.
 *  - Oregon's dataset (64,927 records) is read whole, 300 a page, because a
 *    record is tied to a specimen by its field number and its collector and
 *    day, which a search by number cannot carry. GBIF answers a page in 2 to 3
 *    seconds up to offset 9,700 and takes a minute or more from offset 10,200
 *    (its 10,000-result window), so the dataset is read in slices that each
 *    stay under {@link SLICE_MAX} records: by year (the year facet), and a year over
 *    the limit by month (a month over it refuses the dataset). 2019 alone holds 29,057.
 *
 * Every answer is checked for being whole before anything is stored from it:
 * within one question (a slice, or a batch of numbers) every page must carry
 * the count the first page did, and the records gathered must be as many, by
 * distinct gbifID, as that count. The slices' counts must also add up to the
 * dataset's own: a record with no year, month or day would be in none of
 * them, so the dataset is refused and the reason said. A short or changing
 * answer throws {@link GbifInconsistent} and nothing is written for that
 * dataset (the deletion guard in src/load-gbif.ts is the second line).
 *
 * The requests say only that they come from Beeline: no person, no address.
 */

export const GBIF_API = "https://api.gbif.org/v1";

/** Says what the program is and nothing about who runs it. */
const USER_AGENT = "Beeline";

/**
 * How a dataset's records are tied to Beeline's specimens.
 *  - `catalog`: GBIF's catalogNumber, which Beeline holds as
 *    `specimen_catalog_number.catalog_number` (case ignored). With
 *    `occurrenceIdIsRecordId`, GBIF's occurrenceID must also equal the Symbiota
 *    recordID Beeline holds (`specimen_catalog_number.occurrence_id`): true of
 *    Washington's, whose occurrenceID is that UUID. British Columbia's is the
 *    catalog number today and becomes the UUID if the collection switches
 *    (beeline-8dx9.14), so it is matched on the catalog number alone.
 *  - `field`: GBIF's fieldNumber against `specimen.field_number`, confirmed by
 *    the collector and the day, with the rules of the removed OSAC loader.
 */
export type GbifDataset = {
  /** GBIF's dataset key. */
  key: string;
  /** What to call the dataset in a job's detail. */
  label: string;
  /** Says on the specimen page that the record is OSAC's, not the program's own. */
  viaOsac: boolean;
} & (
  | { match: "catalog"; catalogPrefix: string; occurrenceIdIsRecordId: boolean }
  | { match: "field" }
);

/**
 * The datasets Beeline looks for its specimens in. Code and not a table, as
 * ECDYSIS_COLLECTIONS (src/fetch-ecdysis.ts) is: nobody edits these, and
 * adding one is a code change anyway. Oregon's is OSAC's current dataset only,
 * not its 2018 and 2019 survey datasets (Peter, 2026-12-12).
 */
export const GBIF_DATASETS: readonly GbifDataset[] = [
  {
    key: "d4359efd-992b-414d-9b0a-3b83cb71b5c8",
    label: "WSU collection (Washington)",
    viaOsac: false,
    match: "catalog",
    catalogPrefix: "WSDA_",
    occurrenceIdIsRecordId: true,
  },
  {
    key: "651fc93e-58d7-43e4-93d9-828e3a8b5547",
    label: "Native Bee Society of BC Bee Atlas collection",
    viaOsac: false,
    match: "catalog",
    catalogPrefix: "BCBA_",
    occurrenceIdIsRecordId: false,
  },
  {
    key: "1fa69ff3-3e40-465f-927f-12b1484d3731",
    label: "OSAC Oregon Bee Atlas",
    viaOsac: true,
    match: "field",
  },
];

/** True where a GBIF record in this dataset reaches Beeline's specimen through OSAC (Oregon's). */
export const isViaOsac = (datasetKey: string): boolean => GBIF_DATASETS.some((d) => d.key === datasetKey && d.viaOsac);

/** The address of a record on GBIF's own site. */
export const gbifOccurrenceUrl = (gbifId: number | bigint | string): string => `https://www.gbif.org/occurrence/${String(gbifId)}`;

/** One record GBIF holds, with only what ties it to a specimen. */
export interface GbifRecord {
  gbifId: number;
  occurrenceId: string | null;
  catalogNumber: string | null;
  fieldNumber: string | null;
  recordedBy: string | null;
  /** The first and last day of the collecting event, as YYYY-MM-DD; null where GBIF gives no whole day. */
  eventStart: string | null;
  eventEnd: string | null;
}

export interface GbifFetchOptions {
  fetchImpl?: typeof fetch;
  /** Where the API is, without a trailing slash; a test points it at a fixture. */
  apiBase?: string;
  /** A pause after each request, so a run does not hammer a free service. */
  requestDelayMs?: number;
  requestTimeoutMs?: number;
  /** How many times a request is made before its failure is final (429 and 5xx are tried again, after a pause). */
  attempts?: number;
  /** Stops the run between requests and is passed to each; a shutdown or the job's deadline. */
  signal?: AbortSignal;
  /** Waits; a test replaces it so a back-off costs nothing. It rejects when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** GBIF's answer was short, or changed while it was being read. Nothing from it is to be stored. */
export class GbifInconsistent extends Error {
  override name = "GbifInconsistent";
}

/** The most records one page holds. */
export const PAGE = 300;
/** How many numbers one question names. */
export const NUMBERS_PER_REQUEST = 100;

const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => (clearTimeout(t), reject(signal!.reason));
    const t = setTimeout(() => {
      // The delay ended normally: the listener must not outlive it, or a run of thousands of requests piles them on one signal.
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

interface GbifPage {
  count: number;
  endOfRecords: boolean;
  results: Array<Record<string, unknown>>;
}

/**
 * One request, tried again after a pause on a 429, a server error or a request
 * that threw (a connection reset, a DNS failure, a timeout), and parsed. A
 * request stopped because the run's own signal aborted is not tried again.
 */
async function getJson(path: string, opts: GbifFetchOptions): Promise<unknown> {
  const f = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? realSleep;
  const attempts = opts.attempts ?? 5;
  const pause = async (attempt: number, retryAfter: string | null) => {
    // Retry-After in seconds where it says; otherwise 2, 4, 8 ... seconds.
    const said = Number(retryAfter);
    await sleep(Number.isFinite(said) && said > 0 ? Math.min(said, 120) * 1000 : 2 ** attempt * 1000, opts.signal);
  };
  for (let attempt = 1; ; attempt++) {
    opts.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(opts.requestTimeoutMs ?? 60_000);
    let res: Response;
    try {
      res = await f(`${opts.apiBase ?? GBIF_API}${path}`, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      });
    } catch (err) {
      opts.signal?.throwIfAborted();
      if (attempt >= attempts) throw err;
      await pause(attempt, null);
      continue;
    }
    if (res.ok) {
      let body: unknown;
      try {
        body = await res.json();
      } catch (err) {
        opts.signal?.throwIfAborted();
        // JSON that does not parse will not parse on a second try: fail at once. A body cut off in transit
        // (a reset connection, a timeout while reading) is a transport failure, tried again as a thrown fetch is.
        if (err instanceof SyntaxError || attempt >= attempts) throw err;
        await pause(attempt, null);
        continue;
      }
      if ((opts.requestDelayMs ?? 100) > 0) await sleep(opts.requestDelayMs ?? 100, opts.signal);
      return body;
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= attempts) throw new Error(`GBIF answered ${res.status} to ${path.split("?")[0]}`);
    await pause(attempt, res.headers.get("retry-after"));
  }
}

const text = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
};

const WHOLE_DAY = /^(\d{4}-\d{2}-\d{2})(?![\d])/;

/**
 * The first and last day of a record's collecting event. A valid interval in
 * eventDate ("2023-01-13/2023-02-03") wins: for an interval GBIF sets year,
 * month and day to a midpoint, which would make a long event look like one day.
 * Otherwise the year, month and day where it has all three, else a whole day in
 * eventDate.
 */
export function eventDays(r: Record<string, unknown>): { eventStart: string | null; eventEnd: string | null } {
  const none = { eventStart: null, eventEnd: null };
  const date = text(r.eventDate);
  if (date !== null && date.includes("/")) {
    const [a, b] = date.split("/");
    const start = WHOLE_DAY.exec(a ?? "")?.[1];
    const end = WHOLE_DAY.exec(b ?? "")?.[1];
    // An interval that is not two whole days (a month to a month) says nothing to the day.
    return start === undefined || end === undefined ? none : { eventStart: start, eventEnd: end };
  }
  const { year, month, day } = r;
  if (typeof year === "number" && typeof month === "number" && typeof day === "number") {
    const d = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return { eventStart: d, eventEnd: d };
  }
  const only = WHOLE_DAY.exec(date ?? "")?.[1];
  return only === undefined ? none : { eventStart: only, eventEnd: only };
}

/** What a search result is reduced to; null where it has no usable gbifID. */
export function toRecord(r: Record<string, unknown>): GbifRecord | null {
  const id = Number(r.gbifID ?? r.key);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return {
    gbifId: id,
    occurrenceId: text(r.occurrenceID),
    catalogNumber: text(r.catalogNumber),
    fieldNumber: text(r.fieldNumber),
    recordedBy: text(r.recordedBy),
    ...eventDays(r),
  };
}

const asPage = (body: unknown, what: string): GbifPage => {
  const b = body as Partial<GbifPage> | null;
  if (b === null || typeof b !== "object" || typeof b.count !== "number" || !Array.isArray(b.results) || typeof b.endOfRecords !== "boolean") {
    throw new GbifInconsistent(`${what}: GBIF's answer is not a page of records`);
  }
  return b as GbifPage;
};

/** The most records one slice of a dataset may hold: under GBIF's window of 10,000 results, so every offset is cheap. */
export const SLICE_MAX = 9_000;
/** GBIF's search window: a page that starts at or past this is slow, and the read refuses to ask for it. */
const WINDOW = 10_000;

/**
 * Every record a search finds, paged until GBIF says it is done, and checked
 * whole: every page must carry the count the first one did (a count that moves
 * and moves back is as wrong as one that stays moved), and the distinct
 * gbifIDs gathered must be as many as that count.
 */
async function searchAll(query: string, what: string, opts: GbifFetchOptions): Promise<{ records: GbifRecord[]; count: number; requests: number }> {
  const byId = new Map<number, GbifRecord>();
  let firstCount: number | null = null;
  let requests = 0;
  for (let offset = 0; ; offset += PAGE) {
    if (offset >= WINDOW) throw new GbifInconsistent(`${what}: more records than GBIF's search window (${WINDOW}); the read should have been sliced finer`);
    const page = asPage(await getJson(`/occurrence/search?${query}&limit=${PAGE}&offset=${offset}`, opts), what);
    requests++;
    firstCount ??= page.count;
    if (page.count !== firstCount) {
      throw new GbifInconsistent(`${what}: GBIF counted ${firstCount} on the first page and ${page.count} at offset ${offset}`);
    }
    for (const r of page.results) {
      const rec = toRecord(r);
      if (rec !== null) byId.set(rec.gbifId, rec);
    }
    if (page.endOfRecords) break;
    if (page.results.length === 0) throw new GbifInconsistent(`${what}: a page with no records before the end`);
  }
  if (byId.size !== firstCount) {
    throw new GbifInconsistent(`${what}: GBIF counted ${firstCount}, and ${byId.size} distinct records were gathered`);
  }
  return { records: [...byId.values()], count: firstCount, requests };
}

/** The most buckets GBIF returns for one facet: a full answer may have left some out. */
export const FACET_LIMIT = 400;

/** The counts of one facet (year, month) of a search, as GBIF gives them, and the search's own count. */
async function facetCounts(
  query: string,
  facet: "year" | "month",
  what: string,
  opts: GbifFetchOptions,
  allowShort = false,
): Promise<{ total: number; counts: Map<string, number>; missing: number }> {
  const body = (await getJson(`/occurrence/search?${query}&facet=${facet}&facetLimit=${FACET_LIMIT}&limit=0`, opts)) as {
    count?: unknown;
    facets?: Array<{ field?: string; counts?: Array<{ name?: unknown; count?: unknown }> }>;
  };
  if (typeof body.count !== "number") throw new GbifInconsistent(`${what}: GBIF's answer to the ${facet} facet has no count`);
  const counts = new Map<string, number>();
  for (const c of body.facets?.find((x) => x.field?.toLowerCase() === facet)?.counts ?? []) {
    // A malformed entry is refused, never skipped: skipping lowers the sum, which for the year facet would read as records with no year.
    if (typeof c.name !== "string" || typeof c.count !== "number" || !Number.isInteger(c.count) || c.count < 0) {
      throw new GbifInconsistent(`${what}: the ${facet} facet has a malformed entry (${JSON.stringify(c)})`);
    }
    counts.set(c.name, c.count);
  }
  // A full answer that falls short may be cut off, and its missing records are not "no year": refuse, whatever the facet.
  if (counts.size >= FACET_LIMIT && [...counts.values()].reduce((x, y) => x + y, 0) < body.count) {
    throw new GbifInconsistent(`${what}: the ${facet} facet holds as many values as GBIF returns (${FACET_LIMIT}) and does not add up to ${body.count} records, so some may be cut off`);
  }
  const sum = [...counts.values()].reduce((a, b) => a + b, 0);
  // GBIF's search cannot select the records that have no year (year=null, year=*, isNull=YEAR and year=!* were each ignored or
  // refused, 2026-12-12), so where the caller allows it the shortfall is reported and left unread. More than the count is never right.
  if (sum > body.count || (sum < body.count && !allowShort)) {
    throw new GbifInconsistent(`${what}: the ${facet} counts add up to ${sum} of ${body.count} records, so some have no ${facet}; the dataset cannot be read in slices`);
  }
  return { total: body.count, counts, missing: body.count - sum };
}

const two = (n: number) => String(n).padStart(2, "0");

/**
 * The searches that together hold every record of the query, each under
 * {@link SLICE_MAX}: by year, and a year over the limit by month. Each slice
 * carries the count the facet planned for it. The counts of a level must add up
 * to the level above it, or {@link GbifInconsistent} says some records fall in
 * none (a record with no month). The one exception is the year facet of the whole
 * dataset, which may add up to less than the count: the records with no year
 * cannot be asked for, and are returned as `noYear` (beeline-we1k). A month over the limit is not split
 * further: GBIF's date filter matches only events wholly inside the range, so a
 * multi-day event would fall out of every one-day query; the dataset is refused
 * and the month named (the largest in Oregon's is 8,144).
 */
async function slicesOf(
  query: string,
  what: string,
  opts: GbifFetchOptions,
): Promise<{ slices: Array<{ query: string; what: string; count: number }>; total: number; noYear: number }> {
  const slices: Array<{ query: string; what: string; count: number }> = [];
  const years = await facetCounts(query, "year", what, opts, true);
  for (const [year, yearCount] of [...years.counts].sort()) {
    const yq = `${query}&year=${year}`;
    if (yearCount <= SLICE_MAX) {
      slices.push({ query: yq, what: `${what}, ${year}`, count: yearCount });
      continue;
    }
    const months = await facetCounts(yq, "month", `${what}, ${year}`, opts);
    if (months.total !== yearCount) throw new GbifInconsistent(`${what}, ${year}: GBIF counted ${yearCount} and then ${months.total}`);
    for (const [month, monthCount] of [...months.counts].sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const label = `${year}-${two(Number(month))}`;
      if (monthCount > SLICE_MAX) {
        throw new GbifInconsistent(`${what}, ${label}: ${monthCount} records in one month, more than a slice may hold (${SLICE_MAX}); the read cannot slice finer`);
      }
      slices.push({ query: `${yq}&month=${month}`, what: `${what}, ${label}`, count: monthCount });
    }
  }
  return { slices, total: years.total, noYear: years.missing };
}

/**
 * All the records of a dataset (Oregon's), in slices that keep every offset
 * under GBIF's 10,000-result window, 300 to a page. The slices' records must
 * be as many as the dataset's count less `noYear`, the records with no year,
 * which GBIF's search cannot select and so are not read. A record with no year
 * can never be linked (its day must fall within the sample's), and never had a
 * row, so nothing is lost by leaving it.
 */
export async function fetchDataset(datasetKey: string, opts: GbifFetchOptions = {}): Promise<{ records: GbifRecord[]; requests: number; noYear: number }> {
  const base = `datasetKey=${encodeURIComponent(datasetKey)}`;
  const what = `dataset ${datasetKey}`;
  const { slices, total, noYear } = await slicesOf(base, what, opts);
  const byId = new Map<number, GbifRecord>();
  let requests = 0;
  for (const slice of slices) {
    const r = await searchAll(slice.query, slice.what, opts);
    requests += r.requests;
    // The count the facet planned for the slice must be what the slice held: one record gone from one slice and one added to another keeps the total.
    if (r.count !== slice.count) throw new GbifInconsistent(`${slice.what}: the facet counted ${slice.count} and the slice ${r.count}`);
    for (const rec of r.records) byId.set(rec.gbifId, rec);
  }
  if (byId.size !== total - noYear) {
    throw new GbifInconsistent(`${what}: the slices hold ${byId.size} distinct records of the ${total - noYear} the year counts give (the dataset has ${total})`);
  }
  return { records: [...byId.values()], requests, noYear };
}

/**
 * The records of a dataset that carry one of these catalog numbers, asked 100
 * at a time. A number GBIF has none for adds nothing; a number it holds twice
 * adds both records.
 */
export async function fetchByCatalogNumbers(
  datasetKey: string,
  numbers: readonly string[],
  opts: GbifFetchOptions = {},
): Promise<{ records: GbifRecord[]; requests: number; noYear: number }> {
  const byId = new Map<number, GbifRecord>();
  let requests = 0;
  for (let i = 0; i < numbers.length; i += NUMBERS_PER_REQUEST) {
    const batch = numbers.slice(i, i + NUMBERS_PER_REQUEST);
    const query = `datasetKey=${encodeURIComponent(datasetKey)}&${batch.map((n) => `catalogNumber=${encodeURIComponent(n)}`).join("&")}`;
    const r = await searchAll(query, `dataset ${datasetKey}, numbers ${i + 1} to ${i + batch.length}`, opts);
    requests += r.requests;
    for (const rec of r.records) byId.set(rec.gbifId, rec);
  }
  // Asked for by number, so a record's year is no part of the question.
  return { records: [...byId.values()], requests, noYear: 0 };
}
