// pnpm create-agent <name> [--industry <industry>] [--title "<Display Name>"] [--dry-run]
// Scaffolds a new agent, its stub MCP server, its manifests and its case sheet from templates/, and wires
// them in (spec "The command"). Every check runs before anything is written.
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as parse } from "node:util";
import { applyPlan } from "./apply.js";
import { CreateAgentError, planAgent } from "./plan.js";
import { fsRepo } from "./repo-fs.js";

const USAGE = 'Usage: pnpm create-agent <name> [--industry <industry>] [--title "<Display Name>"] [--dry-run]';

export interface Args {
  name: string;
  industry: string;
  title?: string;
  dryRun: boolean;
}

/** The command line, or a CreateAgentError naming what is wrong with it. */
export function parseArgs(argv: string[]): Args {
  let parsed;
  try {
    parsed = parse({
      args: argv,
      allowPositionals: true,
      options: { industry: { type: "string", default: "general" }, title: { type: "string" }, "dry-run": { type: "boolean", default: false } },
    });
  } catch (error) {
    throw new CreateAgentError(`${(error as Error).message}\n${USAGE}`);
  }
  const [name, ...extra] = parsed.positionals;
  if (!name || extra.length > 0) throw new CreateAgentError(`Give exactly one agent name.\n${USAGE}`);
  return { name, industry: parsed.values.industry, title: parsed.values.title, dryRun: parsed.values["dry-run"] };
}

function nextSteps(args: Args): string[] {
  return [
    "",
    "Next:",
    "  1. pnpm install && pnpm test",
    "  2. scripts/local/apply-k8s.sh, then open the portal and press Start Sample Case",
    `  3. Fill in agents/${args.industry}/${args.name}/business-case.md and the agent's row in agents/${args.industry}/README.md`,
    `  4. Ask the repo owner to add the eval suite to .github/workflows/evals-weekly.yml (an owner edit; see docs/golden-path.md)`,
  ];
}

/** Runs the command against the repo at `root`; returns the exit code. */
export function run(argv: string[], root: string, out: (line: string) => void = console.log): number {
  try {
    const args = parseArgs(argv);
    const plan = planAgent(fsRepo(root), args);
    const changes = applyPlan(root, plan, args.dryRun);
    out(args.dryRun ? `Dry run: ${args.name} would make these changes (nothing written):` : `Created ${args.name}:`);
    for (const line of changes) out(`  ${line}`);
    if (!args.dryRun) for (const line of nextSteps(args)) out(line);
    return 0;
  } catch (error) {
    if (error instanceof CreateAgentError) {
      console.error(`create-agent: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // dist/main.js → the repo root, wherever the command was started from.
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  process.exitCode = run(process.argv.slice(2), root);
}
