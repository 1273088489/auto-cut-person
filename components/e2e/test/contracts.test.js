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
const fixtureNames = ["llm-request", "llm-response", "image-request", "image-response", "video-request", "video-response", "error-response", "provider-capabilities", "provider-capabilities-deepseek", "job-state-changed-event", "approval-rejected"];

async function readJson(file) { return JSON.parse(await readFile(file, "utf8")); }
const sorted = (values) => [...values].sort();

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
  const approvalValidator = ajv.compile({ $ref: `${controlPlane.$id}#/$defs/Approval` });
  const approvalBase = {
    id: "approval-synthetic", workspace_id: "workspace-synthetic", revision_id: "revision-synthetic",
    render_task_id: "task-synthetic", created_at: "2026-07-19T00:00:00.000Z"
  };
  for (const state of ["approved", "rejected", "revoked"]) {
    const approval = { ...approvalBase, state };
    if (state !== "revoked") approval.decided_by_subject_id = "subject-synthetic";
    assert.equal(approvalValidator(approval), true);
  }
  assert.equal(approvalValidator({ ...approvalBase, state: "approved", decided_by_subject_id: null }), false, "legacy approval must omit null decision subject");
  const validators = {
    "llm-request": ajv.compile({ $ref: `${generation.$id}#/$defs/LlmGenerationRequest` }),
    "image-request": ajv.compile({ $ref: `${generation.$id}#/$defs/ImageGenerationRequest` }),
    "video-request": ajv.compile({ $ref: `${generation.$id}#/$defs/VideoGenerationRequest` }),
    "llm-response": ajv.compile({ $ref: `${generation.$id}#/$defs/GenerationJob` }),
    "image-response": ajv.compile({ $ref: `${generation.$id}#/$defs/GenerationJob` }),
    "video-response": ajv.compile({ $ref: `${generation.$id}#/$defs/GenerationJob` }),
    "error-response": ajv.compile({ $ref: `${error.$id}#/$defs/ErrorResponse` }),
    "provider-capabilities": ajv.compile({ $ref: `${provider.$id}#/$defs/ProviderCapabilityDeclaration` }),
    "provider-capabilities-deepseek": ajv.compile({ $ref: `${provider.$id}#/$defs/ProviderCapabilityDeclaration` }),
    "job-state-changed-event": ajv.compile({ $ref: `${event.$id}#/$defs/EventEnvelope` }),
    "approval-rejected": approvalValidator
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
  for (const route of [
    "/v1/workspaces/{workspaceId}",
    "/v1/workspaces/{workspaceId}/assets/{assetId}",
    "/v1/workspaces/{workspaceId}/assets/{assetId}/upload/complete",
    "/v1/workspaces/{workspaceId}/assets/{assetId}/upload/abort",
    "/v1/workspaces/{workspaceId}/projects/{projectId}",
    "/v1/workspaces/{workspaceId}/projects/{projectId}/description-suggestions",
    "/v1/workspaces/{workspaceId}/projects/{projectId}/storyboard-generations",
    "/v1/workspaces/{workspaceId}/projects/{projectId}/candidate-generations",
    "/v1/workspaces/{workspaceId}/generation-capabilities",
    "/v1/workspaces/{workspaceId}/tasks/{taskId}",
    "/v1/workspaces/{workspaceId}/tasks/{taskId}/retry",
    "/v1/workspaces/{workspaceId}/approvals",
    "/v1/workspaces/{workspaceId}/approvals/{approvalId}",
    "/v1/workspaces/{workspaceId}/exports",
    "/v1/workspaces/{workspaceId}/exports/{exportId}",
    "/v1/workspaces/{workspaceId}/exports/{exportId}/status"
  ]) assert.ok(documents[1].paths[route], context(`workflow path ${route}`, "missing"));
  const controlSchemas = await readJson(path.join(contracts, "schemas/v1/control-plane.schema.json"));
  for (const schemaName of ["UploadIntent", "MediaPreview", "CaptionTrack", "TaskProgress", "TaskStage", "WorkflowProjection", "ProjectBrief", "ProjectWithCurrentRevision", "DescriptionSuggestion", "StoryboardSuggestion", "TaskSuccessEffect", "GenerationTask"]) {
    assert.ok(controlSchemas.$defs[schemaName], context(`control-plane schema ${schemaName}`, "missing"));
  }
});

test("error schema, registry, and sanitizer publish one exact code allowlist", async () => {
  const schema = await readJson(path.join(contracts, "schemas/v1/error.schema.json"));
  const registry = parseYaml(await readFile(path.join(contracts, "errors/v1/error-codes.yaml"), "utf8"));
  const policy = await readJson(path.join(contracts, "security/v1/sanitizer-policy.json"));
  const schemaCodes = schema.$defs.Error.properties.code.enum;
  const registryCodes = Object.keys(registry.codes);

  assert.deepEqual(sorted(registryCodes), sorted(schemaCodes), "error registry must exactly match the error schema enum");
  assert.deepEqual(sorted(policy.public_error_codes), sorted(schemaCodes), "sanitizer public error allowlist must exactly match the error schema enum");
  assert.equal(new Set(schemaCodes).size, schemaCodes.length, "error schema codes must be unique");
  assert.equal(new Set(policy.public_error_codes).size, policy.public_error_codes.length, "sanitizer error codes must be unique");
  for (const [code, definition] of Object.entries(registry.codes)) {
    assert.equal(typeof definition.retryable, "boolean", `${code} retryable must be boolean`);
    assert.ok(Number.isInteger(definition.http_status), `${code} http_status must be an integer`);
  }
});

test("Control Plane OpenAPI fixes authentication, authorization, hiding, and idempotency semantics", async () => {
  const document = parseYaml(await readFile(path.join(contracts, "openapi/v1/control-plane.openapi.yaml"), "utf8"));
  const registry = parseYaml(await readFile(path.join(contracts, "errors/v1/error-codes.yaml"), "utf8"));
  const operations = openapiOperations(document);
  const byId = Object.fromEntries(operations.map(({ operation }) => [operation.operationId, operation]));
  const bearerOperations = operations.filter(({ operation }) =>
    operation.security?.some((requirement) => Object.prototype.hasOwnProperty.call(requirement, "bearerAuth"))
  );

  const badRequest = document.components.responses.BadRequest;
  assert.deepEqual(badRequest["x-error-codes"], ["INVALID_REQUEST"]);
  assert.equal(registry.codes.INVALID_REQUEST.http_status, 400);
  for (const { operation } of operations) {
    assert.equal(operation.responses?.["400"]?.$ref, "#/components/responses/BadRequest", `${operation.operationId} must declare BadRequest`);
    const resolved = resolveResponse(document, operation.responses["400"]);
    assert.deepEqual(resolved["x-error-codes"], ["INVALID_REQUEST"], `${operation.operationId} 400 must declare INVALID_REQUEST`);
  }

  const internalError = document.components.responses.InternalError;
  assert.deepEqual(internalError["x-error-codes"], ["INTERNAL_ERROR"]);
  assert.equal(registry.codes.INTERNAL_ERROR.http_status, 500);
  for (const { operation } of operations) {
    assert.equal(operation.responses?.["500"]?.$ref, "#/components/responses/InternalError", `${operation.operationId} must declare InternalError`);
    const resolved = resolveResponse(document, operation.responses["500"]);
    assert.deepEqual(resolved["x-error-codes"], ["INTERNAL_ERROR"], `${operation.operationId} 500 must declare INTERNAL_ERROR`);
  }

  for (const { operation } of bearerOperations) {
    assert.equal(operation.responses?.["401"]?.$ref, "#/components/responses/Unauthorized", `${operation.operationId} must declare Unauthorized`);
  }

  const expectedRoles = {
    getWorkspace: ["owner", "admin", "member", "viewer"],
    listProjects: ["owner", "admin", "member", "viewer"],
    createProject: ["owner", "admin", "member"],
    updateProject: ["owner", "admin", "member"],
    listRevisions: ["owner", "admin", "member", "viewer"],
    createRevision: ["owner", "admin", "member"],
    createDescriptionSuggestion: ["owner", "admin", "member"],
    createStoryboardGeneration: ["owner", "admin", "member"],
    createCandidateGeneration: ["owner", "admin", "member"],
    listGenerationCapabilities: ["owner", "admin", "member", "viewer"],
    listAssets: ["owner", "admin", "member", "viewer"],
    createAsset: ["owner", "admin", "member"],
    getAsset: ["owner", "admin", "member", "viewer"],
    completeAssetUpload: ["owner", "admin", "member"],
    abortAssetUpload: ["owner", "admin", "member"],
    listTasks: ["owner", "admin", "member", "viewer"],
    createTask: ["owner", "admin", "member"],
    cancelTask: ["owner", "admin"],
    getTask: ["owner", "admin", "member", "viewer"],
    retryTask: ["owner", "admin", "member"],
    recordApproval: ["owner", "admin"],
    listApprovals: ["owner", "admin", "member", "viewer"],
    getApproval: ["owner", "admin", "member", "viewer"],
    listExports: ["owner", "admin", "member", "viewer"],
    createExport: ["owner", "admin", "member"],
    getExport: ["owner", "admin", "member", "viewer"],
    getExportStatus: ["owner", "admin", "member", "viewer"],
    getExportDownload: ["owner", "admin", "member", "viewer"]
  };
  const workspaceOperationIds = operations
    .filter(({ route, operation }) => route.includes("{workspaceId}") && operation.security?.some((requirement) => "bearerAuth" in requirement))
    .map(({ operation }) => operation.operationId);
  assert.deepEqual(sorted(workspaceOperationIds), sorted(Object.keys(expectedRoles)), "every workspace Bearer operation must publish a role matrix");
  for (const [operationId, roles] of Object.entries(expectedRoles)) {
    assert.deepEqual(byId[operationId]["x-authorized-roles"], roles, `${operationId} role matrix drifted`);
    assert.equal(byId[operationId].responses?.["403"]?.$ref, "#/components/responses/Forbidden", `${operationId} must declare Forbidden`);
    assert.equal(byId[operationId].responses?.["404"]?.$ref, "#/components/responses/NotFound", `${operationId} must hide absent and cross-workspace resources`);
    assert.doesNotMatch(JSON.stringify(roles), /worker/, `${operationId} must not expose the internal worker role`);
  }
  assert.deepEqual(byId.getPrincipal["x-authorized-subject-types"], ["user", "service"]);
  assert.deepEqual(byId.createWorkspace["x-authorized-subject-types"], ["user"]);
  assert.equal(byId.createWorkspace.responses?.["403"]?.$ref, "#/components/responses/Forbidden");

  assert.deepEqual(document["x-authorization-policy"].unauthenticated, { http_status: 401, error_code: "AUTHENTICATION_REQUIRED" });
  assert.deepEqual(document["x-authorization-policy"].insufficient_role, { http_status: 403, error_code: "PERMISSION_DENIED" });
  assert.deepEqual(document["x-authorization-policy"].hidden_resource, {
    http_status: 404,
    error_code: "RESOURCE_NOT_FOUND",
    public_message: "Resource not found",
    body_shape: "Identical ErrorResponse without reason-specific details",
    applies_to: ["absent_workspace_membership", "cross_workspace_reference", "unknown_resource"]
  });
  assert.equal(document.components.responses.NotFound["x-public-message"], "Resource not found");
  assert.equal(document.components.responses.NotFound["x-details-policy"], "forbidden");
  assert.match(document["x-contract-rules"].principal_source, /trusted authentication verifier validates the Bearer token and injects immutable subject and claims before the handler/);
  assert.deepEqual(document["x-contract-rules"].forbidden_principal_sources, ["request_body", "query", "x-actor-id", "x-user-id", "x-subject-id"]);

  const idempotentOperations = ["createWorkspace", "createProject", "updateProject", "createRevision", "createAsset", "createTask", "createDescriptionSuggestion", "createStoryboardGeneration", "createCandidateGeneration", "recordApproval", "createExport", "completeAssetUpload", "abortAssetUpload", "retryTask"];
  for (const operationId of idempotentOperations) {
    const operation = byId[operationId];
    assert.ok(operation.parameters?.some((parameter) => parameter.$ref === "#/components/parameters/IdempotencyKey"), `${operationId} must require Idempotency-Key`);
    const conflict = resolveResponse(document, operation.responses?.["409"]);
    assert.ok(conflict?.["x-error-codes"]?.includes("IDEMPOTENCY_CONFLICT"), `${operationId} 409 must declare IDEMPOTENCY_CONFLICT`);
  }

  const downloadConflict = resolveResponse(document, byId.getExportDownload.responses?.["409"]);
  assert.deepEqual(downloadConflict["x-error-codes"], ["APPROVAL_REQUIRED"]);
  const unavailable = resolveResponse(document, byId.getExportDownload.responses?.["503"]);
  assert.deepEqual(unavailable["x-error-codes"], ["DEPENDENCY_UNAVAILABLE"]);
  assert.deepEqual(resolveResponse(document, byId.createTask.responses?.["409"])["x-error-codes"], ["IDEMPOTENCY_CONFLICT", "STALE_REVISION"]);
  assert.deepEqual(resolveResponse(document, byId.retryTask.responses?.["409"])["x-error-codes"], ["IDEMPOTENCY_CONFLICT", "INVALID_STATE_TRANSITION", "STALE_REVISION"]);
  assert.deepEqual(resolveResponse(document, byId.recordApproval.responses?.["409"])["x-error-codes"], ["IDEMPOTENCY_CONFLICT", "STALE_REVISION", "INVALID_STATE_TRANSITION"]);
  assert.deepEqual(byId.recordApproval["x-authorized-subject-types"], ["user"]);

  for (const { operation } of operations) {
    for (const [status, response] of Object.entries(operation.responses ?? {})) {
      const resolved = resolveResponse(document, response);
      for (const code of resolved?.["x-error-codes"] ?? []) {
        assert.equal(registry.codes[code]?.http_status, Number(status), `${operation.operationId} maps ${code} to the wrong HTTP status`);
      }
    }
  }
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

test("NXT-014 project brief, structured output, fencing, and provider boundaries are closed", async () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const name of schemaNames) ajv.addSchema(await readJson(path.join(contracts, "schemas/v1", `${name}.schema.json`)));
  const control = "https://contracts.auto-cut.invalid/schemas/v1/control-plane.schema.json";
  const brief = ajv.compile({ $ref: `${control}#/$defs/ProjectBrief` });
  const storyboard = ajv.compile({ $ref: `${control}#/$defs/StoryboardSuggestion` });
  const task = ajv.compile({ $ref: `${control}#/$defs/Task` });
  const generationTask = ajv.compile({ $ref: `${control}#/$defs/GenerationTask` });
  const validBrief = { industry: { value: "retail" }, creative_purpose: { value: "custom", custom_label: "launch" }, target_audience: "local buyers", primary_message: "Fresh today" };
  assert.equal(brief(validBrief), true);
  assert.equal(brief({ ...validBrief, industry: { value: "custom" } }), false, "custom category requires a label");
  assert.equal(brief({ ...validBrief, industry: { value: "retail", custom_label: "no" } }), false, "known category rejects a custom label");
  const scene = { purpose: "hook", duration_seconds: 4, visual: "counter", narration: "Fresh today" };
  const direction = { label: "warm", summary: "Morning warmth", mood: "friendly" };
  const validStoryboard = { scenes: Array.from({ length: 4 }, () => scene), directions: Array.from({ length: 3 }, () => direction) };
  assert.equal(storyboard(validStoryboard), true);
  assert.equal(storyboard({ ...validStoryboard, scenes: validStoryboard.scenes.slice(0, 3) }), false, "storyboard needs exactly four scenes");
  assert.equal(storyboard({ ...validStoryboard, directions: [...validStoryboard.directions, direction] }), false, "storyboard needs exactly three directions");
  assert.equal(storyboard({ ...validStoryboard, scenes: [{ ...scene, id: "provider-id" }, ...validStoryboard.scenes.slice(1)] }), false, "model output cannot set internal IDs");
  const baseTask = { id: "task-1", workspace_id: "ws-1", revision_id: "rev-1", revision_version: 2, fencing_token: 2, type: "generation", operation: "candidate_generation", state: "succeeded", attempt: 1, created_at: "2026-07-21T00:00:00Z", updated_at: "2026-07-21T00:00:00Z", effect: { kind: "candidate_asset", candidate_asset_id: "asset-1", receipt_id: "receipt-1", revision_id: "rev-1", revision_version: 2, fencing_token: 2, storyboard_task_id: "task-storyboard-1", direction_index: 1 } };
  assert.equal(task(baseTask), true);
  assert.equal(generationTask(baseTask), true);
  assert.equal(generationTask({ ...baseTask, revision_version: undefined }), false, "generation response requires revision version and fence");
  assert.equal(task({ ...baseTask, state: "failed" }), false, "effect only publishes with success");
  assert.equal(task({ ...baseTask, operation: "description_suggestion" }), false, "operation and effect must agree");
  assert.equal(task({ ...baseTask, effect: { ...baseTask.effect, result_url: "https://provider.invalid/result" } }), false, "effect rejects provider URLs");
  assert.equal(task({ ...baseTask, effect: { ...baseTask.effect, raw_provider_response: {} } }), false, "effect rejects provider payloads");
  assert.equal(task({ ...baseTask, effect: { ...baseTask.effect, authorization: "synthetic" } }), false, "effect rejects credentials");
  const provider = await readJson(path.join(contracts, "schemas/v1/provider.schema.json"));
  const capability = ajv.compile({ $ref: `${provider.$id}#/$defs/ProviderCapabilityDeclaration` });
  assert.equal(capability({ provider: "future-provider", declaration_version: "1.0", contract_version: "v1", published_at: "2026-07-21T00:00:00Z", capabilities: [{ kind: "llm", models: ["future-v1"], operations: ["submit"] }] }), true, "identifier is extensible");
  assert.equal(capability({ provider: "bad_provider", declaration_version: "1.0", contract_version: "v1", published_at: "2026-07-21T00:00:00Z", capabilities: [{ kind: "llm", models: ["future-v1"], operations: ["submit"] }] }), false, "identifier syntax is controlled");
  const openapi = parseYaml(await readFile(path.join(contracts, "openapi/v1/control-plane.openapi.yaml"), "utf8"));
  for (const route of ["/v1/workspaces/{workspaceId}/projects/{projectId}/description-suggestions", "/v1/workspaces/{workspaceId}/projects/{projectId}/storyboard-generations", "/v1/workspaces/{workspaceId}/projects/{projectId}/candidate-generations"]) {
    assert.deepEqual(resolveResponse(openapi, openapi.paths[route].post.responses["422"])["x-error-codes"], ["UNSUPPORTED_CAPABILITY"], `${route} rejects undeclared provider capability`);
  }
  report(scenario("components/contracts", "NXT-014", "closed brief, model output, task effect, and extensible provider contracts", "negative cases rejected", "passed"));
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

function openapiOperations(document) {
  const methods = new Set(["get", "post", "put", "patch", "delete"]);
  return Object.entries(document.paths).flatMap(([route, pathItem]) =>
    Object.entries(pathItem)
      .filter(([method]) => methods.has(method))
      .map(([method, operation]) => ({ route, method, operation }))
  );
}

function resolveResponse(document, response) {
  if (!response?.$ref) return response;
  const prefix = "#/components/responses/";
  assert.ok(response.$ref.startsWith(prefix), `unsupported response ref ${response.$ref}`);
  return document.components.responses[response.$ref.slice(prefix.length)];
}
