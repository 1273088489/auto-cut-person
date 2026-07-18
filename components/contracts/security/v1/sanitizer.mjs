import { readFileSync } from "node:fs";

export const SANITIZER_POLICY = Object.freeze(
  JSON.parse(readFileSync(new URL("./sanitizer-policy.json", import.meta.url), "utf8"))
);

const NORMALIZED_SENSITIVE_KEYS = new Set(SANITIZER_POLICY.sensitive_keys);
const SENSITIVE_KEY_SUFFIXES = [...NORMALIZED_SENSITIVE_KEYS].filter((key) => key !== "key");
const HEADER_CONTAINERS = new Set(SANITIZER_POLICY.header_container_keys);
const SAFE_HEADERS = new Set(SANITIZER_POLICY.safe_headers);
const SENSITIVE_QUERY_KEYS = new Set(SANITIZER_POLICY.sensitive_query_keys);
const SENSITIVE_QUERY_SUFFIXES = [...SENSITIVE_QUERY_KEYS].filter((key) => key !== "key");
const PUBLIC_ERROR_CODES = new Set(SANITIZER_POLICY.public_error_codes);
const PUBLIC_DETAIL_FIELDS = new Set(SANITIZER_POLICY.public_detail_fields);

export function sanitize(value) {
  return walk(value, 0, { nodes: 0, seen: new WeakSet() });
}

export function sanitizeForLog(value) {
  return sanitize(value);
}

export function sanitizeHeaders(headers) {
  try {
    if (!isPlainObject(headers)) return {};
    const result = {};
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(headers))) {
      if (!SAFE_HEADERS.has(name.toLowerCase()) || isAccessor(descriptor)) continue;
      result[name] = sanitize(descriptor.value);
    }
    return result;
  } catch {
    return {};
  }
}

export function sanitizeErrorContract(error, fallbackMessage = "Unexpected component failure") {
  const source = safeRecord(error, ["code", "message", "retryable", "retry_after_seconds", "request_id", "details"]);
  const code = PUBLIC_ERROR_CODES.has(source.code) ? source.code : "INTERNAL_ERROR";
  const message = redactString(
    typeof source.message === "string" ? source.message : fallbackMessage,
    SANITIZER_POLICY.limits.max_error_message_length
  );
  const result = { code, message: message || fallbackMessage, retryable: source.retryable === true };
  if (Number.isInteger(source.retry_after_seconds) && source.retry_after_seconds >= 1 && source.retry_after_seconds <= 86400) {
    result.retry_after_seconds = source.retry_after_seconds;
  }
  if (typeof source.request_id === "string") {
    result.request_id = redactString(source.request_id, 128);
  }
  const details = sanitizeDetails(source.details);
  if (Object.keys(details).length > 0) result.details = details;
  return result;
}

export function redactString(value, maxLength = SANITIZER_POLICY.limits.max_string_length) {
  if (typeof value !== "string") return SANITIZER_POLICY.markers.unsupported;
  let result = redactPem(value);
  result = redactUrls(result);
  result = redactCredentialSchemes(result);
  result = redactAssignments(result);
  result = redactJwt(result);
  result = redactSecretPrefixes(result);
  if (result.length > maxLength) {
    result = result.slice(0, Math.max(0, maxLength - SANITIZER_POLICY.markers.truncated.length)) + SANITIZER_POLICY.markers.truncated;
  }
  return result;
}

function walk(value, depth, context) {
  context.nodes += 1;
  if (context.nodes > SANITIZER_POLICY.limits.max_nodes) return SANITIZER_POLICY.markers.nodes;
  if (typeof value === "string") return redactString(value);
  if (value === null || ["boolean", "number"].includes(typeof value)) return value;
  if (["undefined", "bigint", "symbol", "function"].includes(typeof value)) return SANITIZER_POLICY.markers.unsupported;
  if (depth >= SANITIZER_POLICY.limits.max_depth) return SANITIZER_POLICY.markers.depth;
  if (context.seen.has(value)) return SANITIZER_POLICY.markers.cycle;
  context.seen.add(value);
  try {
    if (Array.isArray(value)) return sanitizeArray(value, depth, context);
    if (value instanceof Error) return sanitizeErrorObject(value, depth, context);
    if (!isPlainObject(value)) return SANITIZER_POLICY.markers.non_plain;
    return sanitizeObject(value, depth, context);
  } catch {
    return SANITIZER_POLICY.markers.accessor;
  } finally {
    context.seen.delete(value);
  }
}

function sanitizeArray(value, depth, context) {
  const limit = SANITIZER_POLICY.limits.max_array_items;
  const count = Math.min(value.length, limit);
  const result = [];
  for (let index = 0; index < count; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor) {
      result.push(null);
    } else if (isAccessor(descriptor)) {
      result.push(SANITIZER_POLICY.markers.accessor);
    } else {
      result.push(walk(descriptor.value, depth + 1, context));
    }
  }
  if (value.length > limit) result[limit - 1] = SANITIZER_POLICY.markers.array;
  return result;
}

function sanitizeObject(value, depth, context) {
  const descriptors = Object.entries(Object.getOwnPropertyDescriptors(value));
  const limit = SANITIZER_POLICY.limits.max_object_keys;
  const truncated = descriptors.length > limit;
  const selected = descriptors.slice(0, truncated ? limit - 1 : limit);
  const result = {};
  for (const [key, descriptor] of selected) {
    if (isAccessor(descriptor)) {
      result[key] = SANITIZER_POLICY.markers.accessor;
      continue;
    }
    const normalizedKey = normalizeKey(key);
    if (isSensitiveKey(normalizedKey)) {
      result[key] = SANITIZER_POLICY.replacement;
    } else if (isHeaderContainer(normalizedKey)) {
      result[key] = sanitizeHeaders(descriptor.value);
    } else {
      result[key] = walk(descriptor.value, depth + 1, context);
    }
  }
  if (truncated) result._sanitizer = SANITIZER_POLICY.markers.object;
  return result;
}

function sanitizeErrorObject(error, depth, context) {
  const source = errorFields(error);
  const result = {};
  for (const key of ["name", "message", "code", "status", "statusCode", "retryable", "details", "cause"]) {
    if (!(key in source)) continue;
    result[key] = walk(source[key], depth + 1, context);
  }
  return result;
}

function errorFields(error) {
  return safeRecord(error, ["name", "message", "code", "status", "statusCode", "retryable", "details", "cause"], Error.prototype);
}

function sanitizeDetails(details) {
  if (!isPlainObject(details)) return {};
  const result = {};
  const descriptors = Object.entries(Object.getOwnPropertyDescriptors(details));
  for (const [key, descriptor] of descriptors) {
    if (Object.keys(result).length >= SANITIZER_POLICY.limits.max_details) break;
    if (!PUBLIC_DETAIL_FIELDS.has(key) || isAccessor(descriptor)) continue;
    const value = descriptor.value;
    if (typeof value === "string") result[key] = redactString(value, 500);
    else if (typeof value === "number" || typeof value === "boolean") result[key] = value;
  }
  return result;
}

function redactUrls(value) {
  return value.replace(/https?:\/\/[^\s<>"']+/gi, (candidate) => sanitizeUrl(candidate));
}

function sanitizeUrl(candidate) {
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return "[REDACTED-URL]";
  }
  if (url.username || url.password) {
    url.username = SANITIZER_POLICY.replacement;
    url.password = "";
  }
  for (const key of [...url.searchParams.keys()]) {
    if (isSensitiveQueryKey(normalizeKey(key))) url.searchParams.set(key, SANITIZER_POLICY.replacement);
  }
  return url.toString();
}

function redactCredentialSchemes(value) {
  const schemes = SANITIZER_POLICY.credential_schemes.join("|");
  return value.replace(new RegExp(`\\b(${schemes})\\s+[^\\s,;]+`, "gi"), "$1 [REDACTED]");
}

function redactAssignments(value) {
  const names = SANITIZER_POLICY.assignment_names.map(escapeRegex).join("|");
  const json = new RegExp(`(["'](?:${names})["']\\s*:\\s*["'])[^"']*(["'])`, "gi");
  const assigned = new RegExp(`\\b(${names})(\\s*[:=]\\s*)(?:["'])?[^\\s,;&?#"'}]+(?:["'])?`, "gi");
  return value.replace(json, "$1[REDACTED]$2").replace(assigned, "$1$2[REDACTED]");
}

function redactJwt(value) {
  return value.replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, SANITIZER_POLICY.replacement);
}

function redactSecretPrefixes(value) {
  value = value.replace(new RegExp(SANITIZER_POLICY.synthetic_canary_pattern, "g"), SANITIZER_POLICY.replacement);
  for (const prefix of SANITIZER_POLICY.secret_prefixes) {
    value = value.replace(new RegExp(`\\b${escapeRegex(prefix)}[A-Za-z0-9_-]{8,}\\b`, "g"), SANITIZER_POLICY.replacement);
  }
  return value;
}

function redactPem(value) {
  return value.replace(/-----?BEGIN [A-Z ]*PRIVATE KEY-----?[\s\S]*?-----?END [A-Z ]*PRIVATE KEY-----?/gi, SANITIZER_POLICY.replacement)
    .replace(/\bBEGIN [A-Z ]*PRIVATE KEY\b[\s\S]*?\bEND [A-Z ]*PRIVATE KEY\b/gi, SANITIZER_POLICY.replacement);
}

function normalizeKey(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveKey(normalizedKey) {
  return NORMALIZED_SENSITIVE_KEYS.has(normalizedKey) ||
    SENSITIVE_KEY_SUFFIXES.some((candidate) => normalizedKey.endsWith(candidate));
}

function isHeaderContainer(normalizedKey) {
  return HEADER_CONTAINERS.has(normalizedKey) || normalizedKey.endsWith("headers");
}

function isSensitiveQueryKey(normalizedKey) {
  return SENSITIVE_QUERY_KEYS.has(normalizedKey) ||
    SENSITIVE_QUERY_SUFFIXES.some((candidate) => normalizedKey.endsWith(candidate));
}

function safeRecord(value, keys, fallbackPrototype = null) {
  if (!value || typeof value !== "object") return {};
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result = {};
    for (const key of keys) {
      const descriptor = descriptors[key] ?? (fallbackPrototype ? Object.getOwnPropertyDescriptor(fallbackPrototype, key) : null);
      if (descriptor && !isAccessor(descriptor)) result[key] = descriptor.value;
    }
    return result;
  } catch {
    return {};
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isAccessor(descriptor) {
  return typeof descriptor?.get === "function" || typeof descriptor?.set === "function";
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
