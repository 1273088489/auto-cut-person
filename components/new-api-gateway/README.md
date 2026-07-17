# New API Gateway

This component describes a local, isolated deployment of a reviewed New API
release and the smallest Agnes protocol adapter. New API source is intentionally
not vendored here; the image is pinned by `NEW_API_IMAGE` in
[`docker-compose.yml`](docker-compose.yml). The gateway is reachable only on a
loopback port from the host and is not joined to the product application's
network.

## Local deployment

```sh
cp .env.example .env
# Replace only local placeholders; never commit .env.
# --quiet validates the file without rendering secrets to the terminal/log.
docker compose --env-file .env config --quiet
docker compose --env-file .env up -d new-api
```

The compose file uses a private bridge network, a named database volume, and
loopback-only port publishing. Channel records are created in New API's admin
surface from [`config/agnes-channels.yaml`](config/agnes-channels.yaml). The
file is a declarative review artifact, not a secret store.

## Channel compatibility

* `agnes-llm` uses the OpenAI-compatible `/v1/chat/completions` contract.
* `agnes-image` uses `/v1/images/generations`; Agnes' `response_format` is kept
  under `extra_body`, as required by its custom channel.
* `agnes-video` is intentionally custom and is handled by
  [`src/agnes_contract.py`](src/agnes_contract.py).

The adapter submits `POST /v1/videos`, persists both `task_id` and
`video_id`, then polls `/agnesapi?video_id=<video_id>`. It maps provider states
`queued`, `in_progress`, `completed`, and `failed` to internal states
`queued`, `running`, `succeeded`, and `failed`. A completed response exposes a
result URL for the media worker to download immediately; this component never
fetches arbitrary provider URLs.

Run the replay tests without network access:

```sh
python3 -m unittest discover -s tests -v
```

Primary owner: `backend-architect`; see the full responsibility split in
`../../docs/agent-work-matrix.md`.
