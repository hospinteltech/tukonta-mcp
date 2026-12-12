import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createCompanyScope } from "../src/tools/context.js";
import { registerDocumentTools } from "../src/tools/documents.js";
import { registerIssueInvoice } from "../src/tools/issue-invoice.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import evidence from "./fixtures/invoices/live-issue-sandbox.json" with { type: "json" };
import t26Conflict from "./fixtures/invoices/live-t26-invalid-retention.json" with { type: "json" };
import { expectJsonToolResult } from "./tool-result.js";

const sandboxKey = "tuk_test_T20_fixture";
const productionKey = "tuk_T20_production_fixture";
const date = evidence.normal.request.date;
const invoiceId = evidence.normal.issue.body.id;
const series = evidence.selectedSeries;
const customer = {
  id: "customer-1", business_name: "Ejemplo", cif: "12345678Z",
  address: "Calle Mayor 1", postal_code: "28001", town: "Madrid", region: "Madrid", country_code: "ES",
};
const invoice = {
  id: invoiceId, issued: false, date, total_amount: 60.5, total_tax_base: 50, total_vat_quota: 10.5, customer,
  description: "Consultoría", note: "Pago por transferencia", invoice_number: 0,
  invoice_lines: [{ id: "line-1", concept: "Consultoría", quantity: 1, unit_price: 50, vat_rate: .21,
    retention_rate: 0, surcharge_rate: 0, income_type: "service" }],
  transactions: [{ id: "transaction-1", date, charged: false, amount: 60.5 }],
};
const issued = { ...invoice, ...evidence.normal.read.body };
const action = `Выпустить счёт в серии «${series}» на 60,50\u00a0€`;
const choose = { action: "accept", content: { decision: action } } as const;
const windowHelp = "Откройте чат в приложении, где можно подтвердить действие в окне.";

type ToolResult = z.output<typeof CallToolResultSchema>;
type FormHandler = (message: string, values: string[]) => ElicitResult | Promise<ElicitResult>;
type Series = { name: string; default?: boolean };
type Draft = Omit<typeof invoice, "issued"> & { issued: boolean; serie?: string; rectificative_invoice?: { id: string; invoice_number: number; date: string } };
let directory: string;
let client: Client;
let server: StaticToolServer;
let current: Draft | undefined;
let originalInvoice: Draft & { serie: string } | undefined;
let party: typeof customer;
let availableSeries: Series[];
let candidates: Draft[];
let chronology: Array<{ id: string; issued: boolean; date: string; serie: string }>;
let unavailableAfterPut: boolean;
const put = vi.fn<(options: RequestInit) => Promise<Response>>();
const fetchMock = vi.fn<typeof fetch>();
const rendered = (result: ToolResult) => result.content[0]?.type === "text" ? result.content[0].text : "";
const journal = () => readFileSync(join(directory, "pending.json"), "utf8");

beforeEach(() => {
  vi.setSystemTime(new Date(`${date}T12:00:00Z`));
  directory = mkdtempSync(join(tmpdir(), "tukonta-issue-invoice-"));
  vi.stubEnv("TEST_T20_SANDBOX_KEY", sandboxKey);
  vi.stubEnv("TEST_T20_PRODUCTION_KEY", productionKey);
  const config = join(directory, "config.json");
  writeFileSync(config, JSON.stringify({
    default: "sandbox",
    companies: {
      sandbox: { env: "sandbox", keyEnv: "TEST_T20_SANDBOX_KEY", expectedCompanyId: "company-1", allowWrite: true },
      english: { env: "sandbox", keyEnv: "TEST_T20_SANDBOX_KEY", expectedCompanyId: "company-1",
        allowWrite: true, documentLanguage: "en" },
      "sandbox-form-required": { env: "sandbox", keyEnv: "TEST_T20_SANDBOX_KEY", expectedCompanyId: "company-1",
        allowWrite: true, requireElicitation: true },
      production: { env: "production", keyEnv: "TEST_T20_PRODUCTION_KEY", expectedCompanyId: "company-1",
        allowWrite: true, requireElicitation: false },
      readonly: { env: "sandbox", keyEnv: "TEST_T20_SANDBOX_KEY", expectedCompanyId: "company-1" },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  current = structuredClone(invoice);
  originalInvoice = undefined;
  party = { ...customer };
  availableSeries = [{ name: series, default: true }, { name: "OTRA", default: false }];
  candidates = [];
  chronology = [];
  unavailableAfterPut = false;
  put.mockReset().mockImplementation(async ({ body }) => {
    expect(JSON.parse(journal())).toMatchObject([{ state: "sent", targetId: invoiceId, evidence: {
      total: expect.stringMatching(/^[a-f0-9]{64}$/), serie: expect.stringMatching(/^[a-f0-9]{64}$/),
      date: expect.stringMatching(/^[a-f0-9]{64}$/),
      schedule: expect.stringMatching(/^[a-f0-9]{64}$/), year: expect.stringMatching(/^[a-f0-9]{64}$/),
    } }]);
    const { serie } = JSON.parse(String(body)) as { serie: string };
    if (!current) throw new Error("Missing draft");
    current = {
      ...current, issued: true, invoice_number: issued.invoice_number,
      serie: `${current.date.slice(0, 4)}/${serie}`,
    };
    return Response.json(current);
  });
  fetchMock.mockReset().mockImplementation(async (url, options) => {
    const { hostname, pathname, searchParams } = new URL(String(url));
    expect(new Headers(options?.headers).get("X-API-KEY")).toBe(
      hostname === "api-sandbox.tukonta.com" ? sandboxKey : productionKey,
    );
    if (options?.method === "PUT") {
      expect(pathname).toBe(`/v1/invoices/${invoiceId}`);
      return put(options);
    }
    expect(options?.method).toBe("GET");
    if (pathname === "/v1/company/") {
      return Response.json({ id: "company-1", business_name: "Compañía de prueba", cif: "B00000103", series: availableSeries });
    }
    if (pathname === `/v1/customers/${customer.id}`) return Response.json(party);
    if (originalInvoice && pathname === `/v1/invoices/${originalInvoice.id}`) return Response.json(originalInvoice);
    if (pathname === `/v1/invoices/${invoiceId}`) {
      if (unavailableAfterPut && put.mock.calls.length) return Response.json({}, { status: 403 });
      return current ? Response.json(current) : Response.json({}, { status: 404 });
    }
    expect(pathname).toBe("/v1/invoices/");
    const data = searchParams.get("issued") === "true" ? chronology : candidates;
    return Response.json({ data, pagination: {
      offset: 0, limit: 100, total: data.length, count: data.length, hasMore: false,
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
  rmSync(directory, { recursive: true, force: true });
});

async function connect(handler?: FormHandler) {
  server = new StaticToolServer({ name: "issue-test", version: "1.0.0" });
  const scope = createCompanyScope();
  registerIssueInvoice(server, new OperationPipeline(server, scope, new PendingJournal(directory)));
  registerDocumentTools(server, scope);
  client = new Client({ name: "issue-test", version: "1.0.0" },
    { capabilities: handler ? { elicitation: { form: {} } } : {} });
  if (handler) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    if (params.mode !== "form") throw new Error("Expected form");
    const { decision } = params.requestedSchema.properties;
    if (!("enum" in decision) || !Array.isArray(decision.enum)) throw new Error("Expected choices");
    expect(params.requestedSchema.required).toEqual(["decision"]);
    expect(decision).not.toHaveProperty("default");
    return handler(params.message, decision.enum);
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
}

async function call(name: string, args: Record<string, unknown>, profile = "sandbox") {
  return expectJsonToolResult(await client.request({ method: "tools/call", params: { name, arguments: { profile, ...args } } }, CallToolResultSchema));
}

const prepare = (args = {}, profile = "sandbox") => call("prepare_issue_invoice", { invoiceId, ...args }, profile);
function finish(preview: ToolResult, profile = "sandbox") {
  expect(preview.structuredContent?.status).toBe("preview");
  return call("confirm_operation", {
    operationId: preview.structuredContent?.operationId, token: preview.structuredContent?.token,
  }, profile);
}

test("выпуск rectificativa с отрицательным итогом показывает исходный счёт и использует серию IVA-OSS", async () => {
  originalInvoice = { ...invoice, id: "original-1", issued: true, invoice_number: 14, serie: "2026/IVA-OSS" };
  current = {
    ...invoice, total_amount: -60.5, total_tax_base: -50, total_vat_quota: -10.5,
    rectificative_invoice: { id: originalInvoice.id, invoice_number: 14, date },
    invoice_lines: [{ ...invoice.invoice_lines[0], unit_price: -50 }],
    transactions: [{ ...invoice.transactions[0], amount: -60.5 }],
  };
  availableSeries.push({ name: "RECTIF-IVA-OSS" });
  await connect((message, [decision]) => {
    expect(message).toContain(`Исправляет счёт №«2026/IVA-OSS-14» от 04.12.2026`);
    return { action: "accept", content: { decision } };
  });
  expect(rendered(await prepare({ serie: series }, "production"))).toContain("выберите серию IVA-OSS");
  const preview = await prepare({}, "production");
  expect(rendered(preview)).toContain("Исправляет счёт №«2026/IVA-OSS-14»");
  expect((await finish(preview, "production")).structuredContent?.status).toBe("issued");
  expect(JSON.parse(String(put.mock.calls[0][0].body))).toMatchObject({
    issued: true, serie: "RECTIF-IVA-OSS", rectificative_invoice: originalInvoice.id, invoice_lines: [{ unit_price: -50 }],
  });
});

test("предупреждает о ставке IRPF 12% и объясняет отказ выпуска с номером строки", async () => {
  current = {
    ...invoice, total_amount: 54.5, transactions: [{ ...invoice.transactions[0], amount: 54.5 }], invoice_lines: [{ ...invoice.invoice_lines[0], retention_rate: 0.12 }],
  };
  put.mockResolvedValueOnce(Response.json({
    message: `Tipo de retención no permitido en la línea ${t26Conflict.issue.refusal.line}`,
  }, { status: t26Conflict.issue.status }));
  await connect();
  const preview = await prepare();
  expect(rendered(preview)).toContain("При выпуске Tukonta может не принять ставку 12");
  expect(put).not.toHaveBeenCalled();
  const result = await finish(preview);
  expect(result.structuredContent?.status).toBe("rejected");
  expect(rendered(result)).toContain("Строка 1. Tukonta отклонила ставку удержания IRPF.");
  expect(put).toHaveBeenCalledOnce();
});

test("выпуск в единственной серии по умолчанию показывает карточку, выполняет один PUT и сохраняет строки", async () => {
  await connect((message, values) => {
    expect(message).toContain("PRODUCTION");
    expect(message).toContain("После выпуска действуют ограничения на правку и отмену счёта.");
    expect(values).toEqual([action, "Отмена"]);
    return choose;
  });
  const preview = await prepare({}, "production");
  const text = rendered(preview);
  for (const word of ["PRODUCTION", "Compañía de prueba", "Ejemplo", "NIF «12345678Z»", "Calle Mayor 1",
    "04.12.2026", "Consultoría", "База", "НДС", "Итого", series, "Номер будет присвоен при выпуске", "Hacienda (TicketBAI)"]) {
    expect(text).toContain(word);
  }
  expect(put).not.toHaveBeenCalled();
  const result = await finish(preview, "production");
  expect(result.structuredContent).toMatchObject({ status: "issued", id: invoiceId, confirmation: "elicitation" });
  expect(rendered(result)).toContain(`Счёт №«${issued.serie}-1» выпущен`);
  expect(put).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String(put.mock.calls[0][0].body));
  expect(body).toMatchObject({ issued: true, serie: series, customer: customer.id, date,
    description: invoice.description, note: invoice.note, invoice_lines: [{ id: "line-1", concept: "Consultoría" }] });
  expect(body).not.toHaveProperty("transactions");
  expect((await finish(preview, "production")).isError).toBe(true);
  expect(rendered(await prepare({}, "production"))).toContain("Счёт уже выпущен");
  expect(put).toHaveBeenCalledTimes(1);
  for (const secret of [productionKey, sandboxKey, String(preview.structuredContent?.token)]) {
    expect(journal()).not.toContain(secret);
    expect(rendered(preview) + rendered(result)).not.toContain(secret);
  }
});

test.each([false, true])("несколько серий с default=%s требуют выбора", async (isDefault) => {
  availableSeries = [{ name: series, default: isDefault }, { name: "OTRA", default: isDefault }];
  await connect();
  const pick = await prepare();
  expect(pick.structuredContent).toMatchObject({ status: "choose_series", series: [series, "OTRA"], id: invoiceId });
  expect(pick.structuredContent).not.toHaveProperty("token");
  const selected = await prepare({ serie: "OTRA" });
  expect(rendered(selected)).toContain("Серия — «OTRA»");
  const invalid = await prepare({ serie: "DESCONOCIDA" });
  expect(invalid.isError).toBe(true);
  expect(rendered(invalid)).toContain(`Доступные серии — «${series}», «OTRA»`);
});

test("единственная серия подходит и без default, известный номер показан в действии", async () => {
  availableSeries = [{ name: series }];
  current = { ...invoice, invoice_number: 17 };
  await connect();
  const preview = await prepare();
  expect(rendered(preview)).toContain("Номер счёта — «17»");
  expect(rendered(preview)).toContain("Выпустить счёт №«17»");
});

test("поиск по клиенту, дате и итогу возвращает только черновики и требует выбрать один", async () => {
  await connect();
  const lookup = { customerId: customer.id, date, total: 60.5 };
  expect(rendered(await call("prepare_issue_invoice", { lookup }))).toContain("Подходящий черновик счёта не найден");
  candidates = [invoice, { ...issued, id: "already-issued" }, { ...invoice, id: "another-draft" }];
  const pick = await call("prepare_issue_invoice", { lookup });
  expect(pick.structuredContent).toMatchObject({ status: "choose_document", candidates: [{ id: invoiceId }, { id: "another-draft" }] });
  candidates.pop();
  expect((await call("prepare_issue_invoice", { lookup })).structuredContent).toMatchObject({ status: "preview", id: invoiceId });
});

test.each([
  ["нет счёта", undefined, "Счёт не найден"],
  ["выпущен", issued, "Счёт уже выпущен"],
  ["нулевой итог", { ...invoice, total_amount: 0 }, "Итог счёта должен быть больше нуля"],
  ["отрицательный итог", { ...invoice, total_amount: -1 }, "Итог счёта должен быть больше нуля"],
  ["дата в будущем", { ...invoice, date: evidence.futureDate.request.date }, "с датой в будущем"],
] as const)("подготовка отклоняет случай «%s»", async (_label, edited, text) => {
  current = edited;
  await connect();
  const result = await prepare();
  expect(result.isError).toBe(true);
  expect(rendered(result)).toContain(text);
  expect(put).not.toHaveBeenCalled();
});

test.each(["address", "postal_code", "town", "region", "country_code"] as const)("неполный адрес, поле %s", async (field) => {
  party[field] = " ";
  await connect();
  expect(rendered(await prepare())).toContain("не хватает адреса, дополните его в Tukonta");
  expect(put).not.toHaveBeenCalled();
});

test.each(["", "12345678A", "A1234"])("пустой, неверный или неполный испанский NIF %s блокирует выпуск", async (nif) => {
  party.cif = nif;
  await connect();
  expect(rendered(await prepare())).toContain("нет полного действительного NIF");
  expect(put).not.toHaveBeenCalled();
});

test("серия для большей даты учитывается в том же году и перечитывается после подтверждения", async () => {
  current = { ...invoice, date: evidence.earlierDate.request.date };
  const last = { id: "newer", issued: true, date, serie: issued.serie };
  chronology = [last, { ...last, id: "later-other", serie: `${date.slice(0, 4)}/OTRA` }];
  await connect(() => {
    chronology.push(last);
    return choose;
  });
  expect(rendered(await prepare())).toContain(`раньше последнего выпущенного счёта серии «${series}»`);
  chronology.shift();
  const preview = await prepare();
  expect(rendered(await finish(preview))).toContain("Подготовьте выпуск заново");
  expect(put).not.toHaveBeenCalled();
});

test.each(["sandbox", "english"])("кириллица в строке, описании и примечании требует явного согласия (%s)", async (profile) => {
  await connect();
  for (const draft of [
    { ...invoice, invoice_lines: invoice.invoice_lines.map((line) => ({ ...line, concept: "Услуги" })) },
    { ...invoice, description: "Консультация" },
    { ...invoice, note: "Оплата" },
  ]) {
    current = draft;
    expect(rendered(await prepare({}, profile))).toContain("содержит кириллицу");
  }
  expect((await prepare({ keepOriginalText: true }, profile)).structuredContent?.status).toBe("preview");
});

test.each(["document", "customer", "series"] as const)("изменение %s после подтверждения останавливает PUT", async (target) => {
  await connect(() => {
    if (target === "document") current = { ...invoice, note: "Otra nota" };
    if (target === "customer") party.town = "Barcelona";
    if (target === "series") availableSeries[0].default = false;
    return choose;
  });
  const result = await finish(await prepare());
  expect(rendered(result)).toContain("Подготовьте выпуск заново");
  expect(put).not.toHaveBeenCalled();
});

test.each<ElicitResult | Error>([
  { action: "accept", content: { decision: "Отмена" } },
  { action: "decline" },
  { action: "accept", content: {} },
  new Error("form unavailable"),
])("production отменяет после отказа, отсутствия выбора или ошибки формы (%j)", async (answer) => {
  await connect(() => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const preview = await prepare({}, "production");
  expect(preview.structuredContent).not.toHaveProperty("shortCode");
  expect(rendered(await finish(preview, "production"))).toContain(windowHelp);
  expect((await finish(preview, "production")).isError).toBe(true);
  expect(put).not.toHaveBeenCalled();
});

test("production без формы при requireElicitation:false не готовит выпуск и не принимает токен Sandbox", async () => {
  await connect();
  const sandbox = await prepare();
  expect(sandbox.structuredContent).toMatchObject({ confirmation: "chat", shortCode: expect.any(String) });
  expect(rendered(await prepare({}, "production"))).toContain(windowHelp);
  expect(rendered(await finish(sandbox, "production"))).toContain(windowHelp);
  expect((await prepare({}, "sandbox-form-required")).isError).toBe(true);
  expect((await prepare({}, "readonly")).isError).toBe(true);
  expect(put).not.toHaveBeenCalled();
});

test("карточка с кодом показывает местное время, сохраняя ISO в expiresAt", async () => {
  await connect();
  const reply = await prepare();
  const expiresAt = reply.structuredContent?.expiresAt;
  expect(expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/u);
  const localTime = new Date(String(expiresAt)).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  expect(rendered(reply)).toContain(`Код действует до ${localTime}.`);
  expect(rendered(reply)).toMatch(/Код действует до \d{2}:\d{2}/u);
  expect(rendered(reply)).not.toContain("UTC");
});

test("успешный выпуск в Sandbox при разрешённом подтверждении в чате", async () => {
  await connect();
  const card = await prepare();
  expect(rendered(card)).toContain(`по коду ${String(card.structuredContent?.shortCode)}`);
  const result = await finish(card);
  expect(rendered(result)).toContain("Подтверждено ответом в чате");
  expect(put).toHaveBeenCalledTimes(1);
});

test("409 с уже выпущенным pending фиксирует confirmed и запрещает повтор; чтение показывает переход в accepted", async () => {
  const { invoice_number } = issued;
  current = { ...invoice };
  put.mockImplementationOnce(async () => {
    current = { ...issued };
    return Response.json({ ticketbai_pending: true, invoice: { id: invoiceId, issued: true, invoice_number, ticketbai_status: "pending" } },
      { status: 409 });
  });
  await connect();
  const preview = await prepare();
  const result = await finish(preview);
  expect(result.structuredContent).toMatchObject({ status: "issued", ticketbaiStatus: "pending" });
  expect(rendered(result)).toContain("ожидает подтверждения Hacienda");
  expect(rendered(result)).toContain("покажи счёт");
  expect(JSON.parse(journal())).toEqual([]);
  expect((await finish(preview)).isError).toBe(true);
  Object.assign(current!, { ticketbai_status: "pending" });
  expect(rendered(await call("get_document", { kind: "invoice", id: invoiceId }))).toContain("счёт ожидает подтверждения");
  Object.assign(current!, { ticketbai_status: "accepted" });
  expect(rendered(await call("get_document", { kind: "invoice", id: invoiceId }))).toContain("счёт принят");
  expect(put).toHaveBeenCalledTimes(1);
});

test.each([
  [{ message: "No se puede emitir otra factura mientras la factura 626/2026 esté pendiente de confirmación de Hacienda." },
    "Другой счёт №«626/2026» ещё ожидает подтверждения Hacienda"],
  [{ message: "Hacienda no ha respondido", invoice: { id: invoiceId, issued: false } }, "Счёт остался черновиком"],
] as const)("409 с однозначным отказом оставляет черновик (%j)", async (payload, message) => {
  put.mockResolvedValueOnce(Response.json(payload, { status: 409 }));
  await connect();
  const preview = await prepare();
  expect(rendered(await finish(preview))).toContain(message);
  expect(journal()).not.toContain("rejectionReason");
  expect((await finish(preview)).isError).toBe(true);
  expect(current?.issued).toBe(false);
  expect(put).toHaveBeenCalledTimes(1);
});

test("get_document показывает черновик с invoice_number: 0 без номера", async () => {
  await connect();
  const reply = await call("get_document", { kind: "invoice", id: invoiceId });
  expect(rendered(reply)).toContain(`Черновик счёта от 04.12.2026.`);
  expect(rendered(reply)).not.toContain("Счёт 0");
});

test("get_document и результат выпуска поясняют not_sent", async () => {
  put.mockImplementationOnce(async () => {
    current = { ...issued };
    Object.assign(current, { ticketbai_status: "not_sent" });
    return Response.json(current);
  });
  await connect();
  const result = await finish(await prepare());
  expect(rendered(result)).toContain("Нет подтверждения отправки счёта в Hacienda. Сверьте статус в Tukonta");
  expect(rendered(await call("get_document", { kind: "invoice", id: invoiceId }))).toContain("Сверьте статус в Tukonta");
});

test.each(["issued", "draft", "unavailable"] as const)("потерянный ответ сверяется чтением (%s), второй PUT запрещён", async (state) => {
  unavailableAfterPut = state === "unavailable";
  put.mockImplementationOnce(async () => {
    if (state === "issued") current = { ...issued };
    throw new TypeError("fetch failed");
  });
  await connect();
  const preview = await prepare();
  const anotherPreview = await prepare();
  const result = await finish(preview);
  const completed = state === "issued";
  expect(result.structuredContent).toMatchObject({ status: completed ? "issued" : "unknown" });
  if (!completed) expect(rendered(result)).toMatch(/prepare_issue_invoice.*invoiceId.*operationId.*resolvePending/u);
  expect(rendered(result)).toContain(completed ? "выпущен (сверено по чтению)" : `Проверьте счёт ID «${invoiceId}» в Tukonta`);
  expect((await finish(preview)).isError).toBe(true);
  expect(rendered(await finish(anotherPreview))).toContain(completed ? "Счёт уже выпущен"
    : state === "draft" ? "Tukonta ещё может обрабатывать прошлую операцию." : "Не удалось проверить");
  if (state === "draft") {
    expect(rendered(await prepare())).toContain("Повторите через пару минут");
    expect(JSON.parse(journal())).toHaveLength(1);
    vi.setSystemTime(Date.now() + 120_000);
    await client.close();
    await server.close();
    await connect();
    expect((await prepare()).structuredContent?.status).toBe("preview");
    expect(JSON.parse(journal())).toEqual([]);
  }
  expect(put).toHaveBeenCalledTimes(1);
});

test("после перезапуска предпросмотр снимает unknown, если счёт уже выпущен", async () => {
  await connect();
  put.mockRejectedValueOnce(new TypeError("fetch failed"));
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  expect(JSON.parse(journal())).toHaveLength(1);
  current = { ...issued };
  await client.close();
  await server.close();
  await connect();
  const recovered = await prepare();
  expect(rendered(recovered)).toContain("выпущен (сверено по чтению)");
  expect(rendered(recovered)).not.toContain("Подтверждено ответом в чате");
  expect(JSON.parse(journal())).toEqual([]);
  expect(put).toHaveBeenCalledOnce();
});

test("неподходящий и просроченный токен не выпускают счёт", async () => {
  await connect();
  const preview = await prepare();
  expect((await call("confirm_operation", { operationId: preview.structuredContent?.operationId, token: "wrong" })).isError).toBe(true);
  vi.setSystemTime(new Date(`${date}T12:06:00Z`));
  expect((await finish(preview)).isError).toBe(true);
  expect(put).not.toHaveBeenCalled();
});

test("дата выпуска проверяется по Мадриду при переходе через полночь", async () => {
  await connect();
  vi.setSystemTime(new Date(`${date}T23:30:00Z`));
  current = { ...invoice, date: evidence.futureDate.request.date };
  expect((await prepare()).structuredContent?.status).toBe("preview");
});

test("повреждение журнала после предпросмотра прерывает выпуск", async () => {
  await connect(() => {
    writeFileSync(join(directory, "pending.json"), "invalid journal", { mode: 0o600 });
    return choose;
  });
  const result = await finish(await prepare());
  expect(result).toMatchObject({ isError: true, structuredContent: { status: "unknown" } });
  expect(rendered(result)).toContain("Журнал незавершённых операций повреждён");
  expect(put).not.toHaveBeenCalled();
});

test.each([
  { total_amount: 100, total_tax_base: 100, total_vat_quota: 0,
    invoice_lines: [{ ...invoice.invoice_lines[0], unit_price: 100, vat_rate: 0 }],
    transactions: [{ ...invoice.transactions[0], amount: 120 }, { ...invoice.transactions[0], id: "other", amount: -20 }] },
  { total_amount: 60.51 },
  { transactions: [{ ...invoice.transactions[0], amount: 60.51 }] },
  { total_tax_base: 0 },
  { total_vat_quota: 60.5 },
  { total_tax_base: 0, total_vat_quota: 60.5 },
])("rejects an inconsistent invoice before issuance (%j)", async (change) => {
  current = { ...invoice, ...change };
  await connect();
  const result = await prepare();
  expect(result.structuredContent?.status).toBe("rejected");
  expect(rendered(result)).toContain("Не удалось проверить суммы счёта.");
  expect(put).not.toHaveBeenCalled();
});

test.each([
  [200, { serie: "2026/OTRA" }], [409, { total_amount: 61 }],
  ["read", { transactions: [{ ...invoice.transactions[0], charged: true }] }],
  ["read", { date: "2025-03-01" }], ["read", { date: "2026-12-03" }],
] as const)("keeps issuance unknown when the %s result differs", async (mode, change) => {
  const wrong = { ...invoice, ...issued, ...change, transactions: "transactions" in change
    ? [...change.transactions] : invoice.transactions };
  put.mockImplementationOnce(async () => {
    current = wrong;
    if (mode === "read") throw new TypeError("fetch failed");
    return mode === 409
      ? Response.json({ ticketbai_pending: true, invoice: wrong }, { status: 409 })
      : Response.json(wrong);
  });
  await connect();
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect(put).toHaveBeenCalledOnce();
});

test("treats a different year in the PUT response as a mismatch even if GET could verify issuance", async () => {
  put.mockImplementationOnce(async () => {
    current = { ...issued, date, transactions: invoice.transactions };
    return Response.json({ ...current, date: "2025-03-01" });
  });
  await connect();
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  expect(JSON.parse(journal())).toMatchObject([{ state: "unknown", targetId: invoiceId }]);
  expect((await prepare()).structuredContent).toMatchObject({ status: "issued", recovered: true });
  expect(put).toHaveBeenCalledOnce();
});

test("keeps issuance unknown when the PUT returns a series prefixed with the wrong year", async () => {
  const draft = { ...invoice, date: "2026-03-01", transactions: [{ ...invoice.transactions[0], date: "2026-03-01" }] };
  current = draft;
  availableSeries = [{ name: "DEMO" }];
  put.mockImplementationOnce(async () => {
    current = { ...draft, issued: true, invoice_number: issued.invoice_number, serie: "2025/DEMO" };
    return Response.json(current);
  });
  await connect();
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  expect(JSON.parse(journal())).toMatchObject([{ state: "unknown", targetId: invoiceId }]);
  await client.close();
  await server.close();
  await connect();
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect(JSON.parse(journal())).toMatchObject([{ state: "unknown", targetId: invoiceId }]);
  expect(put).toHaveBeenCalledOnce();
});

test.each([issued.serie, series])("uses GET to verify issuance if the response omits the series (%s)", async (serie) => {
  put.mockImplementationOnce(async () => {
    current = { ...issued, serie };
    return Response.json({ ...issued, serie: undefined });
  });
  await connect();
  const result = await finish(await prepare());
  expect(result.structuredContent).toMatchObject({ status: "issued", reconciledByRead: true });
});

test.each(["year", "date"])("cannot reconcile an older issue journal row without the document %s", async (field) => {
  put.mockRejectedValueOnce(new TypeError("fetch failed"));
  await connect();
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  const [entry] = JSON.parse(journal());
  delete entry.evidence[field];
  writeFileSync(join(directory, "pending.json"), JSON.stringify([entry]));
  current = { ...issued };
  await client.close();
  await server.close();
  await connect();
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect(put).toHaveBeenCalledOnce();
});

test("blocks issuance of a rectificativa dated before the original", async () => {
  originalInvoice = { ...invoice, id: "original-1", issued: true, invoice_number: 14, serie: "2026/SERIE-DEMO", date: "2026-12-05" };
  current = { ...invoice, rectificative_invoice: { id: originalInvoice.id, invoice_number: 14, date: originalInvoice.date } };
  await connect();
  expect((await prepare()).structuredContent?.status).toBe("rejected");
  expect(put).not.toHaveBeenCalled();
});

test.each([{ "Retry-After": "120" }, {}] as Record<string, string>[])("returns the write rate limit deadline (%j)", async (headers) => {
  put.mockResolvedValueOnce(new Response(null, { status: 429, headers }));
  await connect();
  const result = await finish(await prepare());
  expect(result.structuredContent?.status).toBe("rejected");
  expect(result.structuredContent?.retryAfterSec).toBe(headers["Retry-After"] ? 120 : undefined);
  if (headers["Retry-After"]) expect(rendered(result)).toContain("120");
  expect(JSON.parse(journal())).toEqual([]);
  expect(put).toHaveBeenCalledOnce();
});

test.each([
  ["Tukonta está en mantenimiento.", "60", "rejected"],
  ["Tukonta está en mantenimiento.", undefined, "unknown"],
  [undefined, "120", "unknown"],
  ["Otro error.", "120", "unknown"],
] as const)("distinguishes maintenance from an ambiguous 503 (%s, %s)", async (message, retry, expected) => {
  const headers: Record<string, string> = retry ? { "Retry-After": retry } : {};
  put.mockResolvedValueOnce(message
    ? Response.json({ message }, { status: 503, headers })
    : new Response(null, { status: 503, headers }));
  await connect();
  const result = await finish(await prepare());
  expect(result.structuredContent?.status).toBe(expected);
  expect(JSON.parse(journal())).toHaveLength(expected === "unknown" ? 1 : 0);
  if (expected === "rejected") {
    expect(result.structuredContent?.retryAfterSec).toBe(60);
    expect(rendered(result)).toContain("Tukonta на обслуживании. До повторной попытки — 1 минута.");
  }
  expect(put).toHaveBeenCalledOnce();
});

test("shows the significant digits of invoice quantities and rates in the card", async () => {
  current = {
    ...invoice,
    invoice_lines: [{ ...invoice.invoice_lines[0], quantity: 1.0000123456789, vat_rate: 0.210000123456789 }],
  };
  await connect();
  const text = rendered(await prepare());
  expect(text).toContain("1,0000123456789");
  expect(text).toContain("21,0000123456789");
});


test("the issuance mock keeps the amounts and schedule of the invoice under test", async () => {
  current = {
    ...invoice, total_amount: 121, total_tax_base: 100, total_vat_quota: 21,
    invoice_lines: [{ ...invoice.invoice_lines[0], quantity: 2 }],
    transactions: [{ ...invoice.transactions[0], amount: 121 }],
  };
  await connect();
  expect((await finish(await prepare({ serie: "OTRA" }))).structuredContent).toMatchObject({
    status: "issued", number: "2026/OTRA-1", reconciledByRead: false,
  });
  const result = await call("get_document", { kind: "invoice", id: invoiceId });
  expect(result.structuredContent?.document).toMatchObject({ total_amount: 121, transactions: [{ amount: 121 }] });
});

test("does not allow another PUT after an acknowledged issuance with an unreadable response", async () => {
  put.mockResolvedValueOnce(new Response("unreadable", { status: 200 }));
  await connect();
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  const entries = JSON.parse(journal());
  expect(entries).toMatchObject([{ acknowledged: true }]);
  expect(entries[0].evidence).not.toHaveProperty("acknowledged");
  vi.setSystemTime(Date.now() + 180_000);
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect(put).toHaveBeenCalledOnce();
});

test("a draft with another date in the same year cannot clear an unknown issuance", async () => {
  put.mockImplementationOnce(async () => {
    current = { ...invoice, date: "2026-12-03" };
    throw new TypeError("fetch failed");
  });
  await connect();
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  vi.setSystemTime(Date.now() + 120_000);
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect(JSON.parse(journal())).toHaveLength(1);
  expect(put).toHaveBeenCalledOnce();
});

test.each([200, 409])("requires a dated readback when the %i issuance response lacks the date", async (status) => {
  const undated = { ...issued, date: undefined };
  put.mockImplementationOnce(async () => {
    current = issued;
    fetchMock.mockResolvedValueOnce(Response.json(undated));
    return Response.json(status === 409 ? { ticketbai_pending: true, invoice: undated } : undated, { status });
  });
  await connect();
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  expect(String(fetchMock.mock.lastCall?.[0])).toContain("/invoices/" + invoiceId);
  expect(fetchMock.mock.lastCall?.[1]?.method).toBe("GET");
  expect((await prepare()).structuredContent).toMatchObject({ status: "issued", recovered: true });
  expect(put).toHaveBeenCalledOnce();
});
