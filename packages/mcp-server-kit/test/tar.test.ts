import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { paxPath, untar } from "../dist/index.js";

/** One tar header block plus its padded body. */
function entry(name: string, body: Buffer, type = "0"): Buffer[] {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 100), 0, "utf8");
  header.write("0000644\0", 100);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write(type, 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
}

/** A pax record: its length counts the bytes of the whole record, its own digits included. */
function paxRecord(key: string, value: string): Buffer {
  const rest = Buffer.from(` ${key}=${value}\n`);
  let len = rest.length + 1;
  while (String(len).length + rest.length !== len) len = String(len).length + rest.length;
  return Buffer.concat([Buffer.from(String(len)), rest]);
}

const tgz = (...blocks: Buffer[][]) => gzipSync(Buffer.concat([...blocks.flat(), Buffer.alloc(1024)]));
const names = (archive: Uint8Array) => [...untar(archive, 1024 * 1024)].map((e) => e.name);

describe("untar", () => {
  it("reads regular files with their size and bytes, and skips the other entry types", () => {
    const archive = tgz(entry("package/a.txt", Buffer.from("hello")), entry("package/dir/", Buffer.alloc(0), "5"), entry("package/b.txt", Buffer.from("x".repeat(600))));
    const entries = [...untar(archive, 1024 * 1024)];
    expect(entries.map((e) => [e.name, e.size, e.data.toString()])).toEqual([
      ["package/a.txt", 5, "hello"],
      ["package/b.txt", 600, "x".repeat(600)],
    ]);
  });

  it("reads GNU long names and ASCII pax paths, which apply to the next file only", () => {
    const long = `package/${"d/".repeat(80)}file.txt`;
    expect(names(tgz(entry("././@LongLink", Buffer.from(`${long}\0`), "L"), entry("short", Buffer.from("1")), entry("package/next", Buffer.from("2"))))).toEqual([long, "package/next"]);
    const pax = Buffer.concat([paxRecord("mtime", "1700000000"), paxRecord("path", long)]);
    expect(names(tgz(entry("PaxHeader", pax, "x"), entry("short", Buffer.from("1"))))).toEqual([long]);
  });

  it("reads a non-ASCII pax path longer than 100 bytes, whose record length counts bytes, not characters", () => {
    const long = `package/${"données-çà-é/".repeat(9)}changelog-ü.md`;
    expect(Buffer.byteLength(long)).toBeGreaterThan(100);
    const pax = Buffer.concat([paxRecord("path", long), paxRecord("mtime", "1700000000")]);
    expect(names(tgz(entry("PaxHeader", pax, "x"), entry("short", Buffer.from("1"))))).toEqual([long]);
    expect(paxPath(Buffer.concat([paxRecord("comment", "ünïcødé ✓"), paxRecord("path", long)]))).toBe(long);
  });

  it("gives up on a malformed pax header, and refuses an archive that unpacks past the cap", () => {
    expect(paxPath(Buffer.from("nonsense"))).toBeUndefined();
    expect(paxPath(Buffer.from("x path=a\n"))).toBeUndefined();
    expect(() => names(gzipSync(Buffer.alloc(4096)))).not.toThrow();
    expect(() => [...untar(gzipSync(Buffer.alloc(64 * 1024)), 1024)]).toThrow();
  });
});
