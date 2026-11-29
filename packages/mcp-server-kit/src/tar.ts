// A reader for gzip tar archives (npm package tarballs, GitHub commit tarballs): ustar, pax and GNU long names.
import { gunzipSync } from "node:zlib";

export interface TarEntry {
  /** The full path inside the archive. */
  name: string;
  /** The size the header declares. */
  size: number;
  /** The file's bytes (a view into the unpacked archive). */
  data: Buffer;
}

const cstring = (b: Buffer): string => {
  const end = b.indexOf(0);
  return b.toString("utf8", 0, end < 0 ? b.length : end);
};

/**
 * The `path` record of a pax extended header. Each record is `<length> <key>=<value>\n`, where the length
 * counts bytes (not characters) of the whole record, so the records are cut from the bytes before decoding.
 */
export function paxPath(data: Buffer): string | undefined {
  for (let pos = 0; pos < data.length; ) {
    const space = data.indexOf(0x20, pos);
    if (space < 0) return undefined;
    const len = Number(data.toString("latin1", pos, space));
    if (!Number.isInteger(len) || len <= 0) return undefined;
    const record = data.subarray(space + 1, pos + len - 1).toString("utf8");
    if (record.startsWith("path=")) return record.slice(5);
    pos += len;
  }
  return undefined;
}

/** The regular files of a gzip tar archive, in order. Unpacking more than `maxUnpackedBytes` throws. */
export function* untar(tgz: Uint8Array, maxUnpackedBytes: number): Generator<TarEntry> {
  const tar = gunzipSync(tgz, { maxOutputLength: maxUnpackedBytes });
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
      yield { name, size, data };
    }
  }
}
