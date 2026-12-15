import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { probe } from "../dist/setup/check.js";
import { copyApplication } from "../dist/setup/install.js";

const destination = resolve(process.argv[2]);
copyApplication(destination);
copyFileSync(new URL("../assets/icon.png", import.meta.url), join(destination, "icon.png"));
const { version, description, author, license, homepage, repository, keywords, engines } =
  JSON.parse(readFileSync(join(destination, "package.json"), "utf8"));
const entry = "dist/server.js";
if (!await probe(process.execPath, [join(destination, entry)], {})) {
  throw new Error("The bundled server failed the MCP startup and tools/list checks.");
}

writeFileSync(join(destination, "manifest.json"), JSON.stringify({
  manifest_version: "0.3",
  name: "tukonta-mcp",
  display_name: "Unofficial MCP Connector for Tukonta",
  version,
  description,
  icon: "icon.png",
  author: { name: author },
  license,
  homepage,
  repository,
  privacy_policies: [`${homepage}/blob/main/PRIVACY.md`],
  keywords,
  server: {
    type: "node",
    entry_point: entry,
    mcp_config: { command: "node", args: ["${__dirname}/" + entry] },
  },
  compatibility: { platforms: [process.platform], runtimes: { node: engines.node } },
}, null, 2) + "\n");
