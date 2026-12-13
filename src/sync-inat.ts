import { DuckDBConnection } from "@duckdb/node-api";
import { refreshWaivers } from "./apply-sample-overlay.js";
import { openDuckDb } from "./db.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { refreshObservationDerivations } from "./refresh-observation-fields.js";

/**
 * Authenticated iNaturalist sync (v2 API). One run = one source + window,
 * transactional: an incomplete run persists nothing — partial fetches fail
 * loudly rather than reporting empty success. Sweeps use id-keyset
 * pagination (drift-immune over a live window; no 10k cap). The fields
 * parameter IS the whitelisted projection; loads are append-only, deduped
 * by canonical-JSON sha256.
 */

// The whitelisted projection. Private fields are simply absent when the
// token lacks trust — provenance rules read viewer_trusted_by_observer.
// private_place_ids is requested although iNaturalist's API v2 never returns
// it: the field is missing from v2's Observation response schema, and v2 drops
// a requested field the schema does not list, without an error. It stays
// because schema/107's coalesce would start to use it if v2 gained the field.
const FIELDS = [
  "id", "uuid", "observed_on",
  "geojson", "private_geojson", "positional_accuracy", "public_positional_accuracy",
  "geoprivacy", "taxon_geoprivacy", "obscured", "viewer_trusted_by_observer",
  "place_guess", "private_place_guess", "place_ids", "private_place_ids",
  "quality_grade", "user.id", "user.login", "user.name",
  // The observer's own free text (beeline-hza). Public on iNaturalist unless
  // the observation is, and not derivable from anything else here: it is
  // where a collector writes the plant's condition, the weather, who they
  // were with, or why a count is odd. Adding it here is what makes it exist
  // at all — this list IS the projection, so no stored load carries notes
  // until the observation is fetched again.
  "description",
  "taxon.id", "taxon.name", "taxon.rank", "taxon.ancestor_ids",
  "ofvs.name", "ofvs.value", "ofvs.datatype",
].join(",");

export interface SyncOptions {
  projectId: number;
  d1?: string;
  d2?: string;
  /**
   * ISO instant: fetch only observations updated at/after it (activity-based —
   * catches edits and creations regardless of observed_on). An incremental run
   * proves nothing about absence, so it is excluded from deletion detection's
   * covering runs (sync_run.updated_since; schema/120). Callers overlap the
   * previous run by a margin: re-fetches are free (hash-dedup).
   */
  updatedSince?: string;
  /**
   * One iNaturalist user's observations within the project, for the
   * dashboard's "Check iNaturalist now" (beeline-yso). The project is still
   * named, because trust is per project: an authenticated query that names
   * no project, or two, gets no private coordinates. Recorded on the run, so
   * deletion detection counts it as covering this observer only and the
   * nightly's watermark ignores it.
   */
  userId?: number;
  /** undefined → fall back to INAT_JWT / data/secrets/inat-jwt; null → explicitly tokenless (tests). */
  token?: string | null;
  /** Explicit dev-only escape hatch; never the silent default. */
  anonymous?: boolean;
  perPage?: number;
  fetchImpl?: typeof fetch;
  /** Pause between pages; the public API allows 100 req/min, we stay well under. */
  pageDelayMs?: number;
  /** Per-request abort; a stalled response must not hold the write transaction open. */
  requestTimeoutMs?: number;
  /**
   * The caller's abort — the scheduler's, when the process is shutting down
   * (beeline-fth). Checked before every page: the whole sweep is one
   * transaction, and a sweep of a year is many pages, so this is the only
   * place a shutdown can reach it. Aborting rolls the transaction back.
   */
  signal?: AbortSignal;
  apiBase?: string;
}

export interface SyncResult {
  syncRunId: number;
  fetched: number;
  newLoads: number;
  unchanged: number;
  /** Time spent waiting on iNaturalist, and refreshing observation_field; for the dashboard's check to log. */
  requestMs: number;
  refreshMs: number;
}

/** JSON.stringify with recursively sorted keys, so hashes are stable. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * One observation as a run returned it: seen by this run, and a new load
 * where its projection differs from the current one. True when it was new.
 */
async function recordObservation(conn: DuckDBConnection, syncRunId: number, obs: Record<string, unknown>): Promise<boolean> {
  // Presence first, unconditionally: unchanged observations leave no load
  // row, and deletion detection needs "this run saw it".
  await conn.run(`INSERT INTO observation_seen (sync_run_id, inat_id) VALUES ($1, $2)`, [syncRunId, Number(obs.id)]);
  const content = canonicalJson(obs);
  const hash = createHash("sha256").update(content).digest("hex");
  const [[seen]] = (await (
    await conn.run(`SELECT count(*) FROM observation_current WHERE inat_id = $1 AND content_hash = $2`, [Number(obs.id), hash])
  ).getRows()) as [[bigint | number]];
  if (Number(seen) > 0) return false;
  await conn.run(
    `INSERT INTO observation_load (inat_id, sync_run_id, content, content_hash) VALUES ($1, $2, $3, $4)`,
    [Number(obs.id), syncRunId, content, hash],
  );
  return true;
}

export async function readTokenFallback(): Promise<string | undefined> {
  if (process.env.INAT_JWT) return process.env.INAT_JWT.trim();
  try {
    return (await readFile("data/secrets/inat-jwt", "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * One sync run at a time in this process (beeline-amdt). Each run is one
 * transaction, and the app has two connections that start them: the jobs'
 * (the nightly, the weekly sweep) and the one behind a volunteer's "Check
 * iNaturalist now" (src/app/inat-check.ts). Two runs at once that both load
 * something both rewrite observation_field whole, and DuckDB fails the
 * second. The dashboard refuses a check while a sync job is running
 * (src/app/server.tsx), which leaves the other order open: a job that starts
 * while a check is part way through. Queued here, inside the two functions
 * that make a run, so that no caller can start one outside the queue; a job
 * then waits the few seconds a check takes.
 *
 * It also keeps a promise the rest of the store relies on: runs commit in the
 * order they start, so "the latest run that returned this observation" means
 * the same thing by start time as by what a later run could see.
 */
let syncs: Promise<unknown> = Promise.resolve();

/**
 * A run waiting its turn gives up at once when its caller aborts (the
 * scheduler, at shutdown, beeline-fth): it has done nothing yet, and the run
 * ahead of it may be waiting on iNaturalist. The runs behind still wait for
 * the one ahead, not for the one that gave up.
 */
export function oneSyncAtATime<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const ahead = syncs;
  const next = new Promise<T>((resolve, reject) => {
    const giveUp = () => reject(signal?.reason);
    if (signal?.aborted) giveUp();
    else signal?.addEventListener("abort", giveUp, { once: true });
    void ahead.then(() => {
      signal?.removeEventListener("abort", giveUp);
      if (signal?.aborted) return;
      // Through a promise, so that a run that throws before its first await
      // settles its turn like any other.
      Promise.resolve().then(run).then(resolve, reject);
    });
  });
  // Nothing is kept of a run but that it has ended.
  syncs = Promise.allSettled([ahead, next]).then(() => undefined);
  return next;
}

export function syncINat(conn: DuckDBConnection, opts: SyncOptions): Promise<SyncResult> {
  return oneSyncAtATime(() => syncProject(conn, opts), opts.signal);
}

async function syncProject(conn: DuckDBConnection, opts: SyncOptions): Promise<SyncResult> {
  const token = opts.token === null ? undefined : (opts.token ?? (await readTokenFallback()));
  if (!token && !opts.anonymous) {
    throw new Error(
      "no iNaturalist token (INAT_JWT or data/secrets/inat-jwt) — refusing to run silently anonymous. " +
        "Get a 24h JWT from https://www.inaturalist.org/users/api_token, or pass --anonymous (dev only).",
    );
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  // The endpoint caps per_page at 200; asking for more would make every real
  // page "short" and end the sweep after one page (beeline-m3k).
  const perPage = Math.min(opts.perPage ?? 200, 200);
  const apiBase = opts.apiBase ?? "https://api.inaturalist.org/v2";
  const scalar = async (sql: string, params: unknown[] = []): Promise<number> => {
    const [[v]] = (await (await conn.run(sql, params as never)).getRows()) as [[bigint | number]];
    return Number(v);
  };

  await conn.run("BEGIN TRANSACTION");
  try {
    const syncRunId = await scalar(
      `INSERT INTO sync_run (source, authenticated, window_start, window_end, updated_since, observer_user_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING entity_id`,
      [String(opts.projectId), !!token, opts.d1 ?? null, opts.d2 ?? null, opts.updatedSince ?? null, opts.userId ?? null],
    );

    let fetched = 0, newLoads = 0, unchanged = 0, idAbove = 0, requestMs = 0;
    let expectedTotal: number | undefined;
    for (;;) {
      opts.signal?.throwIfAborted();
      const url = new URL(`${apiBase}/observations`);
      url.searchParams.set("project_id", String(opts.projectId));
      url.searchParams.set("order_by", "id");
      url.searchParams.set("order", "asc");
      url.searchParams.set("id_above", String(idAbove));
      url.searchParams.set("per_page", String(perPage));
      url.searchParams.set("fields", FIELDS);
      if (opts.d1) url.searchParams.set("d1", opts.d1);
      if (opts.d2) url.searchParams.set("d2", opts.d2);
      if (opts.updatedSince) url.searchParams.set("updated_since", opts.updatedSince);
      if (opts.userId !== undefined) url.searchParams.set("user_id", String(opts.userId));

      const asked = Date.now();
      const response = await fetchImpl(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.any([
          AbortSignal.timeout(opts.requestTimeoutMs ?? 60_000),
          ...(opts.signal ? [opts.signal] : []),
        ]),
      });
      if (!response.ok) {
        throw new Error(`iNat API ${response.status} on ${url.pathname}?id_above=${idAbove}`);
      }
      const body = (await response.json()) as { results?: unknown; total_results?: number };
      requestMs += Date.now() - asked;
      if (!Array.isArray(body.results)) {
        throw new Error(`iNat API returned no results array at id_above=${idAbove} — aborting the run`);
      }
      const results = body.results as Array<Record<string, unknown>>;
      if (typeof body.total_results === "number") expectedTotal = body.total_results;

      for (const obs of results) {
        fetched += 1;
        if (await recordObservation(conn, syncRunId, obs)) newLoads += 1;
        else unchanged += 1;
      }

      if (results.length < perPage) break; // short page is terminal
      const nextIdAbove = Number(results[results.length - 1]!.id); // max RAW id
      if (!Number.isFinite(nextIdAbove) || nextIdAbove <= idAbove) {
        throw new Error(`iNat pagination did not advance past id_above=${idAbove} — aborting instead of looping`);
      }
      idAbove = nextIdAbove;
      if (opts.pageDelayMs !== 0) {
        await new Promise((r) => setTimeout(r, opts.pageDelayMs ?? 1100));
      }
    }

    // A short page ends pagination, but a completed run poses as covering
    // (deletion detection reads it), so cross-check the API's own count
    // before committing. Mid-sweep churn is ahead of the id cursor (new
    // observations take higher ids) or lowers the total (deletions), so
    // fetched < total means truncation, not drift (beeline-m3k).
    if (expectedTotal !== undefined && fetched < expectedTotal) {
      throw new Error(
        `iNat pagination ended after ${fetched} of ${expectedTotal} observations — refusing to record a truncated run`,
      );
    }

    // Inside the run's own transaction, so a store never holds loads whose
    // stored derivations do not match them: the shredded fields, and the
    // place and locality worked out from them, are stored copies whose
    // correctness is entirely that the refresh ran (schema/060,
    // beeline-2c3.36; src/refresh-observation-fields.ts, beeline-amdt.8). A
    // run that loaded nothing new cannot have changed them, since the
    // projection reads observation_load alone, so it skips the refresh: on
    // the sandbox the whole-table refresh
    // was most of a dashboard check's 13 s of reading, three times over for
    // three projects that had nothing new (beeline-yso).
    const refreshing = Date.now();
    if (newLoads > 0) await refreshObservationDerivations(conn);
    const refreshMs = Date.now() - refreshing;
    await conn.run(`UPDATE sync_run SET completed_at = now() WHERE entity_id = $1`, [syncRunId]);
    // A completed run can change what a waived flag says (schema/050), and
    // promotion, which rechecks waivers too, may fail after this commits.
    await refreshWaivers(conn);
    await conn.run("COMMIT");
    return { syncRunId, fetched, newLoads, unchanged, requestMs, refreshMs };
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
}

/**
 * Forget every sighting that a later run of the same source has repeated
 * (beeline-amdt), and say how many went. Deletion detection
 * (qc_rule_observation_missing_upstream, schema/120) asks two things of
 * observation_seen: which sources have ever returned an observation, and when
 * any of them last did. The latest sighting by each source answers both, so
 * the earlier ones change no finding. Kept, they are read by every listing
 * and front page: a weekly sweep adds about 14,000, and two weeks after
 * cutover 43,000 of production's 109,595 were of this kind.
 *
 * Where two runs of a source started at the same instant, the one with the
 * later id is kept.
 *
 * A statement of its own, after the runs and outside their transactions: it
 * deletes only rows that have a later sighting it can already see, so a run
 * committing meanwhile, which adds rows under its own id, loses nothing.
 */
export async function pruneSightings(conn: DuckDBConnection): Promise<number> {
  const result = await conn.run(
    `DELETE FROM observation_seen
     WHERE EXISTS (
       SELECT 1
       FROM sync_run this_run, observation_seen later
       JOIN sync_run later_run ON later_run.entity_id = later.sync_run_id
       WHERE this_run.entity_id = observation_seen.sync_run_id
         AND later.inat_id = observation_seen.inat_id
         AND later_run.source = this_run.source
         AND (later_run.started_at > this_run.started_at
              OR (later_run.started_at = this_run.started_at AND later_run.entity_id > this_run.entity_id)))`,
  );
  return Number(result.rowsChanged);
}

/** The source a by-id run records: it is no project's (schema/060 `fetched_by_id`). */
export const BY_ID_SOURCE = "observation-ids";

export interface FetchByIdOptions
  extends Pick<SyncOptions, "token" | "anonymous" | "fetchImpl" | "pageDelayMs" | "requestTimeoutMs" | "signal" | "apiBase"> {
  ids: readonly number[];
}

export interface FetchByIdResult {
  syncRunId: number;
  /** Observations asked for, and how many iNaturalist returned: the rest are gone upstream, or hidden from this token, and recorded in observation_absent. */
  asked: number;
  fetched: number;
  newLoads: number;
  unchanged: number;
}

/**
 * Particular observations, by id (beeline-7vsw): the ones samples cite that no
 * project sweep returns, because the observation is in none of the synced
 * projects. Same projection, same loads, same transaction as a sweep, and
 * recorded as a run of its own kind — `fetched_by_id` — because a run that
 * asked for two hundred observations proves nothing about the absence of any
 * other, and deletion detection would otherwise read it as one that did. It
 * names no project, so an authenticated read gets no private coordinates:
 * trust is per project. What it is for is the observation's geoprivacy, which
 * decides whether another volunteer sees the sample's location.
 */
export function fetchObservationsById(conn: DuckDBConnection, opts: FetchByIdOptions): Promise<FetchByIdResult> {
  return oneSyncAtATime(() => fetchById(conn, opts), opts.signal);
}

async function fetchById(conn: DuckDBConnection, opts: FetchByIdOptions): Promise<FetchByIdResult> {
  const token = opts.token === null ? undefined : (opts.token ?? (await readTokenFallback()));
  if (!token && !opts.anonymous) {
    throw new Error("no iNaturalist token — refusing to run silently anonymous");
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const apiBase = opts.apiBase ?? "https://api.inaturalist.org/v2";
  const ids = [...new Set(opts.ids.map(Number))];
  // The endpoint returns at most 200 a request, and a list of ids is one
  // page: chunked at that, nothing needs paging.
  const CHUNK = 200;
  await conn.run("BEGIN TRANSACTION");
  try {
    const [[runId]] = (await (
      await conn.run(
        `INSERT INTO sync_run (source, authenticated, fetched_by_id) VALUES ($1, $2, true) RETURNING entity_id`,
        [BY_ID_SOURCE, !!token],
      )
    ).getRows()) as [[number]];
    const syncRunId = Number(runId);
    let fetched = 0, newLoads = 0, unchanged = 0;
    for (let i = 0; i < ids.length; i += CHUNK) {
      opts.signal?.throwIfAborted();
      const chunk = ids.slice(i, i + CHUNK);
      const url = new URL(`${apiBase}/observations`);
      url.searchParams.set("id", chunk.join(","));
      url.searchParams.set("per_page", String(CHUNK));
      url.searchParams.set("fields", FIELDS);
      const response = await fetchImpl(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.any([
          AbortSignal.timeout(opts.requestTimeoutMs ?? 60_000),
          ...(opts.signal ? [opts.signal] : []),
        ]),
      });
      if (!response.ok) throw new Error(`iNat API ${response.status} on ${url.pathname} (by id)`);
      const body = (await response.json()) as { results?: unknown };
      if (!Array.isArray(body.results)) throw new Error("iNat API returned no results array for a by-id request — aborting the run");
      const asked = new Set(chunk);
      const returned = new Set<number>();
      for (const obs of body.results as Array<Record<string, unknown>>) {
        // Only what was asked: anything else would be recorded as seen by a
        // run that never asked about it.
        if (!asked.has(Number(obs.id))) continue;
        returned.add(Number(obs.id));
        fetched += 1;
        if (await recordObservation(conn, syncRunId, obs)) newLoads += 1;
        else unchanged += 1;
      }
      // What iNaturalist answered without is absent; what it returned is no
      // longer (schema/060 observation_absent, beeline-wcc6). Only on a 200
      // with a results array, which the checks above have already required.
      for (const id of chunk) {
        if (returned.has(id)) {
          await conn.run(`DELETE FROM observation_absent WHERE inat_id = $1`, [id]);
        } else {
          await conn.run(
            `INSERT INTO observation_absent (inat_id) VALUES ($1)
             ON CONFLICT (inat_id) DO UPDATE SET asked_at = now()`,
            [id],
          );
        }
      }
      if (i + CHUNK < ids.length && opts.pageDelayMs !== 0) {
        await new Promise((r) => setTimeout(r, opts.pageDelayMs ?? 1100));
      }
    }
    if (newLoads > 0) await refreshObservationDerivations(conn);
    await conn.run(`UPDATE sync_run SET completed_at = now() WHERE entity_id = $1`, [syncRunId]);
    // A completed run can change what a waived flag says (schema/050), and
    // promotion, which rechecks waivers too, may fail after this commits.
    await refreshWaivers(conn);
    await conn.run("COMMIT");
    return { syncRunId, asked: ids.length, fetched, newLoads, unchanged };
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
}

// CLI: pnpm inat:sync <projectId> [d1] [d2] [--anonymous] [--db path]
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const anonymous = args.includes("--anonymous");
  const dbIdx = args.indexOf("--db");
  const dbPath = dbIdx >= 0 ? args[dbIdx + 1]! : "beeline.duckdb";
  const positional = args.filter((a, i) => !a.startsWith("--") && (dbIdx < 0 || i !== dbIdx + 1));
  const [projectId, d1, d2] = positional;
  if (!projectId) {
    console.error("usage: pnpm inat:sync <projectId> [d1] [d2] [--anonymous] [--db path]");
    process.exit(2);
  }
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  const result = await syncINat(conn, { projectId: Number(projectId), d1, d2, anonymous });
  conn.closeSync();
  console.log(JSON.stringify(result));
}
