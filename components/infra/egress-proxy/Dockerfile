FROM python:3.12.10-alpine3.21

RUN addgroup -S -g 65532 autocut \
    && adduser -S -D -H -u 65532 -G autocut autocut

WORKDIR /opt/egress
COPY proxy.py /opt/egress/proxy.py

USER 65532:65532
EXPOSE 3128
ENTRYPOINT ["python3", "/opt/egress/proxy.py"]
