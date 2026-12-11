import { quotedRecordText } from "./document-language.js";
import { t, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { inputDate } from "../tukonta/input-date.js";
import { businessKey } from "./pending.js";
import { z } from "zod";
import { documentFields } from "../tukonta/read/documents.js";
import { partySummarySchema } from "../tukonta/read/parties.js";
import { resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { euros, invoiceInput, resolveInvoiceCustomer, todayInMadrid } from "./invoice-draft.js";
import { readIssuedInvoice } from "./invoice-issue.js";
import { hash, invoiceRecordId, readInvoiceDraft, searchMatchingInvoices } from "./invoice-update.js";
import { expenseImputations, expenseLookup, parseExpenseDraft, readExpenseDraft, type ExpenseSnapshot } from "./expense-update.js";

import { cents } from "./money.js";
import {
  incomeIncomplete, incomeLookup, incomeMissing, incomeRecord, incomeSnapshotFingerprint, readIncome, type Income,
} from "./income.js";

const numberLookup = z.strictObject({
  number: z.union([z.string().trim().min(1), z.int().positive()]),
  serie: z.string().trim().min(1).optional(),
});
export const paymentInput = z.strictObject({
  profile: z.string().min(1),
  kind: z.enum(["invoice", "expense", "income"]).optional(),
  expenseId: resourceIdSchema.optional(),
  incomeId: resourceIdSchema.optional(),
  imputations: expenseImputations,
  unmark: z.boolean().optional().describe("Unmark payment"),
  invoiceId: resourceIdSchema.optional(),
  lookup: z.union([numberLookup, incomeLookup, expenseLookup]).optional(),
  amount: invoiceInput.shape.lines.element.shape.unitPrice.optional(),
  full: z.literal(true).optional().describe("Full remaining balance"),
  date: inputDate.optional().describe("Defaults to today"),
  transactionId: resourceIdSchema.optional(),
});

type Input = z.output<typeof paymentInput>;
const state = z.object({ id: invoiceRecordId, issued: z.boolean() });
const numberFields = state.extend({
  serie: z.string().nullish(), invoice_number: z.union([z.string(), z.int().nonnegative()]).nullish(),
});
const listedInvoice = numberFields.extend({
  date: documentFields.date, total_amount: documentFields.total_amount, description: z.string().nullish(),
});
type NumberedInvoice = z.output<typeof numberFields>;
type Candidate = { id: string; date: string; total: number; description?: string; number?: string };

export const paymentChanged = () => t("invoicePayment.invoicePaymentsChangedPreparePayment");
const manualPayment = () => t("invoicePayment.couldNotSafelyPreserveSchedule");

const lookupNumber = (number: string | number) => String(number)
  .replace(/^(?:№|No\.|n\.º)\s*/iu, "")
  .replace(/\s+zk\.$/u, "");

function matchesNumber(invoice: NumberedInvoice, lookup: z.output<typeof numberLookup>) {
  const number = lookupNumber(lookup.number);
  const rawNumber = String(invoice.invoice_number ?? "").trim();
  if (lookup.serie) return invoice.serie?.trim() === lookup.serie && rawNumber === number;
  return rawNumber === number || readIssuedInvoice(invoice, invoice.id)?.number === number;
}

export async function selectInvoiceForPayment(
  { invoiceId, lookup }: Input, client: TukontaClient, request: RequestContext,
) {
  if (invoiceId && !lookup) return { id: invoiceId };
  if (!lookup || invoiceId || "expenseNumber" in lookup || "documentNumber" in lookup) return { error: t("invoicePayment.provideInvoiceIdOrNumber") };

  let candidates: Candidate[] | undefined;
  let matches: (invoice: Invoice) => boolean;
  if ("number" in lookup) {
    // Tukonta's filter for the invoice number requires the series. Scan the list for bare numbers.
    const filter = lookup.serie ? `${lookupNumber(lookup.number)}/${lookup.serie}` : undefined;
    const page = await client.listAll("/invoices/", { filter, issued: true, order: "asc" },
      { ...request, maxItems: Number.MAX_SAFE_INTEGER }, listedInvoice);
    if (page.complete) {
      candidates = page.items.filter((row) => row.issued && matchesNumber(row, lookup))
        .map(({ id, date, total_amount, description, ...numbered }) => ({
          id, date, total: total_amount, description: description ?? undefined,
          number: readIssuedInvoice({ id, ...numbered }, id)?.number,
        }));
    }
    matches = (invoice) => matchesNumber(invoice, lookup);
  } else {
    const { customer, error } = await resolveInvoiceCustomer(lookup, client, request);
    if (!customer) return { error };
    candidates = await searchMatchingInvoices(client, customer.id, lookup, request);
    matches = (invoice) => invoice.date === lookup.date && invoice.customer.id === customer.id;
  }
  if (!candidates) return { error: t("invoiceCorrections.couldNotCheckAllInvoices") };
  if (!candidates.length) return { error: t("invoiceEmail.noMatchingInvoiceFound") };
  if (candidates.length > 1) return { candidates };
  return { id: candidates[0].id, matches };
}

const money = z.union([z.number(), z.string().regex(/^-?\d+(?:\.\d{1,2})?$/).transform(Number)])
  .refine((value) => Number.isSafeInteger(cents(value)) && cents(value) / 100 === value)
  .transform(cents);
const balanceRow = z.object({ amount: money, charged: z.boolean() });
const transaction = balanceRow.extend({
  id: invoiceRecordId, date: z.iso.date(),
  company_payment_method: z.string().trim().min(1).nullish().transform((method) => method ?? undefined),
});
const invoiceSchema = numberFields.extend({
  issued: z.literal(true), date: z.iso.date(), total_amount: money,
  customer: partySummarySchema.pick({ business_name: true, name: true, surname_1: true, surname_2: true, trade_name: true })
    .extend({ id: invoiceRecordId }),
  transactions: z.array(transaction).min(1).refine((rows) => new Set(rows.map(({ id }) => id)).size === rows.length),
}).refine(({ total_amount, transactions }) => invoiceScheduleHasExpectedSign(total_amount, transactions));
type Invoice = z.output<typeof invoiceSchema>;
type Transaction = z.output<typeof transaction>;
type ExpectedRow = Omit<Transaction, "id"> & { id?: string };

function invoiceScheduleHasExpectedSign(totalCents: number, rows: { amount: number }[]) {
  return rows.every(({ amount }) => totalCents < 0 ? amount <= 0 : amount >= 0);
}

function paymentBalance(totalCents: number, rows: { amount: number; charged: boolean }[]) {
  const sum = rows.reduce((amount, row) => amount + row.amount, 0);
  if (sum !== totalCents) return;
  const paidCents = rows.reduce((amount, row) => amount + (row.charged ? row.amount : 0), 0);
  return { paidCents, remainingCents: totalCents - paidCents };
}

export function invoicePaymentBalance(total: unknown, transactions: unknown) {
  const totalCents = money.safeParse(total);
  const rows = z.array(balanceRow).min(1).safeParse(transactions);
  if (totalCents.success && rows.success && invoiceScheduleHasExpectedSign(totalCents.data, rows.data)) {
    return paymentBalance(totalCents.data, rows.data);
  }
}

function scheduleFingerprint(rows: ExpectedRow[]) {
  const entries = rows.map(({ id, date, amount, charged, company_payment_method }) =>
    JSON.stringify([id, date, amount, charged, company_payment_method]));
  return hash(JSON.stringify(entries.sort()));
}

export async function readInvoicePayment(client: TukontaClient, id: string, request: RequestContext) {
  const value = await readInvoiceDraft(client, id, request).catch((error: unknown) => {
    if (error instanceof TukontaError && error.status === 404) return undefined;
    throw error;
  });
  return parseInvoicePayment(value, id);
}

function parseInvoicePayment(value: unknown, id: string) {
  if (!value) return { error: t("documents.invoiceNotFoundThisTukonta") };
  const status = state.safeParse(value);
  if (status.success && status.data.id === id && status.data.issued === false) return { error: t("invoicePayment.issueInvoiceFirst") };
  const parsed = invoiceSchema.safeParse(value);
  const issued = readIssuedInvoice(value, id);
  if (!parsed.success || !issued) return { error: manualPayment() };
  const { data: invoice } = parsed;
  const balance = paymentBalance(invoice.total_amount, invoice.transactions);
  if (!balance) return { error: manualPayment() };
  return { snapshot: { invoice, ...issued, ...balance, fingerprint: hash(JSON.stringify([
    invoice.id, invoice.date, issued.number, invoice.customer, invoice.total_amount, scheduleFingerprint(invoice.transactions),
  ])) } };
}

export function expensePaymentRows(expense: ExpenseSnapshot): Transaction[] {
  return expense.transactions.map(({ amount, paid, ...row }) => ({ ...row, amount: cents(amount), charged: paid }));
}

const expenseDuaRead = z.object({
  expense_lines: z.array(z.object({
    id: invoiceRecordId, customs_vat: z.boolean().nullish(),
    dua_number: z.string().nullish(), dua_admission_date: z.string().nullish(), dua_supplier_expense: z.string().nullish(),
  })),
});
function expenseDua(value: unknown) {
  const lines = expenseDuaRead.safeParse(value).data?.expense_lines;
  return lines?.some(({ customs_vat }) => customs_vat) ? lines : undefined;
}
function expenseDuaFingerprint(lines: NonNullable<ReturnType<typeof expenseDua>>) {
  return hash(JSON.stringify([...lines].sort((a, b) => a.id.localeCompare(b.id))));
}

export async function readExpensePayment(client: TukontaClient, id: string, request: RequestContext) {
  const value = await readExpenseDraft(client, id, request).catch((error: unknown) => {
    if (error instanceof TukontaError && error.status === 404) return undefined;
    throw error;
  });
  return parseExpensePayment(value, id);
}

function parseExpensePayment(value: unknown, id: string) {
  const { draft, error } = parseExpenseDraft(value, id, true);
  if (!value) return { error: t("recordPayment.expenseNotFoundThisTukonta") };
  if (!draft) return { error };
  if (!draft.issued) return { error: t("invoicePayment.confirmExpenseFirst") };
  const number = draft.expense_number?.trim();
  const rows = expensePaymentRows(draft);
  const balance = paymentBalance(cents(draft.total_amount), rows);
  if (!number || !balance || !rows.length || rows.some(({ amount }) => amount < 0)) return { error: manualPayment() };
  const dua = expenseDua(value);
  const duaFingerprint = dua && expenseDuaFingerprint(dua);
  return { snapshot: { expense: draft, number, ...balance, dua, duaFingerprint, fingerprint: hash(JSON.stringify([draft, duaFingerprint])) } };
}

function incomePaymentRows(income: Income): Transaction[] {
  return income.transactions.map(({ amount, company_payment_method, ...row }) =>
    ({ ...row, amount: cents(amount), company_payment_method: company_payment_method || undefined }));
}

export async function readIncomePayment(client: TukontaClient, id: string, request: RequestContext) {
  const value = await readIncome(client, id, request);
  return parseIncomePayment(value, id);
}

function parseIncomePayment(value: unknown, id: string) {
  if (!value) return { error: incomeMissing() };
  const income = incomeRecord.safeParse(value).data;
  if (!income || income.id !== id) return { error: incomeIncomplete() };
  const rows = incomePaymentRows(income);
  const totalCents = cents(income.total_amount);
  const balance = paymentBalance(totalCents, rows);
  if (!balance || !rows.length || rows.some(({ amount }) => amount < 0)) return { error: manualPayment() };
  return { snapshot: {
    income, number: income.document_number, rows, party: income.customer, totalCents, ...balance,
    fingerprint: incomeSnapshotFingerprint(income),
  } };
}

export function planPayment(
  { rows, number, party, totalCents, paidCents, remainingCents }: {
    rows: Transaction[]; number: string; party: Invoice["customer"]; totalCents: number; paidCents: number; remainingCents: number;
  },
  input: Input,
) {
  const isExpense = input.kind === "expense";
  const direction = !isExpense && input.kind !== "income" && totalCents < 0 ? -1 : 1;
  const label = t("recordPayment.numberedDocument", {
    label: isExpense ? t("recordPayment.expenseLabel") : input.kind === "income" ? t("prepareDeleteDocument.income") : t("recordPayment.invoiceLabel"),
    number: formatDocumentNumber(quotedRecordText(number)),
  });
  if (!input.unmark && !remainingCents) return { paid: t("invoicePayment.alreadyPaidFull", { label }) };
  const today = todayInMadrid();
  const date = input.date ?? today;
  if (input.unmark) {
    if (input.amount !== undefined || input.full || input.date) {
      return { error: t("invoicePayment.choosePaidPaymentUnmarkIts") };
    }
  } else {
    if (date > today) return { error: t("invoicePayment.paymentDateCannotBeFuture") };
    if ((input.amount !== undefined) === Boolean(input.full)) return { error: t("invoicePayment.enterPaymentAmountOrSelect") };
    if (input.amount === 0 || (input.amount !== undefined && input.amount < 0 && direction > 0)) {
      return { error: t("invoicePayment.paymentAmountMustBePositive") };
    }
  }

  const available = rows.filter(({ charged, amount }) => charged === Boolean(input.unmark) && amount * direction > 0);
  const all = isExpense && !!input.full && !input.transactionId;
  if (!all && !input.transactionId && available.length > 1) {
    return { choices: available.map(({ id, date: due, amount }) => ({ id, date: due, amount: amount / 100 })) };
  }
  const selected = input.transactionId ? available.find(({ id }) => id === input.transactionId) : available[0];
  if (!selected) return { error: input.unmark ? t("invoicePayment.choosePaidPayment") :
    t("invoicePayment.selectedPaymentAlreadyPaidOr") };
  const amountCents = all ? remainingCents : input.amount === undefined ? selected.amount : direction * Math.abs(cents(input.amount));
  const magnitude = Math.abs(amountCents);
  const selectedMagnitude = Math.abs(selected.amount);
  if (!all && magnitude > selectedMagnitude) return { error: t("invoicePayment.remainingDue", { value: euros.format(selected.amount / 100) }) };

  const partial = !all && magnitude < selectedMagnitude;
  const expected: ExpectedRow[] = rows.map((row) => {
    if (all) return row.charged || row.amount === 0 ? row : { ...row, date, charged: true };
    if (row.id !== selected.id) return row;
    if (input.unmark) return { ...row, charged: false };
    return partial ? { ...row, amount: row.amount - amountCents } : { ...row, date, charged: true };
  });
  if (partial) expected.push({ date, amount: amountCents, charged: true, company_payment_method: undefined });
  // Tukonta preserves the method of an existing row by ID and assigns the new row its method.
  const transactions = expected.map(({ id, date, amount, charged }) => ({
    ...(id !== undefined && { id }), date, amount: amount / 100, charged,
  }));
  const remaining = remainingCents + (input.unmark ? amountCents : -amountCents);
  const formatted = euros.format(amountCents / 100);
  const action = `${input.unmark ? t("invoicePayment.unmarkPayment") : t("invoicePayment.markPayment")} ${formatted}`;
  const name = party.business_name?.trim() || [party.name, party.surname_1, party.surname_2].filter(Boolean).join(" ")
    || party.trade_name?.trim() || t("companies.unnamed");
  const method = all ? undefined : selected.company_payment_method;
  const methodLine = method && (/^(?:[a-f0-9]{24}|[a-f0-9-]{36}|\d+)$/i.test(method)
    ? t("invoicePayment.paymentMethodTukontaSchedule") : t("invoicePayment.scheduledPaymentMethod", { method: quotedRecordText(method) }));
  const card = [
    t("invoicePayment.total", { label, name: quotedRecordText(name), value: euros.format(totalCents / 100) }),
    t("invoicePayment.alreadyPaid", { value: euros.format(paidCents / 100) }),
    input.unmark ? t("invoicePayment.paymentUnmarkDated", {
      formatted,
      date: formatDate(selected.date),
    }) : t("invoicePayment.thisPaymentDated", {
      formatted,
      date: formatDate(date),
    }),
    t("invoicePayment.amountDueAfterThis", { value: euros.format(remaining / 100) }),
    ...(methodLine ? [methodLine] : []),
  ].join("\n");
  return { plan: {
    action, card, transactions, amountCents, remainingCents: remaining,
    originalIds: rows.map(({ id }) => id), expectedFingerprint: scheduleFingerprint(expected),
  } };
}

export type PaymentTarget = { kind?: "invoice"; invoiceId: string } |
  { kind: "expense"; expenseId: string; duaFingerprint?: string } | { kind: "income"; incomeId: string };

export type PaymentEvent = {
  operationId: string; confirmation: "elicitation" | "chat"; reconciledByRead?: boolean;
  unmark?: true; number: string; amountCents: number; remainingCents: number; originalIds: string[]; expectedFingerprint: string;
} & PaymentTarget;

export function paymentDocumentId(event: PaymentTarget) {
  return event.kind === "expense" ? event.expenseId : event.kind === "income" ? event.incomeId : event.invoiceId;
}

function paymentState(value: unknown, target: PaymentTarget) {
  if (target.kind === "expense") {
    const { draft } = parseExpenseDraft(value, target.expenseId, true);
    const number = draft?.expense_number?.trim();
    if (!draft?.issued || !number) return;
    const dua = expenseDua(value);
    return { number, total: cents(draft.total_amount), rows: expensePaymentRows(draft),
      duaFingerprint: dua && expenseDuaFingerprint(dua) };
  }
  if (target.kind === "income") {
    const income = incomeRecord.safeParse(value).data;
    if (income?.id === target.incomeId) return {
      number: income.document_number, total: cents(income.total_amount), rows: incomePaymentRows(income),
    };
    return;
  }
  const parsed = invoiceSchema.safeParse(value);
  const issued = readIssuedInvoice(value, target.invoiceId);
  if (parsed.success && issued) return {
    number: issued.number, total: parsed.data.total_amount, rows: parsed.data.transactions,
  };
}

function observedSchedule(rows: Transaction[], ids: string[]) {
  const original = new Set(ids);
  return scheduleFingerprint(rows.map((row) => original.has(row.id)
    ? row : { ...row, id: undefined, company_payment_method: undefined }));
}

export function matchesRecordedPayment(value: unknown, event: PaymentEvent) {
  const state = paymentState(value, event);
  return state?.number === event.number && (event.kind !== "expense" || !event.duaFingerprint || state.duaFingerprint === event.duaFingerprint) &&
    paymentBalance(state.total, state.rows)?.remainingCents === event.remainingCents &&
    observedSchedule(state.rows, event.originalIds) === event.expectedFingerprint;
}

export function recordedPaymentProof(event: PaymentEvent): string {
  return businessKey("payment", event.number, event.remainingCents, event.kind === "expense" ? event.duaFingerprint ?? null : null,
    event.expectedFingerprint, [...event.originalIds].sort());
}

export function paymentBeforeFingerprint(value: unknown, target: PaymentTarget) {
  const id = paymentDocumentId(target);
  const parse = target.kind === "expense" ? parseExpensePayment : target.kind === "income" ? parseIncomePayment : parseInvoicePayment;
  return parse(value, id).snapshot?.fingerprint;
}

export function verifyPaymentProof(value: unknown, target: PaymentTarget, proof: string) {
  const state = paymentState(value, target);
  if (!state) return;
  const { number, rows, duaFingerprint } = state;
  const remaining = paymentBalance(state.total, rows)?.remainingCents;
  if (remaining === undefined) return;
  const ids = rows.map(({ id }) => id);
  const matches = (original: string[]) => [duaFingerprint ?? null, null].some((dua) =>
    businessKey("payment", number, remaining, dua, observedSchedule(rows, original), [...original].sort()) === proof);
  // A partial payment can add only one row. Try the intact list and each possible new row.
  if (matches(ids) || ids.some((_, index) => matches(ids.filter((_, n) => n !== index)))) return { number, remaining };
}
