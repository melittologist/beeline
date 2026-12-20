/**
 * The rules for the days a sample was collected that the method setter (`setSampleMethod`) and the trap-sample form
 * (`checkTrapSample`) both hold, so they cannot drift apart (beeline-3vs.13). Each says what is wrong in its own words.
 * `today` is Oregon's day (`oregonToday`, src/oregon-today.ts).
 */

/** Whether the text is a real day written `YYYY-MM-DD`: 30 February is not. */
export function isReadableDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

/** What is wrong with a day: it cannot be read, or it is after today. An end day is also wrong when it is before the start. */
export type DayProblem = "unreadable" | "after_today" | "before_start";

/**
 * What is wrong with the first day and with the last day of a sample, or null for each that is fine. The first day is
 * required. The last day may be blank, which means the same day as the first. A last day is judged against the first
 * only when the first can be read. Both texts are trimmed by the caller.
 */
export function problemsWithDays(start: string, end: string, today: string): { start: DayProblem | null; end: DayProblem | null } {
  const startReadable = isReadableDay(start);
  const startProblem: DayProblem | null = !startReadable ? "unreadable" : start > today ? "after_today" : null;
  let endProblem: DayProblem | null = null;
  if (end !== "") {
    if (!isReadableDay(end)) endProblem = "unreadable";
    else if (startReadable && end < start) endProblem = "before_start";
    else if (end > today) endProblem = "after_today";
  }
  return { start: startProblem, end: endProblem };
}
