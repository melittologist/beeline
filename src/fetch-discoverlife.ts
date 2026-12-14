import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Fetch Discover Life's checklist of the world's bees (beeline-pcno): a
 * converted copy that GloBI's nomer made and Katja Seltmann and Jorrit Poelen
 * published on Zenodo (https://doi.org/10.5281/zenodo.19954082, version 57.0,
 * CC BY 4.0). Cite it as Ascher, J. S. and J. Pickering (2024), Discover Life
 * bee species guide and world checklist.
 *
 * Discover Life itself has no API. The copy is pinned by its md5: a file that
 * hashes differently is refused, both when it is fetched and again when it is
 * loaded, so a changed record on Zenodo or a damaged download never reaches
 * the store. A newer draft of the checklist is a new pin, chosen by a person.
 */

export const DISCOVERLIFE_URL = "https://zenodo.org/api/records/19954082/files/discoverlife-Anthophila.tsv/content";
export const DISCOVERLIFE_MD5 = "3b7af02a08a956a8f2a5f2586294179e";
export const DISCOVERLIFE_RELEASE = "v57.0";
export const DISCOVERLIFE_CITATION = "Ascher, J. S. and J. Pickering (2024), Discover Life bee species guide and world checklist";
const USER_AGENT = "beeline (https://github.com/melittologist/beeline)";

/** Where `pnpm discoverlife:load` keeps the fetch, relative to the working directory like every other data/ input. */
export const LIVE_DISCOVERLIFE_DIR = "data/discoverlife";
export const DISCOVERLIFE_FILE = "discoverlife-Anthophila.tsv";
export const DISCOVERLIFE_MANIFEST = "manifest.json";

export const md5Of = (bytes: Uint8Array): string => createHash("md5").update(bytes).digest("hex");

export interface FetchDiscoverLifeOptions {
  dir?: string;
  /** Injected in tests; the global fetch otherwise. */
  fetch?: typeof fetch;
  signal?: AbortSignal;
  now?: Date;
  /** The md5 to insist on; the pinned one unless a test says otherwise. */
  expectedMd5?: string;
  url?: string;
}

export interface FetchDiscoverLifeResult {
  path: string;
  fetchedAt: string;
  bytes: number;
  md5: string;
  /** True when the file on disk already had the pinned md5, so nothing was downloaded and the manifest is as it was. */
  skipped: boolean;
}

/**
 * Download the file into `dir`, check its md5, and write it with a manifest.
 * The file is written to a temporary name and moved into place only once the
 * hash agrees, so a refused download leaves the previous fetch as it was.
 */
export async function fetchDiscoverLife(options: FetchDiscoverLifeOptions = {}): Promise<FetchDiscoverLifeResult> {
  const dir = options.dir ?? LIVE_DISCOVERLIFE_DIR;
  const expected = options.expectedMd5 ?? DISCOVERLIFE_MD5;
  // A file already on disk with the pinned md5 is the file: asking Zenodo again
  // would only move the manifest's date, which the table carries on every row.
  const onDisk = join(dir, DISCOVERLIFE_FILE);
  const manifestPath = join(dir, DISCOVERLIFE_MANIFEST);
  if (existsSync(onDisk) && existsSync(manifestPath) && (await md5OfFile(onDisk)) === expected) {
    // A manifest that does not parse is a cache miss, not an error: fetching again repairs it.
    let fetchedAt: unknown;
    try {
      fetchedAt = (JSON.parse(await readFile(manifestPath, "utf8")) as { fetchedAt?: unknown }).fetchedAt;
    } catch {
      fetchedAt = undefined;
    }
    if (typeof fetchedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(fetchedAt)) {
      return { path: onDisk, fetchedAt, bytes: (await readFile(onDisk)).length, md5: expected, skipped: true };
    }
  }
  const response = await (options.fetch ?? fetch)(options.url ?? DISCOVERLIFE_URL, {
    headers: { "user-agent": USER_AGENT },
    signal: options.signal,
  });
  if (!response.ok) throw new Error(`Zenodo answered ${response.status} for the Discover Life checklist`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const md5 = md5Of(bytes);
  if (md5 !== expected) {
    throw new Error(`the Discover Life file's md5 is ${md5}, not the pinned ${expected}: not kept (src/fetch-discoverlife.ts)`);
  }
  await mkdir(dir, { recursive: true });
  const path = join(dir, DISCOVERLIFE_FILE);
  const partial = `${path}.part`;
  const fetchedAt = (options.now ?? new Date()).toISOString();
  try {
    await writeFile(partial, bytes);
    await rename(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
  // Written beside and renamed into place, so a crash never leaves half a manifest.
  const partialManifest = `${manifestPath}.part`;
  try {
    await writeFile(
      partialManifest,
      JSON.stringify({ fetchedAt, url: options.url ?? DISCOVERLIFE_URL, md5, release: DISCOVERLIFE_RELEASE, citation: DISCOVERLIFE_CITATION }, null, 2) + "\n",
    );
    await rename(partialManifest, manifestPath);
  } finally {
    await rm(partialManifest, { force: true });
  }
  return { path, fetchedAt, bytes: bytes.length, md5, skipped: false };
}

/** The md5 of a file already on disk. */
export async function md5OfFile(path: string): Promise<string> {
  return md5Of(await readFile(path));
}
