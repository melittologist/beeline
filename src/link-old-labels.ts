import type { DuckDBConnection } from "@duckdb/node-api";
import { pathToFileURL } from "node:url";
import { openDuckDb } from "./db.js";
import { DEFAULT_DB } from "./person-change.js";
import { collectorLine, dateLine, formatOf, normalized, type LabelFields } from "./old-label-text.js";

/**
 * Says which old record each old Beeline label was printed for
 * (beeline-pmze.3, schema/184), by what the label says and not by its number.
 *
 *   pnpm old-labels:link [db]
 *
 * The rule (matched_by `rule:date-collector:1`): a label on a labels or
 * regenerated sheet links to the one staged record (legacy_occurrence) whose
 * date line and collector line it matches, composed as old Beeline composed
 * them when the sheet was made (src/old-label-text.ts). The number is not part
 * of it, because old Beeline printed about 23,580 labels under numbers it
 * later gave to other bees (docs/field-number-history.md). Where the record
 * has a staff correction (legacy_correction) to one of the fields the lines
 * are made from, the record as the correction's base value and as its new
 * value are tried too, if the record as staged matches nothing.
 *
 * A label matching several records is told apart by its number: if exactly one of
 * them carries the number printed, it links to that one (matched_by
 * `rule:date-collector-number:1`), since several records with one date line and
 * collector are usually a collector who used one sample number twice in a day.
 * A label matching none, or several with no or several carrying its number, gets no link row. Labels on
 * unknown sheets are not linked: what they were is not known.
 *
 * The link table is append-only. A row is written only where the label has no
 * current link, or the rule's answer differs from the current one; never over
 * a person's row; and a second run on unchanged data writes nothing.
 */

export const RULE = "rule:date-collector:1";
/** The same rule where several records had the lines and exactly one of them carries the number printed. */
export const RULE_TIE = "rule:date-collector-number:1";
export const LINKED_KINDS = ["labels", "regenerated"] as const;

/** The fields a staff correction can change that the two lines are made from. */
const CORRECTABLE = ["day", "month", "year", "day2", "month2", "sampleId", "specimenId", "lastName"] as const;

type Value = "raw" | "correction_base" | "correction_new";

interface StagedRecord extends LabelFields {
  id: string;
  firstName: string;
}

export interface Season {
  linked: number;
  /** Of those linked, how many carry a number other than the record's. */
  linkedUnderOtherNumber: number;
  matchingSeveral: number;
  /** Of those matching several, how many have all their records tied to one specimen (a second print). */
  severalForOneSpecimen: number;
  matchingNone: number;
  /** Linked by a correction's value, not the record as staged. */
  linkedByCorrection: number;
  /** Of those linked, how many matched several records and were told apart by the number printed. */
  linkedByNumber: number;
}

export interface LinkResult {
  bySeason: Record<"25" | "26" | "other", Season>;
  labelsConsidered: number;
  /** Labels on sheets the rule does not link (unknown kind). */
  notLinked: number;
  rowsWritten: number;
  /** Labels whose current link is already this answer. */
  unchanged: number;
  /** Labels whose current link is a person's, left as it is. */
  heldByPerson: number;
  /** Labels with a rule's link from an earlier run that the rule no longer finds (the row stays: the table is append-only). */
  noLongerSupported: number;
}

const emptySeason = (): Season => ({ linked: 0, linkedUnderOtherNumber: 0, matchingSeveral: 0, severalForOneSpecimen: 0, matchingNone: 0, linkedByCorrection: 0, linkedByNumber: 0 });
const seasonOf = (number: string): "25" | "26" | "other" => (number.startsWith("25") ? "25" : number.startsWith("26") ? "26" : "other");

const labelKey = (sha: string, page: number, cell: number) => `${sha}|${page}|${cell}`;
const contentKey = (date: string, collector: string) => `${normalized(date)}\u0001${normalized(collector)}`;

type Index = Map<string, string[]>;
const add = (index: Index, key: string, id: string) => {
  const list = index.get(key);
  if (list === undefined) index.set(key, [id]);
  else if (!list.includes(id)) list.push(id);
};

export async function linkOldLabels(conn: DuckDBConnection): Promise<LinkResult> {
  const all = async (sql: string) => (await conn.runAndReadAll(sql)).getRowObjects() as Record<string, unknown>[];
  const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

  // The staged records, and for each the fields as staff corrected them from or to
  const records = new Map<string, StagedRecord>();
  for (const r of await all(
    `SELECT _id, fieldNumber, day, month, year, day2, month2, sampleId, specimenId, firstName, firstNameInitial, lastName FROM legacy_occurrence`,
  )) {
    records.set(text(r._id), {
      id: text(r._id),
      day: text(r.day),
      month: text(r.month),
      year: text(r.year),
      day2: text(r.day2),
      month2: text(r.month2),
      sampleId: text(r.sampleId),
      specimenId: text(r.specimenId),
      firstName: text(r.firstName),
      firstNameInitial: text(r.firstNameInitial),
      lastName: text(r.lastName),
    });
  }
  const numbers = new Map<string, string>();
  for (const r of await all(`SELECT _id, fieldNumber FROM legacy_occurrence`)) numbers.set(text(r._id), text(r.fieldNumber));
  const corrections = new Map<string, { field: string; base: string; next: string }[]>();
  for (const c of await all(
    `SELECT _id, field, base_value, new_value FROM legacy_correction WHERE field IN (${[...CORRECTABLE, "firstName"].map((f) => `'${f}'`).join(", ")})`,
  )) {
    const list = corrections.get(text(c._id)) ?? [];
    list.push({ field: text(c.field), base: text(c.base_value), next: text(c.new_value) });
    corrections.set(text(c._id), list);
  }

  // The record as it would have been with each correction's base value, or its new one
  const withCorrections = (r: StagedRecord, use: "base" | "next"): StagedRecord => {
    const copy: StagedRecord = { ...r };
    for (const c of corrections.get(r.id) ?? []) {
      const value = use === "base" ? c.base : c.next;
      if (c.field === "firstName") copy.firstNameInitial = value === "" ? "" : `${value.slice(0, 1)}.`;
      else (copy as unknown as Record<string, string>)[c.field] = value;
    }
    return copy;
  };

  // Indexes by (format, kind of value, date line + collector line) to the records that compose it
  const indexes: Record<"before" | "after", Record<Value, Index>> = {
    before: { raw: new Map(), correction_base: new Map(), correction_new: new Map() },
    after: { raw: new Map(), correction_base: new Map(), correction_new: new Map() },
  };
  for (const r of records.values()) {
    for (const format of ["before", "after"] as const) {
      const madeAt = format === "before" ? "0000" : "9999";
      add(indexes[format].raw, contentKey(dateLine(r, madeAt), collectorLine(r)), r.id);
      if (corrections.has(r.id)) {
        const b = withCorrections(r, "base");
        const n = withCorrections(r, "next");
        add(indexes[format].correction_base, contentKey(dateLine(b, madeAt), collectorLine(b)), r.id);
        add(indexes[format].correction_new, contentKey(dateLine(n, madeAt), collectorLine(n)), r.id);
      }
    }
  }

  // Which specimen each record is tied to, so that several matches that are all one bee can be told apart from several bees
  const specimenOf = new Map<string, string>();
  for (const r of await all(
    `SELECT n._id, s.entity_id AS specimen_id FROM legacy_specimen_number n
     JOIN specimen s ON s.sample_id = n.sample_id AND s.specimen_number = n.specimen_number`,
  )) specimenOf.set(text(r._id), text(r.specimen_id));
  for (const r of await all(`SELECT _id, specimen_id FROM legacy_duplicate_record`)) specimenOf.set(text(r._id), text(r.specimen_id));

  // What each label is now linked to
  const current = new Map<string, { legacy_id: string | null; matched_by: string; matched_value: string | null }>();
  for (const r of await all(`SELECT sheet_sha256, page, cell, legacy_id, matched_by, matched_value FROM old_label_link_current`)) {
    current.set(labelKey(text(r.sheet_sha256), Number(r.page), Number(r.cell)), {
      legacy_id: r.legacy_id === null ? null : text(r.legacy_id),
      matched_by: text(r.matched_by),
      matched_value: r.matched_value === null ? null : text(r.matched_value),
    });
  }

  const result: LinkResult = {
    bySeason: { "25": emptySeason(), "26": emptySeason(), other: emptySeason() },
    labelsConsidered: 0,
    notLinked: 0,
    rowsWritten: 0,
    unchanged: 0,
    heldByPerson: 0,
    noLongerSupported: 0,
  };
  const pending: { sha: string; page: number; cell: number; legacyId: string; value: Value; by: string }[] = [];

  const labels = await conn.runAndReadAll(
    `SELECT l.sheet_sha256, l.page, l."cell", l.date_text, l.collector_text, l.number_text, s.kind, strftime(s.made_at, '%Y-%m-%dT%H:%M:%S') AS made_at
     FROM old_printed_label l JOIN old_label_sheet s ON s.sha256 = l.sheet_sha256`,
  );
  for (const row of labels.getRowObjects() as Record<string, unknown>[]) {
    result.labelsConsidered++;
    if (!(LINKED_KINDS as readonly string[]).includes(text(row.kind))) {
      result.notLinked++;
      continue;
    }
    const season = result.bySeason[seasonOf(text(row.number_text))];
    const key = contentKey(text(row.date_text), text(row.collector_text));
    const index = indexes[formatOf(text(row.made_at))];
    let value: Value = "raw";
    let matches = index.raw.get(key) ?? [];
    if (matches.length === 0) {
      const byBase = index.correction_base.get(key) ?? [];
      const byNew = index.correction_new.get(key) ?? [];
      const union = [...new Set([...byBase, ...byNew])];
      matches = union;
      value = byBase.length > 0 ? "correction_base" : "correction_new";
    }
    const sha = text(row.sheet_sha256);
    const at = labelKey(sha, Number(row.page), Number(row.cell));
    const was = current.get(at);
    if (was?.matched_by === "person") {
      result.heldByPerson++;
      // Counted for the report all the same, as far as the rule's answer goes
    }
    if (matches.length === 0) {
      season.matchingNone++;
      if (was !== undefined && was.matched_by !== "person" && was.legacy_id !== null) result.noLongerSupported++;
      continue;
    }
    let by = RULE;
    if (matches.length > 1) {
      // Several records with one date line and collector are usually a collector who used one sample number twice in a day,
      // so the number printed tells them apart, if exactly one of them carries it
      const carrying = matches.filter((m) => numbers.get(m) === text(row.number_text));
      if (carrying.length === 1) {
        matches = carrying;
        by = RULE_TIE;
      }
    }
    if (matches.length > 1) {
      season.matchingSeveral++;
      const specimens = new Set(matches.map((id) => specimenOf.get(id) ?? `record ${id}`));
      if (specimens.size === 1) season.severalForOneSpecimen++;
      if (was !== undefined && was.matched_by !== "person" && was.legacy_id !== null) result.noLongerSupported++;
      continue;
    }
    const id = matches[0]!;
    season.linked++;
    if (by === RULE_TIE) season.linkedByNumber++;
    if (value !== "raw") season.linkedByCorrection++;
    if (numbers.get(id) !== text(row.number_text)) season.linkedUnderOtherNumber++;
    if (was?.matched_by === "person") continue;
    if (was !== undefined && was.legacy_id === id && was.matched_by === by && was.matched_value === value) {
      result.unchanged++;
      continue;
    }
    pending.push({ sha, page: Number(row.page), cell: Number(row.cell), legacyId: id, value, by });
  }

  if (pending.length > 0) {
    // One transaction, so one linked_at, and a run that fails writes nothing
    await conn.run("BEGIN TRANSACTION");
    try {
      await conn.run(
        `CREATE OR REPLACE TEMP TABLE old_label_link_in (sheet_sha256 TEXT, page INTEGER, "cell" INTEGER, legacy_id TEXT, matched_value TEXT, matched_by TEXT)`,
      );
      const appender = await conn.createAppender("old_label_link_in", "main", "temp");
      for (const p of pending) {
        appender.appendVarchar(p.sha);
        appender.appendInteger(p.page);
        appender.appendInteger(p.cell);
        appender.appendVarchar(p.legacyId);
        appender.appendVarchar(p.value);
        appender.appendVarchar(p.by);
        appender.endRow();
      }
      appender.closeSync();
      await conn.run(
        `INSERT INTO old_printed_label_link (sheet_sha256, page, "cell", legacy_id, matched_by, matched_value)
         SELECT sheet_sha256, page, "cell", legacy_id, matched_by, matched_value FROM old_label_link_in`,
      );
      await conn.run("COMMIT");
    } catch (e) {
      await conn.run("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      await conn.run("DROP TABLE IF EXISTS old_label_link_in").catch(() => undefined);
    }
    result.rowsWritten = pending.length;
  }
  return result;
}

export function describeLink(r: LinkResult): string {
  const part = (name: string, s: Season) =>
    `${name}: ${s.linked} linked (${s.linkedUnderOtherNumber} under a number other than the record's, ${s.linkedByCorrection} by a correction's value, ${s.linkedByNumber} by the number among several), ` +
    `${s.matchingSeveral} matching several records (${s.severalForOneSpecimen} of them all one specimen), ${s.matchingNone} matching none`;
  return (
    `${r.labelsConsidered} labels, ${r.notLinked} on sheets the rule does not link. ` +
    `Season 25 ${part("", r.bySeason["25"])}; season 26 ${part("", r.bySeason["26"])}; other numbers ${part("", r.bySeason.other)}. ` +
    `${r.rowsWritten} link rows written, ${r.unchanged} labels already linked as this, ${r.heldByPerson} labels held by a person's row` +
    (r.noLongerSupported > 0 ? `, ${r.noLongerSupported} earlier rule links the rule no longer finds (left as they are)` : "")
  );
}

// CLI: pnpm old-labels:link [db]
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dbPath = process.argv[2] ?? process.env.BEELINE_DB ?? DEFAULT_DB;
  const instance = await openDuckDb(dbPath);
  const conn = await instance.connect();
  try {
    const t0 = Date.now();
    const result = await linkOldLabels(conn);
    await conn.run("CHECKPOINT");
    console.log(describeLink(result));
    console.error(`${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } finally {
    conn.closeSync();
  }
}
