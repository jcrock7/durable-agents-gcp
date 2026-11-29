// Builds the Kubernetes Job that installs and tests one service at one commit.
//
// Two containers share an emptyDir workspace:
//   prepare (init)  fetches the fleet repo's archive from codeload.github.com, installs with
//                   --ignore-scripts (pnpm add for an upgrade, else a frozen install), applies the
//                   patch and writes the lockfile diff. Its only network is the egress proxy
//                   (sandbox-egress:3128, basic auth as user "sandbox" with the password from the
//                   Secret sandbox-egress-auth; only this container gets it), which allows registry.npmjs.org and
//                   codeload.github.com.
//   test            runs the service's tests with no proxy (the NetworkPolicy denies its egress),
//                   then prints one `@@SANDBOX_RESULT@@ <json>` line, also when install or tests failed.
//
// No input value is ever spliced into a script. Every value goes in as an env var, the scripts are
// constants that quote those vars, and every value is validated (parseRunInput) before it gets here.
// Kubernetes expands $(VAR) and $$ in env values, command and args, so free text never goes in as is:
// the patch travels base64-encoded (SBX_PATCH_B64) and is decoded with `base64 -d` into a file.
//
// The image (apps/sandbox-image, Task 4) needs: sh, node, pnpm, curl, tar, gzip, patch, diff and
// coreutils `timeout`, and runs as uid 1000.
import { createHash } from "node:crypto";
import type { V1Container, V1EnvVar, V1Job } from "@kubernetes/client-node";
import semver from "semver";
import { z } from "zod";

export const MARKER = "@@SANDBOX_RESULT@@";
export const DEFAULT_PROXY_SECRET = "sandbox-egress-auth";
/** Kubernetes expands $(SANDBOX_PROXY_PASSWORD) from the env var listed before it; the value never appears in the Job spec. */
const PROXY_URL = "http://sandbox:$(SANDBOX_PROXY_PASSWORD)@sandbox-egress:3128";

/** 90,000 bytes is 120,000 characters of base64, under the kernel's 131,072-byte cap on one env string. */
export const MAX_PATCH_BYTES = 90_000;

const packageName = z
  .string()
  .max(214)
  .regex(/^(@[a-z0-9~][a-z0-9-._~]*\/)?[a-z0-9~][a-z0-9-._~]*$/, "not a valid npm package name");
const version = z
  .string()
  .max(256)
  .transform((v, ctx) => {
    const clean = semver.valid(v);
    if (clean === null) {
      ctx.addIssue({ code: "custom", message: "must be a semantic version like 1.2.3" });
      return z.NEVER;
    }
    return clean;
  });

/** The run_tests input. Every field ends up in the Job, so each is held to a strict pattern. */
export const RunInputSchema = z.object({
  repo: z
    .string()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/, "must be owner/name")
    .refine((r) => !/\/\.+$/.test(r), "the repository name cannot be only dots")
    .describe("GitHub repository, owner/name (public; fetched from codeload.github.com)"),
  sha: z
    .string()
    .regex(/^[0-9a-fA-F]{40}$/, "must be a full 40-character commit SHA")
    .transform((s) => s.toLowerCase())
    .describe("The exact commit to test"),
  service: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, "must be a single directory name")
    .describe("The service directory at the repo root, for example svc-auth"),
  upgrade: z.object({ package: packageName, version }).optional().describe("Upgrade this direct dependency to this exact version before testing"),
  patch: z
    .string()
    .min(1)
    .refine((p) => !p.includes("\0"), "must not contain NUL bytes")
    // base64 of this many bytes stays well under Linux's 128 KiB limit for one env string.
    .refine((p) => Buffer.byteLength(p, "utf8") <= MAX_PATCH_BYTES, `must be at most ${MAX_PATCH_BYTES} bytes`)
    .optional().describe("A unified diff (paths from the repo root) to apply after install"),
  caseId: z
    .string()
    .max(63)
    .regex(/^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/, "must be a Kubernetes label value")
    .describe("The case this run belongs to"),
  attempt: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/, "letters, digits, '.', '_' and '-' only")
    .describe("Which run of the case (for example baseline, upgrade, fix-1); with caseId it names the Job"),
});
export type RunInput = z.input<typeof RunInputSchema>;
export type ValidRunInput = z.output<typeof RunInputSchema>;

export function parseRunInput(input: unknown): ValidRunInput {
  return RunInputSchema.parse(input);
}

export interface SandboxLimits {
  cpu: string;
  memory: string;
  installTimeoutSec: number;
  testTimeoutSec: number;
}

export interface JobSettings {
  image: string;
  /** "gvisor" on GKE; unset (or empty) on k3d. */
  runtimeClass?: string;
  limits: SandboxLimits;
  namespace?: string;
  /**
   * The egress proxy Service's ClusterIP. When set, the pod gets no cluster DNS at all
   * (dnsPolicy None, a nameserver that does not answer) and resolves sandbox-egress through
   * hostAliases, so the test phase cannot use DNS lookups as a way out.
   */
  egressIp?: string;
  /** Secret (key `password`) holding the egress proxy's basic-auth password. Default sandbox-egress-auth. */
  proxySecret?: string;
}

/** `sbx-<hash(caseId, attempt)>`: a retried activity finds the Job its earlier try created. */
export function jobName(input: Pick<ValidRunInput, "caseId" | "attempt">): string {
  return `sbx-${createHash("sha256").update(`${input.caseId}\0${input.attempt}`).digest("hex").slice(0, 20)}`;
}

/** A digest of everything the Job runs, so a leftover Job of the same name built from other input is not reused. */
export function inputDigest(input: ValidRunInput, settings: JobSettings): string {
  const { repo, sha, service, upgrade, patch } = input;
  const canonical = JSON.stringify([repo, sha, service, upgrade?.package ?? null, upgrade?.version ?? null, patch ?? null, settings.image, settings.runtimeClass || null, settings.egressIp || null, settings.proxySecret || DEFAULT_PROXY_SECRET, settings.limits]);
  return createHash("sha256").update(canonical).digest("hex");
}

// ---------- container scripts (constants; inputs arrive only as env vars) ----------

const PNPM_FLAGS = "--ignore-workspace --ignore-scripts --ignore-pnpmfile";

/**
 * Package manager configuration a repository could carry. pnpm expands \${VAR} in some of these
 * settings (for example a cacheDir under /work named after SANDBOX_PROXY_PASSWORD, where the test
 * container would read it), and a pnpmfile is code. A run whose repo root or service directory has
 * any of them is refused before install.
 */
export const REPO_CONFIG_FILES = [".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs", "pnpm-workspace.yaml"] as const;

/** An empty, read-only file in the sandbox image, used as pnpm's user and global config. */
export const EMPTY_NPMRC = "/etc/sandbox/npmrc";

/**
 * Most bytes of the files a run hands back (TestRun.files), measured on their JSON serialization,
 * so a TestRun with files stays well under Temporal's 2 MB payload limit.
 */
export const MAX_FILES_BYTES = 1024 * 1024;

/**
 * Node program run by prepare after the install and the patch: the service's package.json and
 * pnpm-lock.yaml and every file the patch wrote (its "+++ b/" paths), as they stand in the
 * workspace, base64 JSON in /meta/files.b64. /meta is read-only to the test container, so the
 * tests cannot change what is handed back. Over MAX_FILES_BYTES (as JSON), a path that is not a
 * regular file whose real path is inside the repo, or a patch that deletes a file, it writes
 * /meta/files.error instead. Arguments: repo dir, meta dir.
 */
const COLLECT_FILES = `
const fs = require("node:fs"); const path = require("node:path");
const repo = process.argv[1] || "/work/repo"; const meta = process.argv[2] || "/meta";
const svc = process.env.SBX_SERVICE; const max = ${MAX_FILES_BYTES};
const paths = [svc + "/package.json", svc + "/pnpm-lock.yaml"];
let diff = ""; try { diff = fs.readFileSync(path.join(meta, "patch.diff"), "utf8"); } catch {}
for (const line of diff.split("\\n")) { const m = /^\\+\\+\\+ b\\/([^\\t\\r\\n]+)/.exec(line); if (m && !paths.includes(m[1].trim())) paths.push(m[1].trim()); }
const files = []; let total = 2; let error = "";
if (diff.split("\\n").some((l) => /^\\+\\+\\+ \\/dev\\/null/.test(l))) error = "the patch deletes a file, which a pull request push cannot do";
const root = fs.realpathSync(repo);
for (const p of error ? [] : paths) {
  const full = path.resolve(root, p);
  let st; try { st = fs.lstatSync(full); } catch { continue; }
  let real = ""; try { real = fs.realpathSync(full); } catch {}
  if (!st.isFile() || real !== full || !real.startsWith(root + path.sep)) { error = p + " is not a regular file inside the repository"; break; }
  if (st.size > max) { error = "the changed files are larger than " + max + " bytes as JSON; none are returned"; break; }
  const entry = { path: p, content: fs.readFileSync(full, "utf8") };
  total += Buffer.byteLength(JSON.stringify(entry)) + 1;
  if (total > max) { error = "the changed files are larger than " + max + " bytes as JSON; none are returned"; break; }
  files.push(entry);
}
if (error) fs.writeFileSync(path.join(meta, "files.error"), error);
else fs.writeFileSync(path.join(meta, "files.b64"), Buffer.from(JSON.stringify(files)).toString("base64"));
`;

/** Writes the stopping step and exit code for the test container, then exits 0 so the test container still runs and reports. */
const PREPARE_SCRIPT = `
set -u
umask 077
stop() { printf '%s' "$1" > /meta/step; printf '%s' "$2" > /meta/exit; printf '%s' "$3" > /meta/error; echo "sandbox: $3 (exit $2)"; exit 0; }
mkdir -p /work/repo "$HOME"
echo "sandbox: fetching the repository archive"
curl -fsSL --proto '=https' --max-time "$SBX_FETCH_TIMEOUT" --max-filesize 524288000 -o /work/src.tgz "https://codeload.github.com/\${SBX_REPO}/tar.gz/\${SBX_SHA}"
code=$?; [ "$code" -eq 0 ] || stop fetch "$code" "fetching the repository archive failed"
tar -xzf /work/src.tgz -C /work/repo --strip-components=1 --no-same-owner --no-same-permissions
code=$?; rm -f /work/src.tgz; [ "$code" -eq 0 ] || stop fetch "$code" "unpacking the repository archive failed"
[ -d "/work/repo/\${SBX_SERVICE}" ] && [ ! -L "/work/repo/\${SBX_SERVICE}" ] || stop fetch 1 "the service directory does not exist at this commit"
cd "/work/repo/\${SBX_SERVICE}" || stop fetch 1 "the service directory cannot be entered"
[ -f package.json ] && [ ! -L package.json ] || stop fetch 1 "the service has no package.json"
for f in ${REPO_CONFIG_FILES.join(" ")}; do
  for d in /work/repo "/work/repo/\${SBX_SERVICE}"; do
    if [ -e "$d/$f" ] || [ -L "$d/$f" ]; then stop install 1 "the repository has package manager configuration the sandbox does not allow: \${d#/work/repo}/$f"; fi
  done
done
cp package.json /meta/package.json.before
if [ -f pnpm-lock.yaml ] && [ ! -L pnpm-lock.yaml ]; then cp pnpm-lock.yaml /meta/pnpm-lock.yaml.before; else : > /meta/pnpm-lock.yaml.before; fi
if [ -n "\${SBX_UPGRADE_PACKAGE:-}" ]; then
  echo "sandbox: pnpm add (upgrade)"
  timeout -k 10 "$SBX_INSTALL_TIMEOUT" pnpm ${PNPM_FLAGS} add --save-exact -- "\${SBX_UPGRADE_PACKAGE}@\${SBX_UPGRADE_VERSION}"
else
  echo "sandbox: pnpm install --frozen-lockfile"
  timeout -k 10 "$SBX_INSTALL_TIMEOUT" pnpm ${PNPM_FLAGS} install --frozen-lockfile
fi
code=$?; [ "$code" -eq 0 ] || stop install "$code" "installing dependencies failed"
{
  diff -u --label "a/\${SBX_SERVICE}/package.json" --label "b/\${SBX_SERVICE}/package.json" /meta/package.json.before package.json
  diff -u --label "a/\${SBX_SERVICE}/pnpm-lock.yaml" --label "b/\${SBX_SERVICE}/pnpm-lock.yaml" /meta/pnpm-lock.yaml.before pnpm-lock.yaml
} > /meta/lockfile.diff
if [ -n "\${SBX_PATCH_B64:-}" ]; then
  echo "sandbox: applying the patch"
  printf '%s' "$SBX_PATCH_B64" | base64 -d > /meta/patch.diff || stop install 1 "the patch could not be decoded"
  patch -d /work/repo -p1 --batch --forward --no-backup-if-mismatch -i /meta/patch.diff
  code=$?; [ "$code" -eq 0 ] || stop install "$code" "the patch did not apply"
fi
node -e "$SBX_COLLECT_FILES" /work/repo /meta || stop install 1 "collecting the changed files failed"
printf '%s' ok > /meta/step
echo "sandbox: prepared"
`;

/** Node program that prints the marker line. It reads only files and env, never argv from the repo. */
const EMIT_RESULT = `
const fs = require("node:fs");
const meta = process.argv[1] || "/meta"; const work = process.argv[2] || "/work";
const read = (p, max) => { try { const s = fs.readFileSync(p, "utf8"); return s.length > max ? s.slice(-max) : s; } catch { return ""; } };
const whole = (p, max) => { try { const s = fs.readFileSync(p, "utf8"); return s.length > max ? "" : s; } catch { return ""; } };
const code = Number.parseInt(process.env.SBX_RESULT_EXIT ?? "", 10);
const out = { phase: process.env.SBX_RESULT_PHASE, exitCode: Number.isFinite(code) ? code : null, lockfileDiff: read(meta + "/lockfile.diff", 100000), report: read(work + "/report.tap", 200000), files: whole(meta + "/files.b64", ${MAX_FILES_BYTES * 2}) };
const filesError = read(meta + "/files.error", 2000); if (filesError) out.filesError = filesError;
const error = process.env.SBX_RESULT_ERROR; if (error) out.error = error;
process.stdout.write("\\n${MARKER} " + JSON.stringify(out) + "\\n");
`;

const TEST_SCRIPT = `
set -u
emit() {
  kill -9 -1 2>/dev/null
  cd / && SBX_RESULT_PHASE="$1" SBX_RESULT_EXIT="$2" SBX_RESULT_ERROR="$3" node -e "$SBX_EMIT_RESULT"
  exit "$4"
}
step=$(cat /meta/step 2>/dev/null || echo fetch)
if [ "$step" != ok ]; then
  emit "$step" "$(cat /meta/exit 2>/dev/null)" "$(cat /meta/error 2>/dev/null || echo 'prepare did not finish')" 1
fi
mkdir -p "$HOME"
cd "/work/repo/\${SBX_SERVICE}" || emit fetch 1 "the service directory cannot be entered" 1
echo "sandbox: running tests"
NODE_OPTIONS="--test-reporter=spec --test-reporter-destination=stdout --test-reporter=tap --test-reporter-destination=/work/report.tap" \\
  timeout -k 10 "$SBX_TEST_TIMEOUT" pnpm --ignore-workspace --ignore-pnpmfile test
code=$?
if [ "$code" -eq 0 ]; then emit done 0 "" 0; fi
if [ "$code" -eq 124 ]; then emit test "$code" "the tests timed out" 1; fi
emit test "$code" "" 1
`;

// ---------- Job ----------

const env = (vars: Record<string, string | undefined>): V1EnvVar[] =>
  Object.entries(vars)
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([name, value]) => ({ name, value }));

const LOCKED_DOWN = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, privileged: false, runAsNonRoot: true, capabilities: { drop: ["ALL"] } };

export function buildJob(spec: ValidRunInput & JobSettings): V1Job {
  const { limits } = spec;
  const resources = { requests: { cpu: limits.cpu, memory: limits.memory }, limits: { cpu: limits.cpu, memory: limits.memory } };
  // The step budgets (each `timeout` adds up to 10 s to kill) fit inside activeDeadlineSeconds
  // (install + test) with about a minute to spare for pod start, unpacking and the summary.
  const fetchTimeout = Math.min(60, Math.floor(limits.installTimeoutSec / 4));
  const installTimeout = Math.max(30, limits.installTimeoutSec - fetchTimeout - 30);
  const testTimeout = Math.max(30, limits.testTimeoutSec - 60);
  const common = {
    HOME: "/work/.home",
    npm_config_store_dir: "/work/.pnpm-store",
    npm_config_update_notifier: "false",
    npm_config_ignore_scripts: "true",
    npm_config_manage_package_manager_versions: "false",
    // No user or global config from anywhere writable: both point at an empty read-only file.
    npm_config_userconfig: EMPTY_NPMRC,
    npm_config_globalconfig: EMPTY_NPMRC,
    pnpm_config_userconfig: EMPTY_NPMRC,
    pnpm_config_globalconfig: EMPTY_NPMRC,
    COREPACK_ENABLE_STRICT: "0",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    CI: "true",
    SBX_SERVICE: spec.service,
  };
  const mounts = [
    { name: "work", mountPath: "/work" },
    { name: "tmp", mountPath: "/tmp" },
  ];

  const prepare: V1Container = {
    name: "prepare",
    image: spec.image,
    command: ["/bin/sh", "-c"],
    args: [PREPARE_SCRIPT],
    workingDir: "/work",
    env: [
      // First, so the proxy URLs below can expand it. Only this container references the Secret.
      { name: "SANDBOX_PROXY_PASSWORD", valueFrom: { secretKeyRef: { name: spec.proxySecret || DEFAULT_PROXY_SECRET, key: "password" } } },
      ...env({
        ...common,
        HTTPS_PROXY: PROXY_URL,
        HTTP_PROXY: PROXY_URL,
        https_proxy: PROXY_URL,
        http_proxy: PROXY_URL,
        SBX_REPO: spec.repo,
        SBX_SHA: spec.sha,
        SBX_UPGRADE_PACKAGE: spec.upgrade?.package,
        SBX_UPGRADE_VERSION: spec.upgrade?.version,
        SBX_PATCH_B64: spec.patch === undefined ? undefined : Buffer.from(spec.patch, "utf8").toString("base64"),
        SBX_FETCH_TIMEOUT: String(fetchTimeout),
        SBX_INSTALL_TIMEOUT: String(installTimeout),
        SBX_COLLECT_FILES: COLLECT_FILES,
      }),
    ],
    resources,
    securityContext: LOCKED_DOWN,
    volumeMounts: [...mounts, { name: "meta", mountPath: "/meta" }],
  };

  const test: V1Container = {
    name: "test",
    image: spec.image,
    command: ["/bin/sh", "-c"],
    args: [TEST_SCRIPT],
    workingDir: "/work",
    // No proxy here: the test phase has no network at all.
    env: env({ ...common, SBX_TEST_TIMEOUT: String(testTimeout), SBX_EMIT_RESULT: EMIT_RESULT }),
    resources,
    securityContext: LOCKED_DOWN,
    // The tests run untrusted code; they can read but not rewrite what prepare recorded.
    volumeMounts: [...mounts, { name: "meta", mountPath: "/meta", readOnly: true }],
  };

  const labels = { "sandbox.agents/phase": "run", "sandbox.agents/case": spec.caseId, "app.kubernetes.io/managed-by": "mcp-sandbox-runner" };
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: jobName(spec),
      ...(spec.namespace ? { namespace: spec.namespace } : {}),
      labels,
      annotations: { "sandbox.agents/input": inputDigest(spec, spec), "sandbox.agents/attempt": spec.attempt },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: limits.installTimeoutSec + limits.testTimeoutSec,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: { labels },
        spec: {
          ...(spec.runtimeClass ? { runtimeClassName: spec.runtimeClass } : {}),
          ...(spec.egressIp
            ? { hostAliases: [{ ip: spec.egressIp, hostnames: ["sandbox-egress"] }], dnsPolicy: "None", dnsConfig: { nameservers: ["127.0.0.1"], searches: [], options: [{ name: "attempts", value: "1" }] } }
            : {}),
          restartPolicy: "Never",
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          shareProcessNamespace: false,
          hostNetwork: false,
          hostPID: false,
          hostIPC: false,
          terminationGracePeriodSeconds: 5,
          securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
          initContainers: [prepare],
          containers: [test],
          volumes: [
            { name: "work", emptyDir: { sizeLimit: "4Gi" } },
            { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
            { name: "meta", emptyDir: { sizeLimit: "64Mi" } },
          ],
        },
      },
    },
  };
}
