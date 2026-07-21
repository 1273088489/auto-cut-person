import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";
import {
  AgnesVideoProvider,
  FfmpegMediaValidator,
  GatewayHttpTransport,
  MediaWorker,
  S3CompatibleHttpClient,
  S3PrivateObjectStore,
  SafeHttpDownloader
} from "../src/index.js";

test("Gateway transport uses only the authenticated versioned video endpoints", async () => {
  const calls = [];
  const transport = new GatewayHttpTransport({
    baseUrl: "https://gateway.invalid",
    bearerToken: "synthetic-worker-token",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ status: "queued", task_id: "task-1", video_id: "video/1" }), {
        status: options.method === "POST" ? 202 : 200,
        headers: { "Content-Type": "application/json" }
      });
    }
  });
  const provider = new AgnesVideoProvider({ transport, webhookSecret: "synthetic-webhook-secret" });
  const reference = await provider.submit({ kind: "video", request_id: "request-1", idempotency_key: "idempotency-1", model: "agnes-video-v2.0", prompt: "fixture", duration_seconds: 5 });
  await provider.status(reference);
  assert.equal(calls[0].url, "https://gateway.invalid/internal/v1/videos");
  assert.equal(calls[0].options.headers["Idempotency-Key"], "idempotency-1");
  assert.equal(calls[0].options.headers.Authorization, "Bearer synthetic-worker-token");
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(Object.hasOwn(JSON.parse(calls[0].options.body), "signal"), false);
  assert.equal(calls[1].url, "https://gateway.invalid/internal/v1/videos/video%2F1");
});

test("Gateway errors are normalized without returning its body", async () => {
  const canary = ["SENSITIVE_", "CANARY"].join("");
  const transport = new GatewayHttpTransport({
    baseUrl: "https://gateway.invalid",
    bearerToken: "synthetic-worker-token",
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: `token=${canary}`, raw: { password: canary } } }), { status: 503 })
  });
  await assert.rejects(transport.poll("/agnesapi?video_id=video-1"), (error) => {
    assert.equal(error.code, "PROVIDER_UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(error.toContract()), new RegExp(canary));
    return true;
  });
});

test("Gateway request and response bodies are bounded", async () => {
  const transport = new GatewayHttpTransport({
    baseUrl: "https://gateway.invalid",
    bearerToken: "synthetic-worker-token",
    fetchImpl: async () => new Response(JSON.stringify({ value: "x".repeat(1024 * 1024) }), { status: 200 })
  });
  await assert.rejects(transport.submit({ request_id: "request-1", idempotency_key: "idempotency-1", model: "agnes-video-v2.0", prompt: "x".repeat(16_385), num_frames: 120, frame_rate: 24, extra_body: {}, metadata: { seconds: 5 } }), { code: "INVALID_REQUEST" });
  await assert.rejects(transport.poll("/agnesapi?video_id=video-1"), { code: "OUTPUT_VALIDATION_FAILED" });
});

test("safe downloader rejects mixed DNS, redirect rebinding, length and fake media", async () => {
  const responses = [];
  const requestImpl = async () => responses.shift();
  const mixed = new SafeHttpDownloader({ resolver: async () => [{ address: "93.184.216.34" }, { address: "169.254.169.254" }], requestImpl });
  await assert.rejects(mixed.download("https://media.invalid/video.mp4"), { code: "OUTPUT_VALIDATION_FAILED" });

  const resolutions = new Map([["one.invalid", ["93.184.216.34"]], ["two.invalid", ["127.0.0.1"]]]);
  const rebound = new SafeHttpDownloader({
    resolver: async (host) => resolutions.get(host).map((address) => ({ address })),
    requestImpl: async () => Object.assign(Readable.from([]), { statusCode: 302, headers: { location: "https://two.invalid/result.mp4" } })
  });
  await assert.rejects(rebound.download("https://one.invalid/video.mp4"), { code: "OUTPUT_VALIDATION_FAILED" });

  const tooLarge = new SafeHttpDownloader({
    resolver: async () => [{ address: "93.184.216.34" }],
    requestImpl: async () => Object.assign(Readable.from([]), { statusCode: 200, headers: { "content-type": "video/mp4", "content-length": "101" } })
  });
  await assert.rejects(tooLarge.download("https://media.invalid/video.mp4", { maxBytes: 100 }), { code: "OUTPUT_VALIDATION_FAILED" });

  const truncated = new SafeHttpDownloader({
    resolver: async () => [{ address: "93.184.216.34" }],
    requestImpl: async () => Object.assign(Readable.from([Buffer.from("short")]), { statusCode: 200, headers: { "content-type": "video/mp4", "content-length": "99" } })
  });
  await assert.rejects(truncated.download("https://media.invalid/video.mp4"), { code: "OUTPUT_VALIDATION_FAILED" });

  const fake = new SafeHttpDownloader({
    resolver: async () => [{ address: "93.184.216.34" }],
    requestImpl: async () => Object.assign(Readable.from([Buffer.from("not-a-video")]), { statusCode: 200, headers: { "content-type": "video/mp4" } })
  });
  await assert.rejects(fake.download("https://media.invalid/video.mp4", { requireMediaValidation: true }), { code: "OUTPUT_VALIDATION_FAILED" });
});

test("safe downloader accepts only a credential-free HTTP controlled egress proxy", () => {
  assert.throws(() => new SafeHttpDownloader({ proxyUrl: "https://egress-proxy:3128" }), /credential-free HTTP origin/);
  assert.throws(() => new SafeHttpDownloader({ proxyUrl: "http://user:pass@egress-proxy:3128" }), /credential-free HTTP origin/);
  assert.throws(() => new SafeHttpDownloader({ proxyUrl: "http://egress-proxy:3128/path" }), /credential-free HTTP origin/);
  assert.doesNotThrow(() => new SafeHttpDownloader({ proxyUrl: "http://egress-proxy:3128" }));
});

test("safe downloader builds a CONNECT and reuses its TLS socket without direct fallback", async () => {
  const calls = { connect: [], tls: [], tunnel: [] };
  const tunnelSocket = new EventEmitter();
  tunnelSocket.destroy = () => {};
  const tlsSocket = new EventEmitter();
  tlsSocket.destroy = () => {};
  const request = () => {
    const value = new EventEmitter();
    value.end = () => {};
    value.destroy = () => {};
    return value;
  };
  const downloader = new SafeHttpDownloader({
    proxyUrl: "http://egress-proxy:3128",
    resolver: async () => [{ address: "93.184.216.34" }],
    httpRequestImpl: (options) => {
      calls.connect.push(options);
      const value = request();
      queueMicrotask(() => value.emit("connect", { statusCode: 200 }, tunnelSocket));
      return value;
    },
    tlsConnectImpl: (options) => {
      calls.tls.push(options);
      queueMicrotask(() => tlsSocket.emit("secureConnect"));
      return tlsSocket;
    },
    tunneledRequestImpl: (options, callback) => {
      calls.tunnel.push(options);
      const value = request();
      queueMicrotask(() => callback(Object.assign(Readable.from([Buffer.from("first-"), Buffer.from("second")]), {
        statusCode: 200, headers: { "content-type": "application/octet-stream" }
      })));
      return value;
    }
  });
  const result = await downloader.download("https://media.invalid/result", { contentType: "application/octet-stream" });
  assert.equal(result.body.toString(), "first-second");
  assert.equal(calls.connect[0].host, "egress-proxy");
  assert.equal(calls.connect[0].path, "media.invalid:443");
  assert.equal(calls.tls[0].socket, tunnelSocket);
  assert.equal(calls.tls[0].servername, "media.invalid");
  assert.equal(calls.tunnel[0].agent.createConnection(), tlsSocket);
  assert.equal(calls.tunnel[0].protocol, "http:");
  assert.equal(calls.tunnel[0].hostname, "media.invalid");
  assert.equal(calls.tunnel[0].headers.Host, "media.invalid:443");
});

test("shared address policy rejects reserved IPv4/IPv6 literals and unsafe HTTP gateway origins", async () => {
  for (const url of [
    "https://192.88.99.1/result.mp4", "https://198.51.100.1/result.mp4", "https://203.0.113.1/result.mp4",
    "https://240.0.0.1/result.mp4", "https://[2001:db8::1]/result.mp4", "https://[2001:2::1]/result.mp4",
    "https://[2001:10::1]/result.mp4", "https://[2002::1]/result.mp4", "https://[3fff::1]/result.mp4", "https://[ff02::1]/result.mp4"
  ]) await assert.rejects(new SafeHttpDownloader({ resolver: async () => [] }).download(url), { code: "OUTPUT_VALIDATION_FAILED" });
  assert.throws(() => new GatewayHttpTransport({ baseUrl: "http://public.example/path", allowInsecureHttp: true, bearerToken: "synthetic" }), /credential-free origin/);
  assert.throws(() => new GatewayHttpTransport({ baseUrl: "http://user:pass@127.0.0.1", allowInsecureHttp: true, bearerToken: "synthetic" }), /credential-free origin/);
  assert.doesNotThrow(() => new GatewayHttpTransport({ baseUrl: "http://127.0.0.1", allowInsecureHttp: true, bearerToken: "synthetic" }));
});

test("ffprobe validator requires metadata and a complete decode", async () => {
  const commands = [];
  const validator = new FfmpegMediaValidator({
    runner: async (command) => {
      commands.push(command);
    return command === "ffprobe" ? JSON.stringify({ streams: [{ codec_type: "video", width: 1080, height: 1920, codec_name: "h264" }], format: { duration: "5", format_name: "mov,mp4,m4a,3gp,3g2,mj2" } }) : "";
    }
  });
  const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftyp"), Buffer.from("isomfixture")]);
  assert.deepEqual(await validator.validate(mp4, "video/mp4"), { width: 1080, height: 1920, codec: "h264", format: "mov,mp4,m4a,3gp,3g2,mj2", duration_seconds: 5 });
  assert.deepEqual(commands, ["ffprobe", "ffmpeg"]);
});

test("strict webhook rejects stale and replayed nonces", async () => {
  const now = 1_750_000_000_000;
  const secret = "synthetic-webhook-secret";
  const provider = new AgnesVideoProvider({ transport: {}, webhookSecret: secret, clock: () => now });
  const body = Buffer.from(JSON.stringify({ event_id: "event-1", task_id: "task-1", video_id: "video-1", status: "completed" }));
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const headers = { "x-agnes-signature": signature, "x-agnes-timestamp": String(now / 1000), "x-agnes-nonce": "nonce-event-0001" };
  assert.equal((await provider.verifyWebhook(body, headers)).nonce, "nonce-event-0001");
  await assert.rejects(provider.verifyWebhook(body, headers), { code: "AUTHENTICATION_FAILED" });
  await assert.rejects(provider.verifyWebhook(body, { ...headers, "x-agnes-nonce": "nonce-event-0002", "x-agnes-timestamp": String(now / 1000 - 301) }), { code: "AUTHENTICATION_FAILED" });
});

test("invalid webhook payloads do not consume bounded nonce capacity", async () => {
  const now = 1_750_000_000_000;
  const secret = "synthetic-webhook-secret";
  const provider = new AgnesVideoProvider({ transport: {}, webhookSecret: secret, clock: () => now, maxNonceEntries: 1 });
  const headersFor = (body, nonce) => ({
    "x-agnes-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    "x-agnes-timestamp": String(now / 1000),
    "x-agnes-nonce": nonce
  });
  const invalid = Buffer.from("{");
  await assert.rejects(provider.verifyWebhook(invalid, headersFor(invalid, "nonce-capacity-1")), { code: "INVALID_REQUEST" });
  const valid = Buffer.from(JSON.stringify({ event_id: "event-1", task_id: "task-1", video_id: "video-1", status: "completed" }));
  assert.equal((await provider.verifyWebhook(valid, headersFor(valid, "nonce-capacity-1"))).eventId, "event-1");
  const second = Buffer.from(JSON.stringify({ event_id: "event-2", task_id: "task-2", video_id: "video-2", status: "completed" }));
  await assert.rejects(provider.verifyWebhook(second, headersFor(second, "nonce-capacity-2")), { code: "PROVIDER_UNAVAILABLE" });
});

test("MediaWorker defaults to fail-closed media validation", () => {
  const provider = { submit() {}, status() {}, result() {}, cancel() {}, verifyWebhook() {} };
  const worker = new MediaWorker({ provider, jobs: {}, queue: {}, webhookInbox: {}, downloader: {}, objectStore: {} });
  assert.equal(worker.output.requireMediaValidation, true);
});

test("S3-compatible client signs a bounded private object write without exposing credentials", async () => {
  let call;
  const client = new S3CompatibleHttpClient({
    endpoint: "http://minio:9000",
    accessKey: "synthetic-access-key",
    secretKey: "synthetic-secret-key",
    allowInsecureHttp: true,
    clock: () => new Date("2026-07-20T01:02:03.000Z"),
    fetchImpl: async (url, options) => {
      call = { url, options };
      return new Response("", { status: 200, headers: { ETag: '"synthetic-etag"' } });
    }
  });
  const result = await client.putObject({
    bucket: "private-results", key: "workspaces/workspace-1/provider-results/object 1",
    body: Buffer.from("synthetic bytes"), contentType: "video/mp4"
  });
  assert.equal(call.url, "http://minio:9000/private-results/workspaces/workspace-1/provider-results/object%201");
  assert.equal(call.options.redirect, "error");
  assert.match(call.options.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=synthetic-access-key\/20260720\/us-east-1\/s3\/aws4_request,/);
  assert.equal(call.options.headers.Authorization.includes("synthetic-secret-key"), false);
  assert.equal(call.url.includes("synthetic-access-key"), false);
  assert.deepEqual(result, { etag: '"synthetic-etag"' });
  assert.throws(() => new S3CompatibleHttpClient({ endpoint: "http://objects.example.com", accessKey: "a", secretKey: "b", allowInsecureHttp: true }), /credential-free origin/);
});

test("S3 adapter writes private objects and commits a durable receipt", async () => {
  let put;
  const receipts = new Map();
  const store = new S3PrivateObjectStore({
    bucket: "private-results",
    client: { async putObject(input) { put = input; } },
    receipts: {
      async getReceipt({ workspaceId, idempotencyKey }) { return receipts.get(`${workspaceId}:${idempotencyKey}`) ?? null; },
      async recordReceipt({ workspaceId, idempotencyKey, receipt }) { receipts.set(`${workspaceId}:${idempotencyKey}`, receipt); return receipt; }
    },
    idFactory: () => "fixture-asset"
  });
  const canary = ["SENSITIVE_", "CANARY"].join("");
  await assert.rejects(store.putPrivate({
    workspaceId: "workspace-1", idempotencyKey: "provider-result:job-canary", jobId: "job-canary",
    body: Buffer.from("fixture"), contentType: "video/mp4", metadata: { password: canary }
  }), { code: "OUTPUT_VALIDATION_FAILED" });
  assert.equal(put, undefined);
  const receipt = await store.putPrivate({ workspaceId: "workspace-1", idempotencyKey: "provider-result:job-1", jobId: "job-1", body: Buffer.from("fixture"), contentType: "video/mp4", metadata: { validation: "ffprobe+decode", probe: { width: 64, height: 64, codec: "h264", format: "mov,mp4" } } });
  assert.equal(put.acl, "private");
  assert.equal(put.bucket, "private-results");
  assert.equal(receipt.access, "private");
  assert.deepEqual(await store.getByIdempotencyKey({ workspaceId: "workspace-1", idempotencyKey: "provider-result:job-1" }), receipt);
});

test("network, media and object adapters fail before side effects for pre-aborted signals", async () => {
  const controller = new AbortController();
  controller.abort();
  let fetches = 0; let resolutions = 0; let puts = 0; let mediaRuns = 0;
  const gateway = new GatewayHttpTransport({
    baseUrl: "https://gateway.invalid", bearerToken: "synthetic",
    fetchImpl: async () => { fetches += 1; throw new Error("unexpected fetch"); }
  });
  await assert.rejects(gateway.poll("/agnesapi?video_id=video-1", { signal: controller.signal }), { code: "PROVIDER_UNAVAILABLE" });
  const downloader = new SafeHttpDownloader({ resolver: async () => { resolutions += 1; return [{ address: "93.184.216.34" }]; } });
  await assert.rejects(downloader.download("https://media.invalid/video.mp4", { signal: controller.signal }), { code: "PROVIDER_UNAVAILABLE" });
  const validator = new FfmpegMediaValidator({ runner: async () => { mediaRuns += 1; return ""; } });
  await assert.rejects(validator.validate(Buffer.alloc(16), "video/mp4", { signal: controller.signal }), { code: "PROVIDER_UNAVAILABLE" });
  const store = new S3PrivateObjectStore({ bucket: "private-results", client: { async putObject() { puts += 1; } } });
  await assert.rejects(store.putPrivate({ workspaceId: "workspace-1", idempotencyKey: "provider-result:job-1", body: Buffer.from("fixture"), contentType: "video/mp4", signal: controller.signal }), { code: "PROVIDER_UNAVAILABLE" });
  assert.deepEqual({ fetches, resolutions, mediaRuns, puts }, { fetches: 0, resolutions: 0, mediaRuns: 0, puts: 0 });
});
