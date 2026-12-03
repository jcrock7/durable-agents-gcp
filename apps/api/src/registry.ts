// The agents the portal shows (ADR-0021). Built agents have a task queue and workflow types;
// the rest are listed as "Coming soon".
import { agentConfig as cveConfig } from "@agents/cve-remediator/config";
import { agentConfig as finopsConfig } from "@agents/finops-cost-sentinel/config";
import { agentConfig as invoiceConfig } from "@agents/invoice-exception-resolver/config";
// create-agent: api-import

/**
 * The words an agent's own screens use (docs/design/agent-portal/agent-screen-guidelines.md).
 * Anything left out falls back to the neutral word; screens that list several agents use neutral words only.
 */
export interface Vocabulary {
  /** One unit of work, singular and plural: "Invoice", "Brief", "Incident". */
  case: string;
  cases: string;
  /** What the agent gathered to support its proposal, and one item of it. */
  sources: string;
  source: string;
  /** Prefix of a citation tag: E1, S1, F1. */
  citePrefix: string;
  /** The ruled table of the case's figures. */
  figures: string;
  /** Where a rule stopped the agent or a person overrode one. */
  ruleStops: string;
  /** What the agent proposes. */
  proposal: string;
  /** The approve button when no write-specific label applies. */
  approve: string;
  /** The rule a ◇ mark checks a figure against. */
  ruleName: string;
  /** Who takes an escalated case. */
  specialist: string;
  /** The other party on a case (a vendor, a service owner), when there is one. */
  counterparty: string;
  searchHint: string;
  sendBackHint: string;
  escalateHint: string;
}

/** Which shared blocks an agent's case page shows, in order, in the main column and the margin column. */
export interface Layout {
  case: { main: string[]; margin: string[] };
}

/** One write tool and how the case page names it (decision.ts writesOf). */
export interface WriteTool {
  /** Plain name of the write, e.g. "Pull request opened". */
  label: string;
  /**
   * Set when a published rule makes this write, never a person's decision (a reminder, an issue for
   * the owners when the case ends with them): the sentence naming that rule. Unset: the write follows
   * the decision on the case, a person's approval or the approval rules.
   */
  rule?: string;
}

/** A routing reason code the workflow records (route.reasons), in plain words. */
export interface ReasonLabel {
  label: string;
  group?: "policy" | "risk" | "evidence";
}

export interface AgentEntry {
  id: string;
  name: string;
  purpose: string;
  pattern: string;
  blurb: string;
  /** Avatar file under the web app's /avatars/. */
  avatar: string;
  built: boolean;
  taskQueue?: string;
  /** The workflow type that is one case, and the workflow id prefix of real (not eval) cases. */
  caseType?: string;
  casePrefix?: string;
  /** Query that returns the case's state. */
  stateQuery?: string;
  /** LiteLLM key alias that carries this agent's budget. */
  keyAlias?: string;
  tools: string[];
  models: string;
  /** The agent's configured clocks, read from its config so the portal never restates them. */
  schedule?: {
    /** Days a proposal waits for a reviewer before the case expires to a specialist. */
    reviewDays: number;
    /** Waiting for a goods receipt: reminder days and the day the case escalates. */
    receipt?: { reminderDays: number[]; escalateDays: number };
    /** What happens when nobody decides in time, in a sentence. Unset: the shared wording (decision.ts deadlineOf). */
    onExpiry?: string;
  };
  /** The fixed checks that can stop this agent, each enforced in code or at the gateway. */
  guardrails?: string[];
  /** The approval rules, for explaining why a person is needed. An agent with no approval line has no amount. */
  approval?: { amountCents?: number; alwaysFor: string[] };
  /** Plain words for the reason codes its route records; codes left out are shown as neutral words. */
  reasons?: Record<string, ReasonLabel>;
  /** The tools that write to a system of record, by `server:tool`. Unset: the ERP write tools (decision.ts). */
  writes?: Record<string, WriteTool>;
  /**
   * How a case is titled, from its state: templates of {field} names, the first whose fields are all
   * recorded wins. Unset: the reference and the recorded case type.
   */
  caseTitle?: string[];
  /** Every case ends with a person deciding by design, so a "closed without a person" rate does not apply. */
  alwaysReviewed?: boolean;
  /** The case takes a `recheck` signal with a reason, while it waits on someone else. */
  recheck?: boolean;
  /** This agent's words for the shared components; the rest fall back to neutral words. */
  vocabulary?: Partial<Vocabulary>;
  /** The page recipe for this agent's case page, built from shared blocks only. */
  layout?: Layout;
}

export const AGENTS: AgentEntry[] = [
  {
    id: "invoice-exception-resolver",
    name: "Invoice Resolver",
    purpose: "Works invoices the ERP could not match",
    pattern: "Exception resolution",
    blurb: "Gathers evidence for unmatched invoices, proposes a fix, and asks before anything changes what gets paid.",
    avatar: "invoice-exception-resolver.svg",
    built: true,
    taskQueue: "invoice-exception-resolver",
    caseType: "resolveInvoiceException",
    casePrefix: "inv-",
    stateQuery: "caseState",
    keyAlias: "agent-invoice-exception-resolver",
    guardrails: [
      "Invoice text is screened for hidden instructions before the proposal; a hit stops the run",
      "Tools come from an allow-list; ERP writes are made only by the workflow, never by the model",
      "Model calls go through the gateway, which enforces the agent's budget and checks for prompt injection",
    ],
    tools: ["erp-read", "erp-write", "docs", "match-engine"],
    models: "fast · smart",
    schedule: { reviewDays: invoiceConfig.review.days, receipt: { reminderDays: [...invoiceConfig.wait.reminderDays], escalateDays: invoiceConfig.wait.escalateDays } },
    approval: { amountCents: invoiceConfig.approval.amountCents, alwaysFor: [...invoiceConfig.approval.alwaysFor] },
    recheck: true,
    vocabulary: {
      case: "Invoice", cases: "Invoices", sources: "Evidence", source: "Evidence Item", citePrefix: "E",
      figures: "Price Check", ruleStops: "Stopped by a Rule", proposal: "Proposed Resolution", approve: "Approve and Post to ERP",
      ruleName: "the approval line", specialist: "AP Specialist", counterparty: "Vendor",
      searchHint: "Search by case or vendor",
      sendBackHint: "Tell the agent what to do instead, e.g. ask the vendor for a credit memo",
      escalateHint: "What the specialist should check, e.g. the buyer should confirm this price with the vendor",
    },
    layout: { case: { main: ["figures", "proposal", "sources", "message"], margin: ["stops", "run", "recheck"] } },
  },
  {
    id: "cve-remediator",
    name: "Vulnerability Patcher",
    purpose: "Patches vulnerable dependencies by PR",
    pattern: "Remediation by pull request",
    blurb: "Finds services affected by a new advisory, patches and tests them in a sandbox, and opens a pull request for a person to merge.",
    avatar: "cve-remediator.svg",
    built: true,
    taskQueue: cveConfig.taskQueue,
    caseType: "remediateVulnerability",
    casePrefix: "cve-",
    stateQuery: "caseState",
    keyAlias: "agent-cve-remediator",
    guardrails: [
      "Repository text is screened for hidden instructions before the exposure verdict and the pull request; a hit stops the run",
      "Tools come from an allow-list; GitHub writes (branch, push, pull request, issue, comment) are made only by the workflow, never by the model",
      "Upgrades and patches are tested in a sandbox with install scripts off, no network during tests, and a time limit",
      `A model-written patch must pass the diff policy: only the service's own files, at most ${cveConfig.limits.patchLines} lines, no import of a package the service does not already depend on`,
      "Nothing is merged by the agent: the service's owners merge the pull request",
      "Model calls go through the gateway, which enforces the agent's budget and checks for prompt injection",
    ],
    tools: ["github", "osv", "sandbox-runner"],
    models: "fast · smart",
    schedule: {
      reviewDays: cveConfig.review.days,
      onExpiry: "If nobody decides by then, the case ends as expired and no pull request is opened.",
    },
    approval: { alwaysFor: [...cveConfig.approval.alwaysFor] },
    reasons: {
      code_change: { label: "A code change always needs a person" },
      major_bump: { label: "A major version upgrade always needs a person" },
      exposure_unknown: { label: "An unknown exposure always needs a person" },
      citations_invalid: { label: "The pull request did not cite valid findings", group: "evidence" },
    },
    writes: {
      "github:create_branch": { label: "Branch created" },
      "github:push_files": { label: "Files pushed" },
      "github:create_pull_request": { label: "Pull request opened" },
      "github:add_issue_comment": {
        label: "Reminder posted",
        rule: `The merge-wait rule posts a reminder on the pull request on days ${cveConfig.mergeWait.reminderDays.join(" and ")}; a reminder needs no approval.`,
      },
      "github:create_issue": {
        label: "Escalation issue opened",
        rule: "A case that ends with a person opens an issue for the service's owners, with the findings so far; opening it needs no approval.",
      },
    },
    caseTitle: ["{package} {current} in {service}", "{package} in {service}"],
    recheck: true,
    vocabulary: {
      case: "Vulnerability", cases: "Vulnerabilities", sources: "Findings", source: "Finding", citePrefix: "F",
      figures: "Exposure", ruleStops: "Policy Blocks", proposal: "Proposed Patch", approve: "Approve and Open PR",
      ruleName: "the severity threshold", specialist: "Service Owner", counterparty: "Service",
      searchHint: "Search by case, service or package",
      sendBackHint: "Tell the agent what to change, e.g. explain the breaking change in the pull request",
      escalateHint: "What the service's owners should check, e.g. whether the service still uses this code path",
    },
    layout: { case: { main: ["proposal", "advisories", "figures", "tests", "patch", "sources"], margin: ["stops", "run", "recheck"] } },
  },
  // create-agent: api-agents
  {
    id: "audit-evidence-collector",
    name: "Audit Collector",
    purpose: "Screens evidence for IT controls",
    pattern: "Evidence screening at scale",
    blurb: "Pulls a control's population, screens every sampled item in parallel, and drafts a workpaper where each finding cites its source.",
    avatar: "audit-evidence-collector.svg",
    built: false,
    tools: ["github", "asset-inventory", "audit-logs"],
    models: "fast · smart",
  },
  {
    id: "finops-cost-sentinel",
    name: "Cost Sentinel",
    purpose: "Explains cloud and GPU spend",
    pattern: "Analysis and explanation",
    blurb: "Answers a plain-English question about cloud spend: what moved and why, with figures from governed queries, and proposes fixes for idle or oversized machines that a person approves. It changes nothing itself.",
    avatar: "finops-cost-sentinel.svg",
    built: true,
    taskQueue: finopsConfig.taskQueue,
    caseType: "answerCostQuestion",
    casePrefix: "cost-",
    stateQuery: "caseState",
    keyAlias: "agent-finops-cost-sentinel",
    guardrails: [
      "Billing data is read only through governed, parameterized queries: the model picks a tool and its parameters, never a SQL statement",
      "Every figure in an answer comes from a tool result; a currency amount the model typed itself fails validation",
      "The drivers plus an everything-else row must add up to the headline change to the cent, or the answer is flagged as not reconciled",
      "Data and billing checks (missing export days, credits, adjustments) run before any usage explanation",
      "Tag values and resource names are treated as untrusted data; instructions found in them block the case",
      `Machines in production projects (${finopsConfig.waste.productionProjects.join(", ")}) are only ever rightsized or scheduled, never stopped`,
      "The agent changes no infrastructure: recommendations are recorded for a person to approve or reject",
      "Model calls go through the gateway, which enforces the agent's budget and checks for prompt injection",
    ],
    tools: ["finops-read", "finops-write"],
    models: "fast · smart",
    schedule: {
      reviewDays: finopsConfig.review.days,
      onExpiry: "If nobody decides by then, the recommendations are recorded as not reviewed; nothing changes.",
    },
    approval: { alwaysFor: ["stop_idle", "rightsize", "schedule_hours"] },
    writes: {
      "github:create_branch": { label: "Change branch created", rule: "Only after a person approves the recommendations: one finops/ branch per case in the pinned repository." },
      "github:push_files": { label: "Change file pushed", rule: "The approved changes as finops/changes/<case>.yaml, only after approval." },
      "github:create_pull_request": { label: "Change request opened", rule: "Only after approval: the owning teams merge it, or close it to decline. The agent changes no infrastructure." },
      "finops-write:record_answer": { label: "Answer recorded", rule: "Every answer is recorded with its evidence references as soon as it is written; recording an answer changes nothing and needs no approval." },
      "finops-write:record_recommendation": { label: "Recommendation recorded", rule: "A recommendation is recorded as proposed when the waste scan finds it, before anyone decides; recording it changes nothing." },
      "finops-write:set_recommendation_status": { label: "Recommendation decision recorded" },
    },
    caseTitle: ["{question}"],
    vocabulary: {
      case: "Question", cases: "Questions", sources: "Evidence", source: "Evidence Item", citePrefix: "E",
      figures: "Change", ruleStops: "Guardrail Stops", proposal: "Recommendations", approve: "Approve Recommendations",
      ruleName: "the reconciliation check", specialist: "Platform Lead", counterparty: "Owner",
      searchHint: "Search by case or question",
      sendBackHint: "Why the recommendations should not go ahead, e.g. the training job restarts next week",
    },
    layout: { case: { main: ["answer", "drivers", "data", "caveats", "proposal", "earlier", "sources", "followup"], margin: ["stops", "run"] } },
  },
  {
    id: "incident-commander",
    name: "Incident Commander",
    purpose: "Triages alerts and proposes fixes",
    pattern: "Monitor, diagnose, act",
    blurb: "Picks up an alert, correlates it with deploys, metrics and the runbook, and proposes the fix for the on-call person to approve.",
    avatar: "incident-commander.svg",
    built: false,
    tools: ["kubernetes", "prometheus", "grafana"],
    models: "fast · smart",
    vocabulary: {
      case: "Incident", cases: "Incidents", sources: "Signals", source: "Signal", citePrefix: "G",
      figures: "Impact", ruleStops: "Guardrail Stops", proposal: "Proposed Fix", approve: "Approve and Run",
      ruleName: "the change window", specialist: "On-call Engineer", counterparty: "Service",
    },
  },
  {
    id: "research-summarize",
    name: "Research Analyst",
    purpose: "Writes cited research briefs",
    pattern: "Platform reference agent",
    blurb: "Researches a question from allow-listed sources and writes a cited brief for review.",
    avatar: "research-summarize.svg",
    built: true,
    taskQueue: "research-summarize",
    caseType: "researchAndSummarize",
    casePrefix: "research-",
    stateQuery: "progress",
    keyAlias: "agent-research-summarize",
    alwaysReviewed: true,
    guardrails: [
      "Fetches only from en.wikipedia.org",
      "Model calls go through the gateway, which enforces the agent's budget and checks for prompt injection",
    ],
    tools: ["wikipedia (HTTP allow-list)"],
    models: "fast · smart",
    vocabulary: {
      case: "Brief", cases: "Briefs", sources: "Sources", source: "Source", citePrefix: "S",
      figures: "Coverage", ruleStops: "Held for Review", proposal: "Draft Brief", approve: "Approve Brief",
      ruleName: "the citation rule", searchHint: "Search by case or question",
      sendBackHint: "Tell the agent what to change in the brief",
    },
    layout: { case: { main: ["proposal", "sources"], margin: ["figures", "run"] } },
  },
];

export const agentById = (id: string) => AGENTS.find((a) => a.id === id);
export const agentForWorkflow = (workflowId: string) => AGENTS.find((a) => a.casePrefix && workflowId.startsWith(a.casePrefix));

/** The MCP servers and platform services the portal reports on (Kubernetes object names). */
export const MCP_SERVERS = [
  { name: "mcp-erp-read", kind: "MCP Toolbox · read-only role" },
  { name: "mcp-erp-write", kind: "MCP Toolbox · workflow only" },
  { name: "mcp-docs", kind: "Custom · document store" },
  { name: "mcp-match-engine", kind: "Custom · HPA on CPU" },
  { name: "mcp-finops-read", kind: "MCP Toolbox · read-only role" },
  { name: "mcp-finops-write", kind: "MCP Toolbox · workflow only" },
  // create-agent: api-mcp-servers
];
