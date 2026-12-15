import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const sandboxKey = "tuk_test_fake_sandbox_key";
const otherSandboxKey = "tuk_test_fake_other_key";
const productionKey = "tuk_fake_production_key";
const sandboxCompany = { id: "1234", business_name: "Sandbox SL", cif: "B00000001" };
const productionCompany = { id: 4321, business_name: "Producción SL", cif: "B00000002" };
const sampleConfig = {
  default: "main-sandbox",
  companies: {
    "main-sandbox": { env: "sandbox", keyEnv: "TUKONTA_KEY_SANDBOX", expectedCompanyId: 1234 },
    main: { env: "production", keyEnv: "TUKONTA_KEY_PRODUCTION", expectedCompanyId: "4321" },
  },
};

let home: string;
let configPath: string;
let config: typeof import("../src/config/index.js");
let company: typeof import("../src/tukonta/company.js");
const fetchMock = vi.fn<typeof fetch>();

function writeConfig(input: unknown = sampleConfig): void {
  writeFileSync(configPath, JSON.stringify(input));
  vi.stubEnv("TUKONTA_MCP_CONFIG", configPath);
}

function writeUnboundConfig(): void {
  writeConfig({
    default: "main-sandbox",
    companies: { "main-sandbox": { env: "sandbox", keyEnv: "TUKONTA_KEY_SANDBOX" } },
  });
}

function expectNoKeys(value: unknown): void {
  const serialized = typeof value === "string" ? value : inspect(value, { depth: null });
  for (const key of [sandboxKey, otherSandboxKey, productionKey]) {
    expect(serialized).not.toContain(key);
  }
}

async function runWhoami(...args: string[]) {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    process.argv = [process.execPath, "dist/cli.js", "whoami", ...args];
    process.exitCode = 0;
    await import("../src/cli.js");
    const output = {
      stdout: stdout.mock.calls.flat().join("\n"),
      stderr: stderr.mock.calls.flat().join("\n"),
      code: process.exitCode,
    };
    expectNoKeys(output);
    return output;
  } finally {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

beforeEach(async () => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), "tukonta-test-"));
  configPath = join(home, "config.json");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("TUKONTA_MCP_CONFIG", undefined);
  vi.stubEnv("TUKONTA_API_KEY", undefined);
  vi.stubEnv("TUKONTA_ENV", undefined);
  vi.stubEnv("TUKONTA_COMPANY_ID", undefined);
  vi.stubEnv("TUKONTA_KEY_SANDBOX", sandboxKey);
  vi.stubEnv("TUKONTA_KEY_PRODUCTION", productionKey);
  fetchMock.mockReset().mockImplementation(async () => Response.json(sandboxCompany));
  vi.stubGlobal("fetch", fetchMock);
  config = await import("../src/config/index.js");
  company = await import("../src/tukonta/company.js");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

describe("resolveProfile", () => {
  test("читает файл по умолчанию, перечитывает профиль по умолчанию и берёт свежий ключ", async () => {
    const configDir = join(home, ".config", "tukonta-mcp");
    mkdirSync(configDir, { recursive: true });
    const defaultPath = join(configDir, "config.json");
    writeFileSync(defaultPath, JSON.stringify(sampleConfig));

    const sandbox = await config.resolveProfile();
    expect(sandbox).toEqual({
      name: "main-sandbox", env: "sandbox", baseUrl: "https://api-sandbox.tukonta.com/v1",
      apiKey: sandboxKey, expectedCompanyId: 1234,
      allowWrite: false, requireElicitation: false, documentLanguage: "es",
    });
    expect(Object.isFrozen(sandbox)).toBe(true);
    expect(await config.resolveProfile("main")).toEqual({
      name: "main", env: "production", baseUrl: "https://api.tukonta.com/v1",
      apiKey: productionKey, expectedCompanyId: "4321",
      allowWrite: false, requireElicitation: false, documentLanguage: "es",
    });

    writeFileSync(defaultPath, JSON.stringify({ ...sampleConfig, default: "main" }));
    vi.stubEnv("TUKONTA_KEY_SANDBOX", otherSandboxKey);
    expect(await config.resolveProfile()).toMatchObject({ name: "main", apiKey: productionKey });
    expect(await config.resolveProfile("main-sandbox")).toMatchObject({ name: "main-sandbox", apiKey: otherSandboxKey });
    expect(sandbox.apiKey).toBe(sandboxKey);
  });

  test("читает старый профиль Sandbox с устаревшим полем testRecipient", async () => {
    writeConfig({ ...sampleConfig, companies: {
      ...sampleConfig.companies,
      "main-sandbox": { ...sampleConfig.companies["main-sandbox"], testRecipient: "устаревшее значение" },
    } });
    const profile = await config.resolveProfile();
    expect(profile).toMatchObject({ name: "main-sandbox", env: "sandbox", expectedCompanyId: 1234 });
    expect(profile).not.toHaveProperty("testRecipient");
  });

  test("создаёт профиль default из окружения", async () => {
    vi.stubEnv("TUKONTA_API_KEY", productionKey);
    vi.stubEnv("TUKONTA_ENV", "production");
    vi.stubEnv("TUKONTA_COMPANY_ID", "4321");
    expect(await config.resolveProfile()).toEqual({
      name: "default", env: "production", baseUrl: "https://api.tukonta.com/v1",
      apiKey: productionKey, expectedCompanyId: "4321",
      allowWrite: false, requireElicitation: false, documentLanguage: "es",
    });
  });

  test("читает явно указанный файл вместо упрощённого профиля", async () => {
    writeConfig();
    vi.stubEnv("TUKONTA_API_KEY", productionKey);
    vi.stubEnv("TUKONTA_ENV", "production");
    vi.stubEnv("TUKONTA_COMPANY_ID", "4321");
    expect(await config.resolveProfile()).toMatchObject({ name: "main-sandbox" });
  });

  test.each([
    { code: "no_companies", prepare: () => {} },
    { code: "missing_config", prepare: () => vi.stubEnv("TUKONTA_MCP_CONFIG", join(home, sandboxKey)) },
    { code: "unreadable_config", prepare: () => vi.stubEnv("TUKONTA_MCP_CONFIG", home) },
    { code: "invalid_json", prepare: () => { writeConfig(); writeFileSync(configPath, `{"${sandboxKey}":`); } },
    { code: "invalid_config", prepare: () => writeConfig({ ...sampleConfig, apiKey: sandboxKey }) },
    { code: "invalid_config", prepare: () => writeConfig({ ...sampleConfig, companies: { main: { env: sandboxKey } } }) },
    { code: "unknown_profile", prepare: () => writeConfig({ ...sampleConfig, default: sandboxKey }) },
    { code: "unknown_profile", prepare: () => writeConfig(), name: sandboxKey },
    { code: "unknown_profile", prepare: () => writeConfig(), name: "constructor" },
    { code: "missing_key", prepare: () => { writeConfig(); vi.stubEnv("TUKONTA_KEY_SANDBOX", undefined); } },
    { code: "key_environment_mismatch", prepare: () => { writeConfig(); vi.stubEnv("TUKONTA_KEY_SANDBOX", "other_prefix"); } },
    { code: "missing_company_id", prepare: writeUnboundConfig },
    { code: "invalid_environment", prepare: () => { vi.stubEnv("TUKONTA_API_KEY", sandboxKey); vi.stubEnv("TUKONTA_ENV", sandboxKey); } },
    { code: "invalid_company_id", prepare: () => { vi.stubEnv("TUKONTA_ENV", "sandbox"); vi.stubEnv("TUKONTA_COMPANY_ID", " "); } },
  ])("отклоняет ошибочную настройку ($code) без ключа в ошибке", async ({ code, prepare, name }) => {
    prepare();
    try {
      await config.resolveProfile(name);
      expect.unreachable("Ожидалась ошибка конфига");
    } catch (error) {
      expect(error).toBeInstanceOf(config.ConfigError);
      expect(error).toMatchObject({ code });
      expectNoKeys(error);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    { profile: "main-sandbox", keyEnv: "TUKONTA_KEY_SANDBOX", wrongKey: productionKey },
    { profile: "main", keyEnv: "TUKONTA_KEY_PRODUCTION", wrongKey: sandboxKey },
  ])("профиль $profile отклоняет ключ другой среды", async ({ profile, keyEnv, wrongKey }) => {
    writeConfig();
    vi.stubEnv(keyEnv, wrongKey);
    await expect(config.resolveProfile(profile)).rejects.toMatchObject({
      code: "key_environment_mismatch",
      message: "Префикс API-ключа не соответствует среде профиля коннектора. Проверьте, для какой среды выпущен ключ.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("GET /company/", () => {
  test.each([
    { status: 401, code: "unauthorized" },
    { status: 429, code: "rate_limited" },
    { status: 503, code: "unavailable" },
    { status: 404, code: "http_error" },
  ])("возвращает типизированную ошибку HTTP $status без тела и ключа", async ({ status, code }) => {
    writeConfig();
    const response = new Response(sandboxKey, { status });
    const json = vi.spyOn(response, "json");
    fetchMock.mockResolvedValue(response);
    const error = await company.getCompany(await config.resolveProfile()).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(company.CompanyError);
    expect(error).toMatchObject({ code, status });
    expectNoKeys(error);
    expect(json).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    { code: "network", reply: () => fetchMock.mockRejectedValue(new Error(sandboxKey)) },
    { code: "invalid_response", reply: () => fetchMock.mockResolvedValue(new Response(sandboxKey)) },
    { code: "invalid_response", reply: () => fetchMock.mockResolvedValue(Response.json({ id: { sandboxKey } })) },
    { code: "invalid_response", reply: () => fetchMock.mockResolvedValue(Response.json({ ...sandboxCompany, business_name: sandboxKey })) },
  ])("не раскрывает исходное исключение или ответ ($code)", async ({ code, reply }) => {
    vi.useFakeTimers();
    writeConfig();
    reply();
    const result = company.getCompany(await config.resolveProfile()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    const error = await result;
    expect(error).toMatchObject({ code });
    expectNoKeys(error);
    expect(fetchMock).toHaveBeenCalledTimes(code === "network" ? 3 : 1);
  });

  test.each(["timeout", "cancelled"] as const)("прерывает запрос без раскрытия причины отмены (%s)", async (code) => {
    vi.useFakeTimers();
    writeConfig();
    const controller = new AbortController();
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error(sandboxKey)), { once: true });
    }));

    const result = company.verifyCompany(await config.resolveProfile(), {
      signal: controller.signal,
      deadline: Date.now() + 45_000,
    }).catch((error: unknown) => error);
    if (code === "cancelled") controller.abort(new Error(sandboxKey));
    else await vi.advanceTimersByTimeAsync(15_000);
    const error = await result;
    expect(error).toMatchObject({ code });
    expectNoKeys(error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("проверка компании", () => {
  test("замена ключа на ключ другой компании той же среды требует повторной сверки", async () => {
    writeConfig();
    fetchMock.mockImplementation(async (_url, init) => {
      const key = new Headers(init?.headers).get("X-API-KEY");
      return Response.json(key === sandboxKey ? sandboxCompany : { ...sandboxCompany, id: "5678" });
    });

    await expect(company.verifyCompany(await config.resolveProfile())).resolves.toMatchObject({ company: sandboxCompany });
    vi.stubEnv("TUKONTA_KEY_SANDBOX", otherSandboxKey);
    const error = await company.verifyCompany(await config.resolveProfile()).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(company.CompanyError);
    expect(error).toMatchObject({ code: "company_mismatch" });
    expectNoKeys(error);
    await expect(company.verifyCompany(await config.resolveProfile())).rejects.toMatchObject({ code: "company_mismatch" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("сравнивает строковые и числовые ID и хранит кэш отдельно для каждого профиля", async () => {
    writeConfig();
    fetchMock.mockImplementation(async (url) => Response.json(
      String(url).includes("api-sandbox") ? sandboxCompany : productionCompany,
    ));

    const sandbox = await config.resolveProfile();
    const production = await config.resolveProfile("main");
    await expect(Promise.all([company.verifyCompany(sandbox), company.verifyCompany(production)]))
      .resolves.toEqual([
        { company: sandboxCompany, rateLimits: {}, fetchedAt: expect.any(String) },
        { company: productionCompany, rateLimits: {}, fetchedAt: expect.any(String) },
      ]);
    await expect(company.verifyCompany(await config.resolveProfile("main"))).resolves.toMatchObject({ company: productionCompany });
    await expect(company.verifyCompany(await config.resolveProfile())).resolves.toMatchObject({ company: sandboxCompany });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith("https://api.tukonta.com/v1/company/", {
      method: "GET", headers: { "X-API-KEY": productionKey, Accept: "application/json" },
      redirect: "manual", signal: expect.any(AbortSignal),
    });
  });
});

describe("whoami", () => {
  test("показывает компанию без expectedCompanyId, а verifyCompany отклоняет тот же профиль", async () => {
    writeUnboundConfig();
    const before = readFileSync(configPath, "utf8");
    fetchMock.mockResolvedValue(Response.json({ ...sandboxCompany, ignored: sandboxKey }));

    expect(await runWhoami("--profile", "main-sandbox")).toEqual({
      stdout: "ID: «1234»\nНазвание: Sandbox SL\nNIF: B00000001\nСреда: sandbox", stderr: "", code: 0,
    });
    expect(readFileSync(configPath, "utf8")).toBe(before);

    const profile = await config.resolveProfile("main-sandbox", { allowUnbound: true });
    const error = await company.verifyCompany(profile).catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "missing_company_id" });
    expectNoKeys(error);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://api-sandbox.tukonta.com/v1/company/", {
      method: "GET", headers: { "X-API-KEY": sandboxKey, Accept: "application/json" },
      redirect: "manual", signal: expect.any(AbortSignal),
    });
  });

  test("сверяет закреплённый ID и сообщает о несовпадении через stderr", async () => {
    writeConfig();
    fetchMock.mockResolvedValue(Response.json({ ...sandboxCompany, id: "5678" }));
    expect(await runWhoami("--profile", "main-sandbox")).toMatchObject({
      stdout: "", stderr: expect.stringContaining("Фактический ID: «5678», ожидаемый ID: «1234»."), code: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("печатает сетевую диагностику клиента через stderr", async () => {
    writeUnboundConfig();
    fetchMock.mockRejectedValue(new TypeError(sandboxKey, { cause: { code: "ENOTFOUND" } }));
    expect(await runWhoami("--profile", "main-sandbox")).toEqual({
      stdout: "",
      stderr: "Не удалось определить адрес api-sandbox.tukonta.com (ENOTFOUND).",
      code: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("отклоняет аргументы с некорректным флагом без их вывода", async () => {
    expect(await runWhoami(`--${sandboxKey}`)).toMatchObject({
      stdout: "", stderr: expect.stringContaining("tukonta-mcp whoami"), code: 1,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
