function mergeVary(value, token) {
  const values = (Array.isArray(value) ? value : [value])
    .flatMap((entry) => typeof entry === "string" ? entry.split(",") : [])
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!values.some((entry) => entry.toLowerCase() === token.toLowerCase())) values.push(token);
  return values.join(", ");
}

export function createCorsPolicy(configuration = "") {
  const allowedOrigins = new Set();
  for (const entry of configuration.split(",").map((value) => value.trim()).filter(Boolean)) {
    let parsed;
    try { parsed = new URL(entry); } catch { throw new Error("OBJECT_GATEWAY_CORS_ORIGINS must contain only HTTP(S) origins"); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.origin !== entry) {
      throw new Error("OBJECT_GATEWAY_CORS_ORIGINS must contain only HTTP(S) origins");
    }
    allowedOrigins.add(parsed.origin);
  }

  const originHeaders = (origin, vary) => {
    const headers = {};
    if (origin) headers.Vary = mergeVary(vary, "Origin");
    if (origin && allowedOrigins.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
    return headers;
  };

  return {
    preflightHeaders(origin) {
      const headers = originHeaders(origin);
      if (!headers["Access-Control-Allow-Origin"]) return headers;
      return {
        ...headers,
        "Access-Control-Allow-Methods": "GET, PUT, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Amz-Date, X-Amz-Content-Sha256",
        "Access-Control-Max-Age": "600"
      };
    },

    responseHeaders(upstreamHeaders, origin) {
      const headers = Object.fromEntries(
        Object.entries(upstreamHeaders).filter(([name]) => !name.toLowerCase().startsWith("access-control-"))
      );
      const cors = originHeaders(origin, headers.vary ?? headers.Vary);
      if (cors.Vary) {
        delete headers.vary;
        delete headers.Vary;
      }
      if (cors["Access-Control-Allow-Origin"]) cors["Access-Control-Expose-Headers"] = "ETag";
      return { ...headers, ...cors };
    }
  };
}
