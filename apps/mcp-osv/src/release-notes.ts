// Release notes for an upgrade: the CHANGELOG.md (or README.md) from the target version's tarball.
import { gunzipSync } from "node:zlib";
import semver from "semver";
import type { Fetch } from "./osv.js";
import { getPackument } from "./versions.js";

export const MAX_TEXT = 20_000;
export const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface ReleaseNotes {
  text: string;
  source: "CHANGELOG.md" | "README.md" | "none";
  truncated: boolean;
}

const cstring = (b: Buffer): string => {
  const end = b.indexOf(0);
  return b.toString("utf8", 0, end < 0 ? b.length : end);
};

/** Reads `path=value` records of a pax extended header. */
function paxPath(data: Buffer): string | undefined {
  let rest = data.toString("utf8");
  while (rest) {
    const space = rest.indexOf(" ");
    const len = Number(rest.slice(0, space));
    if (!Number.isInteger(len) || len <= 0) return undefined;
    const record = rest.slice(space + 1, len - 1);
    if (record.startsWith("path=")) return record.slice(5);
    rest = rest.slice(len);
  }
  return undefined;
}

/** Regular files of a gzip tar archive, in order. Reads ustar, pax and GNU long names. */
export function* untar(tgz: Uint8Array): Generator<{ name: string; data: Buffer }> {
  const tar = gunzipSync(tgz, { maxOutputLength: MAX_UNPACKED_BYTES });
  let longName: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) return;
    const size = parseInt(cstring(header.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 0x30);
    if (!Number.isFinite(size) || size < 0) throw new Error("corrupt tar header");
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") longName = cstring(data);
    else if (type === "x") longName = paxPath(data) ?? longName;
    else if (type === "0" || type === "\0") {
      const prefix = cstring(header.subarray(257, 262)) === "ustar" ? cstring(header.subarray(345, 500)) : "";
      const name = longName ?? (prefix ? `${prefix}/${cstring(header.subarray(0, 100))}` : cstring(header.subarray(0, 100)));
      longName = undefined;
      yield { name, data: Buffer.from(data) };
    }
  }
}

/** The text of the first file whose path matches, or undefined. */
export function readTarEntry(tgz: Uint8Array, match: RegExp): string | undefined {
  for (const { name, data } of untar(tgz)) if (match.test(name)) return data.subarray(0, MAX_FILE_BYTES).toString("utf8");
  return undefined;
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const VERSION = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/;

/** The changelog sections for releases after `from`, up to and including `to`; the whole text when headings don't allow. */
export function sliceChangelog(text: string, from: string, to: string): string {
  const lines = text.split("\n");
  const picked: string[] = [];
  let level = 0;
  let keep = false;
  let matched = false;
  for (const line of lines) {
    const h = HEADING.exec(line);
    if (h) {
      const v = VERSION.exec(h[2]!)?.[1];
      if (v && semver.valid(v)) {
        level = h[1]!.length;
        keep = semver.gt(v, from) && semver.lte(v, to);
        matched ||= keep;
      } else if (h[1]!.length <= level) {
        keep = false;
      }
    }
    if (keep) picked.push(line);
  }
  return matched ? picked.join("\n").trim() : text;
}

async function download(fetch: Fetch, url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: "error" });
  if (!res.ok) throw new Error(`tarball download failed: HTTP ${res.status}`);
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_TARBALL_BYTES) throw new Error(`tarball is ${length} bytes, over the ${MAX_TARBALL_BYTES} byte limit`);
  // Count while streaming, so a body without a content-length cannot grow past the cap in memory.
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  for (;;) {
    const part = await reader?.read();
    if (!part || part.done) break;
    total += part.value.length;
    if (total > MAX_TARBALL_BYTES) {
      await reader!.cancel().catch(() => undefined);
      throw new Error(`tarball is over the ${MAX_TARBALL_BYTES} byte limit`);
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

export async function getReleaseNotes(fetch: Fetch, args: { package: string; from: string; to: string }): Promise<ReleaseNotes> {
  const packument = await getPackument(fetch, args.package);
  const tarball = packument.versions?.[args.to]?.dist?.tarball;
  if (!tarball) throw new Error(`${args.package}@${args.to} has no tarball on the registry`);
  const files: Partial<Record<"CHANGELOG.md" | "README.md", string>> = {};
  for (const { name, data } of untar(await download(fetch, tarball))) {
    const m = /^[^/]+\/(changelog|readme)\.md$/i.exec(name);
    if (!m) continue;
    const key = m[1]!.toLowerCase() === "changelog" ? "CHANGELOG.md" : "README.md";
    files[key] ??= data.subarray(0, MAX_FILE_BYTES).toString("utf8");
  }
  const source = files["CHANGELOG.md"] !== undefined ? "CHANGELOG.md" : files["README.md"] !== undefined ? "README.md" : "none";
  if (source === "none") return { text: "", source, truncated: false };
  const text = sliceChangelog(files[source]!, args.from, args.to);
  return text.length > MAX_TEXT ? { text: text.slice(0, MAX_TEXT), source, truncated: true } : { text, source, truncated: false };
}
