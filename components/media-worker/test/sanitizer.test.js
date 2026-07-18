import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  SANITIZER_POLICY,
  sanitize,
  sanitizeErrorContract,
  sanitizeForLog,
  sanitizeHeaders
} from "../../contracts/security/v1/sanitizer.mjs";
import { WorkerError, classifyFailure } from "../src/index.js";
import { providerReportedFailure } from "../src/errors.js";

const fixturesUrl = new URL("../../contracts/security/v1/canary-fixtures.json", import.meta.url);

test("shared security fixtures match the Node sanitizer", async () => {
  const fixtures = JSON.parse(await readFile(fixturesUrl, "utf8"));
  const canary = fixtures.canary_fragments.join("");
  for (const fixture of fixtures.cases) {
    const actual = sanitize(materialize(fixture.input, fixtures, canary));
    assert.deepEqual(actual, fixture.expected, fixture.name);
    assert.doesNotMatch(JSON.stringify(actual), new RegExp(canary), fixture.name);
  }
});

test("sanitizer fails closed for cycles, accessors, non-plain and oversized values", () => {
  const cycle = {};
  cycle.self = cycle;
  assert.equal(sanitize(cycle).self, SANITIZER_POLICY.markers.cycle);

  let getterCalled = false;
  const accessor = {};
  Object.defineProperty(accessor, "message", { enumerable: true, get() { getterCalled = true; return "unsafe"; } });
  assert.equal(sanitize(accessor).message, SANITIZER_POLICY.markers.accessor);
  assert.equal(getterCalled, false);

  const accessorArray = [];
  Object.defineProperty(accessorArray, 0, { enumerable: true, get() { getterCalled = true; return "unsafe"; } });
  assert.equal(sanitize(accessorArray)[0], SANITIZER_POLICY.markers.accessor);
  assert.equal(getterCalled, false);
  assert.equal(sanitize(new Date()), SANITIZER_POLICY.markers.non_plain);

  const deep = {};
  let cursor = deep;
  for (let index = 0; index < SANITIZER_POLICY.limits.max_depth + 2; index += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  assert.match(JSON.stringify(sanitize(deep)), /\[DEPTH_LIMIT\]/);
  assert.equal(sanitize(Array.from({ length: 40 })).at(-1), SANITIZER_POLICY.markers.array);

  const hostile = new Proxy({}, { getPrototypeOf() { throw new Error("prototype trap"); } });
  assert.equal(classifyFailure(hostile).toContract().code, "INTERNAL_ERROR");
});

test("header and provider error sanitizers contain hostile Proxy traps", () => {
  const traps = [
    new Proxy({}, { getPrototypeOf() { throw new Error("prototype trap"); } }),
    new Proxy({}, { ownKeys() { throw new Error("ownKeys trap"); } }),
    new Proxy({}, {
      ownKeys() { return ["X-Request-Id"]; },
      getOwnPropertyDescriptor() { throw new Error("descriptor trap"); }
    })
  ];
  for (const headers of traps) assert.deepEqual(sanitizeHeaders(headers), {});

  let getterCalled = false;
  const providerError = new Proxy({}, {
    getOwnPropertyDescriptor(target, property) {
      if (property === "retryable" || property === "message") throw new Error("descriptor trap");
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
    getPrototypeOf() { throw new Error("prototype trap"); },
    get(target, property) {
      getterCalled = true;
      return Reflect.get(target, property);
    }
  });
  const failure = providerReportedFailure(providerError).toContract();
  assert.equal(failure.code, "PROVIDER_REJECTED");
  assert.equal(failure.retryable, false);
  assert.equal(getterCalled, false);
});

test("upstream authentication status is projected as a Provider failure", () => {
  const rejected = classifyFailure({ status: 401, message: "upstream credentials rejected" }, { stage: "submit" }).toContract();
  assert.deepEqual(rejected, {
    code: "PROVIDER_REJECTED",
    message: "Provider request was rejected",
    retryable: false,
    details: { stage: "submit", provider_status: 401 }
  });
  const unavailable = classifyFailure({ status: 403, message: "upstream credentials unavailable", retryable: true }, { stage: "submit" }).toContract();
  assert.equal(unavailable.code, "PROVIDER_UNAVAILABLE");
  assert.equal(unavailable.message, "Provider request was rejected");
  assert.equal(unavailable.retryable, true);
  assert.equal(unavailable.details.provider_status, 403);
});

test("error contracts and log values expose only sanitized allowlisted diagnostics", () => {
  const canary = ["SENSITIVE_", "CANARY"].join("");
  const workerError = new WorkerError("PROVIDER_UNAVAILABLE", "x".repeat(480) + " token=" + canary, {
    retryable: true,
    details: {
      stage: "poll",
      provider_status: 503,
      headers: { Authorization: "Bearer " + canary },
      raw: { password: canary }
    },
    cause: new Error("Bearer " + canary)
  });
  const contract = workerError.toContract();
  assert.deepEqual(Object.keys(contract).sort(), ["code", "details", "message", "retryable"]);
  assert.deepEqual(contract.details, { stage: "poll", provider_status: 503 });
  assert.doesNotMatch(JSON.stringify(contract), new RegExp(canary));

  const logged = sanitizeForLog({
    error: workerError,
    headers: { Authorization: "Bearer " + canary, "X-Request-Id": "req-log-001" }
  });
  assert.deepEqual(logged.headers, { "X-Request-Id": "req-log-001" });
  assert.doesNotMatch(JSON.stringify(logged), new RegExp(canary));
  const unknown = sanitizeErrorContract({ code: "provider_raw", message: canary, retryable: true });
  assert.equal(unknown.code, "INTERNAL_ERROR");
  assert.doesNotMatch(JSON.stringify(unknown), new RegExp(canary));
});

function materialize(value, fixtures, canary) {
  if (typeof value === "string") {
    let result = value.replaceAll(fixtures.placeholder, canary);
    for (const [placeholder, fragments] of Object.entries(fixtures.synthetic_value_fragments ?? {})) {
      result = result.replaceAll(placeholder, fragments.join("").replaceAll(fixtures.placeholder, canary));
    }
    return result;
  }
  if (Array.isArray(value)) return value.map((item) => materialize(item, fixtures, canary));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, materialize(item, fixtures, canary)]));
  }
  return value;
}
