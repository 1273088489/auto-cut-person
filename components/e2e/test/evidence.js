import assert from "node:assert/strict";

export function scenario(component, fixture, expected, actual, category = "passed") {
  return {
    component,
    fixture,
    expected,
    actual,
    category
  };
}

export function failureScenario(component, fixture, expected, actual) {
  return scenario(component, fixture, expected, actual, "failed");
}

export function assertScenario(result, expected, context) {
  assert.deepEqual(result, expected, JSON.stringify({ ...context, actual: result }, null, 2));
}

export function assertSafeEvidence(value, context = {}) {
  walk(value, [], {
    component: context.component ?? value?.component ?? "components/e2e",
    fixture: context.fixture ?? value?.fixture ?? "inline evidence",
    expected: context.expected ?? value?.expected ?? "no credentials, unsafe URLs, or sensitive fields"
  });
}

function message(context, actual) {
  return JSON.stringify({ ...context, actual, category: "failed" });
}

function walk(value, path, context) {
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (/^(api[_-]?key|secret|password|authorization|access[_-]?token|result[_-]?url|signed[_-]?url)$/i.test(key)) {
        assert.equal(child, "[REDACTED]", message(context, `unredacted sensitive field at ${[...path, key].join(".")}`));
        continue;
      }
      walk(child, [...path, key], context);
    }
    return;
  }
  if (typeof value !== "string") return;
  if (/\bsk-[A-Za-z0-9]{12,}\b|\bBearer\s+[A-Za-z0-9._-]+\b|(?:api[_-]?key|secret|password|authorization|access[_-]?token)\s*[:=]\s*[A-Za-z0-9._-]+/i.test(value)) {
    throw new assert.AssertionError({ message: message(context, `credential-like value at ${path.join(".")}`) });
  }
  if (!value.startsWith("http")) return;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new assert.AssertionError({ message: message(context, `malformed URL at ${path.join(".")}`) });
  }
  assert.equal(url.protocol, "https:", message(context, `non-HTTPS URL at ${path.join(".")}`));
  assert.equal(url.username, "", message(context, `URL userinfo at ${path.join(".")}`));
  assert.equal(url.password, "", message(context, `URL userinfo at ${path.join(".")}`));
  assert.equal(url.search, "", message(context, `URL query at ${path.join(".")}`));
  assert.equal(url.hash, "", message(context, `URL fragment at ${path.join(".")}`));
  assert.ok(url.hostname === "localhost" || url.hostname.endsWith(".invalid"), message(context, `non-fixture host at ${path.join(".")}`));
}

export function report(evidence) {
  process.stdout.write(`${JSON.stringify(evidence)}\n`);
}
