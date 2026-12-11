import { formatDate, type Language, withLanguage } from "../src/i18n/index.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StaticToolServer } from "../src/tools/static-server.js";
import { CallToolResultSchema, ElicitRequestSchema, type CallToolResult, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createCompanyScope } from "../src/tools/context.js";
import { registerEmailInvoice } from "../src/tools/email-invoice.js";
import { OperationPipeline } from "../src/write/operation.js";
import { PendingJournal } from "../src/write/pending.js";
import evidence from "./fixtures/invoices/live-email-sandbox.json" with { type: "json" };

const sandboxKey = "tuk_test_T21_fixture";
const productionKey = "tuk_T21_production_fixture";
const recipient = evidence.issuedEmail.body.to;
const action = `Отправить на ${recipient}`;
const customer = { id: "customer-1", business_name: "Ejemplo", email: recipient };
const issued = {
  ...evidence.before, customer, description: "Consultoría", invoice_lines: [{ amount: 50, concept: "Consultoría", unit_price: 50 }],
  transactions: [{ amount: 60.5, charged: false }],
  ticketbai_status: undefined as string | undefined,
};
const number = `${issued.serie}-${issued.invoice_number}`;
const draft = { ...issued, issued: false };
const invoicePath = `/v1/invoices/${issued.id}`;
const windowHelp = "Откройте чат в приложении, где можно подтвердить действие в окне.";
const unknownHelp = "Не удалось подтвердить отправку. Проверьте в Tukonta, ушло ли письмо.";
const sandboxNotice = "В тестовой среде Tukonta отправит письмо на e-mail вашей учётной записи Tukonta, клиенту оно не уйдёт.";

type FormHandler = (message: string, values: string[]) => ElicitResult | Promise<ElicitResult>;
let client: Client;
let server: StaticToolServer;
let directory: string;
let journalPath: string;
let invoice: typeof issued | undefined;
let party: Omit<typeof customer, "email"> & { email?: string | null };
let candidates: Array<typeof issued>;
let pdfStatus: number;
const send = vi.fn<(options: RequestInit) => Promise<Response>>();
const fetchMock = vi.fn<typeof fetch>();
const rendered = (result: CallToolResult) => result.content[0]?.type === "text" ? result.content[0].text : "";
const journal = () => readFileSync(journalPath, "utf8");

beforeEach(() => {
  vi.setSystemTime(new Date(`${issued.date}T12:00:00Z`));
  directory = mkdtempSync(join(tmpdir(), "tukonta-email-invoice-"));
  journalPath = join(directory, "pending.json");
  vi.stubEnv("TEST_T21_SANDBOX_KEY", sandboxKey);
  vi.stubEnv("TEST_T21_PRODUCTION_KEY", productionKey);
  const config = join(directory, "config.json");
  const base = { env: "sandbox", keyEnv: "TEST_T21_SANDBOX_KEY", expectedCompanyId: "company-1", allowWrite: true };
  writeFileSync(config, JSON.stringify({
    default: "sandbox",
    companies: {
      sandbox: base,
      alias: base,
      english: { ...base, documentLanguage: "en" },
      production: {
        ...base, env: "production", keyEnv: "TEST_T21_PRODUCTION_KEY", requireElicitation: false,
      },
      readonly: { ...base, allowWrite: false },
    },
  }));
  vi.stubEnv("TUKONTA_MCP_CONFIG", config);
  invoice = structuredClone(issued);
  party = { ...customer };
  candidates = [issued];
  pdfStatus = 200;
  send.mockReset().mockImplementation(async ({ body }) => Response.json({
    to: JSON.parse(String(body)).to, message: evidence.issuedEmail.body.message,
  }));
  fetchMock.mockReset().mockImplementation(async (url, options) => {
    const { hostname, pathname, searchParams } = new URL(String(url));
    expect(new Headers(options?.headers).get("X-API-KEY")).toBe(
      hostname === "api-sandbox.tukonta.com" ? sandboxKey : productionKey,
    );
    if (options?.method === "POST") {
      expect(pathname).toBe(`${invoicePath}/email`);
      return send(options);
    }
    expect(options?.method).toBe("GET");
    if (pathname === "/v1/company/") {
      return Response.json({ id: "company-1", business_name: "Compañía de prueba", cif: "B00000103" });
    }
    if (pathname === `/v1/customers/${customer.id}`) return Response.json(party);
    if (pathname === invoicePath) return invoice ? Response.json(invoice) : Response.json({}, { status: 404 });
    if (pathname === `${invoicePath}/pdf`) {
      return new Response(pdfStatus === 200 ? "%PDF-fixture" : null, {
        status: pdfStatus, headers: { "content-type": "application/pdf" },
      });
    }
    expect(pathname).toBe("/v1/invoices/");
    const data = candidates.filter(({ date, issued }) =>
      (!searchParams.has("issued") || String(issued) === searchParams.get("issued")) &&
      (!searchParams.has("minDate") || date === searchParams.get("minDate")) &&
      (!searchParams.has("maxDate") || date === searchParams.get("maxDate")));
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
  server = new StaticToolServer({ name: "email-test", version: "1.0.0" });
  registerEmailInvoice(server, new OperationPipeline(server, createCompanyScope(), new PendingJournal(directory)));
  client = new Client({ name: "email-test", version: "1.0.0" },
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

async function reconnect(handler?: FormHandler) {
  await client.close();
  await server.close();
  await connect(handler);
}

const call = (name: string, args: Record<string, unknown>, profile = "sandbox") =>
  client.request({ method: "tools/call", params: { name, arguments: { profile, ...args } } }, CallToolResultSchema);
const prepare = (args = {}, profile = "sandbox") => call("prepare_email_invoice", { invoiceId: issued.id, ...args }, profile);
const accept: FormHandler = (_message, [decision]) => ({ action: "accept", content: { decision } });
function finish(preview: CallToolResult, profile = "sandbox") {
  expect(preview.structuredContent?.status).toBe("preview");
  return call("confirm_operation", {
    operationId: preview.structuredContent?.operationId, token: preview.structuredContent?.token,
  }, profile);
}

test("production показывает только два действия, отправляет точный адрес и журналирует одни отпечатки", async () => {
  const to = "billing+invoices@example.test";
  const subject = "Factura de consultoría";
  const body = "Adjunto su factura.\nGracias.";
  await connect((message, values) => {
    for (const word of ["PRODUCTION", "Compañía de prueba", number, to, subject, "Adjunto su factura.[U+000A]\n  Gracias.", "PDF счёта будет во вложении",
      "Отправленное письмо нельзя отозвать"]) expect(message).toContain(word);
    expect(values).toEqual([`Отправить на ${to}`, "Отмена"]);
    expect(send).not.toHaveBeenCalled();
    return accept(message, values);
  });
  send.mockImplementationOnce(async ({ body: json }) => {
    expect(journal()).toContain('"state":"sent"');
    expect(JSON.parse(String(json))).toEqual({ to, subject, body });
    return Response.json({ to, message: "  Factura enviada.  " });
  });
  const preview = await prepare({ to, subject, body, subjectTranslation: "Счёт за консультацию",
    bodyTranslation: "Ваш счёт во вложении." }, "production");
  for (const value of ["PRODUCTION", "Ejemplo", "60,50", to, "Счёт за консультацию", "Ваш счёт во вложении."]) {
    expect(rendered(preview)).toContain(value);
  }
  expect(send).not.toHaveBeenCalled();
  const result = await finish(preview, "production");
  expect(result.structuredContent).toMatchObject({ status: "emailed", id: issued.id, confirmation: "elicitation", sentTo: to, tukontaMessage: "  Factura enviada.  " });
  expect(JSON.parse((result.content[1] as { text: string }).text).tukontaMessage).toBe("  Factura enviada.  ");
  expect(rendered(result)).toContain(`Счёт №«${number}» отправлен на «${to}».`);
  expect((await finish(preview, "production")).isError).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(journal())).toEqual([]);
  const receipts = readFileSync(join(directory, "email-receipts.json"), "utf8");
  expect(Object.values(JSON.parse(receipts))).toEqual([{ time: expect.any(String), recipientHash: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  for (const secret of [productionKey, sandboxKey, to, subject, body, String(preview.structuredContent?.token)]) {
    expect(journal()).not.toContain(secret);
    expect(receipts).not.toContain(secret);
  }
  expect(rendered(preview)).not.toContain(String(preview.structuredContent?.token));
});

test("адрес из карточки клиента перечитывается, тема и текст по умолчанию отсутствуют в POST", async () => {
  await connect(accept);
  const preview = await prepare();
  expect(rendered(preview)).toContain(recipient);
  expect(rendered(preview)).toContain("Стандартные тема и текст Tukonta.");
  expect((await finish(preview)).structuredContent?.status).toBe("emailed");
  expect(JSON.parse(String(send.mock.calls[0][0].body))).toEqual({ to: recipient });
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith(`/customers/${customer.id}`))).toHaveLength(2);
});

test.each(["", null, undefined])("отсутствующий адрес клиента (%s) требует уточнения", async (email) => {
  party.email = email;
  await connect();
  expect(rendered(await prepare())).toContain("У клиента нет e-mail, укажите адрес");
  expect(send).not.toHaveBeenCalled();
});

test.each(["wrong", "owner@example.test, another@example.test", "Owner <owner@example.test>",
  "owner@example.test;another@example.test", "owner@example.test\nBcc: extra@example.test"])(
  "неверный или множественный адрес (%s) отклоняется", async (to) => {
    await connect();
    expect(rendered(await prepare({ to }))).toContain("Укажите один корректный e-mail");
    expect(send).not.toHaveBeenCalled();
  },
);

test("Sandbox готовит отправку на любой адрес клиента", async () => {
  await connect();
  for (const to of [recipient, "other@example.test"]) {
    const preview = await prepare({ to });
    expect(preview.structuredContent).toMatchObject({ status: "preview", token: expect.any(String) });
    expect(rendered(preview)).toContain(to);
    expect(rendered(preview)).toContain(sandboxNotice);
  }
  expect(send).not.toHaveBeenCalled();
});

test("Sandbox в профиле только для чтения отклоняет подготовку письма", async () => {
  await connect();
  const preview = await prepare({}, "readonly");
  expect(preview.isError).toBe(true);
  expect(preview.structuredContent).not.toHaveProperty("token");
  expect(send).not.toHaveBeenCalled();
});

test("поиск по серии и номеру или по клиенту и дате, при нескольких результатах нужен выбор", async () => {
  await connect();
  const byNumber = { serie: issued.serie, number: String(issued.invoice_number) };
  const byCustomer = { customerId: customer.id, date: issued.date };
  for (const lookup of [byNumber, byCustomer]) {
    const result = await call("prepare_email_invoice", { lookup });
    expect(result.structuredContent).toMatchObject({ status: "preview", id: issued.id, number });
  }
  expect(fetchMock.mock.calls.some(([url]) => new URL(String(url)).searchParams.get("filter") ===
    `${issued.invoice_number}/${issued.serie}`)).toBe(true);
  candidates.push({ ...issued, id: "invoice-2" });
  for (const lookup of [byNumber, byCustomer]) {
    const choices = await call("prepare_email_invoice", { lookup });
    expect(choices.structuredContent).toMatchObject({
      status: "choose_document", candidates: [{ id: issued.id }, { id: "invoice-2" }],
    });
    expect(choices.structuredContent).not.toHaveProperty("token");
  }
  candidates = [];
  expect(rendered(await call("prepare_email_invoice", { lookup: byNumber }))).toContain("Подходящий счёт не найден");
  expect(send).not.toHaveBeenCalled();
});

test.each([
  ["PDF черновика недоступен", { issued: false }, 404, "PDF черновика ещё готовится. Повторите через несколько секунд"],
  ["Hacienda", { ticketbai_status: "pending" }, 200, "ещё ожидает подтверждения Hacienda"],
  ["PDF недоступен", {}, 404, "PDF счёта пока недоступен"],
  ["PDF ждёт Hacienda", {}, 409, "ещё ожидает подтверждения Hacienda"],
] as const)("%s блокирует предпросмотр", async (_case, changes, status, message) => {
  invoice = { ...issued, ...changes };
  pdfStatus = status;
  await connect();
  const preview = await prepare();
  expect(rendered(preview)).toContain(message);
  expect(preview.structuredContent).not.toHaveProperty("token");
  expect(send).not.toHaveBeenCalled();
});

test("черновик по клиенту и сумме отправляется без номера один раз", async () => {
  invoice = draft;
  candidates = [draft, { ...draft, id: "another-invoice", total_amount: draft.total_amount + 1 }];
  await connect();
  const lookup = { customerId: customer.id, total: draft.total_amount };
  const preview = await call("prepare_email_invoice", { lookup, to: recipient, subject: "Borrador" });
  expect(rendered(preview)).toContain("Это черновик без номера. PDF черновика будет во вложении.");
  expect(rendered(preview)).toContain(sandboxNotice);
  for (const value of ["04.12.2026", customer.business_name, "60,50"]) expect(rendered(preview)).toContain(value);
  expect(rendered(preview)).not.toContain(number);
  expect(preview.structuredContent).not.toHaveProperty("number");

  const sent = await finish(preview);
  expect(sent.structuredContent).toMatchObject({ status: "emailed", id: issued.id, sentTo: recipient });
  expect(sent.structuredContent).not.toHaveProperty("number");
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    body: JSON.stringify({ to: recipient, subject: "Borrador" }),
  }));
  expect(rendered(await prepare())).toContain("уже отправлялся");
  expect(send).toHaveBeenCalledOnce();
});

test("400 для черновика без PDF сообщает, когда повторить, и не блокирует новый предпросмотр", async () => {
  invoice = draft;
  send.mockResolvedValueOnce(Response.json({ message: "La factura todavía no tiene PDF" }, { status: 400 }));
  await connect();
  const rejected = await finish(await prepare());
  expect(rejected.structuredContent?.status).toBe("rejected");
  expect(rendered(rejected)).toContain("PDF черновика ещё готовится. Повторите через несколько секунд");
  expect((await prepare()).structuredContent?.status).toBe("preview");
  expect(send).toHaveBeenCalledOnce();
});

test("черновик в production нельзя отправить без окна", async () => {
  invoice = draft;
  await connect();
  const preview = await prepare({}, "production");
  expect(preview.isError).toBe(true);
  expect(rendered(preview)).toContain(windowHelp);
  expect(preview.structuredContent).not.toHaveProperty("token");
  expect(send).not.toHaveBeenCalled();
});

test.each(["sandbox", "english"])("кириллица в теме или тексте требует перевода либо явного согласия (%s)", async (profile) => {
  await connect();
  for (const fields of [{ subject: "Счёт" }, { body: "Добрый день!" }]) {
    expect(rendered(await prepare(fields, profile))).toContain("есть кириллица");
    const preview = await prepare({ ...fields, keepOriginalText: true }, profile);
    expect(preview.structuredContent?.status).toBe("preview");
    expect(rendered(preview)).toContain(Object.values(fields)[0]);
  }
  expect(send).not.toHaveBeenCalled();
});

test.each(["сумма", "строки", "адрес", "статус Hacienda", "доступность PDF"])(
  "после подтверждения заново проверяется %s", async (change) => {
    await connect((message, values) => {
      if (change === "сумма") invoice = { ...issued, total_amount: 80 };
      if (change === "строки") invoice = { ...issued, invoice_lines: [{ ...issued.invoice_lines[0], concept: "Otros" }] };
      if (change === "адрес") party.email = "changed@example.test";
      if (change === "статус Hacienda") invoice = { ...issued, ticketbai_status: "pending" };
      if (change === "доступность PDF") pdfStatus = 404;
      return accept(message, values);
    });
    // Production accepts either address, so changed email fails the fingerprint check itself.
    const preview = await prepare({}, "production");
    const result = await finish(preview, "production");
    expect(result.structuredContent?.status).toBe("rejected");
    expect(rendered(result)).toContain("Запросите новый предпросмотр");
    expect(send).not.toHaveBeenCalled();
  },
);

test("в production без формы отказ даже с requireElicitation: false, а Sandbox допускает код", async () => {
  await connect();
  const noForm = await prepare({}, "production");
  expect(rendered(noForm)).toContain(windowHelp);
  const sandboxPreview = await prepare();
  expect(sandboxPreview.structuredContent).toMatchObject({ confirmation: "chat", shortCode: expect.any(String) });
  expect(rendered(sandboxPreview)).toContain(action);
  const refused = await call("confirm_operation", {
    operationId: sandboxPreview.structuredContent?.operationId, token: sandboxPreview.structuredContent?.token,
  }, "production");
  expect(rendered(refused)).toContain(windowHelp);
  expect(send).not.toHaveBeenCalled();
  expect((await finish(sandboxPreview)).structuredContent?.status).toBe("emailed");
  expect(send).toHaveBeenCalledTimes(1);
});

const declinedResponses: ElicitResult[] = [
  { action: "decline" },
  { action: "cancel" },
  { action: "accept", content: { decision: "Отмена" } },
  { action: "accept", content: {} },
];
test.each(declinedResponses)("отказ или отсутствие явного выбора в production (%j) исключает POST", async (answer) => {
  await connect(() => answer);
  const preview = await prepare({}, "production");
  expect((await finish(preview, "production")).structuredContent?.status).toBe("cancelled");
  expect((await finish(preview, "production")).isError).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

test("ошибка формы завершает отправку без перехода к коду", async () => {
  await connect(() => { throw new Error("Form unavailable"); });
  const preview = await prepare({}, "production");
  expect((await finish(preview, "production")).structuredContent?.status).toBe("cancelled");
  expect(send).not.toHaveBeenCalled();
});

test("чужой профиль, изменённый токен и просроченная карточка исключают POST", async () => {
  const form = vi.fn(accept);
  await connect(form);
  const preview = await prepare();
  expect((await finish(preview, "alias")).isError).toBe(true);
  expect((await call("confirm_operation", { operationId: preview.structuredContent?.operationId, token: "changed" })).isError).toBe(true);
  vi.setSystemTime(Date.now() + 5 * 60_000);
  expect((await finish(preview)).isError).toBe(true);
  expect(form).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

test("недоступный журнал запрещает отправку по подготовленной карточке", async () => {
  await connect(accept);
  const preview = await prepare();
  mkdirSync(journalPath);
  expect(rendered(await finish(preview))).toContain("Не удалось сохранить незавершённое действие");
  expect(send).not.toHaveBeenCalled();
});

test.each([
  [400, "Проверьте e-mail получателя и PDF"],
  [404, "Счёт не найден"],
  [409, "ещё ожидает подтверждения Hacienda"],
  [429, "лимит писем Tukonta. Он сбросится в полночь по времени Испании"],
] as const)("HTTP %d означает отказ, письмо не ушло", async (status, message) => {
  await connect(accept);
  send.mockResolvedValueOnce(Response.json({ message: "upstream" }, { status }));
  const result = await finish(await prepare());
  expect(result.structuredContent?.status).toBe("rejected");
  expect(rendered(result)).toContain(message);
  expect(rendered(result)).toContain("Письмо не отправлено");
  expect(send).toHaveBeenCalledTimes(1);
  expect((await prepare()).structuredContent?.status).toBe("preview");
});

test.each(["потерянный ответ", "нераспознанный ответ", "таймаут после POST"])(
  "%s блокирует повтор при новом предпросмотре, при перезапуске и через другой профиль", async (failure) => {
    if (failure === "потерянный ответ") send.mockRejectedValueOnce(new TypeError("fetch failed"));
    if (failure === "нераспознанный ответ") send.mockResolvedValueOnce(Response.json({ message: "?" }));
    if (failure === "таймаут после POST") {
      send.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 46_000);
        throw new DOMException("Aborted", "TimeoutError");
      });
    }
    await connect(accept);
    const preview = await prepare();
    const competingPreview = await prepare();
    expect(rendered(await finish(preview))).toContain(unknownHelp);
    expect(rendered(await finish(competingPreview))).toContain(unknownHelp);
    expect(rendered(await prepare())).toContain(unknownHelp);
    expect(rendered(await prepare({ allowResend: true }, "alias"))).toContain(unknownHelp);
    await reconnect(accept);
    expect((await finish(preview)).isError).toBe(true);
    expect((await prepare({ allowResend: true }, "alias")).structuredContent?.status).toBe("unknown");
    expect(send).toHaveBeenCalledTimes(1);
  },
);

test.each(["sandbox", "production"] as const)("отличающийся адрес в %s даёт emailed и квитанцию", async (profile) => {
  const sentTo = "account@example.test";
  const message = profile === "sandbox"
    ? `Тестовая среда Tukonta отправила письмо на «${sentTo}» (адрес вашей учётной записи Tukonta), а не на «${recipient}». Клиенту в тестовой среде письма не уходят.`
    : `Tukonta сообщает, что отправила письмо на «${sentTo}», а не на «${recipient}». Проверьте адрес клиента в Tukonta.`;
  send.mockResolvedValueOnce(Response.json({ to: sentTo, message: "Sent" }));
  await connect((card, values) => {
    expect(card.includes(sandboxNotice)).toBe(profile === "sandbox");
    return accept(card, values);
  });
  const preview = await prepare({}, profile);
  expect(rendered(preview).includes(sandboxNotice)).toBe(profile === "sandbox");
  const result = await finish(preview, profile);
  expect(result.structuredContent).toMatchObject({ status: "emailed", id: issued.id, sentTo });
  expect(rendered(result)).toContain(message);
  expect(JSON.parse(journal())).toEqual([]);
  const receipts = readFileSync(join(directory, "email-receipts.json"), "utf8");
  expect(Object.values(JSON.parse(receipts))).toEqual([{
    time: expect.any(String), recipientHash: createHash("sha256").update(sentTo).digest("hex"),
  }]);
  expect(receipts).not.toContain(sentTo);
  expect(receipts).not.toContain(recipient);
  await reconnect(accept);
  const repeated = await prepare({}, profile);
  expect(repeated.structuredContent?.status).toBe("rejected");
  expect(rendered(repeated)).toContain(profile === "sandbox"
    ? "на e-mail вашей учётной записи Tukonta."
    : "Адрес предыдущей отправки недоступен.");
  expect(send).toHaveBeenCalledTimes(1);
});

test("sent после перезапуска блокирует повтор до явной ручной сверки и подтверждения в окне", async () => {
  await connect(accept);
  send.mockRejectedValueOnce(new TypeError("fetch failed"));
  expect((await finish(await prepare())).structuredContent?.status).toBe("unknown");
  const unfinished = journal().replace('"state":"unknown"', '"state":"sent"');
  writeFileSync(journalPath, unfinished);
  await reconnect();
  expect(rendered(await prepare())).toContain(unknownHelp);
  const override = { allowResend: true, confirmPreviousUnknown: true };
  expect(rendered(await prepare(override))).toContain(windowHelp);
  expect(send).toHaveBeenCalledTimes(1);
  await reconnect((message, values) => {
    expect(message).toContain("Вы подтвердили, что проверили в Tukonta и письмо не ушло");
    return accept(message, values);
  });
  const retry = await prepare(override, "alias");
  expect((await finish(retry, "alias")).structuredContent?.status).toBe("emailed");
  expect((await prepare()).structuredContent?.status).toBe("rejected");
  expect(send).toHaveBeenCalledTimes(2);
});

test("после успеха повтор требует явного согласия и новый предпросмотр, привязанный к последней отправке", async () => {
  await connect(accept);
  const original = await prepare();
  const second = await prepare();
  expect((await finish(original)).structuredContent?.status).toBe("emailed");
  expect(rendered(await finish(second))).toContain("Этот счёт уже отправлялся");
  await reconnect(accept);
  const warning = await prepare({}, "alias");
  expect(warning.structuredContent?.status).toBe("rejected");
  const sandboxReceipt = /Этот счёт уже отправлялся \d{2}\.\d{2}\.\d{4}.* на e-mail вашей учётной записи Tukonta\./u;
  expect(rendered(warning)).toMatch(sandboxReceipt);
  const accepted = await prepare({ allowResend: true }, "alias");
  expect(rendered(accepted)).toMatch(sandboxReceipt);
  const staleResend = await prepare({ allowResend: true });
  expect((await finish(accepted, "alias")).structuredContent?.status).toBe("emailed");
  expect(rendered(await finish(staleResend))).toContain("Этот счёт уже отправлялся");
  expect(send).toHaveBeenCalledTimes(2);
});

test("при смене получателя предупреждение не приписывает предыдущему письму новый адрес", async () => {
  await connect(accept);
  expect((await finish(await prepare({}, "production"), "production")).structuredContent?.status).toBe("emailed");
  const warning = await prepare({ to: "next@example.test" }, "production");
  expect(rendered(warning)).toContain("Адрес предыдущей отправки недоступен");
  expect(rendered(warning)).not.toContain("next@example.test");
  expect(send).toHaveBeenCalledTimes(1);
});

test.each(["en", "es", "eu", "ru"] satisfies Language[])("formats the previous email timestamp once in %s", async (language) => {
  vi.stubEnv("TUKONTA_MCP_LANG", language);
  await connect();
  for (const [index, time] of ["2026-03-05T13:15:00Z", "2026-05-03T13:15:00Z"].entries()) {
    vi.setSystemTime(new Date(time));
    const subject = index ? "Segundo documento" : "Primer documento";
    const preview = await prepare({ subject, allowResend: index > 0 });
    expect((await finish(preview)).structuredContent?.status).toBe("emailed");
    expect(JSON.parse(String(send.mock.calls[index][0].body))).toMatchObject({ subject });
    const date = withLanguage(language, () => formatDate(time, {
      dateStyle: "short", timeStyle: "short", timeZone: "Europe/Madrid",
    }));
    expect(rendered(await prepare())).toContain(date);
  }
});
