# syntax=docker/dockerfile:1
# Image both containers of a sandbox Job run (apps/mcp-sandbox-runner/src/job.ts builds the Job):
#   prepare  curl (the fleet repo's archive from codeload.github.com, through the egress proxy), tar,
#            gzip, pnpm (install with --ignore-scripts), base64, patch, diff, timeout
#   test     pnpm test (node --test), node for the result line, timeout
# It holds no application code. The untrusted code is the repository it fetches at run time.
#
# Build from the repo root:  docker build -f apps/sandbox-image/Dockerfile .
# (scripts/local/build-push.sh sandbox-image does this; it is recorded as SANDBOX_IMAGE_IMAGE.)

ARG PNPM_VERSION=12.17.0
ARG NODE_IMAGE=node:24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9

# ---------- pnpm: the repo's version (package.json packageManager), as its native binary ----------
# Taken straight from the registry tarball and checked against the integrity npm publishes, so
# there is no npm install, no lifecycle script, and no corepack or JavaScript shim that could fetch
# another pnpm at run time. Update both integrity values together with PNPM_VERSION
# (npm view @pnpm/exe.linux-x64@<version> dist.integrity, and the same for linux-arm64).
FROM ${NODE_IMAGE} AS pnpm
ARG TARGETARCH
ARG PNPM_VERSION
ARG PNPM_INTEGRITY_X64=sha512-vQAusDzMofc/Ee4KOUYjE6FWeHOlMGQyvhR7W39QSamVeJWS16co/n+bhjdjwjI3UFh8IWOpamvTS+b4lvQUog==
ARG PNPM_INTEGRITY_ARM64=sha512-Cj2nIzWTVm6ZuhQHqL9SiJ11scBnEGxJyNg7tYQPzh9fVF5UVRkv+LbyfwdftnAtJerK/7HDpK/55WeQqp8OkA==
WORKDIR /pnpm
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=x64;   integrity="$PNPM_INTEGRITY_X64" ;; \
      arm64) arch=arm64; integrity="$PNPM_INTEGRITY_ARM64" ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    url="https://registry.npmjs.org/@pnpm/exe.linux-${arch}/-/exe.linux-${arch}-${PNPM_VERSION}.tgz"; \
    URL="$url" INTEGRITY="$integrity" node -e ' \
      const { createHash } = require("node:crypto"); \
      const { writeFileSync } = require("node:fs"); \
      (async () => { \
        const res = await fetch(process.env.URL); \
        if (!res.ok) throw new Error(`download failed: ${res.status}`); \
        const body = Buffer.from(await res.arrayBuffer()); \
        const got = "sha512-" + createHash("sha512").update(body).digest("base64"); \
        if (got !== process.env.INTEGRITY) throw new Error(`integrity mismatch: ${got}`); \
        writeFileSync("pnpm.tgz", body); \
      })().catch((e) => { console.error(e.message); process.exit(1); });'; \
    tar -xzf pnpm.tgz package/pnpm; \
    install -m 0755 package/pnpm /pnpm/pnpm; \
    [ "$(/pnpm/pnpm --version)" = "$PNPM_VERSION" ]

# ---------- runtime ----------
FROM ${NODE_IMAGE}
ARG PNPM_VERSION
# curl and ca-certificates fetch the archive; patch applies the fix. tar, gzip, diffutils and
# coreutils (base64, timeout) are already in the base image and listed so the image states them.
# Nothing else that installs or switches package managers stays: no corepack, no yarn.
# /etc/sandbox/npmrc is pnpm's user and global config in the Job (npm_config_userconfig and
# globalconfig): empty and read-only, so no config comes from anywhere the run can write.
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl patch tar gzip diffutils coreutils; \
    rm -rf /var/lib/apt/lists/*; \
    npm uninstall -g corepack >/dev/null 2>&1 || true; \
    rm -rf /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/corepack \
           /usr/local/bin/pnpm /usr/local/bin/pnpx; \
    mkdir -p /work; chown 1000:1000 /work; \
    mkdir -p /etc/sandbox; : > /etc/sandbox/npmrc; chmod 0444 /etc/sandbox/npmrc
COPY --from=pnpm /pnpm/pnpm /usr/local/bin/pnpm
# Defaults the Job also sets: never switch to the pnpm a packageManager field names, no update check.
ENV npm_config_manage_package_manager_versions=false \
    npm_config_update_notifier=false \
    COREPACK_ENABLE_STRICT=0
RUN set -eu; \
    for tool in corepack yarn yarnpkg pnpx; do if command -v "$tool"; then echo "$tool is still installed" >&2; exit 1; fi; done; \
    for tool in sh node pnpm curl tar gzip patch diff base64 timeout; do command -v "$tool" >/dev/null; done; \
    [ -f /etc/sandbox/npmrc ]; [ ! -s /etc/sandbox/npmrc ]; \
    [ "$(pnpm --version)" = "$PNPM_VERSION" ]; \
    [ "$(readlink -f "$(command -v pnpm)")" = /usr/local/bin/pnpm ]
USER 1000:1000
WORKDIR /work
