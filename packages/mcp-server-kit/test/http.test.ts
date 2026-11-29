import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpHttpServer, parseAllowedHosts, type McpHttpOptions } from "../dist/index.js";

let http: Server | undefined;
afterEach(async () => {
  await new Promise((resolve) => (http ? http.close(resolve) : resolve(undefined)));
  http = undefined;
});

async function listen(options: Partial<McpHttpOptions> = {}): Promise<string> {
  http = createMcpHttpServer({ createServer: () => new McpServer({ name: "t", version: "1" }), ...options });
  await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(http!.address() as AddressInfo).port}`;
}

const initialize = (url: string, headers: Record<string, string> = {}) =>
  fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } }),
  });

describe("createMcpHttpServer", () => {
  it("answers /healthz, 404 elsewhere, and 405 for anything but POST /mcp", async () => {
    const url = await listen();
    const health = await fetch(`${url}/healthz?probe=1`);
    expect([health.status, health.headers.get("content-type"), await health.text()]).toEqual([200, "text/plain", "ok"]);
    expect((await fetch(`${url}/other`)).status).toBe(404);
    const get = await fetch(`${url}/mcp`);
    expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
  });

  it("checks the Host header against the allow-list, ignoring the port", async () => {
    const url = await listen({ allowedHosts: ["127.0.0.1"] });
    expect((await initialize(url)).status).toBe(200);
    const other = await listen({ allowedHosts: ["mcp.internal"] });
    expect((await initialize(other)).status).toBe(403);
    expect((await fetch(`${other}/healthz`)).status).toBe(200);
  });

  it("answers with JSON by default and SSE when asked, with a new server per request", async () => {
    let created = 0;
    const url = await listen({ createServer: () => (created++, new McpServer({ name: "t", version: "1" })) });
    const json = await initialize(url);
    expect(json.headers.get("content-type")).toMatch(/application\/json/);
    expect(await json.json()).toMatchObject({ id: 1, result: { serverInfo: { name: "t" } } });
    await initialize(url);
    expect(created).toBe(2);
    const sse = await listen({ enableJsonResponse: false });
    const res = await initialize(sse);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    expect(await res.text()).toContain('"serverInfo"');
  });

  it("answers 500 and logs a redacted error when a request throws", async () => {
    const logged: Array<[string, Record<string, unknown>]> = [];
    const url = await listen({
      createServer: () => {
        throw new Error("boom with secret-token");
      },
      log: (msg, fields) => logged.push([msg, fields]),
      redact: (text) => text.split("secret-token").join("[redacted]"),
    });
    expect((await initialize(url)).status).toBe(500);
    expect(logged).toEqual([["request failed", { error: "Error: boom with [redacted]" }]]);
  });
});

describe("parseAllowedHosts", () => {
  it("splits a comma-separated list, and treats empty or unset as any", () => {
    expect(parseAllowedHosts(" a.example , b.example,, ")).toEqual(["a.example", "b.example"]);
    expect(parseAllowedHosts("")).toEqual([]);
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });
});
