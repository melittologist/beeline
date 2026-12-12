import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Kysely } from "kysely";
import { DuckDbDialect } from "kysely-duckdb";
import type { DuckDBInstance } from "@duckdb/node-api";
import type { Dialect } from "kysely";
import { PROGRAM_MEMBERSHIP, type Database } from "../src/model.js";
import { ECDYSIS_COLLECTIONS } from "../src/fetch-ecdysis.js";
import { eligibleNow, planUpload } from "../src/app/ecdysis-upload.js";
import {
  ALL,
  CATCH_ALL,
  COUNT_GROUPS,
  EMPTY_QUERY,
  MEMBER_UNRECORDED,
  OUTSIDE,
  QC_RULE_NAMES,
  REFUGES,
  SAMPLE_SORT_KEYS,
  SPECIMEN_SORT_KEYS,
  STAFF_READER,
  countSamples,
  countSpecimens,
  listSamples,
  listSpecimens,
  nameDeterminations,
  nameLabelLines,
  nameSamplePrograms,
  collectorsOf,
  sampleIdsInScope,
  samplesCountQuery,
  specimenListingBase,
  taxonIds,
  prepareFilters,
  DETERMINATION_STATES,
  type CountGroup,
  type ListingPageOptions,
  type ListingQuery,
  type Reader,
} from "../src/app/listings.js";
import { EMPTY_ROSTER_QUERY, ROSTER_SORTS, listRoster, type RosterQuery } from "../src/app/roster.js";
import { CURRENT_SEASON, SETTLED_SEASON, createMemoryDb, insertCleanSample } from "./helpers.js";

/**
 * What this test is for. The listings' filters and sorts are about to be refactored (beeline-k407). The cost of the
 * statements they send was measured on production's store, so a refactor must not change a single one of them. This
 * test runs every caller of the filtered queries (the Samples and Specimens pages, their totals, the API's counts, the
 * scope lookup, the Ecdysis upload's selection, the People page) for a staff reader and a volunteer, for each filter
 * set alone, for each sort in both directions, and for a handful of combinations, and records the exact statement text
 * and parameters each one sent, as the set it sent (concurrent statements finish in no fixed order, so they are listed by hash).
 *
 * The recordings are in test/__recorded__/. A refactor of the listings must leave them unchanged. A change that alters
 * the SQL on purpose updates them with `pnpm vitest run test/listing-sql-recorded.test.ts -u` and says in its pull
 * request why, and what it did to the time of each statement it changed.
 *
 * How it records: the real functions run unchanged against a small in-memory store, through a Kysely instance whose
 * `log` option hands over each statement as it is executed. A statement's text is stored once, under a short hash of
 * the text (statements.sql); each case lists the hashes it sent, with their parameters (listing-*.txt), so a changed
 * statement shows as a new hash in the cases and the old and new text in statements.sql.
 *
 * Nothing is normalized. Dates and the like that vary with the day are never parameters of these statements (they are
 * written in the SQL as current_date), and the fixture's ids come out the same on every run.
 */

const DIR = "__recorded__";

let instance: DuckDBInstance;
let close: () => void;
let log: Kysely<Database>;
const events: Array<{ sql: string; params: readonly unknown[] }> = [];
const statements = new Map<string, string>();

const hashOf = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 8);
const showParam = (p: unknown): string => (typeof p === "bigint" ? `${p}n` : p instanceof Date ? p.toISOString() : JSON.stringify(p));

/** Run one caller and write what it sent: each statement's hash and parameters (see below for their order). */
async function recorded(label: string, run: () => Promise<unknown>): Promise<string> {
  events.length = 0;
  try {
    await run();
  } catch (err) {
    throw new Error(`${label}: ${(err as Error).message.split("\n")[0]}`, { cause: err });
  }
  // A caller sends some of its statements at the same moment (the page's rows and its total, for one), and which of two
  // finishes first, and so is logged first, differs from run to run. So the statements are listed in the order of their
  // hashes, not of their completion; each caller's set of statements is what is recorded.
  const lines = events
    .map((e) => ({ h: hashOf(e.sql), params: e.params.map(showParam).join(", ") }))
    .sort((a, b) => (a.h + a.params < b.h + b.params ? -1 : a.h + a.params > b.h + b.params ? 1 : 0))
    .map((e, i) => {
      return `  ${i + 1}. ${e.h}  [${e.params}]`;
    });
  for (const e of events) statements.set(hashOf(e.sql), e.sql);
  return `${label}\n${lines.join("\n")}\n`;
}

/** Same, for a builder that is compiled and not run. */
function compiled(label: string, built: { compile(): { sql: string; parameters: readonly unknown[] } }): string {
  const c = built.compile();
  const h = hashOf(c.sql);
  statements.set(h, c.sql);
  return `${label}\n  1. ${h}  [${c.parameters.map(showParam).join(", ")}]\n`;
}

let people: Record<string, number>;
/** The county every fixture sample is in, picked. */
const BENTON = { place: "BentonCo County, OR", placeKind: "county" } as const;
/** The pick the taxon_rank cases make: the genus Bombus of the fixture's tree. */
const BOMBUS = { taxon: "Bombus", taxonRank: "genus" } as const;
interface Who {
  name: string;
  personId: number;
  reader: Reader;
}
const readers = (): Who[] => [
  { name: "staff", personId: people.staff!, reader: STAFF_READER },
  { name: "volunteer", personId: people.alice!, reader: { staff: false, personIds: [people.alice!] } },
];

beforeAll(async () => {
  const made = await createMemoryDb();
  const { conn } = made;
  instance = made.instance;
  close = () => conn.closeSync();
  log = new Kysely<Database>({
    dialect: new DuckDbDialect({ database: instance, tableMappings: {} }) as unknown as Dialect,
    log: (event) => {
      if (event.level === "query") events.push({ sql: event.query.sql, params: event.query.parameters });
    },
  });
  const person = async (name: string) => {
    const [given, family] = name.split(" ");
    const [[id]] = (await (
      await conn.run(`INSERT INTO person (display_name, given_name, family_name) VALUES ('${name}', '${given}', '${family}') RETURNING entity_id`)
    ).getRows()) as [[number]];
    return id;
  };
  people = { alice: await person("Alice Adams"), bob: await person("Bob Barnes"), staff: await person("Sam Staff") };
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${people.staff})`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${people.alice}, 4242, 'aadams')`);
  const atlas = (code: string) => `(SELECT entity_id FROM program WHERE code = '${code}')`;
  await conn.run(`INSERT INTO person_membership (person_id, program_id) VALUES (${people.bob}, ${atlas("WaBA")})`);
  // A little taxonomy, so the taxon filter has descendants to read before it asks.
  await conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae')`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'genus', 'Bombus', entity_id FROM animal WHERE scientific_name = 'Apidae'`);
  await conn.run(`INSERT INTO animal (rank, scientific_name, parent_id) SELECT 'species', 'Bombus vosnesenskii', entity_id FROM animal WHERE scientific_name = 'Bombus'`);
  const collectors = [people.alice!, people.bob!];
  const atlases = [atlas("OBA"), atlas("WaBA"), atlas("BC"), "NULL"];
  for (let i = 0; i < 8; i++) {
    const id = await insertCleanSample(conn, {
      collector_id: String(collectors[i % 2]),
      atlas_id: atlases[i % 4]!,
      kind: i % 3 === 0 ? "'trap'" : "'net'",
      date_start: `DATE '${i % 2 === 0 ? CURRENT_SEASON : SETTLED_SEASON}-07-14'`,
      date_end: `DATE '${i % 2 === 0 ? CURRENT_SEASON : SETTLED_SEASON}-07-14'`,
      geoprivacy: i % 4 === 1 ? "'obscured'" : "NULL",
      host_name_as_observed: "'Salvia'",
    });
    const [[sp]] = (await (await conn.run(`INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${id}, 1, '${100 + i}') RETURNING entity_id`)).getRows()) as [[number]];
    if (i % 2 === 0) {
      await conn.run(
        `INSERT INTO determination (specimen_id, animal_id, is_expert, channel, determiner_name)
         SELECT ${sp}, entity_id, false, 'legacy_import', 'Volunteer' FROM animal WHERE scientific_name = 'Bombus vosnesenskii'`,
      );
    }
  }
}, 120_000);

afterAll(() => {
  close?.();
});

type Case = { label: string; query: ListingQuery };
const base: ListingQuery = { ...EMPTY_QUERY, scope: ALL };
const q = (label: string, over: Partial<ListingQuery>): Case => ({ label, query: { ...base, ...over } });

/** Each filter on its own at a non-default value, then each sort both ways, then combinations. */
function listingCases(sorts: readonly ListingQuery["sort"][]): Case[] {
  const cases: Case[] = [q("filter none (scope all)", {})];
  for (const scope of ["mine", "OBA", "WaBA", "BC", OUTSIDE, REFUGES, CATCH_ALL]) cases.push(q(`filter scope=${scope}`, { scope }));
  cases.push(
    q("filter q=text (corvallis)", { q: "corvallis" }),
    q("filter q=field-style text (100)", { q: "100" }),
    q("filter q=observation number", { q: "9000003" }),
    q("filter q=observation URL", { q: "https://www.inaturalist.org/observations/9000003" }),
    q("filter from", { from: "2024-06-01" }),
    q("filter to", { to: "2024-09-30" }),
    q("filter from+to", { from: "2024-06-01", to: "2024-09-30" }),
    q("filter place", { place: "Corvallis" }),
    q("filter area", { area: "usfws:13588" }),
    q("filter sample", { sample: "12" }),
    q("filter collector", { collector: "alice" }),
    q("filter member=WaBA", { member: "WaBA" }),
    q("filter member=program", { member: PROGRAM_MEMBERSHIP }),
    q("filter member=unrecorded", { member: MEMBER_UNRECORDED }),
    q("filter taxon", { taxon: "Bombus" }),
    q("filter place_kind=state", { place: "Oregon", placeKind: "state" }),
    q("filter place_kind=county", { place: "BentonCo County, OR", placeKind: "county" }),
    q("filter place_kind=locality", { place: "Corvallis, BentonCo County, OR", placeKind: "locality" }),
    // A pick that finds no sample is the words as typed.
    q("filter place_kind=locality, found nowhere", { place: "Corvallis, Nowhere County, OR", placeKind: "locality" }),
    q("filter area", { area: "usfws:13588" }),
    q("filter sample", { sample: "12" }),
    q("filter taxon_rank", BOMBUS),
    q("filter host", { host: "salvia" }),
    q("filter host_rank=none", { hostRank: "none" }),
    q("filter host_rank=species", { hostRank: "species" }),
    q("filter host_rank=genus", { hostRank: "genus" }),
    q("filter protected_plant", { protectedPlant: true }),
    q("filter year", { year: 2024 }),
    q("filter kind=net", { kind: "net" }),
    q("filter kind=trap", { kind: "trap" }),
  );
  for (const det of ["determined", "undetermined", "coarse", "genus", "species", "from_genus"] as const) cases.push(q(`filter det=${det}`, { det }));
  for (const genus of ["agreed", "disagreed"] as const) cases.push(q(`filter genus_agreement=${genus}`, { genus }));
  for (const labels of ["waiting", "printed"] as const) cases.push(q(`filter labels=${labels}`, { labels }));
  for (const ecdysis of ["in", "not", "expected"] as const) cases.push(q(`filter ecdysis=${ecdysis}`, { ecdysis }));
  for (const gbif of ["in", "not"] as const) cases.push(q(`filter gbif=${gbif}`, { gbif }));
  for (const qc of ["flagged", "blocking", "warning", "clean", "locality"] as const) cases.push(q(`filter qc=${qc}`, { qc }));
  for (const flag of QC_RULE_NAMES) cases.push(q(`filter flag=${flag}`, { flag }));
  cases.push(q("filter page=2", { page: 2 }));
  for (const sort of sorts) for (const dir of ["asc", "desc"] as const) cases.push(q(`sort ${sort} ${dir}`, { sort, dir }));
  const combos = [
    q("combo q+place+year", { q: "corvallis", place: "Corvallis", year: 2024 }),
    q("combo host_rank=genus+protected_plant+kind", { hostRank: "genus", protectedPlant: true, kind: "net" }),
    q("combo collector+host+kind+labels", { collector: "alice", host: "salvia", kind: "trap", labels: "printed" }),
    q("combo scope=WaBA+ecdysis=expected+labels=printed", { scope: "WaBA", ecdysis: "expected", labels: "printed" }),
    q("combo qc=flagged+flag+sort=flags", { qc: "flagged", flag: QC_RULE_NAMES[0], sort: "flags" }),
    q("combo qc=blocking+sort=flags desc", { qc: "blocking", sort: "flags", dir: "desc" }),
    q("combo taxon+sort=determination", { taxon: "Bombus", sort: "determination" }),
    q("combo det=species+sort=determiner desc", { det: "species", sort: "determiner", dir: "desc" }),
    q("combo det=undetermined+taxon", { det: "undetermined", taxon: "Bombus" }),
    q("combo genus_agreement=agreed+taxon+det=species", { genus: "agreed", taxon: "Bombus", det: "species" }),
    q("combo genus_agreement=disagreed+collector+sort=determined", { genus: "disagreed", collector: "alice", sort: "determined" }),
    q("combo det=genus+taxon", { det: "genus", taxon: "Bombus" }),
    q("combo det=undetermined+taxon+sort=determined", { det: "undetermined", taxon: "Bombus", sort: "determined" }),
    q("combo member+det+sort=collector", { member: "WaBA", det: "determined", sort: "collector" }),
    q("combo from+to+sort=place+kind", { from: "2024-06-01", to: "2024-09-30", sort: "place", kind: "net" }),
    q("combo qc=clean+taxon+sort=determiner", { qc: "clean", taxon: "Bombus", sort: "determiner" }),
    // A picked place with each of the filters that read the name of record or the same table (beeline-75b5), and a sort that does.
    ...DETERMINATION_STATES.filter((det) => det !== "any").map((det) => q(`combo place_kind=county+det=${det}`, { ...BENTON, det })),
    q("combo place_kind=county+genus_agreement=agreed", { ...BENTON, genus: "agreed" }),
    q("combo place_kind=county+genus_agreement=disagreed+det=species", { ...BENTON, genus: "disagreed", det: "species" }),
    q("combo place_kind=county+host_rank=species", { ...BENTON, hostRank: "species" }),
    q("combo place_kind=county+host_rank=none+det=undetermined", { ...BENTON, hostRank: "none", det: "undetermined" }),
    q("combo place_kind=locality+sort=determined", { place: "Corvallis, BentonCo County, OR", placeKind: "locality", sort: "determined" }),
    q("combo place_kind=county+det=undetermined+sort=determined desc", { ...BENTON, det: "undetermined", sort: "determined", dir: "desc" }),
    q("combo place_kind=state+sort=determination", { place: "Oregon", placeKind: "state", sort: "determination" }),
    // A picked taxon with each of the filters that read the name of record or the same table (beeline-75b5), and a sort that does.
    ...DETERMINATION_STATES.filter((det) => det !== "any").map((det) => q(`combo taxon_rank+det=${det}`, { ...BOMBUS, det })),
    q("combo taxon_rank+genus_agreement=agreed", { ...BOMBUS, genus: "agreed" }),
    q("combo taxon_rank+genus_agreement=disagreed+det=species", { ...BOMBUS, genus: "disagreed", det: "species" }),
    q("combo taxon_rank+host_rank=species", { ...BOMBUS, hostRank: "species" }),
    q("combo taxon_rank+host_rank=none+det=undetermined", { ...BOMBUS, hostRank: "none", det: "undetermined" }),
    q("combo taxon_rank+sort=determined", { ...BOMBUS, sort: "determined" }),
    q("combo taxon_rank+det=undetermined+sort=determined desc", { ...BOMBUS, det: "undetermined", sort: "determined", dir: "desc" }),
    q("combo taxon_rank+sort=determination", { ...BOMBUS, sort: "determination" }),
    q("combo scope=mine+year+sort=atlas asc", { scope: "mine", year: 2024, sort: "atlas", dir: "asc" }),
  ];
  // A sort the listing has no column for is not asked of it (the page falls back to the default order).
  cases.push(...combos.filter((c) => sorts.includes(c.query.sort)));
  return cases;
}

const hostNames = new Map();

/** Paths the plain cases do not reach: the exact lookups the API adds, and the page options `ids` and `year`. */
interface Extra {
  label: string;
  query: ListingQuery;
  opts: ListingPageOptions;
}
const EXACT_LOOKUPS: Array<[string, NonNullable<ListingPageOptions["exact"]>]> = [
  ["sample number", { sample_number: "A-9" }],
  ["field number", { field_number: "F9-1" }],
  ["catalogue number", { catalog_number: "WSDA_1001" }],
  ["observation id", { inat_observation_id: 9000003n }],
];
function extraCases(det: boolean): Extra[] {
  const out: Extra[] = [];
  if (det) {
    for (const d of ["species", "determined", "undetermined"] as const) out.push({ label: `det=${d} + year`, query: { ...base, det: d, year: 2024 }, opts: {} });
  }
  for (const [name, exact] of EXACT_LOOKUPS) {
    out.push({ label: `exact ${name} + labels=printed`, query: { ...base, labels: "printed" }, opts: { exact } });
    out.push({ label: `exact ${name} + kind=trap`, query: { ...base, kind: "trap" }, opts: { exact } });
  }
  // A sort the listing has no column for falls back to the default order, and so must not join what that sort reads.
  out.push(
    det
      ? { label: "sort=determiner (not a samples sort)", query: { ...base, sort: "determiner" }, opts: {} }
      : { label: "sort=flags (not a specimens sort)", query: { ...base, sort: "flags" }, opts: {} },
  );
  out.push({ label: "page options ids + year", query: base, opts: { ids: [1, 2, 3], year: 2024 } });
  out.push({ label: "page options ids + year, with filters", query: { ...base, det: "species", labels: "printed" }, opts: { ids: [1, 2, 3], year: 2024 } });
  return out;
}

describe("the compiled SQL of every caller of the filtered listing queries", () => {
  const recordSamples = async () => {
    const out: string[] = [];
    for (const who of readers()) {
      for (const c of listingCases(SAMPLE_SORT_KEYS)) {
        const at = `samples / ${who.name} / ${c.label}`;
        out.push(await recorded(`${at} / listSamples`, () => listSamples(log, c.query, who.personId, who.reader, { hostNames, withLocalityChoices: true })));
        out.push(await recorded(`${at} / samplesCountQuery`, async () => (await samplesCountQuery(log, c.query, who.personId, who.reader, {})).execute()));
        out.push(await recorded(`${at} / countSamples`, () => countSamples(log, c.query, who.personId, who.reader)));
        for (const g of COUNT_GROUPS) out.push(await recorded(`${at} / countSamples by ${g}`, () => countSamples(log, c.query, who.personId, who.reader, g as CountGroup)));
      }
      for (const scope of ["mine", ALL, "OBA", "WaBA", "BC", OUTSIDE, REFUGES, CATCH_ALL]) {
        out.push(await recorded(`samples / ${who.name} / scope lookup ${scope} / sampleIdsInScope`, () => sampleIdsInScope(log, scope, [1, 2, 3], who.reader)));
      }
      for (const x of extraCases(true)) {
        const at = `samples / ${who.name} / extra: ${x.label}`;
        const opts = { ...x.opts, hostNames };
        out.push(await recorded(`${at} / listSamples`, () => listSamples(log, x.query, who.personId, who.reader, opts)));
        out.push(await recorded(`${at} / samplesCountQuery`, async () => (await samplesCountQuery(log, x.query, who.personId, who.reader, x.opts)).execute()));
        out.push(await recorded(`${at} / countSamples`, () => countSamples(log, x.query, who.personId, who.reader, undefined, x.opts.exact)));
      }
    }
    await expect(out.join("\n")).toMatchFileSnapshot(`${DIR}/listing-samples.txt`);
  };

  const recordSpecimens = async () => {
    const out: string[] = [];
    for (const who of readers()) {
      for (const c of listingCases(SPECIMEN_SORT_KEYS)) {
        const at = `specimens / ${who.name} / ${c.label}`;
        out.push(await recorded(`${at} / listSpecimens`, () => listSpecimens(log, c.query, who.personId, who.reader, { hostNames })));
        const looked = await prepareFilters(log, c.query, {}, who.reader);
        const taxa = looked.taxon as readonly number[] | null;
        const picked = looked.taxonRank as readonly number[] | null;
        out.push(compiled(`${at} / specimenListingBase total`, (await specimenListingBase(log, c.query, who.personId, who.reader, {}, taxa, picked)).select(({ fn }) => fn.countAll().as("n"))));
        out.push(await recorded(`${at} / countSpecimens`, () => countSpecimens(log, c.query, who.personId, who.reader)));
        for (const g of COUNT_GROUPS) out.push(await recorded(`${at} / countSpecimens by ${g}`, () => countSpecimens(log, c.query, who.personId, who.reader, g as CountGroup)));
      }
      for (const x of extraCases(false)) {
        const at = `specimens / ${who.name} / extra: ${x.label}`;
        const opts = { ...x.opts, hostNames };
        out.push(await recorded(`${at} / listSpecimens`, () => listSpecimens(log, x.query, who.personId, who.reader, opts)));
        out.push(compiled(`${at} / specimenListingBase total`, (await specimenListingBase(log, x.query, who.personId, who.reader, x.opts, null)).select(({ fn }) => fn.countAll().as("n"))));
        out.push(await recorded(`${at} / countSpecimens`, () => countSpecimens(log, x.query, who.personId, who.reader, undefined, x.opts.exact)));
      }
    }
    // The page's own read of each specimen's newest volunteer and newest expert determination (beeline-wpqm.7), by ids.
    out.push(await recorded("specimens / page determinations / nameDeterminations", () => nameDeterminations(log, [1, 2, 3])));
    // The page's own reads for the Field number, Collectors and Place and program cells (beeline-wpqm.5), by ids.
    const labelRows = [1, 2, 3].map((n) => ({ specimen_id: n, specimen_number: 1, sample_number: "S-1", date_start: new Date(0), date_end: new Date(0) }));
    out.push(await recorded("specimens / page label lines / nameLabelLines", () => nameLabelLines(log, labelRows)));
    out.push(await recorded("specimens / page programs / nameSamplePrograms", () => nameSamplePrograms(log, [1, 2, 3])));
    out.push(await recorded("specimens / page collectors / collectorsOf withPrograms", () => collectorsOf(log, [1, 2, 3], { withPrograms: true })));
    await expect(out.join("\n")).toMatchFileSnapshot(`${DIR}/listing-specimens.txt`);
  };

  const recordEcdysisUpload = async () => {
    // The upload asks the filtered specimens its own fixed question, as staff, for each collection it reads.
    const out: string[] = [];
    for (const collection of ECDYSIS_COLLECTIONS) {
      const at = `ecdysis upload / ${collection.program}`;
      const read = { readAt: new Date(0), held: new Set<string>() };
      out.push(await recorded(`${at} / planUpload`, () => planUpload(log, collection, read)));
      const rules = { include: { taxonObscured: false, observerObscured: false }, held: new Set<string>() };
      out.push(await recorded(`${at} / eligibleNow`, () => eligibleNow(log, collection, [1, 2, 3], rules)));
    }
    await expect(out.join("\n")).toMatchFileSnapshot(`${DIR}/ecdysis-upload.txt`);
  };

  const recordPeople = async () => {
    const out: string[] = [];
    const r = (label: string, over: Partial<RosterQuery>) => ({ label, query: { ...EMPTY_ROSTER_QUERY, ...over } });
    const cases = [
      r("filter none", {}),
      r("filter search=text", { search: "alice" }),
      r("filter search=percent sign", { search: "50%" }),
      r("filter suspect", { suspect: true }),
      r("filter active=active", { active: "active" }),
      r("filter active=inactive", { active: "inactive" }),
      r("filter member=WaBA", { member: "WaBA" }),
      r("filter member=program", { member: PROGRAM_MEMBERSHIP }),
      r("filter member=unrecorded", { member: MEMBER_UNRECORDED }),
      r("filter admin", { admin: true }),
      r("filter lead=any", { lead: "any" }),
      r("filter lead=WaBA", { lead: "WaBA" }),
      r("filter page=2", { page: 2 }),
    ];
    for (const sort of ROSTER_SORTS) for (const dir of ["asc", "desc"] as const) cases.push(r(`sort ${sort} ${dir}`, { sort, dir }));
    cases.push(
      r("combo search+active+member", { search: "a", active: "active", member: "WaBA" }),
      r("combo suspect+admin+sort=lastSeen", { suspect: true, admin: true, sort: "lastSeen" }),
      r("combo lead+sort=membership desc", { lead: "any", sort: "membership", dir: "desc" }),
    );
    for (const c of cases) out.push(await recorded(`people / ${c.label} / listRoster`, () => listRoster(log, c.query)));
    await expect(out.join("\n")).toMatchFileSnapshot(`${DIR}/listing-people.txt`);
  };

  // One test owns the whole recording, so the statement texts are complete whichever way the file is run.
  it("records every caller and stores each distinct statement's text once", async () => {
    await recordSamples();
    await recordSpecimens();
    await recordEcdysisUpload();
    await recordPeople();
    expect(statements.size).toBeGreaterThan(50);
    const text = [...statements.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([h, s]) => `-- ${h}\n${s}\n`)
      .join("\n");
    await expect(text).toMatchFileSnapshot(`${DIR}/statements.sql`);
  }, 900_000);
});
