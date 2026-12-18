/**
 * The two lines of an old Beeline label that say which record it was printed
 * for, composed from a staged record as old Beeline composed them (OBP-Server,
 * worker/src/handlers/LabelsSubtaskHandler.js, lines 82 to 99). The linker
 * (src/link-old-labels.ts) compares them with the lines read off a sheet.
 */

/** The fields of a staged record that the date line and the collector line are made from. */
export interface LabelFields {
  day: string;
  month: string;
  year: string;
  day2: string;
  month2: string;
  sampleId: string;
  specimenId: string;
  /** With its full stop, as staged: "M.". */
  firstNameInitial: string;
  lastName: string;
}

const NUMERALS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];

/**
 * From this moment a label shows the specimen id only where the record has one;
 * before it, the id was always appended, with nothing after the full stop when
 * the record had none. OBP-Server 78da069, "Labels subtask I/O adjustments",
 * committed 2025-08-14 11:51:26 -0700, which is 18:51:26 UTC. Compared with the
 * sheet's made_at (UTC), so a sheet is read by the format in force when it was made.
 */
export const SPECIMEN_ID_OPTIONAL_FROM = "2025-08-14T18:51:26";

/** day.month[-day2.month2]year-sampleId[.specimenId], as old Beeline wrote it. */
export function dateLine(r: LabelFields, madeAt: string): string {
  const month1 = NUMERALS[Number(r.month) - 1] ?? "";
  const month2 = NUMERALS[Number(r.month2) - 1];
  const duration = `-${r.day2}.${month2}`;
  // Only the first hyphen goes, exactly as OBP-Server's `.replace('-', '')` did, so a sample id of 1-2 and one of 12 made the
  // same line on old Beeline's own labels; the linker counts the lines that two records share for this reason
  const sampleId = r.sampleId.replace("-", "");
  const specimen = madeAt >= SPECIMEN_ID_OPTIONAL_FROM ? (r.specimenId ? `.${r.specimenId}` : "") : `.${r.specimenId}`;
  return `${r.day}.${month1}${r.day2 && month2 ? duration : ""}${r.year}-${sampleId}${specimen}`;
}

/** The collector line: the initial and the last name, run together. */
export const collectorLine = (r: LabelFields): string => `${r.firstNameInitial}${r.lastName}`;

/** What two lines are compared as: composed text and extracted text differ in spacing and accents' encoding, not in meaning. */
export const normalized = (line: string): string => line.normalize("NFC").replace(/\s+/g, "");

/** Whether a sheet made at this time was drawn by the format that always appended the specimen id. */
export const formatOf = (madeAt: string): "before" | "after" => (madeAt >= SPECIMEN_ID_OPTIONAL_FROM ? "after" : "before");
