import { pendingEntries } from "./pending-entries.js";
import { execFile } from "node:child_process";
import { fsyncSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, type ClientCapabilities, ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { registerCompanyTools } from "../src/tools/companies.js";
import { createCompanyScope } from "../src/tools/context.js";
import { registerPartyTool } from "../src/tools/prepare-party.js";
import { OperationPipeline } from "../src/write/operation.js";
import { businessKey, PendingJournal } from "../src/write/pending.js";
import { spanishProvince } from "../src/write/spain.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync) };
});

const key = "tuk_test_fake_write_key";
const prodKey = "tuk_fake_write_key";
const base = {
  profile: "sandbox", kind: "customer", business_type: "company", cif: "ES B-12.345.674",
  business_name: "Prueba SL", trade_name: "Prueba", address: "Calle de prueba 1", postal_code: "28001",
  town: "Madrid", region: "Madrid", country_code: "es", email: "test@example.com",
};
const company = { id: 101, business_name: "Sandbox SL", cif: "B00000101" };
type RecordSummary = { id: string; cif: string; business_type?: string; business_name?: string };
let dir: string;
let journalPath: string;
let client: Client;
let server: StaticToolServer;
let customers: RecordSummary[];
let providers: RecordSummary[];
let listFailure: boolean;
let companyId: number;
let post: ReturnType<typeof vi.fn<(options: RequestInit) => Promise<Response>>>;
const fetchMock = vi.fn<typeof fetch>();

function records() {
  return pendingEntries(journalPath);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tukonta-write-test-"));
  journalPath = join(dir, "pending.json");
  const config = join(dir, "config.json");
  const write = { env: "sandbox", keyEnv: "TEST_T13_KEY", expectedCompanyId: 101, allowWrite: true };
  writeFileSync(config, JSON.stringify({
    default: "sandbox",
    companies: {
      sandbox: write, alias: write, read: { ...write, allowWrite: false },
      production: { env: "production", keyEnv: "TEST_T13_PROD_KEY", expectedCompanyId: 202, allowWrite: true, requireElicitation: true },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  vi.stubEnv("TEST_T13_KEY", key);
  vi.stubEnv("TEST_T13_PROD_KEY", prodKey);
  vi.stubEnv("TUKONTA_MCP_TOOL_DEADLINE_MS", undefined);
  companyId = 101;
  customers = [];
  providers = [];
  listFailure = false;
  post = vi.fn(async () => Response.json({ id: "created-id" }, { status: 201 }));
  fetchMock.mockReset().mockImplementation(async (url, options) => {
    const { pathname, searchParams, hostname } = new URL(String(url));
    if (pathname === "/v1/company/") {
      return Response.json({ ...company, id: hostname === "api.tukonta.com" ? 202 : companyId });
    }
    if (options?.method === "POST") return post(options);
    expect(searchParams.has("filter")).toBe(false);
    const all = pathname.startsWith("/v1/customers/") ? customers : providers;
    const id = pathname.split("/").at(-1);
    if (id) {
      const match = all.find((item) => item.id === id);
      return match ? Response.json(match) : new Response(null, { status: 404 });
    }
    const offset = Number(searchParams.get("offset"));
    if (listFailure && offset > 0) return new Response(null, { status: 400 });
    const data = all.slice(offset, offset + 1);
    return Response.json({ data, pagination: {
      total: all.length, offset, limit: 1, count: data.length, hasMore: offset + data.length < all.length,
    } });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(elicitation?: ClientCapabilities["elicitation"], handler?: () => ElicitResult | Promise<ElicitResult>) {
  server = new StaticToolServer({ name: "test-server", version: "1.0.0" });
  const scope = createCompanyScope();
  registerCompanyTools(server, scope);
  registerPartyTool(server, new OperationPipeline(server, scope, new PendingJournal(dir)));
  client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: { elicitation } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  if (handler) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    expect(params).toMatchObject({
      mode: "form",
      requestedSchema: { required: ["decision"], properties: { decision: { enum: ["Создать", "Отмена"] } } },
    });
    expect(JSON.stringify(params)).not.toContain(key);
    return handler();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
}

async function preview(overrides = {}) {
  return CallToolResultSchema.parse(await client.callTool({
    name: "prepare_party", arguments: { action: "create", ...base, ...overrides },
  }));
}
const confirm = async (fields: Record<string, unknown>, overrides = {}, options?: { signal: AbortSignal }) =>
  CallToolResultSchema.parse(await client.callTool({ name: "confirm_operation", arguments: {
    profile: "sandbox", operationId: fields.operationId, token: fields.token, ...overrides,
  } }, CallToolResultSchema, options));
const accept = { action: "accept", content: { decision: "Создать" } } as const;

test("создаёт клиента с recargo и внутренним комментарием", async () => {
  await connect();
  const review = await preview({ has_surcharge: true, personal_comment: "Тестовый комментарий" });
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining("надбавка к НДС (recargo de equivalencia) — да") });
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining("Тестовый комментарий") });
  const result = await confirm(review.structuredContent!);
  expect(result.structuredContent).toMatchObject({ status: "created" });
  expect(JSON.parse(String(post.mock.calls[0][0].body))).toMatchObject({
    has_surcharge: true, personal_comment: "Тестовый комментарий",
  });
});

test("recargo доступен только для клиента, а комментарий передаётся поставщику", async () => {
  await connect();
  expect((await preview({ kind: "provider", has_surcharge: false })).isError).toBe(true);
  const review = await preview({ kind: "provider", personal_comment: "Тестовый комментарий" });
  expect((await confirm(review.structuredContent!)).structuredContent).toMatchObject({ status: "created" });
  const body = JSON.parse(String(post.mock.calls[0][0].body));
  expect(body.personal_comment).toBe("Тестовый комментарий");
  expect(body).not.toHaveProperty("has_surcharge");
});

test.each([{ form: {} }, {}])("явное подтверждение в форме при объявленных возможностях %j", async (capability) => {
  const handler = vi.fn(() => accept);
  await connect(capability, handler);
  const review = await preview();
  expect(review).toMatchObject({ structuredContent: { status: "preview", confirmation: "elicitation", token: expect.any(String) } });
  expect(handler).not.toHaveBeenCalled();
  post.mockImplementationOnce(async ({ body, headers, redirect, signal }) => {
    expect(records().map(({ state }) => state)).toEqual(["sent"]);
    expect(headers).toMatchObject({ "Content-Type": "application/json", "X-API-KEY": key });
    expect(redirect).toBe("manual");
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(body))).toEqual({
      business_type: "company", cif: "B12345674", business_name: "Prueba SL", trade_name: "Prueba",
      address: "Calle de prueba 1", postal_code: "28001", town: "Madrid", region: "Madrid",
      country_code: "ES", email: "test@example.com",
    });
    return Response.json({ id: "created-id" }, { status: 201 });
  });
  const result = await confirm(review.structuredContent!);
  expect(result).toMatchObject({ structuredContent: { status: "created", id: "created-id", confirmation: "elicitation" },
    content: [{ text: expect.stringContaining("Подтверждено в окне.") }, { type: "text", text: expect.any(String) }],
  });
  expect(handler).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledTimes(1);
  expect(records().map(({ state }) => state)).toEqual([]);
  const journal = readFileSync(journalPath, "utf8");
  expect(journal).not.toContain(key);
  expect(journal).not.toContain(review.structuredContent!.token);
  expect(journal).not.toContain(base.address);
  expect(journal).not.toContain(base.email);
  expect(JSON.stringify(result.content[0])).not.toMatch(/created-id|operationId/);
  expect(JSON.stringify(result)).not.toMatch(/tuk_/i);
  if (process.platform !== "win32") {
    expect(statSync(journalPath).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  }
});

test.each<ElicitResult>([
  { action: "accept", content: { decision: "Отмена" } }, { action: "decline" }, { action: "cancel" },
  { action: "accept", content: { decision: "другой ответ" } }, { action: "accept" },
])("завершает форму без POST при %j", async (response) => {
  await connect({ form: {} }, () => response);
  const fields = (await preview()).structuredContent!;
  expect(await confirm(fields)).toMatchObject({ structuredContent: { status: "cancelled", confirmation: "elicitation" } });
  expect(await confirm(fields)).toMatchObject({ isError: true });
  expect(post).not.toHaveBeenCalled();
});

test.each(["timeout", "error", "abort"])("не переключается на чат при сбое формы %s", async (failure) => {
  const abort = new AbortController();
  const handler = vi.fn(() => {
    if (failure === "error") throw Error(key);
    if (failure === "abort") abort.abort();
    return new Promise<ElicitResult>(() => {});
  });
  await connect({ form: {} }, handler);
  const fields = (await preview()).structuredContent!;
  if (failure === "timeout") vi.setSystemTime(new Date(Date.parse(String(fields.expiresAt)) - 500));
  try {
    const result = await confirm(fields, {}, { signal: abort.signal }).catch(() => undefined);
    if (failure !== "abort") expect(result).toMatchObject({ structuredContent: { status: "cancelled", confirmation: "elicitation" } });
    expect(JSON.stringify(result ?? {})).not.toContain(key);
  } finally { vi.useRealTimers(); }
  expect(handler).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
});

test.each([undefined, { url: {} }])("возвращает код для подтверждения в чате при возможностях %j", async (capability) => {
  await connect(capability);
  const review = await preview();
  const fields = review.structuredContent!;
  expect(fields).toMatchObject({ status: "preview", confirmation: "chat", shortCode: expect.stringMatching(/^[0-9A-F]{6}$/) });
  expect(JSON.stringify(review.content)).toContain(fields.shortCode);
  expect(JSON.stringify(review.content[0])).not.toContain(fields.token);
  expect(post).not.toHaveBeenCalled();
  expect(await confirm(fields)).toMatchObject({
    structuredContent: { status: "created", confirmation: "chat" },
    content: [{ text: expect.stringContaining("Подтверждено ответом в чате.") }, { type: "text", text: expect.any(String) }],
  });
});

test("новый снимок карточки отменяет прежнее подтверждение, пока открыта форма", async () => {
  let opened!: () => void;
  let answer!: (result: ElicitResult) => void;
  const formOpened = new Promise<void>((resolve) => { opened = resolve; });
  const confirmation = new Promise<ElicitResult>((resolve) => { answer = resolve; });
  await connect({ form: {} }, () => {
    opened();
    return confirmation;
  });
  const first = await preview();
  const running = confirm(first.structuredContent!);
  await formOpened;
  const corrected = await preview({ address: "Calle de prueba 2" });
  expect(corrected.structuredContent?.status).toBe("preview");
  answer(accept);
  expect((await running).isError).toBe(true);
  expect(post).not.toHaveBeenCalled();
  expect((await confirm(corrected.structuredContent!)).structuredContent?.status).toBe("created");
  expect(post).toHaveBeenCalledOnce();
});

test("токен доступен для подтверждения и скрыт в ответе на конфликт Tukonta", async () => {
  await connect({ form: {} }, () => accept);
  const review = await preview();
  const fields = review.structuredContent!;
  const token = String(fields.token);
  expect(token).toMatch(/^[\w-]{43}$/);
  expect(review.content[1]).toEqual({ type: "text", text: JSON.stringify(fields) });
  expect(JSON.stringify(review.content[0])).not.toContain(token);
  post.mockResolvedValueOnce(Response.json({ message: `Conflicto ${token}` }, { status: 409 }));
  const result = await confirm(fields);
  expect(result).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("Conflicto [redacted]") }, { type: "text", text: expect.any(String) }],
  });
  expect(JSON.stringify(result.content)).not.toContain(token);
  expect(JSON.stringify((await confirm(fields)).content)).not.toContain(token);
});

test("показывает разрешение записи, отклоняет отключённую запись и требует форму в production", async () => {
  await connect();
  const listing = await client.callTool({ name: "list_companies" });
  expect(listing.structuredContent).toMatchObject({ profiles: [
    { name: "sandbox", allowWrite: true }, { name: "alias", allowWrite: true },
    { name: "read", allowWrite: false }, { name: "production", allowWrite: true },
  ] });
  expect(await preview({ profile: "read" })).toMatchObject({ isError: true });
  expect(await preview({ profile: "production" })).toMatchObject({
    isError: true, content: [{ text: expect.stringMatching(/^PRODUCTION[\s\S]*форму подтверждения/) }, { type: "text", text: expect.any(String) }],
  });
  expect(post).not.toHaveBeenCalled();
});

test.each(["expired", "replayed", "profile", "company", "data", "token", "allowDuplicate"])(
  "не отправляет POST для недействительного подтверждения %s", async (failure) => {
    await connect();
    const fields = (await preview()).structuredContent!;
    const overrides: Record<string, unknown> = {};
    if (failure === "expired") vi.setSystemTime(new Date(Date.now() + 300_001));
    if (failure === "replayed") await confirm(fields);
    if (failure === "profile") overrides.profile = "alias";
    if (failure === "company") companyId = 999;
    if (failure === "data") overrides.address = "Calle distinta 2";
    if (failure === "token") overrides.token = "wrong";
    if (failure === "allowDuplicate") overrides.allowDuplicate = true;
    const previousPosts = post.mock.calls.length;
    expect(await confirm(fields, overrides)).toMatchObject({ isError: true });
    expect(post).toHaveBeenCalledTimes(previousPosts);
  },
);

test("проверяет обязательные поля, в том числе вторую фамилию для поставщика с DNI", async () => {
  await connect();
  expect(await preview({ business_name: undefined })).toMatchObject({ isError: true });
  const individual = { kind: "provider", business_type: "individual", cif: "12345678-Z", business_name: undefined };
  expect(await preview(individual)).toMatchObject({ isError: true });
  expect(await preview({ ...individual, name: "Ana", surname_1: "Prueba" })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("вторую фамилию") }, { type: "text", text: expect.any(String) }],
  });
  expect(await preview({ ...individual, name: "Ana", surname_1: "Prueba", surname_2: "Ejemplo" })).toMatchObject({
    structuredContent: { status: "preview" },
  });
  expect(post).not.toHaveBeenCalled();
});

test("предпросмотр Prueba Test SL подставляет название, Madrid и ES и записывает их после выбора в форме", async () => {
  await connect({ form: {} }, () => accept);
  const review = await preview({
    kind: "provider", cif: "B99999997", business_name: "Prueba Test SL", address: "Calle Prueba 1",
    trade_name: undefined, region: undefined, country_code: undefined, email: undefined,
  });
  expect(review).toMatchObject({ structuredContent: { status: "preview" } });
  const card = JSON.stringify(review.content);
  expect(card).toContain("название для карточки — Prueba Test SL");
  expect(card).toContain("код страны из двух букв — ES");
  expect(card).toContain("регион — Madrid");
  expect(post).not.toHaveBeenCalled();
  await confirm(review.structuredContent!);
  expect(JSON.parse(String(post.mock.calls[0][0].body))).toEqual({
    business_type: "company", cif: "B99999997", business_name: "Prueba Test SL", trade_name: "Prueba Test SL",
    address: "Calle Prueba 1", postal_code: "28001", town: "Madrid", region: "Madrid", country_code: "ES",
  });
});

test("применяет исправления новым предпросмотром и сохраняет их при подтверждении", async () => {
  await connect();
  const original = await preview({ trade_name: undefined, country_code: undefined, region: undefined });
  const changed = await confirm(original.structuredContent!, { trade_name: "Nouveau" });
  expect(changed.isError).toBe(true);
  expect(post).not.toHaveBeenCalled();
  const revised = await preview({ trade_name: "Nouveau", country_code: "FR", region: "Île-de-France" });
  expect((await confirm(original.structuredContent!)).isError).toBe(true);
  expect(await confirm(revised.structuredContent!)).toMatchObject({
    structuredContent: { status: "created" },
  });
  expect(JSON.parse(String(post.mock.calls[0][0].body))).toMatchObject({
    trade_name: "Nouveau", country_code: "FR", region: "Île-de-France",
  });
});

test("подставляет имя и фамилию в название карточки физлица", async () => {
  await connect();
  const review = await preview({
    business_type: "individual", cif: "X1234567L", name: "Ana", surname_1: "Prueba",
    business_name: undefined, trade_name: undefined, region: undefined, country_code: undefined,
  });
  expect(review).toMatchObject({
    structuredContent: { status: "preview" },
    content: [{ text: expect.stringContaining("название для карточки — Ana Prueba") }, { type: "text", text: expect.any(String) }],
  });
});

test("сопоставляет все префиксы 01–52 и сохраняет ведущий ноль почтового индекса", () => {
  const codes = Array.from({ length: 52 }, (_, i) => String(i + 1).padStart(2, "0") + "001");
  const names = codes.map(spanishProvince);
  expect(names).not.toContain(undefined);
  expect(new Set(names).size).toBe(52);
  expect(codes.map((code, index) => [code, names[index]])).toEqual(expect.arrayContaining([
    ["01001", "Araba/Álava"], ["07001", "Illes Balears"], ["15001", "A Coruña"],
    ["28001", "Madrid"], ["38001", "Santa Cruz de Tenerife"], ["46001", "València"],
    ["48001", "Bizkaia"], ["51001", "Ceuta"], ["52001", "Melilla"],
  ]));
  for (const invalid of ["00001", "53001", "2801", "28ABC"]) expect(spanishProvince(invalid)).toBeUndefined();
});

test.each([
  ["12345678Z", "12345678A", "individual"],
  ["X1234567L", "X1234567M", "individual"],
  ["X01234567L", "X1234567I", "individual"],
  ["Y1234567X", "Y1234567L", "individual"],
  ["K1234567L", "K1234567A", "individual"],
  ["B99999997", "B99999990", "company"],
  ["P1234567D", "P1234567A", "company"],
  ["N1234567D", "N12345674", "company"],
  ["G12345674", "G1234567D", "company"],
])("проверяет контрольный символ %s / %s до отправки", async (valid, invalid, business_type) => {
  await connect();
  const fields = { business_type, ...(business_type === "individual" && { name: "Ana", surname_1: "Prueba", business_name: undefined }) };
  expect(await preview({ ...fields, cif: invalid })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining(`NIF ${invalid} неверный: не сходится контрольная цифра. Проверьте номер.`) }, { type: "text", text: expect.any(String) }],
  });
  expect(await preview({ ...fields, cif: valid })).toMatchObject({ structuredContent: { status: "preview" } });
  expect(records()).toHaveLength(0);
  expect(post).not.toHaveBeenCalled();
});

test("пропускает иностранный номер через предпросмотр без проверки испанского NIF", async () => {
  await connect();
  expect(await preview({ cif: "FR12345678901", region: "Île-de-France", country_code: "FR" })).toMatchObject({
    structuredContent: { status: "preview" },
  });
});

test("после перезапуска предпросмотр без отправки нужно повторить", async () => {
  await connect();
  const review = await preview();
  await client.close();
  await server.close();
  await connect();
  expect(await confirm(review.structuredContent!)).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("новый предпросмотр") }, { type: "text", text: expect.any(String) }],
  });
  expect(post).not.toHaveBeenCalled();
});

test("ищет точный NIF на следующих страницах обоих списков даже без текстового фильтра", async () => {
  await connect();
  customers = [{ id: "inexact", cif: "B12345679" }, { id: "customer-duplicate", cif: "ES b.12345674" }];
  providers = [{ id: "other", cif: "B87654321" }, { id: "provider-duplicate", cif: "b-12345674" }];
  const matches = [{ id: "customer-duplicate", kind: "customer" }, { id: "provider-duplicate", kind: "provider" }];
  expect(await preview()).toMatchObject({ structuredContent: { status: "duplicate", matches } });
  const review = await preview({ allowDuplicate: true });
  expect(review).toMatchObject({ structuredContent: { status: "preview", matches } });
  expect(post).not.toHaveBeenCalled();
  expect(await confirm(review.structuredContent!)).toMatchObject({ structuredContent: { status: "created" } });
  expect(post).toHaveBeenCalledTimes(1);
});

test("останавливает запись при неполном поиске или новом совпадении после предпросмотра", async () => {
  await connect();
  providers = [{ id: "other", cif: "X1234567L" }, { id: "second", cif: "X1234567M" }];
  listFailure = true;
  expect(await preview({ allowDuplicate: true })).toMatchObject({ isError: true });
  listFailure = false;
  const fields = (await preview({ allowDuplicate: true })).structuredContent!;
  customers = [{ id: "new-duplicate", cif: base.cif }];
  expect(await confirm(fields)).toMatchObject({ isError: true });
  expect(post).not.toHaveBeenCalled();
});

test.each([400, 401, 409, 429, 500, 503])("не повторяет POST при HTTP %s и не выводит ключ", async (status) => {
  await connect();
  post.mockResolvedValueOnce(Response.json({ message: key }, { status, headers: { "Retry-After": "0" } }));
  const result = await confirm((await preview()).structuredContent!);
  const expected = status >= 500 ? "unknown" : "rejected";
  expect(result).toMatchObject({ isError: true, structuredContent: { status: expected } });
  if (status === 401) expect(JSON.stringify(result.content)).toContain("Выпустите ключ read&write в Tukonta");
  expect(JSON.stringify(result)).not.toContain(key);
  expect(post).toHaveBeenCalledTimes(1);
});

test("при ответе 409 возвращает ID совпадения, появившегося после проверки", async () => {
  await connect();
  post.mockImplementationOnce(async () => {
    customers = [{ id: "external-duplicate", cif: base.cif }];
    return Response.json({ message: `NIF duplicado. X-API-KEY: ${key}` }, { status: 409 });
  });
  const result = await confirm((await preview()).structuredContent!);
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { status: "duplicate", httpStatus: 409, matches: [{ id: "external-duplicate", kind: "customer" }] },
  });
  const reply = JSON.stringify(result.content);
  expect(reply).toContain("Tukonta не приняла NIF. Возможно, такой контрагент уже есть или номер не зарегистрирован");
  expect(reply).toContain("NIF duplicado. X-API-KEY: [redacted]");
  expect(reply).not.toContain(key);
  expect(post).toHaveBeenCalledTimes(1);
});

test.each(["connection", "timeout", "invalid"])("восстанавливает unknown после %s только чтением", async (failure) => {
  await connect();
  const fields = (await preview({ allowDuplicate: true })).structuredContent!;
  if (failure === "timeout") vi.stubEnv("TUKONTA_MCP_TOOL_DEADLINE_MS", "500");
  post.mockImplementationOnce(async ({ signal }) => {
    if (failure === "invalid") return Response.json({ id: key }, { status: 201 });
    if (failure === "timeout") return new Promise<Response>((_, reject) => {
      signal!.addEventListener("abort", () => reject(new Error(key)), { once: true });
    });
    throw new Error(key);
  });
  expect(await confirm(fields)).toMatchObject({ structuredContent: { status: "unknown" } });
  vi.stubEnv("TUKONTA_MCP_TOOL_DEADLINE_MS", undefined);
  expect(await preview({ allowDuplicate: true, profile: "alias", kind: "provider" })).toMatchObject({
    structuredContent: { status: "unknown" },
  });
  customers = [{ id: "found-1", cif: base.cif }, { id: "found-2", cif: base.cif }];
  expect(await preview({ allowDuplicate: true })).toMatchObject({ structuredContent: { status: "unknown" } });
  customers.pop();
  customers[0] = { ...base, id: "found-1" };
  expect(JSON.stringify((await preview({ profile: "alias", kind: "provider" })).content)).toContain("сверены роль, тип и имя");
  expect(records()).toEqual([]);
  expect(post).toHaveBeenCalledTimes(1);
  expect(readFileSync(journalPath, "utf8")).not.toContain(key);
});

test("a contact journal entry with only suffix evidence stays unknown", async () => {
  await connect();
  const fields = (await preview()).structuredContent!;
  post.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(fields)).structuredContent?.status).toBe("unknown");
  const [entry] = records();
  entry.businessKey += ":" + businessKey("existing", "customer", []);
  delete entry.before;
  delete entry.expected;
  writeFileSync(journalPath, JSON.stringify([entry]));
  customers = [{ id: "found-1", cif: base.cif }];
  expect((await preview()).structuredContent?.status).toBe("unknown");
  expect(records()).toEqual([entry]);
  expect(post).toHaveBeenCalledOnce();
});

test("отклоняет ключ в полях и прерывает запись при нечитаемом журнале", async () => {
  await connect();
  for (const input of [{ address: key }, { [key]: "test" }]) {
    const invalid = await preview(input);
    expect(invalid).toMatchObject({ isError: true });
    expect(JSON.stringify(invalid)).not.toContain(key);
  }
  const fields = (await preview()).structuredContent!;
  writeFileSync(journalPath, "invalid journal\n", { mode: 0o600 });
  const result = await confirm(fields);
  expect(result).toMatchObject({ isError: true, structuredContent: { status: "unknown" } });
  expect(JSON.stringify(result.content)).toContain("Журнал незавершённых операций повреждён");
  expect(post).not.toHaveBeenCalled();
  const next = await preview();
  expect(next.structuredContent?.status).toBe("preview");
  expect(JSON.stringify(next.content)).not.toContain("Журнал незавершённых операций повреждён");
  expect((await confirm(next.structuredContent!)).structuredContent?.status).toBe("created");
  expect(post).toHaveBeenCalledOnce();
});

test("сбой fsync до POST останавливает запись, после устранения сбоя можно подготовить новую", async () => {
  await connect();
  const fields = (await preview()).structuredContent!;
  vi.mocked(fsyncSync).mockImplementationOnce(() => { throw Error(key); });
  const result = await confirm(fields);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "journal" } } });
  expect(JSON.stringify(result)).not.toContain(key);
  expect((await preview()).structuredContent?.status).toBe("preview");
  expect(post).not.toHaveBeenCalled();
});

test("перезапуск после sent сверяет новый ID, исключая совпадение из снимка", async () => {
  await connect();
  customers = [{ id: "old", cif: base.cif }];
  const fields = (await preview({ allowDuplicate: true })).structuredContent!;
  post.mockRejectedValueOnce(new TypeError("fetch failed"));
  expect((await confirm(fields)).structuredContent?.status).toBe("unknown");
  writeFileSync(journalPath, JSON.stringify(records().map((entry) => ({ ...entry, state: "sent" }))));
  await client.close();
  await server.close();
  await connect();
  expect(await preview({ allowDuplicate: true })).toMatchObject({ structuredContent: { status: "unknown" } });
  customers.push({ ...base, id: "new" });
  expect((await confirm(fields)).isError).toBe(true);
  expect(JSON.stringify((await preview()).content)).toContain("сверены роль, тип и имя");
  expect(records()).toEqual([]);
  expect(post).toHaveBeenCalledOnce();
});

test.each([false, true])("два процесса используют общий журнал, карантин: %s", async (quarantine) => {
  await connect();
  const worker = `
    import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
    import { StaticToolServer } from "./dist/tools/static-server.js";
    import { registerPartyTool } from "./dist/tools/prepare-party.js";
    import { createCompanyScope } from "./dist/tools/context.js";
    import { OperationPipeline } from "./dist/write/operation.js";
    import { PendingJournal } from "./dist/write/pending.js";
    const [directory, args, quarantine] = process.argv.slice(1);
    globalThis.fetch = async (url, options) => {
      if (new URL(url).pathname === "/v1/company/") return Response.json(${JSON.stringify(company)});
      if (options?.method === "POST") {
        appendFileSync(join(directory, "posts"), "POST\\n");
        await new Promise(resolve => setTimeout(resolve, 300));
        return Response.json({ id: "created-id" }, { status: 201 });
      }
      const data = new URL(url).pathname === "/v1/customers/" && existsSync(join(directory, "posts"))
        ? [{ id: "created-id", cif: "B12345674" }] : [];
      return Response.json({ data, pagination: { offset: 0, total: data.length, limit: 1, count: data.length, hasMore: false } });
    };
    const server = new StaticToolServer({ name: "worker", version: "1" });
    registerPartyTool(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(directory)));
    const client = new Client({ name: "worker-client", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const input = JSON.parse(args);
    const preview = await client.callTool({ name: "prepare_party", arguments: { action: "create", ...input } });
    const { operationId, token, status } = preview.structuredContent ?? {};
    if (status !== "preview") throw new Error("Предпросмотр недоступен");
    writeFileSync(join(directory, "ready-" + input.profile), "");
    while (readdirSync(directory).filter(name => name.startsWith("ready-")).length < 2) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (quarantine === "true") {
      const completed = join(directory, "quarantined");
      if (input.profile === "sandbox") {
        writeFileSync(join(directory, "pending.json"), "[");
        const failed = await client.callTool({ name: "prepare_party", arguments: { action: "create", ...input } });
        if (failed.structuredContent?.status !== "unknown" || failed.structuredContent?.token) {
          throw new Error("Повреждённый журнал должен остановить подготовку");
        }
        writeFileSync(completed, "");
      } else {
        while (!existsSync(completed)) await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    const result = await client.callTool({ name: "confirm_operation", arguments: { profile: input.profile, operationId, token } });
    console.log(JSON.stringify({ status: result.structuredContent?.status, isError: result.isError }));
    await client.close();
    await server.close();
  `;
  const run = promisify(execFile);
  const results = await Promise.all(["sandbox", "alias"].map((profile) =>
    run(process.execPath, ["--input-type=module", "-e", worker, dir, JSON.stringify({ ...base, profile }), String(quarantine)],
      { timeout: 5000 })));
  const replies = results.map(({ stdout }) => JSON.parse(stdout));
  if (quarantine) {
    expect(replies).toEqual([{ isError: true }, { isError: true }]);
    expect(() => readFileSync(join(dir, "posts"), "utf8")).toThrow(/ENOENT/u);
  } else {
    expect(replies).toEqual(expect.arrayContaining([{ status: "created" }, { isError: true }]));
    expect(readFileSync(join(dir, "posts"), "utf8")).toBe("POST\n");
  }
  expect(records()).toEqual([]);
}, 10_000);

test.each([
  { business_name: "Otra SL" }, { business_type: "individual" }, { business_name: undefined }, { business_type: undefined },
])("при том же NIF недостаточно совпадения ID без идентичности %j", async (changes) => {
  await connect();
  const fields = (await preview()).structuredContent!;
  post.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(fields)).structuredContent?.status).toBe("unknown");
  customers = [{ ...base, id: "found", ...changes }];
  expect((await preview()).structuredContent?.status).toBe("unknown");
  expect(post).toHaveBeenCalledOnce();
});

test("для физлица сверяет обе фамилии и имя", async () => {
  await connect();
  const person = { business_type: "individual", cif: "X1234567L", name: "Ana", surname_1: "Prueba", surname_2: "Dos" };
  const fields = (await preview(person)).structuredContent!;
  post.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(fields)).structuredContent?.status).toBe("unknown");
  for (const field of ["name", "surname_1", "surname_2"]) {
    customers = [{ ...person, id: "found", [field]: "Otra" }];
    expect((await preview(person)).structuredContent?.status).toBe("unknown");
  }
  customers = [{ ...person, id: "found" }];
  expect((await preview(person)).structuredContent?.status).toBe("created");
});

test("при смене компании под блокировкой прежняя проверка профиля сбрасывается", async () => {
  await connect();
  const fields = (await preview()).structuredContent!;
  fetchMock.mockResolvedValueOnce(Response.json(company)).mockResolvedValueOnce(Response.json({ ...company, id: 202 }));
  expect((await confirm(fields)).isError).toBe(true);
  expect(CallToolResultSchema.parse(await client.callTool({ name: "list_companies" })).structuredContent?.profiles).toContainEqual(
    expect.objectContaining({ name: "sandbox", binding: { status: "not_checked" } }));
  expect(post).not.toHaveBeenCalled();
});

test("запись с одной ролью без хеша имени не подтверждает создание", async () => {
  await connect();
  const fields = (await preview()).structuredContent!;
  post.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(fields)).structuredContent?.status).toBe("unknown");
  const [entry] = records();
  delete entry.evidence;
  writeFileSync(journalPath, JSON.stringify([entry]));
  customers = [{ ...base, id: "found" }];
  expect((await preview()).structuredContent?.status).toBe("unknown");
  expect(records()).toEqual([entry]);
});
