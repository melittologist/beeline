import { generateKeyPairSync } from "node:crypto";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGroupsClient, parseAnnouncementsMode } from "../src/announcements.js";
import { buildJobs } from "../src/app/jobs/registry.js";
import { runJob } from "../src/app/jobs/framework.js";
import { configFromEnv } from "../src/app/config.js";
import { createKysely } from "../src/db.js";
import type { Registrant } from "../src/ideal-logic.js";
import type { Database } from "../src/model.js";
import { createMemoryDb, rows } from "./helpers.js";

/**
 * The announcements step of the nightly Ideal Logic job (src/announcements.ts,
 * beeline-w8ab.9), run through the real job with a fake Ideal Logic and a
 * fake Google: no network. Every address here ends in `leak.example` so that
 * a test can search for it, and none may appear anywhere but the body of a
 * request to the fake Google.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  client_email: "groups@example.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  token_uri: "https://token.test/token",
};
const GROUP = "announcements@group.test";
const EMAIL_KEY = Buffer.alloc(48, 7);
const OTHER_EMAIL_KEY = Buffer.alloc(48, 9);

let conn: DuckDBConnection;
let db: Kysely<Database>;

type Reply = number | { status: number; reason?: string } | "throw";
interface Call {
  url: string;
  method: string;
  body: string;
  redirect?: string;
  /** The rows of announcement_addition when the request arrived, as id and outcome. */
  stored?: unknown[][];
}

/** A fake Google: scripted answers for the group check and for each address added. */
function fakeGoogle(script: { token?: number; check?: Reply; add?: (email: string) => Reply; onRequest?: (call: Call) => void | Promise<void> } = {}) {
  const calls: Call[] = [];
  const respond = (reply: Reply): Response => {
    if (reply === "throw") throw new TypeError("fetch failed: marker-in-error@leak.example");
    const { status, reason } = typeof reply === "number" ? { status: reply, reason: undefined } : reply;
    const body = reason ? { error: { message: "quotes marker-in-body@leak.example", errors: [{ reason }] } } : { kind: "x" };
    return new Response(JSON.stringify(body), { status });
  };
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = init?.body === undefined ? "" : String(init.body);
    const call: Call = { url, method: init?.method ?? "GET", body, redirect: init?.redirect };
    if (script.onRequest) await script.onRequest(call);
    calls.push(call);
    // A real fetch fails once its signal has aborted.
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    if (url === KEY.token_uri) {
      return script.token === undefined || script.token === 200
        ? new Response(JSON.stringify({ access_token: "tok" }), { status: 200 })
        : new Response("no", { status: script.token });
    }
    if ((init?.method ?? "GET") === "GET") return respond(script.check ?? 200);
    const email = (JSON.parse(body) as { email: string }).email;
    return respond(script.add?.(email) ?? 200);
  };
  return { fetch: fetchFn, calls, adds: () => calls.filter((c) => c.method === "POST" && c.url !== KEY.token_uri) };
}

const email = (id: string) => `m-${id.toLowerCase()}@leak.example`;
const reg = (id: string, over: Partial<Registrant> = {}): Registrant => ({
  id,
  givenName: "Given",
  familyName: `Family${id}`,
  atlases: [],
  inatHandle: null,
  email: email(id),
  address: { street: "1 Private Road", city: "Corvallis", stateProvince: "OR", postalCode: "97330", country: "USA" },
  ...over,
});
const atlas = (id: string, over: Partial<Registrant> = {}) => reg(id, { atlases: ["OBA"], ...over });

const logged: string[] = [];

beforeEach(async () => {
  ({ conn } = await createMemoryDb().then(async (m) => {
    db = createKysely(m.instance);
    return m;
  }));
  logged.length = 0;
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  }
});
afterEach(() => vi.restoreAllMocks());

interface Night {
  outcome: string;
  detail: string;
  groupStepFailed: boolean | null;
}

async function night(
  registrants: Registrant[],
  opts: { google: ReturnType<typeof fakeGoogle>; mode?: "off" | "dry-run" | "add"; cap?: number; key?: Buffer | null; configured?: boolean; signal?: AbortSignal; clientKey?: typeof KEY },
): Promise<Night> {
  const client = createGroupsClient({ key: opts.clientKey ?? KEY, group: GROUP, fetch: opts.google.fetch });
  const config = {
    ...configFromEnv({ BEELINE_ORIGIN: "https://melittologist.org" }),
    idealLogic: { fetchRegistrants: async () => registrants } as never,
    registrationEmailKey: opts.key === undefined ? EMAIL_KEY : opts.key,
    announcements:
      opts.configured === false ? null : { mode: opts.mode ?? "add", cap: opts.cap ?? 25, client, pauseMs: 0 },
  };
  const job = buildJobs(config).find((j) => j.name === "ideal-logic-registrants")!;
  await runJob({ db, conn }, job, opts.signal);
  const [run] = await rows(conn, `SELECT entity_id, outcome, detail FROM job_run WHERE job_name = 'ideal-logic-registrants' ORDER BY entity_id DESC LIMIT 1`);
  const step = await rows(conn, `SELECT failed FROM job_step WHERE job_run_id = ${run![0]} AND label = 'announcements group'`);
  return { outcome: String(run![1]), detail: String(run![2]), groupStepFailed: step.length === 0 ? null : Boolean(step[0]![0]) };
}

/** The first night, which takes the baseline and adds nobody. */
const baseline = (people: Registrant[], key: Buffer | null = EMAIL_KEY) => night(people, { google: fakeGoogle(), key });
const additions = () => rows(conn, `SELECT ideal_logic_id, outcome FROM announcement_addition ORDER BY ideal_logic_id`);
const addedEmails = (g: ReturnType<typeof fakeGoogle>) => g.adds().map((c) => (JSON.parse(c.body) as { email: string }).email);

async function link(idealLogicId: string, program = "MM") {
  await conn.run(`INSERT INTO person (display_name) VALUES ('Linked ${idealLogicId}')`);
  const [p] = await rows(conn, `SELECT max(entity_id) FROM person`);
  await conn.run(`INSERT INTO person_membership (person_id, program_id) SELECT ${p![0]}, entity_id FROM program WHERE code = '${program}'`);
  await conn.run(`INSERT INTO person_registration_event (person_id, ideal_logic_id, evidence, decided_by) VALUES (${p![0]}, '${idealLogicId}', 'staff', 'test')`);
}

describe("who is added", () => {
  it("takes the baseline on the first night and adds nobody", async () => {
    const google = fakeGoogle();
    const first = await night([atlas("A-1"), atlas("A-2")], { google });
    expect(first.detail).toContain("baseline taken of 2 registrations; nobody added");
    expect(google.calls).toEqual([]);
    expect(await additions()).toEqual([]);
    expect(await rows(conn, `SELECT count(*) FROM announcement_baseline`)).toEqual([[2n]]);
  });

  it("never adds a registration in the baseline, even one that now belongs", async () => {
    await baseline([atlas("A-1"), reg("B-1")]);
    await link("B-1");
    const google = fakeGoogle();
    await night([atlas("A-1"), reg("B-1")], { google });
    expect(google.adds()).toEqual([]);
  });

  it("adds a new registration that answered the atlas question, including No Atlas Affiliation", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle();
    const second = await night([atlas("A-1"), atlas("N-1"), reg("N-2", { atlases: ["MM"] })], { google });
    expect(addedEmails(google).sort()).toEqual([email("N-1"), email("N-2")]);
    expect(second.detail).toContain("2 added, 0 already a member, 0 refused");
    expect(second.groupStepFailed).toBe(false);
    expect(await additions()).toEqual([["N-1", "added"], ["N-2", "added"]]);
  });

  it("adds a new registration linked to a person who belongs to a program, though it never answered the atlas question", async () => {
    await baseline([atlas("A-1")]);
    await link("L-1");
    const google = fakeGoogle();
    await night([atlas("A-1"), reg("L-1")], { google });
    expect(addedEmails(google)).toEqual([email("L-1")]);
  });

  it("never adds a workshop-only registration, linked to nobody", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle();
    await night([atlas("A-1"), reg("W-1")], { google });
    expect(google.adds()).toEqual([]);
    expect(await additions()).toEqual([]);
  });

  it("skips a new registration at an address the baseline holds", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle();
    await night([atlas("A-1"), atlas("A-9", { email: ` ${email("A-1").toUpperCase()} ` })], { google });
    expect(google.adds()).toEqual([]);
  });

  it("adds one address once when two new registrations share it in one night", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle();
    await night([atlas("A-1"), atlas("N-1"), atlas("N-2", { email: email("N-1") })], { google });
    expect(addedEmails(google)).toEqual([email("N-1")]);
    // And the second, at the same address, is skipped on a later night too.
    const again = fakeGoogle();
    await night([atlas("A-1"), atlas("N-1"), atlas("N-2", { email: email("N-1") })], { google: again });
    expect(again.adds()).toEqual([]);
  });

  it("does not add a person again once recorded, though they are gone from the group or from Ideal Logic", async () => {
    await baseline([atlas("A-1")]);
    await night([atlas("A-1"), atlas("N-1")], { google: fakeGoogle() });
    const google = fakeGoogle();
    // Tonight N-1 has left Ideal Logic, and comes back as a second registration at the same address.
    await night([atlas("A-1")], { google });
    await night([atlas("A-1"), atlas("N-1")], { google });
    await night([atlas("A-1"), atlas("N-3", { email: email("N-1") })], { google });
    expect(google.adds()).toEqual([]);
    expect(await additions()).toEqual([["N-1", "added"]]);
  });

  it("re-adds nobody when REGISTRATION_EMAIL_KEY changes", async () => {
    await baseline([atlas("A-1")]);
    await night([atlas("A-1"), atlas("N-1")], { google: fakeGoogle() });
    const google = fakeGoogle();
    await night([atlas("A-1"), atlas("N-1")], { google, key: OTHER_EMAIL_KEY });
    expect(google.adds()).toEqual([]);
  });

  it("adds nothing and says so without REGISTRATION_EMAIL_KEY", async () => {
    const google = fakeGoogle();
    const run = await night([atlas("A-1")], { google, key: null });
    expect(run.detail).toContain("announcements: nothing done, since REGISTRATION_EMAIL_KEY is not set");
    expect(google.calls).toEqual([]);
    expect(await rows(conn, `SELECT count(*) FROM announcement_baseline`)).toEqual([[0n]]);
  });
});

describe("the modes", () => {
  it("does nothing with the mode off, and takes no baseline", async () => {
    const google = fakeGoogle();
    const run = await night([atlas("A-1")], { google, mode: "off" });
    expect(run.detail).toContain("announcements: off");
    expect(google.calls).toEqual([]);
    expect(await rows(conn, `SELECT count(*) FROM announcement_baseline`)).toEqual([[0n]]);
  });

  it("says it is not set up without the group settings", async () => {
    const run = await night([atlas("A-1")], { google: fakeGoogle(), configured: false });
    expect(run.detail).toContain("announcements: not set up");
  });

  it("in dry-run takes the baseline, checks the group and counts, but adds nobody and records nothing", async () => {
    await night([atlas("A-1")], { google: fakeGoogle(), mode: "dry-run" });
    const google = fakeGoogle();
    const run = await night([atlas("A-1"), atlas("N-1"), atlas("N-2")], { google, mode: "dry-run" });
    expect(run.detail).toContain("(dry run): 2 would be added");
    expect(google.adds()).toEqual([]);
    expect(google.calls.some((c) => c.method === "GET")).toBe(true);
    expect(await additions()).toEqual([]);
  });

  it("rejects a mode it does not know", () => {
    expect(parseAnnouncementsMode(undefined)).toBe("off");
    expect(parseAnnouncementsMode(" Dry-Run ")).toBe("dry-run");
    expect(() => parseAnnouncementsMode("yes")).toThrow(/off, dry-run or add/);
  });
});

describe("checking the group first", () => {
  it.each<[string, Parameters<typeof fakeGoogle>[0], string]>([
    ["a group that is not found", { check: 404 }, "status 404"],
    ["a lost role", { check: 403 }, "status 403"],
    ["a refused sign-in", { token: 401 }, "sign-in (status 401)"],
  ])("fails the step and writes nothing for %s", async (_name, script, text) => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle(script);
    const run = await night([atlas("A-1"), atlas("N-1")], { google });
    expect(run.groupStepFailed).toBe(true);
    expect(run.outcome).toBe("succeeded");
    expect(run.detail).toContain(text);
    expect(run.detail).toContain("nobody added");
    expect(google.adds()).toEqual([]);
    expect(await additions()).toEqual([]);
  });

  it("fails when Google cannot be reached for the check", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle({ check: "throw" });
    const run = await night([atlas("A-1"), atlas("N-1")], { google });
    expect(run.groupStepFailed).toBe(true);
    expect(await additions()).toEqual([]);
  });
});

describe("an outcome Google may have applied", () => {
  it.each<[string, Reply]>([
    ["a 500", 500],
    ["a 503", 503],
    ["a network error", "throw"],
  ])("keeps the person recorded after %s, and never adds them again", async (_name, reply) => {
    await baseline([atlas("A-1")]);
    const people = [atlas("N-1"), atlas("N-2"), atlas("N-3")];
    const google = fakeGoogle({ add: (e) => (e === email("N-2") ? reply : 200) });
    const result = await night([atlas("A-1"), ...people], { google });
    expect(result.groupStepFailed).toBe(false);
    expect(result.detail).toContain("1 with an unknown outcome, kept as recorded");
    expect(result.detail).toContain("1 wait for the next night");
    expect(await additions()).toEqual([["N-1", "added"], ["N-2", "added"]]);
    const next = fakeGoogle();
    await night([atlas("A-1"), ...people], { google: next });
    expect(addedEmails(next)).toEqual([email("N-3")]);
  });
});

describe("the group answering 404 to an addition", () => {
  it("fails the step when the check of the group fails too", async () => {
    await baseline([atlas("A-1")]);
    let checks = 0;
    const base = fakeGoogle({ add: () => 404 });
    const google = {
      ...base,
      fetch: async (url: string, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET" && ++checks > 1) return new Response("{}", { status: 404 });
        return base.fetch(url, init);
      },
    };
    const run = await night([atlas("A-1"), atlas("N-1"), atlas("N-2")], { google });
    expect(run.groupStepFailed).toBe(true);
    expect(run.detail).toContain("group was not found");
    expect(await additions()).toEqual([]);
  });
});

describe("signing in during the additions", () => {
  it("stops, and the rest wait, when Google cannot be reached to sign in", async () => {
    await baseline([atlas("A-1")]);
    // The token is cached for 50 minutes, so make it expire between the check and the first addition.
    const base = fakeGoogle();
    let tokens = 0;
    const google = {
      ...base,
      fetch: async (url: string, init?: RequestInit) => {
        if (url === KEY.token_uri && ++tokens > 1) throw new TypeError("offline marker@leak.example");
        const res = await base.fetch(url, init);
        // Once the group check has been answered, move the clock past the token's life.
        if ((init?.method ?? "GET") === "GET") vi.setSystemTime(Date.now() + 60 * 60_000);
        return res;
      },
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const run = await night([atlas("A-1"), atlas("N-1")], { google });
      expect(run.groupStepFailed).toBe(false);
      expect(run.detail).toContain("stopped, since Google could not be reached to sign in");
    } finally {
      vi.useRealTimers();
    }
    expect(await additions()).toEqual([]);
  });

  it("fails with fixed text when the key cannot sign", async () => {
    await baseline([atlas("A-1")]);
    const client = createGroupsClient({ key: { ...KEY, private_key: "not a key marker@leak.example" }, group: GROUP, fetch: fakeGoogle().fetch });
    await expect(client.checkGroup()).rejects.toThrow("could not sign in: the groups key is not usable");
  });
});

describe("the cap", () => {
  it("fails the step and adds nobody when more than the cap are to be added", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle();
    const many = Array.from({ length: 4 }, (_, i) => atlas(`N-${i}`));
    const run = await night([atlas("A-1"), ...many], { google, cap: 3 });
    expect(run.groupStepFailed).toBe(true);
    expect(run.detail).toContain("4 to add is more than the limit of 3; nobody added");
    expect(google.adds()).toEqual([]);
    expect(await additions()).toEqual([]);
  });

  it("adds exactly the cap", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle();
    await night([atlas("A-1"), ...Array.from({ length: 3 }, (_, i) => atlas(`N-${i}`))], { google, cap: 3 });
    expect(google.adds()).toHaveLength(3);
  });
});

describe("what Google answers to an addition", () => {
  const people = [atlas("N-1"), atlas("N-2"), atlas("N-3")];
  const run = async (add: (email: string) => Reply) => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle({ add });
    const result = await night([atlas("A-1"), ...people], { google });
    return { result, google };
  };

  it("sends the address in the body only, never in a URL", async () => {
    const { google } = await run(() => 200);
    for (const call of google.calls) expect(call.url).not.toContain("leak.example");
    expect(google.adds()[0]!.url).toBe(`https://admin.googleapis.com/admin/directory/v1/groups/${encodeURIComponent(GROUP)}/members`);
    expect(JSON.parse(google.adds()[0]!.body)).toEqual({ email: email("N-1"), role: "MEMBER" });
  });

  it("records 409 as added, counted apart", async () => {
    const { result } = await run((e) => (e === email("N-2") ? { status: 409, reason: "duplicate" } : 200));
    expect(result.detail).toContain("2 added, 1 already a member, 0 refused");
    expect(await additions()).toEqual([["N-1", "added"], ["N-2", "added"], ["N-3", "added"]]);
  });

  it("records a 409 whose reason is not a duplicate as a stop, not as added", async () => {
    const { result } = await run((e) => (e === email("N-2") ? { status: 409, reason: "conflict" } : 200));
    expect(result.groupStepFailed).toBe(false);
    expect(result.detail).toContain("409 for a reason other than a duplicate");
    expect(await additions()).toEqual([["N-1", "added"]]);
  });

  it("records a 404 as refused when the group still answers", async () => {
    const { result } = await run((e) => (e === email("N-2") ? 404 : 200));
    expect(result.groupStepFailed).toBe(false);
    expect(await additions()).toEqual([["N-1", "added"], ["N-2", "refused"], ["N-3", "added"]]);
  });

  it("records 400 as refused, and does not try it again", async () => {
    const { result } = await run((e) => (e === email("N-2") ? 400 : 200));
    expect(result.detail).toContain("2 added, 0 already a member, 1 refused");
    expect(await additions()).toEqual([["N-1", "added"], ["N-2", "refused"], ["N-3", "added"]]);
    const again = fakeGoogle();
    await night([atlas("A-1"), ...people], { google: again });
    expect(again.adds()).toEqual([]);
  });

  it.each<[string, Reply]>([
    ["401", 401],
    ["403 for permission", 403],
    ["403 for another reason", { status: 403, reason: "forbidden" }],
    ["an unexpected status", 418],
  ])("fails the step on %s and marks nobody it did not add", async (_name, reply) => {
    const { result } = await run((e) => (e === email("N-2") ? reply : 200));
    expect(result.groupStepFailed).toBe(true);
    expect(result.outcome).toBe("succeeded");
    expect(result.detail).toContain("1 added");
    expect(result.detail).toContain("2 not tried");
    expect(await additions()).toEqual([["N-1", "added"]]);
  });

  it.each<[string, Reply]>([
    ["429", 429],
    ["403 with a rate-limit reason", { status: 403, reason: "rateLimitExceeded" }],
    ["403 with a user rate-limit reason", { status: 403, reason: "userRateLimitExceeded" }],
    ["403 with a quota reason", { status: 403, reason: "quotaExceeded" }],
    ["a 409 that is not a duplicate", { status: 409, reason: "conflict" }],
  ])("stops without failing on %s, and the rest wait for the next night", async (_name, reply) => {
    const { result, google } = await run((e) => (e === email("N-2") ? reply : 200));
    expect(result.groupStepFailed).toBe(false);
    expect(result.detail).toContain("1 added");
    expect(result.detail).toContain("2 wait for the next night");
    expect(google.adds()).toHaveLength(2);
    expect(await additions()).toEqual([["N-1", "added"]]);
    // Tomorrow the two that waited are tried.
    const next = fakeGoogle();
    await night([atlas("A-1"), ...people], { google: next });
    expect(addedEmails(next).sort()).toEqual([email("N-2"), email("N-3")]);
  });
});

describe("no address is kept or told", () => {
  it("has a scan that would find an address if one were stored", async () => {
    await conn.run(`INSERT INTO person (display_name) VALUES ('control@leak.example')`);
    const [hit] = await rows(conn, `SELECT count(*) FROM "person" t WHERE CAST(t AS VARCHAR) ILIKE '%leak.example%'`);
    expect(hit![0]).toBe(1n);
  });

  it("is in no table, no run detail and no log, whatever Google answers", async () => {
    await baseline([atlas("A-1", { email: "marker-a1@leak.example" })]);
    const old = atlas("A-1", { email: "marker-a1@leak.example" });
    const replies: Array<[string, Reply, boolean]> = [
      ["200", 200, true],
      ["409 duplicate", { status: 409, reason: "duplicate" }, true],
      ["409 other", { status: 409, reason: "conflict" }, true],
      ["400", 400, true],
      ["403 rate", { status: 403, reason: "rateLimitExceeded" }, true],
      ["403 forbidden", { status: 403, reason: "forbidden" }, true],
      ["401", 401, true],
      ["404", 404, true],
      ["throw", "throw", true],
    ];
    let round = 0;
    for (const [name, reply] of replies) {
      round++;
      // Fresh ids and addresses each round, so each round really adds.
      const fresh = Array.from({ length: 3 }, (_, i) => atlas(`R${round}-${i}`, { email: `marker-r${round}-${i}@leak.example` }));
      const google = fakeGoogle({ add: (e) => (e === `marker-r${round}-1@leak.example` ? reply : 200) });
      await night([old, ...fresh], { google });
      expect([name, google.adds().length > 0]).toEqual([name, true]);
    }
    for (const [name, script] of [
      ["check throws", { check: "throw" }],
      ["check 403", { check: { status: 403, reason: "forbidden" } }],
      ["sign-in 500", { token: 500 }],
    ] as Array<[string, Parameters<typeof fakeGoogle>[0]]>) {
      round++;
      const fresh = Array.from({ length: 2 }, (_, i) => atlas(`R${round}-${i}`, { email: `marker-r${round}-${i}@leak.example` }));
      const google = fakeGoogle(script);
      await night([old, ...fresh], { google });
      expect([name, google.calls.length > 0]).toEqual([name, true]);
    }
    const tables = (await rows(conn, `SELECT table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE'`)).map((r) => String(r[0]));
    for (const table of tables) {
      const [hit] = await rows(conn, `SELECT count(*) FROM "${table}" t WHERE CAST(t AS VARCHAR) ILIKE '%leak.example%'`);
      expect([table, hit![0]]).toEqual([table, 0n]);
    }
    const [details] = await rows(conn, `SELECT count(*) FROM job_run WHERE detail ILIKE '%leak.example%'`);
    expect(details![0]).toBe(0n);
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.filter((line) => line.includes("leak.example"))).toEqual([]);
  });

  it("keeps the fixed text when the step breaks for a reason of its own", async () => {
    await baseline([atlas("A-1", { email: "marker-a1@leak.example" })]);
    await conn.run(`DROP TABLE announcement_addition`);
    const google = fakeGoogle();
    const broken = await night(
      [atlas("A-1", { email: "marker-a1@leak.example" }), atlas("R-1", { email: "marker-r1@leak.example" })],
      { google },
    );
    expect(broken.detail).toContain("announcements: failed for a reason Beeline did not expect");
    expect(broken.groupStepFailed).toBe(true);
    expect(logged.filter((line) => line.includes("leak.example"))).toEqual([]);
  });
});

describe("the empty fetch, redirects, the token address and shutdown", () => {
  it("takes no baseline from a fetch of nobody, so a later night still can", async () => {
    const google = fakeGoogle();
    const empty = await night([], { google });
    expect(empty.detail).toContain("no registrations fetched; baseline not taken, nobody added");
    const next = await night([atlas("A-1")], { google });
    expect(next.detail).toContain("baseline taken of 1 registrations");
  });

  it("refuses redirects on every request to Google", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle();
    await night([atlas("A-1"), atlas("N-1")], { google });
    expect(google.calls.length).toBeGreaterThan(2);
    expect(google.calls.map((c) => c.redirect)).toEqual(google.calls.map(() => "error"));
  });

  it("will not send the assertion to a token address that is not https", async () => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle();
    const run = await night([atlas("A-1"), atlas("N-1")], { google, clientKey: { ...KEY, token_uri: "http://token.test/token" } });
    expect(run.groupStepFailed).toBe(true);
    expect(run.detail).toContain("the groups key names a token address that is not https");
    expect(google.calls).toEqual([]);
  });

  it("records the run as interrupted, and keeps the person whose request was in flight, when shutdown comes during the step", async () => {
    await baseline([atlas("A-1")]);
    const stop = new AbortController();
    const google = fakeGoogle({ onRequest: (c) => void (c.method === "POST" && c.url !== KEY.token_uri && stop.abort()) });
    const run = await night([atlas("A-1"), atlas("N-1"), atlas("N-2")], { google, signal: stop.signal });
    expect(run.outcome).toBe("failed");
    expect(run.detail).toContain("interrupted");
    // The request was sent before the shutdown, so its outcome is unknown and the row stays.
    expect(await additions()).toEqual([["N-1", "added"]]);
  });
});

describe("recording before sending", () => {
  it("has the person recorded as added when the request reaches Google", async () => {
    await baseline([atlas("A-1")]);
    const seen: unknown[][][] = [];
    const google = fakeGoogle({
      onRequest: async (c) => {
        if (c.method === "POST" && c.url !== KEY.token_uri) seen.push(await additions());
      },
    });
    await night([atlas("A-1"), atlas("N-1")], { google });
    expect(seen).toEqual([[["N-1", "added"]]]);
  });

  it.each<[string, Reply]>([
    ["a rate limit", 429],
    ["a failure", 401],
    ["a 403 for permission", 403],
    ["a 409 that is not a duplicate", { status: 409, reason: "conflict" }],
  ])("leaves no row behind after %s", async (_name, reply) => {
    await baseline([atlas("A-1")]);
    const google = fakeGoogle({ add: () => reply });
    await night([atlas("A-1"), atlas("N-1")], { google });
    expect(await additions()).toEqual([]);
  });
});
