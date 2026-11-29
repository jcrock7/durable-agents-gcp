// Every committed run record is one the portal can serve: valid against the API's schema, named
// by its runId, and on the seed its set says.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RunRecordSchema } from "../../../../apps/api/dist/evals.js";

const dir = new URL("../evals/runs/", import.meta.url);
const sets = JSON.parse(readFileSync(new URL("../evals/sets.json", import.meta.url), "utf8")) as Record<string, { seed: number }>;
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));

describe("committed eval run records", () => {
  it("include the two backfilled 2026-11-20 runs", () => {
    expect(files).toEqual(expect.arrayContaining(["20261120-tuned-first.json", "20261120T0021Z-tuned.json"]));
  });

  it.each(files)("%s is a valid record on its set's seed", (file) => {
    const record = RunRecordSchema.parse(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
    expect(`${record.runId}.json`).toBe(file);
    expect(record.agentId).toBe("invoice-exception-resolver");
    expect(record.seed).toBe(sets[record.set]?.seed);
  });
});
