import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  ControlPlaneTaskRuntime,
  createProductionRuntime,
  DurableQueueRuntime,
  DurableWorkerStore,
  HttpControlPlaneTaskLeasePort,
  evaluateHealthRequest
} from "../src/index.js";
import { runStandalone } from "../src/server.js";

test("production composition reads distinct secret files and wires the durable runtime", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "auto-cut-worker-composition-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secrets = {
    gateway: "synthetic-gateway-token",
    controlPlane: "synthetic-control-plane-token",
    webhook: "synthetic-webhook-secret",
    access: "synthetic-object-access",
    secret: "synthetic-object-secret"
  };
  for (const [name, value] of Object.entries(secrets)) await writeFile(join(directory, name), value, { mode: 0o600 });
  const captured = {};
  const factory = (name, value = {}) => (options) => { captured[name] = options; return value; };
  const runtime = { start() {}, stop() {}, status() { return {}; } };
  const store = {};
  const result = await createProductionRuntime({
    store,
    environment: {
      WORKER_ID: "worker-1",
      WORKER_GATEWAY_TOKEN_FILE: join(directory, "gateway"),
      CONTROL_PLANE_SERVICE_TOKEN_FILE: join(directory, "controlPlane"),
      AGNES_WEBHOOK_SECRET_FILE: join(directory, "webhook"),
      OBJECT_STORE_ACCESS_KEY_FILE: join(directory, "access"),
      OBJECT_STORE_SECRET_KEY_FILE: join(directory, "secret"),
      GATEWAY_BASE_URL: "http://gateway-adapter:8080",
      CONTROL_PLANE_BASE_URL: "http://control-plane:3000",
      OBJECT_STORE_ENDPOINT: "http://minio:9000",
      OBJECT_BUCKET: "private-results",
      ALLOW_INTERNAL_HTTP: "true"
    },
    factories: {
      gateway: factory("gateway", {}),
      provider: factory("provider", {}),
      deepseekProvider: factory("deepseekProvider", {}),
      providerRegistry: factory("providerRegistry", {}),
      mediaValidator: factory("mediaValidator", { validate() {} }),
      downloader: factory("downloader", {}),
      s3Client: factory("s3Client", {}),
      objectStore: factory("objectStore", {}),
      controlPlaneTasks: factory("controlPlaneTasks", {}),
      worker: factory("worker", {}),
      runtime: factory("runtime", runtime)
    }
  });
  assert.equal(typeof result.start, "function");
  assert.equal(captured.gateway.bearerToken, secrets.gateway);
  assert.equal(captured.controlPlaneTasks.bearerToken, secrets.controlPlane);
  assert.equal(captured.controlPlaneTasks.workspaceId, null);
  assert.equal(captured.provider.webhookSecret, secrets.webhook);
  assert.equal(captured.s3Client.accessKey, secrets.access);
  assert.equal(captured.s3Client.secretKey, secrets.secret);
  assert.equal(captured.objectStore.receipts, store);
  assert.equal(captured.worker.output.requireMediaValidation, true);
  assert.equal(captured.runtime.queue, store);
  assert.equal(captured.runtime.workerId, "worker-1");
  assert.equal(captured.runtime.owner, "worker-1");
  await result.stop();
});

test("HTTP Control Plane lease port fixes generation capability and service identity", async () => {
  const requests = [];
  const responses = [
    {
      id: "task-1", workspace_id: "workspace-1", revision_id: "revision-1", type: "generation",
      input: { prompt: "synthetic" }, timeout_seconds: 60, created_at: "2026-07-20T00:00:00.000Z",
      lease_owner: "worker-1", lease_token: "9", lease_expires_at: "2026-07-20T00:01:00.000Z"
    },
    { lease_token: "9", lease_expires_at: "2026-07-20T00:02:00.000Z" },
    { id: "task-1", workspace_id: "workspace-1", type: "generation", state: "succeeded" }
  ];
  const port = new HttpControlPlaneTaskLeasePort({
    baseUrl: "http://control-plane:3000",
    bearerToken: "synthetic-service-token",
    workspaceId: "workspace-1",
    workerId: "worker-1",
    allowInsecureHttp: true,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify(responses.shift()), { status: 200, headers: { "Content-Type": "application/json" } });
    }
  });
  const task = await port.claimTask({ workerId: "worker-1", taskType: "generation", leaseSeconds: 30 });
  assert.equal(task.type, "generation");
  assert.equal(JSON.parse(requests[0].init.body).capability, "generation");
  assert.equal(requests[0].init.redirect, "error");
  await port.renewTaskLease({ workspaceId: "workspace-1", taskId: "task-1", workerId: "worker-1", leaseToken: "9", leaseSeconds: 30 });
  await port.completeTaskLease({ workspaceId: "workspace-1", taskId: "task-1", workerId: "worker-1", leaseToken: "9", state: "succeeded", result: {} });
  assert.equal(requests.every(({ init }) => init.headers.Authorization === "Bearer synthetic-service-token"), true);
});

test("HTTP Control Plane lease port rejects scope mismatches", async () => {
  const port = new HttpControlPlaneTaskLeasePort({
    baseUrl: "http://control-plane:3000", bearerToken: "synthetic", workspaceId: "workspace-1", workerId: "worker-1",
    allowInsecureHttp: true,
    fetchImpl: async () => new Response(JSON.stringify({
      id: "task-1", workspace_id: "workspace-1", type: "render", input: {}, timeout_seconds: 60,
      created_at: "2026-07-20T00:00:00.000Z", lease_owner: "worker-1", lease_token: "1", lease_expires_at: "2026-07-20T00:01:00.000Z"
    }), { status: 200 })
  });
  await assert.rejects(() => port.claimTask({ workerId: "worker-1", taskType: "render" }), /taskType must be generation/);
  await assert.rejects(() => port.claimTask({ workerId: "worker-1", taskType: "generation" }), /trusted generation scope/);
  await assert.rejects(() => port.renewTaskLease({ workspaceId: "workspace-2", taskId: "task-1", workerId: "worker-1", leaseToken: "1" }), /workspaceId/);
  await assert.rejects(() => port.renewTaskLease({ workspaceId: "workspace-1", taskId: "task-1", workerId: "other-worker", leaseToken: "1" }), /workerId/);
});

test("runtime renews a long task and acknowledges it once", async () => {
  let leased = false;
  let renewals = 0;
  let acknowledgements = 0;
  const queue = {
    async lease() {
      if (leased) return null;
      leased = true;
      return { id: "message-1", leaseToken: "1", state: "leased", payload: {} };
    },
    async renew() { renewals += 1; return true; },
    async ack() { acknowledgements += 1; return true; },
    async release() { assert.fail("successful work must not be released"); }
  };
  let completed;
  const done = new Promise((resolve) => { completed = resolve; });
  const runtime = new DurableQueueRuntime({
    queue,
    owner: "worker-1",
    leaseMs: 30,
    renewEveryMs: 5,
    idleMs: 5,
    handler: async () => { await new Promise((resolve) => setTimeout(resolve, 18)); completed(); }
  });
  runtime.start();
  await done;
  while (acknowledgements === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  await runtime.stop();
  assert.equal(renewals >= 2, true);
  assert.equal(acknowledgements, 1);
});

test("shutdown stops new leases and defers aborted active work", async () => {
  let leaseCalls = 0;
  let deferred = 0;
  let started;
  const active = new Promise((resolve) => { started = resolve; });
  const queue = {
    async lease() {
      leaseCalls += 1;
      return { id: "message-1", leaseToken: "1", state: "leased", payload: {} };
    },
    async renew() { return true; },
    async ack() { assert.fail("aborted work must not be acknowledged"); },
    async defer() { deferred += 1; return true; },
    async release() { assert.fail("shutdown uses defer without consuming an attempt"); }
  };
  const runtime = new DurableQueueRuntime({
    queue,
    owner: "worker-1",
    leaseMs: 100,
    idleMs: 5,
    shutdownTimeoutMs: 100,
    handler: async (_message, { signal }) => {
      started();
      await new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
  });
  runtime.start();
  await active;
  await runtime.stop();
  assert.equal(leaseCalls, 1);
  assert.equal(deferred, 1);
  assert.deepEqual(runtime.status(), {
    accepting: false,
    running: false,
    active: false,
    lastError: null
  });
});

test("bounded shutdown defers work even when the handler ignores abort", async () => {
  let deferred = 0;
  let started;
  const active = new Promise((resolve) => { started = resolve; });
  const queue = {
    async lease() { return { id: "message-stuck", leaseToken: "7", state: "leased", payload: {} }; },
    async renew() { return true; },
    async ack() { assert.fail("timed-out work must not be acknowledged"); },
    async defer() { deferred += 1; return true; },
    async release() { assert.fail("shutdown timeout must defer"); }
  };
  const runtime = new DurableQueueRuntime({
    queue,
    owner: "worker-1",
    leaseMs: 100,
    idleMs: 5,
    shutdownTimeoutMs: 5,
    handler: async () => { started(); await new Promise(() => {}); }
  });
  runtime.start();
  await active;
  await runtime.stop();
  assert.equal(deferred, 1);
  assert.equal(runtime.status().accepting, false);
});

test("shutdown remains bounded when durable defer hangs", async () => {
  let started;
  const active = new Promise((resolve) => { started = resolve; });
  const queue = {
    async lease() { return { id: "message-hung-defer", leaseToken: "9", state: "leased", payload: {} }; },
    async renew() { return true; },
    async ack() { assert.fail("timed-out work must not be acknowledged"); },
    async defer() { return await new Promise(() => {}); },
    async release() { return await new Promise(() => {}); }
  };
  const runtime = new DurableQueueRuntime({
    queue,
    owner: "worker-bounded",
    leaseMs: 100,
    idleMs: 5,
    shutdownTimeoutMs: 5,
    handler: async () => { started(); await new Promise(() => {}); }
  });
  runtime.start();
  await active;
  const before = Date.now();
  await runtime.stop();
  assert.equal(Date.now() - before < 100, true);
});

test("queue loop failure fails readiness closed", async () => {
  const runtime = new DurableQueueRuntime({
    queue: { async lease() { throw new Error("synthetic queue outage"); } },
    handler: async () => {},
    owner: "worker-failed-loop",
    idleMs: 1
  });
  await runtime.start();
  assert.deepEqual(runtime.status(), {
    accepting: false,
    running: false,
    active: false,
    lastError: "synthetic queue outage"
  });
  const result = await evaluateHealthRequest({
    method: "GET",
    path: "/readyz",
    dependencies: { async health() { return { ready: true, postgresql: "ready", redis: "ready" }; } },
    accepting: runtime.status().accepting
  });
  assert.equal(result.statusCode, 503);
});

test("Control Plane lease port is renewed and only its current fence advances task facts", async () => {
  let offered = true;
  let renewals = 0;
  let completed = null;
  const port = {
    capability: "generation",
    async claimTask({ workerId, taskType }) {
      assert.equal(taskType, "generation");
      if (!offered) return null;
      offered = false;
      return {
        id: "task-control-1",
        type: "generation",
        workspaceId: "workspace-control-1",
        leaseOwner: workerId,
        leaseToken: "2",
        createdAt: new Date().toISOString(),
        timeoutSeconds: 60,
        input: { provider: "agnes", model: "agnes-video-v2.0", kind: "video", prompt: "fixture" }
      };
    },
    async renewTaskLease(input) {
      if (input.leaseToken !== "2") throw new Error("stale task lease");
      renewals += 1;
      return { leaseToken: "2" };
    },
    async completeTaskLease(input) {
      if (input.leaseToken !== "2" || completed) throw new Error("stale task lease");
      completed = structuredClone(input);
      return { id: input.taskId, status: input.state };
    }
  };
  let submitted;
  let observations = 0;
  const worker = {
    async submit(request, options) {
      submitted = structuredClone(request);
      assert.equal(Number.isFinite(options.deadlineAt), true);
      return { job_id: "provider-execution-1" };
    },
    async get() {
      observations += 1;
      if (observations < 6) return { state: "queued" };
      return { state: "succeeded", result: { kind: "video", assets: [] } };
    }
  };
  const runtime = new ControlPlaneTaskRuntime({
    controlPlaneTasks: port,
    worker,
    workerId: "trusted-worker-principal",
    leaseSeconds: 1,
    renewEveryMs: 1,
    observeEveryMs: 2,
    idleMs: 1
  });
  runtime.start();
  await waitFor(() => completed !== null);
  await runtime.stop();
  assert.equal(renewals >= 1, true);
  assert.equal(submitted.request_id, "task-control-1");
  assert.equal(submitted.idempotency_key, "control-task:task-control-1");
  assert.equal(completed.state, "succeeded");
  await assert.rejects(() => port.completeTaskLease({ ...completed, leaseToken: "1" }), /stale task lease/);
});

test("generation-scoped Control Plane port filters task types and fails closed on misrouting", async () => {
  let claimInput;
  let submissions = 0;
  const worker = {
    async submit() { submissions += 1; return { job_id: "must-not-run" }; },
    async get() { return { state: "succeeded" }; }
  };
  const filtered = new ControlPlaneTaskRuntime({
    controlPlaneTasks: {
      capability: "generation",
      async claimTask(input) { claimInput = input; return null; },
      async renewTaskLease() { throw new Error("not claimed"); },
      async completeTaskLease() { throw new Error("not claimed"); }
    },
    worker,
    workerId: "generation-worker",
    idleMs: 1
  });
  filtered.start();
  await waitFor(() => claimInput !== undefined);
  await filtered.stop();
  assert.equal(claimInput.taskType, "generation");
  assert.equal(submissions, 0);

  assert.throws(() => new ControlPlaneTaskRuntime({
    controlPlaneTasks: {
      async claimTask() { return null; },
      async renewTaskLease() {},
      async completeTaskLease() {}
    },
    worker,
    workerId: "generic-worker"
  }), /generation-scoped/);

  let completions = 0;
  const misrouted = new ControlPlaneTaskRuntime({
    controlPlaneTasks: {
      capability: "generation",
      async claimTask({ workerId }) {
        return {
          id: "task-render", type: "render", workspaceId: "workspace-1",
          leaseOwner: workerId, leaseToken: "1", createdAt: new Date().toISOString(),
          timeoutSeconds: 60, input: {}
        };
      },
      async renewTaskLease() {},
      async completeTaskLease() { completions += 1; }
    },
    worker,
    workerId: "generation-worker",
    idleMs: 1
  });
  await misrouted.start();
  assert.equal(misrouted.status().accepting, false);
  assert.equal(misrouted.status().lastError, "Control Plane task runtime failed");
  assert.equal(submissions, 0);
  assert.equal(completions, 0);
});

test("Control Plane task runtime retries an explicitly transient claim failure", async () => {
  let claims = 0;
  const runtime = new ControlPlaneTaskRuntime({
    controlPlaneTasks: {
      capability: "generation",
      async claimTask() {
        claims += 1;
        if (claims === 1) throw Object.assign(new Error("synthetic dependency outage"), { retryable: true });
        return null;
      },
      async renewTaskLease() { throw new Error("not claimed"); },
      async completeTaskLease() { throw new Error("not claimed"); }
    },
    worker: {
      async submit() { throw new Error("not called"); },
      async get() { throw new Error("not called"); }
    },
    workerId: "worker-recovery",
    idleMs: 1
  });
  runtime.start();
  await waitFor(() => claims >= 2);
  assert.equal(runtime.status().accepting, true);
  assert.equal(runtime.status().lastError, null);
  await runtime.stop();
});

test("Control Plane active observation aborts promptly on shutdown or stale renewal", async () => {
  const task = (workerId) => ({
    id: "task-generation-active", type: "generation", workspaceId: "workspace-active",
    leaseOwner: workerId, leaseToken: "3", createdAt: new Date().toISOString(),
    timeoutSeconds: 60,
    input: { provider: "agnes", model: "agnes-video-v2.0", kind: "video", prompt: "fixture" }
  });
  const worker = {
    async submit() { return { job_id: "execution-active" }; },
    async get() { return { state: "queued" }; }
  };

  let completedOnStop = 0;
  let offeredOnStop = false;
  const stopping = new ControlPlaneTaskRuntime({
    controlPlaneTasks: {
      capability: "generation",
      async claimTask({ workerId }) {
        if (offeredOnStop) return null;
        offeredOnStop = true;
        return task(workerId);
      },
      async renewTaskLease() { return { leaseToken: "3" }; },
      async completeTaskLease() { completedOnStop += 1; }
    },
    worker,
    workerId: "worker-stop",
    idleMs: 1,
    observeEveryMs: 1000,
    shutdownTimeoutMs: 100
  });
  stopping.start();
  await waitFor(() => stopping.status().active);
  const before = Date.now();
  await stopping.stop();
  assert.equal(Date.now() - before < 100, true);
  assert.equal(completedOnStop, 0);
  assert.equal(stopping.status().lastError, null);

  let completedStale = 0;
  let offeredStale = false;
  const stale = new ControlPlaneTaskRuntime({
    controlPlaneTasks: {
      capability: "generation",
      async claimTask({ workerId }) {
        if (offeredStale) return null;
        offeredStale = true;
        return task(workerId);
      },
      async renewTaskLease() { throw new Error("stale task fence"); },
      async completeTaskLease() { completedStale += 1; }
    },
    worker,
    workerId: "worker-stale",
    leaseSeconds: 1,
    renewEveryMs: 1,
    observeEveryMs: 1000,
    idleMs: 1
  });
  await stale.start();
  assert.equal(stale.status().lastError, "Control Plane task runtime failed");
  assert.equal(completedStale, 0);
});

test("standalone starts an injected runtime and exposes ready until bounded stop", async () => {
  let initialized = 0;
  let closed = 0;
  let runtimeStarted = 0;
  let runtimeStopped = 0;
  let serviceStarted = 0;
  let serviceStopped = 0;
  const store = {
    async initialize() { initialized += 1; return this; },
    async health() { return { ready: true, postgresql: "ready", redis: "ready" }; },
    async close() { closed += 1; }
  };
  const runtime = {
    accepting: false,
    running: false,
    start() { runtimeStarted += 1; this.accepting = true; this.running = true; },
    async stop() { runtimeStopped += 1; this.accepting = false; this.running = false; },
    status() {
      return { accepting: this.accepting, running: this.running, active: false, lastError: null };
    }
  };
  const standalone = await runStandalone({
    environment: { HOST: "127.0.0.1", PORT: "0", SHUTDOWN_TIMEOUT_MS: "100" },
    storeFactory: async () => store,
    runtimeFactory: async ({ store: injected }) => {
      assert.equal(injected, store);
      return runtime;
    },
    healthServiceFactory: ({ dependencies, runtime: injected }) => {
      assert.equal(dependencies, store);
      assert.equal(injected, runtime);
      return {
        async start() {
          serviceStarted += 1;
          const status = injected.status();
          assert.equal(status.accepting && status.running && !status.lastError, true);
          return { address: "127.0.0.1", port: 3001 };
        },
        async stop() {
          serviceStopped += 1;
          await injected.stop();
        },
        address() { return { address: "127.0.0.1", port: 3001 }; }
      };
    },
    installSignals: false,
    setExitCode() {},
    writeError: async (message) => assert.fail(message)
  });
  assert.equal(standalone.started, true);
  assert.equal(standalone.runtime.status().accepting, true);
  await standalone.stop();
  assert.equal(initialized, 1);
  assert.equal(runtimeStarted, 1);
  assert.equal(runtimeStopped, 1);
  assert.equal(serviceStarted, 1);
  assert.equal(serviceStopped, 1);
  assert.equal(closed, 1);
});

test("dependency close failures are surfaced", async () => {
  const store = new DurableWorkerStore({
    pool: { on() {}, async end() { throw new Error("synthetic pool close failure"); } },
    signals: { async close() {} },
    closeTimeoutMs: 20
  });
  await assert.rejects(() => store.close(), /synthetic pool close failure/);
});

test("standalone configuration errors do not echo credential canaries", async () => {
  const server = fileURLToPath(new URL("../src/server.js", import.meta.url));
  const fixtures = [
    {
      canary: "SYNTHETIC_REDIS_URL_CANARY",
      env: {
        DATABASE_URL: "postgres://worker:synthetic@127.0.0.1:1/worker",
        REDIS_URL: "redis://:SYNTHETIC_REDIS_URL_CANARY@[invalid"
      }
    },
    {
      canary: "SYNTHETIC_DATABASE_URL_CANARY",
      env: {
        DATABASE_URL: "postgres://worker:SYNTHETIC_DATABASE_URL_CANARY@[invalid",
        REDIS_URL: "redis://127.0.0.1:1",
        PGCONNECT_TIMEOUT_MS: "50"
      }
    },
    {
      canary: "SYNTHETIC_SECRET_FILE_CANARY",
      env: {
        PGHOST: "127.0.0.1",
        PGDATABASE: "worker",
        PGUSER: "worker",
        PGPASSWORD_FILE: "/tmp/SYNTHETIC_SECRET_FILE_CANARY-missing",
        REDIS_URL: "redis://127.0.0.1:1"
      }
    }
  ];
  for (const fixture of fixtures) {
    const result = spawnSync(process.execPath, [server], {
      encoding: "utf8",
      timeout: 3000,
      env: cleanServerEnvironment(fixture.env)
    });
    if (result.error?.code === "EPERM") {
      let stderr = "";
      let exitCode = null;
      const direct = await runStandalone({
        environment: cleanServerEnvironment(fixture.env),
        writeError: async (message) => { stderr += message; },
        setExitCode: (value) => { exitCode = value; },
        installSignals: false
      });
      assert.deepEqual(direct, { started: false });
      assert.equal(exitCode, 1);
      assert.equal(stderr, "Media Worker startup failed; check dependency configuration.\n");
      assert.doesNotMatch(stderr, new RegExp(fixture.canary));
    } else {
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, "Media Worker startup failed; check dependency configuration.\n");
      assert.doesNotMatch(result.stderr, new RegExp(fixture.canary));
      assert.equal(result.stdout, "");
    }
  }
});

test("readiness reflects live dependencies and drain state", async () => {
  let healthy = true;
  const dependencies = {
    async health() {
      return { ready: healthy, postgresql: healthy ? "ready" : "unavailable", redis: "ready" };
    }
  };
  assert.equal((await evaluateHealthRequest({ method: "GET", path: "/healthz", dependencies })).statusCode, 200);
  assert.equal((await evaluateHealthRequest({ method: "GET", path: "/readyz", dependencies })).statusCode, 200);
  healthy = false;
  const unavailable = await evaluateHealthRequest({ method: "GET", path: "/readyz", dependencies });
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.body.dependencies, { postgresql: "unavailable", redis: "ready" });
  assert.equal((await evaluateHealthRequest({ method: "GET", path: "/readyz", dependencies, accepting: false })).statusCode, 503);
});

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition was not reached");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function cleanServerEnvironment(overrides) {
  const env = { ...process.env };
  for (const name of [
    "DATABASE_URL", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGPASSWORD_FILE",
    "REDIS_URL", "REDIS_HOST", "REDIS_PORT", "REDIS_PASSWORD", "REDIS_PASSWORD_FILE"
  ]) delete env[name];
  return { ...env, ...overrides };
}
