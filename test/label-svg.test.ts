import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument } from "pdf-lib";
import { FONT_PATH, layoutLabel, renderLabelsPdf, sha256, type LabelRow } from "../src/label-pdf.js";
import { layoutForSvg, renderLabelSvg } from "../src/label-svg.js";

// Fictional people, the shapes real labels have (src/label-text.ts).
const ordinary = {
  location_text: "USA:OR:BentonCo Corvallis",
  coordinates_text: "44.565 -123.262 72m",
  date_text: "14.VII2026-1.1",
  collector_text: "A.Adams",
  method_text: "net",
  number_text: "26000001",
};
const crowded = {
  location_text: "USA:OR:HoodRiverCo Mount Hood National Forest Lost Lake Campground Road 1810",
  coordinates_text: "45.495 -121.822 1000m",
  date_text: "14.VII2026-21.VIII2026-3.2",
  collector_text: "A.Adams,B.Birch,C.Cedar-Oakes",
  method_text: "trap",
  number_text: "26000002",
};

async function pdfFont() {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.registerFontkit(fontkit);
  return doc.embedFont(await readFile(FONT_PATH), { subset: true });
}

describe("the label drawn as SVG", () => {
  it("lays out as the PDF does: the same sizes, lines, positions and modules", async () => {
    const font = await pdfFont();
    for (const row of [ordinary, crowded]) {
      const forPdf = layoutLabel(font, row);
      const forSvg = await layoutForSvg(row);
      expect(forSvg).toEqual(forPdf);
    }
    // And shrink-to-fit did something on the crowded one, so the comparison means something.
    const shrunk = (await layoutForSvg(crowded)).texts.find((t) => t.box === "collector")!;
    expect(shrunk.fontSize).toBeLessThan(5);
    expect(shrunk.lines.join(" ")).toBe(crowded.collector_text);
  });

  it("takes its origin on a sheet only as an offset, so the PDF's sums are the label's own plus the cell's", async () => {
    const font = await pdfFont();
    const alone = layoutLabel(font, ordinary);
    const placed = layoutLabel(font, ordinary, { x: 100, y: 200 });
    expect(placed.texts[0]!.x).toBeCloseTo(alone.texts[0]!.x + 100, 9);
    expect(placed.matrix[0]!.y).toBeCloseTo(alone.matrix[0]!.y + 200, 9);
  });

  it("draws glyph outlines and the matrix, never SVG text, with a label for screen readers", async () => {
    const svg = await renderLabelSvg(crowded, 'Label "one" & <two>');
    expect(svg).toMatch(/^<svg [^>]*role="img"/);
    expect(svg).toContain('aria-label="Label &quot;one&quot; &amp; &lt;two&gt;"');
    expect(svg).not.toContain("<text");
    expect(svg).toContain('viewBox="0 0 47.952 22.392"');
    // Six texts, the long ones in more than one line, and the matrix.
    expect((svg.match(/<path transform=/g) ?? []).length).toBeGreaterThanOrEqual(7);
  });

  it("leaves the PDF's bytes as they were", async () => {
    const rows: LabelRow[] = [
      { sheet: 1, cell: 0, ...ordinary },
      { sheet: 1, cell: 1, ...crowded },
    ];
    const bytes = await renderLabelsPdf(rows, { preparedAt: new Date("2026-09-21T16:00:00Z") });
    // Hash taken before label-pdf.ts was split into a layout and two back ends.
    expect(sha256(bytes)).toBe("2c8b8613adb1e1fd9b5de6e610edfe351a0da9c05e600b316a588d2ba48902a6");
  });
});
