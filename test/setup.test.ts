import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { saveCompany } from "../src/config/company-management.js";
import { loadConfig, resolveProfile } from "../src/config/index.js";
import { translate } from "../src/i18n/index.js";
import { createCompanyScope } from "../src/tools/context.js";
import { registerCompanyTools } from "../src/tools/companies.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { systemKeyStore, type KeyStore } from "../src/config/key-store.js";
import { codexEntry, editCodex } from "../src/setup/codex-config.js";
import { askConfirmation } from "../src/setup/confirm.js";
import { record, stringMap } from "../src/setup/files.js";
import manifest from "../package.json" with { type: "json" };
import { installApplication, installedVersion } from "../src/setup/install.js";
import { installPath, manageSetup } from "../src/setup/index.js";
import { CompanyError } from "../src/tukonta/company.js";

const keyA = "tuk_test_synthetic_a";
const keyB = "tuk_test_synthetic_b";
const unavailable = () => undefined;
const launcher020 = `import { readFileSync } from "node:fs";
const version = readFileSync(new URL("../current", import.meta.url), "utf8");
if (!/^version-[a-zA-Z0-9]+$/.test(version)) throw new Error("Не удалось запустить Tukonta.");
await import(new URL("../versions/" + version + "/dist/server.js", import.meta.url).href);
`;
const privacyNotice = "Результаты запросов к Tukonta передаются вашему ИИ-ассистенту. Политика конфиденциальности: https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md";

describe("setup", () => {
  let home: string;
  let source: string;
  let codex: string;
  let profiles: string;
  let keys: Map<string, string>;
  let store: KeyStore;
  let log: string[];
  let env: NodeJS.ProcessEnv;

  function write(path: string, value: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value);
  }

  const text = (path: string) => readFileSync(path, "utf8");

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tukonta-setup-test-"));
    source = join(home, "package");
    env = { PATH: process.env.PATH, TUKONTA_MCP_LANG: "ru", XDG_DATA_HOME: join(home, "данные с пробелами"),
      LOCALAPPDATA: join(home, "данные с пробелами"), APPDATA: join(home, ".config") };
    codex = join(home, ".codex", "config.toml");
    profiles = join(home, ".config", "tukonta-mcp", "config.json");
    write(join(source, "package.json"), '{"type":"module","dependencies":{"production":"1.0.0"}}');
    write(join(source, "dist", "server.js"), "// installed package 1");
    write(join(source, "LICENSE"), "Test license");
    write(join(source, "NOTICE.md"), "Test notices");
    write(join(source, "node_modules", "production", "package.json"), '{"version":"1.0.0"}');
    write(join(source, "node_modules", "dev-only", "package.json"), '{"version":"1.0.0"}');
    log = [];
    keys = new Map();
    store = {
      async get(ref) { return keys.get(ref); },
      async set(ref, key) { keys.set(ref, key); },
      async delete(ref) { keys.delete(ref); },
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function execute(mode: Parameters<typeof manageSetup>[0], confirm = vi.fn(async () => false),
    settings: NonNullable<Parameters<typeof manageSetup>[2]> = {}, verbose = false) {
    return manageSetup(mode, { yes: true, confirm, verbose, output: (message) => log.push(message) },
      { home, source, env, platform: process.platform, find: unavailable, storeFor: () => store, ...settings });
  }

  function legacy() {
    const config = `# пользовательский конфиг
[mcp_servers.tukonta]
command = "node"
args = ["/legacy/dist/server.js"]
enabled_tools = ["get_company"]

[mcp_servers.tukonta.env]
TUKONTA_KEY_ONE = "${keyA}"
TUKONTA_KEY_TWO = "${keyB}"
KEEP = "extra"
TUKONTA_KEY_UNMATCHED = "placeholder"

[mcp_servers.other]
command = "other"
`;
    const profileText = JSON.stringify({ default: "one", extra: true, companies: {
      one: { env: "sandbox", keyEnv: "TUKONTA_KEY_ONE", expectedCompanyId: "11", extra: 7 },
      two: { env: "sandbox", keyEnv: "TUKONTA_KEY_TWO", expectedCompanyId: 22 },
    } });
    write(codex, config);
    write(profiles, profileText);
    return { config, profileText };
  }

  function mockTukonta(secondId: number) {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ id: 11, business_name: "One", cif: "X" }))
      .mockResolvedValueOnce(Response.json({ id: secondId, business_name: "Two", cif: "Y" }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("replaces only the tukonta launch fields, preserving other servers, CRLF and multiline content byte for byte", () => {
    const source = [
      '# комментарий', 'note = """', '[mcp_servers.tukonta]', 'command = "fake"', '"""',
      '[mcp_servers."tukonta"] # name', 'command = "old"', 'args = [', ' "a",', ']', 'tool_timeout_sec = 50',
      '# чужой сервер', '[mcp_servers.other]', 'command = "keep"', '',
    ].join("\r\n");
    const result = editCodex(source, { launch: { command: "C:\\Node\\node.exe", args: ["C:\\new path\\server.js"] } });
    expect(result).toBe(source.replace('command = "old"\r\nargs = [\r\n "a",\r\n]', String.raw`command = "C:\\Node\\node.exe"` +
      "\r\n" + String.raw`args = ["C:\\new path\\server.js"]`));
  });

  it("uses the CLI for Codex and Claude Code and backs up the Claude Desktop JSON", async () => {
    const claude = join(home, ".claude.json");
    const configDir = process.platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config");
    const desktop = join(configDir, "Claude", "claude_desktop_config.json");
    const original = '{ "mcpServers": { "another": {"command":"kept"} }, "preferences": { "keep": true } }';
    write(desktop, original);
    write(codex, "# original\n[mcp_servers.tukonta]\ncommand = 'old'\n");
    const run = vi.fn((cli: { file: string }, args: string[]) => {
      if (cli.file === "codex") {
        write(codex, args[1] === "remove" ? "# original\n" :
          editCodex(text(codex), { launch: { command: args.at(-2)!, args: [args.at(-1)!] } }));
      } else {
        write(claude, JSON.stringify({ mcpServers: { tukonta: { command: args.at(-2), args: [args.at(-1)] } } }));
      }
      return true;
    });

    await expect(execute("setup", undefined, { find: (name) => ({ file: name, prefix: [] }), run })).resolves.toBe(true);
    const launcher = join(installPath(home, env, process.platform), "dist", "server.js");
    expect(text(launcher)).toBe(launcher020);
    expect(run.mock.calls.map(([cli, args]) => [cli.file, args])).toEqual([
      ["codex", ["mcp", "remove", "tukonta"]],
      ["codex", ["mcp", "add", "tukonta", "--", process.execPath, launcher]],
      ["claude", ["mcp", "add", "--scope", "user", "--transport", "stdio", "tukonta", "--", process.execPath, launcher]],
    ]);
    expect(JSON.parse(text(desktop))).toMatchObject({
      mcpServers: { another: { command: "kept" }, tukonta: { command: process.execPath, args: [launcher] } },
      preferences: { keep: true },
    });
    expect(text(desktop + ".bak")).toBe(original);
    expect(JSON.parse(text(profiles))).toEqual({ default: null, companies: {} });
    expect(log).toContain("Готово. Подключено к Codex, Claude Code, Claude Desktop. Перезапустите приложение и напишите в новом чате «добавь компанию».");
    expect(log[0]).toBe(privacyNotice);
  }, 15_000); // Usually ~3 s, but a busy Windows runner exceeded the default 5 s.

  it("skips missing clients and updates the stable launch path only after preparing a complete version", async () => {
    const run = vi.fn(() => true);
    const app = installPath(home, env, process.platform);
    const current = join(app, "current");
    expect(await execute("setup", undefined, { run })).toBe(true);
    const first = text(current);
    const profileText = '{ "default": null, "companies": {}, "preserved": true }';
    write(profiles, profileText);
    write(join(source, "dist", "server.js"), "// installed package 2");
    rmSync(join(source, "node_modules", "production"), { recursive: true });
    await expect(execute("setup", undefined, { run })).resolves.toBe(false);
    expect(text(current)).toBe(first);
    write(join(source, "node_modules", "production", "package.json"), '{"version":"1.0.0"}');
    expect(await execute("setup", undefined, { run })).toBe(true);
    const next = join(app, "versions", text(current));
    expect(text(current)).not.toBe(first);
    expect(text(join(next, "dist", "server.js"))).toBe("// installed package 2");
    expect(text(join(next, "LICENSE"))).toBe("Test license");
    expect(text(join(next, "NOTICE.md"))).toBe("Test notices");
    expect(existsSync(join(next, "node_modules", "production"))).toBe(true);
    expect(existsSync(join(next, "node_modules", "dev-only"))).toBe(false);
    expect(text(profiles)).toBe(profileText);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["0.2.0", launcher020],
    ["0.2.1", launcher020.replace("Tukonta.", "коннектор.")],
  ])("upgrades a %s installation twice without changing its launcher", (version, original) => {
    const app = join(home, "app");
    const launcher = join(app, "dist", "server.js");
    const current = join(app, "current");
    const versions = join(app, "versions");
    const old = "version-legacy";
    write(launcher, original);
    write(current, old);
    write(join(versions, old, "package.json"), JSON.stringify({ version }));
    expect(installedVersion(app)).toBe(version);

    installApplication(app);

    const upgraded = text(current);
    expect(upgraded).not.toBe(old);
    expect(installedVersion(app)).toBe(manifest.version);
    expect(text(launcher)).toBe(original);

    installApplication(app);

    expect(text(current)).toBe(upgraded);
    expect(readdirSync(versions).sort()).toEqual([old, upgraded].sort());
    expect(text(launcher)).toBe(original);
  }, 30_000);

  it("refuses an installation with a modified launcher", () => {
    const app = join(home, "app");
    installApplication(app, source);
    write(join(app, "dist", "server.js"), launcher020.trimEnd());
    expect(() => installApplication(app, source)).toThrow();
  });

  it("reuses a byte-identical installation and retains older versions", async () => {
    const app = installPath(home, env, process.platform);
    const current = join(app, "current");
    const versions = join(app, "versions");
    expect(await execute("setup")).toBe(true);
    const first = text(current);
    expect(await execute("setup")).toBe(true);
    expect(text(current)).toBe(first);
    expect(readdirSync(versions)).toEqual([first]);

    // The dependency bytes change while the package and dependency versions stay the same.
    const dependency = join(source, "node_modules", "production", "package.json");
    write(dependency, '{"version":"1.0.0","description":"changed"}');
    expect(await execute("setup")).toBe(true);
    const second = text(current);
    expect(second).not.toBe(first);
    expect(readdirSync(versions).sort()).toEqual([first, second].sort());

    write(dependency, '{"version":"1.0.0"}');
    write(codex, '[mcp_servers.tukonta]\nurl = "https://example.test/mcp"\n');
    expect(await execute("setup")).toBe(false);
    expect(text(current)).toBe(second);
    expect(readdirSync(versions).sort()).toEqual([first, second].sort());

    rmSync(codex);
    expect(await execute("setup")).toBe(true);
    expect(text(current)).toBe(first);
    expect(readdirSync(versions).sort()).toEqual([first, second].sort());
  });

  it.each([
    { envName: "sandbox", id: "22", ok: false },
    { envName: "production", id: "11", ok: false },
    { envName: "invalid", id: "11", ok: false },
    { envName: "sandbox", id: " ", ok: false },
    { envName: undefined, id: "22", ok: false },
    { envName: undefined, id: "11", ok: true },
    { envName: "sandbox", id: "11", ok: true },
  ])("checks env-only Codex settings ($envName, $id) before migration", async ({ envName, id, ok }) => {
    const before = editCodex("", { launch: { command: "node", args: [] }, env: {
      TUKONTA_API_KEY: keyA, TUKONTA_COMPANY_ID: id, ...(envName && { TUKONTA_ENV: envName }),
    } });
    write(codex, before);
    const set = vi.spyOn(store, "set");
    mockTukonta(22);
    expect(await execute("setup", vi.fn(async () => true))).toBe(ok);
    if (ok) {
      expect(loadConfig(profiles).companies.main).toMatchObject({ env: "sandbox", expectedCompanyId: 11 });
      expect(text(codex)).not.toContain(keyA);
    } else {
      expect(set).not.toHaveBeenCalled();
      expect(text(codex)).toBe(before);
      expect(existsSync(profiles)).toBe(false);
      expect(existsSync(installPath(home, env, process.platform))).toBe(false);
    }
    expect(log.join(" ")).not.toContain(keyA);
  });

  function desktopPath() {
    return join(home, process.platform === "darwin" ? "Library/Application Support" : ".config", "Claude", "claude_desktop_config.json");
  }

  it("keeps declined env-only Codex independent through the first Claude Desktop company", async () => {
    const launchEnv = { TUKONTA_API_KEY: keyA, TUKONTA_ENV: "sandbox", TUKONTA_COMPANY_ID: "11" };
    const before = editCodex("", { launch: { command: "node", args: [] }, env: launchEnv });
    write(codex, before);
    write(desktopPath(), "{}");
    const confirm = vi.fn(async (question: string) => question.includes("Claude Desktop"));
    expect(await manageSetup("setup", { confirm, output: (s) => log.push(s) },
      { home, source, env, find: unavailable, storeFor: () => store })).toBe(true);
    expect(text(codex)).toBe(before);
    expect(keys.size).toBe(0);
    const other = JSON.parse(text(desktopPath())).mcpServers.tukonta.env.TUKONTA_MCP_CONFIG;
    expect(other).not.toBe(profiles);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("TUKONTA_MCP_CONFIG", undefined);
    for (const [name, value] of Object.entries(launchEnv)) vi.stubEnv(name, value);
    expect(loadConfig().companies.default.expectedCompanyId).toBe("11");
    await saveCompany(other, store, { env: "sandbox", companyId: 22, key: keyB, replaceKey: true, matches: [] },
      { name: "Other", allowWrite: false, documentLanguage: "es", makeDefault: true }, undefined, new AbortController().signal);
    expect(loadConfig(other).companies.Other.expectedCompanyId).toBe(22);
    expect(loadConfig().companies.default.expectedCompanyId).toBe("11");
    expect(existsSync(profiles)).toBe(false);
  });

  it.each(["inherited", "default", "explicit"])("respects Claude paths during registration (%s)", async (mode) => {
    const codexPath = join(home, "a.json");
    const own = join(home, "b.json");
    const chosen = join(home, "c.json");
    if (mode === "explicit") env.TUKONTA_MCP_CONFIG = chosen;
    write(codex, editCodex("", { launch: { command: "node", args: [] },
      env: mode === "default" ? {} : { TUKONTA_MCP_CONFIG: codexPath } }));
    const clients = [desktopPath(), join(home, ".claude.json")];
    write(own, JSON.stringify({ default: null, companies: {} }));
    for (const path of clients) write(path, JSON.stringify({ mcpServers: { tukonta: {
      command: "node", env: { TUKONTA_MCP_CONFIG: own },
    } } }));
    expect(await execute("setup")).toBe(true);
    for (const path of clients) {
      const entry = JSON.parse(text(path)).mcpServers.tukonta;
      expect(entry.command).toBe(process.execPath);
      expect(entry.env.TUKONTA_MCP_CONFIG).toBe(mode === "explicit" ? chosen : own);
    }
  });

  it("keeps the env-only Codex connection usable after migration is declined", async () => {
    const config = editCodex("", {
      launch: { command: process.execPath, args: ["/legacy/dist/server.js"] },
      env: { TUKONTA_API_KEY: keyA, TUKONTA_ENV: "sandbox", TUKONTA_COMPANY_ID: "11" },
    });
    write(codex, config);
    expect(await execute("setup")).toBe(true);

    const launchEnv = stringMap(record(codexEntry(text(codex))).env);
    expect(launchEnv).toEqual({ TUKONTA_API_KEY: keyA, TUKONTA_ENV: "sandbox", TUKONTA_COMPANY_ID: "11" });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("TUKONTA_MCP_CONFIG", undefined);
    for (const [name, value] of Object.entries(launchEnv)) vi.stubEnv(name, value);
    await expect(resolveProfile()).resolves.toMatchObject({ name: "default", env: "sandbox", apiKey: keyA, expectedCompanyId: "11" });
    expect(existsSync(profiles)).toBe(false);
    expect(keys.size).toBe(0);
    expect(text(codex + ".bak")).not.toContain(keyA);

    const client = new Client({ name: "test-client", version: "1" });
    const server = new StaticToolServer({ name: "test-server", version: "1" });
    registerCompanyTools(server, createCompanyScope());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "list_companies" }, CallToolResultSchema);
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        defaultProfile: "default", profiles: [{ name: "default", env: "sandbox", hasExpectedCompanyId: true }],
      });
    } finally {
      await client.close();
      await server.close();
    }
    const verify = vi.fn(async () => ({ company: { id: 11, business_name: "Synthetic company", cif: "X" },
      rateLimits: {}, fetchedAt: "" }));
    expect(await execute("check", undefined, { probe: async () => true, verify })).toBe(true);
    expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ apiKey: keyA }), undefined, { fresh: true });
    expect(keys.size).toBe(0);
  });

  it("reports a missing env-only key when the profiles file is absent", async () => {
    write(codex, editCodex("", {
      launch: { command: process.execPath, args: ["/legacy/dist/server.js"] },
      env: { TUKONTA_ENV: "sandbox", TUKONTA_COMPANY_ID: "11" },
    }));
    const verify = vi.fn();
    expect(await execute("check", undefined, { probe: async () => true, verify })).toBe(false);
    expect(log).toContain(translate("ru", "errors.couldNotVerifyKey", {
      name: "default", error: translate("ru", "errors.keyUnavailable"),
    }));
    expect(log).not.toContain(translate("ru", "check.profileFileMissing"));
    expect(verify).not.toHaveBeenCalled();
  });

  it.each([
    { bound: false, language: "en" },
    { bound: true, language: "ru" },
    { bound: false, language: "es" },
    { bound: false, language: "eu" },
  ] as const)("protects different read and write keys for the same company ($language, bound=$bound)", async ({ bound, language }) => {
    env.TUKONTA_MCP_LANG = language;
    const config = editCodex("", {
      launch: { command: process.execPath, args: ["/legacy/dist/server.js"] },
      env: { TUKONTA_KEY_READ: keyA, TUKONTA_KEY_WRITE: keyB },
    });
    write(codex, config);
    const profileText = JSON.stringify({ default: "read", companies: {
      read: { env: "sandbox", keyEnv: "TUKONTA_KEY_READ", expectedCompanyId: 11 },
      write: { env: "sandbox", keyEnv: "TUKONTA_KEY_WRITE", expectedCompanyId: "11", allowWrite: true },
    } });
    if (bound) write(profiles, profileText);
    mockTukonta(11);

    expect(await execute("setup", vi.fn(async () => true))).toBe(false);
    expect(text(codex)).toBe(config);
    expect(record(codexEntry(text(codex))).env).toEqual({ TUKONTA_KEY_READ: keyA, TUKONTA_KEY_WRITE: keyB });
    expect(existsSync(codex + ".bak")).toBe(false);
    if (bound) expect(text(profiles)).toBe(profileText);
    else expect(existsSync(profiles)).toBe(false);
    expect(keys.size).toBe(0);
    expect(log).toContain(translate(language, "errors.differentKeysSameCompany", {
      first: "TUKONTA_KEY_READ", second: "TUKONTA_KEY_WRITE", no: translate(language, "no"),
    }));
    const report = log.join(" ");
    expect(report).toContain("TUKONTA_KEY_READ");
    expect(report).toContain("TUKONTA_KEY_WRITE");
    expect(report).not.toContain(keyA);
    expect(report).not.toContain(keyB);
  });

  it("merges unbound aliases of the same key into one company", async () => {
    const config = editCodex("", {
      launch: { command: process.execPath, args: ["/legacy/dist/server.js"] },
      env: { TUKONTA_KEY_READ: keyA, TUKONTA_KEY_ALIAS: keyA },
    });
    write(codex, config);
    mockTukonta(11);
    expect(await execute("setup", vi.fn(async () => true))).toBe(true);
    expect(Object.keys(JSON.parse(text(profiles)).companies)).toEqual(["read"]);
    expect([...keys.values()]).toEqual([keyA]);
    expect(text(codex)).not.toContain(keyA);
  });

  it("asks only about detected clients and honors a registration refusal", async () => {
    const original = "# only Codex found\n";
    write(codex, original);
    const confirm = vi.fn(async () => false);
    const run = vi.fn(() => true);
    expect(await manageSetup("setup", { confirm, output: (message) => log.push(message) },
      { home, source, env, platform: process.platform, find: unavailable, run })).toBe(true);
    expect(confirm).toHaveBeenCalledExactlyOnceWith("Подключить к Codex? [да/нет] ");
    expect(text(codex)).toBe(original);
    expect(run).not.toHaveBeenCalled();
  });

  it("migrates only matching keys after verifying both bindings and leaves no copy in the Codex backup", async () => {
    legacy();
    const fetch = mockTukonta(22);
    const confirm = vi.fn(async () => {
      expect(log[0]).toBe(privacyNotice);
      return true;
    });
    expect(await execute("setup", confirm)).toBe(true);
    expect(log.filter((line) => line.includes("PRIVACY.md"))).toEqual([privacyNotice]);
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith("В настройках Codex найдены ключи компаний (2). Перенести их в защищённое хранилище и создать профили? [да/нет] ");
    expect(fetch).toHaveBeenCalledTimes(2);
    const saved = JSON.parse(text(profiles));
    const { one, two } = saved.companies;
    expect([...keys]).toEqual([[one.keyRef, keyA], [two.keyRef, keyB]]);
    expect(saved).toEqual({ default: "one", extra: true, companies: {
      one: { env: "sandbox", keyRef: expect.stringMatching(/^tukonta-mcp\//u), expectedCompanyId: "11", extra: 7 },
      two: { env: "sandbox", keyRef: expect.stringMatching(/^tukonta-mcp\//u), expectedCompanyId: 22 },
    } });
    for (const path of [codex, codex + ".bak"]) {
      expect(text(path)).not.toContain(keyA);
      expect(text(path)).not.toContain(keyB);
      expect(codexEntry(text(path))).toMatchObject({ enabled_tools: ["get_company"], env: {
        KEEP: "extra", TUKONTA_KEY_UNMATCHED: "placeholder",
      } });
    }
    expect(log.join(" ")).not.toMatch(/tuk_test_/u);
  });

  it.each(["same", "replace", "shared", "bound", "matched"] as const)(
    "preserves the prior key when publishing migrated profiles (%s)", async (state) => {
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      const before = legacy();
      const ref = "tukonta-mcp/existing";
      const oldKey = "tuk_test_synthetic_prior";
      const config = JSON.parse(before.profileText);
      config.companies.one.keyRef = ref;
      if (state === "matched") delete config.companies.one.keyEnv;
      if (state === "shared") config.companies.neighbor = { ...config.companies.one, keyEnv: undefined };
      write(profiles, JSON.stringify(config));
      const fileStore = systemKeyStore(profiles, async () => ({}));
      await fileStore.set(ref, state === "same" ? keyA : oldKey);
      const set = vi.spyOn(fileStore, "set");
      const remove = vi.spyOn(fileStore, "delete");
      vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
        const key = new Headers(init?.headers).get("x-api-key");
        return Promise.resolve(key === oldKey && state !== "bound" && state !== "matched" ? new Response(null, { status: 401 })
          : Response.json({ id: key === keyA ? 11 : 22, business_name: "Synthetic company", cif: "X" }));
      });
      expect(await execute("setup", vi.fn(async () => true), { storeFor: () => fileStore })).toBe(true);
      const saved = JSON.parse(text(profiles)).companies;
      expect(saved.one).not.toHaveProperty("keyEnv");
      expect(await fileStore.get(saved.one.keyRef)).toBe(keyA);
      expect(await fileStore.get(saved.two.keyRef)).toBe(keyB);
      if (state === "same") {
        expect(saved.one.keyRef).toBe(ref);
        expect(set).toHaveBeenCalledExactlyOnceWith(saved.two.keyRef, keyB);
      } else {
        expect(saved.one.keyRef).not.toBe(ref);
        expect(set).toHaveBeenCalledWith(saved.one.keyRef, keyA);
      }
      if (state === "shared") {
        expect(saved.neighbor.keyRef).toBe(ref);
        expect(await fileStore.get(ref)).toBe(oldKey);
      }
      expect(remove).not.toHaveBeenCalled();
      expect(await fileStore.get(ref)).toBe(state === "same" ? keyA : oldKey);
      expect(log.join(" ")).not.toContain(oldKey);
    }, 20_000);

  it("keeps the original files and skips store writes when the second company ID is wrong", async () => {
    const before = legacy();
    mockTukonta(999);
    keys.set("tukonta-mcp/one", "tuk_test_prior");
    expect(await execute("setup", vi.fn(async () => true))).toBe(false);
    expect([...keys]).toEqual([["tukonta-mcp/one", "tuk_test_prior"]]);
    expect(text(codex)).toBe(before.config);
    expect(text(profiles)).toBe(before.profileText);
    expect(log).toContain("Не удалось проверить ключ компании „two“: компания не совпадает с сохранённой.");
    expect(log).toContain("Ничего не изменено, прежнее подключение работает.");
    expect(existsSync(installPath(home, env, process.platform))).toBe(false);
    expect(log.join(" ")).not.toMatch(/tuk_test_/u);
  });

  it.each([false, true])("reports the company's connection error without exposing secrets (verbose=%s)", async (verbose) => {
    const before = legacy();
    const verify = vi.fn(async () => { throw new CompanyError("connect_timeout", undefined, `request failed for ${keyA}`); });
    expect(await execute("setup", vi.fn(async () => true), { verify }, verbose)).toBe(false);
    expect(log).toContain("Не удалось проверить ключ компании „one“: нет связи с Tukonta, истекло время подключения.");
    expect(log).toContain("Ничего не изменено, прежнее подключение работает.");
    expect(text(codex)).toBe(before.config);
    expect(text(profiles)).toBe(before.profileText);
    const report = log.join("\n");
    expect(report).not.toContain(keyA);
    expect(report.includes(profiles)).toBe(verbose);
    expect(report.includes("verify-company · CompanyError (connect_timeout)")).toBe(verbose);
  });

  it.each([
    ["unauthorized", "Tukonta отклонила ключ"],
    ["dns", "нет связи с Tukonta"],
  ] as const)("explains %s without printing the upstream error", async (code, message) => {
    const before = legacy();
    const verify = vi.fn(async () => { throw new CompanyError(code, 401, keyA); });
    expect(await execute("setup", vi.fn(async () => true), { verify })).toBe(false);
    expect(log).toContain(`Не удалось проверить ключ компании „one“: ${message}.`);
    expect(text(codex)).toBe(before.config);
    expect(text(profiles)).toBe(before.profileText);
    expect(keys.size).toBe(0);
  });

  it("explains a key issued for the other environment before calling Tukonta", async () => {
    const before = legacy();
    const profileText = before.profileText.replace('"env":"sandbox"', '"env":"production"');
    write(profiles, profileText);
    const fetch = mockTukonta(22);
    expect(await execute("setup", vi.fn(async () => true))).toBe(false);
    expect(log).toContain("Не удалось проверить ключ компании „one“: ключ выпущен для другой среды.");
    expect(fetch).not.toHaveBeenCalled();
    expect(text(codex)).toBe(before.config);
    expect(text(profiles)).toBe(profileText);
    expect(keys.size).toBe(0);
  });

  it.each(["set", "read-back"] as const)("rolls back saved keys if store %s fails", async (failure) => {
    const before = legacy();
    const savedBefore = "tuk_test_existing_key";
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("x-api-key");
      return Promise.resolve(key === savedBefore ? new Response(null, { status: 401 })
        : Response.json({ id: key === keyA ? 11 : 22, business_name: "Synthetic company", cif: "X" }));
    });
    const profileSetup = JSON.parse(before.profileText);
    profileSetup.companies.one.keyRef = "tukonta-mcp/existing";
    const profileText = JSON.stringify(profileSetup);
    write(profiles, profileText);
    keys.set("tukonta-mcp/existing", savedBefore);
    const originalSet = store.set;
    store.set = async (ref, key) => {
      await originalSet(ref, key);
      if (key === keyB && failure === "set") throw new Error(keyB);
    };
    store.get = async (ref) => failure === "read-back" && keys.get(ref) === keyB ? undefined : keys.get(ref);
    expect(await execute("setup", vi.fn(async () => true), {}, true)).toBe(false);
    expect(log).toContain("Не удалось сохранить ключи в защищённое хранилище системы.");
    expect(log).toContain("Ничего не изменено, прежнее подключение работает.");
    expect(log.join("\n")).not.toContain(keyB);
    expect([...keys]).toEqual([["tukonta-mcp/existing", savedBefore]]);
    expect(text(codex)).toBe(before.config);
    expect(text(profiles)).toBe(profileText);
  });

  it("reports an incomplete rollback if an inserted key cannot be deleted", async () => {
    const before = legacy();
    mockTukonta(22);
    store.get = async () => undefined;
    store.delete = async () => { throw new Error(keyA); };
    expect(await execute("setup", vi.fn(async () => true), {}, true)).toBe(false);
    expect(log).toContain(translate("ru", "migrate.couldNotRemoveUnpublishedKey"));
    expect(log).toContain(`Откат выполнен частично. Проверьте подключение командой npx -y @hospinteltech/tukonta-mcp@latest setup --check`);
    expect(log.join("\n")).not.toContain(keyA);
    expect(text(codex)).toBe(before.config);
    expect(text(profiles)).toBe(before.profileText);
    expect(keys.size).toBe(1);
  });

  it.each(["codex", "profiles"] as const)("retains concurrent changes to %s and rolls back only the migration", async (file) => {
    const before = legacy();
    mockTukonta(22);
    const newCodex = before.config + "\n# external edit\n";
    const newProfiles = before.profileText + "\n";
    const originalSet = store.set;
    store.set = async (ref, key) => {
      await originalSet(ref, key);
      write(file === "codex" ? codex : profiles, file === "codex" ? newCodex : newProfiles);
    };
    expect(await execute("setup", vi.fn(async () => true))).toBe(false);
    expect(log).toContain("Настройки Codex или профили изменились во время установки, запустите установку снова.");
    expect(log).toContain("Установка ничего не изменила.");
    expect(text(codex)).toBe(file === "codex" ? newCodex : before.config);
    expect(text(profiles)).toBe(file === "profiles" ? newProfiles : before.profileText);
    expect(keys.size).toBe(0);
  });

  it("reports malformed TOML before editing files and masks a key embedded in a verbose path", async () => {
    const codexHome = join(home, keyA);
    const path = join(codexHome, "config.toml");
    const malformed = `[mcp_servers.tukonta.env]\nTUKONTA_KEY_ONE = "${keyB}\n`;
    write(path, malformed);
    expect(await execute("setup", undefined, { env: { ...env, CODEX_HOME: codexHome } }, true)).toBe(false);
    expect(log).toContain("Не удалось разобрать настройки Codex (config.toml).");
    expect(log).toContain("Установка ничего не изменила.");
    expect(log.join("\n")).toContain(join(home, "[скрыто]", "config.toml"));
    expect(log.join("\n")).not.toContain(keyA);
    expect(log.join("\n")).not.toContain(keyB);
    expect(text(path)).toBe(malformed);
    expect(existsSync(profiles)).toBe(false);
  });

  it.each(["add", "remove"])("rolls back a partially applied codex mcp %s and its backup", async (action) => {
    const original = "[mcp_servers.tukonta]\ncommand = 'old'\n";
    write(codex, original);
    write(codex + ".bak", "# previous backup\n");
    const settings = { find: (name: string) => name === "codex" ? { file: "codex", prefix: [] } : undefined,
      run: vi.fn((_cli, args: string[]) => {
        write(codex, args[1] === "remove" ? "# removed\n" : "[mcp_servers.tukonta]\ncommand = 'partial'\n");
        return args[1] !== action;
      }) };
    expect(await execute("setup", undefined, settings)).toBe(false);
    expect(log).toContain(`Команда codex mcp ${action} завершилась с ошибкой.`);
    expect(log).toContain("Ничего не изменено, прежнее подключение работает.");
    expect(text(codex)).toBe(original);
    expect(text(codex + ".bak")).toBe("# previous backup\n");
    expect(existsSync(profiles)).toBe(false);
  });

  it("keeps the published profiles and their keys if the Codex registration fails", async () => {
    const before = legacy();
    const remoteConfig = before.config.replace('command = "node"', 'url = "https://example.test/mcp"');
    write(codex, remoteConfig);
    write(codex + ".bak", "# backup before migration\n");
    mockTukonta(22);
    expect(await execute("setup", vi.fn(async () => true))).toBe(false);
    expect(log[0]).toBe(privacyNotice);
    expect(log.filter((line) => line.includes("PRIVACY.md"))).toEqual([privacyNotice]);
    expect(log).toContain(translate("ru", "migrate.profilesSavedCodexUpdateFailed"));
    expect(text(codex)).toBe(remoteConfig);
    expect(text(codex + ".bak")).toBe("# backup before migration\n");
    const saved = JSON.parse(text(profiles)).companies;
    expect([...keys]).toEqual([[saved.one.keyRef, keyA], [saved.two.keyRef, keyB]]);
    expect(saved.one).not.toHaveProperty("keyEnv");
    expect(saved.two).not.toHaveProperty("keyEnv");
  });

  it.runIf(process.platform === "linux")("falls back on a binding load failure but reports denied access after opening", async () => {
    const binding = join(home, "keyring.cjs");
    write(binding, 'throw new Error("load failed");');
    vi.stubEnv("NAPI_RS_NATIVE_LIBRARY_PATH", binding);
    const nativeStore = systemKeyStore(profiles);
    const ref = "tukonta-mcp/demo";
    expect(await nativeStore.set(ref, keyA)).toBe("file");
    expect(await nativeStore.get(ref)).toBe(keyA);
    write(binding, 'exports.AsyncEntry = class { getPassword() { throw new Error("denied"); } };');
    await expect(nativeStore.get("tukonta-mcp/other")).rejects.toThrow();
  });

  it.runIf(process.platform === "linux")("uses the private file when native write verification finds no entry", async () => {
    legacy();
    mockTukonta(22);
    const native = vi.fn(async (_service: string, _ref: string, action: string) => {
      if (action === "set") throw new Error(keyA);
      return { value: null };
    });
    const savedStore = systemKeyStore(profiles, native);
    expect(await execute("setup", vi.fn(async () => true), { storeFor: () => savedStore }, true)).toBe(true);
    const path = join(dirname(profiles), readdirSync(dirname(profiles)).find((name) => /^keys-.*\.json$/u.test(name))!);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const { one, two } = JSON.parse(text(profiles)).companies;
    expect(await systemKeyStore(profiles).get(one.keyRef)).toBe(keyA);
    expect(await systemKeyStore(profiles).get(two.keyRef)).toBe(keyB);
    const storageBefore = text(path);
    mockTukonta(22);
    expect(await execute("check", undefined, { storeFor: () => savedStore, probe: async () => true })).toBe(true);
    expect(log).toContain("  Хранилище ключей · резервный файл · запись и удаление проверены.");
    expect(text(path)).toBe(storageBefore);
    expect(log.join("\n")).not.toContain(keyA);
    expect(log.join("\n")).not.toContain(keyB);
    expect(native.mock.calls.map((call) => call[2])).toEqual(["set", "get", "set", "get", "set", "get"]);
  });

  it.runIf(process.platform === "linux")("times out a native write blocked by an unlock prompt and uses the private file", async () => {
    const binding = join(home, "keyring.cjs");
    const started = join(home, "native-write-started");
    write(binding, `
      const { writeFileSync } = require("node:fs");
      exports.AsyncEntry = class {
        getPassword() { return null; }
        setPassword() {
          writeFileSync(${JSON.stringify(started)}, "");
          return new Promise(() => setInterval(() => {}, 1000));
        }
      };
    `);
    vi.stubEnv("NAPI_RS_NATIVE_LIBRARY_PATH", binding);
    const nativeStore = systemKeyStore(profiles);
    const ref = "tukonta-mcp/blocked-test";
    expect(await nativeStore.set(ref, keyA)).toBe("file");
    expect(existsSync(started)).toBe(true);
    expect(await nativeStore.get(ref)).toBe(keyA);
    await nativeStore.delete(ref);
    expect(readdirSync(dirname(profiles))).toEqual([]);
  }, 12_000);

  it.each([
    ["1.10.0", "1.10.0"],
    ["1.9.9", "1.9.9"],
    ["1.9.0", undefined],
    ["1.8.9", undefined],
    ["2.0.0; invalid", undefined],
    [null, undefined],
  ])("checks for an update to the installed package with npm response %s", async (version, newer) => {
    const app = installPath(home, env, process.platform);
    write(join(app, "current"), "version-test");
    write(join(app, "versions", "version-test", "package.json"), '{"version":"1.9.0"}');
    write(codex, `[mcp_servers.tukonta]\ncommand = ${JSON.stringify(process.execPath)}\n`);
    write(profiles, '{"default":null,"companies":{}}');
    const current = text(join(app, "current"));
    const fetch = vi.fn<typeof globalThis.fetch>();
    if (version === null) fetch.mockRejectedValue(new Error("network unavailable"));
    else fetch.mockResolvedValue(Response.json({ version }));
    vi.stubGlobal("fetch", fetch);

    await expect(execute("check", undefined, { probe: async () => true })).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://registry.npmjs.org/@hospinteltech%2Ftukonta-mcp/latest", {
      signal: expect.any(AbortSignal),
    });
    expect(log).toContain("Установленная версия коннектора: 1.9.0.");
    expect(log.join(" ")).not.toContain("PRIVACY.md");
    const update = log.find((message) => message.startsWith("Доступна версия"));
    expect(update).toBe(newer === undefined ? undefined :
      `Доступна версия ${newer}. Для обновления выполните npx -y @hospinteltech/tukonta-mcp@${newer} setup`);
    expect(text(join(app, "current"))).toBe(current);
  });

  it("reports a broken command without starting it or printing the configured key", async () => {
    legacy();
    const fetch = mockTukonta(22);
    write(codex, editCodex(text(codex), { launch: { command: join(home, "missing"), args: [] } }));
    const probe = vi.fn(async () => true);
    expect(await execute("check", undefined, { probe })).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    expect(log.join("\n")).toContain("Команда запуска не найдена.");
    expect(log.join("\n")).toContain("one · ключ проверен.");
    expect(fetch.mock.calls.map(([url, options]) => [String(url), options?.method])).toEqual(
      Array(2).fill(["https://api-sandbox.tukonta.com/v1/company/", "GET"]));
    expect(keys.size).toBe(0);
    expect(log.join("\n")).not.toMatch(/tuk_test_/u);
  });

  it("unregisters and removes the app, and asks separately before deleting profiles and keys", async () => {
    write(codex, "# keep this\n[mcp_servers.other]\ncommand = 'other'\n");
    write(profiles, '{"default":"a","companies":{"a":{"env":"sandbox","keyRef":"tukonta-mcp/a"}}}');
    keys.set("tukonta-mcp/a", keyA);
    expect(await execute("setup")).toBe(true);
    log.length = 0;
    expect(await execute("uninstall")).toBe(true);
    expect(log.join(" ")).not.toContain("PRIVACY.md");
    expect(text(codex)).toBe("# keep this\n[mcp_servers.other]\ncommand = 'other'\n");
    expect(existsSync(installPath(home, env, process.platform))).toBe(false);
    expect(existsSync(profiles)).toBe(true);
    expect(keys.has("tukonta-mcp/a")).toBe(true);
    expect(await execute("uninstall", vi.fn(async () => true))).toBe(true);
    expect(existsSync(profiles)).toBe(false);
    expect(keys.size).toBe(0);
  });

  it("retains a registration with legacy inline secrets until separately authorized to delete them", async () => {
    const before = legacy();
    expect(await execute("uninstall")).toBe(false);
    expect(text(codex)).toBe(before.config);
    expect(await execute("uninstall", vi.fn(async () => true))).toBe(true);
    expect(codexEntry(text(codex))).toBeUndefined();
    expect(text(codex + ".bak")).not.toMatch(/tuk_test_/u);
  });
});

describe("terminal confirmation", () => {
  it.each([
    ["д", true], ["да", true], ["y", true], ["yes", true], ["s", true], ["sí", true], ["si", true], ["b", true], ["bai", true],
    ["н", false], ["нет", false], ["n", false], ["no", false], ["e", false], ["ez", false],
    [" Д ", true], ["NO", false],
  ])("accepts %s as the selected answer", async (value, expected) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const answer = askConfirmation("Подключить к Codex? [да/нет] ", input, output);
    input.end(value + "\n");
    await expect(answer).resolves.toBe(expected);
  });

  it("repeats the Russian prompt for empty and unrecognized replies", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const question = "Подключить к Codex? [да/нет] ";
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    const answer = askConfirmation(question, input, output);
    input.end("maybe\n\nyes\n");
    await expect(answer).resolves.toBe(true);
    expect(chunks.join("")).toBe(question.repeat(3));
  });
});
