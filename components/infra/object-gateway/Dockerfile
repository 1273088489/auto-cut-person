FROM node:22.17.0-bookworm-slim@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0
WORKDIR /app
COPY --chown=node:node server.mjs ./server.mjs
COPY --chown=node:node cors.mjs ./cors.mjs
USER node
ENTRYPOINT ["node", "/app/server.mjs"]
