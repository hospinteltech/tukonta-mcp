import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { name, version, mcpName, description, repository } =
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
// The Registry allows 100 characters, so it gets only the first sentence (without the npm disclaimer).
const summary = `${description.split(". ")[0].replace(/\.$/u, "")}.`;
if ([...summary].length < 2 || [...summary].length > 100) throw new Error("Start the description with a sentence of at most 100 characters.");
const url = repository.url.replace(/^git\+/u, "").replace(/\.git$/u, "");
const bundlePrefix = "unofficial-mcp-connector-for-tukonta";
const targets = ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"];
const transport = { type: "stdio" };
const bundles = targets.map((target) => {
  const file = `${bundlePrefix}-${target}.mcpb`;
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
  title: "Unofficial MCP Connector for Tukonta",
  description: summary,
  version,
  repository: { url, source: "github" },
  packages: [{ registryType: "npm", identifier: name, version, transport }, ...bundles],
}, null, 2));
