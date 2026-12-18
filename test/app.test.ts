import { describe, expect, it } from "vitest";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { noSession } from "../src/app/session.js";
import { createMemoryDb, currentSeasonDate, insertCleanSample, scratchPaths } from "./helpers.js";
import { DESIGN_SECTIONS } from "../src/app/views/design/shell.js";
import { en } from "../src/app/messages/en.js";
import { OLD_BEELINE_ORIGIN } from "../src/app/old-beeline.js";

const unusedInat: InatClient = {
  authorizeUrl: () => "https://inat.example/authorize",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

async function appOnMemoryDb(sessionLogin: string | null) {
  const { instance, conn } = await createMemoryDb();
  await conn.run(`INSERT INTO person (display_name) VALUES ('Test Person')`);
  await insertCleanSample(conn);
  const db = createKysely(instance);
  const resolveSession = sessionLogin === null ? noSession : async () => ({ personId: 1, login: sessionLogin, iconUrl: null });
  return createApp({
    ...(await scratchPaths()),
    db,
    config: { environment: "development" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession,
  });
}

describe("app scaffold", () => {
  it("health check is public", async () => {
    const app = await appOnMemoryDb(null);
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
  });

  // beeline-yq65: a test that left out a path used to write into the
  // developer's own data/ files. Each one left out is refused by name.
  it("refuses, under a test, to fall back to the deployment's own files", async () => {
    const { instance, conn } = await createMemoryDb();
    await conn.run(`INSERT INTO person (display_name) VALUES ('Test Person')`);
    const deps = {
      db: createKysely(instance),
      config: { environment: "development" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId: 1, login: "tester", iconUrl: null }),
    };
    const paths = await scratchPaths();
    for (const [name, file] of [
      ["correctionsPath", "data/corrections.csv"],
      ["personOverlayPath", "data/person-overlay.csv"],
      ["sampleOverlayPath", "data/sample-overlay.csv"],
      ["personChangesPath", "data/person-change.csv"],
      ["sampleChangesPath", "data/sample-change.csv"],
      ["sampleStatePath", "data/sample-state.csv"],
      ["printRunsDir", "data/print-runs"],
      ["uploadsDir", "data/uploads"],
      ["registryMarkPath", "data/registry-mark.json"],
    ] as const) {
      expect(() => createApp({ ...deps, ...paths, [name]: undefined }), name).toThrow(`deployment's own ${file}:`);
    }
    // The exports are only read, so the refusal waits for a request for them.
    const app = createApp({ ...deps, ...paths });
    const res = await app.request("/exports");
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("deployment&#39;s own data/exports:");
  });

  // beeline-2c3.17. Fly restarts a machine whose health check fails, so this
  // has to fail exactly when a restart is the right answer — and a process
  // listening happily over a store it cannot read is that case. It used to
  // answer `ok` from a bare handler, which could not tell the two apart.
  it("the health check reads the store, and says so when it cannot", async () => {
    const { instance, conn } = await createMemoryDb();
    const db = createKysely(instance);
    const app = createApp({
      ...(await scratchPaths()),
      db,
      config: { environment: "development" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: noSession,
    });
    expect((await app.request("/healthz")).status).toBe(200);

    // Close the store under the running app — the shape of the real failure:
    // the process is up and listening, and the database is not there for it.
    conn.closeSync();
    instance.closeSync();
    const res = await app.request("/healthz");
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("store unreadable");
  });

  // beeline-6td: deliberately a separate endpoint from /healthz. A stale job
  // must never restart the machine — that loses the running process to fix
  // something a restart cannot fix.
  it("job staleness is reported apart from liveness, and never fails /healthz", async () => {
    const { instance, conn } = await createMemoryDb();
    const db = createKysely(instance);
    const jobs = [{
      name: "nightly-pipeline",
      schedule: { kind: "dailyLA" as const, hour: 2 },
      window: "night" as const,
      run: async () => {},
    }];
    const app = createApp({
      ...(await scratchPaths()),
      db,
      config: { environment: "development" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: noSession,
      jobs: { list: jobs, start: async () => false },
    });

    // Never run: a registered job with no history at all.
    let res = await app.request("/healthz/jobs");
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("nightly-pipeline: never-run");

    await conn.run(`INSERT INTO job_run (job_name, started_at, completed_at, outcome, detail)
                    VALUES ('nightly-pipeline', now() - INTERVAL 2 HOUR, now(), 'succeeded', '48 fetched')`);
    expect((await app.request("/healthz/jobs")).status).toBe(200);

    await conn.run(`INSERT INTO job_run (job_name, started_at, completed_at, outcome, detail)
                    VALUES ('nightly-pipeline', now(), now(), 'failed', 'Out of Memory Error: 8.0 MiB')`);
    res = await app.request("/healthz/jobs");
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).toContain("nightly-pipeline: failing");
    // And NOT the reason. job_run.detail is whatever a caught Error said, and
    // those come from DuckDB, the filesystem and the iNat API — a constraint
    // violation quotes the offending value, so a failure in person promotion
    // would put a volunteer's name on an endpoint anyone can read. The alarm
    // is public; the diagnosis is behind /jobs.
    expect(body).not.toContain("Out of Memory");
    expect(body).toContain("See /jobs");

    // The whole point: liveness is untouched by any of that.
    expect((await app.request("/healthz")).status).toBe(200);
  });

  it("credits the outside data sources in the footer, signed in or not (beeline-7i6)", async () => {
    // The licences of GeoNames, OpenStreetMap, BC and the Copernicus DEM ask
    // for credit wherever their data appears; a footer on every page gives it.
    for (const login of ["testuser", null]) {
      const res = await (await appOnMemoryDb(login)).request(login === null ? "/auth/login" : "/");
      const body = await res.text();
      expect(body, String(login)).toContain(`class="site-footer"`);
      expect(body, String(login)).toContain("© OpenStreetMap contributors");
      expect(body, String(login)).toContain("Copernicus DEM GLO-30");
      expect(body, String(login)).toContain("Ecdysis and the collections that publish through it");
      expect(body, String(login)).toContain(`href="https://github.com/melittologist/beeline"`);
    }
  });

  it("tokens stylesheet is public and carries MD3 color roles", async () => {
    const app = await appOnMemoryDb(null);
    const res = await app.request("/tokens.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    const css = await res.text();
    expect(css).toContain("--md-sys-color-primary:");
    expect(css).toContain("prefers-color-scheme: dark");
    // MD3 generates error and stops; warning and success are ours (/design/color).
    expect(css).toContain("--md-sys-color-warning-container:");
    expect(css).toContain("--md-sys-color-success-container:");
  });

  it("a seed query regenerates the palette, and a bad one falls back", async () => {
    const app = await appOnMemoryDb(null);
    const reseeded = await (await app.request("/tokens.css?seed=%23264653")).text();
    const fallback = await (await app.request("/tokens.css?seed=octarine")).text();
    const base = await (await app.request("/tokens.css")).text();
    expect(reseeded).toContain("seed #264653");
    expect(reseeded).not.toBe(base);
    expect(fallback).toBe(base);
  });

  it("no session means no page — every data route is gated", async () => {
    const app = await appOnMemoryDb(null);
    for (const path of ["/", "/design", "/glossary", "/how-it-works", "/nomenclature", "/anything-not-registered"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(401);
      const body = await res.text();
      expect(body).toContain("Sign in");
      // beeline-2u8: the front door says which instance this is, before
      // anyone signs in and mistakes a sandbox for the real thing.
      expect(body).toContain("development instance — data here may be blown away");
    }
  });

  it("a session reaches the home page, which reads the database", async () => {
    const app = await appOnMemoryDb("testuser");
    const res = await app.request("/");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<!doctype html>");
    expect(body).toContain("testuser");
  });

  it("offers sign-out only where there is a session to end", async () => {
    // A real cookie session gets the button…
    const real = await appOnMemoryDb("testuser");
    expect(await (await real.request("/")).text()).toContain("/auth/logout");

    // …and a BEELINE_DEV_LOGIN session does not, because that resolver
    // ignores cookies: the button would delete a row nobody reads and leave
    // you signed in (beeline-2c3.27).
    const { instance, conn } = await createMemoryDb();
    await conn.run(`INSERT INTO person (display_name) VALUES ('Dev Person')`);
    const stubbed = createApp({
      ...(await scratchPaths()),
      db: createKysely(instance),
      config: { environment: "development" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId: 1, login: "devuser", iconUrl: null, stub: true }),
    });
    const body = await (await stubbed.request("/")).text();
    expect(body).not.toContain("/auth/logout");
    expect(body).toContain("BEELINE_DEV_LOGIN");
  });

  it("non-production environments announce themselves", async () => {
    const app = await appOnMemoryDb("testuser");
    const body = await (await app.request("/")).text();
    expect(body).toContain("env-banner");
    expect(body).toContain("blown away");
    expect(body).not.toContain("melittologist.org");
  });

  it("the sandbox says where Beeline is now, before and after signing in (beeline-83b8.15)", async () => {
    for (const resolveSession of [noSession, async () => ({ personId: 1, login: "testuser", iconUrl: null })]) {
      const { instance, conn } = await createMemoryDb();
      await conn.run(`INSERT INTO person (display_name) VALUES ('Test Person')`);
      const sandbox = createApp({
        ...(await scratchPaths()),
        db: createKysely(instance),
        config: { environment: "sandbox" as const, origin: "https://beeline.fly.dev" },
        inat: unusedInat,
        resolveSession,
      });
      const body = await (await sandbox.request("/")).text();
      expect(body).toContain("env-banner");
      expect(body).toContain("This is the sandbox, not Beeline. Changes made here are not kept. Beeline is at melittologist.org.");
      expect(body).not.toContain("blown away");
    }
  });

  it("the string-proofing page renders every catalog entry with visible slots", async () => {
    const app = await appOnMemoryDb("testuser");
    const res = await app.request("/design/messages");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("qc.waitingHeading");
    expect(body).toContain("qcInstructions.locality_format");
    expect(body).toContain("glossary.entries.sample.definition");
  });

  it("the QC-state proofing page renders every fixture state", async () => {
    const app = await appOnMemoryDb("testuser");
    const res = await app.request("/design/qc");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("All clear, nothing waiting");
    expect(body).toContain("Still at 0 specimens");
    expect(body).toContain("No sample number");
    expect(body).toContain("never synced");
    expect(body).toContain("OBAS-00657");
    expect(body).toContain("blocks printing");
    expect(body).toContain("https://www.inaturalist.org/observations/123456789");
    // Samples are in sections of the Samples table, by issue, and those only waiting on labels last (beeline-kkzd).
    expect(body).toContain("Labels on their way");
    expect(body).toContain("Location not precise enough");
  });

  it("every design section is reachable, so none can be orphaned", async () => {
    const app = await appOnMemoryDb("testuser");
    for (const section of DESIGN_SECTIONS) {
      const res = await app.request(section.path);
      expect(res.status, section.path).toBe(200);
      // Each page carries the nav, so a section that renders is a section
      // you can get back out of.
      expect(await res.text(), section.path).toContain(`href="/design/color"`);
    }
  });

  it("the component library page renders its island tag", async () => {
    const app = await appOnMemoryDb("testuser");
    const body = await (await app.request("/design/components")).text();
    expect(body).toContain("<demo-counter>");
    // Set by construction, not by eye: subgenus parenthesised and italic,
    // the rank abbreviation upright (/design/names).
    expect(body).toContain("<i>Bombus</i> (<i>Psithyrus</i>)");
    expect(body).toContain("<i>Andrena</i> sp.");
  });

  it("the component library page has an entry for the scope toggle and one for the segmented field", async () => {
    const app = await appOnMemoryDb("testuser");
    const body = await (await app.request("/design/components")).text();
    expect(body).toContain("<h3>Scope toggle</h3>");
    expect(body).toContain('<nav class="segmented" aria-label="Whose records">');
    expect(body).toContain("<h3>Segmented field</h3>");
    expect(body).toContain('<fieldset class="field segmented-field"><legend>Labels</legend>');
    expect(body).toContain("applies at once");
    expect(body).toContain("waits for Apply");
  });

  it("the names guide puts a common name in the scientific name's tooltip through TaxonName, and shows no more than the name", async () => {
    const app = await appOnMemoryDb("testuser");
    const body = await (await app.request("/design/names")).text();
    expect(body).toContain(
      `<span class="taxon" title="woolly sunflower"><i>Eriophyllum</i> <i>lanatum</i><span class="visually-hidden">, woolly sunflower</span></span>`,
    );
    expect(body).not.toContain("line of its own");
  });

  it("the pattern library's old paths redirect", async () => {
    const app = await appOnMemoryDb("testuser");
    for (const [from, to] of [
      ["/patterns", "/design"],
      ["/patterns/messages", "/design/messages"],
      ["/patterns/qc", "/design/qc"],
    ]) {
      const res = await app.request(from!);
      expect(res.status, from).toBe(301);
      expect(res.headers.get("location"), from).toBe(to);
    }
  });

  // gh-250: a host identified on iNaturalist to a taxon Beeline has no name
  // for was drawn as "none", beside a flag saying the host is not a plant.
  it("shows a sample's host Beeline has no name for as its iNaturalist taxon, on the front page and on /samples", async () => {
    const { instance, conn } = await createMemoryDb();
    const [[person]] = (await (
      await conn.run(`INSERT INTO person (display_name) VALUES ('Test Person') RETURNING entity_id`)
    ).getRows()) as [[number]];
    const unnamed = await insertCleanSample(conn, { collector_id: String(person), sample_number: "'1'" });
    const none = await insertCleanSample(conn, { collector_id: String(person), sample_number: "'2'" });
    await conn.run(`UPDATE sample SET host_inat_taxon_id = 47126, host_name_as_observed = NULL, host_rank = NULL WHERE entity_id = ${unnamed}`);
    await conn.run(`UPDATE sample SET host_inat_taxon_id = NULL, host_name_as_observed = NULL, host_rank = NULL WHERE entity_id = ${none}`);
    const app = createApp({
      ...(await scratchPaths()),
      db: createKysely(instance),
      config: { environment: "development" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId: person, login: "testuser", iconUrl: null }),
    });
    for (const path of ["/", "/samples"]) {
      const body = await (await app.request(path)).text();
      expect(body, path).toContain(`<a href="https://www.inaturalist.org/taxa/47126">${en.qc.hostUnnamed(47126)}</a>`);
      // The sample with no host at all is still drawn as absent.
      expect(body, path).toContain(`<span class="visually-hidden">${en.absence.none}</span>`);
    }
  });

  it("shows a host Beeline has no name for as its iNaturalist taxon, not as absent", async () => {
    const { instance, conn } = await createMemoryDb();
    const [[person]] = (await (
      await conn.run(`INSERT INTO person (display_name) VALUES ('Test Person') RETURNING entity_id`)
    ).getRows()) as [[number]];
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${person}, 501, 'testuser')`);
    await conn.run(
      `INSERT INTO observation_field (inat_id, observed_on, user_id, user_login, sample_number_raw, specimen_count_raw, host_taxon_id)
       VALUES (777001, DATE '${currentSeasonDate(8, 30)}', 501, 'testuser', '1', '0', 47126),
              (777002, DATE '${currentSeasonDate(8, 30)}', 501, 'testuser', '2', '0', NULL)`,
    );
    const app = createApp({
      ...(await scratchPaths()),
      db: createKysely(instance),
      config: { environment: "development" as const, origin: "http://localhost:3054" },
      inat: unusedInat,
      resolveSession: async () => ({ personId: person, login: "testuser", iconUrl: null }),
    });
    const body = await (await app.request("/")).text();
    // Both observations are on the page, as still at 0 specimens.
    expect(body).toContain(`href="https://www.inaturalist.org/taxa/47126"`);
    expect(body).toContain(en.qc.hostUnnamed(47126));
    // The observation with no host at all is still drawn as absent.
    expect(body).toContain(en.qc.hostNone);
  });


  // beeline-kgwd: the process for volunteers, in the menu and linked from the
  // front page, and every link in it lands somewhere real.
  it("how Beeline works is volunteer-facing, and every link on it resolves", async () => {
    const app = await appOnMemoryDb("testuser");
    const res = await app.request("/how-it-works");
    expect(res.status).toBe(200);
    const body = await res.text();
    for (const step of en.howItWorks.steps) expect(body).toContain(step.heading);
    expect(body).toContain(en.howItWorks.whenHeading);
    // The page's own links, not the menu's around it.
    const content = body.slice(body.indexOf('<ol class="steps">'), body.lastIndexOf("</ul>"));
    const hrefs = [...content.matchAll(/<a href="([^"]+)">/g)].map((mm) => mm[1]!);
    expect(hrefs.length).toBeGreaterThan(5);
    for (const href of hrefs) {
      if (href.startsWith("/glossary#")) {
        expect(Object.keys(en.glossary.entries), href).toContain(href.slice("/glossary#".length));
      } else if (href.startsWith("/")) {
        const linked = await app.request(href);
        expect(linked.status, href).toBe(200);
      }
    }
    // The one address off the site comes from the module that owns it.
    expect(hrefs.filter((h) => !h.startsWith("/"))).toEqual([OLD_BEELINE_ORIGIN]);
    const front = await (await app.request("/")).text();
    expect(front).toContain(`href="/how-it-works"`);
    expect(front).toContain(en.qc.howItWorksLink);
  });

  it("the calendar is behind the gate, in the menu, and frames the program's Google Calendar", async () => {
    expect((await (await appOnMemoryDb(null)).request("/calendar")).status).toBe(401);
    const app = await appOnMemoryDb("someone");
    const res = await app.request("/calendar");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(en.calendar.heading);
    expect(body).toContain("https://calendar.google.com/calendar/embed?src=oregonstate.edu_igc7gl5p7kkg1hjin0j2ao3lpc%40group.calendar.google.com");
    expect(body).toContain("ctz=America%2FLos_Angeles");
    // One frame, the agenda view, at every width.
    expect(body.match(/<iframe/g)).toHaveLength(1);
    expect(body).toContain("mode=AGENDA");
    expect(body).not.toContain("mode=MONTH");
    // In the menu for everyone, not in the header nav.
    const home = await (await app.request("/")).text();
    const menu = home.slice(home.indexOf(`aria-label="${en.layout.more}"`));
    expect(menu).toContain(`href="/calendar"`);
    expect(home.slice(0, home.indexOf(`aria-label="${en.layout.more}"`))).not.toContain(`href="/calendar"`);
  });

  it("the glossary is volunteer-facing, and every linked term resolves to an anchor", async () => {
    const app = await appOnMemoryDb("testuser");
    const glossary = await (await app.request("/glossary")).text();
    for (const slug of Object.keys(en.glossary.entries)) {
      expect(glossary, slug).toContain(`id="${slug}"`);
    }
    // Anything that links into the glossary must land somewhere real.
    const linking = await (await app.request("/design/components")).text();
    const targets = [...linking.matchAll(/href="\/glossary#([^"]+)"/g)].map((mm) => mm[1]!);
    expect(targets.length).toBeGreaterThan(0);
    for (const slug of targets) {
      expect(Object.keys(en.glossary.entries), slug).toContain(slug);
    }
  });
});

// beeline-m9o. Registered first, so no route can be added without them —
// asserted here on a public page, a signed-out page, and a dead end, since
// those are three different paths through createApp.
describe("security headers", () => {
  it("every response carries the policy, signed in or out, found or not", async () => {
    const signedOut = await appOnMemoryDb(null);
    const signedIn = await appOnMemoryDb("someone");
    for (const res of [
      await signedOut.request("/healthz"),
      await signedOut.request("/samples"),
      await signedIn.request("/"),
      await signedIn.request("/no/such/page"),
    ]) {
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      // Inline style attributes, yes (the /design pages use them); inline
      // <style> elements and inline script, no.
      expect(csp).toContain("style-src-attr 'unsafe-inline'");
      expect(csp).not.toMatch(/(script|style)-src 'self'[^;]*'unsafe-inline'/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  // beeline-2zej.1.12: the calendar page frames Google Calendar, and only it.
  it("only the calendar page may frame Google Calendar", async () => {
    const app = await appOnMemoryDb("someone");
    const calendar = await app.request("/calendar");
    const csp = calendar.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-src https://calendar.google.com;");
    expect(csp).toContain("frame-ancestors 'none'");
    for (const path of ["/", "/glossary", "/no/such/page"]) {
      const other = (await app.request(path)).headers.get("content-security-policy") ?? "";
      expect(other, path).toContain("frame-src 'none'");
      expect(other, path).not.toContain("calendar.google.com");
    }
  });

  it("keeps the same-origin referrer the error page's way back reads", async () => {
    const app = await appOnMemoryDb("someone");
    const res = await app.request("/no/such/page");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  it("sends HSTS only outside development", async () => {
    const dev = await appOnMemoryDb(null);
    expect((await dev.request("/healthz")).headers.get("strict-transport-security")).toBeNull();
    const { instance } = await createMemoryDb();
    const prod = createApp({
      ...(await scratchPaths()),
      db: createKysely(instance),
      config: { environment: "sandbox" as const, origin: "https://beeline.fly.dev" },
      inat: unusedInat,
      resolveSession: noSession,
    });
    expect((await prod.request("/healthz")).headers.get("strict-transport-security")).toContain("max-age=");
  });
});
