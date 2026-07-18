import { writeFile } from "node:fs/promises";

export async function writeAssCaptions(file, manifest) {
  const { width, height } = manifest.output;
  const safeBottom = Math.max(...manifest.scenes.map((scene) => scene.safeArea.bottom));
  const marginV = Math.max(20, Math.round(height * safeBottom));
  const fontSize = Math.max(18, Math.round(height * 0.055));
  const events = manifest.captions.map((caption) =>
    `Dialogue: 0,${assTime(caption.startMs)},${assTime(caption.endMs)},Default,,0,0,0,,${escapeAss(caption.text)}`
  );
  const content = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "WrapStyle: 2",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,DejaVu Sans,${fontSize},&H00FFFFFF,&H00FFFFFF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,2,0,2,24,24,${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events,
    ""
  ].join("\n");
  await writeFile(file, content, "utf8");
}

function assTime(milliseconds) {
  const centiseconds = Math.floor(milliseconds / 10);
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor((centiseconds % 360000) / 6000);
  const seconds = Math.floor((centiseconds % 6000) / 100);
  const fraction = centiseconds % 100;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(fraction).padStart(2, "0")}`;
}

function escapeAss(value) {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("{", "\\{")
    .replaceAll("}", "\\}")
    .replaceAll("\r\n", "\\N")
    .replaceAll("\n", "\\N")
    .replaceAll("\r", "\\N");
}
