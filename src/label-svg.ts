import { readFile } from "node:fs/promises";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, type PDFFont } from "pdf-lib";

type FontkitFont = ReturnType<typeof fontkit.create>;
import { FONT_PATH, LABEL_SIZE, layoutLabel, type LabelLayout, type LabelTexts } from "./label-pdf.js";

/**
 * Draws one label as an inline SVG, for the specimen page: the label as it
 * printed, from the same six strings the PDF was made from.
 *
 * The layout is label-pdf.ts's `layoutLabel`, computed once and drawn here
 * as it is on paper: shrink-to-fit sizes, wrapped lines and positions from
 * pdf-lib, the DataMatrix as the same rectangles. The text is not SVG
 * `<text>`, whose line breaks and metrics a browser would choose for itself;
 * each glyph is a path outline from the same Oxygen Mono file, advanced by
 * the same widths pdf-lib measures with. So the picture cannot break a line
 * where the paper does not.
 *
 * Nothing is stored: a label draws in well under a millisecond once the
 * font is loaded, which happens once per process.
 */

interface PathCommand {
  command: string;
  args: number[];
}

interface Loaded {
  measure: PDFFont;
  font: FontkitFont;
}

let loaded: Promise<Loaded> | undefined;

function loadFont(): Promise<Loaded> {
  if (loaded === undefined) {
    const loading = (async () => {
      const bytes = await readFile(FONT_PATH);
      const doc = await PDFDocument.create({ updateMetadata: false });
      doc.registerFontkit(fontkit);
      const measure = await doc.embedFont(bytes, { subset: false });
      return { measure, font: fontkit.create(bytes) };
    })();
    // A failed load is not remembered, so the next page tries again.
    loading.catch(() => {
      if (loaded === loading) loaded = undefined;
    });
    loaded = loading;
  }
  return loaded;
}

const round = (n: number, places = 3): string => String(Math.round(n * 10 ** places) / 10 ** places);

/** A glyph's outline as SVG path data in font units, y up, moved right by `dx`. */
function glyphPath(commands: PathCommand[], dx: number): string {
  let d = "";
  for (const { command, args } of commands) {
    const letter = { moveTo: "M", lineTo: "L", quadraticCurveTo: "Q", bezierCurveTo: "C", closePath: "Z" }[command];
    if (letter === undefined) continue;
    d += letter + args.map((v, i) => round(i % 2 === 0 ? v + dx : v, 2)).join(" ");
  }
  return d;
}

const escapeAttribute = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The SVG for a layout, in points with y running down from the label's top edge. */
export function drawLabelSvg(layout: LabelLayout, font: FontkitFont, ariaLabel: string): string {
  const { width, height } = LABEL_SIZE;
  const parts: string[] = [];
  for (const t of layout.texts) {
    const scale = t.fontSize / font.unitsPerEm;
    t.lines.forEach((line, i) => {
      let d = "";
      let advance = 0;
      for (const glyph of font.layout(line).glyphs) {
        d += glyphPath((glyph.path as unknown as { commands: PathCommand[] }).commands, advance);
        advance += glyph.advanceWidth;
      }
      if (d === "") return;
      // pdf-lib turns the text by `rotation` about its start and steps each
      // line down by the line height; SVG's y runs the other way.
      parts.push(
        `<path transform="translate(${round(t.x)} ${round(height - t.y)}) rotate(${-t.rotation}) translate(0 ${round(i * t.lineHeight)}) scale(${round(scale, 6)} ${round(-scale, 6)})" d="${d}"/>`,
      );
    });
  }
  const modules = layout.matrix
    .map((r) => `M${round(r.x)} ${round(height - r.y - r.height)}h${round(r.width)}v${round(r.height)}h${round(-r.width)}z`)
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" class="label-image" viewBox="0 0 ${round(width)} ${round(height)}" role="img" aria-label="${escapeAttribute(ariaLabel)}">` +
    `<g fill="#000">${parts.join("")}<path d="${modules}"/></g></svg>`
  );
}

/** The label drawn as an SVG string; `ariaLabel` is the text a screen reader gets. */
export async function renderLabelSvg(row: LabelTexts, ariaLabel: string): Promise<string> {
  const { measure, font } = await loadFont();
  return drawLabelSvg(layoutLabel(measure, row), font, ariaLabel);
}

/** The layout the SVG is drawn from, for tests that compare it with the PDF's. */
export async function layoutForSvg(row: LabelTexts): Promise<LabelLayout> {
  return layoutLabel((await loadFont()).measure, row);
}

/** The six texts in the order the label reads: place, coordinates, date, collector, method, number. */
export function labelTextsInOrder(t: LabelTexts): string[] {
  return [t.location_text, t.coordinates_text, t.date_text, t.collector_text, t.method_text, t.number_text];
}
