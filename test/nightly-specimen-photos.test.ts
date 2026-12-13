import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createKysely } from "../src/db.js";
import { runJob } from "../src/app/jobs/framework.js";
import { buildJobs } from "../src/app/jobs/registry.js";
import { createMemoryDb } from "./helpers.js";

// The two jobs that end in pipelineTail mint a token and hand it on; the step
// that fetches photos of pinned specimens runs only with one, so a job that
// forgot to pass it would silently never fetch. Nothing reaches iNaturalist:
// the mint, the project sync and the fetch are replaced.
const specimenFetch = vi.hoisted(() => vi.fn());
// The tail's paths a job does not name (elevation tiles, gazetteer) fall back
// to the deployment's own, which a test may not touch: put them in a scratch folder.
const scratch = vi.hoisted(() => ({ dir: "" }));
vi.mock("../src/deployment-path.js", async () => {
  const { join } = await import("node:path");
  return { deploymentPath: (path: string) => join(scratch.dir, path) };
});
vi.mock("../src/inat-jwt.js", () => ({ mintPipelineJwt: async () => "minted-token" }));
vi.mock("../src/sync-inat.js", async (original) => ({
  ...(await original<typeof import("../src/sync-inat.js")>()),
  syncINat: async () => ({ syncRunId: 0, fetched: 0, newLoads: 0, unchanged: 0, requestMs: 0, refreshMs: 0 }),
}));
vi.mock("../src/sync-specimen-observations.js", async (original) => ({
  ...(await original<typeof import("../src/sync-specimen-observations.js")>()),
  syncSpecimenField: specimenFetch,
}));

describe("the jobs that end in the pipeline's tail", () => {
  for (const name of ["nightly-pipeline", "weekly-sweep"]) {
    it(`${name} fetches photos of pinned specimens with the token it minted`, async () => {
      specimenFetch.mockReset().mockResolvedValue({ syncRunId: 0, fetched: 1, kept: 1, newLoads: 0, unchanged: 1 });
      const { instance, conn } = await createMemoryDb();
      const dir = await mkdtemp(join(tmpdir(), "nightly-photos-"));
      scratch.dir = dir;
      const job = buildJobs({
        syncProjects: [99706],
        sweepDays: 30,
        personChangesPath: join(dir, "person-change.csv"),
        sampleChangesPath: join(dir, "sample-change.csv"),
        sampleStatePath: join(dir, "sample-state.csv"),
      }).find((j) => j.name === name)!;
      const db = createKysely(instance);
      await runJob({ db, conn }, job);
      const steps = await db.selectFrom("job_step").select("label").execute();
      expect(steps.map((s) => s.label)).toContain("fetch specimen photos");
      expect(specimenFetch).toHaveBeenCalledTimes(2);
      expect(specimenFetch.mock.calls[0]![2]).toMatchObject({ token: "minted-token" });
    });
  }
});
