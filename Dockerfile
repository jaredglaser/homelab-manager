# Dockerfile for homelab-manager
# Multi-stage build: deps (dev), base (worker/cleanup), production (web)

# Must match .bun-version; scripts/__tests__/bun-version.test.ts fails CI on drift.
ARG BUN_VERSION=1.4.4

# Dependencies only - used for dev containers (source mounted via volume)
FROM oven/bun:${BUN_VERSION} AS deps
# Global ARGs do not carry into stages; re-declared for the cache mount id below.
ARG BUN_VERSION
WORKDIR /app
COPY package.json bun.lock ./
# --ignore-scripts skips cpu-features' install script (node-gyp rebuild),
# which would fail because oven/bun ships no node binary. cpu-features is an
# optional dep of ssh2 (the ZFS collector's SSH client). ssh2 uses a JS fallback.
RUN --mount=type=cache,target=/root/.bun/install/cache,id=bun-${BUN_VERSION} \
    bun install --frozen-lockfile --ignore-scripts
# Published images are copies: MIT/BSD/ISC require their copyright and license
# notices to survive into the distribution, so generate them from the same
# node_modules that ships (bunx pinned for a stable layer cache).
RUN bunx license-checker-rseidelsohn@5.0.1 --plainVertical --out THIRD-PARTY-NOTICES.txt && \
    test -s THIRD-PARTY-NOTICES.txt
EXPOSE 3000

# Source stage - includes source code (worker/cleanup in production)
FROM deps AS base
COPY . .
# The worker reads this at runtime and the web inlines it at build, so a stage without it flags every host on a `main` dashboard as out of date.
ARG VITE_AGENT_IMAGE_TAG=latest
ENV VITE_AGENT_IMAGE_TAG=${VITE_AGENT_IMAGE_TAG}

# Production stage - builds the web app for serving
FROM base AS production

ENV NODE_ENV=production

# git is needed at runtime for git-upload-pack and git-receive-pack (Git HTTP smart protocol)
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*

# The release tag whose guide the app links to. Any other value links to main's guide.
ARG VITE_GUIDE_REF=main
RUN bun run build

CMD ["bun", ".output/server/index.mjs"]
