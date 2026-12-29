import { describe, expect, it } from "vitest";
import type { InatClient } from "../src/app/auth.js";
import { ACTING_COOKIE, IMPERSONATING_COOKIE } from "../src/app/acting.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { createKysely } from "../src/db.js";
import { mayEnterTrapSamples } from "../src/trap-sample.js";
import { decideTrapSampling, listTrapSamplers } from "../src/trap-sampling.js";
import { createMemoryDb, insertCleanSample, rows, scratchPaths } from "./helpers.js";

/**
 * Staff and program leads deciding who may enter trap samples (beeline-3vs.1): the rule, the page for staff and leads,
 * and the card on a person's page. Everyone is invented.
 */

const STAFF = 1;
const LEAD = 2;
const NEW = 3;
const TRAPPER = 4;
const DELEGATE = 5;
const PAGE = "/trap-samples/people";
const t = en.trapSamplers;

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

const events = (w: World) => rows(w.conn, `SELECT person_id, granted, decided_by FROM person_trap_sampling_event ORDER BY entity_id`);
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

  it("lists trappers and everyone decided about, without staff and leads", async () => {
    const w = await world();
    await decideTrapSampling(w.db, { personId: NEW, granted: true, decidedBy: "samstaff" });
    expect((await listTrapSamplers(w.db)).map((p) => [p.name, p.standing.basis])).toEqual([["Nia Newcomer", "granted"], ["Tess Trapper", "trapped"]]);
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

describe("the page for staff and leads", () => {
  it.each([["staff", STAFF], ["a lead", LEAD]])("lets %s allow a newcomer by name and stop a trapper", async (_, who) => {
    const { w, get, post } = await as(who);
    expect(await (await get(PAGE)).text()).toContain("Tess Trapper");
    const allowed = await post(PAGE, { person: "nia newcomer", granted: "yes" });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain(t.savedAllowed("Nia Newcomer"));
    expect(await (await post(PAGE, { person: String(TRAPPER), granted: "no" })).text()).toContain(t.savedStopped("Tess Trapper"));
    expect(await events(w)).toEqual([[NEW, true, `login${who}`], [TRAPPER, false, `login${who}`]]);
  });

  it("lets a lead change what staff decided, and staff what a lead did", async () => {
    const w = await world();
    const staff = await as(STAFF, w);
    const lead = await as(LEAD, w);
    await staff.post(PAGE, { person: String(NEW), granted: "yes" });
    await lead.post(PAGE, { person: String(NEW), granted: "no" });
    expect(await may(w, NEW)).toBe(false);
    await staff.post(PAGE, { person: String(NEW), granted: "yes" });
    expect(await may(w, NEW)).toBe(true);
  });

  it.each([["a volunteer", NEW], ["a trapper", TRAPPER]])("does not exist for %s", async (_, who) => {
    const { w, get, post } = await as(who);
    expect((await get(PAGE)).status).toBe(404);
    expect((await post(PAGE, { person: "Nia Newcomer", granted: "yes" })).status).toBe(404);
    expect(await events(w)).toEqual([]);
  });

  it("does not exist for somebody acting for a lead", async () => {
    const { w, get, post } = await as(DELEGATE, undefined, `${ACTING_COOKIE}=${encodeURIComponent("Lena Lead")}`);
    expect((await get(PAGE)).status).toBe(404);
    expect((await post(PAGE, { person: "Nia Newcomer", granted: "yes" })).status).toBe(404);
    expect(await events(w)).toEqual([]);
  });

  it("shows staff viewing as a lead the lead's page, and refuses the change", async () => {
    const { w, get, post } = await as(STAFF, undefined, `${IMPERSONATING_COOKIE}=${encodeURIComponent("Lena Lead")}`);
    expect((await get(PAGE)).status).toBe(200);
    expect((await post(PAGE, { person: "Nia Newcomer", granted: "yes" })).status).toBe(403);
    expect(await events(w)).toEqual([]);
  });

  it("refuses a name nobody has, an empty box and a choice that is neither", async () => {
    const { w, post } = await as(LEAD);
    const unknown = await post(PAGE, { person: "Zed Nobody", granted: "yes" });
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("Beeline has nobody called Zed Nobody; ask staff to add them.");
    expect(await (await post(PAGE, { person: " ", granted: "yes" })).text()).toContain(t.nameMissing);
    expect((await post(PAGE, { person: "Nia Newcomer", granted: "maybe" })).status).toBe(400);
    expect(await events(w)).toEqual([]);
  });

  it("is linked from a program's page for staff and leads only", async () => {
    for (const [who, linked] of [[STAFF, true], [LEAD, true], [TRAPPER, false]] as const) {
      const { get } = await as(who);
      expect((await (await get("/programs/BC")).text()).includes(`href="${PAGE}"`)).toBe(linked);
    }
  });

  it("opens the trap form to somebody let in, and closes it to somebody stopped", async () => {
    const w = await world();
    const form = async (who: number) => (await (await as(who, w)).get("/trap-samples/new")).status;
    expect([await form(NEW), await form(TRAPPER)]).toEqual([404, 200]);
    const lead = await as(LEAD, w);
    await lead.post(PAGE, { person: String(NEW), granted: "yes" });
    await lead.post(PAGE, { person: String(TRAPPER), granted: "no" });
    expect([await form(NEW), await form(TRAPPER)]).toEqual([200, 404]);
  });
});

describe("the card on a person's page", () => {
  it("lets staff allow and stop, saying who decided", async () => {
    const { w, get, post } = await as(STAFF);
    expect(await (await get("/people/nia")).text()).toContain(t.why.none);
    expect(await (await post("/people/nia/trap-sampling", { granted: "yes" })).text()).toContain(t.savedAllowed("Nia Newcomer"));
    expect(await (await get("/people/nia")).text()).toContain("Allowed by login1 on");
    expect(await (await post("/people/nia/trap-sampling", { granted: "no" })).text()).toContain(t.savedStopped("Nia Newcomer"));
    expect(await events(w)).toHaveLength(2);
  });

  it("offers no button for staff or a lead", async () => {
    const { get } = await as(STAFF);
    for (const path of ["/people/samstaff", `/people/${LEAD}`]) expect(await (await get(path)).text()).not.toContain("/trap-sampling\"");
  });

  it("is for staff, and refused while viewing as somebody else", async () => {
    const lead = await as(LEAD);
    expect((await lead.post("/people/nia/trap-sampling", { granted: "yes" })).status).toBe(403);
    const viewing = await as(STAFF, undefined, `${IMPERSONATING_COOKIE}=${encodeURIComponent("Lena Lead")}`);
    expect((await viewing.post("/people/nia/trap-sampling", { granted: "yes" })).status).toBe(403);
    expect([...(await events(lead.w)), ...(await events(viewing.w))]).toEqual([]);
  });
});
