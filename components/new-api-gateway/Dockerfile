FROM python:3.12-alpine3.20

RUN addgroup -S -g 65532 autocut \
    && adduser -S -D -H -u 65532 -G autocut autocut \
    && install -d -o autocut -g autocut /var/lib/auto-cut-gateway

WORKDIR /app
COPY src /app/src
COPY config /app/config
COPY fixtures /app/fixtures

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/src

ENTRYPOINT ["python3", "-m", "secret_entrypoint"]
CMD ["-m", "gateway_runtime"]
