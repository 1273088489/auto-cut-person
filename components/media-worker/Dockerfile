FROM renderer_toolchain AS renderer-toolchain

FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001

WORKDIR /app/components/media-worker

COPY --chown=node:node components/media-worker/package.json components/media-worker/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --chown=node:node components/media-worker/src ./src
COPY --chown=node:node components/media-worker/migrations ./migrations
COPY --chown=node:node components/contracts/security/v1/sanitizer.mjs /app/components/contracts/security/v1/sanitizer.mjs
COPY --chown=node:node components/contracts/security/v1/sanitizer-policy.json /app/components/contracts/security/v1/sanitizer-policy.json
COPY --from=renderer-toolchain --chown=node:node /opt/renderer/.tools/ffmpeg /opt/media-tools/ffmpeg

USER node

EXPOSE 3001

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '3001') + '/healthz').then((response) => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
