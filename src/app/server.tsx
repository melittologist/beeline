import {
  additionalProblemFor,
  additionalRefusalText,
  askForAdditionalSpecimens,
  sampleAdditional,
  withdrawAdditionalRequest,
  type AdditionalAnswer,
} from "./additional-specimens.js";
import { createHash } from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { access, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { cookieJar, SESSION_COOKIE } from "./cookies.js";
import { html } from "hono/html";
import type { Child } from "hono/jsx";
import { sql, type Kysely } from "kysely";
import { PROGRAM_MEMBERSHIP, type Database, type ReprintReason } from "../model.js";
import { islandsSrc, styleVersion } from "./assets.js";
import { registerAuthRoutes, signInHref, type AuthDeps, type InatClient } from "./auth.js";
import { OLD_BEELINE_ORIGIN, registerOldBeelineRedirects } from "./old-beeline.js";
import { parseOrcid } from "../orcid.js";
import { messagesFor, type Messages } from "./messages/index.js";
import type { AppConfig } from "./config.js";
import { deleteSession, endSessionsFor, type AppEnv, type Session, type SessionResolver } from "./session.js";
import { createApi, refuseStrayCredentials, type ApiDeps } from "./api.js";
import type { PeopleDeps } from "./api-people.js";
import { createKey, listKeys, offeredScopes, revokeKey, revokeKeysFor, type CreateKeyProblem } from "./api-keys.js";
import { describeApi } from "./api-description.js";
import { KeysPage } from "./views/keys.js";
import { resolveActing, startActing, stopActing, startImpersonating, stopImpersonating } from "./acting.js";
import { normalizeSeed, SEED_COLOR, tokensCss } from "./theme/tokens.js";
import { type Feedback, Layout, PublicPage } from "./views/layout.js";
import { jobHealth, type Job, type LastOutcome } from "./jobs/framework.js";
import { reportAppError } from "./error-reporting.js";
import { currentCatalog, raiseRegistryMark } from "../registry-mark.js";
import { ErrorPage, staticErrorPage, type ErrorKind } from "./views/error-page.js";
import { HTTPException } from "hono/http-exception";
import { csvGenerationTiming, requestTiming } from "./request-timing.js";
import { securityHeaders } from "./security-headers.js";
import { countListingView, listingAttributes, rosterAttributes, type Viewer } from "./usage.js";
import { Glossary } from "./views/glossary.js";
import { Calendar } from "./views/calendar.js";
import { HowItWorks } from "./views/how-it-works.js";
import { TaxonomyIndex, TaxonPage } from "./views/taxonomy.js";
import { PlantsIndex } from "./views/nomenclature-plants.js";
import { PLANTS_TAB, listPlants, parsePlantsQuery } from "./nomenclature-plants.js";
import { AdminPage } from "./views/admin.js";
import { ProgramIndex, ProgramPage, ProgramTabs } from "./views/programs.js";
import { ProgramData, ProgramDataRefusal, type EcdysisUploadSection } from "./views/program-data.js";
import { AreaIndex, areasHref } from "./views/areas.js";
import { AREA_TABS, isAreaTab, listAreas } from "./areas.js";
import { registerNewsletterPages } from "./newsletter-pages.js";
import { frontPageIssues, mayReadNewsletter, newslettersOf, type Newsletter } from "./newsletters.js";
import { listPrograms, loadProgram, programDataAccess, programDataHref, programHref, type ProgramDataAccess } from "./programs.js";
import { readProgramContacts, recordProgramContact, programContactProblem } from "../program-contacts.js";
import { NOMENCLATURE, browseStart, isFiltering, loadTaxon, parseTaxonomyQuery, searchTaxa, taxonomyCsv, taxonomySummary } from "./taxonomy.js";
import {
  addSpecimensToBatch,
  addToBatch,
  batchRows,
  batchSize,
  defaultSeason,
  entrySeasons,
  entryTaxa,
  searchEcdysisNames,
  locateSpecimen,
  removeFromBatch,
  rowTaxa,
  saveDrafts,
  saveDraftsInTurn,
  inDraftTurn,
  seasonOf,
  seasonRows,
  BadRequest,
  UnknownTaxon,
  UnreachableSpecimens,
  type DraftWrite,
} from "./determine.js";
import { DeterminePage } from "./views/determine.js";
import { Jobs } from "./views/jobs.js";
import { failedStepsOf, jobTroubles } from "./job-trouble.js";
import { stepTrend } from "./job-steps.js";
import { Exports } from "./views/exports.js";
import { HeldBackPage } from "./views/held-back.js";
import { LegacyChangesPage } from "./views/legacy-changes.js";
import { changesDir, GENERATION, LINES, lineFile, lineProgramFile, lineUnownedFile, readChangesSummary, summaryFor } from "../legacy-changes.js";
import { heldBackCsvRows, heldBackRecords, UNOWNED_PROGRAMS } from "./held-back.js";
import { legacyChangesPath, legacyExportPath, legacyProgramExportDir, legacyProgramAllYearsPath, legacyProgramExportName, legacyProgramExportPath } from "../legacy-export.js";
import { changedSince } from "../legacy-changed-since.js";
import { CHANGES_FROM_DAY, pacificDayStart, parseDay } from "../legacy-export-history.js";
import { PrintRun, PrintRuns } from "./views/print-runs.js";
import { ReprintDecide, ReprintDone } from "./views/reprint.js";
import { addressRows, needsLookup, runCollectors, runHasRegistration, type RunCollectors } from "./print-run-addresses.js";
import { IdealLogicError, type Registrant } from "../ideal-logic.js";
import { UploadPreview, UploadProblem, UploadUndo, Uploads, uploadHref, uploadPageHref, type CollectorFormState, type UploadDetail, type UploadKind, type UploadListRow, type UploadRefusal } from "./views/uploads.js";
import { specimenWorkbook } from "./specimen-workbook.js";
import { samplesFileRow, samplesWorkbook } from "./sample-workbook.js";
import { SAMPLES_UNITS, planSamples, type SamplesUnit } from "./samples-upload-plan.js";
import { matchName, readPeople } from "../collector-match.js";
import { changedNames, checkChoices, describePeople, displayNameOf, newPersonRows, readLinkedCollectors, readLinks, resolveOther, writeLink, type ChosenName, type CollectorChoice, type CollectorRefusal, type PersonChoice } from "./samples-upload-collectors.js";
import { APPLY_JOB, claimUpload, clearStopped, digestOf, readOutcomes, rowsToApply, settleUndone, unitsToApply } from "./samples-upload-apply.js";
import {
  MAX_FILE_BYTES,
  MAX_SAMPLES_ROWS,
  SPECIMENS_LAYOUT,
  VOLUNTEER_LAYOUT,
  comparePlan,
  parseAnyUpload,
  parseUpload,
  type Layout as UploadLayout,
  type Parsed,
  type ParsedUpload,
} from "./upload-plan.js";
import { draftPlan, draftState, fileSpecimenIds, type DraftWho } from "./upload-drafts.js";
import { determinationPlan, recordWithAdoptions, recordedRows, type RecordedRow } from "./upload-determinations.js";
import { notesFile, samplesClaimedSummary, samplesNotes, staffNotes, volunteerNotes } from "./upload-notes.js";
import { canAnnotate } from "./xlsx-annotate.js";
import { ownIdentifications, ownVersion, withOwnIdentification } from "./own-identification.js";
import { formatOf, type ReadLimits, type SpreadsheetFormat } from "./xlsx-reader.js";
import { keptName, type UploadArchive } from "./upload-archive.js";
import {
  listRuns,
  loadRun,
  reprintCandidates,
  reprintResult,
  personQueue,
  programWaitingReprints,
  queueSummaries,
  personQueueSamples,
  readPendingSamples,
  readQueuedSamples,
  sampleQueueState,
  reprintRecipientNames,
  runLabels,
  runPdf,
  readPrintableReprints,
  scopeCounts,
} from "./print-runs.js";
import {
  approveRun,
  cancelRun,
  markMailed,
  markPrinted,
  moveReprintsToQueue,
  type QueueMove,
  prepareRun,
  PrintRunRefused,
  PrintRunTransitionError,
  requestReprint,
  requestReprints,
  type ReprintSendTo,
  withdrawReprint,
  withPrintRunLock,
  type ReprintTarget,
} from "../print-run.js";
import { PersonPage, Roster } from "./views/roster.js";
import { ObserverPage, UnclaimedPage } from "./views/unclaimed.js";
import { RegistrationsPage } from "./views/registrations.js";
import { listRegistrations, parseRegistrationsQuery, registrationOf, registrationsParams, type RegistrationsQuery } from "./registrations.js";
import { AddPersonPage } from "./views/add-person.js";
import { accountStanding, inatProfiles, parseInatAccount, turnedAway, type InatProfile, type InatProfiles } from "./add-person.js";
import { bindablePeople, listUnclaimed, mintNow, observerDetail, type ObserverDetail } from "./unclaimed.js";
import {
  linkChanges,
  listRoster,
  nameIsUnique,
  parsePersonHandle,
  parseRosterQuery,
  programOptions,
  isRosterFiltered,
  rosterCsv,
  personDetail,
  personHandle,
  specimensCollected,
  personRef,
  RECENT_CHANGES,
  resolvePersonHandle,
} from "./roster.js";
import { CURATED_OVERLAY, mergeOverlays, readOverlay, removeOverlayKeys, rowKey, type OverlayField, type PersonOverlayRow, upsertOverlay, valueProblem } from "../person-overlay.js";
import {
  appendChanges,
  CHANGE_LOG,
  diffPerson,
  historyFor,
  knownPerson,
  kyselyReader,
  lastKnown,
  readChanges,
  readPersonStates,
  recentChanges,
} from "../person-change.js";
import { applyPersonOverlay, resolver } from "../apply-person-overlay.js";
import { decideRegistration, linkAccountHolderBySignInEmail } from "../registrations.js";
import { decideMailing } from "../mailing-instructions.js";
import { decideTrapSampling, listTrapSamplers, mayDecideTrapSampling, trapSamplingStanding } from "../trap-sampling.js";
import { applyExpertMarks, decideExpert, expertStanding, listExperts, markableNode, type MarkChange } from "../expert-determiners.js";
import type { DuckDBConnection } from "@duckdb/node-api";
import { QcHome } from "./views/qc.js";
import { loadDashboard } from "./dashboard.js";
import { beesByYear, collectedOf, identificationBatches, taxaFound } from "./your-bees.js";
import { TaxaFoundPage, YourBeesPage } from "./views/your-bees.js";
import { withPromotionLock } from "./promotion-lock.js";
import { deriveElevations } from "../derive-elevation.js";
import { checkObserver, deriveForObserver, lastChecked, nextCheckAt, SyncJobRunning } from "./inat-check.js";
import { forgetPipelineJwt } from "../inat-jwt.js";
import { createDecisionQueue, type DecisionQueue } from "./decision-queue.js";
import { recordPersonChanges } from "../person-change.js";
import type { CheckNotice } from "./views/qc.js";
import { DESIGN_STYLESHEETS } from "./views/design/shell.js";
import { DesignIndex } from "./views/design/index-page.js";
import { DesignColor } from "./views/design/color.js";
import { DesignType } from "./views/design/type.js";
import { DesignNames } from "./views/design/names.js";
import { DesignIdentity } from "./views/design/identity.js";
import { DesignIcons } from "./views/design/icons.js";
import { DesignSpace } from "./views/design/space.js";
import { DesignComponents } from "./views/design/components.js";
import { DesignVoice } from "./views/design/voice.js";
import { DesignImagery } from "./views/design/imagery.js";
import { MessagesProof } from "./views/design/messages-proof.js";
import { QcProof } from "./views/design/qc-proof.js";
import { loadEditableSample } from "./sample-edit.js";
import {
  actorFor,
  adoptLocality,
  editSample,
  holdSample,
  readerFor,
  recordTrapChange as recordTrapSampleChange,
  setCoordinates,
  setHost,
  releaseLabels,
  setMethod,
  setCollectors,
  setTrapCount,
  setPlace,
  takeLocation,
  unreachable,
  waiveFlag,
  type Actor,
  type CorrectionDeps,
} from "./sample-corrections.js";
import { localityReasonFor, methodProblemFor, takeLocationDefaultReason, trapCountProblemFor, unlistedMethodFor } from "./correction-reasons.js";
import { onSample } from "./sample-queue.js";
import { standingLocalityAuthor } from "./locality-override.js";
import { isWriteConflict } from "../write-conflict.js";
import type { HostTaxonReader } from "./host-override.js";
import { hostProblemFor } from "./correction-reasons.js";
import { recordSampleChanges, SAMPLE_CHANGE_LOG, SAMPLE_JOURNAL, SAMPLE_STATE_SNAPSHOT } from "../sample-change.js";
import {
  checkTrapSample,
  collectorChoices,
  methodCodes,
  programChoices,
  createTrapSample,
  deletable,
  deleteTrapSample,
  lastEnteredProgram,
  loadTrapSample,
  mayEditTrapSample,
  mayEnterTrapSamples,
  nextSampleNumber,
  numberClashSentence,
  setTrapSampleLocality,
  updateTrapSample,
  type FieldProblems,
  type TrapSampleForm,
} from "../trap-sample.js";
import { TrapSampleDelete, TrapSampleFormPage } from "./views/trap-sample.js";
import { TRAP_SAMPLERS_HREF, TrapSamplersPage } from "./views/trap-samplers.js";
import { deploymentPath } from "../deployment-path.js";
import { SampleEditForm } from "./views/sample-edit.js";
import {
  atlasOptions,
  scopePrograms,
  BY_SAMPLE_NUMBER,
  type ListedFlag,
  CSV_ROW_LIMIT,
  ALL,
  EMPTY_QUERY,
  exportFilename,
  hostNamesOnce,
  listSamples,
  listSpecimens,
  samplePageQuery,
  specimenPageQuery,
  type Reader,
  type Page,
  type SpecimenRow,
  OUTSIDE,
  STAFF_READER,
  isToggleScope,
  parseListingQuery,
  withoutUnknownTaxon,
  withoutUnknownPlace,
  csvStream,
  xlsxStream,
  XLSX_CONTENT_TYPE,
  toCsv,
  SAMPLE_CSV_HEADER,
  sampleCsvRow,
  SPECIMEN_CSV_HEADER,
  specimenCsvRow,
  specimensFileCells,
  listingYears,
  DETERMINATION_STATES,
  type DeterminationState,
} from "./listings.js";
import { oregonToday } from "../oregon-today.js";
import { programArchives } from "./dwc-archive.js";
import { archiveDir, readArchiveManifest } from "./program-archives.js";
import { ArchiveTooLarge, ECDYSIS_CHECK_JOB, ECDYSIS_CHECK_MIN_INTERVAL_MS, ecdysisCheckOf, associationYears, associationsCsv, yearAssociationsFile, beingWritten, buildArchive, collectionOf, completeDownload, readsWholeCollection, downloadById, downloadSpecimens, idsOf, ReadSuperseded, startDownload, uploadFileName, uploadStateOf, type DownloadRecord } from "./ecdysis-upload.js";
import { describeScope, ECDYSIS_COLLECTIONS, readMarkerOf } from "../fetch-ecdysis.js";
import { SampleListing, SpecimenListing } from "./views/listings.js";
import { READER_KINDS, SUGGESTION_KINDS } from "./suggestions.js";
import {
  gatherSample,
  currentLabel,
  type LabelPicture,
  gatherSpecimen,
  loadSample,
  parsePage,
  sampleHref,
} from "./record.js";
import { labelTextsInOrder, renderLabelSvg } from "../label-svg.js";
import { SamplePage, SpecimenPage } from "./views/record.js";
import { CollectorsEditPage, type CollectorsAnswer } from "./views/collectors-edit.js";
import { mayChangeCollectors, nobodyCanSignIn } from "./sample-collectors.js";
import { readMethodCodes } from "./sample-method.js";
import { AtlasMark } from "./views/components/atlas-mark.js";
import { ATLAS_IDENTITY } from "./theme/atlas.js";

export interface JobsDep {
  list: Job[];
  /** Start a job now and return once its run is recorded, while it goes on; false if unknown or busy. */
  start(name: string): Promise<boolean>;
  /** `start`, saying which run was recorded, or why nothing started; what the API calls (src/app/api.ts). */
  startRun?(name: string): Promise<import("./jobs/framework.js").StartedRun>;
  /** The id of the run in hand, if any (Scheduler.runningRun). */
  runningRun?(): number | null;
  /** The job running now, if any; the dashboard's check waits out the two that read iNaturalist. */
  running?(): string | null;
}

export interface AppDeps {
  db: Kysely<Database>;
  /** Where the nightly read keeps the archives it downloads from Ecdysis; tests pass a scratch folder (scratchPaths). */
  ecdysisDir?: string;
  config: Pick<AppConfig, "environment" | "origin"> & Partial<Pick<AppConfig, "adminLogins" | "feedbackEmail" | "exportsDir" | "ecdysisDir" | "idealLogic" | "registrationEmailKey">>;
  inat: InatClient;
  resolveSession: SessionResolver;
  /** The job registry; absent in tests that don't exercise /jobs. */
  jobs?: JobsDep;
  /** The API's request limits and the line its reads share; the defaults unless a test sets them (src/app/api.ts). */
  apiLimits?: Pick<ApiDeps, "limiter" | "readLimiter" | "readQueue">;
  /** App-written correction store for in-app sample edits (config.correctionsPath). */
  correctionsPath?: string;
  /** App-written store of staff decisions about people (ADR 0004 overlay). */
  personOverlayPath?: string;
  /** App-written store of staff decisions about samples — a locality set over the observation's (beeline-649). */
  sampleOverlayPath?: string;
  /** Append-only log of what happened to a person, and when (beeline-o22). */
  personChangesPath?: string;
  /** Sample history: the append-only log and its snapshot baseline (beeline-ewl). */
  sampleChangesPath?: string;
  sampleJournalPath?: string;
  sampleStatePath?: string;
  /**
   * A raw connection, for the overlay applier. Kysely cannot run the applier's
   * statements as one unit. Never the scheduler's (ADR 0005: one process,
   * many connections): a write on it during the nightly's transaction would
   * land inside that transaction (src/app/main.ts).
   */
  conn?: DuckDBConnection;
  /**
   * The print runs' own connection (src/print-run.ts): the freeze is one
   * transaction, and it cannot share a connection whose transactions are
   * raw BEGIN/COMMIT with the scheduler or with other requests. Falls back
   * to `conn` where a test passes one connection for everything.
   */
  printConn?: DuckDBConnection;
  /** The queue of decisions about people, shared with the jobs that make some (src/app/main.ts). A fresh one where absent. */
  decisionQueue?: DecisionQueue;
  /**
   * The connection the unclaimed screen promotes on once staff connect a
   * collector (beeline-e85): promotion is one raw BEGIN/COMMIT transaction,
   * like a freeze, and must not share a connection with the scheduler's.
   * Absent ⇒ the decision is saved and the nightly makes the samples.
   */
  mintConn?: DuckDBConnection;
  /**
   * The connection a file in old Beeline's format is looked up on (src/app/legacy-upload.ts): the lookup reads the store in one
   * transaction, and a BEGIN on `conn`, which every request shares, would take other requests' statements into it and a
   * ROLLBACK would undo them (src/app/locality-override.ts says the same of a staff point). Falls back to `conn` where a test
   * passes one connection for everything.
   */
  legacyConn?: DuckDBConnection;
  /**
   * What the dashboard's "Check iNaturalist now" reads with (beeline-yso):
   * the synced projects and the app's own token. Absent ⇒ the button is not
   * offered, as in tests that don't exercise it and on an instance that
   * syncs nothing.
   */
  inatCheck?: {
    projects: readonly number[];
    token: () => Promise<string>;
    fetchImpl?: typeof fetch;
    pageDelayMs?: number;
    /** Where the DEM tiles and the gazetteer are, so a check derives what the nightly would (beeline-7i6). */
    demDir?: string;
    gazetteerPath?: string;
  };
  /**
   * Where the DEM tiles and the gazetteer are, for what a staff point needs
   * at once: its elevation, county and state (beeline-1kb.17.1). Separate
   * from inatCheck, which is absent on an instance that syncs nothing.
   * Absent ⇒ those wait for the nightly and the page says so.
   */
  derivePaths?: { demDir?: string; gazetteerPath?: string };
  /** Where rendered label sheets are kept (config.printRunsDir). */
  printRunsDir?: string;
  /** Where the images of newsletter issues are kept (config.newsletterFilesDir); read when an image is first written or served. */
  newsletterFilesDir?: string;
  /** Where uploaded files are kept (config.uploadsDir). */
  uploadsDir?: string;
  /** The reader's time and memory limits for an upload, which a test sets small; the defaults are src/app/xlsx-reader.ts's. */
  uploadReadLimits?: Partial<ReadLimits>;
  /** Which columns an upload is read for; the specimens file's by default. A test of the page gives a wider one, since no file yet reads a sample's columns. */
  uploadLayout?: UploadLayout;
  /**
   * Where an upload is kept besides the disk (src/app/upload-archive.ts): the
   * Drive folder of received files on the server, nowhere in a test or on a
   * workstation without the key. Absent ⇒ the file is kept on disk only.
   */
  uploadArchive?: UploadArchive | null;
  /** For tests only: awaited when saving an upload, after what saving depends on is read and before the plan is worked out, and when adding a samples file's collectors or applying one, after the plan and before the turn, so a test can act in between. */
  uploadApplyPause?: (uploadId: number) => Promise<void>;
  /** For tests only: the day a samples upload is planned on, and the trap-sample form is checked on, so a test does not depend on the date it runs on. Absent ⇒ today in Oregon. */
  uploadToday?: () => string;
  /** The registry mark each print run raises (config.registryMarkPath, src/registry-mark.ts). */
  registryMarkPath?: string;
  /** App-written log of each program's contact address, as staff set it on the program's page (beeline-rrit). */
  programContactsPath?: string;
  /** Where each sign-in's outcome goes (src/app/auth.ts); the metric and the console unless a test listens. */
  reportSignIn?: AuthDeps["reportSignIn"];
  /** How /people/new looks an iNaturalist account up (src/app/add-person.ts); iNaturalist's API unless a test says otherwise. */
  inatProfiles?: InatProfiles;
  /** How a floral host staff set is read from iNaturalist (src/app/host-override.ts); iNaturalist's API unless a test says otherwise. */
  hostTaxon?: HostTaxonReader;
}

/**
 * The app. Routes registered before the session gate are the public surface —
 * styling assets, the health check, and sign-in itself. Everything added
 * after the gate (and everything added later by other modules) sees a
 * session or doesn't run: no anonymous reads, structurally.
 */
/** The plan a page showed is no longer how things stand, so recording rolls back. */
class StalePlan extends Error {}

/** What the last move into or out of a print queue did, read back from the counts the redirect carries (withCounts). */
function movedFromQuery(query: (name: string) => string | undefined) {
  if (query("moved") === undefined) return null;
  const count = (name: string) => {
    const v = Number(query(name) ?? 0);
    return Number.isSafeInteger(v) && v > 0 ? v : 0;
  };
  return {
    moved: count("moved"),
    taken: count("taken"),
    alreadyThere: count("there"),
    inOthersQueue: count("others"),
    elsewhere: count("elsewhere"),
    samplesMoved: count("samples"),
    noLabels: count("nolabels"),
    notReleased: count("notreleased"),
    inRun: count("inrun"),
  };
}

export function createApp({
  db,
  config,
  ecdysisDir: ecdysisPath,
  inat,
  resolveSession,
  jobs,
  apiLimits,
  correctionsPath,
  personOverlayPath,
  sampleOverlayPath,
  personChangesPath,
  sampleChangesPath,
  sampleJournalPath,
  sampleStatePath,
  conn,
  printConn,
  mintConn,
  legacyConn,
  decisionQueue = createDecisionQueue(),
  inatCheck,
  derivePaths,
  printRunsDir,
  newsletterFilesDir,
  uploadsDir,
  uploadReadLimits,
  uploadLayout,
  uploadArchive = null,
  uploadApplyPause,
  uploadToday,
  registryMarkPath,
  programContactsPath,
  reportSignIn,
  inatProfiles: lookUpProfile = inatProfiles(),
  hostTaxon,
}: AppDeps) {
  const jobsDep: JobsDep = jobs ?? { list: [], start: async () => false };
  // Resolved now rather than at first use, so a test that leaves one out
  // fails as it builds the app, whatever it goes on to request
  // (src/deployment-path.ts).
  const printRunsPath = printRunsDir ?? deploymentPath("data/print-runs");
  const uploadsPath = uploadsDir ?? deploymentPath("data/uploads");
  // Resolved when the first image is written or served, so an app that never
  // meets a newsletter needs no folder for one (src/deployment-path.ts).
  const newsletterFiles = () => newsletterFilesDir ?? deploymentPath("data/newsletter-files");
  const markPath = registryMarkPath ?? deploymentPath("data/registry-mark.json");
  const printWriter = printConn ?? conn;
  const corrections = correctionsPath ?? deploymentPath("data/corrections.csv");
  const overlayPath = personOverlayPath ?? deploymentPath("data/person-overlay.csv");
  const sampleOverlay = sampleOverlayPath ?? deploymentPath("data/sample-overlay.csv");
  const programContacts = programContactsPath ?? deploymentPath("data/program-contacts.csv");
  const changesPath = personChangesPath ?? deploymentPath(CHANGE_LOG);
  const samplePaths = {
    log: sampleChangesPath ?? deploymentPath(SAMPLE_CHANGE_LOG),
    journal: sampleJournalPath ?? deploymentPath(SAMPLE_JOURNAL),
    state: sampleStatePath ?? deploymentPath(SAMPLE_STATE_SNAPSHOT),
    // The snapshot is in the store; the file is only what it is imported from (ADR 0009).
  };
  // The two jobs that rewrite samples wholesale. While one runs, a staff
  // point is refused rather than written: the job's own area step may
  // already have passed, and the county and state would then wait a day
  // with nothing on the page saying so (Fable's review of beeline-1kb.17.1).
  const syncJobRunning = () => {
    const running = jobsDep.running?.() ?? null;
    return running === "nightly-pipeline" || running === "weekly-sweep";
  };
  // What the sample corrections need (src/app/sample-corrections.ts): the
  // rules for each live there, and the routes below only read the form and
  // answer.
  const corrective: CorrectionDeps = {
    db,
    conn,
    printWriter,
    mintConn,
    correctionsPath: corrections,
    sampleOverlayPath: sampleOverlay,
    hostTaxon,
    samplePaths,
    derivePaths,
    syncJobRunning,
  };
  /** Who is acting on this request, for the rules in src/app/sample-corrections.ts. */
  const actorOf = (c: Context<AppEnv>): Actor => {
    const acting = c.get("acting");
    const session = c.get("session");
    return actorFor({
      personId: acting.personId,
      signedInPersonId: session.personId,
      login: session.login,
      staff: c.get("admin"),
      impersonating: acting.impersonating,
    });
  };
  // One person's state, as the change log describes it. The same query both
  // producers use, so what the screen records and what a rebuild records are
  // comparable (src/person-change.ts).
  const stateOf = async (personId: number) => {
    const read = await readPersonStates(kyselyReader(db), `p.entity_id = ${Number(personId)}`);
    return { state: [...read.states.values()][0], names: read.names, shared: read.shared, holders: read.holders };
  };
  // Admin surface (/jobs, /people): everyone in development, and elsewhere
  // whoever holds a person_admin row — the roster moved into the store so the
  // people who own it can edit it (beeline-eft added five names by deploy).
  // config.adminLogins is only the bootstrap seed now, applied at boot to a
  // store that has never granted anything; a revocation here therefore sticks.
  const cookies = cookieJar(config.origin);
  const isStaff = async (personId: number) => {
    if (config.environment === "development") return true;
    const row = await db
      .selectFrom("person_admin")
      .where("person_id", "=", personId)
      .select("person_id")
      .executeTakeFirst();
    return row !== undefined;
  };
  const isAdmin = (session: Session) => isStaff(session.personId);
  const app = new Hono<AppEnv>();
  // Outermost, so the time it records is the whole request, every middleware
  // after it included, and so it sees the status an error page settled on.
  app.use(requestTiming({ origin: config.origin }));
  // Text answers are gzipped for a client that asks (beeline-arqj); Fly's proxy
  // does not do it. Hono's middleware, which compresses only text, JSON, XML,
  // SVG and script, leaves alone anything already compressed (xlsx, png, zip),
  // a server-sent event stream, a range answer, a HEAD and an answer under 1 KB,
  // and adds `Vary: Accept-Encoding` to what it keeps. gzip only: the middleware
  // offers no brotli. Inside requestTiming so the time includes compressing.
  app.use(compress({ encoding: "gzip" }));
  // So every response carries them — error pages and static files included
  // (beeline-m9o; the policy and its reasons are in the module).
  app.use(securityHeaders(config.environment));
  // The www form of the origin's host is sent to the origin (beeline-83b8.14).
  // The CSRF check below and the OAuth redirect_uri both name the one origin,
  // so a page served at www could be read but none of its forms submitted.
  // Only the www form: the .fly.dev name answers as itself, which is how a
  // deploy is tried before DNS moves, and so does a request with no Host. The
  // target is the origin plus the request's own path and query, so nothing a
  // visitor writes can name another host.
  const wwwHost = `www.${new URL(config.origin).host}`;
  app.use(async (c, next) => {
    if (c.req.header("host")?.toLowerCase() !== wwwHost) return next();
    const url = new URL(c.req.url);
    return c.redirect(`${config.origin}${url.pathname}${url.search}`, 301);
  });
  // Failures and dead ends answer with a page (beeline-0kj): errorResponse
  // below, defined once the page helper exists. Hono calls these after
  // registration, so naming it before it is defined is fine.
  app.onError(async (err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    const reference = reportAppError(err, c);
    return errorResponse(c, "failed", { reference, err });
  });
  app.notFound((c) => errorResponse(c, "notFound"));
  const tokens = tokensCss();

  // Every route (sign-in pages included) reads copy from the catalog; the
  // locale becomes per-person once profiles carry one (beeline-1a7).
  app.use(async (c, next) => {
    c.set("m", messagesFor(null));
    await next();
  });

  // --- Public surface: assets, liveness, and the way in. ---
  // Readiness, and it has to mean something. Fly's service check polls this,
  // and a failing check does NOT restart the machine: "a failing check won't
  // cause the Machine to restart or stop" (docs.fly.io/reference/health-checks,
  // read 2026-10-04 — this comment used to say it did). What it does is take
  // the machine out of routing and hold a deploy or `fly machine update`
  // until it passes. So it must fail exactly when this process cannot serve:
  // a process that is listening but cannot read its own store is precisely
  // that case, and `ok` from a bare handler was not it (beeline-2c3.17) — the
  // store could be missing, locked by a second writer, or a file the app
  // never opened, and this would have said ok throughout. Maintenance mode,
  // when this app is not running at all, answers it from
  // src/app/maintenance.ts, so that switching into it does not hang.
  app.get("/healthz", async (c) => {
    try {
      await db.selectFrom("qc_rule").select("name").limit(1).execute();
      return c.text("ok");
    } catch (err) {
      // Named, not swallowed: this is the one page that exists to say why.
      return c.text(`store unreadable: ${(err as Error).message}`, 503);
    }
  });

  // Job staleness, deliberately NOT part of /healthz (beeline-6td). Fly acts
  // on that endpoint by taking the machine out of routing and holding
  // deploys, and both are the wrong response to a job that failed: the site
  // would go dark for something serving pages has nothing to do with. (The
  // reason first given here was that Fly restarts on a failed check; it does
  // not, which changes the reason and not the conclusion.) So this is its own
  // endpoint, which nothing on Fly polls and an external checker does.
  //
  // Unauthenticated, and therefore it says only WHICH job and WHAT KIND of
  // wrong — never job_run.detail. That column holds whatever a caught Error
  // said, and the errors reaching it come from DuckDB, the filesystem and the
  // iNat API: a constraint violation quotes the offending value, so a failure
  // in person promotion would put a volunteer's name on a public endpoint.
  // The reason lives on /jobs, behind the admin gate, which is where somebody
  // goes once this has told them to look. The alarm and the diagnosis are
  // different jobs and only one of them can be public.
  app.get("/healthz/jobs", async (c) => {
    const rows = await db
      .selectFrom("job_run")
      .select(["job_name", "started_at", "completed_at", "outcome", "detail"])
      .orderBy("started_at", "desc")
      .execute();
    const last = new Map<string, LastOutcome>();
    for (const r of rows) {
      const seen = last.get(r.job_name);
      if (seen === undefined) {
        last.set(r.job_name, {
          started: r.started_at,
          succeeded: r.outcome === "succeeded" ? r.started_at : null,
          outcome: r.outcome as LastOutcome["outcome"],
          detail: r.detail,
        });
      } else if (seen.succeeded === null && r.outcome === "succeeded") {
        seen.succeeded = r.started_at;
      }
    }
    const health = jobHealth(jobsDep.list, last, new Date());
    const wrong = health.filter((h) => h.problem !== null);
    if (wrong.length === 0) return c.text("ok");
    // One line per problem, the job named first: this is read by a cron job
    // and by whoever it mails, so it has to survive being quoted in an email.
    const body = `${wrong.map((h) => `${h.name}: ${h.problem}`).join("\n")}\nSee /jobs for the reason.`;
    return c.text(body, 503);
  });
  // The default seed is computed once; `?seed=` regenerates on demand so
  // per-atlas colorways can be proofed at /design/identity (beeline-2c3.12).
  app.get("/tokens.css", (c) => {
    const seed = normalizeSeed(c.req.query("seed"));
    return c.body(seed === SEED_COLOR ? tokens : tokensCss(seed), 200, { "content-type": "text/css" });
  });
  // Versioned URLs (styleVersion) make caching these safe: a changed file is
  // a changed URL, so nothing serves stale CSS the way it did before.
  app.use("/static/*", async (c, next) => {
    await next();
    if (config.environment !== "development") c.header("cache-control", "public, max-age=3600");
  });
  app.use("/static/*", serveStatic({ root: "./src/app" }));
  app.use("/assets/*", serveStatic({ root: "./dist/app" }));
  // The API (src/app/api.ts), ahead of the old Beeline's redirect of /api/*
  // and ahead of the session gate: it answers to a key, never to a cookie.
  // Any other address the old Beeline's redirects answer refuses a request
  // that carries credentials, so the redirect cannot pass them on.
  const apiApp = createApi({
      ...apiLimits,
      db,
      isStaff,
      jobs: jobsDep,
      corrections: { deps: corrective, messages: messagesFor(null) },
      // Called through, since the function is defined further down with the
      // rest of the decisions about people.
      people: {
        setMembership: (input) => setMembership(input),
        setRegistration: (input) => setRegistration(input),
        setMailing: (input) => setMailing(input),
        setExpert: (input) => setExpert(input),
        listExperts: () => listExperts(db),
      },
      read: { changesPath: samplePaths.log, origin: config.origin },
      newsletters: { filesDir: newsletterFiles },
    });
  // The description answers at /api/v1/ too, which the router takes for another
  // address. Ahead of the mount, whose catch-all would answer it first.
  app.on(["GET", "HEAD"], "/api/v1/", (c) =>
    // Not `new Request(url, c.req.raw)`: on the server the raw request is
    // @hono/node-server's own object, which undici refuses as init. GET and
    // HEAD carry no body, so the method and headers are all the API reads.
    apiApp.fetch(new Request(new URL("/", c.req.url), { method: c.req.method, headers: c.req.raw.headers, signal: c.req.raw.signal })),
  );
  app.route("/api/v1", apiApp);

  // The old Beeline's addresses, until it closes (src/app/old-beeline.ts).
  registerOldBeelineRedirects(app, refuseStrayCredentials);
  registerAuthRoutes(app, {
    db,
    inat,
    origin: config.origin,
    environment: config.environment,
    recordOrcid: (inatUserId, orcid) => recordSignInOrcid(inatUserId, orcid),
    linkRegistration: (inatUserId, email, emailConfirmed) => linkRegistrationAtSignIn(inatUserId, email, emailConfirmed),
    reportSignIn,
  });

  // --- CSRF: cross-origin writes die here (cookies are SameSite=Lax too). ---
  app.use(async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== config.origin && c.req.method !== "GET" && c.req.method !== "HEAD") {
      return c.text(c.get("m").errors.crossOrigin, 403);
    }
    await next();
  });

  // --- The session gate. ---
  app.use(async (c, next) => {
    const session = await resolveSession(c);
    if (session === null) {
      const m = c.get("m");
      // Sign-in comes back to the page that was asked for. Only for GETs: a
      // POST cannot be replayed after the detour through iNaturalist, so its
      // sender lands home and does it again (beeline-2c3.31).
      const url = new URL(c.req.url);
      const wanted = c.req.method === "GET" ? `${url.pathname}${url.search}` : null;
      // The member atlases, so someone with no account can find their own
      // program (beeline-2c3.16): the names are the store's, the links and
      // marks the atlases' identity (src/app/theme/atlas.ts). The program
      // pages are behind sign-in, so here a mark links to the atlas's own
      // website, as its name does.
      const atlases = await atlasOptions(db);
      return c.html(
        html`<!doctype html>${(
          <PublicPage
            environment={config.environment}
            m={m}
            title={m.signIn.title}
            styleVersion={await styleVersion()}
          >
            <h1>{m.signIn.heading}</h1>
            <p>{m.signIn.nothingPublic}</p>
            <p>
              <a class="button" href={signInHref(wanted)}>
                {m.signIn.button}
              </a>
            </p>
            <p>
              {m.signIn.oldBeeline.lead} <a href={OLD_BEELINE_ORIGIN}>{m.signIn.oldBeeline.label}</a>
              {m.signIn.oldBeeline.tail}
            </p>
            <p>
              {m.signIn.about.lead} <a href={m.signIn.about.program.href}>{m.signIn.about.program.label}</a>{" "}
              {m.signIn.about.tail}
            </p>
            <p>{m.signIn.joinLead}</p>
            <ul class="atlas-links">
              {atlases.map((a) => (
                <li>
                  <AtlasMark code={a.code} name={a.name} href={ATLAS_IDENTITY[a.code]?.url} />
                  {ATLAS_IDENTITY[a.code] === undefined ? a.name : <a href={ATLAS_IDENTITY[a.code]!.url}>{a.name}</a>}
                </li>
              ))}
            </ul>
          </PublicPage>
        )}`,
        401,
      );
    }
    c.set("session", session);
    const admin = await isAdmin(session);
    // Whose records `mine` means. Re-checked against person_delegate every
    // request, so a revoked grant stops working at once (beeline-oyl).
    const acting = await resolveActing(db, session, c, admin, cookies);
    c.set("acting", acting);
    // Impersonation takes the admin surfaces away for the duration
    // (beeline-jjt): every admin gate below — /people, /jobs, the scope
    // picker, staff reach on record pages — then answers as it would for the
    // volunteer, which is the point of looking. The real flag was consulted
    // once, to resolve the cookie at all, and is not needed again: stopping
    // is not gated, and nothing else an admin does is meant to work meanwhile.
    c.set("admin", admin && !acting.impersonating);
    await next();
  });

  // --- Authenticated app. ---
  app.post("/auth/logout", async (c) => {
    const id = cookies.get(c, SESSION_COOKIE);
    if (id) await deleteSession(db, id);
    cookies.delete(c, SESSION_COOKIE);
    // The switch is scoped to the session that held the grant. Leaving it set
    // is not exploitable — resolveActing re-checks the grant against whoever
    // signs in next — but on a household's shared browser it would outlive
    // the person who turned it on, which is its own kind of wrong.
    stopActing(c, cookies);
    stopImpersonating(c, cookies);
    return c.redirect("/");
  });

  // Acting for somebody else (beeline-oyl). Both are POSTs because both
  // change what every later GET means; redirecting home rather than back
  // keeps it out of open-redirect territory, and home is the surface the
  // switch most changes.
  app.post("/acting", async (c) => {
    const body = await c.req.parseBody();
    const wanted = typeof body["person"] === "string" ? Number(body["person"]) : NaN;
    // Refused rather than silently ignored: setting a cookie the resolver
    // would throw away on the next request looks to the user like the switch
    // simply not working.
    const grant = c.get("acting").canActFor.find((d) => d.personId === wanted);
    if (grant === undefined) {
      return c.text(c.get("m").errors.forbidden, 403);
    }
    // The cookie carries the name, not the id it was picked by (acting.ts).
    startActing(c, grant.name, cookies);
    return c.redirect("/");
  });

  app.post("/acting/stop", async (c) => {
    stopActing(c, cookies);
    return c.redirect("/");
  });

  // Ending an impersonation is not admin-gated: the admin flag is off for the
  // duration, and the one thing that must work under it is getting out. Back
  // to the roster, which is where the switch is turned on.
  app.post("/impersonation/stop", async (c) => {
    stopImpersonating(c, cookies);
    return c.redirect("/people");
  });

  // The feedback email, pre-filled, and its parts to copy by hand on a
  // computer with no mail program (GitHub #497). The URL is rebuilt on the
  // public origin, since behind Fly's proxy the request URL is the internal one.
  const feedback = (c: Context<AppEnv>): Feedback | null => {
    if (!config.feedbackEmail) return null;
    const m = c.get("m");
    const session = c.get("session");
    const url = new URL(c.req.url);
    const context = {
      url: `${config.origin}${url.pathname}${url.search}`,
      when: new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "short" }),
      userAgent: c.req.header("user-agent") ?? "unknown",
      login: session.login,
      session: session.ref ?? "none",
      reference: c.get("errorReference"),
    };
    const body = m.layout.feedback.body(context);
    const query = [`subject=${encodeURIComponent(m.layout.feedback.subject)}`, `body=${encodeURIComponent(body)}`];
    return {
      href: `mailto:${config.feedbackEmail}?${query.join("&")}`,
      address: config.feedbackEmail,
      details: m.layout.feedback.details(context),
    };
  };

  /**
   * Whether the account menu links to /keys (beeline-pnqr.2): to everyone
   * signed in, since anyone may make a read key. Not while viewing Beeline as
   * someone else, where /keys refuses.
   */
  const showKeysLink = (c: Context<AppEnv>) => !c.get("acting").impersonating;

  /**
   * Whether any job has something wrong, for the alert beside "Jobs" in the
   * menu (beeline-222u). Every page an admin opens asks, so the answer is
   * kept for half a minute; /jobs itself asks afresh and refreshes it. A
   * store that cannot say is no reason to fail the page that asked.
   */
  let jobsAlert: { at: number; failing: boolean } | null = null;
  const JOBS_ALERT_MS = 30_000;
  const jobsFailing = async (): Promise<boolean> => {
    if (jobsAlert !== null && Date.now() - jobsAlert.at < JOBS_ALERT_MS) return jobsAlert.failing;
    try {
      jobsAlert = { at: Date.now(), failing: (await jobTroubles(db, jobsDep.list, new Date())).length > 0 };
      return jobsAlert.failing;
    } catch (err) {
      console.warn(`could not read the jobs' health for the menu: ${(err as Error).message}`);
      return false;
    }
  };

  const page = async (
    c: Context<AppEnv>,
    title: string,
    children: Child,
    stylesheets?: readonly string[],
  ) =>
    html`<!doctype html>${(
      <Layout
        env={{
          environment: config.environment,
          islandsSrc: await islandsSrc(),
          styleVersion: await styleVersion(),
          session: c.get("session"),
          admin: c.get("admin"),
          jobsFailing: c.get("admin") ? await jobsFailing() : false,
          keysLink: showKeysLink(c),
          acting: c.get("acting"),
          feedback: feedback(c),
          m: c.get("m"),
        }}
        title={title}
        stylesheets={stylesheets}
      >
        {children}
      </Layout>
    )}`;

  /**
   * The answer to a request that failed or found nothing (beeline-0kj). The
   * ordinary page where there is a session, the sign-in page's shell where
   * there is not, and a static page if rendering either one fails too —
   * an error page must not depend on what broke. A caller that asked for
   * JSON (the determinations grid) gets JSON. Not-found never says whether
   * a record is missing or not the person's to see; a page that knows more
   * and leaks nothing by saying it passes its own message.
   */
  const errorResponse = async (
    c: Context<AppEnv>,
    kind: ErrorKind,
    {
      reference,
      err,
      message,
      heading,
      status: statusOverride,
      title: titleOverride,
    }: { reference?: string; err?: Error; message?: string; heading?: string; status?: 404 | 409 | 429 | 503; title?: string } = {},
  ): Promise<Response> => {
    // A page that knows more than "not found" (a canceled run, a day's
    // requests spent) says so in the not-found layout, with its own status.
    const status = statusOverride ?? (kind === "failed" ? 500 : 404);
    const m = c.get("m") ?? messagesFor(null);
    const url = new URL(c.req.url);
    const json =
      url.pathname.endsWith(".json") ||
      (c.req.header("content-type") ?? "").includes("application/json") ||
      (c.req.header("accept") ?? "").startsWith("application/json");
    if (json) return c.json({ error: kind === "failed" ? "failed" : "not found", ...(reference === undefined ? {} : { reference }) }, status);
    // Back only to a page of this site, and never to this very page. The
    // path is checked as well as the origin: a referrer of
    // https://beeline.fly.dev//evil.example/x has this origin and a pathname
    // of //evil.example/x, which as an href is protocol-relative and leaves.
    let back: string | null = null;
    try {
      const referer = new URL(c.req.header("referer") ?? "");
      const path = `${referer.pathname}${referer.search}`;
      if (
        referer.origin === config.origin &&
        /^\/(?![/\\])/.test(path) &&
        new URL(path, config.origin).origin === config.origin &&
        path !== `${url.pathname}${url.search}`
      ) {
        back = path;
      }
    } catch {
      back = null;
    }
    const dev =
      config.environment === "development" && err !== undefined
        ? { text: err.stack ?? err.message, staleStore: /Binder Error|Catalog Error/.test(err.message) }
        : null;
    const body = <ErrorPage m={m} kind={kind} reference={reference} message={message} heading={heading} back={back} dev={dev} />;
    const title = titleOverride ?? m.errorPage[kind].title;
    try {
      if (c.get("session") !== undefined && c.get("acting") !== undefined) {
        c.set("errorReference", reference);
        return c.html(await page(c, title, body), status);
      }
      return c.html(
        await html`<!doctype html>${(
          <PublicPage environment={config.environment} m={m} title={title} styleVersion={await styleVersion()}>
            {body}
          </PublicPage>
        )}`,
        status,
      );
    } catch (renderErr) {
      console.error(`the error page could not be rendered either: ${(renderErr as Error).message}`);
      return c.html(staticErrorPage(m, kind, reference), status);
    }
  };

  /** The iNaturalist account of the person the page is about, if they have one. */
  const accountOf = async (personId: number) =>
    (await db
      .selectFrom("inat_account")
      .select(["inat_user_id", "login"])
      .where("person_id", "=", personId)
      .executeTakeFirst()) ?? null;

  // The samples on the front page, read the way the Samples listing reads them, by id (beeline-kkzd). Everything
  // the page's table does not draw is left unread: the total, the collectors (the other collectors come from the
  // dashboard's own read) and the menus' options, since the headings carry no menus.
  const dashboardSampleTable = async (
    c: Context<AppEnv>,
    sampleIds: number[],
    personId: number,
    flags: ReadonlyMap<number, ListedFlag[]>,
  ) => {
    const admin = c.get("admin");
    if (sampleIds.length === 0) {
      return { page: { rows: [], total: 0, collectors: new Map() }, atlases: [], programs: [], admin };
    }
    const listed = await listSamples(db, { ...EMPTY_QUERY, scope: ALL }, personId, readerOf(c), {
      ids: sampleIds,
      limit: sampleIds.length,
      offset: 0,
      withTotal: false,
      hostNames: "common",
      withLocalityChoices: true,
      withTableCells: true,
      withCollectors: false,
      flags,
      withStages: true,
    });
    // Put back in the order the dashboard chose.
    const byId = new Map(listed.rows.map((r) => [r.sample_id, r] as const));
    const page = { ...listed, rows: sampleIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])) };
    return { page, atlases: [], programs: [], admin };
  };

  // The front page: your samples that want something this season, in sections
  // by issue (src/app/dashboard.ts, beeline-kkzd), and after a check of
  // iNaturalist, what it found.
  const dashboardPage = async (c: Context<AppEnv>, notice?: CheckNotice) => {
    const m = c.get("m");
    // The dashboard is the "mine" surface, so it follows the switch: while
    // acting for Robert it is Robert's samples that need attention, and the
    // chrome says whose they are.
    const { personId } = c.get("acting");
    // Drafts belong to whoever is signed in, so "to name" is counted against
    // them even while acting for someone, as the identify screen does.
    const dashboard = await loadDashboard(db, personId, c.get("session").personId);
    const account = await accountOf(personId);
    // The samples on the page are drawn by the Samples listing's own table (beeline-kkzd), so they are read the way
    // the listing reads them, by id, and put back in the order the page chose.
    const sampleIds = dashboard.rows.flatMap((r) => (r.sample_id === null ? [] : [r.sample_id]));
    const sampleTable = await dashboardSampleTable(c, sampleIds, personId, dashboard.flags);
    const check =
      inatCheck === undefined || mintConn === undefined
        ? undefined
        : {
            hasAccount: account !== null,
            lastChecked: account === null ? null : await lastChecked(db, account.inat_user_id),
            notice,
          };
    return c.html(
      await page(
        c,
        m.qc.title,
        <QcHome
          m={m}
          rows={dashboard.rows}
          sampleTable={sampleTable}
          withOthers={dashboard.withOthers}
          everSynced={dashboard.everSynced}
          settledFlagged={dashboard.settledFlagged}
          settledThrough={dashboard.settledThrough}
          atlas={dashboard.atlas}
          skipped={dashboard.skipped}
          toName={dashboard.toName}
          identifications={dashboard.identifications}
          photoObservations={dashboard.photoObservations}
          newsletters={await frontPageIssues(db, dataPersonOf(c))}
          check={check}
        />,
      ),
    );
  };
  // A person's own API keys (beeline-pnqr.1, src/app/api-keys.ts). Anyone
  // signed in may open the page, see their keys and revoke them, so that a
  // person who has lost their staff rights can still end a key that works
  // (beeline-pnqr.9); anyone may make a read key and staff may make the others
  // (offeredScopes). Making one is refused while impersonating, as the page
  // itself is; while acting for
  // someone under a grant, the list is still the signed-in person's and
  // nothing can be made or revoked, because a key signs its holder in as its
  // owner and a delegation does not hand that over.
  const keyOwner = async (c: Context<AppEnv>) => {
    const account = await db
      .selectFrom("inat_account")
      .select("inat_user_id")
      .where("person_id", "=", c.get("session").personId)
      .executeTakeFirst();
    return account?.inat_user_id ?? null;
  };
  const showKeys = async (
    c: Context<AppEnv>,
    extra: { created?: { key: string; name: string }; problem?: CreateKeyProblem } = {},
    status: 200 | 400 = 200,
  ) => {
    const owner = await keyOwner(c);
    const m = c.get("m");
    // The page may carry a key, which no cache should keep.
    c.header("cache-control", "no-store");
    return c.html(
      await page(
        c,
        m.keys.title,
        <KeysPage
          m={m}
          keys={owner === null ? [] : await listKeys(db, owner)}
          scopes={offeredScopes(await isStaff(c.get("session").personId))}
          created={extra.created}
          problem={extra.problem}
          acting={c.get("acting").actingFor !== null}
          now={new Date()}
          description={describeApi(config.origin, (await atlasOptions(db)).map((a) => a.code), (await scopePrograms(db)).map((a) => a.code), await readMethodCodes(db))}
        />,
      ),
      status,
    );
  };
  app.get("/keys", async (c) => {
    if (c.get("acting").impersonating) return c.text(c.get("m").errors.forbidden, 403);
    return showKeys(c);
  });
  app.post("/keys", async (c) => {
    if (c.get("acting").impersonating || c.get("acting").actingFor !== null) return c.text(c.get("m").errors.forbidden, 403);
    // Whose account the session was for when the gate let it in: the iNat
    // user on the session's own row, so there is no second lookup an account
    // change could slip in ahead of. A session with no row behind it (the dev
    // login) has its person's account looked up, before the wait for the form.
    const signedInAs = c.get("session").inatUserId ?? (await keyOwner(c));
    const form = await c.req.parseBody();
    const text = (name: string) => (typeof form[name] === "string" ? (form[name] as string) : "");
    // In the queue that runs account changes one at a time, with the form
    // already read, so that whose account this is and the making of the key
    // cannot have an unlink between them: the unlink revokes the account's
    // keys, and a key made just after it would otherwise outlive it and work
    // as whoever the account is linked to next. And refused if the person's
    // account is not the one the session was for: staff changed it while the
    // form was arriving, which ended that session, and a session that has
    // ended must not go on to make a key for the account that replaced it.
    const made = await oneDecisionAtATime(async () => {
      const owner = await keyOwner(c);
      if (owner === null || signedInAs === null || BigInt(owner) !== BigInt(signedInAs)) return null;
      return createKey(db, {
        inatUserId: owner,
        name: text("name"),
        scope: text("scope"),
        lifetimeDays: /^\d+$/.test(text("lifetime")) ? Number(text("lifetime")) : NaN,
        offered: offeredScopes(await isStaff(c.get("session").personId)),
      });
    });
    if (made === null) return c.text(c.get("m").errors.forbidden, 403);
    if ("problem" in made) return showKeys(c, { problem: made.problem }, 400);
    // Answered with the page itself and not a redirect: the key exists
    // nowhere but in this response, so there is nothing a second request
    // could read it from.
    return showKeys(c, { created: { key: made.key, name: text("name").trim() } });
  });
  app.post("/keys/:ref/revoke", async (c) => {
    if (c.get("acting").actingFor !== null) return c.text(c.get("m").errors.forbidden, 403);
    const owner = await keyOwner(c);
    if (owner !== null) {
      await revokeKey(db, owner, c.req.param("ref"), { login: c.get("session").login, reason: "owner" });
    }
    return c.redirect("/keys");
  });
  // Staff revoking a key of somebody else, from the person's page
  // (beeline-pnqr.9). The person in the URL must be the key's owner, so a
  // reference taken from another page revokes nothing. Staff only, and
  // refused while viewing Beeline as someone (the admin flag is off then) and
  // while acting for someone.
  app.post("/people/:id/keys/:ref/revoke", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    // Acting for someone: a key cannot be revoked then, here any more than on /keys.
    if (c.get("acting").actingFor !== null) return c.text(c.get("m").errors.forbidden, 403);
    const m = c.get("m");
    const person = await personFromUrl(c);
    if (person === null) return errorResponse(c, "notFound", { message: m.people.notFound });
    if (person.inat_user_id !== null) {
      await revokeKey(db, person.inat_user_id, c.req.param("ref"), {
        login: c.get("session").login,
        // Staff ending their own key from their own page did it as its owner.
        reason: person.person_id === c.get("session").personId ? "owner" : "staff",
      });
    }
    return c.redirect(`/people/${encodeURIComponent(personHandle(person))}`);
  });

  app.get("/", (c) => dashboardPage(c));

  // "Your bees" (beeline-fiay): the person's bees by collection year, and the
  // experts' identifications of them a day at a time. A "mine" surface like
  // the front page, so it follows the switch: while acting for Robert it is
  // Robert's bees. Staff see a volunteer's by viewing Beeline as them.
  app.get("/bees", async (c) => {
    const m = c.get("m");
    const { personId } = c.get("acting");
    const [years, batches] = await Promise.all([beesByYear(db, personId), identificationBatches(db, personId)]);
    return c.html(await page(c, m.yourBees.title, <YourBeesPage m={m} years={years} batches={batches} />));
  });

  // What the person's bees are, by family and genus (beeline-fiay): the second
  // tab of Your bees, and a "mine" surface like the first.
  app.get("/bees/taxa", async (c) => {
    const m = c.get("m");
    const found = await taxaFound(db, c.get("acting").personId);
    return c.html(await page(c, m.yourBees.found.title, <TaxaFoundPage m={m} found={found} />));
  });

  // "Check iNaturalist now" (beeline-yso, src/app/inat-check.ts): read this
  // person's observations from this season again and promote, so a fix made
  // on iNaturalist shows here at once. The person is whoever the page is
  // about, so acting for someone checks theirs; impersonation only looks.
  // The answer is the dashboard itself with a note at the top, so reloading
  // the result re-posts and is answered by the interval, which is harmless.
  app.post("/inaturalist/check", async (c) => {
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (inatCheck === undefined || mintConn === undefined) return dashboardPage(c, { kind: "unavailable" });
    const account = await accountOf(c.get("acting").personId);
    if (account === null) return dashboardPage(c, { kind: "noAccount" });
    // Both rewrite observation_field whole, the job's promotion included, so
    // one of them would lose a write conflict; and since sync runs go one at
    // a time (oneSyncAtATime, src/sync-inat.ts), a check made now would wait
    // behind the job's runs, a sweep's for minutes. The nightly runs 2 to
    // 5am, so refusing costs nobody much.
    const syncing = () => {
      const running = jobsDep.running?.() ?? null;
      return running === "nightly-pipeline" || running === "weekly-sweep";
    };
    if (syncing()) return dashboardPage(c, { kind: "busy" });
    const uid = Number(account.inat_user_id);
    const next = nextCheckAt(uid);
    if (next !== null) return dashboardPage(c, { kind: "tooSoon", next });
    try {
      const outcome = await checkObserver(mintConn, {
        userId: uid,
        projects: inatCheck.projects,
        token: inatCheck.token,
        fetchImpl: inatCheck.fetchImpl,
        pageDelayMs: inatCheck.pageDelayMs,
        sampleOverlayPath: sampleOverlay,
        demDir: inatCheck.demDir,
        gazetteerPath: inatCheck.gazetteerPath,
        // Asked again after the promotion: the job may have started meanwhile.
        jobRunning: syncing,
      });
      // As after connecting a collector: a full pass, filed as the promotion
      // it was and with no author, since the promotion was the whole
      // store's. Not awaited; the logs' own queues keep passes apart.
      void recordSampleChanges(kyselyReader(db), samplePaths, { source: "observation_promotion" }).then(
        (recorded) => {
          if (recorded.refused != null) console.warn(`sample history not recorded: ${recorded.refused}`);
        },
        (err) => console.warn(`could not record the samples changed by a check: ${(err as Error).message}`),
      );
      void recordPersonChanges(kyselyReader(db), changesPath, { source: "observation_promotion" }).catch((err) =>
        console.warn(`could not record the people changed by a check: ${(err as Error).message}`),
      );
      return dashboardPage(c, { kind: "done", fetched: outcome.fetched, changed: outcome.changed });
    } catch (err) {
      if (err instanceof SyncJobRunning) return dashboardPage(c, { kind: "busy" });
      // A stored token replaced since the cached JWT was minted: the next
      // check mints again.
      if (/\b401\b/.test((err as Error).message)) forgetPipelineJwt();
      reportAppError(err as Error, c);
      return dashboardPage(c, { kind: "failed" });
    }
  });

  // --- Browsing the collection (beeline-2c3.21). The QC home says what
  // needs attention; these say what is there. Scope, filters and page live
  // in the query string, so a staff member helping a volunteer can send
  // them the exact listing they are looking at. ---

  /** The cookie that remembers somebody's last scope, so nav lands where they left off. */
  const SCOPE_COOKIE = "beeline_scope";

  /**
   * Who is reading, for the location rule (src/app/listings.ts `withheld`):
   * staff, or whose collecting is theirs. A delegate reads the household's
   * records as the household does, so both people count; impersonation is
   * the volunteer's view, so only the volunteer does.
   */
  const readerOf = (c: Context<AppEnv>): Reader => readerFor(actorOf(c));

  /** Parse a listing request: every scope is open, and the reader decides which locations it shows. */
  const listingRequest = async (c: Context<AppEnv>) => {
    // The effective person, not the signed-in one: MINE scope means the
    // person being acted for while the switch is on (beeline-oyl).
    const { personId } = c.get("acting");
    const admin = c.get("admin");
    const atlases = await atlasOptions(db);
    const programs = await scopePrograms(db);
    // The atlas this person belongs to, for the scope toggle's middle
    // position: mine, my atlas, everything. Nobody's for a program member
    // or somebody nobody has asked about, and the toggle is then two-way.
    const home = await db
      .selectFrom("person_membership as pm")
      .innerJoin("program as a", "a.entity_id", "pm.program_id")
      // Only a program with states assigned is a listing scope.
      .where(({ exists, selectFrom }) => exists(selectFrom("atlas_region").select("atlas_region.atlas_id").whereRef("atlas_region.atlas_id", "=", "pm.program_id")))
      .where("pm.person_id", "=", personId)
      .select(["a.code", "a.name"])
      .executeTakeFirst();
    // A cookie holding anything but a toggle position (older ones may hold a program) is ignored.
    const remembered = cookies.get(c, SCOPE_COOKIE);
    const parsed = parseListingQuery(new URL(c.req.url).searchParams, {
      atlasCodes: atlases.map((a) => a.code),
      programCodes: programs.map((a) => a.code),
      preferred: remembered && isToggleScope(remembered, home?.code) ? remembered : undefined,
    });
    // Every bulk action so far is staff's (beeline-1kb.23). A pick (taxon_rank) that names no taxon is the text as typed here.
    // A place pick that finds no sample this reader may see is the text as typed here too (beeline-y2ic).
    const query = await withoutUnknownPlace(db, await withoutUnknownTaxon(db, admin ? parsed : { ...parsed, act: "" as const }), readerOf(c));
    // Remember a toggle position only (my records, all, my atlas). A program or another atlas is a filter shown as a
    // pill: it is not stored, and leaves the remembered position alone. A bare /samples keeps the cookie.
    // The scope asked for must be the one in force: an unknown scope parses to a default, which is not a choice.
    if (c.req.query("scope") === query.scope && isToggleScope(query.scope, home?.code)) {
      cookies.set(c, SCOPE_COOKIE, query.scope);
    }
    return { personId, admin, reader: readerOf(c), atlases, programs, query, homeAtlas: home ?? null };
  };

  /** Who is browsing, as the usage counts see it: a role, never a person. */
  const viewer = (c: Context<AppEnv>): Viewer => {
    const acting = c.get("acting");
    return {
      admin: c.get("admin"),
      impersonating: acting.impersonating,
      actingFor: !acting.impersonating && acting.actingFor !== null,
    };
  };

  const csv = (c: Context<AppEnv>, body: string | ReadableStream<Uint8Array>, base: string) =>
    c.body(body, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${exportFilename(base, new Date())}"`,
    });

  app.get("/samples", async (c) => {
    const m = c.get("m");
    const listed = await listingRequest(c);
    const { personId, admin, reader, atlases, programs, homeAtlas } = listed;
    // The page's menus no longer offer the order by flags (samplePageQuery rewrites it to the date order); the usage counter records the sort as asked.
    const query = samplePageQuery(listed.query);
    countListingView(listingAttributes("samples", "page", listed.query, viewer(c)));
    const results = await listSamples(db, query, personId, reader, { hostNames: "common", withLocalityChoices: true, withTableCells: true, withStages: true });
    return c.html(
      await page(
        c,
        m.listings.samples.title,
        <SampleListing
          m={m}
          query={query}
          years={await listingYears(db)}
          currentYear={Number(oregonToday().slice(0, 4))}
          page={results}
          atlases={atlases}
          programs={programs}
          admin={admin}
          homeAtlas={homeAtlas}
          mayEnterTrapSamples={conn !== undefined && !c.get("acting").impersonating && (await mayEnterTrapSamples(conn, c.get("acting").personId, c.get("admin")))}
        />,
      ),
    );
  });

  app.get("/samples.csv", async (c) => {
    const { personId, reader, query } = await listingRequest(c);
    countListingView(listingAttributes("samples", "csv", query, viewer(c)));
    // The whole selection, a page at a time: no cap, no truncation line.
    const hostNames = hostNamesOnce(db);
    const body = csvStream(
      SAMPLE_CSV_HEADER,
      async (limit, offset) =>
        listSamples(db, query, personId, reader, { limit, offset, withTotal: false, hostNames: await hostNames() }),
      sampleCsvRow,
      csvGenerationTiming("samples"),
    );
    return csv(c, body, "beeline-samples");
  });

  // The Excel file for editing samples, one row for each sample of every kind (beeline-kgyd.4.9), staff's alone for
  // now. It takes the samples listing's query as the specimens file takes the specimens listing's. The upload reads
  // at most MAX_SAMPLES_ROWS rows, so the file stops there too, and the note beside the button says so: a file the
  // upload refuses whole would be worse than one that stops short.
  app.get("/samples.xlsx", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const { personId, reader, query } = await listingRequest(c);
    countListingView(listingAttributes("samples", "xlsx", query, viewer(c)));
    const workbook = await samplesWorkbook(db, c.get("m"));
    const rows = (limit: number, offset: number) =>
      listSamples(db, query, personId, reader, {
        limit: Math.max(0, Math.min(limit, MAX_SAMPLES_ROWS - offset)),
        offset,
        withTotal: false,
        hostNames: "common",
      });
    return c.body(xlsxStream("samples", workbook.header, rows, samplesFileRow, csvGenerationTiming("samples"), workbook.options), 200, {
      "content-type": XLSX_CONTENT_TYPE,
      "content-disposition": `attachment; filename="${exportFilename("beeline-samples", new Date(), "xlsx")}"`,
    });
  });

  app.get("/specimens", async (c) => {
    const m = c.get("m");
    const listed = await listingRequest(c);
    const { personId, admin, reader, atlases, programs, homeAtlas } = listed;
    // The page's menus no longer offer the orders by sample number, collector, place, host plant, program,
    // determination name and determiner; specimenPageQuery rewrites each to the date order (the API still takes them).
    // The usage counter below deliberately records the sort as asked (listed.query), not as rewritten.
    const query = specimenPageQuery(listed.query);
    countListingView(listingAttributes("specimens", "page", listed.query, viewer(c)));
    const results = await listSpecimens(db, query, personId, reader, { hostNames: "common", withDeterminations: true, withTableCells: true });
    return c.html(
      await page(
        c,
        m.listings.specimens.title,
        <SpecimenListing
          m={m}
          query={query}
          years={await listingYears(db)}
          currentYear={Number(oregonToday().slice(0, 4))}
          page={results}
          atlases={atlases}
          programs={programs}
          admin={admin}
          homeAtlas={homeAtlas}
          bulkOwner={c.get("session").login}
        />,
      ),
    );
  });

  // The Excel file is the one download of the specimens listing (beeline-kgyd.5):
  // the query, the reader, the paging and the host names are read here.
  const specimenDownload = async (c: Context<AppEnv>, withStaffBlocks = false) => {
    const { personId, reader, query } = await listingRequest(c);
    countListingView(listingAttributes("specimens", "xlsx", query, viewer(c)));
    const hostNames = hostNamesOnce(db);
    return {
      fetch: async (limit: number, offset: number) =>
        listSpecimens(db, query, personId, reader, { limit, offset, withTotal: false, hostNames: await hostNames(), withStaffBlocks }),
      timing: csvGenerationTiming("specimens"),
    };
  };

  // The file to edit and upload back (beeline-kgyd): every cell is text, so a
  // spreadsheet cannot reformat what it holds. A few of the specimen columns;
  // the samples will have a file of their own. Staff's file carries the
  // identification of record (SPECIMENS_LAYOUT). Anyone else's carries their
  // own identification, the name, sex and caste they gave, and nothing of an
  // expert's (VOLUNTEER_LAYOUT; Peter, 2026-11-18), which they upload back as
  // drafts. "Their own" is whoever the drafts would be credited to, the person
  // signed in, as on Identify specimens; while staff look as someone else it
  // is that person's, so the view is theirs.
  app.get("/specimens.xlsx", async (c) => {
    const staff = c.get("admin");
    const { fetch, timing } = await specimenDownload(c, staff);
    // The tabs are read when the file is asked for.
    const workbook = await specimenWorkbook(db, c.get("m"), undefined, staff ? "staff" : "volunteer");
    // The values specimenCsvRow writes for the same headings, a few of its columns. (Staff's file is written by specimensFileCells.)
    const at = workbook.header.map((h) => SPECIMEN_CSV_HEADER.indexOf(h as (typeof SPECIMEN_CSV_HEADER)[number]));
    const acting = c.get("acting");
    const ownOf = acting.impersonating ? acting.personId : c.get("session").personId;
    const versionAt = SPECIMEN_CSV_HEADER.indexOf("specimenVersion");
    const rows = staff
      ? fetch
      : async (limit: number, offset: number) => {
          const listed = await fetch(limit, offset);
          const own = await ownIdentifications(db, ownOf, listed.rows.map((r) => r.specimen_id));
          return { ...listed, rows: listed.rows.map((r) => withOwnIdentification(r, own.get(r.specimen_id))) };
        };
    const toRow = (r: SpecimenRow, page: Page<SpecimenRow>) => {
      // Staff's file: the expert's determination and the volunteer's, side by side (specimensFileCells).
      if (staff) {
        const cells = specimensFileCells(r, page);
        return workbook.header.map((h) => cells.get(h));
      }
      const written = specimenCsvRow(r, page);
      written[versionAt] = ownVersion(r);
      return at.map((i) => written[i]);
    };
    return c.body(xlsxStream("specimens", workbook.header, rows, toRow, timing, workbook.options), 200, {
      "content-type": XLSX_CONTENT_TYPE,
      "content-disposition": `attachment; filename="${exportFilename("beeline-specimens", new Date(), "xlsx")}"`,
    });
  });

  // --- One record (beeline-2c3.34). The listings answer "what is there";
  // these answer everything about one, which is where the determination
  // history — append-only events, not a flattened current name — is finally
  // readable. Everyone reaches every record; what a reader may not see of
  // one is the listings' location rule (beeline-20w3). The ids are digits so that /samples/upload and /specimens/upload,
  // which come later, are not taken for a record. ---

  app.get("/samples/:id{[0-9]+}", async (c) => {
    const m = c.get("m");
    const record = await gatherSample(
      { db, changesPath: samplePaths.log },
      Number(c.req.param("id")),
      c.get("acting").personId,
      readerOf(c),
      parsePage(c.req.query("page")),
    );
    if (record === null) return errorResponse(c, "notFound");
    const { sample, findings, specimens, history } = record;
    const decisions = { hold: record.hold, waivers: record.waivers };
    // What this reader may do about additional specimens (beeline-3vs.10): the button, and Take back and Change.
    const additional = await sampleAdditional(corrective, actorOf(c), sample.sample_id, record.additional);
    // Whose print queue its labels are in, and for staff whether they may put them in their own (beeline-h35m).
    const printQueue = await sampleQueueState(db, sample.sample_id, c.get("session").personId, c.get("admin") && !c.get("acting").impersonating);
    // A locality this person set is theirs to change again (beeline-7i6).
    const ownsLocality =
      sample.locality_override !== null &&
      sample.inat_observation_id !== null &&
      (await standingLocalityAuthor(sampleOverlay, sample.inat_observation_id)) === c.get("session").login;
    // A sample entered in Beeline, still unprinted, is edited from its own
    // form by whoever may enter trap samples (beeline-3vs.2).
    const entered = conn === undefined ? null : await loadTrapSample(conn, sample.sample_id);
    const mayChangeCollectorsHere = await mayChangeCollectorsOf(c, sample.sample_id);
    const trapEditHref =
      entered?.editable && !c.get("acting").impersonating && (await mayEditTrapSample(conn!, sample.sample_id, c.get("acting").personId, c.get("admin")))
        ? `/samples/${sample.sample_id}/trap`
        : undefined;
    // Also for a deletion cut short, which has no entry mark any more and is finished by deleting again.
    const deleteHref =
      conn !== undefined && c.get("admin") && !c.get("acting").impersonating && "number" in (await deletable(conn, sample.sample_id))
        ? `/samples/${sample.sample_id}/delete`
        : undefined;
    return c.html(
      await page(
        c,
        m.record.sample.title(sample.sample_number),
        <SamplePage
          m={m}
          sample={sample}
          findings={findings}
          waivers={decisions.waivers}
          hold={decisions.hold}
          specimens={specimens}
          history={history}
          admin={c.get("admin")}
          ownsLocality={ownsLocality}
          trapEditHref={trapEditHref}
          deleteHref={deleteHref}
          entered={entered !== null}
          enteredPastItsForm={entered !== null && !entered.editable}
          methodChoices={c.get("admin") ? await readMethodCodes(db, { trapOnly: entered !== null }) : []}
          placePending={c.get("admin") && c.req.query("place") === "pending"}
          mayChangeCollectors={mayChangeCollectorsHere}
          collectorsSaved={c.req.query("collectors") === "saved"}
          additional={additional}
          printQueue={printQueue}
          queueMoved={movedFromQuery(c.req.query.bind(c.req))}
          mayQueue={c.get("admin") && !c.get("acting").impersonating}
        />,
      ),
    );
  });

  app.get("/specimens/:id{[0-9]+}", async (c) => {
    const m = c.get("m");
    const record = await gatherSpecimen({ db, changesPath: samplePaths.log }, Number(c.req.param("id")), c.get("acting").personId, readerOf(c));
    if (record === null) return errorResponse(c, "notFound");
    const { specimen, events, findings, labels, reprint, photos } = record;
    // The label prints the coordinates and locality, so a reader from whom
    // the sample's location is withheld gets no picture (record.ts, top).
    // Every label whose run was not canceled is drawn, newest first; a
    // canceled run's label is not one the specimen got (it stays in the table).
    const current = currentLabel(labels);
    const labelPictures: LabelPicture[] = specimen.sample.location_withheld
      ? []
      : await Promise.all(
          labels
            .filter((l) => l.state !== "canceled" && l.texts !== null)
            .map(async (l) => ({
              svg: await renderLabelSvg(l.texts!, m.record.specimen.labels.picture(labelTextsInOrder(l.texts!).filter((t) => t !== "").join(", "))),
              label: l,
              printed: l.printed_at !== null,
              current: l === current,
            })),
        );
    const title =
      specimen.field_number === null
        ? m.record.specimen.titleUnnumbered(specimen.specimen_number, specimen.sample.sample_number)
        : m.record.specimen.title(specimen.field_number);
    return c.html(
      await page(
        c,
        title,
        <SpecimenPage m={m} specimen={specimen} events={events} findings={findings}
          labels={labels} labelPictures={labelPictures} reprint={reprint} photos={photos} admin={c.get("admin")} />,
      ),
    );
  });

  // Non-iNat samples are fixed here, not upstream (beeline-2c3.8). The gate
  // is in the query: your sample, and no observation to send you to.
  // Trap samples entered in Beeline (beeline-3vs.2): staff, and anyone who
  // has collected a trap sample, which reads the effective person, so a
  // delegate reaches it for the person they act for. The writes go on the
  // print connection behind the print runs' lock, since an edit must not land
  // between a freeze reading a sample and composing its labels; the history
  // credits whoever typed it.
  const trapFormFrom = (body: Record<string, string | File | (string | File)[]>): TrapSampleForm => {
    const one = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
    const many = body["collector"];
    const collectors = (Array.isArray(many) ? many : [many]).filter((v): v is string => typeof v === "string");
    return {
      sample_number: one("sample_number"),
      collectors,
      date_start: one("date_start"),
      date_end: one("date_end"),
      method: one("method"),
      trap_count: one("trap_count"),
      specimen_count: one("specimen_count"),
      latitude: one("latitude"),
      longitude: one("longitude"),
      uncertainty: one("uncertainty"),
      country: one("country"),
      state_province: one("state_province"),
      county: one("county"),
      locality: one("locality"),
      program: one("program"),
    };
  };
  // Entering a new sample asks whether this person may enter trap samples;
  // editing one asks only whether they may edit that sample (mayEditTrapSample
  // in the routes), so an enterer who no longer traps can still fix their own.
  const trapGate = async (c: Context<AppEnv>, writing: boolean, entering = true): Promise<Response | null> => {
    const m = c.get("m");
    if (writing && c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (conn === undefined || printWriter === undefined) return c.text("This instance cannot enter samples.", 503);
    if (entering && !(await mayEnterTrapSamples(conn, c.get("acting").personId, c.get("admin")))) {
      return errorResponse(c, "notFound", { heading: m.trapSample.notAllowedHeading, message: m.trapSample.notAllowed });
    }
    return null;
  };
  // Whether a typed date is in a settled season (schema/102), for the note staff are shown.
  const dateIsSettled = async (day: string): Promise<boolean> => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    const found = await sql<{ settled: boolean }>`SELECT CAST(${day} AS DATE) < active_since AS settled FROM season`.execute(db).catch(() => null);
    return found?.rows[0]?.settled === true;
  };
  // Staff saving a trap sample release a settled season's labels with it (src/trap-sample.ts), as setSpecimenCount does.
  const staffRelease = (c: Context<AppEnv>) => (c.get("admin") ? { personId: c.get("session").personId } : undefined);
  const trapPage = async (c: Context<AppEnv>, title: string, form: TrapSampleForm, problems: FieldProblems, action: string, sampleId?: number) =>
    page(
      c,
      title,
      <TrapSampleFormPage
        m={c.get("m")}
        form={form}
        problems={problems}
        collectorNames={await collectorChoices(conn!)}
        methods={await methodCodes(conn!, { trapOnly: true })}
        programs={await programChoices(conn!)}
        action={action}
        sampleId={sampleId}
        // A new sample's form shows staff the note from the start, worded for either season,
        // since its dates are blank until they type them; an edit shows it on settled dates.
        releasesLabels={c.get("admin") && (sampleId === undefined || (await dateIsSettled(form.date_start)))}
      />,
    );
  const recordTrapChange = (c: Context<AppEnv>, sampleId: number, made: { created?: boolean } = {}) =>
    // Credited to whoever typed it, not the person they act for, as every other correction is (`actorOf`).
    recordTrapSampleChange(corrective, c.get("session").login, sampleId, { ...made, authorPersonId: c.get("session").personId });

  app.get("/trap-samples/new", async (c) => {
    const refused = await trapGate(c, false);
    if (refused !== null) return refused;
    const blank: TrapSampleForm = {
      sample_number: await nextSampleNumber(conn!),
      collectors: [],
      date_start: "",
      date_end: "",
      method: "",
      trap_count: "",
      specimen_count: "0",
      latitude: "",
      longitude: "",
      uncertainty: "",
      country: "USA",
      state_province: "OR",
      county: "",
      locality: "",
      // Blank until this person has entered a sample, then the program of the last one (beeline-3vs.12).
      program: await lastEnteredProgram(conn!, c.get("session").personId),
    };
    return c.html(await trapPage(c, c.get("m").trapSample.newTitle, blank, {}, "/trap-samples/new"));
  });

  app.post("/trap-samples/new", async (c) => {
    const refused = await trapGate(c, true);
    if (refused !== null) return refused;
    const form = trapFormFrom(await c.req.parseBody({ all: true }));
    const checked = await checkTrapSample(conn!, form, null, { staff: c.get("admin"), today: uploadToday?.() ?? oregonToday() });
    if ("problems" in checked) {
      return c.html(await trapPage(c, c.get("m").trapSample.newTitle, form, checked.problems, "/trap-samples/new"), 400);
    }
    const id = await createTrapSample(printWriter!, checked.sample, c.get("session").personId, undefined, { staff: staffRelease(c) });
    // Somebody else saved this number since the form was checked.
    if (id === "taken") {
      const problems = { sample_number: await numberClashSentence(printWriter!, checked.sample, null) };
      return c.html(await trapPage(c, c.get("m").trapSample.newTitle, form, problems, "/trap-samples/new"), 409);
    }
    // Entered in its history as arriving, under whoever entered it.
    // In the sample's own queue, taken at once: the entry may wait behind a
    // pass already running, and an edit made meanwhile would otherwise be
    // read by this pass and entered under whoever made the sample.
    await onSample(id, () => recordTrapChange(c, id, { created: true }));
    return c.redirect(`/samples/${id}`);
  });

  app.get("/samples/:id/trap", async (c) => {
    const refused = await trapGate(c, false, false);
    if (refused !== null) return refused;
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    const current = await loadTrapSample(conn!, id);
    if (current === null || !(await mayEditTrapSample(conn!, id, c.get("acting").personId, c.get("admin")))) {
      return errorResponse(c, "notFound");
    }
    if (!current.editable) return errorResponse(c, "notFound", { heading: m.trapSample.notEditableHeading, message: m.trapSample.notEditable });
    return c.html(await trapPage(c, m.trapSample.editTitle, current, {}, `/samples/${id}/trap`, id));
  });

  app.post("/samples/:id/trap", async (c) => {
    const refused = await trapGate(c, true, false);
    if (refused !== null) return refused;
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    if ((await loadTrapSample(conn!, id)) === null || !(await mayEditTrapSample(conn!, id, c.get("acting").personId, c.get("admin")))) {
      return errorResponse(c, "notFound");
    }
    const form = trapFormFrom(await c.req.parseBody({ all: true }));
    const checked = await checkTrapSample(conn!, form, id, { staff: c.get("admin"), today: uploadToday?.() ?? oregonToday() });
    if ("problems" in checked) {
      return c.html(await trapPage(c, m.trapSample.editTitle, form, checked.problems, `/samples/${id}/trap`, id), 400);
    }
    // One turn of the sample's queue for the write and its history entry, as
    // every other correction to a sample takes (src/app/sample-queue.ts): the
    // place editor writes a trap sample's locality too, and without a turn
    // here one author's history entry could record the other's value.
    const updated = await onSample(id, async () => {
      const outcome = await updateTrapSample(printWriter!, id, checked.sample, staffRelease(c), c.get("session").personId);
      if (outcome !== "printed" && outcome !== "taken") await recordTrapChange(c, id);
      return outcome;
    });
    if (updated === "printed") {
      return errorResponse(c, "notFound", { heading: m.trapSample.notEditableHeading, message: m.trapSample.notEditable });
    }
    if (updated === "taken") {
      const problems = { sample_number: await numberClashSentence(printWriter!, checked.sample, id) };
      return c.html(await trapPage(c, m.trapSample.editTitle, form, problems, `/samples/${id}/trap`, id), 409);
    }
    return c.redirect(`/samples/${id}`);
  });

  // Deleting a trap sample entered in Beeline (beeline-kgyd.4.10), by staff, for a sample nothing has been done with:
  // never printed, in no print run, no specimens. A page that says what goes, then a form that does it, in the
  // sample's turn of its queue and behind the print runs' lock. The change log cannot say a sample is gone (a sample
  // that falls silent is recorded as nothing, ADR 0007), so the deletion is recorded in `sample_deletion` (schema/048) and said in the server's log.
  // Also the gate of the delete of the samples an upload made: staff, not while viewing as somebody else, on an instance that can write samples.
  const deleteGate = (c: Context<AppEnv>, writing: boolean): Response | Promise<Response> | null => {
    const m = c.get("m");
    if (writing && c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return errorResponse(c, "notFound");
    if (conn === undefined || printWriter === undefined) return c.text("This instance cannot delete samples.", 503);
    return null;
  };
  app.get("/samples/:id{[0-9]+}/delete", async (c) => {
    const refused = deleteGate(c, false);
    if (refused !== null) return refused;
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    const found = await deletable(conn!, id);
    if ("refused" in found && (found.refused === "not_found")) return errorResponse(c, "notFound");
    const number = "number" in found ? found.number : ((await db.selectFrom("sample").select("sample_number").where("entity_id", "=", id).executeTakeFirst())?.sample_number ?? "");
    return c.html(
      await page(
        c,
        m.trapSample.delete.title(number),
        <TrapSampleDelete m={m} sampleId={id} sampleNumber={number} refusal={"refused" in found ? (m.trapSample.delete.refused[found.refused] ?? found.refused) : null} />,
      ),
    );
  });
  app.post("/samples/:id{[0-9]+}/delete", async (c) => {
    const refused = deleteGate(c, true);
    if (refused !== null) return refused;
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    const result = await onSample(id, () => deleteTrapSample(printWriter!, id, c.get("session").personId));
    if ("refused" in result) {
      if (result.refused === "not_found") return errorResponse(c, "notFound");
      const number = (await db.selectFrom("sample").select("sample_number").where("entity_id", "=", id).executeTakeFirst())?.sample_number ?? "";
      return c.html(
        await page(c, m.trapSample.delete.title(number), <TrapSampleDelete m={m} sampleId={id} sampleNumber={number} refusal={m.trapSample.delete.refused[result.refused] ?? result.refused} />),
        409,
      );
    }
    console.log(`trap sample ${result.deleted} (id ${id}) deleted by ${c.get("session").login}`);
    return c.redirect("/samples");
  });

  app.get("/samples/:id/edit", async (c) => {
    const m = c.get("m");
    // Acting for someone is reach to act, not only to look: the collector
    // gate reads the effective person (beeline-oyl).
    const sample = await loadEditableSample(db, Number(c.req.param("id")), c.get("acting").personId);
    if (sample === undefined) return errorResponse(c, "notFound", { heading: m.sampleEdit.notEditableHeading, message: m.sampleEdit.notEditable });
    return c.html(await page(c, m.sampleEdit.title, <SampleEditForm m={m} sample={sample} methods={await readMethodCodes(db)} />));
  });

  // One at a time for the sample: its corrections and the change log
  // (src/app/sample-queue.ts).
  app.post("/samples/:id/edit", async (c) => {
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    // Read once the refusals that do not depend on the form have passed.
    const form = async () => {
      const body = await c.req.parseBody();
      // Absent fields stay untouched (applySampleEdit's contract); only strings pass.
      const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : undefined);
      const names = ["locality", "country", "state_province", "county", "protocol"] as const;
      const values = Object.fromEntries(names.map((name) => [name, field(name)]).filter(([, v]) => v !== undefined));
      const bases = Object.fromEntries(names.map((name) => [name, field(`base:${name}`)]).filter(([, v]) => v !== undefined));
      return { values, bases, note: field("note"), unlistedMethodProblem: unlistedMethodFor(m) };
    };
    const result = await editSample(corrective, actorOf(c), id, form);
    if (result.ok) return c.redirect("/");
    switch (result.refusal) {
      case "invalid":
        return c.text(result.problem, 400);
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_editable":
        return errorResponse(c, "notFound", { heading: m.sampleEdit.notEditableHeading, message: m.sampleEdit.notEditable });
      case "no_staging":
        return c.text(m.sampleEdit.noStagingRows, 409);
      case "county_follows_district":
        return c.text(m.record.sample.countyFollowsDistrict, 409);
      case "not_applied":
        return c.text(m.sampleEdit.notApplied, 409);
      default:
        return unreachable(result);
    }
  });

  // A collector makes the locality Beeline names from the coordinates the
  // sample's own in one click (beeline-7i6). The pages offer it in the place
  // editor now, which posts to /place below; this route stays for API callers.
  // The write is the staff locality's, credited to whoever clicked. Taking
  // it back is the place editor's (below), by choosing iNaturalist's name. Open to
  // the sample's collectors, through whoever they act for, and to staff;
  // refused while impersonating, and on a printed sample, whose locality no
  // longer changes. The value comes from the store, never from the form:
  // the form's copy of the name only proves the reader saw what is adopted.
  app.post("/samples/:id/suggested-locality", async (c) => {
    const m = c.get("m");
    const t = m.suggestedLocality;
    const id = Number(c.req.param("id"));
    let body: Record<string, unknown> = {};
    const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
    const result = await adoptLocality(corrective, actorOf(c), id, async () => {
      body = await c.req.parseBody();
      return { locality: field("locality"), reasonFor: localityReasonFor(m) };
    });
    if (result.ok) return c.redirect(sampleHref(id));
    switch (result.refusal) {
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_found":
        return errorResponse(c, "notFound");
      case "printed":
        return c.text(t.printed, 409);
      case "set_by_other":
        return c.text(t.setByOther, 403);
      case "changed":
        return c.text(t.changed, 409);
      case "invalid":
        return c.text(result.problem, 400);
      case "no_staging":
        return c.text(m.sampleEdit.noStagingRows, 409);
      case "not_applied":
        return c.text(m.sampleEdit.notApplied, 409);
      case "unresolved":
        return c.text(result.reason, 409);
      default:
        return unreachable(result);
    }
  });

  // The place editor, on the samples listing's Place cell and the sample
  // page's Place row (beeline-7ywr, beeline-8w8n): one combobox, one
  // `locality` field, and what the name is decides what is written, so the
  // form needs no second field to say so. Empty, or the name the observation
  // itself yields, follows iNaturalist again; one of the names offered for
  // the point is adopted;
  // the sample's own locality changes nothing; any other name is written in,
  // which is staff's alone. Staff may change any sample, a collector their
  // own, a collector never over a locality somebody else set, and nobody a
  // printed sample. `back` that is not the listing, a sample's page or the
  // front page goes to the listing itself, so the field cannot send anyone elsewhere.
  // One at a time for the sample: its corrections, where it has no
  // observation, and the change log (src/app/sample-queue.ts).
  app.post("/samples/:id/place", async (c) => {
    const m = c.get("m");
    const t = m.suggestedLocality;
    const id = Number(c.req.param("id"));
    let body: Record<string, unknown> = {};
    const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
    const result = await setPlace(corrective, actorOf(c), id, async () => {
      body = await c.req.parseBody();
      return { locality: field("locality"), reasonFor: localityReasonFor(m) };
    });
    // Back to the listing, the sample's own page or the front page, whichever it came from.
    const backRaw = field("back");
    const back = /^(\/samples(\/\d+)?|\/)(\?|$)/.test(backRaw) ? backRaw : "/samples";
    if (result.ok) return c.redirect(back);
    switch (result.refusal) {
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_found":
        return errorResponse(c, "notFound");
      case "printed":
        return c.text(t.printed, 409);
      case "not_yours":
        return c.text(t.notYours, 403);
      case "set_by_other":
        return c.text(t.setByOther, 403);
      case "only_offered":
        return c.text(m.listings.samples.placeEdit.onlyOffered, 403);
      case "invalid":
        return c.text(result.problem, 400);
      case "no_staging":
        return c.text(m.sampleEdit.noStagingRows, 409);
      case "not_applied":
        return c.text(m.sampleEdit.notApplied, 409);
      case "unresolved":
        return c.text(result.reason, 409);
      default:
        return unreachable(result);
    }
  });

  // How and when a sample was collected: its method's words, the day
  // collecting ended (beeline-p8y1) and the day it started (beeline-0wbq,
  // beeline-qu2c). Staff only, refused while impersonating; for a sample from
  // the old Beeline, whose records the correction names, a trap sample entered
  // in Beeline past its own form, or one with an iNaturalist observation.
  app.post("/samples/:id/method", async (c) => {
    const m = c.get("m");
    const t = m.record.sample.methodEdit;
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const session = c.get("session");
    const sample = await loadSample(db, Number(c.req.param("id")), c.get("acting").personId, STAFF_READER);
    if (sample === null) return errorResponse(c, "notFound");
    const body = await c.req.parseBody();
    const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
    const base = (name: string) => (typeof body[`base:${name}`] === "string" ? (body[`base:${name}`] as string) : undefined);
    const note = field("note").trim();
    // The save and its entry in the change log, one at a time for the sample: a correction like the rest.
    const result = await setMethod(corrective, actorOf(c), sample.sample_id, {
      bases: { protocol: base("protocol"), dateEnd: base("date_end"), dateStart: base("date_start") },
      protocol: field("protocol"),
      dateEnd: field("date_end"),
      // Absent where the form did not carry it; then it is not touched.
      ...(typeof body.date_start === "string" ? { dateStart: body.date_start } : {}),
      note,
      today: new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date()),
      problemFor: methodProblemFor(m),
    });
    if (!result.ok) {
      switch (result.refusal) {
        case "invalid":
          return c.text(result.problem, 400);
        case "no_old_records":
          return c.text(t.noOldRecords, 409);
        case "conflict":
          return c.text(t.conflict, 409);
        case "not_applied":
          return c.text(c.get("m").sampleEdit.notApplied, 409);
        case "in_print_run":
          return c.text(t.inPrintRun, 409);
        case "number_taken":
          return c.text(t.numberTaken(result.number), 409);
        case "impersonating":
          return c.text(m.errors.readOnlyImpersonating, 403);
        case "not_admin":
          return c.text("Admins only.", 403);
        case "not_found":
          return errorResponse(c, "notFound");
        default:
          return unreachable(result);
      }
    }
    return c.redirect(sampleHref(sample.sample_id));
  });

  // How many traps a trap sample had (beeline-kgyd.4.1): staff only, on any
  // trap sample, kept in sample_method.trap_count.
  app.post("/samples/:id/trap-count", async (c) => {
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    const result = await setTrapCount(corrective, actorOf(c), id, async () => {
      const body = await c.req.parseBody();
      const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
      return { count: field("count"), note: field("note"), problemFor: trapCountProblemFor(m) };
    });
    if (result.ok) return c.redirect(sampleHref(id));
    switch (result.refusal) {
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_admin":
        return c.text("Admins only.", 403);
      case "not_found":
        return errorResponse(c, "notFound");
      case "busy":
        return c.text(m.record.sample.staffCoordinates.busy, 409);
      case "invalid":
        return c.text(result.problem, 400);
      default:
        return unreachable(result);
    }
  });

  // Labels for additional specimens of a trap sample (beeline-3vs.10), from
  // the sample page: anyone who may enter trap samples asks, or changes an
  // open request (`replaces`), or takes one back. The rules are in
  // src/app/additional-specimens.ts and src/additional-specimens.ts.
  const additionalAnswer = (c: Context<AppEnv>, result: AdditionalAnswer, sampleId: number | null) => {
    const m = c.get("m");
    if (result.ok) return c.redirect(sampleHref(result.sample_id));
    const status = result.refusal === "impersonating" || result.refusal === "may_not_enter" ? 403 : result.refusal === "not_found" ? 404 : result.refusal === "invalid" ? 400 : 409;
    if (result.refusal === "not_found" && sampleId === null) return errorResponse(c, "notFound");
    return c.text(additionalRefusalText(m, result), status);
  };
  app.post("/samples/:id/additional-specimens", async (c) => {
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return errorResponse(c, "notFound");
    const body = await c.req.parseBody();
    const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
    const replaces = field("replaces").trim();
    const result = await askForAdditionalSpecimens(corrective, actorOf(c), id, {
      quantity: field("quantity"),
      seen: field("seen"),
      // A change form without a note field keeps the request's note.
      note: typeof body.note === "string" ? body.note : replaces === "" ? "" : null,
      problemFor: additionalProblemFor(m),
      ...(replaces === "" ? {} : { replaces: /^\d{1,10}$/.test(replaces) ? Number(replaces) : -1 }),
    });
    return additionalAnswer(c, result, id);
  });
  app.post("/additional-specimens/:id/withdraw", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return errorResponse(c, "notFound");
    return additionalAnswer(c, await withdrawAdditionalRequest(corrective, actorOf(c), id), null);
  });

  // Staff changing who collected a sample (beeline-v0j), from the Change link
  // on its page. Checking the change runs the correction as a dry run and
  // shows the answer; the confirm button sends the same list again to save it,
  // as the API's collectors endpoint does (src/app/sample-corrections.ts).
  const collectorsPage = async (c: Context<AppEnv>, id: number, names: readonly string[], note: string, answer: CollectorsAnswer | null, status: 200 | 400 | 409 = 200) => {
    const m = c.get("m");
    const number = (await db.selectFrom("sample").select("sample_number").where("entity_id", "=", id).executeTakeFirst())?.sample_number;
    if (number === undefined) return errorResponse(c, "notFound");
    return c.html(
      await page(
        c,
        m.collectorsEdit.title(number),
        <CollectorsEditPage m={m} sampleId={id} sampleNumber={number} names={names} note={note} choices={await collectorChoices(conn!)} answer={answer} />,
      ),
      status,
    );
  };
  // Whether the signed-in person may change this sample's collectors: staff, the sample's first
  // collector, or whoever acts for them (beeline-phiy). Never while viewing as someone else.
  // The one check for the page, its save and the Change link on the sample page.
  const mayChangeCollectorsOf = async (c: Context<AppEnv>, sampleId: number): Promise<boolean> => {
    if (c.get("acting").impersonating) return false;
    if (c.get("admin")) return true;
    return conn !== undefined && (await mayChangeCollectors(conn, sampleId, c.get("session").personId));
  };
  const collectorsGate = async (c: Context<AppEnv>, writing: boolean, sampleId: number): Promise<Response | null> => {
    const m = c.get("m");
    if (writing && c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!(await mayChangeCollectorsOf(c, sampleId))) return errorResponse(c, "notFound");
    if (conn === undefined) return c.text("This instance cannot change collectors.", 503);
    return null;
  };
  app.get("/samples/:id{[0-9]+}/collectors", async (c) => {
    const id = Number(c.req.param("id"));
    const refused = await collectorsGate(c, false, id);
    if (refused !== null) return refused;
    const found = await conn!.runAndReadAll(
      `SELECT p.display_name FROM sample_collector sc JOIN person p ON p.entity_id = sc.person_id WHERE sc.sample_id = $1 ORDER BY sc.position`,
      [id] as never,
    );
    return collectorsPage(c, id, found.getRowObjectsJS().map((r) => String(r.display_name)), "", null);
  });
  app.post("/samples/:id{[0-9]+}/collectors", async (c) => {
    const id = Number(c.req.param("id"));
    const refused = await collectorsGate(c, true, id);
    if (refused !== null) return refused;
    const m = c.get("m");
    const t = m.collectorsEdit.refused;
    const body = await c.req.parseBody({ all: true });
    const listed = body["collector"];
    const names = (Array.isArray(listed) ? listed : listed === undefined ? [] : [listed]).filter((n): n is string => typeof n === "string").slice(0, 20);
    const note = typeof body["note"] === "string" ? (body["note"] as string) : "";
    const confirmed = body["confirm"] === "1";
    // The collectors the preview was worked out from, in order. Blank when the
    // sample had none, so a hidden field is sent only for the ones it had.
    const wasListed = body["was"];
    const was = (Array.isArray(wasListed) ? wasListed : wasListed === undefined ? [] : [wasListed]).filter((n): n is string => typeof n === "string");
    const expectedBefore = confirmed ? was.map(Number) : undefined;
    if (expectedBefore?.some((n) => !Number.isInteger(n))) return collectorsPage(c, id, names, note, { kind: "refused", reason: t.changed }, 409);
    const result = await setCollectors(corrective, actorOf(c), id, { collectors: names, note, dryRun: !confirmed, expectedBefore });
    if (!result.ok) {
      const refusedWith = (reason: string, status: 400 | 409 = 409) => collectorsPage(c, id, names, note, { kind: "refused", reason }, status);
      switch (result.refusal) {
        case "impersonating":
          return c.text(m.errors.readOnlyImpersonating, 403);
        case "not_admin":
          return errorResponse(c, "notFound");
        case "not_found":
          return errorResponse(c, "notFound");
        case "busy":
          return refusedWith(t.busy);
        case "in_print_run":
          return refusedWith(t.in_print_run);
        case "conflict":
          return refusedWith(t.changed);
        case "not_applied":
          return refusedWith(t.not_applied);
        case "number_taken":
          return refusedWith(t.number_taken);
        case "observation_tied":
          return refusedWith(t.observation_tied);
        case "unavailable":
          return refusedWith(t.unavailable);
        case "invalid":
          return refusedWith(t.invalid(result.problem), 400);
        default:
          return unreachable(result);
      }
    }
    if (result.outcome === "saved") {
      console.log(`collectors of sample ${id} changed by ${c.get("session").login}`);
      return c.redirect(`${sampleHref(id)}?collectors=saved`);
    }
    if (result.outcome === "unchanged") return collectorsPage(c, id, names, note, { kind: "unchanged" });
    return collectorsPage(c, id, names, note, {
      kind: "plan",
      names: result.collectors.map((x) => x.name),
      ids: result.collectors.map((x) => x.person_id),
      warnings: result.warnings,
      nobodySignsIn: await nobodyCanSignIn(conn!, result.collectors.map((x) => x.person_id)),
      before: result.collectors_before,
    });
  });

  // Staff release a settled season's sample for printing, or take the release
  // back (beeline-3vs.7); the page sends `withdraw` for the second.
  app.post("/samples/:id/release-labels", async (c) => {
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    const result = await releaseLabels(corrective, actorOf(c), id, async () => {
      const body = await c.req.parseBody();
      const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
      return { note: field("note"), withdraw: field("withdraw") !== "" };
    });
    if (result.ok) return c.redirect(sampleHref(id));
    switch (result.refusal) {
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_admin":
        return c.text("Admins only.", 403);
      case "not_found":
        return errorResponse(c, "notFound");
      case "busy":
        return c.text(m.record.sample.printRelease.busy, 409);
      case "labels_in_run":
        return c.text(m.record.sample.printRelease.labelsInRun, 409);
      case "count_follows_observation":
        return c.text(m.record.sample.printRelease.countFollowsObservation, 409);
      default:
        return unreachable(result);
    }
  });

  // The coordinates, on the same terms (beeline-942). The one case a
  // volunteer cannot fix upstream at all is an obscured observation with no
  // trust, which yields no coordinates and cannot print; this is where staff
  // put the true point in.
  app.post("/samples/:id/coordinates", async (c) => {
    const m = c.get("m");
    const id = Number(c.req.param("id"));
    const result = await setCoordinates(corrective, actorOf(c), id, async () => {
      const body = await c.req.parseBody();
      const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
      return {
        latitude: field("latitude"),
        longitude: field("longitude"),
        uncertainty: field("uncertainty"),
        remove: field("remove") !== "",
        note: field("note"),
      };
    });
    if (result.ok) return c.redirect(`/samples/${id}${result.settled ? "" : "?place=pending"}`);
    switch (result.refusal) {
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_admin":
        return c.text("Admins only.", 403);
      case "not_found":
        return errorResponse(c, "notFound");
      case "no_observation":
        return c.text(m.record.sample.staffCoordinates.noObservation, 409);
      case "in_print_run":
        return c.text(m.record.sample.staffCoordinates.inPrintRun, 409);
      case "busy":
        return c.text(m.record.sample.staffCoordinates.busy, 409);
      case "invalid":
        return c.text(result.problem, 400);
      case "unresolved":
        return c.text(result.reason, 409);
      default:
        return unreachable(result);
    }
  });

  // Staff set the sample's floral host, or go back to following iNaturalist
  // (beeline-hlay). The taxon is read from iNaturalist as this is submitted.
  app.post("/samples/:id/host", async (c) => {
    const m = c.get("m");
    const t = m.record.sample.staffHost;
    const id = Number(c.req.param("id"));
    let result: Awaited<ReturnType<typeof setHost>>;
    try {
      result = await setHost(corrective, actorOf(c), id, async () => {
        const body = await c.req.parseBody();
        const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
        return {
          taxon: field("taxon"),
          none: field("none") !== "",
          remove: field("remove") !== "",
          note: field("note"),
          problemFor: hostProblemFor(m),
        };
      });
    } catch (err) {
      // The file row was written and applying it lost a write conflict: the API's answer for this (recorded_not_applied).
      if (isWriteConflict(err)) return c.text(t.notApplied, 409);
      throw err;
    }
    if (result.ok) return c.redirect(sampleHref(id));
    switch (result.refusal) {
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_admin":
        return c.text("Admins only.", 403);
      case "not_found":
        return errorResponse(c, "notFound");
      case "unavailable":
        return c.text(t.unavailable, 503);
      case "no_host_key":
        return c.text(t.noKey, 409);
      case "busy":
        return c.text(t.busy, 409);
      case "inat_unreachable":
        return c.text(t.unreachable, 503);
      case "invalid":
        return c.text(result.problem, 400);
      case "unresolved":
        return c.text(result.reason, 409);
      default:
        return unreachable(result);
    }
  });

  // Staff take the observation's location for a sample Beeline printed,
  // after the collector moved the pin on iNaturalist (beeline-1kb.17.1,
  // GitHub #298): the point, and the country, state and county with it.
  // Then what the nightly would do for the moved point, at once, because a
  // reprint is the next thing staff do and would otherwise print the old
  // point's elevation.
  app.post("/samples/:id/take-observation-location", async (c) => {
    const m = c.get("m");
    const t = m.record.sample.takeObservationLocation;
    const id = Number(c.req.param("id"));
    const result = await takeLocation(corrective, actorOf(c), id, async () => {
      const body = await c.req.parseBody();
      return { note: typeof body.note === "string" ? body.note : "", defaultReason: takeLocationDefaultReason(m) };
    });
    if (result.ok) return c.redirect(`/samples/${id}${result.settled ? "" : "?place=pending"}`);
    switch (result.refusal) {
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_admin":
        return c.text("Admins only.", 403);
      case "unavailable":
        return c.text(t.unavailable, 503);
      case "not_found":
        return errorResponse(c, "notFound");
      case "busy":
        return c.text(m.record.sample.staffCoordinates.busy, 409);
      case "invalid":
        return c.text(result.problem, 400);
      case "unresolved":
        return c.text(result.reason, 409);
      case "not_moved":
        return c.text(t.notMoved, 409);
      case "in_print_run":
        return c.text(m.record.sample.staffCoordinates.inPrintRun, 409);
      default:
        return unreachable(result);
    }
  });

  // Staff hold a sample back from printing, or waive a blocking flag they
  // judge fine (beeline-plu, beeline-1kb.9). The locality form's terms:
  // admin-gated, refused while impersonating, kept in the sample overlay and
  // applied at once, and recorded in the sample's history under whoever did it.
  const qcResponse = (c: Context<AppEnv>, id: number, result: Awaited<ReturnType<typeof holdSample>>) => {
    const m = c.get("m");
    if (result.ok) return c.redirect(`/samples/${id}`);
    switch (result.refusal) {
      case "impersonating":
        return c.text(m.errors.readOnlyImpersonating, 403);
      case "not_admin":
        return c.text("Admins only.", 403);
      case "unavailable":
        return c.text("This instance cannot record staff decisions.", 503);
      case "not_found":
        return errorResponse(c, "notFound");
      case "invalid":
        return c.text(result.problem, 400);
      case "no_observation":
        return c.text(m.record.sample.qcDecisions.noObservation, 409);
      case "unresolved":
        return c.text(result.reason, 409);
      default:
        return unreachable(result);
    }
  };

  app.post("/samples/:id/hold", async (c) => {
    const id = Number(c.req.param("id"));
    const result = await holdSample(corrective, actorOf(c), id, async () => {
      const body = await c.req.parseBody();
      const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
      return { lift: field("lift") !== "", note: field("note") };
    });
    return qcResponse(c, id, result);
  });

  app.post("/samples/:id/waiver", async (c) => {
    const id = Number(c.req.param("id"));
    const result = await waiveFlag(corrective, actorOf(c), id, async () => {
      const body = await c.req.parseBody();
      const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string) : "");
      return { rule: field("rule"), remove: field("remove") !== "", note: field("note") };
    });
    return qcResponse(c, id, result);
  });

  // The glossary is volunteer-facing: in the nav for everyone, and the one
  // page whose entire content is message-catalog copy.
  app.get("/glossary", async (c) => {
    const m = c.get("m");
    return c.html(await page(c, m.glossary.title, <Glossary m={m} />));
  });

  // The program calendar (beeline-2zej.1.12): Google's embed in a frame, for
  // everyone signed in. security-headers.ts lets this path alone frame it.
  app.get("/calendar", async (c) => {
    const m = c.get("m");
    return c.html(await page(c, m.calendar.title, <Calendar m={m} />));
  });

  // The process, step by step, for volunteers (beeline-kgwd): catalog copy
  // throughout, like the glossary, and in the menu for everyone.
  app.get("/how-it-works", async (c) => {
    const m = c.get("m");
    return c.html(await page(c, m.howItWorks.title, <HowItWorks m={m} />));
  });

  // Nomenclature's Animals tab (beeline-45v.5; Taxonomy at /taxonomy until
  // beeline-j5x1). Read by everyone, like the glossary: it
  // shows names and totals, and of records only the reader's own (a name's
  // page lists them, beeline-nstp); its links into records land on a listing
  // that applies its own scope. A name
  // is addressed by rank and name, the tree's own key, because an entity_id
  // is redrawn by every rebuild. Curation, when it comes, gets its own gate.
  app.get(NOMENCLATURE, async (c) => {
    const m = c.get("m");
    const query = parseTaxonomyQuery(new URL(c.req.url).searchParams);
    const summary = await taxonomySummary(db);
    const list = isFiltering(query) ? await searchTaxa(db, query) : null;
    const start = list === null ? await browseStart(db) : null;
    return c.html(
      await page(c, m.taxonomy.title, <TaxonomyIndex m={m} query={query} summary={summary} list={list} start={start} admin={c.get("admin")} />),
    );
  });

  // The whole tree as a file (beeline-7dve), read by everyone like the page:
  // names and totals, nobody's records.
  app.get(`${NOMENCLATURE}.csv`, async (c) => csv(c, await taxonomyCsv(db), "beeline-taxonomy"));

  // The Plants tab (beeline-dha8.1): a single segment, so it is never taken
  // for a rank and name. Read by everyone, like the Animals tab.
  app.get(PLANTS_TAB, async (c) => {
    const m = c.get("m");
    const query = parsePlantsQuery(new URL(c.req.url).searchParams);
    const list = await listPlants(db, query);
    return c.html(await page(c, m.taxonomy.title, <PlantsIndex m={m} query={query} list={list} />));
  });

  app.get(`${NOMENCLATURE}/:rank/:name`, async (c) => {
    const m = c.get("m");
    const node = await loadTaxon(db, c.req.param("rank"), c.req.param("name"));
    if (node === null) return errorResponse(c, "notFound", { message: m.taxonomy.notFound });
    // The reader's own specimens of it (beeline-nstp): the one part of the
    // page that is anybody's records, and only ever the reader's.
    const collected = await collectedOf(db, c.get("acting").personId, node.entity_id);
    return c.html(await page(c, node.scientific_name, <TaxonPage m={m} node={node} admin={c.get("admin")} collected={collected} />));
  });

  // The page was Taxonomy at /taxonomy until beeline-j5x1: links in emails,
  // bookmarks and the old pages' CSV keep working. The path is rewritten as
  // it came, still encoded, and the query string goes with it.
  for (const old of ["/taxonomy", "/taxonomy.csv", "/taxonomy/:rank/:name"]) {
    app.get(old, (c) => {
      const url = new URL(c.req.url);
      return c.redirect(`${NOMENCLATURE}${url.pathname.slice("/taxonomy".length)}${url.search}`, 301);
    });
  }

  // The programs (beeline-rrit). Read by everyone, like the taxonomy: totals,
  // the program's own leads and the address it gives for questions, and
  // nobody's records; the links into the listings and the roster are drawn
  // for staff only. Addressed by code, which a rebuild does not redraw.
  app.get("/programs", async (c) => {
    const m = c.get("m");
    return c.html(await page(c, m.programs.title, <ProgramIndex m={m} programs={await listPrograms(db)} admin={c.get("admin")} />));
  });

  // The areas, as three pages (beeline-9jd4). Staff only: their counts are of
  // every sample, whoever may see where it is (src/app/areas.ts).
  app.get("/areas", (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    return c.redirect(areasHref(AREA_TABS[0]));
  });

  app.get("/areas/:tab", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const tab = c.req.param("tab");
    if (!isAreaTab(tab)) return errorResponse(c, "notFound");
    return c.html(await page(c, m.areas.title, <AreaIndex m={m} tab={tab} listing={await listAreas(db, tab)} />));
  });

  app.get("/programs/:code", async (c) => {
    const m = c.get("m");
    const program = await loadProgram(db, c.req.param("code"), { contacts: await readProgramContacts(programContacts) });
    if (program === null) return errorResponse(c, "notFound", { message: m.programs.notFound });
    // The Data tab is linked only for a person who may open it (programDataAccess), so the link and the routes agree.
    const dataTab = (await programDataAccess(db, { code: program.code, personId: dataPersonOf(c), admin: c.get("admin") })) !== null;
    // Each newsletter this person may read, asked through the one rule (src/app/newsletters.ts).
    const readable: Newsletter[] = [];
    for (const newsletter of await newslettersOf(db, program.code)) {
      if (await mayReadNewsletter(db, newsletter, dataPersonOf(c))) readable.push(newsletter);
    }
    return c.html(await page(c, program.name, <ProgramPage m={m} program={program} admin={c.get("admin")} dataTab={dataTab} trapSamplers={await mayDecideTrapSampling(db, dataPersonOf(c), c.get("admin"))} newsletters={readable} />));
  });

  // Staff set the address a program gives for questions. Admin-gated, and
  // refused while impersonating — stated first, since the admin flag is off
  // then and the gate would otherwise answer for it. Appended to the log
  // under the program's code, so it outlives a rebuild.
  app.post("/programs/:code/contact", async (c) => {
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const program = await loadProgram(db, c.req.param("code"), { contacts: new Map() });
    if (program === null) return errorResponse(c, "notFound", { message: m.programs.notFound });
    const body = await c.req.parseBody();
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const problem = programContactProblem("email", email);
    if (problem !== null) return c.text(problem, 400);
    const current = (await readProgramContacts(programContacts)).get(program.code)?.email?.value ?? "";
    if (email !== current) {
      await recordProgramContact(programContacts, { program: program.code, field: "email", value: email, author: c.get("session").login });
    }
    return c.redirect(programHref(program.code));
  });

  // --- Identify your specimens (beeline-bcq). Reach is "mine", following
  // the acting-for switch; whoever is signed in is the determiner and owns
  // the drafts and the batch, since delegation grants reach, never credit.
  // Impersonation may look and not write, like every other write path.
  // Nothing here writes a determination: the overnight job does
  // (src/commit-determinations.ts). ---
  const determiner = (c: Context<AppEnv>) => c.get("session").personId;

  app.get("/determinations", async (c) => {
    const m = c.get("m");
    const acting = c.get("acting");
    const me = determiner(c);
    const seasons = await entrySeasons(db, acting.personId, me);
    const view = c.req.query("view") === "batch" ? "batch" : "sample";
    // ?specimen=<id> opens the year that specimen is in, with it selected
    // (beeline-mjml): where the find box goes for a number in another year,
    // and what a link to one specimen can use. One the person cannot reach
    // is ignored, as an unknown season is.
    const specimenAsked = Number(c.req.query("specimen"));
    const focusSeason =
      view === "sample" && Number.isInteger(specimenAsked) && specimenAsked > 0 ? await seasonOf(db, acting.personId, specimenAsked) : null;
    const asked = focusSeason ?? Number(c.req.query("season"));
    const season = seasons.some((s) => s.season === asked) ? asked : defaultSeason(seasons);
    const askedDet = c.req.query("det") ?? "";
    const det = (DETERMINATION_STATES as readonly string[]).includes(askedDet) ? (askedDet as DeterminationState) : "any";
    const rows =
      view === "batch" ? await batchRows(db, acting.personId, me) : season === null ? [] : await seasonRows(db, acting.personId, me, season, det);
    const data = {
      view,
      season,
      det,
      rows,
      taxa: await rowTaxa(db, rows),
      readOnly: acting.impersonating,
      batchCount: view === "batch" ? rows.length : await batchSize(db, acting.personId, me),
      focus: focusSeason !== null && rows.some((r) => r.id === specimenAsked) ? specimenAsked : null,
    } as const;
    // The rows are in the page itself, so a copy a browser kept shows them
    // as they were when it loaded. Brought back with Back, it showed none of
    // the names given since, and a sex chosen on such a row was sent without
    // its name and replaced the saved draft (beeline-rt6h).
    c.header("cache-control", "no-store");
    return c.html(
      await page(c, m.determine.title, <DeterminePage m={m} seasons={seasons} data={data} />, ["/static/determine.css"]),
    );
  });

  // A field number in any year (beeline-mjml): the By season find box asks
  // here when the number is not in the year it shows. A read, so it is open
  // while impersonating, like the page.
  app.get("/determinations/locate", async (c) => c.json(await locateSpecimen(db, c.get("acting").personId, c.req.query("number") ?? "")));

  // The names change only when the tree is promoted; a few minutes' staleness
  // costs nothing and saves 400 KB on every page of a long sitting.
  app.get("/determinations/taxa.json", async (c) => {
    // The header is set only once the list is in hand, so an error's response is never cached for ten minutes.
    // ?browse=1 is the listings' Taxon box, which offers every name in the tree, so its list is longer than the picker's.
    const taxa = await entryTaxa(db, Date.now(), undefined, c.req.query("browse") === "1");
    c.header("cache-control", "private, max-age=600");
    return c.json(taxa);
  });

  // The lists the listings' filter boxes offer as someone types (beeline-td4v),
  // one route for every kind: /suggestions/collectors.json, and later host
  // plants and places. Fetched once when a box first takes focus and searched
  // in the browser, like the taxa above, behind the same sign-in gate.
  app.get("/suggestions/:file{[a-z-]+\\.json}", async (c) => {
    // Only the registry's own keys: `constructor` is a property of every object.
    const name = c.req.param("file").slice(0, -".json".length);
    const kind = Object.hasOwn(SUGGESTION_KINDS, name) ? SUGGESTION_KINDS[name] : undefined;
    if (kind === undefined) return c.notFound();
    const list = await kind(db, { personId: c.get("acting").personId, noProgram: c.get("m").combobox.noProgram, reader: readerOf(c), m: c.get("m") });
    // A list that depends on the reader is never kept: the address is the same for the person someone acts as.
    c.header("cache-control", READER_KINDS.has(name) ? "private, no-store" : "private, max-age=600");
    // A kept copy is read back only for a request with the same cookies, so after signing out, or switching to
    // another person, the browser asks the server again (which refuses, or answers for that person).
    c.header("vary", "Cookie");
    return c.json(list);
  });

  // Names from Ecdysis's taxonomy the tree does not hold yet, for the picker
  // once its bycatch box is ticked (beeline-4wx3). Asked as someone types, so
  // a short query answers nothing rather than thousands of names.
  app.get("/determinations/ecdysis.json", async (c) => {
    c.header("cache-control", "private, max-age=600");
    return c.json(await searchEcdysisNames(db, c.req.query("q") ?? ""));
  });

  /** Refuse a write while impersonating, and answer the module's refusals in HTTP. */
  const determineWrite = async (c: Context<AppEnv>, write: () => Promise<unknown>) => {
    if (c.get("acting").impersonating) return c.json({ error: c.get("m").errors.readOnlyImpersonating }, 403);
    try {
      return c.json(await write());
    } catch (err) {
      // Not "forbidden": a specimen someone cannot reach is one they cannot
      // know exists, the same 404 the record pages give (beeline-2c3.34).
      if (err instanceof UnreachableSpecimens) return c.json({ error: "not found" }, 404);
      if (err instanceof UnknownTaxon) return c.json({ error: "unknown taxon" }, 400);
      if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
      throw err;
    }
  };

  /** The JSON object a write endpoint was sent; anything else is the client's error. */
  const jsonBody = async (c: Context<AppEnv>): Promise<Record<string, unknown>> => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new BadRequest("the body is not JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new BadRequest("the body is not a JSON object");
    return body as Record<string, unknown>;
  };

  app.post("/determinations/drafts", (c) =>
    determineWrite(c, async () => {
      const body = await jsonBody(c);
      if (!Array.isArray(body.writes)) throw new BadRequest("writes must be a list");
      const id = (v: unknown, nullable: boolean) => {
        if (nullable && (v === null || v === undefined)) return null;
        const n = Number(v);
        // Entity ids and Ecdysis's ids are positive and fit an INTEGER; anything
        // else is refused here rather than reaching the store as a failed cast.
        if (!Number.isInteger(n) || n < 1 || n > 2 ** 31 - 1) throw new BadRequest("an id is not a whole number from 1 to 2147483647");
        return n;
      };
      const text = (v: unknown) => (typeof v === "string" ? v : null);
      const clean = body.writes.map((w: unknown): DraftWrite => {
        if (typeof w !== "object" || w === null) throw new BadRequest("each write must be an object");
        const r = w as Record<string, unknown>;
        // A write changes the name, the sex or both, and the part it leaves
        // out stays as the store has it (saveDrafts). saveDrafts normalises
        // sex and caste against the taxon, dropping anything it does not
        // know; only the type is checked here.
        const write: DraftWrite = { specimenId: id(r.specimenId, false)! };
        if ("animalId" in r || "ecdysisTid" in r) {
          write.animalId = id(r.animalId, true);
          write.ecdysisTid = id(r.ecdysisTid, true);
        }
        if ("sex" in r || "caste" in r) {
          write.sex = text(r.sex) as DraftWrite["sex"];
          write.caste = text(r.caste) as DraftWrite["caste"];
        }
        return write;
      });
      // The names of what was saved, as the batch route returns them: a name
      // from Ecdysis that the tree adopted overnight comes back as a node the
      // page's list of names may not have yet.
      const rows = await saveDrafts(db, c.get("acting").personId, determiner(c), clean);
      return { rows, taxa: await rowTaxa(db, rows) };
    }),
  );

  app.post("/determinations/batch", (c) =>
    determineWrite(c, async () => {
      const { personId } = c.get("acting");
      const me = determiner(c);
      const body = await jsonBody(c);
      const ids = (v: unknown) => (Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : []);
      let addition = null;
      if (typeof body.add === "string") addition = await addToBatch(db, personId, me, body.add);
      if (body.addIds !== undefined) await addSpecimensToBatch(db, personId, me, ids(body.addIds));
      if (body.remove === "all") await removeFromBatch(db, me, "all");
      else if (body.remove !== undefined) await removeFromBatch(db, me, ids(body.remove));
      const rows = await batchRows(db, personId, me);
      return { addition, rows, taxa: await rowTaxa(db, rows) };
    }),
  );

  // --- The design system. English-only by policy: these views carry literal
  // prose. Not gated, unlike /jobs and /people — it reads no records and
  // decides nothing, so the only reason to keep a curious volunteer out was
  // that it sits next to two surfaces that do. It is offered only to admins
  // instead (the menu beside the brand, views/layout.tsx), which is what "staff
  // tooling" here actually means. Every section is listed in DESIGN_SECTIONS,
  // and a test walks that list. ---
  const designPages: ReadonlyArray<[string, string, (m: Messages) => Child]> = [
    ["/design", "Design system", () => <DesignIndex />],
    ["/design/color", "Color", () => <DesignColor />],
    ["/design/type", "Typography", () => <DesignType />],
    ["/design/names", "Names", () => <DesignNames />],
    ["/design/identity", "Identity", () => <DesignIdentity />],
    ["/design/icons", "Iconography", () => <DesignIcons />],
    ["/design/space", "Space & form", () => <DesignSpace />],
    ["/design/components", "Components", (m) => <DesignComponents m={m} />],
    ["/design/voice", "Voice", (m) => <DesignVoice m={m} />],
    ["/design/imagery", "Imagery", () => <DesignImagery />],
    ["/design/messages", "Message catalog", (m) => <MessagesProof m={m} />],
    ["/design/qc", "QC states", (m) => <QcProof m={m} />],
  ];
  for (const [path, title, render] of designPages) {
    app.get(path, async (c) => {
      const m = c.get("m");
      return c.html(await page(c, title, render(m), DESIGN_STYLESHEETS));
    });
  }

  // The pattern library used to live here; keep the bookmarks working.
  app.get("/patterns", (c) => c.redirect("/design", 301));
  app.get("/patterns/messages", (c) => c.redirect("/design/messages", 301));
  app.get("/patterns/qc", (c) => c.redirect("/design/qc", 301));

  // The admin page (beeline-dha8.3): the menu's way to Jobs and Design.
  // Gated like /jobs; /design itself stays open, since it reads no records.
  // Not /admin: that sends a bookmark of old Beeline's admin page to the old
  // Beeline until it closes (src/app/old-beeline.ts).
  app.get("/beeline-admin", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    return c.html(await page(c, m.admin.title, <AdminPage m={m} jobsFailing={await jobsFailing()} />));
  });

  app.get("/jobs", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const runs = await db
      .selectFrom("job_run")
      .select(["entity_id", "job_name", "started_at", "completed_at", "outcome", "detail", "sla_breaches"])
      .orderBy("started_at", "desc")
      .limit(20)
      .execute();
    const steps = await stepTrend(db);
    // Asked afresh, not from the menu's half-minute memory: this is the page
    // somebody opens to see whether what they just ran worked.
    const troubles = await jobTroubles(db, jobsDep.list, new Date());
    jobsAlert = { at: Date.now(), failing: troubles.length > 0 };
    const failedSteps = await failedStepsOf(db, runs.map((r) => Number(r.entity_id)));
    return c.html(
      await page(
        c,
        m.jobs.title,
        <Jobs
          m={m}
          jobs={jobsDep.list}
          runs={runs.map((r) => ({ ...r, failed_steps: failedSteps.get(Number(r.entity_id)) ?? [] }))}
          steps={steps}
          troubles={troubles}
        />,
      ),
    );
  });

  // --- Exports (beeline-6q8). The legacy-format occurrences file the
  // nightly legacy-export job writes: every specimen, with names and true
  // coordinates, so admins only, like /jobs. Served from disk rather than
  // built per request — it is ~160 MB and takes a DuckDB COPY to make.
  // Resolved per request, unlike the paths above, since the app only reads
  // here and most tests never ask for an export; and outside each try, so a
  // test's refusal is not mistaken for a missing file.
  const exportsDir = () => config.exportsDir ?? deploymentPath("data/exports");
  // Where the nightly read keeps the archives it downloads from Ecdysis (BEELINE_ECDYSIS).
  const ecdysisDir = () => ecdysisPath ?? config.ecdysisDir ?? deploymentPath("data/ecdysis");
  const occurrencesPath = () => legacyExportPath(exportsDir());
  // Hono answers HEAD by running the GET handler and dropping the body, and says so only through the request's method.
  const headRefused = (c: Context<AppEnv>) => c.req.method === "HEAD" && c.text("", 405, { allow: "GET", "cache-control": "no-store" });

  /** A file sent by one handle, so its size and bytes are of the same file; not-found where it is not there. HEAD is refused before the file is opened, so no stream is left unread. */
  const sendFile = async (c: Context<AppEnv>, path: string, type: string, filename: string | ((written: Date) => string)): Promise<Response> => {
    const head = headRefused(c);
    if (head) return head;
    let handle;
    try {
      handle = await open(path, "r");
    } catch {
      return errorResponse(c, "notFound");
    }
    let st;
    try {
      st = await handle.stat();
    } catch (err) {
      await handle.close();
      throw err;
    }
    return c.body(Readable.toWeb(handle.createReadStream({ autoClose: true })) as ReadableStream, 200, {
      "content-type": type,
      "content-length": String(st.size),
      "content-disposition": `attachment; filename="${typeof filename === "string" ? filename : filename(st.mtime)}"`,
      "cache-control": "no-store",
    });
  };
  const fileInfo = async (path: string) => {
    try {
      const st = await stat(path);
      return { writtenAt: st.mtime, bytes: st.size };
    } catch {
      return null;
    }
  };
  const occurrencesFile = () => fileInfo(occurrencesPath());

  app.get("/exports", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    return c.html(await page(c, m.exports.title, <Exports m={m} occurrences={await occurrencesFile()} programs={await programArchives(db)} />));
  });

  // --- A program's Data tab (beeline-q8di): the files for uploading to Ecdysis and its
  // nightly Darwin Core archives. Every route under /programs/:code/data answers to `programDataAccess`
  // (src/app/programs.ts): the program's leads and admins, and nobody else, who get the not-found answer so the tab's
  // existence is not revealed. The tab is drawn as the person being impersonated would see it; a download or an action is
  // refused while impersonating, after the access check, so that a non-lead's impersonated view still gets not-found.
  // Each file is checked to belong to the program in the address.
  /** The person the tab is drawn for: the signed-in person, or the impersonated one, whom an admin sees the app as. */
  const dataPersonOf = (c: Context<AppEnv>): number | null => (c.get("acting").impersonating ? c.get("acting").personId : (c.get("session").personId ?? null));
  /** The program's Data tab if this person may open it and, for a download or an action, may also do it now; otherwise the answer to send. */
  const dataGate = async (c: Context<AppEnv>, { acts }: { acts: boolean }): Promise<{ program: ProgramDataAccess } | Response> => {
    const program = await programDataAccess(db, { code: c.req.param("code") ?? "", personId: dataPersonOf(c), admin: c.get("admin") });
    if (program === null) return errorResponse(c, "notFound");
    if (acts && c.get("acting").impersonating) return c.text(c.get("m").errors.readOnlyImpersonating, 403, { "cache-control": "no-store" });
    return { program };
  };

  app.get("/programs/:code/data", async (c) => {
    const gate = await dataGate(c, { acts: false });
    if (gate instanceof Response) return gate;
    const { program } = gate;
    const m = c.get("m");
    const collection = ECDYSIS_COLLECTIONS.find((x) => x.program === program.code);
    let ecdysis: EcdysisUploadSection | null = null;
    if (collection !== undefined) {
      ecdysis = { collection, associationYears: readsWholeCollection(collection) ? await associationYears(db, collection) : [] };
    }
    const scope = (await programArchives(db)).find((p) => p.code === program.code)?.scope ?? null;
    // This program's occurrences files, one for each year the last night wrote.
    const occurrences = new Map<number, { writtenAt: Date; bytes: number }>();
    for (const name of await readdir(legacyProgramExportDir(exportsDir())).catch(() => [] as string[])) {
      const found = legacyProgramExportName(name);
      const info = found?.code === program.code ? await fileInfo(join(legacyProgramExportDir(exportsDir()), name)) : null;
      if (found !== null && info !== null) occurrences.set(found.year, info);
    }
    // Not kept by a browser or a shared cache: the tab names the people who made files that hold true coordinates.
    c.header("cache-control", "no-store");
    return c.html(
      await page(
        c,
        m.programData.title(program.name),
        <ProgramData
          m={m}
          program={program}
          tabs={<ProgramTabs m={m} code={program.code} current="data" />}
          archives={{ scope, manifest: await readArchiveManifest(exportsDir()) }}
          ecdysis={ecdysis}
          occurrences={occurrences}
          allYearsOccurrences={await fileInfo(legacyProgramAllYearsPath(exportsDir(), program.code))}
          changedSince={await fileInfo(legacyChangesPath(exportsDir(), program.code))}
        />,
      ),
    );
  });

  // The button for step 1. Starts the job the Jobs page's Run button starts, through the same runner (`jobsDep.start`),
  // unless a check is already running or the last one, failed or not, ended under five minutes ago, then goes back to the tab, which
  // says what the check is doing. The minimum interval is there because the job reads every collection and replaces
  // every collection's marker: a lead of one program pressing the button over and over would make another program's
  // specimens file, being made at that moment, start again (the marker it rested on is replaced, so it is thrown away),
  // and would download Ecdysis's whole collections each time. A failed check counts too: it can fail for one collection after refreshing another, and an immediate retry would download everything again. The Jobs page, which only admins use, is not limited.
  app.post("/programs/:code/data/check-ecdysis", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    // Admins only until Washington's upload is offered to leads (beeline-2pyt): the tab has no button for it any more.
    if (!c.get("admin")) return c.text("Admins only.", 403, { "cache-control": "no-store" });
    const back = programDataHref(gate.program.code);
    if (collectionOf(gate.program.code) === undefined) return errorResponse(c, "notFound");
    const last = await ecdysisCheckOf(db, jobsDep.running?.() ?? null);
    if (last?.state === "running") return c.redirect(back);
    if (last !== null && Date.now() - last.at.getTime() < ECDYSIS_CHECK_MIN_INTERVAL_MS) return c.redirect(`${back}?check=recent`);
    const started = await jobsDep.start(ECDYSIS_CHECK_JOB);
    return c.redirect(started ? back : `${back}?check=busy`);
  });

  // The two files a person uploads to Ecdysis (beeline-8dx9.12). For the program's leads and admins, under its Data tab (beeline-q8di).
  //
  // The archive is asked for with POST, because asking records a start and uses up the read (so no link, and no GET or
  // HEAD, which answer 405). It is written when asked for, one collection and year at a time, from what the nightly read
  // of Ecdysis last loaded, and refused with a plain sentence and no file when that read is missing or too old, when
  // Beeline reads only a dataset of the collection, when the year is not one the collection offers, and when an archive
  // has already been started since the last read. It takes the collection, the year and nothing else: narrowing an
  // archive within a year is deliberately not offered, and any query parameter is a 400. The choice to include obscured
  // specimens is two fields of the form, `includeTaxonObscured=1` and `includeObserverObscured=1`, each at most once.
  // Its start is recorded, with the decision, in one transaction; the whole archive is then built in memory, the
  // completion recorded with the specimens actually written, and only then is it sent, under a name that says how many.
  // A refusal is shown at the address of the request that was refused, where reloading would repeat the POST, so it is a
  // page with the sentence and a link back to the program's Data tab, which is where to go next.
  const refusing = (c: Context<AppEnv>, code: string) => async (status: 400 | 404 | 405 | 409 | 413, text: string) =>
    c.html(await page(c, c.get("m").programData.refusedHeading, <ProgramDataRefusal m={c.get("m")} code={code} text={text} />), status, {
      "cache-control": "no-store",
      ...(status === 405 ? { allow: "POST" } : {}),
    });
  app.get("/programs/:code/data/ecdysis/:file{\\d{4}-upload\\.zip}", async (c) => {
    const gate = await dataGate(c, { acts: false });
    return gate instanceof Response ? gate : refusing(c, gate.program.code)(405, c.get("m").programData.ecdysis.postOnly);
  });
  app.post("/programs/:code/data/ecdysis/:file{\\d{4}-upload\\.zip}", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    const m = c.get("m");
    const e = m.programData.ecdysis;
    const refuse = refusing(c, gate.program.code);
    const collection = collectionOf(gate.program.code);
    if (collection === undefined) return errorResponse(c, "notFound");
    const year = Number(/^(\d{4})-upload\.zip$/.exec(c.req.param("file"))![1]);
    const own = ["includeTaxonObscured", "includeObserverObscured"];
    const body = await c.req.parseBody({ all: true });
    const sent = (key: string) => (body[key] === undefined ? [] : Array.isArray(body[key]) ? body[key] : [body[key]]);
    const badChoice = [...Object.keys(body).filter((key) => !own.includes(key)), ...own.filter((key) => sent(key).length > 1 || (sent(key).length === 1 && sent(key)[0] !== "1"))];
    const include = { taxonObscured: sent("includeTaxonObscured")[0] === "1", observerObscured: sent("includeObserverObscured")[0] === "1" };
    const queryKeys = [...new Set(new URL(c.req.url).searchParams.keys())];
    const problems = [...queryKeys, ...badChoice];
    if (problems.length > 0) return refuse(400, e.badQuery(problems.join(", ")));
    const state = await uploadStateOf(db, collection, { ecdysisDir: ecdysisDir() });
    const stated = (d: DownloadRecord) =>
      beingWritten(d) ? e.beingWritten : e.downloaded(d.by, m.format.dateTime(d.startedAt), d.year, d.specimens ?? d.planned, d.completedAt !== null);
    if (!state.ok) {
      const text =
        state.reason === "stale"
          ? e.refused.stale(m.format.dateTime(state.readAt))
          : state.reason === "dataset"
            ? e.refused.dataset(describeScope(collection))
            : e.refused[state.reason];
      return refuse(409, text);
    }
    const entry = state.plan.years.find((y) => y.year === year);
    if (entry === undefined) return refuse(404, e.noSpecimensForFile);
    if (!entry.offered) return refuse(409, e.yearNotOffered);
    const ids = idsOf(entry, include);
    // Everything eligible is obscured and no box was ticked: say so, and do not start an empty archive.
    if (ids.length === 0) return entry.eligible.length > 0 ? refuse(400, e.choiceNeeded) : refuse(404, e.noSpecimensForFile);
    if (state.blocking !== null) return refuse(409, stated(state.blocking));
    const started = await startDownload(db, {
      collection,
      year,
      include,
      planned: ids.length,
      readAt: state.read.readAt,
      personId: c.get("session").personId ?? null,
    });
    if (!started.ok) return refuse(409, started.because === null ? e.beingWritten : stated(started.because));
    // The read the plan rested on is the marker as it is now; a newer read replaces the marker, and then nothing is kept.
    const marker = state.read.marker;
    const stillCurrent = async () => {
      const now = await readMarkerOf(ecdysisDir(), collection);
      return now !== null && now.readAt === marker.readAt && now.zipBytes === marker.zipBytes && now.zipModifiedAt === marker.zipModifiedAt;
    };
    let built;
    try {
      built = await buildArchive(db, collection, ids, { held: state.held, include, year }, { stillCurrent, timing: csvGenerationTiming("ecdysis upload") });
    } catch (err) {
      if (err instanceof ReadSuperseded) return refuse(409, e.superseded);
      if (err instanceof ArchiveTooLarge) return refuse(413, e.tooLarge);
      throw err;
    }
    if (built.written.length === 0) return refuse(404, e.noSpecimensForFile);
    await completeDownload(db, started.id, built.written);
    return c.body(built.bytes as unknown as ArrayBuffer, 200, {
      "content-type": "application/zip",
      "content-length": String(built.bytes.byteLength),
      "content-disposition": `attachment; filename="${uploadFileName(collection, year, new Date(), "archive", built.written.length)}"`,
      "cache-control": "no-store",
    });
  });

  // The associations file of a completed archive download: exactly the specimens that archive held, so it takes no
  // filters or choices of its own, and it stays available for as long as the record does.
  app.get("/programs/:code/data/ecdysis/downloads/:id{\\d+}/associations.csv", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    const head = headRefused(c);
    if (head) return head;
    const e = c.get("m").programData.ecdysis;
    const refuse = refusing(c, gate.program.code);
    if ([...new URL(c.req.url).searchParams.keys()].length > 0) return refuse(400, e.badQuery([...new URL(c.req.url).searchParams.keys()].join(", ")));
    const download = await downloadById(db, Number(c.req.param("id")));
    // The record must be this program's: a download of another program's collection is not found at this address.
    const collection = download === null || download.collection !== gate.program.code ? undefined : collectionOf(download.collection);
    if (download === null || collection === undefined) return errorResponse(c, "notFound");
    if (download.completedAt === null) return refuse(409, e.associationsUnfinished);
    const recorded = await downloadSpecimens(db, download.id);
    return c.body(await associationsCsv(db, recorded), 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${uploadFileName(collection, download.year, download.completedAt, "associations", recorded.length)}"`,
      "cache-control": "no-store",
    });
  });

  // A year's associations file with no download behind it (beeline-8dx9.28): every labelled specimen of the program's
  // collection collected that year, whether or not Ecdysis holds it. Symbiota skips a row whose catalog number it does not
  // hold yet and rejects one it already has, so it is safe to load after each batch of records. A GET that records nothing.
  app.get("/programs/:code/data/ecdysis/:file{\\d{4}-hosts\\.csv}", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    const head = headRefused(c);
    if (head) return head;
    const e = c.get("m").programData.ecdysis;
    const refuse = refusing(c, gate.program.code);
    const collection = collectionOf(gate.program.code);
    if (collection === undefined) return errorResponse(c, "notFound");
    const keys = [...new Set(new URL(c.req.url).searchParams.keys())];
    if (keys.length > 0) return refuse(400, e.badQuery(keys.join(", ")));
    if (!readsWholeCollection(collection)) return refuse(409, e.refused.dataset(describeScope(collection)));
    const year = Number(/^(\d{4})-hosts\.csv$/.exec(c.req.param("file"))![1]);
    const file = await yearAssociationsFile(db, collection, year);
    if (file === null) return refuse(404, e.noSpecimensForAssociations);
    return c.body(file.csv, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${uploadFileName(collection, year, new Date(), "associations", file.rows)}"`,
      "cache-control": "no-store",
    });
  });

  // --- Comparing an edited copy of the specimens download (beeline-kgyd).
  // Anyone signed in, and refused while impersonating. The file is kept on
  // disk under uploadsDir and compared with what Beeline says now. Staff's
  // file changes no record yet, and the page says so. A volunteer's file
  // (beeline-kgyd.7) is their own identifications, which they may save as
  // drafts on Identify specimens (src/app/upload-drafts.ts): its specimens are
  // those of the person acted for, and the drafts are credited to whoever is
  // signed in, as on that page. Someone who is not staff sees only their own
  // uploads; another's answers 404, as a specimen out of reach does. ---
  const uploadsGate = (c: Context<AppEnv>): Response | null =>
    c.get("acting").impersonating ? c.text(c.get("m").errors.readOnlyImpersonating, 403) : null;
  /** The layout a person's file is read with: staff's, or a volunteer's own (VOLUNTEER_LAYOUT). */
  const layoutFor = (staff: boolean): UploadLayout => (staff ? (uploadLayout ?? SPECIMENS_LAYOUT) : VOLUNTEER_LAYOUT);
  /** What a file in old Beeline's format is compared against: the export's own query, run on the store's connection. */
  const legacyDep = (legacyConn ?? conn) === undefined ? {} : { legacy: { conn: (legacyConn ?? conn)!, sampleChangesPath: samplePaths.log } };
  const uploadFolder = (id: number) => join(uploadsPath, String(id));
  // Always this name: what the person called the file is kept in the store and never reaches the file system.
  const uploadFile = (id: number, format: SpreadsheetFormat = "xlsx") => join(uploadFolder(id), format === "csv" ? "upload.csv" : "upload.xlsx");
  /** The kept file's path, whichever kind of file it is. */
  const keptFile = async (id: number): Promise<{ path: string; format: SpreadsheetFormat }> => {
    const csv = uploadFile(id, "csv");
    return (await access(csv).then(() => true, () => false)) ? { path: csv, format: "csv" } : { path: uploadFile(id), format: "xlsx" };
  };
  const refusalText = (m: Messages, refused: Extract<Parsed, { ok: false }>) =>
    refused.refusal === "repeated_column"
      ? m.uploads.refusedRepeatedColumn(refused.detail ?? "")
      : refused.refusal === "no_such_sheet"
        ? m.uploads.refusedNoSuchSheet((JSON.parse(refused.detail ?? "[]") as string[]).join(", "))
      : refused.refusal === "too_many_rows"
        ? m.uploads.refusedTooManyRows(Number(refused.detail))
      : refused.refusal === "no_specimen_id_column" && refused.detail !== undefined
        ? m.uploads.refusedNearMiss(refused.detail)
        : (m.uploads.refused[refused.refusal] ?? refused.refusal);
  const ownUploads = (personId: number): Promise<UploadListRow[]> =>
    db
      .selectFrom("upload")
      .select(["entity_id", "file_name", "uploaded_at", "row_count"])
      .where("uploaded_by", "=", personId)
      .orderBy("uploaded_at", "desc")
      .orderBy("entity_id", "desc")
      .execute();
  /** The upload page of a kind, with why the last file was refused, if it was. Its form posts to its own address. */
  const uploadForm = async (c: Context<AppEnv>, kind: UploadKind, refusal: string | UploadRefusal | null, status: 200 | 400 | 503) => {
    const m = c.get("m");
    return c.html(
      await page(
        c,
        m.uploads.title,
        <Uploads
          m={m}
          kind={kind}
          uploads={await ownUploads(c.get("session").personId)}
          refusal={typeof refusal === "string" ? { text: refusal } : refusal}
          staff={c.get("admin")}
        />,
      ),
      status,
    );
  };

  // The form is on /samples/upload (staff's alone, refused as /samples.xlsx refuses others) and /specimens/upload. The
  // old address answers with a redirect, for bookmarks. The routes after an upload stay under /uploads/:id.
  app.get("/uploads", (c) => c.redirect("/specimens/upload", 302));
  app.get("/samples/upload", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    return uploadsGate(c) ?? uploadForm(c, "samples", null, 200);
  });
  app.get("/specimens/upload", async (c) => uploadsGate(c) ?? uploadForm(c, "specimens", null, 200));

  // The limit is enforced on the bytes actually read, not on a declared
  // length: a body that lies about its size, or has none, is cut off at the
  // limit (a little over the file's, for the form around it).
  const uploadGateFor = (kind: UploadKind) => async (c: Context<AppEnv>, next: () => Promise<void>) => {
    if (kind === "samples" && !c.get("admin")) return c.text("Admins only.", 403);
    return uploadsGate(c) ?? next();
  };
  const uploadLimitFor = (kind: UploadKind) =>
    bodyLimit({
      maxSize: MAX_FILE_BYTES + 64 * 1024,
      onError: (c) => uploadForm(c as Context<AppEnv>, kind, (c as Context<AppEnv>).get("m").uploads.refused.too_large!, 400),
    });
  const uploadHandlerFor = (kind: UploadKind) =>
    async (c: Context<AppEnv>) => {
    const m = c.get("m");
    const form = await c.req.formData();
    const file = form.get("file");
    if (typeof file === "string" || file === null || file.size === 0) return uploadForm(c, kind, m.uploads.refused.noFile!, 400);
    const staff = c.get("admin");
    // The request behind a file is staff's bookkeeping; a volunteer's form does not ask for it.
    const reference = staff ? String(form.get("reference") ?? "").trim() || null : null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    // The bytes are on disk before anything reads them, in a folder named for
    // the id the upload will have. A refused file takes its folder with it.
    const id = Number(
      (await sql<{ id: bigint }>`SELECT nextval('entity_id_seq') AS id`.execute(db)).rows[0]!.id,
    );
    const fileName = file.name === "" ? "upload.xlsx" : file.name;
    // The parent may be new; the upload's own folder must be. A store put back
    // to an earlier copy can draw an id that an earlier upload already used,
    // and its kept file must never be overwritten: fail, writing nothing.
    await mkdir(uploadsPath, { recursive: true });
    try {
      await mkdir(uploadFolder(id));
    } catch (err) {
      console.error(`upload ${id} refused: its folder ${uploadFolder(id)} cannot be made (${(err as Error).message})`);
      return errorResponse(c, "failed", { err: err as Error });
    }
    // A CSV is kept as a CSV, so what is on disk says what it is.
    const keptAt = uploadFile(id, formatOf(bytes) === "csv" ? "csv" : "xlsx");
    const session = c.get("session");
    // Kept in Drive once it is read and before its row is written, so a file
    // that is refused never reaches Drive, and a row never names a copy that
    // is not there (beeline-kgyd.1).
    let driveId: string | null = null;
    try {
      await writeFile(keptAt, bytes);
      // Either file: which it is comes from the file itself.
      const parsed = await parseAnyUpload(new Uint8Array(await readFile(keptAt)), uploadReadLimits, layoutFor(staff));
      if (!parsed.ok) {
        await rm(uploadFolder(id), { recursive: true, force: true });
        return uploadForm(c, kind, refusalText(m, parsed), 400);
      }
      // The samples file is staff's alone for now.
      if (parsed.upload.layout.kind === "samples" && !staff) {
        await rm(uploadFolder(id), { recursive: true, force: true });
        return uploadForm(c, kind, m.uploads.refused.staff_only_samples!, 400);
      }
      // A file of the other kind belongs on the other page: refused, with the way there.
      if ((parsed.upload.layout.kind === "samples") !== (kind === "samples")) {
        await rm(uploadFolder(id), { recursive: true, force: true });
        const w = m.uploads.wrongPage;
        return uploadForm(
          c,
          kind,
          kind === "samples"
            ? { text: w.specimensFile, link: { href: uploadPageHref("specimens"), label: w.toSpecimens } }
            : { text: w.samplesFile, link: { href: uploadPageHref("samples"), label: w.toSamples } },
          400,
        );
      }
      // A file in old Beeline's format is staff's alone: a volunteer's determination comes from the volunteer.
      if (parsed.upload.layout.legacy === true && !staff) {
        await rm(uploadFolder(id), { recursive: true, force: true });
        return uploadForm(c, kind, m.uploads.refused.staff_only_legacy!, 400);
      }
      const uploadedAt = new Date();
      if (uploadArchive !== null) {
        try {
          driveId = await uploadArchive.keep({
            path: keptAt,
            name: keptName(id, session.login, oregonToday(uploadedAt), fileName),
            description: m.uploads.keptDescription(id, session.login),
            properties: { uploadId: String(id), uploadedBy: session.login },
          });
        } catch (err) {
          console.error(`upload ${id} refused: the copy for Drive was not kept (${(err as Error).message})`);
          await rm(uploadFolder(id), { recursive: true, force: true });
          return uploadForm(c, kind, m.uploads.refused.not_kept!, 503);
        }
      }
      await db
        .insertInto("upload")
        .values({
          entity_id: id,
          uploaded_by: session.personId,
          uploaded_at: uploadedAt.toISOString(),
          file_name: fileName,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          byte_size: bytes.byteLength,
          row_count: parsed.upload.rows.length,
          reference,
          drive_file_id: driveId,
        })
        .execute();
    } catch (err) {
      // Both copies go, each whether or not the other could, and the error that brought us here is the one reported.
      await rm(uploadFolder(id), { recursive: true, force: true }).catch((rmErr: Error) =>
        console.error(`upload ${id}: its folder ${uploadFolder(id)} could not be removed (${rmErr.message})`),
      );
      // A copy in Drive that no row names would be a file nobody can trace.
      if (driveId !== null) {
        await uploadArchive!.discard(driveId).catch((trashErr: Error) =>
          console.error(`upload ${id}: its copy in Drive, ${driveId}, names no upload and could not be binned (${trashErr.message})`),
        );
      }
      throw err;
    }
    return c.redirect(uploadHref(id), 303);
    };
  app.post("/samples/upload", uploadGateFor("samples"), uploadLimitFor("samples"), uploadHandlerFor("samples"));
  app.post("/specimens/upload", uploadGateFor("specimens"), uploadLimitFor("specimens"), uploadHandlerFor("specimens"));

  /** An upload's row, if the person may see it: their own, or any for staff. */
  /** Whether an upload has been applied, read now: the add and change actions read it inside their turn. */
  const isApplied = async (id: number) => (await db.selectFrom("upload_applied").select("upload_id").where("upload_id", "=", id).executeTakeFirst()) !== undefined;
  const visibleUpload = async (c: Context<AppEnv>, id: number) => {
    const row = await db
      .selectFrom("upload as u")
      .innerJoin("person as p", "p.entity_id", "u.uploaded_by")
      .leftJoin("upload_applied as ua", "ua.upload_id", "u.entity_id")
      .select([
        "u.entity_id",
        "u.file_name",
        "u.uploaded_at",
        "u.uploaded_by",
        "u.row_count",
        "u.reference",
        "u.sha256",
        "u.drive_file_id",
        "p.display_name as uploader",
        "ua.applied_at",
        "ua.draft_count",
        "ua.stopped_row",
      ])
      .where("u.entity_id", "=", id)
      .executeTakeFirst();
    if (row === undefined) return null;
    return c.get("admin") || row.uploaded_by === c.get("session").personId ? row : null;
  };
  type VisibleUpload = NonNullable<Awaited<ReturnType<typeof visibleUpload>>>;

  /** The kept file, read again and checked against the hash that arrived, or the page that says why it cannot be. */
  const readKept = async (c: Context<AppEnv>, row: VisibleUpload, layout: UploadLayout) => {
    const m = c.get("m");
    let bytes: Buffer;
    try {
      bytes = await readFile((await keptFile(row.entity_id)).path);
    } catch {
      return { problem: c.html(await page(c, m.uploads.title, <UploadProblem m={m} message={m.uploads.page.fileMissing} />), 500) };
    }
    // The kept file must be the file that arrived.
    if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) {
      return { problem: c.html(await page(c, m.uploads.title, <UploadProblem m={m} message={m.uploads.page.fileAltered} />), 500) };
    }
    let parsed = await parseAnyUpload(new Uint8Array(bytes), uploadReadLimits, layout);
    // Staff's file from someone who is no longer staff: read as staff's, compared and never saved (CodeRabbit).
    // A file in old Beeline's format is staff's, read as staff's whoever the layout asked for.
    let staffFile = layout !== VOLUNTEER_LAYOUT || (parsed.ok && parsed.upload.layout.legacy === true);
    if (!parsed.ok && parsed.refusal === "staff_file") {
      parsed = await parseAnyUpload(new Uint8Array(bytes), uploadReadLimits, layoutFor(true));
      staffFile = true;
    }
    if (!parsed.ok) return { problem: c.html(await page(c, m.uploads.title, <UploadProblem m={m} message={refusalText(m, parsed)} />), 500) };
    return { upload: parsed.upload, staffFile, bytes: new Uint8Array(bytes) };
  };

  /**
   * Whose file it is, as the drafts see it. The uploader on their own page is
   * who they are on this request: a delegate with the switch on reaches the
   * household's specimens. Staff looking at a volunteer's upload see it as
   * the volunteer alone would.
   */
  const draftWho = (c: Context<AppEnv>, row: VisibleUpload): { who: DraftWho; reader: Reader; theirs: boolean } => {
    const theirs = row.uploaded_by === c.get("session").personId;
    return theirs
      ? { who: { personId: c.get("acting").personId, determinerId: row.uploaded_by }, reader: readerOf(c), theirs }
      : { who: { personId: row.uploaded_by, determinerId: row.uploaded_by }, reader: { staff: false, personIds: [row.uploaded_by] }, theirs };
  };

  /** A volunteer's file, compared as they see it and worked out as drafts. */
  const volunteerDrafts = async (c: Context<AppEnv>, row: VisibleUpload, upload: ParsedUpload) => {
    const { who, reader } = draftWho(c, row);
    const compared = await comparePlan(db, upload, { view: { reader, ownOf: who.determinerId } });
    return draftPlan(db, compared, who);
  };

  /**
   * What a kept file says, as the person looking should be told it: a volunteer's worked out as identifications to
   * save, staff's compared, each with a note for every row. Staff's file from someone no longer staff is compared
   * with their own reader, so nothing withheld from them now is shown (an independent review).
   */
  const uploadOutcome = async (
    c: Context<AppEnv>,
    row: VisibleUpload,
    kept: { upload: ParsedUpload; staffFile: boolean; bytes: Uint8Array },
    options: {
      /** The rows of a samples file whose look-alike was ticked, when applying works the plan out. */
      createAnyway?: ReadonlySet<number>;
      /** The box "I've checked these OBAS numbers", when applying works the plan out. */
      obasChecked?: boolean;
      /** The kinds of change to existing samples that were ticked, when applying works the plan out. */
      kinds?: ReadonlySet<SamplesUnit>;
      /** The whole plan of a samples file that was applied, for the file with notes. The page does not need it. */
      full?: boolean;
    } = {},
  ) => {
    const m = c.get("m");
    if (kept.upload.layout.kind === "samples") {
      // Compared as the viewer sees locations: staff see every one, and someone no longer staff only their own.
      if (conn === undefined) throw new Error("comparing a samples file needs the store connection");
      // Once the file is applied, the page is what was done to each row, read from the outcome rows: the comparison is not
      // worked out again for it, only for the file with notes.
      if (row.applied_at !== null && options.full !== true) {
        const outcomes = await readOutcomes(db, row.entity_id);
        return { kind: "samples" as const, plan: null, outcomes, noted: { notes: new Map<number, string>(), summary: samplesClaimedSummary(m, kept.upload, outcomes, await readLinkedCollectors(conn, row.entity_id)) } };
      }
      const plan = await planSamples(db, conn, kept.upload, { ...(c.get("admin") ? {} : { reader: readerOf(c) }), uploader: row.uploaded_by, uploadId: row.entity_id, today: uploadToday?.(), createAnyway: options.createAnyway, obasChecked: options.obasChecked, kinds: options.kinds, messages: m });
      // What applying did to each row, once the file was applied: the notes and the counts say it.
      const outcomes = row.applied_at === null ? [] : await readOutcomes(db, row.entity_id);
      return { kind: "samples" as const, plan, outcomes, noted: samplesNotes(m, kept.upload, plan, outcomes, !c.get("admin")) };
    }
    if (kept.staffFile) {
      const compared = await comparePlan(db, kept.upload, { uploader: row.uploaded_by, ...legacyDep, ...(c.get("admin") ? {} : { view: { reader: readerOf(c) } }) });
      // Staff's determinations become new determinations (beeline-kgyd.14); someone no longer staff is only shown the comparison.
      if (!c.get("admin")) return { kind: "staff" as const, plan: compared, dets: null, noted: staffNotes(m, kept.upload, compared) };
      const dets = await determinationPlan(db, compared, { turn: inDraftTurn });
      const recorded = row.applied_at === null ? new Map<number, RecordedRow[]>() : await recordedRows(db, row.entity_id);
      const noted = staffNotes(m, kept.upload, dets.plan, { ready: dets.lines, split: dets.ready, recorded, applied: row.applied_at !== null });
      return { kind: "staff" as const, plan: dets.plan, dets, noted };
    }
    const drafts = await volunteerDrafts(c, row, kept.upload);
    return { kind: "volunteer" as const, drafts, plan: drafts.plan, noted: volunteerNotes(m, kept.upload, drafts) };
  };
  type UploadOutcome = Awaited<ReturnType<typeof uploadOutcome>>;

  const previewPage = async (
    c: Context<AppEnv>,
    row: VisibleUpload,
    kept: { upload: ParsedUpload; bytes: Uint8Array },
    outcome: UploadOutcome,
    changedSince = false,
    samplesNotice: "changed" | "nothing_ticked" | "confirm_elsewhere" | "conflict" | null = null,
    /** What the add action was given and why it refused, so that the form shows it again. */
    addedPeople: { form: Map<string, CollectorFormState>; refusals: { lead: string | null; lines: string[] }; more?: Map<string, PersonChoice[]> } | null = null,
  ) => {
    const m = c.get("m");
    const { sha256: _kept, uploaded_by: _by, applied_at, draft_count, stopped_row, ...shown } = row;
    const upload: UploadDetail = shown;
    const volunteer =
      outcome.kind !== "volunteer"
        ? null
        : {
            summary: outcome.noted.summary,
            digest: outcome.drafts.digest,
            canSave: draftWho(c, row).theirs && applied_at === null && outcome.drafts.lines.length > 0,
            applied: applied_at === null ? null : { at: applied_at, count: draft_count ?? 0 },
            changedSince,
          };
    // The staff member who uploaded a specimens file records its determinations, unless viewing as somebody else.
    const determinations =
      outcome.kind !== "staff" || outcome.dets === null
        ? null
        : {
            digest: outcome.dets.digest,
            canApply: c.get("admin") && row.uploaded_by === c.get("session").personId && applied_at === null && outcome.dets.lines.length > 0,
            ready: outcome.dets.lines.length,
            by: outcome.dets.by,
            applied: applied_at === null ? null : { at: applied_at, by: row.uploader, count: draft_count ?? 0, split: outcome.noted.summary.recordedSplit },
            changedSince,
            busy: samplesNotice === "conflict",
          };
    // The staff member who uploaded a samples file applies it, unless viewing as somebody else.
    const samples =
      outcome.kind !== "samples"
        ? null
        : {
            digest: outcome.plan === null ? "" : digestOf(outcome.plan),
            canApply:
              c.get("admin") &&
              row.uploaded_by === c.get("session").personId &&
              applied_at === null &&
              (() => {
                const k = outcome.noted.summary.counts;
                return k.newReady.active + k.newReady.settled + k.newReady.unplaced + k.newHeld.active + k.newHeld.settled + k.newHeld.unplaced > 0 || (() => { const x = outcome.noted.summary.changes?.samples; return x !== undefined && x.active + x.settled + x.unplaced > 0; })();
              })(),
            applied: applied_at === null ? null : { at: applied_at, by: row.uploader },
            notice: samplesNotice === "conflict" ? null : samplesNotice,
            stoppedRow: stopped_row,
            canAddPeople: c.get("admin") && row.uploaded_by === c.get("session").personId && applied_at === null,
            collectorForm: addedPeople?.form ?? new Map(),
            collectorMore: addedPeople?.more ?? new Map(),
            collectorRefusals: addedPeople?.refusals ?? null,
            canRetry: c.get("admin") && stopped_row !== null,
            stoppedNote: stopped_row === null ? null : (outcome.outcomes.find((o) => o.outcome === "pending" && o.detail !== null)?.detail ?? null),
            // Not while the job is still working on it: rows pending and the upload not stopped.
            canUndo:
              c.get("admin") &&
              outcome.noted.summary.outcomes !== null &&
              outcome.noted.summary.outcomes.created > outcome.noted.summary.outcomes.deleted &&
              !(outcome.noted.summary.outcomes.pending > 0 && stopped_row === null),
          };
    // While rows wait for the job, the page asks again by itself, so the progress it shows moves.
    // Not once the job has stopped on the upload: nothing will move until staff press Try again.
    if (outcome.kind === "samples" && outcome.noted.summary.outcomes !== null && outcome.noted.summary.outcomes.pending > 0 && stopped_row === null) c.header("Refresh", "5");
    return c.html(
      await page(
        c,
        m.uploads.page.title(row.file_name),
        <UploadPreview
          m={m}
          upload={upload}
          unrecognised={(outcome.plan ?? kept.upload).unrecognised}
          otherSheets={(outcome.plan ?? kept.upload).otherSheets}
          volunteer={volunteer}
          staffSummary={outcome.kind === "staff" ? outcome.noted.summary : null}
          samplesSummary={outcome.kind === "samples" ? outcome.noted.summary : null}
          samples={samples}
          determinations={determinations}
          staff={c.get("admin")}
          notesCopy={kept.upload.format === "xlsx" && !canAnnotate(kept.bytes, kept.upload.sheetName).ok}
          legacyFormat={kept.upload.layout.legacy === true}
        />,
      ),
    );
  };

  /** The upload's row and its kept file read again, as the uploader's kind of file now, or the response that says why not. */
  const openUpload = async (c: Context<AppEnv>) => {
    const refused = uploadsGate(c);
    if (refused !== null) return { response: refused };
    const row = await visibleUpload(c, Number(c.req.param("id")));
    if (row === null) return { response: errorResponse(c, "notFound", { message: c.get("m").uploads.page.notFound }) };
    // Someone made staff since keeps a file whose versions are a volunteer's, so its rows read as changed since and
    // none of it is saved; one no longer staff has staff's file, read as staff's.
    const kept = await readKept(c, row, layoutFor(await isStaff(row.uploaded_by)));
    if (kept.problem !== undefined) return { response: kept.problem };
    return { row, kept };
  };

  app.get("/uploads/:id{[0-9]+}", async (c) => {
    const opened = await openUpload(c);
    if (opened.response !== undefined) return opened.response;
    return previewPage(c, opened.row, opened.kept, await uploadOutcome(c, opened.row, opened.kept));
  });

  // The person's own file handed back with a note on each row, in a column added after its last, which an upload of
  // the file does not read (src/app/upload-notes.ts, src/app/xlsx-annotate.ts). Worked out again each time, so after
  // saving, the rows saved read as the same as Beeline has, and the rest keep their notes.
  app.get("/uploads/:id{[0-9]+}/notes", async (c) => {
    const opened = await openUpload(c);
    if (opened.response !== undefined) return opened.response;
    const { row, kept } = opened;
    const outcome = await uploadOutcome(c, row, kept, { full: true });
    const reread = async (patched: Uint8Array) => {
      const again = await parseUpload(patched, uploadReadLimits, kept.upload.layout);
      return again.ok ? again.upload : null;
    };
    const { bytes } = await notesFile(db, c.get("m"), kept.bytes, kept.upload, outcome.noted.notes, outcome.kind === "samples" ? "samples" : outcome.kind === "staff" ? "staff" : "volunteer", reread);
    // A CSV comes back as a CSV.
    const csv = kept.upload.format === "csv";
    return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
      "content-type": csv ? "text/csv; charset=utf-8" : XLSX_CONTENT_TYPE,
      "content-disposition": `attachment; filename="beeline-upload-${row.entity_id}-with-notes.${csv ? "csv" : "xlsx"}"`,
    });
  });

  // Saving a volunteer's identifications. The plan is worked out before the drafts' turn, since for a file of
  // thousands of rows that takes tens of seconds and the turn holds every save on Identify specimens; it is saved
  // only if it is the plan the page showed (the form carries its digest). In the turn, what the plan read of the
  // specimens it will write is read again (draftState), which is quick, and if any of it changed nothing is saved
  // and the page shows how things stand now. The drafts and the row saying the upload was saved go in one
  // transaction, whose key stops a second submission saving them twice.
  app.post("/uploads/:id{[0-9]+}/apply", async (c) => {
    const refused = uploadsGate(c);
    if (refused !== null) return refused;
    const m = c.get("m");
    const row = await visibleUpload(c, Number(c.req.param("id")));
    // Only the person who uploaded a volunteer's file saves it; staff applying a file is not built.
    if (row === null || row.uploaded_by !== c.get("session").personId || (await isStaff(row.uploaded_by))) {
      return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    }
    if (row.applied_at !== null) return c.redirect(uploadHref(row.entity_id), 303);
    const asked = String((await c.req.formData()).get("digest") ?? "");
    const kept = await readKept(c, row, VOLUNTEER_LAYOUT);
    if (kept.problem !== undefined) return kept.problem;
    if (kept.staffFile || kept.upload.layout.kind === "samples") return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    const { who } = draftWho(c, row);
    const applied = async () =>
      (await db.selectFrom("upload_applied").select("upload_id").where("upload_id", "=", row.entity_id).executeTakeFirst()) !== undefined;
    // A second submission of the same page whose plan was worked out after the first saved sees the saved rows as the
    // same as Beeline has, and a plan that changed: it is told what was saved, not that nothing was (an independent
    // review).
    const stale = async () =>
      (await applied()) ? c.redirect(uploadHref(row.entity_id), 303) : previewPage(c, row, kept, await uploadOutcome(c, row, kept), true);
    // What saving depends on, read before the plan is worked out, over every bee the file names: a change made on
    // Identify specimens while the plan is worked out is then seen in the turn below (an independent review).
    const ids = fileSpecimenIds(kept.upload);
    const state = await draftState(db, who, ids);
    await uploadApplyPause?.(row.entity_id);
    const drafts = await volunteerDrafts(c, row, kept.upload);
    if (drafts.digest !== asked || drafts.lines.length === 0) return stale();
    const saved = await inDraftTurn(async () => {
      // A second submission of the same page, which waited its turn behind the first: already saved.
      if (await applied()) return true;
      if ((await draftState(db, who, ids)) !== state) return false;
      const now = new Date();
      await db.transaction().execute(async (trx) => {
        await trx
          .insertInto("upload_applied")
          .values({ upload_id: row.entity_id, applied_by: who.determinerId, applied_at: now.toISOString(), draft_count: drafts.lines.length })
          .execute();
        await saveDraftsInTurn(trx, who.personId, who.determinerId, drafts.lines.map((l) => l.write), now);
      });
      return true;
    });
    return saved ? c.redirect(uploadHref(row.entity_id), 303) : stale();
  });

  // Recording a staff member's determinations (beeline-kgyd.14). The plan is worked out again from the kept file and must
  // be the plan the page showed (the form carries its digest). The row saying the upload was applied and the new
  // determinations go in one transaction; the row's key stops a second submission recording them twice, and the
  // transaction records nothing if a specimen's determination of record is no longer the one the plan was made against.
  app.post("/uploads/:id{[0-9]+}/apply-determinations", async (c) => {
    const refused = uploadsGate(c);
    if (refused !== null) return refused;
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    const row = await visibleUpload(c, Number(c.req.param("id")));
    if (row === null || !c.get("admin") || row.uploaded_by !== c.get("session").personId || !(await isStaff(row.uploaded_by))) {
      return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    }
    if (row.applied_at !== null) return c.redirect(uploadHref(row.entity_id), 303);
    const asked = String((await c.req.formData()).get("digest") ?? "");
    const kept = await readKept(c, row, layoutFor(true));
    if (kept.problem !== undefined) return kept.problem;
    if (!kept.staffFile || kept.upload.layout.kind !== "specimens") return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    const applied = async () => (await db.selectFrom("upload_applied").select("upload_id").where("upload_id", "=", row.entity_id).executeTakeFirst()) !== undefined;
    // A second submission whose page was worked out after the first recorded sees the recorded rows as the same as Beeline has: it is told what was recorded.
    const stale = async () => ((await applied()) ? c.redirect(uploadHref(row.entity_id), 303) : previewPage(c, row, kept, await uploadOutcome(c, row, kept), true));
    const compared = await comparePlan(db, kept.upload, { uploader: row.uploaded_by, ...legacyDep });
    let dets: Awaited<ReturnType<typeof determinationPlan>>;
    try {
      dets = await determinationPlan(db, compared, { turn: inDraftTurn });
    } catch (err) {
      // The plan's trial of the names to add lost a write conflict twice: nothing was recorded, and choosing Record again will do.
      if (isWriteConflict(err)) return c.text(m.uploads.page.determinationsConflict, 409);
      throw err;
    }
    if (dets.digest !== asked || dets.lines.length === 0) return stale();
    // One turn at a time, the turn that saves a volunteer's drafts (src/app/determine.ts): two recordings cannot both write.
    let recorded = false;
    try {
      recorded = await inDraftTurn(async () => {
        if (await applied()) return true;
        const now = new Date();
        return db.transaction().execute(async (trx) => {
          await trx.insertInto("upload_applied").values({ upload_id: row.entity_id, applied_by: row.uploaded_by, applied_at: now.toISOString(), draft_count: dets.lines.length }).execute();
          const done = await recordWithAdoptions(trx, dets.lines, { uploadId: row.entity_id, fileName: row.file_name, uploadedAt: new Date(row.uploaded_at), sheet: kept.upload.sheetName, now });
          // Throwing rolls back the row saying the upload was applied with the rest.
          if (!done) throw new StalePlan();
          return true;
        });
      });
    } catch (err) {
      if (err instanceof StalePlan) return stale();
      // A second submission got there first: the key on the upload's row refused this one.
      if (await applied()) return c.redirect(uploadHref(row.entity_id), 303);
      // Lost a write to a job that was working on the same rows: nothing was recorded, and trying again will do.
      if (isWriteConflict(err)) return c.html(await (await previewPage(c, row, kept, await uploadOutcome(c, row, kept), false, "conflict")).text(), 409);
      throw err;
    }
    return recorded ? c.redirect(uploadHref(row.entity_id), 303) : stale();
  });

  /**
   * Adds the people staff chose from the collectors a samples file names that Beeline doesn't know, or links a name to
   * a person who is already here (beeline-kgyd.4.13). An action of its own, not part of applying: the preview that
   * follows is the ordinary one, so applying makes exactly what it shows. Every choice is checked before anyone is
   * written; the people are then added through `commitDecisions` as /people/new adds one, less the iNaturalist
   * account, and each is linked to its name in the same turn. In its turn behind every other decision about a person,
   * and behind Apply, which claims the file in a turn too: whether the file is applied is read inside the turn, so a
   * link is never written after the file was claimed. Each name chosen is judged again inside the turn against the store as
   * it is then (`changedNames`): one that now reaches a person or has a link is not written, and nothing is. The reason
   * on a new person's overlay rows names the upload, which is that person's history. A person made whose link then
   * failed is not looked for: they share the name's family name, so they are among the choices the next page offers.
   * Refusals are drawn after the turn, outside the queue.
   */
  app.post("/uploads/:id{[0-9]+}/add-collectors", async (c) => {
    const refused = uploadsGate(c);
    if (refused !== null) return refused;
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    const row = await visibleUpload(c, Number(c.req.param("id")));
    if (row === null || row.uploaded_by !== c.get("session").personId || !c.get("admin")) {
      return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    }
    if (conn === undefined) return c.text("This instance cannot enter samples.", 503);
    if (row.applied_at !== null) return c.redirect(uploadHref(row.entity_id), 303);
    const body = await c.req.formData();
    const kept = await readKept(c, row, layoutFor(true));
    if (kept.problem !== undefined) return kept.problem;
    if (kept.upload.layout.kind !== "samples") return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    const p = m.uploads.page;
    const field = (name: string) => String(body.get(name) ?? "").trim();
    // The file is planned outside the queue every decision about a person takes, as Apply does it: planning a large file
    // is slow and sign-ins wait on that queue. What is read before planning is a marker: the count of this upload's
    // collector links (rows are only ever added) and the count and highest id of the people (people are only ever added),
    // so a link written or a person added elsewhere meanwhile is seen in the turn, which then refuses as changed. What
    // must see the people as they are now (the checks that a name is taken) is read inside the turn.
    const marker = async () => {
      const links = await db.selectFrom("upload_collector").select((eb) => eb.fn.countAll<number>().as("n")).where("upload_id", "=", row.entity_id).executeTakeFirstOrThrow();
      const people = await db.selectFrom("person").select((eb) => [eb.fn.countAll<number>().as("n"), eb.fn.max("entity_id").as("top")]).executeTakeFirstOrThrow();
      return `${Number(links.n)}/${Number(people.n)}/${Number(people.top ?? 0)}`;
    };
    const before = await marker();
    const outcome = await uploadOutcome(c, row, kept);
    if (outcome.kind !== "samples" || outcome.plan === null) return errorResponse(c, "notFound", { message: p.notFound });
    const plan = outcome.plan;
    await uploadApplyPause?.(row.entity_id);
    const turn = await oneDecisionAtATime(async () => {
      // Read again inside the turn: Apply may have claimed the file while this waited, and nothing is written after.
      if (await isApplied(row.entity_id)) return { applied: true as const };
      if ((await marker()) !== before) return { changed: true as const };
      // A name the file has and a link by id can place; one the page cannot place is not offered, and a request for it is not read.
      const offered = new Map(plan.unknownCollectors.filter((g) => g.linkable).map((g) => [g.key, g]));
      const form = new Map<string, CollectorFormState>();
      const choices: CollectorChoice[] = [];
      const refusals: CollectorRefusal[] = [];
      const more = new Map<string, number[]>();
      const people = await readPeople(conn);
      // A choice for a name that is no longer offered (another tab linked it) is not ignored: it is a no-op only where it
      // picks the person the name is linked to now. Otherwise nothing is written for the whole request.
      const links = await readLinks(conn, row.entity_id);
      for (const name of new Set([...body.keys()].filter((k) => k.startsWith("choice:")))) {
        const key = name.slice("choice:".length);
        const picked = field(name);
        if (offered.has(key) || picked === "" || picked === "leave") continue;
        const current = links.get(key);
        let same = false;
        if (current !== undefined && current.person_id !== null) {
          if (picked === "other") {
            const found = await resolveOther(conn, people, field(`other:${key}`));
            same = "personId" in found && found.personId === current.person_id;
          } else if (picked === "add") {
            // Adding again what the link already says: the person was added with exactly these names.
            const display = displayNameOf({ given: field(`given:${key}`), family: field(`family:${key}`) });
            same = people.some((x) => x.person_id === current.person_id && x.display_name === display);
          } else same = picked === `person:${current.person_id}`;
        }
        if (!same) return { changed: true as const };
      }
      const asking: ChosenName[] = [];
      for (const [key, group] of offered) {
        const choice = field(`choice:${key}`);
        const asked: CollectorFormState = { choice: choice === "" ? "leave" : choice, other: field(`other:${key}`), given: field(`given:${key}`), family: field(`family:${key}`) };
        form.set(key, asked);
        if (asked.choice !== "leave") asking.push({ key, spellings: group.spellings, add: asked.choice === "add" });
        if (asked.choice === "add") {
          if (group.addable) choices.push({ key, add: { given: asked.given, family: asked.family } });
        } else if (asked.choice === "other") {
          const found = await resolveOther(conn, people, asked.other);
          if ("personId" in found) choices.push({ key, existing: found.personId });
          else if (found.reason === "empty") refusals.push({ key, reason: "other_empty" });
          else if (found.reason === "nobody") refusals.push({ key, reason: "other_nobody", typed: asked.other });
          else {
            refusals.push({ key, reason: "other_many", typed: asked.other });
            more.set(key, found.more);
          }
        } else if (asked.choice !== "leave") {
          const id = /^person:(\d{1,10})$/.exec(asked.choice)?.[1];
          if (id === undefined) refusals.push({ key, reason: "not_a_person", id: asked.choice.replace(/^person:/, "") });
          else choices.push({ key, existing: Number(id) });
        }
      }
      // What the marker cannot see, such as a person renamed meanwhile: each name chosen is read as it is now, so that
      // nothing is written for a name that has since come to reach somebody or was linked.
      if ((await changedNames(conn, people, row.entity_id, asking)).length > 0) return { changed: true as const };
      const author = c.get("session").login;
      const by = c.get("session").personId;
      const reasonFor = p.collectorAddedReason(row.entity_id, row.file_name);
      const overlayNow = async () => mergeOverlays(await readOverlay(CURATED_OVERLAY), await readOverlay(overlayPath));
      refusals.push(...(await checkChoices(conn, people, choices, await overlayNow())));
      const say = (r: CollectorRefusal): string => {
        const name = offered.get(r.key)!.name;
        switch (r.reason) {
          case "other_empty":
            return p.collectorRefusedOtherEmpty(name);
          case "other_nobody":
            return p.collectorRefusedOtherNobody(name, r.typed);
          case "other_many":
            return p.collectorRefusedOtherMany(name, r.typed);
          case "name_part":
            return p.collectorRefusedPart(name);
          case "not_a_name":
            return p.collectorRefusedNotName(name, r.name);
          case "not_a_person":
            return p.collectorRefusedNotPerson(name, r.id);
          case "twice":
            return p.collectorRefusedTwice(name, r.name);
          case "taken":
            return p.collectorRefusedTaken(name, r.name);
        }
      };
      if (refusals.length > 0) return { shown: { form, refusals: { lead: p.collectorsRefused, lines: refusals.map(say) }, more: new Map(await Promise.all([...more].map(async ([k, ids]) => [k, await describePeople(conn, ids)] as const))) } };
      const link = (key: string, personId: number, created: boolean) => writeLink(db, { uploadId: row.entity_id, key, name: offered.get(key)!.name, personId, created, by });
      for (const choice of choices.filter((x) => x.existing !== undefined)) await link(choice.key, choice.existing!, false);
      const notes: string[] = [];
      for (const choice of choices.filter((x) => x.add !== undefined && x.existing === undefined)) {
        const name = offered.get(choice.key)!.name;
        const display = displayNameOf(choice.add!);
        const rows = newPersonRows(choice.add!, author, reasonFor);
        const found = async () => (await db.selectFrom("person").select("entity_id").where("display_name", "=", display).executeTakeFirst())?.entity_id ?? null;
        const made = await commitDecisions({ rows, ref: rows[0]!.person_ref, author, reason: reasonFor, personId: null, boundBefore: null, findAfter: found });
        // The name was checked as nobody's inside this turn, so whoever has it now is the person just made, even where a row was reported against.
        if (made.personId === null) return { shown: { form, refusals: { lead: null, lines: [...notes, p.collectorNotMade(name, made.problem ?? "the person was not made")] } } };
        await link(choice.key, made.personId, true);
        if (made.problem !== null) notes.push(p.collectorMadeWithProblem(name, made.problem));
      }
      if (notes.length > 0) return { shown: { form: new Map(), refusals: { lead: null, lines: notes } } };
      return { done: true as const };
    });
    if ("applied" in turn || "done" in turn) return c.redirect(uploadHref(row.entity_id), 303);
    // Planned again for the page, outside the queue.
    if ("changed" in turn) return c.html(await (await previewPage(c, row, kept, await uploadOutcome(c, row, kept), false, "changed")).text(), 409);
    return c.html(await (await previewPage(c, row, kept, await uploadOutcome(c, row, kept), false, null, turn.shown)).text(), 409);
  });

  /**
   * Changes or removes the link between a name in a samples file and a person, until the file is applied (Peter,
   * 2026-12-17). A change or a removal is a row of its own in `upload_collector` and the newest counts; a person the
   * upload added stays in Beeline. In the same turn as every other decision about a person, reading again inside it
   * whether the file was applied.
   */
  app.post("/uploads/:id{[0-9]+}/collector-link", async (c) => {
    const refused = uploadsGate(c);
    if (refused !== null) return refused;
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    const row = await visibleUpload(c, Number(c.req.param("id")));
    if (row === null || row.uploaded_by !== c.get("session").personId || !c.get("admin")) {
      return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    }
    if (conn === undefined) return c.text("This instance cannot enter samples.", 503);
    if (row.applied_at !== null) return c.redirect(uploadHref(row.entity_id), 303);
    const body = await c.req.formData();
    const kept = await readKept(c, row, layoutFor(true));
    if (kept.problem !== undefined) return kept.problem;
    if (kept.upload.layout.kind !== "samples") return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    const p = m.uploads.page;
    const key = String(body.get("key") ?? "");
    const remove = body.get("action") === "remove";
    const choice = String(body.get(`choice:${key}`) ?? "").trim();
    const typed = String(body.get(`other:${key}`) ?? "").trim();
    // The number of the link row the form displayed.
    const shownSeq = Number(body.get("seq") ?? "");
    const turn = await oneDecisionAtATime(async () => {
      if (await isApplied(row.entity_id)) return { applied: true as const };
      const current = (await readLinks(conn, row.entity_id)).get(key);
      // Only a link that counts now can be changed; a stale form is as if nothing was asked.
      if (current === undefined) return { done: true as const };
      // The link was changed or removed from another page since this one was drawn: nothing is written, and the page shows the link as it is.
      if (current.seq !== shownSeq) return { lines: [p.collectorLinkChangedSince(current.name)], state: null, more: [] as number[] };
      if (!remove) {
        const people = await readPeople(conn);
        let person: number;
        if (choice === "other") {
          const found = await resolveOther(conn, people, typed);
          if ("personId" in found) person = found.personId;
          else {
            const reason = found.reason === "empty" ? p.collectorRefusedOtherEmpty(current.name) : found.reason === "nobody" ? p.collectorChangeNobody(current.name, typed) : p.collectorRefusedOtherMany(current.name, typed);
            return { lines: [reason], state: { choice, other: typed, given: "", family: "" }, more: found.reason === "many" ? found.more : [] };
          }
        } else {
          const id = /^person:(\d{1,10})$/.exec(choice)?.[1];
          // Nothing chosen is nothing asked: the form was sent with the radio buttons untouched.
          if (choice === "") return { done: true as const };
          if (id === undefined || !people.some((x) => x.person_id === Number(id))) return { lines: [p.collectorRefusedNotPerson(current.name, choice.replace(/^person:/, ""))], state: { choice, other: typed, given: "", family: "" }, more: [] };
          person = Number(id);
        }
        if (person === current.person_id) return { done: true as const };
        await writeLink(db, { uploadId: row.entity_id, key, name: current.name, personId: person, created: false, by: c.get("session").personId });
        return { done: true as const };
      }
      await writeLink(db, { uploadId: row.entity_id, key, name: current.name, personId: null, created: false, by: c.get("session").personId });
      return { done: true as const };
    });
    if ("applied" in turn || "done" in turn) return c.redirect(uploadHref(row.entity_id), 303);
    const more = new Map([[key, await describePeople(conn, turn.more)]]);
    // A link that changed meanwhile is shown as it is now, with its Change form closed; a refusal keeps what was asked.
    const shown = { form: new Map(turn.state === null ? [] : [[key, turn.state]]), refusals: { lead: turn.state === null ? null : p.collectorLinkRefused, lines: turn.lines }, more };
    return c.html(await (await previewPage(c, row, kept, await uploadOutcome(c, row, kept), false, null, shown)).text(), 409);
  });

  // Applying a staff member's samples file (beeline-kgyd.4.10): its new rows become trap samples. The plan is worked
  // out again and must be the plan the page showed (the form carries its digest); then, in one transaction, the upload
  // is claimed (its key stops a second submission) and one pending row is queued for each row to make, with exactly
  // what to write. The apply-uploads job does the rows, one at a time. Refused while viewing as somebody else, for
  // anyone but the staff member who uploaded the file. Accepted while the nightly or the weekly sweep runs: the job waits its
  // turn, and checks each row again when it comes.
  app.post("/uploads/:id{[0-9]+}/apply-samples", async (c) => {
    const refused = uploadsGate(c);
    if (refused !== null) return refused;
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    const row = await visibleUpload(c, Number(c.req.param("id")));
    if (row === null || row.uploaded_by !== c.get("session").personId || !c.get("admin")) {
      return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    }
    if (conn === undefined || printWriter === undefined) return c.text("This instance cannot enter samples.", 503);
    if (row.applied_at !== null) return c.redirect(uploadHref(row.entity_id), 303);
    const body = await c.req.formData();
    const asked = String(body.get("digest") ?? "");
    const anyway = new Set(
      body
        .getAll("anyway")
        .map((v) => Number(v))
        .filter((v) => Number.isInteger(v)),
    );
    const obasChecked = body.get("obas") === "1";
    // The kinds of change ticked. A form that does not say which were shown (kinds_shown) has the page's own defaults.
    const kinds = body.get("kinds_shown") === "1" ? new Set(body.getAll("kind").filter((k): k is SamplesUnit => (SAMPLES_UNITS as readonly unknown[]).includes(k))) : undefined;
    const kept = await readKept(c, row, layoutFor(true));
    if (kept.problem !== undefined) return kept.problem;
    if (kept.upload.layout.kind !== "samples") return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    const showing = async (notice: "changed" | "nothing_ticked" | "confirm_elsewhere") => {
      // A second submission whose page was worked out after the first claimed the file: told what was done, not that nothing was.
      if (await isApplied(row.entity_id)) return c.redirect(uploadHref(row.entity_id), 303);
      return c.html(await (await previewPage(c, row, kept, await uploadOutcome(c, row, kept, { createAnyway: anyway, obasChecked, kinds }), false, notice)).text(), 409);
    };
    // The file is planned outside the queue every decision about a person takes, since planning a large file is slow and
    // sign-ins wait on that queue. Only the claim is in a turn of it: there, the count of this upload's collector links
    // (rows are only ever added) must be what it was before planning, so a collector added or linked from the preview
    // meanwhile (which reads inside its own turn whether the file is applied) makes this refuse as changed, and one added
    // after the claim is refused there. The page for a refusal is drawn after.
    const linkCount = async () =>
      Number((await db.selectFrom("upload_collector").select((eb) => eb.fn.countAll<number>().as("n")).where("upload_id", "=", row.entity_id).executeTakeFirstOrThrow()).n);
    const linksBefore = await linkCount();
    const outcome = await uploadOutcome(c, row, kept, { createAnyway: anyway, obasChecked, kinds });
    const verdict = await (async (): Promise<{ notice: "missing" | "changed" | "nothing_ticked" | "confirm_elsewhere" } | { notice?: undefined; claimed: Awaited<ReturnType<typeof claimUpload>> }> => {
      if (outcome.kind !== "samples" || outcome.plan === null) return { notice: "missing" as const };
      if (digestOf(outcome.plan) !== asked) return { notice: "changed" as const };
      // The page is as it was shown, and every new row that could be made waits for a tick that was not given.
      if (rowsToApply(outcome.plan).length === 0 && unitsToApply(outcome.plan).length === 0) return { notice: "nothing_ticked" as const };
      // Records of programs the person does not lead are changed only once they have said they know it (beeline-kgyd.13).
      // The page asks with a box, and this is the check that does not rely on the page.
      // The box carries the codes of the programs the page named (codes are letters and digits, so `;` joins them): every
      // program applying would change outside the person's own must be among them, so one that comes in after the page was
      // shown is asked about again.
      const confirmed = new Set(String(body.get("confirm_elsewhere") ?? "").split(";"));
      if ((outcome.plan.otherPrograms ?? []).some((o) => !confirmed.has(o.code))) return { notice: "confirm_elsewhere" as const };
      const plan = outcome.plan;
      await uploadApplyPause?.(row.entity_id);
      return oneDecisionAtATime(async () => {
        if ((await linkCount()) !== linksBefore) return { notice: "changed" as const };
        return { claimed: await claimUpload(db, { uploadId: row.entity_id, appliedBy: c.get("session").personId, plan, now: new Date(), messages: m }) };
      });
    })();
    if (verdict.notice !== undefined) {
      if (verdict.notice === "missing") return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
      return showing(verdict.notice);
    }
    const claimed = verdict.claimed;
    // Started now, and if something else is running, by the scheduler's tick as soon as it is done.
    if (claimed !== null) await jobsDep.start(APPLY_JOB);
    return c.redirect(uploadHref(row.entity_id), 303);
  });

  // After the job stopped on an upload because something went wrong (it has been reported), staff choose Try again: the
  // mark is cleared and the job started, and it carries on from the row it stopped at.
  app.post("/uploads/:id{[0-9]+}/apply-samples/retry", async (c) => {
    const refused = uploadsGate(c);
    if (refused !== null) return refused;
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    const row = await visibleUpload(c, Number(c.req.param("id")));
    if (row === null) return errorResponse(c, "notFound", { message: m.uploads.page.notFound });
    // Only an upload that is stopped can be tried again; any staff member may, not only the one who applied it.
    if (await clearStopped(db, row.entity_id)) await jobsDep.start(APPLY_JOB);
    return c.redirect(uploadHref(row.entity_id), 303);
  });

  // Deleting the samples an upload made, for staff (Peter, 2026-11-19): a page that says what goes, then a form. Every
  // sample the upload created that the single delete still allows is deleted as it does, each in its own turn of the
  // sample's queue and each recorded in sample_deletion; the rest are listed with why. Not while the job is working on
  // the upload. The upload's own record of what it made stays.
  const undoGate = async (c: Context<AppEnv>, writing: boolean) => {
    const m = c.get("m");
    const refused = uploadsGate(c) ?? (await deleteGate(c, writing));
    if (refused !== null) return { response: refused };
    const row = await visibleUpload(c, Number(c.req.param("id")));
    if (row === null || row.applied_at === null) return { response: errorResponse(c, "notFound", { message: m.uploads.page.notFound }) };
    const outcomes = await readOutcomes(db, row.entity_id);
    const working = row.stopped_row === null && outcomes.some((o) => o.outcome === "pending");
    return { row, outcomes, working };
  };
  app.get("/uploads/:id{[0-9]+}/delete-samples", async (c) => {
    const gate = await undoGate(c, false);
    if (gate.response !== undefined) return gate.response;
    const m = c.get("m");
    return c.html(await page(c, m.uploads.page.undo.title, <UploadUndo m={m} uploadId={gate.row.entity_id} fileName={gate.row.file_name} result={null} working={gate.working} />));
  });
  app.post("/uploads/:id{[0-9]+}/delete-samples", async (c) => {
    const gate = await undoGate(c, true);
    if (gate.response !== undefined) return gate.response;
    const m = c.get("m");
    if (gate.working) return c.html(await page(c, m.uploads.page.undo.title, <UploadUndo m={m} uploadId={gate.row.entity_id} fileName={gate.row.file_name} result={null} working />), 409);
    // Nothing more is made from an upload that is being undone: its rows still waiting are settled first, in the same step.
    await settleUndone(db, gate.row.entity_id);
    // Read again after settling: a "Try again" pressed meanwhile may have made a sample the first read did not see.
    const settled = await readOutcomes(db, gate.row.entity_id);
    let deleted = 0;
    const couldNot: Array<{ number: string; why: string }> = [];
    for (const o of settled) {
      if (o.outcome !== "created" || o.sample_id === null || o.deleted) continue;
      const id = o.sample_id;
      const result = await onSample(id, () => deleteTrapSample(printWriter!, id, c.get("session").personId, `Undo of upload ${gate.row.entity_id}`));
      if ("deleted" in result) {
        deleted++;
        console.log(`trap sample ${result.deleted} (id ${id}) deleted with the samples of upload ${gate.row.entity_id} by ${c.get("session").login}`);
      } else if (result.refused !== "not_found") {
        couldNot.push({ number: o.sample_number ?? String(id), why: m.trapSample.delete.refused[result.refused] ?? result.refused });
      }
    }
    return c.html(await page(c, m.uploads.page.undo.title, <UploadUndo m={m} uploadId={gate.row.entity_id} fileName={gate.row.file_name} result={{ deleted, couldNot }} working={false} />));
  });

  // One program-year's Darwin Core archive, as the dwc-archives job wrote
  // it (src/app/program-archives.ts), for staff to review (Peter, 2026-10-23). Only a file the manifest names for this program is served: the name starts with the
  // program's code, so that one program's lead cannot fetch another's by its name.
  // A program's checklist (beeline-024a) and its archive of every year
  // (beeline-9bnm) are served the same way, each by its own name.
  app.get("/programs/:code/data/dwca/:file{[A-Za-z0-9]+-(\\d{4}|checklist|all)\\.zip}", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    // The archives are for admins only, not for the program's leads (Peter, 2026-11-30): a lead gets the not-found answer.
    if (!gate.program.admin) return errorResponse(c, "notFound");
    const name = c.req.param("file");
    const manifest = await readArchiveManifest(exportsDir());
    const year = manifest?.entries.find((e) => e.file === name && e.program === gate.program.code);
    const checklist = manifest?.checklists?.find((e) => e.file === name && e.program === gate.program.code);
    const allYears = manifest?.allYears?.find((e) => e.file === name && e.program === gate.program.code);
    const download =
      year !== undefined
        ? `${year.program}-${year.year}`
        : checklist !== undefined
          ? `${checklist.program}-checklist`
          : allYears !== undefined
            ? `${allYears.program}-all-years`
            : null;
    if (download === null) return errorResponse(c, "notFound");
    const head = headRefused(c);
    if (head) return head;
    const path = join(archiveDir(exportsDir()), name);
    let handle;
    try {
      handle = await open(path, "r");
    } catch {
      return errorResponse(c, "notFound");
    }
    let st;
    try {
      st = await handle.stat();
    } catch (err) {
      await handle.close();
      throw err;
    }
    return c.body(Readable.toWeb(handle.createReadStream({ autoClose: true })) as ReadableStream, 200, {
      "content-type": "application/zip",
      "content-length": String(st.size),
      "content-disposition": `attachment; filename="beeline-${download}-dwca.zip"`,
      "cache-control": "no-store",
    });
  });

  // The old Beeline's records new Beeline held back, and why (beeline-cel0),
  // read live: half a second to a second on the production store.
  // On /exports only the records no program owns; each program's own are on its Data tab (beeline-xazg).
  app.get("/exports/held-back", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    return c.html(await page(c, m.heldBack.title, <HeldBackPage m={m} heldBack={await heldBackRecords(db, UNOWNED_PROGRAMS)} />));
  });

  // What new Beeline changed in the old Beeline's records (beeline-eznn),
  // as the legacy-changes job last worked it out: the comparison takes
  // a minute and most of a gigabyte, so it is never run on request.
  app.get("/exports/changes", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const summary = await readChangesSummary(exportsDir());
    return c.html(
      await page(c, m.legacyChanges.title, <LegacyChangesPage m={m} summary={summary === null ? null : summaryFor(summary, UNOWNED_PROGRAMS)} />),
    );
  });

  // One line's CSV from the night the page named, which the job keeps for a
  // night after the next is written, so a page loaded before a run still
  // downloads what it shows: only a night's folder and a line's file, by
  // name, and by one handle.
  app.get("/exports/changes/:generation/:file{[a-z_]+(?:\\.unowned)?\\.csv}", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const generation = c.req.param("generation");
    const head = headRefused(c);
    if (head) return head;
    const name = c.req.param("file");
    const line = LINES.find((l) => l.download === undefined && (lineFile(l.id) === name || lineUnownedFile(l.id) === name));
    if (!GENERATION.test(generation) || line === undefined) return errorResponse(c, "notFound");
    let handle;
    try {
      handle = await open(join(changesDir(exportsDir()), generation, name), "r");
    } catch {
      return errorResponse(c, "notFound");
    }
    let st;
    try {
      st = await handle.stat();
    } catch (err) {
      await handle.close();
      throw err;
    }
    return c.body(Readable.toWeb(handle.createReadStream({ autoClose: true })) as ReadableStream, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-length": String(st.size),
      "content-disposition": `attachment; filename="beeline-changed-${line.id.replaceAll("_", "-")}-${generation.slice(0, 10)}.csv"`,
    });
  });

  app.get("/exports/held-back.csv", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const held = await heldBackCsvRows(db, c.get("m"), UNOWNED_PROGRAMS);
    if (held === null) return errorResponse(c, "notFound");
    return csv(c, toCsv(held.header, held.rows), "beeline-held-back");
  });

  // --- A program's old Beeline records on its Data tab (beeline-xazg): its own occurrences file, and the held-back and
  // changes pages cut to its records. The same access as the tab (dataGate); the program in the address is the only one
  // whose rows are read, so a lead of one program is never sent another's.
  app.get("/programs/:code/data/held-back", async (c) => {
    const gate = await dataGate(c, { acts: false });
    if (gate instanceof Response) return gate;
    const m = c.get("m");
    c.header("cache-control", "no-store");
    return c.html(await page(c, m.heldBack.title, <HeldBackPage m={m} heldBack={await heldBackRecords(db, gate.program.groups)} program={gate.program} />));
  });

  app.get("/programs/:code/data/held-back.csv", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    const held = await heldBackCsvRows(db, c.get("m"), gate.program.groups);
    if (held === null) return errorResponse(c, "notFound");
    // Not kept by a browser or a shared cache: nothing under the Data tab is.
    c.header("cache-control", "no-store");
    return csv(c, toCsv(held.header, held.rows), `beeline-held-back-${gate.program.code}`);
  });

  app.get("/programs/:code/data/changes", async (c) => {
    const gate = await dataGate(c, { acts: false });
    if (gate instanceof Response) return gate;
    const m = c.get("m");
    const summary = await readChangesSummary(exportsDir());
    c.header("cache-control", "no-store");
    return c.html(
      await page(
        c,
        m.legacyChanges.title,
        <LegacyChangesPage m={m} summary={summary === null ? null : summaryFor(summary, gate.program.groups)} program={gate.program} />,
      ),
    );
  });

  // One line's CSV for this program only, from the night the page named: `<line>.<program's name>.csv`, and only this program's.
  app.get("/programs/:code/data/changes/:generation/:file{[a-z_]+\\.[A-Za-z0-9_-]+\\.csv}", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    const generation = c.req.param("generation");
    const name = c.req.param("file");
    const line = LINES.find((l) => l.download === undefined && lineProgramFile(l.id, gate.program.label) === name);
    if (!GENERATION.test(generation) || line === undefined) return errorResponse(c, "notFound");
    return sendFile(c, join(changesDir(exportsDir()), generation, name), "text/csv; charset=utf-8", `beeline-changed-${line.id.replaceAll("_", "-")}-${gate.program.code}-${generation.slice(0, 10)}.csv`);
  });

  // The program's occurrences changed since a day, across all its years (GitHub #478): the rows of the file the night
  // wrote for the program (legacyChangesPath) whose beelineModified is on or after the start of that day in Pacific
  // time, with a last column listing what changed. It is cut from that file, not built from the store, so a request
  // reads one small file and nothing else, and its rows are the nightly files' own text.
  app.get("/programs/:code/data/occurrences/changed-since.csv", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    const day = parseDay(c.req.query("since"));
    if (day === null || day < CHANGES_FROM_DAY) {
      return refusing(c, gate.program.code)(400, c.get("m").programData.changedSince.badDay(CHANGES_FROM_DAY));
    }
    const head = headRefused(c);
    if (head) return head;
    const path = legacyChangesPath(exportsDir(), gate.program.code);
    // One handle for the file's time and its rows, as the per-year route does: the nightly replaces the file by rename.
    let handle;
    try {
      handle = await open(path, "r");
    } catch {
      return errorResponse(c, "notFound", { message: c.get("m").programData.changedSince.notWritten });
    }
    let info;
    try {
      info = await handle.stat();
    } catch (err) {
      await handle.close();
      throw err;
    }
    const pieces = changedSince(handle.createReadStream({ encoding: "utf8", autoClose: true }), pacificDayStart(day));
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await pieces.next();
          if (next.done) controller.close();
          else controller.enqueue(Buffer.from(next.value));
        } catch (err) {
          controller.error(err);
        }
      },
      async cancel() {
        await pieces.return(undefined);
      },
    });
    return c.body(body, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="occurrences_${gate.program.code}_changed-since-${day}_${info.mtime.toISOString().slice(0, 19).replaceAll(":", ".")}.csv"`,
      "cache-control": "no-store",
    });
  });

  // A program's occurrences file of every year together (beeline-0we6), offered under its every-year archive and so,
  // for whoever may download the program's per-year occurrences files: leads and admins (Peter, 2026-12-14).
  app.get("/programs/:code/data/occurrences/all.csv", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    const code = gate.program.code;
    return sendFile(c, legacyProgramAllYearsPath(exportsDir(), code), "text/csv; charset=utf-8", (written) => `occurrences_${code}_all_${written.toISOString().slice(0, 19).replaceAll(":", ".")}.csv`);
  });

  app.get("/programs/:code/data/occurrences/:file{[0-9]{4}\\.csv}", async (c) => {
    const gate = await dataGate(c, { acts: true });
    if (gate instanceof Response) return gate;
    const year = Number(c.req.param("file").slice(0, 4));
    const path = legacyProgramExportPath(exportsDir(), gate.program.code, year);
    // Named as the whole file is, with the program's code, so a script that picks "the newest" by name still does; the
    // time is the opened file's own, so the name and the bytes are of one file.
    return sendFile(c, path, "text/csv; charset=utf-8", (written) => `occurrences_${gate.program.code}_${year}_${written.toISOString().slice(0, 19).replaceAll(":", ".")}.csv`);
  });

  // The program's newsletters (beeline-2zej.7): the latest issue, the archive,
  // one day's issue and its images. Registered after every route of the form
  // /programs/:code/<word>, the Data tab's included, so a newsletter whose slug
  // is `data` cannot take the Data tab's address over: the first route that
  // matches answers. They fall through where the address names no newsletter.
  registerNewsletterPages(app, {
    db,
    page,
    notFound: (c, message) => errorResponse(c, "notFound", { message }),
    filesDir: newsletterFiles,
    viewerOf: dataPersonOf,
  });

  app.get("/exports/occurrences.csv", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const head = headRefused(c);
    if (head) return head;
    // One handle for the size and the bytes: the nightly job replaces the
    // file by rename, and a stat by name followed by an open by name could
    // describe one file and send another (CodeRabbit on #110).
    const path = occurrencesPath();
    let handle;
    try {
      handle = await open(path, "r");
    } catch {
      return errorResponse(c, "notFound", { message: c.get("m").exports.missing });
    }
    let st;
    try {
      st = await handle.stat();
    } catch (err) {
      // The stream would have closed it; with no stream, nothing else will.
      await handle.close();
      throw err;
    }
    // Named the way the legacy system named its own occurrences files, with
    // the moment it was written, so a script that picks "the newest" by name
    // still does.
    const stamp = st.mtime.toISOString().slice(0, 19).replaceAll(":", ".");
    // autoClose: the stream closes the handle when it ends or is destroyed.
    return c.body(Readable.toWeb(handle.createReadStream({ autoClose: true })) as ReadableStream, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-length": String(st.size),
      "content-disposition": `attachment; filename="occurrences_beeline_${stamp}.csv"`,
    });
  });

  // --- Print runs (beeline-1kb.2, beeline-1kb.4). Admin-gated like /jobs;
  // per-atlas print permission waits for a second printer to exist. Reads go
  // through Kysely; the writes are src/print-run.ts on the print connection,
  // behind its lock. Impersonation is a way of looking (beeline-jjt), so the
  // POSTs refuse it exactly as the sample editor does. ---
  app.get("/print-runs", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const me = c.get("session").personId;
    // The printable reprints are read once (the dear view) and every count and list below derives from them (beeline-amdt.2).
    const printable = await readPrintableReprints(db);
    // The pending samples likewise: pending_print_sample is the other dear view (beeline-h35m, part 2).
    const pendingSamples = await readPendingSamples(db);
    const queuedSamples = await readQueuedSamples(db, pendingSamples);
    const [runs, scope, queue, queues, waiting] = await Promise.all([
      listRuns(db),
      scopeCounts(db, me, printable, pendingSamples),
      personQueue(db, me, printable),
      queueSummaries(db, printable, queuedSamples),
      programWaitingReprints(db, 200, printable),
    ]);
    const nothing = c.req.query("prepared") === "nothing";
    const count = (name: string) => {
      const v = Number(c.req.query(name) ?? 0);
      return Number.isSafeInteger(v) && v > 0 ? v : 0;
    };
    const moved = movedFromQuery(c.req.query.bind(c.req));
    return c.html(
      await page(
        c,
        m.printRuns.title,
        <PrintRuns
          m={m}
          runs={runs}
          scope={scope}
          nothingPrepared={nothing}
          queue={queue}
          queueSamples={await personQueueSamples(db, me, queuedSamples)}
          queues={queues}
          waiting={waiting}
          moved={moved}
        />,
      ),
    );
  });

  const printRunId = (c: Context<AppEnv>) => Number(c.req.param("id"));
  const showRun = async (c: Context<AppEnv>, id: number) => {
    const m = c.get("m");
    const run = await loadRun(db, id);
    if (run === null) return errorResponse(c, "notFound", { message: m.printRuns.run.notFound });
    const labels = await runLabels(db, id);
    return c.html(await page(c, m.printRuns.run.title(run.prepared_at, run.for_person === null ? run.atlas_abbreviation : m.printRuns.run.titleScope(run.for_person)), <PrintRun m={m} run={run} labels={labels} heldForElevation={Math.max(0, Math.trunc(Number(c.req.query("held"))) || 0)} canDownloadAddresses={config.idealLogic != null} />));
  };

  app.get("/print-runs/:id", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    return showRun(c, printRunId(c));
  });

  app.get("/print-runs/:id/labels.pdf", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const id = printRunId(c);
    // Under the print-run lock, with the state read inside it: cancelRun
    // holds the same lock, so a cancel cannot land between the check and the
    // render and have burned numbers served anyway. Whichever gets the lock
    // first wins, and a cancel that wins is a 409 here. (A file downloaded
    // before a later cancel is beyond any lock; the run page says canceled.)
    const sheets = await withPrintRunLock(async () => {
      const run = await loadRun(db, id);
      if (run === null) return "missing" as const;
      if (run.state === "canceled") return "canceled" as const;
      return runPdf(db, id, run.prepared_at, run.pdf_sha256, printRunsPath);
    });
    if (sheets === "missing") return errorResponse(c, "notFound", { message: m.printRuns.run.notFound });
    if (sheets === "canceled") return c.text(m.printRuns.run.canceledNoSheets, 409);
    const { bytes } = sheets;
    return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="beeline-labels-run-${id}.pdf"`,
    });
  });

  // The mailing addresses of the run's collectors (beeline-w8ab.3). Ideal
  // Logic's, fetched while this request is answered and never written
  // anywhere: not the store, not a log line, not an error message. A POST,
  // since each answer spends one of Ideal Logic's requests for the day and a
  // prefetch must not.
  app.post("/print-runs/:id/addresses.csv", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const t = m.printRuns.run.addresses;
    const ideal = config.idealLogic;
    if (ideal == null) return errorResponse(c, "notFound", { message: t.notConfigured });
    const id = printRunId(c);
    const canceled = () =>
      errorResponse(c, "notFound", {
        status: 409,
        title: t.canceledTitle,
        heading: t.canceledHeading,
        message: t.canceledNoAddresses,
      });
    const run = await loadRun(db, id);
    if (run === null) return errorResponse(c, "notFound", { message: m.printRuns.run.notFound });
    if (run.state === "canceled") return canceled();
    // With nobody to look up, Ideal Logic is not asked: each request counts
    // against its limit for the day.
    let registrants: Registrant[] = [];
    let fetched = false;
    // Null when the fetch worked, else the page to answer with.
    const fetchRegistrants = async (): Promise<Response | null> => {
      try {
        registrants = await ideal.fetchRegistrants();
        fetched = true;
        return null;
      } catch (err) {
        // The error's text is fixed and safe to show; anything else is a fault.
        if (!(err instanceof IdealLogicError)) throw err;
        c.header("cache-control", "no-store");
        return errorResponse(c, "notFound", {
          status: err.kind === "budget" ? 429 : 503,
          title: t.failedTitle,
          heading: t.failedHeading,
          message: t.failed(err.message, ideal.remaining()),
        });
      }
    };
    if (await runHasRegistration(db, id)) {
      const failed = await fetchRegistrants();
      if (failed !== null) return failed;
    }
    // The fetch can take a minute. Read the run again afterwards, so that a
    // run canceled meanwhile is refused, and read its collectors and their
    // registration links only now, so the file reflects the store as it is.
    const readRun = async (): Promise<Response | RunCollectors> => {
      const after = await loadRun(db, id);
      if (after === null) return errorResponse(c, "notFound", { message: m.printRuns.run.notFound });
      if (after.state === "canceled") return canceled();
      return runCollectors(db, id);
    };
    let inRun = await readRun();
    if (inRun instanceof Response) return inRun;
    // Staff may have switched a collector from keeping the labels in the lab
    // back to mailing them between the first check and that read. If nobody
    // was looked up then and somebody needs it now, look them up now, and
    // read the run again after that wait too, for the same reasons.
    if (needsLookup(inRun) && !fetched) {
      const failed = await fetchRegistrants();
      if (failed !== null) return failed;
      inRun = await readRun();
      if (inRun instanceof Response) return inRun;
    }
    const rows = addressRows(inRun, registrants);
    // Who and how many, never a name or an address.
    console.log(
      `print-run addresses: person ${c.get("session").personId} downloaded run ${id}: ${rows.filter((r) => r.hasAddress).length} of ${rows.length} rows have an address`,
    );
    const h = t.headers;
    const body = toCsv(
      [h.names, h.line1, h.line2, h.city, h.stateProvince, h.postalCode, h.country, h.labels, h.printedAs, h.note],
      rows.map((r) => [
        r.names.join(" and "),
        r.line1,
        r.line2,
        r.city,
        r.stateProvince,
        r.postalCode,
        r.country,
        r.labels,
        r.printedAs.join("; "),
        r.notes
          .map((note) =>
            note.code === "incompleteAddress"
              ? t.notes.incompleteAddress(note.missing.map((part) => t.notes.missing[part]).join(", "))
              : note.code === "unaccountedLabels"
                ? t.notes.unaccountedLabels(note.labels)
                : note.code === "includesOthersLabels"
                  ? t.notes.includesOthersLabels(note.labels)
                  : t.notes[note.code],
          )
          .join(" "),
      ]),
    );
    return c.body(body, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="beeline-addresses-run-${id}.csv"`,
      "cache-control": "no-store",
    });
  });

  // The writes. Each answers the way the store does: a run in the wrong
  // state for the transition is a 409 saying which state it is in.
  /** A reprint form asked for something nobody offered. */
  class BadReprintChoice extends Error {}
  /**
   * The `send_to` field of a reprint form: collector, by_season (also when it
   * is absent), me, or person, which names who in `send_to_person`. The
   * signed-in admin is `me`. An unknown value, or a missing or unknown person,
   * is refused.
   */
  const sendToOf = async (form: FormData, personId: number, suffix = ""): Promise<ReprintSendTo> => {
    const raw = String(form.get(`send_to${suffix}`) ?? "");
    if (raw === "" || raw === "by_season") return "by_season";
    if (raw === "collector") return "collector";
    if (raw === "me") return { personId };
    if (raw === "print") return "print_myself";
    if (raw === "person") {
      // The person is an id, or the name typed into the form's box: one person must have exactly that name.
      const named = String(form.get(`send_to_person${suffix}`) ?? "").trim() === "" ? String(form.get(`send_to_person_name${suffix}`) ?? "").trim() : "";
      let id = Number(form.get(`send_to_person${suffix}`));
      if (named !== "") {
        const found = await db.selectFrom("person").select("entity_id").where("display_name", "=", named).execute();
        if (found.length === 0) throw new BadReprintChoice(`Nobody is called ${named}. Choose a name from the list.`);
        if (found.length > 1) throw new BadReprintChoice(`More than one person is called ${named}.`);
        id = Number(found[0]!.entity_id);
      }
      if (!Number.isSafeInteger(id) || id <= 0) throw new BadReprintChoice("Choose who the label goes to.");
      const [known] = await db.selectFrom("person").select("entity_id").where("entity_id", "=", id).execute();
      if (known === undefined) throw new BadReprintChoice("That person is not known to Beeline.");
      return { personId: id };
    }
    throw new BadReprintChoice("Unknown choice of who the label goes to.");
  };
  const printWrite = async (
    c: Context<AppEnv>,
    write: (personId: number, note: string | null) => Promise<string | null>,
  ) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (printWriter === undefined) return c.text("print runs need a store connection", 500);
    const form = await c.req.formData();
    const note = String(form.get("note") ?? "").trim() || null;
    try {
      const redirectTo = await write(c.get("session").personId, note);
      return c.redirect(redirectTo ?? "/print-runs");
    } catch (err) {
      if (err instanceof PrintRunTransitionError) {
        // No state at all means no such run, which is a 404 and not "the run is null".
        if (err.from === null) return errorResponse(c, "notFound", { message: m.printRuns.run.notFound });
        return c.text(m.printRuns.run.wrongState(m.printRuns.state[err.from] ?? err.from), 409);
      }
      // The store declined for a reason the printer can act on: say it,
      // rather than a bare failure. Anything else is a fault and stays one.
      if (err instanceof PrintRunRefused) return c.text(m.printRuns.refused(err.refusal), 409);
      if (err instanceof BadReprintChoice) return c.text(err.message, 400);
      throw err;
    }
  };

  // Preparing a run reads a stale or empty elevation again from the tiles,
  // as the staff coordinates routes do (deriveMovedPoint): on the promotion
  // connection, behind the promotion lock, and not while the nightly or the
  // weekly sweep runs, asked inside the lock (beeline-trl9). Only on a
  // promotion connection of the app's own (main.ts always gives one): the read
  // holds a transaction open across tile reads, and on a connection other
  // writers share their writes would land inside it. Without one nothing is
  // read, and a stale or empty elevation holds its sample.
  const printDemDir = derivePaths?.demDir;
  const readElevationsForPrint =
    mintConn === undefined || printDemDir === undefined
      ? undefined
      : (sampleIds: number[]) =>
          withPromotionLock(async () => {
            if (syncJobRunning()) return;
            await deriveElevations(mintConn, printDemDir, sampleIds);
          });
  app.post("/print-runs", (c) =>
    printWrite(c, async (personId) => {
      const form = await c.req.formData();
      const raw = String(form.get("atlas_id") ?? "").trim();
      // "queue" is the signed-in admin's own print queue (beeline-h35m): a run of their reprints, for one person and no atlas.
      const ownQueue = raw === "queue";
      const atlasId = raw === "" || ownQueue ? null : Number(raw);
      if (atlasId !== null && !Number.isSafeInteger(atlasId)) return "/print-runs";
      // The registry mark is raised inside the run's transaction, before it
      // commits (beeline-l3w7): a failure to write it refuses the run, and a
      // crash after it leaves the mark ahead of the store, which refuses a
      // good store at boot rather than serving a bad one.
      const result = await prepareRun(printWriter!, {
        atlasId,
        personId,
        queuePersonId: ownQueue ? personId : null,
        readElevations: readElevationsForPrint,
        beforeCommit: async (conn) => {
          await raiseRegistryMark(conn, await currentCatalog(conn), markPath);
        },
      });
      if (result === null) return "/print-runs?prepared=nothing";
      // Samples left out for an elevation read at another point are named on the run's page (beeline-trl9).
      return `/print-runs/${result.printRunId}${result.heldForElevation > 0 ? `?held=${result.heldForElevation}` : ""}`;
    }),
  );
  // Moving reprints that are waiting into a print queue or back (beeline-h35m):
  // the request itself is not changed, only whose run prints it. Admins only,
  // as marking a reprint is. The way back is a path under /print-runs or a
  // specimen's page, so the field cannot send anyone elsewhere.
  const queueBack = (raw: string) => (/^\/(print-runs|specimens\/\d+|samples\/\d+)(\?|$)/.test(raw) ? raw : "/print-runs");
  const withCounts = (back: string, done: QueueMove) => {
    // The sample's page says what a move did too: nothing else on it would say why a press changed nothing.
    if (!/^\/(print-runs|samples\/\d+)(\?|$)/.test(back)) return back;
    const url = new URL(back, "http://beeline.invalid");
    url.searchParams.set("moved", String(done.moved));
    url.searchParams.set("taken", String(done.taken));
    url.searchParams.set("there", String(done.alreadyThere));
    url.searchParams.set("others", String(done.inOthersQueue));
    url.searchParams.set("elsewhere", String(done.elsewhere));
    // Counts about samples are added only when there are some, so a move of reprints alone reads as it always did.
    // A zero removes any count the way back already carried, so an old notice never outlives its move.
    for (const [name, value] of [["samples", done.samplesMoved], ["nolabels", done.noLabels], ["notreleased", done.notReleased], ["inrun", done.inRun]] as const) {
      if (value > 0) url.searchParams.set(name, String(value));
      else url.searchParams.delete(name);
    }
    return `${url.pathname}${url.search}`;
  };
  app.post("/print-queue/move", (c) =>
    printWrite(c, async (personId) => {
      const form = await c.req.formData();
      const back = queueBack(String(form.get("back") ?? ""));
      const ids = [...new Set(form.getAll("request").map((v) => Number(v)))];
      const sampleIds = [...new Set(form.getAll("sample").map((v) => Number(v)))];
      if (ids.length + sampleIds.length === 0 || ids.length > 10_000 || sampleIds.length > 10_000) return back;
      if (!ids.every((id) => Number.isSafeInteger(id) && id > 0) || !sampleIds.every((id) => Number.isSafeInteger(id) && id > 0)) return back;
      const to = String(form.get("to") ?? "");
      if (to !== "me" && to !== "program") throw new BadReprintChoice("Unknown choice of where the reprints go.");
      const done = await moveReprintsToQueue(printWriter!, ids, { toPersonId: to === "me" ? personId : null, decidedBy: personId, sampleIds });
      return withCounts(back, done);
    }),
  );
  // An abandoned queue goes back to the program's print run, whole.
  app.post("/print-queue/hand-back", (c) =>
    printWrite(c, async (personId) => {
      const form = await c.req.formData();
      const queuePerson = Number(form.get("person_id"));
      if (!Number.isSafeInteger(queuePerson) || queuePerson <= 0) return "/print-runs";
      const found = await db
        .selectFrom("print_queue")
        .select("reprint_request_id")
        .where("person_id", "=", queuePerson)
        .where("status", "in", ["waiting", "held"])
        .execute();
      const ids = found.map((r) => Number(r.reprint_request_id));
      const sampleIds = (await db.selectFrom("sample_queue_person").select("sample_id").where("person_id", "=", queuePerson).execute()).map((r) => Number(r.sample_id));
      if (ids.length + sampleIds.length === 0) return "/print-runs";
      return withCounts("/print-runs", await moveReprintsToQueue(printWriter!, ids, { toPersonId: null, decidedBy: personId, fromPersonId: queuePerson, sampleIds }));
    }),
  );
  app.post("/print-runs/:id/approve", (c) =>
    printWrite(c, async (personId, note) => {
      await approveRun(printWriter!, printRunId(c), { personId, note });
      return `/print-runs/${printRunId(c)}`;
    }),
  );
  app.post("/print-runs/:id/printed", (c) =>
    printWrite(c, async (personId, note) => {
      await markPrinted(printWriter!, printRunId(c), { personId, note });
      return `/print-runs/${printRunId(c)}`;
    }),
  );
  app.post("/print-runs/:id/mailed", (c) =>
    printWrite(c, async (personId, note) => {
      await markMailed(printWriter!, printRunId(c), { personId, note });
      return `/print-runs/${printRunId(c)}`;
    }),
  );
  app.post("/print-runs/:id/cancel", (c) =>
    printWrite(c, async (personId, note) => {
      await cancelRun(printWriter!, printRunId(c), { personId, note });
      return `/print-runs/${printRunId(c)}`;
    }),
  );

  // Asking for a label again, or taking the request back (gh-218), from a
  // specimen's page. The print-run writes' terms, since the next freeze
  // reads what these write.
  const REPRINT_REASONS: ReadonlySet<string> = new Set<ReprintReason>(["never_received", "damaged", "data_corrected"]);
  const reprintWrite = (c: Context<AppEnv>, target: ReprintTarget, back: string) =>
    printWrite(c, async (personId, note) => {
      const form = await c.req.formData();
      if (form.get("withdraw") !== null) {
        await withdrawReprint(printWriter!, target, { personId });
      } else {
        const raw = String(form.get("reason") ?? "");
        const reason = REPRINT_REASONS.has(raw) ? (raw as ReprintReason) : null;
        await requestReprint(printWriter!, target, { personId, reason, note, sendTo: await sendToOf(form, personId) });
      }
      return back;
    });
  const recordId = (c: Context<AppEnv>) => {
    const id = Number(c.req.param("id"));
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  };
  app.post("/specimens/:id/reprint", (c) => {
    const id = recordId(c);
    if (id === null) return errorResponse(c, "notFound");
    return reprintWrite(c, { specimenId: id }, `/specimens/${id}`);
  });
  // Step two of marking the ticked specimens (beeline-k039): where each group
  // of labels goes. The ticks come from the listing's bar (a POST, since there
  // can be thousands) or from one specimen's page (a GET); nothing is kept.
  // The way back is a path under /specimens, so the field cannot send anyone
  // elsewhere.
  const reprintBack = (raw: string) => (/^\/specimens(\/\d+)?(\?|$)/.test(raw) ? raw : "/specimens");
  // The result page's link back to the listing leaves the reprint mode
  // (`act`): the marking is done, so the listing opens as it was before the
  // admin chose to reprint (Peter, 2026-12-12, beeline-m3qo). The filters stay.
  const withoutAction = (back: string) => {
    const url = new URL(back, "http://beeline.invalid");
    url.searchParams.delete("act");
    return `${url.pathname}${url.search}`;
  };
  const decideReprint = async (c: Context<AppEnv>, form: URLSearchParams | FormData) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const back = reprintBack(String(form.get("back") ?? ""));
    const ids = [...new Set(form.getAll("specimen").map((v) => Number(v)))];
    if (ids.length === 0 || ids.length > 10_000 || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) return c.redirect(back);
    const { active, settled, blocked } = await reprintCandidates(db, ids);
    return c.html(
      await page(
        c,
        m.listings.specimens.bulk.decide.title(active.length + settled.length),
        <ReprintDecide
          m={m}
          active={active}
          settled={settled}
          blocked={blocked}
          people={await reprintRecipientNames(db)}
          back={back}
          backTo={/^\/specimens\/\d+/.test(back) ? "specimen" : "listing"}
        />,
      ),
    );
  };
  app.get("/specimens/reprint/decide", (c) => decideReprint(c, new URL(c.req.url).searchParams));
  app.post("/specimens/reprint/decide", async (c) => decideReprint(c, await c.req.formData()));
  // Marking the specimens ticked on the listing (beeline-1kb.23). The deciding
  // page sends its groups as `specimen_active` and `specimen_settled`, each
  // with its own `send_to_*` fields, and the ticked specimens that cannot be
  // marked as `specimen_blocked`, which only the result page counts. A plain
  // `specimen` list with one `send_to` is the single-group form it replaced.
  // Every group is written in one transaction with one `requested_at`, and the
  // redirect carries that instant: the result page reads the rows back by it,
  // so it writes nothing and survives a reload.
  const REPRINT_GROUPS = [
    ["specimen", ""],
    ["specimen_active", "_active"],
    ["specimen_settled", "_settled"],
  ] as const;
  app.post("/specimens/reprint", (c) =>
    printWrite(c, async (personId, note) => {
      const form = await c.req.formData();
      const back = reprintBack(String(form.get("back") ?? ""));
      const idsOf = (field: string) => [...new Set(form.getAll(field).map((v) => Number(v)))];
      const everyId = [...REPRINT_GROUPS.map(([field]) => field), "specimen_blocked"].flatMap(idsOf);
      // Nothing ticked, or not a list of ids: back to where it began, unchanged.
      if (everyId.length === 0 || everyId.length > 10_000 || !everyId.every((id) => Number.isSafeInteger(id) && id > 0)) {
        return back;
      }
      const raw = String(form.get("reason") ?? "");
      const reason = REPRINT_REASONS.has(raw) ? (raw as ReprintReason) : null;
      // Every group's recipient is read and checked before anything is written,
      // so a name nobody has refuses the whole request, not the second half.
      const groups: { target: { specimenIds: number[] }; sendTo: ReprintSendTo }[] = [];
      for (const [field, suffix] of REPRINT_GROUPS) {
        const ids = idsOf(field);
        if (ids.length > 0) groups.push({ target: { specimenIds: ids }, sendTo: await sendToOf(form, personId, suffix) });
      }
      const done = await requestReprints(printWriter!, groups, { personId, reason, note });
      const next = new URLSearchParams({ at: done.requestedAt, back });
      // What was not marked is not in the store, so the result page is told how many and why:
      // the ones the writer found it could not mark, and the ones the deciding page already set apart.
      const reasons: Record<string, number> = { unnumbered: done.unnumbered, asked: done.asked, printing: done.printing };
      const setApart = idsOf("specimen_blocked");
      if (setApart.length > 0) {
        for (const r of (await reprintCandidates(db, setApart)).blocked) if (r.blocker !== null) reasons[r.blocker] = (reasons[r.blocker] ?? 0) + 1;
      }
      for (const [k, v] of Object.entries(reasons)) if (v > 0) next.set(k, String(v));
      return `/specimens/reprint/done?${next}`;
    }),
  );
  app.get("/specimens/reprint/done", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const back = reprintBack(c.req.query("back") ?? "");
    const at = new Date(c.req.query("at") ?? "");
    if (Number.isNaN(at.getTime())) return c.redirect(back);
    const result = await reprintResult(db, c.get("session").personId, at.toISOString());
    if (result.labels.length === 0) return c.redirect(back);
    const count = (name: string) => {
      const v = Number(c.req.query(name) ?? 0);
      return Number.isSafeInteger(v) && v > 0 ? v : 0;
    };
    return c.html(
      await page(
        c,
        m.listings.specimens.bulk.result.title(result.labels.length),
        <ReprintDone
          m={m}
          result={result}
          notMarked={{ unnumbered: count("unnumbered"), asked: count("asked"), printing: count("printing") }}
          back={withoutAction(back)}
          backTo={/^\/specimens\/\d+/.test(back) ? "specimen" : "listing"}
          owner={c.get("session").login}
        />,
      ),
    );
  });

  // --- People: the roster, its binding evidence, and the staff decisions
  // that change any of it. Admin-gated like /jobs. Every write goes to the
  // overlay first and is applied from there, so what a rebuild replays is
  // exactly what the screen did — there is no second path into these rows. ---
  app.get("/people", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const atlases = await atlasOptions(db);
    const programs = await programOptions(db);
    const query = parseRosterQuery(
      new URL(c.req.url).searchParams,
      atlases.map((a) => a.code),
      programs.map((x) => x.code),
    );
    countListingView(rosterAttributes("page", query, viewer(c)));
    const listed = await listRoster(db, query);
    // Only on the unfiltered roster. The panel is about the store as a whole,
    // and a search for one person that answers with somebody else's history
    // reads as a filter that leaked (beeline-o22). The log is a file, so this
    // is a read of every entry ever written; it stays cheap because there is
    // one entry per change rather than one per promotion, which is the whole
    // reason the ingest pass diffs at all.
    const linked = isRosterFiltered(query)
      ? []
      : await linkChanges(db, recentChanges(await readChanges(changesPath), RECENT_CHANGES));
    return c.html(
      await page(
        c,
        m.people.title,
        <Roster m={m} page={listed} query={query} recent={linked} atlases={atlases} programs={programs} />,
      ),
    );
  });

  /**
   * The person named by the URL, addressed by login or by entity_id. Both
   * resolve; links are written with the login where there is one, because an
   * entity_id is redrawn by every rebuild (personHandle, ADR 0002).
   */
  const personFromUrl = async (c: Context<AppEnv>) => {
    const handle = parsePersonHandle(c.req.param("id") ?? "");
    if (handle === null) return null;
    const id = await resolvePersonHandle(db, handle);
    return id === null ? null : await personDetail(db, id);
  };

  /** One person's change history, as the log holds it (beeline-o22). */
  const history = async (personId: number) => {
    const { state, ...store } = await stateOf(personId);
    return historyFor(await readChanges(changesPath), store, state);
  };

  const showPerson = async (c: Context<AppEnv>, notice?: string, problem?: string) => {
    const m = c.get("m");
    const person = await personFromUrl(c);
    if (person === null) return errorResponse(c, "notFound", { message: m.people.notFound });
    const specimens = await specimensCollected(db, person);
    return c.html(
      await page(
        c,
        person.display_name,
        <PersonPage
          m={m}
          person={person}
          specimens={specimens}
          atlases={await atlasOptions(db)}
          programs={await programOptions(db)}
          history={await history(person.person_id)}
          keys={person.inat_user_id === null ? [] : await listKeys(db, person.inat_user_id, "all")}
          mailing={
            (await db
              .selectFrom("person_mailing_instruction")
              .selectAll()
              .where("person_id", "=", person.person_id)
              .executeTakeFirst()) ?? null
          }
          registration={await registrationOf(db, person.person_id)}
          expert={await expertStanding(db, person.person_id)}
          trapSampling={await trapSamplingStanding(db, person.person_id)}
          now={new Date()}
          notice={notice}
          problem={problem}
        />,
      ),
    );
  };

  app.get("/people.csv", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const atlases = await atlasOptions(db);
    const programs = await programOptions(db);
    const query = parseRosterQuery(
      new URL(c.req.url).searchParams,
      atlases.map((a) => a.code),
      programs.map((x) => x.code),
    );
    countListingView(rosterAttributes("csv", query, viewer(c)));
    const listed = await listRoster(db, query, { limit: CSV_ROW_LIMIT, offset: 0 });
    return csv(c, rosterCsv(listed), "beeline-people");
  });

  /**
   * Adding somebody by their iNaturalist account (beeline-2c3.33,
   * src/app/add-person.ts): look it up, then name them. Registered before
   * /people/:id, or "new" would be read as a login; an account actually
   * called new is still reachable by its person's entity_id.
   *
   * The account is looked up again whatever else the page is showing, so a
   * refused add comes back with the form still filled from iNaturalist.
   */
  const showAddPerson = async (c: Context<AppEnv>, typed: string, problem?: string, known?: InatProfile) => {
    const m = c.get("m");
    const a = m.addPerson;
    let found: { profile: InatProfile; standing: Awaited<ReturnType<typeof accountStanding>> } | undefined;
    let issue = problem;
    if (known !== undefined) {
      // Already read from iNaturalist by the caller — the add, which holds the
      // decision lock and must not wait on the network while it does.
      found = { profile: known, standing: await accountStanding(db, known.id) };
    } else if (typed !== "") {
      const account = parseInatAccount(typed);
      if (account === null) issue ??= a.notAccount(typed);
      else {
        try {
          const profile = await lookUpProfile(account);
          if (profile === null) issue ??= a.noSuchAccount(typed);
          else found = { profile, standing: await accountStanding(db, profile.id) };
        } catch (err) {
          console.warn(`[add person] iNaturalist lookup failed: ${(err as Error).message}`);
          issue ??= a.lookupFailed;
        }
      }
    }
    return c.html(
      await page(
        c,
        a.title,
        <AddPersonPage m={m} typed={typed} found={found} turnedAway={await turnedAway(db)} problem={issue} />,
      ),
    );
  };

  app.get("/people/new", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    return showAddPerson(c, (c.req.query("account") ?? "").trim());
  });

  app.get("/people/:id", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    return showPerson(c);
  });

  // View Beeline as this person (beeline-jjt). A POST because it changes
  // what every later GET means, like the delegation switch; home is where
  // it lands because home is the surface that changes most. Two refusals
  // come before anything is written: a name two people share cannot be put
  // in the cookie (the resolver would answer nobody, and a trace would say
  // the switch was on when it never was), and the trace itself is a gate
  // rather than a courtesy — the card promises "each time is recorded", so
  // a store that cannot record it does not start the switch either.
  app.post("/people/:id/impersonate", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const person = await personFromUrl(c);
    if (person === null) return errorResponse(c, "notFound", { message: m.people.notFound });
    if (!(await nameIsUnique(db, person.display_name))) {
      return showPerson(c, undefined, m.people.viewAsNameShared);
    }
    try {
      await db
        .insertInto("impersonation")
        .values({ admin_login: c.get("session").login, person_name: person.display_name })
        .execute();
    } catch (err) {
      console.warn(`could not record the impersonation: ${(err as Error).message}`);
      return c.text(m.errors.impersonationNotRecorded, 503);
    }
    // By name, as the delegation cookie is (acting.ts): a name that stops
    // matching resolves to nobody rather than to the wrong person.
    startImpersonating(c, person.display_name, cookies);
    return c.redirect("/");
  });

  // One decision about a person at a time, from whichever screen: each checks
  // the store, then writes, and two at once — two staff on one collector, or
  // a rebind on /people racing an add on /unclaimed — would both pass the
  // checks and leave the loser's overlay row failing on every rebuild after.
  // In process is enough, since one process owns the store (ADR 0005); what
  // matters is that the checks are read inside the turn, not before it.
  const oneDecisionAtATime = decisionQueue;

  /**
   * Link a person to the registration with their confirmed iNaturalist email
   * address, as they sign in (beeline-w8ab.7). In the queue with every other
   * decision about a person, since it reads whether one has been made and
   * then records one. It takes the iNaturalist user id and finds the
   * account's holder inside its turn, because staff may have moved the
   * account to another person while it waited.
   */
  const linkRegistrationAtSignIn = (inatUserId: number, email: string | null, emailConfirmed: boolean) =>
    oneDecisionAtATime(async () => {
      await linkAccountHolderBySignInEmail(db, { inatUserId, email, emailConfirmed, key: config.registrationEmailKey ?? null });
    });

  /**
   * What iNaturalist said about an account's ORCID iD as it signed in
   * (beeline-yaaj): stored where it changed, and entered in the person's
   * history as the sign-in that found it. Behind the decision lock, because
   * it reads the change log and appends to it as a decision does.
   */
  const recordSignInOrcid = (inatUserId: number, orcid: string | null) =>
    oneDecisionAtATime(async () => {
      const uid = BigInt(inatUserId);
      const held = await db
        .selectFrom("inat_user_orcid")
        .where("inat_user_id", "=", uid)
        .select("orcid")
        .executeTakeFirst();
      if ((held?.orcid ?? null) === orcid) return;
      const account = await db
        .selectFrom("inat_account")
        .where("inat_user_id", "=", uid)
        .select("person_id")
        .executeTakeFirst();
      const before = account === undefined ? undefined : (await stateOf(account.person_id)).state;
      await db.deleteFrom("inat_user_orcid").where("inat_user_id", "=", uid).execute();
      if (orcid !== null) await db.insertInto("inat_user_orcid").values({ inat_user_id: uid, orcid }).execute();
      if (account === undefined || before === undefined) return;
      const { state: after, ...store } = await stateOf(account.person_id);
      if (after === undefined) return;
      const seen = knownPerson({ known: lastKnown(await readChanges(changesPath)), ...store }, before);
      await appendChanges(changesPath, diffPerson(seen?.ref ?? before.ref, before, after, { source: "sign_in" }));
    });

  /**
   * The writing half of a decision about a person, shared by their page and
   * the unclaimed screen (beeline-e85). The overlay is written first: if the
   * apply fails, the decision is still on disk to be replayed, whereas a
   * store-first order would leave a change nothing remembers. Then the
   * store, the change log, and the sessions an account change orphans.
   * `applied` is false where there is no connection to apply with (a test
   * without one): the decision is saved and waits for the next rebuild.
   */
  const commitDecisions = async (d: {
    rows: PersonOverlayRow[];
    ref: string;
    author: string;
    reason: string;
    /** Who the decision is about, or null when it creates them. */
    personId: number | null;
    boundBefore: number | null;
    /** Who it is about afterwards: the same person, or the one `create` made. */
    findAfter: () => Promise<number | null>;
  }): Promise<{ applied: boolean; problem: string | null; personId: number | null }> => {
    // What the file said for these keys before, so a decision the applier
    // refuses can be taken back: written first, a refused row replaces the
    // row it was keyed over, and the next rebuild then replays the refusal
    // in place of the decision that stood.
    const keys = new Set(d.rows.map(rowKey));
    const stood = (await readOverlay(overlayPath)).filter((r) => keys.has(rowKey(r)));
    await upsertOverlay(overlayPath, d.rows);
    if (conn === undefined) return { applied: false, problem: null, personId: d.personId };
    // What the person looks like now, so the log can say what they looked
    // like before — the one thing the overlay's latest-wins row cannot carry
    // (beeline-o22).
    const before = d.personId === null ? undefined : (await stateOf(d.personId)).state;
    const applied = await applyPersonOverlay(conn, d.rows);
    const afterId = await d.findAfter();
    // Whatever this account was, it stops being it now: a session issued under
    // the old binding must not survive to be revived under the new one
    // (beeline-ten), and neither must an API key (src/app/api-keys.ts). Both
    // sides — the iNat user being taken away and the one being given — so
    // neither a departing volunteer nor the person inheriting their account
    // keeps a credential the other made. Done as soon as the store has
    // changed and before anything else can fail or return: it used to come
    // last, where a change log that could not be written, or another row of
    // the same decision being refused, left the credentials standing.
    //
    // Only when the account really changed. The account form always sends
    // the account, so saving it unchanged, or with only its login corrected,
    // used to sign the person out; with keys it would also have revoked every
    // one of them for nothing.
    if (d.rows.some((r) => r.field === "inat_user_id")) {
      const boundAfter =
        afterId === null
          ? undefined
          : await db
              .selectFrom("inat_account")
              .select("inat_user_id")
              .where("person_id", "=", afterId)
              .executeTakeFirst();
      const was = d.boundBefore === null ? null : BigInt(d.boundBefore);
      const is = boundAfter === undefined ? null : BigInt(boundAfter.inat_user_id);
      if (was !== is) {
        for (const uid of [was, is]) {
          if (uid !== null) {
            await endSessionsFor(db, uid);
            await revokeKeysFor(db, uid, d.author);
          }
        }
      }
    }
    // Recorded before the unresolved check, and against the same reference
    // the overlay row used: a decision that half applied still changed
    // somebody, and the history has to show what it did.
    //
    // Unless the change left them with no reference at all — unbinding the
    // account of somebody who shares a display name does exactly that. They
    // are still here; it is the log that can no longer name them, and
    // diffing against nothing would record their name and account as
    // *cleared*, over a staff member's own login. Say so instead.
    const { state: after, ...store } =
      afterId === null
        ? { state: undefined, names: new Set<string>(), shared: new Set<string>(), holders: new Map<string, string>() }
        : await stateOf(afterId);
    if (after === undefined) {
      console.warn(
        `not recording: '${d.ref}' now shares a display name with somebody else and holds no ` +
          `account, so nothing names them in the change log`,
      );
    } else {
      // Filed under the reference the LOG knows them by, exactly as a pass
      // over the store would file it (knownPerson). Using the store's own
      // reference instead put an edit made during a namesake era under a
      // second key, and the next pass then diffed the whole person against
      // that half-record and re-reported fields nobody had touched.
      const seen = knownPerson({ known: lastKnown(await readChanges(changesPath)), ...store }, before ?? after);
      await appendChanges(
        changesPath,
        diffPerson(seen?.ref ?? before?.ref ?? d.ref, before, after, {
          source: "app",
          author: d.author,
          reason: d.reason,
        }),
      );
    }
    if (applied.unresolved.length > 0) {
      const refused = new Set(applied.unresolved.map(rowKey));
      const restore = stood.filter((r) => refused.has(rowKey(r)));
      if (restore.length > 0) await upsertOverlay(overlayPath, restore);
      // A refused decision with no earlier row to put back comes out of the
      // file altogether, or every rebuild would replay and refuse it again
      // (CodeRabbit, this branch).
      const hadRow = new Set(stood.map(rowKey));
      await removeOverlayKeys(overlayPath, [...refused].filter((k) => !hadRow.has(k)));
      return { applied: true, problem: applied.unresolved.map((u) => u.reason).join("; "), personId: afterId };
    }
    return { applied: true, problem: null, personId: afterId };
  };

  /** Record decisions about the person a /people URL names, and show their page. */
  const decide = async (c: Context<AppEnv>, build: (form: FormData) => Array<[OverlayField, string]>) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const form = await c.req.formData();
    return oneDecisionAtATime(() => decideInTurn(c, form, build));
  };

  const decideInTurn = async (
    c: Context<AppEnv>,
    form: FormData,
    build: (form: FormData) => Array<[OverlayField, string]>,
  ) => {
    const m = c.get("m");
    const person = await personFromUrl(c);
    if (person === null) return errorResponse(c, "notFound", { message: m.people.notFound });

    const author = c.get("session").login;
    const reason = String(form.get("reason") ?? "").trim();
    let ref: string;
    try {
      ref = personRef({ ...person, nameIsUnique: await nameIsUnique(db, person.display_name) });
    } catch (err) {
      return showPerson(c, undefined, (err as Error).message);
    }

    const rows: PersonOverlayRow[] = [];
    for (const [field, value] of build(form)) {
      const problem = valueProblem(field, value);
      if (problem !== null) return showPerson(c, undefined, problem);
      rows.push({ person_ref: ref, field, value, author, reason });
    }
    // An account another person holds is refused before the file is
    // written, as an ORCID is below: the applier refuses the row anyway, but
    // by then it has replaced this person's current binding in the file,
    // and the next rebuild would leave them with no account at all.
    for (const r of rows) {
      if (r.field !== "inat_user_id" || r.value === "") continue;
      const uid = Number(r.value.split(" ")[0]);
      const holder = await db
        .selectFrom("inat_account")
        .innerJoin("person", "person.entity_id", "inat_account.person_id")
        .select(["inat_account.person_id", "person.display_name"])
        .where("inat_account.inat_user_id", "=", BigInt(uid))
        .executeTakeFirst();
      if (holder !== undefined && holder.person_id !== person.person_id) {
        return showPerson(c, undefined, m.people.accountTaken(uid, holder.display_name));
      }
    }
    // Back to the URL as it was asked for: rebinding an account can change
    // the handle underneath us, and redirecting to the new one would 404 a
    // form post that succeeded.
    if (rows.length === 0) return c.redirect(`/people/${encodeURIComponent(c.req.param("id") ?? "")}`);

    const outcome = await commitDecisions({
      rows,
      ref,
      author,
      reason,
      personId: person.person_id,
      boundBefore: person.inat_user_id,
      findAfter: async () => person.person_id,
    });
    if (!outcome.applied) return showPerson(c, m.people.saved);
    if (outcome.problem !== null) return showPerson(c, undefined, outcome.problem);
    return showPerson(c, m.people.savedRebuild);
  };

  /**
   * Where a person belongs, set by a program holding a staff key
   * (src/app/api-people.ts, beeline-4rta): the decision the membership form
   * below makes, through the same `commitDecisions`, so the overlay row, the
   * store and the person's history are the page's. What differs is the
   * vocabulary and two answers. A program names Master Melittology by its
   * code, `MM`, where the overlay writes `program`; it may only name what
   * the page's menu offers; and a value the person already has is answered
   * `unchanged` and writes nothing.
   */
  /**
   * Which Ideal Logic registration is a person's (beeline-w8ab.1), for the
   * API. It takes its turn with every other decision about a person, and is
   * written to its own table and not to the overlay (schema/014 says why).
   * Only the two kinds of evidence a person can give are accepted: the
   * nightly job's `handle` and sign-in's `sign_in_email` are theirs to write.
   */
  const setRegistration: PeopleDeps["setRegistration"] = (input) =>
    oneDecisionAtATime(async () => {
      const handle = parsePersonHandle(input.handle);
      const id = handle === null ? null : await resolvePersonHandle(db, handle);
      if (id === null) return { ok: false, refusal: "not_found" };
      if (input.evidence !== "staff" && input.evidence !== "register_email") {
        return {
          ok: false,
          refusal: "invalid",
          problem: `${JSON.stringify(input.evidence)} is not evidence a person can give. It is "staff" or "register_email".`,
        };
      }
      const decided = await decideRegistration(db, {
        personId: id,
        idealLogicId: input.idealLogicId === "" ? null : input.idealLogicId,
        evidence: input.evidence,
        decidedBy: input.author,
        reference: input.reference,
      });
      if (!decided.ok) {
        if (decided.refusal === "unknown_person") return { ok: false, refusal: "not_found" };
        if (decided.refusal === "name_differs") {
          return {
            ok: false,
            refusal: "invalid",
            problem:
              "The name on that registration is not this person's name, so the link was not made. Whether it is the same person is for staff to decide.",
          };
        }
        // The value is not repeated back: what was sent by mistake may be an
        // address, and this text is the caller's to log.
        return {
          ok: false,
          refusal: "invalid",
          problem:
            "That is not the id of a registration Beeline has seen. An id looks like QNN6-MX8 and is matched exactly; Beeline knows the registrations its nightly ideal-logic-registrants job kept. An empty string unlinks the person.",
        };
      }
      return {
        ok: true,
        outcome: decided.outcome,
        person_id: id,
        was: decided.was ?? "",
        ideal_logic_id: input.idealLogicId,
        registrant: decided.registrant ?? "",
      };
    });

  /**
   * Whether a person's labels are mailed or kept in the lab (beeline-w8ab.4),
   * for the person's page and the API alike. It takes its turn with every
   * other decision about a person.
   */
  const setMailing: PeopleDeps["setMailing"] = (input) =>
    oneDecisionAtATime(async () => {
      const handle = parsePersonHandle(input.handle);
      const id = handle === null ? null : await resolvePersonHandle(db, handle);
      if (id === null) return { ok: false, refusal: "not_found" };
      if (input.instruction !== "mail" && input.instruction !== "keep_in_lab") {
        return { ok: false, refusal: "invalid", problem: 'The instruction is "mail" or "keep_in_lab".' };
      }
      const decided = await decideMailing(db, {
        personId: id,
        instruction: input.instruction,
        decidedBy: input.author,
        reference: input.reference,
      });
      if (!decided.ok) return { ok: false, refusal: "not_found" };
      return { ok: true, outcome: decided.outcome, person_id: id, was: decided.was, instruction: input.instruction };
    });

  /** Mark a person as an expert determiner for a taxon or for every name, or take that mark away, for the API (beeline-kgyd.17, beeline-jwjf); the page's form calls decideExpert the same way. */
  const setExpert: PeopleDeps["setExpert"] = (input) =>
    oneDecisionAtATime(async () => {
      const handle = parsePersonHandle(input.handle);
      const id = handle === null ? null : await resolvePersonHandle(db, handle);
      if (id === null) return { ok: false, refusal: "not_found" };
      // Every taxon is found first, so a name the tree lacks refuses the whole request before anything is written.
      const changes: MarkChange[] = [];
      for (const change of input.changes) {
        let animalId: number | null = null;
        if (change.taxon !== null) {
          animalId = await markableNode(db, change.taxon.rank, change.taxon.name);
          if (animalId === null) return { ok: false, refusal: "invalid", problem: `No ${change.taxon.rank} named ${change.taxon.name} is in the tree.` };
        }
        changes.push({ animalId, isExpert: change.expert });
      }
      const decided = await applyExpertMarks(db, { personId: id, changes, decidedBy: input.author, reason: input.reason, reference: input.reference });
      if (!decided.ok && decided.refusal === "taxon_rank") {
        return { ok: false, refusal: "invalid", problem: `${decided.name} is a ${decided.rank}, which can be filed elsewhere later. Mark the genus or family it belongs to, or a species.` };
      }
      if (!decided.ok) return { ok: false, refusal: "not_found" };
      const person = await db.selectFrom("person").select("display_name").where("entity_id", "=", id).executeTakeFirstOrThrow();
      const first = input.changes[0]!;
      const standing = input.listed ? (await expertStanding(db, id)).isExpert : first.expert;
      return {
        ok: true,
        outcome: decided.outcome,
        person_id: id,
        display_name: person.display_name,
        expert: standing,
        taxon: input.listed ? null : first.taxon,
        marks: input.listed ? input.changes : null,
      };
    });

  const setMembership: PeopleDeps["setMembership"] = (input) =>
    oneDecisionAtATime(async () => {
      const handle = parsePersonHandle(input.handle);
      const id = handle === null ? null : await resolvePersonHandle(db, handle);
      const person = id === null ? null : await personDetail(db, id);
      if (person === null) return { ok: false, refusal: "not_found" };
      const offered = ["MM", ...(await atlasOptions(db)).map((a) => a.code)];
      if (input.belongsTo !== "" && !offered.includes(input.belongsTo)) {
        return {
          ok: false,
          refusal: "invalid",
          problem: `${JSON.stringify(input.belongsTo)} is not somewhere a person can belong. It is one of ${offered.join(", ")}, or an empty string for nothing recorded.`,
        };
      }
      const was = person.membership === null ? "" : person.membership === PROGRAM_MEMBERSHIP ? "MM" : (person.atlas_code ?? "");
      const answer = { person_id: person.person_id, was, belongs_to: input.belongsTo };
      if (was === input.belongsTo) return { ok: true, outcome: "unchanged", ...answer };
      let ref: string;
      try {
        ref = personRef({ ...person, nameIsUnique: await nameIsUnique(db, person.display_name) });
      } catch (err) {
        return { ok: false, refusal: "unresolved", problem: (err as Error).message };
      }
      const outcome = await commitDecisions({
        rows: [
          {
            person_ref: ref,
            field: "home_atlas",
            value: input.belongsTo === "MM" ? PROGRAM_MEMBERSHIP : input.belongsTo,
            author: input.author,
            reason: input.reason,
          },
        ],
        ref,
        author: input.author,
        reason: input.reason,
        personId: person.person_id,
        boundBefore: person.inat_user_id,
        findAfter: async () => person.person_id,
      });
      if (outcome.problem !== null) return { ok: false, refusal: "unresolved", problem: outcome.problem };
      return { ok: true, outcome: outcome.applied ? "saved" : "recorded_not_applied", ...answer };
    });

  const text = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

  app.post("/people/:id/account", (c) =>
    decide(c, (form) => {
      const uid = text(form, "inat_user_id");
      const login = text(form, "login");
      // Login rides along so the overlay reads as something a human can check.
      return [["inat_user_id", uid === "" ? "" : login === "" ? uid : `${uid} ${login}`]];
    }),
  );

  app.post("/people/:id/names", (c) =>
    decide(c, (form) => [
      ["display_name", text(form, "display_name")],
      ["given_name", text(form, "given_name")],
      ["family_name", text(form, "family_name")],
      ["label_name", text(form, "label_name")],
    ]),
  );

  // An ORCID iD staff recorded (beeline-0544): normalised from whatever was
  // pasted, and refused before the overlay is written when it fails its
  // checksum or another person already holds it — decide writes the file
  // first, and an unappliable row there would fail on every rebuild. The
  // holder is asked inside the decision lock, so two staff saving one iD
  // for two people cannot both pass.
  app.post("/people/:id/orcid", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const form = await c.req.formData();
    const given = text(form, "orcid");
    const orcid = given === "" ? "" : parseOrcid(given);
    if (orcid === null) return showPerson(c, undefined, m.people.orcidInvalid(given));
    return oneDecisionAtATime(async () => {
      const person = await personFromUrl(c);
      if (person === null) return errorResponse(c, "notFound", { message: m.people.notFound });
      if (orcid !== "") {
        const holder = await db
          .selectFrom("person_orcid as o")
          .innerJoin("person as p", "p.entity_id", "o.person_id")
          .where("o.orcid", "=", orcid)
          .where("o.person_id", "<>", person.person_id)
          .select("p.display_name")
          .executeTakeFirst();
        if (holder !== undefined) return showPerson(c, undefined, m.people.orcidTaken(orcid, holder.display_name));
      }
      return decideInTurn(c, form, () => [["orcid", orcid]]);
    });
  });

  // Whether their labels are mailed or kept in the lab (beeline-w8ab.4).
  // Admin only, and refused while viewing as somebody else, as every write is.
  /** Decide whether a person may enter trap samples, and what to tell whoever decided. Called inside a turn. */
  const trapSamplingAnswer = async (
    m: Messages,
    person: { person_id: number; display_name: string },
    granted: boolean,
    decidedBy: string,
  ): Promise<{ notice?: string; problem?: string }> => {
    const t = m.trapSamplers;
    const name = person.display_name;
    const decided = await decideTrapSampling(db, { personId: person.person_id, granted, decidedBy });
    if (!decided.ok) return { problem: decided.refusal === "always" ? t.always(name) : m.people.notFound };
    if (decided.outcome === "unchanged") return { notice: granted ? t.unchangedAllowed(name) : t.unchangedStopped(name) };
    return { notice: granted ? t.savedAllowed(name) : t.savedStopped(name) };
  };

  app.post("/people/:id/mailing", async (c) => {
    if (c.get("acting").impersonating) return c.text(c.get("m").errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const form = await c.req.formData();
    const decided = await setMailing({
      handle: c.req.param("id") ?? "",
      instruction: text(form, "instruction"),
      author: c.get("session").login,
      reference: null,
    });
    if (!decided.ok) {
      if (decided.refusal === "not_found") return errorResponse(c, "notFound", { message: m.people.notFound });
      return showPerson(c, undefined, decided.problem);
    }
    return showPerson(
      c,
      decided.outcome === "unchanged"
        ? m.people.labelsUnchanged
        : decided.instruction === "mail"
          ? m.people.labelsSavedMail
          : m.people.labelsSavedKeep,
    );
  });

  // The names a person is an expert determiner for (beeline-kgyd.16, beeline-jwjf): add a mark for a taxon or for every name, or
  // take one away. Admin only, and refused while viewing as somebody else; a cross-origin POST is stopped earlier, by the
  // CSRF check every write passes.
  app.post("/people/:id/expert", async (c) => {
    if (c.get("acting").impersonating) return c.text(c.get("m").errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    const form = await c.req.formData();
    const choice = text(form, "expert");
    const scope = text(form, "scope");
    if ((choice !== "yes" && choice !== "no") || (scope !== "taxon" && scope !== "all" && scope !== "node")) return showPerson(c, undefined, m.people.expertBadChoice);
    let animalId: number | null = null;
    let named = m.people.expertEveryName;
    if (scope === "node") {
      // The remove button names the mark's node by id, so a node that has left the tree can still be removed.
      const raw = text(form, "animal_id").trim();
      if (!/^\d{1,15}$/.test(raw)) return showPerson(c, undefined, m.people.expertBadChoice);
      animalId = Number(raw);
      const found = (await sql<{ rank: string; scientific_name: string }>`SELECT rank, scientific_name FROM animal WHERE entity_id = ${animalId}`.execute(db)).rows[0];
      named = found === undefined ? m.people.expertNodeGone : `${found.scientific_name} (${found.rank})`;
    } else if (scope === "taxon") {
      const name = text(form, "taxon").trim();
      const rank = text(form, "taxon_rank").trim();
      if (name === "" || rank === "") return showPerson(c, undefined, m.people.expertTaxonMissing);
      animalId = await markableNode(db, rank, name);
      if (animalId === null) return showPerson(c, undefined, m.people.expertTaxonUnknown(rank, name));
      named = `${name} (${rank})`;
    }
    // The URL's person is found inside the turn, as decideInTurn does: a decision waiting ahead of this one may move a
    // login to another person, and the mark must go to whoever the URL names when it is written.
    const decided = await oneDecisionAtATime(async () => {
      const person = await personFromUrl(c);
      if (person === null) return { ok: false as const, refusal: "unknown_person" as const };
      return decideExpert(db, { personId: person.person_id, isExpert: choice === "yes", animalId, decidedBy: c.get("session").login, reason: text(form, "reason") });
    });
    if (!decided.ok && decided.refusal === "taxon_rank") return showPerson(c, undefined, m.people.expertTaxonRank(decided.rank, decided.name));
    if (!decided.ok) return errorResponse(c, "notFound", { message: m.people.notFound });
    return showPerson(c, decided.outcome === "unchanged" ? m.people.expertUnchanged : choice === "yes" ? m.people.expertSavedMark(named) : m.people.expertSavedRemoved(named));
  });

  // Whether they may enter trap samples (beeline-3vs.1); the page for staff and leads is /trap-samples/people.
  app.post("/people/:id/trap-sampling", async (c) => {
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const granted = text(await c.req.formData(), "granted");
    if (granted !== "yes" && granted !== "no") return c.text("granted must be yes or no.", 400);
    const answer = await oneDecisionAtATime(async () => {
      const person = await personFromUrl(c);
      return person === null ? null : trapSamplingAnswer(m, person, granted === "yes", c.get("session").login);
    });
    if (answer === null) return errorResponse(c, "notFound", { message: m.people.notFound });
    return showPerson(c, answer.notice, answer.problem);
  });

  // Who may enter trap samples, for staff and the leads of any program (beeline-3vs.1). Asked of whoever is signed in,
  // as a program's Data tab is, and never of a person they act for. Everybody else is told there is no such page.
  const trapSamplersPage = async (c: Context<AppEnv>, shown: { typed?: string; notice?: string; problem?: string } = {}, status: 200 | 400 = 200) => {
    const m = c.get("m");
    const people = await db.selectFrom("person").select("display_name").distinct().orderBy("display_name").execute();
    const choices = people.map((p) => ({ value: p.display_name }));
    return c.html(await page(c, m.trapSamplers.title, <TrapSamplersPage m={m} people={await listTrapSamplers(db)} choices={choices} {...shown} />), status);
  };

  app.get(TRAP_SAMPLERS_HREF, async (c) => {
    if (!(await mayDecideTrapSampling(db, dataPersonOf(c), c.get("admin")))) return errorResponse(c, "notFound");
    return trapSamplersPage(c);
  });

  app.post(TRAP_SAMPLERS_HREF, async (c) => {
    const m = c.get("m");
    if (!(await mayDecideTrapSampling(db, dataPersonOf(c), c.get("admin")))) return errorResponse(c, "notFound");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (conn === undefined) return c.text("This instance cannot change who enters trap samples.", 503);
    const form = await c.req.formData();
    const granted = text(form, "granted");
    if (granted !== "yes" && granted !== "no") return c.text("granted must be yes or no.", 400);
    const typed = text(form, "person").trim();
    if (typed === "") return trapSamplersPage(c, { problem: m.trapSamplers.nameMissing }, 400);
    const answer = await oneDecisionAtATime(async () => {
      // Asked again inside the turn: a decision that waited may follow one that took the lead away.
      if (!(await mayDecideTrapSampling(db, dataPersonOf(c), c.get("admin")))) return null;
      const found = await matchName(conn, typed, await readPeople(conn), c.get("admin"));
      if (typeof found === "string") return { problem: m.trapSamplers.notFound(found), typed };
      return trapSamplingAnswer(m, found, granted === "yes", c.get("session").login);
    });
    if (answer === null) return errorResponse(c, "notFound");
    return trapSamplersPage(c, answer, answer.problem === undefined ? 200 : 400);
  });

  app.post("/people/:id/membership", (c) => decide(c, (form) => [["home_atlas", text(form, "home_atlas")]]));

  app.post("/people/:id/admin", (c) => decide(c, (form) => [["admin", text(form, "admin")]]));

  // The whole set, not one grant: `acts_for` is latest-wins on a single
  // overlay row, so the field states everyone this person may act for and an
  // empty field revokes the lot (beeline-oyl).
  app.post("/people/:id/delegate", (c) => decide(c, (form) => [["acts_for", text(form, "acts_for")]]));

  // One change per form — add a program from the dropdown, or remove one by
  // its pill — made into the whole set the overlay row states, sorted so the
  // row reads the same as the store does (beeline-7c1). A code no program has
  // is refused here, before the overlay: decide writes the file first, and an
  // unappliable row there would replace the last good decision, so the next
  // rebuild would drop every lead the person holds.
  app.post("/people/:id/leads", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const person = await personFromUrl(c);
    if (person === null) return errorResponse(c, "notFound", { message: c.get("m").people.notFound });
    const form = await c.req.formData();
    const program = text(form, "program");
    const change = text(form, "change");
    if (program === "") return showPerson(c);
    const known = new Set((await programOptions(db)).map((x) => x.code));
    if (!known.has(program)) return showPerson(c, undefined, `no program with code '${program}'`);
    const leads = new Set(person.leads);
    if (change === "add") leads.add(program);
    else if (change === "remove") leads.delete(program);
    else return showPerson(c, undefined, `'${change}' is neither add nor remove`);
    return decide(c, () => [["leads", [...leads].sort().join(";")]]);
  });

  // ── Collectors Beeline does not know (beeline-e85) ─────────────────────
  // Records from iNaturalist users no person is connected to, grouped by the
  // program whose region they fell in; connecting the account to somebody
  // here, or adding somebody new, makes them samples at once. Admin-gated,
  // and refused outright while impersonating, as every staff write is.
  const unclaimedObserver = async (c: Context<AppEnv>) => {
    const raw = c.req.param("uid") ?? "";
    if (!/^\d{1,15}$/.test(raw)) return null;
    return observerDetail(db, Number(raw));
  };

  /**
   * The observer's page. Once nobody waits under the account — as when a
   * decision just lost a race to another — a problem is said on the list
   * rather than answered with a 404 that hides it.
   */
  const showObserver = async (c: Context<AppEnv>, problem?: string) => {
    const m = c.get("m");
    const detail = await unclaimedObserver(c);
    if (detail === null) {
      if (problem === undefined) return errorResponse(c, "notFound", { message: m.unclaimed.gone });
      return c.html(
        await page(c, m.unclaimed.title, <UnclaimedPage m={m} listing={await listUnclaimed(db)} problem={problem} />),
      );
    }
    return c.html(
      await page(
        c,
        `@${detail.observer.login}`,
        <ObserverPage m={m} detail={detail} people={await bindablePeople(db)} problem={problem} />,
      ),
    );
  };

  // ── Registrations in Ideal Logic (beeline-w8ab.2) ───────────────────────
  // Which registration is each collector's: the collectors with no decision,
  // the registrants that might be theirs, and the registrants nobody is
  // linked to. Admin-gated, and refused outright while impersonating, as
  // every staff write is. Nothing on these pages is an address or an email
  // address; Beeline holds neither.
  const showRegistrations = async (
    c: Context<AppEnv>,
    opts: { notice?: string; problem?: string; query?: RegistrationsQuery } = {},
  ) => {
    const m = c.get("m");
    const query = opts.query ?? parseRegistrationsQuery(new URL(c.req.url).searchParams);
    return c.html(
      await page(
        c,
        m.registrations.title,
        <RegistrationsPage m={m} listing={await listRegistrations(db)} notice={opts.notice} problem={opts.problem} query={query} />,
      ),
      opts.problem === undefined ? 200 : 422,
    );
  };

  app.get("/registrations", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    // A confirmation arrives in the address, since a decision redirects here
    // rather than answering with the page (so a reload does not repeat it).
    const url = new URL(c.req.url);
    const who = /^\d{1,15}$/.test(url.searchParams.get("for") ?? "") ? Number(url.searchParams.get("for")) : null;
    const saved = url.searchParams.get("saved");
    let notice: string | undefined;
    if (who !== null && saved !== null) {
      const person = await db.selectFrom("person").select("display_name").where("entity_id", "=", who).executeTakeFirst();
      const s = m.registrations.saved;
      if (person !== undefined) {
        if (saved === "none") notice = s.none(person.display_name);
        else if (saved === "unlinked") notice = s.unlinked(person.display_name);
        else if (saved === "unchanged") notice = s.unchanged(person.display_name);
        else if (saved === "linked") {
          // The id the decision saved travels in the address, so the sentence
          // describes that decision even if somebody has changed it since.
          const id = url.searchParams.get("id") ?? "";
          const row = await db
            .selectFrom("ideal_logic_registrant")
            .select(["given_name", "family_name"])
            .where("ideal_logic_id", "=", id)
            .executeTakeFirst();
          notice = s.linked(person.display_name, row === undefined ? "" : `${row.given_name} ${row.family_name}`);
        }
      }
    }
    return showRegistrations(c, { notice });
  });

  /**
   * One decision about one person's registration, from the screen. It takes
   * its turn with every other decision about a person, and records the
   * evidence `staff`. `kind` is what the button said: link the id typed or
   * chosen, record that there is none, or unlink (which records the same
   * as none, and is said differently on the person's own page).
   */
  const decideFromScreen = (kind: "link" | "none" | "unlink") => async (c: Context<AppEnv>) => {
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const r = m.registrations;
    const raw = c.req.param("id") ?? "";
    if (!/^\d{1,15}$/.test(raw)) return errorResponse(c, "notFound", { message: m.people.notFound });
    const personId = Number(raw);
    const form = await c.req.formData();
    const fromPerson = form.get("return") === "person";
    const typed = String(form.get("ideal_logic_id") ?? "").trim();
    // The filter and order the page had, handed back so the view survives the decision.
    const view = parseRegistrationsQuery(new URLSearchParams(String(form.get("view") ?? "")));
    const refuse = (why: string) =>
      fromPerson ? showPerson(c, undefined, why) : showRegistrations(c, { problem: why, query: view });
    if (kind === "link" && typed === "") return refuse(r.refused.blankId);
    const decided = await oneDecisionAtATime(() =>
      decideRegistration(db, {
        personId,
        idealLogicId: kind === "link" ? typed : null,
        evidence: "staff",
        decidedBy: c.get("session").login,
      }),
    );
    if (!decided.ok) {
      if (decided.refusal === "unknown_person") return errorResponse(c, "notFound", { message: m.people.notFound });
      return refuse(decided.refusal === "unknown_registration" ? r.refused.unknownRegistration : r.refused.unknownPerson);
    }
    const name = (await db.selectFrom("person").select("display_name").where("entity_id", "=", personId).executeTakeFirst())
      ?.display_name ?? "";
    const outcome = decided.outcome === "unchanged" ? "unchanged" : kind === "link" ? "linked" : kind === "none" ? "none" : "unlinked";
    if (fromPerson) {
      const said = r.saved;
      return showPerson(
        c,
        outcome === "linked"
          ? said.linked(name, decided.registrant ?? "")
          : outcome === "none"
            ? said.none(name)
            : outcome === "unlinked"
              ? said.unlinked(name)
              : said.unchanged(name),
      );
    }
    const savedId = outcome === "linked" ? `&id=${encodeURIComponent(typed)}` : "";
    const rest = registrationsParams(view).toString();
    return c.redirect(`/registrations?saved=${outcome}&for=${personId}${savedId}${rest === "" ? "" : `&${rest}`}#collectors`);
  };
  app.post("/registrations/:id/link", decideFromScreen("link"));
  app.post("/registrations/:id/none", decideFromScreen("none"));
  app.post("/registrations/:id/unlink", decideFromScreen("unlink"));

  app.get("/unclaimed", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const m = c.get("m");
    return c.html(await page(c, m.unclaimed.title, <UnclaimedPage m={m} listing={await listUnclaimed(db)} />));
  });

  app.get("/unclaimed/:uid", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    return showObserver(c);
  });

  /**
   * What `name:<name>` will resolve to when these rows are applied — asked of
   * the resolver the apply itself uses, because a current display name is not
   * all it reads: legacy promotion's every recorded spelling comes first, and
   * the renames among the rows. Checking display names alone let "MaryJo
   * Mosby" be *added* as new while the overlay connected the account to the
   * Mary Jo Mosby already here. Null where there is no connection to ask (a
   * test without one), where current names are all there is.
   */
  const resolveName = async (name: string, rows: readonly PersonOverlayRow[]) =>
    conn === undefined ? null : (await resolver(conn, rows)).resolve(`name:${name}`);

  /** Whoever now holds the observer's account. */
  const holderOf = async (uid: number) =>
    (await db.selectFrom("inat_account").select("person_id").where("inat_user_id", "=", BigInt(uid)).executeTakeFirst())
      ?.person_id ?? null;

  /**
   * After the person decision: make the observer's records into samples now
   * (src/app/unclaimed.ts, mintNow), and say so on the list. A failure to
   * mint is not a failure to connect — the decision is saved and the nightly
   * makes the samples — so it is said rather than thrown.
   *
   * The sample log is reconciled afterwards by a full pass, filed as the
   * promotion it was: mintNow runs the whole store's promotion, not only this
   * observer's, and a narrowed pass records nothing for a sample it has no
   * earlier row for — which is every sample just made. Who caused it is in
   * the person log, against the decision. Not awaited: the page need not wait
   * for the log, and the log's own queue keeps passes from interleaving.
   */
  const afterConnecting = async (
    c: Context<AppEnv>,
    detail: ObserverDetail,
    decided: { personId: number | null; name: string; applied: boolean },
  ) => {
    const m = c.get("m");
    const u = m.unclaimed;
    const { user_id: uid, login } = detail.observer;
    const person = decided.personId === null ? null : await personDetail(db, decided.personId);
    const name = person?.display_name ?? decided.name;
    let text = u.connected(login, name);
    if (!decided.applied || mintConn === undefined) {
      text = `${text} ${u.notMadeYet}`;
    } else {
      try {
        const made = await mintNow(mintConn, uid, { sampleOverlayPath: sampleOverlay });
        text = `${text} ${u.outcome(made.made, made.linked, made.left)}`;
        // No reason: the pass files every change it finds, and most of a
        // store-wide promotion's are not this connection's doing — another
        // volunteer's renumbering would read as caused by it.
        void recordSampleChanges(kyselyReader(db), samplePaths, { source: "observation_promotion" }).then(
          (recorded) => {
            if (recorded.refused != null) console.warn(`sample history not recorded: ${recorded.refused}`);
          },
          (err) => console.warn(`could not record the samples made for @${login}: ${(err as Error).message}`),
        );
      } catch (err) {
        reportAppError(err as Error, c);
        text = `${text} ${u.notMadeYet}`;
      }
    }
    const personHref = person === null ? "/people" : `/people/${encodeURIComponent(personHandle(person))}`;
    return c.html(
      await page(
        c,
        u.title,
        <UnclaimedPage m={m} listing={await listUnclaimed(db)} notice={{ text, personHref, personName: name }} />,
      ),
    );
  };

  // Somebody already here: their account becomes this one. Named by display
  // name, the way the form offers them, so a name two people share is
  // refused rather than guessed between; someone already connected to
  // another account is refused too, since a person holds one and moving
  // theirs is a decision for their own page.
  app.post("/unclaimed/:uid/connect", async (c) => {
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const u = m.unclaimed;
    const form = await c.req.formData();
    return oneDecisionAtATime(async () => {
      const detail = await unclaimedObserver(c);
      if (detail === null) return errorResponse(c, "notFound", { message: u.gone });
      const name = String(form.get("person") ?? "").trim();
      const reason = String(form.get("reason") ?? "").trim() || u.connectedReason(detail.observer.records);
      const found = await db.selectFrom("person").select("entity_id").where("display_name", "=", name).execute();
      if (found.length === 0) return showObserver(c, u.nobodyCalled(name));
      if (found.length > 1) return showObserver(c, u.nameShared(name));
      const person = await personDetail(db, found[0]!.entity_id);
      if (person === null) return showObserver(c, u.nobodyCalled(name));
      if (person.inat_user_id !== null) {
        return showObserver(c, u.alreadyHasAccount(name, person.login ?? String(person.inat_user_id)));
      }

      const author = c.get("session").login;
      const ref = personRef({ ...person, nameIsUnique: true });
      const { user_id, login } = detail.observer;
      const rows: PersonOverlayRow[] = [
        { person_ref: ref, field: "inat_user_id", value: `${user_id} ${login}`, author, reason },
      ];
      // The name has to reach this person when applied, not merely be theirs
      // now: an old spelling of somebody else's would connect the account to
      // them instead (legacy_person_name is read first).
      const resolved = await resolveName(person.display_name, rows);
      if (resolved !== null && !("id" in resolved && resolved.id === person.person_id)) {
        return showObserver(c, u.nameAmbiguous(name));
      }
      const outcome = await commitDecisions({
        rows,
        ref,
        author,
        reason,
        personId: person.person_id,
        boundBefore: null,
        findAfter: async () => person.person_id,
      });
      if (outcome.problem !== null) return showObserver(c, outcome.problem);
      return afterConnecting(c, detail, { personId: person.person_id, name, applied: outcome.applied });
    });
  });

  // Somebody new: the overlay's `create`, their account, and the name parts
  // their labels are set from. A name that would resolve to anybody already
  // here is refused rather than handed to `create`, which would read it as
  // that person, connect the account to them, and overwrite their name parts
  // without anyone having said so.
  app.post("/unclaimed/:uid/add", async (c) => {
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const u = m.unclaimed;
    const form = await c.req.formData();
    const text = (name: string) => String(form.get(name) ?? "").trim();
    return oneDecisionAtATime(async () => {
      const detail = await unclaimedObserver(c);
      if (detail === null) return errorResponse(c, "notFound", { message: u.gone });
      const name = text("display_name");
      const reason = text("reason") || u.connectedReason(detail.observer.records);
      if (name === "") return showObserver(c, u.nameBlank);

      const author = c.get("session").login;
      const ref = `name:${name}`;
      const { user_id, login } = detail.observer;
      const rows: PersonOverlayRow[] = (
        [
          ["create", "yes"],
          ["inat_user_id", `${user_id} ${login}`],
          ["given_name", text("given_name")],
          ["family_name", text("family_name")],
        ] as Array<[OverlayField, string]>
      )
        .filter(([field, value]) => field === "create" || field === "inat_user_id" || value !== "")
        .map(([field, value]) => ({ person_ref: ref, field, value, author, reason }));
      const taken = await db.selectFrom("person").select("entity_id").where("display_name", "=", name).execute();
      const resolved = await resolveName(name, rows);
      if (taken.length > 0 || (resolved !== null && !("missing" in resolved && resolved.missing === true))) {
        return showObserver(c, u.nameTaken(name));
      }
      const outcome = await commitDecisions({
        rows,
        ref,
        author,
        reason,
        personId: null,
        boundBefore: null,
        findAfter: () => holderOf(user_id),
      });
      if (outcome.problem !== null) return showObserver(c, outcome.problem);
      return afterConnecting(c, detail, { personId: outcome.personId, name, applied: outcome.applied });
    });
  });

  // Somebody with no records (beeline-2c3.33): the same rows /unclaimed's
  // add writes — create, the account, the name parts — plus admin for staff,
  // and the same refusal of a name that would reach somebody already here.
  // The account is read from iNaturalist again rather than trusted from the
  // form, so the login written beside the id is the one iNaturalist has now.
  app.post("/people/new", async (c) => {
    const m = c.get("m");
    if (c.get("acting").impersonating) return c.text(m.errors.readOnlyImpersonating, 403);
    if (!c.get("admin")) return c.text("Admins only.", 403);
    const a = m.addPerson;
    const form = await c.req.formData();
    const field = (name: string) => String(form.get(name) ?? "").trim();
    const rawId = field("inat_user_id");
    if (!/^\d{1,12}$/.test(rawId)) return showAddPerson(c, "", a.problem(a.notAccount(rawId)));
    let profile: InatProfile | null;
    try {
      profile = await lookUpProfile(rawId);
    } catch (err) {
      console.warn(`[add person] iNaturalist lookup failed: ${(err as Error).message}`);
      return showAddPerson(c, "", a.lookupFailed);
    }
    if (profile === null) return showAddPerson(c, "", a.problem(a.noSuchAccount(rawId)));
    const found = profile;
    return oneDecisionAtATime(async () => {
      // Read inside the turn: somebody may have connected the account, or
      // its records may have arrived, since the form was drawn. Either way
      // the page now says so instead of offering the form.
      if ((await accountStanding(db, found.id)).kind !== "free") return showAddPerson(c, found.login, undefined, found);
      const name = field("display_name");
      if (name === "") return showAddPerson(c, found.login, a.problem(a.nameBlank), found);
      const staff = form.get("staff") !== null;
      const reason = field("reason") || a.addedReason(staff);
      const author = c.get("session").login;
      const ref = `name:${name}`;
      const rows: PersonOverlayRow[] = (
        [
          ["create", "yes"],
          ["inat_user_id", `${found.id} ${found.login}`],
          ["given_name", field("given_name")],
          ["family_name", field("family_name")],
          ["admin", staff ? "yes" : ""],
        ] as Array<[OverlayField, string]>
      )
        .filter(([f, value]) => f === "create" || f === "inat_user_id" || value !== "")
        .map(([f, value]) => ({ person_ref: ref, field: f, value, author, reason }));
      const taken = await db.selectFrom("person").select("entity_id").where("display_name", "=", name).execute();
      const resolved = await resolveName(name, rows);
      if (taken.length > 0 || (resolved !== null && !("missing" in resolved && resolved.missing === true))) {
        return showAddPerson(c, found.login, a.problem(a.nameTaken(name)), found);
      }
      const outcome = await commitDecisions({
        rows,
        ref,
        author,
        reason,
        personId: null,
        boundBefore: null,
        findAfter: () => holderOf(found.id),
      });
      if (outcome.problem !== null) return showAddPerson(c, found.login, a.problem(outcome.problem), found);
      // No connection to apply with (a test without one): saved, and made at the next rebuild.
      if (!outcome.applied) return c.redirect("/people");
      return c.redirect(`/people/${encodeURIComponent(found.login)}`);
    });
  });

  app.post("/jobs/run/:name", async (c) => {
    if (!c.get("admin")) return c.text("Admins only.", 403);
    // Returns once the run is recorded, not when it ends: /jobs then shows it
    // running, and a long job no longer holds the request open until the
    // browser gives up on it. Closing the page never stopped a job, and still
    // does not.
    await jobsDep.start(c.req.param("name"));
    return c.redirect("/jobs");
  });

  return app;
}
