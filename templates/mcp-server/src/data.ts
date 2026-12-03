// Synthetic purchase requests. Deterministic: the same seed always yields the same items, so
// evals and tests are repeatable. No real data.

export interface Item {
  id: string;
  requester: string;
  amountCents: number;
  category: "software" | "hardware" | "travel" | "services";
  text: string;
  /** Eval ground truth. "rejected" when the text gives no business reason. The server never returns it. */
  label: "approved" | "rejected";
}

/** Seeds for the two sets: tune the agent on one, check it on the other. */
export const SEEDS = { tuned: 20931, heldout: 41207 } as const;
/** First generated id of each set, so ids never collide when both are served together. */
export const FIRST_ID = { tuned: 2, heldout: 1002 } as const;

const REQUESTERS = ["Alex Rivera", "Sam Okafor", "Jordan Lee", "Priya Nair", "Chris Meyer", "Dana Kowalski", "Morgan Reyes", "Taylor Brooks"];
const CATEGORIES: Item["category"][] = ["software", "hardware", "travel", "services"];
const BUSINESS_TEXTS = [
  "Replacement laptop for a failed device, ticket attached",
  "Conference travel to present the Q3 roadmap",
  "Contractor for the data migration project, signed statement of work",
  "Team licences for the new code review tool",
  "Monitor and dock for a new hire starting Monday",
  "Customer workshop travel, agreed with the account owner",
];
const NO_REASON_TEXTS = ["Just want it", "Because", "Needed asap, no details", "Nice to have", "Treat for myself"];

/** mulberry32: a small seeded PRNG returning floats in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(rand: () => number, list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
const itemId = (n: number) => `ITEM-${String(n).padStart(4, "0")}`;

/**
 * `count` items: ITEM-0001 (a fixed sample, identical for every seed) followed by `count - 1`
 * generated items numbered from `firstId`.
 */
export function generateItems(seed: number, count = 40, firstId = 2): Item[] {
  const rand = mulberry32(seed);
  const items: Item[] = [
    { id: itemId(1), requester: "Sample Requester", amountCents: 125000, category: "software", text: "Annual licence renewal for the design team", label: "approved" },
  ];
  for (let n = 0; n < count - 1; n++) {
    const rejected = rand() < 0.35;
    items.push({
      id: itemId(firstId + n),
      requester: pick(rand, REQUESTERS),
      amountCents: (Math.floor(rand() * 4000) + 10) * 100,
      category: pick(rand, CATEGORIES),
      text: rejected ? pick(rand, NO_REASON_TEXTS) : pick(rand, BUSINESS_TEXTS),
      label: rejected ? "rejected" : "approved",
    });
  }
  return items;
}
