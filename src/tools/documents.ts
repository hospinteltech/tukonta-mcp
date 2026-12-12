import { quotedRecordText } from "../write/document-language.js";
import { t, formatNumber, formatDate } from "../i18n/index.js";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { documentKindSchema, documentListInputSchema } from "../tukonta/read/documents.js";
import { getExpense, listExpenses } from "../tukonta/read/expenses.js";
import { getIncome, listIncomes } from "../tukonta/read/incomes.js";
import { getInvoice, invoiceNumberLabel, listInvoices, rectificativeSummary, ticketbaiSummary } from "../tukonta/read/invoices.js";
import { getInvoicePdf, pdfErrorMessages } from "../tukonta/read/invoice-pdf.js";
import { articleLabel, articleLabels } from "../tukonta/articles.js";
import { resourceIdSchema, TukontaClient } from "../tukonta/client.js";
import { duaLabel } from "../write/customs-vat.js";
import { euros } from "../write/invoice-draft.js";
import { invoicePaymentBalance } from "../write/invoice-payment.js";
import { errorFields, hideApiKeys, type createCompanyScope, readOnlyAnnotations, toolResult } from "./context.js";
import { listIntegritySummary, listToolResult, sizeLimitSummary } from "./list-result.js";

const profileSchema = z.string().optional();
const documents = {
  expense: { list: listExpenses, get plural() { return t("documents.expenses"); } },
  invoice: { list: listInvoices, get plural() { return t("documents.invoices"); } },
  income: { list: listIncomes, get plural() { return t("documents.income"); } },
};
const pdfMessages = {
  get ready() { return t("documents.invoicePdfSavedLocally"); },
  get ticketbai_pending() { return t("documents.haciendaHasYetConfirmInvoice"); },
  get pdf_not_ready() { return t("documents.invoiceFoundPdfStillBeing"); },
  get not_found() { return t("documents.invoiceNotFoundThisTukonta"); },
};

export function registerDocumentTools(server: StaticToolServer, { withCompany }: ReturnType<typeof createCompanyScope>): void {
  server.addTool("list_documents", {
    title: "List documents",
    description: "Invoices, expenses and income. Supply both from and to, or omit both dates.",
    annotations: readOnlyAnnotations,
    inputSchema: documentListInputSchema,
  }, ({ kind, profile: name, ...options }, { mcpReq: { signal } }) => withCompany(name, signal, async ({ profile, request, context, company }) => {
    const { list, plural } = documents[kind];
    const { unparsed, error, ...page } = await list(new TukontaClient(profile), options, request);
    if (error && !page.items.length && !unparsed.length) throw error;
    return listToolResult({
      context, ...page, ...(error && { error: errorFields(error) }), unparsed: unparsed.map(({ id, reason }) => ({ ...(id !== undefined && { id }), reason })),
    }, options.offset ?? 0, (result) => {
      const sizeLimited = result.stopReason === "size";
      const { from, to } = result.query;
      const summary = [
        t("documents.retrieved", {
          plural,
          value: from && to ? t("documents.message", { from: formatDate(from), to: formatDate(to) }) : "",
          returned: formatNumber(result.returned),
          value2: result.total ?? t("documents.unknownTotal"),
        }),
        result.complete ? t("documents.retrievalComplete") : t("documents.partialResult"),
        listIntegritySummary(result.stopReason) ?? (sizeLimited ? sizeLimitSummary(result.nextOffset!)
          : options.all === false && !result.error ? t("documents.returnedOnePage") : t("documents.stopped", { stopReason: result.stopReason })),
      ];
      if (options.epigraph && Array.isArray(company.activities) && company.activities.length === 1) {
        summary.push(t("documents.thisCompanyHasOneActivity"));
      }
      if (result.unparsed.length > 0) {
        summary.push(t("documents.unparsedRecords", { value: result.unparsed.length }));
        for (const reason of new Set(result.unparsed.map((row) => row.reason))) {
          summary.push(t(reason === "unsafe_record" ? "client.recordDidNotPassSafety" : "client.recordDoesNotMatchTukonta"));
        }
      }
      const codes = new Set(result.items.flatMap((item) => item.articles ?? []));
      const labels = new Set([...codes].map((code) => articleLabel(kind === "expense" ? "expense" : "income", code)));
      for (const label of labels) summary.push(label);
      if (error) summary.push(error.message);
      if (result.retryAfterSec !== undefined) summary.push(t("documents.retryS", { retryAfterSec: formatNumber(result.retryAfterSec) }));
      if (!sizeLimited && result.nextOffset !== null) {
        summary.push(t("documents.continueOffsetAndSameQuery", { nextOffset: result.nextOffset }));
      }
      return summary.join(" ");
    }, unparsed.map(({ offset }) => offset));
  }));

  server.addTool("get_document", {
    title: "Get document details",
    description: "Find an invoice, expense or income record by ID. Expense attachment status is unavailable.",
    annotations: readOnlyAnnotations,
    inputSchema: z.strictObject({ kind: documentKindSchema, id: resourceIdSchema, profile: profileSchema }),
  }, ({ kind, profile: name, id }, { mcpReq: { signal } }) => withCompany(name, signal, async ({ profile, request, context }) => {
    const client = new TukontaClient(profile);
    if (kind === "invoice") {
      const document = await getInvoice(client, id, request);
      const label = invoiceNumberLabel({ invoice_number: document.invoice_number }) ?? document.id;
      const serie = document.serie?.trim();
      const title = document.issued === false ? t("documents.invoiceDraft") : t("documents.invoice", {
        label: quotedRecordText(label),
        value: serie ? t("documents.serie", { serie: quotedRecordText(serie) }) : "",
      });
      const summary = [t("documents.dated", { title, date: formatDate(document.date) }),
        ...articleLabels("income", document.invoice_lines)];
      if (document.rectificative_invoice) summary.push(`${t("documents.correctiveInvoice")} ${rectificativeSummary(document.rectificative_invoice)}`);
      const hacienda = document.issued ? ticketbaiSummary(document.ticketbai_status) : undefined;
      if (hacienda) summary.push(hacienda);
      const payment = document.issued ? invoicePaymentBalance(document.total_amount, document.transactions) : undefined;
      if (payment) {
        summary.push(t("documents.paidRemaining", {
          value: euros.format(payment.paidCents / 100),
          value2: euros.format(payment.remainingCents / 100),
        }));
      }
      return toolResult(summary.join("\n"), { context, document, ...(payment && { payment }) });
    }
    if (kind === "income") {
      const document = await getIncome(client, id, request);
      const number = document.document_number?.trim();
      const summary = [t("documents.incomeDated", { id: number ? quotedRecordText(number) : quotedRecordText(String(document.id)), date: formatDate(document.date) }),
        ...articleLabels("income", document.invoice_lines)];
      return toolResult(summary.join("\n"), { context, document });
    }
    const document = await getExpense(client, id, request);
    const number = document.expense_number?.trim();
    const summary = [t("documents.expenseDated", { id: number ? quotedRecordText(number) : quotedRecordText(String(document.id)), date: formatDate(document.date) }),
      ...articleLabels("expense", document.expense_lines)];
    for (const line of document.expense_lines ?? []) {
      if (line.customs_vat && line.amount != null && line.vat_quota != null) {
        summary.push(`${duaLabel(line, line.amount, line.vat_quota)}.`);
      }
    }
    return toolResult(summary.join("\n"), { context, document });
  }));

  server.addTool("get_invoice_pdf", {
    title: "Download an invoice PDF",
    description: "Save the invoice PDF and return a link.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: z.strictObject({ id: z.string().min(1), profile: profileSchema }),
  }, ({ id, profile: name }, { mcpReq: { signal } }) => withCompany(name, signal, async ({ profile, request, context }) => {
    const result = await getInvoicePdf(profile, id, request);
    const summary = [result.state === "unknown_error" ? pdfErrorMessages[result.reason] : pdfMessages[result.state]];
    if (result.state === "unknown_error" && result.retryAfterSec !== undefined) {
      summary.push(t("documents.retryS", { retryAfterSec: formatNumber(result.retryAfterSec) }));
    }
    const reply = toolResult(summary.join(" "), {
      context,
      id: id.includes(profile.apiKey) ? null : id,
      ...result,
      ...(result.state === "unknown_error" && { error: {
        code: result.reason, ...(result.httpStatus !== undefined && { status: result.httpStatus }),
        ...(result.retryAfterSec !== undefined && { retryAfterSec: result.retryAfterSec }),
      } }),
    });
    if (result.state === "ready" && hideApiKeys(result.path) === result.path) {
      reply.content.push({
        type: "resource_link", uri: pathToFileURL(result.path).href,
        name: basename(result.path), mimeType: result.mime,
      });
    }
    return result.state === "unknown_error" ? { ...reply, isError: true } : reply;
  }));
}
