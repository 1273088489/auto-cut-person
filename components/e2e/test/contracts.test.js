import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import { assertSafeEvidence, failureScenario, report, scenario } from "./evidence.js";

const root = path.resolve(import.meta.dirname, "../../..");
const contracts = path.join(root, "components/contracts");
const schemaNames = ["generation", "error", "event", "provider", "task-state", "control-plane"];
const fixtureNames = ["llm-request", "llm-response", "image-request", "image-response", "video-request", "video-response", "error-response", "provider-capabilities", "job-state-changed-event"];

async function readJson(file) { return JSON.parse(await readFile(file, "utf8")); }

test("v1 fixtures validate against their normalized schemas and contain only synthetic data", async () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const schemas = await Promise.all(schemaNames.map(async (name) => {
    const schema = await readJson(path.join(contracts, "schemas/v1", `${name}.schema.json`));
    ajv.addSchema(schema);
    return schema;
  }));
  const generation = schemas.find((schema) => schema.$id.endsWith("generation.schema.json"));
  const error = schemas.find((schema) => schema.$id.endsWith("error.schema.json"));
  const provider = schemas.find((schema) => schema.$id.endsWith("provider.schema.json"));
  const event = schemas.find((schema) => schema.$id.endsWith("event.schema.json"));
  const controlPlane = schemas.find((schema) => schema.$id.endsWith("control-plane.schema.json"));
  assert.doesNotThrow(() => ajv.compile({ $ref: `${controlPlane.$id}#/$defs/Task` }));
  const validators = {
    "llm-request": ajv.compile({ $ref: `${generation.$id}#/$defs/LlmGenerationRequest` }),
    "image-request": ajv.compile({ $ref: `${generation.$id}#/$defs/ImageGenerationRequest` }),
    "video-request": ajv.compile({ $ref: `${generation.$id}#/$defs/VideoGenerationRequest` }),
    "llm-response": ajv.compile({ $ref: `${generation.$id}#/$defs/GenerationJob` }),
    "image-response": ajv.compile({ $ref: `${generation.$id}#/$defs/GenerationJob` }),
    "video-response": ajv.compile({ $ref: `${generation.$id}#/$defs/GenerationJob` }),
    "error-response": ajv.compile({ $ref: `${error.$id}#/$defs/ErrorResponse` }),
    "provider-capabilities": ajv.compile({ $ref: `${provider.$id}#/$defs/ProviderCapabilityDeclaration` }),
    "job-state-changed-event": ajv.compile({ $ref: `${event.$id}#/$defs/EventEnvelope` })
  };
  for (const name of fixtureNames) {
    const fixture = await readJson(path.join(contracts, "fixtures/v1", `${name}.json`));
    const valid = validators[name](fixture);
    const evidence = scenario("components/contracts", name, "valid v1 schema", validators[name].errors, valid ? "passed" : "contract_drift");
    report(evidence);
    assert.equal(valid, true, JSON.stringify(evidence, null, 2));
    assertSafeEvidence(fixture, failureScenario("components/contracts", name, "synthetic fixture without sensitive evidence", fixture));
  }

  const invalidState = JSON.parse(JSON.stringify(await readJson(path.join(contracts, "fixtures/v1/video-response.json"))));
  invalidState.state = "running";
  const stateValidator = ajv.compile({ $ref: "https://contracts.auto-cut.invalid/schemas/v1/generation.schema.json#/$defs/GenerationJob" });
  assert.equal(stateValidator(invalidState), false, "legacy running state must fail contract validation");
});

test("OpenAPI stays normalized, resolves local refs, and exposes no provider credential fields", async () => {
  const documents = await Promise.all(["openapi.yaml", "control-plane.openapi.yaml"].map(async (name) => {
    const file = path.join(contracts, "openapi/v1", name);
    const document = parseYaml(await readFile(file, "utf8"));
    await assertLocalRefsResolvable(document, file);
    return document;
  }));
  const document = documents[0];
  const context = (expected, actual) => JSON.stringify(failureScenario("components/contracts", "openapi/v1/openapi.yaml", expected, actual));
  assert.ok(document.paths["/v1/generations"], context("generation submit path", Object.keys(document.paths)));
  assert.ok(document.paths["/v1/generations/{jobId}"], context("generation status path", Object.keys(document.paths)));
  assert.ok(document.paths["/v1/generations/{jobId}/cancel"], context("generation cancel path", Object.keys(document.paths)));
  const serialized = JSON.stringify(document);
  assert.doesNotMatch(serialized, /(api[_-]?key|secret|password|authorization\s*[:=]|signed_url|result_url)/i, context("no credential or provider response fields", "sensitive field found"));
  assert.match(serialized, /Idempotency-Key/, context("Idempotency-Key declared", "missing"));
  assert.ok(documents[1].paths["/v1/principal"], context("control-plane principal path", "missing"));
  assert.ok(documents[1].paths["/readyz"], context("readiness path", "missing"));
});

test("event fixture rejects provider payload leakage", async () => {
  const event = await readJson(path.join(contracts, "fixtures/v1/job-state-changed-event.json"));
  const leaked = structuredClone(event);
  leaked.data.result_url = "https://provider.invalid/leak.mp4";
  const context = { component: "components/contracts", fixture: "job-state-changed-event.json", expected: "provider payload rejected" };
  assertSafeEvidence(event, context);
  assert.throws(() => assertSafeEvidence(leaked, context), /sensitive field/, JSON.stringify({ ...context, actual: "result_url accepted" }));
  report(scenario("components/contracts", "job-state-changed-event.json", "provider payload rejected", "result_url field rejected", "passed"));
});

test("task-state migration has explicit upgrade and guarded rollback evidence", async () => {
  const up = await readFile(path.join(root, "components/control-plane/migrations/002_contract_reconciliation.sql"), "utf8");
  const down = await readFile(path.join(root, "components/control-plane/migrations/002_contract_reconciliation.down.sql"), "utf8");
  assert.match(up, /LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE/);
  assert.match(up, /UPDATE tasks[\s\S]*status = 'in_progress'/);
  assert.match(up, /tasks_status_contract_check/);
  assert.match(up, /IF NOT EXISTS/);
  for (const state of ["queued", "in_progress", "succeeded", "failed", "cancelled", "expired"]) assert.match(up, new RegExp(`'${state}'`));
  assert.match(down, /rollback refused/);
  assert.match(down, /status IN \('in_progress', 'expired'\)/);
  report(scenario("components/control-plane", "002_contract_reconciliation", "upgrade and guarded rollback are documented", "static SQL evidence", "passed"));
});

async function assertLocalRefsResolvable(value, sourceFile) {
  if (!value || typeof value !== "object") return;
  for (const child of Object.values(value)) await assertLocalRefsResolvable(child, sourceFile);
  if (typeof value.$ref !== "string" || !value.$ref.startsWith(".")) return;
  const [relative, fragment] = value.$ref.split("#");
  const targetFile = path.resolve(path.dirname(sourceFile), relative);
  const target = JSON.parse(await readFile(targetFile, "utf8"));
  if (!fragment) return;
  let current = target;
  for (const token of fragment.replace(/^\//, "").split("/")) {
    if (!token) continue;
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    assert.ok(current && Object.prototype.hasOwnProperty.call(current, key), `unresolved ref ${value.$ref}`);
    current = current[key];
  }
}
