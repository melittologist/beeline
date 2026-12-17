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
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
export type SheetKind = "labels" | "warnings" | "regenerated" | "uploaded" | "unknown";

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
    labels.push({
      page,
      cell,
      location_text: location.join(" "),
      coordinates_text: coordinates,
      date_text: date.join(" "),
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
  tag: string | null;
  madeAt: string | null;
}

export function parseSheetName(fileName: string): SheetName {
  // The drive's copies sometimes carry words before the name (FINAL_labels_…, April 28_NM_Bee_Hunt_labels_…): the tag still gives the date
  const m = /labels_(warnings_|OBA_MM_WaBA_)?(\d{4}-\d{1,2}-\d{1,2}T\d{1,2}\.\d{1,2}\.\d{1,2})/.exec(fileName);
  if (!m) return { prefix: "other", tag: null, madeAt: null };
  const tag = m[2]!;
  const [date = "", time = ""] = tag.split("T");
  const [y = 0, mo = 0, d = 0] = date.split("-").map(Number);
  const [h = 0, mi = 0, s = 0] = time.split(".").map(Number);
  const two = (n: number) => String(n).padStart(2, "0");
  const plain = m.index === 0;
  return {
    prefix: !plain || (m[1] && m[1] !== "warnings_") ? "other" : m[1] ? "warnings" : "labels",
    tag,
    madeAt: `${y}-${two(mo)}-${two(d)}T${two(h)}:${two(mi)}:${two(s)}`,
  };
}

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

export function kindFor(name: SheetName, tasks: Map<string, TaskOptions>): SheetKind {
  const options = name.tag ? tasks.get(name.tag) : undefined;
  if (options?.excludeOutput) return "uploaded";
  if (options?.ignoreDateLabelPrint) return "regenerated";
  if (name.prefix === "warnings") return "warnings";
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
 * misread. `checkBlanks` and `checkNumbers` are false for sheets made before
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
  status: "ok" | "empty" | "failed";
  problems: string[];
  /** Other names the same bytes were found under. */
  alsoSeenAs: string[];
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

export interface Context {
  tasks: Map<string, TaskOptions>;
  driveIds: Map<string, string>;
}

export async function readSheet(source: SheetSource, context: Context): Promise<SheetResult> {
  const bytes = await source.load();
  const name = parseSheetName(source.fileName);
  const madeAt = name.madeAt ?? "";
  const layout = layoutFor(name.madeAt);
  const result: SheetResult = {
    fileName: source.fileName,
    container: source.container,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    driveFileId: context.driveIds.get(source.fileName) ?? "",
    madeAt,
    kind: kindFor(name, context.tasks),
    layout,
    pages: 0,
    labels: [],
    status: "ok",
    problems: [],
    alsoSeenAs: [],
    foundIn: [source.input],
  };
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
    result.status = "empty";
    return result;
  }
  result.problems.push(
    ...checkOrder(result.labels, {
      checkBlanks: madeAt >= PARTITIONED_FROM,
      checkNumbers: madeAt >= SORTED_FROM && result.kind !== "uploaded",
    }).problems,
  );
  // A sheet in the six-field layout should show coordinates on its labels, and an older one should not
  const withCoordinates = result.labels.filter((l) => l.coordinates_text !== "").length;
  if (layout === "six_fields" && withCoordinates < result.labels.length * 0.9) {
    result.problems.push(`six-field layout, but ${result.labels.length - withCoordinates} of ${result.labels.length} labels have no coordinates box`);
  }
  if (layout === "location_with_coordinates" && withCoordinates > 0) {
    result.problems.push(`old layout, but ${withCoordinates} labels have a coordinates box`);
  }
  const noDate = result.labels.filter((l) => l.date_text === "" || l.number_text === "").length;
  if (noDate > 0) result.problems.push(`${noDate} labels lack a date line or a number`);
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
] as const;

export function labelRow(sheet: SheetResult, l: PlacedLabel): string {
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
] as const;

export function sheetRow(s: SheetResult): string {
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
    s.problems.slice(0, 5).join("; ") + (s.problems.length > 5 ? `; … ${s.problems.length} in all` : ""),
    s.alsoSeenAs.join("; "),
    s.foundIn.join("; "),
  ]
    .map(csvField)
    .join(",");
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
  const { inputs, flags } = parseArgs(process.argv.slice(2));
  const out = flags.get("out");
  if (inputs.length === 0 || !out) {
    console.error("usage: pnpm old-labels:extract <pdf|zip|folder>… --out labels.csv [--tasks tasks.jsonl] [--drive-ids drive-files.json] [--sheets sheets.csv]");
    process.exit(2);
  }
  const tasks = flags.has("tasks") ? readTaskOptions(await readFile(flags.get("tasks")!, "utf8")) : new Map<string, TaskOptions>();
  const driveIds = new Map<string, string>();
  const idFiles = [flags.get("drive-ids")].filter((f): f is string => !!f);
  for (const input of inputs) {
    const guess = join(input, "drive-files.json");
    if (existsSync(guess)) idFiles.push(guess);
  }
  for (const f of idFiles) {
    for (const entry of JSON.parse(await readFile(f, "utf8")) as { id: string; name: string }[]) driveIds.set(entry.name, entry.id);
  }

  const sources = await openSources(inputs);
  const seen = new Map<string, SheetResult>();
  const sheets: SheetResult[] = [];
  // pdftotext takes the time (seconds a sheet), so read a few at once; the results are used in the order given
  const workers = Number(flags.get("workers") ?? 3);
  const pending = sources.map((source) => ({ source, result: null as Promise<SheetResult> | null }));
  let next = 0;
  const start = () => {
    while (next < pending.length && next < done + workers) {
      const item = pending[next++]!;
      item.result = readSheet(item.source, { tasks, driveIds });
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
    const earlier = seen.get(sheet.sha256);
    if (earlier) {
      // The same file found again (in the drive and on the server, or copied): it loads once
      earlier.alsoSeenAs.push(source.container ?? source.fileName);
      if (!earlier.foundIn.includes(source.input)) earlier.foundIn.push(source.input);
      if (!earlier.driveFileId && sheet.driveFileId) earlier.driveFileId = sheet.driveFileId;
      continue;
    }
    seen.set(sheet.sha256, sheet);
    sheets.push(sheet);
  }
  sheets.sort((a, b) => a.madeAt.localeCompare(b.madeAt) || a.fileName.localeCompare(b.fileName));
  const rows = function* () {
    yield LABEL_COLUMNS.join(",");
    for (const s of sheets) for (const l of s.labels) yield labelRow(s, l);
  };
  await writeLines(out, rows());
  const sheetsPath = flags.get("sheets") ?? out.replace(/\.csv$/, "") + ".sheets.csv";
  await writeLines(sheetsPath, [SHEET_COLUMNS.join(","), ...sheets.map(sheetRow)]);

  const count = (f: (s: SheetResult) => boolean) => sheets.filter(f).length;
  console.error(
    `${sources.length} PDFs read, ${sheets.length} distinct sheets, ${sheets.reduce((n, s) => n + s.labels.length, 0)} labels → ${out}\n` +
      `  empty ${count((s) => s.status === "empty")}, failed ${count((s) => s.status === "failed")}, ` +
      `with order or shape problems ${count((s) => s.problems.length > 0 && s.status === "ok")} (see ${sheetsPath})`,
  );
}

if (process.argv[1] && basename(process.argv[1]) === "old-label-sheets.ts") {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
