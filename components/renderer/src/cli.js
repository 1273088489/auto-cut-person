#!/usr/bin/env node
import { renderFromFiles } from "./renderer.js";

const [command, ...args] = process.argv.slice(2);
if (command !== "render") usage();
const options = parseOptions(args);
for (const required of ["manifest", "assets", "output"]) {
  if (!options[required]) usage(`missing --${required}`);
}

const controller = new AbortController();
const stop = (signal) => {
  const error = new Error(`Renderer received ${signal}`);
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  controller.abort(error);
};
process.once("SIGTERM", () => stop("SIGTERM"));
process.once("SIGINT", () => stop("SIGINT"));

try {
  const result = await renderFromFiles({
    manifestFile: options.manifest,
    assetCatalogFile: options.assets,
    outputFile: options.output,
    signal: controller.signal,
    timeoutMs: options["timeout-ms"] ? Number(options["timeout-ms"]) : undefined,
    reservationBytes: options["reservation-bytes"] ? Number(options["reservation-bytes"]) : undefined
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  if (error.receipt) process.stderr.write(`${JSON.stringify(error.receipt)}\n`);
  throw error;
}

function parseOptions(values) {
  const parsed = {};
  for (let index = 0; index < values.length; index += 2) {
    const flag = values[index];
    const value = values[index + 1];
    if (!flag?.startsWith("--") || value === undefined) usage("options must use --name value pairs");
    parsed[flag.slice(2)] = value;
  }
  return parsed;
}

function usage(message) {
  if (message) process.stderr.write(`${message}\n`);
  process.stderr.write("usage: node src/cli.js render --manifest FILE --assets FILE --output FILE [--timeout-ms N] [--reservation-bytes N]\n");
  process.exit(2);
}
