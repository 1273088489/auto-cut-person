/**
 * Provider boundary used by the worker. Implementations keep provider payloads
 * behind this interface and return normalized states and errors only.
 */
export class Provider {
  async submit(_request) {
    throw new Error("Provider.submit must be implemented");
  }

  async status(_reference) {
    throw new Error("Provider.status must be implemented");
  }

  async result(_reference) {
    throw new Error("Provider.result must be implemented");
  }

  async cancel(_reference) {
    throw new Error("Provider.cancel must be implemented");
  }

  async verifyWebhook(_rawBody, _headers) {
    throw new Error("Provider.verifyWebhook must be implemented");
  }
}

export const PROVIDER_STATES = Object.freeze([
  "queued",
  "in_progress",
  "completed",
  "succeeded",
  "failed",
  "cancelled",
  "expired"
]);

export function assertProvider(provider) {
  for (const method of ["submit", "status", "result", "cancel", "verifyWebhook"]) {
    if (typeof provider?.[method] !== "function") {
      throw new TypeError(`provider.${method} must be a function`);
    }
  }
  return provider;
}
