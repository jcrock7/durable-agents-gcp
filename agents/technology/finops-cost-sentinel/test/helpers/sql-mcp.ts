// Test doubles for the finops MCP servers: a scratch Postgres database loaded with the seeded bill,
// and an McpConnection that serves platform/mcp/finops-*/tools.yaml the way MCP Toolbox does - each
// tool's statement run with its declared parameters as $1…$n, as the server's own role, one JSON
// text block per row, and SQL errors returned as tool errors.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { parseAllDocuments } from "yaml";
import type { McpCallResult, McpConnection, McpToolInfo } from "@agents/agent-kit";
import { generateBill, seedSql } from "../../dist/data/index.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
interface ToolDoc {
  kind: string;
  name: string;
  description?: string;
  parameters?: Array<{ name: string; type: string; description: string }>;
  statement?: string;
}
export const toolsOf = (server: string): ToolDoc[] =>
  parseAllDocuments(readFileSync(join(repo, "platform/mcp", server, "tools.yaml"), "utf8"))
    .map((d) => d.toJS() as ToolDoc)
    .filter((d) => d.kind === "tool");

const jsonType = (t: string) => (t === "integer" ? "integer" : t === "float" ? "number" : t);

export function sqlConnection(client: pg.Client, server: string): McpConnection {
  const tools = toolsOf(server);
  return {
    async listTools(): Promise<McpToolInfo[]> {
      return tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: {
          type: "object",
          properties: Object.fromEntries((t.parameters ?? []).map((p) => [p.name, { type: jsonType(p.type), description: p.description }])),
          required: (t.parameters ?? []).map((p) => p.name),
        },
      }));
    },
    async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
      const tool = tools.find((t) => t.name === name);
      if (!tool) return { isError: true, content: [{ type: "text", text: `tool ${name} not found` }] };
      try {
        const values = (tool.parameters ?? []).map((p) => args[p.name] ?? null);
        const result = await client.query(tool.statement!, values);
        return { content: result.rows.map((r) => ({ type: "text", text: JSON.stringify(r) })) };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
      }
    },
    async close() {},
  };
}

/** A scratch database with the seeded bill, and reader and writer connections to it. */
export async function scratchBill(url: string, name: string) {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  for (const role of ["finops_owner", "finops_reader", "finops_writer"]) {
    const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    if (exists.rowCount === 0) await admin.query(role === "finops_owner" ? `CREATE ROLE ${role} NOLOGIN` : `CREATE ROLE ${role} LOGIN PASSWORD 'test'`);
  }
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name} OWNER finops_owner`);
  const dbUrl = url.replace(/\/[^/]*$/, `/${name}`);
  const seeder = new pg.Client({ connectionString: dbUrl });
  await seeder.connect();
  await seeder.query(seedSql(generateBill()).replace(/^\\set .*$/m, ""));
  await seeder.end();
  const as = async (user: string) => {
    const u = new URL(dbUrl);
    u.username = user;
    u.password = "test";
    const c = new pg.Client({ connectionString: u.toString() });
    await c.connect();
    return c;
  };
  const reader = await as("finops_reader");
  const writer = await as("finops_writer");
  return {
    reader,
    writer,
    admin,
    dbUrl,
    connect: async (server: string) => sqlConnection(server === "finops-write" ? writer : reader, server),
    async close() {
      await reader.end();
      await writer.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}
