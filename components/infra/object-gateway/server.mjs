import { createServer } from "node:https";
import { request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { createCorsPolicy } from "./cors.mjs";

const upstream = new URL(process.env.OBJECT_GATEWAY_UPSTREAM ?? "http://minio:9000");
if (upstream.protocol !== "http:" || upstream.username || upstream.password || upstream.search || upstream.hash) throw new Error("OBJECT_GATEWAY_UPSTREAM is invalid");

const cors = createCorsPolicy(process.env.OBJECT_GATEWAY_CORS_ORIGINS);

const server = createServer({
  cert: readFileSync(process.env.OBJECT_GATEWAY_CERT_FILE),
  key: readFileSync(process.env.OBJECT_GATEWAY_KEY_FILE),
  minVersion: "TLSv1.2"
}, (incoming, outgoing) => {
  const origin = incoming.headers["origin"] ?? "";
  if (incoming.url === "/healthz") {
    outgoing.writeHead(200, cors.responseHeaders({ "Content-Type": "application/json", "Cache-Control": "no-store" }, origin));
    outgoing.end('{"status":"ok"}');
    return;
  }
  // Handle CORS preflight without forwarding to MinIO (MinIO does not speak CORS here).
  if (incoming.method === "OPTIONS") {
    const headers = cors.preflightHeaders(origin);
    if (!headers["Access-Control-Allow-Origin"]) {
      outgoing.writeHead(403, { "Content-Type": "application/json", ...headers });
      outgoing.end('{"error":{"code":"FORBIDDEN","message":"Origin not permitted"}}');
    } else {
      outgoing.writeHead(204, headers);
      outgoing.end();
    }
    return;
  }
  const proxy = httpRequest({
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port,
    method: incoming.method,
    path: incoming.url,
    headers: { ...incoming.headers, connection: "close" },
    timeout: 15_000
  }, (response) => {
    outgoing.writeHead(response.statusCode ?? 502, cors.responseHeaders(response.headers, origin));
    response.pipe(outgoing);
  });
  proxy.on("timeout", () => proxy.destroy(new Error("object gateway upstream timeout")));
  proxy.on("error", () => {
    if (!outgoing.headersSent) {
      outgoing.writeHead(502, cors.responseHeaders({ "Content-Type": "application/json", "Cache-Control": "no-store" }, origin));
    }
    outgoing.end('{"error":{"code":"DEPENDENCY_UNAVAILABLE","message":"Object storage unavailable","retryable":true}}');
  });
  incoming.pipe(proxy);
});

server.listen(Number(process.env.PORT ?? 9443), "0.0.0.0");
