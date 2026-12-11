import { t } from "../i18n/index.js";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { AsyncEntry } from "@napi-rs/keyring";

export interface KeyStore {
  get(ref: string): Promise<string | undefined>;
  set(ref: string, key: string, options?: { newEntry?: boolean }): Promise<KeyStoreBackend | void>;
  delete(ref: string): Promise<void>;
}

export const newKeyRef = () => `tukonta-mcp/${randomUUID()}`;

export type KeyStoreBackend = "system" | "file";

export class KeyStoreError extends Error {
  constructor(cause?: unknown) {
    super(t("keyStore.couldNotOpenKeyStore"), { cause });
    this.name = "KeyStoreError";
  }
}

const windows = process.platform === "win32";
const require = createRequire(import.meta.url);
const linuxKeyring = `
  const { readFileSync } = require("node:fs");
  const { AsyncEntry } = require(process.argv[1]);
  const { service, ref, action, key } = JSON.parse(readFileSync(0, "utf8"));
  async function run() {
    let entry;
    try { entry = new AsyncEntry(service, ref, { linux: { store: "secret-service" } }); }
    catch { return {}; }
    if (action === "get") return { value: await entry.getPassword() };
    if (action === "set") await entry.setPassword(key);
    if (action === "delete") await entry.deleteCredential();
    return { value: null };
  }
  run().then((result) => process.stdout.write(JSON.stringify(result)), () => { process.exitCode = 1; });
`;

type NativeResult = { value?: string | null };
type NativeAction = (service: string, ref: string, action: "get" | "set" | "delete", key?: string) => Promise<NativeResult>;

const accessNative: NativeAction = async (service, ref, action, key) => {
  if (process.platform === "linux") {
    let binding: string;
    try {
      binding = require.resolve("@napi-rs/keyring");
    } catch {
      return {};
    }
    // Secret Service can wait for an unlock prompt inside the native call. Kill the
    // helper on timeout so its native work cannot resume in the installer process.
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ["--eval", linuxKeyring, binding], { timeout: 4000, killSignal: "SIGKILL" },
        (error, stdout) => {
          if (error) {
            reject(new KeyStoreError(error.killed ? new Error("Secret Service timeout") : undefined));
            return;
          }
          try {
            resolve(JSON.parse(stdout) as NativeResult);
          } catch {
            reject(new KeyStoreError());
          }
        });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(JSON.stringify({ service, ref, action, key }));
    });
  }
  let entry: AsyncEntry;
  try {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    entry = new AsyncEntry(service, ref);
  } catch {
    return {};
  }
  if (action === "get") return { value: await entry.getPassword() };
  if (action === "set") await entry.setPassword(key!);
  if (action === "delete") await entry.deleteCredential();
  return { value: null };
};

function windowsAcl(path: string, create: boolean) {
  // The key is never passed to PowerShell. A new file has no contents until its ACL is set.
  const script = create ? `
    $acl = [System.Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($sid)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
    [System.IO.File]::SetAccessControl($path, $acl)
  ` : `
    $acl = [System.IO.File]::GetAccessControl($path)
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $sid -or
      !$rules.Count -or @($rules | Where-Object { $_.IdentityReference -ne $sid }).Count) { exit 1 }
  `;
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  // PowerShell needs its standard Windows directories even when started from npm/CI.
  // Keep the environment of the ACL helper free of company credentials.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:SystemDrive|ProgramFiles(?:\(x86\))?|ProgramW6432|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/iu.test(name)));
  execFileSync(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'; $path = $env:TUKONTA_INTERNAL_ACL_PATH; " +
      "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; " + script,
  ], { env: { ...env, SystemRoot: systemRoot, WINDIR: systemRoot, TUKONTA_INTERNAL_ACL_PATH: path },
    stdio: "ignore", timeout: 10_000, windowsHide: true });
}

function readKeys(path: string): Map<string, string> {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new KeyStoreError();
    if (windows) windowsAcl(path, false);
    else if ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) throw new KeyStoreError();
    const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new KeyStoreError();
    const entries = Object.entries(data);
    if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string")) throw new KeyStoreError();
    return new Map(entries);
  } finally {
    closeSync(fd);
  }
}

export function writePrivateFile(path: string, contents: string) {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const temp = join(dirname(path), `.keys-${randomUUID()}.tmp`);
  try {
    let fd = openSync(temp, "wx", 0o600);
    if (windows) {
      // Windows sets the ACL on an empty file before opening it for a secret write.
      closeSync(fd);
      windowsAcl(temp, true);
      fd = openSync(temp, constants.O_WRONLY);
    }
    try {
      if (!windows) fchmodSync(fd, 0o600);
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function writeKeys(path: string, keys: Map<string, string>) {
  writePrivateFile(path, JSON.stringify(Object.fromEntries(keys)));
}

export function systemKeyStore(configPath: string, native: NativeAction = accessNative): KeyStore {
  const namespace = createHash("sha256").update(resolve(configPath)).digest("hex");
  const path = windows
    ? join(homedir(), ".config", "tukonta-mcp", `keys-${namespace}.json`)
    : join(dirname(configPath), `keys-${namespace}.json`);
  const service = `tukonta-mcp:${namespace}`;

  return {
    async get(ref) {
      try {
        const keys = readKeys(path);
        if (keys.has(ref)) return keys.get(ref);
        return (await native(service, ref, "get")).value ?? undefined;
      } catch (error) {
        throw new KeyStoreError(error);
      }
    },
    async set(ref, key, { newEntry = false } = {}) {
      try {
        if (!readKeys(path).has(ref)) {
          try {
            if ((await native(service, ref, "set", key)).value === null) return "system";
          } catch (error) {
            if (!newEntry) {
              // An older system entry would reappear if a file entry shadowed it and was later removed.
              const { value } = await native(service, ref, "get");
              if (value === key) return "system";
              if (value != null) throw error;
            }
          }
        }
        const keys = readKeys(path);
        keys.set(ref, key);
        writeKeys(path, keys);
        return "file";
      } catch (error) {
        throw new KeyStoreError(error);
      }
    },
    async delete(ref) {
      try {
        const keys = readKeys(path);
        if (keys.delete(ref)) {
          if (keys.size > 0) writeKeys(path, keys);
          else rmSync(path);
          return;
        }
        if ((await native(service, ref, "delete")).value === undefined) throw new KeyStoreError();
      } catch (error) {
        throw new KeyStoreError(error);
      }
    },
  };
}
