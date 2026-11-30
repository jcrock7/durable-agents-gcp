// M6: approved recommendations leave the agent as a change request - one pull request in the
// pinned repository that adds finops/changes/<case>.yaml. Merging it is the owning teams'
// agreement, and their own tooling applies it; the agent changes no infrastructure. Pure functions:
// the activity builds the file and the pull request text from them.
import { formatUsd } from "./analysis.js";
import type { Recommendation } from "./types.js";

export interface ChangeRequestInput {
  caseId: string;
  question: string;
  approver: string;
  /** The day the recommendations were approved, YYYY-MM-DD. */
  approvedOn: string;
  recommendations: Recommendation[];
}

export const changeBranch = (caseId: string) => `finops/${caseId}`;
export const changePath = (caseId: string) => `finops/changes/${caseId}.yaml`;
export const CHANGE_LABELS = ["finops", "cost-change"];

const approved = (input: ChangeRequestInput) => input.recommendations.filter((r) => r.status === "approved");
const usd = (cents: number) => (cents / 100).toFixed(2);
/** A YAML scalar: plain when it is safe, double-quoted otherwise. */
const scalar = (v: string) => (/^[A-Za-z0-9_./:@()-][A-Za-z0-9_./:@() ,>-]*$/.test(v) && !/:\s|\s#/.test(v) && !/^(true|false|null|yes|no|on|off|~)$/i.test(v) ? v : JSON.stringify(v));

function changeOf(r: Recommendation): { change: string; undo: string } {
  switch (r.type) {
    case "rightsize":
      return { change: r.change ? `${r.change.from} -> ${r.change.to}` : "one machine size down", undo: r.change ? `resize back to ${r.change.from}` : "resize back to the previous machine type" };
    case "stop_idle":
      return { change: "running -> stopped", undo: "start the machine again" };
    case "schedule_hours":
      return { change: "always on -> weekdays only", undo: "remove the schedule" };
  }
}

/** finops/changes/<case>.yaml: what was approved, by whom, on what evidence, and how to undo each change. */
export function changeFile(input: ChangeRequestInput): string {
  const items = approved(input);
  const lines = [
    "# Approved cost changes from the FinOps Cost Sentinel. Generated: do not edit.",
    "# Merging this pull request records the owning teams' agreement; their own tooling applies the changes.",
    `case: ${scalar(input.caseId)}`,
    `question: ${JSON.stringify(input.question)}`,
    `approved_by: ${scalar(input.approver)}`,
    `approved_on: ${input.approvedOn}`,
    "changes:",
  ];
  for (const r of items) {
    const { change, undo } = changeOf(r);
    lines.push(
      `  - action: ${r.type}`,
      `    resource: ${scalar(r.resourceId)}`,
      `    project: ${scalar(r.subAccountId)}`,
      `    owner: ${r.team ? scalar(r.team) : "(no owner tag)"}`,
      `    change: ${scalar(change)}`,
      `    monthly_saving_usd: ${usd(r.monthlySavingCents)}`,
      `    saving_basis: ${JSON.stringify(r.basis)}`,
      `    evidence: [${r.evidenceRefs.join(", ")}]`,
      `    undo: ${scalar(undo)}`,
    );
  }
  lines.push(`total_monthly_saving_usd: ${usd(items.reduce((s, r) => s + r.monthlySavingCents, 0))}`, "");
  return lines.join("\n");
}

/** The pull request's title, body and labels. */
export function changePullRequest(input: ChangeRequestInput): { title: string; body: string; labels: string[] } {
  const items = approved(input);
  const total = items.reduce((s, r) => s + r.monthlySavingCents, 0);
  const rows = items.map((r) => `| ${r.type} | ${r.resourceName} | ${r.subAccountId} | ${r.team ?? "(no owner tag)"} | ${formatUsd(r.monthlySavingCents)} |`);
  return {
    title: `FinOps: ${items.length} approved cost ${items.length === 1 ? "change" : "changes"} from ${input.caseId} (${formatUsd(total)} a month)`,
    body: [
      `The FinOps Cost Sentinel answered "${input.question}" (case \`${input.caseId}\`) and proposed these changes; ${input.approver} approved them on ${input.approvedOn}.`,
      "",
      "| Action | Resource | Project | Owner | Monthly saving |",
      "|---|---|---|---|---|",
      ...rows,
      "",
      `Total: ${formatUsd(total)} a month. Each saving was computed by the governed query \`estimate_savings\`; the evidence references are in \`${changePath(input.caseId)}\` and in the case's history.`,
      "",
      "Merging this records the owning teams' agreement; the agent changes no infrastructure. Close it to decline.",
    ].join("\n"),
    labels: CHANGE_LABELS,
  };
}
