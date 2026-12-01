// Safety checks that run before the generator writes anything (spec "The command").

export interface Repo {
  root: string;
  /** File contents, or undefined when the file does not exist. */
  read(path: string): string | undefined;
  /** Entry names of a directory, or [] when it does not exist or is not a folder. */
  list(dir: string): string[];
}

export type CheckResult = { ok: true; planned: boolean } | { ok: false; error: string };

const NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const PLANNED_FILES = new Set(["business-case.md", "README.md"]);
const STARTER_PREFIX = "starter-";
const REGISTRY = "apps/api/src/registry.ts";

const fail = (error: string): CheckResult => ({ ok: false, error });
const matches = (text: string, re: RegExp): string[] => [...text.matchAll(re)].map((m) => m[1] ?? "");

export function checkName(repo: Repo, name: string, industry: string): CheckResult {
  if (!NAME_RE.test(name)) {
    return fail(`"${name}" is not kebab-case (lowercase letters, digits and single hyphens, starting with a letter).`);
  }
  if (name === "starter") return fail(`"starter" is the template's own name; choose another.`);
  if (name.includes("starter")) {
    return fail(`"${name}" contains "starter", which the generator's leftover check cannot tell apart from the template; choose another.`);
  }

  const industries = repo.list("agents");
  if (repo.list(`agents/${industry}`).length === 0 || !industries.includes(industry)) {
    return fail(`Unknown industry "${industry}": there is no agents/${industry}/ folder.`);
  }

  let planned = false;
  for (const ind of industries) {
    const entries = repo.list(`agents/${ind}/${name}`);
    if (entries.length === 0) continue;
    const onlyPlanned = entries.every((e) => PLANNED_FILES.has(e));
    if (ind === industry && onlyPlanned) {
      planned = true;
    } else if (ind === industry) {
      return fail(`agents/${ind}/${name}/ already exists and holds more than business-case.md and README.md.`);
    } else {
      return fail(`An agent named "${name}" already exists in agents/${ind}/.`);
    }
  }

  if (repo.list("apps").includes(`mcp-${name}`)) return fail(`apps/mcp-${name}/ already exists.`);
  if (repo.list("platform/mcp").includes(name)) return fail(`platform/mcp/${name}/ already exists.`);

  // The prefix and id checks below read the registry; without it they would pass silently.
  const registry = repo.read(REGISTRY);
  if (registry === undefined) return fail(`${REGISTRY} is missing; the generator cannot check the name against the portal's agents.`);
  const casePrefixes = matches(registry, /\bcasePrefix:\s*"([^"]+)"/g);
  if (casePrefixes.length === 0) return fail(`${REGISTRY} lists no casePrefix; the generator cannot check the name against the portal's case prefixes.`);
  if (!planned) {
    if (matches(registry, /\bid:\s*"([^"]+)"/g).includes(name)) return fail(`"${name}" is already a registry id in ${REGISTRY}.`);
  }
  const queues = new Set(matches(registry, /\btaskQueue:\s*"([^"]+)"/g));
  for (const ind of industries) {
    for (const agent of repo.list(`agents/${ind}`)) {
      const config = repo.read(`agents/${ind}/${agent}/src/agent.config.ts`);
      if (config) for (const q of matches(config, /\btaskQueue:\s*"([^"]+)"/g)) queues.add(q);
    }
  }
  if (queues.has(name)) return fail(`"${name}" is already a Temporal task queue.`);

  // The API finds a case's agent by startsWith(casePrefix), so prefixes must not nest.
  const candidate = `${name}-`;
  const prefixes = [...casePrefixes, STARTER_PREFIX];
  for (const p of prefixes) {
    if (candidate.startsWith(p) || p.startsWith(candidate)) {
      return fail(`The case prefix "${candidate}" overlaps the existing prefix "${p}"; the API routes cases by prefix.`);
    }
  }

  return { ok: true, planned };
}
