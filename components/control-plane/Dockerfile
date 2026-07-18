FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app/components/control-plane

COPY --chown=node:node components/control-plane/package.json components/control-plane/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --chown=node:node components/control-plane/src ./src
COPY --chown=node:node components/control-plane/migrations ./migrations
COPY --chown=node:node components/contracts/security/v1/sanitizer.mjs /app/components/contracts/security/v1/sanitizer.mjs
COPY --chown=node:node components/contracts/security/v1/sanitizer-policy.json /app/components/contracts/security/v1/sanitizer-policy.json

USER node

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/healthz').then((response) => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
