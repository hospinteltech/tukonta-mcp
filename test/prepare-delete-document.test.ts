import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { withLanguage, translate } from "../src/i18n/index.js";
import { deleteMissing } from "../src/write/delete-draft.js";
import { createCompanyScope } from "../src/tools/context.js";
import { registerDeleteDocument } from "../src/tools/prepare-delete-document.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import expenseEvidence from "./fixtures/expenses/live-delete-draft.json" with { type: "json" };
import invoiceEvidence from "./fixtures/invoices/live-delete-draft.json" with { type: "json" };

test.each(["en", "ru", "es", "eu"] as const)("localizes missing income at call time (%s)", (language) => {
  expect(withLanguage(language, () => deleteMissing.income)).toBe(translate(language, "incomes.incomeRecordNotFoundThis"));
});

const sandboxKey = "tuk_test_T19_fixture";
const productionKey = "tuk_T19_production_fixture";
const customer = { id: "customer-1", business_name: "Клиент", cif: "B00000101" };
const provider = { id: "provider-1", business_name: "Поставщик", cif: "B00000102" };
const date = "2026-12-03";
const invoice = {
  id: "invoice-1", issued: false, date, total_amount: 121, customer, description: "Консультация",
  invoice_lines: [{ id: "line-1", concept: "Consultoría", amount: 100, income_type: "service" }],
};
const expense = {
  id: "expense-1", issued: false, date, total_amount: 121, provider, expense_number: "T-100",
  expense_lines: [{ id: "line-1", concept: "Servicio", amount: 100, expense_type: "6290000000" }],
};
const documents = { invoice, expense };
const invoiceLookup = { customerId: customer.id, date, total: invoice.total_amount };
const expenseLookup = { providerId: provider.id, expenseNumber: expense.expense_number };
const actions = {
  invoice: "Удалить черновик счёта клиенту «Клиент» на 121,00\u00a0€",
  expense: "Удалить расход №«T-100» от «Поставщик»",
};
type Kind = keyof typeof documents;
type ToolResult = ReturnType<typeof CallToolResultSchema.parse>;
type FormHandler = (message: string, schema: unknown) => ElicitResult;
let directory: string;
let client: Client;
let server: StaticToolServer;
let current: object | undefined;
let candidates: object[];
let counterpartyNif: string | undefined;
let detailError: number | undefined;
const remove = vi.fn<(kind: Kind, options: RequestInit) => Promise<Response>>();
const fetchMock = vi.fn<typeof fetch>();
const card = (result: ToolResult) => result.content[0]?.type === "text" ? result.content[0].text : "";
const journal = () => readFileSync(join(directory, "pending.json"), "utf8");
const missing = (kind: Kind) => {
  const { status, body } = (kind === "invoice" ? invoiceEvidence : expenseEvidence).readAfter;
  return Response.json(body, { status });
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "tukonta-delete-draft-"));
  vi.stubEnv("TEST_T19_SANDBOX_KEY", sandboxKey);
  vi.stubEnv("TEST_T19_PRODUCTION_KEY", productionKey);
  configure();
  counterpartyNif = undefined;
  detailError = undefined;
  remove.mockReset().mockImplementation(async (kind) => {
    current = undefined;
    const { status, body } = (kind === "invoice" ? invoiceEvidence : expenseEvidence).delete;
    return Response.json(body, { status });
  });
  fetchMock.mockReset().mockImplementation(async (url, options) => {
    const { hostname, pathname, searchParams } = new URL(String(url));
    const key = hostname === "api-sandbox.tukonta.com" ? sandboxKey : productionKey;
    expect(new Headers(options?.headers).get("X-API-KEY")).toBe(key);
    const kind = pathname.includes("/expenses") ? "expense" : "invoice";
    if (options?.method === "DELETE") {
      expect(pathname).toBe(`/v1/${kind}s/${documents[kind].id}`);
      expect(options).not.toHaveProperty("body");
      expect(new Headers(options.headers).has("Content-Type")).toBe(false);
      return remove(kind, options);
    }
    expect(options?.method).toBe("GET");
    if (pathname === "/v1/company/") {
      return Response.json({ id: "company-1", business_name: "Компания теста", cif: "B00000103" });
    }
    if (pathname === `/v1/customers/${customer.id}`) {
      return Response.json({ ...customer, cif: counterpartyNif ?? customer.cif });
    }
    if (pathname === `/v1/providers/${provider.id}`) {
      return Response.json({ ...provider, cif: counterpartyNif ?? provider.cif });
    }
    if (pathname === `/v1/${kind}s/${documents[kind].id}`) {
      if (detailError) return Response.json({}, { status: detailError });
      return current ? Response.json(current) : missing(kind);
    }
    expect(pathname).toBe(`/v1/${kind}s/`);
    if (kind === "expense") expect(searchParams.get("provider_cif")).toBe(provider.cif);
    return Response.json({
      data: candidates, pagination: {
        offset: 0, limit: 100, total: candidates.length, count: candidates.length, hasMore: false,
      },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

function configure() {
  const config = join(directory, "config.json");
  writeFileSync(config, JSON.stringify({
    default: "sandbox",
    companies: {
      sandbox: { env: "sandbox", keyEnv: "TEST_T19_SANDBOX_KEY", expectedCompanyId: "company-1", allowWrite: true },
      "production-test": {
        env: "production", keyEnv: "TEST_T19_PRODUCTION_KEY", expectedCompanyId: "company-1",
        allowWrite: true, requireElicitation: false,
      },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
}

function useDocument(kind: Kind) {
  current = structuredClone(documents[kind]);
  candidates = [current];
}

async function connect(handler?: FormHandler) {
  server = new StaticToolServer({ name: "delete-test", version: "1.0.0" });
  registerDeleteDocument(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(directory)));
  client = new Client({ name: "delete-test", version: "1.0.0" },
    { capabilities: handler ? { elicitation: { form: {} } } : {} });
  if (handler) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    if (params.mode !== "form") throw new Error("Expected form");
    return handler(params.message, params.requestedSchema);
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
}

async function call(name: string, args: Record<string, unknown>, profile = "sandbox") {
  return client.request({ method: "tools/call", params: { name, arguments: { profile, ...args } } }, CallToolResultSchema);
}

function prepare(kind: Kind, args: Record<string, unknown> = { id: documents[kind].id }, profile?: string) {
  return call("prepare_delete_document", { kind, ...args }, profile);
}

function confirm(preview: ToolResult, profile?: string) {
  const { operationId, token } = preview.structuredContent ?? {};
  return call("confirm_operation", { operationId, token }, profile);
}

test.each(["invoice", "expense"] as const)("по ID показывает карточку %s и удаляет после явного выбора", async (kind) => {
  useDocument(kind);
  const form = vi.fn((message: string, schema: unknown): ElicitResult => {
    expect(message).toContain("Восстановить черновик после удаления нельзя");
    expect(message).toContain("Компания теста");
    expect(schema).toMatchObject({
      required: ["decision"], properties: { decision: { enum: [actions[kind], "Отмена"] } },
    });
    expect(remove).not.toHaveBeenCalled();
    return { action: "accept", content: { decision: actions[kind] } };
  });
  await connect(form);
  const preview = await prepare(kind);
  expect(preview.structuredContent).toMatchObject({ status: "preview", kind, id: documents[kind].id });
  const fragments = kind === "invoice"
    ? ["Клиент", customer.cif, "Consultoría", "статья доходов: Prestación de servicios (705)"]
    : ["Поставщик", provider.cif, "T-100", "Servicio", "статья расходов: Otros servicios (629)",
      "Если к расходу приложен PDF, он тоже удалится"];
  for (const fragment of ["Тестовая среда", "03.12.2026", "121,00", ...fragments]) expect(card(preview)).toContain(fragment);
  expect(remove).not.toHaveBeenCalled();

  const result = await confirm(preview);
  expect(result.structuredContent).toMatchObject({ status: "deleted", kind, reconciledByRead: false });
  expect((await confirm(preview)).isError).toBe(true);
  expect(form).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
  const token = String(preview.structuredContent?.token);
  for (const data of [card(preview), card(result), form.mock.calls[0][0], journal()]) {
    expect(data).not.toContain(token);
    expect(data).not.toContain(sandboxKey);
  }
  expect(JSON.parse(journal())).toEqual([]);
  expect(journal()).not.toContain("Consultoría");
  expect(journal()).not.toContain("Servicio");
});

test.each(["invoice", "expense"] as const)("ищет %s и требует выбрать одно из нескольких совпадений", async (kind) => {
  useDocument(kind);
  await connect();
  const document = documents[kind];
  const lookup = kind === "invoice" ? invoiceLookup : expenseLookup;
  candidates = [kind === "invoice" ? { ...invoice, id: "unrelated", total_amount: 120 }
    : { ...expense, id: "unrelated", expense_number: "T-099" }];
  const noMatch = await prepare(kind, { lookup });
  expect(noMatch.structuredContent).toMatchObject({ status: "rejected" });
  expect(card(noMatch)).toContain("не найден");
  expect(noMatch.structuredContent).not.toHaveProperty("token");

  candidates.push(document);
  const one = await prepare(kind, { lookup });
  expect(one.structuredContent).toMatchObject({ status: "preview", id: document.id });
  if (kind === "invoice") {
    const byTotal = { customerId: customer.id, total: invoice.total_amount };
    expect((await prepare(kind, { lookup: byTotal })).structuredContent?.id).toBe(document.id);
    expect((await prepare(kind, { lookup: { ...byTotal, total: undefined, date } })).structuredContent?.status).toBe("choose_document");
  }

  candidates.push({ ...document, id: "second" });
  const several = await prepare(kind, { lookup });
  expect(several.structuredContent).toMatchObject({
    status: "choose_document", candidates: [{ id: document.id }, { id: "second" }],
  });
  expect(card(several)).toContain("Выберите нужный");
  expect(several.structuredContent).not.toHaveProperty("operationId");
  expect(remove).not.toHaveBeenCalled();
});

test("отказывает при issued: true для счёта", async () => {
  useDocument("invoice");
  current = { ...documents.invoice, issued: true };
  candidates = [current];
  await connect();
  const byId = await prepare("invoice");
  expect(byId.structuredContent?.status).toBe("rejected");
  expect(card(byId)).toContain("Чтобы отменить его, создайте исправительный счёт.");
  const byLookup = await prepare("invoice", { lookup: invoiceLookup });
  expect(card(byLookup)).toContain("Чтобы отменить его, создайте исправительный счёт.");
  expect(byLookup.structuredContent).not.toHaveProperty("token");
  expect(remove).not.toHaveBeenCalled();
});

test("показывает статус и удаляет подтверждённый расход", async () => {
  useDocument("expense");
  current = { ...expense, issued: true };
  await connect();
  const preview = await prepare("expense");
  expect(card(preview)).toContain("подтверждённый расход");
  expect(remove).not.toHaveBeenCalled();
  const result = await confirm(preview);
  expect(result.structuredContent?.status).toBe("deleted");
  expect(card(result)).toContain("Подтверждённый расход удалён");
  expect(remove).toHaveBeenCalledOnce();
});

test("показывает причину 409 при удалении подтверждённого расхода", async () => {
  useDocument("expense");
  current = { ...expense, issued: true };
  await connect();
  const preview = await prepare("expense");
  remove.mockResolvedValueOnce(Response.json({ message: "El gasto está bloqueado" }, { status: 409 }));
  const result = await confirm(preview);
  expect(result.structuredContent?.status).toBe("rejected");
  expect(card(result)).toContain("Расход заблокирован, удалить его нельзя");
  expect(remove).toHaveBeenCalledOnce();
});

test("учитывает появившийся PDF как изменение и показывает его в новой карточке", async () => {
  useDocument("expense");
  await connect();
  const preview = await prepare("expense");
  current = { ...expense, attachments: [{ id: "file-1", file_name: "test.pdf" }] };
  const changed = await confirm(preview);
  expect(changed.structuredContent?.status).toBe("rejected");
  expect(card(changed)).toContain("Черновик изменили, подготовьте удаление заново");
  expect(remove).not.toHaveBeenCalled();
  expect(card(await prepare("expense"))).toContain("Приложенный PDF будет удалён вместе с расходом");
});

test.each(["invoice", "expense"] as const)("читает NIF из карточки контрагента, если %s не содержит его", async (kind) => {
  useDocument(kind);
  current = kind === "invoice" ? { ...invoice, customer: { ...customer, cif: undefined } }
    : { ...expense, provider: { ...provider, cif: undefined } };
  await connect();
  const preview = await prepare(kind);
  expect(card(preview)).toContain(kind === "invoice" ? customer.cif : provider.cif);

  counterpartyNif = "B00000400";
  expect(card(await confirm(preview))).toContain("Черновик изменили, подготовьте удаление заново");
  expect(remove).not.toHaveBeenCalled();
});

test("изменение ID строки в счёте требует нового подтверждения", async () => {
  useDocument("invoice");
  await connect(() => {
    current = { ...invoice, invoice_lines: [{ ...invoice.invoice_lines[0], id: "new-line" }] };
    return { action: "accept", content: { decision: actions.invoice } };
  });
  const result = await confirm(await prepare("invoice"));
  expect(card(result)).toContain("Черновик изменили, подготовьте удаление заново");
  expect(remove).not.toHaveBeenCalled();
});

test("перестановка ключей ответа GET не меняет отпечаток", async () => {
  useDocument("invoice");
  await connect();
  const preview = await prepare("invoice");
  current = Object.fromEntries(Object.entries(invoice).reverse());
  expect((await confirm(preview)).structuredContent?.status).toBe("deleted");
  expect(remove).toHaveBeenCalledOnce();
});

test("отмена в окне погашает токен, DELETE не отправляется", async () => {
  useDocument("invoice");
  await connect(() => ({ action: "accept", content: { decision: "Отмена" } }));
  const preview = await prepare("invoice");
  expect((await confirm(preview)).structuredContent?.status).toBe("cancelled");
  expect((await confirm(preview)).isError).toBe(true);
  expect(remove).not.toHaveBeenCalled();
});

test("при 409 показывает понятный отказ и не повторяет DELETE", async () => {
  useDocument("expense");
  await connect();
  const preview = await prepare("expense");
  const token = String(preview.structuredContent?.token);
  remove.mockResolvedValueOnce(Response.json({ message: `${sandboxKey} ${token}` }, { status: 409 }));
  const result = await confirm(preview);
  expect(result.structuredContent?.status).toBe("rejected");
  expect(card(result)).toContain("Расход заблокирован, удалить его нельзя");
  expect(card(result)).not.toContain(token);
  expect(card(result)).not.toContain(sandboxKey);
  await confirm(preview);
  expect(remove).toHaveBeenCalledOnce();
});

test.each(["absent", "present", "read failed"] as const)("потерянный ответ, чтение %s", async (condition) => {
  useDocument("expense");
  await connect();
  remove.mockImplementationOnce(async () => {
    expect(journal()).toContain('"state":"sent"');
    if (condition === "absent") current = undefined;
    if (condition === "read failed") detailError = 403;
    throw new TypeError("fetch failed");
  });
  const preview = await prepare("expense");
  const otherPreview = await prepare("expense");
  const result = await confirm(preview);
  if (condition === "absent") {
    expect(result.structuredContent).toMatchObject({ status: "deleted", reconciledByRead: true });
    expect(card(result)).toContain("сверено по чтению");
  } else {
    expect(result.structuredContent?.status).toBe("unknown");
    expect(card(result)).toMatch(/prepare_delete_document.*kind.*id.*operationId.*resolvePending/u);
    expect(card(result)).toContain("Результат операции «Удалить документ» неизвестен. Проверьте расход ID");
  }
  expect((await confirm(preview)).isError).toBe(true);
  expect((await confirm(otherPreview)).structuredContent?.status).toBe(condition === "absent" ? "rejected" : "unknown");
  expect(remove).toHaveBeenCalledOnce();
});

test.each(["invoice", "expense"] as const)("в production удаление %s показывает окно и ждёт выбора", async (kind) => {
  useDocument(kind);
  const profile = "production-test";
  const form = vi.fn((message: string): ElicitResult => {
    expect(message).toMatch(/^PRODUCTION/);
    expect(remove).not.toHaveBeenCalled();
    return { action: "accept", content: { decision: actions[kind] } };
  });
  await connect(form);
  const preview = await prepare(kind, undefined, profile);
  expect(card(preview)).toMatch(/^PRODUCTION/);
  expect(preview.structuredContent?.confirmation).toBe("elicitation");
  expect(preview.structuredContent).not.toHaveProperty("shortCode");
  expect((await confirm(preview, profile)).structuredContent?.status).toBe("deleted");
  expect(form).toHaveBeenCalledOnce();
});

test.each(["invoice", "expense"] as const)("в Sandbox удаление %s можно подтвердить в чате", async (kind) => {
  useDocument(kind);
  await connect();
  const preview = await prepare(kind);
  expect(preview.structuredContent).toMatchObject({ status: "preview", confirmation: "chat", shortCode: expect.any(String) });
  expect(card(preview)).toContain("по коду");
  expect((await confirm(preview)).structuredContent?.status).toBe("deleted");
});
