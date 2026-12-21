import { serve } from "@hono/node-server";
import { inatClient, loadInatCredentials } from "./auth.js";
import { configFromEnv } from "./config.js";
import { openAppDb, seedAdmins } from "./db.js";
import { CURATED_OVERLAY, mergeOverlays, readOverlay } from "../person-overlay.js";
import { cachedPipelineJwt } from "../inat-jwt.js";
import { kyselyReader, recordPersonChanges } from "../person-change.js";
import { reportChangeFaults } from "../change.js";
import { bootSampleHistory, bootStopReason, readSampleChanges } from "../sample-change.js";
import { loadDeterminerAliasesAtBoot } from "../determiner-aliases.js";
import { loadPlantListAtBoot } from "../load-plant-list.js";
import { ensureSampleOverlayFile } from "../sample-overlay.js";
import { ensureProgramContactsFile } from "../program-contacts.js";
import { startScheduler } from "./jobs/framework.js";
import { buildJobs, DEM_DIR, GAZETTEER_PATH, storeFiles } from "./jobs/registry.js";
import { serverUploadArchive } from "./upload-archive.js";
import { createDecisionQueue } from "./decision-queue.js";
import { createApp } from "./server.js";
import { flushErrorReporting, initErrorReporting, jobCheckIns, reportError } from "./error-reporting.js";
import { checkRegistryMark, currentCatalog } from "../registry-mark.js";
import { StoreRefused } from "../registry-guard.js";
import { rm } from "node:fs/promises";
import { cookieSessionResolver, type SessionResolver } from "./session.js";

const config = configFromEnv();
// First, so that whatever goes wrong from here on — the store failing to
// open, the boot-time reconciliation — is reported (beeline-8w6.1).
const reporting = initErrorReporting(config);
if (reporting) console.log(`reporting errors to Sentry as ${config.environment}${config.release ? ` (${config.release})` : ""}`);
const { db, instance, close } = await openAppDb(config, storeFiles(config));

// Before anything reads or writes the store: refuse one that holds fewer
// print runs or minted field numbers than this deployment has seen
// (beeline-l3w7, src/registry-mark.ts). A refusal exits, so the machine
// fails its health check rather than serving a store whose next print run
// would issue numbers already on pins. Development, where stores are built
// and thrown away, says so and starts the mark again.
{
  const markConn = await instance.connect();
  try {
    const { store, before } = await checkRegistryMark(markConn, await currentCatalog(markConn), config.registryMarkPath);
    if (before === null) {
      console.log(
        `registry mark started at ${config.registryMarkPath}: ${store.print_run} print run(s), ` +
          `${store.minted_field_number} minted field number(s)`,
      );
    }
  } catch (err) {
    if (config.environment === "development" && err instanceof StoreRefused) {
      console.warn(`${err.message}\n(development: starting the mark again from this store)`);
      await rm(config.registryMarkPath, { force: true });
      await checkRegistryMark(markConn, await currentCatalog(markConn), config.registryMarkPath);
    } else {
      // Every failure here, not only a refusal, closes the store before
      // exiting, so whatever it holds is checkpointed.
      console.error(err instanceof StoreRefused ? err.message : `could not check the registry mark: ${String(err)}`);
      reportError(err, { step: "boot" });
      markConn.closeSync();
      await close().catch(() => undefined);
      await flushErrorReporting().catch(() => undefined);
      process.exit(1);
    }
  }
  markConn.closeSync();
}

// The sample overlay exists from the first boot, header only, rather than
// from the first staff save: the nightly backup carries it as one of the
// authored files a rebuild cannot reconstruct, and a file that is simply not
// there yet would read to it as a file that failed to transfer (beeline-649).
await ensureSampleOverlayFile(config.sampleOverlayPath);
await ensureProgramContactsFile(config.programContactsPath);

// Both overlays, merged as promotion merges them: the guard's job is to spot
// a decision a person made, and half the decisions are curated in git.
const decisions = mergeOverlays(
  await readOverlay(CURATED_OVERLAY),
  await readOverlay(config.personOverlayPath),
);
const seeded = await seedAdmins(db, config.adminLogins, decisions);
if (seeded > 0) console.log(`seeded ${seeded} admin(s) from the checked-in list`);

// Old Beeline's plant list (ingest/old-beeline-plant-list.csv, beeline-rfkj.2):
// a deploy is the only thing that changes the file, and boot is the first
// moment the store can read the new one, since the app holds it alone
// (ADR 0005). A load that finds the file unchanged still refreshes the common-name copy, so a refresh that failed last time is made good. A list that
// cannot be read costs common names, not the service, so it is reported and
// the boot goes on.
await loadPlantListAtBoot(() => instance.connect(), { report: (err) => reportError(err, { step: "boot" }) });
// The determiner aliases (ingest/determiner-aliases.csv), which determination_judged reads: a deploy is what changes the file.
await loadDeterminerAliasesAtBoot(() => instance.connect(), (err) => reportError(err, { step: "boot" }));

// Reconcile the change log with the store before serving anything
// (beeline-o22). Coverage is the point: a rebuild promoted while the app was
// down, a hand-run `pnpm person:apply`, the admin seed just above — none of
// them is the roster screen, and all of them change people. Whatever this
// finds is attributed to the pass rather than to a person, because by now
// there is nobody left to name. Idempotent, so a boot that follows a
// promotion writes nothing.
// Failing to write history is not a reason to refuse to serve: the log is a
// record of what happened, and a store this cannot read is one the roster
// screen will report on its own. Said out loud, and picked up by the next
// pass.
try {
  const reconciled = await recordPersonChanges(kyselyReader(db), config.personChangesPath, {
    source: "reconcile",
  });
  if (reconciled.appended > 0) {
    console.log(`recorded ${reconciled.appended} person change(s) made while the app was down`);
  }
  if (reconciled.contested > 0) {
    console.warn(
      `${reconciled.contested} people could not be told apart from a history the log already holds — ` +
        `nothing was recorded for them (see matchKnown in src/person-change.ts)`,
    );
  }
  if (reconciled.unreferenceable > 0) {
    console.warn(
      `${reconciled.unreferenceable} people share a display name and hold no account — ` +
        `their changes cannot be recorded until one of the two is fixed`,
    );
  }
} catch (err) {
  console.warn(`could not reconcile the person change log: ${(err as Error).message}`);
}

async function stopSampleHistory(err: unknown): Promise<never> {
  console.error(`sample history cannot start: ${(err as Error).message}`);
  reportError(err, { step: "boot" });
  await flushErrorReporting().catch(() => undefined);
  await close().catch(() => undefined);
  process.exit(1);
}

// And the samples (beeline-ewl): the same coverage argument, over the log's
// second instance. The first boot against a store writes the snapshot — the
// whole corpus as it stands, recorded as zero events — and every later one
// records only what changed while nothing else was recording.
try {
  const boot = await bootSampleHistory(
    kyselyReader(db),
    { log: config.sampleChangesPath, journal: config.sampleJournalPath, state: config.sampleStatePath },
    { source: "reconcile" },
  );
  const samples = boot.pass;
  const stop = bootStopReason(boot);
  if (stop !== null) {
    // Going on would leave the store with no history behind it and record the next edits against nothing. Exit with
    // the reason, without listening, so the deploy fails its health check. Fly does not roll back by itself (one machine,
    // already replaced, restarting the app): the runbook has the manual rollback.
    await stopSampleHistory(new Error(stop));
  }
  if (boot.imported.imported) {
    console.log(
      `sample snapshot imported from ${config.sampleStatePath} into the store: ${boot.imported.rows} row(s), ` +
        `${boot.imported.appended} entr${boot.imported.appended === 1 ? "y" : "ies"} written to sample_change with them; the file is now ${config.sampleStatePath}.imported`,
    );
  }
  // The imported file's own pass seeds too, and is counted apart from the table pass below.
  if (boot.imported.seeded > 0) {
    console.log(
      `${boot.imported.seeded} samples that share a collector, number and date with another were given a row by the import ` +
        `from the snapshot file, from their state as it stands; nothing was recorded for them`,
    );
  }
  if (samples.baselined) {
    console.log("sample change log baselined: the snapshot was written to the store");
  } else if (samples.refused !== null) {
    console.warn(`sample history not recorded: ${samples.refused}`);
  } else if (samples.appended > 0) {
    console.log(`recorded ${samples.appended} sample change(s) made while the app was down`);
  }
  // The number that shows the release that records colliding samples did its
  // work: each took its current state as its starting point, and nothing was
  // logged for it. A log that grew by thousands in its place means it failed.
  if (samples.seeded > 0) {
    console.log(
      `${samples.seeded} samples that share a collector, number and date with another were given a row in ` +
        `the sample snapshot from their state as it stands; nothing was recorded for them`,
    );
  }
  if (samples.contested > 0) {
    console.warn(
      `${samples.contested} samples could not be told apart from a history the log already holds — ` +
        `nothing was recorded for them (see matchSamples in src/sample-change.ts)`,
    );
  }
  if (samples.unreferenceable > 0) {
    console.warn(
      `${samples.unreferenceable} samples have a collector no reference names — ` +
        `their changes cannot be recorded until the person is fixed`,
    );
  }
} catch (err) {
  // An exception from the boot of the sample history stops the app the same way as a refusal: the history is not
  // being kept, and going on would record the next edits against nothing.
  await stopSampleHistory(err);
}
// Every entry the sample history just recorded or found should agree with its act in `change` (ADR 0009, step 3).
// A fault is reported and does not stop the boot: nothing reads `change` yet, and the job record-missing-changes
// writes the rows that are missing.
await reportChangeFaults(kyselyReader(db), (err) => reportError(err, { step: "boot", check: "change_fault" }));
// Parse the old, frozen file now rather than on the first sample page after a deploy, which paid for it (~1.5 s on
// the sandbox). It never changes, so the parse and its index are kept for good (readSampleLog).
await readSampleChanges(config.sampleChangesPath).catch((err: Error) =>
  console.warn(`could not read the sample change log: ${err.message}`),
);

// Real cookie sessions; a development instance may bypass them wholesale via
// BEELINE_DEV_LOGIN (no OAuth round-trip). The stub resolves the login
// against inat_account so dev sessions see that person's real data.
let resolveSession: SessionResolver = cookieSessionResolver(db, config.origin);
if (config.devLogin) {
  const account = await db
    .selectFrom("inat_account")
    .where("login", "=", config.devLogin)
    .select("person_id")
    .executeTakeFirst();
  const personId = account?.person_id ?? 0;
  if (account === undefined) console.warn(`BEELINE_DEV_LOGIN '${config.devLogin}' has no inat_account; using person 0`);
  resolveSession = async () => ({ personId, login: config.devLogin!, iconUrl: null, stub: true });
}

// The print runs' own connection: a freeze is one transaction and cannot
// share a connection with the nightly's (src/print-run.ts). Opened before the
// jobs, since the job that applies an uploaded samples file writes trap
// samples on it (beeline-kgyd.4.10).
const printConn = await instance.connect();
const decisionQueue = createDecisionQueue();
const jobs = buildJobs(config, { printConn, decisionQueue });
const jobConn = await instance.connect();
const scheduler = startScheduler({ db, conn: jobConn, jobs, observe: reporting ? jobCheckIns : undefined });
// The unclaimed screen's, for the same reason: connecting a collector runs a
// promotion, which is one transaction (src/app/unclaimed.ts, beeline-e85).
const mintConn = await instance.connect();
// An upload in old Beeline's format is looked up in one read transaction, which the shared connection cannot take (src/app/legacy-upload.ts).
const legacyConn = await instance.connect();
// The app's own writes — the overlay appliers behind /people, /unclaimed and
// a sample's locality — on a connection of their own, not the scheduler's.
// They are single statements, but on the scheduler's connection a write made
// while the 2am promotion held its transaction landed INSIDE that
// transaction: invisible to anything else until it committed, and rolled
// back with it if it lost a conflict and retried, leaving only the overlay
// file to remember the decision. The unclaimed screen is the first writer
// whose next step (minting, on mintConn) needs the write already committed.
const appConn = await instance.connect();

const inat = inatClient(await loadInatCredentials());
const app = createApp({
  decisionQueue,
  db,
  config,
  inat,
  resolveSession,
  jobs: {
    list: jobs,
    start: (name) => scheduler.start(name),
    startRun: (name) => scheduler.startRun(name),
    running: () => scheduler.running(),
    runningRun: () => scheduler.runningRun(),
  },
  correctionsPath: config.correctionsPath,
  personOverlayPath: config.personOverlayPath,
  sampleOverlayPath: config.sampleOverlayPath,
  programContactsPath: config.programContactsPath,
  personChangesPath: config.personChangesPath,
  sampleChangesPath: config.sampleChangesPath,
  sampleStatePath: config.sampleStatePath,
  sampleJournalPath: config.sampleJournalPath,
  conn: appConn,
  printConn,
  mintConn,
  legacyConn,
  // The dashboard's "Check iNaturalist now" reads the projects the nightly
  // reads, with the nightly's token (beeline-yso), and derives elevations and
  // localities from the files the nightly reads (beeline-7i6).
  inatCheck:
    config.syncProjects.length > 0
      ? {
          projects: config.syncProjects,
          token: () => cachedPipelineJwt(),
          demDir: DEM_DIR,
          gazetteerPath: GAZETTEER_PATH,
        }
      : undefined,
  derivePaths: { demDir: DEM_DIR, gazetteerPath: GAZETTEER_PATH },
  printRunsDir: config.printRunsDir,
  uploadsDir: config.uploadsDir,
  newsletterFilesDir: config.newsletterFilesDir,
  // Each upload is also kept in the Drive folder of received files, with the
  // key the nightly backup uses (beeline-kgyd.1), in production only; on disk
  // only anywhere else.
  uploadArchive: serverUploadArchive(config.driveBackup?.key ?? null, config.environment),
  registryMarkPath: config.registryMarkPath,
});
const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`beeline app (${config.environment}) listening on http://localhost:${info.port}`);
});

// The process owns the database (ADR 0005): close it before exiting so the
// WAL flushes; the supervisor restarting us is the normal deploy.
//
// The budget is Fly's `kill_timeout` (fly.production.toml: 120s, and the nightly runs
// inside the window host maintenance can land in). It is spent in this order,
// and the order is the point (beeline-fth): stop taking requests, settle the
// running job, then checkpoint and close. The job comes before the close
// because a connection closed under a transaction is what this used to do —
// and the close is reached whatever happens before it, because the version
// that put it in an async callback lost the checkpoint to an unhandled
// rejection, leaving an uncheckpointed WAL: on DuckDB <= 1.5.5 that could
// make the file unopenable, and 2.0 replays it (beeline-c1b).
//
// The job gets a minute to finish on its own before it is interrupted, which
// leaves the other minute for its rollback, the drain and the checkpoint. The
// drain has its own, shorter budget: `server.close()` waits for every request
// still open, and one that outlives the job's whole minute would otherwise
// carry the shutdown past the hard limit — and the limit exits without the
// checkpoint, which is the one thing this sequence exists to reach. A
// second signal is not handled at all: `once` restores Node's default, which
// is to die on the spot — the escape hatch, and exactly the unclean exit the
// first signal is trying to avoid.
const SHUTDOWN_GRACE_MS = 60_000;
const SHUTDOWN_DRAIN_MS = 10_000;
const SHUTDOWN_LIMIT_MS = 110_000;
async function shutdown(signal: string): Promise<never> {
  console.log(`${signal}: shutting down`);
  setTimeout(() => {
    console.error(`shutdown exceeded ${SHUTDOWN_LIMIT_MS}ms; exiting without a clean close`);
    process.exit(1);
  }, SHUTDOWN_LIMIT_MS).unref();

  let code = 0;
  const failed = (what: string, err: unknown) => {
    console.error(`shutdown: ${what} failed:`, err);
    code = 1;
  };

  // Stop listening; requests in flight complete and idle keep-alives close.
  const drained = new Promise<void>((resolve) => server.close(() => resolve()));
  const running = scheduler.running();
  if (running !== null) console.log(`waiting for job '${running}' (up to ${SHUTDOWN_GRACE_MS}ms before interrupting it)`);
  await scheduler.stop({ graceMs: SHUTDOWN_GRACE_MS }).catch((err: unknown) => failed("stopping the scheduler", err));
  // A request that is still open past this is not worth the store.
  const drainLimit = setTimeout(() => {
    if ("closeAllConnections" in server) server.closeAllConnections();
  }, SHUTDOWN_DRAIN_MS).unref();
  await drained;
  clearTimeout(drainLimit);

  try {
    jobConn.closeSync();
  } catch (err) {
    failed("closing the job connection", err);
  }
  try {
    printConn.closeSync();
  } catch (err) {
    failed("closing the print connection", err);
  }
  try {
    legacyConn.closeSync();
  } catch (err) {
    failed("closing the old-format lookup's connection", err);
  }
  try {
    mintConn.closeSync();
  } catch (err) {
    failed("closing the unclaimed screen's connection", err);
  }
  try {
    appConn.closeSync();
  } catch (err) {
    failed("closing the app's write connection", err);
  }
  try {
    await close();
  } catch (err) {
    failed("closing the store", err);
  }
  // Last, so the shutdown's own failures are among what it sends.
  await flushErrorReporting().catch(() => undefined);
  process.exit(code);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    shutdown(signal).catch((err: unknown) => {
      console.error("shutdown failed:", err);
      process.exit(1);
    });
  });
}
