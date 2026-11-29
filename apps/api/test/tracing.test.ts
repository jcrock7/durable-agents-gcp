// One server span per /api request when tracing is on; the handler runs inside it, so the
// Temporal client interceptor and fetch() calls become its children.
import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { traceRequests } from "../dist/tracing.js";

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

const app = Fastify();
traceRequests(app);
let activeInHandler: string | undefined;
app.get("/api/cases/:id", async (req) => {
  await new Promise((resolve) => setTimeout(resolve, 5)); // the context must survive an await
  activeInHandler = trace.getActiveSpan()?.spanContext().spanId;
  return { id: (req.params as { id: string }).id };
});
app.get("/api/broken", async () => {
  throw new Error("boom");
});
app.get("/healthz", async () => ({ ok: true }));

afterAll(async () => {
  await app.close();
  await provider.shutdown();
  trace.disable();
  context.disable();
  propagation.disable();
});

describe("traceRequests", () => {
  it("makes a server span named by route, active in the handler, continuing the caller's trace", async () => {
    const parent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const res = await app.inject({ method: "GET", url: "/api/cases/INV-1?tab=hold", headers: { traceparent: parent, "x-goog-authenticated-user-email": "me@example.com" } });
    expect(res.statusCode).toBe(200);
    const [span] = exporter.getFinishedSpans().filter((s) => s.name === "GET /api/cases/:id");
    expect(span?.spanContext().traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(span?.parentSpanId).toBe("b7ad6b7169203331");
    expect(activeInHandler).toBe(span?.spanContext().spanId);
    expect(span?.attributes).toMatchObject({ "http.route": "/api/cases/:id", "url.path": "/api/cases/INV-1", "http.response.status_code": 200 });
    // Neither the signed-in user nor the query string is recorded.
    expect(JSON.stringify(span?.attributes)).not.toMatch(/me@example|tab=hold/);
  });

  it("marks a 5xx as an error and leaves /healthz untraced", async () => {
    exporter.reset();
    expect((await app.inject({ url: "/api/broken" })).statusCode).toBe(500);
    await app.inject({ url: "/healthz" });
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual(["GET /api/broken"]);
    expect(spans[0]?.status.code).toBe(2);
  });
});
