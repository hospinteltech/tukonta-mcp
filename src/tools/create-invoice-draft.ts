import { t, formatDate } from "../i18n/index.js";
import type { ServerContext } from "@modelcontextprotocol/server";
import { type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, createdCandidate, creationSnapshot, type PendingOperation } from "../write/pending.js";
import { z } from "zod";
import { resolveArticle } from "../tukonta/articles.js";
import { companyActivities } from "../tukonta/company.js";
import { quotedRecordText, invoiceLanguageIssue } from "../write/document-language.js";
import {
  createInvoiceResponse, findInvoiceCandidates, findInvoiceDuplicates, invoiceBody, invoiceCard, invoiceInput,
  invoiceDraftContentFingerprint, invoiceLinesFingerprint, invoiceTotals, matchInvoiceLines, readInvoiceDraftContent,
  resolveInvoiceCustomer, type InvoiceDocument,
  type InvoiceDraftBody,
} from "../write/invoice-draft.js";
import { invoiceActivity, invoicePaymentSchedule, surchargeIssue } from "../write/invoice-fields.js";
import { cents, retentionHint } from "../write/money.js";
import { type CompanyContext } from "./context.js";
import { confirmationError, confirmedBy, writeResult } from "./write-confirmation.js";

const noCompleteList = () => t("createInvoiceDraft.couldNotCheckAllInvoices");
type Outcome = { operationId: string; confirmation: WriteCall["confirmation"]; document: InvoiceDocument;
  resultId?: string; outcome?: "created" | "contract_error"; reconciledByRead?: boolean };

function knownCreation(event: Outcome, context: CompanyContext) {
  const details = { id: event.resultId, operationId: event.operationId, confirmation: event.confirmation };
  if (event.outcome === "contract_error") {
    return writeResult(
      t("createInvoiceDraft.tukontaReturnedUnexpectedInvoiceStatus", { event: confirmedBy(event) }),
      context, { ...details, status: "contract_error" }, true);
  }
  const message = event.reconciledByRead ? t("createInvoiceDraft.invoiceDraftFoundAndVerified")
    : t("createInvoiceDraft.invoiceDraftCreatedTukontaOpen");
  return writeResult(`${message} ${confirmedBy(event)}`, context,
    { ...details, status: "created", issued: false, reconciledByRead: event.reconciledByRead ?? false });
}

export const createInvoiceInput = z.strictObject({
  profile: z.string().min(1), ...invoiceInput.shape,
  description: invoiceInput.shape.description.describe("Invoice description in the document language"),
}, { error: () => t("createInvoiceDraft.checkInvoiceDraftFieldsAnd") });

export function prepareCreateInvoice(
  pipeline: OperationPipeline, { profile: profileName, ...input }: z.output<typeof createInvoiceInput>, extra: ServerContext,
) {
  return pipeline.prepare(profileName, extra, async (baseCall) => {
      const { profile, request, company, result, client } = baseCall;
      client.checkWriteData(input);
      const formRequired = profile.env === "production" && input.payments?.some(({ charged }) => charged) === true;
      const refusal = confirmationError(baseCall.confirmation, profile, baseCall.context, formRequired);
      if (refusal) return refusal;
      const languageIssue = invoiceLanguageIssue(profile.documentLanguage, {
        description: input.description, note: input.note, footer: input.footer, invoice_lines: input.lines,
      });
      if (languageIssue && !input.keepOriginalText) return result(languageIssue, { status: "rejected" }, true);
      for (const [index, line] of input.lines.entries()) {
        const article = resolveArticle("income", line.incomeType);
        if ("error" in article) return result(t("createExpense.lineCategoryError", {
          value: index + 1,
          error: article.error,
        }), { status: "rejected" }, true);
        line.incomeType = article.code;
      }
      client.checkWriteData(input);
      const resolved = await resolveInvoiceCustomer(input, client, request);
      if (!resolved.customer) return result(resolved.error, { status: "rejected" }, true);
      const customer = resolved.customer;
      const base = invoiceBody(input, customer.id);
      const surchargeError = surchargeIssue(base.invoice_lines, customer.hasSurcharge);
      if (surchargeError) return result(surchargeError, { status: "rejected" }, true);
      const activity = invoiceActivity(company.activities, base.date, input.epigraph);
      if (activity.error) return result(activity.error, { status: "rejected" }, true);
      const totals = invoiceTotals(base);
      if (!totals) return result(t("createInvoiceDraft.invoiceAmountTooLargeCalculate"), { status: "rejected" }, true);
      const schedule = invoicePaymentSchedule(input, totals.totalCents);
      if (schedule.error) return result(schedule.error, { status: "rejected", ...totals }, true);
      const body: InvoiceDraftBody = { ...base, ...(schedule.transactions && { transactions: schedule.transactions }),
        ...(activity.epigraph && { epigraph: activity.epigraph }) };
      if (input.total !== undefined && cents(input.total) !== totals.totalCents) {
        const hint = retentionHint({ ...totals, differenceCents: cents(input.total) - totals.totalCents });
        return result(t("createInvoiceDraft.lineTotalDiffersStatedAmount", {
          label: invoiceCard(input, body, customer, totals, [], activity.label),
          hint,
        }),
          { status: "rejected", ...totals }, true);
      }
      const document: InvoiceDocument = {
        customerId: customer.id, date: body.date, totalCents: totals.totalCents,
        linesFingerprint: invoiceLinesFingerprint(body.invoice_lines),
      };
      const content = invoiceDraftContentFingerprint({ ...body, transactions: body.transactions ??
        [{ date: body.date, amount: totals.totalCents / 100, charged: false }] });
      // The default activity affects the draft even when the API body omits it.
      const call = { ...baseCall, requestHash: businessKey("invoice-draft-request", body, activity.effectiveEpigraph) };
      const recover = async (next: WriteCall, entry: PendingOperation): Promise<Reconciliation> => {
        if (!entry.before || !entry.expected || typeof entry.evidence?.content !== "string") return { state: "unknown" };
        const observed = { ...document, linesFingerprint: entry.expected };
        const records = await findInvoiceCandidates(next.client, observed, next.request);
        if (!records) return { state: "unknown" };
        const candidates = await matchInvoiceLines(next.client, records.filter(({ issued }) => !issued), observed, next.request);
        if (!candidates) return { state: "unknown" };
        const found = createdCandidate(entry, candidates, (id) => id);
        if (found.state !== "done") return { state: found.state };
        const actual = await readInvoiceDraftContent(next.client, found.item, observed, next.request);
        if (actual?.content !== entry.evidence.content) return { state: "unknown" };
        if (entry.evidence.epigraph) {
          const omittedForSingleActivity = actual.epigraph == null &&
            companyActivities.safeParse(next.company.activities).data?.length === 1;
          if (!omittedForSingleActivity && businessKey("epigraph", actual.epigraph) !== entry.evidence.epigraph) {
            return { state: "unknown" };
          }
        } else if (actual.epigraph && actual.epigraph !==
          invoiceActivity(next.company.activities, body.date, undefined, undefined, false).effectiveEpigraph) {
          return { state: "unknown" };
        }
        return { state: "done", reply: knownCreation({
          document: observed, operationId: entry.operationId, confirmation: next.confirmation,
          resultId: found.item, reconciledByRead: true,
        }, next.context) };
      };
      const target = { tool: "create_invoice_draft", document: t("createInvoiceDraft.draftsDated", { date: formatDate(body.date) }),
        key: businessKey("create_invoice_draft", customer.id, body.date, totals.totalCents), reconcile: recover } as const;
      return pipeline.journal.locked(request, async (changes) => {
        const pending = await pipeline.checkPending(call, target, changes);
        if (pending) return pending;
        const found = await findInvoiceDuplicates(client, document, request);
        if (!found) return result(noCompleteList(), { status: "rejected" }, true);
        const matches = found.duplicates;
        const card = invoiceCard(input, body, customer, totals, matches, activity.label);
        const details = { matches, ...totals };
        if (matches.length && !input.allowDuplicate) {
          return result(t("createInvoiceDraft.createAnotherInvoiceRequestNew", { card }),
            { status: "duplicate", ...details });
        }
        return pipeline.preview(call, {
          ...target, formRequired, payload: body, card: card + (matches.length ? t("createInvoiceDraft.youAreAuthorizingAnotherInvoice") : ""),
          title: t("createInvoiceDraft.createInvoiceDraft"), formPrompt: t("createExpense.chooseCreateConfirmationDialog"),
          cancelled: t("createExpense.creationWasNotConfirmedRequest"),
          resultFields: details,
          async run(fresh, { send, operationId }) {
            const { client, request, context, result } = fresh;
            const reject = (text: string, fields = {}) => result(`${text} ${confirmedBy(fresh)}`,
              { status: "rejected", ...fields }, true);
            const latest = invoiceActivity(fresh.company.activities, body.date, input.epigraph);
            if (latest.error || latest.label !== activity.label || latest.effectiveEpigraph !== activity.effectiveEpigraph) {
              return reject(t("createInvoiceDraft.activityDetailsChangedRequestNew"));
            }
            const resolved = await resolveInvoiceCustomer(input, client, request);
            const current = resolved.customer;
            if (!current || current.id !== customer.id || current.name !== customer.name ||
              current.nif !== customer.nif || current.hasSurcharge !== customer.hasSurcharge) {
              return reject(resolved.error ?? t("createInvoiceDraft.customerDetailsChangedRequestNew"));
            }
            const found = await findInvoiceDuplicates(client, document, request);
            if (!found) return reject(noCompleteList());
            const { duplicates, draftDuplicates } = found;
            if (JSON.stringify(duplicates) !== JSON.stringify(matches) || (duplicates.length && !input.allowDuplicate)) {
              return reject(t("createInvoiceDraft.matchesChangedRequestNewPreview", { value: duplicates.length ? t("createInvoiceDraft.matchingIds", { value: duplicates.map(quotedRecordText).join(", ") }) : "" }),
                { matches: duplicates });
            }
            client.checkWriteData(body);
            const event: Outcome = { operationId, confirmation: fresh.confirmation, document };
            return send(() => client.postJson("/invoices/", body, request, createInvoiceResponse), {
              evidence: { before: creationSnapshot(draftDuplicates), expected: document.linesFingerprint,
                evidence: { content, ...(activity.effectiveEpigraph && { epigraph: businessKey("epigraph", activity.effectiveEpigraph) }) },
              },
              rejections: { 409: null, other: t("createInvoiceDraft.tukontaRejectedCreationCheckInvoice") },
              result(response) {
                if (response.isDraft && !response.id) return;
                return knownCreation({ ...event, resultId: response.id, outcome: response.isDraft ? "created" : "contract_error" }, context);
              },
            });
          },
        });
      });
    });
}
