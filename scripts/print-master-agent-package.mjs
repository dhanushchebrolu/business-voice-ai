// Prints the configuration of ClickAI's universal Sarvam MASTER agent (the unmapped template
// every customer agent is cloned from). Built by src/lib/sarvam-master-agent-spec.server.ts from
// the same code as the customers' work orders. No secrets, no customer data, no network.
//   node --experimental-strip-types scripts/print-master-agent-package.mjs --write
//       regenerates the committed docs/sarvam-master-agent-package.json
//   node --experimental-strip-types scripts/print-master-agent-package.mjs [baseUrl]
//       only prints
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const write = process.argv[2] === "--write";
// The committed file always uses the default base URL.
const base = ((!write && process.argv[2]) || "https://clickai.in").replace(/\/+$/, "");
const { masterAgentSpec } = await import("../src/lib/sarvam-master-agent-spec.server.ts");
const json = JSON.stringify(masterAgentSpec(base), null, 2);

if (!write) console.log(json);
else {
  const prettier = await import("prettier");
  const path = fileURLToPath(new URL("../docs/sarvam-master-agent-package.json", import.meta.url));
  const options = await prettier.resolveConfig(path);
  writeFileSync(path, await prettier.format(json, { ...options, filepath: path }));
  console.log(`wrote ${path}`);
}
