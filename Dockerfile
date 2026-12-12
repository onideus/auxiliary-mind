# Stage 1: Build
FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Stage 2: Production
FROM node:22-slim

WORKDIR /app

RUN groupadd --system appgroup && useradd --system --gid appgroup appuser

# Apply Debian's published package updates at build time. The node:22-slim tag
# is rebuilt on its own schedule, so fixes that are already out for the base OS
# can be missing from it for weeks, and the image scan fails on any HIGH or
# CRITICAL finding that has a fix. Upgrading here means an uncached rebuild
# picks them up. Error-Mode=any makes the build fail if a package source cannot
# be fetched, instead of silently shipping the base packages unchanged.
RUN apt-get update -o APT::Update::Error-Mode=any && \
    DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends && \
    rm -rf /var/lib/apt/lists/*

COPY --chown=appuser:appgroup package.json package-lock.json ./

# Install production deps, then strip npm from the image. The runtime starts
# `node dist/server.js` and never invokes npm, so shipping npm only adds
# attack surface — every npm release bundles vulnerable transitive deps
# (brace-expansion, minimatch, tar, picomatch…) that vulnerability scanners flag even though
# nothing at runtime imports them.
RUN npm ci --omit=dev && \
    npm cache clean --force && \
    rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm \
           /usr/local/bin/npx \
           /usr/local/bin/corepack \
           /root/.npm

COPY --chown=appuser:appgroup --from=builder /app/dist ./dist
COPY --chown=appuser:appgroup src/db/migrations ./dist/db/migrations

RUN mkdir -p /app/data && \
    chown -R appuser:appgroup /app/data

ARG APP_VERSION
ENV APP_VERSION=${APP_VERSION}

USER appuser

EXPOSE 3100

CMD ["node", "dist/server.js"]
