import { DuckDBConnection } from "@duckdb/node-api";
import { rebuildExpertCoverage } from "./expert-coverage.js";
import { loadDeterminerAliases } from "./determiner-aliases.js";
import { openDuckDb } from "./db.js";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fillEffortFromStored } from "./sample-method-row.js";
import { pathToFileURL } from "node:url";
import { ensureCorrectionsFile } from "./corrections.js";
import { applyPersonOverlay, type Unresolved } from "./apply-person-overlay.js";
import { mergeOverlays, readOverlay, CURATED_OVERLAY } from "./person-overlay.js";
import { changeLogFor, DEFAULT_DB, duckdbReader, recordPersonChanges } from "./person-change.js";
import { recordSampleChanges, sampleLogFor } from "./sample-change.js";
import { describeFiling, type FilingResult } from "./file-animals.js";
import { refreshPlantCommonNames } from "./plant-common-names.js";
import { applyTaxonCuration, CURATED_TAXON_CURATION, readTaxonCuration, type Unplaced } from "./taxon-curation.js";
import { PrintedStoreRefused, refusePromotionIntoPrintedStore } from "./registry-guard.js";

const INGEST_DIR = new URL("../ingest/", import.meta.url).pathname;

/**
 * The legacy name register is fetched, not checked in, so a store can be
 * promoted without one — a fresh clone, or anyone who has the occurrence dump
 * and not the register. Missing, it reads as empty rather than fatal: the
 * staging table and its curation views exist either way, and report nothing.
 */
const REGISTER_COLUMNS = ["userLogin", "fullName", "firstName", "firstNameInitial", "lastName"];
function registerSource(csvPath: string): string {
  if (!existsSync(csvPath)) {
    const nulls = REGISTER_COLUMNS.map((c) => `NULL::VARCHAR AS ${c}`).join(", ");
    return `(SELECT ${nulls} WHERE false)`;
  }
  return `read_csv('${csvPath.replaceAll("'", "''")}', header = true, all_varchar = true)`;
}

export interface PromotionCounts {
  staged: number;
  people: number;
  samples: number;
  specimens: number;
  locations: number;
  animals: number;
  determinations: number;
  blockedRows: number;
  unresolvedDeterminations: number;
  unresolvedDeterminerNames: number;
  /** Alias lines naming a spelling no staged row carries — a CSV typo. */
  unusedCollectorAliases: number;
  /** Taxon alias lines naming a spelling no staged row carries (beeline-45v.2). */
  unusedTaxonAliases: number;
  /** Animal nodes carrying an Ecdysis taxon id — zero until the thesaurus has been loaded (beeline-7gob). */
  animalsMatchedToEcdysis: number;
  /** Taxonomists' decisions replayed from ingest/taxon-curation.csv (beeline-45v.1). */
  taxonCurationApplied: number;
  /** Nodes the curation file brought into existence. */
  taxonCurationCreated: number;
  /** Curation rows whose node could not be placed — reported, never guessed at. */
  taxonCurationUnplaced: Unplaced[];
  /** What filing the tree under Ecdysis's subfamilies, tribes and subtribes did (src/file-animals.ts). Reports needsCachedLoad when the store's thesaurus holds none, as one reseeded from a copy made before they were kept. */
  filing: FilingResult;
  /** Logins two person records file under: one human twice, or a shared account. */
  collectorDuplicateLogins: number;
  correctionsApplied: number;
  correctionConflicts: number;
  /**
   * Rows staged from the legacy name register. Zero means there was no
   * register to read, which is not the same as a register that agrees —
   * `pnpm db:reseed` re-promotes from staging and would otherwise report a
   * clean worklist for a file it never opened.
   */
  registerStaged: number;
  /** Name parts the legacy register spells differently — a worklist (beeline-8t8). */
  registerNameConflicts: number;
  /** Staff decisions about people replayed onto the fresh store (ADR 0004). */
  personOverlayApplied: number;
  /** Overlay rows that named nobody — reported, never guessed at. */
  personOverlayUnresolved: Unresolved[];
}

/**
 * Every file promotion reads that is not the staged rows themselves.
 *
 * Named rather than positional, and required rather than defaulted, because
 * half of these paths point at files that exist only on the machine that
 * fetched or wrote them — `data/legacy/*` is gitignored, and so are
 * `data/corrections.csv` and `data/person-overlay.csv`. A defaulted parameter
 * a caller forgets is answered silently by whatever is in the developer's
 * working copy, which is a test that passes here and means nothing anywhere
 * else. So there is no default to forget: the ingest CLI names LIVE_INPUTS,
 * tests name their fixtures, and the type will not let either skip one
 * (beeline-cqk).
 */
export interface PromotionInputs {
  /** Curated legacy taxonomy, fetched beside the occurrence dump. */
  taxonomyCsv: string;
  determinerAliases: string;
  determinerRegister: string;
  /** Git-curated corrections (ADR 0004). */
  legacyCorrections: string;
  /** Corrections the app wrote, which win over the curated ones. */
  appCorrections: string;
  /** Git-curated staff decisions about people. */
  curatedOverlay: string;
  /** Overlay rows the app wrote, merged over the curated ones. */
  appOverlay: string;
  collectorAliases: string;
  /** Misspelt taxon names and the name each writer meant (beeline-45v.2). */
  taxonAliases: string;
  /** The program's stated departures from Ecdysis's thesaurus, each on a taxonomist's word (beeline-45v.1). */
  taxonCuration: string;
  /** The legacy name register (beeline-8t8); absent reads as empty. */
  usernameRegister: string;
}

/**
 * What a real ingest reads. Named in one place so that adding an input is one
 * edit rather than one per call site, and so the gitignored paths are all
 * visible together.
 */
export const LIVE_INPUTS: PromotionInputs = {
  taxonomyCsv: "data/legacy/taxonomy.csv",
  determinerAliases: "ingest/determiner-aliases.csv",
  determinerRegister: "ingest/determiner-register.csv",
  legacyCorrections: "ingest/legacy-corrections.csv",
  appCorrections: "data/corrections.csv",
  curatedOverlay: CURATED_OVERLAY,
  appOverlay: "data/person-overlay.csv",
  collectorAliases: "ingest/collector-aliases.csv",
  taxonAliases: "ingest/taxon-aliases.csv",
  taxonCuration: CURATED_TAXON_CURATION,
  usernameRegister: "data/legacy/usernames.csv",
};

/**
 * Promote staged legacy_occurrence rows into the model. Fresh model only.
 *
 * Two refusals, both before anything is written. A store that has printed is
 * refused first and by name (beeline-83b8.13): its print runs and minted
 * numbers hang off the records promotion would rebuild. Such a store always
 * has people too, since a run names who prepared it, so the person check
 * below would refuse it as well, but with a message that says nothing about
 * why the store must not be rebuilt.
 */
export async function promoteLegacy(
  conn: DuckDBConnection,
  inputs: PromotionInputs,
): Promise<PromotionCounts> {
  const {
    taxonomyCsv, determinerAliases, determinerRegister, legacyCorrections,
    appCorrections, curatedOverlay, appOverlay, collectorAliases, taxonAliases, taxonCuration, usernameRegister,
  } = inputs;
  const scalar = async (sql: string): Promise<number> => {
    const [[v]] = (await (await conn.run(sql)).getRows()) as [[bigint]];
    return Number(v);
  };
  await refusePromotionIntoPrintedStore(conn);
  if ((await scalar("SELECT count(*) FROM person")) > 0) {
    throw new Error("model already contains people — promotion runs only against a freshly built database");
  }
  await ensureCorrectionsFile(appCorrections); // read_csv fails on a missing file
  const promoteSql = await readFile(`${INGEST_DIR}promote-legacy.sql`, "utf8");
  await conn.run(
    promoteSql
      .replaceAll("{{LEGACY_CORRECTIONS}}", legacyCorrections.replaceAll("'", "''"))
      .replaceAll("{{APP_CORRECTIONS}}", appCorrections.replaceAll("'", "''"))
      .replaceAll("{{COLLECTOR_ALIASES}}", collectorAliases.replaceAll("'", "''")),
  );
  // A trap count the method as written states is a count of the method's traps, and the old effort column is kept
  // filled from it by the one function that writes it (src/sample-method-row.ts).
  const counted = await conn.runAndReadAll(`SELECT sample_id FROM sample_method WHERE trap_count IS NOT NULL ORDER BY sample_id`);
  await fillEffortFromStored(conn, counted.getRowObjectsJS().map((r) => Number(r.sample_id)));
  // Names come apart before anything reads them apart (beeline-qcd).
  await conn.run(
    (await readFile(`${INGEST_DIR}parse-names.sql`, "utf8"))
      .replaceAll("{{TAXON_ALIASES}}", taxonAliases.replaceAll("'", "''")),
  );
  const seedSql = await readFile(`${INGEST_DIR}seed-animals.sql`, "utf8");
  await conn.run(seedSql.replaceAll("{{TAXONOMY_CSV}}", taxonomyCsv.replaceAll("'", "''")));
  // The seed writes animal, so the nodes each mark covers are worked out again (beeline-jwjf).
  await rebuildExpertCoverage(conn);
  // The taxonomists' decisions, after the seed so their nodes are there to be
  // decided about, and before the match so a homonym resolution is honoured
  // by it. applyTaxonCuration ends by matching, against whatever thesaurus
  // the store carries (beeline-7gob): ecdysis_taxon is loaded on its own
  // schedule and survives a reseed, so a rebuilt tree is matched here rather
  // than waiting for the next fetch.
  const curation = await applyTaxonCuration(conn, await readTaxonCuration(taxonCuration));
  const detSql = await readFile(`${INGEST_DIR}promote-determinations.sql`, "utf8");
  await conn.run(
    detSql
      .replaceAll("{{DETERMINER_ALIASES}}", determinerAliases.replaceAll("'", "''"))
      .replaceAll("{{DETERMINER_REGISTER}}", determinerRegister.replaceAll("'", "''")),
  );
  // Last: people and their accounts exist by now, so every reference an
  // overlay row can name is there to be resolved.
  const overlay = await applyPersonOverlay(
    conn,
    mergeOverlays(await readOverlay(curatedOverlay), await readOverlay(appOverlay)),
  );
  // After the overlay: the register is compared against the bindings that
  // survive it, so a login the overlay rebound is not reported as a conflict
  // against the account it used to have.
  const registerSql = await readFile(`${INGEST_DIR}promote-register.sql`, "utf8");
  await conn.run(registerSql.replaceAll("{{REGISTER_SOURCE}}", registerSource(usernameRegister)));
  // Promotion is the one writer of a host name with no id, which a page reads through the copy of the
  // taxon each such name comes to (host_name_taxon_cache, beeline-rfkj.5), so the copy follows it. A
  // refresh that fails costs pages their host names until the next one (the app's boot runs one), and
  // must not fail a promotion whose writes are done, so it is reported, as the boot reports it.
  await refreshPlantCommonNames(conn).catch((err: unknown) =>
    console.error(`could not refresh the plant name copies after promotion: ${String(err)}`),
  );
  // Promotion creates people, and an alias binds to the person who has the display name: bring the bindings level with the
  // curated file now, so a build or reseed ends with current ones (beeline-jwjf).
  await loadDeterminerAliases(conn);

  return {
    staged: await scalar("SELECT count(*) FROM legacy_occurrence"),
    people: await scalar("SELECT count(*) FROM person"),
    samples: await scalar("SELECT count(*) FROM sample"),
    specimens: await scalar("SELECT count(*) FROM specimen"),
    locations: await scalar("SELECT count(*) FROM sample_location"),
    animals: await scalar("SELECT count(*) FROM animal"),
    determinations: await scalar("SELECT count(*) FROM determination"),
    blockedRows: await scalar(
      "SELECT count(DISTINCT _id) FROM legacy_promotion_finding WHERE severity = 'blocking'",
    ),
    unresolvedDeterminations: await scalar("SELECT count(*) FROM legacy_unresolved_determination"),
    unresolvedDeterminerNames: await scalar("SELECT count(*) FROM legacy_determiner_unresolved"),
    unusedCollectorAliases: await scalar("SELECT count(*) FROM legacy_collector_alias_unused"),
    unusedTaxonAliases: await scalar("SELECT count(*) FROM legacy_taxon_alias_unused"),
    animalsMatchedToEcdysis: await scalar("SELECT count(ecdysis_tid) FROM animal"),
    taxonCurationApplied: curation.applied,
    taxonCurationCreated: curation.created,
    taxonCurationUnplaced: curation.unplaced,
    filing: curation.filing,
    collectorDuplicateLogins: await scalar(
      "SELECT count(DISTINCT login) FROM legacy_collector_duplicate_candidate",
    ),
    correctionsApplied: await scalar(
      "SELECT count(*) FROM legacy_correction_state WHERE status IN ('applies', 'conflict')",
    ),
    registerStaged: await scalar("SELECT count(*) FROM legacy_username_register"),
    registerNameConflicts: await scalar("SELECT count(*) FROM legacy_register_name_conflict"),
    personOverlayApplied: overlay.applied,
    personOverlayUnresolved: overlay.unresolved,
    correctionConflicts: await scalar(
      "SELECT count(*) FROM legacy_correction_state WHERE status = 'conflict'",
    ),
  };
}

// CLI: pnpm legacy:promote [db]
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dbPath = process.argv[2] ?? DEFAULT_DB;
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  const counts = await promoteLegacy(conn, LIVE_INPUTS).catch((err: unknown) => {
    if (!(err instanceof PrintedStoreRefused)) throw err;
    console.error(`${dbPath}: ${err.message}`);
    conn.closeSync();
    process.exit(1);
  });

  // The admin seed, before the history is recorded rather than at the app's
  // next boot. The people in the bootstrap roster hold their rights through
  // this seed alone — never through an overlay row — so a freshly promoted
  // store has nobody who can administer it until something applies it, and
  // the change log would have recorded that gap as a revocation and the next
  // boot as a re-grant: a flap, twice per rebuild, that no person performed.
  //
  // Through the app's own configuration, not through the constant behind it:
  // a deployment that sets BEELINE_ADMIN_LOGINS or BEELINE_PERSON_OVERLAY has
  // said who its admins are and where its decisions live, and a seed reading
  // past both could re-grant somebody whose revocation it never read — which
  // then sticks, because the app's boot seed skips anyone already holding a
  // row (beeline-2c3.38).
  const { createKysely } = await import("./db.js");
  const { seedAdmins } = await import("./app/db.js");
  const { configFromEnv } = await import("./app/config.js");
  const appConfig = configFromEnv();
  const db = createKysely(instance);
  const seeded = await seedAdmins(
    db,
    appConfig.adminLogins,
    mergeOverlays(await readOverlay(CURATED_OVERLAY), await readOverlay(appConfig.personOverlayPath)),
  );

  // Last of all, with the people this run produced finally settled: what a
  // rebuild did to them is a change like any other, and used to leave no
  // trace but the code that did it (beeline-o22). Compared against the log
  // rather than against the old store, which this run has already replaced.
  // The log belongs to the database this was pointed at — promoting a scratch
  // copy must not diff its people against the deployed store's history.
  const log = changeLogFor(dbPath, process.env);
  const recorded =
    log === null
      ? null
      : await recordPersonChanges(duckdbReader(conn), log, { source: "legacy_promotion" });
  // Samples too (beeline-ewl, the second instance of ADR 0007): same pass
  // shape, same environment gate, baseline in the snapshot rather than the
  // log because this corpus is 67,887 rows wide.
  const samplePaths = sampleLogFor(dbPath, process.env);
  // Guarded like the boot pass: the promotion's own data committed long
  // before this line, and a history-write failure (disk full, an unwritable
  // data/) must not abort the run past the summary and the staged-rows
  // invariant check below. The next pass records the same differences,
  // attributed to itself.
  let sampleRecorded = null;
  try {
    sampleRecorded =
      samplePaths === null
        ? null
        : await recordSampleChanges(duckdbReader(conn), samplePaths, { source: "legacy_promotion" });
  } catch (err) {
    console.warn(`could not record sample history: ${(err as Error).message}`);
  }
  if (sampleRecorded?.refused != null) console.warn(`sample history not recorded: ${sampleRecorded.refused}`);
  if (log === null) {
    console.warn(
      `not recording person or sample history: ${dbPath} is not the database this environment keeps a change log for ` +
        `(${process.env.BEELINE_DB ?? DEFAULT_DB})`,
    );
  }
  await db.destroy();
  conn.closeSync();
  console.log(
    JSON.stringify(
      {
        ...counts,
        adminsSeeded: seeded,
        personChangesRecorded: recorded?.appended ?? null,
        sampleChangesRecorded: sampleRecorded?.appended ?? null,
        sampleBaselined: sampleRecorded?.baselined ?? false,
        sampleHistoryRefused: sampleRecorded?.refused ?? null,
      },
      null,
      2,
    ),
  );
  const filed = describeFiling(counts.filing);
  if (filed !== "") console.log(`\nfiling the tree under Ecdysis's subfamilies and tribes: ${filed}`);
  if (counts.specimens + counts.blockedRows !== counts.staged) {
    console.error("specimens + blocked rows ≠ staged rows — investigate before trusting this run");
    process.exit(1);
  }
}
