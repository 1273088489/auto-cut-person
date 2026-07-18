import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { preflightTools, resolveTools, run } from "../src/tools.js";

const COMPONENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function generateFixtures(options = {}) {
  const tools = await resolveTools(options.tools);
  await preflightTools(tools);
  const root = path.resolve(options.root ?? path.join(COMPONENT_ROOT, ".tmp", "assets"));
  await mkdir(root, { recursive: true });
  await writePpm(path.join(root, "image.ppm"), 640, 360);
  await run(tools.ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=3",
    "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    path.join(root, "video.mp4")
  ]);
  await synthesizeAudio(tools.ffmpeg, path.join(root, "voice.wav"), 660, 0.35);
  await synthesizeAudio(tools.ffmpeg, path.join(root, "music.wav"), 220, 0.18);
  const catalog = {
    version: "1.0",
    assetRoot: ".",
    assets: [
      { assetId: "fixture-image", kind: "image", persisted: true, file: "image.ppm", mimeType: "image/x-portable-pixmap" },
      { assetId: "fixture-video", kind: "video", persisted: true, file: "video.mp4", mimeType: "video/mp4" },
      { assetId: "fixture-voice", kind: "audio", persisted: true, file: "voice.wav", mimeType: "audio/wav" },
      { assetId: "fixture-music", kind: "audio", persisted: true, file: "music.wav", mimeType: "audio/wav" }
    ]
  };
  const catalogFile = path.join(root, "catalog.json");
  await writeFile(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  return { root, catalogFile, tools };
}

export function componentRoot() {
  return COMPONENT_ROOT;
}

async function synthesizeAudio(ffmpeg, output, frequency, volume) {
  await run(ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:duration=4`,
    "-filter:a", `volume=${volume}`,
    "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le",
    output
  ]);
}

async function writePpm(file, width, height) {
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, "ascii");
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      pixels[offset] = Math.round(30 + 180 * x / width);
      pixels[offset + 1] = Math.round(40 + 150 * y / height);
      pixels[offset + 2] = (Math.floor(x / 40) + Math.floor(y / 40)) % 2 === 0 ? 55 : 180;
    }
  }
  await writeFile(file, Buffer.concat([header, pixels]));
}
