import { createServer } from "node:https";
import { request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";

const upstream = new URL(process.env.OBJECT_GATEWAY_UPSTREAM ?? "http://minio:9000");
if (upstream.protocol !== "http:" || upstream.username || upstream.password || upstream.search || upstream.hash) throw new Error("OBJECT_GATEWAY_UPSTREAM is invalid");
const server = createServer({
  cert: readFileSync(process.env.OBJECT_GATEWAY_CERT_FILE),
  key: readFileSync(process.env.OBJECT_GATEWAY_KEY_FILE),
  minVersion: "TLSv1.2"
}, (incoming, outgoing) => {
  if (incoming.url === "/healthz") {
    outgoing.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    outgoing.end('{"status":"ok"}');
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
    outgoing.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(outgoing);
  });
  proxy.on("timeout", () => proxy.destroy(new Error("object gateway upstream timeout")));
  proxy.on("error", () => {
    if (!outgoing.headersSent) outgoing.writeHead(502, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    outgoing.end('{"error":{"code":"DEPENDENCY_UNAVAILABLE","message":"Object storage unavailable","retryable":true}}');
  });
  incoming.pipe(proxy);
});

server.listen(Number(process.env.PORT ?? 9443), "0.0.0.0");
