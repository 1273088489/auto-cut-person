import { preflightTools, resolveTools } from "../src/tools.js";

const tools = await resolveTools();
const report = await preflightTools(tools);
process.stdout.write(`${JSON.stringify({ tools, ...report }, null, 2)}\n`);
