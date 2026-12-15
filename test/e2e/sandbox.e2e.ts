import { formatDate, translate, withLanguage } from "../../src/i18n/index.js";
import { quotedRecordText } from "../../src/write/document-language.js";
import { businessKey } from "../../src/write/pending.js";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { cleanup } from "./cleanup.js";
import { confirm, createRun, expectStatus, type Reply, type Run } from "./harness.js";

type Party = {
  id: string | number; trade_name?: string; business_name?: string; cif?: string; email?: string;
};
type Payment = {
  id: string; date: string; amount: number; charged?: boolean; paid?: boolean; company_payment_method?: string | null;
};
type Document = {
  id: string | number;
  issued?: boolean;
  date: string;
  description: string;
  footer: string;
  note: string;
  serie: string;
  invoice_number: number;
  ticketbai_status?: string | null;
  total_amount: number;
  total_retention_quota: number;
  total_tax_base: number;
  customer: { id: string | number };
  provider: { id: string | number };
  rectificative_invoice?: { id: string | number; invoice_number: number };
  invoice_lines: { id: string; concept: string; unit_price: number; vat_rate: number; retention_rate: number }[];
  epigraph?: string | null;
  expense_lines: { id: string | number; imputation?: number | null; amount: number; vat_rate: number; retention_rate: number }[];
  transactions: Payment[];
};

const marker = `E2E T43 ${randomUUID()}`;
const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid", dateStyle: "short" }).format(new Date());
const dueDate = daysFrom(today, 30);
const nextDay = daysFrom(today, 1);
const threeMinutes = 180_000;
const quotaAndCleanupTimeout = 425_000;
const invoiceConcept = "Servicios de prueba";
const invoiceLine = { concept: invoiceConcept, unitPrice: 1000, vatRate: 21, retentionRate: 15 };
const updatedUnitPrice = 1100;
const footer = `${marker} pie de factura`;
const expenseLines = [
  { concept: "Honorarios", amount: 79.53, expenseType: "6230000000", vatRate: 21, retentionRate: 15 },
  { concept: "Suplidos", amount: 2.44, expenseType: "6290000000", vatRate: 0 },
];

let run: Run | undefined;
let client: Client | undefined;
let customerId: string;
let providerId: string;
let expenseId: string;
let invoiceId: string;
let series: string;
let firstNumber: number;
let recoveryNumber: number;
let ticketBai: boolean;

function daysFrom(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function fixture() {
  if (!run || !client) throw new Error("Tukonta Sandbox E2E не инициализирован.");
  return { run, client, api: run.api };
}

async function restart(options?: Parameters<Run["startServer"]>[0]) {
  if (!run) throw new Error("Tukonta Sandbox E2E не инициализирован.");
  await client?.close();
  client = undefined;
  client = await run.startServer(options);
}

function call(name: string, args: Record<string, unknown> = {}) {
  const { run, client } = fixture();
  return run.call(client, name, args);
}

async function finish(preview: Reply) {
  const { run, client } = fixture();
  return confirm(run, client, preview);
}

async function write(name: string, args: Record<string, unknown>, status: string) {
  return expectStatus(await finish(await call(name, args)), status);
}

function id(data: Record<string, unknown>) {
  expect(typeof data.id === "string" && data.id.length > 0, "ID из ответа инструмента").toBe(true);
  return String(data.id);
}

async function pending() {
  const { run } = fixture();
  const file = await readFile(join(run.journal, "pending.json"), "utf8");
  return JSON.parse(file) as { operationId: string; state: string }[];
}

function partyFields(kind: "customer" | "provider", name: string, number: number) {
  // Synthetic Spanish company NIF with a valid check digit.
  const digits = String(number).padStart(7, "0");
  const sum = Array.from(digits).reduce((total, digit, position) => {
    const value = Number(digit) * (position % 2 === 0 ? 2 : 1);
    return total + Math.floor(value / 10) + value % 10;
  }, 0);
  return {
    kind, action: "create", business_type: "company", cif: `B${digits}${(10 - sum % 10) % 10}`,
    business_name: name, trade_name: name, address: "Calle de Prueba 1", postal_code: "28001",
    town: "Madrid", region: "Madrid", country_code: "ES", email: "e2e@example.test",
  };
}

function temporaryParty(caseNumber: number) {
  return partyFields("provider", `${marker} Proveedor ${caseNumber}`, randomInt(9_000_000, 9_900_000));
}

async function ensureParty(kind: "customer" | "provider", name: string, number: number) {
  const { api } = fixture();
  const collection = kind === "customer" ? "customers" : "providers";
  const matches = (await api.list<Party>(collection, { filter: name })).filter((row) => row.trade_name === name || row.business_name === name);
  expect(matches.length, name).toBeLessThanOrEqual(1);
  if (matches[0]) return String(matches[0].id);
  const added = id(await write("prepare_party", partyFields(kind, name, number), "created"));
  const record = await api.detail<Party>(collection, added);
  expect(record.trade_name).toBe(name);
  return added;
}

async function countProviders(name: string) {
  const { api } = fixture();
  return (await api.list<Party>("providers", { filter: name })).filter((row) => row.trade_name === name).length;
}

function blankPdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  return pdf + "xref\n0 4\n0000000000 65535 f \n" +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

beforeAll(async () => {
  run = await createRun();
  await run.waitForQuota();
  await restart();
  await cleanup(run, fixture().client);
}, quotaAndCleanupTimeout);

beforeEach(async () => {
  await run?.waitForQuota();
}, 305_000);

afterAll(async () => {
  if (!run) return;
  try {
    await run.waitForQuota();
    await restart();
    await cleanup(run, fixture().client);
  } finally {
    try {
      await client?.close();
    } finally {
      await run.close();
    }
  }
}, quotaAndCleanupTimeout);

test("1. Поставщик: создать и изменить email в окне, удалить через чат", async () => {
  await restart({ elicitation: "accept" });
  const { api } = fixture();
  const fields = temporaryParty(1);
  const preview = await call("prepare_party", fields);
  expect(expectStatus(preview, "preview").confirmation).toBe("elicitation");
  const result = expectStatus(await finish(preview), "created");
  expect(result.confirmation).toBe("elicitation");
  const provider = id(result);
  const { email, ...initial } = await api.detail<Party>("providers", provider);
  expect(email).toBe(fields.email);
  expect(initial.trade_name).toBe(fields.trade_name);
  expect(initial.cif).toBe(fields.cif);

  const changedEmail = "updated@example.test";
  await write("prepare_party", { action: "update", kind: "provider", id: provider, email: changedEmail }, "updated");
  const { email: savedEmail, ...saved } = await api.detail<Party>("providers", provider);
  expect(savedEmail).toBe(changedEmail);
  expect(saved).toEqual(initial);

  await restart();
  const removed = await write("prepare_party", { action: "delete", kind: "provider", id: provider }, "deleted");
  expect(removed.confirmation).toBe("chat");
  expect(await api.status("providers", provider)).toBe(404);
});

test("2. Отказ в окне оставляет Sandbox без новой карточки", async () => {
  await restart({ elicitation: "decline" });
  const fields = temporaryParty(2);
  const preview = await call("prepare_party", fields);
  expect(expectStatus(preview, "preview").confirmation).toBe("elicitation");
  expectStatus(await finish(preview), "cancelled");
  expect(await countProviders(fields.trade_name)).toBe(0);
});

test("14. POST не дошёл: выдержка после перезапуска снимает запись и разрешает новый предпросмотр", async () => {
  await restart({ fault: { mode: "before", method: "POST", path: "/providers/" } });
  const fields = temporaryParty(14);
  const result = expectStatus(await finish(await call("prepare_party", fields)), "unknown", true);
  expect(await pending()).toMatchObject([{
    operationId: result.operationId, state: "unknown", businessKey: expect.stringMatching(/^[a-f0-9]{64}$/u),
    before: expect.stringMatching(/^[a-f0-9]{64}$/u), expected: businessKey("party-kind", "provider"),
    evidence: { identity: businessKey("party", "company", fields.business_name) },
  }]);
  expect(await countProviders(fields.trade_name)).toBe(0);

  await restart({ clockOffsetMs: threeMinutes });
  expectStatus(await call("prepare_party", fields), "preview");
  expect(await pending()).toHaveLength(0);
  expect(await countProviders(fields.trade_name)).toBe(0);
});

test("16. Повтор подтверждения того же токена отклонён, поставщик создан один раз", async () => {
  await restart();
  const fields = temporaryParty(16);
  const preview = await call("prepare_party", fields);
  expectStatus(await finish(preview), "created");
  const replay = await finish(preview);
  expect(replay.isError).toBe(true);
  expect(replay.text).toContain(translate("en", "writeConfirmation.thisPreviewCanNoLonger"));
  expect(await countProviders(fields.trade_name)).toBe(1);
});

test("9. Расход с IRPF, suplidos и PDF сохранён с итогом 86,74 €", async () => {
  const { run, api } = fixture();
  providerId = await ensureParty("provider", "E2E Proveedor", 9_990_002);
  const pdfPath = join(run.dir, "expense-e2e.pdf");
  await writeFile(pdfPath, blankPdf());
  const preview = await call("prepare_expense", {
    action: "create", providerId, expenseNumber: `${marker} honorarios`, note: marker, date: today, dueDate,
    lines: expenseLines, total: 86.74, pdfPath,
  });
  expect(expectStatus(preview, "preview")).toMatchObject({ totalCents: 8674, differenceCents: 0, retentionCents: 1193 });
  const created = expectStatus(await finish(preview), "created");
  expect(created.summary).toContain("«expense-e2e.pdf»");
  expect(created).toMatchObject({ pdfStatus: "attached", fileName: "expense-e2e.pdf",
    fileSize: expect.any(String), mimeType: "application/pdf" });
  expect(created.summary).toContain(quotedRecordText(String(created.fileSize)));
  expenseId = id(created);
  const expense = await api.detail<Document>("expenses", expenseId);
  expect(String(expense.provider.id)).toBe(providerId);
  expect(expense).toMatchObject({ issued: false, note: marker, total_amount: 86.74, total_retention_quota: 11.93 });
  expect(expense.expense_lines.map(({ amount, vat_rate }) => [amount, vat_rate])).toEqual([[79.53, 0.21], [2.44, 0]]);
  expect(await run.attachmentAccepted(expenseId, String(created.attachmentId))).toBe(true);
  const first = await call("prepare_attach_expense_pdf", { expenseId, pdfPath });
  expectStatus(await call("prepare_attach_expense_pdf", { expenseId, pdfPath }), "preview");
  expect((await finish(first)).text).toContain(translate("en", "writeConfirmation.thisPreviewCanNoLonger"));
});

test("10. Расход: подтверждение, оплата, снятие оплаты, график, черновик и удаление", async () => {
  const { api } = fixture();
  const read = () => api.detail<Document>("expenses", expenseId);
  const imputations = Object.fromEntries((await read()).expense_lines.map(({ id }) => [id, 100]));
  const review = await call("prepare_expense", { action: "confirm", expenseId, imputations });
  expectStatus(review, "preview");
  expect(review.text).toMatch(/Share: 100\s*% \(supplied in the request\)/u);
  expectStatus(await finish(review), "confirmed");
  expect((await read()).issued).toBe(true);

  const payment = { kind: "expense", expenseId, imputations };
  const earlier = await call("prepare_payment", { ...payment, amount: 20, date: today });
  const marked = await write("prepare_payment", { ...payment, full: true, date: today }, "recorded");
  expect((await finish(earlier)).text).toContain(translate("en", "writeConfirmation.thisPreviewCanNoLonger"));
  expect(marked).toMatchObject({ remainingCents: 0, amountCents: 8674 });
  const markedExpense = await read();
  for (const line of markedExpense.expense_lines) {
    if (line.imputation != null) expect(line.imputation).toBe(imputations[line.id] / 100);
  }
  expect(markedExpense.transactions).toMatchObject([{ amount: 86.74, paid: true }]);

  const unmarked = await write("prepare_payment", {
    ...payment, unmark: true, transactionId: String(markedExpense.transactions[0].id),
  }, "recorded");
  expect(unmarked).toMatchObject({ remainingCents: 8674, unmark: true });
  expect((await read()).transactions).toMatchObject([{ amount: 86.74, paid: false }]);

  const payments = [{ date: nextDay, amount: 40 }, { date: dueDate, amount: 46.74 }];
  await write("prepare_expense", { action: "update", expenseId, imputations, changes: { payments } }, "updated");
  expect((await read()).transactions).toMatchObject(payments.map((row) => ({ ...row, paid: false })));

  const edit = await call("prepare_expense", { action: "update", expenseId, imputations, noteOnly: true, changes: { note: marker + " edit" } });
  expectStatus(edit, "preview");
  const revert = await call("prepare_expense", { action: "unconfirm", expenseId, imputations });
  expectStatus(revert, "preview");
  expect((await finish(edit)).text).toContain(translate("en", "writeConfirmation.thisPreviewCanNoLonger"));
  const unconfirmed = expectStatus(await finish(revert), "unconfirmed");
  expect(unconfirmed.confirmation).toBe("chat");
  const draft = await read();
  expect(draft.issued).toBe(false);
  expect(draft.transactions).toMatchObject(payments.map((row) => ({ ...row, paid: false })));
  await write("prepare_delete_document", { kind: "expense", id: expenseId }, "deleted");
  expect(await api.status("expenses", expenseId)).toBe(404);
});

test("11. Расход до начала деятельности предлагает перенос и сохраняет исходную дату", async () => {
  const { run, api } = fixture();
  const activity = run.company.activities.find((item) => item.default) ?? run.company.activities[0];
  expect(Boolean(activity?.epigraph && /^\d{4}-\d{2}-\d{2}$/.test(activity.registration_date)),
    "В Sandbox нужна деятельность с registration_date.").toBe(true);
  const originalDate = daysFrom(activity.registration_date, -1);
  const args = {
    action: "create", providerId, date: originalDate, epigraph: activity.epigraph,
    expenseNumber: `${marker} fecha anterior`, note: marker,
    lines: [{ concept: "Otros servicios", amount: 10, vatRate: 0, expenseType: "6290000000" }], total: 10,
  };
  const unknownCode = "999".padEnd(Math.max(...run.company.activities.map((item) => item.epigraph.length)) + 1, "9");
  const rejected = await call("prepare_expense", { ...args, epigraph: unknownCode, moveToActivityStart: true });
  expectStatus(rejected, "rejected", true);
  expect(rejected.text).toContain(translate("en", "invoiceFields.activityWasNotFoundCompany", { requested: quotedRecordText(unknownCode) }));
  const question = await call("prepare_expense", args);
  expect(expectStatus(question, "before_activity").activityStartDate).toBe(activity.registration_date);
  expect(question.text).toContain(translate("en", "expenseActivity.skipThisDocumentOrCreate", { formattedStart: withLanguage("en", () => formatDate(activity.registration_date)) }));
  const moved = await call("prepare_expense", { ...args, moveToActivityStart: true });
  expectStatus(moved, "preview");
  expect(moved.text).toContain(translate("en", "expense.accountingSection", { epigraph: quotedRecordText(activity.epigraph) }));
  expectStatus(await call("prepare_expense", { ...args, moveToActivityStart: false }), "before_activity");
  expect((await finish(moved)).text).toContain(translate("en", "writeConfirmation.thisPreviewCanNoLonger"));
  expect((await api.list<Document>("expenses")).some((row) => row.note?.startsWith(marker))).toBe(false);

  const path = join(run.dir, "config.json");
  const before = await readFile(path, "utf8");
  const config = JSON.parse(before) as { default: string; companies: Record<string, { documentLanguage?: string }> };
  config.companies[config.default].documentLanguage = "fi-FI";
  await writeFile(path, JSON.stringify(config));
  try {
    const create = { ...args, moveToActivityStart: true, paid: true };
    await restart({ fault: { mode: "before", method: "POST", path: "/expenses/" } });
    const interrupted = expectStatus(await finish(await call("prepare_expense", create)), "unknown", true);
    expect(await pending()).toMatchObject([{
      operationId: interrupted.operationId, evidence: {
        shares: [expect.stringMatching(/^[a-f0-9]{64}$/u)],
        note: createHash("sha256").update(JSON.stringify(`${marker} Fecha del documento: ${originalDate}.`)).digest("hex"),
        effectiveEpigraph: createHash("sha256").update(JSON.stringify(activity.epigraph)).digest("hex"),
      },
    }]);
    await restart({ clockOffsetMs: threeMinutes });
    const created = await write("prepare_expense", create, "created");
    expect(await pending()).toHaveLength(0);
    expect(created.confirmation).toBe("chat");
    const expense = await api.detail<Document>("expenses", id(created));
    expect(expense).toMatchObject({
      issued: false, date: activity.registration_date, total_amount: 10, transactions: [{ amount: 10, paid: true }],
    });
    expect(expense.epigraph ?? (run.company.activities.length === 1 ? run.company.activities[0].epigraph : undefined)).toBe(activity.epigraph);
    expect(expense.note).toBe(`${marker} Fecha del documento: ${originalDate}.`);
  } finally {
    await writeFile(path, before);
    await restart();
  }
});

test("12. Доход с IVA и IRPF: 212 € оплачено, правка и удаление", async () => {
  const { api } = fixture();
  customerId = await ensureParty("customer", "E2E Cliente", 9_990_001);
  const preview = await call("prepare_income", {
    action: "create", customerId, documentNumber: `${marker} ingreso`, note: marker, date: today, charged: true,
    lines: [{ concept: invoiceConcept, amount: 200, vatRate: 21, retentionRate: 15 }], total: 212,
  });
  expect(expectStatus(preview, "preview").confirmation).toBe("chat");
  expect(preview.text).toContain(translate("en", "income.total", { value: "€212.00" }));
  expect(preview.text).toContain(`${today} · €212.00 · received`);
  const income = id(expectStatus(await finish(preview), "created"));
  const read = () => api.detail<Document>("incomes", income);
  const created = await read();
  expect(created).toMatchObject({ total_amount: 212, total_retention_quota: 30, transactions: [{ amount: 212, charged: true }] });
  expect(String(created.customer.id)).toBe(customerId);
  const note = `${marker} ingreso actualizado`;
  const [{ date, amount }] = created.transactions;
  await write("prepare_income", { action: "update", incomeId: income, changes: { note, payments: [{ date, amount }] } }, "updated");
  expect(await read()).toMatchObject({ note, total_amount: 212, transactions: created.transactions });
  const removed = await write("prepare_delete_document", { kind: "income", id: income }, "deleted");
  expect(removed.confirmation).toBe("chat");
  expect(await api.status("incomes", income)).toBe(404);
});

test("4. Черновик счёта в чате: удержание 150 €, итог 1060 €, срок, пометка и фильтры", async () => {
  const { run, api } = fixture();
  const args = {
    action: "create", customerId, date: today, dueDate, footer, note: marker, description: `${marker} factura`,
    lines: [invoiceLine],
    total: 1060,
  };
  const { invoices: countBefore } = await run.requestCounts();
  await restart({ fault: { mode: "after", method: "POST", path: "/invoices/" } });
  const preview = await call("prepare_invoice", args);
  const fields = expectStatus(preview, "preview");
  expect(fields).toMatchObject({ confirmation: "chat", shortCode: expect.stringMatching(/^[A-F0-9]{6}$/u),
    retentionCents: 15000, totalCents: 106000 });
  const activity = run.company.activities.length === 1 ? run.company.activities[0] : run.company.activities.find((item) => item.default);
  if (activity && run.company.activities.length > 1) expect(preview.text).toContain(`(«${activity.epigraph}»)`);
  const interrupted = expectStatus(await finish(preview), "unknown", true);
  expect(await pending()).toMatchObject([{ operationId: interrupted.operationId, state: "unknown",
    ...(activity && { evidence: { epigraph: businessKey("epigraph", activity.epigraph) } }),
  }]);
  await restart({ clockOffsetMs: threeMinutes });
  const recovered = expectStatus(await call("prepare_invoice", args), "created");
  expect(recovered).toMatchObject({ recovered: true, operationId: interrupted.operationId });
  expect((await run.requestCounts()).invoices).toBe(countBefore + 1);
  invoiceId = id(recovered);
  expect(await pending()).toHaveLength(0);
  await restart();
  const invoice = await api.detail<Document>("invoices", invoiceId);
  expect(String(invoice.customer.id)).toBe(customerId);
  expect(invoice).toMatchObject({ issued: false, total_retention_quota: 150, total_amount: 1060, footer, date: today,
    transactions: [{ date: dueDate, amount: 1060, charged: false }] });

  for (const status of ["draft", "issued"] as const) {
    const listed = await call("list_documents", { kind: "invoice", from: today, to: today, partyId: customerId, status });
    expect(listed.isError).toBe(false);
    expect(listed.data.complete).toBe(true);
    const viaMcp = listed.data.items as { id: string }[];
    expect(viaMcp.some((item) => item.id === invoiceId)).toBe(status === "draft");
    const viaApi = await api.list<Document>("invoices", { issued: status === "issued", minDate: today, maxDate: today });
    expect(viaApi.some((item) => String(item.id) === invoiceId)).toBe(status === "draft");
  }
});

test("5. Изменение цены в черновике сохраняет налоги, срок, клиента и тексты", async () => {
  const { api } = fixture();
  const before = await api.detail<Document>("invoices", invoiceId);
  const preview = await call("prepare_invoice", { action: "update", invoiceId, changes: {
    lines: [{ action: "change", line: { lineId: String(before.invoice_lines[0].id) }, changes: { unitPrice: updatedUnitPrice } }],
  } });
  expect(expectStatus(preview, "preview")).toMatchObject({ beforeCents: 106000, afterCents: 116600 });
  expectStatus(await finish(preview), "updated");
  const saved = await api.detail<Document>("invoices", invoiceId);
  expect(String(saved.customer.id)).toBe(customerId);
  expect(saved).toMatchObject({
    issued: false, date: before.date, description: before.description, note: before.note, footer,
    total_tax_base: 1100, total_retention_quota: 165, total_amount: 1166,
    invoice_lines: [{ concept: invoiceConcept, unit_price: 1100, vat_rate: 0.21, retention_rate: 0.15 }],
    transactions: [{ date: dueDate, amount: 1166, charged: false }],
  });
});

test("15. Потерянный PUT правки найден после перезапуска без resolvePending", async () => {
  const { api } = fixture();
  await restart({ fault: { mode: "after", method: "PUT", path: `/invoices/${invoiceId}` } });
  const note = `${marker} nota actualizada`;
  const args = { action: "update", invoiceId, changes: { note } };
  const result = expectStatus(await finish(await call("prepare_invoice", args)), "unknown", true);
  expect(await pending()).toMatchObject([{ operationId: result.operationId, state: "unknown" }]);
  expect((await api.detail<Document>("invoices", invoiceId)).note).toBe(note);

  await restart({ clockOffsetMs: threeMinutes });
  const recovered = await call("prepare_invoice", { ...args, changes: { note: `${marker} siguiente edición` } });
  expect(expectStatus(recovered, "updated")).toMatchObject({ id: invoiceId, recovered: true, newOperationPerformed: false });
  expect(recovered.data).not.toHaveProperty("token");
  expect(recovered.text).toContain(translate("en", "prepareExpense.changesSavedAndVerifiedAgainst"));
  expect(await pending()).toHaveLength(0);
  expect((await api.detail<Document>("invoices", invoiceId)).note).toBe(note);
  await restart();
});

test("7a. PDF черновика сохраняется и отправляется один раз в Sandbox", async () => {
  const { run, api } = fixture();
  const path = join(run.downloads, "E2E_Компания_S.L", "sandbox", `invoice-${invoiceId}.pdf`);
  await expect.poll(async () => {
    const { data } = await call("get_invoice_pdf", { id: invoiceId });
    return { state: data.state, path: data.path };
  }, { timeout: 15_000 }).toEqual({ state: "ready", path });
  expect((await readFile(path)).subarray(0, 5).toString()).toBe("%PDF-");
  const args = { invoiceId, to: "e2e@example.com", subject: "Prueba de borrador E2E" };
  const preview = await call("prepare_email_invoice", args);
  expect(preview.text).toContain(translate("en", "invoiceEmail.thisUnnumberedDraftDraftPdf"));
  expect(preview.data).not.toHaveProperty("number");
  const { sentTo, tukontaMessage } = expectStatus(await finish(preview), "emailed");
  expect(typeof tukontaMessage === "string" && tukontaMessage.trim().length > 0).toBe(true);
  expect(typeof sentTo === "string" && /^[^\s@]+@[^\s@]+$/u.test(sentTo), "Фактический адрес из ответа Tukonta").toBe(true);
  const receipts = JSON.parse(await readFile(join(run.journal, "email-receipts.json"), "utf8")) as object;
  expect(Object.keys(receipts)).toHaveLength(1);
  expectStatus(await call("prepare_email_invoice", args), "rejected", true);
  expect((await run.requestCounts()).emails).toBe(1);
  expect((await api.detail<Document>("invoices", invoiceId)).issued).toBe(false);
});

function expectIssued(invoice: Document, number: number, expectedSeries = series) {
  expect(invoice.issued).toBe(true);
  expect(invoice.date).toBe(today);
  expect(invoice.serie).toBe(`${today.slice(0, 4)}/${expectedSeries}`);
  expect(Number(invoice.invoice_number)).toBe(number);
}

test("6a. Выпуск, правка заметки и проверка отмены выпуска", async () => {
  const { run, api } = fixture();
  series = run.company.series.find(({ name }) => !/OSS|RECTIF/i.test(name))?.name ?? "";
  expect(Boolean(series), "В Sandbox нужна обычная серия для выпуска и отмены.").toBe(true);
  const preview = await call("prepare_issue_invoice", { invoiceId, serie: series });
  expectStatus(preview, "preview");
  expect(preview.text).toContain(translate("en", "invoiceIssue.baseVatTotal", {
    value: "€1,100.00", value2: "€231.00", total: "€1,166.00",
  }));
  const first = expectStatus(await finish(preview), "issued");
  const invoice = await api.detail<Document>("invoices", invoiceId);
  ticketBai = Boolean(invoice.ticketbai_status);
  console.info(`Sandbox: TicketBAI ${ticketBai ? "включён" : "отсутствует"}.`);
  firstNumber = Number(invoice.invoice_number);
  expect(firstNumber).toBeGreaterThan(0);
  expectIssued(invoice, firstNumber);
  expect(first.number).toBe(`${invoice.serie}-${firstNumber}`);
  const found = await call("list_documents", { kind: "invoice", number: `${firstNumber}/${invoice.serie}` });
  expect(found.isError).toBe(false);
  expect(found.data.items).toContainEqual(expect.objectContaining({ id: invoiceId }));
  const note = marker + " nota de factura emitida";
  const updated = await write("prepare_invoice_correction", { action: "update_issued", invoiceId, changes: { note } }, "updated");
  expect(updated.confirmation).toBe("chat");
  expect(await api.detail<Document>("invoices", invoiceId)).toMatchObject({ issued: true, note });

  const undo = { action: "undo", invoiceId };
  if (ticketBai) {
    const { writes } = await run.requestCounts();
    const rejected = await call("prepare_invoice_correction", undo);
    expectStatus(rejected, "rejected", true);
    expect(rejected.text).toContain(translate("en", "invoiceCorrections.invoiceWasSentHaciendaThrough"));
    expectIssued(await api.detail<Document>("invoices", invoiceId), firstNumber);
    expect((await run.requestCounts()).writes).toBe(writes);
  } else {
    await write("prepare_invoice_correction", undo, "undone");
    const draft = await api.detail<Document>("invoices", invoiceId);
    expect(draft.issued).toBe(false);
    expect(Number(draft.invoice_number || 0)).toBe(0);
    await write("prepare_issue_invoice", { invoiceId, serie: series }, "issued");
    expectIssued(await api.detail<Document>("invoices", invoiceId), firstNumber);
  }
});

test("13. Выпуск отдельного черновика: потерянный ответ, ожидание и сверка журнала после перезапуска", async () => {
  const { api } = fixture();
  const recoveryMarker = `${marker} recuperación de emisión`;
  const created = await write("prepare_invoice", {
    action: "create", customerId, date: today, note: recoveryMarker, description: recoveryMarker,
    lines: [{ ...invoiceLine, unitPrice: updatedUnitPrice }],
    payments: [{ date: today, amount: 1166, charged: true }], total: 1166, allowDuplicate: true,
  }, "created");
  expect(created.confirmation).toBe("chat");
  const recoveryId = id(created);
  expect(recoveryId).not.toBe(invoiceId);
  expect((await api.detail<Document>("invoices", recoveryId)).transactions).toMatchObject([{ charged: true }]);
  await restart({ fault: { mode: "after", method: "PUT", path: `/invoices/${recoveryId}` } });
  const args = { invoiceId: recoveryId, serie: series };
  const result = expectStatus(await finish(await call("prepare_issue_invoice", args)), "unknown", true);
  expect(await pending()).toMatchObject([{
    operationId: result.operationId, state: "unknown", evidence: { year: createHash("sha256").update(today.slice(0, 4)).digest("hex") },
  }]);
  const waiting = await call("prepare_issue_invoice", args);
  expectStatus(waiting, "unknown", true);
  expect(waiting.text).toContain(translate("en", "operation.tukontaMayStillBeProcessing"));
  expect(waiting.text).toMatch(/prepare_issue_invoice.*invoiceId.*operationId.*resolvePending/u);
  const beforeRestart = await api.detail<Document>("invoices", recoveryId);
  recoveryNumber = Number(beforeRestart.invoice_number);
  expect(Number.isSafeInteger(recoveryNumber) && recoveryNumber > 0).toBe(true);
  expectIssued(beforeRestart, recoveryNumber);

  await restart({ clockOffsetMs: threeMinutes });
  const resultAfterRestart = await call("prepare_issue_invoice", args);
  expect(expectStatus(resultAfterRestart, "issued")).toMatchObject({ id: recoveryId, recovered: true });
  expect(resultAfterRestart.data).not.toHaveProperty("token");
  const issued = await api.detail<Document>("invoices", recoveryId);
  expectIssued(issued, recoveryNumber);
  expect(resultAfterRestart.text).toContain(translate("en", "issueInvoice.invoiceIssued", {
    number: `No. «${issued.serie}-${recoveryNumber}»`, value: translate("en", "issueInvoice.verifiedReadingBack"),
  }));
  expect(await pending()).toHaveLength(0);
  await restart();
});

test("6b. Rectificativa на −50 € сохраняет связь с исходным счётом после выпуска", async () => {
  const { run, api } = fixture();
  const args = {
    action: "rectificative", invoiceId, date: today, description: `${marker} rectificativa`,
    lines: [{ concept: invoiceConcept, unitPrice: -50, vatRate: 0 }],
  };
  const preview = await call("prepare_invoice_correction", args);
  expectStatus(preview, "preview");
  expect(preview.text).toContain("-€50.00");
  const correctedId = id(expectStatus(await finish(preview), "created"));
  expect(expectStatus(await call("prepare_invoice_correction", args), "existing")).toMatchObject({ id: correctedId, issued: false });
  const read = () => api.detail<Document>("invoices", correctedId);
  const draft = await read();
  expect(draft).toMatchObject({ issued: false, date: today, total_amount: -50 });
  expect(String(draft.rectificative_invoice?.id)).toBe(invoiceId);

  const correctionSeries = ticketBai
    ? run.company.series.find(({ name }) => /RECTIF/i.test(name))?.name ?? series
    : series;
  const result = await write("prepare_issue_invoice", { invoiceId: correctedId, serie: correctionSeries }, "issued");
  const corrected = await read();
  const correctionNumber = Number(corrected.invoice_number);
  expect(Number.isSafeInteger(correctionNumber) && correctionNumber > 0).toBe(true);
  expectIssued(corrected, correctionSeries === series ? recoveryNumber + 1 : correctionNumber, correctionSeries);
  const number = `${corrected.serie}-${correctionNumber}`;
  expect(result.number).toBe(number);
  expect(corrected.transactions).toMatchObject(draft.transactions);
  const [unpaid] = corrected.transactions;
  expect(corrected.transactions).toHaveLength(1);
  expect(unpaid).toMatchObject({ amount: -50, charged: false });
  const partialRefund = await write("prepare_payment", { invoiceId: correctedId, amount: 20, date: today }, "recorded");
  expect(partialRefund).toMatchObject({ amountCents: -2000, remainingCents: -3000 });
  expect((await read()).transactions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: unpaid.id, amount: -30, charged: false }),
    expect.objectContaining({ amount: -20, charged: true }),
  ]));
  const fullRefund = await write("prepare_payment", { invoiceId: correctedId, full: true, date: today }, "recorded");
  expect(fullRefund).toMatchObject({ amountCents: -3000, remainingCents: 0 });
  const afterFull = await read();
  expect(afterFull.transactions).toHaveLength(2);
  expect(afterFull.transactions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: unpaid.id, amount: -30, charged: true }),
    expect.objectContaining({ amount: -20, charged: true }),
  ]));
  expect(String(corrected.rectificative_invoice?.id)).toBe(invoiceId);
  expect(Number(corrected.rectificative_invoice?.invoice_number)).toBe(firstNumber);
  expect(expectStatus(await call("prepare_invoice_correction", args), "existing")).toMatchObject({
    id: correctedId, issued: true, number: `${corrected.serie} / ${correctionNumber}`,
  });

  await run.waitForQuota();
  const relink = await write("prepare_invoice_correction", {
    action: "rectificative", invoiceId, date: today, description: marker + " cambio de referencia",
    lines: [{ concept: invoiceConcept, unitPrice: 100, vatRate: 0 }],
  }, "created");
  const relinkId = id(relink);
  const readRelink = () => api.detail<Document>("invoices", relinkId);
  const paidSchedule = await write("prepare_invoice", { action: "update", invoiceId: relinkId, changes: { payments: [
    { date: today, amount: 40, charged: true }, { date: nextDay, amount: 60 },
  ] } }, "updated");
  expect(paidSchedule.confirmation).toBe("chat");
  const before = (await readRelink()).transactions;
  const first = before.find(row => row.charged)!;
  const second = before.find(row => !row.charged)!;
  const paidDate = daysFrom(today, -1);
  const updatedSchedule = await write("prepare_invoice", { action: "update", invoiceId: relinkId, changes: {
    rectificativeInvoiceId: correctedId,
    payments: [{ id: first.id, date: paidDate, amount: 45, charged: true }, { id: second.id, date: dueDate, amount: 55 }],
  } }, "updated");
  expect(updatedSchedule.confirmation).toBe("chat");
  const changed = await readRelink();
  expect(String(changed.rectificative_invoice?.id)).toBe(correctedId);
  expect(changed.transactions).toEqual(expect.arrayContaining([
    { ...first, date: paidDate, amount: 45 }, { ...second, date: dueDate, amount: 55 },
  ]));
  await write("prepare_delete_document", { kind: "invoice", id: relinkId }, "deleted");

  const updateCustomer = await call("prepare_invoice_correction", {
    action: "update_issued", invoiceId: correctedId, changes: { customer: { customerId } },
  });
  expectStatus(updateCustomer, "rejected", true);
  expect(updateCustomer.text).toContain(translate("en", "invoiceUpdate.correctiveInvoiceMustKeepOriginal"));
}, 425_000);

test("3. Клиент с выпущенными счетами защищён от удаления", async () => {
  const { api } = fixture();
  const reply = await call("prepare_party", { action: "delete", kind: "customer", id: customerId });
  expectStatus(reply, "rejected", true);
  const invoices = (["one", "other"] as const).map((rule) =>
    translate("en", `partyChange.invoiceCount.${rule}`, { count: "\\d+" }));
  expect(reply.text).toMatch(new RegExp(invoices.join("|"), "i"));
  expect(reply.text).toContain(translate("en", "prepareParty.cannotBeDeleted"));
  expect((await api.detail<Party>("customers", customerId)).trade_name).toBe("E2E Cliente");
});

test("7b. После выпуска счёта квитанция черновика блокирует повторную отправку", async () => {
  const { run, api } = fixture();
  const repeat = await call("prepare_email_invoice", { invoiceId, to: "e2e@example.com" });
  expectStatus(repeat, "rejected", true);
  expect(repeat.text).toContain(translate("en", "emailInvoice.thisInvoiceWasAlreadySent").split("{date}")[0]);
  expect((await run.requestCounts()).emails).toBe(1);
  expectIssued(await api.detail<Document>("invoices", invoiceId), firstNumber);
});

test("T39. Смена клиента учитывает блокировку, номер, дату, серию и сумму счёта", async () => {
  const { run, api } = fixture();
  const alternateId = await ensureParty("customer", "E2E Cliente alternativo", 9_990_003);
  const before = await api.detail<Document>("invoices", invoiceId);
  const { writes } = await run.requestCounts();
  const preview = await call("prepare_invoice_correction", { action: "update_issued", invoiceId, changes: {
    customer: { customerId: alternateId },
  } });
  if (ticketBai) {
    expectStatus(preview, "rejected", true);
    expect(preview.text).toContain(translate("en", "invoiceCorrections.invoiceLockedChangingCustomerRequires"));
    expect((await run.requestCounts()).writes).toBe(writes);
  } else {
    expect(preview.text).toContain("E2E Cliente alternativo");
    expectStatus(await finish(preview), "updated");
  }
  const after = await api.detail<Document>("invoices", invoiceId);
  expect(String(after.customer.id)).toBe(ticketBai ? String(before.customer.id) : alternateId);
  expect(after).toMatchObject({ issued: true, invoice_number: before.invoice_number,
    date: before.date, serie: before.serie, total_amount: before.total_amount });
});

test("8. Оплата выпущенного счёта сохраняет способ оплаты", async () => {
  const { api } = fixture();
  const before = await api.detail<Document>("invoices", invoiceId);
  expect(before.transactions).toMatchObject([{ amount: 1166, charged: false }]);
  const earlier = await call("prepare_payment", { invoiceId, amount: 40, date: today });
  const result = await write("prepare_payment", { invoiceId, full: true, date: today }, "recorded");
  expect((await finish(earlier)).text).toContain(translate("en", "writeConfirmation.thisPreviewCanNoLonger"));
  expect(result).toMatchObject({ amountCents: 116600, remainingCents: 0 });
  const after = await api.detail<Document>("invoices", invoiceId);
  expect(after.transactions).toMatchObject([{ amount: 1166, charged: true }]);
  expect(after.transactions[0].company_payment_method).toBe(before.transactions[0].company_payment_method);

  const first = after.transactions[0];
  const preview = await call("prepare_invoice_correction", { action: "update_issued", invoiceId, changes: {
    payments: [{ id: first.id, date: today, amount: 1000, charged: true }, { date: dueDate, amount: 166 }],
  } });
  expect(preview.text).toContain(first.id);
  expectStatus(await finish(preview), "updated");
  const split = (await api.detail<Document>("invoices", invoiceId)).transactions;
  expect(split).toHaveLength(2);
  expect(split).toEqual(expect.arrayContaining([
    { ...first, amount: 1000 }, expect.objectContaining({ date: dueDate, amount: 166, charged: false }),
  ]));
});
