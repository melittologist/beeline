/**
 * Reads old Beeline's label sheets (the PDFs its labels task saved) and writes
 * one CSV row per label: the six texts as they were printed, the page and cell
 * each stood in, and which sheet it came from (beeline-pmze.3).
 *
 *   pnpm old-labels:extract <pdf | zip | folder>… --out labels.csv
 *       [--tasks tasks.jsonl] [--drive-ids drive-files.json] [--sheets sheets.csv]
 *
 * Old Beeline drew each label with pdf-lib at a computed place on a Letter page
 * (OBP-Server, worker/src/handlers/LabelsSubtaskHandler.js): 25 rows of 10
 * labels, the sheet's own margins and spacing, and in each label six boxes at
 * fixed offsets. `pdftotext -bbox-layout` gives every word with its box, so a
 * word's place on the page says which label and which box it is in. The page
 * text is never read in reading order, which would mix neighbouring labels.
 *
 * A blank cell, left between two collectors so the sheet can be cut apart,
 * holds a position and makes no row. The cell number is row-major from the top
 * left, as `printed_label.cell` (schema/035_print_runs.sql).
 *
 * Nothing here reads or writes a store. The CSV carries real collectors' names
 * and coordinates: keep it under data/, never in the repository.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { once } from "node:events";
import { promisify } from "node:util";

const run = promisify(execFile);

// ---------------------------------------------------------------------------
// The sheet as old Beeline drew it (PostScript points, as pdf-lib counts them)

const COLUMNS = 10;
const ROWS = 25;
const PAGE_WIDTH = 8.5 * 72;
const PAGE_HEIGHT = 11 * 72;
const MARGIN_X = 0.25 * 72;
const MARGIN_Y = 0.5 * 72;
const LABEL_WIDTH = 0.666 * 72;
const LABEL_HEIGHT = 0.311 * 72;
const PITCH_X = LABEL_WIDTH + (PAGE_WIDTH - 2 * MARGIN_X - COLUMNS * LABEL_WIDTH) / (COLUMNS - 1);
const PITCH_Y = LABEL_HEIGHT + (PAGE_HEIGHT - 2 * MARGIN_Y - ROWS * LABEL_HEIGHT) / (ROWS - 1);
/** Where the top row of labels begins, counted down from the page's top edge. */
const TOP_Y = PAGE_HEIGHT - MARGIN_Y - (ROWS - 1) * PITCH_Y - LABEL_HEIGHT;

/** Inside a label, measured from its top left (centres of the words). */
const NUMBER_FROM_X = 40; // the number runs up the right edge, beside the data matrix
const METHOD_FROM_X = 25; // the method sits at the right of the bottom line
const TOP_BAND_TO_Y = 12.5; // location, and above the date the coordinates
const DATE_BAND_TO_Y = 16.6; // below it the collector and the method

export const SHEET_CELLS = COLUMNS * ROWS;

/** The text boxes of one label, as printed. */
export interface LabelTexts {
  location_text: string;
  coordinates_text: string;
  date_text: string;
  collector_text: string;
  method_text: string;
  number_text: string;
}

export type Layout = "location_with_coordinates" | "six_fields";
export type SheetKind = "labels" | "warnings" | "regenerated" | "uploaded" | "pulled" | "unknown";

export interface Word {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
  text: string;
}

export interface PlacedLabel extends LabelTexts {
  page: number;
  cell: number;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith("#")) {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** The words of each page of `pdftotext -bbox-layout` output, in the document's order. */
export function parseBboxPages(html: string): Word[][] {
  const pages: Word[][] = [];
  const pageRe = /<page\b[^>]*>([\s\S]*?)<\/page>/g;
  const wordRe = /<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([\s\S]*?)<\/word>/g;
  for (const page of html.matchAll(pageRe)) {
    const words: Word[] = [];
    for (const w of (page[1] ?? "").matchAll(wordRe)) {
      words.push({
        xMin: Number(w[1]),
        yMin: Number(w[2]),
        xMax: Number(w[3]),
        yMax: Number(w[4]),
        text: decodeEntities(w[5] ?? ""),
      });
    }
    pages.push(words);
  }
  return pages;
}

const COORDINATES = /^-?\d+\.\d+ -?\d+\.\d+( -?\d+(\.\d+)?m)?$/;

/** Words of one cell, grouped into lines (words whose tops are within a point) and joined as pdf-lib wrapped them. */
function joinLines(words: { w: Word; ry: number }[]): string[] {
  const sorted = [...words].sort((a, b) => a.ry - b.ry || a.w.xMin - b.w.xMin);
  const lines: { ry: number; words: Word[] }[] = [];
  for (const { w, ry } of sorted) {
    const last = lines.at(-1);
    if (last && Math.abs(last.ry - ry) < 1) last.words.push(w);
    else lines.push({ ry, words: [w] });
  }
  return lines.map((l) => l.words.sort((a, b) => a.xMin - b.xMin).map((w) => w.text).join(" "));
}

/**
 * On the older layout the elevation ends the location text ("… 47.527 -122.394 1522m"), and when the text wraps the
 * elevation can land in the date band, in front of the date line. It belongs to the location. Only a lone elevation
 * followed by what reads as a date line is moved; anything else is left for the sheet's problems to report.
 */
export function moveSpilledElevation(location: string, date: string): { location: string; date: string } {
  const m = /^(-?\d+m) (\d{1,2}\.[IVX]*(?:-\d{1,2}\.[IVX]*)?\d{4}-\S*)$/.exec(date);
  return m ? { location: `${location} ${m[1]}`, date: m[2]! } : { location, date };
}

/**
 * The labels of one page, read by position. `layout` says whether the
 * coordinates were printed in their own box (six_fields) or inside the
 * location text (before 2025-06-30).
 */
export function readPage(words: Word[], layout: Layout, page: number): PlacedLabel[] {
  const cells = new Map<number, { w: Word; rx: number; ry: number }[]>();
  for (const w of words) {
    const cx = (w.xMin + w.xMax) / 2;
    const cy = (w.yMin + w.yMax) / 2;
    // The label's box starts a little above its first line (text is drawn with a negative offset), so look 3 points up
    const col = Math.floor((cx - MARGIN_X) / PITCH_X);
    const row = Math.floor((cy - TOP_Y + 3) / PITCH_Y);
    if (col < 0 || col >= COLUMNS || row < 0 || row >= ROWS) continue;
    const rx = cx - MARGIN_X - col * PITCH_X;
    const ry = cy - TOP_Y - row * PITCH_Y;
    const cell = row * COLUMNS + col;
    const list = cells.get(cell) ?? [];
    list.push({ w, rx, ry });
    cells.set(cell, list);
  }
  const labels: PlacedLabel[] = [];
  for (const cell of [...cells.keys()].sort((a, b) => a - b)) {
    const inCell = cells.get(cell)!;
    const part = (pick: (p: { rx: number; ry: number }) => boolean) => inCell.filter(pick);
    const number = part((p) => p.rx >= NUMBER_FROM_X);
    const rest = part((p) => p.rx < NUMBER_FROM_X);
    const top = joinLines(rest.filter((p) => p.ry < TOP_BAND_TO_Y));
    const date = joinLines(rest.filter((p) => p.ry >= TOP_BAND_TO_Y && p.ry < DATE_BAND_TO_Y));
    const bottom = rest.filter((p) => p.ry >= DATE_BAND_TO_Y);
    const method = bottom.filter((p) => p.rx >= METHOD_FROM_X);
    const collector = bottom.filter((p) => p.rx < METHOD_FROM_X);
    let location = top;
    let coordinates = "";
    const lastTop = top.at(-1);
    if (layout === "six_fields" && lastTop !== undefined && COORDINATES.test(lastTop)) {
      coordinates = lastTop;
      location = top.slice(0, -1);
    }
    // The elevation belongs to the coordinates box where there is one, and to the location text where there is not
    const moved = moveSpilledElevation(coordinates !== "" ? coordinates : location.join(" "), date.join(" "));
    labels.push({
      page,
      cell,
      location_text: coordinates !== "" ? location.join(" ") : moved.location,
      coordinates_text: coordinates !== "" ? moved.location : coordinates,
      date_text: moved.date,
      collector_text: joinLines(collector).join(" "),
      method_text: joinLines(method).join(" "),
      number_text: joinLines(number).join(" "),
    });
  }
  return labels;
}

// ---------------------------------------------------------------------------
// Which sheet is this

/** `labels_<tag>.pdf` and its relatives; the tag is the task's creation time, not always zero-padded. */
export interface SheetName {
  prefix: "labels" | "warnings" | "other";
  /** The name carries the sources of a task's observations, in the dates when old Beeline wrote them there. */
  pulled?: boolean;
  tag: string | null;
  madeAt: string | null;
}

export function parseSheetName(fileName: string): SheetName {
  // The drive's copies sometimes carry words before the name (FINAL_labels_…, April 28_NM_Bee_Hunt_labels_…): the tag still gives the date
  // After `labels_` may come `warnings_`, or the sources of the task's observations: any `_`-joined mix of OBA, MM, WaBA and a raw project id
  const m = /labels_(warnings_|(?:(?:OBA|MM|WaBA|\d+)_)+)?(\d{4}-\d{1,2}-\d{1,2}T\d{1,2}\.\d{1,2}\.\d{1,2})/.exec(fileName);
  if (!m) return { prefix: "other", tag: null, madeAt: null };
  const tag = m[2]!;
  const [date = "", time = ""] = tag.split("T");
  const [y = 0, mo = 0, d = 0] = date.split("-").map(Number);
  const [h = 0, mi = 0, s = 0] = time.split(".").map(Number);
  const two = (n: number) => String(n).padStart(2, "0");
  // Staff's own words before `labels_` and a trailing " copy" do not change what the sheet is. A source string does, but
  // only while old Beeline put it there: from OBP-Server 8ac53b0 (2025-08-01) TaskService.createTask prefixed the tag of a
  // task that had an observations subtask with its sources, and the labels sheet was named from the tag. Such a task pulled
  // observations from iNaturalist before printing and handed out fresh numbers to bees that had labels already, so the
  // numbers on its sheets were often never kept: the sheet is kind `pulled`, stored and not linked until staff say whether
  // they were pinned (GitHub #593). The change that removed it (7ef4cb9, 2025-10-16) was not deployed at once: sheets with a source
  // string exist until 2025-10-20. Outside those dates a source string is unexplained, and the sheet is `other`.
  const madeAt = `${y}-${two(mo)}-${two(d)}T${two(h)}:${two(mi)}:${two(s)}`;
  const sources = m[1] !== undefined && m[1] !== "warnings_";
  const inWindow = madeAt >= SOURCES_IN_TAG_FROM && madeAt < SOURCES_IN_TAG_UNTIL;
  return {
    prefix: m[1] === "warnings_" ? "warnings" : sources && !inWindow ? "other" : "labels",
    pulled: sources && inWindow,
    tag,
    madeAt: `${y}-${two(mo)}-${two(d)}T${two(h)}:${two(mi)}:${two(s)}`,
  };
}

/** When task tags carried the observation sources: OBP-Server 8ac53b0 (2025-08-01 15:07 -0700, so 22:07 UTC) until the day after the last such sheet found. */
export const SOURCES_IN_TAG_FROM = "2025-08-01T22:07:27";
export const SOURCES_IN_TAG_UNTIL = "2025-10-21T00:00:00";

/** Old Beeline's change that put the coordinates in a box of their own (OBP-Server 1cedba7). */
export const SIX_FIELDS_FROM = "2025-06-30";
/** From here a blank cell was left where the collector changes (OBP-Server 14d13e8, 2025-05-20). */
export const PARTITIONED_FROM = "2025-05-20";
/** From here the labels were printed in order of recordedBy then field number (OBP-Server e92ca84). */
export const SORTED_FROM = "2025-09-26";

export function layoutFor(madeAt: string | null): Layout {
  return madeAt !== null && madeAt < SIX_FIELDS_FROM ? "location_with_coordinates" : "six_fields";
}

export interface TaskOptions {
  excludeOutput: boolean;
  ignoreDateLabelPrint: boolean;
}

/** Each label task's options by tag, from a mongoexport of old Beeline's tasks (one JSON object per line). */
export function readTaskOptions(jsonl: string): Map<string, TaskOptions> {
  const byTag = new Map<string, TaskOptions>();
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    const task = JSON.parse(line) as { tag?: string; subtasks?: { type: string; excludeOutput?: boolean; ignoreDateLabelPrint?: boolean }[] };
    const sub = task.subtasks?.find((s) => s.type === "labels");
    if (task.tag && sub) byTag.set(task.tag, { excludeOutput: !!sub.excludeOutput, ignoreDateLabelPrint: !!sub.ignoreDateLabelPrint });
  }
  return byTag;
}

/**
 * What a sheet is, decided from every name its bytes were seen under: the ordinary `labels_<tag>` name wins over a
 * staff copy's, and over a name that carries no tag at all. A sheet seen under the ordinary name takes it as its file name.
 */
export function classifySheet(
  names: string[],
  tasks: Map<string, TaskOptions>,
): { fileName: string; madeAt: string; kind: SheetKind; layout: Layout } {
  const parsed = names.map((fileName) => ({ fileName, name: parseSheetName(fileName) }));
  const exact = parsed.find((p) => p.name.tag !== null && p.name.prefix !== "other" && /^labels_/.test(p.fileName));
  const chosen = exact ?? parsed.find((p) => p.name.tag !== null && p.name.prefix !== "other") ?? parsed.find((p) => p.name.tag !== null) ?? parsed[0]!;
  return {
    fileName: chosen.fileName,
    madeAt: chosen.name.madeAt ?? "",
    kind: kindFor(chosen.name, tasks),
    layout: layoutFor(chosen.name.madeAt),
  };
}

/** The tasks collection starts on this day (OBP-Server f5364a0, 2026-02-05): a sheet made from then on has a task, or something is missing. */
export const TASKS_FROM = "2026-02-05T00:15:00";

/** A sheet made when tasks were recorded, whose task is not in the tasks we were given (or none were). */
export function taskMissing(name: SheetName, tasks: Map<string, TaskOptions>): boolean {
  return name.prefix !== "other" && name.madeAt !== null && name.madeAt >= TASKS_FROM && !(name.tag !== null && tasks.has(name.tag));
}

export function kindFor(name: SheetName, tasks: Map<string, TaskOptions>): SheetKind {
  const options = name.tag ? tasks.get(name.tag) : undefined;
  if (options?.excludeOutput) return "uploaded";
  // A warnings sheet repeats labels, whatever its task regenerates, so the name is looked at before ignoreDateLabelPrint
  if (name.prefix === "warnings") return "warnings";
  // Made by a task that pulled observations first: its numbers were often never kept, so it is not linked (GitHub #593)
  if (name.pulled) return "pulled";
  if (options?.ignoreDateLabelPrint) return "regenerated";
  // Not silently `labels`: the task that would say what it was is missing (the extraction reports these)
  if (taskMissing(name, tasks)) return "unknown";
  if (name.prefix === "labels") return "labels";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Checking a sheet against the order old Beeline wrote it in

export interface OrderReport {
  /** Cells that do not follow the labels before them. */
  problems: string[];
}

const numeric = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);

/**
 * From 2025-05-20 old Beeline left one blank cell where the collector changed,
 * and from 2025-09-26 it sorted the labels by recordedBy, then by field number.
 * So along the sheet (one run of consecutive cells, across page ends): the
 * collector line is the same, the numbers do not fall, and a gap of exactly one
 * cell is where the collector changes. A sheet that breaks this was probably
 * misread. (The blank is inserted where the printed collector line changes, not where the recorded collector does:
 * OBP-Server LabelsSubtaskHandler.js `#partitionLabels` compares `label.name`, which is the line as printed, so two
 * collectors who print alike have no blank between them, and one there is a misread.) `checkBlanks` and `checkNumbers` are false for sheets made before
 * those dates (and `checkNumbers` for sheets made from an uploaded file, whose
 * numbers are the uploader's own).
 */
export function checkOrder(labels: PlacedLabel[], { checkBlanks, checkNumbers }: { checkBlanks: boolean; checkNumbers: boolean }): OrderReport {
  const problems: string[] = [];
  let previous: PlacedLabel | null = null;
  let previousAt = 0;
  for (const label of labels) {
    const at = label.page * SHEET_CELLS + label.cell;
    if (previous) {
      const gap = at - previousAt - 1;
      const where = `page ${label.page + 1} cell ${label.cell}`;
      if (checkBlanks) {
        if (gap > 1) problems.push(`${where}: ${gap} empty cells in a row`);
        else if (gap === 1 && previous.collector_text === label.collector_text) {
          problems.push(`${where}: blank cell inside one collector's labels`);
        } else if (gap === 0 && previous.collector_text !== label.collector_text) {
          problems.push(`${where}: collector changes with no blank cell`);
        }
      }
      if (checkNumbers && gap === 0) {
        const a = numeric(previous.number_text);
        const b = numeric(label.number_text);
        if (Number.isNaN(a) || Number.isNaN(b)) problems.push(`${where}: number is not digits`);
        else if (b < a) problems.push(`${where}: number ${b} after ${a}`);
      }
    }
    previous = label;
    previousAt = at;
  }
  return { problems };
}

// ---------------------------------------------------------------------------
// Reading files

export interface SheetSource {
  /** The PDF's file name (inside the zip, when zipped). */
  fileName: string;
  /** The zip it was found in, if any. */
  container: string | null;
  /** The command-line argument (file or folder) it was found under. */
  input: string;
  /** Reads the PDF's bytes; kept lazy so a long list of sheets is never all in memory at once. */
  load: () => Promise<Buffer>;
}

export interface SheetResult {
  fileName: string;
  container: string | null;
  sha256: string;
  driveFileId: string;
  madeAt: string;
  kind: SheetKind;
  layout: Layout;
  pages: number;
  labels: PlacedLabel[];
  /** blank: a page known to be empty (a tiny file with no text at all); empty: no labels read from a file that is not provably blank. */
  status: "ok" | "blank" | "empty" | "failed";
  problems: string[];
  /** Other names the same bytes were found under. */
  alsoSeenAs: string[];
  /** Every PDF name the bytes were found under, the first being the one read. */
  names: string[];
  /** What the labels were read as: the layout and time come from the name, so a better name can mean reading again. */
  readAs: { fileName: string; madeAt: string; layout: Layout };
  /** Every command-line argument the same bytes were found under (the server's copy and the drive's, say). */
  foundIn: string[];
}

async function listFiles(path: string): Promise<string[]> {
  const info = await stat(path);
  if (!info.isDirectory()) return [path];
  const out: string[] = [];
  for (const entry of (await readdir(path)).sort()) out.push(...(await listFiles(join(path, entry))));
  return out;
}

export async function openSources(paths: string[]): Promise<SheetSource[]> {
  const sources: SheetSource[] = [];
  for (const p of paths) {
    for (const file of await listFiles(p)) {
      const ext = extname(file).toLowerCase();
      if (ext === ".pdf") {
        sources.push({ fileName: basename(file), container: null, input: p, load: () => readFile(file) });
      } else if (ext === ".zip") {
        const { stdout: names } = await run("unzip", ["-Z1", file], { maxBuffer: 1 << 20 });
        for (const name of names.split("\n").filter((n) => n.toLowerCase().endsWith(".pdf"))) {
          sources.push({
            fileName: basename(name),
            container: basename(file),
            input: p,
            load: async () => (await run("unzip", ["-p", file, name], { encoding: "buffer", maxBuffer: 1 << 30 })).stdout,
          });
        }
      }
    }
  }
  return sources;
}

async function bboxOf(pdf: Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "old-label-sheet-"));
  try {
    const file = join(dir, "sheet.pdf");
    await writeFile(file, pdf);
    const { stdout } = await run("pdftotext", ["-bbox-layout", file, "-"], { maxBuffer: 1 << 30 });
    return stdout;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The empty A4 pages old Beeline saved are 582 and 583 bytes. */
export const BLANK_PDF_BYTES = 1024;

const DATE_LINE = /^\d{1,2}\.[IVX]*(-\d{1,2}\.[IVX]*)?\d{4}-\S*$/;

export interface Context {
  tasks: Map<string, TaskOptions>;
  /** Drive ids by name, for each input folder that was downloaded from Drive. */
  driveIds: Map<string, Map<string, string>>;
}

/**
 * What is wrong with the labels read from one sheet, given what the sheet is: their order, and the shape of each label.
 * Judged per label, not by how many of the sheet's are wrong. Works on the labels alone, so a reclassified extraction
 * can be checked again for its new kind without reading the PDF.
 */
export function labelProblems(labels: PlacedLabel[], kind: SheetKind, layout: Layout, madeAt: string): string[] {
  if (labels.length === 0) return [];
  const problems = checkOrder(labels, { checkBlanks: madeAt >= PARTITIONED_FROM, checkNumbers: madeAt >= SORTED_FROM && kind !== "uploaded" }).problems;
  // A location that wraps past its box spills into the coordinates or the date band: the coordinates are then not found
  // where they belong, or the date line holds more than a date
  const withCoordinates = labels.filter((l) => l.coordinates_text !== "").length;
  if (layout === "six_fields" && withCoordinates < labels.length) {
    problems.push(`${labels.length - withCoordinates} of ${labels.length} labels have no coordinates box (a location that wrapped past its box?)`);
  }
  if (layout === "location_with_coordinates" && withCoordinates > 0) {
    problems.push(`old layout, but ${withCoordinates} labels have a coordinates box`);
  }
  if (kind !== "uploaded") {
    const badDate = labels.filter((l) => !DATE_LINE.test(l.date_text)).length;
    if (badDate > 0) problems.push(`${badDate} labels have a date line that is not a date (a location that wrapped into it?)`);
  }
  const noDate = labels.filter((l) => l.date_text === "" || l.number_text === "").length;
  if (noDate > 0) problems.push(`${noDate} labels lack a date line or a number`);
  return problems;
}

/** The problems as the sheets file holds them: the first few, and how many there were. */
export const formatProblems = (problems: string[]) => problems.slice(0, 5).join("; ") + (problems.length > 5 ? `; … ${problems.length} in all` : "");

/** A sheet whose PDF could not even be opened (a damaged zip, a file that vanished). It has no bytes to hash, so its key is made from where it was. */
export function unreadableSheet(source: SheetSource, tasks: Map<string, TaskOptions>, error: unknown): SheetResult {
  const c = classifySheet([source.fileName], tasks);
  return {
    fileName: source.fileName,
    container: source.container,
    sha256: createHash("sha256").update(`unreadable:${source.input}:${source.container ?? ""}:${source.fileName}`).digest("hex"),
    driveFileId: "",
    madeAt: c.madeAt,
    kind: c.kind,
    layout: c.layout,
    pages: 0,
    labels: [],
    status: "failed",
    problems: [`could not be read: ${(error as Error).message.split("\n")[0]}`],
    alsoSeenAs: [],
    names: [source.fileName],
    readAs: { fileName: source.fileName, madeAt: c.madeAt, layout: c.layout },
    foundIn: [source.input],
  };
}

export async function readSheet(source: SheetSource, context: Context): Promise<SheetResult> {
  const bytes = await source.load();
  const name = parseSheetName(source.fileName);
  const first = classifySheet([source.fileName], context.tasks);
  const madeAt = first.madeAt;
  const layout = first.layout;
  const result: SheetResult = {
    fileName: source.fileName,
    container: source.container,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    driveFileId: context.driveIds.get(source.input)?.get(source.fileName) ?? "",
    madeAt,
    kind: first.kind,
    layout,
    pages: 0,
    labels: [],
    status: "ok",
    problems: [],
    alsoSeenAs: [],
    names: [source.fileName],
    readAs: { fileName: source.fileName, madeAt, layout },
    foundIn: [source.input],
  };
  if (name.tag === null || madeAt === "") {
    result.status = "failed";
    result.problems.push("no time in its name, so its layout and kind cannot be told");
    return result;
  }
  let pages: Word[][];
  try {
    pages = parseBboxPages(await bboxOf(bytes));
  } catch (e) {
    result.status = "failed";
    result.problems.push(`pdftotext failed: ${(e as Error).message.split("\n")[0]}`);
    return result;
  }
  result.pages = pages.length;
  pages.forEach((words, i) => result.labels.push(...readPage(words, layout, i)));
  if (result.labels.length === 0) {
    // A page with no text at all in a file of a few hundred bytes is an empty A4 page (old Beeline made one when a run had
    // no labels); an empty read of anything else may be a failed one, and is not loaded
    result.status = pages.every((words) => words.length === 0) && bytes.length <= BLANK_PDF_BYTES ? "blank" : "empty";
    return result;
  }
  result.problems.push(...labelProblems(result.labels, result.kind, layout, madeAt));
  return result;
}

// ---------------------------------------------------------------------------
// CSV

export function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export const LABEL_COLUMNS = [
  "source_file",
  "source_container",
  "source_sha256",
  "drive_file_id",
  "made_at",
  "kind",
  "layout",
  "page",
  "cell",
  "location_text",
  "coordinates_text",
  "date_text",
  "collector_text",
  "method_text",
  "number_text",
  "extraction_id",
] as const;

export function labelRow(sheet: SheetResult, l: PlacedLabel, extractionId: string): string {
  return [
    sheet.fileName,
    sheet.container ?? "",
    sheet.sha256,
    sheet.driveFileId,
    sheet.madeAt,
    sheet.kind,
    sheet.layout,
    String(l.page + 1),
    String(l.cell),
    l.location_text,
    l.coordinates_text,
    l.date_text,
    l.collector_text,
    l.method_text,
    l.number_text,
    extractionId,
  ]
    .map(csvField)
    .join(",");
}

export const SHEET_COLUMNS = [
  "source_file",
  "source_container",
  "source_sha256",
  "drive_file_id",
  "made_at",
  "kind",
  "layout",
  "status",
  "pages",
  "labels",
  "problems",
  "also_seen_as",
  "found_in",
  "extraction_id",
] as const;

export function sheetRow(s: SheetResult, extractionId: string): string {
  return [
    s.fileName,
    s.container ?? "",
    s.sha256,
    s.driveFileId,
    s.madeAt,
    s.kind,
    s.layout,
    s.status,
    String(s.pages),
    String(s.labels.length),
    formatProblems(s.problems),
    s.alsoSeenAs.join("; "),
    s.foundIn.join("; "),
    extractionId,
  ]
    .map(csvField)
    .join(",");
}

// ---------------------------------------------------------------------------
// Reclassifying an extraction already made

/** Reads CSV text into rows of fields (quotes, doubled quotes and line breaks inside quotes). */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Decides every sheet's name, time, kind and layout again from all the names it was seen under (classifySheet), in an
 * extraction's two CSVs, so that a change to how sheets are named needs no reading of the PDFs. The labels' own
 * columns for those four are rewritten to match. Returns the sheets that changed.
 */
export function reclassifyExtraction(
  sheetsCsv: string,
  labelsCsv: string,
  tasks: Map<string, TaskOptions>,
): { sheets: string; labels: string; changed: { from: string; to: string; kind: string }[] } {
  const sheetRows = parseCsvRows(sheetsCsv).filter((r) => r.length > 1);
  const head = sheetRows[0]!;
  const labelRowsIn = parseCsvRows(labelsCsv).filter((r) => r.length > 1);
  // An extraction made before the id was written gets one now, the same in both files. An id in only one of them means an
  // earlier run stopped half-way through, and adding another would hide it
  const labelHead = labelRowsIn[0]!;
  if (head.includes("extraction_id") !== labelHead.includes("extraction_id")) {
    throw new Error(
      `extraction_id is in the header of only one of the two files (${head.includes("extraction_id") ? "the sheets file" : "the labels file"}): an earlier run stopped half-way. ` +
        `Restore both files from their copies or from Drive and run this again, or extract again from the PDFs`,
    );
  }
  if (!head.includes("extraction_id")) {
    const id = `reclassified-${new Date().toISOString().slice(0, 19)}Z-${randomBytes(4).toString("hex")}`;
    head.push("extraction_id");
    for (const r of sheetRows.slice(1)) r.push(id);
    labelRowsIn[0]!.push("extraction_id");
    for (const r of labelRowsIn.slice(1)) r.push(id);
  }
  const col = (name: string) => head.indexOf(name);
  const [cFile, cSha, cMade, cKind, cLayout, cAlso] = ["source_file", "source_sha256", "made_at", "kind", "layout", "also_seen_as"].map(col) as [number, number, number, number, number, number];
  const bySha = new Map<string, { fileName: string; madeAt: string; kind: string; layout: string }>();
  const changed: { from: string; to: string; kind: string }[] = [];
  for (const r of sheetRows.slice(1)) {
    const names = [r[cFile]!, ...r[cAlso]!.split("; ")].filter((n) => n.toLowerCase().endsWith(".pdf"));
    const c = classifySheet(names, tasks);
    if (c.layout !== r[cLayout]) throw new Error(`${r[cFile]}: the layout would change from ${r[cLayout]} to ${c.layout}; read the PDF again`);
    if (c.fileName !== r[cFile] || c.kind !== r[cKind] || (c.madeAt !== "" && c.madeAt !== r[cMade])) {
      changed.push({ from: r[cFile]!, to: c.fileName, kind: c.kind });
      if (c.fileName !== r[cFile] && !r[cAlso]!.split("; ").includes(r[cFile]!)) r[cAlso] = [r[cAlso]!, r[cFile]!].filter((x) => x !== "").join("; ");
      r[cFile] = c.fileName;
      r[cKind] = c.kind;
      if (c.madeAt !== "") r[cMade] = c.madeAt;
    }
    bySha.set(r[cSha]!, { fileName: r[cFile]!, madeAt: r[cMade]!, kind: r[cKind]!, layout: r[cLayout]! });
  }
  const labelRows = labelRowsIn;
  const lh = labelRows[0]!;
  const [lFile, lSha, lMade, lKind, lPage, lCell] = ["source_file", "source_sha256", "made_at", "kind", "page", "cell"].map((n) => lh.indexOf(n)) as [number, number, number, number, number, number];
  const labelsOf = new Map<string, PlacedLabel[]>();
  const lcol = (n: string) => lh.indexOf(n);
  for (const r of labelRows.slice(1)) {
    const sheet = bySha.get(r[lSha]!);
    if (sheet) {
      r[lFile] = sheet.fileName;
      r[lMade] = sheet.madeAt;
      r[lKind] = sheet.kind;
      const list = labelsOf.get(r[lSha]!) ?? [];
      list.push({
        page: Number(r[lPage]) - 1,
        cell: Number(r[lCell]),
        location_text: r[lcol("location_text")] ?? "",
        coordinates_text: r[lcol("coordinates_text")] ?? "",
        date_text: r[lcol("date_text")] ?? "",
        collector_text: r[lcol("collector_text")] ?? "",
        method_text: r[lcol("method_text")] ?? "",
        number_text: r[lcol("number_text")] ?? "",
      });
      labelsOf.set(r[lSha]!, list);
    }
  }
  // What a sheet's labels are checked against depends on its kind and time, so a changed kind needs the check again
  const [cStatus, cProblems] = [col("status"), col("problems")] as [number, number];
  for (const r of sheetRows.slice(1)) {
    if (r[cStatus] !== "ok") continue;
    r[cProblems] = formatProblems(labelProblems(labelsOf.get(r[cSha]!) ?? [], r[cKind] as SheetKind, r[cLayout] as Layout, r[cMade]!));
  }
  const ids = new Set([...sheetRows.slice(1).map((r) => r[head.indexOf("extraction_id")]), ...labelRows.slice(1).map((r) => r[lh.indexOf("extraction_id")])]);
  if (ids.size > 1) throw new Error(`the two files hold different extraction ids (${[...ids].join(", ")}); they are not one extraction`);
  const write = (rows: string[][]) => rows.map((r) => r.map(csvField).join(",")).join("\n") + "\n";
  return { sheets: write(sheetRows), labels: write(labelRows), changed };
}

// ---------------------------------------------------------------------------
// Command line

function parseArgs(argv: string[]) {
  const inputs: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--")) flags.set(arg.slice(2), argv[++i] ?? "");
    else inputs.push(arg);
  }
  return { inputs, flags };
}

async function writeLines(path: string, lines: Iterable<string>): Promise<void> {
  const stream = createWriteStream(path);
  for (const line of lines) {
    if (!stream.write(line + "\n")) await once(stream, "drain");
  }
  stream.end();
  await once(stream, "finish");
}

async function main(): Promise<void> {
  if (process.argv[2] === "--reclassify") {
    // pnpm old-labels:extract --reclassify <labels.csv> <labels.sheets.csv> --tasks tasks.jsonl
    const [, , , labelsPath, sheetsPath] = process.argv;
    const tasksAt = process.argv.indexOf("--tasks");
    if (!labelsPath || !sheetsPath || tasksAt < 0) {
      console.error("usage: pnpm old-labels:extract --reclassify <labels.csv> <labels.sheets.csv> --tasks tasks.jsonl");
      process.exit(2);
    }
    const tasks = readTaskOptions(await readFile(process.argv[tasksAt + 1]!, "utf8"));
    const r = reclassifyExtraction(await readFile(sheetsPath, "utf8"), await readFile(labelsPath, "utf8"), tasks);
    // Both files or neither: write each beside its own, then rename, so that a failure leaves the originals as they were
    await writeFile(`${sheetsPath}.new`, r.sheets);
    await writeFile(`${labelsPath}.new`, r.labels);
    await rename(`${sheetsPath}.new`, sheetsPath);
    await rename(`${labelsPath}.new`, labelsPath);
    for (const c of r.changed) console.error(`${c.from} -> ${c.to} (${c.kind})`);
    console.error(`${r.changed.length} sheets changed`);
    return;
  }
  const { inputs, flags } = parseArgs(process.argv.slice(2));
  const out = flags.get("out");
  if (inputs.length === 0 || !out) {
    console.error("usage: pnpm old-labels:extract <pdf|zip|folder>… --out labels.csv [--tasks tasks.jsonl] [--drive-ids drive-files.json] [--sheets sheets.csv]");
    process.exit(2);
  }
  const tasks = flags.has("tasks") ? readTaskOptions(await readFile(flags.get("tasks")!, "utf8")) : new Map<string, TaskOptions>();
  // A Drive id belongs to the bytes Drive holds, so it goes only to a sheet read from the folder that was downloaded from
  // Drive (the one with its drive-files.json), never to a server copy that merely has the same name. A copy with the same
  // bytes is the same sheet, and takes the id when the two are joined by their SHA-256.
  const driveIds = new Map<string, Map<string, string>>();
  const readIds = async (file: string, input: string) => {
    const names = driveIds.get(input) ?? new Map<string, string>();
    for (const entry of JSON.parse(await readFile(file, "utf8")) as { id: string; name: string }[]) names.set(entry.name, entry.id);
    driveIds.set(input, names);
  };
  for (const input of inputs) {
    const guess = join(input, "drive-files.json");
    if (existsSync(guess)) await readIds(guess, input);
    else if (flags.get("drive-ids")) await readIds(flags.get("drive-ids")!, input);
  }

  const sources = await openSources(inputs);
  const seen = new Map<string, SheetResult>();
  const sourcesByName = new Map<string, Map<string, SheetSource>>();
  const sheets: SheetResult[] = [];
  // pdftotext takes the time (seconds a sheet), so read a few at once; the results are used in the order given
  const workers = Number(flags.get("workers") ?? 3);
  const pending = sources.map((source) => ({ source, result: null as Promise<SheetResult> | null }));
  let next = 0;
  const start = () => {
    while (next < pending.length && next < done + workers) {
      const item = pending[next++]!;
      // A read that throws is that sheet's failure, not the run's: the handler is attached now, not when the loop reaches it
      item.result = readSheet(item.source, { tasks, driveIds }).catch((e) => unreadableSheet(item.source, tasks, e));
    }
  };
  let done = 0;
  start();
  for (const item of pending) {
    const sheet = await item.result!;
    done++;
    item.result = null;
    const source = item.source;
    start();
    const named = sourcesByName.get(sheet.sha256) ?? new Map<string, SheetSource>();
    if (!named.has(source.fileName)) named.set(source.fileName, source);
    sourcesByName.set(sheet.sha256, named);
    const earlier = seen.get(sheet.sha256);
    if (earlier) {
      // The same file found again (in the drive and on the server, or copied): it loads once
      earlier.alsoSeenAs.push(source.fileName);
      if (!earlier.names.includes(source.fileName)) earlier.names.push(source.fileName);
      Object.assign(earlier, classifySheet(earlier.names, tasks));
      if (!earlier.foundIn.includes(source.input)) earlier.foundIn.push(source.input);
      if (!earlier.driveFileId && sheet.driveFileId) earlier.driveFileId = sheet.driveFileId;
      continue;
    }
    seen.set(sheet.sha256, sheet);
    sheets.push(sheet);
  }
  // A better name found for the same bytes can change the layout or the time the sheet is read by: read it again under that name
  for (let i = 0; i < sheets.length; i++) {
    const sheet = sheets[i]!;
    if (sheet.madeAt === sheet.readAs.madeAt && sheet.layout === sheet.readAs.layout) continue;
    const better = sourcesByName.get(sheet.sha256)?.get(sheet.fileName);
    if (!better) throw new Error(`${sheet.fileName}: no source to read again`);
    const again = await readSheet(better, { tasks, driveIds }).catch((e) => unreadableSheet(better, tasks, e));
    again.names = sheet.names;
    again.alsoSeenAs = sheet.alsoSeenAs;
    again.foundIn = sheet.foundIn;
    if (!again.driveFileId) again.driveFileId = sheet.driveFileId;
    Object.assign(again, classifySheet(again.names, tasks));
    sheets[i] = again;
  }
  sheets.sort((a, b) => a.madeAt.localeCompare(b.madeAt) || a.fileName.localeCompare(b.fileName));
  // One id for both files, so that a labels file is never loaded with a sheets file from another extraction
  const extractionId = `${new Date().toISOString().slice(0, 19)}Z-${randomBytes(4).toString("hex")}`;
  const rows = function* () {
    yield LABEL_COLUMNS.join(",");
    for (const s of sheets) for (const l of s.labels) yield labelRow(s, l, extractionId);
  };
  const sheetsPath = flags.get("sheets") ?? out.replace(/\.csv$/, "") + ".sheets.csv";
  await writeLines(`${out}.new`, rows());
  await writeLines(`${sheetsPath}.new`, [SHEET_COLUMNS.join(","), ...sheets.map((s) => sheetRow(s, extractionId))]);
  await rename(`${out}.new`, out);
  await rename(`${sheetsPath}.new`, sheetsPath);

  const count = (f: (s: SheetResult) => boolean) => sheets.filter(f).length;
  const noTask = sheets.filter((s) => s.names.some((n) => taskMissing(parseSheetName(n), tasks)));
  if (noTask.length > 0) {
    console.error(
      `${noTask.length} sheets were made after the tasks collection began (${TASKS_FROM}) and have no task in the tasks file (${flags.has("tasks") ? "not in it" : "no --tasks given"}); they are kind unknown:\n` +
        noTask.map((s) => `  ${s.fileName}`).join("\n"),
    );
  }
  console.error(
    `${sources.length} PDFs read, ${sheets.length} distinct sheets, ${sheets.reduce((n, s) => n + s.labels.length, 0)} labels → ${out}\n` +
      `  blank ${count((s) => s.status === "blank")}, empty ${count((s) => s.status === "empty")}, failed ${count((s) => s.status === "failed")}, ` +
      `with order or shape problems ${count((s) => s.problems.length > 0 && s.status === "ok")} (see ${sheetsPath})`,
  );
}

if (process.argv[1] && basename(process.argv[1]) === "old-label-sheets.ts") {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
