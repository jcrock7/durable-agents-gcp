import { describe, expect, it } from "vitest";
import { route } from "../dist/route.js";

describe("route", () => {
  it.each([
    { amountCents: 49_999, category: "software", outcome: "approved", expected: { needsPerson: false, reasons: [] } },
    { amountCents: 50_000, category: "software", outcome: "approved", expected: { needsPerson: true, reasons: ["over_amount"] } },
    { amountCents: 100, category: "services", outcome: "approved", expected: { needsPerson: true, reasons: ["category_services"] } },
    { amountCents: 100, category: "travel", outcome: "rejected", expected: { needsPerson: true, reasons: ["proposed_rejection"] } },
  ])("$amountCents cents, $category, $outcome", ({ amountCents, category, outcome, expected }) => {
    expect(route({ amountCents, category }, { outcome })).toEqual(expected);
  });
});
