ARG BUN_IMAGE=docker.io/oven/bun:1.4.4

FROM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY packages/hooks/package.json packages/hooks/package.json
COPY packages/hooks-server/package.json packages/hooks-server/package.json
COPY packages/adapters/package.json packages/adapters/package.json
RUN bun install --frozen-lockfile --production --filter '@stateforge-labs/harness-hooks-server'

FROM ${BUN_IMAGE}
WORKDIR /app
ENV NODE_ENV=production \
    BUN_OPTIONS=--conditions=stateforge-source \
    PORT=8787 \
    HOOK_HOST=0.0.0.0 \
    HOOK_LOG_FILE=- \
    HOOK_INSTALL_DIR=/app/install
COPY --from=deps --chown=root:root /app/node_modules ./node_modules
COPY --from=deps --chown=root:root /app/packages/hooks-server/node_modules ./packages/hooks-server/node_modules
COPY --from=deps --chown=root:root /app/packages/hooks/node_modules ./packages/hooks/node_modules
COPY --chown=root:root package.json bunfig.toml ./
COPY --chown=root:root packages/hooks ./packages/hooks
COPY --chown=root:root packages/hooks-server/package.json ./packages/hooks-server/package.json
COPY --chown=root:root packages/hooks-server/src ./packages/hooks-server/src
# The install bundle (CI job build:install; images from main and from tags carry the same bundle). Build it before a local docker build:
#   BUN_OPTIONS=--conditions=stateforge-source bun packages/hooks-server/scripts/build-install.ts --out install-bundle
COPY --chown=root:root install-bundle /app/install
USER 1000:1000
EXPOSE 8787
CMD ["bun", "packages/hooks-server/src/server.ts"]
