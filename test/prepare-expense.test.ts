import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createCompanyScope } from "../src/tools/context.js";
import { registerExpenseTool } from "../src/tools/prepare-expense.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import before from "./fixtures/expenses/live-update-before.json" with { type: "json" };
import after from "./fixtures/expenses/live-update-after-payment.json" with { type: "json" };
import { expectJsonToolResult } from "./tool-result.js";

const key = "tuk_test_T18_fixture";
const provider = { ...before.response.provider, cif: "B00000101" };
const expenseId = before.response.id;
const lookup = { providerId: provider.id, expenseNumber: before.response.expense_number };
const changes = { lines: [
  { action: "change", line: { lineId: "line-1" }, changes: { amount: 90, expenseType: "прочие услуги", imputation: 100 } },
  { action: "change", line: { lineId: "line-2" }, changes: { imputation: 50 } },
] };
const saveWithPayment = "Сохранить изменения (сумма к оплате станет 133,10\u00a0€)";
type Draft = Omit<typeof before.response, "expense_lines"> & {
  locked?: boolean;
  epigraph?: string;
  is_purchased_in_foreign_provider_country?: boolean;
  expense_lines: (typeof before.response.expense_lines[number] & { imputation?: number })[];
};
let directory: string;
let client: Client;
let server: StaticToolServer;
let current: Draft;
let candidates: Draft[];
let activities: unknown;
const put = vi.fn<(options: RequestInit) => Promise<Response>>();
const fetchMock = vi.fn<typeof fetch>();
const card = (result: { content?: unknown }) => JSON.stringify(result.content);
const journalPath = () => join(directory, "pending.json");

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "tukonta-expense-update-"));
  const config = join(directory, "config.json");
  writeFileSync(config, JSON.stringify({
    default: "sandbox",
    companies: { sandbox: { env: "sandbox", keyEnv: "TEST_T18_KEY", expectedCompanyId: "sandbox-company", allowWrite: true } },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  vi.stubEnv("TEST_T18_KEY", key);
  current = structuredClone(before.response);
  candidates = [current];
  activities = undefined;
  put.mockReset().mockImplementation(async () => {
    current = structuredClone(after.response);
    return Response.json(current);
  });
  fetchMock.mockReset().mockImplementation(async (url, options) => {
    const { pathname, searchParams, hostname } = new URL(String(url));
    expect(hostname).toBe("api-sandbox.tukonta.com");
    expect(new Headers(options?.headers).get("X-API-KEY")).toBe(key);
    if (options?.method === "PUT") {
      expect(pathname).toBe(`/v1/expenses/${expenseId}`);
      return put(options);
    }
    expect(options?.method).toBe("GET");
    if (pathname === "/v1/company/") return Response.json({ id: "sandbox-company", business_name: "Sandbox SL", cif: "B00000101", activities });
    if (pathname === `/v1/providers/${provider.id}`) return Response.json(provider);
    if (pathname === `/v1/expenses/${expenseId}`) return Response.json(current);
    expect(pathname).toBe("/v1/expenses/");
    expect(searchParams.get("provider_cif")).toBe(provider.cif);
    return Response.json({
      data: candidates,
      pagination: { offset: 0, limit: 100, total: candidates.length, count: candidates.length, hasMore: false },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

async function connect(handler?: (card: string, schema: unknown) => ElicitResult) {
  server = new StaticToolServer({ name: "expense-update-tools", version: "1.0.0" });
  registerExpenseTool(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(directory)));
  client = new Client({ name: "expense-update-test", version: "1.0.0" },
    { capabilities: handler ? { elicitation: { form: {} } } : {} });
  if (handler) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    if (params.mode !== undefined && params.mode !== "form") throw new Error("Expected form");
    return handler(params.message, params.requestedSchema);
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
}

async function prepare(overrides = {}) {
  return expectJsonToolResult(CallToolResultSchema.parse(await client.callTool({ name: "prepare_expense",
    arguments: { action: "update", profile: "sandbox", expenseId, changes, ...overrides } }, CallToolResultSchema)));
}

async function update(preview: { structuredContent?: Record<string, unknown> }) {
  const { operationId, token } = preview.structuredContent ?? {};
  return expectJsonToolResult(CallToolResultSchema.parse(await client.callTool({ name: "confirm_operation",
    arguments: { profile: "sandbox", operationId, token } }, CallToolResultSchema)));
}

test("ищет по поставщику и номеру, показывает правку, оставляет PDF и предлагает одну кнопку сохранения", async () => {
  const form = vi.fn((message: string, schema: unknown): ElicitResult => {
    expect(message).toContain("PDF остаётся без изменений");
    expect(message).toContain("Платёж от 03.12.2026");
    expect(schema).toEqual({ type: "object", required: ["decision"], properties: {
      decision: { type: "string", title: "Сохранить изменения в черновике расхода?", enum: [saveWithPayment, "Отмена"] },
    } });
    expect(put).not.toHaveBeenCalled();
    return { action: "accept", content: { decision: saveWithPayment } };
  });
  await connect(form);
  const preview = await prepare({ expenseId: undefined, lookup });
  expect(preview.structuredContent).toMatchObject({
    status: "preview", beforeCents: 12100, afterCents: 13310, adjustsPayment: true,
    context: { companyName: "Sandbox SL", env: "sandbox" },
  });
  for (const fragment of ["80,00", "90,00", "→", "121,00", "133,10", "50", "Otros servicios", "PDF остаётся без изменений"]) {
    expect(card(preview)).toContain(fragment);
  }
  expect((await update(preview)).structuredContent).toMatchObject({ status: "updated", reconciledByRead: false });
  expect(form).toHaveBeenCalledOnce();
  const body = JSON.parse(String(put.mock.calls[0][0].body));
  expect(body).toMatchObject({
    issued: false, provider: provider.id, expense_number: lookup.expenseNumber,
    expense_lines: [{ id: "line-1", amount: 90, imputation: 1, expense_type: "6290000000" },
      { id: "line-2", amount: 20, imputation: 0.5, expense_type: "6290000001" }],
    transactions: [{ id: "payment-1", amount: 133.1, paid: false, date: before.response.date }],
  });
  expect(body).not.toHaveProperty("attachments");
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/attachment"))).toBe(false);
  expect((await update(preview)).isError).toBe(true);
  expect(put).toHaveBeenCalledOnce();
  const journal = readFileSync(journalPath(), "utf8");
  expect(journal).not.toContain(key);
  expect(journal).not.toContain(String(preview.structuredContent?.token));
  expect(journal).not.toContain("Servicio de prueba");
});

test("добавляет строку с IRPF, меняет ставку и пересчитывает график оплат", async () => {
  const [service, material] = current.expense_lines;
  const concepts = [
    { ...service, retention_rate: 0.15, imputation: 1 },
    { ...material, imputation: 0.5 },
  ];
  current = { ...current, expense_lines: concepts, total_amount: 109,
    transactions: [{ ...current.transactions[0], amount: 109 }] };
  const payment = current.transactions[0];
  const addedLine = { ...material, id: "line-3", concept: "Honorarios", amount: 50, vat_rate: 0,
    retention_rate: 0.07, imputation: 1 };
  const afterAdd = { ...current, expense_lines: [...concepts, addedLine], total_amount: 155.5,
    transactions: [{ ...payment, amount: 155.5 }] };
  const afterChange = { ...afterAdd, expense_lines: [{ ...concepts[0], retention_rate: 0.19 }, concepts[1], addedLine],
    total_amount: 152.3, transactions: [{ ...payment, amount: 152.3 }] };
  for (const draft of [afterAdd, afterChange]) {
    put.mockImplementationOnce(async () => {
      current = draft;
      return Response.json(current);
    });
  }
  await connect();
  const addition = await prepare({ changes: { lines: [
    { action: "add", concept: "Honorarios", amount: 50, expenseType: material.expense_type,
      imputation: 100, vatRate: 0, retentionRate: 7 },
  ] } });
  expect(addition.structuredContent).toMatchObject({ status: "preview", beforeCents: 10900, afterCents: 15550, adjustsPayment: true });
  expect(card(addition)).toContain("удержание IRPF 7 % (3,50 €)");
  expect(card(addition)).toContain("Удержание IRPF — 12,00 € → 15,50 €.");
  expect((await update(addition)).structuredContent).toMatchObject({ status: "updated" });

  const change = await prepare({ changes: { lines: [
    { action: "change", line: { lineId: service.id }, changes: { retentionRate: 19 } },
  ] } });
  expect(change.structuredContent).toMatchObject({ status: "preview", beforeCents: 15550, afterCents: 15230, adjustsPayment: true });
  expect(card(change)).toContain("удержание IRPF 19 % (15,20 €)");
  expect(card(change)).toContain("Удержание IRPF — 15,50 € → 18,70 €.");
  expect((await update(change)).structuredContent).toMatchObject({ status: "updated" });
  for (const [index, draft] of [afterAdd, afterChange].entries()) {
    const body = JSON.parse(String(put.mock.calls[index][0].body));
    expect(body.expense_lines.map((line: { retention_rate: number }) => line.retention_rate))
      .toEqual(draft.expense_lines.map((line) => line.retention_rate));
    expect(body.transactions).toEqual(draft.transactions);
  }
});

test.each([
  { action: "add", concept: "Honorarios", amount: 50, expenseType: "6230000000", vatRate: 21, imputation: 100, retentionRate: -1 },
  { action: "change", line: { lineId: "line-1" }, changes: { retentionRate: 101 } },
])("отклоняет ставку IRPF вне диапазона при $action", async (edit) => {
  await connect();
  expect(await prepare({ changes: { lines: [edit] } })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("Укажите ставку удержания IRPF от 0 до 100%.") }],
  });
  expect(put).not.toHaveBeenCalled();
});

test("при нескольких расходах с тем же номером возвращает выбор без токена", async () => {
  await connect();
  candidates.push({ ...current, id: "another-expense" });
  const preview = await prepare({ expenseId: undefined, lookup });
  expect(preview.structuredContent).toMatchObject({ status: "choose_expense", candidates: [{ id: expenseId }, { id: "another-expense" }] });
  expect(preview.structuredContent?.token).toBeUndefined();
  expect(put).not.toHaveBeenCalled();
});

test("без долей для сохраняемых строк просит указать обе доли и не выдаёт токен", async () => {
  await connect();
  const preview = await prepare({ changes: { lines: [{ action: "change", line: { lineId: "line-1" }, changes: { amount: 90 } }] } });
  expect(preview.structuredContent).toMatchObject({ status: "rejected" });
  expect(card(preview)).toContain("Укажите долю учёта для строки «Servicio de prueba»");
  expect(card(preview)).toContain("Укажите долю учёта для строки «Material de prueba»");
  expect(preview.structuredContent?.token).toBeUndefined();
  expect(existsSync(journalPath())).toBe(false);
});

test("меняет примечание без изменения графика, когда пользователь указал скрытые доли", async () => {
  await connect();
  const note = "Nota de servicio";
  put.mockImplementationOnce(async ({ body }) => {
    const sent = JSON.parse(String(body));
    expect(sent.note).toBe(note);
    expect(sent).not.toHaveProperty("transactions");
    current = { ...current, note: sent.note };
    return Response.json(current);
  });
  const preview = await prepare({ changes: { note, lines: changes.lines.map(({ action, line, changes }) =>
    ({ action, line, changes: { imputation: changes.imputation } })) } });
  expect(card(preview)).toContain("«Prueba T18» → «Nota de servicio»");
  expect((await update(preview)).structuredContent?.status).toBe("updated");
});

test("восстанавливает доли из GET, показывает язык документа и предупреждает о кириллице", async () => {
  await connect();
  current.expense_lines[0].imputation = 1;
  current.expense_lines[1].imputation = 0.5;
  put.mockImplementationOnce(async ({ body }) => {
    const sent = JSON.parse(String(body));
    current = { ...current, expense_lines: sent.expense_lines };
    return Response.json(current);
  });
  const preview = await prepare({ changes: { lines: [
    { action: "change", line: { lineId: "line-1" }, changes: { concept: "Consultoría", conceptTranslation: "Консультация" } },
    { action: "change", line: { lineId: "line-2" }, changes: { concept: "Канцтовары" } },
  ] } });
  expect(card(preview)).toContain("В документе: «Consultoría» («Консультация»)");
  expect(card(preview)).toContain("В строках расхода есть кириллица");
  expect(card(preview)).toMatch(/Доля: 100\s*% \(из ответа Tukonta\)/u);
  expect(card(preview)).toMatch(/Доля: 50\s*% \(из ответа Tukonta\)/u);
  expect((await update(preview)).structuredContent?.status).toBe("updated");
  const body = JSON.parse(String(put.mock.calls[0][0].body));
  expect(body.expense_lines[0]).toMatchObject({ concept: "Consultoría", imputation: 1 });
  expect(body.expense_lines[0]).not.toHaveProperty("conceptTranslation");
  expect(body.expense_lines[1].imputation).toBe(0.5);
  expect(body).not.toHaveProperty("transactions");
});

test("прежнее имя подготовки использует правку подтверждённого расхода", async () => {
  await connect();
  current.issued = true;
  const preview = await prepare();
  expect(card(preview)).toContain("Правка подтверждённого расхода");
  expect(preview.structuredContent?.status).toBe("preview");
  expect(put).not.toHaveBeenCalled();
});

test("предлагает отдельную правку примечания, если Tukonta сообщила о блокировке", async () => {
  await connect();
  current.issued = true;
  current.locked = true;
  const preview = await prepare();
  expect(card(preview)).toContain("Расход заблокирован");
  expect(preview.structuredContent?.token).toBeUndefined();
  expect(put).not.toHaveBeenCalled();
});

test.each(["note", "locked", "issued"] as const)("новый GET перед записью замечает изменение %s", async (field) => {
  await connect();
  const preview = await prepare();
  if (field === "note") current.note = "Cambiado";
  else current[field] = true;
  const result = await update(preview);
  expect(result.structuredContent?.status).toBe("rejected");
  expect(card(result)).toContain(field === "note" ? "Черновик изменили" : "Расход уже подтверждён");
  expect(put).not.toHaveBeenCalled();
});

test.each([true, false])("при потере ответа сверяет GET без повтора (правка применена: %s)", async (applied) => {
  await connect();
  put.mockImplementationOnce(async () => {
    if (applied) current = structuredClone(after.response);
    throw new TypeError("response lost");
  });
  const preview = await prepare();
  const result = await update(preview);
  expect(result.structuredContent).toMatchObject(applied ? { status: "updated", reconciledByRead: true } : { status: "unknown" });
  expect((await update(preview)).isError).toBe(true);
  expect(put).toHaveBeenCalledOnce();
});

test("частично применённый PUT заблокированного расхода не считается успешным", async () => {
  await connect();
  put.mockImplementationOnce(async () => {
    current = { ...current, note: "Una nota", transactions: after.response.transactions };
    return Response.json(current);
  });
  const result = await update(await prepare({ changes: { ...changes, note: "Una nota" } }));
  expect(result.structuredContent?.status).toBe("unknown");
  expect(put).toHaveBeenCalledOnce();
});

test("не возвращает ключ из входных данных или ответа Tukonta и не пишет его в журнал", async () => {
  await connect();
  const bad = await prepare({ changes: { expenseNumber: key } });
  expect(bad.isError).toBe(true);
  expect(JSON.stringify(bad)).not.toContain(key);
  expect(existsSync(journalPath())).toBe(false);
  put.mockResolvedValueOnce(Response.json({ message: `Gasto bloqueado ${key}` }, { status: 409 }));
  const result = await update(await prepare());
  expect(JSON.stringify(result)).not.toContain(key);
  expect(readFileSync(journalPath(), "utf8")).not.toContain(key);
  expect(card(result)).toContain("Расход уже подтверждён");
  expect(card(result)).toContain("Gasto bloqueado [redacted].");
  expect(readFileSync(journalPath(), "utf8")).not.toContain("rejectionReason");
});

test("отклоняет новую дату расхода раньше начала деятельности без PUT", async () => {
  await connect();
  current.epigraph = "184501";
  activities = [
    { epigraph: "184500", registration_date: "2026-01-01", deregistration_date: null, default: true },
    { epigraph: current.epigraph, registration_date: "2026-12-01", deregistration_date: null },
  ];
  const preview = await prepare({ changes: { date: "2026-11-15" } });
  expect(preview.structuredContent?.status).toBe("rejected");
  expect(preview.structuredContent?.token).toBeUndefined();
  expect(card(preview)).toContain("Деятельность компании в Tukonta начинается 01.12.2026");
  expect(card(preview)).not.toContain("создать черновик");
  expect(put).not.toHaveBeenCalled();
});

test("пересчитывает investment при добавлении и смене статьи, восстанавливает по коду из GET", async () => {
  current.expense_lines = current.expense_lines.map((line) => ({ ...line, imputation: 1 }));
  put.mockImplementation(async ({ body }) => {
    const next = JSON.parse(String(body));
    current = { ...current, expense_lines: next.expense_lines.map((line: Draft["expense_lines"][number], index: number) => ({
      ...line, investment: undefined, id: line.id ?? `asset-${index}`,
    })) };
    return Response.json(current);
  });
  await connect();
  const addAsset = await prepare({ changes: { lines: [
    { action: "add", concept: "Equipo", amount: 0, vatRate: 21, imputation: 100, expenseType: "2170000000" },
    { action: "change", line: { lineId: "line-1" }, changes: { expenseType: "2170000000" } },
  ] } });
  expect(card(addAsset)).toContain("основное средство — учитывается через амортизацию");
  expect((await update(addAsset)).structuredContent?.status).toBe("updated");
  const addBody = JSON.parse(String(put.mock.calls[0][0].body));
  expect(addBody.expense_lines[0]).toMatchObject({ investment: true, expense_type: "2170000000" });
  expect(addBody.expense_lines[2]).toMatchObject({ investment: true, expense_type: "2170000000" });
  const removeAsset = await prepare({ changes: { lines: [
    { action: "change", line: { lineId: "line-1" }, changes: { expenseType: "6290000000" } },
  ] } });
  expect((await update(removeAsset)).structuredContent?.status).toBe("updated");
  const removeBody = JSON.parse(String(put.mock.calls[1][0].body));
  expect(removeBody.expense_lines[0]).not.toHaveProperty("investment");
  expect(removeBody.expense_lines[2]).toMatchObject({ investment: true });
});

test("показывает правку recargo и страны покупки, а скрытый GET не подтверждает её после сбоя", async () => {
  current.expense_lines = current.expense_lines.map((line) => ({ ...line, imputation: 1 }));
  put.mockImplementation(async ({ body }) => {
    const next = JSON.parse(String(body));
    current = { ...current, expense_lines: next.expense_lines, total_amount: 125.16, transactions: next.transactions };
    throw new Error("Потерян ответ");
  });
  await connect();
  const edit = { action: "change", line: { lineId: "line-1" }, changes: { surchargeRate: 5.2 } };
  const old = await prepare({ changes: { foreignPurchase: false, lines: [edit] } });
  const preview = await prepare({ changes: { foreignPurchase: true, lines: [edit] } });
  expect(preview.structuredContent).toMatchObject({ status: "preview", beforeCents: 12100, afterCents: 12516, adjustsPayment: true });
  expect(card(preview)).toContain("Надбавка к НДС — 0,00 € → 4,16 €.");
  expect(card(preview)).toContain("Покупка в стране иностранного поставщика — нет данных в Tukonta → да.");
  expect(await update(old)).toMatchObject({ isError: true });
  expect((await update(preview)).structuredContent?.status).toBe("unknown");
  const body = JSON.parse(String(put.mock.calls[0][0].body));
  expect(body.is_purchased_in_foreign_provider_country).toBe(true);
  expect(body.expense_lines[0].surcharge_rate).toBe(0.052);
  current.is_purchased_in_foreign_provider_country = true;
  expect(card(await prepare({ changes: { foreignPurchase: true, lines: [edit] } }))).toContain("проверено по данным Tukonta");
  expect(put).toHaveBeenCalledOnce();

  put.mockImplementationOnce(async ({ body }) => {
    const next = JSON.parse(String(body));
    current = { ...current, expense_lines: next.expense_lines, total_amount: 121, transactions: next.transactions };
    return Response.json(current);
  });
  const reset = await prepare({ changes: { lines: [{ ...edit, changes: { surchargeRate: 0 } }] } });
  expect(card(reset)).toContain("Надбавка к НДС — 4,16 € → 0,00 €.");
  expect((await update(reset)).structuredContent?.status).toBe("updated");
  const resetBody = JSON.parse(String(put.mock.calls[1][0].body));
  expect(resetBody.expense_lines[0]).not.toHaveProperty("surcharge_rate");
});

test("после сбоя подтверждает смену страны покупки, если GET вернул новый признак без долей учёта", async () => {
  current.is_purchased_in_foreign_provider_country = false;
  put.mockImplementationOnce(async () => {
    current.is_purchased_in_foreign_provider_country = true;
    throw new Error("Потерян ответ");
  });
  await connect();
  const lines = current.expense_lines.map(({ id }) => ({
    action: "change", line: { lineId: id }, changes: { imputation: 100 },
  }));
  const preview = await prepare({ changes: { foreignPurchase: true, lines } });
  expect(preview.structuredContent).toMatchObject({ status: "preview", adjustsPayment: false });
  expect((await update(preview)).structuredContent).toMatchObject({ status: "updated", reconciledByRead: true });
  expect(put).toHaveBeenCalledOnce();
});

test("rejects negative rows when replacing an expense schedule", async () => {
  await connect();
  current.expense_lines = current.expense_lines.map((line) => ({ ...line, imputation: 1 }));
  const date = current.date;
  const payments = [{ date, amount: current.total_amount + 20 }, { date, amount: -20 }];
  expect((await prepare({ changes: { payments } })).structuredContent?.status).toBe("rejected");
  expect(put).not.toHaveBeenCalled();
});
