import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

const DEFAULT_HIGH_WATER_MARK = 64 * 1024;

export async function hashFile(file, options = {}) {
  const signal = options.signal;
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  const stream = createReadStream(file, { highWaterMark: options.highWaterMark ?? DEFAULT_HIGH_WATER_MARK });
  const abort = () => stream.destroy(abortReason(signal));
  signal?.addEventListener("abort", abort, { once: true });
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      bytes += chunk.length;
      hash.update(chunk);
      options.onChunk?.(chunk.length);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  return { bytes, sha256: hash.digest("hex") };
}

export function hashJson(value) {
  const canonical = canonicalJson(value);
  return createHash("sha256").update(canonical).digest("hex");
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function abortReason(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("Renderer operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}
