import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import {
  describeStep,
  formatDuration,
  measureStepPeak,
  isDue,
  runJob,
  startScheduler,
  stolenMs,
  type Job,
  type JobContext,
} from "../src/app/jobs/framework.js";
import { lastSyncStart, pipelineTail, refreshPlaces } from "../src/app/jobs/registry.js";
import { stepTrend } from "../src/app/job-steps.js";
import { en } from "../src/app/messages/en.js";
import { createApp } from "../src/app/server.js";
import { buildTestGazetteer, createMemoryDb, insertCleanSample, scratchPaths, storedSampleChangesText } from "./helpers.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function jobDeps() {
  const { instance, conn } = await createMemoryDb();
  return { db: createKysely(instance), conn };
}

describe("isDue", () => {
  const never = { started: null, succeeded: null };
  const ranAt = (iso: string) => ({ started: new Date(iso), succeeded: new Date(iso) });
  const failedAt = (iso: string) => ({ started: new Date(iso), succeeded: null });

  it("everyMinutes: due at start and after the interval", () => {
    const s = { kind: "everyMinutes", minutes: 60 } as const;
    const now = new Date("2026-08-22T12:00:00Z");
    expect(isDue(s, "interactive", now, never)).toBe(true);
    expect(isDue(s, "interactive", now, ranAt("2026-08-22T11:30:00Z"))).toBe(false);
    expect(isDue(s, "interactive", now, ranAt("2026-08-22T11:00:00Z"))).toBe(true);
  });

  it("weeklyLA: fires only on the LA weekday, once", () => {
    const s = { kind: "weeklyLA", weekday: 0, hour: 3 } as const;
    // 2026-08-23 is a Sunday; 10:01Z = 03:01 LA (PDT).
    expect(isDue(s, "night", new Date("2026-08-23T10:01:00Z"), never)).toBe(true);
    expect(isDue(s, "night", new Date("2026-08-23T09:01:00Z"), never)).toBe(false); // 02:01 LA, too early
    expect(isDue(s, "night", new Date("2026-08-24T10:01:00Z"), never)).toBe(false); // Monday
    // Already ran that Sunday → next Sunday.
    expect(isDue(s, "night", new Date("2026-08-23T11:30:00Z"), ranAt("2026-08-23T10:01:00Z"))).toBe(false);
    expect(isDue(s, "night", new Date("2026-08-30T10:01:00Z"), ranAt("2026-08-23T10:01:00Z"))).toBe(true);
  });

  it("dailyLA: fires once per LA day, at or after the hour", () => {
    const s = { kind: "dailyLA", hour: 2 } as const;
    // PDT is UTC-7: 08:59Z = 01:59 LA (too early), 09:01Z = 02:01 LA (due).
    expect(isDue(s, "night", new Date("2026-08-22T08:59:00Z"), never)).toBe(false);
    expect(isDue(s, "night", new Date("2026-08-22T09:01:00Z"), never)).toBe(true);
    // Already ran this LA day → not due again.
    expect(isDue(s, "night", new Date("2026-08-22T10:30:00Z"), ranAt("2026-08-22T09:01:00Z"))).toBe(false);
    // Next LA day → due again.
    expect(isDue(s, "night", new Date("2026-08-23T09:01:00Z"), ranAt("2026-08-22T09:01:00Z"))).toBe(true);
  });

  it("night jobs never start after the carve-out ends (beeline-7tt)", () => {
    const s = { kind: "dailyLA", hour: 2 } as const;
    // A 3pm deploy with no run yet today: 22:00Z = 15:00 LA.
    expect(isDue(s, "night", new Date("2026-08-22T22:00:00Z"), never)).toBe(false);
    // 11:59Z = 04:59 LA is still inside the window.
    expect(isDue(s, "night", new Date("2026-08-22T11:59:00Z"), never)).toBe(true);
    // An interactive daily job keeps the lower-bound-only behavior.
    expect(isDue(s, "interactive", new Date("2026-08-22T22:00:00Z"), never)).toBe(true);
  });

  it("a failed run retries after a pause instead of losing the day (beeline-40m)", () => {
    const s = { kind: "dailyLA", hour: 2 } as const;
    // Failed at 02:01 LA; 5 minutes later is too soon, 20 minutes later retries.
    expect(isDue(s, "night", new Date("2026-08-22T09:06:00Z"), failedAt("2026-08-22T09:01:00Z"))).toBe(false);
    expect(isDue(s, "night", new Date("2026-08-22T09:21:00Z"), failedAt("2026-08-22T09:01:00Z"))).toBe(true);
    // But never outside the night window: a 2am failure does not retry at noon.
    expect(isDue(s, "night", new Date("2026-08-22T19:00:00Z"), failedAt("2026-08-22T09:01:00Z"))).toBe(false);
    // A success earlier the same day always holds until tomorrow.
    expect(isDue(s, "night", new Date("2026-08-22T11:00:00Z"), ranAt("2026-08-22T09:01:00Z"))).toBe(false);
  });
});

describe("runJob", () => {
  it("records a successful run with its detail", async () => {
    const deps = await jobDeps();
    const job: Job = {
      name: "greet",
      schedule: { kind: "everyMinutes", minutes: 1 },
      window: "interactive",
      run: async () => "did 3 things",
    };
    await runJob(deps, job);
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("succeeded");
    expect(run.detail).toBe("did 3 things");
    expect(run.completed_at).not.toBeNull();
  });

  it("records a failure loudly instead of throwing", async () => {
    const deps = await jobDeps();
    const job: Job = {
      name: "doomed",
      schedule: { kind: "everyMinutes", minutes: 1 },
      window: "night",
      run: async () => {
        throw new Error("upstream said 503");
      },
    };
    await runJob(deps, job);
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("failed");
    expect(run.detail).toBe("upstream said 503");
  });

  it("counts SLA breaches for interactive jobs; night jobs are exempt", async () => {
    const deps = await jobDeps();
    const slow = (name: string, window: "interactive" | "night"): Job => ({
      name,
      schedule: { kind: "everyMinutes", minutes: 1 },
      window,
      run: async (ctx) => {
        await ctx.step("slow chunk", () => sleep(20));
      },
    });
    await runJob({ ...deps, budgetMs: 1 }, slow("slow-interactive", "interactive"));
    await runJob({ ...deps, budgetMs: 1 }, slow("slow-night", "night"));
    const runs = await deps.db.selectFrom("job_run").select(["job_name", "sla_breaches"]).execute();
    expect(runs.find((r) => r.job_name === "slow-interactive")?.sla_breaches).toBe(1);
    expect(runs.find((r) => r.job_name === "slow-night")?.sla_breaches).toBe(0);
  });
});

describe("where a night job's time goes (beeline-6hud)", () => {
  it("logs every step of a night job with its time, CPU and stolen time, and the run's length", async () => {
    const deps = await jobDeps();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      const job = (name: string, window: "interactive" | "night"): Job => ({
        name,
        schedule: { kind: "everyMinutes", minutes: 1 },
        window,
        run: async (ctx) => {
          await ctx.step("first chunk", () => sleep(5));
          await ctx.step("second chunk", () => sleep(5));
          return "done";
        },
      });
      await runJob(deps, job("timed-night", "night"));
      await runJob(deps, job("quiet-interactive", "interactive"));
    } finally {
      spy.mockRestore();
    }
    // Any duration formatDuration writes: a busy machine can push 5ms past a second.
    const D = String.raw`(\d+ms|\d+\.\ds|\d+m \d\ds)`;
    const stolen = (await stolenMs()) === null ? "" : `, ${D} stolen`;
    expect(lines).toEqual(expect.arrayContaining([
      expect.stringMatching(
        new RegExp(String.raw`^\[job timed-night\] step 'first chunk' took ${D}: ${D} CPU${stolen}; memory \d+ MB, (at most \d+ MB during the step|most since start \d+ MB( \(\+\d+ MB in this step\))?); DuckDB counts \d+ MB \(\d+ MB before\)(, \d+ MB spilled to disk)?; Node's heap \d+ MB$`),
      ),
      expect.stringMatching(/^\[job timed-night\] step 'second chunk' took /),
      expect.stringMatching(new RegExp(String.raw`^\[job timed-night\] succeeded in ${D}: done$`)),
    ]));
    // An interactive job's steps are timed against its budget instead, and
    // say nothing unless they break it.
    expect(lines.filter((l) => l.startsWith("[job quiet-interactive] step"))).toEqual([]);
  });

  it("says a duration the way a person reads one", () => {
    expect(formatDuration(850)).toBe("850ms");
    expect(formatDuration(12_340)).toBe("12.3s");
    expect(formatDuration(845_000)).toBe("14m 05s");
  });

  it("leaves stolen time out where the machine cannot say", () => {
    const cpu = { user: 4_000_000, system: 1_000_000 };
    expect(describeStep("name localities", 840_000, cpu, null, null)).toBe("step 'name localities' took 14m 00s: 5.0s CPU");
    expect(describeStep("name localities", 840_000, cpu, 1_000, 601_000)).toBe(
      "step 'name localities' took 14m 00s: 5.0s CPU, 10m 00s stolen",
    );
  });

  it("says the process's memory, and how far the step raised its peak", () => {
    const cpu = { user: 4_000_000, system: 1_000_000 };
    const MB = 1024 * 1024;
    // Synthetic: 932 MB is the process before the 2026-10-28 export; the peak is invented.
    expect(describeStep("write the export", 20_700, cpu, null, null, { rss: 1_050 * MB, peakBefore: 932 * MB, peakAfter: 2_400 * MB })).toBe(
      "step 'write the export' took 20.7s: 5.0s CPU; memory 1050 MB, most since start 2400 MB (+1468 MB in this step)",
    );
    // Under an earlier peak, the step shows no rise of its own.
    expect(describeStep("write the export", 20_700, cpu, null, null, { rss: 1_050 * MB, peakBefore: 2_400 * MB, peakAfter: 2_400 * MB })).toBe(
      "step 'write the export' took 20.7s: 5.0s CPU; memory 1050 MB, most since start 2400 MB",
    );
  });

  it("says how much DuckDB counts, and Node's heap, so a rise in neither is memory nothing counts (beeline-n41l)", () => {
    const cpu = { user: 4_000_000, system: 1_000_000 };
    const MB = 1024 * 1024;
    // The shape of 'incremental 18521' before beeline-dmoi, measured on a copy
    // of the production store: the process rose a gigabyte while DuckDB's own
    // count barely moved and Node's heap did not.
    const memory = { rss: 1_223 * MB, peakBefore: 237 * MB, peakAfter: 1_246 * MB, heapUsed: 17 * MB };
    expect(describeStep("incremental 18521", 1_800, cpu, null, null, {
      ...memory,
      duckdbBefore: { held: 34 * MB, spilled: 0 },
      duckdbAfter: { held: 46 * MB, spilled: 0 },
    })).toBe(
      "step 'incremental 18521' took 1.8s: 5.0s CPU; memory 1223 MB, most since start 1246 MB (+1009 MB in this step); DuckDB counts 46 MB (34 MB before); Node's heap 17 MB",
    );
    // Synthetic: a step that spilled, and one where DuckDB could not be asked.
    expect(describeStep("write the export", 20_700, cpu, null, null, {
      ...memory,
      duckdbBefore: null,
      duckdbAfter: { held: 1_500 * MB, spilled: 300 * MB },
    })).toBe(
      "step 'write the export' took 20.7s: 5.0s CPU; memory 1223 MB, most since start 1246 MB (+1009 MB in this step); DuckDB counts 1500 MB, 300 MB spilled to disk; Node's heap 17 MB",
    );
    expect(describeStep("write the export", 20_700, cpu, null, null, { ...memory, duckdbBefore: null, duckdbAfter: null })).toBe(
      "step 'write the export' took 20.7s: 5.0s CPU; memory 1223 MB, most since start 1246 MB (+1009 MB in this step); Node's heap 17 MB",
    );
  });

  it("says a step's own peak where the platform can reset the high-water mark (beeline-e1xg)", () => {
    const cpu = { user: 4_000_000, system: 1_000_000 };
    const MB = 1024 * 1024;
    // Synthetic: the export's step after the incremental syncs had set a higher peak.
    expect(describeStep("write the export", 20_700, cpu, null, null, {
      rss: 1_050 * MB, peakBefore: 2_148 * MB, peakAfter: 2_148 * MB, stepPeak: 1_470 * MB, heapUsed: 17 * MB,
    })).toBe("step 'write the export' took 20.7s: 5.0s CPU; memory 1050 MB, at most 1470 MB during the step; Node's heap 17 MB");
  });

  it("a step that leaves its transaction aborted still logs, and fails with its own error", async () => {
    const deps = await jobDeps();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      await runJob(deps, {
        name: "aborted-night",
        schedule: { kind: "everyMinutes", minutes: 1 },
        window: "night",
        run: async (ctx) => {
          await ctx.step("break the transaction", async () => {
            await ctx.conn.run("BEGIN TRANSACTION");
            await ctx.conn.run("SELECT error('the step broke')").catch(() => undefined);
            throw new Error("the step broke");
          });
        },
      });
    } finally {
      spy.mockRestore();
    }
    await deps.conn.run("ROLLBACK");
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("failed");
    expect(run.detail).toBe("the step broke");
    const step = lines.find((l) => l.startsWith("[job aborted-night] step 'break the transaction'"));
    expect(step).toMatch(/; memory \d+ MB/);
    expect(step).not.toMatch(/DuckDB counts/);
  });
});

describe("night steps kept in the store (beeline-e1xg)", () => {
  // Where Linux lets the process reset its high-water mark; GitHub's runners
  // and Fly can, a Mac cannot.
  const linux = existsSync("/proc/self/clear_refs");

  it("keeps each night step's time and memory beside its run, failed steps included", async () => {
    const deps = await jobDeps();
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const job = (name: string, window: "interactive" | "night"): Job => ({
        name,
        schedule: { kind: "everyMinutes", minutes: 1 },
        window,
        run: async (ctx) => {
          await ctx.step("first chunk", () => sleep(5));
          await ctx.step("second chunk", async () => {
            throw new Error("upstream said 503");
          });
        },
      });
      await runJob(deps, job("kept-night", "night"));
      await runJob(deps, job("unkept-interactive", "interactive"));
    } finally {
      spy.mockRestore();
    }
    const steps = await deps.db
      .selectFrom("job_step")
      .innerJoin("job_run", "job_run.entity_id", "job_step.job_run_id")
      .select(["job_run.job_name", "job_run.outcome", "step_number", "label", "failed", "duration_ms", "rss_mb", "peak_mb", "duckdb_mb", "heap_mb"])
      .orderBy("step_number")
      .execute();
    expect(steps.map(({ job_name, outcome, step_number, label, failed }) => ({ job_name, outcome, step_number, label, failed }))).toEqual([
      { job_name: "kept-night", outcome: "failed", step_number: 1, label: "first chunk", failed: false },
      { job_name: "kept-night", outcome: "failed", step_number: 2, label: "second chunk", failed: true },
    ]);
    for (const step of steps) {
      expect(step.duration_ms).toBeGreaterThanOrEqual(0);
      expect(step.rss_mb).toBeGreaterThan(0);
      expect(step.heap_mb).toBeGreaterThan(0);
      expect(step.duckdb_mb).not.toBeNull();
      if (linux) expect(step.peak_mb).toBeGreaterThan(0);
      else expect(step.peak_mb).toBeNull();
    }
  });

  it.runIf(linux)("measures what a step itself held", async () => {
    const MB = 1024 * 1024;
    const end = await measureStepPeak();
    const held = Buffer.alloc(64 * MB, 1);
    const rss = process.memoryUsage.rss();
    const peak = await end();
    expect(held.length).toBe(64 * MB);
    expect(peak).not.toBeNull();
    expect(peak!).toBeGreaterThanOrEqual(rss);
  });

  it.runIf(!linux)("reads no peak where the high-water mark cannot be reset", async () => {
    expect(await (await measureStepPeak())()).toBeNull();
  });
});

describe("scheduler", () => {
  it("runs a job once when it is due, and records that it succeeded", async () => {
    const deps = await jobDeps();
    let ran = 0;
    const scheduler = startScheduler({
      ...deps,
      jobs: [
        {
          name: "ticker",
          schedule: { kind: "everyMinutes", minutes: 9999 },
          window: "interactive",
          run: async () => {
            ran += 1;
            return "tick";
          },
        },
      ],
      tickMs: 10,
    });
    try {
      // Wait for the run to be recorded, not for a number of milliseconds:
      // on a loaded CI runner 80ms was not always enough for the first tick
      // (beeline-izd1).
      const run = await vi.waitFor(
        async () => {
          const row = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
          expect(row.completed_at).not.toBeNull();
          return row;
        },
        { timeout: 5_000, interval: 10 },
      );
      expect(run.outcome).toBe("succeeded");
      // Due immediately, then not for 9999 minutes: give it a few more ticks
      // to run again. A slow runner only gives it fewer, which can let a
      // regression pass but never fails a correct scheduler.
      await sleep(50);
      expect(ran).toBe(1);
    } finally {
      await scheduler.stop();
    }
  });

  it("runNow runs regardless of schedule; unknown names are refused", async () => {
    const deps = await jobDeps();
    const scheduler = startScheduler({
      ...deps,
      jobs: [
        { name: "manual", schedule: { kind: "dailyLA", hour: 2 }, window: "night", run: async () => "on demand" },
      ],
      tickMs: 3_600_000,
    });
    try {
      expect(await scheduler.runNow("nope")).toBe(false);
      expect(await scheduler.runNow("manual")).toBe(true);
      const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
      expect(run.detail).toBe("on demand");
    } finally {
      scheduler.stop();
    }
  });

  it("start returns once the run is recorded, while the job goes on (the Run button)", async () => {
    const deps = await jobDeps();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const scheduler = startScheduler({
      ...deps,
      jobs: [
        { name: "long", schedule: { kind: "dailyLA", hour: 2 }, window: "night", run: async () => (await held, "finished") },
      ],
      tickMs: 3_600_000,
    });
    try {
      expect(await scheduler.start("nope")).toBe(false);
      expect(await scheduler.start("long")).toBe(true);
      // Returned with the job still running: its row is there, unfinished,
      // and the scheduler will start nothing else until it ends.
      expect(scheduler.running()).toBe("long");
      const running = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
      expect(running.completed_at).toBeNull();
      expect(await scheduler.start("long")).toBe(false);

      finish();
      await vi.waitFor(() => expect(scheduler.running()).toBeNull());
      const done = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
      expect(done.outcome).toBe("succeeded");
      expect(done.detail).toBe("finished");
    } finally {
      // Released first: the job waits on `held` and not inside a step, so a
      // failed assertion above would otherwise leave stop() waiting for it
      // and bury the assertion under a timeout.
      finish();
      await scheduler.stop();
    }
  });
});

describe("shutdown (beeline-fth)", () => {
  /** A promise the test resolves by hand, so a job can be held mid-step. */
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  }
  const daily = { schedule: { kind: "dailyLA", hour: 2 }, window: "night" } as const;

  it("stop() waits for the running job, which finishes and is recorded as a success", async () => {
    const deps = await jobDeps();
    const hold = deferred();
    const entered = deferred();
    const scheduler = startScheduler({
      ...deps,
      jobs: [
        {
          name: "slow",
          ...daily,
          run: (ctx) => ctx.step("only", () => (entered.resolve(), hold.promise.then(() => "done"))),
        },
      ],
      tickMs: 3_600_000,
    });
    const started = scheduler.runNow("slow");
    // Wait for the job to be inside its step, not for a number of
    // milliseconds: runNow marks the scheduler busy at once but the run is
    // only in flight after the startup sweep, and on a loaded CI runner 10ms
    // was not always enough — stop() then found nothing to wait for.
    await entered.promise;
    expect(scheduler.running()).toBe("slow");
    let stopped = false;
    const stopping = scheduler.stop({ graceMs: 5_000 }).then(() => (stopped = true));
    await sleep(30);
    expect(stopped).toBe(false); // still waiting: the job is inside its grace
    hold.resolve();
    await stopping;
    expect(await started).toBe(true);
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("succeeded");
    expect(run.detail).toBe("done");
  });

  it("past the grace the job is interrupted: its next step refuses and the failure names it", async () => {
    const deps = await jobDeps();
    const hold = deferred();
    const entered = deferred();
    const interrupted = deferred();
    let second = false;
    const scheduler = startScheduler({
      ...deps,
      jobs: [
        {
          name: "two-step",
          ...daily,
          run: async (ctx) => {
            ctx.signal.addEventListener("abort", () => interrupted.resolve());
            await ctx.step("first", () => (entered.resolve(), hold.promise));
            await ctx.step("second", async () => void (second = true));
          },
        },
      ],
      tickMs: 3_600_000,
    });
    void scheduler.runNow("two-step");
    await entered.promise;
    const stopping = scheduler.stop({ graceMs: 1 });
    // Wait for the grace to have expired, not for longer than it should take:
    // the shutdown signal aborting is the observable fact this test is about,
    // so hold the first step until it has. Racing a 20ms grace against a 60ms
    // sleep left a 3x margin that a loaded runner could close, and did once
    // (beeline-e5b).
    await interrupted.promise;
    hold.resolve();
    await stopping;
    expect(second).toBe(false);
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("failed");
    expect(run.detail).toBe("interrupted by shutdown before step 'second'");
  });

  it("the context's signal reaches a step that is waiting on something else", async () => {
    const deps = await jobDeps();
    const entered = deferred();
    const waitForAbort = (ctx: JobContext) =>
      new Promise<string>((_, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")));
        entered.resolve();
      });
    const scheduler = startScheduler({
      ...deps,
      jobs: [{ name: "waiting", ...daily, run: (ctx) => ctx.step("wait", () => waitForAbort(ctx)) }],
      tickMs: 3_600_000,
    });
    void scheduler.runNow("waiting");
    await entered.promise;
    await scheduler.stop({ graceMs: 20 });
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("failed");
    expect(run.detail).toBe("interrupted by shutdown: aborted");
  });

  it("nothing starts once stop() has been called", async () => {
    const deps = await jobDeps();
    let ran = 0;
    const scheduler = startScheduler({
      ...deps,
      jobs: [{ name: "late", schedule: { kind: "everyMinutes", minutes: 1 }, window: "interactive", run: async () => void (ran += 1) }],
      tickMs: 10,
    });
    await scheduler.stop();
    expect(await scheduler.runNow("late")).toBe(false);
    await sleep(50);
    expect(ran).toBe(0);
  });

  it("runJob without a scheduler has a signal that never fires", async () => {
    const deps = await jobDeps();
    const job: Job = {
      name: "plain",
      ...daily,
      run: async (ctx) => (ctx.signal.aborted ? "aborted" : "fine"),
    };
    await runJob(deps, job);
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.detail).toBe("fine");
  });
});

describe("boot reconciliation", () => {
  it("marks runs orphaned by a crash as failed so they stop holding the day's slot", async () => {
    const deps = await jobDeps();
    await deps.db.insertInto("job_run").values({ job_name: "nightly-pipeline" }).execute();
    const scheduler = startScheduler({ ...deps, jobs: [], tickMs: 10 });
    try {
      // Waits for the sweep rather than a fixed pause, which a loaded runner
      // could outlast (beeline-izd1).
      const run = await vi.waitFor(
        async () => {
          const row = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
          expect(row.completed_at).not.toBeNull();
          return row;
        },
        { timeout: 5_000, interval: 10 },
      );
      expect(run.outcome).toBe("failed");
      expect(run.detail).toContain("orphaned");
    } finally {
      await scheduler.stop();
    }
  });
});

describe("the nightly's places step (beeline-0oj)", () => {
  const failing = (async () => {
    throw new Error("getaddrinfo ENOTFOUND api.inaturalist.org");
  }) as unknown as typeof fetch;

  it("an unreachable places endpoint is reported, and the run goes on to promote", async () => {
    const { conn } = await jobDeps();
    // One observation naming a place the cache has never seen, so there is
    // something to ask for and the request actually fails.
    await conn.run("INSERT INTO sync_run (source, authenticated, completed_at) VALUES ('test', true, now())");
    await conn.run(
      `INSERT INTO observation_load (inat_id, sync_run_id, content, content_hash)
       VALUES (1, (SELECT max(entity_id) FROM sync_run), '{"id":1,"place_ids":[10]}', 'h1')`,
    );
    const summary = await refreshPlaces(conn, { requestDelayMs: 0, fetchImpl: failing });
    expect(summary).toMatch(/places fetch failed \(getaddrinfo ENOTFOUND/);
    expect(summary).toMatch(/promoting with the cache as it stands/);
  });

  it("says when there was nothing to ask, so the detail distinguishes quiet from broken", async () => {
    const { conn } = await jobDeps();
    expect(await refreshPlaces(conn, { requestDelayMs: 0, fetchImpl: failing })).toBe("places cache complete");
  });
});

describe("lastSyncStart (incremental watermark, beeline-bwy)", () => {
  const insertRun = (
    deps: Awaited<ReturnType<typeof jobDeps>>,
    startedAt: string,
    updatedSince: string | null,
  ) =>
    deps.conn.run(
      `INSERT INTO sync_run (source, authenticated, started_at, completed_at, updated_since)
       VALUES ('99706', true, TIMESTAMPTZ '${startedAt}', TIMESTAMPTZ '${startedAt}' + INTERVAL 10 MINUTE,
               ${updatedSince === null ? "NULL" : `TIMESTAMPTZ '${updatedSince}'`})`,
    );

  it("a windowed sweep does not advance the watermark past the last incremental run", async () => {
    const deps = await jobDeps();
    await insertRun(deps, "2026-08-01 09:00:00+00", null); // bootstrap sweep
    await insertRun(deps, "2026-08-02 09:00:00+00", "2026-08-01 08:00:00+00"); // incremental
    await insertRun(deps, "2026-08-20 21:00:00+00", null); // manual daytime sweep
    const at = await lastSyncStart(deps.db, "99706");
    expect(at?.toISOString()).toBe("2026-08-02T09:00:00.000Z");
  });

  it("with no incremental run yet, the latest completed sweep bootstraps the chain", async () => {
    const deps = await jobDeps();
    await insertRun(deps, "2026-08-01 09:00:00+00", null);
    await insertRun(deps, "2026-08-08 09:00:00+00", null);
    const at = await lastSyncStart(deps.db, "99706");
    expect(at?.toISOString()).toBe("2026-08-08T09:00:00.000Z");
  });
});

describe("/jobs page", () => {
  it("lists registered jobs and recent runs; run-now triggers a run", async () => {
    const deps = await jobDeps();
    const job: Job = {
      name: "manual",
      schedule: { kind: "dailyLA", hour: 2 },
      window: "night",
      run: async () => "pressed the button",
    };
    const inat: InatClient = {
      authorizeUrl: () => "unused",
      exchangeCode: () => Promise.reject(new Error("not under test")),
      identity: () => Promise.reject(new Error("not under test")),
    };
    const app = createApp({
      ...(await scratchPaths()),
      db: deps.db,
      config: { environment: "development", origin: "http://localhost:3054" },
      inat,
      resolveSession: async () => ({ personId: 1, login: "tester", iconUrl: null }),
      jobs: { list: [job], start: async (name) => (name === "manual" ? (await runJob(deps, job), true) : false) },
    });

    const before = await (await app.request("/jobs")).text();
    expect(before).toContain("manual");
    expect(before).toContain("daily at 2:00 Pacific");
    expect(before).toContain("No runs yet.");

    const post = await app.request("/jobs/run/manual", {
      method: "POST",
      headers: { origin: "http://localhost:3054" },
    });
    expect(post.status).toBe(302);

    const after = await (await app.request("/jobs")).text();
    expect(after).toContain("pressed the button");
    expect(after).toContain("succeeded");
  });

  it("shows each night step's latest run beside its peak this week, a month ago and three months ago (beeline-e1xg)", async () => {
    const deps = await jobDeps();
    // Synthetic history: one step on four nights, the oldest past the 90 days.
    const night = async (daysAgo: number, peak: number | null, failed = false) => {
      const [[runId]] = (await (await deps.conn.run(
        `INSERT INTO job_run (job_name, started_at, completed_at, outcome)
         VALUES ('legacy-export', now() - to_days(${daysAgo}), now() - to_days(${daysAgo}), 'succeeded') RETURNING entity_id`,
      )).getRows()) as [[number]];
      await deps.conn.run(
        `INSERT INTO job_step (job_run_id, step_number, label, started_at, duration_ms, cpu_ms, failed, rss_mb, peak_mb, duckdb_mb, heap_mb)
         VALUES ($1, 1, 'write the export', now() - to_days(${daysAgo}), 3953, 3900, $2, 1050, $3, 980, 17)`,
        [Number(runId), failed, peak] as never,
      );
    };
    // Synthetic, and growing: three months ago, a month ago, this week, and
    // two nights outside every window.
    await night(120, 900);
    await night(94, 1_100);
    await night(60, 1_300);
    await night(31, 1_350);
    await night(2, 1_470);
    expect(await stepTrend(deps.db)).toEqual([
      expect.objectContaining({
        job_name: "legacy-export",
        label: "write the export",
        last_duration_ms: 3953,
        last_failed: false,
        last_peak_mb: 1_470,
        last_duckdb_mb: 980,
        peak_week_mb: 1_470,
        peak_month_ago_mb: 1_350,
        peak_quarter_ago_mb: 1_100,
      }),
    ]);

    const app = createApp({
      ...(await scratchPaths()),
      db: deps.db,
      config: { environment: "development", origin: "http://localhost:3054" },
      inat: {
        authorizeUrl: () => "unused",
        exchangeCode: () => Promise.reject(new Error("not under test")),
        identity: () => Promise.reject(new Error("not under test")),
      },
      resolveSession: async () => ({ personId: 1, login: "tester", iconUrl: null }),
      jobs: { list: [], start: async () => false },
    });
    const page = await (await app.request("/jobs")).text();
    expect(page).toContain("Night steps over time");
    expect(page).toContain("write the export");
    expect(page).toContain("1,470 MB");
    expect(page).toContain("1,100 MB");
    expect(page).toContain(">4 s<");
  });

  it("says a step's length without ever reaching 60 seconds in a minute (CodeRabbit on the step trend)", () => {
    const d = en.jobs.duration;
    expect([850, 3_953, 59_949, 59_950, 119_600, 845_000].map(d)).toEqual([
      "850 ms", "4 s", "59.9 s", "1 min 0 s", "2 min 0 s", "14 min 5 s",
    ]);
  });

  it("outside development, /jobs is admin-only (beeline-6va)", async () => {
    const deps = await jobDeps();
    // The roster lives in the store now, not in config: a grant is a
    // person_admin row, and person 1 is the signed-in volunteer below.
    await deps.conn.run(`INSERT INTO person (entity_id, display_name) VALUES (1, 'A Volunteer')`);
    const grant = async (yes: boolean) => {
      await deps.conn.run(`DELETE FROM person_admin`);
      if (yes) await deps.conn.run(`INSERT INTO person_admin (person_id) VALUES (1)`);
    };
    await grant(false);
    const inat: InatClient = {
      authorizeUrl: () => "unused",
      exchangeCode: () => Promise.reject(new Error("not under test")),
      identity: () => Promise.reject(new Error("not under test")),
    };
    const paths = await scratchPaths();
    const appFor = () =>
      createApp({
        ...paths,
        db: deps.db,
        config: { environment: "sandbox", origin: "https://beeline.example" },
        inat,
        resolveSession: async () => ({ personId: 1, login: "volunteer", iconUrl: null }),
        jobs: { list: [], start: async () => true },
      });

    const gated = appFor();
    expect((await gated.request("/jobs")).status).toBe(403);
    expect((await gated.request("/beeline-admin")).status).toBe(403);
    const run = await gated.request("/jobs/run/nightly-pipeline", {
      method: "POST",
      headers: { origin: "https://beeline.example" },
    });
    expect(run.status).toBe(403);
    // The nav links to the admin surface disappear with the access; the
    // glossary is a page a plain volunteer can still reach.
    const volunteerNav = await (await gated.request("/glossary")).text();
    expect(volunteerNav).not.toContain(`href="/jobs"`);
    expect(volunteerNav).not.toContain(`href="/beeline-admin"`);
    expect(volunteerNav).not.toContain(`href="/design"`);
    expect(volunteerNav).toContain(`href="/glossary"`);
    // /design is off the nav but not walled off: it reads no records, so a
    // volunteer who follows a link to it gets the page.
    expect((await gated.request("/design")).status).toBe(200);

    await grant(true);
    const admin = appFor();
    expect((await admin.request("/jobs")).status).toBe(200);
    // An admin reaches Jobs and Design from the admin page, not the menu (beeline-dha8.3).
    const adminPage = await (await admin.request("/beeline-admin")).text();
    expect(adminPage).toContain(`<a href="/jobs">`);
    expect(adminPage).toContain(`<a href="/design">`);
  });
});

describe("the nightly and a refused sample snapshot (beeline-hrw)", () => {
  it("fails the run after the store steps have run, so job health says so", async () => {
    const deps = await jobDeps();
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { SAMPLE_FIELDS } = await import("../src/sample-change.js");
    const { writeOldSnapshot } = await import("./helpers.js");
    const dir = await mkdtemp(join(tmpdir(), "nightly-refused-"));
    const samplePaths = { log: join(dir, "sample-change.csv"), state: join(dir, "sample-state.csv") };
    // A snapshot naming samples this store has never held: the store is
    // empty, so every row is unclaimed and the pass refuses it.
    const fields = Object.fromEntries(SAMPLE_FIELDS.map((f) => [f, ""])) as Record<(typeof SAMPLE_FIELDS)[number], string>;
    await writeOldSnapshot(samplePaths.state, [
      { id: "", collector: "name:Ada Adams", sample_number: "8", date_start: "2026-05-15", fields: { ...fields, collector: "name:Ada Adams", sample_number: "8", date_start: "2026-05-15" } },
      { id: "", collector: "name:Cleo Cortez", sample_number: "9", date_start: "2026-04-20", fields: { ...fields, collector: "name:Cleo Cortez", sample_number: "9", date_start: "2026-04-20" } },
    ]);
    const steps: string[] = [];
    const job: Job = {
      name: "nightly-pipeline",
      schedule: { kind: "dailyLA", hour: 2 },
      window: "night",
      run: (ctx: JobContext) => {
        const wrapped: JobContext = {
          ...ctx,
          step: (label, fn, failed) => {
            steps.push(label);
            return ctx.step(label, fn, failed);
          },
        };
        return pipelineTail(wrapped, [], join(dir, "person-change.csv"), samplePaths, undefined, {
          demDir: join(dir, "dem"),
          gazetteerPath: join(dir, "gazetteer.duckdb"),
        });
      },
    };
    await runJob(deps, job);
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("failed");
    expect(run.detail).toMatch(/sample history not recorded: .*another store's snapshot: 2 of its 2 rows/);
    // Elevation ran before the failure was raised: the refusal gates nothing the store needs.
    expect(steps).toContain("derive elevations");
    expect(steps.indexOf("derive elevations")).toBeGreaterThan(steps.indexOf("record sample changes"));
    // And the tiles it needs were fetched just before it (beeline-z08).
    expect(steps.indexOf("fetch elevation tiles")).toBe(steps.indexOf("derive elevations") - 1);
    // Areas are found after elevations, then localities are named, and a
    // machine with no gazetteer says so for each (beeline-9jd4, beeline-7i6).
    expect(steps.indexOf("find areas")).toBe(steps.indexOf("derive elevations") + 1);
    expect(steps.indexOf("name localities")).toBe(steps.indexOf("find areas") + 1);
    // The taxon cache is filled after the store's other steps and before the
    // refusal fails the run, so the refusal neither skips it nor waits on it.
    expect(steps.indexOf("fetch taxa")).toBe(steps.indexOf("name localities") + 1);
    // The stored observation fields, places and localities are checked after the places are fetched and before
    // promotion refreshes them, so a copy a writer forgot to refresh is seen. The stored methods are checked next to last, and
    // the nodes staff's expert marks cover last of all (beeline-jwjf).
    expect(steps.at(-1)).toBe("check expert coverage");
    expect(steps.at(-2)).toBe("check stored sample methods");
    expect(steps.indexOf("check stored observation fields")).toBe(steps.indexOf("fetch places") + 1);
    expect(steps.indexOf("check stored observation places")).toBe(steps.indexOf("check stored observation fields") + 1);
    expect(steps.indexOf("check stored observation localities")).toBe(steps.indexOf("check stored observation places") + 1);
    expect(steps.indexOf("promote observations")).toBe(steps.indexOf("check stored observation localities") + 1);
    expect(steps.indexOf("check stored sample methods")).toBe(steps.indexOf("fetch taxa") + 1);
    expect(run.detail).toContain("taxa cache complete");
    expect(run.detail).toContain("areas: no gazetteer on this machine");
    expect(run.detail).toContain("localities: no gazetteer on this machine");
    // And the snapshot is untouched: the refusal restates nothing.
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(samplePaths.state, "utf8")).toContain("name:Ada Adams");
  });
});

describe("the nightly and a county from the coordinates (beeline-313x)", () => {
  it("writes the county and records it in the sample log as the coordinates' doing", async () => {
    const deps = await jobDeps();
    const { mkdtemp, readFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "nightly-county-"));
    const samplePaths = { log: join(dir, "sample-change.csv"), state: join(dir, "sample-state.csv") };
    const gazetteerPath = join(dir, "gazetteer.duckdb");
    await buildTestGazetteer(gazetteerPath, "build-county");
    await deps.conn.run(`INSERT INTO person (display_name) VALUES ('Ada Adams')`);
    // An active sample still to print, in Benton County by its point, which
    // carries the fixture's "BentonCo".
    const id = await insertCleanSample(deps.conn, { inat_observation_id: "1001" }, { latitude: "44.50", longitude: "-123.60" });
    const steps: string[] = [];
    const job: Job = {
      name: "nightly-pipeline",
      schedule: { kind: "dailyLA", hour: 2 },
      window: "night",
      run: (ctx: JobContext) =>
        pipelineTail(
          { ...ctx, step: (label, fn) => (steps.push(label), ctx.step(label, fn)) },
          [], join(dir, "person-change.csv"), samplePaths, undefined,
          { demDir: join(dir, "dem"), gazetteerPath },
        ),
    };
    await runJob(deps, job);
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("succeeded");
    expect(run.detail).toContain("1 county(ies) written from the coordinates");
    expect(steps.indexOf("record county changes")).toBe(steps.indexOf("find areas") + 1);
    // A clean store passes the closing checks on the stored observation fields, the stored methods and the expert coverage.
    expect(steps.at(-1)).toBe("check expert coverage");
    const sample = await deps.db.selectFrom("sample").select("county").where("entity_id", "=", id).executeTakeFirstOrThrow();
    expect(sample.county).toBe("Benton");
    // The first pass baselined the log; the county is the second pass's, and
    // says where it came from.
    const log = (await storedSampleChangesText(deps.conn));
    expect(log).toMatch(/,county,BentonCo,Benton,,coordinates,/);
  });
});

describe("the nightly and the stored methods (beeline-ni5m.15)", () => {
  it("fails, naming how many and never which, when a sample's method disagrees with its method as written", async () => {
    const deps = await jobDeps();
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "nightly-methods-"));
    const samplePaths = { log: join(dir, "sample-change.csv"), state: join(dir, "sample-state.csv") };
    await deps.conn.run(`INSERT INTO person (display_name) VALUES ('Ada Adams')`);
    const id = await insertCleanSample(deps.conn, { sample_number: "'SECRET-7'" });
    // A deliberately broken row: the text says aerial net and the stored method says vacuum.
    await deps.conn.run(`UPDATE sample_method SET method_code = 'vacuum' WHERE sample_id = ${id}`);
    const job: Job = {
      name: "nightly-pipeline",
      schedule: { kind: "dailyLA", hour: 2 },
      window: "night",
      run: (ctx: JobContext) =>
        pipelineTail(ctx, [], join(dir, "person-change.csv"), samplePaths, undefined, {
          demDir: join(dir, "dem"),
          gazetteerPath: join(dir, "gazetteer.duckdb"),
        }),
    };
    await runJob(deps, job);
    const run = await deps.db.selectFrom("job_run").selectAll().executeTakeFirstOrThrow();
    expect(run.outcome).toBe("failed");
    expect(run.detail).toContain("1 sample(s) have a method, trap count, effort or kind out of step with what they say (method: 1)");
    expect(run.detail).not.toContain("SECRET-7");
  });
});

describe("the closing checks on expert marks", () => {
  it("turn a failure of the name check into a message, but never a stopped run", async () => {
    const { closingExpertChecks } = await import("../src/app/jobs/registry.js");
    const conn = {} as never;
    const ok = async () => null;
    const boom = async () => {
      throw new Error("disk full");
    };
    expect(await closingExpertChecks(conn, undefined, { coverage: ok, names: boom })).toBe("determiner names not checked (disk full)");
    expect(await closingExpertChecks(conn, new AbortController().signal, { coverage: async () => "repaired", names: ok })).toBe("repaired");
    const stopped = new AbortController();
    stopped.abort();
    await expect(closingExpertChecks(conn, stopped.signal, { coverage: ok, names: boom })).rejects.toThrow("disk full");
  });
});
