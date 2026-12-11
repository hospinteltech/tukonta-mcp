import { t } from "../i18n/index.js";
import { randomUUID } from "node:crypto";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { resolve, win32 } from "node:path";
import { parseEnv } from "node:util";
import { ConfigError, loadConfig, loadEnvironmentConfig, profileWithKey } from "../config/index.js";
import type { KeyStore, KeyStoreBackend } from "../config/key-store.js";
import { lockProfileFile } from "../config/profile-file.js";
import { resolveProfilePath } from "../config/profile-path.js";
import { verifyCompany } from "../tukonta/company.js";
import { clientEntry, commandExists, inactiveClients, type Client } from "./clients.js";
import { companyKeyError, setupError, SetupError, storageError } from "./errors.js";
import { readText, record, stringMap } from "./files.js";

export type Probe = (command: string, args: string[], env: Record<string, string>, cwd?: string) => Promise<boolean>;

export const probe: Probe = async (command, args, env, cwd) => {
  const transport = new StdioClientTransport({ command, args, env, cwd, stderr: "ignore" });
  const client = new McpClient({ name: "tukonta-setup", version: "1" }, { versionNegotiation: { mode: "auto" } });
  try {
    await client.connect(transport, { timeout: 5000 });
    const { tools } = await client.listTools(undefined, { timeout: 5000 });
    return tools.some(({ name }) => name === "add_company");
  } catch {
    return false;
  } finally {
    await client.close().catch(() => undefined);
  }
};

function launchEnv(client: Client, entry: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const passed = client.kind === "codex" ? new Set(Array.isArray(entry.env_vars) ? entry.env_vars : [])
    : new Set(Object.keys(env).filter((key) => key.startsWith("TUKONTA_")));
  // Match the installer environment even when the SDK's default allowlist is narrower.
  for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATH", "SystemRoot", "DBUS_SESSION_BUS_ADDRESS",
    "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR"]) passed.add(name);
  return { ...getDefaultEnvironment(), ...Object.fromEntries([...passed].flatMap((key) =>
    typeof key === "string" && env[key] !== undefined ? [[key, env[key]]] : [])), ...stringMap(entry.env) };
}

function fileEnvironment(args: string[], cwd?: string) {
  const values: Record<string, string> = {};
  for (const arg of args) {
    const prefix = /^--env-file(-if-exists)?=/u.exec(arg);
    if (!prefix) continue;
    const text = readText(resolve(cwd ?? process.cwd(), arg.slice(prefix[0].length)));
    if (text === undefined && prefix[1] === undefined) throw new Error();
    if (text !== undefined) Object.assign(values, parseEnv(text));
  }
  return values;
}

export function clientProfile(client: Client, entry: Record<string, unknown>, env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform, home: string) {
  const cwd = typeof entry.cwd === "string" ? entry.cwd : process.cwd();
  const args = Array.isArray(entry.args) ? entry.args.filter((item): item is string => typeof item === "string") : [];
  const effectiveEnv = launchEnv(client, entry, env);
  const profilesEnv = { ...fileEnvironment(args, cwd), ...effectiveEnv };
  const profile = resolveProfilePath(platform, home, profilesEnv.TUKONTA_MCP_CONFIG, cwd);
  // The old Windows installer interpreted a POSIX path on the current drive.
  const previousPath = profile.wslPath ? win32.resolve(home, cwd, profile.wslPath) : profile.path;
  return { ...profile, previousPath, effectiveEnv, profilesEnv };
}

async function checkStorage(path: string, store: KeyStore, output: (message: string) => void,
  report: (error: SetupError) => void) {
  try {
    const backend = await lockProfileFile(path, async () => {
      const ref = `tukonta-mcp/setup-check-${randomUUID()}`;
      const value = `tuk_test_setup_check_${randomUUID()}`;
      let written: KeyStoreBackend | void = undefined;
      let failure: SetupError | undefined;
      try {
        written = await store.set(ref, value, { newEntry: true });
        if (await store.get(ref) !== value) throw storageError(undefined, path, "read-test-key");
      } catch (error) {
        failure = setupError(error, "probe-storage", t("check.couldNotWriteTestEntry"), path);
      }
      try {
        await store.delete(ref);
      } catch (error) {
        const cleanup = new SetupError("remove-test-key", t("check.couldNotRemoveTestEntry"), [path], error);
        if (!failure) throw cleanup;
        failure.rollback.push(cleanup);
      }
      if (failure) throw failure;
      return written;
    });
    const name = backend === "system" ? t("check.system") : backend === "file" ? t("check.fallbackFile") : t("check.unknownType");
    output(t("check.keyStoreWriteAndRemoval", { name }));
    return true;
  } catch (error) {
    report(setupError(error, "probe-storage", t("check.couldNotWriteTestEntry"), path));
    return false;
  }
}

async function checkProfiles(path: string, env: NodeJS.ProcessEnv, storeFor: (path: string) => KeyStore,
  output: (message: string) => void, report: (error: SetupError) => void, verify: typeof verifyCompany,
  checkedStores: Map<string, boolean>) {
  const hasProfileFile = readText(path) !== undefined;
  const config = hasProfileFile ? loadConfig(path)
    : env.TUKONTA_MCP_CONFIG === undefined ? loadEnvironmentConfig(env) : undefined;
  if (!config) {
    output(t("check.profileFileMissing"));
    return false;
  }
  const profiles = Object.entries(config.companies);
  output(t("check.profiles", { value: profiles.length }));
  const store = storeFor(path);
  let storageHealthy = checkedStores.get(path);
  if (hasProfileFile && storageHealthy === undefined) {
    storageHealthy = await checkStorage(path, store, output, report);
    checkedStores.set(path, storageHealthy);
  }
  let healthy = !hasProfileFile || storageHealthy === true;
  for (const [name, settings] of profiles) {
    const { keyEnv, keyRef } = settings;
    try {
      let key: string | undefined;
      try {
        key = (keyEnv === undefined ? undefined : env[keyEnv]) ?? (keyRef === undefined ? undefined : await store.get(keyRef));
      } catch (error) {
        throw new SetupError("read-key", t("check.couldNotReadKeySecure", { name }), [path], error);
      }
      if (!key) throw new ConfigError("missing_key");
      await verify(profileWithKey({ ...settings, name }, key), undefined, { fresh: true });
      output(t("check.keyVerified", { name }));
    } catch (error) {
      report(error instanceof SetupError ? error : companyKeyError(name, error, path));
      healthy = false;
    }
  }
  return healthy;
}

export async function checkSetup(clients: Client[], home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv,
  storeFor: (path: string) => KeyStore, output: (message: string) => void, report: (error: SetupError) => void,
  test = probe, verify = verifyCompany, verbose?: boolean) {
  let registered = 0;
  let healthy = true;
  const checkedStores = new Map<string, boolean>();
  if (clients.length === 0) output(t("check.noSupportedApplicationsFound"));
  for (const client of clients) {
    output(verbose ? `${client.name} · ${client.path}` : client.name);
    try {
      const current = clientEntry(client);
      let ignoredRegistration = false;
      for (const alternate of inactiveClients(client)) {
        if (verbose) output(t("check.unusedThisVersion", { path: alternate.path }));
        try {
          if (clientEntry(alternate) !== undefined) ignoredRegistration = true;
        } catch (error) {
          if (verbose) report(setupError(error, "check-unused-desktop-config", t("check.couldNotReadPreviousClaude"), alternate.path));
        }
      }
      if (current === undefined) {
        output(t("check.tukontaEntryMissing"));
        if (ignoredRegistration) {
          output(t("check.claudeDesktopDoesNotRead"));
          healthy = false;
        }
        continue;
      }
      registered++;
      output(t("check.tukontaEntryExists"));
      const entry = record(current);
      const { effectiveEnv, profilesEnv, path, wslPath } = clientProfile(client, entry, env, platform, home);
      if (wslPath) {
        output(new ConfigError("wsl_profile_path").message);
        healthy = false;
        continue;
      }
      const cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
      const present = typeof entry.command === "string" && commandExists(entry.command, effectiveEnv, cwd);
      output(t("check.launchCommand", { value: present ? t("check.found") : t("check.missing") }));
      let responding = false;
      if (present && entry.enabled !== false && (entry.args === undefined ||
        (Array.isArray(entry.args) && entry.args.every((arg) => typeof arg === "string")))) {
        responding = await test(entry.command as string, (entry.args ?? []) as string[], effectiveEnv, cwd);
      }
      output(t("check.initializeAndToolsList", { value: responding ? t("check.passed") : t("check.checkFailed") }));
      if (verbose) output(t("check.profileFile", { path }));
      const profiles = await checkProfiles(path, profilesEnv, storeFor, output, report, verify, checkedStores);
      healthy &&= responding && profiles;
    } catch (error) {
      report(setupError(error, "check-client", t("check.couldNotReadOrVerify"), client.path));
      healthy = false;
    }
  }
  if (registered === 0) {
    const { path, wslPath } = resolveProfilePath(platform, home, env.TUKONTA_MCP_CONFIG);
    if (wslPath) {
      output(new ConfigError("wsl_profile_path").message);
      return false;
    }
    try {
      await checkProfiles(path, env, storeFor, output, report, verify, checkedStores);
    } catch (error) {
      report(setupError(error, "check-profiles", t("check.couldNotReadCompanyProfiles"), path));
    }
  }
  return healthy && registered > 0;
}
