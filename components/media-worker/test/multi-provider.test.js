import assert from "node:assert/strict";
import test from "node:test";
import { DeepSeekProvider, InMemoryJobStore, MediaWorker, Provider, ProviderRegistry } from "../src/index.js";

const storyboard = {
  scenes: Array.from({ length: 4 }, (_, index) => ({ purpose: `scene ${index}`, duration_seconds: 5, visual: "visual", narration: "" })),
  directions: Array.from({ length: 3 }, (_, index) => ({ label: `direction ${index}`, summary: "summary", mood: "clear" }))
};

test("registry selects DeepSeek by provider/model/kind and commits a closed storyboard result", async () => {
  const calls = [];
  const deepseek = new DeepSeekProvider({ transport: { async deepseekChat(input) { calls.push(input); return { json: storyboard }; } } });
  const registry = new ProviderRegistry({ providers: [{ provider: "deepseek", models: ["deepseek-v4-flash"], kinds: ["llm"], adapter: deepseek }] });
  const worker = new MediaWorker({ provider: inertProvider(), providerRegistry: registry, jobs: new InMemoryJobStore(), poll: { initialMs: 1, maxMs: 1, jitter: 0 } });
  const job = await worker.submit({ request_id: "task-1", workspace_id: "workspace-1", idempotency_key: "deepseek-key-1", provider: "deepseek", model: "deepseek-v4-flash", kind: "llm", operation: "storyboard_generation", prompt: "synthetic brief" });
  const complete = await worker.run(job.job_id);
  assert.equal(complete.state, "succeeded");
  assert.deepEqual(complete.result, { storyboard });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].messages[0].role, "system");
});

test("DeepSeek rejects empty JSON and extra schema fields without a second request", async () => {
  let calls = 0;
  const provider = new DeepSeekProvider({ transport: { async deepseekChat() { calls += 1; return { json: { storyboard: { ...storyboard, unexpected: true } } }; } } });
  await assert.rejects(() => provider.submit({ request_id: "task-2", kind: "llm", model: "deepseek-v4-flash", operation: "storyboard_generation", prompt: "x" }), { code: "OUTPUT_VALIDATION_FAILED" });
  assert.equal(calls, 1);
  const empty = new DeepSeekProvider({ transport: { async deepseekChat() { return { json: {} }; } } });
  await assert.rejects(() => empty.submit({ request_id: "task-3", kind: "llm", model: "deepseek-v4-flash", operation: "description_suggestion", prompt: "x" }), { code: "OUTPUT_VALIDATION_FAILED" });
});

test("unsupported provider declarations fail before any adapter call", async () => {
  const worker = new MediaWorker({ provider: inertProvider(), providerRegistry: new ProviderRegistry({ providers: [{ provider: "deepseek", models: ["deepseek-v4-flash"], kinds: ["llm"], adapter: inertProvider() }] }), jobs: new InMemoryJobStore() });
  await assert.rejects(() => worker.submit({ request_id: "task-4", workspace_id: "workspace-1", idempotency_key: "unsupported-key", provider: "agnes", model: "agnes-video-v2.0", kind: "video", prompt: "x" }), { code: "UNSUPPORTED_CAPABILITY" });
});

function inertProvider() {
  return new class extends Provider {
    async submit() { throw new Error("not called"); }
    async status() { throw new Error("not called"); }
    async result() { throw new Error("not called"); }
    async cancel() { return { state: "cancelled" }; }
    async verifyWebhook() { throw new Error("not called"); }
  }();
}
