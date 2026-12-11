import { t, formatDecimal, formatDate, formatDocumentNumber } from "../i18n/index.js";
import { inputDate } from "../tukonta/input-date.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { getDocumentDetail } from "../tukonta/read/documents.js";
import { invoiceNumberLabel, rectifiedInvoiceSchema } from "../tukonta/read/invoices.js";
import { partySummarySchema } from "../tukonta/read/parties.js";
import { articleLabel, knownArticleCode, resolveArticle } from "../tukonta/articles.js";
import { resourceIdSchema, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { quotedRecordText, documentText, keepOriginalText, translation } from "./document-language.js";
import { decimalVatRate, euros, invoiceInput, invoiceTotals } from "./invoice-draft.js";
import { editInvoiceSchedule, invoiceActivity, invoiceScheduleKey, invoiceWarnings, lineTaxDescription, paymentScheduleText, surchargeIssue } from "./invoice-fields.js";
import { cents } from "./money.js";

const { customerId, customerNif, description } = invoiceInput.shape;
const { concept, quantity, unitPrice, vatRate, incomeType, retentionRate, surchargeRate } = invoiceInput.shape.lines.element.shape;
const date = z.iso.date();
const customerSelection = { customerId, customerNif };
const lineEdits = z.strictObject({
  concept: concept.optional(), conceptTranslation: translation, quantity: quantity.unwrap().optional(), unitPrice: unitPrice.optional(),
  vatRate: vatRate.optional(), incomeType: incomeType.unwrap().optional(),
  retentionRate: retentionRate.unwrap().optional(), surchargeRate: surchargeRate.unwrap().optional(),
}).refine((value) => Object.keys(value).length > 0, { error: () => t("expenseUpdate.specifyWhatChangeLine") });
const lineSelector = z.union([
  z.strictObject({ lineId: resourceIdSchema }),
  z.strictObject({ concept: concept.optional(), unitPrice: unitPrice.optional() })
    .refine((value) => Object.keys(value).length > 0, { error: () => t("invoiceUpdate.provideLineTextOrIts") }),
]);
const lineChange = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("add"), concept, conceptTranslation: translation, quantity, unitPrice, vatRate: vatRate.optional(), incomeType,
    retentionRate, surchargeRate,
  }),
  z.strictObject({ action: z.literal("change"), line: lineSelector, changes: lineEdits }),
  z.strictObject({ action: z.literal("remove"), line: lineSelector }),
]);

export const invoiceUpdateInput = z.strictObject({
  profile: z.string().min(1),
  invoiceId: resourceIdSchema.optional(),
  lookup: z.strictObject({ ...customerSelection, date: inputDate }).optional(),
  keepOriginalText,
  changes: z.strictObject({
    description: description.optional(),
    descriptionTranslation: translation,
    note: invoiceInput.shape.note,
    noteTranslation: translation,
    footer: invoiceInput.shape.footer,
    footerTranslation: translation,
    dueDate: invoiceInput.shape.dueDate,
    payments: z.array(invoiceInput.shape.payments.unwrap().element.extend({ id: resourceIdSchema.optional() })).min(1)
      .optional().describe("Full schedule. Keep existing payments by ID; omit ID for a new one."),
    rectificativeInvoiceId: resourceIdSchema.optional(),
    serie: z.string().trim().min(1).optional().describe("IVA-OSS correction series"),
    epigraph: invoiceInput.shape.epigraph,
    date: inputDate.optional(),
    customer: z.strictObject(customerSelection).optional(),
    lines: z.array(lineChange).min(1).optional(),
  }).refine((value) => Object.keys(value).length > 0, { error: () => t("prepareExpense.specifyLeastOneChange") }),
});
type Changes = z.output<typeof invoiceUpdateInput>["changes"];

export const invoiceRecordId = z.union([resourceIdSchema, z.int().positive().transform(String)]);
const amount = z.union([unitPrice, z.string().regex(/^-?\d+(?:\.\d{1,2})?$/).transform(Number).pipe(unitPrice)]);
const articleCode = z.unknown().transform((value, ctx) => {
  const code = knownArticleCode("income", value);
  if (code) return code;
  ctx.addIssue({ code: "custom", message: t("income.incomeCategoryNotFoundTukonta") });
  return z.NEVER;
});

const writableLine = z.object({
  concept: z.string().min(1), quantity: z.number(), unit_price: unitPrice, vat_rate: z.number(),
  income_type: articleCode, retention_rate: z.number(), surcharge_rate: z.number(),
});
const storedLine = writableLine.extend({ id: invoiceRecordId });
const payment = z.object({
  id: invoiceRecordId, date, amount, charged: z.boolean(), company_payment_method: z.string().nullish(),
});
export const storedInvoiceDraft = z.object({
  id: invoiceRecordId, issued: z.literal(false), date, description: z.string().refine((value) => Boolean(value.trim())),
  customer: partySummarySchema.extend({ id: invoiceRecordId }),
  invoice_lines: z.array(storedLine).min(1).refine((rows) => new Set(rows.map((line) => line.id)).size === rows.length),
  transactions: z.array(payment).refine((rows) => new Set(rows.map((item) => item.id)).size === rows.length),
  note: z.string().nullish(), footer: z.string().nullish(), epigraph: z.string().nullish(),
  serie: z.string().nullish(), invoice_number: z.union([z.number(), z.string()]).nullish(),
  total_amount: amount,
  rectificative_invoice: rectifiedInvoiceSchema.nullish(),
});

type WritableLine = z.output<typeof writableLine> & { id?: string };
type Draft = z.output<typeof storedInvoiceDraft>;
type Customer = { id: string; name: string; nif?: string; hasSurcharge?: boolean };
export const issuedInvoice = () => t("invoiceUpdate.invoiceAlreadyIssuedUsePrepare");
export const rectificativeCustomerUnchanged = () => t("invoiceUpdate.correctiveInvoiceMustKeepOriginal");
export const incompleteDraft = () => t("invoiceUpdate.tukontaReturnedIncompleteDraftDetails");
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");

const draftStatus = z.object({ id: invoiceRecordId, issued: z.boolean() });
export function parseInvoiceDraft(value: unknown, invoiceId: string) {
  const status = draftStatus.safeParse(value);
  if (!status.success || status.data.id !== invoiceId) return { error: incompleteDraft() };
  if (status.data.issued) return { error: issuedInvoice() };
  const draft = storedInvoiceDraft.safeParse(value);
  return draft.success ? { draft: draft.data } : { error: incompleteDraft() };
}

export function readInvoiceDraft(client: TukontaClient, invoiceId: string, request: RequestContext) {
  return getDocumentDetail(client, "invoice", invoiceId, request, z.unknown(), t("documents.invoiceNotFoundThisTukonta"));
}

const listRecord = draftStatus.extend({
  date, description: z.string().optional(), total_amount: amount,
  customer: z.object({ id: invoiceRecordId }).nullish(),
});
export async function searchInvoiceDrafts(client: TukontaClient, customerId: string, day: string, request: RequestContext) {
  return searchMatchingInvoices(client, customerId, { date: day, issued: false }, request);
}

export const invoiceCustomerLookup = z.strictObject({
  ...customerSelection, date: inputDate.optional(), total: invoiceInput.shape.total,
}).refine(({ date, total }) => date !== undefined || total !== undefined, { error: () => t("invoiceUpdate.provideInvoiceDateOrTotal") });

export async function searchMatchingInvoices(
  client: TukontaClient, customerId: string, criteria: { date?: string; total?: number; issued?: boolean },
  request: RequestContext,
) {
  const { date, total, issued } = criteria;
  const page = await client.listAll("/invoices/", { minDate: date, maxDate: date, order: "asc" },
    { ...request, maxItems: Number.MAX_SAFE_INTEGER }, listRecord);
  if (!page.complete) return;
  const matches = page.items.filter((row) => (!date || row.date === date) &&
    (total === undefined || row.total_amount === total) && (issued === undefined || row.issued === issued));
  if (matches.some((row) => !row.customer?.id)) return;
  return matches.filter((row) => row.customer?.id === customerId)
    .map(({ id, date, description, total_amount }) => ({ id, date, description, total: total_amount }));
}

const percent = (value: number) => formatDecimal(value, "percent");
function lineDescription(line: WritableLine, translated?: string) {
  const quotas = invoiceTotals({ invoice_lines: [line] })?.lines[0];
  return t("invoiceUpdate.vat", {
    value: documentText(line.concept, translated),
    quantity: formatDecimal(line.quantity),
    unit_price: euros.format(line.unit_price),
    vat_rate: percent(line.vat_rate),
    value2: quotas ? lineTaxDescription(line, quotas) : "",
    income_type: articleLabel("income", line.income_type),
  });
}

export function applyLines(draft: Pick<Draft, "invoice_lines">, changes: NonNullable<Changes["lines"]>) {
  const original = draft.invoice_lines;
  const lines: WritableLine[] = [...original];
  const edited = new Set<string>();
  const diff: string[] = [];
  for (const change of changes) {
    if (change.action === "add") {
      const rate = original[0].vat_rate;
      if (change.vatRate === undefined && original.some((line) => line.vat_rate !== rate)) {
        return { error: t("invoiceUpdate.clarifyVatRate", { concept: change.concept }) };
      }
      const article = resolveArticle("income", change.incomeType);
      if ("error" in article) return { error: article.error };
      const added: WritableLine = {
        concept: change.concept, quantity: change.quantity, unit_price: change.unitPrice,
        vat_rate: change.vatRate === undefined ? rate : decimalVatRate(change.vatRate), income_type: article.code,
        retention_rate: decimalVatRate(change.retentionRate), surcharge_rate: decimalVatRate(change.surchargeRate),
      };
      lines.push(added);
      diff.push(t("expenseUpdate.addLine", { conceptTranslation: lineDescription(added, change.conceptTranslation) }));
      continue;
    }
    const selector = change.line;
    const matches = original.filter((line) => "lineId" in selector ? line.id === selector.lineId :
      (selector.unitPrice === undefined || line.unit_price === selector.unitPrice) &&
      (selector.concept === undefined || line.concept.trim().normalize() === selector.concept.normalize()));
    if (matches.length !== 1) {
      const choices = matches.map((line) => `• ${lineDescription(line)} (ID ${quotedRecordText(line.id)})`).join("\n");
      return { error: choices ? t("expenseUpdate.severalLinesMatchChooseOne", { choices }) : t("invoiceUpdate.noMatchingLineSpecifyIts") };
    }
    const before = matches[0];
    if (edited.has(before.id)) return { error: t("expenseUpdate.provideAllChangesSameLine") };
    edited.add(before.id);
    const index = lines.findIndex((line) => line.id === before.id);
    if (change.action === "remove") {
      lines.splice(index, 1);
      diff.push(t("expenseUpdate.removeLineLineDeleted", { before: lineDescription(before) }));
      continue;
    }
    const fields = change.changes;
    const article = resolveArticle("income", fields.incomeType ?? before.income_type);
    if ("error" in article) return { error: article.error };
    const after = {
      ...before, concept: fields.concept ?? before.concept, quantity: fields.quantity ?? before.quantity,
      unit_price: fields.unitPrice ?? before.unit_price,
      vat_rate: fields.vatRate === undefined ? before.vat_rate : decimalVatRate(fields.vatRate), income_type: article.code,
      retention_rate: fields.retentionRate === undefined ? before.retention_rate : decimalVatRate(fields.retentionRate),
      surcharge_rate: fields.surchargeRate === undefined ? before.surcharge_rate : decimalVatRate(fields.surchargeRate),
    };
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      lines[index] = after;
      diff.push(t("expenseUpdate.editLine", {
        before: lineDescription(before),
        conceptTranslation: lineDescription(after, fields.conceptTranslation),
      }));
    }
  }
  return lines.length ? { lines, diff } : { error: t("expenseUpdate.keepLeastOneLineDraft") };
}

function paymentPlan(draft: Draft, newTotal: number) {
  const transactions = draft.transactions;
  const scheduled = transactions.reduce((sum, item) => sum + cents(item.amount), 0);
  if (!transactions.length || scheduled === newTotal) return { transactions };
  const [before] = transactions;
  if (transactions.length === 1 && !before.charged && newTotal > 0 && before.amount > 0 &&
    newTotal !== cents(draft.total_amount)) {
    const after = { ...before, amount: newTotal / 100 };
    return {
      transactions: [after],
      adjustment: { id: after.id, date: after.date, amount: after.amount, charged: false as const },
      text: t("invoiceUpdate.paymentDatedDateAndMethod", {
        date: formatDate(before.date),
        amount: euros.format(before.amount),
        amount2: euros.format(after.amount),
      }),
    };
  }
  return { error: t("invoiceUpdate.paymentScheduleDoesNotMatch") };
}

export function invoiceCustomerSummary(customer: Draft["customer"]): Customer {
  return {
    id: customer.id,
    name: customer.business_name || [customer.name, customer.surname_1, customer.surname_2].filter(Boolean).join(" ")
      || customer.trade_name || t("companies.unnamed"),
    nif: customer.cif ?? undefined,
  };
}

export function customerLabel({ name, nif }: Customer) {
  return quotedRecordText(name) + (nif ? " (NIF: " + quotedRecordText(nif) + ")" : "");
}

export function buildInvoiceUpdate(draft: Draft, changes: Changes, activities: unknown, nextCustomer?: Customer,
  original?: { id: string; serie?: string | null; invoice_number?: string | number | null },
) {
  const items = applyLines(draft, changes.lines ?? []);
  if (!items.lines) return { error: items.error };
  const customer = draft.customer;
  const previousCustomer = invoiceCustomerSummary(customer);
  const next = nextCustomer ?? previousCustomer;
  if (draft.rectificative_invoice) {
    if (!draft.rectificative_invoice.id) return { error: t("invoiceUpdate.couldNotReadLinkOriginal") };
    if (next.id !== customer.id) return { error: rectificativeCustomerUnchanged() };
  }
  const source = original ?? draft.rectificative_invoice;
  const sourceChanged = original !== undefined && original.id !== String(draft.rectificative_invoice?.id);
  const requestedSurcharge = changes.lines?.some((change) => change.action !== "remove" &&
    (change.action === "add" ? change.surchargeRate : change.changes.surchargeRate ?? 0) > 0);
  if (requestedSurcharge || next.id !== customer.id) {
    const surchargeError = surchargeIssue(items.lines, next.hasSurcharge);
    if (surchargeError) return { error: surchargeError };
  }
  const oldActivity = invoiceActivity(activities, draft.date, undefined, draft.epigraph, false);
  const activity = invoiceActivity(activities, changes.date ?? draft.date, changes.epigraph, draft.epigraph,
    changes.date !== undefined || changes.epigraph !== undefined);
  if (activity.error) return { error: activity.error };
  const body = {
    issued: false as const, customer: next.id, date: changes.date ?? draft.date,
    description: changes.description ?? draft.description, invoice_lines: items.lines,
    ...(changes.note !== undefined && { note: changes.note }),
    ...(changes.footer !== undefined && { footer: changes.footer }),
    ...(activity.epigraph && { epigraph: activity.epigraph }),
    ...(source?.id && { rectificative_invoice: String(source.id) }),
  };
  const priorTotal = cents(draft.total_amount);
  const oldTotals = invoiceTotals(draft);
  const nextTotals = invoiceTotals(body);
  if (!oldTotals || !nextTotals || oldTotals.totalCents !== priorTotal) {
    return { error: t("invoiceUpdate.couldNotVerifyInvoiceTotal") };
  }
  const replacement = editInvoiceSchedule(changes, nextTotals.totalCents, draft.transactions);
  if (replacement.error) return { error: replacement.error };
  const changedSchedule = replacement.transactions;
  const replacesPayments = changedSchedule !== undefined;
  const footerChanged = changes.footer !== undefined && changes.footer !== (draft.footer ?? "");
  const activityChanged = body.epigraph !== undefined && body.epigraph !== draft.epigraph;
  const header = [
    t("invoiceUpdate.customer", {
      previousCustomer: customerLabel(previousCustomer),
      value: next.id !== customer.id ? ` → ${customerLabel(next)}` : "",
    }),
    t("expenseUpdate.date", { date: formatDate(draft.date), value: body.date !== draft.date ? ` → ${body.date}` : "" }),
    t("invoiceUpdate.description", {
      value: body.description !== draft.description ? `${quotedRecordText(draft.description)} → ` : "",
      descriptionTranslation: documentText(body.description, changes.descriptionTranslation),
    }),
    ...(changes.note !== undefined && changes.note !== (draft.note ?? "") ?
      [t("expenseUpdate.note", {
        value: draft.note ? quotedRecordText(draft.note) : t("expenseUpdate.empty"),
        value2: changes.note ? documentText(changes.note, changes.noteTranslation) : t("expenseUpdate.empty"),
      })] : []),
    ...(footerChanged ?
      [t("invoiceUpdate.footer", {
        value: draft.footer ? quotedRecordText(draft.footer) : t("expenseUpdate.empty"),
        value2: changes.footer ? documentText(changes.footer, changes.footerTranslation) : t("expenseUpdate.empty"),
      })] : []),
    ...(sourceChanged && draft.rectificative_invoice ? [t("invoiceUpdate.changeOriginal", {
      before: formatDocumentNumber(quotedRecordText(invoiceNumberLabel(draft.rectificative_invoice) ?? String(draft.rectificative_invoice.id))),
      after: formatDocumentNumber(quotedRecordText(invoiceNumberLabel(original) ?? original.id)),
    })] : []),
    ...(activity.label ? [t("invoiceUpdate.activity", {
      value: activityChanged ? `${oldActivity.label ?? t("invoiceUpdate.unspecified")} → ` : "",
      label: activity.label,
    })] : []),
  ];
  if (!items.diff.length && body.customer === customer.id && body.date === draft.date && body.description === draft.description &&
      (changes.note === undefined || changes.note === (draft.note ?? "")) && !footerChanged && !activityChanged && !replacesPayments && !sourceChanged) {
    return { error: t("invoiceUpdate.draftAlreadyHasTheseDetails") };
  }
  const payments = changedSchedule
    ? { transactions: replacement.expected, adjustment: undefined,
      text: t("invoiceUpdate.payment", {
        value: paymentScheduleText(draft.transactions) || t("invoiceUpdate.noSchedule"),
        changedSchedule: paymentScheduleText(changedSchedule),
      }) }
    : paymentPlan(draft, nextTotals.totalCents);
  if ("error" in payments && payments.error) return { error: payments.error };
  const expected = {
    ...draft, ...(sourceChanged && { rectificative_invoice: original }),
    date: body.date, description: body.description, note: changes.note ?? draft.note, customer: { id: body.customer },
    footer: changes.footer ?? draft.footer, epigraph: body.epigraph ?? draft.epigraph,
    invoice_lines: body.invoice_lines, transactions: payments.transactions ?? [], total_amount: nextTotals.totalCents / 100,
  };
  const card = [
    t("invoiceUpdate.editInvoiceDraft"), ...header, ...items.diff,
    ...([...draft.invoice_lines, ...items.lines].some((line) => line.retention_rate || line.surcharge_rate) ?
      [t("common.surchargeChange", {
        before: euros.format(oldTotals.surchargeCents / 100), after: euros.format(nextTotals.surchargeCents / 100),
      }),
        t("expenseUpdate.irpfWithholdingChange", {
          value: euros.format(oldTotals.retentionCents / 100),
          value2: euros.format(nextTotals.retentionCents / 100),
        }),
        t("invoiceUpdate.totalDue", { total_amount: euros.format(draft.total_amount), total_amount2: euros.format(expected.total_amount) })]
      : [t("expenseUpdate.total", { total_amount: euros.format(draft.total_amount), total_amount2: euros.format(expected.total_amount) })]),
    ...(payments.text ? [payments.text] : []), ...(replacement.warnings ?? []),
    ...invoiceWarnings(items.lines, next.hasSurcharge, expected.footer),
  ].join("\n");
  return {
    card, body: { ...body, ...(changedSchedule ? { transactions: changedSchedule }
      : payments.adjustment && { transactions: [payments.adjustment] }) },
    expected, replacesPayments, originalPaymentIds: replacement.originalIds, sourceChanged,
    changesPaidStatus: replacement.changesPaidStatus,
    adjustsPayment: !!payments.adjustment, beforeCents: priorTotal, afterCents: nextTotals.totalCents,
  };
}

export function invoiceStateFingerprint(
  draft: Omit<Draft, "invoice_lines" | "customer" | "transactions"> & {
    invoice_lines: WritableLine[]; customer: { id: string }; transactions: (Omit<Draft["transactions"][number], "id"> & { id?: string })[];
  },
  { originalLineIds, replacesPayments, originalPaymentIds, sourceChanged = false }: {
    originalLineIds: string[]; replacesPayments?: boolean; originalPaymentIds?: string[]; sourceChanged?: boolean;
  },
) {
  const ids = new Set(originalLineIds);
  const { customer, invoice_lines, transactions, ...fields } = draft;
  const { footer, note, epigraph, ...base } = fields;
  return hash(JSON.stringify({
    ...(replacesPayments === undefined ? fields : { ...base, footer: footer || "", note: note || "", epigraph: epigraph || "" }),
    ...(sourceChanged && { rectificative_invoice: String(draft.rectificative_invoice?.id) }),
    customer: customer.id,
    invoice_lines: invoice_lines.map(({ id, ...line }) => ({ ...line, id: id && ids.has(id) ? id : null })),
    transactions: originalPaymentIds ? invoiceScheduleKey(transactions, originalPaymentIds) : replacesPayments
      ? transactions.map(({ date, amount, charged }) => JSON.stringify([date, amount, charged])).sort()
      : [...transactions].sort((a, b) => (a.id ?? "").localeCompare(b.id ?? "")),
  }));
}
