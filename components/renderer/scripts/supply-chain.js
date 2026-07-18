import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashFile } from "../src/hash.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nodeImageDigest = "b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0";
const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const policy = JSON.parse(await readFile(path.join(root, "toolchain", "linux-x64.json"), "utf8"));
const lockInfo = await hashFile(path.join(root, "package-lock.json"));
const evidenceDir = path.join(root, "supply-chain");
const sbomFile = path.join(evidenceDir, "renderer.spdx.json");
const noticeFile = path.join(evidenceDir, "THIRD_PARTY_NOTICES.md");
const sbom = buildSbom({ packageJson, policy, lockInfo });
const notice = buildNotice(policy);

if (process.argv.includes("--write")) {
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(sbomFile, `${JSON.stringify(sbom, null, 2)}\n`, "utf8");
  await writeFile(noticeFile, notice, "utf8");
  process.stdout.write(`Wrote ${path.relative(root, sbomFile)} and ${path.relative(root, noticeFile)}\n`);
} else {
  const [committedSbom, committedNotice] = await Promise.all([
    readFile(sbomFile, "utf8"),
    readFile(noticeFile, "utf8")
  ]);
  if (committedSbom !== `${JSON.stringify(sbom, null, 2)}\n`) throw new Error("Committed renderer SPDX SBOM is not reproducible; run npm run supply-chain:generate");
  if (committedNotice !== notice) throw new Error("Committed renderer third-party notice is not reproducible; run npm run supply-chain:generate");
  validateSbom(sbom, policy, lockInfo);
  const installedLicense = path.join(root, ".tools", "ffmpeg", policy.id, policy.files.license.path);
  const licenseInfo = await hashFile(installedLicense);
  if (licenseInfo.bytes !== policy.files.license.bytes || licenseInfo.sha256 !== policy.files.license.sha256) {
    throw new Error("Installed FFmpeg license evidence does not match the committed toolchain policy");
  }
  process.stdout.write(`${JSON.stringify({ sbom: path.relative(root, sbomFile), notice: path.relative(root, noticeFile), license: { file: path.relative(root, installedLicense), ...licenseInfo } }, null, 2)}\n`);
}

function buildSbom({ packageJson, policy, lockInfo }) {
  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `${packageJson.name}-${packageJson.version}`,
    documentNamespace: `https://auto-cut.invalid/spdx/renderer/${packageJson.version}/${policy.id}`,
    creationInfo: {
      created: "2026-07-17T13:22:00Z",
      creators: ["Tool: auto-cut-renderer-supply-chain-1.0"]
    },
    packages: [
      {
        SPDXID: "SPDXRef-Package-Renderer",
        name: packageJson.name,
        versionInfo: packageJson.version,
        downloadLocation: "NOASSERTION",
        filesAnalyzed: false,
        licenseConcluded: "NOASSERTION",
        licenseDeclared: "NOASSERTION",
        copyrightText: "NOASSERTION",
        checksums: [{ algorithm: "SHA256", checksumValue: lockInfo.sha256 }],
        supplier: "Organization: AUTO-cut"
      },
      {
        SPDXID: "SPDXRef-Package-Node",
        name: "node",
        versionInfo: "22.17.0-bookworm-slim",
        downloadLocation: "https://hub.docker.com/_/node",
        filesAnalyzed: false,
        licenseConcluded: "NOASSERTION",
        licenseDeclared: "NOASSERTION",
        copyrightText: "NOASSERTION",
        checksums: [{ algorithm: "SHA256", checksumValue: nodeImageDigest }],
        externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: "pkg:docker/node@22.17.0-bookworm-slim" }],
        supplier: "Organization: Node.js Docker Team"
      },
      {
        SPDXID: "SPDXRef-Package-FFmpeg",
        name: policy.source.project,
        versionInfo: policy.release,
        downloadLocation: policy.source.url,
        filesAnalyzed: false,
        licenseConcluded: policy.license,
        licenseDeclared: policy.license,
        copyrightText: "NOASSERTION",
        checksums: [{ algorithm: "SHA256", checksumValue: policy.archive.sha256 }],
        externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: `pkg:github/BtbN/FFmpeg-Builds@${policy.release}` }],
        supplier: "Organization: BtbN/FFmpeg-Builds"
      }
    ],
    relationships: [
      { spdxElementId: "SPDXRef-DOCUMENT", relationshipType: "DESCRIBES", relatedSpdxElement: "SPDXRef-Package-Renderer" },
      { spdxElementId: "SPDXRef-Package-Renderer", relationshipType: "DEPENDS_ON", relatedSpdxElement: "SPDXRef-Package-Node" },
      { spdxElementId: "SPDXRef-Package-Renderer", relationshipType: "DEPENDS_ON", relatedSpdxElement: "SPDXRef-Package-FFmpeg" }
    ]
  };
}

function validateSbom(sbom, policy, lockInfo) {
  if (sbom.spdxVersion !== "SPDX-2.3" || sbom.SPDXID !== "SPDXRef-DOCUMENT") throw new Error("Renderer SBOM document fields are invalid");
  const packages = new Map(sbom.packages.map((item) => [item.SPDXID, item]));
  for (const id of ["SPDXRef-Package-Renderer", "SPDXRef-Package-Node", "SPDXRef-Package-FFmpeg"]) {
    const item = packages.get(id);
    if (!item || !Object.hasOwn(item, "copyrightText") || !item.licenseConcluded || !item.licenseDeclared) {
      throw new Error(`Renderer SBOM package ${id} is missing required SPDX evidence`);
    }
  }
  const renderer = packages.get("SPDXRef-Package-Renderer");
  const node = packages.get("SPDXRef-Package-Node");
  const ffmpeg = packages.get("SPDXRef-Package-FFmpeg");
  if (renderer.checksums?.[0]?.checksumValue !== lockInfo.sha256) throw new Error("Renderer SBOM lockfile checksum drifted");
  if (node.checksums?.[0]?.checksumValue !== nodeImageDigest) throw new Error("Renderer SBOM Node image checksum drifted");
  if (ffmpeg.checksums?.[0]?.checksumValue !== policy.archive.sha256) throw new Error("Renderer SBOM FFmpeg checksum drifted");
  const relationships = new Set(sbom.relationships.map((item) => `${item.spdxElementId}:${item.relationshipType}:${item.relatedSpdxElement}`));
  for (const expected of [
    "SPDXRef-DOCUMENT:DESCRIBES:SPDXRef-Package-Renderer",
    "SPDXRef-Package-Renderer:DEPENDS_ON:SPDXRef-Package-Node",
    "SPDXRef-Package-Renderer:DEPENDS_ON:SPDXRef-Package-FFmpeg"
  ]) {
    if (!relationships.has(expected)) throw new Error(`Renderer SBOM relationship is missing: ${expected}`);
  }
}

function buildNotice(policy) {
  return `# Renderer Third-Party Notices\n\n` +
    `This evidence is generated from \`toolchain/linux-x64.json\` and \`package-lock.json\`. ` +
    `Run \`npm run supply-chain:generate\` and \`npm run verify:supply-chain\` to reproduce and verify it.\n\n` +
    `## FFmpeg toolchain\n\n` +
    `- Distribution: ${policy.source.project}\n` +
    `- Release: ${policy.release}\n` +
    `- Source archive: ${policy.source.url}\n` +
    `- Archive SHA-256: \`${policy.archive.sha256}\`\n` +
    `- Declared license: \`${policy.license}\`\n` +
    `- Installed license path: \`.tools/ffmpeg/${policy.id}/${policy.files.license.path}\`\n` +
    `- Installed license bytes: ${policy.files.license.bytes}\n` +
    `- Installed license SHA-256: \`${policy.files.license.sha256}\`\n\n` +
    `The image retains the verified license file beside the pinned FFmpeg/ffprobe pair. ` +
    `A production distributor must complete the GPL source-code offer and legal review obligations.\n`;
}
