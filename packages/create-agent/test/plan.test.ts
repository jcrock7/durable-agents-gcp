import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPlan } from "../dist/apply.js";
import { identifiersOf, registryEntry, type Repo } from "../dist/checks.js";
import { parseArgs, run } from "../dist/main.js";
import { CreateAgentError, markerCount, planAgent, WIRING } from "../dist/plan.js";
import { namesOf } from "../dist/names.js";
import { fsRepo } from "../dist/repo-fs.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const real = fsRepo(root);
const NAME = "probe-agent";

/** The real repo with some files replaced (a string) or removed (null), read-only. */
function overlay(base: Repo, files: Record<string, string | null>): Repo {
  return {
    root: base.root,
    read: (p) => (p in files ? (files[p] ?? undefined) : base.read(p)),
    list: (d) => {
      const prefix = `${d}/`;
      const extra = Object.keys(files).filter((f) => f.startsWith(prefix) && files[f] !== null).map((f) => f.slice(prefix.length).split("/")[0]!);
      return [...new Set([...base.list(d), ...extra])];
    },
  };
}

/** A temp folder over the real repo: reads see the temp file first, folders list both. */
function tempRepo(): { dir: string; repo: Repo } {
  const dir = mkdtempSync(join(tmpdir(), "create-agent-"));
  const temp = fsRepo(dir);
  return {
    dir,
    repo: { root: dir, read: (p) => temp.read(p) ?? real.read(p), list: (d) => [...new Set([...real.list(d), ...temp.list(d)])] },
  };
}

/** Copies the files a plan edits into the temp folder, so applying it there leaves the real repo alone. */
function seed(dir: string, paths: Iterable<string>) {
  for (const p of paths) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    copyFileSync(join(root, p), join(dir, p));
  }
}

/** Every file under `dir` with its contents. */
function snapshot(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(dir, rel))) {
    const p = rel ? `${rel}/${e}` : e;
    if (statSync(join(dir, p)).isDirectory()) Object.assign(out, snapshot(dir, p));
    else out[p] = readFileSync(join(dir, p), "utf8");
  }
  return out;
}

/** Lines of `after` that `before` does not hold. */
const added = (before: string, after: string) => {
  const old = new Set(before.split("\n"));
  return after.split("\n").filter((l) => !old.has(l));
};

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("planAgent", () => {
  const plan = planAgent(real, { name: NAME, industry: "general" });

  it("every slot has exactly one marker", () => {
    for (const w of WIRING) expect(markerCount(real.read(w.file) ?? "", w.slot), `${w.file} ${w.slot}`).toBe(1);
  });

  it("plans the agent, server, manifests and sheet under the new name", () => {
    const c = plan.creates;
    expect(JSON.parse(c.get(`agents/general/${NAME}/package.json`)!).name).toBe("@agents/probe-agent");
    expect(c.get(`agents/general/${NAME}/src/agent.config.ts`)).toContain('casePrefix: "probe-agent-"');
    expect(c.has(`agents/general/${NAME}/skills/probe-agent-policy/SKILL.md`)).toBe(true);
    expect(c.get(`agents/general/${NAME}/evals/cases.mjs`)).toContain("@agents/mcp-probe-agent");
    // One folder deeper than templates/agent.
    expect(JSON.parse(c.get(`agents/general/${NAME}/tsconfig.json`)!)).toMatchObject({ extends: "../../../tsconfig.base.json", references: [{ path: "../../../packages/agent-kit" }] });
    expect(JSON.parse(c.get(`apps/mcp-${NAME}/package.json`)!).name).toBe("@agents/mcp-probe-agent");
    expect(JSON.parse(c.get(`apps/mcp-${NAME}/tsconfig.json`)!).extends).toBe("../../tsconfig.base.json");
    expect(c.get(`apps/mcp-${NAME}/Dockerfile`)).toContain("RUN pnpm exec tsc -b apps/mcp-probe-agent");
    expect(c.get(`apps/mcp-${NAME}/Dockerfile`)).toContain("pnpm --filter @agents/mcp-probe-agent deploy");
    expect([...c.keys()].some((p) => p.startsWith(`apps/mcp-${NAME}/k8s/`))).toBe(false);
    expect(c.get(`platform/mcp/${NAME}/deployment.yaml`)).toContain("image: MCP_PROBE_AGENT_IMAGE");
    expect(c.has(`platform/mcp/${NAME}/kustomization.yaml`)).toBe(true);
    expect(c.get(`apps/web/src/domain/${NAME}.tsx`)).toContain("export function ProbeAgentCase(");
    expect(c.get(`apps/web/src/domain/${NAME}.tsx`)).toContain('"/api/demo/probe-agent-sample"');
    expect(c.get(`apps/web/public/avatars/${NAME}.svg`)).toBe(real.read("apps/web/public/avatars/starter.svg"));
    expect([...c.keys()].some((p) => /\/(node_modules|dist)\/|tsbuildinfo/.test(p))).toBe(false);

    const e = plan.edits;
    // Every marker got its snippet, directly above it and at its indentation.
    for (const w of WIRING) {
      const text = e.get(w.file)!;
      const at = text.search(new RegExp(`^[ \\t]*(//|#) create-agent: ${w.slot}$`, "m"));
      const indent = /^[ \t]*/.exec(text.slice(at))![0];
      const snippet = w.snippet(namesOf(NAME), "general").replace(/^(?=.)/gm, indent);
      expect(text.slice(0, at).endsWith(snippet), `${w.file} ${w.slot}`).toBe(true);
    }
    expect(e.get("apps/worker/src/agents.ts")).toContain('import { probeAgentAgent } from "@agents/probe-agent";');
    expect(e.get("apps/api/src/registry.ts")).toContain('{ name: "mcp-probe-agent", kind: "Custom · stub tools" },');
    expect(e.get("apps/api/src/registry.ts")).toContain('    avatar: "probe-agent.svg",');
    // Every reason code the route records has the portal's words, and alwaysFor names the category codes.
    const entry = registryEntry(e.get("apps/api/src/registry.ts")!, NAME)!.text;
    for (const code of ["over_amount:", "category_${category}", "proposed_rejection:"]) expect(entry).toContain(code);
    expect(entry).toContain("alwaysFor: probeAgentConfig.approval.alwaysFor.map((category) => `category_${category}`)");
    expect(c.get(`agents/general/${NAME}/src/route.ts`)).toMatch(/"over_amount"[\s\S]*`category_\$\{item\.category\}`[\s\S]*"proposed_rejection"/);
    expect(e.get("apps/api/src/demo.ts")).toContain('app.post("/api/demo/probe-agent-sample"');
    expect(e.get("scripts/lib/k8s.sh")).toContain('  "probe-agent=2"\n  # create-agent: budgets');
    expect(e.get("platform/k8s/overlays/gke/images.env.example")).toContain("MCP_PROBE_AGENT_IMAGE=us-central1-docker.pkg.dev/your-project-id/agents/mcp-probe-agent:abc1234");
    expect(JSON.parse(e.get("tsconfig.json")!).references).toEqual(expect.arrayContaining([{ path: `agents/general/${NAME}` }, { path: `apps/mcp-${NAME}` }]));
    for (const app of ["apps/worker", "apps/api"]) {
      expect(JSON.parse(e.get(`${app}/package.json`)!).dependencies["@agents/probe-agent"]).toBe("workspace:*");
      expect(JSON.parse(e.get(`${app}/tsconfig.json`)!).references).toContainEqual({ path: `../../agents/general/${NAME}` });
    }
  });

  it("leaves no starter token in any created or edited file", () => {
    const left: string[] = [];
    for (const [p, text] of plan.creates) for (const l of text.split("\n")) if (/starter|Starter|STARTER/.test(l)) left.push(`${p}: ${l}`);
    for (const [p, text] of plan.edits) {
      for (const l of added(real.read(p)!, text)) if (/starter|Starter|STARTER/.test(l)) left.push(`${p}: ${l}`);
    }
    expect(left).toEqual([]);
  });

  it("adds the shared model activity once", () => {
    const demo = plan.edits.get("apps/api/src/demo.ts")!;
    expect(demo.match(/"proposeOutcome"/g)).toHaveLength(1);
    const second = planAgent(overlay(real, { "apps/api/src/demo.ts": demo, "apps/api/src/registry.ts": plan.edits.get("apps/api/src/registry.ts")! }), { name: "probe-two", industry: "general" });
    const demo2 = second.edits.get("apps/api/src/demo.ts")!;
    expect(demo2.match(/"proposeOutcome"/g)).toHaveLength(1);
    expect(demo2).toContain('app.post("/api/demo/probe-two-sample"');
  });

  it("keeps a planned agent's business case", () => {
    const planned = overlay(real, {
      "agents/financial-services/aml-alert-investigator/business-case.md": "# The owner's own business case\n",
      "agents/financial-services/aml-alert-investigator/README.md": "# The owner's README\n",
    });
    const p = planAgent(planned, { name: "aml-alert-investigator", industry: "financial-services" });
    expect(p.creates.has("agents/financial-services/aml-alert-investigator/business-case.md")).toBe(false);
    expect(p.creates.has("agents/financial-services/aml-alert-investigator/README.md")).toBe(false);
    expect(p.creates.has("agents/financial-services/aml-alert-investigator/src/agent.config.ts")).toBe(true);
    expect(p.edits.get("apps/api/src/registry.ts")).toContain('casePrefix: "aml-alert-investigator-"');
  });

  it("builds a Coming soon agent in place of its registry entry, keeping its words and avatar", () => {
    const p = planAgent(real, { name: "audit-evidence-collector", industry: "general" });
    const registry = p.edits.get("apps/api/src/registry.ts")!;
    expect(registry.match(/\bid: "audit-evidence-collector"/g)).toHaveLength(1);
    const entry = registryEntry(registry, "audit-evidence-collector")!;
    expect(entry.built).toBe(true);
    expect(entry.text).toContain('name: "Audit Collector",');
    expect(entry.text).toContain('avatar: "audit-evidence-collector.svg",');
    expect(entry.text).toContain('purpose: "Screens evidence for IT controls",');
    expect(entry.text).toContain('casePrefix: "audit-evidence-collector-",');
    // Still before the other planned entries, and the api-agents marker is untouched.
    expect(registry.indexOf('id: "audit-evidence-collector"')).toBeLessThan(registry.indexOf('id: "incident-commander"'));
    expect(markerCount(registry, "api-agents")).toBe(1);
    expect(p.creates.has("apps/web/public/avatars/audit-evidence-collector.svg")).toBe(false);
    expect(p.creates.has("agents/general/audit-evidence-collector/business-case.md")).toBe(true);
  });

  it("refuses a name that collides with a workspace package or an identifier the wiring adds", () => {
    // invoiceConfig is already imported in the registry; InvoiceActions and InvoiceCase in the web domain index.
    expect(() => planAgent(real, { name: "invoice", industry: "general" })).toThrow(/invoiceConfig.*apps\/api\/src\/registry\.ts|already/);
    expect(() => planAgent(real, { name: "invoice", industry: "general" })).toThrow(/invoice/);
    // @agents/api, @agents/worker, @agents/agent-kit... are workspace packages already.
    for (const name of ["api", "worker", "web", "agent-kit", "skills", "telemetry", "create-agent", "mcp-server-kit"]) {
      expect(() => planAgent(real, { name, industry: "general" }), name).toThrow(new RegExp(`@agents/${name}.* workspace package`));
    }
    // @agents/mcp-<name>: "docs" would make a second @agents/mcp-docs.
    expect(() => planAgent(real, { name: "docs", industry: "general" })).toThrow(/@agents\/mcp-docs|mcp-docs/);
  });

  it("names the identifier and file when a wiring identifier already exists", () => {
    expect(() => planAgent(real, { name: "invoice", industry: "general" })).toThrow(/"invoiceConfig" .*apps\/api\/src\/registry\.ts/);
  });

  it("for a fresh name, no slot's introduced identifiers exist in its file yet", () => {
    const n = namesOf(NAME);
    const all = new Set<string>();
    for (const w of WIRING) {
      const ids = identifiersOf(w.snippet(n, "general"), n);
      for (const id of ids) {
        all.add(id);
        expect(new RegExp(`\\b${id}\\b`).test(real.read(w.file)!), `${w.file} ${w.slot} ${id}`).toBe(false);
      }
    }
    expect([...all]).toEqual(expect.arrayContaining(["probeAgentAgent", "probeAgentConfig", "ProbeAgentCase", "ProbeAgentActions", "ProbeAgentEmpty"]));
  });

  it("suggests --industry when the name is a planned agent in another industry", () => {
    expect(() => planAgent(real, { name: "aml-alert-investigator", industry: "general" })).toThrow(/--industry financial-services/);
  });

  it("sets the held-out set's heldOutSince to the scaffold date", () => {
    const p = planAgent(real, { name: NAME, industry: "general", today: "2027-03-04" });
    const sets = JSON.parse(p.creates.get(`agents/general/${NAME}/evals/sets.json`)!);
    expect(sets.heldout.heldOutSince).toBe("2027-03-04");
    expect(sets.tuned.heldOutSince).toBeNull();
    // Today's date (UTC) when none is given.
    const today = JSON.parse(plan.creates.get(`agents/general/${NAME}/evals/sets.json`)!).heldout.heldOutSince;
    expect(today).toBe(new Date().toISOString().slice(0, 10));
    // The rest of the file keeps its hand-written shape.
    expect(p.creates.get(`agents/general/${NAME}/evals/sets.json`)).toContain('"exclude": ["ITEM-0001"]');
  });

  it("keeps a Coming soon entry's vocabulary when it builds the agent", () => {
    const registry = real.read("apps/api/src/registry.ts")!;
    const p = planAgent(real, { name: "incident-commander", industry: "general" });
    const entry = registryEntry(p.edits.get("apps/api/src/registry.ts")!, "incident-commander")!;
    expect(entry.built).toBe(true);
    const vocab = /vocabulary: \{[\s\S]*?\n {4}\},/.exec(registryEntry(registry, "incident-commander")!.text)![0];
    expect(entry.text).toContain(vocab);
    // A fake planned entry with its own vocabulary, on one line.
    const fake = registry.replace(
      '    id: "audit-evidence-collector",',
      '    id: "audit-evidence-collector",\n    vocabulary: { case: "Control", cases: "Controls" },',
    );
    const q = planAgent(overlay(real, { "apps/api/src/registry.ts": fake }), { name: "audit-evidence-collector", industry: "general" });
    expect(registryEntry(q.edits.get("apps/api/src/registry.ts")!, "audit-evidence-collector")!.text).toContain('  vocabulary: { case: "Control", cases: "Controls" },');
  });

  it("refuses a title holding starter, and a bad name, with the problem named", () => {
    expect(() => planAgent(real, { name: NAME, industry: "general", title: "My STARTER Desk" })).toThrow(/--title .* contains "starter"/);
    expect(() => planAgent(real, { name: "Bad_Name", industry: "general" })).toThrow(CreateAgentError);
  });
});

describe("applyPlan", () => {
  it("refuses an existing agent and writes nothing", () => {
    const { dir, repo } = tempRepo();
    temps.push(dir);
    const plan = planAgent(repo, { name: NAME, industry: "general" });
    seed(dir, plan.edits.keys());
    applyPlan(dir, plan, false);
    expect(readFileSync(join(dir, `agents/general/${NAME}/package.json`), "utf8")).toContain("@agents/probe-agent");
    expect(readFileSync(join(dir, "apps/worker/src/agents.ts"), "utf8")).toContain("probeAgentAgent,");
    const before = snapshot(dir);
    expect(() => planAgent(repo, { name: NAME, industry: "general" })).toThrow(/already exists/);
    expect(snapshot(dir)).toEqual(before);
  });

  it("writes nothing when a marker is missing", () => {
    const { dir, repo } = tempRepo();
    temps.push(dir);
    seed(dir, ["scripts/lib/k8s.sh", "apps/worker/src/agents.ts"]);
    const k8s = join(dir, "scripts/lib/k8s.sh");
    writeFileSync(k8s, readFileSync(k8s, "utf8").replace("  # create-agent: budgets\n", ""));
    const before = snapshot(dir);
    expect(() => applyPlan(dir, planAgent(repo, { name: NAME, industry: "general" }), false)).toThrow(/scripts\/lib\/k8s\.sh: expected one "create-agent: budgets" marker, found 0/);
    expect(snapshot(dir)).toEqual(before);
  });

  it("refuses a marker present twice", () => {
    const k8s = real.read("scripts/lib/k8s.sh")!.replace("  # create-agent: budgets\n", "  # create-agent: budgets\n  # create-agent: budgets\n");
    expect(() => planAgent(overlay(real, { "scripts/lib/k8s.sh": k8s }), { name: NAME, industry: "general" })).toThrow(/found 2/);
  });

  it("dry run writes nothing", () => {
    const { dir, repo } = tempRepo();
    temps.push(dir);
    const plan = planAgent(repo, { name: NAME, industry: "general" });
    seed(dir, plan.edits.keys());
    const before = snapshot(dir);
    const changes = applyPlan(dir, plan, true);
    expect(snapshot(dir)).toEqual(before);
    expect(changes).toContain(`create agents/general/${NAME}/package.json`);
    expect(changes).toContain("edit   apps/worker/src/agents.ts");
    expect(changes).toContain("         +   probeAgentAgent,");
  });
});

describe("main", () => {
  it("parses the command line", () => {
    expect(parseArgs(["vendor-onboarding"])).toEqual({ name: "vendor-onboarding", industry: "general", title: undefined, dryRun: false });
    expect(parseArgs(["kyc", "--industry", "financial-services", "--title", "KYC Desk", "--dry-run"])).toEqual({ name: "kyc", industry: "financial-services", title: "KYC Desk", dryRun: true });
    expect(() => parseArgs([])).toThrow(/exactly one agent name/);
    expect(() => parseArgs(["a", "b"])).toThrow(/exactly one agent name/);
    expect(() => parseArgs(["a", "--colour"])).toThrow(CreateAgentError);
  });

  it("exits 1 with the problem named, writing nothing", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const out: string[] = [];
    expect(run(["research-summarize"], root, (l) => out.push(l))).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/^create-agent: .*research-summarize/));
    expect(out).toEqual([]);
    err.mockRestore();
  });

  it("prints a dry run's changes against the real repo and writes nothing", () => {
    const out: string[] = [];
    expect(run([NAME, "--dry-run"], root, (l) => out.push(l))).toBe(0);
    expect(out[0]).toMatch(/^Dry run: probe-agent would make these changes \(nothing written\):/);
    expect(out).toContain(`  create apps/mcp-${NAME}/Dockerfile`);
    expect(real.list("apps")).not.toContain(`mcp-${NAME}`);
  });
});
