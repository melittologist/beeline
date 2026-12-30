import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { ACTING_COOKIE, IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { createKysely } from "../src/db.js";
import { mayEnterTrapSamples } from "../src/trap-sample.js";
import { decideTrapSampling } from "../src/trap-sampling.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * Staff and program leads deciding who may enter trap samples (beeline-3vs.1): the rule, the card on a
 * person's page, and what else about people a lead may open. Everyone is invented.
 */

const STAFF = 1;
const LEAD = 2;
const NEW = 3;
const TRAPPER = 4;
const DELEGATE = 5;
const t = en.trapSampling;

async function world() {
  const { instance, conn } = await createMemoryDb();
  await conn.run(`INSERT INTO person (entity_id, display_name) VALUES
    (${STAFF}, 'Sam Staff'), (${LEAD}, 'Lena Lead'), (${NEW}, 'Nia Newcomer'), (${TRAPPER}, 'Tess Trapper'), (${DELEGATE}, 'Del Delegate')`);
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${NEW}, 333, 'nia'), (${STAFF}, 111, 'samstaff')`);
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${STAFF})`);
  await conn.run(`INSERT INTO program_lead (program_id, person_id) SELECT entity_id, ${LEAD} FROM program WHERE code = 'BC'`);
  await conn.run(`INSERT INTO person_delegate (person_id, acts_for_id) VALUES (${DELEGATE}, ${LEAD})`);
  const sample = await insertCleanSample(conn, { collector_id: String(TRAPPER) });
  await conn.run(`DELETE FROM sample_method WHERE sample_id = ${sample}`);
  await conn.run(`INSERT INTO sample_method (sample_id, method_code) VALUES (${sample}, 'vane trap')`);
  return { conn, instance, db: createKysely(instance) };
}
type World = Awaited<ReturnType<typeof world>>;

const events = (w: World) => rows(w.conn, `SELECT person_id, granted, decided_by FROM person_trap_sampling_change ORDER BY entity_id`);
const may = (w: World, id: number) => mayEnterTrapSamples(w.conn, id, false);

describe("who may enter trap samples", () => {
  it("lets in leads and trappers with nothing decided, and nobody else", async () => {
    const w = await world();
    expect(await Promise.all([LEAD, TRAPPER, NEW, DELEGATE].map((id) => may(w, id)))).toEqual([true, true, false, false]);
  });

  it("lets a newcomer in, and stops them again, keeping both decisions", async () => {
    const w = await world();
    expect(await decideTrapSampling(w.db, { personId: NEW, granted: true, decidedBy: "lena" })).toEqual({ ok: true, outcome: "saved" });
    expect(await may(w, NEW)).toBe(true);
    expect(await decideTrapSampling(w.db, { personId: NEW, granted: false, decidedBy: "samstaff" })).toEqual({ ok: true, outcome: "saved" });
    expect(await may(w, NEW)).toBe(false);
    expect(await events(w)).toEqual([[NEW, true, "lena"], [NEW, false, "samstaff"]]);
  });

  it("stops somebody who has trapped, and lets them back", async () => {
    const w = await world();
    await decideTrapSampling(w.db, { personId: TRAPPER, granted: false, decidedBy: "lena" });
    expect(await may(w, TRAPPER)).toBe(false);
    await decideTrapSampling(w.db, { personId: TRAPPER, granted: true, decidedBy: "lena" });
    expect(await may(w, TRAPPER)).toBe(true);
  });

  it("records nothing for what is already so", async () => {
    const w = await world();
    expect(await decideTrapSampling(w.db, { personId: TRAPPER, granted: true, decidedBy: "lena" })).toEqual({ ok: true, outcome: "unchanged" });
    expect(await decideTrapSampling(w.db, { personId: NEW, granted: false, decidedBy: "lena" })).toEqual({ ok: true, outcome: "unchanged" });
    expect(await events(w)).toEqual([]);
  });

  it("has nothing to decide about staff and leads, and knows no stranger", async () => {
    const w = await world();
    for (const id of [STAFF, LEAD]) {
      expect(await decideTrapSampling(w.db, { personId: id, granted: false, decidedBy: "lena" })).toEqual({ ok: false, refusal: "always" });
    }
    expect(await decideTrapSampling(w.db, { personId: 99, granted: true, decidedBy: "lena" })).toEqual({ ok: false, refusal: "unknown_person" });
    expect(await events(w)).toEqual([]);
  });

  it("goes back to the decision when somebody stops leading", async () => {
    const w = await world();
    await decideTrapSampling(w.db, { personId: NEW, granted: true, decidedBy: "samstaff" });
    await decideTrapSampling(w.db, { personId: NEW, granted: false, decidedBy: "samstaff" });
    await w.conn.run(`INSERT INTO program_lead (program_id, person_id) SELECT entity_id, ${NEW} FROM program WHERE code = 'OBA'`);
    expect(await may(w, NEW)).toBe(true);
    await w.conn.run(`DELETE FROM program_lead WHERE person_id = ${NEW}`);
    expect(await may(w, NEW)).toBe(false);
  });
});

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const ORIGIN = "http://localhost:3054";

async function as(personId: number, w?: World, cookie?: string) {
  const store = w ?? (await world());
  const app = createApp({
    ...(await scratchPaths()),
    db: store.db,
    config: { environment: "sandbox" as const, origin: ORIGIN },
    inat: unusedInat,
    resolveSession: async () => ({ personId, login: `login${personId}`, iconUrl: null }),
    conn: store.conn,
    printConn: store.conn,
  });
  const headers: Record<string, string> = cookie === undefined ? {} : { cookie };
  return {
    w: store,
    get: (path: string) => app.request(path, { headers }),
    post: (path: string, body: Record<string, string>) =>
      app.request(path, {
        method: "POST",
        headers: { ...headers, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body),
      }),
  };
}

const NIA = "/people/nia";
const DECIDE = `${NIA}/trap-sampling`;

describe("deciding on a person's page", () => {
  it.each([["staff", STAFF], ["a lead of another program", LEAD]])("lets %s allow a newcomer and stop a trapper", async (_, who) => {
    const { w, get, post } = await as(who);
    expect(await (await get(NIA)).text()).toContain(t.why.none);
    expect(await (await post(DECIDE, { granted: "yes" })).text()).toContain(t.savedAllowed("Nia Newcomer"));
    expect(await (await get(NIA)).text()).toContain(`Allowed by login${who} on`);
    expect(await (await post(`/people/${TRAPPER}/trap-sampling`, { granted: "no" })).text()).toContain(t.savedStopped("Tess Trapper"));
    expect(await events(w)).toEqual([[NEW, true, `login${who}`], [TRAPPER, false, `login${who}`]]);
  });

  it("lets a lead change what staff decided, and staff what a lead did", async () => {
    const w = await world();
    const [staff, lead] = [await as(STAFF, w), await as(LEAD, w)];
    await staff.post(DECIDE, { granted: "yes" });
    await lead.post(DECIDE, { granted: "no" });
    expect(await may(w, NEW)).toBe(false);
    await staff.post(DECIDE, { granted: "yes" });
    expect(await may(w, NEW)).toBe(true);
  });

  it("offers no button for staff or a lead", async () => {
    const { get } = await as(STAFF);
    for (const [path, why] of [["/people/samstaff", t.why.staff], [`/people/${LEAD}`, t.why.leads]] as const) {
      const body = await (await get(path)).text();
      expect(body).toContain(why);
      expect(body).not.toContain('/trap-sampling"');
    }
  });

  it("refuses a choice that is neither, and a person nobody has heard of", async () => {
    const { w, post } = await as(LEAD);
    expect((await post(DECIDE, { granted: "maybe" })).status).toBe(400);
    expect((await post("/people/999/trap-sampling", { granted: "yes" })).status).toBe(404);
    expect(await events(w)).toEqual([]);
  });

  it("opens the trap form to somebody let in, and closes it to somebody stopped", async () => {
    const w = await world();
    const form = async (who: number) => (await (await as(who, w)).get("/trap-samples/new")).status;
    expect([await form(NEW), await form(TRAPPER)]).toEqual([404, 200]);
    const lead = await as(LEAD, w);
    await lead.post(DECIDE, { granted: "yes" });
    await lead.post(`/people/${TRAPPER}/trap-sampling`, { granted: "no" });
    expect([await form(NEW), await form(TRAPPER)]).toEqual([200, 404]);
  });
});

describe("what a program's lead may open", () => {
  it("opens the People list and a person's page, without staff's tools", async () => {
    const { get } = await as(LEAD);
    const list = await get("/people");
    expect(list.status).toBe(200);
    const listed = await list.text();
    expect(listed).toContain(`href="${NIA}"`);
    for (const staffs of ["/people/new", "/people.csv", "/unclaimed", "/registrations"]) expect(listed).not.toContain(`href="${staffs}`);
    const body = await (await get(NIA)).text();
    expect(body).toContain("Nia Newcomer");
    // Of the forms that act on the person, only the one.
    expect([...body.matchAll(/action="(\/people\/[^"]*)"/g)].map((found) => found[1])).toEqual([DECIDE]);
    expect(body).not.toContain(en.people.history.heading);
    expect(await (await get("/programs/BC")).text()).toContain(`href="/people/${LEAD}"`);
  });

  it("does not let a lead ask for the accounts that look wrong", async () => {
    const w = await world();
    // The old system's records, which the account check weighs an account against: Nia's say another login.
    await w.conn.run(`CREATE TABLE legacy_person_map AS SELECT ${NEW} AS person_id, 'Nia' AS fn, 'Newcomer' AS ln`);
    await w.conn.run(`CREATE TABLE legacy_occurrence AS
      SELECT 'Nia' AS firstName, 'Newcomer' AS lastName, 'busierlogin' AS userLogin, '999' AS userId FROM range(40)`);
    const [staff, lead] = [await as(STAFF, w), await as(LEAD, w)];
    const asked = async (who: typeof staff) => await (await who.get("/people?suspect=1")).text();
    const staffs = await asked(staff);
    expect(staffs).toContain("Nia Newcomer");
    expect(staffs).not.toContain("Tess Trapper");
    const leads = await asked(lead);
    expect(leads).toContain("Tess Trapper");
    expect(leads).not.toContain(en.people.onlySuspect);
  });

  it("refuses a lead every other route about people", async () => {
    const { w, get, post } = await as(LEAD);
    for (const path of ["/people.csv", "/people/new", "/unclaimed", "/registrations"]) expect((await get(path)).status, path).toBe(403);
    const routes = ["account", "names", "orcid", "mailing", "expert", "membership", "admin", "delegate", "leads", "impersonate", "keys/abc/revoke"];
    for (const route of routes) expect((await post(`${NIA}/${route}`, { admin: "yes", reason: "x" })).status, route).toBe(403);
    for (const path of ["/people/new", "/unclaimed/333/connect", "/unclaimed/333/add"]) expect((await post(path, { account: "x" })).status, path).toBe(403);
    expect(await rows(w.conn, `SELECT person_id FROM person_admin`)).toEqual([[STAFF]]);
  });

  it.each([
    ["a volunteer", NEW, undefined],
    ["a trapper", TRAPPER, undefined],
    ["somebody acting for a lead", DELEGATE, `${ACTING_COOKIE}=${encodeURIComponent("Lena Lead")}`],
    ["staff viewing as a volunteer", STAFF, `${IMPERSONATING_COOKIE}=${encodeURIComponent("Tess Trapper")}`],
  ])("opens nothing to %s", async (_, who, cookie) => {
    const { w, get, post } = await as(who, undefined, cookie);
    for (const path of ["/people", NIA]) expect((await get(path)).status, path).toBe(403);
    expect((await post(DECIDE, { granted: "yes" })).status).toBe(403);
    const glossary = await (await get("/glossary")).text();
    expect(glossary).not.toContain('href="/people"');
    // The cookie took effect, so the refusals above were the acting person's and not a plain volunteer's.
    expect(glossary.includes("acting-banner")).toBe(cookie !== undefined);
    expect(await events(w)).toEqual([]);
  });

  it("shows staff viewing as a lead the lead's page, and refuses the change", async () => {
    const { w, get, post } = await as(STAFF, undefined, `${IMPERSONATING_COOKIE}=${encodeURIComponent("Lena Lead")}`);
    const body = await (await get(NIA)).text();
    expect(body).toContain(t.why.none);
    expect(body).not.toContain(`${NIA}/admin`);
    expect((await post(DECIDE, { granted: "yes" })).status).toBe(403);
    expect(await events(w)).toEqual([]);
  });
});
