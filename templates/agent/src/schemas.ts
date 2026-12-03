import { z } from "zod";

/** Starts a case: the item to decide on. */
export const CaseInput = z.object({ itemId: z.string().regex(/^ITEM-\d{4}$/) });
export type CaseInput = z.infer<typeof CaseInput>;

/** An item as the get_item tool returns it. Defined here: the agent reaches its server only through MCP. */
export const Item = z.object({
  id: z.string(),
  requester: z.string(),
  amountCents: z.number().int(),
  category: z.enum(["software", "hardware", "travel", "services"]),
  text: z.string(),
});
export type Item = z.infer<typeof Item>;

/** What the model proposes. The routing rules, not the model, decide whether a person must approve it. */
export const Proposal = z.object({
  outcome: z.enum(["approved", "rejected"]),
  rationale: z.string().min(1).max(2000),
  citedFields: z.array(z.string()).min(1),
});
export type Proposal = z.infer<typeof Proposal>;
