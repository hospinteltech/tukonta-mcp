import { t } from "../i18n/index.js";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, rmSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { resolveProfilePath } from "../config/profile-path.js";
import { writePrivateFile } from "../config/key-store.js";
import { codexEntry, editCodex } from "./codex-config.js";
import { editDesktopConfig } from "./desktop-config.js";
import { ClientCommandError, settingsChanged, setupError, SetupError } from "./errors.js";
import { isDirectory, jsonConfig, readText, record, stringMap } from "./files.js";

export type Launch = { command: string; args: string[] };
type Executable = { file: string; prefix: string[] };
export type Client = {
  kind: "codex" | "claude-code" | "claude-desktop" | "claude-desktop-msix";
  name: string;
  path: string;
  cli?: Executable;
  inactivePaths?: string[];
  migrateFrom?: string;
};
export type Run = (cli: Executable, args: string[]) => boolean;

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return !isDirectory(path);
  } catch {
    return false;
  }
}

export function findCommand(command: string, env: NodeJS.ProcessEnv, platform = process.platform): Executable | undefined {
  for (const folder of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const file = resolve(folder, command + (platform === "win32" ? ".exe" : ""));
    if (executable(file)) return { file, prefix: [] };
    if (platform !== "win32" || !existsSync(resolve(folder, command + ".cmd"))) continue;
    // npm's Windows shims live beside their packages. Use Node directly to avoid shell expansion.
    const pkg = command === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
    const root = resolve(folder, "node_modules", pkg);
    const bin = jsonConfig(readText(join(root, "package.json"))).bin;
    const script = typeof bin === "string" ? bin : record(bin)[command];
    if (typeof script !== "string") continue;
    const entry = resolve(root, script);
    if (entry.startsWith(root + "\\") && existsSync(entry)) return { file: process.execPath, prefix: [entry] };
  }
  return undefined;
}

function codexConfigPath(home: string, env: NodeJS.ProcessEnv) {
  return resolve(env.CODEX_HOME || join(home, ".codex"), "config.toml");
}

const claudePackage = /^Claude_[a-z0-9]+$/iu;
const desktopConfig = "claude_desktop_config.json";

function claudeFolders(root: string) {
  return isDirectory(root) ? readdirSync(root, { withFileTypes: true })
    .filter((dir) => dir.isDirectory() && claudePackage.test(dir.name)).map((dir) => dir.name) : [];
}

function installedClaudePackages(localAppData: string) {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA ||
    resolve(localAppData).toLowerCase() !== resolve(process.env.LOCALAPPDATA).toLowerCase()) return [];
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
    "Get-AppxPackage -Name Claude | Select-Object -ExpandProperty PackageFamilyName"],
  { encoding: "utf8", timeout: 5000, windowsHide: true });
  return result.status === 0 ? result.stdout.split(/\s+/u).filter((name) => claudePackage.test(name)) : [];
}

function windowsClaudeClients(home: string, env: NodeJS.ProcessEnv, findPackages: typeof installedClaudePackages): Client[] {
  const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
  const packages = join(local, "Packages");
  const data = join(local, "Claude-Data");
  const current = new Map(claudeFolders(data).map((family) => [family.toLowerCase(), join(data, family)]));
  const roaming = (family: string) => join(packages, family, "LocalCache", "Roaming", "Claude");
  const families = new Map(findPackages(local).map((family) => [family.toLowerCase(), family]));
  for (const family of claudeFolders(packages)) {
    const id = family.toLowerCase();
    if (current.has(id) || isDirectory(roaming(family))) {
      families.set(id, family);
    }
  }
  const clients: Client[] = Array.from(families.entries()).sort().map(([id, family]) => {
    const old = roaming(family);
    const selected = current.get(id);
    const client: Client = {
      kind: "claude-desktop-msix", name: "Claude Desktop (Microsoft Store)", path: join(selected ?? old, desktopConfig),
    };
    if (selected && isDirectory(old)) {
      client.migrateFrom = join(old, desktopConfig);
      client.inactivePaths = [client.migrateFrom];
    }
    return client;
  });
  const legacy = join(env.APPDATA || join(home, "AppData", "Roaming"), "Claude", desktopConfig);
  const standalone = [join(local, "AnthropicClaude"), join(local, "Programs", "Claude")].some(isDirectory);
  // The MSIX "Edit Config" button can leave a legacy folder without a standalone install.
  if (standalone || (!clients.length && isDirectory(dirname(legacy)))) {
    clients.push({ kind: "claude-desktop", name: "Claude Desktop", path: legacy });
  } else if (clients.length && isDirectory(dirname(legacy))) {
    const msix = clients[0];
    msix.inactivePaths = [...(msix.inactivePaths ?? []), legacy];
  }
  return clients;
}

export function discoverClients(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform,
  find = findCommand, findPackages = installedClaudePackages): Client[] {
  const clients: Client[] = [];
  const codex = find("codex", env, platform);
  const codexPath = codexConfigPath(home, env);
  if (codex || isDirectory(dirname(codexPath))) clients.push({ kind: "codex", name: "Codex", path: codexPath, cli: codex });

  const claude = find("claude", env, platform);
  const claudePath = resolve(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  if (claude || existsSync(claudePath)) clients.push({ kind: "claude-code", name: "Claude Code", path: claudePath, cli: claude });

  if (platform === "win32") return clients.concat(windowsClaudeClients(home, env, findPackages));
  const desktopFolder = platform === "darwin" ? join(home, "Library", "Application Support", "Claude")
    : join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude");
  const desktopInstalled = isDirectory(desktopFolder) || (platform === "darwin" &&
    ["/Applications/Claude.app", join(home, "Applications", "Claude.app")].some(isDirectory));
  if (desktopInstalled) clients.push({
    kind: "claude-desktop", name: "Claude Desktop", path: join(desktopFolder, desktopConfig),
  });
  return clients;
}

export const runClient: Run = (cli, args) => {
  const { status, signal, error } = spawnSync(cli.file, [...cli.prefix, ...args],
    { stdio: "ignore", timeout: 15_000, windowsHide: true });
  if (status !== 0) throw new ClientCommandError(status, signal, error);
  return true;
};

export function clientEntry(client: Client, text = readText(client.path)): unknown {
  if (client.kind === "codex") return codexEntry(text, client.path);
  return record(jsonConfig(text).mcpServers).tukonta;
}

export function inactiveClients(client: Client): Client[] {
  return (client.inactivePaths ?? []).map((path) => ({ kind: client.kind, name: client.name, path }));
}

export function uninstallTargets(clients: Client[], home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const targets = clients.flatMap((client) => [client, ...inactiveClients(client)]);
  if (platform !== "win32") return targets;
  const data = join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Claude-Data");
  const known = new Set(targets.map(({ path }) => path.toLowerCase()));
  // Claude-Data may survive uninstalling the MSIX package itself.
  for (const family of claudeFolders(data)) {
    const path = join(data, family, desktopConfig);
    if (!known.has(path.toLowerCase())) targets.push({ kind: "claude-desktop-msix", name: "Claude Desktop (Microsoft Store)", path });
  }
  return targets;
}

function writeClient(path: string, before: string | undefined, after: string, backup = before) {
  if (after === before) return;
  if (readText(path) !== before) throw settingsChanged(path);
  const backupPath = path + ".bak";
  const oldBackup = backup === undefined ? undefined : readText(backupPath);
  let savedBackup = false;
  try {
    if (backup !== undefined) {
      writePrivateFile(backupPath, backup);
      savedBackup = true;
    }
    if (readText(path) !== before) throw settingsChanged(path);
    writePrivateFile(path, after);
  } catch (error) {
    const failure = setupError(error, "write-client", t("clients.couldNotSaveConnectionSettings"), path);
    if (savedBackup) restoreFile(backupPath, backup, oldBackup, failure, t("clients.settingsBackup"));
    throw failure;
  }
  return (failure: SetupError) => {
    restoreFile(path, after, before, failure, t("clients.connectionSettings"));
    if (savedBackup) restoreFile(backupPath, backup, oldBackup, failure, t("clients.settingsBackup"));
  };
}

function restoreFile(path: string, current: string | undefined, before: string | undefined, failure: SetupError, label: string) {
  try {
    if (current === before) return;
    if (readText(path) !== current) throw settingsChanged(path);
    if (before === undefined) rmSync(path);
    else writePrivateFile(path, before);
  } catch (error) {
    failure.rollback.push(new SetupError("restore-client", t("clients.couldNotRestore", { label }), [path], error));
  }
}
function editJson(before: string | undefined, value: unknown) {
  const config = jsonConfig(before);
  const servers = record(config.mcpServers);
  if (value === undefined) delete servers.tukonta;
  else servers.tukonta = value;
  return JSON.stringify({ ...config, mcpServers: servers }, null, 2) + "\n";
}

function configuredLaunch(entry: Record<string, unknown>, launch: Launch): Launch {
  if (!Array.isArray(entry.args)) return launch;
  const oldServer = entry.args.at(-1);
  // Preserve the private env-file flags from the documented manual installation.
  if (typeof oldServer !== "string" || !/[/\\]dist[/\\]server\.js$/u.test(oldServer)) return launch;
  const prefix = entry.args.slice(0, -1) as unknown[];
  return { ...launch, args: [...prefix.filter((arg): arg is string =>
    typeof arg === "string" && /^--env-file(?:-if-exists)?=/u.test(arg)), ...launch.args] };
}

function plainEntry(entry: Record<string, unknown>) {
  return Object.keys(entry).every((key) => key === "command" || key === "args" || (key === "type" && entry.type === "stdio"));
}

function editWithCli(client: Client, before: string | undefined, run: Run, add?: string[], hadEntry = false) {
  const cli = client.cli!;
  const remove = client.kind === "codex" ? ["mcp", "remove", "tukonta"] : ["mcp", "remove", "--scope", "user", "tukonta"];
  if (readText(client.path) !== before) throw settingsChanged(client.path);
  const backupPath = client.path + ".bak";
  const oldBackup = before === undefined ? undefined : readText(backupPath);
  if (before !== undefined) writePrivateFile(backupPath, before);
  let action = hadEntry ? "remove" : "add";
  try {
    if (hadEntry && !run(cli, remove)) throw new Error();
    if (add) action = "add";
    if (add && !run(cli, add)) throw new Error();
    const saved = clientEntry(client);
    if (add ? saved === undefined : saved !== undefined) throw new Error();
  } catch (error) {
    const command = client.kind === "codex" ? "codex" : "claude";
    const failure = new SetupError(`${command}-mcp-${action}`, t("clients.commandMcpFailed", { command, action }),
      [cli.file, client.path], error);
    try {
      const current = readText(client.path);
      const restored = client.kind === "codex" || current === before
        ? before : editJson(current, clientEntry(client, before ?? ""));
      restoreFile(client.path, current, restored, failure, t("clients.connectionSettings"));
    } catch (restoreError) {
      failure.rollback.push(new SetupError("restore-client", t("clients.couldNotRestoreConnectionSettings"), [client.path], restoreError));
    }
    if (before !== undefined) restoreFile(backupPath, before, oldBackup, failure, t("clients.settingsBackup"));
    throw failure;
  }
}

export type CodexUpdate = { before: string; scrubbed: string; keepKeys?: boolean };

export function registerClient(client: Client, launch: Launch,
  profile: { path?: string; explicit: boolean; wslPath?: string; home: string; protectCodex: boolean },
  platform: NodeJS.Platform, run: Run, codexUpdate?: CodexUpdate) {
  const before = codexUpdate?.before ?? readText(client.path);
  const data = codexUpdate?.keepKeys ? before : codexUpdate?.scrubbed ?? before;
  const previous = clientEntry(client, data);
  const old = client.migrateFrom;
  const oldText = old === undefined ? undefined : readText(old);
  const oldEntry = record(jsonConfig(oldText).mcpServers).tukonta;
  const entry = record(previous === undefined ? oldEntry : previous);
  if (entry.url !== undefined) throw new SetupError("register-client", t("clients.tukontaConnectionPointsRemoteServer"),
    [client.path]);
  const next = configuredLaunch(entry, launch);
  const env = stringMap(entry.env);
  let explicitProfile = profile.path;
  if (client.kind !== "codex" && !profile.explicit && env.TUKONTA_MCP_CONFIG) {
    const current = resolveProfilePath(platform, profile.home, env.TUKONTA_MCP_CONFIG, typeof entry.cwd === "string" ? entry.cwd : undefined);
    const displaced = profile.wslPath && !win32.relative(current.path, win32.resolve(profile.home, profile.wslPath));
    if (!current.wslPath && !displaced && !(profile.protectCodex && current.isDefault)) explicitProfile = env.TUKONTA_MCP_CONFIG;
  }
  if (explicitProfile !== undefined) env.TUKONTA_MCP_CONFIG = explicitProfile;
  else delete env.TUKONTA_MCP_CONFIG;
  if (platform === "win32" && env.WSLENV !== undefined) {
    const remaining = env.WSLENV.split(":").filter((part) => part && part.split("/")[0].toUpperCase() !== "TUKONTA_MCP_CONFIG");
    if (remaining.length) env.WSLENV = remaining.join(":");
    else delete env.WSLENV;
  }
  if (client.kind === "codex") {
    if (!codexUpdate && client.cli && plainEntry(entry)) {
      const profileArgs = explicitProfile ? ["--env", "TUKONTA_MCP_CONFIG=" + explicitProfile] : [];
      editWithCli(client, before, run, ["mcp", "add", ...profileArgs, "tukonta", "--", next.command, ...next.args], previous !== undefined);
    } else {
      let after: string;
      try {
        after = editCodex(data ?? "", { launch: next, env });
      } catch (error) {
        throw new SetupError("edit-codex", t("clients.couldNotUpdateCodexSettings"), [client.path], error);
      }
      writeClient(client.path, before, after, codexUpdate?.scrubbed);
    }
    return;
  }

  if (client.kind === "claude-code" && client.cli && plainEntry(entry)) {
    const profileArgs = explicitProfile ? ["--env", "TUKONTA_MCP_CONFIG=" + explicitProfile] : [];
    editWithCli(client, before, run, ["mcp", "add", "--scope", "user", ...profileArgs,
      "--transport", "stdio", "tukonta", "--", next.command, ...next.args], previous !== undefined);
  } else if (client.kind === "claude-code") {
    writeClient(client.path, before, editJson(before, { ...entry, ...next, type: "stdio",
      env: Object.keys(env).length ? env : undefined }));
  } else {
    const after = editDesktopConfig(before, { ...entry, ...next, env: Object.keys(env).length ? env : undefined });
    const undo = writeClient(client.path, before, after);
    if (old !== undefined && oldText !== undefined && oldEntry !== undefined) {
      try {
        if (readText(client.path) !== after) throw settingsChanged(client.path);
        writeClient(old, oldText, editDesktopConfig(oldText, undefined));
      } catch (error) {
        const failure = setupError(error, "migrate-desktop", t("clients.couldNotRemoveOldTukonta"), old);
        undo?.(failure);
        throw failure;
      }
    }
  }
}

export function unregisterClient(client: Client, before: string | undefined, run: Run, deleteInlineKeys = false) {
  const entry = clientEntry(client, before);
  if (entry === undefined || before === undefined) return;
  if (client.cli && plainEntry(record(entry))) editWithCli(client, before, run, undefined, true);
  else {
    const after = client.kind === "codex" ? editCodex(before, { remove: true })
      : client.kind === "claude-code" ? editJson(before, undefined) : editDesktopConfig(before, undefined);
    writeClient(client.path, before, after, deleteInlineKeys ? after : before);
  }
}

export function commandExists(command: string, env: NodeJS.ProcessEnv, cwd = process.cwd()) {
  if (isAbsolute(command) || /[/\\]/u.test(command)) return executable(resolve(cwd, command));
  return (env.PATH ?? "").split(delimiter).some((folder) => {
    const extensions = process.platform === "win32" && !command.includes(".") ? [".exe", ".com"] : [""];
    return extensions.some((extension) => executable(resolve(cwd, folder, command + extension)));
  });
}
