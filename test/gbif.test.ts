import type { DuckDBConnection } from "@duckdb/node-api";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { refreshGbif, buildJobs } from "../src/app/jobs/registry.js";
import {
  GBIF_DATASETS,
  GbifInconsistent,
  NUMBERS_PER_REQUEST,
  PAGE,
  SLICE_MAX,
  eventDays,
  fetchByCatalogNumbers,
  fetchDataset,
  FACET_LIMIT,
  isViaOsac,
  toRecord,
  type GbifDataset,
  type GbifRecord,
} from "../src/fetch-gbif.js";
import { LOST_ALLOWANCE, describeGbif, loadGbifDataset, readGbif } from "../src/load-gbif.js";
import { CURRENT_SEASON, SETTLED_SEASON, createMemoryDb, currentSeasonDate, insertCleanSample, rows } from "./helpers.js";

/**
 * Which specimens GBIF holds (beeline-t1ua). The records are made up, in the
 * shape GBIF's occurrence search answers with (gbifID, occurrenceID,
 * catalogNumber, fieldNumber, recordedBy, eventDate, year, month, day), and a
 * fake `fetch` stands in for api.gbif.org: no test reaches the network.
 */

const WSU = GBIF_DATASETS.find((d) => d.key.startsWith("d4359efd"))!;
const BC = GBIF_DATASETS.find((d) => d.key.startsWith("651fc93e"))!;
const OSAC = GBIF_DATASETS.find((d) => d.key.startsWith("1fa69ff3"))!;

type Raw = Record<string, unknown>;

/**
 * A fake of the GBIF API over some datasets' raw records. It answers the occurrence search with the filters Beeline
 * uses (datasetKey, catalogNumber, year, month, an eventDate range), counts, pages and the year and month facets, and
 * records every address it was asked for and the largest offset, which a read must keep under GBIF's window.
 */
function fakeGbif(data: Record<string, Raw[]>) {
  const asked: Array<{ url: string; agent: string | null }> = [];
  let maxOffset = 0;
  const day = (r: Raw) => (typeof r.year === "number" ? `${r.year}-${String(r.month).padStart(2, "0")}-${String(r.day).padStart(2, "0")}` : null);
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push({ url: String(input), agent: new Headers(init?.headers).get("user-agent") });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (!url.pathname.endsWith("/occurrence/search")) return json({}, 404);
    const q = url.searchParams;
    const numbers = q.getAll("catalogNumber").map((n) => n.toLowerCase());
    const range = q.get("eventDate")?.split(",");
    const all = (data[q.get("datasetKey")!] ?? []).filter(
      (r) =>
        (numbers.length === 0 || numbers.includes(String(r.catalogNumber).toLowerCase())) &&
        (q.get("year") === null || String(r.year) === q.get("year")) &&
        (q.get("month") === null || String(r.month) === q.get("month")) &&
        (range === undefined || (day(r) !== null && day(r)! >= range[0]! && day(r)! <= range[1]!)),
    );
    const limit = Number(q.get("limit"));
    const offset = Number(q.get("offset") ?? 0);
    maxOffset = Math.max(maxOffset, offset);
    const facet = q.get("facet");
    const tally = new Map<string, number>();
    if (facet) for (const r of all) if (r[facet] !== undefined) tally.set(String(r[facet]), (tally.get(String(r[facet])) ?? 0) + 1);
    const facets = facet ? [{ field: facet.toUpperCase(), counts: [...tally].map(([name, count]) => ({ name, count })) }] : [];
    return json({ offset, limit, endOfRecords: offset + limit >= all.length, count: all.length, results: all.slice(offset, offset + limit), facets });
  }) as typeof fetch;
  return { fetchImpl: impl, asked, maxOffset: () => maxOffset };
}

const quick = { requestDelayMs: 0, sleep: async () => {} };

const raw = (gbifID: number, more: Raw = {}): Raw => ({ year: 2025, month: 5, day: 2,
  key: gbifID,
  gbifID: String(gbifID),
  occurrenceID: `occ-${gbifID}`,
  datasetKey: "x",
  ...more,
});

describe("reading GBIF's answers", () => {
  test("a record's day is its year, month and day, else the whole days of its eventDate", () => {
    expect(eventDays({ year: 2025, month: 3, day: 7 })).toEqual({ eventStart: "2025-03-07", eventEnd: "2025-03-07" });
    expect(eventDays({ eventDate: "2025-03-07T10:00:00" })).toEqual({ eventStart: "2025-03-07", eventEnd: "2025-03-07" });
    expect(eventDays({ eventDate: "2025-03-07/2025-03-09" })).toEqual({ eventStart: "2025-03-07", eventEnd: "2025-03-09" });
    // For an interval GBIF sets year, month and day to a midpoint: the interval wins.
    expect(eventDays({ eventDate: "2023-01-13/2023-02-03", year: 2023, month: 1, day: 24 })).toEqual({ eventStart: "2023-01-13", eventEnd: "2023-02-03" });
    // An interval that is not two whole days says nothing to the day, whatever the midpoint says.
    expect(eventDays({ eventDate: "2023-01/2023-02", year: 2023, month: 1, day: 24 })).toEqual({ eventStart: null, eventEnd: null });
    // A month or a year alone is not a day.
    expect(eventDays({ eventDate: "2025-03" })).toEqual({ eventStart: null, eventEnd: null });
    expect(eventDays({ year: 2025, month: 3 })).toEqual({ eventStart: null, eventEnd: null });
    expect(eventDays({})).toEqual({ eventStart: null, eventEnd: null });
  });

  test("a record keeps its numbers and its collector, trimmed, and nothing about names", () => {
    const r = toRecord({
      ...raw(5141278094, { catalogNumber: " WSDA_1 ", fieldNumber: "", recordedBy: "Ada Collector", scientificName: "Apis mellifera", identifiedBy: "Someone", year: 2025, month: 5, day: 2 }),
    });
    expect(r).toEqual({
      gbifId: 5141278094,
      occurrenceId: "occ-5141278094",
      catalogNumber: "WSDA_1",
      fieldNumber: null,
      recordedBy: "Ada Collector",
      eventStart: "2025-05-02",
      eventEnd: "2025-05-02",
    });
    expect(Object.keys(r!).sort()).not.toContain("scientificName");
    expect(toRecord({ gbifID: "abc" })).toBeNull();
  });

  test("numbers are asked 100 at a time, with the dataset, and the request names only Beeline", async () => {
    const numbers = Array.from({ length: 250 }, (_, i) => `WSDA_${i}`);
    const { fetchImpl, asked } = fakeGbif({ [WSU.key]: numbers.map((n, i) => raw(1000 + i, { catalogNumber: n })) });
    const { records, requests } = await fetchByCatalogNumbers(WSU.key, numbers, { ...quick, fetchImpl });
    expect(records).toHaveLength(250);
    expect(requests).toBe(3);
    expect(NUMBERS_PER_REQUEST).toBe(100);
    const first = new URL(asked[0]!.url);
    expect(first.origin + first.pathname).toBe("https://api.gbif.org/v1/occurrence/search");
    expect(first.searchParams.get("datasetKey")).toBe(WSU.key);
    expect(first.searchParams.getAll("catalogNumber")).toHaveLength(100);
    for (const a of asked) expect(a.agent).toBe("Beeline");
  });

  test("a dataset is paged 300 at a time until GBIF says it is done", async () => {
    const data = Array.from({ length: 650 }, (_, i) => raw(i + 1, { fieldNumber: String(i) }));
    const { fetchImpl, asked } = fakeGbif({ [OSAC.key]: data });
    const { records, requests } = await fetchDataset(OSAC.key, { ...quick, fetchImpl });
    expect(PAGE).toBe(300);
    expect(records).toHaveLength(650);
    expect(requests).toBe(3);
    const pages = asked.filter((a) => new URL(a.url).searchParams.get("limit") === "300");
    expect(pages.map((a) => new URL(a.url).searchParams.get("offset"))).toEqual(["0", "300", "600"]);
  });

  /** n records in one month of a year, numbered from `from`. */
  const inMonth = (from: number, n: number, year: number, month: number, day = 1) =>
    Array.from({ length: n }, (_, i) => raw(from + i, { year, month, day, fieldNumber: String(from + i) }));

  test("a year over the slice limit is read by month, and no page starts at or past GBIF's window", async () => {
    const data = [...inMonth(1, 4000, 2019, 5), ...inMonth(10_001, 3000, 2019, 6), ...inMonth(20_001, 2500, 2019, 7), ...inMonth(30_001, 10, 2020, 4)];
    const g = fakeGbif({ [OSAC.key]: data });
    const { records } = await fetchDataset(OSAC.key, { ...quick, fetchImpl: g.fetchImpl });
    expect(records).toHaveLength(9_510);
    expect(SLICE_MAX).toBe(9_000);
    const queries = g.asked.map((a) => new URL(a.url).searchParams);
    expect(queries.some((q) => q.get("year") === "2019" && q.get("month") === "6" && q.get("limit") === "300")).toBe(true);
    expect(queries.some((q) => q.get("year") === "2020" && q.get("month") === null && q.get("limit") === "300")).toBe(true);
    expect(queries.some((q) => q.get("year") === "2019" && q.get("month") === null && q.get("limit") === "300")).toBe(false);
    expect(g.maxOffset()).toBeLessThan(10_000);
  });

  test("a month over the limit refuses the dataset, naming the year and month, and is not split by day", async () => {
    const g = fakeGbif({ [OSAC.key]: [...inMonth(1, 4600, 2019, 7, 4), ...inMonth(10_001, 4600, 2019, 7, 5)] });
    await expect(fetchDataset(OSAC.key, { ...quick, fetchImpl: g.fetchImpl })).rejects.toThrow(/2019-07: 9200 records in one month/);
    expect(g.asked.some((a) => new URL(a.url).searchParams.has("eventDate"))).toBe(false);
  });

  test("a slice that holds other than its facet's count is refused, though the total is unchanged", async () => {
    // One record leaves 2019-05 and another joins 2019-06 after the facets were read: both slices move, the total does not.
    const data = [...inMonth(1, 8_000, 2019, 5), ...inMonth(20_001, 1_500, 2019, 6)];
    const g = fakeGbif({ [OSAC.key]: data });
    let pages = 0;
    const shifting = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).searchParams.get("limit") === "300" && pages++ === 0) {
        const moved = data.shift()!;
        data.push({ ...moved, month: 6 });
      }
      return g.fetchImpl(input, init);
    }) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { ...quick, fetchImpl: shifting })).rejects.toThrow(/2019-05: the facet counted 8000 and the slice 7999/);
  });

  test("a body cut off while it is read is retried like a thrown fetch; JSON that does not parse is not", async () => {
    let calls = 0;
    const good = JSON.stringify({ count: 0, endOfRecords: true, results: [], facets: [{ field: "YEAR", counts: [] }] });
    const cut = (async () => {
      calls++;
      if (calls === 1) return { ok: true, status: 200, headers: new Headers(), json: () => Promise.reject(new TypeError("terminated")) } as unknown as Response;
      return new Response(good, { status: 200 });
    }) as typeof fetch;
    await fetchDataset(OSAC.key, { fetchImpl: cut, ...quick });
    expect(calls).toBe(2);
    let tries = 0;
    const garbled = (async () => (tries++, new Response("<html>bad gateway</html>", { status: 200 }))) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { fetchImpl: garbled, ...quick })).rejects.toBeInstanceOf(SyntaxError);
    expect(tries).toBe(1);
    // A cancelled run is not retried.
    const stop = new AbortController();
    let after = 0;
    const cancelled = (async () => (after++, { ok: true, status: 200, headers: new Headers(), json: async () => (stop.abort(new Error("shutting down")), Promise.reject(new TypeError("aborted"))) }) as unknown as Response) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { fetchImpl: cancelled, signal: stop.signal, ...quick })).rejects.toThrow(/shutting down/);
    expect(after).toBe(1);
  });

  const withoutYear = (ids: number[]) => ids.map((id) => ({ ...raw(id, { fieldNumber: String(id) }), year: undefined, month: undefined, day: undefined }));

  test("records with no year are not read, and are counted: GBIF cannot be asked for them", async () => {
    const g = fakeGbif({ [OSAC.key]: [...inMonth(1, 5, 2019, 5), ...withoutYear([900, 901])] });
    const { records, noYear } = await fetchDataset(OSAC.key, { ...quick, fetchImpl: g.fetchImpl });
    expect(records).toHaveLength(5);
    expect(noYear).toBe(2);
  });

  test("a dataset whose year counts add up to more than its count is refused, saying why", async () => {
    const g = fakeGbif({ [OSAC.key]: inMonth(1, 5, 2019, 5) });
    const lying = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await g.fetchImpl(input, init);
      if (new URL(String(input)).searchParams.get("facet") !== "year") return res;
      const body = (await res.json()) as { count: number };
      return new Response(JSON.stringify({ ...body, count: 4 }), { status: 200 });
    }) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { ...quick, fetchImpl: lying })).rejects.toThrow(/year counts add up to 5 of 4 records/);
  });

  test("a malformed facet entry is refused, not skipped as if its records had no year", async () => {
    const g = fakeGbif({ [OSAC.key]: inMonth(1, 5, 2019, 5) });
    const malformed = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await g.fetchImpl(input, init);
      if (new URL(String(input)).searchParams.get("facet") !== "year") return res;
      const body = (await res.json()) as { facets: Array<{ counts: unknown[] }> };
      body.facets[0]!.counts = [{ name: "2019", count: "5" }];
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { ...quick, fetchImpl: malformed })).rejects.toThrow(/year facet has a malformed entry/);
  });

  test("a full facet answer that falls short is refused: it may be cut off, not records with no year", async () => {
    const g = fakeGbif({ [OSAC.key]: inMonth(1, 5, 2019, 5) });
    const full = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await g.fetchImpl(input, init);
      if (new URL(String(input)).searchParams.get("facet") !== "year") return res;
      const body = (await res.json()) as { count: number; facets: Array<{ counts: unknown[] }> };
      body.facets[0]!.counts = Array.from({ length: FACET_LIMIT }, (_, i) => ({ name: String(1600 + i), count: 1 }));
      body.count = FACET_LIMIT + 1;
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { ...quick, fetchImpl: full })).rejects.toThrow(/holds as many values as GBIF returns \(400\)/);
  });

  test("a no-year remainder is still checked: slices that hold fewer than the year counts give are refused", async () => {
    const data = [...inMonth(1, 5, 2019, 5), ...withoutYear([900])];
    const g = fakeGbif({ [OSAC.key]: data });
    let pages = 0;
    const shifting = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).searchParams.get("limit") === "300" && pages++ === 0) data.shift();
      return g.fetchImpl(input, init);
    }) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { ...quick, fetchImpl: shifting })).rejects.toThrow(/the facet counted 5 and the slice 4/);
  });

  test("a year whose months do not add up to it is refused", async () => {
    const noMonth = Array.from({ length: 5 }, (_, i) => ({ ...raw(800 + i, { year: 2019 }), month: undefined, day: undefined }));
    const g = fakeGbif({ [OSAC.key]: [...inMonth(1, 9_000, 2019, 5), ...noMonth] });
    await expect(fetchDataset(OSAC.key, { ...quick, fetchImpl: g.fetchImpl })).rejects.toThrow(/month counts add up/);
  });

  test("a thrown request (a reset connection, a timeout) is waited out and asked again, unless the run was stopped", async () => {
    let calls = 0;
    const waits: number[] = [];
    const ok = { count: 0, endOfRecords: true, results: [], facets: [{ field: "YEAR", counts: [] }] };
    const flaky = (async () => {
      if (++calls <= 2) throw new TypeError("fetch failed");
      return new Response(JSON.stringify(ok), { status: 200 });
    }) as typeof fetch;
    await fetchDataset(OSAC.key, { fetchImpl: flaky, requestDelayMs: 0, sleep: async (ms) => void waits.push(ms) });
    expect(calls).toBe(3);
    expect(waits).toEqual([2000, 4000]);
    // Out of attempts: the last error is the one thrown.
    calls = -10;
    await expect(fetchDataset(OSAC.key, { fetchImpl: flaky, attempts: 2, ...quick })).rejects.toThrow(/fetch failed/);
    // Stopped: not tried again.
    const stop = new AbortController();
    let after = 0;
    const stopped = (async () => (after++, stop.abort(new Error("shutting down")), Promise.reject(new TypeError("aborted")))) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { fetchImpl: stopped, signal: stop.signal, ...quick })).rejects.toThrow(/shutting down/);
    expect(after).toBe(1);
  });

  test("a back-off or courtesy delay that ends normally leaves no listener on the run's signal", async () => {
    const stop = new AbortController();
    const add = vi.spyOn(stop.signal, "addEventListener");
    const remove = vi.spyOn(stop.signal, "removeEventListener");
    const { fetchImpl } = fakeGbif({ [OSAC.key]: [raw(1)] });
    await fetchDataset(OSAC.key, { fetchImpl, requestDelayMs: 1, signal: stop.signal });
    const added = add.mock.calls.filter((c) => c[0] === "abort").length;
    expect(added).toBeGreaterThan(0);
    expect(remove.mock.calls.filter((c) => c[0] === "abort")).toHaveLength(added);
  });

  test("a 429 is waited out, by the time GBIF names, and then asked again", async () => {
    let calls = 0;
    const waits: number[] = [];
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "7" } });
      return new Response(JSON.stringify({ count: 0, endOfRecords: true, results: [] }), { status: 200 });
    }) as typeof fetch;
    await fetchDataset(OSAC.key, { fetchImpl, requestDelayMs: 0, sleep: async (ms) => void waits.push(ms) });
    expect(calls).toBe(2);
    expect(waits).toEqual([7000]);
  });

  test("a request that keeps failing is given up after the allowed attempts", async () => {
    let calls = 0;
    const fetchImpl = (async () => (calls++, new Response("", { status: 503 }))) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { fetchImpl, attempts: 3, ...quick })).rejects.toThrow(/answered 503/);
    expect(calls).toBe(3);
  });

  test("a short answer is refused: fewer distinct records than GBIF counted", async () => {
    // Counts 5, returns 4 and says it is done.
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ count: 5, endOfRecords: true, results: [1, 2, 3, 4].map((i) => raw(i)) }), { status: 200 })) as typeof fetch;
    await expect(fetchByCatalogNumbers(WSU.key, ["WSDA_1"], { fetchImpl, ...quick })).rejects.toBeInstanceOf(GbifInconsistent);
  });

  test("a count that moves partway through a slice is refused, even one that moves and moves back", async () => {
    let page = 0;
    const counts = [PAGE * 3, PAGE * 3 + 40, PAGE * 3];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.searchParams.get("facet") === "year") {
        return new Response(JSON.stringify({ count: PAGE * 3, endOfRecords: false, results: [], facets: [{ field: "YEAR", counts: [{ name: "2019", count: PAGE * 3 }] }] }), { status: 200 });
      }
      const n = page++;
      const results = Array.from({ length: PAGE }, (_, i) => raw(n * 1000 + i));
      return new Response(JSON.stringify({ count: counts[n], endOfRecords: n === 2, results }), { status: 200 });
    }) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { fetchImpl, ...quick })).rejects.toThrow(/counted 900 on the first page and 940 at offset 300/);
  });

  test("Oregon's records come through OSAC and the others do not", () => {
    expect(isViaOsac(OSAC.key)).toBe(true);
    expect(isViaOsac(WSU.key)).toBe(false);
    expect(isViaOsac("not-a-dataset")).toBe(false);
  });
});

let conn: DuckDBConnection;
beforeEach(async () => {
  ({ conn } = await createMemoryDb());
  await conn.run(`INSERT INTO person (display_name, given_name, family_name) VALUES ('Ada Collector', 'Ada', 'Collector')`);
});

const rec = (gbifId: number, more: Partial<GbifRecord> = {}): GbifRecord => ({
  gbifId,
  occurrenceId: `occ-${gbifId}`,
  catalogNumber: null,
  fieldNumber: null,
  recordedBy: null,
  eventStart: null,
  eventEnd: null,
  ...more,
});

/** A specimen of its own sample, in Ecdysis under the catalog number where one is given. */
async function specimen(opts: { field?: string | null; catalog?: string; recordId?: string | null; year?: number; collector?: number; from?: string; to?: string } = {}): Promise<number> {
  const year = opts.year ?? CURRENT_SEASON;
  const day = `DATE '${year}-07-14'`;
  const sample = await insertCleanSample(conn, {
    sample_number: `'S${Math.random()}'`,
    specimen_count: "1",
    date_start: opts.from ? `DATE '${opts.from}'` : day,
    date_end: opts.to ? `DATE '${opts.to}'` : day,
    ...(opts.collector === undefined ? {} : { collector_id: String(opts.collector) }),
  });
  const [[id]] = (await rows(
    conn,
    `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, ${opts.field === undefined || opts.field === null ? "NULL" : `'${opts.field}'`}) RETURNING entity_id`,
  )) as [[number]];
  if (opts.catalog !== undefined) {
    await conn.run(
      `INSERT INTO specimen_catalog_number (specimen_id, catalog_number, occurrence_id) VALUES (${id}, '${opts.catalog}', ${opts.recordId === null ? "NULL" : `'${opts.recordId ?? `rid-${id}`}'`})`,
    );
  }
  return id;
}

const stored = (key: string) =>
  rows(conn, `SELECT CAST(gbif_id AS DOUBLE), specimen_id, occurrence_id, matched_value FROM specimen_gbif_occurrence WHERE dataset_key = '${key}' ORDER BY gbif_id`);

const load = (dataset: GbifDataset, records: GbifRecord[], more = {}) => loadGbifDataset(conn, dataset, records, { now: new Date("2026-12-14T08:00:00Z"), ...more });

describe("tying Washington's and British Columbia's records to specimens by catalog number", () => {
  test("a record whose catalog number and occurrenceID agree with Ecdysis's is stored, whatever the case of the number", async () => {
    const a = await specimen({ catalog: "WSDA_100", recordId: "uuid-a" });
    const b = await specimen({ catalog: "WSDA_101", recordId: "uuid-b" });
    const r = await load(WSU, [
      rec(11, { catalogNumber: "WSDA_100", occurrenceId: "uuid-a" }),
      rec(12, { catalogNumber: "wsda_101", occurrenceId: "UUID-B" }),
    ]);
    expect(r.kept).toBe(2);
    expect(await stored(WSU.key)).toEqual([
      [11, a, "uuid-a", "WSDA_100"],
      [12, b, "UUID-B", "wsda_101"],
    ]);
    expect(r.specimens).toEqual({ active: 2, settled: 0 });
  });

  test("a record is held when its occurrenceID is not the recordID Ecdysis gave, or Ecdysis gave none", async () => {
    await specimen({ catalog: "WSDA_200", recordId: "uuid-a" });
    await specimen({ catalog: "WSDA_201", recordId: null });
    const r = await load(WSU, [rec(21, { catalogNumber: "WSDA_200", occurrenceId: "another-uuid" }), rec(22, { catalogNumber: "WSDA_201", occurrenceId: "x" })]);
    expect(r.held).toEqual({ occurrence_disagrees: 2 });
    expect(await stored(WSU.key)).toEqual([]);
  });

  test("a number no specimen has, no number at all, and a number two specimens share are held", async () => {
    const a = await specimen({ catalog: "WSDA_300", recordId: "u1" });
    const b = await specimen({ catalog: "wsda_300", recordId: "u2" });
    expect(a).not.toBe(b);
    const r = await load(WSU, [
      rec(31, { catalogNumber: "WSDA_999", occurrenceId: "u3" }),
      rec(32, { catalogNumber: null }),
      rec(33, { catalogNumber: "WSDA_300", occurrenceId: "u1" }),
    ]);
    expect(r.held).toEqual({ no_specimen: 1, no_number: 1, ambiguous_number: 1 });
  });

  test("British Columbia's is matched on the catalog number alone: its occurrenceID may change", async () => {
    const id = await specimen({ catalog: "BCBA_25030353", recordId: "symbiota-uuid" });
    await load(BC, [rec(41, { catalogNumber: "BCBA_25030353", occurrenceId: "BCBA_25030353" })]);
    expect(await stored(BC.key)).toEqual([[41, id, "BCBA_25030353", "BCBA_25030353"]]);
    // The collection switches its occurrenceIDs, and GBIF renumbers every record: the specimen keeps a row.
    const r = await load(BC, [rec(9041, { catalogNumber: "BCBA_25030353", occurrenceId: "symbiota-uuid" })]);
    expect(r).toMatchObject({ added: 1, removed: 1, refused: null });
    expect(await stored(BC.key)).toEqual([[9041, id, "symbiota-uuid", "BCBA_25030353"]]);
  });

  test("a number is looked for only among its own program's: a Washington record does not take a British Columbia specimen", async () => {
    await specimen({ catalog: "BCBA_1", recordId: "u" });
    const r = await load(WSU, [rec(51, { catalogNumber: "BCBA_1", occurrenceId: "u" })]);
    expect(r.held).toEqual({ no_specimen: 1 });
  });

  test("a specimen GBIF publishes twice has two rows", async () => {
    const id = await specimen({ catalog: "WSDA_400", recordId: "u" });
    await load(WSU, [rec(61, { catalogNumber: "WSDA_400", occurrenceId: "u" }), rec(62, { catalogNumber: "WSDA_400", occurrenceId: "u" })]);
    expect(await stored(WSU.key)).toEqual([
      [61, id, "u", "WSDA_400"],
      [62, id, "u", "WSDA_400"],
    ]);
  });
});

describe("tying Oregon's records to specimens by field number", () => {
  const day = currentSeasonDate(7, 14);
  /** A record that agrees with a specimen made by `specimen({ field })`: its collector and day. */
  const good = (gbifId: number, field: string, more: Partial<GbifRecord> = {}) =>
    rec(gbifId, { fieldNumber: field, recordedBy: "Ada Collector", eventStart: day, eventEnd: day, ...more });

  test("a record is stored when its number is one specimen's and its collector and day are that specimen's sample's", async () => {
    const id = await specimen({ field: "26000001" });
    const r = await load(OSAC, [good(71, "26000001", { occurrenceId: "https://osac.oregonstate.edu/OBS/OBA_26000001" })]);
    expect(r).toMatchObject({ kept: 1, held: {} });
    expect(await stored(OSAC.key)).toEqual([[71, id, "https://osac.oregonstate.edu/OBS/OBA_26000001", "26000001"]]);
  });

  test("each doubt holds a record, the first one that applies being its reason", async () => {
    await specimen({ field: "26000010" }); // for the collector and the date to disagree about
    await specimen({ field: "26000012" });
    await specimen({ field: "26000013" });
    await specimen({ field: "26000014" });
    await specimen({ field: "26000014" }); // two specimens with one number
    const r = await load(OSAC, [
      rec(81), // no field number
      good(82, "26000099"), // no specimen has it
      good(83, "26000014"), // several do
      good(86, "26000012", { recordedBy: null }), // no collector
      good(87, "26000013", { eventStart: null, eventEnd: null }), // no whole day
      good(88, "26000010", { recordedBy: "Zed Stranger" }), // somebody else
      good(89, "26000010", { eventStart: `${SETTLED_SEASON}-06-01`, eventEnd: `${SETTLED_SEASON}-06-01` }), // another year
    ]);
    expect(r.held).toEqual({ no_number: 1, no_specimen: 1, ambiguous_number: 1, number_unconfirmed: 2, collector_disagrees: 1, date_disagrees: 1 });
    expect(r.kept).toBe(0);
  });

  test("a specimen OSAC publishes twice gets a row for each record that passes the checks: presence, not determinations", async () => {
    const id = await specimen({ field: "26000011" });
    const r = await load(OSAC, [good(84, "26000011", { occurrenceId: "a" }), good(85, "26000011", { occurrenceId: "b" }), good(86, "26000011", { recordedBy: "Zed Stranger" })]);
    expect(r.held).toEqual({ collector_disagrees: 1 });
    expect(await stored(OSAC.key)).toEqual([
      [84, id, "a", "26000011"],
      [85, id, "b", "26000011"],
    ]);
  });

  test("a range of days inside the sample's is taken, and one that overhangs either end is held", async () => {
    const y = CURRENT_SEASON;
    await specimen({ field: "26000050", from: `${y}-07-10`, to: `${y}-07-20` });
    await specimen({ field: "26000051", from: `${y}-07-10`, to: `${y}-07-20` });
    await specimen({ field: "26000052", from: `${y}-07-10`, to: `${y}-07-20` });
    await specimen({ field: "26000053", from: `${y}-07-10`, to: `${y}-07-20` });
    const r = await load(OSAC, [
      good(1, "26000050", { eventStart: `${y}-07-12`, eventEnd: `${y}-07-15` }), // inside
      good(2, "26000051", { eventStart: `${y}-07-10`, eventEnd: `${y}-07-20` }), // exactly the sample's
      good(3, "26000052", { eventStart: `${y}-07-18`, eventEnd: `${y}-07-25` }), // overhangs the end
      good(4, "26000053", { eventStart: `${y}-07-05`, eventEnd: `${y}-07-12` }), // overhangs the start
    ]);
    expect(r.kept).toBe(2);
    expect(r.held).toEqual({ date_disagrees: 2 });
  });

  test("an eventDate interval that overhangs a one-day sample is held, though GBIF's midpoint day is the sample's day", async () => {
    const y = CURRENT_SEASON;
    await specimen({ field: "26000060" }); // collected on the 14th of July
    const r = toRecord({
      gbifID: "70",
      fieldNumber: "26000060",
      recordedBy: "Ada Collector",
      eventDate: `${y}-07-01/${y}-07-27`,
      year: y,
      month: 7,
      day: 14,
    })!;
    expect(r).toMatchObject({ eventStart: `${y}-07-01`, eventEnd: `${y}-07-27` });
    expect((await load(OSAC, [r])).held).toEqual({ date_disagrees: 1 });
  });

  describe("the collector check, as the removed OSAC loader made it", () => {
    // Ported from `git show 82d2c1ed:test/load-archive.test.ts`, with the person added for each case.
    const person = async (display: string, given: string | null, family: string | null) =>
      Number(
        ((await rows(
          conn,
          `INSERT INTO person (display_name, given_name, family_name) VALUES ('${display.replaceAll("'", "''")}', ${given === null ? "NULL" : `'${given.replaceAll("'", "''")}'`}, ${family === null ? "NULL" : `'${family.replaceAll("'", "''")}'`}) RETURNING entity_id`,
        )) as [[number]])[0][0],
      );
    /** Whether a record by `recordedBy` is taken as the collection of a sample by `collector`. */
    const takes = async (collector: number, recordedBy: string) => {
      const field = `2699${Math.floor(Math.random() * 1e6)}`;
      await specimen({ field, collector });
      return (await load(OSAC, [good(Math.floor(Math.random() * 1e9) + 1, field, { recordedBy })], { dryRun: true })).kept === 1;
    };

    test("a given name must agree, in its first three letters or its initial; the family name alone and a pipe or a semicolon are read", async () => {
      const ada = await person("Ada Collector", "Ada", "Collector");
      expect(await takes(ada, "Ada Collector")).toBe(true);
      expect(await takes(ada, "Someone Else | Ada Collector")).toBe(true);
      expect(await takes(ada, "A. Collector")).toBe(true); // a bare initial that matches
      expect(await takes(ada, "Someone Else; Adaline Collector")).toBe(true); // a short form, after a semicolon
      expect(await takes(ada, "Collector")).toBe(true); // the family name alone
      expect(await takes(ada, "Bea Collector")).toBe(false); // same family name, another given name
      expect(await takes(ada, "Amy Collector")).toBe(false); // the same first letter confirms nothing
      expect(await takes(ada, "Someone Else")).toBe(false);
    });

    test("John Smith does not confirm a sample of Jane Smith's", async () => {
      const jane = await person("Jane Smith", "Jane", "Smith");
      expect(await takes(jane, "Jane Smith")).toBe(true);
      expect(await takes(jane, "John Smith")).toBe(false);
      expect(await takes(jane, "Jan Smith")).toBe(true); // three letters agree
      // An initial with stray punctuation standing apart (curly quotes) is still the initial.
      expect(await takes(jane, "J. Smith")).toBe(true);
      expect(await takes(jane, "\u201CJ.\u201D Smith")).toBe(true);
      expect(await takes(jane, "K. Smith")).toBe(false);
    });

    test("punctuation does not matter: O'Loughlin and OLoughlin are one", async () => {
      const pat = await person("Pat O'Loughlin", "Pat", "O'Loughlin");
      expect(await takes(pat, "Pat OLoughlin")).toBe(true);
      expect(await takes(pat, "Pat O'Loughlin")).toBe(true);
    });

    test("an accented letter is kept, not dropped (the removed loader folded to A-Z only)", async () => {
      const jose = await person("José Peña", "José", "Peña");
      expect(await takes(jose, "José Peña")).toBe(true);
      // Dropping accents would have turned both into "jos Pea" and "jose pena" alike; these are different names.
      expect(await takes(jose, "Jose Pena")).toBe(false);
    });

    test("two names that fold to nothing are not the same name", async () => {
      const odd = await person("???", null, null);
      expect(await takes(odd, "!!!")).toBe(false);
    });
  });

  test("it is not scoped to Oregon's program: a specimen of any program takes the record", async () => {
    const id = await specimen({ field: "26000030" });
    const [[program]] = (await rows(conn, `SELECT code FROM program WHERE code = 'WaBA'`)) as [[string]];
    expect(program).toBe("WaBA");
    await conn.run(
      `INSERT INTO sample_atlas (sample_id, atlas_id) SELECT sample_id, (SELECT entity_id FROM program WHERE code = 'WaBA') FROM specimen WHERE entity_id = ${id}`,
    );
    expect((await load(OSAC, [good(95, "26000030")])).kept).toBe(1);
  });

  test("a specimen's season splits the counts: active against settled", async () => {
    await specimen({ field: "26000040" });
    await specimen({ field: "26000041", year: SETTLED_SEASON });
    const r = await load(OSAC, [
      good(96, "26000040"),
      good(97, "26000041", { eventStart: `${SETTLED_SEASON}-07-14`, eventEnd: `${SETTLED_SEASON}-07-14` }),
    ]);
    expect(r.specimens).toEqual({ active: 1, settled: 1 });
    expect(describeGbif([{ dataset: OSAC, kind: "read", result: r, requests: 1, noYear: 0 }])).toContain("1 in active seasons and 1 in settled ones");
  });
});

describe("the guard against deleting what a bad answer would delete", () => {
  /** A hundred Washington specimens with a row each. */
  async function hundred(): Promise<GbifRecord[]> {
    const records: GbifRecord[] = [];
    for (let i = 0; i < 100; i++) {
      await specimen({ catalog: `WSDA_${i}`, recordId: `u${i}` });
      records.push(rec(1000 + i, { catalogNumber: `WSDA_${i}`, occurrenceId: `u${i}` }));
    }
    expect((await load(WSU, records)).kept).toBe(100);
    return records;
  }

  test("a short answer that would leave too many specimens with no row is refused, and nothing is written", async () => {
    const records = await hundred();
    const before = await stored(WSU.key);
    const r = await load(WSU, records.slice(0, 100 - (LOST_ALLOWANCE + 1)));
    expect(r.refused).toMatch(/would be left with no GBIF row/);
    expect(r.removed).toBe(LOST_ALLOWANCE + 1);
    expect(await stored(WSU.key)).toEqual(before);
  });

  test("a loss within the allowance is applied: records GBIF has withdrawn go", async () => {
    const records = await hundred();
    const r = await load(WSU, records.slice(0, 100 - LOST_ALLOWANCE));
    expect(r).toMatchObject({ removed: LOST_ALLOWANCE, refused: null });
    expect(await stored(WSU.key)).toHaveLength(100 - LOST_ALLOWANCE);
  });

  test("numbers that move to other specimens count as losses: 21 specimens left with no row is refused though no record went", async () => {
    const records = await hundred();
    const before = await stored(WSU.key);
    // Every record still exists, but the first 21 now name the number (and recordID) of the specimen 21 places on.
    const moved = records.map((x, i) => (i < 21 ? { ...x, catalogNumber: `WSDA_${i + 21}`, occurrenceId: `u${i + 21}` } : x));
    const r = await load(WSU, moved);
    expect(r).toMatchObject({ removed: 0, refusedKind: "loss" });
    expect(r.refused).toMatch(/21 specimens would be left/);
    expect(await stored(WSU.key)).toEqual(before);
  });

  test("a refused loss is let through by acceptLoss, and only that", async () => {
    const records = await hundred();
    const short = records.slice(0, 100 - (LOST_ALLOWANCE + 1));
    expect((await load(WSU, short, { acceptLoss: true }))).toMatchObject({ refused: null, removed: LOST_ALLOWANCE + 1 });
    expect(await stored(WSU.key)).toHaveLength(100 - (LOST_ALLOWANCE + 1));
  });

  test("the summary lists the first few removed rows by gbifID and number, and a refusal names the job that accepts the loss", async () => {
    const records = await hundred();
    const outcome = (result: Awaited<ReturnType<typeof load>>) => [{ dataset: WSU, kind: "read" as const, result, requests: 1, noYear: 0 }];
    const refused = await load(WSU, records.slice(0, 100 - (LOST_ALLOWANCE + 1)));
    expect(describeGbif(outcome(refused))).toMatch(/REFUSED.*first removed: gbifID 1079 \(WSDA_79\); gbifID 1080 \(WSDA_80\)/);
    expect(describeGbif(outcome(refused))).toContain("run the gbif-accept-loss job on /jobs");
    const accepted = await load(WSU, records.slice(0, 100 - (LOST_ALLOWANCE + 1)), { acceptLoss: true });
    const text = describeGbif(outcome(accepted));
    expect(text).toMatch(/21 removed \(first removed: (gbifID 10\d\d \(WSDA_\d+\)(; )?){5}\)/);
    expect(text).not.toContain("gbif-accept-loss");
  });

  test("a changed-numbers refusal is not offered the accept-loss job", async () => {
    const outcome = [{ dataset: WSU, kind: "read" as const, result: { ...(await load(WSU, [])), refused: "Beeline's catalog numbers changed", refusedKind: "changed" as const }, requests: 1, noYear: 0 }];
    expect(describeGbif(outcome)).not.toContain("gbif-accept-loss");
  });

  test("a refused run and a dry run write nothing, in either table", async () => {
    const records = await hundred();
    const snapshot = () => rows(conn, `SELECT CAST(gbif_id AS DOUBLE), specimen_id, occurrence_id, matched_value, CAST(first_seen_at AS VARCHAR) FROM specimen_gbif_occurrence ORDER BY 1`);
    const before = await snapshot();
    const dry = await load(WSU, records.slice(0, 50).map((x) => ({ ...x, gbifId: x.gbifId + 1_000_000 })), { dryRun: true, acceptLoss: true });
    expect(dry).toMatchObject({ added: 50, removed: 100 });
    expect(await snapshot()).toEqual(before);
    expect((await load(WSU, records.slice(0, 10))).refused).not.toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  test("temporary tables are dropped when a load ends", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })]);
    expect(await rows(conn, `SELECT count(*) FROM duckdb_tables() WHERE temporary AND table_name LIKE 'gb\\_%' ESCAPE '\\'`)).toEqual([[0n]]);
  });

  test("numbers that changed while GBIF was being read refuse the dataset, and acceptLoss does not let that through", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const asked = ["WSDA_1"];
    // The Ecdysis load numbers another specimen after the numbers were read and before the load.
    await specimen({ catalog: "WSDA_2", recordId: "w" });
    const records = [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" }), rec(2, { catalogNumber: "WSDA_2", occurrenceId: "w" })];
    const r = await load(WSU, records, { askedNumbers: asked, acceptLoss: true });
    expect(r).toMatchObject({ refusedKind: "changed" });
    expect(r.refused).toMatch(/changed while GBIF was being read/);
    expect(await stored(WSU.key)).toEqual([]);
    // The same numbers, differing only in case, are the same numbers.
    expect((await load(WSU, records, { askedNumbers: ["wsda_1", "WSDA_2"] })).refused).toBeNull();
  });

  test("the summary says which specimens lost their link by season even where no gbifID was removed", async () => {
    const a = await specimen({ catalog: "WSDA_1", recordId: "u1" });
    await specimen({ catalog: "WSDA_2", recordId: "u2" });
    await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u1" }), rec(2, { catalogNumber: "WSDA_2", occurrenceId: "u2" })]);
    // Record 1 now names the second specimen's number: the first specimen has no link, and no gbifID went.
    const r = await load(WSU, [rec(1, { catalogNumber: "WSDA_2", occurrenceId: "u2" }), rec(2, { catalogNumber: "WSDA_2", occurrenceId: "u2" })]);
    expect(r).toMatchObject({ removed: 0, specimensLost: { active: 1, settled: 0 } });
    expect(a).toBeGreaterThan(0);
    expect(describeGbif([{ dataset: WSU, kind: "read", result: r, requests: 1, noYear: 0 }])).toContain("leaving 1 in active seasons and 0 in settled ones with no row");
  });

  test("an empty answer is refused even where few specimens had a row", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })]);
    const r = await load(WSU, []);
    expect(r.refused).toMatch(/no records/);
    expect(await stored(WSU.key)).toHaveLength(1);
  });

  test("a wholesale renumbering of gbifIDs passes, because every specimen still has a row", async () => {
    const records = await hundred();
    const r = await load(WSU, records.map((x) => ({ ...x, gbifId: x.gbifId + 5_000_000_000 })));
    expect(r).toMatchObject({ added: 100, removed: 100, refused: null });
    expect(r.specimensLost).toEqual({ active: 0, settled: 0 });
    const after = await stored(WSU.key);
    expect(after).toHaveLength(100);
    expect(after[0]![0]).toBe(5_000_001_000);
  });

  test("a dry run says what it would write and writes nothing", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const r = await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })], { dryRun: true });
    expect(r).toMatchObject({ added: 1, refused: null });
    expect(await stored(WSU.key)).toEqual([]);
  });

  test("a run that changes nothing writes nothing: the first time a record was seen stays", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const records = [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })];
    await load(WSU, records, { now: new Date("2026-12-01T00:00:00Z") });
    const r = await load(WSU, records, { now: new Date("2026-12-14T00:00:00Z") });
    expect(r).toMatchObject({ added: 0, changed: 0, removed: 0 });
    expect(await rows(conn, `SELECT CAST(first_seen_at AS VARCHAR) FROM specimen_gbif_occurrence`)).toEqual([["2026-12-01 00:00:00"]]);
  });

  test("a record moved to another specimen is changed in place", async () => {
    const a = await specimen({ catalog: "WSDA_1", recordId: "u" });
    const b = await specimen({ catalog: "WSDA_2", recordId: "u" });
    await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })]);
    const r = await load(WSU, [rec(1, { catalogNumber: "WSDA_2", occurrenceId: "u" })]);
    expect(r).toMatchObject({ added: 0, changed: 1, removed: 0 });
    expect(await stored(WSU.key)).toEqual([[1, b, "u", "WSDA_2"]]);
    expect(a).not.toBe(b);
  });

  test("another dataset's rows are never touched by a read", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    await specimen({ catalog: "BCBA_1", recordId: "v" });
    await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })]);
    await load(BC, [rec(2, { catalogNumber: "BCBA_1", occurrenceId: "v" })]);
    await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })]);
    expect(await stored(BC.key)).toHaveLength(1);
  });
});

describe("reading the datasets", () => {
  test("every run reads every dataset: a second read asks for the records again", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const { fetchImpl, asked } = fakeGbif({ [WSU.key]: [raw(1, { catalogNumber: "WSDA_1", occurrenceID: "u" })] });
    const opts = { ...quick, fetchImpl, datasets: [WSU] };
    expect((await readGbif(conn, opts))[0]).toMatchObject({ kind: "read" });
    const first = asked.length;
    expect((await readGbif(conn, opts))[0]).toMatchObject({ kind: "read" });
    expect(asked.length).toBe(first * 2);
    expect(await stored(WSU.key)).toHaveLength(1);
  });

  test("a dataset with nothing to ask about and nothing stored is not fetched at all", async () => {
    const { fetchImpl, asked } = fakeGbif({});
    const [o] = await readGbif(conn, { ...quick, fetchImpl, datasets: [WSU] });
    expect(o).toMatchObject({ kind: "skipped" });
    expect(asked).toEqual([]);
  });

  test("a dataset with no numbers locally but links stored goes through the guard, and is refused, not skipped", async () => {
    const id = await specimen({ catalog: "WSDA_1", recordId: "u" });
    await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })]);
    await conn.run(`DELETE FROM specimen_catalog_number WHERE specimen_id = ${id}`);
    const { fetchImpl, asked } = fakeGbif({});
    const [o] = await readGbif(conn, { ...quick, fetchImpl, datasets: [WSU] });
    expect(o).toMatchObject({ kind: "read", result: { refusedKind: "loss" } });
    expect(asked).toEqual([]);
    expect(await stored(WSU.key)).toHaveLength(1);
  });

  test("numbers that change during the fetch refuse the dataset for this run, and its links stay", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    await load(WSU, [rec(1, { catalogNumber: "WSDA_1", occurrenceId: "u" })]);
    const base = fakeGbif({ [WSU.key]: [raw(1, { catalogNumber: "WSDA_1", occurrenceID: "u" }), raw(2, { catalogNumber: "WSDA_2", occurrenceID: "w" })] });
    const racing = (async (input: string | URL | Request, init?: RequestInit) => {
      await specimen({ catalog: "WSDA_2", recordId: "w" }); // the nightly Ecdysis load, mid-read
      return base.fetchImpl(input, init);
    }) as typeof fetch;
    const [o] = await readGbif(conn, { ...quick, fetchImpl: racing, datasets: [WSU] });
    expect(o).toMatchObject({ kind: "read", result: { refusedKind: "changed" } });
    expect(await stored(WSU.key)).toHaveLength(1);
  });

  test("a dataset that fails does not stop the others, and a refused answer is trouble", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    await specimen({ catalog: "BCBA_1", recordId: "v" });
    const base = fakeGbif({ [BC.key]: [raw(2, { catalogNumber: "BCBA_1", occurrenceID: "v" })] });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes(WSU.key) && String(input).includes("occurrence/search")
        ? new Response("", { status: 500 })
        : base.fetchImpl(input, init)) as typeof fetch;
    const outcomes = await readGbif(conn, { ...quick, attempts: 1, fetchImpl, datasets: [WSU, BC] });
    expect(outcomes.map((o) => o.kind)).toEqual(["failed", "read"]);
    expect(await stored(BC.key)).toHaveLength(1);
    expect(describeGbif(outcomes)).toMatch(/failed \(GBIF answered 500.*nothing written for it/);
  });

  test("a shutdown during the last dataset is rethrown after the read returns, not reported as a clean run", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const stop = new AbortController();
    const base = fakeGbif({ [WSU.key]: [raw(1, { catalogNumber: "WSDA_1", occurrenceID: "u" })] });
    const stopping = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await base.fetchImpl(input, init);
      stop.abort(new Error("shutting down")); // after the only request, before the load
      return res;
    }) as typeof fetch;
    await expect(readGbif(conn, { ...quick, fetchImpl: stopping, datasets: [WSU], signal: stop.signal })).rejects.toThrow(/shutting down/);
  });
});

describe("the weekly job", () => {
  test("is on the schedule, once a week, by night, and not in the 3am slot", () => {
    const job = buildJobs({} as never).find((j) => j.name === "gbif")!;
    expect(job.schedule).toEqual({ kind: "weeklyLA", weekday: 3, hour: 0 });
    expect(job.window).toBe("night");
  });

  test("never fails the night: a failed fetch is reported, the step is marked failed, and nothing is thrown", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const fetchImpl = (async () => new Response("", { status: 500 })) as typeof fetch;
    let failed = 0;
    const detail = await refreshGbif(conn, { ...quick, attempts: 1, fetchImpl, datasets: [WSU], onFailure: () => failed++ });
    expect(failed).toBe(1);
    expect(detail).toMatch(/failed/);
  });

  test("a clean read leaves the step unmarked, and says what each dataset came to", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const { fetchImpl } = fakeGbif({ [WSU.key]: [raw(1, { catalogNumber: "WSDA_1", occurrenceID: "u" })] });
    let failed = 0;
    const detail = await refreshGbif(conn, { ...quick, fetchImpl, datasets: [WSU], onFailure: () => failed++ });
    expect(failed).toBe(0);
    expect(detail).toContain(WSU.label);
    expect(detail).toContain("1 added");
  });

  test("stops at its own deadline and says so, with one failure; a dataset already committed keeps its rows", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    await specimen({ catalog: "BCBA_1", recordId: "v" });
    const base = fakeGbif({ [WSU.key]: [raw(1, { catalogNumber: "WSDA_1", occurrenceID: "u" })] });
    // Washington's answers at once; British Columbia's never does.
    const hangs = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes(BC.key)
        ? new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))
        : base.fetchImpl(input, init)) as typeof fetch;
    let failed = 0;
    const detail = await refreshGbif(conn, { ...quick, fetchImpl: hangs, datasets: [WSU, BC], deadlineMs: 1500, onFailure: () => failed++ });
    expect(detail).toMatch(/^GBIF read stopped after \d+ minutes; what was written stays/);
    expect(failed).toBe(1);
    expect(await stored(WSU.key)).toHaveLength(1);
    expect(await stored(BC.key)).toEqual([]);
  });

  test("a shutdown is rethrown, not reported", async () => {
    const stop = new AbortController();
    stop.abort(new Error("shutting down"));
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    await expect(refreshGbif(conn, { ...quick, datasets: [WSU], signal: stop.signal })).rejects.toThrow(/shutting down/);
  });

  test("a refused answer is reported as trouble, names the job that accepts it, and the rows stay", async () => {
    for (let i = 0; i < 60; i++) await specimen({ catalog: `WSDA_${i}`, recordId: `u${i}` });
    const all = Array.from({ length: 60 }, (_, i) => raw(i + 1, { catalogNumber: `WSDA_${i}`, occurrenceID: `u${i}` }));
    const data = { [WSU.key]: all };
    const g = fakeGbif(data);
    await refreshGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [WSU] });
    expect(await stored(WSU.key)).toHaveLength(60);
    // GBIF now answers consistently, but with half the records gone.
    data[WSU.key] = all.slice(0, 30);
    let failed = 0;
    const detail = await refreshGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [WSU], onFailure: () => failed++ });
    expect(detail).toMatch(/REFUSED, nothing written/);
    expect(detail).toContain("gbif-accept-loss");
    expect(failed).toBe(1);
    expect(await stored(WSU.key)).toHaveLength(60);
  });
});

describe("the gbif-accept-loss job", () => {
  const job = () => buildJobs({} as never).find((j) => j.name === "gbif-accept-loss")!;
  /** Run the job as the framework does, with the real GBIF replaced by `fetchImpl`. */
  async function runJob(fetchImpl: typeof fetch): Promise<{ detail: string; failed: boolean }> {
    let failed = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
    try {
      const detail = await job().run({
        conn,
        signal: undefined,
        step: async (_label: string, fn: () => Promise<unknown>, didFail?: () => boolean) => {
          const out = await fn();
          failed = didFail?.() ?? false;
          return out;
        },
      } as never);
      return { detail: String(detail), failed };
    } finally {
      spy.mockRestore();
    }
  }
  const setup = async () => {
    for (let i = 0; i < 60; i++) await specimen({ catalog: `WSDA_${i}`, recordId: `u${i}` });
    const all = Array.from({ length: 60 }, (_, i) => raw(i + 1, { catalogNumber: `WSDA_${i}`, occurrenceID: `u${i}` }));
    const data: Record<string, Raw[]> = { [WSU.key]: all };
    const g = fakeGbif(data);
    await refreshGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [WSU] });
    expect(await stored(WSU.key)).toHaveLength(60);
    return { all, data, g };
  };

  test("is started by hand, never by the clock, and has a description for /jobs", async () => {
    expect(job().schedule).toEqual({ kind: "onDemand" });
    expect(job().window).toBe("night");
    const { en } = await import("../src/app/messages/en.js");
    expect(en.jobs.descriptions["gbif-accept-loss"]).toMatch(/weekly job/);
  });

  test("lets through a loss the weekly job refused", async () => {
    const { all, data, g } = await setup();
    data[WSU.key] = all.slice(0, 30);
    const weekly = await runWeekly(g);
    expect(weekly).toMatch(/REFUSED/);
    expect(await stored(WSU.key)).toHaveLength(60);
    const { detail, failed } = await runJob(g.fetchImpl);
    expect(detail).toMatch(/30 removed/);
    expect(detail).not.toMatch(/REFUSED/);
    expect(failed).toBe(false);
    expect(await stored(WSU.key)).toHaveLength(30);
  });

  test("still refuses where the numbers changed during the read", async () => {
    const { all, data, g } = await setup();
    data[WSU.key] = all.slice(0, 30);
    const racing = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await g.fetchImpl(input, init);
      await specimen({ catalog: "WSDA_new", recordId: "unew" }); // the nightly Ecdysis load, mid-read
      return res;
    }) as typeof fetch;
    const { detail, failed } = await runJob(racing);
    expect(detail).toMatch(/REFUSED, nothing written: Beeline's catalog numbers changed/);
    expect(failed).toBe(true);
    expect(await stored(WSU.key)).toHaveLength(60);
  });

  async function runWeekly(g: ReturnType<typeof fakeGbif>) {
    return refreshGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [WSU] });
  }
});

describe("Oregon's records with no year (beeline-we1k)", () => {
  const day = currentSeasonDate(7, 14);
  const raws = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      raw(500 + i, { fieldNumber: `2600${i}`, recordedBy: "Ada Collector", eventDate: day, year: CURRENT_SEASON, month: 7, day: 14 }),
    );

  test("the read goes through, says how many it could not read, and links the dated records", async () => {
    for (let i = 0; i < 3; i++) await specimen({ field: `2600${i}` });
    const dateless = { ...raw(900, { fieldNumber: "26009" }), year: undefined, month: undefined, day: undefined };
    const g = fakeGbif({ [OSAC.key]: [...raws(3), dateless] });
    const outcomes = await readGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [OSAC] });
    expect(outcomes[0]).toMatchObject({ kind: "read", noYear: 1, result: { records: 3, kept: 3, refused: null } });
    expect(describeGbif(outcomes)).toContain("3 records from");
    expect(describeGbif(outcomes)).toContain("1 without a year, not read");
    expect(await stored(OSAC.key)).toHaveLength(3);
  });

  test("a stored row whose record has lost its year counts as removed, and the guard sees it", async () => {
    for (let i = 0; i < 3; i++) await specimen({ field: `2600${i}` });
    const data = raws(3);
    const g = fakeGbif({ [OSAC.key]: data });
    await readGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [OSAC] });
    expect(await stored(OSAC.key)).toHaveLength(3);
    // Record 500 now has no year: GBIF's search cannot find it, so to the load it is a record that went.
    data[0] = { ...data[0]!, year: undefined, month: undefined, day: undefined };
    const [outcome] = await readGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [OSAC] });
    expect(outcome).toMatchObject({ noYear: 1, result: { removed: 1, refused: null } });
    expect(describeGbif([outcome!])).toContain("first removed: gbifID 500 (26000)");
    expect(await stored(OSAC.key)).toHaveLength(2);
  });
});
