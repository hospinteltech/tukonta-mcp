import { pendingEntries } from "./pending-entries.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { businessKey, PendingJournal } from "../src/write/pending.js";
import draft from "./fixtures/invoices/live-draft-get.json" with { type: "json" };
import created from "./fixtures/invoices/live-draft-post.json" with { type: "json" };
import listed from "./fixtures/invoices/live-draft-list-item.json" with { type: "json" };
import t26 from "./fixtures/invoices/live-t26-draft.json" with { type: "json" };
import { expectJsonToolResult } from "./tool-result.js";

const key = "tuk_test_t15_fixture";
const customer = draft.customer;
const input = {
  profile: "sandbox",
  customerId: customer.id,
  description: draft.description,
  date: draft.date,
  lines: draft.invoice_lines.map(({ concept, quantity, unit_price, vat_rate, income_type }) => ({
    concept, quantity, unitPrice: unit_price, vatRate: vat_rate * 100, incomeType: income_type,
  })),
  total: draft.total_amount,
};
const accept: ElicitResult = { action: "accept", content: { decision: "Создать" } };

let dir: string;
let client: Client;
let server: StaticToolServer;
let customers: (typeof customer & { has_surcharge?: boolean })[];
let invoices: (typeof listed & { epigraph?: string })[];
let activities: { epigraph: string; name: string; default?: boolean; registration_date: string; deregistration_date?: string }[];
let incomplete: string | undefined;
const postInvoice = vi.fn<(options: RequestInit) => Promise<Response>>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tukonta-invoice-test-"));
  const path = join(dir, "config.json");
  const profile = { env: "sandbox", keyEnv: "TEST_T15_KEY", expectedCompanyId: "sandbox-company", allowWrite: true };
  writeFileSync(path, JSON.stringify({
    default: "sandbox", companies: {
      sandbox: profile, english: { ...profile, documentLanguage: "en" }, russian: { ...profile, documentLanguage: "ru" },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", path);
  vi.stubEnv("TEST_T15_KEY", key);
  customers = [customer];
  invoices = [];
  activities = [];
  incomplete = undefined;
  postInvoice.mockReset().mockImplementation(async () => {
    invoices.push(listed);
    return Response.json(created);
  });
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, options) => {
    const { pathname, searchParams, hostname } = new URL(String(url));
    expect(hostname).toBe("api-sandbox.tukonta.com");
    if (options?.method === "POST") {
      expect(pathname).toBe("/v1/invoices/");
      return postInvoice(options);
    }
    expect(options?.method).toBe("GET");
    if (pathname === "/v1/company/") {
      return Response.json({ id: "sandbox-company", business_name: "Sandbox SL", cif: "B00000101", activities });
    }
    if (pathname.startsWith("/v1/customers/") && !pathname.endsWith("/")) {
      const match = customers.find(({ id }) => pathname.endsWith(`/${id}`));
      return match ? Response.json(match) : new Response(null, { status: 404 });
    }
    if (pathname.startsWith("/v1/invoices/") && !pathname.endsWith("/")) {
      const match = invoices.find(({ id }) => pathname.endsWith("/" + id));
      return match ? Response.json({
        transactions: [{ date: match.date, amount: match.total_amount, charged: false }],
        ...match,
      }) : new Response(null, { status: 404 });
    }
    const offset = Number(searchParams.get("offset"));
    const isCustomers = pathname === "/v1/customers/";
    if (isCustomers) expect(searchParams.has("filter")).toBe(false);
    else {
      expect(pathname).toBe("/v1/invoices/");
      expect(searchParams.get("minDate")).toBe(searchParams.get("maxDate"));
      expect(searchParams.has("issued")).toBe(false);
    }
    if (offset > 0 && pathname === incomplete) return new Response(null, { status: 400 });
    const all = isCustomers ? customers : invoices;
    const data = all.slice(offset, offset + 1);
    return Response.json({
      data, pagination: { offset, limit: 1, total: all.length, count: data.length, hasMore: offset + data.length < all.length },
    });
  }));
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(handler?: (card: string) => ElicitResult) {
  await client?.close();
  await server?.close();
  server = new StaticToolServer({ name: "invoice-tools", version: "1.0.0" });
  registerInvoiceTool(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(dir)));
  client = new Client({ name: "invoice-test", version: "1.0.0" },
    { capabilities: handler ? { elicitation: { form: {} } } : {} });
  if (handler) {
    client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
      expect(params).toMatchObject({
        mode: "form",
        requestedSchema: { required: ["decision"], properties: { decision: { enum: ["Создать", "Отмена"] } } },
      });
      return handler(params.message);
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
}

const prepare = async (overrides = {}) => expectJsonToolResult(CallToolResultSchema.parse(await client.callTool({
  name: "prepare_invoice", arguments: { action: "create", ...input, ...overrides },
}, CallToolResultSchema)));
const confirm = async (fields: Record<string, unknown> | undefined, overrides = {}) => expectJsonToolResult(CallToolResultSchema.parse(await client.callTool({
  name: "confirm_operation", arguments: { profile: "sandbox", operationId: fields?.operationId, token: fields?.token, ...overrides },
}, CallToolResultSchema)));
const journal = () => readFileSync(join(dir, "pending.json"), "utf8");
const events = () => pendingEntries(join(dir, "pending.json"));
const card = (result: { content?: unknown }) => JSON.stringify(result.content);

test.each([400, 409] as const)("показывает и журналирует причину HTTP %i при создании счёта", async (status) => {
  await connect();
  postInvoice.mockResolvedValueOnce(Response.json({
    message: `Factura no aceptada ${key}`,
    ...(status === 400 && { details: { "invoice_lines.0.vat_rate": "El tipo de IVA es obligatorio." } }),
  }, { status }));
  const preview = await prepare();
  const result = await confirm(preview.structuredContent);
  expect(result.structuredContent?.status).toBe(status === 400 ? "rejected" : "unknown");
  expect(card(result)).toContain("Factura no aceptada [redacted].");
  if (status === 400) expect(card(result)).toContain("строка 1, ставка НДС: El tipo de IVA es obligatorio.");
  expect(journal()).not.toContain("rejectionReason");
  expect(card(result) + journal()).not.toContain(key);
});
function differentLines(id: string) {
  return { ...listed, id, invoice_lines: listed.invoice_lines.map((line) => ({ ...line, concept: "Другая позиция" })) };
}

test("разрешает NIF по всем страницам, рассчитывает итоги Sandbox и подтверждает точное тело POST в форме", async () => {
  const elicitation = vi.fn((message: string) => {
    expect(message).toContain("Это черновик: счёт не выпускается и не отправляется в TicketBAI.");
    expect(message).toContain("статья доходов: Prestación de servicios (705)");
    expect(message).not.toMatch(/сч[её]т расходов|\b\d{10}\b/iu);
    expect(postInvoice).not.toHaveBeenCalled();
    return accept;
  });
  await connect(elicitation);
  customers.unshift({ ...customer, id: "other-customer", cif: "A00000000" });
  const result = await prepare({
    customerId: undefined, customerNif: "es b-00000000", note: "Consultoría", noteTranslation: "Консультация",
    lines: input.lines.map((line, index) => ({ ...line, incomeType: index === 0 ? "prestacion de servicios" : "Продажа товаров" })),
  });
  expect(result.structuredContent).toMatchObject({
    status: "preview", baseCents: 15004, vatCents: 2600, totalCents: 17604, confirmation: "elicitation",
    context: { companyName: "Sandbox SL", env: "sandbox" },
  });
  expect(card(result)).toContain("«Demo», NIF «B00000000»");
  expect(card(result)).toContain("176,04");
  expect(card(result)).toContain("В документе: «Consultoría» («Консультация»)");
  expect(card(result)).toContain("статья доходов: Prestación de servicios (705)");
  expect(card(result)).toContain("статья доходов: Venta de productos (700)");
  expect(postInvoice).not.toHaveBeenCalled();
  const confirmed = await confirm(result.structuredContent);
  expect(confirmed).toMatchObject({
    structuredContent: { status: "created", id: listed.id, confirmation: "elicitation" },
  });
  expect(card(result) + card(confirmed)).not.toMatch(/сч[её]т расходов|\b\d{10}\b/iu);
  expect(elicitation).toHaveBeenCalledOnce();
  const postBody = JSON.parse(String(postInvoice.mock.calls[0][0].body));
  expect(postBody).toEqual({
    customer: customer.id, description: input.description, date: input.date, note: "Consultoría", issued: false,
    invoice_lines: [
      { concept: input.lines[0].concept, quantity: 1.25, unit_price: 80.01, vat_rate: .21, income_type: "7050000000" },
      { concept: input.lines[1].concept, quantity: 1.75, unit_price: 28.59, vat_rate: .10, income_type: "7000000000" },
    ],
  });
  expect(postBody).not.toHaveProperty("serie");
  expect(events().map(({ state }) => state)).toEqual([]);
  expect(journal()).not.toContain(String(result.structuredContent?.token));
  expect(journal()).not.toContain(key);
});

test.each([
  { value: "9999999999", labels: ["статья доходов: Prestación de servicios (705)"] },
  { value: "субсидии", labels: ["статья доходов: Subvenciones ejercicio (740)", "статья доходов: Subvenciones otros ejercicios (746)"] },
])("отклоняет статью доходов $value и подсказывает варианты", async ({ value, labels }) => {
  await connect();
  const result = await prepare({ lines: input.lines.map((line) => ({ ...line, incomeType: value })) });
  expect(result).toMatchObject({ isError: true, structuredContent: { status: "rejected" } });
  for (const label of labels) expect(card(result)).toContain(label);
  expect(card(result)).not.toMatch(/сч[её]т расходов|\b\d{10}\b/iu);
  expect(result.structuredContent?.token).toBeUndefined();
  expect(postInvoice).not.toHaveBeenCalled();
});

test.each([0, 2])("NIF с %i совпадениями блокирует создание", async (count) => {
  await connect();
  customers = Array.from({ length: count }, (_, index) => ({ ...customer, id: `customer-${index}` }));
  const result = await prepare({ customerId: undefined, customerNif: customer.cif, allowDuplicate: true });
  expect(result.isError).toBe(true);
  expect(card(result)).toContain(count === 0 ? "Клиент не найден. Добавьте его в Tukonta, прежде чем готовить счёт."
    : "У нескольких клиентов такой NIF. Укажите ID нужного клиента.");
  expect(result.structuredContent?.token).toBeUndefined();
  expect(postInvoice).not.toHaveBeenCalled();
});

test("подставляет сегодняшнюю дату по Мадриду, количество 1 и код услуг", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-12T22:30:00Z"));
  await connect();
  const result = await prepare({ date: undefined, total: undefined, lines: [{ concept: "Consultoría", unitPrice: 50, vatRate: 21 }] });
  expect(card(result)).toContain("13.07.2026");
  expect(result.structuredContent).toMatchObject({ status: "preview", baseCents: 5000, vatCents: 1050, totalCents: 6050 });
  await confirm(result.structuredContent);
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body))).toMatchObject({
    date: "2026-07-13", issued: false,
    invoice_lines: [{ quantity: 1, unit_price: 50, vat_rate: .21, income_type: "7050000000" }],
  });
});

test("расхождение итога на цент блокирует выдачу токена", async () => {
  await connect();
  const result = await prepare({ total: 176.05 });
  expect(result).toMatchObject({ isError: true, structuredContent: { status: "rejected", totalCents: 17604 } });
  expect(card(result)).toContain("Итог по строкам отличается");
  expect(result.structuredContent?.token).toBeUndefined();
  expect(postInvoice).not.toHaveBeenCalled();
});

test("находит черновик и выпущенный счёт, игнорирует порядок строк и отличает другие позиции с тем же итогом", async () => {
  await connect();
  invoices = [differentLines("different"), listed, { ...listed, id: "issued-invoice", issued: true }];
  const result = await prepare({ lines: [...input.lines].reverse() });
  expect(result.structuredContent).toMatchObject({ status: "duplicate", matches: [listed.id, "issued-invoice"] });
  expect(card(result)).toContain(`Найденные ID — «${listed.id}», «issued-invoice»`);
  expect(result.structuredContent?.token).toBeUndefined();
  const override = await prepare({ allowDuplicate: true });
  expect(card(override)).toContain("Вы разрешаете создать ещё один такой счёт.");
  await expect(confirm(override.structuredContent)).resolves.toMatchObject({ structuredContent: { status: "created" } });
  expect(postInvoice).toHaveBeenCalledOnce();
  expect(events()).toEqual([]);
});

test.each(["/v1/customers/", "/v1/invoices/"])("неполная выборка %s блокирует даже с разрешением на дубликат", async (path) => {
  await connect();
  customers.push({ ...customer, id: "other-customer", cif: "A00000000" });
  invoices = [differentLines("different"), listed];
  incomplete = path;
  const result = await prepare({ customerId: undefined, customerNif: customer.cif, allowDuplicate: true });
  expect(result).toMatchObject({ isError: true, structuredContent: { status: "rejected" } });
  expect(card(result)).toContain(path.includes("customers") ? "проверить весь список клиентов" : "проверить все счета");
  expect(result.structuredContent?.token).toBeUndefined();
  expect(postInvoice).not.toHaveBeenCalled();
});

test("новое совпадение после предпросмотра блокирует POST", async () => {
  await connect();
  const preview = await prepare({ allowDuplicate: true });
  invoices = [listed];
  await expect(confirm(preview.structuredContent)).resolves.toMatchObject({
    isError: true, structuredContent: { status: "rejected", matches: [listed.id] },
  });
  expect(postInvoice).not.toHaveBeenCalled();
});

test("дополнительные поля при подтверждении и отмена формы блокируют POST", async () => {
  await connect(() => ({ action: "accept", content: { decision: "Отмена" } }));
  const preview = await prepare();
  await expect(confirm(preview.structuredContent, { issued: true, serie: "INJECTED" })).resolves.toMatchObject({ isError: true });
  await expect(confirm(preview.structuredContent)).resolves.toMatchObject({ structuredContent: { status: "cancelled" } });
  expect(postInvoice).not.toHaveBeenCalled();
});

test.each([true, undefined])("неожиданный статус issued=%s подтверждается в журнале с ошибкой контракта", async (issued) => {
  await connect();
  postInvoice.mockResolvedValueOnce(Response.json({ ...created, issued }));
  const preview = await prepare();
  const result = await confirm(preview.structuredContent);
  expect(result).toMatchObject({ isError: true, structuredContent: { status: "contract_error", id: created.id } });
  expect(card(result)).toContain("Сообщите владельцу компании");
  expect(events()).toEqual([]);
  expect((await confirm(preview.structuredContent)).isError).toBe(true);
  expect(postInvoice).toHaveBeenCalledOnce();
});

test.each([false, true])("после обрыва возвращает прежний черновик без карточки и без duplicate (allowDuplicate: %s)", async (allowDuplicate) => {
  await connect();
  invoices = [differentLines("older-same-amount")];
  postInvoice.mockImplementationOnce(async () => { throw new TypeError("response lost"); });
  const preview = await prepare();
  const result = await confirm(preview.structuredContent);
  expect(result).toMatchObject({ isError: true, structuredContent: { status: "unknown" } });
  expect(card(result)).toContain("Результат операции «Создать черновик счёта» неизвестен. Проверьте черновики за");
  expect(events().at(-1)).toMatchObject({ state: "unknown", tool: "create_invoice_draft" });
  await connect();
  invoices.push({ ...listed, id: "issued-later", issued: true });
  await expect(prepare()).resolves.toMatchObject({ structuredContent: { status: "unknown" } });
  invoices.push(listed);
  const recovered = await prepare({ allowDuplicate });
  expect(recovered.structuredContent).toMatchObject({ status: "created", id: listed.id, issued: false, recovered: true });
  expect(recovered.structuredContent).not.toHaveProperty("token");
  expect(card(recovered)).not.toContain("Подтверждено ответом в чате");
  expect(card(recovered)).toContain("Сверено по чтению");
  expect(events()).toEqual([]);
  expect(postInvoice).toHaveBeenCalledOnce();
});

test("несколько новых черновиков не снимают unknown", async () => {
  await connect();
  postInvoice.mockImplementationOnce(async () => {
    invoices = [listed, { ...listed, id: "another" }];
    throw new TypeError("response lost");
  });
  const preview = await prepare();
  await expect(confirm(preview.structuredContent)).resolves.toMatchObject({ structuredContent: { status: "unknown" } });
  await expect(prepare({ allowDuplicate: true })).resolves.toMatchObject({ structuredContent: { status: "unknown" } });
  expect(postInvoice).toHaveBeenCalledOnce();
});

const t26Lines = t26.request.invoice_lines.map((line) => ({
  concept: line.concept, quantity: line.quantity, unitPrice: line.unit_price, vatRate: 21, incomeType: line.income_type,
  retentionRate: line.retention_rate === undefined ? undefined : 15,
  surchargeRate: line.surcharge_rate === undefined ? undefined : 5.2,
}));

test("формирует карточку и отправляет налоги, footer и платежи с итогом живой пробы T26", async () => {
  customers = [{ ...customer, has_surcharge: true }];
  await connect();
  const { date, footer, transactions } = t26.request;
  const preview = await prepare({
    date, footer, footerTranslation: "Проверка текста", lines: t26Lines, total: t26.read.body.total_amount,
    payments: transactions.map(({ date, amount }) => ({ date, amount })),
  });
  expect(preview.structuredContent).toMatchObject({
    status: "preview", baseCents: 110000, vatCents: 23100, retentionCents: 15000, surchargeCents: 520, totalCents: 118620,
    lines: [{ retentionCents: 15000, surchargeCents: 0 }, { retentionCents: 0, surchargeCents: 520 }],
  });
  for (const fragment of ["удержание IRPF 15", "150,00", "надбавка к НДС 5,2", "5,20", "Итого к оплате", "1\u00a0186,20",
    "«Prueba footer» («Проверка текста»)", "600,00", "07.01.2027", "586,20", "06.02.2027"]) {
    expect(card(preview)).toContain(fragment);
  }
  await confirm(preview.structuredContent);
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body))).toStrictEqual({
    customer: customer.id, description: input.description, date, issued: false,
    invoice_lines: t26.request.invoice_lines, footer, transactions,
  });
});

test("сохраняет отметку полученной суммы в первоначальном графике черновика", async () => {
  await connect();
  const date = "2026-12-30";
  const payments = [{ date, amount: 50, charged: true }, { date, amount: 126.04 }];
  const preview = await prepare({ payments });
  expect(card(preview)).toContain("50,00\u00a0€ получено 30.12.2026");
  await confirm(preview.structuredContent);
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body)).transactions).toEqual([
    payments[0], { ...payments[1], charged: false },
  ]);
});

test("сохраняет прежние байты тела и показывает цитаты в карточке", async () => {
  await connect();
  const preview = await prepare();
  const text = preview.content?.[0];
  expect(text?.type === "text" && text.text.split("\n").slice(1, -1)).toEqual([
    `Черновик счёта от 03.12.2026. «${draft.description}»`,
    "Клиент — «Demo», NIF «B00000000».",
    `• «${input.lines[0].concept}» — 1,25 × 80,01\u00a0€, НДС 21%, статья доходов: Prestación de servicios (705).`,
    `• «${input.lines[1].concept}» — 1,75 × 28,59\u00a0€, НДС 10%, статья доходов: Venta de productos (700).`,
    "База — 150,04\u00a0€. НДС — 26,00\u00a0€. Итого — 176,04\u00a0€.",
    "Это черновик: счёт не выпускается и не отправляется в TicketBAI.",
  ]);
  await confirm(preview.structuredContent);
  expect(String(postInvoice.mock.calls[0][0].body)).toBe(JSON.stringify({
    customer: customer.id, description: input.description, date: input.date, issued: false,
    invoice_lines: [
      { concept: input.lines[0].concept, quantity: 1.25, unit_price: 80.01, vat_rate: .21, income_type: "7050000000" },
      { concept: input.lines[1].concept, quantity: 1.75, unit_price: 28.59, vat_rate: .10, income_type: "7000000000" },
    ],
  }));
});

test("recargo требует включённого режима, а для клиента с режимом показывает стандартную ставку", async () => {
  await connect();
  expect(card(await prepare({ lines: t26Lines, total: undefined }))).toContain("У клиента не включён recargo de equivalencia");
  customers = [{ ...customer, has_surcharge: true }];
  const preview = await prepare();
  expect(card(preview)).toContain("Стандартная ставка для этого НДС — 5,2");
  await confirm(preview.structuredContent);
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body)).invoice_lines[0]).not.toHaveProperty("surcharge_rate");
});

test("IRPF 12% предупреждает о выпуске, а сумма без указанного удержания даёт подсказку T25", async () => {
  await connect();
  const line = { concept: "Consultoría", unitPrice: 1000, vatRate: 21 };
  const preview = await prepare({ total: 1090, lines: [{ ...line, retentionRate: 12 }] });
  expect(preview.structuredContent?.status).toBe("preview");
  expect(card(preview)).toContain("При выпуске Tukonta может не принять ставку 12");
  const mismatch = await prepare({ total: 1060, lines: [line] });
  expect(mismatch.structuredContent?.status).toBe("rejected");
  expect(card(mismatch)).toContain("Похоже, в документе удержан IRPF 15%");
});

test.each([-1, 101])("отклоняет ставку IRPF %s вне диапазона", async (retentionRate) => {
  await connect();
  const result = await prepare({ lines: [{ ...input.lines[0], retentionRate }] });
  expect(result.isError).toBe(true);
  expect(postInvoice).not.toHaveBeenCalled();
});

test("проверяет сумму графика до записи и превращает dueDate в один неоплаченный платёж", async () => {
  await connect();
  const date = "2027-01-07";
  expect(card(await prepare({ payments: [{ date, amount: 176.03 }] }))).toContain("Сумма платежей должна равняться итогу");
  expect(card(await prepare({ dueDate: date, payments: [{ date, amount: 176.04 }] }))).toContain("одну дату оплаты или график");
  expect(postInvoice).not.toHaveBeenCalled();
  const preview = await prepare({ dueDate: date });
  await confirm(preview.structuredContent);
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body)).transactions).toEqual([{ date, amount: 176.04, charged: false }]);
});

test("при нескольких видах показывает основной и проверяет код и период указанной деятельности", async () => {
  activities = [
    { epigraph: "101", default: true, name: "Consultoría", registration_date: "2020-01-01" },
    { epigraph: "202", name: "Comercio", registration_date: "2026-03-01", deregistration_date: "2026-12-01" },
  ];
  await connect();
  expect(card(await prepare())).toContain("Вид деятельности — «Consultoría» («101»)");
  expect(card(await prepare({ epigraph: "999" }))).toContain("Вид деятельности «999» не найден");
  expect(card(await prepare({ epigraph: "202" }))).toContain("вне периода регистрации деятельности «202»");
  expect(card(await prepare({ epigraph: "202", date: "2026-02-28" }))).toContain("вне периода регистрации");
  expect(postInvoice).not.toHaveBeenCalled();
  const preview = await prepare({ epigraph: "202", date: "2026-12-01" });
  expect(card(preview)).toContain("Вид деятельности — «Comercio» («202»)");
  await confirm(preview.structuredContent);
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body)).epigraph).toBe("202");
});

test("при одной деятельности пропускает epigraph, проверяет язык footer и предупреждает при НДС 0", async () => {
  activities = [{ epigraph: "101", default: true, name: "Consultoría", registration_date: "2020-01-01" }];
  await connect();
  expect(card(await prepare({ epigraph: "999" }))).toContain("Вид деятельности «999» не найден");
  expect(card(await prepare({ footer: "Основание освобождения" }))).toContain("содержит кириллицу");
  const preview = await prepare({ epigraph: "101", total: undefined, lines: [{ ...input.lines[0], vatRate: 0 }] });
  expect(card(preview)).not.toContain("Вид деятельности");
  expect(card(preview)).toContain("Для счёта без НДС обычно нужна пометка");
  await confirm(preview.structuredContent);
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body))).not.toHaveProperty("epigraph");
});

test("поиск дублей и восстановление различают удержание по строкам даже при одинаковом итоге", async () => {
  const lines = ["Primera", "Segunda"].map((concept, index) => ({
    concept, quantity: 1, unitPrice: 100, vatRate: 21, incomeType: "service", retentionRate: index === 0 ? 15 : 0,
  }));
  const known = (id: string, rates: [number, number]) => ({
    ...listed, id, total_amount: 227,
    invoice_lines: lines.map((line, index) => ({
      ...listed.invoice_lines[0], concept: line.concept, quantity: 1, unit_price: 100, vat_rate: 0.21, retention_rate: rates[index],
    })),
  });
  invoices = [known("different-tax", [0, 0.15])];
  await connect();
  const preview = await prepare({ lines, total: 227 });
  expect(preview.structuredContent?.status).toBe("preview");
  postInvoice.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent)).structuredContent?.status).toBe("unknown");
  invoices.push(known("different-tax-later", [0, 0.15]));
  await connect();
  expect((await prepare({ lines, total: 227 })).structuredContent?.status).toBe("unknown");
  invoices.push(known("matching-tax", [0.15, 0]));
  expect(card(await prepare({ lines, total: 227 }))).toContain("Сверено по чтению");
  expect((await prepare({ lines, total: 227 })).structuredContent).toMatchObject({ status: "duplicate", matches: ["matching-tax"] });
  expect(postInvoice).toHaveBeenCalledOnce();
});

test("ключ из входа и ответа API не появляется в карточке, результате и журнале", async () => {
  await connect();
  const rejected = await prepare({ note: key });
  expect(rejected.isError).toBe(true);
  expect(JSON.stringify(rejected)).not.toContain(key);
  const invalidLine = await prepare({ lines: [{ ...input.lines[0], [key]: true }] });
  expect(invalidLine.isError).toBe(true);
  expect(JSON.stringify(invalidLine)).not.toContain(key);
  const preview = await prepare();
  postInvoice.mockResolvedValueOnce(Response.json({ ...created, note: key }));
  const response = await confirm(preview.structuredContent);
  expect(response.structuredContent).toMatchObject({ status: "unknown" });
  expect(JSON.stringify(preview)).not.toContain(key);
  expect(JSON.stringify(response)).not.toContain(key);
  expect(journal()).not.toContain(key);
});

test("с испанским по умолчанию просит перевести строку или получить явное исключение", async () => {
  await connect();
  const lines = [{ concept: "Консультация", unitPrice: 50, vatRate: 21 }];
  const rejected = await prepare({ lines, total: undefined });
  expect(rejected).toMatchObject({ isError: true, structuredContent: { status: "rejected" } });
  for (const fragment of ["Консультация", "испанском", "Consultoría", "оставить оригинал"]) {
    expect(card(rejected)).toContain(fragment);
  }
  expect(rejected.structuredContent?.token).toBeUndefined();
  const allowed = await prepare({ lines, total: undefined, keepOriginalText: true });
  expect(allowed.structuredContent?.status).toBe("preview");
  await confirm(allowed.structuredContent);
  const body = JSON.parse(String(postInvoice.mock.calls[0][0].body));
  expect(body.invoice_lines[0].concept).toBe("Консультация");
  expect(body).not.toHaveProperty("keepOriginalText");
});

test("использует язык выбранного профиля для проверки текста счёта", async () => {
  await connect();
  const lines = [{ concept: "Консультация", unitPrice: 50, vatRate: 21 }];
  const english = await prepare({ profile: "english", lines, total: undefined });
  expect(english.structuredContent?.status).toBe("rejected");
  expect(card(english)).toContain("английском");
  expect(card(english)).toContain("Consulting");
  const russian = await prepare({ profile: "russian", lines, total: undefined });
  expect(russian.structuredContent?.status).toBe("preview");
});

test.each([
  { description: "Otro servicio" }, { note: "Otra nota" }, { footer: "Otro pie" },
  { transactions: [{ date: listed.date, amount: listed.total_amount, charged: true }] },
])("для восстановления требуется полное содержимое черновика %j", async (changed) => {
  await connect();
  const preview = await prepare();
  postInvoice.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent)).structuredContent?.status).toBe("unknown");
  invoices = [{ ...listed, ...changed }];
  await connect();
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect(postInvoice).toHaveBeenCalledOnce();
});

test.each([
  { args: { epigraph: "202" }, expected: "202", wrong: "101" },
  { args: {}, expected: "101", wrong: "202" },
])("для восстановления требуется совпадение кода деятельности $expected", async ({ args, expected, wrong }) => {
  activities = [
    { epigraph: "101", name: "Consultoría", default: true, registration_date: "2026-01-01" },
    { epigraph: "202", name: "Comercio", registration_date: "2026-01-01" },
  ];
  await connect();
  const preview = await prepare(args);
  expect(preview.structuredContent?.summary).toContain(`(«${expected}»)`);
  postInvoice.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent)).structuredContent?.status).toBe("unknown");
  const variant = { ...listed, epigraph: wrong };
  invoices = [listed];
  await connect();
  expect((await prepare(args)).structuredContent?.status).toBe("unknown");
  invoices = [variant];
  expect((await prepare(args)).structuredContent?.status).toBe("unknown");
  expect(postInvoice).toHaveBeenCalledOnce();
  invoices = [{ ...variant, epigraph: expected }];
  expect((await prepare(args)).structuredContent).toMatchObject({ id: listed.id, recovered: true });
});

test("checks the only business activity before creating an invoice and omits the optional epigraph", async () => {
  activities = [{ epigraph: "184500", name: "Consultoría", registration_date: "2026-12-01" }];
  await connect();
  const rejected = await prepare({ date: "2026-11-30" });
  expect(rejected.structuredContent?.status).toBe("rejected");
  expect(postInvoice).not.toHaveBeenCalled();
  const card = await prepare();
  expect(card.structuredContent?.status).toBe("preview");
  await client.callTool({ name: "confirm_operation", arguments: {
    profile: "sandbox", operationId: card.structuredContent?.operationId, token: card.structuredContent?.token,
  } });
  expect(postInvoice).toHaveBeenCalledOnce();
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body))).not.toHaveProperty("epigraph");
});

test.each(["current", "legacy"])("a single activity constrains draft recovery with a %s journal entry", async (version) => {
  activities = [{ epigraph: "101", name: "Consultoría", registration_date: "2026-01-01" }];
  await connect();
  const preview = await prepare();
  postInvoice.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent)).structuredContent?.status).toBe("unknown");
  expect(JSON.parse(String(postInvoice.mock.calls[0][0].body))).not.toHaveProperty("epigraph");
  const [entry] = events();
  expect(entry.evidence?.epigraph).toBe(businessKey("epigraph", "101"));
  if (version === "legacy") {
    delete entry.evidence?.epigraph;
    writeFileSync(join(dir, "pending.json"), JSON.stringify([entry]));
  }
  invoices = [{ ...listed, epigraph: "202" }];
  await connect();
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  invoices = [listed];
  expect((await prepare()).structuredContent).toMatchObject({ status: "created", id: listed.id, recovered: true });
  expect(postInvoice).toHaveBeenCalledOnce();
});

test("recovering an invoice after the default activity changes reports that no new write occurred", async () => {
  activities = [
    { epigraph: "101", name: "Consultoría", default: true, registration_date: "2026-01-01" },
    { epigraph: "202", name: "Comercio", registration_date: "2026-01-01" },
  ];
  await connect();
  const preview = await prepare();
  postInvoice.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent)).structuredContent?.status).toBe("unknown");
  invoices = [{ ...listed, epigraph: "101" }];
  activities[0].default = false;
  activities[1].default = true;
  await connect();
  const recovered = await prepare();
  expect(recovered.structuredContent).toMatchObject({
    status: "created", id: listed.id, recovered: true, newOperationPerformed: false,
  });
  expect(recovered.structuredContent).not.toHaveProperty("token");
  expect(postInvoice).toHaveBeenCalledOnce();
});

test("rejects a mixed-sign payment schedule adding up to the invoice total", async () => {
  await connect();
  const date = input.date;
  const result = await prepare({
    total: 100, lines: [{ concept: "Consulta", unitPrice: 100, vatRate: 0 }],
    payments: [{ date, amount: 120 }, { date, amount: -20 }],
  });
  expect(result.structuredContent?.status).toBe("rejected");
  expect(postInvoice).not.toHaveBeenCalled();
});
