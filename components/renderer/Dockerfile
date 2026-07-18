FROM node:22.17.0-bookworm-slim@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0 AS toolchain

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl tar xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/renderer
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run toolchain:install \
    && npm run verify:toolchain \
    && npm run verify:supply-chain \
    && npm cache clean --force

FROM node:22.17.0-bookworm-slim@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0

LABEL org.opencontainers.image.title="AUTO-cut Renderer" \
      org.opencontainers.image.licenses="GPL-3.0-or-later" \
      org.opencontainers.image.source="https://auto-cut.invalid/renderer"

RUN groupadd --gid 10001 renderer \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin renderer \
    && mkdir /work \
    && chown 10001:10001 /work
COPY --from=toolchain --chown=10001:10001 /opt/renderer /opt/renderer

ENV HOME=/tmp \
    NODE_ENV=production
WORKDIR /work
VOLUME ["/work"]
USER 10001:10001
HEALTHCHECK --interval=5m --timeout=10s --start-period=30s --retries=3 \
  CMD ["node", "/opt/renderer/scripts/container-healthcheck.js"]
ENTRYPOINT ["node", "/opt/renderer/src/cli.js"]
