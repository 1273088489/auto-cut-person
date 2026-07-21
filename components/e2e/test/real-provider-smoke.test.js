import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { failureScenario, report, scenario } from "./evidence.js";

test("real-provider smoke is opt-in, budget-gated, and never logs credentials or full responses", (t) => {
  if (process.env.E2E_REAL_PROVIDER !== "1") {
    const evidence = scenario("components/e2e", "real-provider-smoke", "explicit opt-in", "disabled", "not_run_policy");
    report(evidence);
    t.skip(JSON.stringify(evidence));
    return;
  }
  const context = (expected, actual) => JSON.stringify(failureScenario("components/e2e", "real-provider-smoke", expected, actual));
  assert.equal(process.env.E2E_REAL_PROVIDER_BUDGET, "1", context("E2E_REAL_PROVIDER_BUDGET=1", "gate rejected"));
  assert.equal(process.env.E2E_REAL_PROVIDER_MAX_REQUESTS, "3", context("E2E_REAL_PROVIDER_MAX_REQUESTS=3", "gate rejected"));
  assert.ok(Number.isInteger(Number(process.env.E2E_REAL_PROVIDER_MAX_COST_MICROS)) && Number(process.env.E2E_REAL_PROVIDER_MAX_COST_MICROS) > 0 && Number(process.env.E2E_REAL_PROVIDER_MAX_COST_MICROS) <= 1000, context("positive max cost <= 1000 micros", "invalid or excessive value"));
  assert.ok(Number.isInteger(Number(process.env.E2E_REAL_PROVIDER_TIMEOUT_MS)) && Number(process.env.E2E_REAL_PROVIDER_TIMEOUT_MS) > 0 && Number(process.env.E2E_REAL_PROVIDER_TIMEOUT_MS) <= 5_400_000, context("positive timeout <= 5400000ms", "invalid or excessive value"));
  const artifactDirectory = process.env.E2E_REAL_PROVIDER_ARTIFACT_DIR;
  assert.ok(artifactDirectory && path.isAbsolute(artifactDirectory) && path.resolve(artifactDirectory) !== path.parse(artifactDirectory).root, context("non-root absolute E2E_REAL_PROVIDER_ARTIFACT_DIR", "missing or unsafe directory"));
  assert.ok(process.env.E2E_REAL_PROVIDER_BASE_URL, context("reviewed provider base URL", "missing"));
  let endpoint;
  try {
    endpoint = new URL(process.env.E2E_REAL_PROVIDER_BASE_URL);
  } catch {
    assert.fail(context("valid provider URL", "malformed URL"));
  }
  assert.equal(endpoint.protocol, "https:", context("HTTPS provider endpoint", endpoint.protocol));
  assert.equal(endpoint.username, "", context("provider endpoint without userinfo", "username present"));
  assert.equal(endpoint.password, "", context("provider endpoint without userinfo", "password present"));
  assert.equal(endpoint.search, "", context("provider endpoint without query", "query present"));
  assert.ok(!/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(endpoint.hostname), context("public reviewed provider host", endpoint.hostname));
  assert.ok(process.env.E2E_REAL_PROVIDER_KEY, context("provider key injected through environment", "missing"));
  report(scenario("components/e2e", "real-provider-smoke", "one bounded HTTPS request without response logging", "policy gate only; no network call", "not_run_policy"));
  t.skip("policy gate only: this suite intentionally makes no network request");
});
