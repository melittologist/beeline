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
 * A label matching none, or several with no or several carrying its number, gets no link row.
 *
 * A label linked under a number other than its record's must also agree on the
 * coordinates, since the number no longer vouches for the pair: the printed
 * coordinates start with the record's latitude and longitude at three decimals,
 * as old Beeline wrote them (LabelsSubtaskHandler.js, `parseFloat(x).toFixed(3)`).
 * One that does not stays unlinked and is counted.
 *
 * Labels on unknown sheets are not linked: what they were is not known.
 *
 * The link table is append-only. A row is written only where the label has no
 * current link, or the rule's answer differs from the current one; never over
 * a person's row; and a second run on unchanged data writes nothing. Where the
 * rule linked a label earlier and no longer finds a record, it writes a row
 * with no record, which withdraws its earlier answer.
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
  fieldNumber: string;
  latitude: string;
  longitude: string;
}

/** The store's own line (schema/102): a sample's season is active until it settles. A label with no specimen has no sample to judge by. */
export type SeasonBucket = "active" | "settled" | "noSpecimen";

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
  /** Labels that would have been linked under another number, left unlinked because their coordinates disagree with the record's. */
  coordinatesDisagree: number;
}

export interface LinkResult {
  bySeason: Record<SeasonBucket, Season>;
  labelsConsidered: number;
  /** Labels on sheets the rule does not link (unknown kind). */
  notLinked: number;
  /** Of those, by the kind of the sheet. */
  notLinkedByKind: Record<string, number>;
  rowsWritten: number;
  /** Of those, rows that withdraw an earlier rule link the rule no longer finds. */
  withdrawn: number;
  /** Labels whose current link is already this answer. */
  unchanged: number;
  /** Labels whose current link is a person's, left as it is. */
  heldByPerson: number;
  /** Date and collector lines that two records with different sample ids compose alike, because old Beeline removed only the first hyphen. */
  sampleIdCollisions: number;
}

const emptySeason = (): Season => ({
  linked: 0,
  linkedUnderOtherNumber: 0,
  matchingSeveral: 0,
  severalForOneSpecimen: 0,
  matchingNone: 0,
  linkedByCorrection: 0,
  linkedByNumber: 0,
  coordinatesDisagree: 0,
});

const labelKey = (sha: string, page: number, cell: number) => `${sha}|${page}|${cell}`;
const contentKey = (date: string, collector: string) => `${normalized(date)}\u0001${normalized(collector)}`;

type Index = Map<string, string[]>;
const add = (index: Index, key: string, id: string) => {
  const list = index.get(key);
  if (list === undefined) index.set(key, [id]);
  else if (!list.includes(id)) list.push(id);
};

/** A coordinate as old Beeline printed it. */
const printed = (value: string) => parseFloat(value).toFixed(3);

/** The complete numbers with a decimal point in a text, so that 9.123 is not found inside 49.123. */
const decimals = (text: string) => text.match(/(?<![\d.])-?\d+\.\d+(?![\d.])/g) ?? [];

/**
 * Whether a label's text carries the record's latitude and longitude. On the six-field layout the coordinates box
 * starts with them; on the old layout they sit in the location text, followed by an elevation such as 72m, so a pair
 * of whole numbers next to each other is looked for.
 */
export function carriesCoordinates(layout: string, coordinatesText: string, locationText: string, latitude: string, longitude: string): boolean {
  const [lat, lon] = [printed(latitude), printed(longitude)];
  if (layout === "six_fields") {
    const [a, b] = decimals(coordinatesText);
    return a === lat && b === lon;
  }
  const found = decimals(locationText);
  return found.some((n, i) => n === lat && found[i + 1] === lon);
}

export async function linkOldLabels(conn: DuckDBConnection): Promise<LinkResult> {
  const all = async (sql: string) => (await conn.runAndReadAll(sql)).getRowObjects() as Record<string, unknown>[];
  const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

  // The staged records, and for each the fields as staff corrected them from or to
  const records = new Map<string, StagedRecord>();
  for (const r of await all(
    `SELECT _id, fieldNumber, day, month, year, day2, month2, sampleId, specimenId, firstName, firstNameInitial, lastName, decimalLatitude, decimalLongitude
     FROM legacy_occurrence`,
  )) {
    records.set(text(r._id), {
      id: text(r._id),
      fieldNumber: text(r.fieldNumber),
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
      latitude: text(r.decimalLatitude),
      longitude: text(r.decimalLongitude),
    });
  }
  const corrections = new Map<string, { field: string; base: string; next: string }[]>();
  for (const c of await all(
    `SELECT _id, field, base_value, new_value FROM legacy_correction WHERE field IN (${[...CORRECTABLE, "firstName"].map((f) => `'${f}'`).join(", ")})
     ORDER BY _id, field`,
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
  const firstSampleId = new Map<string, string>();
  const collided = new Set<string>();
  for (const r of records.values()) {
    for (const format of ["before", "after"] as const) {
      const madeAt = format === "before" ? "0000" : "9999";
      const key = contentKey(dateLine(r, madeAt), collectorLine(r));
      add(indexes[format].raw, key, r.id);
      if (format === "after") {
        const first = firstSampleId.get(key);
        if (first === undefined) firstSampleId.set(key, r.sampleId);
        else if (first !== r.sampleId) collided.add(key);
      }
      if (corrections.has(r.id)) {
        const b = withCorrections(r, "base");
        const n = withCorrections(r, "next");
        add(indexes[format].correction_base, contentKey(dateLine(b, madeAt), collectorLine(b)), r.id);
        add(indexes[format].correction_new, contentKey(dateLine(n, madeAt), collectorLine(n)), r.id);
      }
    }
  }

  // Which specimen each record is tied to, so that several matches that are all one bee can be told apart from several bees,
  // and whether that bee's sample is in an active season or a settled one, by the store's own line
  const specimenOf = new Map<string, string>();
  const bucketOf = new Map<string, SeasonBucket>();
  for (const r of await all(
    `SELECT n._id, sp.entity_id AS specimen_id, (s.date_start < season.active_since) AS settled
     FROM legacy_specimen_number n
     JOIN specimen sp ON sp.sample_id = n.sample_id AND sp.specimen_number = n.specimen_number
     JOIN sample s ON s.entity_id = sp.sample_id, season`,
  )) {
    specimenOf.set(text(r._id), text(r.specimen_id));
    bucketOf.set(text(r._id), r.settled ? "settled" : "active");
  }
  for (const r of await all(
    `SELECT d._id, d.specimen_id, (s.date_start < season.active_since) AS settled
     FROM legacy_duplicate_record d JOIN specimen sp ON sp.entity_id = d.specimen_id JOIN sample s ON s.entity_id = sp.sample_id, season`,
  )) {
    specimenOf.set(text(r._id), text(r.specimen_id));
    bucketOf.set(text(r._id), r.settled ? "settled" : "active");
  }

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
    bySeason: { active: emptySeason(), settled: emptySeason(), noSpecimen: emptySeason() },
    labelsConsidered: 0,
    notLinked: 0,
    notLinkedByKind: {},
    rowsWritten: 0,
    withdrawn: 0,
    unchanged: 0,
    heldByPerson: 0,
    sampleIdCollisions: collided.size,
  };
  const pending: { sha: string; page: number; cell: number; legacyId: string | null; value: Value | null; by: string }[] = [];

  // Read in slices, so that 335,000 row objects are never alive at once (the job runs beside the app on a small machine).
  // Each slice starts after the last key of the one before, not at an offset, so a load that commits in between cannot shift the slices
  const SLICE = 20_000;
  const labelRows: AsyncGenerator<Record<string, unknown>> = (async function* () {
    let after = "";
    for (;;) {
      const slice = await conn.runAndReadAll(
        `SELECT l.sheet_sha256, l.page, l."cell", l.location_text, l.coordinates_text, l.date_text, l.collector_text, l.number_text, s.kind, s.layout,
                strftime(s.made_at, '%Y-%m-%dT%H:%M:%S') AS made_at
         FROM old_printed_label l JOIN old_label_sheet s ON s.sha256 = l.sheet_sha256
         ${after}
         ORDER BY l.sheet_sha256, l.page, l."cell" LIMIT ${SLICE}`,
      );
      const rows = slice.getRowObjects() as Record<string, unknown>[];
      yield* rows;
      if (rows.length < SLICE) return;
      const last = rows.at(-1)!;
      after = `WHERE (l.sheet_sha256, l.page, l."cell") > ('${text(last.sheet_sha256)}', ${Number(last.page)}, ${Number(last.cell)})`;
    }
  })();
  for await (const row of labelRows) {
    result.labelsConsidered++;
    if (!(LINKED_KINDS as readonly string[]).includes(text(row.kind))) {
      result.notLinked++;
      result.notLinkedByKind[text(row.kind)] = (result.notLinkedByKind[text(row.kind)] ?? 0) + 1;
      continue;
    }
    const key = contentKey(text(row.date_text), text(row.collector_text));
    const index = indexes[formatOf(text(row.made_at))];
    let matches = index.raw.get(key) ?? [];
    if (matches.length === 0) {
      matches = [...new Set([...(index.correction_base.get(key) ?? []), ...(index.correction_new.get(key) ?? [])])];
    }
    const sha = text(row.sheet_sha256);
    const at = labelKey(sha, Number(row.page), Number(row.cell));
    const was = current.get(at);
    if (was?.matched_by === "person") result.heldByPerson++;
    const number = text(row.number_text);

    let by = RULE;
    let answer: string | null = null;
    let value: Value = "raw";
    let bucket: SeasonBucket = "noSpecimen";
    let season = result.bySeason.noSpecimen;
    if (matches.length > 1) {
      // Several records with one date line and collector are usually a collector who used one sample number twice in a day,
      // so the number printed tells them apart, if exactly one of them carries it
      const carrying = matches.filter((m) => records.get(m)!.fieldNumber === number);
      if (carrying.length === 1) {
        matches = carrying;
        by = RULE_TIE;
      }
    }
    if (matches.length === 0) {
      season.matchingNone++;
    } else if (matches.length > 1) {
      season.matchingSeveral++;
      if (new Set(matches.map((id) => specimenOf.get(id) ?? `record ${id}`)).size === 1) season.severalForOneSpecimen++;
    } else {
      const id = matches[0]!;
      const record = records.get(id)!;
      bucket = bucketOf.get(id) ?? "noSpecimen";
      season = result.bySeason[bucket];
      // Which value of the record the label matched is known only now the record is chosen
      const rawMatch = (index.raw.get(key) ?? []).includes(id);
      value = rawMatch ? "raw" : (index.correction_base.get(key) ?? []).includes(id) ? "correction_base" : "correction_new";
      // The number vouches for a link made under it; a link under another number is checked against the coordinates instead
      let supported = true;
      if (record.fieldNumber !== number) {
        supported = carriesCoordinates(text(row.layout), text(row.coordinates_text), text(row.location_text), record.latitude, record.longitude);
      }
      if (!supported) {
        season.coordinatesDisagree++;
      } else {
        answer = id;
        season.linked++;
        if (by === RULE_TIE) season.linkedByNumber++;
        if (value !== "raw") season.linkedByCorrection++;
        if (record.fieldNumber !== number) season.linkedUnderOtherNumber++;
      }
    }

    if (was?.matched_by === "person") continue;
    if (answer === null) {
      // The rule finds nothing now: withdraw what it found before, so that the current link follows the rule
      if (was !== undefined && was.legacy_id !== null) {
        pending.push({ sha, page: Number(row.page), cell: Number(row.cell), legacyId: null, value: null, by: RULE });
        result.withdrawn++;
      }
      continue;
    }
    if (was !== undefined && was.legacy_id === answer && was.matched_by === by && was.matched_value === value) {
      result.unchanged++;
      continue;
    }
    pending.push({ sha, page: Number(row.page), cell: Number(row.cell), legacyId: answer, value, by });
  }

  if (pending.length > 0) {
    // One transaction, so one linked_at, and a run that fails writes nothing
    await conn.run("BEGIN TRANSACTION");
    try {
      // A person may have written a row since the labels were read: that row wins, so look again inside the transaction
      const heldNow = new Set(
        (await all(`SELECT sheet_sha256, page, "cell" FROM old_label_link_current WHERE matched_by = 'person'`)).map((r) => labelKey(text(r.sheet_sha256), Number(r.page), Number(r.cell))),
      );
      for (let i = pending.length - 1; i >= 0; i--) {
        const p = pending[i]!;
        if (!heldNow.has(labelKey(p.sha, p.page, p.cell))) continue;
        if (p.legacyId === null) result.withdrawn--;
        pending.splice(i, 1);
        result.heldByPerson++;
      }
      await conn.run(
        `CREATE OR REPLACE TEMP TABLE old_label_link_in (sheet_sha256 TEXT, page INTEGER, "cell" INTEGER, legacy_id TEXT, matched_value TEXT, matched_by TEXT)`,
      );
      const appender = await conn.createAppender("old_label_link_in", "main", "temp");
      for (const p of pending) {
        appender.appendVarchar(p.sha);
        appender.appendInteger(p.page);
        appender.appendInteger(p.cell);
        if (p.legacyId === null) appender.appendNull();
        else appender.appendVarchar(p.legacyId);
        if (p.value === null) appender.appendNull();
        else appender.appendVarchar(p.value);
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
    `${s.matchingSeveral} matching several records (${s.severalForOneSpecimen} of them all one specimen), ${s.matchingNone} matching none, ${s.coordinatesDisagree} left unlinked because the coordinates disagree`;
  return (
    `${r.labelsConsidered} labels, ${r.notLinked} on sheets the rule does not link (${Object.entries(r.notLinkedByKind).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}). ` +
    `${part("Active seasons", r.bySeason.active)}; ${part("settled seasons", r.bySeason.settled)}; ${part("no specimen (so no season)", r.bySeason.noSpecimen)}. ` +
    `${r.rowsWritten} link rows written (${r.withdrawn} withdrawing an earlier link), ${r.unchanged} labels already linked as this, ${r.heldByPerson} labels held by a person's row; ` +
    `${r.sampleIdCollisions} date and collector lines are shared by records with different sample ids (old Beeline removed only the first hyphen)`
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
    console.error(`${((Date.now() - t0) / 1000).toFixed(1)} s, peak resident memory ${Math.round(process.resourceUsage().maxRSS / 1024)} MB, of which JavaScript heap ${Math.round(process.memoryUsage().heapUsed / 1048576)} MB and buffers ${Math.round(process.memoryUsage().external / 1048576)} MB at the end`);
  } finally {
    conn.closeSync();
  }
}
