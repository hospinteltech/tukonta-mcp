import { t, resolveLanguage, withLanguage } from "../i18n/index.js";
import { mkdirSync, rmSync } from "node:fs";
import { homedir, release } from "node:os";
import { join, resolve, win32 } from "node:path";
import { loadConfig } from "../config/index.js";
import { systemKeyStore, type KeyStore } from "../config/key-store.js";
import { lockProfileFile, writeProfileFile } from "../config/profile-file.js";
import { resolveProfilePath } from "../config/profile-path.js";
import { getCompany, verifyCompany } from "../tukonta/company.js";
import { checkSetup, clientProfile, type Probe } from "./check.js";
import { cleanDisplacedProfile } from "./cleanup.js";
import {
  clientEntry, discoverClients, findCommand, registerClient, runClient, uninstallTargets, unregisterClient, type CodexUpdate, type Run,
} from "./clients.js";
import { reportSetupError, settingsChanged, setupError, SetupError } from "./errors.js";
import { readText, record, stringMap } from "./files.js";
import { installApplication, installedVersion } from "./install.js";
import { legacyKeys, migrateCodexKeys, scrubCodexKeys } from "./migrate.js";
import { latestVersion, npxCommand } from "./release.js";
import { readWslProfiles, type WslExec } from "./wsl-profiles.js";

const privacyPolicyUrl = "https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md";

export function installPath(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const data = platform === "win32" ? env.LOCALAPPDATA || join(home, "AppData", "Local")
    : platform === "darwin" ? join(home, "Library", "Application Support")
      : env.XDG_DATA_HOME || join(home, ".local", "share");
  return resolve(data, "tukonta-mcp", "app");
}

type Options = {
  yes?: boolean;
  verbose?: boolean;
  confirm: (question: string) => Promise<boolean>;
  output: (message: string) => void;
};

type Environment = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  osRelease?: string;
  node?: string;
  source?: string;
  find?: typeof findCommand;
  run?: Run;
  storeFor?: (path: string) => KeyStore;
  verify?: typeof verifyCompany;
  lookup?: typeof getCompany;
  wslExec?: WslExec;
  probe?: Probe;
};

async function ensureProfiles(path: string) {
  return lockProfileFile(path, async (assertOwner) => {
    if (readText(path) !== undefined) return;
    const empty = { default: null, companies: {} };
    writeProfileFile(path, empty, assertOwner);
    return JSON.stringify(empty, null, 2) + "\n";
  });
}

async function eraseProfiles(path: string, storeFor: (path: string) => KeyStore) {
  await lockProfileFile(path, async (assertOwner) => {
    const before = readText(path);
    if (before === undefined) return;
    const refs = new Set(Object.values(loadConfig(path).companies).flatMap(({ keyRef }) => keyRef === undefined ? [] : [keyRef]));
    const store = storeFor(path);
    const removed = new Map<string, string>();
    try {
      for (const ref of refs) {
        const key = await store.get(ref);
        if (key !== undefined) {
          assertOwner();
          removed.set(ref, key);
          await store.delete(ref);
        }
      }
      if (readText(path) !== before) throw new Error();
      assertOwner();
      rmSync(path);
    } catch (error) {
      for (const [ref, key] of removed) {
        assertOwner();
        await store.set(ref, key);
      }
      throw error;
    }
  });
}

export function manageSetup(mode: "setup" | "check" | "uninstall", options: Options, settings: Environment = {}) {
  const { home = homedir(), env = process.env, platform = process.platform, find } = settings;
  const clients = discoverClients(home, env, platform, find);
  let path = resolveProfilePath(platform, home, env.TUKONTA_MCP_CONFIG).path;
  if (env.TUKONTA_MCP_CONFIG === undefined && env.TUKONTA_MCP_LANG === undefined) {
    for (const client of clients) {
      try {
        const entry = clientEntry(client);
        if (entry === undefined) continue;
        path = clientProfile(client, record(entry), env, platform, home).path;
        break;
      } catch {
        // The setup operation reports invalid entries with the fallback language.
      }
    }
  }
  return withLanguage(resolveLanguage({ env, path, setup: true }), () => runSetup(mode, options, settings, clients));
}

async function runSetup(mode: "setup" | "check" | "uninstall", options: Options, settings: Environment,
  clients: ReturnType<typeof discoverClients>) {
  const {
    home = homedir(), env = process.env, platform = process.platform, osRelease = release(), node = process.execPath,
    source, find, run = runClient, storeFor = systemKeyStore, verify, probe,
  } = settings;
  const { yes, confirm, verbose } = options;
  const output = (line: string) => options.output(line.replace(/tuk_[a-z0-9_-]+/giu, t("hidden")).replace(/[\p{Cc}\p{Cf}]/gu, ""));
  const report = (error: SetupError) => reportSetupError(error, output, verbose);
  const app = installPath(home, env, platform);
  const profile = resolveProfilePath(platform, home, env.TUKONTA_MCP_CONFIG);
  if (mode === "check") {
    const version = installedVersion(app);
    output(version ? t("index.installedTukontaMcpVersion", { version }) : t("index.couldNotDetermineInstalledTukonta"));
    const update = version ? latestVersion(version) : undefined;
    const ok = await checkSetup(clients, home, platform, env, storeFor, output, report, probe, verify, verbose);
    const newer = await update;
    if (newer) output(t("index.versionAvailableUpdateRunSetup", { newer, newer2: npxCommand(newer) }));
    return ok;
  }

  const lock = join(app, "..", "setup");
  return lockProfileFile(lock, async () => {
    const codex = clients.find(({ kind }) => kind === "codex");
    if (mode === "uninstall") {
      const configuredProfile = codex && stringMap(record(clientEntry(codex)).env).TUKONTA_MCP_CONFIG;
      const active = resolveProfilePath(platform, home, configuredProfile ?? env.TUKONTA_MCP_CONFIG);
      let ok = true;
      const profiles = new Set(active.wslPath ? [] : [active.path]);
      for (const client of uninstallTargets(clients, home, env, platform)) {
        try {
          const before = readText(client.path);
          if (before === undefined) continue;
          const previous = clientEntry(client, before);
          if (previous === undefined) continue;
          const env = stringMap(record(previous).env);
          if (env.TUKONTA_MCP_CONFIG) {
            const registered = resolveProfilePath(platform, home, env.TUKONTA_MCP_CONFIG);
            if (!registered.wslPath) profiles.add(registered.path);
          }
          const inlineKeys = Object.entries(env).some(([name, value]) => name.startsWith("TUKONTA_KEY_") ||
            name === "TUKONTA_API_KEY" || /tuk_[a-z0-9_-]+/iu.test(value));
          if (inlineKeys && !await confirm(t("index.removeConnectionAndKeysSettings", { name: client.name }))) {
            output(t("index.connectionAndKeysKept", { name: client.name }));
            ok = false;
            continue;
          }
          unregisterClient(client, before, run, inlineKeys);
        } catch {
          output(t("index.couldNotDisconnectTukonta", { name: client.name }));
          ok = false;
        }
      }
      if (!ok) return false;
      if (readText(join(app, "current")) !== undefined) rmSync(app, { recursive: true, force: true });
      const existing = [...profiles].filter((path) => readText(path) !== undefined);
      if (existing.length && await confirm(t("index.removeCompanyProfilesAndSaved"))) {
        for (const path of existing) await eraseProfiles(path, storeFor);
      }
      output(t("index.tukontaDisconnected"));
      return true;
    }

    output(t("index.privacyNotice", { url: privacyPolicyUrl }));
    const connected: string[] = [];
    const failures: SetupError[] = [];
    let activeProfile = profile.path;
    let migrated: Awaited<ReturnType<typeof migrateCodexKeys>>["profiles"] = [];
    let migrationPublished = false;
    let createdProfiles: string | undefined;
    let undoInstall: (() => void) | undefined;
    let previousConnection = false;
    let keepCodexKeys = false;
    try {
      const codexBefore = codex && readText(codex.path);
      const codexServer = codex && clientEntry(codex, codexBefore);
      previousConnection = codexServer !== undefined;
      const codexEnv = stringMap(record(codexServer).env);
      const chosen = resolveProfilePath(platform, home, env.TUKONTA_MCP_CONFIG ?? codexEnv.TUKONTA_MCP_CONFIG);
      activeProfile = chosen.path;
      const registrations = () => discoverClients(home, env, platform, find).flatMap((client) => {
        const entry = clientEntry(client);
        if (entry === undefined) return [];
        const { previousPath, wslPath } = clientProfile(client, record(entry), env, platform, home);
        return [{ client: client.name, previousPath, wslPath }];
      });
      let previous: ReturnType<typeof registrations> = [];
      if (platform === "win32") {
        try {
          previous = registrations();
        } catch {
          if (verbose) output(t("index.couldNotVerifyAllPrevious"));
        }
      }
      const wslClient = previous.find(({ wslPath }) => wslPath);
      const wslPath = chosen.wslPath ?? wslClient?.wslPath;
      if (wslPath) {
        const origin = chosen.wslPath && env.TUKONTA_MCP_CONFIG !== undefined ? t("index.environment") : t("index.settings", { value: wslClient?.client ?? "Codex" });
        output(t("index.specifiesWslProfilePathWindows", { origin, value: verbose ? ` (${wslPath})` : "" }) +
          (verbose ? activeProfile + "." : t("index.windowsProfileFile")));
      }
      const selectCodex = codex && (yes || await confirm(t("index.connectYN", { name: codex.name })));
      const skipped = !selectCodex && codex && codexServer !== undefined
        ? clientProfile(codex, record(codexServer), env, platform, home).profilesEnv : undefined;
      const protectCodex = !!skipped?.TUKONTA_API_KEY && skipped.TUKONTA_MCP_CONFIG === undefined &&
        chosen.isDefault && readText(activeProfile) === undefined;
      if (protectCodex) activeProfile = (platform === "win32" ? win32.join : join)(home, ".config", "tukonta-mcp", "claude.json");
      const originalProfiles = readText(activeProfile);
      const legacy = selectCodex ? legacyKeys(codexEnv, originalProfiles) : undefined;
      keepCodexKeys = !!legacy && !await confirm(t("index.foundCompanyKeysCodexSettings", { value: legacy.variables.length }) +
        t("index.moveThemSecureStorageAnd"));
      const migrate = keepCodexKeys ? undefined : legacy;
      const sourceProfiles = wslPath && migrate && migrate.variables.some(({ bound }) => !bound.length)
        ? await readWslProfiles(wslPath, verbose ? output : undefined, settings.wslExec) : undefined;
      if ((codex && readText(codex.path) !== codexBefore) || readText(activeProfile) !== originalProfiles) {
        throw settingsChanged(codex?.path ?? activeProfile, activeProfile);
      }
      mkdirSync(join(app, ".."), { mode: 0o700, recursive: true });
      undoInstall = installApplication(app, source);
      // A profiles file takes precedence over the supported env-only Codex connection.
      const keepEnvironmentProfile = keepCodexKeys && chosen.isDefault;
      if (!migrate && !keepEnvironmentProfile) createdProfiles = await ensureProfiles(activeProfile);
      const profilesBefore = createdProfiles ?? originalProfiles;
      for (const client of clients) {
        if (client.kind === "codex" ? !selectCodex : !yes && !await confirm(t("index.connectYN", { name: client.name }))) continue;
        try {
          const launch = { command: node, args: [join(app, "dist", "server.js")] };
          const register = (codexUpdate?: CodexUpdate) =>
            registerClient(client, launch, {
              path: chosen.isDefault && !protectCodex ? undefined : activeProfile,
              explicit: env.TUKONTA_MCP_CONFIG !== undefined, wslPath, home, protectCodex,
            }, platform, run, codexUpdate);
          if (client.kind === "codex") {
            if (readText(client.path) !== codexBefore || readText(activeProfile) !== profilesBefore) {
              throw settingsChanged(client.path, activeProfile);
            }
            if (legacy && codexBefore !== undefined) {
              if (migrate) {
                const result = await migrateCodexKeys(activeProfile, client.path, codexBefore, profilesBefore, migrate,
                  storeFor(activeProfile), register, sourceProfiles, settings.lookup, verify);
                migrated = result.profiles;
                migrationPublished = result.profilesChanged;
                if (result.registrationError) throw result.registrationError;
              } else {
                const scrubbed = scrubCodexKeys(codexBefore, client.path, legacy);
                register({ before: codexBefore, scrubbed, keepKeys: true });
              }
            } else register();
          } else {
            register();
          }
          connected.push(client.name);
        } catch (error) {
          failures.push(setupError(error, "register-client", t("index.couldNotConnectTukonta", { name: client.name }), client.path, activeProfile));
          if (client.kind === "codex" && migrate) break;
        }
      }
      if (!failures.length && connected.length) {
        const priorPaths = new Set(previous.map(({ previousPath }) => previousPath).filter((path) => win32.relative(path, activeProfile)));
        for (const old of priorPaths) {
          await cleanDisplacedProfile(old,
            () => [activeProfile, ...registrations().map(({ previousPath }) => previousPath)], verbose ? output : undefined);
        }
      }
    } catch (error) {
      failures.push(setupError(error, undoInstall ? "prepare-profiles" : "install-application",
        undoInstall ? t("index.couldNotPrepareCompanyProfiles") : t("index.couldNotPrepareTukontaApplication"), app, activeProfile));
    }

    const ok = failures.length === 0;
    if (!ok) {
      const [failure] = failures;
      if (connected.length === 0 && !migrationPublished) {
        if (createdProfiles !== undefined) {
          try {
            await lockProfileFile(activeProfile, async (assertOwner) => {
              if (readText(activeProfile) !== createdProfiles) throw settingsChanged(activeProfile);
              assertOwner();
              rmSync(activeProfile);
            });
          } catch (error) {
            failure.rollback.push(new SetupError("remove-created-profiles", t("index.newProfileFileWasKept"), [activeProfile], error));
          }
        }
        try {
          undoInstall?.();
        } catch (error) {
          failure.rollback.push(new SetupError("restore-application", t("index.couldNotCompletelyRollBack"), [app], error));
        }
      }
      failures.forEach(report);
      if (migrationPublished && connected.length === 0) output(t("migrate.profilesSavedCodexUpdateFailed"));
      if (failures.some(({ rollback }) => rollback.length > 0)) {
        output(t("index.rollbackIncompleteCheckYourConnection", { value: npxCommand() }));
      } else if (connected.length === 0 && !migrationPublished) {
        output(previousConnection && !failures.some(({ step }) => step === "compare-settings" || step === "parse-codex")
          ? t("index.noChangesWereMadePrevious")
          : t("index.setupMadeNoChanges"));
      } else if (connected.length > 0) {
        output(t("index.tukontaApplicationInstalledSuccessfulConnections"));
      }
    }
    if (connected.length) {
      output(t("index.connectedRestartApplicationAndStart", { value: ok ? t("index.done") : "", value2: connected.join(", ") }) +
        (migrated.length ? t("index.showCompanies") : t("index.addCompany")));
      if (migrated.length) {
        output(t("index.profiles") + migrated.map(({ name, env, allowWrite }) => `${name} · ${env === "sandbox" ? t("common.sandbox") : t("common.production")}` +
          (env === "production" && !allowWrite ? t("index.readOnly") : "")).join("; ") + ".");
        const readOnly = migrated.find(({ env, allowWrite }) => env === "production" && !allowWrite);
        if (readOnly) output(t("index.enableWritesSayEditCompany", { name: readOnly.name }));
      }
    } else if (ok) {
      output(clients.length ? t("index.tukontaInstalledChooseApplicationNext")
        : t("index.tukontaInstalledInstallCodexOr"));
    }
    if (platform === "linux" && (env.WSL_DISTRO_NAME || /microsoft/iu.test(osRelease))) {
      output(t("index.thisConnectionCodexWslWindows"));
    }
    if (env.NVM_DIR || env.NVM_HOME || /[/\\](?:\.nvm|nvm)[/\\]/iu.test(node)) {
      output(t("index.runSetupAgainAfterChanging"));
    }
    if (keepCodexKeys) output(t("index.keysRemainCodexSettingsRun"));
    return ok;
  }).catch((error: unknown) => {
    if (mode === "uninstall") throw error;
    report(setupError(error, "lock-setup", t("index.couldNotLockSettingsTukonta"), lock));
    output(t("index.setupMadeNoChanges"));
    return false;
  });
}
