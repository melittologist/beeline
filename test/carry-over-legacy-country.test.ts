import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { carryOverLegacyRecords } from "../src/carry-over-legacy.js";
import { loadLegacyStaging } from "../src/load-legacy.js";
import { promoteLegacy } from "../src/promote-legacy.js";
import { createMemoryDb, FIXTURE_INPUTS, rows } from "./helpers.js";

/**
 * A held-back record from Mexico, once a correction makes it whole, is carried
 * over with the country the store keeps, MEX, as promotion would give it
 * (beeline-vam1). Carry-over once read only CA and NZ, so it kept 'MX'.
 */
const FIXTURE = new URL("./fixtures/legacy-occurrences.jsonl", import.meta.url).pathname;

describe("carrying over a record from Mexico", { timeout: 120_000 }, () => {
  it("gives the sample the store's three-letter country, as promotion does", async () => {
    const [first] = (await readFile(FIXTURE, "utf8")).split("\n");
    const blank = Object.fromEntries(Object.keys(JSON.parse(first!)).map((k) => [k, ""]));
    const record = (id: string, fieldNumber: string, sample: string, country: string, extra: Record<string, string> = {}) =>
      JSON.stringify({
        ...blank,
        _id: id,
        fieldNumber,
        firstName: "Lincoln",
        lastName: "Best",
        recordedBy: "Lincoln Best",
        sampleId: sample,
        specimenId: "1",
        day: "19",
        month: "8",
        year: "2018",
        day2: "23",
        month2: "7",
        year2: "2018",
        country,
        stateProvince: "Baja California",
        locality: "Ensenada",
        decimalLatitude: "31.86",
        decimalLongitude: "-116.6",
        samplingProtocol: "vane traps",
        dateLabelPrint: "31-Dec-18",
        ...extra,
      });
    const dir = await mkdtemp(join(tmpdir(), "beeline-carry-over-country-"));
    const staged = join(dir, "legacy.jsonl");
    const original = (await readFile(FIXTURE, "utf8")).split("\n").filter((l) => l.trim() !== "");
    await writeFile(
      staged,
      [
        ...original,
        // One sample promotion takes, so the collector is a person in Beeline.
        record("mx-0", "2461800", "M-0", "USA", { day: "12", day2: "12", month2: "8", stateProvince: "OR", locality: "Big Lake" }),
        record("mx-1", "2461832", "M-1", "MX"),
        record("mx-2", "2461900", "M-2", "CA", { stateProvince: "BC" }),
      ].join("\n") + "\n",
    );
    const corrections = join(dir, "corrections.csv");
    await writeFile(
      corrections,
      ["_id,field,base_value,new_value,author,reason", ...["mx-1", "mx-2"].map((id) => `${id},month2,7,8,Test,"the month is mistyped"`)].join("\n") + "\n",
    );
    const none = join(dir, "none.csv");
    await writeFile(none, "_id,field,base_value,new_value,author,reason\n");

    const store = async (legacyCorrections: string) => {
      const { conn } = await createMemoryDb();
      await loadLegacyStaging(conn, staged);
      await promoteLegacy(conn, { ...FIXTURE_INPUTS, legacyCorrections });
      return conn;
    };
    const before = await store(none);
    const reference = await store(corrections);
    const countries = (conn: typeof before) =>
      rows(conn, `SELECT n._id, s.country FROM legacy_specimen_number n JOIN sample s ON s.entity_id = n.sample_id WHERE n._id IN ('mx-1', 'mx-2') ORDER BY 1`);

    expect(await countries(before)).toEqual([]);
    const result = await carryOverLegacyRecords(before, { correctionsCsv: corrections });
    expect(result.samples).toHaveLength(2);
    expect(await countries(before)).toEqual([["mx-1", "MEX"], ["mx-2", "CAN"]]);
    expect(await countries(reference)).toEqual([["mx-1", "MEX"], ["mx-2", "CAN"]]);
  });
});
