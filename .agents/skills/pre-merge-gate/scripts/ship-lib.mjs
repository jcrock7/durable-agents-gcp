// Shared deploy driver: a repo's scripts/ship.mjs lists its components and calls runShip(). See ../SHIP.md.
// --plan runs before dependencies are installed, so use git and Node built-ins only.
import { spawnSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TOKENS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "EXPO_TOKEN"];

export function parseArgs(argv, components) {
  const opts = { plan: false, ci: false, base: null, only: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--plan" || arg === "--ci") opts[arg.slice(2)] = true;
    else if (arg === "--base" || arg === "--only") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      opts[arg.slice(2)] = value;
    } else throw new Error(`Unknown option ${arg}. Use --plan, --ci, --base <sha|none> or --only <component>.`);
  }
  if (opts.plan && opts.ci) throw new Error("Use --plan or --ci, not both.");
  if (opts.base && opts.only) throw new Error("Use --base or --only, not both.");
  if ((opts.plan || opts.ci) && !opts.base && !opts.only) throw new Error("--plan and --ci need --base or --only.");
  if (opts.base && !opts.plan && !opts.ci) throw new Error("--base needs --plan or --ci.");
  if (opts.only && !components.some((c) => c.name === opts.only))
    throw new Error(`Unknown component ${opts.only}. Use ${components.map((c) => c.name).join(", ")}.`);
  return opts;
}

/**
 * Files touched by any commit since `base`, or null when that can't be determined. Not the net
 * diff: a deploy that failed late may have left a since-reverted commit live.
 */
export function changedFiles(base, root) {
  if (!base || base === "none") return null;
  const run = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run("merge-base", "--is-ancestor", base, "HEAD").status !== 0) return null;
  const r = run("log", "-m", "--first-parent", "--no-renames", "--name-only", "--format=", "-z", `${base}..HEAD`, "--");
  return r.status === 0 ? [...new Set(r.stdout.split("\0").map((f) => f.trim()).filter(Boolean))] : null;
}

const NOT_SHIPPED = /(^|\/)(test|tests|e2e|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export function pickComponents(components, { files, only }) {
  if (only) return components.filter((c) => c.name === only);
  const auto = components.filter((c) => !c.manual);
  if (!files) return auto;
  const shipped = files.filter((f) => !NOT_SHIPPED.test(f));
  return auto.filter((c) =>
    shipped.some((f) => c.paths.some((p) => (typeof p === "string" ? f.startsWith(p) : p.test(f)))),
  );
}

function git(root, ...args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr ?? "").trim()}`);
  return r.stdout.trim();
}

export function assertCurrentMain(root) {
  git(root, "fetch", "--quiet", "origin", "main");
  const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");
  if (branch !== "main") throw new Error(`You're on ${branch}, not main: git switch main && git pull --ff-only`);
  if (git(root, "status", "--porcelain", "--untracked-files=no")) throw new Error("Commit or stash your changes first.");
  if (git(root, "rev-parse", "HEAD") !== git(root, "rev-parse", "origin/main"))
    throw new Error("Not level with origin/main: git pull --ff-only");
}

export async function waitUntilLive(name, live, sha, { timeoutMs = 60_000, intervalMs = 3_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let seen;
  for (;;) {
    try {
      seen = await live();
    } catch (e) {
      seen = `error: ${e.message}`;
    }
    if (seen === sha) return;
    if (Date.now() + intervalMs > deadline)
      throw new Error(`${name} isn't live: expected ${sha}, saw ${seen ?? "no version"}.`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** The `version` field of a public JSON URL, for a component's `live`. */
export function versionAt(url) {
  return async () => {
    const res = await fetch(`${url}?t=${Date.now()}`, {
      headers: { "cache-control": "no-cache" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return (await res.json()).version;
  };
}

/** First JSON value in a CLI's output; CLIs may print notices before it. */
export function jsonIn(output) {
  for (let i = output.search(/[[{]/); i >= 0 && i < output.length; i++) {
    if (output[i] !== "{" && output[i] !== "[") continue;
    try {
      return JSON.parse(output.slice(i));
    } catch {}
  }
  return null;
}

/** For `check`: Cloudflare accepts the token for this account resource, e.g. "workers/scripts". */
export function cloudflareToken(resource) {
  return async ({ ci }) => {
    if (!ci) return; // a laptop uses wrangler's own login
    const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
    if (!token || !account) throw new Error("CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is empty.");
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/${resource}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok)
      throw new Error(`Cloudflare refused CLOUDFLARE_API_TOKEN for ${resource} (HTTP ${res.status}). Roll it, then re-run.`);
  };
}

export function expoToken({ ci }) {
  if (ci && !process.env.EXPO_TOKEN) throw new Error("EXPO_TOKEN is empty. Create one on expo.dev, Access tokens.");
}

/**
 * Wrangler steps for the Worker or database configured in `cwd`. `cmd` is how that folder runs
 * wrangler, e.g. ["pnpm", "exec", "wrangler"].
 */
export function wrangler(ctx, cwd, cmd = ["pnpm", "exec", "wrangler"]) {
  const [bin, ...pre] = cmd;
  const shown = (args) => `(cd ${cwd} && ${[...cmd, ...args].join(" ")})`;
  const status = () => {
    const r = ctx.capture(bin, [...pre, "deployments", "status", "--json"], { cwd });
    return r.status === 0 ? jsonIn(r.stdout) : null;
  };
  return {
    status,
    /** Notes how to undo the deploy that follows. Call before deploying. */
    noteRollback(name) {
      const id = status()?.versions?.find((v) => v.percentage === 100)?.version_id;
      ctx.note(id ? `Undo ${name}: \`${shown(["rollback", id])}\`` : `Undo ${name}: no single previous version found.`);
    },
    noteRestorePoint(database) {
      const r = ctx.capture(bin, [...pre, "d1", "time-travel", "info", database, "--json"], { cwd });
      const bookmark = r.status === 0 ? jsonIn(r.stdout)?.bookmark : null;
      if (!bookmark) throw new Error(`No D1 restore point for ${database}.\n${r.stderr}`);
      ctx.note(
        `Restore the database, only for damaged data (it also discards everything written since): ` +
          `\`${shown(["d1", "time-travel", "restore", database, `--bookmark=${bookmark}`])}\``,
      );
    },
  };
}

export function isMain(url) {
  return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(url);
}

export async function deploy(components, ctx, liveOptions) {
  const server = components.filter((c) => !c.phone);
  const phone = components.filter((c) => c.phone);
  const phase = async (list, name) => {
    for (const c of list) {
      if (!c[name]) continue;
      console.log(`\n→ ${c.name}: ${name}`);
      try {
        await c[name](ctx);
      } catch (e) {
        throw new Error(`${c.name} (${name}): ${e.message}`);
      }
    }
  };
  await phase(components, "check");
  await phase(server, "prepare");
  await phase(server, "deploy");
  await phase(server, "after");
  for (const c of server) {
    if (!c.live) throw new Error(`${c.name} has no live check.`);
    console.log(`\n→ ${c.name}: waiting until ${ctx.sha.slice(0, 12)} is live`);
    await waitUntilLive(c.name, () => c.live(ctx), ctx.sha, liveOptions);
    ctx.note(`${c.name}: \`${ctx.sha.slice(0, 12)}\` is live.`);
  }
  await phase(phone, "deploy");
}

export async function runShip({ root, components, argv = process.argv.slice(2) }) {
  const notes = [];
  let result = "";
  try {
    const opts = parseArgs(argv, components);
    const files = opts.base ? changedFiles(opts.base, root) : null;
    const picked = pickComponents(components, { files, only: opts.only });
    if (opts.plan) {
      for (const c of picked) console.log(c.name);
      return;
    }
    if (process.env.GITHUB_ACTIONS !== "true") assertCurrentMain(root);
    if (!picked.length) {
      console.log("Nothing to deploy.");
      return;
    }
    // Pasted secrets often carry a trailing newline.
    for (const name of TOKENS) if (process.env[name]) process.env[name] = process.env[name].trim();
    const spawn = (cmd, args, { cwd = ".", env } = {}, stdio) =>
      spawnSync(cmd, args, {
        cwd: `${root}/${cwd}`,
        env: { ...process.env, ...env },
        stdio,
        encoding: "utf8",
        shell: process.platform === "win32",
        maxBuffer: 64 * 1024 * 1024,
      });
    const names = picked.map((c) => c.name).join(", ");
    result = `Failed while deploying ${names}. Nothing after the failed step ran.`;
    await deploy(picked, {
      root,
      ci: opts.ci,
      sha: git(root, "rev-parse", "HEAD"),
      note: (line) => {
        notes.push(line);
        console.log(`  ${line}`);
      },
      capture: (cmd, args, options) => spawn(cmd, args, options, "pipe"),
      run: (cmd, args, options) => {
        console.log(`  $ ${cmd} ${args.join(" ")}`);
        const r = spawn(cmd, args, options, "inherit");
        if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} exited with ${r.status ?? r.error?.message}`);
      },
    });
    result = `Deployed ${names}.`;
  } catch (e) {
    console.error(`\nStopped: ${e.message}`);
    if (result) notes.push(`Stopped: ${e.message.split("\n")[0]}`);
    process.exitCode = 1;
  } finally {
    if (result) {
      const summary = [result, ...notes.map((n) => `- ${n}`)].join("\n");
      console.log(`\n${summary}`);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
  }
}
