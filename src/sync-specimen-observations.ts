import type { DuckDBConnection } from "@duckdb/node-api";
import { createHash } from "node:crypto";
import { refreshSpecimenObservationMatches } from "./refresh-specimen-observations.js";
import { PREFERRED_PLACE_ID } from "./fetch-inat-taxa.js";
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
 * reads that table. Matching to specimens is defined by views (schema/180), and its results are stored in tables (schema/061) that each run refreshes.
 */

/** The run's source in sync_run: no project's, so nothing that reads a project's runs counts it. */
export const specimenFieldSource = (fieldId: number | bigint): string => `specimen-field:${fieldId}`;

/**
 * The projection: what the matching and the photo credits need, the observation's own taxon (beeline-l58q.5), and
 * the point the public sees, with what says whether it is the true one (beeline-l58q.6). Private coordinates are not
 * asked for: the point is only compared with the sample's, and an obscured one is left out (schema/180). The taxon is
 * iNaturalist's answer for the observation, often only its poster's identification; an observation with none has a null
 * taxon.
 */
const FIELDS = [
  "id", "uuid", "observed_on",
  "user.id", "user.login",
  "ofvs.field_id", "ofvs.name", "ofvs.value",
  "photos.id", "photos.url", "photos.license_code", "photos.attribution",
  "taxon.id", "taxon.name", "taxon.rank", "taxon.preferred_common_name",
  "geojson", "positional_accuracy", "geoprivacy", "taxon_geoprivacy", "obscured",
].join(",");

export interface SpecimenNumberField {
  fieldId: number;
  fieldName: string;
  /** The atlas's program code, or null for a field every collection shares. */
  atlasCode: string | null;
}

/**
 * Trim whitespace and nothing else: a leading E is part of a field number.
 * The characters are listed, not left to trim(), which takes more of them than
 * the view specimen_observation (schema/180) does: both take a space, tab,
 * newline, return, form feed and the no-break space.
 */
export function cleanSpecimenNumber(raw: unknown): string {
  return String(raw ?? "").replace(/^[ \t\n\r\f\u00a0]+|[ \t\n\r\f\u00a0]+$/g, "");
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

/**
 * Whether a cleaned value has the shape of something this store numbers or catalogs. `prefixes` are the museum
 * catalog prefixes (museum_catalog_prefix, WSDA_): a known prefix followed by a number is kept however it was
 * typed, with a space, a hyphen, an underscore or nothing between them, so a volunteer's `WSDA 2303966` is kept and
 * listed as matching no specimen, where they can correct it. It is kept as written and never turned into a match.
 */
export function looksLikeOurNumber(value: string, prefixes: readonly string[] = []): boolean {
  if (MUSEUM_NUMBER.test(value) || FIELD_NUMBER.test(value) || NAME_BASED.test(value)) return true;
  return prefixes.some((prefix) => {
    const letters = prefix.replace(/_+$/, "");
    return letters !== "" && value.length > letters.length && value.slice(0, letters.length).toUpperCase() === letters.toUpperCase() && /^[\s_-]*\d+$/.test(value.slice(letters.length));
  });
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
  const prefixes = ((await (await conn.run(`SELECT prefix FROM museum_catalog_prefix`)).getRows()) as [string][]).map((r) => r[0]);

  await conn.run("BEGIN TRANSACTION");
  try {
    const [[runId]] = (await (
      await conn.run(`INSERT INTO sync_run (source, authenticated) VALUES ($1, $2) RETURNING entity_id`, [source, !!token])
    ).getRows()) as [[number]];
    const syncRunId = Number(runId);

    let fetched = 0, kept = 0, newLoads = 0, unchanged = 0, idAbove = 0;
    // What the API says there is above id 0 on the first page: all of it.
    let firstTotal: number | undefined;
    for (;;) {
      opts.signal?.throwIfAborted();
      const url = new URL(`${apiBase}/observations`);
      url.searchParams.set(`field:${field.fieldName}`, "");
      url.searchParams.set("order_by", "id");
      url.searchParams.set("order", "asc");
      url.searchParams.set("id_above", String(idAbove));
      url.searchParams.set("per_page", String(perPage));
      url.searchParams.set("fields", FIELDS);
      // Without these the common name follows the token's account settings, and a change there would write a new
      // load for every observation. The same as the taxa fetch (src/fetch-inat-taxa.ts).
      url.searchParams.set("locale", "en");
      url.searchParams.set("preferred_place_id", String(PREFERRED_PLACE_ID));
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
      // total_results counts only the observations above the id_above cursor
      // (measured: 2,150 at 0, 1,304 at 300000000), so it is a check on this
      // page and no other: a page shorter than a full one ends the fetch, and
      // it must then hold everything the API says is left.
      if (idAbove === 0 && typeof body.total_results === "number") firstTotal = body.total_results;
      // A short page ends the fetch, so it must say how many remain: a reply that omits the total cannot be told from
      // one cut short, and accepting it as the last page would let the run delete every sighting it did not reach.
      if (results.length < perPage && typeof body.total_results !== "number") {
        throw new Error(`iNat returned ${results.length} observations at id_above=${idAbove} with no total_results — refusing to take it for the last page`);
      }
      if (results.length < perPage && typeof body.total_results === "number" && body.total_results > results.length) {
        throw new Error(
          `iNat returned ${results.length} observations at id_above=${idAbove} but says ${body.total_results} remain — ` +
            `refusing to record a run that was cut short`,
        );
      }

      for (const obs of results) {
        fetched += 1;
        const values = fieldValues(obs, field.fieldId);
        // A result with no value for the field means iNaturalist returned an
        // observation for some other field than the one we think we asked
        // for. Nothing it returned can be trusted. (A renamed field returns
        // no results at all, which the check below the loop catches.)
        if (values === null) {
          throw new Error(
            `observation ${String(obs.id)} has no value for field ${field.fieldId} (${field.fieldName}) — ` +
              `iNaturalist did not filter on the field we asked for; aborting the run`,
          );
        }
        if (!keepAll && !values.some((v) => looksLikeOurNumber(v, prefixes))) continue;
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

    // The first page's total_results counts everything, so a run that
    // fetched fewer was cut short somewhere the per-page check could not see
    // (observations are only ever added above the cursor, so more is fine).
    if (firstTotal !== undefined && fetched < firstTotal) {
      throw new Error(`iNat pagination ended after ${fetched} of the ${firstTotal} observations it announced — refusing to record a truncated run`);
    }

    // iNaturalist answers a filter on a field name it does not know with no
    // observations at all, so a renamed field looks like a field everyone
    // removed. Completing such a run would delete every earlier sighting and
    // so every link. Refuse a run that returned nothing. Not a comparison with
    // the previous run's count: a refused run leaves that count as the one to
    // beat, so a field that genuinely shrank would be refused every night
    // after, and a renamed field returns nothing at all anyway.
    if (fetched === 0) {
      throw new Error(
        `${field.fieldName} (field ${field.fieldId}) returned no observations — ` +
          `the field may have been renamed; refusing to complete the run`,
      );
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
    // The stored matching, in this transaction, so the loads and what is
    // matched from them agree at every commit (refreshSpecimenObservationMatches).
    await refreshSpecimenObservationMatches(conn);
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

/**
 * The observation as this run read it. Presence always, naming the load the
 * run read: a new load where the projection's hash differs from the
 * observation's latest, otherwise that latest. True when the load was new.
 */
async function recordObservation(conn: DuckDBConnection, syncRunId: number, obs: Record<string, unknown>): Promise<boolean> {
  const id = Number(obs.id);
  const content = canonicalJson(obs);
  const hash = createHash("sha256").update(content).digest("hex");
  const latest = (await (
    await conn.run(
      `SELECT entity_id, content_hash FROM specimen_observation_load WHERE inat_id = $1 ORDER BY fetched_at DESC, entity_id DESC LIMIT 1`,
      [id],
    )
  ).getRows()) as [number, string][];
  let loadId = latest[0]?.[0];
  const isNew = latest[0]?.[1] !== hash;
  if (isNew) {
    // The taxon is also in `content`, and so in the hash: a changed taxon is a new load. The columns are what the
    // views read.
    const taxon = obs.taxon !== null && typeof obs.taxon === "object" ? (obs.taxon as Record<string, unknown>) : null;
    const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
    const taxonId = taxon !== null && taxon.id !== undefined && taxon.id !== null && Number.isFinite(Number(taxon.id)) ? Number(taxon.id) : null;
    const [[inserted]] = (await (
      await conn.run(
        `INSERT INTO specimen_observation_load (inat_id, sync_run_id, content, content_hash, inat_taxon_id, taxon_name, taxon_rank, taxon_common_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING entity_id`,
        [id, syncRunId, content, hash, taxonId, text(taxon?.name), text(taxon?.rank), text(taxon?.preferred_common_name)],
      )
    ).getRows()) as [[number]];
    loadId = inserted;
  }
  await conn.run(`INSERT INTO specimen_observation_seen (sync_run_id, inat_id, load_id) VALUES ($1, $2, $3)`, [syncRunId, id, loadId!]);
  return isNew;
}
