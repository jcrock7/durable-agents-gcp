import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkName, type Repo } from "../dist/checks.js";
import { namesOf, rename, renamePath } from "../dist/names.js";
import { fsRepo } from "../dist/repo-fs.js";

const n = namesOf("vendor-onboarding");

describe("namesOf", () => {
  it("derives every spelling", () => {
    expect(n).toEqual({
      kebab: "vendor-onboarding",
      camel: "vendorOnboarding",
      pascal: "VendorOnboarding",
      screaming: "VENDOR_ONBOARDING",
      title: "Vendor Onboarding",
    });
  });
  it("handles single words and digits, and keeps an explicit title", () => {
    expect(namesOf("kyc2-check", "KYC Check")).toMatchObject({ camel: "kyc2Check", pascal: "Kyc2Check", screaming: "KYC2_CHECK", title: "KYC Check" });
    expect(namesOf("billing")).toMatchObject({ camel: "billing", pascal: "Billing", screaming: "BILLING", title: "Billing" });
  });
});

describe("rename", () => {
  it("renames the combined example", () => {
    const src = `import { starterAgent } from '@agents/starter'; const LITELLM_KEY_STARTER; title: "Starter"; class StarterCase`;
    expect(rename(src, n, "code")).toBe(
      `import { vendorOnboardingAgent } from '@agents/vendor-onboarding'; const LITELLM_KEY_VENDOR_ONBOARDING; title: "Vendor Onboarding"; class VendorOnboardingCase`,
    );
  });
  it.each([
    ["starter", "vendor-onboarding"],
    ["mcp-starter", "mcp-vendor-onboarding"],
    ["@agents/starter", "@agents/vendor-onboarding"],
    ["@agents/mcp-starter", "@agents/mcp-vendor-onboarding"],
    ["starter-policy", "vendor-onboarding-policy"],
    ["/skills/starter-policy", "/skills/vendor-onboarding-policy"],
    ["starter-case-1", "vendor-onboarding-case-1"],
    ["mcp-starter-egress", "mcp-vendor-onboarding-egress"],
    ["starterAgent", "vendorOnboardingAgent"],
    ["reviewStarterCase", "reviewVendorOnboardingCase"],
    ["startStarterCase", "startVendorOnboardingCase"],
    ["createStarterServer", "createVendorOnboardingServer"],
    ["StarterCase", "VendorOnboardingCase"],
    ["LITELLM_KEY_STARTER", "LITELLM_KEY_VENDOR_ONBOARDING"],
    ["MCP_STARTER_IMAGE", "MCP_VENDOR_ONBOARDING_IMAGE"],
    ['title: "Starter",', 'title: "Vendor Onboarding",'],
  ])("renames %s", (from, to) => {
    expect(rename(from, n, "code")).toBe(to);
  });
  it("JSON-quotes the display title and does not read $ as a replacement pattern", () => {
    const t = namesOf("billing", 'Bill "$&" Desk');
    expect(rename('title: "Starter"', t, "code")).toBe('title: "Bill \\"$&\\" Desk"');
  });
  it("uses the title for a bare Starter in markdown", () => {
    expect(rename("# Starter", n, "markdown")).toBe("# Vendor Onboarding");
    expect(rename("# Business case: Starter\nRun `starter` now", n, "markdown")).toBe("# Business case: Vendor Onboarding\nRun `vendor-onboarding` now");
  });
  it("leaves no starter behind in any spelling", () => {
    const out = rename("starter Starter STARTER starterAgent StarterCase mcp-starter", n, "code");
    expect(out).not.toMatch(/starter/i);
  });
});

describe("renamePath", () => {
  it("uses the kebab spelling only", () => {
    expect(renamePath("agents/starter/src/starter-policy.md", n)).toBe("agents/vendor-onboarding/src/vendor-onboarding-policy.md");
    expect(renamePath("apps/mcp-starter/package.json", n)).toBe("apps/mcp-vendor-onboarding/package.json");
  });
});

// In-memory repo: files maps path -> contents; a directory exists when a path lives under it.
function fakeRepo(files: Record<string, string>): Repo {
  return {
    root: "/fake",
    read: (p) => files[p],
    list: (dir) => {
      const prefix = `${dir}/`;
      return [...new Set(Object.keys(files).filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split("/")[0] ?? ""))];
    },
  };
}

const registry = `
  { id: "invoice-exception-resolver", built: true, taskQueue: "invoice-exception-resolver", casePrefix: "inv-" },
  { id: "cve-remediator", built: true, taskQueue: cveConfig.taskQueue, casePrefix: "cve-" },
  { id: "audit-evidence-collector", built: false, caseTitle: ["{a} in {b}"] },
  { id: "unmarked-entry" },
  { id: "built-elsewhere", built: true, blurb: \`made of \${"{braces}"}\`, casePrefix: "be-" },
  { id: "research-summarize", built: true, taskQueue: "research-summarize", casePrefix: "research-" },
`;
const repo = fakeRepo({
  "pnpm-workspace.yaml": 'packages:\n  - packages/*\n  - apps/*\n  - agents/*/*        # agents/<industry>/<agent>\n\nallowBuilds:\n  "@swc/core": false\n',
  "packages/agent-kit/package.json": '{ "name": "@agents/agent-kit" }',
  "apps/api/package.json": '{ "name": "@agents/api" }',
  "apps/mcp-docs/package.json": '{ "name": "@agents/mcp-docs" }',
  "packages/mcp-server-kit/package.json": '{ "name": "@agents/mcp-server-kit" }',
  "apps/api/src/registry.ts": registry,
  "agents/general/README.md": "",
  "agents/general/research-summarize/src/agent.config.ts": 'taskQueue: "research-summarize"',
  "agents/technology/README.md": "",
  "agents/technology/cve-remediator/src/agent.config.ts": 'taskQueue: "cve-queue"',
  "agents/financial-services/README.md": "",
  "agents/financial-services/aml-alert-investigator/business-case.md": "x",
  "agents/financial-services/rollover-concierge/business-case.md": "x",
  "agents/financial-services/rollover-concierge/README.md": "x",
  "agents/financial-services/messy-planned/business-case.md": "x",
  "agents/financial-services/messy-planned/src/extra.ts": "x",
  "agents/financial-services/built-elsewhere/business-case.md": "x",
  "apps/mcp-taken/package.json": "{}",
  "platform/mcp/infra-only/kustomization.yaml": "",
});

describe("checkName", () => {
  const err = (name: string, industry = "general") => {
    const r = checkName(repo, name, industry);
    return r.ok ? "" : r.error;
  };
  it.each([
    ["Bad_Name", /kebab-case/],
    ["starter", /template's own name/],
    ["starter-kit", /contains "starter"/],
    ["research-summarize", /already exists/],
    ["cve-scan", /overlaps the existing prefix "cve-"/],
    ["research", /overlaps the existing prefix "research-"/],
    ["inv", /overlaps/],
    ["taken", /mcp-taken/],
    ["infra-only", /platform\/mcp/],
    ["unmarked-entry", /already a built agent/],
    ["cve-queue", /task queue/],
    ["api", /@agents\/api is already a workspace package \(apps\/api\/package\.json\)/],
    ["agent-kit", /@agents\/agent-kit is already a workspace package/],
    ["docs", /mcp-docs/],
    ["server-kit", /@agents\/mcp-server-kit is already a workspace package \(packages\/mcp-server-kit\/package\.json\)/],
  ])("refuses %s", (name, re) => {
    expect(err(name)).toMatch(re);
  });
  it("refuses an agent that exists in another industry", () => {
    expect(err("research-summarize", "technology")).toMatch(/already exists in agents\/general/);
  });
  it("names the industry of a planned folder elsewhere", () => {
    expect(err("aml-alert-investigator", "general")).toMatch(/run again with --industry financial-services/);
  });
  it("refuses when the workspace file is missing, rather than passing unchecked", () => {
    const r = checkName({ ...repo, read: (p) => (p === "pnpm-workspace.yaml" ? undefined : repo.read(p)) }, "vendor-onboarding", "general");
    expect(r.ok ? "" : r.error).toMatch(/pnpm-workspace\.yaml is missing/);
  });
  it("refuses an unknown industry", () => {
    expect(err("vendor-onboarding", "space-mining")).toMatch(/Unknown industry/);
  });
  it("accepts a new name", () => {
    expect(checkName(repo, "vendor-onboarding", "general")).toEqual({ ok: true, planned: false });
  });
  it("accepts a planned agent, with or without a README", () => {
    expect(checkName(repo, "aml-alert-investigator", "financial-services")).toEqual({ ok: true, planned: true });
    expect(checkName(repo, "rollover-concierge", "financial-services")).toEqual({ ok: true, planned: true });
  });
  it("treats a Coming soon registry entry as a planned agent, with or without a folder", () => {
    expect(checkName(repo, "audit-evidence-collector", "general")).toEqual({ ok: true, planned: true });
  });
  it("refuses a planned folder whose name is a built registry id", () => {
    expect(err("built-elsewhere", "financial-services")).toMatch(/already a built agent/);
  });
  it("refuses a planned folder holding another file", () => {
    expect(err("messy-planned", "financial-services")).toMatch(/holds more than/);
  });
  it("refuses when the registry is missing or lists no case prefix, rather than passing unchecked", () => {
    const without = (registryText?: string) => {
      const files: Record<string, string> = { "agents/general/README.md": "" };
      if (registryText !== undefined) files["apps/api/src/registry.ts"] = registryText;
      const r = checkName(fakeRepo(files), "vendor-onboarding", "general");
      return r.ok ? "" : r.error;
    };
    expect(without()).toMatch(/registry\.ts is missing/);
    expect(without(`{ id: "x" }`)).toMatch(/lists no casePrefix/);
  });
});

describe("checkName against the real repo", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const real = fsRepo(root);
  it("refuses taken names and accepts a fresh one", () => {
    expect(checkName(real, "research-summarize", "general").ok).toBe(false);
    expect(checkName(real, "cve-scan", "technology").ok).toBe(false);
    expect(checkName(real, "vendor-onboarding", "general")).toEqual({ ok: true, planned: false });
    for (const name of ["api", "worker", "web", "agent-kit", "skills", "telemetry", "create-agent", "mcp-server-kit"]) expect(checkName(real, name, "general").ok, name).toBe(false);
  });
  it("treats a planned agent folder as fill-in-able", () => {
    expect(checkName(real, "aml-alert-investigator", "financial-services")).toEqual({ ok: true, planned: true });
  });
});
