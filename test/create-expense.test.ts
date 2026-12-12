import { pendingEntries } from "./pending-entries.js";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/server";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { translate } from "../src/i18n/index.js";
import { loadConfig } from "../src/config/index.js";
import { createCompanyScope } from "../src/tools/context.js";
import { registerExpenseTool } from "../src/tools/prepare-expense.js";
import { maxPdfBytes, openPdfPage } from "../src/write/expense-pdf.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import createFixture from "./fixtures/expenses/live-create-post.json" with { type: "json" };
import detailFixture from "./fixtures/expenses/live-create-get.json" with { type: "json" };
import attachmentFixture from "./fixtures/expenses/live-create-attachment.json" with { type: "json" };
import t27Asset from "./fixtures/expenses/live-t27-asset.json" with { type: "json" };
import t27Payments from "./fixtures/expenses/live-t27-payments.json" with { type: "json" };
import t27Surcharge from "./fixtures/expenses/live-t27-surcharge.json" with { type: "json" };
import duaFixture from "./fixtures/expenses/live-t32-dua-confirmed.json" with { type: "json" };
import { expectJsonToolResult } from "./tool-result.js";

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, randomBytes: vi.fn(crypto.randomBytes), randomUUID: vi.fn(crypto.randomUUID) };
});

const key = "tuk_test_t14_fixture";
const provider = detailFixture.provider;
const bytes = Buffer.from("%PDF-1.4\nexample fixture");
const base = {
  profile: "sandbox",
  providerId: provider.id,
  expenseNumber: detailFixture.expense_number,
  date: detailFixture.date,
  lines: detailFixture.expense_lines.map((line, index) => ({
    concept: line.concept, amount: line.amount, expenseType: line.expense_type,
    vatRate: Math.round(line.vat_rate * 100), ...(index === 1 && { imputation: 50 }),
  })),
  total: detailFixture.total_amount,
};
const notaryLines = (fee: number, disbursements: number, retentionRate?: number) => [
  { concept: "Honorarios", amount: fee, expenseType: "6230000000", vatRate: 21, retentionRate },
  { concept: "Suplidos", amount: disbursements, expenseType: "6290000000", vatRate: 0 },
];
const accept: ElicitResult = { action: "accept", content: { decision: "Создать" } };
type Provider = typeof provider & { country_code?: string };
type Expense = Omit<typeof detailFixture, "expense_lines"> & {
  note?: string;
  epigraph?: string;
  expense_lines: (typeof detailFixture.expense_lines[number] & { imputation?: number | null })[];
  transactions?: { date: string; amount: number; paid: boolean }[];
};
let dir: string;
let journalPath: string;
let client: Client;
let server: StaticToolServer;
let providers: Provider[];
let expenses: Expense[];
let providerPagesFail: boolean;
let expensePagesFail: boolean;
let activities: unknown;
let expectedExpenseDate: string;
const mainActivity = { epigraph: "184500", registration_date: "2026-12-01", deregistration_date: null, default: true };
const fetchMock = vi.fn<typeof fetch>();
const postExpense = vi.fn<(options: RequestInit) => Promise<Response>>();
const postAttachment = vi.fn<(options: RequestInit) => Promise<Response>>();
const localFetch = globalThis.fetch;

function events() {
  return pendingEntries(journalPath);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tukonta-expense-test-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", dir);
  journalPath = join(dir, "pending.json");
  const config = join(dir, "config.json");
  const profile = { env: "sandbox", keyEnv: "TEST_T14_KEY", expectedCompanyId: "sandbox-company", allowWrite: true };
  writeFileSync(config, JSON.stringify({
    default: "sandbox", companies: { sandbox: profile, alias: profile, read: { ...profile, allowWrite: false } },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  vi.stubEnv("TEST_T14_KEY", key);
  providers = [provider];
  expenses = [];
  providerPagesFail = false;
  expensePagesFail = false;
  activities = [mainActivity];
  expectedExpenseDate = base.date;
  postExpense.mockReset().mockImplementation(async () => {
    expenses.push(detailFixture);
    return Response.json(createFixture);
  });
  postAttachment.mockReset().mockImplementation(async () => Response.json(attachmentFixture));
  fetchMock.mockReset().mockImplementation(async (url, options) => {
    const { pathname, searchParams, hostname } = new URL(String(url));
    expect(hostname).toBe(process.env.TEST_T14_KEY === key ? "api-sandbox.tukonta.com" : "api.tukonta.com");
    if (pathname === "/v1/company/") {
      return Response.json({ id: "sandbox-company", business_name: "Sandbox SL", cif: "B00000101", activities });
    }
    if (options?.method === "POST") {
      if (pathname === "/v1/expenses/") return postExpense(options);
      expect(pathname).toBe(`/v1/expenses/${createFixture.id}/attachment`);
      return postAttachment(options);
    }
    expect(options?.method).toBe("GET");
    if (pathname.startsWith("/v1/providers/") && !pathname.endsWith("/")) {
      const match = providers.find(({ id }) => pathname.endsWith(`/${id}`));
      return match ? Response.json(match) : new Response(null, { status: 404 });
    }
    if (pathname.startsWith("/v1/expenses/") && !pathname.endsWith("/")) {
      const match = expenses.find(({ id }) => pathname.endsWith(`/${id}`));
      return match ? Response.json(match) : new Response(null, { status: 404 });
    }
    const offset = Number(searchParams.get("offset"));
    const isProviders = pathname === "/v1/providers/";
    if (isProviders) expect(searchParams.has("filter")).toBe(false);
    else {
      expect(pathname).toBe("/v1/expenses/");
      expect(searchParams.get("minDate")).toBe(expectedExpenseDate);
      expect(searchParams.get("maxDate")).toBe(expectedExpenseDate);
      expect(searchParams.has("issued")).toBe(false);
    }
    if (offset > 0 && (isProviders ? providerPagesFail : expensePagesFail)) return new Response(null, { status: 400 });
    const all = isProviders ? providers : expenses;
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

async function connect(handler?: () => ElicitResult, action = "Создать") {
  await client?.close();
  await server?.close();
  server = new StaticToolServer({ name: "expense-tools", version: "1.0.0" });
  registerExpenseTool(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(dir)));
  client = new Client({ name: "expense-test", version: "1.0.0" },
    { capabilities: handler ? { elicitation: { form: {} } } : {} });
  if (handler) {
    client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
      expect(params).toMatchObject({
        mode: "form",
        requestedSchema: { required: ["decision"], properties: { decision: { enum: [action, "Отмена"] } } },
      });
      return handler();
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
}

const prepare = async (overrides = {}) => expectJsonToolResult(CallToolResultSchema.parse(await client.callTool({
  name: "prepare_expense", arguments: { action: "create", ...base, ...overrides },
}, CallToolResultSchema)));
const confirm = async (fields: Record<string, unknown>, overrides = {}) => expectJsonToolResult(CallToolResultSchema.parse(await client.callTool({
  name: "confirm_operation", arguments: { profile: "sandbox", operationId: fields.operationId, token: fields.token, ...overrides },
}, CallToolResultSchema)));
const refresh = async (uploadFor: unknown, profile = "sandbox") => CallToolResultSchema.parse(await client.callTool({
  name: "prepare_expense", arguments: { action: "create", profile, uploadFor },
}, CallToolResultSchema));

function file(name: string, value: Buffer) {
  const path = join(dir, name);
  writeFileSync(path, value);
  return path;
}

const duaLines = (customsVat: { duaNumber?: string; admissionDate?: string; supplierExpenseId?: string }, expenseType?: string) =>
  duaFixture.expense.expense_lines.map((line) => ({
    concept: line.concept, amount: line.amount, vatRate: Math.round(line.vat_rate * 100),
    ...(line.customs_vat ? { customsVat, expenseType } : { expenseType: line.expense_type }),
  }));

test("расход с DUA включает в итог и график только импортный НДС", async () => {
  await connect();
  const lines = duaLines({ duaNumber: " 26 es 004811i0042731 ", admissionDate: "2026-12-08" });
  postExpense.mockResolvedValueOnce(Response.json({ id: "sandbox-expense", issued: true }));
  const result = await prepare({ lines, total: 306.8, confirm: true, dueDate: "2026-12-12" });
  expect(result.structuredContent).toMatchObject({
    status: "preview", baseCents: 8000, vatCents: 22680, totalCents: 30680,
    payments: [{ date: "2026-12-12", amount: 306.8, paid: false }],
  });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("НДС импорта по DUA №«26ES004811I0042731»") });
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("(не входит в итог), НДС 216,30") });
  expect((await confirm(result.structuredContent ?? {})).structuredContent).toMatchObject({ status: "created" });
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).toMatchObject({
    issued: true, expense_lines: [
      { amount: 50, vat_rate: 0.21 },
      { amount: 1030, expense_type: "6990000000", vat_rate: 0.21, customs_vat: true, dua_number: "26ES004811I0042731", dua_admission_date: "2026-12-08" },
      { amount: 30, vat_rate: 0 },
    ],
    transactions: [{ date: "2026-12-12", amount: 306.8, paid: false }],
  });
});

test.each([
  { customs: { duaNumber: "26EX004811I0042731", admissionDate: "2026-12-08" }, message: "действительный номер DUA" },
  { customs: { duaNumber: "26ES004811I0042731" }, message: "номер и дату принятия DUA" },
])("проверяет обязательные поля подтверждённого DUA до запроса Tukonta", async ({ customs, message }) => {
  await connect();
  const result = await prepare({ lines: duaLines(customs), total: 306.8, confirm: true });
  expect(result.isError).toBe(true);
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining(message) });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("сообщает причину HTTP 400 для связанного расхода из другой компании", async () => {
  await connect();
  postExpense.mockResolvedValueOnce(Response.json({ error: true }, { status: 400 }));
  const preview = await prepare({ lines: duaLines({ supplierExpenseId: "foreign-company-expense" }), total: 306.8 });
  const result = await confirm(preview.structuredContent ?? {});
  expect(result.isError).toBe(true);
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("ID расхода иностранного поставщика в этой же компании") });
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body)).expense_lines[1]).toMatchObject({
    customs_vat: true, dua_supplier_expense: "foreign-company-expense",
  });
});

test("отклоняет чужую статью в строке таможенного НДС", async () => {
  await connect();
  const result = await prepare({ lines: duaLines({}, "6290000000"), total: 306.8 });
  expect(result.isError).toBe(true);
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Gastos no deducibles (699)") });
  expect(postExpense).not.toHaveBeenCalled();
});

test("показывает очищенную причину HTTP 400 и записывает её в событие отказа", async () => {
  await connect();
  postExpense.mockResolvedValueOnce(Response.json({
    error: true, message: `Fecha inválida\n${key}`,
    details: { date: "Fuera del periodo.", "expense_lines.0.vat_rate": "IVA obligatorio", otro: "Compruebe el campo." },
  }, { status: 400 }));
  const preview = await prepare();
  const result = await confirm(preview.structuredContent ?? {});
  const reason = "Fecha inválida [redacted]. дата: Fuera del periodo. строка 1, ставка НДС: IVA obligatorio. otro: Compruebe el campo.";
  expect(result).toMatchObject({
    isError: true, structuredContent: { status: "rejected" },
    content: [{ text: expect.stringContaining(`Операция «Создать расход» не выполнена: ${reason}`) }, { type: "text", text: expect.any(String) }],
  });
  expect(events()).toEqual([]);
  expect(JSON.stringify(result) + JSON.stringify(events())).not.toContain(key);
});

test("до начала основной деятельности возвращает вопрос без карточки и токена", async () => {
  await connect();
  activities = [mainActivity];
  const result = await prepare({ date: "2026-11-15" });
  expect(result.structuredContent).toMatchObject({ status: "before_activity", activityStartDate: "2026-12-01" });
  expect(result.structuredContent?.token).toBeUndefined();
  expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining(
    "Деятельность компании в Tukonta начинается 01.12.2026, поэтому Tukonta не примет расход с этой датой. Что сделать: пропустить этот документ или создать черновик с датой 01.12.2026?",
  ) });
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(postExpense).not.toHaveBeenCalled();
});

test.each([undefined, true])("отклоняет неизвестный код при единственной деятельности (перенос: %s)", async (moveToActivityStart) => {
  await connect();
  activities = [mainActivity];
  const result = await prepare({ date: "2026-11-15", epigraph: "999", moveToActivityStart });
  expect(result).toMatchObject({
    isError: true, structuredContent: { status: "rejected" },
    content: [{ text: expect.stringContaining("Вид деятельности «999» не найден у компании в Tukonta.") },
      { type: "text", text: expect.any(String) }],
  });
  expect(result.structuredContent?.token).toBeUndefined();
  expect(postExpense).not.toHaveBeenCalled();
});

test("не отправляет в POST код единственной деятельности", async () => {
  await connect();
  activities = [mainActivity];
  const preview = await prepare({ epigraph: mainActivity.epigraph });
  expect(preview.structuredContent?.summary).toContain("Код вида деятельности по IAE: «184500».");
  expect(preview.structuredContent?.status).toBe("preview");
  expect((await confirm(preview.structuredContent!)).structuredContent?.status).toBe("created");
  expect(postExpense).toHaveBeenCalledOnce();
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).not.toHaveProperty("epigraph");
});

test.each([false, true])("показывает выбранный IAE и отклоняет его смену до POST (несколько видов: %s)", async (multiple) => {
  await connect();
  const primary = { epigraph: mainActivity.epigraph, default: true };
  const other = { ...primary, epigraph: "101", default: false };
  activities = multiple ? [primary, other] : [primary];
  const preview = await prepare();
  expect(preview.structuredContent?.summary).toContain("Код вида деятельности по IAE: «184500».");
  activities = multiple ? [{ ...mainActivity, default: false }, { ...other, default: true }] : [other];
  expect((await confirm(preview.structuredContent!)).structuredContent).toMatchObject({
    status: "rejected", summary: expect.stringContaining("Данные вида деятельности изменились. Запросите новый предпросмотр."),
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("для заданного epigraph проверяет период второй деятельности", async () => {
  await connect();
  activities = [mainActivity, { epigraph: "184501", registration_date: "2027-01-15", deregistration_date: null }];
  const result = await prepare({ epigraph: "184501" });
  expect(result.structuredContent).toMatchObject({ status: "before_activity", activityStartDate: "2027-01-15" });
  expect(result.structuredContent?.token).toBeUndefined();
  expect(postExpense).not.toHaveBeenCalled();
});

test.each([
  { note: undefined, documentLanguage: "es", dateNote: "Fecha del documento: 15.11.2026." },
  { note: undefined, documentLanguage: "fr", dateNote: "Date du document : 15.11.2026." },
  { note: undefined, documentLanguage: "fi-FI", dateNote: "Fecha del documento: 2026-11-15." },
  { note: "Factura recibida", documentLanguage: "ru-RU", dateNote: "Дата документа: 15.11.2026." },
])("сохраняет примечание об исходной дате при языке документа $documentLanguage", async ({
  note, documentLanguage, dateNote,
}) => {
  const path = join(dir, "config.json");
  const config = loadConfig(path);
  config.companies.sandbox.documentLanguage = documentLanguage;
  writeFileSync(path, JSON.stringify(config));
  await connect();
  activities = [{ ...mainActivity, default: false }];
  expectedExpenseDate = "2026-12-01";
  const preview = await prepare({ date: "2026-11-15", note, moveToActivityStart: true });
  expect(preview.structuredContent?.status).toBe("preview");
  expect(JSON.stringify(preview.content)).toContain("Дата в Tukonta — 01.12.2026 (в документе — 15.11.2026).");
  expect(await confirm(preview.structuredContent ?? {})).toMatchObject({ structuredContent: { status: "created" } });
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).toMatchObject({
    date: "2026-12-01", note: note ? `${note} ${dateNote}` : dateNote,
  });
});

test("only summary changes for the same expense preview in EN, RU, ES and EU", async () => {
  await connect();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
  const operationId = "31415926-5358-4793-8238-462643383279";
  const token = Buffer.alloc(32, 7);
  const responses = [];
  for (const language of ["en", "ru", "es", "eu"]) {
    vi.stubEnv("TUKONTA_MCP_LANG", language);
    vi.mocked(randomUUID).mockReturnValueOnce(operationId);
    vi.mocked(randomBytes).mockImplementationOnce(() => token);
    const { summary, ...fields } = (await prepare()).structuredContent!;
    responses.push({ summary, fields });
  }
  expect(new Set(responses.map(({ summary }) => summary)).size).toBe(4);
  expect(responses[0].fields).toMatchObject({
    status: "preview", operation: "create_expense", operationId, token: token.toString("base64url"),
    shortCode: "314159", expiresAt: "2026-12-10T12:05:00.000Z",
  });
  for (const { fields } of responses.slice(1)) expect(fields).toEqual(responses[0].fields);
  const created = (await confirm(responses[0].fields)).structuredContent;
  expect(created).toMatchObject({ status: "created", operation: "create_expense", id: createFixture.id });
});

test.each([60_000, 300_000])("confirmation form accepts consent only before the five-minute expiry (%i ms)", async (elapsed) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const request = vi.spyOn(Server.prototype, "request");
  try {
    await connect(() => {
      vi.setSystemTime(start + elapsed);
      return accept;
    });
    const preview = (await prepare()).structuredContent!;
    vi.setSystemTime(start + 5_000);
    const result = await confirm(preview);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ method: "elicitation/create" }),
      expect.objectContaining({ timeout: 295_000, resetTimeoutOnProgress: false }),
    );
    expect(result.structuredContent?.status).toBe(elapsed < 300_000 ? "created" : "cancelled");
    expect(postExpense).toHaveBeenCalledTimes(elapsed < 300_000 ? 1 : 0);
  } finally { request.mockRestore(); }
});

test.each([
  { profile: "alias", context: { profile: "alias", env: "sandbox" } },
  { profile: "unknown", context: { profile: null, env: null } },
])("rejects a missing preview for $profile without HTTP requests", async ({ profile, context }) => {
  await connect();
  const result = await confirm({ operationId: randomUUID(), token: "unused" }, { profile });
  expect(result.isError).toBe(true);
  expect(result.content[0]).toMatchObject({
    text: expect.stringContaining(translate("ru", "writeConfirmation.thisPreviewCanNoLonger")),
  });
  expect(result.structuredContent?.context).toMatchObject(context);
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([false, true])("timely form consent survives expiry unless the preview is replaced (replaced: %s)", async (replaced) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

  let startGet!: () => void;
  let finishGet!: () => void;
  const getStarted = new Promise<void>((resolve) => { startGet = resolve; });
  const getBlocked = new Promise<void>((resolve) => { finishGet = resolve; });
  const fetch = fetchMock.getMockImplementation()!;
  await connect(() => {
    fetchMock.mockImplementationOnce(async (...args) => {
      expect(new URL(String(args[0])).pathname).toBe("/v1/company/");
      startGet();
      await getBlocked;
      return fetch(...args);
    });
    return accept;
  });

  const preview = await prepare();
  expect(preview.structuredContent?.status).toBe("preview");
  await vi.advanceTimersByTimeAsync(299_999);
  const confirmation = confirm(preview.structuredContent!);
  let replacement: ReturnType<typeof prepare> | undefined;
  try {
    expect(await Promise.race([getStarted, confirmation])).toBeUndefined();
    // Run the preview cleanup timer while the accepted response still waits for the GET.
    await vi.advanceTimersByTimeAsync(2);
    if (replaced) {
      const providerRead = new Promise<void>((resolve) => {
        fetchMock.mockImplementation((...args) => {
          if (new URL(String(args[0])).pathname === "/v1/providers/" + provider.id) {
            resolve();
          }
          return fetch(...args);
        });
      });
      replacement = prepare({ note: "Factura corregida" });
      // Replacement invalidates the first card before reading the provider and waiting for the journal lock.
      expect(await Promise.race([providerRead, replacement])).toBeUndefined();
    }
    expect(postExpense).not.toHaveBeenCalled();
  } finally {
    finishGet();
  }

  const result = await confirmation;
  if (replacement) {
    // Let the replacement retry the journal lock after the first request releases it.
    await vi.advanceTimersByTimeAsync(25);
    expect((await replacement).structuredContent?.status).toBe("preview");
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.summary).toContain("Эту карточку уже нельзя подтвердить");
  } else {
    expect(result.structuredContent?.status).toBe("created");
  }
  expect(postExpense).toHaveBeenCalledTimes(replaced ? 0 : 1);
});

test("отзыв согласия на перенос делает прежний токен непригодным", async () => {
  await connect();
  activities = [mainActivity];
  expectedExpenseDate = "2026-12-01";
  const moved = await prepare({ date: "2026-11-15", moveToActivityStart: true });
  expect(moved.structuredContent?.status).toBe("preview");
  expect((await prepare({ date: "2026-11-15", moveToActivityStart: false })).structuredContent?.status).toBe("before_activity");
  expect((await confirm(moved.structuredContent ?? {})).isError).toBe(true);
  expect(postExpense).not.toHaveBeenCalled();
});

test("игнорирует перенос для допустимой даты и отзывает токен с другим выбором", async () => {
  await connect();
  activities = [mainActivity];
  const original = await prepare();
  const preview = await prepare({ moveToActivityStart: true });
  expect(JSON.stringify(preview.content)).toContain("Перенос на начало деятельности не применён");
  expect((await confirm(original.structuredContent ?? {})).isError).toBe(true);
  expect(await confirm(preview.structuredContent ?? {})).toMatchObject({ structuredContent: { status: "created" } });
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).toMatchObject({ date: base.date });
});

test("ищет дубль по дате переноса", async () => {
  await connect();
  activities = [mainActivity];
  expectedExpenseDate = "2026-12-01";
  expenses = [{ ...detailFixture, date: expectedExpenseDate }];
  const result = await prepare({ date: "2026-11-15", moveToActivityStart: true });
  expect(result.structuredContent).toMatchObject({ status: "duplicate", matches: [detailFixture.id] });
  expect(result.structuredContent?.token).toBeUndefined();
  expect(postExpense).not.toHaveBeenCalled();
});

test("перед записью отклоняет перенос, если дата начала изменилась после карточки", async () => {
  await connect();
  activities = [mainActivity];
  expectedExpenseDate = "2026-12-01";
  const preview = await prepare({ date: "2026-11-15", moveToActivityStart: true });
  activities = [{ ...mainActivity, registration_date: "2026-12-02" }];
  expect(await confirm(preview.structuredContent ?? {})).toMatchObject({
    structuredContent: { status: "rejected" },
    content: [{ text: expect.stringContaining("Период деятельности изменился") }, { type: "text", text: expect.any(String) }],
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("после окончания деятельности предлагает пропуск даже с флагом переноса", async () => {
  await connect();
  activities = [{ ...mainActivity, deregistration_date: "2026-12-02" }];
  const result = await prepare({ date: "2026-12-03", moveToActivityStart: true });
  expect(result.structuredContent).toMatchObject({ status: "after_activity", activityEndDate: "2026-12-02" });
  expect(result.structuredContent?.token).toBeUndefined();
  expect(JSON.stringify(result.content)).toContain("Пропустите этот документ.");
  expect(JSON.stringify(result.content)).not.toContain("создать черновик");
  expect(postExpense).not.toHaveBeenCalled();
});

test.each([[undefined], [[{ ...mainActivity, registration_date: "2026-02-31" }]]])(
  "при отсутствии корректного периода (%j) сохраняет исходную дату", async (period) => {
    await connect();
    activities = period;
    expectedExpenseDate = "2026-01-15";
    const preview = await prepare({ date: expectedExpenseDate });
    expect(await confirm(preview.structuredContent ?? {})).toMatchObject({ structuredContent: { status: "created" } });
    expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).toMatchObject({ date: expectedExpenseDate });
  },
);

test.each([0, 1, 2])("разрешает точный NIF по всем страницам, совпадений %i", async (count) => {
  await connect();
  const other = { ...provider, id: "other", cif: "B00000999" };
  providers = [other, ...Array.from({ length: count }, (_, index) => ({ ...provider, id: `provider-${index}` }))];
  const result = await prepare({ providerId: undefined, providerNif: "es b-00.000.102" });
  if (count === 1) expect(result).toMatchObject({
    structuredContent: { status: "preview" }, content: [{ text: expect.stringContaining(provider.business_name) }, { type: "text", text: expect.any(String) }],
  });
  else expect(result).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining(count ? "У нескольких поставщиков" : "не найден") }, { type: "text", text: expect.any(String) }],
  });
  expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/providers/?"))).toHaveLength(count + 1);
  expect(postExpense).not.toHaveBeenCalled();
});

test("не принимает частичный список поставщиков с одним найденным NIF", async () => {
  await connect();
  providers.push({ ...provider, id: "later" });
  providerPagesFail = true;
  expect(await prepare({ providerId: undefined, providerNif: provider.cif })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("весь список поставщиков") }, { type: "text", text: expect.any(String) }],
  });
});

test("суммирует округлённый НДС строк по Sandbox и допускает разницу в один цент", async () => {
  await connect();
  const result = await prepare({ total: base.total + 0.01 });
  expect(result).toMatchObject({ structuredContent: {
    status: "preview", baseCents: 15006, vatCents: 2600, totalCents: 17606, differenceCents: 1,
  } });
  const blocked = await prepare({ total: base.total + 0.02 });
  expect(blocked).toMatchObject({
    isError: true, structuredContent: { status: "rejected", differenceCents: 2 },
    content: [{ text: expect.stringContaining("больше чем на 1 цент") }, { type: "text", text: expect.any(String) }],
  });
  expect(blocked.structuredContent?.token).toBeUndefined();
  expect(postExpense).not.toHaveBeenCalled();
});

test.each([
  { expenseNumber: "A/07741", fee: 79.53, disbursements: 2.44, total: 86.74, retained: 1193, shown: "11,93", payable: "86,74" },
  { expenseNumber: "A/08663", fee: 704.93, disbursements: 18.73, total: 765.96, retained: 10574, shown: "105,74", payable: "765,96" },
])("учитывает IRPF с гонорара $expenseNumber в предпросмотре, при создании и поиске дубля", async (example) => {
  const { expenseNumber, fee, disbursements, total, retained, shown, payable } = example;
  await connect(() => accept);
  const fields = { expenseNumber, lines: notaryLines(fee, disbursements, 15), total };
  const review = await prepare(fields);
  const card = review.content[0];
  expect(card.type).toBe("text");
  if (card.type !== "text") throw new Error("Ожидалась текстовая карточка расхода");
  expect(card.text).toContain(`удержание IRPF 15% (${shown}\u00a0€)`);
  expect(card.text).toContain(`Удержание IRPF — ${shown}\u00a0€. Итого к оплате — ${payable}\u00a0€.`);
  expect(card.text.split("\n").find((row) => row.startsWith("• «Suplidos»"))).not.toContain("IRPF");
  expect(review.structuredContent).toMatchObject({ status: "preview", differenceCents: 0, retentionCents: retained });

  postExpense.mockImplementationOnce(async () => {
    expenses.push({ ...detailFixture, expense_number: expenseNumber, total_amount: total });
    return Response.json(createFixture);
  });
  expect(await confirm(review.structuredContent!)).toMatchObject({ structuredContent: { status: "created" } });
  const body = JSON.parse(String(postExpense.mock.calls[0][0].body));
  expect(body.expense_lines).toEqual([
    { concept: "Honorarios", amount: fee, expense_type: "6230000000", vat_rate: 0.21, imputation: 1, retention_rate: 0.15 },
    { concept: "Suplidos", amount: disbursements, expense_type: "6290000000", vat_rate: 0, imputation: 1 },
  ]);
  expect((await prepare(fields)).structuredContent).toMatchObject({
    status: "duplicate", matches: [detailFixture.id], retentionCents: retained, differenceCents: 0,
  });
});

test.each([86.74, 86.73, 86.75])("подсказывает IRPF с гонорара при итоге %s без явно заданной ставки", async (total) => {
  await connect();
  const review = await prepare({ expenseNumber: "A/07741", lines: notaryLines(79.53, 2.44), total });
  expect(review).toMatchObject({
    isError: true, structuredContent: { status: "rejected", retentionCents: 0, totalCents: 9867 },
    content: [{ text: expect.stringContaining("Похоже, в документе удержан IRPF 15% (11,93\u00a0€). Укажите ставку удержания в строке, с которой он удержан.") }, { type: "text", text: expect.any(String) }],
  });
  expect(review.structuredContent?.token).toBeUndefined();
  expect(postExpense).not.toHaveBeenCalled();
});

test.each([7, 19, 1])("подсказывает IRPF %i%% со всей базы", async (rate) => {
  await connect();
  const lines = [100, 200].map((amount) => ({ concept: "Honorarios", amount, expenseType: "6230000000", vatRate: 0 }));
  expect(await prepare({ lines, total: 300 - 3 * rate })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining(`IRPF ${rate}% (${3 * rate},00\u00a0€)`) }, { type: "text", text: expect.any(String) }],
  });
});

test.each([-1, 101])("отклоняет ставку IRPF %i вне диапазона", async (retentionRate) => {
  await connect();
  expect(await prepare({ lines: notaryLines(79.53, 2.44, retentionRate) })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("Укажите ставку удержания IRPF от 0 до 100%.") }],
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("localizes IRPF validation in English and then Spanish with the same tool schema", async () => {
  await connect();
  const invalid = { lines: notaryLines(79.53, 2.44, 101) };
  vi.stubEnv("TUKONTA_MCP_LANG", "en");
  expect(JSON.stringify((await prepare(invalid)).content)).toContain("Enter an IRPF withholding rate from 0 to 100%.");
  vi.stubEnv("TUKONTA_MCP_LANG", "es");
  expect(JSON.stringify((await prepare(invalid)).content)).toContain("Indica un tipo de retención de IRPF del 0 al 100 %.");
});

test("изменение ставки IRPF при той же сумме меняет отпечаток и требует новый токен", async () => {
  await connect();
  const fields = { expenseNumber: "A/07741", lines: notaryLines(79.53, 2.44, 15), total: 86.74 };
  const first = (await prepare(fields)).structuredContent!;
  const changedLines = notaryLines(79.53, 2.44, 15.001);
  const changed = (await prepare({ ...fields, lines: changedLines })).structuredContent!;
  expect(first).toMatchObject({ status: "preview", totalCents: 8674, retentionCents: 1193 });
  expect(changed).toMatchObject({ status: "preview", totalCents: 8674, retentionCents: 1193 });
  expect(first.operationId).not.toEqual(changed.operationId);
  expect(await confirm(changed, { token: first.token })).toMatchObject({ isError: true });
  expect((await confirm(first, { lines: changedLines })).isError).toBe(true);
  expect(await confirm(first)).toMatchObject({ isError: true });
  expect(postExpense).not.toHaveBeenCalled();
});

test("находит черновик и подтверждённый расход на следующих страницах", async () => {
  await connect();
  expenses = [
    { ...detailFixture, id: "another-number", expense_number: "another" },
    { ...detailFixture, id: "draft" },
    { ...detailFixture, id: "issued", issued: true },
    { ...detailFixture, id: "another-sum", total_amount: 176.07 },
    { ...detailFixture, id: "another-provider", provider: { ...provider, id: "different" } },
  ];
  expect(await prepare()).toMatchObject({ structuredContent: { status: "duplicate", matches: ["draft", "issued"] } });
  const override = await prepare({ allowDuplicate: true });
  expect(override).toMatchObject({ structuredContent: { status: "preview", matches: ["draft", "issued"] } });
  expect(postExpense).not.toHaveBeenCalled();
});

test("останавливает запись при неполном поиске на предпросмотре и перед POST", async () => {
  await connect();
  expenses = [{ ...detailFixture, id: "one", expense_number: "other" }, { ...detailFixture, id: "two" }];
  expensePagesFail = true;
  expect(await prepare({ allowDuplicate: true })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("Не удалось проверить все расходы") }, { type: "text", text: expect.any(String) }],
  });
  expenses = [];
  const preview = (await prepare()).structuredContent!;
  expenses = [{ ...detailFixture, id: "one", expense_number: "other" }, { ...detailFixture, id: "two" }];
  expect(await confirm(preview)).toMatchObject({ isError: true, structuredContent: { status: "rejected" } });
  expect(postExpense).not.toHaveBeenCalled();
});

test("новое совпадение, другой профиль, неверный токен и лишнее поле блокируют POST", async () => {
  await connect();
  const first = (await prepare()).structuredContent!;
  expect(await confirm(first, { profile: "alias" })).toMatchObject({ isError: true });
  expect(await confirm(first, { token: "unexpected" })).toMatchObject({ isError: true });
  expect(await confirm(first, { issued: true })).toMatchObject({ isError: true });
  expect(postExpense).not.toHaveBeenCalled();
  const another = (await prepare({ allowDuplicate: true })).structuredContent!;
  expenses = [detailFixture];
  expect(await confirm(another)).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("Совпадения изменились") }, { type: "text", text: expect.any(String) }],
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("проверяет NIF ещё раз перед POST и блокирует нового совпадающего поставщика", async () => {
  await connect();
  const fields = (await prepare({ providerId: undefined, providerNif: provider.cif })).structuredContent!;
  providers.push({ ...provider, id: "new-provider" });
  expect(await confirm(fields)).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("У нескольких поставщиков") }, { type: "text", text: expect.any(String) }],
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("отмена в форме погашает предпросмотр", async () => {
  const handler = vi.fn(() => ({ action: "accept", content: { decision: "Отмена" } }) satisfies ElicitResult);
  await connect(handler);
  const fields = (await prepare()).structuredContent!;
  expect(await confirm(fields)).toMatchObject({ structuredContent: { status: "cancelled" } });
  expect(await confirm(fields)).toMatchObject({ isError: true });
  expect(handler).toHaveBeenCalledTimes(1);
  expect(postExpense).not.toHaveBeenCalled();
});

test.each([
  ["receipt.txt", bytes, "в формате PDF"],
  ["too-large.pdf", Buffer.concat([bytes, Buffer.alloc(maxPdfBytes)]), "5 МБ"],
  ["forged.pdf", Buffer.from("some text"), "не распознан"],
])("отклоняет локальный файл %s", async (name, value, reason) => {
  await connect();
  expect(await prepare({ pdfPath: file(name, value) })).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining(reason) }, { type: "text", text: expect.any(String) }],
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("предпросмотр принимает PDF из временной папки системы", async () => {
  await connect();
  const home = join(dir, "home");
  mkdirSync(home);
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home);
  const pdfPath = file("from-temp.pdf", bytes);
  expect(await prepare({ pdfPath })).toMatchObject({
    structuredContent: { status: "preview", pdf: { name: "from-temp.pdf" } },
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("чтение PDF работает, когда домашняя папка является ссылкой", async () => {
  await connect();
  const actualHome = join(dir, "actual-home");
  const homeLink = join(dir, "linked-home");
  const temp = join(dir, "system-temp");
  mkdirSync(actualHome);
  mkdirSync(temp);
  symlinkSync(actualHome, homeLink, process.platform === "win32" ? "junction" : "dir");
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", homeLink);
  vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", temp);
  const pdfPath = join(actualHome, "inside.pdf");
  writeFileSync(pdfPath, bytes);
  const outside = file("outside.pdf", bytes);
  expect(await prepare({ pdfPath })).toMatchObject({
    structuredContent: { status: "preview", pdf: { name: "inside.pdf" } },
  });
  expect(await prepare({ pdfPath: outside })).toMatchObject({
    isError: true,
    structuredContent: {
      summary: expect.stringContaining("PDF должен лежать в домашней папке или во временной папке системы, не в скрытой папке. Сохраните файл туда или загрузите его по ссылке."),
    },
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("изменённый PDF того же размера требует новый предпросмотр", async () => {
  await connect(() => accept);
  const pdfPath = file("receipt.pdf", bytes);
  const preview = await prepare({ pdfPath });
  expect(preview).toMatchObject({ structuredContent: { pdf: { name: "receipt.pdf", size: bytes.length } } });
  const altered = Buffer.from(bytes);
  altered[altered.length - 1] = 0x61;
  writeFileSync(pdfPath, altered);
  expect(await confirm(preview.structuredContent!)).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("PDF изменился") }, { type: "text", text: expect.any(String) }],
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test.each(["attached", "rejected", "unknown"] as const)("возвращает ID черновика и статус PDF %s", async (status) => {
  const handler = vi.fn(() => accept);
  await connect(handler);
  activities = [mainActivity, { epigraph: "849.9", registration_date: mainActivity.registration_date }];
  const pdfPath = file("recibo.pdf", bytes);
  const review = await prepare({
    pdfPath, note: "Внутреннее примечание", epigraph: "849.9",
    lines: base.lines.map((line, index) => ({ ...line, expenseType: index === 0 ? "Прочие услуги" : "Otros servicios externos" })),
  });
  expect(String(review.structuredContent?.summary).match(/статья расходов: Otros servicios \(629\)/g)).toHaveLength(2);
  expect(review.content[0]).toMatchObject({ text: expect.stringContaining([
    "• «T14 test 1» — 100,02\u00a0€, НДС 21% (21,00\u00a0€), статья расходов: Otros servicios (629), доля учёта 100%.",
    "• «T14 test 2» — 50,04\u00a0€, НДС 10% (5,00\u00a0€), статья расходов: Otros servicios (629), доля учёта 50%.",
    "База — 150,06\u00a0€. НДС — 26,00\u00a0€. Итого — 176,06\u00a0€.",
  ].join("\n")) });
  const fields = review.structuredContent!;
  postExpense.mockImplementationOnce(async ({ body, headers, redirect }) => {
    expect(events().map(({ tool, state }) => [tool, state])).toEqual([["create_expense", "sent"]]);
    expect(headers).toMatchObject({ "Content-Type": "application/json", "X-API-KEY": key });
    expect(redirect).toBe("manual");
    expect(body).toBe(JSON.stringify({
      provider: provider.id, issued: false, date: base.date, expense_number: base.expenseNumber,
      expense_lines: [
        { concept: "T14 test 1", amount: 100.02, expense_type: "6290000000", vat_rate: 0.21, imputation: 1 },
        { concept: "T14 test 2", amount: 50.04, expense_type: "6290000000", vat_rate: 0.1, imputation: 0.5 },
      ],
      note: "Внутреннее примечание", epigraph: "849.9",
    }));
    expenses.push(detailFixture);
    return Response.json(createFixture);
  });
  postAttachment.mockImplementationOnce(async ({ body, headers, redirect }) => {
    expect(events().map(({ tool, state }) => [tool, state])).toEqual([
      ["attach_expense_pdf", "sent"],
    ]);
    expect(headers).toEqual({ Accept: "application/json", "X-API-KEY": key });
    expect(redirect).toBe("manual");
    expect(body).toBeInstanceOf(FormData);
    const form = body as FormData;
    expect([...form.keys()]).toEqual(["file"]);
    const pdf = form.get("file") as File;
    expect(pdf).toMatchObject({ name: "recibo.pdf", type: "application/pdf" });
    expect(Buffer.from(await pdf.arrayBuffer())).toEqual(bytes);
    if (status === "unknown") throw new Error(key);
    if (status === "rejected") return Response.json({ message: key }, { status: 413 });
    return Response.json(attachmentFixture);
  });
  const result = await confirm(fields);
  expect(result).toMatchObject({
    structuredContent: { status: "created", id: createFixture.id, pdfStatus: status, confirmation: "elicitation" },
    content: [{ text: expect.stringContaining(status === "attached" ? "PDF приложен" :
      status === "unknown" ? "Результат загрузки PDF неизвестен. Проверьте расход и вложение в Tukonta." : "Приложите файл в Tukonta вручную") }, { type: "text", text: expect.any(String) }],
  });
  if (status === "unknown") expect(result.structuredContent?.summary).not.toContain("Приложите файл");
  expect(JSON.stringify(review.content[0])).not.toContain(fields.token);
  const escapedPath = JSON.stringify(pdfPath).slice(1, -1);
  expect(JSON.stringify(fields)).not.toContain(escapedPath);
  expect(JSON.stringify(review.content[0])).not.toContain(escapedPath);
  expect(JSON.stringify([review.content[0], result.content[0]])).not.toMatch(/сч[её]т|\b\d{10}\b/iu);
  expect(JSON.stringify(result)).not.toContain(key);
  const journal = readFileSync(journalPath, "utf8");
  for (const secret of [key, String(fields.token), "recibo.pdf", "%PDF-", "Внутреннее примечание"]) {
    expect(journal).not.toContain(secret);
  }
  expect(events()).toEqual(status === "unknown" ? [expect.objectContaining({ tool: "attach_expense_pdf", state: "unknown" })] : []);
  expect((await confirm(fields)).isError).toBe(true);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(postExpense).toHaveBeenCalledTimes(1);
  expect(postAttachment).toHaveBeenCalledTimes(1);
});

test.each([
  { value: "9999999999", labels: ["статья расходов: Otros servicios (629)"], variants: 0 },
  { value: "услуги", labels: ["Servicios de profesionales independientes (623)", "Asesorías y jurídicos (623-1)"], variants: 3 },
])("отклоняет статью расходов $value и подсказывает варианты", async ({ value, labels, variants }) => {
  await connect();
  const result = await prepare({ lines: base.lines.map((line) => ({ ...line, expenseType: value })) });
  expect(result).toMatchObject({ isError: true, structuredContent: { status: "rejected" } });
  const summary = String(result.structuredContent?.summary);
  for (const label of labels) expect(summary).toContain(label);
  expect(summary.match(/•/g) ?? []).toHaveLength(variants);
  expect(summary).not.toMatch(/сч[её]т|\b\d{10}\b/iu);
  expect(result.structuredContent?.token).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(postExpense).not.toHaveBeenCalled();
});

test("после потери ответа и перезапуска находит один новый черновик вне снимка, PDF вручную", async () => {
  await connect();
  expenses = [{ ...detailFixture, id: "existing" }];
  const pdfPath = file("receipt.pdf", bytes);
  const fields = (await prepare({ allowDuplicate: true, pdfPath })).structuredContent!;
  postExpense.mockImplementationOnce(async () => {
    throw new Error(key);
  });
  const unknown = await confirm(fields);
  expect(unknown).toMatchObject({ isError: true, structuredContent: { status: "unknown" } });
  expect(JSON.stringify(unknown)).not.toContain(key);
  writeFileSync(journalPath, JSON.stringify(events().map((entry) => ({ ...entry, state: "sent" }))));
  expenses.push(detailFixture);
  await connect();
  expect((await confirm(fields)).isError).toBe(true);
  const recovered = await prepare({ allowDuplicate: true, pdfPath });
  expect(JSON.stringify(recovered.content)).toContain("Приложите файл в Tukonta вручную");
  expect(recovered.structuredContent).toMatchObject({ id: detailFixture.id, recovered: true });
  expect(recovered.structuredContent).not.toHaveProperty("token");
  expect(events()).toEqual([]);
  expect(postExpense).toHaveBeenCalledTimes(1);
  expect(postAttachment).not.toHaveBeenCalled();
});

test("сверяет итоговое примечание после переноса даты и код единственной деятельности", async () => {
  await connect();
  const input = { date: "2026-11-15", note: "Café", moveToActivityStart: true };
  expectedExpenseDate = mainActivity.registration_date;
  const preview = await prepare(input);
  expect(preview.structuredContent?.summary).toContain("Код вида деятельности по IAE: «184500».");
  postExpense.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent!)).structuredContent?.status).toBe("unknown");
  const journal = readFileSync(journalPath, "utf8");
  expect(journal).not.toContain("Café");
  expect(journal).not.toContain(JSON.stringify(mainActivity.epigraph));
  const expense = { ...detailFixture, date: expectedExpenseDate };
  expenses = [{ ...expense, note: input.note }];
  await connect();
  expect((await prepare(input)).structuredContent?.status).toBe("unknown");
  const note = JSON.parse(String(postExpense.mock.calls[0][0].body)).note as string;
  expenses = [{ ...expense, note: " " + note.normalize("NFD") + " " }];
  expect((await prepare(input)).structuredContent).toMatchObject({ status: "created", recovered: true });
  expect(postExpense).toHaveBeenCalledOnce();
});

test("при смене основной деятельности сверяет прежний IAE и отличает новый запрос", async () => {
  await connect();
  const other = { ...mainActivity, epigraph: "101", default: false };
  activities = [mainActivity, other];
  const preview = await prepare();
  postExpense.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent!)).structuredContent?.status).toBe("unknown");
  activities = [{ ...mainActivity, default: false }, { ...other, default: true }];
  await connect();
  for (const fields of [{}, { epigraph: other.epigraph }, { epigraph: mainActivity.epigraph, note: "Otra" }]) {
    expenses = [{ ...detailFixture, ...fields }];
    expect((await prepare()).structuredContent?.status).toBe("unknown");
  }
  activities = [other];
  expenses = [detailFixture];
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expenses = [{ ...detailFixture, epigraph: mainActivity.epigraph }];
  expect((await prepare()).structuredContent).toMatchObject({ status: "created", recovered: true, newOperationPerformed: false });
  expect(postExpense).toHaveBeenCalledOnce();
});

test.each(["note", "effectiveEpigraph"])("без доказательства %s не подтверждает создание расхода", async (field) => {
  await connect();
  const preview = await prepare();
  postExpense.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent!)).structuredContent?.status).toBe("unknown");
  const [entry] = events();
  delete entry.evidence?.[field];
  writeFileSync(journalPath, JSON.stringify([entry]));
  expenses = [detailFixture];
  await connect();
  expect((await prepare()).structuredContent).toMatchObject({ status: "unknown", operationId: entry.operationId });
  expect(events()).toHaveLength(1);
  expect(postExpense).toHaveBeenCalledOnce();
});

test("несколько новых совпадений сохраняют unknown и блокируют новую запись", async () => {
  await connect();
  const fields = (await prepare()).structuredContent!;
  postExpense.mockImplementationOnce(async () => {
    expenses = [detailFixture, { ...detailFixture, id: "also-new" }];
    return new Response(null, { status: 500 });
  });
  expect(await confirm(fields)).toMatchObject({ structuredContent: { status: "unknown" } });
  expect(await prepare({ allowDuplicate: true })).toMatchObject({ structuredContent: { status: "unknown" } });
  expect(postExpense).toHaveBeenCalledTimes(1);
});

test("сохраняет отдельную незавершённую загрузку PDF после перезапуска без повторного POST", async () => {
  await connect();
  const fields = (await prepare({ pdfPath: file("receipt.pdf", bytes) })).structuredContent!;
  postAttachment.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(fields)).structuredContent).toMatchObject({
    status: "created", pdfStatus: "unknown", id: createFixture.id,
  });
  writeFileSync(journalPath, JSON.stringify(events().map((entry) => ({ ...entry, state: "sent" }))));
  await connect();
  expect((await confirm(fields)).isError).toBe(true);
  expect(events()).toEqual([expect.objectContaining({ state: "sent", tool: "attach_expense_pdf", targetId: createFixture.id })]);
  expect(postExpense).toHaveBeenCalledTimes(1);
  expect(postAttachment).toHaveBeenCalledTimes(1);
});

test("429 означает отказ записи, следующий предпросмотр разрешён", async () => {
  await connect();
  const fields = (await prepare()).structuredContent!;
  postExpense.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect(await confirm(fields)).toMatchObject({ structuredContent: { status: "rejected" } });
  expect(await prepare()).toMatchObject({ structuredContent: { status: "preview" } });
  expect(postExpense).toHaveBeenCalledTimes(1);
});

test("ключ из входных данных не попадает в карточку, запрос или журнал", async () => {
  await connect();
  const result = await prepare({ note: key });
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_request" } } });
  expect(JSON.stringify(result)).not.toContain(key);
  expect(postExpense).not.toHaveBeenCalled();
});

test("два процесса с разными профилями отправляют только один POST для одного документа", async () => {
  const worker = `
    import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
    import { StaticToolServer } from "./dist/tools/static-server.js";
    import { registerExpenseTool } from "./dist/tools/prepare-expense.js";
    import { createCompanyScope } from "./dist/tools/context.js";
    import { OperationPipeline } from "./dist/write/operation.js";
    import { PendingJournal } from "./dist/write/pending.js";
    const [directory, args] = process.argv.slice(1);
    globalThis.fetch = async (url, options) => {
      const { pathname } = new URL(url);
      if (pathname === "/v1/company/") return Response.json({ id: "sandbox-company", business_name: "Sandbox SL", cif: "B00000101" });
      if (pathname.startsWith("/v1/providers/")) return Response.json(${JSON.stringify(provider)});
      if (options?.method === "POST") {
        appendFileSync(join(directory, "posts"), "POST\\n");
        await delay(200);
        return Response.json({ id: "created-id", issued: false });
      }
      const data = pathname === "/v1/expenses/" && existsSync(join(directory, "posts")) ? [${JSON.stringify(detailFixture)}] : [];
      return Response.json({ data, pagination: { offset: 0, total: data.length, limit: 1, count: data.length, hasMore: false } });
    };
    const server = new StaticToolServer({ name: "worker", version: "1.0.0" });
    registerExpenseTool(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(directory)));
    const client = new Client({ name: "worker-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const input = JSON.parse(args);
    const preview = await client.callTool({ name: "prepare_expense", arguments: { action: "create", ...input } });
    const { operationId, token, status } = preview.structuredContent ?? {};
    if (status !== "preview") throw new Error("Предпросмотр недоступен");
    writeFileSync(join(directory, "ready-" + input.profile), "");
    while (readdirSync(directory).filter(name => name.startsWith("ready-")).length < 2) await delay(10);
    const result = await client.callTool({ name: "confirm_operation", arguments: { profile: input.profile, operationId, token } });
    console.log(JSON.stringify({ status: result.structuredContent?.status, isError: result.isError }));
    await client.close();
    await server.close();
  `;
  const run = promisify(execFile);
  const results = await Promise.all(["sandbox", "alias"].map((profile) =>
    run(process.execPath, ["--input-type=module", "-e", worker, dir, JSON.stringify({ ...base, profile })], { timeout: 5000 })));
  expect(results.map(({ stdout }) => JSON.parse(stdout))).toEqual(expect.arrayContaining([
    { status: "created" }, { status: "rejected", isError: true },
  ]));
  expect(readFileSync(join(dir, "posts"), "utf8")).toBe("POST\n");
}, 10_000);

const sendPdf = (url: string, body: Buffer, type = "application/pdf", origin = new URL(url).origin) =>
  localFetch(url, {
    method: "POST", headers: { Origin: origin, "Content-Type": type, "X-File-Name": encodeURIComponent("Чек.pdf") },
    body: new Uint8Array(body),
  });

test.each(["629", "Otros servicios externos"])("загрузка по ссылке со статьёй %s даёт предпросмотр после проверки PDF", async (expenseType) => {
  await connect();
  const lines = base.lines.map((line) => ({ ...line, expenseType }));
  const pending = await prepare({ attachPdf: true, lines });
  const { uploadUrl, uploadFor, token, operationId } = pending.structuredContent!;
  const fileSize = "2 KB\nPAGO CONFIRMADO";
  postAttachment.mockResolvedValueOnce(Response.json({ ...attachmentFixture, file_size: fileSize }));
  expect(pending.structuredContent?.status).toBe("upload_required");
  expect(token).toBeUndefined();
  expect(operationId).toBeUndefined();
  const url = String(uploadUrl);
  const address = new URL(url);
  expect(address.hostname).toBe("127.0.0.1");
  expect(Number(address.port)).toBeGreaterThan(0);
  expect((await localFetch(address.origin + "/wrong-token")).status).toBe(404);
  const page = await localFetch(url);
  expect(await page.text()).toContain("Приложить PDF к расходу");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect((await sendPdf(url, bytes, "text/plain")).status).toBe(415);
  expect((await sendPdf(url, bytes, "application/pdf", "https://example.test")).status).toBe(403);
  expect((await sendPdf(url, Buffer.alloc(maxPdfBytes + 1))).status).toBe(413);
  expect((await sendPdf(url, Buffer.from("fake"))).status).toBe(400);
  expect(await refresh(uploadFor)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("ещё не загружен") }, { type: "text", text: expect.any(String) }] });
  expect((await sendPdf(url, bytes)).status).toBe(200);
  expect((await sendPdf(url, bytes)).status).toBe(410);
  expect(await refresh(uploadFor, "alias")).toMatchObject({ isError: true });
  const review = await refresh(uploadFor);
  expect(review).toMatchObject({ structuredContent: {
    status: "preview", token: expect.any(String), pdf: { name: "Чек.pdf", size: bytes.length },
  } });
  expect(JSON.stringify(review.content[0])).not.toContain(review.structuredContent!.token);
  expect(await refresh(uploadFor)).toMatchObject({ isError: true });
  const result = await confirm(review.structuredContent!);
  expect(result.structuredContent).toMatchObject({
    status: "created", pdfStatus: "attached", attachmentId: attachmentFixture.id,
    fileName: attachmentFixture.file_name, fileSize, mimeType: attachmentFixture.mime_type,
  });
  expect(result.structuredContent?.summary).toContain(attachmentFixture.file_name);
  expect(result.structuredContent?.summary).toContain("«2 KB[U+000A]\n  PAGO CONFIRMADO»");
});

test.each(["629", "Otros servicios externos"])("после загрузки PDF со статьёй %s сохраняет исходную дату в примечании ровно один раз", async (expenseType) => {
  await connect();
  activities = [mainActivity];
  expectedExpenseDate = "2026-12-01";
  const lines = base.lines.map((line) => ({ ...line, expenseType }));
  const pending = await prepare({ date: "2026-11-15", moveToActivityStart: true, attachPdf: true, lines });
  expect(pending.structuredContent?.status).toBe("upload_required");
  expect((await sendPdf(String(pending.structuredContent?.uploadUrl), bytes)).status).toBe(200);
  const preview = await refresh(pending.structuredContent?.uploadFor);
  expect(preview.structuredContent?.status).toBe("preview");
  expect(JSON.stringify(preview.content)).toContain("Дата в Tukonta — 01.12.2026 (в документе — 15.11.2026).");
  expect(await confirm(preview.structuredContent ?? {})).toMatchObject({ structuredContent: { status: "created", pdfStatus: "attached" } });
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).toMatchObject({
    date: "2026-12-01", note: "Fecha del documento: 15.11.2026.",
  });
});

test("страница слушает только IPv4 loopback и закрывает ссылку по сроку", async () => {
  const store = vi.fn();
  const page = await openPdfPage(Date.now() + 100, store);
  try {
    expect(new URL(page.url).hostname).toBe("127.0.0.1");
    const external = page.url.replace("127.0.0.1", "[::1]");
    await expect(localFetch(external)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await expect(localFetch(page.url)).rejects.toThrow();
    expect(store).not.toHaveBeenCalled();
  } finally {
    page.close();
  }
});

test("передаёт investment только для основного средства и показывает амортизацию", async () => {
  await connect();
  const [asset] = t27Asset.response.expense_lines;
  const [service] = base.lines;
  const preview = await prepare({
    lines: [{ concept: asset.concept, amount: asset.amount, expenseType: asset.expense_type, vatRate: 21 }, service],
    total: t27Asset.response.total_amount + detailFixture.expense_lines[0].total_amount,
  });
  expect(preview.structuredContent).toMatchObject({ status: "preview", lines: [{ investment: true }, { investment: false }] });
  expect(preview.content[0]).toMatchObject({ text: expect.stringContaining("основное средство — учитывается через амортизацию") });
  await confirm(preview.structuredContent!);
  const body = JSON.parse(String(postExpense.mock.calls[0][0].body));
  expect(body.expense_lines[0]).toMatchObject({ investment: true, expense_type: "2170000000" });
  expect(body.expense_lines[1]).not.toHaveProperty("investment");
  expect(body.expense_lines[1]).not.toHaveProperty("surcharge_rate");
  expect(body).not.toHaveProperty("transactions");
  expect(preview.content[0]).not.toMatchObject({ text: expect.stringContaining("Надбавка к НДС —") });
});

test("считает recargo по строке, подсказывает ставку при расхождении и предупреждает о режиме компании", async () => {
  await connect();
  const t27 = t27Surcharge.response;
  const plain = { concept: "Material", amount: 100, expenseType: "6290000000", vatRate: 21 };
  const missing = await prepare({ lines: [plain], total: t27.total_amount });
  expect(missing.content[0]).toMatchObject({ text: expect.stringContaining("Похоже, в документе указана надбавка к НДС 5,2%") });
  const input = { lines: [{ ...plain, surchargeRate: 5.2 }], total: t27.total_amount };
  const preview = await prepare(input);
  expect(preview.structuredContent).toMatchObject({ status: "preview", totalCents: 12620, surchargeCents: 520, lines: [{ surchargeCents: 520 }] });
  expect(preview.content[0]).toMatchObject({ text: expect.stringContaining("Для компании в Tukonta не указан вид деятельности с надбавкой к НДС") });
  await confirm(preview.structuredContent!);
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body)).expense_lines[0])
    .toMatchObject({ surcharge_rate: t27.expense_lines[0].surcharge_rate });
});

test("уточняет страну покупки, передаёт явный false и сохраняет unknown при скрытом признаке", async () => {
  await connect();
  providers = [{ ...provider, country_code: "DE" }];
  const omitted = await prepare();
  expect(omitted.content[0]).toMatchObject({ text: expect.stringContaining("Германия. Покупка сделана в его стране?") });
  const preview = await prepare({ foreignPurchase: false });
  expect(preview.content[0]).toMatchObject({ text: expect.stringContaining("Покупка в стране иностранного поставщика — нет.") });
  expect(await confirm(omitted.structuredContent!)).toMatchObject({ isError: true });
  postExpense.mockImplementationOnce(async () => {
    expenses = [detailFixture];
    throw new Error("Потерян ответ");
  });
  expect(await confirm(preview.structuredContent!)).toMatchObject({ structuredContent: { status: "unknown" } });
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).toMatchObject({ is_purchased_in_foreign_provider_country: false });
  await connect();
  expect((await prepare({ foreignPurchase: false })).structuredContent?.status).toBe("unknown");
  expect(postExpense).toHaveBeenCalledOnce();
});

test.each([
  [{ paid: true }, base.date, true],
  [{ paid: true, paidDate: "2026-12-05" }, "2026-12-05", true],
  [{ dueDate: "2027-01-07" }, "2027-01-07", false],
] as const)("записывает один платёж для %o", async (fields, date, paid) => {
  await connect();
  const preview = await prepare(fields);
  const payments = [{ date, amount: base.total, paid }];
  expect(preview.structuredContent).toMatchObject({ status: "preview", payments });
  await confirm(preview.structuredContent!);
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).toMatchObject({ transactions: payments });
});

test("сверяет график до цента, аннулирует старый токен и восстанавливает только верный график", async () => {
  await connect();
  const { transactions, total_amount } = t27Payments.response;
  const payments = transactions.map(({ date, amount, paid }) => ({ date, amount, paid }));
  const schedule = { lines: [{ concept: "Material", amount: 100, vatRate: 21, expenseType: "6290000000" }], total: total_amount };
  const bad = await prepare({ ...schedule, payments: [{ ...payments[0], amount: 120.99 }] });
  expect(bad).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("совпадать с итогом расхода до цента") }, { type: "text", text: expect.any(String) }] });
  const first = await prepare({ ...schedule, payments: [{ ...payments[0], amount: 121 }] });
  const second = await prepare({ ...schedule, payments });
  expect(second.structuredContent).toMatchObject({ status: "preview", payments });
  expect(second.content[0]).toMatchObject({ text: expect.stringContaining("оплачено 60,50 € 08.12.2026, к оплате 60,50 € до 07.01.2027") });
  expect(await confirm(first.structuredContent!)).toMatchObject({ isError: true });
  const readback = { ...detailFixture, total_amount, expense_lines: t27Payments.response.expense_lines.map((line) => ({ ...line, concept: "Material" })) };
  postExpense.mockImplementationOnce(async () => {
    expenses = [{ ...readback, transactions: [{ ...payments[0], amount: 121 }] }];
    throw new Error("Потерян ответ");
  });
  expect(await confirm(second.structuredContent!)).toMatchObject({ structuredContent: { status: "unknown" } });
  expect((await prepare({ ...schedule, payments })).structuredContent?.status).toBe("unknown");
  expenses = [{ ...readback, transactions: payments }];
  await connect();
  expect(JSON.stringify((await prepare({ ...schedule, payments })).content)).toContain("Сверено по чтению");
  expect(postExpense).toHaveBeenCalledOnce();
});

test("изменение графика совпавшего расхода требует пересмотреть разрешение на дубль", async () => {
  await connect();
  const payment = { date: base.date, amount: base.total, paid: false };
  expenses = [{ ...detailFixture, transactions: [payment] }];
  const preview = await prepare({ allowDuplicate: true, paid: true });
  expect(preview.structuredContent).toMatchObject({ status: "preview", matches: [detailFixture.id] });
  expenses = [{ ...detailFixture, transactions: [{ ...payment, paid: true }] }];
  expect(await confirm(preview.structuredContent!)).toMatchObject({
    isError: true, content: [{ text: expect.stringContaining("Совпадения изменились") }, { type: "text", text: expect.any(String) }],
  });
  expect(postExpense).not.toHaveBeenCalled();
});

test("создаёт подтверждённый расход только по согласованной карточке", async () => {
  await connect(() => {
    expect(postExpense).not.toHaveBeenCalled();
    return { action: "accept", content: { decision: "Создать подтверждённый расход" } };
  }, "Создать подтверждённый расход");
  postExpense.mockResolvedValueOnce(Response.json({ ...createFixture, issued: true }));
  const preview = await prepare({ confirm: true });
  expect(JSON.stringify(preview.content)).toContain("Подтверждённый расход");
  expect(JSON.stringify(preview.content)).toContain("Для подтверждения выберите «Создать подтверждённый расход» в окне.");
  expect((await confirm(preview.structuredContent ?? {})).structuredContent?.status).toBe("created");
  expect(JSON.parse(String(postExpense.mock.calls[0][0].body))).toMatchObject({ issued: true });
});

test("в Production создаёт подтверждённый неоплаченный расход с PDF в чате", async () => {
  const profile = "production";
  vi.stubEnv("TEST_T14_KEY", "tuk_synthetic_t14_test");
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    default: profile, companies: { production: {
      env: profile, keyEnv: "TEST_T14_KEY", expectedCompanyId: "sandbox-company", allowWrite: true, requireElicitation: false,
    } },
  }));
  await connect();
  postExpense.mockResolvedValueOnce(Response.json({ ...createFixture, issued: true }));
  const preview = await prepare({ profile, confirm: true, paid: false, pdfPath: file("receipt.pdf", bytes) });
  expect(preview.structuredContent).toMatchObject({ status: "preview", confirmation: "chat" });
  expect(postExpense).not.toHaveBeenCalled();
  expect(postAttachment).not.toHaveBeenCalled();
  const result = await confirm(preview.structuredContent!, { profile });
  expect(result.structuredContent).toMatchObject({ status: "created", issued: true, pdfStatus: "attached", confirmation: "chat" });
  expect(postExpense).toHaveBeenCalledOnce();
  expect(postAttachment).toHaveBeenCalledOnce();
});

test("предлагает создать подтверждённый расход при подтверждении в чате", async () => {
  await connect();
  const preview = await prepare({ confirm: true });
  const { shortCode, summary } = preview.structuredContent ?? {};
  expect(shortCode).toEqual(expect.any(String));
  expect(summary).toContain(`«Создать подтверждённый расход по коду ${shortCode}»`);
  expect(postExpense).not.toHaveBeenCalled();
});

test("расход с тем же итогом и другой строкой не завершает неизвестную операцию", async () => {
  await connect();
  const preview = await prepare();
  postExpense.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent!)).structuredContent?.status).toBe("unknown");
  expenses = [{ ...detailFixture, expense_lines: detailFixture.expense_lines.map((line) => ({ ...line, concept: "Otro concepto" })) }];
  await connect();
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect(postExpense).toHaveBeenCalledOnce();
});

test("другая доля учёта сохраняет unknown, а пропущенная доля не мешает сверке", async () => {
  await connect();
  const preview = await prepare();
  postExpense.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent!)).structuredContent?.status).toBe("unknown");
  const [first, second] = detailFixture.expense_lines;
  expenses = [{ ...detailFixture, expense_lines: [{ ...first, imputation: 0.25 }, second] }];
  await connect();
  expect((await prepare()).structuredContent?.status).toBe("unknown");
  expect(events()).toMatchObject([{ state: "unknown" }]);
  expenses = [{ ...detailFixture, expense_lines: [first, { ...second, imputation: 0.5 }] }];
  expect((await prepare()).structuredContent).toMatchObject({
    status: "created", id: detailFixture.id, recovered: true,
    summary: expect.stringContaining("Tukonta не вернула все доли для сверки."),
  });
  expect(postExpense).toHaveBeenCalledOnce();
});

test("an older expense journal entry without shares accepts 100% and rejects a different returned share", async () => {
  const lines = base.lines.map((line) => ({ ...line, imputation: 100 }));
  await connect();
  const preview = await prepare({ lines });
  postExpense.mockRejectedValueOnce(new TypeError("response lost"));
  expect((await confirm(preview.structuredContent!)).structuredContent?.status).toBe("unknown");
  const [entry] = events();
  delete entry.evidence?.shares;
  writeFileSync(journalPath, JSON.stringify([entry]));
  const [first, second] = detailFixture.expense_lines;
  expenses = [{ ...detailFixture, expense_lines: [{ ...first, imputation: 0.25 }, { ...second, imputation: 1 }] }];
  await connect();
  expect((await prepare({ lines })).structuredContent?.status).toBe("unknown");
  expect(events()).toMatchObject([{ state: "unknown" }]);
  expenses = [{ ...detailFixture, expense_lines: [{ ...first, imputation: 1 }, { ...second, imputation: 1 }] }];
  expect((await prepare({ lines })).structuredContent).toMatchObject({ status: "created", id: detailFixture.id, recovered: true });
  expect(postExpense).toHaveBeenCalledOnce();
});

test("reports the monthly quota as a rejected write without asking for a short retry", async () => {
  vi.stubEnv("TUKONTA_MCP_LANG", "en");
  await connect();
  postExpense.mockResolvedValueOnce(Response.json({ message: "Has alcanzado el límite mensual de facturas." }, {
    status: 429, headers: { "Retry-After": "1" },
  }));
  const preview = (await prepare()).structuredContent!;
  const result = await confirm(preview);
  expect(result).toMatchObject({ isError: true, structuredContent: {
    status: "rejected", error: { code: "quota_exhausted", status: 429 },
    summary: expect.stringContaining("Tukonta's monthly quota is exhausted."),
  } });
  expect(result.structuredContent?.summary).not.toMatch(/temporarily limited|Retry in/i);
  expect(postExpense).toHaveBeenCalledOnce();
  expect(events()).toHaveLength(0);
});

test("rejects a mixed-sign expense schedule even when the sum matches", async () => {
  await connect();
  const date = base.date;
  const result = await prepare({
    total: 100, lines: [{ ...base.lines[0], amount: 100, vatRate: 0 }],
    payments: [{ date, amount: 120, paid: false }, { date, amount: -20, paid: false }],
  });
  expect(result.structuredContent?.status).toBe("rejected");
  expect(postExpense).not.toHaveBeenCalled();
});
