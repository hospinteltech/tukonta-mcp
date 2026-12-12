import { rectificativeDateIssue } from "../write/invoice-fields.js";
import { t } from "../i18n/index.js";
import type { ServerContext } from "@modelcontextprotocol/server";
import { actionInput, withoutAction } from "./action-input.js";
import { createInvoiceInput, prepareCreateInvoice } from "./create-invoice-draft.js";
import { type OperationPipeline, type Reconciliation, type WriteCall } from "../write/operation.js";
import { businessKey, idsInSnapshot, snapshotIds, type PendingOperation } from "../write/pending.js";
import type { StaticToolServer } from "./static-server.js";
import { z } from "zod";
import { invoiceNumberLabel } from "../tukonta/read/invoices.js";
import { parseIssued, readCorrectionInvoice } from "../write/invoice-corrections.js";
import { isOssSeries, selectInvoiceSeries } from "../write/invoice-issue.js";
import { TukontaError } from "../tukonta/client.js";
import { invoiceLanguageIssue, quotedRecordText } from "../write/document-language.js";
import { euros, resolveInvoiceCustomer } from "../write/invoice-draft.js";
import {
  buildInvoiceUpdate, hash, invoiceStateFingerprint, invoiceUpdateInput, issuedInvoice, parseInvoiceDraft,
  readInvoiceDraft, searchInvoiceDrafts,
} from "../write/invoice-update.js";
import { readOnlyAnnotations } from "./context.js";
import { confirmationError, confirmedBy, saveDraftAction } from "./write-confirmation.js";

const changedDraft = () => t("prepareExpense.draftChangedPrepareEditAgain");
const missingDraft = () => t("prepareInvoice.invoiceDraftNotFoundThis");
const previewQuestion = () => t("prepareInvoice.saveChangesInvoiceDraft");
function saved(call: WriteCall, entry: PendingOperation, reconciledByRead = false) {
  const message = reconciledByRead ? t("prepareExpense.changesSavedAndVerifiedAgainst") : t("prepareInvoice.changesInvoiceDraftWereSaved");
  return call.result(`${message} ${confirmedBy(call)}`, {
    status: "updated", id: entry.targetId, issued: false, operationId: entry.operationId, reconciledByRead,
  });
}

function matchesExpected(draft: NonNullable<ReturnType<typeof parseInvoiceDraft>["draft"]>, entry: PendingOperation) {
  if (!entry.expected || !Array.isArray(entry.evidence?.lineIds)) return false;
  const ids = idsInSnapshot(draft.invoice_lines.map(({ id }) => id), entry.evidence.lineIds);
  const paymentIds = Array.isArray(entry.evidence.paymentIds)
    ? idsInSnapshot(draft.transactions.map(row => row.id), entry.evidence.paymentIds) : undefined;
  if (typeof entry.evidence.ossSerie === "string") {
    const serie = draft.serie?.replace(/^\d{4}\//u, "");
    if (serie && businessKey("serie", serie) !== entry.evidence.ossSerie) return false;
    // Unnumbered drafts can return an empty series until issuance.
    draft = { ...draft, serie: "" };
  }
  return invoiceStateFingerprint(draft, {
    originalLineIds: ids, replacesPayments: entry.evidence.mode === businessKey("replace-payments"),
    originalPaymentIds: paymentIds, sourceChanged: entry.evidence.source === businessKey("change-original"),
  }) === entry.expected;
}

async function reconcile(call: WriteCall, entry: PendingOperation): Promise<Reconciliation> {
  const id = entry.targetId;
  if (!id) return { state: "unknown" };
  const { draft } = parseInvoiceDraft(await readInvoiceDraft(call.client, id, call.request), id);
  if (!draft) return { state: "unknown" };
  if (matchesExpected(draft, entry)) return { state: "done", reply: saved(call, entry, true) };
  return { state: hash(JSON.stringify(draft)) === entry.before ? "not_found" : "unknown" };
}

async function planDraftUpdate(call: WriteCall, draft: Parameters<typeof buildInvoiceUpdate>[0],
  changes: z.output<typeof invoiceUpdateInput>["changes"], customer?: Parameters<typeof buildInvoiceUpdate>[3],
) {
  const id = changes.rectificativeInvoiceId;
  if (changes.serie && (!id || id === String(draft.rectificative_invoice?.id))) return { error: t("invoiceUpdate.serieForNewOriginal") };
  if (!id) {
    if (changes.date && draft.rectificative_invoice) {
      const originalId = draft.rectificative_invoice.id?.toString();
      if (!originalId) return { error: t("invoiceIssue.couldNotVerifyOriginalInvoice") };
      const { invoice, error } = parseIssued(await readCorrectionInvoice(call.client, originalId, call.request), originalId);
      if (!invoice) return { error };
      const dateIssue = rectificativeDateIssue(changes.date, invoice.date);
      if (dateIssue) return { error: dateIssue };
    }
    return buildInvoiceUpdate(draft, changes, call.company.activities, customer);
  }
  if (!draft.rectificative_invoice?.id || !invoiceNumberLabel(draft.rectificative_invoice)) {
    return { error: t("invoiceUpdate.onlyCorrectiveDraft") };
  }
  const { invoice, error } = parseIssued(await readCorrectionInvoice(call.client, id, call.request), id);
  if (!invoice) return { error };
  if (invoice.customer.id !== draft.customer.id) return { error: t("invoiceCorrections.correctiveInvoiceMustUseOriginal") };
  if (!invoiceNumberLabel(invoice) || !invoice.serie) return { error: t("invoiceIssue.couldNotVerifyOriginalInvoice") };
  const dateIssue = rectificativeDateIssue(changes.date ?? draft.date, invoice.date);
  if (dateIssue) return { error: dateIssue };
  let correctionSerie;
  if (isOssSeries(invoice.serie)) {
    const chosen = changes.serie ?? (draft.serie?.replace(/^\d{4}\//u, "") || undefined);
    const selection = selectInvoiceSeries(call.company.series, chosen, true);
    if (!selection.serie) return { error: selection.error ?? t("invoiceCorrections.chooseIvaOssSerieCorrective") };
    correctionSerie = selection.serie.name;
  } else if (changes.serie) return { error: t("invoiceUpdate.serieForNewOriginal") };

  const update = buildInvoiceUpdate(draft, changes, call.company.activities, customer,
    { id, serie: invoice.serie, invoice_number: invoice.invoice_number });
  if (!update.body || !correctionSerie) return update;
  return { ...update, expected: { ...update.expected, serie: "" }, body: { ...update.body, serie: correctionSerie },
    card: [update.card, t("invoiceCorrections.correctionSerie", { serie: quotedRecordText(correctionSerie) })].join("\n") };
}

function prepareUpdateInvoice(
  pipeline: OperationPipeline,
  { profile: profileName, invoiceId, lookup, changes, keepOriginalText }: z.output<typeof invoiceUpdateInput>,
  extra: ServerContext,
) {
  return pipeline.prepare(profileName, extra, async (call) => {
      const { profile, request, result, client } = call;
      const reject = (message: string) => result(message, { status: "rejected" }, true);
      client.checkWriteData({ invoiceId, lookup, changes });
      if (Boolean(invoiceId) === Boolean(lookup)) return reject(t("prepareInvoice.provideInvoiceIdOrCustomer"));
      let id = invoiceId;
      let lookedUpCustomerId;
      if (lookup) {
        const { customer, error } = await resolveInvoiceCustomer(lookup, client, request);
        if (!customer) return reject(error);
        const candidates = await searchInvoiceDrafts(client, customer.id, lookup.date, request);
        if (!candidates) return reject(t("prepareInvoice.couldNotCheckAllInvoices"));
        if (!candidates.length) return reject(missingDraft());
        if (candidates.length !== 1) {
          const options = candidates.map(({ id, date, description, total }) =>
            `• ${date}. ${description ? quotedRecordText(description) : t("prepareInvoice.noDescription")} — ${euros.format(total)} (ID ${quotedRecordText(id)}).`).join("\n");
          return result(t("prepareInvoice.severalDraftsMatchCustomerChoose", { name: quotedRecordText(customer.name), options }),
            { status: "choose_invoice", candidates });
        }
        id = candidates[0].id;
        lookedUpCustomerId = customer.id;
      }
      if (!id) return reject(missingDraft());
      const target = { tool: "update_invoice_draft", key: businessKey("update_invoice_draft", id), targetId: id, document: t("prepareInvoice.invoiceDraftId", { id: quotedRecordText(id) }), reconcile } as const;
      pipeline.invalidate(call, (other) => other.targetId === target.targetId && other.key === target.key);
      const previous = await pipeline.checkPending(call, target);
      if (previous) return previous;
      const current = await readInvoiceDraft(client, id, request).catch((error: unknown) => {
        if (error instanceof TukontaError && error.status === 404) return undefined;
        throw error;
      });
      if (!current) return reject(missingDraft());
      const { draft, error: draftError } = parseInvoiceDraft(current, id);
      if (!draft) return reject(draftError);
      if (lookup && (draft.customer.id !== lookedUpCustomerId || draft.date !== lookup.date)) return reject(changedDraft());
      const customerSelection = changes.customer ?? (changes.lines ? { customerId: draft.customer.id } : undefined);
      let newCustomer;
      if (customerSelection) {
        const resolved = await resolveInvoiceCustomer(customerSelection, client, request);
        if (!resolved.customer) return reject(resolved.error);
        newCustomer = resolved.customer;
      }
      const update = await planDraftUpdate(call, draft, changes, newCustomer);
      if (!update.body) return reject(update.error);
      const formRequired = profile.env === "production" && update.changesPaidStatus === true;
      const refusal = confirmationError(call.confirmation, profile, call.context, formRequired);
      if (refusal) return refusal;
      client.checkWriteData(update);
      const languageIssue = invoiceLanguageIssue(profile.documentLanguage, update.expected);
      if (languageIssue && !keepOriginalText) return reject(languageIssue);
      const originalLineIds = draft.invoice_lines.map((line) => line.id);
      const originalFingerprint = hash(JSON.stringify(draft));
      const expected = invoiceStateFingerprint(update.expected, {
        originalLineIds, replacesPayments: update.replacesPayments, originalPaymentIds: update.originalPaymentIds,
        sourceChanged: update.sourceChanged,
      });
      const customerFingerprint = newCustomer && hash(JSON.stringify(newCustomer));
      const action = saveDraftAction(update.adjustsPayment ? update.afterCents : undefined);
      return pipeline.preview(call, {
        ...target, payload: update.body, card: update.card, title: previewQuestion(), action, formRequired,
        chatAction: update.adjustsPayment ? t("prepareInvoice.saveChangesAndUpdatePayment") : action,
        formPrompt: t("prepareExpense.chooseConfirmationDialogSave", { action }),
        cancelled: t("prepareExpense.changesWereNotConfirmedRequest"),
        resultFields: { id, beforeCents: update.beforeCents, afterCents: update.afterCents, adjustsPayment: update.adjustsPayment },
        async run(fresh, { send }) {
          const { client, request, result } = fresh;
          const reject = (message: string) => result(message, { status: "rejected", id }, true);
          let currentCustomer;
          if (customerSelection) {
            const { customer } = await resolveInvoiceCustomer(customerSelection, client, request);
            if (!customer || hash(JSON.stringify(customer)) !== customerFingerprint) {
              return reject(t("prepareInvoice.customerDetailsChangedPrepareEdit"));
            }
            currentCustomer = customer;
          }
          const current = await readInvoiceDraft(client, id, request).catch((error: unknown) => {
            if (error instanceof TukontaError && error.status === 404) return undefined;
            throw error;
          });
          const { draft } = parseInvoiceDraft(current, id);
          if (!draft || hash(JSON.stringify(draft)) !== originalFingerprint) return reject(changedDraft());
          const latestUpdate = await planDraftUpdate(fresh, draft, changes, currentCustomer);
          if (!latestUpdate.body || latestUpdate.card !== update.card ||
              invoiceStateFingerprint(latestUpdate.expected, {
                originalLineIds, replacesPayments: latestUpdate.replacesPayments, originalPaymentIds: latestUpdate.originalPaymentIds,
                sourceChanged: latestUpdate.sourceChanged,
              }) !== expected) {
            return reject(t("prepareInvoice.proposedChangesAreOutDate"));
          }

          return send(() => client.putInvoiceDraft(id, update.body, request, z.unknown()), {
            evidence: { before: originalFingerprint, expected, evidence: { lineIds: snapshotIds(originalLineIds),
              ...(update.originalPaymentIds && { mode: businessKey("replace-payments"), paymentIds: snapshotIds(update.originalPaymentIds) }),
              ...("serie" in update.body && { ossSerie: businessKey("serie", update.body.serie) }),
              ...(update.sourceChanged && { source: businessKey("change-original") }) } },
            rejections: {
              404: missingDraft(),
              409: (error) => /bloquead/iu.test(error.upstreamMessage ?? "") ? t("prepareInvoice.tukontaLockedThisInvoiceOpen")
                : /factura emitida/iu.test(error.upstreamMessage ?? "") ? issuedInvoice() : null,
              other: t("prepareExpense.tukontaRejectedEditCheckDraft"),
            },
            result(value, entry) {
              if (update.replacesPayments || update.sourceChanged) return;
              const { draft } = parseInvoiceDraft(value, id);
              if (draft && matchesExpected(draft, entry)) return saved(fresh, entry);
            },
          });
        },
      });
    }, "update_invoice_draft", { invoiceId, lookup, changes });
}

export function registerInvoiceTool(server: StaticToolServer, pipeline: OperationPipeline): void {
  server.addTool("prepare_invoice", {
    title: "Prepare an invoice draft",
    description: "Create or edit an invoice draft. Check tax rates and wording.",
    annotations: readOnlyAnnotations,
    inputSchema: z.discriminatedUnion("action", [
      actionInput(createInvoiceInput.extend({ action: z.literal("create") })),
      actionInput(invoiceUpdateInput.extend({ action: z.literal("update") })),
    ]),
  }, (input, extra) => {
    if (input.action === "create") {
      return prepareCreateInvoice(pipeline, withoutAction(input), extra);
    }
    return prepareUpdateInvoice(pipeline, input, extra);
  });
}
