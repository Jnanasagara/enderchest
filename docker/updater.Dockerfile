FROM node:22-bookworm-slim AS dependencies

WORKDIR /app
COPY package.json package-lock.json ./
# Keep the application's locked S3 client and its dependency graph in the worker.
RUN node -e 'const fs = require("node:fs"); const pkg = require("./package.json"); const lock = require("./package-lock.json"); const dependencies = {"@aws-sdk/client-s3": pkg.dependencies["@aws-sdk/client-s3"]}; const root = {name: pkg.name, version: pkg.version, dependencies}; fs.writeFileSync("package.json", JSON.stringify(root)); lock.packages[""] = root; fs.writeFileSync("package-lock.json", JSON.stringify(lock));' \
    && npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends util-linux ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=dependencies /app/node_modules ./node_modules
COPY updater/ ./updater/
COPY scripts/bootstrap-*.mjs scripts/managed-operations.mjs ./scripts/
COPY docker/compose.managed.yml docker/Caddyfile ./docker/

ENV NODE_ENV=production
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s CMD ["node", "updater/main.mjs", "healthcheck"]
CMD ["node", "updater/main.mjs"]
