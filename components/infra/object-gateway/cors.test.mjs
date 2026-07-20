import assert from "node:assert/strict";
import test from "node:test";
import { createCorsPolicy } from "./cors.mjs";

test("proxied responses have one gateway-owned CORS policy", () => {
  const policy = createCorsPolicy("http://127.0.0.1:4173");
  const headers = policy.responseHeaders({
    "access-control-allow-origin": ["*", "http://127.0.0.1:4173"],
    "access-control-expose-headers": "x-upstream-header",
    vary: "Accept-Encoding, origin",
    etag: '"synthetic-etag"',
    "content-length": "244551"
  }, "http://127.0.0.1:4173");

  assert.equal(headers["Access-Control-Allow-Origin"], "http://127.0.0.1:4173");
  assert.equal(headers["Access-Control-Expose-Headers"], "ETag");
  assert.equal(headers.Vary, "Accept-Encoding, origin");
  assert.equal(headers.etag, '"synthetic-etag"');
  assert.equal(headers["content-length"], "244551");
  assert.equal(Object.keys(headers).filter((name) => name.toLowerCase() === "access-control-allow-origin").length, 1);
});

test("unlisted origins cannot inherit upstream CORS permission", () => {
  const policy = createCorsPolicy("http://127.0.0.1:4173");
  const headers = policy.responseHeaders({
    "access-control-allow-origin": "*",
    "access-control-allow-credentials": "true",
    vary: "Accept-Encoding"
  }, "https://unlisted.invalid");

  assert.equal(headers["Access-Control-Allow-Origin"], undefined);
  assert.equal(headers["access-control-allow-origin"], undefined);
  assert.equal(headers["access-control-allow-credentials"], undefined);
  assert.equal(headers.Vary, "Accept-Encoding, Origin");
});

test("preflight and configuration accept only exact allowlisted origins", () => {
  const policy = createCorsPolicy("http://127.0.0.1:4173,https://web.example.test");
  assert.equal(policy.preflightHeaders("https://web.example.test")["Access-Control-Allow-Origin"], "https://web.example.test");
  assert.equal(policy.preflightHeaders("https://other.example.test")["Access-Control-Allow-Origin"], undefined);
  assert.throws(() => createCorsPolicy("*"), /HTTP\(S\) origins/);
  assert.throws(() => createCorsPolicy("https://web.example.test/path"), /HTTP\(S\) origins/);
});
