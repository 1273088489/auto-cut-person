import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";

const idleScript = fileURLToPath(new URL("./idle.mjs", import.meta.url));

test("renderer idle process stays alive and exits cleanly on SIGTERM", async (t) => {
  const child = spawn(process.execPath, [idleScript], { stdio: "ignore" });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });

  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);

  assert.equal(child.kill("SIGTERM"), true);
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0);
  assert.equal(signal, null);
});
