import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { listJsonByteLimit } from "../src/tools/list-result.js";
import liveCustomerDetail from "./fixtures/customers/live-detail.json" with { type: "json" };
import liveCustomerList from "./fixtures/customers/live-list.json" with { type: "json" };
import expenseDetail from "./fixtures/expenses/detail.json" with { type: "json" };
import expenseList from "./fixtures/expenses/list.json" with { type: "json" };
import liveExpenseDetail from "./fixtures/expenses/live-detail.json" with { type: "json" };
import liveExpenseList from "./fixtures/expenses/live-list.json" with { type: "json" };
import liveIncomeList from "./fixtures/incomes/live-list.json" with { type: "json" };
import liveInvoiceDetail from "./fixtures/invoices/live-detail.json" with { type: "json" };
import liveInvoiceList from "./fixtures/invoices/live-list.json" with { type: "json" };
import providerDetail from "./fixtures/providers/detail.json" with { type: "json" };
import providerList from "./fixtures/providers/list.json" with { type: "json" };
import { expectJsonToolResult } from "./tool-result.js";

const customer = { id: "customer-demo", cif: "B12345678", business_name: "Cliente de prueba SL" };
const sandboxKey = "tuk_test_fake_sandbox_key";
const productionKey = "tuk_fake_production_key";
const sandbox = { id: 101, business_name: "Sandbox SL", cif: "B00000101", series: ["S"], activities: ["Servicios"] };
const production = { id: "202", business_name: "Production SL", cif: "B00000202" };
const sandboxContext = {
  profile: "sandbox", env: "sandbox", companyId: 101, companyName: sandbox.business_name, nif: sandbox.cif,
};
const sandboxResponse = {
  context: sandboxContext, company: sandbox,
  rateLimits: { "ratelimit-limit": "300", "ratelimit-remaining": "299" },
};

let dir: string;
let client: Client;
let server: StaticToolServer;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(async () => {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), "tukonta-mcp-tools-"));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({
    default: "sandbox",
    companies: {
      sandbox: { env: "sandbox", keyEnv: "TEST_SANDBOX_KEY", expectedCompanyId: 101 },
      production: { env: "production", keyEnv: "TEST_PRODUCTION_KEY", expectedCompanyId: 202 },
      unbound: { env: "sandbox", keyEnv: "TEST_SANDBOX_KEY" },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", configPath);
  vi.stubEnv("TUKONTA_MCP_DOWNLOADS", dir);
  vi.stubEnv("TUKONTA_MCP_TOOL_DEADLINE_MS", undefined);
  vi.stubEnv("TEST_SANDBOX_KEY", sandboxKey);
  vi.stubEnv("TEST_PRODUCTION_KEY", productionKey);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  const { registerExpenseReconciliationPrompt } = await import("../src/prompts/reconcile-expenses.js");
  const { registerCompanyTools } = await import("../src/tools/companies.js");
  const { createCompanyScope } = await import("../src/tools/context.js");
  const { registerDocumentTools } = await import("../src/tools/documents.js");
  const { registerPartyTools } = await import("../src/tools/parties.js");
  server = new StaticToolServer({ name: "test-server", version: "1.0.0" });
  const companyScope = createCompanyScope();
  registerCompanyTools(server, companyScope);
  registerPartyTools(server, companyScope);
  registerDocumentTools(server, companyScope);
  registerExpenseReconciliationPrompt(server);
  client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const jsonBlock = { type: "text", text: expect.any(String) };
const anySummary = expect.any(String);

async function callTool(...args: Parameters<Client["callTool"]>) {
  const result = CallToolResultSchema.parse(await client.callTool(...args));
  return expectJsonToolResult(result, args[0].name === "get_invoice_pdf" && result.structuredContent?.state === "ready" ? 3 : 2);
}

function companyReply(company: typeof sandbox | typeof production, limit: string, remaining: string) {
  return Response.json(company, {
    headers: { "RateLimit-Limit": limit, "RateLimit-Remaining": remaining, "X-Unrelated": "ignored" },
  });
}

test("объявляет инструменты с аннотациями и схемами входа", async () => {
  const { tools } = await client.listTools();
  const readToolNames = ["list_companies", "get_company", "find_party", "get_party", "list_documents", "get_document"];
  const expectedNames = [...readToolNames, "get_invoice_pdf"];
  expect(tools).toHaveLength(expectedNames.length);
  expect(tools.map(({ name }) => name).sort()).toEqual(expectedNames.sort());
  const tool = (name: string) => tools.find((entry) => entry.name === name);
  for (const name of readToolNames) {
    expect(tool(name)?.annotations).toEqual({ readOnlyHint: true, openWorldHint: name !== "list_companies" });
  }
  expect(tool("list_companies")?.inputSchema).toMatchObject({ type: "object", properties: {} });
  const companyInput = tool("get_company")?.inputSchema;
  expect(companyInput).toMatchObject({ type: "object", properties: { profile: { type: "string" } } });
  expect(companyInput?.required ?? []).toEqual([]);
  for (const name of ["find_party", "get_party"]) {
    expect(tool(name)?.inputSchema).toMatchObject({
      properties: { kind: { enum: ["provider", "customer"] } },
    });
  }
  expect(tool("list_documents")?.inputSchema).toMatchObject({
    required: ["kind"],
    properties: {
      kind: { enum: ["expense", "invoice", "income"] },
      order: { default: "asc" }, all: { default: true }, offset: { default: 0 },
      maxItems: { type: "integer", default: 1000 }, profile: { type: "string" },
    },
  });
  expect(tool("get_document")?.inputSchema).toMatchObject({
    required: ["kind", "id"], properties: { kind: { enum: ["expense", "invoice", "income"] } },
  });
  expect(tool("get_invoice_pdf")).toMatchObject({
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { required: ["id"], properties: { id: { type: "string" }, profile: { type: "string" } } },
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("get_invoice_pdf сохраняет PDF и возвращает ссылку и метаданные с контекстом компании", async () => {
  const pdf = "%PDF-1.7\n%%EOF";
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(new Response(pdf, {
    headers: { "Content-Type": "application/pdf", "Content-Disposition": 'inline; filename="../unexpected.pdf"' },
  }));
  const path = join(dir, "sandbox", "sandbox", "invoice-demo.pdf");
  const result = await callTool({ name: "get_invoice_pdf", arguments: { id: "demo", profile: "sandbox" } });
  expect(result).toEqual({
    content: [
      { type: "text", text: "PDF счёта сохранён локально." }, jsonBlock,
      { type: "resource_link", uri: pathToFileURL(path).href, name: "invoice-demo.pdf", mimeType: "application/pdf" },
    ],
    structuredContent: { context: sandboxContext, state: "ready", id: "demo", path, mime: "application/pdf", sizeBytes: pdf.length, summary: anySummary },
  });
  expect(readFileSync(path, "utf8")).toBe(pdf);
  expect(fetchMock).toHaveBeenLastCalledWith("https://api-sandbox.tukonta.com/v1/invoices/demo/pdf", expect.objectContaining({
    method: "GET", headers: { "X-API-KEY": sandboxKey, Accept: "application/pdf" }, redirect: "manual",
  }));
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test.each([409, 404])("get_invoice_pdf при HTTP %i предлагает повторить позже и сохраняет контекст", async (status) => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({ message: sandboxKey }, { status }));
  if (status === 404) fetchMock.mockResolvedValueOnce(Response.json(liveInvoiceDetail));
  const result = await callTool({ name: "get_invoice_pdf", arguments: { id: liveInvoiceDetail.id } });
  expect(result.structuredContent).toEqual({
    context: sandboxContext, id: liveInvoiceDetail.id, state: status === 409 ? "ticketbai_pending" : "pdf_not_ready",
    summary: anySummary,
  });
  expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("Повторите позже") });
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test("get_invoice_pdf объясняет отказ в доступе и сохраняет техническую причину в данных", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(new Response(null, { status: 403 }));
  const result = await callTool({ name: "get_invoice_pdf", arguments: { id: "demo" } });
  expect(result.content[0]).toEqual({ type: "text", text: "Ключ API не даёт доступа к этому счёту." });
  expect(result.structuredContent).toEqual({
    context: sandboxContext, state: "unknown_error", reason: "access_denied", httpStatus: 403, error: { code: "access_denied", status: 403 }, id: "demo", summary: anySummary,
  });
});

test("get_invoice_pdf скрывает ключ в ID и не передаёт этот ID в Tukonta", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox));
  const result = await callTool({ name: "get_invoice_pdf", arguments: { id: sandboxKey } });
  expect(result.structuredContent).toEqual({ context: sandboxContext, state: "unknown_error", reason: "invalid_id", error: { code: "invalid_id" }, id: null, summary: anySummary });
  expect(result.content[0]).toEqual({ type: "text", text: "Некорректный ID счёта. Возьмите ID из списка документов." });
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("get_invoice_pdf не возвращает имя профиля, содержащее ключ", async () => {
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    default: sandboxKey,
    companies: { [sandboxKey]: { env: "sandbox", keyEnv: "TEST_SANDBOX_KEY", expectedCompanyId: 101 } },
  }));
  const result = await callTool({ name: "get_invoice_pdf", arguments: { id: "demo" } });
  expect(result).toMatchObject({ isError: true, structuredContent: { context: { profile: null } } });
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("отмена get_invoice_pdf прерывает запрос PDF после проверки компании", async () => {
  const aborted = vi.fn();
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockImplementationOnce((_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted();
        reject(new Error("fetch aborted"));
      }, { once: true });
    }));
  const controller = new AbortController();
  const pending = callTool({ name: "get_invoice_pdf", arguments: { id: "demo" } }, undefined, {
    signal: controller.signal,
  });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  controller.abort();
  await expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(aborted).toHaveBeenCalledTimes(1));
});

test("поиск клиентов без withSurcharge читает список без карточек", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json(liveCustomerList));
  const result = await callTool({ name: "find_party", arguments: { kind: "customer", limit: 20 } });
  expect(result.structuredContent).toMatchObject({ context: sandboxContext, returned: 3 });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(result.structuredContent?.items).toEqual(liveCustomerList.data.map(({ id, ...item }) =>
    expect.objectContaining({ id, business_name: item.business_name })));
  expect(JSON.stringify(result.structuredContent)).not.toContain("has_surcharge");
  expect(result.content[0]).not.toMatchObject({ text: expect.stringContaining("не показала режим") });
});

test("клиентский список и карточка принимают обезличенные ответы Sandbox", async () => {
  const details = { ...liveCustomerDetail, has_surcharge: false, personal_comment: "Тестовый комментарий" };
  const listed = liveCustomerList.data.find(({ id }) => id === details.id) ?? liveCustomerList.data[0];
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({
      ...liveCustomerList, data: liveCustomerList.data.map((item) => item.id === listed.id
        ? { ...item, personal_comment: details.personal_comment } : item),
    }));
  for (const { id } of liveCustomerList.data) {
    fetchMock.mockResolvedValueOnce(id === listed.id ? Response.json({ ...details, id }) : new Response(null, { status: 404 }));
  }
  fetchMock.mockResolvedValueOnce(Response.json(details));
  const list = await callTool({ name: "find_party", arguments: { kind: "customer", limit: 5, withSurcharge: true } });
  expect(list.structuredContent).toMatchObject({ context: sandboxContext, complete: true, returned: 3 });
  expect(list.structuredContent).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({
      id: listed.id, has_surcharge: false, personal_comment: details.personal_comment,
    })]),
  });
  const detail = await callTool({ name: "get_party", arguments: { kind: "customer", id: liveCustomerDetail.id } });
  expect(detail.structuredContent).toEqual({ context: sandboxContext, customer: details, summary: anySummary });
  expect(detail.content[0]).toMatchObject({ text: expect.stringContaining("Внутренний комментарий — «Тестовый комментарий»") });
});

test("схемы счетов принимают живые ответы, статусы вычисляются по transactions.charged", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json(liveInvoiceList))
    .mockResolvedValueOnce(Response.json(liveInvoiceDetail));
  const list = await listDocuments({ kind: "invoice", limit: 5 });
  expect(list.structuredContent).toMatchObject({
    context: sandboxContext, complete: true, unparsed: [],
    items: [
      { invoice_number: expect.any(Number), serie: expect.any(String), issued: true, payment_status: "pending" },
      { invoice_number: expect.any(Number), serie: expect.any(String), issued: true, payment_status: "paid" },
    ],
  });
  const detail = await callTool({
    name: "get_document", arguments: { kind: "invoice", id: liveInvoiceDetail.id },
  });
  expect(detail.structuredContent).toEqual({
    context: sandboxContext, document: liveInvoiceDetail, payment: { paidCents: 0, remainingCents: 1000 }, summary: anySummary,
  });
});

test("схема списка доходов принимает пустую страницу Sandbox", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(liveIncomeList));
  const list = await listDocuments({ kind: "income", limit: 5 });
  expect(list.structuredContent).toMatchObject({
    context: sandboxContext, items: [], complete: true, unparsed: [], total: 0, stopReason: "end",
  });
});

test("prompts/list объявляет период и необязательный профиль для сверки расходов", async () => {
  await expect(client.listPrompts()).resolves.toMatchObject({
    prompts: [{
      name: "reconcile_expenses",
      arguments: [{ name: "from", required: true }, { name: "to", required: true }, { name: "profile", required: false }],
    }],
  });
});

test.each([undefined, "sandbox"])("prompts/get передаёт период и профиль %s и описывает сверку", async (profile) => {
  const dates = { from: "2026-01-01", to: "2026-02-28" };
  const result = await client.getPrompt({ name: "reconcile_expenses", arguments: { ...dates, ...(profile && { profile }) } });
  expect(result.messages).toEqual([{ role: "user", content: { type: "text", text: expect.any(String) } }]);
  const { content } = result.messages[0];
  if (content.type !== "text") throw new Error("Ожидался текст сценария сверки");
  for (const fragment of [
    `list_documents parameters: ${JSON.stringify({ kind: "expense", ...dates, profile, all: true, offset: 0 })}`,
    'nextOffset and the same parameters until stopReason is "end"', "no entries in unparsed",
    "mark the missing-from-Tukonta check incomplete", "supplier document number", "supplier NIF",
    "Dates must match exactly", "Compare amounts to the cent", "Show Tukonta IDs",
    "tables for matches", "possible duplicates", "documents only in the user's list", "documents only in Tukonta",
  ]) expect(content.text).toContain(fragment);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("prompts/get отклоняет дату вне формата yyyy-MM-dd", async () => {
  await expect(client.getPrompt({ name: "reconcile_expenses", arguments: { from: "01.01.2026", to: "2026-02-28" } }))
    .rejects.toThrow();
});

test("prompts/get отклоняет API-ключ в имени профиля без его возврата", async () => {
  const pending = client.getPrompt({
    name: "reconcile_expenses", arguments: { from: "2026-01-01", to: "2026-02-28", profile: sandboxKey },
  });
  await expect(pending).rejects.toThrow("Укажите имя профиля.");
  await expect(pending).rejects.not.toThrow(sandboxKey);
});

test("get_company возвращает свежие реквизиты и лимиты при каждом явном вызове", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fetchedAt = "2026-01-15T10:00:00.000Z";
  vi.setSystemTime(new Date(fetchedAt));
  fetchMock.mockResolvedValueOnce(companyReply(sandbox, "300", "299"));
  const result = await callTool({ name: "get_company" });
  expect(result).toEqual({
    content: [{ type: "text", text: "Компания «Sandbox SL» (sandbox), ID «101», NIF «B00000101»." }, jsonBlock],
    structuredContent: { ...sandboxResponse, fetchedAt, summary: anySummary },
  });
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://api-sandbox.tukonta.com/v1/company/", {
    method: "GET", headers: { "X-API-KEY": sandboxKey, Accept: "application/json" },
    redirect: "manual", signal: expect.any(AbortSignal),
  });
  const list = await callTool({ name: "list_companies" });
  expect(list.content[0]).toEqual({
    type: "text", text: expect.stringMatching(/^PRODUCTION — .*По умолчанию — sandbox \(sandbox\)/),
  });
  expect(list.structuredContent).toMatchObject({
    context: sandboxContext,
    defaultProfile: "sandbox",
    profiles: [
      { name: "sandbox", env: "sandbox", hasExpectedCompanyId: true, binding: { status: "verified" } },
      { name: "production", env: "production", hasExpectedCompanyId: true, binding: { status: "not_checked" } },
      { name: "unbound", env: "sandbox", hasExpectedCompanyId: false, binding: { status: "not_checked" } },
    ],
  });
  expect(JSON.stringify(list)).not.toMatch(/TEST_(SANDBOX|PRODUCTION)_KEY|tuk_(test_)?fake_/);
  const updatedAt = "2026-01-15T10:10:00.000Z";
  vi.setSystemTime(new Date(updatedAt));
  fetchMock.mockResolvedValueOnce(companyReply({ ...sandbox, business_name: "New company name", series: ["B"] }, "300", "298"));
  expect((await callTool({ name: "get_company" })).structuredContent).toMatchObject({
    context: { ...sandboxContext, companyName: "New company name" },
    company: { series: ["B"] }, fetchedAt: updatedAt, rateLimits: { "ratelimit-remaining": "298" },
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("get_company перечисляет виды деятельности и переводит режимы НДС в тексте", async () => {
  const regimes = [
    ["general", "общий режим"], ["simplified", "упрощённый"], ["surcharge", "надбавка к НДС (recargo de equivalencia)"],
    ["agriculture", "сельхоз режим"], ["exempt", "освобождён от НДС"],
  ];
  const activities = regimes.map(([vat_regime], index) => ({
    epigraph: String(index + 1), name: `Actividad ${index + 1}`, vat_regime, default: index === 0,
  }));
  const series = [{ name: "2026", default: true }, { name: "RECTIF", default: false }];
  const company = { ...sandbox, activities, series };
  fetchMock.mockResolvedValueOnce(Response.json(company));
  const result = await client.callTool({ name: "get_company" });
  expect(result.structuredContent).toMatchObject({ company });
  const card = JSON.stringify(result.content);
  expect(card).toContain("«Actividad 1» («1»), основной вид деятельности");
  expect(card).toContain("Серии счетов — «2026» (по умолчанию), «RECTIF».");
  for (const [, label] of regimes) expect(card).toContain(`Режим НДС — ${label}`);
});

test("параллельные вызовы для двух профилей изолируют ключи, ответы, контекст и лимиты", async () => {
  const pending = new Map<string, (response: Response) => void>();
  fetchMock.mockImplementation((url) => new Promise((resolve) => pending.set(String(url), resolve)));

  const sandboxCall = callTool({ name: "get_company", arguments: { profile: "sandbox" } });
  const productionCall = callTool({ name: "get_company", arguments: { profile: "production" } });
  const calls = Promise.all([sandboxCall, productionCall]);
  const sandboxUrl = "https://api-sandbox.tukonta.com/v1/company/";
  const productionUrl = "https://api.tukonta.com/v1/company/";
  await vi.waitFor(() => expect(pending.size).toBe(2));
  expect(fetchMock).toHaveBeenCalledWith(sandboxUrl, expect.objectContaining({
    headers: expect.objectContaining({ "X-API-KEY": sandboxKey }),
  }));
  expect(fetchMock).toHaveBeenCalledWith(productionUrl, expect.objectContaining({
    headers: expect.objectContaining({ "X-API-KEY": productionKey }),
  }));

  pending.get(productionUrl)!(companyReply(production, "600", "599"));
  await productionCall;
  pending.get(sandboxUrl)!(companyReply(sandbox, "300", "299"));
  const [sandboxResult, productionResult] = await calls;
  expect(productionResult.content[0]).toEqual({ type: "text", text: expect.stringMatching(/^PRODUCTION — Компания /) });

  expect(sandboxResult.structuredContent).toEqual({ ...sandboxResponse, fetchedAt: expect.any(String), summary: anySummary });
  expect(productionResult.structuredContent).toEqual({
    context: {
      profile: "production", env: "production", companyId: "202", companyName: production.business_name, nif: production.cif,
    },
    company: production,
    rateLimits: { "ratelimit-limit": "600", "ratelimit-remaining": "599" },
    fetchedAt: expect.any(String),
    summary: anySummary,
  });
});

test("остальные инструменты чтения помечают ответ о рабочей компании как PRODUCTION", async () => {
  const cases = [
    { name: "find_party", args: { kind: "provider" }, reply: Response.json(providerList) },
    { name: "get_party", args: { kind: "provider", id: providerDetail.id }, reply: Response.json(providerDetail) },
    { name: "list_documents", args: { kind: "expense", from: "2026-01-01", to: "2026-01-31" }, reply: Response.json(expenseList) },
    { name: "get_document", args: { kind: "expense", id: expenseDetail.id }, reply: Response.json(expenseDetail) },
    { name: "get_invoice_pdf", args: { id: "demo" }, reply: new Response("%PDF-1.7\n%%EOF", {
      headers: { "Content-Type": "application/pdf" },
    }) },
  ];
  fetchMock.mockResolvedValueOnce(Response.json(production));
  for (const { name, args, reply } of cases) {
    fetchMock.mockResolvedValueOnce(reply);
    const result = await callTool({ name, arguments: { ...args, profile: "production" } });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]).toEqual({ type: "text", text: expect.stringMatching(/^PRODUCTION — /) });
    expect(result.structuredContent).toMatchObject({
      context: {
        profile: "production", env: "production", companyId: "202", companyName: production.business_name, nif: production.cif,
      },
    });
  }
});

test("ошибка ключа рабочего профиля начинается с PRODUCTION", async () => {
  vi.stubEnv("TEST_PRODUCTION_KEY", sandboxKey);
  const result = await callTool({ name: "get_company", arguments: { profile: "production" } });
  expect(result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringMatching(/^PRODUCTION — Префикс API-ключа/) }, jsonBlock],
    structuredContent: { context: { profile: "production", env: "production", companyId: null, companyName: null, nif: null } },
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([
  { profile: "sandbox", message: "Компания Tukonta не совпадает с компанией, указанной для этого подключения", code: "company_mismatch", requests: 1 },
  { profile: "unbound", message: "задайте expectedCompanyId", code: "missing_company_id", requests: 0 },
])("возвращает ошибку привязки для $profile и сохраняет её для list_companies", async ({ profile, message, code, requests }) => {
  fetchMock.mockResolvedValueOnce(Response.json(production));
  const result = await callTool({ name: "get_company", arguments: { profile } });
  expect(result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringContaining(message) }, jsonBlock],
    structuredContent: { context: { profile, env: "sandbox", companyId: null, companyName: null, nif: null } },
  });
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
  const list = await callTool({ name: "list_companies" });
  expect(list.structuredContent).toMatchObject({
    profiles: expect.arrayContaining([
      expect.objectContaining({ name: profile, binding: { status: "error", code } }),
    ]),
  });
  expect(list.structuredContent?.summary).toContain(message);
  expect(fetchMock).toHaveBeenCalledTimes(requests);
});

test("ключ из дополнительного поля ответа Tukonta не проходит в MCP", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...sandbox, extra: { credential: sandboxKey } }));
  const result = await callTool({ name: "get_company" });
  expect(result).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringContaining("некорректные данные компании") }, jsonBlock],
  });
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test.each(["en", "ru", "es", "eu"])("скрывает ключ другого профиля в сводке и данных (%s)", async (language) => {
  const redaction = "[redacted]";
  vi.stubEnv("TUKONTA_MCP_LANG", language);
  fetchMock.mockResolvedValueOnce(Response.json({
    ...sandbox, business_name: "Sandbox SL " + productionKey, extra: { credential: productionKey },
  }));
  const result = await callTool({ name: "get_company" });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining(`Sandbox SL ${redaction}`) });
  expect(result.structuredContent).toMatchObject({
    context: { companyName: `Sandbox SL ${redaction}` },
    company: { business_name: `Sandbox SL ${redaction}`, extra: { credential: redaction } },
  });
  if (language === "en") expect(JSON.stringify(result.structuredContent)).not.toMatch(/\p{Script=Cyrillic}/u);
});

test("list_companies показывает ошибку отсутствующего ключа без имён переменных с ключами", async () => {
  vi.stubEnv("TEST_SANDBOX_KEY", undefined);
  expect((await callTool({ name: "get_company" })).isError).toBe(true);

  const list = await callTool({ name: "list_companies" });
  expect(list.structuredContent).toMatchObject({
    profiles: expect.arrayContaining([
      expect.objectContaining({ name: "sandbox", binding: {
        status: "error", code: "missing_key",
      } }),
    ]),
  });
  expect(list.structuredContent?.summary).toContain("отсутствует API-ключ");
  expect(JSON.stringify(list)).not.toMatch(/TEST_(SANDBOX|PRODUCTION)_KEY|TUKONTA_API_KEY/);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("отмена MCP-вызова прерывает fetch", async () => {
  const aborted = vi.fn();
  fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      aborted();
      reject(new Error("fetch aborted"));
    }, { once: true });
  }));
  const controller = new AbortController();
  const pending = callTool({ name: "get_company" }, undefined, { signal: controller.signal });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  controller.abort();
  await expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(aborted).toHaveBeenCalledTimes(1));
});

test("переопределённый срок вызова прерывает запрос раньше HTTP-тайм-аута", async () => {
  vi.useFakeTimers();
  vi.stubEnv("TUKONTA_MCP_TOOL_DEADLINE_MS", "100");
  const started = Date.now();
  const aborted = vi.fn();
  fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      aborted();
      reject(new Error("fetch aborted"));
    }, { once: true });
  }));
  const pending = callTool({ name: "get_company" }, undefined, { timeout: 1_000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  // Таймер может сработать до того, как Date.now() достигнет дедлайна.
  vi.setSystemTime(started - 1);
  await vi.advanceTimersByTimeAsync(100);
  const result = await pending;
  expect(result).toMatchObject({
    isError: true, content: [{ type: "text", text: "Истёк общий срок вызова Tukonta." }, jsonBlock],
  });
  expect(aborted).toHaveBeenCalledTimes(1);
});

test.each(["B-12.345.678", "es b12345678"])("find_party ищет %s и помечает точный NIF на одной странице", async (query) => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(providerList));
  const result = await callTool({ name: "find_party", arguments: { kind: "provider", query, limit: 2 } });
  expect(result).toEqual({
    content: [{ type: "text", text: "Найдено поставщиков: 3. На странице: 2. На странице есть точное совпадение NIF. Следующая страница начинается с offset 2." }, jsonBlock],
    structuredContent: {
      context: sandboxContext,
      summary: anySummary,
      items: [
        {
          id: providerDetail.id, cif: providerDetail.cif, business_name: providerDetail.business_name,
          trade_name: providerDetail.trade_name, email: providerDetail.email, town: providerDetail.town, nifMatch: "exact",
          total_expenses: 4, draft_expenses: 1, issued_expenses: 2, locked_expenses: 1,
        },
        {
          id: "provider-demo-2", cif: "X1234567L", business_name: "Persona de Prueba",
          total_expenses: 0, draft_expenses: 0, issued_expenses: 0, locked_expenses: 0,
          trade_name: "Suministros de Prueba Norte", name: "Persona", surname_1: "de Prueba", town: "Bilbao", nifMatch: "none",
          personal_comment: "Referencia de prueba B12345678",
        },
      ],
      returned: 2, total: 3, nextOffset: 2, complete: false, stopReason: "max_items",
      query: { profile: "sandbox", kind: "provider", query, order: "desc", limit: 2, total: 3 },
    },
  });
  const params = new URLSearchParams({ filter: query, offset: "0", limit: "2", order: "desc" });
  expect(fetchMock).toHaveBeenLastCalledWith(`https://api-sandbox.tukonta.com/v1/providers/?${params}`,
    expect.objectContaining({ method: "GET", headers: expect.objectContaining({ "X-API-KEY": sandboxKey }) }));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test.each(["customer", "provider"])("find_party сохраняет фильтр по адресу или контакту на всех страницах для %s", async (kind) => {
  const filter = "Calle Mayor";
  const sorting = { order: "asc", ...(kind === "provider" && { sortBy: "town" }) };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({
      data: [{ id: "first" }], pagination: { offset: 0, limit: 1, total: 2, count: 1, hasMore: true },
    })).mockResolvedValueOnce(Response.json({
      data: [{ id: "last" }], pagination: { offset: 1, limit: 1, total: 2, count: 1, hasMore: false },
    }));
  const find = (offset: number) => callTool({ name: "find_party", arguments: { kind, query: filter, limit: 1, offset, ...sorting } });
  const first = await find(0);
  expect(first.structuredContent).toMatchObject({ nextOffset: 1, complete: false, stopReason: "max_items", query: sorting });
  expect(first.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(`Сортировка — ${sorting.sortBy ?? "по полю Tukonta"}, asc.`) });
  const continuation = first.structuredContent!;
  expect(continuation.query).toEqual({ profile: "sandbox", kind, query: filter, limit: 1, total: 2, ...sorting });
  const last = await callTool({
    name: "find_party", arguments: { ...continuation.query as object, offset: continuation.nextOffset },
  });
  expect(last.structuredContent).toMatchObject({
    nextOffset: null, complete: false, stopReason: "end", items: [{ id: "last" }],
    query: first.structuredContent?.query,
  });
  const urls = fetchMock.mock.calls.slice(1).map(([url]) => new URL(String(url)));
  expect(urls.map(({ pathname, searchParams }) => [pathname, searchParams.get("filter"), searchParams.get("offset")]))
    .toEqual([[`/v1/${kind}s/`, filter, "0"], [`/v1/${kind}s/`, filter, "1"]]);
  for (const { searchParams } of urls) {
    expect(searchParams.get("order")).toBe("asc");
    expect(searchParams.get("sortBy")).toBe(sorting.sortBy ?? null);
  }
});

test.each([
  { kind: "provider", order: "ascending" },
  { kind: "provider", sortBy: "name" },
  { kind: "customer", sortBy: "town" },
])("find_party отклоняет недопустимую сортировку до сетевого запроса: %j", async (args) => {
  const result = await callTool({ name: "find_party", arguments: args });
  expect(result.isError).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("find_party locales are evaluated when the request is validated", async () => {
  const { translate } = await import("../src/i18n/index.js");
  for (const language of ["es", "eu"] as const) {
    vi.stubEnv("TUKONTA_MCP_LANG", language);
    const result = await callTool({ name: "find_party", arguments: { kind: "customer", sortBy: "town" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(translate(language, "parties.sortbyAvailableOnlySuppliers"));
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

test("поиск по названию не помечает NIF, а последняя страница с offset > 0 остаётся неполной", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json({
    data: [providerList.data[1]], pagination: { offset: 2, limit: 20, count: 1, total: 3, hasMore: false },
  }));
  const query = "Suministros de Prueba";
  const result = await callTool({ name: "find_party", arguments: { kind: "provider", query, offset: 2 } });
  expect(result.structuredContent).toMatchObject({
    complete: false, stopReason: "end", nextOffset: null, returned: 1, total: 3,
    items: [{ id: "provider-demo-2", trade_name: "Suministros de Prueba Norte" }],
  });
  expect(result.structuredContent).not.toMatchObject({ items: [{ nifMatch: expect.anything() }] });
  expect(fetchMock).toHaveBeenLastCalledWith(
    "https://api-sandbox.tukonta.com/v1/providers/?filter=Suministros+de+Prueba&offset=2&limit=20&order=desc", expect.anything(),
  );
});

test("пустой поиск с offset = 0 возвращает полную выборку", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json({
    data: [], pagination: { offset: 0, limit: 20, count: 0, total: 0, hasMore: false },
  }));
  const result = await callTool({ name: "find_party", arguments: { kind: "provider" } });
  expect(result.structuredContent).toEqual({
    context: sandboxContext, items: [], complete: true, stopReason: "end", nextOffset: null, returned: 0, total: 0,
    query: { profile: "sandbox", kind: "provider", order: "desc", limit: 20, total: 0 }, summary: anySummary,
  });
  expect(fetchMock).toHaveBeenLastCalledWith("https://api-sandbox.tukonta.com/v1/providers/?offset=0&limit=20&order=desc", expect.anything());
});

test.each(["", "a/b", "a?b", "a#b", ".."])("get_party отклоняет неверный ID %j до HTTP-запроса", async (id) => {
  const result = await callTool({ name: "get_party", arguments: { kind: "provider", id } });
  expect(result.isError).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([
  { kind: "provider", label: "Поставщик" },
  { kind: "customer", label: "Клиент" },
])("get_party возвращает ошибку 404 для $kind в контексте компании, скрывая тело ответа", async ({ kind, label }) => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({ error: true, message: sandboxKey }, { status: 404 }));
  const result = await callTool({ name: "get_party", arguments: { kind, id: "missing-id" } });
  expect(result).toEqual({
    isError: true,
    content: [{ type: "text", text: `${label} не найден в этой компании Tukonta.` }, jsonBlock],
    structuredContent: { context: sandboxContext, error: { code: "not_found", status: 404 }, summary: anySummary },
  });
});

test.each(["provider", "customer"])("get_party для %s блокирует ключ в карточке, а find_party — в запросе", async (kind) => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({ ...providerDetail, extra: { credential: sandboxKey } }));
  const detail = await callTool({ name: "get_party", arguments: { kind, id: providerDetail.id } });
  const list = await callTool({ name: "find_party", arguments: { kind, query: sandboxKey } });
  expect(detail.isError).toBe(true);
  expect(list.isError).toBe(true);
  expect(JSON.stringify([detail, list])).not.toContain(sandboxKey);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("параллельные поиск поставщиков и карточка клиента сохраняют привязку к своим профилям", async () => {
  const pending = new Map<string, (response: Response) => void>();
  fetchMock.mockImplementation((url) => {
    const requestUrl = new URL(String(url));
    if (requestUrl.pathname === "/v1/company/") {
      return Promise.resolve(Response.json(requestUrl.host === "api.tukonta.com" ? production : sandbox));
    }
    return new Promise((resolve) => pending.set(requestUrl.host, resolve));
  });
  const sandboxCall = callTool({ name: "find_party", arguments: { kind: "provider", limit: 2 } });
  const productionCall = callTool({ name: "get_party", arguments: { kind: "customer", id: customer.id, profile: "production" } });
  const calls = Promise.all([sandboxCall, productionCall]);
  await vi.waitFor(() => expect(pending.size).toBe(2));

  const detail = { ...customer, address: "Dirección de prueba", has_surcharge: false, extra: "campo adicional" };
  pending.get("api.tukonta.com")!(Response.json(detail));
  await productionCall;
  pending.get("api-sandbox.tukonta.com")!(Response.json(providerList));
  const [list, card] = await calls;
  expect(list.structuredContent).toMatchObject({ context: sandboxContext, items: [{ id: providerDetail.id }, { id: "provider-demo-2" }] });
  expect(card.structuredContent).toEqual({
    context: {
      profile: "production", env: "production", companyId: "202", companyName: production.business_name, nif: production.cif,
    },
    customer: detail,
    summary: anySummary,
  });
  expect(fetchMock).toHaveBeenCalledWith("https://api-sandbox.tukonta.com/v1/providers/?offset=0&limit=2&order=desc",
    expect.objectContaining({ method: "GET", headers: expect.objectContaining({ "X-API-KEY": sandboxKey }) }));
  expect(fetchMock).toHaveBeenCalledWith(`https://api.tukonta.com/v1/customers/${customer.id}`,
    expect.objectContaining({ method: "GET", headers: expect.objectContaining({ "X-API-KEY": productionKey }) }));
  expect(JSON.stringify([list, card])).not.toMatch(/tuk_(test_)?fake_/);
  expect((await callTool({ name: "list_companies" })).structuredContent).toMatchObject({
    profiles: [
      { name: "sandbox", binding: { status: "verified" } },
      { name: "production", binding: { status: "verified" } },
      { name: "unbound", binding: { status: "not_checked" } },
    ],
  });
});

test.each([
  { fields: { trade_name: null, business_name: "Razón social" }, label: "Razón social" },
  { fields: { trade_name: "", business_name: " ", name: "Persona", surname_1: "de Prueba" }, label: "Persona de Prueba" },
  { fields: { trade_name: null, address: null, postal_code: null, region: null, country_code: null }, label: "provider-null" },
])("get_party принимает необязательные поля и выводит $label", async ({ fields, label }) => {
  const provider = { id: "provider-null", email: null, town: null, ...fields };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(provider));
  const result = await callTool({ name: "get_party", arguments: { kind: "provider", id: provider.id } });
  expect(result.content[0]).toEqual({ type: "text", text: `Поставщик «${label}».` });
  expect(result.structuredContent).toEqual({ context: sandboxContext, provider, summary: anySummary });
});

test("find_party принимает поставщика без NIF и города при поиске по NIF", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json({
    data: [{ id: "provider-null", trade_name: null, email: null }],
    pagination: { offset: 0, limit: 20, count: 1, total: 1, hasMore: false },
  }));
  const result = await callTool({ name: "find_party", arguments: { kind: "provider", query: "B12345678" } });
  expect(result.structuredContent).toMatchObject({
    items: [{ id: "provider-null", nifMatch: "none", trade_name: null, email: null }], complete: true,
  });
});

test("find_party ищет клиентов с filter и отмечает точное совпадение нормализованного NIF", async () => {
  const filter = "es b-12.345.678";
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json({
    data: [{ ...customer, full_address: "Dirección de prueba" }, { id: "customer-demo-2", cif: "X1234567L" }],
    pagination: { offset: 2, limit: 2, count: 2, total: 4, hasMore: false },
  })).mockImplementation(async () => new Response(null, { status: 404 }));

  const result = await callTool({ name: "find_party", arguments: { kind: "customer", query: filter, offset: 2, limit: 2 } });
  expect(result.structuredContent).toEqual({
    context: sandboxContext,
    items: [{ ...customer, nifMatch: "exact" }, { id: "customer-demo-2", cif: "X1234567L", nifMatch: "none" }],
    complete: false, returned: 2, total: 4, nextOffset: null, stopReason: "end", query: { profile: "sandbox", kind: "customer", query: filter, order: "desc", limit: 2, total: 4 },
    summary: anySummary,
  });
  const params = new URLSearchParams({ filter, offset: "2", limit: "2", order: "desc" });
  expect(fetchMock).toHaveBeenCalledWith(`https://api-sandbox.tukonta.com/v1/customers/?${params}`,
    expect.objectContaining({ method: "GET", headers: expect.objectContaining({ "X-API-KEY": sandboxKey }) }));
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

const expenseQuery = { kind: "expense", from: "2026-01-01", to: "2026-02-28" };

function listDocuments(options: Record<string, unknown> = {}) {
  return callTool({ name: "list_documents", arguments: { ...expenseQuery, ...options } });
}

function expensePage(offset: number, limit: number, total: number) {
  const count = Math.min(limit, total - offset);
  return Response.json({
    data: Array.from({ length: count }, (_, index) => {
      const position = offset + index;
      return position === 1000
        ? { id: "1000", date: "2026-01-31", expense_number: "TARGET", total_amount: 1 }
        : { id: position.toString(36), date: "2026-01-31", total_amount: 1 };
    }),
    pagination: { offset, limit, count, total, hasMore: offset + count < total },
  });
}

test.each([
  { from: "01/01/2026" }, { to: "2026-02-30" }, { from: "2026-03-01" },
  { kind: "unknown" }, { extra: true },
  { number: " " }, { minTotal: 101, maxTotal: 100 }, { paymentStatus: "unpaid" },
  { kind: "invoice", partyNif: "B12345678" }, { kind: "income", status: "draft" },
  { kind: "invoice", partyId: "party-1", partyName: "Tienda" },
])("list_documents отклоняет неверные аргументы %j до HTTP-запроса", async (options) => {
  expect((await listDocuments(options)).isError).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([{ from: "2026-01-01" }, { to: "2026-02-28" }])("list_documents отклоняет одну дату %j без HTTP", async (args) => {
  const result = await callTool({ name: "list_documents", arguments: { kind: "invoice", ...args } });
  expect(result.isError).toBe(true);
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Укажите обе даты или ни одной") });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("list_documents передаёт номер без дат и учитывает maxItems", async () => {
  const number = "12/2026";
  const item = { id: "invoice-12", date: "2026-01-31", invoice_number: 12, total_amount: 150 };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(salesPage(0, 1, 2, item));
  const result = await callTool({ name: "list_documents", arguments: { kind: "invoice", number, maxItems: 1 } });
  const url = new URL(String(fetchMock.mock.calls[1][0]));
  expect(url.pathname).toBe("/v1/invoices/");
  expect(url.searchParams.get("filter")).toBe(number);
  expect(url.searchParams.has("minDate")).toBe(false);
  expect(url.searchParams.has("maxDate")).toBe(false);
  expect(result.structuredContent).toMatchObject({ items: [expect.objectContaining({ id: item.id })],
    query: { number }, complete: false, stopReason: "max_items" });
  expect(result.structuredContent?.summary).not.toContain("max_items");
  expect(result.structuredContent?.query).not.toHaveProperty("from");
  expect(result.structuredContent?.query).not.toHaveProperty("to");
});

test.each([
  { kind: "expense", filters: { partyId: "supplier", partyNif: "B12345678", partyName: "Proveedor", status: "issued" },
    params: { provider_id: "supplier", provider_cif: "B12345678", provider: "Proveedor", issued: "true" } },
  { kind: "invoice", filters: { partyId: "customer", status: "draft" }, params: { customer: "customer", issued: "false" } },
  { kind: "invoice", filters: { partyName: "Tienda" }, params: { customer: "Tienda" } },
  { kind: "income", filters: { partyId: "customer", partyName: "Tienda" }, params: { customer_id: "customer", customer: "Tienda" } },
])("list_documents сохраняет фильтры $kind на каждой странице и в query", async ({ kind, filters, params }) => {
  const common = { number: "1/2026", paymentStatus: "pending", minTotal: 100.01, maxTotal: 200, epigraph: "165230" };
  const entry = { id: "first", date: "2026-01-31", total_amount: 150 };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(salesPage(0, 1, 2, entry))
    .mockResolvedValueOnce(salesPage(1, 1, 2, { id: "unparsed" }));
  const result = await listDocuments({ kind, ...filters, ...common, limit: 1 });
  expect(result.structuredContent).toMatchObject({
    query: { profile: "sandbox", ...expenseQuery, kind, ...filters, ...common, order: "asc" },
    complete: false, stopReason: "end", nextOffset: null, returned: 1, total: 2, unparsed: [{ id: "unparsed" }],
  });
  const urls = fetchMock.mock.calls.slice(1).map(([url]) => new URL(String(url)));
  expect(urls).toHaveLength(2);
  for (const [offset, { pathname, searchParams }] of urls.entries()) {
    expect(pathname).toBe(`/v1/${kind}s/`);
    expect(Object.fromEntries(searchParams)).toEqual({
      minDate: expenseQuery.from, maxDate: expenseQuery.to, order: "asc", filter: common.number,
      ...params, payment_status: common.paymentStatus, min: "100.01", max: "200", epigraph: common.epigraph,
      limit: "1", offset: String(offset),
    });
  }
});

test("list_documents возвращает ровно краткую проекцию, принимает null и округляет денежные строки", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(expenseList));
  const result = await listDocuments();
  const { items, ...page } = result.structuredContent!;
  expect(page).toEqual({
    context: sandboxContext, complete: true, returned: 2, total: 2, nextOffset: null, stopReason: "end", unparsed: [],
    query: { profile: "sandbox", ...expenseQuery, order: "asc", all: true, maxItems: 1000, total: 2 }, summary: anySummary,
  });
  expect(items).toEqual([
    {
      id: "expense-demo-1", date: "2026-01-31", expense_number: null, issued: true,
      payment_status: "pending", provider: {
        id: "provider-demo-1", cif: "B00000101", business_name: "Suministros de Prueba SL", trade_name: null,
      },
      total_tax_base: 100, total_vat_quota: 21, total_surcharge_quota: null, total_retention_quota: null,
      total_amount: 121,
    },
    {
      id: "expense-demo-2", date: "2026-02-01", expense_number: "TEST-002", issued: false,
      provider: null, total_amount: expect.any(Number),
    },
  ]);
  expect(JSON.stringify(items)).toContain('"total_amount":-20.13');
  expect(fetchMock).toHaveBeenLastCalledWith(
    "https://api-sandbox.tukonta.com/v1/expenses/?minDate=2026-01-01&maxDate=2026-02-28&order=asc&limit=100&offset=0",
    expect.objectContaining({ method: "GET" }),
  );
});

test("list_documents разбирает обезличенную страницу Sandbox целиком", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(liveExpenseList));
  const result = await listDocuments({ from: "2026-09-01", to: "2026-09-30" });
  expect(result.isError).toBeUndefined();
  const expenses = result.content[1];
  if (expenses?.type !== "text") throw new Error("Ожидался JSON списка расходов");
  expect(JSON.parse(expenses.text)).toMatchObject({
    complete: true, unparsed: [], returned: liveExpenseList.data.length,
    items: liveExpenseList.data.map(({ id, date, expense_number, total_amount, provider }) => ({
      id, date, expense_number, total_amount, provider: { id: provider.id, cif: provider.cif, business_name: provider.business_name },
    })),
  });
  const companies = (await callTool({ name: "list_companies" })).content[1];
  if (companies?.type !== "text") throw new Error("Ожидался JSON списка компаний");
  expect(JSON.parse(companies.text)).toMatchObject({
    context: sandboxContext,
    profiles: expect.arrayContaining([expect.objectContaining({ name: "sandbox", binding: { status: "verified" } })]),
  });
  expect(JSON.stringify(result.structuredContent?.items)).not.toMatch(/"(?:locked|attachments?|hasAttachment)"/);
});

test.each([1, 1000])("all=false делает один запрос даже при hasMore, maxItems=%s", async (maxItems) => {
  const limit = Math.min(100, maxItems);
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(expensePage(0, limit, 150));
  const result = await listDocuments({ all: false, maxItems, from: "2028-02-29", to: "2028-02-29", order: "desc" });
  expect(result.structuredContent).toMatchObject({
    complete: false, returned: limit, total: 150, nextOffset: limit, stopReason: "max_items",
    query: { from: "2028-02-29", to: "2028-02-29", order: "desc" },
  });
  expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("Возвращена одна страница.") });
  expect(JSON.stringify(result.content[0])).not.toContain("max_items");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenLastCalledWith(
    `https://api-sandbox.tukonta.com/v1/expenses/?minDate=2028-02-29&maxDate=2028-02-29&order=desc&limit=${limit}&offset=0`,
    expect.objectContaining({ method: "GET" }),
  );
});

test("расход 1001 доступен в продолжении, которое доходит до end и остаётся частичным", async () => {
  const offsets: number[] = [];
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockImplementation((url) => {
    const request = new URL(String(url));
    const offset = Number(request.searchParams.get("offset"));
    offsets.push(offset);
    return Promise.resolve(expensePage(offset, 100, 1001));
  });
  const first = await listDocuments({ maxItems: 1000 });
  expect(first.structuredContent).toMatchObject({
    complete: false, returned: 1000, total: 1001, nextOffset: 1000, stopReason: "max_items",
  });
  expect(JSON.stringify(first)).not.toContain("TARGET");
  expect(first.content[0]).toEqual({ type: "text", text: expect.stringContaining("Продолжите с offset = 1000") });
  const tail = await listDocuments({ offset: first.structuredContent!.nextOffset });
  expect(tail.structuredContent).toMatchObject({
    complete: false, returned: 1, total: 1001, nextOffset: null, stopReason: "end",
    query: first.structuredContent!.query, context: first.structuredContent!.context,
    items: [{ id: "1000", expense_number: "TARGET" }],
  });
  expect(offsets).toEqual([0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]);
});

test("list_documents продолжает с позиции Tukonta, учитывая неразобранные строки до и после границы", async () => {
  const valid = [0, 2, 3, 5].map((id) => ({
    id: "expense-" + id, date: "2026-01-31", expense_number: "Ж".repeat(9000), total_amount: 121,
  }));
  const rows = [valid[0], { id: "bad-1" }, valid[1], valid[2], { id: "bad-4" }, valid[3]];
  const offsets: number[] = [];
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockImplementation(async (url) => {
    const params = new URL(String(url)).searchParams;
    const offset = Number(params.get("offset"));
    const limit = Number(params.get("limit"));
    offsets.push(offset);
    const data = rows.slice(offset, offset + limit);
    return Response.json({ data, pagination: {
      offset, limit, count: data.length, total: rows.length, hasMore: offset + data.length < rows.length,
    } });
  });

  const first = await listDocuments({ all: true, limit: 2 });
  expect(first.structuredContent).toMatchObject({
    complete: false, returned: 2, total: 6, nextOffset: 3, stopReason: "size",
    items: valid.slice(0, 2), unparsed: [{ id: "bad-1" }],
  });
  const firstPage = first.structuredContent!;
  expect(firstPage.unparsed).toEqual([{ id: "bad-1", reason: expect.any(String) }]);
  expect(Buffer.byteLength(JSON.stringify(firstPage), "utf8")).toBeLessThanOrEqual(listJsonByteLimit);
  expect(first.content[0]).toMatchObject({ text: expect.stringContaining("Ответ сокращён по объёму. Продолжите с offset = 3.") });
  const tail = await listDocuments({ all: true, limit: 2, offset: firstPage.nextOffset });
  expect(tail.structuredContent).toMatchObject({
    complete: false, returned: 2, total: 6, nextOffset: null, stopReason: "end",
    items: valid.slice(2), unparsed: [{ id: "bad-4" }],
  });
  expect(offsets).toEqual([0, 2, 4, 3, 5]);
});

test.each([0, 1])("find_party проверяет UTF-8 границу 50 000 + %i байт", async (extra) => {
  const rows = [{ id: "first", personal_comment: "" }, { id: "second", personal_comment: "Вторая запись" }];
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockImplementation(async (url) => {
    const params = new URL(String(url)).searchParams;
    const offset = Number(params.get("offset"));
    const limit = Number(params.get("limit"));
    const data = rows.slice(offset);
    return Response.json({ data, pagination: { offset, limit, count: data.length, total: rows.length, hasMore: false } });
  });
  const find = (offset: number) => callTool({ name: "find_party", arguments: { kind: "provider", offset } });
  const raw = await find(0);
  const bytes = listJsonByteLimit + extra - Buffer.byteLength(JSON.stringify(raw.structuredContent), "utf8");
  rows[0].personal_comment = "Ж".repeat(Math.floor(bytes / 2)) + "x".repeat(bytes % 2);

  const first = await find(0);
  if (extra === 0) {
    expect(first.structuredContent).toMatchObject({ complete: true, returned: 2, nextOffset: null, stopReason: "end", items: rows });
    expect(Buffer.byteLength(JSON.stringify(first.structuredContent), "utf8")).toBe(listJsonByteLimit);
  } else {
    expect(first.structuredContent).toMatchObject({
      complete: false, returned: 1, nextOffset: 1, stopReason: "size", items: [rows[0]],
    });
    expect(Buffer.byteLength(JSON.stringify(first.structuredContent), "utf8")).toBeLessThanOrEqual(listJsonByteLimit);
    expect(first.content[0]).toMatchObject({ text: expect.stringContaining("Ответ сокращён по объёму. Продолжите с offset = 1.") });
    expect((await find(Number(first.structuredContent!.nextOffset))).structuredContent).toMatchObject({
      complete: false, returned: 1, nextOffset: null, stopReason: "end", items: [rows[1]],
    });
  }
});

test("список возвращает одну строку больше лимита и продвигает offset", async () => {
  const firstRow = { id: "expense-large", date: "2026-01-31", expense_number: "Ж".repeat(listJsonByteLimit / 2), total_amount: 121 };
  const lastRow = { id: "expense-last", date: "2026-01-31", total_amount: 121 };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({ data: [firstRow, lastRow], pagination: {
      offset: 0, limit: 100, count: 2, total: 2, hasMore: false,
    } }))
    .mockResolvedValueOnce(Response.json({ data: [lastRow], pagination: {
      offset: 1, limit: 100, count: 1, total: 2, hasMore: false,
    } }));
  const first = await listDocuments();
  expect(first.structuredContent).toMatchObject({
    complete: false, returned: 1, total: 2, nextOffset: 1, stopReason: "size", items: [firstRow],
  });
  expect(Buffer.byteLength(JSON.stringify(first.structuredContent), "utf8")).toBeGreaterThan(listJsonByteLimit);
  expect((await listDocuments({ offset: first.structuredContent!.nextOffset })).structuredContent).toMatchObject({
    complete: false, returned: 1, nextOffset: null, stopReason: "end", items: [lastRow],
  });
});

test.each([
  { status: 400, stopReason: "error", retryAfterSec: undefined },
  { status: 429, stopReason: "rate_limited", retryAfterSec: 90 },
])("list_documents сохраняет страницы и offset при HTTP $status", async ({ status, stopReason, retryAfterSec }) => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(expensePage(0, 100, 220))
    .mockResolvedValueOnce(expensePage(100, 100, 220))
    .mockResolvedValueOnce(Response.json({ message: sandboxKey }, {
      status, headers: retryAfterSec === undefined ? {} : { "Retry-After": String(retryAfterSec) },
    }));
  const result = await listDocuments();
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    complete: false, returned: 200, total: 220, nextOffset: 200, stopReason, error: { code: status === 429 ? "rate_limited" : "bad_request", status },
  });
  expect(result.structuredContent!.retryAfterSec).toBe(retryAfterSec);
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test("некорректные расходы не теряют соседние записи и оставляют результат неполным при end", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({
      data: [
        expenseList.data[0],
        { id: "expense-invalid", date: "2026-01-31", total_amount: "private-value" },
        { ...expenseList.data[0], id: "%74" + sandboxKey.slice(1) },
        null,
        expenseList.data[1],
      ],
      pagination: { offset: 0, limit: 100, count: 5, total: 5, hasMore: false },
    }));
  const result = await listDocuments();
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    items: [{ id: "expense-demo-1" }, { id: "expense-demo-2" }],
    complete: false, returned: 2, total: 5, nextOffset: null, stopReason: "end",
  });
  expect(result.structuredContent?.unparsed).toEqual([
    { id: "expense-invalid", reason: expect.any(String) }, { reason: expect.any(String) }, { reason: expect.any(String) },
  ]);
  expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("Не удалось разобрать записей: 3.") });
  expect(JSON.stringify(result)).not.toMatch(/private-value|fake_sandbox_key/);
});

test("unparsed учитывается в maxItems и не сбивает nextOffset для продолжения", async () => {
  const data = [null, ...expenseList.data];
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({
      data,
      pagination: { offset: 0, limit: 100, count: 3, total: 3, hasMore: false },
    }))
    .mockResolvedValueOnce(Response.json({
      data: data.slice(2),
      pagination: { offset: 2, limit: 100, count: 1, total: 3, hasMore: false },
    }));
  const first = await listDocuments({ maxItems: 2 });
  expect(first.structuredContent).toMatchObject({
    items: [{ id: "expense-demo-1" }], unparsed: [{ reason: expect.any(String) }],
    complete: false, returned: 1, total: 3, nextOffset: 2, stopReason: "max_items",
  });
  const tail = await listDocuments({ maxItems: 2, offset: first.structuredContent!.nextOffset });
  expect(tail.structuredContent).toMatchObject({
    items: [{ id: "expense-demo-2" }], unparsed: [], complete: false, returned: 1, nextOffset: null, stopReason: "end",
  });
});

test("get_document сохраняет полную карточку и нормализует суммы строк и vencimientos", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(expenseDetail));
  const result = await callTool({ name: "get_document", arguments: { kind: "expense", id: expenseDetail.id } });
  expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("статья расходов: Otros servicios (629)") });
  expect(JSON.stringify(result.content[0])).not.toMatch(/сч[её]т|\b\d{10}\b/iu);
  expect(result.structuredContent).toEqual({
    context: sandboxContext,
    summary: anySummary,
    document: {
      ...expenseDetail, total_amount: 121, total_tax_base: 100, total_vat_quota: 21,
      expense_lines: [{ ...expenseDetail.expense_lines[0], amount: 100, vat_quota: 21, total_amount: 121 }],
      transactions: [{ ...expenseDetail.transactions[0], amount: 121 }],
    },
  });
});

test("get_document разбирает обезличенную карточку Sandbox с компанией и поставщиком", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(liveExpenseDetail));
  const result = await callTool({ name: "get_document", arguments: { kind: "expense", id: liveExpenseDetail.id } });
  expect(result.isError).toBeUndefined();
  expect(result.content[0]).toEqual({
    type: "text", text: expect.stringContaining("статья расходов не определена по справочнику Tukonta"),
  });
  expect(result.structuredContent).toEqual({ context: sandboxContext, document: liveExpenseDetail, summary: anySummary });
});

test.each([
  { kind: "expense", lines: { expense_lines: [{ expense_type: "6290000001" }, { expense_type: "6290000001" }] },
    code: "6290000001", label: "статья расходов: Material de oficina (629-1)" },
  { kind: "expense", lines: { expense_lines: [{ expense_type: "1" }] },
    code: "1", label: "статья расходов не определена по справочнику Tukonta" },
  { kind: "invoice", lines: { invoice_lines: [{ income_type: "service" }] },
    code: "7050000000", label: "статья доходов: Prestación de servicios (705)" },
  { kind: "income", lines: { invoice_lines: [{ income_type: "7520000000" }] },
    code: "7520000000", label: "статья доходов: Ingresos por alquileres (752)" },
])("показывает названия статей в списке и резюме $kind", async ({ kind, lines, code, label }) => {
  const entry = { id: "doc", date: "2026-01-31", total_amount: 121, ...lines };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(salesPage(0, 100, 1, entry))
    .mockResolvedValueOnce(Response.json(entry));
  const list = await listDocuments({ kind });
  expect(list.structuredContent).toMatchObject({ complete: true, items: [{ id: "doc", articles: [code] }] });
  expect(list.content[0]).toMatchObject({ text: expect.stringContaining(label) });
  const result = await callTool({ name: "get_document", arguments: { kind, id: entry.id } });
  expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining(label) });
  expect(result.structuredContent).toEqual({ context: sandboxContext, document: entry, summary: anySummary });
  expect(JSON.stringify([list.content[0], result.content[0]])).not.toMatch(/сч[её]т расходов|\b\d{10}\b/iu);
});

test.each(["..", "a/b", "a?b", "a#b", " "])("get_document отклоняет неверный ID %j", async (id) => {
  expect((await callTool({ name: "get_document", arguments: { kind: "expense", id } })).isError).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([
  { status: 404, payload: { message: sandboxKey }, message: "Расход не найден в этой компании Tukonta." },
  { status: 200, payload: { ...expenseDetail, note: sandboxKey }, message: "Tukonta вернула некорректные данные." },
])("get_document скрывает ключ из HTTP $status", async ({ status, payload, message }) => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(payload, { status }));
  const result = await callTool({ name: "get_document", arguments: { kind: "expense", id: expenseDetail.id } });
  expect(result).toEqual({
    isError: true, content: [{ type: "text", text: message }, jsonBlock], structuredContent: { context: sandboxContext, error: { code: status === 404 ? "not_found" : "invalid_response", ...(status === 404 && { status }) }, summary: message },
  });
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test.each([
  { listKind: "expense", detailKind: "expense" },
  { listKind: "invoice", detailKind: "income" },
])("параллельные вызовы $listKind и $detailKind используют ключ, URL и контекст своего профиля", async ({
  listKind, detailKind,
}) => {
  const pending = new Map<string, (response: Response) => void>();
  fetchMock.mockImplementation((url) => {
    const request = new URL(String(url));
    if (request.pathname === "/v1/company/") {
      return Promise.resolve(Response.json(request.host === "api.tukonta.com" ? production : sandbox));
    }
    return new Promise((resolve) => pending.set(request.host, resolve));
  });
  const sandboxCall = listDocuments({ kind: listKind });
  const productionCall = callTool({
    name: "get_document", arguments: { kind: detailKind, id: "doc", profile: "production" },
  });
  const calls = Promise.all([sandboxCall, productionCall]);
  await vi.waitFor(() => expect(pending.size).toBe(2));
  pending.get("api.tukonta.com")!(Response.json({ id: "doc", date: "2026-01-31", total_amount: 10, company: production }));
  await productionCall;
  pending.get("api-sandbox.tukonta.com")!(salesPage(0, 100, 1, { id: `${listKind}-1`, date: "2026-01-31", total_amount: 10 }));
  const [list, card] = await calls;
  expect(list.structuredContent).toMatchObject({
    context: sandboxContext, query: { profile: "sandbox", kind: listKind }, items: [{ id: `${listKind}-1` }],
  });
  expect(card.structuredContent).toMatchObject({
    context: { profile: "production", env: "production", companyId: "202" }, document: { company: production },
  });
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining(`https://api-sandbox.tukonta.com/v1/${listKind}s/?`),
    expect.objectContaining({ method: "GET", headers: expect.objectContaining({ "X-API-KEY": sandboxKey }) }),
  );
  expect(fetchMock).toHaveBeenCalledWith(
    `https://api.tukonta.com/v1/${detailKind}s/doc`,
    expect.objectContaining({ method: "GET", headers: expect.objectContaining({ "X-API-KEY": productionKey }) }),
  );
  expect(JSON.stringify([list, card])).not.toMatch(/tuk_(test_)?fake_/);
});

const salesCases = [
  {
    kind: "invoice", plural: "Счета", notFound: "Счёт", label: "Счёт «26» (серия «2026»)",
    fields: { invoice_number: 26, serie: "2026", issued: true, ticketbai_status: "accepted" },
  },
  {
    kind: "income", plural: "Доходы", notFound: "Доход", label: "Доход «ING-026»",
    fields: { document_number: "ING-026" },
  },
];

const salesAmounts = { total_tax_base: 100, total_vat_quota: 21, total_surcharge_quota: null, total_amount: 121 };
const salesInput = { ...salesAmounts, total_tax_base: "100.00", total_vat_quota: "21", total_amount: "121.00" };

function salesPage(offset: number, limit: number, total: number, ...data: unknown[]) {
  return Response.json({ data, pagination: { offset, limit, total, count: data.length, hasMore: offset + data.length < total } });
}

test.each(salesCases)("$kind requires paid rows to cover the full total with the right sign", async ({ kind }) => {
  const schedules = [
    [{ charged: true, amount: 10 }], [{ charged: true }], [{ charged: true, amount: 120 }, { charged: true, amount: -20 }],
    [{ charged: false }, {}], [{ charged: true, amount: "12.34" }, { charged: true, amount: 87.66 }], [],
  ];
  const entries = schedules.map((transactions, index) => ({
    id: kind + index, date: "2026-01-31", total_amount: 100, transactions,
  }));
  entries.push(
    { id: kind + "zero", date: "2026-01-31", total_amount: 0, transactions: [{ charged: true, amount: 0 }] },
    { id: kind + "negative", date: "2026-01-31", total_amount: -10, transactions: [{ charged: true, amount: -10 }] },
  );
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(salesPage(0, 100, entries.length, ...entries));
  const result = await listDocuments({ kind });
  const items = result.structuredContent?.items as { payment_status?: string }[];
  expect(items.map((item) => item.payment_status)).toEqual([
    undefined, undefined, undefined, "pending", "paid", undefined, "paid", kind === "invoice" ? "paid" : undefined,
  ]);
});

test.each(salesCases)("список $kind передаёт даты и порядок на каждой странице, возвращая только краткие поля", async ({
  kind, plural, fields,
}) => {
  const date = "2026-01-31";
  const entry = {
    id: kind + "-1", date, ...salesInput, ...fields,
    customer: { ...customer, email: "private@example.test" }, invoice_lines: [{ amount: "100" }],
    transactions: [{ charged: true, amount: "121.00" }],
  };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(salesPage(0, 1, 2, entry))
    .mockResolvedValueOnce(salesPage(1, 1, 2, {
      ...entry, id: kind + "-2", transactions: [{ charged: true }, { charged: false }],
    }));
  const result = await listDocuments({ kind, order: "desc", limit: 1 });
  const summary = { customer, date, ...salesAmounts, ...fields };
  expect(result.structuredContent).toEqual({
    context: sandboxContext,
    summary: anySummary,
    query: { ...expenseQuery, kind, profile: "sandbox", order: "desc", all: true, limit: 1, maxItems: 1000, total: 2 },
    items: [
      { ...summary, id: kind + "-1", payment_status: "paid" },
      { ...summary, id: kind + "-2", payment_status: "pending" },
    ],
    unparsed: [], complete: true, returned: 2, total: 2, nextOffset: null, stopReason: "end",
  });
  expect(result.content[0]).toEqual({ type: "text", text: expect.stringMatching(new RegExp(`^${plural} за`)) });
  const url = `https://api-sandbox.tukonta.com/v1/${kind}s/?minDate=2026-01-01&maxDate=2026-02-28&order=desc&limit=1`;
  const request = expect.objectContaining({ method: "GET", headers: expect.objectContaining({ "X-API-KEY": sandboxKey }) });
  expect(fetchMock).toHaveBeenNthCalledWith(2, `${url}&offset=0`, request);
  expect(fetchMock).toHaveBeenNthCalledWith(3, `${url}&offset=1`, request);
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test.each(salesCases)("$kind учитывает unparsed в maxItems и скрывает ключ из сырого ответа", async ({ kind }) => {
  const first = { id: "invalid-1", date: "2026-01-31", total_amount: "invalid" };
  const entry = { id: "sales-1", date: "2026-01-31", total_amount: 0 };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(salesPage(0, 100, 3, first, { ...entry, note: sandboxKey }, entry))
    .mockResolvedValueOnce(salesPage(2, 1, 3, entry));
  const result = await listDocuments({ kind, maxItems: 2 });
  expect(result.structuredContent).toMatchObject({
    complete: false, returned: 0, total: 3, stopReason: "max_items", nextOffset: 2, query: { kind, order: "asc" },
    items: [], unparsed: [{ id: "invalid-1", reason: expect.any(String) }, { id: "sales-1", reason: expect.any(String) }],
  });
  const tail = await listDocuments({ kind, offset: 2, all: false, limit: 1 });
  expect(tail.structuredContent).toMatchObject({
    complete: false, stopReason: "end", nextOffset: null, items: [entry], unparsed: [],
  });
  expect(tail.structuredContent?.items).not.toMatchObject([{ payment_status: expect.any(String) }]);
  expect(fetchMock).toHaveBeenLastCalledWith(
    `https://api-sandbox.tukonta.com/v1/${kind}s/?minDate=2026-01-01&maxDate=2026-02-28&order=asc&limit=1&offset=2`,
    expect.anything(),
  );
  expect(JSON.stringify([result, tail])).not.toContain(sandboxKey);
});

test.each(salesCases)("$kind сохраняет полученную страницу при ошибке следующей", async ({ kind }) => {
  const entry = { id: "sales-1", date: "2026-01-31", total_amount: 10 };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(salesPage(0, 1, 2, entry))
    .mockResolvedValueOnce(Response.json({ message: sandboxKey }, { status: 400 }));
  const result = await listDocuments({ kind, limit: 1 });
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    complete: false, stopReason: "error", nextOffset: 1, returned: 1, total: 2,
    items: [entry], unparsed: [], error: { code: "bad_request" },
  });
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test("list_documents only localizes summary in EN, RU, ES and EU", async () => {
  const entry = { id: "income-1", date: "2026-01-31", total_amount: 10, invoice_lines: [{ income_type: "7050000000" }] };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox));
  const results = [];
  for (const language of ["en", "ru", "es", "eu"]) {
    vi.stubEnv("TUKONTA_MCP_LANG", language);
    fetchMock.mockResolvedValueOnce(salesPage(0, 2, 3, entry, { id: "invalid-1" }))
      .mockResolvedValueOnce(Response.json({ message: sandboxKey }, { status: 400 }));
    const result = await listDocuments({ kind: "income", limit: 2 });
    expect(result.isError).toBeUndefined();
    const { summary, ...fields } = result.structuredContent!;
    results.push({ summary, fields });
  }
  expect(new Set(results.map(({ summary }) => summary)).size).toBe(4);
  expect(results[0].fields).toMatchObject({
    complete: false, stopReason: "error", nextOffset: 2, returned: 1, total: 3,
    error: { code: "bad_request", status: 400 }, items: [{ id: entry.id, articles: ["7050000000"] }],
    unparsed: [{ id: "invalid-1", reason: "invalid_record" }],
  });
  for (const { fields } of results.slice(1)) expect(fields).toEqual(results[0].fields);
});

test.each(salesCases)("карточка $kind сохраняет дополнительные поля и нормализует суммы", async ({ kind, fields, label }) => {
  const detail = {
    id: kind + "-1", date: "2026-01-31", ...fields, ...salesInput,
    customer: { ...customer, address: "Dirección de prueba" },
    company: sandbox,
    invoice_lines: [{ concept: "Prueba", amount: "100", vat_rate: 0.21, vat_quota: "21" }],
    transactions: [{ amount: "121", charged: true, company_payment_method: "test" }],
  };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(detail));
  const result = await callTool({ name: "get_document", arguments: { kind, id: detail.id } });
  expect(result.structuredContent).toEqual({
    context: sandboxContext,
    summary: anySummary,
    document: {
      ...detail, ...salesAmounts, invoice_lines: [{ ...detail.invoice_lines[0], amount: 100, vat_quota: 21 }],
      transactions: [{ ...detail.transactions[0], amount: 121 }],
    },
    ...(kind === "invoice" && { payment: { paidCents: 12100, remainingCents: 0 } }),
  });
  const hacienda = kind === "invoice"
    ? "\nСтатус Hacienda — счёт принят.\nОплачено — 121,00 €. Осталось к оплате — 0,00 €." : "";
  expect(result.content[0]).toEqual({ type: "text", text: `${label} от 31.01.2026.${hacienda}` });
  expect(fetchMock).toHaveBeenLastCalledWith(`https://api-sandbox.tukonta.com/v1/${kind}s/${detail.id}`,
    expect.objectContaining({ method: "GET" }));
});

test.each(salesCases)("карточка $kind обрабатывает 404 и защищает дополнительные поля от утечки ключа", async ({ kind, notFound }) => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(Response.json({ message: sandboxKey }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ id: "doc", date: "2026-01-31", total_amount: 10, extra: { note: sandboxKey } }));
  const arguments_ = { kind, id: "doc" };
  const missing = await callTool({ name: "get_document", arguments: arguments_ });
  const withKey = await callTool({ name: "get_document", arguments: arguments_ });
  expect(missing).toEqual({
    isError: true, content: [{ type: "text", text: `${notFound} не найден в этой компании Tukonta.` }, jsonBlock],
    structuredContent: { context: sandboxContext, error: { code: "not_found", status: 404 }, summary: anySummary },
  });
  expect(withKey.isError).toBe(true);
  expect(JSON.stringify([missing, withKey])).not.toContain(sandboxKey);
});

test("резюме ошибки PDF объясняет лимит и время повтора", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(
    Response.json({ message: sandboxKey }, { status: 429, headers: { "Retry-After": "120" } }),
  );
  const result = await callTool({ name: "get_invoice_pdf", arguments: { id: "demo" } });
  expect(result.structuredContent).toEqual({
    context: sandboxContext, id: "demo", state: "unknown_error", reason: "rate_limited", httpStatus: 429, retryAfterSec: 120,
    error: { code: "rate_limited", status: 429, retryAfterSec: 120 }, summary: anySummary,
  });
  expect(result.content[0]).toEqual({ type: "text", text: "Tukonta временно ограничила число запросов. Повторите через 120 с." });
  expect(JSON.stringify(result)).not.toContain(sandboxKey);
});

test("preserves the original invoice series in the list and the detail summary", async () => {
  const rectificative_invoice = { id: "original", invoice_number: 14, invoice_serie: "2026/ORIGINAL" };
  const invoice = { ...liveInvoiceDetail, rectificative_invoice };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json({
    data: [invoice], pagination: { offset: 0, limit: 20, count: 1, total: 1, hasMore: false },
  })).mockResolvedValueOnce(Response.json(invoice));
  const list = await listDocuments({ kind: "invoice" });
  expect(list.structuredContent?.items).toMatchObject([{ rectificative_invoice: { serie: "2026/ORIGINAL" } }]);
  const detail = await callTool({ name: "get_document", arguments: { kind: "invoice", id: invoice.id } });
  expect(detail.content[0]).toMatchObject({ text: expect.stringContaining("2026/ORIGINAL-14") });
  expect(detail.structuredContent?.document).toMatchObject({ rectificative_invoice });
});

test("derives an expense payment status only from a nonempty schedule with every paid flag", async () => {
  const amount = Number(expenseList.data[0].total_amount);
  const schedules = [
    [{ paid: true, amount }],
    [{ paid: true, amount: 1 }, { paid: false, amount: amount - 1 }],
    [{ paid: true, amount: 1 }],
    [{ amount }],
    [],
  ];
  const data = schedules.map((transactions, index) => ({
    ...expenseList.data[0], id: `expense-${index}`, payment_status: undefined, transactions,
  }));
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json({
    data, pagination: { offset: 0, limit: 20, count: data.length, total: data.length, hasMore: false },
  }));
  const result = await listDocuments({ kind: "expense" });
  const items = result.structuredContent?.items as { payment_status?: string }[];
  expect(items.map((item) => item.payment_status)).toEqual(["paid", "pending", undefined, undefined, undefined]);
});

test("find_party retains the supplier's four optional expense counts", async () => {
  const counts = { total_expenses: 10, draft_expenses: 4, issued_expenses: 6, locked_expenses: 0 };
  const listing = { ...providerList, data: [{ ...providerList.data[0], ...counts }, { id: providerList.data[1].id }] };
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(listing));
  const result = await callTool({ name: "find_party", arguments: { kind: "provider", limit: 2 } });
  expect(result.structuredContent?.items).toMatchObject([counts, { id: providerList.data[1].id }]);
  expect((result.structuredContent?.items as unknown[])[1]).not.toHaveProperty("total_expenses");
});

test("list_documents resumes a single page from the returned query", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(expensePage(0, 3, 10))
    .mockResolvedValueOnce(expensePage(3, 3, 10));
  const first = (await listDocuments({ all: false, limit: 3, maxItems: 7, partyName: "Proveedor" })).structuredContent!;
  expect(first.query).toEqual({ profile: "sandbox", ...expenseQuery, all: false, order: "asc", limit: 3, maxItems: 7, partyName: "Proveedor", total: 10 });
  const second = await callTool({
    name: "list_documents", arguments: { ...first.query as object, offset: first.nextOffset },
  });
  expect(second.structuredContent).toMatchObject({ query: first.query, returned: 3, nextOffset: 6, complete: false });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  const url = new URL(String(fetchMock.mock.lastCall?.[0]));
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ offset: "3", limit: "3", provider: "Proveedor" });
});

test.each(["list_documents", "find_party"])("%s asks for a restart when total changes between calls", async (name) => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(expensePage(0, 2, 5))
    .mockResolvedValueOnce(expensePage(2, 2, 6));
  const args = { kind: name === "find_party" ? "provider" : "expense", limit: 2, ...(name === "list_documents" && { all: false }) };
  const first = (await callTool({ name, arguments: args })).structuredContent!;
  expect(first.query).toMatchObject({ total: 5 });
  expect(first.nextOffset).toBe(2);
  const reply = await callTool({ name, arguments: { ...first.query as object, offset: first.nextOffset } });
  expect(reply.structuredContent).toMatchObject({
    complete: false, total: 6, items: [], nextOffset: null, stopReason: "list_changed",
    summary: expect.stringContaining("Список изменился. Прочитайте его с начала."),
  });
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

test.each(["list_changed", "duplicate_ids", "count_mismatch"] as const)("list_documents detects %s within one call", async (reason) => {
  const entry = { id: "first", date: "2026-01-31", total_amount: 10 };
  const second = { ...entry, id: reason === "duplicate_ids" ? entry.id : "second" };
  const total = reason === "count_mismatch" ? 3 : 2;
  const last = reason === "count_mismatch"
    ? Response.json({ data: [second], pagination: { offset: 1, limit: 1, total, count: 1, hasMore: false } })
    : salesPage(1, 1, reason === "list_changed" ? 4 : total, second);
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(salesPage(0, 1, total, entry))
    .mockResolvedValueOnce(last);
  expect((await listDocuments({ limit: 1 })).structuredContent).toMatchObject({ complete: false, stopReason: reason });
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

test("get_invoice_pdf identifies a monthly quota separately from request rate limiting", async () => {
  vi.stubEnv("TUKONTA_MCP_LANG", "en");
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(
    Response.json({ message: "Has alcanzado el límite mensual de facturas." }, { status: 429, headers: { "Retry-After": "1" } }),
  );
  expect(await callTool({ name: "get_invoice_pdf", arguments: { id: "demo" } })).toMatchObject({
    isError: true, structuredContent: {
      error: { code: "quota_exhausted", status: 429 }, summary: "Tukonta's monthly quota is exhausted.",
    },
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("list_documents возвращает ошибку, если первая страница недоступна", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "90" } }));
  expect(await listDocuments()).toMatchObject({
    isError: true, structuredContent: { error: { code: "rate_limited", retryAfterSec: 90 } },
  });
});

test("после смены компании сбрасывает проверку и перечитывает компанию до документов", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(sandbox)).mockResolvedValueOnce(Response.json(production))
    .mockResolvedValueOnce(Response.json(production));
  expect((await callTool({ name: "get_company" })).isError).toBeFalsy();
  expect((await callTool({ name: "get_company" })).isError).toBe(true);
  expect((await callTool({ name: "list_companies" })).structuredContent?.profiles).toContainEqual(
    expect.objectContaining({ name: "sandbox", binding: { status: "error", code: "company_mismatch" } }));
  expect((await listDocuments()).structuredContent?.error).toMatchObject({ code: "company_mismatch" });
  expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(Array(3).fill("/v1/company/"));
});
