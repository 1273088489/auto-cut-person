import { Provider } from "./provider.js";
import { WorkerError } from "./errors.js";

const MODEL = "deepseek-v4-flash";

/** Text-only, non-streaming adapter for the reviewed NXT-016 Gateway endpoint. */
export class DeepSeekProvider extends Provider {
  constructor({ transport } = {}) {
    super();
    if (!transport || typeof transport.deepseekChat !== "function") throw new TypeError("DeepSeek transport is required");
    this.transport = transport;
  }

  async submit(request, { signal } = {}) {
    if (request?.kind !== "llm" || request?.model !== MODEL || !["description_suggestion", "storyboard_generation"].includes(request.operation)) {
      throw new WorkerError("UNSUPPORTED_CAPABILITY", "DeepSeek capability is not declared");
    }
    const response = await this.transport.deepseekChat({
      messages: buildMessages(request),
      max_output_tokens: request.max_output_tokens ?? 4096,
      ...(Number.isFinite(request.deadline_ms) ? { deadline_ms: request.deadline_ms } : {})
    }, { signal });
    const json = validateResult(request.operation, response?.json);
    return { externalJobId: `deepseek:${request.request_id}`, structuredResult: json };
  }

  async status(reference) {
    if (!reference?.structuredResult) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "DeepSeek result reference is invalid");
    return { state: "completed" };
  }

  async result(reference) {
    return { structuredResult: validateResult(reference?.structuredResult?.storyboard ? "storyboard_generation" : "description_suggestion", reference?.structuredResult) };
  }

  async cancel() { return { state: "cancelled" }; }
  async verifyWebhook() { throw new WorkerError("UNSUPPORTED_CAPABILITY", "DeepSeek does not support webhooks"); }
}

function buildMessages(request) {
  if (Array.isArray(request.messages) && request.messages.length > 0) return validateMessages(request.messages);
  const operation = request.operation === "description_suggestion" ? "description suggestion" : "four-scene storyboard with three directions";
  const context = typeof request.prompt === "string" && request.prompt.trim() ? request.prompt.trim() : "Use only the supplied project context.";
  return [
    { role: "system", content: `Return only the closed JSON schema for the ${operation}. Do not include IDs or markdown.` },
    { role: "user", content: context }
  ];
}

function validateMessages(messages) {
  if (messages.length > 16) throw new WorkerError("INVALID_REQUEST", "DeepSeek message count is invalid");
  return messages.map((message) => {
    if (!plain(message) || !["system", "user", "assistant"].includes(message.role) || typeof message.content !== "string" || !message.content.trim() || message.content.length > 100_000) {
      throw new WorkerError("INVALID_REQUEST", "DeepSeek messages are invalid");
    }
    return { role: message.role, content: message.content };
  });
}

function validateResult(operation, value) {
  if (operation === "description_suggestion") {
    if (!plain(value) || keys(value, ["base_description", "suggested_description"]) || !text(value.base_description, 0, 2000) || !text(value.suggested_description, 1, 2000)) {
      throw new WorkerError("OUTPUT_VALIDATION_FAILED", "DeepSeek description result is invalid");
    }
    return { base_description: value.base_description, suggested_description: value.suggested_description };
  }
  const storyboard = value?.storyboard ?? value;
  if (!plain(storyboard) || keys(storyboard, ["scenes", "directions"]) || !Array.isArray(storyboard.scenes) || storyboard.scenes.length !== 4 || !Array.isArray(storyboard.directions) || storyboard.directions.length !== 3) {
    throw new WorkerError("OUTPUT_VALIDATION_FAILED", "DeepSeek storyboard result requires four scenes and three directions");
  }
  return { storyboard: { scenes: storyboard.scenes.map(scene), directions: storyboard.directions.map(direction) } };
}

function scene(value) {
  if (!plain(value) || keys(value, ["purpose", "duration_seconds", "visual", "narration"]) || !text(value.purpose, 1, 100) || !Number.isInteger(value.duration_seconds) || value.duration_seconds < 1 || value.duration_seconds > 60 || !text(value.visual, 1, 2000) || !text(value.narration, 0, 2000)) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "DeepSeek storyboard scene is invalid");
  return { purpose: value.purpose, duration_seconds: value.duration_seconds, visual: value.visual, narration: value.narration };
}

function direction(value) {
  if (!plain(value) || keys(value, ["label", "summary", "mood"]) || !text(value.label, 1, 100) || !text(value.summary, 1, 1000) || !text(value.mood, 1, 100)) throw new WorkerError("OUTPUT_VALIDATION_FAILED", "DeepSeek storyboard direction is invalid");
  return { label: value.label, summary: value.summary, mood: value.mood };
}

function plain(value) { return value !== null && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null); }
function keys(value, allowed) { return Object.keys(value).some((key) => !allowed.includes(key)); }
function text(value, minimum, maximum) { return typeof value === "string" && value.length >= minimum && value.length <= maximum; }
