export function exponentialBackoff(attempt, {
  initialMs = 1000,
  maxMs = 30_000,
  multiplier = 2,
  jitter = 0.2,
  random = Math.random
} = {}) {
  if (!Number.isInteger(attempt) || attempt < 0) throw new TypeError("attempt must be a non-negative integer");
  if (!Number.isFinite(initialMs) || initialMs < 0) throw new TypeError("initialMs must be non-negative");
  if (!Number.isFinite(maxMs) || maxMs < initialMs) throw new TypeError("maxMs must be at least initialMs");
  if (!Number.isFinite(multiplier) || multiplier < 1) throw new TypeError("multiplier must be at least one");
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw new TypeError("jitter must be between zero and one");
  const base = Math.min(maxMs, initialMs * multiplier ** attempt);
  if (jitter === 0) return base;
  const spread = base * jitter;
  return Math.max(0, Math.round(base - spread + random() * spread * 2));
}
