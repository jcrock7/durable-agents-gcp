// Routing rules: whether a person must approve a proposal. Plain, workflow-safe code over config
// values; the model proposes, these rules decide (ADR-0020). The reason codes are the ones the portal
// labels (the agent's `reasons` in apps/api/src/registry.ts): over_amount, category_<category> and
// proposed_rejection.
import { agentConfig } from "./agent.config.js";

type Approval = { amountCents: number; alwaysFor: readonly string[] };

export function route(
  item: { amountCents: number; category: string },
  proposal: { outcome: string },
  config: Approval = agentConfig.approval,
): { needsPerson: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (item.amountCents >= config.amountCents) reasons.push("over_amount");
  if (config.alwaysFor.includes(item.category)) reasons.push(`category_${item.category}`);
  if (proposal.outcome === "rejected") reasons.push("proposed_rejection");
  return { needsPerson: reasons.length > 0, reasons };
}
