# syntax=docker/dockerfile:1.7
FROM scratch AS renderer_toolchain_archive

FROM node:22.17.0-bookworm-slim@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0 AS toolchain

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl tar xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/renderer
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
ARG RENDERER_TOOLCHAIN_TIMEOUT_MS=600000
RUN --mount=type=bind,from=renderer_toolchain_archive,target=/run/toolchain,readonly \
    if [ -f /run/toolchain/ffmpeg-n8.1.2-22-g94138f6973-linux64-gpl-8.1.tar.xz ]; then \
      export RENDERER_TOOLCHAIN_ARCHIVE=/run/toolchain/ffmpeg-n8.1.2-22-g94138f6973-linux64-gpl-8.1.tar.xz; \
    fi; \
    export RENDERER_TOOLCHAIN_TIMEOUT_MS; \
    npm run toolchain:install \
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
