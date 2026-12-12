import { pendingEntries } from "./pending-entries.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createCompanyScope } from "../src/tools/context.js";
import { registerInvoiceTool } from "../src/tools/prepare-invoice.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import original from "./fixtures/invoices/live-update-before.json" with { type: "json" };
import liveChange from "./fixtures/invoices/live-update-after.json" with { type: "json" };
import livePayment from "./fixtures/invoices/live-update-payment.json" with { type: "json" };
import issuedFixture from "./fixtures/invoices/live-update-issued-cleanup.json" with { type: "json" };
import scheduledFixture from "./fixtures/invoices/live-update-schedule.json" with { type: "json" };
import { expectJsonToolResult } from "./tool-result.js";

const key = "tuk_test_fixture";
const customer = { ...original.body.customer, cif: "X1234567L" };
const anotherCustomer = { id: "another-customer", cif: "B00000101", business_name: "Другой клиент" };
const baseInput = {
  profile: "sandbox", invoiceId: original.body.id, changes: { lines: [
    { action: "change", line: { unitPrice: 50 }, changes: { unitPrice: 60 } },
    { action: "remove", line: { lineId: original.body.invoice_lines[1].id } },
    { action: "add", concept: liveChange.body.invoice_lines[1].concept, unitPrice: 30 },
  ] },
};
const saveWithPayment = "Сохранить изменения (сумма к оплате станет 108,90\u00a0€)";
const accept: ElicitResult = { action: "accept", content: { decision: saveWithPayment } };
type Draft = typeof original.body & { footer?: string; epigraph?: string; rectificative_invoice?: { id: string; invoice_number: number; serie?: string } };
let sourceInvoice: Draft;
let series: { name: string }[];
let directory: string;
let client: Client;
let server: StaticToolServer;
let current: Draft;
let listed: Draft[];
let configFile: string;
let incompleteList: boolean;
let activities: { epigraph: string; name: string; default?: boolean; registration_date: string }[];
const put = vi.fn<(options: RequestInit) => Promise<Response>>();

const journalFile = () => join(directory, "pending.json");
const journal = () => readFileSync(journalFile(), "utf8");
const events = () => pendingEntries(journalFile());
const currentAfterSave = () => ({
  ...liveChange.body,
  transactions: liveChange.body.transactions.map((transaction) => ({ ...transaction, amount: liveChange.body.total_amount })),
});
const text = (response: { content?: unknown }) => JSON.stringify(response.content);

function config() {
  const profile = { env: "sandbox", keyEnv: "TEST_T17_KEY", expectedCompanyId: "sandbox-company", allowWrite: true };
  writeFileSync(configFile, JSON.stringify({ default: "sandbox", companies: {
    sandbox: profile, other: profile, readOnly: { ...profile, allowWrite: false }, formOnly: { ...profile, requireElicitation: true },
  } }));
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "tukonta-invoice-update-"));
  configFile = join(directory, "config.json");
  config();
  vi.stubEnv("TUKONTA_MCP_CONFIG", configFile);
  vi.stubEnv("TEST_T17_KEY", key);
  current = structuredClone(original.body);
  sourceInvoice = { ...current, issued: true, id: "source-2", serie: "2026/S", invoice_number: 2 };
  series = [{ name: "S" }];
  listed = [current];
  incompleteList = false;
  activities = [];
  put.mockReset().mockImplementation(async () => {
    current = currentAfterSave();
    return Response.json(current);
  });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, options) => {
    const { pathname, searchParams, hostname } = new URL(String(url));
    expect(hostname).toBe("api-sandbox.tukonta.com");
    expect(new Headers(options?.headers).get("X-API-KEY")).toBe(key);
    if (options?.method === "PUT") {
      expect(pathname).toBe(`/v1/invoices/${current.id}`);
      return put(options);
    }
    expect(options?.method).toBe("GET");
    if (pathname === "/v1/company/") return Response.json({ id: "sandbox-company", business_name: "Sandbox SL", cif: "B00000101", activities, series });
    if (pathname === `/v1/invoices/${sourceInvoice.id}`) return Response.json(sourceInvoice);
    if (pathname === `/v1/invoices/${current.id}`) return Response.json(current);
    if (pathname === `/v1/customers/${customer.id}`) return Response.json(customer);
    if (pathname === `/v1/customers/${anotherCustomer.id}`) return Response.json(anotherCustomer);
    const offset = Number(searchParams.get("offset"));
    if (pathname === "/v1/invoices/") {
      expect(searchParams.get("minDate")).toBe(original.body.date);
      expect(searchParams.get("maxDate")).toBe(original.body.date);
      if (incompleteList && offset > 0) return new Response(null, { status: 400 });
    } else {
      expect(pathname).toBe("/v1/customers/");
    }
    const items = pathname === "/v1/invoices/" ? listed : [customer, anotherCustomer];
    const data = items.slice(offset, offset + 1);
    return Response.json({
      data, pagination: { offset, limit: 1, total: items.length, count: data.length, hasMore: offset + data.length < items.length },
    });
  }));
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

async function connect(handler?: (card: string, schema: unknown) => ElicitResult | Promise<ElicitResult>) {
  await client?.close();
  await server?.close();
  server = new StaticToolServer({ name: "invoice-update-tools", version: "1.0.0" });
  registerInvoiceTool(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(directory)));
  client = new Client({ name: "invoice-update-test", version: "1.0.0" },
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
  return expectJsonToolResult(CallToolResultSchema.parse(await client.callTool({
    name: "prepare_invoice", arguments: { action: "update", ...baseInput, ...overrides },
  }, CallToolResultSchema)));
}

async function update(fields: Record<string, unknown> | undefined, overrides = {}) {
  return expectJsonToolResult(CallToolResultSchema.parse(await client.callTool({
    name: "confirm_operation", arguments: { profile: "sandbox", operationId: fields?.operationId, token: fields?.token, ...overrides },
  }, CallToolResultSchema)));
}

test("показывает было → стало, подтверждает сумму платежа и отправляет полное тело черновика ровно один раз", async () => {
  const form = vi.fn((card: string, schema: unknown) => {
    expect(card).toContain("Компания «Sandbox SL»");
    expect(card).toContain("Тестовая среда");
    expect(card).toContain("Платёж от 03.12.2026");
    expect(schema).toEqual({
      type: "object", required: ["decision"],
      properties: {
        decision: { type: "string", title: "Сохранить изменения в черновике счёта?", enum: [saveWithPayment, "Отмена"] },
      },
    });
    expect(put).not.toHaveBeenCalled();
    return accept;
  });
  await connect(form);
  put.mockImplementationOnce(async () => {
    expect(events().map(({ state }) => state)).toEqual(["sent"]);
    current = currentAfterSave();
    return Response.json(current);
  });
  const preview = await prepare();
  expect(preview.structuredContent).toMatchObject({ status: "preview", beforeCents: 7260, afterCents: 10890, adjustsPayment: true });
  for (const fragment of ["Изменение.", "Удаление.", "Добавление.", "Нет строки →", "→ Строка удалена",
    "50,00", "60,00", "30,00", "72,60", "108,90", "статья доходов: Prestación de servicios (705)"]) {
    expect(text(preview)).toContain(fragment);
  }
  expect(put).not.toHaveBeenCalled();
  expect((await update(preview.structuredContent)).structuredContent).toMatchObject({ status: "updated", reconciledByRead: false });
  expect(form).toHaveBeenCalledOnce();
  expect(JSON.parse(String(put.mock.calls[0][0].body))).toEqual({
    issued: false, date: original.body.date, description: original.body.description, customer: customer.id,
    invoice_lines: [
      { id: original.body.invoice_lines[0].id, concept: original.body.invoice_lines[0].concept, quantity: 1, unit_price: 60,
        vat_rate: 0.21, income_type: "7050000000", retention_rate: 0, surcharge_rate: 0 },
      { concept: liveChange.body.invoice_lines[1].concept, quantity: 1, unit_price: 30, vat_rate: 0.21,
        income_type: "7050000000", retention_rate: 0, surcharge_rate: 0 },
    ],
    transactions: [{ id: original.body.transactions[0].id, date: original.body.date, charged: false, amount: 108.9 }],
  });
  expect((await update(preview.structuredContent)).isError).toBe(true);
  expect(put).toHaveBeenCalledOnce();
  expect(journal()).not.toContain(key);
  expect(journal()).not.toContain(String(preview.structuredContent?.token));
  expect(journal()).not.toContain(original.body.description);
});

test("ищет по клиенту, дате и всем страницам, предлагает выбрать из нескольких черновиков", async () => {
  await connect();
  const lookup = { invoiceId: undefined, lookup: { customerNif: customer.cif, date: original.body.date } };
  listed = [{ ...current, id: "issued-in-list", issued: true }, current];
  expect((await prepare(lookup)).structuredContent).toMatchObject({ status: "preview", id: original.body.id });
  listed.push({ ...current, id: "another-invoice" });
  const multiple = await prepare(lookup);
  expect(multiple.structuredContent?.status).toBe("choose_invoice");
  expect(multiple.structuredContent?.candidates).toMatchObject([{ id: current.id }, { id: "another-invoice" }]);
  incompleteList = true;
  expect(text(await prepare(lookup))).toContain("Не удалось проверить все счета");
  expect(put).not.toHaveBeenCalled();
});

test("показывает неоднозначные строки и просит выбрать", async () => {
  await connect();
  current.invoice_lines[1].unit_price = 50;
  const preview = await prepare();
  expect(text(preview)).toContain("Подходят несколько строк");
  expect(text(preview)).toContain(original.body.invoice_lines[1].id);
  expect(put).not.toHaveBeenCalled();
});

test("обновляет клиента, дату, описание, количество, текст, НДС и статью без изменения графика при том же итоге", async () => {
  await connect(() => ({ action: "accept", content: { decision: "Сохранить изменения" } }));
  const description = "Descripción nueva";
  const date = "2026-12-02";
  const concept = "Concepto nuevo";
  put.mockImplementationOnce(async (options) => {
    const body = JSON.parse(String(options.body));
    expect(body).not.toHaveProperty("transactions");
    expect(body).not.toHaveProperty("serie");
    expect(body.invoice_lines[0]).toMatchObject({ concept, quantity: 2, unit_price: 30.25, vat_rate: 0, income_type: "7000000000" });
    expect(body.invoice_lines[1].id).toBe(original.body.invoice_lines[1].id);
    const lines = [...current.invoice_lines];
    lines[0] = { ...lines[0], ...body.invoice_lines[0], income_type: "product" };
    current = { ...current, date, description, customer: anotherCustomer, invoice_lines: lines };
    return Response.json(current);
  });
  const preview = await prepare({ changes: { description, date, customer: { customerId: anotherCustomer.id }, lines: [
    { action: "change", line: { lineId: current.invoice_lines[0].id },
      changes: { concept, quantity: 2, unitPrice: 30.25, vatRate: 0, incomeType: "продажа товаров" } },
  ] } });
  expect(text(preview)).toContain("«Demo» → «Другой клиент»");
  expect(preview.structuredContent).toMatchObject({ beforeCents: 7260, afterCents: 7260, adjustsPayment: false });
  expect((await update(preview.structuredContent)).structuredContent?.status).toBe("updated");
});

test.each([
  (draft: Draft) => { draft.description = "Изменено в Tukonta"; },
  (draft: Draft) => { draft.invoice_lines[0].id = "external-line-id"; },
  (draft: Draft) => { draft.invoice_lines[0].retention_rate = 0.15; },
  (draft: Draft) => { draft.invoice_lines[0].surcharge_rate = 0.052; },
  (draft: Draft) => { draft.transactions[0].amount = 1; },
  (draft: Draft) => { draft.issued = true; },
])("останавливает запись при изменении исходного снимка между шагами", async (edit) => {
  await connect(() => {
    edit(current);
    return accept;
  });
  const preview = await prepare();
  expect(text(await update(preview.structuredContent))).toContain("Черновик изменили, подготовьте правку заново.");
  expect(put).not.toHaveBeenCalled();
});

test("отказывает для выпущенного счёта и для GET без обязательного поля", async () => {
  await connect();
  current = { ...current, issued: issuedFixture.issued.body.issued };
  expect(text(await prepare())).toContain("Счёт уже выпущен");
  current = { ...current, issued: false };
  delete (current as Partial<Draft>).description;
  expect(text(await prepare())).toContain("неполную карточку черновика");
  expect(put).not.toHaveBeenCalled();
});

test.each(["split", "paid"])("направляет в Tukonta, когда итог изменился, а график %s", async (kind) => {
  await connect();
  if (kind === "split") {
    current = { ...scheduledFixture["scheduled-before"].body, id: current.id };
  } else {
    current.transactions[0].charged = true;
  }
  const preview = await prepare({ changes: { lines: [{ action: "add", concept: "Preparación del informe", unitPrice: 30 }] } });
  expect(text(preview)).toContain("Измените этот черновик в Tukonta");
  expect(put).not.toHaveBeenCalled();
});

test.each<ElicitResult>([
  { action: "decline" },
  { action: "accept", content: { decision: "Отмена" } },
  { action: "accept", content: { decision: "Сохранить изменения" } },
  { action: "accept", content: {} },
])("завершает попытку без PUT, когда подтверждение формы неполное или отменено", async (response) => {
  const form = vi.fn(() => response);
  await connect(form);
  const preview = await prepare();
  expect((await update(preview.structuredContent)).structuredContent?.status).toBe("cancelled");
  expect((await update(preview.structuredContent)).isError).toBe(true);
  expect(form).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
});

test.each([true, false])("после потери ответа сверяет только GET, совпадение %s", async (applied) => {
  await connect(() => accept);
  put.mockImplementationOnce(async () => {
    if (applied) current = currentAfterSave();
    throw new Error(key);
  });
  const preview = await prepare();
  const result = await update(preview.structuredContent);
  expect(result.structuredContent?.status).toBe(applied ? "updated" : "unknown");
  if (applied) expect(text(result)).toContain("проверено по данным Tukonta");
  else expect(text(result)).toContain("Результат операции «Изменить черновик счёта» неизвестен. Проверьте черновик счёта ID");
  expect(JSON.stringify(result) + journal()).not.toContain(key);
  await connect();
  expect((await update(preview.structuredContent)).isError).toBe(true);
  expect(put).toHaveBeenCalledOnce();
});

test.each([true, false])("после перезапуска сверяет неизвестный PUT черновика (правка применена: %s)", async (applied) => {
  await connect();
  put.mockRejectedValueOnce(new TypeError("fetch failed"));
  const preview = await prepare();
  expect((await update(preview.structuredContent)).structuredContent?.status).toBe("unknown");
  expect(events()).toEqual([expect.objectContaining({ before: expect.stringMatching(/^[a-f0-9]{64}$/),
    expected: expect.stringMatching(/^[a-f0-9]{64}$/) })]);
  if (applied) current = currentAfterSave();
  else vi.setSystemTime(Date.now() + 120_000);
  await connect();
  const recovered = await prepare();
  if (applied) expect(text(recovered)).toContain("проверено по данным Tukonta");
  else expect(recovered.structuredContent?.status).toBe("preview");
  expect(text(recovered)).not.toContain("Подтверждено ответом в чате");
  expect(events()).toEqual([]);
  expect(put).toHaveBeenCalledOnce();
});

test("делает сверку при 409 без определённой причины и проверяет ID строк и график в ответе", async () => {
  await connect(() => accept);
  put.mockImplementationOnce(async () => {
    current = currentAfterSave();
    current.transactions[0].amount = 72.6;
    return Response.json({ message: `Неоднозначный ответ ${key}` }, { status: 409 });
  });
  const preview = await prepare();
  const result = await update(preview.structuredContent);
  expect(result.structuredContent?.status).toBe("unknown");
  expect(text(result)).toContain("Неоднозначный ответ [redacted].");
  expect(journal()).not.toContain("rejectionReason");
  expect(JSON.stringify(result) + journal()).not.toContain(key);
  expect(put).toHaveBeenCalledOnce();
});

test("показывает определённую причину HTTP 409 при правке счёта и записывает отказ", async () => {
  await connect(() => accept);
  put.mockResolvedValueOnce(Response.json({ message: `Factura bloqueada ${key}` }, { status: 409 }));
  const preview = await prepare();
  const result = await update(preview.structuredContent);
  expect(result.structuredContent?.status).toBe("rejected");
  expect(text(result)).toContain("Операция «Изменить черновик счёта» не выполнена: Factura bloqueada [redacted].");
  expect(journal()).not.toContain("rejectionReason");
  expect(journal()).not.toContain(key);
});

test.each([false, true])("правит ставки, footer, деятельность и график, в том числе при потере ответа %s", async (lost) => {
  activities = [
    { epigraph: "101", default: true, name: "Consultoría", registration_date: "2020-01-01" },
    { epigraph: "202", name: "Comercio", registration_date: "2020-01-01" },
  ];
  current.footer = "Texto anterior";
  current.epigraph = "101";
  const date = "2027-01-01";
  const payments = [{ date, amount: 40 }, { date: "2027-02-01", amount: 45.9 }];
  const invoiceLines = [
    { action: "change", line: { lineId: current.invoice_lines[0].id }, changes: { retentionRate: 15 } },
    { action: "add", concept: "Consulta extra", unitPrice: 20, retentionRate: 17 },
  ];
  const footer = "Texto nuevo";
  put.mockImplementationOnce(async (options) => {
    const body = JSON.parse(String(options.body));
    expect(body).toMatchObject({
      footer, epigraph: "202",
      invoice_lines: [
        { id: current.invoice_lines[0].id, retention_rate: 0.15 },
        { id: current.invoice_lines[1].id, retention_rate: 0 },
        { concept: "Consulta extra", retention_rate: 0.17 },
      ],
      transactions: payments.map((payment) => ({ ...payment, charged: false })),
    });
    expect(body.transactions.every((payment: object) => !("id" in payment))).toBe(true);
    current = {
      ...current, footer, epigraph: "202", total_amount: 85.9,
      invoice_lines: body.invoice_lines.map((line: Draft["invoice_lines"][number], index: number) =>
        ({ ...line, id: line.id ?? `new-${index}` })),
      transactions: body.transactions.map((transaction: Draft["transactions"][number], index: number) =>
        ({ ...transaction, id: `new-payment-${index}`, company_payment_method: "" })).reverse(),
    };
    if (lost) throw new TypeError("response lost");
    return Response.json(current);
  });
  await connect();
  const preview = await prepare({ changes: { lines: invoiceLines, footer, footerTranslation: "Новый текст", epigraph: "202", payments } });
  expect(preview.structuredContent).toMatchObject({ status: "preview", afterCents: 8590 });
  for (const fragment of ["удержание IRPF 15", "удержание IRPF 17", "Вид деятельности — «Consultoría» («101») → «Comercio» («202»)",
    "«Texto anterior» → В документе: «Texto nuevo» («Новый текст»)", "→ 40,00", "01.01.2027", "01.02.2027"]) {
    expect(text(preview)).toContain(fragment);
  }
  const saved = await update(preview.structuredContent);
  expect(saved.structuredContent).toMatchObject({ status: "updated", reconciledByRead: true });
  expect(put).toHaveBeenCalledOnce();
});

test("отклоняет график с неверной суммой и сохраняет отметку при переносе единственного срока", async () => {
  await connect();
  const date = "2027-01-01";
  const mismatch = await prepare({ changes: { payments: [{ date, amount: 72.59 }] } });
  expect(text(mismatch)).toContain("Сумма платежей должна равняться итогу");
  expect(text(await prepare({ changes: { footer: "Русский текст" } }))).toContain("содержит кириллицу");
  current.transactions[0].charged = true;
  const preview = await prepare({ changes: { dueDate: date } });
  expect(preview.structuredContent?.status).toBe("preview");
  expect(put).not.toHaveBeenCalled();
});

test("реальные ответы Sandbox подтверждают изменение суммы с сохранением даты, ID и способа оплаты", () => {
  const before = livePayment["empty-create"].body;
  const after = livePayment["payment-after"].body;
  expect(after.issued).toBe(false);
  expect(after.transactions).toEqual([{ ...before.transactions[0], amount: after.total_amount }]);
  expect(after.invoice_lines[0].id).toBe(before.invoice_lines[0].id);
  expect(livePayment.cleanup.status).toBe(404);
});

test("проверяет профиль, токен, отсутствие секрета в результатах и останавливается при недоступном журнале", async () => {
  const stderr = vi.spyOn(process.stderr, "write");
  await connect();
  const secret = await prepare({ changes: { description: key } });
  expect(secret.isError).toBe(true);
  expect(text(await prepare({ profile: "readOnly" }))).toContain("разрешено только чтение");
  expect(text(await prepare({ profile: "formOnly" }))).toContain("без формы отключено");
  const preview = await prepare();
  expect(text(preview)).toContain("Сохранить изменения и изменить сумму платежа по коду");
  expect((await update(preview.structuredContent, { profile: "other" })).isError).toBe(true);
  expect((await update(preview.structuredContent, { token: key })).isError).toBe(true);
  expect((await update(preview.structuredContent, { issued: true })).isError).toBe(true);
  mkdirSync(journalFile());
  const failed = await update(preview.structuredContent);
  expect(failed.structuredContent?.error).toMatchObject({ code: "journal" });
  expect(JSON.stringify([secret, preview, failed, stderr.mock.calls])).not.toContain(key);
  expect(put).not.toHaveBeenCalled();
});

test("кириллица в сохраняемом тексте счёта требует перевода или явного исключения", async () => {
  await connect();
  current.invoice_lines[0].concept = "Консультация";
  const request = { changes: { note: "Comentario" } };
  const rejected = await prepare(request);
  expect(rejected.structuredContent?.status).toBe("rejected");
  expect(rejected.structuredContent?.token).toBeUndefined();
  expect(text(rejected)).toContain("Consultoría");
  expect((await prepare({ ...request, keepOriginalText: true })).structuredContent?.status).toBe("preview");
  const translated = await prepare({ changes: { ...request.changes, lines: [{ action: "change", line: { concept: "Консультация" },
    changes: { concept: "Consultoría", conceptTranslation: "Консультация" } }] } });
  expect(text(translated)).toContain("В документе: «Consultoría» («Консультация»)");
  expect(translated.structuredContent?.status).toBe("preview");
});

test("заменяет график по ID, предупреждает об удалении оплаты и проверяет результат чтением", async () => {
  const first = { ...current.transactions[0], amount: 40, charged: true };
  const removed = { ...first, id: "removed", amount: 32.6 };
  current.transactions = [first, removed];
  const payments = [{ id: first.id, date: first.date, amount: 41, charged: true }, { date: "2027-01-15", amount: 31.6 }];
  await connect();
  for (const id of ["unknown", first.id]) {
    const invalid = await prepare({ changes: { payments: [payments[0], { ...payments[1], id }] } });
    expect(invalid.structuredContent?.status).toBe("rejected");
  }
  const preview = await prepare({ changes: { payments } });
  expect(text(preview)).toContain("Удаляется оплаченный платёж «removed»");
  expect(text(preview)).toContain("Меняется сумма оплаченного платежа");
  expect(put).not.toHaveBeenCalled();
  put.mockImplementationOnce(async options => {
    expect(JSON.parse(String(options.body)).transactions).toEqual([payments[0], { ...payments[1], charged: false }]);
    current.transactions = [{ ...first, amount: 41 }, { ...removed, ...payments[1], id: "new-payment", charged: false }];
    return Response.json(current);
  });
  expect((await update(preview.structuredContent)).structuredContent).toMatchObject({ status: "updated", reconciledByRead: true });
});

test("не подтверждает сохранение платежа, если Tukonta присвоила новый ID", async () => {
  const first = current.transactions[0];
  const payment = { id: first.id, amount: first.amount, date: "2027-01-15", charged: true };
  await connect();
  const preview = await prepare({ changes: { payments: [payment] } });
  put.mockImplementationOnce(async () => {
    const response = { ...current, transactions: [{ ...first, ...payment }] };
    current = { ...response, transactions: [{ ...response.transactions[0], id: "unexpected" }] };
    return Response.json(response);
  });
  expect((await update(preview.structuredContent)).structuredContent?.status).toBe("unknown");
  expect(put).toHaveBeenCalledOnce();
});

test("rectificativa проверяет исходный счёт, клиента и серию IVA-OSS и сверяет новую ссылку", async () => {
  await connect();
  const change = () => prepare({ changes: { rectificativeInvoiceId: sourceInvoice.id } });
  expect((await change()).structuredContent?.status).toBe("rejected");
  current.rectificative_invoice = { id: "source-1", invoice_number: 1, serie: "2026/S" };
  sourceInvoice.issued = false;
  expect((await change()).structuredContent?.status).toBe("rejected");
  sourceInvoice.issued = true;
  sourceInvoice.customer = anotherCustomer;
  expect((await change()).structuredContent?.status).toBe("rejected");
  sourceInvoice.customer = customer;
  sourceInvoice.serie = "2026/IVA-OSS";
  expect((await change()).structuredContent?.status).toBe("rejected");
  series.push({ name: "IVA-OSS" }, { name: "RECTIF-IVA-OSS" });
  expect((await change()).structuredContent?.status).toBe("rejected");
  expect((await prepare({ changes: { rectificativeInvoiceId: sourceInvoice.id, serie: "S" } })).structuredContent?.status).toBe("rejected");
  const chooseOss = () => prepare({ changes: { rectificativeInvoiceId: sourceInvoice.id, serie: "IVA-OSS" } });
  const preview = await chooseOss();
  expect(text(preview)).toContain("Исправляет счёт №«2026/S-1» → №«2026/IVA-OSS-2»");
  sourceInvoice.issued = false;
  expect((await update(preview.structuredContent)).structuredContent?.status).toBe("rejected");
  expect(put).not.toHaveBeenCalled();
  sourceInvoice.issued = true;
  const fresh = await chooseOss();
  put.mockImplementationOnce(async options => {
    expect(JSON.parse(String(options.body))).toMatchObject({ issued: false, rectificative_invoice: sourceInvoice.id, serie: "IVA-OSS" });
    current.rectificative_invoice = { id: sourceInvoice.id, invoice_number: 2 };
    current.serie = "IVA-OSS";
    return Response.json(current);
  });
  expect((await update(fresh.structuredContent)).structuredContent).toMatchObject({ status: "updated", reconciledByRead: true });
});

test("checks the original invoice date when updating only the corrective draft date", async () => {
  current.rectificative_invoice = { id: "source-1", invoice_number: 1, serie: "2026/S" };
  sourceInvoice = { ...sourceInvoice, id: "source-1", date: original.body.date };
  await connect();
  expect((await prepare({ changes: { date: "2026-03-05" } })).structuredContent?.status).toBe("rejected");
});

test("the same ID-less invoice schedule does not replace existing payments", async () => {
  current.transactions = current.transactions.map((row) => ({ ...row, company_payment_method: "Transferencia" }));
  const payments = current.transactions.map(({ date, amount, charged }) => ({ date, amount, charged }));
  await connect();
  const result = await prepare({ changes: { payments } });
  expect(result.structuredContent?.status).toBe("rejected");
  expect(text(result)).toContain("Черновик уже содержит эти данные");
  expect(put).not.toHaveBeenCalled();
});

test("an ID-less row in a changed invoice schedule is sent as a new payment", async () => {
  const [before] = current.transactions;
  const payment = { date: "2027-01-15", amount: before.amount, charged: before.charged };
  await connect();
  const preview = await prepare({ changes: { payments: [payment] } });
  expect(preview.structuredContent?.status).toBe("preview");
  put.mockImplementationOnce(async ({ body }) => {
    expect(JSON.parse(String(body)).transactions).toEqual([payment]);
    current.transactions = [{ ...before, ...payment, id: "new-payment" }];
    return Response.json(current);
  });
  expect((await update(preview.structuredContent)).structuredContent?.status).toBe("updated");
  expect(put).toHaveBeenCalledOnce();
});

test("validates signs only for the replacement schedule of a draft", async () => {
  await connect();
  const date = current.date;
  const payments = [{ date, amount: 92.6 }, { date, amount: -20 }];
  expect((await prepare({ changes: { payments } })).structuredContent?.status).toBe("rejected");
  current.transactions = payments.map((row, i) => ({ ...current.transactions[0], ...row, id: String(i) }));
  expect((await prepare({ changes: { note: "Pago" } })).structuredContent?.status).toBe("preview");
});

test("updates a negative schedule on a rectificativa", async () => {
  await connect();
  current.rectificative_invoice = { id: sourceInvoice.id, invoice_number: 2, serie: sourceInvoice.serie };
  current.total_amount = -72.6;
  current.invoice_lines = current.invoice_lines.map((row) => ({ ...row, unit_price: -row.unit_price }));
  current.transactions[0].amount = -72.6;
  const payment = { id: current.transactions[0].id, amount: -72.6, date: "2027-01-01" };
  const preview = await prepare({ changes: { payments: [payment] } });
  expect(preview.structuredContent?.status).toBe("preview");
  put.mockImplementationOnce(async () => {
    current.transactions[0].date = payment.date;
    return Response.json(current);
  });
  expect((await update(preview.structuredContent)).structuredContent?.status).toBe("updated");
  expect(JSON.parse(String(put.mock.calls[0][0].body)).transactions).toMatchObject([payment]);
});

test.each(["company", "invoice"])("REL-2: поздний GET %s первой правки не выдаёт токен после второй правки", async (step) => {
  const path = step === "company" ? "/v1/company/" : `/v1/invoices/${current.id}`;
  await connect(() => accept);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const originalFetch = fetch;
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    if (new URL(url).pathname === path) {
      vi.stubGlobal("fetch", originalFetch);
      entered();
      await blocked;
    }
    return originalFetch(url, options);
  });
  const first = prepare();
  await started;
  const second = await prepare();
  release();
  const stale = await first;
  expect(stale.structuredContent?.token).toBeUndefined();
  expect(text(stale)).toContain("Эту карточку уже нельзя подтвердить");
  expect((await update(second.structuredContent)).structuredContent?.status).toBe("updated");
  expect(put).toHaveBeenCalledTimes(1);
});
