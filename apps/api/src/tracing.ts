// One server span per /api request, the parent of whatever the handler does: starting or
// signalling a workflow (the Temporal client interceptor continues the trace into the worker),
// and calls to LiteLLM or the Kubernetes API. Only registered when tracing is on (main.ts).
// Static files and /healthz are not traced.
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Span, type Tracer } from "@opentelemetry/api";
import type { FastifyInstance, FastifyRequest } from "fastify";

const TRACED_PREFIX = "/api/";

/** Call before any route is registered: it wraps each /api route's handler as the route is added. */
export function traceRequests(app: FastifyInstance, tracer: Tracer = trace.getTracer("agents-api")): void {
  const spans = new WeakMap<FastifyRequest, Span>();

  app.addHook("onRoute", (route) => {
    if (!route.url.startsWith(TRACED_PREFIX)) return;
    const handler = route.handler;
    route.handler = function (this: unknown, req, reply) {
      const span = spans.get(req);
      return span ? context.with(trace.setSpan(context.active(), span), () => handler.call(this as never, req, reply)) : handler.call(this as never, req, reply);
    };
  });

  app.addHook("onRequest", async (req) => {
    const route = req.routeOptions.url;
    if (!route?.startsWith(TRACED_PREFIX)) return;
    // Continue a trace the caller started (traceparent), for example the load balancer's.
    const parent = propagation.extract(ROOT_CONTEXT, req.headers);
    const span = tracer.startSpan(
      `${req.method} ${route}`,
      {
        kind: SpanKind.SERVER,
        // Route and path only: never headers, the query string or the body (they can carry the signed-in user).
        attributes: { "http.request.method": req.method, "http.route": route, "url.path": req.url.split("?")[0] },
      },
      parent,
    );
    spans.set(req, span);
  });

  app.addHook("onResponse", async (req, reply) => {
    const span = spans.get(req);
    if (!span) return;
    span.setAttribute("http.response.status_code", reply.statusCode);
    if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
    spans.delete(req);
  });
}
