// End to end: scaffold an agent with the real generator into a temporary copy of the repo, then prove the
// result compiles and its own workflow test passes. This is what stops the golden path from quietly breaking.
// Nothing is installed (node_modules are linked from the real repo) and nothing is written inside the real repo.
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../dist/main.js";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

// Cannot collide with a real agent, and passes checkName.
const NAME = "zz-golden-path-probe";
const INDUSTRY = "general";
const AGENT = `agents/${INDUSTRY}/${NAME}`;
const SERVER = `apps/mcp-${NAME}`;

let copy = "";
afterAll(() => {
  if (copy) rmSync(copy, { recursive: true, force: true });
});

const link = (target: string, path: string) => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
};

/** Every entry of `dir` linked into `into`, except the names in `skip` (so `into` stays a real folder). */
function linkEntries(dir: string, into: string, skip: (name: string) => boolean = () => false) {
  mkdirSync(into, { recursive: true });
  for (const name of readdirSync(dir)) if (!skip(name)) symlinkSync(realpathSync(join(dir, name)), join(into, name));
}

/** Every workspace folder that holds a package.json (the pnpm workspace patterns, one or two levels deep). */
function workspaceDirs(base: string): string[] {
  const dirs: string[] = [];
  for (const group of ["packages", "apps", "templates", "agents"]) {
    if (!existsSync(join(base, group))) continue;
    for (const a of readdirSync(join(base, group))) {
      const first = `${group}/${a}`;
      if (existsSync(join(base, first, "package.json"))) dirs.push(first);
      else if (group === "agents" && statSync(join(base, first)).isDirectory())
        for (const b of readdirSync(join(base, first))) if (existsSync(join(base, first, b, "package.json"))) dirs.push(`${first}/${b}`);
    }
  }
  return dirs;
}

/** The repo's tracked and untracked (not ignored) files, plus the real build output (dist, tsbuildinfo) so tsc -b has little to redo. */
function copyRepo(dest: string) {
  const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString().split("\0").filter(Boolean);
  for (const f of tracked) {
    if (!existsSync(join(root, f))) continue; // deleted in the working tree
    cpSync(join(root, f), join(dest, f), { recursive: true, preserveTimestamps: true });
  }
  for (const dir of workspaceDirs(root)) {
    for (const built of ["dist", "tsconfig.tsbuildinfo"]) {
      const from = join(root, dir, built);
      if (existsSync(from)) cpSync(from, join(dest, dir, built), { recursive: true, preserveTimestamps: true });
    }
  }
}

/** node_modules for the copy: linked from the real repo, with the new packages made resolvable. */
function linkModules(dest: string) {
  // Root: entries linked one by one so the test cache (.vite, .vitest-cache) lands in the copy, not the real repo.
  linkEntries(join(root, "node_modules"), join(dest, "node_modules"), (n) => n.startsWith(".vite") || n.startsWith(".vitest"));

  for (const dir of workspaceDirs(root)) {
    const modules = join(root, dir, "node_modules");
    if (!existsSync(modules)) continue;
    if (!["apps/worker", "apps/api", "apps/web"].includes(dir)) {
      link(modules, join(dest, dir, "node_modules"));
      continue;
    }
    // Worker, API and web: @agents is rebuilt as links to the copy's packages, plus the two new ones.
    linkEntries(modules, join(dest, dir, "node_modules"), (n) => n === "@agents");
    if (!existsSync(join(modules, "@agents"))) continue;
    const agents = join(dest, dir, "node_modules/@agents");
    for (const name of readdirSync(join(modules, "@agents"))) {
      link(join(dest, relative(root, realpathSync(join(modules, "@agents", name)))), join(agents, name));
    }
    if (dir !== "apps/web") {
      link(join(dest, AGENT), join(agents, NAME));
      link(join(dest, SERVER), join(agents, `mcp-${NAME}`));
    }
  }
}

/** The new packages get the dependencies of the templates they were made from (after the generator creates them). */
function linkNewPackages(dest: string) {
  link(join(root, "templates/agent/node_modules"), join(dest, AGENT, "node_modules"));
  link(join(root, "templates/mcp-server/node_modules"), join(dest, SERVER, "node_modules"));
}

describe("create-agent end to end", () => {
  it(
    `scaffolds ${NAME} into a copy of the repo that compiles and passes`,
    async () => {
      copy = mkdtempSync(join(tmpdir(), "create-agent-e2e-"));
      copyRepo(copy);
      linkModules(copy);

      // The real generator, against the copy.
      const lines: string[] = [];
      expect(run([NAME, "--industry", INDUSTRY], copy, (l) => lines.push(l))).toBe(0);
      expect(lines.join("\n")).toContain(`Created ${NAME}`);
      expect(existsSync(join(copy, AGENT, "src/agent.config.ts"))).toBe(true);
      linkNewPackages(copy);
      expect(readFileSync(join(copy, "tsconfig.json"), "utf8")).toContain(`"path": "${AGENT}"`);

      const tsc = join(copy, "node_modules/typescript/bin/tsc");
      const vitest = join(copy, "node_modules/vitest/vitest.mjs");
      const sh = (script: string, args: string[]) => exec(process.execPath, [script, ...args], { cwd: copy, maxBuffer: 64 * 1024 * 1024 });
      const failing = (what: string) => (e: { stdout?: string; stderr?: string }) => {
        throw new Error(`${what} failed:\n${e.stdout ?? ""}${e.stderr ?? ""}`);
      };

      // The new agent, its server, the worker and the API compile. This also builds the new packages for the tests.
      await sh(tsc, ["-b", AGENT, SERVER, "apps/worker", "apps/api"]).catch(failing("tsc -b"));

      // apps/web is outside the root build, so it has its own check; the new agent's workflow test runs beside it.
      await Promise.all([
        sh(tsc, ["--noEmit", "-p", "apps/web"]).catch(failing("tsc --noEmit -p apps/web")),
        sh(vitest, ["run", `${AGENT}/test/workflow.test.ts`]).catch(failing("vitest workflow test")),
      ]);
    },
    180_000,
  );
});
