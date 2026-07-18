import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { report, scenario } from "./evidence.js";

const renderer = path.resolve(import.meta.dirname, "../../renderer");

function runScript(script) {
  return new Promise((resolve) => {
    const child = spawn("npm", ["run", script], { cwd: renderer, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.on("error", (error) => resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}` }));
  });
}

test("renderer media verification invokes committed toolchain preflight with a locatable result", async (t) => {
  const result = await runScript("verify:toolchain");
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.code !== 0 && /not an executable file|was not found|ENOENT|toolchain:install/i.test(output)) {
    const evidence = scenario("components/renderer", "toolchain/linux-x64.json", "verify:toolchain + verify:fixtures", "pinned toolchain unavailable", "environment_blocked");
    report(evidence);
    t.skip(JSON.stringify(evidence));
    return;
  }
  assert.equal(result.code, 0, `component=renderer fixture=toolchain/linux-x64.json expected=preflight success actual=${output}`);
  const fixtures = await runScript("verify:fixtures");
  const fixtureOutput = `${fixtures.stdout}\n${fixtures.stderr}`;
  assert.equal(fixtures.code, 0, `component=renderer fixture=synthetic render expected=verify:fixtures output validation actual=${fixtureOutput}`);
  report(scenario("components/renderer", "synthetic render fixtures", "ffprobe metadata and renderer validation pass", "verify:toolchain and verify:fixtures exited 0", "passed"));
});
