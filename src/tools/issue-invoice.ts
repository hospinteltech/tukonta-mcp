import { quotedRecordText } from "../write/document-language.js";
import { t, formatDocumentNumber } from "../i18n/index.js";
import { newCardRateLimit, type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { ticketbaiSummary } from "../tukonta/read/invoices.js";
import { euros, resolveInvoiceCustomer } from "../write/invoice-draft.js";
import {
  describeIssueConflict, expectedIssue, inspectInvoiceForIssue, invoiceAlreadyIssued, isOssSeries, issueDraftChanged,
  issueInvoiceInput, readDraftForIssue, readIssuedInvoice, selectInvoiceSeries, unchangedIssueDraft, verifyIssuedInvoice,
} from "../write/invoice-issue.js";
import { readInvoiceDraft, searchMatchingInvoices } from "../write/invoice-update.js";
import { readOnlyAnnotations, type CompanyContext } from "./context.js";
import { confirmedBy, openConfirmationApp, writeResult } from "./write-confirmation.js";

type Issued = NonNullable<ReturnType<typeof readIssuedInvoice>>;
type IssueOutcome = { invoiceId: string; operationId: string; confirmation: WriteCall["confirmation"] };

function confirmedIssue(
  event: IssueOutcome, issued: Issued, context: CompanyContext, reconciledByRead?: true,
) {
  const heading = t("issueInvoice.invoiceIssued", {
    number: formatDocumentNumber(quotedRecordText(issued.number)),
    value: reconciledByRead ? t("issueInvoice.verifiedReadingBack") : "",
  });
  const status = ticketbaiSummary(issued.ticketbaiStatus);
  const hacienda = issued.ticketbaiStatus === "pending"
    ? t("issueInvoice.awaitingHaciendaConfirmationCheckAgain", { number: formatDocumentNumber(quotedRecordText(issued.number)) })
    : `.${status ? ` ${status}` : ""}`;
  return writeResult(`${heading}${hacienda} ${confirmedBy(event)}`, context, {
    status: "issued", id: event.invoiceId, operationId: event.operationId, confirmation: event.confirmation,
    ...issued, reconciledByRead: Boolean(reconciledByRead),
  });
}

async function reconcile(call: WriteCall, entry: PendingOperation, ticketbaiPending = false): Promise<Reconciliation> {
  const { targetId, operationId } = entry;
  const expected = expectedIssue(entry.evidence);
  if (!targetId || !expected) return { state: "unknown" };
  const value = await readInvoiceDraft(call.client, targetId, call.request);
  const { issued } = verifyIssuedInvoice(value, targetId, expected);
  if (issued) return { state: "done", reply: confirmedIssue({ invoiceId: targetId, operationId,
    confirmation: call.confirmation }, { ...issued, ticketbaiStatus: issued.ticketbaiStatus ?? (ticketbaiPending ? "pending" : undefined) },
    call.context, true) };
  return { state: !entry.acknowledged && unchangedIssueDraft(value, targetId, expected) ? "not_found" : "unknown" };
}

export function registerIssueInvoice(
  server: StaticToolServer, pipeline: OperationPipeline,
): void {
  server.addTool("prepare_issue_invoice", {
    title: "Prepare invoice issuance",
    description: "Issue an invoice draft. Ask which series to use if several are available. Production requires a dialog.",
    annotations: readOnlyAnnotations,
    inputSchema: issueInvoiceInput,
  }, (input, extra) => pipeline.prepare(input.profile, extra, async (call) => {
    const { profile, request, company, result, client } = call;
    client.checkWriteData(input);
    const reject = (message: string, fields = {}) => result(message, { status: "rejected", ...fields }, true);
    const { lookup } = input;
    if (Boolean(input.invoiceId) === Boolean(lookup)) return reject(t("issueInvoice.provideInvoiceIdOrDetails"));
    let invoiceId = input.invoiceId;
    let lookupCustomerId: string | undefined;
    if (lookup) {
      const selection = await resolveInvoiceCustomer(lookup, client, request);
      if (!selection.customer) return reject(selection.error);
      lookupCustomerId = selection.customer.id;
      const candidates = await searchMatchingInvoices(client, lookupCustomerId, { ...lookup, issued: false }, request);
      if (!candidates) return reject(t("issueInvoice.couldNotCheckAllDrafts"));
      if (!candidates.length) return reject(t("issueInvoice.noMatchingInvoiceDraftFound"));
      if (candidates.length > 1) {
        const choices = candidates.map(({ id, date, description, total }) =>
          `• ${date} · ${euros.format(total)}${description ? ` · ${quotedRecordText(description)}` : ""} (ID ${quotedRecordText(id)})`).join("\n");
        return result(t("issueInvoice.severalDraftsMatchChooseCorrect", { choices }), { status: "choose_document", candidates });
      }
      invoiceId = candidates[0].id;
    }
    if (!invoiceId) return reject(t("issueInvoice.provideInvoiceIdOrDetails"));
    const target = { tool: "issue_invoice", key: businessKey("issue_invoice", invoiceId), targetId: invoiceId,
      document: t("invoiceCorrections.invoiceId", { invoiceId: quotedRecordText(String(invoiceId)) }),
      reconcile: (call: WriteCall, entry: PendingOperation) => reconcile(call, entry) } as const;
    const pending = await pipeline.checkPending(call, target);
    if (pending) return pending;
    const { draft, original, error: draftError } = await readDraftForIssue(client, invoiceId, request);
    if (!draft) return reject(draftError);
    if (lookup && (draft.customer.id !== lookupCustomerId || (lookup.date !== undefined && draft.date !== lookup.date) ||
      (lookup.total !== undefined && draft.total_amount !== lookup.total))) return reject(issueDraftChanged());

    const selection = selectInvoiceSeries(company.series, input.serie, isOssSeries(original?.serie));
    if (selection.error !== undefined) return reject(selection.error, { series: selection.series });
    if (!selection.serie) {
      return result(t("issueInvoice.chooseSerieIssuance", { value: selection.series.map(quotedRecordText).join(", ") }), {
        status: "choose_series", id: invoiceId, series: selection.series,
      });
    }
    const keepText = input.keepOriginalText === true;
    const { snapshot, error: checkError } = await inspectInvoiceForIssue(client, draft, selection.serie,
      profile.documentLanguage, keepText, request, original);
    if (!snapshot) return reject(checkError);
    return pipeline.preview(call, {
      ...target, payload: snapshot.body, card: snapshot.card, action: snapshot.action, title: t("issueInvoice.issueThisInvoice"),
      productionBanner: true,
      cancelled: profile.env === "production" ? t("issueInvoice.issuanceCanceled", { openConfirmationApp: openConfirmationApp() })
        : t("issueInvoice.issuanceCanceledRequestNewPreview"),
      resultFields: { id: invoiceId },
      async run(fresh, { send, operationId, changes }) {
        const { client, request, result, company, context } = fresh;
        const reject = (message: string) => result(message, { status: "rejected", id: invoiceId }, true);
        const current = await readDraftForIssue(client, invoiceId, request);
        if (!current.draft) return reject(current.error === invoiceAlreadyIssued() ? invoiceAlreadyIssued() : issueDraftChanged());
        const { serie } = selectInvoiceSeries(company.series, selection.serie.name, isOssSeries(current.original?.serie));
        if (!serie) return reject(issueDraftChanged());
        const check = await inspectInvoiceForIssue(client, current.draft, serie, profile.documentLanguage, keepText, request, current.original);
        if (!check.snapshot || check.snapshot.fingerprint !== snapshot.fingerprint) return reject(issueDraftChanged());
        const event = { invoiceId, operationId, confirmation: fresh.confirmation };
        const { body, expected } = check.snapshot;
        let mismatch = false;
        let ticketbaiPending = false;
        return send(() => client.issueInvoice(invoiceId, body, request), {
          evidence: { evidence: expected },
          target: { ...target, reconcile: (call, entry) => mismatch
            ? Promise.resolve({ state: "unknown" } as const) : reconcile(call, entry, ticketbaiPending) },
          rejections: { 404: t("documents.invoiceNotFoundThisTukonta"), 409: null,
            429: newCardRateLimit(),
            other: t("issueInvoice.tukontaRejectedIssuanceCheckInvoice") },
          result(response, entry) {
            const conflict = response.status === 409 ? describeIssueConflict(response.payload, invoiceId) : undefined;
            if (conflict?.rejection) return reject(conflict.rejection);
            ticketbaiPending = conflict?.pending === true;
            if (response.status !== 200 && !ticketbaiPending) return;

            const verified = verifyIssuedInvoice(ticketbaiPending ? conflict?.invoice : response.payload, invoiceId, expected);
            if (verified.issued) return confirmedIssue(event, ticketbaiPending
              ? { ...verified.issued, ticketbaiStatus: "pending" } : verified.issued, context);
            mismatch = verified.mismatch === true;
            // A response acknowledging issuance must never release the journal block on a draft read.
            entry.acknowledged = true;
            changes.save(entry);
          },
        });
      },
    });
  }, "issue_invoice", input));
}
