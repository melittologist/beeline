import { describe, expect, test } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchEcdysisTaxonomy, parsePhpCsv, readExport, retryAfterMs } from "../src/fetch-ecdysis-taxonomy.js";

/**
 * Fetching Ecdysis's thesaurus (beeline-7gob).
 *
 * The export lines are real: lifted byte for byte from Ecdysis's export of
 * Lepidoptera on 2026-10-23 (test/fixtures/ecdysis-taxonomy-export.csv), the
 * header and Animalia's row, Hozbeka, whose author Ecdysis stores
 * double-encoded and with a backslash before a quote, and Anarsia
 * achresella, whose author is quoted. The tree the fetch walks below is
 * synthetic, built from those rows and real ids: what is under test is the
 * splitting, not Ecdysis's tree.
 */

const EXPORT = new URL("./fixtures/ecdysis-taxonomy-export.csv", import.meta.url).pathname;

describe("PHP's CSV", () => {
  test("a backslash before a quote does not end the field, and a doubled quote is a quote", async () => {
    const rows = readExport(await readFile(EXPORT, "utf8"), "the fixture");
    expect(rows.map((r) => [r.tid, r.name, r.author, r.rank_id, r.status, r.accepted_tid])).toEqual([
      ["1", "Animalia", "Linnaeus, 1758", "10", "accepted", "1"],
      // As Ecdysis stores it: its API answers the same string for taxon 864345.
      ["864345", "Hozbeka", 'Ã\u0083â\u0080\\"zdikmen, 2009', "180", "accepted", "864345"],
      ["499160", "Anarsia achresella", '"Shah Patel Patel," 1988', "220", "accepted", "499160"],
    ]);
  });

  test("the byte-order mark is not part of the first column's name", () => {
    expect(parsePhpCsv("﻿taxonID,scientificName\n1,Animalia\n")).toEqual([["taxonID", "scientificName"], ["1", "Animalia"]]);
  });

  test("a file that is not the taxonomy export is refused", () => {
    expect(() => readExport("tid,name\n1,Animalia\n", "a CSV")).toThrow(/not Symbiota's taxonomy export/);
  });
});

/** A stand-in for Ecdysis: an export per taxon id, 500 for those too large, and the tree browser's children. */
function ecdysis(exports: Record<number, string | 500>, children: Record<number, { id: number; label: string }[]>) {
  const asked: string[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/api/v2/taxonomy?taxon=Insecta")) {
      asked.push("api Insecta");
      return Response.json({ results: [{ tid: 6, rankID: 60, kingdomName: "Animalia" }] });
    }
    if (url.includes("getdynamicchildren.php")) {
      const id = Number(new URL(url).searchParams.get("id"));
      asked.push(`children ${id}`);
      return Response.json({ id, children: children[id] ?? [] });
    }
    const target = Number(new URLSearchParams(String(init?.body)).get("target"));
    asked.push(`export ${target}`);
    const body = exports[target];
    if (body === 500 || body === undefined) return new Response("", { status: 500 });
    return new Response(body);
  };
  return { f, asked };
}

const HEADER = (await readFile(EXPORT, "utf8")).split("\n")[0]!;
const ANIMALIA = "1,Animalia,\"Linnaeus, 1758\",Animalia,,,,,,10,Animalia,,1,Animalia,1,1,Animalia";
const row = (tid: number, name: string, rankId: number, parent: number) =>
  `${tid},${name},,${name},,,,,,${rankId},Animalia,,${parent},,1,${tid},${name}`;

describe("fetching the insects", () => {
  test("a branch too large to export is split into its children, and a name two exports share is written once", async () => {
    const { f, asked } = ecdysis(
      {
        6: 500,
        7: 500,
        82673: [HEADER, ANIMALIA, row(82673, "Diptera", 100, 35)].join("\n"),
        82681: [HEADER, ANIMALIA, row(82681, "Hymenoptera", 100, 35)].join("\n"),
        655263: [HEADER, ANIMALIA, row(655263, "Apterygota", 70, 6)].join("\n"),
      },
      {
        6: [{ id: 655263, label: "2-70-Subclass-Apterygota" }, { id: 7, label: "2-70-Subclass-Pterygota" }],
        7: [{ id: 82673, label: "2-100-Order-Diptera" }, { id: 82681, label: "2-100-Order-Hymenoptera" }],
      },
    );
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-taxonomy-"));
    try {
      const result = await fetchEcdysisTaxonomy({ dir, fetch: f, now: new Date("2026-10-24T05:12:21Z"), retryDelayMs: 0 });
      // A failed export is asked again once before it is split.
      expect(asked).toEqual([
        "api Insecta",
        "export 6",
        "export 6",
        "children 6",
        "export 655263",
        "export 7",
        "export 7",
        "children 7",
        "export 82673",
        "export 82681",
      ]);
      expect(result.exports.map((e) => e.name)).toEqual(["Apterygota", "Diptera", "Hymenoptera"]);
      const written = (await readFile(result.path, "utf8")).trim().split("\n");
      expect(written[0]).toBe("tid,name,author,rank_id,parent_tid,status,accepted_tid");
      // Animalia came with every export and is written once.
      expect(written.filter((l) => l.startsWith("1,Animalia,"))).toEqual(['1,Animalia,"Linnaeus, 1758",10,1,accepted,1']);
      expect(written).toHaveLength(5);
      const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      expect(manifest).toMatchObject({ fetchedAt: "2026-10-24T05:12:21.000Z", taxa: 4 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a 500 that passes is not taken for a branch too large to export", async () => {
    let failed = false;
    const { f: inner, asked } = ecdysis({ 6: [HEADER, ANIMALIA, row(6, "Insecta", 60, 4)].join("\n") }, {});
    const f: typeof fetch = async (input, init) => {
      if (String(input).includes("taxonomydisplay.php") && !failed) {
        failed = true;
        asked.push("export 6 (500)");
        return new Response("", { status: 500 });
      }
      return inner(input, init);
    };
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-taxonomy-"));
    try {
      const result = await fetchEcdysisTaxonomy({ dir, fetch: f, retryDelayMs: 0 });
      expect(asked).toEqual(["api Insecta", "export 6 (500)", "export 6"]);
      expect(result.exports.map((e) => e.name)).toEqual(["Insecta"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a 429 waits as long as Retry-After says and asks again; four in a row fail the fetch", async () => {
    // Insecta exports whole on the third ask, after two 429s.
    const csv = [HEADER, ANIMALIA, row(6, "Insecta", 60, 1)].join("\n");
    let asks = 0;
    const answers = (limited: number): typeof fetch => async (input) => {
      if (String(input).includes("/api/v2/taxonomy")) return Response.json({ results: [{ tid: 6, rankID: 60, kingdomName: "Animalia" }] });
      asks++;
      return asks <= limited ? new Response("", { status: 429, headers: { "Retry-After": "30" } }) : new Response(csv);
    };
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-taxonomy-"));
    try {
      const result = await fetchEcdysisTaxonomy({ dir, fetch: answers(2), retryDelayMs: 0, sleep });
      expect(result.taxa).toBe(2);
      expect(waits).toEqual([30_000, 30_000]);
      asks = 0;
      await expect(fetchEcdysisTaxonomy({ dir, fetch: answers(4), retryDelayMs: 0, sleep })).rejects.toThrow(/kept answering 429/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Retry-After is read as seconds or as a date, capped at ten minutes, and a minute when it says neither", () => {
    const now = Date.parse("2026-11-16T20:00:00Z");
    expect(retryAfterMs("30", now)).toBe(30_000);
    expect(retryAfterMs("Mon, 16 Nov 2026 20:05:00 GMT", now)).toBe(300_000);
    expect(retryAfterMs("Mon, 16 Nov 2026 21:00:00 GMT", now)).toBe(600_000);
    expect(retryAfterMs("3600", now)).toBe(600_000);
    expect(retryAfterMs(null, now)).toBe(60_000);
    expect(retryAfterMs("soon", now)).toBe(60_000);
    expect(retryAfterMs("Mon, 16 Nov 2026 19:00:00 GMT", now)).toBe(60_000);
  });

  test("a gateway that fails twice fails the fetch, naming the taxon", async () => {
    const f: typeof fetch = async (input) =>
      String(input).includes("/api/v2/taxonomy")
        ? Response.json({ results: [{ tid: 6, rankID: 60, kingdomName: "Animalia" }] })
        : new Response("", { status: 503 });
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-taxonomy-"));
    try {
      await expect(fetchEcdysisTaxonomy({ dir, fetch: f, retryDelayMs: 0 })).rejects.toThrow(/unavailable for the export of taxon 6, twice/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a name that cannot be exported and has no children to split into fails the fetch, and writes nothing", async () => {
    const { f } = ecdysis({ 6: 500 }, {});
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-taxonomy-"));
    try {
      await expect(fetchEcdysisTaxonomy({ dir, fetch: f, retryDelayMs: 0 })).rejects.toThrow(/could not export Insecta/);
      await expect(readFile(join(dir, "ecdysis-taxa.csv"), "utf8")).rejects.toThrow(/ENOENT/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("signing in, since Ecdysis's CAPTCHA (beeline-p3gc)", () => {
  /**
   * A stand-in for Ecdysis behind its CAPTCHA: the pages send any request
   * without the signed-in session to the sign-in page, as Symbiota's
   * config/symbbase.php does, and the API answers anyone.
   */
  function captcha(password: string) {
    const asked: string[] = [];
    const f: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v2/taxonomy?taxon=Insecta")) {
        asked.push("api Insecta");
        return Response.json({ results: [{ tid: 6, rankID: 60, kingdomName: "Animalia" }] });
      }
      if (url.endsWith("/profile/index.php")) {
        const form = new URLSearchParams(String(init?.body));
        asked.push(`sign in as ${form.get("login")}`);
        expect(init?.redirect).toBe("manual");
        // A session cookie comes back whether or not the password is right.
        const session = form.get("password") === password ? "signed-in" : "anonymous";
        return new Response(null, { status: 302, headers: { Location: "/index.php", "Set-Cookie": `PHPSESSID=${session}; path=/; secure; HttpOnly` } });
      }
      const cookie = new Headers(init?.headers).get("cookie");
      if (cookie !== "PHPSESSID=signed-in") {
        asked.push(`turned away ${url.includes("getdynamicchildren") ? "children" : "export"}`);
        // Node's fetch follows a redirect unless told not to: the fetch must not, or it reads the sign-in page as the export.
        expect(init?.redirect).toBe("manual");
        return new Response(null, { status: 302, headers: { Location: "/profile/index.php" } });
      }
      if (url.includes("getdynamicchildren.php")) {
        asked.push("children 6");
        return Response.json({ id: 6, children: [{ id: 82681, label: "2-100-Order-Hymenoptera" }] });
      }
      const target = Number(new URLSearchParams(String(init?.body)).get("target"));
      asked.push(`export ${target}`);
      return target === 6 ? new Response("", { status: 500 }) : new Response([HEADER, ANIMALIA, row(82681, "Hymenoptera", 100, 35)].join("\n"));
    };
    return { f, asked };
  }

  test("the fetch signs in once and sends the session with every export and every request for children", async () => {
    const { f, asked } = captcha("right");
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-taxonomy-"));
    const result = await fetchEcdysisTaxonomy({ dir, fetch: f, retryDelayMs: 0, credentials: { username: "beeline", password: "right" } });
    expect(asked).toEqual(["sign in as beeline", "api Insecta", "export 6", "export 6", "children 6", "export 82681"]);
    expect(result.exports.map((e) => e.name)).toEqual(["Hymenoptera"]);
  });

  test("without a sign-in, being sent to the sign-in page fails the fetch saying what to set, and writes nothing", async () => {
    const { f, asked } = captcha("right");
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-taxonomy-"));
    await expect(fetchEcdysisTaxonomy({ dir, fetch: f, retryDelayMs: 0 })).rejects.toThrow(
      "Ecdysis sent the export of taxon 6 to its sign-in page: it asks anyone not signed in to pass a CAPTCHA, so set ECDYSIS_USERNAME and ECDYSIS_PASSWORD",
    );
    expect(asked).toEqual(["api Insecta", "turned away export"]);
    await expect(readFile(join(dir, "ecdysis-taxa.csv"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  test("a refused sign-in fails the fetch as a refused sign-in, not as a bad export", async () => {
    const { f } = captcha("right");
    const dir = await mkdtemp(join(tmpdir(), "beeline-ecdysis-taxonomy-"));
    await expect(
      fetchEcdysisTaxonomy({ dir, fetch: f, retryDelayMs: 0, credentials: { username: "beeline", password: "wrong" } }),
    ).rejects.toThrow(/sign-in page although the fetch had signed in: the sign-in was refused \(check ECDYSIS_USERNAME/);
  });
});
