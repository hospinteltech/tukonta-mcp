import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { removeCompany, saveCompany } from "../src/config/company-management.js";
import { getProfileSettings, loadConfig } from "../src/config/index.js";
import { systemKeyStore } from "../src/config/key-store.js";

const unavailable = async () => ({});

test.skipIf(process.platform === "win32")("резервный файл остаётся 0600, работает после переоткрытия и отклоняет широкие права", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t23-file-store-"));
  const path = join(dir, "config.json");
  const ref = "tukonta-mcp/demo";
  const key = "tuk_test_synthetic_fallback";
  try {
    await systemKeyStore(path, unavailable).set(ref, key);
    const file = join(dir, readdirSync(dir).find((name) => name.startsWith("keys-"))!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await systemKeyStore(path, unavailable).get(ref)).toBe(key);
    chmodSync(file, 0o644);
    await expect(systemKeyStore(path, unavailable).get(ref)).rejects.toThrow("Не удалось открыть хранилище ключей");
    chmodSync(file, 0o600);
    await systemKeyStore(path, unavailable).delete(ref);
    expect(await systemKeyStore(path, unavailable).get(ref)).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ключ из резервного файла не может скрыть прежний ключ в системном хранилище", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t24b-file-store-"));
  const ref = "tukonta-mcp/demo";
  const old = "tuk_test_original_key";
  const store = systemKeyStore(join(dir, "config.json"), async (_service, _ref, action) => {
    if (action === "set") throw new Error();
    return { value: old };
  });
  try {
    await expect(store.set(ref, "tuk_test_replacement_key")).rejects.toThrow("Не удалось открыть хранилище ключей");
    expect(await store.get(ref)).toBe(old);
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("файловое хранилище поддерживает добавление, переименование и замену ключа без системного хранилища", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t56-new-company-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("TUKONTA_MCP_CONFIG", join(dir, "profiles.json"));
  const path = join(dir, "profiles.json");
  const key = "tuk_test_synthetic_first_company";
  const native = vi.fn(unavailable);
  const store = systemKeyStore(path, native);
  try {
    await saveCompany(path, store, { env: "sandbox", companyId: 11, key, replaceKey: true, matches: [] },
      { name: "demo", allowWrite: false, documentLanguage: "es", makeDefault: true }, undefined, new AbortController().signal);
    const ref = loadConfig(path).companies.demo.keyRef!;
    expect(ref).toMatch(/^tukonta-mcp\/[a-f0-9-]{36}$/u);
    expect(native.mock.calls).toEqual([[expect.any(String), ref, "set", key]]);
    expect(await systemKeyStore(path, native).get(ref)).toBe(key);

    const profile = getProfileSettings("demo", loadConfig(path));
    const settings = { name: "renamed", allowWrite: false, documentLanguage: "es", makeDefault: true } as const;
    const signal = new AbortController().signal;
    await saveCompany(path, store, { env: "sandbox", companyId: 11, key, replaceKey: false, matches: [] },
      settings, profile, signal);
    const renamed = getProfileSettings("renamed", loadConfig(path));
    expect(renamed.keyRef).toBe(ref);
    expect(await systemKeyStore(path, native).get(ref)).toBe(key);
    expect(native).toHaveBeenCalledOnce();

    const replacement = key + "_replacement";
    await saveCompany(path, store, { env: "sandbox", companyId: 11, key: replacement, replaceKey: true, matches: [] },
      settings, renamed, signal);
    const newRef = loadConfig(path).companies.renamed.keyRef!;
    expect(newRef).toMatch(/^tukonta-mcp\/[a-f0-9-]{36}$/u);
    expect(newRef).not.toBe(ref);
    expect(native.mock.calls[1]).toEqual([expect.any(String), newRef, "set", replacement]);
    expect(await systemKeyStore(path, native).get(newRef)).toBe(replacement);
    expect(await systemKeyStore(path, unavailable).get(ref)).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("запись в системное хранилище с последующим исключением не оставляет файловую копию", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t64-key-store-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  const path = join(dir, "profiles.json");
  const key = "tuk_test_synthetic_system";
  let value: string | null = null;
  const native = vi.fn(async (_service: string, _ref: string, action: string, secret?: string) => {
    if (action === "set") {
      value = secret!;
      throw new Error();
    }
    if (action === "delete") value = null;
    return { value };
  });
  const store = systemKeyStore(path, native);
  const set = vi.spyOn(store, "set");
  const signal = new AbortController().signal;
  try {
    await saveCompany(path, store, { env: "sandbox", companyId: 11, key, replaceKey: true, matches: [] },
      { name: "demo", allowWrite: false, documentLanguage: "es", makeDefault: true }, undefined, signal);
    await expect(set.mock.results[0].value).resolves.toBe("system");
    const profile = getProfileSettings("demo", loadConfig(path));
    const ref = profile.keyRef!;
    expect(await store.get(ref)).toBe(key);
    expect(readdirSync(dir, { recursive: true }).filter((name) => String(name).includes("keys-"))).toEqual([]);
    await removeCompany(path, store, profile, null, signal);
    expect(await store.get(ref)).toBeUndefined();
    expect(native.mock.calls.map((call) => call[2])).toEqual(["set", "get", "get", "delete", "get"]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("отказ в доступе к открытому системному хранилищу не создаёт файловую копию", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t64-key-denied-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  const native = vi.fn(async () => { throw new Error("Access denied"); });
  try {
    const store = systemKeyStore(join(dir, "config.json"), native);
    await expect(store.set("tukonta-mcp/demo", "tuk_test_synthetic_denied")).rejects.toThrow("Не удалось открыть хранилище ключей");
    expect(native).toHaveBeenCalledTimes(2);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
