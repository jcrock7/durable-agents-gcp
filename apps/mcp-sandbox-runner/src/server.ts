import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RunInputSchema } from "./job.js";
import { checkDiffPolicy } from "./policy.js";
import { runTests, type RunnerOptions, type SandboxK8s } from "./runner.js";

export interface SandboxServerDeps {
  k8s: SandboxK8s;
  runner: RunnerOptions;
  /** Aborted when the HTTP request goes away; run_tests then stops waiting and leaves the Job for a retry. */
  signal?: AbortSignal;
}

const json = (value: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const errorText = (error: unknown) =>
  error instanceof z.ZodError ? `invalid input: ${error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}` : error instanceof Error ? error.message : String(error);

/** One instance per request (stateless Streamable HTTP). */
export function createSandboxServer(deps: SandboxServerDeps): McpServer {
  const server = new McpServer({ name: "sandbox-runner", version: "0.1.0" });
  const guarded = async (fn: () => Promise<ReturnType<typeof json>> | ReturnType<typeof json>) => {
    try {
      return await fn();
    } catch (error) {
      return fail(errorText(error));
    }
  };

  server.registerTool(
    "check_diff_policy",
    {
      description:
        "Check a unified diff (paths from the repo root, a/ and b/ prefixes) against the patch policy: it may change only source files under <service>/src/, never tests, package.json, lockfiles, CI or CODEOWNERS, may not import a package missing from the service's package.json, and may change at most maxLines lines. Returns ok with the files and changed-line count, or the violations. Without package_json the import check is skipped and the result says unchecked: [\"imports\"].",
      inputSchema: {
        diff: z.string().max(1_000_000).describe("The unified diff"),
        service: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/).describe("The service directory, for example svc-auth"),
        maxLines: z.number().int().min(0).max(100_000).describe("Most added plus removed lines allowed"),
        package_json: z.string().max(1_000_000).optional().describe("The service's package.json text, for the new-import check"),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ diff, service, maxLines, package_json }) => guarded(() => json(checkDiffPolicy(diff, service, maxLines, package_json))),
  );

  server.registerTool(
    "run_tests",
    {
      description:
        "Install and test one service of a public GitHub repository at an exact commit, in a locked-down Kubernetes Job: fetch the archive, install with scripts disabled (pnpm add <package>@<version> for an upgrade, else the frozen lockfile), apply the patch, then run the tests with no network. Returns passed, the phase that stopped (fetch, install, test or done), the exit code, a test summary, the package.json and lockfile diff, the files as they stood after install and patch (package.json, pnpm-lock.yaml and the patched files; at most 1 MiB as JSON, else none and an error), the last 20,000 characters of output and the duration. A retry with the same caseId and attempt picks up the same Job.",
      inputSchema: RunInputSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, extra) =>
      guarded(async () => {
        const signals = [extra.signal, deps.signal, deps.runner.signal].filter((s): s is AbortSignal => s !== undefined);
        // With a progress token, report progress while the Job runs, so the client's timeout restarts.
        const token = extra._meta?.progressToken;
        const onProgress =
          token === undefined
            ? undefined
            : (elapsedMs: number) =>
                void extra
                  .sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: Math.round(elapsedMs / 1_000), message: `sandbox run in progress, ${Math.round(elapsedMs / 1_000)}s` } })
                  .catch(() => undefined);
        return json(
          await runTests(deps.k8s, args, {
            ...deps.runner,
            ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
            ...(onProgress ? { onProgress } : {}),
          }),
        );
      }),
  );

  return server;
}
