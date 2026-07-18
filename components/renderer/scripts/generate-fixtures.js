import { generateFixtures } from "./fixture-support.js";

const result = await generateFixtures();
process.stdout.write(`${JSON.stringify({ root: result.root, catalogFile: result.catalogFile }, null, 2)}\n`);
