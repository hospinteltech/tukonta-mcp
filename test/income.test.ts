import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createCompanyScope } from "../src/tools/context.js";
import { registerDeleteDocument } from "../src/tools/prepare-delete-document.js";
import { registerIncomeTools } from "../src/tools/income.js";
import { registerRecordPayment } from "../src/tools/record-payment.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import lifecycle from "./fixtures/incomes/live-t31-lifecycle.json" with { type: "json" };

const profile = "sandbox";
const request = lifecycle.request;
const date = request.date;
const documentNumber = request.document_number;
const customer = { id: request.customer, cif: "B00000101", business_name: "Cliente de prueba", has_surcharge: true };
const lines = [
  { concept: request.invoice_lines[0].concept, amount: 200, vatRate: 21, retentionRate: 15 },
  { concept: request.invoice_lines[1].concept, amount: 50, vatRate: 0 },
];
const input = { customerId: customer.id, documentNumber, date, lines, total: 262 };
const detail = {
  ...lifecycle.read.body, document_number: documentNumber, customer, note: "",
  transactions: lifecycle.read.body.transactions.map((row) => ({ ...row, company_payment_method: "Transferencia" })),
};
const incomeId = detail.id;
const target = { incomeId };
const collection = "/v1/incomes/";
const path = collection + incomeId;
type Income = typeof detail & { locked?: boolean; epigraph?: string };
type Update = Omit<typeof request, "invoice_lines"> & {
  invoice_lines: (typeof request.invoice_lines[number] & { id?: string; surcharge_rate?: number })[];
  note?: string; epigraph?: string; transactions?: (Omit<Income["transactions"][number], "id" | "company_payment_method"> & {
    id?: string;
  })[];
};
const changes = { lines: [{ action: "change", line: { lineId: detail.invoice_lines[0].id }, changes: { concept: "Consultoría" } }] };
let dir: string;
let client: Client;
let server: StaticToolServer;
let current: Income | undefined;
let activities: { epigraph: string; default: boolean; registration_date: string; name: string }[];
let loseResponse: boolean;
let hideRead: boolean;
let decline: boolean;
const requests = vi.fn<(method: string, url: URL, body?: Update) => void>();
const decisions: string[] = [];
const render = (result: CallToolResult) => result.content[0]?.type === "text" ? result.content[0].text : "";
const mutations = () => requests.mock.calls.filter(([method]) => method !== "GET");
const call = async (name: string, args: Record<string, unknown> = {}) =>
  CallToolResultSchema.parse(await client.callTool({ name, arguments: { profile, ...args } }));
const confirm = (_name: string, preview: CallToolResult) => call("confirm_operation", {
  operationId: preview.structuredContent?.operationId, token: preview.structuredContent?.token,
});

function response(body: Update) {
  const prior = current;
  const invoice_lines = body.invoice_lines.map((row, i) => {
    const { vat_rate, amount } = row;
    const vat_quota = Math.round(amount * vat_rate * 100) / 100;
    const retention_quota = Math.round(amount * (row.retention_rate ?? 0) * 100) / 100;
    const surcharge_quota = Math.round(amount * (row.surcharge_rate ?? 0) * 100) / 100;
    return {
      ...row, id: row.id ?? `saved-line-${i}`, vat_quota, retention_quota, surcharge_quota,
      retention_rate: row.retention_rate ?? 0, surcharge_rate: row.surcharge_rate ?? 0,
      total_amount: amount + vat_quota + surcharge_quota - retention_quota, income_type: row.income_type === "7050000000" ? "service" : row.income_type,
    };
  });
  const total_amount = Math.round(invoice_lines.reduce((sum, row) => sum + row.total_amount, 0) * 100) / 100;
  const schedule = body.transactions ?? (prior ? prior.transactions : [{ date: body.date, amount: total_amount, charged: false }]);
  const transactions = schedule.map((row, i) => ({
    ...row, id: "id" in row && row.id ? row.id : `saved-payment-${i}`,
    company_payment_method: "Transferencia",
  }));
  current = {
    ...detail, ...prior, date: body.date, document_number: body.document_number, note: body.note ?? "", invoice_lines, total_amount,
    transactions, epigraph: body.epigraph ?? prior?.epigraph ?? (activities.length > 1 ? activities.find((a) => a.default)?.epigraph : undefined),
  };
  if (loseResponse) {
    hideRead = true;
    return new Response(null, { status: 500 });
  }
  return Response.json(current);
}

beforeEach(async () => {
  vi.setSystemTime(new Date(`${date}T12:00:00Z`));
  dir = mkdtempSync(join(tmpdir(), "tukonta-t31-"));
  vi.stubEnv("TEST_T31_KEY", "tuk_test_T31_fixture");
  vi.stubEnv("TEST_T53_PRODUCTION_KEY", "tuk_fake");
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({
    default: profile,
    companies: {
      sandbox: { env: "sandbox", keyEnv: "TEST_T31_KEY", expectedCompanyId: "company-t31", allowWrite: true },
      production: { env: "production", keyEnv: "TEST_T53_PRODUCTION_KEY", expectedCompanyId: "company-t31", allowWrite: true },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  current = undefined;
  activities = [];
  loseResponse = false;
  hideRead = false;
  decline = false;
  requests.mockReset();
  decisions.length = 0;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, options) => {
    const parsed = new URL(String(url));
    const { hostname, pathname, searchParams } = parsed;
    expect(["api-sandbox.tukonta.com", "api.tukonta.com"]).toContain(hostname);
    const method = options?.method ?? "GET";
    const body: Update | undefined = options?.body ? JSON.parse(String(options.body)) : undefined;
    requests(method, parsed, body);
    if (method === "POST") {
      expect(pathname).toBe(collection);
      if (current && current.document_number === body?.document_number) {
        return Response.json({ message: "El número de documento ya existe" }, { status: 409 });
      }
      return response(body!);
    }
    if (method === "PUT") {
      expect(pathname).toBe(path);
      expect(body).toMatchObject({ customer: customer.id, date, document_number: expect.any(String), invoice_lines: expect.any(Array) });
      return response(body!);
    }
    if (method === "DELETE") {
      expect(pathname).toBe(path);
      current = undefined;
      return loseResponse ? new Response(null, { status: 500 }) : Response.json({ message: "Eliminado" });
    }
    if (pathname === "/v1/company/") {
      return Response.json({ id: "company-t31", business_name: "Compañía de prueba", cif: "B00000101", activities });
    }
    if (pathname === `/v1/customers/${customer.id}`) return Response.json(customer);
    if (pathname === path) return current && !hideRead ? Response.json(current) : new Response(null, { status: 404 });
    if (pathname === "/v1/customers/") return listing([customer]);
    expect(pathname).toBe(collection);
    if (!current || hideRead || (searchParams.has("filter") && searchParams.get("filter") !== current.document_number) ||
      (searchParams.has("customer_id") && searchParams.get("customer_id") !== customer.id) ||
      (searchParams.has("minDate") && searchParams.get("minDate") !== current.date)) return listing([]);
    return listing([current]);
  }));
  await connect();
});

async function connect(form = true) {
  await client?.close();
  await server?.close();
  const scope = createCompanyScope();
  server = new StaticToolServer({ name: "income-test", version: "1.0.0" });
  const operations = new OperationPipeline(server, scope, new PendingJournal(dir));
  registerIncomeTools(server, operations);
  registerDeleteDocument(server, operations);
  registerRecordPayment(server, operations);
  client = new Client({ name: "income-test", version: "1.0.0" }, { capabilities: form ? { elicitation: { form: {} } } : {} });
  if (form) client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    if (params.mode !== "form") throw new Error("Expected form");
    const decision = params.requestedSchema.properties.decision;
    if (!("enum" in decision) || !Array.isArray(decision.enum)) throw new Error("Expected choices");
    expect(params.message).toMatch(/Тестовая среда|Рабочая среда|PRODUCTION/u);
    decisions.push(decision.enum[0]);
    return decline ? { action: "decline" } : { action: "accept", content: { decision: decision.enum[0] } };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
}

afterEach(async () => {
  await client.close();
  await server.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function listing(data: unknown[]) {
  return Response.json({ data, pagination: { offset: 0, limit: 100, count: data.length, total: data.length, hasMore: false } });
}

test("сверяет итог 262 € и отправляет минимальное тело с удержанием только первой строки", async () => {
  const wrong = await call("prepare_income", { action: "create", ...input, total: 292 });
  expect(wrong.isError).toBe(true);
  expect(render(wrong)).toMatch(/262.*удержание IRPF и recargo/);
  const preview = await call("prepare_income", { action: "create", ...input });
  expect(render(preview)).toContain("Доход сразу попадает в учёт — черновиков у доходов нет");
  expect(render(preview)).toContain("удержание IRPF 15 %");
  expect(preview.structuredContent?.status).toBe("preview");
  expect(mutations()).toHaveLength(0);
  expect((await confirm("create_income", preview)).structuredContent).toMatchObject({ status: "created", id: incomeId });
  expect(decisions[0]).toMatch(/Записать доход.*262/);
  expect(mutations()[0][2]).toEqual(request);
  expect(current?.total_amount).toBe(262);
  expect((await confirm("create_income", preview)).isError).toBe(true);
  expect(mutations()).toHaveLength(1);
});

test("создаёт оплаченный доход с поиском клиента по NIF, recargo и выбранной деятельностью", async () => {
  activities = [
    { epigraph: "184500", default: true, registration_date: "2026-12-01", name: "Consultoría" },
    { epigraph: "165230", default: false, registration_date: "2026-12-01", name: "Comercio" },
  ];
  const preview = await call("prepare_income", {
    action: "create", customerNif: customer.cif, documentNumber, date, lines: [{ ...lines[0], surchargeRate: 5.2 }],
    total: 222.4, charged: true, epigraph: "165230", note: "Pago recibido",
  });
  expect(render(preview)).toContain("«Comercio» («165230»)");
  expect(render(preview)).toContain("надбавка к НДС 5,2 %");
  expect((await confirm("create_income", preview)).structuredContent?.status).toBe("created");
  expect(mutations()[0][2]).toMatchObject({
    epigraph: "165230", note: "Pago recibido", invoice_lines: [{ amount: 200, retention_rate: 0.15, surcharge_rate: 0.052 }],
    transactions: [{ amount: 222.4, date, charged: true }],
  });
});

test("останавливает дубль у того же клиента и с allowDuplicate показывает отказ API", async () => {
  current = { ...detail, total_amount: 300 };
  const duplicate = await call("prepare_income", { action: "create", ...input });
  expect(duplicate.structuredContent).toMatchObject({ status: "duplicate", candidates: [{ total: 300, id: incomeId }] });
  expect(duplicate.structuredContent).not.toHaveProperty("token");
  expect(mutations()).toHaveLength(0);
  const preview = await call("prepare_income", { action: "create", ...input, allowDuplicate: true });
  expect(preview.structuredContent?.status).toBe("preview");
  const result = await confirm("create_income", preview);
  expect(result.structuredContent?.status).toBe("rejected");
  expect(render(result)).toContain("Tukonta отклонила повтор номера (409)");
  expect(mutations()).toHaveLength(1);
});

test("при правке сохраняет строки по ID, опускает график и проверяет изменение перед PUT", async () => {
  current = structuredClone(detail);
  const args = { ...target, changes };
  const stale = await call("prepare_income", { action: "update", ...args });
  expect(render(stale)).toContain("Строки после изменения");
  current.note = "Externo";
  expect(render(await confirm("update_income", stale))).toContain("Подготовьте новую карточку");
  expect(mutations()).toHaveLength(0);
  const preview = await call("prepare_income", { action: "update", ...args });
  expect((await confirm("update_income", preview)).structuredContent?.status).toBe("updated");
  expect(mutations()[0][2]).toMatchObject({
    note: "Externo",
    invoice_lines: [{ id: detail.invoice_lines[0].id, concept: "Consultoría" }, { id: detail.invoice_lines[1].id }],
  });
  expect(mutations()[0][2]).not.toHaveProperty("transactions");
});

test("пересчитывает единственный неоплаченный платёж при изменении итога", async () => {
  current = structuredClone(detail);
  const preview = await call("prepare_income", {
    action: "update", ...target, changes: { lines: [{ action: "change", line: { concept: lines[0].concept }, changes: { amount: 201 } }] },
  });
  expect(render(preview)).toMatch(/График до изменения.*262/);
  expect(render(preview)).toMatch(/263,06.*ожидается поступление/);
  expect((await confirm("update_income", preview)).structuredContent?.status).toBe("updated");
  expect(mutations()[0][2]?.transactions).toEqual([{ id: detail.transactions[0].id, amount: 263.06, date, charged: false, company_payment_method: "Transferencia" }]);
});

test("для заблокированного дохода разрешает только график и передаёт полное тело", async () => {
  current = { ...structuredClone(detail), locked: true };
  const rejected = await call("prepare_income", { action: "update", ...target, changes });
  expect(render(rejected)).toContain("Доход заблокирован. Можно изменить только график оплат.");
  expect(rejected.structuredContent).not.toHaveProperty("token");
  const invalid = await call("prepare_income", { action: "update", ...target, changes: { payments: [{ date, amount: 261 }] } });
  expect(render(invalid)).toContain("Сумма платежей должна равняться итогу дохода");
  const preview = await call("prepare_income", {
    action: "update", ...target, changes: { payments: [
      { id: detail.transactions[0].id, date, amount: 200, charged: true },
      { date: "2026-12-15", amount: 62 },
    ] },
  });
  expect(render(preview)).toContain(`${date} · 200,00\u00a0€ · получено\n2026-12-15 · 62,00\u00a0€ · ожидается поступление`);
  expect((await confirm("update_income", preview)).structuredContent?.status).toBe("updated");
  expect(mutations()[0][2]?.transactions).toEqual([
    { id: detail.transactions[0].id, date, amount: 200, charged: true, company_payment_method: "Transferencia" },
    { date: "2026-12-15", amount: 62, charged: false },
  ]);
});

test("находит доход по номеру для оплаты и по клиенту и дате для снятия отметки", async () => {
  current = structuredClone(detail);
  const preview = await call("prepare_payment", { kind: "income", lookup: { documentNumber }, full: true });
  expect(render(preview)).toContain(`Доход №«${documentNumber}»`);
  expect((await confirm("record_payment", preview)).structuredContent).toMatchObject({ status: "recorded", kind: "income", remainingCents: 0 });
  expect(mutations()[0][2]?.transactions).toEqual([{ id: detail.transactions[0].id, amount: 262, date, charged: true }]);
  const unmark = await call("prepare_payment", { kind: "income", lookup: { customerId: customer.id, date }, unmark: true });
  expect((await confirm("record_payment", unmark)).structuredContent).toMatchObject({ status: "recorded", unmark: true, remainingCents: 26200 });
  expect(mutations()[1][2]?.transactions).toEqual([{ id: detail.transactions[0].id, amount: 262, date, charged: false }]);
  expect(current.transactions[0].company_payment_method).toBe("Transferencia");
});

test("удаляет доход без issued только после подтверждения и сверяет 404 при потере ответа", async () => {
  current = structuredClone(detail);
  loseResponse = true;
  const preview = await call("prepare_delete_document", { kind: "income", lookup: { documentNumber } });
  expect(render(preview)).toContain(`Удалить доход №«${documentNumber}» — восстановить нельзя`);
  expect(mutations()).toHaveLength(0);
  expect((await confirm("delete_draft", preview)).structuredContent)
    .toMatchObject({ status: "deleted", kind: "income", reconciledByRead: true });
  expect(mutations()).toHaveLength(1);
  expect(mutations()[0]).toEqual(["DELETE", expect.objectContaining({ pathname: path }), undefined]);
});

test("после неизвестного POST новый предпросмотр сверяет результат только чтением", async () => {
  activities = [{ epigraph: "184500", default: true, registration_date: "2020-01-01", name: "Consultoría" }];
  loseResponse = true;
  const preview = await call("prepare_income", { action: "create", ...input });
  const first = await confirm("create_income", preview);
  expect(first.structuredContent?.status).toBe("unknown");
  hideRead = false;
  const recovered = await call("prepare_income", { action: "create", ...input });
  expect(render(recovered)).toContain("Проверено чтением.");
  expect(recovered.structuredContent).toMatchObject({ status: "created", id: incomeId, recovered: true });
  expect(recovered.structuredContent).not.toHaveProperty("token");
  expect(current?.epigraph).toBeUndefined();
  const unchanged = await call("prepare_income", { action: "update", ...target, changes: { date } });
  expect(render(unchanged)).toContain("Укажите, что изменить в доходе.");
  expect(mutations()).toHaveLength(1);
});

test("отказ в форме сохраняет доход без изменений", async () => {
  current = structuredClone(detail);
  const preview = await call("prepare_income", { action: "update", ...target, changes });
  decline = true;
  expect((await confirm("update_income", preview)).structuredContent?.status).toBe("cancelled");
  expect(mutations()).toHaveLength(0);
});

test.each(["record", "unmark", "charged", "schedule"] as const)(
  "оплата дохода (%s) в production требует окно, в Sandbox доступен чат", async (scenario) => {
    const charged = scenario === "unmark" || scenario === "schedule";
    current = { ...detail, transactions: [{ ...detail.transactions[0], date, amount: detail.total_amount, charged }] };
    const original = structuredClone(current);
    const [payment] = current.transactions;
    const update = scenario === "charged" || scenario === "schedule";
    const tool = update ? "prepare_income" : "prepare_payment";
    const fields = update ? { action: "update", changes: scenario === "charged" ? { charged: true }
      : { payments: [{ id: payment.id, date: "2026-12-30", amount: payment.amount, charged }] } }
      : { kind: "income", ...(charged ? { unmark: true } : { full: true }) };
    const prepare = (profile: string) => call(tool, { profile, ...target, ...fields });
    const finish = (preview: CallToolResult, profile: string) => call("confirm_operation", {
      profile, operationId: preview.structuredContent?.operationId, token: preview.structuredContent?.token,
    });

    await connect(false);
    const rejected = await prepare("production");
    expect(rejected.isError).toBe(true);
    expect(render(rejected)).toContain("Откройте чат в приложении");
    expect(rejected.structuredContent).not.toHaveProperty("token");
    expect(mutations()).toEqual([]);

    const sandbox = await prepare("sandbox");
    expect(sandbox.structuredContent).toMatchObject({ status: "preview", confirmation: "chat" });
    expect((await finish(sandbox, "sandbox")).structuredContent?.status).toBe(update ? "updated" : "recorded");
    expect(mutations()).toHaveLength(1);
    requests.mockClear();
    current = original;

    await connect();
    const production = await prepare("production");
    expect(production.structuredContent).toMatchObject({ status: "preview", confirmation: "elicitation" });
    expect((await finish(production, "production")).structuredContent?.status).toBe(update ? "updated" : "recorded");
    expect(mutations().map(([method, url]) => [method, url.hostname, url.pathname])).toEqual([
      ["PUT", "api.tukonta.com", path],
    ]);
  },
);

test("validates the period of the company's only activity for income", async () => {
  activities = [{ epigraph: "184500", default: false, registration_date: "2027-01-01", name: "Consultoría" }];
  expect((await call("prepare_income", { action: "create", ...input })).structuredContent?.status).toBe("rejected");
  expect(mutations()).toHaveLength(0);
});

test("matches the existing paid income row by date and amount when id is omitted", async () => {
  current = structuredClone(detail);
  const old = current.transactions[0];
  old.charged = true;
  old.amount = 100;
  current.transactions.push({ ...old, id: "another-payment", amount: 162, date: "2026-12-10", charged: false });
  const preview = await call("prepare_income", {
    action: "update", ...target, changes: { payments: [
      { date: old.date, amount: old.amount }, { id: "another-payment", date: "2026-12-12", amount: 162 },
    ] },
  });
  const result = await confirm("update_income", preview);
  expect(result.structuredContent?.status).toBe("updated");
  expect(mutations()[0][2]?.transactions).toMatchObject([{ id: old.id, charged: true }, { id: "another-payment" }]);
  expect(current?.transactions[0].company_payment_method).toBe(old.company_payment_method);
});

test("requires explicit IDs for ambiguous income schedule matches", async () => {
  current = structuredClone(detail);
  const old = { ...current.transactions[0], amount: 131, charged: true };
  current.transactions = [old, { ...old, id: "another-payment", charged: false }];
  const result = await call("prepare_income", {
    action: "update", ...target, changes: { payments: [{ date: old.date, amount: 131 }, { date: "2026-12-12", amount: 131 }] },
  });
  expect(result.structuredContent?.status).toBe("rejected");
  expect(mutations()).toHaveLength(0);
});

test("shows the ID of an explicitly removed paid income row", async () => {
  current = structuredClone(detail);
  const old = current.transactions[0];
  old.charged = true;
  const result = await call("prepare_income", {
    action: "update", ...target, changes: { payments: [{ date: "2026-12-12", amount: old.amount }] },
  });
  expect(result.structuredContent?.status).toBe("preview");
  expect(render(result)).toMatch(new RegExp(`Оплаченный платёж.*будет удалён \\(ID «${old.id}»\\)`));
});

test("requires the requested activity even with a single income activity", async () => {
  activities = [{ epigraph: "101", default: false, registration_date: "2020-01-01", name: "Consultoría" }];
  const create = (epigraph: string) => call("prepare_income", { action: "create", ...input, epigraph });
  expect(render(await create("999"))).toContain("Вид деятельности «999» не найден");
  expect((await create("101")).structuredContent?.status).toBe("preview");
});

test("rejects a mixed-sign income schedule even when the sum matches", async () => {
  const result = await call("prepare_income", {
    action: "create", ...input, total: 100, lines: [{ concept: "Consulta", amount: 100, vatRate: 0 }],
    payments: [{ date, amount: 120 }, { date, amount: -20 }],
  });
  expect(result.structuredContent?.status).toBe("rejected");
  expect(mutations()).toHaveLength(0);
});

test("does not recalculate a payment on a note edit when the original income total is inconsistent", async () => {
  current = {
    ...detail, total_amount: 100.01,
    invoice_lines: [{ ...detail.invoice_lines[1], amount: 100, vat_rate: 0 }],
    transactions: [{ ...detail.transactions[0], amount: 100.01, charged: false }],
  };
  const result = await call("prepare_income", { action: "update", ...target, changes: { note: "Pago" } });
  expect(result.structuredContent?.status).toBe("rejected");
  expect(render(result)).toContain("Не удалось сверить итог дохода");
  expect(mutations()).toHaveLength(0);
});
