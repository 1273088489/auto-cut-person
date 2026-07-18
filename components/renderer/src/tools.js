import { spawn } from "node:child_process";

export async function resolveTools(overrides = {}) {
  return {
    ffmpeg: overrides.ffmpeg ?? process.env.FFMPEG_PATH ?? await packagePath("@ffmpeg-installer/ffmpeg", "ffmpeg"),
    ffprobe: overrides.ffprobe ?? process.env.FFPROBE_PATH ?? await packagePath("@ffprobe-installer/ffprobe", "ffprobe")
  };
}

async function packagePath(packageName, fallback) {
  try {
    const module = await import(packageName);
    return module.default?.path ?? module.default ?? module.path ?? fallback;
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return fallback;
  }
}

export async function run(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      shell: false
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => {
      if (error.code === "ENOENT") {
        error.message = `${executable} was not found; install dependencies or set the explicit tool path`;
      }
      reject(error);
    });
    child.on("close", (code, signal) => {
      const result = {
        code,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8")
      };
      if (code === 0) return resolve(result);
      const error = new Error(`${executable} exited with code ${code}${signal ? ` (${signal})` : ""}\n${result.stderr}`);
      error.result = result;
      reject(error);
    });
  });
}
