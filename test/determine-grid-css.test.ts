import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { en } from "../src/app/messages/en.js";

/**
 * The grid's "Identified as" column shrank to nothing in windows under about 1,200px, so the name cell's Add ran into
 * the caste buttons (beeline-t0pk). It is the only column without a width of its own, so the table now says how much
 * room it needs: a browser test would measure it; this holds the sums and the pieces that make it work.
 */
describe("the determinations grid's column widths", async () => {
  const css = await readFile("src/app/static/determine.css", "utf8");
  const rem = (v: string) => Number(v.replace("rem", ""));
  const colWidth = (name: string) => rem(css.match(new RegExp(`col\\.${name} \\{ width: ([\\d.]+rem)`))![1]!);

  it("adds up the fixed columns that --other-columns states", () => {
    const common = colWidth("tick") + colWidth("field-number") + colWidth("sex") + colWidth("saved");
    expect(rem(css.match(/--other-columns: ([\d.]+rem); table-layout/)![1]!)).toBe(common);
    // The batch view adds the position column and the remove tick.
    expect(rem(css.match(/\.batch \{ --other-columns: ([\d.]+rem)/)![1]!)).toBe(common + colWidth("position") + colWidth("tick"));
  });

  it("keeps the name column at 16rem, the picker's own minimum, by a minimum width on the table", () => {
    expect(css).toMatch(/\.determine-picker \{ min-width: 16rem; \}/);
    expect(css).toContain("--name-min: 16rem");
    // Named with its frame: components.css gives every `.table-scroll table` a 36rem minimum, which beat a bare
    // `.determine-grid` and left the name column 0px wide in a 600px window on By collection year.
    expect(css).toContain(".table-scroll > .determine-grid { min-width: calc(var(--other-columns) + var(--name-min)); }");
  });

  it("lets Sample give way from 18rem to 10rem before the table scrolls", () => {
    expect(css).toContain("--sample-min: 10rem; --sample-max: 18rem");
    expect(css).toContain(".table-scroll > .determine-grid.batch { min-width: calc(var(--other-columns) + var(--sample-min) + var(--name-min)); }");
    expect(css).toMatch(/col\.sample \{ width: clamp\(var\(--sample-min\), [^;]*var\(--sample-max\)\); \}/);
  });
});

describe("the determinations page on a phone", async () => {
  const css = await readFile("src/app/static/determine.css", "utf8");
  /** The last phone block, which lays out the grid; the one before it is the bar's. */
  const phone = css.slice(css.lastIndexOf("@media (max-width: 40rem)"));

  it("lays each row out in lines that fit the window, instead of scrolling the field number out of view (beeline-2out)", () => {
    expect(phone).toContain(".table-scroll > .determine-grid, .table-scroll > .determine-grid.batch { display: block; min-width: 0; }");
    expect(phone).toContain(`grid-template-areas: "tick number name name" ". sex sex saved";`);
  });

  it("states the table's roles, which a browser may drop when CSS changes how a table is displayed", async () => {
    const grid = await readFile("src/app/islands/determine/grid.ts", "utf8");
    for (const [tag, role] of [["table", "table"], ["thead", "rowgroup"], ["tbody", "rowgroup"], ["tr", "row"], ["th", "columnheader"], ["td", "cell"]]) {
      const tags = grid.match(new RegExp(`<${tag}[ >].{0,30}`, "g"))!;
      expect(tags.filter((t) => !t.startsWith(`<${tag} role="${role}"`)), tag).toEqual([]);
    }
  });

  it("ends a listed row with its remove button, where the Tab key reaches it", () => {
    expect(phone).toContain(`grid-template-areas: "tick number name name" ". sex sex saved" ". position sample sample";`);
    expect(phone).toContain(".determine-grid tr > .remove-cell { grid-area: 3 / 4; justify-self: end; }");
  });

  it("pins only the bar, and only while something is selected (beeline-1fhn)", () => {
    expect(css).toContain("@media (min-height: 40rem) and (min-width: 40.01rem) {\n  .determine-pinned { display: block; position: sticky;");
    expect(css).toContain(".determine-bulk[data-empty] { position: static; }");
    // The bar can stick only inside its parent's box, so where the block is not pinned it must have none.
    expect(css).toContain(".determine-pinned { display: contents; }");
  });

  it("speaks of the Shift key only where there is a mouse (beeline-r2az)", () => {
    expect(en.determine.bulk.none).not.toContain("Shift");
    expect(css).toContain("@media (hover: none) { .determine-shift-hint { display: none; } }");
  });
});

describe("a sample's heading row on By collection year", () => {
  it("ends with (via iNaturalist), only the name linked, and no logo", () => {
    expect(en.determine.table.viaInat).toEqual({ before: "(via ", link: "iNaturalist", after: ")" });
  });
});
