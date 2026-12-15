import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { latestVersion, npxCommand } from "../src/setup/release.js";

const cwd = new URL("../", import.meta.url);
const tag = `v${manifest.version}`;
const readmes = new Set([
  "README.md",
  "README.es.md",
  "README.eu.md",
  "README.ru.md",
  ...readdirSync(cwd).filter((name) => name.startsWith("README") && name.endsWith(".md")),
]);

test("extracts release notes only for a tag matching package.json", () => {
  const run = (ref: string) => spawnSync(process.execPath, ["scripts/release-notes.mjs", ref], { cwd, encoding: "utf8" });
  const result = run(tag);
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).not.toBe("");
  const mismatch = run(`${tag}-mismatch`);
  expect(mismatch.status).toBe(1);
  expect(mismatch.stderr).toContain(`v${manifest.version} in package.json`);
});

test("setup usage shows the package installation command", () => {
  const result = spawnSync(process.execPath, ["dist/cli.js", "setup", "--invalid"], { cwd, encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${npxCommand()} setup`);
});

test.each([...readmes])("%s uses the package installation, check and uninstall commands", (name) => {
  const readme = readFileSync(new URL(name, cwd), "utf8");
  const command = npxCommand();
  expect(readme.match(/\bnpx [^`\r\n]*@hospinteltech\/tukonta-mcp@[^`\r\n]*/gu)).toEqual([
    `${command} setup`,
    `${command} setup --check`,
    `${command} uninstall`,
  ]);
});

test("generates the Registry manifest from the release bundles", () => {
  const dir = mkdtempSync(join(tmpdir(), "tukonta-release-"));
  const files = ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"].map((target) => `unofficial-mcp-connector-for-tukonta-${target}.mcpb`);
  try {
    for (const file of files) writeFileSync(join(dir, file), file);
    const result = spawnSync(process.execPath, ["scripts/server-json.mjs", dir], { cwd, encoding: "utf8" });
    expect(result.status).toBe(0);
    const server = JSON.parse(result.stdout);
    expect(server).toEqual({
      $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
      name: "io.github.hospinteltech/tukonta-mcp",
      title: "Unofficial MCP Connector for Tukonta",
      description: "Unofficial MCP Connector for Tukonta for invoicing and expense management in the Basque Country.",
      version: manifest.version,
      repository: { url: manifest.homepage, source: "github" },
      packages: [
        { registryType: "npm", identifier: "@hospinteltech/tukonta-mcp", version: manifest.version, transport: { type: "stdio" } },
        ...files.map((file) => ({
          registryType: "mcpb", identifier: `${manifest.homepage}/releases/download/${tag}/${file}`,
          fileSha256: createHash("sha256").update(file).digest("hex"), transport: { type: "stdio" },
        })),
      ],
    });
    expect(server.description).toBe(manifest.description.split(". ")[0] + ".");
    expect(server.description).toMatch(/^Unofficial /u);
    expect(manifest.description).toBe(server.description +
      " Developed by Hospitality Intelligence Technologies, S.L. Not affiliated with Gesfiser Ibr, S.L.");
    expect([...server.description].length).toBeLessThanOrEqual(100);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stages the connector with its existing Desktop extension identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "tukonta-extension-"));
  try {
    const result = spawnSync(process.execPath, ["scripts/stage-mcpb.mjs", dir], { cwd, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))).toMatchObject({
      name: "tukonta-mcp",
      display_name: "Unofficial MCP Connector for Tukonta",
      description: manifest.description,
      author: { name: manifest.author },
      privacy_policies: [`${manifest.homepage}/blob/main/PRIVACY.md`],
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 15_000);

afterEach(() => vi.unstubAllGlobals());

test.each([
  ["0.2.0-rc.4", "0.2.0-rc.3", undefined],
  ["0.2.0-rc.4", "0.2.0-rc.4", undefined],
  ["0.2.0-rc.4", "0.2.0-rc.10", "0.2.0-rc.10"],
  ["0.2.0-rc.4", "0.2.0", "0.2.0"],
  ["0.2.0", "0.2.0-rc.5", undefined],
  ["0.2.0-rc.4", "0.2.1-rc.1", "0.2.1-rc.1"],
  ["0.2.0-alpha", "0.2.0-alpha.1", "0.2.0-alpha.1"],
  ["0.2.0-rc.1", "0.2.0-beta.1", undefined],
])("installed %s and npm latest %s report update %s", async (installed, latest, newer) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ version: latest })));
  expect(await latestVersion(installed)).toBe(newer);
});
