import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createKey, KEY_SCOPES } from "../src/app/api-keys.js";
import { createApp } from "../src/app/server.js";
import { readChanges } from "../src/person-change.js";
import { readOverlay } from "../src/person-overlay.js";
import { createMemoryDb, rows, scratchPaths } from "./helpers.js";

/**
 * Where a person belongs, set through the API (beeline-4rta): that a staff
 * key makes the decision the person's page makes, with the same overlay row,
 * store row and history entry, and what the API refuses. Run on the sandbox
 * environment, since development makes everyone staff.
 *
 * Three people: Sam (staff), Vol (a volunteer with an account) and Ada (no
 * account, so reached by her id).
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};
const ORIGIN = "http://localhost:3054";

async function world() {
  const paths = await scratchPaths();
  const { instance, conn } = await createMemoryDb();
  const person = async (name: string, account?: { uid: number; login: string }) => {
    const [[id]] = (await rows(conn, `INSERT INTO person (display_name) VALUES ('${name}') RETURNING entity_id`)) as [[number]];
    if (account !== undefined) {
      await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${id}, ${account.uid}, '${account.login}')`);
    }
    return Number(id);
  };
  const sam = await person("Sam Staff", { uid: 3, login: "samstaff" });
  const vol = await person("Vol Unteer", { uid: 4, login: "vol" });
  const ada = await person("Ada Collector");
  await conn.run(`INSERT INTO person_admin (person_id, granted_by) VALUES (${sam}, 'peter')`);
  const db = createKysely(instance);
  const app = createApp({
    ...paths,
    db,
    config: { environment: "sandbox" as const, origin: ORIGIN },
    inat: unusedInat,
    resolveSession: async () => ({ personId: sam, login: "samstaff", inatUserId: BigInt(3), iconUrl: null }),
    conn,
  });
  const keyFor = async (uid: number, scope: string) => {
    const made = await createKey(db, { inatUserId: uid, name: "test", scope, lifetimeDays: 30, offered: KEY_SCOPES });
    if ("problem" in made) throw new Error(made.problem);
    return made.key;
  };
  const send = (key: string, handle: string | number, body: unknown) =>
    app.request(`/api/v1/people/${handle}/membership`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const sendRegistration = (key: string, handle: string | number, body: unknown) =>
    app.request(`/api/v1/people/${handle}/registration`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const sendMailing = (key: string, handle: string | number, body: unknown) =>
    app.request(`/api/v1/people/${handle}/mailing`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const sendExpert = (key: string, handle: string | number, body: unknown) =>
    app.request(`/api/v1/people/${handle}/expert`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const listExperts = (key: string) => app.request("/api/v1/experts", { headers: { authorization: `Bearer ${key}` } });
  const belongsTo = async (personId: number) =>
    (
      await rows(
        conn,
        `SELECT p.code FROM person_membership m JOIN program p ON p.entity_id = m.program_id WHERE m.person_id = ${personId}`,
      )
    ).map((r) => r[0]);
  return {
    conn,
    paths,
    send,
    sendRegistration,
    sendMailing,
    sendExpert,
    listExperts,
    belongsTo,
    people: { sam, vol, ada },
    keys: { staff: await keyFor(3, "staff"), samEdit: await keyFor(3, "edit"), vol: await keyFor(4, "edit") },
  };
}

describe("POST /api/v1/people/:id/membership", () => {
  it("sets where a person belongs: the overlay row, the store and the history, credited to the key's person", async () => {
    const w = await world();
    const res = await w.send(w.keys.staff, w.people.ada, { belongs_to: "OBA", note: "All her samples are in Oregon.", reference: "issue 1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ person_id: w.people.ada, outcome: "saved", was: "", belongs_to: "OBA" });
    expect(await w.belongsTo(w.people.ada)).toEqual(["OBA"]);
    expect(await readOverlay(w.paths.personOverlayPath)).toEqual([
      { person_ref: "name:Ada Collector", field: "home_atlas", value: "OBA", author: "samstaff", reason: "All her samples are in Oregon." },
    ]);
    const entries = (await readChanges(w.paths.personChangesPath)).filter((c) => c.field === "membership");
    expect(entries.map((c) => [c.person_ref, c.old_value, c.new_value, c.author, c.source, c.reason])).toEqual([
      ["name:Ada Collector", "", "OBA", "samstaff", "app", "All her samples are in Oregon."],
    ]);
    // The request is recorded against the key, with its reference.
    expect(await rows(w.conn, `SELECT route, subject, outcome, reference, status FROM api_key_use`)).toEqual([
      ["/api/v1/people/:id/membership", String(w.people.ada), "saved", "issue 1", 200],
    ]);
  });

  it("reaches a person by their iNaturalist login, and writes Master Melittology as the overlay does", async () => {
    const w = await world();
    const res = await w.send(w.keys.staff, "vol", { belongs_to: "MM" });
    expect(await res.json()).toEqual({ person_id: w.people.vol, outcome: "saved", was: "", belongs_to: "MM" });
    expect(await w.belongsTo(w.people.vol)).toEqual(["MM"]);
    expect((await readOverlay(w.paths.personOverlayPath)).map((r) => r.value)).toEqual(["program"]);
  });

  it("answers unchanged, and writes nothing, when the person already belongs there", async () => {
    const w = await world();
    await w.send(w.keys.staff, w.people.ada, { belongs_to: "WaBA" });
    const again = await w.send(w.keys.staff, w.people.ada, { belongs_to: "WaBA", note: "again" });
    expect(await again.json()).toEqual({ person_id: w.people.ada, outcome: "unchanged", was: "WaBA", belongs_to: "WaBA" });
    expect((await readOverlay(w.paths.personOverlayPath)).map((r) => r.reason)).toEqual([""]);
    expect((await readChanges(w.paths.personChangesPath)).filter((c) => c.field === "membership")).toHaveLength(1);
  });

  it("replaces one answer with another, and an empty string goes back to nothing recorded", async () => {
    const w = await world();
    await w.send(w.keys.staff, w.people.ada, { belongs_to: "OBA" });
    const moved = await w.send(w.keys.staff, w.people.ada, { belongs_to: "BC" });
    expect(await moved.json()).toMatchObject({ outcome: "saved", was: "OBA", belongs_to: "BC" });
    expect(await w.belongsTo(w.people.ada)).toEqual(["BC"]);
    const cleared = await w.send(w.keys.staff, w.people.ada, { belongs_to: "" });
    expect(await cleared.json()).toMatchObject({ outcome: "saved", was: "BC", belongs_to: "" });
    expect(await w.belongsTo(w.people.ada)).toEqual([]);
  });

  it("refuses a key that is not a staff key held by staff, before anything is written", async () => {
    const w = await world();
    for (const key of [w.keys.samEdit, w.keys.vol]) {
      const res = await w.send(key, w.people.ada, { belongs_to: "OBA" });
      expect(res.status).toBe(403);
    }
    expect(await w.belongsTo(w.people.ada)).toEqual([]);
    expect(await readOverlay(w.paths.personOverlayPath)).toEqual([]);
  });

  it("refuses a place nobody can belong, a person who does not exist, and a body it does not understand", async () => {
    const w = await world();
    // BLM is a program, but not one the person's page offers.
    for (const code of ["BLM", "program", "Oregon"]) {
      const res = await w.send(w.keys.staff, w.people.ada, { belongs_to: code });
      expect(res.status).toBe(422);
      expect((await res.json()).message).toContain("MM");
    }
    expect((await w.send(w.keys.staff, 999999, { belongs_to: "OBA" })).status).toBe(404);
    expect((await w.send(w.keys.staff, "nobody", { belongs_to: "OBA" })).status).toBe(404);
    expect((await w.send(w.keys.staff, w.people.ada, {})).status).toBe(400);
    expect((await w.send(w.keys.staff, w.people.ada, { belongs_to: "OBA", home_atlas: "OBA" })).status).toBe(400);
    expect((await w.send(w.keys.staff, w.people.ada, { belongs_to: 7 })).status).toBe(400);
    expect(await w.belongsTo(w.people.ada)).toEqual([]);
    expect(await readOverlay(w.paths.personOverlayPath)).toEqual([]);
  });

  it("refuses a person nothing can name: a shared name and no account", async () => {
    const w = await world();
    await w.conn.run(`INSERT INTO person (display_name) VALUES ('Ada Collector')`);
    const res = await w.send(w.keys.staff, w.people.ada, { belongs_to: "OBA" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("unresolved");
    expect(await w.belongsTo(w.people.ada)).toEqual([]);
  });
});

/**
 * Which Ideal Logic registration is a person's, set through the API
 * (beeline-w8ab.1). Unlike membership it is written to its own table and not
 * to the overlay, and it works for a person who shares a name and has no
 * account, whom the overlay cannot name.
 */
describe("POST /api/v1/people/:id/registration", () => {
  const linked = (w: Awaited<ReturnType<typeof world>>) =>
    rows(w.conn, `SELECT person_id, ideal_logic_id, evidence, decided_by FROM person_registration ORDER BY person_id`);

  /** Registrations the nightly job has seen; the API links only to one of these. */
  const seen = (w: Awaited<ReturnType<typeof world>>) =>
    w.conn.run(
      `INSERT INTO ideal_logic_registrant (ideal_logic_id, given_name, family_name) VALUES ('QNN6-MX8', 'Ada', 'Bramble'), ('AB12-CDE3', 'Vi', 'Sedge'), ('AC00-XYZ1', 'Ada', 'Collector')`,
    );

  it("links a person to a registration, credited to the key's person, with the reference kept", async () => {
    const w = await world();
    await seen(w);
    const res = await w.sendRegistration(w.keys.staff, w.people.ada, { ideal_logic_id: "AC00-XYZ1", evidence: "register_email", reference: "issue 2" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ person_id: w.people.ada, outcome: "saved", was: "", ideal_logic_id: "AC00-XYZ1", registrant: "Ada Collector" });
    expect(await linked(w)).toEqual([[w.people.ada, "AC00-XYZ1", "register_email", "samstaff"]]);
    expect(await rows(w.conn, `SELECT reference FROM person_registration_event`)).toEqual([["issue 2"]]);
    expect(await rows(w.conn, `SELECT route, subject, outcome, reference, status FROM api_key_use`)).toEqual([
      ["/api/v1/people/:id/registration", String(w.people.ada), "saved", "issue 2", 200],
    ]);
    // Nothing goes to the overlay: it is a file whose curated copy is public.
    expect(await readOverlay(w.paths.personOverlayPath)).toEqual([]);
  });

  it("takes staff as the evidence when none is given, answers unchanged the second time, and unlinks on an empty id", async () => {
    const w = await world();
    await seen(w);
    await w.sendRegistration(w.keys.staff, "vol", { ideal_logic_id: "AB12-CDE3" });
    expect(await linked(w)).toEqual([[w.people.vol, "AB12-CDE3", "staff", "samstaff"]]);
    const again = await w.sendRegistration(w.keys.staff, "vol", { ideal_logic_id: "AB12-CDE3" });
    expect(await again.json()).toMatchObject({ outcome: "unchanged", was: "AB12-CDE3" });
    const cleared = await w.sendRegistration(w.keys.staff, "vol", { ideal_logic_id: "" });
    expect(await cleared.json()).toEqual({ person_id: w.people.vol, outcome: "saved", was: "AB12-CDE3", ideal_logic_id: "", registrant: "" });
    expect(await linked(w)).toEqual([]);
  });

  it("refuses register_email evidence when the registration's name is not the person's, and repeats neither name", async () => {
    const w = await world();
    await seen(w);
    const res = await w.sendRegistration(w.keys.staff, w.people.ada, { ideal_logic_id: "AB12-CDE3", evidence: "register_email" });
    expect(res.status).toBe(422);
    const said = JSON.stringify(await res.json());
    expect(said).toContain("not this person's name");
    for (const piece of ["Vi", "Sedge", "AB12-CDE3"]) expect(said).not.toContain(piece);
    expect(await linked(w)).toEqual([]);
  });

  it("links a person who shares a name and has no account", async () => {
    const w = await world();
    await seen(w);
    await w.conn.run(`INSERT INTO person (display_name) VALUES ('Ada Collector')`);
    const res = await w.sendRegistration(w.keys.staff, w.people.ada, { ideal_logic_id: "QNN6-MX8" });
    expect(res.status).toBe(200);
    expect(await linked(w)).toEqual([[w.people.ada, "QNN6-MX8", "staff", "samstaff"]]);
  });

  it("refuses evidence only a job can give, something that is not an id, an unknown person, and a key that is not staff", async () => {
    const w = await world();
    for (const evidence of ["handle", "sign_in_email", "a hunch"]) {
      const res = await w.sendRegistration(w.keys.staff, w.people.ada, { ideal_logic_id: "QNN6-MX8", evidence });
      expect(res.status).toBe(422);
    }
    // An address or an email address sent by mistake is refused, not stored.
    for (const id of ["ada@example.org", "12 Clover Lane", "QNN6 MX8"]) {
      const res = await w.sendRegistration(w.keys.staff, w.people.ada, { ideal_logic_id: id });
      expect(res.status).toBe(422);
    }
    expect((await w.sendRegistration(w.keys.staff, 999999, { ideal_logic_id: "QNN6-MX8" })).status).toBe(404);
    expect((await w.sendRegistration(w.keys.staff, w.people.ada, {})).status).toBe(400);
    expect((await w.sendRegistration(w.keys.samEdit, w.people.ada, { ideal_logic_id: "QNN6-MX8" })).status).toBe(403);
    expect((await w.sendRegistration(w.keys.vol, w.people.ada, { ideal_logic_id: "QNN6-MX8" })).status).toBe(403);
    expect(await linked(w)).toEqual([]);
  });
});

/**
 * Whether a person's labels are mailed or kept in the lab, set through the
 * API (beeline-w8ab.4): the load of the people the old register marks
 * "keep in lab" goes through this route, by iNaturalist login.
 */
describe("POST /api/v1/people/:id/mailing", () => {
  const instructions = (w: Awaited<ReturnType<typeof world>>) =>
    rows(w.conn, `SELECT person_id, instruction, decided_by FROM person_mailing_instruction ORDER BY person_id`);

  it("keeps a person's labels in the lab, credited to the key's person, with the reference kept", async () => {
    const w = await world();
    const res = await w.sendMailing(w.keys.staff, w.people.ada, { instruction: "keep_in_lab", reference: "issue 4" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ person_id: w.people.ada, outcome: "saved", was: "mail", instruction: "keep_in_lab" });
    expect(await instructions(w)).toEqual([[w.people.ada, "keep_in_lab", "samstaff"]]);
    expect(await rows(w.conn, `SELECT reference FROM person_mailing_event`)).toEqual([["issue 4"]]);
    expect(await rows(w.conn, `SELECT route, subject, outcome, reference, status FROM api_key_use`)).toEqual([
      ["/api/v1/people/:id/mailing", String(w.people.ada), "saved", "issue 4", 200],
    ]);
    // Nothing goes to the overlay, a file whose curated copy is public.
    expect(await readOverlay(w.paths.personOverlayPath)).toEqual([]);
  });

  it("takes a person's iNaturalist login as the id, answers unchanged the second time, and mail puts them back", async () => {
    const w = await world();
    const first = await w.sendMailing(w.keys.staff, "vol", { instruction: "keep_in_lab" });
    expect(await first.json()).toEqual({ person_id: w.people.vol, outcome: "saved", was: "mail", instruction: "keep_in_lab" });
    expect(await (await w.sendMailing(w.keys.staff, "vol", { instruction: "keep_in_lab" })).json()).toMatchObject({ outcome: "unchanged", was: "keep_in_lab" });
    expect(await (await w.sendMailing(w.keys.staff, "vol", { instruction: "mail" })).json()).toMatchObject({ outcome: "saved", was: "keep_in_lab", instruction: "mail" });
    expect(await instructions(w)).toEqual([]);
    // Mailing is the default: saying it for somebody nobody has decided about records nothing.
    expect(await (await w.sendMailing(w.keys.staff, w.people.ada, { instruction: "mail" })).json()).toMatchObject({ outcome: "unchanged" });
    expect(await rows(w.conn, `SELECT count(*) FROM person_mailing_event`)).toEqual([[2n]]);
  });

  it("refuses a body that still sends a note, naming the field, and a choice that is neither", async () => {
    const w = await world();
    const res = await w.sendMailing(w.keys.staff, w.people.ada, { instruction: "keep_in_lab", note: "ENT 499" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain('"note" is not a field of this request');
    expect((await w.sendMailing(w.keys.staff, w.people.ada, { instruction: "burn" })).status).toBe(422);
    expect((await w.sendMailing(w.keys.staff, w.people.ada, { reference: "no instruction" })).status).toBe(400);
    expect(await rows(w.conn, `SELECT count(*) FROM person_mailing_event`)).toEqual([[0n]]);
  });

  it("refuses a key that is not a staff key held by staff, and a person who is not there", async () => {
    const w = await world();
    for (const key of [w.keys.samEdit, w.keys.vol]) {
      expect((await w.sendMailing(key, w.people.ada, { instruction: "keep_in_lab" })).status).toBe(403);
    }
    expect((await w.sendMailing(w.keys.staff, 999999, { instruction: "keep_in_lab" })).status).toBe(404);
    expect((await w.sendMailing(w.keys.staff, "nobody", { instruction: "keep_in_lab" })).status).toBe(404);
    expect(await rows(w.conn, `SELECT count(*) FROM person_mailing_event`)).toEqual([[0n]]);
  });
});

describe("POST /api/v1/people/:id/expert and GET /api/v1/experts", () => {
  const marks = (w: Awaited<ReturnType<typeof world>>) =>
    rows(w.conn, `SELECT person_id, is_expert, decided_by, reason, reference FROM person_expert_event ORDER BY entity_id`);

  it("marks a person, credited to the key's person, with the reason and the reference kept", async () => {
    const w = await world();
    const res = await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, reason: "Bee taxonomist", reference: "issue 9" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ person_id: w.people.ada, display_name: "Ada Collector", outcome: "saved", expert: true, taxon: null });
    expect(await marks(w)).toEqual([[w.people.ada, true, "samstaff", "Bee taxonomist", "issue 9"]]);
    expect(await rows(w.conn, `SELECT route, subject, outcome, reference, status FROM api_key_use`)).toEqual([
      ["/api/v1/people/:id/expert", String(w.people.ada), "saved", "issue 9", 200],
    ]);
  });

  it("takes the mark away, reaches a person by login, and answers unchanged when it is already so", async () => {
    const w = await world();
    expect(await (await w.sendExpert(w.keys.staff, "vol", { expert: true })).json()).toMatchObject({ outcome: "saved", expert: true });
    expect(await (await w.sendExpert(w.keys.staff, "vol", { expert: true, reference: "again" })).json()).toMatchObject({ outcome: "unchanged", expert: true });
    expect(await (await w.sendExpert(w.keys.staff, "vol", { expert: false })).json()).toEqual({ person_id: w.people.vol, display_name: "Vol Unteer", outcome: "saved", expert: false, taxon: null });
    // Not marked, and said not to be: nothing to record.
    expect(await (await w.sendExpert(w.keys.staff, w.people.ada, { expert: false })).json()).toMatchObject({ outcome: "unchanged", expert: false });
    expect(await marks(w)).toEqual([
      [w.people.vol, true, "samstaff", null, null],
      [w.people.vol, false, "samstaff", null, null],
    ]);
  });

  it("refuses a key that is not a staff key held by staff, an unknown person, and a body it does not understand", async () => {
    const w = await world();
    for (const key of [w.keys.samEdit, w.keys.vol]) {
      expect((await w.sendExpert(key, w.people.ada, { expert: true })).status).toBe(403);
      expect((await w.listExperts(key)).status).toBe(403);
    }
    expect((await w.sendExpert(w.keys.staff, 999999, { expert: true })).status).toBe(404);
    expect((await w.sendExpert(w.keys.staff, "nobody", { expert: true })).status).toBe(404);
    for (const body of [{}, { expert: "yes" }, { expert: true, note: "x" }, { expert: true, reason: 4 }, { expert: true, reason: "x".repeat(201) }, { expert: true, reference: "r".repeat(501) }]) {
      expect((await w.sendExpert(w.keys.staff, w.people.ada, body)).status).toBe(400);
    }
    expect((await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, reason: "x".repeat(200) })).status).toBe(200);
    expect(await marks(w)).toHaveLength(1);
  });

  it("applies several changes in one transaction: narrowing every name to some families, and refusing all when one is refused", async () => {
    const w = await world();
    await w.conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae'), ('family', 'Halictidae'), ('subfamily', 'Apinae')`);
    await w.sendExpert(w.keys.staff, w.people.ada, { expert: true });
    const bad = await w.sendExpert(w.keys.staff, w.people.ada, {
      marks: [{ expert: false }, { expert: true, taxon: "Apidae", taxon_rank: "family" }, { expert: true, taxon: "Apinae", taxon_rank: "subfamily" }],
    });
    expect(bad.status).toBe(400);
    expect(((await (await w.listExperts(w.keys.staff)).json()) as { experts: Array<{ taxon: unknown }> }).experts.map((e) => e.taxon)).toEqual([null]);
    const res = await w.sendExpert(w.keys.staff, w.people.ada, {
      marks: [{ expert: false }, { expert: true, taxon: "Apidae", taxon_rank: "family" }, { expert: true, taxon: "Halictidae", taxon_rank: "family" }],
      reason: "Narrowed to the families they identify",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "saved", expert: true, taxon: null, marks: [{ expert: false, taxon: null }, { expert: true, taxon: { name: "Apidae" } }, { expert: true, taxon: { name: "Halictidae" } }] });
    expect(((await (await w.listExperts(w.keys.staff)).json()) as { experts: Array<{ taxon: { name: string } | null }> }).experts.map((e) => e.taxon?.name)).toEqual(["Apidae", "Halictidae"]);
    expect(await rows(w.conn, "SELECT count(*) FROM expert_coverage")).toEqual([[2n]]);
    // marks replaces the single form; sending both, an empty list or a non-object entry is a 400.
    for (const body of [{ expert: true, marks: [{ expert: true }] }, { marks: [] }, { marks: ["x"] }, { marks: [{ taxon: "Apidae", taxon_rank: "family" }] }]) {
      expect((await w.sendExpert(w.keys.staff, w.people.ada, body as never)).status).toBe(400);
    }
  });

  it("never reads an empty or blank taxon as an every-name mark, alone or inside marks", async () => {
    const w = await world();
    const blank = [
      { taxon: "", taxon_rank: "" },
      { taxon: "  ", taxon_rank: " " },
      { taxon: "", taxon_rank: "genus" },
      { taxon: "Bombus" },
    ];
    for (const extra of blank) {
      expect((await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, ...extra })).status).toBe(400);
      expect((await w.sendExpert(w.keys.staff, w.people.ada, { marks: [{ expert: true, ...extra }] } as never)).status).toBe(400);
    }
    expect(await rows(w.conn, "SELECT count(*) FROM person_expert_event")).toEqual([[0n]]);
  });

  it("marks a person for one taxon, lists the mark with its taxon, narrows it, and refuses a rank that can be refiled", async () => {
    const w = await world();
    await w.conn.run(`INSERT INTO animal (rank, scientific_name) VALUES ('family', 'Apidae'), ('genus', 'Bombus'), ('subfamily', 'Apinae')`);
    const res = await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, taxon: "Bombus", taxon_rank: "genus", reason: "Bumble bees" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "saved", expert: true, taxon: { rank: "genus", name: "Bombus" } });
    // The same mark again changes nothing; another taxon is a second mark.
    expect(await (await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, taxon: "Bombus", taxon_rank: "genus" })).json()).toMatchObject({ outcome: "unchanged" });
    expect((await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, taxon: "Apidae", taxon_rank: "family" })).status).toBe(200);
    const listed = (await (await w.listExperts(w.keys.staff)).json()) as { experts: Array<{ taxon: unknown }> };
    expect(listed.experts.map((e) => e.taxon)).toEqual([{ rank: "family", name: "Apidae" }, { rank: "genus", name: "Bombus" }]);
    // Taking one mark away leaves the other.
    expect(await (await w.sendExpert(w.keys.staff, w.people.ada, { expert: false, taxon: "Bombus", taxon_rank: "genus" })).json()).toMatchObject({ outcome: "saved", expert: false });
    expect(((await (await w.listExperts(w.keys.staff)).json()) as { experts: unknown[] }).experts).toHaveLength(1);
    // A subfamily may be refiled, an unknown name is no node, and a name without its rank is incomplete.
    expect((await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, taxon: "Apinae", taxon_rank: "subfamily" })).status).toBe(400);
    expect((await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, taxon: "Nomia", taxon_rank: "genus" })).status).toBe(400);
    expect((await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, taxon: "Bombus" })).status).toBe(400);
  });

  it("lists exactly the people marked now, by name, with their latest mark's details", async () => {
    const w = await world();
    expect(await (await w.listExperts(w.keys.staff)).json()).toEqual({ experts: [] });
    await w.sendExpert(w.keys.staff, w.people.vol, { expert: true });
    await w.sendExpert(w.keys.staff, w.people.ada, { expert: true, reason: "Taxonomist", reference: "msg-1" });
    await w.sendExpert(w.keys.staff, w.people.sam, { expert: true });
    await w.sendExpert(w.keys.staff, w.people.sam, { expert: false });
    const body = (await (await w.listExperts(w.keys.staff)).json()) as { experts: Array<Record<string, unknown>> };
    expect(body.experts.map((e) => e.display_name)).toEqual(["Ada Collector", "Vol Unteer"]);
    expect(body.experts[0]).toMatchObject({ person_id: w.people.ada, decided_by: "samstaff", reason: "Taxonomist", reference: "msg-1" });
    expect(body.experts[1]).toMatchObject({ person_id: w.people.vol, reason: null, reference: null });
    expect(typeof body.experts[0]!.decided_at).toBe("string");
  });
});
