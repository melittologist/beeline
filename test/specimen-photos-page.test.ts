import { beforeEach, describe, expect, test } from "vitest";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createKysely } from "../src/db.js";
import type { InatClient } from "../src/app/auth.js";
import { createApp } from "../src/app/server.js";
import { inatThumbnailUrl } from "../src/app/inat-photo.js";
import { syncSpecimenField, type SpecimenNumberField } from "../src/sync-specimen-observations.js";
import { en } from "../src/app/messages/en.js";
import { createMemoryDb, currentSeasonDate, insertCleanSample, scratchPaths } from "./helpers.js";

/**
 * The iNaturalist photos on a specimen's page (beeline-xydp): shown for the specimens an observation links to, each
 * with its credit and a link to its observation, whatever its licence, and never on /determinations.
 */

const unusedInat: InatClient = {
  authorizeUrl: () => "unused",
  exchangeCode: () => Promise.reject(new Error("not under test")),
  identity: () => Promise.reject(new Error("not under test")),
};

const WABA: SpecimenNumberField = { fieldId: 18116, fieldName: "WABA", atlasCode: "WaBA" };
const CATALOG: SpecimenNumberField = { fieldId: 2876, fieldName: "Catalog Number", atlasCode: null };
const ADA_INAT = 100;

let conn: DuckDBConnection;
let instance: Awaited<ReturnType<typeof createMemoryDb>>["instance"];

function observation(
  id: number,
  value: string,
  photos: Array<{ url: string; attribution: string | null; license_code?: string | null }>,
  taxon?: { id: number; name: string; rank: string; preferred_common_name?: string } | null,
) {
  return {
    ...(taxon === undefined ? {} : { taxon }),
    id,
    uuid: `uuid-${id}`,
    observed_on: currentSeasonDate(7, 20),
    user: { id: ADA_INAT, login: "ada" },
    ofvs: [{ field_id: WABA.fieldId, name: WABA.fieldName, value }],
    photos: photos.map((p, i) => ({ id: id * 10 + i, license_code: null, ...p })),
  };
}

const fetched = (results: unknown[]) =>
  (async () => new Response(JSON.stringify({ results, total_results: results.length }), { status: 200 })) as unknown as typeof fetch;

async function fetchPhotos(results: unknown[]) {
  await syncSpecimenField(conn, WABA, { token: "test-jwt", perPage: 50, pageDelayMs: 0, fetchImpl: fetched(results) });
}

async function scene(signedInAs: "ada" | "bob" | "staff" = "ada") {
  const [[ada]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Ada Adams') RETURNING entity_id`)).getRows()) as [[number]];
  await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) VALUES (${ada}, ${ADA_INAT}, 'ada')`);
  const [[bob]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Bob Barnes') RETURNING entity_id`)).getRows()) as [[number]];
  const [[staff]] = (await (await conn.run(`INSERT INTO person (display_name) VALUES ('Sam Staff') RETURNING entity_id`)).getRows()) as [[number]];
  await conn.run(`INSERT INTO person_admin (person_id) VALUES (${staff})`);
  const reader = { ada, bob, staff }[signedInAs];
  const sample = await insertCleanSample(conn, {
    collector_id: String(ada),
    atlas_id: `(SELECT entity_id FROM program WHERE code = 'WaBA')`,
    sample_number: "'25012345'",
    state_province: "'WA'",
  });
  await conn.run(
    `INSERT INTO specimen (sample_id, specimen_number, field_number) VALUES (${sample}, 1, '25012345'), (${sample}, 2, '25012346')`,
  );
  const idOf = async (n: string) =>
    ((await (await conn.run(`SELECT entity_id FROM specimen WHERE field_number = '${n}'`)).getRows()) as [[number]])[0]![0];
  const app = createApp({
    ...(await scratchPaths()),
    db: createKysely(instance),
    config: { environment: "sandbox" as const, origin: "http://localhost:3054" },
    inat: unusedInat,
    resolveSession: async () => ({ personId: reader, login: signedInAs, iconUrl: null }),
  });
  return { app, first: await idOf("25012345"), second: await idOf("25012346") };
}

const page = async (app: Awaited<ReturnType<typeof scene>>["app"], path: string) => {
  const res = await app.request(path);
  expect(res.status, path).toBe(200);
  return res.text();
};

beforeEach(async () => {
  ({ conn, instance } = await createMemoryDb());
});

describe("the thumbnail's address", () => {
  test("a query string after the file name keeps its place and the size still changes", () => {
    expect(inatThumbnailUrl("https://static.inaturalist.org/photos/123/square.jpg?1234")).toBe("https://static.inaturalist.org/photos/123/small.jpg?1234");
  });

  test("the small size replaces the square one, whichever host serves it", () => {
    expect(inatThumbnailUrl("https://static.inaturalist.org/photos/123/square.jpg")).toBe("https://static.inaturalist.org/photos/123/small.jpg");
    expect(inatThumbnailUrl("https://inaturalist-open-data.s3.amazonaws.com/photos/9/square.jpeg")).toBe(
      "https://inaturalist-open-data.s3.amazonaws.com/photos/9/small.jpeg",
    );
  });

  test("any other address is left as it is", () => {
    for (const url of [
      "https://static.inaturalist.org/photos/123/medium.jpg",
      "https://static.inaturalist.org/photos/square.jpg/original.jpg",
      "not an address",
    ]) expect(inatThumbnailUrl(url)).toBe(url);
  });
});

describe("the specimen page", () => {
  test("shows each photo of a linked observation, small, with its credit, linked to the observation", async () => {
    const { app, first } = await scene();
    await fetchPhotos([
      observation(700001, "25012345", [
        { url: "https://inaturalist-open-data.s3.amazonaws.com/photos/11/square.jpg", attribution: "(c) Ada Adams, some rights reserved (CC BY-NC)", license_code: "cc-by-nc" },
        { url: "https://static.inaturalist.org/photos/12/square.jpg", attribution: "(c) Ada Adams, all rights reserved" },
      ]),
    ]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).toContain(en.record.specimen.photos.heading);
    // Both licences are shown, each at the small size.
    expect(body).toContain("https://inaturalist-open-data.s3.amazonaws.com/photos/11/small.jpg");
    expect(body).toContain("https://static.inaturalist.org/photos/12/small.jpg");
    expect(body).not.toContain("/square.jpg");
    // The two photos carry different credits, so each is said once, on the observation's line.
    expect(body.split("(c) Ada Adams, some rights reserved (CC BY-NC)").length - 1).toBe(1);
    expect(body.split("(c) Ada Adams, all rights reserved").length - 1).toBe(1);
    expect(body).toContain('href="https://www.inaturalist.org/observations/700001"');
  });

  test("says an observation's credit and link once however many photos it has", async () => {
    const { app, first } = await scene();
    const credit = "(c) Ada Adams, some rights reserved (CC BY-NC)";
    await fetchPhotos([
      observation(700007, "25012345", [1, 2, 3].map((n) => ({ url: `https://static.inaturalist.org/photos/6${n}/square.jpg`, attribution: credit }))),
    ]);
    const body = await page(app, `/specimens/${first}`);
    expect(body.split(credit).length - 1).toBe(1);
    expect(body.split(en.record.specimen.photos.observation(700007)).length - 1).toBe(1);
    expect(body.split("photos/6").length - 1).toBe(3);
  });

  test("shows nothing for a specimen no observation links to, and nothing of another specimen's photos", async () => {
    const { app, first, second } = await scene();
    await fetchPhotos([observation(700002, "25012345", [{ url: "https://static.inaturalist.org/photos/21/square.jpg", attribution: "(c) Ada Adams" }])]);
    expect(await page(app, `/specimens/${first}`)).toContain("photos/21/small.jpg");
    const other = await page(app, `/specimens/${second}`);
    expect(other).not.toContain("photos/21");
    expect(other).not.toContain(en.record.specimen.photos.heading);
  });

  test("an observation that matches no specimen is not shown, and one with no photos draws no section", async () => {
    const { app, first } = await scene();
    await fetchPhotos([
      observation(700003, "25999999", [{ url: "https://static.inaturalist.org/photos/31/square.jpg", attribution: "(c) Ada Adams" }]),
      observation(700004, "25012345", []),
    ]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).not.toContain("photos/31");
    expect(body).not.toContain(en.record.specimen.photos.heading);
  });

  test("a photo with no credit says so rather than leaving a gap", async () => {
    const { app, first } = await scene();
    await fetchPhotos([observation(700005, "25012345", [{ url: "https://static.inaturalist.org/photos/41/square.jpg", attribution: null }])]);
    expect(await page(app, `/specimens/${first}`)).toContain(en.record.specimen.photos.noCredit);
  });

  test("the image policy lets the browser load both of iNaturalist's photo hosts", async () => {
    const { app, first } = await scene();
    const csp = (await app.request(`/specimens/${first}`)).headers.get("content-security-policy") ?? "";
    expect(csp).toContain("https://static.inaturalist.org");
    expect(csp).toContain("https://inaturalist-open-data.s3.amazonaws.com");
  });
});

describe("the taxon iNaturalist gives an observation (beeline-l58q.5)", () => {
  const photo = [{ url: "https://static.inaturalist.org/photos/31/square.jpg", attribution: "(c) Ada Adams" }];
  const bee = { id: 52775, name: "Bombus vosnesenskii", rank: "species", preferred_common_name: "Yellow-faced Bumble Bee" };

  test("is one quiet line in the observation's group, its name set by its rank, and the common name is not shown", async () => {
    const { app, first } = await scene();
    await fetchPhotos([observation(700030, "25012345", photo, bee)]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).toContain("Identified on iNaturalist as ");
    expect(body).toContain("<i>Bombus</i> <i>vosnesenskii</i>");
    expect(body.split("Identified on iNaturalist as ").length - 1).toBe(1);
    expect(body).not.toContain("Yellow-faced");
  });

  test("a genus is italic and a family is upright", async () => {
    const { app, first } = await scene();
    await fetchPhotos([
      observation(700031, "25012345", photo, { id: 1, name: "Andrena", rank: "genus" }),
      observation(700032, "25012345", photo, { id: 2, name: "Halictidae", rank: "family" }),
    ]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).toContain("<i>Andrena</i>");
    expect(body).toContain("Halictidae");
    expect(body).not.toContain("<i>Halictidae</i>");
  });

  test("an observation with no taxon has no line", async () => {
    const { app, first } = await scene();
    await fetchPhotos([observation(700033, "25012345", photo, null), observation(700034, "25012345", photo)]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).toContain(en.record.specimen.photos.heading);
    expect(body).not.toContain("Identified on iNaturalist");
  });

  test("a stored name with no rank is set upright", async () => {
    const { app, first } = await scene();
    await fetchPhotos([observation(700036, "25012345", photo, { id: 3, name: "Apoidea incertae sedis" } as never)]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).toContain("Identified on iNaturalist as ");
    expect(body).toContain("Apoidea incertae sedis");
    expect(body).not.toContain("<i>Apoidea");
  });

  test("an observation in both fields, its two rows reading different loads, shows each photo once and the newer taxon", async () => {
    const { app, first } = await scene();
    const both = (taxon: { id: number; name: string; rank: string }) => ({
      ...observation(700037, "25012345", [
        { url: "https://static.inaturalist.org/photos/41/square.jpg", attribution: "(c) Ada Adams" },
        { url: "https://static.inaturalist.org/photos/42/square.jpg", attribution: "(c) Ada Adams" },
      ], taxon),
      ofvs: [
        { field_id: WABA.fieldId, name: WABA.fieldName, value: "25012345" },
        { field_id: CATALOG.fieldId, name: CATALOG.fieldName, value: "25012345" },
      ],
    });
    // The WABA run read the first load, and the Catalog Number run, later, the second.
    await fetchPhotos([both({ id: 7, name: "Andrena", rank: "genus" })]);
    await syncSpecimenField(conn, CATALOG, { token: "test-jwt", perPage: 50, pageDelayMs: 0, fetchImpl: fetched([both(bee)]) });
    expect(await (await conn.run(`SELECT count(*) FROM specimen_observation WHERE inat_id = 700037`)).getRows()).toEqual([[2n]]);
    expect(await (await conn.run(`SELECT DISTINCT taxon_name FROM specimen_observation WHERE inat_id = 700037 ORDER BY 1`)).getRows()).toEqual([["Andrena"], ["Bombus vosnesenskii"]]);
    const body = await page(app, `/specimens/${first}`);
    expect(body.split("photos/41/small.jpg").length - 1).toBe(1);
    expect(body.split("photos/42/small.jpg").length - 1).toBe(1);
    expect(body.split("Identified on iNaturalist as ").length - 1).toBe(1);
    expect(body).toContain("<i>vosnesenskii</i>");
    expect(body).not.toContain("<i>Andrena</i>");
  });

  test("a changed taxon shows after the next fetch", async () => {
    const { app, first } = await scene();
    await fetchPhotos([observation(700035, "25012345", photo, { id: 1, name: "Andrena", rank: "genus" })]);
    await fetchPhotos([observation(700035, "25012345", photo, bee)]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).toContain("<i>vosnesenskii</i>");
    expect(body).not.toContain("<i>Andrena</i>");
  });
});

describe("photo display", () => {
  test("a photo from a host the image policy blocks is a text link to the observation, not an image", async () => {
    const { app, first } = await scene();
    await fetchPhotos([
      observation(700010, "25012345", [
        { url: "https://elsewhere.example/photos/1/square.jpg", attribution: "(c) Ada Adams" },
        { url: "http://static.inaturalist.org/photos/2/square.jpg", attribution: "(c) Ada Adams" },
        { url: "https://static.inaturalist.org/photos/3/square.jpg?55", attribution: "(c) Ada Adams" },
      ]),
    ]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).not.toContain("elsewhere.example");
    expect(body).not.toContain('src="http://static');
    expect(body.split(en.record.specimen.photos.linkOnly).length - 1).toBe(2);
    expect(body).toContain('src="https://static.inaturalist.org/photos/3/small.jpg?55"');
  });

  test("a photo with no address is skipped, and an observation with none left draws no section", async () => {
    const { app, first } = await scene();
    await fetchPhotos([
      observation(700011, "25012345", [{ url: null as unknown as string, attribution: "(c) Nobody" }, { url: "", attribution: "(c) Nobody" }]),
      observation(700012, "25012345", [
        { url: null as unknown as string, attribution: "(c) Skipped Credit" },
        { url: "https://static.inaturalist.org/photos/9/square.jpg", attribution: "(c) Ada Adams" },
      ]),
    ]);
    const body = await page(app, `/specimens/${first}`);
    expect(body).toContain("photos/9/small.jpg");
    expect(body).not.toContain("700011");
    expect(body).not.toContain("Skipped Credit");
  });

  test("an observation linked only through the atlas says its poster did not collect the specimen", async () => {
    const { app, first } = await scene();
    await conn.run(`INSERT INTO inat_account (person_id, inat_user_id, login) SELECT (SELECT max(entity_id) FROM person) + 0, 555, 'other' WHERE false`);
    const other = { ...observation(700013, "25012345", [{ url: "https://static.inaturalist.org/photos/7/square.jpg", attribution: "(c) Someone" }]), user: { id: 555, login: "other" } };
    await fetchPhotos([other, observation(700014, "25012345", [{ url: "https://static.inaturalist.org/photos/8/square.jpg", attribution: "(c) Ada Adams" }])]);
    const body = await page(app, `/specimens/${first}`);
    // Only the observation by a stranger says it; the collector's own does not.
    expect(body.split(en.record.specimen.photos.byOther).length - 1).toBe(1);
  });
});

describe("a sample whose location is withheld", () => {
  const shows = async (as: "ada" | "bob" | "staff") => {
    const { app, first } = await scene(as);
    // iNaturalist keeps the true location of a taxon it protects from everyone but the observer.
    await conn.run(`UPDATE sample SET taxon_geoprivacy = 'obscured'`);
    await fetchPhotos([
      observation(700020, "25012345", [{ url: "https://static.inaturalist.org/photos/71/square.jpg", attribution: "(c) Ada Adams" }], {
        id: 52775,
        name: "Bombus vosnesenskii",
        rank: "species",
      }),
    ]);
    return page(app, `/specimens/${first}`);
  };

  test("shows no photos to a volunteer who may not see the location, and no photo address in the page", async () => {
    const body = await shows("bob");
    expect(body).not.toContain(en.record.specimen.photos.heading);
    expect(body).not.toContain("photos/71");
    expect(body).not.toContain("Identified on iNaturalist");
    expect(body).not.toContain("vosnesenskii");
    expect(body).not.toContain("700020");
  });

  test("shows them to the collector and to staff", async () => {
    for (const as of ["ada", "staff"] as const) {
      ({ conn, instance } = await createMemoryDb());
      const body = await shows(as);
      expect(body, as).toContain(en.record.specimen.photos.heading);
      expect(body, as).toContain("photos/71/small.jpg");
    }
  });
});

describe("Identify specimens", () => {
  test("never shows the photos or a link to their observation", async () => {
    const { app, first } = await scene();
    await fetchPhotos([
      observation(700006, "25012345", [{ url: "https://static.inaturalist.org/photos/51/square.jpg", attribution: "(c) Ada Adams" }], {
        id: 52775,
        name: "Bombus vosnesenskii",
        rank: "species",
        preferred_common_name: "Yellow-faced Bumble Bee",
      }),
    ]);
    // The page does carry the specimen, so its silence about the photo means something.
    const body = await page(app, `/determinations?specimen=${first}`);
    expect(body).toContain("25012345");
    expect(body).not.toContain("700006");
    expect(body).not.toContain("photos/51");
    expect(body).not.toContain(en.record.specimen.photos.heading);
    // Nor what iNaturalist calls the bee: next to a volunteer naming their own, it would be an answer.
    expect(body).not.toContain("Identified on iNaturalist");
    expect(body).not.toContain("vosnesenskii");
    expect(body).not.toContain("Yellow-faced");
  });
});

describe("where iNaturalist and the sample disagree (beeline-l58q.6)", () => {
  // insertCleanSample collects on 14 July of the current season.
  const SAME_DAY = { observed_on: currentSeasonDate(7, 14) };
  const DATE_NOTE = "The date on iNaturalist is ";
  const POINT_NOTE = "The location on iNaturalist ";
  const photo = [{ url: "https://static.inaturalist.org/photos/31/square.jpg", attribution: "(c) Ada Adams" }];
  /** A point this many metres north of the sample's. */
  const north = async (metres: number, extra: Record<string, unknown> = {}) => {
    const [[lat, lon]] = (await (await conn.run(`SELECT latitude, longitude FROM sample_location`)).getRows()) as [[number, number]];
    return { geojson: { type: "Point", coordinates: [lon, lat + metres / 111_195] }, positional_accuracy: null, geoprivacy: null, taxon_geoprivacy: null, obscured: false, ...extra };
  };
  const shown = async (app: Awaited<ReturnType<typeof scene>>["app"], specimen: number, extra: Record<string, unknown>) => {
    await fetchPhotos([{ ...observation(700050, "25012345", photo), ...SAME_DAY, ...extra }]);
    return page(app, `/specimens/${specimen}`);
  };
  const ours = (metres: number | null) => conn.run(`UPDATE sample_location SET coordinate_uncertainty_m = ${metres === null ? "NULL" : metres}`);

  test("the same day and the same point say nothing", async () => {
    const { app, first } = await scene();
    const body = await shown(app, first, await north(0));
    expect(body).toContain(en.record.specimen.photos.heading);
    expect(body).not.toContain(DATE_NOTE);
    expect(body).not.toContain(POINT_NOTE);
  });

  test("another day is said with both dates", async () => {
    const { app, first } = await scene();
    const body = await shown(app, first, { ...(await north(0)), observed_on: currentSeasonDate(7, 15) });
    const said = (day: number) => en.format.date(new Date(`${currentSeasonDate(7, day)}T00:00:00`));
    expect(body).toContain(en.record.specimen.photos.otherDate(said(15), said(14)).replace("'", "&#39;"));
    expect(body).not.toContain(POINT_NOTE);
  });

  test("any day from a trap's first to its last agrees, and the day after does not", async () => {
    const { app, first } = await scene();
    await conn.run(`UPDATE sample SET date_end = DATE '${currentSeasonDate(7, 21)}'`);
    for (const [day, note] of [[13, true], [14, false], [18, false], [21, false], [22, true]] as const) {
      const body = await shown(app, first, { ...(await north(0)), observed_on: currentSeasonDate(7, day) });
      expect(body.includes(DATE_NOTE), `July ${day}`).toBe(note);
    }
  });

  test("an observation with no date or no point says nothing", async () => {
    const { app, first } = await scene();
    const body = await shown(app, first, { observed_on: null, geojson: null, positional_accuracy: null, geoprivacy: null, taxon_geoprivacy: null, obscured: false });
    expect(body).toContain(en.record.specimen.photos.heading);
    expect(body).not.toContain(DATE_NOTE);
    expect(body).not.toContain(POINT_NOTE);
  });

  test("a point over 100 m away is said with its distance, and a nearer one is not", async () => {
    const { app, first } = await scene();
    await ours(null);
    expect(await shown(app, first, await north(90))).not.toContain(POINT_NOTE);
    const body = await shown(app, first, await north(3300));
    expect(body).toContain(POINT_NOTE);
    expect(body).toContain(en.record.specimen.photos.otherPoint("3.3 km").replace("'", "&#39;"));
    // The point may be the poster's home, so the page never prints it.
    expect(body).not.toContain("44.59");
  });

  test("a distance the two stated accuracies explain between them is no disagreement", async () => {
    const { app, first } = await scene();
    await ours(400);
    expect(await shown(app, first, await north(1000, { positional_accuracy: 700 }))).not.toContain(POINT_NOTE);
    expect(await shown(app, first, await north(1000, { positional_accuracy: 500 }))).toContain(POINT_NOTE);
  });

  test("the public point of an obscured observation is neither stored nor compared", async () => {
    const { app, first } = await scene();
    for (const hidden of [{ obscured: true }, { geoprivacy: "obscured" }, { taxon_geoprivacy: "obscured" }, { obscured: null }, { obscured: undefined }]) {
      expect(await shown(app, first, await north(20_000, hidden)), JSON.stringify(hidden)).not.toContain(POINT_NOTE);
      const stored = await (await conn.run(`SELECT latitude, longitude, positional_accuracy FROM specimen_observation`)).getRows();
      expect(stored).toEqual([[null, null, null]]);
    }
    expect(await shown(app, first, await north(20_000, { geoprivacy: "open", taxon_geoprivacy: "open" }))).toContain(POINT_NOTE);
  });

  test("a point or accuracy that is not a number is left out, and the fetch still completes", async () => {
    const { app, first } = await scene();
    expect(await shown(app, first, await north(0, { geojson: { type: "Point", coordinates: ["", 45] } }))).not.toContain(POINT_NOTE);
    expect(await shown(app, first, await north(3300, { positional_accuracy: 3_000_000_000 }))).toContain(POINT_NOTE);
    const stored = await (await conn.run(`SELECT latitude IS NOT NULL, positional_accuracy FROM specimen_observation`)).getRows();
    expect(stored).toEqual([[true, null]]);
  });

  test("a load from before the fetch asked for the point still has its date compared", async () => {
    const { app, first } = await scene();
    const body = await shown(app, first, { observed_on: currentSeasonDate(7, 20) });
    expect(body).toContain(DATE_NOTE);
    expect(body).not.toContain(POINT_NOTE);
  });

  test("a reader the location is withheld from sees none of it", async () => {
    const { app, first } = await scene("bob");
    await conn.run(`UPDATE sample SET geoprivacy = 'obscured'`);
    const body = await shown(app, first, { ...(await north(3300)), observed_on: currentSeasonDate(7, 20) });
    expect(body).not.toContain(POINT_NOTE);
    expect(body).not.toContain(DATE_NOTE);
  });
});
