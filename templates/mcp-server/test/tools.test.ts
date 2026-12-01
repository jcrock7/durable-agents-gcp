import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, it } from "vitest";
import { FIRST_ID, generateItems, SEEDS } from "../dist/data.js";
import { createStarterServer, type Decision } from "../dist/server.js";

const served = () => generateItems(SEEDS.tuned, 40, FIRST_ID.tuned).concat(generateItems(SEEDS.heldout, 40, FIRST_ID.heldout).slice(1));

async function connect(store = new Map<string, Decision>()) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createStarterServer(store, served()).connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as Array<{ type: string; text: string }>)[0]!.text;
    return { isError: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
  };
  return { call, store };
}

describe("generateItems", () => {
  it("is deterministic per seed and differs between seeds", () => {
    expect(generateItems(1)).toEqual(generateItems(1));
    expect(generateItems(SEEDS.tuned)[5]).not.toEqual(generateItems(SEEDS.heldout)[5]);
  });

  it("ITEM-0001 is the same in every seed", () => {
    const a = generateItems(SEEDS.tuned)[0]!;
    expect(a).toEqual(generateItems(SEEDS.heldout)[0]);
    expect(a).toMatchObject({ id: "ITEM-0001", requester: "Sample Requester", amountCents: 125000, category: "software", text: "Annual licence renewal for the design team" });
  });

  it("returns count items, each with a label", () => {
    const items = generateItems(SEEDS.tuned, 40);
    expect(items).toHaveLength(40);
    for (const i of items) expect(["approved", "rejected"]).toContain(i.label);
    expect(items.some((i) => i.label === "rejected")).toBe(true);
    expect(items.some((i) => i.label === "approved")).toBe(true);
  });

  it("ids never collide between the served sets", () => {
    const ids = served().map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(79);
  });
});

describe("starter MCP server", () => {
  it("get_item returns the item without its label, and errors on an unknown id", async () => {
    const { call } = await connect();
    const ok = await call("get_item", { item_id: "ITEM-0001" });
    expect(ok.isError).toBe(false);
    expect(ok.json).toMatchObject({ id: "ITEM-0001", amountCents: 125000 });
    expect(ok.json).not.toHaveProperty("label");
    const bad = await call("get_item", { item_id: "ITEM-9999" });
    expect(bad.isError).toBe(true);
  });

  it("record_decision is idempotent by case_id", async () => {
    const { call, store } = await connect();
    const first = await call("record_decision", { case_id: "c1", item_id: "ITEM-0001", outcome: "approved", note: "fine" });
    expect(first.json).toMatchObject({ outcome: "approved" });
    const again = await call("record_decision", { case_id: "c1", item_id: "ITEM-0001", outcome: "rejected", note: "changed my mind" });
    expect(again.json).toMatchObject({ outcome: "approved", note: "fine", repeated: true });
    expect(store.size).toBe(1);
  });

  it("record_decision refuses an unknown item", async () => {
    const { call, store } = await connect();
    const r = await call("record_decision", { case_id: "c2", item_id: "ITEM-9999", outcome: "approved", note: "" });
    expect(r.isError).toBe(true);
    expect(store.size).toBe(0);
  });

  it("list_items lists ids only", async () => {
    const { call } = await connect();
    const r = await call("list_items");
    expect(r.json).toHaveLength(79);
    expect(r.json[0]).toBe("ITEM-0001");
    expect(r.text).not.toContain("requester");
  });
});
