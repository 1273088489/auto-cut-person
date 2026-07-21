import { WorkerError } from "./errors.js";
import { assertProvider } from "./provider.js";

/** Selects a reviewed adapter by the capability declared on a worker request. */
export class ProviderRegistry {
  constructor({ providers = [] } = {}) {
    this.entries = providers.map((entry) => normalizeEntry(entry));
    if (this.entries.length === 0) throw new TypeError("providers must contain at least one provider");
  }

  resolve(request) {
    const provider = required(request?.provider, "provider");
    const model = required(request?.model, "model");
    const kind = required(request?.kind, "kind");
    const entry = this.entries.find((candidate) => candidate.provider === provider &&
      candidate.kinds.includes(kind) && candidate.models.includes(model));
    if (!entry) throw new WorkerError("UNSUPPORTED_CAPABILITY", "Provider capability is not declared");
    return entry.adapter;
  }
}

function normalizeEntry(entry) {
  const provider = required(entry?.provider, "provider");
  const models = arrayOfStrings(entry?.models, "models");
  const kinds = arrayOfStrings(entry?.kinds, "kinds");
  return { provider, models, kinds, adapter: assertProvider(entry?.adapter) };
}

function required(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${name} is required`);
  return value.trim();
}

function arrayOfStrings(value, name) {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new TypeError(`${name} must contain strings`);
  }
  return [...new Set(value.map((item) => item.trim()))];
}
