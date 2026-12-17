import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGroupsClient } from "../src/announcements.js";
import { configFromEnv } from "../src/app/config.js";
import { createDecisionQueue, type DecisionQueue } from "../src/app/decision-queue.js";
import { duckdbReader, recordPersonChanges } from "../src/person-change.js";
import { upsertOverlay } from "../src/person-overlay.js";
import { runJob } from "../src/app/jobs/framework.js";
import { buildJobs } from "../src/app/jobs/registry.js";
import { createKysely } from "../src/db.js";
import type { Registrant, RegistrantAddress } from "../src/ideal-logic.js";
import {
  decideFromRegistration,
  parseMembershipFromRegistrationMode,
  runMembershipFromRegistration,
  type MembershipFromRegistrationMode,
} from "../src/membership-from-registration.js";
import type { Database } from "../src/model.js";
import { createMemoryDb, rows } from "./helpers.js";

/**
 * Setting a membership from the registration (beeline-w8ab.11), through the
 * real nightly job with a fake Ideal Logic and no network. The addresses here
 * carry markers so the privacy test can search for them.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  client_email: "groups@example.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  token_uri: "https://token.test/token",
};
const EMAIL_KEY = Buffer.alloc(48, 7);
const MARKERS = ["9 Markerstrasse", "Markerville", "99999-MARK", "marker-person@leak.example"];

let conn: DuckDBConnection;
let db: Kysely<Database>;
let dir: string;
let overlay: string;
let curated: string;
let changes: string;
const logged: string[] = [];

beforeEach(async () => {
  const m = await createMemoryDb();
  conn = m.conn;
  db = createKysely(m.instance);
  dir = await mkdtemp(join(tmpdir(), "beeline-membership-"));
  overlay = join(dir, "person-overlay.csv");
  curated = join(dir, "curated-overlay.csv");
  changes = join(dir, "person-change.csv");
  logged.length = 0;
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  }
});
afterEach(() => vi.restoreAllMocks());

const where = (stateProvince: string | null, country: "USA" | "CAN" | null = "USA"): RegistrantAddress => ({
  street: MARKERS[0]!,
  city: MARKERS[1]!,
  stateProvince,
  postalCode: MARKERS[2]!,
  country,
});
const reg = (id: string, over: Partial<Registrant> = {}): Registrant => ({
  id,
  givenName: "Given",
  familyName: `Family${id}`,
  atlases: [],
  inatHandle: null,
  email: MARKERS[3]!,
  address: where("NV"),
  ...over,
});

/** A person linked to a registration, with no membership. */
async function person(name: string, registrationId: string | null) {
  await conn.run(`INSERT INTO person (display_name) VALUES ('${name}')`);
  const [p] = await rows(conn, `SELECT max(entity_id) FROM person`);
  if (registrationId !== null) {
    await conn.run(`INSERT INTO person_registration_event (person_id, ideal_logic_id, evidence, decided_by) VALUES (${p![0]}, '${registrationId}', 'staff', 'test')`);
  }
  return Number(p![0]);
}
const membershipOf = async (name: string) =>
  (await rows(conn, `SELECT pr.code FROM person p JOIN person_membership m ON m.person_id = p.entity_id JOIN program pr ON pr.entity_id = m.program_id WHERE p.display_name = '${name}'`)).map((r) => r[0]);

interface Night {
  detail: string;
  outcome: string;
  stepFailed: boolean | null;
  adds: string[];
}

async function night(registrants: Registrant[], mode: MembershipFromRegistrationMode, announce = false, queue?: DecisionQueue, changeLogPath?: string): Promise<Night> {
  const calls: string[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === KEY.token_uri) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
    if ((init?.method ?? "GET") === "GET") return new Response("{}", { status: 200 });
    calls.push(String(init?.body));
    return new Response("{}", { status: 200 });
  };
  const config = {
    ...configFromEnv({ BEELINE_ORIGIN: "https://melittologist.org" }),
    idealLogic: { fetchRegistrants: async () => registrants } as never,
    registrationEmailKey: EMAIL_KEY,
    personOverlayPath: overlay,
    personChangesPath: changeLogPath ?? changes,
    membershipFromRegistration: mode,
    announcements: announce
      ? { mode: "add" as const, cap: 25, client: createGroupsClient({ key: KEY, group: "announcements@group.test", fetch: fetchFn }), pauseMs: 0 }
      : null,
  };
  const job = buildJobs(config, { decisionQueue: queue, curatedOverlayPath: curated }).find((j) => j.name === "ideal-logic-registrants")!;
  await runJob({ db, conn }, job);
  const [run] = await rows(conn, `SELECT entity_id, outcome, detail FROM job_run WHERE job_name = 'ideal-logic-registrants' ORDER BY entity_id DESC LIMIT 1`);
  const step = await rows(conn, `SELECT failed FROM job_step WHERE job_run_id = ${run![0]} AND label = 'memberships from registrations'`);
  return {
    detail: String(run![2]),
    outcome: String(run![1]),
    stepFailed: step.length === 0 ? null : Boolean(step[0]![0]),
    adds: calls.map((b) => (JSON.parse(b) as { email: string }).email),
  };
}

describe("what one registration says", () => {
  it.each<[string, string | null, string[], string | null]>([
    ["address atlas, no answers", "OBA", [], "OBA"],
    ["address atlas, only No Atlas Affiliation", "OBA", ["MM"], "OBA"],
    ["answers include the address atlas", "OBA", ["WaBA", "OBA"], "OBA"],
    ["answers do not include the address atlas", "OBA", ["WaBA"], null],
    ["no address atlas, one answer", null, ["WaBA"], "WaBA"],
    ["no address atlas, one answer beside No Atlas Affiliation", null, ["MM", "WaBA"], "WaBA"],
    ["no address atlas, several answers", null, ["WaBA", "OBA"], null],
    ["no address atlas, no answers", null, [], "MM"],
    ["no address atlas, only No Atlas Affiliation", null, ["MM"], "MM"],
  ])("%s", (_name, address, answers, expected) => {
    const d = decideFromRegistration(address, answers);
    expect(d.kind === "set" ? d.program : null).toBe(expected);
  });

  it("rejects a mode it does not know", () => {
    expect(parseMembershipFromRegistrationMode(undefined)).toBe("off");
    expect(parseMembershipFromRegistrationMode(" Dry-Run ")).toBe("dry-run");
    expect(() => parseMembershipFromRegistrationMode("yes")).toThrow(/off, dry-run or on/);
    expect(configFromEnv({ BEELINE_ORIGIN: "https://melittologist.org", MEMBERSHIP_FROM_REGISTRATION: "on" }).membershipFromRegistration).toBe("on");
  });
});

describe("the nightly job", () => {
  const cases: Array<[string, Partial<Registrant>, string | null]> = [
    ["address atlas, no answers", { address: where("OR") }, "OBA"],
    ["a Canadian province", { address: where("BC", "CAN") }, "BC"],
    ["no atlas covers the state, no answers", { address: where("NV") }, "MM"],
    ["no address", { address: null }, "MM"],
    ["a state of one country under another's name", { address: where("OR", "CAN") }, "MM"],
    ["no atlas covers the state, one answer", { address: where("NV"), atlases: ["WaBA"] }, "WaBA"],
    ["no atlas covers the state, several answers", { address: where("NV"), atlases: ["WaBA", "OBA"] }, null],
    ["address and answer agree", { address: where("OR"), atlases: ["OBA", "ID"] }, "OBA"],
    ["address and answer disagree", { address: where("OR"), atlases: ["WaBA"] }, null],
    ["address atlas, answered No Atlas Affiliation", { address: where("WA"), atlases: ["MM"] }, "WaBA"],
  ];
  it.each(cases)("%s", async (_name, over, expected) => {
    await person("Pat Linked", "R-1");
    const run = await night([reg("R-1", over)], "on");
    expect(await membershipOf("Pat Linked")).toEqual(expected === null ? [] : [expected]);
    expect(run.stepFailed).toBe(false);
    expect(run.outcome).toBe("succeeded");
  });

  it("writes the store and the change log with the job as author, and not the overlay", async () => {
    await person("Pat Linked", "R-1");
    await night([reg("R-1", { address: where("OR") })], "on");
    await expect(readFile(overlay, "utf8")).rejects.toThrow();
    const log = await readFile(changes, "utf8");
    expect(log).toContain("name:Pat Linked");
    expect(log).toContain("ideal_logic_registrants");
    expect(log).toContain("Beeline nightly (Ideal Logic)");
    expect(log).toContain("home address and atlas answer");
  });

  it("leaves for staff a person the change log cannot name, and counts them", async () => {
    await person("Pat Twin", "R-1");
    await person("Pat Twin", null);
    const run = await night([reg("R-1", { address: where("OR") })], "on");
    expect((await rows(conn, `SELECT count(*) FROM person_membership`))[0]![0]).toBe(0n);
    expect(run.detail).toContain("memberships: 0 set");
    expect(run.detail).toContain("1 left for staff (no name to log under)");
  });

  it("writes the log before the store: a failed insert leaves entries that reconciliation corrects", async () => {
    await person("Pat Linked", "R-1");
    const failing = new Proxy(conn, {
      get(target, key) {
        if (key === "run") {
          return (sql: string, ...rest: unknown[]) =>
            sql.includes("INSERT INTO person_membership") ? Promise.reject(new Error("boom")) : (target.run as (...a: unknown[]) => unknown)(sql, ...rest);
        }
        const value = (target as unknown as Record<PropertyKey, unknown>)[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(
      runMembershipFromRegistration(db, failing, [reg("R-1", { address: where("OR") })], "on", { overlay, curatedOverlay: curated, changeLog: changes }),
    ).rejects.toThrow("boom");
    expect(await membershipOf("Pat Linked")).toEqual([]);
    expect(await readFile(changes, "utf8")).toContain("ideal_logic_registrants");
    // The startup pass compares the store with what the log last said, and records the difference.
    const reconciled = await recordPersonChanges(duckdbReader(conn), changes, { source: "reconcile" });
    expect(reconciled.appended).toBeGreaterThan(0);
    // The membership the log holds is recorded as gone: an entry from the startup pass, from the atlas the log holds to nothing.
    const entry = (await readFile(changes, "utf8")).split("\n").find((l) => l.includes(",membership,") && l.includes("reconcile"));
    expect(entry).toBeDefined();
    expect(entry).toContain(",membership,OBA,,");
  });

  it("sets no membership when the change log cannot be written", async () => {
    await person("Pat Linked", "R-1");
    const run = await night([reg("R-1", { address: where("OR") })], "on", false, undefined, dir);
    expect(run.stepFailed).toBe(true);
    expect(await membershipOf("Pat Linked")).toEqual([]);
  });

  it("sets nothing for a person staff unlink before the job's turn", async () => {
    await person("Pat Linked", "R-1");
    const queue = createDecisionQueue();
    const turn: DecisionQueue = (work) => {
      void queue(async () => {
        await conn.run(`INSERT INTO person_registration_event (person_id, ideal_logic_id, evidence, decided_by) SELECT entity_id, NULL, 'staff', 'staff' FROM person WHERE display_name = 'Pat Linked'`);
      });
      return queue(work);
    };
    const run = await night([reg("R-1", { address: where("OR") })], "on", false, turn);
    expect(await membershipOf("Pat Linked")).toEqual([]);
    expect(run.detail).toContain("memberships: 0 set");
  });

  it("reads a state where the registration has no street", async () => {
    await person("Pat Linked", "R-1");
    await night([reg("R-1", { address: null, region: { country: "USA", stateProvince: "WA", contradicted: false } })], "on");
    expect(await membershipOf("Pat Linked")).toEqual(["WaBA"]);
  });

  it("takes a US state beside a Canadian postal code for no address atlas", async () => {
    await person("Pat Linked", "R-1");
    await night([reg("R-1", { region: { country: "USA", stateProvince: "OR", contradicted: true } })], "on");
    expect(await membershipOf("Pat Linked")).toEqual(["MM"]);
  });

  it("counts, in on mode, what it set, left for staff and found ambiguous", async () => {
    await person("Pat One", "R-1");
    await person("Pat Two", "R-2");
    await person("Pat Three", "R-3");
    await person("Pat Four", "R-4");
    await person("Pat Five", "R-5");
    const run = await night(
      [
        reg("R-1", { address: where("OR") }),
        reg("R-2", { address: where("OR") }),
        reg("R-3", { address: null }),
        reg("R-4", { address: where("OR"), atlases: ["WaBA"] }),
        reg("R-5", { address: null, atlases: ["OBA", "ID"] }),
      ],
      "on",
    );
    expect(run.detail).toContain("memberships: 3 set (MM 1: 0 in a place with no atlas, 1 with no usable address, OBA 2), 1 left for staff (address and answer disagree), 1 ambiguous");
  });

  it("gives two people sharing a registration the same answer", async () => {
    await person("Pat One", "H-1");
    await person("Pat Two", "H-1");
    await night([reg("H-1", { address: where("ID") })], "on");
    expect(await membershipOf("Pat One")).toEqual(["ID"]);
    expect(await membershipOf("Pat Two")).toEqual(["ID"]);
  });

  it("never changes a membership that exists", async () => {
    const id = await person("Pat Linked", "R-1");
    await conn.run(`INSERT INTO person_membership (person_id, program_id) SELECT ${id}, entity_id FROM program WHERE code = 'WaBA'`);
    const run = await night([reg("R-1", { address: where("OR") })], "on");
    expect(await membershipOf("Pat Linked")).toEqual(["WaBA"]);
    expect(run.detail).toContain("memberships: 0 set");
    await expect(readFile(overlay, "utf8")).rejects.toThrow();
  });

  const HEADER = "person_ref,field,value,author,reason\n";
  it("never fills a membership staff cleared in the overlay", async () => {
    await person("Pat Linked", "R-1");
    await writeFile(overlay, `${HEADER}name:Pat Linked,home_atlas,,staff,asked to be left out\n`);
    const run = await night([reg("R-1", { address: where("OR") })], "on");
    expect(await membershipOf("Pat Linked")).toEqual([]);
    expect(run.detail).toContain("1 already decided by staff");
  });

  it("respects a clear written under a person's old name, after a rename", async () => {
    await person("Pat New", "R-1");
    await writeFile(
      overlay,
      `${HEADER}name:Pat Old,display_name,Pat New,staff,renamed\nname:Pat Old,home_atlas,,staff,asked to be left out\n`,
    );
    await night([reg("R-1", { address: where("OR") })], "on");
    expect(await membershipOf("Pat New")).toEqual([]);
  });

  it("respects a row that names the person by their iNaturalist account", async () => {
    const id = await person("Pat Linked", "R-1");
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${id}, 424242, 'patlinked')`);
    await writeFile(overlay, `${HEADER}inat:424242,home_atlas,,staff,asked to be left out\n`);
    await night([reg("R-1", { address: where("OR") })], "on");
    expect(await membershipOf("Pat Linked")).toEqual([]);
  });

  it("respects a row in the curated file", async () => {
    await person("Pat Linked", "R-1");
    await writeFile(curated, `${HEADER}name:Pat Linked,home_atlas,WaBA,staff,decided in git\n`);
    await night([reg("R-1", { address: where("OR") })], "on");
    expect(await membershipOf("Pat Linked")).toEqual([]);
  });

  it("leaves a staff decision made between its deciding and its writing standing", async () => {
    await person("Pat One", "R-1");
    await person("Pat Two", "R-2");
    const queue = createDecisionQueue();
    // The job decides before it takes its turn; staff's turn is queued first.
    const turn: DecisionQueue = (work) => {
      void queue(async () => {
        await conn.run(`INSERT INTO person_membership (person_id, program_id) SELECT p.entity_id, a.entity_id FROM person p, program a WHERE p.display_name = 'Pat One' AND a.code = 'ID'`);
        await upsertOverlay(overlay, [{ person_ref: "name:Pat Two", field: "home_atlas", value: "", author: "staff", reason: "left out" }]);
      });
      return queue(work);
    };
    const run = await night([reg("R-1", { address: where("OR") }), reg("R-2", { address: where("OR") })], "on", false, turn);
    expect(await membershipOf("Pat One")).toEqual(["ID"]);
    expect(await membershipOf("Pat Two")).toEqual([]);
    expect(run.detail).toContain("memberships: 0 set");
    expect(run.detail).toContain("1 already decided by staff");
  });

  it("ignores a person linked to nothing, and a registration that left the fetch", async () => {
    await person("Pat Unlinked", null);
    await person("Pat Gone", "R-9");
    const run = await night([reg("R-1", { address: where("OR") })], "on");
    expect(await membershipOf("Pat Unlinked")).toEqual([]);
    expect(await membershipOf("Pat Gone")).toEqual([]);
    expect(run.detail).toContain("memberships: 0 set");
  });

  it("sets nothing a second night, since the person now has one", async () => {
    await person("Pat Linked", "R-1");
    await night([reg("R-1", { address: where("OR") })], "on");
    const again = await night([reg("R-1", { address: where("WA") })], "on");
    expect(await membershipOf("Pat Linked")).toEqual(["OBA"]);
    expect(again.detail).toContain("memberships: 0 set");
  });
});

describe("the modes", () => {
  it("says it is off and does nothing", async () => {
    await person("Pat Linked", "R-1");
    const run = await night([reg("R-1", { address: where("OR") })], "off");
    expect(run.detail).toContain("memberships: off");
    expect(await membershipOf("Pat Linked")).toEqual([]);
    await expect(readFile(overlay, "utf8")).rejects.toThrow();
  });

  it("in dry-run counts what would be set and writes nothing", async () => {
    await person("Pat Linked", "R-1");
    const run = await night([reg("R-1", { address: where("OR") })], "dry-run");
    expect(run.detail).toContain("memberships: 1 would be set (OBA 1), 0 left for staff (address and answer disagree), 0 ambiguous");
    expect(await membershipOf("Pat Linked")).toEqual([]);
    await expect(readFile(changes, "utf8")).rejects.toThrow();
  });
});

describe("the announcements group", () => {
  it("adds a new registration's person the same night they are given a membership", async () => {
    // The first night takes the baseline and adds nobody.
    await night([reg("A-1")], "on", true);
    await person("Pat Linked", "N-1");
    const registrants = [reg("A-1"), reg("N-1", { email: "new-member@leak.example", address: where("OR") })];
    const second = await night(registrants, "on", true);
    expect(await membershipOf("Pat Linked")).toEqual(["OBA"]);
    expect(second.adds).toEqual(["new-member@leak.example"]);
  });

  it("does not add that person while the step is off", async () => {
    await night([reg("A-1")], "off", true);
    await person("Pat Linked", "N-1");
    const second = await night([reg("A-1"), reg("N-1", { email: "new-member@leak.example", address: where("OR") })], "off", true);
    expect(second.adds).toEqual([]);
  });
});

describe("addresses are never kept", () => {
  /** Every row of every table, the files, the job detail and the log, as one text. */
  async function everything(): Promise<string> {
    const parts: string[] = [];
    const tables = await rows(conn, `SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND table_type = 'BASE TABLE'`);
    for (const [t] of tables) {
      const all = await rows(conn, `SELECT * FROM "${String(t)}"`);
      parts.push(JSON.stringify(all, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    }
    for (const f of [overlay, changes]) parts.push(await readFile(f, "utf8").catch((err: NodeJS.ErrnoException) => { if (err.code !== "ENOENT") throw err; return ""; }));
    parts.push(...logged);
    return parts.join("\n");
  }

  it("holds no address or email address anywhere after a night that set memberships", async () => {
    await person("Pat One", "R-1");
    await person("Pat Two", "R-2");
    const run = await night([reg("R-1", { address: where("OR") }), reg("R-2", { address: null })], "on", true);
    expect(run.detail).toContain("2 set");
    const all = await everything();
    for (const marker of MARKERS) expect(all).not.toContain(marker);
    // The scan sees a marker where there is one.
    await conn.run(`INSERT INTO person (display_name) VALUES ('${MARKERS[3]}')`);
    expect(await everything()).toContain(MARKERS[3]);
  });

  it("holds none after a dry run", async () => {
    await person("Pat One", "R-1");
    await night([reg("R-1", { address: where("OR") })], "dry-run");
    const all = await everything();
    for (const marker of MARKERS) expect(all).not.toContain(marker);
  });

  it("says nothing of an address when the write fails after the decision", async () => {
    await person("Pat One", "R-1");
    // The change log is a directory, so the write fails once the decision is made.
    const run = await night([reg("R-1", { address: where("OR") })], "on", true, undefined, dir);
    expect(run.stepFailed).toBe(true);
    expect(run.detail).toContain("memberships: failed for a reason Beeline did not expect");
    expect(logged.some((l) => l.includes("memberships step failed:"))).toBe(true);
    const all = await everything();
    expect(all.length).toBeGreaterThan(1000);
    for (const marker of MARKERS) expect(all).not.toContain(marker);
  });
});

describe("the Master Melittology split", () => {
  it("says why a person was given it, in dry-run and on", async () => {
    await person("Pat One", "R-1");
    await person("Pat Two", "R-2");
    await person("Pat Three", "R-3");
    const registrants = [reg("R-1", { address: where("NV") }), reg("R-2", { address: null }), reg("R-3", { address: where("ZZ") })];
    const dry = await night(registrants, "dry-run");
    expect(dry.detail).toContain("3 would be set (MM 3: 1 in a place with no atlas, 2 with no usable address)");
    const on = await night(registrants, "on");
    expect(on.detail).toContain("3 set (MM 3: 1 in a place with no atlas, 2 with no usable address)");
  });
});
