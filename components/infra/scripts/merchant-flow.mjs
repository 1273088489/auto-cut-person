import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const [baseUrlValue, tokenFile, evidencePath] = process.argv.slice(2);
if (!baseUrlValue || !tokenFile || !evidencePath) {
  throw new Error("usage: merchant-flow.mjs <control-plane-origin> <token-file> <evidence-file>");
}
const baseUrl = new URL(baseUrlValue);
if (baseUrl.protocol !== "http:" || baseUrl.username || baseUrl.password || baseUrl.pathname !== "/" ||
    (!["127.0.0.1", "localhost"].includes(baseUrl.hostname) && baseUrl.hostname.includes("."))) {
  throw new Error("Control Plane origin must be a credential-free local HTTP origin");
}
const token = (await readFile(tokenFile, "utf8")).trim();
if (!token) throw new Error("Web session token is empty");
const runId = randomUUID();

const workspace = await request("/v1/workspaces", {
  method: "POST",
  idempotencyKey: `nxt012-merchant-workspace-${runId}`,
  body: { name: "NXT-012 synthetic merchant" }
});
const project = await request(`/v1/workspaces/${encodeURIComponent(workspace.id)}/projects`, {
  method: "POST",
  idempotencyKey: `nxt012-merchant-project-${runId}`,
  body: { name: "Synthetic generation proof" }
});
await request(`/internal/v1/workspaces/${encodeURIComponent(workspace.id)}/workers/media-worker-local`, {
  method: "PUT"
});
await request(`/internal/v1/workspaces/${encodeURIComponent(workspace.id)}/workers/renderer-local`, {
  method: "PUT",
  token
});
const revision = await request(`/v1/workspaces/${encodeURIComponent(workspace.id)}/projects/${encodeURIComponent(project.id)}/revisions`, {
  method: "POST",
  idempotencyKey: `nxt012-merchant-revision-${runId}`,
  headers: { "if-match": '"1"' },
  body: { manifest: { clips: [], fixture: "nxt012" } }
});
const task = await request(`/v1/workspaces/${encodeURIComponent(workspace.id)}/tasks`, {
  method: "POST",
  idempotencyKey: `nxt012-merchant-generation-${runId}`,
  body: {
    type: "generation",
    project_id: project.id,
    revision_id: revision.id,
    input: {
      providerRequest: {
        provider: "agnes",
        model: "agnes-video-v2",
        kind: "video",
        prompt: `A deterministic local storefront preview ${runId}`,
        duration_seconds: 5,
        aspect_ratio: "9:16",
        inputs: [],
        options: {}
      }
    }
  }
});

const states = new Set([task.state]);
const deadline = Date.now() + 120_000;
let current = task;
while (!isTerminal(current.state) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  current = await request(`/v1/workspaces/${encodeURIComponent(workspace.id)}/tasks/${encodeURIComponent(task.id)}`);
  states.add(current.state);
}
if (current.state !== "succeeded") throw new Error(`Synthetic generation ended in ${current.state || "unknown"}`);
if (!states.has("queued") || !states.has("in_progress")) {
  throw new Error(`Synthetic generation did not expose queued and in_progress states: ${[...states].join(",")}`);
}
const assets = current.result?.assets;
if (!Array.isArray(assets) || assets.length !== 1 || assets[0]?.mime_type !== "video/mp4" || !Number.isInteger(assets[0]?.byte_size) || assets[0].byte_size < 1) {
  throw new Error("Synthetic generation result has no validated video asset");
}

const evidence = {
  workspace_id: workspace.id,
  project_id: project.id,
  revision_id: revision.id,
  task_id: task.id,
  states: [...states],
  asset_id: assets[0].asset_id,
  mime_type: assets[0].mime_type,
  byte_size: assets[0].byte_size
};
await writeFile(evidencePath, `${JSON.stringify(evidence)}\n`, { mode: 0o600 });
console.log(`Synthetic merchant flow succeeded for task ${task.id}.`);

async function request(path, { method = "GET", idempotencyKey, headers = {}, body } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error"
  });
  const text = await response.text();
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`Control Plane returned non-JSON HTTP ${response.status}`); }
  if (!response.ok) throw new Error(`Control Plane request failed with HTTP ${response.status}: ${value?.error?.code || "UNKNOWN"}`);
  return value;
}

function isTerminal(state) {
  return ["succeeded", "failed", "cancelled", "expired"].includes(state);
}
