import type { DuckDBConnection } from "@duckdb/node-api";
import { createHash } from "node:crypto";
import { canonicalJson, oneSyncAtATime, readTokenFallback } from "./sync-inat.js";

/**
 * The nightly fetch of iNaturalist observations that carry a specimen's number
 * in an observation field (beeline-l58q). One run is one field, one
 * transaction, and a full fetch: every observation that carries the field, so
 * that an observation the next run no longer returns is known to be gone. The
 * runs go through the same queue as the project syncs, so none runs at the
 * same time as another.
 *
 * The list of fields is the table specimen_number_field (schema/061). What is
 * stored is in specimen_observation_load and specimen_observation_seen, not
 * observation_load: a photo of a pinned bee is not a sample, and promotion
 * reads that table. Matching to specimens is a set of views (schema/179).
 */

/** The run's source in sync_run: no project's, so nothing that reads a project's runs counts it. */
export const specimenFieldSource = (fieldId: number | bigint): string => `specimen-field:${fieldId}`;

/** The projection: what the matching and the photo credits need, and no coordinates or taxon. */
const FIELDS = [
  "id", "uuid", "observed_on", "updated_at",
  "user.id", "user.login",
  "ofvs.field_id", "ofvs.name", "ofvs.value",
  "photos.id", "photos.url", "photos.license_code", "photos.attribution",
].join(",");

export interface SpecimenNumberField {
  fieldId: number;
  fieldName: string;
  /** The atlas's program code, or null for a field every collection shares. */
  atlasCode: string | null;
}

/** Trim whitespace and nothing else: a leading E is part of a field number. */
export function cleanSpecimenNumber(raw: unknown): string {
  return String(raw ?? "").trim();
}

// A museum catalog number: the collection's letters, an underscore, a number
// (WSDA_2303966, BCBA_2459707).
const MUSEUM_NUMBER = /^[A-Za-z]+_\d+$/;
// The loose shapes of a Beeline field number (docs/field-number-history.md):
// seven or eight digits, an E and digits, or the name-based ids of 2018 and
// the few of 2019 (Andony_Melathopoulos:18.001.001, Lincoln_Best_19S-1.03).
// Loose on purpose: this only decides whether a value is worth keeping, and
// what it names is decided in the views.
const FIELD_NUMBER = /^(?:\d{7,8}|E\d+)$/;
const NAME_BASED = /^[A-Za-z][A-Za-z'.-]*(?:_[A-Za-z'.-]+)+[_:]?\d{1,2}[A-Za-z]?[-.]\d+(?:\.\d+)*$/;

/** Whether a cleaned value has the shape of something this store numbers or catalogs. */
export function looksLikeOurNumber(value: string): boolean {
  return MUSEUM_NUMBER.test(value) || FIELD_NUMBER.test(value) || NAME_BASED.test(value);
}

export interface SyncSpecimenFieldOptions {
  /** undefined means INAT_JWT or data/secrets/inat-jwt; null means explicitly tokenless (tests). */
  token?: string | null;
  /** Dev only; never the silent default. */
  anonymous?: boolean;
  perPage?: number;
  fetchImpl?: typeof fetch;
  pageDelayMs?: number;
  requestTimeoutMs?: number;
  signal?: AbortSignal;
  apiBase?: string;
}

export interface SyncSpecimenFieldResult {
  syncRunId: number;
  /** Observations the API returned, and how many of them had a value worth keeping. */
  fetched: number;
  kept: number;
  newLoads: number;
  unchanged: number;
}

/** The fields to fetch, from the table. */
export async function listSpecimenNumberFields(conn: DuckDBConnection): Promise<SpecimenNumberField[]> {
  const rows = (await (
    await conn.run(`SELECT field_id, field_name, atlas_code FROM specimen_number_field ORDER BY field_id`)
  ).getRows()) as [bigint | number, string, string | null][];
  return rows.map(([id, name, atlas]) => ({ fieldId: Number(id), fieldName: name, atlasCode: atlas }));
}

export function syncSpecimenField(
  conn: DuckDBConnection,
  field: SpecimenNumberField,
  opts: SyncSpecimenFieldOptions = {},
): Promise<SyncSpecimenFieldResult> {
  return oneSyncAtATime(() => syncField(conn, field, opts), opts.signal);
}

async function syncField(
  conn: DuckDBConnection,
  field: SpecimenNumberField,
  opts: SyncSpecimenFieldOptions,
): Promise<SyncSpecimenFieldResult> {
  const token = opts.token === null ? undefined : (opts.token ?? (await readTokenFallback()));
  if (!token && !opts.anonymous) {
    throw new Error("no iNaturalist token — refusing to run silently anonymous");
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const perPage = Math.min(opts.perPage ?? 200, 200);
  const apiBase = opts.apiBase ?? "https://api.inaturalist.org/v2";
  const source = specimenFieldSource(field.fieldId);
  // A field that belongs to an atlas holds only specimen numbers, so all its
  // values are kept. A shared field holds other collections' numbers and
  // free text, so only values shaped like ours are.
  const keepAll = field.atlasCode !== null;

  await conn.run("BEGIN TRANSACTION");
  try {
    const [[runId]] = (await (
      await conn.run(`INSERT INTO sync_run (source, authenticated) VALUES ($1, $2) RETURNING entity_id`, [source, !!token])
    ).getRows()) as [[number]];
    const syncRunId = Number(runId);

    let fetched = 0, kept = 0, newLoads = 0, unchanged = 0, idAbove = 0;
    let expectedTotal: number | undefined;
    for (;;) {
      opts.signal?.throwIfAborted();
      const url = new URL(`${apiBase}/observations`);
      url.searchParams.set(`field:${field.fieldName}`, "");
      url.searchParams.set("order_by", "id");
      url.searchParams.set("order", "asc");
      url.searchParams.set("id_above", String(idAbove));
      url.searchParams.set("per_page", String(perPage));
      url.searchParams.set("fields", FIELDS);
      const response = await fetchImpl(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.any([
          AbortSignal.timeout(opts.requestTimeoutMs ?? 60_000),
          ...(opts.signal ? [opts.signal] : []),
        ]),
      });
      if (!response.ok) throw new Error(`iNat API ${response.status} on ${url.pathname}?id_above=${idAbove}`);
      const body = (await response.json()) as { results?: unknown; total_results?: number };
      if (!Array.isArray(body.results)) {
        throw new Error(`iNat API returned no results array at id_above=${idAbove} — aborting the run`);
      }
      const results = body.results as Array<Record<string, unknown>>;
      if (typeof body.total_results === "number") expectedTotal = body.total_results;

      for (const obs of results) {
        fetched += 1;
        const values = fieldValues(obs, field.fieldId);
        // A result with no value for the field means iNaturalist filtered on
        // a field other than the one we think we asked for (renamed, or the
        // wrong one). Nothing it returned can be trusted, and a run that
        // looks complete would drop every observation it does not return.
        if (values === null) {
          throw new Error(
            `observation ${String(obs.id)} has no value for field ${field.fieldId} (${field.fieldName}) — ` +
              `the field was renamed or the wrong one was asked for; aborting the run`,
          );
        }
        if (!keepAll && !values.some(looksLikeOurNumber)) continue;
        kept += 1;
        if (await recordObservation(conn, syncRunId, obs)) newLoads += 1;
        else unchanged += 1;
      }

      if (results.length < perPage) break;
      const next = Number(results[results.length - 1]!.id);
      if (!Number.isFinite(next) || next <= idAbove) {
        throw new Error(`iNat pagination did not advance past id_above=${idAbove} — aborting instead of looping`);
      }
      idAbove = next;
      if (opts.pageDelayMs !== 0) await new Promise((r) => setTimeout(r, opts.pageDelayMs ?? 1100));
    }

    // The run is read as complete, so refuse a truncated one (as syncINat does).
    if (expectedTotal !== undefined && fetched < expectedTotal) {
      throw new Error(`iNat pagination ended after ${fetched} of ${expectedTotal} observations — refusing to record a truncated run`);
    }

    await conn.run(`UPDATE sync_run SET completed_at = now() WHERE entity_id = $1`, [syncRunId]);
    // Every run is a full fetch, so the earlier runs' presence rows say
    // nothing the latest does not. In the same transaction, so a failed run
    // leaves the earlier ones.
    await conn.run(
      `DELETE FROM specimen_observation_seen
       WHERE sync_run_id IN (SELECT entity_id FROM sync_run WHERE source = $1 AND entity_id <> $2)`,
      [source, syncRunId],
    );
    await conn.run("COMMIT");
    return { syncRunId, fetched, kept, newLoads, unchanged };
  } catch (err) {
    await conn.run("ROLLBACK");
    throw err;
  }
}

/**
 * The cleaned values an observation carries for a field, or null when it
 * carries the field not at all.
 */
function fieldValues(obs: Record<string, unknown>, fieldId: number): string[] | null {
  const ofvs = Array.isArray(obs.ofvs) ? (obs.ofvs as Array<Record<string, unknown>>) : [];
  const mine = ofvs.filter((o) => Number(o.field_id) === fieldId);
  return mine.length === 0 ? null : mine.map((o) => cleanSpecimenNumber(o.value));
}

/** Presence always; a load only where the projection's hash differs from the observation's latest. */
async function recordObservation(conn: DuckDBConnection, syncRunId: number, obs: Record<string, unknown>): Promise<boolean> {
  const id = Number(obs.id);
  await conn.run(`INSERT INTO specimen_observation_seen (sync_run_id, inat_id) VALUES ($1, $2)`, [syncRunId, id]);
  const content = canonicalJson(obs);
  const hash = createHash("sha256").update(content).digest("hex");
  const latest = (await (
    await conn.run(
      `SELECT content_hash FROM specimen_observation_load WHERE inat_id = $1 ORDER BY fetched_at DESC, entity_id DESC LIMIT 1`,
      [id],
    )
  ).getRows()) as [string][];
  if (latest[0]?.[0] === hash) return false;
  await conn.run(
    `INSERT INTO specimen_observation_load (inat_id, sync_run_id, content, content_hash) VALUES ($1, $2, $3, $4)`,
    [id, syncRunId, content, hash],
  );
  return true;
}
