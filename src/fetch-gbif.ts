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
 *  - Oregon's dataset (64,927 records) is paged whole, 300 at a time, because
 *    a record is tied to a specimen by its field number and its collector and
 *    day, which a search by number cannot carry.
 *
 * Every answer is checked for being whole before anything is stored from it:
 * the records gathered for one question must be as many, by distinct gbifID,
 * as the count GBIF reported on the first page and again on the last. A short
 * or changing answer throws {@link GbifInconsistent} and nothing is written
 * for that dataset (the deletion guard in src/load-gbif.ts is the second line).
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
  /** Waits; a test replaces it so a back-off costs nothing. */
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
/** The search will not page past this many records (offset plus limit). */
const SEARCH_LIMIT = 100_000;

const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

interface GbifPage {
  count: number;
  endOfRecords: boolean;
  results: Array<Record<string, unknown>>;
}

/** One request, tried again after a pause on a 429 or a server error, and parsed. */
async function getJson(path: string, opts: GbifFetchOptions): Promise<unknown> {
  const f = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? realSleep;
  const attempts = opts.attempts ?? 5;
  for (let attempt = 1; ; attempt++) {
    opts.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(opts.requestTimeoutMs ?? 60_000);
    const res = await f(`${opts.apiBase ?? GBIF_API}${path}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
    });
    if (res.ok) {
      const body = (await res.json()) as unknown;
      if ((opts.requestDelayMs ?? 100) > 0) await sleep(opts.requestDelayMs ?? 100, opts.signal);
      return body;
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= attempts) throw new Error(`GBIF answered ${res.status} to ${path.split("?")[0]}`);
    // Retry-After in seconds where it says; otherwise 2, 4, 8 ... seconds.
    const said = Number(res.headers.get("retry-after"));
    await sleep(Number.isFinite(said) && said > 0 ? Math.min(said, 120) * 1000 : 2 ** attempt * 1000, opts.signal);
  }
}

const text = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
};

const WHOLE_DAY = /^(\d{4}-\d{2}-\d{2})(?![\d])/;

/** The first and last day of a record's collecting event: its year, month and day where it has all three, else its eventDate. */
export function eventDays(r: Record<string, unknown>): { eventStart: string | null; eventEnd: string | null } {
  const { year, month, day } = r;
  if (typeof year === "number" && typeof month === "number" && typeof day === "number") {
    const d = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    // GBIF writes an event that spans days as a range in eventDate and gives no day.
    return { eventStart: d, eventEnd: d };
  }
  const date = text(r.eventDate);
  if (date === null) return { eventStart: null, eventEnd: null };
  const [a, b] = date.split("/");
  const start = WHOLE_DAY.exec(a ?? "")?.[1] ?? null;
  const end = b === undefined ? start : (WHOLE_DAY.exec(b)?.[1] ?? null);
  return start === null || end === null ? { eventStart: null, eventEnd: null } : { eventStart: start, eventEnd: end };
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

/**
 * Every record a search finds, paged until GBIF says it is done, and checked
 * whole: the distinct gbifIDs gathered must equal the count on the first page
 * and on the last (a count that moved means the dataset was recrawled while it
 * was read, and a short gather means records were skipped).
 */
async function searchAll(query: string, what: string, opts: GbifFetchOptions): Promise<{ records: GbifRecord[]; count: number; requests: number }> {
  const byId = new Map<number, GbifRecord>();
  let firstCount: number | null = null;
  let lastCount = 0;
  let requests = 0;
  for (let offset = 0; ; offset += PAGE) {
    if (offset + PAGE > SEARCH_LIMIT) throw new GbifInconsistent(`${what}: more records than GBIF's search will page through (${SEARCH_LIMIT})`);
    const page = asPage(await getJson(`/occurrence/search?${query}&limit=${PAGE}&offset=${offset}`, opts), what);
    requests++;
    firstCount ??= page.count;
    lastCount = page.count;
    for (const r of page.results) {
      const rec = toRecord(r);
      if (rec !== null) byId.set(rec.gbifId, rec);
    }
    if (page.endOfRecords) break;
    if (page.results.length === 0) throw new GbifInconsistent(`${what}: a page with no records before the end`);
  }
  if (firstCount !== lastCount || byId.size !== lastCount) {
    throw new GbifInconsistent(
      `${what}: GBIF counted ${firstCount} on the first page and ${lastCount} on the last, and ${byId.size} distinct records were gathered`,
    );
  }
  return { records: [...byId.values()], count: lastCount, requests };
}

/** All the records of a dataset, 300 at a time (Oregon's). */
export async function fetchDataset(datasetKey: string, opts: GbifFetchOptions = {}): Promise<{ records: GbifRecord[]; requests: number }> {
  const { records, requests } = await searchAll(`datasetKey=${encodeURIComponent(datasetKey)}`, `dataset ${datasetKey}`, opts);
  return { records, requests };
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
): Promise<{ records: GbifRecord[]; requests: number }> {
  const byId = new Map<number, GbifRecord>();
  let requests = 0;
  for (let i = 0; i < numbers.length; i += NUMBERS_PER_REQUEST) {
    const batch = numbers.slice(i, i + NUMBERS_PER_REQUEST);
    const query = `datasetKey=${encodeURIComponent(datasetKey)}&${batch.map((n) => `catalogNumber=${encodeURIComponent(n)}`).join("&")}`;
    const r = await searchAll(query, `dataset ${datasetKey}, numbers ${i + 1} to ${i + batch.length}`, opts);
    requests += r.requests;
    for (const rec of r.records) byId.set(rec.gbifId, rec);
  }
  return { records: [...byId.values()], requests };
}

/**
 * When GBIF last finished crawling the dataset in a way that changed something
 * (a crawl that ended NORMAL; NOT_MODIFIED means the publisher had nothing
 * new), from the registry's record of the dataset's crawls, newest first.
 * Null where it shows none.
 */
export async function lastChangedCrawl(datasetKey: string, opts: GbifFetchOptions = {}): Promise<Date | null> {
  const body = (await getJson(`/dataset/${encodeURIComponent(datasetKey)}/process?limit=50`, opts)) as { results?: Array<Record<string, unknown>> };
  for (const c of body.results ?? []) {
    if (c.finishReason === "NORMAL" && c.processStateOccurrence === "FINISHED" && typeof c.finishedCrawling === "string") {
      const at = new Date(c.finishedCrawling);
      if (!Number.isNaN(at.getTime())) return at;
    }
  }
  return null;
}
