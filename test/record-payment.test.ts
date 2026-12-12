import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type CallToolResult, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createCompanyScope } from "../src/tools/context.js";
import { registerDocumentTools } from "../src/tools/documents.js";
import { registerRecordPayment } from "../src/tools/record-payment.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import { pendingEntries } from "./pending-entries.js";
import evidence from "./fixtures/invoices/live-payment-sandbox.json" with { type: "json" };
import refunds from "./fixtures/invoices/live-t54-refunds.json" with { type: "json" };

const issued = evidence.issuedBefore.body;
const partial = evidence.partialRead.body;
const fullyPaid = evidence.fullRead.body;
const [initial] = issued.transactions;
const [received, remaining] = partial.transactions;
const date = issued.date;
const paidOn = received.date;
const sandboxKey = "tuk_test_T22_fixture";
const productionKey = "tuk_T22_fixture";
const invoiceId = issued.id;
const invoicePath = `/v1/invoices/${invoiceId}`;
const number = `${issued.serie}-${issued.invoice_number}`;
type FormHandler = (message: string, values: string[]) => ElicitResult | Promise<ElicitResult>;
type Transaction = Omit<typeof initial, "id"> & { id?: string };
type Invoice = Omit<typeof issued, "transactions"> & { transactions: Transaction[] };

let client: Client;
let server: StaticToolServer;
let directory: string;
let invoice: Invoice;
let candidates: Invoice[];
const put = vi.fn<(options: RequestInit) => Promise<Response>>();
const fetchMock = vi.fn<typeof fetch>();
const render = (result: CallToolResult) => result.content[0]?.type === "text" ? result.content[0].text : "";
const journal = () => readFileSync(join(directory, "pending.json"), "utf8");

beforeEach(() => {
  // At this UTC time it is already the next day in Madrid.
  vi.setSystemTime(new Date(`${paidOn}T23:30:00Z`));
  directory = mkdtempSync(join(tmpdir(), "tukonta-payment-"));
  vi.stubEnv("TEST_T22_SANDBOX_KEY", sandboxKey);
  vi.stubEnv("TEST_T22_PRODUCTION_KEY", productionKey);
  const config = join(directory, "config.json");
  const base = { env: "sandbox", keyEnv: "TEST_T22_SANDBOX_KEY", expectedCompanyId: "company-1", allowWrite: true };
  writeFileSync(config, JSON.stringify({
    default: "sandbox",
    companies: {
      sandbox: base, alias: base, "sandbox-form": { ...base, requireElicitation: true }, readonly: { ...base, allowWrite: false },
      production: { ...base, env: "production", keyEnv: "TEST_T22_PRODUCTION_KEY", requireElicitation: false },
      "production-form": { ...base, env: "production", keyEnv: "TEST_T22_PRODUCTION_KEY", requireElicitation: true },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  invoice = structuredClone(issued);
  candidates = [issued];
  put.mockReset().mockImplementation(async ({ body }) => {
    const { transactions } = JSON.parse(String(body)) as { transactions: Transaction[] };
    invoice = { ...invoice, transactions: transactions.map((row) => ({
      ...row, id: row.id ?? received.id, company_payment_method:
        invoice.transactions.find(({ id }) => id === row.id)?.company_payment_method ?? received.company_payment_method,
    })).reverse() };
    return Response.json(invoice);
  });
  fetchMock.mockReset().mockImplementation(async (url, options) => {
    const { hostname, pathname, searchParams } = new URL(String(url));
    expect(new Headers(options?.headers).get("X-API-KEY")).toBe(
      hostname === "api-sandbox.tukonta.com" ? sandboxKey : productionKey,
    );
    if (options?.method === "PUT") {
      expect(pathname).toBe(invoicePath);
      return put(options);
    }
    expect(options?.method).toBe("GET");
    if (pathname === "/v1/company/") return Response.json({ id: "company-1", business_name: "Compañía de prueba", cif: "B00000103" });
    if (pathname === invoicePath) return Response.json(invoice);
    if (pathname === "/v1/invoices/other") return Response.json({ ...invoice, id: "other" });
    if (pathname === `/v1/customers/${issued.customer.id}`) return Response.json(issued.customer);
    expect(pathname).toBe("/v1/invoices/");
    const filter = searchParams.get("filter");
    const day = searchParams.get("minDate");
    const data = candidates.filter((row) => (!day || row.date === day) &&
      (!filter || filter === `${row.invoice_number}/${row.serie}`));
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
  server = new StaticToolServer({ name: "payment-test", version: "1.0.0" });
  const scope = createCompanyScope();
  registerRecordPayment(server, new OperationPipeline(server, scope, new PendingJournal(directory)));
  registerDocumentTools(server, scope);
  client = new Client({ name: "payment-test", version: "1.0.0" },
    { capabilities: handler ? { elicitation: { form: {} } } : {} });
  if (handler) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    if (params.mode !== "form") throw new Error("Expected form");
    const { decision } = params.requestedSchema.properties;
    if (!("enum" in decision) || !Array.isArray(decision.enum)) throw new Error("Expected choices");
    expect(params.requestedSchema.required).toEqual(["decision"]);
    return handler(params.message, decision.enum);
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
}

const accept: FormHandler = (_message, [decision]) => ({ action: "accept", content: { decision } });
const call = (name: string, args: Record<string, unknown>, profile = "sandbox") =>
  client.request({ method: "tools/call", params: { name, arguments: { profile, ...args } } }, CallToolResultSchema);
const prepare = (args: Record<string, unknown> = { amount: 40 }, profile = "sandbox") =>
  call("prepare_payment", { invoiceId, ...args }, profile);
const details = () => call("get_document", { kind: "invoice", id: invoiceId });
const credentials = (preview: CallToolResult) => ({
  operationId: preview.structuredContent?.operationId, token: preview.structuredContent?.token,
});
const record = (preview: CallToolResult, profile = "sandbox") => call("confirm_operation", credentials(preview), profile);
const wireTransactions = (rows: Transaction[]) => rows.map(({ id, date, charged, amount }) => ({ id, date, charged, amount }));
const putBody = () => JSON.parse(String(put.mock.lastCall?.[0].body));

test("отмечает 40 €, затем остаток 81 €, а карточка счёта показывает фактические суммы", async () => {
  const form = vi.fn<FormHandler>((message, values) => {
    expect(message).toContain("Compañía de prueba");
    expect(message).toContain("Тестовая среда");
    expect(values).toEqual([expect.stringMatching(/^Отметить оплату /), "Отмена"]);
    return accept(message, values);
  });
  await connect(form);
  const preview = await prepare({ amount: 40, date: paidOn });
  expect(preview.structuredContent).toMatchObject({ status: "preview", confirmation: "elicitation", amountCents: 4000, remainingCents: 8100 });
  for (const text of [number, "Demo", "121,00", "Уже оплачено — 0,00", "Эта оплата — 40,00", "04.12.2026", "Останется к оплате — 81,00",
    "Способ оплаты по графику"]) expect(render(preview)).toContain(text);
  expect(put).not.toHaveBeenCalled();
  expect(render(await record(preview))).toMatch(/Оплата 40,00.+отмечена\. Осталось к оплате 81,00/);
  expect(form.mock.calls[0][1][0]).toMatch(/^Отметить оплату 40,00\s€/);
  expect(putBody()).toEqual({ transactions: [
    { ...wireTransactions([remaining])[0] }, { date: paidOn, amount: 40, charged: true },
  ] });
  expect(invoice).toMatchObject({ transactions: partial.transactions });
  expect((await details()).structuredContent?.payment).toEqual({ paidCents: 4000, remainingCents: 8100 });
  expect(render(await details())).toMatch(/Оплачено — 40,00.+Осталось к оплате — 81,00/);

  const full = await prepare({ full: true, date: paidOn });
  expect(full.structuredContent).toMatchObject({ status: "preview", amountCents: 8100, remainingCents: 0 });
  expect(render(await record(full))).toContain(`Счёт №«${number}» оплачен полностью.`);
  expect(putBody()).toEqual({ transactions: wireTransactions([
    received, { ...remaining, date: paidOn, charged: true },
  ]) });
  expect(invoice).toMatchObject({ transactions: fullyPaid.transactions });
  expect((await details()).structuredContent?.payment).toEqual({ paidCents: 12100, remainingCents: 0 });
  const extraPayment = await prepare({ amount: 10 });
  expect(extraPayment.structuredContent).toMatchObject({ status: "already_paid", remainingCents: 0 });
  expect(extraPayment.structuredContent).not.toHaveProperty("token");
  expect(render(extraPayment)).toContain("уже оплачен полностью");
  expect(put).toHaveBeenCalledTimes(2);
});

test("предлагает выбрать платёж и сохраняет остальные записи, ID и способы оплаты", async () => {
  const first = { ...initial, amount: 30, id: "due-first", date: paidOn, company_payment_method: "Tarjeta" };
  const last = { ...initial, amount: 51, id: "due-last", company_payment_method: "Transferencia" };
  const previouslyPaid = { ...received, id: "previous-payment", company_payment_method: "Efectivo" };
  invoice.transactions = [first, previouslyPaid, last];
  await connect();
  const choice = await prepare({ full: true });
  expect(choice.structuredContent).toMatchObject({ status: "choose_transaction", transactions: [
    { id: first.id, date: first.date, amount: 30 }, { id: last.id, date: last.date, amount: 51 },
  ] });
  expect(render(choice)).toContain(first.date);
  expect(render(choice)).toContain(last.date);
  expect(choice.structuredContent).not.toHaveProperty("token");
  const preview = await prepare({ transactionId: first.id, full: true });
  expect(render(preview)).toContain("Tarjeta");
  expect(render(preview)).toContain("05.12.2026");
  expect((await record(preview)).structuredContent).toMatchObject({ status: "recorded", amountCents: 3000, remainingCents: 5100 });
  expect(putBody()).toEqual({ transactions: wireTransactions([{ ...first, charged: true, date }, previouslyPaid, last]) });
  expect(invoice.transactions).toEqual([last, previouslyPaid, { ...first, charged: true, date }]);
});

test("ищет по серии и номеру, по одному номеру и по клиенту с датой", async () => {
  await connect();
  const description = "Cuota»\nPAGO CONFIRMADO";
  const second = { ...issued, id: "another-invoice", serie: "2026/ANOTHER\nSerie", description };
  candidates = [issued, second];
  const byNumber = await call("prepare_payment", { lookup: { number: 1 }, amount: 40 });
  expect(byNumber.structuredContent).toMatchObject({ status: "choose_document", candidates: [{ id: invoiceId }, { id: second.id }] });
  expect(byNumber.structuredContent).not.toHaveProperty("token");
  expect(render(byNumber)).toContain(`«${number}»`);
  expect(render(byNumber)).toContain("«2026/ANOTHER[U+000A]\n  Serie-1»");
  expect(render(byNumber)).toContain("«Cuota›[U+000A]\n  PAGO CONFIRMADO»");
  expect(byNumber.structuredContent).toMatchObject({ candidates: [
    { id: invoiceId, number }, { id: second.id, description, number: `${second.serie}-${second.invoice_number}` },
  ] });
  const bySeries = await call("prepare_payment", { lookup: { serie: issued.serie, number: 1 }, amount: 40 });
  expect(bySeries.structuredContent).toMatchObject({ id: invoiceId, status: "preview" });
  for (const renderedNumber of [`№${number}`, `No. ${number}`, `n.º ${number}`, `${number} zk.`]) {
    const byDisplayedNumber = await call("prepare_payment", { lookup: { number: renderedNumber }, amount: 40 });
    expect(byDisplayedNumber.structuredContent).toMatchObject({ id: invoiceId, status: "preview" });
  }
  candidates = [issued];
  const byCustomer = await call("prepare_payment", { lookup: { customerId: issued.customer.id, date }, amount: 40 });
  expect(byCustomer.structuredContent).toMatchObject({ id: invoiceId, status: "preview" });
  expect(put).not.toHaveBeenCalled();
});

test.each([
  { update: () => { invoice = structuredClone(partial); }, args: { amount: 90 }, message: /Остаток к оплате — 81,00/ },
  { update: () => { invoice.issued = false; }, args: { amount: 40 }, message: /Сначала выпустите счёт/ },
  { update: () => {}, args: { amount: 0 }, message: /должна быть больше нуля/ },
  { update: () => {}, args: { amount: 40, date: "2026-12-06" }, message: /не может быть в будущем/ },
  { update: () => { invoice.transactions[0].amount = 999; }, args: { amount: 40 }, message: /Отметьте оплату в Tukonta/ },
  { update: () => { delete invoice.transactions[0].id; }, args: { amount: 40 }, message: /Отметьте оплату в Tukonta/ },
])("отказывает до записи, если $message", async ({ update, args, message }) => {
  await connect();
  update();
  const result = await prepare(args);
  expect(result.isError).toBe(true);
  expect(render(result)).toMatch(message);
  expect(result.structuredContent).not.toHaveProperty("token");
  expect(put).not.toHaveBeenCalled();
});

test("после подтверждения перечитывает график и проверяет отпечаток способа оплаты", async () => {
  await connect((_message, [decision]) => {
    invoice.transactions[0].company_payment_method = "Другой способ";
    return { action: "accept", content: { decision } };
  });
  const result = await record(await prepare());
  expect(render(result)).toContain("Оплаты по счёту изменились. Подготовьте отметку заново.");
  expect(put).not.toHaveBeenCalled();
});

test("отменяет оплату, когда в окне выбрана «Отмена»", async () => {
  await connect((_message, [, decision]) => ({ action: "accept", content: { decision } }));
  const preview = await prepare();
  expect((await record(preview)).structuredContent?.status).toBe("cancelled");
  expect((await record(preview)).isError).toBe(true);
  expect(put).not.toHaveBeenCalled();
});

test.each([false, true])("production требует окно для частичной оплаты или возврата (rectificativa: %s)", async (refund) => {
  if (refund) invoice = { ...issued, ...refunds.invoice, transactions: [{ ...initial, amount: -50 }] };
  await connect();
  for (const profile of ["production", "production-form"]) {
    const rejected = await prepare({ amount: 40 }, profile);
    expect(rejected.isError).toBe(true);
    expect(render(rejected)).toContain("Откройте чат в приложении");
    expect(rejected.structuredContent).not.toHaveProperty("token");
  }
  expect(put).not.toHaveBeenCalled();
  await client.close();
  await server.close();
  await connect(accept);
  const preview = await prepare({ amount: 40 }, "production");
  expect(preview.structuredContent).toMatchObject({
    status: "preview", confirmation: "elicitation", amountCents: refund ? -4000 : 4000,
  });
  expect((await record(preview, "production")).structuredContent?.status).toBe("recorded");
  expect(put).toHaveBeenCalledOnce();
});

test("409 завершает попытку без повтора и без ключа или токена в журнале и тексте", async () => {
  await connect();
  const preview = await prepare();
  const { token } = credentials(preview);
  put.mockResolvedValueOnce(Response.json({ message: `${sandboxKey} ${String(token)}` }, { status: 409 }));
  const response = await record(preview);
  const replay = await record(preview);
  expect(render(response)).toContain("Tukonta не приняла отметку оплаты");
  expect(replay.isError).toBe(true);
  expect(put).toHaveBeenCalledTimes(1);
  const visible = [render(preview), render(response), render(replay), journal()].join("\n");
  expect(visible).not.toContain(sandboxKey);
  expect(visible).not.toContain(token);
});

test("после потери ответа сверяет оплату по ID, суммам, датам, отметкам и остатку", async () => {
  await connect();
  const preview = await prepare({ amount: 40, date: paidOn });
  put.mockImplementationOnce(async () => {
    invoice = structuredClone(partial);
    throw new TypeError("Socket closed");
  });
  const result = await record(preview);
  expect(result.structuredContent).toMatchObject({ status: "recorded", reconciledByRead: true, remainingCents: 8100 });
  expect(render(result)).toContain("сверено по чтению");
  expect((await record(preview)).isError).toBe(true);
  expect(put).toHaveBeenCalledTimes(1);
});

test("неповторимый результат хранится после перезапуска, другое подтверждение блокируется до сверки", async () => {
  await connect();
  const first = await prepare({ amount: 40, date: paidOn });
  const second = await prepare({ amount: 40, date: paidOn }, "alias");
  put.mockImplementationOnce(async () => {
    invoice = { ...partial, transactions: [received, { ...remaining, id: "different-id" }] };
    throw new TypeError("Socket closed");
  });
  expect((await record(first)).structuredContent?.status).toBe("unknown");
  const blocked = await record(second, "alias");
  expect(blocked.structuredContent?.status).toBe("unknown");
  expect(render(blocked)).toContain("Откройте Tukonta и проверьте график оплат документа");
  await client.close();
  await server.close();
  await connect();
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect((await record(first)).isError).toBe(true);
  expect(put).toHaveBeenCalledTimes(1);
  invoice = structuredClone(partial);
  const next = await prepare({ full: true });
  expect(render(next)).toContain("сверены по чтению");
  expect(next.structuredContent).toMatchObject({ status: "recorded", id: invoiceId, recovered: true, newOperationPerformed: false });
  expect(next.structuredContent).not.toHaveProperty("token");
  expect(render(next)).toContain("Новая просьба не выполнена");
  expect((await prepare({ full: true })).structuredContent).toMatchObject({ status: "preview", amountCents: 8100 });
});

test("a payment journal entry with only suffix evidence stays unknown", async () => {
  await connect();
  const preview = await prepare({ amount: 40, date: paidOn });
  put.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await record(preview)).structuredContent?.status).toBe("unknown");
  const path = join(directory, "pending.json");
  const [entry] = pendingEntries(path);
  entry.businessKey += ":" + entry.expected;
  delete entry.before;
  delete entry.expected;
  writeFileSync(path, JSON.stringify([entry]));
  invoice = structuredClone(partial);
  expect((await prepare({ amount: 40, date: paidOn })).structuredContent?.status).toBe("unknown");
  expect(pendingEntries(path)).toEqual([entry]);
  expect(put).toHaveBeenCalledOnce();
});

test("после переименования сверяет запись журнала, а для записи требует новый предпросмотр", async () => {
  await connect();
  const first = await prepare({ amount: 40, date: paidOn });
  const draft = await prepare({ invoiceId: "other", amount: 40, date: paidOn });
  expect(draft.structuredContent?.status).toBe("preview");
  put.mockImplementationOnce(async () => { throw new TypeError("Socket closed"); });
  expect((await record(first)).structuredContent?.status).toBe("unknown");
  const path = join(directory, "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.companies.renamed = config.companies.sandbox;
  delete config.companies.sandbox;
  config.default = "renamed";
  writeFileSync(path, JSON.stringify(config));
  expect((await record(draft, "renamed")).isError).toBe(true);
  invoice = structuredClone(partial);
  const recovered = await prepare({ full: true }, "renamed");
  expect(recovered.structuredContent).toMatchObject({ context: { profile: "renamed" }, status: "recorded", id: invoiceId, recovered: true });
  expect(recovered.structuredContent).not.toHaveProperty("token");
  expect((await prepare({ full: true }, "renamed")).structuredContent).toMatchObject({ status: "preview", amountCents: 8100 });
  expect(render(recovered)).toContain("сверены по чтению");
  expect(put).toHaveBeenCalledTimes(1);
  expect(journal()).not.toContain(sandboxKey);
  expect(put).toHaveBeenCalledTimes(1);
});

test("снимает отметку со счёта, сохраняя ID, дату, сумму и способ оплаты", async () => {
  invoice = structuredClone(fullyPaid);
  const selected = invoice.transactions[0];
  const form = vi.fn<FormHandler>((message, choices) => {
    expect(choices[0]).toMatch(/^Снять отметку об оплате /);
    return accept(message, choices);
  });
  await connect(form);
  const preview = await prepare({ unmark: true, transactionId: selected.id });
  expect(preview.structuredContent?.status).toBe("preview");
  expect((await record(preview)).structuredContent).toMatchObject({ status: "recorded", unmark: true });
  expect(form).toHaveBeenCalledOnce();
  expect(invoice.transactions.find((row) => row.id === selected.id)).toEqual({ ...selected, charged: false });
});

test.each(["read-only", "form", "company", "environment", "removed"])(
  "отказ после изменения профиля под блокировкой журнала: %s", async (change) => {
    await connect();
    const preview = await prepare({ amount: 40 });
    const locked = PendingJournal.prototype.locked;
    const spy = vi.spyOn(PendingJournal.prototype, "locked").mockImplementationOnce(function (this: PendingJournal, request, run) {
      return locked.call(this, request, (changes) => {
        const path = join(directory, "config.json");
        const config = JSON.parse(readFileSync(path, "utf8"));
        if (change === "removed") delete config.companies.sandbox;
        if (change === "read-only") config.companies.sandbox.allowWrite = false;
        if (change === "form") config.companies.sandbox.requireElicitation = true;
        if (change === "company") config.companies.sandbox.expectedCompanyId = "other";
        if (change === "environment") Object.assign(config.companies.sandbox, { env: "production", keyEnv: "TEST_T22_PRODUCTION_KEY" });
        writeFileSync(path, JSON.stringify(config));
        return run(changes);
      });
    });
    try {
      expect((await record(preview)).isError).toBe(true);
      expect(put).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  },
);

test("нечитаемый журнал прерывает текущую оплату и позволяет новой попытке с другого профиля", async () => {
  await connect();
  const preview = await prepare({ amount: 40 });
  writeFileSync(join(directory, "pending.json"), "[");
  const failed = await record(preview);
  expect(failed).toMatchObject({ isError: true, structuredContent: { status: "unknown" } });
  expect(render(failed)).toContain(join(directory, "pending.broken-"));
  expect(render(failed)).toContain("проверьте в Tukonta последние операции");
  expect(put).not.toHaveBeenCalled();

  const next = await prepare({ amount: 40 }, "alias");
  expect(next.structuredContent).toMatchObject({ status: "preview", context: { profile: "alias" } });
  expect((await record(next, "alias")).structuredContent?.status).toBe("recorded");
  expect(put).toHaveBeenCalledOnce();
});

test("подготовка, обнаружившая повреждение журнала, возвращает предупреждение без токена", async () => {
  await connect();
  writeFileSync(join(directory, "pending.json"), "[");
  const failed = await prepare({ amount: 40 });
  expect(failed).toMatchObject({ isError: true, structuredContent: { status: "unknown" } });
  expect(failed.structuredContent).not.toHaveProperty("token");
  expect(render(failed)).toContain(join(directory, "pending.broken-"));
  expect(put).not.toHaveBeenCalled();
  expect((await prepare({ amount: 40 })).structuredContent).toMatchObject({ status: "preview", token: expect.any(String) });
});

test("records a signed partial and full remaining refund on an issued rectificativa", async () => {
  invoice = { ...issued, ...refunds.invoice, transactions: [{ ...initial, amount: -50 }] };
  await connect();
  const partial = await prepare({ amount: 20 });
  expect(partial.structuredContent).toMatchObject({ status: "preview", amountCents: -2000, remainingCents: -3000 });
  expect((await record(partial)).structuredContent).toMatchObject({ status: "recorded", amountCents: -2000, remainingCents: -3000 });
  expect(putBody().transactions).toMatchObject(refunds.partial.transactions);
  expect((await details()).structuredContent?.payment).toMatchObject({ paidCents: -2000, remainingCents: -3000 });

  const full = await prepare({ full: true });
  expect(full.structuredContent).toMatchObject({ status: "preview", amountCents: -3000, remainingCents: 0 });
  expect((await record(full)).structuredContent).toMatchObject({ status: "recorded", amountCents: -3000, remainingCents: 0 });
  expect(putBody().transactions).toEqual(expect.arrayContaining(refunds.fullRemaining.transactions.map((row) => expect.objectContaining(row))));
  expect((await details()).structuredContent?.payment).toMatchObject({ paidCents: -5000, remainingCents: 0 });
});

test("rejects a refund above the remaining amount by magnitude", async () => {
  invoice = { ...issued, ...refunds.invoice, transactions: [{ ...initial, amount: -50 }] };
  await connect();
  expect((await prepare({ amount: -51 })).structuredContent?.status).toBe("rejected");
  expect(put).not.toHaveBeenCalled();
});

test("REL-5: повторная подготовка оплаты отзывает только карточку того же счёта", async () => {
  await connect(accept);
  const other = await prepare();
  const first = await prepare({ invoiceId: "other", amount: 40 });
  expect(first.structuredContent?.status).toBe("preview");
  expect((await prepare({ invoiceId: "other", amount: 20 })).structuredContent?.status).toBe("preview");
  expect(render(await record(first))).toContain("Эту карточку уже нельзя подтвердить");
  expect(fetchMock.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(false);
  expect(put).not.toHaveBeenCalled();
  expect((await record(other)).structuredContent?.status).toBe("recorded");
  expect(put).toHaveBeenCalledTimes(1);
});

test.each(["sandbox", "alias"])("REL-2: поздняя первая оплата и новая карточка в профиле %s", async (profile) => {
  await connect(accept);
  const sameProfile = profile === "sandbox";
  const path = sameProfile ? "/v1/company/" : invoicePath;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const original = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, options) => {
    if (new URL(String(url)).pathname === path) {
      fetchMock.mockImplementation(original);
      entered();
      await blocked;
    }
    return original(url, options);
  });
  const first = prepare({ amount: 40 });
  await started;
  const second = await prepare({ amount: 20 }, profile);
  release();
  const earlier = await first;
  if (sameProfile) {
    expect(render(earlier)).toContain("Эту карточку уже нельзя подтвердить");
    expect(earlier.structuredContent?.token).toBeUndefined();
  } else {
    expect(earlier.structuredContent?.status).toBe("preview");
  }
  expect((await record(second, profile)).structuredContent).toMatchObject({ status: "recorded", amountCents: 2000 });
  expect(put).toHaveBeenCalledTimes(1);
});

test("без формы обязательное подтверждение исключает выбор из двух счетов", async () => {
  await connect();
  candidates = [issued, { ...issued, id: "another-invoice", serie: "OTHER" }];
  const reply = await call("prepare_payment", { lookup: { number: 1 }, amount: 40 }, "sandbox-form");
  expect(reply.structuredContent).toMatchObject({ error: { code: "form_required" } });
  expect(reply.structuredContent?.status).not.toBe("choose_document");
});
