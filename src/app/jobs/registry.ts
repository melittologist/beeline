import { legacyExportPath, writeLegacyExport } from "../../legacy-export.js";
import { assertCopied, copyToOldBeeline, describeCopy } from "../../legacy-copy.js";
import { stat } from "node:fs/promises";
import { DEFAULT_RULINGS } from "../../compare-legacy-export.js";
import { changesDir, describeChanges, writeChanges } from "../../legacy-changes.js";
import { readRulings } from "../../legacy-export-rulings.js";
import {
  describeVolunteerImport,
  readOldVolunteerRecords,
  recordOldVolunteerDeterminations,
} from "../../legacy-volunteer-import.js";
import { BUDGET_WINDOW_HOURS, budgetProblems, describeUsage, measureFlyUsage } from "../../fly-usage.js";
import { commitDeterminationDrafts } from "../../commit-determinations.js";
import { describeFetch, ECDYSIS_COLLECTIONS, fetchEcdysis } from "../../fetch-ecdysis.js";
import { backUp, describeBackup } from "../../store-backup.js";
import type { Kysely } from "kysely";
import type { StoreFiles } from "../../db.js";
import { DEFAULT_DETERMINER_ALIASES, DEFAULT_TAXON_ALIASES } from "../../load-ecdysis.js";
import { deriveElevations } from "../../derive-elevation.js";
import { deriveLocalities, describeLocalities } from "../../derive-locality.js";
import { deriveAreas, describeAreas } from "../../derive-area.js";
import { fetchMissingTiles, type FetchTilesOptions } from "../../fetch-dem.js";
import { mintPipelineJwt } from "../../inat-jwt.js";
import { fetchInatTaxa, type FetchInatTaxaOptions } from "../../fetch-inat-taxa.js";
import { fetchPlantNames, NIGHTLY_PLANT_NAME_REQUESTS, type FetchPlantNamesOptions } from "../../fetch-plant-names.js";
import { fetchPlaces, type FetchPlacesOptions } from "../../fetch-places.js";
import type { Database } from "../../model.js";
import { duckdbReader, recordPersonChanges } from "../../person-change.js";
import { recordSampleChanges, type SampleLogPaths } from "../../sample-change.js";
import { promoteObservations } from "../../promote-observations.js";
import { checkObservationFields, checkObservationLocalities, checkObservationPlaces } from "../../refresh-observation-fields.js";
import { checkSampleMethods } from "../../check-sample-methods.js";
import { checkExpertCoverage } from "../../expert-coverage.js";
import { checkDeterminerNames } from "../../determiner-aliases.js";
import { fetchObservationsById, pruneSightings, syncINat, type FetchByIdOptions } from "../../sync-inat.js";
import { refreshSpecimenObservationMatches } from "../../refresh-specimen-observations.js";
import { listSpecimenNumberFields, syncSpecimenField, type SyncSpecimenFieldOptions } from "../../sync-specimen-observations.js";
import { DEFAULT_QUERY_COPY_PATH, type AppConfig } from "../config.js";
import { deploymentPath } from "../../deployment-path.js";
import { describeManifest, writeProgramArchives } from "../program-archives.js";
import { purgeIdleSessions } from "../session.js";
import { revokeOrphanedKeys } from "../api-keys.js";
import { forgetEntryTaxa } from "../determine.js";
import { describeRefresh, refreshEcdysisTaxonomy } from "../../load-ecdysis-taxonomy.js";
import { basename, join } from "node:path";
import { GBIF_ACCEPT_LOSS_JOB, describeGbif, gbifTrouble, readGbif, type ReadGbifOptions } from "../../load-gbif.js";
import { describeDiscoverLife, refreshDiscoverLife } from "../../load-discoverlife.js";
import { describeBatches, loadPendingBatches } from "../../old-label-batches.js";
import { describeLink, linkOldLabels } from "../../link-old-labels.js";
import { fetchEcdysisTaxonomyInChild } from "../../fetch-ecdysis-taxonomy-child.js";
import { JobInterrupted, type Job, type JobContext } from "./framework.js";
import type { DuckDBConnection } from "@duckdb/node-api";
import { APPLY_JOB, applyPending, applyWaiting, describeApply } from "../samples-upload-apply.js";
import { runAnnouncements } from "../../announcements.js";
import type { DecisionQueue } from "../decision-queue.js";
import { runMembershipFromRegistration } from "../../membership-from-registration.js";
import { clearEmailFingerprints, describeRegistrants, recordEmailFingerprints, recordRegistrants } from "../../registrations.js";

/** A fresh JWT per run (src/inat-jwt.ts); a failed mint aborts the job. */
const mintJwt = () => mintPipelineJwt();

/**
 * A step that is allowed to fail without failing the run catches its own
 * error and returns what the run's detail should say. It calls `onFailure`
 * as it does, so the step is still recorded as failed and /jobs and the menu
 * say so (beeline-222u). A stop at the step's own deadline is not a failure:
 * what is left waits for the next night by design.
 */
interface Tolerant {
  onFailure?: () => void;
}

/** Run a {@link Tolerant} step, recording it as failed when it says it did. */
function tolerantStep<T>(ctx: JobContext, label: string, fn: (onFailure: () => void) => Promise<T>): Promise<T> {
  let failed = false;
  return ctx.step(
    label,
    () =>
      fn(() => {
        failed = true;
      }),
    () => failed,
  );
}

/**
 * The incremental watermark for a source: start of the most recent completed
 * run that asked for everything-updated-since-X. A windowed sweep must not
 * advance it — the sweep proves nothing about edits to observations outside
 * its window, so using its start would skip those edits forever
 * (beeline-bwy). Sweeps bootstrap the chain only while no incremental run
 * has ever completed: at that point the store holds nothing but what sweeps
 * loaded, all of it inside the window.
 */
export async function lastSyncStart(db: Kysely<Database>, source: string): Promise<Date | null> {
  // A run that read one observer (the dashboard's check, beeline-yso) says
  // nothing about anybody else's edits, so it never moves the watermark.
  const completed = db
    .selectFrom("sync_run")
    .where("source", "=", source)
    .where("completed_at", "is not", null)
    .where("observer_user_id", "is", null);
  const incremental = await completed
    .where("updated_since", "is not", null)
    .select(({ fn }) => fn.max("started_at").as("at"))
    .executeTakeFirst();
  if (incremental?.at != null) return incremental.at;
  const any = await completed.select(({ fn }) => fn.max("started_at").as("at")).executeTakeFirst();
  return any?.at ?? null;
}

/** Overlap margin for incremental runs: re-fetching an hour twice is free (hash-dedup). */
const UPDATED_SINCE_MARGIN_MS = 60 * 60 * 1000;

const sweepStart = (sweepDays: number) => new Date(Date.now() - sweepDays * 86_400_000).toISOString().slice(0, 10);

/**
 * The places cache, brought up to date between sync and promote
 * (beeline-0oj). observation_place is the only route from an observation to
 * a state and so to an atlas, and a sync can bring in observations naming
 * places the cache has never seen; minting one of those before the fetch
 * gives the sample no state, no atlas and a place_unrecognised finding for
 * no reason except that a fetch had not run. Steady state is one request or
 * none — the view only refills when a sync introduces a new place.
 *
 * NEVER FAILS THE RUN. This is the only outbound dependency in the pipeline
 * other than the sync itself, and an unreachable places endpoint is not a
 * reason to skip promotion: a store with a slightly stale cache is fine, a
 * store that skipped promotion is not. So the failure is reported in the
 * run's detail, the way the elevation step reports missing tiles, and the
 * fill-only atlas refresh repairs the affected samples on the pass after the
 * fetch succeeds (sample_atlas_unfilled is its worklist).
 */
export async function refreshPlaces(
  conn: JobContext["conn"],
  opts: FetchPlacesOptions & Tolerant = {},
): Promise<string> {
  try {
    const r = await fetchPlaces(conn, opts);
    if (r.missing === 0) return "places cache complete";
    return (
      `${r.cached} places cached` +
      (r.unresolved.length > 0 ? `, ${r.unresolved.length} gone upstream (${r.unresolved.join(", ")})` : "")
    );
  } catch (err) {
    opts.onFailure?.();
    return `places fetch failed (${(err as Error).message}); promoting with the cache as it stands`;
  }
}

/**
 * One night's requests for the taxon cache: at most 60, which at the pace the
 * fetcher keeps (a request every 1.1 seconds, and about 1.7 to 1.9 seconds
 * each measured on cold fills) is about two minutes. A cold fill on production is
 * about 120 requests, so it takes two nights, and a steady night is the few
 * that the day's new hosts and the rolling refresh need.
 */
export const NIGHTLY_TAXON_REQUESTS = 60;

/**
 * How long the whole step may take, whatever the requests are doing: the cap
 * counts requests, and requests can be slow (each may take its own 30 second
 * timeout, so 60 of them could hold the nightly for 30 minutes). The step is
 * last of the store's own steps and the 3am backup follows, so this is what
 * keeps the cache from delaying it (see NIGHTLY_TILE_DEADLINE_MS). Chosen from
 * the nightly's real length: it starts at 2am and took from 36 seconds to 8
 * minutes on the 20 nights from 2026-11-04 to 2026-11-13, so even its longest
 * night plus this ends by about 2:16, 44 minutes before the backup starts.
 */
export const NIGHTLY_TAXON_DEADLINE_MS = 8 * 60_000;

/**
 * The iNaturalist taxon cache (schema/066), brought up to date after the
 * pipeline has done what the night is for. Nothing in promotion reads it, so
 * it runs last.
 *
 * NEVER FAILS THE RUN, for refreshPlaces's reason, and with less cause to:
 * a cache that is a night stale costs a page its common name, nothing more.
 * A shutdown is not a failure to report; it is rethrown for the framework.
 */
export async function refreshInatTaxa(
  conn: JobContext["conn"],
  opts: FetchInatTaxaOptions & Tolerant & { deadlineMs?: number } = {},
): Promise<string> {
  const deadlineMs = opts.deadlineMs ?? NIGHTLY_TAXON_DEADLINE_MS;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
  try {
    const r = await fetchInatTaxa(conn, { maxRequests: NIGHTLY_TAXON_REQUESTS, ...opts, signal });
    const gone = r.unresolved.length > 0 ? `, ${r.unresolved.length} gone upstream (${r.unresolved.join(", ")})` : "";
    const failed =
      r.errors.length > 0
        ? `; ${r.failed.length} taxon id(s) could not be read${r.failed.length > 0 ? ` (${r.failed.join(", ")})` : ""}, ` +
          `${r.errors.length} request error(s), the first: ${r.errors[0]}`
        : "";
    // A request that failed is caught inside the fetch and listed, not
    // thrown, so this is where the step learns of it (CodeRabbit on #342).
    if (r.errors.length > 0) opts.onFailure?.();
    if (r.requested === 0) return "taxa cache complete";
    return (
      `${r.cached} taxa read in ${r.requested} request(s) (${r.refreshed} refreshed)` +
      gone +
      failed +
      (r.capped ? `; stopped at the cap with more to fetch tomorrow` : "")
    );
  } catch (err) {
    // A shutdown stops the run, as it does at every step boundary.
    opts.signal?.throwIfAborted();
    // Batches stored before the failure or the deadline stay stored.
    if (deadline.aborted) {
      return `taxa fetch stopped after ${Math.round(deadlineMs / 60_000)} minutes; what it had stored stays and the rest waits for tomorrow`;
    }
    opts.onFailure?.();
    return `taxa fetch failed (${(err as Error).message}); what it had stored stays`;
  }
}

/**
 * How long the weekly GBIF job may run, whatever the requests are doing. Washington's and British Columbia's
 * specimens are asked for 100 numbers a request (about 540 requests) and Oregon's dataset paged 300 records at a time
 * (about 240 pages, in slices under GBIF's 10,000-result window), at a tenth of a second of courtesy after each. Oregon alone took 242 requests and 403 s from Hostess on 2026-12-12; the whole job is expected to take about 15 minutes.
 */
export const GBIF_DEADLINE_MS = 30 * 60_000;

/**
 * Which specimens GBIF holds (beeline-t1ua): each dataset asked for and tied to specimens
 * (src/load-gbif.ts). NEVER FAILS THE RUN, for refreshInatTaxa's reason: a link to GBIF a week stale costs a page
 * nothing but the newest records. A dataset that could not be read, or whose answer the deletion guard refused,
 * marks the step failed so /jobs and the menu say so, and the others still run. A shutdown is rethrown.
 */
export async function refreshGbif(
  conn: JobContext["conn"],
  opts: ReadGbifOptions & Tolerant & { deadlineMs?: number } = {},
): Promise<string> {
  const deadlineMs = opts.deadlineMs ?? GBIF_DEADLINE_MS;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
  try {
    const outcomes = await readGbif(conn, { ...opts, signal });
    if (gbifTrouble(outcomes)) opts.onFailure?.();
    return describeGbif(outcomes);
  } catch (err) {
    opts.signal?.throwIfAborted();
    opts.onFailure?.();
    return deadline.aborted
      ? `GBIF read stopped after ${Math.round(deadlineMs / 60_000)} minutes; what was written stays and the rest waits for next week`
      : `GBIF read failed (${(err as Error).message}); what was written stays`;
  }
}

/** How long the plant-names job may run, whatever the requests are doing: it starts at 1am and the pipeline at 2am. */
export const PLANT_NAMES_DEADLINE_MS = 15 * 60_000;

/**
 * Plant names put to iNaturalist (src/fetch-plant-names.ts): the old plant
 * list's, and the hosts of samples that have a name and no host id,
 * then the taxa they led to read into the cache, as the nightly's step does.
 * The cache's rolling refresh is left to the nightly pipeline, which runs it
 * an hour later: this job reads only the taxa the names reached.
 * NEVER FAILS THE RUN, for refreshInatTaxa's reason; a shutdown is rethrown.
 * `step` records each part as a job step; by default each simply runs.
 */
export async function refreshPlantNames(
  conn: JobContext["conn"],
  opts: FetchPlantNamesOptions & { deadlineMs?: number; step?: JobContext["step"] } = {},
): Promise<string> {
  const deadlineMs = opts.deadlineMs ?? PLANT_NAMES_DEADLINE_MS;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
  const step: JobContext["step"] = opts.step ?? ((_label, fn) => fn());
  const parts: string[] = [];
  try {
    // Any request error marks the step failed (as the taxa step does on main) while the
    // run goes on, so /jobs and the menu say so (beeline-222u). A name iNaturalist refuses
    // with a 400, 414 or 422 is recorded as could not be asked and is no error (fetch-plant-names.ts),
    // so only a failure that may pass marks the step.
    const r = await step(
      "ask for plant names",
      () => fetchPlantNames(conn, { maxRequests: NIGHTLY_PLANT_NAME_REQUESTS, ...opts, signal }),
      (result) => result.errors.length > 0,
    );
    // A shutdown that landed after the step began, before any request, returns quietly from the
    // fetch; it must still end this job as a shutdown, not as a run that finished.
    opts.signal?.throwIfAborted();
    parts.push(
      r.unlooked === 0
        ? "every plant name answered"
        : `${r.stored} plant names answered of the ${r.unlooked} waiting ` +
            `(of those waiting, ${r.unlookedOnList} on the plant list and ${r.unlookedHostsOnly} only samples' hosts)` +
            (r.refused > 0 ? `; ${r.refused} recorded as could not be asked (iNaturalist refused the name)` : "") +
            (r.errors.length > 0 ? `; ${r.errors.length} request error(s), the first: ${r.errors[0]}` : "") +
            (r.stoppedEarly ? "; the rest wait for the next run" : ""),
    );
    // After a 429 nothing more is asked of iNaturalist tonight, taxa included.
    if (r.requested > 0 && !r.rateLimited) {
      // The same fetch options, so a test's or a run's own fetch reaches the taxa too; not apiBase, which is the names' endpoint.
      const { fetchImpl, requestDelayMs, requestTimeoutMs } = opts;
      let taxaFailed = false;
      parts.push(
        await step(
          "fetch taxa the names reached",
          () =>
            refreshInatTaxa(conn, {
              fetchImpl, requestDelayMs, requestTimeoutMs, signal: opts.signal, skipRefresh: true,
              onFailure: () => {
                taxaFailed = true;
              },
            }),
          () => taxaFailed,
        ),
      );
    }
  } catch (err) {
    opts.signal?.throwIfAborted();
    parts.push(
      deadline.aborted
        ? `plant names stopped after ${Math.round(deadlineMs / 60_000)} minutes; what was stored stays`
        : `plant names failed (${(err as Error).message}); what was stored stays`,
    );
  }
  return parts.join("; ");
}

/** How many cited observations one night may ask iNaturalist for: ten requests. */
export const NIGHTLY_CITED_LIMIT = 2_000;

/**
 * The observations samples cite that no sync has read (beeline-7vsw), asked
 * for by id. A project sweep only returns observations in its project, and
 * 1,537 samples on the dev store cite one in none of them — legacy links, the
 * old system's — so their geoprivacy was never read, and the listings
 * withhold their location from other volunteers for want of knowing
 * (src/app/listings.ts `withheld`, which defines "unread" the same way). The
 * ones iNaturalist no longer has stay unread and are asked about again each
 * night: a few hundred ids, two or three requests. Each answer without one is
 * recorded in observation_absent (schema/060, beeline-wcc6), which flags the
 * samples citing it and tells their pages the observation is gone; asking
 * again is what would notice one coming back.
 *
 * NEVER FAILS THE RUN, for refreshPlaces's reason: a location withheld one
 * more night is no harm, and a skipped promotion is.
 */
export async function refreshCitedObservations(
  conn: JobContext["conn"],
  opts: Omit<FetchByIdOptions, "ids"> & Tolerant & { limit?: number } = {},
): Promise<string> {
  try {
    const rows = (await (
      await conn.run(
        `SELECT DISTINCT s.inat_observation_id
         FROM sample s
         LEFT JOIN observation_field f ON f.inat_id = s.inat_observation_id
         WHERE s.inat_observation_id IS NOT NULL AND f.inat_id IS NULL
         ORDER BY 1
         LIMIT ${Math.trunc(opts.limit ?? NIGHTLY_CITED_LIMIT)}`,
      )
    ).getRows()) as [bigint | number][];
    if (rows.length === 0) return "every cited observation read";
    const r = await fetchObservationsById(conn, { ...opts, ids: rows.map(([id]) => Number(id)) });
    return `${r.fetched} of ${r.asked} cited observations read by id (${r.newLoads} new)` +
      (r.asked > r.fetched ? `, ${r.asked - r.fetched} gone from iNaturalist` : "");
  } catch (err) {
    opts.onFailure?.();
    return `cited observations not read (${(err as Error).message}); promoting without them`;
  }
}

/**
 * How long the whole fetch of specimen photos may take, whatever the requests
 * are doing: each request has its own 60 second timeout, and nothing else
 * bounds the step. It runs after the taxa step (NIGHTLY_TAXON_DEADLINE_MS) and
 * the 3am backup follows. Two fields take about 18 requests, a second apart,
 * so about 20 seconds when iNaturalist is quiet (measured 2026-12-12: 2,150
 * observations of WABA and 1,322 of Catalog Number, 200 to a page); ten minutes
 * leaves room for a slow night and, after the nightly's longest recorded
 * length of 8 minutes (2026-11-04 to 2026-11-13) and the taxa step's own 8,
 * still ends before 2:30, half an hour before the backup.
 */
export const NIGHTLY_SPECIMEN_PHOTOS_DEADLINE_MS = 10 * 60_000;

/**
 * Whether an error is the deadline's own stop: its abort reason, or an error caused by it. Judged by identity and
 * not by the error's name, since a request's own 60-second timeout is a TimeoutError too and is a failure even when
 * the deadline also passes while the run rolls back.
 */
function isDeadlineStop(err: unknown, deadline: AbortSignal): boolean {
  return deadline.aborted && (err === deadline.reason || (err instanceof Error && err.cause === deadline.reason));
}

/**
 * "N linked, M not" in the active seasons and again in the settled ones, by the store's own line (season.active_since):
 * a link by the date its specimen's sample was collected, an observation that links to nothing by its own date. One
 * with no date counts as active, since nothing says it has settled.
 */
async function matchSummary(conn: JobContext["conn"], m: { links: number; unlinkedObservations: number }): Promise<string> {
  const [[linkedActive, unlinkedActive]] = (await (
    await conn.run(
      `SELECT
         (SELECT count(*) FROM specimen_observation_link l
            JOIN specimen sp ON sp.entity_id = l.specimen_id
            JOIN sample s ON s.entity_id = sp.sample_id
            CROSS JOIN season WHERE s.date_start >= season.active_since),
         (SELECT count(DISTINCT u.inat_id) FROM specimen_observation_unlinked u
            CROSS JOIN season WHERE u.observed_on IS NULL OR u.observed_on >= season.active_since)`,
    )
  ).getRows()) as [[bigint | number, bigint | number]];
  const la = Number(linkedActive), ua = Number(unlinkedActive);
  return `active seasons ${la} linked, ${ua} not; settled ${m.links - la} linked, ${m.unlinkedObservations - ua} not`;
}

/**
 * The iNaturalist observations that carry a specimen's number, one full fetch
 * for each field in specimen_number_field (beeline-l58q). Each field is a run
 * and a transaction of its own, so one field's failure leaves the other's
 * fetched, and what an earlier night stored stays.
 *
 * NEVER FAILS THE RUN, for refreshPlaces's reason: a photo linked one more
 * night late is no harm, and a skipped promotion is. A shutdown is rethrown.
 * A stop at the deadline is not a failure. A run whose fetch had not finished
 * when the deadline came is rolled back and keeps the field's earlier
 * sightings, and tomorrow's run does it again; a run that had fetched every
 * page is complete and commits, whatever the clock says by then.
 */
export async function refreshSpecimenObservations(
  conn: JobContext["conn"],
  opts: SyncSpecimenFieldOptions & Tolerant & {
    deadlineMs?: number;
    /** Tests only: a deadline they trip themselves, so the outcome does not depend on how fast the machine is. */
    deadline?: AbortSignal;
  } = {},
): Promise<string> {
  const deadlineMs = opts.deadlineMs ?? NIGHTLY_SPECIMEN_PHOTOS_DEADLINE_MS;
  const deadline = opts.deadline ?? AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
  const parts: string[] = [];
  try {
    for (const field of await listSpecimenNumberFields(conn)) {
      try {
        const r = await syncSpecimenField(conn, field, { ...opts, signal });
        parts.push(`${field.fieldName}: ${r.kept} of ${r.fetched} observations kept (${r.newLoads} new)`);
      } catch (err) {
        // A shutdown, not the deadline, is the caller's to see.
        opts.signal?.throwIfAborted();
        // Classified by this field's own error, not by whether the timer has
        // fired since: an HTTP error from iNaturalist is a failure even when
        // the deadline expired while the run rolled back. The deadline stops
        // the fetch by aborting its request or its check between pages, and
        // either way the error is the deadline's own reason.
        if (isDeadlineStop(err, deadline)) {
          parts.push(`${field.fieldName}: stopped at the ${Math.round(deadlineMs / 60_000)} minute limit; its earlier sightings stay`);
          break;
        }
        opts.onFailure?.();
        parts.push(`${field.fieldName}: not read (${(err as Error).message})`);
        // No more fields once the time is up; the next night does them.
        if (deadline.aborted) break;
      }
    }
  } catch (err) {
    opts.signal?.throwIfAborted();
    opts.onFailure?.();
    parts.push(`specimen photos not read (${(err as Error).message})`);
  }
  // Match whatever is stored, once more, after promotion, whether or not the
  // fetches above got anywhere. A change made in the app during the day waits
  // for this, and so does a catalog number: the Ecdysis fetch that writes them
  // runs at 3am, after this job, so it reaches the links the next night
  // (schema/061).
  try {
    opts.signal?.throwIfAborted();
    const m = await refreshSpecimenObservationMatches(conn, { transaction: true });
    parts.push(await matchSummary(conn, m));
  } catch (err) {
    opts.signal?.throwIfAborted();
    opts.onFailure?.();
    parts.push(`photos not matched (${(err as Error).message})`);
  }
  return `specimen photos on iNaturalist, ${parts.join("; ")}`;
}

/**
 * How many DEM tiles one run may download. The sandbox's 123 tiles average
 * 14 MB, so this is about 350 MB, and fetching 83 of them by hand on
 * 2026-10-16 took a few minutes; a store that suddenly gains a continent's
 * worth of gaps fills over several nights rather than spending one
 * downloading (beeline-z08).
 */
export const NIGHTLY_TILE_LIMIT = 25;

/** How long one run may spend fetching tiles, all of them together. */
export const NIGHTLY_TILE_DEADLINE_MS = 15 * 60_000;

/**
 * The DEM tiles the pending elevations need and the disk lacks, fetched just
 * before deriving (beeline-z08). Until this, the nightly only named the tiles
 * it was missing, and somebody had to run `pnpm elevation:fetch` by hand in
 * maintenance mode; a full sync on 2026-10-14 left 609 samples waiting on 83
 * tiles, most of them in Oregon and Washington.
 *
 * NEVER FAILS THE RUN, for refreshPlaces's reason: an elevation is never a
 * QC finding and never blocks printing, so derivation goes on with the tiles
 * on disk and the detail says what went wrong. A tile neither source has is
 * left to the derive step's list of missing tiles, as before.
 */
export async function refreshTiles(
  conn: JobContext["conn"],
  demDir: string,
  opts: FetchTilesOptions & Tolerant & { deadlineMs?: number } = {},
): Promise<string | null> {
  // The whole fetch has a deadline as well as each request, since 25 slow
  // downloads just inside their own ten-minute timeouts would hold the
  // nightly for hours and push the 3am backup out of the night window
  // (CodeRabbit). Tiles that arrived before it are kept; the rest wait.
  const deadlineMs = opts.deadlineMs ?? NIGHTLY_TILE_DEADLINE_MS;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
  try {
    const r = await fetchMissingTiles(conn, demDir, { limit: NIGHTLY_TILE_LIMIT, ...opts, signal });
    const fetched = r.fromSrtm.length + r.fromGlo30.length;
    if (fetched === 0 && r.deferred === 0) return null;
    return `${fetched} elevation tile(s) fetched` + (r.deferred > 0 ? `, ${r.deferred} left for the next run` : "");
  } catch (err) {
    // A shutdown stops the run, as it does at every step boundary.
    opts.signal?.throwIfAborted();
    if (deadline.aborted) {
      return `elevation tile fetch stopped after ${Math.round(deadlineMs / 60_000)} minutes; deriving from the tiles on disk`;
    }
    opts.onFailure?.();
    return `elevation tile fetch failed (${(err as Error).message}); deriving from the tiles on disk`;
  }
}

/** Where the gazetteer goes on the machine (docs/runbooks/deploy-fly.md); built on a workstation. */
export const GAZETTEER_PATH = "data/gazetteer.duckdb";

/** Where the DEM tiles are kept; the nightly fetches the ones it lacks (beeline-z08). */
export const DEM_DIR = "data/dem";

/**
 * A locality named from each sample's coordinates (beeline-7i6), after
 * elevations. NEVER FAILS THE RUN, for refreshTiles's reason: a suggested
 * locality is never a QC finding and never blocks printing, so a failure is
 * said in the run's detail and the rest of the night goes on.
 */
export async function refreshLocalities(
  conn: JobContext["conn"],
  gazetteerPath: string,
  signal?: AbortSignal,
  onFailure?: () => void,
): Promise<string | null> {
  try {
    return describeLocalities(await deriveLocalities(conn, gazetteerPath, { signal }));
  } catch (err) {
    signal?.throwIfAborted();
    onFailure?.();
    return `naming localities failed (${(err as Error).message})`;
  }
}

/**
 * Which areas each sample lies inside (beeline-9jd4), before localities, and
 * the county of each sample still to print written from them (beeline-313x).
 * NEVER FAILS THE RUN, for refreshLocalities's reason: being inside a
 * wilderness is a note on the sample, not a QC finding, and never blocks
 * printing (Peter, 2026-10-26); a county not written tonight keeps the one
 * it has.
 */
export async function refreshAreas(
  conn: JobContext["conn"],
  gazetteerPath: string,
  signal?: AbortSignal,
  onFailure?: () => void,
): Promise<{ detail: string | null; countiesStamped: number }> {
  try {
    const result = await deriveAreas(conn, gazetteerPath, { signal, stampCounties: true });
    return { detail: describeAreas(result), countiesStamped: result.countiesStamped };
  } catch (err) {
    signal?.throwIfAborted();
    onFailure?.();
    return { detail: `finding areas failed (${(err as Error).message})`, countiesStamped: 0 };
  }
}

/**
 * Every file the app's DuckDB statements read or write besides the store
 * itself, which is all they are allowed to reach (beeline-pnqr.3,
 * `limitFileAccess` in src/db.ts). The rest of what the app keeps under
 * `data/` is read and written by Node and is deliberately not here: the
 * overlays and change logs, the elevation tiles, the print runs, and
 * `data/secrets/`, which holds the pipeline's iNaturalist token.
 *
 * A job or a page that makes DuckDB touch a new file (`read_csv`, `COPY`,
 * `ATTACH`, `ST_Read`) must add it here, or the statement fails with
 * "file system operations are disabled by configuration".
 * test/store-file-limit.test.ts runs each of these under the limit.
 */
export function storeFiles(
  config: Pick<AppConfig, "exportsDir" | "backupsDir" | "ecdysisDir">,
  gazetteerPath: string = GAZETTEER_PATH,
): StoreFiles {
  return {
    directories: [
      // The legacy export: `COPY ... TO` its body file (writeLegacyExport).
      config.exportsDir,
      // The nightly backup attaches its copy of the store in a `run-` folder here (snapshotCatalog).
      config.backupsDir,
      // The Ecdysis archive is unpacked into a folder here and read with read_csv (loadEcdysis).
      config.ecdysisDir,
    ],
    // The spellings of determiners' names and the taxon aliases, read with the Ecdysis archive.
    files: [DEFAULT_DETERMINER_ALIASES, DEFAULT_TAXON_ALIASES],
    // Attached read-only to name areas and localities (deriveAreas, deriveLocalities).
    databases: [gazetteerPath],
  };
}

/**
 * The authored files the nightly backup carries. The sample snapshot and the
 * sample entries are in the store and go with it (ADR 0009, beeline-j5bd). The
 * frozen old log and the journal are files outside it and are carried too, and
 * the file the snapshot is imported from, live and as `.imported`, wherever it
 * exists: a backup made while an import is refused, or before one has run, must
 * still hold the snapshot.
 */
export function authoredFiles(
  config: Pick<AppConfig, "personChangesPath" | "sampleChangesPath" | "sampleStatePath"> &
    Partial<Pick<AppConfig, "sampleJournalPath" | "correctionsPath" | "personOverlayPath" | "sampleOverlayPath" | "programContactsPath">>,
): string[] {
  const files = [
    config.correctionsPath ?? deploymentPath("data/corrections.csv"),
    config.personOverlayPath ?? deploymentPath("data/person-overlay.csv"),
    config.sampleOverlayPath ?? deploymentPath("data/sample-overlay.csv"),
    config.programContactsPath ?? deploymentPath("data/program-contacts.csv"),
    config.personChangesPath,
    config.sampleChangesPath,
    ...(config.sampleJournalPath === undefined ? [] : [config.sampleJournalPath]),
    config.sampleStatePath,
    `${config.sampleStatePath}.imported`,
  ];
  // Each file is a member of the archive under its own name, so two with one name would be one member written twice.
  const seen = new Map<string, string>();
  for (const f of files) {
    const earlier = seen.get(basename(f));
    if (earlier !== undefined) throw new Error(`${f} and ${earlier} would both be authored/${basename(f)} in the backup`);
    seen.set(basename(f), f);
  }
  return files;
}

/**
 * The nightly's closing checks on staff's expert marks (beeline-jwjf): the nodes the marks cover are made level with their
 * definition, then the alias table is made level with its file and names that belong to one person yet are not in it are
 * listed. Reports only: a failure of the second becomes a message, but a stopped run (an aborted signal) is never turned into
 * one, so it cannot be recorded as succeeded. Returns what to add to the run's detail, or null.
 */
export async function closingExpertChecks(
  conn: DuckDBConnection,
  signal: AbortSignal | undefined,
  checks: { coverage: (conn: DuckDBConnection) => Promise<string | null>; names: (conn: DuckDBConnection) => Promise<string | null> } = {
    coverage: checkExpertCoverage,
    names: checkDeterminerNames,
  },
): Promise<string | null> {
  const messages = [await checks.coverage(conn)];
  try {
    messages.push(await checks.names(conn));
  } catch (err) {
    if (signal?.aborted) throw err;
    messages.push(`determiner names not checked (${err instanceof Error ? err.message : String(err)})`);
  }
  const said = messages.filter((m): m is string => m !== null);
  return said.length === 0 ? null : said.join("; ");
}

/** Fetch places, promote, elevation, areas and localities, shared by both sync jobs. Exported for its test. */
export async function pipelineTail(
  ctx: JobContext,
  parts: string[],
  personChanges: string,
  samplePaths: SampleLogPaths,
  sampleOverlayPath?: string,
  tiles: FetchTilesOptions & { demDir?: string; gazetteerPath?: string } = {},
  /** The token the sync read iNaturalist with. Without one the specimen photos are not fetched. */
  inatToken?: string,
): Promise<string> {
  // After the runs, so the sightings each just wrote are the ones kept. It is
  // housekeeping the next night repeats, so a failure is reported and the run
  // goes on to promotion.
  const forgotten = await tolerantStep(ctx, "forget repeated sightings", async (onFailure) => {
    try {
      const n = await pruneSightings(ctx.conn);
      return n > 0 ? `${n} repeated sightings forgotten` : null;
    } catch (err) {
      onFailure();
      return `repeated sightings not forgotten (${err instanceof Error ? err.message : String(err)})`;
    }
  });
  if (forgotten !== null) parts.push(forgotten);
  parts.push(await tolerantStep(ctx, "fetch places", (onFailure) => refreshPlaces(ctx.conn, { signal: ctx.signal, onFailure })));
  // Before promotion, which refreshes all three stored copies (fields,
  // places and localities): a check run after it could never see a copy that
  // a writer forgot to refresh. So these look at what the day's writers (the
  // sync, the places fetch and any daytime promotion) left. The stale views
  // are read by nothing else, and promotion writes believed-true coordinates
  // from the fields table (beeline-pw1q.2). Each check costs one derivation
  // of every observation. A failure is held and the run fails at the end,
  // after the refusal below has been looked at, so one does not hide another.
  let staleFields: Error | null = null;
  try {
    await ctx.step("check stored observation fields", () => checkObservationFields(ctx.conn));
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    staleFields = err instanceof Error ? err : new Error(String(err));
  }
  // The same for the place and the locality stored from the loads and the
  // places cache (observation_place_stale, observation_locality_stale;
  // beeline-amdt.8): four writers refresh them, and a row a view names is one
  // that a writer did not.
  let stalePlaces: Error | null = null;
  try {
    await ctx.step("check stored observation places", () => checkObservationPlaces(ctx.conn));
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    stalePlaces = err instanceof Error ? err : new Error(String(err));
  }
  let staleLocalities: Error | null = null;
  try {
    await ctx.step("check stored observation localities", () => checkObservationLocalities(ctx.conn));
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    staleLocalities = err instanceof Error ? err : new Error(String(err));
  }
  const promoted = await ctx.step("promote observations", () =>
    promoteObservations(ctx.conn, { sampleOverlayPath, retry: { signal: ctx.signal } }),
  );
  parts.push(`${promoted.linkedSamples} samples linked`);
  // A promotion that lost a write race and was run again says so in the
  // run's detail: a retry that keeps happening is a writer worth finding.
  if (promoted.retries > 0) parts.push(`promotion retried ${promoted.retries}× after a write conflict`);
  // A printed sample's coordinates changing is rare enough to name: these are
  // imported stand-ins replaced by the true point (beeline-b34).
  if (promoted.standinsCorrected > 0) {
    parts.push(`${promoted.standinsCorrected} stand-in point(s) replaced by the true one`);
  }
  // A staff decision naming a sample the store no longer holds is a standing
  // condition somebody should read, not a failure: the run's detail carries
  // it and the rest of the pipeline goes on.
  if (promoted.overlayUnresolved.length > 0) {
    parts.push(`${promoted.overlayUnresolved.length} sample overlay row(s) name no sample`);
  }
  // iNaturalist renames an account and promotion rewrites the cached login,
  // which used to happen with no trace at all (beeline-o22). Recorded as its
  // own step rather than inside promotion, because the log is the app's file
  // and promotion is a pure store operation that tests run without one.
  const recorded = await ctx.step("record person changes", () =>
    recordPersonChanges(duckdbReader(ctx.conn), personChanges, { source: "observation_promotion" }),
  );
  if (recorded.appended > 0) parts.push(`${recorded.appended} person changes recorded`);
  // And the samples — the nightly IS the change log's headline writer: the
  // coordinate rewrites, the minting, the free-links. This was wired into the
  // CLI promotion and not here, so a deployed app that never restarted would
  // never have recorded any of it; the adversarial review of PR #32 caught it
  // before the first nightly ran.
  const samples = await ctx.step("record sample changes", () =>
    recordSampleChanges(duckdbReader(ctx.conn), samplePaths, { source: "observation_promotion", jobRunId: ctx.runId }),
  );
  if (samples.baselined) parts.push("sample change log baselined");
  else if (samples.appended > 0) parts.push(`${samples.appended} sample changes recorded`);
  // The number that shows the release that records colliding samples did its work (beeline-vdd3).
  if (samples.seeded > 0) parts.push(`${samples.seeded} colliding samples given a row, none recorded`);
  const demDir = tiles.demDir ?? deploymentPath(DEM_DIR);
  const fetched = await tolerantStep(ctx, "fetch elevation tiles", (onFailure) =>
    refreshTiles(ctx.conn, demDir, { signal: ctx.signal, ...tiles, onFailure }),
  );
  if (fetched !== null) parts.push(fetched);
  const elevation = await ctx.step("derive elevations", () => deriveElevations(ctx.conn, demDir));
  parts.push(
    `elevation ${elevation.filled}/${elevation.gaps} filled` +
      (elevation.refused > 0 ? `, ${elevation.refused} refused as too uncertain` : "") +
      (elevation.missingTiles.length > 0 ? ` (missing tiles: ${elevation.missingTiles.join(", ")})` : ""),
  );
  const gazetteerPath = tiles.gazetteerPath ?? deploymentPath(GAZETTEER_PATH);
  const areas = await tolerantStep(ctx, "find areas", (onFailure) => refreshAreas(ctx.conn, gazetteerPath, ctx.signal, onFailure));
  if (areas.detail !== null) parts.push(areas.detail);
  // The counties it wrote are recorded as the coordinates' doing, in a pass
  // of their own, so the next promotion's pass does not credit them to an
  // iNaturalist sync. Not where the pass above was refused: this one would
  // be refused for the same reason, which the end of the run reports. A
  // refusal of this pass alone is reported the same way.
  let refused = samples.refused;
  if (areas.countiesStamped > 0 && refused === null) {
    const stamped = await ctx.step("record county changes", () =>
      recordSampleChanges(duckdbReader(ctx.conn), samplePaths, { source: "coordinates", jobRunId: ctx.runId }),
    );
    if (stamped.appended > 0) parts.push(`${stamped.appended} county change(s) recorded`);
    if (stamped.seeded > 0) parts.push(`${stamped.seeded} colliding samples given a row, none recorded`);
    refused = stamped.refused;
  }
  const localities = await tolerantStep(ctx, "name localities", (onFailure) =>
    refreshLocalities(ctx.conn, gazetteerPath, ctx.signal, onFailure),
  );
  if (localities !== null) parts.push(localities);
  // Last of the store's own steps and ahead of the check below, so a refusal
  // does not stop the cache filling and the cache cannot make the check
  // late; never fails the run (refreshInatTaxa).
  parts.push(await tolerantStep(ctx, "fetch taxa", (onFailure) => refreshInatTaxa(ctx.conn, { signal: ctx.signal, onFailure })));
  // The photos volunteers post of pinned specimens (beeline-l58q). After the
  // store's own steps, since nothing in promotion reads them; never fails the
  // run. Only with the sync's token: the jobs pass theirs, and a caller with
  // none (a test) must not reach iNaturalist.
  if (inatToken !== undefined) {
    parts.push(
      await tolerantStep(ctx, "fetch specimen photos", (onFailure) =>
        refreshSpecimenObservations(ctx.conn, { token: inatToken, signal: ctx.signal, onFailure }),
      ),
    );
  }
  // The same for the methods, which promotion does not refresh and so stay last: every writer of a sample's method as written
  // writes its method with it, and a row the view names is one that did not
  // (beeline-ni5m.15). Counted, never named.
  let staleMethods: Error | null = null;
  try {
    await ctx.step("check stored sample methods", () => checkSampleMethods(ctx.conn));
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    staleMethods = err instanceof Error ? err : new Error(String(err));
  }
  // The nodes staff's expert marks cover (beeline-jwjf): a writer of the tree that forgot to rebuild the table leaves it out
  // of step, which this repairs and reports. Never fails the run: the table is derived, and rebuilding it is the repair.
  try {
    const repaired = await ctx.step("check expert coverage", () => closingExpertChecks(ctx.conn, ctx.signal));
    if (repaired !== null) parts.push(repaired);
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    parts.push(`expert coverage not checked (${err instanceof Error ? err.message : String(err)})`);
  }
  const stale = [staleFields, stalePlaces, staleLocalities, staleMethods].filter((e): e is Error => e !== null).map((e) => e.message).join("; ");
  // A refused snapshot (beeline-hrw) fails the run — after every store step
  // has done its work, so nothing the nightly is for waits on it — because a
  // refusal is a standing condition that needs a person, and a run marked
  // succeeded would leave `/healthz/jobs` green while the history went
  // unrecorded night after night (CodeRabbit on PR #92). The retry is the
  // framework's ordinary one: every fifteen minutes inside the night
  // carve-out, an incremental sync and a promotion each time, bounded by
  // the carve-out's end; `failing` is what the health check then says, with
  // this message as the detail.
  if (refused !== null) {
    throw new Error(
      `sample history not recorded: ${refused} (${parts.join("; ")})` + (stale !== "" ? `; ${stale}` : ""),
    );
  }
  if (stale !== "") throw new Error(`${stale} (${parts.join("; ")})`);
  return parts.join("; ");
}

/**
 * The read of Ecdysis the nightly job and the manual one share: each collection fetched and loaded on its own, so one
 * atlas's failure neither stops the next nor hides what the others did, and the run fails, naming each that failed,
 * after every collection has had its turn. `force` downloads a collection read whole whatever the probe says.
 */
async function readEcdysis(config: Partial<Pick<AppConfig, "ecdysis" | "ecdysisDir">>, ctx: JobContext, force: boolean): Promise<string> {
  if (!config.ecdysis) return "no Ecdysis login (ECDYSIS_USERNAME / ECDYSIS_PASSWORD) — nothing to fetch";
  const parts: string[] = [];
  let failed = false;
  for (const collection of ECDYSIS_COLLECTIONS) {
    try {
      const r = await fetchEcdysis(ctx.conn, collection, {
        dir: config.ecdysisDir ?? deploymentPath("data/ecdysis"),
        credentials: config.ecdysis,
        signal: ctx.signal,
        step: ctx.step,
        force,
      });
      parts.push(describeFetch(r));
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      failed = true;
      parts.push(`${collection.program} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failed) throw new Error(parts.join("; "));
  return parts.join("; ");
}

export function buildJobs(
  config: Pick<
    AppConfig,
    "syncProjects" | "sweepDays" | "personChangesPath" | "sampleChangesPath" | "sampleStatePath"
  > &
    Partial<
      Pick<
        AppConfig,
        | "sampleJournalPath"
        | "sampleOverlayPath"
        | "exportsDir"
        | "flyMetrics"
        | "ecdysis"
        | "ecdysisDir"
        | "idealLogic"
        | "registrationEmailKey"
        | "announcements"
        | "membershipFromRegistration"
        | "personOverlayPath"
        | "driveBackup"
        | "oldBeeline"
        | "backupsDir"
        | "queryCopyPath"
        | "environment"
        | "release"
        | "correctionsPath"
        | "personOverlayPath"
        | "programContactsPath"
      >
    >,
  /** What a job needs that is not configuration: the print runs' connection, which the app opens (src/app/main.ts). */
  extras: { printConn?: DuckDBConnection; decisionQueue?: DecisionQueue; curatedOverlayPath?: string } = {},
): Job[] {
  const samplePaths: SampleLogPaths = { log: config.sampleChangesPath, journal: config.sampleJournalPath, state: config.sampleStatePath };
  return [
    {
      // Once a night, at midnight, ahead of the other night jobs (Peter,
      // 2026-10-27): an idle session already stops resolving at the cutoff
      // (src/app/session.ts), so the purge only tidies rows nothing can use,
      // and hourly runs bought nothing.
      name: "session-purge",
      schedule: { kind: "dailyLA", hour: 0 },
      window: "night",
      async run(ctx) {
        await ctx.step("purge idle sessions", () => purgeIdleSessions(ctx.db));
        // Keys of accounts no longer linked to anyone (src/app/api-keys.ts).
        await ctx.step("revoke orphaned API keys", () => revokeOrphanedKeys(ctx.db));
      },
    },
    {
      // Ecdysis's insect taxonomy, fetched afresh once a week (beeline-xni1),
      // so a name added to Ecdysis reaches the determination picker and the
      // Ecdysis importer without anyone running pnpm ecdysis:taxonomy. On
      // Saturday just after midnight, behind the session purge and well
      // before the 1am jobs: the fetch took five minutes of exports from
      // ecdysis.org on 2026-11-16 and the load three seconds. Into a folder inside the
      // Ecdysis archive's, which the store is allowed to read (storeFiles).
      // A fetch that shrank by more than a twentieth fails the run rather
      // than load (src/load-ecdysis-taxonomy.ts).
      name: "ecdysis-taxonomy",
      schedule: { kind: "weeklyLA", weekday: 6, hour: 0 },
      window: "night",
      async run(ctx) {
        const result = await refreshEcdysisTaxonomy(ctx.conn, {
          dir: join(config.ecdysisDir ?? deploymentPath("data/ecdysis"), "taxonomy"),
          signal: ctx.signal,
          step: ctx.step,
          // In a process of its own, so the million names it holds in memory
          // are handed back when it exits (src/fetch-ecdysis-taxonomy-child.ts).
          fetchTaxonomy: fetchEcdysisTaxonomyInChild,
        });
        return describeRefresh(result);
      },
    },
    {
      // Which specimens GBIF holds (beeline-t1ua), once a week on Wednesday after midnight. Every run reads every
      // dataset (src/load-gbif.ts). Not in the 3am slot, where the backup and the Ecdysis fetch already run, and well before the 1am jobs: a full
      // read is about 790 requests (450 Washington, 95 BC, 242 Oregon), and the job stops itself at GBIF_DEADLINE_MS.
      name: "gbif",
      schedule: { kind: "weeklyLA", weekday: 3, hour: 0 },
      window: "night",
      async run(ctx) {
        return tolerantStep(ctx, "read GBIF", (onFailure) => refreshGbif(ctx.conn, { signal: ctx.signal, onFailure }));
      },
    },
    {
      // The weekly read with the deletion guard's refusal let through (beeline-xvbs): for when GBIF really withdrew
      // records. Started by hand, POST /api/v1/jobs/gbif-accept-loss or Run now on /jobs. The race and completeness checks
      // still refuse. Same deadline and tolerant step as the weekly job. The weekly job's refusal names this job.
      name: GBIF_ACCEPT_LOSS_JOB,
      schedule: { kind: "onDemand" },
      window: "night",
      async run(ctx) {
        return tolerantStep(ctx, "read GBIF, accepting a loss", (onFailure) =>
          refreshGbif(ctx.conn, { signal: ctx.signal, onFailure, acceptLoss: true }),
        );
      },
    },
    {
      // Old Beeline's saved label sheets (beeline-pmze.3): the batches a workstation extracted
      // (`pnpm old-labels:extract`) and stored in the received-files folder as old-label-sheets-<date>.csv and
      // old-label-sheets-<date>.sheets.csv, loaded into old_label_sheet and old_printed_label. Never by the clock:
      // started by hand, POST /api/v1/jobs/old-label-sheets, after a batch is stored. A pair already loaded is skipped.
      // It does not link: old-label-links does, so that the link can also be run alone after a promotion.
      name: "old-label-sheets",
      schedule: { kind: "onDemand" },
      window: "night",
      async run(ctx) {
        const result = await loadPendingBatches(ctx.conn, {
          dir: join(config.ecdysisDir ?? deploymentPath("data/ecdysis"), "old-label-sheets"),
          step: ctx.step,
          signal: ctx.signal,
        });
        // A batch that failed does not stop the others, but the run is red
        if (result.failed.length > 0) throw new Error(describeBatches(result));
        return describeBatches(result);
      },
    },
    {
      // Which old record each loaded old label was printed for (src/link-old-labels.ts). Started by hand,
      // POST /api/v1/jobs/old-label-links, after old-label-sheets, and again after a promotion or carry-over from old
      // Beeline. Writes only what is new or changed, and never over a person's row.
      name: "old-label-links",
      schedule: { kind: "onDemand" },
      window: "night",
      async run(ctx) {
        return describeLink(await ctx.step("link the labels", () => linkOldLabels(ctx.conn)));
      },
    },
    {
      // Discover Life's checklist of bees (beeline-pcno): fetched from Zenodo
      // and loaded into discoverlife_name, then a report of what filing the
      // tree's species under its subgenera did: the load files the bee species
      // among the subgenera of their genus (beeline-2zst, ADR 0010).
      // Never by the clock: the checklist changes with a new draft, so this
      // is started by hand, POST /api/v1/jobs/discoverlife. The file goes in a
      // folder inside the Ecdysis archive's, which the store is allowed to
      // read (storeFiles), as the ecdysis-taxonomy job's does.
      name: "discoverlife",
      schedule: { kind: "onDemand" },
      window: "night",
      async run(ctx) {
        const result = await refreshDiscoverLife(ctx.conn, {
          dir: join(config.ecdysisDir ?? deploymentPath("data/ecdysis"), "discoverlife"),
          signal: ctx.signal,
          step: ctx.step,
        });
        return describeDiscoverLife(result);
      },
    },
    {
      // Incremental ingestion (beeline-3hj): updated_since catches edits and
      // creations of any-aged observation since the last run. First run ever
      // for a source falls back to a full sweep of the presence window.
      name: "nightly-pipeline",
      schedule: { kind: "dailyLA", hour: 2 },
      window: "night",
      async run(ctx) {
        if (config.syncProjects.length === 0) {
          return "no projects configured (BEELINE_SYNC_PROJECTS) — nothing to sync";
        }
        const token = await ctx.step("mint JWT", mintJwt);
        const parts: string[] = [];
        for (const projectId of config.syncProjects) {
          const last = await lastSyncStart(ctx.db, String(projectId));
          if (last === null) {
            const d1 = sweepStart(config.sweepDays);
            const r = await ctx.step(`first full sweep ${projectId}`, () => syncINat(ctx.conn, { projectId, d1, token, signal: ctx.signal }));
            parts.push(`project ${projectId} (first sweep since ${d1}): ${r.fetched} fetched, ${r.newLoads} new`);
          } else {
            const updatedSince = new Date(last.getTime() - UPDATED_SINCE_MARGIN_MS).toISOString();
            const r = await ctx.step(`incremental ${projectId}`, () => syncINat(ctx.conn, { projectId, updatedSince, token, signal: ctx.signal }));
            parts.push(`project ${projectId} (updated since ${updatedSince.slice(0, 16)}Z): ${r.fetched} fetched, ${r.newLoads} new`);
          }
        }
        // Before promotion, which writes what they say onto their samples.
        parts.push(
          await tolerantStep(ctx, "read cited observations", (onFailure) =>
            refreshCitedObservations(ctx.conn, { token, signal: ctx.signal, onFailure }),
          ),
        );
        return pipelineTail(ctx, parts, config.personChangesPath, samplePaths, config.sampleOverlayPath, undefined, token);
      },
    },
    {
      // The nightly backup (beeline-elf, GitHub #126). At 3am, after the 1am
      // determinations and the 2am promotion. Ahead of the Sunday sweep and
      // the Ecdysis fetch in this list, because due jobs run in list order
      // and a night job may not start at 5am or later: behind a long sweep it
      // would miss the night, and a single missed night shows nowhere (a
      // daily job is overdue after two). What Ecdysis sends back is in the
      // next night's copy. The 4am jobs write exports, which are regenerated
      // from the store.
      name: "store-backup",
      schedule: { kind: "dailyLA", hour: 3 },
      window: "night",
      async run(ctx) {
        if (!config.driveBackup) {
          const unset = "BEELINE_DRIVE_KEY and BEELINE_BACKUP_FOLDER are not set";
          // A backup job that succeeds at doing nothing reads, on /jobs and
          // in Sentry, like a backup — so production fails. The sandbox may
          // stand down: from cutover production's store is the record, and
          // the two cannot share the backup folder, since each one's
          // retention would bin the other's copies (beeline-83b8.8).
          if (config.environment === "development" || config.environment === "sandbox") {
            return `${unset} — nothing backed up`;
          }
          throw new Error(`${unset}: nothing was backed up`);
        }
        const [[main]] = (await (await ctx.conn.run("SELECT current_database()")).getRows()) as [[string]];
        const result = await backUp(ctx.conn, {
          workDir: config.backupsDir ?? deploymentPath("data/backups"),
          catalog: main,
          authored: authoredFiles(config),
          release: config.release ?? null,
          queryCopy: config.queryCopyPath ?? deploymentPath(DEFAULT_QUERY_COPY_PATH),
          drive: config.driveBackup,
          step: ctx.step,
          signal: ctx.signal,
        });
        return describeBackup(result);
      },
    },
    {
      // Anti-entropy (beeline-3hj): a full presence sweep of the trailing
      // window — the only kind of run that can prove an observation gone
      // (deletion detection reads covering runs; incremental runs are not).
      name: "weekly-sweep",
      schedule: { kind: "weeklyLA", weekday: 0, hour: 3 },
      window: "night",
      async run(ctx) {
        if (config.syncProjects.length === 0) {
          return "no projects configured (BEELINE_SYNC_PROJECTS) — nothing to sweep";
        }
        const token = await ctx.step("mint JWT", mintJwt);
        const d1 = sweepStart(config.sweepDays);
        const parts: string[] = [];
        for (const projectId of config.syncProjects) {
          const r = await ctx.step(`sweep ${projectId}`, () => syncINat(ctx.conn, { projectId, d1, token, signal: ctx.signal }));
          parts.push(`project ${projectId} (full sweep since ${d1}): ${r.fetched} fetched, ${r.newLoads} new`);
        }
        return pipelineTail(ctx, parts, config.personChangesPath, samplePaths, config.sampleOverlayPath, undefined, token);
      },
    },
    {
      // The determinations volunteers enter in the old Beeline, which stays
      // open for them through December 2026 (beeline-c43w). At 1am, ahead of
      // the commit of this Beeline's drafts in this list, and before the 4am
      // copy and export, which then carry them. Without a login it fails in
      // production, as the copy does.
      name: "legacy-volunteer-import",
      schedule: { kind: "dailyLA", hour: 1 },
      window: "night",
      async run(ctx) {
        if (!config.oldBeeline) {
          const unset = "OLD_BEELINE_USERNAME and OLD_BEELINE_PASSWORD are not set";
          if (config.environment !== "production") return `${unset} — nothing read`;
          throw new Error(`${unset}: nothing was read from the old Beeline`);
        }
        const credentials = config.oldBeeline;
        const records = await ctx.step("read the old Beeline", () =>
          readOldVolunteerRecords(credentials, { signal: ctx.signal, log: ctx.log }),
        );
        const result = await ctx.step("record what changed", () => recordOldVolunteerDeterminations(ctx.conn, records));
        return describeVolunteerImport(result);
      },
    },
    {
      // Volunteers' entries become determinations (beeline-bcq): a draft is
      // theirs to change all day, and from tonight it is history. At 1am, so
      // the 4am legacy export carries the day's work.
      name: "commit-determinations",
      schedule: { kind: "dailyLA", hour: 1 },
      window: "night",
      async run(ctx) {
        const { committed, unchanged, waiting, adopted, unadoptable } = await ctx.step("commit drafts", () =>
          commitDeterminationDrafts(ctx.conn),
        );
        const parts = [`${committed} determination(s) recorded, ${unchanged} draft(s) unchanged and dropped, ${waiting} waiting`];
        if (adopted.length > 0) {
          // The picker's list of the tree's names is remembered for ten
          // minutes; without this a name just adopted would be in neither
          // that list nor Ecdysis's search, which leaves out what the tree holds.
          forgetEntryTaxa();
          parts.push(`added to the tree from Ecdysis: ${adopted.join(", ")}`);
        }
        if (unadoptable > 0) parts.push(`${unadoptable} draft(s) name an Ecdysis taxon that can no longer be added to the tree`);
        return parts.join("; ");
      },
    },
    {
      // Which iNaturalist taxon each name of the old plant list is
      // (beeline-rfkj.2): 300 names a night, so the list's 1,400 are answered
      // in five nights, or at once by starting this from /jobs as often as it
      // takes. At 1am, ahead of the 2am pipeline, so the taxa the names lead
      // to are read here and not left for that night's cap. It runs after the
      // two jobs above it in this list: over the 30 days to 2026-11-14 the
      // volunteer import took 1 minute (at most 1:03) and the commit under a
      // second, so this starts about 1:02. Its own deadline (15 minutes) plus
      // the taxa step's (8) ends it by about 1:25 at the latest, 35 minutes
      // before the pipeline; a slow import eats into that margin one for one.
      // Never fails the run: names that stay unasked cost a host its list
      // name for another night, nothing more.
      name: "plant-names",
      schedule: { kind: "dailyLA", hour: 1 },
      window: "night",
      async run(ctx) {
        return refreshPlantNames(ctx.conn, { signal: ctx.signal, log: ctx.log, step: ctx.step });
      },
    },
    {
      // Determinations made in Ecdysis come back nightly (beeline-9ut.1). At
      // 3am: after the 2am sync's promotion has made tonight's specimens, and
      // before the 4am legacy export, which then carries what the museum
      // changed today. A download only when Ecdysis says something moved; the
      // cached archive reloaded otherwise, so a reseeded store recovers.
      name: "ecdysis-fetch",
      schedule: { kind: "dailyLA", hour: 3 },
      window: "night",
      run: (ctx) => readEcdysis(config, ctx, false),
    },
    {
      // The button on a program's Data tab (Check Ecdysis now), which the files for Ecdysis wait on: the same read as the nightly one,
      // except that a collection read whole is downloaded even when the probe says nothing moved, because the upload
      // must rest on an archive actually downloaded (the probe counts records and records modified since the last
      // download, so a second change to a modified record leaves both numbers as they were). Never by the clock, and
      // the nightly run is unchanged.
      name: "ecdysis-read-now",
      schedule: { kind: "onDemand" },
      window: "night",
      run: (ctx) => readEcdysis(config, ctx, true),
    },
    {
      // Who has registered for Master Melittology, from Ideal Logic
      // (beeline-w8ab.2). One request a night for the whole list. It keeps
      // the registrations Beeline has a use for, without their email and
      // home addresses, and links a person to theirs where the handle they
      // typed and their name both agree (src/registrations.ts). At 1am,
      // ahead of the 2am sync, since it reads people and writes nothing the
      // sync reads. Its errors carry counts and a status only: this
      // framework stores an error's message, and the response is addresses.
      name: "ideal-logic-registrants",
      schedule: { kind: "dailyLA", hour: 1 },
      window: "night",
      async run(ctx) {
        // Without the fingerprint key the table is emptied first, before
        // anything can return early or fail: a fingerprint made under a key
        // that is gone cannot be matched, and nothing should keep it.
        const key = config.registrationEmailKey ?? null;
        let cleared: string | null = null;
        if (key === null) {
          cleared = await ctx.step("clear email fingerprints", async () => {
            const removed = await clearEmailFingerprints(ctx.db);
            return removed === 0
              ? "email fingerprints off"
              : `email fingerprints off (no REGISTRATION_EMAIL_KEY); ${removed} removed`;
          });
        }
        if (!config.idealLogic) {
          const nothing = "no Ideal Logic key (IDEAL_LOGIC_KEY) — nothing to fetch";
          return cleared === null ? nothing : `${nothing}; ${cleared}`;
        }
        const client = config.idealLogic;
        const registrants = await ctx.step("fetch registrations", () => client.fetchRegistrants({ signal: ctx.signal }));
        const recorded = await ctx.step("record and link", () =>
          recordRegistrants(ctx.db, registrants, { decidedBy: "ideal-logic-registrants" }),
        );
        // With the key, the whole table is replaced from this fetch, so a
        // registration that left Ideal Logic loses its fingerprint and a
        // changed key takes effect tonight.
        const fingerprints =
          key === null
            ? cleared
            : `${await ctx.step("fingerprint emails", () => recordEmailFingerprints(ctx.db, registrants, key))} email fingerprints`;
        // Memberships from the registrations (beeline-w8ab.11), before the
        // announcements group, which a person with a new membership now
        // qualifies for. Tolerant for the same reason, and its detail is
        // counts and program codes only.
        const memberships = await tolerantStep(ctx, "memberships from registrations", async (onFailure) => {
          try {
            const result = await runMembershipFromRegistration(
              ctx.db,
              ctx.conn,
              registrants,
              config.membershipFromRegistration ?? "off",
              {
                overlay: config.personOverlayPath ?? deploymentPath("data/person-overlay.csv"),
                curatedOverlay: extras.curatedOverlayPath,
                changeLog: config.personChangesPath,
              },
              extras.decisionQueue,
            );
            if (result.failed) onFailure();
            return result.detail;
          } catch (err) {
            // Only the kind of error is kept, never its message, which could
            // carry an address.
            console.error(`[ideal-logic-registrants] memberships step failed: ${err instanceof Error ? err.name : "not an Error"}`);
            onFailure();
            return "memberships: failed for a reason Beeline did not expect";
          }
        });
        if (ctx.signal.aborted) throw new JobInterrupted("memberships from registrations (finished)");
        // The announcements group (beeline-w8ab.9). Tolerant: trouble with
        // Google is recorded and shown but does not fail the run, since a
        // failed run is retried every 15 minutes and each retry spends a
        // request of Ideal Logic's day. Everything it returns is fixed text.
        const announcements = config.announcements ?? null;
        const group =
          announcements === null
            ? "announcements: not set up"
            : await tolerantStep(ctx, "announcements group", async (onFailure) => {
                try {
                  const result = await runAnnouncements(ctx.db, registrants, key, announcements, ctx.signal);
                  if (result.failed) onFailure();
                  return result.detail;
                } catch {
                  // Nothing from the error is kept: it could carry an address.
                  onFailure();
                  return "announcements: failed for a reason Beeline did not expect";
                }
              });
        // A shutdown during the step ends the run as interrupted, not as a success.
        if (ctx.signal.aborted) throw new JobInterrupted("announcements group (finished)");
        return `${describeRegistrants(recorded)}; ${fingerprints}; ${memberships}; ${group}`;
      },
    },
    {
      // What the machine used in the last day against what it has (Peter,
      // 2026-10-01): it fails when a limit in BUDGET was crossed, which is
      // what puts it on /healthz/jobs and fails its Sentry check-in. Ahead of
      // the export in this list, so it starts first at 4am — due jobs run in
      // list order, and an export running past 5 would otherwise leave the
      // day unchecked (CodeRabbit on #120). It takes seconds, and the 25
      // hours it reads hold yesterday's export (BUDGET_WINDOW_HOURS).
      name: "resource-budget",
      schedule: { kind: "dailyLA", hour: 4 },
      window: "night",
      async run(ctx) {
        if (!config.flyMetrics) return "not on Fly (no FLY_METRICS_TOKEN / FLY_APP_NAME) — nothing to measure";
        const usage = await measureFlyUsage(config.flyMetrics, { hours: BUDGET_WINDOW_HOURS, step: ctx.step, signal: ctx.signal });
        const problems = budgetProblems(usage);
        if (problems.length > 0) throw new Error(`${problems.join("; ")} — ${describeUsage(usage)}`);
        return describeUsage(usage);
      },
    },
    {
      // Every specimen printed here, copied into the old Beeline's master
      // list so volunteers can enter determinations for it there through
      // December 2026 (beeline-83b8.18). After the 1am commit of volunteers'
      // drafts, the 2am promotion and the 3am Ecdysis fetch, so the copy
      // carries the day's work; ahead of the export in this list, because it
      // takes seconds where the export takes many minutes and a night job may
      // not start at 5am. Without a login it fails in production, as the
      // backup does: a copy that succeeds at nothing reads like a copy.
      name: "legacy-copy",
      schedule: { kind: "dailyLA", hour: 4 },
      window: "night",
      async run(ctx) {
        if (!config.oldBeeline) {
          const unset = "OLD_BEELINE_USERNAME and OLD_BEELINE_PASSWORD are not set";
          if (config.environment !== "production") return `${unset} — nothing copied`;
          throw new Error(`${unset}: nothing was copied into the old Beeline`);
        }
        const credentials = config.oldBeeline;
        const result = await ctx.step("copy printed specimens", () =>
          copyToOldBeeline(ctx.conn, credentials, { signal: ctx.signal, log: ctx.log }),
        );
        assertCopied(result);
        return describeCopy(result);
      },
    },
    {
      // The legacy system's occurrences file, kept current (beeline-6q8):
      // reporting built on that dump — Andony's comparison, the taxonomists'
      // Ecdysis uploads — reads this instead once the legacy system freezes.
      // After the nightly and clear of Sunday's sweep, so it describes the
      // store the night's promotion left behind.
      name: "legacy-export",
      schedule: { kind: "dailyLA", hour: 4 },
      window: "night",
      async run(ctx) {
        const path = legacyExportPath(config.exportsDir ?? deploymentPath("data/exports"));
        // On one thread, as writeLegacyExport always runs, for its memory.
        const { rows, staged, programs, files, unreadable, failure } = await ctx.step("write the export", () => writeLegacyExport(ctx.conn, path, { byProgramYear: true, sampleChangesPath: config.sampleChangesPath }));
        const said = `${rows} rows written to ${path}, and ${files} files of one program's rows for one year (${Object.keys(programs).join(", ")}) beside it${staged ? "" : " (no legacy staging: legacy-only columns blank)"}${unreadable > 0 ? `; ${unreadable} sample history entries had a time that could not be read and were left out` : ""}`;
        // The files other people load are written; a failure of the sample history is reported now, with the cause, and
        // the previous night's files of changed rows stand.
        if (failure !== null) throw new Error(`${said}; but ${failure}, so no files of changed rows were written and the times in the file come from the store alone`);
        return said;
      },
    },
    {
      // One Darwin Core archive per calendar year for each atlas and for
      // Master Melittology, for staff to review; none for the BLM surveys,
      // whose samples are not theirs by geography (beeline-rvun). After the
      // legacy export, so it reads the same store; on each program's Data tab.
      name: "dwc-archives",
      schedule: { kind: "dailyLA", hour: 4 },
      window: "night",
      async run(ctx) {
        const manifest = await writeProgramArchives(ctx.db, config.exportsDir ?? deploymentPath("data/exports"), { step: ctx.step });
        return describeManifest(manifest);
      },
    },
    {
      // What new Beeline did to the old Beeline's records, sorted into lines a
      // taxonomist can read, for /exports/changes (beeline-eznn). After the
      // export, whose file it compares with the staged old records, and last,
      // so a slow night pushes nothing else out of the night window; on one
      // thread, as the export is, for the memory of the comparison. The page
      // says when the file it compared was written, so a night whose export
      // failed shows that it read the night before's.
      name: "legacy-changes",
      schedule: { kind: "dailyLA", hour: 4 },
      window: "night",
      async run(ctx) {
        const dir = config.exportsDir ?? deploymentPath("data/exports");
        const path = legacyExportPath(dir);
        try {
          await stat(path);
        } catch {
          throw new Error(`no export at ${path} to compare: run legacy-export first`);
        }
        const rulings = await readRulings(DEFAULT_RULINGS);
        const summary = await ctx.step("compare and sort the differences", () =>
          writeChanges(ctx.conn, path, rulings, changesDir(dir), config.sampleChangesPath),
        );
        return describeChanges(summary);
      },
    },
    {
      // The rows of a samples file that staff applied (beeline-kgyd.4.10), one
      // trap sample at a time in file order, each outcome recorded as it is
      // done. Started by the apply button and by the scheduler's tick whenever
      // a row is pending, which is also how a deploy that interrupted it
      // resumes it. One job at a time, so it waits for the nightly and the
      // nightly waits for it. Needs the print runs' connection, which a
      // creation is written on; without one (a test of something else) nothing
      // is waiting for it.
      name: APPLY_JOB,
      schedule: { kind: "onDemand" },
      window: "interactive",
      waiting: async (db) => extras.printConn !== undefined && (await applyWaiting(db)),
      async run(ctx) {
        if (extras.printConn === undefined) return "this process has no print connection, so nothing was applied";
        const result = await applyPending({
          db: ctx.db,
          conn: ctx.conn,
          printWriter: extras.printConn,
          samplePaths,
          correctionsPath: config.correctionsPath ?? deploymentPath("data/corrections.csv"),
          sampleOverlayPath: config.sampleOverlayPath ?? deploymentPath("data/sample-overlay.csv"),
          derivePaths: { demDir: DEM_DIR, gazetteerPath: GAZETTEER_PATH },
          // Only one job runs at a time, so the nightly and the weekly sweep are not running now.
          isStaff: config.environment === "development" ? async () => true : undefined,
          signal: ctx.signal,
          step: ctx.step,
        });
        return describeApply(result);
      },
    },
  ];
}
