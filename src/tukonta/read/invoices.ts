import { quotedRecordText } from "../../write/document-language.js";
import { t, formatDate, formatDocumentNumber } from "../../i18n/index.js";
import { z } from "zod";
import type { RequestContext, TukontaClient } from "../client.js";
import {
  getDocumentDetail, lineAmounts, lineArticlesSchema, listArticles, listDocumentPages, optionalMoney,
  type DocumentListOptions,
} from "./documents.js";
import { optionalText } from "./parties.js";
import {
  paymentStatus, paymentTransactionsSchema, salesDetailFields, salesDocumentFields,
} from "./sales-documents.js";

const invoiceNumber = z.union([z.number(), z.string()]).nullish();
export const rectifiedInvoiceSchema = z.looseObject({
  id: z.union([z.string().min(1), z.int().positive()]).optional(),
  invoice_number: invoiceNumber,
  serie: optionalText,
  invoice_serie: optionalText,
  date: z.iso.date().nullish(),
  total_tax_base: optionalMoney,
  total_vat_quota: optionalMoney,
  total_surcharge_quota: optionalMoney,
  total_retention_quota: optionalMoney,
  total_amount: optionalMoney,
});

function invoiceSeries({ serie, invoice_serie }: { serie?: string | null; invoice_serie?: string | null }) {
  return serie?.trim() || invoice_serie?.trim();
}

export function invoiceNumberLabel(invoice: { invoice_number?: string | number | null; serie?: string | null; invoice_serie?: string | null }) {
  const number = String(invoice.invoice_number ?? "").trim();
  const serie = invoiceSeries(invoice);
  return number && !/^0+$/.test(number) ? (serie ? `${serie}-${number}` : number) : undefined;
}

export function rectificativeSummary(invoice: z.output<typeof rectifiedInvoiceSchema>) {
  const number = invoiceNumberLabel(invoice);
  return t("invoices.correctsInvoice", {
    value: number ? ` ${formatDocumentNumber(quotedRecordText(number))}` : "",
    value2: invoice.date ? t("invoices.dated", { date: formatDate(invoice.date) }) : "",
  });
}

const invoiceFields = {
  invoice_number: invoiceNumber,
  serie: optionalText,
  issued: z.boolean().nullish(),
  ticketbai_status: optionalText,
};

export const ticketbaiStatus = z.enum(["accepted", "pending", "not_sent"]);

export function ticketbaiSummary(status: string | null | undefined): string | undefined {
  switch (status) {
    case "accepted": return t("invoices.haciendaStatusInvoiceAccepted");
    case "pending": return t("invoices.haciendaStatusInvoiceAwaitingConfirmation");
    case "not_sent": return t("invoices.haciendaStatusInvoiceNotSent");
  }
}

const invoiceListFields = z.object({
  ...salesDocumentFields, ...invoiceFields,
  rectificative_invoice: z.object(rectifiedInvoiceSchema.shape).transform(({ invoice_serie, ...invoice }) => ({
    ...invoice, serie: invoiceSeries({ serie: invoice.serie, invoice_serie }) ?? invoice.serie,
  })).nullish(),
});
const invoiceSourceSchema = invoiceListFields.extend({
  transactions: paymentTransactionsSchema, invoice_lines: lineArticlesSchema,
}).transform(({ transactions, invoice_lines, ...invoice }) => ({
  ...invoice, payment_status: paymentStatus(transactions, invoice.total_amount, "invoice"), ...listArticles("income", invoice_lines),
}));

const invoiceDetailsSchema = z.looseObject({
  ...salesDetailFields,
  ...invoiceFields,
  invoice_lines: z.array(z.looseObject({ ...lineAmounts, unit_price: optionalMoney })).nullish(),
  rectificative_invoice: rectifiedInvoiceSchema.nullish(),
});

export function listInvoices(client: TukontaClient, options: DocumentListOptions, context: RequestContext) {
  return listDocumentPages(client, "invoice", options, context, invoiceSourceSchema);
}

export function getInvoice(client: TukontaClient, id: string, context: RequestContext) {
  return getDocumentDetail(client, "invoice", id, context, invoiceDetailsSchema, t("documents.invoiceNotFoundThisTukonta"));
}
