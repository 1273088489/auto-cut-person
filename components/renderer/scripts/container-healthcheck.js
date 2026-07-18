import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { resolveTools, run } from "../src/tools.js";

const tools = await resolveTools();
for (const executable of [tools.ffmpeg, tools.ffprobe]) {
  if (!(await stat(executable)).isFile()) throw new Error("renderer toolchain executable is not a regular file");
  await access(executable, constants.X_OK);
}
const result = await run(tools.ffmpeg, ["-version"], { timeoutMs: 5000, maxOutputBytes: 64 * 1024 });
if (!result.stdout.startsWith(`ffmpeg version ${tools.expectedRelease} `)) throw new Error("renderer ffmpeg release does not match policy");
process.stdout.write(`renderer ${tools.expectedRelease} healthy\n`);
