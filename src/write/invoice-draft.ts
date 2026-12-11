import { t, formatDate, formatDecimal } from "../i18n/index.js";
import { inputDate } from "../tukonta/input-date.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { getCustomer } from "../tukonta/read/customers.js";
import { documentFields } from "../tukonta/read/documents.js";
import { normalizeNif } from "../tukonta/read/parties.js";
import { articleLabel, knownArticleCode } from "../tukonta/articles.js";
import { resourceIdSchema, TukontaError, type RequestContext, type TukontaClient } from "../tukonta/client.js";
import { quotedRecordText, documentText, keepOriginalText, translation } from "./document-language.js";
import { invoiceWarnings, lineTaxDescription, paymentScheduleText } from "./invoice-fields.js";
import { cents, euros, multiplyCents } from "./money.js";
import { createdPartySchema, searchExactNif } from "./party.js";

const dateInMadrid = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Madrid", dateStyle: "short" });
export const todayInMadrid = () => dateInMadrid.format(new Date());
const text = z.string().trim().min(1).refine((value) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const money = z.number().refine((value) => Number.isSafeInteger(cents(value)) && cents(value) / 100 === value,
  { error: () => t("expense.enterAmountEurosCent") });
const taxRate = z.number().min(0).max(100);
export { euros } from "./money.js";

export const invoiceInput = z.strictObject({
  customerId: resourceIdSchema.optional(),
  customerNif: text.optional(),
  description: text,
  descriptionTranslation: translation,
  date: inputDate.optional(),
  lines: z.array(z.strictObject({
    concept: text,
    conceptTranslation: translation,
    quantity: z.number().positive().default(1),
    unitPrice: money,
    vatRate: z.number().min(0).max(100),
    retentionRate: taxRate.default(0).describe("IRPF, %"),
    surchargeRate: taxRate.default(0).describe("Equivalence surcharge, %"),
    incomeType: text.default("service").describe("Category"),
  }, { error: () => t("invoiceDraft.checkInvoiceLineFieldsAnd") })).min(1),
  total: money.describe("Amount due").optional(),
  note: z.string().trim().optional(),
  noteTranslation: translation,
  footer: z.string().trim().optional().describe("Invoice footer"),
  footerTranslation: translation,
  dueDate: inputDate.optional().describe("Due date for full amount"),
  payments: z.array(z.strictObject({
    date: inputDate, amount: money, charged: z.boolean().optional(),
  })).min(1).optional(),
  epigraph: text.optional().describe("IAE activity code"),
  keepOriginalText,
  allowDuplicate: z.boolean().default(false).describe("Allow a duplicate only if requested"),
});
type InvoiceInput = z.output<typeof invoiceInput>;
export type InvoiceDocument = { customerId: string; date: string; totalCents: number; linesFingerprint: string };
type CustomerSelection = Pick<InvoiceInput, "customerId" | "customerNif">;
type Customer = { id: string; name: string; nif?: string; hasSurcharge?: boolean };

const noCustomer = () => t("invoiceDraft.customerNotFoundAddCustomer");
export async function resolveInvoiceCustomer(input: CustomerSelection, client: TukontaClient, request: RequestContext) {
  const nif = normalizeNif(input.customerNif ?? "");
  if (Boolean(input.customerId) === Boolean(input.customerNif) || (input.customerNif && !nif)) {
    return { error: t("invoiceDraft.provideIdOrNifOne") } as const;
  }
  let id = input.customerId;
  if (!id) {
    const matches = await searchExactNif(client, nif, request, ["customer"]);
    if (!matches) return { error: t("invoiceDraft.couldNotCheckEntireCustomer") } as const;
    if (!matches.length) return { error: noCustomer() } as const;
    if (matches.length > 1) return { error: t("invoiceDraft.severalCustomersShareThisNif") } as const;
    id = matches[0].id;
  }
  const customer = await getCustomer(client, id, request).catch((error: unknown) => {
    if (error instanceof TukontaError && error.code === "not_found") return undefined;
    throw error;
  });
  if (!customer) return { error: noCustomer() } as const;
  if (customer.id !== id || (nif && nif !== normalizeNif(customer.cif ?? ""))) {
    return { error: t("invoiceDraft.customerDetailsChangedCheckCustomer") } as const;
  }
  const name = customer.business_name || [customer.name, customer.surname_1, customer.surname_2].filter(Boolean).join(" ")
    || customer.trade_name || t("companies.unnamed");
  return { customer: { id, name, nif: customer.cif || undefined, hasSurcharge: customer.has_surcharge ?? undefined } satisfies Customer } as const;
}

export function decimalVatRate(percent: number): number {
  const [mantissa, exponent = "0"] = String(percent).split("e");
  return Number(`${mantissa}e${Number(exponent) - 2}`);
}

export function invoiceBody(input: InvoiceInput, customerId: string) {
  return {
    customer: customerId,
    description: input.description,
    date: input.date ?? todayInMadrid(),
    issued: false as const,
    invoice_lines: input.lines.map(({ concept, quantity, unitPrice, vatRate, incomeType, retentionRate, surchargeRate }) => ({
      concept, quantity, unit_price: unitPrice, vat_rate: decimalVatRate(vatRate), income_type: incomeType,
      ...(retentionRate > 0 && { retention_rate: decimalVatRate(retentionRate) }),
      ...(surchargeRate > 0 && { surcharge_rate: decimalVatRate(surchargeRate) }),
    })),
    ...(input.note && { note: input.note }),
    ...(input.footer && { footer: input.footer }),
  };
}

type TaxableLine = {
  quantity: number; unit_price: number; vat_rate: number; retention_rate?: number; surcharge_rate?: number;
};

export function invoiceTotals({ invoice_lines: lines }: { invoice_lines: TaxableLine[] }) {
  let baseCents = 0;
  let vatCents = 0;
  let retentionCents = 0;
  let surchargeCents = 0;
  let absoluteCents = 0;
  const lineTotals = [];
  for (const { quantity, unit_price, vat_rate, retention_rate = 0, surcharge_rate = 0 } of lines) {
    const base = multiplyCents(cents(unit_price) * Math.sign(quantity), Math.abs(quantity));
    if (!Number.isSafeInteger(base)) return;
    const vat = multiplyCents(base, vat_rate);
    const retention = multiplyCents(base, retention_rate);
    const surcharge = multiplyCents(base, surcharge_rate);
    absoluteCents += Math.abs(base) + Math.abs(vat) + Math.abs(retention) + Math.abs(surcharge);
    if (!Number.isSafeInteger(absoluteCents)) return;
    baseCents += base;
    vatCents += vat;
    retentionCents += retention;
    surchargeCents += surcharge;
    lineTotals.push({ baseCents: base, vatCents: vat, retentionCents: retention, surchargeCents: surcharge });
  }
  return { baseCents, vatCents, retentionCents, surchargeCents, lines: lineTotals,
    totalCents: baseCents + vatCents + surchargeCents - retentionCents };
}

const invoiceLineRecord = z.object({
  concept: z.string(), quantity: z.number(), unit_price: z.number(), vat_rate: z.number(),
  retention_rate: z.number().nullish(), surcharge_rate: z.number().nullish(),
  income_type: z.string().transform((value, ctx) => {
    const code = knownArticleCode("income", value);
    if (code) return code;
    ctx.addIssue({ code: "custom", message: t("invoiceDraft.categoryNotFoundTukontaCatalog") });
    return z.NEVER;
  }),
});
const lineRecords = z.array(invoiceLineRecord).min(1);
type InvoiceLine = z.output<typeof invoiceLineRecord>;

export function invoiceLinesFingerprint(lines: InvoiceLine[]): string {
  const rows = lines.map(({ concept, quantity, unit_price, vat_rate, income_type, retention_rate, surcharge_rate }) =>
    JSON.stringify([concept.trim().normalize(), quantity, cents(unit_price), vat_rate, income_type,
      ...(retention_rate || surcharge_rate ? [retention_rate ?? 0, surcharge_rate ?? 0] : [])])).sort();
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

const idSchema = createdPartySchema.shape.id.pipe(resourceIdSchema);
export const createInvoiceResponse = z.object({
  id: idSchema.optional().catch(undefined),
  issued: z.unknown().optional(),
}).transform(({ id, issued }) => ({ id, isDraft: issued === false }));

const recoveredInvoiceContent = z.object({
  description: z.string(), note: z.string().nullish(), footer: z.string().nullish(),
  invoice_lines: lineRecords,
  transactions: z.array(z.object({ date: documentFields.date, amount: documentFields.total_amount, charged: z.boolean() })),
});

export function invoiceDraftContentFingerprint(content: z.input<typeof recoveredInvoiceContent>) {
  const { description, note, footer, invoice_lines, transactions } = recoveredInvoiceContent.parse(content);
  const payments = transactions.map(({ date, amount, charged }) => JSON.stringify([date, cents(amount), charged])).sort();
  return createHash("sha256").update(JSON.stringify([
    description, note ?? "", footer ?? "", invoiceLinesFingerprint(invoice_lines), payments,
  ])).digest("hex");
}

const invoiceRecord = z.object({
  id: idSchema,
  date: documentFields.date,
  total_amount: documentFields.total_amount,
  customer: z.object({ id: idSchema.nullish() }).nullish(),
  issued: z.boolean(),
  invoice_lines: z.unknown().optional(),
});
type InvoiceRecord = z.output<typeof invoiceRecord>;

function matchingCustomer(record: InvoiceRecord, document: InvoiceDocument): boolean | undefined {
  if (record.date !== document.date || cents(record.total_amount) !== document.totalCents) return false;
  if (record.customer?.id) return record.customer.id === document.customerId;
}

export async function findInvoiceCandidates(client: TukontaClient, document: InvoiceDocument, request: RequestContext) {
  const page = await client.listAll("/invoices/", { minDate: document.date, maxDate: document.date, order: "asc" },
    { ...request, maxItems: Number.MAX_SAFE_INTEGER }, invoiceRecord);
  if (!page.complete) return;
  const candidates: InvoiceRecord[] = [];
  for (const record of page.items) {
    const matches = matchingCustomer(record, document);
    if (matches === undefined) return;
    if (matches) candidates.push(record);
  }
  return candidates;
}

export async function matchInvoiceLines(
  client: TukontaClient, candidates: InvoiceRecord[], document: InvoiceDocument, request: RequestContext,
) {
  const duplicates: string[] = [];
  for (const record of candidates) {
    let lines = lineRecords.safeParse(record.invoice_lines);
    if (!lines.success || lines.data.some((line) => line.retention_rate == null || line.surcharge_rate == null)) {
      const detail = await client.get(`/invoices/${encodeURIComponent(record.id)}`, {}, request, invoiceRecord).catch(() => undefined);
      if (detail?.id !== record.id || matchingCustomer(detail, document) !== true) return;
      lines = lineRecords.safeParse(detail.invoice_lines);
    }
    if (!lines.success) return;
    if (invoiceLinesFingerprint(lines.data) === document.linesFingerprint) duplicates.push(record.id);
  }
  return duplicates.sort();
}

export async function readInvoiceDraftContent(client: TukontaClient, id: string, document: InvoiceDocument, request: RequestContext) {
  const record = await client.get(`/invoices/${encodeURIComponent(id)}`, {}, request,
    invoiceRecord.extend({ ...recoveredInvoiceContent.shape, epigraph: z.string().nullish() })).catch(() => undefined);
  if (record?.id === id && !record.issued && matchingCustomer(record, document) === true) {
    return { content: invoiceDraftContentFingerprint(record), epigraph: record.epigraph };
  }
}

export async function findInvoiceDuplicates(client: TukontaClient, document: InvoiceDocument, request: RequestContext) {
  const candidates = await findInvoiceCandidates(client, document, request);
  if (!candidates) return;
  const duplicates = await matchInvoiceLines(client, candidates, document, request);
  if (!duplicates) return;
  return { duplicates, draftDuplicates: candidates.filter(({ id, issued }) => !issued && duplicates.includes(id)).map(({ id }) => id) };
}

function format(cents: number) { return euros.format(cents / 100); }

export type InvoiceDraftBody = ReturnType<typeof invoiceBody> & {
  transactions?: { date: string; amount: number; charged: boolean }[];
  epigraph?: string;
};

export function invoiceCard(
  input: InvoiceInput, body: InvoiceDraftBody, customer: Customer,
  totals: NonNullable<ReturnType<typeof invoiceTotals>>, duplicates: string[] = [], activity?: string,
): string {
  const hasTaxAdjustments = body.invoice_lines.some((line) => line.retention_rate || line.surcharge_rate);
  const taxTotals = hasTaxAdjustments
    ? t("invoiceDraft.recargoIrpfWithholdingTotalDue", {
      surchargeCents: format(totals.surchargeCents),
      retentionCents: format(totals.retentionCents),
    })
    : t("invoiceDraft.total");
  return [
    t("invoiceDraft.invoiceDraftDated", {
      date: formatDate(body.date),
      descriptionTranslation: documentText(input.description, input.descriptionTranslation),
    }),
    t("invoiceDraft.customerNif", { name: quotedRecordText(customer.name), value: customer.nif ? quotedRecordText(customer.nif) : t("companies.unspecified") }),
    ...input.lines.map((line, index) =>
      t("invoiceDraft.vat", {
        conceptTranslation: documentText(line.concept, line.conceptTranslation),
        quantity: formatDecimal(line.quantity),
        unitPrice: euros.format(line.unitPrice),
        vatRate: formatDecimal(line.vatRate),
        value: lineTaxDescription(body.invoice_lines[index], totals.lines[index]),
        incomeType: articleLabel("income", line.incomeType),
      })),
    t("invoiceDraft.baseVat", {
      baseCents: format(totals.baseCents),
      vatCents: format(totals.vatCents),
      taxTotals,
      totalCents: format(totals.totalCents),
    }),
    ...(input.note ? [t("invoiceDraft.note", { noteTranslation: documentText(input.note, input.noteTranslation) })] : []),
    ...(body.footer ? [t("invoiceDraft.invoiceFooter", { footerTranslation: documentText(body.footer, input.footerTranslation) })] : []),
    ...(body.transactions ? [t("invoiceDraft.payment", { transactions: paymentScheduleText(body.transactions) })] : []),
    ...(activity ? [t("invoiceDraft.activity", { activity })] : []),
    ...invoiceWarnings(body.invoice_lines, customer.hasSurcharge, body.footer),
    t("invoiceDraft.thisSavesDraftWithoutIssuing"),
    ...(duplicates.length ? [t("invoiceDraft.matchingDraftOrInvoiceAlready", { value: duplicates.map(quotedRecordText).join(", ") })] : []),
  ].join("\n");
}
