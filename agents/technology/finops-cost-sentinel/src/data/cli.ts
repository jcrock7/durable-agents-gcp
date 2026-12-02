// Write the synthetic bill to a folder:
//   seed.sql     schema, grants and data for Postgres (loaded by the M2 load script)
//   labels.json  the expected answer for each seeded question, for evals. Never loaded into the database.
//
// Usage: node dist/data/cli.js [out-dir] [seed]     (default: data/out, seed 1117)
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { comparePeriods } from "./aggregate.js";
import { generateBill } from "./generate.js";
import { seedSql } from "./sql.js";

const outDir = resolve(process.argv[2] ?? "data/out");
const seed = Number(process.argv[3] ?? 1117);

const data = generateBill(seed);
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "seed.sql"), seedSql(data));
await writeFile(join(outDir, "labels.json"), `${JSON.stringify(data.labels, null, 2)}\n`);
const october = comparePeriods(data, { current: { start: "2026-10-01", end: "2026-10-31" } });
console.log(
  `synthetic bill (seed ${seed}) written to ${outDir}: ${data.projects.length} projects, ${data.resources.length} resources, ` +
    `${data.costs.length} cost rows, ${data.utilization.length} utilization rows, ${data.labels.length} labelled questions; ` +
    `October effective cost $${(october.currentTotalCents / 100).toFixed(2)}`,
);
