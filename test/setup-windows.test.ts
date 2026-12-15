import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, profileConfigPath, type Profile } from "../src/config/index.js";
import * as keyStoreModule from "../src/config/key-store.js";
import type { KeyStore } from "../src/config/key-store.js";
import { resolveProfilePath } from "../src/config/profile-path.js";
import { translate } from "../src/i18n/index.js";
import { cleanDisplacedProfile } from "../src/setup/cleanup.js";
import { codexEntry } from "../src/setup/codex-config.js";
import { discoverClients } from "../src/setup/clients.js";
import { installPath, manageSetup } from "../src/setup/index.js";
import { CompanyError, type getCompany } from "../src/tukonta/company.js";

const windowsHome = String.raw`C:\Users\u`;
const linuxPath = "/home/u/.config/tukonta-mcp/config.json";
const empty = JSON.stringify({ default: null, companies: {} });
const synthetic = ["tuk_test_setup_sandbox", "tuk_setup_hit", "tuk_setup_personal"];
const variables = ["TUKONTA_KEY_SANDBOX", "TUKONTA_KEY_HIT", "TUKONTA_API_KEY"];

it("resolves paths for the server and installer independently of the test host", () => {
  const defaultPath = String.raw`C:\Users\u\.config\tukonta-mcp\config.json`;
  expect(resolveProfilePath("win32", windowsHome, linuxPath)).toMatchObject({ path: defaultPath, isDefault: true, wslPath: linuxPath });
  for (const path of [String.raw`D:\profiles\config.json`, String.raw`\\server\share\config.json`, "//server/share/config.json"]) {
    expect(profileConfigPath("win32", windowsHome, path)).toBe(win32.normalize(path));
  }
  expect(() => profileConfigPath("win32", windowsHome, linuxPath)).toThrowError(new ConfigError("wsl_profile_path"));
  expect(profileConfigPath("linux", "/home/u", linuxPath)).toBe(linuxPath);
  expect(profileConfigPath("darwin", "/Users/u", linuxPath)).toBe(linuxPath);
});

describe("Windows setup", () => {
  const cwd = process.cwd();
  let dir: string, home: string, codex: string, claude: string, profiles: string, old: string, wsl: string;
  let keys: Map<string, string>, output: string[], store: KeyStore;
  let settings: NonNullable<Parameters<typeof manageSetup>[2]>;

  function write(path: string, contents: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  const text = (path: string) => readFileSync(path, "utf8");
  function legacy() {
    write(codex, `[mcp_servers.tukonta]\ncommand = "wsl.exe"\n[mcp_servers.tukonta.env]\n` +
      `TUKONTA_MCP_CONFIG = ${JSON.stringify(wsl)}\nWSLENV = "FIRST/p:TUKONTA_MCP_CONFIG/u:LAST"\n` +
      variables.map((name, i) => `${name} = "${synthetic[i]}"`).join("\n") +
      '\nTUKONTA_ENV = "production"\nTUKONTA_COMPANY_ID = "3"\nKEEP = "value"\n');
    write(claude, JSON.stringify({ mcpServers: { tukonta: { command: "old", env: {
      TUKONTA_MCP_CONFIG: old, WSLENV: "TUKONTA_MCP_CONFIG/up", KEEP: "claude",
    } } } }));
  }
  const company = (id: number) => ({ id, business_name: "Synthetic company", cif: "X" });
  const lookup = vi.fn<typeof getCompany>(async (profile) => company(1 + synthetic.indexOf(profile.apiKey)));
  const confirm = vi.fn<(prompt: string) => Promise<boolean>>(async () => true);
  const run = (mode: "setup" | "check" | "uninstall" = "setup", verbose = true) =>
    manageSetup(mode, { yes: true, confirm, verbose, output: (s) => output.push(s) }, settings);
  const missingWsl = vi.fn(async () => { throw Object.assign(new Error(synthetic[0]), { code: "ENOENT" }); });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "t24c-windows-"));
    // On POSIX, drive paths are filenames. Keep all simulated Windows files inside this worker's temp cwd.
    process.chdir(dir);
    home = process.platform === "win32" ? join(dir, "Users", "u") : windowsHome;
    profiles = win32.join(home, ".config", "tukonta-mcp", "config.json");
    wsl = process.platform === "win32"
      ? "/" + win32.relative(win32.parse(dir).root, win32.join(dir, "home", "u", ".config", "tukonta-mcp", "config.json")).replaceAll("\\", "/")
      : linuxPath;
    old = win32.resolve(home, wsl);
    codex = join(dir, "codex", "config.toml");
    claude = join(dir, "claude", ".claude.json");
    const source = join(dir, "package");
    write(join(source, "package.json"), '{"type":"module","dependencies":{}}');
    write(join(source, "dist", "server.js"), "// fixture");
    write(join(source, "LICENSE"), "Test license");
    write(join(source, "NOTICE.md"), "Test notices");
    keys = new Map();
    store = { get: async (ref) => keys.get(ref), set: async (ref, key) => { keys.set(ref, key); },
      delete: async (ref) => { keys.delete(ref); } };
    settings = { platform: "win32", home, source, env: { TUKONTA_MCP_LANG: "ru", CODEX_HOME: dirname(codex), CLAUDE_CONFIG_DIR: dirname(claude),
      LOCALAPPDATA: join(dir, "appdata"), APPDATA: join(dir, "roaming") }, find: () => undefined,
      storeFor: () => store, lookup, wslExec: missingWsl, probe: async () => true };
    output = [];
    vi.clearAllMocks();
    legacy();
  });
  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  describe("Claude Desktop installations", () => {
    let msix: string;
    let data: string;
    let standalone: string;

    beforeEach(() => {
      rmSync(dirname(codex), { recursive: true });
      rmSync(claude);
      msix = join(settings.env!.LOCALAPPDATA!, "Packages", "Claude_x", "LocalCache", "Roaming", "Claude", "claude_desktop_config.json");
      data = join(settings.env!.LOCALAPPDATA!, "Claude-Data", "claude_X", "claude_desktop_config.json");
      standalone = join(settings.env!.APPDATA!, "Claude", "claude_desktop_config.json");
    });

    afterEach(() => vi.restoreAllMocks());

    it("finds Claude on Windows with only the MSIX roaming directory present", async () => {
      mkdirSync(dirname(msix), { recursive: true });
      mkdirSync(join(settings.env!.LOCALAPPDATA!, "Packages", "Claude_unused"), { recursive: true });
      expect(await run("check")).toBe(false);
      expect(output).toContain(`Claude Desktop (Microsoft Store) · ${msix}`);
      expect(output).toContain("  Запись tukonta отсутствует.");

      expect(await run()).toBe(true);
      const launcher = join(installPath(home, settings.env!, "win32"), "dist", "server.js");
      expect(JSON.parse(text(msix)).mcpServers.tukonta).toEqual({ command: process.execPath, args: [launcher] });
      expect(existsSync(dirname(standalone))).toBe(false);
    });

    it("discovers a registered package before Claude creates its roaming directory", () => {
      const clients = discoverClients(home, settings.env!, "win32", settings.find, () => ["Claude_x"]);
      expect(clients).toEqual([{ kind: "claude-desktop-msix", name: "Claude Desktop (Microsoft Store)", path: msix }]);
    });

    it.each([false, true])("registers standalone Claude Desktop on Windows (also MSIX: %s)", async (withMsix) => {
      mkdirSync(dirname(standalone), { recursive: true });
      if (withMsix) {
        mkdirSync(dirname(msix), { recursive: true });
        mkdirSync(join(settings.env!.LOCALAPPDATA!, "Programs", "Claude"), { recursive: true });
      }
      expect(await run()).toBe(true);
      expect(JSON.parse(text(standalone)).mcpServers.tukonta.command).toBe(process.execPath);
      if (withMsix) expect(JSON.parse(text(msix)).mcpServers.tukonta.command).toBe(process.execPath);
      else expect(existsSync(msix)).toBe(false);
      output.length = 0;
      expect(await run("check")).toBe(true);
      expect(output).toContain(`Claude Desktop · ${standalone}`);
      expect(output.includes(`Claude Desktop (Microsoft Store) · ${msix}`)).toBe(withMsix);
    });

    it("detects an ignored roaming entry and checks MSIX even when Codex works", async () => {
      mkdirSync(dirname(msix), { recursive: true });
      const ignored = '{"mcpServers":{"tukonta":{"command":"old"}}}';
      write(standalone, ignored);
      write(codex, `[mcp_servers.tukonta]\ncommand = ${JSON.stringify(process.execPath)}\n`);
      write(profiles, '{"default":null,"companies":{}}');
      const warning = "Эту запись Claude Desktop не читает. Запустите установку снова.";
      expect(await run("check")).toBe(false);
      expect(output).toContain(warning);
      expect(output).not.toContain(`Claude Desktop · ${standalone}`);
      expect(await run()).toBe(true);
      expect(await run("check", false)).toBe(true);
      expect(text(standalone)).toBe(ignored);
      expect(existsSync(standalone + ".bak")).toBe(false);
    });

    it("backs up an MSIX config and removes only tukonta on uninstall", async () => {
      const original = '{"mcpServers":{"another":{"command":"kept"}},"preferences":{"keep":true}}';
      write(msix, original);
      write(standalone, '{"mcpServers":{"tukonta":{"command":"old"}}}');
      expect(await run()).toBe(true);
      expect(text(msix + ".bak")).toBe(original);
      confirm.mockResolvedValueOnce(false);
      expect(await run("uninstall")).toBe(true);
      expect(JSON.parse(text(msix))).toEqual(JSON.parse(original));
      expect(JSON.parse(text(standalone)).mcpServers).toEqual({});
    }, 15_000); // Setup and uninstall run several native Windows ACL helpers.

    it.each([
      [false, false, false, []],
      [false, false, true, ["roaming"]],
      [false, true, false, ["cache"]],
      [false, true, true, ["cache"]],
      [true, false, false, ["data"]],
      [true, false, true, ["data"]],
      [true, true, false, ["data"]],
      [true, true, true, ["data"]],
    ] as const)("selects only the active path (data=%s, cache=%s, roaming=%s)", (hasData, hasCache, hasRoaming, selected) => {
      if (hasData) {
        mkdirSync(dirname(data), { recursive: true });
        mkdirSync(join(settings.env!.LOCALAPPDATA!, "Packages", "Claude_x"), { recursive: true });
      }
      if (hasCache) mkdirSync(dirname(msix), { recursive: true });
      if (hasRoaming) mkdirSync(dirname(standalone), { recursive: true });
      write(join(settings.env!.LOCALAPPDATA!, "Claude-Data", "claude_other", "claude_desktop_config.json"), "{}");
      const names = { cache: msix, data, roaming: standalone };
      expect(discoverClients(home, settings.env!, "win32", settings.find).map(({ path }) => path))
        .toEqual(selected.map((name) => names[name]));
    });

    it.each(["AnthropicClaude", "Programs/Claude"])("registers separate MSIX and standalone clients (%s)", async (installation) => {
      mkdirSync(dirname(data), { recursive: true });
      mkdirSync(dirname(msix), { recursive: true });
      mkdirSync(join(settings.env!.LOCALAPPDATA!, installation), { recursive: true });
      expect(await run()).toBe(true);
      expect(JSON.parse(text(data)).mcpServers.tukonta.command).toBe(process.execPath);
      expect(JSON.parse(text(standalone)).mcpServers.tukonta.command).toBe(process.execPath);
      expect(existsSync(msix)).toBe(false);
    });

    it("moves only tukonta from LocalCache into the selected file and preserves both backups", async () => {
      const original = '{"preferences" : ["keep", 123456789012345678901], "coworkUserFilesPath" : "folder"}\r\n';
      write(data, original);
      const oldEntry = '{"command":"old","env":{"KEEP":"custom"}}';
      const oldConfig = `{"mcpServers":{"tukonta":${oldEntry}, "neighbor"  : { "command":"neighbor" }},"oldSetting" : true}`;
      write(msix, oldConfig);
      const archived = '{"mcpServers":{"tukonta":{"command":"other"}}}';
      write(standalone, archived);
      expect(await run("check")).toBe(false);
      expect(output).toContain(`Claude Desktop (Microsoft Store) · ${data}`);
      expect(output).toContain(`  ${msix} · не используется этой версией.`);
      expect(output).toContain(`  ${standalone} · не используется этой версией.`);
      expect(output).toContain("Эту запись Claude Desktop не читает. Запустите установку снова.");
      expect(await run()).toBe(true);
      expect(JSON.parse(text(data)).mcpServers.tukonta).toMatchObject({ command: process.execPath, env: { KEEP: "custom" } });
      expect(text(data)).toContain(original.slice(0, original.lastIndexOf("}")) + ",");
      expect(text(data + ".bak")).toBe(original);
      expect(text(msix)).toBe('{"mcpServers":{"neighbor"  : { "command":"neighbor" }},"oldSetting" : true}');
      expect(text(msix + ".bak")).toBe(oldConfig);
      expect(text(standalone)).toBe(archived);
      expect(await run("check")).toBe(true);
    });

    it("changes only the selected entry's value in a large existing file with BOM and CRLF", async () => {
      mkdirSync(dirname(msix), { recursive: true });
      const oldEntry = '{ "command" : "old", "args" : [] }';
      const original = '\uFEFF{\r\n  "preferences": {"decoy":{"mcpServers":{"tukonta":12}}, "escaped":"\\u0410", ' +
        '"big":[90071992547409931234, -0, 1e1], "text":"' + "строка{},[] ".repeat(2800) +
        '"},\r\n  "mcpServers": {"z" : {}, "tuk\\u006fnta" : ' + oldEntry + ', "a" : {}},\r\n  "tail" : true\r\n}\r\n';
      write(data, original);
      expect(await run()).toBe(true);
      const launcher = join(installPath(home, settings.env!, "win32"), "dist", "server.js");
      expect(text(data)).toBe(original.replace(oldEntry, JSON.stringify({ command: process.execPath, args: [launcher] })));
      expect(text(data + ".bak")).toBe(original);
    });

    it("uninstalls from all three paths and from the data directory left by a removed package", async () => {
      const orphan = join(settings.env!.LOCALAPPDATA!, "Claude-Data", "claude_removed", "claude_desktop_config.json");
      const config = '{"mcpServers":{"other" : {"command":"kept"}, "tukonta" : {"command":"old"}},"preferences" : {}}';
      for (const path of [msix, data, standalone, orphan]) write(path, config);
      expect(await run("uninstall")).toBe(true);
      for (const path of [msix, data, standalone, orphan]) {
        expect(text(path)).toBe('{"mcpServers":{"other" : {"command":"kept"}},"preferences" : {}}');
        expect(text(path + ".bak")).toBe(config);
      }
    }, 15_000); // Each of the four configs and its backup are written with native ACLs.

    it.each(["data", "cache"])("rolls back both configs and backups if the %s write fails", async (failure) => {
      const original = '{"mcpServers":{"tukonta":{"command":"old"}}}';
      const active = '{"preferences" : {"untouched":true}}\n';
      write(msix, original);
      write(data, active);
      for (const path of [msix, data]) write(path + ".bak", "prior backup");
      const writePrivateFile = keyStoreModule.writePrivateFile;
      vi.spyOn(keyStoreModule, "writePrivateFile").mockImplementation((path, value) => {
        if (path === (failure === "data" ? data : msix)) throw new Error("MSIX config is locked");
        writePrivateFile(path, value);
      });
      expect(await run()).toBe(false);
      expect(text(msix)).toBe(original);
      expect(text(data)).toBe(active);
      for (const path of [msix, data]) expect(text(path + ".bak")).toBe("prior backup");
      expect(existsSync(profiles)).toBe(false);
      expect(existsSync(installPath(home, settings.env!, "win32"))).toBe(false);
    });

  });

  it.each([false, true])("moves three unbound keys after one question and repairs both clients (verbose=%s)", async (verbose) => {
    write(old, empty);
    writeFileSync(old + ".lock", "", { mode: 0o600 });
    expect(await run("setup", verbose), output.join("\n")).toBe(true);
    expect(confirm).toHaveBeenCalledExactlyOnceWith("В настройках Codex найдены ключи компаний (3). Перенести их в защищённое хранилище и создать профили? [да/нет] ");
    expect(lookup.mock.calls.map(([p]) => p.env)).toEqual(["sandbox", "production", "production"]);
    expect(new Set(lookup.mock.calls.map(([, ctx]) => ctx?.deadline)).size).toBe(1);
    expect(missingWsl).toHaveBeenCalledExactlyOnceWith("wsl.exe", ["--exec", "cat", wsl],
      { encoding: "utf8", timeout: 5000, windowsHide: true });
    const parsed = JSON.parse(text(profiles));
    expect(parsed.default).toBe("hit");
    expect(Object.keys(parsed.companies)).toEqual(["sandbox", "hit", "main"]);
    for (const [i, name] of ["sandbox", "hit", "main"].entries()) {
      const p = parsed.companies[name];
      expect(p).toEqual({ expectedCompanyId: i + 1, env: i ? "production" : "sandbox", allowWrite: false,
        documentLanguage: "es", keyRef: expect.stringMatching(/^tukonta-mcp\//u) });
      expect(keys.get(p.keyRef)).toBe(synthetic[i]);
    }
    expect(codexEntry(text(codex))).toMatchObject({ env: { KEEP: "value", WSLENV: "FIRST/p:LAST" } });
    expect(text(codex)).not.toContain("TUKONTA_MCP_CONFIG");
    expect(JSON.parse(text(claude)).mcpServers.tukonta.env).toEqual({ KEEP: "claude" });
    for (const path of [codex, codex + ".bak"]) {
      expect(text(path)).not.toMatch(/TUKONTA_(KEY_|API_KEY|ENV|COMPANY_ID)/u);
      for (const key of synthetic) expect(text(path)).not.toContain(key);
    }
    expect(existsSync(old)).toBe(false);
    expect(existsSync(old + ".lock")).toBe(false);
    const report = output.join("\n");
    expect(report.includes(wsl)).toBe(verbose);
    expect(report.includes(profiles)).toBe(verbose);
    expect(report.includes("WSL не установлена")).toBe(verbose);
    expect(report).toContain("hit · рабочая среда · только чтение");
    expect(report).toContain("измени настройки компании hit");
    for (const key of synthetic) expect(report + text(profiles)).not.toContain(key);
  });

  it("uses only WSL names and settings with verified identities, including the WSL default", async () => {
    const source = { default: "Личный", companies: {
      HIT: { env: "production", expectedCompanyId: "2", keyRef: "tukonta-mcp/wsl-hit", allowWrite: false,
        documentLanguage: "eu", requireElicitation: true, ignored: "tuk_wsl_secret" },
      Личный: { env: "production", expectedCompanyId: 3, keyEnv: "WSL_ONLY", allowWrite: true },
      Extra: { env: "sandbox", expectedCompanyId: 77, keyRef: "tukonta-mcp/wsl-extra" },
    } };
    settings.wslExec = vi.fn(async () => ({ stdout: JSON.stringify(source) }));
    expect(await run(), output.join("\n")).toBe(true);
    const saved = JSON.parse(text(profiles));
    expect(saved.default).toBe("Личный");
    expect(Object.keys(saved.companies)).toEqual(["sandbox", "HIT", "Личный"]);
    expect(saved.companies.HIT).toMatchObject({ expectedCompanyId: 2, documentLanguage: "eu",
      requireElicitation: true, allowWrite: false });
    expect(saved.companies.Личный.allowWrite).toBe(true);
    for (const marker of ["wsl-hit", "WSL_ONLY", "wsl-extra", "tuk_wsl_secret"]) {
      expect(output.join(" ") + text(profiles) + [...keys.values()].join(" ")).not.toContain(marker);
    }
  });

  it("checks the same three stored bindings for both clients after a repeat installation", async () => {
    expect(await run(), output.join("\n")).toBe(true);
    const saved = text(profiles);
    const stored = [...keys];
    expect(await run(), output.join("\n")).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(text(profiles)).toBe(saved);
    output.length = 0;
    const verify = vi.fn(async (p: Profile) => {
      const id = synthetic.indexOf(p.apiKey) + 1;
      expect(p.expectedCompanyId).toBe(id);
      return { company: company(id), rateLimits: {}, fetchedAt: "" };
    });
    settings.verify = verify;
    expect(await run("check")).toBe(true);
    expect(output.filter((line) => line === `  Файл профилей · ${profiles}`)).toHaveLength(2);
    expect(output.filter((line) => line === "  Профили (3).")).toHaveLength(2);
    expect(verify.mock.calls.map(([p]) => p.name)).toEqual(["sandbox", "hit", "main", "sandbox", "hit", "main"]);
    expect([...keys]).toEqual(stored);
  });

  it.each(["timeout", "json"])("continues without WSL metadata after %s", async (failure) => {
    settings.wslExec = async () => {
      if (failure === "timeout") throw Object.assign(new Error(synthetic[0]), { killed: true });
      return { stdout: synthetic[0] };
    };
    expect(await run(), output.join("\n")).toBe(true);
    expect(JSON.parse(text(profiles)).default).toBe("hit");
    expect(output.join(" ")).toContain(failure === "timeout" ? "истекли 5 секунд" : "некорректные данные");
    expect(output.join(" ")).not.toContain(synthetic[0]);
  });

  it.each(["same", "missing", "rejected", "different"])("reuses a matched profile with a %s stored key and avoids name collisions", async (state) => {
    write(profiles, JSON.stringify({ default: "hit", companies: {
      hit: { env: "production", expectedCompanyId: 99, keyRef: "tukonta-mcp/other" },
      preserved: { env: "sandbox", expectedCompanyId: "1", keyRef: "tukonta-mcp/existing" },
    } }));
    const ref = "tukonta-mcp/existing";
    if (state !== "missing") keys.set(ref, state === "same" ? synthetic[0] : "tuk_test_current");
    settings.verify = vi.fn(async (p: Profile) => {
      expect(p.apiKey).toBe("tuk_test_current");
      if (state === "rejected") throw new CompanyError("unauthorized");
      return { company: company(1), rateLimits: {}, fetchedAt: "" };
    });
    if (state === "different") {
      const before = [text(codex), text(profiles), text(claude)];
      expect(await run()).toBe(false);
      expect([text(codex), text(profiles), text(claude)]).toEqual(before);
      expect(keys.get(ref)).toBe("tuk_test_current");
      expect(output).toContain(translate("ru", "errors.differentKeysSameCompany", {
        first: variables[0], second: translate("ru", "errors.savedConnectionKey", { name: "preserved" }), no: translate("ru", "no"),
      }));
      const report = output.join(" ");
      expect(report).toContain(variables[0]);
      expect(report).toContain("preserved");
      for (const key of [...synthetic, "tuk_test_current"]) expect(report).not.toContain(key);
      return;
    }
    expect(await run(), output.join("\n")).toBe(true);
    const saved = JSON.parse(text(profiles));
    expect(saved.default).toBe("hit");
    expect(Object.keys(saved.companies)).toEqual(["hit", "preserved", "hit-2", "main"]);
    expect(keys.get(saved.companies.preserved.keyRef)).toBe(synthetic[0]);
    if (state === "same") expect(saved.companies.preserved.keyRef).toBe(ref);
    else {
      expect(saved.companies.preserved.keyRef).not.toBe(ref);
      expect(keys.get(ref)).toBe(state === "missing" ? undefined : "tuk_test_current");
    }
    expect(text(codex + ".bak")).not.toContain(synthetic[0]);
  });

  it("migrates a mixed set of bound and unbound keys with one confirmation", async () => {
    write(profiles, JSON.stringify({ default: "test", companies: {
      test: { env: "sandbox", expectedCompanyId: 1, keyEnv: variables[0] },
    } }));
    settings.verify = async () => ({ company: company(1), rateLimits: {}, fetchedAt: "" });
    expect(await run(), output.join("\n")).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(JSON.parse(text(profiles)).default).toBe("test");
    expect(keys.size).toBe(3);
  });

  it.each([false, true])("keeps all clients, profiles and keys after a second lookup fails (verbose=%s)", async (verbose) => {
    const before = [text(codex), text(claude)];
    write(codex + ".bak", "previous backup");
    write(profiles, empty);
    const set = vi.spyOn(store, "set");
    lookup.mockResolvedValueOnce(company(1)).mockRejectedValueOnce(new CompanyError("dns", undefined, synthetic[1]));
    expect(await run("setup", verbose)).toBe(false);
    expect([text(codex), text(claude)]).toEqual(before);
    expect(text(codex + ".bak")).toBe("previous backup");
    expect(text(profiles)).toBe(empty);
    expect(set).not.toHaveBeenCalled();
    expect(output.join(" ")).toContain("Не удалось проверить ключ из TUKONTA_KEY_HIT: нет связи с Tukonta.");
    expect(output.join(" ")).toContain("Ничего не изменено, прежнее подключение работает.");
    expect(output.join(" ")).not.toContain(synthetic[1]);
  });

  it("repairs both Windows clients after a key migration refusal without reading WSL or Tukonta", async () => {
    confirm.mockImplementationOnce(async () => {
      expect(output[0]).toContain("PRIVACY.md");
      return false;
    });
    expect(await run(), output.join("\n")).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(missingWsl).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    const app = installPath(home, settings.env!, "win32");
    const launch = { command: process.execPath, args: [join(app, "dist", "server.js")] };
    expect(existsSync(join(app, "current"))).toBe(true);
    expect(codexEntry(text(codex))).toEqual({
      ...launch, env: { ...Object.fromEntries(variables.map((name, i) => [name, synthetic[i]])),
        KEEP: "value", WSLENV: "FIRST/p:LAST", TUKONTA_ENV: "production", TUKONTA_COMPANY_ID: "3" },
    });
    expect(JSON.parse(text(claude)).mcpServers.tukonta).toEqual({ ...launch, type: "stdio", env: { KEEP: "claude" } });
    expect(text(codex + ".bak")).not.toMatch(/tuk_(?:test_)?setup_/u);
    expect(existsSync(profiles)).toBe(false);
    expect(keys.size).toBe(0);
    expect(output.filter((line) => line.includes("PRIVACY.md"))).toHaveLength(1);
    expect(output.at(-1)).toBe("Ключи остались в настройках Codex. Перенести их можно, запустив установку снова.");
  });

  it("creates profiles after verification and keeps them after a registration error", async () => {
    write(codex, text(codex).replace('command = "wsl.exe"', 'url = "https://example.test/mcp"'));
    const before = text(codex);
    settings.lookup = async (p) => {
      expect(existsSync(profiles)).toBe(false);
      expect(keys.size).toBe(0);
      return company(synthetic.indexOf(p.apiKey) + 1);
    };
    expect(await run()).toBe(false);
    expect(text(codex)).toBe(before);
    const saved = Object.values(JSON.parse(text(profiles)).companies) as { keyRef: string }[];
    expect(saved).toHaveLength(3);
    expect(saved.map(({ keyRef }) => keys.get(keyRef))).toEqual(synthetic);
    expect(output).toContain(translate("ru", "migrate.profilesSavedCodexUpdateFailed"));
  });

  it("reports the WSL path in --check without launching Codex or creating a misplaced profile", async () => {
    rmSync(claude);
    expect(await run("check")).toBe(false);
    expect(output).toContain(new ConfigError("wsl_profile_path").message);
    expect(existsSync(old)).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("preserves a previous profile still in use by a declined client", async () => {
    write(old, empty);
    expect(await manageSetup("setup", { output: (s) => output.push(s), verbose: true,
      confirm: async (prompt) => !prompt.includes("Подключить к Claude Code") }, settings)).toBe(true);
    expect(text(old)).toBe(empty);
    expect(output.join(" ")).toContain("на него есть ссылка");
    expect(JSON.parse(text(claude)).mcpServers.tukonta.env.TUKONTA_MCP_CONFIG).toBe(old);
  });

  it("removes only an exactly empty profile and leaves its parent directories", async () => {
    // The cleanup deliberately refuses symlink ancestors, including /var on macOS.
    const root = resolve(realpathSync.native(dir), "old-drive", "home");
    const target = join(root, "u", ".config", "tukonta-mcp", "config.json");
    for (const contents of ['{"default":"a","companies":{"a":{}}}', '{"default":null,"companies":{},"keep":true}']) {
      write(target, contents);
      await cleanDisplacedProfile(target, () => []);
      expect(text(target)).toBe(contents);
    }
    write(target, empty);
    await cleanDisplacedProfile(target, () => []);
    expect(existsSync(target + ".lock")).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(dirname(target))).toBe(true);
    expect(existsSync(dirname(root))).toBe(true);
  });
});
