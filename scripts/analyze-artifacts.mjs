#!/usr/bin/env node
import { readFile, stat } from "node:fs/promises";

const files = process.argv.slice(2);
if (files.length === 0) throw new Error("artifact analyzer requires at least one artifact");
const totals = { passed: 0, failed: 0, skipped: 0, retried: 0, coverage_gap: 0, contract_drift: 0, secret_matches: 0, axe_violations: 0 };
for (const file of files) {
  const info = await stat(file);
  if (!info.isFile() || info.size === 0) throw new Error(`required artifact is empty: ${file}`);
  const source = await readFile(file, "utf8");
  for (const key of Object.keys(totals)) {
    const pattern = new RegExp(`"(?:category|metric)"\\s*:\\s*"${key}"`, "g");
    totals[key] += source.match(pattern)?.length ?? 0;
  }
  const tapFailures = source.match(/^\s*not ok\b/gm)?.length ?? 0;
  const tapSkips = [...source.matchAll(/^\s*# SKIP(?:\s+.*)?$/gim)]
    .filter((match) => !/not_run_policy/i.test(match[0])).length;
  const tapRetries = source.match(/^\s*# RETRY\b/gim)?.length ?? 0;
  totals.failed += tapFailures;
  totals.skipped += tapSkips;
  totals.retried += tapRetries;
  if (/AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}/.test(source)) totals.secret_matches += 1;
}
const failed = totals.failed + totals.skipped + totals.retried + totals.coverage_gap + totals.contract_drift + totals.secret_matches + totals.axe_violations;
process.stdout.write(`${JSON.stringify({ ...totals, required_artifacts: files.length, gate: failed === 0 ? "passed" : "failed" })}\n`);
if (failed !== 0) process.exitCode = 1;
