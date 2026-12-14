import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql, type Kysely, type Transaction } from "kysely";
import type { Database } from "../model.js";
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
 * node of the tree; a determiner through ingest/determiner-aliases.csv, or by matching a person's display name
 * exactly. A cell the file left as it was keeps what the standing determination has, so nothing is looked up again
 * for it. Names are never adopted from Ecdysis here, and an unknown determiner is held, not made.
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
  determiner: Map<string, string>;
}
let aliases: Aliases | null = null;
function loadAliases(): Aliases {
  if (aliases !== null) return aliases;
  const taxa = readAliases("taxon-aliases.csv");
  const by = (rank: string) => new Map(taxa.filter((r) => r.rank === rank).map((r) => [r.alias!, r.name!]));
  aliases = {
    genus: by("genus"),
    species: by("species"),
    determiner: new Map(readAliases("determiner-aliases.csv").map((r) => [r.alias!, r.person!])),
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
  animalId: number;
  /** The scientific name of the node, as the note says it. */
  name: string;
  qualifier: string | null;
  sex: string | null;
  caste: string | null;
  determinerId: number | null;
  determinerName: string | null;
  isExpert: boolean;
  determinedOn: string | null;
  precision: "month" | "year" | null;
  verbatim: string;
  /** The determination of record when the plan was worked out, which the recording checks is still the one. */
  standingId: number | null;
  settled: boolean;
}

export interface DeterminationPlan {
  /** The comparison, with the rows that cannot be recorded moved to its held list, and the rows that say what Beeline already has dropped. */
  plan: UploadPlan;
  lines: DeterminationLine[];
  /** How many will be recorded, by the season of their sample. */
  ready: SeasonSplit;
  /** What recording would write, as a short hash: the preview's form carries it, and recording refuses a plan that changed since. */
  digest: string;
}

interface Standing {
  id: number;
  animalId: number;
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
const textOf = (v: CellValue | undefined): string => (v === undefined ? "" : v.kind === "text" ? v.text : v.kind === "word" ? v.word : v.kind === "moment" ? v.date : "");
const day = (d: Date | string | null): string | null => (d === null ? null : typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10));

async function standingOf(db: Kysely<Database>, ids: readonly number[]): Promise<Map<number, Standing>> {
  const out = new Map<number, Standing>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await sql<{
      id: number; animal_id: number; qualifier: string | null; sex: string | null; caste: string | null; determiner_id: number | null;
      determiner_name: string | null; is_expert: boolean; determined_on: Date | string | null; precision: "month" | "year" | null;
    }>`SELECT entity_id AS id, animal_id, qualifier, sex, caste, determiner_id, determiner_name, is_expert, determined_on,
              determined_on_precision AS precision
       FROM determination WHERE entity_id IN (${sql.join(ids.slice(i, i + CHUNK))})`.execute(db);
    for (const d of r.rows) {
      out.set(Number(d.id), {
        id: Number(d.id),
        animalId: Number(d.animal_id),
        qualifier: d.qualifier,
        sex: d.sex,
        caste: d.caste,
        determinerId: d.determiner_id === null ? null : Number(d.determiner_id),
        determinerName: d.determiner_name,
        isExpert: d.is_expert === true,
        determinedOn: day(d.determined_on),
        precision: d.precision,
      });
    }
  }
  return out;
}

/** The determination of record of each specimen: what recording checks is still standing. */
async function recordOf(db: Kysely<Database> | Transaction<Database>, ids: readonly number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await sql<{ specimen_id: number; entity_id: number }>`
      SELECT specimen_id, entity_id FROM determination_of_record WHERE specimen_id IN (${sql.join(ids.slice(i, i + CHUNK))})`.execute(db);
    for (const d of r.rows) out.set(Number(d.specimen_id), Number(d.entity_id));
  }
  return out;
}

/** The determiners' names a file gives, each to the people who could be meant: by the alias file, else by display name. */
async function peopleNamed(db: Kysely<Database>, names: readonly string[]): Promise<Map<string, number[]>> {
  const a = loadAliases();
  const out = new Map<string, number[]>();
  const wanted = [...new Set(names.flatMap((n) => [n, a.determiner.get(n) ?? n]))];
  const found = new Map<string, number[]>();
  for (let i = 0; i < wanted.length; i += CHUNK) {
    const r = await sql<{ id: number; name: string }>`
      SELECT entity_id AS id, display_name AS name FROM person WHERE display_name IN (${sql.join(wanted.slice(i, i + CHUNK))})`.execute(db);
    for (const p of r.rows) (found.get(p.name) ?? found.set(p.name, []).get(p.name)!).push(Number(p.id));
  }
  for (const n of names) out.set(n, found.get(a.determiner.get(n) ?? n) ?? found.get(n) ?? []);
  return out;
}

async function nodesNamed(db: Kysely<Database>, names: readonly string[]): Promise<Map<string, Array<{ id: number; name: string }>>> {
  const out = new Map<string, Array<{ id: number; name: string }>>();
  for (let i = 0; i < names.length; i += CHUNK) {
    const r = await sql<{ id: number; name: string }>`
      SELECT entity_id AS id, scientific_name AS name FROM animal WHERE scientific_name IN (${sql.join(names.slice(i, i + CHUNK))})`.execute(db);
    for (const n of r.rows) (out.get(n.name) ?? out.set(n.name, []).get(n.name)!).push({ id: Number(n.id), name: n.name });
  }
  return out;
}

export async function determinationPlan(db: Kysely<Database>, compared: UploadPlan): Promise<DeterminationPlan> {
  const mine = compared.differences.filter((d) => d.unit === "determination");
  const cellOf = (d: SpecimenDifference, column: string) => d.cells.find((c) => c.column === column);
  const changed = (d: SpecimenDifference, column: string) => cellOf(d, column)?.differs === true;
  const standing = await standingOf(db, [...new Set(mine.flatMap((d) => (d.determinationId === null ? [] : [d.determinationId])))]);
  const record = await recordOf(db, mine.map((d) => d.specimenId));
  const settled = new Set<number>();
  const sampleIds = [...new Set(mine.map((d) => d.sampleId))];
  for (let i = 0; i < sampleIds.length; i += CHUNK) {
    const r = await sql<{ sample_id: number }>`SELECT sample_id FROM settled_sample WHERE sample_id IN (${sql.join(sampleIds.slice(i, i + CHUNK))})`.execute(db);
    for (const s of r.rows) settled.add(Number(s.sample_id));
  }

  // Every name and determiner the file changed, looked up once.
  const nameTexts = [...new Set(mine.filter((d) => changed(d, "scientificName")).map((d) => textOf(cellOf(d, "scientificName")?.value)))].filter((t) => t !== "");
  const nodes = await nodesNamed(db, [...new Set(nameTexts.flatMap(nameCandidates))]);
  const byName = [...new Set(mine.filter((d) => changed(d, "identifiedBy")).map((d) => textOf(cellOf(d, "identifiedBy")?.value)))].filter((t) => t !== "");
  const people = await peopleNamed(db, byName);
  const nodeNames = new Map<number, string>();
  const namesOf = async (ids: number[]) => {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const r = await sql<{ id: number; name: string }>`SELECT entity_id AS id, scientific_name AS name FROM animal WHERE entity_id IN (${sql.join(ids.slice(i, i + CHUNK))})`.execute(db);
      for (const n of r.rows) nodeNames.set(Number(n.id), n.name);
    }
  };

  const held: HeldItem[] = [...compared.held];
  const lines: DeterminationLine[] = [];
  const dropped = new Set<SpecimenDifference>();
  const hold = (d: SpecimenDifference, reason: HoldReason, column: string, detail: string) => {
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
      unit: "determination",
      column,
      columns: d.cells.filter((c) => c.differs).map((c) => c.column),
      cells: d.cells.filter((c) => c.differs).map(({ column: c, was, fileSays }) => ({ column: c, was, fileSays })),
      detail,
    });
  };

  const wanted: number[] = [];
  for (const d of mine) {
    const was = d.determinationId === null ? undefined : standing.get(d.determinationId);
    const nameCell = cellOf(d, "scientificName");
    let animalId: number;
    if (was !== undefined && !changed(d, "scientificName")) animalId = was.animalId;
    else {
      const text = textOf(nameCell?.value);
      const seen = new Map<number, string>();
      for (const candidate of nameCandidates(text)) for (const n of nodes.get(candidate) ?? []) seen.set(n.id, n.name);
      if (seen.size === 0) {
        hold(d, "staff_name_unknown", "scientificName", text);
        continue;
      }
      if (seen.size > 1) {
        hold(d, "staff_name_ambiguous", "scientificName", text);
        continue;
      }
      animalId = [...seen.keys()][0]!;
    }
    let determinerId: number | null;
    let determinerName: string | null;
    if (was !== undefined && !changed(d, "identifiedBy")) {
      determinerId = was.determinerId;
      determinerName = was.determinerName;
    } else {
      const text = textOf(cellOf(d, "identifiedBy")?.value);
      const found = text === "" ? [] : (people.get(text) ?? []);
      if (found.length !== 1) {
        hold(d, "determiner_unknown", "identifiedBy", text);
        continue;
      }
      determinerId = found[0]!;
      determinerName = text;
    }
    const expert = textOf(cellOf(d, "identifiedByExpert")?.value);
    if (expert !== "true" && expert !== "false") {
      hold(d, "expert_unsaid", "identifiedByExpert", expert);
      continue;
    }
    const sex = textOf(cellOf(d, "sex")?.value) || null;
    const qualifier = textOf(cellOf(d, "identificationQualifier")?.value) || null;
    // A caste the file changed is taken as it is. Otherwise the standing one is carried over only while the bee is the same name and sex.
    const casteCell = textOf(cellOf(d, "caste")?.value) || null;
    const caste = changed(d, "caste") ? casteCell : was !== undefined && !changed(d, "scientificName") && !changed(d, "sex") ? was.caste : null;
    const when = cellOf(d, "dateIdentified")?.value;
    const determinedOn = when?.kind === "moment" ? (when.precision === "year" ? `${when.date}-01-01` : when.precision === "month" ? `${when.date}-01` : when.date) : null;
    const precision = when?.kind === "moment" && when.precision !== "day" ? when.precision : null;
    const rawName = textOf(nameCell?.value);
    lines.push({
      difference: d,
      row: d.row,
      specimenId: d.specimenId,
      animalId,
      name: "",
      qualifier,
      sex,
      caste,
      determinerId,
      determinerName,
      isExpert: expert === "true",
      determinedOn,
      precision,
      verbatim: rawName,
      standingId: record.get(d.specimenId) ?? null,
      settled: settled.has(d.sampleId),
    });
    wanted.push(animalId);
  }
  await namesOf([...new Set(wanted)]);
  for (const l of lines) l.name = nodeNames.get(l.animalId) ?? l.verbatim;

  // A row that would record what the standing determination already says (a determiner written as an alias of the person Beeline names, say) is the same as Beeline has.
  const kept = lines.filter((l) => {
    const was = l.difference.determinationId === null ? undefined : standing.get(l.difference.determinationId);
    const same =
      was !== undefined && was.animalId === l.animalId && was.qualifier === l.qualifier && was.sex === l.sex && was.caste === l.caste &&
      was.determinerId === l.determinerId && was.isExpert === l.isExpert && was.determinedOn === l.determinedOn && was.precision === l.precision;
    if (same) dropped.add(l.difference);
    return !same;
  });

  const ready: SeasonSplit = { active: 0, settled: 0, unplaced: 0 };
  for (const l of kept) ready[l.settled ? "settled" : "active"]++;
  const plan: UploadPlan = {
    ...compared,
    differences: compared.differences.filter((d) => !dropped.has(d)),
    held: held.sort((a, b) => a.row - b.row),
  };
  return { plan, lines: kept, ready, digest: digestOf(kept) };
}

/** A short hash of what recording would write, in the file's order. */
export const digestOf = (lines: readonly DeterminationLine[]): string =>
  createHash("sha256")
    .update(
      JSON.stringify(
        lines.map((l) => [l.row, l.specimenId, l.standingId, l.animalId, l.qualifier, l.sex, l.caste, l.determinerId, l.determinerName, l.isExpert, l.determinedOn, l.precision, l.verbatim]),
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
 * nothing, when a specimen's determination of record is not the one the plan was worked out against: something was
 * recorded on it since the page was shown.
 */
export async function recordDeterminations(trx: Transaction<Database>, lines: readonly DeterminationLine[], rec: Recording): Promise<boolean> {
  const now = await recordOf(trx, lines.map((l) => l.specimenId));
  if (lines.some((l) => (now.get(l.specimenId) ?? null) !== l.standingId)) return false;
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

/** What each row of an applied upload became: the name and determiner recorded, by the row's number in the file. */
export async function recordedRows(db: Kysely<Database>, uploadId: number): Promise<Map<number, { name: string; by: string | null }>> {
  const r = await sql<{ row_number: number; name: string; by: string | null }>`
    SELECT w.row_number, a.scientific_name AS name, coalesce(p.display_name, d.determiner_name) AS by
    FROM worksheet_determination w
    JOIN determination d ON d.entity_id = w.determination_id
    JOIN animal a ON a.entity_id = d.animal_id
    LEFT JOIN person p ON p.entity_id = d.determiner_id
    WHERE w.file_id = ${provenanceId(uploadId)}`.execute(db);
  return new Map(r.rows.map((x) => [Number(x.row_number), { name: x.name, by: x.by }]));
}
