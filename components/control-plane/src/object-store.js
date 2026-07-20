import { createHmac, createHash } from "node:crypto";

const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

/** Minimal S3 SigV4 port used by the control plane. It deliberately exposes
 * only short-lived URLs and HEAD verification; bucket credentials never leave
 * the service boundary. */
export class S3ObjectStore {
  constructor({ endpoint, publicEndpoint = endpoint, bucket, accessKey, secretKey, region = "us-east-1", fetchImpl = fetch, clock = () => new Date() } = {}) {
    if (!endpoint || !bucket || !accessKey || !secretKey) throw new TypeError("S3 object store configuration is incomplete");
    this.endpoint = endpoint.replace(/\/$/, "");
    this.publicEndpoint = publicEndpoint.replace(/\/$/, "");
    this.bucket = bucket;
    this.accessKey = accessKey;
    this.secretKey = secretKey;
    this.region = region;
    this.fetch = fetchImpl;
    this.clock = clock;
  }

  key({ workspaceId, assetId, purpose = "source" }) {
    const safe = (value, field) => {
      if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) throw new TypeError(`${field} is invalid`);
      return value;
    };
    return `private/${safe(workspaceId, "workspaceId")}/${purpose}/${safe(assetId, "assetId")}`;
  }

  signUrl({ key, method = "GET", expiresInSeconds = 900, publicUrl = true, contentType } = {}) {
    if (typeof key !== "string" || key.length === 0 || key.startsWith("/")) throw new TypeError("key is invalid");
    if (!["GET", "PUT", "HEAD"].includes(method)) throw new TypeError("method is invalid");
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 3600) throw new TypeError("expiresInSeconds is invalid");
    const base = publicUrl ? this.publicEndpoint : this.endpoint;
    const url = new URL(`/${awsEncode(this.bucket)}/${key.split("/").map(awsEncode).join("/")}`, `${base}/`);
    const now = this.clock();
    const amzDate = isoAmz(now);
    const date = amzDate.slice(0, 8);
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const credential = `${this.accessKey}/${scope}`;
    url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
    url.searchParams.set("X-Amz-Credential", credential);
    url.searchParams.set("X-Amz-Date", amzDate);
    url.searchParams.set("X-Amz-Expires", String(expiresInSeconds));
    url.searchParams.set("X-Amz-SignedHeaders", contentType ? "content-type;host" : "host");
    const canonical = canonicalRequest(method, url, contentType ? { "content-type": contentType } : {});
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
    url.searchParams.set("X-Amz-Signature", hmac(signingKey(this.secretKey, date, this.region, "s3"), stringToSign));
    return url.toString();
  }

  async head(key) {
    const url = this.signUrl({ key, method: "HEAD", publicUrl: false, expiresInSeconds: 60 });
    const response = await this.fetch(url, { method: "HEAD" });
    if (!response.ok) {
      const error = new Error(`object HEAD failed with ${response.status}`);
      error.code = response.status === 404 ? "OBJECT_NOT_FOUND" : "OBJECT_STORE_UNAVAILABLE";
      throw error;
    }
    return {
      byteSize: Number(response.headers.get("content-length")),
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      etag: response.headers.get("etag")?.replace(/^"|"$/g, "") ?? null
    };
  }

  uploadUrl(key, contentType, expiresInSeconds = 3600) {
    return this.signUrl({ key, method: "PUT", contentType, expiresInSeconds, publicUrl: true });
  }

  downloadUrl(key, expiresInSeconds = 900) {
    return this.signUrl({ key, method: "GET", expiresInSeconds, publicUrl: true });
  }
}

export function createObjectKey(workspaceId, assetId, purpose = "source") {
  return `private/${workspaceId}/${purpose}/${assetId}`;
}

function isoAmz(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function canonicalRequest(method, url, headers) {
  const query = [...url.searchParams.entries()]
    .filter(([key]) => key !== "X-Amz-Signature")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${awsEncode(key)}=${awsEncode(value)}`).join("&");
  const host = url.host;
  const signedHeaders = Object.keys(headers).length > 0 ? `content-type:${headers["content-type"]}\nhost:${host}` : `host:${host}`;
  const names = Object.keys(headers).length > 0 ? "content-type;host" : "host";
  return [method, url.pathname, query, signedHeaders + "\n", names, UNSIGNED_PAYLOAD].join("\n");
}

export function deriveSigningKey(secret, date, region, service) {
  return signingKey(secret, date, region, service);
}

function signingKey(secret, date, region, service) {
  // Each SigV4 derivation step must key off the previous step's raw binary
  // digest, not its hex encoding. Omitting `raw` on the intermediate HMACs
  // produces an invalid signing key that every S3 verifier rejects.
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date, true), region, true), service, true), "aws4_request", true);
}

function hmac(key, value, raw = false) {
  const digest = createHmac("sha256", key).update(value).digest();
  return raw ? digest : digest.toString("hex");
}

function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}
