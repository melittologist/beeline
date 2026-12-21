import { sql, type Kysely } from "kysely";
import type { Database } from "../model.js";
import { upsertCorrections, type CorrectionEvent } from "../corrections.js";
import { mirrorCorrections } from "./correction-store.js";
import { changeSampleMethod, readMethodCodes } from "./sample-method.js";
import { legacyFromAlpha3 } from "../country-codes.js";
import { countyFollowsDistrict } from "../county-follows-district.js";

/**
 * In-app editing for samples with no iNaturalist observation to fix
 * (beeline-2c3.8). A save does two writes: correction events into the
 * app-written store (durability — they re-apply on every rebuild, ADR 0004
 * frozen-upstream case) and the same values onto the live sample row
 * (immediacy — qc_finding is a view, so findings recompute on the next
 * read). A sample-level edit fans out to every staging row grouped into the
 * sample, each event anchored on that row's own raw staged value.
 */

/** Model column ↔ the staging column its correction events name. */
export const EDITABLE_FIELDS = [
  { name: "locality", staging: "locality" },
  { name: "country", staging: "country" },
  { name: "state_province", staging: "stateProvince" },
  { name: "county", staging: "county" },
  { name: "protocol", staging: "samplingProtocol" },
] as const;
export type EditableFieldName = (typeof EDITABLE_FIELDS)[number]["name"];

export interface EditableSample {
  entity_id: number;
  sample_number: string;
  date_start: Date;
  locality: string | null;
  country: string | null;
  state_province: string | null;
  county: string | null;
  protocol: string | null;
}

/**
 * The sample, only if this person may edit it: theirs, and not iNat-backed.
 * "Theirs" means any of its collectors — co-collectors are peers on a sample,
 * not spectators (beeline-77j).
 */
export async function loadEditableSample(
  db: Kysely<Database>,
  sampleId: number,
  personId: number,
): Promise<EditableSample | undefined> {
  return db
    .selectFrom("sample")
    .where("entity_id", "=", sampleId)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom("sample_collector")
          .whereRef("sample_collector.sample_id", "=", "sample.entity_id")
          .where("sample_collector.person_id", "=", personId)
          .select("sample_collector.person_id"),
      ),
    )
    .where("inat_observation_id", "is", null)
    .select(["entity_id", "sample_number", "date_start", "locality", "country", "state_province", "county", "protocol"])
    .executeTakeFirst();
}

/**
 * The same sample for a staff member, who reaches it without being on it
 * (beeline-649): the collector gate is gone and the iNat gate stays, since
 * the corrections overlay can only name a staging row. The caller is
 * admin-gated; this only shapes the row.
 */
export async function loadSampleForStaff(db: Kysely<Database>, sampleId: number): Promise<EditableSample | undefined> {
  return db
    .selectFrom("sample")
    .where("entity_id", "=", sampleId)
    .where("inat_observation_id", "is", null)
    .select(["entity_id", "sample_number", "date_start", "locality", "country", "state_province", "county", "protocol"])
    .executeTakeFirst();
}

/**
 * A country as an old record writes it. Beeline keeps ISO alpha-3 codes, and
 * the old Beeline wrote the short name its places file gave a country: USA,
 * but CA and NZ. The legacy-format export maps the sample's code back the same
 * way (src/legacy-export.ts), so a correction event in the record's own words
 * is what `legacy:compare-export` reads as a staff correction rather than as a
 * change nobody explained.
 */
export function legacyCountry(code: string): string {
  return legacyFromAlpha3(code);
}

interface StagingMember {
  _id: string;
  locality: string | null;
  country: string | null;
  stateProvince: string | null;
  county: string | null;
  samplingProtocol: string | null;
}

/**
 * The raw staging rows behind a promoted sample (correction merge bases).
 *
 * Read from legacy_specimen_number, the table legacy promotion writes with
 * one row for each staging row it made a specimen of, beside the sample that
 * specimen went into. This used to regroup the rows through legacy_promotable,
 * a view whose windows and findings run over the whole staged corpus, so
 * finding six rows cost about a second of CPU (beeline-cjf). Nothing changes
 * either answer until the next legacy promotion, which rebuilds both, and on
 * the dev store they name the same 73,275 rows for all 6,367 samples with no
 * observation. Where they could differ, the table is the better answer: it
 * splits a group by observation as promotion does, and the regrouping did not.
 */
async function stagingMembers(db: Kysely<Database>, sampleId: number): Promise<StagingMember[]> {
  const result = await sql<StagingMember>`
    SELECT o._id,
           o.locality,
           o.country,
           o."stateProvince" AS "stateProvince",
           o.county,
           o."samplingProtocol" AS "samplingProtocol"
    FROM legacy_specimen_number n
    JOIN legacy_occurrence o ON o._id = n._id
    WHERE n.sample_id = ${sampleId}
  `.execute(db);
  return result.rows;
}

export interface SampleEditInput {
  values: Partial<Record<EditableFieldName, string>>;
  /**
   * The values the form was rendered with (hidden base:* fields). A field
   * submitted byte-equal to its base was never touched, so a stale tab
   * cannot revert a newer save it never saw (beeline-0br). A field with no
   * base falls back to diffing against the live row.
   */
  bases: Partial<Record<EditableFieldName, string>>;
  /** Optional free-text note; becomes the events' reason. */
  note: string;
  /** Who is editing (session login); becomes the events' author. */
  author: string;
}

export type SampleEditResult =
  | { outcome: "saved"; changed: EditableFieldName[] }
  | { outcome: "unchanged" }
  /** The method was changed to words that are not the code of a listed method: nothing was written (beeline-ni5m.15). */
  | { outcome: "unlisted_method"; methods: string[] }
  /** No staging rows back this sample — nothing durable to anchor on. */
  | { outcome: "no_staging" }
  /** A BC sample's county follows its regional district, which the nightly writes; nothing was written (beeline-glt4). */
  | { outcome: "county_follows_district" };

/**
 * What a save would change, worked out and not yet written: the correction
 * events for the overlay file and the values for the live sample row. A dry
 * run stops here (beeline-pnqr.8).
 */
export interface SampleEditPlan {
  outcome: "planned";
  changed: EditableFieldName[];
  events: CorrectionEvent[];
  /** Column values for the live row; a cleared field is null. */
  updates: Partial<Record<EditableFieldName, string | null>>;
}

/** Work out the change an edit makes. Reads the store; writes nothing. */
export async function planSampleEdit(
  db: Kysely<Database>,
  sample: EditableSample,
  input: SampleEditInput,
): Promise<
  SampleEditPlan | { outcome: "unchanged" } | { outcome: "no_staging" } | { outcome: "county_follows_district" } | { outcome: "unlisted_method"; methods: string[] }
> {
  // A field absent from the input is untouched; present-but-empty is a
  // deliberate clearing (the form always posts every field).
  const changed = EDITABLE_FIELDS.filter((f) => {
    const submitted = input.values[f.name];
    if (submitted === undefined) return false;
    const base = input.bases[f.name];
    if (base !== undefined) return submitted !== base;
    return submitted.trim() !== (sample[f.name] ?? "");
  });
  if (changed.length === 0) return { outcome: "unchanged" };

  // The nightly writes the county of a BC sample from its regional district, so an edit would be undone by morning
  // (beeline-glt4). Only the county: the state and country stay editable.
  // Asked for the province the save would write, so a save that makes the sample BC with a county is refused too.
  const stateChanged = changed.some((f) => f.name === "state_province");
  const willBe = stateChanged ? (input.values.state_province ?? "").trim() : sample.state_province;
  if (changed.some((f) => f.name === "county") && (await countyFollowsDistrict(db, sample.entity_id, willBe))) return { outcome: "county_follows_district" };

  // A method that is changed is chosen from the list. A method the form was opened with, sent back as it was, is not
  // a change and is not checked.
  if (changed.some((f) => f.name === "protocol")) {
    const methods = await readMethodCodes(db);
    if (!methods.includes((input.values.protocol ?? "").trim())) return { outcome: "unlisted_method", methods };
  }

  const members = await stagingMembers(db, sample.entity_id);
  if (members.length === 0) return { outcome: "no_staging" };

  const reason = input.note.trim() !== "" ? input.note.trim() : "edited in Beeline";
  const events: CorrectionEvent[] = [];
  for (const member of members) {
    for (const f of changed) {
      const base = member[f.staging] ?? "";
      const submitted = (input.values[f.name] ?? "").trim();
      const newValue = f.name === "country" ? legacyCountry(submitted) : submitted;
      // Identity events (base === new) are written too: they replace a stale
      // app row and shadow any git-curated row for the key, so reverting to
      // the staged value applies as a no-op on rebuild (beeline-eef).
      events.push({ _id: member._id, field: f.staging, base_value: base, new_value: newValue, author: input.author, reason });
    }
  }
  const updates = Object.fromEntries(
    changed.map((f) => {
      const submitted = (input.values[f.name] ?? "").trim();
      return [f.name, submitted === "" ? null : submitted];
    }),
  );
  return { outcome: "planned", changed: changed.map((f) => f.name), events, updates };
}

/**
 * Write a planned edit: the overlay file first, then the store. Not exported:
 * a plan is only valid inside the same per-sample queue turn that made it
 * (src/app/sample-queue.ts), because a later write from an older plan would
 * overwrite a newer save.
 */
async function writeSampleEdit(
  db: Kysely<Database>,
  correctionsPath: string,
  sample: EditableSample,
  plan: SampleEditPlan,
  options: SampleEditOptions,
): Promise<{ outcome: "saved"; changed: EditableFieldName[] }> {
  // Durability before immediacy: if the event write fails, nothing applied.
  await upsertCorrections(correctionsPath, plan.events);
  // Everything in the store at once (src/app/sample-method.ts says why),
  // the correction tables included, which the export reads the old records
  // through (src/app/correction-store.ts).
  await db.transaction().execute(async (trx) => {
    await mirrorCorrections(trx, plan.events);
    // A rewritten place has not been looked at by the nightly's county stamp
    // (sample_place_stamped, schema/038): a released sample waits for it again.
    if (plan.changed.some((name) => name === "country" || name === "state_province" || name === "county")) {
      await sql`DELETE FROM sample_place_stamped WHERE sample_id = ${sample.entity_id}`.execute(trx);
    }
    await trx.updateTable("sample").set(plan.updates).where("entity_id", "=", sample.entity_id).execute();
    // The method that was chosen, with its trap count, in the same transaction.
    if (plan.changed.includes("protocol") && plan.updates.protocol !== null && plan.updates.protocol !== undefined) {
      await changeSampleMethod(trx, sample.entity_id, plan.updates.protocol);
    }
    // A within-sample disagreement on an edited field is settled by the edit:
    // every member row now carries one value, so the stored finding would not
    // re-derive on rebuild — drop it now rather than making the volunteer
    // stare at a resolved warning until cutover.
    for (const name of plan.changed) {
      await trx
        .deleteFrom("sample_promotion_finding")
        .where("sample_id", "=", sample.entity_id)
        .where("rule_name", "=", "within_sample_disagreement")
        .where("details", "like", `${name}: %`)
        .execute();
    }
    await options.inTransaction?.(trx, plan.changed);
  });
  return { outcome: "saved", changed: plan.changed };
}

export interface SampleEditOptions {
  /**
   * More to write in the same transaction as the sample, after it: what
   * follows from the change, such as the atlas a changed state assigns
   * (src/app/sample-place.ts). Told which fields changed.
   */
  inTransaction?: (trx: Kysely<Database>, changed: EditableFieldName[]) => Promise<void>;
}

/** Plan the edit and write it: the two halves composed. */
export async function applySampleEdit(
  db: Kysely<Database>,
  correctionsPath: string,
  sample: EditableSample,
  input: SampleEditInput,
  options: SampleEditOptions = {},
): Promise<SampleEditResult> {
  const plan = await planSampleEdit(db, sample, input);
  if (plan.outcome !== "planned") return plan;
  return writeSampleEdit(db, correctionsPath, sample, plan, options);
}
