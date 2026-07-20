import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "dist");
const port = Number(process.env.PORT || 4173);
const upstream = new URL(process.env.CONTROL_PLANE_UPSTREAM || "http://control-plane:3000");
const token = (await readFile(process.env.WEB_SESSION_TOKEN_FILE || "/run/secrets/web_session_token", "utf8")).trim();
const contentTypes = { ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json" };
const runtime = await bootstrapRuntime();

createServer(async (request, response) => {
  if (request.url?.startsWith("/api/")) { await proxyControlPlane(request, response); return; }
  if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405); response.end(); return; }
  if (request.url === "/healthz") { response.writeHead(200, { "content-type": "application/json" }); response.end('{"status":"ok"}'); return; }
  if (request.url === "/readyz") {
    try {
      const ready = await fetch(new URL("/readyz", upstream), { redirect: "error" });
      if (!ready.ok) throw new Error("not ready");
      response.writeHead(200, { "content-type": "application/json" }); response.end('{"status":"ready"}');
    } catch {
      response.writeHead(503, { "content-type": "application/json" }); response.end('{"status":"not_ready"}');
    }
    return;
  }
  if (request.url === "/runtime-config.js") {
    const script = `window.__AUTO_CUT_CONFIG__=${JSON.stringify({ controlPlaneBaseUrl: "/api", workspaceId: runtime.workspaceId, projectId: runtime.projectId })};window.__AUTO_CUT_SESSION__={getAccessToken:()=>${JSON.stringify(token)}};`;
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    response.end(request.method === "HEAD" ? undefined : script);
    return;
  }
  const pathname = new URL(request.url || "/", "http://localhost").pathname;
  const relative = normalize(pathname === "/" ? "/index.html" : pathname).replace(/^\/+/, "");
  if (relative === ".." || relative.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) { response.writeHead(404); response.end(); return; }
  const candidate = join(root, relative);
  try {
    let body = await readFile(candidate);
    if (relative === "index.html") body = Buffer.from(body.toString("utf8").replace("</head>", '<script src="/runtime-config.js"></script></head>'));
    response.writeHead(200, { "content-type": contentTypes[extname(candidate)] || "application/octet-stream", "cache-control": "no-store" });
    if (request.method === "HEAD") response.end(); else response.end(body);
  } catch {
    try {
      const body = await readFile(join(root, "index.html"));
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(body.toString("utf8").replace("</head>", '<script src="/runtime-config.js"></script></head>'));
    } catch { response.writeHead(404); response.end(); }
  }
}).listen(port, "0.0.0.0");

async function bootstrapRuntime() {
  const workspace = await jsonRequest("/v1/workspaces", {
    method: "POST",
    idempotencyKey: "local-stack-workspace-v1",
    body: { name: "AUTO-cut local synthetic" }
  });
  const project = await jsonRequest(`/v1/workspaces/${encodeURIComponent(workspace.id)}/projects`, {
    method: "POST",
    idempotencyKey: "local-stack-project-v1",
    body: { name: "Local merchant workflow" }
  });
  await emptyRequest(`/internal/v1/workspaces/${encodeURIComponent(workspace.id)}/workers/${encodeURIComponent(process.env.WORKER_SUBJECT_ID || "media-worker-local")}`, "PUT");
  await emptyRequest(`/internal/v1/workspaces/${encodeURIComponent(workspace.id)}/workers/renderer-local`, "PUT");
  return { workspaceId: workspace.id, projectId: project.id };
}

async function emptyRequest(path, method) {
  const response = await fetch(new URL(path, upstream), {
    method,
    headers: { authorization: `Bearer ${token}` },
    redirect: "error"
  });
  if (!response.ok) throw new Error(`Synthetic Control Plane bootstrap failed with HTTP ${response.status}`);
  return response.json();
}

async function jsonRequest(path, { method, idempotencyKey, body }) {
  const response = await fetch(new URL(path, upstream), {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": idempotencyKey },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`Synthetic Control Plane bootstrap failed with HTTP ${response.status}`);
  return response.json();
}

async function proxyControlPlane(request, response) {
  try {
    const requestUrl = new URL(request.url || "/api", "http://localhost");
    const target = new URL(requestUrl.pathname.slice(4) + requestUrl.search, upstream);
    const headers = {};
    for (const name of ["authorization", "content-type", "idempotency-key", "if-match", "accept"]) {
      if (request.headers[name]) headers[name] = request.headers[name];
    }
    const body = ["GET", "HEAD"].includes(request.method || "GET") ? undefined : await readBody(request, 2 * 1024 * 1024);
    const upstreamResponse = await fetch(target, { method: request.method, headers, body, redirect: "manual" });
    const bytes = Buffer.from(await upstreamResponse.arrayBuffer());
    response.writeHead(upstreamResponse.status, { "content-type": upstreamResponse.headers.get("content-type") || "application/json", "cache-control": "no-store" });
    response.end(bytes);
  } catch {
    response.writeHead(502, { "content-type": "application/json" });
    response.end('{"error":{"code":"DEPENDENCY_UNAVAILABLE","message":"Control Plane unavailable"}}');
  }
}

async function readBody(request, maximum) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maximum) throw new Error("request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
