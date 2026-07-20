FROM node:20-bookworm-slim

RUN groupadd --gid 65532 autocut \
    && useradd --uid 65532 --gid 65532 --no-create-home --shell /usr/sbin/nologin autocut

WORKDIR /opt/synthetic-provider
COPY components/infra/synthetic-provider/server.mjs ./server.mjs
COPY components/web-app/public/fixtures/synthetic-preview.mp4 ./synthetic-preview.mp4

USER 65532:65532
EXPOSE 443
ENTRYPOINT ["node", "server.mjs"]
