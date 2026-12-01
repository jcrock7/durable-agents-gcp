// Everything `pnpm create-agent` would write, computed in memory first (spec "The command": all or nothing).
// planAgent reads the repo only; it throws before anything is written when a check or a marker fails.
import { checkIdentifiers, checkName, registryEntry, type Repo } from "./checks.js";
import { namesOf, rename, renamePath, type Names } from "./names.js";
import * as s from "./snippets.js";

export class CreateAgentError extends Error {
  override name = "CreateAgentError";
}

export interface FilePlan {
  /** New files: path → content. */
  creates: Map<string, string>;
  /** Changed files: path → full new content. */
  edits: Map<string, string>;
}

export interface PlanOptions {
  name: string;
  industry: string;
  title?: string;
  /** The scaffold date, YYYY-MM-DD (UTC): the held-out eval set's heldOutSince. Defaults to today. */
  today?: string;
}

interface Wiring {
  file: string;
  slot: string;
  snippet: s.Snippet;
  /** Shared by every scaffolded agent: inserted only when the file does not hold it already. */
  once?: boolean;
}

/** Every marker the generator inserts above (spec "Wiring the generator edits"). */
export const WIRING: readonly Wiring[] = [
  { file: "apps/worker/src/agents.ts", slot: "worker-import", snippet: s.workerImport },
  { file: "apps/worker/src/agents.ts", slot: "worker-list", snippet: s.workerList },
  { file: "apps/api/src/registry.ts", slot: "api-import", snippet: s.apiImport },
  { file: "apps/api/src/registry.ts", slot: "api-agents", snippet: s.apiAgents },
  { file: "apps/api/src/registry.ts", slot: "api-mcp-servers", snippet: s.apiMcpServers },
  { file: "apps/api/src/demo.ts", slot: "api-import", snippet: s.apiImport },
  { file: "apps/api/src/demo.ts", slot: "api-model-activities", snippet: s.apiModelActivities, once: true },
  { file: "apps/api/src/demo.ts", slot: "api-demo-start", snippet: s.apiDemoStart },
  { file: "apps/web/src/live/graphs.ts", slot: "web-graphs", snippet: s.webGraphs },
  { file: "apps/web/src/domain/index.ts", slot: "web-domain-import", snippet: s.webDomainImport },
  { file: "apps/web/src/domain/index.ts", slot: "web-domain", snippet: s.webDomain },
  { file: "scripts/lib/k8s.sh", slot: "budgets", snippet: s.budgets },
  { file: "scripts/lib/k8s.sh", slot: "mcp-wait", snippet: s.mcpWait },
  { file: "scripts/local/apply-k8s.sh", slot: "build-push", snippet: s.buildPush("local") },
  { file: "scripts/gke/apply-k8s.sh", slot: "build-push", snippet: s.buildPush("gke") },
  { file: "platform/mcp/kustomization.yaml", slot: "mcp-resources", snippet: s.mcpResources },
  { file: "platform/k8s/overlays/local/kustomization.yaml", slot: "image-replacements", snippet: s.imageReplacements },
  { file: "platform/k8s/overlays/gke/kustomization.yaml", slot: "image-replacements", snippet: s.imageReplacements },
  { file: "platform/k8s/overlays/local/images.env.example", slot: "images", snippet: s.images("local") },
  { file: "platform/k8s/overlays/gke/images.env.example", slot: "images", snippet: s.images("gke") },
];

const AGENT_TEMPLATE = "templates/agent";
const MCP_TEMPLATE = "templates/mcp-server";
const SHEET_TEMPLATE = "apps/web/src/domain/starter.tsx";
/** A generic avatar, copied for each agent so its developer can draw their own. */
const AVATAR_TEMPLATE = "apps/web/public/avatars/starter.svg";
const SKIP = new Set(["node_modules", "dist"]);
const PLANNED_FILES = new Set(["business-case.md", "README.md"]);

const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const markerRe = (slot: string) => new RegExp(`^([ \\t]*)(?:\\/\\/|#) create-agent: ${escape(slot)}[ \\t]*$`, "gm");

/** How many `create-agent: <slot>` marker lines the text holds. */
export const markerCount = (text: string, slot: string): number => [...text.matchAll(markerRe(slot))].length;

/** The text with the snippet inserted above the slot's one marker, each line at the marker's indentation. */
function insertAbove(text: string, file: string, slot: string, snippet: string): string {
  const found = [...text.matchAll(markerRe(slot))];
  if (found.length !== 1) {
    throw new CreateAgentError(`${file}: expected one "create-agent: ${slot}" marker, found ${found.length}. Restore it (see docs/golden-path.md) and run again; nothing was written.`);
  }
  const m = found[0]!;
  const indent = m[1] ?? "";
  const block = snippet.replace(/^(?=.)/gm, indent);
  return text.slice(0, m.index) + block + text.slice(m.index);
}

/** Every file under a template folder, as paths relative to it (build output and installs left out). */
function walk(repo: Repo, dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of repo.list(rel ? `${dir}/${rel}` : dir).sort()) {
    if (SKIP.has(entry) || entry.endsWith(".tsbuildinfo")) continue;
    const path = rel ? `${rel}/${entry}` : entry;
    if (repo.read(`${dir}/${path}`) !== undefined) out.push(path);
    else out.push(...walk(repo, dir, path));
  }
  return out;
}

const kindOf = (path: string) => (path.endsWith(".md") ? "markdown" : "code");

/** A template file as the new agent's file: its own location in repo paths, then every spelling of the name. */
function transform(text: string, path: string, n: Names, agentDir: string, depthUp: boolean): string {
  let out = text.replaceAll(AGENT_TEMPLATE, agentDir).replaceAll(MCP_TEMPLATE, `apps/mcp-${n.kebab}`);
  // templates/agent sits two folders below the root; agents/<industry>/<name> sits three.
  if (depthUp) out = out.replace(/(^|[^./\w])\.\.\/\.\.\/(?=tsconfig\.base\.json|packages\/|apps\/|agents\/|platform\/|scripts\/|templates\/|node_modules\/)/gm, "$1../../../");
  return rename(out, n, kindOf(path));
}

const isPrimitive = (v: unknown) => v === null || typeof v !== "object";

/**
 * JSON in the repo's hand-written tsconfig style: an object inside an array on one line when its values are
 * plain, an array on one line when it fits in 80 characters, everything else one entry per line (2-space indent).
 */
export function formatTsconfig(value: unknown, indent = ""): string {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.every(isPrimitive)) return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
    const items = value.map((v) =>
      v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every(isPrimitive)
        ? `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${JSON.stringify(x)}`).join(", ")} }`
        : formatTsconfig(v, inner),
    );
    const oneLine = `[${items.join(", ")}]`;
    if (!items.some((i) => i.includes("\n")) && oneLine.length <= 80) return oneLine;
    return `[\n${items.map((i) => `${inner}${i}`).join(",\n")}\n${indent}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).map(([k, v]) => `${inner}${JSON.stringify(k)}: ${formatTsconfig(v, inner)}`);
    return entries.length ? `{\n${entries.join(",\n")}\n${indent}}` : "{}";
  }
  return JSON.stringify(value);
}

function editJson(repo: Repo, file: string, change: (json: any) => void): string {
  const text = repo.read(file);
  if (text === undefined) throw new CreateAgentError(`${file} is missing; nothing was written.`);
  let json: any;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new CreateAgentError(`${file} is not plain JSON (${(error as Error).message}); nothing was written.`);
  }
  change(json);
  // package.json is written as pnpm writes it; tsconfig files keep their hand-written shape.
  return `${file.endsWith("package.json") ? JSON.stringify(json, null, 2) : formatTsconfig(json)}\n`;
}

const addReference = (path: string) => (json: any) => {
  json.references = [...(json.references ?? []), { path }];
};
const addDependency = (pkg: string) => (json: any) => {
  const deps = { ...(json.dependencies ?? {}), [pkg]: "workspace:*" };
  json.dependencies = Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));
};

const REGISTRY = "apps/api/src/registry.ts";

/** The `{ ... }` literal after `<key>:` in an object literal's text, braces inside strings skipped. */
function objectAfter(text: string, key: string): string | undefined {
  const m = new RegExp(`\\b${key}:\\s*\\{`).exec(text);
  if (!m) return undefined;
  const start = m.index + m[0].length - 1;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  throw new CreateAgentError(`${REGISTRY}: the ${key} block does not close; nothing was written.`);
}

const SETS = "evals/sets.json";
const HELD_OUT_SINCE = /("heldout":\s*\{[^}]*?"heldOutSince":\s*)"\d{4}-\d{2}-\d{2}"/;

/** The eval sets with the held-out set's heldOutSince set to the scaffold date (spec "Evals"), its layout kept. */
function datedSets(text: string, today: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new CreateAgentError(`The scaffold date "${today}" is not YYYY-MM-DD; nothing was written.`);
  if (!HELD_OUT_SINCE.test(text)) throw new CreateAgentError(`templates/agent/${SETS} has no dated heldOutSince in its heldout set; nothing was written.`);
  return text.replace(HELD_OUT_SINCE, (_, head: string) => `${head}"${today}"`);
}

/**
 * The registry with the agent's "Coming soon" entry (built: false) replaced by the built entry, keeping the
 * entry's own name, purpose, pattern, blurb and avatar. Undefined when the registry has no such entry.
 */
function buildPlannedEntry(registry: string, n: Names): string | undefined {
  const entry = registryEntry(registry, n.kebab);
  if (!entry || entry.built !== false) return undefined;
  const keep: s.Keep = {};
  for (const k of s.ENTRY_WORDS) {
    const m = new RegExp(`\\b${k}:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(entry.text);
    if (m) keep[k] = m[1]!;
  }
  // The whole entry, from its line's indentation to the end of its line (the trailing comma).
  const lineStart = registry.lastIndexOf("\n", entry.start) + 1;
  const indent = registry.slice(lineStart, entry.start);
  if (indent.trim()) throw new CreateAgentError(`${REGISTRY}: the "${n.kebab}" entry does not start its own line; nothing was written.`);
  // Its hand-written vocabulary, as written, with its lines moved to the snippet's indentation zero.
  const vocabulary = objectAfter(entry.text, "vocabulary");
  if (vocabulary !== undefined) keep.vocabulary = vocabulary.split("\n").map((l, i) => (i > 0 && l.startsWith(indent) ? l.slice(indent.length) : l)).join("\n");
  const lineEnd = registry.indexOf("\n", entry.end);
  const after = registry.slice(entry.end, lineEnd === -1 ? registry.length : lineEnd);
  if (after.trim() !== "," && after.trim() !== "") throw new CreateAgentError(`${REGISTRY}: the "${n.kebab}" entry does not end its own line; nothing was written.`);
  const block = s.agentEntry(n, keep).replace(/^(?=.)/gm, indent);
  return registry.slice(0, lineStart) + block + registry.slice(lineEnd === -1 ? registry.length : lineEnd + 1);
}

export function planAgent(repo: Repo, opts: PlanOptions): FilePlan {
  const { name, industry, title } = opts;
  if (title !== undefined) {
    if (/starter/i.test(title)) throw new CreateAgentError(`--title "${title}" contains "starter", which the generator replaces in the templates; choose another title.`);
    if (!title.trim() || /[\u0000-\u001f\u007f]/.test(title)) throw new CreateAgentError("--title must be one line of text.");
  }
  const check = checkName(repo, name, industry);
  if (!check.ok) throw new CreateAgentError(check.error);
  const n = namesOf(name, title);
  const ids = checkIdentifiers(repo, WIRING, n, industry);
  if (!ids.ok) throw new CreateAgentError(ids.error);
  const agentDir = `agents/${industry}/${n.kebab}`;

  const creates = new Map<string, string>();
  const add = (template: string, target: string, depthUp: boolean) => {
    const text = repo.read(template);
    if (text === undefined) throw new CreateAgentError(`${template} is missing; nothing was written.`);
    creates.set(target, transform(text, target, n, agentDir, depthUp));
  };
  for (const rel of walk(repo, AGENT_TEMPLATE)) {
    const target = `${agentDir}/${renamePath(rel, n)}`;
    // A planned agent keeps the business case (and README) its owner already wrote.
    if (check.planned && PLANNED_FILES.has(rel) && repo.read(target) !== undefined) continue;
    add(`${AGENT_TEMPLATE}/${rel}`, target, true);
    if (rel === SETS) creates.set(target, datedSets(creates.get(target)!, opts.today ?? new Date().toISOString().slice(0, 10)));
  }
  for (const rel of walk(repo, MCP_TEMPLATE)) {
    const target = rel.startsWith("k8s/") ? `platform/mcp/${n.kebab}/${renamePath(rel.slice(4), n)}` : `apps/mcp-${n.kebab}/${renamePath(rel, n)}`;
    add(`${MCP_TEMPLATE}/${rel}`, target, false);
  }
  add(SHEET_TEMPLATE, `apps/web/src/domain/${n.kebab}.tsx`, false);
  // An agent planned in the registry may already have its own avatar: keep it.
  if (repo.read(`apps/web/public/avatars/${n.kebab}.svg`) === undefined) add(AVATAR_TEMPLATE, `apps/web/public/avatars/${n.kebab}.svg`, false);
  for (const path of creates.keys()) {
    if (repo.read(path) !== undefined) throw new CreateAgentError(`${path} already exists; nothing was written.`);
  }

  const edits = new Map<string, string>();
  for (const w of WIRING) {
    const text = edits.get(w.file) ?? repo.read(w.file);
    if (text === undefined) throw new CreateAgentError(`${w.file} is missing; nothing was written.`);
    if (w.file === REGISTRY && w.slot === "api-agents") {
      const built = buildPlannedEntry(text, n);
      if (built !== undefined) {
        // Built in place of its "Coming soon" entry; the marker must still be there exactly once.
        edits.set(w.file, insertAbove(built, w.file, w.slot, ""));
        continue;
      }
    }
    const snippet = w.snippet(n, industry);
    const present = w.once === true && text.split("\n").some((l) => l.trim() === snippet.trim());
    // Inserting nothing still requires the slot's one marker.
    edits.set(w.file, insertAbove(text, w.file, w.slot, present ? "" : snippet));
  }
  edits.set("tsconfig.json", editJson(repo, "tsconfig.json", (j) => (addReference(agentDir)(j), addReference(`apps/mcp-${n.kebab}`)(j))));
  for (const app of ["apps/worker", "apps/api"]) {
    edits.set(`${app}/package.json`, editJson(repo, `${app}/package.json`, addDependency(`@agents/${n.kebab}`)));
    edits.set(`${app}/tsconfig.json`, editJson(repo, `${app}/tsconfig.json`, addReference(`../../${agentDir}`)));
  }
  // A file whose only wiring was already present is not an edit.
  for (const [path, text] of edits) if (repo.read(path) === text) edits.delete(path);
  return { creates, edits };
}
