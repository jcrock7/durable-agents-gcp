// The text the generator inserts above each `create-agent: <slot>` marker (spec "Wiring the generator edits").
// Each snippet is written at indentation zero and ends with a newline; plan.ts indents every line to the
// marker's own indentation, so a marker can move without its snippet changing.
import type { Names } from "./names.js";

export type Snippet = (n: Names, industry: string) => string;

const lines = (...ls: string[]) => ls.map((l) => `${l}\n`).join("");
const configVar = (n: Names) => `${n.camel}Config`;

/** apps/worker/src/agents.ts */
export const workerImport: Snippet = (n) => lines(`import { ${n.camel}Agent } from "@agents/${n.kebab}";`);
export const workerList: Snippet = (n) => lines(`${n.camel}Agent,`);

/** apps/api/src/registry.ts and apps/api/src/demo.ts: the agent's plain-data config. */
export const apiImport: Snippet = (n) => lines(`import { agentConfig as ${configVar(n)} } from "@agents/${n.kebab}/config";`);

/** The portal's words for an agent, as source literals; a "Coming soon" entry's own words replace the neutral ones. */
export interface EntryWords {
  name: string;
  purpose: string;
  pattern: string;
  blurb: string;
  avatar: string;
}
export const ENTRY_WORDS = ["name", "purpose", "pattern", "blurb", "avatar"] as const;
/** What a built entry keeps from its "Coming soon" entry: its words, and its vocabulary block as source text. */
export type Keep = Partial<EntryWords> & { vocabulary?: string };

/** apps/api/src/registry.ts: a built AgentEntry, in neutral words unless `keep` gives the planned entry's (spec "Portal"). */
export function agentEntry(n: Names, keep: Keep = {}): string {
  const c = configVar(n);
  const words: EntryWords = {
    name: JSON.stringify(n.title),
    purpose: `"Proposes an outcome for each item"`,
    pattern: `"Propose, route, review"`,
    blurb: `"Reads an item through its tools, proposes an outcome, and asks a person to approve where the rules require it before recording the decision."`,
    avatar: `"${n.kebab}.svg"`,
  };
  for (const k of ENTRY_WORDS) {
    const kept = keep[k];
    if (kept !== undefined) words[k] = kept;
  }
  return lines(
    "{",
    `  id: "${n.kebab}",`,
    ...ENTRY_WORDS.map((k) => `  ${k}: ${words[k]},`),
    "  built: true,",
    `  taskQueue: "${n.kebab}",`,
    `  caseType: ${c}.workflowType,`,
    `  casePrefix: "${n.kebab}-",`,
    `  stateQuery: "caseState",`,
    `  keyAlias: "agent-${n.kebab}",`,
    "  guardrails: [",
    `    "Tools come from an allow-list; writes are made only by the workflow, never by the model",`,
    `    "Model calls go through the gateway, which enforces the agent's budget and checks for prompt injection",`,
    "  ],",
    `  tools: ["${n.kebab}"],`,
    `  models: "smart",`,
    `  schedule: { reviewDays: ${c}.review.days, onExpiry: "If nobody decides by then, the case ends as expired and no decision is recorded." },`,
    // The route records category_<category> for an always-reviewed category, so alwaysFor lists those codes.
    `  approval: { amountCents: ${c}.approval.amountCents, alwaysFor: ${c}.approval.alwaysFor.map((category) => \`category_\${category}\`) },`,
    "  reasons: {",
    `    over_amount: { label: "At or over the approval amount" },`,
    `    ...Object.fromEntries(${c}.approval.alwaysFor.map((category) => [\`category_\${category}\`, { label: \`A \${category} item always needs a person\` }])),`,
    `    proposed_rejection: { label: "A proposed rejection always needs a person" },`,
    "  },",
    `  writes: { "${n.kebab}:record_decision": { label: "Decision recorded" } },`,
    `  caseTitle: ["{itemId} · {proposal.outcome}", "{itemId}"],`,
    ...(keep.vocabulary !== undefined ? [`  vocabulary: ${keep.vocabulary},`] : []),
    `  layout: { case: { main: ["proposal", "sources"], margin: ["figures", "stops", "run"] } },`,
    "},",
  );
}
export const apiAgents: Snippet = (n) => agentEntry(n);

/** apps/api/src/registry.ts MCP_SERVERS */
export const apiMcpServers: Snippet = (n) => lines(`{ name: "mcp-${n.kebab}", kind: "Custom · stub tools" },`);

/** apps/api/src/demo.ts MODEL_ACTIVITIES: the starter's one model activity. Shared by every scaffolded agent, so inserted once. */
export const MODEL_ACTIVITY = "proposeOutcome";
export const apiModelActivities: Snippet = () => lines(`"${MODEL_ACTIVITY}",`);

/** apps/api/src/demo.ts: POST /api/demo/<name>-sample, registered with the other demo routes (DEMO_CONTROLS only). */
export const apiDemoStart: Snippet = (n) => {
  const c = configVar(n);
  return lines(
    `// ${n.kebab}: a sample case on ITEM-0001, the item the stub MCP server always holds.`,
    `app.post("/api/demo/${n.kebab}-sample", async () => {`,
    `  const workflowId = \`\${${c}.casePrefix}\${Date.now().toString(36)}\`;`,
    `  await temporal.start(${c}.workflowType, ${c}.taskQueue, workflowId, { itemId: "ITEM-0001" });`,
    "  return { workflowId };",
    "});",
    "",
  );
};

/** apps/web/src/live/graphs.ts: Read → Propose → Route (Policy) → Review Gate (Person) → Record. */
export const webGraphs: Snippet = (n) =>
  lines(
    `"${n.kebab}": {`,
    "  nodes: [",
    `    { id: "read", label: "Read", activities: ["readItem"], timeline: ["Read item"] },`,
    `    { id: "propose", label: "Propose", activities: ["${MODEL_ACTIVITY}"], timeline: ["Propose", "Revise proposal"], usage: ["Propose (version 1)", "Propose (version 2)", "Propose (version 3)"] },`,
    `    { id: "route", label: "Route", activities: [], timeline: ["Route"], hint: "Policy" },`,
    `    { id: "gate", label: "Review Gate", activities: [], timeline: ["Waiting for approval", "Approved", "Sent back", "Escalated by reviewer", "Escalated", "Expired"], hint: "Person", gate: true },`,
    `    { id: "record", label: "Record", activities: ["recordDecision"], timeline: ["Record decision"], hint: "Write" },`,
    "  ],",
    "},",
  );

/** apps/web/src/domain/index.ts */
export const webDomainImport: Snippet = (n) => lines(`import { ${n.pascal}Actions, ${n.pascal}Case, ${n.pascal}Empty } from "./${n.kebab}.js";`);
export const webDomain: Snippet = (n) => lines(`"${n.kebab}": { Case: ${n.pascal}Case, Actions: ${n.pascal}Actions, Empty: ${n.pascal}Empty },`);

/** scripts/lib/k8s.sh: the LiteLLM budget (default $2 per 30 days) and the MCP server to wait for. */
export const budgets: Snippet = (n) => lines(`"${n.kebab}=2"`);
export const mcpWait: Snippet = (n) => lines(`mcp-${n.kebab}`);

/** scripts/<env>/apply-k8s.sh */
export const buildPush =
  (env: "local" | "gke"): Snippet =>
  (n) =>
    lines(`"\${REPO_ROOT}/scripts/${env}/build-push.sh" mcp-${n.kebab}`);

/** platform/mcp/kustomization.yaml */
export const mcpResources: Snippet = (n) => lines(`- ${n.kebab}`);

/** platform/k8s/overlays/<env>/kustomization.yaml: the server's image from images.env. */
export const imageReplacements: Snippet = (n) =>
  lines(
    `- source: { kind: ConfigMap, name: image-settings, fieldPath: data.MCP_${n.screaming}_IMAGE }`,
    "  targets:",
    `    - select: { kind: Deployment, name: mcp-${n.kebab} }`,
    `      fieldPaths: ["spec.template.spec.containers.[name=${n.kebab}].image"]`,
  );

/** platform/k8s/overlays/<env>/images.env.example */
const REGISTRY = { local: "gke-registry.localhost:5000", gke: "us-central1-docker.pkg.dev/your-project-id/agents" } as const;
export const images =
  (env: "local" | "gke"): Snippet =>
  (n) =>
    lines(`MCP_${n.screaming}_IMAGE=${REGISTRY[env]}/mcp-${n.kebab}:abc1234`);
