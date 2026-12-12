import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createCompanyScope } from "../src/tools/context.js";
import { registerDocumentTools } from "../src/tools/documents.js";
import { registerInvoiceCorrections } from "../src/tools/invoice-corrections.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import issuedUpdate from "./fixtures/invoices/live-t29-issued-update.json" with { type: "json" };
import rectificative from "./fixtures/invoices/live-t29-rectificative.json" with { type: "json" };
import undo from "./fixtures/invoices/live-t29-undo.json" with { type: "json" };
import { expectJsonToolResult } from "./tool-result.js";

const { date } = undo;
const customer = { id: "customer-1", business_name: "Ejemplo", cif: "12345678Z", has_surcharge: true };
const newCustomer = { id: "customer-2", business_name: "Nuevo cliente", cif: "X1234567L", has_surcharge: false };
const activities = [
  { epigraph: "184500", name: "Consultoría", registration_date: "2026-01-01", default: true },
  { epigraph: "165230", name: "Comercio", registration_date: "2026-01-01" },
];
const original = {
  ...undo.steps.firstIssue.read, id: "invoice-1", date, customer, note: "", footer: "", description: "Consultoría",
  total_amount: issuedUpdate.initialTotal, invoice_lines: [
    { id: "line-1", concept: "Consultoría", quantity: 1, unit_price: 100, vat_rate: .21, retention_rate: .15, surcharge_rate: 0, income_type: "service" },
  ], transactions: [{ id: "payment-1", date, amount: 106, charged: false }],
};
const other = { ...original, id: "invoice-2", invoice_number: undo.steps.lastIssue.read.invoice_number };
const selection = { invoiceId: original.id };
const correction = { description: "Descuento", lines: [{ concept: "Descuento", unitPrice: -50, vatRate: 21, retentionRate: 15 }] };
const movedDueDate = "2026-12-31";

let directory: string;
let client: Client;
let server: StaticToolServer;
let companySeries: { name: string; default?: boolean }[];
let companyActivities: unknown;
let documents: Map<string, Record<string, unknown>>;
let failRead: boolean;
const mutate = vi.fn<(path: string, method: string, body: Record<string, unknown> | undefined) => Response>();
const nextRectificative = (body: Record<string, unknown>, id = "rectif-1") => ({
  ...rectificative.draft, id, date: body.date ?? rectificative.draft.date, description: body.description, customer,
  invoice_lines: (body.invoice_lines as object[]).map((line, index) => ({ id: `rect-line-${index}`, surcharge_rate: 0, retention_rate: 0, ...line })),
  rectificative_invoice: { ...rectificative.draft.rectificative_invoice, id: original.id },
});

function applyPatch(id: string, body: Record<string, unknown>) {
  const prior = documents.get(id);
  const updated: Record<string, unknown> = { ...prior, ...body, ...(body.customer === newCustomer.id && { customer: newCustomer }) };
  if (Array.isArray(body.transactions)) {
    updated.transactions = body.transactions.map((payment: object, index: number) => ({ id: `payment-${index + 1}`, ...payment }));
  }
  documents.set(id, updated);
  return Response.json(updated);
}

beforeEach(() => {
  vi.setSystemTime(new Date(`${date}T12:00:00Z`));
  directory = mkdtempSync(join(tmpdir(), "tukonta-t29-"));
  vi.stubEnv("T29_SANDBOX_KEY", "tuk_test_fake_t29");
  vi.stubEnv("T29_PRODUCTION_KEY", "tuk_fake_t29");
  const config = join(directory, "config.json");
  writeFileSync(config, JSON.stringify({
    default: "sandbox",
    companies: {
      sandbox: { env: "sandbox", keyEnv: "T29_SANDBOX_KEY", allowWrite: true, expectedCompanyId: "company-1" },
      production: { env: "production", keyEnv: "T29_PRODUCTION_KEY", allowWrite: true, expectedCompanyId: "company-1" },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  documents = new Map([[original.id, structuredClone(original)]]);
  companySeries = rectificative.availableSeries.map((name) => ({ name }));
  companyActivities = activities;
  failRead = false;
  mutate.mockReset().mockImplementation((path, method, body) => {
    if (method === "POST") {
      expect(path).toBe("/v1/invoices/");
      const created = nextRectificative(body!);
      documents.set(created.id, created);
      return Response.json(created);
    }
    const match = /\/invoices\/([^/]+)(\/undo)?$/.exec(path);
    expect(match).toBeTruthy();
    if (match?.[2]) return applyPatch(match[1], { issued: false, invoice_number: 0, serie: "" });
    return applyPatch(match![1], body!);
  });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    if (init?.method !== "GET") {
      return mutate(pathname, init?.method ?? "", init?.body == null ? undefined : JSON.parse(String(init.body)));
    }
    if (pathname === "/v1/company/") {
      return Response.json({ id: "company-1", business_name: "Compañía de prueba", cif: "B00000103", series: companySeries, activities: companyActivities });
    }
    if (pathname === `/v1/customers/${customer.id}`) return Response.json(customer);
    if (pathname === `/v1/customers/${newCustomer.id}`) return Response.json(newCustomer);
    if (pathname === "/v1/customers/") {
      return Response.json({ data: [newCustomer], pagination: { offset: 0, limit: 100, total: 1, count: 1, hasMore: false } });
    }
    if (failRead) return Response.json({}, { status: 403 });
    if (pathname === "/v1/invoices/") {
      const issued = searchParams.get("issued");
      const data = [...documents.values()].filter((item) =>
        (issued === null || String(item.issued) === issued) &&
        (!searchParams.has("minDate") || String(item.date) >= searchParams.get("minDate")!) &&
        (!searchParams.has("maxDate") || String(item.date) <= searchParams.get("maxDate")!));
      return Response.json({ data, pagination: { offset: 0, limit: 100, total: data.length, count: data.length, hasMore: false } });
    }
    const data = documents.get(pathname.split("/").at(-1) ?? "");
    return data ? Response.json(data) : Response.json({}, { status: 404 });
  }));
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

async function connect(confirmation?: "accept" | "decline") {
  server = new StaticToolServer({ name: "invoice-corrections", version: "1.0.0" });
  const scope = createCompanyScope();
  registerInvoiceCorrections(server, new OperationPipeline(server, scope, new PendingJournal(directory)));
  registerDocumentTools(server, scope);
  client = new Client({ name: "invoice-corrections-test", version: "1.0.0" },
    { capabilities: confirmation ? { elicitation: { form: {} } } : {} });
  if (confirmation) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    if (params.mode !== "form" || !params.requestedSchema.properties.decision) throw Error("Missing form");
    const decision = params.requestedSchema.properties.decision;
    expect(params.message).toContain("PRODUCTION");
    expect(params.message).toContain("номер освободится");
    if (confirmation === "decline") return { action: "decline" };
    if (!("enum" in decision) || !Array.isArray(decision.enum)) throw Error("Missing choice");
    return { action: "accept", content: { decision: decision.enum[0] } };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
}

async function call(name: string, args: Record<string, unknown>, profile = "sandbox") {
  return expectJsonToolResult(await client.request({ method: "tools/call", params: { name, arguments: { profile, ...args } } }, CallToolResultSchema));
}
function confirm(_name: string, preview: CallToolResult, profile = "sandbox") {
  expect(preview.structuredContent?.status).toBe("preview");
  return call("confirm_operation", { operationId: preview.structuredContent?.operationId, token: preview.structuredContent?.token }, profile);
}
const text = (result: CallToolResult) => result.content[0]?.type === "text" ? result.content[0].text : "";

test("смена клиента по NIF отправляет PUT только с customer и сверяет запись", async () => {
  await connect();
  const preview = await call("prepare_invoice_correction", {
    action: "update_issued", ...selection, changes: { customer: { customerNif: newCustomer.cif } },
  });
  const card = text(preview);
  expect(card).toContain(`«${customer.business_name}» (NIF: «${customer.cif}») → «${newCustomer.business_name}» (NIF: «${newCustomer.cif}»)`);
  expect(card).toContain(`№«${original.serie}-${original.invoice_number}»`);
  expect(card).toContain("106,00");
  expect(card).toContain("Если счёт уже отправлен прежнему клиенту, сообщите ему об исправлении");
  const customerPaths = vi.mocked(fetch).mock.calls.flatMap(([url, init]) => {
    const { pathname } = new URL(String(url));
    return init?.method === "GET" && pathname.startsWith("/v1/customers/") ? [pathname] : [];
  });
  expect(customerPaths).toEqual(["/v1/customers/", `/v1/customers/${newCustomer.id}`]);

  expect((await confirm("update_issued_invoice", preview)).structuredContent).toMatchObject({ status: "updated", reconciledByRead: true });
  expect(mutate).toHaveBeenCalledExactlyOnceWith(`/v1/invoices/${original.id}`, "PUT", { customer: newCustomer.id });
  expect(documents.get(original.id)).toEqual({ ...original, customer: newCustomer });
});

test("смена клиента без recargo отклоняется при сохранении строки с recargo", async () => {
  const invoice_lines = [{ ...original.invoice_lines[0], surcharge_rate: .052 }];
  documents.set(original.id, { ...original, invoice_lines, total_amount: 111.2 });
  await connect();
  const preview = await call("prepare_invoice_correction", {
    action: "update_issued", ...selection, changes: { customer: { customerId: newCustomer.id } },
  });
  expect(preview.structuredContent?.status).toBe("rejected");
  expect(text(preview)).toContain("У клиента не включён recargo de equivalencia.");
  expect(mutate).not.toHaveBeenCalled();
});

test("смена клиента выпущенной rectificativa отклоняется до PUT", async () => {
  documents.set(original.id, { ...original, rectificative_invoice: { id: other.id } });
  await connect();
  const preview = await call("prepare_invoice_correction", {
    action: "update_issued", ...selection, changes: { customer: { customerId: newCustomer.id } },
  });
  expect(preview.structuredContent?.status).toBe("rejected");
  expect(text(preview)).toContain("В исправительном счёте должен быть указан тот же клиент, что и в исходном.");
  expect(mutate).not.toHaveBeenCalled();
});

test.each([{ locked: true }, { ticketbai_status: "accepted" }])("смена клиента заблокированного счёта %j отклоняется до PUT", async (lock) => {
  documents.set(original.id, { ...original, ...lock });
  await connect();
  const preview = await call("prepare_invoice_correction", {
    action: "update_issued", ...selection, changes: { customer: { customerId: newCustomer.id } },
  });
  expect(text(preview)).toContain("Счёт заблокирован. Чтобы сменить клиента, аннулируйте счёт исправительным счётом и выпустите новый.");
  expect(preview.structuredContent).not.toHaveProperty("token");
  expect(mutate).not.toHaveBeenCalled();
});

test("undo находит счёт по серии и номеру, показывает освобождение номера, отправляет PUT без тела", async () => {
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "undo", lookup: { serie: "SERIE2", number: 1 } });
  expect(text(preview)).toMatch(/вернётся в черновики, номер освободится.*сообщите клиенту/);
  expect(text(preview)).not.toContain(String(preview.structuredContent?.token));
  expect(mutate).not.toHaveBeenCalled();
  const result = await confirm("undo_invoice", preview);
  expect(result.structuredContent).toMatchObject({ status: "undone", id: original.id, reconciledByRead: true });
  expect(mutate.mock.calls).toEqual([[`/v1/invoices/${original.id}/undo`, "PUT", undefined]]);
  await confirm("undo_invoice", preview);
  expect(mutate).toHaveBeenCalledOnce();
});

test("undo проверяет последний номер и до карточки, и после подтверждения", async () => {
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "undo", ...selection });
  documents.set(other.id, other);
  const rejected = await confirm("undo_invoice", preview);
  expect(text(rejected)).toContain("Последний — №«2026/SERIE2-2»");
  expect(text(await call("prepare_invoice_correction", { action: "undo", ...selection }))).toContain("Последний — №«2026/SERIE2-2»");
  expect(mutate).not.toHaveBeenCalled();
});

test("поиск выпущенного счёта по клиенту, дате и итогу пропускает совпавший черновик", async () => {
  const draft = { ...other, issued: false, invoice_number: 0 };
  documents.set(draft.id, draft);
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "undo", lookup: { customerId: customer.id, date, total: original.total_amount } });
  expect(preview.structuredContent).toMatchObject({ status: "preview", id: original.id });
  expect(mutate).not.toHaveBeenCalled();
});

test("undo отказывает для TicketBAI и для production без формы", async () => {
  documents.set(original.id, { ...original, ticketbai_status: "accepted" });
  await connect();
  expect(text(await call("prepare_invoice_correction", { action: "undo", ...selection }))).toContain("уже передан в Hacienda через TicketBAI");
  expect(text(await call("prepare_invoice_correction", { action: "undo", ...selection }, "production"))).toContain("подтвердить действие в окне");
  expect(mutate).not.toHaveBeenCalled();
});

test.each(["accept", "decline"] as const)("undo в production учитывает выбор в окне (%s)", async (decision) => {
  await connect(decision);
  const preview = await call("prepare_invoice_correction", { action: "undo", ...selection }, "production");
  const result = await confirm("undo_invoice", preview, "production");
  expect(result.structuredContent?.status).toBe(decision === "accept" ? "undone" : "cancelled");
  expect(mutate).toHaveBeenCalledTimes(decision === "accept" ? 1 : 0);
});

test("rectificativa по разнице сохраняет отрицательную строку, ставку удержания и ссылку на исходный счёт", async () => {
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction });
  expect(text(preview)).toContain("Исправляет счёт №«2026/SERIE2-1»");
  expect(text(preview)).toMatch(/Итог исходного счёта.*106,00.*Корректировка.*-53,00.*Итог после исправления.*53,00/);
  const created = await confirm("create_rectificative_invoice", preview);
  expect(created.structuredContent).toMatchObject({ status: "created", id: "rectif-1", reconciledByRead: true });
  const body = mutate.mock.calls[0][2];
  expect(body).toMatchObject({ issued: false, customer: customer.id, rectificative_invoice: original.id,
    invoice_lines: [{ unit_price: -50, vat_rate: .21, retention_rate: .15 }] });
  expect(body).not.toHaveProperty("serie");
  const detail = await call("get_document", { kind: "invoice", id: "rectif-1" });
  expect(text(detail)).toMatch(/Исправительный счёт\. Исправляет счёт №«1» от 08\.12\.2026/);
  const list = await call("list_documents", { kind: "invoice", from: date, to: date });
  expect(list.structuredContent?.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "rectif-1", rectificative_invoice: expect.objectContaining({ id: original.id, invoice_number: 1 }) }),
  ]));
});

test("rectificativa сохраняет выбранную дату в карточке и POST", async () => {
  await connect();
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
  const chosenDate = "2026-12-09";
  const preview = await call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction, date: chosenDate });
  expect(text(preview)).toContain(`Дата черновика — 09.12.2026`);
  expect((await confirm("create_rectificative_invoice", preview)).structuredContent?.status).toBe("created");
  expect(mutate).toHaveBeenCalledExactlyOnceWith("/v1/invoices/", "POST", expect.objectContaining({ date: chosenDate }));
});

test("rectificativa отклоняет дату раньше исходного счёта или после закрытия деятельности", async () => {
  companyActivities = [{ ...activities[0], deregistration_date: date }, activities[1]];
  await connect();
  const args = { action: "rectificative", ...selection, ...correction };
  expect(text(await call("prepare_invoice_correction", { ...args, date: "2026-12-07" }))).toContain("раньше даты исходного счёта");
  expect(text(await call("prepare_invoice_correction", { ...args, date: "2026-12-09" }))).toContain(`Дата счёта 09.12.2026 вне периода регистрации деятельности «${activities[0].epigraph}».`);
  expect(mutate).not.toHaveBeenCalled();
});

test("полная rectificativa меняет знак всех строк, сохраняет ставки и полностью компенсирует исходный итог", async () => {
  const extra = { ...original.invoice_lines[0], id: "line-2", concept: "Producto", quantity: 2, unit_price: 10,
    retention_rate: 0, surcharge_rate: .052, income_type: "product" };
  documents.set(original.id, { ...original, invoice_lines: [...original.invoice_lines, extra], total_amount: 131.24 });
  mutate.mockImplementationOnce((_path, _method, body) => {
    const created = { ...nextRectificative(body!), total_amount: -131.24 };
    documents.set(created.id, created);
    return Response.json(created);
  });
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "rectificative", ...selection, description: "Anulación", fullCancellation: true });
  expect(text(preview)).toMatch(/Корректировка.*-131,24.*Итог после исправления.*0,00/);
  expect((await confirm("create_rectificative_invoice", preview)).structuredContent?.status).toBe("created");
  const rows = mutate.mock.calls[0][2]?.invoice_lines;
  expect(rows).toEqual([
    expect.objectContaining({ unit_price: -100, quantity: 1, vat_rate: .21, retention_rate: .15, surcharge_rate: 0 }),
    expect.objectContaining({ unit_price: -10, quantity: 2, vat_rate: .21, retention_rate: 0, surcharge_rate: .052 }),
  ]);
  expect(rows).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: expect.anything() })]));
});

test("rectificativa требует выпущенный счёт того же клиента и подходящую серию IVA-OSS", async () => {
  await connect();
  documents.set(original.id, { ...original, issued: false });
  expect(text(await call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction }))).toContain("в черновиках");
  documents.set(original.id, { ...original, serie: "2026/IVA-OSS" });
  expect(text(await call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction, customerId: "other-customer" })))
    .toContain("должен совпадать с клиентом исходного");
  expect(text(await call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction, serie: "RECTIF" }))).toContain("выберите серию IVA-OSS");
  companySeries.push({ name: "RECTIF-IVA-OSS" });
  const preview = await call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction });
  expect(text(preview)).toContain("Серия для исправления — «RECTIF-IVA-OSS»");
  await confirm("create_rectificative_invoice", preview);
  expect(mutate.mock.calls[0][2]).toMatchObject({ serie: "RECTIF-IVA-OSS" });
});

test("после неизвестного POST rectificativa сверяет новый документ и не повторяет запись", async () => {
  mutate.mockImplementationOnce((_path, _method, body) => {
    documents.set("new", nextRectificative(body!, "new"));
    failRead = true;
    throw new TypeError("Connection closed");
  });
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction });
  expect((await confirm("create_rectificative_invoice", preview)).structuredContent?.status).toBe("unknown");
  failRead = false;
  await client.close();
  await server.close();
  await connect();
  expect((await confirm("create_rectificative_invoice", preview)).isError).toBe(true);
  const recovered = await call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction });
  expect(text(recovered)).toContain("Сверено по чтению.");
  expect(recovered.structuredContent).toMatchObject({ status: "created", id: "new", issued: false, recovered: true });
  expect(recovered.structuredContent).not.toHaveProperty("token");
  expect(mutate).toHaveBeenCalledOnce();
});

test("правка заблокированного счёта передаёт только примечание и неоплаченный график", async () => {
  documents.set(original.id, { ...original, ticketbai_status: "accepted" });
  await connect();
  expect(text(await call("prepare_invoice_correction", { action: "update_issued", ...selection, changes: { footer: "Pie" } }))).toContain("только примечание и график");
  const preview = await call("prepare_invoice_correction", { action: "update_issued", ...selection, changes: { note: "Pago", dueDate: movedDueDate } });
  expect(text(preview)).toContain("График оплат");
  expect(preview.structuredContent).toMatchObject({ confirmation: "chat", shortCode: expect.any(String) });
  expect((await confirm("update_issued_invoice", preview)).structuredContent?.status).toBe("updated");
  expect(mutate.mock.calls[0][2]).toEqual({
    note: "Pago", transactions: [{ id: "payment-1", date: movedDueDate, amount: 106, charged: false }],
  });
  documents.set(original.id, { ...original, transactions: [{ ...original.transactions[0], charged: true }] });
  const paid = await call("prepare_invoice_correction", { action: "update_issued", ...selection, changes: { dueDate: movedDueDate } });
  expect(paid.structuredContent?.status).toBe("preview");
  expect(mutate).toHaveBeenCalledOnce();
});

test("сообщает об отклонённой правке, если контрольное чтение расходится с ответом PUT 200", async () => {
  mutate.mockReturnValueOnce(Response.json({ ...original, note: "Pago" }));
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "update_issued", ...selection, changes: { note: "Pago" } });
  const rejected = await confirm("update_issued_invoice", preview);
  expect(rejected.structuredContent?.status).toBe("rejected");
  expect(text(rejected)).toContain("Tukonta не приняла изменение: счёт заблокирован");
  expect(mutate.mock.calls[0][2]).toEqual({ note: "Pago" });
});

test("разрешает правку строки с новым итогом, когда указан совпадающий график", async () => {
  await connect();
  const changes = { lines: [{ action: "change", line: { lineId: "line-1" }, changes: { unitPrice: 110 } }] };
  expect(text(await call("prepare_invoice_correction", { action: "update_issued", ...selection, changes }))).toContain("Укажите новую дату оплаты");
  const preview = await call("prepare_invoice_correction", { action: "update_issued", ...selection, changes: { ...changes, footer: "Pie", dueDate: movedDueDate } });
  mutate.mockImplementationOnce((_path, _method, body) => applyPatch(original.id, { ...body, total_amount: issuedUpdate.steps.line.read.total_amount }));
  expect((await confirm("update_issued_invoice", preview)).structuredContent?.status).toBe("updated");
  expect(mutate.mock.calls[0][2]).toEqual({
    footer: "Pie", invoice_lines: [expect.objectContaining({ id: "line-1", unit_price: 110 })],
    transactions: [{ id: "payment-1", date: movedDueDate, amount: 116.6, charged: false }],
  });
});

test("передаёт новый эпиграф выпущенного счёта, сверяет чтение и показывает вид деятельности", async () => {
  documents.set(original.id, { ...original, epigraph: "184500" });
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "update_issued", ...selection, changes: { epigraph: "165230" } });
  expect(text(preview)).toContain("Вид деятельности — «184500» → «Comercio» («165230»).");
  expect((await confirm("update_issued_invoice", preview)).structuredContent?.status).toBe("updated");
  expect(mutate).toHaveBeenCalledExactlyOnceWith(`/v1/invoices/${original.id}`, "PUT", { epigraph: "165230" });
});

test("отклоняет смену эпиграфа выпущенного заблокированного счёта", async () => {
  documents.set(original.id, { ...original, locked: true });
  await connect();
  const preview = await call("prepare_invoice_correction", { action: "update_issued", ...selection, changes: { epigraph: "165230" } });
  expect(preview.isError).toBe(true);
  expect(text(preview)).toContain("В заблокированном счёте");
  expect(mutate).not.toHaveBeenCalled();
});

test("сверяет ID, даты, суммы и отметки в графике выпущенного счёта", async () => {
  const payments = [{ id: "kept", date, charged: true, amount: 40 }, { id: "other", date, charged: false, amount: 66 }];
  documents.set(original.id, { ...original, transactions: payments });
  await connect();
  const prepare = (rows: object[]) => call("prepare_invoice_correction", { action: "update_issued", ...selection, changes: { payments: rows } });
  expect((await prepare([{ ...payments[0], id: "unknown" }, payments[1]])).structuredContent?.status).toBe("rejected");
  expect((await prepare([{ ...payments[0], amount: 39.99 }, payments[1]])).structuredContent?.status).toBe("rejected");
  expect((await prepare([{ date, amount: 126 }, { date, amount: -20 }])).structuredContent?.status).toBe("rejected");
  const rows = [payments[0], { ...payments[1], date: movedDueDate }];
  const moved = await prepare(rows);
  expect((await confirm("update_issued_invoice", moved)).structuredContent?.status).toBe("updated");
  expect(mutate.mock.calls[0][2]).toEqual({ transactions: rows });
  const replacement = [payments[0], { amount: 66, date, charged: false }];
  const preview = await prepare(replacement);
  mutate.mockImplementationOnce(() => applyPatch(original.id, { transactions: payments }));
  expect((await confirm("update_issued_invoice", preview)).structuredContent?.status).not.toBe("updated");
});

test.each([false, true])("повторная rectificativa возвращает существующую, выпущена: %s", async (issued) => {
  const prepare = () => call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction });
  await connect();
  const first = await prepare();
  const second = await prepare();
  expect((await confirm("create_rectificative_invoice", first)).structuredContent?.status).toBe("created");
  if (issued) documents.set("rectif-1", { ...documents.get("rectif-1"), issued: true, invoice_number: 31 });
  const result = await confirm("create_rectificative_invoice", second);
  expect(result.structuredContent).toMatchObject({ id: "rectif-1", issued });
  expect((await prepare()).structuredContent).toMatchObject({ id: "rectif-1", issued });
  expect((await prepare()).structuredContent).not.toHaveProperty("token");
  expect(mutate).toHaveBeenCalledOnce();
});

test("несколько совпавших rectificativa требуют выбрать документ и блокируют POST", async () => {
  const prepare = () => call("prepare_invoice_correction", { action: "rectificative", ...selection, ...correction });
  await connect();
  const first = await prepare();
  const second = await prepare();
  expect((await confirm("create_rectificative_invoice", first)).structuredContent?.status).toBe("created");
  documents.set("rectif-2", { ...documents.get("rectif-1"), id: "rectif-2", issued: true, invoice_number: 31 });
  const result = await confirm("create_rectificative_invoice", second);
  expect(result.structuredContent).toMatchObject({ status: "choose_document", candidates: [
    { id: "rectif-1", issued: false }, { id: "rectif-2", issued: true, number: expect.stringContaining("31") },
  ] });
  expect(text(result)).toContain("Найден выпущенный исправительный счёт");
  expect((await prepare()).structuredContent).not.toHaveProperty("token");
  expect(mutate).toHaveBeenCalledOnce();
});

test.each([
  [{ is_locked: true }, "заблокирован"],
  [{ ticketbai_status: "not_sent" }, "Нет подтверждения отправки счёта в Hacienda"],
] as const)("undo reports the actual invoice restriction (%j)", async (restriction, message) => {
  documents.set(original.id, { ...original, ...restriction });
  await connect();
  const result = await call("prepare_invoice_correction", { action: "undo", ...selection });
  expect(result.structuredContent?.status).toBe("rejected");
  expect(text(result)).toContain(message);
  expect(mutate).not.toHaveBeenCalled();
});
