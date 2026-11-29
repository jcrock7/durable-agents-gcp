# syntax=docker/dockerfile:1
# osv MCP server image.
# Build from the repo root:  docker build -f apps/mcp-osv/Dockerfile .
# (scripts/local/build-push.sh mcp-osv does this.)

ARG NODE_IMAGE=node:24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9

# ---------- build: install, compile, then copy only production files ----------
FROM ${NODE_IMAGE} AS build
ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store pnpm fetch --store-dir /pnpm-store

COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm install --offline --frozen-lockfile --store-dir /pnpm-store
RUN pnpm exec tsc -b apps/mcp-osv
RUN --mount=type=cache,id=pnpm-store,target=/pnpm-store \
    pnpm --filter @agents/mcp-osv deploy --prod --legacy --store-dir /pnpm-store /out

# ---------- runtime: production dependencies and compiled code, as a non-root user ----------
FROM ${NODE_IMAGE}
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build /out /app
# Recorded responses for fixture mode (OSV_FIXTURES_DIR=/app/fixtures), which only the evals turn on.
COPY --from=build /repo/agents/technology/cve-remediator/evals/fixtures /app/fixtures
USER 1000:1000
EXPOSE 8080
CMD ["node", "dist/main.js"]
