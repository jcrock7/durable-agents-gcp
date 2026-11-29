import { describe, expect, it } from "vitest";
import { allowlistedFetch, readCapped } from "../dist/index.js";

const hosts = ["api.example.com", "files.example.com"];
const base = { hosts, timeoutMs: 20_000, tarballTimeoutMs: 60_000, isTarball: (url: URL) => url.pathname.endsWith(".tgz") };
const ok = (async () => new Response("ok")) as typeof fetch;

describe("allowlistedFetch", () => {
  it("reaches only the listed hosts over https, with no credentials or port", async () => {
    const f = allowlistedFetch(ok, base);
    await expect(f("https://api.example.com/x")).resolves.toBeInstanceOf(Response);
    await expect(f(new URL("https://files.example.com/x"))).resolves.toBeInstanceOf(Response);
    for (const u of ["http://api.example.com/x", "https://example.com/x", "https://api.example.com.evil.io/x", "https://api.example.com:8443/x", "https://u:p@api.example.com/x", "https://u@api.example.com/x", "file:///etc/passwd"]) {
      await expect(f(u), u).rejects.toThrow("request not allowed");
    }
    await expect(f("not a url")).rejects.toThrow("invalid URL");
    await expect(f("https://example.com/")).rejects.toThrow("request not allowed: https://example.com (only api.example.com and files.example.com over https)");
  });

  it("asks the inner fetch to refuse redirects by default", async () => {
    const seen: RequestInit[] = [];
    const f = allowlistedFetch((async (_: string, init: RequestInit) => (seen.push(init), new Response("ok"))) as unknown as typeof fetch, base);
    await f("https://api.example.com/x", { headers: { a: "b" } });
    expect(seen[0]).toMatchObject({ redirect: "error", headers: { a: "b" } });
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("with maxRedirects, follows GET redirects to the listed hosts only and drops Authorization when the host changes", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const hops: Record<string, string> = {
      "https://api.example.com/a": "https://files.example.com/b",
      "https://api.example.com/same": "/a",
      "https://api.example.com/evil": "https://example.com/c",
      "https://api.example.com/loop": "https://api.example.com/loop",
    };
    const f = allowlistedFetch(
      (async (input: string, init?: RequestInit) => {
        seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
        const next = hops[String(input)];
        return next ? new Response(null, { status: 302, headers: { location: next } }) : new Response("done");
      }) as unknown as typeof fetch,
      { ...base, maxRedirects: 3 },
    );
    expect(await (await f("https://api.example.com/a", { headers: { authorization: "token t" } })).text()).toBe("done");
    expect(seen.map((s) => s.auth)).toEqual(["token t", null]);
    seen.length = 0;
    expect(await (await f("https://api.example.com/same", { headers: { authorization: "token t" } })).text()).toBe("done");
    expect(seen.map((s) => [s.url, s.auth])).toEqual([["https://api.example.com/same", "token t"], ["https://api.example.com/a", "token t"], ["https://files.example.com/b", null]]);
    await expect(f("https://api.example.com/evil")).rejects.toThrow(/not allowed/);
    await expect(f("https://api.example.com/a", { method: "POST" })).rejects.toThrow("refusing to follow a 302 redirect of a POST request");
    await expect(f("https://api.example.com/loop")).rejects.toThrow("too many redirects");
  });

  it("times out a call and a tarball separately, raced even if the fetch ignores its signal", async () => {
    const hang = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    for (const maxRedirects of [0, 3]) {
      const f = allowlistedFetch(hang, { ...base, timeoutMs: 30, tarballTimeoutMs: 80, maxRedirects });
      const t0 = Date.now();
      await expect(f("https://api.example.com/v1/x")).rejects.toThrow("request to api.example.com/v1/x timed out after 30 ms");
      await expect(f("https://files.example.com/a-1.0.0.tgz")).rejects.toThrow(/timed out after 80 ms/);
      expect(Date.now() - t0).toBeLessThan(2000);
    }
  });

  it("honours the caller's signal too", async () => {
    const f = allowlistedFetch((() => new Promise<Response>(() => undefined)) as unknown as typeof fetch, base);
    await expect(f("https://api.example.com/x", { signal: AbortSignal.abort() })).rejects.toThrow(/timed out/);
  });
});

describe("readCapped", () => {
  const tooLarge = (declared?: number) => (declared === undefined ? "over the cap" : `declared ${declared}`);

  it("reads a body up to the cap", async () => {
    expect((await readCapped(new Response("hello"), 5, tooLarge)).toString()).toBe("hello");
    expect((await readCapped(new Response(null), 5, tooLarge)).length).toBe(0);
  });

  it("refuses a declared size past the cap without reading the body", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull: (c) => void (pulled++, c.enqueue(new Uint8Array(10))) });
    await expect(readCapped(new Response(body, { headers: { "content-length": "100" } }), 50, tooLarge)).rejects.toThrow("declared 100");
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("stops a body without a content-length as soon as it passes the cap", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull: (c) => void (pulled++, c.enqueue(new Uint8Array(1024))) });
    await expect(readCapped(new Response(body), 10 * 1024, tooLarge)).rejects.toThrow("over the cap");
    expect(pulled).toBeLessThan(15);
  });
});
