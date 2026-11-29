// Test helpers: the recorded OSV and npm responses (keyed by package and version), served through an injected fetch.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixtureFetch as recordedFetch } from "../dist/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../../agents/technology/cve-remediator");
const fileName = (pkg: string) => pkg.replaceAll("/", "__");
const read = (rel: string): unknown => JSON.parse(readFileSync(join(root, rel), "utf8"));

export const fleetLockfile = (service: string): string => readFileSync(join(root, "fleet", service, "pnpm-lock.yaml"), "utf8");
export const vuln = (id: string) => read(`evals/fixtures/osv/vuln-${id}.json`) as Record<string, any>;
export const packument = (pkg: string) => read(`evals/fixtures/npm/${fileName(pkg)}.json`) as Record<string, any>;
/** The recorded OSV query for one package version (osv/query-<package>@<version>.json). */
export const query = (pkg: string, version: string) => read(`evals/fixtures/osv/query-${fileName(pkg)}@${version}.json`) as { vulns: Array<Record<string, any>> };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * A fetch that serves the recorded fixtures through the server's own fixture mode (src/fixtures.ts); `extra` maps full
 * URLs to bodies (tarballs and inline packuments) and wins over the recordings. Anything else is a 500.
 */
export function fixtureFetch(extra: Record<string, Uint8Array | object> = {}) {
  const calls: string[] = [];
  const network = (async (input: string | URL | Request) => {
    const hit = extra[String(input instanceof Request ? input.url : input)];
    if (hit instanceof Uint8Array) return new Response(hit, { status: 200 });
    if (hit) return json(hit);
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  const recorded = recordedFetch(join(root, "evals/fixtures"), network);
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    return url in extra ? network(input, init) : recorded(input, init);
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
