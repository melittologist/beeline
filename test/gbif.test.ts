import type { DuckDBConnection } from "@duckdb/node-api";
import { beforeEach, describe, expect, test } from "vitest";
import { refreshGbif, buildJobs } from "../src/app/jobs/registry.js";
import {
  GBIF_DATASETS,
  GbifInconsistent,
  NUMBERS_PER_REQUEST,
  PAGE,
  eventDays,
  fetchByCatalogNumbers,
  fetchDataset,
  isViaOsac,
  lastChangedCrawl,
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

/** A fake of the GBIF API over some datasets' raw records, which records every address it was asked for. */
function fakeGbif(data: Record<string, Raw[]>, extra: { crawls?: Record<string, Raw[]> } = {}) {
  const asked: Array<{ url: string; agent: string | null }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push({ url: String(input), agent: new Headers(init?.headers).get("user-agent") });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    const process = /\/dataset\/([^/]+)\/process$/.exec(url.pathname);
    if (process) return json({ results: extra.crawls?.[process[1]!] ?? [] });
    if (url.pathname.endsWith("/occurrence/search")) {
      const key = url.searchParams.get("datasetKey")!;
      const numbers = url.searchParams.getAll("catalogNumber").map((n) => n.toLowerCase());
      const limit = Number(url.searchParams.get("limit"));
      const offset = Number(url.searchParams.get("offset"));
      const all = (data[key] ?? []).filter((r) => numbers.length === 0 || numbers.includes(String(r.catalogNumber).toLowerCase()));
      return json({ offset, limit, endOfRecords: offset + limit >= all.length, count: all.length, results: all.slice(offset, offset + limit) });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fetchImpl: impl, asked };
}

const quick = { requestDelayMs: 0, sleep: async () => {} };

const raw = (gbifID: number, more: Raw = {}): Raw => ({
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
    expect(asked.map((a) => new URL(a.url).searchParams.get("offset"))).toEqual(["0", "300", "600"]);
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
    await expect(fetchDataset(OSAC.key, { fetchImpl, ...quick })).rejects.toBeInstanceOf(GbifInconsistent);
  });

  test("a count that moves between the first page and the last is refused", async () => {
    let page = 0;
    const fetchImpl = (async () => {
      page++;
      const results = Array.from({ length: PAGE }, (_, i) => raw(page * 1000 + i));
      return new Response(JSON.stringify({ count: page === 1 ? PAGE * 2 : PAGE * 2 + 40, endOfRecords: page === 2, results }), { status: 200 });
    }) as typeof fetch;
    await expect(fetchDataset(OSAC.key, { fetchImpl, ...quick })).rejects.toThrow(/counted/);
  });

  test("the last crawl that changed something is the newest NORMAL one that finished", async () => {
    const crawl = (finishReason: string, finishedCrawling: string, processStateOccurrence = "FINISHED") => ({ finishReason, finishedCrawling, processStateOccurrence });
    const { fetchImpl } = fakeGbif(
      {},
      {
        crawls: {
          [OSAC.key]: [
            crawl("NOT_MODIFIED", "2026-12-10T02:05:34.058+00:00"),
            crawl("NORMAL", "2026-12-09T00:00:00.000+00:00", "RUNNING"),
            crawl("NORMAL", "2026-11-05T01:32:17.000+00:00"),
          ],
          [WSU.key]: [crawl("NOT_MODIFIED", "2026-12-10T02:05:34.058+00:00")],
        },
      },
    );
    expect((await lastChangedCrawl(OSAC.key, { fetchImpl, ...quick }))?.toISOString()).toBe("2026-11-05T01:32:17.000Z");
    expect(await lastChangedCrawl(WSU.key, { fetchImpl, ...quick })).toBeNull();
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
async function specimen(opts: { field?: string | null; catalog?: string; recordId?: string | null; year?: number; collector?: string } = {}): Promise<number> {
  const year = opts.year ?? CURRENT_SEASON;
  const day = `DATE '${year}-07-14'`;
  const sample = await insertCleanSample(conn, { sample_number: `'S${Math.random()}'`, specimen_count: "1", date_start: day, date_end: day });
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
    await specimen({ field: "26000011" });
    await specimen({ field: "26000012" });
    await specimen({ field: "26000013" });
    await specimen({ field: "26000014" });
    await specimen({ field: "26000014" }); // two specimens with one number
    const r = await load(OSAC, [
      rec(81), // no field number
      good(82, "26000099"), // no specimen has it
      good(83, "26000014"), // several do
      good(84, "26000011", { occurrenceId: "a" }), // the number is on two records
      good(85, "26000011", { occurrenceId: "b" }),
      good(86, "26000012", { recordedBy: null }), // no collector
      good(87, "26000013", { eventStart: null, eventEnd: null }), // no whole day
      good(88, "26000010", { recordedBy: "Zed Stranger" }), // somebody else
      good(89, "26000010", { eventStart: `${SETTLED_SEASON}-06-01`, eventEnd: `${SETTLED_SEASON}-06-01` }), // another year (also repeats 88's number)
    ]);
    expect(r.held).toEqual({ no_number: 1, no_specimen: 1, ambiguous_number: 1, repeated_number: 4, number_unconfirmed: 2 });
    expect(r.kept).toBe(0);
  });

  test("a collector or a day the sample does not have holds the record, and a range inside the sample's days does not", async () => {
    await specimen({ field: "26000020" });
    await specimen({ field: "26000021" });
    await specimen({ field: "26000022" });
    const r = await load(OSAC, [
      good(91, "26000020", { recordedBy: "Zed Stranger" }),
      good(92, "26000021", { eventStart: `${SETTLED_SEASON}-06-01`, eventEnd: `${SETTLED_SEASON}-06-01` }),
      // OSAC joins collectors with a pipe: one of them is the sample's.
      good(93, "26000022", { recordedBy: "Zed Stranger | A. Collector" }),
    ]);
    expect(r.held).toEqual({ collector_disagrees: 1, date_disagrees: 1 });
    expect(r.kept).toBe(1);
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
    expect(describeGbif([{ dataset: OSAC, kind: "read", result: r, requests: 1 }])).toContain("1 in active seasons and 1 in settled ones");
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

describe("reading the datasets, and skipping one GBIF has not crawled again", () => {
  const crawl = (finishedCrawling: string) => ({ finishReason: "NORMAL", processStateOccurrence: "FINISHED", finishedCrawling });

  test("a second read finds the crawl unchanged and the specimens as many, and asks for no records", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const { fetchImpl, asked } = fakeGbif(
      { [WSU.key]: [raw(1, { catalogNumber: "WSDA_1", occurrenceID: "u" })] },
      { crawls: { [WSU.key]: [crawl("2026-12-02T15:49:08.000+00:00")] } },
    );
    const opts = { ...quick, fetchImpl, datasets: [WSU] };
    const [first] = await readGbif(conn, opts);
    expect(first).toMatchObject({ kind: "read" });
    expect(await stored(WSU.key)).toHaveLength(1);
    const askedBefore = asked.length;
    const [second] = await readGbif(conn, opts);
    expect(second).toMatchObject({ kind: "skipped" });
    // Only the registry was asked.
    expect(asked.slice(askedBefore).every((a) => a.url.includes("/process"))).toBe(true);
  });

  test("a newer crawl, a different number of specimens, or force reads it again", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const data = { [WSU.key]: [raw(1, { catalogNumber: "WSDA_1", occurrenceID: "u" })] };
    const crawls = { [WSU.key]: [crawl("2026-12-02T15:49:08.000+00:00")] };
    const g = fakeGbif(data, { crawls });
    const opts = { ...quick, fetchImpl: g.fetchImpl, datasets: [WSU] };
    await readGbif(conn, opts);
    expect((await readGbif(conn, opts))[0]!.kind).toBe("skipped");
    expect((await readGbif(conn, { ...opts, force: true }))[0]!.kind).toBe("read");
    // A specimen Ecdysis newly numbered.
    await specimen({ catalog: "WSDA_2", recordId: "w" });
    expect((await readGbif(conn, opts))[0]!.kind).toBe("read");
    // GBIF crawled again.
    crawls[WSU.key] = [crawl("2026-12-09T00:00:00.000+00:00")];
    expect((await readGbif(conn, opts))[0]!.kind).toBe("read");
    expect((await readGbif(conn, opts))[0]!.kind).toBe("skipped");
  });

  test("a dataset with no registry answer is read, since any doubt means read", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const { fetchImpl } = fakeGbif({ [WSU.key]: [raw(1, { catalogNumber: "WSDA_1", occurrenceID: "u" })] });
    const opts = { ...quick, fetchImpl, datasets: [WSU] };
    expect((await readGbif(conn, opts))[0]!.kind).toBe("read");
    expect((await readGbif(conn, opts))[0]!.kind).toBe("read");
  });

  test("a dataset with nothing to ask about is not fetched at all", async () => {
    const { fetchImpl, asked } = fakeGbif({});
    const [o] = await readGbif(conn, { ...quick, fetchImpl, datasets: [WSU] });
    expect(o).toMatchObject({ kind: "skipped" });
    expect(asked).toEqual([]);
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

  test("stops at its own deadline and says so; what was written stays", async () => {
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    const slow = (async (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch;
    const detail = await refreshGbif(conn, { ...quick, fetchImpl: slow, datasets: [WSU], deadlineMs: 20 });
    expect(detail).toMatch(/failed|stopped/);
  });

  test("a shutdown is rethrown, not reported", async () => {
    const stop = new AbortController();
    stop.abort(new Error("shutting down"));
    await specimen({ catalog: "WSDA_1", recordId: "u" });
    await expect(refreshGbif(conn, { ...quick, datasets: [WSU], signal: stop.signal })).rejects.toThrow(/shutting down/);
  });

  test("a refused answer is reported as trouble and the rows stay", async () => {
    for (let i = 0; i < 60; i++) await specimen({ catalog: `WSDA_${i}`, recordId: `u${i}` });
    const all = Array.from({ length: 60 }, (_, i) => raw(i + 1, { catalogNumber: `WSDA_${i}`, occurrenceID: `u${i}` }));
    const data = { [WSU.key]: all };
    const g = fakeGbif(data);
    await refreshGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [WSU] });
    expect(await stored(WSU.key)).toHaveLength(60);
    // GBIF now answers consistently, but with half the records gone.
    data[WSU.key] = all.slice(0, 30);
    let failed = 0;
    const detail = await refreshGbif(conn, { ...quick, fetchImpl: g.fetchImpl, datasets: [WSU], force: true, onFailure: () => failed++ });
    expect(detail).toMatch(/REFUSED, nothing written/);
    expect(failed).toBe(1);
    expect(await stored(WSU.key)).toHaveLength(60);
  });
});
