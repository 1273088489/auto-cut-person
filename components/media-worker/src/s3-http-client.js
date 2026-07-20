import { createHash, createHmac } from "node:crypto";

export class S3CompatibleHttpClient {
  constructor({ endpoint, accessKey, secretKey, region = "us-east-1", timeoutMs = 30_000, fetchImpl = globalThis.fetch, clock = () => new Date(), allowInsecureHttp = false } = {}) {
    let origin;
    try { origin = new URL(endpoint); } catch { throw new TypeError("S3 endpoint is invalid"); }
    const host = origin.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const internalHttp = allowInsecureHttp && origin.protocol === "http:" && (host === "localhost" || host === "127.0.0.1" || host === "::1" || !host.includes("."));
    if ((origin.protocol !== "https:" && !internalHttp) || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
      throw new TypeError("S3 endpoint must be a credential-free origin");
    }
    this.endpoint = origin.toString().replace(/\/$/, "");
    this.host = origin.host;
    this.accessKey = required(accessKey, "accessKey");
    this.secretKey = required(secretKey, "secretKey");
    this.region = identifier(region, "region");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new TypeError("timeoutMs is invalid");
    if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
    if (typeof clock !== "function") throw new TypeError("clock is required");
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
  }

  async putObject({ bucket, key, body, contentType, signal } = {}) {
    const bucketName = identifier(bucket, "bucket");
    const objectKey = objectName(key);
    if (!Buffer.isBuffer(body) && !(body instanceof Uint8Array)) throw new TypeError("body must be bytes");
    const bytes = Buffer.from(body);
    if (bytes.length === 0) throw new TypeError("body must not be empty");
    const mime = required(contentType, "contentType");
    const now = this.clock();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError("clock returned an invalid date");
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const date = amzDate.slice(0, 8);
    const payloadHash = sha256(bytes);
    const path = `/${encodeURIComponent(bucketName)}/${objectKey.split("/").map(encodeURIComponent).join("/")}`;
    const canonicalHeaders = `content-type:${mime.trim()}\nhost:${this.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "content-type;host;x-amz-content-sha256;x-amz-date";
    const canonicalRequest = ["PUT", path, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
    const signature = hmac(signingKey(this.secretKey, date, this.region), stringToSign).toString("hex");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    timeout.unref?.();
    const forwardAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", forwardAbort, { once: true });
    try {
      const response = await this.fetchImpl(this.endpoint + path, {
        method: "PUT",
        headers: {
          Authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
          "Content-Type": mime.trim(),
          "X-Amz-Content-Sha256": payloadHash,
          "X-Amz-Date": amzDate
        },
        body: bytes,
        redirect: "error",
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`S3 object write failed with status ${response.status}`);
      return { etag: response.headers?.get?.("etag") ?? null };
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("S3 object write timed out or was interrupted");
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", forwardAbort);
    }
  }
}

function signingKey(secret, date, region) {
  const dateKey = hmac(`AWS4${secret}`, date);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, "s3");
  return hmac(serviceKey, "aws4_request");
}

function hmac(key, value) {
  return createHmac("sha256", key).update(value).digest();
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function required(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${name} is required`);
  return value;
}

function identifier(value, name) {
  const result = required(value, name);
  if (!/^[A-Za-z0-9._-]+$/.test(result) || result.length > 128) throw new TypeError(`${name} is invalid`);
  return result;
}

function objectName(value) {
  const result = required(value, "key");
  if (result.startsWith("/") || result.endsWith("/") || result.includes("//") || result.split("/").some((part) => part === "." || part === "..")) {
    throw new TypeError("key is invalid");
  }
  return result;
}
