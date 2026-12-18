import type { Kysely } from "kysely";
import { fingerprintEmail } from "./email-fingerprint.js";
import { signedAssertion, type ServiceAccountKey } from "./drive-service-account.js";
import type { Registrant } from "./ideal-logic.js";
import type { Database } from "./model.js";

/**
 * Filling the announcements group (beeline-w8ab.9).
 *
 * The weekly communique goes to one Google Group. Staff moved the old
 * Mailman list's subscribers into it by hand, once. From then on this step of
 * the nightly ideal-logic-registrants job adds each registration that is new
 * since then and belongs in the group, so nobody keeps a roster by hand. The
 * design and its reasons are in docs/architecture/ideal-logic.md, and the
 * steps for switching it on in docs/runbooks/announcements-group.md.
 *
 * The rule for email addresses is the one for all of Ideal Logic's data
 * (docs/architecture/ideal-logic.md): an address is held in memory for the
 * run and never written to disk, to job_run.detail, to a log or to an error
 * message. So here:
 *
 * - Every error and every line of detail is fixed text, with at most a status
 *   and a count. Google's reply is read for one thing, the `reason` of a 403,
 *   which is matched against a short list and then dropped. Its message is
 *   never kept, because it can quote the address.
 * - An address goes in the body of the request and never in a URL, since a
 *   URL can end up in a log or an error.
 * - A thrown network error is caught and replaced, so its `cause` (which can
 *   hold the request) reaches nobody.
 * - Only fingerprints are stored (announcement_baseline and
 *   announcement_addition, schema/182).
 *
 * Google's own admin audit log does hold the addresses added. That cannot be
 * avoided, and it is Google's.
 */

export type AnnouncementsMode = "off" | "dry-run" | "add";

/** How many additions in one night are believed. A handful is expected; hundreds means something is wrong. */
export const DEFAULT_ADDITION_CAP = 25;

/** The pause between additions, so the calls go at a few a second. */
export const ADDITION_PAUSE_MS = 300;

const SCOPE = "https://www.googleapis.com/auth/admin.directory.group.member";
const DIRECTORY = "https://admin.googleapis.com/admin/directory/v1/groups";
const REQUEST_TIMEOUT_MS = 30_000;

/** The reasons Google gives a 403 that mean "too fast, try later" and not "not allowed". */
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"]);

/** An error whose message is fixed text, safe to store and log. */
export class AnnouncementsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnnouncementsError";
  }
}

export function parseAnnouncementsMode(value: string | undefined): AnnouncementsMode {
  const text = value?.trim().toLowerCase();
  if (!text) return "off";
  if (text === "off" || text === "dry-run" || text === "add") return text;
  throw new Error("ANNOUNCEMENTS_MODE must be off, dry-run or add");
}

/** What happened to one address. `stop` means leave the rest for the next night. */
export type AddOutcome =
  | { kind: "added" }
  | { kind: "already_member" }
  | { kind: "refused" }
  | { kind: "stop"; why: string; unknown?: true };

export interface GroupsClient {
  /** Sign in and read one member of the group, to prove the address and the role are right. Throws {@link AnnouncementsError}. */
  checkGroup(signal?: AbortSignal): Promise<void>;
  /** Add one address as a member. Throws {@link AnnouncementsError} where the whole step should fail. */
  addMember(email: string, signal?: AbortSignal): Promise<AddOutcome>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function withTimeout(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

/** The `reason` strings of an error answer. The body is read for these and nothing else, and is not kept. */
async function reasons(res: Response): Promise<string[]> {
  try {
    const body = (await res.json()) as { error?: { errors?: Array<{ reason?: unknown }> } };
    return (body.error?.errors ?? []).flatMap((e) => (typeof e.reason === "string" ? [e.reason] : []));
  } catch {
    return [];
  }
}

/** Whether a 403's body gives a rate-limit reason. */
async function isRateLimit(res: Response): Promise<boolean> {
  return (await reasons(res)).some((r) => RATE_LIMIT_REASONS.has(r));
}

export function createGroupsClient(opts: { key: ServiceAccountKey; group: string; fetch?: FetchLike }): GroupsClient {
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const members = `${DIRECTORY}/${encodeURIComponent(opts.group)}/members`;
  let token: { value: string; expires: number } | null = null;

  /** A request, with a thrown network error replaced by fixed text so its cause reaches nobody. */
  async function send(url: string, init: RequestInit, signal: AbortSignal | undefined): Promise<Response> {
    try {
      // A redirect could carry the address or the assertion to another
      // origin, so it is an error, treated like a network failure.
      return await doFetch(url, { ...init, redirect: "error", signal: withTimeout(signal) });
    } catch {
      throw new NetworkTrouble();
    }
  }

  async function accessToken(signal: AbortSignal | undefined): Promise<string> {
    if (token !== null && token.expires > Date.now()) return token.value;
    let secure = false;
    try {
      secure = new URL(opts.key.token_uri).protocol === "https:";
    } catch {
      secure = false;
    }
    if (!secure) throw new AnnouncementsError("could not sign in: the groups key names a token address that is not https");
    let assertion: string;
    try {
      assertion = signedAssertion(opts.key, SCOPE);
    } catch {
      // The error of a bad key can quote the key; keep none of it.
      throw new AnnouncementsError("could not sign in: the groups key is not usable");
    }
    const res = await send(
      opts.key.token_uri,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }),
      },
      signal,
    ).catch((e) => {
      if (e instanceof NetworkTrouble) throw new SignInUnreachable();
      throw e;
    });
    if (!res.ok) throw new AnnouncementsError(`Google refused the groups service account's sign-in (status ${res.status})`);
    let value: unknown;
    try {
      value = ((await res.json()) as { access_token?: unknown }).access_token;
    } catch {
      value = undefined;
    }
    if (typeof value !== "string" || value === "") throw new AnnouncementsError("Google's sign-in answer had no access token");
    token = { value, expires: Date.now() + 50 * 60_000 };
    return value;
  }

  return {
    async checkGroup(signal) {
      const bearer = await accessToken(signal);
      let res: Response;
      try {
        res = await send(`${members}?maxResults=1`, { headers: { Authorization: `Bearer ${bearer}` } }, signal);
      } catch {
        throw new AnnouncementsError("Google could not be reached to check the group");
      }
      if (res.ok) return;
      if (res.status === 404) throw new AnnouncementsError("the announcements group was not found (status 404): check ANNOUNCEMENTS_GROUP");
      throw new AnnouncementsError(`Google would not list the announcements group's members (status ${res.status})`);
    },

    async addMember(email, signal) {
      let bearer: string;
      try {
        bearer = await accessToken(signal);
      } catch (e) {
        if (e instanceof SignInUnreachable) return { kind: "stop", why: "Google could not be reached to sign in" };
        throw e;
      }
      let res: Response;
      try {
        // The address is in the body only, never in the URL.
        res = await send(
          members,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
            body: JSON.stringify({ email, role: "MEMBER" }),
          },
          signal,
        );
      } catch {
        // The request may have reached Google: the outcome is unknown.
        return { kind: "stop", why: "Google could not be reached", unknown: true };
      }
      const { status } = res;
      if (status === 200) return { kind: "added" };
      if (status === 409) {
        // Only "duplicate" means the address is already a member.
        if ((await reasons(res)).includes("duplicate")) return { kind: "already_member" };
        return { kind: "stop", why: "Google answered 409 for a reason other than a duplicate member" };
      }
      if (status === 400) return { kind: "refused" };
      if (status === 404) {
        // Normally the group is gone. Ask once more: if the group answers, the
        // address is what Google could not find, and it is refused; if not,
        // the check throws its own fixed-text error and the step fails.
        await this.checkGroup(signal);
        return { kind: "refused" };
      }
      if (status === 401) throw new AnnouncementsError("Google did not accept the groups service account (status 401)");
      if (status === 403) {
        if (await isRateLimit(res)) return { kind: "stop", why: "Google asked Beeline to slow down (status 403)" };
        throw new AnnouncementsError("the groups service account is not allowed to add members (status 403)");
      }
      if (status === 429) return { kind: "stop", why: "Google asked Beeline to slow down (status 429)" };
      if (status >= 500) return { kind: "stop", why: `Google had trouble (status ${status})`, unknown: true };
      throw new AnnouncementsError(`Google gave an unexpected answer to adding a member (status ${status})`);
    },
  };
}

class NetworkTrouble extends Error {}

/** Google could not be reached to sign in: the check fails the step, but an addition stops and waits for the next night. */
class SignInUnreachable extends AnnouncementsError {
  constructor() {
    super("Google could not be reached to sign in");
  }
}

/** What the announcements group is set up as: the settings, with the client that talks to Google. */
export interface AnnouncementsSettings {
  mode: AnnouncementsMode;
  /** The most one night may add; more fails the step and adds nobody. */
  cap: number;
  client: GroupsClient;
  /** Milliseconds between additions. Tests set 0. */
  pauseMs?: number;
}

export interface AnnouncementsResult {
  /** A short description of the run: counts and fixed text only. */
  detail: string;
  /** True where the step should be recorded as failed. */
  failed: boolean;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  ms <= 0
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      });

/**
 * One night's work for the announcements group, given the registrations the
 * nightly job fetched. Never throws for a problem it knows: it returns the
 * detail and whether to call the step failed. Where it fails it has marked
 * nobody it did not add.
 */
export async function runAnnouncements(
  db: Kysely<Database>,
  registrants: readonly Registrant[],
  emailKey: Buffer | null,
  settings: AnnouncementsSettings,
  signal?: AbortSignal,
): Promise<AnnouncementsResult> {
  if (settings.mode === "off") return { detail: "announcements: off", failed: false };
  if (emailKey === null) {
    return { detail: "announcements: nothing done, since REGISTRATION_EMAIL_KEY is not set", failed: false };
  }

  // Fingerprints for the whole fetch, one per registration; an address is
  // not kept past this function.
  const prints = new Map<string, string>();
  for (const r of registrants) {
    if (r.email.trim() !== "" && !prints.has(r.id)) prints.set(r.id, fingerprintEmail(emailKey, r.email));
  }

  // The first night: remember who is registered now, and add nobody.
  const baselineRows = await db.selectFrom("announcement_baseline").select("ideal_logic_id").limit(1).execute();
  if (baselineRows.length === 0) {
    // An empty fetch would write no rows, and the next night would then be taken as the baseline.
    if (prints.size === 0) {
      return { detail: "announcements: no registrations fetched; baseline not taken, nobody added", failed: false };
    }
    const rows = [...prints].map(([ideal_logic_id, fingerprint]) => ({ ideal_logic_id, fingerprint }));
    await db.transaction().execute(async (trx) => {
      for (let i = 0; i < rows.length; i += 200) {
        await trx.insertInto("announcement_baseline").values(rows.slice(i, i + 200)).execute();
      }
    });
    return { detail: `announcements: baseline taken of ${rows.length} registrations; nobody added tonight`, failed: false };
  }

  const known = new Set<string>();
  const knownIds = new Set<string>();
  for (const table of ["announcement_baseline", "announcement_addition"] as const) {
    for (const row of await db.selectFrom(table).select(["ideal_logic_id", "fingerprint"]).execute()) {
      knownIds.add(row.ideal_logic_id);
      known.add(row.fingerprint);
    }
  }

  // Who belongs: named an atlas, or is linked to a person who belongs to a program.
  const member = new Set(
    (
      await db
        .selectFrom("person_registration as pr")
        .innerJoin("person_membership as pm", "pm.person_id", "pr.person_id")
        .select("pr.ideal_logic_id")
        .execute()
    ).map((r) => r.ideal_logic_id),
  );
  const seenTonight = new Set<string>();
  const toAdd: Registrant[] = [];
  for (const r of registrants) {
    const print = prints.get(r.id);
    if (print === undefined) continue;
    if (r.atlases.length === 0 && !member.has(r.id)) continue;
    if (knownIds.has(r.id) || known.has(print) || seenTonight.has(print)) continue;
    seenTonight.add(print);
    toAdd.push(r);
  }

  // Prove the group address and the role first, in both modes, before anyone is marked.
  try {
    await settings.client.checkGroup(signal);
  } catch (e) {
    return { detail: `announcements: ${failureText(e)}; nobody added`, failed: true };
  }

  if (toAdd.length > settings.cap) {
    return {
      detail: `announcements: ${toAdd.length} to add is more than the limit of ${settings.cap}; nobody added`,
      failed: true,
    };
  }
  if (settings.mode === "dry-run") {
    return { detail: `announcements (dry run): ${toAdd.length} would be added; nothing sent`, failed: false };
  }

  let added = 0;
  let already = 0;
  let refused = 0;
  let left = 0;
  let unknown = 0;
  let stopped: string | null = null;
  let failure: string | null = null;
  for (const [index, r] of toAdd.entries()) {
    if (index > 0) await sleep(settings.pauseMs ?? ADDITION_PAUSE_MS, signal);
    // Recorded before sending, and kept when Google may have applied the request (a 5xx, a network error or a timeout), so that a crash between Google accepting and
    // the record being written can only miss a person, never add them twice.
    const id = r.id;
    await db
      .insertInto("announcement_addition")
      .values({ ideal_logic_id: id, fingerprint: prints.get(id)!, outcome: "added" })
      .execute();
    const unrecord = () => db.deleteFrom("announcement_addition").where("ideal_logic_id", "=", id).execute();
    let outcome: AddOutcome;
    try {
      outcome = await settings.client.addMember(r.email, signal);
    } catch (e) {
      await unrecord();
      failure = failureText(e);
      left = toAdd.length - index;
      break;
    }
    if (outcome.kind === "stop") {
      stopped = outcome.why;
      if (outcome.unknown) {
        // Google may have added them: keep the row, so they are never added twice.
        unknown++;
        left = toAdd.length - index - 1;
      } else {
        await unrecord();
        left = toAdd.length - index;
      }
      break;
    }
    if (outcome.kind === "refused") {
      await db.updateTable("announcement_addition").set({ outcome: "refused" }).where("ideal_logic_id", "=", id).execute();
      refused++;
    } else if (outcome.kind === "added") added++;
    else already++;
  }
  const counts = `${added} added, ${already} already a member, ${refused} refused`;
  if (failure !== null) return { detail: `announcements: ${failure}; ${counts}; ${left} not tried`, failed: true };
  if (stopped !== null) {
    return { detail: `announcements: stopped, since ${stopped}; ${counts}; ${left} wait for the next night${unknown > 0 ? `; ${unknown} with an unknown outcome, kept as recorded` : ""}`, failed: false };
  }
  return { detail: `announcements: ${counts}`, failed: false };
}

/** The message of an error this module threw, which is fixed text, or a fixed sentence for anything else. */
function failureText(e: unknown): string {
  return e instanceof AnnouncementsError ? e.message : "failed for a reason Beeline did not expect";
}
