// Test helpers: Task 1's recorded OSV and npm responses, served through an injected fetch.
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../agents/technology/cve-remediator");
const fileName = (pkg: string) => pkg.replaceAll("/", "__");
const read = (rel: string): unknown => JSON.parse(readFileSync(join(root, rel), "utf8"));

export const fleetLockfile = (service: string): string => readFileSync(join(root, "fleet", service, "pnpm-lock.yaml"), "utf8");
export const vuln = (id: string) => read(`evals/fixtures/osv/vuln-${id}.json`) as Record<string, any>;
export const packument = (pkg: string) => read(`evals/fixtures/npm/${fileName(pkg)}.json`) as Record<string, any>;
export const query = (pkg: string) => read(`evals/fixtures/osv/query-${fileName(pkg)}.json`) as { vulns: Array<Record<string, any>> };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fetch that serves the recorded fixtures; `extra` maps full URLs to bodies (tarballs and inline packuments). */
export function fixtureFetch(extra: Record<string, Uint8Array | object> = {}) {
  const calls: string[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    const hit = extra[url];
    if (hit instanceof Uint8Array) return new Response(hit, { status: 200 });
    if (hit) return json(hit);
    const u = new URL(url);
    if (u.host === "api.osv.dev" && u.pathname === "/v1/query") {
      const name = (JSON.parse(String(init?.body)) as { package: { name: string } }).package.name;
      return json(existsSync(join(root, `evals/fixtures/osv/query-${fileName(name)}.json`)) ? query(name) : {});
    }
    if (u.host === "api.osv.dev" && u.pathname.startsWith("/v1/vulns/")) {
      const id = u.pathname.split("/").pop()!;
      return existsSync(join(root, `evals/fixtures/osv/vuln-${id}.json`)) ? json(vuln(id)) : json({ code: 5, message: "Bug not found." }, 404);
    }
    if (u.host === "registry.npmjs.org") {
      const name = decodeURIComponent(u.pathname.slice(1));
      return existsSync(join(root, `evals/fixtures/npm/${fileName(name)}.json`)) ? json(packument(name)) : json({ error: "Not found" }, 404);
    }
    return new Response("unexpected", { status: 500 });
  };
  return Object.assign(fn, { calls });
}

/** A gzip tar built in memory (ustar, regular files only). */
export async function tarball(files: Record<string, string>): Promise<Uint8Array> {
  const { gzipSync } = await import("node:zlib");
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
