import { dirname, join, resolve } from "node:path";
import { queryCopyConflict, queryCopyFolderConflict } from "../query-copy.js";
import { parseServiceAccountKey, type ServiceAccountKey } from "../drive-service-account.js";
import type { EcdysisCredentials } from "../fetch-ecdysis.js";
import { parseEmailKey } from "../email-fingerprint.js";
import { createIdealLogicClient, type IdealLogicClient } from "../ideal-logic.js";
import type { FlyMetricsTarget } from "../fly-usage.js";
import type { OldBeelineCredentials } from "../legacy-copy.js";
import {
  DEFAULT_ADDITION_CAP,
  createGroupsClient,
  parseAnnouncementsMode,
  type AnnouncementsSettings,
} from "../announcements.js";
import { parseMembershipFromRegistrationMode, type MembershipFromRegistrationMode } from "../membership-from-registration.js";
import { OLD_BEELINE_ORIGIN } from "./old-beeline.js";
import { CHANGE_LOG } from "../person-change.js";
import { SAMPLE_CHANGE_LOG, SAMPLE_JOURNAL, SAMPLE_STATE_SNAPSHOT } from "../sample-change.js";

/**
 * App configuration, read once from the environment at startup.
 *
 * The app process is the sole owner of the database (ADR 0005); paths here
 * name the files it opens.
 */
export interface AppConfig {
  /** Listening port. */
  port: number;
  /** Path to the main database file the app owns read-write. */
  dbPath: string;
  /** Public origin of this instance, e.g. https://beeline.example — OAuth redirect target and CSRF origin check. */
  origin: string;
  /**
   * iNat logins allowed on the admin surface (/jobs, beeline-6va). The
   * checked-in default below is the real roster; BEELINE_ADMIN_LOGINS
   * overrides it when set (dev/testing). Development bypasses the check
   * entirely either way.
   */
  adminLogins: string[];
  /**
   * App-written correction events (in-app sample edits, beeline-2c3.8) —
   * outside the blow-away path so they survive rebuilds; promotion reads
   * them union the git-curated CSV (ADR 0004).
   */
  correctionsPath: string;
  /**
   * App-written store of staff decisions about people — account bindings,
   * home atlas, admin rights, name fixes, merges. Outside the blow-away path
   * for the same reason corrections are (ADR 0004): a rebuild must replay
   * them, not lose them.
   */
  personOverlayPath: string;
  /**
   * App-written store of staff decisions about samples — a locality set over
   * the observation's (beeline-649). Outside the blow-away path like the
   * person overlay; observation promotion replays it.
   */
  sampleOverlayPath: string;
  /**
   * App-written log of each program's contact address, as staff set it on
   * the program's page (beeline-rrit). Outside the blow-away path like the
   * overlays: no rebuild can reconstruct it.
   */
  programContactsPath: string;
  /**
   * The append-only log of what happened to a person, and when (beeline-o22).
   * Outside the blow-away path like the two overlays, and for a sharper
   * reason: a history a rebuild erases answers "who changed this" with
   * "nobody, we rebuilt it".
   */
  personChangesPath: string;
  /** Where sample history lives. The entries from the release that moved them into the store are rows of
   * `sample_change`; the old file, frozen and only read, is `sampleChangesPath`. The snapshot file is only what the
   * `sample_state` table was first imported from. The journal is written from the store after each commit, outside it
   * (beeline-j5bd, ADR 0009; the history of the split is in src/sample-change.ts). */
  sampleChangesPath: string;
  sampleJournalPath: string;
  sampleStatePath: string;
  /** Where rendered label sheets are cached, one PDF per print run (beeline-1kb.4). */
  printRunsDir: string;
  /** Where the files people upload are kept, one folder per upload (beeline-kgyd). */
  uploadsDir: string;
  /**
   * The images of newsletter issues, one flat folder of files named by their
   * SHA-256 (beeline-2zej.7, src/app/newsletter-files.ts). Not in the nightly
   * backup: restoring means posting the issues again.
   */
  newsletterFilesDir: string;
  /**
   * How many print runs and minted field numbers this deployment's store has
   * held (beeline-l3w7, src/registry-mark.ts). Beside the store and outside
   * it, so that a store moved over the live one cannot bring its own; the app
   * refuses to boot on a store that holds fewer. Not backed up, on purpose.
   */
  registryMarkPath: string;
  /** Where the nightly legacy-format export is written (beeline-6q8); regenerable, so not backed up. */
  exportsDir: string;
  /**
   * Deployment environment. Anything but 'production' renders the
   * environment banner (sandbox-until-launch, beeline-2u8).
   */
  environment: "development" | "sandbox" | "production";
  /**
   * Development-only session stub: sign every request in as this iNat login
   * until real auth lands (beeline-2c3.3). Ignored outside development.
   */
  devLogin: string | null;
  /** iNat project ids the sync jobs cover; empty = the jobs report nothing-to-do. */
  syncProjects: number[];
  /** Anti-entropy sweep depth in days: the presence-proof window (d1 = today - sweepDays). */
  sweepDays: number;
  /**
   * Where the header's "Send feedback" link addresses its email, or null to
   * offer no link. From the environment rather than checked in, because the
   * repository is public and the address is somebody's inbox.
   */
  feedbackEmail: string | null;
  /**
   * Where errors, logs and job check-ins are reported (beeline-8w6.1), or
   * null to report nothing — the app runs the same either way. From the
   * environment for the same reason as the feedback address: a DSN in a
   * public repository lets anybody send events into the project.
   */
  sentryDsn: string | null;
  /**
   * What a report calls this build, so an error can be tied to a deploy.
   * `BEELINE_RELEASE` when set, else the deployment tag Fly puts in
   * `FLY_IMAGE_REF` (`registry.fly.io/beeline:deployment-01M…`), else null.
   */
  release: string | null;
  /**
   * Where the resource-budget job reads the machine's usage (src/fly-usage.ts),
   * or null where there is no Fly machine to ask. The token is a read-only org
   * token, from the environment because it is a credential; the app name is
   * the one Fly sets on its machines.
   */
  flyMetrics: FlyMetricsTarget | null;
  /**
   * The Ecdysis login the ecdysis-fetch job signs in with (beeline-9ut.1), or
   * null to fetch nothing: Ecdysis serves its archive only to a signed-in
   * session. From the environment because it is a credential.
   */
  ecdysis: EcdysisCredentials | null;
  /**
   * The client for Ideal Logic's registrations (beeline-w8ab.1), or null
   * where no key is set: the nightly job then fetches nothing. The key is
   * `IDEAL_LOGIC_KEY`, from the environment because it is a credential. One
   * client for the whole process, so that the night's job and each download
   * of a print run's addresses draw on one daily count of requests.
   */
  idealLogic: IdealLogicClient | null;
  /**
   * The secret that keys the fingerprints of registrations' email addresses
   * (beeline-w8ab.7), from `REGISTRATION_EMAIL_KEY`, or null where it is
   * unset: the feature is then off, so no fingerprint is made and nobody is
   * linked at sign-in. Boot refuses a key under 32 bytes.
   */
  registrationEmailKey: Buffer | null;
  /**
   * Filling the announcements group from the nightly Ideal Logic fetch
   * (beeline-w8ab.9), or null where it is not set up: it needs the service
   * account's key (`BEELINE_GROUPS_KEY`) and the group's address
   * (`ANNOUNCEMENTS_GROUP`) together. `ANNOUNCEMENTS_MODE` is off (the
   * default), dry-run or add; `ANNOUNCEMENTS_CAP` raises the most one night
   * may add (25 otherwise).
   */
  announcements: AnnouncementsSettings | null;
  /**
   * Whether the nightly Ideal Logic job sets a membership for a person linked
   * to a registration who has none (beeline-w8ab.11), from `MEMBERSHIP_FROM_REGISTRATION`:
   * off (the default), dry-run (counts only, writes nothing) or on.
   */
  membershipFromRegistration: MembershipFromRegistrationMode;
  /** Where the Ecdysis archive and its change-probe baseline are kept between runs. */
  ecdysisDir: string;
  /**
   * Where the nightly backup goes (beeline-elf): the service account's key,
   * a secret, and the shared-drive folder it was added to. Null where neither
   * is set, which outside development fails the backup job every night
   * rather than letting it succeed at nothing.
   */
  driveBackup: { key: ServiceAccountKey; folderId: string } | null;
  /** Where a backup run writes its copies and archive before uploading them; emptied after each run. */
  backupsDir: string;
  /**
   * The copy of the store that SQL queries read (beeline-pnqr.4): the nightly
   * backup job replaces it after each good snapshot. It is plain and
   * unencrypted, in a folder named `query-copy` beside the live store unless
   * BEELINE_QUERY_COPY says otherwise, so it is on the same volume.
   */
  queryCopyPath: string;
  /**
   * The old Beeline's admin login, which the legacy-copy job copies printed
   * specimens in with (beeline-83b8.18) and the legacy-volunteer-import job
   * reads volunteers' determinations back with (beeline-c43w), or null to do
   * neither. From the environment because it is a credential.
   */
  oldBeeline: OldBeelineCredentials | null;
}

/**
 * The admin roster, checked in: who may see /jobs and trigger ingestion.
 * iNat logins, which are not names — 'beesofcanada' is Lincoln Best — and are
 * matched exactly, so each was verified against the iNat API rather than
 * inferred from a person's name (beeline-eft).
 */
export const ADMIN_LOGINS = [
  "rainhead", // Peter Abrahamsen, 728554
  "amelathopoulos", // Andony Melathopoulos, 429964
  "clankford", // Caleb Lankford, 8407319
  "bzand", // Bonnie Zand, 3269791
  "karen_wright", // Karen Wright, 6560268
  "beesofcanada", // Lincoln R. Best, 760776
];

/**
 * Where the nightly backup leaves the copy that SQL queries read when neither
 * BEELINE_QUERY_COPY nor BEELINE_DB says: in a folder of its own, because the
 * folder is kept read-only (`keepQueryCopy`, src/store-backup.ts). With
 * BEELINE_DB set, the same folder name beside the store.
 */
export const DEFAULT_QUERY_COPY_PATH = "data/query-copy/query-copy.duckdb";

/**
 * Where the copy kept for queries is, from the environment alone: the path
 * the nightly backup writes and `pnpm store:query` reads, worked out in one
 * place so the two cannot disagree. `BEELINE_QUERY_COPY` if set, otherwise a
 * `query-copy` folder beside the store named by `BEELINE_DB`.
 */
export function queryCopyPathFrom(env: Record<string, string | undefined>): string {
  return (
    env.BEELINE_QUERY_COPY ??
    (env.BEELINE_DB === undefined
      ? DEFAULT_QUERY_COPY_PATH
      : join(dirname(env.BEELINE_DB), "query-copy", "query-copy.duckdb"))
  );
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const environment = env.BEELINE_ENV ?? "development";
  if (environment !== "development" && environment !== "sandbox" && environment !== "production") {
    throw new Error(`BEELINE_ENV must be development|sandbox|production, got '${environment}'`);
  }
  const port = env.PORT ? Number(env.PORT) : 0xbee; // 3054: unmistakably ours among the neighbors' dev servers
  // The origin decides the cookie Secure flag, the OAuth redirect_uri, and
  // the CSRF origin check; a deploy that forgot it must not limp along on
  // localhost defaults (beeline-4cb).
  const origin = env.BEELINE_ORIGIN ?? null;
  if (origin === null && environment !== "development") {
    throw new Error(`BEELINE_ORIGIN is required outside development, e.g. https://melittologist.org`);
  }
  // A bare origin, checked here rather than discovered at sign-in. This value
  // becomes the OAuth `redirect_uri` by concatenation
  // (`${origin}/auth/inat/callback`, src/app/auth.tsx), iNaturalist matches it
  // against the one registered URI exactly, and it is sent twice — once on the
  // authorize redirect and again on the token exchange. So a trailing slash
  // yields `//auth/inat/callback` and fails on the SECOND leg, after the
  // person has already signed in at iNaturalist and been sent back: the
  // symptom is the generic sign-in failure page, which points nowhere near
  // the cause.
  if (origin !== null) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`BEELINE_ORIGIN must be an absolute URL, got '${origin}'`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`BEELINE_ORIGIN must be http or https, got '${origin}'`);
    }
    if (origin !== parsed.origin) {
      throw new Error(
        `BEELINE_ORIGIN must be a bare origin — no path, no trailing slash. Got '${origin}', meaning '${parsed.origin}'`,
      );
    }
  }
  // Sync settings fail here, at boot, not at 2am when the nightly first
  // reads them (beeline-vni).
  const syncProjects = (env.BEELINE_SYNC_PROJECTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .map((s) => {
      const id = Number(s);
      if (!Number.isInteger(id) || id <= 0) {
        throw new Error(`BEELINE_SYNC_PROJECTS must be comma-separated iNat project ids, got '${s}'`);
      }
      return id;
    });
  const sweepDays = env.BEELINE_SWEEP_DAYS ? Number(env.BEELINE_SWEEP_DAYS) : 365;
  if (!Number.isInteger(sweepDays) || sweepDays <= 0) {
    throw new Error(`BEELINE_SWEEP_DAYS must be a whole number of days, got '${env.BEELINE_SWEEP_DAYS}'`);
  }
  // Spliced into a mailto URL, so anything that would end the address part
  // early — a query, a fragment, whitespace — is a boot error, not a broken link.
  // Both or neither: half a login would fail every night at 3am instead of
  // here, where the deploy that set it can see.
  const ecdysisUser = env.ECDYSIS_USERNAME?.trim() || null;
  const ecdysisPassword = env.ECDYSIS_PASSWORD || null;
  if ((ecdysisUser === null) !== (ecdysisPassword === null)) {
    throw new Error("ECDYSIS_USERNAME and ECDYSIS_PASSWORD must be set together");
  }
  // Both or neither, and the key read now: a key that is not one would
  // otherwise be found at 3am by the job it exists for.
  const driveKey = env.BEELINE_DRIVE_KEY?.trim() || null;
  const backupFolder = env.BEELINE_BACKUP_FOLDER?.trim() || null;
  if ((driveKey === null) !== (backupFolder === null)) {
    throw new Error("BEELINE_DRIVE_KEY and BEELINE_BACKUP_FOLDER must be set together");
  }
  const driveBackup =
    driveKey !== null && backupFolder !== null ? { key: parseServiceAccountKey(driveKey), folderId: backupFolder } : null;
  const groupsKey = env.BEELINE_GROUPS_KEY?.trim() || null;
  const announcementsGroup = env.ANNOUNCEMENTS_GROUP?.trim() || null;
  if ((groupsKey === null) !== (announcementsGroup === null)) {
    throw new Error("BEELINE_GROUPS_KEY and ANNOUNCEMENTS_GROUP must be set together");
  }
  const announcementsMode = parseAnnouncementsMode(env.ANNOUNCEMENTS_MODE);
  const announcementsCap = env.ANNOUNCEMENTS_CAP?.trim() ? Number(env.ANNOUNCEMENTS_CAP.trim()) : DEFAULT_ADDITION_CAP;
  if (!Number.isInteger(announcementsCap) || announcementsCap < 1) {
    throw new Error("ANNOUNCEMENTS_CAP must be a whole number of at least 1");
  }
  const announcements: AnnouncementsSettings | null =
    groupsKey !== null && announcementsGroup !== null
      ? {
          mode: announcementsMode,
          cap: announcementsCap,
          client: createGroupsClient({ key: parseServiceAccountKey(groupsKey, "BEELINE_GROUPS_KEY"), group: announcementsGroup }),
        }
      : null;
  const oldUser = env.OLD_BEELINE_USERNAME?.trim() || null;
  const oldPassword = env.OLD_BEELINE_PASSWORD || null;
  if ((oldUser === null) !== (oldPassword === null)) {
    throw new Error("OLD_BEELINE_USERNAME and OLD_BEELINE_PASSWORD must be set together");
  }
  // Overridable so a test, or a rehearsal, can point the copy at a server of its own.
  const oldOrigin = env.OLD_BEELINE_API_ORIGIN?.trim() || OLD_BEELINE_ORIGIN;
  if (oldOrigin !== new URL(oldOrigin).origin) {
    throw new Error(`OLD_BEELINE_API_ORIGIN must be a bare origin, got '${oldOrigin}'`);
  }
  const feedbackEmail = env.BEELINE_FEEDBACK_EMAIL?.trim() || null;
  if (feedbackEmail !== null && !/^[^\s@,?#&]+@[^\s@,?#&]+(,[^\s@,?#&]+@[^\s@,?#&]+)*$/.test(feedbackEmail)) {
    throw new Error(`BEELINE_FEEDBACK_EMAIL must be an address or a comma-separated list of them, got '${feedbackEmail}'`);
  }
  const dbPath = env.BEELINE_DB ?? "beeline.duckdb";
  const queryCopyPath = queryCopyPathFrom(env);
  const clash = queryCopyConflict(queryCopyPath, [dbPath]);
  if (clash !== null) {
    throw new Error(`BEELINE_QUERY_COPY (${queryCopyPath}) is ${clash}: the nightly backup would replace the live store with it`);
  }
  const appWrites = [
    dbPath,
    env.BEELINE_CORRECTIONS ?? "data/corrections.csv",
    env.BEELINE_PERSON_OVERLAY ?? "data/person-overlay.csv",
    env.BEELINE_SAMPLE_OVERLAY ?? "data/sample-overlay.csv",
    env.BEELINE_PROGRAM_CONTACTS ?? "data/program-contacts.csv",
    env.BEELINE_PERSON_CHANGES ?? CHANGE_LOG,
    env.BEELINE_SAMPLE_CHANGES ?? SAMPLE_CHANGE_LOG,
    env.BEELINE_SAMPLE_JOURNAL ?? SAMPLE_JOURNAL,
    env.BEELINE_SAMPLE_STATE ?? SAMPLE_STATE_SNAPSHOT,
  ];
  // The journal is a file of its own: pointed at the frozen log or the snapshot file, it would be written into them.
  const journalPath = env.BEELINE_SAMPLE_JOURNAL ?? SAMPLE_JOURNAL;
  for (const [name, other] of [["BEELINE_SAMPLE_CHANGES", env.BEELINE_SAMPLE_CHANGES ?? SAMPLE_CHANGE_LOG], ["BEELINE_SAMPLE_STATE", env.BEELINE_SAMPLE_STATE ?? SAMPLE_STATE_SNAPSHOT]] as const) {
    if (resolve(journalPath) === resolve(other)) {
      throw new Error(`BEELINE_SAMPLE_JOURNAL (${journalPath}) is the same file as ${name}: the journal needs a file of its own`);
    }
  }
  const shared = queryCopyFolderConflict(queryCopyPath, appWrites);
  if (shared !== null) {
    throw new Error(
      `BEELINE_QUERY_COPY (${queryCopyPath}) is in the folder of ${shared}: the copy needs a folder of its own, which is kept read-only`,
    );
  }
  return {
    port,
    dbPath,
    origin: origin ?? `http://localhost:${port}`,
    adminLogins:
      env.BEELINE_ADMIN_LOGINS === undefined
        ? ADMIN_LOGINS
        : env.BEELINE_ADMIN_LOGINS.split(",")
            .map((s) => s.trim())
            .filter((s) => s !== ""),
    correctionsPath: env.BEELINE_CORRECTIONS ?? "data/corrections.csv",
    personOverlayPath: env.BEELINE_PERSON_OVERLAY ?? "data/person-overlay.csv",
    sampleOverlayPath: env.BEELINE_SAMPLE_OVERLAY ?? "data/sample-overlay.csv",
    programContactsPath: env.BEELINE_PROGRAM_CONTACTS ?? "data/program-contacts.csv",
    personChangesPath: env.BEELINE_PERSON_CHANGES ?? CHANGE_LOG,
    sampleChangesPath: env.BEELINE_SAMPLE_CHANGES ?? SAMPLE_CHANGE_LOG,
    sampleJournalPath: env.BEELINE_SAMPLE_JOURNAL ?? SAMPLE_JOURNAL,
    sampleStatePath: env.BEELINE_SAMPLE_STATE ?? SAMPLE_STATE_SNAPSHOT,
    printRunsDir: env.BEELINE_PRINT_RUNS ?? "data/print-runs",
    uploadsDir: env.BEELINE_UPLOADS ?? "data/uploads",
    newsletterFilesDir: env.BEELINE_NEWSLETTER_FILES ?? "data/newsletter-files",
    registryMarkPath: env.BEELINE_REGISTRY_MARK ?? "data/registry-mark.json",
    exportsDir: env.BEELINE_EXPORTS ?? "data/exports",
    environment,
    devLogin: environment === "development" ? (env.BEELINE_DEV_LOGIN ?? null) : null,
    syncProjects,
    sweepDays,
    feedbackEmail,
    sentryDsn: env.SENTRY_DSN?.trim() || null,
    release: env.BEELINE_RELEASE?.trim() || env.FLY_IMAGE_REF?.split(":").pop()?.trim() || null,
    flyMetrics:
      env.FLY_METRICS_TOKEN?.trim() && env.FLY_APP_NAME?.trim()
        ? { token: env.FLY_METRICS_TOKEN.trim(), org: env.BEELINE_FLY_ORG?.trim() || "osu-mm", app: env.FLY_APP_NAME.trim() }
        : null,
    ecdysis: ecdysisUser !== null && ecdysisPassword !== null ? { username: ecdysisUser, password: ecdysisPassword } : null,
    registrationEmailKey: parseEmailKey(env.REGISTRATION_EMAIL_KEY),
    announcements,
    membershipFromRegistration: parseMembershipFromRegistrationMode(env.MEMBERSHIP_FROM_REGISTRATION),
    idealLogic: env.IDEAL_LOGIC_KEY?.trim() ? createIdealLogicClient({ key: env.IDEAL_LOGIC_KEY.trim() }) : null,
    ecdysisDir: env.BEELINE_ECDYSIS ?? "data/ecdysis",
    driveBackup,
    backupsDir: env.BEELINE_BACKUPS ?? "data/backups",
    queryCopyPath,
    oldBeeline: oldUser !== null && oldPassword !== null ? { origin: oldOrigin, username: oldUser, password: oldPassword } : null,
  };
}
