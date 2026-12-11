import { readFileSync } from "node:fs";

const { name, mcpName, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const endpoints = {
  npm: `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`,
  registry: `https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(mcpName)}/versions/${version}`,
};
const registry = process.argv[2];
const response = await fetch(endpoints[registry], { signal: AbortSignal.timeout(15000) });
if (response.ok) throw new Error(`${registry} already contains version ${version}. Choose a new version.`);
if (response.status !== 404) throw new Error(`Could not check ${registry} for ${version} (HTTP ${response.status}).`);
