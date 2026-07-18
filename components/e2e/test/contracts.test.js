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
const schemaNames = ["generation", "error", "event", "provider", "task-state"];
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
});

test("OpenAPI stays normalized and exposes no provider credential or raw media response fields", async () => {
  const document = parseYaml(await readFile(path.join(contracts, "openapi/v1/openapi.yaml"), "utf8"));
  const context = (expected, actual) => JSON.stringify(failureScenario("components/contracts", "openapi/v1/openapi.yaml", expected, actual));
  assert.ok(document.paths["/v1/generations"], context("generation submit path", Object.keys(document.paths)));
  assert.ok(document.paths["/v1/generations/{jobId}"], context("generation status path", Object.keys(document.paths)));
  assert.ok(document.paths["/v1/generations/{jobId}/cancel"], context("generation cancel path", Object.keys(document.paths)));
  const serialized = JSON.stringify(document);
  assert.doesNotMatch(serialized, /(api[_-]?key|secret|password|authorization\s*[:=]|signed_url|result_url)/i, context("no credential or provider response fields", "sensitive field found"));
  assert.match(serialized, /Idempotency-Key/, context("Idempotency-Key declared", "missing"));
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
