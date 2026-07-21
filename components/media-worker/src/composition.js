import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { AgnesVideoProvider } from "./agnes-video-provider.js";
import { DeepSeekProvider } from "./deepseek-provider.js";
import { ProviderRegistry } from "./provider-registry.js";
import { HttpControlPlaneTaskLeasePort } from "./control-plane-http.js";
import { DurableWebhookInbox } from "./durable-store.js";
import { DurableMediaRuntime } from "./runtime.js";
import { S3CompatibleHttpClient } from "./s3-http-client.js";
import { FfmpegMediaValidator, GatewayHttpTransport, S3PrivateObjectStore, SafeHttpDownloader } from "./transports.js";
import { MediaWorker } from "./worker.js";

export async function createProductionRuntime({ environment = process.env, store, factories = {} } = {}) {
  if (!store) throw new TypeError("store is required");
  const workerId = required(environment.WORKER_ID, "WORKER_ID");
  const gatewayToken = fileSecret(environment.WORKER_GATEWAY_TOKEN_FILE, "WORKER_GATEWAY_TOKEN_FILE");
  const controlPlaneToken = fileSecret(environment.CONTROL_PLANE_SERVICE_TOKEN_FILE, "CONTROL_PLANE_SERVICE_TOKEN_FILE");
  const webhookSecret = fileSecret(environment.AGNES_WEBHOOK_SECRET_FILE, "AGNES_WEBHOOK_SECRET_FILE");
  const objectAccessKey = fileSecret(environment.OBJECT_STORE_ACCESS_KEY_FILE, "OBJECT_STORE_ACCESS_KEY_FILE");
  const objectSecretKey = fileSecret(environment.OBJECT_STORE_SECRET_KEY_FILE, "OBJECT_STORE_SECRET_KEY_FILE");

  const gateway = construct(factories.gateway, GatewayHttpTransport, {
    baseUrl: required(environment.GATEWAY_BASE_URL, "GATEWAY_BASE_URL"),
    bearerToken: gatewayToken,
    timeoutMs: integer(environment.GATEWAY_TIMEOUT_MS ?? "15000", "GATEWAY_TIMEOUT_MS", 120_000),
    allowInsecureHttp: boolean(environment.ALLOW_INTERNAL_HTTP)
  });
  const provider = construct(factories.provider, AgnesVideoProvider, { transport: gateway, webhookSecret });
  const deepseekProvider = construct(factories.deepseekProvider, DeepSeekProvider, { transport: gateway });
  const providerRegistry = construct(factories.providerRegistry, ProviderRegistry, { providers: [
    { provider: "agnes", models: ["agnes-video-v2.0"], kinds: ["video"], adapter: provider },
    { provider: "deepseek", models: ["deepseek-v4-flash"], kinds: ["llm"], adapter: deepseekProvider }
  ] });
  const ffmpegPath = environment.FFMPEG_PATH ?? "/opt/media-tools/ffmpeg/btbn-n8.1.2-22-g94138f6973-20260717-linux-x64-gpl/bin/ffmpeg";
  const ffprobePath = environment.FFPROBE_PATH ?? "/opt/media-tools/ffmpeg/btbn-n8.1.2-22-g94138f6973-20260717-linux-x64-gpl/bin/ffprobe";
  const mediaValidator = construct(factories.mediaValidator, FfmpegMediaValidator, {
    ffprobePath,
    ffmpegPath
  });
  const downloader = construct(factories.downloader, SafeHttpDownloader, {
    proxyUrl: environment.HTTPS_PROXY ?? environment.https_proxy ?? null,
    timeoutMs: integer(environment.DOWNLOAD_TIMEOUT_MS ?? "30000", "DOWNLOAD_TIMEOUT_MS", 120_000),
    idleTimeoutMs: integer(environment.DOWNLOAD_IDLE_TIMEOUT_MS ?? "10000", "DOWNLOAD_IDLE_TIMEOUT_MS", 120_000),
    maxBytes: integer(environment.OUTPUT_MAX_BYTES ?? String(256 * 1024 * 1024), "OUTPUT_MAX_BYTES", 1024 * 1024 * 1024),
    mediaValidator: (body, mime, context) => mediaValidator.validate(body, mime, context)
  });
  const s3Client = construct(factories.s3Client, S3CompatibleHttpClient, {
    endpoint: required(environment.OBJECT_STORE_ENDPOINT, "OBJECT_STORE_ENDPOINT"),
    accessKey: objectAccessKey,
    secretKey: objectSecretKey,
    region: environment.OBJECT_STORE_REGION ?? "us-east-1",
    timeoutMs: integer(environment.OBJECT_STORE_TIMEOUT_MS ?? "30000", "OBJECT_STORE_TIMEOUT_MS", 120_000),
    allowInsecureHttp: boolean(environment.ALLOW_INTERNAL_HTTP)
  });
  const objectStore = construct(factories.objectStore, S3PrivateObjectStore, {
    client: s3Client,
    bucket: required(environment.OBJECT_BUCKET, "OBJECT_BUCKET"),
    receipts: store
  });
  const controlPlaneTasks = construct(factories.controlPlaneTasks, HttpControlPlaneTaskLeasePort, {
    baseUrl: required(environment.CONTROL_PLANE_BASE_URL, "CONTROL_PLANE_BASE_URL"),
    bearerToken: controlPlaneToken,
    workspaceId: environment.CONTROL_PLANE_WORKSPACE_ID?.trim() || null,
    workerId,
    timeoutMs: integer(environment.CONTROL_PLANE_TIMEOUT_MS ?? "10000", "CONTROL_PLANE_TIMEOUT_MS", 60_000),
    allowInsecureHttp: boolean(environment.ALLOW_INTERNAL_HTTP)
  });
  const worker = construct(factories.worker, MediaWorker, {
    provider,
    providerRegistry,
    providerId: "agnes",
    jobs: store,
    queue: store,
    webhookInbox: new DurableWebhookInbox(store),
    downloader,
    objectStore,
    output: {
      maxBytes: integer(environment.OUTPUT_MAX_BYTES ?? String(256 * 1024 * 1024), "OUTPUT_MAX_BYTES", 1024 * 1024 * 1024),
      requireMediaValidation: true,
      mediaValidator: (body, mime, context) => mediaValidator.validate(body, mime, context)
    }
  });
  const dependencies = new HttpDependencyMonitor({
    urls: [
      new URL("/health/ready", required(environment.GATEWAY_BASE_URL, "GATEWAY_BASE_URL")).toString(),
      new URL("/readyz", required(environment.CONTROL_PLANE_BASE_URL, "CONTROL_PLANE_BASE_URL")).toString(),
      new URL("/minio/health/ready", required(environment.OBJECT_STORE_ENDPOINT, "OBJECT_STORE_ENDPOINT")).toString()
    ],
    intervalMs: integer(environment.DEPENDENCY_PROBE_INTERVAL_MS ?? "2000", "DEPENDENCY_PROBE_INTERVAL_MS", 60_000),
    timeoutMs: integer(environment.DEPENDENCY_PROBE_TIMEOUT_MS ?? "2000", "DEPENDENCY_PROBE_TIMEOUT_MS", 30_000),
    fetchImpl: factories.fetchImpl ?? globalThis.fetch,
    checks: [
      () => executableReady(ffmpegPath),
      () => executableReady(ffprobePath)
    ]
  });
  const runtime = construct(factories.runtime, DurableMediaRuntime, {
    queue: store,
    worker,
    controlPlaneTasks,
    providerReady: () => dependencies.ready,
    workerId,
    owner: workerId,
    leaseMs: integer(environment.WORKER_QUEUE_LEASE_MS ?? "30000", "WORKER_QUEUE_LEASE_MS", 3_600_000),
    idleMs: integer(environment.WORKER_IDLE_MS ?? "250", "WORKER_IDLE_MS", 60_000),
    shutdownTimeoutMs: integer(environment.SHUTDOWN_TIMEOUT_MS ?? "10000", "SHUTDOWN_TIMEOUT_MS", 60_000),
    taskRuntime: {
      leaseSeconds: integer(environment.CONTROL_PLANE_LEASE_SECONDS ?? "60", "CONTROL_PLANE_LEASE_SECONDS", 3600),
      idleMs: integer(environment.WORKER_IDLE_MS ?? "250", "WORKER_IDLE_MS", 60_000),
      shutdownTimeoutMs: integer(environment.SHUTDOWN_TIMEOUT_MS ?? "10000", "SHUTDOWN_TIMEOUT_MS", 60_000)
    }
  });
  return new MonitoredRuntime(runtime, dependencies);
}

class MonitoredRuntime {
  constructor(runtime, dependencies) {
    this.runtime = runtime;
    this.dependencies = dependencies;
  }
  start() {
    this.dependencies.start();
    return this.runtime.start();
  }
  async stop() {
    this.dependencies.stop();
    await this.runtime.stop();
  }
  status() {
    return this.runtime.status();
  }
}

class HttpDependencyMonitor {
  constructor({ urls, intervalMs, timeoutMs, fetchImpl, checks = [] }) {
    this.urls = urls;
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.checks = checks;
    this.ready = false;
    this.timer = null;
    this.stopped = true;
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.#check();
  }
  stop() {
    this.stopped = true;
    this.ready = false;
    clearTimeout(this.timer);
  }
  async #check() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    timeout.unref?.();
    try {
      const [responses, checks] = await Promise.all([
        Promise.all(this.urls.map((url) => this.fetchImpl(url, { method: "GET", redirect: "error", signal: controller.signal }))),
        Promise.all(this.checks.map((check) => check()))
      ]);
      this.ready = responses.every((response) => response.ok) && checks.every((ready) => ready === true);
    } catch {
      this.ready = false;
    } finally {
      clearTimeout(timeout);
      if (!this.stopped) {
        this.timer = setTimeout(() => this.#check(), this.intervalMs);
        this.timer.unref?.();
      }
    }
  }
}

async function executableReady(path) {
  return await new Promise((resolve) => {
    const child = spawn(path, ["-version"], { stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    timer.unref?.();
    child.once("error", () => { clearTimeout(timer); resolve(false); });
    child.once("exit", (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}

function construct(factory, Default, options) {
  return factory ? factory(options) : new Default(options);
}

function fileSecret(path, name) {
  const value = readFileSync(required(path, name), "utf8").trim();
  if (!value) throw new TypeError(`${name} is empty`);
  return value;
}

function required(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${name} is required`);
  return value.trim();
}

function integer(value, name, maximum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > maximum) throw new TypeError(`${name} is invalid`);
  return number;
}

function boolean(value) {
  return value === "1" || value === "true";
}
