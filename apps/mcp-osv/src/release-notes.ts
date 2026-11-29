// Release notes for an upgrade: the CHANGELOG.md (or README.md) from the target version's tarball.
import { readCapped, untar as untarKit } from "@agents/mcp-server-kit";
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

/** Regular files of a gzip tar archive, in order. Reads ustar, pax and GNU long names. */
export const untar = (tgz: Uint8Array) => untarKit(tgz, MAX_UNPACKED_BYTES);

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
  return readCapped(res, MAX_TARBALL_BYTES, (length) =>
    length === undefined ? `tarball is over the ${MAX_TARBALL_BYTES} byte limit` : `tarball is ${length} bytes, over the ${MAX_TARBALL_BYTES} byte limit`,
  );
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
