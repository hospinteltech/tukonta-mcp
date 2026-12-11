import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { name, version, mcpName, description, repository } =
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (!description || [...description].length > 100) throw new Error("Provide a description of 1–100 characters.");
const url = repository.url.replace(/^git\+/u, "").replace(/\.git$/u, "");
const targets = ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"];
const transport = { type: "stdio" };
const bundles = targets.map((target) => {
  const file = `tukonta-${target}.mcpb`;
  return {
    registryType: "mcpb",
    identifier: `${url}/releases/download/v${version}/${file}`,
    fileSha256: createHash("sha256").update(readFileSync(join(process.argv[2], file))).digest("hex"),
    transport,
  };
});

console.log(JSON.stringify({
  $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  name: mcpName,
  title: "Tukonta MCP (unofficial)",
  description,
  version,
  repository: { url, source: "github" },
  packages: [{ registryType: "npm", identifier: name, version, transport }, ...bundles],
}, null, 2));
