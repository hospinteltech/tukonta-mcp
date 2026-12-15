import { existsSync, mkdtempSync, readFileSync, renameSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { t, translate } from "../src/i18n/index.js";
import { openCompanyPage } from "../src/config/company-page.js";
import { loadConfig, resolveProfile } from "../src/config/index.js";
import { registerCompanyManagementTools } from "../src/tools/company-management.js";
import { registerCompanyTools } from "../src/tools/companies.js";
import { createCompanyScope } from "../src/tools/context.js";
import { registerDocumentTools } from "../src/tools/documents.js";

const key = "tuk_test_synthetic_new_key";
const legacyKey = "tuk_test_synthetic_legacy_key";
const wrongKey = "tuk_test_synthetic_wrong_key";
const demo = { id: 101, business_name: "Compañía de demostración", cif: "B00000101" };
const memory = vi.hoisted(() => new Map<string, string>());
const store = {
  get: vi.fn(async (ref: string) => memory.get(ref)),
  set: vi.fn(async (ref: string, value: string) => { memory.set(ref, value); }),
  delete: vi.fn(async (ref: string) => { memory.delete(ref); }),
};
vi.mock("../src/config/key-store.js", async (original) => ({ ...await original<object>(), systemKeyStore: () => store }));

const directory = "t23-company-test-";
let dir: string;
let path: string;
let client: Client;
let server: StaticToolServer;
const realFetch = globalThis.fetch;
const fixture = {
  default: "sandbox",
  otherSetting: { version: 3 },
  companies: {
    sandbox: { env: "sandbox", keyEnv: "TEST_T23_KEY", expectedCompanyId: "101", requireElicitation: true, extra: [3] },
    other: { env: "sandbox", keyEnv: "TEST_T23_KEY", expectedCompanyId: 99 },
  },
};

const settings = { name: "sandbox2", allowWrite: false, documentLanguage: "es", makeDefault: false };
const api = vi.fn(async (url: string, init?: RequestInit) => {
  const credential = new Headers(init?.headers).get("x-api-key");
  if (credential === wrongKey) return new Response(wrongKey, { status: 401 });
  if (new URL(url).pathname === "/v1/company/") return Response.json(demo);
  return Response.json({ data: [], pagination: { total: 0, offset: 0, limit: 100, count: 0, hasMore: false } });
});
const readProfileFile = () => readFileSync(path, "utf8");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), directory));
  path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(fixture));
  vi.stubEnv("TUKONTA_MCP_CONFIG", path);
  vi.stubEnv("TEST_T23_KEY", legacyKey);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => String(url).startsWith("http://127.0.0.1:")
    ? realFetch(url, init) : api(String(url), init));
  memory.clear();
  vi.clearAllMocks();
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(elicitation?: ClientCapabilities["elicitation"], setup?: (client: Client) => void, name = "test-client") {
  client = new Client({ name, version: "1.0.0" }, { capabilities: { elicitation } });
  setup?.(client);
  server = new StaticToolServer({ name: "test-server", version: "1.0.0" });
  const scope = createCompanyScope();
  registerCompanyTools(server, scope);
  registerCompanyManagementTools(server, scope);
  registerDocumentTools(server, scope);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
}

const call = async (name: string, args: Record<string, unknown> = {}) =>
  CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, CallToolResultSchema));
const post = (url: string, body: unknown, origin = new URL(url).origin) => realFetch(url, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body),
});
async function checkCompany(url: string, key: string, language?: string): Promise<string> {
  const checked = await post(url, { action: "check", key, language });
  expect(checked.status).toBe(200);
  return (await checked.json()).checkId;
}
const responseText = (result: Awaited<ReturnType<typeof call>>) =>
  result.content.find((part) => part.type === "text")?.text;

async function start(name: "add_company" | "update_company", args: Record<string, unknown> = {}) {
  const result = await call(name, args);
  if (name === "add_company") expect(responseText(result)).toContain(t("companyManagement.privacyNotice"));
  expect(result.structuredContent).toMatchObject({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}$/u) });
  expect(result.content[1]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
  expect(JSON.stringify(result)).not.toMatch(/tuk_/i);
  return { url: String(result.structuredContent?.url), requestId: String(result.structuredContent?.requestId) };
}

test("добавляет второе подключение только с явным выбором, перечитывает конфиг и открывает расходы", async () => {
  await connect();
  const priorInode = statSync(path).ino;
  const { url, requestId } = await start("add_company", { name: "sandbox2" });
  const page = await (await realFetch(url)).text();
  expect(page).toContain('type="password"');
  expect(page).toContain('id="requireElicitation" type="checkbox" aria-describedby="elicitationHelp"');
  expect(page).toContain("При подтверждении в чате сервер не может проверить, дали ли согласие вы или ассистент");
  expect((await realFetch(new URL("/wrong-token", url))).status).toBe(404);
  expect((await realFetch(url.replace("127.0.0.1", "localhost"))).status).toBe(404);
  expect((await post(url, { action: "check", key }, "https://example.com")).status).toBe(403);
  expect((await post(url, { action: "save", settings })).status).toBe(400);
  const checked = await post(url, { action: "check", key });
  const verification = await checked.text();
  const { checkId } = JSON.parse(verification);
  expect(JSON.parse(verification)).toEqual({
    checkId: expect.any(String), companyId: demo.id, name: demo.business_name, nif: demo.cif, env: "sandbox", matches: ["sandbox"],
  });
  expect(verification).not.toContain(key);
  expect((await post(url, { action: "save", checkId, settings })).status).toBe(400);
  expect(store.set).not.toHaveBeenCalled();
  expect(readProfileFile()).toBe(JSON.stringify(fixture));
  // A separate writer edits an unrelated profile between verification and saving.
  const updated = { ...fixture, companies: { ...fixture.companies, other: { ...fixture.companies.other, extra: "kept" } } };
  writeFileSync(path, JSON.stringify(updated));
  const saved = await post(url, { action: "save", checkId, settings: { ...settings, duplicate: "new", allowWrite: true, documentLanguage: "en" } });
  expect(saved.status).toBe(200);
  expect(await saved.text()).not.toContain(key);
  expect((await realFetch(url)).status).toBe(410);
  const result = await call("add_company", { requestId });
  expect(responseText(result)).toContain("Компания «sandbox2» добавлена (тестовая среда).");
  expect(JSON.stringify(result)).not.toContain(key);
  expect(readProfileFile()).not.toContain(key);
  const current = loadConfig(path);
  expect(current).toMatchObject(updated);
  expect(current.companies.sandbox2).toEqual({
    keyRef: expect.stringMatching(/^tukonta-mcp\/[a-f0-9-]{36}$/u), env: "sandbox", expectedCompanyId: 101, allowWrite: true, documentLanguage: "en",
  });
  expect(statSync(path).ino).not.toBe(priorInode);
  expect(readdirSync(dir).filter((file) => file.endsWith(".tmp"))).toEqual([]);
  expect((await call("list_companies")).structuredContent).toMatchObject({
    defaultProfile: "sandbox", profiles: expect.arrayContaining([
      expect.objectContaining({ name: "sandbox2", env: "sandbox", allowWrite: true, documentLanguage: "en" }),
    ]),
  });
  expect(await call("list_documents", { profile: "sandbox2", kind: "expense", from: "2026-01-01", to: "2026-01-31" }))
    .toMatchObject({ structuredContent: { context: { profile: "sandbox2", companyId: 101 }, complete: true, items: [] } });
  expect(api.mock.calls.every(([, options]) => options?.method === "GET")).toBe(true);
});

test("неверный ключ, другая среда и эхо ключа в upstream не меняют настройки", async () => {
  await connect();
  const { url } = await start("update_company", { profile: "sandbox" });
  for (const candidate of ["unknown_prefix", "tuk_synthetic_wrong_environment", wrongKey]) {
    const response = await post(url, { action: "check", key: candidate });
    expect(response.status).toBe(400);
    const error = await response.text();
    expect(error).not.toContain(candidate);
    expect(JSON.parse(error)).toEqual({
      error: candidate === wrongKey ? "companyPage.tukontaRejectedKeyCheckAnd" : "companyPage.keyBelongsDifferentEnvironmentOr",
    });
    expect((await post(url, { action: "save", settings })).status).toBe(400);
  }
  expect(api).toHaveBeenCalledTimes(1);
  api.mockResolvedValueOnce(Response.json({ ...demo, business_name: key }));
  const echoed = await post(url, { action: "check", key });
  expect(echoed.status).toBe(400);
  expect(await echoed.text()).not.toContain(key);
  expect(store.set).not.toHaveBeenCalled();
  expect(readProfileFile()).toBe(JSON.stringify(fixture));
});

test("URL elicitation передаёт только ссылку и выдаёт результат после сохранения", async () => {
  let opened!: (url: string) => void;
  const urlPending = new Promise<string>((resolve) => { opened = resolve; });
  await connect({ url: {} }, (mcp) => {
    mcp.setRequestHandler(ElicitRequestSchema, ({ params }) => {
      if (params.mode !== "url") throw new Error("Expected URL");
      expect(JSON.stringify(params)).not.toContain(key);
      expect(params.elicitationId).toBeTruthy();
      expect(params.message).toContain(translate("ru", "companyManagement.privacyNotice"));
      opened(params.url);
      return { action: "accept" };
    });
  });
  const pending = call("add_company");
  const url = await urlPending;
  const checkId = await checkCompany(url, key);
  expect((await post(url, { action: "save", checkId, settings: { ...settings, duplicate: "replace", replaceProfile: "sandbox" } })).status)
    .toBe(200);
  const result = await pending;
  expect(responseText(result)).toContain("Компания «sandbox» обновлена");
  expect(JSON.stringify(result)).not.toContain(key);
  const config = loadConfig(path);
  expect(config.companies.sandbox).toEqual({
    env: "sandbox", expectedCompanyId: 101, requireElicitation: true, extra: [3],
    keyRef: expect.stringMatching(/^tukonta-mcp\/[a-f0-9-]{36}$/u),
  });
  expect(config.companies.sandbox2).toBeUndefined();
  expect(memory.get(config.companies.sandbox.keyRef!)).toBe(key);
});

test("настройки компании сохраняют флажок подтверждения в окне и восстанавливают его при открытии", async () => {
  await connect();
  const { url } = await start("update_company", { profile: "sandbox" });
  const page = await (await realFetch(url)).text();
  expect(page).toContain('id="requireElicitation" type="checkbox"');
  expect(page).toContain('"requireElicitation":true');

  const checkId = await checkCompany(url, key);
  expect((await post(url, { action: "save", checkId, settings: { ...settings, name: "sandbox", requireElicitation: false } })).status).toBe(200);
  expect((await resolveProfile("sandbox")).requireElicitation).toBe(false);

  const reopened = await start("update_company", { profile: "sandbox" });
  expect(await (await realFetch(reopened.url)).text()).toContain('"requireElicitation":false');
  const reopenedCheckId = await checkCompany(reopened.url, "");
  expect((await post(reopened.url, { action: "save", checkId: reopenedCheckId, settings: { ...settings, name: "sandbox", requireElicitation: true } })).status).toBe(200);
  expect((await resolveProfile("sandbox")).requireElicitation).toBe(true);
});

test("ответ инструмента после сохранения использует выбранный язык", async () => {
  vi.stubEnv("TUKONTA_MCP_LANG", undefined);
  writeFileSync(path, JSON.stringify({ ...fixture, language: "en" }));
  await connect();
  const { url, requestId } = await start("add_company");
  const checkId = await checkCompany(url, key, "es");
  expect((await post(url, { action: "save", checkId, settings: { ...settings, language: "es", duplicate: "new" } })).status).toBe(200);
  expect(responseText(await call("add_company", { requestId }))).toContain(translate("es", "companyManagement.company", {
    name: settings.name, action: translate("es", "companyManagement.added"), env: translate("es", "common.sandbox"),
  }));
});

test("отмена переводит ответ страницы и оставляет чат на сохранённом языке", async () => {
  vi.stubEnv("TUKONTA_MCP_LANG", undefined);
  writeFileSync(path, JSON.stringify({ ...fixture, language: "en" }));
  const before = readProfileFile();
  await connect();
  const { url, requestId } = await start("add_company");
  const cancelled = await post(url, { action: "cancel", language: "ru" });
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toEqual({ message: translate("ru", "companyPage.changesCanceledReturnChat") });
  expect(responseText(await call("add_company", { requestId }))).toContain(translate("en", "companyManagement.changesCanceled"));
  expect(readProfileFile()).toBe(before);
});

test("ссылка истекает и не принимает запрос в момент окончания срока", async () => {
  const page = await openCompanyPage({ path, store, expiresAt: Date.now() + 10_000, complete: vi.fn() });
  try {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10_000);
    expect((await post(page.url, { action: "check", key })).status).toBe(410);
    expect(api).not.toHaveBeenCalled();
  } finally { page.close(); }
});

test("keyEnv имеет приоритет, а при его отсутствии используется keyRef", async () => {
  const data = { ...fixture, companies: { ...fixture.companies, sandbox: { ...fixture.companies.sandbox, keyRef: "tukonta-mcp/sandbox" } } };
  writeFileSync(path, JSON.stringify(data));
  memory.set("tukonta-mcp/sandbox", key);
  expect((await resolveProfile()).apiKey).toBe(legacyKey);
  expect(store.get).not.toHaveBeenCalled();
  vi.stubEnv("TEST_T23_KEY", undefined);
  expect((await resolveProfile()).apiKey).toBe(key);
});

test("переименовывает подключение с сохранением привязки и ссылки на ключ", async () => {
  const sandbox = { ...fixture.companies.sandbox, keyRef: "tukonta-mcp/sandbox", testRecipient: "before@example.com" };
  delete (sandbox as Partial<typeof sandbox>).keyEnv;
  writeFileSync(path, JSON.stringify({ ...fixture, companies: { ...fixture.companies, sandbox } }));
  memory.set("tukonta-mcp/sandbox", key);
  await connect();
  const { url, requestId } = await start("update_company", { profile: "sandbox" });
  const checkId = await checkCompany(url, "");
  expect((await post(url, { action: "save", checkId, settings })).status).toBe(200);
  expect(responseText(await call("update_company", { requestId }))).toContain("Компания «sandbox2» обновлена");
  const config = loadConfig(path);
  expect(config.default).toBe("sandbox2");
  expect(config.companies.sandbox).toBeUndefined();
  expect(config.companies.sandbox2).toMatchObject({
    expectedCompanyId: 101, env: "sandbox", keyRef: "tukonta-mcp/sandbox", extra: [3],
  });
  expect(config.companies.sandbox2).not.toHaveProperty("testRecipient");
  expect(store.set).not.toHaveBeenCalled();
  expect(store.delete).not.toHaveBeenCalled();
  expect((await resolveProfile()).apiKey).toBe(key);
  expect((await call("set_default_company", { profile: "other" })).isError).toBeUndefined();
  expect(loadConfig(path).default).toBe("other");
});

test("удаляет через окно только после согласия, позволяет выбрать новый default", async () => {
  let accept = false;
  await connect({ form: {} }, (mcp) => mcp.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    expect(params.mode).toBe("form");
    expect(JSON.stringify(params)).not.toContain(key);
    expect(params.message).toContain("Удалить компанию «sandbox» из подключения");
    return accept ? { action: "accept", content: { decision: "Удалить", nextDefault: "other" } } : { action: "cancel" };
  }));
  expect(responseText(await call("remove_company", { profile: "sandbox" }))).toContain("отменено");
  expect(loadConfig(path).default).toBe("sandbox");
  expect(store.delete).not.toHaveBeenCalled();
  accept = true;
  expect(responseText(await call("remove_company", { profile: "sandbox" }))).toContain("Данные в Tukonta не затронуты");
  expect(loadConfig(path).default).toBe("other");
  expect(loadConfig(path).companies.sandbox).toBeUndefined();
  expect(api).not.toHaveBeenCalled();
});

test("короткий код привязан к действию, отмена потребляет код, последнюю компанию можно удалить", async () => {
  writeFileSync(path, JSON.stringify({
    default: "sandbox", companies: { sandbox: { env: "sandbox", expectedCompanyId: demo.id, keyRef: "tukonta-mcp/sandbox" } },
  }));
  memory.set("tukonta-mcp/sandbox", key);
  await connect();
  const request = async () => (await call("remove_company", { profile: "sandbox" })).structuredContent?.code;
  const confirmation = (answer: string, code: unknown) =>
    call("remove_company", { profile: "sandbox", confirmation: `${answer} ${String(code)}` });
  const cancelled = await request();
  expect(responseText(await confirmation("нет", cancelled))).toContain("отменено");
  expect((await confirmation("да", cancelled)).isError).toBe(true);
  expect(memory.get("tukonta-mcp/sandbox")).toBe(key);
  expect(responseText(await confirmation("да", await request()))).toContain("удалено");
  expect(memory.size).toBe(0);
  expect((await call("list_companies")).structuredContent).toMatchObject({ defaultProfile: null, profiles: [] });
  expect(api).not.toHaveBeenCalled();
});

test("открывает сохранение с нуля и не оставляет конфиг или ключ при отмене", async () => {
  rmSync(path);
  await connect();
  const { url, requestId } = await start("add_company");
  await post(url, { action: "check", key });
  expect((await post(url, { action: "cancel" })).status).toBe(200);
  expect(responseText(await call("add_company", { requestId }))).toContain("Изменения отменены");
  expect(existsSync(path)).toBe(false);
  expect(store.set).not.toHaveBeenCalled();
});

test("сбой URL-окна в клиенте 2025 возвращает ссылку без деталей сбоя", async () => {
  await connect({ url: {} }, (mcp) => mcp.setRequestHandler(ElicitRequestSchema, () => { throw Error(key); }));
  const { url } = await start("add_company");
  expect((await realFetch(url)).status).toBe(200);
});

test("Codex получает ссылку даже при объявленном URL-режиме", async () => {
  const request = vi.fn(() => ({ action: "cancel" as const }));
  await connect({ url: {} }, (mcp) => mcp.setRequestHandler(ElicitRequestSchema, request), "codex-mcp-client");
  const { url } = await start("add_company");
  expect((await realFetch(url)).status).toBe(200);
  expect(request).not.toHaveBeenCalled();
});

test("при отказе хранилища удалить ключ отключение профиля завершается с предупреждением", async () => {
  const ref = "tukonta-mcp/sandbox";
  memory.set(ref, key);
  writeFileSync(path, JSON.stringify({
    ...fixture, companies: { ...fixture.companies, sandbox: { ...fixture.companies.sandbox, keyRef: ref } },
  }));
  store.delete.mockRejectedValueOnce(new Error(key));
  await connect();
  const requested = await call("remove_company", { profile: "sandbox", nextDefault: "other" });
  const result = await call("remove_company", { profile: "sandbox", confirmation: `да ${String(requested.structuredContent?.code)}` });
  expect(result.isError).toBeFalsy();
  expect(responseText(result)).toContain(translate("ru", "keyStore.couldNotRemoveOldEntry"));
  expect(JSON.stringify(result)).not.toContain(key);
  expect(loadConfig(path).default).toBe("other");
  expect(loadConfig(path).companies.sandbox).toBeUndefined();
  expect(memory.get(ref)).toBe(key);
});

test("switches the reply language without changing structured fields, including a failed binding", async () => {
  vi.stubEnv("TUKONTA_MCP_LANG", "en");
  await connect();
  await call("get_company", { profile: "other" });
  const english = await call("list_companies");
  vi.stubEnv("TUKONTA_MCP_LANG", "ru");
  const cached = await call("list_companies");
  expect(cached.structuredContent?.profiles).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "other", binding: { status: "error", code: "company_mismatch" } }),
  ]));
  await call("get_company", { profile: "other" });
  const russian = await call("list_companies");
  expect(responseText(english)).toContain("Connector profiles: 2.");
  expect(responseText(russian)).toContain("Профилей коннектора: 2.");
  const machineFields = (result: typeof english) => JSON.parse(JSON.stringify(result.structuredContent,
    (key, value: unknown) => key === "summary" ? "" : value)) as unknown;
  expect(machineFields(english)).toEqual(machineFields(russian));
  expect(english.structuredContent?.summary).toBe(responseText(english));
  expect(russian.structuredContent?.summary).toBe(responseText(russian));
  expect(JSON.stringify(english.structuredContent)).not.toMatch(/\p{Script=Cyrillic}/u);
  expect(responseText(english)).toContain("Actual ID: «101», expected ID: «99».");
  expect(responseText(cached)).toContain("Фактический ID: «101», ожидаемый ID: «99».");
  expect(responseText(russian)).toContain("Фактический ID: «101», ожидаемый ID: «99».");
});

test("saves the interface language globally and renders subsequent loopback pages in it", async () => {
  vi.stubEnv("TUKONTA_MCP_LANG", undefined);
  writeFileSync(path, JSON.stringify({ ...fixture, language: "en" }));
  await connect();
  const { url, requestId } = await start("update_company", { profile: "sandbox" });
  expect(await (await realFetch(url)).text()).toContain('<html lang="en">');
  const checkId = await checkCompany(url, "");
  expect((await post(url, { action: "save", checkId, settings: { ...settings, name: "sandbox", language: "ru" } })).status).toBe(200);
  expect(loadConfig(path)).toMatchObject({ language: "ru", companies: { sandbox: { documentLanguage: "es" } } });
  expect(loadConfig(path).companies.sandbox).not.toHaveProperty("language");
  expect(responseText(await call("update_company", { profile: "sandbox", requestId }))).toContain("Компания «sandbox» обновлена");
  const next = await start("update_company", { profile: "sandbox" });
  const page = await (await realFetch(next.url)).text();
  expect(page).toContain('<html lang="ru">');
  expect(page).toContain('<option value="ru" lang="ru" selected>Русский</option>');
});

test("новая проверка аннулирует предыдущий checkId, при добавлении нужен ключ", async () => {
  await connect();
  const { url } = await start("add_company");
  const first = await (await post(url, { action: "check", key })).json();
  const second = await (await post(url, { action: "check", key: legacyKey })).json();
  expect(first).toHaveProperty("checkId", expect.any(String));
  expect(second.checkId).not.toBe(first.checkId);
  expect((await post(url, { action: "save", checkId: first.checkId, settings })).status).toBe(400);
  expect((await post(url, { action: "check", key: "" })).status).toBe(400);
  expect(store.set).not.toHaveBeenCalled();
});

test.each([{ allowWrite: true }, { requireElicitation: false }])(
  "проверка без ключа не позволяет ослабить защиту %j", async (change) => {
    await connect();
    const { url } = await start("update_company", { profile: "sandbox" });
    const check = await post(url, { action: "check", key: "" });
    expect(check.status).toBe(200);
    const { checkId } = await check.json();
    expect((await post(url, { action: "save", ...(checkId && { checkId }), settings: { ...settings, name: "sandbox", ...change } })).status).toBe(400);
    expect(readProfileFile()).toBe(JSON.stringify(fixture));
    expect(store.set).not.toHaveBeenCalled();
  },
);

async function fileKeyStore() {
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  const { systemKeyStore } = await vi.importActual<typeof import("../src/config/key-store.js")>("../src/config/key-store.js");
  return systemKeyStore(path, async () => ({}));
}

test("сбой после удаления старой записи оставляет новый ключ и возвращает предупреждение в MCP", async () => {
  const fileStore = await fileKeyStore();
  const ref = "tukonta-mcp/sandbox";
  const sandbox = { ...fixture.companies.sandbox, keyEnv: undefined, keyRef: ref };
  writeFileSync(path, JSON.stringify({ ...fixture, companies: { ...fixture.companies, sandbox } }));
  await fileStore.set(ref, legacyKey);
  store.set.mockImplementationOnce(async (newRef, value) => { await fileStore.set(newRef, value); });
  store.delete.mockImplementationOnce(async (oldRef) => {
    await fileStore.delete(oldRef);
    throw new Error(legacyKey);
  });
  await connect();
  const { url, requestId } = await start("update_company", { profile: "sandbox" });
  const checkId = await checkCompany(url, key);
  const saved = await post(url, { action: "save", checkId, settings: { ...settings, name: "sandbox" } });
  expect(saved.status).toBe(200);
  const newRef = loadConfig(path).companies.sandbox.keyRef!;
  expect(newRef).not.toBe(ref);
  expect(await fileStore.get(newRef)).toBe(key);
  expect(await fileStore.get(ref)).toBeUndefined();
  const result = await call("update_company", { requestId });
  expect(result.isError).toBeFalsy();
  expect(responseText(result)).toContain(translate("ru", "keyStore.couldNotRemoveOldEntry"));
  expect(JSON.stringify(result)).not.toContain(legacyKey);
}, 15_000);

test("утрата блокировки до публикации оставляет новый ключ и прежние записи в файловом хранилище", async () => {
  const fileStore = await fileKeyStore();
  const ref = "tukonta-mcp/sandbox";
  const otherRef = "tukonta-mcp/other";
  const sandbox = { ...fixture.companies.sandbox, keyEnv: undefined, keyRef: ref };
  const other = { ...fixture.companies.other, keyEnv: undefined, keyRef: otherRef };
  const before = JSON.stringify({ ...fixture, companies: { sandbox, other } });
  writeFileSync(path, before);
  await fileStore.set(ref, legacyKey);
  await fileStore.set(otherRef, wrongKey);
  await connect();
  const { url } = await start("update_company", { profile: "sandbox" });
  const checkId = await checkCompany(url, key);
  store.set.mockImplementationOnce(async (newRef, value) => {
    await fileStore.set(newRef, value);
    renameSync(path + ".lock", path + ".replaced");
    writeFileSync(path + ".lock", "{}");
  });
  const saved = await post(url, { action: "save", checkId, settings: { ...settings, name: "sandbox" } });
  expect(saved.status).toBe(400);
  expect(readProfileFile()).toBe(before);
  expect(await fileStore.get(ref)).toBe(legacyKey);
  expect(await fileStore.get(otherRef)).toBe(wrongKey);
  expect(await fileStore.get(store.set.mock.calls[0][0])).toBe(key);
  expect(store.delete).not.toHaveBeenCalled();
}, 15_000);

test("замена ключа сохраняет прежнюю запись, пока на неё ссылается другой профиль", async () => {
  const ref = "tukonta-mcp/sandbox";
  const { sandbox, other } = fixture.companies;
  writeFileSync(path, JSON.stringify({ ...fixture, companies: {
    sandbox: { ...sandbox, keyEnv: undefined, keyRef: ref },
    other: { ...other, keyEnv: undefined, keyRef: ref },
  } }));
  memory.set(ref, legacyKey);
  await connect();
  const { url } = await start("update_company", { profile: "sandbox" });
  const checkId = await checkCompany(url, key);
  const saved = await post(url, { action: "save", checkId, settings: { ...settings, name: "sandbox" } });
  expect(saved.status).toBe(200);
  expect((await resolveProfile("sandbox")).apiKey).toBe(key);
  expect((await resolveProfile("other")).apiKey).toBe(legacyKey);
  expect(store.delete).not.toHaveBeenCalled();
});

test("пустая проверка существующего профиля использует его ключ после двух других проверок", async () => {
  await connect();
  const { url } = await start("update_company", { profile: "sandbox" });
  await checkCompany(url, key);
  const old = await checkCompany(url, key + "_second");
  const checkId = await checkCompany(url, "");
  expect(checkId).not.toBe(old);
  const [, request] = api.mock.lastCall!;
  expect(new Headers(request?.headers).get("x-api-key")).toBe(legacyKey);
  expect((await post(url, { action: "save", checkId: old, settings })).status).toBe(400);
  expect(store.set).not.toHaveBeenCalled();
});

test.each(["company", "environment"])("same-name replacement invalidates the checked binding when the %s changes", async (changed) => {
  await connect();
  expect((await call("get_company")).structuredContent?.context).toMatchObject({ companyId: demo.id });
  const original = loadConfig(path);
  const { sandbox, ...others } = original.companies;
  writeFileSync(path, JSON.stringify({ ...original, default: "other", companies: others }));
  const replacement = changed === "company" ? { expectedCompanyId: "102" } : { env: "production" };
  writeFileSync(path, JSON.stringify({ ...original, companies: { sandbox: { ...sandbox, ...replacement }, ...others } }));
  const context = { profile: "sandbox", env: changed === "company" ? "sandbox" : "production", companyId: null, companyName: null, nif: null };
  expect((await call("set_default_company", { profile: "sandbox" })).structuredContent?.context).toEqual(context);
  const list = (await call("list_companies")).structuredContent!;
  expect(list.context).toEqual(context);
  expect(list.profiles).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "sandbox", binding: { status: "not_checked" } }),
  ]));
});
