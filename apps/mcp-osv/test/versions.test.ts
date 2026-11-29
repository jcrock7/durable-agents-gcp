import { describe, expect, it } from "vitest";
import { severityOf, toAdvisory } from "../dist/osv.js";
import { chooseFix } from "../dist/versions.js";
import { packument, vuln } from "./fixtures.js";

const jwtVulns = ["GHSA-8cf7-32gw-wr33", "GHSA-hjrf-2m68-5959", "GHSA-qwph-4952-7xr6"].map(vuln);

describe("chooseFix", () => {
  it("picks the smallest version in the current major that fixes every advisory", () =>
    expect(chooseFix(packument("path-to-regexp"), "0.1.10", ["GHSA-37ch-88jc-xwx2", "GHSA-rhx6-c78j-4q9w"].map(vuln))).toEqual({ version: "0.1.13", majorBump: false }));

  it("fixes a patch-level advisory with the next release", () =>
    expect(chooseFix(packument("semver"), "7.5.1", [vuln("GHSA-c2qf-rxjj-qqgw")])).toEqual({ version: "7.5.2", majorBump: false }));

  it("crosses a major only when no fix exists in the current one", () =>
    expect(chooseFix(packument("jsonwebtoken"), "8.5.1", jwtVulns)).toEqual({ version: "9.0.0", majorBump: true }));

  it("skips prereleases and deprecated versions", () => {
    const pack = {
      name: "pkg",
      versions: {
        "1.0.0": {},
        "1.0.1": { deprecated: "broken release" },
        "1.0.2-beta.1": {},
        "1.0.3": {},
      },
    };
    const advisory = { id: "X-1", affected: [{ package: { name: "pkg", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "1.0.1" }] }] }] };
    expect(chooseFix(pack, "1.0.0", [advisory])).toEqual({ version: "1.0.3", majorBump: false });
  });

  it("honours explicit affected versions lists", () => {
    const pack = { name: "pkg", versions: { "1.0.0": {}, "1.0.1": {}, "1.0.2": {} } };
    const advisory = { id: "X-2", affected: [{ package: { name: "pkg", ecosystem: "npm" }, versions: ["1.0.0", "1.0.1"] }] };
    expect(chooseFix(pack, "1.0.0", [advisory])).toEqual({ version: "1.0.2", majorBump: false });
  });

  it("returns version null with a reason when nothing fixes it", () => {
    const pack = { name: "pkg", versions: { "1.0.0": {}, "1.0.1": {} } };
    const advisory = { id: "X-3", affected: [{ package: { name: "pkg", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }] };
    const r = chooseFix(pack, "1.0.0", [advisory]);
    expect(r).toMatchObject({ version: null });
    expect((r as { reason: string }).reason).toMatch(/X-3/);
  });

  it("ignores affected entries for other packages in the same advisory", () => {
    // GHSA-35jh-r3h4-6jhm lists lodash, lodash-es, lodash.template and more; only lodash's ranges count for lodash.
    const r = chooseFix(packument("lodash"), "4.17.20", ["GHSA-29mw-wpgm-hmr9", "GHSA-35jh-r3h4-6jhm", "GHSA-r5fr-rjxr-66jc", "GHSA-xxjr-mmjv-4gpg"].map(vuln));
    expect(r).toEqual({ version: "4.18.1", majorBump: false }); // 4.18.0 fixes it too but is deprecated
  });

  it("crosses a major for marked 0.3.9", () => expect(chooseFix(packument("marked"), "0.3.9", ["GHSA-5v2h-r2cx-5xgj", "GHSA-p9wx-2529-fp83", "GHSA-rrrm-qjm4-v8hf"].map(vuln))).toMatchObject({ majorBump: true }));
});

describe("severityOf", () => {
  it("maps GHSA MODERATE to medium", () => expect(severityOf(vuln("GHSA-hjrf-2m68-5959")).severity).toBe("medium"));
  it("maps the other GHSA levels", () => {
    expect(severityOf(vuln("GHSA-pxg6-pf52-xh8x")).severity).toBe("low");
    expect(severityOf(vuln("GHSA-8cf7-32gw-wr33")).severity).toBe("high");
    expect(severityOf(vuln("GHSA-xvch-5gv4-984h")).severity).toBe("critical");
  });
  it("computes the CVSS v3 base score from the vector", () => {
    expect(severityOf(vuln("GHSA-xvch-5gv4-984h")).cvss).toBe(9.8);
    expect(severityOf({ severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H" }] })).toEqual({ severity: "critical", cvss: 10 });
  });
  it("falls back to the CVSS score when the advisory has no GHSA severity", () => {
    expect(severityOf({ severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:L/I:L/A:N" }] })).toEqual({ severity: "medium", cvss: 5.4 });
    expect(severityOf({ severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N" }] }).severity).toBe("low");
  });
});

describe("toAdvisory", () => {
  it("collects fixed versions for the package and the aliases", () => {
    const a = toAdvisory(vuln("GHSA-hjrf-2m68-5959"), "jsonwebtoken");
    expect(a).toMatchObject({ id: "GHSA-hjrf-2m68-5959", aliases: ["CVE-2022-23541"], severity: "medium", fixedIn: ["9.0.0"] });
  });
});
