import type { AgentRegistration } from "@agents/agent-kit";
import { cveRemediatorAgent } from "@agents/cve-remediator";
import { finopsCostSentinelAgent } from "@agents/finops-cost-sentinel";
import { invoiceExceptionResolverAgent } from "@agents/invoice-exception-resolver";
import { researchSummarizeAgent } from "@agents/research-summarize";

/** Every agent this worker runs. To add one: add its package as a dependency and list it here. */
export const agents: AgentRegistration[] = [researchSummarizeAgent, invoiceExceptionResolverAgent, cveRemediatorAgent, finopsCostSentinelAgent];
