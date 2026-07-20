#!/usr/bin/env node
import { createServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { RendererWorker } from "./renderer.js";

const baseUrl = required(process.env.CONTROL_PLANE_BASE_URL, "CONTROL_PLANE_BASE_URL").replace(/\/$/, "");
const token = (await readFile(required(process.env.CONTROL_PLANE_SERVICE_TOKEN_FILE, "CONTROL_PLANE_SERVICE_TOKEN_FILE"), "utf8")).trim();
const workerId = process.env.RENDERER_ID ?? "renderer-local";
const workRoot = process.env.RENDERER_WORK_ROOT ?? "/work/runtime";
const port = number(process.env.RENDERER_PORT ?? "3002", "RENDERER_PORT");
const renderer = new RendererWorker({ maxConcurrency: 1 });
const controller = new AbortController();
let ready = false;
let active = false;

const server = createServer((request, response) => {
  if (request.url === "/healthz") return json(response, 200, { status: "ok" });
  if (request.url === "/readyz") return json(response, ready ? 200 : 503, { status: ready ? "ready" : "not_ready", active });
  json(response, 404, { error: { code: "RESOURCE_NOT_FOUND", message: "Resource not found", retryable: false } });
});

await mkdir(workRoot, { recursive: true });
await new Promise((resolve, reject) => server.listen(port, "0.0.0.0", resolve).once("error", reject));
ready = true;
void runLoop();

for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => shutdown(signal));

async function runLoop() {
  while (!controller.signal.aborted) {
    try {
      const lease = await request("/internal/v1/task-leases/claim", { capability: "render", lease_seconds: 900 });
      if (!lease) {
        await delay(500, controller.signal);
        continue;
      }
      active = true;
      await processLease(lease);
    } catch (error) {
      if (!controller.signal.aborted) process.stderr.write(`${safeMessage(error)}\n`);
      await delay(1000, controller.signal).catch(() => {});
    } finally {
      active = false;
    }
  }
}

async function processLease(lease) {
  const descriptor = lease.render_descriptor;
  if (!descriptor?.source_url || !descriptor.output_upload_url || !descriptor.output_object_key) {
    return complete(lease, "failed", null, { code: "INVALID_REQUEST", message: "Render lease descriptor is incomplete", retryable: false });
  }
  const taskDir = path.join(workRoot, lease.id.replace(/[^A-Za-z0-9._-]/g, "_"));
  await rm(taskDir, { recursive: true, force: true });
  await mkdir(taskDir, { recursive: true });
  try {
    const sourceFile = path.join(taskDir, "source.mp4");
    const sourceResponse = await fetch(descriptor.source_url, { signal: controller.signal });
    if (!sourceResponse.ok || !sourceResponse.body) throw new Error(`source download failed with ${sourceResponse.status}`);
    await writeFile(sourceFile, Buffer.from(await sourceResponse.arrayBuffer()));
    const outputFile = path.join(taskDir, "output.mp4");
    const manifest = renderManifest(lease.id, descriptor);
    const asset = { assetId: descriptor.source_asset_id, kind: "video", persisted: true, file: "source.mp4", mimeType: descriptor.source_content_type ?? "video/mp4", path: sourceFile, assetRoot: taskDir };
    const result = await renderer.render({ manifest, assets: new Map([[asset.assetId, asset]]), outputFile, signal: controller.signal });
    const bytes = await readFile(outputFile);
    const upload = await fetch(descriptor.output_upload_url, { method: "PUT", headers: { "Content-Type": "video/mp4" }, body: bytes, signal: controller.signal });
    if (!upload.ok) throw new Error(`render publication failed with ${upload.status}`);
    await complete(lease, "succeeded", {
      output_object_key: descriptor.output_object_key,
      render_receipt: result.receipt,
      media: {
        width: result.metadata.output.width,
        height: result.metadata.output.height,
        durationMs: result.metadata.output.durationMs,
        contentType: "video/mp4",
        captions: []
      }
    });
  } catch (error) {
    await complete(lease, "failed", null, { code: "DEPENDENCY_UNAVAILABLE", message: safeMessage(error), retryable: true });
  } finally {
    await rm(taskDir, { recursive: true, force: true });
  }
}

function renderManifest(renderId, source) {
  const captions = Array.isArray(source?.manifest?.projection?.scenes)
    ? source.manifest.projection.scenes.slice(0, 2).map((scene, index) => ({ startMs: index * 1800 + 200, endMs: index * 1800 + 1600, text: String(scene.narration ?? scene.visual ?? "Synthetic preview").slice(0, 120) }))
    : [{ startMs: 300, endMs: 1800, text: "Synthetic preview" }];
  return {
    schemaVersion: "1.0", renderId: renderId.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 64),
    template: { templateId: "merchant-vertical", revision: 1 },
    output: { aspectRatio: "9:16", width: 360, height: 640, fps: 30, durationMs: 4000, videoCodec: "h264", pixelFormat: "yuv420p", audioCodec: "aac", audioSampleRate: 48000, audioChannels: 2 },
    scenes: [{ sceneId: "source", assetId: sourceAssetId(source), startMs: 0, endMs: 4000, trimStartMs: 0, fit: "cover", focalPoint: { x: 0.5, y: 0.5 }, safeArea: { top: 0.08, right: 0.06, bottom: 0.16, left: 0.06 }, transition: { type: "cut", durationMs: 0 } }],
    captions, audio: { targetLufs: -16, truePeakDb: -1.5, voice: [], music: [] },
    thumbnail: { atMs: 1500, width: 180, height: 320, format: "jpeg" }
  };
}

function sourceAssetId(source) {
  return source?.source_asset_id ?? source?.sourceAssetId ?? "source-asset";
}

async function complete(lease, state, result = null, error = null) {
  return request(`/internal/v1/workspaces/${encodeURIComponent(lease.workspace_id)}/task-leases/${encodeURIComponent(lease.id)}/complete`, {
    lease_token: lease.lease_token, state, ...(result ? { result } : {}), ...(error ? { error } : {})
  });
}

async function request(pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
  if (!response.ok) throw new Error(`control-plane request failed with ${response.status}`);
  return response.json();
}

async function shutdown(signal) {
  ready = false;
  controller.abort(new Error(`renderer received ${signal}`));
  await new Promise((resolve) => server.close(resolve));
}

function json(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), "Cache-Control": "no-store" });
  response.end(payload);
}

function required(value, name) {
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function number(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) throw new Error(`${name} is invalid`);
  return parsed;
}

function safeMessage(error) {
  return error instanceof Error ? error.message.replace(/https?:\/\/\S+/g, "[redacted-url]").slice(0, 500) : "Renderer operation failed";
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
}
