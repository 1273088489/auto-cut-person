#!/usr/bin/env node
import { renderFromFiles } from "./renderer.js";

const [command, ...args] = process.argv.slice(2);
if (command !== "render") usage();
const options = parseOptions(args);
for (const required of ["manifest", "assets", "output"]) {
  if (!options[required]) usage(`missing --${required}`);
}

const result = await renderFromFiles({
  manifestFile: options.manifest,
  assetCatalogFile: options.assets,
  outputFile: options.output
});
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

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
  process.stderr.write("usage: node src/cli.js render --manifest FILE --assets FILE --output FILE\n");
  process.exit(2);
}
