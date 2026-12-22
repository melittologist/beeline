import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql, type Kysely, type Transaction } from "kysely";
import type { Database } from "../model.js";
import { readSexAndCaste } from "../determination-fields.js";
import { linesCountingAsExpert } from "../expert-determiners.js";
import { nameStaffBlocks } from "./listings.js";
import { adoptEcdysisNamesIn } from "../adopt-ecdysis.js";
import { isWriteConflict } from "../write-conflict.js";
import { readDeterminer, type DeterminerReading } from "../determiner-name.js";
import { adoptionCandidates, namesToLookUp, resolveStaffName } from "./staff-name.js";
import type { CellValue, HeldItem, HoldReason, SeasonSplit, SpecimenDifference, UploadPlan } from "./upload-plan.js";

/**
 * A staff member's determinations from their specimens file, as new recorded determinations (beeline-kgyd.14,
 * Peter's rule: never change a taxonomist's identification, so every change is a new fact).
 *
 * The comparison (src/app/upload-plan.ts) says which rows have determination cells that differ from what Beeline
 * holds. This works out what each would be as a determination, or why it is held instead, and records the ones
 * that can be. A determination is recorded with channel `worksheet_import`, since DuckDB cannot add a value to
 * determination.channel's CHECK on a deployed store (ADR 0006), and a row of worksheet_determination names the
 * upload and the row of the file it came from, which is also how the page says afterwards what became of each row.
 *
 * Names and people are resolved as the loaders resolve them: a name through ingest/taxon-aliases.csv to exactly one
 * node of the tree; a determiner through the store's determiner_alias table (the alias file, loaded by src/determiner-aliases.ts),
 * or by matching a person's display name, read by src/determiner-name.ts. A cell the file left as it was keeps what the standing determination has, so nothing is looked up again
 * for it. A name the tree lacks is held, except in the expert columns of the staff file, where one that Ecdysis accepts is added to the tree
 * as the line is recorded (beeline-gfyv); an unknown determiner is held, not made.
 */

const ALIASES = (name: string) => new URL(`../../ingest/${name}`, import.meta.url).pathname;

/** A CSV with a header and no quoted commas, as the alias files are: one object per row. */
function readAliases(name: string): Array<Record<string, string>> {
  const [head, ...rows] = readFileSync(ALIASES(name), "utf8").split(/\r?\n/).filter((l) => l.trim() !== "");
  const columns = head!.split(",").map((c) => c.trim());
  return rows.map((line) => {
    const cells = line.split(",");
    return Object.fromEntries(columns.map((c, i) => [c, (cells[i] ?? "").trim()]));
  });
}

interface Aliases {
  genus: Map<string, string>;
  species: Map<string, string>;
}
let aliases: Aliases | null = null;
export function loadAliases(): Aliases {
  if (aliases !== null) return aliases;
  const taxa = readAliases("taxon-aliases.csv");
  const by = (rank: string) => new Map(taxa.filter((r) => r.rank === rank).map((r) => [r.alias!, r.name!]));
  aliases = {
    genus: by("genus"),
    species: by("species"),
  };
  return aliases;
}

/** The names a file's text can mean, in the order tried: the text as written, then as the alias file spells it. */
export function nameCandidates(text: string): string[] {
  const a = loadAliases();
  const out = [text];
  const whole = a.species.get(text) ?? a.genus.get(text);
  if (whole !== undefined) out.push(whole);
  const [first, ...rest] = text.split(/\s+/);
  const genus = a.genus.get(first ?? "");
  if (genus !== undefined && rest.length > 0) out.push([genus, ...rest].join(" "));
  return out;
}

/** One determination to record, with the row it came from. */
export interface DeterminationLine {
  difference: SpecimenDifference;
  row: number;
  specimenId: number;
  /** The node the determination is recorded against; null while it is a name still to be added (`adopt`). */
  animalId: number | null;
  /**
   * Set instead of `animalId` for a name the tree lacks and Ecdysis accepts, in the expert columns: recording adds it first
   * (recordWithAdoptions), and checks that Ecdysis's id for the name is still this one.
   */
  adopt?: { name: string; tid: number };
  /** The scientific name of the node, as the note says it. */
  name: string;
  qualifier: string | null;
  sex: string | null;
  caste: string | null;
  /** The sex and caste cells as the file says them (or Beeline's own, for a column the file lacks), lower case: what the note compares the recorded sex and caste with. Not part of the digest. */
  said?: { sex: string | null; caste: string | null };
  determinerId: number | null;
  determinerName: string | null;
  /**
   * Expert if and only if the determiner is a known person whom staff have marked for the name the line gives (schema/109;
   * Peter, 2026-12-14, 2026-12-15); false for a determiner Beeline cannot resolve. Never read from the file.
   */
  isExpert: boolean;
  determinedOn: string | null;
  precision: "month" | "year" | null;
  verbatim: string;
  /** The determination the row was read from when the plan was worked out, which the recording checks is still the one. */
  standingId: number | null;
  /**
   * Which standing determination `standingId` is: the staff file's `expert` block or its `volunteer` block (`nameStaffBlocks`),
   * each checked on its own; absent in a file in old Beeline's format, where it is the determination of record.
   */
  block?: "expert" | "volunteer";
  /**
   * For an expert-block line whose determiner is not marked, which will be recorded as a volunteer's and displace the volunteer
   * block's name: the volunteer block's determination when the plan was worked out, which recording checks is still standing.
   */
  volunteerStandingId?: number | null;
  settled: boolean;
}

/** Who the determinations will be recorded as, with how many of each. */
export interface DeterminerCount {
  name: string;
  expert: boolean;
  count: number;
}

export interface DeterminationPlan {
  /** The comparison, with the rows that cannot be recorded moved to its held list, and the rows that say what Beeline already has dropped. */
  plan: UploadPlan;
  lines: DeterminationLine[];
  /** How many will be recorded, by the season of their sample. */
  ready: SeasonSplit;
  /** Who they will be recorded as, so that a determiner carried over from the file's earlier determination is visible. */
  by: DeterminerCount[];
  /** What recording would write, as a short hash: the preview's form carries it, and recording refuses a plan that changed since. */
  digest: string;
}

interface Standing {
  id: number;
  specimenId: number;
  animalId: number | null;
  /** The Ecdysis id of a name still to be added, which no determination Beeline holds can have. */
  adoptTid?: number;
  qualifier: string | null;
  sex: string | null;
  caste: string | null;
  determinerId: number | null;
  determinerName: string | null;
  isExpert: boolean;
  determinedOn: string | null;
  precision: "month" | "year" | null;
}

const CHUNK = 500;
const SCAFFOLDING = ["kingdom", "phylum", "class"];
const textOf = (v: CellValue | undefined): string => (v === undefined ? "" : v.kind === "text" ? v.text : v.kind === "word" ? v.word : v.kind === "moment" ? v.date : "");
const day = (d: Date | string | null): string | null => (d === null ? null : typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10));

/** A date as it is written to the page and the notes: as precisely as it was said. */
export const dateText = (on: string | null, precision: "month" | "year" | null): string =>
  on === null ? "" : precision === "year" ? on.slice(0, 4) : precision === "month" ? on.slice(0, 7) : on;

async function standingOf(db: Kysely<Database>, where: "entity_id" | "specimen_id", ids: readonly number[]): Promise<Standing[]> {
  const out: Standing[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await sql<{
      id: number; specimen_id: number; animal_id: number; qualifier: string | null; sex: string | null; caste: string | null; determiner_id: number | null;
      determiner_name: string | null; source_said_expert: boolean; determined_on: Date | string | null; precision: "month" | "year" | null;
    }>`SELECT entity_id AS id, specimen_id, animal_id, qualifier, sex, caste, determiner_id, determiner_name, source_said_expert, determined_on,
              determined_on_precision AS precision
       FROM determination_by_source WHERE ${sql.ref(where)} IN (${sql.join(ids.slice(i, i + CHUNK))})`.execute(db);
    for (const d of r.rows) {
      out.push({
        id: Number(d.id),
        specimenId: Number(d.specimen_id),
        animalId: Number(d.animal_id),
        qualifier: d.qualifier,
        sex: d.sex,
        caste: d.caste,
        determinerId: d.determiner_id === null ? null : Number(d.determiner_id),
        determinerName: d.determiner_name,
        isExpert: d.source_said_expert === true,
        determinedOn: day(d.determined_on),
        precision: d.precision,
      });
    }
  }
  return out;
}

/** The ids of the determinations the staff file's two blocks show for each specimen: what recording checks is still standing. */
async function blockIdsOf(db: Kysely<Database> | Transaction<Database>, ids: readonly number[]): Promise<Map<number, { expert: number | null; volunteer: number | null }>> {
  const out = new Map<number, { expert: number | null; volunteer: number | null }>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    for (const [specimen, b] of await nameStaffBlocks(db as Kysely<Database>, ids.slice(i, i + CHUNK))) out.set(specimen, { expert: b.expert?.id ?? null, volunteer: b.volunteer?.id ?? null });
  }
  return out;
}

/** The determination of record of each specimen: what recording checks is still standing, in a file in old Beeline's format. */
async function recordOf(db: Kysely<Database> | Transaction<Database>, ids: readonly number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await sql<{ specimen_id: number; entity_id: number }>`
      SELECT specimen_id, entity_id FROM determination_of_record WHERE specimen_id IN (${sql.join(ids.slice(i, i + CHUNK))})`.execute(db);
    for (const d of r.rows) out.set(Number(d.specimen_id), Number(d.entity_id));
  }
  return out;
}

/**
 * What each determiner's name a file gives means, read by readDeterminer (src/determiner-name.ts) from the people in the store and the
 * store's determiner_alias table, leaving out the rows released because the person they were written for no longer has the name.
 */
async function peopleNamed(db: Kysely<Database>, names: readonly string[]): Promise<Map<string, DeterminerReading>> {
  const r = await sql<{ id: number; name: string; given: string | null; family: string | null }>`
    SELECT entity_id AS id, display_name AS name, given_name AS given, family_name AS family FROM person WHERE display_name IS NOT NULL`.execute(db);
  const people = r.rows.map((p) => ({ id: Number(p.id), name: p.name, given: p.given, family: p.family }));
  const aliases = (await sql<{ alias: string; person: string }>`SELECT alias, person FROM determiner_alias WHERE NOT released`.execute(db)).rows;
  return new Map(names.map((n) => [n, readDeterminer(n, aliases, people, { matchDisplayNames: true, shortNames: true })]));
}

/** Every node of the tree a file's name can mean, as the volunteer's drafts read it: not the scaffolding above the bees. */
async function nodesNamed(db: Kysely<Database>, names: readonly string[]): Promise<Map<string, Array<{ id: number; name: string }>>> {
  const out = new Map<string, Array<{ id: number; name: string }>>();
  for (let i = 0; i < names.length; i += CHUNK) {
    const r = await sql<{ id: number; name: string }>`
      SELECT entity_id AS id, scientific_name AS name FROM animal
      WHERE scientific_name IN (${sql.join(names.slice(i, i + CHUNK))}) AND rank NOT IN (${sql.join(SCAFFOLDING)})`.execute(db);
    for (const n of r.rows) (out.get(n.name) ?? out.set(n.name, []).get(n.name)!).push({ id: Number(n.id), name: n.name });
  }
  return out;
}

/** The same qualifier, written with or without its stop; none and blank are the same. */
const sameQualifier = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").toLowerCase().replace(/\.$/, "") === (b ?? "").toLowerCase().replace(/\.$/, "");

/** The same determiner: the same person, or, where neither is one, the same name as written. */
const sameDeterminer = (a: { determinerId: number | null; determinerName: string | null }, b: { determinerId: number | null; determinerName: string | null }) =>
  a.determinerId === b.determinerId && (a.determinerId !== null || (a.determinerName ?? null) === (b.determinerName ?? null));

/** Whether a determination already says what a line would record. The expert flag is not compared: a row that matches in everything else is already recorded, whoever is marked an expert since (Peter, 2026-12-14). */
/** A line as what it would be once recorded, to compare it with another line. */
const asStanding = (l: DeterminationLine): Standing => ({
  id: 0,
  specimenId: l.specimenId,
  animalId: l.animalId,
  ...(l.adopt === undefined ? {} : { adoptTid: l.adopt.tid }),
  qualifier: l.qualifier,
  sex: l.sex,
  caste: l.caste,
  determinerId: l.determinerId,
  determinerName: l.determinerName,
  isExpert: l.isExpert,
  determinedOn: l.determinedOn,
  precision: l.precision,
});

const saysAlready = (e: Standing, l: DeterminationLine) =>
  // The volunteer's columns have no qualifier, so a volunteer line says nothing about one.
  e.animalId === l.animalId && e.adoptTid === l.adopt?.tid && (l.block === "volunteer" || e.qualifier === l.qualifier) && e.sex === l.sex && e.caste === l.caste && sameDeterminer(e, l) &&
  e.determinedOn === l.determinedOn && e.precision === l.precision;

/** Runs work in the app's turn for saving drafts and applying uploads (inDraftTurn in src/app/determine.ts). */
export type Turn = <T>(work: () => Promise<T>) => Promise<T>;

/** A node the trial transaction made, as recording will add it: by its name and Ecdysis id, for the asked names it is or is above. */
interface MadeNode {
  name: string;
  tid: number;
  forNames: readonly string[];
}

/** Carries a plan out of a transaction that is rolled back. */
class TrialPlan extends Error {
  constructor(readonly plan: DeterminationPlan) {
    super("trial plan");
  }
}

/**
 * What recording the file would write (see the comment at the top of the file). Names the expert's columns give that the tree lacks
 * are first held, as any name the tree lacks is. If there are any, the plan is worked out a second time inside a transaction that
 * adds them from Ecdysis by the adoption itself (adoptEcdysisNamesIn: its rules, the family check before each insert, and the tree's
 * filing, which can move a new species under a subgenus) and is then rolled back, so the preview shows what applying will do,
 * including whether a mark makes the determiner an expert for the name where it ends up, without a second copy of those rules
 * (beeline-gfyv; Peter, 2026-12-21). That pass costs about 1.3 s on production's store; a file with no such names pays nothing. It
 * runs in `turn`, the one an upload is applied in (inDraftTurn), so a preview's trial never overlaps another upload adding the same
 * names. A job that writes the tree at the same moment (the overnight commit adds names too) can make the trial lose a write
 * conflict; it is tried once more, and a second conflict is thrown, as a conflict anywhere else in the app is.
 */
export async function determinationPlan(db: Kysely<Database>, compared: UploadPlan, options: { turn?: Turn } = {}): Promise<DeterminationPlan> {
  const first = await planOn(db, compared, null);
  if (first.lacking.length === 0) return first.plan;
  const trial = async (): Promise<DeterminationPlan> => {
    try {
      await db.transaction().execute(async (trx) => {
        const inTrial = trx as unknown as Kysely<Database>;
        const nodeIds = async () =>
          (
            await sql<{ id: number; name: string; tid: number | null; parent: number | null }>`
              SELECT entity_id AS id, scientific_name AS name, ecdysis_tid AS tid, filed_under_id AS parent FROM animal_tree`.execute(inTrial)
          ).rows;
        const before = new Set((await nodeIds()).map((n) => Number(n.id)));
        const added = new Map((await adoptEcdysisNamesIn(trx, first.lacking)).map((a) => [a.name, a.tid]));
        // Every node the trial made: a name the file asked to add (`forNames` is itself), or one made on the way. A parent made on the way
        // with an Ecdysis id (a new genus above a new species) lists the asked names beneath it, which a volunteer's row may use it for
        // (beeline-efym); anything else made on the way (a subgenus the filing made) is null, and no row may resolve to it.
        const after = (await nodeIds()).filter((n) => !before.has(Number(n.id)));
        const byId = new Map(after.map((n) => [Number(n.id), n]));
        const forNames = new Map<number, string[]>();
        for (const n of after) {
          if (!added.has(n.name)) continue;
          for (let up = n.parent === null ? undefined : byId.get(Number(n.parent)); up !== undefined; up = up.parent === null ? undefined : byId.get(Number(up.parent))) {
            (forNames.get(Number(up.id)) ?? forNames.set(Number(up.id), []).get(Number(up.id))!).push(n.name);
          }
        }
        const made = new Map<number, MadeNode | null>();
        for (const n of after) {
          const tid = added.get(n.name);
          const under = forNames.get(Number(n.id));
          if (tid !== undefined) made.set(Number(n.id), { name: n.name, tid, forNames: [n.name, ...(under ?? [])] });
          else if (under !== undefined && n.tid !== null) made.set(Number(n.id), { name: n.name, tid: Number(n.tid), forNames: under });
          else made.set(Number(n.id), null);
        }
        // Planned again even when nothing was made: another upload may have added a name since the first pass.
        throw new TrialPlan((await planOn(inTrial, compared, made)).plan);
      });
    } catch (err) {
      if (err instanceof TrialPlan) return err.plan;
      throw err;
    }
    throw new Error("the trial transaction ended without a plan");
  };
  const once = () => (options.turn === undefined ? trial() : options.turn(trial));
  try {
    return await once();
  } catch (err) {
    if (!isWriteConflict(err)) throw err;
    return once();
  }
}

/**
 * The plan, worked out on `db`. `adopted` is null on the first pass; on the second it is every node the trial transaction made, by id:
 * a name the file asked to add or a parent made above one, with the name and Ecdysis id recording will add it by, or null for anything
 * else made on the way. `lacking` is the names to try adding: those the expert's columns give that the tree lacks.
 */
async function planOn(
  db: Kysely<Database>,
  compared: UploadPlan,
  adopted: ReadonlyMap<number, MadeNode | null> | null,
): Promise<{ plan: DeterminationPlan; lacking: string[] }> {
  const isDetermination = (d: SpecimenDifference) => d.unit === "determination" || d.unit === "volunteer_determination";
  // Rows held only because the file's version is not the specimen's now: worked out too, so that one that says nothing new is not held (UploadPlan.stale).
  const stale = new Map((compared.stale ?? []).map((x) => [x.difference, x.held]));
  const mine = [...compared.differences.filter(isDetermination), ...stale.keys()];
  // A volunteer block's cells are the expert block's by another heading, and it has no qualifier.
  const volunteerColumn: Record<string, string> = {
    scientificName: "volunteerScientificName",
    sex: "volunteerSex",
    caste: "volunteerCaste",
    identifiedBy: "volunteerIdentifiedBy",
    dateIdentified: "volunteerDateIdentified",
  };
  const cellOf = (d: SpecimenDifference, column: string) => d.cells.find((c) => c.column === (d.unit === "volunteer_determination" ? (volunteerColumn[column] ?? column) : column));
  const changed = (d: SpecimenDifference, column: string) => cellOf(d, column)?.differs === true;
  // What a row's identification is an edit of. In a file in old Beeline's format it is the expert determination the export showed
  // (`shownDeterminationId`), never the determination of record, which may be a volunteer's the file did not show: an edit to a
  // row that showed no determination is read from the file whole, and credited to nobody it does not name.
  const legacy = compared.legacyFormat;
  const shownOf = (d: SpecimenDifference): number | null => (legacy ? (d.shownDeterminationId ?? null) : d.determinationId);
  const standing = new Map((await standingOf(db, "entity_id", [...new Set(mine.flatMap((d) => (shownOf(d) === null ? [] : [shownOf(d)!])))])).map((s) => [s.id, s]));
  const wasOf = (d: SpecimenDifference): Standing | undefined => (shownOf(d) === null ? undefined : standing.get(shownOf(d)!));
  const specimenIds = [...new Set(mine.map((d) => d.specimenId))];
  // Every determination the specimens have: a row that says what any of them says records nothing.
  const everyDetermination = new Map<number, Standing[]>();
  for (const s of await standingOf(db, "specimen_id", specimenIds)) (everyDetermination.get(s.specimenId) ?? everyDetermination.set(s.specimenId, []).get(s.specimenId)!).push(s);
  const record = await recordOf(db, specimenIds);
  // Each block of the staff file is checked against its own standing determination: a new volunteer name does not hold an expert's edit.
  const blockIds = legacy ? new Map() : await blockIdsOf(db, specimenIds);
  const currentOf = (d: SpecimenDifference): number | null =>
    legacy ? (record.get(d.specimenId) ?? null) : (blockIds.get(d.specimenId)?.[d.unit === "volunteer_determination" ? "volunteer" : "expert"] ?? null);
  const settled = new Set<number>();
  const started = new Map<number, string>();
  const sampleIds = [...new Set(mine.map((d) => d.sampleId))];
  for (let i = 0; i < sampleIds.length; i += CHUNK) {
    const r = await sql<{ sample_id: number }>`SELECT sample_id FROM settled_sample WHERE sample_id IN (${sql.join(sampleIds.slice(i, i + CHUNK))})`.execute(db);
    for (const s of r.rows) settled.add(Number(s.sample_id));
    const dates = await sql<{ id: number; on: Date | string }>`SELECT entity_id AS id, date_start AS "on" FROM sample WHERE entity_id IN (${sql.join(sampleIds.slice(i, i + CHUNK))})`.execute(db);
    for (const s of dates.rows) started.set(Number(s.id), day(s.on)!);
  }

  // Every name and determiner the file changed, looked up once.
  // (In the old format, also those of a row that showed no determination, whose name and identifier are the file's whole.)
  const unshown = (d: SpecimenDifference) => legacy && wasOf(d) === undefined;
  const nameTexts = [...new Set(mine.filter((d) => changed(d, "scientificName") || unshown(d)).map((d) => textOf(cellOf(d, "scientificName")?.value)))].filter((t) => t !== "");
  const nodes = await nodesNamed(db, [...new Set(nameTexts.flatMap((t) => namesToLookUp(t, nameCandidates(t), loadAliases())))]);
  // Names the tree lacks, in the expert columns only, for determinationPlan to try adding from Ecdysis. A bee's name the tree lacks waits
  // for a taxonomist, which is why the volunteer picker never offers one (beeline-4wx3, `notABee` in src/bee-families.ts), so the
  // volunteer's columns keep a name the tree lacks held; the expert columns are a taxonomist's name, as in Ecdysis, whose loader adopts
  // bee names too. The old format adds nothing.
  const expertTexts = [...new Set(mine.filter((d) => !legacy && d.unit === "determination" && changed(d, "scientificName")).map((d) => textOf(cellOf(d, "scientificName")?.value)))].filter((t) => t !== "");
  // Only a text the tree cannot resolve at all: one that resolves through the alias file (Coelioxys moesta to the node moestus) is not
  // tried, since adding its other spelling would leave the text naming two nodes.
  const unresolved = (t: string) => {
    const r = resolveStaffName(t, nameCandidates(t), loadAliases(), nodes);
    return !r.ok && r.reason === "staff_name_unknown";
  };
  const lacking = adopted !== null ? [] : [...new Set(expertTexts.filter(unresolved).flatMap((t) => adoptionCandidates(t, loadAliases())))].filter((n) => !nodes.has(n));
  const byName = [...new Set(mine.filter((d) => changed(d, "identifiedBy") || unshown(d)).map((d) => textOf(cellOf(d, "identifiedBy")?.value)))].filter((t) => t !== "");
  const people = await peopleNamed(db, byName);
  const above = new Map<number, boolean>();
  const aboveSpecies = async (id: number): Promise<boolean> => {
    if (!above.has(id)) {
      const r = await sql<{ above: boolean }>`
        SELECT r.ordinal < (SELECT ordinal FROM animal_rank WHERE rank = 'species') AS above
        FROM animal a JOIN animal_rank r ON r.rank = a.rank WHERE a.entity_id = ${id}`.execute(db);
      above.set(id, r.rows[0]?.above === true);
    }
    return above.get(id)!;
  };
  const nodeNames = new Map<number, string>();
  const namesOf = async (ids: number[]) => {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const r = await sql<{ id: number; name: string }>`SELECT entity_id AS id, scientific_name AS name FROM animal WHERE entity_id IN (${sql.join(ids.slice(i, i + CHUNK))})`.execute(db);
      for (const n of r.rows) nodeNames.set(Number(n.id), n.name);
    }
  };

  let held: HeldItem[] = [...compared.held];
  let lines: DeterminationLine[] = [];
  const staleLines: DeterminationLine[] = [];
  const dropped = new Set<SpecimenDifference>();
  const hold = (d: SpecimenDifference, reason: HoldReason, column: string, detail: string) => {
    // A stale row keeps the hold the comparison gave it, whatever else is wrong with it.
    if (stale.has(d)) return;
    dropped.add(d);
    held.push({
      reason,
      row: d.row,
      rows: [d.row],
      moreRows: 0,
      everyRow: [d.row],
      specimenId: d.specimenId,
      fieldNumber: d.fieldNumber,
      sampleNumber: null,
      sample: null,
      unit: d.unit,
      // A volunteer row's holds name the volunteer's columns.
      column: d.unit === "volunteer_determination" ? (column === "identificationQualifier" ? "volunteerScientificName" : (volunteerColumn[column] ?? column)) : column,
      columns: d.cells.filter((c) => c.differs).map((c) => c.column),
      cells: d.cells.filter((c) => c.differs).map(({ column: c, was, fileSays }) => ({ column: c, was, fileSays })),
      detail,
    });
  };

  const wanted: number[] = [];
  // Rows of the old format whose name, identifier, sex and caste turn out to be what the export showed: not changes.
  const resolvedSame: SpecimenDifference[] = [];
  for (const d of mine) {
    const was = wasOf(d);
    // The determination of record read now is the one the comparison read: otherwise the row was made against a determination that has been superseded.
    if (!stale.has(d) && currentOf(d) !== d.determinationId) {
      hold(d, "determination_changed_since", "scientificName", "");
      continue;
    }
    const nameCell = cellOf(d, "scientificName");
    // In the old format an edit is a change to what the cell resolves to, not to its text: a taxon renamed, or a name written another way, since the download is no edit.
    let nameChanged = changed(d, "scientificName");
    let byChanged = changed(d, "identifiedBy");
    let animalId: number | null;
    let adopt: DeterminationLine["adopt"];
    // A qualifier written inside the name ("Bombus cf. vosnesenskii"), which fills the qualifier unless the file says otherwise.
    let inlineQualifier: string | null = null;
    // What the qualifier cell says, or, where the file has no such column, what the standing determination says.
    const columnQualifier = cellOf(d, "identificationQualifier");
    const baseQualifier = columnQualifier === undefined ? (was?.qualifier || null) ?? null : textOf(columnQualifier.value) || null;
    if (was !== undefined && !nameChanged) animalId = was.animalId;
    else {
      const text = textOf(nameCell?.value);
      const resolved = resolveStaffName(text, nameCandidates(text), loadAliases(), nodes);
      if (!resolved.ok) {
        hold(d, resolved.reason, "scientificName", resolved.detail);
        continue;
      }
      // A volunteer's determination carries no qualifier, and the volunteer block has no column for one: the name goes in the expert columns.
      if (d.unit === "volunteer_determination" && resolved.qualifier !== null) {
        hold(d, "volunteer_name_qualifier", "scientificName", text);
        continue;
      }
      animalId = resolved.animalId;
      // A node only the trial transaction holds. A name the expert's columns give is added; the volunteer's columns may use it too, and a
      // parent made above it, since a taxonomist gives the name in the same file (beeline-imel, beeline-efym; checked below, once it is
      // known which expert lines are recorded). Anything else made on the way is held as the tree lacks it.
      if (adopted?.has(animalId) === true) {
        const added = adopted.get(animalId)!;
        const parentOnly = added !== null && !added.forNames.includes(added.name);
        if (added === null || legacy || (parentOnly && d.unit !== "volunteer_determination")) {
          hold(d, "staff_name_unknown", "scientificName", text);
          continue;
        }
        adopt = { name: added.name, tid: added.tid };
      }
      inlineQualifier = resolved.qualifier;
      if (legacy && was !== undefined && animalId === was.animalId) {
        // The export writes a qualifier inside the name ("Lasioglossum nr. tenax"). The same node with the same qualifier is the same
        // determination; with another one, a new determination. A name written with no qualifier where Beeline has one is held, since
        // Beeline cannot tell whether the qualifier was meant to go, and so is not recorded without it.
        if (inlineQualifier === null && (was.qualifier ?? "") !== "") {
          hold(d, "qualifier_unclear", "scientificName", text);
          continue;
        }
        if (sameQualifier(inlineQualifier, was.qualifier)) nameChanged = false;
      } else if (!legacy) {
        // The file says a qualifier twice, in the name and in the column: if they differ, Beeline can't tell which was meant.
        if (inlineQualifier !== null && columnQualifier !== undefined && baseQualifier !== null && !sameQualifier(inlineQualifier, baseQualifier)) {
          hold(d, "staff_qualifier_disagrees", "identificationQualifier", `${inlineQualifier}\n${baseQualifier}`);
          continue;
        }
        // Text that differs but names the standing node with the standing qualifier (another case, authorship, a qualifier the column already
        // says) is the same name, and no new statement.
        if (was !== undefined && animalId === was.animalId && sameQualifier(inlineQualifier ?? baseQualifier, was.qualifier)) nameChanged = false;
      }
    }
    let determinerId: number | null;
    let determinerName: string | null;
    if (was !== undefined && !byChanged) {
      determinerId = was.determinerId;
      determinerName = was.determinerName;
      // A new name with nobody to say who gave it: a determination needs a determiner.
      if (nameChanged && determinerId === null && (determinerName ?? "") === "") {
        hold(d, "determiner_unsaid", "identifiedBy", "");
        continue;
      }
    } else {
      const text = textOf(cellOf(d, "identifiedBy")?.value);
      const found = text === "" ? undefined : people.get(text);
      if (found?.kind === "ambiguous") {
        hold(d, "determiner_ambiguous", "identifiedBy", text);
        continue;
      }
      if (found?.kind !== "person") {
        hold(d, "determiner_unknown", "identifiedBy", text);
        continue;
      }
      determinerId = found.person.id;
      determinerName = found.person.name;
      if (legacy && was !== undefined && was.determinerId === determinerId) byChanged = false;
    }
    // A column the file lacks keeps what the standing determination says; one it has, blank, says blank.
    const keep = (column: string, now: string | null): string | null => {
      const cell = cellOf(d, column);
      return cell === undefined ? now : textOf(cell.value) || null;
    };
    const sexCell = keep("sex", was?.sex ?? null);
    // With the caste column, the file's cell. Without it, the standing caste is carried over while the bee is the same name and the sex cell
    // says the standing sex (read, so that "f" for a female is no change, and "worker" in the sex cell is the caste it names).
    let casteCell: string | null;
    if (cellOf(d, "caste") !== undefined) casteCell = textOf(cellOf(d, "caste")!.value) || null;
    else {
      const alone = readSexAndCaste(sexCell, null);
      const sameSex = was !== undefined && !nameChanged && alone.kind === "read" && alone.sex === was.sex && (alone.caste === null || alone.caste === was.caste);
      casteCell = sameSex ? was!.caste : null;
    }
    const said = readSexAndCaste(sexCell, casteCell);
    // In old Beeline's format a row whose name and identifier are the standing ones and whose sex and caste read as the standing ones is
    // the same as Beeline has, however the cells are spelled ("f" for female).
    if (legacy && was !== undefined && !nameChanged && !byChanged && said.kind === "read") {
      const standing = readSexAndCaste(was.sex, was.caste);
      if (standing.kind === "read" && standing.sex === said.sex && standing.caste === said.caste) {
        resolvedSame.push(d);
        continue;
      }
    }
    // In old Beeline's format a qualifier is written inside the name ("Lasioglossum nr. tenax"), so a new name has none of the earlier one's.
    // A volunteer's name has no qualifier column: the earlier one's goes only with the earlier name.
    const qualifier = inlineQualifier ?? ((legacy || d.unit === "volunteer_determination") && nameChanged ? null : baseQualifier);
    // A qualifier modifies a species: on a genus or a family it asserts nothing (schema/115, determination_misplaced_qualifier). The reader
    // also refuses one on a subspecies, which is stricter than schema/115 by choice.
    if (qualifier !== null && (await aboveSpecies(animalId!))) {
      hold(d, "staff_qualifier_above_species", "identificationQualifier", qualifier);
      continue;
    }
    // What is recorded is what the reader makes of the two cells (src/determination-fields.ts). The plan has already held a pair the
    // reader refuses, and a standing determination satisfies the same CHECK, so a hold here is not expected; it is held all the same.
    if (said.kind === "hold") {
      hold(d, said.code, said.code === "sex_unknown" ? "sex" : "caste", `${sexCell ?? ""}\n${casteCell ?? ""}`);
      continue;
    }
    const { sex, caste } = said;
    const dateCell = cellOf(d, "dateIdentified");
    let determinedOn: string | null;
    let precision: "month" | "year" | null;
    if (legacy) {
      // A change made in the old format's file carries no date, whatever it changed: the format has no date identified to give, and the
      // earlier determination's date on a new determination would record an identification that never happened on that day (beeline-e9pl).
      determinedOn = null;
      precision = null;
    } else if (dateCell === undefined || (!dateCell.differs && was !== undefined)) {
      determinedOn = was?.determinedOn ?? null;
      precision = was?.precision ?? null;
      // The old date on a new name or a new identifier would record an identification that never happened on that day,
      // whether the file left the date as it was or has no dateIdentified column at all.
      if (determinedOn !== null && (nameChanged || byChanged)) {
        hold(d, "date_unsaid", "dateIdentified", determinedOn);
        // A stale row goes on to be compared with what the specimen's determinations say, and keeps the hold the comparison gave it if none does (beeline-ll0i).
        if (!stale.has(d)) continue;
      }
    } else {
      const when = dateCell.value;
      determinedOn = when.kind === "moment" ? (when.precision === "year" ? `${when.date}-01-01` : when.precision === "month" ? `${when.date}-01` : when.date) : null;
      precision = when.kind === "moment" && when.precision !== "day" ? when.precision : null;
      // Compared as precisely as it was said: a month is not before the collecting that began in it.
      const began = started.get(d.sampleId);
      if (determinedOn !== null && began !== undefined && dateText(determinedOn, precision) < began.slice(0, dateText(determinedOn, precision).length)) {
        hold(d, "date_before_collection", "dateIdentified", dateText(determinedOn, precision));
        if (!stale.has(d)) continue;
      }
    }
    const rawName = textOf(nameCell?.value);
    (stale.has(d) ? staleLines : lines).push({
      difference: d,
      row: d.row,
      specimenId: d.specimenId,
      animalId,
      ...(adopt === undefined ? {} : { adopt }),
      name: "",
      qualifier,
      sex,
      caste,
      said: { sex: sexCell, caste: casteCell },
      determinerId,
      determinerName,
      isExpert: false,
      determinedOn,
      precision,
      verbatim: rawName,
      standingId: d.determinationId,
      ...(legacy ? {} : { block: d.unit === "volunteer_determination" ? ("volunteer" as const) : ("expert" as const) }),
      ...(!legacy && d.unit === "determination" ? { volunteerStandingId: d.volunteerBlockId ?? null } : {}),
      settled: settled.has(d.sampleId),
    });
    wanted.push(animalId!);
  }
  await namesOf([...new Set(wanted)]);
  for (const l of lines) l.name = nodeNames.get(l.animalId!) ?? l.verbatim;
  // Expert, if and only if the determiner is marked for the name given (src/expert-determiners.ts; Peter, 2026-12-14 and 2026-12-15).
  // A line with no linked person is judged as the saved row will be: by the person the alias table gives its written name. A name the
  // trial added is judged on its node where the filing put it, as recording will judge it.
  const counting = await linesCountingAsExpert(db, lines as Array<DeterminationLine & { animalId: number }>);
  lines.forEach((l, i) => {
    l.isExpert = counting.has(i);
  });
  // The trial's nodes go with its transaction: a line names its new name by the name and Ecdysis id, not by a node.
  for (const l of lines) if (l.adopt !== undefined) l.animalId = null;
  // A volunteer's determination by someone marked for the name would count as an expert's: held, so that it is put in the expert columns.
  for (const l of lines) if (l.block === "volunteer" && l.isExpert) hold(l.difference, "volunteer_named_expert", "volunteerIdentifiedBy", l.determinerName ?? "");
  lines = lines.filter((l) => !(l.block === "volunteer" && l.isExpert));

  // A row that says what any determination of the specimen already says (a determiner written as an alias of the person Beeline names, say) is the same as Beeline has.
  const counts = structuredClone(compared.counts);
  const same: SpecimenDifference[] = [...resolvedSame];
  // Checked before the version hold, so that uploading the same file again records nothing instead of holding: a stale row that says
  // what a determination already says is the same as Beeline has, and loses the hold the comparison gave it.
  for (const l of staleLines) {
    if (!(everyDetermination.get(l.specimenId) ?? []).some((e) => saysAlready(e, l))) continue;
    same.push(l.difference);
    held = held.filter((h) => h !== stale.get(l.difference));
  }
  const keptFor = new Map<number, DeterminationLine[]>();
  let kept = lines.filter((l) => {
    // Two lines of one specimen that say the same (both blocks typed the same name) are one determination: the first is kept.
    const earlier = keptFor.get(l.specimenId) ?? [];
    const already = (everyDetermination.get(l.specimenId) ?? []).some((e) => saysAlready(e, l)) || earlier.some((e) => saysAlready(asStanding(e), l));
    if (already) {
      same.push(l.difference);
      return false;
    }
    // Recorded as a volunteer's, it displaces the volunteer block's name: not if one was recorded after the file was downloaded, which the editor never saw.
    if (l.block === "expert" && !l.isExpert && l.difference.volunteerStale === true) {
      hold(l.difference, "determination_changed_since", "scientificName", "");
      return false;
    }
    keptFor.set(l.specimenId, [...earlier, l]);
    return true;
  });
  // A name the volunteer's columns give that the tree lacks is added only when an expert line this file records adds it: a bee's name
  // the tree lacks waits for a taxonomist (beeline-4wx3), and an expert row that is held gives none.
  const vouched = new Set(kept.flatMap((l) => (l.block !== "volunteer" && l.adopt !== undefined ? [l.adopt.name] : [])));
  const vouchedFor = new Map([...(adopted?.values() ?? [])].flatMap((m) => (m === null ? [] : [[m.name, m.forNames] as const])));
  kept = kept.filter((l) => {
    if (l.block !== "volunteer" || l.adopt === undefined || (vouchedFor.get(l.adopt.name) ?? [l.adopt.name]).some((n) => vouched.has(n))) return true;
    hold(l.difference, "staff_name_unknown", "scientificName", l.verbatim);
    return false;
  });
  for (const d of same) dropped.add(d);
  // A row counts as the same as Beeline has, not as differing, only when nothing else in it differs or is held: its other
  // units' differences, and every held item that names the row, keep it where the comparison counted it.
  const moved = new Set<number>();
  for (const d of same) {
    if (moved.has(d.row)) continue;
    const other = compared.differences.some((x) => x.row === d.row && !dropped.has(x)) || held.some((h) => h.everyRow.includes(d.row));
    if (other) continue;
    moved.add(d.row);
    const season = settled.has(d.sampleId) ? "settled" : "active";
    counts.withDifferences[season]--;
    counts.unchanged[season]++;
  }

  const ready: SeasonSplit = { active: 0, settled: 0, unplaced: 0 };
  for (const l of kept) ready[l.settled ? "settled" : "active"]++;
  const counted = new Map<string, DeterminerCount>();
  for (const l of kept) {
    const name = l.determinerName ?? "";
    const key = `${name}\u0000${l.isExpert}`;
    (counted.get(key) ?? counted.set(key, { name, expert: l.isExpert, count: 0 }).get(key)!).count++;
  }
  const by = [...counted.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const plan: UploadPlan = {
    ...compared,
    counts,
    differences: compared.differences.filter((d) => !dropped.has(d)),
    held: held.sort((a, b) => a.row - b.row),
  };
  return { plan: { plan, lines: kept, ready, by, digest: digestOf(kept) }, lacking };
}

/** A short hash of what recording would write, in the file's order. */
export const digestOf = (lines: readonly DeterminationLine[]): string =>
  createHash("sha256")
    .update(
      JSON.stringify(
        lines.map((l) => [l.row, l.specimenId, l.block ?? null, l.standingId, l.animalId, l.adopt?.tid ?? null, l.qualifier, l.sex, l.caste, l.determinerId, l.determinerName, l.isExpert, l.determinedOn, l.precision, l.verbatim]),
      ),
    )
    .digest("hex")
    .slice(0, 32);

/** What recording needs of the upload: whose file it is, and what to call it in the provenance. */
export interface Recording {
  uploadId: number;
  fileName: string;
  uploadedAt: Date;
  sheet: string;
  now: Date;
}

/** The provenance's file id for an upload: how the page finds, later, what each row of the file became. */
export const provenanceId = (uploadId: number) => `upload:${uploadId}`;

/**
 * Records each line as a new determination and its provenance, in the caller's transaction. Returns false, writing
 * nothing, when the determination a line was read from (its block's, or the one of record) is not the one the plan was worked out against: something was
 * recorded on it since the page was shown, when a specimen already has a determination saying what a line would record,
 * or when a determiner's marks no longer give what the plan used for the name a line gives (staff marked or unmarked them since).
 */
export async function recordDeterminations(trx: Transaction<Database>, lines: readonly DeterminationLine[], rec: Recording): Promise<boolean> {
  // A line whose name is still to be added is recorded through recordWithAdoptions, which adds it first.
  if (lines.some((l) => l.animalId === null)) return false;
  return recordNamed(trx, lines as readonly NamedLine[], rec);
}

type NamedLine = DeterminationLine & { animalId: number };

/**
 * Adds the names the lines are waiting for from Ecdysis, then records the lines (recordDeterminations), all in the caller's
 * transaction, so that a refusal rolls the new nodes back with everything else. Returns false, writing nothing that is kept, when
 * a name cannot be had any more: Ecdysis no longer accepts it at that spelling (a fetch since made it a synonym), or it has two
 * accepted names, or the adoption would not place it. A name someone added since the plan was worked out is used as it is, when
 * exactly one node spells it.
 */
export async function recordWithAdoptions(trx: Transaction<Database>, lines: readonly DeterminationLine[], rec: Recording): Promise<boolean> {
  const names = [...new Set(lines.flatMap((l) => (l.adopt === undefined ? [] : [l.adopt.name])))];
  if (names.length === 0) return recordDeterminations(trx, lines, rec);
  // One adoption for every name, so the tree is filed once.
  const added = new Map((await adoptEcdysisNamesIn(trx, names)).map((a) => [a.name, a.tid]));
  const planned = new Map(lines.flatMap((l) => (l.adopt === undefined ? [] : [[l.adopt.name, l.adopt.tid] as const])));
  // A name added now must be the Ecdysis entry the preview showed: a fetch of Ecdysis between the two can replace it.
  for (const [name, tid] of added) if (planned.get(name) !== tid) return false;
  const nodes = await nodesNamed(trx as unknown as Kysely<Database>, names);
  const resolved = new Map<string, number>();
  for (const name of names) {
    const found = nodes.get(name) ?? [];
    if (found.length !== 1) return false;
    resolved.set(name, found[0]!.id);
  }
  return recordNamed(
    trx,
    lines.map(({ adopt, ...l }) => ({ ...l, animalId: adopt === undefined ? l.animalId! : resolved.get(adopt.name)! })),
    rec,
  );
}

async function recordNamed(trx: Transaction<Database>, lines: readonly NamedLine[], rec: Recording): Promise<boolean> {
  const counting = await linesCountingAsExpert(trx, lines);
  if (lines.some((l, i) => counting.has(i) !== l.isExpert)) return false;
  const specimenIds = [...new Set(lines.map((l) => l.specimenId))];
  const now = await recordOf(trx, specimenIds);
  const blocks = lines.some((l) => l.block !== undefined) ? await blockIdsOf(trx, specimenIds) : new Map<number, { expert: number | null; volunteer: number | null }>();
  // Each line is checked against the determination it was read from: its block's, or in old Beeline's format the one of record.
  const standing = (l: DeterminationLine): number | null => (l.block === undefined ? (now.get(l.specimenId) ?? null) : (blocks.get(l.specimenId)?.[l.block] ?? null));
  if (lines.some((l) => standing(l) !== l.standingId)) return false;
  // A line that will count as a volunteer's displaces the volunteer block's name, which must be the one it was worked out against.
  if (lines.some((l) => l.volunteerStandingId !== undefined && !l.isExpert && (blocks.get(l.specimenId)?.volunteer ?? null) !== l.volunteerStandingId)) return false;
  // Another upload may have recorded the same thing without changing the record (a non-expert row under an expert one).
  const existing = await standingOf(trx as unknown as Kysely<Database>, "specimen_id", [...new Set(lines.map((l) => l.specimenId))]);
  if (lines.some((l) => existing.some((e) => e.specimenId === l.specimenId && saysAlready(e, l)))) return false;
  for (const l of lines) {
    // Typed in the SQL: the driver cannot bind a bare null.
    const made = await sql<{ id: number }>`
      INSERT INTO determination (specimen_id, animal_id, qualifier, verbatim_identification, sex, caste, determiner_id, determiner_name,
                                 is_expert, channel, determined_on, determined_on_precision, recorded_at)
      VALUES (${l.specimenId}, ${l.animalId}, CAST(${l.qualifier} AS TEXT), ${l.verbatim}, CAST(${l.sex} AS TEXT), CAST(${l.caste} AS TEXT),
              CAST(${l.determinerId} AS INTEGER), CAST(${l.determinerName} AS TEXT), ${l.isExpert}, 'worksheet_import',
              CAST(${l.determinedOn} AS DATE), CAST(${l.precision} AS TEXT), CAST(${rec.now.toISOString()} AS TIMESTAMPTZ))
      RETURNING entity_id AS id`.execute(trx);
    await sql`
      INSERT INTO worksheet_determination (determination_id, file_id, file_name, file_modified_at, sheet, row_number, loaded_at)
      VALUES (${Number(made.rows[0]!.id)}, ${provenanceId(rec.uploadId)}, ${rec.fileName}, CAST(${rec.uploadedAt.toISOString()} AS TIMESTAMPTZ), ${rec.sheet},
              ${l.row}, CAST(${rec.now.toISOString()} AS TIMESTAMPTZ))`.execute(trx);
  }
  return true;
}

/** What each row of an applied upload became: the name and determiner recorded, whether expert, the date, and the sample's season, by the row's number in the file (a row can have two). */
export interface RecordedRow {
  name: string;
  by: string | null;
  expert: boolean;
  date: string;
  settled: boolean;
}
export async function recordedRows(db: Kysely<Database>, uploadId: number): Promise<Map<number, RecordedRow[]>> {
  const r = await sql<{ row_number: number; name: string; by: string | null; expert: boolean; on: Date | string | null; precision: "month" | "year" | null; settled: boolean }>`
    SELECT w.row_number, a.scientific_name AS name, coalesce(p.display_name, d.determiner_name) AS by, d.counts_as_expert AS expert,
           d.determined_on AS "on", d.determined_on_precision AS precision,
           EXISTS (SELECT 1 FROM specimen s JOIN settled_sample ss ON ss.sample_id = s.sample_id WHERE s.entity_id = d.specimen_id) AS settled
    FROM worksheet_determination w
    JOIN determination_judged d ON d.entity_id = w.determination_id
    JOIN animal a ON a.entity_id = d.animal_id
    LEFT JOIN person p ON p.entity_id = d.determiner_id
    WHERE w.file_id = ${provenanceId(uploadId)}`.execute(db);
  // A row of the file can have recorded two determinations, one from each block.
  const out = new Map<number, RecordedRow[]>();
  for (const x of r.rows) {
    const row = Number(x.row_number);
    (out.get(row) ?? out.set(row, []).get(row)!).push({ name: x.name, by: x.by, expert: x.expert === true, date: dateText(day(x.on), x.precision), settled: x.settled === true });
  }
  return out;
}
