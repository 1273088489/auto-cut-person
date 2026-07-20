FROM node:20-bookworm-slim AS build
WORKDIR /src/components/web-app
COPY components/web-app/package.json components/web-app/package-lock.json ./
RUN npm ci --ignore-scripts
COPY components/web-app/ ./
RUN npm run build

FROM node:20-bookworm-slim
RUN groupadd --gid 10001 web \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin web
WORKDIR /app
COPY --from=build /src/components/web-app/dist ./dist
COPY components/infra/web/server.mjs ./server.mjs
RUN chown -R 10001:10001 /app
USER 10001:10001
ENV PORT=4173
EXPOSE 4173
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"
ENTRYPOINT ["node", "server.mjs"]
