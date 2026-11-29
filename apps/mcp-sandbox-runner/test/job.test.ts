import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildJob, jobName, MAX_FILES_BYTES, parseResult, parseRunInput } from "../dist/index.js";

const input = parseRunInput({ repo: "acme/cve-fleet", sha: "a".repeat(40), service: "svc-auth", caseId: "cve-svc-auth-jsonwebtoken", attempt: "upgrade-1", upgrade: { package: "jsonwebtoken", version: "9.0.0" } });
const base = { image: "sandbox:1", limits: { cpu: "1", memory: "2Gi", installTimeoutSec: 300, testTimeoutSec: 600 } };
const envOf = (c: { env?: Array<{ name: string; value?: string }> }) => Object.fromEntries((c.env ?? []).map((e) => [e.name, e.value]));

describe("buildJob", () => {
  it("builds a locked-down Job", () => {
    const job = buildJob({ ...input, ...base, runtimeClass: "gvisor" });
    const pod = job.spec!.template.spec!;
    expect(pod.runtimeClassName).toBe("gvisor");
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.enableServiceLinks).toBe(false);
    expect(pod.restartPolicy).toBe("Never");
    expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } });
    const initEnv = pod.initContainers![0].env!;
    for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) {
      expect(initEnv).toContainEqual({ name, value: "http://sandbox:$(SANDBOX_PROXY_PASSWORD)@sandbox-egress:3128" });
    }
    // Kubernetes expands $(VAR) only from variables listed earlier.
    expect(initEnv[0]).toEqual({ name: "SANDBOX_PROXY_PASSWORD", valueFrom: { secretKeyRef: { name: "sandbox-egress-auth", key: "password" } } });
    expect(initEnv.filter((e) => e.valueFrom)).toHaveLength(1);
    expect(JSON.stringify(pod.containers)).not.toMatch(/sandbox-egress-auth|secretKeyRef|proxy/i);
    expect(JSON.stringify(pod.volumes)).not.toContain("secret");
    expect(pod.containers[0].env?.some((e) => e.name.endsWith("PROXY"))).toBe(false);
    expect(pod.containers[0].env?.some((e) => /proxy/i.test(e.name))).toBe(false);
    for (const c of [...pod.initContainers!, ...pod.containers]) {
      expect(c.image).toBe("sandbox:1");
      expect(c.securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, runAsNonRoot: true, capabilities: { drop: ["ALL"] } });
      expect(c.resources).toEqual({ requests: { cpu: "1", memory: "2Gi" }, limits: { cpu: "1", memory: "2Gi" } });
    }
    expect(pod.volumes!.every((v) => v.emptyDir)).toBe(true);
    expect(pod.containers[0].volumeMounts).toContainEqual(expect.objectContaining({ name: "meta", readOnly: true }));
    expect(job.metadata!.labels!["sandbox.agents/phase"]).toBe("run");
    expect(job.metadata!.labels!["sandbox.agents/case"]).toBe("cve-svc-auth-jsonwebtoken");
    expect(job.spec!.template.metadata?.labels?.["sandbox.agents/phase"]).toBe("run");
    expect(job.spec!.backoffLimit).toBe(0);
    expect(job.spec!.ttlSecondsAfterFinished).toBeGreaterThan(0);
    expect(job.spec!.activeDeadlineSeconds).toBe(300 + 600);
  });

  it("passes every input as an env var and never puts one in the script", () => {
    const patch = "--- a/svc-auth/src/a.ts\n+++ b/svc-auth/src/a.ts\n@@ -1 +1 @@\n-a\n+b $(rm -rf /) `id`\n";
    const job = buildJob({ ...parseRunInput({ ...input, patch }), ...base });
    const [init, test] = [job.spec!.template.spec!.initContainers![0]!, job.spec!.template.spec!.containers[0]!];
    expect(envOf(init)).toMatchObject({ SBX_REPO: "acme/cve-fleet", SBX_SHA: "a".repeat(40), SBX_SERVICE: "svc-auth", SBX_UPGRADE_PACKAGE: "jsonwebtoken", SBX_UPGRADE_VERSION: "9.0.0", SBX_PATCH_B64: Buffer.from(patch).toString("base64") });
    expect(envOf(init)).not.toHaveProperty("SBX_PATCH");
    expect(envOf(test)).toMatchObject({ SBX_SERVICE: "svc-auth" });
    expect(envOf(test)).not.toHaveProperty("SBX_PATCH_B64");
    const scripts = [...(init.command ?? []), ...(init.args ?? []), ...(test.command ?? []), ...(test.args ?? [])].join("\n");
    for (const value of ["acme/cve-fleet", "a".repeat(40), "jsonwebtoken", "9.0.0", "rm -rf", "cve-svc-auth"]) expect(scripts).not.toContain(value);
    expect(scripts).toContain('"https://codeload.github.com/${SBX_REPO}/tar.gz/${SBX_SHA}"');
    expect(scripts).toContain("--strip-components=1");
    expect(scripts).toContain("--ignore-scripts");
    expect(scripts).toContain("--ignore-workspace");
    expect(scripts).toContain("--ignore-pnpmfile");
    expect(envOf(test).SBX_EMIT_RESULT).toContain("@@SANDBOX_RESULT@@");
  });

  it("leaves Kubernetes no $(VAR) or $$ to expand anywhere but the proxy URLs", () => {
    const patch = "--- a/svc-auth/src/a.ts\n+++ b/svc-auth/src/a.ts\n@@ -1 +1 @@\n-a\n+const p = `$(SANDBOX_PROXY_PASSWORD) $(HTTPS_PROXY) $${x}`;\n";
    const pod = buildJob({ ...parseRunInput({ ...input, patch }), ...base }).spec!.template.spec!;
    for (const c of [...pod.initContainers!, ...pod.containers]) {
      for (const e of c.env ?? []) {
        if (/^(HTTPS?_PROXY|https?_proxy)$/.test(e.name)) expect(e.value).toBe("http://sandbox:$(SANDBOX_PROXY_PASSWORD)@sandbox-egress:3128");
        else expect(e.value ?? "", e.name).not.toContain("$");
      }
      const names = (c.env ?? []).map((e) => e.name);
      for (const text of [...(c.command ?? []), ...(c.args ?? [])]) {
        expect(text).not.toContain("$$");
        for (const m of text.matchAll(/\$\(([A-Za-z_][A-Za-z0-9_]*)\)/g)) expect(names, `$(${m[1]}) in ${c.name}`).not.toContain(m[1]);
      }
    }
  });

  it("passes the patch byte for byte, $(VAR) and $$ included", () => {
    const patch = "--- a/svc-auth/src/a.ts\n+++ b/svc-auth/src/a.ts\n@@ -1 +1 @@\n-a\n+const p = `$(SANDBOX_PROXY_PASSWORD) $${x} \u00e9`;\n";
    const init = buildJob({ ...parseRunInput({ ...input, patch }), ...base }).spec!.template.spec!.initContainers![0]!;
    expect(Buffer.from(envOf(init).SBX_PATCH_B64!, "base64").toString("utf8")).toBe(patch);
    expect(init.args!.join("\n")).toContain("base64 -d");
  });

  it("keeps the encoded patch well under Linux's 128 KiB limit for one env string", () => {
    const line = "+" + "x".repeat(99) + "\n";
    const body = (n: number) => `--- a/svc-auth/src/a.ts\n+++ b/svc-auth/src/a.ts\n@@ -0,0 +1,${n} @@\n${line.repeat(n)}`;
    expect(() => parseRunInput({ ...input, patch: body(950) })).toThrow();
    const ok = parseRunInput({ ...input, patch: body(850) });
    const init = buildJob({ ...ok, ...base }).spec!.template.spec!.initContainers![0]!;
    expect(`SBX_PATCH_B64=${envOf(init).SBX_PATCH_B64}`.length).toBeLessThan(128 * 1024 - 4096);
  });

  it("fits every step's time budget inside the Job's active deadline, with headroom for pod start", () => {
    const job = buildJob({ ...input, ...base });
    const [init, test] = [job.spec!.template.spec!.initContainers![0]!, job.spec!.template.spec!.containers[0]!];
    const budget = Number(envOf(init).SBX_FETCH_TIMEOUT) + Number(envOf(init).SBX_INSTALL_TIMEOUT) + Number(envOf(test).SBX_TEST_TIMEOUT) + 3 * 10;
    expect(job.spec!.activeDeadlineSeconds).toBe(900);
    expect(budget).toBeLessThanOrEqual(900 - 60);
    expect(init.args!.join("\n")).toContain('--max-time "$SBX_FETCH_TIMEOUT"');
  });

  it("ends pnpm's options before the package spec", () => expect(buildJob({ ...input, ...base }).spec!.template.spec!.initContainers![0]!.args!.join("\n")).toContain("add --save-exact -- "));

  it("installs from the frozen lockfile when there is no upgrade", () => {
    const { upgrade: _, ...noUpgrade } = input;
    const init = buildJob({ ...parseRunInput(noUpgrade), ...base }).spec!.template.spec!.initContainers![0]!;
    expect(envOf(init)).not.toHaveProperty("SBX_UPGRADE_PACKAGE");
    expect(envOf(init)).not.toHaveProperty("SBX_PATCH_B64");
    expect(init.args!.join("\n")).toContain("--frozen-lockfile");
  });

  it("refuses a repository that carries its own package manager configuration, before install", () => {
    const job = buildJob({ ...input, ...base });
    const prepare = job.spec!.template.spec!.initContainers![0]!.args!.join("\n");
    const check = prepare.indexOf("for f in .npmrc .pnpmfile.cjs .pnpmfile.mjs pnpm-workspace.yaml; do");
    expect(check).toBeGreaterThan(-1);
    expect(prepare).toContain('for d in /work/repo "/work/repo/${SBX_SERVICE}"; do');
    expect(prepare).toContain('if [ -e "$d/$f" ] || [ -L "$d/$f" ]; then stop install 1 "the repository has package manager configuration the sandbox does not allow');
    // The check runs after the archive is unpacked and before pnpm is ever started.
    expect(check).toBeGreaterThan(prepare.indexOf("tar -xzf"));
    expect(check).toBeLessThan(prepare.indexOf("pnpm "));
  });

  it("points pnpm's user and global config at an empty read-only file in both containers", () => {
    const pod = buildJob({ ...input, ...base }).spec!.template.spec!;
    for (const c of [pod.initContainers![0]!, pod.containers[0]!]) {
      expect(envOf(c)).toMatchObject({
        npm_config_userconfig: "/etc/sandbox/npmrc",
        npm_config_globalconfig: "/etc/sandbox/npmrc",
        pnpm_config_userconfig: "/etc/sandbox/npmrc",
        pnpm_config_globalconfig: "/etc/sandbox/npmrc",
      });
    }
  });

  it("takes the proxy password from the configured Secret", () => {
    const init = buildJob({ ...input, ...base, proxySecret: "other-auth" }).spec!.template.spec!.initContainers![0]!;
    expect(init.env![0]!.valueFrom?.secretKeyRef).toEqual({ name: "other-auth", key: "password" });
  });

  it("leaves out runtimeClassName when none is configured (k3d)", () => {
    expect(buildJob({ ...input, ...base }).spec!.template.spec!).not.toHaveProperty("runtimeClassName");
    expect(buildJob({ ...input, ...base, runtimeClass: "" }).spec!.template.spec!).not.toHaveProperty("runtimeClassName");
  });

  it("uses cluster DNS unless the egress proxy's IP is given, then pins it and turns DNS off", () => {
    const plain = buildJob({ ...input, ...base }).spec!.template.spec!;
    expect(plain).not.toHaveProperty("dnsPolicy");
    const pinned = buildJob({ ...input, ...base, egressIp: "10.43.0.50" }).spec!.template.spec!;
    expect(pinned.hostAliases).toEqual([{ ip: "10.43.0.50", hostnames: ["sandbox-egress"] }]);
    expect(pinned.dnsPolicy).toBe("None");
    expect(pinned.dnsConfig?.nameservers).toEqual(["127.0.0.1"]);
  });

  it("names the Job from caseId and attempt so a retried activity finds the same Job", () => {
    expect(buildJob({ ...input, ...base }).metadata!.name).toBe(buildJob({ ...input, ...base }).metadata!.name);
    expect(buildJob({ ...input, ...base }).metadata!.name).toBe(jobName(input));
    expect(jobName(input)).toMatch(/^sbx-[0-9a-f]{20}$/);
    expect(jobName({ ...input, attempt: "upgrade-2" })).not.toBe(jobName(input));
    expect(jobName({ ...input, caseId: "cve-svc-auth-x" })).not.toBe(jobName(input));
  });

  it("records a digest of the input so a stale Job of the same name is not mistaken for this run", () => {
    const a = buildJob({ ...input, ...base }).metadata!.annotations!["sandbox.agents/input"];
    const b = buildJob({ ...parseRunInput({ ...input, sha: "b".repeat(40) }), ...base }).metadata!.annotations!["sandbox.agents/input"];
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});

describe("changed files", () => {
  const patch = "--- a/svc-auth/src/a.ts\n+++ b/svc-auth/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
  const containers = () => {
    const pod = buildJob({ ...parseRunInput({ ...input, patch }), ...base }).spec!.template.spec!;
    return { init: pod.initContainers![0]!, test: pod.containers[0]! };
  };
  /** A workspace as prepare leaves it: repo/<service> after install and patch, and /meta. */
  const workspace = (extra: (repo: string) => void = () => {}) => {
    const dir = mkdtempSync(join(tmpdir(), "sbx-files-"));
    const repo = join(dir, "repo");
    const meta = join(dir, "meta");
    mkdirSync(join(repo, "svc-auth/src"), { recursive: true });
    mkdirSync(meta);
    writeFileSync(join(repo, "svc-auth/package.json"), '{"dependencies":{"jsonwebtoken":"9.0.0"}}\n');
    writeFileSync(join(repo, "svc-auth/pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(repo, "svc-auth/src/a.ts"), "b\n");
    writeFileSync(join(repo, "svc-auth/README.md"), "untouched\n");
    writeFileSync(join(meta, "patch.diff"), patch);
    extra(repo);
    return { dir, repo, meta };
  };
  const collect = (ws: { repo: string; meta: string }) =>
    execFileSync(process.execPath, ["-e", envOf(containers().init).SBX_COLLECT_FILES!, ws.repo, ws.meta], { env: { SBX_SERVICE: "svc-auth", PATH: process.env.PATH } });
  const emit = (ws: { dir: string; meta: string }) =>
    execFileSync(process.execPath, ["-e", envOf(containers().test).SBX_EMIT_RESULT!, ws.meta, ws.dir], { env: { SBX_RESULT_PHASE: "done", SBX_RESULT_EXIT: "0", PATH: process.env.PATH } });

  it("prepare records them into /meta after the patch, before the test container runs", () => {
    const { init, test } = containers();
    const script = init.args!.join("\n");
    expect(script.indexOf('node -e "$SBX_COLLECT_FILES" /work/repo /meta')).toBeGreaterThan(script.indexOf("patch -d /work/repo"));
    expect(script.indexOf("SBX_COLLECT_FILES")).toBeLessThan(script.indexOf("printf '%s' ok > /meta/step"));
    expect(envOf(test)).not.toHaveProperty("SBX_COLLECT_FILES");
    expect(test.volumeMounts).toContainEqual({ name: "meta", mountPath: "/meta", readOnly: true });
  });

  it("collects package.json, the lockfile and the patched files, and emits them in the marker", () => {
    const ws = workspace();
    collect(ws);
    const out = emit(ws).toString();
    const r = parseResult(Buffer.from(out));
    expect(r.files.map((f) => f.path)).toEqual(["svc-auth/package.json", "svc-auth/pnpm-lock.yaml", "svc-auth/src/a.ts"]);
    expect(r.files[2]!.content).toBe("b\n");
    expect(r.error).toBeUndefined();
  });

  it("returns no files, and says why, over 1 MiB as JSON, for a symlink, a symlinked folder or a deletion", () => {
    // Under the cap in raw bytes, over it once JSON escapes the quotes.
    const big = workspace((repo) => writeFileSync(join(repo, "svc-auth/pnpm-lock.yaml"), '"'.repeat(MAX_FILES_BYTES / 2 + 10)));
    collect(big);
    const r = parseResult(emit(big));
    expect(r.files).toEqual([]);
    expect(r.error).toMatch(/larger than 1048576 bytes as JSON/);
    expect(() => readFileSync(join(big.meta, "files.b64"))).toThrow();

    const link = workspace((repo) => {
      writeFileSync(join(repo, "outside.ts"), "secret\n");
      execFileSync("rm", [join(repo, "svc-auth/src/a.ts")]);
      symlinkSync(join(repo, "outside.ts"), join(repo, "svc-auth/src/a.ts"));
    });
    collect(link);
    expect(parseResult(emit(link))).toMatchObject({ files: [], error: expect.stringContaining("not a regular file") });

    const outside = mkdtempSync(join(tmpdir(), "sbx-outside-"));
    writeFileSync(join(outside, "a.ts"), "secret\n");
    const folder = workspace((repo) => {
      execFileSync("rm", ["-r", join(repo, "svc-auth/src")]);
      symlinkSync(outside, join(repo, "svc-auth/src"));
    });
    collect(folder);
    expect(parseResult(emit(folder))).toMatchObject({ files: [], error: expect.stringContaining("not a regular file inside the repository") });

    const deletion = workspace((repo) => {
      writeFileSync(join(repo, "../meta/patch.diff"), "--- a/svc-auth/src/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-b\n");
    });
    collect(deletion);
    expect(parseResult(emit(deletion))).toMatchObject({ files: [], error: expect.stringContaining("deletes a file") });
  });
});

describe("parseRunInput", () => {
  it.each([
    ["repo", { repo: "acme/fleet; rm -rf /" }],
    ["repo", { repo: "acme/.." }],
    ["repo", { repo: "acme" }],
    ["sha", { sha: "main" }],
    ["sha", { sha: "a".repeat(39) }],
    ["service", { service: "../svc-auth" }],
    ["service", { service: "svc-auth/src" }],
    ["caseId", { caseId: "x".repeat(64) }],
    ["attempt", { attempt: "1 2" }],
    ["patch", { patch: "--- a/x\0" }],
    ["upgrade", { upgrade: { package: "jsonwebtoken;id", version: "9.0.0" } }],
    ["upgrade", { upgrade: { package: "-dash-first", version: "9.0.0" } }],
    ["upgrade", { upgrade: { package: "@-x/y", version: "9.0.0" } }],
    ["upgrade", { upgrade: { package: "jsonwebtoken", version: "latest" } }],
    ["upgrade", { upgrade: { package: "jsonwebtoken", version: "9.0.0 || $(id)" } }],
  ])("refuses a bad %s", (_, bad) => expect(() => parseRunInput({ ...input, ...bad })).toThrow());

  it("normalises the sha to lower case and the version to plain semver", () => {
    const r = parseRunInput({ ...input, sha: "A".repeat(40), upgrade: { package: "jsonwebtoken", version: "v9.0.0" } });
    expect(r.sha).toBe("a".repeat(40));
    expect(r.upgrade?.version).toBe("9.0.0");
  });
});
