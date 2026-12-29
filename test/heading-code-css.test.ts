import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

/** A browser test would measure the page; this holds the rule that keeps it inside the window. */
it("breaks a long address in a heading, so the API page fits a phone (beeline-e66y)", async () => {
  const css = await readFile("src/app/static/elements.css", "utf8");
  expect(css).toContain(":is(h1, h2, h3, h4) code { overflow-wrap: break-word; }");
});
